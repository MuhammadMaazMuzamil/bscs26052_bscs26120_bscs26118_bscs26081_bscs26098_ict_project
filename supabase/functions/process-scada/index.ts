import { corsHeaders, jsonResponse, requireAuth } from "../_shared/cors.ts";
import {
  activePumpCount,
  applySetpoints,
  AuditEvent,
  BASE_IN,
  BasinRow,
  calcOut,
  calcPumpRate,
  clamp,
  DRY,
  DT,
  FLOOD_TAKEOVER,
  M3_PER_PCT,
  nextState,
  PUMPS,
  STATES,
  stormInflow,
} from "../_shared/scada.ts";

type ScadaAction =
  | "get_state"
  | "tick"
  | "storm_toggle"
  | "set_pump"
  | "all_pumps"
  | "set_gate"
  | "set_water"
  | "jump_state"
  | "toggle_plc"
  | "release_override"
  | "set_auto_alert"
  | "reset";

interface ScadaRequest {
  basinId?: string;
  action: ScadaAction;
  payload?: Record<string, unknown>;
}

function stepPhysics(b: BasinRow, events: AuditEvent[]): void {
  let inflow = BASE_IN;
  if (b.storm_active) {
    const v = stormInflow(b.storm_tick++);
    if (v === null) {
      b.storm_active = false;
      b.storm_tick = 0;
      events.push({ log_type: "o", message: "Storm simulation ended — base stream restored", source: "backend" });
    } else {
      inflow = v;
    }
  }

  b.inflow_rate = inflow;
  b.outflow_rate = calcOut(b.gate_pct, b.water_level);
  b.pump_flow_rate = calcPumpRate(b.pumps);
  b.net_flow_rate = inflow - b.outflow_rate - b.pump_flow_rate;

  let nw = b.water_level + b.net_flow_rate * DT;
  b.spill_rate = 0;
  if (nw > 100) {
    b.spill_rate = (nw - 100) / DT;
    b.spill_pct += nw - 100;
    nw = 100;
  }
  b.water_level = clamp(nw, 0, 100);

  evaluateControlAndSafety(b, events);
}

function evaluateControlAndSafety(b: BasinRow, events: AuditEvent[]): void {
  // Hardware dry-run interlock — always active
  if (b.water_level <= DRY) {
    if (activePumpCount(b.pumps) > 0) {
      b.pumps = [false, false, false, false];
      if (!b.trip_logged) {
        events.push({
          log_type: "c",
          message: `DRY-RUN INTERLOCK: all pumps tripped OFF at ${b.water_level.toFixed(1)}%`,
          source: "backend",
        });
        b.trip_logged = true;
      }
    }
  } else {
    b.trip_logged = false;
  }

  // Flood-risk takeover: PLC forcibly releases override / offline state at 100%
  if (b.water_level >= FLOOD_TAKEOVER && !b.takeover_latched) {
    b.takeover_latched = true;
    if (b.manual_override || !b.plc_online) {
      b.manual_override = false;
      b.plc_online = true;
      events.push({
        log_type: "c",
        message: `FLOODING — manual override released, Auto-PLC took control (level ${b.water_level.toFixed(1)}%)`,
        source: "backend",
      });
    }
  }
  if (b.water_level <= 90) {
    b.takeover_latched = false;
  }

  // Flood overtopping detection
  if (b.spill_rate > 0 && !b.flood_active) {
    b.flood_active = true;
    events.push({
      log_type: "c",
      message: `FLOODING: basin overtopping at ${b.water_level.toFixed(1)}% — alert authorities & citizens`,
      source: "backend",
    });
  }
  if (b.flood_active && b.water_level < 95) {
    b.flood_active = false;
    events.push({
      log_type: "o",
      message: `Flood subsided — est. ${(b.spill_pct * M3_PER_PCT).toFixed(1)} m³ spilled in total`,
      source: "backend",
    });
  }

  // Closed-loop state machine
  const ns = nextState(b.state, b.water_level);
  if (ns !== b.state) {
    const fromKey = STATES[b.state]?.key ?? `S${b.state}`;
    const toState = STATES[ns];
    b.state = ns;
    const logType: AuditEvent["log_type"] = ns >= 3 && ns < 5 ? "c" : ns === 2 ? "w" : ns === 1 ? "o" : "m";
    events.push({
      log_type: logType,
      message: `State ${fromKey} → ${toState.key}: ${toState.name} at ${b.water_level.toFixed(1)}%`,
      source: "backend",
    });
  }

  if (b.plc_online && !b.manual_override) {
    applySetpoints(b);
    b.outflow_rate = calcOut(b.gate_pct, b.water_level);
    b.pump_flow_rate = calcPumpRate(b.pumps);
    b.net_flow_rate = b.inflow_rate - b.outflow_rate - b.pump_flow_rate;
  }
}

