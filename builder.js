/* PC Tires package builder (owner only).
 *
 * A side panel that sits beside the normal site. It does not pick wheels or tires.
 * It holds the vehicle and its fitment, works out which rim and tire sizes fit, and
 * runs the site's own searches so the catalogue shows them, pictures and all. On the
 * catalogue it adds a fit note to each card and a finish filter above the wheels.
 * Wheels and tires are added to the cart on the site as usual. The panel reads the
 * cart, checks it against the vehicle, and saves it as Option A, B, C for the customer.
 *
 * Loaded by index.html with one deferred <script> tag. It adds nothing to the page
 * unless the owner is signed in. Everything that touches money comes from the page's
 * own code (retailPrice, cartInstallTotal, wheelAccLines, TDG) and quotes go through
 * the existing /quote endpoint, so prices and checkout stay in one place.
 */
(function () {
  'use strict';
  if (window.__pcBuilder) return;
  window.__pcBuilder = true;

  var KEY = 'pc_builder_v2', MEM = 'pc_fitmem_v1', REC = 'pc_builder_recent_v1';
  var API = window.__pcbApi || '';          // test hook: another host for /builder-recents
  var LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];
  var W = 420, DOCK_MIN = 1100;             // panel width, and the screen width needed to sit beside the site
  var S = fill(load());
  var R = { sizes: null, busy: '', err: '', scans: null, showing: '', cartSig: '', autoFor: '', specs: null, specKey: '', specBusy: false, mine: false, wheelSearch: false, tireSearch: false };   // not persisted

  function fresh() { return { vin: '', veh: { year: '', make: '', model: '', trim: '' }, fit: { bolt: '', bore: '', facW: '', facOff: '', src: '' }, sticker: '', onNow: '', spare: '', sizeFrom: '', dia: null, tireSize: '', finish: '', season: 'all', stockOnly: true, options: [], cust: { name: '', phone: '' } }; }
  function fill(s) { var f = fresh(); s = s || {}; Object.keys(f).forEach(function (k) { if (s[k] === undefined || s[k] === null) s[k] = f[k]; }); return s; }
  function load() { try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { return null; } }
  function save() { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) {} }
  function mem() { try { return JSON.parse(localStorage.getItem(MEM) || '{}'); } catch (e) { return {}; } }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function money(n) { return '$' + (Math.round(n * 100) / 100).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function num(v) { var n = parseFloat(v); return isFinite(n) ? n : null; }
  function cap(s) { return String(s || '').toLowerCase().replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); }); }
  function owner() { try { return typeof isOwner === 'function' && isOwner(); } catch (e) { return false; } }
  function wide() { return window.innerWidth >= DOCK_MIN; }
  function vehKey() { var v = S.veh; return [v.year, v.make, v.model].map(function (x) { return String(x || '').trim().toLowerCase(); }).join('|'); }
  function vehName(v) { v = v || S.veh; return [v.year, v.make, v.model, v.trim].filter(Boolean).join(' '); }
  function theCart() { try { return Array.isArray(cart) ? cart : []; } catch (e) { return []; } }

  // ── Tire size maths ─────────────────────────────────────────────
  function parseSize(s) {
    var m = String(s || '').toUpperCase().replace(/\s+/g, '').match(/^(?:P|LT)?(\d{3})\/(\d{2})Z?R(\d{2})(?:.*?(\d{2,3})([A-Z]))?/);
    if (!m) return null;
    var w = +m[1], a = +m[2], d = +m[3];
    return { w: w, a: a, d: d, h: d * 25.4 + 2 * w * a / 100, text: w + '/' + a + 'R' + d, li: m[4] ? +m[4] : null, sp: m[5] || '' };
  }
  // The rim widths a tire size is approved for. TDG's feed does not carry this, so it comes from the
  // industry sizing rule: the measuring rim is a share of the section width that grows as the sidewall
  // gets lower (70% at 75-series and up, 75% at 60 to 70, 80% at 50 to 55, 85% at 45, 90% at 40 and under),
  // rounded to the half inch. Low-profile sizes may go half an inch narrower and an inch wider; taller
  // sidewalls an inch either way. Tire makers differ by half an inch at the ends, so the ends say "check".
  function rimRange(size) {
    var raw = String(size || '').toUpperCase().replace(/\s+/g, '');
    if (/^LT/.test(raw) || /R\d{2}(\.5)?LT/.test(raw)) return null;       // LT sizes follow their own table
    var ps = parseSize(raw); if (!ps) return null;
    var f = ps.a >= 75 ? 0.70 : ps.a >= 60 ? 0.75 : ps.a >= 50 ? 0.80 : ps.a >= 45 ? 0.85 : 0.90;
    var m = Math.round(ps.w * f / 25.4 * 2) / 2, low = ps.a <= 45;
    return { meas: m, min: m - (low ? 0.5 : 1), max: m + 1, low: low };
  }
  // ok = inside the range, edge = right at the end of it (or half an inch past on a tall sidewall), bad = outside.
  function rimFit(size, width) {
    var r = rimRange(size), w = num(width); if (!r || w == null) return null;
    var txt = r.min + ' to ' + r.max + ' in';
    if (w >= r.min && w <= r.max) return { level: (!r.low && (w === r.min || w === r.max)) ? 'edge' : 'ok', range: txt };
    if (w === r.max + 0.5 || (!r.low && w === r.min - 0.5)) return { level: 'edge', range: txt };   // makers differ by half an inch at the wide end
    return { level: 'bad', range: txt, narrow: w < r.min };
  }
  function rimFitText(size, width, what) {
    var f = rimFit(size, width); if (!f) return null;
    var ps = parseSize(size), name = ps ? ps.text : size;
    if (f.level === 'ok') return { t: name + ' fits ' + what + ' (takes a ' + f.range + ' rim)', level: 'ok' };
    if (f.level === 'edge') return { t: name + ' is at the edge for ' + what + ' (takes about a ' + f.range + ' rim). Check the tire maker\'s sheet', level: 'edge' };
    return { t: name + ' does not fit ' + what + ': it takes a ' + f.range + ' rim, so this one is too ' + (f.narrow ? 'narrow' : 'wide'), level: 'bad' };
  }
  // The tire size to judge a wheel against: the one picked, else the vehicle's own size in that rim diameter.
  function refSize(dia) {
    var list = [S.tireSize, S.onNow, S.sticker, S.spare].map(parseSize).filter(function (z) { return z && z.d === dia; });
    return list[0] ? list[0].text : (specByDia()[dia] || '');
  }
  function pct(h, base) { return (h - base) / base * 100; }
  // Every height in the panel is compared with the door sticker size, and says so.
  function pctText(p) { return Math.abs(p) < 0.05 ? 'same height as the sticker size' : Math.abs(p).toFixed(1) + '% ' + (p > 0 ? 'taller' : 'shorter') + ' than the sticker size'; }
  function pctShort(p) { return Math.abs(p) < 0.05 ? 'same height' : Math.abs(p).toFixed(1) + '% ' + (p > 0 ? 'taller' : 'shorter'); }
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
    // One size below the smallest factory rim, up to 22 inch (or bigger if that is what is on it or in the cart).
    // The list must not depend on the "on it now" box being filled in: trucks go from a 17 to a 20 or 22 all the time.
    var cw = theCart().filter(function (c) { return c.itemType === 'wheel'; })[0], cd = cw ? Math.round(Number(cw.diameter)) || 0 : 0;
    var fd = Object.keys(specByDia()).map(Number), fmin = fd.length ? Math.min.apply(null, fd) : 99, fmax = fd.length ? Math.max.apply(null, fd) : 0;
    var lo = Math.max(15, Math.min(st.d, sp ? sp.d : st.d, cd || 99, fmin) - 1), hi = Math.min(24, Math.max(Math.min(st.d + 5, 22), on ? on.d : 0, cd, fmax));
    var out = [];
    for (var d = lo; d <= hi; d++) out.push(d);
    return out;
  }
  function diaNote(d) {
    var st = parseSize(S.sticker), sp = parseSize(S.spare), on = parseSize(S.onNow);
    if (!st) return { t: '', warn: false };
    if (d === st.d) return { t: 'Door sticker rim size.', warn: false };
    if (sp && d === sp.d) return { t: 'Same rim size as the factory spare, so it clears the brakes.', warn: false };
    if (on && d === on.d) return { t: 'Same rim size as what is on it now.', warn: false };
    var fo = specByDia();
    if (fo[d]) return { t: 'A factory rim size for this model (' + fo[d] + '). Brake clearance can still differ by trim.', warn: false };
    var fds = Object.keys(fo).map(Number);
    var floor = Math.min.apply(null, [st.d, sp ? sp.d : st.d].concat(fds));
    if (d < floor) return { t: 'Below the smallest known factory rim. Brake clearance is not confirmed.', warn: true };
    return { t: d > st.d ? 'Larger rim than the door sticker.' : 'Smaller rim than the door sticker.', warn: false };
  }

  // ── Fitment: remembered per vehicle, else the site's own table ──
  // The site's own tables are keyed "Make Model". Match loosely so typing or a VIN decode both find the row.
  function tableKey(tbl) {
    try { var want = (S.veh.make + ' ' + S.veh.model).toLowerCase().replace(/[^a-z0-9]/g, ''); if (!want) return null; return Object.keys(tbl).filter(function (k) { return k.toLowerCase().replace(/[^a-z0-9]/g, '') === want; })[0] || null; } catch (e) { return null; }
  }
  // Factory tire sizes the site lists for this model. By model only: not by year or trim.
  function modelSizes() {
    var out = [];
    try { var k = tableKey(OEM_SIZES); if (k) out.push(OEM_SIZES[k]); } catch (e) {}
    try { var a = tableKey(OEM_ALT_SIZES); (a ? OEM_ALT_SIZES[a] : []).forEach(function (z) { if (out.indexOf(z) < 0) out.push(z); }); } catch (e) {}
    return out;
  }
  // Suggestions under the Make, Model and Trim boxes, from the site's vehicle list. Typing anything else still works.
  function lists() {
    var mk = [], md = [], tr = [];
    try {
      mk = Object.keys(VD).sort();
      var low = function (v) { return String(v || '').trim().toLowerCase(); };
      var mkKey = mk.filter(function (k) { return low(k) === low(S.veh.make); })[0];
      if (mkKey) { md = Object.keys(VD[mkKey]).sort(); var mdKey = md.filter(function (k) { return low(k) === low(S.veh.model); })[0]; if (mdKey) tr = VD[mkKey][mdKey] || []; }
    } catch (e) {}
    [['pcbMakes', mk], ['pcbModels', md], ['pcbTrims', tr]].forEach(function (p) {
      var el = document.getElementById(p[0]);
      if (!el) { el = document.createElement('datalist'); el.id = p[0]; document.body.appendChild(el); }
      var html = p[1].map(function (v) { return '<option value="' + esc(v) + '">'; }).join('');
      if (el.getAttribute('data-h') !== String(html.length) + ':' + (p[1][0] || '')) { el.innerHTML = html; el.setAttribute('data-h', String(html.length) + ':' + (p[1][0] || '')); }
    });
  }
  // "ford f-150" typed on a call becomes "Ford F-150" once it matches the site list.
  function tidyVeh() {
    try {
      var low = function (v) { return String(v || '').trim().toLowerCase(); };
      var mk = Object.keys(VD).filter(function (k) { return low(k) === low(S.veh.make); })[0];
      if (!mk) return;
      S.veh.make = mk;
      var md = Object.keys(VD[mk]).filter(function (k) { return low(k) === low(S.veh.model); })[0];
      if (md) S.veh.model = md;
    } catch (e) {}
  }
  function lookupFit() {
    var m = mem()[vehKey()];
    if (m) { S.fit = { bolt: m.bolt || '', bore: m.bore || '', facW: m.facW || '', facOff: m.facOff || '', src: 'saved', ok: !!m.ok, tpms: m.tpms || '' }; return; }
    var t = null;
    try { var tk = tableKey(OEM_BOLT_PATTERNS); if (tk) t = OEM_BOLT_PATTERNS[tk]; } catch (e) {}
    S.fit = t ? { bolt: String(t.bolt || '').replace(/[×X]/g, 'x'), bore: t.bore || '', facW: '', facOff: '', src: 'table', ok: false } : { bolt: '', bore: '', facW: '', facOff: '', src: '', ok: false };
  }
  function rememberFit() {
    if (!S.veh.make || !S.veh.model || (!S.fit.bolt && !S.fit.tpms)) return;
    var m = mem(), k = vehKey(); m[k] = { bolt: S.fit.bolt, bore: S.fit.bore, facW: S.fit.facW, facOff: S.fit.facOff, ok: !!S.fit.ok, tpms: S.fit.tpms || '', ts: Date.now() };
    try { localStorage.setItem(MEM, JSON.stringify(m)); } catch (e) {}
    if ((S.fit.src !== 'table' && S.fit.src !== 'lookup') || S.fit.ok) S.fit.src = 'saved';
    putFitSoon(k);
  }

  // ── Fitment shared between devices ──────────────────────────────
  // Saved in this browser first, then copied to the site so the phone and the computer agree.
  var putTimers = {};
  function fitApi(body) {
    body.ownerToken = window._ownerToken || '';
    return fetch(API + '/builder-fitment', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(function (r) { return r.json(); });
  }
  function putFitSoon(k) {
    if (!window._ownerToken) return;
    clearTimeout(putTimers[k]);
    putTimers[k] = setTimeout(function () { var f = mem()[k]; if (f && (f.bolt || f.tpms)) fitApi({ action: 'put', key: k, fit: f }).catch(function () {}); }, 1500);
  }
  // Two copies of one vehicle: the newer one wins field by field, and a blank never wipes out a value.
  function mergeFit(a, b) {
    var n = (a.ts || 0) >= (b.ts || 0) ? a : b, o = n === a ? b : a;
    return { bolt: n.bolt || o.bolt || '', bore: n.bore || o.bore || '', facW: n.facW || o.facW || '', facOff: n.facOff || o.facOff || '', ok: !!(n.ok || (o.ok && (o.bolt || '') === (n.bolt || o.bolt || ''))), tpms: n.tpms || o.tpms || '', ts: Math.max(n.ts || 0, o.ts || 0) };
  }
  function sameFit(a, b) { return a && b && a.bolt === b.bolt && a.bore === b.bore && a.facW === b.facW && a.facOff === b.facOff && !!a.ok === !!b.ok && (a.tpms || '') === (b.tpms || ''); }
  async function syncFit() {
    if (!window._ownerToken) return;
    try {
      var j = await fitApi({ action: 'all' }); if (!j || !j.ok) return;
      var server = j.fits || {}, m = mem(), cur = vehKey(), before = JSON.stringify(m[cur] || null);
      Object.keys(server).forEach(function (k) { m[k] = m[k] ? mergeFit(m[k], server[k]) : server[k]; });
      Object.keys(m).forEach(function (k) {
        if (!m[k] || (!m[k].bolt && !m[k].tpms) || sameFit(m[k], server[k])) return;
        if (!m[k].ts) m[k].ts = Date.now();
        fitApi({ action: 'put', key: k, fit: m[k] }).catch(function () {});
      });
      try { localStorage.setItem(MEM, JSON.stringify(m)); } catch (e) {}
      if (JSON.stringify(m[cur] || null) !== before && S.veh.model) { lookupFit(); save(); render(); refreshSite(); }
    } catch (e) {}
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
      S.vin = vin; S.veh = { year: d.ModelYear || '', make: cap(d.Make), model: d.Model || '', trim: d.Trim || '' };
      lookupFit();
      S.dia = null; S.tireSize = ''; R.sizes = null; R.specKey = '';
    } catch (e) { R.err = e.message || 'VIN lookup failed.'; }
    R.busy = ''; save(); stash(); render(); loadSpecs();
  }

  // ── Factory options for this vehicle (looked up on the web once, then kept on the site) ──
  function specApi(body) {
    body.ownerToken = window._ownerToken || '';
    return fetch(API + '/builder-specs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(function (r) { return r.json(); });
  }
  function specReady() { return /^(19|20)\d{2}$/.test(String(S.veh.year || '').trim()) && S.veh.make && S.veh.model; }
  // Shows what is already on file for this vehicle. Never starts a new lookup by itself.
  async function loadSpecs() {
    var k = vehKey(); if (!specReady() || !window._ownerToken) { R.specs = null; R.specKey = ''; return; }
    if (R.specKey === k) return;
    R.specKey = k; R.specs = null;
    try { var j = await specApi({ action: 'get', year: S.veh.year, make: S.veh.make, model: S.veh.model }); if (R.specKey === k && j && j.ok) { R.specs = j.specs || null; render(); } } catch (e) {}
  }
  async function lookupSpecs(refresh) {
    if (!specReady()) return;
    var k = vehKey(); R.specBusy = true; R.err = ''; render();
    try {
      var j = await specApi({ action: 'lookup', year: S.veh.year, make: S.veh.make, model: S.veh.model, trim: S.veh.trim || '', refresh: !!refresh });
      if (j && j.ok && j.specs) { if (vehKey() === k) { R.specs = j.specs; R.specKey = k; } }
      else R.err = (j && j.error) || 'The factory lookup did not answer.';
    } catch (e) { R.err = 'The factory lookup failed: ' + (e.message || e); }
    R.specBusy = false; render();
  }
  function specTrims() { return (R.specs && R.specKey === vehKey() && Array.isArray(R.specs.trims)) ? R.specs.trims : []; }
  // Factory tire size for each rim diameter, from the looked-up trims.
  function specByDia() {
    var out = {};
    specTrims().forEach(function (t) { var ps = parseSize(t.tire); if (ps && !out[ps.d]) out[ps.d] = ps.text; });
    return out;
  }
  function specWheel(t) { var m = String(t.wheel || '').match(/(\d{2})\s*[xX×]\s*(\d+(?:\.\d+)?)/); return m ? { d: +m[1], w: m[2] } : null; }
  function useTrim(i) {
    var t = specTrims()[i]; if (!t) return;
    if (parseSize(t.tire)) { S.sticker = t.tire; S.sizeFrom = 'spec'; }
    var w = specWheel(t);
    if (w) S.fit.facW = w.w;
    if (t.offset != null) S.fit.facOff = String(t.offset);
    if (t.trim && !S.veh.trim) S.veh.trim = t.trim;
    rememberFit(); R.sizes = null; R.autoFor = ''; save(); render(); refreshSite();
    if (!followCartWheel() && S.dia && parseSize(S.sticker)) loadSizes();
  }
  function useSpecFit() {
    var sp = R.specs; if (!sp) return;
    if (sp.boltPattern) S.fit.bolt = sp.boltPattern;
    if (sp.centreBore != null) S.fit.bore = String(sp.centreBore);
    S.fit.ok = false; S.fit.src = 'lookup';
    rememberFit(); save(); render(); refreshSite();
  }
  function vSpecs() {
    if (!specReady()) return '';
    var sp = (R.specKey === vehKey()) ? R.specs : null;
    if (R.specBusy) return '<div class="card"><div class="n">Factory options</div><div class="m">Searching for the factory wheel and tire options for the ' + esc(vehName()) + '. This takes up to half a minute.</div></div>';
    if (!sp) return '<button class="btn" data-act="speclook">Look up factory options for this vehicle</button>';
    var h = '<div class="card"><div class="n">Factory options</div><div class="m">' + (sp.searched ? 'Looked up on the web' : 'From the AI without a web search, so treat it as a rough guide') + (sp.at ? ' on ' + esc(sp.at) : '') + '. Check it against the vehicle before ordering.</div>';
    var facts = [sp.boltPattern ? 'Bolt pattern ' + sp.boltPattern : '', sp.centreBore != null ? 'centre bore ' + sp.centreBore + ' mm' : '', sp.thread ? 'lugs ' + sp.thread + (sp.lugSeat ? ', ' + sp.lugSeat + ' seat' : '') : '', sp.torqueNm != null ? 'torque ' + sp.torqueNm + ' Nm' : '', sp.tpms ? (sp.tpms === 'indirect' ? 'TPMS has no sensors in the wheels' : 'TPMS sensors in the wheels') : ''].filter(Boolean);
    if (facts.length) h += '<div style="font-size:14px;margin-top:6px">' + esc(facts.join(' · ')) + '</div>';
    var bDiff = sp.boltPattern && S.fit.bolt && normBp(sp.boltPattern) !== normBp(S.fit.bolt), rDiff = sp.centreBore != null && num(S.fit.bore) != null && Math.abs(sp.centreBore - num(S.fit.bore)) > 0.25;
    if (bDiff || rDiff) h += '<div class="err" style="margin-top:8px">The lookup and the boxes above disagree: ' + esc([bDiff ? 'bolt pattern ' + S.fit.bolt + ' above, ' + sp.boltPattern + ' looked up' : '', rDiff ? 'hub bore ' + S.fit.bore + ' above, ' + sp.centreBore + ' looked up' : ''].filter(Boolean).join('; ')) + '. Find out which is right before ordering.<br><button class="btn" data-act="specfit" style="margin-top:8px">Use the looked-up numbers</button></div>';
    else if ((sp.boltPattern && !S.fit.bolt) || (sp.centreBore != null && !S.fit.bore)) h += '<button class="btn" data-act="specfit" style="margin-top:8px">Fill in bolt pattern and hub bore from this</button>';
    else if (sp.boltPattern && S.fit.bolt) h += '<div class="m gd" style="margin-top:4px">Bolt pattern and hub bore match the boxes above.</div>';
    if (sp.tpms === 'indirect' && S.fit.tpms !== 'none') h += '<button class="btn" data-act="tpmsveh" data-val="none" style="margin-top:8px">Set this vehicle to no TPMS sensors</button>';
    var tr = specTrims();
    if (tr.length) {
      h += '<table style="margin-top:8px"><tr><th>Came on</th><th>Tire</th><th>Wheel</th><th></th></tr>' + tr.map(function (t, i) {
        var cur = parseSize(S.sticker), ps = parseSize(t.tire), on = cur && ps && cur.text === ps.text;
        return '<tr><td>' + esc(t.trim || 'All trims') + '</td><td>' + esc(t.tire || '') + '</td><td>' + esc(t.wheel || '') + (t.offset != null ? ' ' + sgn(t.offset) : '') + '</td><td><button class="btn" data-act="spectrim" data-val="' + i + '" style="min-height:36px;padding:0 10px;font-size:13px' + (on ? ';border-color:#f5c518' : '') + '">' + (on ? 'In use' : 'Use') + '</button></td></tr>';
      }).join('') + '</table><div class="m">Use fills in the door sticker size and the factory rim width and offset for that version.</div>';
    }
    var f = sp.fits;
    if (f) h += '<div class="m" style="margin-top:6px">Wheels listed as fitting without changes: ' + esc([f.diaMin && f.diaMax ? f.diaMin + ' to ' + f.diaMax + ' inch' : '', f.widthMin && f.widthMax ? f.widthMin + ' to ' + f.widthMax + ' in wide' : '', f.offsetMin != null && f.offsetMax != null ? 'offset ' + sgn(f.offsetMin) + ' to ' + sgn(f.offsetMax) : ''].filter(Boolean).join(', ')) + '.</div>';
    if (sp.notes) h += '<div class="m" style="margin-top:6px">' + esc(sp.notes) + '</div>';
    var src = (sp.sources || []).filter(function (x) { return x && /^https:\/\//.test(x.url); });
    if (src.length) h += '<div class="m" style="margin-top:6px">Sources: ' + src.map(function (x) { var host = x.url.replace(/^https:\/\/(www\.)?/, '').split('/')[0]; return '<a href="' + esc(x.url) + '" target="_blank" rel="noopener" style="color:#f5c518">' + esc(host) + '</a>'; }).join(', ') + '</div>';
    h += '<button class="btn" data-act="specagain" style="margin-top:8px;min-height:36px;font-size:13px">Look up again</button></div>';
    return h;
  }

  // ── Recent vehicles ─────────────────────────────────────────────
  // Two sources. This browser keeps the last few vehicles worked on here, with their saved options.
  // The server list is every vehicle scanned in /tech, so a scan on the phone shows up on the computer.
  function drafts() { try { return JSON.parse(localStorage.getItem(REC) || '[]'); } catch (e) { return []; } }
  // A vehicle is filed under its VIN. A phone-call vehicle with no VIN gets its own id, so two callers
  // with the same year, make and model do not overwrite each other.
  function curId(make) {
    var vin = String(S.vin || '').trim().toUpperCase();
    if (vin.length === 17) return vin;
    if (!(S.veh.year && S.veh.make && S.veh.model)) return '';
    if (!S.did && make) S.did = 'veh:' + Date.now().toString(36);
    return S.did || '';
  }
  function stash() {
    var id = curId(true);
    if (!id || !S.veh.model) return;
    var list = drafts().filter(function (d) { return d.id !== id && !(S.did && id !== S.did && d.id === S.did); });
    list.unshift({ id: id, name: vehName(), at: Date.now(), s: S });
    try { localStorage.setItem(REC, JSON.stringify(list.slice(0, 8))); } catch (e) {}
  }
  async function loadScans() {
    if (!window._ownerToken) { R.scans = []; return; }
    try {
      var r = await fetch(API + '/builder-recents', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ownerToken: window._ownerToken }) });
      var j = await r.json();
      R.scans = (j && j.ok && Array.isArray(j.vehicles)) ? j.vehicles : [];
    } catch (e) { R.scans = []; }
    render();
  }
  function dayLabel(date) {
    try {
      var fmt = function (ms) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms)); };
      if (date === fmt(Date.now())) return 'today';
      if (date === fmt(Date.now() - 864e5)) return 'yesterday';
      var p = String(date).split('-');
      return ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][+p[1] - 1] + ' ' + (+p[2]);
    } catch (e) { return ''; }
  }
  function recentList() {
    var seen = {}, out = [];
    var mine = curId(false);
    drafts().forEach(function (d) { if (d.id === mine) return; seen[d.id] = 1; var n = (d.s && d.s.options ? d.s.options.length : 0), who = d.s && d.s.cust && d.s.cust.name ? ' · ' + d.s.cust.name : ''; out.push({ id: d.id, label: d.name, sub: (n ? n + ' option' + (n === 1 ? '' : 's') + ' saved' : (d.id.indexOf('veh:') === 0 ? 'no VIN' : 'opened here')) + who }); });
    (R.scans || []).forEach(function (v) { if (seen[v.vin] || v.vin === String(S.vin || '').toUpperCase()) return; seen[v.vin] = 1; out.push({ id: v.vin, label: vehName({ year: v.year, make: cap(v.make), model: v.model, trim: '' }) || v.vin, sub: 'scanned ' + dayLabel(v.date) + (v.customer ? ' · ' + v.customer : '') }); });
    return out.slice(0, 10);
  }
  function switchTo(id) {
    stash();
    var d = drafts().filter(function (x) { return x.id === id; })[0];
    if (d && d.s) S = fill(d.s);
    else {
      var v = (R.scans || []).filter(function (x) { return x.vin === id; })[0]; if (!v) return;
      S = fresh(); S.vin = v.vin; S.veh = { year: String(v.year || ''), make: cap(v.make), model: v.model || '', trim: v.trim || '' };
      lookupFit();
      if (v.size) { S.sticker = v.size; S.sizeFrom = 'tech'; }
    }
    R.sizes = null; R.err = ''; R.showing = ''; R.autoFor = ''; R.wheelSearch = R.tireSearch = false; R.specKey = ''; R.specs = null; save(); render(); refreshSite(); loadSpecs();
    if (!S.veh.model && S.vin) decodeVin();
    else if (S.dia && parseSize(S.sticker)) loadSizes();
  }

  // ── TDG: which tire sizes exist for this rim (same calls the catalogue makes) ──
  var SEASONS = [['all', 'Any tire'], ['winter', 'Winter'], ['allweather', 'All-weather'], ['allseason', 'All-season'], ['summer', 'Summer']];
  function seasonName() { var k = S.season || 'all', hit = SEASONS.filter(function (x) { return x[0] === k; })[0]; return hit ? hit[1] : 'Any tire'; }
  function seasonOk(t) {
    var k = S.season || 'all'; if (k === 'all') return true;
    var z = String(t.season || '').toLowerCase().replace(/[\s-]/g, '');
    return k === 'winter' ? z.indexOf('winter') >= 0 : k === 'allweather' ? z.indexOf('allweather') >= 0 : k === 'allseason' ? z.indexOf('allseason') >= 0 : z.indexOf('summer') >= 0;
  }
  function rows(r) { return Array.isArray(r) ? r : (r && (r.data || r.products || r.items || r.results)) || []; }
  async function loadSizes() {
    var st = parseSize(S.sticker); if (!st || !S.dia) return;
    var cands = candidates(st, S.dia);
    R.sizes = null; R.busy = 'Checking which ' + S.dia + ' inch tire sizes TDG has…'; render();
    try {
      var params = { tireSizes: cands.map(function (c) { return c.text; }) };
      var pair = await Promise.all([tdgFetch('search', params), tdgFetch('inventory', params)]);
      var inv = {}; rows(pair[1]).forEach(function (i) { if (i && i.itemNumber) inv[i.itemNumber] = i; });
      var count = {};
      rows(pair[0]).forEach(function (p) {
        if (/wheel|rim/i.test(p.type || '')) return;
        var t = normaliseTire(p, inv[p.itemNumber]), ps = parseSize(t.size);
        if (!ps || !seasonOk(t)) return;
        count[ps.text] = count[ps.text] || { all: 0, stock: 0 };
        count[ps.text].all++; if (t.qtyAvailable >= 4) count[ps.text].stock++;
      });
      R.sizes = cands.map(function (c) { var k = count[c.text] || { all: 0, stock: 0 }; return Object.assign({}, c, k); }).filter(function (c) { return c.all > 0; });
      R.sizesFor = S.season || 'all';
    } catch (e) { R.err = 'TDG size check failed: ' + (e.message || e); R.sizes = []; }
    R.busy = ''; save(); render();
  }

  // ── Drive the site's own catalogue ──────────────────────────────
  function afterShow() { if (!wide()) hide(); }       // on a phone the panel covers the site, so step out of the way
  async function showWheels() {
    if (!S.fit.bolt || !S.dia) return;
    hookSite();
    R.showing = S.dia + ' inch wheels in ' + S.fit.bolt; R.wheelSearch = true; R.mine = true; render(); afterShow();
    try {
      await loadWheels({ boltPatterns: [S.fit.bolt], diameters: [String(S.dia)] });
      if (typeof smoothScroll === 'function') smoothScroll('#catalog');
    } catch (e) { R.err = 'The site could not load wheels: ' + (e.message || e); render(); }
    R.mine = false;
  }
  async function showTires(size) {
    var p = (typeof parseRawSize === 'function') ? parseRawSize(size) : null; if (!p) return;
    hookSite();
    S.tireSize = size; R.showing = size + ((S.season || 'all') === 'all' ? '' : ' ' + seasonName().toLowerCase()) + ' tires'; R.tireSearch = true; R.mine = true; save(); render(); afterShow();
    try {
      await runRawSizeSearch(p, 'builder');
      // Carry the season choice onto the site's own filter buttons.
      var k = S.season || 'all';
      if (k !== 'all' && typeof filterTires === 'function') {
        var btn = Array.prototype.filter.call(document.querySelectorAll('#tire-chips-row .chip'), function (b) { return String(b.getAttribute('onclick') || '').indexOf("'" + k + "'") >= 0; })[0];
        if (btn) await filterTires(k, btn);
      }
    } catch (e) { R.err = 'The site could not load tires: ' + (e.message || e); render(); }
    R.mine = false;
  }

  // ── On the main site: a fit note on every card, and a finish filter above the wheels ──
  // The catalogue keeps its own pictures, prices and Add to Cart. This only narrows the list the
  // builder asked for and writes one line on each card. Searches run from the site itself are left alone.
  var hooked = false;
  function boltOk(w) { var bp = normBp(S.fit.bolt); return !bp || normBp(w.boltPattern).split(/[,;\/]+/).some(function (x) { return x === bp; }); }
  function fitOn() { return !!(R.wheelSearch && S.fit.bolt && owner()); }
  function hookSite() {
    if (hooked || typeof window.renderWheels !== 'function' || typeof window.loadWheels !== 'function') return;
    hooked = true;
    var drawW = window.renderWheels, loadW = window.loadWheels, drawT = window.renderTires, loadT = window.loadTires;
    window.loadWheels = function () { if (!R.mine) R.wheelSearch = false; return loadW.apply(this, arguments); };
    if (typeof loadT === 'function') window.loadTires = function () { if (!R.mine) R.tireSearch = false; return loadT.apply(this, arguments); };
    window.renderWheels = function () {
      if (fitOn()) { try { narrow(); } catch (e) {} }
      var r = drawW.apply(this, arguments);
      try { if (fitOn()) { noteWheels(); drawStrip(); } else dropStrip(); } catch (e) {}
      return r;
    };
    if (typeof drawT === 'function') window.renderTires = function () { var r = drawT.apply(this, arguments); try { dropStrip(); noteTires(); } catch (e) {} return r; };
  }
  function baseWheels() { return allWheels.filter(function (w) { if (!boltOk(w) || (S.dia && Math.round(Number(w.diameter)) !== S.dia) || (S.stockOnly && !(w.qtyAvailable >= 4))) return false; var hn = hubNote(w); if (hn.bad || (S.directOnly && hn.rings)) return false; if (S.okOnly) { var p = place(w); if (p && p.band === 'far') return false; } return true; }); }
  function tooSmall() { return allWheels.filter(function (w) { return boltOk(w) && (!S.dia || Math.round(Number(w.diameter)) === S.dia) && hubNote(w).bad; }).length; }
  function narrow() {
    var base = baseWheels(), ids = {};
    if (S.finish && !base.some(function (w) { return (w.finish || 'Other') === S.finish; })) S.finish = '';
    base.forEach(function (w) { if (!S.finish || (w.finish || 'Other') === S.finish) ids[w.itemNumber] = 1; });
    filteredWheels = filteredWheels.filter(function (w) { return ids[w.itemNumber]; });
    var so = document.getElementById('wSortOrder');
    if (!so || !so.value || so.value === 'default') filteredWheels.sort(function (a, b) { return retailPrice(a) - retailPrice(b); });
    var n = document.getElementById('wheelCount'); if (n) n.textContent = filteredWheels.length;
  }
  // Stock is said in sets, not counts: what matters is whether four are there.
  function stockText(q) {
    q = Number(q) || 0;
    return q >= 8 ? 'More than one set in stock' : q >= 4 ? 'One set in stock' : q > 0 ? 'Only ' + q + ' in stock, not a full set' : 'Out of stock';
  }
  function cardItem(card) { var b = card.querySelector('.add-btn'), m = b && String(b.getAttribute('onclick') || '').match(/addToCart\('([^']+)'/); return m ? m[1] : null; }
  function addNote(card, text, level, anchorSel) {
    if (card.querySelector('.pcb-fit')) return;
    var d = document.createElement('div'); d.className = 'pcb-fit' + (level ? ' ' + level : ''); d.textContent = text;
    var a = card.querySelector(anchorSel);
    if (a && a.parentNode) a.parentNode.insertBefore(d, a.nextSibling); else card.appendChild(d);
  }
  function noteWheels() {
    var grid = document.getElementById('tireGrid'); if (!grid) return;
    var by = {}; allWheels.forEach(function (w) { by[w.itemNumber] = w; });
    Array.prototype.forEach.call(grid.querySelectorAll('.wheel-card'), function (card) {
      var w = by[cardItem(card)]; if (!w) return;
      var v = verdict(w), ref = refSize(Math.round(Number(w.diameter))), rf = ref ? rimFitText(ref, w.width, 'this ' + w.width + ' in width') : null;
      var lvl = v.level === 'bad' ? 'bad' : (rf && rf.level === 'bad') ? 'bad' : (v.level === 'warn' || (rf && rf.level === 'edge')) ? 'warn' : 'good';
      addNote(card, v.text + '. ' + (rf ? rf.t + '. ' : '') + stockText(w.qtyAvailable), lvl, '.wc-bolt');
    });
  }
  function noteTires() {
    var st = parseSize(S.sticker), grid = document.getElementById('tireGrid');
    if (!R.tireSearch || !st || !grid || !owner()) return;
    var by = {}; allTires.forEach(function (t) { by[t.itemNumber] = t; });
    Array.prototype.forEach.call(grid.querySelectorAll('.tire-card'), function (card) {
      var t = by[cardItem(card)], ps = t && parseSize(t.size); if (!ps) return;
      var low = st.li && +t.loadIndex && +t.loadIndex < st.li, p = pctText(pct(ps.h, st.h));
      var cw = cartWheel(), rf = (cw && Math.round(Number(cw.diameter)) === ps.d) ? rimFitText(t.size, cw.width, 'the ' + cw.width + ' in wheel in the cart') : (!cw && ps.d === st.d && num(S.fit.facW) != null) ? rimFitText(t.size, S.fit.facW, 'the factory ' + S.fit.facW + ' in rim') : null;
      addNote(card, [p.charAt(0).toUpperCase() + p.slice(1), low ? 'load index ' + t.loadIndex + ' is below the sticker ' + st.li : '', rf ? rf.t : '', stockText(t.qtyAvailable)].filter(Boolean).join(' · '), (low || (rf && rf.level === 'bad')) ? 'bad' : (rf && rf.level === 'edge') ? 'warn' : '', '.tc-name');
    });
  }
  function dropStrip() { var el = document.getElementById('pcbStrip'); if (el) el.remove(); }
  function drawStrip() {
    var grid = document.getElementById('tireGrid'); if (!grid || !grid.parentNode) return;
    var el = document.getElementById('pcbStrip');
    if (!el) { el = document.createElement('div'); el.id = 'pcbStrip'; el.addEventListener('click', onStrip); grid.parentNode.insertBefore(el, grid); }
    var fin = {}; baseWheels().forEach(function (w) { var f = w.finish || 'Other'; fin[f] = (fin[f] || 0) + 1; });
    var names = Object.keys(fin).sort(function (a, b) { return fin[b] - fin[a]; });
    var sc = function (label, on, act, val) { return '<button type="button" class="chip' + (on ? ' active' : '') + '" data-pcb="' + act + '" data-val="' + esc(val) + '">' + esc(label) + '</button>'; };
    var fw = num(S.fit.facW), fo = num(S.fit.facOff);
    el.innerHTML = '<div class="pcb-t">Fit check for ' + esc(vehName() || 'this vehicle') + ': ' + esc(S.fit.bolt) + (S.fit.bore ? ', hub ' + esc(S.fit.bore) + ' mm' : '') + (fw != null && fo != null ? ', factory wheel ' + fw + ' in wide at ' + sgn(fo) : '') + '. ' + (S.fit.ok ? '' : 'Bolt pattern and hub bore are not confirmed for this vehicle yet. ') + (tooSmall() ? tooSmall() + ' not shown: bore smaller than the ' + esc(S.fit.bore) + ' mm hub. ' : '') + 'Cheapest first.</div>' +
      '<div class="pcb-r">' + sc('Full set in stock', S.stockOnly, 'stock', '') + (num(S.fit.bore) ? sc('Direct hub fit only', !!S.directOnly, 'direct', '') : '') + (fw != null && fo != null ? sc('Acceptable offset only', !!S.okOnly, 'okonly', '') : '') + sc('Any finish', !S.finish, 'finish', '') + names.map(function (f) { return sc(f + ' (' + fin[f] + ')', S.finish === f, 'finish', f); }).join('') + '</div>';
  }
  function onStrip(e) {
    var b = e.target.closest && e.target.closest('[data-pcb]'); if (!b) return;
    var k = b.getAttribute('data-pcb');
    if (k === 'stock') S.stockOnly = !S.stockOnly; else if (k === 'okonly') S.okOnly = !S.okOnly; else if (k === 'direct') S.directOnly = !S.directOnly; else S.finish = b.getAttribute('data-val') || '';
    save(); refreshSite();
  }
  // Redraw the catalogue so the notes follow a change to the vehicle or its fitment.
  function refreshSite() {
    try {
      if (!hooked) return;
      if (typeof catalogMode !== 'undefined' && catalogMode === 'wheels') applyWheelRefinements(); else if (typeof renderTires === 'function') renderTires();
    } catch (e) {}
  }

  // ── Fit checks for one wheel ────────────────────────────────────
  // How far a wheel may move from the factory position. Trade guidance is to stay within about 5 mm
  // of factory where possible (Modern Tire Dealer, Wheel-Size); 5 to 15 mm trades clearance for stance,
  // and past 15 mm fender and suspension clearance has to be checked on the vehicle.
  var NEAR = 5, OKMM = 15;
  function hubNote(w) {
    var bore = num(S.fit.bore), wb = num(w.hubBore);
    if (!bore || !wb) return { t: 'Hub bore not checked', bad: false, rings: false, known: false };
    if (wb < bore - 0.15) return { t: 'Wheel bore ' + wb + ' is smaller than the ' + bore + ' hub', bad: true, rings: false, known: true };
    if (Math.abs(wb - bore) <= 0.15) return { t: 'Direct hub fit, ' + wb, bad: false, rings: false, known: true };
    return { t: 'Needs hub rings, ' + wb + ' to ' + bore, bad: false, rings: true, known: true };
  }
  function place(w) {
    var fw = num(S.fit.facW), fo = num(S.fit.facOff), ww = num(w.width), wo = num(w.offset);
    if (fw == null || fo == null || ww == null || wo == null) return null;
    var half = (ww - fw) / 2 * 25.4, out = Math.round(half + (fo - wo)), inn = Math.round(half - (fo - wo));
    var worst = Math.max(Math.abs(out), Math.abs(inn));
    var a = out === 0 ? 'outer edge where the factory wheel sat' : Math.abs(out) + ' mm further ' + (out > 0 ? 'out' : 'in') + ' than factory';
    var b = inn === 0 ? '' : ', inner edge ' + Math.abs(inn) + ' mm ' + (inn > 0 ? 'closer to the suspension' : 'further from the suspension');
    return { out: out, inn: inn, worst: worst, band: worst <= NEAR ? 'near' : worst <= OKMM ? 'ok' : 'far', where: a + b };
  }
  function placeText(p) {
    if (!p) return 'Offset not checked';
    if (p.band === 'near') return 'Sits like factory: ' + p.where;
    if (p.band === 'ok') return 'Acceptable offset: ' + p.where;
    return 'Big change: ' + p.where + '. Check fender and suspension clearance';
  }
  function sitsNote(w) { var p = place(w); return p ? placeText(p) : ''; }
  // One verdict per wheel. bad = will not fit, warn = fits but moves a long way, good = fits.
  function verdict(w) {
    var bolt = !S.fit.bolt ? null : boltOk(w), hub = hubNote(w), p = place(w);
    var level = (bolt === false || hub.bad) ? 'bad' : (p && p.band === 'far') ? 'warn' : 'good';
    var head = bolt === false ? 'Does not fit: bolt pattern ' + w.boltPattern + ' is not ' + S.fit.bolt
      : hub.bad ? 'Does not fit: ' + hub.t.charAt(0).toLowerCase() + hub.t.slice(1)
      : bolt === null ? 'Bolt pattern not checked'
      : !hub.known ? 'Bolt pattern fits, hub bore not checked'
      : hub.rings ? 'Fits with hub rings, ' + num(w.hubBore) + ' to ' + num(S.fit.bore) : 'Fits: bolt pattern and hub bore match';
    return { level: level, head: head, pos: placeText(p), text: head + '. ' + placeText(p) };
  }
  function wheelSpec(w) { var o = num(w.offset); return Math.round(w.diameter) + 'x' + w.width + ' ' + (o == null ? '' : (o >= 0 ? '+' : '') + o); }
  function itemNotes(c) {
    var out = [];
    if (c.itemType === 'wheel') {
      var bolt = !S.fit.bolt ? null : boltOk(c), hub = hubNote(c), p = place(c);
      out.push(bolt === null ? { t: 'Bolt pattern: enter the vehicle bolt pattern to check it', bad: false }
        : bolt ? { t: 'Bolt pattern: ' + S.fit.bolt + ' matches (wheel is drilled ' + c.boltPattern + ')', bad: false, good: true }
        : { t: 'Bolt pattern: wheel is ' + c.boltPattern + ', vehicle is ' + S.fit.bolt + '. Does not fit', bad: true });
      out.push({ t: 'Hub bore: ' + hub.t.charAt(0).toLowerCase() + hub.t.slice(1), bad: hub.bad, good: hub.known && !hub.bad });
      out.push(p ? { t: 'Offset ' + sgn(num(c.offset)) + ' on a ' + c.width + ' in wheel. ' + placeText(p), bad: false, warn: p.band === 'far', good: p.band !== 'far' }
        : { t: 'Offset: enter the factory rim width and offset in step 1 to check it', bad: false });
      if (c.lugSeat) out.push({ t: 'Lug seat: ' + String(c.lugSeat).toLowerCase() + '. The lug nuts have to match', bad: false });
      out.push({ t: 'Load rating: not in the TDG feed. Confirm it before ordering', bad: false });
    } else {
      var st = parseSize(S.sticker), ps = parseSize(c.size);
      if (st && ps) { var pt = pctText(pct(ps.h, st.h)); out.push({ t: pt.charAt(0).toUpperCase() + pt.slice(1), bad: Math.abs(pct(ps.h, st.h)) > 3 }); }
      if (st && st.li && +c.loadIndex && +c.loadIndex < st.li) out.push({ t: 'Load index ' + c.loadIndex + ' is below the door sticker ' + st.li, bad: true });
      var cw = theCart().filter(function (x) { return x.itemType === 'wheel'; })[0];
      if (cw && ps && Math.round(Number(cw.diameter)) === ps.d) { var rf = rimFitText(c.size, cw.width, 'the ' + cw.width + ' in wheel in the cart'); if (rf) out.push({ t: 'Rim width: ' + rf.t, bad: rf.level === 'bad', warn: rf.level === 'edge', good: rf.level === 'ok' }); }
      else if (!cw && ps && st && ps.d === st.d && num(S.fit.facW) != null) { var rf2 = rimFitText(c.size, S.fit.facW, 'the factory ' + S.fit.facW + ' in rim'); if (rf2) out.push({ t: 'Rim width: ' + rf2.t, bad: rf2.level === 'bad', warn: rf2.level === 'edge', good: rf2.level === 'ok' }); }
      if (cw && ps && Math.round(Number(cw.diameter)) !== ps.d) out.push({ t: 'This is a ' + ps.d + ' inch tire and the wheel in the cart is ' + Math.round(Number(cw.diameter)) + ' inch', bad: true });
    }
    return out;
  }
  // For each wheel width, the offsets that keep both edges within 5 mm, and within 15 mm, of the factory wheel.
  function offsetGuide() {
    var fw = num(S.fit.facW), fo = num(S.fit.facOff); if (fw == null || fo == null) return null;
    var span = function (half, t) { var lo = Math.ceil(fo + half - t), hi = Math.floor(fo - half + t); return lo > hi ? 'none' : sgn(lo) + ' to ' + sgn(hi); };
    var out = [];
    for (var w = fw - 0.5; w <= fw + 1.5 + 0.01; w += 0.5) { var half = Math.abs(w - fw) / 2 * 25.4; out.push({ w: w, near: span(half, NEAR), ok: span(half, OKMM) }); }
    return out;
  }
  function sgn(n) { return (n >= 0 ? '+' : '') + n; }

  // ── What the customer pays for the cart, from the site's own rates ──
  // The owner's cart is priced at cost on screen, so this adds it up at the customer's price.
  function poolItem(c) {
    try { var pool = c.itemType === 'wheel' ? allWheels : allTires; return (pool || []).filter(function (t) { return t.itemNumber === c.itemNumber; })[0] || null; } catch (e) { return null; }
  }
  function retailOf(c) { if (typeof c.retailEach === 'number') return c.retailEach; var o = poolItem(c); return o ? retailPrice(o) : null; }
  function costOf(c) { var o = poolItem(c); if (o && o.price > 0) return o.price; return (owner() && !window._customerViewMode && c.price > 0) ? c.price : null; }
  function cartTotals() {
    var list = theCart(), lines = [], sub = 0, cost = 0, known = true;
    list.forEach(function (c) {
      var r = retailOf(c), k = costOf(c);
      if (r == null) { known = false; r = 0; }
      if (k == null) cost = null; else if (cost != null) cost += k * c.qty;
      sub += r * c.qty;
      lines.push({ k: c.qty + ' × ' + c.brand + ' ' + c.name, v: r * c.qty });
    });
    var inst = 0, acc = [];
    try { inst = cartInstallTotal(); acc = wheelAccLines(); } catch (e) {}
    if (inst > 0) lines.push({ k: theCart().some(function (c) { return c.itemType === 'wheel' && c.install; }) ? 'Mount, balance and install' : 'Install', v: inst });
    var accSum = 0; acc.forEach(function (l) { accSum += l.amount; lines.push({ k: l.label.replace(/×/g, '×'), v: l.amount }); });
    var pre = sub + inst + accSum, tax = pre * 0.13;
    lines.push({ k: 'HST 13%', v: tax });
    return { lines: lines, total: pre + tax, margin: cost == null ? null : sub - cost, known: known };
  }
  function cartWheel() { return theCart().filter(function (c) { return c.itemType === 'wheel'; })[0] || null; }
  function cartHasTire() { return theCart().some(function (c) { return c.itemType !== 'wheel'; }); }
  // A wheel in the cart settles the rim size, so the panel moves to it and lists the tire sizes for it.
  // Once per wheel, so tapping another rim size afterwards is not undone.
  function ringSize(c) { var wb = num(c.hubBore), bore = num(S.fit.bore); return (wb && bore) ? wb + ' to ' + bore : ''; }
  // A vehicle with no sensors in the wheels answers the cart's TPMS question by itself.
  function autoTpms() {
    if (S.fit.tpms !== 'none' || typeof setWheelTpms !== 'function') return;
    theCart().forEach(function (c) { if (c.itemType === 'wheel' && c.install && c.tpms !== true && c.tpms !== false) { try { setWheelTpms(c.itemNumber, false); } catch (e) {} } });
  }
  function autoRings() {
    if (typeof setWheelRings !== 'function') return;
    theCart().forEach(function (c) {
      if (c.itemType !== 'wheel' || c.rings !== undefined) return;
      var hn = hubNote(c);
      if (hn.known && hn.rings) { try { setWheelRings(c.itemNumber, 'plastic', ringSize(c)); } catch (e) {} }
    });
  }
  function followCartWheel() {
    var cw = cartWheel(); if (!cw) { R.autoFor = ''; return false; }
    var d = Math.round(Number(cw.diameter));
    if (!d || R.autoFor === cw.itemNumber) return false;
    if (S.fit.bolt && !boltOk(cw)) return false;      // a wheel left in the cart from another vehicle does not steer this one
    R.autoFor = cw.itemNumber;
    if (S.dia === d && R.sizes) return false;
    if (S.dia !== d) { S.dia = d; S.tireSize = ''; save(); }
    if (parseSize(S.sticker)) { loadSizes(); return true; }
    return false;
  }
  // The size to reach for first: one the vehicle already names for this rim (sticker, spare, on it now),
  // otherwise the one TDG stocks deepest within 1.5% of the sticker height, since stock depth marks the common fitment.
  function bestSize() {
    var st = parseSize(S.sticker); if (!st || !R.sizes || !R.sizes.length) return '';
    var named = [st, parseSize(S.spare), parseSize(S.onNow)].filter(function (z) { return z && z.d === S.dia; }).map(function (z) { return z.text; });
    if (specByDia()[S.dia] && named.indexOf(specByDia()[S.dia]) < 0) named.push(specByDia()[S.dia]);
    var byStock = function (x, y) { return y.stock - x.stock; };
    var cwb = cartWheel(), wOk = function (c) { if (!cwb || Math.round(Number(cwb.diameter)) !== S.dia) return true; var f = rimFit(c.text, cwb.width); return !f || f.level !== 'bad'; };
    var pool = R.sizes.filter(wOk);
    var b = pool.filter(function (c) { return named.indexOf(c.text) >= 0 && c.stock > 0; })[0]
      || pool.filter(function (c) { return Math.abs(c.p) <= 1.5 && c.stock > 0; }).sort(byStock)[0]
      || pool.filter(function (c) { return c.stock > 0; }).sort(byStock)[0];
    return b ? b.text : '';
  }
  function sizeChips() {
    var best = bestSize(), cw = cartWheel(), onCart = cw && Math.round(Number(cw.diameter)) === S.dia;
    var facOk = !onCart && num(S.fit.facW) != null && parseSize(S.sticker) && parseSize(S.sticker).d === S.dia;
    return R.sizes.map(function (c) {
      var rr = rimRange(c.text), line = rr ? 'Rim ' + rr.min + ' to ' + rr.max + ' in' : '', col = '#a8a8a8';
      var f = onCart ? rimFit(c.text, cw.width) : facOk ? rimFit(c.text, S.fit.facW) : null, what = onCart ? 'your ' + cw.width + ' in wheel' : 'the factory ' + S.fit.facW + ' in rim';
      if (f) { line += f.level === 'ok' ? ' · fits ' + what : f.level === 'edge' ? ' · at the edge for ' + what : ' · does not fit ' + what; col = f.level === 'ok' ? '#8fd9a8' : f.level === 'edge' ? '#ffd27a' : '#ffb4b4'; }
      return chip('<b>' + c.text + '</b> · ' + pctShort(c.p) + ' · ' + c.stock + ((S.season || 'all') === 'all' ? '' : ' ' + seasonName().toLowerCase()) + (c.stock === 1 ? ' tire model' : ' tire models') +
        (line ? '<br><span style="color:' + col + '">' + esc(line) + '</span>' : '') +
        (c.text === best ? '<br><span style="color:#f5c518">Best match: closest size TDG stocks deep</span>' : ''), S.tireSize === c.text, 'tsize', c.text, 'full');
    }).join('');
  }
  function cartSig() { return theCart().map(function (c) { return [c.itemNumber, c.qty, c.install ? 1 : 0, c.tpms, c.lugs ? 1 : 0, c.rings || ''].join(':'); }).join('|'); }
  function snapCart() {
    var t = cartTotals();
    return { total: t.total, items: theCart().map(function (c) {
      return { itemNumber: c.itemNumber, qty: c.qty, install: !!c.install, itemType: c.itemType || 'tire', tpms: (c.tpms === true || c.tpms === false) ? c.tpms : null, lugs: !!c.lugs, rings: (c.rings === 'plastic' || c.rings === 'aluminum') ? c.rings : '', ringSize: c.ringSize || '',
        brand: c.brand, name: c.name, size: c.itemType === 'wheel' ? wheelSpec(c) : (parseSize(c.size) || {}).text || c.size || '', finish: c.finish || '',
        notes: c.itemType === 'wheel' ? verdict(c).text : itemNotes(c).map(function (n) { return n.t; }).join('. ') };
    }) };
  }
  function optTitle(o) {
    return o.items.map(function (i) {
      return i.itemType === 'wheel' ? i.size.split('x')[0] + ' inch ' + i.brand + ' ' + i.name + (i.finish ? ' (' + i.finish + ')' : '') : i.brand + ' ' + i.name + ' ' + i.size;
    }).join(' with ');
  }
  function optExtras(o) { var w = o.items.filter(function (i) { return i.itemType === 'wheel'; })[0]; return w ? (w.tpms === true ? ', TPMS' : '') + (w.lugs ? ', lug nuts' : '') + (w.rings ? ', hub rings' : '') : ''; }

  // ── Quote links through the existing /quote endpoint ────────────
  async function makeLinks() {
    if (!window._ownerToken) { R.err = 'Owner session has expired. Sign in again, then try once more.'; return render(); }
    R.busy = 'Creating quote links…'; R.err = ''; render();
    for (var i = 0; i < S.options.length; i++) {
      var o = S.options[i]; if (o.url) continue;
      try {
        var res = await fetch('/quote', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          ownerToken: window._ownerToken || '', appliedPromo: null, finalTotal: null,
          cart: o.items.map(function (x) { return { itemNumber: x.itemNumber, qty: x.qty, install: x.install, itemType: x.itemType, tpms: x.tpms, lugs: x.lugs, rings: x.rings || '', ringSize: x.ringSize || '' }; }),
          customerName: S.cust.name || '', customerPhone: S.cust.phone || '', note: 'Option ' + LETTERS[i] + (vehName() ? ' for ' + vehName() : '') }) });
        var data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Quote creation failed');
        o.url = data.url;
      } catch (e) { R.err = 'Option ' + LETTERS[i] + ': ' + (e.message || e); break; }
    }
    R.busy = ''; save(); stash(); render();
  }
  function customerText() {
    var first = (S.cust.name || '').trim().split(/\s+/)[0];
    var out = [(first ? 'Hi ' + first + ', here' : 'Here') + ' are your options' + (vehName() ? ' for the ' + vehName() : '') + ', installed with tax in:'];
    S.options.forEach(function (o, i) { out.push(LETTERS[i] + ') ' + optTitle(o) + optExtras(o) + ': ' + money(o.total) + (o.url ? '\n' + o.url : '')); });
    out.push('Tap the one you want to pay online, or call 519-397-4686.');
    return out.join('\n');
  }

  // ── Rendering ───────────────────────────────────────────────────
  var P = '#pcb ';
  var CSS = '#pcb{position:fixed;top:0;right:0;bottom:0;width:' + W + 'px;max-width:100%;z-index:99990;background:#111;color:#f0ece0;border-left:1px solid #3a3a3a;font-family:Barlow,system-ui,sans-serif;font-size:15px;line-height:1.4;overflow-y:auto;-webkit-overflow-scrolling:touch;box-shadow:-6px 0 24px rgba(0,0,0,.45)}' +
    P + '*{box-sizing:border-box}' + P + '.bar{position:sticky;top:0;z-index:2;background:#111;border-bottom:1px solid #2c2c2c;padding:10px 14px;display:flex;justify-content:space-between;align-items:center;gap:10px}' +
    P + '.body{padding:14px;display:flex;flex-direction:column;gap:12px}' +
    P + 'h2{margin:10px 0 0;font-size:12px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:#f5c518}' + P + '.card{background:#171717;border:1px solid #2c2c2c;border-radius:3px;padding:12px}' +
    P + 'input[type=text],' + P + 'input[type=tel]{width:100%;min-height:44px;background:#1d1d1d;color:#f0ece0;border:1px solid #3a3a3a;border-radius:3px;padding:8px 10px;font:inherit;font-size:16px}' +
    P + 'input::placeholder{color:#6a6a6a;font-style:italic;font-size:14px}' + P + 'label{display:flex;flex-direction:column;gap:4px;font-size:13px;color:#a8a8a8;flex:1 1 84px;min-width:0}' + P + '.row{display:flex;flex-wrap:wrap;gap:8px}' +
    P + 'button{font:inherit;cursor:pointer;border-radius:3px}' + P + '.btn{min-height:44px;padding:0 14px;background:#1d1d1d;color:#f0ece0;border:1px solid #3a3a3a;font-weight:600;font-size:15px}' + P + '.pri{background:#f5c518;color:#080808;border:none;font-weight:700;min-height:50px;font-size:16px;padding:0 14px}' + P + '.go{background:#19a957;color:#06170d;border:none;font-weight:700;min-height:50px;font-size:16px;padding:0 14px}' + P + 'button:disabled{opacity:.45;cursor:default}' +
    P + '.chip{min-height:44px;padding:6px 12px;background:#171717;color:#f0ece0;border:2px solid #2c2c2c;font-size:14px;text-align:left}' + P + '.chip.on{border-color:#f5c518;background:#221d08}' + P + '.chip.full{width:100%}' +
    P + '.m{font-size:13px;color:#a8a8a8}' + P + '.n{font-size:15px;font-weight:700}' + P + '.bad{color:#ffb4b4}' + P + '.wrn{color:#ffd27a}' + P + '.gd{color:#8fd9a8}' + P + '.vd{font-weight:700;font-size:14px;padding:6px 8px;margin:6px 0;border-left:3px solid #19a957;background:#12241a;color:#8fd9a8}' + P + '.vd.warn{border-left-color:#f5c518;background:#2a2010;color:#ffd27a}' + P + '.vd.bad{border-left-color:#ef4444;background:#2a1212;color:#ffb4b4}' +
    P + '.warn{background:#2a2010;border:1px solid #6b4e12;color:#ffd27a;padding:10px 12px;border-radius:3px;font-size:14px}' + P + '.err{background:#2a1212;border:1px solid #7a2a2a;color:#ffb4b4;padding:10px 12px;border-radius:3px;font-size:14px}' +
    P + '.ln{display:flex;justify-content:space-between;gap:10px;padding:6px 0;border-bottom:1px solid #2c2c2c;font-size:14px}' + P + '.tot{display:flex;justify-content:space-between;align-items:baseline;gap:10px;padding:8px 0 2px;font-weight:700}' + P + '.tot b{font-size:24px;color:#f5c518}' +
    P + 'table{width:100%;border-collapse:collapse;font-size:14px}' + P + 'td,' + P + 'th{text-align:left;padding:5px 6px 5px 0;border-bottom:1px solid #2c2c2c;font-weight:400}' + P + 'th{color:#a8a8a8;font-size:12.5px}' +
    P + 'textarea{width:100%;min-height:150px;background:#1d1d1d;color:#f0ece0;border:1px solid #3a3a3a;border-radius:3px;padding:10px;font:inherit;font-size:14px}' +
    '.pcb-fit{font-size:12.5px;line-height:1.4;color:var(--white,#f0ece0);background:var(--raised,#1d1d1d);border-left:3px solid var(--yellow,#f5c518);padding:6px 8px;margin:6px 0}.pcb-fit.good{border-left-color:#19a957}.pcb-fit.warn{border-left-color:#f5c518}.pcb-fit.bad{border-left-color:#ef4444;color:#ef4444}' +
    '#pcbStrip{margin:0 0 16px;padding:12px 16px;background:var(--card,#171717);border:1px solid var(--yellow,#f5c518);border-radius:2px;display:flex;flex-direction:column;gap:10px}#pcbStrip .pcb-t{font-size:14px;font-weight:600;color:var(--white,#f0ece0)}#pcbStrip .pcb-r{display:flex;flex-wrap:wrap;gap:8px}' +
    '#pcbOpen{position:fixed;left:24px;bottom:92px;z-index:9990;min-height:44px;padding:0 14px;background:#f5c518;color:#080808;border:none;border-radius:3px;font:700 14px Barlow,system-ui,sans-serif;cursor:pointer;box-shadow:0 2px 10px rgba(0,0,0,.5)}' +
    // Beside the site on a wide screen: the page and everything pinned to the screen give up the panel's width.
    '@media (min-width:' + DOCK_MIN + 'px){html.pcb-dock body{margin-right:' + W + 'px}html.pcb-dock nav,html.pcb-dock .trust-bar,html.pcb-dock .promo-bar,html.pcb-dock .rebate-ticker,html.pcb-dock .cookie-banner,html.pcb-dock .mobile-menu,html.pcb-dock .overlay,html.pcb-dock .sg-overlay,html.pcb-dock .td-overlay,html.pcb-dock .member-modal-overlay,html.pcb-dock .vin-scan-overlay{right:' + W + 'px!important}html.pcb-dock .toast{right:' + (W + 24) + 'px!important}html.pcb-dock nav{padding:0 14px}html.pcb-dock nav .phone-link{display:none}html.pcb-dock #pcbOpen{display:none}}' +
    '@media (max-width:' + (DOCK_MIN - 1) + 'px){#pcb{width:100%;border-left:none}#pcb .bar b{white-space:nowrap}#pcb .bar .btn{padding:0 10px;font-size:14px}html.pcb-dock{overflow:hidden}html.pcb-dock #pcbOpen{display:none}}';

  function chip(label, on, act, val, cls) { return '<button class="chip' + (on ? ' on' : '') + (cls ? ' ' + cls : '') + '" data-act="' + act + '" data-val="' + esc(val) + '">' + label + '</button>'; }
  function field(label, key, val, ph, list) { return '<label>' + esc(label) + '<input type="text" data-key="' + key + '" value="' + esc(val) + '" placeholder="' + esc(ph || '') + '" autocomplete="off" autocapitalize="' + (list ? 'words' : 'characters') + '"' + (list ? ' list="' + list + '"' : '') + (key === 'veh.year' ? ' inputmode="numeric"' : '') + '></label>'; }

  function vRecent() {
    var list = recentList(); if (!list.length) return R.scans === null ? '<div class="m">Loading the vehicles scanned in /tech…</div>' : '';
    return '<div class="m">Recent vehicles. Scans from /tech show up here on any device.</div><div class="row">' + list.map(function (r) { return chip('<b>' + esc(r.label) + '</b><br><span class="m">' + esc(r.sub) + '</span>', false, 'recent', r.id); }).join('') + '</div>';
  }
  function vSizes() {
    var st = parseSize(S.sticker), on = parseSize(S.onNow), spz = parseSize(S.spare), h = '';
    h += '<h2>3 · Rim size</h2><div class="row">' + diaList().map(function (d) {
      var nt = diaNote(d), sub = d === st.d ? st.text + ' sticker' : (spz && d === spz.d) ? spz.text + ' spare' : (on && d === on.d) ? on.text + ' on now' : specByDia()[d] ? specByDia()[d] + ' factory' : (d > st.d ? 'larger' : 'smaller');
      return '<button class="chip' + (S.dia === d ? ' on' : '') + '" data-act="dia" data-val="' + d + '" style="' + (nt.warn ? 'border-color:#6b4e12' : '') + '"><b style="font-size:19px">' + d + '"</b><br><span class="m">' + esc(sub) + '</span></button>';
    }).join('') + '</div>';
    if (!S.dia) return h + '<div class="m">Tap a rim size to see the tire sizes that fit it and to search wheels.</div>';
    var dn = diaNote(S.dia);
    h += '<div class="' + (dn.warn ? 'warn' : 'm') + '">' + esc(dn.t) + '</div>';
    if (!R.sizes) h += '<div class="m">' + esc(R.busy || 'Checking TDG…') + '</div>';
    else if (!R.sizes.length) h += '<div class="warn">TDG has no tires within 3% of the sticker height in this rim size.</div>';
    else {
      var cw = cartWheel(), forCart = cw && Math.round(Number(cw.diameter)) === S.dia;
      h += '<div class="m">' + (forCart ? 'Tire sizes for the ' + esc(wheelSpec(cw).split(' ')[0]) + ' wheel in your cart.' : 'Tire sizes for a ' + S.dia + ' inch rim.') + ' Height is compared with the door sticker size, ' + esc(st.text) + '. The count is how many tire models TDG has a full set of. Tap a size to show those tires on the site.</div>';
      h += sizeChips();
    }
    h += '<button class="pri" data-act="wheels"' + (S.fit.bolt ? '' : ' disabled') + '>Show ' + S.dia + ' inch wheels on the site</button>';
    if (!S.fit.bolt) h += '<div class="warn">Enter the bolt pattern above to search wheels.</div>';
    else h += '<div class="m">The wheels open in the main catalogue with their pictures. Each card gets a fit note for this vehicle, and the finish filter sits above them.</div>';
    var g = offsetGuide();
    if (g) {
      h += '<div class="card"><div class="n">Acceptable offset</div><div class="m">Factory wheel is ' + esc(S.fit.facW) + ' in wide at ' + sgn(num(S.fit.facOff)) + '. Like factory keeps both edges within ' + NEAR + ' mm of where they sit now. Acceptable keeps them within ' + OKMM + ' mm. A lower offset pushes the wheel outward.</div><table><tr><th>Wheel width</th><th>Like factory</th><th>Acceptable</th></tr>' +
        g.map(function (r) { return '<tr><td>' + r.w + ' in</td><td>' + r.near + '</td><td>' + r.ok + '</td></tr>'; }).join('') + '</table></div>';
    } else h += '<div class="m">Fill in the factory rim width and offset above to get the acceptable offset range and a fit verdict on every wheel.</div>';
    return h;
  }
  function vCart() {
    var list = theCart(), h = '<h2>4 · In the cart now</h2>';
    if (!list.length) return h + '<div class="m">The cart is empty. Add a wheel, a tire or both on the site and it shows up here with the fit checks.</div>';
    var t = cartTotals();
    h += '<div class="card">';
    list.forEach(function (c) {
      var isW = c.itemType === 'wheel', notes = itemNotes(c);
      h += '<div style="padding:0 0 10px"><div class="n">' + esc(c.qty + ' × ' + c.brand + ' ' + c.name) + '</div><div class="m">' + esc(isW ? [wheelSpec(c), c.finish, c.partNumber].filter(Boolean).join(' · ') : [c.size, (c.loadIndex || '') + (c.speed || '')].filter(Boolean).join(' · ')) + '</div>' +
        (isW ? '<div class="vd ' + verdict(c).level + '">' + esc(verdict(c).head) + '</div>' : '') + notes.map(function (n) { return '<div class="m' + (n.bad ? ' bad' : n.warn ? ' wrn' : n.good ? ' gd' : '') + '">' + esc(n.t) + '</div>'; }).join('') +
        (isW && c.install && S.fit.tpms === 'none' ? '<div class="m' + (c.tpms === true ? ' bad' : '') + '" style="margin-top:6px">' + (c.tpms === true ? 'TPMS sensors are on this cart, but this vehicle is marked as having none in the wheels.' : 'No TPMS sensors needed: this vehicle has none in the wheels.') + '</div>' : '') +
        (isW && c.install ? '<div class="row" style="margin-top:6px">' + chip('TPMS sensors: ' + (c.tpms === true ? 'yes' : 'no'), c.tpms === true, 'tpms', c.itemNumber) + chip(lugCountOf(c) * c.qty + ' lug nuts: ' + (c.lugs ? 'yes' : 'no'), !!c.lugs, 'lugs', c.itemNumber) + '</div>' : '') +
        (isW && typeof setWheelRings === 'function' && (hubNote(c).rings || c.rings) ? '<div class="m" style="margin-top:8px">Hub rings' + (ringSize(c) ? ', ' + esc(ringSize(c)) : '') + '</div><div class="row">' + chip('None', !c.rings, 'rings', c.itemNumber + '|') + chip('Plastic', c.rings === 'plastic', 'rings', c.itemNumber + '|plastic') + chip('Aluminum', c.rings === 'aluminum', 'rings', c.itemNumber + '|aluminum') + '</div>' : '') + '</div>';
    });
    t.lines.forEach(function (l) { h += '<div class="ln"><span class="m">' + esc(l.k) + '</span><span>' + money(l.v) + '</span></div>'; });
    h += '<div class="tot"><span>Customer pays, tax in</span><b>' + money(t.total) + '</b></div>';
    if (t.margin != null) h += '<div class="m">Your margin on the wheels and tires: ' + money(t.margin) + '</div>';
    if (!t.known) h += '<div class="warn">One item has no customer price loaded yet. Search it on the site again before saving.</div>';
    h += '</div>';
    var cw = cartWheel();
    if (cw && !cartHasTire()) {
      var wd = Math.round(Number(cw.diameter)), stz = parseSize(S.sticker);
      h += '<div class="card"><div class="n">Tires for this wheel</div>';
      if (!stz) h += '<div class="m">Enter the door sticker tire size in step 2 and the sizes for this ' + wd + ' inch wheel show up here.</div>';
      else if (S.dia !== wd) h += '<div class="m">The panel is set to a ' + S.dia + ' inch rim and this wheel is ' + wd + ' inch.</div><button class="btn" data-act="dia" data-val="' + wd + '" style="margin-top:8px">Show ' + wd + ' inch tire sizes</button>';
      else if (!R.sizes) h += '<div class="m">' + esc(R.busy || 'Checking TDG…') + '</div>';
      else if (!R.sizes.length) h += '<div class="warn">TDG has no tires within 3% of the sticker height for a ' + wd + ' inch rim.</div>';
      else h += '<div class="m" style="margin-bottom:8px">Height is compared with the door sticker size, ' + esc(stz.text) + '. Tap a size to show those tires on the site.</div><div style="display:flex;flex-direction:column;gap:8px">' + sizeChips() + '</div>';
      h += '</div>';
    }
    var full = S.options.length >= LETTERS.length;
    h += '<button class="pri" data-act="saveopt"' + (full || !t.known ? ' disabled' : '') + '>' + (full ? 'Six options is the limit' : 'Save this cart as Option ' + LETTERS[S.options.length]) + '</button>';
    h += '<button class="btn" data-act="emptycart">Empty the cart</button>';
    return h;
  }
  function lugCountOf(c) { try { return wheelLugCount(c); } catch (e) { return lugCount(); } }
  function vTray() {
    var h = '<h2>5 · Options for this customer</h2>';
    if (!S.options.length) return h + '<div class="m">Nothing saved yet. Saving keeps the cart as it is, so you can swap one thing and save the next option.</div>';
    S.options.forEach(function (o, i) {
      h += '<div class="card"><div class="tot" style="padding-top:0"><span style="color:#f5c518;font-size:12px;letter-spacing:2px">OPTION ' + LETTERS[i] + '</span><b style="font-size:21px">' + money(o.total) + '</b></div><div class="n">' + esc(optTitle(o)) + '</div><div class="m">' + esc(o.items.map(function (x) { return x.notes; }).filter(Boolean).join('. ') + optExtras(o)) + '</div>' + (o.url ? '<div class="m" style="word-break:break-all">' + esc(o.url) + '</div>' : '') + '<button class="btn" data-act="rmopt" data-val="' + i + '" style="margin-top:8px">Remove</button></div>';
    });
    h += '<div class="row"><label>Customer name<input type="text" data-key="cust.name" value="' + esc(S.cust.name) + '"></label><label>Cell<input type="tel" data-key="cust.phone" value="' + esc(S.cust.phone) + '"></label></div>';
    h += '<button class="go" data-act="links">' + (S.options.every(function (o) { return o.url; }) ? 'Links are ready' : 'Create quote links') + '</button>';
    h += '<textarea id="pcbText" readonly>' + esc(customerText()) + '</textarea><button class="btn" data-act="copy">Copy the text</button>';
    return h;
  }
  function render() {
    var el = document.getElementById('pcb'); if (!el) return;
    var keep = document.activeElement && document.activeElement.getAttribute && document.activeElement.getAttribute('data-key'), pos = keep ? document.activeElement.selectionStart : null, top = el.scrollTop;
    lists();
    var st = parseSize(S.sticker), on = parseSize(S.onNow);
    var src = S.fit.src === 'saved' ? 'Saved by you for this vehicle.' : S.fit.src === 'table' ? 'From the site table. Not checked for this year, so verify it once and it is remembered.' : 'Not in the site table. Enter it once and it is remembered.';
    var h = '<div class="bar"><b style="font-size:17px">Package builder</b><span class="row"><button class="btn" data-act="clear">New customer</button><button class="btn" data-act="close">' + (wide() ? 'Close' : 'Back to the site') + '</button></span></div><div class="body">';
    if (R.err) h += '<div class="err">' + esc(R.err) + '</div>';
    if (R.showing) h += '<div class="m">The site is showing: ' + esc(R.showing) + '.</div>';
    h += '<h2>1 · Vehicle</h2>' + vRecent();
    h += '<div class="row">' + field('VIN', 'vin', S.vin || '', '17 characters') + '<button class="btn" data-act="decode" style="align-self:flex-end">Decode</button></div>';
    h += '<div class="row">' + field('Year', 'veh.year', S.veh.year) + field('Make', 'veh.make', S.veh.make, '', 'pcbMakes') + field('Model', 'veh.model', S.veh.model, '', 'pcbModels') + field('Trim', 'veh.trim', S.veh.trim, '', 'pcbTrims') + '</div>';
    if (!S.vin && !S.veh.model) h += '<div class="m">No VIN? Type the year, make and model. Make and model suggest from the site list as you type.</div>';
    h += '<div class="row">' + field('Bolt pattern', 'fit.bolt', S.fit.bolt, 'not set') + field('Hub bore, mm', 'fit.bore', S.fit.bore, 'not set') + field('Factory rim width, in', 'fit.facW', S.fit.facW, 'not set') + field('Factory offset, mm', 'fit.facOff', S.fit.facOff, 'not set') + '</div>';
    if (S.fit.bolt && !S.fit.ok) h += '<div class="warn">' + esc(S.fit.src === 'lookup' ? 'Bolt pattern and hub bore came from the factory lookup.' : S.fit.src === 'table' ? 'Bolt pattern and hub bore came from the site table, which is by model, not by year.' : 'Bolt pattern and hub bore are not confirmed for this vehicle.') + ' Check them once, then confirm. Lugs per wheel: ' + lugCount() + '.<br><button class="btn" data-act="fitok" style="margin-top:8px">These are right for this vehicle</button></div>';
    else h += '<div class="m">' + esc(S.fit.bolt ? 'Bolt pattern and hub bore confirmed by you for this vehicle.' : src) + ' Lugs per wheel: ' + lugCount() + '.</div>';
    h += vSpecs();
    if (S.veh.model) h += '<div class="m">TPMS on this vehicle</div><div class="row">' + chip('Sensors in the wheels', S.fit.tpms !== 'none', 'tpmsveh', '') + chip('No sensors (reads wheel speed)', S.fit.tpms === 'none', 'tpmsveh', 'none') + '</div>';
    if (num(S.fit.facW) != null && st) { var fr = rimFitText(S.sticker, S.fit.facW, 'it'); h += '<div class="m">Factory wheel: ' + st.d + 'x' + esc(S.fit.facW) + (num(S.fit.facOff) != null ? ' ' + sgn(num(S.fit.facOff)) : '') + (S.fit.bolt ? ', ' + esc(S.fit.bolt) : '') + (S.fit.bore ? ', ' + esc(S.fit.bore) + ' mm bore' : '') + (fr ? '. ' + esc(fr.t) : '') + '.</div>'; }
    h += '<h2>2 · Tire sizes</h2><div class="row">' + field('Door sticker', 'sticker', S.sticker || '', 'type the size') + field('On it now', 'onNow', S.onNow || '', 'if different') + field('Spare', 'spare', S.spare || '', 'if listed') + '</div>';
    h += '<div class="m" style="margin-top:4px">Tires to look for</div><div class="row">' + SEASONS.map(function (x) { return chip(x[1], (S.season || 'all') === x[0], 'season', x[0]); }).join('') + '</div>';
    var ms = modelSizes();
    if (ms.length && (!st || S.sizeFrom)) h += '<div class="m">Factory sizes the site lists for a ' + esc([S.veh.make, S.veh.model].join(' ')) + ', by model only, not by year or trim. Ask which one is on the door:</div><div class="row">' + ms.map(function (z) { var pz = parseSize(z); return chip('<b>' + esc(z) + '</b>', !!(st && pz && st.text === pz.text), 'usesize', z); }).join('') + '</div>';
    if (S.sizeFrom === 'spec' && st) h += '<div class="warn">' + esc(st.text) + ' is the looked-up factory size for that version. Confirm it against the door sticker.</div>';
    if (S.sizeFrom === 'model' && st) h += '<div class="warn">' + esc(st.text) + ' is from the site list for this model. Confirm it against the door sticker or the tire sidewall.</div>';
    if (S.sizeFrom === 'tech' && st) h += '<div class="warn">' + esc(st.text) + ' came from the /tech scan, which looks up the factory size. Check it against the door sticker.</div>';
    if (st && on && Math.abs(pct(on.h, st.h)) >= 0.5) h += '<div class="warn">What is on it now is ' + pctText(pct(on.h, st.h)) + '.</div>';
    h += st ? vSizes() : '<div class="m">Enter the door sticker tire size to see rim sizes and the tire sizes that fit.</div>';
    if (R.busy && R.sizes) h += '<div class="m">' + esc(R.busy) + '</div>';
    h += vCart() + vTray() + '</div>';
    el.innerHTML = h; el.scrollTop = top;
    if (keep) { var f = el.querySelector('[data-key="' + keep + '"]'); if (f) { f.focus(); try { f.setSelectionRange(pos, pos); } catch (e) {} } }
    R.cartSig = cartSig();
  }

  // ── Events ──────────────────────────────────────────────────────
  function setKey(key, val) { var p = key.split('.'); if (p.length === 2) S[p[0]][p[1]] = val; else S[key] = val; }
  var timer = null;
  function onInput(e) {
    var key = e.target.getAttribute && e.target.getAttribute('data-key'); if (!key) return;
    setKey(key, e.target.value);
    if (key === 'sticker') S.sizeFrom = '';
    if (key === 'fit.bolt' || key === 'fit.bore') S.fit.ok = !!String(S.fit.bolt).trim();   // typed by you, so it is your number
    if (key.indexOf('fit.') === 0) rememberFit();
    save();
    clearTimeout(timer);
    if (key === 'veh.make' || key === 'veh.model' || key === 'veh.year') timer = setTimeout(function () { tidyVeh(); lookupFit(); save(); render(); loadSpecs(); }, 1000);
    else if (key === 'sticker' || key === 'onNow' || key === 'spare') timer = setTimeout(function () { render(); if (!parseSize(S.sticker)) return; if (!S.dia) { R.autoFor = ''; if (followCartWheel()) return; } if (S.dia) loadSizes(); }, 600);
    else if (key.indexOf('fit.') === 0) timer = setTimeout(function () { render(); refreshSite(); }, 600);
    else if (key !== 'vin') timer = setTimeout(render, 400);
  }
  async function onClick(e) {
    var b = e.target.closest && e.target.closest('[data-act]'); if (!b) return;
    var act = b.getAttribute('data-act'), val = b.getAttribute('data-val');
    R.err = '';
    if (act === 'close') return hide();
    if (act === 'decode') return decodeVin();
    if (act === 'recent') return switchTo(val);
    if (act === 'fitok') { S.fit.ok = true; rememberFit(); save(); render(); refreshSite(); return; }
    if (act === 'speclook') return lookupSpecs(false);
    if (act === 'specagain') return lookupSpecs(true);
    if (act === 'spectrim') return useTrim(+val);
    if (act === 'specfit') return useSpecFit();
    if (act === 'season') { S.season = val || 'all'; R.sizes = null; save(); render(); if (S.dia && parseSize(S.sticker)) loadSizes(); return; }
    if (act === 'tpmsveh') { S.fit.tpms = val === 'none' ? 'none' : ''; rememberFit(); save(); autoTpms(); render(); return; }
    if (act === 'usesize') { S.sticker = val; S.sizeFrom = 'model'; R.sizes = null; R.autoFor = ''; save(); render(); if (!followCartWheel() && S.dia) loadSizes(); return; }
    if (act === 'dia') { S.dia = +val; S.tireSize = ''; save(); return loadSizes(); }
    if (act === 'wheels') return showWheels();
    if (act === 'tsize') return showTires(val);
    if (act === 'tpms') { try { var cw = theCart().filter(function (c) { return c.itemNumber === val && c.itemType === 'wheel'; })[0]; if (cw) setWheelTpms(val, cw.tpms !== true); } catch (e1) {} }
    if (act === 'rings') { try { var rp = val.split('|'), rc = theCart().filter(function (c) { return c.itemNumber === rp[0] && c.itemType === 'wheel'; })[0]; if (rc) setWheelRings(rp[0], rp[1], ringSize(rc) || undefined); } catch (e5) {} }
    if (act === 'lugs') { try { togWheelLugs(val); } catch (e2) {} }
    if (act === 'saveopt') { if (theCart().length && S.options.length < LETTERS.length) { S.options.push(snapCart()); stashSoon(); } }
    if (act === 'emptycart') { try { theCart().map(function (c) { return c.itemNumber; }).forEach(function (n) { removeFromCart(n); }); } catch (e3) {} }
    if (act === 'rmopt') S.options.splice(+val, 1);
    if (act === 'links') { save(); return makeLinks(); }
    if (act === 'copy') { var ta = document.getElementById('pcbText'); if (ta) { ta.select(); try { (navigator.clipboard && navigator.clipboard.writeText) ? await navigator.clipboard.writeText(ta.value) : document.execCommand('copy'); b.textContent = 'Copied'; } catch (err) { try { document.execCommand('copy'); b.textContent = 'Copied'; } catch (e4) {} } } return; }
    if (act === 'clear') { stash(); S = fresh(); R.sizes = null; R.showing = ''; R.autoFor = ''; R.specs = null; R.specKey = ''; R.wheelSearch = R.tireSearch = false; refreshSite(); }     // the vehicle and its options stay under Recent vehicles
    save(); render();
  }
  function stashSoon() { save(); stash(); }

  // ── Open, close, and watching the cart ──────────────────────────
  var watch = null;
  function css() { if (!document.getElementById('pcbCss')) { var st = document.createElement('style'); st.id = 'pcbCss'; st.textContent = CSS; document.head.appendChild(st); } }
  function open() {
    if (!owner()) return;
    css();
    if (!document.getElementById('pcb')) {
      var el = document.createElement('div'); el.id = 'pcb';
      el.addEventListener('click', onClick); el.addEventListener('input', onInput);
      document.body.appendChild(el);
    }
    document.documentElement.classList.add('pcb-dock');
    try { localStorage.setItem('pc_builder_open', '1'); } catch (e) {}
    hookSite(); render();
    if (R.scans === null) loadScans();
    syncFit(); loadSpecs();
    if (!followCartWheel() && S.dia && parseSize(S.sticker) && !R.sizes) loadSizes();
    clearInterval(watch);
    watch = setInterval(function () { if (!document.getElementById('pcb')) return clearInterval(watch); autoRings(); autoTpms(); if (cartSig() !== R.cartSig) { if (!followCartWheel()) render(); } }, 800);
  }
  function hide() {
    stash();
    var el = document.getElementById('pcb'); if (el) el.remove();
    clearInterval(watch);
    document.documentElement.classList.remove('pcb-dock');
    try { localStorage.removeItem('pc_builder_open'); } catch (e) {}
  }
  function ensureButton() {
    var b = document.getElementById('pcbOpen');
    if (!owner()) { if (b) b.remove(); if (document.getElementById('pcb')) hide(); return; }
    if (b) return;
    css();
    b = document.createElement('button'); b.id = 'pcbOpen'; b.type = 'button'; b.textContent = 'Package builder';
    b.addEventListener('click', open); document.body.appendChild(b);
    // On the computer the panel comes back by itself after a page reload, so it stays beside the site.
    var was = false; try { was = localStorage.getItem('pc_builder_open') === '1'; } catch (e) {}
    if (was && wide()) open();
  }
  window.addEventListener('resize', function () { if (document.getElementById('pcb')) render(); });
  window.pcBuilderOpen = open;
  window.__pcBuilderTest = { diaList: function (st, on, sp) { S.sticker = st; S.onNow = on || ''; S.spare = sp || ''; return diaList(); }, parseSize: parseSize, candidates: candidates, pct: pct, offsetGuide: function (w, o) { S.fit.facW = w; S.fit.facOff = o; return offsetGuide(); }, place: function (fit, w) { Object.assign(S.fit, fit); return place(w); } };
  // Owner sign-in is restored after page load, so keep checking for a while, then lightly.
  var tries = 0, iv = setInterval(function () { ensureButton(); if (++tries > 40) { clearInterval(iv); setInterval(ensureButton, 5000); } }, 500);
})();
