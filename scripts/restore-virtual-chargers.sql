-- Bring the retired virtual chargers back. Then set VIRTUAL_CHARGE_POINTS on the OCPP gateway
-- (e.g. in ocpp-gateway/fly.toml: 'DFCCIL-VIRTUAL-01,DFCCIL-VIRTUAL-02:2,DFCCIL-VIRTUAL-AC-01:1:7.4')
-- and redeploy; the virtual points connect and set their own status to online/Available.
UPDATE public."EV_Chargers" SET retired_at = NULL
WHERE charge_point_id IN ('DFCCIL-VIRTUAL-01', 'DFCCIL-VIRTUAL-02', 'DFCCIL-VIRTUAL-AC-01');
