/**
 * Popup UI logic.
 *
 * Talks to the content script on the active tab (START / STOP / GET_STATUS)
 * and listens for PROGRESS broadcasts to live-update stats and the log.
 */

const SEARCH_PAGE_PATTERN = /^https:\/\/biz\.sosmt\.gov\//;
const STORAGE_KEY = 'mtCollectorState';

const els = {
  badge: document.getElementById('statusBadge'),
  wrongPage: document.getElementById('wrongPage'),
  startNumber: document.getElementById('startNumber'),
  method: document.getElementById('method'),
  numberFields: document.getElementById('numberFields'),
  filterFields: document.getElementById('filterFields'),
  searchValue: document.getElementById('searchValue'),
  filingTypeId: document.getElementById('filingTypeId'),
  startDate: document.getElementById('startDate'),
  startBtn: document.getElementById('startBtn'),
  stopBtn: document.getElementById('stopBtn'),
  exportBtn: document.getElementById('exportBtn'),
  statCurrent: document.getElementById('statCurrent'),
  statFound: document.getElementById('statFound'),
  statSaved: document.getElementById('statSaved'),
  statDupes: document.getElementById('statDupes'),
  statStreak: document.getElementById('statStreak'),
  log: document.getElementById('log'),
};

let activeTabId = null;
const FILTER_KEY = 'mtFilterInputs';

/** Shows the filing-number field or the filter fields for the chosen method. */
function showFieldsFor(method) {
  const filter = method === 'filter';
  els.filterFields.classList.toggle('hidden', !filter);
  els.numberFields.classList.toggle('hidden', filter);
}
els.method.addEventListener('change', () => showFieldsFor(els.method.value));
chrome.storage.local.get(FILTER_KEY).then((st) => {
  const f = st[FILTER_KEY] || {};
  els.searchValue.value = f.searchValue || '';
  els.filingTypeId.value = f.filingTypeId || '';
  els.startDate.value = f.startDate || '';
});

/** Full filing number for a state + numeric value, e.g. "C1600001". */
const filingNo = (state, n) =>
  (state.prefix || 'C') + String(n).padStart(state.numLength || 0, '0');

init();

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !SEARCH_PAGE_PATTERN.test(tab.url || '')) {
    els.wrongPage.classList.remove('hidden');
    els.startBtn.disabled = true;
    els.stopBtn.disabled = true;
    return;
  }
  activeTabId = tab.id;

  // Restore last known state (covers the case where the popup was closed
  // while a run is in progress).
  try {
    const resp = await chrome.tabs.sendMessage(activeTabId, { type: 'GET_STATUS' });
    if (resp && resp.state) renderState(resp.state);
  } catch {
    // Content script not ready (e.g. page just loaded) — fall back to storage.
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    if (stored[STORAGE_KEY]) renderState(stored[STORAGE_KEY]);
  }
}

els.startBtn.addEventListener('click', async () => {
  if (els.method.value === 'filter') return startFilter();
  const value = els.startNumber.value.trim();
  if (!/^[A-Za-z]*\s*\d{1,12}$/.test(value)) {
    appendLog('Please enter a filing number like C1600000.', 'error');
    return;
  }
  els.log.textContent = '';
  try {
    const resp = await chrome.tabs.sendMessage(activeTabId, {
      type: 'START',
      baseNumber: value,
      method: els.method.value === 'api' ? 'api' : 'dom',
    });
    if (resp && resp.state) renderState(resp.state);
  } catch (err) {
    appendLog('Could not reach the page. Reload the tab and try again.', 'error');
  }
});

