(() => {
  "use strict";

  const hg = window.HydroGuard;
  const baseCfg = window.HYDROGUARD_CONFIG || {};
  const BASIN_ID = baseCfg.BASIN_ID || "SECTOR-04";
  const BACKEND_TICK_MS = Number(baseCfg.BACKEND_TICK_MS || 2000);
  const STORM_TICK_MS = Number(baseCfg.STORM_TICK_MS || 1200);

  const LS_URL = "hg_sb_url";
  const LS_KEY = "hg_sb_key";

  const $ = (id) => document.getElementById(id);
  const lsGet = (k) => {
    try { return localStorage.getItem(k); } catch (_) { return null; }
  };
  const lsSet = (k, v) => {
    try {
      if (v) localStorage.setItem(k, v);
      else localStorage.removeItem(k);
    } catch (_) {}
  };

  function getCredentials() {
    const url = (lsGet(LS_URL) || baseCfg.SUPABASE_URL || "").trim().replace(/\/+$/, "");
    const key = (lsGet(LS_KEY) || baseCfg.SUPABASE_ANON_KEY || "").trim();
    const valid =
      /^https?:\/\/.+/.test(url) &&
      !url.includes("YOUR_PROJECT_REF") &&
      key.length > 20 &&
      !key.includes("YOUR_SUPABASE_ANON_KEY");
    return { url, key, valid };
  }

  let client = null;
  let session = null;
  let realtimeChannel = null;
  let tickTimer = null;
  let tickInFlight = false;
  let actionQueue = Promise.resolve();
  let dispatches = [];
  let lastLatencyMs = null;
  let backendError = null;
  let authMode = "signin"; // "signin" | "signup"

  function escapeHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function fmtStamp(iso) {
    if (!iso) return "--:--";
    const d = new Date(iso);
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function updateBackendUI() {
    const { url, valid } = getCredentials();
    const chip = $("backendChip");
    const chipTxt = $("backendChipTxt");
    const statusBox = $("authStatusBox");
    const authForm = $("authFormWrap");
    const signedInWrap = $("authSignedInWrap");
    const userEmailEl = $("authUserEmail");
    const subStatus = $("beStatusText");

    if (!valid || typeof window.supabase === "undefined") {
      if (chip) {
        chip.className = "be-chip local";
        chipTxt.textContent = "LOCAL SIM";
      }
      if (statusBox) {
        statusBox.textContent = "Supabase credentials not set — running local simulation fallback. Add your URL & Anon Key below to link your backend.";
        statusBox.className = "be-banner warn";
      }
      if (authForm) authForm.style.display = "none";
      if (signedInWrap) signedInWrap.style.display = "none";
      if (subStatus) subStatus.textContent = "Local simulation (Supabase not configured)";
      return;
    }

    if (session?.user) {
      if (chip) {
        chip.className = backendError ? "be-chip err" : "be-chip live";
        const ping = lastLatencyMs != null ? ` · ${lastLatencyMs}ms` : "";
        chipTxt.textContent = backendError ? "BACKEND ERR" : `SUPABASE${ping}`;
      }
      if (statusBox) {
        statusBox.textContent = backendError
          ? `Connected to ${url}, but Edge Function reported: ${backendError}`
          : `Connected to Supabase (${url}) · Backend processing & dispatcher active.`;
        statusBox.className = backendError ? "be-banner err" : "be-banner ok";
      }
      if (authForm) authForm.style.display = "none";
      if (signedInWrap) signedInWrap.style.display = "block";
      if (userEmailEl) userEmailEl.textContent = session.user.email || session.user.id;
      if (subStatus) {
        subStatus.textContent = backendError
          ? `Edge Function error: ${backendError}`
          : `Cloud synced (${session.user.email || "operator"})${lastLatencyMs != null ? ` · ${lastLatencyMs}ms` : ""}`;
      }
    } else {
      if (chip) {
        chip.className = "be-chip warn";
        chipTxt.textContent = "SIGN IN";
      }
      if (statusBox) {
        statusBox.textContent = `Supabase linked (${url}). Sign in or create an operator account to run SCADA processing & alert dispatch on the backend.`;
        statusBox.className = "be-banner info";
      }
      if (authForm) authForm.style.display = "block";
      if (signedInWrap) signedInWrap.style.display = "none";
      if (subStatus) subStatus.textContent = "Sign in required for Supabase cloud mode (running local fallback)";
    }
  }

  function renderDispatches() {
    const host = $("dispatchList");
    const countEl = $("dispatchCount");
    if (!host) return;
    if (countEl) countEl.textContent = `${dispatches.length} recent`;

    if (!dispatches.length) {
      host.innerHTML = `<div class="empty">No backend dispatches recorded yet</div>`;
      return;
    }

    host.innerHTML = dispatches
      .slice(0, 30)
      .map((d) => {
        const stCls = d.status === "sent" ? "o" : d.status === "failed" ? "c" : "w";
        const badge = String(d.status || "queued").toUpperCase();
        const ch = String(d.channel || "sms").toUpperCase();
        const aud = String(d.audience || "team").toUpperCase();
        const trig = d.triggered_by === "auto_plc" ? "AUTO" : "MANUAL";
        return `<div class="drow ${stCls}">
          <div class="dtop">
            <span class="dbadge ${stCls}">${badge}</span>
            <b>${escapeHtml(ch)} → ${escapeHtml(aud)} (${escapeHtml(d.recipient)})</b>
            <time>${fmtStamp(d.created_at)}</time>
          </div>
          <div class="dmeta">${escapeHtml(trig)} · ${escapeHtml(d.provider || "backend")}${d.provider_ref ? ` · ref:${escapeHtml(d.provider_ref)}` : ""}${d.error_message ? ` · err:${escapeHtml(d.error_message)}` : ""}</div>
        </div>`;
      })
      .join("");
  }

  async function callFunction(fnName, body) {
    if (!client || !session?.access_token) {
      throw new Error("Operator session required");
    }
    const { url, key } = getCredentials();
    const t0 = performance.now();
    const resp = await fetch(`${url}/functions/v1/${fnName}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${session.access_token}`,
        apikey: key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    lastLatencyMs = Math.round(performance.now() - t0);
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data?.error || `${fnName} HTTP ${resp.status}`);
    }
    backendError = null;
    updateBackendUI();
    return data;
  }

  async function hydrateFromBackend() {
    try {
      const data = await callFunction("process-scada", { basinId: BASIN_ID, action: "get_state" });
      if (data.telemetry) hg.setTelemetryHistory(data.telemetry);
      if (data.logs) hg.setLogs(data.logs);
      if (data.contacts) hg.setContacts(data.contacts);
      if (Array.isArray(data.dispatches)) {
        dispatches = data.dispatches;
        renderDispatches();
      }
      if (data.basin) {
        hg.applyRemoteBasin(data.basin, { pushHistory: false });
        scheduleNextTick(Boolean(data.basin.storm_active));
      }
      hg.toast("Connected to Supabase SCADA backend");
    } catch (err) {
      backendError = err.message || String(err);
      updateBackendUI();
      hg.log(`Backend sync warning: ${backendError}`, "w", { source: "backend" });
    }
  }

  function scheduleNextTick(stormActive) {
    clearTimeout(tickTimer);
    if (!hg.isBackendMode() || !session?.user) return;
    const delay = stormActive ? STORM_TICK_MS : BACKEND_TICK_MS;
    const steps = stormActive ? 2 : 4;
    tickTimer = setTimeout(async () => {
      if (!hg.isBackendMode() || !session?.user) return;
      if (!tickInFlight) {
        tickInFlight = true;
        try {
          const data = await callFunction("process-scada", {
            basinId: BASIN_ID,
            action: "tick",
            payload: { steps },
          });
          if (data.basin) {
            hg.applyRemoteBasin(data.basin, { pushHistory: true });
            if (Array.isArray(data.events)) {
              data.events.forEach((ev, idx) =>
                hg.prependLogRow({
                  id: `tick_${Date.now()}_${idx}`,
                  message: ev.message,
                  log_type: ev.log_type,
                  source: ev.source || "backend",
                  created_at: data.processedAt,
                })
              );
            }
            if (data.autoDispatch?.ok) {
              hg.toast(`Backend auto-dispatch: ${data.autoDispatch.summary || "sent"}`);
              refreshDispatches();
            }
            scheduleNextTick(Boolean(data.basin.storm_active));
            return;
          }
        } catch (err) {
          backendError = err.message || String(err);
          updateBackendUI();
        } finally {
          tickInFlight = false;
        }
      }
      scheduleNextTick(stormActive);
    }, delay);
  }

  async function refreshDispatches() {
    if (!client || !session?.user) return;
    const { data, error } = await client
      .from("alert_dispatches")
      .select("*")
      .eq("basin_id", BASIN_ID)
      .order("created_at", { ascending: false })
      .limit(50);
    if (!error && Array.isArray(data)) {
      dispatches = data;
      renderDispatches();
    }
  }

  function subscribeRealtime() {
    unsubscribeRealtime();
    if (!client || !session?.user) return;

    realtimeChannel = client
      .channel(`scada-${BASIN_ID}`)
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "basins", filter: `id=eq.${BASIN_ID}` },
        (payload) => {
          if (payload?.new) {
            hg.applyRemoteBasin(payload.new, { pushHistory: false });
          }
        }
      )
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "audit_logs", filter: `basin_id=eq.${BASIN_ID}` },
        (payload) => {
          if (payload?.new) hg.prependLogRow(payload.new);
        }
      )
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "alert_dispatches", filter: `basin_id=eq.${BASIN_ID}` },
        (payload) => {
          if (payload?.new) {
            dispatches = [payload.new, ...dispatches.filter((d) => d.id !== payload.new.id)].slice(0, 50);
            renderDispatches();
          }
        }
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "alert_contacts", filter: `basin_id=eq.${BASIN_ID}` },
        (payload) => {
          if (payload?.new) hg.setContacts(payload.new);
        }
      )
      .subscribe();
  }

  function unsubscribeRealtime() {
    if (realtimeChannel && client) {
      client.removeChannel(realtimeChannel);
      realtimeChannel = null;
    }
  }

  function enableBackendSession(nextSession) {
    session = nextSession;
    if (session?.user) {
      hg.setBackendMode(true);
      updateBackendUI();
      subscribeRealtime();
      hydrateFromBackend();
    } else {
      hg.setBackendMode(false);
      clearTimeout(tickTimer);
      unsubscribeRealtime();
      updateBackendUI();
    }
  }

  // Wire frontend actions -> backend Edge Functions
  hg.onAction = (action, payload) => {
    actionQueue = actionQueue
      .then(async () => {
        const data = await callFunction("process-scada", { basinId: BASIN_ID, action, payload });
        if (data.basin) {
          hg.applyRemoteBasin(data.basin, { pushHistory: true });
          scheduleNextTick(Boolean(data.basin.storm_active));
        }
        if (Array.isArray(data.events) && data.events.length) {
          // Realtime also delivers inserted audit_logs; fallback prepend keeps UI instant
          data.events.forEach((ev, idx) =>
            hg.prependLogRow({
              id: `act_${Date.now()}_${idx}`,
              message: ev.message,
              log_type: ev.log_type,
              source: ev.source || "backend",
              created_at: data.processedAt,
            })
          );
        }
        if (data.autoDispatch?.ok) {
          hg.toast(`Auto-dispatch: ${data.autoDispatch.summary || "sent"}`);
          refreshDispatches();
        }
      })
      .catch((err) => {
        backendError = err.message || String(err);
        updateBackendUI();
        hg.toast(`Backend error: ${backendError}`);
      });
    return actionQueue;
  };

  hg.onDispatch = async (req) => {
    try {
      // Ensure latest contacts are saved first
      if (hg.onContactsChange) {
        await hg.onContactsChange(hg.getContactsPayload());
      }
      const data = await callFunction("dispatch-alert", {
        basinId: BASIN_ID,
        audience: req.audience,
        channel: req.channel,
        recipients: req.recipients,
        label: req.label,
        triggeredBy: "manual",
        customMessage: req.customMessage,
      });
      if (Array.isArray(data.dispatches)) {
        const incomingIds = new Set(data.dispatches.map((d) => d.id));
        dispatches = [...data.dispatches, ...dispatches.filter((d) => !incomingIds.has(d.id))].slice(0, 50);
        renderDispatches();
      }
      hg.toast(`Backend dispatched (${data.mode}): ${data.counts?.total || 1} recipient(s)`);
    } catch (err) {
      backendError = err.message || String(err);
      updateBackendUI();
      hg.toast(`Dispatch error: ${backendError}`);
    }
  };

  hg.onContactsChange = async (contacts) => {
    if (!client || !session?.user) return;
    await client.from("alert_contacts").upsert({
      id: BASIN_ID,
      basin_id: BASIN_ID,
      ...contacts,
      updated_by: session.user.id,
    });
  };

  /* ============ Auth & Settings Modal Wiring ============ */
  function openAuthModal(show = true) {
    const m = $("authModal");
    if (!m) return;
    if (show) {
      const { url, key } = getCredentials();
      if ($("cfgUrl")) $("cfgUrl").value = url.includes("YOUR_PROJECT_REF") ? "" : url;
      if ($("cfgKey")) $("cfgKey").value = key.includes("YOUR_SUPABASE_ANON_KEY") ? "" : key;
      updateBackendUI();
    }
    m.classList.toggle("show", show);
  }

  function setAuthMode(mode) {
    authMode = mode;
    document.querySelectorAll("#authTabs button").forEach((b) => b.classList.toggle("on", b.dataset.mode === mode));
    if ($("btnAuthSubmit")) $("btnAuthSubmit").textContent = mode === "signup" ? "Create operator account" : "Sign in to SCADA";
  }

  async function initClient() {
    const { url, key, valid } = getCredentials();
    unsubscribeRealtime();
    clearTimeout(tickTimer);
    client = null;
    session = null;
    hg.setBackendMode(false);

    if (!valid || typeof window.supabase === "undefined") {
      updateBackendUI();
      return;
    }

    client = window.supabase.createClient(url, key, {
      auth: { persistSession: true, autoRefreshToken: true },
    });

    client.auth.onAuthStateChange((_event, nextSession) => {
      enableBackendSession(nextSession);
    });

    const { data } = await client.auth.getSession();
    enableBackendSession(data?.session ?? null);
  }

  function bindModalEvents() {
    const chip = $("backendChip");
    if (chip) chip.onclick = () => openAuthModal(true);
    if ($("btnOpenAuth")) $("btnOpenAuth").onclick = () => openAuthModal(true);
    if ($("authClose")) $("authClose").onclick = () => openAuthModal(false);
    if ($("btnRefreshDispatches")) $("btnRefreshDispatches").onclick = refreshDispatches;

    const tabs = $("authTabs");
    if (tabs) {
      tabs.addEventListener("click", (e) => {
        const b = e.target.closest("button");
        if (b?.dataset.mode) setAuthMode(b.dataset.mode);
      });
    }

    if ($("btnAuthSubmit")) {
      $("btnAuthSubmit").onclick = async () => {
        if (!client) {
          hg.toast("Save valid Supabase URL & Anon Key first");
          return;
        }
        const email = ($("authEmail")?.value || "").trim();
        const password = $("authPass")?.value || "";
        if (!email || password.length < 6) {
          hg.toast("Enter a valid email and password (6+ chars)");
          return;
        }
        $("btnAuthSubmit").disabled = true;
        try {
          const res =
            authMode === "signup"
              ? await client.auth.signUp({ email, password })
              : await client.auth.signInWithPassword({ email, password });
          if (res.error) throw res.error;
          if (authMode === "signup" && !res.data?.session) {
            hg.toast("Account created — check email confirmation or sign in");
          } else {
            hg.toast(authMode === "signup" ? "Operator account created & signed in" : "Signed in to HydroGuard SCADA");
            openAuthModal(false);
          }
        } catch (err) {
          hg.toast(err.message || "Authentication failed");
        } finally {
          $("btnAuthSubmit").disabled = false;
        }
      };
    }

    if ($("btnSignOut")) {
      $("btnSignOut").onclick = async () => {
        if (client) await client.auth.signOut();
        dispatches = [];
        renderDispatches();
        hg.toast("Signed out — switched to local simulation");
        openAuthModal(false);
      };
    }

    if ($("btnSaveCfg")) {
      $("btnSaveCfg").onclick = async () => {
        const url = ($("cfgUrl")?.value || "").trim();
        const key = ($("cfgKey")?.value || "").trim();
        lsSet(LS_URL, url);
        lsSet(LS_KEY, key);
        backendError = null;
        await initClient();
        hg.toast(url && key ? "Supabase config saved" : "Cleared custom config");
      };
    }

    if ($("btnClearCfg")) {
      $("btnClearCfg").onclick = async () => {
        lsSet(LS_URL, "");
        lsSet(LS_KEY, "");
        backendError = null;
        await initClient();
        openAuthModal(true);
        hg.toast("Reverted to js/config.js defaults");
      };
    }
  }

  bindModalEvents();
  renderDispatches();
  initClient();
})();
