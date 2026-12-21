# FixUB

FixUB is a civic infrastructure reporting and tracking platform for Ulaanbaatar. Citizens photograph
a problem with their camera, choose a category and subcategory, confirm the location and describe
it. The FixUB team reviews each report, sets its priority and assigns it to an organization and
repair unit; staff move it through the lifecycle; citizens see the result and confirm whether it's
actually fixed.

**Where the project is.** Every screen reads and writes one shared database through the
server; nothing is kept in the browser except the language and theme. It runs on Cloudflare D1
(SQLite) and R2, Drizzle, Better Auth (Google sign-in) and Cloudflare Workers.

A deployment is one of two kinds, decided by one setting on the server:

- **Demonstration** (`DEMO_LOGIN=true`, as on a developer's machine and in CI): the database holds
  32 sample reports and fictional organizations, the login page offers one-click sample users, and
  screens carry a "Sample data" note.
- **Real** (`DEMO_LOGIN` unset): people sign in with Google only, there are no sample users and
  no "sample data" notes. See [Going live](#going-live).

## Setup

You need **Node 22 or newer**. No Docker, no database account and no Cloudflare login: the
database and the photo bucket are simulated on your disk (`.wrangler/state`).

```bash
git clone https://github.com/hppyBadrakh/FixUb.git && cd FixUb
npm install
cp .env.example .env.local      # then edit .env.local (see "Environment variables")
npm run db:migrate   # creates the tables in your local D1 database
npm run db:seed      # loads the 32 sample reports, organizations, categories and users
npm run dev          # http://localhost:3000
```

The database is the D1 binding `DB` in `wrangler.jsonc`; `next.config.ts` hands that binding
to `npm run dev`. To look at the shared remote development database (`fixub-dev`) instead, run
`CLOUDFLARE_ENV=dev npm run dev`; it needs a Cloudflare login (`npx wrangler login`) and is for
reading: don't test writes there. Leave `CLOUDFLARE_ENV` unset for tests and e2e.

Open http://localhost:3000/login and pick a sample user (needs `DEMO_LOGIN=true`, which
`.env.example` sets). If `BETTER_AUTH_SECRET` is missing, sign-in says it isn't configured.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Development server on http://localhost:3000 |
| `npm run lint` · `npm run typecheck` · `npm run build` | Run all three before asking for review. CI runs them too |
| `npm run push:keys` | Prints a new VAPID key pair for push notifications |
| `npm run e2e:pwa` | The installed-app tests, on a production build (see [The installed app](#the-installed-app)) |
| `npm run e2e` | Browser tests in `e2e/` (Playwright); see "End-to-end tests" |
| `npm test` | Server-side tests: permissions and rate limiting, against a local D1 database per test file (see [Tests](#tests)). `npm run test:watch` re-runs them as you edit |
| `npm run preview` | Runs the built app on the real Workers runtime (reads `.dev.vars`) |
| `npm run db:migrate` | Applies the migrations in `drizzle/` that your local database hasn't run yet. Run it after every `git pull` that brings a new migration. `db:migrate:dev` and `db:migrate:prod` do the same on `fixub-dev` and on production (they need a Cloudflare login) |
| `npm run db:seed` | Loads the sample data into an **empty** local database. `npm run db:seed -- --force` replaces existing data. `-- --env dev` for `fixub-dev`; never on production |
| `npm run db:reset` | Drops everything, re-applies all migrations and re-seeds the local database. On `fixub-dev` it asks for `-- --env dev --yes`. **Never on production** |
| `npm run db:go-live` | Shows what removing the sample data would delete; with `-- --yes` it does it. Once, on production: add `--remote` (see [Going live](#going-live)) |
| `npm run db:import-neon` | One-off: copies a Neon branch into D1 through a SQL file you can read first (`scripts/db/import-neon.ts`). Kept for the move from Postgres; needs the `@neondatabase/serverless` dev dependency |
| `npm run db:generate` | **A only.** Turns a change in `src/db/schema.ts` into a new SQL file in `drizzle/` |

## Environment variables

All of them are listed with comments in [.env.example](.env.example). Local development reads
`.env.local`; `npm run preview` reads `.dev.vars`; production reads the secrets set in the
Cloudflare dashboard. Never commit `.env.local` or `.dev.vars`.

| Variable | Needed | Value |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | for sign-in | 32+ random characters: `openssl rand -base64 32`. Different in production |
| `BETTER_AUTH_URL` | for sign-in | The site's origin, no trailing slash: `http://localhost:3000` locally, the `workers.dev` URL in production |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | for Google sign-in | From a Google Cloud OAuth client (type "Web application"). Redirect URI: `<BETTER_AUTH_URL>/api/auth/callback/google`. Without them the login page says Google isn't set up |
| `DEMO_LOGIN` | development only | `true` makes this a demonstration deployment: sample users on `/login` and "Sample data" notes. Anything else turns both off, and the server refuses sample sign-ins. **Never `true` on the real site** |
| `REVIEW_BEFORE_PUBLIC` | optional | `true`: a new report is only public once an admin has reviewed it (set its priority). Until then only its reporter, admins and assigned staff see it. Default: public at once |
| `NEXT_PUBLIC_MAP_STYLE_URL` | optional, **build time** | A MapLibre style URL for the map. Default: OpenFreeMap's free public server (no service guarantee). Set it in the Cloudflare build's variables, not as a runtime secret |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | for push notifications | A key pair from `npm run push:keys`, one per deployment. Without them there is no push, only the bell. Changing them means everyone turns push on again. See [Push notifications](#push-notifications) |
| `VAPID_SUBJECT` | optional | How push services can reach whoever runs the site: `mailto:…` or an https URL. Default: `BETTER_AUTH_URL` |
| `ADMIN_EMAILS` | on the real site | Comma-separated Google emails that are always admins, and the only ones who decide who else is an admin (owners). This is how the first admin gets in; everyone else is given access on `/admin/users` |

## How the real app is built

```
Screen → useStore().act.x() → server action → Zod → getActor() → rules → D1 (one atomic batch)
Screen ← useStore().state ← GET /api/v1/... (SWR: polled, or after a change in the consoles) ← shared cache (public lists) ← D1
```

**Every screen reads `useStore().state` and writes through `useStore().act`**
([src/lib/store.tsx](src/lib/store.tsx)):

- **Reading.** `state` is put together from `/api/v1`: the public reports, plus
  what the signed-in user may see on top (their own reports, their organization's queue, or
  everything for an admin). A citizen's own reports are re-read every 15 seconds, the public list
  and the organizations once a minute. A console asks every 15 seconds whether anything changed and
  reads its lists again only then (see `recordChange` below). The server cuts each report down to what
  the caller may see (`src/server/queries/reports.ts`): other people are never identified, the
  internal priority note is only for admins and assigned staff, flags only for admins.
- **Writing.** `await act.setPriority(report.id, "high", note)` returns `{ ok: true }` or
  `{ ok: false, error }`: it calls the server action and reads the lists again
  ([src/lib/store-actions.ts](src/lib/store-actions.ts)).

| Endpoint | Who | What |
| --- | --- | --- |
| `GET /api/v1/reports` | everyone | Visible reports. `?bbox=w,s,e,n`, `?status=`, `?category=`; `?mine=1` for your own (needs sign-in) |
| `GET /api/v1/reports/{id}` | everyone | One report; a hidden one only for its reporter, admins and assigned staff |
| `GET /api/v1/admin/reports` | admin | Every report, with flags and internal notes. `?status=`, `?priority=` (incl. `pending`), `?category=`, `?organizationId=org-road\|none`, `?sort=priority\|oldest\|newest`, `?limit=` |
| `GET /api/v1/staff/reports` | staff, manager | Reports assigned to their organization; same filters |
| `GET /api/v1/changes` | admin, staff, manager | One number that goes up with every change a console shows; the lists carry the number they were read at |
| `GET /api/v1/organizations`, `/categories` | everyone | Organizations with units; the category tree |
| `GET /api/v1/admin/users` | admin | Who works for which organization |
| `GET /api/v1/admin/accounts` | admin | Everyone who has signed in, with their access (`?q=` searches name and email) |
| `GET /api/v1/admin/dashboard`, `/staff/dashboard` | admin; staff, manager | The overview's numbers counted in SQL (`?days=1\|7\|30`). Screens read them with `useDashboard()` |
| `GET /api/v1/admin/activity`, `/staff/activity` | admin; staff, manager | The activity feed from the database (`?limit=`); it becomes `useStore().state.activity` |
| `GET /api/v1/notifications` | signed in | The bell: the caller's newest 30 notifications and the unread count |
| `GET /api/v1/statistics` | everyone | The public statistics page counted in SQL (`?days=7\|30\|90`) |
| `POST /api/v1/photos`, `GET /api/v1/photos/{id}` | see "Photos" | Upload and show photos |

| Server actions | File |
| --- | --- |
| `createReport`, `toggleMeToo`, `setVerdict`, `flagReport` | `src/server/actions/reports-citizen.ts` |
| `setPriority`, `assignReport`, `changeStatus` | `src/server/actions/reports-admin.ts` |
| `moderateReport`, `undoModeration` | `src/server/actions/moderation.ts` |
| `saveOrganization`, `saveCategories` | `src/server/actions/organizations.ts`, `categories.ts` |
| `setUserAccess`, `setUserBanned`, `deleteUser` | `src/server/actions/users.ts` |
| `acceptTerms`, `markNotificationsRead` | `src/server/actions/account.ts` |

To add something new, copy the reference example. Each file starts with a comment explaining the pattern:

| Piece | File |
| --- | --- |
| Read endpoint | [src/app/api/v1/categories/route.ts](src/app/api/v1/categories/route.ts) |
| Its SQL | [src/server/queries/categories.ts](src/server/queries/categories.ts) |
| Server action (write) | [src/server/actions/categories.ts](src/server/actions/categories.ts) |
| Converted screen | [src/components/pages/admin-categories.tsx](src/components/pages/admin-categories.tsx) |
| Response types shared by server and screens | [src/lib/api/types.ts](src/lib/api/types.ts) |

The building blocks (all owned by A):

- **`withDb(fn)`** (`src/server/db.ts`): gives you the D1 database of this request (the `DB` binding). Call it
  once per route handler or server action. There is nothing to close. D1 has no `BEGIN`: write
  with `atomically()` (`src/server/atomic.ts`), which runs the writes as one batch, and don't call
  `db.transaction()` (ESLint refuses it in `src/server`, `src/db` and `scripts`).
- **`getActor(db)`** (`src/server/actor.ts`): who is calling, or `null`. An `Actor` has the same
  shape as the screens' `User` (`id`, `name`, `role`, `organizationId`, `unitId`), so the rules in
  `src/lib/domain` (`checkTransition`, `canWorkOn`, …) take it unchanged.
- **Permission helpers**, which return the actor or throw:
  `requireActor(actor)` (signed in), `requireRole(actor, "admin")`,
  `requireOrgMember(actor, organizationId)` (admins pass; other organizations get *not found*, so
  they can't learn what another organization holds), and `{ manager: true }` for close / reopen.
- **`api(fn)`** (`src/server/api.ts`) wraps a `GET` handler: `{ data }` on success, `{ error: { code, message } }` otherwise.
- **`api(fn, { shared: request })`**: for an answer that is the same for everyone. It is kept for
  30 s in the Cloudflare data center that served it (`src/server/shared-cache.ts`), so visitors
  share one database read. Cloudflare does not do this by itself for a Worker, whatever
  `Cache-Control` says. Two rules: the handler never reads the session, and every action that
  changes what the answer shows calls `w.afterCommit(() => purgeShared("reports"))` (or
  `"categories"`, `"organizations"`). A purge reaches only the data center it ran in; the others
  catch up within 30 s. The `X-Fixub-Cache: HIT` or `MISS` header shows what happened. There is no such cache in
  `npm run dev` or `next start`: use `npm run preview` to try it.
- **`recordChange(db, w)`** (`src/server/changes.ts`): call it in the batch of every action that
  changes something a console shows (a report, its signals or flags, an organization's name). It adds one
  to the change number the consoles ask for; without it they show the change up to 30 minutes late.
  `tests/changes.db.test.ts` runs every action and fails for one that forgets it. An action that
  no console list shows gets a line in `SILENT` there instead.
- **`action(schema, input, fn)`** (`src/server/action.ts`) wraps a server action: Zod validation,
  database, and `{ ok: false, error }` with a code the screens have a text for.
- **`AppError`** (`src/server/errors.ts`): `throw new AppError("not_found")` anywhere on the server.
- **`rateLimit(db, actor, "report.create")`** (`src/server/rate-limit.ts`): call it in every server
  action that writes, right after the permission check. It counts the write for that user and
  throws `rate_limited` (429) over the limit: 10 reports an hour, 300 console changes an hour;
  the whole list is in that file. Screens show a "too many requests" text for `rate_limited`.
- **Photos** (`src/server/photos.ts`, `src/lib/api/photos.ts`): see "Photos" below.
- **`useApi<T>(path)`** (`src/lib/api/hooks.ts`): SWR. Call `mutate()` after a server action.
- **`useLiveApi<T>(path)`**: the same, re-read every 15 s while the tab is visible. Use it for
  small answers that other people change (a report's timeline, your own reports), so a change on one
  device shows up on every other. The large lists of the consoles use **`useConsoleApi<T>(path)`**
  (`src/lib/api/console.ts`) and are read again only after a change. `useFreshIds(data?.reports, "updatedAt")`
  gives the ids that just changed, for the `fx-fresh` highlight (instead of `useStore().freshIds`).
  Don't poll a form the user is editing.
- **`useStore().server.configured`** tells a screen whether there is a database, for the few
  places that differ (a banner text, where a photo is loaded from).

**Database rules.** Only A edits `src/db/schema.ts` and creates migrations. Need a column? Ask in
chat. Ids: reports, organizations and units are UUIDs; users are text; categories and subcategories
are exposed by their slug (`roads`, `pothole`), organizations and units too (`org-road`). Seeded
rows have stable ids, so links survive `db:reset`.

**Sign-in and access.** Better Auth serves `/api/auth/*` and stores users and sessions in our
D1 database; Google is the only way in. `GET /api/v1/me` returns who is signed in.

- Everyone who signs in is a **citizen**. Before their first report they accept a short notice
  about what becomes public (`users.consented_at`; change `CONSENT_VERSION` in `src/lib/meta.ts`
  to ask everyone again).
- An admin gives people their access on **`/admin/users`**: staff or manager of one organization
  (and unit), or admin. The person has to have signed in once so that they are in the list.
  Admins can also block an account, which signs it out everywhere, and delete one when its
  owner asks: the account and everything personal goes, the reports stay public and unlinked.
- An admin can't change or block their own account, so one admin can't lock everybody out.
- The first admin comes from `ADMIN_EMAILS` on the server. Those accounts are the **owners**: only
  an owner can make someone an admin, or change, block or delete an admin. Other admins manage
  citizens and staff only. A new account is always a citizen.
- On a demonstration deployment the sample users (`u-citizen`, `u-admin`, `u-road-staff`, …) are
  also offered on `/login`.

## What happens around a report

Rules that go beyond the status lifecycle (`src/lib/domain/lifecycle.ts`):

- **Notifications (the bell).** Written in the same atomic batch as the change they report
  (`notify()` in `src/server/notifications.ts`), never naming a person:
  the reporter hears about the review, the assignment, every status change (with the staff's
  public note and whether a completion photo came with it), hiding or restoring, a dispute, and
  other people saying "me too"; people who said "me too" are asked when it is resolved; the
  organization's staff hear about an assignment; its managers and the admins hear about a
  dispute. Nobody is told about what they did themselves. There is no email yet.
- **"Me too" for the reporter** (`notifyConfirmed()`): one unread line per report that counts
  up ("3 other people saw this problem too") and moves to the top of the bell, instead of one
  line per person. Only the first goes to the phone. Once read, the next "me too" starts a new
  line. Taking a "me too" back tells nobody.
- **"Is it actually fixed?"** Only the reporter and people who said "me too" may answer. When
  "still broken" overtakes "fixed", the report is marked **disputed** (`reports.disputed_at`):
  the reporter, the manager and admins are notified once, the consoles count it, and the next status change
  clears it. The official status stays the staff's decision.
- **Response targets.** `RESPONSE_TARGET_DAYS` in `src/lib/meta.ts` (critical 2, high 7, medium
  14, low 30 days after the priority is set). An open report past its target is **overdue** in
  the consoles. `dueAt` is only sent to admins and assigned staff: it is a target for them,
  not a promise to citizens.
- **Review before public** (`REVIEW_BEFORE_PUBLIC=true`): see "Environment variables". The rule
  is `wherePublic()` / `isPublic()` in `src/server/queries/reports.ts`, used by the public list,
  report pages, photos, statistics and the citizen actions.

## Photos

Photos are stored in Cloudflare R2 (the Worker binding `PHOTOS`), with one row per photo in
`report_images`. A photo is uploaded first and attached afterwards:

1. **Upload** (screen): `const photo = await uploadPhoto(blob)` from `src/lib/api/photos.ts`,
   with the Blob the camera gives you. It calls `POST /api/v1/photos`. The server accepts only a
   real JPEG (checked by its bytes, not its name) of at most 4 MB, from a signed-in user, 40 an hour.
2. **Attach** (server action): pass the ids as `photoIds` to `createReport`, which calls
   `attachReportPhotos(...)` from `src/server/photos.ts` inside its `atomically()` plan. A completion
   photo goes through `attachCompletionPhoto(db, w, actor, reportId, photoId)` in
   `changeStatus`. Both refuse a photo someone else uploaded or one that is already used.
3. **Show**: `<img src={photoUrl(id)} />`, which is `GET /api/v1/photos/{id}`. Everyone can see
   the photos of a visible report. A photo that isn't attached yet, or belongs to a hidden report,
   is only served to its uploader and to admins; everyone else gets 404. The browser keeps a photo
   for an hour and then asks again with its `ETag`; the answer is 304, without the bytes, as long
   as that person may still see it.

`npm run dev` uses a simulated bucket on your disk (`.wrangler/`), so uploads work locally with
no Cloudflare account, and never touch the real bucket. Production uses the R2 bucket
`fixub-photos` (the `PHOTOS` binding in `wrangler.jsonc`).

Photos are stored in R2 only. A Worker without the `PHOTOS` binding refuses uploads and photo
reads with the `not_configured` error; there is no database fallback.

## Tests

`npm test` runs the server-side tests in `tests/` with Vitest. CI runs them on every pull request.

- Each test file gets its own throwaway in-memory D1 database with every migration applied
  (`tests/helpers/d1.ts`), so they need no setup, no login and no Docker, and never touch
  `.wrangler/state` or a remote database.
- Photos go to an in-memory stand-in for the R2 bucket, so no Cloudflare account is needed.
- They clean up after themselves (sessions, rate-limit counters, photos). Allowed calls really run, so
  the inputs in the matrix must be safe to repeat.
- **Every server action and every `/api/v1/...` endpoint needs a line in
  [tests/permission-matrix.ts](tests/permission-matrix.ts)**: who may call it, and a valid input.
  The tests then call it as a visitor, a citizen, staff, a manager and an admin, and fail if a
  wrong role gets through, or if an action or endpoint has no line. Add the line in the same
  pull request as the action. Use `refusals` for cases that depend on the data, such as staff
  opening another organization's report (`not_found`).

## Troubleshooting

- **The page keeps reloading in development.** A Next.js 16.4 / Turbopack problem: if an `/api`
  route is the first thing compiled after the dev server starts, every page reloads forever.
  `npm run dev` prevents it by loading a page first. If you still see it (for example after
  starting `next dev` directly), stop the server and run `npm run dev` again.
- **The app says the database isn't configured, or tables are missing:** run
  `npm run db:migrate && npm run db:seed`, and check that `CLOUDFLARE_ENV` isn't set in your shell
  (`dev` points at the remote `fixub-dev`, which needs `wrangler login`).
- **Sample login says the users are missing, or reporting says "accept the notice":** your
  database was seeded before a change to the seed. Run `npm run db:reset`.

### End-to-end tests

`npm run e2e` drives a real browser (Playwright, Chromium) through the app in `e2e/`. The first
time, install the browser: `npx playwright install chromium`.

- It starts `npm run dev` on port 3000 itself, or uses the one you already have running. Same
  needs: the local database migrated and seeded (`npm run db:migrate && npm run db:seed`), `DEMO_LOGIN=true`, and `CLOUDFLARE_ENV` unset. The tests clean up what they filed afterwards.
- `e2e/smoke.spec.ts` covers what runs on the database today (sign-in, categories, photo upload).
- `e2e/mobile.spec.ts` opens the citizen screens on a 360 px phone, in Mongolian and English,
  and fails if a page scrolls sideways or throws.
- `e2e/full-loop.spec.ts` is the full loop on three separate browsers: a citizen reports with a
  photo, an admin sets the priority and assigns it, staff resolve it with a completion photo, and
  the citizen sees that without reloading and confirms the fix. Chromium runs with a fake camera.
- CI runs it as the "End-to-end" job; a failed run keeps a trace you can open with
  `npx playwright show-trace`.

## Deploy to Cloudflare Workers

Pushing to `main` deploys through the gated Deploy workflow (see
[Gated deploys and staging](#gated-deploys-and-staging); until it is set up, Workers Builds does it),
which runs the `npm run build` and `npx wrangler deploy` commands. `npm run build` runs the OpenNext adapter, which calls
`npm run build:next` (plain `next build`) and writes the Worker to `.open-next/`, then copies
the prerendered pages into the Worker's static assets (`opennextjs-cloudflare populateCache local`).

- `wrangler.jsonc` sets the Worker name. Its `WORKER_SELF_REFERENCE` service must match that name.
- Production values for the variables above are set as **secrets** in the Cloudflare dashboard
  (Worker → Settings → Variables and Secrets), or with `npx wrangler secret put <NAME>`. Only A does this.
- Try it locally on the real Workers runtime: copy your `.env.local` values to `.dev.vars` with
  `BETTER_AUTH_URL=http://localhost:8787`, then `npm run build && npm run preview`.
- **Don't run `npm run deploy` from your laptop.** The build copies the values of your `.env.local`
  into the Worker, so a local deploy would ship your development secrets. Deploy by
  merging to `main`: Cloudflare's build has no `.env.local`.
- **FixUB is an installable app (PWA).** See [The installed app](#the-installed-app) below.
- **Reports made without a connection are kept on the phone** (`src/lib/outbox/`). Submitting saves the
  report, and any photo that couldn't be uploaded, in the browser's IndexedDB first, tries once, and
  keeps it if the connection fails; it is retried when the connection returns, the tab is shown again, or
  every 30 s while FixUB is open (a service worker can't call a server action, so nothing sends while the
  app is closed). It is safe to retry: the entry's id is the report's `clientRequestId`, which the
  server answers with the report it already made, and an uploaded photo's id is saved so it is never
  uploaded twice. A report belongs to the person who made it: another person signing in on the same
  phone never sees or sends it. Reports waiting are listed under **My reports**, with a count on the
  "Mine" tab.
  `tests/outbox-engine.test.ts` covers the logic and `e2e/offline-queue.spec.ts` the whole path.
- Keep `cacheComponents` and `partialPrefetching` off in `next.config.ts`: with them on, every
  page returns 500 on Workers.
- **Prerendered pages are not rendered again per request** (`open-next.config.ts`). Pages without
  server data (/, /login, /statistics, the console shells…) are built once and served from the
  static assets, before Next.js starts: the response carries `x-nextjs-cache: HIT`. Their data
  comes from `/api/v1` in the browser. A page that one day needs `revalidate` (ISR) would need an
  R2 or KV cache instead: this one is read-only.
- **The first API requests start with the page.** The root layout preloads `/api/v1/me`,
  `/reports`, `/organizations` and `/categories` (`src/app/layout.tsx`), which the store asks for
  on every page. Change that list when the store's first requests change, or the browser loads
  them twice. `fetchApi` sends no extra headers for the same reason. On a browser's very first
  visit they are still loaded twice, once: the service worker takes over the page halfway through.
- **The home page's map loads when the visitor first touches the page.** MapLibre is about 1 MB
  and kept a phone busy for over a second, so the home page shows a "Show the map" button and
  loads the map on the first tap, scroll, key press or mouse movement
  (`<ReportMap loadOn="interaction">`). A link to a report on the map (`?sel=`) loads it at once.
  The other maps still load as soon as the browser is idle.
- The Worker is about 2.2 MB compressed; the free plan allows 3 MB. Check
  `npx wrangler deploy --dry-run` before adding a large library.

Requires Node 22+ and a network connection for the map tiles (OpenFreeMap / OpenStreetMap).
`npm install` copies MapLibre's web worker into `public/vendor/` (see
`scripts/copy-maplibre-worker.mjs`); `dev` and `build` do it again.

Reporting starts with the camera, and browsers only allow the camera (and "Use my location") on
HTTPS or `localhost`. To demo on a phone, serve over HTTPS:

```bash
npm run dev -- --experimental-https -H 0.0.0.0   # then open https://<your-ip>:3000 and accept the certificate warning
```

For sign-in, also set `BETTER_AUTH_URL` to that `https://<your-ip>:3000` address for the session,
or sign-in is refused (the origin must match).

On plain `http://<your-ip>` the in-page camera is blocked; phones then get an explicit
"Open phone camera" button that opens the camera app directly (never the photo gallery).

## The installed app

FixUB can be installed on a phone or a computer and works without a connection for what was
already seen. The pieces:

| Piece | File |
| --- | --- |
| Name, icons, colours, shortcuts, install-screen screenshots | `src/app/manifest.ts`, `public/icon-*.png`, `public/screenshots/` |
| Service worker: what is kept, and when it is used | `public/sw.js` (its header says it all) |
| Registration, updates, install, offline state, for screens | `src/lib/pwa.tsx` (`usePwa()`) |
| The "offline" and "new version" notices, the install row and push switch in the menus | `src/components/fixub/pwa-ui.tsx` |
| Push notifications | `src/lib/push.tsx`, `src/server/push.ts`, `src/server/web-push.ts` (see below) |
| Reports made without a connection | `src/lib/outbox/` (next section) |

**What works offline.** Online, nothing changes: every page and API answer comes from the network.
The service worker keeps the last copy and uses it only when the network can't be reached:

- Every page visited (pages hold no personal data; it all comes from the API). A page never opened
  on that phone shows `public/offline.html`.
- The public map list, categories, organizations and statistics.
- For the person signed in: who they are, their own reports, report pages, notifications, photos.
  These are deleted on sign-out, and whenever the worker sees nobody or someone else signed in,
  so a shared phone keeps nobody's reports.
- Never: the admin and staff consoles' lists, sign-in, writes. Consoles need live data.

A notice says when the screen shows saved data, and from when. It can be closed.

**Updates.** A new deploy installs in the background and waits; the app shows "A new version of
FixUB is ready" with a Reload button, so nobody loses a half-filled form. An app left open checks
for a new version when it is shown again and every hour. Bump `VERSION` in `sw.js` only to throw away
everything older versions stored.

**Installing.** On Android and desktop Chrome or Edge, the browser offers it, and the phone menu has
**Install the app**. On an iPhone or iPad there is no prompt: the same menu row explains Share → Add to
Home Screen.

**Hosting.** Cloudflare serves `/offline.html` as a redirect to `/offline`; the worker stores the page
itself, because browsers refuse a redirect as the answer to a page visit. `public/_headers` keeps
`/sw.js` and the offline page uncached.

**Testing.** The service worker only runs in a production build, so it has its own tests:
`npm run e2e:pwa` builds the app, starts it, and checks in Chromium that it is installable, that a
visited page and its data load offline, that signing out leaves nothing personal, that the consoles
are never stored, the update notice, the iPhone instructions, and push (switch, a message shown as a
notification, off after sign-out). CI runs it as the "PWA" job.
By hand: `npm run build:next && npm start`, load a page, then switch the browser offline (DevTools →
Network) and reload. Real phones can only be tried on the deployed site.

### Push notifications

Every notification of the bell (a report's status changed, it was assigned, someone else said "me
too", citizens dispute a fix, it was hidden or restored) also arrives on the phones and computers
where the person turned push on. A "me too" that only updates the count of an unread one doesn't.

- **Turning it on**: the menu's **Notifications on this device** switch, or **Turn on** at the top of
  the bell. The browser asks for permission once. It is per device: a phone and a laptop are separate.
  On an iPhone or iPad it only works once FixUB is on the Home Screen (iOS 16.4 or newer); until then
  the switch says so.
- **Sending**: `notify()` writes the notification in the action's atomic batch, then `pushLater()`
  sends it after the response (`after()` from Next.js). Each message is read back from the database
  first, so a change that rolled back sends nothing, and a slow push service never slows an action.
  The text is the bell's own (`src/lib/notification-text.ts`) in the language the device had when push
  was turned on; a tap opens the report (the console page for admins and staff).
- **Privacy**: a message names no person, and it is encrypted for the device (RFC 8291), so Google's
  or Apple's push service only carries it. Signing out turns push off on that device first. A device
  someone else signs in on moves to them. Devices the push service says are gone are forgotten.
- **Code**: `src/server/web-push.ts` encrypts and signs with WebCrypto only (the `web-push` npm
  package needs Node APIs that Workers don't have). Subscriptions are the `push_subscriptions` table.

**Setting it up.** Once per deployment: `npm run push:keys`, then put both values in Cloudflare as
secrets (`npx wrangler secret put VAPID_PUBLIC_KEY`, then `VAPID_PRIVATE_KEY`), and run
`npm run db:migrate:prod` (or `:dev`). Locally, put them in `.env.local`; push only works in a
production build (`npm run build:next && npm start`), because it needs the service worker.

## A 5-minute walk-through

On a demonstration deployment (sample users on `/login`). Use two browsers, or a normal and a
private window, so you can be two people at once. A change in one appears in the other within
15 seconds.

1. **Browser 1 — citizen.** `/login` → **Бат (Citizen)**. Press **Асуудал мэдээлэх / Report a
   problem**. The camera opens straight away: take a photo (retake if needed), choose a category
   and then a subcategory, confirm the location on the map (search "Gandan" or move the map), add a
   description and submit. The report starts as **Pending review**; there is no priority choice
   for citizens. Note the reference (e.g. `FX-26-04133`).
   - Choose *Roads → Pothole* near Peace Avenue / School No. 3 to see the duplicate check.
2. **Browser 2 — admin.** `/login` → **Х. Бадрах (FixUB admin)**. The report is in the review queue
   on `/admin`. Open it, set the **priority** (Low / Medium / High / Critical, with an optional
   internal note), then choose an organization and repair unit and **Assign**.
3. **Browser 2 — staff.** Sign in as the matching staff user (e.g. **Г. Бат-Эрдэнэ**, Road
   Maintenance). The report is in `/staff`, most urgent first, showing the admin's priority (staff
   can't change it). Move it to *In progress* → *Resolved* with a public note and a completion
   photo taken with the camera.
4. **Browser 1 — citizen.** The report page and `/my-reports` show the new status, the priority, the
   timeline with public notes, and "Is it actually fixed?". Answer it.
5. Also worth showing: clicking a map marker (its info panel opens directly), `/admin/reports`
   filters and sorting, `/admin/categories`, `/admin/users`, `/statistics`, `/admin/moderation`,
   the МН/EN toggle, dark mode, and a 360–390 px phone width.

To put the sample data back: `npm run db:reset` (your local database only, never production).

## Categories and priority

- Eight main categories, each with its own subcategories (Roads and streets, Sidewalks and
  pedestrian areas, Street lighting and electricity, Waste and cleanliness, Water and drainage,
  Public infrastructure, Green spaces, Other). Both are required and stored on every report. The
  tree is editable at `/admin/categories`; categories or subcategories that
  reports use can be renamed and reordered but not removed. Defaults are in `src/lib/meta.ts`.
- Priority (`low` · `medium` · `high` · `critical`) is set only by admins. New reports have
  `priority: null`, shown everywhere as **Pending review**. The admin's decision (who, when, and an
  internal note that is never shown publicly) is stored on the report.

## Camera-only photos

Reporting opens the camera first (`getUserMedia`, rear camera preferred) and offers no gallery,
file picker or drag-and-drop. If the camera is blocked or missing, the page explains how to allow
it and offers **Try again**. This discourages misleading reports but can't prove a photo is genuine;
the production system will need further verification.

## Roles

| Persona | Role | Can |
| --- | --- | --- |
| Бат, Д. Номин | Citizen | Report, track, "me too", fixed/still-broken verdicts, flag |
| Х. Бадрах | FixUB admin | Set priority, assign, any status change, moderation, organizations, categories |
| Г. Бат-Эрдэнэ / С. Оюунчимэг | Road Maintenance staff / manager | Work their organization's reports; managers can also close and reopen |
| Э. Ганбаатар, Ц. Мөнхзул, П. Ариунбат | Staff of Lighting / Sanitation / Drainage | Work their organization's reports |

Allowed status moves are in `src/lib/domain/lifecycle.ts`. Staff opening another organization's report get "doesn't exist".

## Code map

```
src/app/                     routes: (public) site, /admin console, /staff console
src/app/api/auth/            Better Auth endpoints (sign-in, callback, sign-out)
src/app/api/v1/              read endpoints (GET), one folder per resource; photos/ also takes uploads
src/app/api/health/          uptime check; client-error/ and csp-report/ write browser reports to the logs
src/app/error.tsx            error and 404 pages (also global-error.tsx, not-found.tsx)
src/server/                  server-only code: db, auth, actor + permissions, errors, api/action wrappers
src/server/actions/          server actions (writes)
src/server/queries/          SQL for the read endpoints
src/db/                      Drizzle schema, database client, seed
drizzle/                     SQL migrations (generated; only A adds them)
scripts/db/                  db:migrate, db:seed, db:reset, db:go-live
src/lib/api/                 useApi() hook, uploadPhoto() and the API's response types
src/components/ui/           design-system primitives (Button, form controls, Dialog, Sheet, Toasts…)
src/components/fixub/        FixUB components (StatusBadge, ReportCard, StatusTimeline, ReportMap, KpiCard…)
src/components/pages/        one client component per screen
src/lib/domain/              pure rules: lifecycle, rules, metrics, geo — no React, no storage
src/lib/data/                the sample data set that `npm run db:seed` loads
src/lib/store.tsx            React provider: state (from /api/v1), session
src/lib/store-actions.ts     useStore().act: one function per server action
src/lib/i18n.tsx             Mongolian-first МН/EN toggle
```

The rules that screens and server share are pure functions in `src/lib/domain/` (who may make
which status change, what a valid category tree is, which reports count as open). Server actions
call them inside `atomically()`; screens call them to show only what is allowed.

Visual tokens, components and copy follow the FixUB Design System v1.0 (Golos Text, Tengri navy,
five status colours with icon + word, Lucide icons).

## Going live

What turns a demonstration deployment into the real service. Do it in this order: each step
keeps a way to sign in.

**Production (ubfix.site) went live on 2026-11-23:** steps 1, 2, 5, 6 and 7 are done. The sample
data is kept on the Neon branch `backup-before-go-live-2026-11-23` (from before the move to D1). Steps 3, 4 and 8 wait for
real partner organizations, their staff, and the plan decisions.

1. **Google sign-in works on the site.** `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` are set and
   the OAuth client's redirect URI is `<site>/api/auth/callback/google`.
2. **Name the first admins.** Set `ADMIN_EMAILS` (comma-separated Google emails) as a secret in
   the Cloudflare dashboard and redeploy. Sign in with Google and check that `/admin/users` opens.
3. **Set up the real organizations** on `/admin/organizations` and adjust `/admin/categories`.
4. **Give staff their access.** Each person signs in with Google once; then an admin sets their
   organization, unit and role on `/admin/users`.
5. **Remove the sample data.** Take a backup (`npx wrangler d1 export fixub --remote --output backup.sql`; D1
   Time Travel also keeps 30 days of history), then, against production:
   ```bash
   npm run db:go-live -- --remote           # shows what would be deleted
   npm run db:go-live -- --remote --yes     # deletes all reports, the sample users and sample organizations
   ```
   It keeps the category tree, real accounts and real organizations, and refuses to run while
   there is no real account. It can't be undone.
6. **Turn the sample login off.** Set the secret `DEMO_LOGIN` to `false` in the Cloudflare
   dashboard. Don't just remove it: `npm run deploy` copies `.env.local` into the Worker, and a
   value the dashboard doesn't set is taken from there, so a deploy from a developer's machine
   would bring `DEMO_LOGIN=true` back. The sample users and the "Sample data" notes disappear and
   `/api/auth/demo/sign-in` no longer exists.
7. **Photos.** Done: production stores photos in the R2 bucket `fixub-photos`. The sample
   data's photos are not removed from the bucket by `db:go-live`; empty it separately if needed.
8. **Plans and monitoring.** See [Operations](#operations): the Workers paid plan and who gets the Monitor workflow's emails.

Not software, and still needed before real use:

- **Organizations that have agreed to act on reports.** What to ask of them and what to settle
  in writing: [docs/partner-onboarding.md](docs/partner-onboarding.md).
- **People to triage and moderate every day.** The routine, the requests that come up and what
  to do when the site is down: [docs/operations-runbook.md](docs/operations-runbook.md).
- **A first use small enough to learn from.** [docs/pilot-plan.md](docs/pilot-plan.md).
- **Reviewed legal texts.** `/privacy` and `/terms` are drafts written from what the software
  does. Name the operator and a contact address in `src/lib/operator.ts`, have a lawyer check
  the texts in `src/components/pages/legal.tsx` against Mongolian law, then set `reviewed: true`
  there: until then both pages carry a "Draft" banner. If the notice before a first report
  changes in meaning, raise `CONSENT_VERSION` so everyone is asked again.

## Operations

What keeps the site running, what it costs, and what to do before real traffic.

### Watching it

- **`GET /api/health`** answers `{ ok: true }` when the Worker runs and reaches the database, 503 otherwise.
- **Round-the-clock monitoring is not set up.** Point an uptime service (UptimeRobot, Better
  Stack and similar have free plans) at `https://<site>/api/health`, expecting `"ok":true`, and
  have it email or message you. It needs an account, so it is yours to create.
- **The Monitor workflow** (`.github/workflows/monitor.yml`) does the same checks from GitHub,
  but only when run by hand: Cloudflare blocks GitHub's servers from reaching ubfix.site, so on
  a schedule it would fail every time. It is useful against an address Cloudflare doesn't
  guard, or after that block is lifted.
- **Errors, logs and traces**: Cloudflare dashboard → Workers → fixub → Observability. Server errors are
  logged with a `[server]` prefix. Traces (on in `wrangler.jsonc`) split a slow request into its D1
  queries, R2 reads and outside fetches.
- **Errors in visitors' browsers** are logged there too, as `[client]` lines: errors nothing
  caught (`src/instrumentation-client.ts`) and pages that failed to draw (`src/app/error.tsx`,
  `global-error.tsx`), at most 5 a page, sent to `POST /api/client-error`. A server error shows
  in the browser only as a `digest`, which matches the server's own log line. Things the
  Content-Security-Policy blocked are logged as `[csp]` lines (`POST /api/csp-report`). Filter the
  logs by these prefixes. There is no outside error-tracking service or paging: nobody is woken
  up, someone has to look.

### Traffic tests

Both are read-only and signed out, and both send the header `X-Synthetic-Traffic: 1`.

- **Every day**: `scripts/traffic/synthetic.mjs`, about 10,000 random requests from GitHub
  (`.github/workflows/traffic.yml`). It shows that the site is healthy.
- **By hand**: `npm run traffic:ramp` (`scripts/traffic/ramp.mjs`) raises the number of requests a
  second step by step and reports the highest step that was still good: under 1% failed and 95%
  answered within 500 ms. It asks a local `npm run preview` unless you add
  `-- --url https://ubfix.site`. It sends at most 1,000 requests (`--budget`, never more than
  5,000) and stops when Cloudflare refuses one, so it is safe on the free plan. The free plan's
  limits are counted per account: a test of the staging site uses up the same day.

Results on ubfix.site with 3 public reports, the same 771 requests before and after the shared
cache (`src/server/shared-cache.ts`) went live on 2026-12-21. Nothing failed and no limit was found:

| | Before | After |
| --- | --- | --- |
| At 40 requests a second (about 800 visitors at the same time): p50 / p95 | 109 / 217 ms | 17 / 26 ms |
| Public report list, p50 | 202 ms | 17 ms |
| D1 queries | about 2,980 | about 90 |
| D1 rows read | about 31,000 | about 870 |

That was one computer in Ulaanbaatar for 50 seconds, so every request shared one cache: close to the
best case. It says nothing about the consoles, whose lists are not cached, or about the site with
hundreds of reports. The daily allowance is the real limit: 40 requests a second use up the free
plan's 100,000 in about 42 minutes.

### Backups

The repository is public, so a database dump must never be stored as a workflow artifact.
Backups are D1's:

- **Time Travel** (point-in-time restore) is on by default: D1 keeps the history of the
  database for 7 days on the Workers free plan and 30 days on the paid plan. Restore with
  `npx wrangler d1 time-travel restore fixub --timestamp=<ISO time>` (or `--bookmark=<id>`;
  `npx wrangler d1 time-travel info fixub` shows the current one). It replaces the live data.
- **Before anything risky** (`db:go-live`, a migration that drops something): take an export,
  `npx wrangler d1 export fixub --remote --output backup.sql`, and keep the file private (it
  holds real accounts and sessions). Time Travel is the safety net, not a substitute.
- Photos stored in R2 are not covered by either: turn on object versioning for the bucket if
  they matter.

### Limits of the free plans, and what real use needs

| Limit | Free | Why it matters here |
| --- | --- | --- |
| Cloudflare Workers requests | 100,000 a day | Every poll is a request. An open console tab makes 6–7 a minute (four of them ask whether anything changed) and 3 more after each change: 3,000–4,000 in an 8-hour day **per person**. A signed-in citizen's tab makes 8 a minute, a visitor's 2. A hit in the shared cache saves the database, not the request. The paid plan ($5 a month) includes 10 million requests a month |
| Worker size | 3 MB compressed | The Worker is about 2.2 MB (check with `npx wrangler deploy --dry-run` after a build). The paid plan allows 10 MB |
| Worker CPU time | 10 ms per request | Large lists (the admin's, with every report) are the first to hit it. The paid plan allows 30 s |
| D1 | 5 GB storage, 5 million rows read and 100,000 rows written a day | **The rows read run out first**, see below. Over the limit every query fails until 00:00 UTC (08:00 in Ulaanbaatar). The paid plan raises all three and keeps Time Travel history for 30 days instead of 7 |
| R2 | 10 GB, then paid | Photos live here (`fixub-photos`) |

So before real use: **the Workers paid plan is needed** (it also covers D1's higher limits and 30-day Time Travel).

Count rows, not only requests: a list costs more with every report in it, and D1 counts every row a
query looks at. Measured on a local D1 with the 32 sample reports, and with copies of them up to 512:

| Rows read | 32 reports | 512 reports |
| --- | --- | --- |
| "Has anything changed?" (`/api/v1/changes`) | 4–8 | 4–8 |
| An admin console reads its lists (queue, activity, overview) | 1,780 | 19,415 |
| A staff console reads its lists (a third of the reports are theirs) | 795 | 11,625 |
| The public list, once per 30 s at most in each data center while someone is looking | 731 | 11,126 |

So one open console reads, in an 8-hour day (calculated from these numbers):

| Open for 8 hours | 32 reports | 512 reports |
| --- | --- | --- |
| Admin, nothing changes | 68,000 | 520,000 |
| Admin, 100 changes | 250,000 | 2,500,000 |
| Staff, 100 changes | 170,000 | 2,000,000 |
| Admin, before (lists polled every 15 s, no activity indexes) | 4,500,000 | 69,000,000 |

With the sample data the free 5 million is enough for more than ten consoles. With about 500 reports
**one busy admin console uses half of it**, and the public list alone uses all of it in about four
hours of constant visitors. The activity feed reads its newest rows through indexes on `created_at`
(`drizzle/0003_activity_indexes.sql`): without them it read 14,852 rows at 512 reports, now 1,216.

Measures already in the code: tabs in the background don't poll; the consoles read their lists only
after a change (`src/server/changes.ts`) and otherwise every 30 minutes; the public lists are read from D1 at most once per 30 s in each Cloudflare
data center (`src/server/shared-cache.ts`); the public list holds open reports plus the last 90 days and is capped at 1,000; writes
are rate limited per user.

### Gated deploys and staging

`.github/workflows/deploy.yml` replaces Workers Builds as the thing that deploys. After CI is green
on a push it builds once, applies pending D1 migrations, then runs `wrangler deploy`, so code and
schema come from the same commit.

| Branch | Goes to | Gate |
| --- | --- | --- |
| `main` | production (`fixub`, D1 `fixub`, R2 `fixub-photos`) | the `production` environment's required reviewers |
| `staging` | staging (`fixub-staging`, D1 `fixub-staging`, R2 `fixub-photos-staging`) | none |

A production run that waits for approval is skipped if `main` has a newer commit by then, so an
old commit never replaces a new one. **Migrations run before the new code, so write them to be
compatible with the previous version** (add columns and tables first, remove them in a later
release). A run that fails after the migration step leaves the new schema with the old Worker.
To try something first: push or merge to `staging`, look at the staging site, then merge to `main`.
Run it by hand from Actions → Deploy → Run workflow (staging, or production from `main`).

**Setup, once, by hand** (nothing here has been applied; until it is, the workflow can't deploy):

1. Cloudflare, staging resources:
   `npx wrangler d1 create fixub-staging --location apac` and
   `npx wrangler r2 bucket create fixub-photos-staging`. Put the new database's id in
   `env.staging.d1_databases[0].database_id` in `wrangler.jsonc` (it is a placeholder now) and commit it.
2. Cloudflare API tokens (My Profile → API Tokens), one for production and a separate one for
   staging: the "Edit Cloudflare Workers" template plus *D1: Edit* and *Workers R2 Storage: Edit*.
   The staging token can be limited to the staging resources. Note the Account ID too.
3. GitHub → Settings → Environments: create `production` and `staging`.
   - `production`: tick *Required reviewers* (add yourself and a second person), set *Deployment
     branches* to `main` only. Secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.
   - `staging`: *Deployment branches*: `staging`. Secrets: `CLOUDFLARE_API_TOKEN` (the staging
     token), `CLOUDFLARE_ACCOUNT_ID`. Variable `STAGING_URL` (the `workers.dev` address).
   - Optional variables on both: `NEXT_PUBLIC_MAP_STYLE_URL` (read at build time), `SITE_URL` (production).
4. Staging Worker secrets (`npx wrangler secret put <NAME> --env staging`, after the first
   deploy creates the Worker, or `npx wrangler deploy --env staging` once by hand): a new
   `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` (the staging address), `DEMO_LOGIN=true`, and
   VAPID keys if you test push (`npm run push:keys`). Never reuse the production values.
5. Create the `staging` branch from `main` (`git push origin main:staging`). Protect it like `main`
   (Settings → Branches), since a push to it deploys.
6. Switch off Workers Builds for `fixub` (dashboard → Workers → `fixub` → Settings → Builds →
   Disconnect) in the same moment as the first approved production run; otherwise every merge
   deploys twice, once without waiting for approval or migrations. Production secrets already in
   the Worker's settings stay.
7. Branch protection on `main`: keep requiring the CI jobs; they are what the Deploy workflow waits for.
8. Migrations that were run by hand with `npm run db:migrate:prod` before a merge are no longer needed;
   that script still works for emergencies. Roll back with the Deployments tab (code only; D1 is
   restored with Time Travel, see the runbook).

### Security

- Every answer carries `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy`,
  `Permissions-Policy` (camera and location for our own pages only) and HSTS (`next.config.ts`),
  and no `X-Powered-By`.
- **Content-Security-Policy** (`src/lib/csp.ts`, sent from `next.config.ts`): scripts only from
  the site itself (and Cloudflare's analytics), data only from the site, the map's tile server
  and the analytics, no plugins, no `<base>`, forms only to the site, and no framing. It allows
  inline scripts: a nonce would make every page render on each visit and lose the prerendered
  copies (`open-next.config.ts`). A map provider set with `NEXT_PUBLIC_MAP_STYLE_URL` is allowed
  automatically, but only its own origin: one whose tiles or fonts come from another host needs
  that host added to `connect-src`. `e2e/pwa/csp.spec.ts` opens every kind of page and fails on
  anything blocked; violations on the live site are logged as `[csp]`.
- `/robots.txt` keeps crawlers out of the consoles, the API and personal pages, and points to
  `/sitemap.xml` (the public pages). Both take the site's address from `BETTER_AUTH_URL`.
- Permissions are checked on the server for every action and endpoint, and the permission
  matrix test fails when one is added without a rule.
- Not done: a load test and an outside security review.

## Known limits

- The store loads the reports the user may see and filters in the browser. The public list is
  bounded (open reports plus 90 days, at most 1,000); the admin's list is not bounded by age.
  The `?bbox=` viewport filter exists on the API but the map doesn't use it yet.
- The dashboards and the statistics page count in SQL, but fall back to counting the loaded
  reports in the browser until the first answer arrives (same definitions, tested against each other).
- Google sign-in needs a Google OAuth client to be configured; there is no consent screen yet.
- Place search uses a small built-in list of Ulaanbaatar landmarks (no geocoding API).
- District is guessed from the nearest district centre, not real boundaries.
- Mongolian copy is a first draft and should be reviewed by a native editor.
