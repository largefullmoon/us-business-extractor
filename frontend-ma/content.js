/**
 * Content script for https://corp.sec.state.ma.us/CorpWeb/CorpSearch/CorpSearch.aspx
 *
 * Automation loop:
 *   1. Receives a starting identification number from the popup.
 *   2. Selects the "Identification number" radio button, types the number
 *      (zero-padded to 9 digits, e.g. 001977856) and submits the search.
 *   3. The site is an ASP.NET WebForms app: a search can update the page
 *      in-place (UpdatePanel) OR trigger a full page reload. Both are
 *      handled — state lives in chrome.storage.local, and `pendingQuery`
 *      marks a search whose result must be evaluated after a reload.
 *   4. A result counts as a hit only when the Business Entity Summary's
 *      "Identification Number" equals the searched number. The entity name
 *      (#MainContent_lblEntityNameHeader) and the records address
 *      (#MainContent_lblRecStreet/City/State/Zip/Country) are extracted and
 *      sent to the backend with category "ma".
 *   5. Always moves on to number + 1; stops after 30 consecutive misses
 *      (a hit resets the streak — same rule as the PA collector).
 */

(() => {
  if (window.__maCollectorLoaded) return; // guard against double-injection
  window.__maCollectorLoaded = true;

  const MAX_CONSECUTIVE_MISSES = 30;
  const RESULT_TIMEOUT_MS = 20000; // max wait for an in-place result
  const POLL_INTERVAL_MS = 300;
  const DELAY_BETWEEN_SEARCHES_MS = 1500; // be polite to the state's server
  const STORAGE_KEY = 'maCollectorState';
  const ID_LENGTH = 9; // MA identification numbers are 9 digits, zero-padded

  const defaultState = () => ({
    running: false,
    baseNumber: null,
    currentNumber: null, // kept as an integer; padded when typed
    pendingQuery: null, // padded id of a search that may resolve after reload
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
    if (!digits || !Number.isSafeInteger(baseNumber) || digits.length > ID_LENGTH) {
      state.lastMessage = 'Invalid start number';
      broadcast('Invalid start number');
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
    const payload = { ...data, category: 'ma', searchedNumber: query };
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

  const getIdInput = () => document.getElementById('MainContent_txtIdentificationNumber');
  const getIdRadio = () => document.getElementById('MainContent_rdoByIdentification');
  const getNameRadio = () => document.getElementById('MainContent_rdoByEntityName');

  function getSearchButton() {
    return (
      document.getElementById('MainContent_btnSearch') ||
      document.querySelector('input[name="ctl00$MainContent$btnSearch"]') ||
      [...document.querySelectorAll('input[type="submit"]')].find(
        (b) => /^search$/i.test(b.value || '') && !/new/i.test(b.id || '')
      ) ||
      null
    );
  }

  function getNewSearchButton() {
    return (
      document.getElementById('MainContent_btnNewSearch') ||
      document.getElementById('MainContent_btnNewSearchBottom')
    );
  }

  /** Brings the search form up if the page currently shows a result summary. */
  async function ensureSearchForm() {
    if (getIdInput()) return true;
    const newSearch = getNewSearchButton();
    if (newSearch) {
      newSearch.click(); // may postback in place or navigate
      await sleep(2500); // 2.5s for each new search to bring the form back up
    }
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (getIdInput()) return true;
      await sleep(POLL_INTERVAL_MS);
    }
    return false; // if it navigated, the resume path takes over
  }

  /**
   * Re-arms the "Identification number" search AND clears any leftover error /
   * "no records" message from the PREVIOUS search.
   *
   * The id radio stays checked after a search, so simply clicking it again
   * fires no onclick and no postback — the stale message survives, and the next
   * search's poll loop reads it and wrongly skips the number. Selecting the
   * "Entity Name" radio first leaves the id radio UNCHECKED, so clicking the id
   * radio now genuinely re-selects it and triggers its
   * __doPostBack('ctl00$MainContent$rdoByIdentification','') — the server then
   * re-renders a clean id-search form with no leftover message.
   *
   * Returns true once the id input is back and ready.
   */
  async function resetSearchMode(token) {
    const nameRadio = getNameRadio();
    if (nameRadio) {
      nameRadio.checked = true; // deselect the id radio
      nameRadio.click();
      nameRadio.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(1000); // let the entity-name selection clear the old message
    }
    if (token !== loopToken) return false;

    const idRadio = getIdRadio();
    if (idRadio) {
      idRadio.click(); // now fires __doPostBack → clean id-search form
      idRadio.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // Wait for the id-search postback to bring the (clean) id input back.
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      if (token !== loopToken) return false;
      const input = getIdInput();
      if (input && input.offsetParent !== null) {
        await sleep(1000); // 1s settle after the form re-renders
        return true;
      }
      await sleep(POLL_INTERVAL_MS);
    }
    return !!getIdInput();
  }

  /**
   * Runs one search and waits for its outcome on this page instance.
   * Returns the extracted summary on a hit, or null on a miss/timeout.
   * If the site responds with a full page reload, the navigation kills this
   * script — `pendingQuery` (persisted before submitting) lets the fresh
   * instance evaluate the result.
   */
  async function searchAndWait(query, token) {
    if (!(await ensureSearchForm())) {
      throw new Error('Search form not found — is this the corp search page?');
    }

    // Re-arm id search and clear any leftover message from the previous number
    // BEFORE typing, so the poll loop below can't read a stale result.
    if (!(await resetSearchMode(token))) {
      if (token !== loopToken) return null;
      throw new Error('Identification field did not return after reset');
    }

    const input = getIdInput();
    input.focus();
    input.value = query;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('keyup', { bubbles: true })); // page hooks onkeyup
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(1000); // 1s after inputting the identification number

    // Mark the in-flight search BEFORE submitting, so a full-page postback
    // can be resumed.
    state.pendingQuery = query;
    persist();

    const button = getSearchButton();
    if (button) {
      button.click();
    } else {
      // Fall back to Enter, which WebForms maps to the default submit button.
      const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      input.dispatchEvent(new KeyboardEvent('keydown', opts));
      input.dispatchEvent(new KeyboardEvent('keypress', opts));
      input.dispatchEvent(new KeyboardEvent('keyup', opts));
      const form = input.closest('form');
      if (form) {
        try {
          form.requestSubmit ? form.requestSubmit() : form.submit();
        } catch {
          /* ignore */
        }
      }
    }

    // Poll for an in-place (UpdatePanel) result.
    const deadline = Date.now() + RESULT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (token !== loopToken) return null;
      const data = extractSummary();
      if (data && data.fileNumber === query) return data;
      if (hasNoRecordsMessage()) return null;
      await sleep(POLL_INTERVAL_MS);
    }
    return null; // timed out without a matching summary → treat as no data
  }

  function hasNoRecordsMessage() {
    const text = document.body ? document.body.innerText : '';
    return /no records|no results|did not match|nothing matched/i.test(text);
  }

  const spanText = (id) => {
    const el = document.getElementById(id);
    return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
  };

  /** Extracts the Business Entity Summary currently on the page, if any. */
  function extractSummary() {
    const name = spanText('MainContent_lblEntityNameHeader');
    if (!name) return null;

    // "Identification Number: 001977856" → digits only
    const idText = spanText('MainContent_lblIDNumber');
    const idMatch = idText.match(/(\d{5,9})/);
    const fileNumber = idMatch ? idMatch[1].padStart(ID_LENGTH, '0') : '';

    const street = spanText('MainContent_lblRecStreet');
    const city = spanText('MainContent_lblRecCity').replace(/,$/, '');
    const stateAbbr = spanText('MainContent_lblRecState');
    const zip = spanText('MainContent_lblRecZip');
    const country = spanText('MainContent_lblRecCountry');

    const address = [street, [city, stateAbbr].filter(Boolean).join(', '), zip, country]
      .filter(Boolean)
      .join(', ')
      .replace(/\s+,/g, ',');

    return {
      fileNumber,
      name,
      formerName: '',
      initialFilingDate: spanText('MainContent_lblOrganisationDate'),
      status: '',
      entityType: spanText('MainContent_lblEntityType'),
      formedIn: 'MASSACHUSETTS',
      address,
      city,
      state: stateAbbr,
      zip,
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
        // This page load is the response to a search we submitted.
        const query = state.pendingQuery;
        const data = extractSummary();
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
