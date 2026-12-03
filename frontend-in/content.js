/**
 * IN collector — inbiz.in.gov  (page-driven)
 *
 * For each Business ID the run opens the site's own details page,
 *   https://inbiz.in.gov/business-search/details/<id>
 * waits for the site's app to render the record, reads it, saves it, and moves
 * on to the next ID. Exactly what a person would see in the browser.
 *
 * The site's app fetches the record itself (with its own reCAPTCHA handling).
 * This extension never calls the site's API and never touches reCAPTCHA: it
 * only navigates the tab and reads what the page shows. If the site shows a
 * check that needs a person, the run waits and then retries the same ID.
 *
 * Business IDs are 15 digits (202610232050072): a date part and a sequence
 * number. The site looks a business up by the sequence number, so the page may
 * show a Business ID whose date part differs from the one opened; that record
 * is saved under the real ID it shows. The run adds 1 per step and
 * stops after MAX_CONSECUTIVE_MISSES misses in a row, like the other
 * collectors. Only the tab the run was started in is driven, so other
 * inbiz.in.gov tabs can be used normally.
 *
 * Pacing: 15 s between details pages. "Business not found" counts toward the
 * miss limit. Any error (verification failed, 403, load error, nothing shown)
 * waits 15 s and retries the SAME ID; an ID is never skipped. The run only
 * ever visits details pages.
 */

