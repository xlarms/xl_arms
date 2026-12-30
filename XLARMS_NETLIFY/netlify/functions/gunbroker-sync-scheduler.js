// gunbroker-sync-scheduler.js — daily GunBroker stock/order sync wake.
// Schedule in netlify.toml: daily 13:00 UTC (after the 06:00 UTC RSR
// import and 07:00 UTC full-index rebuild, so stock is fresh).
// Dry-run unless GB_ALLOW_WRITES=1 in Netlify env; secrets live in env
// only (see gunbroker-sync.js). Report goes to the function log —
// it contains no secrets or token.
const { runSync } = require('./gunbroker-sync');

exports.handler = async (event) => {
  const mode = process.env.GB_ALLOW_WRITES === '1' ? 'live' : 'dry-run';
  const report = await runSync({ mode, event });
  console.log('gunbroker-sync', JSON.stringify(report));
  return { statusCode: 200, body: JSON.stringify({ ok: report.ok, mode: report.mode }) };
};
