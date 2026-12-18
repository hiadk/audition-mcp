#!/usr/bin/env node
/*
 * Audition MCP - a Model Context Protocol server for Adobe Audition.
 *
 *   node audition-mcp.mjs              stdio transport   (Claude Desktop, ChatGPT desktop app, Codex, ...)
 *   node audition-mcp.mjs http         HTTP transport    (ChatGPT on the web through a tunnel, other remote clients)
 *   node audition-mcp.mjs install      install the Audition panel and register with Claude / ChatGPT
 *   node audition-mcp.mjs doctor       check the installation and time the link to Audition
 *
 * No dependencies: only Node.js (18 or newer) is needed.
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { BridgeClient, Host, BridgeError, ScriptError, StillRunning, HOME } from './bridge-client.mjs';
import { buildTools, INSTRUCTIONS } from './tools.mjs';
import * as setup from './setup.mjs';

export const VERSION = '1.0.0';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'];
const MAX_TEXT = 150000;
const DEBUG = !!process.env.AUDITION_MCP_DEBUG;

function log(...parts) { process.stderr.write('[audition-mcp] ' + parts.join(' ') + '\n'); }
function debug(...parts) { if (DEBUG) log(...parts); }

// --------------------------------------------------------------------- command line
function parseArgs(argv) {
  const takesValue = new Set(['port', 'host', 'allow-origin']);
  const out = { command: null, flags: {}, rest: [] };
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (a.startsWith('--')) {
      const [name, inline] = a.slice(2).split(/=(.*)/s);
      if (inline !== undefined) out.flags[name] = inline;
      else if (takesValue.has(name) && k + 1 < argv.length) out.flags[name] = argv[++k];
      else out.flags[name] = true;
    } else if (a === '-h') out.flags.help = true;
    else if (a === '-v') out.flags.version = true;
    else if (!out.command) out.command = a;
    else out.rest.push(a);
  }
  if (!out.command && out.flags.http) out.command = 'http';
  return out;
}

const HELP = `Audition MCP ${VERSION} - lets Claude and ChatGPT drive Adobe Audition

Usage: node audition-mcp.mjs [command] [options]

  (no command)   run as an MCP server over stdio - this is what Claude Desktop and the ChatGPT desktop app start
  http           run as an MCP server over HTTP on 127.0.0.1 (for ChatGPT on the web via a tunnel)
                   --port 8787   --host 127.0.0.1   --no-auth   --allow-origin https://example.com
  install        install the Audition panel and (optionally) register this server
                   --claude      add it to Claude Desktop's config
                   --chatgpt     add it to ~/.codex/config.toml (ChatGPT desktop app, Codex CLI and IDE extension)
                   --all         both      --ask   ask about each      --here   run from this folder instead of copying
  uninstall      remove the Audition panel and the registrations
                   --purge   also delete ~/.audition-mcp      --reset-debug-mode   switch PlayerDebugMode off again
  doctor         check the installation and time the link to Audition
  version        print the version

Environment: AUDITION_MCP_PORT (use this bridge port only), AUDITION_MCP_HOME (data folder), AUDITION_MCP_DEBUG=1
`;

// ------------------------------------------------------------------------ MCP core
function friendlyClient(info) {
  const name = String((info && info.name) || '').trim();
  if (/claude/i.test(name)) return 'Claude';
  if (/chatgpt|openai|codex/i.test(name)) return 'ChatGPT';
  return name ? name.slice(0, 40) : 'MCP client';
}

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

// Small, forgiving validator for the subset of JSON Schema the tools use.
function check(schema, v, at, errs) {
  if (!schema || errs.length > 5) return;
  if (schema.anyOf) {
    const fits = schema.anyOf.some((sub) => { const e = []; check(sub, v, at, e); return e.length === 0; });
    if (!fits) errs.push(`${at} should be ${schema.anyOf.map((x) => x.type).join(' or ')}`);
    return;
  }
  const t = typeOf(v);
  if (schema.type && !(schema.type === t || (schema.type === 'number' && t === 'integer'))) {
    errs.push(`${at} should be ${schema.type === 'array' ? 'a list' : schema.type}, not ${t}`);
    return;
  }
  if (schema.enum && !schema.enum.includes(v)) errs.push(`${at} must be one of: ${schema.enum.join(', ')}`);
  if (typeof v === 'number') {
    if (schema.minimum !== undefined && v < schema.minimum) errs.push(`${at} must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && v > schema.maximum) errs.push(`${at} must be at most ${schema.maximum}`);
  }
  if (t === 'array') {
    if (schema.minItems !== undefined && v.length < schema.minItems) errs.push(`${at} needs at least ${schema.minItems} item${schema.minItems === 1 ? '' : 's'}`);
    if (schema.maxItems !== undefined && v.length > schema.maxItems) errs.push(`${at} takes at most ${schema.maxItems} items`);
    if (schema.items) v.forEach((item, k) => check(schema.items, item, `${at}[${k}]`, errs));
  }
  if (t === 'object' && schema.properties) {
    for (const key of schema.required || []) if (v[key] === undefined) errs.push(`${at === 'arguments' ? '' : at + ': '}"${key}" is required`);
    for (const [key, val] of Object.entries(v)) {
      const sub = schema.properties[key];
      if (sub) check(sub, val, at === 'arguments' ? key : `${at}.${key}`, errs);
      else if (schema.additionalProperties === false) {
        const known = Object.keys(schema.properties);
        errs.push(`unknown parameter "${key}"${at === 'arguments' ? '' : ' in ' + at}${known.length ? ' (known: ' + known.join(', ') + ')' : ''}`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') check(schema.additionalProperties, val, `${at}.${key}`, errs);
    }
  }
}

// Models sometimes send null for "not given", or numbers and booleans as text. Tidy that up first.
function tidy(schema, v) {
  if (!schema || v === null || v === undefined) return v;
  if (schema.type === 'object' && v && typeof v === 'object' && !Array.isArray(v) && schema.properties) {
    const out = {};
    for (const [key, val] of Object.entries(v)) {
      if (val === null || val === undefined) continue;
      out[key] = schema.properties[key] ? tidy(schema.properties[key], val) : val;
    }
    return out;
  }
  if (schema.type === 'array' && Array.isArray(v) && schema.items) return v.map((item) => tidy(schema.items, item));
  if ((schema.type === 'number' || schema.type === 'integer') && typeof v === 'string' && v.trim() !== '' && !isNaN(Number(v))) return Number(v);
  if (schema.type === 'boolean' && typeof v === 'string' && /^(true|false)$/i.test(v.trim())) return v.trim().toLowerCase() === 'true';
  if (schema.type === 'array' && typeof v === 'string' && schema.items && schema.items.type === 'string') return [v];
  return v;
}

function describeError(e) {
  if (e instanceof ScriptError) {
    const i = e.info || {};
    let text = (i.name === 'AuditionMcpError' ? '' : 'Script error in Audition: ') + e.message;
    if (i.line) text += ` (line ${i.line}${i.sourceLine ? ': ' + i.sourceLine : ''})`;
    if (i.hint) text += '\n' + i.hint;
    return text;
  }
  if (e instanceof BridgeError) return e.message + (e.hint ? '\n' + e.hint : '');
  debug(e && e.stack ? e.stack : String(e));
  return 'Internal error: ' + (e && e.message ? e.message : String(e));
}

function toText(result) {
  let text = typeof result === 'string' ? result : JSON.stringify(result);
  if (text === undefined) text = 'null';
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT) + `\n... [cut here: the full answer is ${text.length} characters. Ask for less at a time.]`;
  return text;
}

export function createServer({ transportName }) {
  const bridge = new BridgeClient({ clientName: 'MCP client', log: debug });
  const host = new Host(bridge, path.join(HERE, 'host-lib.jsx'));
  let toolMap = null;

  async function invoke(name, rawArgs, ctx) {
    const tool = toolMap.get(name);
    if (!tool) return { ok: false, unknown: true, error: `There is no tool named "${name}".` };
    const args = tidy(tool.inputSchema, rawArgs && typeof rawArgs === 'object' ? rawArgs : {});
    const errs = [];
    check(tool.inputSchema, args, 'arguments', errs);
    if (errs.length) return { ok: false, error: `Cannot run ${name}: ` + errs.join('; ') + '.' };
    try {
      return { ok: true, result: await tool.handler(args, ctx) };
    } catch (e) {
      if (e instanceof StillRunning) {
        return {
          ok: true,
          result: {
            status: 'running', job_id: e.job.id, running: e.job.label,
            note: 'Audition is still working on this. Collect the result with audition_get_result. If it never finishes, a dialog is probably open in Audition.'
          }
        };
      }
      return { ok: false, error: describeError(e) };
    }
  }

  const tools = buildTools({ host, bridge, version: VERSION, transportName, invoke });
  toolMap = new Map(tools.map((t) => [t.name, t]));
  const listing = tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: { title: t.title, ...t.annotations } }));

  // One JSON-RPC message in, one reply out (or null when no reply is due).
  async function handle(msg, session) {
    if (Array.isArray(msg)) {
      const replies = (await Promise.all(msg.map((m) => handle(m, session)))).filter(Boolean);
      return replies.length ? replies : null;
    }
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      return { jsonrpc: '2.0', id: msg && msg.id !== undefined ? msg.id : null, error: { code: -32600, message: 'Invalid request' } };
    }
    if (typeof msg.method !== 'string') return null;                 // a reply to something we never asked
    const wantsReply = msg.id !== undefined && msg.id !== null;
    const reply = (result) => (wantsReply ? { jsonrpc: '2.0', id: msg.id, result } : null);
    const fail = (code, message) => (wantsReply ? { jsonrpc: '2.0', id: msg.id, error: { code, message } } : null);
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    switch (msg.method) {
      case 'initialize': {
        const asked = String(params.protocolVersion || '');
        session.protocol = PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0];
        session.client = friendlyClient(params.clientInfo);
        if (!bridge.connected) bridge.clientName = session.client;
        bridge.startAutoReconnect();
        return reply({
          protocolVersion: session.protocol,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'audition-mcp', title: 'Adobe Audition (Audition MCP)', version: VERSION },
          instructions: INSTRUCTIONS
        });
      }
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: listing });
      case 'tools/call': {
        const name = String(params.name || '');
        const token = params._meta && params._meta.progressToken;
        const state = { cancelled: false, lastProgress: 0 };
        if (wantsReply) session.active.set(msg.id, state);
        const ctx = {
          cancelled: () => state.cancelled,
          progress: (progress, total, message) => {
            if (token === undefined || token === null || !session.notify) return;
            const now = Date.now();
            if (now - state.lastProgress < 250) return;
            state.lastProgress = now;
            session.notify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress, total, message } });
          }
        };
        const started = performance.now();
        const r = await invoke(name, params.arguments, ctx);
        if (wantsReply) session.active.delete(msg.id);
        debug(`${name} ${r.ok ? 'ok' : 'failed'} in ${(performance.now() - started).toFixed(1)} ms`);
        if (r.unknown) return fail(-32602, r.error);
        if (state.cancelled && session.dropCancelled) return null;
        return reply(r.ok ? { content: [{ type: 'text', text: toText(r.result) }] } : { content: [{ type: 'text', text: r.error }], isError: true });
      }
      case 'notifications/cancelled': {
        const state = session.active.get(params.requestId);
        if (state) state.cancelled = true;
        return null;
      }
      case 'resources/list': return reply({ resources: [] });
      case 'resources/templates/list': return reply({ resourceTemplates: [] });
      case 'prompts/list': return reply({ prompts: [] });
      case 'logging/setLevel': return reply({});
      default:
        return msg.method.startsWith('notifications/') ? null : fail(-32601, 'Method not found: ' + msg.method);
    }
  }

  const newSession = (extra = {}) => ({ protocol: PROTOCOLS[0], client: 'MCP client', active: new Map(), notify: null, dropCancelled: false, ...extra });
  return { handle, newSession, bridge, host, tools };
}

// --------------------------------------------------------------------------- stdio
function runStdio() {
  const server = createServer({ transportName: 'stdio' });
  const write = (obj) => { try { process.stdout.write(JSON.stringify(obj) + '\n'); } catch { /* the client went away */ } };
  const session = server.newSession({ notify: write, dropCancelled: true });
  let pending = '';
  let open = 0, ended = false;
  const maybeExit = () => { if (ended && open === 0) { server.bridge.close(); process.exit(0); } };

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    pending += chunk;
    let idx;
    while ((idx = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, idx).replace(/\r$/, '');
      pending = pending.slice(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); }
      catch { write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
      open++;
      server.handle(msg, session)
        .then((out) => { if (out) write(out); })
        .catch((e) => { log('unexpected failure:', e && e.stack ? e.stack : String(e)); })
        .finally(() => { open--; maybeExit(); });
    }
  });
  process.stdin.on('end', () => { ended = true; maybeExit(); });
  process.stdout.on('error', () => process.exit(0));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.bridge.close(); process.exit(0); });
  debug(`stdio server ready (library ${server.host.libVersion})`);
}