(() => {
  if (window.__inCollectorLoaded) return;
  window.__inCollectorLoaded = true;

  const DETAILS_URL = 'https://inbiz.in.gov/business-search/details/';
  const MAX_CONSECUTIVE_MISSES = 30;
  const DELAY_BETWEEN_IDS_MS = 15000; // wait after each result before the next details page (and before a retry)
  const RENDER_TIMEOUT_MS = 45000; // how long the page may take to show a record
  const POLL_MS = 500;
  const STORAGE_KEY = 'inCollectorState';
  const ID_LENGTH = 15;

  // Same field names as the other collectors so the shared popup renders it.
  const defaultState = () => ({
    running: false,
    baseNumber: null,
    currentNumber: null,
    currentId: '',
    attempt: 0, // retries used on the current id
    phase: 'detail', // 'home' while visiting the main page between businesses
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
  let busy = false; // one evaluation of the current page at a time

  const pad = (n) => String(n).padStart(ID_LENGTH, '0');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();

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
    openCurrent();
  }

  function stopRun(reason) {
    if (!state.running) return;
    state.running = false;
    state.finishedReason = reason || 'Stopped.';
    broadcast(state.finishedReason);
  }

  async function openCurrent() {
    state.phase = 'detail';
    await persist(); // must be stored before the tab navigates away
    location.assign(DETAILS_URL + state.currentId);
  }

  /** Done with this business: wait, then open the next details page. */
  async function nextId() {
    state.currentNumber += 1;
    state.currentId = pad(state.currentNumber);
    state.attempt = 0;
    state.phase = 'detail';
    await persist();
    broadcast(`Next: ${state.currentId} in ${DELAY_BETWEEN_IDS_MS / 1000} s.`);
    await sleep(DELAY_BETWEEN_IDS_MS);
    if (!state.running) return;
    openCurrent();
  }


  /** Error on this ID: wait, then open the same details page again. */
  async function retryCurrent(reason) {
    state.attempt += 1;
    state.errors += 1;
    broadcast(`${state.currentId}: ${reason} — retrying in ${DELAY_BETWEEN_IDS_MS / 1000} s (attempt ${state.attempt + 1}).`);
    await persist();
    await sleep(DELAY_BETWEEN_IDS_MS);
    if (state.running) openCurrent();
  }

  /**
   * A definite "no business for this ID": counts toward the miss limit, which
   * is how a run notices it has passed the newest filing.
   */
  async function countMiss(reason) {
    state.checked += 1;
    state.misses += 1;
    state.missStreak += 1;
    broadcast(`${state.currentId}: ${reason} (${state.missStreak}/${MAX_CONSECUTIVE_MISSES} in a row).`);
    if (state.missStreak >= MAX_CONSECUTIVE_MISSES) {
      stopRun(`Stopped after ${MAX_CONSECUTIVE_MISSES} consecutive misses.`);
      return;
    }
    await nextId();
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

  /**
   * 'hit' with a record, 'blocked' (CloudFront 403), 'verification'
   * ("Verification failed"), 'notfound'
   * ("Business not found: <id>"), 'error' (the site's generic load error), or
   * 'wait'.
   *
   * The site finds a business by the trailing sequence number, not the full
   * ID: opening details/202610232050073 shows the business whose real ID is
   * 202610252050073 (same "2050073", different date part). So whatever record
   * this page renders IS the result for the URL just opened; it is saved under
   * the real Business ID the page shows. (Each ID is a fresh page load, so the
   * rendered record always belongs to this URL.)
   */
  function evaluatePage(id) {
    const body = document.body ? document.body.innerText || document.body.textContent || '' : '';
    if (isBlockedPage()) return { kind: 'blocked' };
    if (/Verification failed/i.test(body)) return { kind: 'verification' };
    // A definite "does not exist": the site's error alert reads
    // "Business not found: <id>". Counts as a miss; next number.
    const notFound = [...document.querySelectorAll('.mds-alert_content_message, .mds-alert')]
      .map((el) => el.textContent)
      .concat(body)
      .some((t) => /Business not found/i.test(t || ''));
    if (notFound) return { kind: 'notfound' };
    if (/error loading business details/i.test(body)) return { kind: 'error' };
    const sections = readSections(document);
    const info = sectionMatching(sections, /business information/i);
    const shownId = String(info['Business ID'] || '').replace(/\D/g, '');
    if (info['Business Name'] && shownId) {
      const record = parseDetails(document, id);
      if (record) return { kind: 'hit', record, shownId };
    }
    return { kind: 'wait' };
  }

  // ---------- one details page ----------

  async function handleDetailsPage() {
    if (busy) return;
    busy = true;
    try {
      const id = state.currentId;
      const deadline = Date.now() + RENDER_TIMEOUT_MS;
      broadcast(`Opening ${id}…`);
      let result = { kind: 'wait' };
      while (state.running && Date.now() < deadline) {
        result = evaluatePage(id);
        if (result.kind !== 'wait') break;
        await sleep(POLL_MS);
      }
      if (!state.running) return;

      if (result.kind === 'hit') {
        if (result.shownId !== id) {
          broadcast(`${id}: the site shows Business ID ${result.shownId} for this number.`);
        }
        return await saveHit(result.record);
      }

      if (result.kind === 'notfound') return await countMiss('business not found');

      // Every other outcome is an error: wait, then retry the SAME ID. An ID is
      // never skipped because of an error.
      const reasons = {
        blocked: '403 request blocked',
        verification: 'verification failed',
        error: 'the site could not load this business',
        wait: 'the page did not show a record',
      };
      return await retryCurrent(reasons[result.kind] || 'error');
    } finally {
      busy = false;
    }
  }

  async function saveHit(record) {
    const resp = await chrome.runtime
      .sendMessage({ type: 'SAVE_BUSINESS', payload: record })
      .catch((err) => ({ ok: false, error: err.message }));
    if (!resp || !resp.ok) {
      state.errors += 1;
      broadcast(`${state.currentId}: save failed (${(resp && resp.error) || 'no response'}) — retrying.`);
      await sleep(3000);
      return saveHit(record);
    }
    state.checked += 1;
    state.found += 1;
    state.missStreak = 0;
    if (resp.duplicate) {
      state.duplicates += 1;
      broadcast(`${state.currentId}: ${record.name} (already stored).`);
    } else {
      state.saved += 1;
      broadcast(`${state.currentId}: ${record.name} — saved.`);
    }
    await nextId();
  }

  // ---------- resume on every page load ----------

  chrome.storage.local.get(STORAGE_KEY).then(async (stored) => {
    const prev = stored && stored[STORAGE_KEY];
    if (!prev) return;
    state = { ...defaultState(), ...prev };
    if (!state.running) return;
    const tabId = await whoAmI();
    if (state.mainTabId != null && tabId !== state.mainTabId) return; // not the run's tab
    if (urlId() === state.currentId || isBlockedPage()) return handleDetailsPage();
    openCurrent(); // anywhere else on the site: go to the current id's details page
  });
})();
