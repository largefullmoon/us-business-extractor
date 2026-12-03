/**
 * Content script for https://comptroller.texas.gov/taxes/franchise/account-status/search
 *
 * Texas Comptroller franchise-tax account lookup. API-ONLY: there is no page
 * scraping. The content script runs on comptroller.texas.gov and calls the
 * site's own JSON endpoints, which live on the SAME origin (no CORS):
 *   1. Resolve a file number → Taxpayer ID:
 *        GET https://comptroller.texas.gov/data-search/franchise-tax?fileNumber=<fileNumber>
 *        → { success: true, data: [{ name, taxpayerId, mailingAddressZip }], count: 1 }
 *        (empty result: { success: true, data: [], count: 0 })
 *   2. Fetch the full record by Taxpayer ID:
 *        GET https://comptroller.texas.gov/data-search/franchise-tax/<taxpayerId>
 *
 * Automation loop:
 *   1. Receives a starting file number from the popup (e.g. 0806661824).
 *   2. Looks it up via endpoint #1 to get the Taxpayer ID. An empty data array
 *      means no entity for that file number → miss.
 *   3. Fetches the full record via endpoint #2 and saves it to the backend
 *      (category "tx"); the full API payload is also sent as `raw`.
 *   4. The file number is incremented by 1 (width preserved) and the search
 *      repeats. No miss limit — the run continues until you press Stop. An API
 *      error backs off briefly and retries the SAME file number (never skips,
 *      never counts as a miss).
 *
 * State is persisted in chrome.storage.local so a manual reload is survivable.
 */

