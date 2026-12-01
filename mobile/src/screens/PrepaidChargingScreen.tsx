import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, ScrollView, Text } from "react-native";
import { openDfccilCheckout } from "../services/dfccilPaymentService";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import Header from "../components/Header";
import AppButton from "../components/AppButton";
import type { RootStackParamList } from "../navigation/AppNavigator";
import { protectedRequest } from "../utils/ssoTransport";

type Props = NativeStackScreenProps<RootStackParamList, "PrepaidCharging">;
type PrepaidAttempt = {
  attemptId: string;
  chargerId: string;
  connectorId: number;
  orderId: string | null;
  amount: number;
  paymentState: "pending" | "paid" | "failed" | "cancelled";
  startState: "waiting" | "starting" | "charging" | "completed";
  sessionId: string | null;
  startError?: string;
  checkoutUrl: string | null;
};

async function prepaid(operation: string, values: Record<string, unknown> = {}): Promise<PrepaidAttempt | null> {
  const response = await protectedRequest({ action: "dfccil-prepaid", operation, ...values });
  const envelope = await response.json();
  if (!response.ok) {
    if (envelope.error === "Invalid request") {
      throw new Error("The connected EV-CMS server does not support prepaid charging yet.");
    }
    throw new Error(envelope.error || "Unable to check prepaid charging.");
  }
  return JSON.parse(envelope.body).attempt;
}

export default function PrepaidChargingScreen({ navigation, route }: Props) {
  const [attempt, setAttempt] = useState<PrepaidAttempt | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusReady, setStatusReady] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const { chargerId, connectorId, planId, amount, requestId, plan } = route.params;

  const show = useCallback((next: PrepaidAttempt | null) => {
    setAttempt(next);
  }, []);

  const run = useCallback(async (work: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try { await work(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to check prepaid charging."); }
    finally { inFlight.current = false; setBusy(false); }
  }, []);

  // Continue to payment opens DFCCIL straight away: with no open order, create it and go to checkout immediately.
  // This screen only stays behind to verify the payment and start charging (then Live Session takes over).
  const autoPaid = useRef(false);
  useEffect(() => {
    void run(async () => {
      const current = await prepaid("status");
      show(current);
      setStatusReady(true);
      if (!current && !autoPaid.current) {
        autoPaid.current = true;
        await pay(null);
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run, show]);

  // Once the real OCPP session is linked, the regular Live Session screen takes over.
  useEffect(() => {
    if (attempt?.startState === "charging") navigation.replace("LiveSession");
  }, [attempt?.startState, navigation]);

  useEffect(() => {
    if (attempt?.startState !== "starting") return;
    const id = attempt.attemptId;
    const timer = setInterval(() => {
      if (!inFlight.current) prepaid("status", { attemptId: id }).then(show).catch(() => {});
    }, 3000);
    return () => clearInterval(timer);
  }, [attempt?.startState, attempt?.attemptId, show]);

  const refresh = async (id?: string, startAfterPayment = false) => {
    setStatusReady(false);
    const current = await prepaid("status", id ? { attemptId: id } : {});
    show(current);
    setStatusReady(true);
    if (startAfterPayment && current?.paymentState === "paid" && current.startState === "waiting") {
      show(await prepaid("start", { attemptId: current.attemptId }));
    }
  };

  const pay = async (existing: PrepaidAttempt | null = attempt) => {
    const current = existing || await prepaid("create", { chargerId, connectorId, planId, amount, requestId, ...plan });
    show(current);
    if (!current?.checkoutUrl || !current.orderId) return;
    const expected = `https://epay.dfccil.com/Payment/Pay/${encodeURIComponent(current.orderId)}`;
    if (current.checkoutUrl !== expected) throw new Error("Unexpected DFCCIL checkout address.");
    await openDfccilCheckout({ kind: "prepaid", attemptId: current.attemptId }, "in.dfccil.evcms://payments/prepaid/return");
    await refresh(current.attemptId, true);
  };

  const selectedConnector = !attempt || (attempt.chargerId === chargerId && attempt.connectorId === connectorId);
  return <ScrollView contentContainerStyle={{ padding: 20, gap: 16 }}>
    <Header title="Prepaid charging" onBack={() => navigation.goBack()} />
    <Text>DFCCIL charges the amount shown. Charging starts on the charger once the payment is verified.</Text>
    <Text>₹{(attempt?.amount ?? amount).toFixed(2)} · Gun {attempt?.connectorId ?? connectorId}</Text>
    {attempt?.orderId ? <Text selectable>DFCCIL order {attempt.orderId}</Text> : null}
    {error ? <Text accessibilityRole="alert">{error}</Text> : null}
    {!selectedConnector ? <Text>You have an earlier order on another charger or gun (Gun {attempt?.connectorId}). Finish it below before starting a new one.</Text> : null}
    {selectedConnector && attempt && attempt.amount !== amount ? <Text>This is your existing order. The amount above is the amount on that order.</Text> : null}
    {attempt?.paymentState === "failed" || attempt?.paymentState === "cancelled" ?
      <Text>Payment {attempt.paymentState}. Go back to choose a plan for a new order.</Text> : null}
    {attempt?.paymentState === "pending" && !attempt.checkoutUrl ?
      <Text>Payment is awaiting verification. Refresh its status before attempting another payment.</Text> : null}
    {attempt?.paymentState === "paid" && attempt.startState === "waiting" ?
      <Text>Payment verified. Make sure the gun shows Preparing (cable connected), then start charging. You will not be charged again.</Text> : null}
    {attempt?.startError ? <Text accessibilityRole="alert">{attempt.startError}</Text> : null}
    {attempt?.startState === "starting" ?
      <Text accessibilityLiveRegion="polite">The charger accepted the start. Waiting for it to begin charging… Refresh status in a moment.</Text> : null}
    {attempt?.startState === "completed" ? <>
      <Text accessibilityLiveRegion="polite">Charging session completed · Paid ₹{attempt.amount.toFixed(2)} via DFCCIL</Text>
      <AppButton title="Done" onPress={() => navigation.goBack()} />
    </> : null}
    {!attempt || attempt.checkoutUrl ?
      <AppButton title="Pay with DFCCIL" disabled={busy || !statusReady} onPress={() => { void run(() => pay()); }} /> : null}
    {attempt?.paymentState === "paid" && attempt.startState === "waiting" ?
      <AppButton title="Start charging" disabled={busy}
        onPress={() => { void run(async () => show(await prepaid("start", { attemptId: attempt.attemptId }))); }} /> : null}
    {attempt?.paymentState === "pending" ?
      <AppButton title="Abandon this order" variant="outline" disabled={busy}
        onPress={() => Alert.alert("Abandon this order?",
          "Only do this if you have not paid. EV-CMS first checks with DFCCIL and keeps the order if it may still be charged.",
          [{ text: "Keep order", style: "cancel" },
           { text: "Abandon", style: "destructive", onPress: () => { void run(async () => {
             const closed = await prepaid("abandon", { attemptId: attempt.attemptId });
             if (closed?.paymentState === "paid") { show(closed); return; }
             Alert.alert("Order abandoned", "Choose a plan again to start a new order.");
             navigation.goBack();
           }); } }])} /> : null}
    <AppButton title="Refresh status" loading={busy} variant="outline"
      onPress={() => { void run(() => refresh(attempt?.attemptId, attempt?.paymentState === "pending")); }} />
  </ScrollView>;
}
