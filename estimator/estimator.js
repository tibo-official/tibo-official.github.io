/* /estimator/ custom quote estimator: pill selectors + prefilled links only (no form fields, same-origin JSON). */
(function (root) {
  "use strict";
  var DATA_URL = "pricing-tiers.json";

  function enc(v) { return encodeURIComponent(String(v)); }

  function railBody(body, rail, defaultLine) {
    return body.split("\n").map(function (ln) {
      return ln === defaultLine ? "Settlement network: " + rail.label : ln;
    }).join("\n");
  }

  function issueBody(body, channels, issueReplyLines) {
    var req = channels.custom_request_lines;
    var lines = body.split("\n").map(function (ln) { return ln === req.email ? req.github_issue : ln; });
    if (lines.length && lines[lines.length - 1] === channels.mail_reply_line) { lines.pop(); }
    return lines.concat(issueReplyLines).join("\n");
  }

  function mailtoUrl(email, subject, body) {
    return "mailto:" + email + "?subject=" + enc(subject) + "&body=" + enc(body);
  }

  function issueUrl(contact, title, skuOption, targets, rail) {
    var v = { template: contact.issue_template, title: title, sku: skuOption, targets: targets,
              network: rail.issue_option };
    return contact.issue_base + "?" + contact.issue_fields.map(function (k) { return k + "=" + enc(v[k]); }).join("&");
  }

  function links(data, slice, sku, req, rail) {
    var body = railBody(req.body, rail, data.default_rail_line);
    return { mail: mailtoUrl(data.contact.email, req.subject, body),
             issue: issueUrl(data.contact, req.title, sku.issue_sku_option,
                             issueBody(body, data.channels, slice.issue_reply_lines), rail) };
  }

  function pathStatus(data, slice, q, tier, cadence) {
    var live = slice.universe_rows === 0 || q.basis === "custom_live_harvest";
    var exact = !live && tier === "standard" && cadence === "one_time";
    var L = data.status_labels;
    return { live: live, exact: exact,
             a_badge: live ? L.live_harvest : L.exact, a_hidden: !(exact || live),
             b_badge: live ? L.live_harvest_quote : L.exact, b_hidden: exact };
  }

  function safeDecode(v) {
    try { return decodeURIComponent(String(v).replace(/\+/g, " ")); } catch (e) { return ""; }
  }

  function queryPairs(search) {
    return String(search || "").replace(/^\?/, "").split("&").map(function (kv) {
      var i = kv.indexOf("=");
      return i < 0 ? [safeDecode(kv), ""] : [safeDecode(kv.slice(0, i)), safeDecode(kv.slice(i + 1))];
    });
  }

  function plural(n, word) {
    if (n === 1) { return n + " " + word; }
    return n + " " + (/y$/.test(word) ? word.slice(0, -1) + "ies" : word + "s");
  }

  function readout(data, sku, slice, q, rail) {
    var tier = data.tiers.filter(function (t) { return t.key === q.tier; })[0];
    var cad = data.cadences.filter(function (c) { return c.key === q.cadence; })[0];
    var basis = q.basis === "precomputed_rows" ? slice.universe_rows + " verified rows in this slice" :
      q.basis === "custom_live_harvest" ? "0 precomputed rows: custom live harvest" : "";
    var b = data.bundle;
    return {
      price: "$" + q.price_usd,
      formula: plural(q.units, "quote unit") + " x $" + sku.price_usd + " flat x " + plural(q.deliveries, "delivery") +
        " (" + tier.label + ", " + cad.label + ")",
      targets: "Up to " + q.targets + " " + sku.unit + (q.capped ? " (capped at the full slice)" : "") + "; " + basis,
      columns: sku.delivery_columns + " delivery columns (CSV + JSONL)" +
        (sku.total_columns !== sku.delivery_columns ? "; " + sku.total_columns + " incl. deep metrics" : ""),
      onchain: rail.asset + " on " + rail.chain_label + ": " + q.transfers + " salted transfer" +
        (q.transfers === 1 ? "" : "s") + " totalling " + q.onchain_min + "-" + q.onchain_max + " " + rail.asset,
      sla: b.file_count + "-file .tar.gz per delivery (" + b.members.map(function (m) { return m.name; }).join(", ") +
        "), quote auto-reply " + data.contact.auto_reply_sla
    };
  }

  var K256 = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];

  function ror(x, n) { return (x >>> n) | (x << (32 - n)); }

  function sha256Hex(str) {
    var bin = unescape(encodeURIComponent(String(str))), m = [], i, j;
    for (i = 0; i < bin.length; i++) { m.push(bin.charCodeAt(i)); }
    var n = m.length, hi = Math.floor(n / 0x20000000), lo = (n * 8) >>> 0;
    m.push(0x80);
    while (m.length % 64 !== 56) { m.push(0); }
    m.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255,
           (lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255);
    var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var w = new Array(64);
    for (i = 0; i < m.length; i += 64) {
      for (j = 0; j < 16; j++) {
        w[j] = (m[i + 4 * j] << 24) | (m[i + 4 * j + 1] << 16) | (m[i + 4 * j + 2] << 8) | m[i + 4 * j + 3];
      }
      for (j = 16; j < 64; j++) {
        var x = w[j - 15], y = w[j - 2];
        w[j] = (w[j - 16] + (ror(x, 7) ^ ror(x, 18) ^ (x >>> 3)) + w[j - 7] +
                (ror(y, 17) ^ ror(y, 19) ^ (y >>> 10))) | 0;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (j = 0; j < 64; j++) {
        var t1 = (h + (ror(e, 6) ^ ror(e, 11) ^ ror(e, 25)) + ((e & f) ^ (~e & g)) + K256[j] + w[j]) | 0;
        var t2 = ((ror(a, 2) ^ ror(a, 13) ^ ror(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
      H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
    }
    return H.map(function (v) { return ("00000000" + (v >>> 0).toString(16)).slice(-8); }).join("");
  }

  var SCHEME_RE = /^[a-z][a-z0-9+.\-]*:\/\//;
  var DOMAIN_RE = /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  var SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,118}[a-z0-9])?$/;
  var ASCII_RE = /^[\x21-\x7e]+$/;
  var TOKEN_WALLET_RES = [/0x[0-9a-fA-F]{40}/, /[1-9A-HJ-NP-Za-km-z]{32,}/];
  var COHORT_SCHEMA = "polyedge-audit-cohort/v1";
  var NO_PAY_CODES = ["UNMATCHED_TARGETS_CUSTOM_HARVEST", "ZERO_MATCHED_TARGETS", "ZERO_PREVIEW_ROWS"];

  function fmt(tpl, args) { var i = 0; return tpl.replace(/%[ds]/g, function () { return String(args[i++]); }); }

  function splitTokens(text) {
    return String(text || "").split(/[ \t\r\n\f\v,;]+/).filter(function (t) { return t.length > 0; });
  }

  function normDomain(tok) {
    var t = tok.toLowerCase().replace(SCHEME_RE, "").split(/[\/?#]/)[0];
    var at = t.lastIndexOf("@");
    if (at >= 0) { t = t.slice(at + 1); }
    t = t.replace(/:[0-9]{1,5}$/, "");
    if (t.slice(-1) === ".") { t = t.slice(0, -1); }
    if (t.indexOf("www.") === 0) { t = t.slice(4); }
    return DOMAIN_RE.test(t) ? t : null;
  }

  function normMarket(tok, markets) {
    var segs = tok.toLowerCase().replace(SCHEME_RE, "").split(/[?#]/)[0].split("/").filter(function (x) { return x; });
    var t = segs.length ? segs[segs.length - 1] : "";
    if (/^[0-9]+$/.test(t)) {
      var rank = parseInt(t, 10);
      return rank >= 1 && rank <= markets.length ? ["matched", markets[rank - 1]] : ["rejected", null];
    }
    if (SLUG_RE.test(t)) { return [markets.indexOf(t) >= 0 ? "matched" : "unmatched", t]; }
    return ["rejected", null];
  }

  function classifyTargets(oi, poly, text) {
    var tokens = splitTokens(text), matched = [], unmatched = [], rejected = 0, seen = {};
    var domains = {};
    oi.b2b_domains.forEach(function (d) { domains[d] = true; });
    tokens.slice(0, oi.tokens_max).forEach(function (tok) {
      var kind = "rejected", val = null;
      if (ASCII_RE.test(tok) && !TOKEN_WALLET_RES.some(function (rx) { return rx.test(tok); })) {
        if (poly) {
          var r = normMarket(tok, oi.poly_markets); kind = r[0]; val = r[1];
        } else {
          val = normDomain(tok);
          if (val !== null && !oi.non_target_hosts.some(function (h) {
            return val === h || val.slice(-(h.length + 1)) === "." + h; })) {
            kind = domains[val] === true ? "matched" : "unmatched";
          }
        }
      }
      if (kind === "rejected") { rejected++; return; }
      if (seen["$" + val]) { return; }
      seen["$" + val] = true;
      (kind === "matched" ? matched : unmatched).push(val);
    });
    if (poly) {
      matched.sort(function (x, y) { return oi.poly_markets.indexOf(x) - oi.poly_markets.indexOf(y); });
    } else { matched.sort(); }
    unmatched.sort();
    return { matched: matched, unmatched: unmatched, rejected: rejected, truncated: tokens.length > oi.tokens_max };
  }

  function canon(v) {
    if (Array.isArray(v)) { return v.map(canon); }
    if (v && typeof v === "object") {
      var out = {};
      Object.keys(v).sort().forEach(function (k) { out[k] = canon(v[k]); });
      return out;
    }
    return v;
  }

  function jsonText(v) { return JSON.stringify(canon(v), null, 2); }

  function composeOrder(data, sku, slice, rail, text, salt) {
    var oi = data.order_intake, poly = sku.code === "POLY-AUDIT-50";
    var c = classifyTargets(oi, poly, text), matched = c.matched, unmatched = c.unmatched;
    if (!matched.length && !unmatched.length) {
      return { order: null, summary: null, mail: null, issue: null,
               text: c.rejected ? fmt(oi.messages.rejected, [c.rejected]) : oi.messages.empty };
    }
    var preview = slice.preview_slice_rows;
    var reasons = [unmatched.length > 0, matched.length === 0, preview === 0].map(function (bad, i) {
      return bad ? NO_PAY_CODES[i] : null; }).filter(function (x) { return x; });
    var noPay = reasons.length > 0;
    var mode = noPay ? "custom_harvest" : "in_stock", stock = noPay ? "custom_live_harvest" : "in_stock";
    var cohort = sha256Hex([COHORT_SCHEMA, salt, sku.code, slice.id, matched.join(","), unmatched.join(",")].join("\n"));
    var ticket = "LM-" + (poly ? "POLY" : "B2B") + "-" + cohort.slice(0, 10).toUpperCase();
    var cap = oi.sample_max, P = oi.prefixes, L = oi.lines;
    var domains = poly ? [] : matched.slice(0, cap);
    var named = matched.slice(0, cap).map(function (m) { return (poly ? P.market : P.target) + m; })
      .concat(unmatched.slice(0, cap).map(function (u) { return P.custom + u; }));
    var total = matched.length + unmatched.length;
    var skuLine = noPay ? "Recommended SKU: " + sku.code + " - " + slice.label + " (" + slice.id + ")" :
      "Recommended SKU: " + sku.code + " ($" + sku.price_usd + " flat) - " + slice.label + " (" + slice.id + ")";
    var stockLine = noPay ? "Stock-Status: custom_live_harvest (no_pay=true, QUOTE_ONLY)" : "Stock-Status: " + stock;
    var head = ["Order request: " + oi.schema + " ticket " + ticket, L.estimator,
                skuLine, "Order cohort SHA-256 (salted): " + cohort];
    var counts = "Order targets: " + total + " submitted, " + matched.length + " matched, " + unmatched.length +
      " unmatched custom harvest";
    var tail = ["Fulfillment mode: " + mode, "No pay: " + (noPay ? "true" : "false"), stockLine,
                noPay ? L.no_pay : L.quote_first].concat(noPay ? [] : ["Settlement network: " + rail.label]);
    var mailBody = head.concat([counts + " (" + named.length + " listed below)."], named, tail,
                               [L.mail_request, data.channels.mail_reply_line]).join("\n");
    var issueText = head.concat([counts + "; target names are withheld from this public thread."], tail,
                                [L.issue_request, L.issue_reply]).join("\n");
    var subject = [ticket, oi.subject_tag, sku.code, slice.scope].join(" | ");
    var title = oi.title_prefix + [ticket, sku.code, slice.scope, oi.subject_tag].join(" \u00b7 ");
    var mail = mailtoUrl(data.contact.email, subject, mailBody);
    var issue = issueUrl(data.contact, title, sku.issue_sku_option, issueText, rail);
    var order = { schema: oi.schema, tool_version: oi.tool_version, snapshot_utc: data.snapshot_utc,
                  mode: poly ? "poly" : "b2b", ticket: ticket, cohort_sha256: cohort, target_count: total,
                  recommended_sku: sku.code, recommended_slice: slice.id, recommended_scope_label: slice.label,
                  price_usd: sku.price_usd, matched_domain_count: poly ? 0 : matched.length,
                  matched_domains_sample: domains,
                  in_stock_or_custom_no_pay: { status: stock, slice_preview_rows: preview,
                                               slice_matched_rows: slice.matched_total,
                                               unmatched_targets_custom_live_harvest: unmatched.length,
                                               payment_due_now: false, wallet_connection_required: false },
                  free_demo_bundle_release_v070: oi.free_demo_bundle_release_v070,
                  public_github_issue_url: issue, private_email_mailto_url: mail, wallet_address_count: 0 };
    var summary = { schema: oi.summary_schema, ticket: ticket, recommended_sku: sku.code, recommended_slice: slice.id,
                    fulfillment_mode: mode, no_pay: noPay, no_pay_reasons: reasons, stock_status: stock,
                    matched_count: matched.length, unmatched_count: unmatched.length, rejected_count: c.rejected,
                    unmatched_targets: unmatched.slice(0, cap), truncated: c.truncated, payment_due_now: false,
                    wallet_connection_required: false, wallet_address_count: 0, cohort_sha256: cohort };
    return { order: order, summary: summary, mail: mail, issue: issue, subject: subject, title: title,
             text: fmt(oi.messages.summary, [total, matched.length, unmatched.length, c.rejected, mode,
                                             noPay ? "true" : "false"]),
             order_json: jsonText(order), summary_json: jsonText(summary) };
  }

  var core = { enc: enc, railBody: railBody, issueBody: issueBody, mailtoUrl: mailtoUrl, issueUrl: issueUrl,
               queryPairs: queryPairs, sha256Hex: sha256Hex, splitTokens: splitTokens, normDomain: normDomain,
               normMarket: normMarket, classifyTargets: classifyTargets, composeOrder: composeOrder,
               links: links, readout: readout, plural: plural, pathStatus: pathStatus, safeDecode: safeDecode };
  if (typeof module === "object" && module && module.exports) { module.exports = core; }
  if (!root || !root.document) { return; }

  var doc = root.document;
  var data = null;
  var state = {};

  function all(sel) { return Array.prototype.slice.call(doc.querySelectorAll(sel)); }
  function byKey(list, key, value) { return list.filter(function (x) { return x[key] === value; })[0]; }
  function setText(id, text) { var el = doc.getElementById(id); if (el) { el.textContent = text; } }
  function setHref(id, href) { var el = doc.getElementById(id); if (el) { el.setAttribute("href", href); } }
  function say(text) { setText("est-status", text); }

  function current() {
    var sku = byKey(data.skus, "code", state.sku);
    var slice = byKey(data.slices, "id", state.slice);
    var rail = byKey(data.rails, "key", state.rail);
    return { sku: sku, slice: slice, rail: rail, quote: slice.quotes[state.tier + "|" + state.cadence] };
  }

  function render() {
    var c = current();
    if (!c.quote.available) { state.tier = "standard"; c = current(); }
    all("button.pill-btn").forEach(function (btn) {
      var g = btn.getAttribute("data-group"), v = btn.getAttribute("data-value");
      btn.setAttribute("aria-pressed", state[g] === v ? "true" : "false");
      if (g === "slice") { btn.hidden = btn.getAttribute("data-sku") !== state.sku; }
      if (g === "tier") {
        var q = c.slice.quotes[v + "|" + state.cadence];
        btn.disabled = !(q && q.available);
      }
    });
    var ro = readout(data, c.sku, c.slice, c.quote, c.rail);
    setText("ro-price", ro.price); setText("ro-formula", ro.formula); setText("ro-targets", ro.targets);
    setText("ro-columns", ro.columns); setText("ro-onchain", ro.onchain); setText("ro-sla", ro.sla);
    var a = links(data, c.slice, c.sku, c.slice.instant, c.rail);
    var b = links(data, c.slice, c.sku, c.quote.request, c.rail);
    setText("a-ticket", c.slice.ticket_request_id); setText("a-price", "$" + c.sku.price_usd);
    setHref("a-checkout", "../checkout/" + c.slice.checkout_url.split("/checkout/")[1]);
    setHref("a-mail", a.mail); setHref("a-issue", a.issue);
    setText("b-price", ro.price); setHref("b-mail", b.mail); setHref("b-issue", b.issue);
    var st = pathStatus(data, c.slice, c.quote, state.tier, state.cadence);
    var pa = doc.getElementById("path-a"), pb = doc.getElementById("path-b");
    if (pa) { pa.classList.toggle("recommended", st.exact); }
    if (pb) { pb.classList.toggle("recommended", !st.exact); }
    var ba = doc.getElementById("a-badge"), bb = doc.getElementById("b-badge");
    if (ba) { ba.textContent = st.a_badge; ba.hidden = st.a_hidden; ba.classList.toggle("badge-warn", st.live); }
    if (bb) { bb.textContent = st.b_badge; bb.hidden = st.b_hidden; }
    say(ro.price + " \u00b7 " + c.slice.ticket_request_id + " \u00b7 " + c.rail.label);
    renderOrder(c);
  }

  var lastOrderJson = "";

  function show(id, on) { var el = doc.getElementById(id); if (el) { el.hidden = !on; } }

  function renderOrder(c) {
    var o = composeOrder(data, c.sku, c.slice, c.rail, state.targets, state.salt);
    setText("t-summary", o.text);
    lastOrderJson = o.order ? o.order_json : "";
    setText("o-json", o.order ? o.order_json : "{}");
    setText("o-summary", o.order ? o.summary_json : "{}");
    if (o.order) { setHref("o-mail", o.mail); setHref("o-issue", o.issue); }
    show("o-mail", !!o.order); show("o-issue", !!o.order);
    var cp = doc.getElementById("o-copy");
    if (cp) { cp.disabled = !o.order; }
  }

  function setTargets(text) { state.targets = String(text || ""); render(); }

  function sample(kind) {
    var s = data.order_intake.samples[state.sku === "POLY-AUDIT-50" ? "poly" : "b2b"];
    setTargets(s[kind]);
  }

  function readHash() {
    var key = data.order_intake.fragment_key, h = String((root.location && root.location.hash) || "");
    if (h.indexOf(key) === 0) { state.targets = safeDecode(h.slice(key.length)); return true; }
    return false;
  }

  function newSalt() {
    var c = root.crypto;
    if (c && c.getRandomValues) {
      var a = new Uint32Array(4);
      c.getRandomValues(a);
      return Array.prototype.map.call(a, function (v) { return ("00000000" + v.toString(16)).slice(-8); }).join("");
    }
    return "estimator-session";
  }

  function onClick(id, fn) {
    var el = doc.getElementById(id);
    if (el && el.addEventListener) { el.addEventListener("click", fn); }
  }

  function bindTargets() {
    var nav = root.navigator;
    onClick("t-paste", function () {
      if (!(nav && nav.clipboard && nav.clipboard.readText)) { say("Clipboard read unavailable: append #targets=... to the URL."); return; }
      nav.clipboard.readText().then(setTargets, function () { say("Clipboard read was blocked: append #targets=... to the URL."); });
    });
    onClick("t-sample-matched", function () { sample("matched"); });
    onClick("t-sample-mixed", function () { sample("mixed"); });
    onClick("t-clear", function () { setTargets(""); });
    onClick("o-copy", function () {
      if (lastOrderJson && nav && nav.clipboard && nav.clipboard.writeText) {
        nav.clipboard.writeText(lastOrderJson).then(function () { say("Order JSON copied."); },
                                                     function () { say("Copy was blocked by the browser."); });
      }
    });
    if (root.addEventListener) { root.addEventListener("hashchange", function () { if (readHash()) { render(); } }); }
  }

  function choose(group, value) {
    if (group === "sku") {
      var sku = byKey(data.skus, "code", value);
      if (!sku) { return; }
      state.sku = value;
      state.slice = sku.default_slice;
    } else if (group === "slice") {
      var s = byKey(data.slices, "id", value);
      if (!s || s.sku !== state.sku) { return; }
      state.slice = value;
    } else if (group === "tier" || group === "cadence" || group === "rail") {
      state[group] = value;
    }
    render();
  }

  function preselect() {
    var q = queryPairs(root.location.search);
    q.forEach(function (p) {
      var sku = p[0] === "sku" ? byKey(data.skus, "code", p[1]) : null;
      if (sku) { state.sku = sku.code; state.slice = sku.default_slice; }
    });
    q.forEach(function (p) {
      var s = p[0] === "slice" ? byKey(data.slices, "id", p[1]) : null;
      if (s) { state.sku = s.sku; state.slice = s.id; }
    });
  }

  function init(json) {
    data = json;
    state = { sku: data.defaults.sku, slice: data.defaults.slice, tier: data.defaults.tier,
              cadence: data.defaults.cadence, rail: data.defaults.rail, targets: "", salt: newSalt() };
    all("button.pill-btn").forEach(function (btn) {
      btn.addEventListener("click", function () { choose(btn.getAttribute("data-group"), btn.getAttribute("data-value")); });
    });
    try { preselect(); } catch (e) {
      state.sku = data.defaults.sku; state.slice = data.defaults.slice;
    }
    try { bindTargets(); readHash(); } catch (e) { state.targets = ""; }
    render();
  }

  fetch(DATA_URL, { credentials: "omit", cache: "no-cache" })
    .then(function (r) { if (!r.ok) { throw new Error(String(r.status)); } return r.json(); })
    .then(init, function () { say("Price table unavailable; the default estimate and links above still work."); });
}(typeof window !== "undefined" ? window : null));
