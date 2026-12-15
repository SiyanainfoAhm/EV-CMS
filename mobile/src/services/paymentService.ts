import { dfccilPaymentsEnabled } from "../config/dfccilPaymentConfig";
import { paymentAttempts } from "./dfccilPaymentService";
import {
  canUseRazorpayBackend,
  isRazorpayClientConfigured,
  isRazorpayPaymentReady,
  paymentConfig,
} from "../config/paymentConfig";
import { requireSupabase } from "../utils/supabaseClient";
import { requireUserId } from "./authService";
import * as chargingService from "./chargingService";
import { assertChargerOnlineForMobile, getChargerById } from "./chargerService";
import * as sessionService from "./sessionService";
import * as tariffService from "./tariffService";
import {
  openRazorpayCheckout,
  isRazorpayUserCancelled,
  isRazorpayNativeAvailable,
  type CreateRazorpayOrderResponse,
  type RazorpayCheckoutOptions,
} from "./razorpayService";
import * as sessionPaymentService from "./sessionPaymentService";
import {
  getActivePaymentGateway,
  getPaymentGatewayConfig,
} from "./paymentGatewayConfigService";
import { HDFC_NOT_CONFIGURED, openHdfcCheckout } from "./hdfcPaymentService";
import { isPrepaidSession } from "../utils/sessionCompletion";
import { calculateAmountPayment, logPrepaidCalculation } from "../utils/prepaidPayment";
import type { Payment, PrepaidPaymentCalculation } from "../types";
import type { PrepaidPaymentOrderPayload } from "../utils/prepaidPayment";
import type { ChargerTariff } from "./tariffService";

export type RazorpaySessionPaymentResult = {
  paymentId: string;
  sessionId: string;
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
  status: string;
  receiptNumber?: string | null;
  cancelled?: boolean;
  checkoutFailed?: boolean;
  errorMessage?: string;
};

export interface SessionPaymentSummary {
  paymentId: string;
  sessionId: string;
  amount: number;
  gstAmount: number;
  totalAmount: number;
  status: string;
  amountDue: number;
  gatewayOrderId?: string | null;
}

function mapSessionPaymentSummary(
  row: Record<string, unknown>,
  amountDueFromRpc?: number
): SessionPaymentSummary {
  const amount = Number(row.amount);
  const gstAmount = Number(row.gst_amount ?? 0);
  const totalAmount = Number(row.total_amount ?? amount + gstAmount);
  const status = String(row.status);
  const paid = status === "success" || status === "paid";
  const amountDue =
    amountDueFromRpc != null && !Number.isNaN(amountDueFromRpc)
      ? Number(amountDueFromRpc)
      : paid
        ? 0
        : totalAmount;

  return {
    paymentId: (row.payment_id ?? row.id) as string,
    sessionId: row.session_id as string,
    amount,
    gstAmount,
    totalAmount,
    status,
    amountDue,
    gatewayOrderId: row.gateway_order_id ? String(row.gateway_order_id) : null,
  };
}

function mapRazorpayCheckoutError(e: unknown): RazorpaySessionPaymentResult {
  if (isRazorpayUserCancelled(e)) {
    return {
      paymentId: "",
      sessionId: "",
      status: "cancelled",
      cancelled: true,
    };
  }

  const message = e instanceof Error ? e.message : "PAYMENT_FAILED";
  return {
    paymentId: "",
    sessionId: "",
    status: "failed",
    checkoutFailed: true,
    errorMessage: message,
  };
}

