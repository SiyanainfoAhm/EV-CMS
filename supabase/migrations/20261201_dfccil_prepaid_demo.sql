BEGIN;

CREATE TABLE public."EV_DfccilDemoOrders" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES public."EV_Users"(id),
  virtual_id uuid NOT NULL,
  charger_id uuid NOT NULL,
  connector_id integer NOT NULL,
  plan_id uuid REFERENCES public."EV_PrepaidPlans"(id),
  tariff_id uuid NOT NULL REFERENCES public."EV_Tariffs"(id),
  rate_per_kwh numeric NOT NULL CHECK (rate_per_kwh > 0),
  session_fee numeric NOT NULL CHECK (session_fee >= 0),
  gst_percent numeric NOT NULL CHECK (gst_percent >= 0),
  energy_cap_kwh numeric NOT NULL CHECK (energy_cap_kwh > 0),
  app_id text NOT NULL,
  amount numeric(12,2) NOT NULL CHECK (amount > 0 AND amount <= 10000),
  order_id text UNIQUE CHECK (order_id ~ '^[A-Za-z0-9_-]{8,128}$'),
  checkout_url text,
  creation_state text NOT NULL DEFAULT 'reserved' CHECK (creation_state IN ('reserved','ready','unknown','rejected')),
  reported_status text,
  status_checked_at timestamptz,
  plan_mode text NOT NULL CHECK (plan_mode IN ('amount','time')),
  plan_value numeric NOT NULL,
  mock_started_at timestamptz,
  mock_stopped_at timestamptz,
  payment_state text NOT NULL DEFAULT 'pending' CHECK (payment_state IN ('pending','paid','failed','cancelled')),
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, request_id),
  FOREIGN KEY (charger_id, connector_id)
    REFERENCES public."EV_ChargerConnectors"(charger_id, connector_id),
  CHECK ((payment_state = 'paid') = (paid_at IS NOT NULL)),
  CHECK (paid_at IS NULL OR order_id IS NOT NULL),
  CHECK (mock_started_at IS NULL OR payment_state = 'paid'),
  CHECK (mock_stopped_at IS NULL OR mock_started_at IS NOT NULL)
);

CREATE UNIQUE INDEX ev_dfccil_demo_one_unresolved_order
  ON public."EV_DfccilDemoOrders"(user_id)
  WHERE payment_state = 'pending' OR (payment_state = 'paid' AND mock_stopped_at IS NULL);

ALTER TABLE public."EV_DfccilDemoOrders" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public."EV_DfccilDemoOrders" FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public."EV_DfccilDemoOrders" TO service_role;

