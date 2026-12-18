/*
 * Simulated Audition scripting environment - TEST FIXTURE ONLY.
 *
 * This script runs inside a Node "vm" context that is afterwards stripped of everything
 * newer than ECMAScript 3, so the host library is exercised in something close to
 * ExtendScript. The object model follows Adobe's published scripting dictionary for
 * Audition (the classes, members and commands the real application reflects), with simple
 * in-memory behaviour behind it. It is a stand-in for testing the plumbing; it does not
 * claim to reproduce how Audition processes audio.
 *
 * Injected by the loader:  __host (file access), __options, __commands [{name, help}]
 */
(function (GLOBAL) {
  'use strict';

  // Keep private references to modern built-ins: the loader deletes them from the context later.
  var defineProperty = Object.defineProperty;
  var objectKeys = Object.keys;
  var isArray = Array.isArray;
  var jsonStringify = JSON.stringify;
  var host = GLOBAL.__host;
  var options = GLOBAL.__options || {};
  var commandSource = GLOBAL.__commands || [];
  delete GLOBAL.__host;
  delete GLOBAL.__options;
  delete GLOBAL.__commands;

  var registry = {};          // class name -> metadata
  var state = { docs: [], active: null, nextId: 1, invoked: [], favorites: [], dialogs: 0 };

  function hidden(obj, key, value) { defineProperty(obj, key, { value: value, enumerable: false, writable: true, configurable: true }); }

  // "playheadPosition" -> "Playhead position." - a plain stand-in for the description the real application gives.
  function describe(name) {
    var words = String(name).replace(/_/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
    return words.charAt(0).toUpperCase() + words.substring(1) + '.';
  }

  function info(name, access, dataType, help, args) {
    help = help || describe(name);
    var r = { name: name, type: access, dataType: dataType || '', description: '', help: help };
    if (args) {
      r.arguments = [];
      for (var i = 0; i < args.length; i++) r.arguments.push({ name: args[i][0], dataType: args[i][1] || '', description: '', help: '' });
      // The real reflection interface attaches a method's help text to its last argument.
      if (r.arguments.length) { r.arguments[r.arguments.length - 1].help = help || ''; r.help = ''; }
    }
    return r;
  }

  /*
   * defClass('Name', {
   *   help, ctor(self, ...args),
   *   props:   { name: [dataType, help, getter(self), setter(self, value) | null] },
   *   methods: { name: [[['arg','Type']...], returnType, help, fn(self, ...args)] },
   *   statics: { props: { NAME: [dataType, help, value] }, methods: { name: [args, returns, help, fn] } }
   * })
   */
  function defClass(name, spec) {
    var meta = { name: name, help: spec.help || '', description: '', properties: [], methods: [], staticProperties: [], staticMethods: [] };
    function Ctor() {
      hidden(this, '__mock', name);
      hidden(this, '__data', {});
      if (spec.ctor) spec.ctor.apply(null, [this].concat(Array.prototype.slice.call(arguments)));
    }
    var props = spec.props || {};
    objectKeys(props).forEach(function (key) {
      var d = props[key];
      meta.properties.push(info(key, d[3] ? 'readwrite' : 'readonly', d[0], d[1]));
      defineProperty(Ctor.prototype, key, {
        enumerable: false, configurable: true,
        get: function () { return d[2](this); },
        set: function (v) {
          if (!d[3]) throw new Error(name + '.' + key + ' is read only');
          d[3](this, v);
        }
      });
    });
    var methods = spec.methods || {};
    objectKeys(methods).forEach(function (key) {
      var d = methods[key];
      meta.methods.push(info(key, 'method', d[1], d[2], d[0]));
      hidden(Ctor.prototype, key, function () { return d[3].apply(null, [this].concat(Array.prototype.slice.call(arguments))); });
    });
    var statics = spec.statics || {};
    objectKeys(statics.props || {}).forEach(function (key) {
      var d = statics.props[key];
      meta.staticProperties.push(info(key, 'readonly', d[0], d[1]));
      defineProperty(Ctor, key, { value: d[2], enumerable: false, writable: false, configurable: true });
    });
    objectKeys(statics.methods || {}).forEach(function (key) {
      var d = statics.methods[key];
      meta.staticMethods.push(info(key, 'method', d[1], d[2], d[0]));
      hidden(Ctor, key, function () { return d[3].apply(null, arguments); });
    });
    hidden(Ctor, '__mockClass', name);
    registry[name] = meta;
    GLOBAL[name] = Ctor;
    return Ctor;
  }

  // Every object answers ".reflect", as in ExtendScript.
  defineProperty(Object.prototype, 'reflect', {
    enumerable: false, configurable: true,
    get: function () {
      var self = this, meta;
      if (typeof self === 'function' && self.__mockClass) {
        meta = registry[self.__mockClass];
        return { name: 'Function', properties: meta.staticProperties, methods: meta.staticMethods };
      }
      if (self && self.__mock) {
        meta = registry[self.__mock];
        return { name: meta.name, properties: meta.properties, methods: meta.methods, help: meta.help };
      }
      var plain = [];
      if (self && typeof self === 'object') for (var k in self) plain.push(info(k, 'readwrite', typeof self[k], ''));
      var n = 'Object';
      if (isArray(self)) n = 'Array';
      else if (typeof self === 'function') n = 'Function';
      else if (self instanceof Date) n = 'Date';
      else if (self instanceof RegExp) n = 'RegExp';
      else if (self instanceof Error) n = 'Error';
      return { name: n, properties: plain, methods: [] };
    }
  });

  // Indexable host collection: keeps numeric keys and "length" in step with a private array.
  function sync(coll, items) {
    var old = coll.__data.count || 0, i;
    for (i = 0; i < old; i++) delete coll[i];
    for (i = 0; i < items.length; i++) defineProperty(coll, i, { value: items[i], enumerable: false, configurable: true, writable: true });
    coll.__data.count = items.length;
    coll.__data.items = items;
  }

  function need(cond, message) { if (!cond) throw new Error(message); }
  function isNum(v) { return typeof v === 'number' && !isNaN(v); }

  // ------------------------------------------------------------------ File / Folder
  function FileCtor(p) {
    if (!(this instanceof FileCtor)) return new FileCtor(p);
    hidden(this, '__path', host.resolve(String(p)));
    hidden(this, '__open', null);
    this.encoding = 'UTF-8';
  }
  function FolderCtor(p) {
    if (!(this instanceof FolderCtor)) return new FolderCtor(p);
    hidden(this, '__path', host.resolve(String(p)));
  }
  defineProperty(FileCtor.prototype, 'exists', { get: function () { return host.isFile(this.__path); } });
  defineProperty(FileCtor.prototype, 'fsName', { get: function () { return this.__path; } });
  defineProperty(FileCtor.prototype, 'name', { get: function () { return host.basename(this.__path); } });
  defineProperty(FileCtor.prototype, 'length', { get: function () { return host.size(this.__path); } });
  defineProperty(FileCtor.prototype, 'parent', { get: function () { return new FolderCtor(host.dirname(this.__path)); } });
  hidden(FileCtor.prototype, 'open', function (mode) { this.__open = mode || 'r'; if (this.__open === 'r') return host.isFile(this.__path); return true; });
  hidden(FileCtor.prototype, 'read', function () { return host.readText(this.__path); });
  hidden(FileCtor.prototype, 'write', function (text) { host.writeText(this.__path, String(text)); return true; });
  hidden(FileCtor.prototype, 'close', function () { this.__open = null; return true; });
  hidden(FileCtor.prototype, 'remove', function () { return host.remove(this.__path); });
  hidden(FileCtor.prototype, 'toString', function () { return this.__path; });
  defineProperty(FolderCtor.prototype, 'exists', { get: function () { return host.isDir(this.__path); } });
  defineProperty(FolderCtor.prototype, 'fsName', { get: function () { return this.__path; } });
  defineProperty(FolderCtor.prototype, 'name', { get: function () { return host.basename(this.__path); } });
  hidden(FolderCtor.prototype, 'create', function () { return host.mkdir(this.__path); });
  hidden(FolderCtor.prototype, 'toString', function () { return this.__path; });
  GLOBAL.File = FileCtor;
  GLOBAL.Folder = FolderCtor;

  // --------------------------------------------------------------- audio formats
  var LABELS = { 1: 'Front-Left', 2: 'Front-Right', 3: 'Front-Center', 4: 'LFE', 5: 'Back-Left', 6: 'Back-Right' };
  var LAYOUTS = { MONO: [3], STEREO: [1, 2], '51': [1, 2, 3, 4, 5, 6] };

  var AudioChannelLayout = defClass('AudioChannelLayout', {
    help: 'The channels of a format, in order.',
    props: {
      index: ['number', '', function () { return undefined; }, null],
      length: ['number', '', function (s) { return s.__data.count || 0; }, null]
    },
    statics: {
      props: {
        AUDIOCHANNELLABEL_FRONTLEFT: ['number', '', 1], AUDIOCHANNELLABEL_FRONTRIGHT: ['number', '', 2],
        AUDIOCHANNELLABEL_FRONTCENTER: ['number', '', 3], AUDIOCHANNELLABEL_LFE: ['number', '', 4],
        AUDIOCHANNELLABEL_BACKLEFT: ['number', '', 5], AUDIOCHANNELLABEL_BACKRIGHT: ['number', '', 6],
        CHANNELLAYOUT_MONO: ['number', '', 100], CHANNELLAYOUT_STEREO: ['number', '', 101], CHANNELLAYOUT_51: ['number', '', 102]
      },
      methods: {
        createAudioChannelLayout: [[['labels', 'Array']], 'AudioChannelLayout', '', function (labels) {
          need(isArray(labels), 'Bad argument: labels');
          var l = new AudioChannelLayout(); sync(l, labels.slice()); return l;
        }],
        createCommonAudioChannelLayout: [[['layout', 'number']], 'AudioChannelLayout', '', function (layout) {
          var key = layout === 100 ? 'MONO' : layout === 101 ? 'STEREO' : layout === 102 ? '51' : null;
          need(key, 'Bad argument: layout');
          var l = new AudioChannelLayout(); sync(l, LAYOUTS[key].slice()); return l;
        }],
        label: [[['label', 'number']], 'string', '', function (label) { return LABELS[label] || 'Unknown'; }]
      }
    }
  });

  function layoutOf(channels) {
    var l = new AudioChannelLayout();
    sync(l, (channels === 1 ? LAYOUTS.MONO : channels === 6 ? LAYOUTS['51'] : LAYOUTS.STEREO).slice());
    return l;
  }

  var AudioFormat = defClass('AudioFormat', {
    help: 'Sample rate, bit depth and channel layout.',
    ctor: function (self, sampleRate, bitDepth, layout) { self.__data.sampleRate = sampleRate; self.__data.bitDepth = bitDepth; self.__data.layout = layout; },
    props: {
      bitDepth: ['number', '', function (s) { return s.__data.bitDepth; }, function (s, v) { s.__data.bitDepth = v; }],
      channelLayout: ['AudioChannelLayout', '', function (s) { return s.__data.layout; }, function (s, v) { s.__data.layout = v; }],
      sampleRate: ['number', '', function (s) { return s.__data.sampleRate; }, function (s, v) { s.__data.sampleRate = v; }]
    },
    statics: { props: { SAMPLETYPE_8: ['number', '', 8], SAMPLETYPE_16: ['number', '', 16], SAMPLETYPE_24: ['number', '', 24], SAMPLETYPE_32: ['number', '', 32] } }
  });

  var Metadata = defClass('Metadata', {
    help: 'Metadata of a document.',
    props: { xmp: ['string', '', function (s) { return s.__data.xmp || '<x:xmpmeta/>'; }, function (s, v) { s.__data.xmp = String(v); }] }
  });

  // --------------------------------------------------------------------- effects
  var EFFECT_LIBRARY = {
    'Amplify': { id: 'com.adobe.audition.amplify', params: [['Gain L', 'dB', -96, 48, 0], ['Gain R', 'dB', -96, 48, 0]], presets: ['+3dB Boost', '-3dB Cut'] },
    'Hard Limiter': { id: 'com.adobe.audition.hardlimiter', params: [['Maximum Amplitude', 'dB', -24, 0, -0.1], ['Input Boost', 'dB', -24, 24, 0]], presets: ['Limit to -0.1 dB'] },
    'Parametric Equalizer': { id: 'com.adobe.audition.parametriceq', params: [['HP Frequency', 'Hz', 20, 20000, 80], ['Gain 1', 'dB', -20, 20, 0]], presets: ['Vocal Enhancer', 'Loudness Maximizer'] }
  };

  var EffectPreset = defClass('EffectPreset', {
    help: 'A named preset of an effect.',
    ctor: function (self, name) { self.__data.name = name; },
    props: { name: ['string', '', function (s) { return s.__data.name; }, null] }
  });

  var Effect = defClass('Effect', {
    help: 'One effect in a rack.',
    ctor: function (self, name) {
      var def = EFFECT_LIBRARY[name];
      self.__data.name = name; self.__data.def = def; self.__data.values = {}; self.__data.preset = null;
      for (var i = 0; i < def.params.length; i++) self.__data.values[def.params[i][0]] = def.params[i][4];
    },
    props: {
      componentID: ['string', '', function (s) { return s.__data.def.id; }, null],
      name: ['string', '', function (s) { return s.__data.name; }, null],
      parameterInfos: ['Array', '', function (s) {
        var out = [], p = s.__data.def.params;
        for (var i = 0; i < p.length; i++) out.push({ name: p[i][0], label: p[i][0], unit: p[i][1], minimum: p[i][2], maximum: p[i][3] });
        return out;
      }, null],
      presets: ['Array', '', function (s) {
        var out = [], p = s.__data.def.presets;
        for (var i = 0; i < p.length; i++) out.push(new EffectPreset(p[i]));
        return out;
      }, null]
    },
    methods: {
      getParameter: [[['paramName', 'string']], 'number', '', function (s, n) {
        need(s.__data.values.hasOwnProperty(n), 'Unknown parameter: ' + n); return s.__data.values[n];
      }],
      setParameter: [[['paramName', 'string'], ['value', 'number']], 'number', '', function (s, n, v) {
        need(s.__data.values.hasOwnProperty(n), 'Unknown parameter: ' + n); need(isNum(v), 'Bad argument: value');
        s.__data.values[n] = v; return v;
      }],
      setPreset: [[['preset', 'EffectPreset']], 'boolean', '', function (s, p) {
        need(p instanceof EffectPreset, 'Bad argument: preset'); s.__data.preset = p.name; return true;
      }]
    }
  });

  var EffectRackSlot = defClass('EffectRackSlot', {
    help: 'One slot of an effects rack.',
    ctor: function (self) { self.__data.effect = null; self.__data.power = true; },
    props: {
      effect: ['Effect', '', function (s) { return s.__data.effect; }, null],
      power: ['boolean', '', function (s) { return s.__data.power; }, function (s, v) { s.__data.power = !!v; }]
    },
    methods: {
      insertEffect: [[['nameOrComponentID', 'string']], 'boolean', '', function (s, n) {
        var name = null, k;
        for (k in EFFECT_LIBRARY) if (k === n || EFFECT_LIBRARY[k].id === n) name = k;
        if (!name) return false;
        s.__data.effect = new Effect(name); return true;
      }],
      removeEffect: [[], 'boolean', '', function (s) { s.__data.effect = null; return true; }]
    }
  });

  var EffectRackSlotCollection = defClass('EffectRackSlotCollection', {
    help: 'The slots of an effects rack.',
    ctor: function (self) { var items = []; for (var i = 0; i < 16; i++) items.push(new EffectRackSlot()); sync(self, items); },
    props: {
      index: ['EffectRackSlot', '', function () { return undefined; }, null],
      length: ['number', '', function (s) { return s.__data.count; }, null]
    }
  });

  var EffectRack = defClass('EffectRack', {
    help: 'An effects rack.',
    ctor: function (self) { self.__data.slots = new EffectRackSlotCollection(); },
    props: { slots: ['EffectRackSlotCollection', '', function (s) { return s.__data.slots; }, null] }
  });

  // ----------------------------------------------------------------------- clips
  var AudioClip = defClass('AudioClip', {
    help: 'A clip on a track of a multitrack session.',
    ctor: function (self, source, session) {
      self.__data.id = 'clip-' + (state.nextId++);
      self.__data.link = source; self.__data.session = session; self.__data.start = 0;
      self.__data.length = Math.round(source.duration * session.sampleRate / source.sampleRate);
      self.__data.selected = false;
      self.__data.routing = [0, 1];
      if (options.effectRacks !== false) self.__data.rack = new EffectRack();
    },
    props: {
      audioFormat: ['AudioFormat', '', function (s) { return s.__data.link.audioFormat; }, null],
      endTime: ['number', '', function (s) { return s.__data.start + s.__data.length; }, null],
      id: ['string', '', function (s) { return s.__data.id; }, null],
      link: ['Document', '', function (s) { return s.__data.link; }, function (s, v) { s.__data.link = v; }],
      name: ['string', '', function (s) { return s.__data.link.displayName; }, null],
      selected: ['boolean', '', function (s) { return s.__data.selected; }, null],
      sourceChannelRouting: ['Array', '', function (s) { return s.__data.routing; }, function (s, v) { s.__data.routing = v; }],
      startTime: ['number', '', function (s) { return s.__data.start; }, function (s, v) {
        need(isNum(v) && v >= 0, 'Bad argument: startTime'); s.__data.start = Math.round(v);
      }]
    }
  });
  if (options.effectRacks !== false) {
    registry.AudioClip.properties.push(info('effectRack', 'readonly', 'EffectRack', ''));
    defineProperty(AudioClip.prototype, 'effectRack', { get: function () { return this.__data.rack; } });
  }

  var AudioClipCollection = defClass('AudioClipCollection', {
    help: 'The clips of a track.',
    ctor: function (self, track) { self.__data.track = track; sync(self, []); },
    props: {
      index: ['AudioClip', '', function () { return undefined; }, null],
      length: ['number', '', function (s) { return s.__data.count; }, null]
    },
    methods: {
      add: [[['AudioClip', 'any'], ['sourceChannelRouting', 'any']], 'object', '', function (s, source) {
        var track = s.__data.track, session = track.__data.session, clip, items = s.__data.items.slice();
        if (source instanceof AudioClip) {
          var from = source.__data.track;
          if (from) { var rest = []; for (var i = 0; i < from.__data.clips.__data.items.length; i++) if (from.__data.clips.__data.items[i] !== source) rest.push(from.__data.clips.__data.items[i]); sync(from.__data.clips, rest); }
          clip = source;
        } else {
          need(source && source.__mock === 'WaveDocument', 'Bad argument: a WaveDocument or AudioClip is required');
          clip = new AudioClip(source, session);
          clip.__data.start = session.__data.playhead;
        }
        clip.__data.track = track;
        items.push(clip); sync(s, items);
        return clip;
      }],
      remove: [[['AudioClipCollection', 'any']], 'boolean', '', function (s, clip) {
        var rest = [], found = false;
        for (var i = 0; i < s.__data.items.length; i++) { if (s.__data.items[i] === clip) found = true; else rest.push(s.__data.items[i]); }
        sync(s, rest); return found;
      }]
    }
  });

  var AudioClipSelectionCollection = defClass('AudioClipSelectionCollection', {
    help: 'The selected clips.',
    ctor: function (self) { sync(self, []); },
    props: {
      index: ['AudioClip', '', function () { return undefined; }, null],
      length: ['number', '', function (s) { return s.__data.count; }, null]
    },
    methods: {
      add: [[['AudioClip', 'any']], 'object', '', function (s, clip) {
        need(clip instanceof AudioClip, 'Bad argument: AudioClip'); clip.__data.selected = true;
        var items = s.__data.items.slice(); items.push(clip); sync(s, items); return clip;
      }],
      clear: [[], 'boolean', '', function (s) { for (var i = 0; i < s.__data.items.length; i++) s.__data.items[i].__data.selected = false; sync(s, []); return true; }],
      remove: [[['AudioClipSelectionCollection', 'any']], 'boolean', '', function (s, clip) {
        var rest = []; for (var i = 0; i < s.__data.items.length; i++) if (s.__data.items[i] !== clip) rest.push(s.__data.items[i]);
        clip.__data.selected = false; sync(s, rest); return true;
      }]
    }
  });

  // ---------------------------------------------------------------------- tracks
  var AudioTrack = defClass('AudioTrack', {
    help: 'A track of a multitrack session.',
    ctor: function (self, session, type, name, layout) {
      self.__data.id = state.nextId++; self.__data.session = session; self.__data.type = type; self.__data.name = name;
      self.__data.mute = false; self.__data.solo = false; self.__data.armed = false; self.__data.selected = false;
      self.__data.layout = layout; self.__data.clips = new AudioClipCollection(self);
      if (options.effectRacks !== false) self.__data.rack = new EffectRack();
    },
    props: {
      armed: ['boolean', '', function (s) { return s.__data.armed; }, function (s, v) { s.__data.armed = !!v; }],
      audioClipSelection: ['AudioClipSelectionCollection', '', function (s) { return s.__data.session.__data.selection; }, null],
      audioClips: ['AudioClipCollection', '', function (s) { return s.__data.clips; }, null],
      audioFormat: ['AudioFormat', '', function (s) { return new AudioFormat(s.__data.session.sampleRate, 32, s.__data.layout); }, null],
      id: ['number', '', function (s) { return s.__data.id; }, null],
      mute: ['boolean', '', function (s) { return s.__data.mute; }, function (s, v) { s.__data.mute = !!v; }],
      name: ['string', '', function (s) { return s.__data.name; }, function (s, v) { s.__data.name = String(v); }],
      selected: ['boolean', '', function (s) { return s.__data.selected; }, function (s, v) { s.__data.selected = !!v; }],
      solo: ['boolean', '', function (s) { return s.__data.solo; }, function (s, v) { s.__data.solo = !!v; }],
      type: ['number', '', function (s) { return s.__data.type; }, null]
    },
    statics: { props: { AUDIOTRACKTYPE_BUS: ['number', '', 2], AUDIOTRACKTYPE_CLIP: ['number', '', 1], AUDIOTRACKTYPE_MASTER: ['number', '', 3], AUDIOTRACKTYPE_UNKOWN: ['number', '', 0] } }
  });
  if (options.effectRacks !== false) {
    registry.AudioTrack.properties.push(info('effectRack', 'readonly', 'EffectRack', ''));
    defineProperty(AudioTrack.prototype, 'effectRack', { get: function () { return this.__data.rack; } });
  }

  var MixedAudioTrackCollection = defClass('MixedAudioTrackCollection', {
    help: 'All tracks of a session: clip tracks, bus tracks, master.',
    ctor: function (self, session) { self.__data.session = session; self.__data.clipTracks = []; self.__data.busTracks = []; self.__data.master = null; },
    props: {
      index: ['AudioTrack', '', function () { return undefined; }, null],
      length: ['number', '', function (s) { return s.__data.count || 0; }, null],
      masterTrack: ['AudioTrack', '', function (s) { return s.__data.master; }, null]
    },
    methods: {
      add: [[['layout', 'AudioChannelLayout'], ['trackType', 'number']], 'AudioTrack', '', function (s, layout, type) {
        need(layout && layout.__mock === 'AudioChannelLayout', 'Bad argument: layout');
        need(type === 1 || type === 2, 'Bad argument: trackType');
        var list = type === 1 ? s.__data.clipTracks : s.__data.busTracks;
        var t = new AudioTrack(s.__data.session, type, (type === 1 ? 'Track ' : 'Bus ') + (list.length + 1), layout);
        list.push(t); resync(s); return t;
      }],
      getAudioTrack: [[['name', 'string']], 'AudioTrack', '', function (s, name) {
        var all = s.__data.items; for (var i = 0; i < all.length; i++) if (all[i].name === name) return all[i]; return null;
      }],
      remove: [[['track', 'AudioTrack']], 'boolean', '', function (s, track) {
        need(track instanceof AudioTrack, 'Bad argument: track');
        if (track === s.__data.master) return false;
        var before = s.__data.clipTracks.length + s.__data.busTracks.length;
        s.__data.clipTracks = without(s.__data.clipTracks, track); s.__data.busTracks = without(s.__data.busTracks, track);
        resync(s); return (s.__data.clipTracks.length + s.__data.busTracks.length) < before;
      }]
    }
  });
  function without(list, item) { var out = []; for (var i = 0; i < list.length; i++) if (list[i] !== item) out.push(list[i]); return out; }
  function resync(coll) { sync(coll, coll.__data.clipTracks.concat(coll.__data.busTracks, coll.__data.master ? [coll.__data.master] : [])); }

  // ------------------------------------------------------------------- documents
  var MARKER_TYPES = { cue: 1, track: 1, cart: 1, subclip: 1 };

  function docCommon(kind) {
    return {
      displayName: ['string', '', function (s) { return s.__data.name; }, null],
      duration: ['number', '', function (s) { return s.__data.duration; }, null],
      id: ['string', '', function (s) { return s.__data.id; }, null],
      markers: ['Array', '', function (s) {
        var out = [], m = s.__data.markers;
        for (var i = 0; i < m.length; i++) out.push({ start: m[i].start, length: m[i].length, name: m[i].name, description: m[i].description, type: m[i].type });
        return out;
      }, null],
      metadata: ['Metadata', '', function (s) { return s.__data.metadata; }, null],
      path: ['string', '', function (s) { return s.__data.path; }, null],
      playheadPosition: ['number', '', function (s) { return s.__data.playhead; }, function (s, v) {
        need(isNum(v), 'Bad argument: playheadPosition'); s.__data.playhead = Math.max(0, Math.min(Math.round(v), s.__data.duration));
      }],
      sampleRate: ['number', '', function (s) { return s.__data.sampleRate; }, null]
    };
  }
  function docMethods() {
    return {
      activate: [[], 'boolean', '', function (s) { need(!s.__data.closed, 'Document is closed'); state.active = s; return true; }],
      addMarker: [[['start', 'number'], ['duration', 'number'], ['name', 'string'], ['type', 'string'], ['description', 'string']], 'boolean',
        '', function (s, start, duration, name, type, description) {
          need(isNum(start) && isNum(duration), 'Bad argument: start/duration must be numbers');
          need(typeof name === 'string' && typeof type === 'string' && typeof description === 'string', 'Bad argument: name/type/description must be strings');
          if (!MARKER_TYPES[type]) return false;
          s.__data.markers.push({ start: start, length: duration, name: name, type: type, description: description });
          return true;
        }],
      closeDocument: [[], 'boolean', '', function (s) {
        if (s.__data.busyReads > 0) return false;
        s.__data.closed = true; state.docs = without(state.docs, s);
        if (state.active === s) state.active = state.docs.length ? state.docs[state.docs.length - 1] : null;
        return true;
      }]
    };
  }
  function docInit(self, name, path, sampleRate, duration) {
    self.__data.id = 'doc-' + (state.nextId++); self.__data.name = name; self.__data.path = path || '';
    self.__data.sampleRate = sampleRate; self.__data.duration = duration; self.__data.playhead = 0;
    self.__data.markers = []; self.__data.metadata = new Metadata(); self.__data.history = []; self.__data.selection = null;
    self.__data.busyReads = 0; self.__data.closed = false;
  }

  var waveProps = docCommon('wave');
  waveProps.audioFormat = ['AudioFormat', '', function (s) { return new AudioFormat(s.__data.sampleRate, s.__data.bits, layoutOf(s.__data.channels)); }, null];
  waveProps.busyProgress = ['number', '', function (s) { return s.__data.busyReads > 0 ? 50 : 100; }, null];
  waveProps.exists = ['boolean', '', function (s) { return !s.__data.closed; }, null];
  waveProps.isBusy = ['boolean', '', function (s) { if (s.__data.busyReads > 0) { s.__data.busyReads--; return true; } return false; }, null];
  var waveMethods = docMethods();
  waveMethods.applyFavorite = [[['name', 'string']], 'boolean', '', function (s, name) {
    need(typeof name === 'string', 'Bad argument: name');
    for (var i = 0; i < state.favorites.length; i++) if (state.favorites[i] === name) { s.__data.history.push('favorite:' + name); return true; }
    return false;
  }];
  waveMethods.saveAs = [[['path', 'string'], ['export', 'boolean']], 'boolean', '', function (s, path, exp) {
    need(typeof path === 'string' && path.length > 0, 'Bad argument: path');
    host.saveWave(s.__data.path, path, s.__data.sampleRate, s.__data.channels, Math.min(s.__data.duration, s.__data.sampleRate));
    if (!exp) { s.__data.path = host.resolve(path); s.__data.name = host.basename(path); }
    s.__data.history.push((exp ? 'export:' : 'save:') + path);
    return true;
  }];
  var WaveDocument = defClass('WaveDocument', {
    help: 'A file open in the waveform editor.',
    ctor: function (self, name, path, sampleRate, duration, channels, bits) { docInit(self, name, path, sampleRate, duration); self.__data.channels = channels || 2; self.__data.bits = bits || 32; if (options.effectRacks !== false) self.__data.rack = new EffectRack(); },
    props: waveProps, methods: waveMethods
  });
  if (options.effectRacks !== false) {
    registry.WaveDocument.properties.push(info('effectRack', 'readonly', 'EffectRack', ''));
    defineProperty(WaveDocument.prototype, 'effectRack', { get: function () { return this.__data.rack; } });
  }

  var multiProps = docCommon('multi');
  multiProps.audioClipSelection = ['AudioClipSelectionCollection', '', function (s) { return s.__data.selection; }, null];
  multiProps.audioTracks = ['MixedAudioTrackCollection', '', function (s) { return s.__data.tracks; }, null];
  var MultitrackDocument = defClass('MultitrackDocument', {
    help: 'A multitrack session.',
    ctor: function (self, name, path, sampleRate) {
      docInit(self, name, path, sampleRate, sampleRate * 60);
      self.__data.selection = new AudioClipSelectionCollection();
      var tracks = new MixedAudioTrackCollection(self);
      tracks.__data.clipTracks = [new AudioTrack(self, 1, 'Track 1', layoutOf(2)), new AudioTrack(self, 1, 'Track 2', layoutOf(2))];
      tracks.__data.master = new AudioTrack(self, 3, 'Master', layoutOf(2));
      resync(tracks);
      self.__data.tracks = tracks;
    },
    props: multiProps, methods: docMethods()
  });

  defClass('Document', {
    help: 'Base class of the document types.',
    props: { displayName: ['string', '', function () { return ''; }, null], id: ['string', '', function () { return ''; }, null], path: ['string', '', function () { return ''; }, null] }
  });

  var DocumentOpenParameter = defClass('DocumentOpenParameter', {
    help: 'Parameters for opening a file.',
    ctor: function (self, path) { self.__data.path = path === undefined ? '' : String(path); },
    props: { path: ['string', '', function (s) { return s.__data.path; }, function (s, v) { s.__data.path = String(v); }] }
  });

  // ------------------------------------------------------------------- transport
  var transportState = { playing: false, recording: false, paused: false, loop: false };
  var Transport = defClass('Transport', {
    help: 'Playback and recording control.',
    props: {
      isPaused: ['boolean', '', function () { return transportState.paused; }, null],
      isPlayEnabled: ['boolean', '', function () { return !!state.active; }, null],
      isPlaying: ['boolean', '', function () { return transportState.playing; }, null],
      isRecordEnabled: ['boolean', '', function () { return !!state.active; }, null],
      isRecording: ['boolean', '', function () { return transportState.recording; }, null],
      loop: ['boolean', '', function () { return transportState.loop; }, function (s, v) { transportState.loop = !!v; }]
    },
    methods: {
      pause: [[], 'boolean', '', function () { if (!transportState.playing && !transportState.recording) return false; transportState.paused = !transportState.paused; return true; }],
      play: [[], 'boolean', '', function () { if (!state.active) return false; transportState.playing = true; transportState.paused = false; return true; }],
      record: [[], 'boolean', '', function () { if (!state.active) return false; transportState.recording = true; transportState.playing = true; return true; }],
      stop: [[], 'boolean', '', function () { transportState.playing = false; transportState.recording = false; transportState.paused = false; return true; }]
    }
  });
  var transport = new Transport();

  // ----------------------------------------------------------------- application
  var commandIds = {};
  var staticProps = {};
  for (var ci = 0; ci < commandSource.length; ci++) {
    var cname = commandSource[ci].name, parts = cname.split('_');
    var cat = parts[0].charAt(0) + parts[0].substring(1).toLowerCase();
    var rest = parts.slice(1).join('');
    var cid = cat + '.' + rest.charAt(0) + rest.substring(1).toLowerCase();
    commandIds[cid] = cname;
    staticProps['COMMAND_' + cname] = ['string', commandSource[ci].help, cid];
  }

  function openPath(path) {
    var full = host.resolve(path);
    need(host.isFile(full), 'File not found: ' + path);
    for (var i = 0; i < state.docs.length; i++) if (state.docs[i].__data.path === full) { state.active = state.docs[i]; return state.docs[i]; }
    var doc, name = host.basename(full);
    if (/\.sesx$/i.test(full)) doc = new MultitrackDocument(name, full, 48000);
    else {
      var w = host.wavInfo(full);
      doc = new WaveDocument(name, full, w.sampleRate, w.frames, w.channels, w.bits);
    }
    state.docs.push(doc); state.active = doc;
    return doc;
  }

  function runCommand(id) {
    var name = commandIds[id], doc = state.active, d = doc ? doc.__data : null, sel;
    state.invoked.push(name);
    switch (name) {
      case 'EDIT_SELECTALL': d.selection = { start: 0, end: d.duration }; return true;
      case 'EDIT_DESELECTALL': case 'EDIT_CLEARTIMESELECTION': d.selection = null; return true;
      case 'EDIT_SETINPOINTTOCTI': d.selection = { start: d.playhead, end: d.selection ? Math.max(d.selection.end, d.playhead) : d.playhead }; return true;
      case 'EDIT_SETOUTPOINTTOCTI': d.selection = { start: d.selection ? Math.min(d.selection.start, d.playhead) : d.playhead, end: d.playhead }; return true;
      case 'EDIT_DELETE': case 'EDIT_CUT':
        sel = d.selection; if (!sel || sel.end <= sel.start) return false;
        d.duration -= (sel.end - sel.start); d.playhead = Math.min(sel.start, d.duration); d.selection = null; d.history.push('delete'); return true;
      case 'EDIT_CROP':
        sel = d.selection; if (!sel || sel.end <= sel.start) return false;
        d.duration = sel.end - sel.start; d.playhead = 0; d.selection = { start: 0, end: d.duration }; d.history.push('crop'); return true;
      case 'EDIT_DELETEALLMARKERS': d.markers = []; return true;
      case 'FILE_SAVE': d.history.push('save'); return true;
      case 'FILE_CLOSE': return doc.closeDocument();
      case 'FILE_CLOSEALL': while (state.docs.length) state.docs[0].closeDocument(); return true;
      case 'TRANSPORT_PLAY': return transport.play();
      case 'TRANSPORT_STOP': return transport.stop();
      case 'MULTITRACK_ADDSTEREOAUDIOTRACK': doc.audioTracks.add(layoutOf(2), 1); return true;
      case 'MULTITRACK_MIXDOWNALLTONEWFILE': {
        var mix = new WaveDocument(doc.displayName.replace(/\.sesx$/i, '') + '_mixdown', '', d.sampleRate, d.duration, 2, 32);
        mix.__data.busyReads = options.mixdownBusyReads === undefined ? 2 : options.mixdownBusyReads;
        state.docs.push(mix); state.active = mix; return true;
      }
      default: if (doc && d.history) d.history.push('command:' + name); return true;
    }
  }

  function commandEnabled(id) {
    var name = commandIds[id];
    if (!name) return false;
    var catName = name.split('_')[0], doc = state.active;
    if (catName === 'MULTITRACK' || catName === 'CLIP') return !!doc && doc.__mock === 'MultitrackDocument';
    if (catName === 'EDIT' || catName === 'EFFECTS' || catName === 'FAVORITES' || catName === 'TRANSPORT' || catName === 'ANALYSIS') return !!doc;
    if (name === 'FILE_SAVE' || name === 'FILE_SAVEAS' || name === 'FILE_CLOSE' || name === 'FILE_CLOSEALL') return !!doc;
    return true;
  }

  var Application = defClass('Application', {
    help: 'The running application.',
    props: {
      activeDocument: ['Document', '', function () { return state.active; }, null],
      buildNumber: ['string', '', function () { return String(options.build || '67'); }, null],
      documents: ['Array', '', function () { return state.docs.slice(); }, null],
      location: ['string', '', function () { return '/Applications/Adobe Audition 2027/Adobe Audition 2027.app'; }, null],
      name: ['string', '', function () { return 'Adobe Audition'; }, null],
      platform: ['string', '', function () { return 'Macintosh'; }, null],
      transport: ['Transport', '', function () { return transport; }, null],
      version: ['string', '', function () { return String(options.version || '27.0'); }, null]
    },
    methods: {
      invokeCommand: [[['command', 'string']], 'boolean', '', function (s, id) {
        need(typeof id === 'string', 'Bad argument: command'); if (!commandIds[id]) return false; if (!commandEnabled(id)) return false; return runCommand(id);
      }],
      isCommandEnabled: [[['command', 'string']], 'boolean', '', function (s, id) { return commandEnabled(id); }],
      openDocument: [[['openParameter', 'DocumentOpenParameter']], 'Document', '', function (s, param) {
        need(param instanceof DocumentOpenParameter, 'Bad argument: openParameter must be a DocumentOpenParameter');
        return openPath(param.path);
      }],
      quit: [[], 'boolean', '', function () { return true; }]
    },
    statics: { props: staticProps }
  });

  defClass('MD5', {
    help: 'Checksum of the audio of a waveform document.',
    statics: { methods: { hash: [[['wavedocument', 'WaveDocument']], 'string', '', function (doc) { need(doc && doc.__mock === 'WaveDocument', 'Bad argument'); return 'd41d8cd98f00b204e9800998ecf8427e'; }] } }
  });

  GLOBAL.app = new Application();
  state.favorites = (options.favorites || ['Normalize to -3 dB', 'Normalize to -0.1 dB', 'Fade In', 'Fade Out', 'Voice-Over Compressor', 'Remove 60 Hz Hum']).slice();

  // ------------------------------------------------------------------- "$" helper
  var dollar = {
    os: 'Macintosh OS 26.1.0/64', locale: 'en_US', version: '4.5.6', engineName: 'main', build: 82,
    writeln: function () { return true; },
    sleep: function () { return true; },
    evalFile: function (f) { return host.evalFile(f && f.__path ? f.__path : String(f)); }
  };
  dollar.global = GLOBAL;
  if (options.dictionary !== false) {
    dollar.dictionary = {
      getGroups: function () { return ['']; },
      getClasses: function () { var out = []; for (var k in registry) out.push(k + '\t' + registry[k].help); return out; },
      getClass: function (name) { return registry.hasOwnProperty(name) ? registry[name] : null; }
    };
  }
  GLOBAL.$ = dollar;
  GLOBAL.alert = function () { state.dialogs++; };

  // Test access to the simulated application state (read from the outer test code).
  GLOBAL.__mockState = function () {
    var docs = [];
    for (var i = 0; i < state.docs.length; i++) {
      var d = state.docs[i].__data;
      docs.push({ id: d.id, name: d.name, path: d.path, duration: d.duration, sampleRate: d.sampleRate, playhead: d.playhead,
        selection: d.selection ? { start: d.selection.start, end: d.selection.end } : null, history: d.history.slice(), markers: d.markers.length });
    }
    return jsonStringify({ docs: docs, active: state.active ? state.active.__data.id : null, invoked: state.invoked.slice(), transport: transportState });
  };
})(this);
