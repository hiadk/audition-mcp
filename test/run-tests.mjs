#!/usr/bin/env node
/*
 * Audition MCP - automated tests.
 *
 *     npm test
 *
 * Everything runs against a simulated Audition (test/mock-audition.mjs): an ECMAScript-3-only
 * script engine with Adobe's published scripting object model. The real bridge core, the real
 * helper library and the real server are used; the MCP side is driven by the official SDK client.
 * What this cannot prove is how the real application behaves - see the README, "Testing".
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as acorn from 'acorn';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startAudition, tempDir, freePort, until, ROOT, createBridge } from './harness.mjs';
import { check as es3check } from './es3check.mjs';
import { createMockAudition } from './mock-audition.mjs';

const require = createRequire(import.meta.url);
const SERVER = path.join(ROOT, 'server', 'audition-mcp.mjs');
const only = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const verbose = process.argv.includes('--verbose');
const results = [];
let section = '';

function group(name) { section = name; process.stdout.write(`\n${name}\n`); }
async function test(name, fn) {
  if (only.length && !only.some((o) => (section + ' ' + name).toLowerCase().includes(o.toLowerCase()))) return;
  const t0 = performance.now();
  try {
    await fn();
    results.push({ name, ok: true });
    process.stdout.write(`  ok    ${name}  (${(performance.now() - t0).toFixed(0)} ms)\n`);
  } catch (e) {
    results.push({ name, ok: false, error: e });
    process.stdout.write(`  FAIL  ${name}\n        ${String(e && e.stack ? e.stack : e).split('\n').slice(0, verbose ? 30 : 6).join('\n        ')}\n`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------------ fixtures
const work = tempDir('aumcp-test-');
function writeWav(file, { sr = 48000, ch = 2, seconds = 2, gen = (t) => 0.5 * Math.sin(2 * Math.PI * 440 * t) } = {}) {
  const frames = Math.round(sr * seconds), data = frames * ch * 2, buf = Buffer.alloc(44 + data);
  buf.write('RIFF', 0, 'latin1'); buf.writeUInt32LE(36 + data, 4); buf.write('WAVEfmt ', 8, 'latin1');
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(ch, 22); buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * ch * 2, 28); buf.writeUInt16LE(ch * 2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'latin1'); buf.writeUInt32LE(data, 40);
  let o = 44;
  for (let k = 0; k < frames; k++) for (let c = 0; c < ch; c++) { buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(gen(k / sr, c) * 32767))), o); o += 2; }
  fs.writeFileSync(file, buf);
  return file;
}
const TONE = writeWav(path.join(work, 'tone.wav'));
const TAKES = [1, 2, 3].map((k) => writeWav(path.join(work, `take ${k}.wav`), { seconds: 1 + k * 0.5 }));
const GAPPY = writeWav(path.join(work, 'gappy.wav'), { seconds: 4, gen: (t) => ((t < 1) || (t >= 2.5)) ? 0.5 * Math.sin(2 * Math.PI * 440 * t) : 0 });
const SESSION = path.join(work, 'mix.sesx');
fs.writeFileSync(SESSION, '<sesx/>');

// A client talking MCP over stdio to a freshly started server process.
async function startClient({ home, port, extraEnv = {}, clientName = 'claude-ai' }) {
  const env = { ...process.env, AUDITION_MCP_HOME: home, ...extraEnv };
  if (port) env.AUDITION_MCP_PORT = String(port); else delete env.AUDITION_MCP_PORT;
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env, stderr: verbose ? 'inherit' : 'ignore' });
  const client = new Client({ name: clientName, version: '1.0.0' });
  await client.connect(transport);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content && r.content[0] ? r.content[0].text : '';
    let data = null;
    if (!r.isError) { try { data = JSON.parse(text); } catch { data = text; } }
    return { isError: !!r.isError, text, data };
  };
  const good = async (name, args) => { const r = await call(name, args); assert.equal(r.isError, false, `${name} failed: ${r.text}`); return r.data; };
  const bad = async (name, args) => { const r = await call(name, args); assert.equal(r.isError, true, `${name} should have failed but returned: ${r.text.slice(0, 200)}`); return r.text; };
  return { client, transport, call, good, bad, close: () => client.close() };
}

// Raw protocol access to the bridge, for the tests that need to misbehave.
function rawSocket(port) {
  const socket = net.connect({ port, host: '127.0.0.1' });
  const lines = [];
  let buf = '', closed = false;
  socket.setEncoding('utf8');
  socket.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) !== -1) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  socket.on('close', () => { closed = true; });
  socket.on('error', () => { closed = true; });
  return {
    socket, lines,
    send: (obj) => socket.write((typeof obj === 'string' ? obj : JSON.stringify(obj)) + '\n'),
    next: async () => { await until(() => lines.length > 0 || closed, 3000); return lines.shift(); },
    isClosed: () => closed,
    waitClosed: () => until(() => closed, 3000)
  };
}
const hmac = (token, text) => crypto.createHmac('sha256', token).update(text).digest('hex');
async function rawHandshake(port, token) {
  const s = rawSocket(port);
  const nonce = crypto.randomBytes(16).toString('hex');
  await new Promise((r) => s.socket.once('connect', r));
  s.send({ t: 'hello', v: 1, client: 'raw-test', nonce });
  const challenge = await s.next();
  assert.equal(challenge.t, 'challenge');
  assert.equal(challenge.proof, hmac(token, `bridge|${nonce}|${challenge.nonce}`), 'bridge must prove it knows the secret');
  s.send({ t: 'auth', proof: hmac(token, `client|${nonce}|${challenge.nonce}`) });
  const welcome = await s.next();
  return { s, welcome };
}

// =============================================================================== tests
group('Static checks');

await test('helper library is ECMAScript 3 and plain ASCII', async () => {
  const file = path.join(ROOT, 'server', 'host-lib.jsx');
  assert.deepEqual(es3check(file), []);
  assert.equal(/[^\x00-\x7f]/.test(fs.readFileSync(file, 'utf8')), false);
});

await test('panel scripts use nothing newer than ES2015 (CEP 9 runs Chromium 61)', async () => {
  const dir = path.join(ROOT, 'cep', 'com.auditionmcp.bridge', 'js');
  for (const f of fs.readdirSync(dir)) acorn.parse(fs.readFileSync(path.join(dir, f), 'utf8'), { ecmaVersion: 2015, sourceType: 'script' });
});

await test('extension manifest is well formed and names both extensions', async () => {
  const xml = fs.readFileSync(path.join(ROOT, 'cep', 'com.auditionmcp.bridge', 'CSXS', 'manifest.xml'), 'utf8');
  const stack = [];
  for (const m of xml.replace(/<!--[\s\S]*?-->/g, '').replace(/<\?[\s\S]*?\?>/g, '').matchAll(/<(\/?)([A-Za-z:]+)([^>]*?)(\/?)>/g)) {
    if (m[1]) assert.equal(stack.pop(), m[2], 'mismatched closing tag ' + m[2]);
    else if (!m[4]) stack.push(m[2]);
  }
  assert.deepEqual(stack, []);
  for (const needle of ['com.auditionmcp.service', 'com.auditionmcp.panel', 'Host Name="AUDT"', '--enable-nodejs', './service.html', './panel.html', '<AutoVisible>false</AutoVisible>'])
    assert.ok(xml.includes(needle), 'manifest should contain ' + needle);
  for (const f of ['service.html', 'panel.html', 'js/bridge-core.js', 'js/cep-env.js', 'js/service.js', 'js/panel.js', 'css/panel.css'])
    assert.ok(fs.existsSync(path.join(ROOT, 'cep', 'com.auditionmcp.bridge', f)), f + ' is missing');
});

await test('every tool has a valid name, description, annotations and JSON Schema', async () => {
  const { createServer } = await import(SERVER);
  const { tools } = createServer({ transportName: 'test' });
  const Ajv = require('ajv');
  const ajv = new (Ajv.default || Ajv)({ strict: false });
  assert.ok(tools.length >= 25);
  const names = new Set();
  for (const t of tools) {
    assert.match(t.name, /^audition_[a-z_]{2,50}$/);
    assert.ok(!names.has(t.name), 'duplicate ' + t.name); names.add(t.name);
    assert.ok(t.description.length > 40 && t.description.length < 1100, `${t.name}: description length ${t.description.length}`);
    assert.equal(typeof t.annotations.readOnlyHint, 'boolean');
    assert.equal(t.inputSchema.type, 'object');
    ajv.compile(t.inputSchema);
    assert.equal(typeof t.handler, 'function');
  }
});

// ------------------------------------------------------------------------------------
group('Bridge (the part that runs inside Audition)');

await test('creates a private secret file and proves its identity before accepting a client', async () => {
  const home = tempDir(), port = await freePort();
  const sim = startAudition({ home, port });
  await until(() => sim.bridge.status().phase === 'listening');
  const token = fs.readFileSync(path.join(home, 'token'), 'utf8').trim();
  assert.equal(token.length, 64);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home, 'token')).mode & 0o777, 0o600);
  const { s, welcome } = await rawHandshake(port, token);
  assert.equal(welcome.ok, true);
  assert.equal(welcome.app, 'AUDT');
  assert.equal(welcome.port, port);
  s.send({ id: 7, t: 'eval', code: '1+1' });
  const r = await s.next();
  assert.deepEqual({ id: r.id, ok: r.ok, r: r.r }, { id: 7, ok: true, r: '2' });
  assert.ok(fs.existsSync(path.join(home, `bridge-${port}.json`)));
  s.socket.destroy();
  sim.stop();
  assert.equal(fs.existsSync(path.join(home, `bridge-${port}.json`)), false);
});

await test('refuses a client that does not know the secret, and never runs its script', async () => {
  const home = tempDir(), port = await freePort();
  const sim = startAudition({ home, port });
  await until(() => sim.bridge.status().phase === 'listening');
  const before = sim.mock.evalCount();
  const s = rawSocket(port);
  await new Promise((r) => s.socket.once('connect', r));
  s.send({ t: 'hello', v: 1, client: 'intruder', nonce: 'a'.repeat(32) });
  const challenge = await s.next();
  s.send({ t: 'auth', proof: hmac('wrong-secret', `client|${'a'.repeat(32)}|${challenge.nonce}`) });
  const welcome = await s.next();
  assert.equal(welcome.ok, false);
  s.send({ id: 1, t: 'eval', code: 'app.quit()' });
  await s.waitClosed();
  assert.equal(sim.mock.evalCount(), before);
  sim.stop();
});

await test('drops garbage, eval-before-login and browser-style HTTP requests', async () => {
  const home = tempDir(), port = await freePort();
  const sim = startAudition({ home, port });
  await until(() => sim.bridge.status().phase === 'listening');
  const before = sim.mock.evalCount();
  for (const payload of ['this is not json', JSON.stringify({ id: 1, t: 'eval', code: 'app.quit()' }),
    'POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: text/plain\r\n\r\n{"id":1,"t":"eval","code":"app.quit()"}']) {
    const s = rawSocket(port);
    await new Promise((r) => s.socket.once('connect', r));
    s.send(payload);
    await s.waitClosed();
  }
  assert.equal(sim.mock.evalCount(), before);
  sim.stop();
});

await test('runs scripts strictly one at a time, in order, and can cancel queued ones', async () => {
  const home = tempDir(), port = await freePort();
  const sim = startAudition({ home, port });
  await until(() => sim.bridge.status().phase === 'listening');
  const token = fs.readFileSync(path.join(home, 'token'), 'utf8').trim();
  const { s } = await rawHandshake(port, token);
  s.send({ id: 1, t: 'eval', code: '/*@@delay:150*/ $.global.order = "a"; "first"' });
  for (let k = 2; k <= 40; k++) s.send({ id: k, t: 'eval', code: `$.global.order += "${k},"; ${k}` });
  s.send({ id: 900, t: 'cancel', target: 40 });
  s.send({ id: 901, t: 'ping' });
  const got = [];
  await until(() => { while (s.lines.length) got.push(s.lines.shift()); return got.filter((m) => m.id <= 40).length === 40; }, 5000);
  const evals = got.filter((m) => m.id <= 39).map((m) => m.id);
  assert.deepEqual(evals, Array.from({ length: 39 }, (_, k) => k + 1), 'results must come back in submission order');
  assert.equal(got.find((m) => m.id === 40).cancelled, true);
  assert.equal(got.find((m) => m.id === 900).cancelled, true);
  const ping = got.find((m) => m.id === 901);
  assert.equal(ping.ok, true);
  assert.equal(ping.busy, true, 'ping answers while a script is running');
  s.send({ id: 950, t: 'eval', code: '$.global.order' });
  const order = await s.next();
  assert.equal(order.r, 'a' + Array.from({ length: 38 }, (_, k) => `${k + 2},`).join(''));
  s.send({ id: 951, t: 'status' });
  const st = (await s.next()).status;
  assert.equal(st.totals.calls, 40);
  assert.equal(st.clients[0].name, 'raw-test');
  s.socket.destroy();
  sim.stop();
});

