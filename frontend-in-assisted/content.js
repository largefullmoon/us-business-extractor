/**
 * IN collector, ASSISTED mode — inbiz.in.gov
 *
 * You browse; the extension copies. It never navigates, clicks, scrolls or
 * reloads anything by itself.
 *
 *   - Whenever a business details page is showing
 *     (inbiz.in.gov/business-search/details/<id>), the record on it is read and
 *     saved to the backend (category "in"), once per page.
 *   - A small panel in the corner says what happened and offers a normal
 *     "Next" link to the following ID. Clicking it is an ordinary visit by you.
 *   - "Business not found", "Verification failed" and the CloudFront 403 page
 *     are reported in the panel; nothing is retried automatically.
 *
 * The site finds a business by the trailing sequence number, so the page may
 * show a Business ID whose date part differs from the one in the URL; the
 * record is saved under the real ID it shows and "Next" follows the URL's ID.
 */

(() => {
  if (window.__inAssistedLoaded) return;
  window.__inAssistedLoaded = true;

  const DETAILS_URL = 'https://inbiz.in.gov/business-search/details/';
  const STATS_KEY = 'inAssistedStats';
  const SETTINGS_KEY = 'inAssistedSettings';
  const ID_LENGTH = 15;
  const WATCH_MS = 700; // how often to look for a newly shown details page

  const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const pad = (n) => String(n).padStart(ID_LENGTH, '0');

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

  // ---------- what is on the page ----------

  /** 'record' | 'notfound' | 'verification' | 'blocked' | 'error' | 'loading' */
  function pageStatus(id) {
    if (isBlockedPage()) return { kind: 'blocked' };
    const body = document.body ? document.body.innerText || document.body.textContent || '' : '';
    if (/Verification failed/i.test(body)) return { kind: 'verification' };
    if (/Business not found/i.test(body)) return { kind: 'notfound' };
    if (/error loading business details/i.test(body)) return { kind: 'error' };
    const sections = readSections(document);
    const info = sectionMatching(sections, /business information/i);
    const shownId = String(info['Business ID'] || '').replace(/\D/g, '');
    if (info['Business Name'] && shownId) {
      const record = parseDetails(document, id);
      if (record) return { kind: 'record', record, shownId };
    }
    return { kind: 'loading' };
  }

  // ---------- stats & settings ----------

  async function getSettings() {
    const got = await chrome.storage.local.get(SETTINGS_KEY);
    return { enabled: true, ...(got[SETTINGS_KEY] || {}) };
  }

  async function bumpStats(patch) {
    const got = await chrome.storage.local.get(STATS_KEY);
    const st = { saved: 0, duplicates: 0, notFound: 0, missStreak: 0, lastId: '', lastName: '', ...(got[STATS_KEY] || {}) };
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'missStreak' || k === 'lastId' || k === 'lastName') st[k] = v;
      else st[k] = (st[k] || 0) + v;
    }
    st.updatedAt = Date.now();
    await chrome.storage.local.set({ [STATS_KEY]: st });
    return st;
  }

  // ---------- the panel ----------

  let panel = null;

  function ensurePanel() {
    if (panel && document.body.contains(panel)) return panel;
    panel = document.createElement('div');
    panel.id = 'in-assisted-panel';
    Object.assign(panel.style, {
      position: 'fixed',
      right: '16px',
      bottom: '16px',
      zIndex: '2147483647',
      width: '300px',
      background: '#ffffff',
      color: '#1b2430',
      border: '1px solid #c9d2dc',
      borderRadius: '10px',
      boxShadow: '0 6px 24px rgba(0,0,0,.18)',
      font: '13px/1.45 system-ui, -apple-system, Segoe UI, Roboto, sans-serif',
      padding: '12px 14px',
    });
    document.body.appendChild(panel);
    return panel;
  }

  const TONES = {
    ok: '#1baf7a',
    dup: '#2a78d6',
    miss: '#8a94a3',
    warn: '#e8a400',
    bad: '#e34948',
    busy: '#8a94a3',
  };

  /** Render the panel. `nextId` adds the Next link the user clicks. */
  function renderPanel({ tone, title, detail, nextId, stats }) {
    const p = ensurePanel();
    p.textContent = '';

    const head = document.createElement('div');
    Object.assign(head.style, { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' });
    const dot = document.createElement('span');
    Object.assign(dot.style, { width: '9px', height: '9px', borderRadius: '50%', background: TONES[tone] || TONES.busy, flex: '0 0 auto' });
    const t = document.createElement('strong');
    t.textContent = title;
    const tag = document.createElement('span');
    tag.textContent = 'IN assisted';
    Object.assign(tag.style, { marginLeft: 'auto', fontSize: '11px', color: '#8a94a3' });
    head.append(dot, t, tag);
    p.appendChild(head);

    if (detail) {
      const d = document.createElement('div');
      d.textContent = detail;
      Object.assign(d.style, { color: '#4a5563', marginBottom: '8px', wordBreak: 'break-word' });
      p.appendChild(d);
    }

    if (nextId) {
      // A plain link: following it is an ordinary visit by the person reading.
      const a = document.createElement('a');
      a.href = DETAILS_URL + nextId;
      a.textContent = `Next: ${nextId}  →`;
      Object.assign(a.style, {
        display: 'block',
        textAlign: 'center',
        background: '#2a78d6',
        color: '#ffffff',
        borderRadius: '7px',
        padding: '8px 10px',
        fontWeight: '600',
        textDecoration: 'none',
      });
      p.appendChild(a);
    }

    if (stats) {
      const s = document.createElement('div');
      s.textContent = `Saved ${stats.saved} · Already stored ${stats.duplicates} · Not found ${stats.notFound} · Miss streak ${stats.missStreak}`;
      Object.assign(s.style, { marginTop: '8px', fontSize: '11.5px', color: '#8a94a3' });
      p.appendChild(s);
    }
  }

  function removePanel() {
    if (panel) panel.remove();
    panel = null;
  }

  // ---------- one details page ----------

  let handledFor = ''; // the URL id already processed on this page
  let handling = false;

  async function handleCurrentPage() {
    if (handling) return;
    const id = urlId();
    if (!id) {
      handledFor = '';
      removePanel();
      return;
    }
    if (handledFor === id) return;

    const settings = await getSettings();
    if (!settings.enabled) {
      removePanel();
      return;
    }

    const status = pageStatus(id);
    const nextId = pad(Number(id) + 1);

    if (status.kind === 'loading') {
      renderPanel({ tone: 'busy', title: 'Waiting for the record…', detail: `Business ${id}` });
      return; // look again on the next tick
    }

    handling = true;
    try {
      if (status.kind === 'record') {
        const resp = await chrome.runtime
          .sendMessage({ type: 'SAVE_BUSINESS', payload: status.record })
          .catch((err) => ({ ok: false, error: err.message }));
        if (!resp || !resp.ok) {
          renderPanel({
            tone: 'bad',
            title: 'Could not save',
            detail: `${status.record.name}: ${(resp && resp.error) || 'backend unreachable'}. Reload the page to try again.`,
            nextId,
          });
          handledFor = id;
          return;
        }
        const stats = await bumpStats(
          resp.duplicate
            ? { duplicates: 1, missStreak: 0, lastId: status.shownId, lastName: status.record.name }
            : { saved: 1, missStreak: 0, lastId: status.shownId, lastName: status.record.name }
        );
        const idNote = status.shownId !== id ? ` (site shows ID ${status.shownId})` : '';
        renderPanel({
          tone: resp.duplicate ? 'dup' : 'ok',
          title: resp.duplicate ? 'Already stored' : 'Saved',
          detail: `${status.record.name}${idNote}`,
          nextId,
          stats,
        });
      } else if (status.kind === 'notfound') {
        const prev = (await chrome.storage.local.get(STATS_KEY))[STATS_KEY] || {};
        const stats = await bumpStats({ notFound: 1, missStreak: (prev.missStreak || 0) + 1 });
        renderPanel({ tone: 'miss', title: 'Business not found', detail: `No business for ${id}.`, nextId, stats });
      } else if (status.kind === 'verification') {
        renderPanel({
          tone: 'warn',
          title: 'Verification failed',
          detail: 'The site is reloading this page by itself. If it keeps failing, take a break before continuing.',
        });
        return; // the site reloads; a fresh page is handled then
      } else if (status.kind === 'blocked') {
        renderPanel({
          tone: 'bad',
          title: '403 — request blocked',
          detail: 'The site is blocking requests right now. Wait a few minutes before reloading.',
        });
      } else {
        renderPanel({
          tone: 'warn',
          title: 'The site could not load this business',
          detail: 'Reload the page to try again, or move on.',
          nextId,
        });
      }
      handledFor = id;
    } finally {
      handling = false;
    }
  }

  // The site is a single-page app: details can appear without a full page load
  // (e.g. clicking a search result), so watch for them.
  setInterval(() => {
    handleCurrentPage().catch(() => {});
  }, WATCH_MS);
  handleCurrentPage().catch(() => {});

  // Turning assisted mode off in the popup hides the panel straight away.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[SETTINGS_KEY]) {
      handledFor = '';
      handleCurrentPage().catch(() => {});
    }
  });
})();
