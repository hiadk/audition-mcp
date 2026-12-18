/*
 * Audition MCP Bridge - core
 * ---------------------------------------------------------------------------
 * A very small TCP server that lives inside Adobe Audition (in a CEP extension
 * with Node.js enabled). It listens on 127.0.0.1 only, authenticates every
 * client with a shared secret (mutual HMAC challenge, the secret itself never
 * crosses the wire), and does exactly one job: evaluate ExtendScript in the
 * host application and hand back the result.
 *
 * Wire format: one JSON object per line (newline-delimited JSON).
 *
 *   client -> {"t":"hello","v":1,"client":"name","nonce":"<hex>"}
 *   bridge -> {"t":"challenge","nonce":"<hex>","proof":"<hmac>"}
 *   client -> {"t":"auth","proof":"<hmac>"}
 *   bridge -> {"t":"welcome","ok":true, ...info}
 *
 *   client -> {"id":1,"t":"eval","code":"...","label":"optional"}
 *   bridge -> {"id":1,"ok":true,"r":"<result string>","ms":3,"q":0}
 *   client -> {"id":2,"t":"ping"} | {"id":3,"t":"status"} | {"id":4,"t":"cancel","target":1}
 *
 * Everything the file needs is injected, so the same file runs inside CEP and
 * in plain Node (that is how the automated tests drive it).
 *
 * Syntax is deliberately ES2015 only: CEP 9 still ships Chromium 61 / Node 8.
 */