// ---------------------------------------------------------------------------- http
function httpSecret() {
  const file = path.join(HOME, 'http-token');
  try { const t = fs.readFileSync(file, 'utf8').trim(); if (t.length >= 24) return t; } catch { /* create below */ }
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const fresh = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(file, fresh + '\n', { mode: 0o600 });
  return fresh;
}

function sameSecret(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function runHttp(flags = {}) {
  const hostName = String(flags.host || '127.0.0.1');
  const port = parseInt(flags.port || process.env.AUDITION_MCP_HTTP_PORT || '8787', 10);
  const noAuth = !!flags['no-auth'];
  const loopback = hostName === '127.0.0.1' || hostName === 'localhost' || hostName === '::1';
  if (noAuth && !loopback) { log('--no-auth is only allowed when listening on 127.0.0.1.'); process.exit(2); }
  const secret = noAuth ? '' : httpSecret();
  const allowedOrigins = new Set(String(flags['allow-origin'] || '').split(',').map((o) => o.trim()).filter(Boolean));
  const server = createServer({ transportName: 'http' });
  server.bridge.clientName = 'HTTP client';
  server.bridge.startAutoReconnect();
  const session = server.newSession();

  const send = (res, code, body, headers = {}) => {
    const text = body === null ? '' : JSON.stringify(body);
    res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store', ...headers });
    res.end(text);
  };

  const web = http.createServer((req, res) => {
    const origin = req.headers.origin;
    // A browser page must not be able to reach this server (DNS rebinding, drive-by requests).
    if (origin && !allowedOrigins.has(origin)) return send(res, 403, { error: 'Origin not allowed' });
    const cors = origin ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'content-type, authorization, mcp-protocol-version, mcp-session-id', 'Access-Control-Allow-Methods': 'POST, OPTIONS', Vary: 'Origin' } : {};
    let pathname;
    try { pathname = new URL(req.url, 'http://local').pathname.replace(/\/+$/, '') || '/'; }
    catch { return send(res, 400, { error: 'Bad request' }, cors); }
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (pathname === '/health') return send(res, 200, { ok: true, name: 'audition-mcp', version: VERSION, audition: server.bridge.connected }, cors);
    const match = /^\/mcp(?:\/([A-Za-z0-9_-]{16,}))?$/.exec(pathname);
    if (!match) return send(res, 404, { error: 'Not found. The MCP endpoint is /mcp' }, cors);
    if (!noAuth) {
      const bearer = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
      const given = (bearer && bearer[1]) || match[1] || '';
      if (!given || !sameSecret(given, secret)) return send(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer', ...cors });
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'This server answers POST only (no server-initiated stream).' }, { Allow: 'POST, OPTIONS', ...cors });

    const chunks = [];
    let size = 0, tooBig = false;
    req.on('data', (c) => { size += c.length; if (size > 32 * 1024 * 1024) { tooBig = true; req.destroy(); } else chunks.push(c); });
    req.on('error', () => {});
    req.on('end', async () => {
      if (tooBig) return;
      let msg;
      try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, cors); }
      try {
        const out = await server.handle(msg, session);
        if (out === null) { res.writeHead(202, cors); res.end(); } else send(res, 200, out, cors);
      } catch (e) {
        log('unexpected failure:', e && e.stack ? e.stack : String(e));
        send(res, 500, { jsonrpc: '2.0', id: msg && msg.id !== undefined ? msg.id : null, error: { code: -32603, message: 'Internal error' } }, cors);
      }
    });
  });
  web.on('error', (e) => { log(e.code === 'EADDRINUSE' ? `Port ${port} is already in use. Pick another with --port.` : 'HTTP server error: ' + e.message); process.exit(1); });
  web.listen(port, hostName, () => {
    const base = `http://${hostName.includes(':') ? '[' + hostName + ']' : hostName}:${port}/mcp`;
    const lines = [`Audition MCP ${VERSION} is listening (HTTP).`, ''];
    if (noAuth) lines.push(`  Endpoint:  ${base}`, '  No secret is required (--no-auth). Anything on this computer can use it.');
    else lines.push(`  Endpoint:  ${base}`, '             send the header  Authorization: Bearer ' + secret, '',
      '  For clients that cannot send a header, put the secret in the address:', `             ${base}/${secret}`, '',
      `  The secret is kept in ${path.join(HOME, 'http-token')} - delete that file to get a new one.`);
    lines.push('', '  ChatGPT on the web cannot reach 127.0.0.1 directly: see the README, "ChatGPT on the web".', '  Stop with Ctrl+C.', '');
    process.stderr.write(lines.join('\n') + '\n');
  });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.bridge.close(); web.close(); process.exit(0); });
  return { web, server, secret };
}

