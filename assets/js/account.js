/* NS Strong — optional account page. Guest checkout does not depend on this file. */
(function () {
  var CFG = window.NSS_CONFIG || {};
  var root = document.getElementById("account-app");
  if (!root) return;

  var base = ((CFG.checkout && CFG.checkout.workerUrl) || "https://checkout.nsstrongclothing.ca").replace(/\/$/, "");
  var money = new Intl.NumberFormat(CFG.locale || "en-CA", { style: "currency", currency: CFG.currency || "CAD" });

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }
  function show(id) {
    ["account-signin", "account-check", "account-home", "account-detail"].forEach(function (k) {
      var el = $(k); if (el) el.hidden = k !== id;
    });
  }
  function flash(msg, isError) {
    var el = $("account-flash");
    if (!el) return;
    el.hidden = !msg;
    el.textContent = msg || "";
    el.className = "notice" + (isError ? "" : " notice-info");
  }
  function api(path, opts) {
    opts = opts || {};
    return fetch(base + path, {
      method: opts.method || "GET",
      credentials: "include",
      headers: opts.body ? { "Content-Type": "application/json" } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) { return { status: r.status, ok: r.ok, d: d }; });
    });
  }
  function statusLabel(s) {
    return ({
      processing: "Processing",
      shipped: "Shipped",
      preorder: "Pre-order",
      partially_shipped: "Partially shipped"
    })[s] || s || "Processing";
  }
  function itemLine(it) {
    var pre = it.preorder ? " — pre-order" : "";
    return esc(it.qty) + " × " + esc(it.name || it.id) + " (" + esc(it.colour) + " / " + esc(it.size) + ")" + pre;
  }

  function renderList(orders) {
    var box = $("order-list");
    if (!orders || !orders.length) {
      box.innerHTML = "<p>No orders yet for this email. When you check out with this address, the order will show up here — including guest checkouts.</p>";
      return;
    }
    box.innerHTML = orders.map(function (o) {
      var test = o.isTest ? '<span class="order-status order-status-test">Test order — not a real purchase</span> ' : "";
      var date = o.date ? new Date(o.date).toLocaleDateString("en-CA", { year: "numeric", month: "long", day: "numeric" }) : "";
      return '<article class="order-card"><h3><a href="/account/?order=' + encodeURIComponent(o.orderRef) + '">' + esc(o.orderRef) + '</a></h3>' +
        '<p class="order-meta">' + test + '<span class="order-status">' + esc(statusLabel(o.shippingStatus)) + "</span> · " + esc(date) + " · " + esc(money.format((o.totalCents || 0) / 100)) + "</p>" +
        "<ul>" + (o.items || []).map(function (it) { return "<li>" + itemLine(it) + "</li>"; }).join("") + "</ul></article>";
    }).join("");
  }

  function renderDetail(o) {
    var box = $("order-detail");
    var test = o.isTest ? '<p class="notice"><strong>Test order.</strong> This is not a real purchase and is used only to test the account page.</p>' : "";
    var date = o.date ? new Date(o.date).toLocaleDateString("en-CA", { year: "numeric", month: "long", day: "numeric" }) : "";
    var rows = (o.items || []).map(function (it) {
      return "<tr><td>" + itemLine(it) + "</td><td>" + esc(money.format((it.cents || 0) * (it.qty || 1) / 100)) + "</td></tr>";
    }).join("");
    var track = "";
    if (o.trackingUrl) track = '<p><a class="btn" href="' + esc(o.trackingUrl) + '">Track package</a></p>';
    else if (o.trackingNumber) track = "<p>Tracking: " + esc(o.carrier || "") + " " + esc(o.trackingNumber) + "</p>";
    var preNote = o.preorder ? "<p>This order includes pre-order items made locally in Nova Scotia. Those items ship separately in about 2–3 weeks.</p>" : "";
    box.innerHTML = test + "<h2>Order " + esc(o.orderRef) + "</h2>" +
      '<p class="order-meta"><span class="order-status">' + esc(statusLabel(o.shippingStatus)) + "</span> · " + esc(date) + "</p>" +
      preNote +
      '<table class="order-table"><thead><tr><th>Item</th><th>Amount</th></tr></thead><tbody>' + rows +
      "</tbody></table>" +
      "<p>Subtotal: " + esc(money.format((o.subtotalCents || 0) / 100)) + "<br>Shipping: " + esc(money.format((o.shippingCents || 0) / 100)) +
      (o.taxCents ? "<br>Tax: " + esc(money.format(o.taxCents / 100)) : "") +
      "<br><strong>Total: " + esc(money.format((o.totalCents || 0) / 100)) + " " + esc(o.currency || "CAD") + "</strong></p>" +
      track;
  }

  function signedOut(flashMsg, isError) {
    show("account-signin");
    flash(flashMsg || "", isError);
  }

  function loadHome() {
    return api("/account/orders").then(function (res) {
      if (res.status === 401) { signedOut(); return; }
      if (!res.ok) { signedOut("We couldn't load your orders. Please try again shortly.", true); return; }
      $("account-email").textContent = res.d.email || "";
      renderList(res.d.orders || []);
      show("account-home");
    }).catch(function () { signedOut("We couldn't reach the account service. Please try again shortly.", true); });
  }

  function loadDetail(ref) {
    return api("/account/orders?ref=" + encodeURIComponent(ref)).then(function (res) {
      if (res.status === 401) { signedOut(); return; }
      if (!res.ok || !res.d.order) { flash("We couldn't find that order.", true); return loadHome(); }
      renderDetail(res.d.order);
      show("account-detail");
    }).catch(function () { signedOut("We couldn't reach the account service. Please try again shortly.", true); });
  }

  var params = new URLSearchParams(location.search);
  if (params.get("error") === "link") flash("That sign-in link is invalid or has expired. Request a new one below.", true);
  if (params.get("error") === "setup") flash("Accounts are being set up. Please try again later.", true);
  if (params.get("signedin") === "1") flash("You're signed in.");

  var accountLink = document.querySelector(".account-link");
  if (accountLink) accountLink.setAttribute("aria-current", "page");

  var form = $("signin-form");
  if (form) form.addEventListener("submit", function (e) {
    e.preventDefault();
    var email = (form.email.value || "").trim();
    var btn = form.querySelector('button[type="submit"]');
    if (btn) btn.disabled = true;
    api("/account/login", { method: "POST", body: { email: email } }).then(function (res) {
      if (btn) btn.disabled = false;
      if (res.status === 503) { flash((res.d && res.d.error) || "Accounts are being set up. Please try again later.", true); return; }
      if (!res.ok) { flash("Something went wrong. Please try again shortly.", true); return; }
      show("account-check");
      flash("");
    }).catch(function () {
      if (btn) btn.disabled = false;
      flash("Something went wrong. Please try again shortly.", true);
    });
  });

  var again = $("signin-again");
  if (again) again.addEventListener("click", function () { show("account-signin"); flash(""); });

  var signOut = $("sign-out");
  if (signOut) signOut.addEventListener("click", function () {
    api("/account/logout", { method: "POST" }).then(function () { signedOut("You've been signed out."); }).catch(function () { signedOut("You've been signed out."); });
  });

  var del = $("delete-account");
  if (del) del.addEventListener("click", function () {
    if (!window.confirm("Delete your account? You'll be signed out. Order records are kept for tax purposes as described in the privacy policy.")) return;
    api("/account/delete", { method: "POST" }).then(function (res) {
      if (res.ok) signedOut("Your account has been deleted.");
      else flash("We couldn't delete the account. Please try again or email hello@nsstrongclothing.ca.", true);
    }).catch(function () { flash("We couldn't delete the account. Please try again or email hello@nsstrongclothing.ca.", true); });
  });

  api("/account/me").then(function (res) {
    if (!res.ok) {
      show("account-signin");
      return;
    }
    $("account-email").textContent = res.d.email || "";
    var ref = params.get("order");
    if (ref) loadDetail(ref);
    else loadHome();
  }).catch(function () { show("account-signin"); });
})();