await test('a second page of the same Audition stands by and takes over when the first one goes', async () => {
  const home = tempDir(), port = await freePort();
  const first = startAudition({ home, port, role: 'service' });
  await until(() => first.bridge.status().phase === 'listening');
  const second = startAudition({ home, port, role: 'panel' });
  await until(() => second.bridge.status().phase === 'standby');
  assert.equal(second.bridge.status().hostedBy, 'service');
  const live = await new Promise((r) => second.bridge.liveStatus(r));
  assert.equal(live.phase, 'listening');
  assert.equal(live.viewedFrom, 'panel');
  first.stop();
  await until(() => second.bridge.status().phase === 'listening', 8000);
  assert.equal(second.bridge.status().port, port);
  second.stop();
});

await test('moves to the next port when another program (or another Audition) holds the first', async () => {
  const home = tempDir(), port = await freePort();
  const squatter = net.createServer((sock) => sock.on('data', () => sock.write('hello there\n')));
  await new Promise((r) => squatter.listen(port, '127.0.0.1', r));
  const sim = startAudition({ home, port });
  await until(() => sim.bridge.status().phase === 'listening');
  assert.equal(sim.bridge.status().port, port + 1);
  // a different Audition instance gets its own port as well
  const other = startAudition({ home, port, ppid: 9999 });
  await until(() => other.bridge.status().phase === 'listening');
  assert.equal(other.bridge.status().port, port + 2);
  // the server finds the bridge behind the squatter
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ port }));
  const c = await startClient({ home, port: 0 });
  const st = await c.good('audition_status');
  assert.equal(st.connected, true);
  assert.equal(st.bridge.address, '127.0.0.1:' + (port + 1));
  await c.close();
  sim.stop(); other.stop(); squatter.close();
});

