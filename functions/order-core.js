/**
 * Shared order-processing core: /functions/order-core.js
 *
 * Single source of truth for placing a TDG order + sending Resend emails.
 * Imported by BOTH:
 *   - send-order-email.js   (client-side path: browser posts after inline card success)
 *   - stripe-webhook.js     (durable path: Stripe tells us payment_intent.succeeded)
 *
 * Dedup is now DURABLE via KV (binding: ORDERS_KV, namespace PC_TIRES_ORDERS),
 * keyed by paymentIntentId. Either path can run first; whichever wins records a
 * `done:<key>` marker so the other becomes a no-op. Falls back to an in-memory
 * Map if the KV binding isn't present (e.g. local dev).
 *
 * Environment variables / bindings used:
 *   RESEND_API_KEY  — Resend secret
 *   TDG_API_KEY     — TDG Access API key
 *   ORDERS_KV       — KV namespace binding (PC_TIRES_ORDERS)   [optional but recommended]
 *   SKIP_TDG        — '1' to skip live TDG placement (test mode)
 */

import { findLug, matchStockKit } from './tech-lugnut-db.js';
import { prepareReaderLink } from './reader-core.js';
import { prepareBookLink } from './book-core.js';
import { issueInvoice, recordPayment } from './invoice-core.js';

const TDG_API_BASE        = 'https://www.tdgaccess.ca/api';
const TDG_SHIPPING_METHOD = '5E47CBB0A4659509A3DF1D4BA96E2FFB|29667'; // TDG Delivery
const TDG_PAYMENT_METHOD   = '1A0DFD32C9C2AF74B0B3A8F872BF8244|METHOD_22640'; // Amex *2004

const FROM_EMAIL    = 'orders@pctires.ca';
const REPLY_TO      = 'contact@pctires.ca';
const NOTIFY_EMAILS = ['calebpostma@gmail.com', 'postmacontracting@gmail.com'];

// ─── Durable dedup (KV, with in-memory fallback) ───────────────────────────────
const INMEM_DONE = new Map();          // key -> { at, result }
const DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000; // 24h — matches KV TTL

async function checkDone(env, key) {
  if (!key) return null;
  if (env && env.ORDERS_KV) {
    try {
      const v = await env.ORDERS_KV.get('done:' + key);
      if (v) return JSON.parse(v);
    } catch (e) { /* fall through to in-memory */ }
  }
  const entry = INMEM_DONE.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > DEDUP_WINDOW_MS) { INMEM_DONE.delete(key); return null; }
  return entry.result;
}

async function recordDone(env, key, result) {
  if (!key) return;
  if (env && env.ORDERS_KV) {
    try { await env.ORDERS_KV.put('done:' + key, JSON.stringify(result), { expirationTtl: 86400 }); }
    catch (e) { /* keep in-memory copy at least */ }
  }
  INMEM_DONE.set(key, { at: Date.now(), result });
  if (INMEM_DONE.size > 100) {
    const oldest = [...INMEM_DONE.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) INMEM_DONE.delete(oldest[0]);
  }
}

// ─── Atomic claim (D1) ─────────────────────────────────────────────────────────
// KV is eventually consistent: on a card order the browser path and the Stripe
// webhook arrive within milliseconds, both read "nothing" from KV, and both sent
// the emails (Dec 2026: about half of card orders gave Caleb and the customer two
// copies). D1 is strongly consistent, so exactly one caller gets this claim.
// A claim older than 24h can be taken again (same window as the KV marker).
// If D1 is missing or errors, fall back to the KV check alone (old behaviour).
async function claimOrder(env, key) {
  const db = env && env.INVOICE_DB;
  if (!db || !key) return true;
  try {
    await db.prepare('CREATE TABLE IF NOT EXISTS order_claims (key TEXT PRIMARY KEY, at TEXT NOT NULL)').run();
    const r = await db.prepare("INSERT INTO order_claims (key, at) VALUES (?1, datetime('now')) " +
      "ON CONFLICT(key) DO UPDATE SET at = excluded.at WHERE order_claims.at < datetime('now', '-1 day')").bind(String(key)).run();
    return !!(r && r.meta && r.meta.changes > 0);
  } catch (e) {
    console.error('Order claim (D1) failed, using KV dedup only:', e.message);
    return true;
  }
}

// ─── MD5 hash (pure JS, needed for orderHash — Web Crypto doesn't support MD5) ─
function md5(string) {
  function cmn(q,a,b,x,s,t){a=(((a+q)>>>0)+((x+t)>>>0))>>>0;return((((a<<s)|(a>>>(32-s)))>>>0)+b)>>>0;}
  function ff(a,b,c,d,x,s,t){return cmn((b&c)|((~b)&d),a,b,x,s,t);}
  function gg(a,b,c,d,x,s,t){return cmn((b&d)|(c&(~d)),a,b,x,s,t);}
  function hh(a,b,c,d,x,s,t){return cmn(b^c^d,a,b,x,s,t);}
  function ii(a,b,c,d,x,s,t){return cmn(c^(b|(~d)),a,b,x,s,t);}
  const bytes=[];
  for(let i=0;i<string.length;i++){
    const c=string.charCodeAt(i);
    if(c<128)bytes.push(c);
    else if(c<2048){bytes.push((c>>6)|192);bytes.push((c&63)|128);}
    else{bytes.push((c>>12)|224);bytes.push(((c>>6)&63)|128);bytes.push((c&63)|128);}
  }
  const n=bytes.length;
  bytes.push(0x80);
  while(bytes.length%64!==56)bytes.push(0);
  const bits=n*8;
  bytes.push(bits&0xff,(bits>>>8)&0xff,(bits>>>16)&0xff,(bits>>>24)&0xff,0,0,0,0);
  let a=0x67452301,b=0xEFCDAB89,c=0x98BADCFE,d=0x10325476;
  for(let i=0;i<bytes.length;i+=64){
    const w=[];
    for(let j=0;j<16;j++){const o=i+j*4;w[j]=bytes[o]|(bytes[o+1]<<8)|(bytes[o+2]<<16)|(bytes[o+3]<<24);}
    const oa=a,ob=b,oc=c,od=d;
    a=ff(a,b,c,d,w[0],7,0xD76AA478);d=ff(d,a,b,c,w[1],12,0xE8C7B756);c=ff(c,d,a,b,w[2],17,0x242070DB);b=ff(b,c,d,a,w[3],22,0xC1BDCEEE);
    a=ff(a,b,c,d,w[4],7,0xF57C0FAF);d=ff(d,a,b,c,w[5],12,0x4787C62A);c=ff(c,d,a,b,w[6],17,0xA8304613);b=ff(b,c,d,a,w[7],22,0xFD469501);
    a=ff(a,b,c,d,w[8],7,0x698098D8);d=ff(d,a,b,c,w[9],12,0x8B44F7AF);c=ff(c,d,a,b,w[10],17,0xFFFF5BB1);b=ff(b,c,d,a,w[11],22,0x895CD7BE);
    a=ff(a,b,c,d,w[12],7,0x6B901122);d=ff(d,a,b,c,w[13],12,0xFD987193);c=ff(c,d,a,b,w[14],17,0xA679438E);b=ff(b,c,d,a,w[15],22,0x49B40821);
    a=gg(a,b,c,d,w[1],5,0xF61E2562);d=gg(d,a,b,c,w[6],9,0xC040B340);c=gg(c,d,a,b,w[11],14,0x265E5A51);b=gg(b,c,d,a,w[0],20,0xE9B6C7AA);
    a=gg(a,b,c,d,w[5],5,0xD62F105D);d=gg(d,a,b,c,w[10],9,0x02441453);c=gg(c,d,a,b,w[15],14,0xD8A1E681);b=gg(b,c,d,a,w[4],20,0xE7D3FBC8);
    a=gg(a,b,c,d,w[9],5,0x21E1CDE6);d=gg(d,a,b,c,w[14],9,0xC33707D6);c=gg(c,d,a,b,w[3],14,0xF4D50D87);b=gg(b,c,d,a,w[8],20,0x455A14ED);
    a=gg(a,b,c,d,w[13],5,0xA9E3E905);d=gg(d,a,b,c,w[2],9,0xFCEFA3F8);c=gg(c,d,a,b,w[7],14,0x676F02D9);b=gg(b,c,d,a,w[12],20,0x8D2A4C8A);
    a=hh(a,b,c,d,w[5],4,0xFFFA3942);d=hh(d,a,b,c,w[8],11,0x8771F681);c=hh(c,d,a,b,w[11],16,0x6D9D6122);b=hh(b,c,d,a,w[14],23,0xFDE5380C);
    a=hh(a,b,c,d,w[1],4,0xA4BEEA44);d=hh(d,a,b,c,w[4],11,0x4BDECFA9);c=hh(c,d,a,b,w[7],16,0xF6BB4B60);b=hh(b,c,d,a,w[10],23,0xBEBFBC70);
    a=hh(a,b,c,d,w[13],4,0x289B7EC6);d=hh(d,a,b,c,w[0],11,0xEAA127FA);c=hh(c,d,a,b,w[3],16,0xD4EF3085);b=hh(b,c,d,a,w[6],23,0x04881D05);
    a=hh(a,b,c,d,w[9],4,0xD9D4D039);d=hh(d,a,b,c,w[12],11,0xE6DB99E5);c=hh(c,d,a,b,w[15],16,0x1FA27CF8);b=hh(b,c,d,a,w[2],23,0xC4AC5665);
    a=ii(a,b,c,d,w[0],6,0xF4292244);d=ii(d,a,b,c,w[7],10,0x432AFF97);c=ii(c,d,a,b,w[14],15,0xAB9423A7);b=ii(b,c,d,a,w[5],21,0xFC93A039);
    a=ii(a,b,c,d,w[12],6,0x655B59C3);d=ii(d,a,b,c,w[3],10,0x8F0CCC92);c=ii(c,d,a,b,w[10],15,0xFFEFF47D);b=ii(b,c,d,a,w[1],21,0x85845DD1);
    a=ii(a,b,c,d,w[8],6,0x6FA87E4F);d=ii(d,a,b,c,w[15],10,0xFE2CE6E0);c=ii(c,d,a,b,w[6],15,0xA3014314);b=ii(b,c,d,a,w[13],21,0x4E0811A1);
    a=ii(a,b,c,d,w[4],6,0xF7537E82);d=ii(d,a,b,c,w[11],10,0xBD3AF235);c=ii(c,d,a,b,w[2],15,0x2AD7D2BB);b=ii(b,c,d,a,w[9],21,0xEB86D391);
    a=(a+oa)>>>0;b=(b+ob)>>>0;c=(c+oc)>>>0;d=(d+od)>>>0;
  }
  const hex=x=>{let s='';for(let i=0;i<4;i++)s+=('0'+((x>>>(i*8))&0xFF).toString(16)).slice(-2);return s;};
  return hex(a)+hex(b)+hex(c)+hex(d);
}

