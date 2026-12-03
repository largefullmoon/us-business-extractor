/**
 * Content script for https://biz.sosmt.gov/search/business
 *
 * Montana SOS business search. The site runs the SAME platform as PA
 * (file.dos.pa.gov): a `search-input` box, a `div-table` results grid, an
 * `#empty-placeholder` "No results were found for <value>" message, an
 * "An error has occurred." page, and a JSON endpoint at
 * POST /api/Records/businesssearch. So this collector mirrors the PA one.
 *
 * Two interchangeable scrape methods, chosen from the popup ("method"):
 *   - 'dom': types the filing number into the search box, presses Enter and
 *     reads the first rendered results row.
 *   - 'api': calls the site's JSON endpoint directly. Because the content
 *     script runs on biz.sosmt.gov, this is a SAME-ORIGIN request — no CORS,
 *     no page interaction, much faster.
 * Both methods produce the same record shape and feed the same pipeline.
 *
 * Filing numbers are a letter prefix plus digits (e.g. C1646500). Only the
 * numeric part is incremented; the prefix and the digit width are preserved
 * (C1600000 → C1600001 → …). A hit counts only when the returned record's
 * filing number equals the searched one.
 *
 * Like PA: no miss limit (manual Stop only), and the site's "An error has
 * occurred." page triggers a back-off pause then a retry of the same number.
 * State is persisted in chrome.storage.local so a reload is survivable.
 */

