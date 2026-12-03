/**
 * Daily export mailer.
 *
 * Builds one CSV per category (same columns as GET /api/businesses/export,
 * LIVE records only) and emails them as attachments to the client. Scheduled
 * from server.js (8:30 PM America/New_York) and runnable one-off via send-now.js.
 *
 * SMTP + recipient config comes from env (set in the systemd unit):
 *   SMTP_HOST (default smtp.gmail.com), SMTP_PORT (default 587),
 *   SMTP_USER, SMTP_PASS, MAIL_FROM (default = SMTP_USER),
 *   MAIL_TO (default largefullmoon@gmail.com),
 *   MAIL_CATEGORIES (default 'oh,mo,tn,ma,tx,mt,id,pa,ca').
 */

const nodemailer = require('nodemailer');

const CFG = {
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: Number(process.env.SMTP_PORT) || 587,
  user: process.env.SMTP_USER || '',
  pass: (process.env.SMTP_PASS || '').replace(/\s+/g, ''), // Gmail app passwords display with spaces
  from: process.env.MAIL_FROM || process.env.SMTP_USER || '',
  to: process.env.MAIL_TO || 'largefullmoon@gmail.com',
  categories: (process.env.MAIL_CATEGORIES || 'oh,mo,tn,ma,tx,mt,id,pa,ca')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
};

// ---- CSV (mirrors the export format in server.js) ----

const CSV_COLUMNS = [
  'category', 'fileNumber', 'name', 'formerName', 'nameType', 'initialFilingDate',
  'status', 'entityType', 'formedIn', 'address', 'street', 'city', 'state', 'zip',
  'registeredAgent', 'searchedNumber', 'savedAt',
];

