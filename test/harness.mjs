/*
 * Test harness: a simulated Audition (ES3 script engine + object model) behind the real bridge core.
 */
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createMockAudition } from './mock-audition.mjs';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');
export const { createBridge, DEFAULT_PORT } = require(path.join(ROOT, 'cep', 'com.auditionmcp.bridge', 'js', 'bridge-core.js'));

export function tempDir(prefix = 'aumcp-') { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

// Starts a simulated Audition with a bridge. Scripts containing /*@@delay:N*/ take N ms to "run".
export function startAudition({ home, port, role = 'service', mockOptions = {}, ppid = 4242, appVersion = '27.0.0' } = {}) {
  const mock = createMockAudition(mockOptions);
  const evalScript = (code, cb) => {
    const m = /\/\*@@delay:(\d+)\*\//.exec(code);
    if (m) setTimeout(() => mock.evalScript(code, cb), Number(m[1]));
    else mock.evalScript(code, cb);
  };
  const bridge = createBridge({
    net, fs, os, path, crypto, evalScript, role, home, port,
    hostInfo: { appName: 'AUDT', appVersion, appLocale: 'en_US' },
    process: { pid: process.pid, ppid, platform: 'darwin', env: {} }
  });
  bridge.start();
  return { mock, bridge, stop: () => bridge.stop() };
}

export async function until(fn, timeoutMs = 5000, stepMs = 10) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}
