// /functions/builder-specs.js
// Cloudflare Pages Function: factory wheel and tire options for one vehicle, for the owner's
// package builder. It searches the web for the factory fitment (tire and wheel by trim, offset,
// bolt pattern, centre bore, lug thread and seat, TPMS type), keeps the answer with the pages it
// came from, and stores it so the same vehicle is never looked up twice and every device sees it.
//
// A lookup is a starting point, not a guarantee: the builder shows it as "looked up" until the
// owner confirms the numbers against the vehicle.
//
// Owner only (same signed session as /quote). One small table of its own in the invoice database.
//
// POST /builder-specs { ownerToken, action: 'get',    year, make, model }                 -> { ok, specs | null }
// POST /builder-specs { ownerToken, action: 'lookup', year, make, model, trim?, refresh? } -> { ok, specs }

import { verifyOwnerToken } from './owner-token.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: CORS });
const TABLE_SQL = 'CREATE TABLE IF NOT EXISTS builder_specs (key TEXT PRIMARY KEY, json TEXT NOT NULL, ts INTEGER)';
const MODEL = 'claude-sonnet-5-5';            // same model the site chat runs on
const str = (v, n) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim().slice(0, n));
const numOrNull = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };

function prompt(year, make, model, trim) {
  return `You are helping a Canadian tire shop confirm factory wheel and tire fitment before selling wheels.

Vehicle: ${year} ${make} ${model}${trim ? ` (the customer says the trim is "${trim}")` : ''}, Canadian market.

Use web search to find the factory (OEM) specifications for THIS model year from fitment references, tire and wheel retailers, and manufacturer documents. Report only what the pages state. Use null for anything you could not find. Do not guess and do not fill in from memory.

When you are done, reply with ONLY one JSON object and nothing else:
{
  "boltPattern": "5x114.3",
  "centreBore": 64.1,
  "thread": "M12x1.5",
  "lugSeat": "ball" | "conical" | "flat" | null,
  "torqueNm": 108,
  "tpms": "direct" | "indirect" | null,
  "trims": [ { "trim": "LX, EX sedan", "tire": "215/55R16 93H", "wheel": "16x7", "offset": 45 } ],
  "fits": { "diaMin": 16, "diaMax": 19, "widthMin": 6.5, "widthMax": 8.5, "offsetMin": 35, "offsetMax": 50 },
  "notes": "One or two short sentences a tire tech must know, such as staggered sizes or big-brake trims that need a larger wheel.",
  "sources": ["https://..."]
}

Rules:
- trims: every factory tire and wheel combination for this model year in Canada or the US. Group trims that share one. "tire" includes the load index and speed letter when stated. "wheel" is diameter x width in inches. "offset" is the factory offset in mm, or null.
- tpms: "direct" means pressure sensors in the wheels, "indirect" means no sensors (it reads wheel speed).
- fits: the range of wheel sizes a source lists as fitting without modification. Use null for the whole object if no source gives one.
- sources: the pages you actually relied on, at most four.`;
}

async function callModel(env, body) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  return { ok: res.ok, status: res.status, data };
}

// Runs the lookup with web search. A long search can pause; it is resumed up to twice.
async function lookup(env, year, make, model, trim) {
  const messages = [{ role: 'user', content: prompt(year, make, model, trim) }];
  const base = { model: MODEL, max_tokens: 2000, thinking: { type: 'between_tools' } };
  const tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 4,
    user_location: { type: 'approximate', city: 'Chatham', region: 'Ontario', country: 'CA', timezone: 'America/Toronto' } }];
  let searched = true;
  let r = await callModel(env, { ...base, tools, messages });
  if (!r.ok) {                                   // search not available on this key or model: answer without it, and say so
    searched = false;
    r = await callModel(env, { ...base, messages });
    if (!r.ok) return { error: 'The lookup did not answer (' + r.status + ').' };
  }
  for (let i = 0; i < 2 && searched && r.data && r.data.stop_reason === 'pause_turn'; i++) {
    messages.push({ role: 'assistant', content: r.data.content });
    r = await callModel(env, { ...base, tools, messages });
    if (!r.ok) return { error: 'The lookup stopped part way (' + r.status + ').' };
  }
  const blocks = (r.data && r.data.content) || [];
  const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('');
  const start = text.lastIndexOf('{"boltPattern"') >= 0 ? text.lastIndexOf('{"boltPattern"') : text.indexOf('{');
  let p = null;
  try { p = JSON.parse(text.slice(start, text.lastIndexOf('}') + 1)); } catch (e) { p = null; }
  if (!p || typeof p !== 'object') return { error: 'The lookup came back in a form the builder could not read.' };
  // Pages the search actually returned, so a source in the answer can be checked against them.
  const seen = new Set();
  blocks.forEach(b => { if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) b.content.forEach(x => { if (x && x.url) seen.add(String(x.url)); }); });
  return { specs: clean(p, searched, seen) };
}

