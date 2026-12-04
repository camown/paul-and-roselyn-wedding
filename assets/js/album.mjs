import { getSupabaseClient, supabaseBrowserConfig } from "./supabase.mjs";
import "../css/album.css";

const storageKey = "pr-wedding-guest";
const pendingKey = "pr-wedding-invite-pending";
const openedLink = new URLSearchParams(location.hash.slice(1)).get("invite");
const organizer = new URLSearchParams(location.search).get("album") === "host";
if (openedLink) {
  history.replaceState(history.state, "", location.pathname + location.search);
  try { sessionStorage.setItem(pendingKey, openedLink); } catch { /* Private mode may block storage. */ }
}

function storedGuest() {
  try { return JSON.parse(localStorage.getItem(storageKey)); } catch { return null; }
}

let activeGuest = storedGuest();
let invitationPending = openedLink;
try { invitationPending ||= sessionStorage.getItem(pendingKey); } catch { /* Keep in memory. */ }
let connecting;
const config = supabaseBrowserConfig();

export const albumGuest = () => activeGuest;

async function albumRequest(action, { session, accessToken, photo, body, query } = {}) {
  if (!config) throw new Error("The shared album is unavailable on this preview.");
  const url = new URL("/functions/v1/wedding-album", config.url);
  url.searchParams.set("action", action);
  Object.entries(query || {}).forEach(([name, value]) => { if (value) url.searchParams.set(name, value); });
  const headers = { apikey: config.key };
  if (session) headers["x-wedding-session"] = session;
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  if (photo) {
    headers["x-wedding-photo-id"] = photo.id;
    headers["Content-Type"] = "image/jpeg";
  } else if (body) headers["Content-Type"] = "application/json";
  const response = await fetch(url, { method: "POST", headers,
    body: photo ? photo.blob : body && JSON.stringify(body), signal: AbortSignal.timeout(photo ? 35000 : 10000) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error || "Could not reach the wedding album. Please try again.");
    error.status = response.status;
    throw error;
  }
  return result;
}

async function tokenFingerprint(token) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function clearPendingInvite() {
  invitationPending = null;
  try { sessionStorage.removeItem(pendingKey); } catch { /* Storage is optional. */ }
}

export async function connectAlbumGuest() {
  if (!invitationPending) return activeGuest;
  if (connecting) return connecting;
  connecting = (async () => {
    const fingerprint = await tokenFingerprint(invitationPending);
    if (fingerprint !== activeGuest?.fingerprint) {
      const guest = await albumRequest("redeem", { body: { token: invitationPending } });
      if (!guest.sessionToken || !guest.invitationId) throw new Error("The guest link could not be opened.");
      activeGuest = { ...guest, fingerprint };
      try { localStorage.setItem(storageKey, JSON.stringify(activeGuest)); } catch { /* Use this tab's session. */ }
    }
    clearPendingInvite();
    return activeGuest;
  })();
  try { return await connecting; }
  catch (error) {
    if (error.status === 401) clearPendingInvite();
    throw error;
  }
  finally { connecting = null; }
}

export const needsAlbumLink = () => Boolean(invitationPending);

export async function getCloudRoll() {
  const guest = await connectAlbumGuest();
  if (!guest) return null;
  return albumRequest("session", { session: guest.sessionToken });
}

export async function uploadAlbumPhoto(photo) {
  if (!activeGuest || photo.invitationId !== activeGuest.invitationId) return false;
  const result = await albumRequest("upload", { session: activeGuest.sessionToken, photo });
  if (result.saved !== true) throw new Error("The shared album did not confirm the frame.");
  return true;
}

function imageCard(photo, cards) {
  if (!photo.url || new URL(photo.url).origin !== config.url) return null;
  const card = document.createElement("figure");
  const image = document.createElement("img");
  image.src = photo.url;
  image.loading = "lazy";
  image.alt = "Wedding guest photograph";
  card.append(image);
  cards.append(card);
  return card;
}

const markup = `
  <dialog id="shared-album-dialog" class="shared-album" aria-labelledby="shared-album-title">
    <div class="dialog-header">
      <h2 id="shared-album-title">Wedding album</h2>
      <button type="button" class="text-button" data-album-close>Close</button>
    </div>
    <p data-album-status role="status"></p>
    <form data-host-login hidden>
      <label>Organizer email <input type="email" name="email" autocomplete="username" required /></label>
      <label>Password (leave blank to use an email link) <input type="password" name="password" autocomplete="current-password" /></label>
      <button type="submit" class="button button-rust">Sign in</button>
      <button type="submit" name="register" value="yes">Set up organizer account</button>
    </form>
    <div data-host-tools hidden>
      <form data-create-invite>
        <label>Guest or household name <input name="label" maxlength="100" required /></label>
        <button type="submit" class="button button-rust">Create guest link</button>
      </form>
      <label data-link-field hidden>Guest link <input readonly data-invite-url /></label>
      <button type="button" data-copy-invite hidden>Copy guest link</button>
      <details data-guest-links>
        <summary>Manage guest links</summary>
        <ul data-invite-list></ul>
      </details>
      <div class="album-controls">
        <button type="button" data-gallery-toggle>Enable guest gallery</button>
        <button type="button" data-review-toggle>Show approved photos</button>
        <button type="button" data-host-sign-out>Sign out</button>
      </div>
    </div>
    <div class="album-grid" data-album-cards></div>
    <button type="button" data-album-more class="button button-rust" hidden>Load more</button>
  </dialog>`;

