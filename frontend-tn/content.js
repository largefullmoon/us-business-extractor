/**
 * Content script for https://tncab.tnsos.gov/business-entity-search
 *
 * Tennessee SOS business-entity lookup. API-ONLY: no page scraping. The content
 * script runs on tncab.tnsos.gov and calls the portal's own detail endpoint,
 * which is SAME-ORIGIN (no CORS):
 *   POST https://tncab.tnsos.gov/portal/RegistrationSearch/Details
 *   body: id=<registrationId>&widgetConfig=<token>&encoded=true
 * The response is an HTML fragment (the "Business Entity Details" panel) which
 * this script parses into the same record shape every other state collector
 * produces, and saves to the backend under category "tn".
 *
 * Automation loop:
 *   1. Receives a starting Registration Id from the popup (the numeric `id`
 *      the detail page uses, e.g. 3541916).
 *   2. POSTs the detail request for that id and parses the returned HTML.
 *      A hit is when the panel carries an entity name (<h2>); the entity's
 *      Control Number becomes the record's fileNumber.
 *   3. On a hit the record is saved (category "tn"); the parsed detail fields
 *      are also kept in `raw`.
 *   4. The id is incremented by 1 and the loop repeats. It stops after
 *      MAX_CONSECUTIVE_MISSES misses in a row (the project-wide rule) or when
 *      you press Stop. A transient API error backs off briefly and retries the
 *      SAME id (never skips, never counts as a miss).
 *
 * NOTE on widgetConfig: the detail endpoint requires a `widgetConfig` token.
 * It identifies the RegistrationSearch widget (NOT a specific record), so one
 * token identifies the search widget. It is generated per rendered page and
 * the server throws (NullReferenceException) when handed a stale one, so the
 * extension reads the LIVE token from the current page (findWidgetConfig) and
 * only falls back to the baked-in WIDGET_CONFIG_FALLBACK if none is found.
 * Because the server also NREs (HTTP 500) for an id that doesn't exist, such a
 * 500 is treated as a miss (advance), not a retryable error.
 *
 * State is persisted in chrome.storage.local so a manual reload is survivable.
 */

