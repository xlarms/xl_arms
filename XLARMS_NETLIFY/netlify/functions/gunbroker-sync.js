// gunbroker-sync.js — XL Arms GunBroker stock/order auto-sync (2026-12-30).
//
// Why server-side: GunBroker's POST /Users/AccessToken needs the DevKey
// header AND the account password in one request. Muse's credential
// system allows only one surrogate credential per request, so Muse
// cannot mint the user token itself. This function can: Lorenzo sets
// the secrets as Netlify env vars himself; they never pass through
// chat, code, or logs, and are never returned in any response.
//
// Env vars (Netlify dashboard only, never in this file):
//   GB_DEVKEY       GunBroker DevKey for the environment in GB_ENV
//   GB_USERNAME     bozglo (production) / xlarms_test (sandbox)
//   GB_PASSWORD     that account's password
//   GB_SYNC_SECRET  trigger secret; HTTP callers send X-GB-Sync-Secret
//   GB_ENV          "sandbox" (default) or "production"
//   GB_ALLOW_WRITES "1" required before any write, on top of mode=live
//
// HTTP trigger (secret required, no secret -> 401, GB_SYNC_SECRET unset
// -> 401 for everyone):
//   GET /.netlify/functions/gunbroker-sync            dry-run report
//   GET /.netlify/functions/gunbroker-sync?mode=live  writes, only if
//                                                     GB_ALLOW_WRITES=1
// Scheduled runs: gunbroker-sync-scheduler.js (daily, netlify.toml)
// calls runSync() directly; live only when GB_ALLOW_WRITES=1.
//
// What a run does:
//   1. POST /v1/Users/AccessToken {Username, Password} + X-DevKey,
//      User-Agent XL-Arms-Inventory-Sync/bozglo/1.0 (registered with
//      GunBroker support, ticket 3141854). Token stays in memory.
//   2. GET /v1/ItemsSelling (current quantities), GET /v1/OrdersSold
//      (last week) for the report.
//   3. RSR stock from the same source checkout prices from: Netlify
//      Blobs store xl-arms-catalog, full-index-<letter>.json chunks
//      (rebuilt daily 07:00 UTC); fallback: static xlarms.us/data
//      chunks. Proposed GunBroker qty = min(3, floor(stock/pack_units)).
//   4. Live mode only: PUT /v1/Items/{itemID} {Quantity} when proposed
//      qty is positive and differs; DELETE /v1/Items/{itemID} ends a
//      listing whose RSR stock is 0 (Quantity must be positive per
//      GunBroker docs, so 0 cannot be PUT). Unknown stock = flag only,
//      never a write.
//   5. Returns a JSON report. No secrets, no token, ever.
//
// NOTE: Netlify egress IPs differ from the IP GunBroker whitelisted
// for Muse's VM. If runs return 403 "Unapproved User Parameter", ask
// GunBroker (api@gunbroker.com, ticket 3141854) to whitelist this
// User-Agent/DevKey for server-side calls.

const crypto = require('crypto');

