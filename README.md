# Paul & Roselyn · wedding invitation

A locally rebuilt, responsive invitation for **19 December 2026**, 9 AM at Imus Cathedral, with reception 11 AM–2 PM at Nathan’s Catering & Events Services, Imus.

## Run on D:

From `D:\paul-and-roselyn-wedding`:

```powershell
npm install --cache D:\npm-cache
npm run dev
```

Open http://127.0.0.1:3000. Run `npm run build` followed by `npm test` for the production build and integration checks. `npm run preview` serves the built version at http://127.0.0.1:4173.

Browser interaction checks use isolated test data and mocked event times, with no public date override:

```powershell
$env:PLAYWRIGHT_BROWSERS_PATH='D:\wedding-browser-cache'
npx playwright install chromium
npm run test:browser
```

The Vite development server provides `/api/event-status`; Vercel will use `api/event-status.js`. The static-only `npm run preview` server has no API, so its camera stays locked.

## Invitation features

- The invitation includes the wedding schedule, entourage, maps, attire, calendar download and photo galleries.
- RSVP sends one-guest replies privately to the couple's Google spreadsheet. See [RSVP maintenance](docs/google-sheets-rsvp.md).
- The private guest album uses the Supabase wedding-album Edge Function and a private JPEG bucket. A personal guest link permits shared uploads and ties the server-enforced 12-frame roll to that invitation. The generic link keeps photos on the device.
- Camera capture runs on 19 December 2026, midnight to midnight Philippine time. The device roll develops on 20 December at noon. The shared gallery opens at the same time once the organizer enables it and approves photos.
- The local editor at /?photos=edit saves published invitation images under public/content for the next site build.

## Manage the private album

Open /?album=host on the production site and sign in with an approved organizer email. First-time organizers can set up their account and verify their email. Create and copy each complete guest link, including the fragment after #. Share it privately. The organizer can revoke guest links, approve or hide photos, and enable or disable the guest gallery. Forwarding a link gives its holder access to the same shared roll.

A frame keeps a device copy if a shared upload is pending. Clearing the browser does not remove a photo the couple has already received. Gallery and organizer access for this event expires on 20 June 2027. The expiry does not delete stored objects.

## Deployment

See [Vercel deployment notes](docs/vercel-deployment.md), [architecture](docs/architecture.md), and [QA](docs/qa-results.md). The production hostname has a browser-safe Supabase publishable configuration. Other environments can set VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY in .env.local. The private Edge Function uses server-only credentials from its runtime. Allow the production organizer URL in Supabase Auth redirect settings if the email confirmation redirects elsewhere.

Run npm run check for the production build and integration tests, npm run test:browser for browser checks, and npm run supabase:check for a read-only Auth settings probe.

## Project layout

- `index.html`: invitation content and dialog markup
- `assets/css/style.css`: responsive design tokens and layout
- `assets/js/main.js`: local guest interactions and development editor
- `vite.config.mjs`: development-only photo write endpoint
- `api/rsvp.js`: disabled legacy serverless route
- `supabase/migrations`: unconnected production database foundation
- `supabase/tests`: local PostgreSQL foundation verification
- `tests/app.test.mjs`: fail-closed route, editor and build integration checks
- `vercel.json`: future Vercel build and security header configuration

The original enhanced HTML and unused image assets remain as source references; they are not entry points in the Vite build. Dependencies, build outputs and npm cache are on D:.
