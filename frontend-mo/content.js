/**
 * Content script for https://bsd.sos.mo.gov/BusinessEntity/BusinessEntityDetail.aspx
 *
 * Missouri SOS business-entity lookup, DETAIL-BY-ID. The content script runs on
 * bsd.sos.mo.gov and GETs the entity's detail page directly (same-origin, no
 * CORS):
 *   GET https://bsd.sos.mo.gov/BusinessEntity/BusinessEntityDetail.aspx?page=beSearch&ID=<id>
 * The returned HTML is parsed (the General panel: Name, Charter No., Type,
 * Status, Date Formed, Registered Agent, Principal Office Address, …) into the
 * same record shape every other state collector produces, and saved under
 * category "mo".
 *
 * Automation loop:
 *   1. Receives a starting internal entity ID from the popup (e.g. 5144962 —
 *      the ?ID= value, NOT the charter number).
 *   2. GETs the detail page for that id and parses it. A hit = the page carries
 *      an entity name / charter number.
 *   3. On a hit the record is saved (category "mo"); the full parsed panel text
 *      is also kept in `raw`.
 *   4. The id is incremented by 1 and the loop repeats. There is NO miss limit
 *      — the run continues until you press Stop. A transient fetch error backs
 *      off and retries the SAME id.
 *
 * State is persisted in chrome.storage.local so a manual reload is survivable.
 */

