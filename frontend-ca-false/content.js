/**
 * Content script for bizfileonline.sos.ca.gov — DETAIL-ONLY collector.
 *
 * Unlike frontend-ca (which searches by public B-number, then fetches detail),
 * this variant hits ONLY the FilingDetail endpoint, iterating the internal
 * numeric record ID:
 *
 *   GET /api/FilingDetail/business/<internalId>/false
 *   → { DRAWER_DETAIL_LIST: [ { LABEL, VALUE }, … ],
 *       CERT_BUTTON_REDIRECTS_TO: "/forms/new/7086?type=business&sourceNum=B…" }
 *
 * The record's public file number (B-number) is read from `sourceNum` in
 * CERT_BUTTON_REDIRECTS_TO; the rest of the fields come from DRAWER_DETAIL_LIST.
 * Saved under category "ca" (same dataset as frontend-ca; deduped by B-number).
 *
 * No auth/login needed — plain same-origin fetch. The backend 403s unless the
 * request headers match the app's exactly (see API_HEADERS below).
 *
 * Pacing (avoids 429): a flat, configurable delay between calls (default 10s).
 * On 429 or any error the loop pauses the configured minutes (default 60 — the
 * site can block ~1h) and retries the SAME id; the wait is Stop-responsive and
 * survives a page reload. A 404 / empty detail is a miss (skip, advance).
 *
 * State is persisted in chrome.storage.local so a manual reload is survivable.
 */

