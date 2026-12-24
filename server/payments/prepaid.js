import { configuration, fetchGatewayStatus, PaymentError, submitReservedPayment, uuid, verifyPaymentStatus } from "./dfccil.js";
import { gatewayFetch } from "./gateway-fetch.js";

const ledger = "EV_DfccilDemoOrders";

function asAttempt(row) {
  return {
    ...row,
    resolution: row.payment_state === "pending" ? "open" : row.payment_state,
    verified_at: row.paid_at,
    gateway_status: row.reported_status,
  };
}

const money = (value) => Math.round(value * 100) / 100;

/** Limits and payment fields written onto the real OCPP session, all taken from the paid order snapshot. */
export function sessionLimits(row, now = Date.now()) {
  const amount = money(Number(row.amount));
  const cap = Number(row.energy_cap_kwh);
  const limits = {
    payment_mode: "prepaid", payment_status: "paid", amount_due: 0,
    prepaid_mode: row.plan_mode, prepaid_type: row.plan_mode, prepaid_value: Number(row.plan_value),
    prepaid_total_inr: amount, prepaid_amount: amount,
    prepaid_energy_cap_kwh: cap, target_kwh: cap,
    tariff_id: row.tariff_id,
    rate_per_kwh_snapshot: Number(row.rate_per_kwh),
    session_fee_snapshot: Number(row.session_fee),
    gst_percent_snapshot: Number(row.gst_percent),
    updated_at: new Date(now).toISOString(),
  };
  if (row.plan_mode === "time") {
    limits.prepaid_duration_minutes = Number(row.plan_value);
    limits.prepaid_expires_at = new Date(now + Number(row.plan_value) * 60000).toISOString();
  }
  return limits;
}

const START_CLAIM_MS = 60000;
const usableStatus = (s) => ["online", "available"].includes(String(s || "").toLowerCase().trim());

export const ABANDON_AFTER_MS = 30 * 60000;

/** Cancel a pending app order only after a fresh gateway check confirms no payment is in progress. */
export function abandonVerdict(row, gatewayStatus, now = Date.now()) {
  const status = gatewayStatus;
  if (["TIMEOUT", "AMOUNT_MISMATCH"].includes(status)) return { ok: true, state: "failed" };
  if (status === "PaymentLinkUsed")
    return { ok: false, message: "DFCCIL shows a payment in progress on this order. Wait for it to finish, then refresh." };
  if (row.order_id && !status)
    return { ok: false, message: "DFCCIL status could not be confirmed just now. Refresh status and try again." };
  // INITIATED means the order exists but DFCCIL has not begun processing a payment.
  // The user explicitly chose Cancel, so release this unpaid order immediately.
  if (status === "INITIATED") return { ok: true, state: "cancelled" };
  const age = now - Date.parse(row.created_at);
  if (age < ABANDON_AFTER_MS) {
    const minutes = Math.ceil((ABANDON_AFTER_MS - age) / 60000);
    return { ok: false, message: `This order can still be paid. If you don't want it, you can abandon it in ${minutes} min.` };
  }
  return { ok: true, state: "cancelled" };
}

function display(row, session) {
  if (!row) return null;
  return {
    attemptId: row.id,
    chargerId: row.charger_id,
    connectorId: row.connector_id,
    orderId: row.order_id,
    amount: Number(row.amount),
    paymentState: row.payment_state,
    sessionId: row.session_id ?? null,
    startState: row.session_id ? (session?.status === "active" ? "charging" : "completed")
      : row.start_requested_at ? "starting" : "waiting",
    checkoutUrl: row.payment_state === "pending" && row.creation_state === "ready" &&
      (!row.reported_status || row.reported_status === "INITIATED") ? row.checkout_url : null,
  };
}

