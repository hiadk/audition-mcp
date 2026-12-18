/*
 * Audition MCP - connection to the bridge inside Audition, and the script-library layer on top.
 *
 *   BridgeClient  one persistent, authenticated TCP connection to the CEP extension (127.0.0.1)
 *   Host          sends the helper library into Audition when needed, calls its functions,
 *                 and turns calls that take too long into "jobs" instead of losing them
 */
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const HOME = process.env.AUDITION_MCP_HOME || path.join(os.homedir(), '.audition-mcp');
export const DEFAULT_PORT = 47821;
export const PORT_SPAN = 5;
const PROTOCOL = 1;
const NOLIB = '@@AUMCP_NOLIB';
const MAX_LINE = 64 * 1024 * 1024;

export class BridgeError extends Error {
  constructor(message, hint, code) {
    super(message);
    this.name = 'BridgeError';
    this.hint = hint || null;
    this.code = code || 'bridge';
  }
}

// An error thrown by a script (or by the helper library) inside Audition.
export class ScriptError extends Error {
  constructor(info) {
    super(info && info.message ? String(info.message) : 'Script error');
    this.name = 'ScriptError';
    this.info = info || {};
    this.hint = (info && info.hint) || null;
  }
}

// Not a failure: Audition is still working, the result can be collected later.
export class StillRunning extends Error {
  constructor(job) {
    super('still running');
    this.name = 'StillRunning';
    this.job = job;
  }
}

// ---------------------------------------------------------------------------- helpers
export function readConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(HOME, 'config.json'), 'utf8')) || {}; }
  catch { return {}; }
}

// The shared secret both ends prove knowledge of. Whoever starts first creates it.
export function readToken(create = true) {
  const file = path.join(HOME, 'token');
  let existing = '';
  try { existing = fs.readFileSync(file, 'utf8').replace(/\s+/g, ''); } catch { existing = ''; }
  if (existing.length >= 32 || !create) return existing.length >= 32 ? existing : '';
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const fresh = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(file, fresh + '\n', { mode: 0o600, flag: existing ? 'w' : 'wx' });
    return fresh;
  } catch {
    const again = fs.readFileSync(file, 'utf8').replace(/\s+/g, '');
    if (again.length >= 32) return again;
    throw new BridgeError('Cannot create the secret file ' + file + '.', 'Check that your home folder is writable.', 'token');
  }
}

function hmac(token, text) { return crypto.createHmac('sha256', token).update(text).digest('hex'); }

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function toPort(v) { const n = parseInt(v, 10); return n > 0 && n < 65536 ? n : 0; }

export function candidatePorts() {
  const pinned = toPort(process.env.AUDITION_MCP_PORT) || toPort(readConfig().port);
  if (pinned && process.env.AUDITION_MCP_PORT) return [pinned];
  const base = pinned || DEFAULT_PORT;
  return Array.from({ length: PORT_SPAN }, (_, i) => base + i);
}

// A JavaScript string literal that survives any transport: plain ASCII, everything else escaped.
export function jsStr(value) {
  return JSON.stringify(String(value)).replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

function readLines(socket, onLine) {
  let parts = [], size = 0;
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    let start = 0, idx;
    while ((idx = chunk.indexOf('\n', start)) !== -1) {
      const piece = chunk.slice(start, idx);
      const line = parts.length ? parts.join('') + piece : piece;
      parts = []; size = 0;
      start = idx + 1;
      if (line.length) onLine(line);
    }
    if (start < chunk.length) {
      parts.push(start ? chunk.slice(start) : chunk);
      size += chunk.length - start;
      if (size > MAX_LINE) socket.destroy();
    }
  });
}

// ------------------------------------------------------------------------ BridgeClient
export class BridgeClient {
  constructor({ clientName = 'audition-mcp', log = () => {} } = {}) {
    this.clientName = clientName;
    this.log = log;
    this.socket = null;
    this.info = null;
    this.pending = new Map();
    this.seq = 0;
    this.connecting = null;
    this.retryTimer = null;
    this.lastFailure = null;
    this.calls = 0;
  }

