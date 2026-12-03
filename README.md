# Business Search Collectors (PA + MA + MO + IN + AL + OH + MT + ID + TX + IL)

Scrapes business records by searching sequential file/identification numbers
and saves the results to a shared backend. Ten Chrome extensions:

- **PA** — https://file.dos.pa.gov/search/business (category `pa`)
- **MA** — https://corp.sec.state.ma.us/CorpWeb/CorpSearch/CorpSearch.aspx
  (category `ma`)
- **MO** — https://bsd.sos.mo.gov/BusinessEntity/BESearch.aspx?SearchType=0
  (category `mo`)
- **IN** — https://bsd.sos.in.gov/publicbusinesssearch (category `in`)
- **AL** — https://arc-sos.state.al.us/cgi/corpnumber.mbr/input (category `al`)
- **OH** — https://businesssearch.ohiosos.gov/#DocidDiv (category `oh`)
- **MT** — https://biz.sosmt.gov/search/business (category `mt`)
- **ID** — https://sosbiz.idaho.gov/search/business (category `id`)
- **TX** — https://comptroller.texas.gov/taxes/franchise/account-status/search
  (category `tx`, API-only)
- **IL** — https://apps.ilsos.gov/businessentitysearch/ (category `il`, browser/DOM)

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
├── frontend-al/    # AL Chrome extension (navigation-based search flow)
├── frontend-oh/    # OH Chrome extension (DataTables + details modal; + API method)
├── frontend-mt/    # MT Chrome extension (same platform as PA: Page + API methods)
├── frontend-id/    # ID Chrome extension (same platform as PA: Page + API methods)
├── frontend-tx/    # TX Chrome extension (API-only: franchise-tax account lookup)
└── frontend-il/    # IL Chrome extension (browser/DOM: search → results → detail page)
```

## How it works

1. You enter a starting number in the extension popup and press **Start**.
2. The content script fills the page's search field and submits:
   - **PA**: pick a **scrape method** in the popup:
     - *Page* — types into the search box and presses Enter, then reads the
       rendered results table.
     - *API* — calls the site's own JSON endpoint directly
       (`POST https://file.dos.pa.gov/api/Records/businesssearch` with
       `{"SEARCH_VALUE":"…","SEARCH_FILTER_TYPE_ID":"1","FILING_TYPE_ID":"",`
       `"STATUS_ID":"","FILING_DATE":{"start":null,"end":null}}`). The request
       is same-origin (the content script runs on file.dos.pa.gov), so there is
       no CORS issue and no page interaction — much faster. It runs at
       ~0.6 s/search and takes a 20 s breather every 10 searches to avoid
       rate-limiting.

     Either way a hit is when the returned record's parenthesized file number
     (e.g. `1809 (4227868)`) exactly matches the searched number.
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
   - **OH**: offers two **scrape methods**. *Page* drives the entity-number
     search, reads the DataTable's first row and opens the SHOW DETAILS modal
     for the address/agent. *API* calls OH's JSON endpoint directly
     (`GET https://businesssearchapi.ohiosos.gov/CI_<entity>`); that host
     differs from the page's, so the request is cross-origin and is made by the
     background worker (host_permissions bypasses CORS) — much faster, but
     without the modal-only address/agent fields. A hit is when the returned
     `charter_num` equals the searched entity number; name, entity type, status
     and effective date are extracted. Both methods keep the 30-miss stop.
   - **MT**: same platform as PA, so it offers the same two **scrape methods**
     (*Page* and *API*, `POST https://biz.sosmt.gov/api/Records/businesssearch`
     with `QUERY_TYPE_ID 1010`). Filing numbers are a letter prefix plus digits
     (e.g. `C1646500`); only the numeric part is incremented and the prefix +
     digit width are preserved (`C1600000` → `C1600001`). A hit is when the
     first row's filing number equals the searched one. Name, entity type,
     status, registration date and registered agent are extracted. Like PA it
     has **no miss limit** and the same "An error has occurred." back-off.
   - **ID**: same platform as PA/MT — both **scrape methods** (*Page* and
     *API*, `POST https://sosbiz.idaho.gov/api/Records/businesssearch`). File
     numbers are plain digits (e.g. `600000`) incremented by 1. A hit is when
     the first row's file number equals the searched one. Name, entity type,
     status, filing date and registered agent are extracted. In **API** mode a
     hit also triggers a second same-origin call
     (`GET /api/FilingDetail/business/<rowId>/false`) for the full filing
     drawer — principal/mailing address, initial filing date, AR due date,
     registered agent, formed-in and term — mapped to the standard columns
     (principal address → street/city/state/zip) with the rest kept in `raw`.
     Like PA it has **no miss limit** and the same "An error has occurred."
     back-off.
   - **TX**: **API-only** (no page scraping). Looks up Taxpayer IDs one by one
     via `GET https://comptroller.texas.gov/data-search/franchise-tax/<id>`
     (same origin as the page, so no CORS). A hit is when the response is
     `{ success: true, data: { taxpayerId: <id>, … } }`; name, mailing address,
     right-to-transact status, SOS registration date and registered agent are
     mapped to the standard columns, and the **full payload is stored in a
     `raw` field** so TX-specific data (feiNumber, sosFileNumber, taxId,
     officerInfo, …) is preserved. No miss limit (Taxpayer IDs are sparse);
     an API error backs off 20 s and retries the same id.
   - **IL**: **browser/DOM** (drives the real page across navigations). On the
     search page it selects the "File Number" radio, types the number into
     `#searchValue` and clicks Submit → the RESULTS page loads; it reads the
     first row and clicks the row's "#getDetails" link → the DETAIL page loads;
     it reads the `.display-details` grid (Principal Address, Agent Information,
     Status, Org. Date, Type of LLC, …), saves the record, then navigates back
     to the search page for the next number. Because each step is a real
     navigation, it runs as a state machine driven by persisted state, with a
     **≥5s pause on every page** before acting. No miss limit. The full detail
     grid is kept in `raw`.
