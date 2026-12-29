/**
 * Cloudflare Pages Function: /book-appt  — owner appointment booking API
 * Page: /book (book.html)
 *
 *   GET  /book-appt?o=<order>&t=<link token>      load the order for the page
 *        (or header X-Owner-Token: <owner session token> instead of t)
 *   POST /book-appt  JSON { o, t | ownerToken, date:'YYYY-MM-DD', time:'3:00 PM',
 *                           name, phone, email, vehicle, service, notes,
 *                           textCustomer, emailCustomer }
 *
 * Who can book: the signed link in the internal New Order email (for that one
 * order), or a signed-in owner (any order, or none — walk-ins / phone calls).
 * No business-hours rules apply here: the owner can book any day, any time.
 *
 * Where the booking goes: the PC Tires Customer List sheet (same Apps Script
 * web app the website already posts to), so it shows on the Dispatch board and
 * in the 7 PM schedule email. With the Dec 8 2026 Code.gs, a booking for a
 * website order MOVES that order's own Appointment Date/Time on the Orders tab
 * (no duplicate); with the older Code.gs it lands on the Service Bookings tab.
 */

import { verifyOwnerToken } from './owner-token.js';
import { verifyBookLink, BOOK_TTL } from './book-core.js';

const SHEET_WEBAPP = 'https://script.google.com/macros/s/AKfycbyYNGjt0JIz1NTFeWgal4aMUp49Nyy-ceE8Y-MB3kpA6QWsFkdzWRG0EASapp-46cZ8/exec';
const FROM_EMAIL = 'orders@pctires.ca';
const REPLY_TO = 'contact@pctires.ca';
const SHOP_PHONE = '519-397-4686';
const SHOP_ADDR = '7144 Grande River Line, Pain Court';
const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const MON3 = MONTHS.map(m => m.slice(0, 3));
const DAY3 = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

const HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
function json(obj, status = 200) { return new Response(JSON.stringify(obj), { status, headers: HEADERS }); }

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function clip(s, n) { return String(s == null ? '' : s).trim().slice(0, n); }

export function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('1')) d = d.slice(1);
  if (d.length !== 10 || d[0] === '0' || d[0] === '1') return null;
  return d;
}

// '2026-12-12' -> { label:'December 12, 2026', short:'Sat Dec 12', ymd, dow }
export function parseYmd(s) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  const dt = new Date(Date.UTC(y, mo - 1, d, 12));
  if (dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return { ymd: s, y, mo, d, dow: dt.getUTCDay(), label: `${MONTHS[mo - 1]} ${d}, ${y}`, short: `${DAY3[dt.getUTCDay()]} ${MON3[mo - 1]} ${d}` };
}

// '3:00 PM' / '3:00pm' / '15:00' -> { label:'3:00 PM', min: 900 }
export function parseTime(s) {
  const m = String(s || '').trim().match(/^(\d{1,2}):(\d{2})\s*([AaPp][Mm])?$/);
  if (!m) return null;
  let h = +m[1]; const mi = +m[2]; const ap = (m[3] || '').toUpperCase();
  if (mi > 59) return null;
  if (ap) { if (h < 1 || h > 12) return null; if (ap === 'PM' && h !== 12) h += 12; if (ap === 'AM' && h === 12) h = 0; }
  else if (h > 23) return null;
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return { label: `${h12}:${String(mi).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`, min: h * 60 + mi };
}

// GSM-7-safe, single segment.
export function smsText(service, when) {
  const what = /install/i.test(service || '') || !service ? 'tire install' : 'appointment';
  let msg = `PC Tires: your ${what} is booked for ${when}. ${SHOP_ADDR}. Need to change it? Call or text ${SHOP_PHONE}.`;
  if (msg.length > 160) msg = `PC Tires: your ${what} is booked for ${when}. ${SHOP_ADDR}. Questions? ${SHOP_PHONE}`;
  return msg.replace(/[^\x20-\x7E]/g, '').slice(0, 160);
}

