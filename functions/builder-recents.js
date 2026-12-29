// /functions/builder-recents.js
// Cloudflare Pages Function: the last vehicles scanned in /tech, for the owner's package builder.
//
// /tech already writes every scan to the invoice database (table vin_scans). This only READS that
// table, so a vehicle scanned on the phone in the bay can be opened in the builder on any device.
// It changes nothing in /tech and writes nothing.
//
// POST /builder-recents  { ownerToken }  ->  { ok, vehicles: [{ vin, year, make, model, trim, size, sizeSource, date, customer }] }
// Owner only: the token is the same signed owner session the quote endpoint checks.

import { verifyOwnerToken } from './owner-token.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: CORS });

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function onRequestPost({ request, env }) {
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  if (!(await verifyOwnerToken(body.ownerToken, env))) return json({ ok: false, error: 'Owner sign-in needed.' }, 401);
  if (!env.INVOICE_DB) return json({ ok: true, vehicles: [], off: true });
  try {
    const rows = (await env.INVOICE_DB.prepare(
      `SELECT s.scan_date, s.vin, s.year, s.make, s.model, s.trim, s.size, s.size_source, s.ts, i.customer
       FROM vin_scans s LEFT JOIN invoices i ON i.seq = s.invoice_seq AND i.status != 'void'
       ORDER BY s.scan_date DESC, s.ts DESC LIMIT 120`).all()).results || [];
    // One entry per vehicle, newest scan first. An older scan fills in whatever the newest one is missing.
    const byVin = new Map();
    for (const r of rows) {
      const vin = String(r.vin || '').toUpperCase();
      if (vin.length !== 17) continue;
      const cur = byVin.get(vin);
      if (!cur) {
        byVin.set(vin, { vin, year: r.year || null, make: r.make || '', model: r.model || '', trim: r.trim || '',
          size: r.size || '', sizeSource: r.size_source || '', date: r.scan_date, customer: String(r.customer || '').trim() });
      } else {
        if (!cur.size && r.size) { cur.size = r.size; cur.sizeSource = r.size_source || ''; }
        if (!cur.model && r.model) { cur.year = r.year || cur.year; cur.make = r.make || ''; cur.model = r.model; cur.trim = r.trim || ''; }
        if (!cur.customer && r.customer) cur.customer = String(r.customer).trim();
      }
    }
    return json({ ok: true, vehicles: [...byVin.values()].slice(0, 15) });
  } catch (e) {
    return json({ ok: true, vehicles: [], error: 'Could not read the scan log.' });
  }
}
