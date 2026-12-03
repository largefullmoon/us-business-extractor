/**
 * Content script for https://file.dos.pa.gov/search/business
 *
 * Two interchangeable scrape methods, chosen from the popup ("method"):
 *   - 'dom': drives the page UI — types into the search box, presses Enter and
 *     reads the rendered results table (the original behaviour).
 *   - 'api': calls the site's own JSON endpoint directly
 *     (POST /api/Records/businesssearch). Because the content script runs on
 *     file.dos.pa.gov, this is a SAME-ORIGIN request, so there is no CORS issue
 *     and no page interaction is needed — it is much faster.
 * Both methods produce the same record shape and feed the same hit/miss/save
 * pipeline, so everything downstream is identical.
 *
 * Automation loop:
 *   1. Receives a starting number (and the method) from the popup.
 *   2. Looks the number up via the chosen method.
 *   3. A result "counts" only when the returned record's file number (the
 *      digits in parentheses) equals the searched number — this prevents
 *      stale/fuzzy results from being treated as hits.
 *   4. On a hit: sends the first row's data to the backend (via the
 *      background service worker) and resets the miss counter.
 *      On a miss: increments the miss counter. A miss is recognised
 *      instantly via the #empty-placeholder element ("No results were
 *      found for <number>") — the number in that message is matched
 *      against the searched one, so a leftover placeholder from the
 *      previous search is never mistaken for this search's answer.
 *   5. Always moves on to number + 1.
 *   6. Runs until stopped manually from the popup (no miss limit —
 *      unlike the other state collectors).
 *   7. If the site returns its "An error has occurred." page, the run pauses
 *      for ERROR_PAUSE_MS (default 320,000 ms = 320 s) and then retries the
 *      SAME number — the number is not skipped and the miss streak is left
 *      untouched. The pause deadline is persisted, so it survives a reload.
 *
 * State is persisted in chrome.storage.local so the run survives an
 * accidental page reload and the popup can re-open at any time.
 */

