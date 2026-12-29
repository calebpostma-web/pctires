/**
 * Owner appointment booking — shared helpers.
 *
 * Imported by:
 *   - order-core.js  puts a "Book install appointment" button in the internal
 *                    New Order email and saves a customer snapshot for the page
 *   - book-appt.js   the API behind pctires.ca/book
 *
 * KV keys (binding ORDERS_KV):
 *   bk:order:<orderNumber>   customer + tires snapshot for the booking page (365 days)
 *   bk:appt:<orderNumber>    last appointment booked from the page (365 days)
 *
 * The email button carries a per-order signed token (same secret as the card
 * reader links: READER_LINK_SECRET, falling back to OWNER_PASSWORD), so it works
 * from the email without signing in. Customers never see this button.
 */

import { SITE, esc } from './reader-core.js';

export const BOOK_TTL = 365 * 24 * 3600;

function enc(s) { return new TextEncoder().encode(String(s)); }

function b64url(buf) {
  let bin = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hmac(message, secret) {
  const key = await crypto.subtle.importKey('raw', enc(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc(message)));
}

function linkSecret(env) { return (env && (env.READER_LINK_SECRET || env.OWNER_PASSWORD)) || ''; }

export async function bookLinkToken(orderNumber, env) {
  const s = linkSecret(env);
  if (!s || !orderNumber) return '';
  return (await hmac('book:' + orderNumber, s)).slice(0, 24);
}

export async function verifyBookLink(orderNumber, token, env) {
  try {
    if (!orderNumber || !token) return false;
    const expected = await bookLinkToken(orderNumber, env);
    const got = String(token);
    if (!expected || expected.length !== got.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ got.charCodeAt(i);
    return diff === 0;
  } catch (e) { return false; }
}

// What the booking page needs from an order — nothing else.
export function bookSnapshot(order) {
  return {
    orderNumber: String(order.orderNumber || ''),
    invoiceNumber: order.invoiceNumber || '',
    customerName: order.customerName || '',
    customerPhone: order.customerPhone || '',
    customerEmail: order.customerEmail || '',
    vehicle: order.vehicle || '',
    tires: (order.tires || []).map(t => `${t.qty}x ${t.brand || ''} ${t.name || ''} ${t.size || (t.diameter ? t.diameter + '"' : '')}`.replace(/\s+/g, ' ').trim()),
    installation: !!(order.installation === true || order.installation === 'true' || order.appointmentDate),
    serviceName: order.serviceName || '',
    appointmentDate: order.appointmentDate || '',
    appointmentTime: order.appointmentTime || '',
    savedAt: new Date().toISOString(),
  };
}

// Called from order-core.processOrder. Never throws — a failure here must not
// stop the order email going out.
export async function prepareBookLink(order, env) {
  try {
    if (!env || !order || !order.orderNumber) return null;
    const snap = bookSnapshot(order);
    if (env.ORDERS_KV) {
      try { await env.ORDERS_KV.put('bk:order:' + snap.orderNumber, JSON.stringify(snap), { expirationTtl: BOOK_TTL }); }
      catch (e) { console.error('Book snapshot KV error:', e); }
    }
    const t = await bookLinkToken(snap.orderNumber, env);
    if (!t) return null;
    const url = SITE + '/book?o=' + encodeURIComponent(snap.orderNumber) + '&t=' + t;
    return { url, html: bookButtonHtml(url, snap) };
  } catch (e) {
    console.error('Book link error:', e);
    return null;
  }
}

export function bookButtonHtml(url, snap) {
  const booked = snap && snap.appointmentDate;
  const label = booked ? 'Change install appointment' : 'Book install appointment';
  const sub = booked
    ? `Customer picked ${esc(snap.appointmentDate)}${snap.appointmentTime ? ' at ' + esc(snap.appointmentTime) : ''}. Tap to move it.`
    : 'Tires in? Call the customer, then tap to put them on the schedule (any day, any time).';
  return `
  <!-- Owner: book the install from this email -->
  <div style="margin:0 0 12px;text-align:center">
    <a href="${esc(url)}" style="display:block;background:#f5c518;color:#111111;text-decoration:none;font-weight:800;font-size:16px;padding:14px 18px;border-radius:4px">&#128197; ${label}</a>
    <div style="font-size:11px;color:#555555;margin-top:6px">${sub}</div>
  </div>`;
}
