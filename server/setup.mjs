/*
 * Audition MCP - installation helpers.
 *
 *   - puts the bridge panel (a CEP extension) where Audition looks for extensions
 *   - switches on "PlayerDebugMode", which Adobe apps require before they load an
 *     extension that is not signed by a certificate
 *   - registers the server with Claude Desktop and with the ChatGPT desktop app / Codex
 *   - explains what is missing when Audition cannot be reached
 *
 * Nothing here runs unless the user asks for it (the installer, or the audition_setup tool).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOME, readToken } from './bridge-client.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const EXTENSION_ID = 'com.auditionmcp.bridge';
const CSXS_VERSIONS = [9, 10, 11, 12, 13, 14, 15, 16];
const PLATFORM = process.env.AUDITION_MCP_PLATFORM || process.platform;   // overridable for tests

function run(cmd, args) {
  if (process.env.AUDITION_MCP_DRY_RUN) return { status: 0, stdout: '', dry: true };
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 8000, windowsHide: true });
    return { status: r.status === null ? 1 : r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || '') };
  } catch (e) {
    return { status: 1, stdout: '', stderr: String(e.message) };
  }
}

export function paths() {
  const home = os.homedir();
  if (PLATFORM === 'darwin') {
    return {
      supported: true,
      extensions: process.env.AUDITION_MCP_CEP_DIR || path.join(home, 'Library', 'Application Support', 'Adobe', 'CEP', 'extensions'),
      claudeConfig: path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
      codexConfig: path.join(home, '.codex', 'config.toml'),
      cepLogs: path.join(home, 'Library', 'Logs', 'CSXS'),
      appFolders: ['/Applications']
    };
  }
  if (PLATFORM === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return {
      supported: true,
      extensions: process.env.AUDITION_MCP_CEP_DIR || path.join(appData, 'Adobe', 'CEP', 'extensions'),
      claudeConfig: path.join(appData, 'Claude', 'claude_desktop_config.json'),
      codexConfig: path.join(home, '.codex', 'config.toml'),
      cepLogs: process.env.TEMP || path.join(home, 'AppData', 'Local', 'Temp'),
      appFolders: [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Adobe')]
    };
  }
  return {
    supported: false,
    extensions: process.env.AUDITION_MCP_CEP_DIR || path.join(home, '.audition-mcp', 'cep-extensions'),
    claudeConfig: path.join(home, '.config', 'Claude', 'claude_desktop_config.json'),
    codexConfig: path.join(home, '.codex', 'config.toml'),
    cepLogs: os.tmpdir(),
    appFolders: []
  };
}

// The extension that ships next to this server (repository layout and bundle layout are the same).
export function extensionSource() {
  for (const candidate of [path.join(HERE, '..', 'cep', EXTENSION_ID), path.join(HERE, 'cep', EXTENSION_ID)]) {
    if (fs.existsSync(path.join(candidate, 'CSXS', 'manifest.xml'))) return candidate;
  }
  return null;
}

function listFiles(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.DS_Store') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, base, out);
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

function fingerprint(dir) {
  const hash = crypto.createHash('sha1');
  for (const rel of listFiles(dir)) { hash.update(rel); hash.update(fs.readFileSync(path.join(dir, rel))); }
  return hash.digest('hex');
}

function debugModeStatus() {
  const on = [];
  for (const v of CSXS_VERSIONS) {
    if (PLATFORM === 'darwin') {
      const r = run('/usr/bin/defaults', ['read', `com.adobe.CSXS.${v}`, 'PlayerDebugMode']);
      if (r.status === 0 && r.stdout.trim() === '1') on.push(v);
    } else if (PLATFORM === 'win32') {
      const r = run('reg', ['query', `HKCU\\Software\\Adobe\\CSXS.${v}`, '/v', 'PlayerDebugMode']);
      if (r.status === 0 && /PlayerDebugMode\s+REG_SZ\s+1/.test(r.stdout)) on.push(v);
    }
  }
  return on;
}

function setDebugMode(enable) {
  const done = [];
  for (const v of CSXS_VERSIONS) {
    let r;
    if (PLATFORM === 'darwin') {
      r = enable ? run('/usr/bin/defaults', ['write', `com.adobe.CSXS.${v}`, 'PlayerDebugMode', '1'])
        : run('/usr/bin/defaults', ['delete', `com.adobe.CSXS.${v}`, 'PlayerDebugMode']);
    } else if (PLATFORM === 'win32') {
      r = enable ? run('reg', ['add', `HKCU\\Software\\Adobe\\CSXS.${v}`, '/v', 'PlayerDebugMode', '/t', 'REG_SZ', '/d', '1', '/f'])
        : run('reg', ['delete', `HKCU\\Software\\Adobe\\CSXS.${v}`, '/v', 'PlayerDebugMode', '/f']);
    } else continue;
    if (r.status === 0) done.push(v);
  }
  // macOS caches preference files; without this the setting can go unnoticed until the next login.
  if (PLATFORM === 'darwin' && enable) run('/usr/bin/killall', ['-u', os.userInfo().username, 'cfprefsd']);
  return done;
}

export function findAudition() {
  const found = [];
  for (const folder of paths().appFolders) {
    try {
      for (const name of fs.readdirSync(folder)) if (/^Adobe Audition/i.test(name)) found.push(path.join(folder, name));
    } catch { /* folder not readable: ignore */ }
  }
  return found;
}