const USER_AGENT = 'XL-Arms-Inventory-Sync/bozglo/1.0';
const CAP_QTY = 3;
// itemID -> RSR SKU map, verified by UPC 2026-12-30
// (~/workspace/custom-connectors/custom.gunbroker/listing-map.json).
// pack_units = catalog units consumed per GunBroker sale.
const LISTINGS = [
 {
  "itemID": 1231236632,
  "sku": "BRJ131M2CTP187F",
  "pack_units": 1,
  "title": "Beretta 1301 Tactical Mod 2 FDE 12ga"
 },
 {
  "itemID": 1231239576,
  "sku": "BRJ32CG11",
  "pack_units": 1,
  "title": "Beretta A300 Ultima Patrol 12ga"
 },
 {
  "itemID": 1231240042,
  "sku": "CAHG7882-N",
  "pack_units": 1,
  "title": "Canik METE MC9L 9mm"
 },
 {
  "itemID": 1231240290,
  "sku": "CAHG3774G-N",
  "pack_units": 1,
  "title": "Canik TP9SFX 9mm"
 },
 {
  "itemID": 1231240491,
  "sku": "SGM18-9-CSS-MS",
  "pack_units": 1,
  "title": "SIG M18 9mm"
 },
 {
  "itemID": 1231240703,
  "sku": "SG365X-9-BXR3P",
  "pack_units": 1,
  "title": "SIG P365X 9mm"
 },
 {
  "itemID": 1231241111,
  "sku": "GLP61950203",
  "pack_units": 1,
  "title": "Glock 19 Gen6 9mm"
 },
 {
  "itemID": 1231242896,
  "sku": "GLP61750203",
  "pack_units": 1,
  "title": "Glock 17 Gen6 9mm"
 },
 {
  "itemID": 1231245843,
  "sku": "GLUX4350201FR",
  "pack_units": 1,
  "title": "Glock 43X 9mm"
 },
 {
  "itemID": 1231257725,
  "sku": "GLUI4350201",
  "pack_units": 1,
  "title": "Glock 43 9mm"
 },
 {
  "itemID": 1231260125,
  "sku": "HSHS407K-X2",
  "pack_units": 1,
  "title": "Holosun 407K-X2"
 },
 {
  "itemID": 1231261149,
  "sku": "HSHS507C-X2",
  "pack_units": 1,
  "title": "Holosun 507C-X2"
 },
 {
  "itemID": 1231261429,
  "sku": "SGSOR5101",
  "pack_units": 1,
  "title": "SIG Romeo5 Gen2 Red Dot"
 },
 {
  "itemID": 1231261610,
  "sku": "SGSOR5102",
  "pack_units": 1,
  "title": "SIG Romeo5 Gen2 Green Dot"
 },
 {
  "itemID": 1231262237,
  "sku": "MGGL47487",
  "pack_units": 1,
  "title": "Glock OEM 17rd Magazine Coyote"
 },
 {
  "itemID": 1231262774,
  "sku": "FEP9HST1S",
  "pack_units": 1,
  "title": "Federal HST 9mm 124gr 20rd"
 },
 {
  "itemID": 1231268307,
  "sku": "H90250",
  "pack_units": 1,
  "title": "Hornady Critical Defense 9mm 25rd"
 },
 {
  "itemID": 1231269579,
  "sku": "WNSG45W",
  "pack_units": 1,
  "title": "Winchester .45 ACP 230gr 50rd"
 },
 {
  "itemID": 1231269972,
  "sku": "MGMPI571BLK",
  "pack_units": 5,
  "title": "Magpul PMAG MOE 30rd 5-Pack"
 },
 {
  "itemID": 1231270538,
  "sku": "WNXB1200",
  "pack_units": 10,
  "title": "Winchester Super X 12ga 00 Buck 10-Box"
 },
 {
  "itemID": 1231272138,
  "sku": "SG365-9-BXR3P",
  "pack_units": 1,
  "title": "SIG P365 9mm"
 },
 {
  "itemID": 1231274797,
  "sku": "CAHG6595OS-N",
  "pack_units": 1,
  "title": "Canik METE SFT One 9mm"
 },
 {
  "itemID": 1231275249,
  "sku": "SPHCP9379BOSPPAC",
  "pack_units": 1,
  "title": "Springfield Hellcat Pro 9mm"
 },
 {
  "itemID": 1231275636,
  "sku": "SW13585",
  "pack_units": 1,
  "title": "S&W M&P9 M2.0"
 },
 {
  "itemID": 1231275766,
  "sku": "HENH006GM",
  "pack_units": 1,
  "title": "Henry Big Boy .357 Mag"
 }
];

function apiBase(envName) {
  return envName === 'production'
    ? 'https://api.gunbroker.com/v1'
    : 'https://api.sandbox.gunbroker.com/v1';
}

function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify(body),
  };
}

