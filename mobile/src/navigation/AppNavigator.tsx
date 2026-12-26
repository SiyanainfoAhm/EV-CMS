import { dfccilPaymentTestEnabled, dfccilPaymentsEnabled } from "../config/dfccilPaymentConfig";
import PrepaidChargingScreen from "../screens/PrepaidChargingScreen";
import ProductionPaymentTestScreen from "../screens/ProductionPaymentTestScreen";
import { ActivityIndicator, View, StyleSheet } from "react-native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { useAuth } from "../context/AuthContext";
import MockPaymentScreen from "../screens/MockPaymentScreen";
import DfccilPaymentScreen from "../screens/DfccilPaymentScreen";
import PaymentReturnBridge from "../components/PaymentReturnBridge";
import SsoUsersScreen from "../screens/SsoUsersScreen";
import LoginScreen from "../screens/LoginScreen";
import HomeScreen from "../screens/HomeScreen";
import ChargerListScreen from "../screens/ChargerListScreen";
import ChargerDetailScreen from "../screens/ChargerDetailScreen";
import NearestChargerMapScreen from "../screens/NearestChargerMapScreen";
import QRStartScreen from "../screens/QRStartScreen";
import LiveSessionScreen from "../screens/LiveSessionScreen";
import SessionSummaryScreen from "../screens/SessionSummaryScreen";
import SessionHistoryScreen from "../screens/SessionHistoryScreen";
import PaymentHistoryScreen from "../screens/PaymentHistoryScreen";
import SessionPaymentStatusScreen from "../screens/SessionPaymentStatusScreen";
import RFIDBindingScreen from "../screens/RFIDBindingScreen";
import ProfileScreen from "../screens/ProfileScreen";
import SupportScreen from "../screens/SupportScreen";
import SupportTicketListScreen from "../screens/SupportTicketListScreen";
import SupportTicketDetailScreen from "../screens/SupportTicketDetailScreen";
import NotificationsScreen from "../screens/NotificationsScreen";
import NotificationListenerBridge from "../components/NotificationListenerBridge";
import { colors } from "../theme/colors";

export type RootStackParamList = {
  Login: undefined;
  Home: undefined;
  Chargers: undefined;
  NearestMap: undefined;
  ChargerDetail: { id: string };
  QRStart: { chargerId?: string; connectorId?: number };
  LiveSession: undefined;
  SessionSummary: { sessionId: string; focusPayment?: boolean };
  SessionHistory: undefined;
  PaymentHistory: undefined;
  DfccilPayment: { attemptId: string };
  MockPayment: undefined;
  ProductionPaymentTest: undefined;
  PrepaidCharging: { chargerId: string; connectorId: number; planId: string | null; amount: number; requestId: string; plan: { planMode: "amount" | "time"; planValue: number } };
  SessionPaymentStatus: {
    sessionId: string;
    paymentId: string;
    razorpayOrderId?: string;
    razorpayPaymentId?: string;
    amount: number;
    initialStatus?: string;
    initialMessage?: string;
    initialCheckoutFailed?: boolean;
    initialErrorDetail?: string;
    receiptNumber?: string;
  };
  RFIDBinding: undefined;
  Profile: undefined;
  SsoUsers: undefined;
  Support: undefined;
  SupportTickets: undefined;
  SupportTicketDetail: { id: string };
  Notifications: undefined;
};

const Stack = createNativeStackNavigator<RootStackParamList>();

const screenOptions = {
  headerShown: false,
  contentStyle: { backgroundColor: colors.background },
} as const;

function AuthStack() {
  return (
    <Stack.Navigator screenOptions={screenOptions}>
      <Stack.Screen name="Login" component={LoginScreen} />
    </Stack.Navigator>
  );
}

function MainStack() {
  return (
    <Stack.Navigator screenOptions={screenOptions} initialRouteName="Home">
      <Stack.Screen name="Home" component={HomeScreen} />
      <Stack.Screen name="Chargers" component={ChargerListScreen} />
      <Stack.Screen name="NearestMap" component={NearestChargerMapScreen} />
      <Stack.Screen name="ChargerDetail" component={ChargerDetailScreen} />
      <Stack.Screen name="QRStart" component={QRStartScreen} />
      <Stack.Screen name="LiveSession" component={LiveSessionScreen} />
      <Stack.Screen name="SessionSummary" component={SessionSummaryScreen} />
      <Stack.Screen name="SessionHistory" component={SessionHistoryScreen} />
      <Stack.Screen name="PaymentHistory" component={PaymentHistoryScreen} />
      {dfccilPaymentsEnabled || dfccilPaymentTestEnabled ? <Stack.Screen name="PrepaidCharging" component={PrepaidChargingScreen} /> : null}
      {dfccilPaymentTestEnabled ? <Stack.Screen name="ProductionPaymentTest" component={ProductionPaymentTestScreen} /> : null}
      {__DEV__ ? <Stack.Screen name="MockPayment" component={MockPaymentScreen} /> : null}
      <Stack.Screen name="DfccilPayment" component={DfccilPaymentScreen} />
      <Stack.Screen name="SessionPaymentStatus" component={SessionPaymentStatusScreen} />
      <Stack.Screen name="RFIDBinding" component={RFIDBindingScreen} />
      <Stack.Screen name="Profile" component={ProfileScreen} />
      <Stack.Screen name="SsoUsers" component={SsoUsersScreen} />
      <Stack.Screen name="Support" component={SupportScreen} />
      <Stack.Screen name="SupportTickets" component={SupportTicketListScreen} />
      <Stack.Screen name="SupportTicketDetail" component={SupportTicketDetailScreen} />
      <Stack.Screen name="Notifications" component={NotificationsScreen} />
    </Stack.Navigator>
  );
}

export default function AppNavigator() {
  const { ready, isAuthenticated } = useAuth();

  if (!ready) {
    return (
      <View style={styles.root}>
        <ActivityIndicator size="large" color={colors.emerald} />
      </View>
    );
  }

  return (
    <View style={styles.root}>
      {isAuthenticated ? (
        <>
          <NotificationListenerBridge />
          <PaymentReturnBridge />
          <MainStack key="main" />
        </>
      ) : (
        <AuthStack key="auth" />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.background,
  },
});