async function completeRazorpaySessionCheckout(
  sessionId: string,
  order: CreateRazorpayOrderResponse,
  checkoutOptions?: RazorpayCheckoutOptions
): Promise<RazorpaySessionPaymentResult> {
  const gateway = order.gateway ?? "razorpay";
  if (String(gateway) === "dfccil") throw new Error("Use DFCCIL hosted checkout from the final bill.");
  console.log("[payment-order] gateway", gateway);

  if (gateway === "hdfc") {
    try {
      await openHdfcCheckout({
        gateway: "hdfc",
        checkout_url: order.checkout_url,
        checkout_payload: order.checkout_payload,
        payment_order_id: order.payment_order_id,
        gateway_order_id: order.gateway_order_id ?? order.razorpay_order_id,
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : HDFC_NOT_CONFIGURED;
      return {
        paymentId: order.payment_order_id,
        sessionId,
        status: "failed",
        checkoutFailed: true,
        errorMessage: message,
      };
    }
  }

  try {
    const checkout = await openRazorpayCheckout(order, checkoutOptions);

    const verified = await sessionPaymentService.verifyRazorpaySessionPayment({
      payment_order_id: order.payment_order_id,
      razorpay_order_id: checkout.razorpay_order_id ?? order.razorpay_order_id,
      razorpay_payment_id: checkout.razorpay_payment_id,
      razorpay_signature: checkout.razorpay_signature ?? "",
    });

    console.log("[payment] normalized status", verified.status);

    return {
      paymentId: verified.payment_id,
      sessionId: verified.session_id ?? sessionId,
      razorpayOrderId: verified.gateway_order_id ?? order.razorpay_order_id,
      razorpayPaymentId: verified.gateway_payment_id ?? checkout.razorpay_payment_id,
      status: verified.status,
      receiptNumber: verified.receipt_number,
    };
  } catch (e) {
    const failed = mapRazorpayCheckoutError(e);
    return {
      ...failed,
      paymentId: order.payment_order_id,
      sessionId,
      razorpayOrderId: order.razorpay_order_id,
    };
  }
}

/** Sync UI helper — env readiness. Active gateway is resolved from DB at order create. */
export function checkGatewayConfigured(): boolean {
  if (!paymentConfig.gatewayEnabled) return false;
  return isRazorpayPaymentReady() || paymentConfig.mockEnabled || Boolean(paymentConfig.supabaseUrl);
}

export function isPaymentMockEnabled(): boolean {
  return paymentConfig.mockEnabled;
}

export function isRazorpayPaymentEnabled(): boolean {
  return isRazorpayPaymentReady();
}

export function canOpenRazorpayCheckout(): boolean {
  return isRazorpayPaymentReady() && isRazorpayNativeAvailable();
}

export function getGatewayPendingMessage(): string {
  if (!paymentConfig.gatewayEnabled) {
    return "razorpay.gatewayNotConfigured";
  }
  if (!isRazorpayClientConfigured() && !paymentConfig.supabaseUrl) {
    return "razorpay.keyMissing";
  }
  if (!canUseRazorpayBackend()) {
    return "razorpay.gatewayNotConfigured";
  }
  return "razorpay.title";
}

export async function getPaymentHistory(userId?: string): Promise<Payment[]> {
  const uid = userId ?? requireUserId();
  const { data, error } = await requireSupabase()
    .from("EV_Payments")
    .select("*, EV_Receipts ( id, receipt_number, pdf_url, issued_at )")
    .eq("user_id", uid)
    .order("created_at", { ascending: false });

  if (error) throw error;

  const attempts = dfccilPaymentsEnabled ? await paymentAttempts().catch(() => []) : [];
  return (data ?? []).map((row) => {
    const r = row as Record<string, unknown>;
    const receipts = (r.EV_Receipts as Record<string, unknown>[]) ?? [];
    const receipt = receipts[0];
    const attempt = attempts.find(item => item.paymentId === r.id);
    return {
      id: r.id as string,
      sessionId: (r.session_id as string | null) ?? "",
      totalAmount: Number(r.total_amount ?? r.amount),
      status: attempt?.status ?? r.status as string,
      gatewayAttemptId: attempt?.attemptId,
      gatewayVerified: attempt?.verified,
      gatewayOrderId: attempt?.orderId ?? undefined,
      createdAt: r.created_at as string,
      receiptNumber: r.gateway === "dfccil" ? undefined : receipt ? (receipt.receipt_number as string) : undefined,
      receiptPdfUrl: receipt?.pdf_url ? (receipt.pdf_url as string) : undefined,
    };
  });
}

export async function getSessionPayment(sessionId: string, userId?: string): Promise<SessionPaymentSummary | null> {
  const uid = userId ?? requireUserId();
  try {
    if (!dfccilPaymentsEnabled) await sessionPaymentService.syncSessionPaymentBill(sessionId);
  } catch {
    // RPC may not exist until SESSION_RAZORPAY_PAYMENT.sql is applied.
  }

  // Amount/time limits are not evidence that a bill has been paid.
  if (dfccilPaymentsEnabled) return getSessionPaymentFallback(sessionId, uid);

  // Legacy prepaid behavior when DFCCIL mode is disabled.
  try {
    const session = await sessionService.getSessionById(sessionId, uid);
    if (session && isPrepaidSession(session)) {
      const paid = await getSessionPaymentFallback(sessionId, uid);
      if (paid) {
        return {
          ...paid,
          amountDue: 0,
          status: paid.status === "pending" ? "paid" : paid.status,
        };
      }
    }
  } catch {
    // continue with RPC / fallback
  }

  const { data, error } = await requireSupabase().rpc("ev_get_session_payment", {
    p_user_id: uid,
    p_session_id: sessionId,
  });
  if (error) {
    if (error.code === "42883" || error.message?.includes("ev_get_session_payment")) {
      return getSessionPaymentFallback(sessionId, uid);
    }
    throw error;
  }
  const row = (data as Record<string, unknown>[] | null)?.[0];
  if (!row) return getSessionPaymentFallback(sessionId, uid);
  return mapSessionPaymentSummary(row, Number(row.amount_due));
}

async function getSessionPaymentFallback(sessionId: string, userId: string): Promise<SessionPaymentSummary | null> {
  const { data, error } = await requireSupabase()
    .from("EV_Payments")
    .select("id, session_id, amount, gst_amount, total_amount, status, gateway, gateway_txn_id")
    .eq("session_id", sessionId)
    .eq("user_id", userId)
    .order("created_at", { ascending: false });

  if (error) throw error;
  const rows = (data as Record<string, unknown>[] | null) ?? [];
  if (rows.length === 0) return null;

  const paid = rows.find((r) => {
    const status = String(r.status);
    return status === "success" || status === "paid";
  });
  const row = paid ?? rows[0];

  const summary = mapSessionPaymentSummary({
    payment_id: row.id,
    session_id: row.session_id,
    amount: row.amount,
    gst_amount: row.gst_amount,
    total_amount: row.total_amount,
    status: row.status,
    gateway_order_id:
      row.gateway === "razorpay" && row.status === "pending" ? row.gateway_txn_id : null,
  });

  // Prefer paid rows as amount_due = 0 even if a newer pending row exists (legacy double-bill).
  if (paid) {
    summary.amountDue = 0;
  }

  return summary;
}

export async function processRazorpaySessionPayment(sessionId: string): Promise<RazorpaySessionPaymentResult> {
  const cfg = await getPaymentGatewayConfig(true);
  console.log("[payment-config] testing_mode", cfg.testing_mode);
  console.log("[payment-config] active_gateway", cfg.active_gateway);

  if (cfg.active_gateway === "dfccil") throw new Error("Use DFCCIL hosted checkout from the final bill.");
  const order = await sessionPaymentService.createRazorpaySessionOrder(sessionId);
  const gateway = order.gateway ?? cfg.active_gateway;

  if (gateway === "hdfc") {
    return completeRazorpaySessionCheckout(sessionId, { ...order, gateway: "hdfc" }, {
      description: "Charging session payment",
      purpose: "session_payment",
      sessionId,
    });
  }

  return completeRazorpaySessionCheckout(sessionId, { ...order, gateway: "razorpay" }, {
    description: "Charging session payment",
    purpose: "session_payment",
    sessionId,
  });
}

export type CreateRazorpaySessionPaymentInput = {
  chargerId: string;
  connectorId: number;
  userId?: string;
  calculation: PrepaidPaymentCalculation;
  paymentPayload: PrepaidPaymentOrderPayload;
  tariff: ChargerTariff;
};

/**
 * Prepaid flow: create pending session → pay → then OCPP RemoteStart.
 * Charging must not begin before payment succeeds.
 */
export async function createRazorpaySessionPayment(
  input: CreateRazorpaySessionPaymentInput
): Promise<RazorpaySessionPaymentResult & { sessionId: string }> {
  const payload = input.paymentPayload;
  const prepaidValue =
    payload.plan_mode === "amount"
      ? payload.custom_amount ?? payload.base_amount
      : payload.duration_minutes;

  const charger = await getChargerById(input.chargerId);
  const tariff =
    input.tariff ??
    (charger
      ? await tariffService.getTariffForCharger(charger)
      : await tariffService.getTariffForCharger({
          tariffId: payload.tariff_id,
          type: payload.charger_type,
          maxPowerKw: payload.plan_mode === "time" ? payload.charger_power_kw : 0,
          model: null,
          name: "",
          chargePointId: payload.charge_point_id,
        }));

  let calculation = input.calculation;
  if (
    payload.plan_mode === "amount" &&
    (calculation.ratePerKwh == null || calculation.estimatedKwh == null)
  ) {
    calculation = calculateAmountPayment(prepaidValue, tariff);
  }

  logPrepaidCalculation("payment start", {
    charger_id: input.chargerId,
    charger_type: charger?.type ?? payload.charger_type,
    connector_id: input.connectorId,
    plan_mode: payload.plan_mode,
    tariff_id: tariff.id,
    tariff_name: tariff.name,
    rate_per_kwh: tariff.ratePerKwh,
    session_fee: tariff.sessionFee,
    gst_percent: tariff.gstPercent,
    selected_value: prepaidValue,
    estimated_kwh: calculation.estimatedKwh,
    subtotal: calculation.subtotal ?? calculation.baseAmount,
    gst_amount: calculation.gstAmount,
    total_amount: calculation.totalAmount,
  });

  const options = chargingService.buildPrepaidSessionOptions({
    mode: payload.plan_mode,
    planId: payload.plan_id,
    prepaidValue,
    calculation,
    tariff,
  });
  // Caps/expiry are applied only after payment + live start.
  options.paymentStatus = "pending";
  options.prepaidExpiresAt = undefined;

  let pendingSessionId = "";
  let liveSessionId = "";

  const cancelPending = async () => {
    if (!pendingSessionId) return;
    try {
      await chargingService.cancelPendingPrepaidSession(pendingSessionId, input.userId);
    } catch {
      // best-effort
    }
  };

  try {
    await assertChargerOnlineForMobile(input.chargerId);

    const pending = await chargingService.createPendingPrepaidSession({
      chargerId: input.chargerId,
      connectorId: input.connectorId,
      userId: input.userId,
      options,
    });
    pendingSessionId = pending.id;

    await chargingService.attachPrepaidPaymentRecord(
      pending.id,
      calculation,
      input.userId
    );

    const activeGateway = await getActivePaymentGateway();
    console.log("[payment-config] active_gateway", activeGateway);

    if (!checkGatewayConfigured()) {
      throw new Error("Unable to create payment order");
    }
    if (activeGateway === "razorpay" && !canOpenRazorpayCheckout() && !isPaymentMockEnabled()) {
      throw new Error("Unable to create payment order");
    }

    let paymentId = "";

    if (isPaymentMockEnabled() && activeGateway === "razorpay" && !canOpenRazorpayCheckout()) {
      const summary = await getSessionPayment(pending.id, input.userId);
      if (summary?.paymentId) {
        await requireSupabase()
          .from("EV_Payments")
          .update({
            status: "success",
            gateway: "mock",
            testing_mode: true,
            gateway_txn_id: `mock_${Date.now()}`,
            updated_at: new Date().toISOString(),
          })
          .eq("id", summary.paymentId);
        paymentId = summary.paymentId;
      }
    } else {
      const result = await processRazorpaySessionPayment(pending.id);

      if (
        result.cancelled ||
        result.checkoutFailed ||
        (result.status !== "success" && result.status !== "paid")
      ) {
        await cancelPending();
        if (result.cancelled) throw new Error("Payment cancelled");
        throw new Error(result.errorMessage || "Payment failed");
      }
      paymentId = result.paymentId || "";
    }

    if (!paymentId) {
      await cancelPending();
      throw new Error("Payment failed");
    }

    logPrepaidCalculation("razorpay success", {
      payment_id: paymentId,
      pending_session_id: pendingSessionId,
      total_amount: calculation.totalAmount,
    });

    // Payment succeeded — now start the real OCPP session (like web RemoteStart).
    const paidOptions = {
      ...options,
      paymentStatus: "paid" as const,
      prepaidExpiresAt:
        options.prepaidMode === "time" && options.prepaidDurationMinutes
          ? new Date(Date.now() + options.prepaidDurationMinutes * 60_000).toISOString()
          : undefined,
    };

    const live = await chargingService.startCharging(
      input.chargerId,
      input.connectorId,
      input.userId,
      paidOptions
    );
    liveSessionId = live.id;

    logPrepaidCalculation("ocpp session started", {
      live_session_id: liveSessionId,
      transaction_id: live.transactionId,
      status: live.status,
      prepaid_energy_cap_kwh: paidOptions.prepaidEnergyCapKwh,
      prepaid_duration_minutes: paidOptions.prepaidDurationMinutes,
    });

    await chargingService.migratePaymentToLiveSession({
      pendingSessionId,
      liveSessionId,
      paymentId,
      userId: input.userId,
      options: paidOptions,
    });

    return {
      paymentId,
      sessionId: liveSessionId,
      status: "success",
    };
  } catch (e) {
    if (!liveSessionId) {
      await cancelPending();
    }
    if (e instanceof Error) {
      if (
        /Unable to create payment order|Payment cancelled|Payment failed|Session could not|Connector|USER_INACTIVE|CHARGER|RemoteStart|Bind an active RFID|OCPP/i.test(
          e.message
        )
      ) {
        throw e;
      }
      if (/Razorpay|PAYMENT|GATEWAY|ORDER|cancelled/i.test(e.message)) {
        throw new Error(/cancel/i.test(e.message) ? "Payment cancelled" : "Payment failed");
      }
      if (/not online|CHARGER_NOT_ONLINE/i.test(e.message)) {
        throw new Error("Cannot start charging because this charger is not online.");
      }
      throw new Error(
        liveSessionId ? "Session could not be started after payment" : e.message
      );
    }
    throw e;
  }
}

export async function resumeRazorpaySessionPayment(
  sessionId: string,
  paymentId: string,
  razorpayOrderId: string,
  amount: number
): Promise<RazorpaySessionPaymentResult> {
  const order: CreateRazorpayOrderResponse = {
    payment_order_id: paymentId,
    razorpay_order_id: razorpayOrderId,
    amount,
    amount_paise: Math.round(amount * 100),
    currency: "INR",
    key_id: paymentConfig.razorpayKeyId,
    status: "pending",
  };

  if (!order.key_id) {
    throw new Error("RAZORPAY_KEY_MISSING");
  }

  return completeRazorpaySessionCheckout(sessionId, order, {
    description: "Charging session payment",
    purpose: "session_payment",
    sessionId,
  });
}

export type { CreateRazorpayOrderResponse };