// ─── TDG order hash ─────────────────────────────────────────────────────────
function computeOrderHash(products, tdgApiKey) {
  const ids = [...new Set(products.map(p => p.id))].sort((a, b) => a - b);
  const input = tdgApiKey + '|' + ids.join('|');
  return md5(input);
}

// ─── TDG order placement ────────────────────────────────────────────────────
async function placeTDGOrder(order, tdgApiKey) {
  const products = (order.tires || [])
    .filter(t => t.tdgId && typeof t.tdgId === 'number')
    .map(t => ({ id: t.tdgId, quantity: t.qty || 1 }));

  if (!products.length) {
    return { skipped: true, reason: 'No TDG product IDs in order — mock/fallback items only' };
  }

  const orderHash = computeOrderHash(products, tdgApiKey);

  const payload = {
    orderHash,
    shippingMethod: TDG_SHIPPING_METHOD,
    paymentMethod:  TDG_PAYMENT_METHOD,
    shipComplete:   true,
    poNumber:       order.orderNumber,
    deliveryInstructions: order.appointmentDate
      ? `Customer install booked: ${order.appointmentDate} at ${order.appointmentTime}`
      : 'PC Tires online order — contact shop for install details',
    products,
  };

  const res = await fetch(`${TDG_API_BASE}/order/create`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `ApiKey ${tdgApiKey}`,
    },
    body: JSON.stringify(payload),
  });

  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }

  if (!res.ok) {
    console.error('TDG order failed:', res.status, text);
    return { error: true, status: res.status, body: data };
  }

  return data;
}

// ─── Extract TDG order reference from response (handles multiple shapes) ──
function extractTDGRef(tdgOrder) {
  if (!tdgOrder || tdgOrder.skipped || tdgOrder.error) return null;
  const candidates = [
    tdgOrder?.order?.orderNumber,
    tdgOrder?.order?.reference,
    tdgOrder?.orderNumber,
    tdgOrder?.reference,
    tdgOrder?.orderId,
    tdgOrder?.salesOrder,
    tdgOrder?.salesOrderNumber,
    tdgOrder?.data?.orderNumber,
    tdgOrder?.data?.reference,
    tdgOrder?.result?.orderNumber,
    tdgOrder?.result?.reference,
    tdgOrder?.order?.id,
    tdgOrder?.id,
  ];
  for (const c of candidates) {
    if (c && typeof c !== 'object') return String(c);
  }
  return null;
}

// ─── Customer confirmation email ───────────────────────────────────────────────
const SHOP_MAPS_URL = 'https://maps.app.goo.gl/DPeffYusxUSSRs9c8';
const SHOP_STREET   = '7144 Grande River Line';
const SHOP_CITY     = 'Pain Court, ON N0P 1Z0';

// ─── Payment state ─────────────────────────────────────────────────────────────
// One place that decides what the emails say about money, so a phone order that
// has not been paid (or only has a deposit on it) is never called "charged".
//   OWING   — nothing received (owner "Pay on pickup" phone order)
//   DEPOSIT — part received (card deposit via Stripe, or e-transfer / cash deposit)
//   PAID    — paid in full
// OWING is only possible on an order with no Stripe payment behind it. Orders that
// arrive without paymentStatus (webhook / older clients) behave exactly as before.
function payState(order) {
  const total  = Number(order.total) || 0;
  const dep    = Number(order.depositPaid) || 0;
  const method = String(order.paymentMethod || 'Card');
  const status = String(order.paymentStatus || '').toUpperCase();
  const noStripe = !(order.paymentIntentId && String(order.paymentIntentId).trim());
  const via = /e-?transfer/i.test(method) ? 'E-transfer'
            : /cash/i.test(method)        ? 'Cash'
            : /affirm/i.test(method)      ? 'Affirm'
            : 'Card';
  const offline = via === 'E-transfer' || via === 'Cash';
  if (noStripe && (status === 'OWING' || /unpaid|pay on pickup/i.test(method))) {
    return { state: 'OWING', paid: 0, due: total, via: '', offline: true };
  }
  if (dep > 0 && dep < total) {
    const due = Number(order.balanceDue) > 0 ? Number(order.balanceDue) : Math.round((total - dep) * 100) / 100;
    return { state: 'DEPOSIT', paid: dep, due, via, offline };
  }
  return { state: 'PAID', paid: total, due: 0, via, offline };
}

function orderSubjectFlag(order) {
  const ps = payState(order);
  return ps.state === 'DEPOSIT' ? ' [DEPOSIT - BALANCE OWING]'
       : ps.state === 'OWING'   ? ' [UNPAID - COLLECT AT PICKUP]'
       : '';
}