3. On a hit, the data is POSTed to the backend with its category
   (`pa`/`ma`/`mo`/`in`/`al`/`oh`/`mt`/`id`/`tx`/`il`). The backend skips
   records whose (category, fileNumber) already exists. An optional `raw` field
   (sent by TX, IL, MT, and ID) preserves the complete source payload
   alongside the standard columns.
4. The number is incremented by 1 and the search repeats.
5. MA/MO/IN/AL/OH stop after **30 consecutive misses**. A hit resets the
   streak: e.g. start at N, hit at N+5, then nothing from N+6 through N+36 →
   stop. A hit at N+36 would extend the run until N+66, and so on.
   **PA, MT and ID have no miss limit** — they recognise misses instantly from
   the page's "No results were found for &lt;value&gt;" placeholder (or directly
   from the API response) and keep running until you press **Stop**.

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
node seed.js data/oh-2026-06-11.txt oh
node seed.js data/IL-2026-06-16.txt il
npm start                                # or: node server.js
```

Listens on `0.0.0.0:4123` — reachable at `http://148.230.90.86:4123`.
`seed.js` is safe to re-run: records whose (category, fileNumber) already
exist are skipped.

Endpoints:

| Method | Path                     | Description                                              |
|--------|--------------------------|----------------------------------------------------------|
| GET    | `/api/health`            | Health check + record counts per category                |
| GET    | `/api/businesses`        | List records (`?category=pa`, `?limit=`, `?skip=`)       |
| GET    | `/api/businesses/export` | Download records as CSV (`?category=pa`; omit for all)   |
| POST   | `/api/businesses`        | Save a record (skipped if category+fileNumber exists)    |

Data is stored in MongoDB with a unique index on `(category, fileNumber)`.
A POST without `category` defaults to `pa` (backward compatibility).

### 2. Load the extension

