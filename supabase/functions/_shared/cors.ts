import { createClient, SupabaseClient, User } from "https://esm.sh/@supabase/supabase-js@2.45.0";

export const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-internal-caller",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

export interface AuthContext {
  user: User | null;
  isInternal: boolean;
  adminClient: SupabaseClient;
  supabaseUrl: string;
  serviceRoleKey: string;
}

/**
 * Verifies either an authenticated operator JWT or an internal service-role call
 * from another Edge Function (e.g. process-scada -> dispatch-alert).
 */
export async function requireAuth(req: Request): Promise<AuthContext | Response> {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: "Supabase server environment is not configured" }, 500);
  }

  const authHeader = req.headers.get("Authorization") ?? "";
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!token) {
    return jsonResponse({ error: "Missing Authorization bearer token" }, 401);
  }

  const adminClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  if (token === serviceRoleKey) {
    return {
      user: null,
      isInternal: true,
      adminClient,
      supabaseUrl,
      serviceRoleKey,
    };
  }

  const userClient = createClient(supabaseUrl, anonKey || serviceRoleKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data, error } = await userClient.auth.getUser(token);
  if (error || !data?.user) {
    return jsonResponse({ error: "Invalid or expired operator session" }, 401);
  }

  return {
    user: data.user,
    isInternal: false,
    adminClient,
    supabaseUrl,
    serviceRoleKey,
  };
}
