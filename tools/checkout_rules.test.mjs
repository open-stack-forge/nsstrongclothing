import assert from "node:assert/strict";
import fs from "node:fs";
import { parseCartItems, priceCart } from "../worker/checkout-worker.js";

const products = JSON.parse(fs.readFileSync(new URL("../data/products.json", import.meta.url))).products;
const worker = fs.readFileSync(new URL("../worker/checkout-worker.js", import.meta.url), "utf8");
const config = fs.readFileSync(new URL("../assets/js/config.js", import.meta.url), "utf8");
const store = fs.readFileSync(new URL("../assets/js/store.js", import.meta.url), "utf8");

assert.match(worker, /FREE_SHIPPING_OVER_CENTS = 10000/);
assert.match(worker, /STANDARD_SHIPPING_CENTS = 1200/);
assert.match(worker, /STICKER_SHIPPING_CENTS = 899/);
assert.match(config, /freeShippingThreshold:\s*100/);
assert.match(config, /standardShipping:\s*12\b/);
assert.match(config, /stickerShipping:\s*8\.99/);
assert.match(store, /Math\.round\(Number\(n\) \* 100\)/);
assert.match(store, /shippingClass === "sticker"/);

function item(id, qty, colour, size) {
  const p = products.find((x) => x.id === id);
  return { id, qty, colour: colour || p.colours[0].name, size: size || p.sizes[0] };
}
function quote(items) {
  const parsed = parseCartItems(items);
  assert.equal(parsed.error, undefined, parsed.error);
  return priceCart(parsed.items, products);
}

const oneSticker = quote([item("shore-leave-sticker-sheet", 1)]);
assert.equal(oneSticker.ship, 899);
assert.equal(oneSticker.stickerOnly, true);

const eight = quote([item("shore-leave-sticker-sheet", 8)]);
assert.equal(eight.subtotal, 9592);
assert.equal(eight.ship, 899);

const nine = quote([item("shore-leave-sticker-sheet", 9)]);
assert.equal(nine.subtotal, 10791);
assert.ok(nine.subtotal >= 10000);
assert.equal(nine.ship, 0);

const mixed = quote([item("shore-leave-sticker-sheet", 1), item("schooner-strong-tee", 1)]);
assert.equal(mixed.stickerOnly, false);
assert.ok(mixed.subtotal < 10000);
assert.equal(mixed.ship, 1200);

const us = quote([item("athletic-club-performance-tee", 1)]);
assert.equal(us.ship, 1200);

const soldOut = priceCart(parseCartItems([item("lighthouse-long-sleeve", 1)]).items, products);
assert.match(soldOut.error, /^Unavailable:/);

const legacy = quote([{ id: "bluenose-tee", qty: 1, colour: "Atlantic Navy", size: "M" }]);
assert.equal(legacy.lines[0].id, "schooner-strong-tee");
assert.equal(legacy.ship, 1200);

assert.equal(parseCartItems([]).error, "Empty cart");
assert.equal(parseCartItems([{ id: "schooner-strong-tee", qty: 0, colour: "Atlantic Navy", size: "M" }]).error, "Invalid item");
assert.equal(parseCartItems([{ id: "schooner-strong-tee", qty: 100, colour: "Atlantic Navy", size: "M" }]).error, "Invalid item");
assert.equal(parseCartItems([{ id: "schooner-strong-tee", qty: 1, colour: "Atlantic Navy|extra", size: "M" }]).error, "Invalid item");
assert.equal(parseCartItems([{ id: "../etc", qty: 1, colour: "Atlantic Navy", size: "M" }]).error, "Invalid item");

const slash = quote([item("wharf-trucker-hat", 1, "Atlantic Navy / White", "One Size")]);
assert.equal(slash.lines[0].colour, "Atlantic Navy / White");
assert.equal(slash.ship, 1200);

const merged = quote([
  { id: "schooner-strong-tee", qty: 60, colour: "Atlantic Navy", size: "M" },
  { id: "schooner-strong-tee", qty: 60, colour: "Atlantic Navy", size: "M" },
]);
assert.equal(merged.lines.length, 1);
assert.equal(merged.lines[0].qty, 99);
assert.equal(merged.subtotal, 3999 * 99);

const fake = [
  { id: "exact", name: "Exact", price: 100, inStock: true, shippingClass: "sticker", colours: [{ name: "White" }], sizes: ["One Size"] },
  { id: "penny", name: "Penny", price: 99.99, inStock: true, colours: [{ name: "Black" }], sizes: ["M"] },
];
const free = priceCart(parseCartItems([{ id: "exact", qty: 1, colour: "White", size: "One Size" }]).items, fake);
assert.equal(free.subtotal, 10000);
assert.equal(free.ship, 0);
const under = priceCart(parseCartItems([{ id: "penny", qty: 1, colour: "Black", size: "M" }]).items, fake);
assert.equal(under.subtotal, 9999);
assert.equal(under.ship, 1200);

const badSize = priceCart(parseCartItems([{ id: "schooner-strong-tee", qty: 1, colour: "Atlantic Navy", size: "10XL" }]).items, products);
assert.match(badSize.error, /^Bad variant:/);

const preorder = quote([item("valley-harvest-tee", 1, "Ivory", "M")]);
assert.equal(preorder.subtotal, 4499);
assert.equal(preorder.ship, 1200);
assert.equal(preorder.stickerOnly, false);

const mixedPre = quote([
  item("valley-harvest-tee", 1, "Ivory", "M"),
  item("kitchen-party-tee", 1, "Soft Cream", "M"),
]);
assert.equal(mixedPre.subtotal, 4499 + 3999);
assert.equal(mixedPre.ship, 1200);

assert.match(worker, /Pre-order \/ local \(Allen\) lines must never be sent to Printful/);
assert.match(worker, /sendPreorderOwnerNotice/);
assert.match(worker, /ship separately in about 2–3 weeks/);

assert.match(worker, /Access-Control-Allow-Credentials": "true"/);
assert.match(worker, /customer_email/);
assert.match(store, /credentials: "include"/);

console.log("checkout rules ok");

