/**
 * PA Business Search - Backend API + Dashboard host
 *
 * Node.js HTTP server backed by MongoDB.
 * Stores scraped business records in the `businesses` collection,
 * deduplicated by (category, fileNumber) — categories: 'pa', 'ma', ...
 *
 * Endpoints:
 *   - Extensions (no auth): POST /api/businesses, GET /api/businesses[/export].
 *   - Dashboard auth:       POST /api/login → { token }; send as Bearer.
 *   - Dashboard admin (Bearer token required):
 *       GET  /api/admin/summary        counts per category (total/live/disabled)
 *       GET  /api/admin/businesses     filtered + paged + sorted list
 *       GET  /api/admin/export         filtered CSV
 *       POST /api/admin/action         { action:'disable'|'enable', ...filter }
 *   - Any non-/api path serves the built React dashboard from ../dashboard/dist.
 *
 * Run:  node server.js   (or: npm start)
 * Env:  PORT (default 4123), HOST (default 0.0.0.0),
 *       MONGO_URL (default mongodb://127.0.0.1:27017),
 *       MONGO_DB (default pa_business_search),
 *       ADMIN_USER (default admin), ADMIN_PASS (default admin123)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { MongoClient } = require('mongodb');
const cron = require('node-cron');
const { sendDailyExport } = require('./mailer');

const PORT = process.env.PORT || 4123;
const HOST = process.env.HOST || '0.0.0.0';
const MONGO_URL = process.env.MONGO_URL || 'mongodb://127.0.0.1:27017';
const MONGO_DB = process.env.MONGO_DB || 'pa_business_search';
const COLLECTION = 'businesses';

// Dashboard auth (single admin). Override via env in production.
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123';
const sessions = new Set(); // issued bearer tokens (in-memory; a restart forces re-login)

// Built dashboard SPA (Vite output). Served for any non-/api path.
const DIST_DIR = path.join(__dirname, '..', 'dashboard', 'dist');

let businesses; // MongoDB collection handle, set on startup

// ---------- helpers ----------

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1e6) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function validateBusiness(b) {
  if (!b || typeof b !== 'object') return 'Body must be a JSON object';
  if (!b.fileNumber || typeof b.fileNumber !== 'string') {
    return 'fileNumber (string) is required';
  }
  return null;
}

function normalizeCategory(value) {
  return String(value || 'pa').trim().toLowerCase();
}

// Column order for CSV exports — keep in sync with the record shape built
// in POST /api/businesses.
const CSV_COLUMNS = [
  'category',
  'fileNumber',
  'name',
  'formerName',
  'nameType',
  'initialFilingDate',
  'status',
  'entityType',
  'formedIn',
  'address',
  'street',
  'city',
  'state',
  'zip',
  'registeredAgent',
  'searchedNumber',
  'savedAt',
];

/** RFC 4180 field escaping: quote when the value contains , " or newlines. */
function csvField(value) {
  const s = value == null ? '' : String(value);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/**
 * Distinct top-level keys across the `raw` payloads of the matching records,
 * sorted for a stable column order. Returns [] when no record carries a `raw`
 * object (i.e. for states that only use the standard columns).
 */
async function collectRawKeys(filter) {
  const rows = await businesses
    .aggregate([
      { $match: { ...filter, raw: { $type: 'object' } } },
      { $project: { k: { $objectToArray: '$raw' } } },
      { $unwind: '$k' },
      { $group: { _id: '$k.k' } },
      { $sort: { _id: 1 } },
    ])
    .toArray();
  return rows.map((r) => r._id);
}

/** One raw field as a flat CSV cell; objects/arrays are JSON-encoded. */
function rawCell(raw, key) {
  if (!raw || typeof raw !== 'object') return '';
  const v = raw[key];
  if (v == null) return '';
  return typeof v === 'object' ? JSON.stringify(v) : v;
}

// ---------- auth ----------

function bearerToken(req) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers['authorization'] || '');
  return m ? m[1].trim() : '';
}
function isAuthed(req) {
  return sessions.has(bearerToken(req));
}

// ---------- shared query filter (dashboard list / export / disable) ----------

