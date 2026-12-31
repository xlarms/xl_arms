// staff-orders.js — XL Arms staff-only order list.
//
// Staff only. Requires the same staff secret as intake-view.js, read from
// env var INTAKE_STAFF_SECRET (value lives in Netlify only, never in this
// file). If the secret is not set, every request is refused.
//
//   GET /.netlify/functions/staff-orders
//     → { ok, count, orders: [{ id, kind, submitted_at, status,
//          fulfillment, pickupDay, customer:{name,phone,email},
//          items:[{sku,title,qty,price,lineTotal}], itemsTotal, shipping,
//          tax, total, amountCharged, balanceDueAtPickup,
//          transaction:{transId,authCode,cardType,cardLast4,mode},
//          ffl, shippingAddress,
//          intake: { id, status, submitted_at } | null }] }
//     Newest first, latest 50 order records from Wasabi
//     orders-private/<orderId>/record.json (written by authnet-charge.js
//     and intake-charge.js). Intake link: matched from intake-private/
//     records by paidOrderId/orderRef — id + status only, never 4473
//     answers, pre-signature, or ID photos.
//
// Auth: header X-Intake-Secret (preferred) or ?secret= (same as
// intake-view). No secret → 401. Wasabi credentials stay server-side.
//
// Env vars: INTAKE_STAFF_SECRET, WASABI_BUCKET, WASABI_REGION,
// WASABI_KEY, WASABI_SECRET (WASABI_ENDPOINT optional override).
// No new dependency: @aws-sdk/client-s3 is already in package.json.

const crypto = require('crypto');
const { S3Client, GetObjectCommand, ListObjectsV2Command, PutObjectCommand } = require('@aws-sdk/client-s3');

const ORDERS_PREFIX = 'orders-private';
const INTAKE_PREFIX = 'intake-private';
const LIMIT = 50;

function wasabiClient() {
  const region = process.env.WASABI_REGION || 'us-east-1';
  const endpoint = process.env.WASABI_ENDPOINT || `https://s3.${region}.wasabisys.com`;
  return {
    client: new S3Client({
      region,
      endpoint,
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.WASABI_KEY,
        secretAccessKey: process.env.WASABI_SECRET,
      },
    }),
    bucket: process.env.WASABI_BUCKET,
  };
}

function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify(body),
  };
}

function secretOk(event) {
  const configured = process.env.INTAKE_STAFF_SECRET;
  if (!configured) return false; // secret not set — refuse everything
  const q = event.queryStringParameters || {};
  const given = event.headers['x-intake-secret'] || event.headers['X-Intake-Secret'] || q.secret || '';
  if (!given || given.length !== configured.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(configured));
  } catch (e) {
    return false;
  }
}

async function listRecordKeys(client, bucket, prefix) {
  const keys = [];
  let token;
  do {
    const res = await client.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: `${prefix}/`,
      ContinuationToken: token,
    }));
    for (const obj of res.Contents || []) {
      if (new RegExp(`^${prefix}/[^/]+/record\\.json$`).test(obj.Key)) {
        keys.push({ key: obj.Key, lastModified: obj.LastModified });
      }
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return keys;
}

