/*
 * Loader for the simulated Audition scripting environment (test fixture).
 * Builds a vm context, installs the simulated object model (mock-dom.js), then removes every
 * built-in that ExtendScript (ECMAScript 3) does not have, so library code that leans on
 * anything newer fails here instead of inside the real application.
 */
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));

const FALLBACK_COMMANDS = [
  ['EDIT_SELECTALL', 'Selects everything.'], ['EDIT_DESELECTALL', 'Deselects everything.'], ['EDIT_CLEARTIMESELECTION', 'Clears the time selection.'],
  ['EDIT_SETINPOINTTOCTI', 'Sets the in point of the selection to the playhead.'], ['EDIT_SETOUTPOINTTOCTI', 'Sets the out point of the selection to the playhead.'],
  ['EDIT_CUT', 'Cut.'], ['EDIT_COPY', 'Copy.'], ['EDIT_PASTE', 'Paste.'], ['EDIT_DELETE', 'Delete.'], ['EDIT_CROP', 'Crop.'], ['EDIT_UNDO', 'Undo.'], ['EDIT_REDO', 'Redo.'],
  ['EDIT_DELETEALLMARKERS', 'Deletes all markers.'], ['EFFECTS_SILENCE', 'Silence.'], ['EFFECTS_REVERSE', 'Reverse.'], ['EFFECTS_INVERT', 'Invert.'],
  ['EFFECTS_NORMALIZE', 'Normalize (dialog).'], ['FAVORITES_FADE_IN', 'Fade In.'], ['FAVORITES_FADE_OUT', 'Fade Out.'], ['FAVORITES_NORMALIZE_TO__3_DB', 'Normalize to -3 dB.'],
  ['FILE_SAVE', 'Save.'], ['FILE_SAVEAS', 'Save As (dialog).'], ['FILE_CLOSE', 'Close.'], ['FILE_CLOSEALL', 'Close All.'], ['FILE_NEWSESSION', 'New Multitrack Session (dialog).'],
  ['MULTITRACK_ADDSTEREOAUDIOTRACK', 'Add stereo audio track.'], ['MULTITRACK_MIXDOWNALLTONEWFILE', 'Mixdown session to new file.'],
  ['TRANSPORT_PLAY', 'Play.'], ['TRANSPORT_STOP', 'Stop.'], ['TRANSPORT_TOGGLEPLAYBACK', 'Toggle playback.'], ['VIEW_ZOOMIN', 'Zoom in.']
].map(([name, help]) => ({ name, help }));

// The full command list of a real Audition build, taken from the community type definitions when they are installed.
export function loadCommands() {
  try {
    const require = createRequire(import.meta.url);
    const dts = fs.readFileSync(require.resolve('types-for-adobe/Audition/2018/index.d.ts'), 'utf8').split(/\r?\n/);
    const out = [];
    for (let i = 0; i < dts.length; i++) {
      const m = /static readonly COMMAND_([A-Z0-9_]+): string/.exec(dts[i]);
      if (!m) continue;
      let help = '';
      for (let j = i - 1; j >= 0 && j > i - 6; j--) {
        const c = /^\s*\*\s?(.*)$/.exec(dts[j]);
        if (c && c[1] && !c[1].startsWith('/')) { help = c[1].trim(); break; }
      }
      out.push({ name: m[1], help });
    }
    if (out.length > 100) return out;
  } catch { /* fall through */ }
  return FALLBACK_COMMANDS;
}

function wavInfo(file) {
  const fallback = { sampleRate: 48000, channels: 2, bits: 16, frames: 480000 };
  try {
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(4096);
    const n = fs.readSync(fd, head, 0, 4096, 0);
    fs.closeSync(fd);
    if (n < 44 || head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') return fallback;
    let off = 12, fmt = null;
    while (off + 8 <= n) {
      const id = head.toString('latin1', off, off + 4), size = head.readUInt32LE(off + 4);
      if (id === 'fmt ') fmt = { channels: head.readUInt16LE(off + 10), sampleRate: head.readUInt32LE(off + 12), block: head.readUInt16LE(off + 20), bits: head.readUInt16LE(off + 22) };
      if (id === 'data' && fmt) return { sampleRate: fmt.sampleRate, channels: fmt.channels, bits: fmt.bits, frames: Math.floor(Math.min(size, fs.statSync(file).size - off - 8) / fmt.block) };
      off += 8 + size + (size % 2);
    }
  } catch { /* fall through */ }
  return fallback;
}

function silentWav(sampleRate, channels, frames) {
  const data = frames * channels * 2, buf = Buffer.alloc(44 + data);
  buf.write('RIFF', 0, 'latin1'); buf.writeUInt32LE(36 + data, 4); buf.write('WAVEfmt ', 8, 'latin1');
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(channels, 22); buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28); buf.writeUInt16LE(channels * 2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'latin1'); buf.writeUInt32LE(data, 40);
  return buf;
}