const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
const isoStart = (d) => (isDate(d) ? `${d}T00:00:00.000Z` : String(d));
const isoEnd = (d) => (isDate(d) ? `${d}T23:59:59.999Z` : String(d));
const BIG = 9999999999999; // larger than any real file/searched number → excludes non-numeric from <=

/**
 * Builds a Mongo filter from dashboard params (query object or POST body):
 *   category, status ('live'|'disabled'|'all'), from, to (savedAt, YYYY-MM-DD),
 *   search (name/fileNumber/searchedNumber), and an optional threshold
 *   (field 'fileNumber'|'searchedNumber', maxValue, compare 'numeric'|'text').
 */
function buildFilter(s) {
  const f = {};
  if (s.category) f.category = normalizeCategory(s.category);
  if (s.status === 'live') f.disabled = { $ne: true };
  else if (s.status === 'disabled') f.disabled = true;

  const from = s.from ? isoStart(s.from) : null;
  const to = s.to ? isoEnd(s.to) : null;
  if (from || to) {
    f.savedAt = {};
    if (from) f.savedAt.$gte = from;
    if (to) f.savedAt.$lte = to;
  }

  if (s.search) {
    const rx = { $regex: String(s.search).trim(), $options: 'i' };
    f.$or = [{ name: rx }, { fileNumber: rx }, { searchedNumber: rx }];
  }

  if (s.maxValue != null && s.maxValue !== '') {
    const field = s.field === 'searchedNumber' ? 'searchedNumber' : 'fileNumber';
    if (s.compare === 'text') {
      f[field] = { ...(f[field] || {}), $lte: String(s.maxValue) };
    } else {
      f.$expr = {
        $lte: [
          { $convert: { input: `$${field}`, to: 'long', onError: BIG, onNull: BIG } },
          Number(s.maxValue),
        ],
      };
    }
  }
  return f;
}

/** Streams matching records as CSV (standard columns + flattened raw.* keys). */
async function streamCsv(res, filter, labelCategory) {
  const count = await businesses.countDocuments(filter);
  const rawKeys = await collectRawKeys(filter);
  const columns = CSV_COLUMNS.concat(rawKeys.map((k) => `raw.${k}`));
  const stamp = new Date().toISOString().slice(0, 10);
  const filename = `${labelCategory || 'all'}-businesses-${stamp}.csv`;
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'X-Record-Count': String(count),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Expose-Headers': 'X-Record-Count, Content-Disposition',
  });
  res.write('﻿' + columns.map(csvField).join(',') + '\r\n');
  const cursor = businesses.find(filter, { projection: { _id: 0 } }).sort({ category: 1, fileNumber: 1 });
  for await (const doc of cursor) {
    const standard = CSV_COLUMNS.map((col) => csvField(doc[col]));
    const extra = rawKeys.map((k) => csvField(rawCell(doc.raw, k)));
    res.write(standard.concat(extra).join(',') + '\r\n');
  }
  return res.end();
}

// ---------- static dashboard (SPA) ----------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

