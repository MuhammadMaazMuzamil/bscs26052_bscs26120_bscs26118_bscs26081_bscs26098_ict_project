/**
 * HydroGuard SCADA — Supabase Frontend Configuration
 *
 * Replace SUPABASE_URL and SUPABASE_ANON_KEY with your project values from:
 *   Supabase Dashboard -> Project Settings -> API
 *
 * Operators can also enter/override these at runtime from the in-app
 * "Backend & Auth" modal (stored in localStorage) without rebuilding the APK.
 */
window.HYDROGUARD_CONFIG = {
  SUPABASE_URL: "https://mcueromwqdhoxoioizep.supabase.co/rest/v1/",
  SUPABASE_ANON_KEY: "sb_publishable_nMkroAOtwmxZD4uMX4uUAw_QRIy9A_Q",
  BASIN_ID: "SECTOR-04",
  BACKEND_TICK_MS: 2000,
  STORM_TICK_MS: 1200,
};
