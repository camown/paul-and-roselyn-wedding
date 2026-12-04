import { createClient } from "npm:@supabase/supabase-js@2.119.2";
import jpeg from "npm:jpeg-js@0.4.4";

const origin = "https://paul-and-roselyn-wedding.vercel.app";
const bucketName = "wedding-photos";
const maxBytes = 2 * 1024 * 1024;
const pageSize = 24;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const tokenPattern = /^[0-9a-f]{64}$/;
const secretKeys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
const admin = createClient(Deno.env.get("SUPABASE_URL")!, secretKeys.default || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const bucket = admin.storage.from(bucketName);
const headers = {
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-wedding-session, x-wedding-photo-id",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "private, no-store",
  "Vary": "Origin",
};

class RequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

function answer(body: unknown, status = 200) {
  return Response.json(body, { status, headers });
}

function dataOrThrow({ data, error }: { data: any; error: unknown }) {
  if (error) throw new Error("Wedding album operation failed");
  return data;
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

function randomToken() {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

async function hash(token: string) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
}

async function boundedBody(req: Request, limit: number) {
  if (!req.body || Number(req.headers.get("Content-Length")) > limit) {
    throw new RequestError("Request is too large or empty.", 413);
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new RequestError("Request is too large.", 413);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of chunks) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

async function jsonBody(req: Request) {
  try {
    return JSON.parse(new TextDecoder().decode(await boundedBody(req, 4096)));
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError("Invalid request.", 400);
  }
}

function unavailable() {
  return new RequestError("This guest link or session is unavailable.", 401);
}

async function guest(req: Request) {
  const token = req.headers.get("x-wedding-session") || "";
  if (!tokenPattern.test(token)) throw unavailable();
  const sessionHash = await hash(token);
  const now = new Date().toISOString();
  const session = dataOrThrow(await admin.from("wedding_guest_sessions")
    .select("invitation_id").eq("session_hash", sessionHash).is("revoked_at", null).gt("expires_at", now).maybeSingle());
  if (!session) throw unavailable();
  const invite = dataOrThrow(await admin.from("wedding_invitations").select("id,event_id,photo_limit")
    .eq("id", session.invitation_id).is("revoked_at", null).gt("expires_at", now).maybeSingle());
  if (!invite) throw unavailable();
  const event = dataOrThrow(await admin.from("wedding_events")
    .select("id,camera_opens_at,camera_closes_at,reveal_at,gallery_enabled,delete_after")
    .eq("id", invite.event_id).gt("delete_after", now).maybeSingle());
  if (!event) throw unavailable();
  return { invite, event, sessionHash };
}

async function host(req: Request) {
  const jwt = req.headers.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!jwt || jwt.length > 8192) throw new RequestError("Sign in as an organizer.", 401);
  const { data, error } = await admin.auth.getUser(jwt);
  if (error || !data.user?.email_confirmed_at || !data.user.email) {
    throw new RequestError("Sign in as an organizer.", 401);
  }
  const access = dataOrThrow(await admin.from("wedding_host_emails").select("event_id")
    .eq("email", data.user.email.toLowerCase()).maybeSingle());
  if (!access) throw new RequestError("This account does not have organizer access.", 403);
  return dataOrThrow(await admin.from("wedding_events").select("id,reveal_at,delete_after,gallery_enabled")
    .eq("id", access.event_id).gt("delete_after", new Date().toISOString()).single());
}

async function redeem(req: Request) {
  const body = await jsonBody(req);
  if (!tokenPattern.test(body?.token || "")) throw unavailable();
  const sessionToken = randomToken();
  const { data, error } = await admin.rpc("wedding_redeem_invitation", {
    p_token_hash: await hash(body.token), p_session_hash: await hash(sessionToken),
  });
  if (error?.code === "P0001") throw unavailable();
  const session = dataOrThrow({ data, error });
  return answer({ sessionToken, invitationId: session.invitation_id });
}

function normalizeJpeg(bytes: Uint8Array) {
  if (bytes[0] !== 255 || bytes[1] !== 216) throw new RequestError("Only camera JPEGs can be saved.", 415);
  try {
    const frame = jpeg.decode(bytes, { useTArray: true, tolerantDecoding: false, maxResolutionInMP: 3, maxMemoryUsageInMB: 48 });
    const output = jpeg.encode(frame, 82).data;
    if (output.length > maxBytes) throw new Error("Frame too large");
    return { output, width: frame.width, height: frame.height };
  } catch {
    throw new RequestError("This frame is not a supported camera JPEG.", 422);
  }
}

async function upload(req: Request) {
  const { invite, sessionHash } = await guest(req);
  const clientId = req.headers.get("x-wedding-photo-id") || "";
  if (!uuid.test(clientId)) throw new RequestError("Frame ID is invalid.", 400);
  let frame = dataOrThrow(await admin.from("wedding_photos")
    .select("id,state,object_path,upload_expires_at").eq("invitation_id", invite.id).eq("client_id", clientId).maybeSingle());
  if (frame && ["stored", "approved", "rejected"].includes(frame.state)) return answer({ saved: true });
  const bytes = await boundedBody(req, maxBytes);
  const image = normalizeJpeg(bytes);
  if (!frame) {
    const { data, error } = await admin.rpc("wedding_reserve_photo", { p_session_hash: sessionHash, p_client_id: clientId });
    if (error?.code === "P0001") throw new RequestError("The shared roll is full or the camera has closed.", 409);
    frame = dataOrThrow({ data, error });
  }
  if (["stored", "approved", "rejected"].includes(frame.state)) return answer({ saved: true });
  if (frame.state !== "reserved" || Date.parse(frame.upload_expires_at) <= Date.now()) {
    throw new RequestError("This upload reservation has expired. The device copy is still available.", 409);
  }
  const { error: uploadError } = await bucket.upload(frame.object_path, image.output, {
    contentType: "image/jpeg", upsert: false, cacheControl: "private, no-store",
  });
  if (uploadError) {
    const existing = await bucket.info(frame.object_path);
    if (existing.error || !existing.data) throw new Error("Storage upload did not complete");
  }
  const saved = dataOrThrow(await admin.from("wedding_photos").update({
    state: "stored", uploaded_at: new Date().toISOString(),
    ...(!uploadError && { bytes: image.output.length, width: image.width, height: image.height }),
  }).eq("id", frame.id).eq("state", "reserved").gt("upload_expires_at", new Date().toISOString()).select("id").maybeSingle());
  if (!saved) {
    const latest = dataOrThrow(await admin.from("wedding_photos").select("state").eq("id", frame.id).single());
    if (!["stored", "approved", "rejected"].includes(latest.state)) throw new RequestError("This frame could not be confirmed.", 409);
  }
  return answer({ saved: true });
}

async function photoPage(eventId: string, state: string, before: string | null) {
  if (before && !uuid.test(before)) throw new RequestError("Invalid page cursor.", 400);
  let query = admin.from("wedding_photos")
    .select("id,object_path,wedding_invitations!inner(event_id)")
    .eq("wedding_invitations.event_id", eventId).eq("state", state).order("id", { ascending: false }).limit(pageSize + 1);
  if (before) query = query.lt("id", before);
  const rows = dataOrThrow(await query);
  const visible = rows.slice(0, pageSize);
  if (!visible.length) return { photos: [], next: null };
  const signed = dataOrThrow(await bucket.createSignedUrls(visible.map((row: any) => row.object_path), 300));
  return {
    photos: visible.map((row: any, index: number) => ({ id: row.id, url: signed[index]?.signedUrl || null })),
    next: rows.length > pageSize ? visible.at(-1).id : null,
  };
}

Deno.serve(async (req: Request) => {
  if (req.headers.get("Origin") && req.headers.get("Origin") !== origin) return answer({ error: "Origin denied." }, 403);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return answer({ error: "Use POST." }, 405);
  const url = new URL(req.url);
  const action = url.searchParams.get("action");
  try {
    if (action === "redeem") return await redeem(req);
    if (action === "upload") return await upload(req);
    if (action === "session") {
      const { invite } = await guest(req);
      const { count, error } = await admin.from("wedding_photos").select("id", { count: "exact", head: true })
        .eq("invitation_id", invite.id).or(`state.in.(stored,approved,rejected,deleted),and(state.eq.reserved,upload_expires_at.gt.${new Date().toISOString()})`);
      if (error) throw new Error("Could not count roll");
      return answer({ invitationId: invite.id, remaining: Math.max(0, invite.photo_limit - (count || 0)) });
    }
    if (action === "gallery") {
      const { event } = await guest(req);
      if (!event.gallery_enabled || Date.now() < Date.parse(event.reveal_at)) return answer({ available: false });
      return answer({ available: true, ...await photoPage(event.id, "approved", url.searchParams.get("before")) });
    }
    if (!action?.startsWith("host-")) return answer({ error: "Unknown album action." }, 404);
    const event = await host(req);
    if (action === "host-status") return answer({ galleryEnabled: event.gallery_enabled });
    if (action === "host-invite") {
      const body = await jsonBody(req);
      const label = typeof body?.label === "string" ? body.label.trim() : "";
      if (!label || label.length > 100) throw new RequestError("Enter a guest or household name.", 400);
      const token = randomToken();
      const invite = dataOrThrow(await admin.from("wedding_invitations").insert({
        event_id: event.id, display_name: label, token_hash: await hash(token), expires_at: event.delete_after,
      }).select("id").single());
      return answer({ id: invite.id, link: `${origin}/#invite=${token}` });
    }
    if (action === "host-invites") {
      const invites = dataOrThrow(await admin.from("wedding_invitations")
        .select("id,display_name").eq("event_id", event.id).is("revoked_at", null)
        .gt("expires_at", new Date().toISOString()).order("created_at", { ascending: false }).limit(100));
      return answer({ invites });
    }
    if (action === "host-revoke") {
      const body = await jsonBody(req);
      if (!uuid.test(body?.id || "")) throw new RequestError("Invalid guest link.", 400);
      const revoked = dataOrThrow(await admin.from("wedding_invitations").update({ revoked_at: new Date().toISOString() })
        .eq("id", body.id).eq("event_id", event.id).is("revoked_at", null).select("id").maybeSingle());
      if (!revoked) throw new RequestError("This link has already been revoked or expired.", 404);
      return answer({ saved: true });
    }
    if (action === "host-review") {
      const state = url.searchParams.get("state") === "approved" ? "approved" : "stored";
      return answer(await photoPage(event.id, state, url.searchParams.get("before")));
    }
    if (action === "host-moderate") {
      const body = await jsonBody(req);
      if (!uuid.test(body?.id || "") || !["approved", "rejected"].includes(body?.state)) throw new RequestError("Invalid review action.", 400);
      const frame = dataOrThrow(await admin.from("wedding_photos").select("id,wedding_invitations!inner(event_id)")
        .eq("id", body.id).eq("wedding_invitations.event_id", event.id).in("state", ["stored", "approved"]).maybeSingle());
      if (!frame) throw new RequestError("This photo is no longer awaiting review.", 404);
      dataOrThrow(await admin.from("wedding_photos").update({ state: body.state })
        .eq("id", frame.id).in("state", ["stored", "approved"]).select("id").single());
      return answer({ saved: true });
    }
    if (action === "host-gallery") {
      const body = await jsonBody(req);
      if (typeof body?.enabled !== "boolean") throw new RequestError("Choose whether to enable the gallery.", 400);
      dataOrThrow(await admin.from("wedding_events").update({ gallery_enabled: body.enabled }).eq("id", event.id));
      return answer({ galleryEnabled: body.enabled });
    }
    return answer({ error: "Unknown album action." }, 404);
  } catch (error) {
    if (error instanceof RequestError) return answer({ error: error.message }, error.status);
    console.error("Wedding album request failed", action);
    return answer({ error: "The album is temporarily unavailable. Please try again." }, 503);
  }
});
