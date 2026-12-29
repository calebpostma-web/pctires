/**
 * Cloudflare Pages Function: /functions/send-order-email.js
 *
 * Called by the browser from finishOrder() after checkout.
 *
 * Since Dec 8 2026 it only PLACES owner no-charge orders (e-transfer / cash /
 * pay at pickup, signed owner token). Card orders are placed by the Stripe
 * webhook alone (stripe-webhook.js): running both raced, and about half of card
 * orders sent every email twice. For a card order this only checks the payment
 * succeeded and that the webhook has the order stashed in KV, then returns.
 *
 * Affirm orders never hit this endpoint (the customer is redirected away before
 * finishOrder runs) — they are placed by the webhook.
 *
 * Environment: RESEND_API_KEY, TDG_API_KEY, ORDERS_KV (binding), SKIP_TDG (opt).
 */

import { processOrder } from './order-core.js';
import { verifyOwnerToken } from './owner-token.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

// Confirm with Stripe that a PaymentIntent actually succeeded (server-side).
// Stops anyone from POSTing a fake order to place a real TDG order for free.
async function stripePaymentSucceeded(piId, env) {
  try {
    const secret = env.STRIPE_SECRET;
    if (!secret || !piId) return false;
    const res = await fetch('https://api.stripe.com/v1/payment_intents/' + encodeURIComponent(piId), {
      headers: { 'Authorization': 'Bearer ' + secret },
    });
    if (!res.ok) return false;
    const pi = await res.json();
    // Must be a fully-succeeded PaymentIntent that OUR checkout created
    // (metadata.source) — blocks reusing an unrelated PaymentIntent from the account.
    return !!pi && pi.status === 'succeeded' && pi.metadata && pi.metadata.source === 'pctires-web';
  } catch (e) {
    return false;
  }
}

export async function onRequest(context) {
  const { request, env } = context;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS });
  }

  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: CORS });
  }

  let order;
  try {
    order = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), { status: 400, headers: CORS });
  }

  if (!order.paymentMethod) order.paymentMethod = 'Card';

  // ── AUTH GATE ─────────────────────────────────────────────────────────────
  // This endpoint places a REAL TDG order (real money). It must never place one
  // on an unauthenticated request. Two legitimate cases:
  //   1) A normal customer order — must carry a Stripe PaymentIntent that Stripe
  //      confirms actually succeeded.
  //   2) An owner no-charge order (e-transfer/cash/pay-on-pickup) — no payment,
  //      so it must carry a valid signed owner token.
  const piId = order.paymentIntentId && String(order.paymentIntentId).trim();
  if (piId) {
    const paid = await stripePaymentSucceeded(piId, env);
    if (!paid) {
      return new Response(JSON.stringify({ error: 'Payment not verified' }), { status: 402, headers: CORS });
    }
  } else {
    const ownerOk = await verifyOwnerToken(order.ownerToken, env);
    if (!ownerOk) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: CORS });
    }
  }
  // ──────────────────────────────────────────────────────────────────────────

  // ── CARD / AFFIRM: the Stripe webhook is the ONLY path that places the order ──
  // (Caleb, Dec 8 2026). When both this call and the webhook ran, about half of card
  // orders sent every email twice. Here we only make sure the webhook has the order
  // to place (create-pi stashes it; if that stash failed, this fills it in), then
  // answer the browser. Stripe retries the webhook until it succeeds. The
  // aibookkeeper.ca Worker emails the shop if a paid order isn't placed in 15 min.
  // No KV binding at all = the webhook can't work, so fall back to placing it here.
  if (piId && env.ORDERS_KV) {
    try {
      const have = await env.ORDERS_KV.get('order:' + piId);
      if (!have) await env.ORDERS_KV.put('order:' + piId, JSON.stringify({ ...order, paymentIntentId: piId }), { expirationTtl: 86400 });
    } catch (e) { console.error('Order stash check failed for', piId, e); }
    return new Response(JSON.stringify({ success: true, orderNumber: order.orderNumber, queued: true, via: 'stripe-webhook' }), { status: 200, headers: CORS });
  }

  try {
    const result = await processOrder(order, env);
    return new Response(JSON.stringify(result), { status: 200, headers: CORS });
  } catch (err) {
    console.error('send-order-email error:', err);
    return new Response(JSON.stringify({ error: 'Server error', message: err.message }), {
      status: 500, headers: CORS,
    });
  }
}
