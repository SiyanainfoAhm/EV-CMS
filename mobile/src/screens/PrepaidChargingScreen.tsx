import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, StyleSheet, Text, View } from "react-native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { openDfccilCheckout } from "../services/dfccilPaymentService";
import type { RootStackParamList } from "../navigation/AppNavigator";
import { protectedRequest } from "../utils/ssoTransport";
import { colors } from "../theme/colors";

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Asks the user a yes/no question; resolves true for the action button. */
const ask = (title: string, body: string, action: string, cancelLabel = "Later") =>
  new Promise<boolean>((resolve) =>
    Alert.alert(title, body, [
      { text: cancelLabel, style: "cancel", onPress: () => resolve(false) },
      { text: action, onPress: () => resolve(true) },
    ], { cancelable: false }));

/**
 * Pay-then-charge runs in the background behind a spinner: it opens the DFCCIL checkout, verifies the
 * payment, starts charging and hands over to Live Session. The user only sees a prompt when they must act.
 */
export default function PrepaidChargingScreen({ navigation, route }: Props) {
  const [message, setMessage] = useState("Opening DFCCIL payment…");
  const finished = useRef(false);
  const { chargerId, connectorId, planId, amount, requestId, plan } = route.params;

  useEffect(() => {
    const leave = (title?: string, body?: string) => {
      if (finished.current) return;
      finished.current = true;
      if (title) Alert.alert(title, body);
      navigation.goBack();
    };
    const goLive = () => {
      if (finished.current) return;
      finished.current = true;
      navigation.replace("LiveSession");
    };
    const poll = async (id: string, keepWaiting: (a: PrepaidAttempt | null) => boolean, tries: number) => {
      let current = await prepaid("status", { attemptId: id });
      for (let i = 0; i < tries && keepWaiting(current) && !finished.current; i++) {
        await sleep(3000);
        current = await prepaid("status", { attemptId: id });
      }
      return current;
    };

    const flow = async (): Promise<void> => {
      // Resume an open order (never pay twice); otherwise create the order for the chosen plan.
      let current = await prepaid("status", { chargerId, connectorId, planId, amount, ...plan });
      // The lookup can find an earlier order that DFCCIL has since cancelled or failed. That order is closed,
      // so it must not end this new attempt. Reusing requestId keeps "create" from duplicating this one.
      if (!current || current.paymentState === "cancelled" || current.paymentState === "failed")
        current = await prepaid("create", { chargerId, connectorId, planId, amount, requestId, ...plan });

      while (!finished.current) {
        if (!current) return leave();
        if (current.paymentState === "failed" || current.paymentState === "cancelled")
          return leave(`Payment ${current.paymentState}`, "Charging was not started. Choose a plan to try again.");
        // A session can only exist after a verified payment. Still, trust the payment state
        // first so stale/mismatched attempt data cannot send a cancelled order to Live Session.
        if (current.paymentState === "paid" && current.startState === "charging") return goLive();
        if (current.paymentState === "paid" && current.startState === "completed") return leave();

        if (current.paymentState === "pending") {
          if (current.checkoutUrl && current.orderId) {
            const expected = `https://epay.dfccil.com/Payment/Pay/${encodeURIComponent(current.orderId)}`;
            if (current.checkoutUrl !== expected) throw new Error("Unexpected DFCCIL checkout address.");
            setMessage("Opening DFCCIL payment…");
            await openDfccilCheckout({ kind: "prepaid", attemptId: current.attemptId }, "in.dfccil.evcms://payments/prepaid/return");
          }
          setMessage("Verifying payment…");
          current = await poll(current.attemptId, (a) => a?.paymentState === "pending", 4);
          if (current?.paymentState === "pending") {
            const again = current.checkoutUrl
              ? await ask("Payment not completed", "Retry payment to reopen this order, or cancel it and choose a different charger.", "Retry payment", "Cancel order")
              : await ask("Payment not confirmed yet", "DFCCIL hasn't confirmed this payment yet. Please don't pay again.", "Check again", "Cancel order");
            if (!again) {
              // Cancel only releases the order after the server verifies with DFCCIL
              // that payment has not started (or is terminal).
              try {
                await prepaid("abandon", { attemptId: current.attemptId });
              } catch (e) {
                return leave(
                  "Order not cancelled",
                  e instanceof Error ? e.message : "DFCCIL has not confirmed that payment processing stopped."
                );
              }
              return leave();
            }
            if (!current.checkoutUrl) current = await prepaid("status", { attemptId: current.attemptId });
          }
          continue;
        }

        // Paid: start charging on the charger (no second payment).
        let startError = "";
        const attemptId = current.attemptId;
        if (current.startState === "waiting") {
          setMessage("Payment verified. Starting charging…");
          try { current = await prepaid("start", { attemptId }); }
          catch (e) {
            startError = e instanceof Error ? e.message : "The charger did not start.";
            current = await prepaid("status", { attemptId });
          }
        }
        if (current?.startState === "starting") {
          setMessage("Waiting for the charger to begin…");
          current = await poll(current.attemptId, (a) => a?.startState === "starting", 25);
        }
        if (current?.paymentState === "paid" && current.startState === "waiting") {
          const again = await ask("Couldn't start charging",
            `${startError || current.startError || "The charger did not begin charging."} Your payment is saved.`, "Retry");
          if (!again) return leave();
        }
      }
    };

    const runFlow = async (): Promise<void> => {
      try { await flow(); }
      catch (e) {
        if (finished.current) return;
        const again = await ask("Something went wrong",
          `${e instanceof Error ? e.message : "Unable to complete prepaid charging."} If you paid, your payment is saved.`, "Retry");
        if (again) return runFlow();
        leave();
      }
    };
    void runFlow();
    return () => { finished.current = true; };
    // Runs once per opened payment; route params are fixed for this screen.
  }, []);

  return (
    <View style={styles.root} accessibilityLiveRegion="polite">
      <ActivityIndicator size="large" color={colors.emerald} />
      <Text style={styles.message}>{message}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, alignItems: "center", justifyContent: "center", gap: 16, padding: 24, backgroundColor: colors.background },
  message: { color: colors.textMuted, fontSize: 15, textAlign: "center" },
});