  get connected() { return !!this.socket; }

  connect() {
    if (this.socket) return Promise.resolve(this.info);
    if (!this.connecting) this.connecting = this._connect().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async _connect() {
    const token = readToken(true);
    const ports = candidatePorts();
    const failures = [];
    for (const port of ports) {
      try {
        await this._open(port, token);
        this.lastFailure = null;
        this.log(`connected to Audition bridge on 127.0.0.1:${port} (${this.info.app} ${this.info.appVersion})`);
        return this.info;
      } catch (e) {
        failures.push(e);
      }
    }
    // Report the most telling failure: something answered but was not our bridge > nothing listening.
    const telling = failures.find((f) => f.code === 'unauthorized' || f.code === 'impostor') || failures[0];
    const err = telling && telling.code !== 'refused'
      ? telling
      : new BridgeError('Adobe Audition is not reachable: nothing is listening on 127.0.0.1:' + ports[0] + (ports.length > 1 ? '-' + ports[ports.length - 1] : '') + '.',
        'Start Audition. If it is running, the Audition MCP panel is not loaded yet (see audition_setup).', 'refused');
    this.lastFailure = err;
    throw err;
  }

  _open(port, token) {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ port, host: '127.0.0.1' });
      const nonce = crypto.randomBytes(16).toString('hex');
      let stage = 'hello', settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) { socket.destroy(); reject(err); } else resolve();
      };
      const timer = setTimeout(() => finish(new BridgeError(`Port ${port} accepted the connection but did not answer.`, null, 'timeout')), 2500);
      socket.setNoDelay(true);
      socket.once('connect', () => socket.write(JSON.stringify({ t: 'hello', v: PROTOCOL, client: this.clientName, nonce }) + '\n'));
      socket.on('error', (e) => {
        finish(new BridgeError(`Cannot connect to 127.0.0.1:${port} (${e.code || e.message}).`, null, e.code === 'ECONNREFUSED' ? 'refused' : 'network'));
      });
      socket.on('close', () => {
        finish(new BridgeError(`The connection to 127.0.0.1:${port} closed during the handshake.`, null, 'network'));
        if (this.socket === socket) this._dropped();
      });
      readLines(socket, (line) => {
        let msg;
        try { msg = JSON.parse(line); } catch { socket.destroy(); return; }
        if (stage === 'hello') {
          if (msg.t !== 'challenge' || !safeEqual(msg.proof || '', hmac(token, `bridge|${nonce}|${msg.nonce}`))) {
            finish(new BridgeError(`Port ${port} answered, but could not prove it is this user's Audition bridge.`,
              'If Audition was open while ~/.audition-mcp/token was replaced, restart Audition. Otherwise another program is using that port.', 'impostor'));
            return;
          }
          stage = 'auth';
          socket.write(JSON.stringify({ t: 'auth', proof: hmac(token, `client|${nonce}|${msg.nonce}`) }) + '\n');
        } else if (stage === 'auth') {
          if (msg.t === 'welcome' && msg.ok) {
            stage = 'ready';
            this.socket = socket;
            this.info = msg;
            finish(null);
          } else {
            finish(new BridgeError('The Audition bridge rejected this server.', 'Both sides must use the same ~/.audition-mcp/token. Restart Audition.', 'unauthorized'));
          }
        } else {
          const waiter = this.pending.get(msg.id);
          if (waiter) { this.pending.delete(msg.id); waiter.resolve(msg); }
        }
      });
    });
  }

  _dropped() {
    this.socket = null;
    const err = new BridgeError('The connection to Audition was lost (Audition quit, or the Audition MCP panel was closed).', 'Start Audition again and retry.', 'disconnected');
    for (const waiter of this.pending.values()) waiter.reject(err);
    this.pending.clear();
    this.log('bridge connection lost');
  }

  // Keep trying in the background so the first call after Audition starts is instant.
  startAutoReconnect(everyMs = 3000) {
    if (this.retryTimer) return;
    this.retryTimer = setInterval(() => { if (!this.socket && !this.connecting) this.connect().catch(() => {}); }, everyMs);
    this.retryTimer.unref();
    this.connect().catch(() => {});
  }

  request(msg) {
    if (!this.socket) return Promise.reject(new BridgeError('Not connected to Audition.', null, 'disconnected'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.write(JSON.stringify({ id, ...msg }) + '\n');
    });
  }

  // Evaluate ExtendScript in Audition. Resolves with { r: <result string>, ms, q }.
  async evalRaw(code, label) {
    this.calls++;
    const reply = await this.request({ t: 'eval', code, label: label || '' });
    if (!reply.ok) throw new BridgeError('The bridge could not run the script: ' + String(reply.error || 'unknown error'), null, reply.cancelled ? 'cancelled' : 'bridge');
    return reply;
  }

  async ping() { return this.request({ t: 'ping' }); }

  async status() {
    const reply = await this.request({ t: 'status' });
    return reply.status || null;
  }

  close() {
    clearInterval(this.retryTimer);
    this.retryTimer = null;
    if (this.socket) { const s = this.socket; this.socket = null; s.destroy(); }
  }
}