(function (root) {
  'use strict';

  var BRIDGE_VERSION = '1.0.0';
  var PROTOCOL = 1;
  var DEFAULT_PORT = 47821;
  var PORT_SPAN = 5;
  var MAX_LINE = 64 * 1024 * 1024;
  var HANDSHAKE_TIMEOUT_MS = 5000;
  var RECENT_MAX = 40;

  function createBridge(deps) {
    var net = deps.net, fs = deps.fs, os = deps.os, path = deps.path, crypto = deps.crypto;
    var evalScript = deps.evalScript;
    var hostInfo = deps.hostInfo || {};
    var role = deps.role || 'service';
    var onChange = typeof deps.onChange === 'function' ? deps.onChange : function () {};
    var proc = deps.process || (typeof process !== 'undefined' ? process : {});
    var env = proc.env || {};
    var home = deps.home || env.AUDITION_MCP_HOME || path.join(os.homedir(), '.audition-mcp');

    var token = '';
    var server = null;
    var stopped = true;
    var retryTimer = null;
    var connSeq = 0;
    var conns = {};
    var queue = [];
    var running = null;
    var pumping = false;
    var recent = [];
    var totals = { calls: 0, errors: 0, totalMs: 0, lastMs: 0, maxMs: 0, lastAt: 0 };
    var state = { phase: 'stopped', port: 0, error: null, startedAt: 0, hostedBy: null };

    var instanceKey = [hostInfo.appName || '', hostInfo.appVersion || '', proc.ppid || 0].join('|');

    // ---------------------------------------------------------------- utils
    function now() { return Date.now(); }

    function toPort(v) {
      var n = parseInt(v, 10);
      return (n > 0 && n < 65536) ? n : 0;
    }

    function mkdirp(dir) {
      if (fs.existsSync(dir)) return;
      var parent = path.dirname(dir);
      if (parent && parent !== dir) mkdirp(parent);
      try { fs.mkdirSync(dir, 448 /* 0700 */); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }

    function readConfig() {
      try { return JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')) || {}; }
      catch (e) { return {}; }
    }

    function ensureToken() {
      mkdirp(home);
      var file = path.join(home, 'token');
      var existing = '';
      try { existing = fs.readFileSync(file, 'utf8').replace(/\s+/g, ''); } catch (e) { existing = ''; }
      if (existing.length >= 32) return existing;
      var fresh = crypto.randomBytes(32).toString('hex');
      try {
        fs.writeFileSync(file, fresh + '\n', { mode: 384 /* 0600 */, flag: existing ? 'w' : 'wx' });
        return fresh;
      } catch (e) {
        // Lost a race with the MCP server creating the same file: use theirs.
        var again = fs.readFileSync(file, 'utf8').replace(/\s+/g, '');
        if (again.length >= 32) return again;
        throw e;
      }
    }

    function hmac(text) {
      return crypto.createHmac('sha256', token).update(text).digest('hex');
    }

    function safeEqual(a, b) {
      if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
      var diff = 0;
      for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
      return diff === 0;
    }

    function changed() { try { onChange(status()); } catch (e) { /* UI errors must never hurt the bridge */ } }

    function pushRecent(entry) {
      recent.push(entry);
      if (recent.length > RECENT_MAX) recent.shift();
    }

    function infoFile(port) { return path.join(home, 'bridge-' + port + '.json'); }

    function writeInfoFile() {
      try {
        fs.writeFileSync(infoFile(state.port), JSON.stringify({
          port: state.port, pid: proc.pid || 0, hostPid: proc.ppid || 0, role: role,
          bridgeVersion: BRIDGE_VERSION, app: hostInfo.appName || '', appVersion: hostInfo.appVersion || '',
          startedAt: state.startedAt
        }) + '\n');
      } catch (e) { /* informational only */ }
    }

    function removeInfoFile(port) {
      try { fs.unlinkSync(infoFile(port)); } catch (e) { /* already gone */ }
    }

    // ------------------------------------------------------------- framing
    function attachLineReader(socket, holder, onLine, onOverflow) {
      holder.parts = [];
      holder.size = 0;
      socket.setEncoding('utf8');
      socket.on('data', function (chunk) {
        var start = 0, idx;
        while ((idx = chunk.indexOf('\n', start)) !== -1) {
          var piece = chunk.slice(start, idx);
          var line = holder.parts.length ? holder.parts.join('') + piece : piece;
          holder.parts.length = 0;
          holder.size = 0;
          start = idx + 1;
          if (line.length) onLine(line);
          if (holder.closed || holder.dropped) return;
        }
        if (start < chunk.length) {
          holder.parts.push(start ? chunk.slice(start) : chunk);
          holder.size += chunk.length - start;
          if (holder.size > MAX_LINE) onOverflow();
        }
      });
    }

    function send(conn, obj) {
      if (conn.closed) return;
      try { conn.socket.write(JSON.stringify(obj) + '\n'); } catch (e) { /* socket is going away */ }
    }

    // ---------------------------------------------------------- connections
    function onConnection(socket) {
      var conn = {
        id: ++connSeq, socket: socket, stage: 'hello', name: '', closed: false,
        since: now(), calls: 0, clientNonce: '', serverNonce: ''
      };
      conns[conn.id] = conn;
      try { socket.setNoDelay(true); } catch (e) { /* not fatal */ }

      var helloTimer = setTimeout(function () {
        if (conn.stage !== 'ready') drop(conn);
      }, HANDSHAKE_TIMEOUT_MS);

      function closed() {
        if (conn.closed) return;
        conn.closed = true;
        clearTimeout(helloTimer);
        delete conns[conn.id];
        // Forget queued work of a client that went away; a running script cannot be interrupted.
        queue = queue.filter(function (job) { return job.conn !== conn; });
        changed();
      }
      socket.on('close', closed);
      socket.on('error', closed);

      attachLineReader(socket, conn, function (line) {
        var msg;
        try { msg = JSON.parse(line); } catch (e) { drop(conn); return; }
        if (!msg || typeof msg !== 'object') { drop(conn); return; }
        if (conn.stage === 'ready') { onRequest(conn, msg); return; }
        handshake(conn, msg, helloTimer);
      }, function () { drop(conn); });
    }

    function drop(conn) {
      conn.dropped = true;
      if (conn.closed) return;
      try { conn.socket.destroy(); } catch (e) { /* ignore */ }
    }

    function handshake(conn, msg, helloTimer) {
      if (conn.stage === 'hello' && msg.t === 'hello' && typeof msg.nonce === 'string' && msg.nonce.length >= 16 && msg.nonce.length <= 128) {
        conn.clientNonce = msg.nonce;
        conn.serverNonce = crypto.randomBytes(16).toString('hex');
        conn.name = String(msg.client || 'client').slice(0, 80);
        conn.stage = 'auth';
        send(conn, { t: 'challenge', nonce: conn.serverNonce, proof: hmac('bridge|' + conn.clientNonce + '|' + conn.serverNonce) });
        return;
      }
      if (conn.stage === 'auth' && msg.t === 'auth' && safeEqual(String(msg.proof || ''), hmac('client|' + conn.clientNonce + '|' + conn.serverNonce))) {
        conn.stage = 'ready';
        clearTimeout(helloTimer);
        send(conn, welcome());
        changed();
        return;
      }
      send(conn, { t: 'welcome', ok: false, error: 'unauthorized' });
      conn.dropped = true;
      try { conn.socket.end(); } catch (e) { /* ignore */ }
      setTimeout(function () { drop(conn); }, 250);
    }

    function welcome() {
      return {
        t: 'welcome', ok: true, protocol: PROTOCOL, bridgeVersion: BRIDGE_VERSION, role: role,
        instance: instanceKey, port: state.port, pid: proc.pid || 0, hostPid: proc.ppid || 0,
        platform: proc.platform || '', app: hostInfo.appName || '', appVersion: hostInfo.appVersion || '',
        appLocale: hostInfo.appLocale || '', startedAt: state.startedAt
      };
    }

    // -------------------------------------------------------------- requests
    function onRequest(conn, msg) {
      switch (msg.t) {
        case 'eval':
          if (typeof msg.code !== 'string') { send(conn, { id: msg.id, ok: false, error: 'eval needs a "code" string' }); return; }
          queue.push({ conn: conn, id: msg.id, code: msg.code, label: String(msg.label || '').slice(0, 60), queuedAt: now(), startedAt: 0 });
          conn.calls++;
          pump();
          return;
        case 'ping':
          send(conn, { id: msg.id, ok: true, now: now(), busy: !!running, queue: queue.length });
          return;
        case 'status':
          send(conn, { id: msg.id, ok: true, status: status() });
          return;
        case 'cancel': {
          var before = queue.length;
          queue = queue.filter(function (job) { return !(job.conn === conn && job.id === msg.target); });
          var removed = before - queue.length;
          if (removed) send(conn, { id: msg.target, ok: false, error: 'cancelled', cancelled: true });
          send(conn, { id: msg.id, ok: true, cancelled: removed > 0, running: !!(running && running.conn === conn && running.id === msg.target) });
          return;
        }
        default:
          send(conn, { id: msg.id, ok: false, error: 'unknown request type: ' + String(msg.t) });
      }
    }

    function pump() {
      if (pumping) return;
      pumping = true;
      while (!running && queue.length) {
        var job = queue.shift();
        if (!job.conn.closed) runJob(job);
      }
      pumping = false;
    }

    function runJob(job) {
      running = job;
      job.startedAt = now();
      var finished = false;
      function finish(result, err) {
        if (finished) return;
        finished = true;
        running = null;
        var ms = now() - job.startedAt;
        var failed = !!err;
        totals.calls++;
        totals.totalMs += ms;
        totals.lastMs = ms;
        totals.lastAt = now();
        if (ms > totals.maxMs) totals.maxMs = ms;
        if (failed) totals.errors++;
        pushRecent({ at: totals.lastAt, client: job.conn.name, label: job.label, ms: ms, ok: !failed });
        if (failed) send(job.conn, { id: job.id, ok: false, error: String(err && err.message ? err.message : err), ms: ms });
        else send(job.conn, { id: job.id, ok: true, r: typeof result === 'string' ? result : String(result), ms: ms, q: job.startedAt - job.queuedAt });
        changed();
        pump();
      }
      try {
        evalScript(job.code, function (result) { finish(result, null); });
      } catch (e) {
        finish(null, e);
      }
    }

    // ---------------------------------------------- client side (probe/status)
    // Used to find out whether another page of this same extension already hosts the
    // bridge, and by the status panel to show what the hosting page is doing.
    function talk(port, request, cb) {
      var done = false;
      var holder = { closed: false };
      var clientNonce = crypto.randomBytes(16).toString('hex');
      var info = null;
      var socket = net.connect({ port: port, host: '127.0.0.1' });
      var timer = setTimeout(function () { finish(null); }, 2000);
      function finish(value) {
        if (done) return;
        done = true;
        holder.closed = true;
        clearTimeout(timer);
        try { socket.destroy(); } catch (e) { /* ignore */ }
        cb(value);
      }
      socket.on('connect', function () {
        socket.write(JSON.stringify({ t: 'hello', v: PROTOCOL, client: 'bridge-' + role, nonce: clientNonce }) + '\n');
      });
      socket.on('error', function () { finish(null); });
      socket.on('close', function () { finish(null); });
      attachLineReader(socket, holder, function (line) {
        var msg;
        try { msg = JSON.parse(line); } catch (e) { finish(null); return; }
        if (msg.t === 'challenge') {
          if (!safeEqual(String(msg.proof || ''), hmac('bridge|' + clientNonce + '|' + msg.nonce))) { finish(null); return; }
          socket.write(JSON.stringify({ t: 'auth', proof: hmac('client|' + clientNonce + '|' + msg.nonce) }) + '\n');
        } else if (msg.t === 'welcome') {
          if (!msg.ok) { finish(null); return; }
          info = msg;
          if (!request) { finish(info); return; }
          socket.write(JSON.stringify(request) + '\n');
        } else if (info) {
          finish({ welcome: info, reply: msg });
        }
      }, function () { finish(null); });
    }

    // ------------------------------------------------------------- lifecycle
    function basePort() {
      return toPort(deps.port) || toPort(env.AUDITION_MCP_PORT) || toPort(readConfig().port) || DEFAULT_PORT;
    }

    function start() {
      if (!stopped) return;
      stopped = false;
      state.phase = 'starting';
      state.error = null;
      try { token = ensureToken(); }
      catch (e) { fail('Cannot create ' + path.join(home, 'token') + ': ' + e.message); return; }
      attempt(0);
    }

    function fail(message) {
      state.phase = 'error';
      state.error = message;
      changed();
      clearTimeout(retryTimer);
      retryTimer = setTimeout(function () {
        if (stopped) return;
        state.phase = 'starting';
        try { token = ensureToken(); } catch (e) { fail('Cannot create token file: ' + e.message); return; }
        attempt(0);
      }, 10000);
    }

    function attempt(offset) {
      if (stopped) return;
      var base = basePort();
      if (offset >= PORT_SPAN) { fail('Ports ' + base + '-' + (base + PORT_SPAN - 1) + ' are all in use'); return; }
      var port = base + offset;
      var listening = false;
      var srv = net.createServer(onConnection);
      srv.on('error', function (err) {
        if (listening) { state.error = String(err && err.message); changed(); return; }
        if (err && err.code === 'EADDRINUSE') {
          talk(port, null, function (info) {
            if (stopped) return;
            if (info && info.instance === instanceKey) standby(port, info);
            else attempt(offset + 1);
          });
        } else {
          fail('Cannot listen on 127.0.0.1:' + port + ': ' + String(err && err.message));
        }
      });
      srv.listen(port, '127.0.0.1', function () {
        if (stopped) { try { srv.close(); } catch (e) { /* ignore */ } return; }
        listening = true;
        server = srv;
        state.phase = 'listening';
        state.port = port;
        state.hostedBy = role;
        state.startedAt = now();
        state.error = null;
        writeInfoFile();
        changed();
      });
    }

    // Another page of this extension (in this same Audition) already hosts the bridge.
    // Stay out of the way, and take over if that page ever disappears.
    function standby(port, info) {
      state.phase = 'standby';
      state.port = port;
      state.hostedBy = info.role || 'other';
      state.error = null;
      changed();
      clearTimeout(retryTimer);
      retryTimer = setTimeout(function () {
        if (stopped) return;
        talk(port, null, function (again) {
          if (stopped) return;
          if (again && again.instance === instanceKey) standby(port, again);
          else { state.phase = 'starting'; attempt(0); }
        });
      }, 3000);
    }

    function stop() {
      stopped = true;
      clearTimeout(retryTimer);
      var port = state.port;
      var wasListening = state.phase === 'listening';
      Object.keys(conns).forEach(function (id) { drop(conns[id]); });
      if (server) { try { server.close(); } catch (e) { /* ignore */ } server = null; }
      if (wasListening) removeInfoFile(port);
      queue = [];
      state.phase = 'stopped';
      changed();
    }

    function status() {
      var list = Object.keys(conns).map(function (id) {
        var c = conns[id];
        return { name: c.name, since: c.since, calls: c.calls, ready: c.stage === 'ready' };
      });
      return {
        bridgeVersion: BRIDGE_VERSION, protocol: PROTOCOL, role: role, phase: state.phase, port: state.port,
        hostedBy: state.hostedBy, error: state.error, startedAt: state.startedAt, now: now(),
        pid: proc.pid || 0, hostPid: proc.ppid || 0, platform: proc.platform || '',
        app: hostInfo.appName || '', appVersion: hostInfo.appVersion || '', home: home,
        clients: list, queue: queue.length,
        running: running ? { label: running.label, client: running.conn.name, ms: now() - running.startedAt } : null,
        totals: totals, recent: recent.slice(-RECENT_MAX)
      };
    }

    // Status as seen by whoever hosts the bridge (this page, or the page we stand by for).
    function liveStatus(cb) {
      if (state.phase !== 'standby') { cb(status()); return; }
      talk(state.port, { id: 1, t: 'status' }, function (res) {
        if (res && res.reply && res.reply.ok && res.reply.status) {
          var remote = res.reply.status;
          remote.viewedFrom = role;
          cb(remote);
        } else cb(status());
      });
    }

    return { start: start, stop: stop, status: status, liveStatus: liveStatus, version: BRIDGE_VERSION, home: home };
  }

  var api = { createBridge: createBridge, BRIDGE_VERSION: BRIDGE_VERSION, PROTOCOL: PROTOCOL, DEFAULT_PORT: DEFAULT_PORT, PORT_SPAN: PORT_SPAN };
  if (root) root.AuditionMcpBridge = api;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
