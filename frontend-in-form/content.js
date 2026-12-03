/**
 * IN collector, FORM mode — inbiz.in.gov/business-search
 *
 * Uses the site's own search form for each Business ID:
 *
 *   1. Main page: open the "Search Type" dropdown, choose "Business ID",
 *      enter the ID in the Business ID field, click Search.
 *   2. Results:  "No Records Found." -> a miss, search the next ID.
 *                results table      -> click the Business ID link in the row.
 *   3. Details:  read the record (same parser as frontend-in), save it, click
 *                "Return to Search", and search the next ID.
 *
 * Pacing (fixed): ACTION_DELAY_MS between each action, plus a
 * BATCH_PAUSE_MS pause after every SEARCHES_PER_BATCH searches.
 *
 * The site's own scripts run its reCAPTCHA when Search is clicked; this
 * extension never touches reCAPTCHA and does not imitate human input.
 *
 * Problem pages, as in frontend-in:
 *   "Verification failed" -> main page, pause 1 minute, hard refresh, same ID.
 *   CloudFront 403        -> pause 3 minutes, hard refresh, same ID.
 *
 * Only the tab the run was started in is driven. State lives in
 * chrome.storage, so the run survives the site's own reloads.
 */

(() => {
  if (window.__inFormCollectorLoaded) return;
  window.__inFormCollectorLoaded = true;

  const SEARCH_PAGE_URL = 'https://inbiz.in.gov/business-search';
  const DETAILS_URL = 'https://inbiz.in.gov/business-search/details/';

  const ACTION_DELAY_MS = 3000; // between each action (open dropdown, choose, enter, search, open, return)
  const SEARCHES_PER_BATCH = 3; // after this many searches...
  const BATCH_PAUSE_MS = 20000; // ...pause this long
  const RESULT_TIMEOUT_MS = 45000; // how long a search / details page may take
  const SETTLE_MS = 1000; // results must be stable this long before reading them
  const POLL_MS = 300;
  const MAX_CONSECUTIVE_MISSES = 30;
  const BLOCKED_PAUSE_MS = 3 * 60 * 1000;
  const VERIFICATION_PAUSE_MS = 60 * 1000;
  const PAUSE_REPORT_EVERY_MS = 30000;
  const MAX_RETRIES = 2; // per ID, for searches/details that never show a result
  const STORAGE_KEY = 'inFormCollectorState';
  const ID_LENGTH = 15;

  const defaultState = () => ({
    running: false,
    baseNumber: null,
    currentNumber: null,
    currentId: '',
    phase: 'search', // 'search' (on the main page) | 'detail' (opened a result)
    attempt: 0,
    searchesSinceBatchPause: 0,
    pausedUntil: 0,
    pauseReason: '', // 'verification' | 'blocked'
    mainTabId: null,
    checked: 0,
    found: 0,
    saved: 0,
    duplicates: 0,
    misses: 0,
    missStreak: 0,
    errors: 0,
    lastProgressAt: 0,
    lastMessage: 'Idle',
    finishedReason: null,
  });

  let state = defaultState();
  let myTabId = null;
  let busy = false;

  const pad = (n) => String(n).padStart(ID_LENGTH, '0');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const bodyText = () => (document.body ? document.body.innerText || document.body.textContent || '' : '');
  const isSearchPage = () => location.pathname.replace(/\/+$/, '') === '/business-search';

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message) return;
    switch (message.type) {
      case 'START':
        whoAmI().then(() => startRun(message.baseValue || message.baseNumber));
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

  async function whoAmI() {
    if (myTabId != null) return myTabId;
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'WHOAMI' });
      myTabId = resp && resp.tabId != null ? resp.tabId : null;
    } catch {
      myTabId = null;
    }
    return myTabId;
  }

  function persist() {
    return chrome.storage.local.set({ [STORAGE_KEY]: state });
  }

  function broadcast(logLine) {
    if (logLine) state.lastMessage = logLine;
    state.lastProgressAt = Date.now();
    persist();
    chrome.runtime.sendMessage({ type: 'PROGRESS', state, logLine }).catch(() => {});
  }

  /** Wait the fixed action gap; false if the run was stopped meanwhile. */
  async function gap(ms = ACTION_DELAY_MS) {
    await sleep(ms);
    return state.running;
  }

  /** Poll until fn() returns a truthy value or the timeout passes. */
  async function waitFor(fn, timeoutMs = RESULT_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    while (state.running && Date.now() < deadline) {
      const v = fn();
      if (v) return v;
      await sleep(POLL_MS);
    }
    return null;
  }

  // ---------- reading the page ----------

  /** The id in the current URL, if this is a details page. */
  function urlId() {
    const m = /\/business-search\/details\/(\d+)/.exec(location.pathname);
    return m ? m[1] : '';
  }

  /** Text of a node, keeping line breaks (the page uses pre-line values). */
  function textOf(node) {
    if (!node) return '';
    const raw = typeof node.innerText === 'string' && node.innerText ? node.innerText : node.textContent;
    return String(raw || '')
      .split('\n')
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
  }

  /**
   * Every read-only field on the page, grouped by the heading it sits under:
   *   { 'Business Information': { 'Business Name': '…', … }, … }
   * Works from the page's own markup (mds-readonly-grid label/value pairs)
   * rather than fixed positions, so sections can be added or reordered.
   */
  function readSections(root) {
    const sections = {};
    let heading = 'Page';
    const nodes = root.querySelectorAll('h1, h2, h3, h4, .mds-readonly-grid');
    for (const node of nodes) {
      if (/^H[1-4]$/.test(node.tagName)) {
        heading = squash(node.textContent) || heading;
        continue;
      }
      const label = squash(node.querySelector('.mds-readonly-grid_label')?.textContent);
      const valueEl = node.querySelector('.mds-readonly-grid_value');
      if (!label || !valueEl) continue;
      const value = textOf(valueEl);
      const sec = (sections[heading] = sections[heading] || {});
      sec[label] = sec[label] ? `${sec[label]}\n${value}` : value;
    }
    return sections;
  }

  /** Rows of every table, grouped by heading, as "Header: value; …" lines. */
  function readTables(root) {
    const out = {};
    let heading = 'Page';
    for (const node of root.querySelectorAll('h1, h2, h3, h4, table')) {
      if (node.tagName !== 'TABLE') {
        heading = squash(node.textContent) || heading;
        continue;
      }
      const headers = [...node.querySelectorAll('thead th')].map((th) => squash(th.textContent));
      for (const tr of node.querySelectorAll('tbody tr')) {
        const cells = [...tr.querySelectorAll('td')].map((td) => squash(td.textContent));
        if (!cells.some(Boolean)) continue;
        const line = cells.map((c, i) => (headers[i] ? `${headers[i]}: ${c}` : c)).join('; ');
        (out[heading] = out[heading] || []).push(line);
      }
    }
    return out;
  }

  /** First section whose heading matches, else {}. */
  function sectionMatching(sections, re) {
    const key = Object.keys(sections).find((k) => re.test(k));
    return key ? sections[key] : {};
  }

  /** First value whose label matches, searching the given section. */
  function valueMatching(section, re) {
    const key = Object.keys(section).find((k) => re.test(k));
    return key ? section[key] : '';
  }

  /**
   * "1203 CRONES HL, LANESVILLE, IN, 47136 - 9489, USA" ->
   *   { street:'1203 CRONES HL', city:'LANESVILLE', state:'IN', zip:'47136-9489' }
   * Also handles "CITY, IN 47136" and multi-line addresses.
   */
  function splitAddress(address) {
    const flat = String(address || '').replace(/\n+/g, ', ');
    let parts = flat.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length && /^(USA|US|UNITED STATES( OF AMERICA)?)$/i.test(parts[parts.length - 1])) parts.pop();
    const zipRe = /^\d{5}(?:\s*-\s*\d{4})?$/;
    const cleanZip = (z) => z.replace(/\s*-\s*/, '-');
    for (let i = parts.length - 1; i >= 1; i -= 1) {
      // "IN" , "47136 - 9489"
      if (/^[A-Z]{2}$/.test(parts[i - 1]) && zipRe.test(parts[i])) {
        return {
          street: parts.slice(0, Math.max(0, i - 2)).join(', '),
          city: i >= 2 ? parts[i - 2] : '',
          state: parts[i - 1],
          zip: cleanZip(parts[i]),
        };
      }
      // "IN 47136"
      const m = /^([A-Z]{2})\s+(\d{5}(?:\s*-\s*\d{4})?)$/.exec(parts[i]);
      if (m) {
        return {
          street: parts.slice(0, Math.max(0, i - 1)).join(', '),
          city: parts[i - 1] || '',
          state: m[1],
          zip: cleanZip(m[2]),
        };
      }
    }
    return { street: parts.join(', '), city: '', state: '', zip: '' };
  }

  /** Build the record from the rendered details page, or null. */
  function parseDetails(root, id) {
    const sections = readSections(root);
    const info = sectionMatching(sections, /business information/i);
    const name = info['Business Name'] || '';
    if (!name) return null;

    const office = sectionMatching(sections, /principal office/i);
    const officeAddress =
      valueMatching(office, /address/i) ||
      Object.values(office).join(', ') ||
      valueMatching(info, /principal office/i);

    const agent = sectionMatching(sections, /registered agent/i);
    const agentName = valueMatching(agent, /^(registered agent )?name$/i) || valueMatching(agent, /name/i);
    const agentAddress = valueMatching(agent, /address/i);

    const tables = readTables(root);
    const governingKey = Object.keys(tables).find((k) => /governing|officer|principal/i.test(k));
    const governingSection = sectionMatching(sections, /governing|officer/i);

    const addr = splitAddress(officeAddress);
    const oneLine = (s) => String(s || '').replace(/\n+/g, ', ');

    return {
      category: 'in',
      // The real Business ID shown on the page (may differ from the one
      // opened in its date part); the opened one is kept as searchedNumber.
      fileNumber: String(info['Business ID'] || id).replace(/\D/g, '') || id,
      searchedNumber: id,
      name,
      formerName: '',
      nameType: '',
      initialFilingDate: info['Creation Date'] || '',
      status: info['Status'] || '',
      entityType: info['Entity Type'] || '',
      formedIn: info['Jurisdiction of Formation'] || '',
      address: oneLine(officeAddress),
      street: addr.street,
      city: addr.city,
      state: addr.state,
      zip: addr.zip,
      registeredAgent: oneLine(agentName),
      // Indiana-only fields the shared columns don't cover.
      raw: {
        businessId: info['Business ID'] || id,
        detailsUrl: DETAILS_URL + id,
        inactiveDate: info['Inactive Date'] || '',
        expirationDate: info['Expiration Date'] || '',
        businessEntityReportDueDate: info['Business Entity Report Due Date'] || '',
        // "2028/\n2029" (pre-line on the page) -> "2028, 2029"
        yearsDue: (String(info['Years Due'] || '').match(/\d{4}/g) || []).join(', '),
        registeredAgentAddress: oneLine(agentAddress),
        governingPersons: governingKey
          ? tables[governingKey].join(' | ')
          : Object.entries(governingSection).map(([k, v]) => `${k}: ${oneLine(v)}`).join(' | '),
      },
    };
  }

  /**
   * CloudFront's block page (served in place of the site):
   *   403 ERROR / The request could not be satisfied. / Request blocked. …
   *   Generated by cloudfront (CloudFront)
   */
  function isBlockedPage() {
    const title = document.title || '';
    const body = document.body ? document.body.innerText || document.body.textContent || '' : '';
    if (/request could not be satisfied/i.test(title)) return true;
    return /403 ERROR/i.test(body) && /(Request blocked|Generated by cloudfront)/i.test(body);
  }

  // ---------- run control ----------

  function startRun(rawBase) {
    if (state.running) return;
    const digits = String(rawBase == null ? '' : rawBase).replace(/\D/g, '');
    if (!digits || digits.length > ID_LENGTH) {
      broadcast(`Invalid Business ID "${rawBase}" — expected up to ${ID_LENGTH} digits.`);
      return;
    }
    const num = Number(digits);
    state = {
      ...defaultState(),
      running: true,
      baseNumber: num,
      currentNumber: num,
      currentId: pad(num),
      mainTabId: myTabId,
    };
    broadcast(`Starting at ${state.currentId}.`);
    route();
  }

  function stopRun(reason) {
    if (!state.running) return;
    state.running = false;
    state.finishedReason = reason || 'Stopped.';
    broadcast(state.finishedReason);
  }

  /** Decide what to do on whatever page the tab is showing. */
  async function route() {
    if (!state.running || busy) return;
    if (state.pausedUntil > Date.now()) return resumePause();
    if (isBlockedPage()) return startPause('blocked');
    if (/Verification failed/i.test(bodyText())) return startPause('verification');
    if (state.phase === 'detail' && urlId()) return handleDetails();
    if (isSearchPage()) return searchCurrent();
    state.phase = 'search';
    await persist();
    location.assign(SEARCH_PAGE_URL);
  }

  async function advance() {
    state.currentNumber += 1;
    state.currentId = pad(state.currentNumber);
    state.attempt = 0;
    state.phase = 'search';
    await persist();
  }

  async function retryOrSkip(reason) {
    state.attempt += 1;
    state.errors += 1;
    if (state.attempt <= MAX_RETRIES) {
      broadcast(`${state.currentId}: ${reason} — retrying (${state.attempt}/${MAX_RETRIES}).`);
      state.phase = 'search';
      await persist();
      if (!(await gap())) return;
      location.assign(SEARCH_PAGE_URL);
      return;
    }
    await countMiss(`${reason}, skipped`);
  }

  async function countMiss(reason) {
    state.checked += 1;
    state.misses += 1;
    state.missStreak += 1;
    broadcast(`${state.currentId}: ${reason} (${state.missStreak}/${MAX_CONSECUTIVE_MISSES} in a row).`);
    if (state.missStreak >= MAX_CONSECUTIVE_MISSES) {
      stopRun(`Stopped after ${MAX_CONSECUTIVE_MISSES} consecutive misses.`);
      return;
    }
    await advance();
    if (!(await gap())) return;
    // Still on the main page with the form: search the next ID right here.
    // Queued, because this runs inside the current search, which still holds
    // the busy flag until it returns.
    if (isSearchPage()) {
      setTimeout(() => searchCurrent(), 0);
      return;
    }
    location.assign(SEARCH_PAGE_URL);
  }

  // ---------- the search form ----------

  function searchTypeSelect() {
    return document.querySelector('ng-select#search-field');
  }

  function selectedSearchType() {
    return squash(searchTypeSelect()?.querySelector('.ng-value-label')?.textContent);
  }

  function searchButton() {
    return [...document.querySelectorAll('button')].find(
      (b) => /\bsearch\b/i.test(squash(b.textContent)) && b.querySelector('.fa-search')
    );
  }

  function resultsState() {
    const noData = [...document.querySelectorAll('.no-data-container')].find((el) =>
      /No Records Found/i.test(el.textContent)
    );
    if (noData) return { kind: 'none' };
    const rows = [...document.querySelectorAll('table.mds-table tbody tr')].filter((tr) =>
      tr.querySelector('a.mds-link')
    );
    if (rows.length) return { kind: 'rows', rows };
    return null;
  }

  /** Choose "Business ID" in the Search Type dropdown (ng-select). */
  async function chooseBusinessIdType() {
    if (/^Business ID$/i.test(selectedSearchType())) return true;
    const select = searchTypeSelect();
    const container = select && select.querySelector('.ng-select-container');
    if (!container) return false;
    // ng-select opens on mousedown on its container.
    container.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    const option = await waitFor(
      () =>
        [...document.querySelectorAll('.ng-dropdown-panel .ng-option')].find((o) =>
          /^Business ID$/i.test(squash(o.textContent))
        ),
      10000
    );
    if (!option) return false;
    if (!(await gap())) return false;
    option.click();
    return !!(await waitFor(() => /^Business ID$/i.test(selectedSearchType()), 5000));
  }

  /** Put the ID in the Business ID field so Angular's form sees it. */
  function enterBusinessId(id) {
    const input = document.getElementById('search-value');
    if (!input) return false;
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, id);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.blur();
    return input.value === id;
  }

  /**
   * After Search is clicked, wait for a NEW result: the results area must
   * change at least once (the old table / "No Records Found" is replaced or a
   * loader appears), then stay unchanged for SETTLE_MS.
   */
  async function waitForFreshResult(signatureBefore) {
    const deadline = Date.now() + RESULT_TIMEOUT_MS;
    let changed = false;
    let lastSig = signatureBefore;
    let stableSince = Date.now();
    while (state.running && Date.now() < deadline) {
      if (isBlockedPage()) return { kind: 'blocked' };
      if (/Verification failed/i.test(bodyText())) return { kind: 'verification' };
      const sig = resultSignature();
      if (sig !== lastSig) {
        changed = true;
        lastSig = sig;
        stableSince = Date.now();
      }
      const r = resultsState();
      if (r && changed && Date.now() - stableSince >= SETTLE_MS) return r;
      await sleep(POLL_MS);
    }
    return null;
  }

  /** A fingerprint of the results area, to tell a new result from the last one. */
  function resultSignature() {
    const main = document.querySelector('main') || document.body;
    const parts = [];
    for (const el of main.querySelectorAll('.no-data-container, table.mds-table tbody, [class*="loading"], [class*="spinner"]')) {
      parts.push(el.className + ':' + squash(el.textContent).slice(0, 200));
    }
    return parts.join('|');
  }

  async function searchCurrent() {
    if (busy) return;
    busy = true;
    try {
      const id = state.currentId;

      // A fixed pause after every few searches.
      if (state.searchesSinceBatchPause >= SEARCHES_PER_BATCH) {
        broadcast(`Pausing ${BATCH_PAUSE_MS / 1000} s after ${SEARCHES_PER_BATCH} searches.`);
        state.searchesSinceBatchPause = 0;
        await persist();
        if (!(await gap(BATCH_PAUSE_MS))) return;
      }

      // Wait for the form to be on the page.
      const ready = await waitFor(() => searchTypeSelect() && document.getElementById('search-value') && searchButton(), 30000);
      if (!state.running) return;
      if (!ready) return void (await retryOrSkip('the search form did not appear'));

      broadcast(`Searching ${id}…`);
      if (!(await gap())) return;
      if (!(await chooseBusinessIdType())) return void (await retryOrSkip('could not choose "Business ID" in Search Type'));

      if (!(await gap())) return;
      if (!enterBusinessId(id)) return void (await retryOrSkip('could not enter the Business ID'));

      if (!(await gap())) return;
      const before = resultSignature();
      state.phase = 'search';
      state.searchesSinceBatchPause += 1;
      await persist();
      searchButton().click();

      const result = await waitForFreshResult(before);
      if (!state.running) return;
      if (!result) return void (await retryOrSkip('no search result appeared'));
      if (result.kind === 'blocked') return void (await startPause('blocked'));
      if (result.kind === 'verification') return void (await startPause('verification'));
      if (result.kind === 'none') return void (await countMiss('no records found'));

      // Prefer the row for this exact ID; otherwise the first row (the site
      // matches on the trailing sequence number).
      const rows = result.rows;
      const row =
        rows.find((tr) => squash(tr.querySelector('a.mds-link').textContent) === id) || rows[0];
      const link = row.querySelector('a.mds-link');
      const shown = squash(link.textContent);
      broadcast(`${id}: found ${shown} — opening details.`);

      if (!(await gap())) return;
      state.phase = 'detail';
      await persist(); // the details may come back on a fresh page load
      link.click(); // the site's own link; it routes to /business-search/details/<id>

      const opened = await waitFor(() => urlId(), 20000);
      if (!state.running) return;
      if (!opened) return void (await retryOrSkip('the details page did not open'));
    } finally {
      busy = false;
    }
    return handleDetails();
  }

  // ---------- the details page ----------

  async function handleDetails() {
    if (busy) return;
    busy = true;
    try {
      const id = state.currentId;
      const result = await waitFor(() => {
        if (isBlockedPage()) return { kind: 'blocked' };
        const body = bodyText();
        if (/Verification failed/i.test(body)) return { kind: 'verification' };
        if (/Business not found/i.test(body)) return { kind: 'notfound' };
        if (/error loading business details/i.test(body)) return { kind: 'error' };
        const sections = readSections(document);
        const info = sectionMatching(sections, /business information/i);
        if (info['Business Name'] && info['Business ID']) {
          const record = parseDetails(document, id);
          if (record) return { kind: 'record', record };
        }
        return null;
      });
      if (!state.running) return;
      if (!result) return void (await retryOrSkip('the details page did not show a record'));
      if (result.kind === 'blocked') return void (await startPause('blocked'));
      if (result.kind === 'verification') return void (await startPause('verification'));
      if (result.kind === 'notfound') return void (await countMiss('business not found'));
      if (result.kind === 'error') return void (await retryOrSkip('the site could not load this business'));

      const record = result.record;
      const resp = await chrome.runtime
        .sendMessage({ type: 'SAVE_BUSINESS', payload: record })
        .catch((err) => ({ ok: false, error: err.message }));
      if (!resp || !resp.ok) {
        state.errors += 1;
        broadcast(`${id}: save failed (${(resp && resp.error) || 'no response'}) — retrying.`);
        busy = false;
        await sleep(3000);
        return await handleDetails();
      }
      state.checked += 1;
      state.found += 1;
      state.missStreak = 0;
      const idNote = record.fileNumber !== id ? ` (Business ID ${record.fileNumber})` : '';
      if (resp.duplicate) {
        state.duplicates += 1;
        broadcast(`${id}: ${record.name}${idNote} (already stored).`);
      } else {
        state.saved += 1;
        broadcast(`${id}: ${record.name}${idNote} — saved.`);
      }
      await advance();

      if (!(await gap())) return;
      const back = [...document.querySelectorAll('button')].find((b) => /Return to Search/i.test(b.textContent));
      if (back) {
        back.click();
        const home = await waitFor(() => isSearchPage(), 15000);
        if (home) {
          busy = false;
          return await searchCurrent();
        }
      }
      location.assign(SEARCH_PAGE_URL); // no button, or it did not go back
    } finally {
      busy = false;
    }
  }

  // ---------- pauses ----------

  const mmss = (ms) => {
    const t = Math.max(0, Math.ceil(ms / 1000));
    return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
  };

  const PAUSES = {
    verification: { ms: VERIFICATION_PAUSE_MS, label: 'verification failed' },
    blocked: { ms: BLOCKED_PAUSE_MS, label: '403 request blocked' },
  };

  async function startPause(reason) {
    const p = PAUSES[reason];
    if (!(state.pausedUntil > Date.now())) {
      state.pausedUntil = Date.now() + p.ms;
      state.pauseReason = reason;
      state.errors += 1;
      broadcast(
        reason === 'verification'
          ? `${state.currentId}: verification failed — going to the main page, pausing ${mmss(p.ms)}, then hard-refreshing and resuming.`
          : `${state.currentId}: 403 request blocked — pausing ${mmss(p.ms)}, then hard-refreshing and retrying this ID.`
      );
    }
    state.phase = 'search'; // resume by searching the same ID
    await persist();
    return resumePause();
  }

  async function resumePause() {
    if (state.pauseReason === 'verification' && !isSearchPage()) {
      location.assign(SEARCH_PAGE_URL); // spend the pause on the main page
      return;
    }
    const p = PAUSES[state.pauseReason] || PAUSES.blocked;
    let lastReport = 0;
    while (state.running && Date.now() < state.pausedUntil) {
      const left = state.pausedUntil - Date.now();
      if (Date.now() - lastReport >= PAUSE_REPORT_EVERY_MS) {
        lastReport = Date.now();
        broadcast(`Paused after ${p.label} — ${mmss(left)} left.`);
      }
      await sleep(Math.min(1000, left));
    }
    if (!state.running) return;
    state.pausedUntil = 0;
    state.pauseReason = '';
    state.attempt = 0;
    await persist();
    broadcast(`Pause over — hard-refreshing and resuming with ${state.currentId}.`);
    await chrome.runtime.sendMessage({ type: 'HARD_RELOAD' }).catch(() => location.reload());
  }

  // ---------- resume on every page load ----------

  chrome.storage.local.get(STORAGE_KEY).then(async (stored) => {
    const prev = stored && stored[STORAGE_KEY];
    if (!prev) return;
    state = { ...defaultState(), ...prev };
    if (!state.running) return;
    const tabId = await whoAmI();
    if (state.mainTabId != null && tabId !== state.mainTabId) return; // not the run's tab
    route();
  });
})();
