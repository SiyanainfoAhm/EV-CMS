BEGIN;

-- A DFCCIL prepaid payment is verified before RemoteStart creates a session.
-- Keep successful gateway payments visible in payment history even if start fails.
ALTER TABLE public."EV_Payments" ALTER COLUMN session_id DROP NOT NULL;

COMMIT;
