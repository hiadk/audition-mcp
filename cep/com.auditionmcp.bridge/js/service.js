/*
 * Audition MCP Bridge - background service page.
 * Invisible extension that Audition starts on launch; it hosts the bridge for
 * as long as Audition runs.
 */
(function () {
  'use strict';
  var bridge = null;

  function boot() {
    try {
      bridge = window.AuditionMcpEnv.create('service');
      bridge.start();
    } catch (e) {
      if (window.console) console.error('[Audition MCP] ' + (e && e.message ? e.message : e));
    }
  }

  window.addEventListener('beforeunload', function () {
    if (bridge) bridge.stop();
  });

  boot();
})();
