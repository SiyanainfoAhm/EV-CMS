BEGIN;

-- DFCCIL may report a completed cancellation while the prepaid order is still pending.
-- Persist that verified outcome so mobile cannot keep treating the checkout as open.
CREATE OR REPLACE FUNCTION public.ev_dfccil_verify_demo(
  p_user_id uuid, p_attempt_id uuid, p_result jsonb
) RETURNS public."EV_DfccilDemoOrders" LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
DECLARE
  attempt public."EV_DfccilDemoOrders"%ROWTYPE;
  next_state text;
BEGIN
  SELECT * INTO attempt FROM public."EV_DfccilDemoOrders"
    WHERE id = p_attempt_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'PREPAID_ORDER_NOT_FOUND'; END IF;
  IF attempt.order_id IS NULL OR p_result ->> 'orderId' IS DISTINCT FROM attempt.order_id
    OR p_result ->> 'appId' IS DISTINCT FROM attempt.app_id
    OR jsonb_typeof(p_result -> 'amount') IS DISTINCT FROM 'number'
  THEN RAISE EXCEPTION 'PREPAID_GATEWAY_REFERENCE_MISMATCH'; END IF;
  IF (p_result ->> 'amount')::numeric IS DISTINCT FROM attempt.amount
  THEN RAISE EXCEPTION 'PREPAID_GATEWAY_AMOUNT_MISMATCH'; END IF;

  next_state := CASE
    WHEN p_result ->> 'statusGroup' = 'SUCCESS' AND p_result ->> 'status' = 'CHARGED' THEN 'paid'
    WHEN p_result ->> 'statusGroup' = 'FAILED' AND p_result ->> 'status' = 'FAILED' THEN 'failed'
    WHEN p_result ->> 'statusGroup' = 'FAILED' AND p_result ->> 'status' = 'CANCELLED' THEN 'cancelled'
    WHEN p_result ->> 'statusGroup' = 'FAILED' AND p_result ->> 'status' IN ('TIMEOUT', 'AMOUNT_MISMATCH') THEN 'failed'
    ELSE attempt.payment_state
  END;
  IF attempt.payment_state <> 'pending' THEN RETURN attempt; END IF;

  UPDATE public."EV_DfccilDemoOrders" SET payment_state = next_state, reported_status = p_result ->> 'status',
    paid_at = CASE WHEN next_state = 'paid' THEN now() END
    WHERE id = attempt.id RETURNING * INTO attempt;
  RETURN attempt;
END;
$$;

REVOKE ALL ON FUNCTION public.ev_dfccil_verify_demo(uuid,uuid,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ev_dfccil_verify_demo(uuid,uuid,jsonb) TO service_role;

COMMIT;
