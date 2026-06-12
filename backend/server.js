/**
 * PA Business Search - Backend API
 *
 * Node.js HTTP server backed by MongoDB.
 * Stores scraped business records in the `businesses` collection,
 * deduplicated by (category, fileNumber) — categories: 'pa', 'ma', ...
 *
 * Run:  node server.js   (or: npm start)
 * Env:  PORT (default 4123), HOST (default 0.0.0.0),
 *       MONGO_URL (default mongodb://127.0.0.1:27017),
 *       MONGO_DB (default pa_business_search)
 */

const http = require('http');
const { MongoClient } = require('mongodb');

const PORT = process.env.PORT || 4123;
const HOST = process.env.HOST || '0.0.0.0';
const MONGO_URL = process.env.MONGO_URL || 'mongodb://127.0.0.1:27017';
const MONGO_DB = process.env.MONGO_DB || 'pa_business_search';
const COLLECTION = 'businesses';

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

// ---------- routes ----------

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const route = `${req.method} ${url.pathname}`;

  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }

  if (route === 'GET /api/health') {
    const total = await businesses.estimatedDocumentCount();
    const byCategory = await businesses
      .aggregate([{ $group: { _id: '$category', count: { $sum: 1 } } }])
      .toArray();
    const categories = Object.fromEntries(byCategory.map((c) => [c._id || 'unknown', c.count]));
    return sendJson(res, 200, { ok: true, records: total, categories, time: new Date().toISOString() });
  }

  if (route === 'GET /api/businesses') {
    const limit = Math.min(Number(url.searchParams.get('limit')) || 1000, 10000);
    const skip = Math.max(Number(url.searchParams.get('skip')) || 0, 0);
    const filter = {};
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
    if (existing) {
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
    };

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

  sendJson(res, 404, { error: 'Not found' });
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
