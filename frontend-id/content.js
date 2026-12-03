/**
 * Content script for https://sosbiz.idaho.gov/search/business
 *
 * Idaho SOS business search. The site runs the SAME platform as PA
 * (file.dos.pa.gov) and MT: a `search-input` box, a `div-table` results grid,
 * an `#empty-placeholder` "No results were found for <value>" message, an
 * "An error has occurred." page, and a JSON endpoint at
 * POST /api/Records/businesssearch. So this collector mirrors the PA one.
 *
 * Two interchangeable scrape methods, chosen from the popup ("method"):
 *   - 'dom': types the file number into the search box, presses Enter and
 *     reads the first rendered results row.
 *   - 'api': calls the site's JSON endpoint directly. Because the content
 *     script runs on sosbiz.idaho.gov, this is a SAME-ORIGIN request — no
 *     CORS, no page interaction, much faster. On a hit it makes a SECOND
 *     same-origin call, GET /api/FilingDetail/business/<rowId>/false, to pull
 *     the full filing drawer (principal/mailing address, initial filing date,
 *     AR due date, registered agent, formed-in, term) and merges it in. The
 *     extra fields with no standard column are kept in `raw`.
 * Both methods produce the same record shape and feed the same pipeline (the
 * detail enrichment is API-method-only — the DOM table has no internal id).
 *
 * File numbers are plain digits (e.g. 600000) incremented by 1 (600000 →
 * 600001). A hit counts only when the returned record's file number equals
 * the searched one.
 *
 * Like PA: no miss limit (manual Stop only), and the site's "An error has
 * occurred." page triggers a back-off pause then a retry of the same number.
 * State is persisted in chrome.storage.local so a reload is survivable.
 */

