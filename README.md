# Business Search Collectors (PA + MA + MO + IN + AL)

Scrapes business records by searching sequential file/identification numbers
and saves the results to a shared backend. Five Chrome extensions:

- **PA** — https://file.dos.pa.gov/search/business (category `pa`)
- **MA** — https://corp.sec.state.ma.us/CorpWeb/CorpSearch/CorpSearch.aspx
  (category `ma`)
- **MO** — https://bsd.sos.mo.gov/BusinessEntity/BESearch.aspx?SearchType=0
  (category `mo`)
- **IN** — https://bsd.sos.in.gov/publicbusinesssearch (category `in`)
- **AL** — https://arc-sos.state.al.us/cgi/corpnumber.mbr/input (category `al`)

```
pa_business_search/
├── backend/        # Shared Node.js API backed by MongoDB
│   ├── server.js
│   ├── seed.js                    # imports existing data into MongoDB
│   ├── package.json
│   └── data/                      # seed data (semicolon-separated exports)
│       ├── pa-2026-06-08.txt
│       ├── ma-2026-06-08.txt
│       ├── mo-2026-06-08.txt
│       ├── in-2026-06-08.txt
│       └── al-2026-06-08.txt
├── frontend/       # PA Chrome extension (Manifest V3)
│   ├── manifest.json
│   ├── background.js          # relays saves to the backend
│   ├── content.js             # page automation loop
│   └── popup.html / popup.css / popup.js
├── frontend-ma/    # MA Chrome extension (same layout)
├── frontend-mo/    # MO Chrome extension (same layout)
├── frontend-in/    # IN Chrome extension (+ recaptcha.js checkbox helper)
└── frontend-al/    # AL Chrome extension (navigation-based search flow)
```

## How it works

1. You enter a starting number in the extension popup and press **Start**.
2. The content script fills the page's search field and submits:
   - **PA**: types into the search box and presses Enter; a hit is when the
     first result row's parenthesized file number (e.g. `1809 (4227868)`)
     exactly matches the searched number.
   - **MA**: selects the "Identification number" radio button, types the
     number zero-padded to 9 digits (e.g. `001977856`), and submits; a hit is
     when the Business Entity Summary's Identification Number matches. The
     entity name and the records-address (street, city, state, zip, country)
     are extracted from the summary.
   - **MO**: types the charter number — a letter prefix plus a 9-digit
     zero-padded number (e.g. `LC014734325`) — into the Business ID field and
     submits; a hit is when the first row of the results grid has a matching
     Charter No. Name, type, status, created date and registered agent are
     extracted from that row. Only the numeric part is incremented; the
     prefix (default `LC`) is kept.
   - **IN**: selects the "Business ID" radio button, types the 15-digit ID
     (e.g. `202606042007321`), waits for the reCAPTCHA to be solved (the
     bundled `recaptcha.js` auto-clicks the "I'm not a robot" checkbox inside
     Google's iframe — usually 5–10 s; image challenges must be solved by
     hand), then clicks Search. A hit is when the first row of the results
     grid has a matching Business ID; name, name type, entity type, principal
     office address (also split into street/city/state/zip), registered agent
     and status are extracted from that row.
   - **AL**: types the 9-digit entity ID (e.g. `001257725`) into the search
     box and clicks Search; the site NAVIGATES to a detail page, so the
     whole loop runs across page loads via persisted state. A hit is when
     the detail page's "Entity ID Number" (`001-257-725` → digits) matches.
     Name, entity type, status, formation date, place of formation,
     registered agent and the principal address (falling back to the
     registered office street address) are extracted, then it navigates
     back to the search page for the next ID.
3. On a hit, the data is POSTed to the backend with its category
   (`pa`/`ma`/`mo`/`in`/`al`). The backend skips records whose (category, fileNumber)
   already exists.
