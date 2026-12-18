/*
 * Audition MCP - the tools the model sees.
 *
 * Times are in seconds everywhere (Audition itself counts samples; the helper library converts).
 * Each handler returns a plain object; the server turns it into the MCP reply.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { BridgeError, StillRunning } from './bridge-client.mjs';
import * as setup from './setup.mjs';

// -------------------------------------------------------------------------- schema bits
const s = (description, extra = {}) => ({ type: 'string', description, ...extra });
const n = (description, extra = {}) => ({ type: 'number', description, ...extra });
const i = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const b = (description, extra = {}) => ({ type: 'boolean', description, ...extra });
const list = (items, description, extra = {}) => ({ type: 'array', items, description, ...extra });
const shape = (properties, required = [], extra = {}) => ({ type: 'object', properties, required, additionalProperties: false, ...extra });
const ref = (description) => ({ anyOf: [{ type: 'string' }, { type: 'integer' }], description });

const DOC = ref('Which open document: its id, name, file path or position (0 = first opened). Leave out for the document in front.');
const TRACK = ref('Track: its position in the session (0 = first track), its name, or "master".');
const CLIP = ref('Clip on that track: its position (0 = first), name or id.');
const TIMEOUT = i('How long to wait before answering "still running" (milliseconds). The work continues in Audition either way.', { minimum: 100, maximum: 900000 });

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const CHANGE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const RISKY = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const PATH_RE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[\d+\]|\["[^"\\]*"\]|\['[^'\\]*'\])*$/;

export const GUIDE = [
  'ADOBE AUDITION SCRIPTING - QUICK GUIDE (the language is ExtendScript: JavaScript as of ECMAScript 3)',
  '',
  '- Entry point: app. Useful members: app.activeDocument, app.documents[i], app.transport, app.version,',
  '  app.openDocument(new DocumentOpenParameter(path)), app.invokeCommand(id), app.isCommandEnabled(id).',
  '- A document is a WaveDocument (Waveform editor) or a MultitrackDocument (session); doc.reflect.name says which.',
  '- Positions and lengths are in SAMPLES at doc.sampleRate: seconds = samples / doc.sampleRate.',
  '  (The audition_* tools take and return seconds.)',
  '- WaveDocument: displayName, path, id, sampleRate, duration, playheadPosition (read/write), markers, audioFormat,',
  '  isBusy, activate(), addMarker(start, duration, name, type, description), applyFavorite(name),',
  '  saveAs(path, exportCopy), closeDocument().',
  '- MultitrackDocument: audioTracks (clip tracks first, then bus tracks, master last; .add(layout, type), .remove(track)),',
  '  audioClipSelection, markers, playheadPosition.',
  '- AudioTrack: name, mute, solo, armed, selected, type, audioClips (.add(waveDocumentOrClip), .remove(clip)).',
  '  AudioClip: name, startTime (read/write), endTime, selected, link (its source document).',
  '- Menu commands: every menu and keyboard-shortcut command exists as Application.COMMAND_<CATEGORY>_<NAME>; its value',
  '  is the id for app.invokeCommand(). Commands act on the front document and the current selection. A command that',
  '  normally opens a dialog still opens it and waits for the person at the computer.',
  '- There is no "select from A to B" call. Set doc.playheadPosition, then invoke EDIT_SETINPOINTTOCTI and',
  '  EDIT_SETOUTPOINTTOCTI (audition_set_selection does exactly this).',
  '- Effects with specific settings: record a Favorite once in Audition (Favorites > Start Recording Favorite) and call',
  '  doc.applyFavorite("its name"); or use the Effects Rack objects where this build exposes them (audition_effects).',
  '- ES3 rules: "var" only; no JSON object, arrow functions, let/const or template strings; no Array map/forEach/indexOf,',
  '  no String trim. Files: new File(path), new Folder(path).',
  '- Results: the value of the last expression (or a top-level "return x;") comes back as JSON; application objects are',
  '  summarised. Variables declared with var last for one call - keep things in $.global.name between calls.',
  '- The scripting interface differs between Audition versions. Before relying on a member, look it up with',
  '  audition_api_reference (class_name / search) or audition_inspect.'
].join('\n');

export const INSTRUCTIONS =
  'Controls a running Adobe Audition through a fast local bridge. Start with audition_status. Use the audition_* tools for ' +
  'documents, transport, selection, markers, multitrack tracks and clips, favorites, effects and menu commands (all times in ' +
  'seconds), and audition_run_script (ExtendScript, ES3) for anything else. Chain steps with audition_batch to save round trips. ' +
  'If a call answers status "running", collect it with audition_get_result. The scripting interface varies between Audition ' +
  'versions: look things up with audition_api_reference, audition_inspect and audition_list_commands instead of guessing. ' +
  'Menu commands that open a dialog wait for the person at the computer. audition_analyze_audio measures levels, loudness and silences.';

// ------------------------------------------------------------------------------ helpers
function expand(p) {
  const text = String(p);
  if (text === '~') return os.homedir();
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(os.homedir(), text.slice(2));
  return text;
}

function absolute(p, what = 'path') {
  const full = expand(p);
  if (!path.isAbsolute(full)) throw new BridgeError(`"${p}" is not a full ${what}.`, 'Give the complete path, for example /Users/name/Music/take1.wav or C:\\Audio\\take1.wav.', 'argument');
  return full;
}

function camel(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) out[k.replace(/_([a-z])/g, (_, c) => c.toUpperCase())] = v;
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForFile(file, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = -1;
  while (Date.now() < deadline) {
    let size = -1;
    try { size = fs.statSync(file).size; } catch { size = -1; }
    if (size > 44 && size === last) return true;
    last = size;
    await sleep(120);
  }
  return false;
}

// ---------------------------------------------------------------------------- the tools
export function buildTools({ host, bridge, version, transportName, invoke }) {
  const tools = [];
  const add = (def) => tools.push(def);
  const H = async (fn, args, opts) => (await host.call(fn, args, opts)).value;

  async function status() {
    const out = { server: { name: 'audition-mcp', version, transport: transportName }, connected: false };
    try {
      await bridge.connect();
    } catch (e) {
      out.problem = e.message;
      const check = setup.checkSetup();
      out.setup = { bridgePanelInstalled: check.extension.installed, upToDate: check.extension.upToDate, auditionInstalled: check.auditionInstalled.length > 0, auditionRunning: check.auditionRunning };
      out.next_steps = check.next_steps;
      return out;
    }
    out.connected = true;
    const info = bridge.info || {};
    out.bridge = { address: '127.0.0.1:' + info.port, version: info.bridgeVersion, runsIn: info.role === 'panel' ? 'the Audition MCP panel (keep it open)' : 'background service' };
    const t0 = performance.now();
    const pong = await bridge.ping();
    out.bridge.roundTripMs = Math.round((performance.now() - t0) * 100) / 100;
    const job = host.runningJob();
    if (job) {
      out.busy = { job_id: job.id, running: job.label, seconds: Math.round((Date.now() - job.startedAt) / 1000) };
      out.note = 'Audition is still working on an earlier call. Collect it with audition_get_result; if it never finishes, a dialog is probably open in Audition.';
      return out;
    }
    if (pong && pong.busy) out.note = 'Another client is running a script in Audition right now.';
    try {
      const r = await host.call('appInfo', {}, { timeoutMs: 4000, label: 'status' });
      out.audition = r.value;
      out.scriptMs = r.ms;
    } catch (e) {
      if (!(e instanceof StillRunning)) throw e;
      out.busy = { job_id: e.job.id, running: 'status', seconds: 4 };
      out.note = 'Audition did not answer within 4 s. It is busy, or a dialog is open and waiting for the person at the computer.';
    }
    return out;
  }

  add({
    name: 'audition_status', title: 'Audition status', annotations: READ,
    description: 'Check the link to Adobe Audition and get a snapshot: version, the document in front, transport state, and whether an earlier call is still running. Call this first. When Audition cannot be reached it says exactly what is missing.',
    inputSchema: shape({}),
    handler: status
  });

  add({
    name: 'audition_setup', title: 'Set up the Audition bridge', annotations: CHANGE,
    description: 'Check, install or remove the small panel that lets this server talk to Audition. "check" changes nothing. "install" copies the panel into the user\'s Adobe extensions folder and allows unsigned Adobe extensions for this user (Adobe\'s PlayerDebugMode flag); Audition must then be restarted once. "uninstall" removes the panel.',
    inputSchema: shape({ action: s('What to do.', { enum: ['check', 'install', 'uninstall'], default: 'check' }) }),
    handler: async ({ action = 'check' }) => {
      if (action === 'install') return { ...setup.installExtension(), status: setup.checkSetup() };
      if (action === 'uninstall') return setup.uninstallExtension();
      return setup.checkSetup();
    }
  });

  add({
    name: 'audition_run_script', title: 'Run a script in Audition', annotations: RISKY,
    description: 'Run ExtendScript (JavaScript, ECMAScript 3) inside Audition and get the result as JSON. The value of the last expression is returned; a top-level "return x;" works too. "args" is available as a variable named args. Use this for anything the other tools do not cover. Language limits: var only, no JSON object, no arrow functions, no Array map/forEach/indexOf. Variables last for one call; keep state in $.global. Call audition_api_reference first if unsure what the application offers.',
    inputSchema: shape({
      code: s('The script. Example: var d = app.activeDocument; ({ name: d.displayName, seconds: d.duration / d.sampleRate })'),
      args: { type: 'object', description: 'Optional data handed to the script as the variable "args".', additionalProperties: true },
      timeout_ms: { ...TIMEOUT, default: 30000 },
      depth: i('How many levels of application objects to expand in the result (0-4). Default 1.', { minimum: 0, maximum: 4, default: 1 }),
      raw: b('Send the code exactly as written and return whatever text Audition answers. No JSON conversion and no error details; a fallback for when the helper library cannot load.', { default: false })
    }, ['code']),
    handler: async ({ code, args, timeout_ms = 30000, depth = 1, raw = false }) => {
      const label = String(code).replace(/\s+/g, ' ').trim().slice(0, 48);
      const r = raw ? await host.raw(code, { timeoutMs: timeout_ms, label }) : await host.run(code, args, { timeoutMs: timeout_ms, depth, label });
      const out = { result: r.value === undefined ? null : r.value, ms: r.ms };
      if (r.isUndefined && !raw) out.note = 'The script returned nothing. End it with an expression, or use "return value;", to get data back.';
      return out;
    }
  });

  add({
    name: 'audition_run_script_file', title: 'Run a script file in Audition', annotations: RISKY,
    description: 'Run a .jsx / .js script file from disk inside Audition, the way Audition itself would: #include works and relative paths are relative to the file. The value of its last expression comes back as JSON (a script file cannot use a top-level "return"). "args" is available to it as a global variable.',
    inputSchema: shape({
      path: s('Full path of the script file.'),
      args: { type: 'object', description: 'Optional data handed to the script as the variable "args".', additionalProperties: true },
      timeout_ms: { ...TIMEOUT, default: 30000 },
      depth: i('Levels of application objects to expand in the result (0-4).', { minimum: 0, maximum: 4, default: 1 })
    }, ['path']),
    handler: async ({ path: file, args, timeout_ms = 30000, depth = 1 }) => {
      const full = absolute(file, 'file path');
      if (!fs.existsSync(full)) throw new BridgeError('Script file not found: ' + full, null, 'argument');
      try {
        const r = await host.runFile(full, args, { timeoutMs: timeout_ms, depth, label: path.basename(full) });
        const out = { result: r.value === undefined ? null : r.value, ms: r.ms, file: full };
        if (r.isUndefined) out.note = 'The script returned nothing. A script file returns the value of its last expression.';
        return out;
      } catch (e) {
        // show the offending line of the file, which Audition itself does not hand back
        if (e && e.info && e.info.line && !e.info.sourceLine) {
          try { e.info.sourceLine = fs.readFileSync(full, 'utf8').split(/\r?\n/)[e.info.line - 1].trim().slice(0, 200); } catch { /* no line to show */ }
        }
        throw e;
      }
    }
  });

  add({
    name: 'audition_get_result', title: 'Collect a running call', annotations: READ,
    description: 'Collect the result of a call that answered status "running" (long scripts, exports, mixdowns, or Audition waiting on a dialog). Waits up to wait_ms for it to finish.',
    inputSchema: shape({
      job_id: s('The job_id from the "running" answer.'),
      wait_ms: i('How long to wait for it (milliseconds).', { minimum: 0, maximum: 240000, default: 20000 })
    }, ['job_id']),
    handler: async ({ job_id, wait_ms = 20000 }) => {
      const job = await host.waitForJob(job_id, wait_ms);
      if (!job) throw new BridgeError('There is no job "' + job_id + '" (results are kept until collected, the newest 50).', null, 'argument');
      const seconds = Math.round(((job.done ? job.finishedAt : Date.now()) - job.startedAt) / 100) / 10;
      if (!job.done) return { status: 'running', job_id: job.id, running: job.label, seconds, note: 'Still working. If this never finishes, a dialog is probably open in Audition.' };
      if (job.error) throw job.error;
      const r = job.result || {};
      return { status: 'done', job_id: job.id, seconds, result: r.value === undefined ? null : r.value };
    }
  });

  add({
    name: 'audition_batch', title: 'Run several tools in one go', annotations: RISKY,
    description: 'Run several audition_* tool calls one after another in a single request - much faster than separate calls. Each step is { "tool": name, "arguments": {...} }. Stops at the first failure unless stop_on_error is false. Example: open a file, select 0-2 s, apply a fade, save.',
    inputSchema: shape({
      steps: list(shape({ tool: s('Name of an audition_* tool.'), arguments: { type: 'object', description: 'Arguments for that tool.', additionalProperties: true } }, ['tool']), 'The calls to make, in order.', { minItems: 1, maxItems: 50 }),
      stop_on_error: b('Stop at the first step that fails.', { default: true })
    }, ['steps']),
    handler: async ({ steps, stop_on_error = true }, ctx) => {
      const results = [];
      let failed = 0;
      for (let k = 0; k < steps.length; k++) {
        const step = steps[k];
        if (step.tool === 'audition_batch') { results.push({ tool: step.tool, ok: false, error: 'A batch cannot contain another batch.' }); failed++; if (stop_on_error) break; continue; }
        ctx.progress(k, steps.length, step.tool);
        const r = await invoke(step.tool, step.arguments || {}, ctx);
        results.push(r.ok ? { tool: step.tool, ok: true, result: r.result } : { tool: step.tool, ok: false, error: r.error });
        if (!r.ok) { failed++; if (stop_on_error) break; }
        if (r.ok && r.result && r.result.status === 'running') { results[results.length - 1].note = 'Stopped here: this step is still running.'; break; }
      }
      return { completed: results.length, of: steps.length, failed, results };
    }
  });

  // ------------------------------------------------------------------ discovery
  add({
    name: 'audition_api_reference', title: 'Audition scripting reference', annotations: READ,
    description: 'Look up what this copy of Audition can do from a script, read live from the application. No arguments: a short scripting guide plus the list of classes. class_name: that class\'s properties and methods. search: find members by name or description across all classes.',
    inputSchema: shape({
      class_name: s('A class to describe, e.g. WaveDocument, MultitrackDocument, AudioTrack, Application.'),
      search: s('Text to look for in member names and descriptions, e.g. "marker" or "effect".')
    }),
    handler: async ({ class_name, search }) => {
      if (class_name) return H('apiReference', { className: class_name });
      if (search) return H('apiReference', { search });
      const ref_ = await H('apiReference', {});
      return { guide: GUIDE, ...ref_ };
    }
  });

  add({
    name: 'audition_inspect', title: 'Inspect an object in Audition', annotations: READ,
    description: 'Show the current value, properties (with values) and methods of anything reachable from a property path, e.g. "app", "app.activeDocument", "app.activeDocument.audioTracks[0]". Read-only: the path may contain names, dots and [index] only.',
    inputSchema: shape({ path: s('Property path, e.g. app.activeDocument.audioTracks[0].audioClips[0]') }, ['path']),
    handler: async ({ path: p }) => {
      const clean = String(p).trim();
      if (!PATH_RE.test(clean)) throw new BridgeError('Not a plain property path: ' + clean, 'Use names, dots and [index] only, e.g. app.activeDocument.markers[0]. For anything else use audition_run_script.', 'argument');
      return H('inspect', { path: clean });
    }
  });

  add({
    name: 'audition_list_commands', title: 'Find Audition menu commands', annotations: READ,
    description: 'Search Audition\'s menu / keyboard-shortcut commands (several hundred, including the user\'s own Favorites under FAVORITES_*). Give words to match against name and description, e.g. "fade", "mixdown", "marker delete". Without a filter it lists the categories. Run a command with audition_invoke_command.',
    inputSchema: shape({
      filter: s('Words that must all appear in the command name, id or description.'),
      only_enabled: b('Only commands that can be used right now (depends on the front document and selection).', { default: false }),
      limit: i('Maximum number of commands to return.', { minimum: 1, maximum: 700, default: 60 }),
      names_only: b('Leave out the descriptions.', { default: false })
    }),
    handler: async ({ filter, only_enabled = false, limit = 60, names_only = false }) => {
      if (!filter && !only_enabled) {
        const cats = await H('commandCategories', {});
        return { ...cats, hint: 'Give a filter to see commands, e.g. "edit select", "favorites", "multitrack mixdown".' };
      }
      return H('listCommands', { filter, onlyEnabled: only_enabled, limit, namesOnly: names_only });
    }
  });

  add({
    name: 'audition_invoke_command', title: 'Run Audition menu commands', annotations: RISKY,
    description: 'Run one or more Audition menu commands in order, on the front document and current selection. Names look like EDIT_CUT (the COMMAND_ prefix is optional). Useful ones: EDIT_UNDO, EDIT_REDO, EDIT_CUT, EDIT_COPY, EDIT_PASTE, EDIT_MIXPASTE, EDIT_DELETE, EDIT_CROP, EDIT_COPYTONEW, EDIT_SELECTALL, EDIT_DELETEALLMARKERS, EFFECTS_SILENCE, EFFECTS_REVERSE, EFFECTS_INVERT, FAVORITES_FADE_IN, FAVORITES_FADE_OUT, FAVORITES_NORMALIZE_TO__3_DB, FILE_SAVE, FILE_SAVEALL, MULTITRACK_ADDSTEREOAUDIOTRACK, TRANSPORT_MOVECTITOBEGINNING. Names differ a little between versions - search with audition_list_commands. Commands that open a dialog wait for the person at the computer.',
    inputSchema: shape({
      commands: list(s('Command name or id.'), 'Commands to run, in order.', { minItems: 1, maxItems: 40 }),
      document: DOC,
      force: b('Try even if Audition reports the command as unavailable right now.', { default: false }),
      keep_going: b('Continue with the next command when one is unavailable or fails.', { default: false }),
      timeout_ms: { ...TIMEOUT, default: 30000 }
    }, ['commands']),
    handler: async ({ commands, document, force = false, keep_going = false, timeout_ms = 30000 }) =>
      H('invokeCommands', { commands, document, force, keepGoing: keep_going }, { timeoutMs: timeout_ms, label: 'command ' + commands[0] })
  });

  // ------------------------------------------------------------------ documents
  add({
    name: 'audition_list_documents', title: 'List open documents', annotations: READ,
    description: 'List every file and session open in Audition with type (waveform / multitrack), path, length, sample rate, channels and which one is in front.',
    inputSchema: shape({}),
    handler: async () => H('listDocuments', {})
  });

  add({
    name: 'audition_get_document', title: 'Describe a document', annotations: READ,
    description: 'Full details of one document: format, length, playhead, markers and - for a multitrack session - every track with its clips (start, end, source file).',
    inputSchema: shape({
      document: DOC,
      markers: b('Include the markers.', { default: true }),
      clips: b('Include the clips of each track (multitrack).', { default: true }),
      metadata: b('Include the XMP metadata (can be long).', { default: false })
    }),
    handler: async (a) => H('getDocument', a)
  });

  add({
    name: 'audition_open_files', title: 'Open files', annotations: CHANGE,
    description: 'Open audio files or multitrack sessions (.sesx) in Audition. Files that are already open are simply reported. Returns the details of each; a file that cannot be opened gets an "error" entry and the others still open.',
    inputSchema: shape({ paths: list(s('Full path of a file.'), 'Files to open.', { minItems: 1, maxItems: 200 }) }, ['paths']),
    handler: async ({ paths: files }) => H('openFiles', { paths: files.map((f) => absolute(f, 'file path')) }, { timeoutMs: 60000 })
  });

  add({
    name: 'audition_save_document', title: 'Save or export a document', annotations: RISKY,
    description: 'Save a document. Without "path": plain Save (File > Save). With "path": save the waveform under that name; Audition takes the format from the file extension (.wav is the safe choice, other formats use Audition\'s current settings for that format). export_copy=true writes a copy and leaves the open document pointing at its original file. An existing file at that path is overwritten.',
    inputSchema: shape({
      document: DOC,
      path: s('Full path to write, including the extension.'),
      export_copy: b('Write a copy instead of renaming the open document.', { default: false }),
      timeout_ms: { ...TIMEOUT, default: 60000 }
    }),
    handler: async ({ document, path: file, export_copy = false, timeout_ms = 60000 }) =>
      H('saveDocument', { document, path: file ? absolute(file, 'file path') : undefined, exportCopy: export_copy }, { timeoutMs: timeout_ms, label: 'save' })
  });

  add({
    name: 'audition_close_documents', title: 'Close documents', annotations: RISKY,
    description: 'Close one document, several, or all. Unsaved changes are not saved first - Audition may ask the person at the computer what to do, so save before closing.',
    inputSchema: shape({
      document: DOC,
      documents: list(ref('Document id, name, path or position.'), 'Several documents to close.'),
      all: b('Close everything.', { default: false })
    }),
    handler: async (a) => H('closeDocuments', a)
  });

  add({
    name: 'audition_activate_document', title: 'Bring a document to the front', annotations: CHANGE,
    description: 'Bring a document to the front. Menu commands, playback and selection always apply to the front document.',
    inputSchema: shape({ document: DOC }, ['document']),
    handler: async (a) => H('activateDocument', a)
  });

  // ------------------------------------------------------- transport / editing
  add({
    name: 'audition_transport', title: 'Play, stop, record, seek', annotations: CHANGE,
    description: 'Control playback and the playhead: play, stop, pause, record, toggle (play/stop), seek (just move the playhead), loop_on, loop_off, or status. "position" (seconds) moves the playhead first, so { action: "play", position: 12.5 } plays from 12.5 s. Returns the transport state and playhead.',
    inputSchema: shape({
      action: s('What to do.', { enum: ['status', 'play', 'stop', 'pause', 'record', 'toggle', 'seek', 'loop_on', 'loop_off'], default: 'status' }),
      position: n('Playhead position in seconds.', { minimum: 0 }),
      document: DOC
    }),
    handler: async (a) => H('transport', a)
  });

  add({
    name: 'audition_set_selection', title: 'Select a time range', annotations: CHANGE,
    description: 'Select a time range in the front document so that the next edit, effect or favorite applies to it. Give start and end in seconds, or mode "all" / "none". Typical use: select a range, then audition_invoke_command with EDIT_DELETE, EFFECTS_SILENCE, FAVORITES_FADE_OUT and so on.',
    inputSchema: shape({
      start: n('Start of the range in seconds.', { minimum: 0 }),
      end: n('End of the range in seconds.', { minimum: 0 }),
      mode: s('"range" (default, needs start and end), "all" or "none".', { enum: ['range', 'all', 'none'], default: 'range' }),
      document: DOC
    }),
    handler: async (a) => H('setSelection', a)
  });

  add({
    name: 'audition_add_markers', title: 'Add markers', annotations: CHANGE,
    description: 'Add one or many markers to a document. Each has start (seconds) and optional duration (seconds; 0 = point marker), name, type (cue, track, cart or subclip) and description. Returns the full marker list afterwards. To remove markers use audition_invoke_command with EDIT_DELETEALLMARKERS.',
    inputSchema: shape({
      markers: list(shape({
        start: n('Position in seconds.', { minimum: 0 }),
        duration: n('Length in seconds; 0 or omitted for a point marker.', { minimum: 0 }),
        name: s('Marker name.'),
        type: s('Marker type.', { enum: ['cue', 'track', 'cart', 'subclip'], default: 'cue' }),
        description: s('Optional description.')
      }, ['start']), 'Markers to add.', { minItems: 1, maxItems: 2000 }),
      document: DOC
    }, ['markers']),
    handler: async (a) => H('addMarkers', a)
  });

  // -------------------------------------------------------------- multitrack
  add({
    name: 'audition_edit_tracks', title: 'Add, change or remove tracks', annotations: RISKY,
    description: 'Change the tracks of a multitrack session, several operations per call. Each operation: { action: "add", kind: "audio"|"bus", layout: "mono"|"stereo"|"5.1", name } - { action: "set", track, name?, mute?, solo?, armed?, selected? } - { action: "remove", track }. Returns the resulting track list.',
    inputSchema: shape({
      operations: list(shape({
        action: s('add, set or remove.', { enum: ['add', 'set', 'remove'] }),
        track: TRACK,
        kind: s('For add: audio or bus.', { enum: ['audio', 'bus'], default: 'audio' }),
        layout: s('For add: mono, stereo or 5.1.', { default: 'stereo' }),
        name: s('Track name.'),
        mute: b('Mute the track.'), solo: b('Solo the track.'), armed: b('Arm the track for recording.'), selected: b('Select the track.')
      }, ['action']), 'Operations, applied in order.', { minItems: 1, maxItems: 100 }),
      document: DOC,
      keep_going: b('Continue after an operation fails.', { default: false })
    }, ['operations']),
    handler: async ({ operations, document, keep_going = false }) => H('editTracks', { operations, document, keepGoing: keep_going })
  });

  add({
    name: 'audition_edit_clips', title: 'Place, move or remove clips', annotations: RISKY,
    description: 'Work with clips in a multitrack session, several operations per call. { action: "add", file: "/full/path.wav" (or source: an open document), track (position, name, or "new"), start: seconds } places a file on a track. { action: "move", track, clip, start?, to_track? } moves a clip in time and/or to another track. { action: "remove", track, clip }. { action: "select" | "deselect", track, clip, exclusive? }. Returns every track with its clips.',
    inputSchema: shape({
      operations: list(shape({
        action: s('add, move, remove, select or deselect.', { enum: ['add', 'move', 'remove', 'select', 'deselect'] }),
        file: s('For add: full path of the audio file to place.'),
        source: ref('For add: an already open waveform document instead of a file.'),
        track: ref('Track position, name, or "new" (add only) to create a track for the clip.'),
        clip: CLIP,
        start: n('Where the clip starts on the timeline, in seconds.', { minimum: 0 }),
        to_track: TRACK,
        layout: s('With track "new": mono, stereo or 5.1.'),
        track_name: s('With track "new": name of the new track.'),
        exclusive: b('For select: deselect everything else first.')
      }, ['action']), 'Operations, applied in order.', { minItems: 1, maxItems: 500 }),
      document: DOC,
      keep_going: b('Continue after an operation fails.', { default: false }),
      timeout_ms: { ...TIMEOUT, default: 60000 }
    }, ['operations']),
    handler: async ({ operations, document, keep_going = false, timeout_ms = 60000 }) => {
      const ops = operations.map((op) => {
        const o = camel(op);
        if (o.file) o.file = absolute(o.file, 'file path');
        return o;
      });
      return H('editClips', { operations: ops, document, keepGoing: keep_going }, { timeoutMs: timeout_ms, label: 'clips' });
    }
  });

  // ------------------------------------------------------------------ effects
  add({
    name: 'audition_apply_favorites', title: 'Apply Favorites', annotations: RISKY,
    description: 'Apply one or more of Audition\'s Favorites (saved effect chains, e.g. "Normalize to -3 dB", "Fade In", or any the user recorded) to a waveform document, in order. They act on the current selection, or the whole file when nothing is selected. Use the names exactly as shown in Audition\'s Favorites menu; audition_list_commands with filter "favorites" shows the ones Audition offers as commands. This is the reliable way to run an effect with specific settings.',
    inputSchema: shape({
      favorites: list(s('Favorite name as shown in the Favorites menu.'), 'Favorites to apply, in order.', { minItems: 1, maxItems: 30 }),
      document: DOC,
      keep_going: b('Continue when one cannot be applied.', { default: false }),
      timeout_ms: { ...TIMEOUT, default: 120000 }
    }, ['favorites']),
    handler: async ({ favorites, document, keep_going = false, timeout_ms = 120000 }) =>
      H('applyFavorites', { favorites, document, keepGoing: keep_going }, { timeoutMs: timeout_ms, label: 'favorite ' + favorites[0] })
  });

  add({
    name: 'audition_effects', title: 'Effects Rack', annotations: RISKY,
    description: 'Read and edit an Effects Rack: of a track (give track), of a clip (track and clip), or of a waveform document (neither). Operations: { action: "list" } - { action: "insert", effect: "Parametric Equalizer", slot?, preset?, parameters? } - { action: "set", slot, parameters: { name: value }, preset?, power? } - { action: "power", slot, on } - { action: "remove", slot }. Always returns the rack with every effect\'s parameters (name, unit, range, value) and presets, so read first and then set. On a waveform document the rack is applied to the audio with audition_invoke_command EFFECTS_RENDEREFFECTSRACK. Not every Audition build exposes racks to scripts; the answer says so and suggests alternatives.',
    inputSchema: shape({
      document: DOC,
      track: TRACK,
      clip: CLIP,
      operations: list(shape({
        action: s('list, insert, set, power or remove.', { enum: ['list', 'insert', 'set', 'power', 'remove'] }),
        slot: i('Rack slot, counted from 0. For insert: omit to use the first free slot.', { minimum: 0 }),
        effect: s('For insert: effect name as in Audition\'s Effects menu, or its component id.'),
        preset: s('Name of one of the effect\'s presets.'),
        parameters: { type: 'object', description: 'Parameter names and numeric values, as listed by the "list" action.', additionalProperties: { type: 'number' } },
        on: b('For power: switch the slot on or off.'),
        power: b('For set: also switch the slot on or off.')
      }, ['action']), 'Operations, applied in order. Default: just list.', { maxItems: 100 }),
      keep_going: b('Continue after an operation fails.', { default: false })
    }),
    handler: async ({ document, track, clip, operations, keep_going = false }) =>
      H('effects', { document, track, clip, operations: operations && operations.length ? operations : undefined, keepGoing: keep_going }, { timeoutMs: 60000, label: 'effects' })
  });

  // ----------------------------------------------------- bigger jobs, in one call
  add({
    name: 'audition_mixdown', title: 'Mix a session down to a file', annotations: RISKY,
    description: 'Mix a multitrack session down into a new waveform document and optionally save it. range: "all" (whole session), "selection" (the time selection) or "selected_clips". save_to: full path with extension for the result (.wav is the safe choice). Returns the new document. Long sessions take a while; if the answer is status "running", collect it later.',
    inputSchema: shape({
      document: DOC,
      range: s('What to mix down.', { enum: ['all', 'selection', 'selected_clips'], default: 'all' }),
      save_to: s('Full path to save the mixdown to, including the extension.'),
      timeout_ms: { ...TIMEOUT, default: 120000 }
    }),
    handler: async ({ document, range = 'all', save_to, timeout_ms = 120000 }, ctx) => {
      const command = { all: 'MULTITRACK_MIXDOWNALLTONEWFILE', selection: 'MULTITRACK_MIXDOWNSELECTIONTONEWFILE', selected_clips: 'MULTITRACK_MIXDOWNSELECTEDCLIPSTONEWFILE' }[range];
      const target = save_to ? absolute(save_to, 'file path') : null;
      const started = Date.now();
      const session = await H('getDocument', { document, markers: false, clips: false });
      if (session.type !== 'multitrack') throw new BridgeError(`"${session.name}" is not a multitrack session.`, 'A waveform document is already a single file: save it with audition_save_document.', 'argument');
      const before = (await H('documentIds', {})).ids;
      const run = await H('invokeCommands', { commands: [command], document: session.id }, { timeoutMs: timeout_ms, label: 'mixdown' });
      const step = run.results[0];
      if (!step.invoked) throw new BridgeError(`Audition would not run ${step.command} (${step.enabled ? 'the command failed' : 'it is unavailable right now'}).`,
        range === 'all' ? 'The session may be empty.' : 'This range needs a time selection or selected clips.', 'command');
      let found = null;
      while (Date.now() - started < timeout_ms) {
        const look = await H('newDocumentSince', { ids: before }, { timeoutMs: 10000, label: 'mixdown' });
        if (look.found && !look.busy) { found = look.document; break; }
        ctx.progress(Date.now() - started, timeout_ms, 'mixing down');
        await sleep(250);
      }
      if (!found) return { status: 'pending', note: 'The mixdown has not appeared yet. Check audition_list_documents in a moment.', seconds: Math.round((Date.now() - started) / 1000) };
      const out = { mixdown: found, seconds: Math.round((Date.now() - started) / 100) / 10 };
      if (target) out.saved = await H('saveDocument', { document: found.id, path: target, exportCopy: false }, { timeoutMs: Math.max(10000, timeout_ms - (Date.now() - started)), label: 'save mixdown' });
      return out;
    }
  });

  add({
    name: 'audition_batch_process', title: 'Process many files', annotations: RISKY,
    description: 'Run the same steps on many audio files: each file is opened, processed, saved and closed. Steps are applied in order and each is one of { "favorite": name } - { "command": name } - { "select": { "start": s, "end": s } or { "mode": "all" } } - { "markers": [...] } - { "script": "ExtendScript function body; doc is the document" }. Results go to output_dir and/or get output_suffix and/or output_extension (Audition takes the format from the extension); to save over the originals set overwrite=true. Example: normalise a folder of takes into a "clean" folder.',
    inputSchema: shape({
      files: list(s('Full path of an audio file.'), 'Files to process.', { minItems: 1, maxItems: 1000 }),
      steps: list({ type: 'object', description: 'One of: {favorite}, {command}, {select}, {markers}, {script}.', additionalProperties: true }, 'Steps applied to every file.', { minItems: 1, maxItems: 40 }),
      output_dir: s('Folder for the results (created if needed). Default: next to each source file.'),
      output_suffix: s('Text added to each file name before the extension, e.g. "_clean".'),
      output_extension: s('Extension, and therefore format, of the results, e.g. "wav". Default: same as the source.'),
      overwrite: b('Save over the original files when no other output is given.', { default: false }),
      keep_going: b('Continue with the next file after a failure.', { default: true }),
      timeout_per_file_ms: i('Time allowed per file (milliseconds).', { minimum: 1000, maximum: 900000, default: 120000 })
    }, ['files', 'steps']),
    handler: async ({ files, steps, output_dir, output_suffix = '', output_extension, overwrite = false, keep_going = true, timeout_per_file_ms = 120000 }, ctx) => {
      const somewhereElse = !!(output_dir || output_suffix || output_extension);
      if (!somewhereElse && !overwrite) throw new BridgeError('Nowhere to save the results.', 'Give output_dir, output_suffix or output_extension - or set overwrite=true to save over the originals.', 'argument');
      const results = [];
      let ok = 0, failed = 0;
      for (let k = 0; k < files.length; k++) {
        const src = absolute(files[k], 'file path');
        const ext = output_extension ? '.' + String(output_extension).replace(/^\./, '') : path.extname(src);
        const out = somewhereElse ? path.join(output_dir ? absolute(output_dir, 'folder path') : path.dirname(src), path.basename(src, path.extname(src)) + output_suffix + ext) : null;
        ctx.progress(k, files.length, path.basename(src));
        if (out && path.resolve(out) === path.resolve(src)) {
          results.push({ file: src, error: 'The output would overwrite the source file. Use a suffix, another folder, or overwrite=true alone.' });
          failed++;
          if (!keep_going) break;
          continue;
        }
        try {
          const r = await H('processFile', { path: src, steps, output: out, saveInPlace: !out, exportCopy: true, close: true, keepGoing: false }, { timeoutMs: timeout_per_file_ms, label: 'batch ' + path.basename(src) });
          const good = r.completed && (!r.saved || r.saved.ok);
          if (good) ok++; else failed++;
          results.push(r);
          if (!good && !keep_going) break;
        } catch (e) {
          if (e instanceof StillRunning) {
            results.push({ file: src, status: 'running', job_id: e.job.id, note: 'Still working on this file; the batch stopped here. Collect it with audition_get_result, then continue with the remaining files.' });
            break;
          }
          failed++;
          results.push({ file: src, error: e.message });
          if (!keep_going) break;
        }
      }
      return { files: files.length, succeeded: ok, failed, remaining: files.length - results.length, results };
    }
  });

  add({
    name: 'audition_wait_until', title: 'Wait for Audition', annotations: CHANGE,
    description: 'Wait until something is true in Audition, then return - instead of polling by hand. condition: "idle" (not playing or recording, front document not busy), "playback_stopped", or any ExtendScript expression such as "app.documents.length > 2". Returns whether it was met and how long it took.',
    inputSchema: shape({
      condition: s('"idle", "playback_stopped", or an ExtendScript expression that becomes true.', { default: 'idle' }),
      timeout_ms: i('Give up after this long (milliseconds).', { minimum: 100, maximum: 600000, default: 30000 }),
      interval_ms: i('How often to check (milliseconds).', { minimum: 50, maximum: 10000, default: 200 })
    }),
    handler: async ({ condition = 'idle', timeout_ms = 30000, interval_ms = 200 }, ctx) => {
      const presets = {
        idle: '!app.transport.isPlaying && !app.transport.isRecording && !(app.activeDocument && app.activeDocument.isBusy)',
        playback_stopped: '!app.transport.isPlaying'
      };
      const expr = presets[condition] || condition;
      const started = Date.now();
      let last = null, checks = 0;
      while (true) {
        last = await H('check', { condition: expr }, { timeoutMs: 10000, label: 'wait' });
        checks++;
        if (last.met) return { met: true, seconds: Math.round((Date.now() - started) / 100) / 10, checks, transport: last.transport };
        if (Date.now() - started + interval_ms > timeout_ms || ctx.cancelled()) break;
        ctx.progress(Date.now() - started, timeout_ms, 'waiting');
        await sleep(interval_ms);
      }
      return { met: false, seconds: Math.round((Date.now() - started) / 100) / 10, checks, lastValue: last ? last.value : null, transport: last ? last.transport : null };
    }
  });

  add({
    name: 'audition_analyze_audio', title: 'Measure audio', annotations: READ,
    description: 'Measure an audio file or an open waveform document, so decisions can be based on numbers: peak and RMS level (dBFS), integrated loudness (LUFS, EBU R 128), clipped samples, DC offset, every silence longer than min_silence_ms (start/end in seconds), where the sound is, and a coarse level envelope. Give "path" for a WAV file on disk, or "document" to measure an open document in its current state (a temporary WAV copy is exported and deleted).',
    inputSchema: shape({
      path: s('Full path of a WAV file.'),
      document: DOC,
      silence_threshold_db: n('Level below which audio counts as silence (dBFS).', { minimum: -120, maximum: 0, default: -50 }),
      min_silence_ms: n('Shortest silence to report (milliseconds).', { minimum: 10, maximum: 600000, default: 300 }),
      envelope_points: i('Number of points in the level envelope (0 to leave it out).', { minimum: 0, maximum: 2000, default: 100 }),
      max_regions: i('Most silence / sound regions to list.', { minimum: 1, maximum: 5000, default: 200 }),
      loudness: b('Measure integrated loudness (slightly slower).', { default: true })
    }),
    handler: async ({ path: file, document, silence_threshold_db = -50, min_silence_ms = 300, envelope_points = 100, max_regions = 200, loudness = true }) => {
      const { analyzeWav } = await import('./analyze.mjs');
      const opts = { silenceThresholdDb: silence_threshold_db, minSilenceMs: min_silence_ms, envelopePoints: envelope_points, maxRegions: max_regions, loudness };
      const measure = (target) => {
        try { return analyzeWav(target, opts); }
        catch (e) { throw new BridgeError(e.message, null, 'argument'); }
      };
      if (file) {
        const full = absolute(file, 'file path');
        if (!fs.existsSync(full)) throw new BridgeError('File not found: ' + full, null, 'argument');
        return measure(full);
      }
      const temp = path.join(os.tmpdir(), 'audition-mcp-' + crypto.randomBytes(6).toString('hex') + '.wav');
      try {
        const saved = await H('saveDocument', { document, path: temp, exportCopy: true }, { timeoutMs: 120000, label: 'export for analysis' });
        if (!(await waitForFile(temp, 60000))) throw new BridgeError('Audition did not write the temporary copy for analysis.', 'Save the document as WAV and pass its path instead.', 'export');
        const result = measure(temp);
        delete result.file;
        return { document: saved.document ? saved.document.name : null, measuredFrom: 'a temporary export of the document as it is now (unsaved edits included)', ...result };
      } finally {
        fs.rmSync(temp, { force: true });
      }
    }
  });

  add({
    name: 'audition_self_test', title: 'Test what works on this Audition', annotations: READ,
    description: 'Check which scripting features this copy of Audition really has (they differ between versions) and time the link. Read-only. Run it once after installing, and whenever a tool reports that a feature is missing.',
    inputSchema: shape({}),
    handler: async () => {
      const t0 = performance.now();
      const caps = await H('capabilities', {}, { timeoutMs: 30000, label: 'self test' });
      const first = Math.round(performance.now() - t0);
      const times = [];
      for (let k = 0; k < 20; k++) {
        const a = performance.now();
        await host.run('1', undefined, { timeoutMs: 5000, label: 'self test' });
        times.push(performance.now() - a);
      }
      times.sort((x, y) => x - y);
      const missing = caps.features.filter((f) => !f.available).map((f) => f.feature);
      return {
        audition: caps.app.name + ' ' + caps.app.version + (caps.app.build ? ' (' + caps.app.build + ')' : ''),
        scriptDictionary: caps.scriptDictionary ? 'available (the reference is read live from the application)' : 'not available on this build (a built-in class list is used)',
        classes: caps.classCount, commands: caps.commandCount,
        features: caps.features,
        missing,
        effectsRack: caps.effectRackOn.length ? caps.effectRackOn : 'not exposed to scripts on this build - use Favorites for effects',
        timing: { scriptRoundTripMs: { fastest: Math.round(times[0] * 100) / 100, median: Math.round(times[10] * 100) / 100, slowest: Math.round(times[19] * 100) / 100 }, capabilityScanMs: first }
      };
    }
  });

  return tools;
}
