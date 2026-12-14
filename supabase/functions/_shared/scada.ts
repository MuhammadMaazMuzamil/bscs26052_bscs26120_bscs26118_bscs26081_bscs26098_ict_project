// Shared SCADA physics, state machine, and message formatting constants (authoritative backend source)

export const TICK_MS = 500;
export const DT = TICK_MS / 1000;
export const MAX_DEPTH = 7.5;
export const BASE_IN = 0.24;
export const PEAK_IN = 2.45;
export const RECEDE_IN = 0.45;
export const DRY = 10.0;
export const FLOOD_TAKEOVER = 100.0;
export const M3_PER_PCT = 2.45;
export const CFG = { S5_GATE: 15, S5_EXIT: 45 };

export const PUMPS = [
  { name: "Alpha", lps: 1200, rate: 0.5 },
  { name: "Bravo", lps: 1200, rate: 0.5 },
  { name: "Charlie", lps: 1500, rate: 0.6 },
  { name: "Delta", lps: 1500, rate: 0.6 },
] as const;

export const STATES: Record<number, { key: string; name: string; pumps: number; gate: number }> = {
  1: { key: "S1", name: "NORMAL", pumps: 0, gate: 15 },
  2: { key: "S2", name: "THRESHOLD", pumps: 1, gate: 40 },
  3: { key: "S3", name: "ACTUATION", pumps: 4, gate: 85 },
  4: { key: "S4", name: "DISPATCH", pumps: 4, gate: 85 },
  5: { key: "S5", name: "RECOVERY", pumps: 0, gate: CFG.S5_GATE },
};

const RAMP = 6;
const PEAK = 22;
const TAPER = 10;
const RECEDE = 40;

export interface BasinRow {
  id: string;
  name: string;
  water_level: number;
  gate_pct: number;
  pumps: boolean[];
  state: number;
  manual_override: boolean;
  plc_online: boolean;
  storm_active: boolean;
  storm_tick: number;
  inflow_rate: number;
  outflow_rate: number;
  pump_flow_rate: number;
  net_flow_rate: number;
  spill_pct: number;
  spill_rate: number;
  flood_active: boolean;
  auto_alert: boolean;
  alert_latched: boolean;
  trip_logged: boolean;
  takeover_latched: boolean;
  last_processed_by?: string | null;
  updated_at?: string;
}

export interface AuditEvent {
  log_type: "i" | "w" | "c" | "o" | "m";
  message: string;
  source: "backend" | "operator" | "dispatcher";
}

export const clamp = (v: number, a: number, b: number): number => Math.max(a, Math.min(b, v));
export const depthMeters = (pct: number): number => (pct / 100) * MAX_DEPTH;
export const activePumpCount = (pumps: boolean[]): number => pumps.filter(Boolean).length;
export const calcOut = (gate: number, water: number): number => (gate / 100) * 1.6 * (0.5 + water / 84.0);
export const calcPumpRate = (pumps: boolean[]): number =>
  PUMPS.reduce((acc, p, i) => acc + (pumps[i] ? p.rate : 0), 0);

export function stormInflow(t: number): number | null {
  if (t < RAMP) return BASE_IN + (PEAK_IN - BASE_IN) * ((t + 1) / RAMP);
  if (t < RAMP + PEAK) return PEAK_IN;
  if (t < RAMP + PEAK + TAPER) return PEAK_IN - (PEAK_IN - RECEDE_IN) * ((t - RAMP - PEAK + 1) / TAPER);
  if (t < RAMP + PEAK + TAPER + RECEDE) return RECEDE_IN;
  return null;
}

export function nextState(currentState: number, water: number): number {
  switch (currentState) {
    case 1:
      if (water > 80) return 2;
      break;
    case 2:
      if (water > 85) return 3;
      if (water <= 75) return 1;
      break;
    case 3:
      if (water >= 90) return 4;
      if (water < 50) return 5;
      break;
    case 4:
      if (water < 50) return 5;
      break;
    case 5:
      if (water <= CFG.S5_EXIT) return 1;
      break;
  }
  return currentState;
}

export function applySetpoints(b: BasinRow): void {
  const st = STATES[b.state] ?? STATES[1];
  b.gate_pct = st.gate;
  b.pumps = PUMPS.map((_, i) => i < st.pumps && b.water_level > DRY);
}

export function modeText(b: BasinRow): string {
  if (!b.plc_online) return "AUTO-PLC OFFLINE (HOLD LAST STATE)";
  if (b.manual_override) return "MANUAL OVERRIDE";
  return "AUTO-PLC CLOSED-LOOP";
}

export function normalizePhone(raw: string): string {
  const cleaned = raw.replace(/[^\d+]/g, "");
  return /^03\d{9}$/.test(cleaned) ? "+92" + cleaned.slice(1) : cleaned;
}

export function splitPhoneList(raw: string): string[] {
  return [...new Set(raw.split(/[,;\n]+/).map(normalizePhone).filter((x) => x.length >= 7))];
}

export function formatAlertMessage(
  b: BasinRow,
  audience: "team" | "auth" | "pub",
  contacts: { team_name?: string; auth_name?: string; emergency_number?: string } | null
): string {
  const st = STATES[b.state] ?? STATES[1];
  const pumpsOn = activePumpCount(b.pumps);
  const spilledM3 = b.spill_pct * M3_PER_PCT;
  const now = new Date();
  const hh = String(now.getUTCHours()).padStart(2, "0");
  const mm = String(now.getUTCMinutes()).padStart(2, "0");

  if (audience === "auth") {
    return (
      `FLOOD ${b.flood_active ? "EMERGENCY" : "ALERT"} — HydroGuard ${b.id} storm basin ` +
      `${b.flood_active ? "is OVERTOPPING" : "is near capacity"}.\n` +
      `Level: ${b.water_level.toFixed(1)}% (${depthMeters(b.water_level).toFixed(2)} m of ${MAX_DEPTH} m)` +
      `${b.flood_active ? `\nEst. spilled: ${spilledM3.toFixed(1)} m³` : ""}\n` +
      `Pumps: ${pumpsOn}/4 · Spillway: ${Math.round(b.gate_pct)}%\n` +
      `State: ${st.key} ${st.name} (${modeText(b)})\n` +
      `Time (UTC): ${hh}:${mm}\nRequesting immediate response.`
    );
  }

  if (audience === "pub") {
    const emergency = contacts?.emergency_number?.trim() || "1122";
    return (
      `FLOOD ${b.flood_active ? "WARNING" : "ADVISORY"} — ${b.id}\n` +
      `${b.flood_active ? "The storm basin is overflowing." : "Storm basin water is very high."} ` +
      `Avoid low-lying roads, underpasses and drains. Move to higher ground and never drive through floodwater.\n` +
      `Emergency: ${emergency}`
    );
  }

  const teamName = contacts?.team_name?.trim();
  return (
    `HYDROGUARD ALERT — ${b.name}${teamName ? `\nTo: ${teamName}` : ""}\n` +
    `Water level: ${b.water_level.toFixed(1)}% (${depthMeters(b.water_level).toFixed(2)} m of ${MAX_DEPTH} m)\n` +
    `Active pumps: ${pumpsOn}/4\n` +
    `Spillway opening: ${Math.round(b.gate_pct)}%\n` +
    `State: ${st.key} ${st.name}\n` +
    `Mode: ${modeText(b)}` +
    `${b.flood_active ? "\nFLOOD: basin overtopping" : ""}`
  );
}
