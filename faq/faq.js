/* /faq/ procurement objection handler: filter pills + accordions only (no network, no form fields). */
(function (root) {
  "use strict";
  var doc = root.document;

  function all(sel) { return Array.prototype.slice.call(doc.querySelectorAll(sel)); }

  function setOpen(btn, open) {
    var panel = doc.getElementById(btn.getAttribute("aria-controls"));
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    if (panel) { panel.hidden = !open; }
  }

  function press(group, btn) {
    group.forEach(function (b) { b.setAttribute("aria-pressed", b === btn ? "true" : "false"); });
  }

  function say(text) {
    var el = doc.getElementById("faq-status");
    if (el) { el.textContent = text; }
  }

  function init() {
    var accs = all("button.acc");
    var target = (root.location.hash || "").replace(/^#/, "");
    accs.forEach(function (btn, i) {
      var article = btn.closest("article");
      setOpen(btn, i === 0 || (article && article.id === target));
      btn.addEventListener("click", function () { setOpen(btn, btn.getAttribute("aria-expanded") !== "true"); });
    });
    var expand = doc.getElementById("btn-expand");
    var collapse = doc.getElementById("btn-collapse");
    if (expand) { expand.addEventListener("click", function () { accs.forEach(function (b) { setOpen(b, true); }); }); }
    if (collapse) { collapse.addEventListener("click", function () { accs.forEach(function (b) { setOpen(b, false); }); }); }

    var catPills = all("button.pill-btn[data-cat]");
    catPills.forEach(function (btn) {
      btn.addEventListener("click", function () {
        var cat = btn.getAttribute("data-cat");
        press(catPills, btn);
        all("article.faq").forEach(function (a) { a.hidden = cat !== "all" && a.getAttribute("data-cat") !== cat; });
      });
    });

    var skuPills = all("button.pill-btn[data-sku]");
    skuPills.forEach(function (btn) {
      btn.addEventListener("click", function () {
        var sku = btn.getAttribute("data-sku");
        var shown = 0;
        press(skuPills, btn);
        all(".sku-card[data-sku], #slice-table tr[data-sku]").forEach(function (el) {
          el.hidden = sku !== "all" && el.getAttribute("data-sku") !== sku;
          if (!el.hidden && el.tagName === "TR") { shown += 1; }
        });
        say(shown + " scope tickets shown");
      });
    });

    all("button.copy[data-copy]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var src = doc.getElementById(btn.getAttribute("data-copy"));
        var nav = root.navigator;
        if (!src || !nav || !nav.clipboard) { say("Select the command text to copy it."); return; }
        nav.clipboard.writeText(src.textContent).then(function () { say("Copied."); },
          function () { say("Select the command text to copy it."); });
      });
    });
  }

  if (doc.readyState === "loading") { doc.addEventListener("DOMContentLoaded", init); } else { init(); }
}(window));
