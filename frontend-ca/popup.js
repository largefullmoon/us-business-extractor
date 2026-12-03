/**
 * Popup UI logic.
 *
 * Talks to the content script on the active tab (START / STOP / GET_STATUS)
 * and listens for PROGRESS broadcasts to live-update stats and the log.
 */

const SEARCH_PAGE_PATTERN = /^https:\/\/bizfileonline\.sos\.ca\.gov\//;
const STORAGE_KEY = 'caCollectorState';
// A file number: an optional letter prefix (e.g. "B") + digits, e.g. B20260400060.
const FILE_NUMBER_PATTERN = /^[A-Za-z]*\d{3,}$/;

const els = {
  badge: document.getElementById('statusBadge'),
  wrongPage: document.getElementById('wrongPage'),
  startNumber: document.getElementById('startNumber'),
  delaySeconds: document.getElementById('delaySeconds'),
  retryMinutes: document.getElementById('retryMinutes'),
  batchSize: document.getElementById('batchSize'),
  batchBreakMinutes: document.getElementById('batchBreakMinutes'),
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

  try {
    const resp = await chrome.tabs.sendMessage(activeTabId, { type: 'GET_STATUS' });
    if (resp && resp.state) renderState(resp.state);
  } catch {
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    if (stored[STORAGE_KEY]) renderState(stored[STORAGE_KEY]);
  }
}

els.startBtn.addEventListener('click', async () => {
  const value = els.startNumber.value.trim().toUpperCase().replace(/\s+/g, '');
  if (!FILE_NUMBER_PATTERN.test(value)) {
    appendLog('Please enter a file number like B20260400060.', 'error');
    return;
  }
  const delaySeconds = Math.min(Math.max(parseInt(els.delaySeconds.value, 10) || 10, 1), 300);
  const retryMinutes = Math.min(Math.max(parseInt(els.retryMinutes.value, 10) || 60, 1), 180);
  const batchSize = Math.min(Math.max(parseInt(els.batchSize.value, 10) || 35, 1), 5000);
  const batchBreakMinutes = Math.min(Math.max(parseInt(els.batchBreakMinutes.value, 10) || 15, 1), 180);
  els.delaySeconds.value = delaySeconds;
  els.retryMinutes.value = retryMinutes;
  els.batchSize.value = batchSize;
  els.batchBreakMinutes.value = batchBreakMinutes;
  els.log.textContent = '';
  try {
    const resp = await chrome.tabs.sendMessage(activeTabId, {
      type: 'START',
      baseNumber: value,
      delaySeconds,
      retryMinutes,
      batchSize,
      batchBreakMinutes,
    });
    if (resp && resp.state) renderState(resp.state);
  } catch {
    appendLog('Could not reach the page. Reload the tab and try again.', 'error');
  }
});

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
      const cls = /error|unreachable|Authorization/i.test(message.logLine)
        ? 'error'
        : /saved|Hit/i.test(message.logLine)
          ? 'hit'
          : 'miss';
      appendLog(message.logLine, cls);
    }
  }
});

function currentDisplay(state) {
  if (state.currentDisplay) return state.currentDisplay;
  if (state.currentNumber == null) return '–';
  return `${state.prefix || ''}${String(state.currentNumber).padStart(state.numLength || 0, '0')}`;
}

function renderState(state) {
  els.statCurrent.textContent = currentDisplay(state);
  els.statFound.textContent = state.found ?? 0;
  els.statSaved.textContent = state.saved ?? 0;
  els.statDupes.textContent = state.duplicates ?? 0;
  els.statStreak.textContent = `${state.missStreak ?? 0}`;

  if (state.running) {
    setBadge('Running', 'running');
    els.startBtn.disabled = true;
    els.stopBtn.disabled = false;
  } else {
    const finished = state.finishedReason;
    setBadge(finished ? 'Done' : 'Idle', finished ? 'done' : 'idle');
    els.startBtn.disabled = false;
    els.stopBtn.disabled = true;
  }

  if (state.baseNumber != null && !els.startNumber.value) {
    els.startNumber.value = `${state.prefix || ''}${String(state.baseNumber).padStart(state.numLength || 0, '0')}`;
  }
  // Reflect the active settings (don't clobber a field while it's focused).
  if (state.delaySeconds != null && document.activeElement !== els.delaySeconds) {
    els.delaySeconds.value = state.delaySeconds;
  }
  if (state.retryMinutes != null && document.activeElement !== els.retryMinutes) {
    els.retryMinutes.value = state.retryMinutes;
  }
  if (state.batchSize != null && document.activeElement !== els.batchSize) {
    els.batchSize.value = state.batchSize;
  }
  if (state.batchBreakMinutes != null && document.activeElement !== els.batchBreakMinutes) {
    els.batchBreakMinutes.value = state.batchBreakMinutes;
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
