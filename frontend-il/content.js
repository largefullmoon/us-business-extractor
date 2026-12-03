/**
 * Content script for https://apps.ilsos.gov/businessentitysearch/
 *
 * Web-browser-based (DOM) collector — it drives the real page across full-page
 * navigations instead of calling the JSON/HTML endpoint directly:
 *
 *   1. On the SEARCH page: select the "File Number" radio, type the number into
 *      #searchValue and click #btnSearch. The form POSTs and the page reloads
 *      to the RESULTS page.
 *   2. On the RESULTS page: read the first row (File Number, Entity Type, Name,
 *      Status, Date, Agent) and the name cell's td id, then click the row's
 *      "#getDetails" link. The page reloads to the DETAIL page.
 *   3. On the DETAIL page: read the ".display-details" grid (Principal Address,
 *      Agent Information, etc.), save the record to the backend (category "il"),
 *      then navigate back to the SEARCH page for the next number.
 *
 * Because every step is a real navigation, the loop is a STATE MACHINE: the
 * content script re-runs on each page load, detects which page it's on, and
 * does the one step that page calls for. State (current number, the in-flight
 * record, counters) lives in chrome.storage.local so it survives the reloads.
 *
 * A ≥5s pause is taken on every page before acting, so there are at least 5
 * seconds between each navigation.
 */

