/**
 * Content script for https://businesssearch.ohiosos.gov/#DocidDiv
 *
 * Web-element (DOM) based collector — no remote API. Automation loop:
 *   1. Receives a starting entity number from the popup (e.g. 5583876).
 *   2. Makes sure the "Entity Number" toggle (#sos-entity-toggle) is active,
 *      types the number into #idSrch and clicks the panel's SEARCH button
 *      (input.srchBtn). The site is a single-page app: results render
 *      in-place into the #srch-table DataTable, no page reload.
 *   3. A result counts as a hit only when the first row's Entity# equals
 *      the searched number. Columns: 0 Entity#, 1 Name, 2 Type,
 *      3 Filing Date, 4 Exp. Date, 5 Status, 6 Location (hidden),
 *      7 County (hidden), 8 State (hidden), 9 "SHOW DETAILS" link.
 *   4. On a hit the SHOW DETAILS modal (#busDialog) is opened, kept open while
 *      its detail + agent/address load (a few seconds), the address is read,
 *      the record is saved to the backend (category "oh"), and ONLY THEN is the
 *      modal closed. Every step is logged to the popup's activity panel.
 *   5. The number is incremented by 1 and the search repeats; stops after
 *      MAX_CONSECUTIVE_MISSES misses (a hit resets the streak).
 *
 * State lives in chrome.storage.local, so the run survives a manual page
 * reload (pendingQuery marks a search whose result must be evaluated after
 * the page comes back).
 */

