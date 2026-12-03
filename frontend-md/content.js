/**
 * MD collector — egov.maryland.gov/BusinessExpress  (page-driven)
 *
 * Works through the site's own pages, the same way a person would:
 *
 *   1. Search page: choose "Department ID", type the ID, click Search.
 *   2. Results:     "not found" notice -> count a miss, search the next ID.
 *                   results table      -> click the business name.
 *   3. Detail page: the site opens it in a NEW TAB. That tab reads General
 *                   Information, saves it, reports the result back through
 *                   chrome.storage, and closes itself.
 *   4. Main tab:    receives the result, updates the progress and searches the
 *                   next ID on the page it is already on.
 *
 * Only the main tab (the one the run was started in) drives the run and shows
 * progress; tabs are told apart by tab id. The run's position lives in
 * chrome.storage so a reload of the main tab picks up where it left off.
 *
 * Cloudflare Turnstile: the site's own scripts attach Turnstile to these forms
 * and handle it on every submit. This extension never reads, creates or
 * interacts with Turnstile tokens or widgets. If Cloudflare shows a check that
 * needs a person, the run waits on that page until it is completed.
 *
 * Department IDs are a letter followed by eight digits (W27732023); the run
 * keeps the letter and increments the number, stopping after
 * MAX_CONSECUTIVE_MISSES misses in a row.
 */