// ------------------------------------------------------------------------------------
group('MCP server over stdio (official SDK client)');

const home = tempDir();
const port = await freePort();
let sim = startAudition({ home, port });
await until(() => sim.bridge.status().phase === 'listening');
const c = await startClient({ home, port });

await test('handshake: server info, instructions, tool list', async () => {
  const info = c.client.getServerVersion();
  assert.equal(info.name, 'audition-mcp');
  assert.ok(c.client.getInstructions().startsWith('Controls a running Adobe Audition'));
  assert.ok(c.client.getInstructions().slice(0, 512).includes('audition_status'), 'the first 512 characters must stand alone');
  const { tools } = await c.client.listTools();
  assert.equal(tools.length, 28);
  assert.ok(tools.find((t) => t.name === 'audition_list_documents').annotations.readOnlyHint);
  assert.equal(tools.find((t) => t.name === 'audition_run_script').annotations.readOnlyHint, false);
});

await test('status reports the application and the link speed', async () => {
  const st = await c.good('audition_status');
  assert.equal(st.connected, true);
  assert.equal(st.audition.version, '27.0');
  assert.equal(st.audition.documentCount, 0);
  assert.ok(st.bridge.roundTripMs < 50);
  await until(() => sim.bridge.status().clients.some((x) => x.name === 'Claude'), 2000);
});

await test('open files, list and describe documents', async () => {
  const r = await c.good('audition_open_files', { paths: [TONE, path.join(work, 'nope.wav'), SESSION] });
  assert.equal(r.opened.length, 3);
  assert.equal(r.opened[0].type, 'waveform');
  assert.equal(r.opened[0].duration, 2);
  assert.equal(r.opened[0].format.channels, 2);
  assert.match(r.opened[1].error, /File not found/);
  assert.equal(r.opened[2].type, 'multitrack');
  const again = await c.good('audition_open_files', { paths: [TONE] });
  assert.equal(again.opened[0].alreadyOpen, true);
  const docs = await c.good('audition_list_documents');
  assert.equal(docs.count, 2);
  for (const reference of ['tone.wav', TONE, 0, '0', docs.documents[0].id]) {
    const d = await c.good('audition_get_document', { document: reference });
    assert.equal(d.name, 'tone.wav', 'lookup by ' + JSON.stringify(reference));
  }
  assert.match(await c.bad('audition_get_document', { document: 'does-not-exist' }), /No open document matches/);
  assert.match(await c.bad('audition_open_files', { paths: ['relative/file.wav'] }), /not a full file path/);
});

await test('select a range, delete it, undo-style commands, markers', async () => {
  const sel = await c.good('audition_set_selection', { document: 'tone.wav', start: 0.5, end: 1.25 });
  assert.deepEqual([sel.start, sel.end], [0.5, 1.25]);
  let st = sim.mock.state().docs.find((d) => d.name === 'tone.wav');
  assert.deepEqual(st.selection, { start: 24000, end: 60000 });
  assert.equal(sel.document.active, true);
  const run = await c.good('audition_invoke_command', { commands: ['EDIT_DELETE'] });
  assert.deepEqual(run.results.map((x) => [x.command, x.invoked]), [['EDIT_DELETE', true]]);
  st = sim.mock.state().docs.find((d) => d.name === 'tone.wav');
  assert.equal(st.duration, 60000, '0.75 s removed from 2 s');
  // names are forgiving; a wrong name runs nothing at all
  const before = sim.mock.state().invoked.length;
  assert.match(await c.bad('audition_invoke_command', { commands: ['edit select all', 'EDIT_NOT_A_THING'] }), /Unknown Audition command/);
  assert.equal(sim.mock.state().invoked.length, before, 'nothing may run when one name is wrong');
  const ok = await c.good('audition_invoke_command', { commands: ['Application.COMMAND_EDIT_SELECTALL', 'edit.deselectall', 'Favorites: Fade In'] });
  assert.deepEqual(ok.results.map((x) => x.command), ['EDIT_SELECTALL', 'EDIT_DESELECTALL', 'FAVORITES_FADE_IN']);
  const all = await c.good('audition_set_selection', { mode: 'all' });
  assert.deepEqual([all.selected, all.start, all.end], [true, 0, 1.25]);
  assert.deepEqual(sim.mock.state().docs.find((d) => d.name === 'tone.wav').selection, { start: 0, end: 60000 });
  const none = await c.good('audition_set_selection', { mode: 'none' });
  assert.equal(none.commands[0].command, 'EDIT_CLEARTIMESELECTION');
  assert.equal(sim.mock.state().docs.find((d) => d.name === 'tone.wav').selection, null);
  const marks = await c.good('audition_add_markers', { markers: [{ start: 0.25, name: 'Intro' }, { start: 0.5, duration: 0.5, name: 'Verse', type: 'subclip', description: 'take 2' }] });
  assert.equal(marks.added, 2);
  assert.deepEqual(marks.markers.map((m) => [m.name, m.start, m.duration, m.type]), [['Intro', 0.25, 0, 'cue'], ['Verse', 0.5, 0.5, 'subclip']]);
  const d = await c.good('audition_get_document', { document: 'tone.wav' });
  assert.equal(d.markers.length, 2);
  assert.equal(d.duration, 1.25);
});

await test('transport: seek, play, pause, stop, loop, and waiting for it', async () => {
  let t = await c.good('audition_transport', { action: 'play', position: 0.5, document: 'tone.wav' });
  assert.equal(t.transport.playing, true);
  assert.equal(t.playhead, 0.5);
  t = await c.good('audition_transport', { action: 'loop_on' });
  assert.equal(t.transport.loop, true);
  const waiting = await c.good('audition_wait_until', { condition: 'playback_stopped', timeout_ms: 300, interval_ms: 50 });
  assert.equal(waiting.met, false);
  setTimeout(() => sim.mock.evalSync('app.transport.stop()'), 150);
  const done = await c.good('audition_wait_until', { condition: 'idle', timeout_ms: 3000, interval_ms: 50 });
  assert.equal(done.met, true);
  t = await c.good('audition_transport', { action: 'seek', position: 99 });
  assert.equal(t.playhead, 1.25, 'seeking past the end stops at the end');
  await c.good('audition_transport', { action: 'loop_off' });
  assert.match(await c.bad('audition_transport', { action: 'rewind' }), /must be one of/);
});

