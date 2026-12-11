/**
 * Cloudflare Pages Function: /functions/card-on-file.js  (POST /card-on-file)
 *
 * Keeps a customer's card on file with Stripe so a repeat customer can text an order and
 * PC Tires charges it (Drill It Utility Services, Dec 2026). The card number never touches
 * this site or the shop: the customer types it on Stripe's own hosted page, or taps the card
 * on the shop reader. Only the Stripe ids, the brand and the last four digits are kept here.
 *
 * Stripe asks for the customer's written agreement before a card is charged while they are
 * not present, and for a record of it. The link flow records it (terms version, time, IP)
 * when the customer ticks the box; the reader flow records the owner's statement that the
 * customer agreed in writing, and emails the customer the terms.
 *
 * Actions (POST JSON { action, ... }):
 *   list        { ownerToken }                          -> cards on file + open invitations
 *   invite      { ownerToken, name, phone?, email? }    -> { code, url, sms }  link to text the customer
 *   invite_info { code }                    (public)    -> name + terms for the /card page
 *   invite_start{ code, agree: true }       (public)    -> { url }  Stripe's hosted "save a card" page
 *   invite_done { code, session }           (public)    -> saved: brand + last4
 *   tap         { ownerToken, name, phone?, email?, agreed: true } -> sends "save card" to the reader
 *   tap_status  { ownerToken, si }                      -> waiting | succeeded | failed
 *   tap_cancel  { ownerToken, si }
 *   remove      { ownerToken, customer }                -> takes the card off file (detached at Stripe)
 *
 * Charging a saved card is terminal.js `cof_charge`, so the payment is recorded exactly like a
 * reader payment (invoice number, receipt, refunds).
 *
 * Test vs live follows the reader (TERMINAL_MODE). Storage: ORDERS_KV, keys cof:<mode>:*.
 */

import { verifyOwnerToken } from './owner-token.js';
import {
  json, clean, cfg, stripe, kvGet, kvPut, kvDel, withReader, readerAction, friendlyStripeError,
  sendResend, cofIndex, SHOP_EMAIL,
} from './terminal.js';

