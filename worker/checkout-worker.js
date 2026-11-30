/**
 * NS Strong — checkout + fulfilment Worker (Cloudflare Workers free plan).
 * Deployed as `nsstrong-checkout` on https://checkout.nsstrongclothing.ca
 *
 * Routes
 *   POST /                         create a Stripe Checkout Session from the cart (browser, site origin only)
 *   GET  /order?session_id=cs_...  paid-order summary for the thank-you page (no secrets)
 *   POST /webhooks/stripe          Stripe `checkout.session.completed` -> Printful draft + (if Resend is on) order confirmation email
 *   POST /webhooks/printful/<tok>  Printful `package_shipped` etc. -> customer shipping email (Resend), owner alerts
 *   GET  /health                   which integrations are configured (booleans only, never values)
 *   POST /account/login            passwordless sign-in link (generic response, rate-limited)
 *   GET  /account/verify?token=    one-time 15-minute link; sets HttpOnly session cookie, redirects to /account/
 *   GET  /account/me               current session email (credentials)
 *   GET  /account/orders           order history for the signed-in email, including earlier guest orders
 *   POST /account/logout           clear session cookie
 *   POST /account/delete           delete account/session data (order records kept for tax)
 *
 * Secrets (Cloudflare dashboard or `wrangler secret put`, NEVER in this public repo)
 *   STRIPE_SECRET_KEY        restricted key (Checkout Sessions write)
 *   STRIPE_WEBHOOK_SECRET    whsec_... signing secret of the Stripe webhook endpoint
 *   PRINTFUL_API_TOKEN       Printful private token (store-level)
 *   PRINTFUL_WEBHOOK_TOKEN   random string that forms the secret Printful webhook path
 *   RESEND_API_KEY           (optional) enables order confirmation, shipping and alert emails
 * Plain vars (worker/wrangler.toml)
 *   PRINTFUL_AUTO_CONFIRM    "true" to send LIVE paid orders straight to production. Anything else = drafts only.
 *   EMAIL_FROM, OWNER_EMAIL, EMAIL_ENABLED
 *
 * Safety: an order is only ever confirmed (= charged by Printful and printed) when ALL of these hold:
 *   Stripe event livemode === true, the Stripe key is a live key, PRINTFUL_AUTO_CONFIRM === "true",
 *   and every cart line mapped to a Printful variant. Otherwise a draft is created for manual review.
 *
 * Prices are NEVER trusted from the browser: they are re-read from the live data/products.json.
 */
import { handleAccount, recordPaidOrder, updateOrderShipment, orderFromStripeSession, sessionEmail } from "./account.js";

const SITE = "https://nsstrongclothing.ca";
const FREE_SHIPPING_OVER_CENTS = 10000;   // $100.00 CAD
const STANDARD_SHIPPING_CENTS = 1200;     // flat Canada rate for mixed / apparel carts
const STICKER_SHIPPING_CENTS = 899;       // sticker-only carts (covers Printful ship + HST; see comment below)
// Printful STANDARD to every Canadian province, CAD, sticker sheet (variant 12917), incl. tax on shipping:
//   1 sheet  ship $6.59  + up to 15% (PE/NB/NL/QC) = $7.58
//   2 sheets ship $6.69  + 15% = $7.69
//   3 sheets ship $6.79  + 15% = $7.81
//   8 sheets (just under the $100 free-shipping threshold) ship $7.29 + 15% = $8.38
// $8.99 covers the worst case below $100, including Stripe's 2.9% on the shipping line.
const PRINTFUL_API = "https://api.printful.com";
const STRIPE_TOLERANCE_SECONDS = 300;
// Old product URLs and saved carts. Same map as assets/js/store.js.
const LEGACY_IDS = { "bluenose-tee": "schooner-strong-tee", "saltire-hoodie": "salt-water-strong-hoodie" };

function canonId(id) {
  return Object.prototype.hasOwnProperty.call(LEGACY_IDS, id) ? LEGACY_IDS[id] : id;
}

/** Validate and merge cart lines. Prices are not read from the client. */
export function parseCartItems(items) {
  if (!Array.isArray(items) || items.length === 0 || items.length > 40) return { error: "Empty cart" };
  const merged = new Map();
  for (const it of items) {
    if (!it || typeof it !== "object") return { error: "Invalid item" };
    const id = canonId(typeof it.id === "string" ? it.id.trim() : "");
    const colour = typeof it.colour === "string" ? it.colour.trim() : "";
    const size = typeof it.size === "string" ? it.size.trim() : "";
    if (!/^[a-z0-9-]{1,80}$/.test(id)) return { error: "Invalid item" };
    // "|" is the fulfilment metadata delimiter. Control characters are rejected too.
    if (!colour || colour.length > 80 || /[|\u0000-\u001f]/.test(colour)) return { error: "Invalid item" };
    if (!size || size.length > 40 || /[|\u0000-\u001f]/.test(size)) return { error: "Invalid item" };
    const qty = Number(it.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) return { error: "Invalid item" };
    const key = `${id}\n${colour}\n${size}`;
    const prev = merged.get(key);
    if (prev) prev.qty = Math.min(99, prev.qty + qty);
    else merged.set(key, { id, colour, size, qty });
  }
  const clean = [...merged.values()];
  if (!clean.length || clean.length > 40) return { error: "Empty cart" };
  return { items: clean };
}

