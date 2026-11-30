/**
 * Optional passwordless customer accounts.
 * Guest checkout does not use this module and must keep working if DB is unset.
 *
 * Session cookie is host-only on checkout.nsstrongclothing.ca
 * (HttpOnly; Secure; SameSite=Lax). nsstrongclothing.ca and
 * checkout.nsstrongclothing.ca are same-site (shared eTLD+1), so a
 * credentialed fetch from the storefront includes the cookie without
 * SameSite=None, which Safari ITP is more likely to block. A localStorage
 * bearer token would be readable by any XSS on the static site; the
 * HttpOnly cookie is not.
 */
export const SITE = "https://nsstrongclothing.ca";
export const CHECKOUT_HOST = "https://checkout.nsstrongclothing.ca";
export const SESSION_COOKIE = "nss_session";
export const LOGIN_TTL_MS = 15 * 60 * 1000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const RATE_WINDOW_MS = 15 * 60 * 1000;
export const RATE_EMAIL_MAX = 5;
export const RATE_IP_MAX = 10;
export const GENERIC_LOGIN_MESSAGE = "If that address can receive email from us, we've sent a sign-in link. It expires in 15 minutes and can be used once.";

const COOKIE_CLEAR = `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;

export async function sha256Hex(msg) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(msg));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hashToken(raw) {
  return sha256Hex(String(raw || ""));
}

export function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function normalizeEmail(raw) {
  if (typeof raw !== "string") return "";
  const email = raw.trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return "";
  // Practical validation: one @, no spaces, a dot in the domain.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return "";
  if (/[\u0000-\u001f|]/.test(email)) return "";
  return email;
}

export function nextRateState(row, now, max, windowMs) {
  if (!row || now - row.window_start >= windowMs) {
    return { allowed: true, window_start: now, count: 1 };
  }
  if (row.count >= max) {
    return { allowed: false, window_start: row.window_start, count: row.count };
  }
  return { allowed: true, window_start: row.window_start, count: row.count + 1 };
}

export function sessionCookieHeader(token, maxAgeSec) {
  const age = Number.isFinite(maxAgeSec) ? maxAgeSec : Math.floor(SESSION_TTL_MS / 1000);
  return `${SESSION_COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${age}`;
}

export function clearSessionCookieHeader() {
  return COOKIE_CLEAR;
}

export function parseCookie(header, name) {
  if (!header || !name) return "";
  const parts = String(header).split(/;\s*/);
  for (const p of parts) {
    const i = p.indexOf("=");
    if (i === -1) continue;
    if (p.slice(0, i) === name) return p.slice(i + 1);
  }
  return "";
}

export function clientIp(request) {
  return (request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "").split(",")[0].trim() || "unknown";
}

export function orderFromStripeSession(session, { printfulId, preorderLines, namedLines, isTest } = {}) {
  const email = normalizeEmail(session && session.customer_details && session.customer_details.email);
  const preKeys = new Set((preorderLines || []).map((l) => `${l.id}|${l.colour}|${l.size}`));
  let items = [];
  if (Array.isArray(namedLines) && namedLines.length) {
    items = namedLines.map((l) => ({
      id: l.id, name: l.name || l.id, colour: l.colour, size: l.size,
      qty: l.qty, cents: l.cents,
      preorder: !!(l.preorder || preKeys.has(`${l.id}|${l.colour}|${l.size}`)),
    }));
  } else if (session && session.metadata) {
    for (let i = 0; i < 40; i++) {
      const raw = session.metadata[`i${i}`];
      if (!raw) break;
      const parts = String(raw).split("|");
      if (parts.length !== 5) continue;
      const [id, colour, size, qty, cents] = parts;
      const pre = preKeys.has(`${id}|${colour}|${size}`);
      const named = (preorderLines || []).find((l) => l.id === id && l.colour === colour && l.size === size);
      items.push({ id, name: (named && named.name) || id, colour, size, qty: parseInt(qty, 10) || 1, cents: parseInt(cents, 10) || 0, preorder: pre });
    }
  }
  const anyPreorder = items.some((it) => it.preorder) || (preorderLines && preorderLines.length > 0);
  const allPreorder = items.length > 0 && items.every((it) => it.preorder);
  const shipping = (session && session.shipping_cost && session.shipping_cost.amount_total) || 0;
  const tax = (session && session.total_details && session.total_details.amount_tax) || 0;
  const created = session && session.created ? session.created * 1000 : Date.now();
  let shippingStatus = "processing";
  if (allPreorder) shippingStatus = "preorder";
  return {
    session_id: session && session.id,
    email,
    created_at: created,
    currency: ((session && session.currency) || "cad").toLowerCase(),
    subtotal_cents: (session && session.amount_subtotal) || 0,
    shipping_cents: shipping,
    tax_cents: tax,
    total_cents: (session && session.amount_total) || 0,
    items,
    shipping_status: shippingStatus,
    preorder: anyPreorder ? 1 : 0,
    printful_id: printfulId || null,
    is_test: isTest || session && session.livemode === false ? 1 : 0,
  };
}

export function publicOrder(row) {
  if (!row) return null;
  let items = [];
  try { items = JSON.parse(row.items_json || "[]"); } catch (_) { items = []; }
  return {
    orderRef: row.order_ref,
    date: new Date(row.created_at).toISOString(),
    currency: (row.currency || "cad").toUpperCase(),
    subtotalCents: row.subtotal_cents,
    shippingCents: row.shipping_cents,
    taxCents: row.tax_cents,
    totalCents: row.total_cents,
    items,
    shippingStatus: row.shipping_status,
    preorder: !!row.preorder,
    trackingUrl: row.tracking_url || null,
    trackingNumber: row.tracking_number || null,
    carrier: row.carrier || null,
    isTest: !!row.is_test,
  };
}

export async function allowRate(db, key, max, windowMs, now = Date.now()) {
  const row = await db.prepare("SELECT window_start, count FROM rate_limits WHERE key = ?").bind(key).first();
  const next = nextRateState(row, now, max, windowMs);
  await db.prepare("INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = excluded.count")
    .bind(key, next.window_start, next.count).run();
  return next.allowed;
}

async function currentSession(env, request) {
  if (!env.DB) return null;
  const raw = parseCookie(request.headers.get("Cookie") || "", SESSION_COOKIE);
  if (!raw) return null;
  const hash = await hashToken(raw);
  const row = await env.DB.prepare("SELECT email, expires_at FROM sessions WHERE token_hash = ?").bind(hash).first();
  if (!row || row.expires_at <= Date.now()) {
    if (row) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(hash).run();
    return null;
  }
  return { email: row.email, tokenHash: hash };
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": SITE,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(), ...extra },
  });
}

function originAllowed(request) {
  const origin = request.headers.get("Origin") || "";
  return origin === SITE;
}

async function requireDb(env) {
  return !!env.DB;
}

export async function recordPaidOrder(env, order, orderRef) {
  if (!env.DB || !order || !order.session_id) return false;
  // Guest orders are stored even when the customer has never signed in.
  const email = normalizeEmail(order.email);
  if (!email) return false;
  const itemsJson = JSON.stringify(order.items || []);
  await env.DB.prepare(
    `INSERT INTO orders (session_id, order_ref, email, created_at, currency, subtotal_cents, shipping_cents, tax_cents, total_cents, items_json, shipping_status, preorder, printful_id, tracking_url, tracking_number, carrier, is_test)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       order_ref = excluded.order_ref,
       email = excluded.email,
       currency = excluded.currency,
       subtotal_cents = excluded.subtotal_cents,
       shipping_cents = excluded.shipping_cents,
       tax_cents = excluded.tax_cents,
       total_cents = excluded.total_cents,
       items_json = excluded.items_json,
       preorder = excluded.preorder,
       printful_id = COALESCE(excluded.printful_id, orders.printful_id),
       is_test = excluded.is_test`
  ).bind(
    order.session_id, orderRef, email, order.created_at, order.currency,
    order.subtotal_cents, order.shipping_cents, order.tax_cents, order.total_cents,
    itemsJson, order.shipping_status, order.preorder, order.printful_id, order.is_test
  ).run();
  return true;
}

export async function updateOrderShipment(env, { printfulId, trackingUrl, trackingNumber, carrier, preorder }) {
  if (!env.DB || !printfulId) return false;
  // Mixed carts: Printful lines can ship while pre-order lines are still outstanding.
  const status = preorder ? "partially_shipped" : "shipped";
  const res = await env.DB.prepare(
    `UPDATE orders SET shipping_status = ?, tracking_url = ?, tracking_number = ?, carrier = ?, printful_id = COALESCE(printful_id, ?)
     WHERE printful_id = ?`
  ).bind(status, trackingUrl || null, trackingNumber || null, carrier || null, String(printfulId), String(printfulId)).run();
  return !!(res && res.success !== false);
}

export async function sessionEmail(env, request) {
  const s = await currentSession(env, request);
  return s ? s.email : "";
}

async function handleLogin(request, env, sendEmail) {
  // Same generic response whether or not the address is known or mail was sent.
  const generic = () => json({ ok: true, message: GENERIC_LOGIN_MESSAGE });
  if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders() });
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!originAllowed(request)) return json({ error: "Forbidden origin" }, 403);
  if (!env.DB) return json({ error: "Accounts are being set up. Please try again later." }, 503);
  let body;
  try { body = await request.json(); } catch { body = {}; }
  const email = normalizeEmail(body && body.email);
  const ip = clientIp(request);
  // Rate-limit even invalid submissions (by IP only) so this endpoint cannot be used to probe.
  const ipOk = await allowRate(env.DB, "ip:" + ip, RATE_IP_MAX, RATE_WINDOW_MS);
  if (!ipOk) return generic();
  if (!email) return generic();
  const emailOk = await allowRate(env.DB, "email:" + email, RATE_EMAIL_MAX, RATE_WINDOW_MS);
  if (!emailOk) return generic();
  const token = randomToken();
  const tokenHash = await hashToken(token);
  const now = Date.now();
  await env.DB.prepare("INSERT OR IGNORE INTO customers (email, created_at) VALUES (?, ?)").bind(email, now).run();
  await env.DB.prepare("INSERT INTO login_tokens (token_hash, email, expires_at, used_at) VALUES (?, ?, ?, NULL)")
    .bind(tokenHash, email, now + LOGIN_TTL_MS).run();
  const link = `${CHECKOUT_HOST}/account/verify?token=${encodeURIComponent(token)}`;
  const text = `Hi,\n\nUse this link to sign in to your NS Strong Clothing account. It expires in 15 minutes and can be used once.\n\n${link}\n\nIf you didn't ask for this, you can ignore this email. Your account and orders are unchanged.\n\nNS Strong Clothing Co.\nLower Sackville, Nova Scotia, Canada\nhttps://nsstrongclothing.ca`;
  const html = `<div style="font-family:Inter,Arial,sans-serif;color:#0b2545;max-width:560px">
<p>Hi,</p>
<p>Use this button to sign in to your NS Strong Clothing account. The link expires in 15 minutes and can be used once.</p>
<p><a href="${link}" style="background:#0b2545;color:#fff;padding:10px 16px;text-decoration:none;border-radius:4px">Sign in</a></p>
<p>If the button doesn't work, copy and paste this address into your browser:<br>${link}</p>
<p>If you didn't ask for this, you can ignore this email. Your account and orders are unchanged.</p>
<p>NS Strong Clothing Co.<br>Lower Sackville, Nova Scotia, Canada</p></div>`;
  try {
    await sendEmail(env, { to: email, subject: "Your NS Strong sign-in link", text, html });
  } catch (e) {
    console.error("sign-in email failed", e && e.message || e);
  }
  // Never log the raw token or the link.
  console.log("sign-in email queued for a requested address");
  return generic();
}