async function getJson(client, bucket, key) {
  const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return JSON.parse(await res.Body.transformToString());
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round2 = (v) => Math.round(v * 100) / 100;

// Legacy pickup-fee-only records (pre full-pay checkout) stored only the
// $15 fee as the item/total, with balanceDueAtPickup null. Full gun
// totals for the known orders below are from the order/catalog records
// (item price + 6% Norcross tax; the $15 fee paid online was credited
// toward the total, balance collected at pickup). Unknown legacy
// records are labelled fee-only with total unknown — never shown as a
// $15 gun total.
const LEGACY_FEE_ONLY = {
  'ORD-20261228-8C6E17': {
    items: [{ sku: 'BRJAXA1F921PTFDE', title: 'Beretta APX A1 Ported FDE', qty: 1, price: 579, lineTotal: 579 }],
    itemsTotal: 579, tax: 34.74, backgroundFee: 15,
    total: 613.74, paidOnline: 15, balanceAtPickup: 598.74,
  },
  'ORD-20261218-D8E270': {
    items: [{ sku: 'RUG03701', title: 'Ruger LCP .380', qty: 2, price: 259, lineTotal: 518 }],
    itemsTotal: 518, tax: 31.08, backgroundFee: 15,
    total: 549.08, paidOnline: 15, balanceAtPickup: 534.08,
  },
};

function shapeOrder(r) {
  const c = r.customer || {};
  const name = [c.firstName, c.lastName].filter(Boolean).join(' ').trim();
  const amountCharged = num(r.amountCharged);
  const balance = num(r.balanceDueAtPickup);
  // Pickup: amount charged + any balance due at pickup = full total.
  // Ship: amountCharged is the full total.
  const closedBalancePaid = num(r.closedBalancePaid) || 0;
  let total = amountCharged == null ? null
    : round2(amountCharged + (balance || 0) + closedBalancePaid);
  const rawItems = Array.isArray(r.items) ? r.items : [];
  const feeOnly = rawItems.length > 0 && rawItems.every((i) => String(i.sku || '').toUpperCase() === 'PICKUP-FEE');
  const legacy = feeOnly ? LEGACY_FEE_ONLY[String(r.id || '').toUpperCase()] : null;
  let items = rawItems.map((i) => ({
    sku: i.sku || '', title: i.title || '', qty: i.qty || 1,
    price: num(i.price), lineTotal: num(i.lineTotal),
  }));
  let itemsTotal = num(r.itemsTotal);
  let tax = num(r.tax);
  let backgroundFee = num(r.backgroundFee);
  let paidOnline = amountCharged;
  let balanceDue = balance;
  let balancePaidAtPickup = closedBalancePaid || null;
  let legacyNote = null;
  if (legacy) {
    items = legacy.items; itemsTotal = legacy.itemsTotal; tax = legacy.tax;
    backgroundFee = legacy.backgroundFee; total = legacy.total;
    paidOnline = legacy.paidOnline;
    if (r.status === 'completed') { balancePaidAtPickup = legacy.balanceAtPickup; balanceDue = 0; }
    else { balanceDue = legacy.balanceAtPickup; }
    legacyNote = 'Legacy fee-only record: full total restored from order/catalog (fee paid online credited toward total).';
  } else if (feeOnly) {
    total = null; itemsTotal = null; tax = null;
    backgroundFee = backgroundFee != null ? backgroundFee : amountCharged;
    balanceDue = null;
    legacyNote = 'Legacy fee-only record: only the fee paid online was stored; full gun total not in this record.';
  }
  const t = r.transaction || {};
  return {
    id: r.id || '',
    kind: r.kind || '',
    submitted_at: r.submitted_at || null,
    status: r.status || '',
    fulfillment: r.fulfillment || (r.kind === 'intake-pickup-fee' ? 'pickup' : ''),
    pickupDay: r.pickupDay || null,
    customer: { name, phone: c.phone || '', email: c.email || '' },
    items,
    itemsTotal,
    shipping: num(r.shipping),
    tax,
    total,
    amountCharged,
    paidOnline,
    balanceDueAtPickup: balanceDue,
    closed_at: r.closed_at || null,
    closedBalancePaid: balancePaidAtPickup,
    legacyNote,
    gaWeaponsCarryLicense: typeof r.gaWeaponsCarryLicense === 'boolean' ? r.gaWeaponsCarryLicense : null,
    backgroundFee,
    backgroundFeeCharged: typeof r.backgroundFeeCharged === 'boolean' ? r.backgroundFeeCharged : null,
    transaction: {
      transId: t.transId || '', authCode: t.authCode || '',
      cardType: t.cardType || '', cardLast4: t.cardLast4 || '',
      mode: t.mode || '',
    },
    ffl: r.ffl || null,
    shippingAddress: r.shippingAddress || null,
    intake: null,
  };
}

exports.handler = async (event) => {
  try {
    if (!secretOk(event)) {
      return json(401, { ok: false, error: 'Staff access only. Enter the staff secret code.' });
    }
    if (event.httpMethod === 'POST') {
      let body = {};
      try { body = JSON.parse(event.body || '{}'); } catch (e) { return json(400, { ok: false, error: 'Bad request.' }); }
      const id = String(body.id || '');
      if (body.action !== 'close' || !/^[A-Za-z0-9_-]+$/.test(id)) {
        return json(400, { ok: false, error: 'Bad close request.' });
      }
      if (!process.env.WASABI_BUCKET || !process.env.WASABI_KEY || !process.env.WASABI_SECRET) {
        return json(503, { ok: false, error: 'Wasabi storage is not configured in Netlify yet.' });
      }
      const { client, bucket } = wasabiClient();
      const key = `${ORDERS_PREFIX}/${id}/record.json`;
      let record;
      try { record = await getJson(client, bucket, key); }
      catch (e) { return json(404, { ok: false, error: 'Order not found.' }); }
      if (record.status !== 'completed') {
        record.closedBalancePaid = num(record.balanceDueAtPickup) || 0;
        record.balanceDueAtPickup = 0;
        record.status = 'completed';
        record.closed_at = new Date().toISOString();
        await client.send(new PutObjectCommand({
          Bucket: bucket, Key: key,
          Body: JSON.stringify(record, null, 2),
          ContentType: 'application/json',
        }));
      }
      return json(200, { ok: true, order: shapeOrder(record) });
    }
    if (event.httpMethod !== 'GET') {
      return json(405, { ok: false, error: 'Method not allowed.' });
    }
    if (!process.env.WASABI_BUCKET || !process.env.WASABI_KEY || !process.env.WASABI_SECRET) {
      return json(503, { ok: false, error: 'Wasabi storage is not configured in Netlify yet.' });
    }
    const { client, bucket } = wasabiClient();

    const orderKeys = await listRecordKeys(client, bucket, ORDERS_PREFIX);
    // Newest first by stored-object time (order ids also sort by date).
    orderKeys.sort((a, b) => new Date(b.lastModified) - new Date(a.lastModified));
    const recent = orderKeys.slice(0, LIMIT);

    const orders = [];
    const unreadable = [];
    await Promise.all(recent.map(async ({ key }) => {
      try {
        orders.push(shapeOrder(await getJson(client, bucket, key)));
      } catch (e) {
        console.error(`staff-orders: unreadable ${key}:`, e && e.message);
        unreadable.push(key);
      }
    }));
    orders.sort((a, b) => String(b.submitted_at || b.id).localeCompare(String(a.submitted_at || a.id)));

    // Link intake submissions (id + status only) by paid order / order ref.
    try {
      const intakeKeys = await listRecordKeys(client, bucket, INTAKE_PREFIX);
      const byOrder = new Map();
      await Promise.all(intakeKeys.map(async ({ key }) => {
        try {
          const r = await getJson(client, bucket, key);
          const link = { id: r.id, status: r.status || '', submitted_at: r.submitted_at || null };
          for (const ref of [r.paidOrderId, r.orderRef]) {
            if (ref) byOrder.set(String(ref).toUpperCase(), link);
          }
        } catch (e) {
          console.error(`staff-orders: unreadable intake ${key}:`, e && e.message);
        }
      }));
      for (const o of orders) {
        o.intake = byOrder.get(String(o.id).toUpperCase()) || null;
      }
    } catch (e) {
      console.error('staff-orders: intake link failed:', e && e.message);
    }

    return json(200, {
      ok: true,
      count: orders.length,
      totalRecords: orderKeys.length,
      unreadable: unreadable.length,
      orders,
    });
  } catch (e) {
    console.error('staff-orders failed:', e && e.message);
    return json(500, { ok: false, error: 'Could not load orders from storage. Check Netlify function logs.' });
  }
};

module.exports.shapeOrder = shapeOrder;