(() => {
  if (window.__ohCollectorLoaded) return; // guard against double-injection
  window.__ohCollectorLoaded = true;

  const MAX_CONSECUTIVE_MISSES = 100;
  const RESULT_TIMEOUT_MS = 20000; // max wait for the DataTable to redraw
  const DETAILS_TIMEOUT_MS = 20000; // max wait for the SHOW DETAILS modal to fully load (entity + agent/address)
  const MIN_MODAL_OPEN_MS = 5000; // always keep the modal open at least this long so slow detail loads finish
  const DETAILS_OPEN_DELAY_MS = 5000; // wait this long after the result row appears before opening the detail modal
  const POLL_INTERVAL_MS = 300;
  const DELAY_BETWEEN_SEARCHES_MS = 5000; // wait this long before moving on to the next number
  const STORAGE_KEY = 'ohCollectorState';

  const defaultState = () => ({
    running: false,
    baseNumber: null,
    currentNumber: null, // entity number as an integer
    pendingQuery: null, // query of a search resolving after a manual reload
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

  const entityNo = (n) => String(n); // OH entity numbers are plain digits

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
    if (!digits || !Number.isSafeInteger(baseNumber) || baseNumber <= 0) {
      state.lastMessage = 'Invalid start number';
      broadcast('Invalid start number (expected e.g. 5583876)');
      return;
    }
    state = defaultState();
    state.running = true;
    state.baseNumber = baseNumber;
    state.currentNumber = baseNumber;
    state.lastMessage = `Starting at ${entityNo(baseNumber)}`;
    broadcast(`Run started at ${entityNo(baseNumber)}`);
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
            `(last try ${entityNo(state.currentNumber - 1)}).`
        );
        return;
      }

      const query = entityNo(state.currentNumber);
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

      // 'stale': the results table never redrew, i.e. the page never answered
      // this search. Re-submit it once instead of recording a bogus miss
      // against leftover rows.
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
      // Close the modal ONLY now — after the detail was read AND saved.
      await closeDetailsDialog();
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
    const payload = { ...data, category: 'oh', searchedNumber: query };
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

  const getEntityToggle = () => document.getElementById('sos-entity-toggle');
  const getIdInput = () => document.getElementById('idSrch');

  /**
   * The SEARCH button that belongs to the entity-number panel. The page has
   * one .srchBtn per search panel, so walk up from #idSrch and take the
   * nearest one; fall back to the doc-id button by title, then any .srchBtn.
   */
  function getSearchButton() {
    const input = getIdInput();
    let scope = input ? input.parentElement : null;
    while (scope && scope !== document.body) {
      const btn = scope.querySelector('input.srchBtn, button.srchBtn, .srchBtn');
      if (btn) return btn;
      scope = scope.parentElement;
    }
    return (
      document.querySelector('input.srchBtn[title="Search for doc-id"]') ||
      document.querySelector('input.srchBtn, button.srchBtn, .srchBtn')
    );
  }

  /** Waits for the entity-number search field to be present on the page. */
  async function ensureSearchForm() {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (getIdInput()) return true;
      await sleep(POLL_INTERVAL_MS);
    }
    return false;
  }

  /** Switches the panel to "Entity Number" mode if it isn't already. */
  async function ensureEntityMode() {
    const toggle = getEntityToggle();
    if (!toggle) return; // panel may not have the toggle — proceed anyway
    const active =
      toggle.getAttribute('aria-pressed') === 'true' ||
      toggle.classList.contains('active');
    if (!active) {
      toggle.click();
      await sleep(300);
    }
  }

  const getResultsBody = () => document.querySelector('#srch-table tbody');

  function hasNoRecordsRow() {
    // DataTables renders a single placeholder cell when a draw comes back
    // empty ("No data available in table").
    if (
      document.querySelector('#srch-table td.dt-empty, #srch-table td.dataTables_empty')
    ) {
      return true;
    }
    const table = document.getElementById('srch-table');
    const text = table ? table.innerText : '';
    return /no (data|records?|results?)( available| found| to display)?|did not match|nothing matched/i.test(
      text
    );
  }

  /**
   * Runs one search and waits for the DataTable to redraw with its outcome.
   * Returns the extracted first row on a hit, 'norecords' on a fresh empty
   * result, 'stale' when the table never redrew (the search never fired or
   * never answered — retried once by the caller).
   */
  async function searchAndWait(query, token) {
    if (!(await ensureSearchForm())) {
      throw new Error('Entity number field (#idSrch) not found — is this the OH business search page?');
    }

    await ensureEntityMode();

    const input = getIdInput();
    // Set the value the way typing would, with a SINGLE 'input' event so the
    // page registers it. No keyup/change — those can trigger an extra search.
    input.value = query;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(150);

    // DataTables replaces every <tr> on a draw, so remembering the current
    // first-row NODE tells fresh results apart from leftovers of the
    // previous search (which stay visible until the response lands).
    const bodyBefore = getResultsBody();
    const nodeBefore = bodyBefore ? bodyBefore.firstElementChild : null;
    const freshDraw = () => {
      const body = getResultsBody();
      const first = body ? body.firstElementChild : null;
      return first !== nodeBefore;
    };

    // Mark the in-flight search BEFORE submitting, so a manual page reload
    // mid-search can be resumed.
    state.pendingQuery = query;
    persist();

    // Submit by clicking the SEARCH button ONCE — the only search trigger.
    // (No Enter-key fallback: pressing Enter fired a second search request.)
    const button = getSearchButton();
    if (!button) {
      throw new Error('Search button (.srchBtn) not found — is this the OH business search page?');
    }
    button.click();

    // Poll for the in-place (AJAX) redraw.
    const deadline = Date.now() + RESULT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (token !== loopToken) return null;
      // A row can only match `query` if it is this search's response, so
      // accepting it immediately is safe.
      const data = extractFirstRow();
      if (data && data.fileNumber === query) {
        return await enrichFromDetails(data, token);
      }
      if (freshDraw()) {
        // The table redrew for this search but without a matching row:
        // either the empty placeholder or (shouldn't happen for an exact
        // number search) a different entity. Both are a miss.
        if (hasNoRecordsRow() || data) return 'norecords';
      }
      await sleep(POLL_INTERVAL_MS);
    }
    // The table never redrew: the search likely never fired.
    return 'stale';
  }

  const cellText = (cell) => (cell ? cell.textContent.replace(/\s+/g, ' ').trim() : '');

  const blank = (v) => (v === '-' ? '' : v);

  /** "03/26/2026" → "2026-03-26" (kept as-is when the format differs). */
  function toIsoDate(value) {
    const m = String(value || '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    return m ? `${m[3]}-${m[1]}-${m[2]}` : blank(String(value || ''));
  }

  /**
   * Extracts the first data row of #srch-table, if present.
   * Hidden responsive columns (Location/County/State) stay in the DOM with
   * display:none, so plain td indexing still works.
   */
  function extractFirstRow() {
    const row = document.querySelector('#srch-table tbody tr');
    if (!row) return null;
    const cells = row.querySelectorAll('td');
    if (!cells.length) return null;
    if (
      cells[0].classList.contains('dt-empty') ||
      cells[0].classList.contains('dataTables_empty')
    ) {
      return null;
    }
    if (cells.length < 6) return null;

    const fileNumber = cellText(cells[0]).replace(/\D/g, '');
    const name = cellText(cells[1]);
    if (!fileNumber || !name) return null;

    return {
      fileNumber,
      name,
      formerName: '',
      nameType: '',
      initialFilingDate: toIsoDate(cellText(cells[3])),
      status: blank(cellText(cells[5])),
      entityType: blank(cellText(cells[2])),
      formedIn: 'OHIO',
      address: '',
      street: '',
      city: cells.length > 6 ? blank(cellText(cells[6])) : '', // "Location"
      state: cells.length > 8 ? blank(cellText(cells[8])) : '',
      zip: '',
      registeredAgent: '',
    };
  }

  // ---------- SHOW DETAILS modal (best-effort address enrichment) ----------

  /**
   * Opens the first row's SHOW DETAILS modal, waits for it to finish loading,
   * pulls the agent/registrant address (and a few detail fields), then closes
   * it. Strictly time-boxed; any failure simply returns the table-only data —
   * it never breaks the run.
   */

  /**
   * The modal has loaded THIS entity once #charter_num shows its exact number.
   * The fields are reset to "Loading" when the modal opens and only fill in
   * once the AJAX returns, so a strict match is the safe per-entity gate — it
   * never reads the previous row's leftover modal or a half-loaded state.
   */
  function detailLoaded(dialog, want) {
    const charter = dialog.querySelector('#charter_num');
    const charterV = charter ? (charter.value || '').replace(/\D/g, '') : '';
    return charterV !== '' && charterV === want;
  }

  /** True once the agent block shows a full "CITY ST 12345" address line. */
  function addressReady(dialog) {
    const el = dialog.querySelector('#agentContent');
    if (!el) return false;
    return [...el.querySelectorAll('p')].some((p) =>
      /\b[A-Z]{2}\s+\d{5}(?:-\d{4})?\b/.test((p.textContent || '').trim())
    );
  }

  /** Is the details modal currently open (present and visible)? */
  function modalVisible() {
    const d = document.getElementById('busDialog');
    return !!(d && d.offsetParent !== null);
  }

  /**
   * Opens the SHOW DETAILS modal with a SINGLE click. Firing multiple click
   * events (a synthetic gesture AND a native click) double-triggered the
   * handler, which toggled the modal open→closed — so use exactly one click.
   */
  function openModalLink(link) {
    if (!link) return;
    try {
      link.scrollIntoView({ block: 'center' });
    } catch (e) {
      /* ignore */
    }
    link.click();
  }

  async function enrichFromDetails(data, token) {
    const want = String(data.fileNumber);
    try {
      // Let the results row settle before opening its detail modal.
      broadcast(`▸ ${want}: waiting ${Math.round(DETAILS_OPEN_DELAY_MS / 1000)}s before opening details…`);
      await sleep(DETAILS_OPEN_DELAY_MS);

      let link = document.querySelector('#srch-table tbody tr a.modalLinks');
      if (!link) {
        broadcast(`✗ ${want}: no SHOW DETAILS link found`);
        return data;
      }

      broadcast(`▸ ${want}: opening SHOW DETAILS…`);
      openModalLink(link);

      // Confirm the modal appeared (one attempt — no reopening).
      const appeared = await waitFor(() => modalVisible(), 5000, token);
      if (!appeared) {
        broadcast(`✗ ${want}: modal failed to open`);
        return data;
      }
      broadcast(`✓ ${want}: modal opened — waiting for detail to load…`);

      // Keep the modal open while its content loads (no reopening). Hold at
      // least MIN_MODAL_OPEN_MS and don't read until the entity + address are in.
      const startedAt = Date.now();
      const deadline = Date.now() + DETAILS_TIMEOUT_MS;
      let charterLogged = false;
      let agentLogged = false;
      while (Date.now() < deadline && token === loopToken) {
        const d = document.getElementById('busDialog');
        if (!d || d.offsetParent === null) {
          await sleep(POLL_INTERVAL_MS);
          continue;
        }
        if (!charterLogged && detailLoaded(d, want)) {
          charterLogged = true;
          broadcast(`  ${want}: detail fields loaded (type/status/date)`);
        }
        if (!agentLogged && addressReady(d)) {
          agentLogged = true;
          broadcast(`  ${want}: agent/address rendered`);
        }
        const loaded = detailLoaded(d, want) && addressReady(d);
        if (loaded && Date.now() - startedAt >= MIN_MODAL_OPEN_MS) break;
        await sleep(POLL_INTERVAL_MS);
      }

      // Read the modal now. It is intentionally left OPEN — handleOutcome
      // closes it only after the record has been saved to the backend.
      const dialog = document.getElementById('busDialog');
      if (dialog && dialog.offsetParent !== null) {
        parseDetailsDialog(dialog, data);
        broadcast(
          `✓ ${want}: read agent="${data.registeredAgent || '—'}", addr="${data.address || '—'}"`
        );
      } else {
        broadcast(`✗ ${want}: modal not available at read time — table data only`);
      }
    } catch (e) {
      broadcast(`✗ ${want}: detail error — ${e.message}`);
    }
    return data;
  }

  /** Polls `cond` until true or timeout; returns whether it became true. */
  async function waitFor(cond, timeoutMs, token) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && token === loopToken) {
      if (cond()) return true;
      await sleep(POLL_INTERVAL_MS);
    }
    return cond();
  }

  /**
   * Reads the SHOW DETAILS modal. The detail fields are readonly inputs
   * (#business_type, #status, #effect_date, #business_name) and the agent's
   * address lives in #agentContent as a list of <p> lines:
   *   <p>AGENT NAME</p><p>STREET</p><p>CITY ST ZIP</p><p>DATE</p><p>STATUS</p>
   */
  function parseDetailsDialog(dialog, data) {
    const fieldVal = (id) => {
      const el = dialog.querySelector('#' + id) || document.getElementById(id);
      if (!el) return '';
      const v = (el.value != null ? el.value : el.textContent || '').replace(/\s+/g, ' ').trim();
      return /^loading$/i.test(v) ? '' : v;
    };

    const businessType = fieldVal('business_type');
    const status = fieldVal('status');
    const effectDate = fieldVal('effect_date');
    const businessName = fieldVal('business_name');
    if (businessType) data.entityType = businessType;
    if (status) data.status = status;
    if (effectDate) data.initialFilingDate = toIsoDate(effectDate);
    if (businessName && !data.name) data.name = businessName;

    // Agent/Registrant address block.
    const agentEl = dialog.querySelector('#agentContent') || document.getElementById('agentContent');
    if (!agentEl) return;
    const lines = [...agentEl.querySelectorAll('p')]
      .map((p) => (p.textContent || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    if (!lines.length) return;

    data.registeredAgent = lines[0]; // first line is the agent/registrant name

    // Find the "CITY ST ZIP" line (e.g. "HILLIARD OH 43026" / "…-1234").
    const cszIdx = lines.findIndex((l) => /\b[A-Z]{2}\s+\d{5}(?:-\d{4})?$/.test(l));
    if (cszIdx >= 1) {
      const street = lines.slice(1, cszIdx).join(', ');
      const m = lines[cszIdx].match(/^(.*?)\s+([A-Z]{2})\s+(\d{5}(?:-\d{4})?)$/);
      const city = m ? m[1].trim() : '';
      const st = m ? m[2] : '';
      const zip = m ? m[3] : '';
      data.street = street;
      data.city = city;
      data.state = st;
      data.zip = zip;
      data.address = [street, [city, st].filter(Boolean).join(', '), zip]
        .filter(Boolean)
        .join(', ');
    } else {
      // No recognisable city/state/zip line — keep the lines after the name
      // (minus the trailing date/status) as a best-effort address.
      const addrLines = lines.slice(1).filter(
        (l) => !/^\d{2}\/\d{2}\/\d{4}$/.test(l) && !/^(active|inactive|cancel|dead|hold)/i.test(l)
      );
      if (addrLines.length) {
        data.street = addrLines[0];
        data.address = addrLines.join(', ');
      }
    }
  }

  async function closeDetailsDialog() {
    broadcast('▸ closing details modal…');
    // Click the modal's Close button ONCE (no Escape key — keep it to a single
    // close action, as requested).
    const closeBtn =
      document.querySelector('.ui-dialog-titlebar-close') ||
      document.querySelector('#busDialog [aria-label="Close"], #busDialog .close');
    if (closeBtn) closeBtn.click();
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const dialog = document.getElementById('busDialog');
      if (!dialog || dialog.offsetParent === null) return;
      await sleep(POLL_INTERVAL_MS);
    }
  }

  // ---------- resume after a manual page reload ----------

  chrome.storage.local.get(STORAGE_KEY).then((stored) => {
    const prev = stored && stored[STORAGE_KEY];
    if (!prev || !prev.running) return;
    state = { ...defaultState(), ...prev, running: true };
    const token = ++loopToken;

    setTimeout(() => {
      if (token !== loopToken || !state.running) return;
      // Searches happen in-place on this SPA, so a reload means whatever was
      // in flight is gone — just search the pending number again.
      state.pendingQuery = null;
      broadcast(`Resumed at ${entityNo(state.currentNumber)}`);
      runLoop(token);
    }, 1500); // give the SPA a moment to finish rendering
  });

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
})();