export const TERMS_VERSION = '2026-12-11';
export const TERMS = [
  'I authorize PC Tires to keep this card on file with its payment processor, Stripe, and to charge it for the tire and service orders I place with PC Tires by text, phone or email.',
  'Each charge is the total of that order (tires, installation, any fees and HST). PC Tires tells me the total before charging.',
  'Charges happen only when I place an order. There is no schedule and no subscription.',
  'I can have my card removed at any time by texting or calling 519-397-4686.',
];
const INVITE_TTL = 14 * 24 * 3600;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const newCode = () => { const b = crypto.getRandomValues(new Uint8Array(12)); let s = ''; for (const x of b) s += CODE_ALPHABET[x % CODE_ALPHABET.length]; return s; };
const digits = (v) => String(v || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
const cardOf = (pm) => { const k = (pm && pm.card) || {}; return { brand: k.brand || 'card', last4: k.last4 || '', exp: k.exp_month ? String(k.exp_month).padStart(2, '0') + '/' + String(k.exp_year).slice(-2) : '' }; };
const brandName = (b) => b === 'amex' ? 'Amex' : b === 'mastercard' ? 'Mastercard' : b === 'visa' ? 'Visa' : String(b || 'Card').replace(/^./, (x) => x.toUpperCase());

async function putIndex(env, c, list) { await kvPut(env, `cof:${c.mode}:index`, JSON.stringify(list)); }
async function saveToIndex(env, c, entry) {
  const list = (await cofIndex(env, c)).filter((x) => x.id !== entry.id);
  list.push(entry);
  list.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  await putIndex(env, c, list);
  return entry;
}

function person(body) {
  const name = clean(body.name, 100);
  const email = clean(body.email, 200);
  const phone = digits(body.phone);
  if (!name) return { error: 'Add the customer\'s name (person or company).' };
  if (email && !EMAIL_RE.test(email)) return { error: 'That email address doesn\'t look right. Fix it or clear the box.' };
  if (phone && phone.length !== 10) return { error: 'The phone number should be 10 digits.' };
  return { name, email, phone };
}

// One Stripe customer per card-on-file customer. Re-inviting the same name + phone/email reuses it.
async function ensureCustomer(env, c, p) {
  const known = (await cofIndex(env, c)).find((x) => x.name.toLowerCase() === p.name.toLowerCase()
    && ((p.phone && x.phone === p.phone) || (p.email && String(x.email || '').toLowerCase() === p.email.toLowerCase()) || (!p.phone && !p.email)));
  if (known) return known.id;
  const cus = await stripe(c, 'POST', 'customers', {
    name: p.name, email: p.email || undefined, phone: p.phone || undefined,
    metadata: { source: 'pctires-cof', mode: c.mode },
  });
  return cus.id;
}

function termsHtml() { return '<ul>' + TERMS.map((t) => `<li style="margin-bottom:6px">${t}</li>`).join('') + '</ul>'; }

async function confirmEmails(env, c, entry) {
  const card = `${brandName(entry.brand)} ending ${entry.last4}`;
  const how = entry.via === 'reader' ? 'tapped on the shop card reader' : 'entered on Stripe\'s secure page';
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#111;max-width:560px">
    <p><b>PC Tires</b> now has a card on file for <b>${entry.name}</b>: ${card} (${how}).</p>
    <p>What was agreed:</p>${termsHtml()}
    <p style="color:#555;font-size:13px">PC Tires never sees or stores the card number; Stripe holds it. To remove the card, reply to this email or text 519-397-4686.</p></div>`;
  const subject = (c.live ? '' : '[TEST] ') + `Card on file with PC Tires: ${card}`;
  const to = c.live && entry.email ? entry.email : SHOP_EMAIL;
  const payload = { to: [to], subject, html };
  if (to !== SHOP_EMAIL) payload.bcc = [SHOP_EMAIL];
  try { await sendResend(env, payload); } catch (e) { console.error('cof email', e); }
}

// ─── Owner: list ──────────────────────────────────────────────────────────────
async function actList(env, c) {
  const list = await cofIndex(env, c);
  let open = [];
  try { open = JSON.parse((await kvGet(env, `cof:${c.mode}:open`)) || '[]'); } catch (e) { open = []; }
  const now = Date.now();
  const still = [];
  for (const o of open) {
    if (now - o.at > INVITE_TTL * 1000) continue;
    const inv = await loadInvite(env, c, o.code);
    if (!inv || inv.done) continue;
    still.push({ code: o.code, name: inv.name, phone: inv.phone, at: inv.createdAt, agreed: !!inv.consent });
  }
  if (still.length !== open.length) await kvPut(env, `cof:${c.mode}:open`, JSON.stringify(still.map((x) => ({ code: x.code, at: x.at }))));
  return json({ mode: c.mode,
    customers: list.map((x) => ({ id: x.id, name: x.name, phone: x.phone || '', email: x.email || '', brand: brandName(x.brand), last4: x.last4, exp: x.exp, savedAt: x.savedAt, via: x.via })),
    open: still });
}

// ─── Link flow ────────────────────────────────────────────────────────────────
async function loadInvite(env, c, code) {
  if (!/^[A-Z2-9]{12}$/.test(code)) return null;
  try { return JSON.parse((await kvGet(env, `cof:${c.mode}:inv:${code}`)) || 'null'); } catch (e) { return null; }
}
const saveInvite = (env, c, code, inv) => kvPut(env, `cof:${c.mode}:inv:${code}`, JSON.stringify(inv), INVITE_TTL);

async function actInvite(env, c, body, origin) {
  const p = person(body);
  if (p.error) return json({ error: p.error }, 400);
  const code = newCode();
  await saveInvite(env, c, code, { ...p, createdAt: Date.now() });
  let open = [];
  try { open = JSON.parse((await kvGet(env, `cof:${c.mode}:open`)) || '[]'); } catch (e) { open = []; }
  open.push({ code, at: Date.now() });
  await kvPut(env, `cof:${c.mode}:open`, JSON.stringify(open.slice(-50)));
  const url = `${origin}/card?c=${code}`;
  return json({ code, url, sms: `PC Tires: to keep your card on file for the orders you text us, add it here (secure Stripe page): ${url}` });
}

async function actInviteInfo(env, c, body) {
  const inv = await loadInvite(env, c, clean(body.code, 20).toUpperCase());
  if (!inv) return json({ error: 'This link is not valid any more. Ask PC Tires for a new one: 519-397-4686.' }, 404);
  return json({ name: inv.name, terms: TERMS, done: inv.done ? { brand: brandName(inv.done.brand), last4: inv.done.last4 } : null, test: !c.live });
}

async function actInviteStart(env, c, body, request, origin) {
  const code = clean(body.code, 20).toUpperCase();
  const inv = await loadInvite(env, c, code);
  if (!inv) return json({ error: 'This link is not valid any more. Ask PC Tires for a new one: 519-397-4686.' }, 404);
  if (inv.done) return json({ error: 'A card is already on file from this link.' }, 409);
  if (body.agree !== true) return json({ error: 'Tick the box to agree before adding your card.' }, 400);
  // The written agreement: what was agreed, when, and from where.
  inv.consent = { terms: TERMS_VERSION, at: new Date().toISOString(),
    ip: request.headers.get('CF-Connecting-IP') || '', ua: clean(request.headers.get('User-Agent'), 200) };
  if (!inv.customer) inv.customer = await ensureCustomer(env, c, inv);
  const session = await stripe(c, 'POST', 'checkout/sessions', {
    mode: 'setup',
    customer: inv.customer,
    payment_method_types: ['card'],
    success_url: `${origin}/card?c=${code}&s={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/card?c=${code}`,
    metadata: { source: 'pctires-cof', cof_code: code, mode: c.mode },
    setup_intent_data: { metadata: { source: 'pctires-cof', cof_code: code, terms: TERMS_VERSION } },
    custom_text: { submit: { message: 'PC Tires keeps this card on file and charges it only for orders you place.' } },
  });
  inv.session = session.id;
  await saveInvite(env, c, code, inv);
  return json({ url: session.url });
}

async function finishInvite(env, c, code, inv, sessionId) {
  const s = await stripe(c, 'GET', 'checkout/sessions/' + sessionId, { expand: ['setup_intent.payment_method'] });
  if (!s || (s.metadata || {}).cof_code !== code || s.customer !== inv.customer) return { error: 'That does not match this link.' };
  const si = s.setup_intent;
  const pm = si && typeof si === 'object' ? si.payment_method : null;
  if (s.status !== 'complete' || !si || si.status !== 'succeeded' || !pm || typeof pm !== 'object') return { waiting: true };
  const k = cardOf(pm);
  const entry = await saveToIndex(env, c, {
    id: inv.customer, pm: pm.id, name: inv.name, phone: inv.phone || '', email: inv.email || '',
    brand: k.brand, last4: k.last4, exp: k.exp, savedAt: new Date().toISOString(), via: 'link',
    consent: inv.consent || null,
  });
  await stripe(c, 'POST', 'customers/' + inv.customer, {
    invoice_settings: { default_payment_method: pm.id },
    metadata: { cof_terms: TERMS_VERSION, cof_agreed_at: (inv.consent && inv.consent.at) || '', cof_via: 'link' },
  }).catch(() => {});
  inv.done = { brand: k.brand, last4: k.last4, at: entry.savedAt };
  await saveInvite(env, c, code, inv);
  await confirmEmails(env, c, entry);
  return { ok: true, brand: brandName(k.brand), last4: k.last4 };
}

async function actInviteDone(env, c, body) {
  const code = clean(body.code, 20).toUpperCase();
  const inv = await loadInvite(env, c, code);
  if (!inv) return json({ error: 'This link is not valid any more.' }, 404);
  if (inv.done) return json({ ok: true, brand: brandName(inv.done.brand), last4: inv.done.last4 });
  const sessionId = clean(body.session, 120);
  if (!sessionId || sessionId !== inv.session) return json({ error: 'That does not match this link.' }, 400);
  const out = await finishInvite(env, c, code, inv, sessionId);
  if (out.error) return json({ error: out.error }, 400);
  if (out.waiting) return json({ waiting: true });
  return json(out);
}

// ─── Reader flow ──────────────────────────────────────────────────────────────
async function actTap(env, c, body) {
  const p = person(body);
  if (p.error) return json({ error: p.error }, 400);
  if (body.agreed !== true) return json({ error: 'Tick the box: the customer has to agree in writing (a text or email is fine) before the card is saved.' }, 400);
  const customer = await ensureCustomer(env, c, p);
  const base = { customer, usage: 'off_session', metadata: { source: 'pctires-cof', terms: TERMS_VERSION, via: 'reader' } };
  let si;
  try { si = await stripe(c, 'POST', 'setup_intents', { ...base, payment_method_types: ['card_present'] }); }
  catch (e) {
    // Newer Stripe API versions name this field allowed_payment_method_types.
    if (!/allowed_payment_method_types|payment_method_types/i.test(e.message || '')) throw e;
    si = await stripe(c, 'POST', 'setup_intents', { ...base, allowed_payment_method_types: ['card_present'] });
  }
  await kvPut(env, `cof:${c.mode}:tap:${si.id}`, JSON.stringify({ ...p, customer, at: Date.now() }), 3600);
  await withReader(env, c, (id) => stripe(c, 'POST', `terminal/readers/${id}/process_setup_intent`, { setup_intent: si.id, allow_redisplay: 'always' }));
  return json({ si: si.id });
}

async function actTapStatus(env, c, body) {
  const id = clean(body.si, 80);
  let tap = null;
  try { tap = JSON.parse((await kvGet(env, `cof:${c.mode}:tap:${id}`)) || 'null'); } catch (e) { tap = null; }
  if (!tap) return json({ error: 'That card save was not found. Start again.' }, 404);
  if (tap.done) return json({ state: 'succeeded', ...tap.done });
  const si = await stripe(c, 'GET', 'setup_intents/' + id, { expand: ['latest_attempt'] });
  if (si.status === 'succeeded') {
    const att = si.latest_attempt && typeof si.latest_attempt === 'object' ? si.latest_attempt : null;
    const gen = att && att.payment_method_details && att.payment_method_details.card_present && att.payment_method_details.card_present.generated_card;
    if (!gen) return json({ state: 'failed', message: 'That card cannot be kept on file (debit cards and some others can\'t). Use a credit card, or text the customer a link instead.' });
    const pm = await stripe(c, 'GET', 'payment_methods/' + gen);
    const k = cardOf(pm);
    const entry = await saveToIndex(env, c, {
      id: tap.customer, pm: pm.id, name: tap.name, phone: tap.phone || '', email: tap.email || '',
      brand: k.brand, last4: k.last4, exp: k.exp, savedAt: new Date().toISOString(), via: 'reader',
      consent: { terms: TERMS_VERSION, at: new Date(tap.at).toISOString(), by: 'owner confirmed the customer agreed in writing; card tapped on the shop reader' },
    });
    await stripe(c, 'POST', 'customers/' + tap.customer, {
      invoice_settings: { default_payment_method: pm.id },
      metadata: { cof_terms: TERMS_VERSION, cof_agreed_at: entry.consent.at, cof_via: 'reader' },
    }).catch(() => {});
    const done = { brand: brandName(k.brand), last4: k.last4, name: tap.name };
    await kvPut(env, `cof:${c.mode}:tap:${id}`, JSON.stringify({ ...tap, done }), 3600);
    await confirmEmails(env, c, entry);
    return json({ state: 'succeeded', ...done });
  }
  if (si.status === 'canceled') return json({ state: 'canceled' });
  const action = await readerAction(env, c);
  if (action && action.type === 'process_setup_intent' && action.process_setup_intent && action.process_setup_intent.setup_intent === id && action.status === 'failed') {
    return json({ state: 'failed', message: action.failure_message || 'The card could not be saved.' });
  }
  if (si.last_setup_error) return json({ state: 'failed', message: si.last_setup_error.message || 'The card could not be saved.' });
  return json({ state: 'waiting' });
}

async function actTapCancel(env, c, body) {
  const id = clean(body.si, 80);
  if (!(await kvGet(env, `cof:${c.mode}:tap:${id}`))) return json({ state: 'canceled' });
  await withReader(env, c, (rid) => stripe(c, 'POST', `terminal/readers/${rid}/cancel_action`)).catch(() => {});
  await stripe(c, 'POST', 'setup_intents/' + id + '/cancel').catch(() => {});
  await kvDel(env, `cof:${c.mode}:tap:${id}`);
  return json({ state: 'canceled' });
}

// ─── Owner: remove ────────────────────────────────────────────────────────────
async function actRemove(env, c, body) {
  const id = clean(body.customer, 60);
  const list = await cofIndex(env, c);
  const who = list.find((x) => x.id === id);
  if (!who) return json({ error: 'Not found.' }, 404);
  if (who.pm) await stripe(c, 'POST', 'payment_methods/' + who.pm + '/detach').catch((e) => { if (e.code !== 'resource_missing' && !/not attached/i.test(e.message || '')) throw e; });
  await putIndex(env, c, list.filter((x) => x.id !== id));
  return json({ ok: true });
}

// ─── Entry ────────────────────────────────────────────────────────────────────
export async function onRequestPost(context) {
  const { request, env } = context;
  let body;
  try { body = await request.json(); } catch (e) { return json({ error: 'Invalid request.' }, 400); }
  body = body || {};
  const c = cfg(env);
  if (!c.key) return json({ error: 'Card payments are not set up.' }, 500);
  const action = clean(body.action, 30);
  const origin = new URL(request.url).origin;
  try {
    // Public: the customer's own page. The 12-character code in the link is the key.
    if (action === 'invite_info') return await actInviteInfo(env, c, body);
    if (action === 'invite_start') return await actInviteStart(env, c, body, request, origin);
    if (action === 'invite_done') return await actInviteDone(env, c, body);

    const owner = body.ownerToken ? await verifyOwnerToken(String(body.ownerToken), env) : false;
    if (!owner) return json({ error: 'Log in on this device first.', needLogin: true }, 401);
    switch (action) {
      case 'list': return await actList(env, c);
      case 'invite': return await actInvite(env, c, body, origin);
      case 'tap': return await actTap(env, c, body);
      case 'tap_status': return await actTapStatus(env, c, body);
      case 'tap_cancel': return await actTapCancel(env, c, body);
      case 'remove': return await actRemove(env, c, body);
      default: return json({ error: 'Unknown action.' }, 400);
    }
  } catch (e) {
    console.error('card-on-file error', action, e);
    return json({ error: friendlyStripeError(e) }, e.httpStatus && e.httpStatus < 500 ? 400 : 502);
  }
}

export function onRequestGet() {
  return json({ error: 'POST only.' }, 405);
}
