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
  var R = { sizes: null, busy: '', err: '', scans: null, showing: '', cartSig: '', autoFor: '', mine: false, wheelSearch: false, tireSearch: false };   // not persisted

  function fresh() { return { vin: '', veh: { year: '', make: '', model: '', trim: '' }, fit: { bolt: '', bore: '', facW: '', facOff: '', src: '' }, sticker: '', onNow: '', spare: '', sizeFrom: '', dia: null, tireSize: '', finish: '', stockOnly: true, options: [], cust: { name: '', phone: '' } }; }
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
    var lo = Math.max(15, Math.min(st.d, sp ? sp.d : st.d) - 1), hi = Math.min(24, Math.max(st.d + 2, on ? on.d : 0));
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
    var floor = Math.min(st.d, sp ? sp.d : st.d);
    if (d < floor) return { t: 'Below the smallest known factory rim. Brake clearance is not confirmed.', warn: true };
    return { t: d > st.d ? 'Larger rim than the door sticker.' : 'Smaller rim than the door sticker.', warn: false };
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
      S.vin = vin; S.veh = { year: d.ModelYear || '', make: cap(d.Make), model: d.Model || '', trim: d.Trim || '' };
      lookupFit();
      S.dia = null; S.tireSize = ''; R.sizes = null;
    } catch (e) { R.err = e.message || 'VIN lookup failed.'; }
    R.busy = ''; save(); stash(); render();
  }

  // ── Recent vehicles ─────────────────────────────────────────────
  // Two sources. This browser keeps the last few vehicles worked on here, with their saved options.
  // The server list is every vehicle scanned in /tech, so a scan on the phone shows up on the computer.
  function drafts() { try { return JSON.parse(localStorage.getItem(REC) || '[]'); } catch (e) { return []; } }
  function stash() {
    var vin = String(S.vin || '').trim().toUpperCase();
    if (vin.length !== 17 || !S.veh.model) return;
    var list = drafts().filter(function (d) { return d.id !== vin; });
    list.unshift({ id: vin, name: vehName(), at: Date.now(), s: S });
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
    drafts().forEach(function (d) { if (d.id === String(S.vin || '').toUpperCase()) return; seen[d.id] = 1; var n = (d.s && d.s.options ? d.s.options.length : 0); out.push({ id: d.id, label: d.name, sub: n ? n + ' option' + (n === 1 ? '' : 's') + ' saved' : 'opened here' }); });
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
    R.sizes = null; R.err = ''; R.showing = ''; R.wheelSearch = R.tireSearch = false; save(); render(); refreshSite();
    if (!S.veh.model && S.vin) decodeVin();
    else if (S.dia && parseSize(S.sticker)) loadSizes();
  }

  // ── TDG: which tire sizes exist for this rim (same calls the catalogue makes) ──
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
        if (!ps) return;
        count[ps.text] = count[ps.text] || { all: 0, stock: 0 };
        count[ps.text].all++; if (t.qtyAvailable >= 4) count[ps.text].stock++;
      });
      R.sizes = cands.map(function (c) { var k = count[c.text] || { all: 0, stock: 0 }; return Object.assign({}, c, k); }).filter(function (c) { return c.all > 0; });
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
    S.tireSize = size; R.showing = size + ' tires'; R.tireSearch = true; R.mine = true; save(); render(); afterShow();
    try { await runRawSizeSearch(p, 'builder'); } catch (e) { R.err = 'The site could not load tires: ' + (e.message || e); render(); }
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
  function baseWheels() { return allWheels.filter(function (w) { return boltOk(w) && (!S.dia || Math.round(Number(w.diameter)) === S.dia) && (!S.stockOnly || w.qtyAvailable >= 4); }); }
  function narrow() {
    var base = baseWheels(), ids = {};
    if (S.finish && !base.some(function (w) { return (w.finish || 'Other') === S.finish; })) S.finish = '';
    base.forEach(function (w) { if (!S.finish || (w.finish || 'Other') === S.finish) ids[w.itemNumber] = 1; });
    filteredWheels = filteredWheels.filter(function (w) { return ids[w.itemNumber]; });
    var so = document.getElementById('wSortOrder');
    if (!so || !so.value || so.value === 'default') filteredWheels.sort(function (a, b) { return retailPrice(a) - retailPrice(b); });
    var n = document.getElementById('wheelCount'); if (n) n.textContent = filteredWheels.length;
  }
  function cardItem(card) { var b = card.querySelector('.add-btn'), m = b && String(b.getAttribute('onclick') || '').match(/addToCart\('([^']+)'/); return m ? m[1] : null; }
  function addNote(card, text, bad, anchorSel) {
    if (card.querySelector('.pcb-fit')) return;
    var d = document.createElement('div'); d.className = 'pcb-fit' + (bad ? ' bad' : ''); d.textContent = text;
    var a = card.querySelector(anchorSel);
    if (a && a.parentNode) a.parentNode.insertBefore(d, a.nextSibling); else card.appendChild(d);
  }
  function noteWheels() {
    var grid = document.getElementById('tireGrid'); if (!grid) return;
    var by = {}; allWheels.forEach(function (w) { by[w.itemNumber] = w; });
    Array.prototype.forEach.call(grid.querySelectorAll('.wheel-card'), function (card) {
      var w = by[cardItem(card)]; if (!w) return;
      var hub = hubNote(w), sits = sitsNote(w);
      addNote(card, [hub.t, sits, w.qtyAvailable + ' in stock'].filter(Boolean).join(' · '), hub.bad, '.wc-bolt');
    });
  }
  function noteTires() {
    var st = parseSize(S.sticker), grid = document.getElementById('tireGrid');
    if (!R.tireSearch || !st || !grid || !owner()) return;
    var by = {}; allTires.forEach(function (t) { by[t.itemNumber] = t; });
    Array.prototype.forEach.call(grid.querySelectorAll('.tire-card'), function (card) {
      var t = by[cardItem(card)], ps = t && parseSize(t.size); if (!ps) return;
      var low = st.li && +t.loadIndex && +t.loadIndex < st.li, p = pctText(pct(ps.h, st.h));
      addNote(card, [p.charAt(0).toUpperCase() + p.slice(1), low ? 'load index ' + t.loadIndex + ' is below the sticker ' + st.li : '', t.qtyAvailable + ' in stock'].filter(Boolean).join(' · '), low, '.tc-name');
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
    el.innerHTML = '<div class="pcb-t">Fit check for ' + esc(vehName() || 'this vehicle') + ': ' + esc(S.fit.bolt) + (S.fit.bore ? ', hub ' + esc(S.fit.bore) + ' mm' : '') + (fw != null && fo != null ? ', factory wheel ' + fw + ' in wide at ' + sgn(fo) : '') + '. Cheapest first.</div>' +
      '<div class="pcb-r">' + sc('Full set in stock', S.stockOnly, 'stock', '') + sc('Any finish', !S.finish, 'finish', '') + names.map(function (f) { return sc(f + ' (' + fin[f] + ')', S.finish === f, 'finish', f); }).join('') + '</div>';
  }
  function onStrip(e) {
    var b = e.target.closest && e.target.closest('[data-pcb]'); if (!b) return;
    if (b.getAttribute('data-pcb') === 'stock') S.stockOnly = !S.stockOnly; else S.finish = b.getAttribute('data-val') || '';
    save(); refreshSite();
  }
  // Redraw the catalogue so the notes follow a change to the vehicle or its fitment.
  function refreshSite() {
    try {
      if (!hooked) return;
      if (typeof catalogMode !== 'undefined' && catalogMode === 'wheels') applyWheelRefinements(); else if (typeof renderTires === 'function') renderTires();
    } catch (e) {}
  }

  // ── Checks on what is in the cart ───────────────────────────────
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
    var a = out === 0 ? 'Outer edge sits where the factory wheel did' : 'Sits ' + Math.abs(out) + ' mm ' + (out > 0 ? 'further out' : 'further in') + ' than factory';
    var b = inn === 0 ? '' : ', inner edge ' + Math.abs(inn) + ' mm ' + (inn > 0 ? 'closer to the suspension' : 'further from the suspension');
    return a + b;
  }
  function wheelSpec(w) { var o = num(w.offset); return Math.round(w.diameter) + 'x' + w.width + ' ' + (o == null ? '' : (o >= 0 ? '+' : '') + o); }
  function itemNotes(c) {
    var out = [];
    if (c.itemType === 'wheel') {
      var bp = normBp(S.fit.bolt);
      if (bp && c.boltPattern && !normBp(c.boltPattern).split(/[,;\/]+/).some(function (p) { return p === bp; })) out.push({ t: 'Bolt pattern ' + c.boltPattern + ' does not match ' + S.fit.bolt, bad: true });
      if (S.fit.bore) out.push(hubNote(c));
      var s = sitsNote(c); if (s) out.push({ t: s, bad: false });
    } else {
      var st = parseSize(S.sticker), ps = parseSize(c.size);
      if (st && ps) out.push({ t: cap(pctText(pct(ps.h, st.h)).charAt(0)) + pctText(pct(ps.h, st.h)).slice(1), bad: Math.abs(pct(ps.h, st.h)) > 3 });
      if (st && st.li && +c.loadIndex && +c.loadIndex < st.li) out.push({ t: 'Load index ' + c.loadIndex + ' is below the door sticker ' + st.li, bad: true });
      var cw = theCart().filter(function (x) { return x.itemType === 'wheel'; })[0];
      if (cw && ps && Math.round(Number(cw.diameter)) !== ps.d) out.push({ t: 'This is a ' + ps.d + ' inch tire and the wheel in the cart is ' + Math.round(Number(cw.diameter)) + ' inch', bad: true });
    }
    return out;
  }
  // The offset that puts a wheel of a given width where the factory wheel sat.
  function offsetGuide() {
    var fw = num(S.fit.facW), fo = num(S.fit.facOff); if (fw == null || fo == null) return null;
    var out = [];
    for (var w = fw - 0.5; w <= fw + 1.5 + 0.01; w += 0.5) { var half = (w - fw) / 2 * 25.4; out.push({ w: w, outer: Math.round(fo + half), inner: Math.round(fo - half) }); }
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
  function followCartWheel() {
    var cw = cartWheel(); if (!cw) { R.autoFor = ''; return false; }
    var d = Math.round(Number(cw.diameter));
    if (!d || R.autoFor === cw.itemNumber) return false;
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
    var byStock = function (x, y) { return y.stock - x.stock; };
    var b = R.sizes.filter(function (c) { return named.indexOf(c.text) >= 0 && c.stock > 0; })[0]
      || R.sizes.filter(function (c) { return Math.abs(c.p) <= 1.5 && c.stock > 0; }).sort(byStock)[0]
      || R.sizes.filter(function (c) { return c.stock > 0; }).sort(byStock)[0];
    return b ? b.text : '';
  }
  function sizeChips() {
    var best = bestSize();
    return R.sizes.map(function (c) { return chip('<b>' + c.text + '</b> · ' + pctShort(c.p) + ' · ' + c.stock + ' in stock' + (c.text === best ? '<br><span style="color:#f5c518">Best match: closest size TDG stocks deep</span>' : ''), S.tireSize === c.text, 'tsize', c.text, 'full'); }).join('');
  }
  function cartSig() { return theCart().map(function (c) { return [c.itemNumber, c.qty, c.install ? 1 : 0, c.tpms, c.lugs ? 1 : 0].join(':'); }).join('|'); }
  function snapCart() {
    var t = cartTotals();
    return { total: t.total, items: theCart().map(function (c) {
      return { itemNumber: c.itemNumber, qty: c.qty, install: !!c.install, itemType: c.itemType || 'tire', tpms: (c.tpms === true || c.tpms === false) ? c.tpms : null, lugs: !!c.lugs,
        brand: c.brand, name: c.name, size: c.itemType === 'wheel' ? wheelSpec(c) : (parseSize(c.size) || {}).text || c.size || '', finish: c.finish || '',
        notes: itemNotes(c).map(function (n) { return n.t; }).join('. ') };
    }) };
  }
  function optTitle(o) {
    return o.items.map(function (i) {
      return i.itemType === 'wheel' ? i.size.split('x')[0] + ' inch ' + i.brand + ' ' + i.name + (i.finish ? ' (' + i.finish + ')' : '') : i.brand + ' ' + i.name + ' ' + i.size;
    }).join(' with ');
  }
  function optExtras(o) { var w = o.items.filter(function (i) { return i.itemType === 'wheel'; })[0]; return w ? (w.tpms === true ? ', TPMS' : '') + (w.lugs ? ', lug nuts' : '') : ''; }

  // ── Quote links through the existing /quote endpoint ────────────
  async function makeLinks() {
    if (!window._ownerToken) { R.err = 'Owner session has expired. Sign in again, then try once more.'; return render(); }
    R.busy = 'Creating quote links…'; R.err = ''; render();
    for (var i = 0; i < S.options.length; i++) {
      var o = S.options[i]; if (o.url) continue;
      try {
        var res = await fetch('/quote', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          ownerToken: window._ownerToken || '', appliedPromo: null, finalTotal: null,
          cart: o.items.map(function (x) { return { itemNumber: x.itemNumber, qty: x.qty, install: x.install, itemType: x.itemType, tpms: x.tpms, lugs: x.lugs }; }),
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
    P + 'label{display:flex;flex-direction:column;gap:4px;font-size:13px;color:#a8a8a8;flex:1 1 84px;min-width:0}' + P + '.row{display:flex;flex-wrap:wrap;gap:8px}' +
    P + 'button{font:inherit;cursor:pointer;border-radius:3px}' + P + '.btn{min-height:44px;padding:0 14px;background:#1d1d1d;color:#f0ece0;border:1px solid #3a3a3a;font-weight:600;font-size:15px}' + P + '.pri{background:#f5c518;color:#080808;border:none;font-weight:700;min-height:50px;font-size:16px;padding:0 14px}' + P + '.go{background:#19a957;color:#06170d;border:none;font-weight:700;min-height:50px;font-size:16px;padding:0 14px}' + P + 'button:disabled{opacity:.45;cursor:default}' +
    P + '.chip{min-height:44px;padding:6px 12px;background:#171717;color:#f0ece0;border:2px solid #2c2c2c;font-size:14px;text-align:left}' + P + '.chip.on{border-color:#f5c518;background:#221d08}' + P + '.chip.full{width:100%}' +
    P + '.m{font-size:13px;color:#a8a8a8}' + P + '.n{font-size:15px;font-weight:700}' + P + '.bad{color:#ffb4b4}' +
    P + '.warn{background:#2a2010;border:1px solid #6b4e12;color:#ffd27a;padding:10px 12px;border-radius:3px;font-size:14px}' + P + '.err{background:#2a1212;border:1px solid #7a2a2a;color:#ffb4b4;padding:10px 12px;border-radius:3px;font-size:14px}' +
    P + '.ln{display:flex;justify-content:space-between;gap:10px;padding:6px 0;border-bottom:1px solid #2c2c2c;font-size:14px}' + P + '.tot{display:flex;justify-content:space-between;align-items:baseline;gap:10px;padding:8px 0 2px;font-weight:700}' + P + '.tot b{font-size:24px;color:#f5c518}' +
    P + 'table{width:100%;border-collapse:collapse;font-size:14px}' + P + 'td,' + P + 'th{text-align:left;padding:5px 6px 5px 0;border-bottom:1px solid #2c2c2c;font-weight:400}' + P + 'th{color:#a8a8a8;font-size:12.5px}' +
    P + 'textarea{width:100%;min-height:150px;background:#1d1d1d;color:#f0ece0;border:1px solid #3a3a3a;border-radius:3px;padding:10px;font:inherit;font-size:14px}' +
    '.pcb-fit{font-size:12.5px;line-height:1.4;color:var(--white,#f0ece0);background:var(--raised,#1d1d1d);border-left:3px solid var(--yellow,#f5c518);padding:6px 8px;margin:6px 0}.pcb-fit.bad{border-left-color:#ef4444;color:#ef4444}' +
    '#pcbStrip{margin:0 0 16px;padding:12px 16px;background:var(--card,#171717);border:1px solid var(--yellow,#f5c518);border-radius:2px;display:flex;flex-direction:column;gap:10px}#pcbStrip .pcb-t{font-size:14px;font-weight:600;color:var(--white,#f0ece0)}#pcbStrip .pcb-r{display:flex;flex-wrap:wrap;gap:8px}' +
    '#pcbOpen{position:fixed;left:24px;bottom:92px;z-index:9990;min-height:44px;padding:0 14px;background:#f5c518;color:#080808;border:none;border-radius:3px;font:700 14px Barlow,system-ui,sans-serif;cursor:pointer;box-shadow:0 2px 10px rgba(0,0,0,.5)}' +
    // Beside the site on a wide screen: the page and everything pinned to the screen give up the panel's width.
    '@media (min-width:' + DOCK_MIN + 'px){html.pcb-dock body{margin-right:' + W + 'px}html.pcb-dock nav,html.pcb-dock .trust-bar,html.pcb-dock .promo-bar,html.pcb-dock .rebate-ticker,html.pcb-dock .cookie-banner,html.pcb-dock .mobile-menu,html.pcb-dock .overlay,html.pcb-dock .sg-overlay,html.pcb-dock .td-overlay,html.pcb-dock .member-modal-overlay,html.pcb-dock .vin-scan-overlay{right:' + W + 'px!important}html.pcb-dock .toast{right:' + (W + 24) + 'px!important}html.pcb-dock nav{padding:0 14px}html.pcb-dock nav .phone-link{display:none}html.pcb-dock #pcbOpen{display:none}}' +
    '@media (max-width:' + (DOCK_MIN - 1) + 'px){#pcb{width:100%;border-left:none}#pcb .bar b{white-space:nowrap}#pcb .bar .btn{padding:0 10px;font-size:14px}html.pcb-dock{overflow:hidden}html.pcb-dock #pcbOpen{display:none}}';

  function chip(label, on, act, val, cls) { return '<button class="chip' + (on ? ' on' : '') + (cls ? ' ' + cls : '') + '" data-act="' + act + '" data-val="' + esc(val) + '">' + label + '</button>'; }
  function field(label, key, val, ph) { return '<label>' + esc(label) + '<input type="text" data-key="' + key + '" value="' + esc(val) + '" placeholder="' + esc(ph || '') + '" autocomplete="off" autocapitalize="characters"></label>'; }

  function vRecent() {
    var list = recentList(); if (!list.length) return R.scans === null ? '<div class="m">Loading the vehicles scanned in /tech…</div>' : '';
    return '<div class="m">Recent vehicles. Scans from /tech show up here on any device.</div><div class="row">' + list.map(function (r) { return chip('<b>' + esc(r.label) + '</b><br><span class="m">' + esc(r.sub) + '</span>', false, 'recent', r.id); }).join('') + '</div>';
  }
  function vSizes() {
    var st = parseSize(S.sticker), on = parseSize(S.onNow), spz = parseSize(S.spare), h = '';
    h += '<h2>3 · Rim size</h2><div class="row">' + diaList().map(function (d) {
      var nt = diaNote(d), sub = d === st.d ? st.text + ' sticker' : (spz && d === spz.d) ? spz.text + ' spare' : (on && d === on.d) ? on.text + ' on now' : (d > st.d ? 'larger' : 'smaller');
      return '<button class="chip' + (S.dia === d ? ' on' : '') + '" data-act="dia" data-val="' + d + '" style="' + (nt.warn ? 'border-color:#6b4e12' : '') + '"><b style="font-size:19px">' + d + '"</b><br><span class="m">' + esc(sub) + '</span></button>';
    }).join('') + '</div>';
    if (!S.dia) return h + '<div class="m">Tap a rim size to see the tire sizes that fit it and to search wheels.</div>';
    var dn = diaNote(S.dia);
    h += '<div class="' + (dn.warn ? 'warn' : 'm') + '">' + esc(dn.t) + '</div>';
    if (!R.sizes) h += '<div class="m">' + esc(R.busy || 'Checking TDG…') + '</div>';
    else if (!R.sizes.length) h += '<div class="warn">TDG has no tires within 3% of the sticker height in this rim size.</div>';
    else {
      var cw = cartWheel(), forCart = cw && Math.round(Number(cw.diameter)) === S.dia;
      h += '<div class="m">' + (forCart ? 'Tire sizes for the ' + esc(wheelSpec(cw).split(' ')[0]) + ' wheel in your cart.' : 'Tire sizes for a ' + S.dia + ' inch rim.') + ' Height is compared with the door sticker size, ' + esc(st.text) + '. Stock is how many tire models TDG has a full set of. Tap a size to show those tires on the site.</div>';
      h += sizeChips();
    }
    h += '<button class="pri" data-act="wheels"' + (S.fit.bolt ? '' : ' disabled') + '>Show ' + S.dia + ' inch wheels on the site</button>';
    if (!S.fit.bolt) h += '<div class="warn">Enter the bolt pattern above to search wheels.</div>';
    else h += '<div class="m">The wheels open in the main catalogue with their pictures. Each card gets a fit note for this vehicle, and the finish filter sits above them.</div>';
    var g = offsetGuide();
    if (g) {
      h += '<div class="card"><div class="n">Offset guide</div><div class="m">Factory wheel is ' + esc(S.fit.facW) + ' in wide at ' + sgn(num(S.fit.facOff)) + '. A lower offset pushes the wheel outward, 1 mm for 1 mm.</div><table><tr><th>Wheel width</th><th>Outer edge like factory</th><th>Inner edge like factory</th></tr>' +
        g.map(function (r) { return '<tr><td>' + r.w + ' in</td><td>' + sgn(r.outer) + '</td><td>' + sgn(r.inner) + '</td></tr>'; }).join('') + '</table></div>';
    } else h += '<div class="m">Fill in the factory rim width and offset above to get an offset guide and to see how far each wheel sits in or out.</div>';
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
        notes.map(function (n) { return '<div class="m' + (n.bad ? ' bad' : '') + '">' + esc(n.t) + '</div>'; }).join('') +
        (isW && c.install ? '<div class="row" style="margin-top:6px">' + chip('TPMS sensors: ' + (c.tpms === true ? 'yes' : 'no'), c.tpms === true, 'tpms', c.itemNumber) + chip(lugCountOf(c) * c.qty + ' lug nuts: ' + (c.lugs ? 'yes' : 'no'), !!c.lugs, 'lugs', c.itemNumber) + '</div>' : '') + '</div>';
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
    var st = parseSize(S.sticker), on = parseSize(S.onNow);
    var src = S.fit.src === 'saved' ? 'Saved by you for this vehicle.' : S.fit.src === 'table' ? 'From the site table. Not checked for this year, so verify it once and it is remembered.' : 'Not in the site table. Enter it once and it is remembered.';
    var h = '<div class="bar"><b style="font-size:17px">Package builder</b><span class="row"><button class="btn" data-act="clear">New customer</button><button class="btn" data-act="close">' + (wide() ? 'Close' : 'Back to the site') + '</button></span></div><div class="body">';
    if (R.err) h += '<div class="err">' + esc(R.err) + '</div>';
    if (R.showing) h += '<div class="m">The site is showing: ' + esc(R.showing) + '.</div>';
    h += '<h2>1 · Vehicle</h2>' + vRecent();
    h += '<div class="row">' + field('VIN', 'vin', S.vin || '', '17 characters') + '<button class="btn" data-act="decode" style="align-self:flex-end">Decode</button></div>';
    h += '<div class="row">' + field('Year', 'veh.year', S.veh.year) + field('Make', 'veh.make', S.veh.make) + field('Model', 'veh.model', S.veh.model) + field('Trim', 'veh.trim', S.veh.trim) + '</div>';
    h += '<div class="row">' + field('Bolt pattern', 'fit.bolt', S.fit.bolt, '6x139.7') + field('Hub bore, mm', 'fit.bore', S.fit.bore, '78.1') + field('Factory rim width, in', 'fit.facW', S.fit.facW, '8.5') + field('Factory offset, mm', 'fit.facOff', S.fit.facOff, '24') + '</div><div class="m">' + esc(src) + ' Lugs per wheel: ' + lugCount() + '.</div>';
    h += '<h2>2 · Tire sizes</h2><div class="row">' + field('Door sticker', 'sticker', S.sticker || '', '265/65R18 112T') + field('On it now', 'onNow', S.onNow || '', '285/45R22') + field('Spare', 'spare', S.spare || '', '265/70R17') + '</div>';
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
    if (key.indexOf('fit.') === 0) rememberFit();
    save();
    clearTimeout(timer);
    if (key === 'veh.make' || key === 'veh.model' || key === 'veh.year') timer = setTimeout(function () { lookupFit(); save(); render(); }, 700);
    else if (key === 'sticker' || key === 'onNow' || key === 'spare') timer = setTimeout(function () { render(); if (S.dia && parseSize(S.sticker)) loadSizes(); }, 600);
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
    if (act === 'dia') { S.dia = +val; S.tireSize = ''; save(); return loadSizes(); }
    if (act === 'wheels') return showWheels();
    if (act === 'tsize') return showTires(val);
    if (act === 'tpms') { try { var cw = theCart().filter(function (c) { return c.itemNumber === val && c.itemType === 'wheel'; })[0]; if (cw) setWheelTpms(val, cw.tpms !== true); } catch (e1) {} }
    if (act === 'lugs') { try { togWheelLugs(val); } catch (e2) {} }
    if (act === 'saveopt') { if (theCart().length && S.options.length < LETTERS.length) { S.options.push(snapCart()); stashSoon(); } }
    if (act === 'emptycart') { try { theCart().map(function (c) { return c.itemNumber; }).forEach(function (n) { removeFromCart(n); }); } catch (e3) {} }
    if (act === 'rmopt') S.options.splice(+val, 1);
    if (act === 'links') { save(); return makeLinks(); }
    if (act === 'copy') { var ta = document.getElementById('pcbText'); if (ta) { ta.select(); try { (navigator.clipboard && navigator.clipboard.writeText) ? await navigator.clipboard.writeText(ta.value) : document.execCommand('copy'); b.textContent = 'Copied'; } catch (err) { try { document.execCommand('copy'); b.textContent = 'Copied'; } catch (e4) {} } } return; }
    if (act === 'clear') { stash(); S = fresh(); R.sizes = null; R.showing = ''; R.wheelSearch = R.tireSearch = false; refreshSite(); }     // the vehicle and its options stay under Recent vehicles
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
    if (!followCartWheel() && S.dia && parseSize(S.sticker) && !R.sizes) loadSizes();
    clearInterval(watch);
    watch = setInterval(function () { if (!document.getElementById('pcb')) return clearInterval(watch); if (cartSig() !== R.cartSig) { if (!followCartWheel()) render(); } }, 800);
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
  window.__pcBuilderTest = { parseSize: parseSize, candidates: candidates, pct: pct, offsetGuide: function (w, o) { S.fit.facW = w; S.fit.facOff = o; return offsetGuide(); } };
  // Owner sign-in is restored after page load, so keep checking for a while, then lightly.
  var tries = 0, iv = setInterval(function () { ensureButton(); if (++tries > 40) { clearInterval(iv); setInterval(ensureButton, 5000); } }, 500);
})();
