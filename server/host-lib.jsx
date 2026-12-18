/*
 * Audition MCP - host library (runs inside Adobe Audition's scripting engine)
 * ---------------------------------------------------------------------------
 * The MCP server sends this file into Audition once per session; it is not part
 * of the CEP extension, so updating the server is all it takes to update it.
 *
 * LANGUAGE LEVEL: ExtendScript = ECMAScript 3.
 *   - no JSON, Object.keys, Array.prototype.indexOf/map/forEach, String.prototype.trim
 *   - no let/const, arrow functions, template strings, getters, trailing commas
 *   - no reserved words as property names, no nested ?: without parentheses
 *
 * Everything returned to the server is a JSON string built by the serializer below.
 * The placeholders __NS__ and __VERSION__ are filled in by the server.
 */
(function () {
  var NS = '__NS__';
  var VERSION = '__VERSION__';
  var G = $.global;
  var M = {};
  var api = {};

  var MAX_DEPTH = 14;
  var MAX_NODES = 60000;
  var MAX_ITEMS = 5000;
  var MAX_STRING = 400000;
  var HEX = '0123456789abcdef';

  // ------------------------------------------------------------------ basics
  function fail(message, hint) {
    var e = new Error(message);
    e.name = 'AuditionMcpError';
    if (hint) { e.hint = hint; }
    throw e;
  }

  function get(obj, name, dflt) {
    var v;
    try { v = obj[name]; } catch (e) { return dflt; }
    if (v === undefined) { return dflt; }
    return v;
  }

  function has(obj, name) {
    try { return obj[name] !== undefined; } catch (e) { return false; }
  }

  function str(v) {
    if (v === undefined || v === null) { return ''; }
    try { return String(v); } catch (e) { return ''; }
  }

  function num(v) {
    var n = Number(v);
    if (isNaN(n)) { return 0; }
    return n;
  }

  function trim(s) {
    return str(s).replace(/^\s+/, '').replace(/\s+$/, '');
  }

  function lower(s) { return str(s).toLowerCase(); }

  function own(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }

  function contains(list, item) {
    var i;
    for (i = 0; i < list.length; i++) { if (list[i] === item) { return true; } }
    return false;
  }

  function isArr(v) { return v instanceof Array; }

  function isFileObj(v) {
    try {
      if ((typeof File !== 'undefined') && (v instanceof File)) { return true; }
      if ((typeof Folder !== 'undefined') && (v instanceof Folder)) { return true; }
    } catch (e) { return false; }
    return false;
  }

  function className(v) {
    var r;
    try { r = v.reflect; } catch (e) { return ''; }
    if (!r) { return ''; }
    try { return str(r.name); } catch (e2) { return ''; }
  }

  function baseName(p) {
    var s = str(p), a = s.lastIndexOf('/'), b = s.lastIndexOf('\\');
    return s.substring(Math.max(a, b) + 1);
  }

  function pad2(n) { if (n < 10) { return '0' + n; } return String(n); }

  function isoDate(d) {
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()) + 'T' +
      pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds()) + 'Z';
  }

  // -------------------------------------------------------------- serializer
  function quote(s) {
    var out = [], n = s.length, start = 0, i, code;
    for (i = 0; i < n; i++) {
      code = s.charCodeAt(i);
      if ((code >= 32) && (code < 127) && (code !== 34) && (code !== 92)) { continue; }
      if (i > start) { out.push(s.substring(start, i)); }
      start = i + 1;
      if (code === 34) { out.push('\\"'); }
      else if (code === 92) { out.push('\\\\'); }
      else if (code === 10) { out.push('\\n'); }
      else if (code === 13) { out.push('\\r'); }
      else if (code === 9) { out.push('\\t'); }
      else {
        out.push('\\u' + HEX.charAt((code >> 12) & 15) + HEX.charAt((code >> 8) & 15) + HEX.charAt((code >> 4) & 15) + HEX.charAt(code & 15));
      }
    }
    if (start === 0) { return '"' + s + '"'; }
    if (start < n) { out.push(s.substring(start, n)); }
    return '"' + out.join('') + '"';
  }

  // Names of the reflected (scriptable) properties of a host object.
  function hostProps(v) {
    var names = [], props, i, nm;
    try { props = v.reflect.properties; } catch (e) { props = null; }
    if (!props) { return names; }
    for (i = 0; i < props.length; i++) {
      nm = str(get(props[i], 'name', ''));
      if ((nm === '') || (nm === '__proto__') || (nm === 'reflect') || (nm === 'prototype') || (nm === 'constructor') ||
          (nm === '__class__') || (nm === '__count__') || (nm === 'parent') || (nm === 'ancestor')) { continue; }
      names.push(nm);
    }
    return names;
  }

  // Number of items when the host object is an indexable collection, otherwise -1.
  function collectionLength(v, cls, names) {
    var n;
    if ((cls.indexOf('Collection') < 0) && !contains(names, 'index')) { return -1; }
    try { n = v.length; } catch (e) { return -1; }
    if ((typeof n === 'number') && (n >= 0) && (n === Math.floor(n))) { return n; }
    return -1;
  }

  function serSummary(v, cls, cx) {
    var keys = ['id', 'name', 'displayName', 'path'], i, val, t;
    cx.out.push('{"__class":', quote(cls));
    for (i = 0; i < keys.length; i++) {
      val = get(v, keys[i], undefined);
      t = typeof val;
      if ((t === 'string') || (t === 'number')) { cx.out.push(',', quote(keys[i]), ':'); serValue(val, cx, 0, 0); }
    }
    cx.out.push('}');
  }

  function serHost(v, cls, cx, depth, hd) {
    var names, i, nm, val, n, t, limit;
    if (hd <= 0) { serSummary(v, cls, cx); return; }
    names = hostProps(v);
    n = collectionLength(v, cls, names);
    cx.out.push('{"__class":', quote(cls));
    if (n >= 0) {
      limit = Math.min(n, MAX_ITEMS);
      cx.out.push(',"length":', String(n), ',"items":[');
      for (i = 0; i < limit; i++) {
        if (i > 0) { cx.out.push(','); }
        try { val = v[i]; } catch (e) { val = null; }
        serValue(val, cx, depth + 1, hd);
      }
      cx.out.push(']');
    }
    for (i = 0; i < names.length; i++) {
      nm = names[i];
      if ((n >= 0) && ((nm === 'length') || (nm === 'index'))) { continue; }
      try { val = v[nm]; } catch (e2) { continue; }
      t = typeof val;
      if ((t === 'function') || (t === 'undefined')) { continue; }
      cx.out.push(',', quote(nm), ':');
      serValue(val, cx, depth + 1, hd - 1);
    }
    cx.out.push('}');
  }

  function serPlain(o, cx, depth, hd) {
    var k, first = true, v, t;
    cx.out.push('{');
    for (k in o) {
      if (!own(o, k)) { continue; }
      try { v = o[k]; } catch (e) { continue; }
      t = typeof v;
      if ((t === 'function') || (t === 'undefined')) { continue; }
      if (!first) { cx.out.push(','); }
      first = false;
      cx.out.push(quote(str(k)), ':');
      serValue(v, cx, depth + 1, hd);
    }
    cx.out.push('}');
  }

  function serArray(a, cx, depth, hd) {
    var i, n = a.length, limit = Math.min(n, MAX_ITEMS);
    cx.out.push('[');
    for (i = 0; i < limit; i++) {
      if (i > 0) { cx.out.push(','); }
      serValue(a[i], cx, depth + 1, hd);
    }
    if (n > limit) { cx.out.push(',"[' + (n - limit) + ' more items not shown]"'); }
    cx.out.push(']');
  }

  function errInfo(e, code) {
    var o = {}, line, lines;
    o.name = str(get(e, 'name', 'Error')) || 'Error';
    o.message = str(get(e, 'message', e));
    line = get(e, 'line', undefined);
    if (line !== undefined) { o.line = num(line); }
    if (get(e, 'number', undefined) !== undefined) { o.number = num(e.number); }
    if (get(e, 'hint', undefined) !== undefined) { o.hint = str(e.hint); }
    if (get(e, 'fileName', undefined)) { o.file = baseName(e.fileName); }
    if (code && o.line && (o.line > 0)) {
      lines = str(code).split('\n');
      if (o.line <= lines.length) { o.sourceLine = trim(lines[o.line - 1]).substring(0, 200); }
    }
    return o;
  }

  function serValue(v, cx, depth, hd) {
    var t = typeof v, cls;
    if ((v === null) || (t === 'undefined')) { cx.out.push('null'); return; }
    if (t === 'boolean') { cx.out.push(v ? 'true' : 'false'); return; }
    if (t === 'number') { cx.out.push(isFinite(v) ? String(v) : 'null'); return; }
    if (t === 'string') {
      if (v.length > MAX_STRING) { v = v.substring(0, MAX_STRING) + '...[truncated]'; }
      cx.out.push(quote(v));
      return;
    }
    if (t === 'function') { cx.out.push('"[function]"'); return; }
    if (t === 'xml') {
      try { cx.out.push(quote(str(v.toXMLString()))); } catch (e) { cx.out.push('"[xml]"'); }
      return;
    }
    cx.nodes++;
    if (cx.nodes > MAX_NODES) { cx.out.push('"[truncated: result too large]"'); return; }
    if (depth > MAX_DEPTH) { cx.out.push('"[truncated: nested too deep]"'); return; }
    if (v instanceof Date) { cx.out.push(quote(isoDate(v))); return; }
    if (isArr(v)) { serArray(v, cx, depth, hd); return; }
    if (v instanceof Error) { serPlain(errInfo(v, null), cx, depth, hd); return; }
    if (isFileObj(v)) { cx.out.push(quote(str(v.fsName))); return; }
    cls = className(v);
    if ((cls === '') || (cls === 'Object')) { serPlain(v, cx, depth, hd); return; }
    serHost(v, cls, cx, depth, hd);
  }

  function toJson(v, hostDepth) {
    var cx = { out: [], nodes: 0 };
    var hd = hostDepth;
    if ((typeof hd !== 'number') || isNaN(hd)) { hd = 1; }
    serValue(v, cx, 0, hd);
    return cx.out.join('');
  }
  M.stringify = toJson;

  function okEnvelope(v, t0, hostDepth) {
    var body = toJson(v, hostDepth);
    return '{"ok":true' + ((v === undefined) ? ',"u":true' : '') + ',"t":' + (new Date().getTime() - t0) + ',"v":' + body + '}';
  }

  function errEnvelope(info, t0) {
    return '{"ok":false,"t":' + (new Date().getTime() - t0) + ',"e":' + toJson(info, 0) + '}';
  }

  // ------------------------------------------------------- running user code
  // User code must not see (or be able to overwrite) this library's own variables, so it runs
  // in functions made with the Function constructor: their only outer scope is the global object.
  var evalWithArgs = new Function('__src', 'args', 'return eval(__src);');
  var fnWithArgs = new Function('__src', 'args', 'return (new Function("args", __src))(args);');
  var evalGlobal = new Function('__src', 'return eval(__src);');

  // Runs a script. The value of its last expression is the result; a top-level
  // "return value;" works as well. Plain "var"s live for this call only -
  // assign to $.global.name (or leave out "var") to keep something for later calls.
  M.run = function (code, argsJson, hostDepth) {
    var t0 = new Date().getTime(), args = null, v;
    if (argsJson) {
      try { args = eval('(' + argsJson + ')'); }
      catch (e0) { return errEnvelope({ name: 'ArgumentError', message: 'args is not valid JSON: ' + str(e0) }, t0); }
    }
    $.__aumcpRan = 0;
    try {
      v = evalWithArgs('void($.__aumcpRan=1);' + code, args);
    } catch (e) {
      if (($.__aumcpRan === 0) && (/\breturn\b/).test(code)) {
        // Nothing ran, so the script did not compile as a program. The usual reason is a
        // top-level "return": run it as a function body instead.
        try { v = fnWithArgs(code, args); }
        catch (e2) { return errEnvelope(errInfo(e2, code), t0); }
      } else {
        return errEnvelope(errInfo(e, code), t0);
      }
    }
    try { return okEnvelope(v, t0, hostDepth); }
    catch (e3) { return errEnvelope({ name: 'SerializeError', message: 'Could not convert the result to JSON: ' + str(e3) }, t0); }
  };

  // Runs a script file the way Audition itself would ($.evalFile): #include works and paths are
  // relative to the file. "args" is visible to it as a global for the duration of the call.
  M.runFile = function (path, argsJson, hostDepth) {
    var t0 = new Date().getTime(), f = new File(path), args = null, v, before;
    if (!f.exists) { return errEnvelope({ name: 'AuditionMcpError', message: 'Script file not found: ' + path }, t0); }
    if (argsJson) {
      try { args = eval('(' + argsJson + ')'); }
      catch (e0) { return errEnvelope({ name: 'ArgumentError', message: 'args is not valid JSON: ' + str(e0) }, t0); }
    }
    before = G.args;
    G.args = args;
    try { v = $.evalFile(f); }
    catch (e) { G.args = before; return errEnvelope(errInfo(e, null), t0); }
    G.args = before;
    try { return okEnvelope(v, t0, hostDepth); }
    catch (e3) { return errEnvelope({ name: 'SerializeError', message: 'Could not convert the result to JSON: ' + str(e3) }, t0); }
  };

  // Calls one of the api.* functions below.
  M.call = function (name, argsJson, hostDepth) {
    var t0 = new Date().getTime(), args = {}, fn = api[name], v;
    if (typeof fn !== 'function') { return errEnvelope({ name: 'AuditionMcpError', message: 'Unknown host function: ' + name }, t0); }
    if (argsJson) {
      try { args = eval('(' + argsJson + ')'); }
      catch (e0) { return errEnvelope({ name: 'ArgumentError', message: 'arguments are not valid JSON: ' + str(e0) }, t0); }
    }
    if ((args === null) || (typeof args !== 'object')) { args = {}; }
    try { v = fn(args); }
    catch (e) { return errEnvelope(errInfo(e, null), t0); }
    try { return okEnvelope(v, t0, hostDepth); }
    catch (e3) { return errEnvelope({ name: 'SerializeError', message: 'Could not convert the result to JSON: ' + str(e3) }, t0); }
  };

  // ------------------------------------------------------------- documents
  function allDocs() {
    var list = [], d, i, n;
    try { d = app.documents; } catch (e) { d = null; }
    if (!d) { return list; }
    n = num(get(d, 'length', 0));
    for (i = 0; i < n; i++) { if (d[i]) { list.push(d[i]); } }
    return list;
  }

  function activeDoc() {
    var d;
    try { d = app.activeDocument; } catch (e) { d = null; }
    if (!d) { return null; }
    return d;
  }

  function docType(doc) {
    var c = className(doc);
    if (c === 'WaveDocument') { return 'waveform'; }
    if (c === 'MultitrackDocument') { return 'multitrack'; }
    if (c === '') { return 'unknown'; }
    return c;
  }

  function sameDoc(a, b) {
    if (!a || !b) { return false; }
    return str(get(a, 'id', 'a')) === str(get(b, 'id', 'b'));
  }

  function rate(doc) { return num(get(doc, 'sampleRate', 0)); }

  function toSeconds(doc, samples) {
    var sr = rate(doc);
    if (sr <= 0) { return 0; }
    return num(samples) / sr;
  }

  function toSamples(doc, seconds) {
    var sr = rate(doc);
    if (sr <= 0) { fail('The document reports no sample rate, so seconds cannot be converted to samples.'); }
    return Math.round(num(seconds) * sr);
  }

  function findDoc(ref) {
    var list = allDocs(), i, d, s, lc, hits = [], names = [];
    if ((ref === undefined) || (ref === null) || (ref === '') || (ref === 'active')) {
      d = activeDoc();
      if (!d) { fail('No document is open in Audition.', 'Open a file first with audition_open_files.'); }
      return d;
    }
    if (typeof ref === 'number') {
      if ((ref < 0) || (ref >= list.length)) { fail('There is no document at index ' + ref + ' (' + list.length + ' open).'); }
      return list[ref];
    }
    s = str(ref);
    for (i = 0; i < list.length; i++) { if (str(get(list[i], 'id', '')) === s) { return list[i]; } }
    for (i = 0; i < list.length; i++) { if (str(get(list[i], 'path', '')) === s) { return list[i]; } }
    for (i = 0; i < list.length; i++) { if (str(get(list[i], 'displayName', '')) === s) { return list[i]; } }
    lc = lower(s);
    for (i = 0; i < list.length; i++) {
      d = list[i];
      if ((lower(get(d, 'displayName', '')) === lc) || (lower(baseName(get(d, 'path', ''))) === lc) || (lower(get(d, 'path', '')) === lc)) { hits.push(d); }
    }
    // a bare number that is nobody's id or name is a position in the list
    if ((hits.length === 0) && (/^[0-9]+$/).test(s) && (Number(s) < list.length)) { return list[Number(s)]; }
    if (hits.length === 0) {
      for (i = 0; i < list.length; i++) {
        d = list[i];
        if ((lower(get(d, 'displayName', '')).indexOf(lc) >= 0) || (lower(baseName(get(d, 'path', ''))).indexOf(lc) >= 0)) { hits.push(d); }
      }
    }
    if (hits.length === 1) { return hits[0]; }
    for (i = 0; i < list.length; i++) { names.push(str(get(list[i], 'displayName', ''))); }
    if (hits.length > 1) { fail('"' + s + '" matches more than one open document.', 'Use the document id or its index. Open documents: ' + names.join(', ')); }
    fail('No open document matches "' + s + '".', 'Open documents: ' + (names.length ? names.join(', ') : '(none)'));
    return null;
  }

  // Finds the document and (optionally) brings it to the front; menu commands act on the front document.
  function useDoc(ref, activate) {
    var doc = findDoc(ref);
    if (activate && !sameDoc(doc, activeDoc())) {
      try { doc.activate(); } catch (e) { fail('Could not bring "' + str(get(doc, 'displayName', '')) + '" to the front: ' + str(e)); }
    }
    return doc;
  }

  function formatInfo(doc) {
    var f = get(doc, 'audioFormat', null), o = {}, layout, n, i, labels = [], label;
    if (!f) { return null; }
    if (has(f, 'sampleRate')) { o.sampleRate = num(f.sampleRate); }
    if (has(f, 'bitDepth')) { o.bitDepth = num(f.bitDepth); }
    layout = get(f, 'channelLayout', null);
    if (layout) {
      n = num(get(layout, 'length', 0));
      o.channels = n;
      for (i = 0; i < n; i++) {
        label = '';
        try { label = str(AudioChannelLayout.label(layout[i])); } catch (e) { label = str(get(layout, i, '')); }
        labels.push(label);
      }
      o.channelLabels = labels;
    }
    return o;
  }

  var DOC_BASE_PROPS = ['id', 'displayName', 'path', 'sampleRate', 'duration', 'playheadPosition', 'audioFormat', 'markers',
    'metadata', 'audioTracks', 'audioClipSelection', 'isBusy', 'busyProgress', 'exists'];

  // Readable primitive properties we do not know by name (newer Audition builds add some).
  function extraProps(obj, known) {
    var names = hostProps(obj), i, nm, v, t, o = {}, any = false;
    for (i = 0; i < names.length; i++) {
      nm = names[i];
      if (contains(known, nm)) { continue; }
      try { v = obj[nm]; } catch (e) { continue; }
      t = typeof v;
      if ((t === 'string') || (t === 'number') || (t === 'boolean')) { o[nm] = v; any = true; }
      else if ((v !== null) && (t === 'object')) { o[nm] = '[' + (className(v) || 'object') + ']'; any = true; }
    }
    if (any) { return o; }
    return null;
  }

  function markerList(doc) {
    var out = [], ms, i, m, n;
    try { ms = doc.markers; } catch (e) { ms = null; }
    if (!ms) { return out; }
    n = num(get(ms, 'length', 0));
    for (i = 0; i < n; i++) {
      m = ms[i];
      if (!m) { continue; }
      out.push({
        index: i,
        name: str(get(m, 'name', '')),
        start: toSeconds(doc, get(m, 'start', 0)),
        duration: toSeconds(doc, get(m, 'length', 0)),
        type: str(get(m, 'type', '')),
        description: str(get(m, 'description', ''))
      });
    }
    return out;
  }

  function trackKind(t) {
    var v = get(t, 'type', -1);
    try {
      if (v === AudioTrack.AUDIOTRACKTYPE_CLIP) { return 'audio'; }
      if (v === AudioTrack.AUDIOTRACKTYPE_BUS) { return 'bus'; }
      if (v === AudioTrack.AUDIOTRACKTYPE_MASTER) { return 'master'; }
    } catch (e) { return 'unknown'; }
    return 'unknown';
  }

  function clipInfo(doc, clip, index) {
    var o = {}, link;
    o.index = index;
    o.id = str(get(clip, 'id', ''));
    o.name = str(get(clip, 'name', ''));
    o.start = toSeconds(doc, get(clip, 'startTime', 0));
    o.end = toSeconds(doc, get(clip, 'endTime', 0));
    o.duration = o.end - o.start;
    o.selected = !!get(clip, 'selected', false);
    link = get(clip, 'link', null);
    if (link) { o.source = { name: str(get(link, 'displayName', '')), path: str(get(link, 'path', '')), id: str(get(link, 'id', '')) }; }
    return o;
  }

  function trackInfo(doc, track, index, withClips) {
    var o = {}, clips, n, i, list = [];
    o.index = index;
    o.id = get(track, 'id', '');
    o.name = str(get(track, 'name', ''));
    o.kind = trackKind(track);
    o.mute = !!get(track, 'mute', false);
    o.solo = !!get(track, 'solo', false);
    o.armed = !!get(track, 'armed', false);
    o.selected = !!get(track, 'selected', false);
    clips = get(track, 'audioClips', null);
    n = 0;
    if (clips) { n = num(get(clips, 'length', 0)); }
    o.clipCount = n;
    if (withClips && clips) {
      for (i = 0; i < n; i++) { if (clips[i]) { list.push(clipInfo(doc, clips[i], i)); } }
      o.clips = list;
    }
    return o;
  }

  function trackList(doc, withClips) {
    var tracks = get(doc, 'audioTracks', null), out = [], n, i;
    if (!tracks) { return out; }
    n = num(get(tracks, 'length', 0));
    for (i = 0; i < n; i++) { if (tracks[i]) { out.push(trackInfo(doc, tracks[i], i, withClips)); } }
    return out;
  }

  function docInfo(doc, detail) {
    var o = {}, tracks, extra, ms;
    o.id = str(get(doc, 'id', ''));
    o.name = str(get(doc, 'displayName', ''));
    o.type = docType(doc);
    o.path = str(get(doc, 'path', ''));
    o.active = sameDoc(doc, activeDoc());
    o.sampleRate = rate(doc);
    o.duration = toSeconds(doc, get(doc, 'duration', 0));
    o.durationSamples = num(get(doc, 'duration', 0));
    o.playhead = toSeconds(doc, get(doc, 'playheadPosition', 0));
    if (has(doc, 'isBusy')) { o.busy = !!doc.isBusy; }
    if (o.busy && has(doc, 'busyProgress')) { o.busyProgress = num(doc.busyProgress); }
    if (has(doc, 'audioFormat')) { o.format = formatInfo(doc); }
    ms = get(doc, 'markers', null);
    if (ms) { o.markerCount = num(get(ms, 'length', 0)); }
    tracks = get(doc, 'audioTracks', null);
    if (tracks) { o.trackCount = num(get(tracks, 'length', 0)); }
    if (detail) {
      extra = extraProps(doc, DOC_BASE_PROPS);
      if (extra) { o.other = extra; }
    }
    return o;
  }

  function transportInfo() {
    var t = get(app, 'transport', null), o = {};
    if (!t) { return null; }
    o.playing = !!get(t, 'isPlaying', false);
    o.recording = !!get(t, 'isRecording', false);
    o.paused = !!get(t, 'isPaused', false);
    o.loop = !!get(t, 'loop', false);
    o.canPlay = !!get(t, 'isPlayEnabled', false);
    o.canRecord = !!get(t, 'isRecordEnabled', false);
    return o;
  }

  api.appInfo = function () {
    var o = {}, d = activeDoc();
    o.name = str(get(app, 'name', 'Adobe Audition'));
    o.version = str(get(app, 'version', ''));
    o.build = str(get(app, 'buildNumber', ''));
    o.platform = str(get(app, 'platform', ''));
    o.os = str(get($, 'os', ''));
    o.locale = str(get($, 'locale', ''));
    o.library = VERSION;
    o.documentCount = allDocs().length;
    o.activeDocument = null;
    if (d) { o.activeDocument = docInfo(d, false); }
    o.transport = transportInfo();
    return o;
  };

  api.listDocuments = function () {
    var list = allDocs(), out = [], i, info;
    for (i = 0; i < list.length; i++) {
      info = docInfo(list[i], false);
      info.index = i;
      out.push(info);
    }
    return { count: out.length, documents: out };
  };

  api.getDocument = function (a) {
    var doc = findDoc(a.document), o = docInfo(doc, true), md;
    if (a.markers !== false) { o.markers = markerList(doc); }
    if (o.type === 'multitrack') { o.tracks = trackList(doc, a.clips !== false); }
    if (a.metadata) {
      md = get(doc, 'metadata', null);
      if (md) { o.xmp = str(get(md, 'xmp', '')); }
    }
    return o;
  };

  function openOne(path) {
    var f = new File(path), before = allDocs().length, doc = null, param, list, i, target;
    if (!f.exists) { fail('File not found: ' + path); }
    target = lower(f.fsName);
    list = allDocs();
    for (i = 0; i < list.length; i++) {
      if (lower(get(list[i], 'path', '')) === target) { return { doc: list[i], alreadyOpen: true }; }
    }
    try {
      param = new DocumentOpenParameter(f.fsName);
      doc = app.openDocument(param);
    } catch (e) {
      try { doc = app.openDocument(f.fsName); }
      catch (e2) { fail('Audition could not open "' + path + '": ' + str(e)); }
    }
    if (!doc) {
      list = allDocs();
      for (i = 0; i < list.length; i++) { if (lower(get(list[i], 'path', '')) === target) { doc = list[i]; } }
      if (!doc && (list.length > before)) { doc = list[list.length - 1]; }
    }
    if (!doc) { fail('Audition did not open "' + path + '" (unsupported format, or a dialog is waiting in Audition).'); }
    return { doc: doc, alreadyOpen: false };
  }

  api.openFiles = function (a) {
    var paths = a.paths || [], out = [], i, r, info;
    if (!isArr(paths)) { paths = [paths]; }
    for (i = 0; i < paths.length; i++) {
      try {
        r = openOne(str(paths[i]));
        info = docInfo(r.doc, false);
        if (r.alreadyOpen) { info.alreadyOpen = true; }
        out.push(info);
      } catch (e) {
        out.push({ path: str(paths[i]), error: str(get(e, 'message', e)) });
      }
    }
    return { opened: out };
  };

  function ensureFolderFor(path) {
    var f = new File(path), parent = f.parent;
    if (parent && !parent.exists) { parent.create(); }
    return f;
  }

  api.saveDocument = function (a) {
    var doc = findDoc(a.document), result, f, r;
    if (a.path) {
      if (!has(doc, 'saveAs')) {
        fail('A ' + docType(doc) + ' document cannot be saved to a path from a script.',
          'For a multitrack session use audition_mixdown, or audition_invoke_command with FILE_SAVEAS (opens Audition\'s dialog).');
      }
      f = ensureFolderFor(str(a.path));
      result = doc.saveAs(f.fsName, !!a.exportCopy);
      return { saved: result !== false, path: f.fsName, exported: !!a.exportCopy, exists: (new File(f.fsName)).exists, document: docInfo(doc, false) };
    }
    useDoc(a.document, true);
    r = invokeOne('FILE_SAVE', false);
    return { saved: r.invoked, command: r, document: docInfo(doc, false) };
  };

  api.closeDocuments = function (a) {
    var list = [], out = [], i, doc, name, r;
    if (a.all) { list = allDocs(); }
    else if (isArr(a.documents)) { for (i = 0; i < a.documents.length; i++) { list.push(findDoc(a.documents[i])); } }
    else { list.push(findDoc(a.document)); }
    for (i = 0; i < list.length; i++) {
      doc = list[i];
      name = str(get(doc, 'displayName', ''));
      try { r = doc.closeDocument(); out.push({ name: name, closed: r !== false }); }
      catch (e) { out.push({ name: name, closed: false, error: str(get(e, 'message', e)) }); }
    }
    return { closed: out, remaining: allDocs().length };
  };

  api.activateDocument = function (a) {
    var doc = useDoc(a.document, true);
    return docInfo(doc, false);
  };

  // -------------------------------------------------------------- commands
  function commandTable() {
    var list, props, i, nm, id, help, byName, byId;
    if (M._cmds) { return M._cmds; }
    list = []; byName = {}; byId = {};
    props = Application.reflect.properties;
    for (i = 0; i < props.length; i++) {
      nm = str(get(props[i], 'name', ''));
      if (nm.indexOf('COMMAND_') !== 0) { continue; }
      try { id = str(Application[nm]); } catch (e) { continue; }
      help = str(get(props[i], 'help', '')) || str(get(props[i], 'description', ''));
      nm = nm.substring(8);
      list.push({ name: nm, id: id, help: help });
      byName[nm] = id;
      byId[id] = nm;
    }
    M._cmds = { list: list, byName: byName, byId: byId };
    return M._cmds;
  }

  function squash(s) { return lower(s).replace(/[^a-z0-9]/g, ''); }

  function wordsOf(s) { return trim(lower(s).replace(/[^a-z0-9.]+/g, ' ')).split(' '); }

  function resolveCommand(spec) {
    var t = commandTable(), s = trim(spec), key, i, sq, hits = [], words, ok, j, hay, sugg = [];
    if (s === '') { fail('Empty command name.'); }
    if (own(t.byId, s)) { return { name: t.byId[s], id: s }; }
    key = s.replace(/^Application\./, '').replace(/^COMMAND_/i, '').toUpperCase().replace(/[^A-Z0-9]+/g, '_');
    if (own(t.byName, key)) { return { name: key, id: t.byName[key] }; }
    sq = squash(s.replace(/^Application\./, '').replace(/^COMMAND_/i, ''));
    for (i = 0; i < t.list.length; i++) {
      if ((squash(t.list[i].name) === sq) || (squash(t.list[i].id) === sq)) { hits.push(t.list[i]); }
    }
    if (hits.length === 1) { return { name: hits[0].name, id: hits[0].id }; }
    words = wordsOf(s);
    for (i = 0; (i < t.list.length) && (sugg.length < 8); i++) {
      hay = lower(t.list[i].name + ' ' + t.list[i].id + ' ' + t.list[i].help);
      ok = true;
      for (j = 0; j < words.length; j++) { if ((words[j] !== '') && (hay.indexOf(words[j]) < 0)) { ok = false; } }
      if (ok) { sugg.push(t.list[i].name); }
    }
    fail('Unknown Audition command "' + s + '".', sugg.length ? ('Did you mean: ' + sugg.join(', ') + '?') : 'Use audition_list_commands to search the command list.');
    return null;
  }

  function invokeOne(spec, force) {
    var c = resolveCommand(spec), enabled = true, r;
    try { enabled = !!app.isCommandEnabled(c.id); } catch (e) { enabled = true; }
    if (!enabled && !force) { return { command: c.name, id: c.id, enabled: false, invoked: false }; }
    r = app.invokeCommand(c.id);
    return { command: c.name, id: c.id, enabled: enabled, invoked: r !== false };
  }

  api.listCommands = function (a) {
    var t = commandTable(), out = [], words = [], i, j, c, hay, ok, limit = num(a.limit) || 60, total = 0, item;
    if (a.filter) { words = wordsOf(a.filter); }
    for (i = 0; i < t.list.length; i++) {
      c = t.list[i];
      hay = lower(c.name + ' ' + c.id + ' ' + c.help);
      ok = true;
      for (j = 0; j < words.length; j++) { if ((words[j] !== '') && (hay.indexOf(words[j]) < 0)) { ok = false; } }
      if (!ok) { continue; }
      if (a.onlyEnabled) {
        try { if (!app.isCommandEnabled(c.id)) { continue; } } catch (e) { continue; }
      }
      total++;
      if (out.length < limit) {
        item = { name: c.name, id: c.id };
        if (c.help && !a.namesOnly) { item.help = c.help; }
        out.push(item);
      }
    }
    return { total: t.list.length, matched: total, shown: out.length, commands: out };
  };

  api.commandCategories = function () {
    var t = commandTable(), counts = {}, order = [], i, cat, out = [];
    for (i = 0; i < t.list.length; i++) {
      cat = t.list[i].name.split('_')[0];
      if (!own(counts, cat)) { counts[cat] = 0; order.push(cat); }
      counts[cat]++;
    }
    for (i = 0; i < order.length; i++) { out.push({ category: order[i], count: counts[order[i]] }); }
    return { total: t.list.length, categories: out };
  };

  api.invokeCommands = function (a) {
    var cmds = a.commands, out = [], i, r, stopped = false;
    if (!isArr(cmds)) { cmds = [cmds]; }
    for (i = 0; i < cmds.length; i++) { resolveCommand(str(cmds[i])); }
    if ((a.document !== undefined) && (a.document !== null)) { useDoc(a.document, true); }
    for (i = 0; i < cmds.length; i++) {
      r = invokeOne(str(cmds[i]), !!a.force);
      out.push(r);
      if (!r.invoked && !a.keepGoing) { stopped = (i < cmds.length - 1); break; }
    }
    return { results: out, stoppedEarly: stopped };
  };

  // -------------------------------------------------- transport / selection
  api.transport = function (a) {
    var t = get(app, 'transport', null), action = lower(a.action || 'status'), doc, result = null, d;
    if (!t) { fail('This Audition build does not expose app.transport.'); }
    if ((a.position !== undefined) && (a.position !== null)) {
      doc = useDoc(a.document, true);
      doc.playheadPosition = Math.max(0, Math.min(toSamples(doc, a.position), num(get(doc, 'duration', 0))));
    } else if ((a.document !== undefined) && (a.document !== null)) {
      useDoc(a.document, true);
    }
    if (action === 'play') { result = t.play(); }
    else if (action === 'stop') { result = t.stop(); }
    else if (action === 'pause') { result = t.pause(); }
    else if (action === 'record') { result = t.record(); }
    else if (action === 'toggle') { if (get(t, 'isPlaying', false)) { result = t.stop(); } else { result = t.play(); } }
    else if (action === 'loop_on') { t.loop = true; }
    else if (action === 'loop_off') { t.loop = false; }
    else if ((action !== 'status') && (action !== 'seek')) { fail('Unknown transport action "' + action + '".', 'Use play, stop, pause, record, toggle, seek, loop_on, loop_off or status.'); }
    d = activeDoc();
    return {
      action: action,
      accepted: result !== false,
      transport: transportInfo(),
      playhead: d ? toSeconds(d, get(d, 'playheadPosition', 0)) : null,
      document: d ? str(get(d, 'displayName', '')) : null
    };
  };

  // Audition has no scripted "select from A to B". It does have "move the selection in / out point
  // to the playhead", which works whichever panel has the focus.
  function selectRange(doc, s, e, steps) {
    var r;
    try { invokeOne('EDIT_CLEARTIMESELECTION', false); } catch (ignore) { r = null; }
    doc.playheadPosition = s;
    r = invokeOne('EDIT_SETINPOINTTOCTI', false);
    steps.push(r);
    doc.playheadPosition = e;
    r = invokeOne('EDIT_SETOUTPOINTTOCTI', false);
    steps.push(r);
    doc.playheadPosition = s;
    return steps[steps.length - 1].invoked && steps[steps.length - 2].invoked;
  }

  api.setSelection = function (a) {
    var doc = useDoc(a.document, true), mode = lower(a.mode || 'range'), steps = [], total, s = 0, e = 0, r, ok = true;
    total = num(get(doc, 'duration', 0));
    if (mode === 'none') {
      r = invokeOne('EDIT_CLEARTIMESELECTION', false);
      if (!r.invoked) { r = invokeOne('EDIT_DESELECTALL', false); }
      steps.push(r);
      ok = r.invoked;
    } else if (mode === 'all') {
      e = total;
      ok = selectRange(doc, 0, total, steps);
      if (!ok) {
        r = invokeOne('EDIT_SELECTALLTIME', false);
        if (!r.invoked) { r = invokeOne('EDIT_SELECTALL', false); }
        steps.push(r);
        ok = r.invoked;
      }
    } else if (mode === 'range') {
      if ((a.start === undefined) || (a.end === undefined)) { fail('Give start and end in seconds, or mode "all" / "none".'); }
      s = Math.max(0, Math.min(toSamples(doc, a.start), total));
      e = Math.max(0, Math.min(toSamples(doc, a.end), total));
      if (e < s) { r = s; s = e; e = r; }
      ok = selectRange(doc, s, e, steps);
    } else {
      fail('Unknown mode "' + mode + '".', 'Use range, all or none.');
    }
    return {
      mode: mode,
      selected: ok,
      start: (mode === 'none') ? null : toSeconds(doc, s),
      end: (mode === 'none') ? null : toSeconds(doc, e),
      commands: steps,
      document: docInfo(doc, true)
    };
  };

  // ---------------------------------------------------------------- markers
  api.addMarkers = function (a) {
    var doc = findDoc(a.document), list = a.markers || [], i, m, type, r, added = 0, out = [];
    if (!has(doc, 'addMarker')) { fail('This document type has no addMarker().'); }
    for (i = 0; i < list.length; i++) {
      m = list[i];
      type = lower(m.type || 'cue');
      r = doc.addMarker(toSamples(doc, m.start || 0), toSamples(doc, m.duration || 0), str(m.name || ('Marker ' + (i + 1))), type, str(m.description || ''));
      if (r !== false) { added++; }
      out.push(r !== false);
    }
    return { added: added, requested: list.length, results: out, markers: markerList(doc) };
  };

  api.listMarkers = function (a) {
    var doc = findDoc(a.document);
    return { document: str(get(doc, 'displayName', '')), markers: markerList(doc) };
  };

  // -------------------------------------------------------------- multitrack
  function sessionDoc(ref) {
    var doc = findDoc(ref);
    if (!has(doc, 'audioTracks')) {
      fail('"' + str(get(doc, 'displayName', '')) + '" is not a multitrack session.', 'Tracks and clips exist only in multitrack sessions (.sesx).');
    }
    return doc;
  }

  function findTrack(doc, ref) {
    var tracks = doc.audioTracks, n = num(get(tracks, 'length', 0)), i, t, lc, hits = [];
    if (typeof ref === 'number') {
      if ((ref < 0) || (ref >= n)) { fail('There is no track at index ' + ref + ' (' + n + ' tracks).'); }
      return tracks[ref];
    }
    lc = lower(ref);
    if (lc === 'master') {
      t = get(tracks, 'masterTrack', null);
      if (t) { return t; }
    }
    for (i = 0; i < n; i++) { if (str(get(tracks[i], 'id', '')) === str(ref)) { return tracks[i]; } }
    for (i = 0; i < n; i++) { if (lower(get(tracks[i], 'name', '')) === lc) { hits.push(tracks[i]); } }
    if (hits.length === 1) { return hits[0]; }
    if ((hits.length === 0) && (/^[0-9]+$/).test(str(ref)) && (Number(ref) < n)) { return tracks[Number(ref)]; }
    if (hits.length > 1) { fail('More than one track is named "' + str(ref) + '".', 'Use the track index instead.'); }
    fail('No track matches "' + str(ref) + '".', 'Use audition_get_document to list tracks.');
    return null;
  }

  function trackIndex(doc, track) {
    var tracks = doc.audioTracks, n = num(get(tracks, 'length', 0)), i;
    for (i = 0; i < n; i++) { if (str(get(tracks[i], 'id', 'x')) === str(get(track, 'id', 'y'))) { return i; } }
    return -1;
  }

  function layoutFor(name) {
    var key = lower(name || 'stereo'), c;
    if (key === 'mono') { c = AudioChannelLayout.CHANNELLAYOUT_MONO; }
    else if ((key === '5.1') || (key === '51') || (key === 'surround')) { c = AudioChannelLayout.CHANNELLAYOUT_51; }
    else if (key === 'stereo') { c = AudioChannelLayout.CHANNELLAYOUT_STEREO; }
    else {
      c = get(AudioChannelLayout, 'CHANNELLAYOUT_' + str(name).toUpperCase().replace(/[^A-Z0-9]+/g, '_'), undefined);
      if (c === undefined) { fail('Unknown channel layout "' + str(name) + '".', 'Use mono, stereo, 5.1 or the name of an AudioChannelLayout.CHANNELLAYOUT_* constant.'); }
    }
    return AudioChannelLayout.createCommonAudioChannelLayout(c);
  }

  function addTrack(doc, spec) {
    var kind = lower(spec.kind || 'audio'), typeConst, track;
    if (kind === 'bus') { typeConst = AudioTrack.AUDIOTRACKTYPE_BUS; }
    else { typeConst = AudioTrack.AUDIOTRACKTYPE_CLIP; }
    track = doc.audioTracks.add(layoutFor(spec.layout), typeConst);
    if (!track) { fail('Audition did not create the track.'); }
    if (spec.name) { track.name = str(spec.name); }
    return track;
  }

  function applyTrackProps(track, spec) {
    if (spec.name !== undefined) { track.name = str(spec.name); }
    if (spec.mute !== undefined) { track.mute = !!spec.mute; }
    if (spec.solo !== undefined) { track.solo = !!spec.solo; }
    if (spec.armed !== undefined) { track.armed = !!spec.armed; }
    if (spec.selected !== undefined) { track.selected = !!spec.selected; }
  }

  api.editTracks = function (a) {
    var doc = sessionDoc(a.document), ops = a.operations || [], out = [], i, op, action, track, r;
    for (i = 0; i < ops.length; i++) {
      op = ops[i];
      action = lower(op.action || 'set');
      try {
        if (action === 'add') {
          track = addTrack(doc, op);
          applyTrackProps(track, { mute: op.mute, solo: op.solo, armed: op.armed, selected: op.selected });
          out.push({ action: action, ok: true, track: trackInfo(doc, track, trackIndex(doc, track), false) });
        } else if (action === 'remove') {
          track = findTrack(doc, op.track);
          r = doc.audioTracks.remove(track);
          out.push({ action: action, ok: r !== false });
        } else if (action === 'set') {
          track = findTrack(doc, op.track);
          applyTrackProps(track, op);
          out.push({ action: action, ok: true, track: trackInfo(doc, track, trackIndex(doc, track), false) });
        } else {
          out.push({ action: action, ok: false, error: 'Unknown action. Use add, remove or set.' });
        }
      } catch (e) {
        out.push({ action: action, ok: false, error: str(get(e, 'message', e)), hint: str(get(e, 'hint', '')) });
        if (!a.keepGoing) { break; }
      }
    }
    return { results: out, tracks: trackList(doc, false) };
  };

  function findClip(doc, track, ref) {
    var clips = track.audioClips, n = num(get(clips, 'length', 0)), i, lc, hits = [];
    if (typeof ref === 'number') {
      if ((ref < 0) || (ref >= n)) { fail('There is no clip at index ' + ref + ' on that track (' + n + ' clips).'); }
      return clips[ref];
    }
    for (i = 0; i < n; i++) { if (str(get(clips[i], 'id', '')) === str(ref)) { return clips[i]; } }
    lc = lower(ref);
    for (i = 0; i < n; i++) { if (lower(get(clips[i], 'name', '')) === lc) { hits.push(clips[i]); } }
    if (hits.length === 1) { return hits[0]; }
    if ((hits.length === 0) && (/^[0-9]+$/).test(str(ref)) && (Number(ref) < n)) { return clips[Number(ref)]; }
    if (hits.length > 1) { fail('More than one clip on that track is named "' + str(ref) + '".', 'Use the clip index or id.'); }
    fail('No clip matches "' + str(ref) + '" on that track.');
    return null;
  }

  function addClipTo(track, source, routing) {
    var clip;
    if (routing) { return track.audioClips.add(source, routing); }
    try { clip = track.audioClips.add(source); }
    catch (e) { clip = track.audioClips.add(source, undefined); }
    return clip;
  }

  api.editClips = function (a) {
    var doc = sessionDoc(a.document), ops = a.operations || [], out = [], i, op, action, track, clip, src, r, opened, sel, target;
    for (i = 0; i < ops.length; i++) {
      op = ops[i];
      action = lower(op.action || 'add');
      try {
        if (action === 'add') {
          if (op.file) { opened = openOne(str(op.file)); src = opened.doc; }
          else if ((op.source !== undefined) && (op.source !== null)) { src = findDoc(op.source); }
          else { fail('An "add" operation needs "file" (a path) or "source" (an open document).'); }
          if (op.track === 'new') { track = addTrack(doc, { kind: 'audio', layout: op.layout, name: op.trackName }); }
          else { track = findTrack(doc, (op.track === undefined) ? 0 : op.track); }
          clip = addClipTo(track, src, op.routing);
          if (!clip) { fail('Audition did not create the clip.'); }
          if ((op.start !== undefined) && (op.start !== null)) { clip.startTime = toSamples(doc, op.start); }
          out.push({ action: action, ok: true, track: trackIndex(doc, track), clip: clipInfo(doc, clip, -1) });
        } else {
          track = findTrack(doc, op.track);
          clip = findClip(doc, track, op.clip);
          if (action === 'move') {
            if ((op.toTrack !== undefined) && (op.toTrack !== null)) {
              target = findTrack(doc, op.toTrack);
              r = addClipTo(target, clip, null);
              if (r) { clip = r; track = target; }
            }
            if ((op.start !== undefined) && (op.start !== null)) { clip.startTime = toSamples(doc, op.start); }
            out.push({ action: action, ok: true, track: trackIndex(doc, track), clip: clipInfo(doc, clip, -1) });
          } else if (action === 'remove') {
            r = track.audioClips.remove(clip);
            out.push({ action: action, ok: r !== false });
          } else if ((action === 'select') || (action === 'deselect')) {
            sel = get(doc, 'audioClipSelection', null);
            if (!sel) { fail('This session does not expose audioClipSelection.'); }
            if (action === 'select') {
              if (op.exclusive) { sel.clear(); }
              sel.add(clip);
            } else { sel.remove(clip); }
            out.push({ action: action, ok: true, clip: clipInfo(doc, clip, -1) });
          } else {
            out.push({ action: action, ok: false, error: 'Unknown action. Use add, move, remove, select or deselect.' });
          }
        }
      } catch (e) {
        out.push({ action: action, ok: false, error: str(get(e, 'message', e)), hint: str(get(e, 'hint', '')) });
        if (!a.keepGoing) { break; }
      }
    }
    // Opening a source file brings it to the front; put the session back.
    if (!sameDoc(doc, activeDoc())) { try { doc.activate(); } catch (ignore) { out.length = out.length; } }
    return { results: out, tracks: trackList(doc, true) };
  };

  // ----------------------------------------------------- favorites / effects
  api.applyFavorites = function (a) {
    var doc = useDoc(a.document, true), names = a.favorites, out = [], i, r;
    if (!isArr(names)) { names = [names]; }
    if (!has(doc, 'applyFavorite')) { fail('Favorites can only be applied to a waveform document.', 'In a multitrack session, open the clip\'s source file first.'); }
    for (i = 0; i < names.length; i++) {
      try { r = doc.applyFavorite(str(names[i])); out.push({ favorite: str(names[i]), applied: r !== false }); }
      catch (e) { out.push({ favorite: str(names[i]), applied: false, error: str(get(e, 'message', e)) }); }
      if (!out[out.length - 1].applied && !a.keepGoing) { break; }
    }
    return { results: out, document: docInfo(doc, false) };
  };

  function findRack(target) {
    var names = ['effectRack', 'effectsRack', 'effects', 'rack'], i, v, props, nm;
    for (i = 0; i < names.length; i++) {
      v = get(target, names[i], null);
      if (v && (className(v) === 'EffectRack')) { return v; }
    }
    try { props = target.reflect.properties; } catch (e) { props = null; }
    if (props) {
      for (i = 0; i < props.length; i++) {
        if (str(get(props[i], 'dataType', '')) === 'EffectRack') {
          nm = str(get(props[i], 'name', ''));
          v = get(target, nm, null);
          if (v) { return v; }
        }
      }
    }
    return null;
  }

  function rackTarget(a) {
    var doc = findDoc(a.document), track, clip;
    if ((a.track === undefined) || (a.track === null)) { return { doc: doc, target: doc, label: 'document' }; }
    if (!has(doc, 'audioTracks')) { fail('"track" only makes sense for a multitrack session.'); }
    track = findTrack(doc, a.track);
    if ((a.clip === undefined) || (a.clip === null)) { return { doc: doc, target: track, label: 'track' }; }
    clip = findClip(doc, track, a.clip);
    return { doc: doc, target: clip, label: 'clip' };
  }

  function effectInfo(fx, withParams) {
    var o = {}, infos, i, p, list = [], presets, names = [], item;
    o.name = str(get(fx, 'name', ''));
    o.componentID = str(get(fx, 'componentID', ''));
    if (withParams) {
      infos = get(fx, 'parameterInfos', null);
      if (infos) {
        for (i = 0; i < num(get(infos, 'length', 0)); i++) {
          p = infos[i];
          item = { name: str(get(p, 'name', '')), label: str(get(p, 'label', '')) };
          if (get(p, 'unit', undefined) !== undefined) { item.unit = str(p.unit); }
          if (get(p, 'minimum', undefined) !== undefined) { item.min = num(p.minimum); }
          if (get(p, 'maximum', undefined) !== undefined) { item.max = num(p.maximum); }
          try { item.value = fx.getParameter(item.name); } catch (e) { item.value = null; }
          list.push(item);
        }
      }
      o.parameters = list;
      presets = get(fx, 'presets', null);
      if (presets) {
        for (i = 0; i < num(get(presets, 'length', 0)); i++) { names.push(str(get(presets[i], 'name', ''))); }
        o.presets = names;
      }
    }
    return o;
  }

  function rackInfo(rack) {
    var slots = get(rack, 'slots', null), out = [], n, i, slot, fx, free = 0;
    if (!slots) { return { slotCount: 0, freeSlots: 0, effects: out }; }
    n = num(get(slots, 'length', 0));
    for (i = 0; i < n; i++) {
      slot = slots[i];
      if (!slot) { continue; }
      fx = get(slot, 'effect', null);
      if (!fx) { free++; continue; }
      out.push({ slot: i, power: !!get(slot, 'power', false), effect: effectInfo(fx, true) });
    }
    return { slotCount: n, freeSlots: free, effects: out };
  }

  function slotAt(rack, index, wantEmpty) {
    var slots = rack.slots, n = num(get(slots, 'length', 0)), i;
    if ((index === undefined) || (index === null)) {
      if (!wantEmpty) { fail('Give the "slot" number (see the list operation).'); }
      for (i = 0; i < n; i++) { if (!get(slots[i], 'effect', null)) { return { slot: slots[i], index: i }; } }
      fail('The effects rack has no free slot.');
    }
    if ((index < 0) || (index >= n)) { fail('Slot ' + index + ' does not exist (the rack has ' + n + ' slots).'); }
    return { slot: slots[index], index: index };
  }

  function applyParams(effect, params) {
    var done = [], k;
    for (k in params) {
      if (!own(params, k)) { continue; }
      effect.setParameter(k, num(params[k]));
      done.push(k);
    }
    return done;
  }

  function applyPreset(effect, name) {
    var presets = get(effect, 'presets', null), found = null, j;
    if (presets) {
      for (j = 0; j < num(get(presets, 'length', 0)); j++) {
        if (lower(get(presets[j], 'name', '')) === lower(name)) { found = presets[j]; }
      }
    }
    if (!found) { fail('The effect has no preset named "' + str(name) + '".'); }
    effect.setPreset(found);
  }

  api.effects = function (a) {
    var where = rackTarget(a), rack = findRack(where.target), ops = a.operations || [{ action: 'list' }], out = [], i, op, action, s, fx, changed;
    if (!rack) {
      fail('This Audition build does not expose an effects rack for a ' + where.label + ' to scripts.',
        'Alternatives: audition_apply_favorites (waveform), audition_invoke_command with EFFECTS_* commands (these open the effect dialog), or audition_api_reference to look for an EffectRack property.');
    }
    for (i = 0; i < ops.length; i++) {
      op = ops[i];
      action = lower(op.action || 'list');
      try {
        if (action === 'list') {
          out.push({ action: action, ok: true });
        } else if (action === 'insert') {
          s = slotAt(rack, op.slot, true);
          if (s.slot.insertEffect(str(op.effect)) === false) { fail('Audition could not insert the effect "' + str(op.effect) + '".', 'Use the exact effect name as shown in Audition\'s Effects menu, or its component ID.'); }
          fx = get(s.slot, 'effect', null);
          changed = [];
          if (fx && op.preset) { applyPreset(fx, op.preset); }
          if (fx && op.parameters) { changed = applyParams(fx, op.parameters); }
          out.push({ action: action, ok: true, slot: s.index, set: changed, effect: fx ? effectInfo(fx, true) : null });
        } else if (action === 'remove') {
          s = slotAt(rack, op.slot, false);
          out.push({ action: action, ok: s.slot.removeEffect() !== false, slot: s.index });
        } else if (action === 'set') {
          s = slotAt(rack, op.slot, false);
          fx = get(s.slot, 'effect', null);
          if (!fx) { fail('Slot ' + s.index + ' is empty.'); }
          if (op.preset) { applyPreset(fx, op.preset); }
          changed = op.parameters ? applyParams(fx, op.parameters) : [];
          if (op.power !== undefined) { s.slot.power = !!op.power; }
          out.push({ action: action, ok: true, slot: s.index, set: changed, effect: effectInfo(fx, true) });
        } else if (action === 'power') {
          s = slotAt(rack, op.slot, false);
          s.slot.power = !!op.on;
          out.push({ action: action, ok: true, slot: s.index, power: !!get(s.slot, 'power', false) });
        } else {
          out.push({ action: action, ok: false, error: 'Unknown action. Use list, insert, set, power or remove.' });
        }
      } catch (e) {
        out.push({ action: action, ok: false, error: str(get(e, 'message', e)), hint: str(get(e, 'hint', '')) });
        if (!a.keepGoing) { break; }
      }
    }
    return { target: where.label, results: out, rack: rackInfo(rack) };
  };

  // -------------------------------------------------- API discovery (live)
  function reflInfo(r, isMethod) {
    var o = {}, args, i, list = [], a, help, lastHelp = '';
    o.name = str(get(r, 'name', ''));
    if (isMethod) {
      args = get(r, 'arguments', null);
      if (args) {
        for (i = 0; i < num(get(args, 'length', 0)); i++) {
          a = args[i];
          list.push(str(get(a, 'name', 'arg' + (i + 1))) + (get(a, 'dataType', '') ? (': ' + str(a.dataType)) : ''));
        }
      }
      o.args = list;
      if (get(r, 'dataType', '')) { o.returns = str(r.dataType); }
      if (args && (num(get(args, 'length', 0)) > 0)) { lastHelp = str(get(args[num(args.length) - 1], 'help', '')); }
    } else {
      if (get(r, 'dataType', '')) { o.type = str(r.dataType); }
      if (str(get(r, 'type', '')) === 'readonly') { o.readOnly = true; }
    }
    help = str(get(r, 'help', '')) || str(get(r, 'description', '')) || lastHelp;
    if (help) { o.help = help; }
    return o;
  }

  function skipMember(nm) {
    return (nm === '') || (nm === '__proto__') || (nm === 'reflect') || (nm === '__class__') || (nm === '__count__') || (nm === '__') ||
      (nm === 'prototype') || (nm === 'constructor');
  }

  function memberList(list, isMethod, compactOver) {
    var out = [], names = [], i, nm, n;
    if (!list) { return out; }
    n = num(get(list, 'length', 0));
    for (i = 0; i < n; i++) {
      nm = str(get(list[i], 'name', ''));
      if (skipMember(nm)) { continue; }
      if (!isMethod && (nm.indexOf('COMMAND_') === 0)) { continue; }
      out.push(reflInfo(list[i], isMethod));
      names.push(nm);
    }
    // Long runs of constants (channel labels and the like) are returned as names only.
    if (compactOver && (out.length > compactOver)) { return { count: out.length, names: names }; }
    return out;
  }

  function dictionaryClasses() {
    var out = [], seen = {}, groups, g, classes, c, nm, d = get($, 'dictionary', null);
    if (!d) { return null; }
    try { groups = d.getGroups(); } catch (e) { groups = ['']; }
    if (!groups || !groups.length) { groups = ['']; }
    for (g = 0; g < groups.length; g++) {
      try { classes = d.getClasses(str(groups[g])); } catch (e2) { classes = null; }
      if (!classes) { continue; }
      for (c = 0; c < classes.length; c++) {
        nm = str(classes[c]).split('\t')[0];
        if ((nm === '') || own(seen, nm)) { continue; }
        seen[nm] = true;
        out.push(nm);
      }
    }
    out.sort();
    return out;
  }

  var FALLBACK_CLASSES = ['Application', 'Document', 'WaveDocument', 'MultitrackDocument', 'Transport', 'AudioTrack', 'AudioTrackCollection',
    'MixedAudioTrackCollection', 'AudioClip', 'AudioClipCollection', 'AudioClipSelectionCollection', 'AudioFormat', 'AudioChannelLayout',
    'Effect', 'EffectPreset', 'EffectRack', 'EffectRackSlot', 'EffectRackSlotCollection', 'DocumentOpenParameter', 'Metadata', 'Preferences',
    'MD5', 'AMEServer', 'AMEFormat', 'AMEPreset', 'DynamicLink', 'DocumentEvent', 'TransportEvent', 'CommandEvent', 'AudioClipEvent',
    'AudioTrackEvent', 'File', 'Folder'];

  function classNames() {
    var names = dictionaryClasses(), out = [], i;
    if (names && names.length) { return names; }
    for (i = 0; i < FALLBACK_CLASSES.length; i++) { if (get(G, FALLBACK_CLASSES[i], undefined) !== undefined) { out.push(FALLBACK_CLASSES[i]); } }
    return out;
  }

  function classDef(name) {
    var d = get($, 'dictionary', null), c = null, o = {}, ctor, help, commands = 0, sp, i;
    if (d) { try { c = d.getClass(name); } catch (e) { c = null; } }
    o.name = name;
    if (c) {
      help = str(get(c, 'help', '')) || str(get(c, 'description', ''));
      if (help) { o.help = help; }
      sp = get(c, 'staticProperties', null);
      if (sp) { for (i = 0; i < num(get(sp, 'length', 0)); i++) { if (str(get(sp[i], 'name', '')).indexOf('COMMAND_') === 0) { commands++; } } }
      o.properties = memberList(get(c, 'properties', null), false, 0);
      o.methods = memberList(get(c, 'methods', null), true, 0);
      o.staticProperties = memberList(sp, false, 24);
      o.staticMethods = memberList(get(c, 'staticMethods', null), true, 0);
    } else {
      ctor = get(G, name, undefined);
      if (ctor === undefined) { fail('There is no scripting class named "' + name + '".', 'Call audition_api_reference without arguments to list the classes.'); }
      o.note = 'Only the static members are visible for this class on this build; inspect an instance for the rest.';
      try { o.staticProperties = memberList(ctor.reflect.properties, false, 24); } catch (e2) { o.staticProperties = []; }
      try { o.staticMethods = memberList(ctor.reflect.methods, true, 0); } catch (e3) { o.staticMethods = []; }
    }
    if (commands) { o.commandConstants = commands + ' COMMAND_* constants (search them with audition_list_commands)'; }
    return o;
  }

  api.apiReference = function (a) {
    var names, out = [], i, def, term, j, hits, all, m, group, g, d, c, help;
    if (a.className) { return classDef(str(a.className)); }
    names = classNames();
    if (a.search) {
      term = lower(a.search);
      for (i = 0; i < names.length; i++) {
        def = null;
        try { def = classDef(names[i]); } catch (e) { def = null; }
        if (!def) { continue; }
        hits = [];
        all = ['properties', 'methods', 'staticProperties', 'staticMethods'];
        for (g = 0; g < all.length; g++) {
          group = def[all[g]];
          if (!isArr(group)) { continue; }
          for (j = 0; j < group.length; j++) {
            m = group[j];
            if ((lower(m.name).indexOf(term) >= 0) || (lower(m.help || '').indexOf(term) >= 0)) {
              m.member = all[g];
              hits.push(m);
            }
          }
        }
        if ((lower(names[i]).indexOf(term) >= 0) || hits.length) { out.push({ className: names[i], help: def.help || '', matches: hits }); }
      }
      return { search: a.search, results: out };
    }
    d = get($, 'dictionary', null);
    for (i = 0; i < names.length; i++) {
      help = '';
      if (d) {
        try { c = d.getClass(names[i]); help = str(get(c, 'help', '')) || str(get(c, 'description', '')); } catch (e4) { help = ''; }
      }
      out.push(help ? { name: names[i], help: help } : { name: names[i] });
    }
    return { source: d ? 'live script dictionary' : 'known class names present on this build', count: out.length, classes: out };
  };

  // Describes whatever a property path points at: its value, properties and methods.
  api.inspect = function (a) {
    var target, o = {}, props, methods, i, nm, list = [], mlist = [], item, v, t, r;
    try { target = evalGlobal('(' + str(a.path) + ')'); }
    catch (e) { fail('Could not evaluate "' + str(a.path) + '": ' + str(get(e, 'message', e))); }
    o.path = str(a.path);
    o.type = typeof target;
    if ((target === null) || (target === undefined)) { o.value = null; return o; }
    o.className = className(target);
    if ((o.type !== 'object') && (o.type !== 'function')) { o.value = target; return o; }
    r = get(target, 'reflect', null);
    props = r ? get(r, 'properties', null) : null;
    methods = r ? get(r, 'methods', null) : null;
    if (props) {
      for (i = 0; i < num(get(props, 'length', 0)); i++) {
        nm = str(get(props[i], 'name', ''));
        if (skipMember(nm) || (nm.indexOf('COMMAND_') === 0) || (nm === 'parent') || (nm === 'ancestor')) { continue; }
        item = reflInfo(props[i], false);
        try { v = target[nm]; } catch (e2) { v = undefined; item.unreadable = true; }
        t = typeof v;
        if ((t === 'string') || (t === 'number') || (t === 'boolean')) { item.value = v; }
        else if (v === null) { item.value = null; }
        else if (t === 'object') { item.value = className(v) ? ('[' + className(v) + ']') : '[object]'; }
        list.push(item);
        if (list.length >= 400) { break; }
      }
    }
    if (methods) {
      for (i = 0; i < num(get(methods, 'length', 0)); i++) {
        nm = str(get(methods[i], 'name', ''));
        if (skipMember(nm)) { continue; }
        mlist.push(reflInfo(methods[i], true));
      }
    }
    o.properties = list;
    o.methods = mlist;
    if (num(get(target, 'length', -1)) >= 0) { o.length = num(target.length); }
    return o;
  };

  function defHas(definition, member) {
    var groups = ['properties', 'methods', 'staticProperties', 'staticMethods'], g, k, grp;
    for (g = 0; g < groups.length; g++) {
      grp = definition[groups[g]];
      if (isArr(grp)) { for (k = 0; k < grp.length; k++) { if (grp[k].name === member) { return true; } } }
      else if (grp && isArr(grp.names)) { if (contains(grp.names, member)) { return true; } }
    }
    return false;
  }

  // Which parts of the scripting interface this Audition build really has.
  api.capabilities = function () {
    var o = {}, names = classNames(), i, checks, c, d = get($, 'dictionary', null), def, j, list;
    o.app = api.appInfo();
    o.scriptDictionary = !!d;
    o.classCount = names.length;
    o.commandCount = 0;
    try { o.commandCount = commandTable().list.length; } catch (e) { o.commandError = str(get(e, 'message', e)); }
    checks = [
      ['open files', 'Application', 'openDocument'], ['run menu commands', 'Application', 'invokeCommand'],
      ['transport', 'Application', 'transport'], ['save / export waveform', 'WaveDocument', 'saveAs'],
      ['apply favorites', 'WaveDocument', 'applyFavorite'], ['markers', 'WaveDocument', 'addMarker'],
      ['playhead', 'WaveDocument', 'playheadPosition'], ['multitrack tracks', 'MultitrackDocument', 'audioTracks'],
      ['clip selection', 'MultitrackDocument', 'audioClipSelection'], ['track mute / solo', 'AudioTrack', 'mute'],
      ['clips on tracks', 'AudioTrack', 'audioClips'], ['move clips', 'AudioClip', 'startTime'],
      ['effect parameters', 'Effect', 'setParameter'], ['effect rack slots', 'EffectRackSlot', 'insertEffect']
    ];
    list = [];
    for (i = 0; i < checks.length; i++) {
      c = checks[i];
      def = null;
      try { def = classDef(c[1]); } catch (e2) { def = null; }
      list.push({ feature: c[0], member: c[1] + '.' + c[2], available: def ? defHas(def, c[2]) : false });
    }
    o.features = list;
    o.effectRackOn = [];
    for (i = 0; i < names.length; i++) {
      def = null;
      try { def = classDef(names[i]); } catch (e3) { def = null; }
      if (!def || !isArr(def.properties)) { continue; }
      for (j = 0; j < def.properties.length; j++) {
        if (def.properties[j].type === 'EffectRack') { o.effectRackOn.push(names[i] + '.' + def.properties[j].name); }
      }
    }
    return o;
  };

  // ------------------------------------------------------- waiting / batching
  api.check = function (a) {
    var v, d = activeDoc();
    try { v = evalGlobal('(' + str(a.condition) + ')'); }
    catch (e) { fail('The condition could not be evaluated: ' + str(get(e, 'message', e))); }
    return { met: !!v, value: v, transport: transportInfo(), busy: d ? !!get(d, 'isBusy', false) : false };
  };

  // After a mixdown / bounce command: has a new waveform document appeared, and is it idle?
  api.newDocumentSince = function (a) {
    var before = a.ids || [], list = allDocs(), i, id, fresh = null;
    for (i = 0; i < list.length; i++) {
      id = str(get(list[i], 'id', ''));
      if (!contains(before, id)) { fresh = list[i]; }
    }
    if (!fresh) { return { found: false }; }
    return { found: true, busy: !!get(fresh, 'isBusy', false), document: docInfo(fresh, false) };
  };

  api.documentIds = function () {
    var list = allDocs(), ids = [], i;
    for (i = 0; i < list.length; i++) { ids.push(str(get(list[i], 'id', ''))); }
    return { ids: ids };
  };

  // One file of a batch: open, run the steps, save, close.
  api.processFile = function (a) {
    var r = openOne(str(a.path)), doc = r.doc, steps = a.steps || [], log = [], i, s, res, saved = null, f, v;
    try { doc.activate(); } catch (ignore) { log.length = 0; }
    for (i = 0; i < steps.length; i++) {
      s = steps[i];
      if (s.favorite !== undefined) {
        res = doc.applyFavorite(str(s.favorite));
        log.push({ step: 'favorite', name: str(s.favorite), ok: res !== false });
      } else if (s.command !== undefined) {
        res = invokeOne(str(s.command), !!s.force);
        log.push({ step: 'command', name: res.command, ok: res.invoked, enabled: res.enabled });
      } else if (s.select !== undefined) {
        res = api.setSelection({ document: str(get(doc, 'id', '')), mode: s.select.mode, start: s.select.start, end: s.select.end });
        log.push({ step: 'select', ok: true });
      } else if (s.script !== undefined) {
        v = (new Function('doc', 'args', str(s.script)))(doc, s.args || null);
        log.push({ step: 'script', ok: true, result: v });
      } else if (s.markers !== undefined) {
        res = api.addMarkers({ document: str(get(doc, 'id', '')), markers: s.markers });
        log.push({ step: 'markers', ok: res.added === res.requested, added: res.added });
      } else {
        log.push({ step: 'unknown', ok: false });
      }
      if (!log[log.length - 1].ok && !a.keepGoing) { break; }
    }
    if ((log.length === steps.length) || a.keepGoing) {
      if (a.saveInPlace) {
        res = invokeOne('FILE_SAVE', false);
        saved = { path: str(a.path), ok: res.invoked, inPlace: true };
      } else if (a.output) {
        f = ensureFolderFor(str(a.output));
        res = doc.saveAs(f.fsName, a.exportCopy !== false);
        saved = { path: f.fsName, ok: res !== false };
      }
    }
    if ((a.close !== false) && !r.alreadyOpen) {
      try { doc.closeDocument(); } catch (e2) { log.push({ step: 'close', ok: false, error: str(get(e2, 'message', e2)) }); }
    }
    return { file: str(a.path), steps: log, saved: saved, completed: log.length === steps.length };
  };

  $[NS] = M;
  return '@@AUMCP_OK ' + VERSION;
})();
