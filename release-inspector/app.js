/* Release Inspector: 100% client-side and field-free (no text inputs, by design). Pasted targets never leave this
   tab unless you click a CTA; the only request is a same-origin GET of inspector-index.json. Every node is built with
   createElement + textContent. The pure core (prepare / classifyToken / analyze) mirrors
   release_inspector_page_builder.py byte-for-byte and is exported for its node parity test. */
(function () {
  'use strict';

  var INDEX_SCHEMA = 'storefront-release-inspector-index/v1';
  var EXPECTED = {b2b_index_total: 1059, b2b_baseline: 872, b2b_fresh: 56, b2b_sec_infra: 58,
                  b2b_web3_fintech: 73, poly_markets: 200, poly_baseline: 50, poly_expansion: 75, poly_q1_2027: 75,
                  poly_severe_cliffs: 149};
  var MODES = ['auto', 'b2b', 'poly'];
  var SALT_RE = /^[0-9a-z-]{1,64}$/;
  var SPLIT_RE = /[ \t\r\n\f\v,;]+/;
  var ASCII_TOKEN_RE = /^[\x21-\x7e]+$/;
  // V27-02: wallet-like tokens (EVM 40-hex after 0x, base58 runs) are rejected and never echoed anywhere.
  var WALLET_RES = [/0x[0-9a-fA-F]{40}/, /[1-9A-HJ-NP-Za-km-z]{32,}/];
  var WRAP_RE = /^[<>"'()\[\]]+|[<>"'()\[\]]+$/g;
  var SCHEME_RE = /^[a-z][a-z0-9+.\-]*:\/\//;
  var HOST_END_RE = /[\/?#]/;
  var QUERY_RE = /[?#]/;
  var PORT_RE = /:[0-9]{1,5}$/;
  var DOMAIN_RE = /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  var SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,118}[a-z0-9])?$/;
  var DIGITS_RE = /^[0-9]+$/;
  var MAX_FILE_BYTES = 262144;
  var MAX_HASH_CHARS = 8192;
  var K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];

  // ------------------------------------------------------------ primitives

  function InspectorError(message) { this.message = message; }

  function utf8(str) {
    var out = [], i, c, d;
    for (i = 0; i < str.length; i++) {
      c = str.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        d = str.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; }
      }
      if (c < 0x80) { out.push(c); }
      else if (c < 0x800) { out.push(0xc0 | (c >> 6), 0x80 | (c & 63)); }
      else if (c < 0x10000) { out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63)); }
      else { out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63)); }
    }
    return out;
  }

  function ror(x, n) { return (x >>> n) | (x << (32 - n)); }

  // Synchronous SHA-256 so hashing also works where crypto.subtle is unavailable.
  function sha256Hex(str) {
    var m = utf8(str), len = m.length, i, j, w = new Array(64), out = '';
    var hi = Math.floor(len / 0x20000000), lo = (len * 8) >>> 0;
    var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    m.push(0x80);
    while (m.length % 64 !== 56) { m.push(0); }
    m.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255,
           (lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255);
    for (i = 0; i < m.length; i += 64) {
      for (j = 0; j < 16; j++) {
        w[j] = (m[i + 4 * j] << 24) | (m[i + 4 * j + 1] << 16) | (m[i + 4 * j + 2] << 8) | m[i + 4 * j + 3];
      }
      for (j = 16; j < 64; j++) {
        var s0 = ror(w[j - 15], 7) ^ ror(w[j - 15], 18) ^ (w[j - 15] >>> 3);
        var s1 = ror(w[j - 2], 17) ^ ror(w[j - 2], 19) ^ (w[j - 2] >>> 10);
        w[j] = (w[j - 16] + s0 + w[j - 7] + s1) | 0;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (j = 0; j < 64; j++) {
        var t1 = (h + (ror(e, 6) ^ ror(e, 11) ^ ror(e, 25)) + ((e & f) ^ (~e & g)) + K[j] + w[j]) | 0;
        var t2 = ((ror(a, 2) ^ ror(a, 13) ^ ror(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
      H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
    }
    for (i = 0; i < 8; i++) { out += ('00000000' + (H[i] >>> 0).toString(16)).slice(-8); }
    return out;
  }

  function own(map, key) { return Object.prototype.hasOwnProperty.call(map, key); }

  function zip(cols, row) {
    var o = {};
    for (var i = 0; i < cols.length; i++) { o[cols[i]] = row[i]; }
    return o;
  }

  function enc(v) { return encodeURIComponent(v); }

  function canon(v) {
    if (Array.isArray(v)) { return v.map(canon); }
    if (v !== null && typeof v === 'object') {
      var o = {};
      Object.keys(v).sort().forEach(function (k) { o[k] = canon(v[k]); });
      return o;
    }
    return v;
  }

  function jsonText(obj) { return JSON.stringify(canon(obj), null, 2); }

  function sum(map) {
    var n = 0;
    Object.keys(map).forEach(function (k) { n += map[k]; });
    return n;
  }

  // ------------------------------------------------------------ index

  function prepare(raw) {
    var idx = {raw: raw, b2b: Object.create(null), poly: Object.create(null), byRank: Object.create(null),
               markets: [], stop: Object.create(null), tlds: Object.create(null), blocked: Object.create(null),
               quadOrder: []};
    var t, severe = 0;
    if (!raw || raw.schema !== INDEX_SCHEMA || !raw.b2b || !raw.poly || !raw.totals) {
      throw new InspectorError('Unknown index schema; refusing to match.');
    }
    raw.b2b.rows.forEach(function (r) { idx.b2b[r[0]] = zip(raw.b2b.columns, r); });
    raw.poly.rows.forEach(function (r) {
      var m = zip(raw.poly.columns, r);
      m.kwset = Object.create(null);
      m.kw.split(' ').forEach(function (w) { if (w) { m.kwset[w] = true; } });
      idx.poly[m.slug] = m;
      idx.byRank[m.rank] = m;
      idx.markets.push(m);
      if (m.tier === 'SEVERE_CLIFF') { severe += 1; }
    });
    raw.stopwords.forEach(function (w) { idx.stop[w] = true; });
    raw.reserved_tlds.forEach(function (w) { idx.tlds[w] = true; });
    raw.b2b_non_orderable.forEach(function (w) { idx.blocked[w] = true; });
    raw.quadrants.forEach(function (q) { idx.quadOrder.push(q[0]); });
    t = raw.totals;
    // Fail closed on a drifted or truncated index.
    if (t.b2b_index_total !== EXPECTED.b2b_index_total || t.b2b_baseline !== EXPECTED.b2b_baseline ||
        t.b2b_fresh !== EXPECTED.b2b_fresh || t.b2b_sec_infra !== EXPECTED.b2b_sec_infra ||
        t.b2b_web3_fintech !== EXPECTED.b2b_web3_fintech ||
        t.poly_markets !== EXPECTED.poly_markets || t.poly_baseline !== EXPECTED.poly_baseline ||
        t.poly_expansion !== EXPECTED.poly_expansion || t.poly_q1_2027 !== EXPECTED.poly_q1_2027 ||
        t.poly_severe_cliffs !== EXPECTED.poly_severe_cliffs ||
        Object.keys(idx.b2b).length !== t.b2b_orderable ||
        t.b2b_orderable + raw.b2b_non_orderable.length !== t.b2b_index_total ||
        idx.markets.length !== t.poly_markets || severe !== t.poly_severe_cliffs) {
      throw new InspectorError('Release index totals drifted; refusing to match.');
    }
    return idx;
  }

  // ------------------------------------------------------------ tokens

  function polyUrlSlug(low) {
    var rest = low.replace(SCHEME_RE, ''), hostpart = rest.split(HOST_END_RE)[0], host, segs;
    host = hostpart.slice(hostpart.lastIndexOf('@') + 1).replace(PORT_RE, '');
    if (host.slice(-1) === '.') { host = host.slice(0, -1); }
    if (host.slice(0, 4) === 'www.') { host = host.slice(4); }
    if (host !== 'polymarket.com' && host.slice(-15) !== '.polymarket.com') { return null; }
    segs = rest.slice(hostpart.length).split(QUERY_RE)[0].split('/').filter(function (s) { return s !== ''; });
    // V33-05: bare polymarket.com (without /event/ or /market/ slug path) is a valid B2B company domain.
    if (!segs.length || (segs[0] !== 'event' && segs[0] !== 'market')) { return null; }
    return segs.length >= 2 ? segs[segs.length - 1] : '';
  }

  function normDomain(low) {
    var t = low.replace(SCHEME_RE, '').split(HOST_END_RE)[0];
    t = t.slice(t.lastIndexOf('@') + 1).replace(PORT_RE, '');
    if (t.slice(-1) === '.') { t = t.slice(0, -1); }
    if (t.slice(0, 4) === 'www.') { t = t.slice(4); }
    return DOMAIN_RE.test(t) ? t : null;
  }

  function nonTarget(idx, d) {
    var labels = d.split('.'), hosts = idx.raw.non_target_hosts, i;
    if (own(idx.tlds, labels[labels.length - 1]) || own(idx.blocked, d)) { return true; }
    for (i = 0; i < hosts.length; i++) {
      if (d === hosts[i] || d.slice(-(hosts[i].length + 1)) === '.' + hosts[i]) { return true; }
    }
    return false;
  }

  function classifyToken(idx, tok) {
    var low, slug, dom, n;
    if (!ASCII_TOKEN_RE.test(tok) || tok.length > idx.raw.limits.max_token_chars) { return ['rejected', 'non_ascii_or_too_long']; }
    if (WALLET_RES[0].test(tok) || WALLET_RES[1].test(tok)) { return ['rejected', 'wallet_address']; }
    low = tok.toLowerCase().replace(WRAP_RE, '');
    if (!low) { return ['rejected', 'malformed']; }
    slug = polyUrlSlug(low);
    if (slug !== null) { return SLUG_RE.test(slug) && !DIGITS_RE.test(slug) ? ['poly', slug] : ['rejected', 'malformed']; }
    dom = normDomain(low);
    if (dom !== null) { return nonTarget(idx, dom) ? ['rejected', 'non_target_host'] : ['b2b', dom]; }
    if (DIGITS_RE.test(low)) {
      n = parseInt(low, 10);
      return n >= 1 && n <= idx.markets.length ? ['rank', n] : ['rejected', 'rank_out_of_range'];
    }
    return SLUG_RE.test(low) ? ['poly', low] : ['rejected', 'malformed'];
  }

  // ------------------------------------------------------------ matching

  function lookupB2b(idx, d) {
    var labels = d.split('.'), i, cand;
    if (own(idx.b2b, d)) { return [d, 'exact']; }
    for (i = 1; i < labels.length - 1; i++) {
      cand = labels.slice(i).join('.');
      if (own(idx.b2b, cand)) { return [cand, 'parent']; }
    }
    return [null, 'none'];
  }

  function matchB2b(idx, list) {
    var seen = Object.create(null), matched = [], unmatched = [], rows = [];
    list.forEach(function (d) {
      var hit = lookupB2b(idx, d);
      if (hit[0] === null) { unmatched.push(d); return; }
      rows.push({target: d, domain: hit[0], via: hit[1], row: idx.b2b[hit[0]]});
      if (!seen[hit[0]]) { seen[hit[0]] = true; matched.push(hit[0]); }
    });
    matched.sort();
    unmatched.sort();
    return {matched: matched, unmatched: unmatched, rows: rows, markets: []};
  }

  function matchPoly(idx, list, rejected) {
    var seen = Object.create(null), hits = [], unmatched = [], via = Object.create(null);
    function add(m, how) {
      if (!seen[m.slug]) { seen[m.slug] = true; hits.push(m); via[m.slug] = how; }
    }
    list.forEach(function (c) {
      var kw = c[1], found;
      if (c[0] === 'rank') { add(idx.byRank[kw], 'rank #' + kw); return; }
      if (own(idx.poly, kw)) { add(idx.poly[kw], 'exact slug'); return; }
      if (kw.length < 3 || own(idx.stop, kw)) { rejected.too_generic = (rejected.too_generic || 0) + 1; return; }
      found = idx.markets.filter(function (m) {
        return own(m.kwset, kw) || ('-' + m.slug + '-').indexOf('-' + kw + '-') >= 0 ||
          ('-' + m.event_slug + '-').indexOf('-' + kw + '-') >= 0;
      });
      if (!found.length) { unmatched.push(kw); return; }
      found.forEach(function (m) { add(m, 'keyword "' + kw + '"'); });
    });
    hits.sort(function (a, b) { return a.rank - b.rank; });
    unmatched.sort();
    return {matched: hits.map(function (m) { return m.slug; }), unmatched: unmatched, markets: hits, via: via, rows: []};
  }

  function recommend(idx, mode, m) {
    var R = idx.raw.recommend, total = m.matched.length + m.unmatched.length, counts = {}, best = null, sectors = [];
    if (mode === 'poly') {
      m.markets.forEach(function (x) { if (sectors.indexOf(x.sector) < 0) { sectors.push(x.sector); } });
      if (sectors.length === 1) {
        return {slice: R.poly_sector_prefix + sectors[0], why: 'every matched market sits in the ' + sectors[0] + ' sector'};
      }
      if (sectors.length > 1) {
        return {slice: R.poly_multi_slice, why: 'matched markets span ' + sectors.length + ' sectors (' + sectors.join(', ') + ')'};
      }
      return {slice: R.poly_default_slice, why: '0 markets matched the ' + idx.raw.totals.poly_markets +
              '-cliff index; the 2s-resilient cohort is the closest stocked scope'};
    }
    if (total > R.single_scope_cap) {
      return {slice: R.matrix_slice, why: total + ' targets exceed the ' + R.single_scope_cap +
              '-company cap of the single-scope SKUs, so the expanded ' + idx.raw.totals.b2b_index_total +
              '-domain matrix covers the list'};
    }
    if (!m.matched.length) {
      return {slice: R.b2b_default_slice, why: '0 targets matched the release index; the whole list is quoted as a custom harvest'};
    }
    if (m.matched.every(function (d) { return idx.b2b[d].cohort === R.fresh_cohort; })) {
      return {slice: R.fresh_slice, why: 'every matched domain is in the 56-company fresh live ATS cohort'};
    }
    idx.quadOrder.forEach(function (q) { counts[q] = 0; });
    m.matched.forEach(function (d) { counts[idx.b2b[d].gtm_quadrant] += 1; });
    idx.quadOrder.forEach(function (q) { if (best === null || counts[q] > counts[best]) { best = q; } });
    return {slice: R.quadrant_slice_prefix + best, why: counts[best] + ' of ' + m.matched.length +
            ' matched domains sit in GTM quadrant ' + best};
  }

  // ------------------------------------------------------------ composition

  function compose(idx, mode, m, rec, salt, rejectedCount) {
    var raw = idx.raw, s = raw.slices[rec.slice], sku = s.sku, L = raw.lines, rel = raw.release.tag;
    var price = raw.skus[sku].price_usd, poly = mode === 'poly', matched = m.matched.slice(), unmatched = m.unmatched.slice();
    var total = matched.length + unmatched.length, reasons = [], noPay, fmode, stock, stockLine, digest, ticket, subject, scopeLine;
    var counts, lead, metaLines, body, mail, title, publicOrder, publicOrderRaw, notes, values, issue, embed, order, summary;
    if (unmatched.length > 0) { reasons.push(raw.no_pay_reasons[0]); }
    if (matched.length === 0) { reasons.push(raw.no_pay_reasons[1]); }
    if (s.preview_slice_rows === 0) { reasons.push(raw.no_pay_reasons[2]); }
    // V32-04: any unmatched target (pure or mixed hit+miss) or zero matches is a no-pay custom harvest.
    noPay = reasons.length > 0;
    fmode = noPay ? 'custom_harvest' : 'in_stock';
    stock = noPay ? 'custom_live_harvest' : 'in_stock';
    digest = sha256Hex('{"matched":' + JSON.stringify(matched) + ',"mode":' + JSON.stringify(mode) + ',"salt":' +
                       JSON.stringify(salt) + ',"schema":' + JSON.stringify(raw.cohort_schema) + ',"sku":' +
                       JSON.stringify(sku) + ',"slice":' + JSON.stringify(rec.slice) + ',"unmatched":' +
                       JSON.stringify(unmatched) + '}');
    ticket = 'LM-' + (poly ? 'POLY' : 'B2B') + '-' + digest.slice(0, 10).toUpperCase();
    // V33-03: front-load inquiry intent, SKU, slice and target summary within subject & first 100 body chars,
    // and keep Polymarket / polyedge wording out of B2B mailto bodies.
    subject = [ticket, 'Quote & sample scope', sku, s.scope, 'release ' + rel].join(' | ');
    scopeLine = noPay ? 'Recommended scope: ' + sku + ' - ' + s.label + ' (' + rec.slice + ') | scope ' + s.scope :
      'Recommended scope: ' + sku + ' ($' + price + ' flat) - ' + s.label + ' (' + rec.slice + ') | scope ' + s.scope;
    counts = 'Order targets: ' + total + ' submitted, ' + matched.length + ' matched, ' + unmatched.length +
      ' unmatched custom harvest';
    lead = 'Quote/sample: ' + sku + ' ' + rec.slice + ' (' + total + ': ' + matched.length + ' hit, ' +
      unmatched.length + ' custom)';
    metaLines = poly ? [
      'Order request: ' + raw.order_schema + ' ticket ' + ticket,
      'Source: ' + raw.page_url + ' (in-browser, zero backend) against the GitHub Release ' + rel +
        ' Polymarket index (' + raw.totals.poly_markets + ' Polymarket cliffs), snapshot ' + raw.snapshot_utc
    ] : [
      'Order request: ticket ' + ticket + ' | scope ' + s.scope,
      'Source: ' + raw.page_url + ' (in-browser, zero backend) against the GitHub Release ' + rel +
        ' B2B index (' + raw.totals.b2b_index_total + ' B2B domains), snapshot ' + raw.snapshot_utc
    ];
    // V34 P0-01: explicit Stock-Status custom_live_harvest (no_pay=true, QUOTE_ONLY) on every pure-miss / mixed mailto.
    stockLine = noPay ? 'Stock-Status: custom_live_harvest (no_pay=true, QUOTE_ONLY)' : 'Stock-Status: ' + stock;
    body = [lead]
      .concat(matched.map(function (x) { return raw.prefixes.target + x; }))
      .concat(unmatched.map(function (x) { return raw.prefixes.custom + x; }))
      .concat(metaLines)
      .concat([scopeLine, 'Cohort SHA-256 (salted): ' + digest, 'Cohort salt: ' + salt, counts + ' (all listed above).',
               'Fulfillment mode: ' + fmode, 'No pay: ' + (noPay ? 'true' : 'false'), stockLine,
               noPay ? L.no_pay : L.quote_first, noPay ? L.mail_request_no_pay : L.mail_request_in_stock, L.mail_reply]);
    mail = 'mailto:' + raw.contact.email + '?subject=' + enc(subject) + '&body=' + enc(body.join('\n'));
    title = raw.issue.title_prefix + [ticket, sku, s.scope, 'targets ' + total, 'cohort ' + digest.slice(0, 12)].join(' \u00b7 ');
    // V33-02: embed a zero-target raw order_request/v1 block inside public Issue notes so fetch_github +
    // triage_event always see the canonical no_pay / custom_harvest payload and never fall back to _auto_quote.
    publicOrder = {schema: raw.order_schema, tool_version: raw.tool_version, snapshot_utc: raw.snapshot_utc,
                   mode: poly ? 'poly' : 'b2b', ticket: ticket, cohort_sha256: digest, target_count: total,
                   recommended_sku: sku, recommended_slice: rec.slice, recommended_scope_label: s.label,
                   price_usd: price, matched_domain_count: poly ? 0 : matched.length, matched_domains_sample: [],
                   in_stock_or_custom_no_pay: {status: stock, slice_preview_rows: s.preview_slice_rows,
                                               slice_matched_rows: s.matched_total,
                                               unmatched_targets_custom_live_harvest: unmatched.length,
                                               payment_due_now: false, wallet_connection_required: false},
                   wallet_address_count: 0};
    publicOrderRaw = JSON.stringify(canon(publicOrder));
    notes = ['Release inspector ticket: ' + ticket,
             'Generated in-browser on ' + raw.page_url + ' against the GitHub Release ' + rel + ' index (snapshot ' +
               raw.snapshot_utc + '); ' + L.issue_withheld,
             'Target count: ' + total + ' (matched ' + matched.length + ', custom harvest ' + unmatched.length + ')',
             'Recommended scope: ' + sku + ' - ' + s.scope + ' (' + rec.slice + ')',
             'Cohort SHA-256 (salted): ' + digest,
             'Fulfillment mode: ' + fmode + ' | no_pay: ' + (noPay ? 'true' : 'false') + ' | stock: ' + stock,
             'Order request JSON (public counts only, zero targets):', publicOrderRaw,
             noPay ? L.issue_request_no_pay : L.issue_request_in_stock, L.issue_reply, L.issue_safety];
    values = [raw.issue.template, title, raw.skus[sku].issue_option, rec.slice, raw.issue.order_source, notes.join('\n')];
    issue = raw.issue.base + '?' + raw.issue.params.map(function (k, i) { return k + '=' + enc(values[i]); }).join('&');
    // V32-03: an embedded mailto's Target lines must equal matched_domains_sample exactly.
    embed = !poly && matched.length <= raw.limits.sample_max;
    order = {schema: raw.order_schema, tool_version: raw.tool_version, snapshot_utc: raw.snapshot_utc,
             mode: poly ? 'poly' : 'b2b', ticket: ticket, cohort_sha256: digest, target_count: total,
             recommended_sku: sku, recommended_slice: rec.slice, recommended_scope_label: s.label, price_usd: price,
             matched_domain_count: poly ? 0 : matched.length,
             matched_domains_sample: poly ? [] : matched.slice(0, raw.limits.sample_max),
             in_stock_or_custom_no_pay: {status: stock, slice_preview_rows: s.preview_slice_rows,
                                         slice_matched_rows: s.matched_total,
                                         unmatched_targets_custom_live_harvest: unmatched.length,
                                         payment_due_now: false, wallet_connection_required: false},
             free_demo_bundle_release_v070: canon(raw.free_demo_bundle_release_v070),
             public_github_issue_url: issue, wallet_address_count: 0};
    if (embed) { order.private_email_mailto_url = mail; }
    // V33-04: wrapper_json.order_summary must stay strictly within desk / isr / adr ORDER_SUMMARY_KEYS.
    summary = {ticket: ticket, scope_request_id: s.scope, sku: sku, slice: rec.slice, price_usd: price,
               stock_status: stock, fulfillment_mode: fmode, no_pay: noPay,
               matched_count: poly ? 0 : matched.length, unmatched_count: unmatched.length,
               unmatched_targets: unmatched, payment_due_now: false, wallet_connection_required: false,
               cohort_sha256: digest};
    return {ok: true, mode: mode, matched: matched, unmatched: unmatched, sku: sku, slice: rec.slice, scope: s.scope,
            why: rec.why, label: s.label, price: price, no_pay: noPay, no_pay_reasons: reasons, fulfillment_mode: fmode,
            stock_status: stock, digest: digest, ticket: ticket, subject: subject, title: title, mail: mail,
            issue: issue, embed_mailto: embed, order: order, summary: summary, order_json: jsonText(order),
            summary_json: jsonText(summary), wrapper_json: jsonText({order_request: order, order_summary: summary}),
            preview_slice_rows: s.preview_slice_rows, matched_total: s.matched_total};
  }

  function analyze(idx, text, mode, salt) {
    var L = idx.raw.limits, rejected = Object.create(null), b2b = [], poly = [], seen = Object.create(null);
    var toks, resolved, m, total, base, out;
    if (MODES.indexOf(mode) < 0 || !SALT_RE.test(salt)) { throw new InspectorError('analyze needs a known mode and salt.'); }
    text = String(text);
    base = {ok: false, mode: mode, rejected: rejected, rejected_count: 0, skipped_count: 0, truncated: false};
    if (text.length > L.max_input_chars) { base.error = 'too_large'; return base; }
    toks = text.split(SPLIT_RE).filter(function (t) { return t !== ''; });
    toks.slice(0, L.max_tokens).forEach(function (tok) {
      var c = classifyToken(idx, tok), key;
      if (c[0] === 'rejected') { rejected[c[1]] = (rejected[c[1]] || 0) + 1; return; }
      key = c[0] + ':' + c[1];
      if (seen[key]) { return; }
      seen[key] = true;
      if (c[0] === 'b2b') { b2b.push(c[1]); } else { poly.push(c); }
    });
    resolved = mode !== 'auto' ? mode : (poly.length > b2b.length ? 'poly' : 'b2b');
    m = resolved === 'b2b' ? matchB2b(idx, b2b) : matchPoly(idx, poly, rejected);
    base.mode = resolved;
    base.rejected_count = sum(rejected);
    base.skipped_count = resolved === 'b2b' ? poly.length : b2b.length;
    base.truncated = toks.length > L.max_tokens;
    base.token_count = toks.length;
    total = m.matched.length + m.unmatched.length;
    if (total === 0) { base.error = 'no_targets'; return base; }
    if (total > L.max_targets) { base.error = 'too_many_targets'; base.target_count = total; return base; }
    out = compose(idx, resolved, m, recommend(idx, resolved, m), salt, base.rejected_count);
    Object.keys(out).forEach(function (k) { base[k] = out[k]; });
    base.rows = m.rows;
    base.markets = m.markets;
    base.via = m.via || null;
    return base;
  }

  var api = {prepare: prepare, classifyToken: classifyToken, analyze: analyze, sha256Hex: sha256Hex,
             InspectorError: InspectorError};
  if (typeof module === 'object' && module && module.exports) { module.exports = api; return; }
  if (typeof document === 'undefined') { return; }

  // ------------------------------------------------------------ browser UI (DOM APIs + textContent only)

  function boot() {
    var doc = document, win = window, nav = win.navigator;
    var state = {idx: null, text: '', origin: '', mode: 'auto', salt: newSalt(), result: null};
    var statusEl = $('status');

    function $(id) { return doc.getElementById(id); }

    function newSalt() {
      var a = new Uint32Array(2), c = win.crypto || win.msCrypto;
      c.getRandomValues(a);
      return ('00000000' + a[0].toString(16)).slice(-8) + '-' + ('00000000' + a[1].toString(16)).slice(-8);
    }

    function el(tag, text, cls) {
      var n = doc.createElement(tag);
      if (text !== undefined && text !== null) { n.textContent = String(text); }
      if (cls) { n.className = cls; }
      return n;
    }

    function clear(node) { while (node.firstChild) { node.removeChild(node.firstChild); } }

    function say(node, msg, isErr) { node.textContent = msg; node.className = isErr ? 'status error' : 'status'; }

    function fmt(v) { return typeof v === 'number' ? v.toFixed(1) : '-'; }

    function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }

    function setText(text, origin) {
      if (!state.idx) { say(statusEl, 'The release index is still loading; try again in a second.', true); return; }
      state.text = String(text || '');
      state.origin = origin;
      run();
    }

    function setMode(mode) {
      state.mode = mode;
      MODES.forEach(function (k) { $('mode-' + k).setAttribute('aria-pressed', k === mode ? 'true' : 'false'); });
      if (state.text) { run(); }
    }

    function stat(list, value, label) {
      var li = el('li');
      li.appendChild(el('b', value));
      li.appendChild(doc.createTextNode(label));
      list.appendChild(li);
    }

    function row(tr, cells, numeric) {
      cells.forEach(function (c, i) {
        var td = el('td');
        if (c !== null && typeof c === 'object' && c.nodeType) { td.appendChild(c); } else { td.textContent = String(c); }
        if (numeric && numeric.indexOf(i) >= 0) { td.className = 'num'; }
        tr.appendChild(td);
      });
    }

    function head(cols) {
      var thead = $('matched-head'), tr = el('tr');
      clear(thead);
      cols.forEach(function (c) { tr.appendChild(el('th', c)); });
      thead.appendChild(tr);
    }

    function adsText(n) { return n === null ? 'not probed' : (n === 0 ? '0 (verified zero)' : String(n)); }

    function quadLabel(q) {
      var hit = state.idx.raw.quadrants.filter(function (x) { return x[0] === q; })[0];
      return hit ? hit[1] : q;
    }

    function renderMatched(r) {
      var body = $('matched-body'), raw = state.idx.raw;
      clear(body);
      if (r.mode === 'b2b') {
        head(['Your target', 'Index domain', 'Cohort', 'ATS platform', 'Open roles', 'Paid-search ads', 'GTM quadrant']);
        r.rows.forEach(function (x) {
          var tr = el('tr');
          row(tr, [x.target, x.domain + (x.via === 'parent' ? ' (parent domain)' : ''),
                   raw.cohort_labels[x.row.cohort] || x.row.cohort, x.row.ats_platform || 'no public board',
                   x.row.open_roles, adsText(x.row.ads_creatives), quadLabel(x.row.gtm_quadrant)], [4]);
          body.appendChild(tr);
        });
      } else {
        head(['Rank', 'Market', 'Sector', 'Spread (bps)', '$5k sweep slippage (bps)', 'Drag 500ms (bps)',
              'Drag 2000ms (bps)', '500ms\u21922000ms drag (bps)', 'Severity tier', 'Matched via']);
        r.markets.forEach(function (mk) {
          var tr = el('tr'), cell = el('span'), tier = el('span', mk.tier, mk.tier === 'SEVERE_CLIFF' ? 'tier severe' : 'tier');
          cell.appendChild(el('code', mk.slug));
          cell.appendChild(el('span', mk.question, 'q'));
          row(tr, [mk.rank, cell, raw.sector_labels[mk.sector] || mk.sector, fmt(mk.spread_bps),
                   fmt(mk.sweep_5k_slippage_bps), fmt(mk.drag_500ms_bps), fmt(mk.drag_2000ms_bps),
                   '+' + fmt(mk.drag_delta_bps), tier, r.via[mk.slug]], [0, 3, 4, 5, 6, 7]);
          body.appendChild(tr);
        });
      }
      $('matched-empty').hidden = r.matched.length > 0;
      $('matched-table').hidden = r.matched.length === 0;
    }

    function renderScope(r) {
      var dl = $('scope');
      clear(dl);
      [['Recommended SKU', r.sku + (r.no_pay ? '' : ' ($' + r.price + ' flat, quote first)')],
       ['Slice', r.slice + ' \u2014 ' + r.label],
       ['Scope code', r.scope],
       ['Why this scope', r.why],
       ['Slice stock', r.preview_slice_rows + ' preview rows / ' + r.matched_total + ' matched rows'],
       ['Fulfillment', 'fulfillment_mode=' + r.fulfillment_mode + ' \u00b7 no_pay=' + r.no_pay],
       ['Ticket', r.ticket]].forEach(function (p) {
        dl.appendChild(el('dt', p[0]));
        dl.appendChild(el('dd', p[1]));
      });
    }

    function hideResults() {
      $('results').hidden = true;
      $('cta').hidden = true;
      state.result = null;
    }

    function run() {
      var r, raw = state.idx.raw, notes = [], reasons, list, badge, stats;
      try {
        r = analyze(state.idx, state.text, state.mode, state.salt);
      } catch (e) {
        say(statusEl, e && e.message ? e.message : 'Could not analyze this list.', true);
        hideResults();
        return;
      }
      $('input-echo').textContent = 'Received ' + plural(r.token_count || 0, 'token') + ' via ' + state.origin +
        '. Nothing left this tab.';
      reasons = Object.keys(r.rejected).map(function (k) { return k.replace(/_/g, ' ') + ' ' + r.rejected[k]; });
      if (r.rejected_count) { notes.push(plural(r.rejected_count, 'token') + ' rejected and never echoed (' + reasons.join(', ') + ').'); }
      if (r.skipped_count) {
        notes.push(plural(r.skipped_count, 'token') + ' look like ' + (r.mode === 'b2b' ? 'Polymarket markets' : 'B2B domains') +
          ' and were left out; switch "Match as" to inspect them.');
      }
      if (r.truncated) { notes.push('Only the first ' + raw.limits.max_tokens + ' tokens were read.'); }
      $('rejected-note').textContent = notes.join(' ');
      if (!r.ok) {
        say(statusEl, r.error === 'too_many_targets' ? r.target_count + ' unique targets: the in-browser inspector takes 1-' +
            raw.limits.max_targets + '. Split the list or run Gist #29 offline.' : (r.error === 'too_large' ?
            'That paste is too large; keep it under ' + raw.limits.max_input_chars + ' characters.' :
            'No valid target found. Paste domains, Polymarket slugs, keywords or ranks 1-' + raw.totals.poly_markets + '.'), true);
        $('results').hidden = false;
        $('cta').hidden = true;
        clear($('stats'));
        $('due-badge').textContent = '';
        clear($('matched-body'));
        clear($('unmatched-list'));
        state.result = null;
        return;
      }
      state.result = r;
      say(statusEl, (r.mode === 'b2b' ? 'B2B mode' : 'Polymarket mode') + ': ' + r.matched.length + ' in stock, ' +
          r.unmatched.length + ' custom harvest.', false);
      stats = $('stats');
      clear(stats);
      stat(stats, r.matched.length + r.unmatched.length, ' valid targets');
      stat(stats, r.matched.length, r.mode === 'b2b' ? ' in-stock domains' : ' in-stock markets');
      stat(stats, r.unmatched.length, ' custom harvest');
      stat(stats, r.rejected_count, ' rejected');
      badge = $('due-badge');
      badge.textContent = r.no_pay ? raw.due_now.no_pay :
        'In stock \u2014 flat $' + r.price + ' ' + r.sku + ' quote after scope confirmation; nothing is due now';
      badge.className = r.no_pay ? 'badge harvest' : 'badge';
      renderMatched(r);
      list = $('unmatched-list');
      clear(list);
      r.unmatched.forEach(function (u) { list.appendChild(el('li', u)); });
      $('unmatched-empty').hidden = r.unmatched.length > 0;
      renderScope(r);
      $('cta-issue').setAttribute('href', r.issue);
      $('cta-mail').setAttribute('href', r.mail);
      $('order-json').textContent = r.order_json;
      $('wrapper-json').textContent = r.wrapper_json;
      $('cta-status').textContent = '';
      $('results').hidden = false;
      $('cta').hidden = false;
    }

    function selectNode(node) {
      var range = doc.createRange(), sel = win.getSelection();
      range.selectNodeContents(node);
      sel.removeAllRanges();
      sel.addRange(range);
    }

    function copyFrom(node, statusNode, okMsg) {
      var text = node.textContent;
      function fallback() {
        selectNode(node);
        var ok = false;
        try { ok = doc.execCommand('copy'); } catch (e) { ok = false; }
        say(statusNode, ok ? okMsg : 'Selected: press Ctrl/\u2318 + C to copy.', !ok);
      }
      if (!text) { return; }
      if (nav.clipboard && nav.clipboard.writeText) {
        nav.clipboard.writeText(text).then(function () { say(statusNode, okMsg, false); }, fallback);
      } else {
        fallback();
      }
    }

    function readHash() {
      var h = String(win.location.hash || '').slice(1, MAX_HASH_CHARS + 1), text = null, mode = null;
      h.split('&').forEach(function (part) {
        var eq = part.indexOf('='), key = eq < 0 ? part : part.slice(0, eq), val = eq < 0 ? '' : part.slice(eq + 1);
        try { val = decodeURIComponent(val.replace(/\+/g, ' ')); } catch (e) { val = ''; }
        if (key === 'targets') { text = val; }
        if (key === 'mode' && MODES.indexOf(val) >= 0) { mode = val; }
      });
      if (mode) { setMode(mode); }
      if (text) { setText(text, 'the #targets= link'); }
    }

    MODES.forEach(function (k) { $('mode-' + k).addEventListener('click', function () { setMode(k); }); });
    $('btn-example-b2b').addEventListener('click', function () { setMode('auto'); setText(state.idx ? state.idx.raw.examples.b2b : '', 'the B2B example'); });
    $('btn-example-poly').addEventListener('click', function () { setMode('auto'); setText(state.idx ? state.idx.raw.examples.poly : '', 'the Polymarket example'); });
    $('btn-clear').addEventListener('click', function () {
      state.text = '';
      $('input-echo').textContent = '';
      $('rejected-note').textContent = '';
      hideResults();
      say(statusEl, 'Cleared. Paste a new list.', false);
    });
    $('btn-paste').addEventListener('click', function () {
      if (!(nav.clipboard && nav.clipboard.readText)) {
        say(statusEl, 'Clipboard read is unavailable here: press Ctrl/\u2318 + V on this page instead.', true);
        return;
      }
      nav.clipboard.readText().then(function (t) { setText(t, 'the clipboard'); }, function () {
        say(statusEl, 'Clipboard read was blocked: press Ctrl/\u2318 + V on this page instead.', true);
      });
    });
    doc.addEventListener('paste', function (e) {
      var data = e.clipboardData, t = data && data.getData ? (data.getData('text/plain') || data.getData('text')) : '';
      if (t) { e.preventDefault(); setText(t, 'paste'); }
    });
    var zone = $('drop-zone');
    zone.addEventListener('dragover', function (e) { e.preventDefault(); zone.classList.add('over'); });
    zone.addEventListener('dragleave', function () { zone.classList.remove('over'); });
    zone.addEventListener('drop', function (e) {
      var dt = e.dataTransfer, f, reader;
      e.preventDefault();
      zone.classList.remove('over');
      if (!dt) { return; }
      if (dt.files && dt.files.length) {
        f = dt.files[0];
        if (f.size > MAX_FILE_BYTES) { say(statusEl, 'That file is larger than 256 KB; drop a shorter list.', true); return; }
        reader = new FileReader();
        reader.addEventListener('load', function () { setText(String(reader.result || ''), 'a dropped file'); });
        reader.readAsText(f);
        return;
      }
      setText(dt.getData('text/plain') || dt.getData('text'), 'drag and drop');
    });
    $('cta-copy').addEventListener('click', function () {
      copyFrom($('order-json'), $('cta-status'), 'Copied the ' + (state.idx ? state.idx.raw.order_schema : '') +
               ' JSON: paste it into the Issue "Order Request JSON" field or your email.');
    });
    $('cta-copy-wrapper').addEventListener('click', function () {
      copyFrom($('wrapper-json'), $('cta-status'), 'Copied the order + V32-04 order_summary document.');
    });
    Array.prototype.forEach.call(doc.querySelectorAll('button.copy-cmd'), function (btn) {
      btn.addEventListener('click', function () {
        var target = $(btn.getAttribute('data-copy'));
        if (target) { copyFrom(target, statusEl, 'Verification command copied: paste it into a terminal.'); }
      });
    });
    win.addEventListener('hashchange', function () { if (state.idx) { readHash(); } });

    fetch('inspector-index.json', {credentials: 'same-origin'}).then(function (resp) {
      if (!resp.ok) { throw new InspectorError('HTTP ' + resp.status); }
      return resp.json();
    }).then(function (raw) {
      var t;
      state.idx = prepare(raw);
      t = raw.totals;
      say(statusEl, 'Release ' + raw.release.tag + ' index ready: ' + t.b2b_index_total + ' B2B domains and ' +
          t.poly_markets + ' Polymarket cliffs, matched locally. Paste your list.', false);
      readHash();
    }).catch(function (e) {
      say(statusEl, 'Could not load the release index (' + (e && e.message ? e.message : 'unknown error') + ').', true);
    });
  }

  boot();
})();