// --------------------------------------------------------------- install / doctor
function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question + ' [Y/n] ', (answer) => { rl.close(); resolve(!/^n/i.test(answer.trim())); }));
}

async function cmdInstall(flags) {
  const out = (line = '') => process.stdout.write(line + '\n');
  out(`Audition MCP ${VERSION} - install`);
  out();
  const p = setup.paths();
  if (!p.supported) out('Note: Adobe Audition exists for macOS and Windows only. Continuing anyway.');
  const app = flags.here ? { location: path.resolve(HERE, '..'), copied: false } : setup.installApp();
  const entry = path.join(app.location, 'server', 'audition-mcp.mjs');
  out((app.copied ? '1. Copied the server to ' : '1. Server location: ') + app.location);
  const ext = setup.installExtension();
  ext.steps.forEach((step, k) => out(`${k + 2}. ${step}`));
  let wantClaude = !!(flags.claude || flags.all), wantChatgpt = !!(flags.chatgpt || flags.all);
  if (flags.ask && process.stdin.isTTY) {
    out();
    if (!wantClaude) wantClaude = await ask('Add Audition MCP to Claude Desktop?');
    if (!wantChatgpt) wantChatgpt = await ask('Add Audition MCP to the ChatGPT desktop app / Codex?');
  }
  out();
  if (wantClaude) {
    const r = setup.registerClaudeDesktop(entry);
    out(r.ok ? `Claude Desktop: added "audition" to ${r.file}${r.backup ? ' (previous version saved as ' + path.basename(r.backup) + ')' : ''}. Quit and reopen Claude.` : `Claude Desktop: ${r.reason}`);
  }
  if (wantChatgpt) {
    const r = setup.registerCodex(entry);
    out(`ChatGPT desktop / Codex: added [mcp_servers.audition] to ${r.file}${r.backup ? ' (previous version saved as ' + path.basename(r.backup) + ')' : ''}. Restart the app.`);
  }
  if (!wantClaude && !wantChatgpt) {
    out('Not registered with any app yet. Either run this again with --claude / --chatgpt, or add it by hand:');
    out(`  command: ${setup.nodeCommand()}`);
    out(`  args:    ${entry}`);
  }
  out();
  out('Next: ' + ext.next);
  const found = setup.findAudition();
  if (!found.length && p.supported) out('Heads-up: Adobe Audition was not found in the usual applications folder on this computer.');
  out();
}

