/**
 * Content script for https://bsd.sos.mo.gov/BusinessEntity/BESearch.aspx?SearchType=0
 *
 * Automation loop:
 *   1. Receives a starting charter number from the popup (e.g. LC014734325 —
 *      a letter prefix plus a 9-digit zero-padded number).
 *   2. Types it into the Business ID field and submits the search. Both
 *      happen back-to-back in the page's MAIN world (via the background
 *      worker + chrome.scripting), so the postback is identical to a
 *      manual search — see SUBMIT_SEARCH in background.js.
 *   3. The site is an ASP.NET WebForms app (Telerik RadGrid): a search can
 *      update the page in-place OR trigger a full page reload. Both are
 *      handled — state lives in chrome.storage.local, and `pendingQuery`
 *      marks a search whose result must be evaluated after a reload.
 *   4. A result counts as a hit only when the first row of the results
 *      grid has a Charter No. equal to the searched number. That row's
 *      business name, type, status, created date and registered agent are
 *      sent to the backend with category "mo".
 *   5. The numeric part is incremented by 1 (prefix kept) and the search
 *      repeats; stops after 30 consecutive misses (a hit resets the
 *      streak — same rule as the PA/MA collectors).
 */

(() => {
  if (window.__moCollectorLoaded) return; // guard against double-injection
  window.__moCollectorLoaded = true;

  const MAX_CONSECUTIVE_MISSES = 30;
  const RESULT_TIMEOUT_MS = 20000; // max wait for an in-place result
  const POLL_INTERVAL_MS = 300;
  const DELAY_BETWEEN_SEARCHES_MS = 1500; // be polite to the state's server
  const STORAGE_KEY = 'moCollectorState';
  const NUM_LENGTH = 9; // numeric part of charter numbers, zero-padded
  const DEFAULT_PREFIX = 'LC';

  const defaultState = () => ({
    running: false,
    prefix: DEFAULT_PREFIX,
    baseNumber: null,
    currentNumber: null, // numeric part as an integer; padded when typed
    pendingQuery: null, // full charter no. of a search resolving after reload
    retriedQuery: null, // query already re-submitted once after a stale response
    missStreak: 0,
    found: 0,
    saved: 0,
    duplicates: 0,
    errors: 0,
    lastMessage: 'Idle',
    finishedReason: null,
  });

  let state = defaultState();
  let loopToken = 0; // incremented on stop so an in-flight loop exits

  const charterNo = (n) => state.prefix + String(n).padStart(NUM_LENGTH, '0');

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

  function persist() {
    chrome.storage.local.set({ [STORAGE_KEY]: state });
  }

  function broadcast(logLine) {
    persist();
    // Popup may be closed; ignore "no receiver" errors.
    chrome.runtime
      .sendMessage({ type: 'PROGRESS', state, logLine })
      .catch(() => {});
  }

  // ---------- run control ----------

  function startRun(rawBase) {
    if (state.running) return;
    // Accept "LC014734325", "lc14734325" or plain "14734325".
    const match = String(rawBase ?? '')
      .trim()
      .toUpperCase()
      .match(/^([A-Z]{0,4})\s*0*(\d{1,9})$/);
    if (!match) {
      state.lastMessage = 'Invalid start number';
      broadcast('Invalid start number (expected e.g. LC014734325)');
      return;
    }
    state = defaultState();
    state.running = true;
    state.prefix = match[1] || DEFAULT_PREFIX;
    state.baseNumber = Number(match[2]);
    state.currentNumber = state.baseNumber;
    state.lastMessage = `Starting at ${charterNo(state.baseNumber)}`;
    broadcast(`Run started at ${charterNo(state.baseNumber)}`);
    runLoop(++loopToken);
  }

  function stopRun(reason) {
    if (!state.running) return;
    loopToken++;
    state.running = false;
    state.pendingQuery = null;
    state.finishedReason = reason;
    state.lastMessage = reason;
    broadcast(reason);
  }

  async function runLoop(token) {
    while (state.running && token === loopToken) {
      if (state.missStreak >= MAX_CONSECUTIVE_MISSES) {
        stopRun(
          `Done: ${MAX_CONSECUTIVE_MISSES} consecutive empty results ` +
            `(last try ${charterNo(state.currentNumber - 1)}).`
        );
        return;
      }

      const query = charterNo(state.currentNumber);
      state.lastMessage = `Searching ${query} (miss streak ${state.missStreak}/${MAX_CONSECUTIVE_MISSES})`;
      broadcast(`Searching ${query}…`);

      let outcome;
      try {
        outcome = await searchAndWait(query, token);
      } catch (err) {
        state.errors++;
        broadcast(`Error on ${query}: ${err.message}`);
        outcome = null;
      }

      if (token !== loopToken) return; // stopped while waiting
      // If the search triggered a full page reload, this script instance is
      // gone before we get here — the resume path below picks it up.

      // 'stale' = the results area never changed, i.e. the page never
      // answered this search. Re-submit it once instead of recording a
      // bogus miss against leftover rows.
      if (outcome === 'stale' && state.retriedQuery !== query) {
        state.retriedQuery = query;
        state.pendingQuery = null;
        broadcast(`No response for ${query} — retrying once`);
        await sleep(DELAY_BETWEEN_SEARCHES_MS);
        continue;
      }

      await handleOutcome(outcome && typeof outcome === 'object' ? outcome : null, query);
      await sleep(DELAY_BETWEEN_SEARCHES_MS);
    }
  }

  /** Records a hit/miss for `query` and advances to the next number. */
  async function handleOutcome(data, query) {
    if (data && data.fileNumber === query) {
      state.missStreak = 0;
      state.found++;
      await saveRecord(data, query);
    } else {
      state.missStreak++;
      broadcast(`No data for ${query} (streak ${state.missStreak}/${MAX_CONSECUTIVE_MISSES})`);
    }
    state.currentNumber++;
    state.pendingQuery = null;
    state.retriedQuery = null;
    broadcast(null);
  }

  async function saveRecord(data, query) {
    const payload = { ...data, category: 'mo', searchedNumber: query };
    try {
      const resp = await chrome.runtime.sendMessage({
        type: 'SAVE_BUSINESS',
        payload,
      });
      if (resp && resp.ok) {
        if (resp.duplicate) {
          state.duplicates++;
          broadcast(`Hit ${query}: "${data.name}" — already in backend, skipped`);
        } else {
          state.saved++;
          broadcast(`Hit ${query}: "${data.name}" — saved`);
        }
      } else {
        state.errors++;
        broadcast(`Hit ${query}: "${data.name}" — backend error: ${resp && resp.error}`);
      }
    } catch (err) {
      state.errors++;
      broadcast(`Hit ${query}: backend unreachable (${err.message})`);
    }
  }

  // ---------- page automation ----------

  const getIdInput = () => document.querySelector('input[id$="tbBusinessID"]');

  function getSearchButton() {
    // The live page's search control is NOT an <input>/<button> — it is a
    // styled link: <a id="..._stdbtnSearch_LinkStandardButton"
    // class="standard-button" href="javascript:WebForm_DoPostBackWithOptions(...)">.
    const explicit =
      document.querySelector('a[id$="stdbtnSearch_LinkStandardButton"]') ||
      document.querySelector('a[id*="stdbtnSearch"][href^="javascript:"]') ||
      document.querySelector('input[id$="btnSearch"]') ||
      document.querySelector('a[id$="btnSearch"]') ||
      document.querySelector('input[id$="SearchButton"]');
    if (explicit) return explicit;
    // Generic fallbacks: a "standard button" link or any submit-ish control
    // labelled "Search".
    return (
      [...document.querySelectorAll('a.standard-button')].find(
        (a) => /search/i.test(a.title || '') || /\bsearch\b/i.test(a.textContent || '')
      ) ||
      [...document.querySelectorAll('input[type="submit"], input[type="button"], button')].find(
        (b) => /^search$/i.test((b.value || b.textContent || '').trim())
      ) ||
      null
    );
  }

  /**
   * Fires the search exactly like a real user click. The button's href is
   * "javascript:WebForm_DoPostBackWithOptions(...)", which sets
   * __EVENTTARGET to the button and runs the vgBESearch validators before
   * posting back. WebForm_* only exists in the page world, so the href body
   * is executed via an injected inline script (same technique
   * setBusinessId() uses for $find); a content-script .click() on a
   * javascript: link is not guaranteed to run it.
   */
  function triggerSearch(button) {
    const href = button.getAttribute('href') || '';
    if (button.tagName === 'A' && /^javascript:/i.test(href)) {
      const code = href.replace(/^javascript:/i, '');
      const script = document.createElement('script');
      script.textContent = 'try{' + code + '}catch(e){}';
      (document.head || document.documentElement).appendChild(script);
      script.remove();
      return;
    }
    button.click();
  }

  /** Waits for the Business ID input to be present on the page. */
  async function ensureSearchForm() {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (getIdInput()) return true;
      await sleep(POLL_INTERVAL_MS);
    }
    return false;
  }

  /**
   * Runs one search and waits for its outcome on this page instance.
   * Returns the extracted first grid row on a hit, 'norecords' on a fresh
   * empty result, 'stale' when the results area never changed (the search
   * never fired/answered — retried once by the caller).
   * If the site responds with a full page reload, the navigation kills this
   * script — `pendingQuery` (persisted before submitting) lets the fresh
   * instance evaluate the result.
   */
  async function searchAndWait(query, token) {
    if (!(await ensureSearchForm())) {
      throw new Error('Business ID field not found — is this the BESearch page?');
    }

    const input = getIdInput();

    // Snapshot the results area so leftovers from the previous search are
    // never mistaken for this search's response (the old grid / "no records"
    // message stays in the DOM until the postback lands).
    const gridBefore = getResultsGrid();
    const sigBefore = resultsSignature();

    // Mark the in-flight search BEFORE submitting, so a full-page postback
    // can be resumed.
    state.pendingQuery = query;
    persist();

    // Preferred path: the background worker types the value AND clicks the
    // search button in the page's MAIN world (chrome.scripting). That makes
    // the postback indistinguishable from a manual search, leaves no gap
    // between typing and submitting (so Telerik can't revert the value in
    // the meantime), and cannot be blocked by the page's CSP the way an
    // injected inline <script> can.
    let submitted = false;
    try {
      const btn = getSearchButton();
      const resp = await chrome.runtime.sendMessage({
        type: 'SUBMIT_SEARCH',
        inputId: input.id,
        value: query,
        buttonId: (btn && btn.id) || '',
      });
      submitted = !!(resp && resp.ok);
      if (!submitted && resp && resp.error) {
        broadcast(`Page-world submit failed (${resp.error}) — using in-page fallback`);
      }
    } catch {
      // Background unreachable — fall through to the in-page fallback.
    }

    if (!submitted) {
      setBusinessId(input, query);
      await sleep(150);
      const button = getSearchButton();
      if (button) {
        triggerSearch(button);
      } else {
        // Fall back to Enter, which the page maps to the default search button
        // (WebForm_FireDefaultButton). NEVER call form.submit()/requestSubmit()
        // here: a bare submit posts back without __EVENTTARGET, so the server
        // ignores the search and re-renders the PREVIOUS results from
        // ViewState — the page reloads showing the old list.
        const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
        input.dispatchEvent(new KeyboardEvent('keydown', opts));
        input.dispatchEvent(new KeyboardEvent('keypress', opts));
        input.dispatchEvent(new KeyboardEvent('keyup', opts));
      }
    }

    // Poll for an in-place (AJAX) result.
    const deadline = Date.now() + RESULT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (token !== loopToken) return null;
      // A row can only match `query` if it is this search's response, so
      // accepting it immediately is safe.
      const data = extractFirstRow();
      if (data && data.fileNumber === query) return data;
      // A "no records" message is only trustworthy once the results area
      // has actually changed since we clicked — otherwise it is the
      // previous search's leftover and the real response (possibly a hit)
      // hasn't arrived yet.
      if (
        (getResultsGrid() !== gridBefore || resultsSignature() !== sigBefore) &&
        hasNoRecordsMessage()
      ) {
        return 'norecords';
      }
      await sleep(POLL_INTERVAL_MS);
    }
    // Timed out and the results area never changed: the search never fired
    // (or never answered). The caller retries once before counting a miss.
    return 'stale';
  }

  /**
   * Types the charter number the way this page expects. The Business ID box
   * is a Telerik RadTextBox: on postback the server reads its value from the
   * hidden *_ClientState field (kept in sync by Telerik's client code), NOT
   * from the visible input. Setting .value alone therefore submits an empty
   * search — which is why a manual click works (the real blur lets Telerik
   * sync the value) while a scripted one returns nothing. Sync all three
   * places: the visible input, the Telerik client object ($find, run in the
   * page world — the site's CSP allows inline scripts), and ClientState.
   */
  function setBusinessId(input, value) {
    input.focus();
    input.dispatchEvent(new FocusEvent('focus', { bubbles: true }));
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('keyup', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new FocusEvent('blur', { bubbles: true }));

    const script = document.createElement('script');
    script.textContent =
      'try{var c=window.$find&&$find(' +
      JSON.stringify(input.id) +
      ');if(c&&c.set_value)c.set_value(' +
      JSON.stringify(value) +
      ');}catch(e){}';
    (document.head || document.documentElement).appendChild(script);
    script.remove();

    // Belt and braces in case $find isn't available: write the ClientState
    // JSON the server-side control parses on postback.
    const clientState = document.getElementById(input.id + '_ClientState');
    if (clientState) {
      clientState.value = JSON.stringify({
        enabled: true,
        emptyMessage: '',
        validationText: value,
        valueAsString: value,
        lastSetTextBoxValue: value,
      });
    }
  }

  const getResultsGrid = () =>
    document.querySelector('table[id$="SearchResultGrid_ctl00"]');

  /** Cheap fingerprint of the results area, used to detect a fresh response. */
  function resultsSignature() {
    const grid = getResultsGrid();
    const noRec = document.querySelector('.rgNoRecords');
    return (
      (grid ? grid.rows.length + ':' + cellText(grid.rows[1]) : 'nogrid') +
      '|' +
      (noRec && noRec.offsetParent !== null ? 'norec' : '')
    );
  }

  function hasNoRecordsMessage() {
    // Telerik RadGrid renders a "No records to display." row when empty.
    const noRec = document.querySelector('.rgNoRecords');
    if (noRec && noRec.offsetParent !== null) return true;
    // Look only inside the results grid container — body-wide text would
    // match static page copy and misreport every search as empty.
    const grid = document.querySelector('div[id$="SearchResultGrid"]');
    const text = grid ? grid.innerText : '';
    return /no records|no results|did not match|nothing matched/i.test(text);
  }

  const cellText = (cell) => (cell ? cell.textContent.replace(/\s+/g, ' ').trim() : '');

  /**
   * Extracts the first data row of the results grid, if present.
   * Column layout (per the live markup): 0-2 hidden, 3 Business Name,
   * 4 Charter No., 5 Type, 6 Status, 7 hidden, 8 Created, 9 Registered Agent.
   */
  function extractFirstRow() {
    const row = document.querySelector(
      'table[id$="SearchResultGrid_ctl00"] > tbody > tr.rgRow, ' +
        'table[id$="SearchResultGrid_ctl00"] > tbody > tr.rgAltRow'
    );
    if (!row) return null;
    const cells = row.querySelectorAll('td');
    if (cells.length < 10) return null;

    const name = cellText(cells[3]);
    const fileNumber = cellText(cells[4]).toUpperCase();
    if (!name || !fileNumber) return null;

    return {
      fileNumber,
      name,
      formerName: '',
      initialFilingDate: cellText(cells[8]), // "Created" date
      status: cellText(cells[6]),
      entityType: cellText(cells[5]),
      formedIn: 'MISSOURI',
      address: '',
      city: '',
      state: '',
      zip: '',
      registeredAgent: cellText(cells[9]),
    };
  }

  // ---------- resume after a full-page postback / reload ----------

  chrome.storage.local.get(STORAGE_KEY).then((stored) => {
    const prev = stored && stored[STORAGE_KEY];
    if (!prev || !prev.running) return;
    state = { ...defaultState(), ...prev, running: true };
    const token = ++loopToken;

    setTimeout(async () => {
      if (token !== loopToken || !state.running) return;
      if (state.pendingQuery) {
        // This page load is the response to a search we submitted. Give the
        // page a few seconds to show either a result row or the "no records"
        // message before judging it a miss.
        const query = state.pendingQuery;
        const deadline = Date.now() + 8000;
        let data = null;
        while (Date.now() < deadline && token === loopToken && state.running) {
          data = extractFirstRow();
          if ((data && data.fileNumber === query) || hasNoRecordsMessage()) break;
          await sleep(POLL_INTERVAL_MS);
        }
        if (token !== loopToken || !state.running) return;
        const hit = data && data.fileNumber === query;
        if (!hit && !hasNoRecordsMessage() && state.retriedQuery !== query) {
          // The reloaded page shows neither this query's row nor "no
          // records" — it is a previous search's grid (the postback did not
          // carry the query). Re-submit the same number once instead of
          // recording a miss against stale rows.
          state.retriedQuery = query;
          state.pendingQuery = null;
          broadcast(`Stale results after reload for ${query} — retrying`);
        } else {
          await handleOutcome(hit ? data : null, query);
        }
        await sleep(DELAY_BETWEEN_SEARCHES_MS);
      } else {
        broadcast(`Resumed at ${charterNo(state.currentNumber)}`);
      }
      if (token === loopToken && state.running) runLoop(token);
    }, 800); // give the page a moment to finish rendering
  });

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
})();