(() => {
  if (window.__mtCollectorLoaded) return; // guard against double-injection
  window.__mtCollectorLoaded = true;

  const RESULT_TIMEOUT_MS = 30000; // wait this long for results after clicking Search
  const POLL_INTERVAL_MS = 150;
  const ITEM_DELAY_MS = 15000; // Page method: pause between filing numbers
  // ----- Search-filter method (one search, then one detail call per row) -----
  const FILTER_QUERY_TYPE_ID = '1011';
  const FILTER_CALL_DELAY_MS = 60 * 1000; // 1 minute between API calls
  const FILTER_RETRY_MS = 4 * 60 * 1000; // a failed call is retried after 4 minutes
  const FILTER_REST_EVERY_CALLS = 10; // after this many API calls…
  const FILTER_REST_MS = 2 * 60 * 1000; // …rest 2 minutes
  const REST_EVERY_ITEMS = 5; // Page method: after this many items…
  const REST_MS = 2 * 60 * 1000; // …rest this long (2 minutes)
  const ACTION_DELAY_MS = 3000; // Page method: pause after every action (type, Search, row click, close)
  // When the site returns its "An error has occurred." page, back off this long
  // before retrying the SAME number (320,000 ms = 320 s), then carry on.
  const ERROR_PAUSE_MS = 320 * 1000;
  const PAUSE_TICK_MS = 15000; // refresh the countdown / re-check Stop this often while paused
  const STORAGE_KEY = 'mtCollectorState';
  const DEFAULT_PREFIX = 'C';

  // ----- API method -----
  const API_URL = 'https://biz.sosmt.gov/api/Records/businesssearch';
  // Per-record detail endpoint, keyed by the search row's internal ID:
  //   GET https://biz.sosmt.gov/api/FilingDetail/business/<id>/false
  const DETAIL_BASE = 'https://biz.sosmt.gov/api/FilingDetail/business';
  const API_QUERY_TYPE_ID = 1010; // search by filing number
  const API_FETCH_TIMEOUT_MS = 15000; // abort a single request after this long → treated as an error
  const API_DELAY_MS = 10000; // normal pause between API searches (3s per request)
  const API_LONG_DELAY_MS = 25000; // longer breather to dodge rate-limiting…
  const API_LONG_DELAY_EVERY = 5; // …taken once every this many searches
  const API_RETRY_DELAY_MS = 120000; // wait this long before retrying a failed search/detail fetch (35s on error)
  const API_MAX_ATTEMPTS = 30; // retry a failed search/detail fetch this many times before giving up

  const defaultState = () => ({
    running: false,
    prefix: DEFAULT_PREFIX,
    numLength: 7, // width of the numeric part, preserved across increments
    baseNumber: null,
    currentNumber: null, // numeric part as an integer; padded when searched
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

  // ---------- responses read by page-hook.js (MAIN world) ----------
  // The site's own app sends the search / detail requests (with its own
  // headers, incl. x-mt-att). page-hook.js passes a copy of each response here.
  const captured = { search: [], detail: [] };
  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (ev.source !== window || !d || d.__mtHook !== true) return;
    const entry = { at: Date.now(), url: d.url, status: d.status, body: d.body, req: d.req };
    const list = /FilingDetail/i.test(d.url) ? captured.detail : captured.search;
    list.push(entry);
    if (list.length > 20) list.shift();
  });
  const findCaptured = (list, since, test) => {
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      if (e.at >= since && test(e)) return e;
    }
    return null;
  };
  const DETAIL_WAIT_MS = 20000; // wait for the page's own detail response after opening a row

  /** Full filing number for a numeric value, e.g. (C, 7, 1600001) → "C1600001". */
  const filingNo = (n) => state.prefix + String(n).padStart(state.numLength, '0');

  // ---------- messaging with popup ----------

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message) return;
    switch (message.type) {
      case 'START':
        startRun(message.baseNumber, message.method, message.filter);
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
      .catch(() => {});
  }

  // ---------- run control ----------

  function startRun(rawBase, method, filter) {
    if (state.running) return;
    if (method === 'filter') return startFilterRun(filter);
    // Accept "C1600000", "c1600000" or plain "1600000" (prefix defaults to C).
    const match = String(rawBase ?? '')
      .trim()
      .toUpperCase()
      .match(/^([A-Z]*)\s*(\d{1,12})$/);
    if (!match) {
      state.lastMessage = 'Invalid start number';
      broadcast('Invalid start number (expected e.g. C1600000)');
      return;
    }
    state = defaultState();
    state.running = true;
    state.prefix = match[1] || DEFAULT_PREFIX;
    state.numLength = match[2].length; // preserve entered width (incl. leading zeros)
    state.baseNumber = Number(match[2]);
    state.currentNumber = state.baseNumber;
    state.method = method === 'api' ? 'api' : 'dom';
    state.lastMessage = `Starting at ${filingNo(state.baseNumber)} (${state.method.toUpperCase()})`;
    broadcast(`Run started at ${filingNo(state.baseNumber)} via ${state.method.toUpperCase()}`);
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

  // ---------- search-filter method ----------

  /** "2026-11-18" or "11/18/2026" → "11/18/2026"; '' when blank/invalid. */
  function toUsDate(v) {
    const t = String(v || '').trim();
    let m = t.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) return `${m[2]}/${m[3]}/${m[1]}`;
    m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (m) return `${m[1].padStart(2, '0')}/${m[2].padStart(2, '0')}/${m[3]}`;
    return '';
  }

  function startFilterRun(filter) {
    const f = filter || {};
    const searchValue = String(f.searchValue || '').trim();
    const filingTypeId = String(f.filingTypeId || '').trim();
    const startDate = toUsDate(f.startDate);
    if (!searchValue || !/^\d+$/.test(filingTypeId) || (f.startDate && !startDate)) {
      state.lastMessage = 'Invalid filter';
      broadcast('Invalid filter: need a search value, a numeric filing type ID and a valid start date');
      return;
    }
    state = defaultState();
    state.running = true;
    state.method = 'filter';
    state.filter = { searchValue, filingTypeId, startDate };
    state.queue = null; // rows from the one search, filled on the first call
    state.queueIndex = 0;
    state.apiCalls = 0;
    state.lastMessage = `Filter search "${searchValue}", type ${filingTypeId}, from ${startDate || 'any date'}`;
    broadcast(`Run started: ${state.lastMessage}`);
    runFilterLoop(++loopToken);
  }

  /** Waits `ms` as a persisted pause (Stop-responsive, survives reload). */
  async function filterPause(token, ms, reason) {
    state.pausedUntil = Date.now() + ms;
    state.pauseReason = reason;
    if (!(await waitOutPause(token))) return false;
    state.pausedUntil = null;
    state.pauseReason = null;
    return true;
  }

  /**
   * Paces every API call: 1 minute after the previous call, or a 2-minute
   * rest after every 10th call. A retry wait already counts as the wait.
   * `waitedFor` remembers which call the last wait was for, so a reload
   * mid-wait (resumed at loop start) doesn't wait twice.
   */
  async function beforeFilterCall(token) {
    if (state.apiCalls > 0 && state.waitedFor !== state.apiCalls) {
      const rest = state.apiCalls % FILTER_REST_EVERY_CALLS === 0;
      state.waitedFor = state.apiCalls;
      if (rest) broadcast(`${state.apiCalls} API calls done — resting ${formatDuration(FILTER_REST_MS)}`);
      if (!(await filterPause(token, rest ? FILTER_REST_MS : FILTER_CALL_DELAY_MS, rest ? 'rest' : 'delay'))) {
        return false;
      }
    }
    return state.running && token === loopToken;
  }

  /** true when the backend already has this filing number; false otherwise or on error. */
  async function existsInBackend(fileNumber) {
    if (!fileNumber) return false;
    try {
      const r = await chrome.runtime.sendMessage({ type: 'CHECK_EXISTS', fileNumber });
      if (r && r.ok) return r.exists;
      broadcast(`Database check failed for ${fileNumber} (${r && r.error}) — fetching it anyway`);
    } catch (err) {
      broadcast(`Database check failed for ${fileNumber} (${err.message}) — fetching it anyway`);
    }
    return false;
  }

  async function runFilterLoop(token) {
    // A reload mid-wait resumes the remaining pause first.
    if (state.pausedUntil && Date.now() < state.pausedUntil) {
      if (!(await waitOutPause(token))) return;
      state.pausedUntil = null;
      state.pauseReason = null;
    }

    // Step 1: the one search.
    while (!state.queue && state.running && token === loopToken) {
      if (!(await beforeFilterCall(token))) return;
      const f = state.filter;
      broadcast(`Searching "${f.searchValue}" (type ${f.filingTypeId}, from ${f.startDate || 'any date'})…`);
      const data = await fetchSearchData(f.searchValue, {
        QUERY_TYPE_ID: FILTER_QUERY_TYPE_ID,
        FILING_TYPE_ID: f.filingTypeId,
        FILING_DATE: { start: f.startDate || null, end: null },
      });
      state.apiCalls++;
      if (token !== loopToken) return;
      if (!data) {
        state.errors++;
        broadcast(`Search API error — retrying in ${formatDuration(FILTER_RETRY_MS)}`);
        state.waitedFor = state.apiCalls; // the retry wait replaces the normal delay
        if (!(await filterPause(token, FILTER_RETRY_MS, 'error'))) return;
        continue;
      }
      const rows = data.rows && typeof data.rows === 'object' ? data.rows : {};
      state.queue = Object.keys(rows)
        .map((key) => ({ ...rows[key], ID: rows[key] && rows[key].ID != null ? rows[key].ID : key }))
        .sort((a, b) => (a.SORT_INDEX ?? 0) - (b.SORT_INDEX ?? 0));
      state.queueIndex = 0;
      broadcast(`Search returned ${state.queue.length} businesses — fetching details one by one`);
    }

    // Step 2: one detail call per row.
    while (state.running && token === loopToken && state.queueIndex < state.queue.length) {
      const row = state.queue[state.queueIndex];
      const record = apiRowToRecord(row);
      state.currentDisplay = `${state.queueIndex + 1}/${state.queue.length} ${record.fileNumber}`;

      // Already in the database (live or archived)? Skip it without calling
      // the MT site, so no 1-minute wait is spent on it. Backend checks are
      // not paced. If the check itself fails, fetch anyway (the save dedupes).
      const known = await existsInBackend(record.fileNumber);
      if (token !== loopToken) return;
      if (known) {
        state.duplicates++;
        state.queueIndex++;
        broadcast(`${state.currentDisplay}: already in database — skipped`);
        continue;
      }

      if (!(await beforeFilterCall(token))) return;
      state.lastMessage = `Detail ${state.currentDisplay}`;
      broadcast(`Detail ${state.currentDisplay}…`);
      const list = await fetchDetailList(row.ID);
      state.apiCalls++;
      if (token !== loopToken) return;
      if (!list) {
        state.errors++;
        broadcast(`Detail API error for ${record.fileNumber} — retrying in ${formatDuration(FILTER_RETRY_MS)}`);
        state.waitedFor = state.apiCalls;
        if (!(await filterPause(token, FILTER_RETRY_MS, 'error'))) return;
        continue; // same row
      }
      applyDetail(record, list, row.ID);
      state.found++;
      // searchedNumber 'filter' (no digits) keeps these out of the backend's
      // filing-number resume point, so the number-by-number runs don't jump ahead.
      await saveRow(record, 'filter');
      state.queueIndex++;
      broadcast(null);
    }

    if (state.running && token === loopToken) {
      stopRun(`Filter done: ${state.queue.length} businesses (${state.saved} new, ${state.duplicates} already saved)`);
    }
  }

  async function runLoop(token) {
    if (state.method === 'filter') return runFilterLoop(token);
    // No miss limit for MT: the run continues until stopped from the popup.
    while (state.running && token === loopToken) {
      // If a previous site error left us in a back-off window (possibly carried
      // across a page reload), wait it out before touching the page again.
      if (state.pausedUntil && Date.now() < state.pausedUntil) {
        if (!(await waitOutPause(token))) return;
      }
      state.pausedUntil = null;

      const query = filingNo(state.currentNumber);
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
        state.pauseReason = 'error';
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
      if (state.method !== 'api' && state.processed % REST_EVERY_ITEMS === 0) {
        // Page method: 2-minute rest after every 5 items (persisted, so a
        // reload mid-rest resumes the remaining wait).
        state.pausedUntil = Date.now() + REST_MS;
        state.pauseReason = 'rest';
        broadcast(`Rest: ${REST_EVERY_ITEMS} items done — resting ${formatDuration(REST_MS)}`);
        if (!(await waitOutPause(token))) return;
        state.pausedUntil = null;
        state.pauseReason = null;
      } else {
        await sleep(interSearchDelay());
      }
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
    return ITEM_DELAY_MS;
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
      state.lastMessage =
        state.pauseReason === 'rest'
          ? `Resting — resuming in ${formatDuration(remaining)}`
          : state.pauseReason === 'delay'
            ? `Next API call in ${formatDuration(remaining)}`
            : `Paused after error — retrying in ${formatDuration(remaining)}`;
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
    const payload = { ...row, category: 'mt', searchedNumber: query };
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
  //
  // Browser-based: everything is read from the rendered page. Each action
  // (type, click Search, click the row, close the drawer) is followed by an
  // ACTION_DELAY_MS pause; ITEM_DELAY_MS separates filing numbers.

  function getSearchInput() {
    return document.querySelector('input.search-input');
  }

  function getSearchButton() {
    return (
      document.querySelector('button.search-button') ||
      document.querySelector('button[aria-label="Execute search"]')
    );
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

  const resultRows = () =>
    Array.from(document.querySelectorAll('table.div-table tbody.div-table-body tr'));

  /** A search/detail response with an error status (e.g. 429) seen since `since`. */
  function erroredResponseSince(since) {
    const bad = (e) => e.status && e.status >= 400;
    return findCaptured(captured.search, since, bad) || findCaptured(captured.detail, since, bad);
  }

  /**
   * Types the number, clicks Search, then waits for one of:
   *   - a result row whose "(C…)" equals the query → open its details → record
   *   - "No results were found for "<query>"" → null (miss)
   *   - fresh results without an exact match → null (miss)
   *   - the error page / an error response (429 etc.) → 'error'
   */
  async function searchAndExtract(query) {
    const input = getSearchInput();
    if (!input) {
      throw new Error('Search input not found — is this the business search page?');
    }

    closeDrawer(); // a leftover drawer from the previous item
    input.focus();
    setNativeValue(input, query);
    await sleep(ACTION_DELAY_MS);
    if (!state.running) return null;

    const button = getSearchButton();
    if (!button) throw new Error('Search button not found');

    const rowsBefore = resultRows()[0] || null;
    const errorBefore = currentErrorEl();
    const clickedAt = Date.now();
    button.click();

    const want = query.toUpperCase();
    const deadline = Date.now() + RESULT_TIMEOUT_MS;
    let outcome;
    while (Date.now() < deadline && state.running) {
      if (erroredResponseSince(clickedAt)) { outcome = 'error'; break; }
      const errEl = currentErrorEl();
      if (errEl && errEl !== errorBefore) { outcome = 'error'; break; }

      const match = resultRows().find((tr) => rowFileNumber(tr) === want);
      if (match) { outcome = match; break; }

      if (hasEmptyResultsFor(query)) { outcome = null; break; }

      const first = resultRows()[0] || null;
      if (first && first !== rowsBefore && rowFileNumber(first)) { outcome = null; break; }

      await sleep(POLL_INTERVAL_MS);
    }
    if (outcome === undefined) return 'error'; // no answer in time → treat as a site problem, retry
    if (!outcome || outcome === 'error') return outcome;

    // Hit: read the row, then open its details drawer.
    const record = rowToRecord(outcome);
    await sleep(ACTION_DELAY_MS);
    if (!state.running) return record;
    const detail = await openDetailDrawer(outcome, want);
    if (detail === 'error') return 'error';
    if (detail) applyDetail(record, detail, '');
    else broadcast(`Details for ${query} did not open — saved with result-row data only`);
    await sleep(ACTION_DELAY_MS);
    closeDrawer();
    await sleep(ACTION_DELAY_MS);
    return record;
  }

  /**
   * Clicks the row's first column (div.interactive-cell-button) and waits for
   * the drawer whose title names this filing number. Returns the details as
   * [{LABEL, VALUE}], 'error', or null if it never opened (tries twice).
   */
  async function openDetailDrawer(tr, want) {
    for (let attempt = 1; attempt <= 2 && state.running; attempt++) {
      const row = resultRows().find((r) => rowFileNumber(r) === want) || tr;
      const opener =
        row.querySelector('td .interactive-cell-button') ||
        row.querySelector('td [role="button"]') ||
        row.querySelector('td');
      const clickedAt = Date.now();
      opener.click();
      const deadline = clickedAt + DETAIL_WAIT_MS;
      while (Date.now() < deadline && state.running) {
        if (erroredResponseSince(clickedAt)) return 'error';
        const list = readDrawer(want);
        if (list) return list;
        await sleep(POLL_INTERVAL_MS);
      }
      broadcast(`Details for ${want} not shown yet (try ${attempt}/2)`);
      closeDrawer();
      await sleep(ACTION_DELAY_MS);
    }
    return null;
  }

  /** Reads table.details-list from the open drawer if its title names `want`. */
  function readDrawer(want) {
    const drawers = document.querySelectorAll('.drawer-inner-wrapper');
    for (const d of drawers) {
      const title = (d.querySelector('.title-box h2')?.textContent || '').toUpperCase();
      if (!title.includes(`(${want})`)) continue;
      const rows = d.querySelectorAll('table.details-list tr.detail, table.details-list tr');
      const list = [];
      for (const r of rows) {
        const label = r.querySelector('td.label');
        const value = r.querySelector('td.value');
        if (!label || !value) continue;
        list.push({ LABEL: label.textContent.trim(), VALUE: (value.textContent || '').trim() });
      }
      if (list.length) return list;
    }
    return null;
  }

  /** Closes the details drawer if open. */
  function closeDrawer() {
    const btn = document.querySelector('.drawer-inner-wrapper .title-box button.close-button, .drawer-inner-wrapper button[aria-label="Close"]');
    if (btn) btn.click();
  }

  /** "(C1696404)" from the row's first cell, upper-cased, or ''. */
  function rowFileNumber(tr) {
    const t = (tr.querySelector('td span.cell')?.textContent || '').trim();
    const m = t.match(/\(([A-Za-z0-9]+)\)\s*$/);
    return m ? m[1].toUpperCase() : '';
  }

  /**
   * "No results were found for "C1696390"" — only trusted when it names the
   * searched value (the previous search's message lingers until replaced).
   */
  function hasEmptyResultsFor(query) {
    const els = document.querySelectorAll('.empty-placeholder-wrapper, #empty-placeholder');
    for (const el of els) {
      if (el.classList.contains('error')) continue;
      const text = el.textContent || '';
      if (/an error has occurred/i.test(text)) continue;
      if (/no results were found/i.test(text) && text.toUpperCase().includes(query.toUpperCase())) {
        return true;
      }
    }
    return false;
  }

  /** The site's "An error has occurred." / too-many-requests box, or null. */
  function currentErrorEl() {
    const el = document.querySelector('.empty-placeholder-wrapper.error');
    if (el) return el;
    for (const any of document.querySelectorAll('.empty-placeholder-wrapper, #empty-placeholder')) {
      if (/an error has occurred|too many requests/i.test(any.textContent || '')) return any;
    }
    return null;
  }

  /**
   * Result row columns: 0 "Form Info" (span.cell "NAME (C1696404)" + span.cell
   * entity type), 1 Status, 2 Registration Date, 3 Agent.
   */
  function rowToRecord(tr) {
    const cells = tr.querySelectorAll('td');
    const spans = cells[0] ? cells[0].querySelectorAll('span.cell') : [];
    const title = (spans[0]?.textContent || '').trim();
    const entityType = (spans[1]?.textContent || '').trim();
    const m = title.match(/^(.*)\(([A-Za-z0-9]+)\)\s*$/);
    const cellText = (i) => (cells[i] ? cells[i].textContent : '').replace(/\s+/g, ' ').trim();
    return {
      fileNumber: m ? m[2].toUpperCase() : '',
      name: m ? m[1].trim() : title,
      formerName: '',
      initialFilingDate: cellText(2),
      status: cellText(1),
      entityType,
      formedIn: 'MONTANA',
      address: '',
      city: '',
      state: '',
      zip: '',
      registeredAgent: cellText(3),
    };
  }

  // ---------- API method ----------

  /** One search POST. Returns the parsed body on success, or null on ANY
   *  failure (network, timeout, non-2xx, bad JSON) so the caller can retry. */
  async function fetchSearchData(query, overrides = {}) {
    const body = JSON.stringify({
      SEARCH_VALUE: String(query),
      QUERY_TYPE_ID: API_QUERY_TYPE_ID,
      FILING_TYPE_ID: '0',
      FILING_SUBTYPE_ID: '0',
      STATUS_ID: '0',
      STATE: '',
      COUNTY: '',
      CRA_SEARCH_YN: false,
      // No date constraints — match a filing number regardless of when it was filed.
      FILING_DATE: { start: null, end: null },
      EXPIRATION_DATE: { start: null, end: null },
      ...overrides,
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
          Accept: '*/*',
          Authorization: 'undefined',
        },
        body,
        signal: controller.signal,
      });
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
    if (!resp.ok) return null;
    try {
      return await resp.json();
    } catch {
      return null;
    }
  }

  /**
   * Looks the number up via the site's JSON endpoint. Same-origin (the content
   * script runs on biz.sosmt.gov), so no CORS. Retries the request (10s apart)
   * on transient errors. Returns:
   *   - a record object  → an exact match was found (hit; enriched from detail)
   *   - null             → no rows, or rows but none match exactly (miss)
   *   - 'error'          → still failing after all retries (back off & retry)
   */
  async function searchViaApi(query) {
    let data = null;
    for (let attempt = 1; attempt <= API_MAX_ATTEMPTS && state.running; attempt++) {
      data = await fetchSearchData(query);
      if (data) break;
      if (attempt < API_MAX_ATTEMPTS && state.running) {
        broadcast(
          `Search API error for ${query} (try ${attempt}/${API_MAX_ATTEMPTS}) — retrying in ${Math.round(API_RETRY_DELAY_MS / 1000)}s`
        );
        await sleep(API_RETRY_DELAY_MS);
      }
    }
    if (!data) return 'error'; // exhausted retries → runLoop's back-off

    const rows = data.rows;
    if (!rows || typeof rows !== 'object') return null;
    const keys = Object.keys(rows);
    if (keys.length === 0) return null; // empty result → miss

    const want = String(query).toUpperCase();
    for (const key of keys) {
      const item = rows[key];
      const record = apiRowToRecord(item);
      if (record && record.fileNumber === want) {
        // Second call: pull the full filing detail (Mailing Address, etc.) via
        // the row's internal ID. Retries internally; best-effort beyond that.
        await enrichFromDetail(record, item.ID != null ? item.ID : key);
        return record;
      }
    }
    return null; // rows returned but none is an exact match → miss
  }

  /** One detail fetch. Returns the DRAWER_DETAIL_LIST array, or null on ANY
   *  failure (network, timeout, non-2xx, bad JSON, missing list). */
  async function fetchDetailList(id) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), API_FETCH_TIMEOUT_MS);
    let resp;
    try {
      resp = await fetch(`${DETAIL_BASE}/${encodeURIComponent(id)}/false`, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: '*/*', Authorization: 'undefined' },
        signal: controller.signal,
      });
    } catch {
      return null;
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

  /**
   * Fetches the filing-detail drawer for a row's internal ID and merges the
   * Mailing Address (and a few other fields) into `record`. Retries the detail
   * request (10s apart) on transient errors; if it ultimately fails, the
   * search-row data is kept (a hit is never lost).
   */
  async function enrichFromDetail(record, id) {
    if (id == null || id === '') return;

    let list = null;
    for (let attempt = 1; attempt <= API_MAX_ATTEMPTS && state.running; attempt++) {
      list = await fetchDetailList(id);
      if (list) break;
      if (attempt < API_MAX_ATTEMPTS && state.running) {
        broadcast(
          `Detail API error for ${record.fileNumber} (try ${attempt}/${API_MAX_ATTEMPTS}) — retrying in ${Math.round(API_RETRY_DELAY_MS / 1000)}s`
        );
        await sleep(API_RETRY_DELAY_MS);
      }
    }
    if (!list) {
      broadcast(`Detail unavailable for ${record.fileNumber} — saved with search-row data only`);
      return;
    }
    applyDetail(record, list, id);
  }

  /** Merges a DRAWER_DETAIL_LIST into the record (shared by both methods). */
  function applyDetail(record, list, id) {
    const get = (label) => {
      const found = list.find(
        (d) => d && String(d.LABEL || '').trim().toLowerCase() === label.toLowerCase()
      );
      return found && found.VALUE != null ? String(found.VALUE).trim() : '';
    };

    const entityType = get('Entity Type');
    const entitySubType = get('Entity SubType');
    const status = get('Status');
    const formedIn = get('Formed In');
    const managedBy = get('Managed By');
    const principal = get('Principal Address');
    const mailing = get('Mailing Address');
    const regDate = get('Registration Date');
    const arDue = get('AR Due Date');
    const agentBlock =
      get('Commercial Registered Agent') ||
      get('Noncommercial Registered Agent') ||
      get('Registered Agent');

    if (entityType) record.entityType = entityType;
    if (status) record.status = status;
    if (formedIn) record.formedIn = formedIn;
    if (regDate) record.initialFilingDate = regDate;

    // Mailing Address → the standard street/city/state/zip columns (the
    // requested field). Fall back to Principal only if there's no mailing one.
    const addr = parseAddress(mailing) || parseAddress(principal);
    if (addr) {
      record.address = addr.full;
      record.street = addr.street;
      record.city = addr.city;
      record.state = addr.state;
      record.zip = addr.zip;
    }
    // Keep the clean agent name from the search row; otherwise pull it out of
    // the multi-line registered-agent block.
    if (!record.registeredAgent && agentBlock) {
      record.registeredAgent = extractAgentName(agentBlock);
    }

    // Preserve the whole detail drawer (incl. mailing address & AR due date,
    // which have no standard column) in `raw`.
    record.raw = {
      detailId: id,
      filingNumber: get('Filing Number'),
      entityType,
      entitySubType,
      status,
      managedBy,
      formedIn,
      principalAddress: principal,
      mailingAddress: mailing,
      registrationDate: regDate,
      arDueDate: arDue,
      registeredAgent: agentBlock,
    };
  }

  /**
   * Parses an address VALUE like "309 WISCONSIN AVE #13\nWHITEFISH, MT 59937"
   * into { street, city, state, zip, full }. Returns null for blank / "N/A".
   */
  function parseAddress(value) {
    const v = String(value || '').trim();
    if (!v || /^n\/?a$/i.test(v)) return null;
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
   * "Commercial\nCRA1305198\nDIRT LEGAL REGISTERED AGENT LLC\n…" — the first
   * line that isn't the commercial/noncommercial flag or a registration number.
   */
  function extractAgentName(block) {
    const lines = String(block || '').split('\n').map((s) => s.trim()).filter(Boolean);
    for (const line of lines) {
      if (/^(non)?commercial$/i.test(line)) continue;
      if (/^[A-Z]{0,4}\d+$/i.test(line)) continue; // registration number e.g. CRA1305198
      return line;
    }
    return '';
  }

  /** Maps a single API row object to the same shape rowToRecord() returns. */
  function apiRowToRecord(r) {
    if (!r) return null;
    const titleSrc = Array.isArray(r.TITLE)
      ? r.TITLE
      : Array.isArray(r.ROW_TITLE)
        ? r.ROW_TITLE
        : [r.TITLE];
    const title = (titleSrc[0] || '').trim();
    const entityType = (titleSrc[1] || '').trim();

    // "OMBRAK TECHNOLOGY LLC (C1646500)" → name + filing number.
    const match = title.match(/^(.*)\(([A-Za-z0-9]+)\)\s*$/);
    const name = match ? match[1].trim() : title;
    let fileNumber = match ? match[2].toUpperCase() : '';
    if (!fileNumber && r.RECORD_NUM) fileNumber = String(r.RECORD_NUM).toUpperCase();

    return {
      fileNumber,
      name,
      formerName: '',
      initialFilingDate: r.FILING_DATE || '',
      status: r.STATUS || '',
      entityType: entityType || r.ENTITY_TYPE || '',
      formedIn: 'MONTANA',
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
      state.lastMessage = `Resumed at ${filingNo(state.currentNumber)} after page reload`;
      broadcast(state.lastMessage);
      setTimeout(() => runLoop(++loopToken), 2000);
    }
  });

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
})();
