/* PC Tires package builder (owner only).
 *
 * One screen for building wheel + tire packages: VIN, fitment, rim size, wheels
 * filtered by finish and stock, tires, package total, saved options, quote links.
 *
 * Loaded by index.html with one deferred <script> tag. It adds nothing to the page
 * unless the owner is signed in. It reuses the page's own code for everything that
 * touches money (tdgFetch, normaliseTire, normaliseWheel, retailPrice,
 * installPriceEach, wheelLugCount, TDG) and creates quotes through
 * the existing /quote endpoint, so prices and checkout stay in one place.
 * It never touches the live cart.
 */
(function () {
  'use strict';
  if (window.__pcBuilder) return;
  window.__pcBuilder = true;

  var KEY = 'pc_builder_v1', MEM = 'pc_fitmem_v1';
  var LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];
  var S = load() || {};
  S.veh = S.veh || { year: '', make: '', model: '', trim: '' };
  S.fit = S.fit || { bolt: '', bore: '', facW: '', facOff: '', src: '' };
  S.options = S.options || [];
  S.cust = S.cust || { name: '', phone: '' };
  if (S.stockOnly === undefined) S.stockOnly = true;
  if (S.tpms === undefined) S.tpms = true;
  if (S.lugs === undefined) S.lugs = true;
  var R = { wheels: null, tires: null, sizes: null, busy: '', err: '', links: false };   // not persisted

  function load() { try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { return null; } }
  function save() { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) {} }
  function mem() { try { return JSON.parse(localStorage.getItem(MEM) || '{}'); } catch (e) { return {}; } }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function money(n) { return '$' + (Math.round(n * 100) / 100).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function num(v) { var n = parseFloat(v); return isFinite(n) ? n : null; }
  function owner() { try { return typeof isOwner === 'function' && isOwner(); } catch (e) { return false; } }
  function vehKey() { var v = S.veh; return [v.year, v.make, v.model].map(function (x) { return String(x || '').trim().toLowerCase(); }).join('|'); }
  function vehName() { var v = S.veh; return [v.year, v.make, v.model, v.trim].filter(Boolean).join(' '); }

  // ── Tire size maths ─────────────────────────────────────────────
  function parseSize(s) {
    var m = String(s || '').toUpperCase().replace(/\s+/g, '').match(/^(?:P|LT)?(\d{3})\/(\d{2})Z?R(\d{2})(?:.*?(\d{2,3})([A-Z]))?/);
    if (!m) return null;
    var w = +m[1], a = +m[2], d = +m[3];
    return { w: w, a: a, d: d, h: d * 25.4 + 2 * w * a / 100, text: w + '/' + a + 'R' + d, li: m[4] ? +m[4] : null, sp: m[5] || '' };
  }
  function pct(h, base) { return (h - base) / base * 100; }
  function pctText(p) { return Math.abs(p) < 0.05 ? 'same height' : Math.abs(p).toFixed(1) + '% ' + (p > 0 ? 'taller' : 'shorter'); }
  function candidates(base, dia) {
    var out = [];
    for (var w = base.w - 20; w <= base.w + 30; w += 10) {
      for (var a = 30; a <= 85; a += 5) {
        var h = dia * 25.4 + 2 * w * a / 100, p = pct(h, base.h);
        if (Math.abs(p) <= 3) out.push({ text: w + '/' + a + 'R' + dia, w: w, a: a, d: dia, h: h, p: p });
      }
    }
    out.sort(function (x, y) { return (Math.abs(x.p) + Math.abs(x.w - base.w) / 100) - (Math.abs(y.p) + Math.abs(y.w - base.w) / 100); });
    return out.slice(0, 8);
  }
  function diaList() {
    var st = parseSize(S.sticker); if (!st) return [];
    var sp = parseSize(S.spare), on = parseSize(S.onNow);
    var lo = Math.max(15, Math.min(st.d, sp ? sp.d : st.d) - 1), hi = Math.min(24, Math.max(st.d + 2, on ? on.d : 0));
    var out = [];
    for (var d = lo; d <= hi; d++) out.push(d);
    return out;
  }
  function diaNote(d) {
    var st = parseSize(S.sticker), sp = parseSize(S.spare), on = parseSize(S.onNow);
    if (!st) return { t: '', warn: false };
    if (d === st.d) return { t: 'Door sticker size', warn: false };
    if (sp && d === sp.d) return { t: 'Factory spare size, so it clears the brakes', warn: false };
    if (on && d === on.d) return { t: 'On it now', warn: false };
    var floor = Math.min(st.d, sp ? sp.d : st.d);
    if (d < floor) return { t: 'Below the smallest known factory rim. Brake clearance not confirmed', warn: true };
    return { t: d > st.d ? 'Upsize' : 'Downsize', warn: false };
  }

  // ── Fitment: remembered per vehicle, else the site's own table ──
  function lookupFit() {
    var m = mem()[vehKey()];
    if (m) { S.fit = { bolt: m.bolt || '', bore: m.bore || '', facW: m.facW || '', facOff: m.facOff || '', src: 'saved' }; return; }
    var t = null;
    try {
      if (typeof OEM_BOLT_PATTERNS !== 'undefined') {
        var want = (S.veh.make + ' ' + S.veh.model).toLowerCase().replace(/[^a-z0-9]/g, '');
        Object.keys(OEM_BOLT_PATTERNS).some(function (k) { if (k.toLowerCase().replace(/[^a-z0-9]/g, '') === want) { t = OEM_BOLT_PATTERNS[k]; return true; } return false; });
      }
    } catch (e) {}
    S.fit = t ? { bolt: String(t.bolt || '').replace(/[×X]/g, 'x'), bore: t.bore || '', facW: '', facOff: '', src: 'table' } : { bolt: '', bore: '', facW: '', facOff: '', src: '' };
  }
  function rememberFit() {
    if (!S.veh.make || !S.veh.model || !S.fit.bolt) return;
    var m = mem(); m[vehKey()] = { bolt: S.fit.bolt, bore: S.fit.bore, facW: S.fit.facW, facOff: S.fit.facOff, at: new Date().toISOString().slice(0, 10) };
    try { localStorage.setItem(MEM, JSON.stringify(m)); } catch (e) {}
    S.fit.src = 'saved';
  }
  function lugCount() { var m = String(S.fit.bolt || '').match(/^\s*(\d+)\s*x/i); var n = m ? +m[1] : 0; return (n >= 3 && n <= 10) ? n : 5; }
  function normBp(s) { return String(s || '').replace(/[×xX]/g, 'x').replace(/\s/g, '').toLowerCase(); }

  async function decodeVin() {
    var vin = String(S.vin || '').trim().toUpperCase();
    if (vin.length !== 17) { R.err = 'A VIN is 17 characters. This one has ' + vin.length + '.'; return render(); }
    R.busy = 'Decoding the VIN…'; R.err = ''; render();
    try {
      var r = await fetch('https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValuesExtended/' + encodeURIComponent(vin) + '?format=json');
      var j = await r.json(), d = (j.Results && j.Results[0]) || {};
      if (!d.Make || !d.Model) throw new Error('The decoder did not recognise that VIN.');
      var cap = function (s) { return String(s || '').toLowerCase().replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); }); };
      S.veh = { year: d.ModelYear || '', make: cap(d.Make), model: d.Model || '', trim: d.Trim || '' };
      lookupFit();
      S.dia = null; S.tireSize = ''; S.wheel = null; S.tire = null; R.wheels = R.tires = R.sizes = null;
    } catch (e) { R.err = e.message || 'VIN lookup failed.'; }
    R.busy = ''; save(); render();
  }

  // ── TDG lookups (same calls the catalogue makes) ────────────────
  function rows(r) { return Array.isArray(r) ? r : (r && (r.data || r.products || r.items || r.results)) || []; }
  async function tdgBoth(params) {
    var pair = await Promise.all([tdgFetch('search', params), tdgFetch('inventory', params)]);
    var inv = {}; rows(pair[1]).forEach(function (i) { if (i && i.itemNumber) inv[i.itemNumber] = i; });
    return { products: rows(pair[0]), inv: inv };
  }
  async function loadSizes() {
    var st = parseSize(S.sticker); if (!st || !S.dia) return;
    var cands = candidates(st, S.dia);
    R.sizes = null; R.busy = 'Checking which ' + S.dia + ' inch tire sizes TDG has…'; render();
    try {
      var got = await tdgBoth({ tireSizes: cands.map(function (c) { return c.text; }) });
      var count = {};
      got.products.forEach(function (p) {
        if (/wheel|rim/i.test(p.type || '')) return;
        var t = normaliseTire(p, got.inv[p.itemNumber]), ps = parseSize(t.size);
        if (!ps) return;
        count[ps.text] = count[ps.text] || { all: 0, stock: 0 };
        count[ps.text].all++; if (t.qtyAvailable >= 4) count[ps.text].stock++;
      });
      R.sizes = cands.map(function (c) { var k = count[c.text] || { all: 0, stock: 0 }; return Object.assign({}, c, k); }).filter(function (c) { return c.all > 0; });
      if (!S.tireSize || !R.sizes.some(function (c) { return c.text === S.tireSize; })) {
        // Default: a size already named for this rim (sticker, spare, on it now) if TDG has it.
        // Otherwise the most-stocked size within 1.5% of the sticker height, since stock depth marks the common fitment.
        var named = [st, parseSize(S.spare), parseSize(S.onNow)].filter(function (z) { return z && z.d === S.dia; }).map(function (z) { return z.text; });
        var byStock = function (x, y) { return y.stock - x.stock; };
        var best = R.sizes.filter(function (c) { return named.indexOf(c.text) >= 0; })[0]
          || R.sizes.filter(function (c) { return Math.abs(c.p) <= 1.5; }).sort(byStock)[0]
          || R.sizes.slice().sort(byStock)[0];
        S.tireSize = best ? best.text : '';
      }
    } catch (e) { R.err = 'TDG size check failed: ' + (e.message || e); R.sizes = []; }
    R.busy = ''; save(); render();
  }
  async function loadWheelsFor() {
    if (!S.fit.bolt || !S.dia) { R.wheels = null; return; }
    R.wheels = null; R.busy = 'Loading ' + S.dia + ' inch wheels in ' + S.fit.bolt + '…'; render();
    try {
      var got = await tdgBoth({ boltPatterns: [S.fit.bolt], diameters: [String(S.dia)] });
      var bp = normBp(S.fit.bolt);
      R.wheels = got.products.filter(function (p) { return /wheel|rim/i.test(p.type || ''); })
        .map(function (p) { return normaliseWheel(p, got.inv[p.itemNumber]); })
        .filter(function (w) { return Math.round(Number(w.diameter)) === S.dia && normBp(w.boltPattern).split(/[,;\/]+/).some(function (part) { return part === bp; }) && w.price > 0; });
    } catch (e) { R.err = 'TDG wheel lookup failed: ' + (e.message || e); R.wheels = []; }
    R.busy = ''; render();
  }
  async function loadTiresFor() {
    if (!S.tireSize) { R.tires = null; return; }
    R.tires = null; R.busy = 'Loading ' + S.tireSize + ' tires…'; render();
    try {
      var got = await tdgBoth({ tireSizes: [S.tireSize, S.tireSize.replace('R', 'r')] });
      var seen = {};
      R.tires = got.products.filter(function (p) { return !/wheel|rim/i.test(p.type || ''); })
        .map(function (p) { return normaliseTire(p, got.inv[p.itemNumber]); })
        .filter(function (t) { var ps = parseSize(t.size); if (!ps || ps.text !== S.tireSize || !(t.price > 0) || seen[t.itemNumber]) return false; seen[t.itemNumber] = 1; return true; });
    } catch (e) { R.err = 'TDG tire lookup failed: ' + (e.message || e); R.tires = []; }
    R.busy = ''; render();
  }

  // ── Fit notes for one wheel ─────────────────────────────────────
  function hubNote(w) {
    var bore = num(S.fit.bore), wb = num(w.hubBore);
    if (!bore || !wb) return { t: 'Hub bore not checked', bad: false };
    if (wb < bore - 0.15) return { t: 'Bore ' + wb + ' is smaller than the ' + bore + ' hub. Will not fit', bad: true };
    if (Math.abs(wb - bore) <= 0.15) return { t: 'Direct hub fit', bad: false };
    return { t: 'Needs hub rings, ' + wb + ' to ' + bore, bad: false };
  }
  function sitsNote(w) {
    var fw = num(S.fit.facW), fo = num(S.fit.facOff), ww = num(w.width), wo = num(w.offset);
    if (fw == null || fo == null || ww == null || wo == null) return '';
    var half = (ww - fw) / 2 * 25.4, out = Math.round(half + (fo - wo)), inn = Math.round(half - (fo - wo));
    var a = out === 0 ? 'Outer edge sits where the factory wheel did' : 'Sits ' + Math.abs(out) + ' mm ' + (out > 0 ? 'further out' : 'further in');
    var b = inn === 0 ? '' : ', inner edge ' + Math.abs(inn) + ' mm ' + (inn > 0 ? 'closer to the suspension' : 'further from the suspension');
    return a + b;
  }
  // The cart charges wheels through retailPrice (rounded to the cent), so the builder does too.
  function wPrice(w) { return retailPrice(w); }
  function wheelSpec(w) { var o = num(w.offset); return Math.round(w.diameter) + 'x' + w.width + ' ' + (o == null ? '' : (o >= 0 ? '+' : '') + o); }

  // ── Package total, using the site's own rates ───────────────────
  function totals(o) {
    var lines = [], sub = 0;
    if (o.wheel) { lines.push({ k: '4 wheels: ' + o.wheel.brand + ' ' + o.wheel.name, v: 4 * o.wheel.retail }); sub += 4 * o.wheel.retail; }
    if (o.tire) { lines.push({ k: '4 tires: ' + o.tire.brand + ' ' + o.tire.name, v: 4 * o.tire.retail }); sub += 4 * o.tire.retail; }
    var inst = 0;
    if (o.wheel) { inst = 4 * TDG.WHEEL_MOUNT; lines.push({ k: 'Mount and balance, 4 at ' + money(TDG.WHEEL_MOUNT), v: inst }); }
    else if (o.tire) { var each = o.tire.installEach; inst = 4 * each; lines.push({ k: 'Install, 4 at ' + money(each), v: inst }); }
    var acc = 0;
    if (o.wheel && o.tpms) { var tp = 4 * TDG.TPMS_SENSOR; acc += tp; lines.push({ k: 'TPMS sensors, 4 at ' + money(TDG.TPMS_SENSOR), v: tp }); }
    if (o.wheel && o.lugs) { var n = o.lugCount * 4, lg = Math.round(n * TDG.LUG_NUT * 100) / 100; acc += lg; lines.push({ k: 'Lug nuts, ' + n + ' at ' + money(TDG.LUG_NUT), v: lg }); }
    var pre = sub + inst + acc, tax = pre * 0.13;
    lines.push({ k: 'HST 13%', v: tax });
    var cost = (o.wheel ? 4 * o.wheel.cost : 0) + (o.tire ? 4 * o.tire.cost : 0);
    return { lines: lines, pre: pre, tax: tax, total: pre + tax, margin: sub - cost };
  }
  function current() {
    var w = S.wheel, t = S.tire;
    if (!w && !t) return null;
    return { wheel: w, tire: t, tpms: !!S.tpms, lugs: !!S.lugs, lugCount: lugCount(), dia: S.dia, tireSize: S.tireSize };
  }
  function snapWheel(w) { return { itemNumber: w.itemNumber, brand: w.brand, name: w.name, partNumber: w.partNumber || '', spec: wheelSpec(w), finish: w.finish || '', retail: wPrice(w), cost: w.price, qty: w.qtyAvailable, hub: hubNote(w).t, sits: sitsNote(w) }; }
  function snapTire(t) { return { itemNumber: t.itemNumber, brand: t.brand, name: t.name, size: t.size, li: (t.loadIndex || '') + (t.speed || ''), retail: retailPrice(t), cost: t.price, qty: t.qtyAvailable, installEach: installPriceEach(Object.assign({}, t, { itemType: 'tire' })) }; }

  // ── Quote links through the existing /quote endpoint ────────────
  async function makeLinks() {
    if (!window._ownerToken) { R.err = 'Owner session has expired. Sign in again, then try once more.'; return render(); }
    R.busy = 'Creating quote links…'; R.err = ''; render();
    for (var i = 0; i < S.options.length; i++) {
      var o = S.options[i]; if (o.url) continue;
      var cartItems = [];
      if (o.wheel) cartItems.push({ itemNumber: o.wheel.itemNumber, qty: 4, install: true, itemType: 'wheel', tpms: !!o.tpms, lugs: !!o.lugs });
      if (o.tire) cartItems.push({ itemNumber: o.tire.itemNumber, qty: 4, install: true, itemType: 'tire', tpms: null, lugs: false });
      try {
        var res = await fetch('/quote', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          ownerToken: window._ownerToken || '', cart: cartItems, appliedPromo: null, finalTotal: null,
          customerName: S.cust.name || '', customerPhone: S.cust.phone || '', note: 'Option ' + LETTERS[i] + (vehName() ? ' for ' + vehName() : '') }) });
        var data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Quote creation failed');
        o.url = data.url;
      } catch (e) { R.err = 'Option ' + LETTERS[i] + ': ' + (e.message || e); break; }
    }
    R.busy = ''; R.links = true; save(); render();
  }
  function optTitle(o) { return [o.wheel ? o.wheel.spec.split(' ')[0].split('x')[0] + ' inch ' + o.wheel.brand + ' ' + o.wheel.name + (o.wheel.finish ? ' (' + o.wheel.finish + ')' : '') : '', o.tire ? o.tire.brand + ' ' + o.tire.name + ' ' + (parseSize(o.tire.size) || {}).text : ''].filter(Boolean).join(' with '); }
  function customerText() {
    var first = (S.cust.name || '').trim().split(/\s+/)[0];
    var out = [(first ? 'Hi ' + first + ', here' : 'Here') + ' are your options' + (vehName() ? ' for the ' + vehName() : '') + ', installed with tax in:'];
    S.options.forEach(function (o, i) {
      var t = totals(o);
      out.push(LETTERS[i] + ') ' + optTitle(o) + (o.wheel ? (o.tpms ? ', TPMS' : '') + (o.lugs ? ', lug nuts' : '') : '') + ': ' + money(t.total) + (o.url ? '\n' + o.url : ''));
    });
    out.push('Tap the one you want to pay online, or call 519-397-4686.');
    return out.join('\n');
  }

  // ── Rendering ───────────────────────────────────────────────────
  var CSS = '#pcb{position:fixed;inset:0;z-index:99990;background:#111;color:#f0ece0;font-family:Barlow,system-ui,sans-serif;overflow-y:auto;-webkit-overflow-scrolling:touch}' +
    '#pcb *{box-sizing:border-box}#pcb .bar{position:sticky;top:0;z-index:2;background:#111;border-bottom:1px solid #2c2c2c;padding:12px 16px;display:flex;justify-content:space-between;align-items:center;gap:12px}' +
    '#pcb .wrap{max-width:1180px;margin:0 auto;padding:16px;display:flex;flex-wrap:wrap;gap:20px;align-items:flex-start}#pcb .main{flex:999 1 520px;min-width:0;display:flex;flex-direction:column;gap:14px}#pcb .side{flex:1 1 300px;min-width:0;display:flex;flex-direction:column;gap:12px}' +
    '#pcb h2{margin:8px 0 0;font-size:12px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:#f5c518}#pcb .card{background:#171717;border:1px solid #2c2c2c;border-radius:3px;padding:12px 14px}' +
    '#pcb input[type=text],#pcb input[type=tel]{width:100%;min-height:44px;background:#1d1d1d;color:#f0ece0;border:1px solid #3a3a3a;border-radius:3px;padding:8px 10px;font:inherit;font-size:16px}' +
    '#pcb label{display:flex;flex-direction:column;gap:4px;font-size:13px;color:#a8a8a8;flex:1 1 130px;min-width:0}#pcb .row{display:flex;flex-wrap:wrap;gap:10px}' +
    '#pcb button{font:inherit;cursor:pointer;border-radius:3px}#pcb .btn{min-height:44px;padding:0 14px;background:#1d1d1d;color:#f0ece0;border:1px solid #3a3a3a;font-weight:600;font-size:15px}#pcb .pri{background:#f5c518;color:#080808;border:none;font-weight:700;min-height:52px;font-size:17px}#pcb .go{background:#19a957;color:#06170d;border:none;font-weight:700;min-height:52px;font-size:17px}' +
    '#pcb .chip{min-height:40px;padding:0 12px;background:#171717;color:#f0ece0;border:2px solid #2c2c2c;font-size:14px}#pcb .chip.on{border-color:#f5c518;background:#221d08}' +
    '#pcb .pick{display:flex;gap:12px;align-items:center;width:100%;text-align:left;padding:10px 12px;background:#171717;color:#f0ece0;border:2px solid #2c2c2c}#pcb .pick.on{border-color:#f5c518;background:#221d08}#pcb .pick.bad{opacity:.5}#pcb .pick .g{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}' +
    '#pcb .m{font-size:13px;color:#a8a8a8}#pcb .n{font-size:15.5px;font-weight:700}#pcb .p{font-size:16px;font-weight:700;white-space:nowrap;text-align:right}#pcb .warn{background:#2a2010;border:1px solid #6b4e12;color:#ffd27a;padding:10px 12px;border-radius:3px;font-size:14px;line-height:1.45}#pcb .err{background:#2a1212;border:1px solid #7a2a2a;color:#ffb4b4;padding:10px 12px;border-radius:3px;font-size:14px}' +
    '#pcb .ln{display:flex;justify-content:space-between;gap:10px;padding:7px 0;border-bottom:1px solid #2c2c2c;font-size:14.5px}#pcb .tot{display:flex;justify-content:space-between;align-items:baseline;padding:10px 0 2px;font-weight:700}#pcb .tot b{font-size:26px;color:#f5c518}' +
    '#pcb textarea{width:100%;min-height:170px;background:#1d1d1d;color:#f0ece0;border:1px solid #3a3a3a;border-radius:3px;padding:10px;font:inherit;font-size:14px}#pcb .list{display:flex;flex-direction:column;gap:6px;max-height:460px;overflow-y:auto}' +
    '#pcbOpen{position:fixed;left:12px;bottom:12px;z-index:9990;min-height:44px;padding:0 14px;background:#f5c518;color:#080808;border:none;border-radius:3px;font:700 14px Barlow,system-ui,sans-serif;cursor:pointer;box-shadow:0 2px 10px rgba(0,0,0,.5)}';

  function chip(label, on, act, val) { return '<button class="chip' + (on ? ' on' : '') + '" data-act="' + act + '" data-val="' + esc(val) + '">' + esc(label) + '</button>'; }
  function field(label, key, val, ph) { return '<label>' + esc(label) + '<input type="text" data-key="' + key + '" value="' + esc(val) + '" placeholder="' + esc(ph || '') + '" autocomplete="off" autocapitalize="characters"></label>'; }

  function vWheels() {
    if (!S.dia) return '';
    if (!S.fit.bolt) return '<div class="warn">Enter the bolt pattern above to see wheels.</div>';
    if (!R.wheels) return '<div class="m">' + esc(R.busy || 'Tap a rim size to load wheels.') + '</div>';
    var fin = {}, q = (S.wq || '').toLowerCase();
    R.wheels.forEach(function (w) { var f = w.finish || 'Other'; if (!S.stockOnly || w.qtyAvailable >= 4) fin[f] = (fin[f] || 0) + 1; });
    var fins = Object.keys(fin).sort(function (a, b) { return fin[b] - fin[a]; }).slice(0, 10);
    var list = R.wheels.filter(function (w) {
      if (S.stockOnly && w.qtyAvailable < 4) return false;
      if (S.finish && (w.finish || 'Other') !== S.finish) return false;
      if (q && (w.brand + ' ' + w.name + ' ' + (w.partNumber || '') + ' ' + (w.finish || '')).toLowerCase().indexOf(q) < 0) return false;
      return true;
    }).sort(function (a, b) { return wPrice(a) - wPrice(b); });
    var h = '<div class="row">' + chip('Full set in stock', S.stockOnly, 'stock', '') + chip('Any finish', !S.finish, 'finish', '') + fins.map(function (f) { return chip(f + ' (' + fin[f] + ')', S.finish === f, 'finish', f); }).join('') + '</div>';
    h += '<input type="text" data-key="wq" value="' + esc(S.wq || '') + '" placeholder="Search brand, model or part number">';
    h += '<div class="m">' + list.length + ' of ' + R.wheels.length + ' wheels shown, cheapest first</div><div class="list">';
    list.slice(0, 60).forEach(function (w) {
      var hub = hubNote(w), sits = sitsNote(w), on = S.wheel && S.wheel.itemNumber === w.itemNumber;
      h += '<button class="pick' + (on ? ' on' : '') + (hub.bad ? ' bad' : '') + '" data-act="wheel" data-val="' + esc(w.itemNumber) + '"><span class="g"><span class="n">' + esc(w.brand + ' ' + w.name) + ' · ' + esc(wheelSpec(w)) + '</span><span class="m">' + esc([w.finish, w.partNumber, w.lugSeat ? w.lugSeat + ' seat' : ''].filter(Boolean).join(' · ')) + '</span><span class="m">' + esc(hub.t + (sits ? '. ' + sits : '')) + '</span></span><span class="p">' + money(wPrice(w)) + '<br><span class="m">cost ' + money(w.price) + ' · ' + w.qtyAvailable + ' in stock</span></span></button>';
    });
    return h + '</div>' + (list.length > 60 ? '<div class="m">Showing the first 60. Narrow it with a finish or the search box.</div>' : '');
  }
  function vTires() {
    if (!S.tireSize) return '';
    if (!R.tires) return '<div class="m">' + esc(R.busy || '') + '</div>';
    var st = parseSize(S.sticker), minLi = st && st.li ? st.li : null, q = (S.tq || '').toLowerCase(), types = {};
    R.tires.forEach(function (t) { if (!S.stockOnly || t.qtyAvailable >= 4) types[t.type || 'other'] = (types[t.type || 'other'] || 0) + 1; });
    var list = R.tires.filter(function (t) {
      if (S.stockOnly && t.qtyAvailable < 4) return false;
      if (S.ttype && (t.type || 'other') !== S.ttype) return false;
      if (q && (t.brand + ' ' + t.name).toLowerCase().indexOf(q) < 0) return false;
      return true;
    }).sort(function (a, b) { return retailPrice(a) - retailPrice(b); });
    var h = '<div class="row">' + chip('Any type', !S.ttype, 'ttype', '') + Object.keys(types).map(function (k) { return chip(k + ' (' + types[k] + ')', S.ttype === k, 'ttype', k); }).join('') + '</div>';
    h += '<input type="text" data-key="tq" value="' + esc(S.tq || '') + '" placeholder="Search brand or model, like Michelin or Open Country">';
    h += '<div class="m">' + list.length + ' of ' + R.tires.length + ' tires shown, cheapest first' + (minLi ? '. Sticker load index is ' + minLi : '') + '</div><div class="list">';
    list.slice(0, 60).forEach(function (t) {
      var on = S.tire && S.tire.itemNumber === t.itemNumber, low = minLi && +t.loadIndex && +t.loadIndex < minLi;
      h += '<button class="pick' + (on ? ' on' : '') + (low ? ' bad' : '') + '" data-act="tire" data-val="' + esc(t.itemNumber) + '"><span class="g"><span class="n">' + esc(t.brand + ' ' + t.name) + '</span><span class="m">' + esc([t.size, (t.loadIndex || '') + (t.speed || ''), t.type].filter(Boolean).join(' · ')) + (low ? ' · load index below the door sticker' : '') + '</span></span><span class="p">' + money(retailPrice(t)) + '<br><span class="m">cost ' + money(t.price) + ' · ' + t.qtyAvailable + ' in stock</span></span></button>';
    });
    return h + '</div>';
  }
  function vSummary() {
    var o = current(); if (!o) return '<div class="m">Pick a wheel, a tire, or both.</div>';
    var t = totals(o), h = '<div class="card">';
    t.lines.forEach(function (l) { h += '<div class="ln"><span class="m">' + esc(l.k) + '</span><span>' + money(l.v) + '</span></div>'; });
    h += '<div class="tot"><span>Installed, tax in</span><b>' + money(t.total) + '</b></div><div class="m">Your margin on the wheels and tires: ' + money(t.margin) + '</div></div>';
    if (o.wheel) h += '<div class="row">' + chip('TPMS sensors: ' + (S.tpms ? 'yes' : 'no'), S.tpms, 'tpms', '') + chip(o.lugCount * 4 + ' lug nuts: ' + (S.lugs ? 'yes' : 'no'), S.lugs, 'lugs', '') + '</div>';
    var full = S.options.length >= LETTERS.length;
    return h + '<button class="pri" data-act="saveopt"' + (full ? ' disabled' : '') + '>' + (full ? 'Tray is full' : 'Save as Option ' + LETTERS[S.options.length]) + '</button>';
  }
  function vTray() {
    var h = '<h2>Options for this customer</h2>';
    if (!S.options.length) return h + '<div class="m">Nothing saved yet. Build a package and save it. The vehicle stays loaded, so the next one is quick.</div>';
    S.options.forEach(function (o, i) {
      var t = totals(o);
      h += '<div class="card"><div class="tot" style="padding-top:0"><span style="color:#f5c518;font-size:12px;letter-spacing:2px">OPTION ' + LETTERS[i] + '</span><b style="font-size:22px">' + money(t.total) + '</b></div><div class="n">' + esc(optTitle(o)) + '</div><div class="m">' + esc([o.wheel ? o.wheel.spec + ' · ' + o.wheel.hub : '', o.wheel && o.wheel.sits, o.wheel ? (o.tpms ? 'TPMS' : 'no TPMS') + ', ' + (o.lugs ? 'lug nuts' : 'no lug nuts') : ''].filter(Boolean).join('. ')) + '</div>' + (o.url ? '<div class="m" style="word-break:break-all">' + esc(o.url) + '</div>' : '') + '<button class="btn" data-act="rmopt" data-val="' + i + '" style="margin-top:8px">Remove</button></div>';
    });
    h += '<div class="row"><label>Customer name<input type="text" data-key="cust.name" value="' + esc(S.cust.name) + '"></label><label>Cell<input type="tel" data-key="cust.phone" value="' + esc(S.cust.phone) + '"></label></div>';
    h += '<button class="go" data-act="links">' + (S.options.every(function (o) { return o.url; }) ? 'Links are ready' : 'Create quote links') + '</button>';
    h += '<textarea id="pcbText" readonly>' + esc(customerText()) + '</textarea><button class="btn" data-act="copy">Copy the text</button><button class="btn" data-act="clear">Start a new customer</button>';
    return h;
  }
  function render() {
    var el = document.getElementById('pcb'); if (!el) return;
    var keep = document.activeElement && document.activeElement.getAttribute && document.activeElement.getAttribute('data-key'), pos = keep ? document.activeElement.selectionStart : null, top = el.scrollTop;
    var st = parseSize(S.sticker), on = parseSize(S.onNow), dias = diaList();
    var src = S.fit.src === 'saved' ? 'Saved by you for this vehicle.' : S.fit.src === 'table' ? 'From the site table. Not checked for this year, so verify it once and it will be remembered.' : 'Not in the site table. Enter it once and it will be remembered.';
    var h = '<div class="bar"><b style="font-size:18px">Package builder</b><button class="btn" data-act="close">Close</button></div><div class="wrap"><div class="main">';
    if (R.err) h += '<div class="err">' + esc(R.err) + '</div>';
    h += '<h2>1 · Vehicle</h2><div class="row">' + field('VIN', 'vin', S.vin || '', '17 characters') + '<button class="btn" data-act="decode" style="align-self:flex-end">Decode</button></div>';
    h += '<div class="row">' + field('Year', 'veh.year', S.veh.year) + field('Make', 'veh.make', S.veh.make) + field('Model', 'veh.model', S.veh.model) + field('Trim', 'veh.trim', S.veh.trim) + '</div>';
    h += '<div class="row">' + field('Bolt pattern', 'fit.bolt', S.fit.bolt, '6x139.7') + field('Hub bore, mm', 'fit.bore', S.fit.bore, '78.1') + field('Factory rim width, in', 'fit.facW', S.fit.facW, '8.5') + field('Factory offset, mm', 'fit.facOff', S.fit.facOff, '24') + '</div><div class="m">' + esc(src) + ' Lugs per wheel: ' + lugCount() + '.</div>';
    h += '<h2>2 · Tire sizes</h2><div class="row">' + field('Door sticker size', 'sticker', S.sticker || '', '265/65R18 112T') + field('On it now, if different', 'onNow', S.onNow || '', '285/45R22') + field('Spare, if listed', 'spare', S.spare || '', '265/70R17') + '</div>';
    if (st && on && Math.abs(pct(on.h, st.h)) >= 0.5) h += '<div class="warn">What is on it now is ' + pctText(pct(on.h, st.h)) + ' than the door sticker size. All sizes below are measured against the sticker.</div>';
    if (st) {
      h += '<h2>3 · Rim size</h2><div class="row">' + dias.map(function (d) { var nt = diaNote(d), spz = parseSize(S.spare), sub = d === st.d ? st.text : (spz && d === spz.d) ? spz.text + ' spare' : (on && d === on.d) ? on.text + ' on now' : (d > st.d ? 'Upsize' : 'Downsize'); return '<button class="chip' + (S.dia === d ? ' on' : '') + '" data-act="dia" data-val="' + d + '" style="height:auto;padding:8px 12px;text-align:left;' + (nt.warn ? 'border-color:#6b4e12' : '') + '"><b style="font-size:20px">' + d + '"</b><br><span class="m">' + esc(sub) + '</span></button>'; }).join('') + '</div>';
      if (S.dia) { var dn = diaNote(S.dia); h += '<div class="' + (dn.warn ? 'warn' : 'm') + '">' + esc(dn.t) + '</div>'; }
      if (S.dia && R.sizes) h += (R.sizes.length ? '<div class="row">' + R.sizes.map(function (c) { return chip(c.text + ' · ' + pctText(c.p) + ' · ' + c.stock + ' in stock', S.tireSize === c.text, 'tsize', c.text); }).join('') + '</div>' : '<div class="warn">TDG has no tires within 3% of the sticker height in this rim size.</div>');
      if (S.dia) h += '<h2>4 · Wheels, ' + S.dia + ' inch</h2>' + vWheels();
      if (S.tireSize) h += '<h2>5 · Tires, ' + esc(S.tireSize) + '</h2>' + vTires();
      h += '<h2>6 · This package</h2>' + vSummary();
    } else h += '<div class="m">Enter the door sticker tire size to see rim sizes, wheels and tires.</div>';
    if (R.busy) h += '<div class="m">' + esc(R.busy) + '</div>';
    h += '</div><div class="side">' + vTray() + '</div></div>';
    el.innerHTML = h; el.scrollTop = top;
    if (keep) { var f = el.querySelector('[data-key="' + keep + '"]'); if (f) { f.focus(); try { f.setSelectionRange(pos, pos); } catch (e) {} } }
  }

  // ── Events ──────────────────────────────────────────────────────
  function setKey(key, val) {
    var p = key.split('.');
    if (p.length === 2) S[p[0]][p[1]] = val; else S[key] = val;
  }
  var timer = null;
  function onInput(e) {
    var key = e.target.getAttribute && e.target.getAttribute('data-key'); if (!key) return;
    setKey(key, e.target.value);
    if (key.indexOf('fit.') === 0) rememberFit();
    if (key === 'veh.make' || key === 'veh.model' || key === 'veh.year') { clearTimeout(timer); timer = setTimeout(function () { lookupFit(); save(); render(); }, 700); }
    save();
    if (key === 'wq' || key === 'tq' || key === 'sticker' || key === 'onNow' || key === 'spare' || key.indexOf('cust.') === 0 || key.indexOf('fit.') === 0) { clearTimeout(timer); timer = setTimeout(render, 350); }
  }
  async function onClick(e) {
    var b = e.target.closest && e.target.closest('[data-act]'); if (!b) return;
    var act = b.getAttribute('data-act'), val = b.getAttribute('data-val');
    R.err = '';
    if (act === 'close') { var el = document.getElementById('pcb'); if (el) el.remove(); document.documentElement.style.overflow = ''; return; }
    if (act === 'decode') return decodeVin();
    if (act === 'dia') { S.dia = +val; S.wheel = null; S.tire = null; S.tireSize = ''; S.finish = ''; R.tires = null; save(); await loadSizes(); await Promise.all([loadWheelsFor(), loadTiresFor()]); return; }
    if (act === 'tsize') { S.tireSize = val; S.tire = null; save(); return loadTiresFor(); }
    if (act === 'stock') S.stockOnly = !S.stockOnly;
    if (act === 'finish') S.finish = val;
    if (act === 'ttype') S.ttype = val;
    if (act === 'tpms') S.tpms = !S.tpms;
    if (act === 'lugs') S.lugs = !S.lugs;
    if (act === 'wheel') { var w = (R.wheels || []).filter(function (x) { return x.itemNumber === val; })[0]; S.wheel = (S.wheel && S.wheel.itemNumber === val) ? null : (w ? snapWheel(w) : null); }
    if (act === 'tire') { var t = (R.tires || []).filter(function (x) { return x.itemNumber === val; })[0]; S.tire = (S.tire && S.tire.itemNumber === val) ? null : (t ? snapTire(t) : null); }
    if (act === 'saveopt') { var o = current(); if (o && S.options.length < LETTERS.length) { S.options.push(JSON.parse(JSON.stringify(o))); S.wheel = null; S.tire = null; } }
    if (act === 'rmopt') S.options.splice(+val, 1);
    if (act === 'links') { save(); return makeLinks(); }
    if (act === 'copy') { var ta = document.getElementById('pcbText'); if (ta) { ta.select(); try { (navigator.clipboard && navigator.clipboard.writeText) ? await navigator.clipboard.writeText(ta.value) : document.execCommand('copy'); b.textContent = 'Copied'; } catch (err) { try { document.execCommand('copy'); b.textContent = 'Copied'; } catch (e2) {} } } return; }
    if (act === 'clear') { if (!confirm('Clear this vehicle and its saved options? Fitment you entered stays remembered.')) return; S = { veh: { year: '', make: '', model: '', trim: '' }, fit: { bolt: '', bore: '', facW: '', facOff: '', src: '' }, options: [], cust: { name: '', phone: '' }, stockOnly: true, tpms: true, lugs: true }; R.wheels = R.tires = R.sizes = null; }
    save(); render();
  }

  function open() {
    if (!owner()) return;
    if (document.getElementById('pcb')) return;
    if (!document.getElementById('pcbCss')) { var st = document.createElement('style'); st.id = 'pcbCss'; st.textContent = CSS; document.head.appendChild(st); }
    var el = document.createElement('div'); el.id = 'pcb';
    el.addEventListener('click', onClick); el.addEventListener('input', onInput);
    document.body.appendChild(el); document.documentElement.style.overflow = 'hidden';
    render();
    if (S.dia && parseSize(S.sticker)) loadSizes().then(function () { return Promise.all([loadWheelsFor(), loadTiresFor()]); });
  }
  function ensureButton() {
    var b = document.getElementById('pcbOpen');
    if (!owner()) { if (b) b.remove(); return; }
    if (b) return;
    if (!document.getElementById('pcbCss')) { var st = document.createElement('style'); st.id = 'pcbCss'; st.textContent = CSS; document.head.appendChild(st); }
    b = document.createElement('button'); b.id = 'pcbOpen'; b.type = 'button'; b.textContent = 'Package builder';
    b.addEventListener('click', open); document.body.appendChild(b);
  }
  window.pcBuilderOpen = open;
  window.__pcBuilderTest = { parseSize: parseSize, candidates: candidates, totals: totals, pct: pct };
  // Owner sign-in is restored after page load, so keep checking for a while, then lightly.
  var tries = 0, iv = setInterval(function () { ensureButton(); if (++tries > 40) { clearInterval(iv); setInterval(ensureButton, 5000); } }, 500);
})();