(() => {
  if (window.__caFalseCollectorLoaded) return; // guard against double-injection
  window.__caFalseCollectorLoaded = true;

  const STORAGE_KEY = 'caFalseCollectorState';
  const ORIGIN = 'https://bizfileonline.sos.ca.gov';
  const DETAIL_URL = (id) => `${ORIGIN}/api/FilingDetail/business/${encodeURIComponent(id)}/false`;
  // Same search endpoint frontend-ca uses. FilingDetail has no business name,
  // so after reading the B-number we search it here and take the name only.
  const SEARCH_URL = `${ORIGIN}/api/Records/businesssearch`;

  /** The search payload (copied from frontend-ca). SEARCH_VALUE is the B-number. */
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

  // Request headers matched EXACTLY to the site's own app requests. The backend
  // returns 403 when the header profile differs (it treats the axios-style
  // Accept value "application/json, text/plain, star/star" plus a missing
  // Authorization header as a bot):
  //   - Accept must be the fetch default "star/star", not the axios signature.
  //   - Authorization is literally the string "undefined" (the app sets it from
  //     an undefined token variable); the header must be present.
  const API_HEADERS = {
    Accept: '*/*',
    'Content-Type': 'application/json',
    Authorization: 'undefined',
  };

  const FETCH_TIMEOUT_MS = 15000; // abort a single request after this long → treated as an error
  const DEFAULT_DELAY_SECONDS = 20; // pause between calls (set from the popup) — paces us under the rate limit
  const MAX_DELAY_SECONDS = 300; // clamp the user-entered value
  const DEFAULT_RETRY_MINUTES = 15; // wait this long on 429 / any error, then retry the SAME id (site can block ~1h)
  const MAX_RETRY_MINUTES = 30; // clamp the user-entered value to something sane
  const PAUSE_TICK_MS = 15000; // while paused, re-check Stop / refresh the countdown this often

  const defaultState = () => ({
    running: false,
    prefix: '', // non-digit prefix of the id (usually empty — ids are plain numbers)
    numLength: 7, // width of the numeric id, preserved (incl. leading zeros)
    baseNumber: null, // numeric id as an integer
    currentNumber: null, // numeric id as an integer; padded + prefixed when fetched
    currentDisplay: null, // full id string for the current record (for the popup)
    delaySeconds: DEFAULT_DELAY_SECONDS, // pause between calls — set from the popup
    retryMinutes: DEFAULT_RETRY_MINUTES, // wait (minutes) before retrying a 429/error — set from the popup
    pausedUntil: null, // epoch ms until which we're waiting out a rate-limit/error pause
    missStreak: 0,
    found: 0,
    saved: 0,
    duplicates: 0,
    errors: 0,
    lastMessage: 'Idle',
    finishedReason: null,
    processed: 0,
  });

  let state = defaultState();
  let loopToken = 0; // incremented on stop so an in-flight loop exits

  /** Full id string for a numeric value: prefix + zero-padded digits. */
  const idOf = (n) => `${state.prefix}${String(n).padStart(state.numLength, '0')}`;

  /** The user-set retry wait (minutes), clamped. */
  const clampMinutes = (m) => {
    const n = Number(m);
    return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_RETRY_MINUTES) : DEFAULT_RETRY_MINUTES;
  };
  const retryMs = () => clampMinutes(state.retryMinutes) * 60000;

  /** The user-set pause between calls (seconds), clamped. */
  const clampSeconds = (s) => {
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_DELAY_SECONDS) : DEFAULT_DELAY_SECONDS;
  };
  const delayMs = () => clampSeconds(state.delaySeconds) * 1000;

  // ---------- messaging with popup ----------

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message) return;
    switch (message.type) {
      case 'START':
        startRun(message.baseNumber, message.retryMinutes, message.delaySeconds);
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

  function startRun(rawBase, retryMinutes, delaySeconds) {
    if (state.running) return;
    const parsed = parseId(rawBase);
    if (!parsed) {
      state.lastMessage = 'Invalid start ID';
      broadcast('Invalid record ID (expected a number like 9696483)');
      return;
    }
    state = defaultState();
    state.running = true;
    state.retryMinutes = clampMinutes(retryMinutes);
    state.delaySeconds = clampSeconds(delaySeconds);
    state.prefix = parsed.prefix;
    state.numLength = parsed.width;
    state.baseNumber = parsed.value;
    state.currentNumber = parsed.value;
    state.currentDisplay = idOf(parsed.value);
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
   * Splits an entered record ID into a non-digit prefix + numeric tail.
   * "9696483" → { prefix: '', value: 9696483, width: 7 }. Returns null when
   * there is no trailing number.
   */
  function parseId(raw) {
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

      const id = idOf(state.currentNumber);
      state.currentDisplay = id;
      state.lastMessage = `Fetching id ${id} (miss streak ${state.missStreak})`;
      broadcast(`Fetching id ${id}…`);

      let outcome = null;
      try {
        outcome = await fetchById(id);
      } catch (err) {
        broadcast(`Error on ${id}: ${err.message}`);
        outcome = 'error';
      }

      if (token !== loopToken) return; // stopped while waiting

      if (outcome === 'ratelimit' || outcome === 'error') {
        // 429 Too Many Requests, or any other network/HTTP/parse failure — pause
        // the configured time and retry the SAME id. Never skipped. The wait
        // ticks so Stop stays responsive and survives a page reload.
        state.errors++;
        state.pausedUntil = Date.now() + retryMs();
        const why = outcome === 'ratelimit' ? '429 Too Many Requests' : 'API error';
        broadcast(
          `${why} on ${id} — pausing ${clampMinutes(state.retryMinutes)} min, then retrying (not skipped)`
        );
        if (!(await waitOutPause(token))) return;
        state.pausedUntil = null;
        continue; // retry the SAME id
      }

      if (outcome && !clean(outcome.name)) {
        // No business name (search found no matching row) → not saved.
        state.missStreak = 0;
        state.noName = (state.noName || 0) + 1;
        broadcast(`Id ${id} (${outcome.fileNumber}): no business name — not saved`);
      } else if (outcome) {
        state.missStreak = 0;
        state.found++;
        await saveRow(outcome, id);
      } else {
        state.missStreak++;
        broadcast(`No business for id ${id} (streak ${state.missStreak})`);
      }

      state.currentNumber++;
      state.processed++;
      broadcast(null);
      await sleep(delayMs()); // flat pause between calls (default 10s) → stays under the rate limit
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
      state.lastMessage = `Paused (rate limit / error) — resuming in ${formatDuration(remaining)}`;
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

  async function saveRow(row, id) {
    const payload = { ...row, category: 'ca', searchedNumber: id };
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'SAVE_BUSINESS', payload });
      if (resp && resp.ok) {
        if (resp.duplicate) {
          state.duplicates++;
          broadcast(`Hit ${id}: "${row.name || row.fileNumber}" — already in backend, skipped`);
        } else {
          state.saved++;
          broadcast(`Hit ${id}: "${row.name || row.fileNumber}" — saved`);
        }
      } else {
        state.errors++;
        broadcast(`Hit ${id}: "${row.name || row.fileNumber}" — backend error: ${resp && resp.error}`);
      }
    } catch (err) {
      state.errors++;
      broadcast(`Hit ${id}: backend unreachable (${err.message})`);
    }
  }

  // ---------- API method ----------

  /**
   * One detail GET by internal id. Returns:
   *   - a record object → a business exists at this id (hit)
   *   - null            → no business here (404 / empty detail) → miss, skip
   *   - 'ratelimit'     → 429 → pause, retry same id
   *   - 'error'         → network/timeout/other non-2xx → pause, retry same id
   */
  async function fetchById(id) {
    const detail = await apiRequest(DETAIL_URL(id), { method: 'GET', headers: API_HEADERS });
    if (detail === 'error' || detail === 'ratelimit') return detail;
    if (!detail) return null; // 404 / empty / non-JSON → miss

    const list = Array.isArray(detail.DRAWER_DETAIL_LIST) ? detail.DRAWER_DETAIL_LIST : [];
    if (list.length === 0) return null; // no detail fields → treat as no business (miss)

    const record = buildRecord(detail, id);

    // Name: FilingDetail does not carry it, so search the B-number (as
    // frontend-ca does) and take the name from the matching row's TITLE.
    if (!record.name && /^[A-Z]+\d+$/i.test(record.fileNumber)) {
      const name = await nameBySearch(record.fileNumber);
      if (name === 'error' || name === 'ratelimit') return name; // pause, retry same id
      record.name = name || '';
    }
    return record;
  }

  /**
   * Searches a B-number and returns the business name from the row whose
   * TITLE "(Bxxxx)" equals it. '' when no row matches; 'error' / 'ratelimit'
   * pass through so the loop pauses and retries the same id.
   */
  async function nameBySearch(fileNumber) {
    const search = await apiRequest(SEARCH_URL, {
      method: 'POST',
      headers: API_HEADERS,
      body: JSON.stringify(searchPayload(fileNumber)),
    });
    if (search === 'error' || search === 'ratelimit') return search;
    const rows = search && search.rows && typeof search.rows === 'object' ? search.rows : {};
    const want = fileNumber.toUpperCase();
    for (const key of Object.keys(rows)) {
      const title = rows[key] && rows[key].TITLE;
      const text = clean(Array.isArray(title) ? title.join(' ') : title);
      const m = text.match(/\(([^)]+)\)\s*$/);
      if (m && m[1].trim().toUpperCase() === want) {
        return text.replace(/\s*\([^)]*\)\s*$/, '').trim();
      }
    }
    return '';
  }

  /**
   * One same-origin request. Returns:
   *   - a parsed JSON object → the body
   *   - null                 → a definitive no-data answer (404, or empty/non-JSON 2xx)
   *   - 'ratelimit'          → 429 (Too Many Requests)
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

  // ---------- parsing ----------

  const clean = (v) => (v == null ? '' : String(v).trim());

  /** Maps the DRAWER_DETAIL_LIST to a { LABEL: VALUE } object. */
  function detailMap(detail) {
    const out = {};
    const list = Array.isArray(detail && detail.DRAWER_DETAIL_LIST) ? detail.DRAWER_DETAIL_LIST : [];
    for (const item of list) {
      if (item && item.LABEL != null) out[clean(item.LABEL)] = clean(item.VALUE);
    }
    return out;
  }

  /** The public file number (B-number) lives in CERT_BUTTON_REDIRECTS_TO's sourceNum. */
  function fileNumberFromDetail(detail) {
    const s = clean(detail && detail.CERT_BUTTON_REDIRECTS_TO);
    const m = s.match(/[?&]sourceNum=([A-Za-z0-9]+)/);
    return m ? m[1] : '';
  }

  /** Best-effort name: FilingDetail may not carry one, so check every plausible spot. */
  function nameFromDetail(detail, map) {
    const stripFileNo = (s) => clean(s).replace(/\s*\([^)]*\)\s*$/, '').trim();
    const candidates = [
      Array.isArray(detail.TITLE) ? detail.TITLE.join(' ') : detail.TITLE,
      detail.NAME,
      detail.ENTITY_NAME,
      detail.BUSINESS_NAME,
      detail.DRAWER_TITLE,
      map['Entity Name'],
      map['Name'],
      map['Business Name'],
    ];
    for (const c of candidates) {
      const v = stripFileNo(c);
      if (v) return v;
    }
    return '';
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
  function agentName(map) {
    const raw = clean(map['Agent']);
    if (!raw) return '';
    const lines = raw.split('\n').map((s) => s.trim()).filter(Boolean);
    if (lines[0] && /^(individual|corporation|corporate)$/i.test(lines[0])) lines.shift();
    return lines[0] || '';
  }

  /** Builds the backend record shape from a FilingDetail response. */
  function buildRecord(detail, internalId) {
    const map = detailMap(detail);
    const addr = parseAddress(map['Principal Address'] || map['Mailing Address'] || '');
    const fileNumber = fileNumberFromDetail(detail) || String(internalId);

    return {
      fileNumber,
      name: nameFromDetail(detail, map),
      formerName: '',
      nameType: '',
      initialFilingDate: clean(map['Initial Filing Date']),
      status: clean(map['Status']),
      entityType: clean(map['Entity Type']),
      formedIn: clean(map['Formed In']),
      address: addr.address,
      street: addr.street,
      city: addr.city,
      state: addr.state,
      zip: addr.zip,
      registeredAgent: agentName(map),
      // Keep the full detail + the internal id so nothing is lost.
      raw: { detail: map, internalId: String(internalId) },
    };
  }

  // ---------- resume after a manual page reload ----------

  chrome.storage.local.get(STORAGE_KEY).then((stored) => {
    const prev = stored && stored[STORAGE_KEY];
    if (prev && prev.running) {
      state = { ...defaultState(), ...prev, running: true };
      state.lastMessage = `Resumed at ${idOf(state.currentNumber)} after page reload`;
      broadcast(state.lastMessage);
      setTimeout(() => runLoop(++loopToken), 1500);
    }
  });

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
})();
