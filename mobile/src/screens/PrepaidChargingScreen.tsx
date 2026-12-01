import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, ScrollView, StyleSheet, Text, View } from "react-native";
import { colors } from "../theme/colors";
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
  session: {
    powerKw: number;
    energyKwh: number;
    capKwh: number;
    cost: number;
    elapsedSeconds: number;
    stopReason: "limit" | "user" | null;
  } | null;
};

const clock = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

function Meter({ attempt }: { attempt: PrepaidAttempt }) {
  const s = attempt.session;
  if (!s) return null;
  const pct = Math.min(100, s.capKwh ? (s.energyKwh / s.capKwh) * 100 : 0);
  const live = attempt.mockState === "charging";
  return <View style={styles.card} accessibilityLiveRegion="polite">
    <Text style={styles.label}>{live ? "Charging (simulated)" :
      s.stopReason === "limit" ? "Completed: paid limit reached" : "Completed: stopped by you"}</Text>
    <Text style={styles.big}>{s.energyKwh.toFixed(3)} kWh</Text>
    <View style={styles.track}><View style={[styles.fill, { width: `${pct}%` }]} /></View>
    <Text style={styles.muted}>of {s.capKwh.toFixed(3)} kWh paid for</Text>
    <View style={styles.row}>
      <Stat label="Power" value={`${s.powerKw.toFixed(1)} kW`} />
      <Stat label="Time" value={clock(s.elapsedSeconds)} />
      <Stat label="Cost" value={`₹${s.cost.toFixed(2)}`} />
    </View>
    {!live ? <Text style={styles.muted}>Paid ₹{attempt.amount.toFixed(2)} via DFCCIL · used ₹{s.cost.toFixed(2)}</Text> : null}
  </View>;
}

function Stat({ label, value }: { label: string; value: string }) {
  return <View style={{ flex: 1 }}><Text style={styles.muted}>{label}</Text><Text style={styles.stat}>{value}</Text></View>;
}

const styles = StyleSheet.create({
  card: { backgroundColor: colors.card, borderRadius: 16, padding: 16, gap: 8, borderWidth: 1, borderColor: colors.border },
  label: { color: colors.emerald, fontWeight: "600" },
  big: { fontSize: 32, fontWeight: "700", color: colors.text },
  track: { height: 8, borderRadius: 4, backgroundColor: colors.emeraldMuted, overflow: "hidden" },
  fill: { height: 8, backgroundColor: colors.emerald },
  muted: { color: colors.textMuted },
  row: { flexDirection: "row", marginTop: 8 },
  stat: { fontSize: 16, fontWeight: "600", color: colors.text },
});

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

  // Poll the server-side meter while the simulated session runs; the server auto-stops at the paid cap.
  useEffect(() => {
    if (attempt?.mockState !== "charging") return;
    const id = attempt.attemptId;
    const timer = setInterval(() => {
      if (inFlight.current) return;
      prepaid("status", { attemptId: id }).then(show).catch(() => {});
    }, 3000);
    return () => clearInterval(timer);
  }, [attempt?.mockState, attempt?.attemptId, show]);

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
    {!selectedConnector ? <Text>You have an earlier order on another charger or gun (Gun {attempt?.connectorId}). Finish it below before starting a new one.</Text> : null}
    {selectedConnector && attempt && attempt.amount !== amount ? <Text>This is your existing order. The amount above is the amount on that order.</Text> : null}
    {attempt?.paymentState === "failed" || attempt?.paymentState === "cancelled" ?
      <Text>Payment {attempt.paymentState}. Go back to choose a plan for a new order.</Text> : null}
    {attempt?.paymentState === "pending" && !attempt.checkoutUrl ?
      <Text>Payment is awaiting verification. Refresh its status before attempting another payment.</Text> : null}
    {attempt?.paymentState === "paid" && attempt.startState === "waiting" && !attempt.mockState ?
      <Text>Payment verified. You can start the simulation without paying again.</Text> : null}
    {attempt?.mockState === "charging" ? <>
      <Meter attempt={attempt} />
      <AppButton title="Stop simulated charging" disabled={busy}
        onPress={() => { void run(async () => show(await prepaid("stop", { attemptId: attempt.attemptId }))); }} />
    </> : null}
    {attempt?.mockState === "completed" ? <>
      <Meter attempt={attempt} />
      <AppButton title="Done" onPress={() => navigation.goBack()} />
    </> : null}
    {!attempt || attempt.checkoutUrl ?
      <AppButton title="Pay with DFCCIL" disabled={busy || !statusReady} onPress={() => { void run(pay); }} /> : null}
    {attempt?.paymentState === "paid" && attempt.startState === "waiting" && !attempt.mockState ?
      <AppButton title="Start simulated charging" disabled={busy}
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