(() => {
  if (window.__idCollectorLoaded) return; // guard against double-injection
  window.__idCollectorLoaded = true;

  const RESULT_TIMEOUT_MS = 20000; // safety net; misses normally resolve instantly
  const POLL_INTERVAL_MS = 150;
  const DELAY_BETWEEN_SEARCHES_MS = 600; // pause before each next Page-method search
  // When the site returns its "An error has occurred." page, back off this long
  // before retrying the SAME number (320,000 ms = 320 s), then carry on.
  const ERROR_PAUSE_MS = 30 * 1000;
  const PAUSE_TICK_MS = 15000; // refresh the countdown / re-check Stop this often while paused
  const STORAGE_KEY = 'idCollectorState';

  // ----- API method -----
  const API_URL = 'https://sosbiz.idaho.gov/api/Records/businesssearch';
  // Per-record detail endpoint, keyed by the search row's internal ID:
  //   GET https://sosbiz.idaho.gov/api/FilingDetail/business/<id>/false
  const DETAIL_BASE = 'https://sosbiz.idaho.gov/api/FilingDetail/business';
  const API_FETCH_TIMEOUT_MS = 15000; // abort a single request after this long → treated as an error
  const DETAIL_RETRY_DELAY_MS = 10000; // wait this long before retrying a failed detail fetch
  const DETAIL_MAX_ATTEMPTS = 30; // give the detail fetch this many tries before saving table data only
  const API_DELAY_MS = 2000; // normal pause between API searches
  const API_LONG_DELAY_MS = 10000; // longer breather to dodge rate-limiting…
  const API_LONG_DELAY_EVERY = 3; // …taken once every this many searches

  const defaultState = () => ({
    running: false,
    baseNumber: null,
    currentNumber: null,
    missStreak: 0,
    found: 0,
    saved: 0,
    duplicates: 0,
    errors: 0,
    lastMessage: 'Idle',
    finishedReason: null,
    pausedUntil: null, // epoch ms until which the run is backing off after a site error
    method: 'dom', // 'dom' (drive the page) or 'api' (call the JSON endpoint)
    processed: 0, // completed searches this run (drives the every-N long pause in API mode)
  });

  let state = defaultState();
  let loopToken = 0; // incremented on stop so an in-flight loop exits

  // ---------- messaging with popup ----------

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message) return;
    switch (message.type) {
      case 'START':
        startRun(Number(message.baseNumber), message.method);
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
    // Popup may be closed; ignore "no receiver" errors.
    chrome.runtime
      .sendMessage({ type: 'PROGRESS', state, logLine })
      .catch(() => { });
  }

  // ---------- run control ----------

  function startRun(baseNumber, method) {
    if (state.running) return;
    if (!Number.isInteger(baseNumber) || baseNumber < 0) {
      state.lastMessage = 'Invalid start number';
      broadcast('Invalid start number');
      return;
    }
    state = defaultState();
    state.running = true;
    state.baseNumber = baseNumber;
    state.currentNumber = baseNumber;
    state.method = method === 'api' ? 'api' : 'dom';
    state.lastMessage = `Starting at ${baseNumber} (${state.method.toUpperCase()})`;
    broadcast(`Run started at ${baseNumber} via ${state.method.toUpperCase()}`);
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

  async function runLoop(token) {
    // No miss limit for ID: the run continues until stopped from the popup.
    while (state.running && token === loopToken) {
      // If a previous site error left us in a back-off window (possibly carried
      // across a page reload), wait it out before touching the page again.
      if (state.pausedUntil && Date.now() < state.pausedUntil) {
        if (!(await waitOutPause(token))) return;
      }
      state.pausedUntil = null;

      const query = String(state.currentNumber);
      state.lastMessage = `Searching ${query} (miss streak ${state.missStreak})`;
      broadcast(`Searching ${query}…`);

      let outcome = null;
      try {
        outcome =
          state.method === 'api'
            ? await searchViaApi(query)
            : await searchAndExtract(query);
      } catch (err) {
        state.errors++;
        broadcast(`Error on ${query}: ${err.message}`);
      }

      if (token !== loopToken) return; // stopped while waiting

      if (outcome === 'error') {
        // The site returned its "An error has occurred." page. Back off, then
        // retry the SAME number — don't advance and don't count it as a miss.
        state.errors++;
        state.pausedUntil = Date.now() + ERROR_PAUSE_MS;
        const span = formatDuration(ERROR_PAUSE_MS);
        state.lastMessage = `Site error on ${query} — pausing ${span}, then retrying`;
        broadcast(`Site error on ${query} — pausing ${span} before retrying`);
        if (!(await waitOutPause(token))) return;
        state.pausedUntil = null;
        broadcast(`Resuming — retrying ${query}`);
        continue; // re-search the same number
      }

      if (outcome) {
        state.missStreak = 0;
        state.found++;
        await saveRow(outcome, query);
      } else {
        state.missStreak++;
        broadcast(`No data for ${query} (streak ${state.missStreak})`);
      }

      state.currentNumber++;
      state.processed++;
      broadcast(null);
      await sleep(interSearchDelay());
    }
  }

  /**
   * Pause before the next search. The page (DOM) method uses a fixed delay; the
   * API method runs fast (API_DELAY_MS) but takes a longer breather
   * (API_LONG_DELAY_MS) once every API_LONG_DELAY_EVERY searches to avoid
   * tripping the site's rate-limiting.
   */
  function interSearchDelay() {
    if (state.method === 'api') {
      if (state.processed > 0 && state.processed % API_LONG_DELAY_EVERY === 0) {
        return API_LONG_DELAY_MS;
      }
      return API_DELAY_MS;
    }
    return DELAY_BETWEEN_SEARCHES_MS;
  }

  /**
   * Sleeps until state.pausedUntil, in short ticks so Stop stays responsive and
   * the popup can show a live countdown. The deadline is persisted, so a page
   * reload mid-pause resumes the remaining wait. Returns false if the run was
   * stopped (or superseded) while waiting.
   */
  async function waitOutPause(token) {
    while (
      state.running &&
      token === loopToken &&
      state.pausedUntil &&
      Date.now() < state.pausedUntil
    ) {
      const remaining = state.pausedUntil - Date.now();
      state.lastMessage = `Paused after site error — resuming in ${formatDuration(remaining)}`;
      broadcast(null);
      await sleep(Math.min(remaining, PAUSE_TICK_MS));
    }
    return state.running && token === loopToken;
  }

  function formatDuration(ms) {
    const totalSec = Math.max(0, Math.round(ms / 1000));
    if (totalSec < 60) return `${totalSec}s`;
    const totalMin = Math.round(totalSec / 60);
    if (totalMin < 60) return `${totalMin}m`;
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return m ? `${h}h ${m}m` : `${h}h`;
  }

  async function saveRow(row, query) {
    const payload = { ...row, category: 'id', searchedNumber: query };
    try {
      const resp = await chrome.runtime.sendMessage({
        type: 'SAVE_BUSINESS',
        payload,
      });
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

  // ---------- page (DOM) method ----------

  function getSearchInput() {
    return document.querySelector('input.search-input');
  }

  /** Set the input's value so that the app's change handlers fire. */
  function setNativeValue(input, value) {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value'
    ).set;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function pressEnter(input) {
    const opts = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
    };
    input.dispatchEvent(new KeyboardEvent('keydown', opts));
    input.dispatchEvent(new KeyboardEvent('keypress', opts));
    input.dispatchEvent(new KeyboardEvent('keyup', opts));
  }

  /**
   * Types the query, presses Enter, then polls until the first result row's
   * file number matches the query (hit), the empty placeholder names this
   * query (instant miss), a fresh non-matching result lands (miss), the error
   * page appears ('error'), or the timeout elapses (miss).
   */
  async function searchAndExtract(query) {
    const input = getSearchInput();
    if (!input) {
      throw new Error('Search input not found — is this the business search page?');
    }

    input.focus();
    setNativeValue(input, query);
    await sleep(150);

    // Remember the current first-row node and any error box already on screen:
    // the app replaces these when a new response renders, so node identity tells
    // a fresh response apart from a leftover from the previous search.
    const rowNodeBefore = document.querySelector(
      'table.div-table tbody.div-table-body tr'
    );
    const errorBefore = currentErrorEl();

    pressEnter(input);

    const deadline = Date.now() + RESULT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const row = extractFirstRow();
      if (row && row.fileNumber === query) return row;

      // A freshly-rendered "An error has occurred." box (a different node than
      // the one present before this search) means the site failed — back off.
      const errEl = currentErrorEl();
      if (errEl && errEl !== errorBefore) return 'error';

      if (hasEmptyResultsFor(query)) return null;

      const rowNode = document.querySelector(
        'table.div-table tbody.div-table-body tr'
      );
      if (rowNode && rowNode !== rowNodeBefore && row && row.fileNumber) {
        return null; // fresh results without an exact match → miss
      }

      await sleep(POLL_INTERVAL_MS);
    }
    return null; // timed out without a matching row → treat as no data
  }

  /**
   * The app shows <div id="empty-placeholder" class="empty-placeholder-wrapper">
   * with "No results were found for <value>" on a miss. It is only trusted when
   * it names the searched value — the previous search's placeholder lingers in
   * the DOM until the new response replaces it, so a bare visibility check would
   * misread every follow-up search.
   */
  function hasEmptyResultsFor(query) {
    const el =
      document.getElementById('empty-placeholder') ||
      document.querySelector(
        '.empty-placeholder-wrapper, [class*="no-result"], [class*="noResult"], [class*="no-record"], [class*="empty-state"]'
      );
    if (!el || el.offsetParent === null) return false;
    // The site's error page reuses this wrapper class — never read it as
    // "no results"; the error path handles it separately.
    if (el.classList.contains('error') || /an error has occurred/i.test(el.textContent || '')) {
      return false;
    }
    const text = el.textContent || '';
    if (text.includes(query)) return true; // explicitly about this search
    const numbers = text.match(/\d+/g) || [];
    if (numbers.length === 0) return true; // generic indicator, nothing to verify
    return false; // names a different number → stale leftover, keep waiting
  }

  /**
   * Returns the visible "An error has occurred." box if the site is currently
   * showing its error page, otherwise null. The error box shares the
   * empty-placeholder wrapper but adds an `error` modifier and a fixed heading.
   */
  function currentErrorEl() {
    const el = document.querySelector('.empty-placeholder-wrapper.error');
    if (el && el.offsetParent !== null) return el;
    const any = document.querySelector('.empty-placeholder-wrapper, #empty-placeholder');
    if (any && any.offsetParent !== null && /an error has occurred/i.test(any.textContent || '')) {
      return any;
    }
    return null;
  }

  /**
   * Extracts the first results row. Column layout (per the live markup):
   *   cell 0 "Form Info": button with span.cell[0] = "NAME (600000)",
   *           span.cell[1] = entity type
   *   cell 1 Status, cell 2 Filing Date, cell 3 Agent
   */
  function extractFirstRow() {
    const row = document.querySelector('table.div-table tbody.div-table-body tr');
    if (!row) return null;
    const cells = row.querySelectorAll('td');
    if (cells.length < 4) return null;

    const titleSpans = cells[0].querySelectorAll('span.cell');
    const title = (titleSpans[0]?.textContent || '').trim();
    const entityType = (titleSpans[1]?.textContent || '').trim();

    // "KOOTENAI LEARNING CENTER (600000)" → name + file number
    const match = title.match(/^(.*)\(([A-Za-z0-9]+)\)\s*$/);
    const name = match ? match[1].trim() : title;
    const fileNumber = match ? match[2].replace(/^0+/, '') : '';

    const cellText = (i) => (cells[i].textContent || '').replace(/\s+/g, ' ').trim();

    return {
      fileNumber,
      name,
      formerName: '',
      initialFilingDate: cellText(2), // Filing Date
      status: cellText(1),
      entityType,
      formedIn: 'IDAHO',
      address: '',
      city: '',
      state: '',
      zip: '',
      registeredAgent: cellText(3),
    };
  }

  // ---------- API method ----------

  /**
   * Looks the number up via the site's JSON endpoint. Same-origin (the content
   * script runs on sosbiz.idaho.gov), so no CORS. Returns:
   *   - a record object  → an exact match was found (hit)
   *   - null             → no rows, or rows but none match exactly (miss)
   *   - 'error'          → network/timeout/HTTP/parse failure (back off & retry)
   */
  async function searchViaApi(query) {
    const body = JSON.stringify({
      SEARCH_VALUE: String(query),
      STARTS_WITH_YN: true,
      CRA_SEARCH_YN: false,
      ACTIVE_ONLY_YN: false,
      FILING_DATE: { start: null, end: null },
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), API_FETCH_TIMEOUT_MS);
    let resp;
    try {
      resp = await fetch(API_URL, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/plain, */*',
        },
        body,
        signal: controller.signal,
      });
    } catch {
      return 'error'; // network failure or aborted (timeout)
    } finally {
      clearTimeout(timer);
    }

    if (!resp.ok) return 'error';

    let data;
    try {
      data = await resp.json();
    } catch {
      return 'error'; // not JSON (e.g. an HTML error page) → treat as a site error
    }

    const rows = data && data.rows;
    if (!rows || typeof rows !== 'object') return null;
    const keys = Object.keys(rows);
    if (keys.length === 0) return null; // empty result → miss

    // STARTS_WITH search can return several rows; only an exact match is a hit.
    for (const key of keys) {
      const item = rows[key];
      const record = apiRowToRecord(item);
      if (record && record.fileNumber === String(query)) {
        // Second call: pull the full filing detail using the row's internal ID
        // (the key / item.ID). Best-effort — a failure keeps the search-row data.
        await enrichFromDetail(record, item.ID != null ? item.ID : key);
        return record;
      }
    }
    return null; // rows returned but none is an exact match → miss
  }

  /**
   * Fetches the filing-detail drawer for a row's internal ID and merges the
   * richer fields into `record`. Same-origin GET, so no CORS. Strictly
   * best-effort: any failure leaves the search-row data untouched (we never
   * lose or re-queue a hit just because the detail call failed).
   *
   * The response has a DRAWER_DETAIL_LIST of {LABEL, VALUE} pairs; we read
   * Filing Type, Status, Formed In, Principal/Mailing Address, Initial Filing
   * Date, AR Due Date and Registered Agent.
   */
  /**
   * One detail fetch. Returns the DRAWER_DETAIL_LIST array on success, or null
   * on ANY failure (network, timeout, non-2xx, bad JSON, missing list) so the
   * caller can decide to retry.
   */
  async function fetchDetailList(id) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), API_FETCH_TIMEOUT_MS);
    let resp;
    try {
      resp = await fetch(`${DETAIL_BASE}/${encodeURIComponent(id)}/false`, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json, text/plain, */*' },
        signal: controller.signal,
      });
    } catch {
      return null; // network/timeout
    } finally {
      clearTimeout(timer);
    }
    if (!resp.ok) return null;
    let data;
    try {
      data = await resp.json();
    } catch {
      return null;
    }
    return data && Array.isArray(data.DRAWER_DETAIL_LIST) ? data.DRAWER_DETAIL_LIST : null;
  }

  async function enrichFromDetail(record, id) {
    if (id == null || id === '') return;

    // The detail endpoint sometimes errors transiently. Retry (10s apart) until
    // it succeeds, the run stops, or we hit DETAIL_MAX_ATTEMPTS — only then do
    // we fall back to the search-row data.
    let list = null;
    for (let attempt = 1; attempt <= DETAIL_MAX_ATTEMPTS && state.running; attempt++) {
      list = await fetchDetailList(id);
      if (list) break;
      if (attempt < DETAIL_MAX_ATTEMPTS && state.running) {
        broadcast(
          `Detail API error for ${record.fileNumber} (try ${attempt}/${DETAIL_MAX_ATTEMPTS}) — retrying in ${Math.round(DETAIL_RETRY_DELAY_MS / 1000)}s`
        );
        await sleep(DETAIL_RETRY_DELAY_MS);
      }
    }
    if (!list) {
      broadcast(`Detail unavailable for ${record.fileNumber} — saved with search-row data only`);
      return;
    }

    const get = (label) => {
      const found = list.find(
        (d) => d && String(d.LABEL || '').trim().toLowerCase() === label.toLowerCase()
      );
      return found && found.VALUE != null ? String(found.VALUE).trim() : '';
    };

    const filingType = get('Filing Type');
    const status = get('Status');
    const formedIn = get('Formed In');
    const principal = get('Principal Address');
    const mailing = get('Mailing Address');
    const initialFiling = get('Initial Filing Date');
    const arDue = get('AR Due Date');
    const agentBlock = get('Registered Agent');
    const foreignName = get('Foreign Name');
    const term = get('Term of Duration');

    if (filingType) record.entityType = filingType;
    if (status) record.status = status;
    if (formedIn) record.formedIn = formedIn;
    if (initialFiling) record.initialFilingDate = toIsoDate(initialFiling);

    // Standard address columns come from the Mailing Address (fall back to
    // Principal) so the CSV has a usable street/city/state/zip.
    const addr = parseAddress(mailing) || parseAddress(principal);
    if (addr) {
      record.address = addr.full;
      record.street = addr.street;
      record.city = addr.city;
      record.state = addr.state;
      record.zip = addr.zip;
    }
    // Prefer the clean agent name from the search row; otherwise pull it out of
    // the multi-line registered-agent block.
    if (!record.registeredAgent && agentBlock) {
      record.registeredAgent = extractAgentName(agentBlock);
    }

    // Preserve everything from the detail drawer (incl. mailing address and AR
    // due date, which have no standard column) in `raw`.
    record.raw = {
      detailId: id,
      filingType,
      foreignName,
      formedIn,
      termOfDuration: term,
      principalAddress: principal,
      mailingAddress: mailing,
      initialFilingDate: initialFiling,
      arDueDate: arDue,
      registeredAgent: agentBlock,
    };
  }

  /** "06/17/2026" → "2026-06-17"; passes through anything else. */
  function toIsoDate(value) {
    const m = String(value || '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    return m ? `${m[3]}-${m[1]}-${m[2]}` : String(value || '').trim();
  }

  /**
   * Parses an address VALUE like "7455 GILLIS ROAD\nBOISE, ID 83714" into
   * { street, city, state, zip, full }. The last line is treated as
   * "City, ST ZIP" when it matches; everything before it is the street.
   */
  function parseAddress(value) {
    const v = String(value || '').trim();
    if (!v) return null;
    const lines = v.split('\n').map((s) => s.trim()).filter(Boolean);
    const last = lines[lines.length - 1] || '';
    const m = last.match(/^(.*),\s*([A-Za-z]{2})\s+(\d{5}(?:-\d{4})?)\s*$/);
    let street;
    let city = '';
    let state = '';
    let zip = '';
    if (m && lines.length >= 2) {
      street = lines.slice(0, -1).join(', ');
      city = m[1].trim();
      state = m[2].toUpperCase();
      zip = m[3];
    } else {
      street = lines.join(', ');
    }
    return { street, city, state, zip, full: lines.join(', ') };
  }

  /**
   * Pulls the agent's name out of a registered-agent block like
   * "Noncommercial\n0388788\nSteven James Warren\n7455 GILLIS RD\n…" — the
   * first line that isn't the commercial/noncommercial flag or the all-digit
   * registration number.
   */
  function extractAgentName(block) {
    const lines = String(block || '').split('\n').map((s) => s.trim()).filter(Boolean);
    for (const line of lines) {
      if (/^(non)?commercial$/i.test(line)) continue;
      if (/^\d+$/.test(line)) continue;
      return line;
    }
    return '';
  }

  /** Maps a single API row object to the same shape extractFirstRow() returns. */
  function apiRowToRecord(r) {
    if (!r) return null;
    const titleSrc = Array.isArray(r.TITLE)
      ? r.TITLE
      : Array.isArray(r.ROW_TITLE)
        ? r.ROW_TITLE
        : [r.TITLE];
    const title = (titleSrc[0] || '').trim();
    const entityType = (titleSrc[1] || '').trim();

    // "KOOTENAI LEARNING CENTER (600000)" → name + file number.
    const match = title.match(/^(.*)\(([A-Za-z0-9]+)\)\s*$/);
    const name = match ? match[1].trim() : title;
    let fileNumber = match ? match[2].replace(/^0+/, '') : '';
    if (!fileNumber && r.RECORD_NUM) {
      fileNumber = String(r.RECORD_NUM).replace(/^0+/, ''); // "0000600000" → "600000"
    }

    return {
      fileNumber,
      name,
      formerName: '',
      initialFilingDate: r.FILING_DATE || '',
      status: r.STATUS || '',
      entityType: entityType || r.ENTITY_TYPE || '',
      formedIn: 'IDAHO',
      address: '',
      city: '',
      state: '',
      zip: '',
      registeredAgent: r.AGENT || '',
    };
  }

  // ---------- resume after page reload ----------

  chrome.storage.local.get(STORAGE_KEY).then((stored) => {
    const prev = stored && stored[STORAGE_KEY];
    if (prev && prev.running) {
      // Page reloaded mid-run: pick up where we left off.
      state = { ...defaultState(), ...prev, running: true };
      state.lastMessage = `Resumed at ${state.currentNumber} after page reload`;
      broadcast(state.lastMessage);
      setTimeout(() => runLoop(++loopToken), 2000);
    }
  });

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
})();