await test('favorites, save / export, and measuring audio', async () => {
  const fav = await c.good('audition_apply_favorites', { document: 'tone.wav', favorites: ['Normalize to -3 dB', 'Fade Out'] });
  assert.deepEqual(fav.results.map((x) => x.applied), [true, true]);
  const miss = await c.good('audition_apply_favorites', { favorites: ['No Such Favorite', 'Fade In'] });
  assert.deepEqual(miss.results.map((x) => x.applied), [false], 'stops at the first favorite that cannot be applied');
  const out = path.join(work, 'exports', 'tone copy.wav');
  const saved = await c.good('audition_save_document', { document: 'tone.wav', path: out, export_copy: true });
  assert.equal(saved.saved, true);
  assert.equal(saved.exists, true);
  assert.ok(fs.existsSync(out));
  assert.equal(saved.document.path, TONE, 'exporting a copy leaves the document on its own file');
  const plain = await c.good('audition_save_document', { document: 'tone.wav' });
  assert.equal(plain.command.command, 'FILE_SAVE');
  assert.match(await c.bad('audition_save_document', { document: 'mix.sesx', path: path.join(work, 'x.wav') }), /cannot be saved to a path/);
  const a = await c.good('audition_analyze_audio', { path: GAPPY });
  assert.equal(a.format.duration, 4);
  assert.equal(a.peakDb, -6.02);
  assert.deepEqual(a.silence.regions, [{ start: 1, end: 2.5, duration: 1.5 }]);
  assert.equal(a.sound.count, 2);
  assert.ok(a.loudnessLufs < -5 && a.loudnessLufs > -12);
  const viaDoc = await c.good('audition_analyze_audio', { document: 'tone.wav', envelope_points: 0 });
  assert.equal(viaDoc.document, 'tone.wav');
  assert.equal(viaDoc.envelope, undefined);
  assert.equal(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('audition-mcp-')).length, 0, 'the temporary export is removed');
  assert.match(await c.bad('audition_analyze_audio', { path: SESSION }), /Not a WAV file/);
});

await test('multitrack: tracks, clips, selection', async () => {
  let r = await c.good('audition_edit_tracks', { document: 'mix.sesx', operations: [
    { action: 'add', kind: 'audio', layout: 'mono', name: 'Voice', mute: false },
    { action: 'add', kind: 'bus', name: 'Reverb bus' },
    { action: 'set', track: 'Track 2', name: 'Music', solo: true },
    { action: 'set', track: 0, mute: true }
  ] });
  assert.deepEqual(r.results.map((x) => x.ok), [true, true, true, true]);
  assert.deepEqual(r.tracks.map((t) => [t.name, t.kind]), [['Track 1', 'audio'], ['Music', 'audio'], ['Voice', 'audio'], ['Reverb bus', 'bus'], ['Master', 'master']]);
  assert.equal(r.tracks[0].mute, true);
  assert.equal(r.tracks[1].solo, true);
  r = await c.good('audition_edit_clips', { document: 'mix.sesx', operations: [
    { action: 'add', file: TAKES[0], track: 'Voice', start: 1.5 },
    { action: 'add', file: TAKES[1], track: 'Voice', start: 4 },
    { action: 'add', source: 'tone.wav', track: 'new', track_name: 'FX', start: 0 }
  ] });
  assert.deepEqual(r.results.map((x) => x.ok), [true, true, true]);
  const voice = r.tracks.find((t) => t.name === 'Voice');
  assert.deepEqual(voice.clips.map((k) => [k.name, k.start, k.duration]), [['take 1.wav', 1.5, 1.5], ['take 2.wav', 4, 2]]);
  assert.ok(r.tracks.find((t) => t.name === 'FX'));
  assert.equal((await c.good('audition_list_documents')).documents.find((d) => d.active).name, 'mix.sesx', 'the session is back in front');
  r = await c.good('audition_edit_clips', { document: 'mix.sesx', operations: [
    { action: 'move', track: 'Voice', clip: 'take 2.wav', start: 10, to_track: 'Music' },
    { action: 'select', track: 'Voice', clip: 0, exclusive: true },
    { action: 'remove', track: 'FX', clip: 0 }
  ] });
  assert.deepEqual(r.results.map((x) => x.ok), [true, true, true]);
  assert.deepEqual(r.tracks.find((t) => t.name === 'Music').clips.map((k) => [k.name, k.start]), [['take 2.wav', 10]]);
  assert.equal(r.tracks.find((t) => t.name === 'Voice').clips[0].selected, true);
  assert.equal(r.tracks.find((t) => t.name === 'FX').clipCount, 0);
  r = await c.good('audition_edit_tracks', { document: 'mix.sesx', operations: [{ action: 'remove', track: 'FX' }, { action: 'remove', track: 'no such track' }] });
  assert.deepEqual(r.results.map((x) => x.ok), [true, false]);
  assert.match(r.results[1].error, /No track matches/);
  assert.match(await c.bad('audition_edit_tracks', { document: 'tone.wav', operations: [{ action: 'add' }] }), /not a multitrack session/);
});

await test('effects rack: insert, read parameters, set, preset, power, remove', async () => {
  let r = await c.good('audition_effects', { document: 'mix.sesx', track: 'Voice', operations: [
    { action: 'insert', effect: 'Parametric Equalizer', parameters: { 'HP Frequency': 120 }, preset: 'Vocal Enhancer' },
    { action: 'insert', effect: 'Hard Limiter' }
  ] });
  assert.deepEqual(r.results.map((x) => [x.ok, x.slot]), [[true, 0], [true, 1]]);
  assert.equal(r.rack.effects.length, 2);
  assert.equal(r.rack.effects[0].effect.parameters.find((p) => p.name === 'HP Frequency').value, 120);
  assert.deepEqual(r.rack.effects[1].effect.presets, ['Limit to -0.1 dB']);
  r = await c.good('audition_effects', { document: 'mix.sesx', track: 'Voice', operations: [
    { action: 'set', slot: 1, parameters: { 'Maximum Amplitude': -1 }, power: false },
    { action: 'remove', slot: 0 },
    { action: 'insert', effect: 'Not An Effect' }
  ] });
  assert.deepEqual(r.results.map((x) => x.ok), [true, true, false]);
  assert.equal(r.rack.effects.length, 1);
  assert.equal(r.rack.effects[0].power, false);
  assert.equal(r.rack.effects[0].effect.parameters[0].value, -1);
  const list = await c.good('audition_effects', { document: 'tone.wav' });
  assert.equal(list.target, 'document');
  assert.equal(list.rack.slotCount, 16);
});

await test('mixdown to a new file and save it', async () => {
  const target = path.join(work, 'exports', 'final mix.wav');
  const r = await c.good('audition_mixdown', { document: 'mix.sesx', save_to: target });
  assert.equal(r.mixdown.type, 'waveform');
  assert.equal(r.saved.saved, true);
  assert.ok(fs.existsSync(target));
  assert.match(await c.bad('audition_mixdown', { document: 'tone.wav' }), /not a multitrack session/);
});