async function cmdUninstall(flags) {
  const out = (line = '') => process.stdout.write(line + '\n');
  setup.uninstallExtension({ keepDebugMode: !flags['reset-debug-mode'] }).steps.forEach((s) => out(s));
  setup.unregisterClients().forEach((s) => out(s));
  const app = path.join(HOME, 'app');
  if (fs.existsSync(app) && path.resolve(HERE, '..') !== path.resolve(app)) { fs.rmSync(app, { recursive: true, force: true }); out('Removed ' + app); }
  if (flags.purge) { fs.rmSync(HOME, { recursive: true, force: true }); out('Removed ' + HOME); }
  out('Done. Restart Audition, Claude and ChatGPT to finish.');
}

async function cmdDoctor() {
  const out = (line = '') => process.stdout.write(line + '\n');
  const mark = (ok) => (ok ? '  ok   ' : '  --   ');
  out(`Audition MCP ${VERSION} - doctor`);
  out(`  Node ${process.version} on ${process.platform} (${process.arch})`);
  out();
  const c = setup.checkSetup();
  out(mark(c.auditionInstalled.length) + (c.auditionInstalled.length ? 'Audition found: ' + c.auditionInstalled.map((a) => path.basename(a)).join(', ') : 'Audition not found in the usual applications folder'));
  out(mark(c.extension.installed) + (c.extension.installed ? 'Bridge panel installed' + (c.extension.upToDate ? '' : ' (different version - run install again)') : 'Bridge panel not installed') + '  ' + c.extension.location);
  out(mark(c.unsignedExtensionsAllowed) + (c.unsignedExtensionsAllowed ? 'Unsigned Adobe extensions allowed (CEP ' + c.debugModeVersions.join(', ') + ')' : 'Unsigned Adobe extensions not allowed yet (PlayerDebugMode)'));
  out(mark(c.secretFile) + 'Secret file ' + path.join(HOME, 'token'));
  out(mark(c.auditionRunning) + (c.auditionRunning ? 'Audition is running' : 'Audition is not running'));
  const server = createServer({ transportName: 'doctor' });
  server.bridge.clientName = 'doctor';
  try {
    const info = await server.bridge.connect();
    out(mark(true) + `Bridge answering on 127.0.0.1:${info.port} (${info.app} ${info.appVersion}, ${info.role === 'panel' ? 'running in the panel' : 'background service'})`);
    const time = async (fn, count) => { const t = []; for (let k = 0; k < count; k++) { const a = performance.now(); await fn(); t.push(performance.now() - a); } t.sort((x, y) => x - y); return t; };
    const ping = await time(() => server.bridge.ping(), 200);
    out(`         socket round trip:   median ${ping[100].toFixed(3)} ms`);
    const first = performance.now();
    const app = await server.host.call('appInfo', {});
    out(`         first call (loads the helper library): ${(performance.now() - first).toFixed(1)} ms`);
    const evals = await time(() => server.host.run('1'), 200);
    out(`         script round trip:   median ${evals[100].toFixed(2)} ms, slowest of 200: ${evals[199].toFixed(2)} ms`);
    out(`         ${app.value.name} ${app.value.version}, ${app.value.documentCount} document(s) open`);
  } catch (e) {
    out(mark(false) + describeError(e).split('\n').join('\n         '));
    if (c.next_steps.length) { out(); out('What to do:'); c.next_steps.forEach((s, k) => out(`  ${k + 1}. ${s}`)); }
  }
  server.bridge.close();
  out();
}