1. Open Chrome → `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** and select the `frontend/` (PA), `frontend-ma/`
   (MA), `frontend-mo/` (MO), `frontend-in/` (IN), `frontend-al/` (AL),
   `frontend-oh/` (OH), `frontend-mt/` (MT), `frontend-id/` (ID),
   `frontend-tx/` (TX) and/or `frontend-il/` (IL) folder — they are
   independent extensions

### 3. Run it

1. Navigate to the search page:
   - PA: https://file.dos.pa.gov/search/business
   - MA: https://corp.sec.state.ma.us/CorpWeb/CorpSearch/CorpSearch.aspx
   - MO: https://bsd.sos.mo.gov/BusinessEntity/BESearch.aspx?SearchType=0
   - IN: https://bsd.sos.in.gov/publicbusinesssearch
   - AL: https://arc-sos.state.al.us/cgi/corpnumber.mbr/input
   - OH: https://businesssearch.ohiosos.gov/#DocidDiv
   - MT: https://biz.sosmt.gov/search/business
   - ID: https://sosbiz.idaho.gov/search/business
   - TX: https://comptroller.texas.gov/taxes/franchise/account-status/search
   - IL: https://apps.ilsos.gov/businessentitysearch/
2. Click the matching extension icon
3. Enter a starting number (PA e.g. `4227868`, MA e.g. `001977856` — leading
   zeros optional, MO e.g. `LC014734325`, IN e.g. `202606042007321`,
   AL e.g. `001257725`, OH e.g. `5583876`, MT e.g. `C1600000`,
   ID e.g. `600000`, TX e.g. `11138863441`, IL e.g. `18192552`) and press
   **Start**. PA, MT, ID and OH let you pick a **scrape method** (Page or API)
   before starting; TX is API-only; IL is browser/DOM (navigates the real page).
4. Watch the live stats (current number, hits, saved, duplicates, miss
   streak) and the activity log. Press **Stop** anytime.
5. Press **Export CSV** to download every record saved under that
   extension's state as a `.csv` file (e.g. `mo-businesses-2026-06-12.csv`).
   The CSV is built by the backend (`GET /api/businesses/export`), so the
   button works from any tab and always reflects the full collection.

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

- `RESULT_TIMEOUT_MS` — max wait per Page-method search before counting a miss (default `20000`)
- `DELAY_BETWEEN_SEARCHES_MS` — pause between Page-method searches
- `ERROR_PAUSE_MS` — back-off after the site's "An error has occurred." page,
  then retry the same number (default `320000` = 320 s)
- API method: `API_DELAY_MS` (normal pause, default `600`),
  `API_LONG_DELAY_MS` (longer breather, default `20000`) taken every
  `API_LONG_DELAY_EVERY` searches (default `10`), and `API_FETCH_TIMEOUT_MS`
  (per-request timeout, default `15000`)

In `backend/server.js` (or via env): `PORT` (default `4123`). If you change
the port, also update `BACKEND_URL` in `frontend/background.js` and
`host_permissions` in `frontend/manifest.json`.

## Automatic weekday start (added 2026-10-15)

Every collector extension starts itself on weekdays at six US-Eastern times:
**00:10, 00:20, 00:30, 00:40, 00:50 and 01:00**. Weekends are skipped.

The six slots are retries, not six runs. The first slot that succeeds marks the
day done and the rest skip. If a start fails (no network, site down, tab not
open, backend unreachable) the next slot tries again, so a bad 00:10 still gets
rescued by 00:40.

A run **already in progress is stopped and restarted** from the current resume
point, because a run left over from a previous day is working from an old
starting number.

The starting number is not typed in any more: the extension asks the backend
(`GET /api/next-number?category=<cat>`) for one past the highest number already
saved. Digit width and any letter prefix are preserved, and Montana's C/D/E
series are tracked separately.

Before starting, the page is **hard-reloaded** (cache bypassed) so the run
begins on a fresh document — with one exception:

> **Tennessee is never refreshed.** Its detail endpoint needs a `widgetConfig`
> token and a CSRF token that are minted per rendered page. A reload re-mints
> them, so TN is started on the page as it stands and carries the tokens from
> the previous run (empty values make the content script auto-detect them).

Implementation: `autostart.js` is copied into each extension and wired up at
the bottom of its `background.js`. It needs the `alarms` and `tabs`
permissions. The alarms are one-shot and re-armed after each fire so the
US-Eastern time stays correct across daylight-saving changes.

Popup/debug messages: `AUTOSTART_STATUS` returns the stored state and the next
scheduled fire per slot; `AUTOSTART_RUN_NOW` triggers an attempt immediately,
ignoring the once-a-day guard.

## Indiana collector rebuilt for inbiz.in.gov (2026-11-05)

`frontend-in/` now targets the new site, inbiz.in.gov (the old bsd.sos.in.gov
version, including its reCAPTCHA auto-click script, is kept in
`backup/frontend-in-bsd-site-2026-11-05/`). Category stays `in`; IDs are the
same 15-digit Business IDs.

Page-driven, one page load per ID: the run opens
`https://inbiz.in.gov/business-search/details/<id>`, waits for the site's own
app to render the record, reads it, saves it, and opens the next ID. It never
calls the site's API and never touches reCAPTCHA.

