/**
 * Virtual OCPP 1.6J charge point that runs inside the gateway process.
 *
 * It connects to this gateway over a real WebSocket, exactly like a physical charger, so the
 * whole CMS flow (RemoteStart → StartTransaction → MeterValues → prepaid auto-stop →
 * StopTransaction → settlement) runs unchanged. Only the hardware is simulated: the cable is
 * always "plugged in" (idle connectors report Preparing) and energy is generated at a fixed power.
 *
 * Enabled with VIRTUAL_CHARGE_POINTS=ID[,ID]. Each ID must be registered in EV_Chargers.
 */
import WebSocket from "ws";

export const VIRTUAL_VENDOR = "EV-CMS";
export const VIRTUAL_MODEL = "Virtual Charge Point";

type Pending = { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void };

export interface VirtualOptions {
  chargePointId: string;
  url: string;
  powerKw: number;
  meterIntervalMs: number;
  connectors?: number;
  log?: (msg: string) => void;
}

interface Transaction {
  id: number;
  connectorId: number;
  idTag: string;
  meterWh: number;
  timer: ReturnType<typeof setInterval>;
}

const now = () => new Date().toISOString();

export class VirtualChargePoint {
  private ws: WebSocket | null = null;
  private seq = 1;
  private pending = new Map<string, Pending>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private reconnect: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  /** Lifetime energy register in Wh, like a real meter. */
  private registerWh = 0;
  readonly transactions = new Map<number, Transaction>();

  constructor(private readonly opts: VirtualOptions) {}

