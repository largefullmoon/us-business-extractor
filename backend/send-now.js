/**
 * One-off: build and email the daily export right now, then exit.
 * Usage: node send-now.js [--disable]   (SMTP_* env must be set, same as the systemd unit)
 *   --disable : also archive (disabled:true) the emailed records after a successful send,
 *               like the scheduled weekday run. Omit it for safe test sends.
 */
const { MongoClient } = require('mongodb');
const { sendDailyExport } = require('./mailer');

const MONGO_URL = process.env.MONGO_URL || 'mongodb://127.0.0.1:27017';
const MONGO_DB = process.env.MONGO_DB || 'pa_business_search';
const disableAfterSend = process.argv.includes('--disable');

(async () => {
  const client = new MongoClient(MONGO_URL);
  await client.connect();
  const businesses = client.db(MONGO_DB).collection('businesses');
  const res = await sendDailyExport(businesses, { disableAfterSend });
  console.log('SENT ' + JSON.stringify(res, null, 2));
  await client.close();
  process.exit(0);
})().catch((err) => {
  console.error('SEND FAILED:', err.message);
  process.exit(1);
});