export function setupAlbum() {
  if (!config) return;
  document.body.insertAdjacentHTML("beforeend", markup);
  const dialog = document.querySelector("#shared-album-dialog");
  const find = (selector) => dialog.querySelector(selector);
  const status = find("[data-album-status]");
  const cards = find("[data-album-cards]");
  const more = find("[data-album-more]");
  const hostTools = find("[data-host-tools]");
  const login = find("[data-host-login]");
  const client = getSupabaseClient();
  let accessToken;
  let galleryEnabled = false;
  let reviewState = "stored";
  let next;
  let loading = false;

  function clearCards() {
    cards.replaceChildren();
    next = undefined;
    more.hidden = true;
  }

  function showError(error) { status.textContent = error.message || "Please try again."; }

  async function refreshHostAccess() {
    const { data: { session } } = await client.auth.getSession();
    accessToken = session?.access_token;
    if (!accessToken) throw new Error("Sign in as an organizer.");
    return accessToken;
  }

  function paintGalleryButton() {
    find("[data-gallery-toggle]").textContent = galleryEnabled ? "Disable guest gallery" : "Enable guest gallery";
  }

  async function loadGuestLinks() {
    const list = find("[data-invite-list]");
    const { invites } = await albumRequest("host-invites", { accessToken: await refreshHostAccess() });
    list.replaceChildren();
    if (!invites.length) list.textContent = "No active guest links.";
    for (const invite of invites) {
      const row = document.createElement("li");
      const revoke = document.createElement("button");
      row.textContent = invite.display_name + " ";
      revoke.type = "button";
      revoke.textContent = "Revoke link";
      revoke.addEventListener("click", async () => {
        if (!confirm(`Revoke the guest link for ${invite.display_name}?`)) return;
        revoke.disabled = true;
        try {
          await albumRequest("host-revoke", { accessToken: await refreshHostAccess(), body: { id: invite.id } });
          row.remove();
          status.textContent = "Guest link revoked.";
        } catch (error) { showError(error); revoke.disabled = false; }
      });
      row.append(revoke);
      list.append(row);
    }
  }

  async function loadPhotos() {
    if (loading) return;
    loading = true;
    more.disabled = true;
    try {
      const guest = organizer ? null : await connectAlbumGuest();
      if (!organizer && !guest) {
        status.textContent = "Open your personal wedding link to view the guest album.";
        return;
      }
      const result = organizer
        ? await albumRequest("host-review", { accessToken: await refreshHostAccess(), query: { state: reviewState, before: next } })
        : await albumRequest("gallery", { session: guest.sessionToken, query: { before: next } });
      if (result.available === false) {
        status.textContent = "The shared album opens after noon on 20 December, Philippine time, when the couple has approved photos.";
        return;
      }
      status.textContent = result.photos.length || cards.childElementCount ? "" : "There are no photos here yet.";
      for (const photo of result.photos) {
        const card = imageCard(photo, cards);
        if (!organizer || !card) continue;
        const decisions = reviewState === "approved" ? ["rejected"] : ["approved", "rejected"];
        decisions.forEach((state) => {
          const button = document.createElement("button");
          button.type = "button";
          button.textContent = state === "approved" ? "Approve" : "Hide";
          button.addEventListener("click", async () => {
            card.querySelectorAll("button").forEach(control => { control.disabled = true; });
            try {
              await albumRequest("host-moderate", { accessToken: await refreshHostAccess(), body: { id: photo.id, state } });
              card.remove();
            } catch (error) {
              showError(error);
              card.querySelectorAll("button").forEach(control => { control.disabled = false; });
            }
          });
          card.append(button);
        });
      }
      next = result.next;
      more.hidden = !next;
    } catch (error) { showError(error); }
    finally { loading = false; more.disabled = false; }
  }

  async function startHost() {
    try {
      const url = new URL(location.href);
      const callback = url.searchParams.get("code");
      if (callback) {
        url.searchParams.delete("code");
        history.replaceState(history.state, "", url);
        const { error } = await client.auth.exchangeCodeForSession(callback);
        if (error) throw error;
      }
      const { data: { session } } = await client.auth.getSession();
      if (!session) { login.hidden = false; return; }
      const result = await albumRequest("host-status", { accessToken: session.access_token });
      galleryEnabled = result.galleryEnabled;
      paintGalleryButton();
      login.hidden = true;
      hostTools.hidden = false;
      clearCards();
      await loadPhotos();
    } catch (error) { login.hidden = false; hostTools.hidden = true; clearCards(); showError(error); }
  }

  function openAlbum() {
    if (!dialog.open) dialog.showModal();
    if (organizer) void startHost();
    else if (!loading) { clearCards(); void loadPhotos(); }
  }

  const open = document.createElement("button");
  open.type = "button";
  open.className = "text-button shared-album-trigger";
  open.textContent = organizer ? "Manage wedding album" : "Open shared wedding album";
  document.querySelector(".camera-invitation").after(open);
  open.addEventListener("click", openAlbum);
  find("[data-album-close]").addEventListener("click", () => dialog.close());
  more.addEventListener("click", loadPhotos);
  find("[data-guest-links]").addEventListener("toggle", (event) => {
    if (event.currentTarget.open) void loadGuestLinks().catch(showError);
  });

  login.addEventListener("submit", async (event) => {
    event.preventDefault();
    const buttons = [...login.querySelectorAll("button")];
    buttons.forEach(button => { button.disabled = true; });
    const { email, password } = Object.fromEntries(new FormData(login));
    try {
      if (event.submitter?.name === "register") {
        if (password.length < 12) throw new Error("Choose a password with at least 12 characters.");
        const { error } = await client.auth.signUp({ email, password,
          options: { emailRedirectTo: `${location.origin}/?album=host` } });
        if (error) throw error;
        login.reset();
        status.textContent = "Confirm your email, then return here and sign in with your password.";
      } else if (password) {
        const { error } = await client.auth.signInWithPassword({ email, password });
        if (error) throw error;
        login.reset();
        await startHost();
      } else {
        const { error } = await client.auth.signInWithOtp({ email,
          options: { shouldCreateUser: false, emailRedirectTo: `${location.origin}/?album=host` } });
        if (error) throw error;
        status.textContent = "Check your email for the organizer sign-in link.";
      }
    } catch (error) { showError(error); }
    finally { buttons.forEach(button => { button.disabled = false; }); }
  });

  find("[data-create-invite]").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const button = form.querySelector("button");
    button.disabled = true;
    try {
      const result = await albumRequest("host-invite", { accessToken: await refreshHostAccess(), body: Object.fromEntries(new FormData(form)) });
      find("[data-invite-url]").value = result.link;
      find("[data-link-field]").hidden = false;
      find("[data-copy-invite]").hidden = false;
      status.textContent = "Guest link ready. Share it privately with this guest or household.";
      form.reset();
      if (find("[data-guest-links]").open) void loadGuestLinks().catch(showError);
    } catch (error) { showError(error); }
    finally { button.disabled = false; }
  });

  find("[data-copy-invite]").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(find("[data-invite-url]").value);
      status.textContent = "Guest link copied.";
    } catch { find("[data-invite-url]").select(); }
  });
  find("[data-gallery-toggle]").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const result = await albumRequest("host-gallery", { accessToken: await refreshHostAccess(), body: { enabled: !galleryEnabled } });
      galleryEnabled = result.galleryEnabled;
      paintGalleryButton();
      status.textContent = galleryEnabled ? "Approved photos will be available after the reveal." : "Guest gallery disabled.";
    } catch (error) { showError(error); }
    finally { button.disabled = false; }
  });
  find("[data-review-toggle]").addEventListener("click", (event) => {
    if (loading) return;
    reviewState = reviewState === "stored" ? "approved" : "stored";
    event.currentTarget.textContent = reviewState === "stored" ? "Show approved photos" : "Show photos awaiting review";
    clearCards();
    void loadPhotos();
  });
  find("[data-host-sign-out]").addEventListener("click", async () => {
    const { error } = await client.auth.signOut();
    if (error) { showError(error); return; }
    accessToken = null;
    hostTools.hidden = true;
    find("[data-invite-url]").value = "";
    find("[data-link-field]").hidden = true;
    find("[data-copy-invite]").hidden = true;
    find("[data-guest-links]").open = false;
    find("[data-invite-list]").replaceChildren();
    login.hidden = false;
    clearCards();
    status.textContent = "Signed out.";
  });

  if (invitationPending) void connectAlbumGuest().catch(() => { /* Retry when the guest opens the camera or album. */ });
  if (organizer) {
    const gate = document.querySelector("#invitation-gate");
    if (gate.open) gate.addEventListener("close", openAlbum, { once: true });
    else openAlbum();
  }
}
