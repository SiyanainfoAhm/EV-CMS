import { randomBytes } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { authenticate, bearer, database, sessionKey } from "../sso/sessions.js";
import { AttemptStore, PaymentError, publicAttempt, uuid, validOrder } from "./dfccil.js";
import { gatewayFetch } from "./gateway-fetch.js";

const ticketScope = "ev-cms-dfccil-checkout-handoff";
const testScope = "ev-cms-production-payment-test";
const processor = "https://secure.ccavenue.com/transaction/transaction.do?command=initiateTransaction";
const gatewayOrigin = "https://epay.dfccil.com";

function invalidForm() {
  return new PaymentError("DFCCIL returned an unsupported checkout form. Refresh payment status before retrying.", 502);
}

export function checkoutFields(html) {
  const forms = [...html.matchAll(/<form\b([^<>]*)>([\s\S]*?)<\/form\s*>/gi)];
  if (html.length > 65536 || forms.length !== 1) throw invalidForm();
  const [, attributes, contents] = forms[0];
  const field = (tag, name) => tag.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(["'])([^"']*)\\1`, "i"))?.[2];
  if (field(attributes, "method")?.toLowerCase() !== "post" || field(attributes, "action") !== processor)
    throw invalidForm();
  const inputs = [...contents.matchAll(/<input\b([^<>]*)>/gi)];
  if (inputs.length !== 2) throw invalidForm();
  const fields = Object.fromEntries(inputs.map(([, tag]) => {
    if (field(tag, "type")?.toLowerCase() !== "hidden") throw invalidForm();
    return [field(tag, "name"), field(tag, "value")];
  }));
  if (!/^[a-f0-9]{32,8192}$/i.test(fields.encRequest || "") ||
      !/^[a-z0-9._-]{1,128}$/i.test(fields.access_code || ""))
    throw invalidForm();
  return fields;
}

function openableOrder(row) {
  const payment = publicAttempt(row);
  if (!payment?.canOpenCheckout || !validOrder(payment.orderId) ||
      payment.checkoutUrl !== `${gatewayOrigin}/Payment/Pay/${payment.orderId}`) {
    throw new PaymentError("Checkout is unavailable for this order. Refresh payment status.", 409);
  }
  return payment.orderId;
}

async function ownedCheckout(input, auth, key, getDb) {
  if (input.kind === "test") {
    let claims;
    try {
      ({ payload: claims } = await jwtVerify(input.reference, key(), {
        algorithms: ["HS256"], issuer: testScope, audience: testScope,
        subject: auth.user.id, requiredClaims: ["exp", "iat"],
      }));
    } catch { throw new PaymentError("Refresh the standalone order before opening checkout.", 409); }
    const row = claims.attempt;
    if (!row || row.user_id !== auth.user.id || claims.virtualId !== auth.claims.virtualId || Number(row.amount) !== 1)
      throw new PaymentError("Checkout reference does not belong to this account.", 403);
    return openableOrder(row);
  }
  if (!uuid.test(input.attemptId || "") || !["bill", "prepaid"].includes(input.kind))
    throw new PaymentError("Invalid checkout reference.");
  const db = getDb();
  if (input.kind === "bill")
    return openableOrder(await new AttemptStore(db).latest(auth, { attemptId: input.attemptId }));
  const { data, error } = await db.from("EV_DfccilDemoOrders").select("*")
    .eq("id", input.attemptId).eq("user_id", auth.user.id).eq("virtual_id", auth.claims.virtualId).maybeSingle();
  if (error) throw new PaymentError("Prepaid checkout is unavailable right now.", 503);
  return openableOrder(data ? {
    ...data,
    resolution: data.payment_state === "pending" ? "open" : data.payment_state,
    gateway_status: data.reported_status,
  } : null);
}

export function checkoutHandoffHandler({
  authorize = authenticate, getDb = database, key = sessionKey, request = gatewayFetch, env = () => process.env,
} = {}) {
  return async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.method === "POST") {
      let auth;
      try { auth = await authorize(bearer(req)); }
      catch { return res.status(401).json({ error: "Sign in again." }); }
      try {
        if (auth.user.role !== "User") throw new PaymentError("A customer account is required.", 403);
        const orderId = await ownedCheckout(req.body || {}, auth, key, getDb);
        const ticket = await new SignJWT({ orderId })
          .setProtectedHeader({ alg: "HS256" }).setIssuer(ticketScope).setAudience(ticketScope)
          .setIssuedAt().setExpirationTime("60s").sign(key());
        return res.status(200).json({ ticket });
      } catch (e) {
        return res.status(e instanceof PaymentError ? e.status : 503).json({
          error: e instanceof PaymentError ? e.message : "Unable to prepare checkout. Refresh payment status.",
        });
      }
    }
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET, POST");
      return res.status(405).send("Method not allowed.");
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    let orderId;
    try {
      const { payload } = await jwtVerify(req.query?.ticket, key(), {
        algorithms: ["HS256"], issuer: ticketScope, audience: ticketScope,
        requiredClaims: ["exp", "iat"], maxTokenAge: "60s",
      });
      if (!validOrder(payload.orderId)) throw new Error("Invalid order");
      orderId = payload.orderId;
    } catch {
      return res.status(400).send("Checkout link expired or invalid. Return to EV-CMS and reopen the existing order.");
    }
    try {
      const credential = env().DFCCIL_MOBILE_EPAY_HEADER?.trim();
      if (!/^[a-f0-9]{64}$/i.test(credential || "")) throw new PaymentError("Checkout configuration is unavailable.", 503);
      const upstream = await request(`${gatewayOrigin}/Payment/Pay/${orderId}`, {
        redirect: "error", headers: { "mobile-epay": credential, Accept: "text/html" },
        signal: AbortSignal.timeout(12000),
      });
      if (!upstream.ok || !upstream.headers.get("content-type")?.startsWith("text/html"))
        throw new PaymentError("DFCCIL checkout is unavailable. Return to EV-CMS and refresh payment status.", 502);
      const { encRequest, access_code } = checkoutFields(await upstream.text());
      if (encRequest.includes(credential) || access_code.includes(credential)) throw invalidForm();
      const nonce = randomBytes(18).toString("base64");
      res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${nonce}'; form-action https://secure.ccavenue.com; base-uri 'none'; frame-ancestors 'none'`);
      return res.status(200).send(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Opening secure payment</title><h1>Opening secure payment</h1><form id="checkout" method="post" action="${processor}"><input type="hidden" name="encRequest" value="${encRequest}"><input type="hidden" name="access_code" value="${access_code}"><button type="submit">Continue to CCAvenue</button></form><script nonce="${nonce}">document.getElementById('checkout').submit()</script></html>`);
    } catch (e) {
      return res.status(e instanceof PaymentError ? e.status : 502).send(
        e instanceof PaymentError ? e.message : "Unable to open DFCCIL checkout. Return to EV-CMS and refresh payment status.",
      );
    }
  };
}
