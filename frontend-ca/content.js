/**
 * Content script for https://bizfileonline.sos.ca.gov/search/business
 *
 * California SOS (bizfile) business lookup. API-ONLY — no page scraping and no
 * login/auth required. The content script runs on bizfileonline.sos.ca.gov and
 * calls the site's own JSON endpoints on the SAME origin (no CORS):
 *
 *   1. Search by file number (B-number):
 *        POST /api/Records/businesssearch
 *        body: { SEARCH_VALUE: "<B-number>", SEARCH_TYPE_ID: "1", … }
 *        → { rows: { "<internalId>": { TITLE:["Name (Bxxxx)"], ID, FILING_DATE,
 *              STATUS, ENTITY_TYPE, FORMED_IN, AGENT, STANDING, … } }, … }
 *        (no entity → rows is empty {})
 *   2. Fetch the full record by internal ID:
 *        GET /api/FilingDetail/business/<internalId>/false
 *        → { DRAWER_DETAIL_LIST: [ { LABEL, VALUE }, … ] }
 *
 * Automation loop:
 *   1. Receives a starting file number from the popup (e.g. B20260400060).
 *   2. Searches it; the matching row (its parenthetical B-number equals the
 *      query) gives the internal ID.
 *   3. Fetches the detail by internal ID, maps it to the backend record shape
 *      (+ raw payload), and saves it (category "ca").
 *   4. The numeric tail is incremented by 1 (the "B" prefix and width are
 *      preserved) and the search repeats. No miss limit — runs until Stop. An
 *      API error backs off and retries the SAME number (never skips/miscounts).
 *
 * State is persisted in chrome.storage.local so a manual reload is survivable.
 */