function buildCustomerEmail(order, tdgOrder) {
  const tdgRef = extractTDGRef(tdgOrder);
  const ps = payState(order);
  const dueWhen = order.appointmentDate ? 'at Installation' : 'at Installation / Pickup';
  const cur = order.currency || 'CAD';
  const c2 = n => '$' + (Number(n) || 0).toFixed(2) + ' ' + cur;
  const totalLabel = ps.state === 'PAID'
    ? (ps.offline ? `Total Paid (${ps.via})` : 'Total Charged')
    : 'Order Total';
  const payRows = ps.state === 'OWING' ? `<tr>
          <td style="padding:8px 0 0;font-weight:800;font-size:15px;color:#f5c518">Amount Due ${dueWhen}</td>
          <td style="padding:8px 0 0;text-align:right;font-weight:900;font-size:18px;color:#f5c518">${c2(ps.due)}</td>
        </tr>
        <tr><td colspan="2" style="padding:6px 0 0;font-size:12px;color:#888">No payment has been taken yet. Pay by e-transfer, card, or cash when you come in.</td></tr>`
    : ps.state === 'DEPOSIT' ? `<tr>
          <td style="padding:6px 0 0;font-weight:700;font-size:14px;color:#22c55e">${ps.offline ? `Deposit Received (${ps.via})` : 'Deposit Paid Today'}</td>
          <td style="padding:6px 0 0;text-align:right;font-weight:800;font-size:15px;color:#22c55e">${c2(ps.paid)}</td>
        </tr>
        <tr>
          <td style="padding:4px 0 0;font-weight:700;font-size:14px;color:#fff">Balance Due ${dueWhen}</td>
          <td style="padding:4px 0 0;text-align:right;font-weight:800;font-size:15px;color:#f5c518">${c2(ps.due)}</td>
        </tr>
        <tr><td colspan="2" style="padding:6px 0 0;font-size:12px;color:#888">Pay the balance by ${order.balanceBy === 'e-transfer' ? 'e-transfer' : 'e-transfer, card, or cash'} when your tires are installed.</td></tr>`
    : '';
  const itemsHtml = (order.tires || [])
    .map(t => `<tr>
      <td style="padding:10px 12px;border-bottom:1px solid #2a2a2a;vertical-align:top">${t.qty}× ${t.brand} ${t.name}
        <div style="font-size:12px;color:#888;margin-top:3px">${t.size || (t.diameter + '"')} · $${Number(t.price || 0).toFixed(2)} each</div></td>
      <td style="padding:10px 12px;border-bottom:1px solid #2a2a2a;text-align:right;vertical-align:top;white-space:nowrap">$${(Number(t.price || 0) * Number(t.qty || 0)).toFixed(2)}</td>
    </tr>`).join('');

  // ── Invoice breakdown (rebate claims need tires + installation shown separately) ──
  // Lines: Tires, Installation, Add-ons, Discount, [Shipping], Subtotal, tax, Total.
  // Subtotal is taken as total - tax so the invoice always adds up to what was charged;
  // anything left over after the listed lines (TDG shipping) gets its own row.
  const m2 = n => '$' + (Number(n) || 0).toFixed(2);
  const tiresAmt   = Number(order.subtotal || 0);
  const installAmt = Number(order.installTotal || 0);
  const addonAmt   = Number(order.addonTotal || 0);
  const discAmt    = Number(order.discount || 0);
  const taxAmt     = Number(order.tax || 0);
  const preTax     = Math.round((Number(order.total || 0) - taxAmt) * 100) / 100;
  const otherAmt   = Math.round((preTax - (tiresAmt + installAmt + addonAmt - discAmt)) * 100) / 100;
  const isTire     = t => /R\s?\d{2}/i.test(String(t.size || ''));
  const nTires     = (order.tires || []).filter(isTire).length;
  const goodsLabel = nTires === (order.tires || []).length ? 'Tires' : (nTires === 0 ? 'Wheels' : 'Tires &amp; Wheels');
  const custExempt = order.statusExempt === true || order.statusExempt === 'true';
  const custTaxLbl = custExempt ? 'GST (5%) &mdash; status exempt' : `HST (${order.taxRatePct || '13'}%)`;
  const tireQty    = (order.tires || []).reduce((n, t) => n + Number(t.qty || 0), 0);
  const instLabel  = (nTires === (order.tires || []).length && tireQty > 0)
    ? `Installation &mdash; ${tireQty} tire${tireQty === 1 ? '' : 's'}`
    : `Installation${order.serviceName ? ` &mdash; ${order.serviceName}` : ''}`;
  const installRow = installAmt > 0
    ? `<tr><td style="padding:4px 0;color:#888;font-size:13px">${instLabel}</td><td style="padding:4px 0;text-align:right;color:#e0e0e0">${m2(installAmt)}</td></tr>`
    : (order.installation === true || order.installation === 'true' || order.appointmentDate)
      ? `<tr><td style="padding:4px 0;color:#888;font-size:13px">${instLabel}</td><td style="padding:4px 0;text-align:right;color:#e0e0e0">Included</td></tr>`
      : '';

  // Invoice date in shop time
  let invDate = '';
  try {
    const d = order.orderDate ? new Date(order.orderDate) : new Date();
    const v = !isNaN(d.getTime()) ? d : new Date();
    invDate = v.toLocaleDateString('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: 'long', day: 'numeric' });
  } catch (e) { invDate = new Date().toISOString().slice(0, 10); }

  const installLine = order.appointmentDate
    ? `${order.serviceName || 'Installation'} · ${order.appointmentDate}${order.appointmentTime ? ` at ${order.appointmentTime}` : ''}`
    : 'Not booked — we\'ll contact you to arrange';

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#0e0e0e;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;color:#e0e0e0">
  <div style="background:#0e0e0e;color:#e0e0e0;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif">
  <div style="max-width:600px;margin:0 auto;padding:32px 16px">

    <!-- Header -->
    <div style="background:#161616;border:1px solid #2a2a2a;border-radius:4px;padding:28px 32px;margin-bottom:16px;text-align:center">
      <div style="font-size:28px;font-weight:900;letter-spacing:2px;color:#f5c518">PC TIRES</div>
      <div style="font-size:12px;color:#888;letter-spacing:1px;margin-top:4px">CHATHAM-KENT · 519-397-4686</div>
    </div>

    <!-- Confirmation banner -->
    <div style="background:#1a2a1a;border:1px solid #2a4a2a;border-radius:4px;padding:20px 32px;margin-bottom:16px;text-align:center">
      <div style="font-size:32px;margin-bottom:8px">✅</div>
      <div style="font-size:20px;font-weight:700;color:#4ade80">Order Confirmed!</div>
      <div style="font-size:14px;color:#888;margin-top:6px">Hi ${order.customerName?.split(' ')[0] || 'there'}, your order has been received and is being processed.</div>
    </div>

    <!-- Order details -->
    <div style="background:#161616;border:1px solid #2a2a2a;border-radius:4px;padding:24px 32px;margin-bottom:16px">
      <table style="width:100%;border-collapse:collapse">
        <tr>
          <td style="padding:6px 0;color:#888;font-size:13px">Order #</td>
          <td style="padding:6px 0;text-align:right;color:#f5c518;font-weight:700;font-family:monospace">${order.orderNumber}</td>
        </tr>
        ${order.invoiceNumber ? `<tr>
          <td style="padding:6px 0;color:#888;font-size:13px">Invoice #</td>
          <td style="padding:6px 0;text-align:right;color:#f5c518;font-weight:700;font-family:monospace">${order.invoiceNumber}</td>
        </tr>` : ''}
        <tr>
          <td style="padding:6px 0;color:#888;font-size:13px">Date</td>
          <td style="padding:6px 0;text-align:right;color:#e0e0e0">${invDate}</td>
        </tr>
        ${order.customerName ? `<tr>
          <td style="padding:6px 0;color:#888;font-size:13px">Customer</td>
          <td style="padding:6px 0;text-align:right;color:#e0e0e0">${order.customerName}</td>
        </tr>` : ''}
        ${tdgRef ? `<tr>
          <td style="padding:6px 0;color:#888;font-size:13px">TDG Reference</td>
          <td style="padding:6px 0;text-align:right;color:#e0e0e0;font-family:monospace;font-size:13px">${tdgRef}</td>
        </tr>` : ''}
        ${order.vehicle ? `<tr>
          <td style="padding:6px 0;color:#888;font-size:13px">Vehicle</td>
          <td style="padding:6px 0;text-align:right;color:#e0e0e0">${order.vehicle}</td>
        </tr>` : ''}
      </table>
    </div>

    <!-- Items -->
    <div style="background:#161616;border:1px solid #2a2a2a;border-radius:4px;margin-bottom:16px;overflow:hidden">
      <div style="padding:14px 24px;border-bottom:1px solid #2a2a2a;font-weight:700;font-size:13px;letter-spacing:1px;text-transform:uppercase;color:#888">Items Ordered</div>
      <table style="width:100%;border-collapse:collapse">
        <thead>
          <tr style="background:#1d1d1d">
            <th style="padding:8px 12px;text-align:left;font-size:12px;color:#888;font-weight:600">Product</th>
            <th style="padding:8px 12px;text-align:right;font-size:12px;color:#888;font-weight:600">Amount</th>
          </tr>
        </thead>
        <tbody>${itemsHtml}</tbody>
      </table>
    </div>

    <!-- Totals -->
    <div style="background:#161616;border:1px solid #2a2a2a;border-radius:4px;padding:20px 32px;margin-bottom:16px">
      <table style="width:100%;border-collapse:collapse">
        <tr>
          <td style="padding:4px 0;color:#888;font-size:13px">${goodsLabel}</td>
          <td style="padding:4px 0;text-align:right;color:#e0e0e0">${m2(tiresAmt)}</td>
        </tr>
        ${installRow}
        ${addonAmt > 0 ? `<tr>
          <td style="padding:4px 0;color:#888;font-size:13px">Add-ons${order.addons ? ` &mdash; ${order.addons}` : ''}</td>
          <td style="padding:4px 0;text-align:right;color:#e0e0e0">${m2(addonAmt)}</td>
        </tr>` : ''}
        ${discAmt > 0 ? `<tr>
          <td style="padding:4px 0;color:#22c55e;font-size:13px">Discount${order.discountCode ? ` (${order.discountCode})` : ''}</td>
          <td style="padding:4px 0;text-align:right;color:#22c55e">-${m2(discAmt)}</td>
        </tr>` : ''}
        ${otherAmt >= 0.01 ? `<tr>
          <td style="padding:4px 0;color:#888;font-size:13px">Shipping</td>
          <td style="padding:4px 0;text-align:right;color:#e0e0e0">${m2(otherAmt)}</td>
        </tr>` : ''}
        <tr style="border-top:1px solid #2a2a2a">
          <td style="padding:8px 0 4px;color:#e0e0e0;font-size:13px;font-weight:700">Subtotal</td>
          <td style="padding:8px 0 4px;text-align:right;color:#e0e0e0;font-weight:700">${m2(preTax)}</td>
        </tr>
        <tr>
          <td style="padding:4px 0;color:#888;font-size:13px">${custTaxLbl}</td>
          <td style="padding:4px 0;text-align:right;color:#e0e0e0">${m2(taxAmt)}</td>
        </tr>
        <tr style="border-top:1px solid #2a2a2a">
          <td style="padding:10px 0 4px;font-weight:700;font-size:15px;color:#fff">${totalLabel}</td>
          <td style="padding:10px 0 4px;text-align:right;font-weight:900;font-size:18px;color:${ps.state === 'OWING' ? '#fff' : '#f5c518'}">${m2(order.total)} ${cur}</td>
        </tr>
        ${payRows}
      </table>
    </div>

    <!-- Installation -->
    <div style="background:#1a1a2a;border:1px solid #2a2a4a;border-radius:4px;padding:20px 32px;margin-bottom:16px">
      <div style="font-size:13px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#888;margin-bottom:10px">📅 Installation</div>
      <div style="font-size:15px;color:#e0e0e0">${installLine}</div>

      <div style="border-top:1px solid #2a2a4a;margin-top:16px;padding-top:16px">
        <div style="font-size:13px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#888;margin-bottom:8px">Where to find us</div>
        <div style="font-size:15px;color:#fff;font-weight:700;line-height:1.5">PC Tires</div>
        <div style="font-size:14px;color:#e0e0e0;line-height:1.6">${SHOP_STREET}<br>${SHOP_CITY}</div>
        <div style="margin:14px 0 4px">
          <a href="${SHOP_MAPS_URL}" style="display:inline-block;background:#f5c518;color:#0e0e0e;text-decoration:none;font-weight:800;font-size:14px;letter-spacing:.5px;padding:11px 22px;border-radius:3px">📍 Get Directions</a>
        </div>
        <div style="font-size:13px;color:#888;margin-top:10px">Questions before you come? Call or text <a href="tel:5193974686" style="color:#f5c518;text-decoration:none">519-397-4686</a>.</div>
      </div>
    </div>

    <!-- What's next -->
    <div style="background:#161616;border:1px solid #2a2a2a;border-radius:4px;padding:20px 32px;margin-bottom:24px">
      <div style="font-size:13px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#888;margin-bottom:12px">What Happens Next</div>
      <div style="font-size:14px;line-height:1.5;color:#e0e0e0;margin:0 0 12px">📦 <strong>Your tires are being ordered</strong> from our supplier and will arrive at our shop within 1–3 business days.</div>
      <div style="font-size:14px;line-height:1.5;color:#e0e0e0;margin:0 0 12px">📱 <strong>We'll call or text you</strong> at ${order.customerPhone || 'the number provided'} when your tires arrive to confirm your install appointment.</div>
      <div style="font-size:14px;line-height:1.5;color:#e0e0e0;margin:0">🔧 <strong>Installation takes about 60 minutes.</strong> We mount, balance, reset TPMS, and dispose of your old tires.</div>
    </div>

    <!-- Footer -->
    <div style="text-align:center;font-size:12px;color:#555;line-height:1.8">
      <div><a href="${SHOP_MAPS_URL}" style="color:#888;text-decoration:none">PC Tires · ${SHOP_STREET}, ${SHOP_CITY}</a></div>
      <div>📞 519-397-4686 · orders@pctires.ca · pctires.ca</div>
      <div>HST # 743657553 RT0001</div>
      <div style="margin-top:8px">Questions? Just reply to this email or give us a call.</div>
    </div>

  </div>
  </div>
</body>
</html>`;
}

// ─── Stripe processing fee ─────────────────────────────────────────────────────
// What Stripe actually kept on this payment, read from the charge's balance
// transaction. Affirm costs about double a card, so the internal email shows it
// and nets it out of the margin. If Stripe has not posted the balance transaction
// yet (or the lookup fails) we fall back to a published-rate ESTIMATE, labelled
// as such. Never throws: a fee lookup must not be able to block an order email.
const FEE_ESTIMATE = {
  affirm:  { pct: 0.06,  fixed: 0.30 },   // Stripe Canada standard Affirm rate (Oct 2026)
  default: { pct: 0.029, fixed: 0.30 },   // Stripe Canada domestic card
};
const FEE_LABELS = { card: 'Card', affirm: 'Affirm', klarna: 'Klarna', afterpay_clearpay: 'Afterpay', link: 'Link' };

async function stripeGet(path, secret) {
  const res = await fetch('https://api.stripe.com/v1/' + path, {
    headers: { Authorization: 'Bearer ' + secret },
  });
  if (!res.ok) return null;
  return res.json();
}

async function getStripeFee(order, env) {
  try {
    const piId = order && order.paymentIntentId && String(order.paymentIntentId).trim();
    if (!piId) return { none: true };   // owner no-charge order: e-transfer / cash / pay on pickup

    const labelType = /affirm/i.test(String(order.paymentMethod || '')) ? 'affirm' : 'card';
    const secret = env && env.STRIPE_SECRET;
    let type = null;

    if (secret) {
      const piPath = 'payment_intents/' + encodeURIComponent(piId);
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const pi = await stripeGet(piPath + '?expand[]=latest_charge.balance_transaction', secret)
                  || await stripeGet(piPath, secret);
          let charge = null;
          if (pi && pi.latest_charge && typeof pi.latest_charge === 'object') charge = pi.latest_charge;
          else if (pi && pi.charges && pi.charges.data && pi.charges.data[0]) charge = pi.charges.data[0];
          const chargeId = charge ? charge.id : (pi && typeof pi.latest_charge === 'string' ? pi.latest_charge : null);
          const hasBt = c => !!(c && c.balance_transaction && typeof c.balance_transaction === 'object');
          if (chargeId && !hasBt(charge)) {
            charge = await stripeGet('charges/' + encodeURIComponent(chargeId) + '?expand[]=balance_transaction', secret) || charge;
          }
          if (charge && charge.payment_method_details && charge.payment_method_details.type) {
            type = charge.payment_method_details.type;
          }
          if (hasBt(charge)) {
            const bt = charge.balance_transaction;
            if (typeof bt.fee === 'number' && typeof bt.amount === 'number') {
              return { actual: true, fee: bt.fee / 100, charged: bt.amount / 100, type: type || labelType };
            }
          }
        } catch (e) { console.error('Stripe fee lookup error:', e); }
        // Balance transaction can lag the payment by a moment — one short retry.
        if (attempt === 0) await new Promise(r => setTimeout(r, 1200));
      }
    }

    const estType = type || labelType;
    const rate = FEE_ESTIMATE[estType] || FEE_ESTIMATE.default;
    const charged = Number(order.depositPaid) > 0 ? Number(order.depositPaid) : Number(order.total || 0);
    if (!(charged > 0)) return null;
    return {
      actual: false,
      fee: Math.round((charged * rate.pct + rate.fixed) * 100) / 100,
      charged,
      type: estType,
    };
  } catch (e) {
    console.error('getStripeFee error:', e);
    return null;
  }
}

// ─── Internal notification email ───────────────────────────────────────────────
function buildInternalEmail(order, tdgOrder, tdgError, feeInfo, readerLink, bookLink) {
  const tdgRef = extractTDGRef(tdgOrder) || 'NOT FOUND';
  const tdgStatus = tdgError
    ? `FAILED &mdash; TDG order did not go through: ${JSON.stringify(tdgError)}`
    : tdgOrder?.skipped
    ? `SKIPPED &mdash; ${tdgOrder.reason}`
    : `TDG Order placed: ${tdgRef}`;
  const tdgColor = tdgError ? '#b91c1c' : tdgOrder?.skipped ? '#a16207' : '#15803d';

  const t = (!tdgError && tdgOrder && !tdgOrder.skipped) ? tdgOrder : null;
  const cost = t ? {
    subtotal: Number(t.subtotal || 0),
    shipping: Number(t.shipping || 0),
    fees:     Number(t.fees || 0),
    tax:      Number(t.tax || 0),
    total:    Number(t.total || 0),
    currency: t.currency || 'CAD',
    orderNum: t.orderNumber || '-',
    ref:      t.reference || '-',
  } : null;

  const money = n => `$${Number(n).toFixed(2)}`;

  // ── Order date ──────────────────────────────────────────────────────────
  // Prefer the date the browser stamped on the order; fall back to now, in
  // Eastern time so it always matches shop time rather than UTC.
  let orderDateStr = '';
  let orderDateShort = '';
  try {
    const d = order.orderDate ? new Date(order.orderDate) : new Date();
    const valid = !isNaN(d.getTime()) ? d : new Date();
    orderDateStr = valid.toLocaleString('en-CA', {
      timeZone: 'America/Toronto',
      weekday: 'short', year: 'numeric', month: 'short', day: 'numeric',
      hour: 'numeric', minute: '2-digit',
    });
    orderDateShort = valid.toLocaleDateString('en-CA', {
      timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit',
    });
  } catch (e) {
    orderDateStr = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    orderDateShort = new Date().toISOString().slice(0, 10);
  }

  const itemsHtml = (order.tires || [])
    .map(t => `${t.qty}&times; ${t.brand} ${t.name} <span style="color:#555">(${t.size || (t.diameter + '\"')})</span>`)
    .join('<br>');

  // Plain-text goods description — one of the five fields Ontario requires on
  // the record for a First Nations point-of-sale exemption.
  const goodsDesc = (order.tires || [])
    .map(t => `${t.qty}x ${t.brand} ${t.name} ${t.size || (t.diameter + '"')}`)
    .join('; ') || 'Tires';

  const phoneDigits = String(order.customerPhone || '').replace(/\D/g, '');

  // ── Print-friendly palette ──────────────────────────────────────────────
  const cardStyle = 'background:#ffffff;border:1px solid #cccccc;border-radius:4px;padding:14px 18px;margin-bottom:12px';
  const hdrStyle  = 'font-size:11px;text-transform:uppercase;letter-spacing:1px;color:#555555;margin-bottom:9px;font-weight:700;border-bottom:1px solid #e5e5e5;padding-bottom:5px';
  const rowLbl    = 'padding:5px 0;color:#555555;width:52%;font-size:13px';
  const rowVal    = 'padding:5px 0;text-align:right;color:#111111;font-size:13px;font-weight:600';

  const lugSpec = (order.vehicleYear && order.vehicleMake && order.vehicleModel)
    ? findLug({ year: order.vehicleYear, make: order.vehicleMake, model: order.vehicleModel })
    : null;
  let lugRowHtml = '';
  if (order.vehicle) {
    if (lugSpec) {
      const specTxt = [lugSpec.thread, lugSpec.hexMm ? lugSpec.hexMm + 'mm hex' : null, lugSpec.seat, lugSpec.type].filter(Boolean).join(' &middot; ');
      const badge = lugSpec.kit
        ? '<span style="color:#15803d;font-size:11px;font-weight:700;margin-left:6px">IN STOCK &middot; ' + lugSpec.kit + '</span>'
        : '<span style="border:1px solid #b91c1c;color:#b91c1c;font-size:11px;font-weight:700;padding:1px 5px;border-radius:3px;margin-left:6px">NOT IN LUG STOCK</span>';
      lugRowHtml = '<tr><td style="' + rowLbl + '">Lug Spec</td><td style="' + rowVal + '">' + specTxt + badge + '</td></tr>'
        + (lugSpec.note ? '<tr><td></td><td style="padding:0 0 5px;text-align:right;color:#555;font-size:11px;font-weight:400">' + lugSpec.note + '</td></tr>' : '');
    } else {
      lugRowHtml = '<tr><td style="' + rowLbl + '">Lug Spec</td><td style="' + rowVal + ';color:#555;font-weight:400">Unknown &mdash; check at write-up</td></tr>';
    }
  }

  // ── Lug nuts sold with new wheels (order.lugNuts, set at checkout) ───────
  // Nothing here is ordered automatically. This row only tells Caleb what to
  // order and from where: TDG carries conical and ball-seat kits, but NOT
  // flat (mag/washer) seat nuts, so those come from Amazon.
  // Count and seat come from the wheel; thread comes from the vehicle.
  let lugOrderRowHtml = '';
  if (Array.isArray(order.lugNuts) && order.lugNuts.length) {
    const clean = v => String(v == null ? '' : v).replace(/[<>&"']/g, '').slice(0, 60);
    const badgeRed = 'border:1px solid #b91c1c;color:#b91c1c;font-size:11px;font-weight:700;padding:1px 5px;border-radius:3px;margin-left:6px';
    const badgeGrn = 'color:#15803d;font-size:11px;font-weight:700;margin-left:6px';
    lugOrderRowHtml = order.lugNuts.slice(0, 6).map(l => {
      const n = Math.max(0, Math.min(99, parseInt(l && l.n, 10) || 0));
      const raw = String((l && l.seat) || '').toLowerCase();
      const seat = /flat|mag|washer|shank/.test(raw) ? 'flat'
                 : /ball|radius|sphere/.test(raw) ? 'ball'
                 : /con|taper|60/.test(raw) ? 'conical' : '';
      const isBolt = !!(lugSpec && lugSpec.type === 'bolt');
      const thread = lugSpec && lugSpec.thread ? lugSpec.thread : '';
      const seatTxt = seat === 'flat' ? 'flat seat (mag with washer)'
                    : seat === 'ball' ? 'ball seat'
                    : seat === 'conical' ? 'conical seat' : 'seat unknown';
      let badge;
      if (seat === 'flat') {
        badge = '<span style="' + badgeRed + '">ORDER FROM AMAZON</span>';
      } else if (seat === 'conical' || seat === 'ball') {
        const kit = thread ? matchStockKit({ thread, seat, type: isBolt ? 'bolt' : 'nut' }) : null;
        badge = kit ? '<span style="' + badgeGrn + '">TDG &middot; ' + kit + '</span>'
                    : '<span style="' + badgeRed + '">ORDER FROM TDG</span>';
      } else {
        badge = '<span style="' + badgeRed + '">CHECK WHEEL SEAT</span>';
      }
      const main = (n || '?') + ' &times; ' + (thread || 'thread: check vehicle') + ' ' + seatTxt + (isBolt ? ' bolt' : ' nut');
      const sub = [seat === 'flat' ? 'TDG does not carry flat-seat nuts' : '', clean(l && l.wheel) ? 'for ' + clean(l.wheel) : ''].filter(Boolean).join(' &middot; ');
      return '<tr><td style="' + rowLbl + '">Lug nuts to order</td><td style="' + rowVal + '">' + main + badge + '</td></tr>'
        + (sub ? '<tr><td></td><td style="padding:0 0 5px;text-align:right;color:#555;font-size:11px;font-weight:400">' + sub + '</td></tr>' : '');
    }).join('');
  }

  // Everything the customer is charged before tax: tires + install + add-ons,
  // less any promo discount. This is the line the HST is calculated on.
  const preTaxSubtotal = Number(order.subtotal || 0)
                       + Number(order.installTotal || 0)
                       + Number(order.addonTotal || 0)
                       - Number(order.discount || 0);

  // ── Margin, HST excluded on both sides ──────────────────────────────────
  // HST collected from the customer is remitted and HST paid to TDG comes back
  // as an ITC, so neither is margin. Pre-tax margin = pre-tax revenue minus
  // TDG subtotal + shipping + fees. Net margin then takes off the Stripe fee.
  const costPreTax   = cost ? (cost.subtotal + cost.shipping + cost.fees) : null;
  const margin       = (cost && preTaxSubtotal > 0) ? (preTaxSubtotal - costPreTax) : null;
  const pctOfRevenue = n => (preTaxSubtotal > 0 ? Math.round((n / preTaxSubtotal) * 100) : null);
  const marginPct    = margin !== null ? pctOfRevenue(margin) : null;

  const hasFee    = !!(feeInfo && !feeInfo.none && typeof feeInfo.fee === 'number');
  const noStripe  = !!(feeInfo && feeInfo.none);
  const feeAmt    = hasFee ? feeInfo.fee : 0;
  const feeMethod = hasFee ? (FEE_LABELS[feeInfo.type] || feeInfo.type || 'Card') : '';
  const feeRate   = (hasFee && feeInfo.charged > 0) ? ((feeAmt / feeInfo.charged) * 100).toFixed(1) + '%' : '';
  const feeLabel  = hasFee
    ? `Stripe fee &mdash; ${feeMethod}${feeRate ? ` (${feeRate})` : ''}${feeInfo.actual ? '' : ' <span style="color:#a16207;font-weight:700">EST.</span>'}`
    : 'Stripe fee';
  const feeValue  = hasFee ? `-${money(feeAmt)}` : (noStripe ? '$0.00 (no Stripe payment)' : 'unknown &mdash; check Stripe');
  const netMargin    = (margin !== null && (hasFee || noStripe)) ? (margin - feeAmt) : null;
  const netMarginPct = netMargin !== null ? pctOfRevenue(netMargin) : null;
  const netColor     = (netMargin !== null && netMargin < 0) ? '#b91c1c' : '#15803d';
  const ps           = payState(order);
  const isDeposit    = ps.state === 'DEPOSIT';

  const marginNote = 'Pre-tax margin = customer subtotal before tax &minus; TDG subtotal, shipping and fees. HST is left out on both sides: what the customer paid is remitted and what TDG charged comes back as an ITC. '
    + (hasFee
        ? (feeInfo.actual
            ? `Stripe fee is the actual fee Stripe kept on the ${money(feeInfo.charged)} charged.`
            : `Stripe fee is an ESTIMATE on the ${money(feeInfo.charged)} charged (Stripe had not posted the actual fee yet) &mdash; confirm in the Stripe dashboard.`)
        : (noStripe ? 'No Stripe payment on this order, so no processing fee.' : 'Stripe fee could not be read, so net margin is not shown.'))
    + (isDeposit && hasFee ? ' The fee so far covers the deposit only; a balance paid by card will add another fee.' : '');

  // ── Tax line: 13% HST normally, 5% GST on a verified status exemption ────
  const isStatusExempt = order.statusExempt === true || order.statusExempt === 'true';
  const taxRatePct = isStatusExempt ? '5' : (order.taxRatePct || '13');
  const taxLabel = isStatusExempt ? `GST (${taxRatePct}%) &mdash; status exempt` : `HST (${taxRatePct}%)`;

  const statusBlock = isStatusExempt ? `
  <!-- Ontario First Nations point-of-sale exemption record -->
  <div style="background:#ffffff;border:2px solid #111111;border-radius:4px;padding:14px 18px;margin-bottom:12px">
    <div style="${hdrStyle}">First Nations Exemption &mdash; Audit Record</div>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="${rowLbl}">Purchase date</td><td style="${rowVal}">${orderDateShort}</td></tr>
      <tr><td style="${rowLbl}">Customer name</td><td style="${rowVal}">${order.statusName || order.customerName || '-'}</td></tr>
      <tr><td style="${rowLbl}">Status card #</td><td style="${rowVal};font-family:monospace">${order.statusCard || '-'}</td></tr>
      <tr><td style="${rowLbl}">Band registry #</td><td style="${rowVal};font-family:monospace">${order.statusBand || '-'}</td></tr>
      <tr><td style="${rowLbl}">Goods / services</td><td style="${rowVal};font-weight:400">${goodsDesc}</td></tr>
    </table>
    <div style="font-size:11px;color:#555;margin-top:9px;line-height:1.45">
      8% provincial portion relieved at point of sale. Report the full 13% on line 105 of the HST return and claim
      ${money(preTaxSubtotal * 0.08)}
      back on line 111. Keep this sheet for audit.
    </div>
  </div>` : '';

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  @media print {
    body { padding:0 !important; }
    .no-print { display:none !important; }
    div[style*="border"] { break-inside: avoid; page-break-inside: avoid; }
  }
</style>
</head>
<body style="font-family:'Helvetica Neue',Arial,sans-serif;background:#ffffff;color:#111111;padding:20px;margin:0">
<div style="max-width:640px;margin:0 auto">

  <div style="border-bottom:3px solid #111111;padding-bottom:10px;margin-bottom:14px">
    <h2 style="color:#111111;margin:0 0 4px;font-size:21px;font-weight:800">New Order &mdash; ${order.orderNumber}${order.invoiceNumber ? ` &middot; Invoice #${order.invoiceNumber}` : ' <span style="color:#b91c1c;font-size:13px">(NO INVOICE # &mdash; check INVOICE_DB binding)</span>'}</h2>
    <div style="font-size:13px;color:#333333;font-weight:600">${orderDateStr}</div>
    <div style="margin-top:5px;color:${tdgColor};font-size:13px;font-weight:600">${tdgStatus}</div>
  </div>

  <!-- Customer -->
  <div style="${cardStyle}">
    <div style="${hdrStyle}">Customer</div>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="${rowLbl}">Order date</td><td style="${rowVal}">${orderDateStr}</td></tr>
      <tr><td style="${rowLbl}">Name</td><td style="${rowVal}">${order.customerName || '-'}</td></tr>
      <tr><td style="${rowLbl}">Email</td><td style="${rowVal}">${order.customerEmail ? `<a href="mailto:${order.customerEmail}" style="color:#111111;text-decoration:none">${order.customerEmail}</a>` : '-'}</td></tr>
      <tr><td style="${rowLbl}">Phone</td><td style="${rowVal}">${order.customerPhone ? `<a href="tel:${phoneDigits}" style="color:#111111;text-decoration:none">${order.customerPhone}</a>` : '-'}</td></tr>
      <tr><td style="${rowLbl}">Vehicle</td><td style="${rowVal}">${order.vehicle || '-'}</td></tr>
      ${lugRowHtml}
      ${lugOrderRowHtml}
    </table>
  </div>

  ${bookLink ? bookLink.html : ''}

  <!-- Items -->
  <div style="${cardStyle}">
    <div style="${hdrStyle}">Items</div>
    <div style="font-size:14px;line-height:1.7;color:#111111">${itemsHtml || '-'}</div>
    <div style="margin-top:9px;font-size:13px;color:#555555">Add-ons: <span style="color:#111111;font-weight:600">${order.addons || 'None'}</span></div>
  </div>

  ${statusBlock}

  <!-- Customer charge breakdown -->
  <div style="${cardStyle}">
    <div style="${hdrStyle}">Customer Charged</div>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="${rowLbl}">Subtotal (tires)</td><td style="${rowVal}">${money(order.subtotal || 0)}</td></tr>
      <tr><td style="${rowLbl}">Installation</td><td style="${rowVal}">${money(order.installTotal || 0)}</td></tr>
      ${order.discount && Number(order.discount) > 0 ? `<tr><td style="padding:5px 0;color:#15803d;font-size:13px">Discount${order.discountCode ? ` (${order.discountCode})` : ''}</td><td style="padding:5px 0;text-align:right;color:#15803d;font-size:13px;font-weight:600">-${money(order.discount)}</td></tr>` : ''}
      ${order.addonTotal > 0 ? `<tr><td style="${rowLbl}">Add-ons</td><td style="${rowVal}">${money(order.addonTotal)}</td></tr>` : ''}
      <tr style="border-top:1px solid #cccccc">
        <td style="padding:8px 0 5px;color:#111111;font-size:13px;font-weight:700">Subtotal before tax</td>
        <td style="padding:8px 0 5px;text-align:right;color:#111111;font-size:13px;font-weight:700">${money(preTaxSubtotal)}</td>
      </tr>
      <tr><td style="${rowLbl}">${taxLabel}</td><td style="${rowVal}">${money(order.tax || 0)}</td></tr>
      <tr style="border-top:2px solid #111111">
        <td style="padding:9px 0 0;color:#111111;font-weight:700;font-size:14px">${ps.state !== 'PAID' ? 'Order Total' : (ps.offline ? `Total Paid (${ps.via})` : 'Total Charged')}</td>
        <td style="padding:9px 0 0;text-align:right;color:#111111;font-weight:800;font-size:17px">${money(order.total || 0)} ${order.currency || 'CAD'}</td>
      </tr>
      ${ps.state === 'DEPOSIT' ? `<tr>
        <td style="padding:5px 0 0;color:#15803d;font-weight:700;font-size:13px">Deposit ${ps.offline ? `Received (${ps.via})` : 'Paid (Stripe)'}</td>
        <td style="padding:5px 0 0;text-align:right;color:#15803d;font-weight:800;font-size:15px">${money(ps.paid)}</td>
      </tr>
      <tr>
        <td style="padding:5px 0 0;color:#b91c1c;font-weight:800;font-size:14px">BALANCE OWING AT INSTALL${order.balanceBy === 'e-transfer' ? ' (E-TRANSFER ONLY)' : ''}</td>
        <td style="padding:5px 0 0;text-align:right;color:#b91c1c;font-weight:900;font-size:17px">${money(ps.due)}</td>
      </tr>` : ''}
      ${ps.state === 'OWING' ? `<tr>
        <td style="padding:5px 0 0;color:#b91c1c;font-weight:800;font-size:14px">UNPAID &mdash; COLLECT AT PICKUP</td>
        <td style="padding:5px 0 0;text-align:right;color:#b91c1c;font-weight:900;font-size:17px">${money(ps.due)}</td>
      </tr>` : ''}
    </table>
  </div>

  ${readerLink ? readerLink.html : ''}

  ${order.invoiceNumber ? `
  <!-- Edit the invoice in AI Bookkeeper (shop copy only): add TPMS, take off install, change a price, then save and send -->
  <div style="margin:0 0 16px;text-align:center">
    <a href="https://aibookkeeper.ca/app#invoice=${encodeURIComponent(order.invoiceNumber)}&order=${encodeURIComponent(order.orderNumber || '')}" style="display:inline-block;background:#ffffff;color:#111111;border:2px solid #111111;text-decoration:none;font-weight:800;font-size:14px;padding:10px 22px">&#9999;&#65039; Edit invoice #${order.invoiceNumber}</a>
    <div style="font-size:12px;color:#666;margin-top:6px">Opens AI Bookkeeper. Add a TPMS, take off install, change a price, then save and send. The books follow.</div>
  </div>` : ''}

  ${cost ? `
  <!-- PC Tires cost (TDG) -->
  <div style="${cardStyle}">
    <div style="${hdrStyle}">PC Tires Cost (TDG)</div>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="${rowLbl}">TDG Order #</td><td style="${rowVal};font-family:monospace;font-size:12px">${cost.orderNum}</td></tr>
      <tr><td style="${rowLbl}">Reference</td><td style="${rowVal};font-family:monospace;font-size:12px">${cost.ref}</td></tr>
      <tr><td style="${rowLbl}">Subtotal</td><td style="${rowVal}">${money(cost.subtotal)}</td></tr>
      ${cost.shipping > 0 ? `<tr><td style="${rowLbl}">Shipping</td><td style="${rowVal}">${money(cost.shipping)}</td></tr>` : ''}
      ${cost.fees > 0 ? `<tr><td style="${rowLbl}">Fees</td><td style="${rowVal}">${money(cost.fees)}</td></tr>` : ''}
      <tr><td style="${rowLbl}">HST (TDG paid)</td><td style="${rowVal}">${money(cost.tax)}</td></tr>
      <tr style="border-top:1px solid #cccccc">
        <td style="padding:9px 0 0;color:#111111;font-weight:700;font-size:14px">Total Cost</td>
        <td style="padding:9px 0 0;text-align:right;color:#111111;font-weight:800;font-size:15px">${money(cost.total)} ${cost.currency}</td>
      </tr>
      ${margin !== null ? `<tr>
        <td style="padding:9px 0 0;color:#111111;font-weight:700;font-size:13px">Pre-tax margin</td>
        <td style="padding:9px 0 0;text-align:right;color:#111111;font-weight:700;font-size:14px">${money(margin)}${marginPct !== null ? ` <span style="color:#555;font-weight:500;font-size:12px">(${marginPct}%)</span>` : ''}</td>
      </tr>
      <tr>
        <td style="padding:5px 0 0;color:#555555;font-size:13px">${feeLabel}</td>
        <td style="padding:5px 0 0;text-align:right;color:${hasFee ? '#b91c1c' : '#555555'};font-size:13px;font-weight:600">${feeValue}</td>
      </tr>
      ${netMargin !== null ? `<tr style="border-top:1px solid #cccccc">
        <td style="padding:7px 0 0;color:${netColor};font-weight:700;font-size:14px">Net Margin</td>
        <td style="padding:7px 0 0;text-align:right;color:${netColor};font-weight:800;font-size:17px">${money(netMargin)}${netMarginPct !== null ? ` <span style="color:#555;font-weight:500;font-size:12px">(${netMarginPct}%)</span>` : ''}</td>
      </tr>` : ''}` : ''}
    </table>
    ${margin !== null ? `<div style="font-size:11px;color:#555555;margin-top:8px;line-height:1.4">${marginNote}</div>` : ''}
  </div>` : ''}

  <!-- Install + source -->
  <div style="${cardStyle}">
    <div style="${hdrStyle}">Install &amp; Source</div>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="${rowLbl}">Install</td><td style="${rowVal}">${order.appointmentDate ? `${order.appointmentDate} at ${order.appointmentTime} &mdash; ${order.serviceName}` : 'Not booked'}</td></tr>
      <tr><td style="${rowLbl}">Payment</td><td style="${rowVal}">${order.paymentMethod || 'Card'}</td></tr>
      ${(margin === null && hasFee) ? `<tr><td style="${rowLbl}">${feeLabel}</td><td style="${rowVal}">${feeValue}</td></tr>` : ''}
      <tr><td style="${rowLbl}">Search Method</td><td style="${rowVal}">${order.searchMethod || '-'}</td></tr>
      <tr><td style="${rowLbl}">CASL Opt-in</td><td style="${rowVal}">${order.caslOptIn ? 'Yes' : 'No'}</td></tr>
    </table>
  </div>

  <div style="border-top:1px solid #cccccc;margin-top:14px;padding-top:9px;font-size:11px;color:#555555;text-align:center">
    PC Tires &middot; 7144 Grande River Line, Pain Court, ON &middot; 519-397-4686
  </div>

</div>
</body>
</html>`;
}

async function sendEmail(resendKey, { to, subject, html }) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${resendKey}`,
      'Content-Type': 'application/json',
    },
    // orders@pctires.ca only SENDS (Resend). The confirmation tells customers to
    // "just reply to this email", so replies have to land somewhere real.
    body: JSON.stringify({ from: FROM_EMAIL, to, subject, html, reply_to: REPLY_TO }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Resend error: ${JSON.stringify(data)}`);
  return data;
}

// ─── High-level: place TDG order + send both emails, with durable dedup ────────
// Called by send-order-email.js (client path) AND stripe-webhook.js (durable path).
// Whichever runs first records a `done:<key>` marker; the other returns { duplicate:true }.
export async function processOrder(order, env) {
  // Normalise vehicle string
  order.vehicle = [order.vehicleYear, order.vehicleMake, order.vehicleModel, order.vehicleTrim]
    .filter(Boolean).join(' ') || order.vehicle || '';

  const key = order.paymentIntentId || order.orderNumber || null;

  const existing = await checkDone(env, key);
  if (existing) {
    console.log('Duplicate order suppressed for key:', key);
    return { ...existing, duplicate: true };
  }
  if (!(await claimOrder(env, key))) {
    console.log('Duplicate order suppressed (D1 claim) for key:', key);
    return { success: true, orderNumber: order.orderNumber, pending: true, duplicate: true };
  }

  // Reserve the key IMMEDIATELY — before placing the TDG order or sending any email —
  // so the two paths that call processOrder (the browser via send-order-email.js AND
  // the Stripe webhook, which fire near-simultaneously on a card order) can't both
  // slip past the check above and place the order twice / send duplicate emails.
  // Whichever path writes this marker first wins; the other sees it and returns
  // { duplicate: true }. The marker is overwritten with the final result at the end.
  if (key) {
    await recordDone(env, key, { success: true, orderNumber: order.orderNumber, pending: true });
  }

  const skipTdg = env && (env.SKIP_TDG === '1' || env.SKIP_TDG === true);

  // 1. Place TDG order (unless test flag)
  let tdgOrder = null, tdgError = null;
  if (skipTdg) {
    tdgOrder = { skipped: true, reason: 'SKIP_TDG flag set (test mode) — no live TDG order placed' };
  } else {
    try {
      tdgOrder = await placeTDGOrder(order, env.TDG_API_KEY);
      if (tdgOrder.error) { tdgError = tdgOrder; tdgOrder = null; }
    } catch (e) {
      tdgError = { message: e.message };
      console.error('TDG order error:', e);
    }
  }

  // Sequential invoice number (CRA). Issued once per order; a re-run gets the same number.
  try {
    const ps0 = payState(order);
    const inv = await issueInvoice(env, {
      ref: 'order:' + order.orderNumber, kind: 'order', orderNumber: order.orderNumber,
      customer: order.customerName, email: order.customerEmail,
      description: (order.tires || []).map(t => `${t.qty}x ${t.brand} ${t.name} ${t.size || ''}`.trim()).join('; ') || 'Tires and installation',
      preTax: Number(order.subtotal || 0) + Number(order.installTotal || 0) + Number(order.addonTotal || 0) - Number(order.discount || 0),
      tax: order.tax, total: order.total,
    });
    if (inv) {
      order.invoiceNumber = inv;
      if (ps0.paid > 0) {
        await recordPayment(env, { id: 'order:' + order.orderNumber + ':initial', invoice: inv, method: ps0.via || 'Card', amount: ps0.paid, stripePi: order.paymentIntentId || null });
      }
    }
  } catch (e) { console.error('Invoice number error:', e); }

  const RESEND_API_KEY = env.RESEND_API_KEY;

  // 2. Customer confirmation email
  if (order.customerEmail) {
    try {
      await sendEmail(RESEND_API_KEY, {
        to: order.customerEmail,
        subject: `✅ Order Confirmed — ${order.orderNumber} · PC Tires`,
        html: buildCustomerEmail(order, tdgOrder),
      });
    } catch (e) { console.error('Customer email error:', e); }
  }

  // 3. Internal notification (with the Stripe fee on this payment, so the
  //    margin shown is net of processing). Looked up here, after the TDG order
  //    and customer email, to give Stripe time to post the balance transaction.
  const feeInfo = await getStripeFee(order, env);
  // Card reader: "Take payment at reader" button for anything still owing.
  const readerLink = await prepareReaderLink(order, env, payState(order));
  // Owner: "Book install appointment" button (opens pctires.ca/book for this order).
  const bookLink = await prepareBookLink(order, env);
  try {
    await sendEmail(RESEND_API_KEY, {
      to: NOTIFY_EMAILS,
      subject: `🛞 New Order ${order.orderNumber}${orderSubjectFlag(order)}${tdgError ? ' ⚠️ TDG FAILED' : ''} — ${order.customerName}`,
      html: buildInternalEmail(order, tdgOrder, tdgError, feeInfo, readerLink, bookLink),
    });
  } catch (e) { console.error('Internal email error:', e); }

  const result = {
    success: true,
    orderNumber: order.orderNumber,
    tdg: tdgOrder?.order || null,
    tdgError: tdgError || null,
    tdgSkipped: tdgOrder?.skipped || false,
  };

  await recordDone(env, key, result);
  return result;
}

export { md5, computeOrderHash, placeTDGOrder, extractTDGRef, buildCustomerEmail, buildInternalEmail, sendEmail, getStripeFee, payState, orderSubjectFlag };
