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

function shapeOrder(r) {
  const c = r.customer || {};
  const name = [c.firstName, c.lastName].filter(Boolean).join(' ').trim();
  const amountCharged = num(r.amountCharged);
  const balance = num(r.balanceDueAtPickup);
  // Pickup: amount charged + any balance due at pickup = full total.
  // Ship: amountCharged is the full total.
  const closedBalancePaid = num(r.closedBalancePaid) || 0;
  const total = amountCharged == null ? null
    : Math.round((amountCharged + (balance || 0) + closedBalancePaid) * 100) / 100;
  const t = r.transaction || {};
  return {
    id: r.id || '',
    kind: r.kind || '',
    submitted_at: r.submitted_at || null,
    status: r.status || '',
    fulfillment: r.fulfillment || (r.kind === 'intake-pickup-fee' ? 'pickup' : ''),
    pickupDay: r.pickupDay || null,
    customer: { name, phone: c.phone || '', email: c.email || '' },
    items: (Array.isArray(r.items) ? r.items : []).map((i) => ({
      sku: i.sku || '', title: i.title || '', qty: i.qty || 1,
      price: num(i.price), lineTotal: num(i.lineTotal),
    })),
    itemsTotal: num(r.itemsTotal),
    shipping: num(r.shipping),
    tax: num(r.tax),
    total,
    amountCharged,
    balanceDueAtPickup: balance,
    closed_at: r.closed_at || null,
    closedBalancePaid: num(r.closedBalancePaid),
    gaWeaponsCarryLicense: typeof r.gaWeaponsCarryLicense === 'boolean' ? r.gaWeaponsCarryLicense : null,
    backgroundFee: num(r.backgroundFee),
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
