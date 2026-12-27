'use strict';
(function () {
  var ISSUE_PREFIX = 'https://github.com/tibo-official/polyedge-audit/issues/new?';
  var MAILTO_PREFIX = 'mailto:tibo95271@gmail.com?';
  var GIST_PREFIX = 'https://gist.github.com/tibo-official/';
  var CHECKOUT_PREFIX = 'https://tibo-official.github.io/checkout/#checkout=';
  var state = { kind: 'all', sku: 'all', focus: null, data: null };

  function safeDecode(raw) {
    try {
      return decodeURIComponent(String(raw).replace(/\+/g, ' '));
    } catch (err) {
      return null;
    }
  }

  function readParams() {
    var out = {};
    var parts = [];
    if (window.location.search.length > 1) { parts = parts.concat(window.location.search.slice(1).split('&')); }
    if (window.location.hash.length > 1) { parts = parts.concat(window.location.hash.slice(1).split('&')); }
    parts.forEach(function (p) {
      var i = p.indexOf('=');
      if (i < 1) { return; }
      var k = safeDecode(p.slice(0, i));
      var v = safeDecode(p.slice(i + 1));
      if (k === null || v === null || v.length > 200) { return; }
      out[k] = v;
    });
    return out;
  }

  function safeHref(url) {
    url = String(url || '');
    if (url.indexOf(ISSUE_PREFIX) === 0 || url.indexOf(MAILTO_PREFIX) === 0 ||
        url.indexOf(GIST_PREFIX) === 0 || url.indexOf(CHECKOUT_PREFIX) === 0) { return url; }
    return null;
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) { n.className = cls; }
    if (text !== undefined && text !== null) { n.textContent = String(text); }
    return n;
  }

  function setStatus(msg) { document.getElementById('status').textContent = msg; }

  function copyButton(label, text) {
    var b = el('button', null, label);
    b.type = 'button';
    b.addEventListener('click', function () {
      if (!navigator.clipboard || !navigator.clipboard.writeText) {
        setStatus('Clipboard unavailable: select the text manually.');
        return;
      }
      navigator.clipboard.writeText(text).then(function () {
        setStatus('Copied: ' + label);
      }, function () {
        setStatus('Copy blocked by the browser: select the text manually.');
      });
    });
    return b;
  }

  function linkButton(label, url) {
    var href = safeHref(url);
    if (!href) { return null; }
    var a = el('a', 'cta', label);
    a.href = href;
    a.rel = 'noopener noreferrer';
    if (href.indexOf('https://') === 0) { a.target = '_blank'; }
    return a;
  }

  function recipeBlock(card, title, shell) {
    card.appendChild(el('h3', null, title));
    var pre = el('pre');
    pre.appendChild(el('code', null, shell));
    card.appendChild(pre);
    var act = el('div', 'actions');
    act.appendChild(copyButton('Copy recipe', shell));
    card.appendChild(act);
  }

  function gistCard(g) {
    var card = el('article', 'card');
    card.id = 'gist-' + g.number;
    var h = el('h2', null, 'Gist #' + g.number + ': ' + g.title);
    card.appendChild(h);
    card.appendChild(el('p', 'muted', (g.kind === 'static-benchmark' ? 'Static benchmark' : 'Executable CLI') + ' \u00b7 ' +
                        g.filename + ' \u00b7 SHA-256 ' + g.sha256 + ' \u00b7 ' + g.bytes + ' bytes'));
    var act = el('div', 'actions');
    var l = linkButton('Open Gist', g.url);
    if (l) { act.appendChild(l); }
    act.appendChild(copyButton('Copy SHA-256', g.sha256));
    card.appendChild(act);
    g.recipes.forEach(function (r) { recipeBlock(card, r.title, r.shell); });
    return card;
  }

  function sliceCard(s) {
    var card = el('article', 'card');
    card.id = 'slice-' + s.id.replace(/[^a-z0-9_-]/gi, '-');
    var h = el('h2', null, s.sku + ' \u00b7 ' + s.display_label);
    var tag = el('span', s.custom_live_harvest ? 'tag harvest' : 'tag',
                 s.custom_live_harvest ? 'custom live harvest' : s.row_count + ' preview rows');
    h.appendChild(tag);
    card.appendChild(h);
    card.appendChild(el('p', 'muted', 'Ticket ' + s.ticket_request_id + ' \u00b7 preview_rows_sha256 ' + s.preview_rows_sha256));
    card.appendChild(el('p', 'muted', s.channel_note));
    var act = el('div', 'actions');
    act.appendChild(copyButton('Copy ticket', s.ticket_request_id));
    act.appendChild(copyButton('Copy preview SHA-256', s.preview_rows_sha256));
    [['Public Issue (thread reply)', s.issue_url], ['Private email quote', s.mailto_url],
     ['Open in /checkout/', s.checkout_url]].forEach(function (p) {
      var a = linkButton(p[0], p[1]);
      if (a) { act.appendChild(a); }
    });
    card.appendChild(act);
    recipeBlock(card, 'Verify this slice offline with Gist #6', s.shell);
    return card;
  }

  function pill(group, value, label, key) {
    var b = el('button', 'pill-btn', label);
    b.type = 'button';
    b.setAttribute('data-value', value);
    b.setAttribute('aria-pressed', state[key] === value ? 'true' : 'false');
    b.addEventListener('click', function () {
      state[key] = value;
      state.focus = null;
      render();
    });
    group.appendChild(b);
  }

  function render() {
    var d = state.data;
    var kinds = document.getElementById('kind-pills');
    var skus = document.getElementById('sku-pills');
    var box = document.getElementById('recipes');
    kinds.textContent = '';
    skus.textContent = '';
    box.textContent = '';
    [['all', 'All recipes'], ['gist', 'Gist recipes'], ['slice', 'Slice recipes'],
     ['harvest', 'Custom live harvest (0-row)']].forEach(function (k) { pill(kinds, k[0], k[1], 'kind'); });
    pill(skus, 'all', 'All SKUs', 'sku');
    d.skus.forEach(function (s) { pill(skus, s, s, 'sku'); });
    var shown = 0;
    if ((state.kind === 'all' || state.kind === 'gist') && state.sku === 'all') {
      d.gists.forEach(function (g) {
        if (state.focus && state.focus !== 'gist-' + g.number) { return; }
        box.appendChild(gistCard(g));
        shown += 1;
      });
    }
    if (state.kind !== 'gist') {
      d.slices.forEach(function (s) {
        if (state.kind === 'harvest' && !s.custom_live_harvest) { return; }
        if (state.sku !== 'all' && s.sku !== state.sku) { return; }
        if (state.focus && state.focus !== 'slice:' + s.id) { return; }
        box.appendChild(sliceCard(s));
        shown += 1;
      });
    }
    setStatus(shown + ' recipe card(s) shown.');
  }

  function applyParams(d) {
    var p = readParams();
    if (p.sku && d.skus.indexOf(p.sku) !== -1) { state.sku = p.sku; }
    if (p.kind && ['all', 'gist', 'slice', 'harvest'].indexOf(p.kind) !== -1) { state.kind = p.kind; }
    if (p.slice) {
      d.slices.forEach(function (s) { if (s.id === p.slice) { state.focus = 'slice:' + s.id; state.kind = 'slice'; } });
    }
    if (p.gist) {
      d.gists.forEach(function (g) { if (String(g.number) === p.gist) { state.focus = 'gist-' + g.number; state.kind = 'gist'; state.sku = 'all'; } });
    }
  }

  function start() {
    fetch('cookbook-recipes.json', { credentials: 'omit', cache: 'no-cache' }).then(function (r) {
      if (!r.ok) { throw new Error('HTTP ' + r.status); }
      return r.json();
    }).then(function (d) {
      if (!d || !Array.isArray(d.gists) || !Array.isArray(d.slices) || !Array.isArray(d.skus)) { throw new Error('bad payload'); }
      state.data = d;
      applyParams(d);
      render();
    }).catch(function () {
      setStatus('Could not load cookbook-recipes.json.');
    });
  }

  if (document.readyState === 'loading') { document.addEventListener('DOMContentLoaded', start); } else { start(); }
})();