// ---------------------------------------------------------------------------- main
async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  // A long-lived server should log a stray failure and keep serving, not vanish in the middle of a session.
  process.on('unhandledRejection', (e) => log('unhandled rejection:', e && e.stack ? e.stack : String(e)));
  process.on('uncaughtException', (e) => { if (e && e.code === 'EPIPE') process.exit(0); log('uncaught exception:', e && e.stack ? e.stack : String(e)); });
  if (flags.help || command === 'help') { process.stdout.write(HELP); return; }
  if (flags.version || command === 'version') { process.stdout.write(VERSION + '\n'); return; }
  switch (command) {
    case 'http': runHttp(flags); return;
    case 'install': await cmdInstall(flags); return;
    case 'uninstall': await cmdUninstall(flags); return;
    case 'doctor': await cmdDoctor(); return;
    case null: case 'stdio':
      if (process.stdin.isTTY && command === null) {
        process.stdout.write(HELP + '\nThis program is normally started by Claude or ChatGPT, not by hand. Try "install" or "doctor".\n');
        return;
      }
      runStdio();
      return;
    default:
      process.stderr.write(`Unknown command "${command}".\n\n` + HELP);
      process.exitCode = 2;
  }
}

function startedDirectlyCheck() {
  if (!process.argv[1]) return false;
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); }
}
const startedDirectly = startedDirectlyCheck();
if (startedDirectly || process.env.AUDITION_MCP_FORCE_MAIN) {
  main().catch((e) => { log(e && e.stack ? e.stack : String(e)); process.exit(1); });
}