// --------------------------------------------------------------------------------- Host
const TIMED_OUT = Symbol('timed out');

export class Host {
  constructor(bridge, libFile) {
    this.bridge = bridge;
    const source = fs.readFileSync(libFile, 'utf8');
    if (/[^\x00-\x7f]/.test(source)) throw new Error('host-lib.jsx must be plain ASCII');
    // A per-version namespace lets two different server versions share one Audition without fighting.
    this.libVersion = crypto.createHash('sha1').update(source).digest('hex').slice(0, 10);
    this.ns = '__aumcp_' + this.libVersion;
    this.libSource = source.replace(/__NS__/g, this.ns).replace(/__VERSION__/g, this.libVersion);
    this.installing = null;
    this.jobs = new Map();
    this.jobSeq = 0;
  }

  callScript(name, args, depth = 1) {
    return `($.${this.ns}?$.${this.ns}.call(${jsStr(name)},${jsStr(JSON.stringify(args ?? {}))},${depth | 0}):"${NOLIB}")`;
  }

  runScript(code, args, depth = 1) {
    const argsJson = args === undefined || args === null ? '' : JSON.stringify(args);
    return `($.${this.ns}?$.${this.ns}.run(${jsStr(code)},${jsStr(argsJson)},${depth | 0}):"${NOLIB}")`;
  }

  async installLibrary() {
    if (!this.installing) {
      this.installing = (async () => {
        const res = await this.bridge.evalRaw(this.libSource, 'load helper library');
        if (String(res.r).startsWith('@@AUMCP_OK')) return;
        // Run it once more inside try/catch to learn what the script engine did not like.
        const probe = await this.bridge.evalRaw(
          `(function(){try{eval(${jsStr(this.libSource)});return "@@AUMCP_OK";}catch(e){return "@@AUMCP_ERR "+e+" (line "+e.line+")";}})()`, 'diagnose helper library');
        if (String(probe.r).startsWith('@@AUMCP_OK')) return;
        throw new BridgeError('The helper library could not be loaded into Audition: ' + String(probe.r).replace('@@AUMCP_ERR ', '').slice(0, 300),
          'audition_run_script with raw=true still works without the library. Please report this message.', 'library');
      })().finally(() => { this.installing = null; });
    }
    return this.installing;
  }