await test('batch-process a set of files', async () => {
  const outDir = path.join(work, 'processed');
  const r = await c.good('audition_batch_process', {
    files: TAKES,
    steps: [{ favorite: 'Normalize to -3 dB' }, { select: { start: 0, end: 0.2 } }, { command: 'FAVORITES_FADE_IN' },
      { markers: [{ start: 0.1, name: 'start' }] }, { script: 'return doc.duration / doc.sampleRate;' }],
    output_dir: outDir, output_suffix: '_clean'
  });
  assert.equal(r.succeeded, 3);
  assert.equal(r.failed, 0);
  assert.deepEqual(fs.readdirSync(outDir).sort(), ['take 1_clean.wav', 'take 2_clean.wav', 'take 3_clean.wav']);
  assert.deepEqual(r.results[2].steps.map((s) => [s.step, s.ok]), [['favorite', true], ['select', true], ['command', true], ['markers', true], ['script', true]]);
  assert.equal(r.results[2].steps[4].result, 2.5);
  assert.match(await c.bad('audition_batch_process', { files: TAKES, steps: [{ favorite: 'Fade In' }] }), /Nowhere to save/);
  const partial = await c.good('audition_batch_process', { files: [TAKES[0], path.join(work, 'missing.wav'), TAKES[1]], steps: [{ favorite: 'Fade In' }], output_suffix: '_b' });
  assert.deepEqual([partial.succeeded, partial.failed], [2, 1]);
});

await test('several tools in one request', async () => {
  const r = await c.good('audition_batch', { steps: [
    { tool: 'audition_activate_document', arguments: { document: 'tone.wav' } },
    { tool: 'audition_set_selection', arguments: { start: 0, end: 0.5 } },
    { tool: 'audition_invoke_command', arguments: { commands: ['FAVORITES_FADE_IN'] } },
    { tool: 'audition_run_script', arguments: { code: 'app.activeDocument.displayName' } }
  ] });
  assert.deepEqual(r.results.map((x) => x.ok), [true, true, true, true]);
  assert.equal(r.results[3].result.result, 'tone.wav');
  const stop = await c.good('audition_batch', { steps: [
    { tool: 'audition_list_documents' }, { tool: 'audition_get_document', arguments: { document: 'nothing' } }, { tool: 'audition_list_documents' }, { tool: 'audition_batch', arguments: { steps: [] } }
  ] });
  assert.deepEqual([stop.completed, stop.of, stop.failed], [2, 4, 1]);
});

await test('scripts: results, arguments, errors, depth, raw mode, files', async () => {
  const run = (code, extra = {}) => c.good('audition_run_script', { code, ...extra });
  assert.equal((await run('1 + 1')).result, 2);
  assert.deepEqual((await run('var a = args.items; var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return { sum: s, who: args.who };', { args: { items: [1, 2, 3.5], who: 'me' } })).result, { sum: 6.5, who: 'me' });
  assert.deepEqual((await run('(function () { return [true, null, "x", 1.5, { a: [1] }]; })()')).result, [true, null, 'x', 1.5, { a: [1] }]);
  const nothing = await run('var x = 1;');
  assert.equal(nothing.result, null);
  assert.match(nothing.note, /returned nothing/);
  const text = 'h\u00e9llo \u2713 \u65e5\u672c\u8a9e \ud83d\ude00 "quotes" \\ back\nslash\ttab \u2028 end';
  assert.equal((await run('args.t + "|" + args.t.length', { args: { t: text } })).result, text + '|' + text.length);
  assert.equal((await run(`"${'\u00e9\u65e5\ud83d\ude00'}"`)).result, '\u00e9\u65e5\ud83d\ude00');
  const hostObject = (await run('app.activeDocument')).result;
  assert.equal(hostObject.__class, 'WaveDocument');
  assert.equal(hostObject.audioFormat.__class, 'AudioFormat');
  assert.equal(hostObject.audioFormat.sampleRate, undefined, 'depth 1 summarises nested application objects');
  assert.equal((await run('app.activeDocument', { depth: 2 })).result.audioFormat.sampleRate, 48000);
  assert.equal((await run('app.documents', { depth: 1 })).result[0].__class, 'WaveDocument');
  await run('$.global.keep = 41; var gone = 1;');
  assert.equal((await run('keep + 1')).result, 42);
  assert.match(await c.bad('audition_run_script', { code: 'gone' }), /Script error in Audition: gone is not defined/);
  assert.match(await c.bad('audition_run_script', { code: 'var a = ;' }), /Script error in Audition/);
  assert.match(await c.bad('audition_run_script', { code: 'throw new Error("boom")' }), /boom/);
  await run('str = 1; api = 2; M = 3; get = 4; rate = 5;');   // must not damage the helper library
  assert.equal((await c.good('audition_list_documents')).count > 0, true);
  assert.equal((await run('app.name', { raw: true })).result, 'Adobe Audition');
  assert.equal((await run('nonsense(', { raw: true })).result, 'EvalScript error.');
  const file = path.join(work, 'script.jsx');
  fs.writeFileSync(file, '\uFEFFvar d = app.activeDocument;\nd.displayName + ":" + args.n;\n');
  assert.equal((await c.good('audition_run_script_file', { path: file, args: { n: 7 } })).result, 'tone.wav:7');
  assert.equal((await run('typeof args')).result, 'object', 'args of a file run do not leak into later calls');
  assert.equal((await run('String($.global.args)')).result, 'undefined');
  fs.writeFileSync(file, 'var ok = 1;\nvar broken = app.noSuchThing.name;\n');
  assert.match(await c.bad('audition_run_script_file', { path: file }), /Script error in Audition: .*(undefined|noSuchThing)/);
  assert.match(await c.bad('audition_run_script_file', { path: path.join(work, 'nope.jsx') }), /Script file not found/);
  const many = await run('var a = []; for (var i = 0; i < 40000; i++) a.push(i); a');
  assert.equal(many.result.length, 5001);
  assert.equal(many.result[5000], '[35000 more items not shown]', 'very long lists are shortened inside Audition');
  const big = await c.call('audition_run_script', { code: 'var s = "0123456789"; while (s.length < 300000) s += s; s' });
  assert.ok(big.text.length < 151000 && /cut here/.test(big.text), 'huge answers are cut with a note');
});

