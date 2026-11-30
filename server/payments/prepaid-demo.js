import { configuration, PaymentError, submitReservedPayment, uuid, verifyPaymentStatus } from "./dfccil.js";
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

function display(row) {
  if (!row) return null;
  return {
    attemptId: row.id,
    chargerId: row.charger_id,
    connectorId: row.connector_id,
    orderId: row.order_id,
    amount: Number(row.amount),
    paymentState: row.payment_state,
    startState: "waiting",
    mockState: row.mock_stopped_at ? "completed" : row.mock_started_at ? "charging" : null,
    checkoutUrl: row.payment_state === "pending" && row.creation_state === "ready" &&
      (!row.reported_status || row.reported_status === "INITIATED") ? row.checkout_url : null,
  };
}

const reservationErrors = {
  PREPAID_PLAN_CHANGED_OR_UNAVAILABLE: "This plan or its price changed. Select the plan again.",
  PREPAID_CONNECTOR_OR_TARIFF_UNAVAILABLE: "Plug in and wait for Preparing. This charger also needs an active tariff.",
  PREPAID_CONNECTOR_UNAVAILABLE: "Your payment is saved. Plug in and wait for Preparing before retrying the start.",
  PREPAID_CHARGING_ALREADY_ACTIVE: "The connector or your account already has an active session.",
  PREPAID_ORDER_UNRESOLVED: "An existing prepaid order must be resolved before you can pay again.",
  PREPAID_AMOUNT_TOO_LOW: "This amount does not cover charging at the configured tariff.",
};

function rpcError(error) {
  const message = reservationErrors[error.message];
  return new PaymentError(message || "The prepaid request could not be completed. Check its status before retrying.", message || error.code === "23505" ? 409 : 503);
}

export async function demoOperation(input, auth, db, env = process.env, request = gatewayFetch) {
  if (auth.user.role !== "User" || !uuid.test(auth.claims?.virtualId || ""))
    throw new PaymentError("An active DFCCIL user account is required.", 403);

  const action = input.operation;
  if (!["create", "status", "start", "stop"].includes(action)) throw new PaymentError("Invalid prepaid operation.");
  const enabled = env.DFCCIL_PREPAID_DEMO_ENABLED === "true";
  if (action === "create") {
    if (!enabled) throw new PaymentError("Prepaid demo order creation is disabled.", 503);
    const allowed = (env.DFCCIL_PREPAID_DEMO_VIRTUAL_IDS || "").split(",").map(id => id.trim());
    if (!allowed.includes(auth.claims.virtualId)) throw new PaymentError("This account does not have prepaid demo access.", 403);
  }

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
      const cutoff = new Date(Date.now() - 30000).toISOString();
      const { data, error } = await db.from(ledger).update({ status_checked_at: new Date().toISOString() })
        .eq("id", id).eq("user_id", auth.user.id).eq("payment_state", "pending")
        .or(`status_checked_at.is.null,status_checked_at.lt.${cutoff}`).select().maybeSingle();
      if (error) throw rpcError(error);
      return { check: Boolean(data), attempt: asAttempt(data || await load(id)) };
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
    const row = await load(input.attemptId);
    return { attempt: row ? display(await verifyPaymentStatus(auth, asAttempt(row), store, config, dfccil)) : null };
  }

  if (action !== "create") {
    if (!uuid.test(input.attemptId || "")) throw new PaymentError("Invalid prepaid reference.");
    const current = await load(input.attemptId);
    if (current.payment_state !== "paid")
      throw new PaymentError("Verify DFCCIL payment before starting the charging demo.", 409);
    const now = new Date().toISOString();
    if (action === "stop" && !current.mock_started_at)
      throw new PaymentError("The simulated charging session has not started.", 409);
    const field = action === "start" ? "mock_started_at" : "mock_stopped_at";
    const { error } = await db.from(ledger).update({ [field]: now })
      .eq("id", current.id).eq("user_id", auth.user.id)
      .eq("payment_state", "paid").is(field, null);
    if (error) throw rpcError(error);
    return { attempt: display(await load(current.id)) };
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
      await submitReservedPayment(auth, asAttempt(data.attempt), store, config, dfccil, `EV charging demo order ${data.attempt.id}`);
    }
    return { attempt: display(await load(data.attempt.id)) };
  }

}
