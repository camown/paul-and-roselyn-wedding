import { createClient } from "@supabase/supabase-js";
import { readSupabaseConfig } from "../../shared/supabase-config.mjs";

let client;
export function supabaseBrowserConfig() {
  const configured = readSupabaseConfig(import.meta.env);
  if (configured) return configured;
  if (location.origin === "https://paul-and-roselyn-wedding.vercel.app") {
    // Supabase publishable key for the public Vercel site. Album operations still require a guest or organizer session.
    return { url: "https://vmstqqfmwkisyzwrlftw.supabase.co", key: "sb_publishable_HIM1yG1y3AZvoo8Xi1NSTQ_0qIoNj7u" };
  }
  return null;
}

export function getSupabaseClient() {
  if (client) return client;
  const config = supabaseBrowserConfig();
  if (!config) return null;
  client = createClient(config.url, config.key, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      // Invitation fragments are not OAuth callbacks. Add an explicit host callback later.
      detectSessionInUrl: false,
      flowType: "pkce",
      storageKey: "pr-wedding-host-auth",
    },
  });
  return client;
}
