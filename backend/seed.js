/**
 * Seed the MongoDB `businesses` collection from a semicolon-separated
 * export file.
 *
 * Line format:
 *   docid;NAME;ADDRESS;;CITY;STATE;ZIP;url;;
 *   (MA exports have a trailing comma on the city: "ROCKLAND,";
 *    OH exports carry the filing date YYYY-MM-DD instead of a url)
 *
 * Records are deduplicated by (category, fileNumber) — lines that already
 * exist in the database are skipped, so re-running is safe.
 *
 * Usage:  node seed.js [path/to/file.txt] [category]
 *   e.g.  node seed.js data/pa-2026-06-08.txt pa
 *         node seed.js data/ma-2026-06-08.txt ma
 */

const fs = require('fs');
const path = require('path');
const { MongoClient } = require('mongodb');

const MONGO_URL = process.env.MONGO_URL || 'mongodb://127.0.0.1:27017';
const MONGO_DB = process.env.MONGO_DB || 'pa_business_search';
const COLLECTION = 'businesses';

const STATE_NAMES = {
  PA: 'PENNSYLVANIA',
  MA: 'MASSACHUSETTS',
  MO: 'MISSOURI',
  IN: 'INDIANA',
  AL: 'ALABAMA',
  OH: 'OHIO',
  IL: 'ILLINOIS',
};

const file = process.argv[2] || path.join(__dirname, 'data', 'pa-2026-06-08.txt');
const category = (process.argv[3] || path.basename(file).slice(0, 2)).toLowerCase();

function parseLine(line) {
  const parts = line.split(';');
  if (parts.length < 7) return null;

  // PA/MA ids are all digits; MO charter numbers have a letter prefix (LC0…).
  const fileNumber = parts[0].trim().toUpperCase();
  if (!/^[A-Z]{0,4}\d+$/.test(fileNumber)) return null;

  const name = parts[1].trim();
  const street = parts[2].replace(/\s+/g, ' ').trim();
  const street2 = parts[3].replace(/\s+/g, ' ').trim();
  const city = parts[4].trim().replace(/,$/, '');
  const state = parts[5].trim();
  const zip = parts[6].trim();
  // 8th column: PA/MA/MO/IN/AL exports carry a source URL; OH exports carry
  // the filing date (YYYY-MM-DD).
  const extra = (parts[7] || '').trim();
  const isDate = /^\d{4}-\d{2}-\d{2}$/.test(extra);
  const sourceUrl = isDate ? '' : extra;
  const initialFilingDate = isDate ? extra : '';

  const address = [street, street2, [city, state].filter(Boolean).join(', '), zip]
    .filter(Boolean)
    .join(', ')
    .replace(/\s+,/g, ',');

  return {
    category,
    fileNumber,
    name,
    formerName: '',
    initialFilingDate,
    status: '',
    entityType: '',
    formedIn: STATE_NAMES[state] || state,
    address,
    city,
    state,
    zip,
    sourceUrl,
    searchedNumber: '',
    source: 'seed:' + path.basename(file),
    savedAt: new Date().toISOString(),
  };
}

async function main() {
  if (!fs.existsSync(file)) {
    console.error(`Seed file not found: ${file}`);
    process.exit(1);
  }
  if (!/^[a-z]{2,20}$/.test(category)) {
    console.error(`Invalid category "${category}" — pass it as the second argument.`);
    process.exit(1);
  }

  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const records = [];
  let skippedLines = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    const record = parseLine(line);
    if (record) records.push(record);
    else skippedLines++;
  }
  console.log(`Parsed ${records.length} records from ${file} (category: ${category})` +
    (skippedLines ? ` (${skippedLines} unparseable lines skipped)` : ''));

  const client = new MongoClient(MONGO_URL);
  await client.connect();
  const col = client.db(MONGO_DB).collection(COLLECTION);
  await col.createIndex({ category: 1, fileNumber: 1 }, { unique: true });

  let inserted = 0;
  let duplicates = 0;
  // Insert in bulk, ignoring duplicate-key errors so existing records are kept.
  const CHUNK = 500;
  for (let i = 0; i < records.length; i += CHUNK) {
    const chunk = records.slice(i, i + CHUNK);
    try {
      const result = await col.insertMany(chunk, { ordered: false });
      inserted += result.insertedCount;
    } catch (err) {
      if (err.code === 11000 || (err.writeErrors && err.writeErrors.every((e) => e.code === 11000))) {
        inserted += err.result?.insertedCount ?? 0;
        duplicates += chunk.length - (err.result?.insertedCount ?? 0);
      } else {
        throw err;
      }
    }
  }

  const total = await col.countDocuments();
  const inCategory = await col.countDocuments({ category });
  console.log(`Inserted: ${inserted}, already existed: ${duplicates}, ` +
    `total in "${category}": ${inCategory}, total in DB: ${total}`);
  await client.close();
}

main().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
