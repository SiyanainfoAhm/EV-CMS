import type { Server } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { config } from "../config.js";
import { isSupabaseConfigured } from "../supabase/client.js";
import * as repo from "../supabase/repository.js";
import { isConnected, registerConnection, unregisterConnection } from "./connections.js";
import { handleInboundMessage } from "./handlers.js";
function extractChargePointId(url: string | undefined): string | null {
  if (!url) return null;
  const path = url.split("?")[0];
  const prefix = `${config.ocppWsPath}/`;
  if (!path.startsWith(prefix)) return null;
  const id = decodeURIComponent(path.slice(prefix.length)).trim().toUpperCase();
  return id.length > 0 ? id : null;
}

export function attachOcppWebSocket(httpServer: Server): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on("upgrade", (request, socket, head) => {
    const chargePointId = extractChargePointId(request.url);
    if (!chargePointId) {
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, chargePointId);
    });
  });

  wss.on("connection", (ws: WebSocket, chargePointId: string) => {
    // Frame trace: every OCPP message in/out, so charger resets can be matched to what preceded them.
    const originalSend = ws.send.bind(ws) as (...args: unknown[]) => void;
    (ws as unknown as { send: (...args: unknown[]) => void }).send = (data: unknown, ...rest: unknown[]) => {
      console.log(`[frame >] ${chargePointId} ${String(data).slice(0, 500)}`);
      originalSend(data, ...rest);
    };
    const conn = registerConnection(chargePointId, ws);
    console.log(`[ocpp] Connected: ${chargePointId}`);
    if (isSupabaseConfigured()) {
      // A reconnect without BootNotification must still map to its DB charger,
      // otherwise StartTransaction is answered Invalid and heartbeats are dropped.
      void repo.findChargerByChargePointId(chargePointId).then((charger) => {
        if (charger && !conn.chargerDbId) conn.chargerDbId = charger.id;
      }).catch((err) => console.error(`[ocpp] Charger lookup failed for ${chargePointId}:`, err));
      void repo.markChargerOnline(chargePointId).catch((err) => {
        console.error(`[ocpp] Failed to mark ${chargePointId} online:`, err);
      });
    }

    // Keep idle sockets alive through proxies between 300s heartbeats; drop dead ones.
    let alive = true;
    ws.on("pong", () => { alive = true; });
    const pingTimer = setInterval(() => {
      if (!alive) { ws.terminate(); return; }
      alive = false;
      try { ws.ping(); } catch { /* socket closing */ }
    }, 30_000);

    ws.on("message", (data) => {
      const raw = typeof data === "string" ? data : data.toString("utf8");
      console.log(`[frame <] ${chargePointId} ${raw.slice(0, 500)}`);
      void handleInboundMessage(conn, raw);
    });

    ws.on("close", (code, reason) => {
      clearInterval(pingTimer);
      console.log(`[ocpp] Close ${chargePointId} code=${code} reason=${String(reason || "").slice(0, 200)} alive=${alive}`);
      unregisterConnection(chargePointId, ws);
      console.log(`[ocpp] Disconnected: ${chargePointId}`);
      // A reconnect can register the new socket before the old one closes; keep it online.
      if (isSupabaseConfigured() && !isConnected(chargePointId)) {
        void repo.markChargerOffline(chargePointId).catch((err) => {
          console.error(`[ocpp] Failed to mark ${chargePointId} offline:`, err);
        });
      }
    });

    ws.on("error", (err) => {
      console.error(`[ocpp] Socket error ${chargePointId}:`, err.message);
    });
  });

  return wss;
}
