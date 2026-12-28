export const dfccilPaymentsEnabled = process.env.EXPO_PUBLIC_DFCCIL_PAYMENTS_ENABLED === 'true';
/** Testing only: offers charging without DFCCIL payment. Set in .env.development, which release builds never load. */
export const paymentBypassEnabled = process.env.EXPO_PUBLIC_ENABLE_PAYMENT_BYPASS === 'true';
export const paymentReturnUri = 'in.dfccil.evcms://payments/dfccil/return';
export const dfccilPaymentTestEnabled = __DEV__ || process.env.EXPO_PUBLIC_ENABLE_DFCCIL_PAYMENT_TEST === 'true';