async function handleVerify(request, env) {
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
  const url = new URL(request.url);
  const token = url.searchParams.get("token") || "";
  const fail = `${SITE}/account/?error=link`;
  if (!env.DB || !token) return Response.redirect(fail, 303);
  const tokenHash = await hashToken(token);
  const row = await env.DB.prepare("SELECT email, expires_at, used_at FROM login_tokens WHERE token_hash = ?").bind(tokenHash).first();
  if (!row || row.used_at || row.expires_at <= Date.now()) {
    return Response.redirect(fail, 303);
  }
  const now = Date.now();
  await env.DB.prepare("UPDATE login_tokens SET used_at = ? WHERE token_hash = ?").bind(now, tokenHash).run();
  // Invalidate other unused links for this email.
  await env.DB.prepare("UPDATE login_tokens SET used_at = ? WHERE email = ? AND used_at IS NULL").bind(now, row.email).run();
  const sessionToken = randomToken();
  const sessionHash = await hashToken(sessionToken);
  await env.DB.prepare("INSERT INTO sessions (token_hash, email, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(sessionHash, row.email, now + SESSION_TTL_MS, now).run();
  await env.DB.prepare("INSERT OR IGNORE INTO customers (email, created_at) VALUES (?, ?)").bind(row.email, now).run();
  await env.DB.prepare("UPDATE customers SET last_login_at = ? WHERE email = ?").bind(now, row.email).run();
  try { await backfillStripeOrders(env, row.email); }
  catch (e) { console.error("stripe backfill failed", e && e.message || e); }
  const headers = new Headers({ Location: `${SITE}/account/?signedin=1`, "Set-Cookie": sessionCookieHeader(sessionToken) });
  return new Response(null, { status: 303, headers });
}

async function backfillStripeOrders(env, email) {
  if (!env.STRIPE_SECRET_KEY || !env.DB) return;
  const q = encodeURIComponent(`customer_details.email:"${email}" AND status:"complete"`);
  const res = await fetch(`https://api.stripe.com/v1/checkout/sessions/search?limit=20&query=${q}`, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  });
  if (!res.ok) return; // Search may be unavailable on this account; webhook-recorded orders still appear.
  const data = await res.json().catch(() => ({}));
  const sessions = data.data || [];
  for (const session of sessions) {
    if (session.payment_status !== "paid") continue;
    if (normalizeEmail(session.customer_details && session.customer_details.email) !== email) continue;
    const order = orderFromStripeSession(session, { isTest: session.livemode === false });
    const orderRef = "NS-" + (await sha256Hex(session.id)).slice(0, 8).toUpperCase();
    await recordPaidOrder(env, order, orderRef);
  }
}