- Hit: the page renders Business Information. The site looks a business up by
  the trailing sequence number, not the full ID (opening details/202610232050073
  shows Business ID 202610252050073), so the rendered record is accepted and
  saved under the real Business ID it shows; the opened ID is kept as
  searchedNumber. Adding 1 therefore walks the sequence across filing dates.
- "There was an error loading business details" is shown both for a missing ID
  and for a temporary failure, so it is retried once, then counted as a miss.
- Nothing rendered within 45 s: reloaded up to twice, then skipped (counted as
  a miss) so the run cannot stall on one ID.
- Parsing reads every `mds-readonly-grid` label/value pair grouped by section
  heading (Business Information, Principal Office Address, Registered Agent
  Information, ...) plus tables (Governing Person), so it does not depend on
  field order.
- Only the tab the run was started in is driven.
- Pacing (2026-11-06): 5 s between business entities (also before a retry).
- CloudFront "403 ERROR — Request blocked" page: pause 3 minutes (the pause is
  stored, so reloads keep counting down from the same deadline), then a
  cache-bypassing hard refresh via the background worker, then the same ID.
- "Verification failed. Reloading the page...": no pause and no miss — the
  site reloads itself and the run retries the same ID on the fresh page. If
  the site hasn't reloaded within 30 s, the extension reloads it.
