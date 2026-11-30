# DFCCIL prepaid demo rollout and rollback

The Android demo charges the selected plan amount through DFCCIL. After the Status API verifies the payment, the app records a simulated charging start. The demo has its own private order ledger and sends no physical charger commands.

## Roll out

1. Have the Supabase owner review the existing production charger, gun, plan and tariff schema. Confirm that only authorized operators can change prices, tariffs and charger configuration. Back up the project. Run [20261201_dfccil_prepaid_demo.sql](supabase/migrations/20261201_dfccil_prepaid_demo.sql) once in the production Supabase SQL Editor. It creates only the demo order ledger and its functions. If any statement fails, the script rolls back as a transaction.
2. Merge the demo PR into `main`, then verify the Vercel Production deployment is Ready. Preserve the existing server-only `DFCCIL_MOBILE_EPAY_HEADER`.
3. In Vercel Production set `DFCCIL_PREPAID_DEMO_VIRTUAL_IDS` to the comma-separated verified DFCCIL Virtual IDs of approved testers. Set `DFCCIL_PREPAID_DEMO_ENABLED=true` and redeploy. Both settings are required to create a real demo order. No OCPP gateway deployment or feature setting is needed.
4. Reload Metro or install the internal build with `EXPO_PUBLIC_ENABLE_DFCCIL_PAYMENT_TEST=true`. Open a charger, select **Gun**, select a plan, and verify the quoted amount before opening DFCCIL checkout. After paying, refresh status if the browser return fails. Confirm **Mock OCPP start accepted · Charging**, then stop the simulated session.

## Roll back

1. Set `DFCCIL_PREPAID_DEMO_ENABLED=false` in Vercel Production and redeploy. Verify the active deployment rejects new demo orders. Existing orders remain available for status checks, and closing creation does not cancel an order or refund a payment.
2. Record and reconcile any open demo orders by DFCCIL order ID and status before retiring the route. Existing checkout links may still be usable while the gateway order is open. Confirm cancellation or reimbursement with the payment owner when required.
3. For a code regression, revert the demo PR through Git and verify the Vercel deployment. Use the prior internal APK or reload Metro from the reverted commit. Keep `EV_DfccilDemoOrders` and its records intact for reconciliation. This rollback leaves standalone ₹1 checkout and physical charging on their existing paths.
