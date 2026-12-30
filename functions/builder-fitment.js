// /functions/builder-fitment.js
// Cloudflare Pages Function: the fitment the owner has entered in the package builder
// (bolt pattern, hub bore, factory rim width and offset, per year/make/model), kept on the
// site so the phone and the computer share it. Owner only, same signed session as /quote.
//
// It uses one small table of its own in the invoice database and touches nothing else there.
//
// POST /builder-fitment { ownerToken, action: 'all' }            -> { ok, fits: { key: { bolt, bore, facW, facOff, ok, tpms, ts } } }
// POST /builder-fitment { ownerToken, action: 'put', key, fit }  -> { ok }
//   key is "year|make|model" in lower case, as the builder writes it.

import { verifyOwnerToken } from './owner-token.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: CORS });
const TABLE_SQL = 'CREATE TABLE IF NOT EXISTS builder_fitment (key TEXT PRIMARY KEY, bolt TEXT, bore TEXT, facw TEXT, facoff TEXT, ok INTEGER, ts INTEGER)';
const short = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
// The table started without the tpms column ('none' = no sensors in the wheels). Add it once if it is missing.
async function ensureColumns(db) {
  try { await db.prepare('SELECT tpms FROM builder_fitment LIMIT 1').all(); }
  catch (e) { try { await db.prepare('ALTER TABLE builder_fitment ADD COLUMN tpms TEXT').run(); } catch (e2) {} }
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function onRequestPost({ request, env }) {
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  if (!(await verifyOwnerToken(body.ownerToken, env))) return json({ ok: false, error: 'Owner sign-in needed.' }, 401);
  const db = env.INVOICE_DB;
  if (!db) return json({ ok: false, off: true, error: 'Database not connected.' });
  try {
    await db.prepare(TABLE_SQL).run();
    await ensureColumns(db);
    if (body.action === 'put') {
      const key = short(body.key, 80).toLowerCase(), f = body.fit || {};
      const tpms = f.tpms === 'none' ? 'none' : '';
      if (key.split('|').length !== 3 || (!short(f.bolt, 24) && !tpms)) return json({ ok: false, error: 'Nothing to save.' }, 400);
      const ts = Number(f.ts) > 0 ? Math.floor(Number(f.ts)) : Date.now();
      // Never let an older save from another device replace a newer one.
      await db.prepare(
        `INSERT INTO builder_fitment (key, bolt, bore, facw, facoff, ok, tpms, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET bolt = excluded.bolt, bore = excluded.bore, facw = excluded.facw, facoff = excluded.facoff, ok = excluded.ok, tpms = excluded.tpms, ts = excluded.ts
         WHERE excluded.ts >= builder_fitment.ts`)
        .bind(key, short(f.bolt, 24), short(f.bore, 12), short(f.facW, 8), short(f.facOff, 8), f.ok ? 1 : 0, tpms, ts).run();
      return json({ ok: true });
    }
    const rows = (await db.prepare('SELECT key, bolt, bore, facw, facoff, ok, tpms, ts FROM builder_fitment ORDER BY ts DESC LIMIT 2000').all()).results || [];
    const fits = {};
    for (const r of rows) fits[r.key] = { bolt: r.bolt || '', bore: r.bore || '', facW: r.facw || '', facOff: r.facoff || '', ok: !!r.ok, tpms: r.tpms === 'none' ? 'none' : '', ts: r.ts || 0 };
    return json({ ok: true, fits });
  } catch (e) {
    return json({ ok: false, error: 'Could not read or save fitment.' });
  }
}
