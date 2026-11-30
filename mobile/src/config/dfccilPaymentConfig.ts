export const dfccilPaymentsEnabled = process.env.EXPO_PUBLIC_DFCCIL_PAYMENTS_ENABLED === 'true';
export const paymentReturnUri = 'in.dfccil.evcms://payments/dfccil/return';
export const dfccilPaymentTestEnabled = __DEV__ || process.env.EXPO_PUBLIC_ENABLE_DFCCIL_PAYMENT_TEST === 'true';