4. The number is incremented by 1 and the search repeats.
5. The run stops after **30 consecutive misses**. A hit resets the streak:
   e.g. start at N, hit at N+5, then nothing from N+6 through N+36 → stop.
   A hit at N+36 would extend the run until N+66, and so on.

State is persisted in `chrome.storage.local`, so the run survives page
reloads and the popup can be closed/reopened while it runs. This matters
especially for MA: the site is an ASP.NET WebForms app whose searches can
trigger full page reloads — the MA content script marks each search as
pending before submitting and evaluates the result after the page comes back.

## Setup

### 1. Start the backend

Requires a running MongoDB (default `mongodb://127.0.0.1:27017`, database
`pa_business_search`, collection `businesses`; override with `MONGO_URL` /
`MONGO_DB` env vars).

```bash
cd backend
npm install                              # installs the mongodb driver
node seed.js data/pa-2026-06-08.txt pa   # one-time imports of existing data
node seed.js data/ma-2026-06-08.txt ma
node seed.js data/mo-2026-06-08.txt mo
node seed.js data/in-2026-06-08.txt in
node seed.js data/al-2026-06-08.txt al
npm start                                # or: node server.js
```

Listens on `0.0.0.0:4123` — reachable at `http://148.230.90.86:4123`.
`seed.js` is safe to re-run: records whose (category, fileNumber) already
exist are skipped.

Endpoints:

| Method | Path              | Description                                              |
|--------|-------------------|----------------------------------------------------------|
| GET    | `/api/health`     | Health check + record counts per category                |
| GET    | `/api/businesses` | List records (`?category=pa`, `?limit=`, `?skip=`)       |
| POST   | `/api/businesses` | Save a record (skipped if category+fileNumber exists)    |

Data is stored in MongoDB with a unique index on `(category, fileNumber)`.
A POST without `category` defaults to `pa` (backward compatibility).

### 2. Load the extension

1. Open Chrome → `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** and select the `frontend/` (PA), `frontend-ma/`
   (MA), `frontend-mo/` (MO), `frontend-in/` (IN) and/or `frontend-al/` (AL)
   folder — they are independent extensions

### 3. Run it

1. Navigate to the search page:
   - PA: https://file.dos.pa.gov/search/business
   - MA: https://corp.sec.state.ma.us/CorpWeb/CorpSearch/CorpSearch.aspx
   - MO: https://bsd.sos.mo.gov/BusinessEntity/BESearch.aspx?SearchType=0
   - IN: https://bsd.sos.in.gov/publicbusinesssearch
   - AL: https://arc-sos.state.al.us/cgi/corpnumber.mbr/input
2. Click the matching extension icon
3. Enter a starting number (PA e.g. `4227868`, MA e.g. `001977856` — leading
   zeros optional, MO e.g. `LC014734325`, IN e.g. `202606042007321`,
   AL e.g. `001257725`) and
   press **Start**
4. Watch the live stats (current number, hits, saved, duplicates, miss
   streak) and the activity log. Press **Stop** anytime.

## Saved record shape

```json
{
  "fileNumber": "4227868",
  "name": "1809",
  "formerName": "",
  "initialFilingDate": "11/18/2013",
  "status": "Active",
  "entityType": "Domestic Limited Partnership (LP/LLLP)",
  "formedIn": "PENNSYLVANIA",
  "address": "1809 WASHINGTON ROAD, APOLLO, PA 15613",
  "searchedNumber": "4227868",
  "savedAt": "2026-06-11T12:00:00.000Z"
}
```

## Tuning

In `frontend/content.js`:

- `MAX_CONSECUTIVE_MISSES` — stop threshold (default `30`)
- `RESULT_TIMEOUT_MS` — max wait per search before counting a miss (default `20000`)
- `DELAY_BETWEEN_SEARCHES_MS` — pause between searches (default `1500`)

In `backend/server.js` (or via env): `PORT` (default `4123`). If you change
the port, also update `BACKEND_URL` in `frontend/background.js` and
`host_permissions` in `frontend/manifest.json`.
