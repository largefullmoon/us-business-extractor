import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';

const HUES = ['#2a78d6', '#1baf7a', '#eda100', '#008300', '#4a3aa7', '#e34948', '#e87ba4', '#eb6834'];
const CAT_ORDER = ['pa', 'oh', 'tx', 'mo', 'ma', 'mt', 'tn', 'il', 'id', 'in', 'al', 'ca', 'md'];
function catColor(cat) {
  let i = CAT_ORDER.indexOf(cat);
  if (i < 0) {
    i = 0;
    for (const ch of cat) i += ch.charCodeAt(0);
  }
  return HUES[i % HUES.length];
}
const nfmt = (n) => Number(n || 0).toLocaleString('en-US');
function fmtDate(iso, withTime) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d)) return String(iso).slice(0, 10);
  const s = d.toISOString();
  return withTime ? `${s.slice(0, 10)} ${s.slice(11, 16)}` : s.slice(0, 10);
}

const PAGE_SIZE = 50;
const emptyFilters = {
  category: '',
  status: 'all',
  from: '',
  to: '',
  search: '',
  field: 'fileNumber',
  compare: 'numeric',
  maxValue: '',
};

export default function Dashboard({ user, onLogout }) {
  const [summary, setSummary] = useState(null);
  const [filters, setFilters] = useState(emptyFilters);
  const [rows, setRows] = useState([]);
  const [count, setCount] = useState(0);
  const [page, setPage] = useState(0);
  const [sort, setSort] = useState({ field: 'savedAt', dir: 'desc' });
  const [loading, setLoading] = useState(false);
  const [banner, setBanner] = useState(null); // { kind, text }
  const [confirm, setConfirm] = useState(null); // { action }
  const [busy, setBusy] = useState(false);
  const reqId = useRef(0);

  const set = (patch) => {
    setFilters((f) => ({ ...f, ...patch }));
    setPage(0);
  };
  const flash = (kind, text) => {
    setBanner({ kind, text });
    if (kind === 'ok') setTimeout(() => setBanner(null), 4000);
  };
  const filterParams = useMemo(() => {
    const useThresh = filters.maxValue !== '';
    return {
      category: filters.category,
      status: filters.status,
      from: filters.from,
      to: filters.to,
      search: filters.search,
      field: useThresh ? filters.field : '',
      compare: useThresh ? filters.compare : '',
      maxValue: useThresh ? filters.maxValue : '',
    };
  }, [filters]);

  async function loadSummary() {
    try {
      setSummary(await api.summary());
    } catch (e) {
      if (/sign in/i.test(e.message)) return onLogout();
      flash('err', e.message);
    }
  }
  useEffect(() => {
    loadSummary();
  }, []);

  // Load the table whenever filters / paging / sort change (debounced).
  useEffect(() => {
    const id = ++reqId.current;
    setLoading(true);
    const t = setTimeout(async () => {
      try {
        const r = await api.list({
          ...filterParams,
          sort: sort.field,
          dir: sort.dir,
          limit: PAGE_SIZE,
          skip: page * PAGE_SIZE,
        });
        if (id !== reqId.current) return; // a newer request superseded this one
        setRows(r.rows);
        setCount(r.count);
      } catch (e) {
        if (id !== reqId.current) return;
        if (/sign in/i.test(e.message)) return onLogout();
        flash('err', e.message);
      } finally {
        if (id === reqId.current) setLoading(false);
      }
    }, 300);
    return () => clearTimeout(t);
  }, [filterParams, page, sort]);

  async function doExport() {
    setBusy(true);
    try {
      const { blob, filename, count: n } = await api.exportCsv(filterParams);
      if (!n) {
        flash('err', 'Nothing matches the current filter — nothing to export.');
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      flash('ok', `Exported ${nfmt(n)} record${n === 1 ? '' : 's'} → ${filename}`);
    } catch (e) {
      if (/sign in/i.test(e.message)) return onLogout();
      flash('err', e.message);
    } finally {
      setBusy(false);
    }
  }

  async function runAction(action) {
    setBusy(true);
    try {
      const r = await api.action({ ...filterParams, action });
      flash('ok', `${action === 'disable' ? 'Disabled' : 'Enabled'} ${nfmt(r.modified)} record${r.modified === 1 ? '' : 's'} (matched ${nfmt(r.matched)}).`);
      setConfirm(null);
      await loadSummary();
      setPage(0);
      // force table reload
      setSort((s) => ({ ...s }));
    } catch (e) {
      if (/sign in/i.test(e.message)) return onLogout();
      flash('err', e.message);
    } finally {
      setBusy(false);
    }
  }

  function toggleSort(field) {
    setSort((s) => (s.field === field ? { field, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { field, dir: 'asc' }));
    setPage(0);
  }

  const totals = summary?.totals || { total: 0, live: 0, disabled: 0 };
  const cats = summary?.categories || [];
  // Per-series scraping progress, ordered by how recently each one ran so a
  // stalled extension sinks to the bottom where it is obvious.
  const progress = useMemo(() => {
    const rowsIn = summary?.progress || [];
    const now = Date.now();
    return rowsIn
      .map((p) => {
        const t = p.lastSavedAt ? Date.parse(p.lastSavedAt) : NaN;
        return {
          ...p,
          staleDays: isNaN(t) ? null : Math.floor((now - t) / 86400000),
        };
      })
      .sort((a, b) => {
        const ta = a.lastSavedAt ? Date.parse(a.lastSavedAt) : 0;
        const tb = b.lastSavedAt ? Date.parse(b.lastSavedAt) : 0;
        return tb - ta;
      });
  }, [summary]);
  const totalPages = Math.max(1, Math.ceil(count / PAGE_SIZE));

  const filterSummaryText = describeFilter(filterParams);

  return (
    <div className="app">
      <div className="topbar">
        <div className="brand-badge" aria-hidden="true">▮▯</div>
        <div>
          <h1>Business Data Dashboard</h1>
          <div className="sub">Manage · filter · export · disable — across all extension categories</div>
        </div>
        <div className="spacer" />
        <span className="user-chip">Signed in as <b>{user || 'admin'}</b></span>
        <button className="ghost sm" onClick={loadSummary}>Refresh</button>
        <button className="ghost sm" onClick={async () => { await api.logout(); onLogout(); }}>Sign out</button>
      </div>

      {banner && <div className={`banner ${banner.kind}`}>{banner.text}</div>}

      {/* KPIs */}
      <div className="kpis">
        <div className="card kpi">
          <div className="label">Total records</div>
          <div className="value num">{nfmt(totals.total)}</div>
        </div>
        <div className="card kpi">
          <div className="label">Live (exportable)</div>
          <div className="value num good">{nfmt(totals.live)}</div>
        </div>
        <div className="card kpi">
          <div className="label">Disabled (archived)</div>
          <div className="value num muted">{nfmt(totals.disabled)}</div>
        </div>
        <div className="card kpi">
          <div className="label">Categories</div>
          <div className="value num">{cats.length}</div>
        </div>
      </div>

      {/* Scraping progress: how far each extension has reached */}
      <div className="section-title">Scraping progress</div>
      <div className="card">
        <div className="table-wrap">
          <table className="data progress">
            <thead>
              <tr>
                <th>Extension</th>
                <th>Biggest number</th>
                <th>Records</th>
                <th>Last saved</th>
                <th>Idle</th>
              </tr>
            </thead>
            <tbody>
              {progress.map((p) => {
                const label = p.series
                  ? `${p.category.toUpperCase()} (${p.series})`
                  : p.category.toUpperCase();
                return (
                  <tr key={`${p.category}-${p.series}`}>
                    <td>
                      <span className="pill" style={{ background: 'transparent', color: catColor(p.category) }}>
                        <span className="dot" style={{ background: catColor(p.category) }} />
                        {label}
                      </span>
                    </td>
                    <td className="num big">{p.biggest}</td>
                    <td className="num">{nfmt(p.records)}</td>
                    <td className="num">{fmtDate(p.lastSavedAt, true)}</td>
                    <td className={`num ${p.staleDays >= 2 ? 'stale' : ''}`}>
                      {p.staleDays == null
                        ? '—'
                        : p.staleDays < 1
                          ? 'today'
                          : `${p.staleDays}d`}
                    </td>
                  </tr>
                );
              })}
              {!progress.length && (
                <tr><td colSpan={5} className="empty">No data yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Category cards */}
      <div className="section-title">Categories</div>
      <div className="cat-grid">
        {cats.map((c) => {
          const livePct = c.total ? (c.live / c.total) * 100 : 0;
          const active = filters.category === c.category;
          return (
            <div
              key={c.category}
              className={`card cat ${active ? 'active' : ''}`}
              onClick={() => set({ category: active ? '' : c.category })}
              title={active ? 'Click to clear filter' : `Filter to ${c.category.toUpperCase()}`}
            >
              <div className="cat-head">
                <span className="dot" style={{ background: catColor(c.category) }} />
                <span className="cat-name">{c.category}</span>
                <span className="cat-count num">{nfmt(c.total)}</span>
              </div>
              <div className="bar" aria-hidden="true">
                <i style={{ width: `${livePct}%`, background: catColor(c.category) }} />
                <i style={{ width: `${100 - livePct}%`, background: 'var(--border-strong)' }} />
              </div>
              <div className="cat-meta">
                <span><b className="num">{nfmt(c.live)}</b> live</span>
                <span><b className="num">{nfmt(c.disabled)}</b> off</span>
                <span>latest {fmtDate(c.lastSavedAt)}</span>
              </div>
            </div>
          );
        })}
        {!cats.length && <div className="empty">No data yet.</div>}
      </div>

      {/* Filters + actions */}
      <div className="section-title">Filter &amp; actions</div>
      <div className="card">
        <div className="toolbar">
          <label className="field w-sm">
            <span>Category</span>
            <select value={filters.category} onChange={(e) => set({ category: e.target.value })}>
              <option value="">All</option>
              {cats.map((c) => (
                <option key={c.category} value={c.category}>{c.category.toUpperCase()}</option>
              ))}
            </select>
          </label>
          <label className="field w-sm">
            <span>Status</span>
            <select value={filters.status} onChange={(e) => set({ status: e.target.value })}>
              <option value="all">All</option>
              <option value="live">Live only</option>
              <option value="disabled">Disabled only</option>
            </select>
          </label>
          <label className="field w-xs">
            <span>From (saved)</span>
            <input type="date" value={filters.from} onChange={(e) => set({ from: e.target.value })} />
          </label>
          <label className="field w-xs">
            <span>To (saved)</span>
            <input type="date" value={filters.to} onChange={(e) => set({ to: e.target.value })} />
          </label>
          <label className="field grow">
            <span>Search name / file no.</span>
            <input value={filters.search} onChange={(e) => set({ search: e.target.value })} placeholder="e.g. LLC, 18192357…" />
          </label>
        </div>

        <div className="toolbar" style={{ paddingTop: 0 }}>
          <label className="field w-sm">
            <span>Threshold field</span>
            <select value={filters.field} onChange={(e) => set({ field: e.target.value })}>
              <option value="fileNumber">fileNumber</option>
              <option value="searchedNumber">searchedNumber</option>
            </select>
          </label>
          <label className="field w-sm">
            <span>Compare</span>
            <select value={filters.compare} onChange={(e) => set({ compare: e.target.value })}>
              <option value="numeric">numeric ≤</option>
              <option value="text">text ≤</option>
            </select>
          </label>
          <label className="field w-sm">
            <span>Max value (≤)</span>
            <input value={filters.maxValue} onChange={(e) => set({ maxValue: e.target.value })} placeholder="e.g. 15637013" />
          </label>
          <div className="field grow" style={{ alignSelf: 'flex-end' }}>
            <button className="ghost sm" onClick={() => setFilters(emptyFilters)}>Clear all filters</button>
          </div>
        </div>

        <div className="actions-row">
          <span className="hint">
            Operating on <b>{nfmt(count)}</b> matching record{count === 1 ? '' : 's'} — {filterSummaryText}
          </span>
          <div className="spacer" />
          <button className="primary sm" style={{ width: 'auto' }} onClick={doExport} disabled={busy}>
            ⬇ Export CSV
          </button>
          <button className="danger sm" onClick={() => setConfirm({ action: 'disable' })} disabled={busy || !count}>
            Disable matching
          </button>
          <button className="sm" onClick={() => setConfirm({ action: 'enable' })} disabled={busy || !count}>
            Enable matching
          </button>
        </div>
      </div>

      {/* Table */}
      <div className="section-title">Records</div>
      <div className="card">
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <Th f="category" sort={sort} on={toggleSort}>Cat</Th>
                <Th f="fileNumber" sort={sort} on={toggleSort}>File No.</Th>
                <Th f="name" sort={sort} on={toggleSort}>Name</Th>
                <th>Status</th>
                <th>Type</th>
                <th>City</th>
                <th>State</th>
                <Th f="searchedNumber" sort={sort} on={toggleSort}>Searched</Th>
                <Th f="savedAt" sort={sort} on={toggleSort}>Saved</Th>
                <th>Live?</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={`${r.category}-${r.fileNumber}-${i}`}>
                  <td>
                    <span className="pill" style={{ background: 'transparent', color: catColor(r.category) }}>
                      <span className="dot" style={{ background: catColor(r.category) }} />{r.category}
                    </span>
                  </td>
                  <td className="num">{r.fileNumber}</td>
                  <td className="name">{r.name || '—'}</td>
                  <td>{r.status || '—'}</td>
                  <td>{r.entityType || '—'}</td>
                  <td>{r.city || '—'}</td>
                  <td>{r.state || '—'}</td>
                  <td className="num">{r.searchedNumber || '—'}</td>
                  <td className="num">{fmtDate(r.savedAt, true)}</td>
                  <td>
                    {r.disabled ? <span className="pill off">off</span> : <span className="pill live">live</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {loading && <div className="spin">Loading…</div>}
          {!loading && !rows.length && <div className="empty">No records match the current filter.</div>}
        </div>
        <div className="pager">
          <button className="sm" disabled={page <= 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>← Prev</button>
          <span className="num">
            Page {page + 1} / {totalPages} · {nfmt(count)} record{count === 1 ? '' : 's'}
          </span>
          <button className="sm" disabled={page + 1 >= totalPages} onClick={() => setPage((p) => p + 1)}>Next →</button>
        </div>
      </div>

      {confirm && (
        <ConfirmModal
          action={confirm.action}
          count={count}
          filterText={filterSummaryText}
          busy={busy}
          onCancel={() => setConfirm(null)}
          onConfirm={() => runAction(confirm.action)}
        />
      )}
    </div>
  );
}

function Th({ f, sort, on, children }) {
  const arrow = sort.field === f ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : '';
  return (
    <th onClick={() => on(f)} title="Sort">
      {children}
      {arrow}
    </th>
  );
}

function ConfirmModal({ action, count, filterText, busy, onCancel, onConfirm }) {
  const disable = action === 'disable';
  return (
    <div className="overlay" onClick={onCancel}>
      <div className="card modal" onClick={(e) => e.stopPropagation()}>
        <h3>{disable ? 'Disable' : 'Enable'} matching records?</h3>
        <p>
          This will {disable ? 'archive (disable)' : 're-enable'} up to <b>{count.toLocaleString('en-US')}</b>{' '}
          record{count === 1 ? '' : 's'} matching: <b>{filterText}</b>.
          {disable
            ? ' Disabled records are hidden from exports but never deleted.'
            : ' Enabled records reappear in exports.'}
        </p>
        <div className="row">
          <button className="ghost" onClick={onCancel} disabled={busy}>Cancel</button>
          <button className={disable ? 'danger' : 'primary'} style={{ width: 'auto' }} onClick={onConfirm} disabled={busy}>
            {busy ? 'Working…' : disable ? 'Disable' : 'Enable'}
          </button>
        </div>
      </div>
    </div>
  );
}

function describeFilter(p) {
  const parts = [];
  parts.push(p.category ? p.category.toUpperCase() : 'all categories');
  if (p.status && p.status !== 'all') parts.push(p.status);
  if (p.from) parts.push(`from ${p.from}`);
  if (p.to) parts.push(`to ${p.to}`);
  if (p.search) parts.push(`“${p.search}”`);
  if (p.maxValue !== '' && p.maxValue != null)
    parts.push(`${p.field} ${p.compare === 'text' ? '(text) ' : ''}≤ ${p.maxValue}`);
  return parts.join(' · ');
}