  private log(msg: string) {
    (this.opts.log ?? console.log)(`[virtual-cp ${this.opts.chargePointId}] ${msg}`);
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnect) clearTimeout(this.reconnect);
    this.clearTimers();
    this.ws?.close();
  }

  private clearTimers() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    for (const tx of this.transactions.values()) clearInterval(tx.timer);
    this.transactions.clear();
  }

  private connect() {
    const ws = new WebSocket(`${this.opts.url}/${encodeURIComponent(this.opts.chargePointId)}`, "ocpp1.6");
    this.ws = ws;
    ws.on("open", () => void this.boot());
    ws.on("message", (data) => this.onMessage(data.toString()));
    ws.on("error", (err) => this.log(`socket error: ${err.message}`));
    ws.on("close", () => {
      this.clearTimers();
      for (const p of this.pending.values()) p.reject(new Error("socket closed"));
      this.pending.clear();
      if (!this.stopped) this.reconnect = setTimeout(() => this.connect(), 5000);
    });
  }

  private call(action: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("not connected"));
    const id = `v${this.seq++}`;
    ws.send(JSON.stringify([2, id, action, payload]));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`timeout waiting for ${action}`));
      }, 15000);
    });
  }

  private reply(id: string, payload: Record<string, unknown>) {
    this.ws?.send(JSON.stringify([3, id, payload]));
  }

  private async boot() {
    try {
      const conf = await this.call("BootNotification", {
        chargePointVendor: VIRTUAL_VENDOR,
        chargePointModel: VIRTUAL_MODEL,
        chargePointSerialNumber: this.opts.chargePointId,
        firmwareVersion: "virtual-1",
      });
      if (conf.status !== "Accepted") {
        this.log(`BootNotification ${String(conf.status)} — is ${this.opts.chargePointId} registered in EV_Chargers?`);
        return;
      }
      const interval = Math.max(30, Number(conf.interval) || 300);
      this.heartbeat = setInterval(() => void this.call("Heartbeat", {}).catch(() => undefined), interval * 1000);
      for (let c = 1; c <= (this.opts.connectors ?? 1); c++) await this.status(c, "Preparing");
      this.log("online (cable connected, idle connectors Preparing)");
    } catch (err) {
      this.log(`boot failed: ${(err as Error).message}`);
    }
  }

  private status(connectorId: number, status: string) {
    return this.call("StatusNotification", { connectorId, errorCode: "NoError", status, timestamp: now() });
  }

  private onMessage(raw: string) {
    let msg: unknown[];
    try { msg = JSON.parse(raw); } catch { return; }
    const [type, id] = [msg[0], String(msg[1])];
    if (type === 3 || type === 4) {
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      if (type === 3) p.resolve((msg[2] ?? {}) as Record<string, unknown>);
      else p.reject(new Error(`${String(msg[2])}: ${String(msg[3])}`));
      return;
    }
    if (type === 2) void this.onCall(id, String(msg[2]), (msg[3] ?? {}) as Record<string, unknown>);
  }

  private busy(connectorId: number) {
    return [...this.transactions.values()].some((t) => t.connectorId === connectorId);
  }

  private async onCall(id: string, action: string, payload: Record<string, unknown>) {
    switch (action) {
      case "RemoteStartTransaction": {
        const connectorId = Number(payload.connectorId ?? 1);
        const idTag = String(payload.idTag ?? "");
        const ok = idTag && connectorId >= 1 && connectorId <= (this.opts.connectors ?? 1) && !this.busy(connectorId);
        this.reply(id, { status: ok ? "Accepted" : "Rejected" });
        if (ok) await this.begin(connectorId, idTag).catch((e) => this.log(`start failed: ${(e as Error).message}`));
        return;
      }
      case "RemoteStopTransaction": {
        const tx = this.transactions.get(Number(payload.transactionId));
        this.reply(id, { status: tx ? "Accepted" : "Rejected" });
        if (tx) await this.end(tx, "Remote").catch((e) => this.log(`stop failed: ${(e as Error).message}`));
        return;
      }
      case "TriggerMessage": {
        this.reply(id, { status: "Accepted" });
        if (payload.requestedMessage === "MeterValues") for (const tx of this.transactions.values()) this.sample(tx);
        if (payload.requestedMessage === "Heartbeat") void this.call("Heartbeat", {}).catch(() => undefined);
        return;
      }
      case "Reset":
      case "UnlockConnector":
      case "ChangeConfiguration":
        this.reply(id, { status: "Accepted" });
        return;
      default:
        this.reply(id, {});
    }
  }

  private async begin(connectorId: number, idTag: string) {
    const conf = await this.call("StartTransaction", { connectorId, idTag, meterStart: this.registerWh, timestamp: now() });
    const txId = Number(conf.transactionId);
    const accepted = (conf.idTagInfo as { status?: string } | undefined)?.status === "Accepted";
    if (!accepted || !(txId > 0)) {
      this.log(`StartTransaction refused: ${JSON.stringify(conf)}`);
      await this.status(connectorId, "Preparing");
      return;
    }
    const tx: Transaction = { id: txId, connectorId, idTag, meterWh: this.registerWh, timer: setInterval(() => this.sample(tx), this.opts.meterIntervalMs) };
    this.transactions.set(txId, tx);
    await this.status(connectorId, "Charging");
    this.log(`charging tx=${txId} on connector ${connectorId} at ${this.opts.powerKw} kW`);
  }

  private sample(tx: Transaction) {
    this.registerWh += Math.round(this.opts.powerKw * 1000 * (this.opts.meterIntervalMs / 3600000));
    tx.meterWh = this.registerWh;
    void this.call("MeterValues", {
      connectorId: tx.connectorId,
      transactionId: tx.id,
      meterValue: [{
        timestamp: now(),
        sampledValue: [
          { value: String(this.registerWh), unit: "Wh", measurand: "Energy.Active.Import.Register" },
          { value: String(Math.round(this.opts.powerKw * 1000)), unit: "W", measurand: "Power.Active.Import" },
        ],
      }],
    }).catch(() => undefined);
  }

  private async end(tx: Transaction, reason: string) {
    clearInterval(tx.timer);
    this.transactions.delete(tx.id);
    await this.call("StopTransaction", { transactionId: tx.id, meterStop: this.registerWh, timestamp: now(), reason, idTag: tx.idTag });
    await this.status(tx.connectorId, "Finishing");
    await this.status(tx.connectorId, "Preparing");
    this.log(`stopped tx=${tx.id} (${reason})`);
  }
}

/** Parses "ID[:guns[:powerKw]],..."; guns default to 1 and power is set by the caller when omitted. */
export function parseVirtualChargePoints(list: string): { chargePointId: string; connectors: number; powerKw?: number }[] {
  return list.split(",").map((s) => s.trim()).filter(Boolean).map((entry) => {
    const [id, guns, power] = entry.split(":");
    const connectors = Number(guns);
    const powerKw = Number(power);
    return {
      chargePointId: id.trim().toUpperCase(),
      connectors: Number.isInteger(connectors) && connectors > 0 ? connectors : 1,
      ...(Number.isFinite(powerKw) && powerKw > 0 ? { powerKw } : {}),
    };
  });
}

export function startVirtualChargePoints(port: number, wsPath: string, env = process.env): VirtualChargePoint[] {
  return parseVirtualChargePoints(env.VIRTUAL_CHARGE_POINTS ?? "").map(({ chargePointId, connectors, powerKw }) => {
    const cp = new VirtualChargePoint({
      chargePointId,
      connectors,
      url: `ws://127.0.0.1:${port}${wsPath}`,
      powerKw: powerKw ?? (Number(env.VIRTUAL_CP_POWER_KW) > 0 ? Number(env.VIRTUAL_CP_POWER_KW) : 30),
      meterIntervalMs: Number(env.VIRTUAL_CP_METER_MS) >= 1000 ? Number(env.VIRTUAL_CP_METER_MS) : 10000,
    });
    cp.start();
    return cp;
  });
}