const STRIP_TO_ES3 = `
(function (g) {
  var k, i;
  var globals = ['JSON', 'Map', 'Set', 'WeakMap', 'WeakSet', 'WeakRef', 'Symbol', 'Promise', 'Proxy', 'Reflect', 'ArrayBuffer', 'SharedArrayBuffer', 'DataView',
    'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array',
    'BigUint64Array', 'BigInt', 'Intl', 'globalThis', 'Atomics', 'WebAssembly', 'FinalizationRegistry', 'AggregateError', 'queueMicrotask', 'structuredClone', 'console'];
  var cut = [
    [Object, ['keys', 'values', 'entries', 'assign', 'create', 'defineProperty', 'defineProperties', 'freeze', 'seal', 'preventExtensions', 'isFrozen', 'isSealed',
      'isExtensible', 'getOwnPropertyNames', 'getOwnPropertyDescriptor', 'getOwnPropertyDescriptors', 'getOwnPropertySymbols', 'getPrototypeOf', 'setPrototypeOf',
      'is', 'fromEntries', 'hasOwn', 'groupBy']],
    [Array, ['isArray', 'from', 'of', 'fromAsync']],
    [Array.prototype, ['indexOf', 'lastIndexOf', 'forEach', 'map', 'filter', 'some', 'every', 'reduce', 'reduceRight', 'find', 'findIndex', 'findLast', 'findLastIndex',
      'includes', 'fill', 'keys', 'values', 'entries', 'flat', 'flatMap', 'at', 'copyWithin', 'toSorted', 'toReversed', 'toSpliced', 'with']],
    [String, ['raw', 'fromCodePoint']],
    [String.prototype, ['trim', 'trimStart', 'trimEnd', 'trimLeft', 'trimRight', 'startsWith', 'endsWith', 'includes', 'repeat', 'padStart', 'padEnd', 'at',
      'codePointAt', 'normalize', 'matchAll', 'replaceAll', 'isWellFormed', 'toWellFormed']],
    [Function.prototype, ['bind']],
    [Date, ['now']],
    [Date.prototype, ['toISOString', 'toJSON']],
    [Number, ['isFinite', 'isNaN', 'isInteger', 'isSafeInteger', 'parseFloat', 'parseInt', 'EPSILON', 'MAX_SAFE_INTEGER', 'MIN_SAFE_INTEGER']],
    [Math, ['trunc', 'sign', 'cbrt', 'log2', 'log10', 'log1p', 'expm1', 'hypot', 'fround', 'clz32', 'imul', 'sinh', 'cosh', 'tanh', 'asinh', 'acosh', 'atanh', 'f16round']]
  ];
  for (i = 0; i < cut.length; i++) for (k = 0; k < cut[i][1].length; k++) delete cut[i][0][cut[i][1][k]];
  for (i = 0; i < globals.length; i++) delete g[globals[i]];
})(this);`;

export function createMockAudition(options = {}) {
  const host = {
    resolve: (p) => path.resolve(String(p)),
    basename: (p) => path.basename(p),
    dirname: (p) => path.dirname(p),
    isFile: (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } },
    isDir: (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
    size: (p) => { try { return fs.statSync(p).size; } catch { return 0; } },
    readText: (p) => fs.readFileSync(p, 'utf8'),
    writeText: (p, t) => { fs.writeFileSync(p, t); return true; },
    remove: (p) => { try { fs.unlinkSync(p); return true; } catch { return false; } },
    mkdir: (p) => { try { fs.mkdirSync(p, { recursive: true }); return true; } catch { return false; } },
    wavInfo,
    saveWave: (src, dest, sampleRate, channels, frames) => {
      fs.mkdirSync(path.dirname(path.resolve(dest)), { recursive: true });
      if (src && fs.existsSync(src) && path.resolve(src) !== path.resolve(dest)) fs.copyFileSync(src, dest);
      else if (!fs.existsSync(dest)) fs.writeFileSync(dest, silentWav(sampleRate, channels, frames));
      return true;
    }
  };
  const context = vm.createContext({ __host: host, __options: options, __commands: loadCommands() });
  host.evalFile = (p) => vm.runInContext(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''), context, { filename: p });
  vm.runInContext(fs.readFileSync(path.join(here, 'mock-dom.js'), 'utf8'), context, { filename: 'mock-dom.js' });
  vm.runInContext(STRIP_TO_ES3, context, { filename: 'strip-to-es3.js' });

  let lastError = null;
  let evalCount = 0;
  function evalSync(code) {
    evalCount++;
    try {
      const value = vm.runInContext(code, context, { filename: 'evalScript' });
      return value === undefined ? 'undefined' : String(value);
    } catch (e) {
      lastError = e;
      return 'EvalScript error.';
    }
  }
  // CEP's evalScript is asynchronous; so is this.
  function evalScript(code, callback) {
    const result = evalSync(code);
    if (options.latencyMs) setTimeout(() => callback(result), options.latencyMs);
    else setImmediate(() => callback(result));
  }
  return {
    evalScript, evalSync, context,
    state: () => JSON.parse(vm.runInContext('__mockState()', context)),
    lastError: () => lastError,
    evalCount: () => evalCount
  };
}