export function auditionRunning() {
  if (PLATFORM === 'darwin') return run('/usr/bin/pgrep', ['-f', 'Adobe Audition.*\\.app/Contents/MacOS/Adobe Audition']).status === 0;
  if (PLATFORM === 'win32') return /Adobe Audition\.exe/i.test(run('tasklist', ['/FI', 'IMAGENAME eq Adobe Audition.exe', '/NH']).stdout);
  return false;
}

export function checkSetup() {
  const p = paths();
  const src = extensionSource();
  const target = path.join(p.extensions, EXTENSION_ID);
  const installed = fs.existsSync(path.join(target, 'CSXS', 'manifest.xml'));
  let upToDate = false;
  if (installed && src) { try { upToDate = fingerprint(src) === fingerprint(target); } catch { upToDate = false; } }
  const debug = debugModeStatus();
  const apps = findAudition();
  const report = {
    platform: PLATFORM,
    platformSupported: p.supported,
    extension: { installed, upToDate: installed ? upToDate : false, location: target, bundled: !!src },
    unsignedExtensionsAllowed: debug.length > 0,
    debugModeVersions: debug,
    auditionInstalled: apps,
    auditionRunning: auditionRunning(),
    secretFile: !!readToken(false),
    dataFolder: HOME
  };
  report.ready = report.extension.installed && report.extension.upToDate && report.unsignedExtensionsAllowed;
  report.next_steps = nextSteps(report);
  return report;
}

function nextSteps(r) {
  const steps = [];
  if (!r.platformSupported) { steps.push('Adobe Audition runs on macOS and Windows only; this machine is neither.'); return steps; }
  if (!r.auditionInstalled.length) steps.push('Adobe Audition was not found in the usual applications folder on this computer. Install it (Creative Cloud), or run this server on the computer where Audition lives.');
  if (!r.extension.installed) steps.push('Install the bridge panel: call audition_setup with action "install" (or run the installer).');
  else if (!r.extension.upToDate) steps.push('The installed bridge panel is from a different version: call audition_setup with action "install" to update it.');
  if (!r.unsignedExtensionsAllowed) steps.push('Allow unsigned extensions: audition_setup "install" does this (it sets Adobe\'s PlayerDebugMode flag).');
  if (r.extension.installed && r.unsignedExtensionsAllowed) {
    if (!r.auditionRunning) steps.push('Start Adobe Audition.');
    else steps.push('Audition is running but the bridge is not answering: quit and reopen Audition once (extensions load at startup), then check Window > Extensions > Audition MCP.');
  }
  return steps;
}

export function installExtension() {
  const p = paths();
  const src = extensionSource();
  const steps = [];
  if (!src) throw new Error('The bridge panel files are missing from this installation (expected a "cep" folder next to "server").');
  const target = path.join(p.extensions, EXTENSION_ID);
  fs.mkdirSync(p.extensions, { recursive: true });
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(src, target, { recursive: true });
  steps.push('Copied the bridge panel to ' + target);
  const versions = setDebugMode(true);
  steps.push(versions.length ? 'Allowed unsigned Adobe extensions for this user (PlayerDebugMode, CEP ' + versions[0] + '-' + versions[versions.length - 1] + ')'
    : 'Could not set PlayerDebugMode automatically - see the README for the manual command');
  readToken(true);
  steps.push('Secret for the local connection is in ' + path.join(HOME, 'token'));
  const running = auditionRunning();
  return {
    installed: true,
    steps,
    restartRequired: running,
    next: running
      ? 'Quit and reopen Adobe Audition so it loads the panel. It starts by itself after that; Window > Extensions > Audition MCP shows its status.'
      : 'Start Adobe Audition. The bridge starts with it; Window > Extensions > Audition MCP shows its status.'
  };
}

export function uninstallExtension({ keepDebugMode = true } = {}) {
  const target = path.join(paths().extensions, EXTENSION_ID);
  const existed = fs.existsSync(target);
  fs.rmSync(target, { recursive: true, force: true });
  const steps = [existed ? 'Removed ' + target : 'The bridge panel was not installed'];
  if (!keepDebugMode) { setDebugMode(false); steps.push('Switched PlayerDebugMode off again'); }
  else steps.push('Left PlayerDebugMode as it is (other unsigned Adobe extensions may rely on it)');
  return { uninstalled: existed, steps };
}