/**
 * Re-price a cleaned cart from the catalogue. Shipping rules match the storefront:
 * free at $100+, otherwise $8.99 for sticker-only carts and $12 otherwise.
 */
export function priceCart(items, catalog) {
  if (!Array.isArray(catalog)) return { error: "Catalog unavailable" };
  const lines = [];
  let subtotal = 0;
  for (const it of items) {
    const p = catalog.find((x) => x && x.id === it.id);
    if (!p || !p.inStock || !Number.isFinite(Number(p.price)) || Number(p.price) <= 0) return { error: `Unavailable: ${it.id}` };
    const colours = Array.isArray(p.colours) ? p.colours : [];
    const col = colours.find((c) => c && c.name === it.colour);
    const sizes = (col && col.sizes) || p.sizes || [];
    if (!col || !Array.isArray(sizes) || !sizes.includes(it.size)) return { error: `Bad variant: ${it.id}` };
    const cents = Math.round(Number(p.price) * 100);
    if (!Number.isInteger(cents) || cents <= 0) return { error: `Unavailable: ${it.id}` };
    subtotal += cents * it.qty;
    lines.push({ id: p.id, name: p.name, colour: it.colour, size: it.size, qty: it.qty, cents, shippingClass: p.shippingClass || "" });
  }
  const stickerOnly = lines.length > 0 && lines.every((l) => l.shippingClass === "sticker");
  const ship = subtotal >= FREE_SHIPPING_OVER_CENTS ? 0 : (stickerOnly ? STICKER_SHIPPING_CENTS : STANDARD_SHIPPING_CENTS);
  return { lines, subtotal, ship, stickerOnly };
}

const cors = () => ({
  "Access-Control-Allow-Origin": SITE,
  "Access-Control-Allow-Credentials": "true",
  "Vary": "Origin",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
});
const jsonResponse = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...extra } });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (path === "/") return await handleCheckout(request, env);
      if (path === "/order") return await handleOrderLookup(request, env);
      if (path === "/health" && request.method === "GET") return health(env);
      if (path.startsWith("/account")) return await handleAccount(request, env, sendEmail);
      if (path === "/webhooks/stripe" && request.method === "POST") return await handleStripeWebhook(request, env, ctx);
      if (path.startsWith("/webhooks/printful/") && request.method === "POST") return await handlePrintfulWebhook(request, env, path, ctx);
      return new Response("Not found", { status: 404 });
    } catch (e) {
      console.error("unhandled", e && e.stack || e);
      return jsonResponse({ error: "Internal error" }, 500);
    }
  },
};

/* ------------------------------------------------------------------ */
/* Checkout                                                            */
/* ------------------------------------------------------------------ */
async function handleCheckout(request, env) {
  const origin = request.headers.get("Origin") || "";
  if (request.method === "OPTIONS") return new Response(null, { headers: cors() });
  if (request.method !== "POST") return new Response("Not found", { status: 404 });
  if (origin !== SITE) return jsonResponse({ error: "Forbidden origin" }, 403);
  const json = (obj, status = 200) => jsonResponse(obj, status, cors());
  if (!env.STRIPE_SECRET_KEY) return json({ error: "Checkout is not configured" }, 503);
  let body;
  try { body = await request.json(); }
  catch { return json({ error: "Invalid item" }, 400); }
  const parsed = parseCartItems(body && body.items);
  if (parsed.error) return json({ error: parsed.error }, 400);
  let catalogRes;
  try {
    catalogRes = await fetch(`${SITE}/data/products.json`, { cf: { cacheTtl: 60 } });
  } catch (e) {
    console.error("catalog fetch failed", e && e.message || e);
    return json({ error: "Catalog unavailable" }, 503);
  }
  if (!catalogRes.ok) return json({ error: "Catalog unavailable" }, 503);
  let catalogJson;
  try { catalogJson = await catalogRes.json(); }
  catch { return json({ error: "Catalog unavailable" }, 503); }
  const priced = priceCart(parsed.items, catalogJson.products || []);
  if (priced.error) return json({ error: priced.error }, 400);
  try {
    const form = new URLSearchParams();
    form.set("mode", "payment");
    form.set("success_url", `${SITE}/thank-you.html?session_id={CHECKOUT_SESSION_ID}`);
    form.set("cancel_url", `${SITE}/cart.html?checkout=cancelled`);
    form.set("shipping_address_collection[allowed_countries][0]", "CA");
    form.set("phone_number_collection[enabled]", "true");
    form.set("metadata[nss_v]", "1");
    // Prefill Stripe's email when a signed-in session cookie is present. Never required; never blocks checkout.
    try {
      const signedIn = await sessionEmail(env, request);
      if (signedIn) form.set("customer_email", signedIn);
    } catch (e) { console.error("session email prefill failed", e && e.message || e); }
    // Uncomment if you enable Stripe Tax (extra Stripe fee) to auto-calculate GST/HST:
    // form.set("automatic_tax[enabled]", "true");
    priced.lines.forEach((it, i) => {
      form.set(`line_items[${i}][quantity]`, String(it.qty));
      form.set(`line_items[${i}][price_data][currency]`, "cad");
      form.set(`line_items[${i}][price_data][unit_amount]`, String(it.cents));
      form.set(`line_items[${i}][price_data][product_data][name]`, `${it.name} (${it.colour} / ${it.size})`);
      form.set(`line_items[${i}][price_data][product_data][metadata][product_id]`, it.id);
      // Compact fulfilment line, read back by the Stripe webhook: id|colour|size|qty|unitCents
      form.set(`metadata[i${i}]`, [it.id, it.colour, it.size, it.qty, it.cents].join("|"));
    });
    const shipName = priced.ship === 0 ? "Free shipping (Canada)" : priced.stickerOnly ? "Sticker shipping (Canada)" : "Standard shipping (Canada)";
    form.set("shipping_options[0][shipping_rate_data][type]", "fixed_amount");
    form.set("shipping_options[0][shipping_rate_data][display_name]", shipName);
    form.set("shipping_options[0][shipping_rate_data][fixed_amount][amount]", String(priced.ship));
    form.set("shipping_options[0][shipping_rate_data][fixed_amount][currency]", "cad");
    const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: form,
    });
    const session = await res.json().catch(() => ({}));
    if (!res.ok || !session.url) {
      console.error("stripe session failed", res.status, session.error && session.error.message || "");
      return json({ error: "Payment could not be started" }, 502);
    }
    return json({ url: session.url });
  } catch (e) {
    console.error("checkout failed", e && e.message || e);
    return json({ error: "Payment could not be started" }, 502);
  }
}

