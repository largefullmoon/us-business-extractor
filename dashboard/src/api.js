// Thin API client. The dashboard is served by the backend at the same origin,
// so all calls use relative /api paths (a Vite proxy covers `npm run dev`).

const TOKEN_KEY = 'dash_token';
const USER_KEY = 'dash_user';

export const getToken = () => localStorage.getItem(TOKEN_KEY) || '';
export const getUser = () => localStorage.getItem(USER_KEY) || '';
export function setSession(token, user) {
  if (token) {
    localStorage.setItem(TOKEN_KEY, token);
    localStorage.setItem(USER_KEY, user || '');
  } else {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  }
}

/** Drop empty/undefined params so they don't appear in the query string. */
function clean(obj) {
  const out = {};
  for (const k in obj) if (obj[k] !== '' && obj[k] != null) out[k] = obj[k];
  return out;
}

async function req(path, { method = 'GET', json, headers = {} } = {}) {
  const h = { ...headers };
  const token = getToken();
  if (token) h.Authorization = `Bearer ${token}`;
  let body;
  if (json !== undefined) {
    h['Content-Type'] = 'application/json';
    body = JSON.stringify(json);
  }
  const res = await fetch(`/api${path}`, { method, headers: h, body });
  if (res.status === 401) {
    setSession('');
    throw new Error('Session expired — please sign in again.');
  }
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error((data && data.error) || `Request failed (HTTP ${res.status})`);
  return data;
}

export const api = {
  login: (username, password) => req('/login', { method: 'POST', json: { username, password } }),
  logout: () => req('/logout', { method: 'POST' }).catch(() => {}),
  summary: () => req('/admin/summary'),
  list: (params) => req('/admin/businesses?' + new URLSearchParams(clean(params))),
  action: (body) => req('/admin/action', { method: 'POST', json: clean(body) }),

  /** Downloads the filtered CSV (auth header required, so fetch → blob). */
  async exportCsv(params) {
    const res = await fetch('/api/admin/export?' + new URLSearchParams(clean(params)), {
      headers: { Authorization: `Bearer ${getToken()}` },
    });
    if (res.status === 401) {
      setSession('');
      throw new Error('Session expired — please sign in again.');
    }
    if (!res.ok) throw new Error(`Export failed (HTTP ${res.status})`);
    const blob = await res.blob();
    const cd = res.headers.get('content-disposition') || '';
    const m = /filename="?([^"]+)"?/.exec(cd);
    return {
      blob,
      filename: m ? m[1] : 'export.csv',
      count: Number(res.headers.get('x-record-count')) || 0,
    };
  },
};