async function loadOrder(env, o) {
  if (!env.ORDERS_KV || !o) return { order: null, appt: null };
  let order = null, appt = null;
  try { const v = await env.ORDERS_KV.get('bk:order:' + o); if (v) order = JSON.parse(v); } catch (e) {}
  if (!order) {
    // Older orders: fall back to the card-reader snapshot if one exists.
    try {
      const v = await env.ORDERS_KV.get('rd:order:' + o);
      if (v) {
        const r = JSON.parse(v);
        order = {
          orderNumber: r.orderNumber || o, invoiceNumber: r.invoiceNumber || '',
          customerName: r.customerName || '', customerPhone: r.customerPhone || '', customerEmail: r.customerEmail || '',
          vehicle: r.vehicle || '',
          tires: (r.tires || []).map(t => `${t.qty || ''}x ${t.brand || ''} ${t.name || ''} ${t.size || ''}`.replace(/\s+/g, ' ').trim()),
          installation: true, appointmentDate: '', appointmentTime: '', fromReader: true,
        };
      }
    } catch (e) {}
  }
  try { const v = await env.ORDERS_KV.get('bk:appt:' + o); if (v) appt = JSON.parse(v); } catch (e) {}
  return { order, appt };
}

async function authorise(env, o, linkToken, ownerToken) {
  if (ownerToken && await verifyOwnerToken(ownerToken, env)) return 'owner';
  if (o && linkToken && await verifyBookLink(o, linkToken, env)) return 'link';
  return null;
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const o = clip(url.searchParams.get('o'), 40);
  const who = await authorise(env, o, url.searchParams.get('t'), request.headers.get('X-Owner-Token'));
  if (!who) return json({ ok: false, error: o ? 'This booking link is not valid. Sign in as owner instead.' : 'Sign in as owner.' }, 401);
  const { order, appt } = await loadOrder(env, o);
  return json({ ok: true, who, order, appt });
}

async function postToSheet(payload) {
  const r = await fetch(SHEET_WEBAPP, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    redirect: 'follow',
  });
  const txt = await r.text();
  let d = null;
  try { d = JSON.parse(txt); } catch (e) {}
  if (!d || d.status !== 'ok') throw new Error((d && d.message) || ('Sheet replied ' + r.status));
  return d;
}

async function sendSms(env, phone, message) {
  if (!env.VOIPMS_API_USERNAME || !env.VOIPMS_API_PASSWORD || !env.VOIPMS_DID) return 'not set up';
  const params = new URLSearchParams({
    api_username: env.VOIPMS_API_USERNAME, api_password: env.VOIPMS_API_PASSWORD, method: 'sendSMS',
    did: String(env.VOIPMS_DID).replace(/\D/g, ''), dst: phone, message,
  });
  try {
    const resp = await fetch('https://voip.ms/api/v1/rest.php?' + params.toString(), { headers: { 'User-Agent': 'pctires-book/1.0' } });
    const res = await resp.json();
    return res && res.status === 'success' ? 'sent' : 'failed (' + ((res && res.status) || 'unknown') + ')';
  } catch (e) { return 'failed (could not reach VoIP.ms)'; }
}

function gcalLink(d, t, service) {
  const pad = n => String(n).padStart(2, '0');
  const start = t.min, end = t.min + 60;
  const stamp = m => `${d.y}${pad(d.mo)}${pad(d.d)}T${pad(Math.floor(m / 60) % 24)}${pad(m % 60)}00`;
  const p = new URLSearchParams({ action: 'TEMPLATE', text: 'PC Tires - ' + (service || 'Tire install'), dates: stamp(start) + '/' + stamp(Math.min(end, 23 * 60 + 59)), ctz: 'America/Toronto', location: SHOP_ADDR + ', ON N0P 1Z0', details: 'Questions or need to change it? Call or text ' + SHOP_PHONE + '.' });
  return 'https://calendar.google.com/calendar/render?' + p.toString();
}

function customerEmailHtml(b) {
  return `<!DOCTYPE html><html><body style="margin:0;padding:20px;background:#0a0a0a;font-family:'Helvetica Neue',Arial,sans-serif;color:#f4f4f4">
<div style="max-width:520px;margin:0 auto;background:#161616;border:1px solid #2a2a2a;border-top:3px solid #f5c518;border-radius:4px;padding:22px">
  <div style="font-size:22px;font-weight:900;letter-spacing:3px">PC <span style="color:#f5c518">TIRES</span></div>
  <h2 style="margin:16px 0 6px;font-size:20px">You're booked${b.name ? ', ' + esc(b.name.split(' ')[0]) : ''}!</h2>
  <div style="font-size:15px;color:#cfcfcf;line-height:1.5">${esc(b.service || 'Tire install')}${b.orderNumber ? ' &middot; Order ' + esc(b.orderNumber) : ''}</div>
  <div style="margin:16px 0;padding:14px;background:#1d1d1d;border-radius:4px;text-align:center">
    <div style="font-size:24px;font-weight:900;color:#f5c518">${esc(b.dayLong)}</div>
    <div style="font-size:20px;font-weight:800">${esc(b.time)}</div>
  </div>
  <div style="font-size:14px;color:#cfcfcf;line-height:1.6">
    <b>Where:</b> ${esc(SHOP_ADDR)}, ON<br>
    <b>Questions or need to change it?</b> Call or text <a href="tel:5193974686" style="color:#f5c518">${SHOP_PHONE}</a>.
  </div>
  <a href="${esc(b.gcal)}" style="display:block;margin-top:18px;background:#f5c518;color:#111;text-decoration:none;font-weight:800;text-align:center;padding:13px;border-radius:4px">Add to Google Calendar</a>
</div></body></html>`;
}