const ORDER_REF_PREFIX = "NS-";
function formatOrderRef(hashHex) {
  return ORDER_REF_PREFIX + hashHex.slice(0, 8).toUpperCase();
}

async function handleOrderLookup(request, env) {
  const origin = request.headers.get("Origin") || "";
  if (request.method === "OPTIONS") return new Response(null, { headers: cors() });
  if (request.method !== "GET") return new Response("Not found", { status: 404 });
  if (origin && origin !== SITE) return jsonResponse({ error: "Forbidden origin" }, 403, cors());
  if (!env.STRIPE_SECRET_KEY) return jsonResponse({ error: "Checkout is not configured" }, 503, cors());
  const id = new URL(request.url).searchParams.get("session_id") || "";
  if (!/^cs_(test|live)_[A-Za-z0-9]{8,128}$/.test(id)) return jsonResponse({ error: "Not found" }, 404, cors());
  const res = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(id)}?expand[]=line_items`, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  });
  const session = await res.json();
  if (!res.ok || session.payment_status !== "paid") return jsonResponse({ error: "Not found" }, 404, cors());
  const items = ((session.line_items && session.line_items.data) || []).map((li) => ({
    name: li.description,
    quantity: li.quantity,
    amount: li.amount_total,
  }));
  return jsonResponse({
    reference: formatOrderRef(await sha256Hex(session.id)),
    status: "paid",
    currency: (session.currency || "cad").toUpperCase(),
    items,
    subtotal: session.amount_subtotal || 0,
    shipping: (session.shipping_cost && session.shipping_cost.amount_total) || 0,
    tax: (session.total_details && session.total_details.amount_tax) || 0,
    total: session.amount_total || 0,
    email: (session.customer_details && session.customer_details.email) || null,
    testMode: session.livemode === false,
  }, 200, cors());
}

function health(env) {
  return jsonResponse({
    ok: true,
    checkout: !!env.STRIPE_SECRET_KEY,
    stripeKeyMode: env.STRIPE_SECRET_KEY ? (isTestKey(env.STRIPE_SECRET_KEY) ? "test" : "live") : null,
    stripeWebhook: !!env.STRIPE_WEBHOOK_SECRET,
    printful: !!env.PRINTFUL_API_TOKEN,
    printfulWebhook: !!env.PRINTFUL_WEBHOOK_TOKEN,
    email: !!env.RESEND_API_KEY && env.EMAIL_ENABLED !== "false",
    autoConfirmLiveOrders: env.PRINTFUL_AUTO_CONFIRM === "true",
    accounts: !!env.DB,
  });
}

const isTestKey = (k) => /^(sk|rk)_test_/.test(k || "");


async function persistAccountOrder(env, session, result) {
  if (!env.DB) return;
  const preorderLines = (result && result.preorderLines) || [];
  const named = [];
  for (let i = 0; i < 40; i++) {
    const raw = session.metadata && session.metadata[`i${i}`];
    if (!raw) break;
    const parts = String(raw).split("|");
    if (parts.length !== 5) continue;
    const [id, colour, size, qty, cents] = parts;
    const pre = preorderLines.find((l) => l.id === id && l.colour === colour && l.size === size);
    named.push({ id, name: (pre && pre.name) || id, colour, size, qty: parseInt(qty, 10) || 1, cents: parseInt(cents, 10) || 0, preorder: !!pre });
  }
  const order = orderFromStripeSession(session, {
    printfulId: result && result.printfulOrderId,
    preorderLines,
    namedLines: named,
    isTest: session.livemode === false,
  });
  const orderRef = formatOrderRef(await sha256Hex(session.id));
  await recordPaidOrder(env, order, orderRef);
}

/* ------------------------------------------------------------------ */
/* Stripe webhook -> Printful order                                    */
/* ------------------------------------------------------------------ */
async function handleStripeWebhook(request, env) {
  if (!env.STRIPE_WEBHOOK_SECRET) return jsonResponse({ error: "Stripe webhook not configured" }, 503);
  const body = await request.text();
  const ok = await verifyStripeSignature(body, request.headers.get("Stripe-Signature") || "", env.STRIPE_WEBHOOK_SECRET);
  if (!ok) return jsonResponse({ error: "Bad signature" }, 400);
  let event;
  try { event = JSON.parse(body); }
  catch { return jsonResponse({ error: "Bad payload" }, 400); }
  if (!event || typeof event !== "object" || !event.type) return jsonResponse({ error: "Bad payload" }, 400);
  if (!["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type)) {
    return jsonResponse({ received: true, ignored: event.type });
  }
  const session = event.data && event.data.object;
  if (!session || !session.id) return jsonResponse({ error: "Bad payload" }, 400);
  if (session.payment_status !== "paid") return jsonResponse({ received: true, ignored: "not paid yet" });
  const result = await createPrintfulOrder(session, event, env);
  if (result.error) {
    console.error("printful order failed", JSON.stringify(result));
    return jsonResponse({ error: result.error }, 502); // Stripe retries for up to 3 days
  }
  // Store a copy for the optional account page. Failures here must not affect fulfilment.
  try {
    await persistAccountOrder(env, session, result);
  } catch (e) { console.error("account order record failed", e && e.message || e); }
  // First successful fulfilment only: Resend is a no-op until RESEND_API_KEY is set.
  if (!result.duplicate) {
    try {
      const onceKey = `confirm:${session.id}`;
      if (await claimOnce(onceKey)) {
        const sent = await sendOrderConfirmation(env, session, result.preorderLines || []);
        if (!sent) await forgetOnce(onceKey);
      }
    }
    catch (e) { console.error("order confirmation email failed", e && e.message || e); }
    try {
      if ((result.preorderLines || []).length) {
        const noticeKey = `preorder-notice:${session.id}`;
        if (await claimOnce(noticeKey)) {
          const sent = await sendPreorderOwnerNotice(env, session, result.preorderLines);
          if (!sent) await forgetOnce(noticeKey);
        }
      }
    }
    catch (e) { console.error("preorder owner email failed", e && e.message || e); }
  }
  return jsonResponse({ received: true, ...result });
}

async function verifyStripeSignature(payload, header, secret) {
  const parts = Object.create(null);
  const v1 = [];
  for (const kv of String(header || "").split(",")) {
    const i = kv.indexOf("=");
    if (i < 0) continue;
    const k = kv.slice(0, i).trim();
    const v = kv.slice(i + 1).trim();
    if (k === "v1" && v) v1.push(v);
    else if (k && v) parts[k] = v;
  }
  const t = parseInt(parts.t, 10);
  if (!t || !v1.length) return false;
  if (Math.abs(Date.now() / 1000 - t) > STRIPE_TOLERANCE_SECONDS) return false;
  const expected = await hmacHex(secret, `${t}.${payload}`);
  return v1.some((sig) => timingSafeEqual(sig, expected));
}

async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sha256Hex(msg) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(msg));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
/** Compare secrets without leaking the length. Both sides are hashed to a fixed width first. */
export async function secretEqual(a, b) {
  const ha = await sha256Hex("nss1:" + String(a ?? ""));
  const hb = await sha256Hex("nss1:" + String(b ?? ""));
  return timingSafeEqual(ha, hb);
}

async function printful(env, method, path, body) {
  const res = await fetch(PRINTFUL_API + path, {
    method,
    headers: { Authorization: `Bearer ${env.PRINTFUL_API_TOKEN}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch (_) {}
  return { status: res.status, ok: res.ok, data };
}