async function handleMe(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders() });
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
  const s = await currentSession(env, request);
  if (!s) return json({ error: "Not signed in" }, 401, { "Set-Cookie": clearSessionCookieHeader() });
  return json({ email: s.email });
}

async function handleOrders(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders() });
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
  const s = await currentSession(env, request);
  if (!s) return json({ error: "Not signed in" }, 401);
  const url = new URL(request.url);
  const ref = (url.searchParams.get("ref") || "").trim();
  if (ref) {
    if (!/^NS-[A-F0-9]{8}$/i.test(ref)) return json({ error: "Not found" }, 404);
    const row = await env.DB.prepare("SELECT * FROM orders WHERE email = ? AND order_ref = ?").bind(s.email, ref.toUpperCase()).first();
    if (!row) return json({ error: "Not found" }, 404);
    return json({ order: publicOrder(row) });
  }
  const rows = await env.DB.prepare("SELECT * FROM orders WHERE email = ? ORDER BY created_at DESC LIMIT 50").bind(s.email).all();
  const list = ((rows && rows.results) || []).map(publicOrder);
  return json({ email: s.email, orders: list });
}

async function handleLogout(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders() });
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!originAllowed(request)) return json({ error: "Forbidden origin" }, 403);
  const s = await currentSession(env, request);
  if (s && env.DB) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(s.tokenHash).run();
  return json({ ok: true }, 200, { "Set-Cookie": clearSessionCookieHeader() });
}

