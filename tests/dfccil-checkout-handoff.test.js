import assert from "node:assert/strict";
import { test } from "node:test";
import { SignJWT } from "jose";
import { checkoutFields, checkoutHandoffHandler } from "../server/payments/checkout-handoff.js";

const processor = "https://secure.ccavenue.com/transaction/transaction.do?command=initiateTransaction";
const merchantHeader = "a".repeat(64);
const form = `<form method="post" action="${processor}">
  <input type="hidden" name="encRequest" value="${"b".repeat(64)}">
  <input type="hidden" name="access_code" value="fixture-code">
  </form><script>throw Error('untrusted script')</script>`;
const orderId = "ORDER00001234";
const user = "11111111-1111-4111-8111-111111111111";
const virtualId = "22222222-2222-4222-8222-222222222222";
const auth = { user: { id: user, role: "User" }, claims: { virtualId } };
const key = () => new TextEncoder().encode("fixture-signing-key-at-least-32-bytes");
const reference = (owner = user) => new SignJWT({
  virtualId, attempt: { user_id: owner, amount: 1, creation_state: "ready", resolution: "open",
    order_id: orderId, checkout_url: `https://epay.dfccil.com/Payment/Pay/${orderId}` },
})
  .setProtectedHeader({ alg: "HS256" }).setSubject(owner)
  .setIssuer("ev-cms-production-payment-test").setAudience("ev-cms-production-payment-test")
  .setIssuedAt().setExpirationTime("1m").sign(key());

async function call(handler, method, { body, query, headers = {} } = {}) {
  const result = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.code = code; return this; },
    json(value) { this.body = value; return this; },
    send(value) { this.body = value; return this; },
  };
  return handler({ method, body, query, headers }, result);
}

test("handoff parser accepts only the expected hidden CCAvenue form", () => {
  assert.equal(checkoutFields(form).access_code, "fixture-code");
  assert.throws(() => checkoutFields(form.replace("secure.ccavenue.com", "example.net")), /unsupported checkout form/);
  assert.throws(() => checkoutFields(form.replace("fixture-code", "<script>")), /unsupported checkout form/);
  assert.throws(() => checkoutFields(form.replace("name=\"access_code\"", "name=\"unknown\"")), /unsupported checkout form/);
});

test("issuer checks order ownership and transmits the merchant key only to DFCCIL", async () => {
  let calls = 0;
  const handler = checkoutHandoffHandler({
    authorize: async () => auth, key, env: () => ({ DFCCIL_MOBILE_EPAY_HEADER: merchantHeader }),
    request: async (url, options) => {
      calls++;
      assert.equal(url, `https://epay.dfccil.com/Payment/Pay/${orderId}`);
      assert.equal(options.headers["mobile-epay"], merchantHeader);
      assert.equal(options.redirect, "error");
      return new Response(form, { headers: { "Content-Type": "text/html" } });
    },
  });
  const headers = { authorization: "Bearer fixture" };
  assert.equal((await call(handler, "GET", { query: { ticket: "tampered" } })).code, 400);
  const foreign = await call(handler, "POST", { headers, body: { kind: "test", reference: await reference(virtualId) } });
  assert.equal(foreign.code, 409);
  const issued = await call(handler, "POST", { headers, body: { kind: "test", reference: await reference() } });
  assert.equal(issued.code, 200);
  assert.equal(calls, 0);
  const checkout = await call(handler, "GET", { query: { ticket: issued.body.ticket } });
  assert.equal(calls, 1);
  assert.equal(checkout.code, 200);
  assert.match(checkout.body, /secure\.ccavenue\.com/);
  assert.doesNotMatch(checkout.body, /untrusted script|mobile-epay/);
  assert.ok(!checkout.body.includes(merchantHeader));
  assert.equal(checkout.headers["Referrer-Policy"], "no-referrer");
  assert.match(checkout.headers["Content-Security-Policy"], /form-action https:\/\/secure\.ccavenue\.com/);
});
