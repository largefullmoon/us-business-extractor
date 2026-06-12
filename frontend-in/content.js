/**
 * Content script for https://bsd.sos.in.gov/publicbusinesssearch
 *
 * Automation loop:
 *   1. Receives a starting business ID from the popup (e.g. 202606042007321).
 *   2. Selects the "Business ID" radio button, types the ID into
 *      #txtBusinessID, WAITS FOR THE reCAPTCHA to be solved (the companion
 *      recaptcha.js script auto-clicks the checkbox inside Google's iframe;
 *      the resulting token shows up in the page's g-recaptcha-response
 *      textarea — usually 5–10 s), then clicks the #btnSearch button.
 *   3. A result counts as a hit only when the first row of #grid_businessList
 *      has a Business ID equal to the searched one. Name, name type, entity
 *      type, principal office address, registered agent and status are
 *      extracted from that row and sent to the backend with category "in".
 *   4. The ID is incremented by 1 and the search repeats; stops after 30
 *      consecutive misses (a hit resets the streak — same rule as the other
 *      collectors).
 *
 * State lives in chrome.storage.local, so the run also survives a full page
 * reload (pendingQuery marks a search whose result must be evaluated after
 * the page comes back).
 */

(() => {
  if (window.__inCollectorLoaded) return; // guard against double-injection
  window.__inCollectorLoaded = true;

  const MAX_CONSECUTIVE_MISSES = 30;
  const CAPTCHA_TIMEOUT_MS = 90000; // checkbox usually resolves in 5-10 s
  const RESULT_TIMEOUT_MS = 20000; // max wait for results after Search
  const POLL_INTERVAL_MS = 300;
  const DELAY_BETWEEN_SEARCHES_MS = 1500; // be polite to the state's server
  const STORAGE_KEY = 'inCollectorState';
  const ID_LENGTH = 15; // business IDs like 202606042007321

  const defaultState = () => ({
    running: false,
    baseNumber: null,
    currentNumber: null, // kept as an integer; padded when typed
    pendingQuery: null, // id of a search that may resolve after a reload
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

  const pad = (n) => String(n).padStart(ID_LENGTH, '0');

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
    const digits = String(rawBase ?? '').replace(/\D/g, '');
    const baseNumber = Number(digits);
    if (!digits || digits.length > ID_LENGTH || !Number.isSafeInteger(baseNumber)) {
      state.lastMessage = 'Invalid start number';
      broadcast('Invalid start number (expected e.g. 202606042007321)');
      return;
    }
    state = defaultState();
    state.running = true;
    state.baseNumber = baseNumber;
    state.currentNumber = baseNumber;
    state.lastMessage = `Starting at ${pad(baseNumber)}`;
    broadcast(`Run started at ${pad(baseNumber)}`);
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
            `(last try ${pad(state.currentNumber - 1)}).`
        );
        return;
      }

      const query = pad(state.currentNumber);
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

      await handleOutcome(outcome, query);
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
    broadcast(null);
  }

  async function saveRecord(data, query) {
    const payload = { ...data, category: 'in', searchedNumber: query };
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

  const getIdRadio = () => document.getElementById('rdBusinessID');
  const getIdInput = () => document.getElementById('txtBusinessID');
  const getSearchButton = () => document.getElementById('btnSearch');

  /** The reCAPTCHA token appears here once the checkbox is solved. */
  function captchaSolved() {
    const areas = document.querySelectorAll(
      'textarea[name="g-recaptcha-response"], textarea[id^="g-recaptcha-response"]'
    );
    return [...areas].some((t) => t.value && t.value.length > 0);
  }

  /** Waits for the auto-clicked checkbox to produce a token. */
  async function waitForCaptcha(token) {
    if (captchaSolved()) return true;
    broadcast('Waiting for reCAPTCHA…');
    const deadline = Date.now() + CAPTCHA_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (token !== loopToken) return false;
      if (captchaSolved()) return true;
      await sleep(POLL_INTERVAL_MS);
    }
    return false;
  }

  /** Waits for the Business ID controls to be present on the page. */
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
   * Returns the extracted first grid row on a hit, null on a miss/timeout.
   */
  async function searchAndWait(query, token) {
    if (!(await ensureSearchForm())) {
      throw new Error('Business ID field not found — is this the public business search page?');
    }

    // Selecting the radio enables the Business ID textbox (page JS).
    const radio = getIdRadio();
    if (radio && !radio.checked) {
      radio.click();
      radio.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(300);
    }

    const input = getIdInput();
    if (input.disabled) input.disabled = false; // safety net
    input.focus();
    input.value = query;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('keyup', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(150);

    // The site requires a solved reCAPTCHA for every search. recaptcha.js
    // (injected into Google's iframe) keeps clicking the checkbox; here we
    // wait until the token lands in the page.
    if (!(await waitForCaptcha(token))) {
      if (token !== loopToken) return null;
      throw new Error('reCAPTCHA was not solved in time (image challenge? solve it manually)');
    }

    // Snapshot the current first-row id so we can tell stale results apart.
    const before = extractFirstRow();
    const staleId = before ? before.fileNumber : null;

    // Mark the in-flight search BEFORE submitting, so a full-page reload
    // can be resumed.
    state.pendingQuery = query;
    persist();

    const button = getSearchButton();
    if (button) {
      button.click();
    } else {
      const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      input.dispatchEvent(new KeyboardEvent('keydown', opts));
      input.dispatchEvent(new KeyboardEvent('keypress', opts));
      input.dispatchEvent(new KeyboardEvent('keyup', opts));
    }

    // Poll for the (AJAX) result.
    const deadline = Date.now() + RESULT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (token !== loopToken) return null;
      const data = extractFirstRow();
      if (data && data.fileNumber === query) return data;
      // A different id than before searching means results refreshed but
      // didn't match (shouldn't happen for an exact-id search — treat as miss).
      if (data && staleId !== null && data.fileNumber !== staleId) return null;
      if (hasNoRecordsMessage()) return null;
      await sleep(POLL_INTERVAL_MS);
    }
    return null; // timed out without a matching row → treat as no data
  }

  function hasNoRecordsMessage() {
    const text = document.body ? document.body.innerText : '';
    return /no (data|records?|results?) (found|to display)|did not match|nothing matched/i.test(text);
  }

  const cellText = (cell) => (cell ? cell.textContent.replace(/\s+/g, ' ').trim() : '');

  /**
   * Extracts the first data row of #grid_businessList, if present.
   * Columns: 0 Business ID, 1 Business Name, 2 Name Type, 3 Entity Type,
   * 4 Principal Office Address, 5 Registered Agent Name, 6 Status.
   */
  function extractFirstRow() {
    const row = document.querySelector('#grid_businessList tbody tr');
    if (!row) return null;
    const cells = row.querySelectorAll('td');
    if (cells.length < 7) return null;

    const fileNumber = cellText(cells[0]).replace(/\D/g, '');
    const name = cellText(cells[1]);
    if (!fileNumber || !name) return null;

    // "450 W Lincoln Way Ste 100, Valparaiso, IN, 46385, USA"
    const address = cellText(cells[4]);
    let street = '';
    let city = '';
    let stateAbbr = '';
    let zip = '';
    const parts = address.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 4) {
      if (/^usa$/i.test(parts[parts.length - 1])) parts.pop();
      zip = parts.pop() || '';
      stateAbbr = parts.pop() || '';
      city = parts.pop() || '';
      street = parts.join(', ');
    } else {
      street = address;
    }

    return {
      fileNumber,
      name,
      formerName: '',
      nameType: cellText(cells[2]),
      initialFilingDate: '',
      status: cellText(cells[6]),
      entityType: cellText(cells[3]),
      formedIn: 'INDIANA',
      address,
      street,
      city,
      state: stateAbbr,
      zip,
      registeredAgent: cellText(cells[5]),
    };
  }

  // ---------- resume after a full page reload ----------

  chrome.storage.local.get(STORAGE_KEY).then((stored) => {
    const prev = stored && stored[STORAGE_KEY];
    if (!prev || !prev.running) return;
    state = { ...defaultState(), ...prev, running: true };
    const token = ++loopToken;

    setTimeout(async () => {
      if (token !== loopToken || !state.running) return;
      if (state.pendingQuery) {
        // This page load is the response to a search we submitted.
        const query = state.pendingQuery;
        const data = extractFirstRow();
        await handleOutcome(data && data.fileNumber === query ? data : null, query);
        await sleep(DELAY_BETWEEN_SEARCHES_MS);
      } else {
        broadcast(`Resumed at ${pad(state.currentNumber)}`);
      }
      if (token === loopToken && state.running) runLoop(token);
    }, 1500); // give the page a moment to finish rendering
  });

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
})();