async function handleDelete(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders() });
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!originAllowed(request)) return json({ error: "Forbidden origin" }, 403);
  const s = await currentSession(env, request);
  if (!s) return json({ error: "Not signed in" }, 401);
  // Order records are kept for tax/accounting. Sessions, unused links and the customer row are removed.
  await env.DB.prepare("DELETE FROM sessions WHERE email = ?").bind(s.email).run();
  await env.DB.prepare("DELETE FROM login_tokens WHERE email = ?").bind(s.email).run();
  await env.DB.prepare("DELETE FROM customers WHERE email = ?").bind(s.email).run();
  return json({ ok: true }, 200, { "Set-Cookie": clearSessionCookieHeader() });
}

/**
 * Account HTTP routes. sendEmail is injected to avoid a circular import with the Worker.
 */
export async function handleAccount(request, env, sendEmail) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/account")) return null;
  if (!(await requireDb(env))) {
    if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders() });
    if (path === "/account/verify") return Response.redirect(`${SITE}/account/?error=setup`, 303);
    return json({ error: "Accounts are being set up. Please try again later." }, 503);
  }
  if (path === "/account/login") return handleLogin(request, env, sendEmail);
  if (path === "/account/verify") return handleVerify(request, env);
  if (path === "/account/me") return handleMe(request, env);
  if (path === "/account/orders") return handleOrders(request, env);
  if (path === "/account/logout") return handleLogout(request, env);
  if (path === "/account/delete") return handleDelete(request, env);
  return json({ error: "Not found" }, 404);
}
