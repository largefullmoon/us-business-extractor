/**
 * Background service worker for the assisted IN collector.
 *
 * Saves records to the backend (avoids the page's CORS/CSP) and builds the CSV
 * export. Nothing here navigates or schedules anything: assisted mode only
 * copies pages the person opens.
 */

const BACKEND_URL = 'http://148.230.90.86:4123';
const CATEGORY = 'in';

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.type === 'SAVE_BUSINESS') {
    saveBusiness(message.payload)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
  if (message && message.type === 'EXPORT_CSV') {
    exportCsv()
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
});

async function saveBusiness(payload) {
  const res = await fetch(`${BACKEND_URL}/api/businesses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, category: CATEGORY }),
  });
  if (res.status !== 200 && res.status !== 201) {
    const text = await res.text().catch(() => '');
    throw new Error(`Backend responded ${res.status}: ${text}`);
  }
  const data = await res.json();
  return { ok: true, saved: data.saved, duplicate: data.duplicate };
}

async function exportCsv() {
  const res = await fetch(`${BACKEND_URL}/api/businesses/export?category=${CATEGORY}`);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Backend responded ${res.status}: ${text}`);
  }
  const csv = await res.text();
  const count = Number(res.headers.get('X-Record-Count'));
  const stamp = new Date().toISOString().slice(0, 10);
  return {
    ok: true,
    csv,
    count: Number.isFinite(count) ? count : null,
    filename: `${CATEGORY}-businesses-${stamp}.csv`,
  };
}
