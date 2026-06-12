/**
 * Content script for https://arc-sos.state.al.us/cgi/corpnumber.mbr/input
 *
 * This site is a classic CGI app: submitting the search form NAVIGATES to a
 * detail page (corpdetail.mbr/detail?...), so every search is a full page
 * load and this script re-initializes on each one. The whole loop is built
 * on persisted state in chrome.storage.local:
 *
 *   input page:  type the 9-digit entity ID (e.g. 001257725) into #entityid,
 *                persist pendingQuery, click the Search submit button
 *                → browser navigates to the detail (or "not found") page
 *   detail page: extract the entity detail table; a hit requires the
 *                "Entity ID Number" (e.g. 001-257-725 → digits) to equal the
 *                searched ID. Save with category "al", advance to ID + 1,
 *                then navigate back to the input page for the next search.
 *
 * Stops after 30 consecutive misses (a hit resets the streak — same rule as
 * the other collectors).
 */

(() => {
  if (window.__alCollectorLoaded) return; // guard against double-injection
  window.__alCollectorLoaded = true;

  const MAX_CONSECUTIVE_MISSES = 30;
  const NAVIGATION_TIMEOUT_MS = 20000; // search submit should navigate well before this
  const DELAY_BETWEEN_SEARCHES_MS = 1500; // be polite to the state's server
  const STORAGE_KEY = 'alCollectorState';
  const ID_LENGTH = 9; // entity IDs like 001257725
  const INPUT_URL = 'https://arc-sos.state.al.us/cgi/corpnumber.mbr/input';

  const defaultState = () => ({
    running: false,
    baseNumber: null,
    currentNumber: null, // kept as an integer; zero-padded when typed
    pendingQuery: null, // id of a search whose result page we're navigating to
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
      broadcast('Invalid start number (expected e.g. 001257725)');
      return;
    }
    state = defaultState();
    state.running = true;
    state.baseNumber = baseNumber;
    state.currentNumber = baseNumber;
    state.lastMessage = `Starting at ${pad(baseNumber)}`;
    broadcast(`Run started at ${pad(baseNumber)}`);

    if (getIdInput()) {
      runLoop(++loopToken);
    } else {
      // Not on the input page — go there; the resume path picks the run up.
      persist();
      location.href = INPUT_URL;
    }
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

  /**
   * Drives searches from the INPUT page. Each submit navigates away, which
   * destroys this script instance; the resume path (bottom of file) handles
   * the result page and brings us back here. The loop below only continues
   * if the submit unexpectedly did NOT navigate (e.g. CGI validation error)
   * — then the search counts as a miss after a timeout.
   */
  async function runLoop(token) {
    while (state.running && token === loopToken) {
      if (state.missStreak >= MAX_CONSECUTIVE_MISSES) {
        stopRun(
          `Done: ${MAX_CONSECUTIVE_MISSES} consecutive empty results ` +
            `(last try ${pad(state.currentNumber - 1)}).`
        );
        return;
      }

      const input = getIdInput();
      if (!input) {
        // Shouldn't happen on the input page; navigate there to recover.
        location.href = INPUT_URL;
        return;
      }

      const query = pad(state.currentNumber);
      state.lastMessage = `Searching ${query} (miss streak ${state.missStreak}/${MAX_CONSECUTIVE_MISSES})`;
      broadcast(`Searching ${query}…`);

      input.focus();
      input.value = query;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(150);

      // Mark the in-flight search BEFORE submitting — the result page load
      // (a different document) evaluates it.
      state.pendingQuery = query;
      persist();

      const form = input.closest('form');
      const button =
        (form && form.querySelector('input[type="submit"]')) ||
        document.querySelector('input[type="submit"][value="Search"]');
      if (button) {
        button.click();
      } else if (form) {
        form.submit();
      } else {
        stopRun('Search form not found — is this the corpnumber input page?');
        return;
      }

      // Navigation normally kills this script here. If we're still alive
      // after the timeout, treat the search as a miss and continue.
      await sleep(NAVIGATION_TIMEOUT_MS);
      if (token !== loopToken || !state.running) return;
      if (state.pendingQuery === query) {
        broadcast(`No navigation after submitting ${query} — counting as a miss`);
        await handleOutcome(null, query);
        await sleep(DELAY_BETWEEN_SEARCHES_MS);
      }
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
    const payload = { ...data, category: 'al', searchedNumber: query };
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

  // ---------- page elements & extraction ----------

  const getIdInput = () =>
    document.getElementById('entityid') || document.querySelector('input[name="corp"]');

  const onDetailPage = () => !!document.querySelector('.aiSosDetailHead');

  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();

  /** "5600 Carmichael rd apt 1206\nMontgomery, AL 36117" → parts. */
  function parseAddressLines(cell) {
    if (!cell) return { full: '', street: '', city: '', state: '', zip: '' };
    const lines = cell.innerText
      .split('\n')
      .map((l) => clean(l))
      .filter(Boolean);
    const full = lines.join(', ');
    if (!lines.length || /^not provided$/i.test(full)) {
      return { full: '', street: '', city: '', state: '', zip: '' };
    }
    let street = full;
    let city = '';
    let stateAbbr = '';
    let zip = '';
    // Last line is usually "City, AL 36117".
    const last = lines[lines.length - 1];
    const m = last.match(/^(.*?),\s*([A-Z]{2})\s+([\d-]+)$/i);
    if (m) {
      city = clean(m[1]);
      stateAbbr = m[2].toUpperCase();
      zip = m[3];
      street = lines.slice(0, -1).join(', ');
    }
    return { full, street, city, state: stateAbbr, zip };
  }

  /**
   * Extracts the Business Entity Detail currently on the page, if any.
   * The table is label/value pairs: td.aiSosDetailDesc / td.aiSosDetailValue,
   * with the entity name in the first th.aiSosDetailHead.
   */
  function extractDetail() {
    const head = document.querySelector('th.aiSosDetailHead, .aiSosDetailHead');
    if (!head) return null;
    const name = clean(head.textContent);
    if (!name) return null;

    const valueCells = {};
    for (const desc of document.querySelectorAll('td.aiSosDetailDesc')) {
      const label = clean(desc.textContent).toLowerCase();
      const value = desc.nextElementSibling;
      if (label && value && value.classList.contains('aiSosDetailValue') && !(label in valueCells)) {
        valueCells[label] = value;
      }
    }
    const text = (label) => clean(valueCells[label] ? valueCells[label].textContent : '');

    const idDigits = text('entity id number').replace(/\D/g, '');
    if (!idDigits) return null;
    const fileNumber = idDigits.padStart(ID_LENGTH, '0');

    // Prefer the principal address; fall back to the registered office one.
    const principal = parseAddressLines(valueCells['principal address']);
    const regOffice = parseAddressLines(valueCells['registered office street address']);
    const best = principal.full ? principal : regOffice;

    return {
      fileNumber,
      name,
      formerName: '',
      initialFilingDate: text('formation date'),
      status: text('status'),
      entityType: text('entity type'),
      formedIn: (text('place of formation') || 'Alabama').toUpperCase(),
      address: best.full,
      street: best.street,
      city: best.city,
      state: best.state,
      zip: best.zip,
      registeredAgent: text('registered agent name'),
    };
  }

  // ---------- resume on every page load (input page or detail page) ----------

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
        const data = onDetailPage() ? extractDetail() : null;
        await handleOutcome(data && data.fileNumber === query ? data : null, query);
        if (token !== loopToken || !state.running) return;
        await sleep(DELAY_BETWEEN_SEARCHES_MS);
        if (token !== loopToken || !state.running) return;
        if (getIdInput()) {
          runLoop(token); // search form is on this page too — keep going
        } else {
          persist();
          location.href = INPUT_URL; // back to the search page for the next ID
        }
        return;
      }

      // No pending search: continue the run from the input page.
      if (getIdInput()) {
        broadcast(`Resumed at ${pad(state.currentNumber)}`);
        runLoop(token);
      } else {
        persist();
        location.href = INPUT_URL;
      }
    }, 1200); // give the page a moment to finish rendering
  });

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
})();