async function sendCustomerEmail(env, to, b) {
  if (!env.RESEND_API_KEY) return 'not set up';
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM_EMAIL, reply_to: REPLY_TO, to: [to], subject: `Your PC Tires appointment - ${b.short} at ${b.time}`, html: customerEmailHtml(b) }),
    });
    return r.ok ? 'sent' : 'failed (' + r.status + ')';
  } catch (e) { return 'failed'; }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'Invalid request.' }, 400); }

  const o = clip(body.o, 40);
  const who = await authorise(env, o, body.t, body.ownerToken);
  if (!who) return json({ ok: false, error: 'Not signed in. Open the link from the order email again, or sign in as owner.' }, 401);

  const d = parseYmd(body.date);
  if (!d) return json({ ok: false, error: 'Pick a date.' }, 400);
  const t = parseTime(body.time);
  if (!t) return json({ ok: false, error: 'Pick a time.' }, 400);

  const { order } = await loadOrder(env, o);
  const name = clip(body.name, 80) || (order && order.customerName) || '';
  if (!name) return json({ ok: false, error: 'Enter the customer name.' }, 400);
  // A link from one order's email may only text that order's customer.
  const phoneRaw = who === 'owner' ? (body.phone || (order && order.customerPhone)) : ((order && order.customerPhone) || body.phone);
  const phone = clip(phoneRaw, 30);
  const email = clip(who === 'owner' ? (body.email || (order && order.customerEmail)) : ((order && order.customerEmail) || body.email), 120);
  const vehicle = clip(body.vehicle || (order && order.vehicle), 120);
  const service = clip(body.service, 60) || 'Tire install';
  const notesIn = clip(body.notes, 400);
  const tires = order && order.tires && order.tires.length ? order.tires.join(' | ') : '';
  const notes = [o ? 'Order ' + o : '', tires, notesIn, 'Booked by owner ' + new Date().toISOString().slice(0, 10)].filter(Boolean).join(' · ');

  let sheet;
  try {
    sheet = await postToSheet({
      type: 'service',
      preferredDate: d.label,
      preferredTime: t.label,
      customerName: name,
      customerPhone: phone,
      customerEmail: email,
      vehicle,
      service,
      notes,
      quantity: '',
      orderNumber: o || '',
      replaceOrderAppt: !!o,
    });
  } catch (e) {
    return json({ ok: false, error: 'Could not save to the schedule sheet (' + e.message + '). Nothing was booked; try again.' }, 502);
  }

  const appt = { date: d.ymd, dateLabel: d.label, time: t.label, service, name, at: new Date().toISOString(), sheet: sheet.type || 'service' };
  if (o && env.ORDERS_KV) {
    try { await env.ORDERS_KV.put('bk:appt:' + o, JSON.stringify(appt), { expirationTtl: BOOK_TTL }); } catch (e) {}
  }

  const when = `${d.short} at ${t.label}`;
  let sms = 'not sent', mail = 'not sent';
  if (body.textCustomer) {
    const p = normalizePhone(phone);
    sms = p ? await sendSms(env, p, smsText(service, when)) : 'no valid phone';
  }
  if (body.emailCustomer) {
    mail = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)
      ? await sendCustomerEmail(env, email, { name, service, orderNumber: o, dayLong: `${['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][d.dow]}, ${d.label.replace(/, \d{4}$/, '')}`, short: d.short, time: t.label, gcal: gcalLink(d, t, service) })
      : 'no valid email';
  }

  return json({ ok: true, appt, when, sheet: sheet.type || 'service', sms, email: mail });
}