/** Exported for local testing. */
export async function buildPrintfulOrder(session, event, env, mapping, catalog) {
  const lines = [];
  const unmapped = [];
  const preorderLines = [];
  const catalogById = Object.create(null);
  const list = catalog && Array.isArray(catalog.products) ? catalog.products : (Array.isArray(catalog) ? catalog : []);
  for (const p of list) { if (p && p.id) catalogById[p.id] = p; }
  for (let i = 0; i < 40; i++) {
    const raw = session.metadata && session.metadata[`i${i}`];
    if (!raw) break;
    const parts = String(raw).split("|");
    // id|colour|size|qty|unitCents — a delimiter inside a field would shift the columns.
    if (parts.length !== 5) { unmapped.push(String(raw).slice(0, 80)); continue; }
    const [id, colour, size, qty, cents] = parts;
    lines.push({ id, colour, size, qty: parseInt(qty, 10) || 1, cents: parseInt(cents, 10) || 0 });
  }
  const items = [];
  for (const l of lines) {
    const cat = catalogById[l.id];
    const prod = mapping.products && mapping.products[l.id];
    // Pre-order / local (Allen) lines must never be sent to Printful.
    if ((cat && cat.preorder) || (prod && prod.preorder)) {
      preorderLines.push({ id: l.id, name: (cat && cat.name) || l.id, colour: l.colour, size: l.size, qty: l.qty, cents: l.cents });
      continue;
    }
    const variantId = prod && prod.variants && prod.variants[`${l.colour}|${l.size}`];
    const colourCfg = prod && prod.colours && prod.colours[l.colour];
    if (!variantId || !colourCfg) { unmapped.push(`${l.id} (${l.colour} / ${l.size}) x${l.qty}`); continue; }
    const tone = colourCfg.tone || "light";
    const files = (prod.placements || []).map((pl) => {
      const f = { type: pl.type, url: pl.art[tone] || pl.art.light };
      if (pl.position) f.position = { ...pl.position, limit_to_print_area: true };
      return f;
    });
    items.push({
      variant_id: variantId,
      quantity: l.qty,
      name: `${l.id} — ${l.colour} / ${l.size}`,
      retail_price: (l.cents / 100).toFixed(2),
      files,
      options: prod.options || [],
    });
  }
  const sd = (session.collected_information && session.collected_information.shipping_details) || session.shipping_details || {};
  const addr = sd.address || {};
  const cd = session.customer_details || {};
  const live = event.livemode === true && !isTestKey(env.STRIPE_SECRET_KEY);
  const confirm = live && env.PRINTFUL_AUTO_CONFIRM === "true" && unmapped.length === 0 && items.length > 0;
  const externalId = "ns" + (await sha256Hex(session.id)).slice(0, 30); // Printful external_id max 32 chars
  const order = {
    external_id: externalId,
    shipping: "STANDARD",
    recipient: {
      name: sd.name || cd.name || "Customer",
      address1: addr.line1 || "",
      address2: addr.line2 || undefined,
      city: addr.city || "",
      state_code: addr.state || "",
      country_code: addr.country || "CA",
      zip: addr.postal_code || "",
      phone: cd.phone || undefined,
      email: cd.email || undefined,
    },
    items,
    retail_costs: {
      currency: (session.currency || "cad").toUpperCase(),
      subtotal: ((session.amount_subtotal || 0) / 100).toFixed(2),
      shipping: (((session.shipping_cost && session.shipping_cost.amount_total) || 0) / 100).toFixed(2),
      tax: (((session.total_details && session.total_details.amount_tax) || 0) / 100).toFixed(2),
    },
    packing_slip: {
      email: env.OWNER_EMAIL || "hello@nsstrongclothing.ca",
      message: "Thanks for supporting NS Strong Clothing Co.!",
      store_name: "NS Strong Clothing Co.",
      custom_order_id: session.id.slice(-12),
    },
  };
  return { order, confirm, live, unmapped, lines, preorderLines };
}