(() => {
  if (window.__caCollectorLoaded) return; // guard against double-injection
  window.__caCollectorLoaded = true;

  const STORAGE_KEY = 'caCollectorState';
  const ORIGIN = 'https://bizfileonline.sos.ca.gov';
  const SEARCH_URL = `${ORIGIN}/api/Records/businesssearch`;
  const DETAIL_URL = (id) => `${ORIGIN}/api/FilingDetail/business/${encodeURIComponent(id)}/false`;

  // Request headers matched EXACTLY to the site's own app requests. The backend
  // returns 403 when the header profile differs (it treats the axios-style
  // Accept value "application/json, text/plain, star/star" plus a missing
  // Authorization header as a bot):
  //   - Accept must be the fetch default "star/star", not the axios signature.
  //   - Authorization is literally the string "undefined" (the app sets it from
  //     an undefined token variable); the header must be present.
  // The request otherwise rides the page's own Chrome network stack (same TLS,
  // cookies, UA), so matching these two headers makes it identical to the app's.
  const API_HEADERS = {
    Accept: '*/*',
    'Content-Type': 'application/json',
    Authorization: 'undefined',
  };

  const FETCH_TIMEOUT_MS = 15000; // abort a single request after this long → treated as an error
  const DEFAULT_DELAY_SECONDS = 10; // pause between searches (set from the popup) — paces us under the rate limit
  const MAX_DELAY_SECONDS = 300; // clamp the user-entered value
  const DEFAULT_RETRY_MINUTES = 60; // wait this long on 429 / any error, then retry the SAME id (site can block ~1h)
  const MAX_RETRY_MINUTES = 180; // clamp the user-entered value to something sane
  const PAUSE_TICK_MS = 15000; // while paused, re-check Stop / refresh the countdown this often
  const DEFAULT_BATCH_SIZE = 35; // after this many collected records, take a longer rest
  const MAX_BATCH_SIZE = 5000; // clamp the user-entered value
  const DEFAULT_BATCH_BREAK_MINUTES = 15; // rest this long between batches
  const MAX_BATCH_BREAK_MINUTES = 180; // clamp the user-entered value

  /** The search payload template. SEARCH_VALUE is filled per query. */
  const searchPayload = (value) => ({
    SEARCH_VALUE: value,
    SEARCH_FILTER_TYPE_ID: '0',
    SEARCH_TYPE_ID: '1',
    FILING_TYPE_ID: '',
    STATUS_ID: '',
    FILING_DATE: { start: null, end: null },
    CORPORATION_BANKRUPTCY_YN: false,
    CORPORATION_LEGAL_PROCEEDINGS_YN: false,
    OFFICER_OBJECT: { FIRST_NAME: '', MIDDLE_NAME: '', LAST_NAME: '' },
    NUMBER_OF_FEMALE_DIRECTORS: '99',
    NUMBER_OF_UNDERREPRESENTED_DIRECTORS: '99',
    COMPENSATION_FROM: '',
    COMPENSATION_TO: '',
    SHARES_YN: false,
    OPTIONS_YN: false,
    BANKRUPTCY_YN: false,
    FRAUD_YN: false,
    LOANS_YN: false,
    AUDITOR_NAME: '',
  });

  const defaultState = () => ({
    running: false,
    prefix: 'B', // non-digit prefix of the file number, preserved across increments
    numLength: 11, // width of the numeric tail, preserved (incl. leading zeros)
    baseNumber: null, // numeric tail as an integer
    currentNumber: null, // numeric tail as an integer; padded + prefixed when searched
    currentDisplay: null, // full file number string for the current id (for the popup)
    delaySeconds: DEFAULT_DELAY_SECONDS, // pause between searches — set from the popup
    retryMinutes: DEFAULT_RETRY_MINUTES, // wait (minutes) before retrying a 429/error — set from the popup
    batchSize: DEFAULT_BATCH_SIZE, // collected records per batch before a rest — set from the popup
    batchBreakMinutes: DEFAULT_BATCH_BREAK_MINUTES, // rest length between batches — set from the popup
    batchCount: 0, // records collected since the last batch rest
    pausedUntil: null, // epoch ms until which we're waiting out a pause (rate-limit / error / batch rest)
    pauseReason: '', // label shown by the popup while paused
    missStreak: 0,
    found: 0,
    saved: 0,
    duplicates: 0,
    errors: 0,
    lastMessage: 'Idle',
    finishedReason: null,
    processed: 0, // completed searches this run (drives the every-N long pause)
  });

  let state = defaultState();
  let loopToken = 0; // incremented on stop so an in-flight loop exits

  /** Full file number for a numeric tail value: prefix + zero-padded digits. */
  const fileNo = (n) => `${state.prefix}${String(n).padStart(state.numLength, '0')}`;

  /** The user-set retry wait, clamped to a sane range. */
  const clampMinutes = (m) => {
    const n = Number(m);
    return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_RETRY_MINUTES) : DEFAULT_RETRY_MINUTES;
  };
  const retryMs = () => clampMinutes(state.retryMinutes) * 60000;

  /** The user-set pause between searches (seconds), clamped. */
  const clampSeconds = (s) => {
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_DELAY_SECONDS) : DEFAULT_DELAY_SECONDS;
  };
  const delayMs = () => clampSeconds(state.delaySeconds) * 1000;

  /** The user-set batch size (records per rest), clamped. */
  const clampBatch = (n) => {
    const v = Number(n);
    return Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), MAX_BATCH_SIZE) : DEFAULT_BATCH_SIZE;
  };
  /** The user-set batch rest length (minutes), clamped. */
  const clampBreak = (m) => {
    const v = Number(m);
    return Number.isFinite(v) && v > 0 ? Math.min(v, MAX_BATCH_BREAK_MINUTES) : DEFAULT_BATCH_BREAK_MINUTES;
  };
  const batchBreakMs = () => clampBreak(state.batchBreakMinutes) * 60000;

  // ---------- messaging with popup ----------

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message) return;
    switch (message.type) {
      case 'START':
        startRun(message.baseNumber, message.retryMinutes, message.delaySeconds, message.batchSize, message.batchBreakMinutes);
        sendResponse({ ok: true, state });
        break;
      case 'STOP':
        stopRun('Stopped by user');
        sendResponse({ ok: true, state });
        break;
      case 'GET_STATUS':
        sendResponse({ ok: true, state });
        break;
    }
  });

  function broadcast(logLine) {
    chrome.storage.local.set({ [STORAGE_KEY]: state });
    chrome.runtime.sendMessage({ type: 'PROGRESS', state, logLine }).catch(() => {});
  }

  // ---------- run control ----------

  function startRun(rawBase, retryMinutes, delaySeconds, batchSize, batchBreakMinutes) {
    if (state.running) return;
    const parsed = parseFileNumber(rawBase);
    if (!parsed) {
      state.lastMessage = 'Invalid start number';
      broadcast('Invalid file number (expected something like B20260400060)');
      return;
    }
    state = defaultState();
    state.running = true;
    state.retryMinutes = clampMinutes(retryMinutes);
    state.delaySeconds = clampSeconds(delaySeconds);
    state.batchSize = clampBatch(batchSize);
    state.batchBreakMinutes = clampBreak(batchBreakMinutes);
    state.prefix = parsed.prefix;
    state.numLength = parsed.width;
    state.baseNumber = parsed.value;
    state.currentNumber = parsed.value;
    state.currentDisplay = fileNo(parsed.value);
    state.lastMessage = `Starting at ${state.currentDisplay}`;
    broadcast(`Run started at ${state.currentDisplay}`);
    runLoop(++loopToken);
  }

  function stopRun(reason) {
    if (!state.running) return;
    loopToken++;
    state.running = false;
    state.finishedReason = reason;
    state.lastMessage = reason;
    broadcast(reason);
  }

  /**
   * Splits an entered file number into a non-digit prefix + numeric tail.
   * "B20260400060" → { prefix: 'B', value: 20260400060, width: 11 }.
   * Returns null when there is no trailing number.
   */
  function parseFileNumber(raw) {
    const s = String(raw ?? '').trim().toUpperCase().replace(/\s+/g, '');
    const m = s.match(/^([A-Z]*)(\d+)$/);
    if (!m) return null;
    const value = Number(m[2]);
    if (!Number.isSafeInteger(value) || value <= 0) return null;
    return { prefix: m[1], value, width: m[2].length };
  }

  async function runLoop(token) {
    // No miss limit: the run continues until stopped from the popup.
    while (state.running && token === loopToken) {
      // Resume an in-progress pause (e.g. after a page reload mid-wait).
      if (state.pausedUntil && Date.now() < state.pausedUntil) {
        if (!(await waitOutPause(token))) return;
      }
      state.pausedUntil = null;

      const query = fileNo(state.currentNumber);
      state.currentDisplay = query;
      state.lastMessage = `Searching ${query} (miss streak ${state.missStreak})`;
      broadcast(`Searching ${query}…`);

      let outcome = null;
      try {
        outcome = await searchViaApi(query);
      } catch (err) {
        broadcast(`Error on ${query}: ${err.message}`);
        outcome = 'error';
      }

      if (token !== loopToken) return; // stopped while waiting

      if (outcome === 'ratelimit' || outcome === 'error') {
        // 429 Too Many Requests, or any other network/HTTP/parse failure — pause
        // the configured time and retry the SAME number. Never skipped. The wait
        // ticks so Stop stays responsive and survives a page reload.
        state.errors++;
        const why = outcome === 'ratelimit' ? '429 Too Many Requests' : 'API error';
        state.pauseReason = why;
        state.pausedUntil = Date.now() + retryMs();
        broadcast(
          `${why} on ${query} — pausing ${clampMinutes(state.retryMinutes)} min, then retrying (not skipped)`
        );
        if (!(await waitOutPause(token))) return;
        state.pausedUntil = null;
        continue; // retry the SAME number
      }

      if (outcome) {
        state.missStreak = 0;
        state.found++;
        state.batchCount++; // count collected records ("data") toward the batch rest
        await saveRow(outcome, query);
      } else {
        state.missStreak++;
        broadcast(`No entity for ${query} (streak ${state.missStreak})`);
      }

      state.currentNumber++;
      state.processed++;
      broadcast(null);

      // Batch rest: after every batchSize collected records (35, 70, 105, …),
      // pause batchBreakMinutes before continuing. Stop-responsive + reload-safe.
      const batchSize = clampBatch(state.batchSize);
      if (state.batchCount >= batchSize) {
        state.batchCount = 0;
        state.pauseReason = `Collected ${batchSize} records — batch rest`;
        state.pausedUntil = Date.now() + batchBreakMs();
        broadcast(
          `Collected ${batchSize} records — resting ${clampBreak(state.batchBreakMinutes)} min before continuing…`
        );
        if (!(await waitOutPause(token))) return;
        state.pausedUntil = null;
        continue; // the batch rest replaces the short inter-call delay
      }

      await sleep(delayMs()); // flat pause between searches (default 10s) → stays under the rate limit
    }
  }

  /**
   * Sleeps until state.pausedUntil in short ticks so Stop stays responsive and
   * the popup shows a live countdown. The deadline is persisted, so a reload
   * mid-pause resumes the remaining wait. Returns false if the run was stopped
   * (or superseded) while waiting.
   */
  async function waitOutPause(token) {
    while (
      state.running &&
      token === loopToken &&
      state.pausedUntil &&
      Date.now() < state.pausedUntil
    ) {
      const remaining = state.pausedUntil - Date.now();
      state.lastMessage = `${state.pauseReason || 'Paused'} — resuming in ${formatDuration(remaining)}`;
      broadcast(null);
      await sleep(Math.min(remaining, PAUSE_TICK_MS));
    }
    return state.running && token === loopToken;
  }

  function formatDuration(ms) {
    const totalSec = Math.max(0, Math.round(ms / 1000));
    if (totalSec < 60) return `${totalSec}s`;
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return s ? `${m}m ${s}s` : `${m}m`;
  }

  async function saveRow(row, query) {
    const payload = { ...row, category: 'ca', searchedNumber: query };
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'SAVE_BUSINESS', payload });
      if (resp && resp.ok) {
        if (resp.duplicate) {
          state.duplicates++;
          broadcast(`Hit ${query}: "${row.name}" — already in backend, skipped`);
        } else {
          state.saved++;
          broadcast(`Hit ${query}: "${row.name}" — saved`);
        }
      } else {
        state.errors++;
        broadcast(`Hit ${query}: "${row.name}" — backend error: ${resp && resp.error}`);
      }
    } catch (err) {
      state.errors++;
      broadcast(`Hit ${query}: backend unreachable (${err.message})`);
    }
  }

  // ---------- API methods ----------

  /**
   * Two-step lookup. `query` is the full file number (e.g. B20260400060).
   * Returns:
   *   - a record object → an entity whose B-number equals the query (hit)
   *   - null            → no such entity (miss, skip)
   *   - 'error'         → network/timeout/HTTP failure → back off, retry same
   */
  async function searchViaApi(query) {
    // Step 1: search by file number.
    const search = await apiRequest(SEARCH_URL, {
      method: 'POST',
      headers: API_HEADERS,
      body: JSON.stringify(searchPayload(query)),
    });
    if (search === 'error' || search === 'ratelimit') return search;
    if (!search) return null;

    const rows = search.rows && typeof search.rows === 'object' ? search.rows : {};
    const picked = pickRow(rows, query);
    if (!picked) return null; // no row whose B-number matches the query → miss

    const internalId = picked.ID != null ? picked.ID : picked.__key;
    if (internalId == null) return null;

    // Step 2: fetch the full detail by internal ID.
    const detail = await apiRequest(DETAIL_URL(internalId), {
      method: 'GET',
      headers: API_HEADERS,
    });
    if (detail === 'error' || detail === 'ratelimit') return detail;
    if (!detail) return null;

    return buildRecord(picked, detail, query);
  }

  /**
   * One same-origin request. Returns:
   *   - a parsed JSON object → the body
   *   - null                 → a definitive no-data answer (404, or empty/non-JSON 2xx)
   *   - 'error'              → network/timeout/other non-2xx with no usable body
   */
  async function apiRequest(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let resp;
    try {
      resp = await fetch(url, { credentials: 'include', signal: controller.signal, ...init });
    } catch {
      return 'error';
    } finally {
      clearTimeout(timer);
    }

    if (resp.status === 429) return 'ratelimit'; // Too Many Requests → wait, retry SAME id
    if (resp.status === 404) return null;

    let json = null;
    try {
      json = await resp.json();
    } catch {
      json = null;
    }
    if (json) return json;
    return resp.ok ? null : 'error';
  }

  /** Finds the row whose TITLE parenthetical file number equals the query. */
  function pickRow(rows, query) {
    const want = String(query).toUpperCase();
    for (const key of Object.keys(rows)) {
      const row = rows[key];
      if (!row) continue;
      const bn = fileNumberFromTitle(row.TITLE);
      if (bn && bn.toUpperCase() === want) return { ...row, __key: key };
    }
    return null;
  }

  // ---------- parsing ----------

  const clean = (v) => (v == null ? '' : String(v).trim());

  /** TITLE is like ["Ayni Community Strategies LLC (B20260400060)"]. */
  function titleText(title) {
    if (Array.isArray(title)) return clean(title.join(' '));
    return clean(title);
  }
  function nameFromTitle(title) {
    return titleText(title).replace(/\s*\([^)]*\)\s*$/, '').trim();
  }
  function fileNumberFromTitle(title) {
    const m = titleText(title).match(/\(([^)]+)\)\s*$/);
    return m ? m[1].trim() : '';
  }

  /** Maps the DRAWER_DETAIL_LIST to a { LABEL: VALUE } object. */
  function detailMap(detail) {
    const out = {};
    const list = Array.isArray(detail && detail.DRAWER_DETAIL_LIST) ? detail.DRAWER_DETAIL_LIST : [];
    for (const item of list) {
      if (item && item.LABEL != null) out[clean(item.LABEL)] = clean(item.VALUE);
    }
    return out;
  }

  /**
   * Parses a multi-line address VALUE into parts. Handles both the spaced
   * "8516 SHOUP AVE\nWEST HILLS, CA 91304-2217" and the jammed
   * "…\nWEST HILLS,CA91304-2217" forms.
   */
  function parseAddress(value) {
    const lines = String(value || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!lines.length) return { address: '', street: '', city: '', state: '', zip: '' };

    const last = lines[lines.length - 1];
    const m = last.match(/^(.*?),\s*([A-Za-z]{2})\s*(\d{5}(?:-\d{4})?)$/);
    let city = '';
    let st = '';
    let zip = '';
    let streetLines = lines;
    if (m) {
      city = m[1].trim();
      st = m[2].toUpperCase();
      zip = m[3];
      streetLines = lines.slice(0, -1);
    }
    const street = streetLines.join(', ');
    const cityStateZip = [[city, st].filter(Boolean).join(', '), zip].filter(Boolean).join(' ');
    const address = [street, cityStateZip].filter((s) => s && s.trim()).join(', ');
    return { address, street, city, state: st, zip };
  }

  /** The Agent detail VALUE is like "Individual\nWilliam Pitkin\n<addr…>". */
  function agentName(row, map) {
    if (clean(row.AGENT)) return clean(row.AGENT);
    const raw = clean(map['Agent']);
    if (!raw) return '';
    const lines = raw.split('\n').map((s) => s.trim()).filter(Boolean);
    // Drop a leading type word ("Individual" / "Corporation") if present.
    if (lines[0] && /^(individual|corporation|corporate)$/i.test(lines[0])) lines.shift();
    return lines[0] || '';
  }

  /** Combines the search row + detail into the backend record shape. */
  function buildRecord(row, detail, query) {
    const map = detailMap(detail);
    const addr = parseAddress(map['Principal Address'] || map['Mailing Address'] || '');
    const bNumber = fileNumberFromTitle(row.TITLE) || query;

    return {
      fileNumber: bNumber,
      name: nameFromTitle(row.TITLE),
      formerName: '',
      nameType: '',
      initialFilingDate: clean(map['Initial Filing Date']) || clean(row.FILING_DATE),
      status: clean(map['Status']) || clean(row.STATUS),
      entityType: clean(map['Entity Type']) || clean(row.ENTITY_TYPE),
      formedIn: clean(map['Formed In']) || clean(row.FORMED_IN),
      address: addr.address,
      street: addr.street,
      city: addr.city,
      state: addr.state,
      zip: addr.zip,
      registeredAgent: agentName(row, map),
      // Keep the full payloads so CA-specific fields (standing, mailing address,
      // statement-of-info due date, internal ID, …) are preserved.
      raw: { search: row, detail: map },
    };
  }

  // ---------- resume after a manual page reload ----------

  chrome.storage.local.get(STORAGE_KEY).then((stored) => {
    const prev = stored && stored[STORAGE_KEY];
    if (prev && prev.running) {
      state = { ...defaultState(), ...prev, running: true };
      state.lastMessage = `Resumed at ${fileNo(state.currentNumber)} after page reload`;
      broadcast(state.lastMessage);
      setTimeout(() => runLoop(++loopToken), 1500);
    }
  });

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
})();