(() => {
  if (window.__mdCollectorLoaded) return;
  window.__mdCollectorLoaded = true;

  const SEARCH_PAGE_URL = 'https://egov.maryland.gov/BusinessExpress/EntitySearch';
  const MAX_CONSECUTIVE_MISSES = 30;
  const STEP_DELAY_MS = 3000; // before each step: choose Department ID, enter it, Search, open the business, read it
  const BUSINESS_GAP_MS = 5000; // after each business (found or not), before the next search
  const BUSINESSES_PER_BATCH = 3; // after this many businesses...
  const BATCH_PAUSE_MS = 20000; // ...an extra pause of this long
  const NAV_WAIT_MS = 60000; // how long a click may take to load the next page
  const STORAGE_KEY = 'mdCollectorState';
  // Channel from the detail tab back to the main tab.
  const RESULT_KEY = 'mdDetailResult';
  // How long the main tab waits for the detail tab to report back.
  const DETAIL_WAIT_MS = 90000;
  const ID_DIGITS = 8; // W + 8 digits

  // Same field names as the other collectors so the shared popup renders it.
  const defaultState = () => ({
    running: false,
    prefix: 'W',
    baseNumber: null,
    currentNumber: null,
    currentId: '',
    phase: 'search', // 'search' -> 'searching' -> ('detail') -> 'search'
    pendingId: '', // the id whose result/detail page we are waiting for
    sinceBatchPause: 0, // businesses since the last 20 s pause
    mainTabId: null, // the tab the run was started in; only it drives the run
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
  let navWatchdog = null;
  let detailWaiter = null; // { id, listener, timer } while waiting on a detail tab
  let myTabId = null;

  /** This page's tab id, from the background worker. */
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

  function persist() {
    return chrome.storage.local.set({ [STORAGE_KEY]: state });
  }

  function broadcast(logLine) {
    if (logLine) state.lastMessage = logLine;
    state.lastProgressAt = Date.now();
    persist();
    chrome.runtime.sendMessage({ type: 'PROGRESS', state, logLine }).catch(() => {});
  }

  /** "W27732023" or 27732023 -> { prefix:'W', num:27732023 } */
  function parseId(value) {
    const s = String(value == null ? '' : value).trim().toUpperCase();
    const m = /^([A-Z]?)(\d+)$/.exec(s);
    if (!m) return null;
    return { prefix: m[1] || 'W', num: Number(m[2]) };
  }

  const formatId = (prefix, num) => prefix + String(num).padStart(ID_DIGITS, '0');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toUpperCase();
  const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();

  // ---------- run control ----------

  function startRun(rawBase) {
    if (state.running) return;
    const parsed = parseId(rawBase);
    if (!parsed) {
      broadcast(`Invalid Department ID "${rawBase}" — expected a letter followed by 8 digits.`);
      return;
    }
    state = {
      ...defaultState(),
      running: true,
      prefix: parsed.prefix,
      baseNumber: parsed.num,
      currentNumber: parsed.num,
      currentId: formatId(parsed.prefix, parsed.num),
      mainTabId: myTabId,
    };
    broadcast(`Starting at ${state.currentId}.`);
    handlePage();
  }

  function stopRun(reason) {
    clearTimeout(navWatchdog);
    stopWaitingForDetail();
    if (!state.running) return;
    state.running = false;
    state.finishedReason = reason || 'Stopped.';
    broadcast(state.finishedReason);
  }

  /**
   * Pause after a business is done (found or not): BUSINESS_GAP_MS, plus
   * BATCH_PAUSE_MS after every BUSINESSES_PER_BATCH businesses. The count is
   * stored, so it carries across page loads.
   */
  async function paceAfterBusiness() {
    state.sinceBatchPause = (state.sinceBatchPause || 0) + 1;
    await persist();
    await sleep(BUSINESS_GAP_MS);
    if (!state.running) return false;
    if (state.sinceBatchPause >= BUSINESSES_PER_BATCH) {
      state.sinceBatchPause = 0;
      await persist();
      broadcast(`Pausing ${BATCH_PAUSE_MS / 1000} s after ${BUSINESSES_PER_BATCH} businesses.`);
      await sleep(BATCH_PAUSE_MS);
    }
    return state.running;
  }

  /** The site's "New Search" link on the details page, if present. */
  function newSearchLink() {
    return [...document.querySelectorAll('a')].find(
      (a) => /New Search/i.test(a.textContent) && /\/BusinessExpress\/EntitySearch\/?$/i.test(a.getAttribute('href') || '')
    );
  }

  /** Back to the search page: click "New Search" if it is there, else load it. */
  async function backToSearch() {
    await persist(); // must be stored before the page navigates away
    const link = newSearchLink();
    if (link) link.click();
    else location.assign(SEARCH_PAGE_URL);
  }

  /** Move on to the next Department ID. */
  function advance() {
    state.currentNumber += 1;
    state.currentId = formatId(state.prefix, state.currentNumber);
    state.phase = 'search';
    state.pendingId = '';
  }

  /**
   * After a click that should load a new page: if nothing has loaded by the
   * deadline, say so (usually a Cloudflare check waiting for a person) and try
   * the same step again. Only one retry is armed at a time.
   */
  function armNavWatchdog(what) {
    clearTimeout(navWatchdog);
    navWatchdog = setTimeout(async () => {
      if (!state.running) return;
      broadcast(`${state.pendingId || state.currentId}: ${what} did not load a page yet — if a Cloudflare check is showing, complete it. Trying again.`);
      state.errors += 1;
      state.phase = 'search';
      state.pendingId = '';
      await persist();
      handlePage();
    }, NAV_WAIT_MS);
  }

  // ---------- page recognition ----------

  const isDetailPage = () =>
    !document.getElementById('EntitySearchFormId') &&
    !!findLabelEl(document, ['Department ID Number']) &&
    !!findLabelEl(document, LABELS.name);

  const isSearchPage = () => !!document.getElementById('EntitySearchFormId');


  /** What the search page currently shows for `id`: 'miss' | 'hit' | 'none'. */
  function searchResultFor(id) {
    const input = document.getElementById('DepartmentId');
    const shownFor = input ? norm(input.value) : '';
    if (shownFor !== norm(id)) return { kind: 'none' };

    // Not found — redesigned site: <p class="usa-alert__text">We could not find
    // a business with that Department ID…</p>; old site: #noFoundNotice.
    const alerts = [...document.querySelectorAll('.usa-alert__text, #noFoundNotice')];
    if (alerts.some((a) => /could not find a business|was not found/i.test(a.textContent))) {
      return { kind: 'miss' };
    }

    // Found — redesigned site: <ul id="entitySearchResults"><li> with the name
    // in <strong>, "W27743806 · Active" in <small>, and a "View business"
    // button whose onclick is GoToBusiness('W27743806', 0, true).
    const hits = [];
    for (const li of document.querySelectorAll('#entitySearchResults > li')) {
      const opener = li.querySelector('[onclick*="GoToBusiness"], a[href*="GoToBusiness"]');
      if (!opener) continue;
      const rowId = ((li.querySelector('small')?.textContent || li.textContent).match(/[A-Za-z]\d{8}/) || [''])[0];
      hits.push({ link: opener, name: squash(li.querySelector('strong')?.textContent), rowId });
    }
    // Old site: table rows.
    for (const row of document.querySelectorAll('#newTblBusSearch tbody tr')) {
      const cells = row.querySelectorAll('td');
      const link = row.querySelector('a');
      if (!cells.length || !link) continue;
      hits.push({ link, name: squash(link.textContent), rowId: squash(cells[0].textContent) });
    }
    if (hits.length) {
      const hit = hits.find((h) => norm(h.rowId) === norm(id)) || hits[0];
      return { kind: 'hit', link: hit.link, name: hit.name, rowId: hit.rowId };
    }
    return { kind: 'none' };
  }

  /**
   * "javascript:GoToBusiness('W27732023', 0, true);" -> ['W27732023', 0, true]
   * Only plain string / number / boolean arguments are accepted.
   */
  function goToBusinessArgs(href) {
    const m = /GoToBusiness\s*\(([^)]*)\)/.exec(String(href || ''));
    if (!m) return null;
    const args = [];
    for (const raw of m[1].split(',')) {
      const t = raw.trim();
      if (/^'[^']*'$/.test(t) || /^"[^"]*"$/.test(t)) args.push(t.slice(1, -1));
      else if (/^-?\d+(\.\d+)?$/.test(t)) args.push(Number(t));
      else if (t === 'true' || t === 'false') args.push(t === 'true');
      else return null;
    }
    return args;
  }

  /**
   * Open the business behind a results-table link by calling the page's own
   * GoToBusiness() with the link's arguments (see background.js for why a
   * plain click on a javascript: link does not work from an extension).
   */
  async function openBusiness(link) {
    const args = goToBusinessArgs(link.getAttribute('onclick') || link.getAttribute('href'));
    if (args) {
      const resp = await chrome.runtime
        .sendMessage({ type: 'GO_TO_BUSINESS', args })
        .catch((err) => ({ ok: false, error: err.message }));
      if (resp && resp.ok) return;
      broadcast(`Could not open the business via GoToBusiness (${(resp && resp.error) || 'not found on the page'}) — trying the link.`);
    }
    link.click(); // fallback: the site's own button / link
  }

  // ---------- the step machine, run on every page load ----------

  async function handlePage() {
    if (!state.running) return;

    if (isDetailPage()) return runDetailWorker();
    if (isSearchPage()) return handleSearch();

    // Any other Business Express page: go back to the search page.
    broadcast('Returning to the search page.');
    location.assign(SEARCH_PAGE_URL);
  }

  async function handleSearch() {
    if (state.phase === 'searching' && state.pendingId) {
      const result = searchResultFor(state.pendingId);

      if (result.kind === 'miss') {
        state.checked += 1;
        state.misses += 1;
        state.missStreak += 1;
        broadcast(`${state.pendingId}: not found (${state.missStreak}/${MAX_CONSECUTIVE_MISSES} in a row).`);
        if (state.missStreak >= MAX_CONSECUTIVE_MISSES) {
          stopRun(`Stopped after ${MAX_CONSECUTIVE_MISSES} consecutive misses.`);
          return;
        }
        advance();
        await persist();
        if (!(await paceAfterBusiness())) return;
        return searchNext();
      }

      if (result.kind === 'hit') {
        clearTimeout(navWatchdog); // the search loaded; nothing to time out
        state.phase = 'detail';
        await chrome.storage.local.remove(RESULT_KEY); // no stale result
        await persist(); // must be stored before the detail tab reads it
        broadcast(`${state.pendingId}: found ${result.name} — opening details.`);
        waitForDetail(state.pendingId);
        await sleep(STEP_DELAY_MS);
        if (!state.running) return;
        await openBusiness(result.link);
        return;
      }
      // 'none': this page is not the result of our search (e.g. the submit
      // was interrupted) — search the same id again.
    }
    await sleep(STEP_DELAY_MS);
    return searchNext();
  }

  /** Type the current id into the Department ID field and click Search. */
  async function searchNext() {
    if (!state.running) return;
    const id = formatId(state.prefix, state.currentNumber);

    // Choose "Department ID" so the site shows that field.
    const radio = document.getElementById('SearchTypeDeptID');
    if (radio && !radio.checked) {
      broadcast('Choosing "Department ID".');
      radio.click();
      if (!radio.checked) {
        // Make sure the choice registers, and fire the change event the
        // site's own script listens for to show the Department ID field.
        radio.checked = true;
        radio.dispatchEvent(new Event('change', { bubbles: true }));
      }
      await sleep(STEP_DELAY_MS);
      if (!state.running) return;
    }
    const input = document.getElementById('DepartmentId');
    // The Search button beside the Department ID field (the redesigned page
    // has one per search type); the old page had it in #deptIDInputBlk.
    const button =
      (input && input.closest('.usa-form-group')?.querySelector('button[type="submit"]')) ||
      document.querySelector('#deptIDInputBlk button');
    if (!input || !button) {
      broadcast('Search form not ready yet — retrying.');
      await sleep(2000);
      return handlePage();
    }

    input.focus();
    input.value = id;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));

    state.currentId = id;
    state.pendingId = id;
    state.phase = 'searching';
    await persist(); // must be stored before the page navigates away
    broadcast(`Searching ${id}…`);
    await sleep(STEP_DELAY_MS);
    if (!state.running) return;

    armNavWatchdog('the search');
    button.click(); // the site's own Search button submits the form
  }

  // ---------- detail result: main tab side ----------

  /** Wait for the detail tab to report on `id`, then carry on searching. */
  function waitForDetail(id) {
    stopWaitingForDetail();
    const listener = (changes, area) => {
      if (area !== 'local' || !changes[RESULT_KEY]) return;
      const r = changes[RESULT_KEY].newValue;
      if (!r || r.id !== id) return;
      stopWaitingForDetail();
      applyDetailResult(r);
    };
    const timer = setTimeout(async () => {
      stopWaitingForDetail();
      if (!state.running) return;
      state.errors += 1;
      broadcast(
        `${id}: the details tab did not report back. If Chrome blocked a pop-up, allow pop-ups for egov.maryland.gov; if a Cloudflare check is showing, complete it. Trying ${id} again.`
      );
      state.phase = 'search';
      state.pendingId = '';
      await persist();
      handlePage();
    }, DETAIL_WAIT_MS);
    chrome.storage.onChanged.addListener(listener);
    detailWaiter = { id, listener, timer };
  }

  function stopWaitingForDetail() {
    if (!detailWaiter) return;
    chrome.storage.onChanged.removeListener(detailWaiter.listener);
    clearTimeout(detailWaiter.timer);
    detailWaiter = null;
  }

  /** Update progress from a detail result. Returns true if the run moved on. */
  async function recordDetailResult(r) {
    if (r.status === 'saved' || r.status === 'duplicate') {
      state.checked += 1;
      state.found += 1;
      state.missStreak = 0;
      if (r.status === 'duplicate') {
        state.duplicates += 1;
        broadcast(`${r.id}: ${r.name} (already stored).`);
      } else {
        state.saved += 1;
        broadcast(`${r.id}: ${r.name} — saved.`);
      }
      advance();
    } else {
      state.errors += 1;
      broadcast(`${r.id}: ${r.error || 'could not read or save the details'} — trying it again.`);
      state.phase = 'search';
      state.pendingId = '';
    }
    await persist();
  }

  async function applyDetailResult(r) {
    if (!state.running) return;
    await recordDetailResult(r);
    if (!(await paceAfterBusiness())) return;
    // The main tab is still on the search page: search straight from here.
    if (isSearchPage()) return searchNext();
    location.assign(SEARCH_PAGE_URL);
  }

  // ---------- detail page: the tab the site opened ----------

  /**
   * Runs on a detail page. Reads and saves the record for the run's pending
   * id, reports back, and closes this tab. Shows no progress of its own.
   * A detail page the run did not ask for (someone browsing) is left alone.
   */
  async function runDetailWorker() {
    const id = state.pendingId;
    if (!state.running || state.phase !== 'detail' || !id) return;
    const shown = norm((fieldByLabel(document, LABELS.deptId).match(/[A-Za-z]\d{8}/) || [''])[0]);
    if (shown && shown !== norm(id)) return;
    await sleep(STEP_DELAY_MS); // let the page settle before reading it
    if (!state.running) return;

    const result = { id, ts: Date.now() };
    const record = parseDetail(document.documentElement.outerHTML, id);
    if (!record) {
      result.status = 'error';
      result.error = 'could not read the details page';
    } else {
      result.name = record.name;
      const resp = await chrome.runtime
        .sendMessage({ type: 'SAVE_BUSINESS', payload: record })
        .catch((err) => ({ ok: false, error: err.message }));
      if (resp && resp.ok) {
        result.status = resp.duplicate ? 'duplicate' : 'saved';
      } else {
        result.status = 'error';
        result.error = `save failed (${(resp && resp.error) || 'no response'})`;
      }
    }

    const tabId = await whoAmI();
    if (tabId != null && tabId === state.mainTabId) {
      // The site opened the details in this same tab (no new tab): carry on
      // from here instead of closing the main tab.
      await recordDetailResult(result);
      if (!(await paceAfterBusiness())) return;
      await backToSearch(); // the page's "New Search" link
      return;
    }

    await chrome.storage.local.set({ [RESULT_KEY]: result });
    chrome.runtime.sendMessage({ type: 'CLOSE_TAB' }).catch(() => {});
  }

  // ---------- parsing ----------

  /** Collapse the site's padded cells and <br> runs into clean text. */
  function cleanText(node) {
    if (!node) return '';
    const html = node.innerHTML.replace(/<br\s*\/?>/gi, '\n');
    const tmp = document.createElement('div');
    tmp.innerHTML = html;
    return tmp.textContent
      .split('\n')
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
  }

  /**
   * Finds a General Information value by its bold label. The markup pairs a
   * <span class="fp_formItemLabel"><strong>Label:</strong></span> with a
   * sibling .fp_formItemData, so match on the label text and take the sibling.
   */
  /** "Date of Formation/ Registration:" -> "date of formation/registration" */
  const labelKey = (t) =>
    String(t || '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/:$/, '')
      .replace(/\s*\/\s*/g, '/')
      .toLowerCase();

  /**
   * The element holding a label, matched by its text alone so the lookup does
   * not depend on the page's layout. Works on the old Business Express markup
   * (<span class="fp_formItemLabel"><strong>Label:</strong></span>) and on
   * label/value layouts such as <dt>/<dd>, <th>/<td> or label-then-value
   * blocks. Screen-reader-only labels are ignored.
   */
  function findLabelEl(doc, labels) {
    const wanted = labels.map(labelKey);
    const candidates = doc.querySelectorAll('dt, th, strong, b, label, span, div, p, h3, h4');
    for (const el of candidates) {
      if (el.closest('.visually-hidden, .usa-sr-only, .sr-only, .hidden, .modal, a, button')) continue;
      if (el.children.length > 2) continue; // a container, not a label
      const key = labelKey(el.textContent);
      if (key && wanted.includes(key)) return el;
    }
    return null;
  }

  /** The value element that belongs to a label element. */
  function valueElFor(labelEl) {
    if (!labelEl) return null;
    if (labelEl.tagName === 'DT') {
      let n = labelEl.nextElementSibling;
      while (n && n.tagName !== 'DD') n = n.nextElementSibling;
      return n;
    }
    if (labelEl.tagName === 'TH') return labelEl.nextElementSibling;
    // Take the next real element after the label, skipping info-icon links,
    // buttons and hidden helper text (the old page puts
    // <a><span class="hidden">Principal Office Address</span><i></i></a> right
    // after the label). If the label's wrapper has nothing else, step up to the
    // wrapper and look after it (old: <span class="fp_formItemLabel">…</span>
    // then <span class="fp_formItemData">).
    const skippable = (n) =>
      /^(A|BUTTON|I|SVG|BR)$/.test(n.tagName) ||
      (n.matches && n.matches('.hidden, .visually-hidden, .usa-sr-only, .sr-only'));
    let el = labelEl;
    for (let i = 0; i < 4 && el; i += 1) {
      let next = el.nextElementSibling;
      while (next && skippable(next)) next = next.nextElementSibling;
      if (next) return next;
      el = el.parentElement;
    }
    return null;
  }

  /** Value for the first of `labels` found on the page ('' if none). */
  function fieldByLabel(doc, labels) {
    const list = Array.isArray(labels) ? labels : [labels];
    return cleanText(valueElFor(findLabelEl(doc, list)));
  }

  // Label names on the details page; alternatives cover the redesigned site.
  const LABELS = {
    deptId: ['Department ID Number', 'Department ID'],
    name: ['Business Name', 'Entity Name'],
    office: ['Principal Office', 'Principal Office Address'],
    agent: ['Resident Agent', 'Resident Agent Address'],
    status: ['Status'],
    goodStanding: ['Good Standing'],
    type: ['Business Type', 'Entity Type'],
    code: ['Business Code'],
    formed: ['Date of Formation/Registration', 'Date of Formation', 'Formation Date', 'Registration Date'],
    stateFormed: ['State of Formation'],
    stock: ['Stock Status'],
    close: ['Close Status'],
  };

  /** "MIDDLE RIVER MD 21220" -> { city, state, zip } */
  function splitCityStateZip(line) {
    const m = /^(.*?)[\s,]+([A-Z]{2})\s+(\d{5}(?:-\d{4})?)$/.exec(String(line || '').trim());
    if (!m) return { city: '', state: '', zip: '' };
    return { city: m[1].replace(/,$/, '').trim(), state: m[2], zip: m[3] };
  }

  function parseDetail(html, id) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const deptId = (fieldByLabel(doc, LABELS.deptId).match(/[A-Za-z]\d{8}/) || [id])[0].toUpperCase();
    const name = fieldByLabel(doc, LABELS.name);
    if (!name) return null;

    // Principal Office: street lines then "CITY ST ZIP" on the last line.
    const officeLines = fieldByLabel(doc, LABELS.office).split('\n');
    const last = officeLines.length ? officeLines[officeLines.length - 1] : '';
    const { city, state: st, zip } = splitCityStateZip(last);
    const street = officeLines.slice(0, Math.max(0, officeLines.length - 1)).join(', ');

    // Resident Agent: first line is the agent, the rest is their address.
    const agentLines = fieldByLabel(doc, LABELS.agent).split('\n');
    const registeredAgent = agentLines.length ? agentLines[0] : '';

    const goodStanding = fieldByLabel(doc, LABELS.goodStanding);

    return {
      category: 'md',
      fileNumber: deptId,
      searchedNumber: id,
      name,
      formerName: '',
      nameType: '',
      initialFilingDate: fieldByLabel(doc, LABELS.formed),
      status: fieldByLabel(doc, LABELS.status),
      entityType: fieldByLabel(doc, LABELS.type),
      formedIn: fieldByLabel(doc, LABELS.stateFormed),
      address: officeLines.join(', '),
      street,
      city,
      state: st,
      zip,
      registeredAgent,
      // Maryland-only fields the shared columns don't cover.
      raw: {
        departmentId: deptId,
        goodStanding,
        businessCode: fieldByLabel(doc, LABELS.code),
        stockStatus: fieldByLabel(doc, LABELS.stock),
        closeStatus: fieldByLabel(doc, LABELS.close),
        principalOffice: officeLines.join(' | '),
        residentAgentFull: agentLines.join(' | '),
      },
    };
  }


  // ---------- resume on every page load ----------
  chrome.storage.local.get(STORAGE_KEY).then(async (stored) => {
    const prev = stored && stored[STORAGE_KEY];
    if (!prev) return;
    state = { ...defaultState(), ...prev };
    if (!state.running) return;

    // The details tab the site opened: save, report back, close.
    if (isDetailPage()) return runDetailWorker();

    // Anything else is driven only from the tab the run was started in, so a
    // second Business Express tab never takes over the run.
    const tabId = await whoAmI();
    if (state.mainTabId != null && tabId !== state.mainTabId) return;
    handlePage();
  });
})();