function secretOk(event) {
  const configured = process.env.GB_SYNC_SECRET;
  if (!configured) return false;
  const h = event.headers || {};
  const given = h['x-gb-sync-secret'] || h['X-GB-Sync-Secret'] || '';
  if (!given || given.length !== configured.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(configured));
  } catch (e) { return false; }
}

function proposedQty(stock, packUnits) {
  if (stock == null || !Number.isFinite(Number(stock)) || !(packUnits > 0)) return null;
  return Math.min(CAP_QTY, Math.floor(Number(stock) / packUnits));
}

// --- RSR stock: Blobs catalog chunks first (same as authnet-charge.js),
// static site chunks as fallback. Returns Map SKU -> stock_qty.
async function loadStock(event, skus, deps) {
  const wanted = new Set(skus.map((s) => s.toUpperCase()));
  const found = new Map();
  const letters = [...new Set(skus.map((s) => (/^[A-Z]$/i.test(s[0]) ? s[0].toUpperCase() : '0')))];
  const take = (products) => {
    for (const p of products || []) {
      const up = String(p.sku || '').toUpperCase();
      if (wanted.has(up) && !found.has(up)) found.set(up, p.stock_qty);
    }
  };
  if (deps && deps.stockLoader) return deps.stockLoader(skus);
  try {
    const { getStore, connectLambda } = require('@netlify/blobs');
    try { connectLambda(event); } catch (e) {}
    const store = getStore('xl-arms-catalog');
    for (const letter of letters) {
      const chunk = await store.get(`full-index-${letter}.json`, { type: 'json' });
      if (chunk && Array.isArray(chunk.products)) take(chunk.products);
    }
  } catch (e) { /* fall through to static chunks */ }
  if (found.size < wanted.size) {
    const fetchFn = (deps && deps.fetch) || fetch;
    let manifest = {};
    try {
      const r = await fetchFn('https://xlarms.us/data/full-index-manifest.json');
      if (r.ok) manifest = await r.json();
    } catch (e) {}
    for (const letter of letters) {
      const files = manifest[letter]
        ? manifest[letter].map((c) => c.file)
        : [`data/full-index-${letter}.json`];
      for (const file of files) {
        try {
          const r = await fetchFn(`https://xlarms.us/${file}`);
          if (r.ok) take((await r.json()).products);
        } catch (e) {}
      }
    }
  }
  return found;
}

function parseOrders(data) {
  return ((data && data.results) || []).map((o) => ({
    orderID: o.orderID != null ? o.orderID : o.OrderID,
    itemIDs: o.itemIDs != null ? o.itemIDs : o.ItemIDs,
    totalPrice: o.totalPrice != null ? o.totalPrice : o.TotalPrice,
    paymentReceived: o.paymentReceived != null ? o.paymentReceived : o.PaymentReceived,
    fflReceived: o.fflReceived != null ? o.fflReceived : o.FFLReceived,
    itemShipped: o.itemShipped != null ? o.itemShipped : o.ItemShipped,
    orderDateUTC: o.orderDateUTC != null ? o.orderDateUTC : o.OrderDateUTC,
  }));
}

