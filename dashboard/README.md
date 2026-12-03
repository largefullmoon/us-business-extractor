# Business Data Dashboard

A React (Vite) admin dashboard for the multi-state business-scraper backend. It
runs on the **same backend and MongoDB** as the extensions — no separate DB.

From the dashboard you can:

- **Sign in** (username `admin`, password `admin123` — override with the
  `ADMIN_USER` / `ADMIN_PASS` env vars on the backend).
- See **KPIs** (total / live / disabled) and a **per-category** breakdown.
- **Browse & filter** records by category, status (live/disabled/all), saved-date
  range, free-text search, and a numeric/text **threshold** on
  `fileNumber` / `searchedNumber`.
- **Export CSV** of exactly what the current filter matches (so "export only the
  newest data" = filter to live + a from-date, then export).
- **Disable** (archive) or **Enable** records matching the current filter, with a
  confirmation step. Disabled records are hidden from exports but never deleted.

## How it's wired

- The backend (`../backend/server.js`) serves the **built** dashboard from
  `dashboard/dist/` at `/`, and exposes the admin API under `/api/*`:
  - `POST /api/login` → `{ token }`; send it as `Authorization: Bearer <token>`.
  - `GET  /api/admin/summary` — counts per category.
  - `GET  /api/admin/businesses?…` — filtered, paged, sorted list.
  - `GET  /api/admin/export?…` — filtered CSV.
  - `POST /api/admin/action` — `{ action:'disable'|'enable', …filter }`.
- The extensions' existing endpoints (`POST /api/businesses`, the popup
  `GET /api/businesses/export`) are unchanged and still work without auth.

## Build & run (production — served by the backend)

```bash
cd dashboard
npm install
npm run build        # → dashboard/dist/
# then (re)start the backend; it serves dist/ at http://<host>:4123/
cd ../backend && node server.js
```

Open `http://<backend-host>:4123/` and sign in. Because the SPA is same-origin
with the API, there are no CORS or token-URL issues.

> After changing dashboard source, re-run `npm run build`. The backend picks up
> `dist/` on the next request — no backend restart needed for front-end changes.

## Local development (hot reload)

```bash
cd dashboard
npm run dev          # http://localhost:5173  (proxies /api → 127.0.0.1:4123)
```

Set `API_TARGET` to point the dev proxy at a different backend, e.g.
`API_TARGET=http://148.230.90.86:4123 npm run dev`.