(() => {
  if (window.__ilCollectorLoaded) return; // guard against double-injection
  window.__ilCollectorLoaded = true;

  const STORAGE_KEY = 'ilCollectorState';
  const SEARCH_URL = 'https://apps.ilsos.gov/businessentitysearch/';
  const STEP_DELAY_MS = 3000; // pause on each page before acting (between every step)
  const PAGE_TIMEOUT_MS = 30000; // max wait for a page's expected element to appear
  const POLL_INTERVAL_MS = 300;
  const CAPTCHA_MIN_WAIT_MS = 15000; // ≥15s pause for a MANUAL CAPTCHA solve before continuing
  const CAPTCHA_POLL_MS = 2500; // how often to re-check whether the challenge has been cleared

  // ----- API method (method === 'api') -----
  // Same-origin POST to the entity-search endpoint with method=getDetails. The
  // transId is incremented each round; the HTML detail response is parsed
  // directly (no page navigation), so it's much faster than the DOM flow.
  const API_URL = 'https://apps.ilsos.gov/businessentitysearch/businessentitysearch';
  const API_FETCH_TIMEOUT_MS = 20000; // abort a single request after this → treated as an error
  const API_DELAY_MS = 3000; // normal pause between getDetails calls
  const API_LONG_DELAY_MS = 15000; // longer breather to dodge rate-limiting…
  const API_LONG_DELAY_EVERY = 25; // …taken once every this many calls
  const API_ERROR_PAUSE_MS = 20000; // back off this long after an API error, then retry the SAME transId

  const defaultState = () => ({
    running: false,
    numLength: 8, // width of the File Number, preserved across increments
    baseNumber: null,
    currentNumber: null,
    pendingQuery: null, // the File Number currently being processed
    partial: null, // record built from the results row, awaiting detail merge
    missStreak: 0,
    found: 0,
    saved: 0,
    duplicates: 0,
    errors: 0,
    lastMessage: 'Idle',
    finishedReason: null,
    method: 'dom', // 'dom' (drive the page by File Number) or 'api' (getDetails by transId)
    processed: 0, // completed API calls this run (drives the every-N long pause)
    awaitingCaptcha: false, // true while waiting for the user to clear a bot challenge
  });

  let state = defaultState();
  let loopToken = 0; // incremented on stop so an in-flight step exits

  const fileNo = (n) => String(n).padStart(state.numLength, '0');
  const stopped = (token) => !state.running || token !== loopToken;

  // ---------- messaging with popup ----------

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message) return;
    switch (message.type) {
      case 'START':
        startRun(message.baseNumber, message.method);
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

  /**
   * Save the run's state. Returns the storage promise: every step that is
   * about to navigate (Submit, the entity link, back to search) must AWAIT it,
   * otherwise the page can unload before the write lands and the next page
   * resumes from the old position — which is what made the run repeat the
   * same item after each reload.
   */
  function persist() {
    return chrome.storage.local.set({ [STORAGE_KEY]: state });
  }

  function broadcast(logLine) {
    persist();
    chrome.runtime.sendMessage({ type: 'PROGRESS', state, logLine }).catch(() => {});
  }

  /** Tell the background navigation-watchdog about this tab's automation state.
   *  ALIVE = this page loaded & a step is running; PROGRESS = an item finished
   *  (so the throttle backoff can reset); STOP = the run ended. */
  function notifyBg(type) {
    try {
      chrome.runtime.sendMessage({ type }).catch(() => {});
    } catch {
      /* background asleep — ignore */
    }
  }

  // ---------- run control ----------

  function startRun(rawBase, method) {
    if (state.running) return;
    const digits = String(rawBase ?? '').replace(/\D/g, '');
    const baseNumber = Number(digits);
    if (!digits || !Number.isSafeInteger(baseNumber) || baseNumber <= 0) {
      state.lastMessage = 'Invalid start number';
      broadcast('Invalid number (expected digits, e.g. 18192552 or transId 696845487)');
      return;
    }
    state = defaultState();
    state.running = true;
    state.method = method === 'api' ? 'api' : 'dom';
    state.numLength = digits.length;
    state.baseNumber = baseNumber;
    state.currentNumber = baseNumber;
    if (state.method === 'api') {
      state.lastMessage = `Starting at transId ${baseNumber} (API)`;
      broadcast(`Run started at transId ${baseNumber} via API`);
      runApiLoop(++loopToken);
    } else {
      state.lastMessage = `Starting at ${fileNo(baseNumber)}`;
      broadcast(`Run started at ${fileNo(baseNumber)}`);
      step(++loopToken);
    }
  }

  function stopRun(reason) {
    if (!state.running) return;
    loopToken++;
    state.running = false;
    state.finishedReason = reason;
    state.lastMessage = reason;
    broadcast(reason);
    notifyBg('AUTOMATION_STOP'); // cancel any pending watchdog retry
  }

  async function advance() {
    state.currentNumber++;
    state.pendingQuery = null;
    state.partial = null;
    await persist();
    notifyBg('AUTOMATION_PROGRESS'); // a search completed → reset the watchdog backoff
  }

  /**
   * Go back to the main search page, in THIS tab, for the next item. The
   * state is saved first (awaited) so the reloaded page continues from the
   * right number.
   */
  async function gotoSearch() {
    await persist();
    window.location.assign(SEARCH_URL);
  }

  // ---------- state machine ----------

  /** Which page are we on right now? */
  function detectPage() {
    if (pageIsChallenge()) return 'challenge';
    if (document.querySelector('.display-details')) return 'detail';
    const errBox = document.getElementById('errorSummary');
    const noResults = errBox && /no results found/i.test(errBox.textContent || '');
    const dataRow = document.querySelector('#sortTable tbody tr td');
    if (noResults || dataRow) return 'results';
    if (document.getElementById('searchValue') && document.getElementById('btnSearch')) {
      return 'search';
    }
    return 'unknown';
  }

  /** True if the current page is an Akamai/CAPTCHA bot-challenge page. */
  function pageIsChallenge() {
    return (
      /Challenge Validation/i.test(document.title || '') ||
      !!document.querySelector('form[name="sec_chlge_form"], #sec-cpt-if')
    );
  }

  /**
   * DOM mode: a CAPTCHA/bot-challenge page is showing in this tab. The run stays
   * active but PAUSES here — we never navigate or act while it's up, so nothing
   * interferes with solving. We wait at least CAPTCHA_MIN_WAIT_MS and keep
   * waiting until the user clears it, then continue automatically.
   *
   * Solving the challenge submits its form, which NAVIGATES the page (reloading
   * this script). In that case this context is discarded and the reloaded page's
   * resume → step() carries on (it honors awaitingCaptcha). The poll below
   * covers the rarer case where the challenge clears in place without a reload.
   */
  async function handleChallenge(token) {
    state.awaitingCaptcha = true; // persisted, so a post-solve reload knows to wait
    state.baseNumber = state.currentNumber; // resume hint for the popup
    persist();
    broadcast(
      'CAPTCHA challenge — paused. Solve it manually in this tab; I will wait ' +
        '(at least 15s) and continue automatically once it clears.'
    );

    const started = Date.now();
    while (!stopped(token)) {
      await sleep(CAPTCHA_POLL_MS);
      if (!pageIsChallenge() && Date.now() - started >= CAPTCHA_MIN_WAIT_MS) break;
    }
    if (stopped(token)) return;

    state.awaitingCaptcha = false;
    persist();
    broadcast('CAPTCHA cleared — continuing.');
    step(token);
  }

  /** Polls until this tab is no longer showing a challenge (user solved it), or
   *  the run is stopped. Returns true when cleared, false if stopped. */
  async function waitForChallengeCleared(token) {
    while (!stopped(token)) {
      if (!pageIsChallenge()) return true;
      await sleep(2000);
    }
    return false;
  }

  /** Resume entry for API mode: if a challenge is pending, wait for the user to
   *  clear it (it's shown in this tab), then run the API loop. */
  async function resumeApi(token) {
    if (state.awaitingCaptcha) {
      if (pageIsChallenge()) {
        broadcast('Solve the CAPTCHA shown in this tab — the API run resumes automatically.');
        if (!(await waitForChallengeCleared(token))) return;
      }
      state.awaitingCaptcha = false;
      persist();
      broadcast('Challenge cleared — resuming API run in 15s…');
      await sleep(CAPTCHA_MIN_WAIT_MS);
      if (stopped(token)) return;
    }
    runApiLoop(token);
  }

  async function step(token) {
    if (stopped(token)) return;
    notifyBg('AUTOMATION_ALIVE'); // this tab loaded OK → register it with the watchdog
    const page = detectPage();

    // A CAPTCHA can appear on ANY page (search, results, or detail). It takes
    // priority: pause and wait for the user to solve it manually.
    if (page === 'challenge') {
      await handleChallenge(token);
      return;
    }
    // Landed on real content right after a challenge was solved (solving it
    // navigates here). Honor the ≥15s pause, then clear the flag and carry on.
    if (state.awaitingCaptcha) {
      broadcast('CAPTCHA cleared — continuing in 15s…');
      await sleep(CAPTCHA_MIN_WAIT_MS);
      if (stopped(token)) return;
      state.awaitingCaptcha = false;
      persist();
    }

    try {
      if (page === 'detail') await handleDetail(token);
      else if (page === 'results') await handleResults(token);
      else if (page === 'search') await doSearch(token);
      else {
        // Unexpected page — wait, then return to the search page.
        broadcast('Unexpected page — returning to search…');
        await sleep(STEP_DELAY_MS);
        if (!stopped(token)) await gotoSearch();
      }
    } catch (err) {
      state.errors++;
      broadcast(`Error: ${err.message}`);
      await sleep(STEP_DELAY_MS);
      if (!stopped(token)) await gotoSearch();
    }
  }

  /** SEARCH page: pick File Number, type the number, submit. */
  async function doSearch(token) {
    if (!(await waitForEl('#searchValue', token))) return;
    await sleep(STEP_DELAY_MS); // ≥5s before acting
    if (stopped(token)) return;

    const query = fileNo(state.currentNumber);
    state.pendingQuery = query;
    state.partial = null;
    state.lastMessage = `Searching ${query} (miss streak ${state.missStreak})`;
    broadcast(`Searching ${query}…`);

    // Select the "File Number" search method.
    const radio = document.querySelector('input[name="searchMethod"][value="f"]');
    if (radio && !radio.checked) {
      radio.click();
      await sleep(STEP_DELAY_MS);
      if (stopped(token)) return;
    }

    const input = document.getElementById('searchValue');
    if (!input) return;
    input.value = query;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(STEP_DELAY_MS);
    if (stopped(token)) return;

    const btn = document.getElementById('btnSearch');
    if (!btn) return;
    await persist(); // pendingQuery must be stored before the page unloads
    btn.click(); // submits the form → navigates to the RESULTS page
  }

  /** RESULTS page: read the first row, then open its detail (or record a miss). */
  async function handleResults(token) {
    await sleep(STEP_DELAY_MS); // ≥5s before acting
    if (stopped(token)) return;

    const query = state.pendingQuery || fileNo(state.currentNumber);
    const errBox = document.getElementById('errorSummary');
    const noResults = errBox && /no results found/i.test(errBox.textContent || '');
    const row = document.querySelector('#sortTable tbody tr');
    const record = !noResults && row ? rowToRecord(row) : null;

    if (!record || !record.fileNumber || record.fileNumber !== query) {
      state.missStreak++;
      broadcast(`No data for ${query} (streak ${state.missStreak})`);
      await advance();
      await gotoSearch();
      return;
    }

    // If we already have a partial for this query, we somehow returned to the
    // results page after opening details — save the table data and move on so
    // we never loop between results and detail.
    if (state.partial && state.partial.fileNumber === query) {
      await saveRecord(state.partial, query);
      state.missStreak = 0;
      await advance();
      await gotoSearch();
      return;
    }

    state.missStreak = 0;
    state.found++;
    state.partial = record;
    broadcast(`Hit ${query}: "${record.name}" — opening details…`);

    const link =
      row.querySelector('a[href="#getDetails"]') || row.querySelector('a');
    if (!link) {
      // No detail link — save the table-row data only.
      await saveRecord(record, query);
      await advance();
      await gotoSearch();
      return;
    }
    await persist(); // the results-row record must be stored before the page unloads
    link.click(); // submits getDetails → navigates to the DETAIL page
  }

  /** DETAIL page: read the detail grid, merge into the record, save, continue. */
  async function handleDetail(token) {
    await sleep(STEP_DELAY_MS); // ≥5s before acting
    if (stopped(token)) return;

    const query = state.pendingQuery || (state.partial && state.partial.fileNumber);
    const record = state.partial || { fileNumber: query, name: '', formedIn: 'ILLINOIS' };

    mergeDetail(record);
    await saveRecord(record, query);
    await advance();
    await gotoSearch();
  }

  async function saveRecord(record, query) {
    const payload = { ...record, category: 'il', searchedNumber: query };
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'SAVE_BUSINESS', payload });
      if (resp && resp.ok) {
        if (resp.duplicate) {
          state.duplicates++;
          broadcast(`Hit ${query}: "${record.name}" — already in backend, skipped`);
        } else {
          state.saved++;
          broadcast(`Hit ${query}: "${record.name}" — saved`);
        }
      } else {
        state.errors++;
        broadcast(`Hit ${query}: "${record.name}" — backend error: ${resp && resp.error}`);
      }
    } catch (err) {
      state.errors++;
      broadcast(`Hit ${query}: backend unreachable (${err.message})`);
    }
  }

  // ---------- API method (getDetails by transId) ----------

  /**
   * API loop: POST getDetails for each transId, parse the HTML detail response,
   * save, and move to the next transId. No page navigation — runs continuously
   * on the current page. No miss limit; stops only when the user presses Stop.
   */
  async function runApiLoop(token) {
    while (state.running && token === loopToken) {
      const transId = String(state.currentNumber);
      state.lastMessage = `Fetching transId ${transId} (miss streak ${state.missStreak})`;
      broadcast(`Fetching transId ${transId}…`);

      let outcome = null;
      try {
        outcome = await fetchDetailsByTransId(transId);
      } catch (err) {
        state.errors++;
        broadcast(`Error on ${transId}: ${err.message}`);
      }

      if (stopped(token)) return;

      if (outcome === 'error') {
        // Network/HTTP/timeout failure — back off and retry the SAME transId.
        state.errors++;
        broadcast(
          `API error on transId ${transId} — retrying in ${Math.round(API_ERROR_PAUSE_MS / 1000)}s`
        );
        await sleep(API_ERROR_PAUSE_MS);
        continue;
      }

      if (outcome === 'challenge') {
        // Akamai bot-challenge (CAPTCHA) returned to our background fetch. We do
        // NOT solve it. Instead, navigate THIS tab to the site so Akamai renders
        // the challenge for the user to solve; clearing it sets the session
        // clearance cookie and the run auto-resumes from this same transId
        // (baseNumber) via resumeApi() on the next page load.
        state.awaitingCaptcha = true;
        state.baseNumber = state.currentNumber; // resume point
        persist();
        broadcast(
          `CAPTCHA/bot challenge at transId ${transId} — opening it in this tab. ` +
            `Solve it and the run resumes automatically from ${transId}.`
        );
        window.location.assign(SEARCH_URL);
        return;
      }

      if (outcome) {
        state.missStreak = 0;
        state.found++;
        await saveRecord(outcome, transId);
      } else {
        state.missStreak++;
        broadcast(`No data for transId ${transId} (streak ${state.missStreak})`);
      }

      state.currentNumber++;
      state.processed = (state.processed || 0) + 1;
      broadcast(null);
      await sleep(apiDelay());
    }
  }

  function apiDelay() {
    if (state.processed > 0 && state.processed % API_LONG_DELAY_EVERY === 0) {
      return API_LONG_DELAY_MS;
    }
    return API_DELAY_MS;
  }

  /**
   * One getDetails POST. Returns:
   *   - a record object → the transId resolved to an entity (hit),
   *   - null            → no entity for this transId (miss),
   *   - 'error'         → network/timeout/non-2xx failure (retry).
   */
  async function fetchDetailsByTransId(transId) {
    const body = new URLSearchParams({
      command: 'entitySearch',
      method: 'getDetails',
      transId: String(transId),
      resultspage: '',
      searchValue: '',
      sortTable_length: '100',
    }).toString();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), API_FETCH_TIMEOUT_MS);
    let resp;
    try {
      resp = await fetch(API_URL, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Accept: 'text/html, */*',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body,
        signal: controller.signal,
      });
    } catch {
      return 'error';
    } finally {
      clearTimeout(timer);
    }
    if (!resp.ok) return 'error';

    let html;
    try {
      html = await resp.text();
    } catch {
      return 'error';
    }
    // Akamai sometimes answers with a bot-challenge (CAPTCHA) page instead of
    // the detail. We do NOT try to solve it — the caller pauses so the user can
    // clear it in the browser, which sets the session's clearance cookie.
    if (htmlIsChallenge(html)) return 'challenge';

    const doc = new DOMParser().parseFromString(html, 'text/html');
    // The detail grid is only present when the transId maps to an entity.
    if (!doc.querySelector('.display-details')) return null;
    return buildRecordFromDetail(doc, transId);
  }

  /** True if an HTML body is an Akamai/CAPTCHA bot-challenge page (not data). */
  function htmlIsChallenge(html) {
    return /Challenge Validation|sec_chlge_form|akamai-challenge|id=["']sec-cpt-if["']/i.test(
      String(html || '')
    );
  }

  /** Builds the standard record from a parsed getDetails detail document. */
  function buildRecordFromDetail(doc, transId) {
    const d = parseDetailDoc(doc);
    const get = (label) => d[label] || '';

    const name = get('Entity Name');
    const fileNumber = (get('File Number') || '').replace(/\s+/g, '');
    // No entity name and no file number → not a real entity (miss).
    if (!name && !fileNumber) return null;

    const statusRaw = get('Status');
    const entityTypeVal = get('Entity Type');
    const typeOfLLC = get('Type of LLC');
    const orgDate = get('Org. Date/Admission Date');
    const agentInfo = get('Agent Information');
    const addr = parseAddress(get('Principal Address'));
    const combinedType = [typeOfLLC, entityTypeVal].filter(Boolean).join(' ').trim();

    return {
      fileNumber: fileNumber || `T${transId}`,
      name,
      formerName: '',
      nameType: '',
      initialFilingDate: toIsoDate(orgDate),
      status: statusRaw ? statusRaw.split(/\s+on\s+/i)[0].trim() || statusRaw : '',
      entityType: combinedType || entityTypeVal,
      formedIn: 'ILLINOIS',
      address: addr ? addr.full : '',
      street: addr ? addr.street : '',
      city: addr ? addr.city : '',
      state: addr ? addr.state : '',
      zip: addr ? addr.zip : '',
      registeredAgent: agentInfo ? agentInfo.split('\n')[0].trim() : '',
      raw: {
        transId: String(transId),
        detailEntityName: name,
        principalAddress: get('Principal Address'),
        detailFileNumber: get('File Number'),
        statusFull: statusRaw,
        entityType: entityTypeVal,
        typeOfLLC,
        orgDate,
        jurisdiction: get('Jurisdiction'),
        duration: get('Duration'),
        annualReportFilingDate: get('Annual Report Filing Date'),
        annualReportYear: get('Annual Report Year'),
        agentInformation: agentInfo,
        agentChangeDate: get('Agent Change Date'),
      },
    };
  }

  // ---------- parsing helpers ----------

  async function waitForEl(selector, token) {
    const deadline = Date.now() + PAGE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (stopped(token)) return false;
      if (document.querySelector(selector)) return true;
      await sleep(POLL_INTERVAL_MS);
    }
    return !!document.querySelector(selector);
  }

  /** "06-09-2026" (or "06/09/2026") → "2026-06-09"; passes through otherwise. */
  function toIsoDate(value) {
    const m = String(value || '').match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
    return m ? `${m[3]}-${m[1]}-${m[2]}` : String(value || '').trim();
  }

  /**
   * Parses the first results-table row. The Name cell carries the detail id and
   * an <a>, so it is located via that anchor (layout-robust). Columns:
   *   0 File Number, 1 Entity Type, [name cell], Status, Date, Agent.
   */
  function rowToRecord(row) {
    const cells = [...row.querySelectorAll('td')];
    if (!cells.length) return null;
    const txt = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');

    const fileNumber = txt(cells[0]);
    if (!fileNumber) return null;
    const entityType = txt(cells[1]);

    const anchor = row.querySelector('td a');
    const nameTd = anchor ? anchor.closest('td') : cells[2];
    const name = txt(nameTd);
    const idx = cells.indexOf(nameTd);
    const status = idx >= 0 ? txt(cells[idx + 1]) : '';
    const dateRaw = idx >= 0 ? txt(cells[idx + 2]) : '';
    const registeredAgent = idx >= 0 ? txt(cells[idx + 3]) : '';

    return {
      fileNumber,
      name,
      formerName: '',
      nameType: '',
      initialFilingDate: toIsoDate(dateRaw),
      status,
      entityType,
      formedIn: 'ILLINOIS',
      address: '',
      street: '',
      city: '',
      state: '',
      zip: '',
      registeredAgent,
      raw: {
        fileNumber,
        entityType,
        name,
        status,
        registeredEffectiveDate: dateRaw,
        registeredAgent,
        detailId: nameTd ? nameTd.id : '',
      },
    };
  }

  /** Merges the live ".display-details" grid into `record`. */
  function mergeDetail(record) {
    const d = parseDetailDoc(document);
    const get = (label) => d[label] || '';

    const entityName = get('Entity Name');
    const principal = get('Principal Address');
    const statusRaw = get('Status');
    const entityTypeVal = get('Entity Type');
    const typeOfLLC = get('Type of LLC');
    const orgDate = get('Org. Date/Admission Date');
    const agentInfo = get('Agent Information');

    if (entityName) record.name = entityName;
    if (statusRaw) record.status = statusRaw.split(/\s+on\s+/i)[0].trim() || statusRaw;
    const combinedType = [typeOfLLC, entityTypeVal].filter(Boolean).join(' ').trim();
    if (combinedType) record.entityType = combinedType;
    if (orgDate) record.initialFilingDate = toIsoDate(orgDate);

    const addr = parseAddress(principal);
    if (addr) {
      record.address = addr.full;
      record.street = addr.street;
      record.city = addr.city;
      record.state = addr.state;
      record.zip = addr.zip;
    }
    if (agentInfo) record.registeredAgent = agentInfo.split('\n')[0].trim();

    record.raw = {
      ...(record.raw || {}),
      detailEntityName: entityName,
      principalAddress: principal,
      detailFileNumber: get('File Number'),
      statusFull: statusRaw,
      entityType: entityTypeVal,
      typeOfLLC,
      orgDate,
      jurisdiction: get('Jurisdiction'),
      duration: get('Duration'),
      annualReportFilingDate: get('Annual Report Filing Date'),
      annualReportYear: get('Annual Report Year'),
      agentInformation: agentInfo,
      agentChangeDate: get('Agent Change Date'),
    };
  }

  /** Element text with <br> turned into newlines. */
  function elText(el) {
    let out = '';
    el.childNodes.forEach((node) => {
      if (node.nodeType === 3) out += node.textContent;
      else if (node.nodeName === 'BR') out += '\n';
      else out += node.textContent || '';
    });
    return out
      .split('\n')
      .map((s) => s.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
  }

  /** Reads the ".display-details" label/value grid into an object. */
  function parseDetailDoc(root) {
    const out = {};
    const container = root.querySelector('.display-details') || root.body || root;
    const cols = [...container.querySelectorAll('.row > div')];
    for (let i = 0; i < cols.length; i++) {
      const b = cols[i].querySelector('b');
      if (!b) continue;
      const label = (b.textContent || '').replace(/\s+/g, ' ').trim().replace(/:$/, '');
      const valCol = cols[i + 1];
      if (!label || !valCol || valCol.querySelector('b')) continue;
      if (!(label in out)) out[label] = elText(valCol);
    }
    return out;
  }

  /**
   * Parses "1883 COUNTRY CLUB ROAD\nCARBONDALE,IL 629030000" into
   * { street, city, state, zip, full }. Handles "City,ST"/"City, ST" and both
   * 5- and 9-digit ZIPs (a "-0000" +4 is dropped).
   */
  function parseAddress(value) {
    const v = String(value || '').trim();
    if (!v) return null;
    const lines = v.split('\n').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const last = lines[lines.length - 1] || '';
    const m = last.match(/^(.*?),?\s*([A-Za-z]{2})\s+(\d{5})(?:-?(\d{4}))?\s*$/);
    let street;
    let city = '';
    let state = '';
    let zip = '';
    if (m && lines.length >= 2) {
      street = lines.slice(0, -1).join(', ');
      city = m[1].trim();
      state = m[2].toUpperCase();
      zip = m[4] && m[4] !== '0000' ? `${m[3]}-${m[4]}` : m[3];
    } else {
      street = lines.join(', ');
    }
    const full =
      [street, [city, state].filter(Boolean).join(', '), zip].filter(Boolean).join(', ') ||
      lines.join(', ');
    return { street, city, state, zip, full };
  }

  // ---------- resume on every page load ----------

  chrome.storage.local.get(STORAGE_KEY).then((stored) => {
    const prev = stored && stored[STORAGE_KEY];
    if (prev) state = { ...defaultState(), ...prev };
    if (!state.running) return;
    const token = ++loopToken;
    // API mode runs a continuous fetch loop (resumeApi first clears any pending
    // CAPTCHA); DOM mode resumes the page-step state machine. Let the page
    // settle first either way.
    if (state.method === 'api') setTimeout(() => resumeApi(token), 1200);
    else setTimeout(() => step(token), 1200);
  });

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
})();
