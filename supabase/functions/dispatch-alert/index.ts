import { corsHeaders, jsonResponse, requireAuth } from "../_shared/cors.ts";
import { BasinRow, formatAlertMessage, normalizePhone, splitPhoneList } from "../_shared/scada.ts";

interface DispatchRequest {
  basinId?: string;
  audience: "team" | "auth" | "pub";
  channel: "sms" | "whatsapp" | "webhook" | "share";
  recipients?: string[];
  label?: string;
  triggeredBy?: "manual" | "auto_plc" | "flood_takeover";
  customMessage?: string;
}

interface DeliveryOutcome {
  recipient: string;
  status: "sent" | "simulated" | "failed";
  provider: string;
  provider_ref: string | null;
  error_message: string | null;
}

async function deliverToRecipient(
  recipient: string,
  message: string,
  channel: DispatchRequest["channel"],
  meta: { basinId: string; audience: string; triggeredBy: string }
): Promise<DeliveryOutcome> {
  const twilioSid = Deno.env.get("TWILIO_ACCOUNT_SID");
  const twilioToken = Deno.env.get("TWILIO_AUTH_TOKEN");
  const twilioSmsFrom = Deno.env.get("TWILIO_FROM_NUMBER");
  const twilioWaFrom = Deno.env.get("TWILIO_WHATSAPP_FROM");
  const webhookUrl = Deno.env.get("DISPATCH_WEBHOOK_URL");

  // 1. Real Twilio SMS / WhatsApp dispatch if configured in Supabase Secrets
  if ((channel === "sms" || channel === "whatsapp") && twilioSid && twilioToken) {
    const fromNumber = channel === "whatsapp" ? (twilioWaFrom || (twilioSmsFrom ? `whatsapp:${twilioSmsFrom}` : "")) : twilioSmsFrom;
    const toNumber = channel === "whatsapp" && !recipient.startsWith("whatsapp:") ? `whatsapp:${recipient}` : recipient;

    if (fromNumber) {
      try {
        const form = new URLSearchParams({ To: toNumber, From: fromNumber, Body: message });
        const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${twilioSid}/Messages.json`, {
          method: "POST",
          headers: {
            Authorization: `Basic ${btoa(`${twilioSid}:${twilioToken}`)}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
        });
        const payload = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          return {
            recipient,
            status: "failed",
            provider: "twilio",
            provider_ref: null,
            error_message: payload?.message || `Twilio HTTP ${resp.status}`,
          };
        }
        return {
          recipient,
          status: "sent",
          provider: "twilio",
          provider_ref: payload?.sid ?? null,
          error_message: null,
        };
      } catch (err) {
        return {
          recipient,
          status: "failed",
          provider: "twilio",
          provider_ref: null,
          error_message: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }

  // 2. Generic Webhook dispatcher if DISPATCH_WEBHOOK_URL is configured
  if (webhookUrl) {
    try {
      const resp = await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          basinId: meta.basinId,
          audience: meta.audience,
          channel,
          recipient,
          message,
          triggeredBy: meta.triggeredBy,
          timestamp: new Date().toISOString(),
        }),
      });
      if (!resp.ok) {
        return {
          recipient,
          status: "failed",
          provider: "webhook",
          provider_ref: null,
          error_message: `Webhook HTTP ${resp.status}`,
        };
      }
      return {
        recipient,
        status: "sent",
        provider: "webhook",
        provider_ref: `wh_${Date.now()}`,
        error_message: null,
      };
    } catch (err) {
      return {
        recipient,
        status: "failed",
        provider: "webhook",
        provider_ref: null,
        error_message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // 3. Built-in backend simulator fallback (records authoritative backend dispatch in Postgres)
  return {
    recipient,
    status: "simulated",
    provider: "backend-simulator",
    provider_ref: `sim_${crypto.randomUUID().slice(0, 8)}`,
    error_message: null,
  };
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

  let body: DispatchRequest;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON payload" }, 400);
  }

  const basinId = body.basinId || "SECTOR-04";
  const audience = body.audience;
  const channel = body.channel;
  const triggeredBy = body.triggeredBy || (auth.isInternal ? "auto_plc" : "manual");

  if (!["team", "auth", "pub"].includes(audience)) {
    return jsonResponse({ error: "Invalid audience" }, 400);
  }
  if (!["sms", "whatsapp", "webhook", "share"].includes(channel)) {
    return jsonResponse({ error: "Invalid channel" }, 400);
  }

  const [{ data: basin, error: basinErr }, { data: contacts }] = await Promise.all([
    auth.adminClient.from("basins").select("*").eq("id", basinId).single(),
    auth.adminClient.from("alert_contacts").select("*").eq("basin_id", basinId).maybeSingle(),
  ]);

  if (basinErr || !basin) {
    return jsonResponse({ error: `Basin ${basinId} not found` }, 404);
  }

  // Resolve target recipients on the backend
  let recipients: string[] = [];
  if (Array.isArray(body.recipients) && body.recipients.length > 0) {
    recipients = [...new Set(body.recipients.map((r) => normalizePhone(String(r))).filter((x) => x.length >= 7))];
  } else if (audience === "team" && contacts?.team_phone) {
    const p = normalizePhone(contacts.team_phone);
    if (p.length >= 7) recipients = [p];
  } else if (audience === "auth" && contacts?.auth_phone) {
    const p = normalizePhone(contacts.auth_phone);
    if (p.length >= 7) recipients = [p];
  } else if (audience === "pub" && contacts?.citizen_numbers) {
    recipients = splitPhoneList(contacts.citizen_numbers);
  }

  if (channel === "share" && recipients.length === 0) {
    recipients = ["public-advisory"];
  }

  if (recipients.length === 0) {
    return jsonResponse(
      { error: `No valid ${audience} recipient phone numbers configured for ${basinId}` },
      400
    );
  }

  const typedBasin = basin as BasinRow;
  const message = body.customMessage?.trim() || formatAlertMessage(typedBasin, audience, contacts);

  const outcomes = await Promise.all(
    recipients.map((recipient) =>
      deliverToRecipient(recipient, message, channel, { basinId, audience, triggeredBy })
    )
  );

  const dispatchRows = outcomes.map((o) => ({
    basin_id: basinId,
    audience,
    channel,
    recipient: o.recipient,
    message,
    triggered_by: triggeredBy,
    status: o.status,
    provider: o.provider,
    provider_ref: o.provider_ref,
    error_message: o.error_message,
    metadata: {
      water_level: typedBasin.water_level,
      state: typedBasin.state,
      flood_active: typedBasin.flood_active,
      label: body.label || null,
    },
    created_by: auth.user?.id ?? null,
  }));

  const { data: inserted, error: insertErr } = await auth.adminClient
    .from("alert_dispatches")
    .insert(dispatchRows)
    .select("*");

  if (insertErr) {
    return jsonResponse({ error: `Failed to log dispatches: ${insertErr.message}` }, 500);
  }

  const sentCount = outcomes.filter((o) => o.status === "sent").length;
  const simCount = outcomes.filter((o) => o.status === "simulated").length;
  const failCount = outcomes.filter((o) => o.status === "failed").length;

  const summary =
    `${channel.toUpperCase()} dispatch (${audience}, ${triggeredBy}): ` +
    `${sentCount} sent, ${simCount} simulated, ${failCount} failed`;

  await auth.adminClient.from("audit_logs").insert({
    basin_id: basinId,
    log_type: failCount > 0 && sentCount === 0 && simCount === 0 ? "w" : triggeredBy === "auto_plc" ? "c" : "m",
    message: `Backend dispatcher: ${summary}`,
    actor_id: auth.user?.id ?? null,
    actor_email: auth.user?.email ?? "auto-plc",
    source: "dispatcher",
  });

  return jsonResponse({
    ok: true,
    basinId,
    audience,
    channel,
    triggeredBy,
    mode: outcomes[0]?.provider ?? "backend-simulator",
    summary,
    counts: { total: outcomes.length, sent: sentCount, simulated: simCount, failed: failCount },
    dispatches: inserted ?? dispatchRows,
  });
});