(() => {
  if (window.__paCollectorLoaded) return; // guard against double-injection
  window.__paCollectorLoaded = true;

  const RESULT_TIMEOUT_MS = 20000; // safety net; misses normally resolve instantly
  const POLL_INTERVAL_MS = 150;
  const DELAY_BETWEEN_SEARCHES_MS = 10000; // pause before each next search
  // When the site returns its "An error has occurred." page, back off this long
  // before retrying the SAME number (320,000 ms = 320 s), then carry on.
  const ERROR_PAUSE_MS = 320 * 1000;
  const PAUSE_TICK_MS = 15000; // refresh the countdown / re-check Stop this often while paused
  const STORAGE_KEY = 'paCollectorState';

  // ----- API method -----
  const API_URL = 'https://file.dos.pa.gov/api/Records/businesssearch';
  const API_FILTER_TYPE_ID = '1'; // search by file/entity number
  const API_FETCH_TIMEOUT_MS = 15000; // abort a single request after this long → treated as an error
  const API_DELAY_MS = 5000; // normal pause between API searches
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
      .catch(() => {});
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
    // No miss limit for PA: the run continues until stopped from the popup.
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
    const payload = { ...row, category: 'pa', searchedNumber: query };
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

  // ---------- page automation ----------

  function getSearchInput() {
    return document.querySelector('input.search-input');
  }

  /** Set the input's value so that React/Vue change handlers fire. */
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

    // Fallbacks in case the app listens on form submit or a button instead.
    const button = document.querySelector(
      'button[type="submit"], .search-button, button[aria-label*="earch"]'
    );
    if (button) {
      button.click();
    } else {
      const form = input.closest('form');
      if (form) {
        try {
          form.requestSubmit
            ? form.requestSubmit()
            : form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        } catch {
          /* ignore */
        }
      }
    }
  }

  /**
   * Types the query, presses Enter, then polls until the first result row's
   * file number matches the query (hit), the empty placeholder names this
   * query (instant miss), a fresh non-matching result lands (miss), or the
   * timeout elapses (miss).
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
   * The PA app shows <div id="empty-placeholder" class="empty-placeholder-
   * wrapper"> with "No results were found for <number>" on a miss. It is
   * only trusted when it names the searched number — the previous search's
   * placeholder stays in the DOM until the new response replaces it, so a
   * bare visibility check would misread every follow-up search.
   */
  function hasEmptyResultsFor(query) {
    const el =
      document.getElementById('empty-placeholder') ||
      document.querySelector(
        '.empty-placeholder-wrapper, [class*="no-result"], [class*="noResult"], [class*="no-record"], [class*="empty-state"]'
      );
    if (!el || el.offsetParent === null) return false;
    // The site's error page reuses this wrapper class but carries no number, so
    // it would otherwise look like a generic "no results" — never read it that
    // way; the error path handles it separately.
    if (el.classList.contains('error') || /an error has occurred/i.test(el.textContent || '')) {
      return false;
    }
    const numbers = (el.textContent || '').match(/\d+/g) || [];
    if (numbers.includes(query)) return true; // explicitly about this search
    if (numbers.length === 0) return true; // generic indicator with nothing to verify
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

  function extractFirstRow() {
    const row = document.querySelector('table.div-table tbody.div-table-body tr');
    if (!row) return null;
    const cells = row.querySelectorAll('td');
    if (cells.length < 6) return null;

    const titleSpans = cells[0].querySelectorAll('span.cell');
    const title = (titleSpans[0]?.textContent || '').trim();
    const formerName = (titleSpans[1]?.textContent || '')
      .replace(/^Former Name:\s*/i, '')
      .trim();

    // "SOME BUSINESS NAME (1234567)" → name + fileNumber
    const match = title.match(/^(.*)\((\d+)\)\s*$/);
    const name = match ? match[1].trim() : title;
    const fileNumber = match ? match[2] : '';

    const cellText = (i) => (cells[i].textContent || '').replace(/\s+/g, ' ').trim();

    return {
      fileNumber,
      name,
      formerName,
      initialFilingDate: cellText(1),
      status: cellText(2),
      entityType: cellText(3),
      formedIn: cellText(4),
      address: cellText(5),
    };
  }

  // ---------- API method ----------

  /**
   * Looks the number up via the site's JSON endpoint. Same-origin (the content
   * script runs on file.dos.pa.gov), so no CORS. Returns:
   *   - a record object  → an exact match was found (hit)
   *   - null             → no rows, or rows but none match exactly (miss)
   *   - 'error'          → network/timeout/HTTP/parse failure (back off & retry)
   */
  async function searchViaApi(query) {
    const body = JSON.stringify({
      SEARCH_VALUE: String(query),
      SEARCH_FILTER_TYPE_ID: API_FILTER_TYPE_ID,
      FILING_TYPE_ID: '',
      STATUS_ID: '',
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

    // The endpoint fuzzy-matches, so only an exact file-number match is a hit.
    for (const key of keys) {
      const record = apiRowToRecord(rows[key]);
      if (record && record.fileNumber === String(query)) return record;
    }
    return null; // rows returned but none is an exact match → miss
  }

  /** Maps a single API row object to the same shape extractFirstRow() returns. */
  function apiRowToRecord(r) {
    if (!r) return null;
    const titleArr = Array.isArray(r.TITLE) ? r.TITLE : [r.TITLE];
    const title = (titleArr[0] || '').trim();
    const formerName = (titleArr[1] || '').trim();

    // "Back Room Holdings, LLC (15547518)" → name + file number.
    const match = title.match(/^(.*)\((\d+)\)\s*$/);
    const name = match ? match[1].trim() : title;
    let fileNumber = match ? match[2] : '';
    if (!fileNumber && r.RECORD_NUM) {
      fileNumber = String(r.RECORD_NUM).replace(/^0+/, ''); // "0015547518" → "15547518"
    }

    return {
      fileNumber,
      name,
      formerName,
      initialFilingDate: r.FILING_DATE || '',
      status: r.STATUS || '',
      entityType: r.ENTITY_TYPE || '',
      formedIn: r.FORMED_IN || '',
      address: r.AGENT || '',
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
