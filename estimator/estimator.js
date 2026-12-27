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

  var core = { enc: enc, railBody: railBody, issueBody: issueBody, mailtoUrl: mailtoUrl, issueUrl: issueUrl,
               queryPairs: queryPairs,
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
              cadence: data.defaults.cadence, rail: data.defaults.rail };
    all("button.pill-btn").forEach(function (btn) {
      btn.addEventListener("click", function () { choose(btn.getAttribute("data-group"), btn.getAttribute("data-value")); });
    });
    try { preselect(); } catch (e) {
      state.sku = data.defaults.sku; state.slice = data.defaults.slice;
    }
    render();
  }

  fetch(DATA_URL, { credentials: "omit", cache: "no-cache" })
    .then(function (r) { if (!r.ok) { throw new Error(String(r.status)); } return r.json(); })
    .then(init, function () { say("Price table unavailable; the default estimate and links above still work."); });
}(typeof window !== "undefined" ? window : null));