async function runSync(opts) {
  const o = opts || {};
  const deps = o.deps || {};
  const fetchFn = deps.fetch || fetch;
  const envName = (process.env.GB_ENV || 'sandbox').toLowerCase() === 'production'
    ? 'production' : 'sandbox';
  const live = o.mode === 'live' && process.env.GB_ALLOW_WRITES === '1';
  const report = {
    ok: false, env: envName, mode: live ? 'live' : 'dry-run',
    writesAllowed: process.env.GB_ALLOW_WRITES === '1',
    at: new Date().toISOString(), listings: [], orders: [], errors: [],
  };
  const missing = ['GB_DEVKEY', 'GB_USERNAME', 'GB_PASSWORD']
    .filter((k) => !process.env[k]);
  if (missing.length) {
    report.error = `Missing env vars: ${missing.join(', ')} (set in Netlify dashboard)`;
    return report;
  }
  const base = apiBase(envName);
  const call = async (method, path, body, token) => {
    const headers = {
      'Content-Type': 'application/json',
      'X-DevKey': process.env.GB_DEVKEY,
      'User-Agent': USER_AGENT,
    };
    if (token) headers['X-AccessToken'] = token;
    const res = await fetchFn(base + path, {
      method, headers, redirect: 'error',
      body: body == null ? undefined : JSON.stringify(body),
    });
    let data = {};
    try { data = await res.json(); } catch (e) {}
    return { status: res.status, data };
  };

  const tok = await call('POST', '/Users/AccessToken', {
    Username: process.env.GB_USERNAME, Password: process.env.GB_PASSWORD,
  });
  const token = tok.data && (tok.data.accessToken || tok.data.AccessToken);
  if (tok.status !== 200 || !token) {
    report.error = `AccessToken failed: HTTP ${tok.status}` +
      (tok.data && tok.data.userMessage ? ` ${tok.data.userMessage}` : '');
    return report;
  }

  const selling = await call('GET', '/ItemsSelling?PageSize=100', null, token);
  if (selling.status !== 200) {
    report.error = `ItemsSelling failed: HTTP ${selling.status}`;
    return report;
  }
  const liveItems = new Map(((selling.data && selling.data.results) || [])
    .map((r) => [r.itemID != null ? r.itemID : r.ItemID, r]));

  const orders = await call('GET', '/OrdersSold?TimeFrame=3&PageSize=25', null, token);
  if (orders.status === 200) report.orders = parseOrders(orders.data);
  else report.errors.push(`OrdersSold: HTTP ${orders.status}`);

  const stock = await loadStock(o.event || {}, LISTINGS.map((l) => l.sku), deps);

  for (const l of LISTINGS) {
    const gb = liveItems.get(l.itemID);
    const gbQty = gb ? (gb.quantity != null ? gb.quantity : gb.Quantity) : null;
    const rsr = stock.has(l.sku.toUpperCase()) ? stock.get(l.sku.toUpperCase()) : null;
    const proposed = proposedQty(rsr, l.pack_units);
    const row = {
      itemID: l.itemID, sku: l.sku, title: l.title,
      gbQty, rsrStock: rsr, proposedQty: proposed, action: 'none',
    };
    if (!gb) row.action = 'flag: not in ItemsSelling (ended or wrong env)';
    else if (proposed == null) row.action = 'flag: RSR stock unknown, no write';
    else if (proposed === gbQty) row.action = 'none';
    else if (proposed === 0) row.action = live ? 'end listing' : 'would end listing (RSR stock 0)';
    else row.action = live ? `set quantity ${proposed}` : `would set quantity ${proposed}`;

    if (live && gb && proposed != null && proposed !== gbQty) {
      const res = proposed === 0
        ? await call('DELETE', `/Items/${l.itemID}`, null, token)
        : await call('PUT', `/Items/${l.itemID}`, { Quantity: proposed }, token);
      row.writeStatus = res.status;
      if (res.status !== 200) {
        row.action += ` — FAILED HTTP ${res.status}`;
        report.errors.push(`${l.itemID} ${l.sku}: write HTTP ${res.status}`);
      }
    }
    report.listings.push(row);
  }
  report.ok = report.errors.length === 0;
  return report;
}

exports.handler = async (event) => {
  if (!secretOk(event)) return json(401, { ok: false, error: 'unauthorized' });
  const q = event.queryStringParameters || {};
  try {
    const report = await runSync({ mode: q.mode === 'live' ? 'live' : 'dry-run', event });
    return json(report.ok || report.listings.length ? 200 : 502, report);
  } catch (e) {
    return json(502, { ok: false, error: String(e && e.message || e) });
  }
};

exports.runSync = runSync;
exports._test = { proposedQty, parseOrders, LISTINGS };