function csvField(value) {
  const s = value == null ? '' : String(value);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

async function collectRawKeys(businesses, filter) {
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

function rawCell(raw, key) {
  if (!raw || typeof raw !== 'object') return '';
  const v = raw[key];
  if (v == null) return '';
  return typeof v === 'object' ? JSON.stringify(v) : v;
}

/**
 * One-off per-category send caps ("hold back anything above this number, but
 * only for the named date"). Each entry is keyed by category and carries the
 * highest searchedNumber that may be sent plus the date (YYYY-MM-DD, US
 * Eastern - the schedule's timezone) it applies to. On any LATER date the entry
 * is ignored and the held records go out normally, so this expires by itself
 * and needs no cleanup.
 *
 * The held records stay LIVE in the database; they are only skipped by this
 * one send. Because the post-send archiving also honours the cap, they are not
 * archived either, so tomorrow's export picks them up.
 */
const SEND_CAPS = {
  // Client (2026-09-17): send CA only up to B20260416347 today; from
  // B20260416348 onward waits for tomorrow.
  ca: { maxNumber: 20260416347, onlyOnDate: '2026-09-17' },
};

/** Today's date in US Eastern as YYYY-MM-DD (matches the cron's timezone). */
function easternDate(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

/** Numeric tail of a searchedNumber ("B20260416348" -> 20260416348), or null. */
function numericTail(value) {
  const m = /[0-9]+/.exec(String(value == null ? '' : value));
  return m ? Number(m[0]) : null;
}

/**
 * The active cap for a category today, or null. Exported for the send path so
 * the CSV and the post-send archiving apply exactly the same rule.
 */
function activeCap(category, today = easternDate()) {
  const cap = SEND_CAPS[category];
  if (!cap) return null;
  if (cap.onlyOnDate && cap.onlyOnDate !== today) return null;
  return cap;
}

/** True when this record must be held back from today's send. */
function isHeldBack(doc, cap) {
  if (!cap) return false;
  const n = numericTail(doc.searchedNumber);
  // A record with no parseable number is never held (we cannot compare it).
  return n !== null && n > cap.maxNumber;
}

/** Full CSV (string, with UTF-8 BOM) of LIVE records for one category. */
async function buildCsv(businesses, category) {
  const filter = { category, disabled: { $ne: true } };
  const cap = activeCap(category);
  const rawKeys = await collectRawKeys(businesses, filter);
  const columns = CSV_COLUMNS.concat(rawKeys.map((k) => `raw.${k}`));
  let out = '﻿' + columns.map(csvField).join(',') + '\r\n';
  let count = 0;
  const cursor = businesses.find(filter, { projection: { _id: 0 } }).sort({ category: 1, fileNumber: 1 });
  let held = 0;
  for await (const doc of cursor) {
    if (isHeldBack(doc, cap)) { held += 1; continue; }
    const standard = CSV_COLUMNS.map((c) => csvField(doc[c]));
    const extra = rawKeys.map((k) => csvField(rawCell(doc.raw, k)));
    out += standard.concat(extra).join(',') + '\r\n';
    count += 1;
  }
  return { csv: out, count };
}

/**
 * One-off messages placed at the top of the email body, keyed by the US
 * Eastern send date. Only the send on that date includes it.
 */
const DAILY_NOTES = {
  '2026-11-16':
    'Hello Chad and Matt,\n\n' +
    'My WhatsApp account was unexpectedly frozen. I expect it to be restored by tomorrow, so I would appreciate your patience until then. ' +
    'If anything urgent comes up in the meantime, please reply to this email.\n\n' +
    'Also, please note that access to the Montana (MT) site has been blocked on my side. I will look into it today and expect to have it resolved by tomorrow.\n\n' +
    'Thank you for your understanding.\n\n' +
    'Best regards,\n' +
    'Iaroslav\n',
};

/** Today's date as YYYY-MM-DD in US Eastern time (for filenames/subject). */
function easternDate() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
}

function makeTransport() {
  if (!CFG.user || !CFG.pass) {
    throw new Error('SMTP not configured (set SMTP_USER and SMTP_PASS)');
  }
  return nodemailer.createTransport({
    host: CFG.host,
    port: CFG.port,
    secure: CFG.port === 465, // 465 = implicit TLS; 587 = STARTTLS
    requireTLS: CFG.port === 587,
    auth: { user: CFG.user, pass: CFG.pass },
  });
}

/**
 * Builds a CSV per configured category and emails them (one message, one
 * attachment each) to MAIL_TO. Returns a summary object.
 *
 * opts.disableAfterSend (default false): once the message is accepted by the
 * SMTP server, soft-archive (disabled:true) exactly the records that were
 * emailed — the emailed categories with savedAt <= the cutoff captured BEFORE
 * building the CSVs. Records scraped during/after the send keep their live
 * status, so nothing is archived without first being delivered.
 */
async function sendDailyExport(businesses, opts = {}) {
  const disableAfterSend = !!opts.disableAfterSend;
  const cutoff = new Date().toISOString(); // matches stored savedAt (ISO string)
  const date = easternDate();
  const attachments = [];
  const summary = [];
  for (const cat of CFG.categories) {
    const { csv, count } = await buildCsv(businesses, cat);
    attachments.push({
      filename: `${cat}-businesses-${date}.csv`,
      content: csv,
      contentType: 'text/csv; charset=utf-8',
    });
    summary.push({ category: cat, records: count });
  }

  const transport = makeTransport();
  const info = await transport.sendMail({
    from: CFG.from,
    to: CFG.to,
    subject: `Business Data Export — ${date}`,
    text:
      (DAILY_NOTES[date] ? DAILY_NOTES[date] + '\n' : '') +
      `Daily business data export for ${date} (US Eastern).\n\n` +
      `Attached CSVs (${CFG.categories.length}):\n` +
      summary.map((s) => `  • ${s.category}: ${s.records} records`).join('\n') +
      `\n`,
    attachments,
  });

  // Only archive after the server actually accepted the message.
  let disabledCount = 0;
  const delivered = Array.isArray(info.accepted) && info.accepted.length > 0;
  if (disableAfterSend && delivered) {
    // Archive exactly what was emailed. Categories under an active send cap are
    // handled separately so the records held back today are NOT archived - they
    // must still be live for tomorrow's export.
    const capped = CFG.categories.filter((c) => activeCap(c));
    const uncapped = CFG.categories.filter((c) => !activeCap(c));

    let modified = 0;
    if (uncapped.length) {
      const r = await businesses.updateMany(
        { category: { $in: uncapped }, disabled: { $ne: true }, savedAt: { $lte: cutoff } },
        { $set: { disabled: true } }
      );
      modified += r.modifiedCount;
    }
    for (const category of capped) {
      const cap = activeCap(category);
      // Resolve ids numerically: searchedNumber widths/prefixes vary, so a
      // string comparison would archive the wrong rows.
      const ids = await businesses
        .aggregate([
          { $match: { category, disabled: { $ne: true }, savedAt: { $lte: cutoff } } },
          {
            $addFields: {
              _num: {
                $convert: {
                  input: {
                    $getField: {
                      field: 'match',
                      input: { $regexFind: { input: { $ifNull: ['$searchedNumber', ''] }, regex: /[0-9]+/ } },
                    },
                  },
                  to: 'long',
                  onError: null,
                  onNull: null,
                },
              },
            },
          },
          // null _num was never held back, so it was sent and should archive
          { $match: { $or: [{ _num: null }, { _num: { $lte: cap.maxNumber } }] } },
          { $project: { _id: 1 } },
        ])
        .toArray();
      if (ids.length) {
        const r = await businesses.updateMany(
          { _id: { $in: ids.map((d) => d._id) } },
          { $set: { disabled: true } }
        );
        modified += r.modifiedCount;
      }
    }
    disabledCount = modified;
  }

  return {
    date,
    to: CFG.to,
    messageId: info.messageId,
    accepted: info.accepted,
    summary,
    disableAfterSend,
    disabledCount,
    cutoff,
  };
}

module.exports = { sendDailyExport, easternDate, CFG };