const reservationErrors = {
  PREPAID_PLAN_CHANGED_OR_UNAVAILABLE: "This plan or its price changed. Select the plan again.",
  PREPAID_CONNECTOR_OR_TARIFF_UNAVAILABLE: "This charger has no active tariff yet, so it cannot be paid for.",
  PREPAID_CONNECTOR_UNAVAILABLE: "Your payment is saved. Plug in and wait for Preparing before retrying the start.",
  PREPAID_CHARGING_ALREADY_ACTIVE: "The connector or your account already has an active session.",
  PREPAID_ORDER_UNRESOLVED: "An existing prepaid order must be resolved before you can pay again.",
  PREPAID_AMOUNT_TOO_LOW: "This amount does not cover charging at the configured tariff.",
};

function rpcError(error) {
  const message = reservationErrors[error.message];
  // Keep database diagnostics in server logs; the mobile client only receives a safe generic error.
  console.error("[prepaid] database operation failed", {
    code: typeof error.code === "string" ? error.code : undefined,
    message: typeof error.message === "string" ? error.message.slice(0, 240) : "unknown database error",
  });
  return new PaymentError(message || "The prepaid request could not be completed. Check its status before retrying.", message || error.code === "23505" ? 409 : 503);
}

export async function prepaidOperation(input, auth, db, env = process.env, request = gatewayFetch, ocppFetch = fetch) {
  if (auth.user.role !== "User" || !uuid.test(auth.claims?.virtualId || ""))
    throw new PaymentError("An active DFCCIL user account is required.", 403);

  const action = input.operation;
  if (!["create", "status", "start", "stop", "abandon"].includes(action)) throw new PaymentError("Invalid prepaid operation.");
  // Same switch as every other DFCCIL payment: new paid orders need DFCCIL payments enabled.
  if (action === "create" && env.DFCCIL_PAYMENTS_ENABLED !== "true")
    throw new PaymentError("DFCCIL payments are currently disabled.", 503);

  const config = configuration(env);
  const credential = env.DFCCIL_MOBILE_EPAY_HEADER?.trim();
  if (config.baseUrl !== "https://epay.dfccil.com" || !/^[a-f0-9]{64}$/i.test(credential || ""))
    throw new PaymentError("DFCCIL prepaid authentication is unavailable.", 503);
  const dfccil = (url, options) => request(url, {
    ...options, headers: { ...options.headers, "mobile-epay": credential },
  });

  const rows = () => db.from(ledger).select("*").eq("user_id", auth.user.id).eq("virtual_id", auth.claims.virtualId);
  const load = async (id) => {
    const query = rows();
    const { data, error } = await (id ? query.eq("id", id) :
      query.or("payment_state.eq.pending,and(payment_state.eq.paid,mock_stopped_at.is.null)")
        .order("created_at", { ascending: false }).limit(1)).maybeSingle();
    if (error) throw rpcError(error);
    if (id && !data) throw new PaymentError("Prepaid order not found.", 404);
    return data;
  };
  const gateway = () => {
    const url = env.OCPP_GATEWAY_API_URL?.replace(/\/$/, "");
    if (!url?.startsWith("https://") || !env.OCPP_GATEWAY_API_KEY)
      throw new PaymentError("The charging gateway is not configured. Your payment is saved.", 503);
    return (path, body) => ocppFetch(`${url}/ocpp/${path}`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.OCPP_GATEWAY_API_KEY}` },
      body: JSON.stringify(body),
    });
  };
  const sessionOf = async (id) => {
    const { data, error } = await db.from("EV_ChargingSessions").select("id,status,transaction_id,charger_id")
      .eq("id", id).eq("user_id", auth.user.id).maybeSingle();
    if (error) throw rpcError(error);
    return data;
  };
  const saveVerifiedPayment = async (row, sessionId = null) => {
    const total = Number(row.amount);
    const gstPercent = Number(row.gst_percent);
    const base = Math.round((total / (1 + gstPercent / 100)) * 100) / 100;
    const values = {
      session_id: sessionId,
      user_id: auth.user.id,
      amount: base,
      gst_amount: Math.round((total - base) * 100) / 100,
      total_amount: total,
      status: "success",
      gateway: "dfccil",
      gateway_txn_id: row.order_id,
      reconciliation_status: "matched",
      payment_kind: "prepaid",
      updated_at: new Date().toISOString(),
    };
    const { data: existing, error: lookupError } = await db.from("EV_Payments")
      .select("id").eq("user_id", auth.user.id).eq("gateway", "dfccil")
      .eq("gateway_txn_id", row.order_id).maybeSingle();
    if (lookupError) throw rpcError(lookupError);
    if (existing?.id) {
      const { error } = await db.from("EV_Payments").update(values).eq("id", existing.id).eq("user_id", auth.user.id);
      if (error) throw rpcError(error);
      return existing.id;
    }
    const { data, error } = await db.from("EV_Payments").insert(values).select("id").single();
    if (error) throw rpcError(error);
    return data.id;
  };
  // Reconcile verified prepaid orders into the standard payment history table.
  const syncVerifiedPayment = async (row) => {
    if (row?.payment_state !== "paid") return row;
    await saveVerifiedPayment(row, row.session_id ?? null);
    return row;
  };
  // Links the OCPP session the gateway created after RemoteStart, and writes the paid limits onto it.
  const adopt = async (row) => {
    const since = new Date(Date.parse(row.start_requested_at) - 10000).toISOString();
    const { data: session, error } = await db.from("EV_ChargingSessions").select("id")
      .eq("charger_id", row.charger_id).eq("connector_id", row.connector_id).eq("user_id", auth.user.id)
      .eq("status", "active").gte("start_time", since).order("start_time", { ascending: false }).limit(1).maybeSingle();
    if (error) throw rpcError(error);
    if (!session) return row;
    const { error: limitError } = await db.from("EV_ChargingSessions").update(sessionLimits(row))
      .eq("id", session.id).eq("user_id", auth.user.id).eq("status", "active");
    if (limitError) throw rpcError(limitError);
    // EV_Payments is the source used by mobile payment history. Create exactly one row
    // for this verified DFCCIL order, linked to the session discovered after RemoteStart.
    await saveVerifiedPayment(row, session.id);
    await update(row.id, { session_id: session.id, mock_started_at: new Date().toISOString() });
    return load(row.id);
  };
  // Shows the order, adopting a just-started session and resolving the order once its session has ended.
  const show = async (row) => {
    if (!row) return null;
    let startFailed = false;
    if (row.payment_state === "paid" && !row.session_id && row.start_requested_at) {
      row = await adopt(row);
      // The charger accepted RemoteStart but never began a transaction: release the order so it can be retried.
      if (!row.session_id && Date.now() - Date.parse(row.start_requested_at) >= START_CLAIM_MS) {
        console.error(`[prepaid] no session after RemoteStart for order ${row.order_id}`);
        await update(row.id, { start_requested_at: null });
        row = await load(row.id);
        startFailed = true;
      }
    }
    const session = row.session_id ? await sessionOf(row.session_id) : null;
    if (row.session_id && session?.status !== "active" && !row.mock_stopped_at) {
      await update(row.id, { mock_stopped_at: new Date().toISOString() });
      row = await load(row.id);
    }
    const shown = display(row, session);
    if (startFailed) shown.startError = "The charger did not begin charging. Your payment is saved; you can try starting again.";
    return shown;
  };
  // Compare-and-set: stamps `field` only if it still holds the value we read, so concurrent callers can't both win.
  const claim = async (row, field, match, extra = (q) => q) => {
    let q = db.from(ledger).update({ [field]: new Date().toISOString() }).eq("id", row.id).eq("user_id", auth.user.id);
    for (const [k, v] of Object.entries(match)) q = q.eq(k, v);
    q = row[field] ? q.eq(field, row[field]) : q.is(field, null);
    const { data, error } = await extra(q).select("*");
    if (error) { console.error(`[prepaid] claim ${field} failed`, error); throw rpcError(error); }
    return data?.[0] ?? null;
  };
  const update = async (id, values) => {
    const { error } = await db.from(ledger).update(values).eq("id", id).eq("user_id", auth.user.id);
    if (error) throw rpcError(error);
  };
  const store = {
    update: (id, { creation_state, order_id, checkout_url, resolution }) => update(id, {
      creation_state, ...(order_id ? { order_id } : {}), ...(checkout_url ? { checkout_url } : {}),
      ...(resolution === "failed" ? { payment_state: "failed" } : {}),
    }),
    async claimStatus(_auth, id) {
      const row = await load(id);
      if (row.payment_state !== "pending" || (row.status_checked_at && Date.now() - Date.parse(row.status_checked_at) < 30000))
        return { check: false, attempt: asAttempt(row) };
      const claimed = await claim(row, "status_checked_at", { payment_state: "pending" });
      return { check: Boolean(claimed), attempt: asAttempt(claimed || await load(id)) };
    },
    async finalizeStatus(row, result) {
      const { data, error } = await db.rpc("ev_dfccil_verify_demo", {
        p_user_id: auth.user.id, p_attempt_id: row.id, p_result: result,
      });
      if (error) throw rpcError(error);
      return asAttempt(data);
    },
  };

  if (action === "status") {
    if (input.attemptId != null && !uuid.test(input.attemptId)) throw new PaymentError("Invalid prepaid reference.");
    let row = await load(input.attemptId);
    // A status lookup without an attempt id is used when entering the payment screen.
    // If the user chose a different gun, ask DFCCIL for the old order's current state
    // before deciding whether that pending order should block the new selection.
    const differentSelection = !input.attemptId && row && (
      row.charger_id !== input.chargerId || Number(row.connector_id) !== Number(input.connectorId) ||
      (input.planId != null && row.plan_id !== input.planId) || row.plan_mode !== input.planMode ||
      Number(row.plan_value) !== Number(input.planValue) || Number(row.amount) !== Number(input.amount)
    );
    if (differentSelection && row.payment_state === "pending" && row.order_id) {
      const result = await fetchGatewayStatus(asAttempt(row), config, dfccil);
      await store.finalizeStatus(row, {
        orderId: result.orderId, appId: result.appId, amount: result.amount,
        status: result.status, statusGroup: result.statusGroup, hasReceipt: result.hasReceipt === true,
      });
      row = await load(row.id);
      if (row.payment_state === "pending") {
        const verdict = abandonVerdict(row, result.status);
        if (!verdict.ok) throw new PaymentError(verdict.message, 409);
        const { data: expired, error: expireError } = await db.from(ledger).update({ payment_state: verdict.state })
          .eq("id", row.id).eq("user_id", auth.user.id).eq("payment_state", "pending").select("id");
        if (expireError) throw rpcError(expireError);
        if (expired?.length) return { attempt: null };
        // A concurrent payment status update won the race; re-read it before allowing another order.
        row = await load(row.id);
        if (row.payment_state === "pending")
          throw new PaymentError("Another payment is still pending. Check its status before choosing a different gun or plan.", 409);
      }
      if (["failed", "cancelled"].includes(row.payment_state)) return { attempt: null };
    } else if (differentSelection && row?.payment_state === "pending") {
      throw new PaymentError("Another payment is still pending. Check its status before choosing a different gun or plan.", 409);
    }
    const verified = row
      ? row.payment_state === "pending"
        ? await verifyPaymentStatus(auth, asAttempt(row), store, config, dfccil)
        : asAttempt(row)
      : null;
    row = verified ? await syncVerifiedPayment(verified) : null;
    const attempt = row ? await show(row) : null;
    // Looking up the open order (no id): one whose session just ended is now resolved, so it no longer blocks a new order.
    if (!input.attemptId && attempt?.startState === "completed") return { attempt: null };
    // show() first reconciles a finished session by stamping mock_stopped_at. Keep the
    // cross-gun guard only while the previous paid attempt remains unresolved.
    if (!input.attemptId && attempt?.paymentState === "paid" && attempt.startState !== "completed" && (
      row.charger_id !== input.chargerId || Number(row.connector_id) !== Number(input.connectorId)
    )) throw new PaymentError("Your previous payment is still reserved for another gun. Check its status before choosing a different gun.", 409);
    return { attempt };
  }

  if (action === "abandon") {
    if (!uuid.test(input.attemptId || "")) throw new PaymentError("Invalid prepaid reference.");
    let row = await load(input.attemptId);
    let gatewayStatus = null;
    if (row.payment_state === "pending" && row.order_id) {
      // Always ask DFCCIL now; never close an order on a stale or throttled status.
      const result = await fetchGatewayStatus(asAttempt(row), config, dfccil);
      gatewayStatus = result.status;
      await store.finalizeStatus(row, {
        orderId: result.orderId, appId: result.appId, amount: result.amount,
        status: result.status, statusGroup: result.statusGroup, hasReceipt: result.hasReceipt === true,
      });
      row = await load(row.id);
    }
    if (row.payment_state !== "pending") return { attempt: await show(row) };
    const verdict = abandonVerdict(row, gatewayStatus);
    if (!verdict.ok) throw new PaymentError(verdict.message, 409);
    const { error } = await db.from(ledger).update({ payment_state: verdict.state })
      .eq("id", row.id).eq("user_id", auth.user.id).eq("payment_state", "pending");
    if (error) throw rpcError(error);
    return { attempt: await show(await load(row.id)) };
  }

  if (action === "start" || action === "stop") {
    if (!uuid.test(input.attemptId || "")) throw new PaymentError("Invalid prepaid reference.");
    let current = await load(input.attemptId);
    if (current.payment_state !== "paid")
      throw new PaymentError("Verify DFCCIL payment before starting charging.", 409);
    const send = gateway();

    if (action === "stop") {
      const session = current.session_id ? await sessionOf(current.session_id) : null;
      if (!session || session.status !== "active") return { attempt: await show(current) };
      const { data: charger } = await db.from("EV_Chargers").select("charge_point_id").eq("id", session.charger_id).maybeSingle();
      const res = await send("remote-stop", {
        chargePointId: charger?.charge_point_id,
        transactionId: session.transaction_id,
        bypassRfid: true,
        source: "mobile-prepaid",
        reason: "prepaid-stop",
        userId: auth.user.id,
        sessionId: session.id,
        paymentId: current.order_id,
        attemptId: current.id,
      });
      if (!res.ok) throw new PaymentError("The charger did not accept the stop request. Try again.", 502);
      return { attempt: await show(current) };
    }

    await show(current);
    current = await load(current.id);
    if (current.session_id) return { attempt: await show(current) };
    const { data: charger, error: chargerError } = await db.from("EV_Chargers").select("id,charge_point_id,status")
      .eq("id", current.charger_id).maybeSingle();
    if (chargerError) throw rpcError(chargerError);
    if (!charger || !usableStatus(charger.status))
      throw new PaymentError("The charger is offline. Your payment is saved; start when it is back online.", 409);
    const { data: connector } = await db.from("EV_ChargerConnectors").select("status")
      .eq("charger_id", charger.id).eq("connector_id", current.connector_id).maybeSingle();
    if (String(connector?.status || "").toLowerCase() !== "preparing")
      throw new PaymentError(reservationErrors.PREPAID_CONNECTOR_UNAVAILABLE, 409);
    const { data: busy } = await db.from("EV_ChargingSessions").select("id").eq("status", "active")
      .or(`user_id.eq.${auth.user.id},and(charger_id.eq.${charger.id},connector_id.eq.${current.connector_id})`).limit(1);
    if (busy?.length) throw new PaymentError(reservationErrors.PREPAID_CHARGING_ALREADY_ACTIVE, 409);

    const claimAge = current.start_requested_at ? Date.now() - Date.parse(current.start_requested_at) : Infinity;
    if (claimAge < START_CLAIM_MS)
      throw new PaymentError(`Charging is already starting. Try again in ${Math.ceil((START_CLAIM_MS - claimAge) / 1000)} s if it does not begin.`, 409);
    const claimed = await claim(current, "start_requested_at", { payment_state: "paid" }, (q) => q.is("session_id", null));
    if (!claimed) throw new PaymentError("Another start request just took over. Refresh status in a moment.", 409);

    let accepted = false;
    try {
      const res = await send("remote-start", {
        chargePointId: charger.charge_point_id, connectorId: current.connector_id,
        // Same authorisation the web admin uses (ADMIN-BYPASS + owning user): the deployed gateway cannot look up
        // MOBILE-{userId} tags. Only this server path sends it, and only after DFCCIL has verified the payment.
        userId: auth.user.id, bypassRfid: true,
        prepaidPaid: true, paymentId: current.order_id,
      });
      const body = await res.json().catch(() => ({}));
      accepted = res.ok && body.accepted === true;
      if (!accepted) console.error("[prepaid] remote-start response", res.status, JSON.stringify(body));
    } catch (e) { console.error("[prepaid] remote-start request failed", e); accepted = false; }
    if (!accepted) {
      console.error(`[prepaid] remote-start not accepted for ${charger.charge_point_id} order ${current.order_id}`);
      await update(current.id, { start_requested_at: null });
      throw new PaymentError("The charger did not accept the start. Your payment is saved; try again.", 502);
    }
    // The charger answers RemoteStart before it sends StartTransaction; wait briefly for the session.
    for (let i = 0; i < 8; i++) {
      current = await adopt(await load(current.id));
      if (current.session_id) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return { attempt: await show(current) };
  }

  if (action === "create") {
    const { data: target } = await db.from("EV_Chargers").select("id,status").eq("id", input.chargerId || "").maybeSingle();
    if (target && !usableStatus(target.status))
      throw new PaymentError("This charger is offline. Choose an online charger before paying.", 409);
    const { data: gun } = await db.from("EV_ChargerConnectors").select("status")
      .eq("charger_id", input.chargerId || "").eq("connector_id", input.connectorId || 0).maybeSingle();
    if (gun && ["faulted", "unavailable"].includes(String(gun.status).toLowerCase()))
      throw new PaymentError("This gun is unavailable. Choose another gun before paying.", 409);
  }

  if (action === "create") {
    if (![input.requestId, input.chargerId].every((id) => uuid.test(id || "")) ||
        (input.planId != null && !uuid.test(input.planId)) ||
        (!["amount", "time"].includes(input.planMode) || typeof input.planValue !== "number" || !Number.isFinite(input.planValue)) ||
        !Number.isInteger(input.connectorId) || input.connectorId < 1 ||
        typeof input.amount !== "number" || !Number.isFinite(input.amount))
      throw new PaymentError("Choose a valid amount or time plan.");
    const { data, error } = await db.rpc("ev_dfccil_reserve_demo", {
      p_user_id: auth.user.id, p_virtual_id: auth.claims.virtualId, p_request_id: input.requestId,
      p_charger_id: input.chargerId, p_connector_id: input.connectorId, p_plan_id: input.planId ?? null,
      p_expected_amount: input.amount, p_app_id: config.appId,
      p_mode: input.planMode, p_value: input.planValue,
    });
    if (error) throw rpcError(error);
    if (data.created) {
      await submitReservedPayment(auth, asAttempt(data.attempt), store, config, dfccil, `EV charging order ${data.attempt.id}`);
    }
    return { attempt: await show(await load(data.attempt.id)) };
  }

}
