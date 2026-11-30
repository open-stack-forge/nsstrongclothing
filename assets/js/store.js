/* NS Strong Clothing — storefront logic (no frameworks, no server). */
(function () {
  "use strict";
  var CFG = window.NSS_CONFIG || {};
  var CART_KEY = "nss_cart_v1";
  var productsPromise = null;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function money(n) { return new Intl.NumberFormat(CFG.locale || "en-CA", { style: "currency", currency: CFG.currency || "CAD" }).format(n); }

  function loadProducts() {
    if (!productsPromise) {
      productsPromise = fetch("/data/products.json")
        .then(function (r) { if (!r.ok) throw new Error("products " + r.status); return r.json(); })
        .then(function (d) { return d.products || []; });
    }
    return productsPromise;
  }
  /* Renamed products: old ids still resolve (old links, saved carts). */
  var LEGACY_IDS = { "bluenose-tee": "schooner-strong-tee", "saltire-hoodie": "salt-water-strong-hoodie" };
  function canonId(id) { return Object.prototype.hasOwnProperty.call(LEGACY_IDS, id) ? LEGACY_IDS[id] : id; }
  /* Root-absolute paths so pages work at any depth (e.g. /products/<id>/). */
  function abs(u) { u = String(u || ""); return /^(https?:|\/|data:|#|mailto:)/.test(u) || !u ? u : "/" + u; }
  function productUrl(p) { return "/products/" + encodeURIComponent(p.id) + "/"; }
  function thumb(u) { return /^assets\/img\/products\/.*\.webp$/.test(u) ? u.replace(/\.webp$/, "-480.webp") : ""; }
  function originPerk(p) {
    if (p.preorder) return "📍 Made locally in Nova Scotia (pre-order, ships in about 2–3 weeks)";
    return p.shipsFrom === "US"
      ? "🚚 Designed in Nova Scotia, printed in the US (duties, GST/HST or brokerage may apply)"
      : "🚚 Designed in Nova Scotia, printed in Canada";
  }
  function ctaLabel(p) { return !p.inStock ? "Sold out" : (p.preorder ? "Pre-order" : "Add to cart"); }
  function preorderNotice(p) {
    return (p.preorder && p.inStock) ? '<p class="notice"><strong>Pre-order.</strong> Made locally in Nova Scotia; ships in about 2–3 weeks.</p>' : "";
  }
  function findProduct(list, id) { id = canonId(id); for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i]; return null; }
  function colourOf(p, name) { for (var i = 0; i < (p.colours || []).length; i++) if (p.colours[i].name === name) return p.colours[i]; return null; }
  function imageFor(p, colourName) { var c = colourOf(p, colourName); return abs((c && c.image) || (p.images && p.images[0]) || ""); }

  /* ---------- cart storage ---------- */
  function getCart() {
    try {
      var c = JSON.parse(localStorage.getItem(CART_KEY) || "[]");
      if (!Array.isArray(c)) return [];
      return c.filter(function (l) {
        return l && typeof l.id === "string" && l.id && typeof l.size === "string" && l.size && typeof l.colour === "string" && l.colour;
      }).map(function (l) {
        l.id = canonId(l.id);
        l.qty = Math.max(1, Math.min(99, parseInt(l.qty, 10) || 1));
        return l;
      });
    } catch (e) { return []; }
  }
  function saveCart(c) { localStorage.setItem(CART_KEY, JSON.stringify(c)); updateCount(); document.dispatchEvent(new CustomEvent("cart:change")); }
  function keyOf(l) { return l.id + "|" + l.size + "|" + l.colour; }
  function addToCart(item) {
    var c = getCart(), k = keyOf(item), found = false, capped = false;
    var addQty = Math.max(1, Math.min(99, parseInt(item.qty, 10) || 1));
    c.forEach(function (l) {
      if (keyOf(l) === k) {
        var next = l.qty + addQty;
        if (next > 99) capped = true;
        l.qty = Math.min(99, next);
        found = true;
      }
    });
    if (!found) c.push({ id: item.id, size: item.size, colour: item.colour, qty: addQty });
    saveCart(c);
    return capped;
  }
  function setQty(k, q) { var c = getCart().map(function (l) { if (keyOf(l) === k) l.qty = Math.max(1, Math.min(99, q)); return l; }); saveCart(c); }
  function removeLine(k) { saveCart(getCart().filter(function (l) { return keyOf(l) !== k; })); }
  function updateCount() {
    var n = getCart().reduce(function (s, l) { return s + (parseInt(l.qty, 10) || 0); }, 0);
    $$(".cart-count").forEach(function (el) { el.textContent = n; el.setAttribute("data-count", n); });
    $$("[data-open-cart]").forEach(function (el) {
      el.setAttribute("aria-label", n ? ("Open cart, " + n + (n === 1 ? " item" : " items")) : "Open cart, empty");
    });
  }

  function toast(msg) { var t = $("#toast"); if (!t) return; t.textContent = msg; t.classList.add("show"); clearTimeout(toast._t); toast._t = setTimeout(function () { t.classList.remove("show"); }, 2400); }

  /* ---------- cart rendering (drawer + cart page) ---------- */
  function cents(n) { return Math.round(Number(n) * 100); }
  function resolveLines(products) {
    return getCart().map(function (l) {
      var p = findProduct(products, l.id);
      if (!p) return { line: l, p: null, key: keyOf(l), total: 0 };
      return { line: l, p: p, key: keyOf(l), total: (cents(p.price) * l.qty) / 100 };
    });
  }
  function lineProblem(x) {
    if (!x.p) return "This item is no longer available. Remove it to check out.";
    if (!x.p.inStock) return "Sold out. Remove it to check out.";
    return "";
  }
  function activeLines(lines) { return lines.filter(function (x) { return x.p && x.p.inStock; }); }
  function linesHTML(lines) {
    if (!lines.length) return '<div class="empty"><p>Your cart is empty.</p><a class="btn btn-outline" href="/shop.html">Shop the collection</a></div>';
    return lines.map(function (x) {
      if (!x.p) {
        return '<div class="line" data-key="' + esc(x.key) + '">' +
          '<div></div><div><div class="line-title">' + esc(x.line.id) + '</div>' +
          '<div class="line-meta">' + esc(lineProblem(x)) + '</div>' +
          '<button type="button" class="link-btn" data-act="remove">Remove</button></div><div></div></div>';
      }
      var href = productUrl(x.p);
      var full = imageFor(x.p, x.line.colour);
      var t = thumb(String(full).replace(/^\//, ""));
      var src = t ? abs(t) : full;
      var problem = lineProblem(x);
      return '<div class="line" data-key="' + esc(x.key) + '">' +
        '<a href="' + href + '" aria-label="View ' + esc(x.p.name) + '"><img src="' + esc(src) + '" alt="" width="72" height="72" loading="lazy" decoding="async"></a>' +
        '<div><a class="line-title" href="' + href + '">' + esc(x.p.name) + '</a>' +
        '<div class="line-meta">' + esc(x.line.colour) + ' / ' + esc(x.line.size) + '</div>' +
        (x.p.preorder ? '<div class="line-meta">Pre-order: made locally in Nova Scotia; ships in about 2–3 weeks.</div>' : "") +
        (x.p.shipsFrom === "US" ? '<div class="line-meta">Ships from the US. Duties, GST/HST or brokerage may apply on delivery.</div>' : "") +
        (problem ? '<div class="line-meta">' + esc(problem) + '</div>' : "") +
        '<div class="qty" style="margin-top:.4rem"><button type="button" data-act="dec" aria-label="Decrease quantity">−</button>' +
        '<input type="number" min="1" max="99" value="' + x.line.qty + '" aria-label="Quantity for ' + esc(x.p.name) + '">' +
        '<button type="button" data-act="inc" aria-label="Increase quantity">+</button></div></div>' +
        '<div style="text-align:right"><div>' + money(x.total) + '</div><button type="button" class="link-btn" data-act="remove">Remove</button></div></div>';
    }).join("");
  }
  function subtotalCents(lines) {
    return activeLines(lines).reduce(function (s, x) { return s + cents(x.p.price) * x.line.qty; }, 0);
  }
  function stickerOnlyCart(lines) {
    var active = activeLines(lines);
    return active.length > 0 && active.every(function (x) { return x.p.shippingClass === "sticker"; });
  }
  function shippingCents(lines, subCents) {
    var t = cents(CFG.freeShippingThreshold || 0);
    if (!activeLines(lines).length) return 0;
    if (t && subCents >= t) return 0;
    return stickerOnlyCart(lines) ? cents(CFG.stickerShipping != null ? CFG.stickerShipping : 8.99) : cents(CFG.standardShipping != null ? CFG.standardShipping : 12);
  }
  function shippingLabel(lines, subCents) {
    if (!lines.length || !activeLines(lines).length) return "—";
    var ship = shippingCents(lines, subCents);
    return ship === 0 ? "Free" : money(ship / 100);
  }
  function shippingNote(lines, subCents) {
    if (!lines.length) return "";
    var blocked = lines.some(lineProblem);
    if (!activeLines(lines).length) return blocked ? "Remove unavailable items to check out. No sales tax is added at checkout." : "";
    var t = cents(CFG.freeShippingThreshold || 0);
    var note;
    if (t && subCents >= t) note = "You qualify for free shipping in Canada.";
    else {
      var kind = stickerOnlyCart(lines) ? "Sticker-only shipping is " : "Standard shipping is ";
      var extra = t ? " Add " + money((t - subCents) / 100) + " more for free shipping." : "";
      note = kind + money(shippingCents(lines, subCents) / 100) + " in Canada." + extra;
    }
    if (blocked) note += " Remove unavailable items to check out.";
    return note + " No sales tax is added at checkout.";
  }
  function bindLineEvents(root) {
    root.addEventListener("click", function (e) {
      var b = e.target.closest("button[data-act]"); if (!b) return;
      var row = b.closest(".line"); if (!row) return; var k = row.getAttribute("data-key");
      var input = $("input", row), q = parseInt(input.value, 10) || 1;
      if (b.dataset.act === "inc") { if (q >= 99) toast("Maximum quantity is 99"); setQty(k, q + 1); }
      else if (b.dataset.act === "dec") { if (q <= 1) removeLine(k); else setQty(k, q - 1); }
      else if (b.dataset.act === "remove") removeLine(k);
    });
    root.addEventListener("change", function (e) {
      if (e.target.matches(".line input")) setQty(e.target.closest(".line").getAttribute("data-key"), parseInt(e.target.value, 10) || 1);
    });
  }
  function renderDrawer() {
    var body = $("#drawer-body"); if (!body) return;
    loadProducts().then(function (products) {
      var lines = resolveLines(products), sub = subtotalCents(lines);
      body.innerHTML = linesHTML(lines);
      $("#drawer-subtotal").textContent = money(sub / 100);
      var ds = $("#drawer-shipping"); if (ds) ds.textContent = shippingLabel(lines, sub);
      $("#drawer-note").textContent = shippingNote(lines, sub);
      $("#drawer-checkout").disabled = !activeLines(lines).length || lines.some(lineProblem);
    });
  }
  function renderCartPage() {
    var root = $("#cart-lines"); if (!root) return;
    loadProducts().then(function (products) {
      var lines = resolveLines(products), sub = subtotalCents(lines);
      root.innerHTML = linesHTML(lines);
      $("#cart-subtotal").textContent = money(sub / 100);
      var cs = $("#cart-shipping"); if (cs) cs.textContent = shippingLabel(lines, sub);
      $("#cart-note").textContent = shippingNote(lines, sub);
      $("#cart-checkout").disabled = !activeLines(lines).length || lines.some(lineProblem);
    });
  }
  var lastFocus = null;
  function pageParts() { return $$(".skip-link, .test-banner, .announce, .site-header, #main, .site-footer"); }
  function openDrawer() {
    var dr = $("#cart-drawer"); if (!dr) return;
    lastFocus = document.activeElement;
    document.body.classList.add("drawer-open");
    pageParts().forEach(function (el) { el.setAttribute("inert", ""); });
    dr.setAttribute("aria-hidden", "false");
    dr.removeAttribute("inert");
    renderDrawer();
    setTimeout(function () { var c = $("#drawer-close"); if (c) c.focus(); }, 50);
  }
  function closeDrawer() {
    var dr = $("#cart-drawer"); if (!dr) return;
    document.body.classList.remove("drawer-open");
    dr.setAttribute("aria-hidden", "true");
    dr.setAttribute("inert", "");
    pageParts().forEach(function (el) { el.removeAttribute("inert"); });
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }

  /* ---------- checkout ---------- */
  function checkout(btn) {
    var mode = (CFG.checkout && CFG.checkout.mode) || "disabled";
    var msgEl = btn.parentNode.querySelector(".checkout-msg");
    function say(m) { if (msgEl) { msgEl.textContent = m; msgEl.hidden = false; } else toast(m); }
    var cart = getCart(); if (!cart.length) return;
    if (mode === "disabled") { say("Checkout coming soon! Our secure online payments are being set up. Your cart is saved on this device."); return; }
    loadProducts().then(function (products) {
      var lines = resolveLines(products);
      if (!activeLines(lines).length || lines.some(lineProblem)) {
        btn.disabled = false;
        say("Remove unavailable items from your cart before checking out.");
        return;
      }
      if (mode === "payment_link") {
        if (cart.length > 1) { say("Please check out one item at a time for now (remove the others, then check out)."); return; }
        var l = cart[0], p = findProduct(products, l.id); if (!p) return;
        var links = p.paymentLinks || {};
        var url = links[l.size + "|" + l.colour] || links[l.colour] || p.paymentLink;
        if (!url) { say("Checkout for this item is coming soon."); return; }
        window.location.href = url; return;
      }
      if (mode === "worker" && CFG.checkout.workerUrl) {
        btn.disabled = true; say("Taking you to secure checkout…");
        var payload = activeLines(lines).map(function (x) { return { id: x.p.id, size: x.line.size, colour: x.line.colour, qty: x.line.qty }; });
        fetch(CFG.checkout.workerUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items: payload }), credentials: "include" })
          .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { status: r.status, d: d }; }); })
          .then(function (res) {
            if (res.d && res.d.url) { window.location.href = res.d.url; return; }
            btn.disabled = false;
            var err = (res.d && res.d.error) || "";
            if (res.status >= 500 || !err) { say("Sorry, checkout is unavailable right now. Please try again shortly."); return; }
            if (err.indexOf("Unavailable:") === 0) say("One of the items in your cart is sold out or no longer available.");
            else if (err.indexOf("Bad variant:") === 0) say("One of the items in your cart has a size or colour that is not available.");
            else if (err === "Empty cart") say("Your cart is empty.");
            else say("Sorry, checkout is unavailable right now. Please try again shortly.");
          })
          .catch(function () { btn.disabled = false; say("Sorry, checkout is unavailable right now. Please try again shortly."); });
        return;
      }
      say("Checkout coming soon!");
    });
  }

  /* ---------- product cards ---------- */
  function cardHTML(p) {
    var badges = "";
    if (!p.inStock) badges += '<span class="badge badge-out">Sold out</span>';
    else if (p.preorder) badges += '<span class="badge badge-preorder">Pre-order</span>';
    var dots = (p.colours || []).map(function (c) { return '<span class="swatch-dot" style="background:' + esc(c.hex) + '" title="' + esc(c.name) + '"></span>'; }).join("");
    var t = thumb(p.images[0]), srcset = t ? ' srcset="' + esc(abs(t)) + ' 480w, ' + esc(abs(p.images[0])) + ' 900w" sizes="(max-width:600px) 50vw, 300px"' : "";
    return '<a class="card" href="' + productUrl(p) + '">' +
      '<div class="card-media"><img src="' + esc(abs(p.images[0])) + '"' + srcset + ' alt="' + esc(p.name) + '" width="600" height="600" loading="lazy" decoding="async">' + badges + '</div>' +
      '<div class="card-body"><div class="card-cat">' + esc(p.category) + '</div><div class="card-title">' + esc(p.name) + '</div>' +
      '<div class="card-price">' + money(p.price) + '</div><div class="swatches" aria-label="' + (p.colours || []).length + ' colours">' + dots + '</div></div></a>';
  }
  function renderFeatured() {
    var el = $("#featured"); if (!el) return;
    loadProducts().then(function (ps) { var f = ps.filter(function (p) { return p.featured; }); el.innerHTML = (f.length ? f : ps.slice(0, 4)).map(cardHTML).join(""); })
      .catch(function () { el.innerHTML = '<p class="small">Products could not be loaded.</p>'; });
  }
  function renderCatalog() {
    var el = $("#catalog"); if (!el) return;
    loadProducts().then(function (ps) {
      var cats = ["All"]; ps.forEach(function (p) { if (cats.indexOf(p.category) < 0) cats.push(p.category); });
      var fil = $("#filters"), params = new URLSearchParams(location.search), active = params.get("category") || "All";
      function draw() {
        fil.innerHTML = cats.map(function (c) { return '<button type="button" class="chip" aria-pressed="' + (c === active) + '" data-cat="' + esc(c) + '">' + esc(c) + '</button>'; }).join("");
        var list = active === "All" ? ps : ps.filter(function (p) { return p.category === active; });
        el.innerHTML = list.map(cardHTML).join("") || '<p class="small">No products in this category yet.</p>';
        $("#result-count").textContent = list.length + (list.length === 1 ? " product" : " products");
      }
      fil.addEventListener("click", function (e) { var b = e.target.closest(".chip"); if (!b) return; active = b.dataset.cat; history.replaceState(null, "", active === "All" ? "shop.html" : "shop.html?category=" + encodeURIComponent(active)); draw(); });
      draw();
    }).catch(function () { el.innerHTML = '<p class="small">Products could not be loaded.</p>'; });
  }

  /* ---------- product detail ---------- */
  function setMeta(sel, attr, val) { var m = $(sel); if (m) m.setAttribute(attr, val); }
  function renderPDP() {
    var el = $("#pdp"); if (!el) return;
    var id = el.dataset.id || new URLSearchParams(location.search).get("id");
    loadProducts().then(function (ps) {
      var p = findProduct(ps, id);
      if (p && !el.dataset.id && location.replace) { location.replace(productUrl(p)); return; }
      if (!p) { el.innerHTML = '<div class="empty" style="grid-column:1/-1"><h1>Product not found</h1><p>It may have sold out or moved.</p><a class="btn" href="/shop.html">Back to shop</a></div>'; return; }
      if (!el.dataset.id) { // pre-rendered pages (/products/<id>/) already carry their own title and meta
        document.title = p.name + " | NS Strong Clothing Co.";
        setMeta('meta[name="description"]', "content", p.description);
      }
      var crumb = $("#crumb-name"); if (crumb) crumb.textContent = p.name;
      var c0 = p.colours[0].name, s0 = p.sizes.length === 1 ? p.sizes[0] : "";
      var colours = p.colours.map(function (c, i) {
        return '<label class="opt opt-colour" title="' + esc(c.name) + '"><input type="radio" name="colour" value="' + esc(c.name) + '"' + (i === 0 ? " checked" : "") + '><span style="background:' + esc(c.hex) + '"><span class="sr-only">' + esc(c.name) + '</span></span></label>';
      }).join("");
      var sizes = p.sizes.map(function (s) {
        return '<label class="opt"><input type="radio" name="size" value="' + esc(s) + '"' + (s === s0 ? " checked" : "") + '><span>' + esc(s) + '</span></label>';
      }).join("");
      var details = (p.details || []).map(function (d) { return "<li>✓ " + esc(d) + "</li>"; }).join("");
      var heroSrc = imageFor(p, c0);
      var heroThumb = thumb(String(heroSrc).replace(/^\//, ""));
      var heroSet = heroThumb ? ' srcset="' + esc(abs(heroThumb)) + ' 480w, ' + esc(heroSrc) + ' 900w" sizes="(max-width:820px) 100vw, 50vw"' : "";
      el.innerHTML =
        '<div class="pdp-media"><img id="pdp-img" src="' + esc(heroSrc) + '"' + heroSet + ' alt="' + esc(p.name + " in " + c0) + '" width="900" height="900" fetchpriority="high"></div>' +
        '<div><div class="card-cat">' + esc(p.category) + '</div><h1>' + esc(p.name) + '</h1>' +
        '<div class="price">' + money(p.price) + ' <span class="small">CAD</span></div>' +
        '<p>' + esc(p.description) + '</p>' +
        (p.shipsFrom === "US" && p.shippingNote ? '<p class="notice"><strong>Designed in Nova Scotia, printed in the US.</strong> ' + esc(p.shippingNote) + '</p>' : "") +
        preorderNotice(p) +
        '<form id="add-form" novalidate>' +
        '<fieldset class="option-group"><legend>Colour: <span id="colour-name">' + esc(c0) + '</span></legend><div class="options">' + colours + '</div></fieldset>' +
        '<fieldset class="option-group"><legend>Size</legend><div class="options">' + sizes + '</div></fieldset>' +
        '<p class="small" id="size-error" role="alert" hidden style="color:#c8102e">Please choose a size.</p>' +
        '<div class="pdp-actions"><div class="qty"><button type="button" data-q="-1" aria-label="Decrease quantity">−</button><input id="qty" type="number" min="1" max="99" value="1" aria-label="Quantity"><button type="button" data-q="1" aria-label="Increase quantity">+</button></div>' +
        '<button class="btn" type="submit"' + (p.inStock ? "" : " disabled") + '>' + ctaLabel(p) + '</button></div></form>' +
        '<ul class="perks">' + details + '<li>' + originPerk(p) + '</li><li>↩ Easy 30-day returns on unworn items</li></ul></div>';
      var form = $("#add-form");
      function applySizes(colourName) {
        var cc = p.colours.filter(function (c) { return c.name === colourName; })[0];
        var allowed = (cc && cc.sizes) || p.sizes;
        form.querySelectorAll('input[name="size"]').forEach(function (i) {
          var ok = allowed.indexOf(i.value) > -1;
          i.disabled = !ok; i.parentNode.classList.toggle("opt-disabled", !ok);
          if (!ok && i.checked) i.checked = false;
        });
      }
      applySizes(c0);
      form.addEventListener("change", function (e) {
        if (e.target.name === "colour") {
          applySizes(e.target.value);
          $("#colour-name").textContent = e.target.value;
          var img = $("#pdp-img");
          var next = imageFor(p, e.target.value);
          var nextThumb = thumb(String(next).replace(/^\//, ""));
          img.src = next;
          img.alt = p.name + " in " + e.target.value;
          if (nextThumb) { img.srcset = abs(nextThumb) + " 480w, " + next + " 900w"; img.sizes = "(max-width:820px) 100vw, 50vw"; }
        }
        if (e.target.name === "size") $("#size-error").hidden = true;
      });
      form.addEventListener("click", function (e) {
        var b = e.target.closest("button[data-q]"); if (!b) return;
        var q = $("#qty");
        var next = (parseInt(q.value, 10) || 1) + parseInt(b.dataset.q, 10);
        if (next > 99) toast("Maximum quantity is 99");
        q.value = Math.max(1, Math.min(99, next));
      });
      form.addEventListener("submit", function (e) {
        e.preventDefault(); if (!p.inStock) return;
        var size = (form.querySelector('input[name="size"]:checked') || {}).value;
        var colour = (form.querySelector('input[name="colour"]:checked') || {}).value;
        if (!size) { $("#size-error").hidden = false; return; }
        var capped = addToCart({ id: p.id, size: size, colour: colour, qty: Math.max(1, Math.min(99, parseInt($("#qty").value, 10) || 1)) });
        toast(capped ? "Added to cart. Maximum quantity is 99." : "Added to cart"); openDrawer();
      });
    }).catch(function () { el.innerHTML = '<p class="small">Product could not be loaded.</p>'; });
  }

  /* ---------- contact ---------- */
  function initContact() {
    var form = $("#contact-form"); if (!form) return;
    var emailEl = $("#contact-email");
    if (CFG.contactEmail && emailEl) { emailEl.innerHTML = 'Email us at <a href="mailto:' + esc(CFG.contactEmail) + '">' + esc(CFG.contactEmail) + '</a>.'; }
    if (CFG.formEndpoint) { form.action = CFG.formEndpoint; form.method = "POST"; return; }
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var status = $("#form-status");
      if (!CFG.contactEmail) { status.hidden = false; status.textContent = "Our contact inbox is being set up. Please check back soon."; return; }
      var d = new FormData(form);
      var body = "Name: " + d.get("name") + "\nEmail: " + d.get("email") + "\nOrder #: " + (d.get("order") || "-") + "\n\n" + d.get("message");
      window.location.href = "mailto:" + CFG.contactEmail + "?subject=" + encodeURIComponent("Website enquiry: " + (d.get("topic") || "General")) + "&body=" + encodeURIComponent(body);
    });
  }


  function initAccountPrompt() {
    var el = $("#thanks-account-prompt");
    if (!el) return;
    var base = ((CFG.checkout && CFG.checkout.workerUrl) || "https://checkout.nsstrongclothing.ca").replace(/\/$/, "");
    fetch(base + "/account/me", { credentials: "include" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
      if (d && d.email) el.hidden = true;
    }).catch(function () {});
  }

  function initSocial() {
    var s = CFG.social || {}, el = $("#social-links"); if (!el) return;
    var html = ["instagram", "facebook", "tiktok"].filter(function (k) { return s[k]; }).map(function (k) { return '<li><a href="' + esc(s[k]) + '" rel="noopener" target="_blank">' + k.charAt(0).toUpperCase() + k.slice(1) + "</a></li>"; }).join("");
    var col = el.closest("div");
    if (html) { el.innerHTML = html; if (col) col.hidden = false; }
    else if (col) col.hidden = true;
  }


  function initThankYou() {
    var root = $("#thank-you"); if (!root) return;
    var lead = $("#thanks-lead"), box = $("#order-summary"), emailNote = $("#thanks-email");
    var emailCopy = "Save your order number. A confirmation goes to the email address you entered at checkout, and we email tracking when the order ships. Stripe may also send a payment receipt.";
    var sid = new URLSearchParams(location.search).get("session_id") || "";
    var referrerHost = "";
    try { referrerHost = document.referrer ? new URL(document.referrer).hostname : ""; } catch (e) { referrerHost = ""; }
    var fromStripe = /(^|\.)stripe\.com$/i.test(referrerHost);
    if (sid || fromStripe) localStorage.removeItem(CART_KEY);
    updateCount();
    if (!sid) {
      if (fromStripe) {
        if (lead) lead.textContent = "Your payment was received. Your order number would normally appear here.";
        if (emailNote) emailNote.textContent = emailCopy;
      } else if (lead) {
        lead.textContent = "When a checkout finishes, your order number shows up on this page.";
      }
      return;
    }
    var base = ((CFG.checkout && CFG.checkout.workerUrl) || "https://checkout.nsstrongclothing.ca").replace(/\/$/, "");
    fetch(base + "/order?session_id=" + encodeURIComponent(sid))
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (res) {
        if (!res.ok || !res.d || !res.d.reference) {
          if (lead) lead.textContent = "Your payment was received. We couldn't load the order summary automatically — please keep your Stripe receipt as a record.";
          if (emailNote) emailNote.textContent = emailCopy;
          return;
        }
        var d = res.d;
        if (lead) {
          lead.innerHTML = "Your payment was received. Your order number is <strong>" + esc(d.reference) + "</strong>." +
            (d.testMode ? " This was a test order — no real charge was made." : "");
        }
        if (box) {
          var rows = (d.items || []).map(function (it) {
            return "<tr><td>" + esc(it.name) + (it.quantity > 1 ? " × " + it.quantity : "") + "</td><td>" + money((it.amount || 0) / 100) + "</td></tr>";
          }).join("");
          rows += "<tr class=\"muted\"><td>Shipping</td><td>" + money((d.shipping || 0) / 100) + "</td></tr>";
          if (d.tax) rows += "<tr class=\"muted\"><td>Tax</td><td>" + money(d.tax / 100) + "</td></tr>";
          rows += "<tr class=\"total\"><td>Total</td><td>" + money((d.total || 0) / 100) + " " + esc(d.currency || "CAD") + "</td></tr>";
          box.innerHTML = "<table class=\"order-table\">" + rows + "</table>";
          box.hidden = false;
        }
        if (emailNote) {
          emailNote.textContent = (d.email ? ("A record of this order is filed under " + d.email + ". ") : "") + emailCopy;
        }
      })
      .catch(function () {
        if (lead) lead.textContent = "Your payment was received. We couldn't load the order summary automatically — please keep your Stripe receipt as a record.";
        if (emailNote) emailNote.textContent = emailCopy;
      });
  }

  /* ---------- boot ---------- */
  document.addEventListener("DOMContentLoaded", function () {
    updateCount();
    var t = CFG.freeShippingThreshold, a = $("#announce-text");
    if (a && t) a.textContent = "Free shipping across Canada on orders over " + money(t).replace(".00", "") + " · Proudly Nova Scotian";
    var stb = $(".test-banner"); if (stb && !CFG.testMode) stb.remove();
    if (CFG.testMode && !stb) { var tb = document.createElement("div"); tb.className = "test-banner"; tb.setAttribute("role", "status"); tb.textContent = "TEST MODE: payments are not live. Use Stripe test card 4242 4242 4242 4242. No real charges."; document.body.insertBefore(tb, document.body.firstChild); }
    var y = $("#year"); if (y) y.textContent = new Date().getFullYear();
    var mt = $(".menu-toggle"), nav = $("#site-nav");
    function closeMenu(restore) { if (!nav || !nav.classList.contains("open")) return; nav.classList.remove("open"); if (mt) { mt.setAttribute("aria-expanded", "false"); if (restore) mt.focus(); } }
    if (mt) mt.addEventListener("click", function () { var o = nav.classList.toggle("open"); mt.setAttribute("aria-expanded", o); });
    if (nav) nav.addEventListener("click", function (e) { if (e.target.closest("a")) closeMenu(false); });
    $$("[data-open-cart]").forEach(function (b) { b.addEventListener("click", function (e) { e.preventDefault(); openDrawer(); }); });
    $$("[data-close-cart]").forEach(function (b) { b.addEventListener("click", closeDrawer); });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        if (document.body.classList.contains("drawer-open")) closeDrawer();
        else closeMenu(true);
        return;
      }
      if (e.key !== "Tab" || !document.body.classList.contains("drawer-open")) return;
      var dr = $("#cart-drawer"); if (!dr) return;
      var list = $$("a, button, input, select, textarea", dr).filter(function (el) { return !el.disabled && el.tabIndex !== -1; });
      if (!list.length) return;
      var first = list[0], last = list[list.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
    $$("[data-checkout]").forEach(function (b) { b.addEventListener("click", function () { checkout(b); }); });
    var db = $("#drawer-body"); if (db) bindLineEvents(db);
    var cl = $("#cart-lines"); if (cl) bindLineEvents(cl);
    document.addEventListener("cart:change", function () { if (document.body.classList.contains("drawer-open")) renderDrawer(); renderCartPage(); });
    window.addEventListener("storage", function (e) { if (e.key === CART_KEY) { updateCount(); renderCartPage(); } });
    initAccountPrompt();
    if (new URLSearchParams(location.search).get("checkout") === "cancelled") {
      var cancelMsg = $(".summary .checkout-msg") || $(".checkout-msg");
      if (cancelMsg) { cancelMsg.hidden = false; cancelMsg.textContent = "Checkout was cancelled. Your cart is still here."; }
    }
    initThankYou();
    renderFeatured(); renderCatalog(); renderPDP(); renderCartPage(); initContact(); initSocial();
  });
})();