async function createPrintfulOrder(session, event, env) {
  if (!env.PRINTFUL_API_TOKEN) {
    // Still allow pre-order-only checkouts to complete emails even if Printful is unset.
    const catalog = await fetchCatalog(env);
    const built = await buildPrintfulOrder(session, event, env, { products: {} }, catalog);
    if (built.order.items.length) return { error: "Printful not configured" };
    return { skipped: "no-printful-items", preorderOnly: built.preorderLines.length > 0, unmapped: built.unmapped, preorderLines: built.preorderLines, live: built.live };
  }
  const [mapping, catalog] = await Promise.all([
    (await fetch(`${SITE}/data/fulfillment.json`, { cf: { cacheTtl: 60 } })).json(),
    fetchCatalog(env),
  ]);
  const { order, confirm, live, unmapped, preorderLines } = await buildPrintfulOrder(session, event, env, mapping, catalog);

  // Pre-order-only (or otherwise empty) carts must not depend on Printful being up.
  if (!order.items.length) {
    if (!unmapped.length) {
      return { skipped: "no-printful-items", preorderOnly: preorderLines.length > 0, unmapped, preorderLines, live };
    }
    await notifyOwner(env, `Order needs manual fulfilment (${session.id})`,
      `No cart lines could be mapped to Printful. Unmapped: ${unmapped.join(", ")}. Stripe session: ${session.id}`);
    return { skipped: "no mappable items", unmapped, preorderLines };
  }

  // Idempotency: Stripe can deliver the same event more than once.
  const existing = await printful(env, "GET", `/orders/@${encodeURIComponent(order.external_id)}`);
  if (existing.ok && existing.data && existing.data.result && existing.data.result.id) {
    return { duplicate: true, printfulOrderId: existing.data.result.id, status: existing.data.result.status };
  }
  // Only a confirmed miss may create an order. A 5xx or network blip must not place a second one.
  if (existing.status !== 404) return { error: `Printful lookup ${existing.status || "failed"}` };
  const res = await printful(env, "POST", `/orders${confirm ? "?confirm=1" : ""}`, order);
  if (!res.ok) return { error: `Printful ${res.status}: ${res.data && (res.data.error && res.data.error.message || res.data.result) || "unknown"}` };
  const pfOrder = res.data.result;
  if (!confirm || unmapped.length) {
    await notifyOwner(env, `${live ? "" : "[TEST] "}Printful draft order ${pfOrder.id} needs review`,
      `A ${live ? "LIVE" : "test"} Stripe checkout created Printful DRAFT order ${pfOrder.id} (${pfOrder.status}).\n` +
      (unmapped.length ? `Unmapped lines to fulfil manually: ${unmapped.join(", ")}\n` : "") +
      `Review and confirm it in the Printful dashboard if it should be produced.\nStripe session: ${session.id}`);
  }
  return { printfulOrderId: pfOrder.id, status: pfOrder.status, confirmed: confirm, live, unmapped, preorderLines };
}