(() => {
  if (window.__tnCollectorLoaded) return; // guard against double-injection
  window.__tnCollectorLoaded = true;

  const STORAGE_KEY = 'tnCollectorState';
  const DETAIL_URL = 'https://tncab.tnsos.gov/portal/RegistrationSearch/Details';
  // Last-resort token if findWidgetConfig() can't read one from the page. It is
  // a real captured value but goes stale, so it's only a fallback. Any encoding
  // form is fine — normalizeToken() fully decodes it before the request builds.
  const WIDGET_CONFIG_FALLBACK =
    '3zHW8js24Lo19uaNCTPg2nxz%252b7%252bGjWJXbFxPXqv4JKfc0ZbtrXlLby7FUv%252fpCTNwc1imlzm6cnUp7IRUsXjcdmD2i4RkRiIPyBCswllngrjA1nUTBjwfzmGC4jo7YuAHbrNv2R9PPpNBAGlU7yORc9PL3Ze3YvHovF2UqkmSo03vU3MTev%252foy3v8sqmIPP%252bUhmCjlX1GaOGvXFXheynqjyI1z9Mhkm%252boFbK05Mb6TE5j4b%252fefjZm%252bjB0lARafmGfgCAwhwzI%252fr%252b3ylD%252bOYakjYUGzDqQ0cmnNU2p02WEOsgfk4TqGt71oKO8LA12F1Hv618xfRlrmNktqWFl0UuFRgNEqwooAdYM1mNcM6I7giIbJiT1lC2f0PE7P5l4al1OpRQC3YfByh9WNhSOQ2Pbox9yp6xHVcpA8Vwqdv5DetZj0xa%252fuaW70Ksg8iwHk1nCQa%252fuR67sLn0RN0IFzcRFHnVRe8ygqe8LwJXZHaDdv3ND5yIP%252fNsRph984s0M6bdDM9zrQUscQW%252brNmYOwJhue9HF4EIcHytcQHiqggzsFCv8AWy%252b2m%252f9pFRFDn6vI7HEuA0xXx3J84dwJWVLK%252b9v%252bteesxVgejivbnxVDSouTClJ8mDpALqx4AS6mQ4xicsOvMInzYvi3WR8Fw0wjX0ys%252fbuLpmECge9h6yLU118ZlglTushav4CJImlG5OlLsussuq83jLJX1gvMnnGqNOLyQ1aK%252b3%252flzKI93L7LuTiIhtOwUvPDlFJuWM6ef45TfKG50%252beV7wJVuAo0UoNGC6vaO4kkpr%252fsQSFTPfw6HKAwwAYUkR6bJH09T4rEnrzT27boW4CycaHhisEJYyCFqpWl%252fln9AIrtl6KY0bm32X200CSHUGgNLJT07rATIAZ3OYoP8M%252fNVHNvzVGCjIvbUCxI%252fi09SQBCPHxnf0nCXRk%252b13YgcvrHivtf3CDDZZeHKqYW8fVAscfgks69XHPS9JKhz%252bKZveDUdfn43ulB44VeLnpwHgWozlNghZOPJYa4BvFSQwkEQ%253d%253d';

  const FETCH_TIMEOUT_MS = 15000; // abort a single request after this → treated as an error
  // Pause before the single retry of an HTTP 500, so a momentary server
  // fault has a chance to clear before the id is skipped.
  const RETRY_500_DELAY_MS = 1500;
  const DELAY_MS = 1200; // normal pause between detail fetches
  const LONG_DELAY_MS = 15000; // longer breather to dodge rate-limiting…
  const LONG_DELAY_EVERY = 25; // …taken once every this many fetches
  const ERROR_PAUSE_MS = 20000; // back off this long after an API error, then retry the SAME id
  const MAX_CONSECUTIVE_MISSES = 30; // stop after this many empty ids in a row (project-wide rule)

  const defaultState = () => ({
    running: false,
    numLength: 0, // width of the entered id (ids have no leading zeros, so unused for padding)
    baseNumber: null,
    currentNumber: null, // Registration Id as an integer
    missStreak: 0,
    found: 0,
    saved: 0,
    duplicates: 0,
    errors: 0,
    lastMessage: 'Idle',
    finishedReason: null,
    processed: 0, // completed fetches this run (drives the every-N long pause)
    widgetConfig: '', // token pasted in the popup; '' → auto-detect from the page
    csrfToken: '', // X-Valence-Csrf-Token pasted in the popup; '' → auto-read from the page
  });

  let state = defaultState();
  let loopToken = 0; // incremented on stop so an in-flight loop exits
  let cachedWidgetConfig = null; // widgetConfig read from the page once per run
  let cachedCsrfToken = null; // X-Valence-Csrf-Token read from the page once per run

  const clean = (v) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim());

  // ---------- messaging with popup ----------

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message) return;
    switch (message.type) {
      case 'START':
        startRun(message.baseNumber, message.widgetConfig, message.csrfToken);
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

  function startRun(rawBase, widgetConfig, csrfToken) {
    if (state.running) return;
    const digits = String(rawBase ?? '').replace(/\D/g, '');
    const baseNumber = Number(digits);
    if (!digits || !Number.isSafeInteger(baseNumber) || baseNumber <= 0) {
      state.lastMessage = 'Invalid start id';
      broadcast('Invalid Registration Id (expected digits, e.g. 3541916)');
      return;
    }
    state = defaultState();
    state.running = true;
    state.numLength = digits.length;
    state.baseNumber = baseNumber;
    state.currentNumber = baseNumber;
    state.widgetConfig = (widgetConfig && String(widgetConfig).trim()) || '';
    state.csrfToken = (csrfToken && String(csrfToken).trim()) || '';
    cachedWidgetConfig = null; // re-resolve the token at the start of each run
    cachedCsrfToken = null;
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
    while (state.running && token === loopToken) {
      if (state.missStreak >= MAX_CONSECUTIVE_MISSES) {
        stopRun(
          `Done: ${MAX_CONSECUTIVE_MISSES} consecutive misses (last id ${state.currentNumber - 1}).`
        );
        return;
      }

      const query = String(state.currentNumber);
      state.lastMessage = `Fetching id ${query} (miss streak ${state.missStreak}/${MAX_CONSECUTIVE_MISSES})`;
      broadcast(`Fetching id ${query}…`);

      let outcome = null;
      try {
        outcome = await fetchAndParse(query);
      } catch (err) {
        state.errors++;
        broadcast(`Error on ${query}: ${err.message}`);
      }

      if (token !== loopToken) return; // stopped while waiting

      if (outcome === 'error') {
        // Network/HTTP/timeout failure — back off and retry the SAME id. Don't
        // advance and don't count it as a miss.
        state.errors++;
        broadcast(
          `API error on id ${query} — retrying in ${Math.round(ERROR_PAUSE_MS / 1000)}s`
        );
        await sleep(ERROR_PAUSE_MS);
        continue;
      }

      if (outcome) {
        state.missStreak = 0;
        state.found++;
        await saveRow(outcome, query);
      } else {
        state.missStreak++;
        broadcast(`No data for id ${query} (streak ${state.missStreak}/${MAX_CONSECUTIVE_MISSES})`);
      }

      state.currentNumber++;
      state.processed++;
      broadcast(null);
      await sleep(interSearchDelay());
    }
  }

  /**
   * Pause before the next fetch. Runs steadily (DELAY_MS) but takes a longer
   * breather (LONG_DELAY_MS) once every LONG_DELAY_EVERY fetches to avoid
   * tripping the portal's rate-limiting.
   */
  function interSearchDelay() {
    if (state.processed > 0 && state.processed % LONG_DELAY_EVERY === 0) {
      return LONG_DELAY_MS;
    }
    return DELAY_MS;
  }

  async function saveRow(row, query) {
    const payload = { ...row, category: 'tn', searchedNumber: query };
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

  // ---------- detail API ----------

  async function fetchAndParse(query) {
    let res = await fetchDetailHtml(query);

    // HTTP 500: retry once, then skip this id. A second 500 is treated as a
    // miss so the loop advances instead of stalling on one record.
    if (res === 'server500') {
      broadcast(`id ${query}: server error (500) — retrying once.`);
      await sleep(RETRY_500_DELAY_MS);
      res = await fetchDetailHtml(query);
      if (res === 'server500') {
        broadcast(`id ${query}: still failing (500) — skipping.`);
        return null; // skip: advance to the next id
      }
      if (res !== 'error') broadcast(`id ${query}: recovered on retry.`);
    }

    if (res === 'error') return 'error'; // transient → retry same id
    return parseDetail(res, query);
  }

  /**
   * One detail POST. Returns:
   *   - the HTML body (string) on success,
   *   - 'server500' on any HTTP 500 (caller retries once, then skips the id),
   *   - 'error' on a transient failure (network, timeout, other non-2xx).
   */
  async function fetchDetailHtml(id) {
    const token = resolveWidgetConfig();
    const csrf = resolveCsrfToken();
    // Read fresh every request: Dynatrace rotates this value as you browse.
    const dtpc = resolveDtpc();
    if (!token || !csrf) return 'error'; // page not ready yet → retry shortly
    const raw = normalizeToken(token);
    // Wire value must be the DOUBLE-encoded raw token: the server form-decodes
    // once, then (encoded=true) URL-decodes once more to recover the raw token.
    //
    // The escapes must be LOWERCASE hex. encodeURIComponent always emits
    // uppercase ("%2B"), but the portal's own page sends lowercase ("%2b") —
    // ASP.NET's HttpUtility.UrlEncode lowercases hex. Because the token is
    // decoded twice, the inner escapes survive the first decode and are then
    // compared byte-for-byte, so "%2B" fails to match and the controller throws
    // its NullReferenceException (HTTP 500) for every single request. Measured
    // against a working capture: the two tokens differed ONLY in the case of
    // 40 escape sequences (%2b/%2f/%3d vs %2B/%2F/%3D).
    const wire = lowercaseEscapes(encodeURIComponent(encodeURIComponent(raw)));
    const body = `id=${encodeURIComponent(id)}&widgetConfig=${wire}&encoded=true`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let resp;
    try {
      resp = await fetch(DETAIL_URL, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          // The portal's own XHRs send Accept: */* - match them exactly.
          Accept: '*/*',
          'X-Requested-With': 'XMLHttpRequest',
          'X-Valence-Csrf-Token': csrf,
          // Dynatrace per-request header the page's agent adds. Included only
          // when the dtPC cookie exists; an empty value is worse than none.
          ...(dtpc ? { 'X-dtPC': dtpc } : {}),
        },
        body,
        signal: controller.signal,
      });
    } catch {
      return 'error'; // network failure or aborted (timeout)
    } finally {
      clearTimeout(timer);
    }

    let text = '';
    try {
      text = await resp.text();
    } catch {
      return 'error';
    }
    if (resp.ok) return text;
    // Any HTTP 500 is reported as 'server500'. The caller retries it ONCE and
    // then skips the id. The controller throws a NullReferenceException for
    // ids that don't exist, but a 500 can also come from a stale widgetConfig
    // or a transient fault, and those are worth exactly one more attempt -
    // retrying forever would stall the run on a single id.
    if (resp.status === 500) return 'server500';
    return 'error';
  }

  /** The widgetConfig token for this run: read once from the live page, cached;
   *  falls back to the baked-in token if the page yields none. */
  function resolveWidgetConfig() {
    if (cachedWidgetConfig) return cachedWidgetConfig;
    // 1. token pasted in the popup (most reliable — survives reloads via state)
    if (state.widgetConfig) {
      cachedWidgetConfig = state.widgetConfig;
      broadcast('Using the widgetConfig token pasted in the popup.');
      return cachedWidgetConfig;
    }
    // 2. read it live from the page
    const found = findWidgetConfig();
    if (found) {
      cachedWidgetConfig = found;
      broadcast('widgetConfig token read from the page.');
      return cachedWidgetConfig;
    }
    // 3. last resort: the baked-in (possibly stale) token
    cachedWidgetConfig = WIDGET_CONFIG_FALLBACK;
    broadcast(
      'WARNING: no widgetConfig pasted or found on the page — using the built-in fallback (may be stale).'
    );
    return cachedWidgetConfig;
  }

  /**
   * The Dynatrace request header (`x-dtpc`) the portal's own XHRs carry.
   *
   * The page's Dynatrace agent maintains a `dtPC` cookie and copies its value
   * into this header on every monitored request. The value rotates, so it is
   * read FRESH each time rather than cached.
   *
   * Shape: "<serverId>$<sessionId>_<counter>h<flags>-<suffix>", e.g.
   *   7$276446649_589h16vWAPPCKKCPBMVRQMDAEFIRKGRVDMEWASM-0e0
   *
   * Returns '' when the agent has not set the cookie, in which case the header
   * is omitted entirely (sending an empty one is worse than sending none).
   */
  function resolveDtpc() {
    // The cookie is named dtPC; match case-insensitively and ignore dtCookie /
    // dtLatC / dtSa, which are different Dynatrace cookies.
    for (const row of document.cookie.split('; ')) {
      const eq = row.indexOf('=');
      if (eq < 0) continue;
      const name = row.slice(0, eq).trim();
      if (name.toLowerCase() !== 'dtpc') continue;
      const value = decodeURIComponent(row.slice(eq + 1));
      if (value) return value;
    }
    return '';
  }

  function resolveCsrfToken() {
    if (cachedCsrfToken) return cachedCsrfToken;
    if (state.csrfToken) {
      cachedCsrfToken = state.csrfToken;
      broadcast('Using the X-Valence-Csrf-Token pasted in the popup.');
      return cachedCsrfToken;
    }

    const cookieToken = document.cookie
      .split('; ')
      .find((row) => row.startsWith('TNSOSGOV-TNCAB-Portal-Auth-Production-CSRF='))
      ?.split('=')
      .slice(1)
      .join('=');
    if (cookieToken) {
      cachedCsrfToken = decodeURIComponent(cookieToken);
      broadcast('X-Valence-Csrf-Token read from the page cookies.');
      return cachedCsrfToken;
    }

    const xHeader = document.querySelector('meta[name="x-valence-csrf-token" i]')?.getAttribute('content');
    if (xHeader) {
      cachedCsrfToken = xHeader;
      broadcast('X-Valence-Csrf-Token read from the page metadata.');
      return cachedCsrfToken;
    }

    broadcast(
      'WARNING: no X-Valence-Csrf-Token was pasted or found on the page; the request may fail with 403.'
    );
    return '';
  }

  /**
   * Reads the live widgetConfig token from the current page. The portal renders
   * it into the search widget; it may live in a hidden input, a data- attribute,
   * or an inline script. Tries each in turn and returns the first long token.
   */
  function findWidgetConfig() {
    // 1. hidden input
    const input = document.querySelector('input[name="widgetConfig" i], input[id*="widgetConfig" i]');
    if (input && input.value && input.value.length > 60) return input.value;

    // 2. data-* attribute on any element
    const dataEl = document.querySelector('[data-widgetconfig], [data-widget-config]');
    if (dataEl) {
      const v = dataEl.getAttribute('data-widgetconfig') || dataEl.getAttribute('data-widget-config');
      if (v && v.length > 60) return v;
    }

    // 3. scan inline scripts, then the whole document, for a widgetConfig value.
    const haystacks = [];
    document.querySelectorAll('script:not([src])').forEach((s) => haystacks.push(s.textContent || ''));
    haystacks.push(document.documentElement.outerHTML);
    const patterns = [
      /widgetConfig\\?["']?\s*[:=]\s*\\?["']([^"'&\\\s]{60,})/i, // "widgetConfig":"…" or widgetConfig='…'
      /widgetConfig=([^"'&\\\s]{60,})/i, // widgetConfig=… inside a URL/string
    ];
    for (const hay of haystacks) {
      for (const re of patterns) {
        const m = hay.match(re);
        if (m && m[1]) return m[1];
      }
    }
    return null;
  }

  /** Fully URL-decodes a token (handles single/double/triple encoding) down to
   *  its raw base64 form so the request builder can re-encode deterministically. */
  /**
   * Lowercase the two hex digits of every percent-escape, leaving everything
   * else untouched: "%2B" -> "%2b". Matches what the portal's own page sends.
   */
  function lowercaseEscapes(s) {
    return String(s).replace(/%([0-9A-Fa-f]{2})/g, (_, h) => '%' + h.toLowerCase());
  }

  function normalizeToken(s) {
    let cur = String(s).trim();
    for (let i = 0; i < 4; i++) {
      let dec;
      try {
        dec = decodeURIComponent(cur);
      } catch {
        break;
      }
      if (dec === cur) break;
      cur = dec;
    }
    return cur;
  }

  /**
   * Parses the detail HTML fragment into the standard record shape. Returns the
   * record on a hit, or null when the fragment carries no entity (a miss).
   */
  function parseDetail(html, query) {
    if (!html || !/business-details/.test(html)) return null;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const container = doc.getElementById('business-details');
    if (!container) return null;

    const nameEl = container.querySelector('h2');
    const name = nameEl ? clean(nameEl.textContent) : '';
    if (!name) return null; // no entity for this id → miss

    // Collect "Label: value" pairs from every <h4>. First occurrence wins.
    const fields = {};
    container.querySelectorAll('h4').forEach((h) => {
      const t = clean(h.textContent);
      const idx = t.indexOf(':');
      if (idx > 0) {
        const label = t.slice(0, idx).trim();
        const value = t.slice(idx + 1).trim();
        if (label && !(label in fields)) fields[label] = value;
      }
    });
    const get = (label) => fields[label] || '';

    // Address blocks: each .col-md-4 has an underlined title h4 then content h4s.
    const blocks = {};
    container.querySelectorAll('.col-md-4').forEach((col) => {
      const lines = [...col.querySelectorAll('h4')].map((h) => clean(h.textContent)).filter(Boolean);
      if (!lines.length) return;
      const title = lines[0];
      const rest = lines.slice(1);
      if (/registered agent/i.test(title)) blocks.registeredAgent = rest;
      else if (/principal office/i.test(title)) blocks.principal = rest;
      else if (/mailing address/i.test(title)) blocks.mailing = rest;
    });

    const agentLines = blocks.registeredAgent || [];
    const registeredAgent = agentLines[0] || '';
    // Mailing first, then principal office, then the agent's own address.
    const addr =
      parseAddress(blocks.mailing) ||
      parseAddress(blocks.principal) ||
      parseAddress(agentLines.slice(1));

    // Control Number is TN's natural business identifier → use it as fileNumber
    // (it's also what dedup keys on). Fall back to the detail id if absent.
    const fileNumber = get('Control Number') || String(query);

    return {
      fileNumber,
      name,
      formerName: '',
      nameType: '',
      initialFilingDate: get('Initial Filing Date'),
      status: get('Status'),
      entityType: get('Entity Type'),
      formedIn: get('Formed in') || 'TENNESSEE',
      address: addr ? addr.full : '',
      street: addr ? addr.street : '',
      city: addr ? addr.city : '',
      state: addr ? addr.state : '',
      zip: addr ? addr.zip : '',
      registeredAgent,
      // Keep the full set of parsed detail fields so nothing is lost in the CSV.
      raw: {
        detailId: String(query),
        controlNumber: get('Control Number'),
        entityType: get('Entity Type'),
        formedIn: get('Formed in'),
        termOfDuration: get('Term of Duration'),
        managedBy: get('Managed By'),
        seriesLlc: get('Series LLC'),
        numberOfMembers: get('Number of Members'),
        status: get('Status'),
        initialFilingDate: get('Initial Filing Date'),
        fiscalEndingMonth: get('Fiscal Ending Month'),
        arDueDate: get('AR Due Date'),
        obligatedMemberEntity: get('Obligated Member Entity'),
        arStanding: get('AR Standing'),
        raStanding: get('RA Standing'),
        otherStanding: get('Other Standing'),
        registeredAgent: agentLines.join(', '),
        principalOfficeAddress: (blocks.principal || []).join(', '),
        mailingAddress: (blocks.mailing || []).join(', '),
      },
    };
  }

  /**
   * Parses address lines like ["116 AGNES RD STE 200", "KNOXVILLE, TN 37919"]
   * into { street, city, state, zip, full }. Returns null for empty input.
   */
  function parseAddress(lines) {
    if (!lines || !lines.length) return null;
    const cleaned = lines.map((s) => clean(s)).filter(Boolean);
    if (!cleaned.length) return null;
    const last = cleaned[cleaned.length - 1];
    const m = last.match(/^(.*),\s*([A-Za-z]{2})\s+(\d{5}(?:-\d{4})?)\s*$/);
    let street;
    let city = '';
    let state = '';
    let zip = '';
    if (m && cleaned.length >= 2) {
      street = cleaned.slice(0, -1).join(', ');
      city = m[1].trim();
      state = m[2].toUpperCase();
      zip = m[3];
    } else {
      street = cleaned.join(', ');
    }
    return { street, city, state, zip, full: cleaned.join(', ') };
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