- Route between businesses (2026-11-06): details page -> wait 5 s -> main
  search page (https://inbiz.in.gov/business-search) -> wait 5 s -> next
  details page. Retries, the 403 pause and verification reloads stay on the
  same details page.

## Indiana assisted collector (2026-11-06)

`frontend-in-assisted/` is a separate extension for inbiz.in.gov in which the
person does the browsing and the extension only copies. It never navigates,
clicks, scrolls or reloads anything by itself.

- Any business details page the person opens is read with the same parser as
  `frontend-in/` and saved once (category `in`, same backend).
- A corner panel shows Saved / Already stored / Business not found and a plain
  "Next: <id+1>" link for the person to click. Verification-failed and
  CloudFront 403 pages are reported, with no Next link and no retry.
- Popup: on/off switch, counters (saved, dupes, not found, miss streak),
  "Open a Business ID" (opens it on the person's click), Export CSV.
- No scheduler / auto-start. The automatic `frontend-in/` is unchanged; both
  can be installed, but don't start an automatic run while browsing assisted.
- Update (2026-11-06, supersedes the verification and gap notes above):
  - "Verification failed": go to the main search page, pause 1 minute,
    hard-refresh, then open the same ID again. A reload that lands back on a
    details page mid-pause is sent to the main page to finish the pause.
  - Wait on the main search page before the next details page: 20 s (fixed).
    Full cycle per ID: details -> 5 s -> main page -> 20 s -> next details.
  - Not done on purpose: randomized delays and clicking page elements to look
    human to reCAPTCHA. Those disguise automated traffic; see assisted mode.

## Indiana search-form collector (2026-11-06)

`frontend-in-form/` drives inbiz.in.gov through its own search form (separate
from `frontend-in/`, which opens details URLs directly, and
`frontend-in-assisted/`, where the person browses):

1. Main page: open the "Search Type" ng-select, choose "Business ID", enter the
   ID in #search-value (set in one step with an input event), click Search.
2. "No Records Found." -> miss, next ID on the same page. Results table ->
   click the row's Business ID link (exact ID preferred, else the first row).
3. Details: same parser as frontend-in, save, click "Return to Search".

Pacing is fixed: 3 s between actions and a 20 s pause after every 3 searches.
Verification failed -> main page, 1 min pause, hard refresh, same ID.
CloudFront 403 -> 3 min pause, hard refresh, same ID. 30-miss stop.
No auto-start (frontend-in owns the schedule). Deliberately not done:
keystroke-by-keystroke typing and randomized delays.

## Illinois collector fix (2026-11-06)

`frontend-il/` (page mode) repeated the same File Number after every reload:
each step updated the run's position and then clicked Submit / the entity
link / went back to search WITHOUT waiting for chrome.storage to finish
writing, so the page could unload first and the next page resumed from the
old number. Fixed by awaiting every save before any navigation. Also:
- stays in one tab (the per-item new-tab + close-old-tab hand-off is gone);
  after each item it returns to the main search page in the same tab,
- 3 s before each step (was 10 s), including between choosing File Number,
  entering the number and clicking Submit,
- CAPTCHA pages still pause the run until the person solves them.
Previous version: backup/frontend-il-before-fix-2026-11-06/.

## Maryland collector update (2026-11-09)

`frontend-md/` timing and navigation:
- 3 s before each step: choose "Department ID", enter the ID, click Search,
  click the business name, read the details page.
- 5 s after each business (found or not), plus a 20 s pause after every 3
  businesses (count kept across page loads).
- Details opened in the same tab: save, then click the page's "New Search"
  link (falls back to loading /BusinessExpress/EntitySearch). Details opened
  in a new tab still work as before (save, report back, close).
Previous content.js: backup/frontend-md-content-2026-11-09.js.
- Update (2026-11-09, supersedes the route/pacing notes above for frontend-in):
  details page only — 15 s after each result, the next details page opens
  directly (no main-page visit). Errors never stop the run: an ID that never
  loads is retried, then skipped, and does not count toward the 30-miss limit
  (only a real "Business not found" does). "Verification failed" or the API's
  "reCAPTCHA check failed (low score)" pause on the main page — 1 min, then
  2, 4, 8, capped at 15 min while rejections continue in a row; back to 1 min
  after the next success — then hard refresh and resume the same ID.
  Previous content.js: backup/frontend-in-content-2026-11-09.js.
- Update (2026-11-09, final — supersedes all frontend-in pacing/pause notes
  above): details pages only, 15 s between them. A record is saved; "Business
  not found" adds to the miss streak (stop at 30 in a row); ANY other outcome
  (verification failed, 403, load error, nothing shown) waits 15 s and retries
  the same ID with no limit — IDs are never skipped. No pauses, no backoff, no
  main-page visits. Previous version: backup/frontend-in-content-2026-11-09-backoff.js.

## Maryland site redesign (2026-11-16)

Business Express was restyled (USWDS). `frontend-md/` changes:
- Search button: the submit button inside the Department ID `.usa-form-group`
  (the page now has one Search button per search type; `#deptIDInputBlk` is gone).
- Not found: `.usa-alert__text` "We could not find a business with that Department ID…".
- Results: `#entitySearchResults > li` (name in <strong>, ID in <small>), opened
  via the "View business" button's `onclick="GoToBusiness('W…', 0, true)"`.
  Old table/notice markup still recognised as a fallback.
- The old markup no longer matched, so every search was read as "no result yet"
  and the same ID was searched again forever — that was the loop.
- Details page: fields are found by label text (dt/dd, th/td, or label + next
  element; info-icon links and hidden helper text skipped), so it reads both
  the old fp_formItem layout and a restyled one.
Previous content.js: backup/frontend-md-content-2026-11-16.js.

## Indiana removed from daily email (2026-11-16)

MAIL_CATEGORIES is now `oh,mo,tn,ma,tx,mt,id,pa,ca,md` (10 sites). The `in` extensions still save records to the dashboard; they are just not emailed. Backup of the unit: `backup/business-backend.service.2026-11-16`.

## frontend-ca-false: business name via search (2026-11-16)

FilingDetail has no business name. After reading the B-number from CERT_BUTTON_REDIRECTS_TO, the extension now POSTs it to `/api/Records/businesssearch` (same payload as frontend-ca) and takes the name from the row whose TITLE "(Bxxxx)" matches. A 429/error on that search pauses and retries the same id; no matching row → the record is NOT saved (changed same day at user request). Backup: `backup/frontend-ca-false-content-2026-11-16.js`.

## Montana: x-mt-att header, Page method reads the site's own responses (2026-11-17)

The MT site now adds an `x-mt-att` attestation header (computed by its own page code, changes per request) to `/api/Records/businesssearch` and `/api/FilingDetail/business/<id>/false`. The extension does not reproduce that token, so the **API method is rejected**; use the **Page method** (also what autostart uses).

Page method now: types the filing number + Enter as before; `page-hook.js` (MAIN world, document_start) passes a read-only copy of the app's own search/detail JSON responses to content.js. Exact match in the search response → click the result row so the app loads the detail drawer → address / agent / status / registration date merged from DRAWER_DETAIL_LIST (detail clicked up to 2x, else saved with row data) → drawer closed. Non-200 search response → existing 5-min pause + retry same number. DOM-only reading remains as a fallback. API method headers updated to Accept */* + Authorization undefined. Backup: `backup/frontend-mt-2026-11-17/`.

## Montana Page method: fully browser-based (2026-11-17, later)

Page method reads everything from the rendered page: type number → 3 s → click `button.search-button` → wait for result → hit row `(C…)` exact match → 3 s → click `td .interactive-cell-button` → read `.drawer-inner-wrapper table.details-list` (td.label / td.value) once the drawer title names the number → 3 s → click `.close-button` → 3 s. Miss = `.empty-placeholder-wrapper` "No results were found for "<number>"". 15 s between items; 2-minute rest after every 5 items (persisted, survives reload). Error box or a 4xx/5xx response (seen by page-hook.js, passive) → 5-min pause, retry same number. No answer within 30 s → treated as error (retry).

## Montana: "Search filter" method (2026-11-20)

Third popup option. Inputs: Search value (SEARCH_VALUE), Filing type ID (FILING_TYPE_ID), Filing date from (FILING_DATE.start, sent as MM/DD/YYYY; end null). QUERY_TYPE_ID "1011". Runs ONE `POST /api/Records/businesssearch`, keeps every row (sorted by SORT_INDEX) in state, then one `GET /api/FilingDetail/business/<row.ID>/false` per row; record = search row + detail drawer. Pacing: 1 minute between API calls, failed call retried after 4 minutes (same row, never skipped), 2-minute rest after every 10 API calls. Queue + position + pauses persist, so a reload resumes. Saved with searchedNumber "filter" so they do not move the backend resume point used by the number-by-number runs. Direct API requests carry no x-mt-att token; if the site rejects them, every call will fail and retry.

## MT search filter: skip businesses already in the database (2026-11-25)

Before each detail call the extension asks the backend `GET /api/exists?category=mt&fileNumber=C…` (new route; live OR archived counts as existing). Existing → skipped with no MT request and no wait. The 1-minute delay / 2-minute rest per 10 calls / 4-minute retry count only requests to biz.sosmt.gov; backend calls are not paced. If the backend check fails, the detail is fetched anyway (the save still dedupes). Backups: `backup/server-2026-11-25.js`, `backup/frontend-mt-2026-11-17/*-before-exists*`.
