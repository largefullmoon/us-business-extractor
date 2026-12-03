/**
 * Popup for the assisted IN collector: on/off switch, counters, a field to
 * open a Business ID in the current tab (on the person's click), and export.
 */
const STATS_KEY = 'inAssistedStats';
const SETTINGS_KEY = 'inAssistedSettings';
const DETAILS_URL = 'https://inbiz.in.gov/business-search/details/';

const $ = (id) => document.getElementById(id);

async function load() {
  const got = await chrome.storage.local.get([STATS_KEY, SETTINGS_KEY]);
  const settings = { enabled: true, ...(got[SETTINGS_KEY] || {}) };
  const st = { saved: 0, duplicates: 0, notFound: 0, missStreak: 0, lastId: '', lastName: '', ...(got[STATS_KEY] || {}) };
  $('enabled').checked = settings.enabled;
  $('statusBadge').textContent = settings.enabled ? 'On' : 'Off';
  $('statusBadge').className = `badge ${settings.enabled ? 'running' : 'idle'}`;
  $('statSaved').textContent = st.saved;
  $('statDupes').textContent = st.duplicates;
  $('statNotFound').textContent = st.notFound;
  $('statStreak').textContent = st.missStreak;
  $('log').textContent = st.lastId ? `${st.lastId}  ${st.lastName}` : 'Nothing saved yet.';
  if (!$('openId').value && st.lastId) $('openId').placeholder = `e.g. ${st.lastId}`;
}

$('enabled').addEventListener('change', async (e) => {
  await chrome.storage.local.set({ [SETTINGS_KEY]: { enabled: e.target.checked } });
  load();
});

$('openBtn').addEventListener('click', async () => {
  const id = $('openId').value.replace(/\D/g, '');
  if (!id || id.length > 15) {
    $('log').textContent = 'Enter a Business ID of up to 15 digits.';
    return;
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = DETAILS_URL + id.padStart(15, '0');
  if (tab) chrome.tabs.update(tab.id, { url });
  else chrome.tabs.create({ url });
  window.close();
});

$('resetBtn').addEventListener('click', async () => {
  await chrome.storage.local.set({
    [STATS_KEY]: { saved: 0, duplicates: 0, notFound: 0, missStreak: 0, lastId: '', lastName: '' },
  });
  load();
});

$('exportBtn').addEventListener('click', async () => {
  $('log').textContent = 'Exporting…';
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'EXPORT_CSV' });
    if (!resp || !resp.ok) throw new Error((resp && resp.error) || 'no response');
    const blob = new Blob([resp.csv], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = resp.filename;
    a.click();
    $('log').textContent = `Exported ${resp.count ?? ''} records.`;
  } catch (err) {
    $('log').textContent = `Export failed: ${err.message}`;
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes[STATS_KEY] || changes[SETTINGS_KEY])) load();
});

load();