(() => {
  if (window.__moCollectorLoaded) return; // guard against double-injection
  window.__moCollectorLoaded = true;

  const STORAGE_KEY = 'moCollectorState';
  const DETAIL_BASE = 'https://bsd.sos.mo.gov/BusinessEntity/BusinessEntityDetail.aspx';
  const FETCH_TIMEOUT_MS = 20000; // abort a single request after this → treated as an error
  const DELAY_MS = 1000; // normal pause between detail fetches
  const LONG_DELAY_MS = 15000; // longer breather to dodge rate-limiting…
  const LONG_DELAY_EVERY = 25; // …taken once every this many fetches
  const ERROR_PAUSE_MS = 20000; // back off this long after a fetch error, then retry the SAME id
  const CHALLENGE_PAUSE_MS = 20000; // wait this long while a Cloudflare verification is up, then retry the SAME id

  const defaultState = () => ({
    running: false,
    baseNumber: null,
    currentNumber: null, // internal entity ID as an integer
    missStreak: 0,
    found: 0,
    saved: 0,
    duplicates: 0,
    errors: 0,
    lastMessage: 'Idle',
    finishedReason: null,
    processed: 0, // completed fetches this run (drives the every-N long pause)
  });

  let state = defaultState();
  let loopToken = 0; // incremented on stop so an in-flight loop exits

  const clean = (v) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim());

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

  function broadcast(logLine) {
    chrome.storage.local.set({ [STORAGE_KEY]: state });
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
      state.lastMessage = 'Invalid start id';
      broadcast('Invalid entity ID (expected digits, e.g. 5144962)');
      return;
    }
    state = defaultState();
    state.running = true;
    state.baseNumber = baseNumber;
    state.currentNumber = baseNumber;
    state.lastMessage = `Starting at id ${baseNumber}`;
    broadcast(`Run started at id ${baseNumber}`);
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
    // No miss limit: the run continues until stopped from the popup.
    while (state.running && token === loopToken) {
      const id = String(state.currentNumber);
      state.lastMessage = `Fetching id ${id} (miss streak ${state.missStreak})`;
      broadcast(`Fetching id ${id}…`);

      let outcome = null;
      try {
        outcome = await fetchAndParse(id);
      } catch (err) {
        state.errors++;
        broadcast(`Error on ${id}: ${err.message}`);
      }

      if (token !== loopToken) return; // stopped while waiting

      if (outcome === 'challenge') {
        // Cloudflare verification is showing. Do NOT fetch/advance while it runs
        // — wait it out (the user completes it in the browser tab, which sets the
        // clearance cookie) and retry the SAME id. Never counts as a miss.
        broadcast(
          `Cloudflare verification detected [${state.lastChallengeMarker || 'marker?'}] — pausing. ` +
            `Complete it in the browser tab; retrying id ${id} in ${Math.round(CHALLENGE_PAUSE_MS / 1000)}s…`
        );
        await sleep(CHALLENGE_PAUSE_MS);
        continue; // re-fetch the same id
      }

      if (outcome === 'error') {
        // Network/HTTP/timeout failure — back off and retry the SAME id.
        state.errors++;
        broadcast(`Fetch error on id ${id} — retrying in ${Math.round(ERROR_PAUSE_MS / 1000)}s`);
        await sleep(ERROR_PAUSE_MS);
        continue;
      }

      if (outcome) {
        state.missStreak = 0;
        state.found++;
        await saveRow(outcome, id);
      } else {
        state.missStreak++;
        broadcast(`No data for id ${id} (streak ${state.missStreak})`);
      }

      state.currentNumber++;
      state.processed++;
      broadcast(null);
      await sleep(interSearchDelay());
    }
  }

  function interSearchDelay() {
    if (state.processed > 0 && state.processed % LONG_DELAY_EVERY === 0) {
      return LONG_DELAY_MS;
    }
    return DELAY_MS;
  }

  async function saveRow(row, id) {
    const payload = { ...row, category: 'mo', searchedNumber: id };
    try {
      const resp = await chrome.runtime.sendMessage({
        type: 'SAVE_BUSINESS',
        payload,
      });
      if (resp && resp.ok) {
        if (resp.duplicate) {
          state.duplicates++;
          broadcast(`Hit ${id}: "${row.name}" — already in backend, skipped`);
        } else {
          state.saved++;
          broadcast(`Hit ${id}: "${row.name}" — saved`);
        }
      } else {
        state.errors++;
        broadcast(`Hit ${id}: "${row.name}" — backend error: ${resp && resp.error}`);
      }
    } catch (err) {
      state.errors++;
      broadcast(`Hit ${id}: backend unreachable (${err.message})`);
    }
  }

  // ---------- detail fetch + parse ----------

  async function fetchAndParse(id) {
    const html = await fetchDetailHtml(id);
    if (html === 'error') return 'error'; // transient → retry same id
    if (html === 'challenge') return 'challenge'; // Cloudflare verification → wait, retry same id
    if (html === 'miss') return null; // 404 → no entity at this id → skip
    return parseDetail(html, id);
  }

  /** A real MO entity-detail page carries these unmistakable markers. If any is
   *  present the body is genuine content and must NEVER be read as a challenge
   *  or a miss — this is the guard against false "Cloudflare detected" pauses on
   *  valid pages. */
  function looksLikeDetailPage(text) {
    return /ppBEDetail|beDetailTopPanel|swFieldLabel|Charter No\.|(?:Limited Liability Company|Corporation|Fictitious Name|Limited Partnership|Nonprofit)\s+Details\s+as\b|Business Entity Detail/i.test(
      String(text || '')
    );
  }

  /** Returns the Cloudflare / Turnstile challenge marker found in a body, or
   *  null. Returning the actual matched marker (not just a boolean) lets the
   *  loop report WHY it paused, so a false positive is visible. */
  function cloudflareMarker(text) {
    const m = String(text || '').match(
      /just a moment|checking your browser|checking if the site connection is secure|needs to review the security of your connection|enable javascript and cookies to continue|attention required!? \| cloudflare|cf-browser-verification|challenge-platform|__cf_chl|cf_chl_opt|challenges\.cloudflare\.com|cf-turnstile/i
    );
    return m ? m[0] : null;
  }

  /** One detail GET. Returns:
   *   - the HTML text on success,
   *   - 'miss'  when there's no entity at this id → skip, no retry. This covers
   *     a 404 AND the site's HTTP-200 "The specified URL cannot be found." page,
   *     which it serves for missing/invalid ids.
   *   - 'error' on any other failure (network, timeout, other non-2xx). */
  async function fetchDetailHtml(id) {
    const url = `${DETAIL_BASE}?page=beSearch&ID=${encodeURIComponent(id)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let resp;
    try {
      resp = await fetch(url, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'text/html, */*' },
        signal: controller.signal,
      });
    } catch {
      return 'error';
    } finally {
      clearTimeout(timer);
    }
    if (resp.status === 404) return 'miss'; // no entity at this id → skip

    let text;
    try {
      text = await resp.text();
    } catch {
      return 'error';
    }
    // POSITIVE guard FIRST: a genuine entity-detail page is real content, full
    // stop — never a challenge, never a miss — even if a CDN put an odd status
    // on it. This is what stops false "Cloudflare detected" pauses on the valid
    // pages that were being skipped.
    if (looksLikeDetailPage(text)) return text;

    // "The specified URL cannot be found." → the id has no entity, even though
    // the server answers 200. Treat as a miss (skip), not a hit or an error.
    if (/specified URL cannot be found/i.test(text)) return 'miss';

    // Only now, on a body that is neither a real detail page nor a known miss,
    // do we consider a Cloudflare bot-verification page (often served with
    // 403/503). Record the marker so the pause message can show it.
    const marker = cloudflareMarker(text);
    if (marker) {
      state.lastChallengeMarker = `${marker} · HTTP ${resp.status}`;
      return 'challenge';
    }
    if (resp.status === 403 || resp.status === 503) return 'error'; // transient block → retry same id
    if (!resp.ok) return 'error';
    return text;
  }


  /**
   * Reads a field-value element's full text: <br> and block elements
   * (div/p/li/tr) become line breaks, so a multi-line address/agent value keeps
   * its structure for the address parser.
   */
  function valueText(el) {
    let out = '';
    const walk = (node) => {
      node.childNodes.forEach((n) => {
        if (n.nodeType === 3) {
          out += n.textContent;
        } else if (n.nodeName === 'BR') {
          out += '\n';
        } else {
          const block = /^(DIV|P|LI|TR)$/.test(n.nodeName);
          if (block) out += '\n';
          walk(n);
          if (block) out += '\n';
        }
      });
    };
    walk(el);
    return out.replace(/[^\S\n]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n+/g, '\n').trim();
  }

  /**
   * Parses the detail HTML into the standard record shape, or null on a miss.
   *
   * STRUCTURE-AWARE: MO renders each field as a label span (class "swFieldLabel")
   * in one grid cell, with its value (class "swLabelDetailsBlack") in the NEXT
   * cell. We read only those, so the RadTabStrip tab headers (class "rtsTxt":
   * "Business Address", "Owners", …) can NEVER be mistaken for fields — that tab
   * text is exactly what used to leak into the address column.
   */
  function parseDetail(html, id) {
    if (!html) return null;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    // The summary lives in the General panel (pGeneral). Scope there (fall back
    // to the whole detail panel); either way we only ever read swFieldLabel cells.
    const scope =
      doc.querySelector('[id$="pGeneral"]') ||
      doc.querySelector('[id$="ppBEDetail"]') ||
      doc.getElementById('page-content') ||
      doc.body;
    if (!scope) return null;

    const norm = (s) => clean(s).replace(/[:.]+$/, '').toLowerCase();
    const fields = {};
    scope.querySelectorAll('span.swFieldLabel').forEach((labelEl) => {
      const label = norm(labelEl.textContent);
      if (!label || label in fields) return; // first occurrence wins
      // Label sits in a "col-* text-right" cell; the value is the next sibling
      // cell, which holds a .swLabelDetailsBlack element (or is one itself).
      const labelCell = labelEl.closest('div');
      const valueCell = labelCell && labelCell.nextElementSibling;
      if (!valueCell) return;
      const valueEl = valueCell.querySelector('.swLabelDetailsBlack') || valueCell;
      fields[label] = valueText(valueEl);
    });
    const get = (k) => fields[k] || '';

    const name = get('name(s)') || get('name'); // "Name(s)" or "Name" by entity type
    const charter = get('charter no').replace(/\s+/g, '').toUpperCase();
    if (!name && !charter) return null; // no entity at this id → miss

    // Address: the label varies by entity type — "Principal Office Address" (LLC),
    // "Business Address" (Fictitious Name), … — and the value is a
    // "street<br>City, ST ZIP" block. Take the first one present.
    let addr = null;
    for (const k of ['principal office address', 'business address', 'office address', 'mailing address']) {
      if (fields[k]) {
        addr = parseMoAddress([fields[k]]);
        if (addr) break;
      }
    }

    // Registered-agent value is "Agent Name<br>street<br>City, ST ZIP" — the name
    // is the first line (the agent's own address never touches the entity address).
    const registeredAgent = (get('registered agent').split('\n')[0] || '').trim();

    return {
      fileNumber: charter || `ID${id}`,
      name: name || '(name not parsed)',
      formerName: '',
      nameType: '',
      initialFilingDate: get('date formed'),
      status: get('status'),
      entityType: get('type'),
      formedIn: get('home state') || 'MISSOURI',
      address: addr ? addr.full : '',
      street: addr ? addr.street : '',
      city: addr ? addr.city : '',
      state: addr ? addr.state : '',
      zip: addr ? addr.zip : '',
      registeredAgent,
    };
  }

  /**
   * Parses MO address line(s) into { street, city, state, zip, full }. Robust to
   * the several shapes the site renders: separate field tokens
   * (["4954 Logan Ave","Kansas City","MO","64136","1164"]), formatted lines
   * (["4954 Logan Ave","Kansas City,, MO 64136-1164"]), a single
   * "street, City, ST ZIP" string, a split +4 extension, double commas, and a
   * trailing country / "(Principal Office)" qualifier. Returns null if empty.
   */
  function parseMoAddress(lines) {
    if (!lines || !lines.length) return null;
    // Flatten to tokens: split each line on commas too, drop "(…)" qualifiers.
    let tokens = [];
    lines.forEach((l) =>
      String(l)
        .split(/[\n,]/) // <br>-newlines AND commas both separate address parts
        .forEach((p) => {
          const t = clean(p).replace(/\s*\([^)]*\)\s*$/, '').trim();
          if (t) tokens.push(t);
        })
    );
    // Drop country tokens.
    tokens = tokens.filter(
      (t) => !/^(usa|u\.s\.a\.?|united states(?: of america)?|us)$/i.test(t)
    );
    if (!tokens.length) return null;

    let zip = '';
    let state = '';
    // Scan from the end for the ZIP (and grab the 2-letter state if it's glued
    // onto the zip in one token, e.g. "MO 64136-1164").
    for (let i = tokens.length - 1; i >= 0; i--) {
      let m = tokens[i].match(/^([A-Za-z]{2})\s+(\d{5})(?:-?(\d{4}))?$/);
      if (m) {
        state = m[1].toUpperCase();
        zip = m[3] ? `${m[2]}-${m[3]}` : m[2];
        tokens.splice(i, 1);
        break;
      }
      m = tokens[i].match(/^(\d{5})(?:-(\d{4}))?$/);
      if (m) {
        if (!m[2] && /^\d{4}$/.test(tokens[i + 1] || '')) {
          zip = `${m[1]}-${tokens[i + 1]}`; // 5-digit zip + separate +4 token
          tokens.splice(i, 2);
        } else {
          zip = m[2] ? `${m[1]}-${m[2]}` : m[1];
          tokens.splice(i, 1);
        }
        break;
      }
    }
    // State: the last lone 2-letter token, if not already found with the zip.
    if (!state) {
      for (let i = tokens.length - 1; i >= 0; i--) {
        if (/^[A-Za-z]{2}$/.test(tokens[i])) {
          state = tokens[i].toUpperCase();
          tokens.splice(i, 1);
          break;
        }
      }
    }
    // City = last remaining token; everything before it is the street.
    const city = tokens.length ? tokens.pop() : '';
    const street = tokens.join(', ');
    if (!street && !city && !state && !zip) return null;
    // Format like a US address: "street, City, ST ZIP".
    const cityStateZip = [city, [state, zip].filter(Boolean).join(' ')]
      .filter(Boolean)
      .join(', ');
    const full = [street, cityStateZip].filter(Boolean).join(', ');
    return { street, city, state, zip, full };
  }

  // ---------- resume after a manual page reload ----------

  chrome.storage.local.get(STORAGE_KEY).then((stored) => {
    const prev = stored && stored[STORAGE_KEY];
    if (prev && prev.running) {
      state = { ...defaultState(), ...prev, running: true };
      state.lastMessage = `Resumed at id ${state.currentNumber} after page reload`;
      broadcast(state.lastMessage);
      setTimeout(() => runLoop(++loopToken), 1500);
    }
  });

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
})();