(() => {
  if (window.__txCollectorLoaded) return; // guard against double-injection
  window.__txCollectorLoaded = true;

  const STORAGE_KEY = 'txCollectorState';
  const API_BASE = 'https://comptroller.texas.gov/data-search/franchise-tax';
  const API_FETCH_TIMEOUT_MS = 15000; // abort a single request after this long → treated as an error
  const API_DELAY_MS = 600; // normal pause between searches
  const API_LONG_DELAY_MS = 20000; // longer breather to dodge rate-limiting…
  const API_LONG_DELAY_EVERY = 10; // …taken once every this many searches
  const API_ERROR_PAUSE_MS = 20000; // back off this long after an API error, then retry the SAME id

  const defaultState = () => ({
    running: false,
    numLength: 10, // width of the file number, preserved across increments
    baseNumber: null,
    currentNumber: null, // file number as an integer; padded when searched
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

  /** Full file number for a numeric value, padded to the entered width. */
  const fileNo = (n) => String(n).padStart(state.numLength, '0');

  // ---------- messaging with popup ----------

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message) return;
    switch (message.type) {
      case 'START':
        startRun(message.baseNumber);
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

  function startRun(rawBase) {
    if (state.running) return;
    const digits = String(rawBase ?? '').replace(/\D/g, '');
    const baseNumber = Number(digits);
    if (!digits || !Number.isSafeInteger(baseNumber) || baseNumber <= 0) {
      state.lastMessage = 'Invalid start number';
      broadcast('Invalid file number (expected digits, e.g. 0806661824)');
      return;
    }
    state = defaultState();
    state.running = true;
    state.numLength = digits.length; // preserve entered width (incl. leading zeros)
    state.baseNumber = baseNumber;
    state.currentNumber = baseNumber;
    state.lastMessage = `Starting at ${fileNo(baseNumber)}`;
    broadcast(`Run started at ${fileNo(baseNumber)}`);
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
    // No miss limit: the run continues until stopped from the popup.
    while (state.running && token === loopToken) {
      const query = fileNo(state.currentNumber);
      state.lastMessage = `Searching ${query} (miss streak ${state.missStreak})`;
      broadcast(`Searching ${query}…`);

      let outcome = null;
      try {
        outcome = await searchViaApi(query);
      } catch (err) {
        state.errors++;
        broadcast(`Error on ${query}: ${err.message}`);
      }

      if (token !== loopToken) return; // stopped while waiting

      if (outcome === 'error') {
        // Network/HTTP/parse failure — back off and retry the SAME file number.
        // Don't advance and don't count it as a miss.
        state.errors++;
        broadcast(
          `API error on ${query} — retrying in ${Math.round(API_ERROR_PAUSE_MS / 1000)}s`
        );
        await sleep(API_ERROR_PAUSE_MS);
        continue;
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
   * Pause before the next search. Runs fast (API_DELAY_MS) but takes a longer
   * breather (API_LONG_DELAY_MS) once every API_LONG_DELAY_EVERY searches to
   * avoid tripping the site's rate-limiting.
   */
  function interSearchDelay() {
    if (state.processed > 0 && state.processed % API_LONG_DELAY_EVERY === 0) {
      return API_LONG_DELAY_MS;
    }
    return API_DELAY_MS;
  }

  async function saveRow(row, query) {
    const payload = { ...row, category: 'tx', searchedNumber: query };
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

  // ---------- API method ----------

  /**
   * One same-origin GET. Returns:
   *   - a parsed JSON object → the body (caller inspects success/data)
   *   - null                 → a definitive no-data answer (404, or empty/non-JSON
   *                            body on a 2xx)
   *   - 'error'              → network/timeout/HTTP failure with no usable body (retry)
   */
  async function apiGet(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), API_FETCH_TIMEOUT_MS);
    let resp;
    try {
      resp = await fetch(url, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json, text/plain, */*' },
        signal: controller.signal,
      });
    } catch {
      return 'error'; // network failure or aborted (timeout)
    } finally {
      clearTimeout(timer);
    }

    if (resp.status === 404) return null; // nothing there → miss

    // Parse the body REGARDLESS of HTTP status — the site returns meaningful
    // JSON (incl. { success: false, error: … }) even with a non-2xx status.
    let json = null;
    try {
      json = await resp.json();
    } catch {
      json = null; // not JSON
    }
    if (json) return json;
    // No JSON body: non-2xx is a transient failure (retry); 2xx is just a miss.
    return resp.ok ? null : 'error';
  }

  /**
   * Two-step lookup. `query` is the padded file number. Returns:
   *   - a record object  → file number resolved to a Taxpayer ID with a record (hit)
   *   - null             → no entity for the file number, or success:false (skip, no retry)
   *   - 'error'          → network/timeout/HTTP failure with no usable body (retry)
   */
  async function searchViaApi(query) {
    // Step 1: resolve the file number → Taxpayer ID.
    const lookup = await apiGet(`${API_BASE}?fileNumber=${encodeURIComponent(query)}`);
    if (lookup === 'error') return 'error';
    if (!lookup) return null; // 404 / empty body → miss

    // success:false (e.g. "not set up for Franchise Tax") → skip, don't retry.
    if (lookup.success === false) {
      if (lookup.error) broadcast(`Skipping ${query}: ${lookup.error}`);
      return null;
    }

    const list = Array.isArray(lookup.data) ? lookup.data : [];
    if (list.length === 0) return null; // { data: [], count: 0 } → no entity → miss

    const tpid = clean(list[0].taxpayerId).replace(/\D/g, '');
    if (!tpid) return null; // matched but no Taxpayer ID to fetch → miss

    // Step 2: fetch the full record by Taxpayer ID.
    const detail = await apiGet(`${API_BASE}/${tpid}`);
    if (detail === 'error') return 'error';
    if (!detail) return null;

    if (detail.success === false) {
      if (detail.error) broadcast(`Skipping ${query} (taxpayer ${tpid}): ${detail.error}`);
      return null;
    }

    if (detail.success !== true || !detail.data) return null; // miss
    const d = detail.data;
    if (!d.taxpayerId || String(d.taxpayerId).replace(/\D/g, '') !== tpid) {
      return null; // echoed a different id → miss
    }
    return apiDataToRecord(d);
  }

  const clean = (v) => (v == null ? '' : String(v).trim());

  /** Maps the API `data` object to the backend record shape (+ raw payload). */
  function apiDataToRecord(d) {
    const street = clean(d.mailingAddressStreet);
    const city = clean(d.mailingAddressCity);
    const stt = clean(d.mailingAddressState);
    const zip = [clean(d.mailingAddressZip), clean(d.mailingAddressZip4)]
      .filter(Boolean)
      .join('-');
    const address = [street, [city, stt].filter(Boolean).join(', '), zip]
      .filter(Boolean)
      .join(', ');

    return {
      fileNumber: clean(d.taxpayerId),
      name: clean(d.name),
      formerName: clean(d.dbaName), // "doing business as" name
      nameType: '',
      initialFilingDate: clean(d.effectiveSosRegistrationDate),
      status: clean(d.rightToTransactTX),
      entityType: '',
      formedIn: clean(d.stateOfFormation),
      address,
      street,
      city,
      state: stt,
      zip,
      registeredAgent: clean(d.registeredAgentName),
      // Keep the complete payload so TX-specific fields (feiNumber,
      // sosFileNumber, sosRegistrationStatus, taxId, officerInfo, …) are saved.
      raw: d,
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