/* ------------------------------------------------------------------ */
/* Printful webhook -> customer email                                  */
/* ------------------------------------------------------------------ */
async function handlePrintfulWebhook(request, env, path) {
  const token = path.slice("/webhooks/printful/".length);
  if (!env.PRINTFUL_WEBHOOK_TOKEN || !(await secretEqual(token, env.PRINTFUL_WEBHOOK_TOKEN))) return new Response("Not found", { status: 404 });
  const evt = await request.json().catch(() => null);
  if (!evt || !evt.type) return jsonResponse({ error: "Bad payload" }, 400);
  const orderId = evt.data && evt.data.order && evt.data.order.id;
  if (!orderId) return jsonResponse({ received: true, ignored: evt.type });
  // Never trust the payload: re-read the order from Printful with our token (proves it is ours).
  const fetched = await printful(env, "GET", `/orders/${orderId}`);
  if (!fetched.ok) return jsonResponse({ received: true, ignored: "unknown order" });
  const order = fetched.data.result;

  if (evt.type === "package_shipped") {
    const shipId = evt.data.shipment && evt.data.shipment.id;
    const shipment = (order.shipments || []).find((s) => s.id === shipId) || (order.shipments || []).slice(-1)[0];
    if (!shipment) return jsonResponse({ received: true, ignored: "no shipment" });
    const onceKey = `ship:${order.id}:${shipment.id || shipment.tracking_number || "pkg"}`;
    if (!(await claimOnce(onceKey))) return jsonResponse({ received: true, emailed: false, duplicate: true });
    const sent = await sendShippingEmail(env, order, shipment);
    if (!sent) await forgetOnce(onceKey);
    try {
      const track = /^https:\/\//i.test(shipment.tracking_url || "") ? shipment.tracking_url : "";
      // Look up whether this order had pre-order lines so status can be partially_shipped.
      let preorder = false;
      if (env.DB) {
        const row = await env.DB.prepare("SELECT preorder FROM orders WHERE printful_id = ?").bind(String(order.id)).first();
        preorder = !!(row && row.preorder);
      }
      await updateOrderShipment(env, {
        printfulId: order.id,
        trackingUrl: track || null,
        trackingNumber: shipment.tracking_number || null,
        carrier: [shipment.carrier, shipment.service].filter(Boolean).join(" ").trim() || null,
        preorder,
      });
    } catch (e) { console.error("account shipment update failed", e && e.message || e); }
    return jsonResponse({ received: true, emailed: sent });
  }
  if (["order_failed", "order_canceled", "order_put_hold"].includes(evt.type)) {
    await notifyOwner(env, `Printful ${evt.type.replace("_", " ")}: order ${order.id}`,
      `Printful reported ${evt.type} for order ${order.id} (external ${order.external_id}). Reason: ${evt.data.reason || "n/a"}. Check the Printful dashboard.`);
    return jsonResponse({ received: true });
  }
  return jsonResponse({ received: true, ignored: evt.type });
}

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));


async function fetchCatalog(env) {
  try {
    const res = await fetch(`${SITE}/data/products.json`, { cf: { cacheTtl: 60 } });
    if (!res.ok) return { products: [] };
    return await res.json();
  } catch (e) {
    console.error("catalog fetch for fulfilment failed", e && e.message || e);
    return { products: [] };
  }
}

