import assert from "node:assert/strict";
import fs from "node:fs";
import {
  normalizeEmail, nextRateState, sessionCookieHeader, clearSessionCookieHeader,
  parseCookie, orderFromStripeSession, publicOrder, hashToken, GENERIC_LOGIN_MESSAGE,
  RATE_EMAIL_MAX, RATE_IP_MAX, LOGIN_TTL_MS, SESSION_COOKIE, SITE
} from "../worker/account.js";

const worker = fs.readFileSync(new URL("../worker/checkout-worker.js", import.meta.url), "utf8");
const account = fs.readFileSync(new URL("../worker/account.js", import.meta.url), "utf8");
const store = fs.readFileSync(new URL("../assets/js/store.js", import.meta.url), "utf8");
const privacy = fs.readFileSync(new URL("../src/privacy.html", import.meta.url), "utf8");

assert.equal(normalizeEmail("  Calvin@NSStrongClothing.CA "), "calvin@nsstrongclothing.ca");
assert.equal(normalizeEmail("not-an-email"), "");
assert.equal(normalizeEmail("a@b"), "");
assert.equal(normalizeEmail("a@b.c"), "a@b.c");
assert.equal(normalizeEmail("x@y.com\n"), "x@y.com");
assert.equal(normalizeEmail("x@y.com "), "x@y.com");
assert.equal(normalizeEmail("bad|addr@x.com"), "");
assert.equal(normalizeEmail(""), "");

const now = 1_000_000;
assert.deepEqual(nextRateState(null, now, 5, 15 * 60 * 1000), { allowed: true, window_start: now, count: 1 });
assert.deepEqual(nextRateState({ window_start: now, count: 4 }, now + 1000, 5, 15 * 60 * 1000), { allowed: true, window_start: now, count: 5 });
assert.deepEqual(nextRateState({ window_start: now, count: 5 }, now + 1000, 5, 15 * 60 * 1000), { allowed: false, window_start: now, count: 5 });
assert.equal(nextRateState({ window_start: now, count: 5 }, now + 15 * 60 * 1000, 5, 15 * 60 * 1000).allowed, true);
assert.equal(RATE_EMAIL_MAX, 5);
assert.equal(RATE_IP_MAX, 10);
assert.equal(LOGIN_TTL_MS, 15 * 60 * 1000);

const cookie = sessionCookieHeader("abcTOKEN", 2592000);
assert.match(cookie, new RegExp("^" + SESSION_COOKIE + "=abcTOKEN;"));
assert.match(cookie, /HttpOnly/);
assert.match(cookie, /Secure/);
assert.match(cookie, /SameSite=Lax/);
assert.match(cookie, /Path=\//);
assert.match(cookie, /Max-Age=2592000/);
assert.doesNotMatch(cookie, /Domain=/); // host-only on checkout.nsstrongclothing.ca
assert.match(clearSessionCookieHeader(), /Max-Age=0/);
assert.equal(parseCookie("foo=bar; nss_session=the-token; baz=1", "nss_session"), "the-token");
assert.equal(parseCookie("", "nss_session"), "");

const a = await hashToken("same-token");
const b = await hashToken("same-token");
const c = await hashToken("other-token");
assert.equal(a, b);
assert.notEqual(a, c);
assert.match(a, /^[a-f0-9]{64}$/);

const session = {
  id: "cs_live_test123",
  livemode: true,
  created: 1733000000,
  currency: "cad",
  amount_subtotal: 4499,
  amount_total: 5699,
  shipping_cost: { amount_total: 1200 },
  total_details: { amount_tax: 0 },
  customer_details: { email: "Guest.User@Example.COM" },
  metadata: {
    nss_v: "1",
    i0: "valley-harvest-tee|Ivory|M|1|4499",
  },
};
const pre = [{ id: "valley-harvest-tee", name: "Valley Harvest Tee", colour: "Ivory", size: "M", qty: 1, cents: 4499 }];
const order = orderFromStripeSession(session, { preorderLines: pre, printfulId: null });
assert.equal(order.email, "guest.user@example.com");
assert.equal(order.session_id, "cs_live_test123");
assert.equal(order.preorder, 1);
assert.equal(order.shipping_status, "preorder");
assert.equal(order.items[0].name, "Valley Harvest Tee");
assert.equal(order.items[0].preorder, true);
assert.equal(order.shipping_cents, 1200);
assert.equal(order.total_cents, 5699);
assert.equal(order.is_test, 0);

const mixedSession = {
  ...session,
  amount_subtotal: 8498,
  amount_total: 9698,
  metadata: {
    i0: "valley-harvest-tee|Ivory|M|1|4499",
    i1: "kitchen-party-tee|Soft Cream|M|1|3999",
  },
};
const mixed = orderFromStripeSession(mixedSession, { preorderLines: pre, printfulId: "999" });
assert.equal(mixed.preorder, 1);
assert.equal(mixed.shipping_status, "processing"); // not all lines are preorder
assert.equal(mixed.printful_id, "999");
assert.equal(mixed.items.length, 2);
assert.equal(mixed.items[1].preorder, false);

const testSess = { ...session, livemode: false, customer_details: { email: "a@b.co" } };
assert.equal(orderFromStripeSession(testSess, { isTest: true }).is_test, 1);

const pub = publicOrder({
  order_ref: "NS-AAAAAAAA",
  created_at: 1733000000000,
  currency: "cad",
  subtotal_cents: 4499,
  shipping_cents: 1200,
  tax_cents: 0,
  total_cents: 5699,
  items_json: JSON.stringify(order.items),
  shipping_status: "preorder",
  preorder: 1,
  tracking_url: null,
  tracking_number: null,
  carrier: null,
  is_test: 1,
});
assert.equal(pub.orderRef, "NS-AAAAAAAA");
assert.equal(pub.isTest, true);
assert.equal(pub.preorder, true);

// Worker wires account routes and never lets account failures block checkout / fulfilment.
assert.match(worker, /handleAccount/);
assert.match(worker, /persistAccountOrder/);
assert.match(worker, /customer_email/);
assert.match(worker, /Access-Control-Allow-Credentials": "true"/);
assert.match(worker, /accounts: !!env\.DB/);
assert.match(store, /credentials: "include"/);
assert.match(account, /GENERIC_LOGIN_MESSAGE/);
assert.equal(GENERIC_LOGIN_MESSAGE.includes("If that address can receive email from us"), true);
assert.match(account, /Never log the raw token/);
assert.match(account, /passwordless/);
assert.doesNotMatch(account, /password_hash|passwordDigest|store a password/i);
assert.match(privacy, /Optional account/);
assert.match(privacy, /sign-in cookie/);
assert.match(privacy, /Lower Sackville, Nova Scotia, Canada/);
assert.doesNotMatch(privacy, /Beaver Bank/);
assert.equal(SITE, "https://nsstrongclothing.ca");

console.log("account tests ok");