async function triggerBackendDispatcher(
  supabaseUrl: string,
  serviceRoleKey: string,
  basinId: string,
  audience: "team" | "auth",
  triggeredBy: "auto_plc" | "flood_takeover"
): Promise<{ ok: boolean; summary?: string; error?: string }> {
  try {
    const resp = await fetch(`${supabaseUrl}/functions/v1/dispatch-alert`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${serviceRoleKey}`,
        "x-internal-caller": "process-scada",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        basinId,
        audience,
        channel: "sms",
        triggeredBy,
        label: triggeredBy === "flood_takeover" ? "flood-overtop" : "auto-alert-90",
      }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return { ok: false, error: data?.error || `HTTP ${resp.status}` };
    }
    return { ok: true, summary: data?.summary };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const auth = await requireAuth(req);
  if (auth instanceof Response) return auth;

  let body: ScadaRequest;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON payload" }, 400);
  }

  const basinId = body.basinId || "SECTOR-04";
  const action = body.action || "get_state";
  const payload = body.payload || {};

  const { data: basinData, error: basinErr } = await auth.adminClient
    .from("basins")
    .select("*")
    .eq("id", basinId)
    .single();

  if (basinErr || !basinData) {
    return jsonResponse({ error: `Basin ${basinId} not found` }, 404);
  }

  if (action === "get_state") {
    const [telemetryRes, logsRes, dispatchesRes, contactsRes] = await Promise.all([
      auth.adminClient
        .from("telemetry_history")
        .select("*")
        .eq("basin_id", basinId)
        .order("recorded_at", { ascending: false })
        .limit(120),
      auth.adminClient
        .from("audit_logs")
        .select("*")
        .eq("basin_id", basinId)
        .order("created_at", { ascending: false })
        .limit(100),
      auth.adminClient
        .from("alert_dispatches")
        .select("*")
        .eq("basin_id", basinId)
        .order("created_at", { ascending: false })
        .limit(50),
      auth.adminClient.from("alert_contacts").select("*").eq("basin_id", basinId).maybeSingle(),
    ]);

    return jsonResponse({
      ok: true,
      basin: basinData,
      telemetry: (telemetryRes.data ?? []).reverse(),
      logs: logsRes.data ?? [],
      dispatches: dispatchesRes.data ?? [],
      contacts: contactsRes.data ?? null,
    });
  }

  const b: BasinRow = {
    ...(basinData as BasinRow),
    pumps: Array.isArray(basinData.pumps) ? [...basinData.pumps] : [false, false, false, false],
  };
  const events: AuditEvent[] = [];
  let recordTelemetry = false;

  switch (action) {
    case "tick": {
      const requestedSteps = Number(payload.steps ?? 2);
      const steps = clamp(Number.isFinite(requestedSteps) ? Math.round(requestedSteps) : 2, 1, 6);
      for (let i = 0; i < steps; i++) {
        stepPhysics(b, events);
      }
      recordTelemetry = true;
      break;
    }

    case "storm_toggle": {
      b.storm_active = !b.storm_active;
      b.storm_tick = 0;
      events.push({
        log_type: b.storm_active ? "w" : "o",
        message: b.storm_active ? "Storm simulation started" : "Storm simulation stopped",
        source: "operator",
      });
      stepPhysics(b, events);
      recordTelemetry = true;
      break;
    }

    case "set_pump": {
      const i = Number(payload.index);
      const want = Boolean(payload.on);
      if (i < 0 || i > 3 || !Number.isInteger(i)) {
        return jsonResponse({ error: "Pump index must be 0..3" }, 400);
      }
      if (want && b.water_level <= DRY) {
        events.push({
          log_type: "w",
          message: `Start of pump ${PUMPS[i].name} blocked by dry-run interlock at ${b.water_level.toFixed(1)}%`,
          source: "backend",
        });
        break;
      }
      if (!b.manual_override) {
        b.manual_override = true;
        events.push({ log_type: "w", message: `Manual override engaged (pump ${PUMPS[i].name})`, source: "operator" });
      }
      b.pumps[i] = want;
      events.push({
        log_type: "m",
        message: `Pump ${PUMPS[i].name} manually ${want ? "started" : "stopped"}`,
        source: "operator",
      });
      evaluateControlAndSafety(b, events);
      recordTelemetry = true;
      break;
    }

    case "all_pumps": {
      const want = Boolean(payload.on);
      if (want && b.water_level <= DRY) {
        events.push({
          log_type: "w",
          message: `Start all pumps blocked by dry-run interlock at ${b.water_level.toFixed(1)}%`,
          source: "backend",
        });
        break;
      }
      if (!b.manual_override) {
        b.manual_override = true;
        events.push({
          log_type: "w",
          message: `Manual override engaged (${want ? "start all pumps" : "stop all pumps"})`,
          source: "operator",
        });
      }
      b.pumps = [want, want, want, want];
      events.push({
        log_type: "m",
        message: want ? "All pumps manually started" : "All pumps manually stopped",
        source: "operator",
      });
      evaluateControlAndSafety(b, events);
      recordTelemetry = true;
      break;
    }

    case "set_gate": {
      const value = clamp(Number(payload.value ?? b.gate_pct), 0, 100);
      if (!b.manual_override) {
        b.manual_override = true;
        events.push({ log_type: "w", message: "Manual override engaged (spillway gate)", source: "operator" });
      }
      b.gate_pct = value;
      events.push({
        log_type: "m",
        message: `Spillway manually set to ${Math.round(value)}%`,
        source: "operator",
      });
      evaluateControlAndSafety(b, events);
      recordTelemetry = true;
      break;
    }

    case "set_water": {
      const value = clamp(Number(payload.value ?? b.water_level), 0, 100);
      b.water_level = value;
      if (value >= 100) {
        b.spill_rate = Math.max(0, b.net_flow_rate);
      } else {
        b.spill_rate = 0;
      }
      events.push({
        log_type: "i",
        message: `Water level set to ${value.toFixed(1)}% manually`,
        source: "operator",
      });
      evaluateControlAndSafety(b, events);
      recordTelemetry = true;
      break;
    }

    case "jump_state": {
      const target = Number(payload.state);
      if (!STATES[target]) {
        return jsonResponse({ error: "Target state must be 1..5" }, 400);
      }
      const fromKey = STATES[b.state]?.key ?? `S${b.state}`;
      b.manual_override = false;
      b.state = target;
      applySetpoints(b);
      b.outflow_rate = calcOut(b.gate_pct, b.water_level);
      b.pump_flow_rate = calcPumpRate(b.pumps);
      b.net_flow_rate = b.inflow_rate - b.outflow_rate - b.pump_flow_rate;
      events.push({
        log_type: "m",
        message: `Operator forced ${fromKey} → ${STATES[target].key} (test) — setpoints applied`,
        source: "operator",
      });
      recordTelemetry = true;
      break;
    }

    case "toggle_plc": {
      b.plc_online = !b.plc_online;
      if (b.plc_online) {
        b.manual_override = false;
        applySetpoints(b);
        events.push({
          log_type: "o",
          message: "Auto-PLC ONLINE — override cleared, state setpoints applied",
          source: "operator",
        });
      } else {
        events.push({
          log_type: "w",
          message: "Auto-PLC OFFLINE — holding last state",
          source: "operator",
        });
      }
      evaluateControlAndSafety(b, events);
      recordTelemetry = true;
      break;
    }

    case "release_override": {
      if (b.manual_override) {
        b.manual_override = false;
        if (b.plc_online) applySetpoints(b);
        events.push({
          log_type: "o",
          message: "Manual override released — Auto-PLC resumed",
          source: "operator",
        });
        evaluateControlAndSafety(b, events);
        recordTelemetry = true;
      }
      break;
    }

    case "set_auto_alert": {
      b.auto_alert = Boolean(payload.enabled);
      events.push({
        log_type: "m",
        message: `Auto-alert ${b.auto_alert ? "armed" : "disarmed"}`,
        source: "operator",
      });
      break;
    }

    case "reset": {
      b.water_level = 42.0;
      b.gate_pct = 15.0;
      b.pumps = [false, false, false, false];
      b.state = 1;
      b.manual_override = false;
      b.plc_online = true;
      b.storm_active = false;
      b.storm_tick = 0;
      b.inflow_rate = BASE_IN;
      b.outflow_rate = calcOut(15, 42);
      b.pump_flow_rate = 0;
      b.net_flow_rate = b.inflow_rate - b.outflow_rate;
      b.spill_pct = 0;
      b.spill_rate = 0;
      b.flood_active = false;
      b.alert_latched = false;
      b.trip_logged = false;
      b.takeover_latched = false;
      events.push({
        log_type: "m",
        message: "System reset — equilibrium 42.0%, gate 15%, S1 NORMAL",
        source: "operator",
      });
      recordTelemetry = true;
      break;
    }

    default:
      return jsonResponse({ error: `Unsupported action: ${action}` }, 400);
  }

  // Backend auto-dispatch trigger when water > 90% and auto_alert is armed
  let autoDispatch: { ok: boolean; summary?: string; error?: string } | null = null;
  if (b.water_level > 90 && !b.alert_latched && b.auto_alert) {
    b.alert_latched = true;
    events.push({
      log_type: "c",
      message: `Auto-alert: water ${b.water_level.toFixed(1)}% is above 90% — calling backend dispatcher`,
      source: "backend",
    });
    autoDispatch = await triggerBackendDispatcher(
      auth.supabaseUrl,
      auth.serviceRoleKey,
      basinId,
      "team",
      "auto_plc"
    );
    if (!autoDispatch.ok) {
      events.push({
        log_type: "w",
        message: `Auto-alert dispatch skipped: ${autoDispatch.error}`,
        source: "backend",
      });
    }
  }
  if (b.water_level <= 85) {
    b.alert_latched = false;
  }

  // Persist authoritative basin state
  const { data: updatedBasin, error: updateErr } = await auth.adminClient
    .from("basins")
    .update({
      water_level: b.water_level,
      gate_pct: b.gate_pct,
      pumps: b.pumps,
      state: b.state,
      manual_override: b.manual_override,
      plc_online: b.plc_online,
      storm_active: b.storm_active,
      storm_tick: b.storm_tick,
      inflow_rate: b.inflow_rate,
      outflow_rate: b.outflow_rate,
      pump_flow_rate: b.pump_flow_rate,
      net_flow_rate: b.net_flow_rate,
      spill_pct: b.spill_pct,
      spill_rate: b.spill_rate,
      flood_active: b.flood_active,
      auto_alert: b.auto_alert,
      alert_latched: b.alert_latched,
      trip_logged: b.trip_logged,
      takeover_latched: b.takeover_latched,
      last_processed_by: auth.user?.id ?? null,
    })
    .eq("id", basinId)
    .select("*")
    .single();

  if (updateErr) {
    return jsonResponse({ error: `Failed to save basin state: ${updateErr.message}` }, 500);
  }

  // Write telemetry sample and audit logs concurrently
  const writes: Promise<unknown>[] = [];
  if (recordTelemetry) {
    writes.push(
      auth.adminClient.from("telemetry_history").insert({
        basin_id: basinId,
        water_level: b.water_level,
        gate_pct: b.gate_pct,
        inflow_rate: b.inflow_rate,
        outflow_rate: b.outflow_rate,
        pump_flow_rate: b.pump_flow_rate,
        active_pumps: activePumpCount(b.pumps),
        state: b.state,
      })
    );
  }
  if (events.length > 0) {
    writes.push(
      auth.adminClient.from("audit_logs").insert(
        events.map((ev) => ({
          basin_id: basinId,
          log_type: ev.log_type,
          message: ev.message,
          actor_id: auth.user?.id ?? null,
          actor_email: auth.user?.email ?? "backend",
          source: ev.source,
        }))
      )
    );
  }
  await Promise.all(writes);

  return jsonResponse({
    ok: true,
    basin: updatedBasin,
    events,
    autoDispatch,
    processedAt: new Date().toISOString(),
  });
});