function serveStatic(req, res, url) {
  const sendFile = (filePath, status = 200) =>
    fs.readFile(filePath, (err, data) => {
      if (err) return sendSpaFallback(res);
      res.writeHead(status, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
      res.end(data);
    });
  const sendSpaFallback = (r) =>
    fs.readFile(path.join(DIST_DIR, 'index.html'), (e, html) => {
      if (e) {
        r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return r.end(
          '<!doctype html><meta charset="utf-8"><title>Dashboard not built</title>' +
            '<body style="font:16px system-ui;padding:40px;max-width:640px;margin:auto">' +
            '<h1>Dashboard not built yet</h1><p>Run <code>npm install &amp;&amp; npm run build</code> in ' +
            '<code>dashboard/</code>, then reload. The API is up at <code>/api/health</code>.</p>'
        );
      }
      r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      r.end(html);
    });

  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.normalize(path.join(DIST_DIR, rel));
  if (!filePath.startsWith(DIST_DIR)) return sendSpaFallback(res); // block path traversal
  if (path.extname(filePath)) return sendFile(filePath);
  return sendSpaFallback(res); // extensionless → SPA route
}

// ---------- routes ----------

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const route = `${req.method} ${url.pathname}`;

  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    });
    return res.end();
  }

  // ---------- dashboard: auth ----------

  if (route === 'POST /api/login') {
    let body;
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      return sendJson(res, 400, { error: 'Invalid JSON body' });
    }
    if (String(body.username) === ADMIN_USER && String(body.password) === ADMIN_PASS) {
      const token = crypto.randomBytes(24).toString('hex');
      sessions.add(token);
      return sendJson(res, 200, { ok: true, token, user: ADMIN_USER });
    }
    return sendJson(res, 401, { ok: false, error: 'Invalid username or password' });
  }

  if (route === 'POST /api/logout') {
    sessions.delete(bearerToken(req));
    return sendJson(res, 200, { ok: true });
  }

  // ---------- dashboard: admin (auth required) ----------

  if (url.pathname.startsWith('/api/admin/')) {
    if (!isAuthed(req)) return sendJson(res, 401, { error: 'Unauthorized' });

    if (route === 'GET /api/admin/summary') {
      const agg = await businesses
        .aggregate([
          {
            $group: {
              _id: '$category',
              total: { $sum: 1 },
              disabled: { $sum: { $cond: [{ $eq: ['$disabled', true] }, 1, 0] } },
              firstSavedAt: { $min: '$savedAt' },
              lastSavedAt: { $max: '$savedAt' },
            },
          },
          { $sort: { _id: 1 } },
        ])
        .toArray();
      const categories = agg.map((c) => ({
        category: c._id || 'unknown',
        total: c.total,
        disabled: c.disabled,
        live: c.total - c.disabled,
        firstSavedAt: c.firstSavedAt || null,
        lastSavedAt: c.lastSavedAt || null,
      }));
      const totals = categories.reduce(
        (a, c) => ({ total: a.total + c.total, live: a.live + c.live, disabled: a.disabled + c.disabled }),
        { total: 0, live: 0, disabled: 0 }
      );

      // Highest number reached per category, split by SERIES (the non-digit
      // prefix). Montana runs three series (C/D/E) that advance independently,
      // and California's numbers are "B"+11 digits, so a single max per
      // category would hide a stalled series. Ordering is numeric on the digit
      // tail: widths differ (mo 7, pa/mt 8, ma/tx 9-10, ca 11) so a string max
      // would be wrong. Falls back to fileNumber for AL/IN, which store no
      // searchedNumber.
      const progressAgg = await businesses
        .aggregate([
          {
            $project: {
              category: 1,
              savedAt: 1,
              src: {
                $let: {
                  vars: { sn: { $ifNull: ['$searchedNumber', ''] } },
                  in: { $cond: [{ $eq: ['$$sn', ''] }, { $ifNull: ['$fileNumber', ''] }, '$$sn'] },
                },
              },
            },
          },
          { $match: { src: { $nin: ['', null] } } },
          {
            $project: {
              category: 1,
              savedAt: 1,
              src: 1,
              series: {
                $ifNull: [
                  { $getField: { field: 'match', input: { $regexFind: { input: '$src', regex: /^[^0-9]*/ } } } },
                  '',
                ],
              },
              num: {
                $convert: {
                  input: {
                    $getField: { field: 'match', input: { $regexFind: { input: '$src', regex: /[0-9]+/ } } },
                  },
                  to: 'long',
                  onError: null,
                  onNull: null,
                },
              },
            },
          },
          { $match: { num: { $ne: null } } },
          { $sort: { num: -1 } },
          {
            $group: {
              _id: { category: '$category', series: '$series' },
              biggest: { $first: '$src' },
              records: { $sum: 1 },
              lastSavedAt: { $max: '$savedAt' },
            },
          },
          { $sort: { '_id.category': 1, '_id.series': 1 } },
        ])
        .toArray();
      const progress = progressAgg.map((p) => ({
        category: p._id.category || 'unknown',
        series: p._id.series || '',
        biggest: p.biggest,
        records: p.records,
        lastSavedAt: p.lastSavedAt || null,
      }));

      return sendJson(res, 200, { ok: true, categories, totals, progress });
    }

    if (route === 'GET /api/admin/businesses') {
      const p = Object.fromEntries(url.searchParams);
      const filter = buildFilter(p);
      const limit = Math.min(Number(p.limit) || 100, 5000);
      const skip = Math.max(Number(p.skip) || 0, 0);
      const dir = p.dir === 'asc' ? 1 : -1;

      // searchedNumber needs NUMERIC ordering, not lexicographic: the values mix
      // widths and prefixes across states (mo 7 digits, pa/mt 8, ma/tx 9, tx also
      // 10, ca "B"+11, mt "C"/"D"/"E"+7). As plain strings "806792006" sorts after
      // "99999999" and "B2026..." lands between digits. So split each value into
      // its non-digit prefix (the series) + the numeric tail, and sort by
      // (prefix, number). Records with no searchedNumber sort last.
      // searchedNumber AND fileNumber both need numeric ordering (see below).
      if (p.sort === 'searchedNumber' || p.sort === 'fileNumber') {
        const numField = p.sort;
        const pipeline = [
          { $match: filter },
          { $project: { _id: 0 } },
          {
            $addFields: {
              _sn: { $ifNull: ['$' + numField, ''] },
            },
          },
          {
            $addFields: {
              _snPrefix: {
                $ifNull: [{ $getField: { field: 'match', input: { $regexFind: { input: '$_sn', regex: /^[^0-9]*/ } } } }, ''],
              },
              _snNum: {
                $convert: {
                  input: {
                    $getField: { field: 'match', input: { $regexFind: { input: '$_sn', regex: /[0-9]+/ } } },
                  },
                  to: 'long',
                  onError: null,
                  onNull: null,
                },
              },
            },
          },
          // missing/unparseable values always last, whichever direction is chosen
          { $addFields: { _snMissing: { $cond: [{ $eq: ['$_snNum', null] }, 1, 0] } } },
          // NB: no `fileNumber: 1` tiebreaker here - when sorting BY fileNumber
          // that duplicate key would overwrite the real sort key in the object
          // literal and silently turn desc into asc. _snPrefix/_snNum already
          // order fully; category keeps ties stable across states.
          { $sort: { _snMissing: 1, _snPrefix: dir, _snNum: dir, category: 1 } },
          { $skip: skip },
          { $limit: limit },
          { $project: { _sn: 0, _snPrefix: 0, _snNum: 0, _snMissing: 0 } },
        ];
        const [count, rows] = await Promise.all([
          businesses.countDocuments(filter),
          businesses.aggregate(pipeline, { allowDiskUse: true }).toArray(),
        ]);
        return sendJson(res, 200, { ok: true, count, returned: rows.length, skip, limit, rows });
      }

      const sortField = ['savedAt', 'name', 'category'].includes(p.sort) ? p.sort : 'savedAt';
      // Build the spec as entries so a tiebreaker can never collide with (and
      // silently overwrite) the chosen sort field - that bug made every
      // descending fileNumber sort come back ascending.
      const sortSpec = { [sortField]: dir };
      if (sortField !== 'fileNumber') sortSpec.fileNumber = 1;
      const [count, rows] = await Promise.all([
        businesses.countDocuments(filter),
        businesses
          .find(filter, { projection: { _id: 0 } })
          .sort(sortSpec)
          .skip(skip)
          .limit(limit)
          .toArray(),
      ]);
      return sendJson(res, 200, { ok: true, count, returned: rows.length, skip, limit, rows });
    }

    if (route === 'GET /api/admin/export') {
      const p = Object.fromEntries(url.searchParams);
      return streamCsv(res, buildFilter(p), p.category ? normalizeCategory(p.category) : '');
    }

    if (route === 'POST /api/admin/action') {
      let body;
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body' });
      }
      const action = body.action === 'enable' ? 'enable' : 'disable';
      const filter = buildFilter(body);
      // Guard: refuse an unbounded write unless the caller explicitly opts in.
      const bounded =
        filter.category || filter.savedAt || filter.$or || filter.$expr ||
        filter.fileNumber || filter.searchedNumber || filter.disabled;
      if (!bounded && !body.confirmAll) {
        return sendJson(res, 400, { error: 'Refusing to modify every record; set confirmAll:true to proceed.' });
      }
      const result = await businesses.updateMany(filter, { $set: { disabled: action === 'disable' } });
      return sendJson(res, 200, {
        ok: true,
        action,
        matched: result.matchedCount,
        modified: result.modifiedCount,
      });
    }

    return sendJson(res, 404, { error: 'Not found' });
  }

  if (route === 'GET /api/health') {
    const total = await businesses.estimatedDocumentCount();
    const byCategory = await businesses
      .aggregate([{ $group: { _id: '$category', count: { $sum: 1 } } }])
      .toArray();
    const categories = Object.fromEntries(byCategory.map((c) => [c._id || 'unknown', c.count]));
    return sendJson(res, 200, { ok: true, records: total, categories, time: new Date().toISOString() });
  }

  // Resume point for an extension: the highest number it has already searched,
  // per SERIES (the non-digit prefix - Montana runs C/D/E independently and
  // California's numbers are "B"+digits). Ordering is numeric on the digit tail
  // because widths differ across states, so a string max would be wrong.
  // No auth: the extensions call this the same way they POST their results.
  if (route === 'GET /api/next-number') {
    const category = normalizeCategory(url.searchParams.get('category') || '');
    if (!category) return sendJson(res, 400, { ok: false, error: 'category is required' });
    const wantSeries = url.searchParams.get('series');
    const rows = await businesses
      .aggregate([
        { $match: { category } },
        {
          $project: {
            src: {
              $let: {
                vars: { sn: { $ifNull: ['$searchedNumber', ''] } },
                in: { $cond: [{ $eq: ['$$sn', ''] }, { $ifNull: ['$fileNumber', ''] }, '$$sn'] },
              },
            },
          },
        },
        { $match: { src: { $nin: ['', null] } } },
        {
          $project: {
            src: 1,
            series: {
              $ifNull: [
                { $getField: { field: 'match', input: { $regexFind: { input: '$src', regex: /^[^0-9]*/ } } } },
                '',
              ],
            },
            num: {
              $convert: {
                input: { $getField: { field: 'match', input: { $regexFind: { input: '$src', regex: /[0-9]+/ } } } },
                to: 'long',
                onError: null,
                onNull: null,
              },
            },
          },
        },
        { $match: { num: { $ne: null } } },
        { $sort: { num: -1 } },
        { $group: { _id: '$series', biggest: { $first: '$src' }, biggestNum: { $first: '$num' }, records: { $sum: 1 } } },
        { $sort: { records: -1 } },
      ])
      .toArray();
    const series = rows.map((r) => ({
      series: r._id || '',
      biggest: r.biggest,
      // What the extension should search next: one past the highest seen. The
      // digit width is preserved so zero-padded formats keep their shape.
      next: (() => {
        const m = /^([^0-9]*)([0-9]+)$/.exec(String(r.biggest));
        if (!m) return null;
        const bumped = String(BigInt(m[2]) + 1n);
        return m[1] + bumped.padStart(m[2].length, '0');
      })(),
      nextNumber: Number(r.biggestNum) + 1,
      records: r.records,
    }));
    const picked = wantSeries != null ? series.find((x) => x.series === wantSeries) || null : series[0] || null;
    return sendJson(res, 200, { ok: true, category, series, next: picked });
  }

  // Is this record already stored (live OR archived)? Lets an extension skip a
  // business before spending a request on the state site. No auth, like the
  // other extension routes.
  if (route === 'GET /api/exists') {
    const category = normalizeCategory(url.searchParams.get('category') || '');
    const fileNumber = String(url.searchParams.get('fileNumber') || '').trim();
    if (!category || !fileNumber) {
      return sendJson(res, 400, { ok: false, error: 'category and fileNumber are required' });
    }
    const doc = await businesses.findOne(
      { category, fileNumber },
      { projection: { _id: 0, name: 1, disabled: 1 } }
    );
    return sendJson(res, 200, {
      ok: true,
      exists: !!doc,
      archived: !!(doc && doc.disabled),
      name: doc ? doc.name || '' : '',
    });
  }

  if (route === 'GET /api/businesses') {
    const limit = Math.min(Number(url.searchParams.get('limit')) || 1000, 10000);
    const skip = Math.max(Number(url.searchParams.get('skip')) || 0, 0);
    // Skip records that were archived ("disabled") — only live data is listed,
    // unless ?includeDisabled=1 is passed.
    const filter = url.searchParams.get('includeDisabled') === '1' ? {} : { disabled: { $ne: true } };
    if (url.searchParams.get('category')) {
      filter.category = normalizeCategory(url.searchParams.get('category'));
    }
    const [count, records] = await Promise.all([
      businesses.countDocuments(filter),
      businesses
        .find(filter, { projection: { _id: 0 } })
        .sort({ category: 1, fileNumber: 1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
    ]);
    return sendJson(res, 200, { count, returned: records.length, skip, limit, businesses: records });
  }

  if (route === 'GET /api/businesses/export') {
    // Archived ("disabled") records are excluded so an export only carries live
    // data. Pass ?includeDisabled=1 to export everything regardless.
    const filter = url.searchParams.get('includeDisabled') === '1' ? {} : { disabled: { $ne: true } };
    if (url.searchParams.get('category')) {
      filter.category = normalizeCategory(url.searchParams.get('category'));
    }
    const count = await businesses.countDocuments(filter);
    // State-specific fields that don't map to a standard column are kept in
    // `raw` (e.g. TX's feiNumber/sosFileNumber/taxId, MT's AR due date). Pull
    // the distinct raw keys for this export so every one becomes its own
    // column \u2014 nothing scraped is lost in the CSV. Prefixed with `raw.` so a
    // raw key can never collide with a standard column.
    const rawKeys = await collectRawKeys(filter);
    const columns = CSV_COLUMNS.concat(rawKeys.map((k) => `raw.${k}`));
    const stamp = new Date().toISOString().slice(0, 10);
    const filename = `${filter.category || 'all'}-businesses-${stamp}.csv`;
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'X-Record-Count': String(count),
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Expose-Headers': 'X-Record-Count, Content-Disposition',
    });
    // UTF-8 BOM so Excel detects the encoding correctly.
    res.write('\uFEFF' + columns.map(csvField).join(',') + '\r\n');
    const cursor = businesses
      .find(filter, { projection: { _id: 0 } })
      .sort({ category: 1, fileNumber: 1 });
    for await (const doc of cursor) {
      const standard = CSV_COLUMNS.map((col) => csvField(doc[col]));
      const extra = rawKeys.map((k) => csvField(rawCell(doc.raw, k)));
      res.write(standard.concat(extra).join(',') + '\r\n');
    }
    console.log(
      `[export] ${filter.category || 'all'}: ${count} records, ` +
        `${rawKeys.length} raw column(s) as ${filename}`
    );
    return res.end();
  }

  if (route === 'POST /api/businesses') {
    let body;
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      return sendJson(res, 400, { error: 'Invalid JSON body' });
    }

    const validationError = validateBusiness(body);
    if (validationError) {
      return sendJson(res, 400, { error: validationError });
    }

    const category = normalizeCategory(body.category);
    const existing = await businesses.findOne(
      { category, fileNumber: body.fileNumber },
      { projection: { _id: 0 } }
    );
    // A name is "bad" when the scraper couldn't parse it (empty or the
    // "(name not parsed)" placeholder saved by an earlier/older run).
    const badName = (n) => !n || /^\(name not parsed\)$/i.test(String(n).trim());

    // An ARCHIVED (disabled) record is final: a re-scrape must never bring it
    // back. Archiving is how exported data is retired ("keep old data but export
    // only new"), so re-running an extension over old ground would otherwise
    // silently refill the live set and re-send records the client already has.
    // Skip it and leave the stored copy — and its disabled flag — untouched.
    if (existing && existing.disabled) {
      console.log(`[skip] archived ${category}/${body.fileNumber} (${existing.name}) — not reactivated`);
      return sendJson(res, 200, {
        saved: false,
        duplicate: true,
        archived: true,
        reactivated: false,
        business: existing,
      });
    }

    // A LIVE existing record is normally a duplicate → skip. EXCEPTION: if the
    // stored record has no real name but this scrape DOES, fall through and
    // overwrite it with the fresh (complete) data — so re-running self-heals
    // records saved incomplete before.
    if (existing && !(badName(existing.name) && !badName(body.name))) {
      console.log(`[skip] duplicate ${category}/${body.fileNumber} (${existing.name})`);
      return sendJson(res, 200, { saved: false, duplicate: true, business: existing });
    }

    const record = {
      category,
      fileNumber: body.fileNumber,
      name: body.name || '',
      formerName: body.formerName || '',
      nameType: body.nameType || '',
      initialFilingDate: body.initialFilingDate || '',
      status: body.status || '',
      entityType: body.entityType || '',
      formedIn: body.formedIn || '',
      address: body.address || '',
      street: body.street || '',
      city: body.city || '',
      state: body.state || '',
      zip: body.zip || '',
      registeredAgent: body.registeredAgent || '',
      searchedNumber: body.searchedNumber || '',
      source: 'extension',
      savedAt: new Date().toISOString(),
      // Optional: the full source payload (e.g. TX's franchise-tax record),
      // preserved verbatim so state-specific fields that don't map to the
      // standard columns above are never lost. Other extensions omit it.
      ...(body.raw && typeof body.raw === 'object' ? { raw: body.raw } : {}),
    };

    if (existing) {
      // Only reachable for a LIVE record whose stored name was bad and whose
      // fresh scrape has a real one (archived records returned above). Heal it.
      await businesses.replaceOne({ category, fileNumber: body.fileNumber }, { ...record });
      console.log(`[heal] ${category}/${record.fileNumber} name="${record.name}"`);
      return sendJson(res, 201, { saved: true, duplicate: false, reactivated: false, updated: true, business: record });
    }

    try {
      await businesses.insertOne({ ...record });
    } catch (err) {
      if (err.code === 11000) {
        // Unique-index race: another request saved it first.
        return sendJson(res, 200, { saved: false, duplicate: true, business: record });
      }
      throw err;
    }
    const count = await businesses.estimatedDocumentCount();
    console.log(`[save] ${category}/${record.fileNumber} name="${record.name}" (total: ${count})`);
    return sendJson(res, 201, { saved: true, duplicate: false, business: record });
  }

  // Unknown API path → JSON 404; anything else → the dashboard SPA.
  if (url.pathname.startsWith('/api/')) {
    return sendJson(res, 404, { error: 'Not found' });
  }
  return serveStatic(req, res, url);
}