await test('reference, inspection and command search read the live application', async () => {
  const ref = await c.good('audition_api_reference');
  assert.match(ref.guide, /ExtendScript/);
  assert.equal(ref.source, 'live script dictionary');
  assert.ok(ref.classes.find((k) => k.name === 'WaveDocument' && /waveform/.test(k.help)));
  const wave = await c.good('audition_api_reference', { class_name: 'WaveDocument' });
  assert.ok(wave.properties.find((p) => p.name === 'playheadPosition' && p.type === 'number' && !p.readOnly));
  assert.ok(wave.properties.find((p) => p.name === 'duration' && p.readOnly));
  const saveAs = wave.methods.find((m) => m.name === 'saveAs');
  assert.deepEqual(saveAs.args, ['path: string', 'export: boolean']);
  assert.match(saveAs.help, /Save as/, 'a method takes its description from where the application reports it');
  const appClass = await c.good('audition_api_reference', { class_name: 'Application' });
  assert.match(appClass.commandConstants, /^578 COMMAND_/);
  assert.equal(JSON.stringify(appClass).includes('COMMAND_EDIT_CUT'), false, 'command constants are not dumped into the class listing');
  const found = await c.good('audition_api_reference', { search: 'marker' });
  assert.ok(found.results.find((x) => x.className === 'WaveDocument').matches.find((m) => m.name === 'addMarker'));
  assert.match(await c.bad('audition_api_reference', { class_name: 'Nope' }), /no scripting class named/);
  const insp = await c.good('audition_inspect', { path: 'app.documents[0].markers' });
  assert.equal(insp.className, 'Array');
  const tr = await c.good('audition_inspect', { path: 'app.transport' });
  assert.deepEqual(tr.methods.map((m) => m.name).sort(), ['pause', 'play', 'record', 'stop']);
  assert.match(await c.bad('audition_inspect', { path: 'app.quit()' }), /Not a plain property path/);
  assert.match(await c.bad('audition_inspect', { path: 'app.x = 1' }), /Not a plain property path/);
  const cats = await c.good('audition_list_commands');
  assert.equal(cats.total, 578);
  assert.ok(cats.categories.find((k) => k.category === 'EDIT' && k.count === 100));
  const cmds = await c.good('audition_list_commands', { filter: 'mixdown file' });
  assert.ok(cmds.commands.find((k) => k.name === 'MULTITRACK_MIXDOWNALLTONEWFILE' && k.help));
  const enabled = await c.good('audition_list_commands', { filter: 'multitrack add', only_enabled: true, names_only: true });
  assert.equal(enabled.matched, 0, 'multitrack commands are unavailable while a waveform is in front');
  const self = await c.good('audition_self_test');
  assert.equal(self.missing.length, 0);
  assert.equal(self.commands, 578);
  assert.ok(self.timing.scriptRoundTripMs.median < 20);
});

await test('bad requests are explained instead of guessed at', async () => {
  assert.match(await c.bad('audition_open_files', {}), /"paths" is required/);
  assert.match(await c.bad('audition_open_files', { paths: [TONE], shout: true }), /unknown parameter "shout" \(known: paths\)/);
  assert.match(await c.bad('audition_set_selection', { start: 'soon', end: 2 }), /start should be number, not string/);
  assert.match(await c.bad('audition_set_selection', {}), /Give start and end in seconds/);
  assert.match(await c.bad('audition_add_markers', { markers: [{ name: 'x' }] }), /markers\[0\]: "start" is required/);
  // forgiving where the intent is obvious: null = not given, numbers as text, a single string for a list
  const ok = await c.good('audition_set_selection', { start: '0.1', end: '0.2', document: null });
  assert.deepEqual([ok.start, ok.end], [0.1, 0.2]);
  assert.equal((await c.good('audition_invoke_command', { commands: 'EDIT_DESELECTALL' })).results.length, 1);
  await assert.rejects(c.client.callTool({ name: 'audition_nope', arguments: {} }), /no tool named/);
});

await test('long work becomes a job instead of an error, and blocks nothing forever', async () => {
  const r = await c.good('audition_run_script', { code: '/*@@delay:900*/ "finally"', timeout_ms: 150 });
  assert.equal(r.status, 'running');
  assert.match(r.job_id, /^job-\d+$/);
  const st = await c.good('audition_status');
  assert.equal(st.busy.job_id, r.job_id);
  assert.match(await c.bad('audition_list_documents'), /still busy with/);
  const early = await c.good('audition_get_result', { job_id: r.job_id, wait_ms: 50 });
  assert.equal(early.status, 'running');
  const done = await c.good('audition_get_result', { job_id: r.job_id, wait_ms: 5000 });
  assert.deepEqual([done.status, done.result], ['done', 'finally']);
  assert.equal((await c.good('audition_status')).busy, undefined);
  const failing = await c.good('audition_run_script', { code: '/*@@delay:300*/ throw new Error("late failure")', timeout_ms: 100 });
  assert.match(await c.bad('audition_get_result', { job_id: failing.job_id, wait_ms: 3000 }), /late failure/);
  assert.match(await c.bad('audition_get_result', { job_id: 'job-999' }), /There is no job/);
});

await test('closing documents', async () => {
  const one = await c.good('audition_close_documents', { document: 'tone.wav' });
  assert.deepEqual(one.closed, [{ name: 'tone.wav', closed: true }]);
  const all = await c.good('audition_close_documents', { all: true });
  assert.equal(all.remaining, 0);
  assert.match(await c.bad('audition_get_document'), /No document is open/);
});

await test('Audition quitting and coming back is survived without restarting the server', async () => {
  sim.stop();
  await sleep(50);
  const down = await c.good('audition_status');
  assert.equal(down.connected, false);
  assert.ok(down.next_steps.length > 0);
  assert.match(await c.bad('audition_list_documents'), /not reachable|lost/);
  sim = startAudition({ home, port });           // a brand new Audition: the helper library is gone too
  await until(() => sim.bridge.status().phase === 'listening');
  const docs = await c.good('audition_list_documents');
  assert.equal(docs.count, 0);
  assert.equal((await c.good('audition_status')).connected, true);
});

await c.close();
sim.stop();

await test('older Audition builds: no script dictionary, no effect racks', async () => {
  const h = tempDir(), p = await freePort();
  const old = startAudition({ home: h, port: p, mockOptions: { dictionary: false, effectRacks: false, version: '13.0' } });
  await until(() => old.bridge.status().phase === 'listening');
  const k = await startClient({ home: h, port: p, clientName: 'codex-mcp-client' });
  const ref = await k.good('audition_api_reference');
  assert.equal(ref.source, 'known class names present on this build');
  assert.ok(ref.classes.find((x) => x.name === 'WaveDocument'));
  const cls = await k.good('audition_api_reference', { class_name: 'AudioTrack' });
  assert.match(cls.note, /Only the static members/);
  await k.good('audition_open_files', { paths: [TONE] });
  assert.match(await k.bad('audition_effects', {}), /does not expose an effects rack/);
  const self = await k.good('audition_self_test');
  assert.match(String(self.effectsRack), /not exposed/);
  await until(() => old.bridge.status().clients.some((x) => x.name === 'ChatGPT'), 2000);
  await k.close();
  old.stop();
});

