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
  SUPABASE_URL: "https://YOUR_PROJECT_REF.supabase.co",
  SUPABASE_ANON_KEY: "YOUR_SUPABASE_ANON_KEY",
  BASIN_ID: "SECTOR-04",
  BACKEND_TICK_MS: 2000,
  STORM_TICK_MS: 1200,
};
