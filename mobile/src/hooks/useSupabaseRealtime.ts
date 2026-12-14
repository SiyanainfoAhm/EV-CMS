import { useEffect } from "react";
import { supabase } from "../utils/supabaseClient";

export function useSupabaseRealtime(onChange: () => void, enabled = true): void {
  useEffect(() => {
    if (!enabled || !supabase) return;

    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        onChange();
      }, 300);
    };

    const channel = supabase
      .channel("ev-mobile-realtime")
      .on("postgres_changes", { event: "*", schema: "public", table: "EV_Chargers" }, scheduleRefresh)
      .on("postgres_changes", { event: "*", schema: "public", table: "EV_ChargerConnectors" }, scheduleRefresh)
      .on("postgres_changes", { event: "*", schema: "public", table: "EV_ChargingSessions" }, scheduleRefresh)
      .on("postgres_changes", { event: "*", schema: "public", table: "EV_MeterValues" }, scheduleRefresh)
      .on("postgres_changes", { event: "*", schema: "public", table: "EV_ChargerEvents" }, scheduleRefresh)
      .subscribe();

    return () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      if (supabase) supabase.removeChannel(channel);
    };
  }, [onChange, enabled]);
}