async function sendOrderConfirmation(env, session, preorderLines = []) {
  const to = session.customer_details && session.customer_details.email;
  if (!to) return false;
  const ref = formatOrderRef(await sha256Hex(session.id));
  let items = [];
  try {
    const liRes = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(session.id)}/line_items`, {
      headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
    });
    if (liRes.ok) {
      const li = await liRes.json();
      items = (li.data || []).map((x) => ({
        name: x.description,
        quantity: x.quantity,
        amount: x.amount_total,
      }));
    }
  } catch (e) {
    console.error("line item lookup for email failed", e && e.message || e);
  }
  if (!items.length) {
    for (let i = 0; i < 40; i++) {
      const raw = session.metadata && session.metadata[`i${i}`];
      if (!raw) break;
      const [id, colour, size, qty, cents] = raw.split("|");
      items.push({
        name: `${id} (${colour} / ${size})`,
        quantity: parseInt(qty, 10) || 1,
        amount: (parseInt(cents, 10) || 0) * (parseInt(qty, 10) || 1),
      });
    }
  }
  const cad = (cents) => new Intl.NumberFormat("en-CA", { style: "currency", currency: (session.currency || "cad").toUpperCase() }).format((cents || 0) / 100);
  const shipping = (session.shipping_cost && session.shipping_cost.amount_total) || 0;
  const tax = (session.total_details && session.total_details.amount_tax) || 0;
  const total = session.amount_total || 0;
  const first = ((session.customer_details && session.customer_details.name) || "").split(" ")[0] || "there";
  const itemLines = items.map((x) => `${x.quantity} × ${x.name} — ${cad(x.amount)}`);
  const preKeys = new Set((preorderLines || []).map((l) => `${l.id}|${l.colour}|${l.size}`));
  let otherCount = 0;
  for (let i = 0; i < 40; i++) {
    const raw = session.metadata && session.metadata[`i${i}`];
    if (!raw) break;
    const [id, colour, size] = raw.split("|");
    if (!preKeys.has(`${id}|${colour}|${size}`)) otherCount++;
  }
  const preorderNote = (preorderLines && preorderLines.length)
    ? ("\nThe following pre-order items are made locally in Nova Scotia and will ship separately in about 2–3 weeks:\n" +
      preorderLines.map((l) => `• ${l.qty} × ${l.name} (${l.colour} / ${l.size})`).join("\n") + "\n")
    : "";
  const trackNote = (preorderLines && preorderLines.length)
    ? (otherCount ? "We'll email you tracking information when your other items ship. Pre-order items ship separately.\n" : "We'll be in touch when your pre-order ships.\n")
    : "We'll email you tracking information when your order ships.\n";
  const subject = `Thanks for your NS Strong order ${ref}`;
  const testNote = session.livemode === false ? "\nThis was a test (sandbox) order. No real payment was captured.\n" : "";
  const text = `Hi ${first},\n\nThank you for your order with NS Strong Clothing Co.\n\nOrder number: ${ref}\n\n${itemLines.join("\n")}\n` +
    `Shipping: ${cad(shipping)}\n` + (tax ? `Tax: ${cad(tax)}\n` : "") + `Total: ${cad(total)} CAD\n` +
    testNote + preorderNote +
    `\n${trackNote}\nQuestions? Just reply to this email or write to hello@nsstrongclothing.ca.\n\nThanks for supporting NS Strong!\nNS Strong Clothing Co.\nLower Sackville, Nova Scotia, Canada\nhttps://nsstrongclothing.ca`;
  const rows = items.map((x) => `<tr><td style="padding:6px 0">${esc(String(x.quantity))} × ${esc(x.name)}</td><td style="padding:6px 0;text-align:right">${esc(cad(x.amount))}</td></tr>`).join("");
  const html = `<div style="font-family:Inter,Arial,sans-serif;color:#0b2545;max-width:560px">
<h2 style="font-family:'Barlow Condensed',Arial,sans-serif;letter-spacing:.5px">Thank you for your order</h2>
<p>Hi ${esc(first)},</p>
<p>We've received your payment. Your order number is <strong>${esc(ref)}</strong>.</p>
<table style="width:100%;border-collapse:collapse">${rows}
<tr><td style="padding:6px 0;color:#5b6b7b">Shipping</td><td style="padding:6px 0;text-align:right">${esc(cad(shipping))}</td></tr>
${tax ? `<tr><td style="padding:6px 0;color:#5b6b7b">Tax</td><td style="padding:6px 0;text-align:right">${esc(cad(tax))}</td></tr>` : ""}
<tr><td style="padding:8px 0;font-weight:700">Total</td><td style="padding:8px 0;text-align:right;font-weight:700">${esc(cad(total))} CAD</td></tr>
</table>
${session.livemode === false ? "<p><em>This was a test (sandbox) order. No real payment was captured.</em></p>" : ""}
${preorderNote ? `<p>${esc(preorderNote).replace(/\n/g, "<br>")}</p>` : ""}
<p>${esc(trackNote.trim())}</p>
<p>Questions? Just reply to this email or write to <a href="mailto:hello@nsstrongclothing.ca">hello@nsstrongclothing.ca</a>.</p>
<p>Thanks for supporting NS Strong!<br>NS Strong Clothing Co.<br>Lower Sackville, Nova Scotia, Canada</p></div>`;
  return sendEmail(env, { to, subject, text, html });
}