async function startFilter() {
  const filter = {
    searchValue: els.searchValue.value.trim(),
    filingTypeId: els.filingTypeId.value.trim(),
    startDate: els.startDate.value, // YYYY-MM-DD; content script sends MM/DD/YYYY
  };
  if (!filter.searchValue) return appendLog('Please enter a search value (e.g. llc).', 'error');
  if (!/^\d+$/.test(filter.filingTypeId)) return appendLog('Filing type ID must be a number (e.g. 4).', 'error');
  chrome.storage.local.set({ [FILTER_KEY]: filter });
  els.log.textContent = '';
  try {
    const resp = await chrome.tabs.sendMessage(activeTabId, { type: 'START', method: 'filter', filter });
    if (resp && resp.state) renderState(resp.state);
  } catch {
    appendLog('Could not reach the page. Reload the tab and try again.', 'error');
  }
}

els.stopBtn.addEventListener('click', async () => {
  try {
    const resp = await chrome.tabs.sendMessage(activeTabId, { type: 'STOP' });
    if (resp && resp.state) renderState(resp.state);
  } catch {
    /* tab gone; nothing to stop */
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (message && message.type === 'PROGRESS') {
    renderState(message.state);
    if (message.logLine) {
      const cls = /error|unreachable/i.test(message.logLine)
        ? 'error'
        : /saved|Hit/i.test(message.logLine)
          ? 'hit'
          : 'miss';
      appendLog(message.logLine, cls);
    }
  }
});

function renderState(state) {
  els.statCurrent.textContent =
    state.method === 'filter'
      ? state.queue
        ? `${Math.min(state.queueIndex + 1, state.queue.length)}/${state.queue.length}`
        : '–'
      : state.currentNumber != null
        ? filingNo(state, state.currentNumber)
        : '–';
  els.statFound.textContent = state.found ?? 0;
  els.statSaved.textContent = state.saved ?? 0;
  els.statDupes.textContent = state.duplicates ?? 0;
  els.statStreak.textContent = `${state.missStreak ?? 0}`;

  if (state.method) els.method.value = state.method;
  showFieldsFor(els.method.value);

  if (state.running) {
    const paused = state.pausedUntil && state.pausedUntil > Date.now();
    setBadge(paused ? 'Paused' : 'Running', 'running');
    els.startBtn.disabled = true;
    els.stopBtn.disabled = false;
    els.method.disabled = true;
    if (state.pausedUntil && state.lastMessage) setBadge(state.pauseReason === 'delay' ? 'Waiting' : 'Paused', 'running');
  } else {
    const finished = state.finishedReason;
    setBadge(finished ? 'Done' : 'Idle', finished ? 'done' : 'idle');
    els.startBtn.disabled = false;
    els.stopBtn.disabled = true;
    els.method.disabled = false;
  }

  if (state.baseNumber != null && !els.startNumber.value) {
    els.startNumber.value = filingNo(state, state.baseNumber);
  }
}

function setBadge(text, cls) {
  els.badge.textContent = text;
  els.badge.className = `badge ${cls}`;
}

function appendLog(line, cls) {
  const div = document.createElement('div');
  div.textContent = `[${new Date().toLocaleTimeString()}] ${line}`;
  if (cls) div.className = cls;
  els.log.appendChild(div);
  els.log.scrollTop = els.log.scrollHeight;
}

// ---------- CSV export ----------

els.exportBtn.addEventListener('click', async () => {
  els.exportBtn.disabled = true;
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'EXPORT_CSV' });
    if (!resp || !resp.ok) {
      throw new Error((resp && resp.error) || 'No response from background');
    }
    if (resp.count === 0) {
      appendLog('Nothing to export yet — no saved records.', 'miss');
      return;
    }
    downloadCsv(resp.csv, resp.filename);
    appendLog(
      `Exported ${resp.count != null ? resp.count : 'all'} records to ${resp.filename}`,
      'hit'
    );
  } catch (err) {
    appendLog(`Export failed: ${err.message}`, 'error');
  } finally {
    els.exportBtn.disabled = false;
  }
});

/** Hands the CSV text to the browser as a regular .csv file download. */
function downloadCsv(csv, filename) {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