// ---------- startup ----------

async function main() {
  const client = new MongoClient(MONGO_URL);
  await client.connect();
  const db = client.db(MONGO_DB);
  businesses = db.collection(COLLECTION);
  // Records without a category predate multi-state support — they are PA.
  await businesses.updateMany({ category: { $exists: false } }, { $set: { category: 'pa' } });
  // Replace the old single-field unique index with a per-category one.
  await businesses.dropIndex('fileNumber_1').catch(() => {});
  await businesses.createIndex({ category: 1, fileNumber: 1 }, { unique: true });

  // Weekday export email to the client — 8:30 AM US Eastern (DST-aware), Mon–Fri only.
  // Auto-disable after send is ON (emailed records are archived once delivered).
  cron.schedule(
    '30 8 * * 1-5',
    async () => {
      try {
        const r = await sendDailyExport(businesses, { disableAfterSend: true });
        console.log(`[mail] daily export sent to ${r.to} (${r.date}) id=${r.messageId} ` +
          r.summary.map((s) => `${s.category}:${s.records}`).join(' ') +
          (r.disableAfterSend ? ` — archived ${r.disabledCount} records (savedAt <= ${r.cutoff})` : ' — not archived'));
      } catch (err) {
        console.error('[mail] daily export failed:', err.message);
      }
    },
    { timezone: 'America/New_York' }
  );

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      console.error('Unhandled error:', err);
      sendJson(res, 500, { error: 'Internal server error' });
    });
  });

  server.listen(PORT, HOST, async () => {
    const count = await businesses.estimatedDocumentCount();
    console.log(`PA Business Search backend running at http://${HOST}:${PORT}`);
    console.log(`MongoDB: ${MONGO_URL}/${MONGO_DB}.${COLLECTION} (${count} records)`);
  });
}

main().catch((err) => {
  console.error('Failed to start:', err);
  process.exit(1);
});