await test('protocol details: version negotiation, ping, notifications, unknown methods, batches', async () => {
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, AUDITION_MCP_HOME: tempDir(), AUDITION_MCP_PORT: String(await freePort()) }, stdio: ['pipe', 'pipe', 'ignore'] });
  const replies = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => { buf += d; let k; while ((k = buf.indexOf('\n')) !== -1) { replies.push(JSON.parse(buf.slice(0, k))); buf = buf.slice(k + 1); } });
  const ask = async (obj) => { child.stdin.write(JSON.stringify(obj) + '\n'); const id = Array.isArray(obj) ? null : obj.id; return until(() => { const k = replies.findIndex((r) => Array.isArray(r) || r.id === id); return k >= 0 ? replies.splice(k, 1)[0] : null; }, 3000); };
  let r = await ask({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'old', version: '0' } } });
  assert.equal(r.result.protocolVersion, '2024-11-05');
  r = await ask({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2099-01-01', capabilities: {}, clientInfo: { name: 'new', version: '0' } } });
  assert.equal(r.result.protocolVersion, '2025-11-25');
  assert.deepEqual(r.result.capabilities, { tools: { listChanged: false } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  assert.deepEqual((await ask({ jsonrpc: '2.0', id: 3, method: 'ping' })).result, {});
  assert.equal((await ask({ jsonrpc: '2.0', id: 4, method: 'does/not/exist' })).error.code, -32601);
  assert.deepEqual((await ask({ jsonrpc: '2.0', id: 5, method: 'resources/list' })).result, { resources: [] });
  child.stdin.write('this is not json\n');
  assert.equal((await until(() => replies.shift(), 2000)).error.code, -32700);
  const batch = await ask([{ jsonrpc: '2.0', id: 10, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/whatever' }, { jsonrpc: '2.0', id: 11, method: 'tools/list' }]);
  assert.equal(batch.length, 2);
  assert.equal(batch.find((x) => x.id === 11).result.tools.length, 28);
  // Audition is not running: the answer must say what to do, quickly
  const t0 = performance.now();
  r = await ask({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'audition_list_documents', arguments: {} } });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /not reachable/);
  assert.ok(performance.now() - t0 < 1500);
  child.stdin.end();
  await new Promise((res) => child.on('exit', res));
  assert.equal(child.exitCode, 0, 'the server exits when the client closes the pipe');
});

// ------------------------------------------------------------------------------------
group('MCP server over HTTP (ChatGPT on the web, tunnels)');

await test('streamable HTTP with a secret: header, address, refusals', async () => {
  const h = tempDir(), p = await freePort(), webPort = await freePort();
  const audition = startAudition({ home: h, port: p });
  await until(() => audition.bridge.status().phase === 'listening');
  const child = spawn(process.execPath, [SERVER, 'http', '--port', String(webPort)], { env: { ...process.env, AUDITION_MCP_HOME: h, AUDITION_MCP_PORT: String(p) }, stdio: ['ignore', 'ignore', 'pipe'] });
  let banner = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { banner += d; });
  try {
    await until(() => banner.includes('Stop with Ctrl+C'), 5000);
    const secret = fs.readFileSync(path.join(h, 'http-token'), 'utf8').trim();
    assert.ok(banner.includes(secret));
    const base = `http://127.0.0.1:${webPort}/mcp`;
    const post = (url, body, headers = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) });

    // the official client, secret in the Authorization header
    const withHeader = new Client({ name: 'chatgpt', version: '1' });
    await withHeader.connect(new StreamableHTTPClientTransport(new URL(base), { requestInit: { headers: { Authorization: 'Bearer ' + secret } } }));
    assert.equal((await withHeader.listTools()).tools.length, 28);
    const st = JSON.parse((await withHeader.callTool({ name: 'audition_status', arguments: {} })).content[0].text);
    assert.equal(st.connected, true);
    assert.equal(st.server.transport, 'http');
    await withHeader.close();

    // the official client, secret in the address (for clients that cannot send headers)
    const inPath = new Client({ name: 'chatgpt', version: '1' });
    await inPath.connect(new StreamableHTTPClientTransport(new URL(base + '/' + secret)));
    const run = await inPath.callTool({ name: 'audition_run_script', arguments: { code: 'app.version' } });
    assert.equal(JSON.parse(run.content[0].text).result, '27.0');
    await inPath.close();

    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    assert.equal((await post(base, ping)).status, 401);
    assert.equal((await post(base, ping, { authorization: 'Bearer wrong-secret-value-000000000' })).status, 401);
    assert.equal((await post(base + '/' + 'x'.repeat(32), ping)).status, 401);
    assert.equal((await post(base, ping, { authorization: 'Bearer ' + secret, origin: 'https://evil.example' })).status, 403, 'pages in a browser are turned away');
    const ok = await post(base, ping, { authorization: 'Bearer ' + secret });
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type'), /application\/json/);
    assert.deepEqual(await ok.json(), { jsonrpc: '2.0', id: 1, result: {} });
    assert.equal((await post(base, { jsonrpc: '2.0', method: 'notifications/initialized' }, { authorization: 'Bearer ' + secret })).status, 202);
    assert.equal((await fetch(base, { headers: { authorization: 'Bearer ' + secret } })).status, 405);
    assert.equal((await fetch(`http://127.0.0.1:${webPort}/elsewhere`)).status, 404);
    const health = await (await fetch(`http://127.0.0.1:${webPort}/health`)).json();
    assert.deepEqual([health.ok, health.audition], [true, true]);
    assert.equal(JSON.stringify(health).includes(secret), false);
    const bad = await fetch(base, { method: 'POST', headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' }, body: '{nope' });
    assert.equal(bad.status, 400);
  } finally {
    child.kill();
    audition.stop();
  }
});

await test('--no-auth works on 127.0.0.1 and is refused on other addresses', async () => {
  const webPort = await freePort();
  const child = spawn(process.execPath, [SERVER, 'http', '--port', String(webPort), '--no-auth'], { env: { ...process.env, AUDITION_MCP_HOME: tempDir(), AUDITION_MCP_PORT: String(await freePort()) }, stdio: ['ignore', 'ignore', 'pipe'] });
  let banner = '';
  child.stderr.on('data', (d) => { banner += d; });
  try {
    await until(() => banner.includes('Stop with Ctrl+C'), 5000);
    const r = await fetch(`http://127.0.0.1:${webPort}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal((await r.json()).result.tools.length, 28);
  } finally { child.kill(); }
  const refused = spawnSync(process.execPath, [SERVER, 'http', '--host', '0.0.0.0', '--no-auth'], { env: { ...process.env, AUDITION_MCP_HOME: tempDir() }, encoding: 'utf8', timeout: 5000 });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /only allowed when listening on 127\.0\.0\.1/);
});

// ------------------------------------------------------------------------------------
group('Installer');

await test('install: copies the app and the panel, registers with Claude and ChatGPT, is repeatable; uninstall cleans up', async () => {
  const fakeHome = tempDir('aumcp-home-');
  const cepDir = path.join(fakeHome, 'cep-extensions');
  const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, AUDITION_MCP_HOME: path.join(fakeHome, '.audition-mcp'), AUDITION_MCP_PLATFORM: 'darwin', AUDITION_MCP_CEP_DIR: cepDir, AUDITION_MCP_DRY_RUN: '1' };
  delete env.AUDITION_MCP_PORT;
  const claudeConfig = path.join(fakeHome, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  const codexConfig = path.join(fakeHome, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(claudeConfig), { recursive: true });
  fs.mkdirSync(path.dirname(codexConfig), { recursive: true });
  fs.writeFileSync(claudeConfig, JSON.stringify({ theme: 'dark', mcpServers: { aftereffects: { command: 'ae-mcp', args: ['serve-stdio'] } } }, null, 2));
  fs.writeFileSync(codexConfig, 'model = "gpt"\n\n[mcp_servers.aftereffects]\ncommand = "ae-mcp"\nargs = ["serve-stdio"]\n\n[profiles.fast]\nmodel = "mini"\n');
  const runCli = (...args) => spawnSync(process.execPath, [SERVER, ...args], { env, encoding: 'utf8', timeout: 20000 });

  let r = runCli('install', '--all');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Copied the bridge panel/);
  const appDir = path.join(fakeHome, '.audition-mcp', 'app');
  for (const f of ['server/audition-mcp.mjs', 'server/host-lib.jsx', 'server/tools.mjs', 'server/analyze.mjs', 'cep/com.auditionmcp.bridge/CSXS/manifest.xml'])
    assert.ok(fs.existsSync(path.join(appDir, f)), 'installed app is missing ' + f);
  assert.ok(fs.existsSync(path.join(cepDir, 'com.auditionmcp.bridge', 'js', 'bridge-core.js')));
  assert.equal(fs.existsSync(path.join(cepDir, 'com.auditionmcp.bridge', 'package.json')), false);
  const claude = JSON.parse(fs.readFileSync(claudeConfig, 'utf8'));
  assert.equal(claude.theme, 'dark');
  assert.deepEqual(claude.mcpServers.aftereffects, { command: 'ae-mcp', args: ['serve-stdio'] }, 'other servers are left alone');
  assert.deepEqual(claude.mcpServers.audition.args, [path.join(appDir, 'server', 'audition-mcp.mjs')]);
  assert.ok(path.isAbsolute(claude.mcpServers.audition.command));
  let toml = fs.readFileSync(codexConfig, 'utf8');
  assert.match(toml, /\[mcp_servers\.aftereffects\]\ncommand = "ae-mcp"/);
  assert.match(toml, /\[profiles\.fast\]\nmodel = "mini"/);
  assert.match(toml, /\[mcp_servers\.audition\]\ncommand = ".+"\nargs = \[".+audition-mcp\.mjs"\]\nstartup_timeout_sec = 20\ntool_timeout_sec = 180\n/);

  // the installed copy really runs, and running install again changes nothing
  const installed = spawnSync(process.execPath, [path.join(appDir, 'server', 'audition-mcp.mjs'), 'version'], { env, encoding: 'utf8' });
  assert.equal(installed.stdout.trim(), '1.0.0');
  r = runCli('install', '--all');
  assert.equal(r.status, 0, r.stderr);
  toml = fs.readFileSync(codexConfig, 'utf8');
  assert.equal(toml.match(/\[mcp_servers\.audition\]/g).length, 1);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(claudeConfig, 'utf8')).mcpServers).length, 2);
  assert.ok(fs.readdirSync(path.dirname(codexConfig)).some((f) => f.startsWith('config.toml.backup-')), 'the previous config is kept as a backup');

  r = runCli('doctor');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ok {3}Bridge panel installed/);
  assert.match(r.stdout, /not reachable/);

  r = runCli('uninstall');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(cepDir, 'com.auditionmcp.bridge')), false);
  assert.equal(fs.existsSync(appDir), false);
  assert.equal(JSON.parse(fs.readFileSync(claudeConfig, 'utf8')).mcpServers.audition, undefined);
  toml = fs.readFileSync(codexConfig, 'utf8');
  assert.equal(/mcp_servers\.audition/.test(toml), false);
  assert.match(toml, /\[mcp_servers\.aftereffects\]/);
  assert.match(toml, /\[profiles\.fast\]/);
});

await test('a damaged Claude config is left untouched', async () => {
  const fakeHome = tempDir('aumcp-home-');
  const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, AUDITION_MCP_HOME: path.join(fakeHome, '.audition-mcp'), AUDITION_MCP_PLATFORM: 'darwin', AUDITION_MCP_CEP_DIR: path.join(fakeHome, 'cep'), AUDITION_MCP_DRY_RUN: '1' };
  const claudeConfig = path.join(fakeHome, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  fs.mkdirSync(path.dirname(claudeConfig), { recursive: true });
  fs.writeFileSync(claudeConfig, '{ "mcpServers": { broken');
  const r = spawnSync(process.execPath, [SERVER, 'install', '--claude'], { env, encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /not valid JSON, so it was left untouched/);
  assert.equal(fs.readFileSync(claudeConfig, 'utf8'), '{ "mcpServers": { broken');
});

await test('the setup tool installs the panel from inside a chat', async () => {
  const fakeHome = tempDir('aumcp-home-');
  const cepDir = path.join(fakeHome, 'cep-extensions');
  const k = await startClient({ home: path.join(fakeHome, '.audition-mcp'), port: await freePort(), extraEnv: { HOME: fakeHome, AUDITION_MCP_PLATFORM: 'win32', AUDITION_MCP_CEP_DIR: cepDir, AUDITION_MCP_DRY_RUN: '1' } });
  const before = await k.good('audition_setup');
  assert.equal(before.extension.installed, false);
  assert.match(before.next_steps.join(' '), /Install the bridge panel/);
  const done = await k.good('audition_setup', { action: 'install' });
  assert.equal(done.installed, true);
  assert.ok(fs.existsSync(path.join(cepDir, 'com.auditionmcp.bridge', 'CSXS', 'manifest.xml')));
  assert.deepEqual([done.status.extension.installed, done.status.extension.upToDate], [true, true]);
  const gone = await k.good('audition_setup', { action: 'uninstall' });
  assert.equal(gone.uninstalled, true);
  await k.close();
});

// ------------------------------------------------------------------------------------
group('Speed (simulated Audition, so this is the cost of everything except Audition itself)');

await test('latency of the whole chain', async () => {
  const h = tempDir(), p = await freePort();
  const audition = startAudition({ home: h, port: p });
  await until(() => audition.bridge.status().phase === 'listening');
  const t0 = performance.now();
  const k = await startClient({ home: h, port: p });
  const startup = performance.now() - t0;
  await k.good('audition_open_files', { paths: [TONE] });
  const time = async (count, fn) => { const t = []; for (let n = 0; n < count; n++) { const a = performance.now(); await fn(); t.push(performance.now() - a); } t.sort((x, y) => x - y); return { median: t[Math.floor(count / 2)], p95: t[Math.floor(count * 0.95)] }; };
  const script = await time(300, () => k.client.callTool({ name: 'audition_run_script', arguments: { code: 'app.activeDocument.playheadPosition' } }));
  const docs = await time(300, () => k.client.callTool({ name: 'audition_list_documents', arguments: {} }));
  const a = performance.now();
  await Promise.all(Array.from({ length: 200 }, (_, n) => k.client.callTool({ name: 'audition_run_script', arguments: { code: String(n) } })));
  const burst = performance.now() - a;
  process.stdout.write(`        server start to first answer: ${startup.toFixed(0)} ms\n`);
  process.stdout.write(`        run_script round trip:        median ${script.median.toFixed(2)} ms, 95th percentile ${script.p95.toFixed(2)} ms\n`);
  process.stdout.write(`        list_documents round trip:    median ${docs.median.toFixed(2)} ms, 95th percentile ${docs.p95.toFixed(2)} ms\n`);
  process.stdout.write(`        200 calls fired at once:      ${burst.toFixed(0)} ms in total (${(burst / 200).toFixed(2)} ms each)\n`);
  assert.ok(script.median < 10, 'a call should cost well under 10 ms on top of Audition');
  await k.close();
  audition.stop();
});

// ------------------------------------------------------------------------------------
const failed = results.filter((r) => !r.ok);
process.stdout.write(`\n${results.length - failed.length} passed, ${failed.length} failed\n`);
fs.rmSync(work, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
