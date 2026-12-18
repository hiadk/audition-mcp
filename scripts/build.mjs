#!/usr/bin/env node
/*
 * Builds audition-mcp.mcpb - the one-click bundle for Claude Desktop.
 *
 *     npm run build
 *
 * The bundle is a zip with a manifest, the server and the Audition panel. Claude Desktop runs it
 * with its own built-in Node.js, so nothing else has to be installed for Claude.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stage = path.join(root, 'dist', 'bundle');
const output = path.join(root, 'audition-mcp.mcpb');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const { createServer, VERSION } = await import(path.join(root, 'server', 'audition-mcp.mjs'));

if (VERSION !== pkg.version) throw new Error(`Version mismatch: server says ${VERSION}, package.json says ${pkg.version}`);

// ---------------------------------------------------------------------------- icon
// A plain original mark: level bars on a dark tile. Drawn here so the repository needs no image tools.
function makeIcon(size = 256, scale = 4) {
  const big = size * scale;
  const inside = (x, y, x0, y0, x1, y1, r) => {
    if (x < x0 || x > x1 || y < y0 || y > y1) return false;
    const cx = x < x0 + r ? x0 + r : x > x1 - r ? x1 - r : x;
    const cy = y < y0 + r ? y0 + r : y > y1 - r ? y1 - r : y;
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
  };
  const bars = [0.30, 0.55, 0.85, 0.48, 0.70, 0.36, 0.22];
  const barWidth = 0.062, gap = 0.043, total = bars.length * barWidth + (bars.length - 1) * gap, left = (1 - total) / 2;
  const rgba = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let tile = 0, bar = 0;
      for (let sy = 0; sy < scale; sy++) for (let sx = 0; sx < scale; sx++) {
        const x = (px * scale + sx + 0.5) / big, y = (py * scale + sy + 0.5) / big;
        if (!inside(x, y, 0.04, 0.04, 0.96, 0.96, 0.2)) continue;
        tile++;
        for (let k = 0; k < bars.length; k++) {
          const x0 = left + k * (barWidth + gap), half = bars[k] * 0.33;
          if (inside(x, y, x0, 0.5 - half, x0 + barWidth, 0.5 + half, barWidth / 2)) { bar++; break; }
        }
      }
      const n = scale * scale, o = (py * size + px) * 4;
      const a = tile / n, f = tile ? bar / tile : 0;
      rgba[o] = Math.round(24 + (64 - 24) * f);
      rgba[o + 1] = Math.round(26 + (200 - 26) * f);
      rgba[o + 2] = Math.round(34 + (160 - 34) * f);
      rgba[o + 3] = Math.round(a * 255);
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = 6;
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// ------------------------------------------------------------------------ manifest
const { tools } = createServer({ transportName: 'build' });
const repo = pkg.repository && (pkg.repository.url || pkg.repository);
const repoUrl = repo ? String(repo).replace(/^git\+/, '').replace(/\.git$/, '') : null;

const manifest = {
  manifest_version: '0.2',
  name: 'audition-mcp',
  display_name: 'Audition MCP (unofficial)',
  version: pkg.version,
  description: 'Drive Adobe Audition from Claude: run scripts, edit, mix, apply effects and measure loudness.',
  long_description: [
    'Lets Claude work inside a running copy of Adobe Audition on this computer.',
    '',
    '- Run ExtendScript in Audition and get the result back as JSON',
    '- Open, save, export and batch-process files; select ranges; add markers',
    '- Build multitrack sessions: tracks, clips, effects racks, mixdown',
    '- Run any Audition menu command or Favorite',
    '- Measure audio: peak, RMS, loudness (LUFS), clipping, silences',
    '',
    'After installing, ask Claude to "set up the Audition bridge" once, then restart Audition.',
    '',
    'Written by Claude, Anthropic\'s AI model. Unofficial: not affiliated with or endorsed by Adobe or Anthropic.',
    '"Adobe" and "Audition" are trademarks of Adobe Inc.'
  ].join('\n'),
  author: { name: 'Claude (AI model by Anthropic) - unofficial build', ...(repoUrl ? { url: repoUrl } : {}) },
  ...(repoUrl ? { repository: { type: 'git', url: repoUrl }, homepage: repoUrl, documentation: repoUrl + '#readme', support: repoUrl + '/issues' } : {}),
  icon: 'icon.png',
  server: {
    type: 'node',
    entry_point: 'server/audition-mcp.mjs',
    mcp_config: { command: 'node', args: ['${__dirname}/server/audition-mcp.mjs'], env: {} }
  },
  tools: tools.map((t) => ({ name: t.name, description: t.description.split('. ')[0].replace(/\.$/, '') + '.' })),
  keywords: ['adobe', 'audition', 'audio', 'editing', 'podcast', 'extendscript'],
  license: 'MIT',
  compatibility: { platforms: ['darwin', 'win32'], runtimes: { node: '>=18.0.0' } }
};

// --------------------------------------------------------------------------- stage
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
fs.cpSync(path.join(root, 'server'), path.join(stage, 'server'), { recursive: true });
fs.cpSync(path.join(root, 'cep'), path.join(stage, 'cep'), { recursive: true });
for (const f of ['LICENSE', 'README.md']) if (fs.existsSync(path.join(root, f))) fs.copyFileSync(path.join(root, f), path.join(stage, f));
fs.writeFileSync(path.join(stage, 'icon.png'), makeIcon());
fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version, type: 'module', private: true, license: pkg.license }, null, 2) + '\n');

// ---------------------------------------------------------------------------- pack
const require = createRequire(import.meta.url);
let cli;
try { cli = path.join(path.dirname(require.resolve('@anthropic-ai/mcpb')), 'cli', 'cli.js'); }
catch { throw new Error('The packer is not installed. Run "npm install" first.'); }
const run = (...args) => {
  const r = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`mcpb ${args[0]} failed:\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
};
run('validate', path.join(stage, 'manifest.json'));
fs.rmSync(output, { force: true });
run('pack', stage, output);
const info = run('info', output);
fs.rmSync(path.join(root, 'dist'), { recursive: true, force: true });
process.stdout.write(`Built ${path.relative(root, output)} (${(fs.statSync(output).size / 1024).toFixed(0)} kB, ${tools.length} tools)\n${info.split('\n').slice(0, 8).join('\n')}\n`);