CREATE FUNCTION public.ev_dfccil_reserve_demo(
  p_user_id uuid, p_virtual_id uuid, p_request_id uuid, p_charger_id uuid,
  p_connector_id integer, p_plan_id uuid, p_mode text, p_value numeric, p_expected_amount numeric, p_app_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  attempt public."EV_DfccilDemoOrders"%ROWTYPE;
  tariff public."EV_Tariffs"%ROWTYPE;
  power numeric;
  plan_amount numeric;
  subtotal numeric;
  cap numeric;
BEGIN
  PERFORM 1 FROM public."EV_Users"
    WHERE id = p_user_id AND sso_sub = p_virtual_id::text AND role = 'User' AND status = 'active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'PAYMENT_ACCESS_DENIED'; END IF;

  SELECT * INTO attempt FROM public."EV_DfccilDemoOrders" WHERE user_id = p_user_id AND request_id = p_request_id;
  IF FOUND THEN
    IF attempt.virtual_id IS DISTINCT FROM p_virtual_id
      OR (attempt.charger_id, attempt.connector_id) IS DISTINCT FROM (p_charger_id, p_connector_id)
      OR attempt.plan_id IS DISTINCT FROM p_plan_id OR attempt.plan_mode IS DISTINCT FROM p_mode
      OR attempt.plan_value IS DISTINCT FROM p_value OR attempt.amount IS DISTINCT FROM p_expected_amount
      OR attempt.app_id IS DISTINCT FROM p_app_id
    THEN RAISE EXCEPTION 'PREPAID_REQUEST_MISMATCH'; END IF;
    RETURN jsonb_build_object('created', false, 'attempt', to_jsonb(attempt));
  END IF;

  IF EXISTS (
    SELECT 1 FROM public."EV_DfccilDemoOrders" WHERE user_id = p_user_id
      AND (payment_state = 'pending' OR (payment_state = 'paid' AND mock_stopped_at IS NULL))
  ) THEN RAISE EXCEPTION 'PREPAID_ORDER_UNRESOLVED'; END IF;

  IF p_value IS NULL OR p_mode IS NULL OR NOT (
    (p_mode = 'amount' AND p_value BETWEEN 50 AND 10000 AND p_value = round(p_value, 2))
    OR (p_mode = 'time' AND p_value BETWEEN 10 AND 240 AND p_value = trunc(p_value))
  ) THEN RAISE EXCEPTION 'PREPAID_PLAN_CHANGED_OR_UNAVAILABLE'; END IF;
  IF p_plan_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public."EV_PrepaidPlans" WHERE id = p_plan_id AND mode = p_mode AND value = p_value AND is_active
  ) THEN RAISE EXCEPTION 'PREPAID_PLAN_CHANGED_OR_UNAVAILABLE'; END IF;

  SELECT t.* INTO tariff FROM public."EV_Chargers" c
    JOIN public."EV_ChargerConnectors" g ON (g.charger_id, g.connector_id) = (c.id, p_connector_id)
    JOIN public."EV_Tariffs" t ON t.id = c.tariff_id AND t.is_active WHERE c.id = p_charger_id;
  IF NOT FOUND OR tariff.rate_per_kwh <= 0 OR tariff.session_fee < 0 OR tariff.gst_percent < 0
  THEN RAISE EXCEPTION 'PREPAID_CONNECTOR_OR_TARIFF_UNAVAILABLE'; END IF;

  IF p_mode = 'amount' THEN
    plan_amount := p_value;
    cap := trunc((round(plan_amount / (1 + tariff.gst_percent / 100), 2) - tariff.session_fee) / tariff.rate_per_kwh, 3);
  ELSE
    SELECT max_power_kw INTO power FROM public."EV_Chargers" WHERE id = p_charger_id;
    IF power IS NULL OR power <= 0 THEN RAISE EXCEPTION 'PREPAID_CONNECTOR_OR_TARIFF_UNAVAILABLE'; END IF;
    cap := round(power * p_value / 60, 3);
    subtotal := round(cap * tariff.rate_per_kwh, 2) + round(tariff.session_fee, 2);
    plan_amount := subtotal + round(subtotal * tariff.gst_percent / 100, 2);
  END IF;
  IF cap <= 0 OR plan_amount <= 0 OR plan_amount > 10000
     OR plan_amount IS DISTINCT FROM p_expected_amount
  THEN RAISE EXCEPTION 'PREPAID_PLAN_CHANGED_OR_UNAVAILABLE'; END IF;

  INSERT INTO public."EV_DfccilDemoOrders" (
    request_id, user_id, virtual_id, charger_id, connector_id, plan_id, tariff_id,
    rate_per_kwh, session_fee, gst_percent, energy_cap_kwh, app_id, amount, plan_mode, plan_value
  ) VALUES (
    p_request_id, p_user_id, p_virtual_id, p_charger_id, p_connector_id, p_plan_id, tariff.id,
    tariff.rate_per_kwh, tariff.session_fee, tariff.gst_percent, cap, p_app_id, plan_amount, p_mode, p_value
  ) RETURNING * INTO attempt;
  RETURN jsonb_build_object('created', true, 'attempt', to_jsonb(attempt));
END;
$$;

REVOKE ALL ON FUNCTION public.ev_dfccil_reserve_demo(uuid,uuid,uuid,uuid,integer,uuid,text,numeric,numeric,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ev_dfccil_reserve_demo(uuid,uuid,uuid,uuid,integer,uuid,text,numeric,numeric,text)
  TO service_role;

-- Only an authenticated gateway Status API response may be passed by the backend.
CREATE FUNCTION public.ev_dfccil_verify_demo(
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
