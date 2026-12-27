/* Open Schema, SQL DDL & Live DuckDB/JSON Feed Hub client (select + button + link only). */
(function (root) {
  'use strict';
  var DATA_URL = 'schema-registry.json';
  var HASH_PREFIX = '#schema=';
  // Pinned recipients: schema-registry.json can never redirect a buyer to another inbox or repository.
  var CONTACT_EMAIL = 'tibo95271@gmail.com';
  var ISSUE_BASE = 'https://github.com/tibo-official/polyedge-audit/issues/new';
  var ISSUE_TEMPLATE = 'sample-quote-request.yml';
  var ISSUE_TITLE_PREFIX = '[Sample & Quote]: ';
  var CHECKOUT_BASE = '../checkout/';
  var ISSUE_SKU_FOR = {
    'POLY-AUDIT-50': 'POLY-AUDIT-50 ($49 flat \u2014 up to 50 Polymarket wallets, 32-col CSV + JSONL)',
    'ATS-SNAPSHOT-25': 'ATS-SNAPSHOT-25 ($39 flat \u2014 up to 25 company job boards, 15-col CSV + JSONL)',
    'ADS-RADAR-25': 'ADS-RADAR-25 ($59 flat \u2014 up to 25 Google Ads Transparency domains, 13-col CSV + JSONL)',
    'B2B-INTENT-25': 'B2B-INTENT-25 ($59 flat \u2014 up to 25 dual ATS + US Paid Search Ads domains, 22-col CSV + JSONL)',
    'B2B-INTENT-MATRIX': 'B2B-INTENT-MATRIX ($149 flat \u2014 full 872-domain verified ATS + US Paid Search Ads matrix, CSV + JSONL)'
  };
  // Exact registered public sample CSV filenames only (rejects unregistered .csv and all .json paths).
  var ALLOWED_SAMPLE_FILES = {
    'poly-audit-50-sample.csv': true,
    'ats-snapshot-25-sample.csv': true,
    'ads-radar-25-sample.csv': true,
    'b2b-verified-coverage.csv': true
  };
  var SAMPLE_REL_PREFIX = '../samples/';
  var SAMPLE_URL_PREFIX = 'https://tibo-official.github.io/samples/';
  var DIM_LABEL = {
    sector: 'Sector',
    cohort: 'Cohort',
    platform: 'ATS platform',
    quadrant: 'GTM quadrant',
    catalog: 'Catalog scope'
  };
  var TICKET_RE = /^INQ-SELF-(?:POLY-AUDIT-50|ATS-SNAPSHOT-25|ADS-RADAR-25|B2B-INTENT-25|B2B-INTENT-MATRIX)-[A-Z0-9]+(?:-[A-Z0-9]+)*-[0-9A-F]{8}$/;
  var MAIL_REPLY_LINE = 'Reply channel: private email. Please send the quote by private email reply only; no GitHub account or handle needed.';
  var ISSUE_REPLY_LINE = 'Reply channel: public GitHub Issue. The quote reply will be posted on this public GitHub Issue thread, visible to anyone.';
  var has = function (o, k) { return Object.prototype.hasOwnProperty.call(o, k); };

  function enc(v) { return encodeURIComponent(String(v)); }

  function isAllowedSamplePath(href) {
    if (typeof href !== 'string') { return false; }
    if (href.indexOf(SAMPLE_REL_PREFIX) === 0) {
      return has(ALLOWED_SAMPLE_FILES, href.slice(SAMPLE_REL_PREFIX.length));
    }
    if (href.indexOf(SAMPLE_URL_PREFIX) === 0) {
      return has(ALLOWED_SAMPLE_FILES, href.slice(SAMPLE_URL_PREFIX.length));
    }
    return false;
  }

  function safeSampleHref(href) {
    return isAllowedSamplePath(href) ? href : null;
  }

  function subjectSafe(text) {
    var out = String(text).replace(/google ads/gi, 'US Paid Search Ads');
    if (/google/i.test(out.normalize ? out.normalize('NFKC') : out)) {
      throw new Error('subject/title names a filtered brand');
    }
    return out;
  }

  function scopeLabel(slice) {
    return (DIM_LABEL[slice.dimension] || slice.dimension) + ' = ' + slice.label;
  }

  function buildRequestText(slice, snapshot) {
    var lines = [
      'Self-serve scope ticket: ' + slice.ticket_request_id,
      'SKU: ' + slice.sku,
      'Scope: ' + scopeLabel(slice) + ' (' + slice.id + ')'
    ];
    if (slice.dimension === 'sector') {
      lines.push('Sectors: ' + slice.value);
    }
    if (slice.cohort_marker) {
      lines.push('Cohort marker: ' + slice.cohort_marker);
    }
    lines.push('Catalog snapshot (UTC): ' + snapshot);
    if (slice.source === 'catalog' || typeof slice.public_sample_csv_rows === 'number') {
      var pRows = typeof slice.preview_slice_rows === 'number' ? slice.preview_slice_rows : slice.row_count;
      var pSha = slice.preview_rows_sha256 || slice.rows_sha256;
      var cRows = typeof slice.public_sample_csv_rows === 'number' ? slice.public_sample_csv_rows : slice.row_count;
      var cSha = slice.public_sample_csv_sha256 || slice.rows_sha256;
      var uRows = typeof slice.catalog_universe_rows === 'number' ? slice.catalog_universe_rows : slice.matched_total;
      var uUnit = slice.catalog_universe_unit || (slice.sku === 'ADS-RADAR-25' ? 'Field-14 active ad domains' : 'verified B2B domains');
      lines.push('Row counts: preview_slice_rows=' + pRows + '; public_sample_csv_rows=' + cRows +
        '; catalog_universe_rows=' + uRows + ' (' + uUnit + ')');
      lines.push('Digests (first 16 hex): preview_rows_sha256=' + pSha.slice(0, 16) +
        ' (preview rows only); public_sample_csv_sha256=' + cSha.slice(0, 16) + ' (full public sample CSV file bytes)');
    } else {
      lines.push('Row counts: preview_slice_rows=' + slice.row_count + '; slice_matched_rows=' + slice.matched_total);
      lines.push('Digests (first 16 hex): preview_rows_sha256=' + slice.rows_sha256.slice(0, 16) + ' (preview rows only)');
    }
    lines.push('Deep link: ' + (slice.checkout_hash
      ? ('https://tibo-official.github.io/checkout/' + slice.checkout_hash)
      : ('https://tibo-official.github.io/schema/#schema=sku:' + slice.sku + ';target:duckdb;slice:' + slice.id)));
    lines.push(slice.row_count > 0
      ? 'Request: please quote the full slice delivery for this ticket.'
      : 'Request: 0 precomputed rows in this slice; please quote a custom live harvest for this ticket.');
    lines.push(MAIL_REPLY_LINE);
    return lines.join('\n');
  }

  function buildIssueTargets(slice, snapshot) {
    var lines = buildRequestText(slice, snapshot).split('\n');
    if (lines.length && lines[lines.length - 1] === MAIL_REPLY_LINE) {
      lines.pop();
    }
    var cohort = slice.sku === 'POLY-AUDIT-50' ? 'wallet' : 'domain';
    lines.push(ISSUE_REPLY_LINE);
    lines.push('Private alternative: for private ' + cohort + ' cohorts, switch to mailto:' + CONTACT_EMAIL + ' instead of this public Issue.');
    return lines.join('\n');
  }

  function buildMailSubject(slice) {
    var parts = [slice.ticket_request_id, 'Private quote', slice.sku, slice.scope];
    if (slice.cohort_marker) { parts.push(slice.cohort_marker); }
    parts.push(scopeLabel(slice));
    return subjectSafe(parts.join(' | '));
  }

  function buildIssueTitle(slice) {
    var parts = [ISSUE_TITLE_PREFIX + slice.ticket_request_id, slice.sku, slice.scope];
    if (slice.cohort_marker) { parts.push(slice.cohort_marker); }
    parts.push(scopeLabel(slice));
    if (slice.dimension === 'sector') { parts.push('sectors=' + slice.value); }
    return subjectSafe(parts.join(' \u00b7 '));
  }

  function buildLinks(skuCode, slice, snapshot) {
    if (!slice || !has(ISSUE_SKU_FOR, skuCode) || slice.sku !== skuCode || !TICKET_RE.test(slice.ticket_request_id)) {
      return null;
    }
    if (slice.ticket_request_id.indexOf('INQ-SELF-' + skuCode + '-') !== 0) {
      return null;
    }
    var body = buildRequestText(slice, snapshot);
    var issueTargets = buildIssueTargets(slice, snapshot);
    var subject = buildMailSubject(slice);
    var title = buildIssueTitle(slice);
    var mailto = 'mailto:' + CONTACT_EMAIL + '?subject=' + enc(subject) + '&body=' + enc(body);
    var issue = ISSUE_BASE + '?template=' + enc(ISSUE_TEMPLATE) + '&title=' + enc(title) +
      '&sku=' + enc(ISSUE_SKU_FOR[skuCode]) + '&targets=' + enc(issueTargets);
    var checkout = slice.checkout_hash ? (CHECKOUT_BASE + slice.checkout_hash) : CHECKOUT_BASE;
    return { body: body, issueTargets: issueTargets, subject: subject, title: title, mailto: mailto, issue: issue, checkout: checkout };
  }

  function parseHash(hash, doc) {
    var st = {
      sku: doc.defaults.sku,
      target: doc.defaults.target,
      slice: doc.defaults.slice
    };
    if (typeof hash !== 'string' || hash.indexOf(HASH_PREFIX) !== 0) { return st; }
    var body;
    try { body = decodeURIComponent(hash.slice(HASH_PREFIX.length)); } catch (err) { return st; }
    var skuMap = {};
    doc.skus.forEach(function (s) { skuMap[s.code] = s; });
    var targetMap = {};
    doc.integration_targets.forEach(function (t) { targetMap[t.id] = t; });
    var explicitSlice = false;
    body.split(';').forEach(function (part) {
      var idx = part.indexOf(':');
      if (idx < 1) { return; }
      var k = part.slice(0, idx);
      var v = part.slice(idx + 1);
      if (k === 'sku' && has(skuMap, v)) { st.sku = v; }
      if (k === 'target' && has(targetMap, v)) { st.target = v; }
      if (k === 'slice' && has(doc.slices, v)) { st.slice = v; explicitSlice = true; }
    });
    var chosenSku = skuMap[st.sku] || doc.skus[0];
    if (!explicitSlice || chosenSku.slice_ids.indexOf(st.slice) === -1) {
      st.slice = chosenSku.default_slice_id;
    }
    return st;
  }

  var api = {
    CONTACT_EMAIL: CONTACT_EMAIL,
    ISSUE_BASE: ISSUE_BASE,
    ISSUE_TEMPLATE: ISSUE_TEMPLATE,
    ISSUE_SKU_FOR: ISSUE_SKU_FOR,
    isAllowedSamplePath: isAllowedSamplePath,
    safeSampleHref: safeSampleHref,
    subjectSafe: subjectSafe,
    buildRequestText: buildRequestText,
    buildLinks: buildLinks,
    parseHash: parseHash
  };
  if (typeof module === 'object' && module && module.exports) { module.exports = Object.freeze(api); }
  if (typeof document === 'undefined') { return; }

  var doc = null;
  var state = null;
  var currentLinks = null;
  var $ = function (id) { return document.getElementById(id); };

  function el(tag, text, cls) {
    var node = document.createElement(tag);
    if (text !== undefined && text !== null) { node.textContent = String(text); }
    if (cls) { node.className = cls; }
    return node;
  }

  function clear(node) { while (node.firstChild) { node.removeChild(node.firstChild); } }

  function status(msg) { $('schema-status').textContent = msg; }

  function findBy(list, key, val) {
    for (var i = 0; i < list.length; i++) {
      if (list[i][key] === val) { return list[i]; }
    }
    return list[0];
  }

  function fillSelect(sel, pairs) {
    clear(sel);
    pairs.forEach(function (p) {
      var opt = document.createElement('option');
      opt.value = p[0];
      opt.textContent = p[1];
      sel.appendChild(opt);
    });
  }

  function renderColumnsTable(sku) {
    var tbody = $('columns-table').tBodies[0];
    clear(tbody);
    var allCols = sku.columns.concat(sku.deep_columns || []);
    allCols.forEach(function (c, i) {
      var tr = el('tr');
      tr.appendChild(el('td', String(i + 1), 'num'));
      var tdName = el('td');
      tdName.appendChild(el('code', c.name));
      tr.appendChild(tdName);
      tr.appendChild(el('td', c.type));
      var tdSql = el('td');
      tdSql.appendChild(el('code', c.sql_type));
      tr.appendChild(tdSql);
      tr.appendChild(el('td', c.json_type));
      tr.appendChild(el('td', c.tier));
      tr.appendChild(el('td', c.in_sample_csv ? 'Yes' : 'Paid bundle'));
      tr.appendChild(el('td', c.description));
      tbody.appendChild(tr);
    });
  }

  function renderParityPills(sku, slice) {
    var csvList = $('sample-csv-cols');
    clear(csvList);
    sku.sample_csv_columns.forEach(function (col) {
      csvList.appendChild(el('code', col, 'col-chip'));
    });
    var sliceList = $('slice-preview-cols');
    clear(sliceList);
    slice.columns.forEach(function (col) {
      sliceList.appendChild(el('code', col, 'col-chip'));
    });
  }

  function render(push) {
    var sku = findBy(doc.skus, 'code', state.sku);
    var target = findBy(doc.integration_targets, 'id', state.target);
    if (sku.slice_ids.indexOf(state.slice) === -1) {
      state.slice = sku.default_slice_id;
    }
    var slice = doc.slices[state.slice] || doc.slices[sku.default_slice_id];
    state.sku = sku.code;
    state.target = target.id;
    state.slice = slice.id;

    $('sku-select').value = sku.code;
    $('target-select').value = target.id;
    fillSelect($('slice-select'), sku.slice_ids.map(function (sid) {
      var sl = doc.slices[sid];
      return [sid, sl.ticket_request_id + ' \u2014 ' + sl.label + ' (' + sl.row_count + '/' + sl.matched_total + ')'];
    }));
    $('slice-select').value = slice.id;

    var scopeTxt = (sku.code === 'B2B-INTENT-MATRIX' && sku.verified_catalog_domains)
      ? ('full ' + sku.verified_catalog_domains + '-domain verified matrix (' +
        sku.public_listed_domains + ' publicly listed; validator cap ' + sku.max_targets + ')')
      : ('up to ' + sku.max_targets + ' ' + sku.target_unit);
    $('sku-summary').textContent = sku.summary + ' Flat price: $' + sku.price_usd + ' (' + scopeTxt + ').';
    $('kpi-paid-cols').textContent = sku.deep_columns.length
      ? (sku.delivery_column_count + ' core / ' + sku.total_column_count + ' deep')
      : String(sku.delivery_column_count);
    $('kpi-sample-cols').textContent = sku.sample_csv_column_count + ' cols \u00b7 ' + sku.sample_csv_rows + ' rows';
    $('kpi-slice-cols').textContent = slice.columns.length + ' cols \u00b7 ' + slice.row_count + '/' + slice.matched_total + ' rows';
    $('kpi-price').textContent = '$' + sku.price_usd + ' flat';

    $('snippet-title').textContent = sku.code + ' \u2014 ' + target.label;
    $('snippet-desc').textContent = target.description;
    $('code-output').textContent = sku.snippets[target.id] || '';
    $('btn-copy-code').textContent = 'Copy ' + target.label;
    var safeCsvHref = safeSampleHref(sku.sample_csv_url) || safeSampleHref(sku.sample_csv_path);
    var sampleCta = $('sample-csv-cta');
    if (safeCsvHref) {
      sampleCta.setAttribute('href', safeCsvHref);
      sampleCta.textContent = 'Open Live Sample CSV (' + safeCsvHref.split('/').pop() + ')';
    } else {
      sampleCta.removeAttribute('href');
      sampleCta.textContent = 'Live Sample CSV unavailable';
    }

    $('sample-csv-meta').textContent = sku.sample_csv_name + ' (' + sku.sample_csv_column_count + ' exact CSV header columns, ' +
      sku.sample_csv_rows + ' rows, sha256 ' + sku.sample_csv_sha256.slice(0, 16) + ')';
    $('slice-preview-meta').textContent = slice.id + ' (' + slice.columns.length + ' checkout preview columns, ' +
      slice.row_count + ' of ' + slice.matched_total + ' verified rows, sha256 ' + slice.rows_sha256.slice(0, 16) + ')';
    renderParityPills(sku, slice);

    $('columns-meta').textContent = sku.code + ': ' + sku.delivery_column_count + ' core delivery columns' +
      (sku.deep_columns.length ? ' + ' + sku.deep_columns.length + ' Deep Edition columns (' + sku.total_column_count + ' total)' : '') +
      ' \u00b7 primary key: (' + sku.primary_key.join(', ') + ') \u00b7 sample CSV: ' + sku.sample_csv_name + ' (' + sku.sample_csv_column_count + ' cols).';
    renderColumnsTable(sku);

    currentLinks = buildLinks(sku.code, slice, doc.snapshot_utc);
    $('ticket-id').textContent = slice.ticket_request_id;
    $('ticket-note').textContent = sku.ticket_note || ('Verified checkout slice ' + slice.id + ' (' + slice.scope + ') accepted directly by autopilot_deep_router.');
    if (currentLinks) {
      $('cta-mail').setAttribute('href', currentLinks.mailto);
      $('cta-checkout').setAttribute('href', currentLinks.checkout);
      $('cta-issue').setAttribute('href', currentLinks.issue);
      $('cta-issue-sku').textContent = 'Issue Form SKU preselection: ' + ISSUE_SKU_FOR[sku.code];
      $('request-text').textContent = currentLinks.body;
    }

    if (push && root.history && root.history.replaceState) {
      root.history.replaceState(
        null,
        '',
        HASH_PREFIX + 'sku:' + sku.code + ';target:' + target.id + ';slice:' + slice.id
      );
    }
  }

  function copyPre(preId, label) {
    var pre = $(preId);
    var text = pre ? pre.textContent : '';
    function fallback() {
      try {
        var range = document.createRange();
        range.selectNodeContents(pre);
        var sel = root.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        var ok = document.execCommand('copy');
        sel.removeAllRanges();
        status(ok ? label + ' copied to clipboard.' : 'Selected below: press Ctrl/Cmd+C to copy.');
      } catch (err) {
        status('Select and copy the snippet manually.');
      }
    }
    if (root.navigator && root.navigator.clipboard && root.isSecureContext) {
      root.navigator.clipboard.writeText(text).then(function () {
        status(label + ' copied to clipboard.');
      }, fallback);
    } else {
      fallback();
    }
  }

  function wire() {
    $('sku-select').addEventListener('change', function () {
      var sku = findBy(doc.skus, 'code', this.value);
      state.sku = sku.code;
      state.slice = sku.default_slice_id;
      status('');
      render(true);
    });
    $('target-select').addEventListener('change', function () {
      state.target = this.value;
      status('');
      render(true);
    });
    $('slice-select').addEventListener('change', function () {
      if (has(doc.slices, this.value)) {
        state.slice = this.value;
        status('');
        render(true);
      }
    });
    $('btn-copy-code').addEventListener('click', function () {
      var target = findBy(doc.integration_targets, 'id', state.target);
      copyPre('code-output', state.sku + ' ' + target.label);
    });
    $('btn-copy-request').addEventListener('click', function () {
      copyPre('request-text', 'Verified scope ticket request');
    });
    $('cta-mail').addEventListener('click', function () {
      status('Opening your mail app\u2026 nothing happened? Click "Copy Request Text" and email ' + CONTACT_EMAIL + '.');
    });
    root.addEventListener('hashchange', function () {
      state = parseHash(root.location.hash, doc);
      render(false);
    });
  }

  function boot() {
    fetch(DATA_URL, { credentials: 'omit', cache: 'no-cache' }).then(function (r) {
      if (!r.ok) { throw new Error('HTTP ' + r.status); }
      return r.json();
    }).then(function (d) {
      if (!d || d.schema_version !== 1 || !d.skus || !d.slices || !d.integration_targets) {
        throw new Error('unexpected schema-registry.json');
      }
      doc = d;
      fillSelect($('sku-select'), doc.skus.map(function (s) { return [s.code, s.title]; }));
      fillSelect($('target-select'), doc.integration_targets.map(function (t) { return [t.id, t.label]; }));
      state = parseHash(root.location.hash, doc);
      wire();
      render(false);
    }).catch(function () {
      status('Could not load schema-registry.json; static default schema view remains active.');
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})(typeof window !== 'undefined' ? window : this);