  async _evalWithLibrary(script, label) {
    let res = await this.bridge.evalRaw(script, label);
    if (res.r === NOLIB) {
      await this.installLibrary();
      res = await this.bridge.evalRaw(script, label);
      if (res.r === NOLIB) throw new BridgeError('The helper library did not stay loaded in Audition.', null, 'library');
    }
    const raw = res.r;
    if (raw === 'EvalScript error.' || raw === undefined || raw === null) {
      throw new BridgeError('Audition\'s script engine refused the call ("EvalScript error").', 'Audition may be showing a dialog, or be quitting.', 'evalscript');
    }
    let env;
    try { env = JSON.parse(raw); }
    catch { throw new BridgeError('Unreadable answer from Audition: ' + String(raw).slice(0, 200), null, 'protocol'); }
    if (!env.ok) throw new ScriptError(env.e);
    return { value: env.v, isUndefined: !!env.u, ms: env.t, bridgeMs: res.ms, queuedMs: res.q };
  }

  runningJob() {
    for (const job of this.jobs.values()) if (!job.done) return job;
    return null;
  }

  _track(label, task) {
    const job = { id: 'job-' + (++this.jobSeq), label, startedAt: Date.now(), finishedAt: 0, done: false, result: undefined, error: null, task };
    task.then((v) => { job.result = v; }, (e) => { job.error = e; }).finally(() => { job.done = true; job.finishedAt = Date.now(); });
    this.jobs.set(job.id, job);
    // keep the table small: forget finished jobs beyond the newest 50
    const finished = [...this.jobs.values()].filter((j) => j.done);
    for (const old of finished.slice(0, Math.max(0, finished.length - 50))) this.jobs.delete(old.id);
    return job;
  }

  // Runs a task against Audition with a time budget. When the budget runs out the work is not
  // abandoned (a running script cannot be interrupted): it becomes a job the caller can collect.
  async _budgeted(label, timeoutMs, start) {
    await this.bridge.connect();
    const busy = this.runningJob();
    if (busy) {
      throw new BridgeError(`Audition is still busy with "${busy.label}" (${busy.id}, ${Math.round((Date.now() - busy.startedAt) / 1000)} s so far).`,
        'Collect it with audition_get_result. If nothing seems to happen, look for an open dialog in Audition.', 'busy');
    }
    const task = start();
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), Math.max(1, timeoutMs)); });
    const outcome = await Promise.race([task.then((value) => ({ value }), (error) => ({ error })), timeout]);
    clearTimeout(timer);
    if (outcome === TIMED_OUT) throw new StillRunning(this._track(label, task));
    if (outcome.error) throw outcome.error;
    return outcome.value;
  }

  // Call one of the helper library's functions.
  call(name, args, { timeoutMs = 30000, depth = 1, label } = {}) {
    return this._budgeted(label || name, timeoutMs, () => this._evalWithLibrary(this.callScript(name, args, depth), label || name));
  }

  // Run a user script through the library (JSON result, proper error details).
  run(code, args, { timeoutMs = 30000, depth = 1, label } = {}) {
    return this._budgeted(label || 'script', timeoutMs, () => this._evalWithLibrary(this.runScript(code, args, depth), label || 'script'));
  }

  // Run a script file from disk the way Audition would ($.evalFile).
  runFile(file, args, { timeoutMs = 30000, depth = 1, label } = {}) {
    const argsJson = args === undefined || args === null ? '' : JSON.stringify(args);
    const script = `($.${this.ns}?$.${this.ns}.runFile(${jsStr(file)},${jsStr(argsJson)},${depth | 0}):"${NOLIB}")`;
    return this._budgeted(label || 'script file', timeoutMs, () => this._evalWithLibrary(script, label || 'script file'));
  }

  // Run a script exactly as given; the answer is whatever string Audition hands back.
  raw(code, { timeoutMs = 30000, label } = {}) {
    return this._budgeted(label || 'raw script', timeoutMs, async () => {
      const res = await this.bridge.evalRaw(code, label || 'raw script');
      return { value: res.r, isUndefined: res.r === 'undefined', ms: res.ms, bridgeMs: res.ms, queuedMs: res.q };
    });
  }

  async waitForJob(id, waitMs) {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (!job.done && waitMs > 0) {
      let timer;
      await Promise.race([job.task.catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
      clearTimeout(timer);
      await new Promise((resolve) => setImmediate(resolve));   // let the job's own bookkeeping settle
    }
    return job;
  }
}