// ------------------------------------------------------------- client registration
// "node" as found on PATH (a stable symlink) rather than the versioned path of the running binary.
export function nodeCommand() {
  const exe = PLATFORM === 'win32' ? 'node.exe' : 'node';
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch { /* keep looking */ }
  }
  return process.execPath;
}

function backup(file) {
  if (!fs.existsSync(file)) return null;
  const copy = file + '.backup-' + new Date().toISOString().replace(/[:.]/g, '-');
  fs.copyFileSync(file, copy);
  return copy;
}

export function registerClaudeDesktop(serverEntry, command = nodeCommand()) {
  const file = paths().claudeConfig;
  let config = {};
  if (fs.existsSync(file)) {
    const text = fs.readFileSync(file, 'utf8');
    if (text.trim()) {
      try { config = JSON.parse(text); }
      catch { return { ok: false, file, reason: 'The existing Claude Desktop config is not valid JSON, so it was left untouched.' }; }
    }
  }
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return { ok: false, file, reason: 'Unexpected config shape; left untouched.' };
  const saved = backup(file);
  config.mcpServers = config.mcpServers && typeof config.mcpServers === 'object' ? config.mcpServers : {};
  config.mcpServers.audition = { command, args: [serverEntry] };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
  return { ok: true, file, backup: saved };
}

export function upsertTomlTable(text, header, bodyLines) {
  const lines = text.split(/\r?\n/);
  const isHeader = (l) => /^\s*\[/.test(l);
  const mine = (l) => l.trim() === `[${header}]` || l.trim().startsWith(`[${header}.`);
  const start = lines.findIndex((l) => l.trim() === `[${header}]`);
  const block = [`[${header}]`, ...bodyLines];
  if (start === -1) {
    const trimmed = text.replace(/\s+$/, '');
    return (trimmed ? trimmed + '\n\n' : '') + block.join('\n') + '\n';
  }
  let end = start + 1;
  // swallow this table and any of its own sub-tables, stop at the next unrelated table
  while (end < lines.length && (!isHeader(lines[end]) || mine(lines[end]))) end++;
  const before = lines.slice(0, start), after = lines.slice(end);
  while (before.length && before[before.length - 1].trim() === '') before.pop();
  const out = [...before, ...(before.length ? [''] : []), ...block, ...(after.length ? ['', ...after] : [''])];
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

// The ChatGPT desktop app, the Codex CLI and the Codex IDE extension share ~/.codex/config.toml.
export function registerCodex(serverEntry, command = nodeCommand()) {
  const file = paths().codexConfig;
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const saved = backup(file);
  const next = upsertTomlTable(text, 'mcp_servers.audition', [
    'command = ' + JSON.stringify(command),
    'args = [' + JSON.stringify(serverEntry) + ']',
    'startup_timeout_sec = 20',
    'tool_timeout_sec = 180'
  ]);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, next);
  return { ok: true, file, backup: saved };
}

export function unregisterClients() {
  const p = paths(), out = [];
  try {
    const config = JSON.parse(fs.readFileSync(p.claudeConfig, 'utf8'));
    if (config.mcpServers && config.mcpServers.audition) {
      backup(p.claudeConfig);
      delete config.mcpServers.audition;
      fs.writeFileSync(p.claudeConfig, JSON.stringify(config, null, 2) + '\n');
      out.push('Removed "audition" from ' + p.claudeConfig);
    }
  } catch { /* no config, nothing to remove */ }
  try {
    const text = fs.readFileSync(p.codexConfig, 'utf8');
    if (/^\s*\[mcp_servers\.audition\]/m.test(text)) {
      backup(p.codexConfig);
      const lines = text.split(/\r?\n/);
      const start = lines.findIndex((l) => l.trim() === '[mcp_servers.audition]');
      let end = start + 1;
      while (end < lines.length && (!/^\s*\[/.test(lines[end]) || lines[end].trim().startsWith('[mcp_servers.audition.'))) end++;
      lines.splice(start, end - start);
      fs.writeFileSync(p.codexConfig, lines.join('\n').replace(/\n{3,}/g, '\n\n'));
      out.push('Removed [mcp_servers.audition] from ' + p.codexConfig);
    }
  } catch { /* no config, nothing to remove */ }
  return out;
}

// Copies this installation to a stable place so the download folder can be thrown away.
export function installApp() {
  const root = path.resolve(HERE, '..');
  const target = path.join(HOME, 'app');
  if (path.resolve(target) === root) return { location: target, copied: false };
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  for (const part of ['server', 'cep']) {
    const from = path.join(root, part);
    if (fs.existsSync(from)) fs.cpSync(from, path.join(target, part), { recursive: true });
  }
  return { location: target, copied: true };
}