function clean(p, searched, seen) {
  const seat = String(p.lugSeat || '').toLowerCase();
  const tp = String(p.tpms || '').toLowerCase();
  const trims = (Array.isArray(p.trims) ? p.trims : []).slice(0, 14).map(t => ({
    trim: str(t && t.trim, 60), tire: str(t && t.tire, 26).toUpperCase(), wheel: str(t && t.wheel, 12), offset: numOrNull(t && t.offset),
  })).filter(t => /\d{3}\/\d{2}/.test(t.tire) || /^\d{2}\s?x/i.test(t.wheel));
  const f = p.fits && typeof p.fits === 'object' ? p.fits : null;
  const fits = f ? { diaMin: numOrNull(f.diaMin), diaMax: numOrNull(f.diaMax), widthMin: numOrNull(f.widthMin), widthMax: numOrNull(f.widthMax), offsetMin: numOrNull(f.offsetMin), offsetMax: numOrNull(f.offsetMax) } : null;
  const sources = (Array.isArray(p.sources) ? p.sources : []).map(u => str(u, 300)).filter(u => /^https:\/\//.test(u)).slice(0, 4)
    .map(u => ({ url: u, seen: seen.has(u) }));
  return {
    boltPattern: str(p.boltPattern, 20).replace(/[×X]/g, 'x'),
    centreBore: numOrNull(p.centreBore),
    thread: str(p.thread, 16),
    lugSeat: /ball|spher/.test(seat) ? 'ball' : /con/.test(seat) ? 'conical' : /flat|mag/.test(seat) ? 'flat' : '',
    torqueNm: numOrNull(p.torqueNm),
    tpms: /indirect/.test(tp) ? 'indirect' : /direct/.test(tp) ? 'direct' : '',
    trims,
    fits: fits && (fits.diaMin || fits.widthMin || fits.offsetMin != null) ? fits : null,
    notes: str(p.notes, 700),
    sources,
    searched,
    at: new Date().toISOString().slice(0, 10),
  };
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function onRequestPost({ request, env }) {
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  if (!(await verifyOwnerToken(body.ownerToken, env))) return json({ ok: false, error: 'Owner sign-in needed.' }, 401);
  const year = str(body.year, 4), make = str(body.make, 30), model = str(body.model, 40), trim = str(body.trim, 40);
  if (!/^(19|20)\d{2}$/.test(year) || !make || !model) return json({ ok: false, error: 'Year, make and model are needed.' }, 400);
  const key = [year, make, model].join('|').toLowerCase();
  const db = env.INVOICE_DB;
  try {
    if (db) {
      await db.prepare(TABLE_SQL).run();
      if (!(body.action === 'lookup' && body.refresh)) {
        const row = await db.prepare('SELECT json FROM builder_specs WHERE key = ?').bind(key).first();
        if (row && row.json) { try { return json({ ok: true, specs: JSON.parse(row.json), cached: true }); } catch (e) {} }
      }
    }
    if (body.action !== 'lookup') return json({ ok: true, specs: null });
    if (!env.ANTHROPIC_API_KEY) return json({ ok: false, error: 'The lookup is not set up on this site.' }, 503);
    const out = await lookup(env, year, make, model, trim);
    if (out.error) return json({ ok: false, error: out.error }, 502);
    if (db) {
      await db.prepare('INSERT INTO builder_specs (key, json, ts) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, ts = excluded.ts')
        .bind(key, JSON.stringify(out.specs), Date.now()).run();
    }
    return json({ ok: true, specs: out.specs, cached: false });
  } catch (e) {
    return json({ ok: false, error: 'The lookup failed.' }, 500);
  }
}
