/*
 * Audition MCP Bridge - status panel (Window > Extensions > Audition MCP).
 *
 * Normally the invisible service page hosts the bridge and this panel only
 * shows what it is doing. If the service did not start, the panel hosts the
 * bridge itself for as long as it stays open.
 */
(function () {
  'use strict';

  var env = window.AuditionMcpEnv;
  var bridge = null;

  function $(id) { return document.getElementById(id); }
  function text(id, value) { var el = $(id); if (el) el.textContent = value; }

  function clock(ms) {
    var d = new Date(ms);
    function two(n) { return (n < 10 ? '0' : '') + n; }
    return two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds());
  }

  function setDot(kind) { $('dot').className = 'dot dot-' + kind; }

  function render(s) {
    if (!s) return;
    var hosting = s.phase === 'listening';
    var names = (s.clients || []).filter(function (c) {
      return c.ready && c.name.indexOf('bridge-') !== 0;
    }).map(function (c) { return c.name; });

    if (s.phase === 'error') {
      setDot('err');
      text('headline', 'Bridge problem');
      text('sub', s.error || 'Unknown error');
    } else if (!hosting) {
      setDot('wait');
      text('headline', 'Starting');
      text('sub', '');
    } else if (s.running) {
      setDot('busy');
      text('headline', 'Running a script');
      text('sub', (s.running.label || 'script') + ' - ' + Math.round(s.running.ms / 100) / 10 + ' s');
    } else {
      setDot('ok');
      text('headline', names.length ? 'Connected' : 'Ready');
      var inPanel = s.role === 'panel' && !s.viewedFrom;
      text('sub', names.length ? '' : 'Waiting for Claude or ChatGPT');
      if (inPanel) text('sub', 'Running in this panel - keep it open');
    }

    text('app', (s.app || 'Audition') + ' ' + (s.appVersion || ''));
    text('address', s.port ? '127.0.0.1:' + s.port : '-');
    text('clients', names.length ? names.join(', ') : 'none');
    var t = s.totals || {};
    var avg = t.calls ? Math.round((t.totalMs / t.calls) * 10) / 10 : 0;
    text('calls', t.calls ? (t.calls + ' - avg ' + avg + ' ms - last ' + t.lastMs + ' ms' + (t.errors ? ' - ' + t.errors + ' failed' : '')) : 'none yet');

    var box = $('recent');
    while (box.firstChild) box.removeChild(box.firstChild);
    var list = (s.recent || []).slice(-12).reverse();
    if (!list.length) {
      var empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = 'Nothing yet.';
      box.appendChild(empty);
    }
    list.forEach(function (r) {
      var row = document.createElement('div');
      row.className = 'item' + (r.ok ? '' : ' fail');
      var a = document.createElement('span'); a.className = 't'; a.textContent = clock(r.at);
      var b = document.createElement('span'); b.className = 'n'; b.textContent = r.label || 'script';
      var c = document.createElement('span'); c.className = 'm'; c.textContent = r.ms + ' ms';
      row.appendChild(a); row.appendChild(b); row.appendChild(c);
      box.appendChild(row);
    });
  }

  function refresh() {
    if (bridge) bridge.liveStatus(render);
  }

  function testScripting() {
    var started = Date.now();
    text('testout', 'running');
    env.evalScript('app.name + " " + app.version', function (result) {
      var ms = Date.now() - started;
      text('testout', (result && result !== 'EvalScript error.') ? ('OK - ' + result + ' - ' + ms + ' ms') : 'Scripting did not answer');
    });
  }

  function boot() {
    if (!env || !env.available) {
      setDot('err');
      text('headline', 'Open this inside Audition');
      text('sub', 'Window > Extensions > Audition MCP');
      return;
    }
    $('test').addEventListener('click', testScripting);

    // Give the background service the first chance to host the bridge.
    env.openService();
    setTimeout(function () {
      try {
        bridge = env.create('panel', function () { refresh(); });
        bridge.start();
      } catch (e) {
        setDot('err');
        text('headline', 'Bridge problem');
        text('sub', e && e.message ? e.message : String(e));
        return;
      }
      refresh();
      setInterval(refresh, 1000);
    }, 1500);

    window.addEventListener('beforeunload', function () { if (bridge) bridge.stop(); });
  }

  boot();
})();
