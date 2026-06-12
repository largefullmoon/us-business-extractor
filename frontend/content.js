/**
 * Content script for https://file.dos.pa.gov/search/business
 *
 * Automation loop:
 *   1. Receives a starting number from the popup.
 *   2. Types the number into the search input and presses Enter.
 *   3. Waits for results. A result "counts" only when the first row's
 *      file number (the digits in parentheses) equals the searched number —
 *      this prevents stale/fuzzy results from being treated as hits.
 *   4. On a hit: sends the first row's data to the backend (via the
 *      background service worker) and resets the miss counter.
 *      On a miss: increments the miss counter.
 *   5. Always moves on to number + 1.
 *   6. Stops after 30 consecutive misses (e.g. hit at N+5 means it will
 *      keep going until N+36 unless another hit resets the streak).
 *
 * State is persisted in chrome.storage.local so the run survives an
 * accidental page reload and the popup can re-open at any time.
 */

(() => {
  if (window.__paCollectorLoaded) return; // guard against double-injection
  window.__paCollectorLoaded = true;

  const MAX_CONSECUTIVE_MISSES = 30;
  const RESULT_TIMEOUT_MS = 20000; // max wait for results of one search
  const POLL_INTERVAL_MS = 300;
  const DELAY_BETWEEN_SEARCHES_MS = 1500; // be polite to the state's server
  const STORAGE_KEY = 'paCollectorState';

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
  });

  let state = defaultState();
  let loopToken = 0; // incremented on stop so an in-flight loop exits

  // ---------- messaging with popup ----------

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message) return;
    switch (message.type) {
      case 'START':
        startRun(Number(message.baseNumber));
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

  function startRun(baseNumber) {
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
    state.lastMessage = `Starting at ${baseNumber}`;
    broadcast(`Run started at ${baseNumber}`);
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
    while (state.running && token === loopToken) {
      if (state.missStreak >= MAX_CONSECUTIVE_MISSES) {
        stopRun(
          `Done: ${MAX_CONSECUTIVE_MISSES} consecutive empty results ` +
            `(last hit before ${state.currentNumber - MAX_CONSECUTIVE_MISSES}).`
        );
        return;
      }

      const query = String(state.currentNumber);
      state.lastMessage = `Searching ${query} (miss streak ${state.missStreak}/${MAX_CONSECUTIVE_MISSES})`;
      broadcast(`Searching ${query}…`);

      let row = null;
      try {
        row = await searchAndExtract(query);
      } catch (err) {
        state.errors++;
        broadcast(`Error on ${query}: ${err.message}`);
      }

      if (token !== loopToken) return; // stopped while waiting

      if (row) {
        state.missStreak = 0;
        state.found++;
        await saveRow(row, query);
      } else {
        state.missStreak++;
        broadcast(`No data for ${query} (streak ${state.missStreak}/${MAX_CONSECUTIVE_MISSES})`);
      }

      state.currentNumber++;
      broadcast(null);
      await sleep(DELAY_BETWEEN_SEARCHES_MS);
    }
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
   * file number matches the query (hit), an empty-results indicator shows up
   * (miss), or the timeout elapses (miss).
   */
  async function searchAndExtract(query) {
    const input = getSearchInput();
    if (!input) {
      throw new Error('Search input not found — is this the business search page?');
    }

    input.focus();
    setNativeValue(input, query);
    await sleep(150);
    pressEnter(input);

    const deadline = Date.now() + RESULT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const row = extractFirstRow();
      if (row && row.fileNumber === query) return row;

      if (hasEmptyResultsIndicator()) return null;

      await sleep(POLL_INTERVAL_MS);
    }
    return null; // timed out without a matching row → treat as no data
  }

  function hasEmptyResultsIndicator() {
    const el = document.querySelector(
      '[class*="no-result"], [class*="noResult"], [class*="no-record"], [class*="empty-state"]'
    );
    return !!(el && el.offsetParent !== null);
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