async function sendShippingEmail(env, order, shipment) {
  const to = order.recipient && order.recipient.email;
  if (!to) return false;
  const first = (order.recipient.name || "").split(" ")[0] || "there";
  const items = (order.items || []).map((i) => `${i.quantity} × ${i.name}`);
  const track = /^https:\/\//i.test(shipment.tracking_url || "") ? shipment.tracking_url : "";
  const subject = "Your NS Strong order is on its way";
  const text = `Hi ${first},\n\nGood news: your NS Strong Clothing order has shipped.\n\n${items.join("\n")}\n\n` +
    `Carrier: ${shipment.carrier || ""} ${shipment.service || ""}\nTracking number: ${shipment.tracking_number || ""}\n` +
    (track ? `Track it: ${track}\n` : "") +
    `\nQuestions? Just reply to this email or write to hello@nsstrongclothing.ca.\n\nThanks for supporting NS Strong!\nNS Strong Clothing Co.\nLower Sackville, Nova Scotia, Canada\nhttps://nsstrongclothing.ca`;
  const html = `<div style="font-family:Inter,Arial,sans-serif;color:#0b2545;max-width:560px">
<h2 style="font-family:'Barlow Condensed',Arial,sans-serif;letter-spacing:.5px">Your order is on its way</h2>
<p>Hi ${esc(first)},</p><p>Good news: your NS Strong Clothing order has shipped.</p>
<ul>${items.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
<p><strong>Carrier:</strong> ${esc(shipment.carrier)} ${esc(shipment.service)}<br><strong>Tracking number:</strong> ${esc(shipment.tracking_number)}</p>
${track ? `<p><a href="${esc(track)}" style="background:#c8102e;color:#fff;padding:10px 16px;text-decoration:none;border-radius:4px">Track your package</a></p>` : ""}
<p>Questions? Just reply to this email or write to <a href="mailto:hello@nsstrongclothing.ca">hello@nsstrongclothing.ca</a>.</p>
<p>Thanks for supporting NS Strong!<br>NS Strong Clothing Co.<br>Lower Sackville, Nova Scotia, Canada</p></div>`;
  return sendEmail(env, { to, subject, text, html });
}


async function sendPreorderOwnerNotice(env, session, preorderLines) {
  const ref = formatOrderRef(await sha256Hex(session.id));
  const sd = (session.collected_information && session.collected_information.shipping_details) || session.shipping_details || {};
  const addr = sd.address || {};
  const cd = session.customer_details || {};
  const itemList = (preorderLines || []).map((l) => `${l.qty} × ${l.name} — ${l.colour} / ${l.size}`).join("\n");
  const address = [
    sd.name || cd.name || "",
    addr.line1 || "",
    addr.line2 || "",
    [addr.city, addr.state, addr.postal_code].filter(Boolean).join(" "),
    addr.country || "CA",
    cd.email ? `Email: ${cd.email}` : "",
    cd.phone ? `Phone: ${cd.phone}` : "",
  ].filter((x) => String(x).trim()).join("\n");
  const subject = `Pre-order to fulfil through Allen Apparel (${ref})`;
  const text = `A paid order includes pre-order items to fulfil through Allen Apparel.\n\nOrder ${ref}\nStripe session: ${session.id}\n\nItems:\n${itemList}\n\nShip to:\n${address}\n`;
  return notifyOwner(env, subject, text);
}

async function notifyOwner(env, subject, text) {
  console.log("owner-notice:", subject, "|", text);
  return sendEmail(env, { to: env.OWNER_EMAIL || "hello@nsstrongclothing.ca", subject, text });
}

/** Best-effort dedupe for webhook retries. Cache is per-location, so it narrows duplicates; Printful external_id is the durable guard for orders. */
async function claimOnce(key) {
  try {
    if (typeof caches === "undefined" || !caches.default) return true;
    const req = new Request(`https://checkout.nsstrongclothing.ca/__once/${encodeURIComponent(key)}`);
    if (await caches.default.match(req)) return false;
    await caches.default.put(req, new Response("1", { headers: { "Cache-Control": "public, max-age=604800" } }));
    return true;
  } catch (e) {
    console.error("idempotency cache", e && e.message || e);
    return true;
  }
}
async function forgetOnce(key) {
  try {
    if (typeof caches === "undefined" || !caches.default) return;
    const req = new Request(`https://checkout.nsstrongclothing.ca/__once/${encodeURIComponent(key)}`);
    await caches.default.delete(req);
  } catch (_) {}
}

async function sendEmail(env, { to, subject, text, html }) {
  if (!env.RESEND_API_KEY || env.EMAIL_ENABLED === "false") {
    console.log("email disabled (no RESEND_API_KEY); would send:", subject, "->", to ? "recipient" : "none");
    return false;
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: env.EMAIL_FROM || "NS Strong Clothing <orders@nsstrongclothing.ca>",
      to: [to],
      reply_to: "hello@nsstrongclothing.ca",
      subject, text, ...(html ? { html } : {}),
    }),
  });
  if (!res.ok) console.error("resend error", res.status, await res.text());
  return res.ok;
}
