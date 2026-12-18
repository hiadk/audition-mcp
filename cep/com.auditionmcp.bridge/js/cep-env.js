/*
 * Audition MCP Bridge - CEP glue
 * Wires the dependency-free bridge core to the things only CEP can provide:
 * Node's built-in modules and the host application's ExtendScript engine.
 */
(function () {
  'use strict';

  var SERVICE_ID = 'com.auditionmcp.service';
  var cep = window.__adobe_cep__;

  function nodeRequire() {
    // cep_node exists from CEP 8 on, in both "separate" and "mixed" Node contexts.
    if (typeof cep_node !== 'undefined' && cep_node && typeof cep_node.require === 'function') return cep_node.require;
    if (typeof require === 'function') return require;
    return null;
  }

  function nodeProcess() {
    if (typeof cep_node !== 'undefined' && cep_node && cep_node.process) return cep_node.process;
    if (typeof process !== 'undefined') return process;
    return {};
  }

  function hostInfo() {
    try { return JSON.parse(cep.getHostEnvironment()) || {}; } catch (e) { return {}; }
  }

  function create(role, onChange) {
    if (!cep) throw new Error('This page only works inside an Adobe application (CEP).');
    var req = nodeRequire();
    if (!req) throw new Error('Node.js is not enabled for this extension.');
    return window.AuditionMcpBridge.createBridge({
      net: req('net'), fs: req('fs'), os: req('os'), path: req('path'), crypto: req('crypto'),
      process: nodeProcess(),
      hostInfo: hostInfo(),
      role: role,
      onChange: onChange,
      evalScript: function (code, cb) { cep.evalScript(code, cb); }
    });
  }

  window.AuditionMcpEnv = {
    SERVICE_ID: SERVICE_ID,
    available: !!cep,
    create: create,
    hostInfo: hostInfo,
    evalScript: function (code, cb) { cep.evalScript(code, cb || function () {}); },
    openService: function () {
      try { cep.requestOpenExtension(SERVICE_ID, ''); return true; } catch (e) { return false; }
    }
  };
})();
