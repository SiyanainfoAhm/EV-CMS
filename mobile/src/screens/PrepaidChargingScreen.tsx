import { useCallback, useEffect, useRef, useState } from "react";
import { ScrollView, Text } from "react-native";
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
  startState: "waiting" | "dispatching" | "started" | "reconciliation";
  checkoutUrl: string | null;
  mockState: "charging" | "completed" | null;
};

async function prepaid(operation: string, values: Record<string, unknown> = {}): Promise<PrepaidAttempt | null> {
  const response = await protectedRequest({ action: "dfccil-prepaid", operation, demo: true, ...values });
  const envelope = await response.json();
  if (!response.ok) {
    if (envelope.error === "Invalid request") {
      throw new Error("The connected EV-CMS server does not support prepaid demos yet.");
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
  const { chargerId, connectorId, planId, amount, requestId, demo } = route.params;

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

  useEffect(() => {
    void run(async () => {
      show(await prepaid("status"));
      setStatusReady(true);
    });
  }, [run, show]);

  const refresh = async (id?: string, startAfterPayment = false) => {
    setStatusReady(false);
    const current = await prepaid("status", id ? { attemptId: id } : {});
    show(current);
    setStatusReady(true);
    if (startAfterPayment && current?.paymentState === "paid" && current.startState === "waiting" && !current.mockState) {
      show(await prepaid("start", { attemptId: current.attemptId }));
    }
  };

  const pay = async () => {
    const current = attempt || await prepaid("create", { chargerId, connectorId, planId, amount, requestId, ...demo });
    show(current);
    if (!current?.checkoutUrl || !current.orderId) return;
    const expected = `https://epay.dfccil.com/Payment/Pay/${encodeURIComponent(current.orderId)}`;
    if (current.checkoutUrl !== expected) throw new Error("Unexpected DFCCIL checkout address.");
    await openDfccilCheckout({ kind: "prepaid", attemptId: current.attemptId }, "in.dfccil.evcms://payments/prepaid/return");
    await refresh(current.attemptId, true);
  };

  const selectedConnector = !attempt || (attempt.chargerId === chargerId && attempt.connectorId === connectorId);
  return <ScrollView contentContainerStyle={{ padding: 20, gap: 16 }}>
    <Header title="Demo prepaid charging" onBack={() => navigation.goBack()} />
    <Text>DFCCIL charges the amount shown. EV-CMS simulates OCPP charging after verifying payment.</Text>
    <Text>₹{(attempt?.amount ?? amount).toFixed(2)} · Gun {attempt?.connectorId ?? connectorId}</Text>
    {attempt?.orderId ? <Text selectable>DFCCIL order {attempt.orderId}</Text> : null}
    {error ? <Text accessibilityRole="alert">{error}</Text> : null}
    {!selectedConnector ? <Text>You have an unresolved order for another gun. Check its status before paying again.</Text> : null}
    {selectedConnector && attempt && attempt.amount !== amount ? <Text>This is your existing order. The amount above is the amount on that order.</Text> : null}
    {attempt?.paymentState === "failed" || attempt?.paymentState === "cancelled" ?
      <Text>Payment {attempt.paymentState}. Go back to choose a plan for a new order.</Text> : null}
    {attempt?.paymentState === "pending" && !attempt.checkoutUrl ?
      <Text>Payment is awaiting verification. Refresh its status before attempting another payment.</Text> : null}
    {attempt?.paymentState === "paid" && attempt.startState === "waiting" && !attempt.mockState ?
      <Text>Payment verified. You can start the simulation without paying again.</Text> : null}
    {attempt?.mockState === "charging" ? <>
      <Text accessibilityLiveRegion="polite">Mock OCPP start accepted · Charging</Text>
      <AppButton title="Stop simulated charging" disabled={busy}
        onPress={() => { void run(async () => show(await prepaid("stop", { attemptId: attempt.attemptId }))); }} />
    </> : null}
    {attempt?.mockState === "completed" ? <Text accessibilityLiveRegion="polite">Simulated charging completed · Payment verified</Text> : null}
    {selectedConnector && (!attempt || attempt.checkoutUrl) ?
      <AppButton title="Pay with DFCCIL" disabled={busy || !statusReady} onPress={() => { void run(pay); }} /> : null}
    {selectedConnector && attempt?.paymentState === "paid" && attempt.startState === "waiting" && !attempt.mockState ?
      <AppButton title="Start simulated charging" disabled={busy}
        onPress={() => { void run(async () => show(await prepaid("start", { attemptId: attempt.attemptId }))); }} /> : null}
    <AppButton title="Refresh status" loading={busy} variant="outline"
      onPress={() => { void run(() => refresh(attempt?.attemptId, selectedConnector && attempt?.paymentState === "pending")); }} />
  </ScrollView>;
}
