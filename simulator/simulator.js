/* Copy-latency decay simulator: select and button elements only, #sim= hash state, zero network calls. */
(function (root) {
  'use strict';
  var HASH_PREFIX = '#sim=';

  function pct(v) { return (v === null || v === undefined) ? 'n/a' : Number(v).toFixed(2) + '%'; }
  function int(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function usd(n) { return (n === null || n === undefined) ? 'suppressed' : (n < 0 ? '-$' : '$') + int(Math.abs(n)); }
  function keysOf(list) { return list.map(function (x) { return x.key; }); }
  function labelOf(list, key) { for (var i = 0; i < list.length; i++) { if (list[i].key === key) return list[i].label; } return key; }
  function latKey(ms) { return 'ms' + ms; }
  function refOf(c, ms) { return c.quote_request_ids['request_id_ms' + ms]; }

  function parseHash(hash, doc) {
    var st = {s: doc.default_state.s, b: doc.default_state.b, l: doc.default_state.l};
    var h = String(hash || '');
    if (h.indexOf(HASH_PREFIX) !== 0) return st;
    var sectors = keysOf(doc.sectors), bands = keysOf(doc.rank_bands);
    var lats = doc.latencies.map(function (x) { return x.ms; });
    h.slice(HASH_PREFIX.length).split(',').forEach(function (part) {
      var i = part.indexOf(':');
      if (i < 1) return;
      var k = part.slice(0, i), v = part.slice(i + 1);
      try { v = decodeURIComponent(v); } catch (e) { return; }
      if (k === 's' && sectors.indexOf(v) >= 0) st.s = v;
      else if (k === 'b' && bands.indexOf(v) >= 0) st.b = v;
      else if (k === 'l' && /^[0-9]{1,5}$/.test(v) && lats.indexOf(Number(v)) >= 0) st.l = Number(v);
    });
    return st;
  }
  function formatHash(st) { return HASH_PREFIX + 's:' + st.s + ',b:' + st.b + ',l:' + st.l; }
  function cellOf(doc, s, b) { return doc.cells[s + '|' + b]; }
  var PRIVATE_LABEL = 'Private Email Quote', PUBLIC_LABEL = 'Public GitHub Request';
  var DEEP_201_BANDS = ['201+', '201-1000', '1001+'];

  function cohortMarker(st) {
    if (st.l >= 2000) return 'cohort_2000ms';
    if (st.l >= 500) return 'cohort_500ms';
    return DEEP_201_BANDS.indexOf(st.b) >= 0 ? 'cohort_deep_201plus' : 'cohort_copy';
  }
  function scopeLines(doc, st) {
    return [
      'SKU: ' + doc.contact.sku,
      'Cohort marker: ' + cohortMarker(st),
      'Simulator selection: sector=' + st.s + ' (' + labelOf(doc.sectors, st.s) + '), rank band=' + st.b + ' (' +
        labelOf(doc.rank_bands, st.b) + '), copy latency=' + st.l + 'ms'
    ];
  }
  function quoteText(doc, st) {
    var c = cellOf(doc, st.s, st.b), lk = latKey(st.l);
    return [PRIVATE_LABEL + ': ' + refOf(c, st.l)].concat(scopeLines(doc, st), [
      'Cohort size: ' + int(c.wallets) + ' wallets, ' + int(c.conservation_ok) + ' conservation-clean, ' +
        int(c.copy_gate) + ' copy-eligible (non-wash)',
      'Survivors at ' + st.l + 'ms: ' + int(c.survivors[lk]) + '/' + int(c.wallets) + ' (' +
        pct(c.survival_pct_of_wallets[lk]) + ' of wallets)',
      'Fee-illusion flip rate: ' + pct(c.fee_flip_rate_pct) + ' (' + int(c.fee_illusion_flips) + '/' +
        int(c.pre_fee_winners) + '); rebate-dependent share: ' + pct(c.rebate_share_pct) + ' (' +
        int(c.rebate_dependent) + '/' + int(c.wallets) + ')',
      'Catalog snapshot (UTC): ' + doc.snapshot_utc,
      'Deep link: ' + doc.contact.page_url + formatHash(st),
      'Request: please quote the full anonymised wallet-level slice for this cohort.',
      'Privacy: reply by email only; no GitHub account or handle needed.'
    ]).join('\n');
  }
  function publicIssueText(doc, st) {
    var c = cellOf(doc, st.s, st.b);
    return [PUBLIC_LABEL + ': ' + refOf(c, st.l)].concat(scopeLines(doc, st), [
      'Catalog snapshot (UTC): ' + doc.snapshot_utc,
      'Deep link: ' + doc.contact.page_url + formatHash(st),
      'Public notice: this Issue is visible to everyone. Do not post email addresses, wallet addresses, ' +
        'trader names or payment details here; use the Private Email Quote for anything private.'
    ]).join('\n');
  }
  function ctaSubject(doc, st) {
    var c = cellOf(doc, st.s, st.b);
    return refOf(c, st.l) + ' | ' + PRIVATE_LABEL + ' | ' + doc.contact.sku + ' ' + cohortMarker(st) +
      ' | decay cohort ' + st.s + ' / ' + st.b + ' @ ' + st.l + 'ms';
  }
  function mailtoUrl(doc, st) {
    return 'mailto:' + doc.contact.email + '?subject=' + encodeURIComponent(ctaSubject(doc, st)) +
      '&body=' + encodeURIComponent(quoteText(doc, st));
  }
  function issueUrl(doc, st) {
    var c = cellOf(doc, st.s, st.b);
    var title = doc.contact.issue_title_prefix + refOf(c, st.l) + ' \u00b7 ' + doc.contact.sku + ' \u00b7 ' +
      cohortMarker(st) + ' \u00b7 ' + PUBLIC_LABEL + ' \u00b7 decay cohort ' + st.s + ' / ' + st.b + ' @ ' + st.l + 'ms';
    return doc.contact.issue_base + '?template=' + encodeURIComponent(doc.contact.issue_template) +
      '&title=' + encodeURIComponent(title) + '&sku=' + encodeURIComponent(doc.contact.issue_sku_option) +
      '&targets=' + encodeURIComponent(publicIssueText(doc, st));
  }

  var api = {parseHash: parseHash, formatHash: formatHash, quoteText: quoteText, publicIssueText: publicIssueText,
             cohortMarker: cohortMarker, mailtoUrl: mailtoUrl, issueUrl: issueUrl, pct: pct, int: int, usd: usd};
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; }
  if (typeof document === 'undefined') return;

  var doc = null, state = null;
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function go(patch) {
    var st = {s: state.s, b: state.b, l: state.l};
    Object.keys(patch).forEach(function (k) { st[k] = patch[k]; });
    var h = formatHash(st);
    if (root.location.hash === h) { render(); } else { root.location.hash = h; }
  }
  function bar(label, value, width, active, patch) {
    var row = el(patch ? 'button' : 'div', 'bar-row' + (active ? ' is-active' : ''));
    if (patch) { row.type = 'button'; row.addEventListener('click', function () { go(patch); }); }
    row.appendChild(el('span', 'bar-label', label));
    var track = el('span', 'bar-track'), fill = el('span', 'bar-fill');
    var w = (typeof width === 'number' && isFinite(width)) ? Math.max(0, Math.min(100, width)) : 0;
    fill.style.width = w.toFixed(2) + '%';
    track.appendChild(fill);
    row.appendChild(track);
    row.appendChild(el('span', 'bar-value', value));
    return row;
  }
  function fill(id, nodes) {
    var box = $(id);
    while (box.firstChild) box.removeChild(box.firstChild);
    nodes.forEach(function (n) { box.appendChild(n); });
  }
  function latLabel(ms) { return ms >= 2000 ? (ms / 1000) + 's' : ms + 'ms'; }

  function render() {
    state = parseHash(root.location.hash, doc);
    var c = cellOf(doc, state.s, state.b), lk = latKey(state.l);
    $('sim-sector').value = state.s;
    $('sim-band').value = state.b;
    $('sim-lat').value = String(state.l);
    Array.prototype.forEach.call(document.querySelectorAll('.sim-lat-btn'), function (b) {
      b.setAttribute('aria-pressed', String(Number(b.getAttribute('data-lat')) === state.l));
    });
    $('sim-summary').textContent = labelOf(doc.sectors, state.s) + ' \u00b7 ' + labelOf(doc.rank_bands, state.b) +
      ' \u00b7 ' + latLabel(state.l) + ': ' + int(c.survivors[lk]) + '/' + int(c.wallets) + ' wallets (' +
      pct(c.survival_pct_of_wallets[lk]) + ') still profitable after fees; ' + pct(c.share_of_all_survivors_pct[lk]) +
      ' of all ' + latLabel(state.l) + ' survivors.';

    fill('sim-decay', doc.latencies.map(function (x) {
      var k = latKey(x.ms);
      return bar(latLabel(x.ms), int(c.survivors[k]) + '/' + int(c.copy_gate) + ' eligible \u00b7 ' +
        pct(c.survival_pct_of_wallets[k]) + ' of ' + int(c.wallets), c.survival_pct_of_gate[k],
        x.ms === state.l, {l: x.ms});
    }));
    fill('sim-pnl', c.usd_suppressed ? [el('p', 'note', c.usd_suppression === 'complementary' ?
      'Withheld (complementary suppression): publishing this cohort\'s USD would let a smaller sibling cohort of ' +
      'fewer than ' + doc.usd_min_copy_gate + ' wallets be recovered by subtraction.' :
      'Withheld: fewer than ' + doc.usd_min_copy_gate + ' copy-eligible wallets with finite PnL at every delay in ' +
      'this cohort.')] :
      doc.latencies.map(function (x) {
      var k = latKey(x.ms);
      return bar(latLabel(x.ms), usd(c.copy_pnl_usd[k]) + ' \u00b7 ' + pct(c.pnl_retention_pct[k]) + ' retained',
        c.pnl_retention_pct[k], x.ms === state.l, {l: x.ms});
    }));
    var bandMax = 0;
    doc.rank_bands.forEach(function (b) { bandMax = Math.max(bandMax, cellOf(doc, state.s, b.key).survival_pct_of_wallets[lk] || 0); });
    fill('sim-bands', doc.rank_bands.map(function (b) {
      var bc = cellOf(doc, state.s, b.key);
      return bar(b.key === 'all' ? 'All ranks' : '#' + b.key, int(bc.survivors[lk]) + '/' + int(bc.wallets) + ' \u00b7 ' +
        pct(bc.survival_pct_of_wallets[lk]), bandMax ? 100 * (bc.survival_pct_of_wallets[lk] || 0) / bandMax : 0,
        b.key === state.b, {b: b.key});
    }));
    var secMax = 0;
    doc.sectors.forEach(function (s) { secMax = Math.max(secMax, cellOf(doc, s.key, state.b).survival_pct_of_wallets[lk] || 0); });
    fill('sim-sectors', doc.sectors.map(function (s) {
      var sc = cellOf(doc, s.key, state.b);
      return bar(s.label, int(sc.survivors[lk]) + '/' + int(sc.wallets) + ' \u00b7 ' + pct(sc.survival_pct_of_wallets[lk]) +
        ' \u00b7 ' + pct(sc.share_of_all_survivors_pct[lk]) + ' of all', secMax ? 100 * (sc.survival_pct_of_wallets[lk] || 0) / secMax : 0,
        s.key === state.s, {s: s.key});
    }));
    var traps = [
      bar('Fee flip', int(c.fee_illusion_flips) + '/' + int(c.pre_fee_winners) + ' pre-fee winners \u00b7 ' +
        pct(c.fee_flip_rate_pct), c.fee_flip_rate_pct),
      bar('Rebate share', int(c.rebate_dependent) + '/' + int(c.wallets) + ' \u00b7 ' + pct(c.rebate_share_pct),
        c.rebate_share_pct)
    ];
    doc.half_life_buckets.forEach(function (h) {
      var n = c.half_life_buckets[h.key];
      traps.push(bar('Half-life ' + h.label, int(n) + '/' + int(c.copy_gate) + ' eligible',
        c.copy_gate ? 100 * n / c.copy_gate : 0));
    });
    fill('sim-traps', traps);

    $('sim-mailto').setAttribute('href', mailtoUrl(doc, state));
    $('sim-issue').setAttribute('href', issueUrl(doc, state));
    $('sim-quote').textContent = quoteText(doc, state);
    $('sim-status').textContent = '';
  }

  function status(msg) { $('sim-status').textContent = msg; }
  function copyQuote() {
    var text = quoteText(doc, state);
    function fallback() {
      try {
        var range = document.createRange();
        range.selectNodeContents($('sim-quote'));
        var sel = root.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        var ok = document.execCommand('copy');
        sel.removeAllRanges();
        status(ok ? 'Quote request copied. Paste it into an email to ' + doc.contact.email + '.' :
          'Copy blocked by the browser: select the text below manually.');
      } catch (e) { status('Copy blocked by the browser: select the text below manually.'); }
    }
    if (root.navigator && root.navigator.clipboard && root.navigator.clipboard.writeText) {
      root.navigator.clipboard.writeText(text).then(function () {
        status('Quote request copied. Paste it into an email to ' + doc.contact.email + '.');
      }, fallback);
    } else { fallback(); }
  }
  function downloadCsv() {
    var entry = doc.csv[state.s];
    var blob = new Blob([entry.text], {type: 'text/csv;charset=utf-8'});
    var url = URL.createObjectURL(blob);
    var a = el('a');
    a.href = url;
    a.download = entry.filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    status('Downloaded ' + entry.filename + ' (' + doc.rank_bands.length + ' rank bands).');
  }

  function boot() {
    doc = JSON.parse($('sim-data').textContent);
    $('sim-sector').addEventListener('change', function (e) { go({s: e.target.value}); });
    $('sim-band').addEventListener('change', function (e) { go({b: e.target.value}); });
    $('sim-lat').addEventListener('change', function (e) { go({l: Number(e.target.value)}); });
    Array.prototype.forEach.call(document.querySelectorAll('.sim-lat-btn'), function (b) {
      b.addEventListener('click', function () { go({l: Number(b.getAttribute('data-lat'))}); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('.sim-jump'), function (b) {
      b.addEventListener('click', function () {
        root.location.hash = b.getAttribute('data-sim');
        $('sim-summary').scrollIntoView({behavior: 'smooth', block: 'start'});
      });
    });
    $('sim-compare').addEventListener('click', function () { go({b: state.b === '1-200' ? '201+' : '1-200'}); });
    $('sim-csv').addEventListener('click', downloadCsv);
    $('sim-copy-quote').addEventListener('click', copyQuote);
    root.addEventListener('hashchange', render);
    render();
  }
  if (document.readyState === 'loading') { document.addEventListener('DOMContentLoaded', boot); } else { boot(); }
})(typeof window !== 'undefined' ? window : this);
