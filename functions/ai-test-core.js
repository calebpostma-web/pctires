// TEMPORARY (added Dec 29 2026). Shared by vin-scan.js, vin-decode.js and tech-specs.js.
// claude-opus-4-5 shuts off about Jan 22 2027. A hidden "testModel" field in a request
// runs that one VIN photo / lookup through a different model so replacements can be
// compared on the live site. With no testModel the three tools behave exactly as before.
// Capped per day (TECH_KV). Remove this file and the three aiTest hooks after the switch.
const MODELS = new Set([
  'claude-opus-4-6', 'claude-opus-4-7', 'claude-opus-4-8', 'claude-opus-5', 'claude-opus-5-5', 'claude-opus-5-6',
  'claude-sonnet-5', 'claude-sonnet-5-5', 'claude-sonnet-5-6', 'claude-haiku-5-5',
]);
const EFFORTS = new Set(['low', 'medium', 'high']);
const THINKING = new Set(['between_tools', 'adaptive']);
const PER_DAY = 300;

export async function aiTest(body, env) {
  try {
    const m = body && body.testModel;
    if (typeof m !== 'string' || !MODELS.has(m) || !env.TECH_KV) return null;
    const key = 'aitest:' + new Date().toISOString().slice(0, 10);
    const n = parseInt((await env.TECH_KV.get(key)) || '0', 10);
    if (n >= PER_DAY) return null;
    await env.TECH_KV.put(key, String(n + 1), { expirationTtl: 172800 });
    const extra = {};
    const mt = Math.floor(Number(body.testMaxTokens));
    if (mt >= 100 && mt <= 4000) extra.max_tokens = mt;
    if (EFFORTS.has(body.testEffort)) extra.output_config = { effort: body.testEffort };
    if (THINKING.has(body.testThinking)) extra.thinking = { type: body.testThinking };
    return { model: m, extra };
  } catch (e) { return null; }
}

export function aiText(data) {
  return ((data && data.content) || []).filter(b => b.type === 'text').map(b => b.text).join('');
}

export function aiInfo(t, res, data) {
  return {
    model: t.model, status: res.status, stop: data && data.stop_reason,
    out: data && data.usage && data.usage.output_tokens,
    error: data && data.error && data.error.message,
    blocks: ((data && data.content) || []).map(b => b.type).join(','),
  };
}
