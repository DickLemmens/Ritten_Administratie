'use strict';
/* Rittenregistratie PWA – offline-first, IndexedDB, PDOK-adressen, sync naar Google Sheets */
const VERSION = '1.1.1';
const PDOK = 'https://api.pdok.nl/bzk/locatieserver/search/v3_1/';
const JSPDF = ['https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js',
               'https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.8.2/jspdf.plugin.autotable.min.js'];

const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const MN = ['januari','februari','maart','april','mei','juni','juli','augustus','september','oktober','november','december'];
const SL = {zakelijk:'Zakelijk', woonwerk:'Woon-werk', prive:'Privé'};
const nf = new Intl.NumberFormat('nl-NL');
const eur = new Intl.NumberFormat('nl-NL', {style:'currency', currency:'EUR'});
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pad = n => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
const fdate = s => { const [y, m, d] = String(s || '').split('-'); return d ? `${+d}-${+m}-${y}` : (s || ''); };
const now = () => new Date().toISOString();
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const num = s => { const t = String(s ?? '').replace(/[.\s]/g, '').replace(',', '.'); return t === '' ? NaN : Number(t); };
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const timeNL = iso => { if (!iso) return '–'; const d = new Date(iso); return d.toLocaleDateString('nl-NL') + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()); };

/* ------------------------------------------------------------------ opslag (IndexedDB) */
const DB = (() => {
  let p;
  const open = () => p || (p = new Promise((res, rej) => {
    const r = indexedDB.open('rittenapp', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('rides', {keyPath:'id'});
      d.createObjectStore('kv', {keyPath:'k'});
      d.createObjectStore('adressen', {keyPath:'key'});
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  async function tx(store, mode, fn) {
    const d = await open();
    return new Promise((res, rej) => {
      let t;
      try { t = d.transaction(store, mode, {durability:'strict'}); } catch { t = d.transaction(store, mode); }
      const s = t.objectStore(store); let out;
      const r = fn(s);
      if (r && 'onsuccess' in r) r.onsuccess = () => { out = r.result; };
      t.oncomplete = () => res(out);
      t.onerror = t.onabort = () => rej(t.error || new Error('Opslaan mislukt'));
    });
  }
  return {
    all: s => tx(s, 'readonly', x => x.getAll()),
    get: (s, k) => tx(s, 'readonly', x => x.get(k)),
    put: (s, v) => tx(s, 'readwrite', x => x.put(v)),
    putMany: (s, a) => tx(s, 'readwrite', x => { a.forEach(v => x.put(v)); }),
    del: (s, k) => tx(s, 'readwrite', x => x.delete(k)),
  };
})();
const getKV = async (k, d) => (await DB.get('kv', k))?.v ?? d;
const setKV = (k, v) => DB.put('kv', {k, v});

/* ------------------------------------------------------------------ state */
let rides = [], veh = {}, cfg = {}, adressen = [];
let soort = 'zakelijk', editId = null, view = 'rit';
let lYear = new Date().getFullYear(), lMonth = new Date().getMonth() + 1, oYear = lYear;
const live = () => rides.filter(r => !r.deleted);
const sorted = () => live().sort((a, b) => a.datum < b.datum ? -1 : a.datum > b.datum ? 1 : (a.begin - b.begin) || (a.created < b.created ? -1 : 1));
const numbers = all => { const m = {}, c = {}; for (const r of all) { const y = r.datum.slice(0, 4); c[y] = (c[y] || 0) + 1; m[r.id] = y + '_' + String(c[y]).padStart(5, '0'); } return m; };
const rate = () => { const r = num(veh.tarief); return isFinite(r) && r >= 0 ? r : 0.25; };
const isZaak = () => (veh.soortauto || 'zaak') === 'zaak';
function checks(all) {
  const w = {};
  all.forEach((c, i) => {
    const p = all[i - 1];
    if (p && c.begin > p.eind) w[c.id] = `Gat van ${nf.format(c.begin - p.eind)} km sinds vorige rit`;
    else if (p && c.begin < p.eind) w[c.id] = `Overlap van ${nf.format(p.eind - c.begin)} km met vorige rit`;
    else if (c.soort === 'zakelijk' && !c.relatie) w[c.id] = 'Bezochte relatie of doel ontbreekt';
  });
  return w;
}
const kmOf = (list, t) => list.filter(r => !t || r.soort === t).reduce((a, r) => a + (r.eind - r.begin), 0);

/* ------------------------------------------------------------------ helpers UI */
let toastT;
function toast(msg, ms = 2600) { const t = $('#toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), ms); }
function openSheet(html) { $('#sheetin').innerHTML = html; $('#sheet').classList.remove('hide'); }
function closeSheet() { $('#sheet').classList.add('hide'); $('#sheetin').innerHTML = ''; }
$('#sheet').addEventListener('click', e => { if (e.target.id === 'sheet' || e.target.closest('[data-close]')) closeSheet(); });

function go(v) {
  view = v;
  $$('section.view').forEach(s => s.classList.toggle('on', s.id === 'v-' + v));
  $$('#nav button').forEach(b => b.classList.toggle('on', b.dataset.v === v));
  $('#ttl').textContent = {rit: editId ? 'Rit wijzigen' : 'Nieuwe rit', ritten: 'Ritten', over: 'Overzicht', inst: 'Instellingen'}[v];
  render(); window.scrollTo(0, 0);
}
$('#nav').addEventListener('click', e => { const b = e.target.closest('button'); if (b) go(b.dataset.v); });

/* ------------------------------------------------------------------ rit opslaan */
async function storeRide(r) {
  r.updated = now(); r.dirty = 1; r.device = cfg.device;
  await DB.put('rides', r);
  const i = rides.findIndex(x => x.id === r.id); i >= 0 ? rides[i] = r : rides.push(r);
  scheduleSync(800);
}
async function rememberAddress(label, relatie) {
  if (!label) return;
  const key = label.trim().toLowerCase();
  const old = adressen.find(a => a.key === key);
  const a = {...(old || {key, label: label.trim(), naam: ''}), count: (old?.count || 0) + 1, last: now()};
  if (relatie && !old?.fav && !old?.naam) a.relatie = relatie; // relatie van een bewaard adres stelt de gebruiker zelf in
  await DB.put('adressen', a);
  old ? Object.assign(old, a) : adressen.push(a);
}

/* ------------------------------------------------------------------ formulier */
const F = {d: $('#d'), v: $('#v'), n: $('#n'), b: $('#b'), e: $('#e'), r: $('#r'), ro: $('#ro')};
function setSoort(s) {
  soort = s;
  $$('#seg button').forEach(b => b.classList.toggle('on', b.dataset.s === s));
  $('#rl').textContent = s === 'zakelijk' ? 'Bezochte relatie en doel' : 'Doel of omschrijving (optioneel)';
}
$('#seg').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { setSoort(b.dataset.s); saveDraft(); } });

function kmPreview() {
  const b = num(F.b.value), e = num(F.e.value);
  const ok = isFinite(b) && isFinite(e) && e > b;
  $('#km').textContent = ok ? nf.format(e - b) + ' km' : '0 km';
  const last = sorted().at(-1);
  $('#kmhint').textContent = !editId && last && isFinite(b) && b !== last.eind ? `Let op: vorige rit eindigde op ${nf.format(last.eind)}` : '';
}
let draftT;
function saveDraft() {
  clearTimeout(draftT);
  draftT = setTimeout(() => {
    const d = {soort, editId, ...Object.fromEntries(Object.entries(F).map(([k, el]) => [k, el.value]))};
    setKV('draft', d).then(() => { $('#draft').textContent = 'Concept bewaard op je telefoon'; }).catch(() => {});
  }, 300);
}
Object.values(F).forEach(el => el.addEventListener('input', () => { kmPreview(); saveDraft(); }));

function prefillNew() {
  const last = sorted().at(-1);
  F.d.value = today();
  F.b.value = last ? last.eind : '';
  F.v.value = last ? last.naar : '';
  F.e.value = F.n.value = F.r.value = F.ro.value = '';
  setSoort(last?.soort === 'woonwerk' ? 'woonwerk' : 'zakelijk');
  $('#more').open = false;
  kmPreview();
}
function fillForm(r) {
  F.d.value = r.datum; F.b.value = r.begin ?? ''; F.e.value = r.eind ?? ''; F.v.value = r.van || ''; F.n.value = r.naar || '';
  F.r.value = r.relatie || ''; F.ro.value = r.route || ''; setSoort(r.soort || 'zakelijk'); $('#more').open = !!r.route; kmPreview();
}
async function resetForm() {
  editId = null; $('#save').textContent = 'Rit opslaan'; $('#ferr').textContent = '';
  await setKV('draft', null); prefillNew(); $('#draft').textContent = 'Wat je invult wordt meteen op je telefoon bewaard.';
  if (view === 'rit') $('#ttl').textContent = 'Nieuwe rit';
  renderQuick();
}

const ICON = {
  star: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/></svg>',
  pin: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2a7 7 0 0 0-7 7c0 5 7 13 7 13s7-8 7-13a7 7 0 0 0-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/></svg>',
  person: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="8" r="4"/><path d="M4 20a8 8 0 0 1 16 0z"/></svg>'
};
const favs = () => adressen.filter(a => a.fav || a.naam).sort((a, b) => (a.naam || a.label).localeCompare(b.naam || b.label, 'nl'));
const disp = s => { const a = adressen.find(x => x.key === String(s || '').trim().toLowerCase()); return a?.naam || short(s); };
function favState() {
  $$('.favbtn').forEach(b => { const v = $('#' + b.dataset.t).value.trim().toLowerCase(); b.classList.toggle('on', !!adressen.find(a => a.key === v && (a.fav || a.naam))); });
}
function renderQuick() {
  const last = sorted().at(-1), q = [];
  if (editId) q.push(`<button type="button" data-q="cancel">Wijzigen annuleren</button>`);
  if (last && !editId) q.push(`<button type="button" data-q="retour">${ICON.back}Terugrit naar ${esc(disp(last.van))}</button>`);
  if (!editId) favs().filter(a => a.naam).slice(0, 6).forEach(a => q.push(`<button type="button" data-q="naar" data-a="${esc(a.key)}">${ICON.star}Naar ${esc(a.naam)}</button>`));
  $('#quick').innerHTML = q.join('');
  favState();
}
const short = s => String(s || '').split(',')[0];
$('#quick').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const last = sorted().at(-1);
  if (b.dataset.q === 'cancel') { resetForm(); return; }
  if (b.dataset.q === 'retour' && last) {
    F.v.value = last.naar; F.n.value = last.van; F.b.value = last.eind; F.e.value = ''; F.d.value = today();
    setSoort(last.soort); F.r.value = last.relatie ? last.relatie.replace(/\s*–\s*terugreis$/i, '') + ' – terugreis' : '';
    kmPreview(); saveDraft(); F.e.focus();
  }
  if (b.dataset.q === 'naar') {
    const a = adressen.find(x => x.key === b.dataset.a); if (!a) return;
    F.n.value = a.label; if (a.relatie && !F.r.value && soort === 'zakelijk') F.r.value = a.relatie; saveDraft(); F.e.focus();
  }
});

$('#f').addEventListener('submit', async ev => {
  ev.preventDefault();
  const old = editId ? rides.find(x => x.id === editId) : null;
  const r = {...(old || {}), id: editId || uid(), datum: F.d.value, soort, begin: num(F.b.value), eind: num(F.e.value),
    van: F.v.value.trim(), naar: F.n.value.trim(), relatie: F.r.value.trim(), route: F.ro.value.trim(),
    created: old?.created || now(), deleted: false};
  const err = !r.datum ? 'Vul de datum in.'
    : !Number.isInteger(r.begin) || r.begin < 0 ? 'Vul de beginstand in (hele kilometers).'
    : !Number.isInteger(r.eind) ? 'Vul de eindstand in (hele kilometers).'
    : r.eind <= r.begin ? 'De eindstand moet hoger zijn dan de beginstand.'
    : !r.van || !r.naar ? 'Vul het vertrek- en aankomstadres in.'
    : r.soort === 'zakelijk' && !r.relatie ? 'Vul bij een zakelijke rit de bezochte relatie of het doel in.' : '';
  if (err) { $('#ferr').textContent = err; return; }
  if (r.eind - r.begin > 2000) { $('#ferr').textContent = 'Meer dan 2.000 km in één rit? Controleer de kilometerstanden.'; if (!ev.submitter?.dataset.force) { $('#save').dataset.force = '1'; $('#save').textContent = 'Toch opslaan'; return; } }
  $('#save').disabled = true;
  try {
    await storeRide(r);
    await rememberAddress(r.van); await rememberAddress(r.naar, r.soort === 'zakelijk' && !/terugreis/i.test(r.relatie) ? r.relatie : '');
    toast(old ? 'Rit gewijzigd' : `Rit opgeslagen · ${nf.format(r.eind - r.begin)} km`);
    lYear = +r.datum.slice(0, 4); lMonth = +r.datum.slice(5, 7);
    delete $('#save').dataset.force;
    const wasEdit = !!old; await resetForm(); if (wasEdit) go('ritten');
  } catch (e) { $('#ferr').textContent = 'Opslaan op je telefoon is mislukt: ' + (e.message || e) + '. Je invoer staat nog in het formulier.'; }
  finally { $('#save').disabled = false; }
});

/* ------------------------------------------------------------------ adressen (PDOK + opgeslagen adressen) */
function localMatches(q, kind) {
  const t = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (kind === 'rel') {
    const set = new Map();
    for (const r of live()) if (r.relatie) set.set(r.relatie.toLowerCase(), r.relatie);
    return [...set.values()].filter(v => t.every(w => v.toLowerCase().includes(w))).slice(0, 6).map(v => ({label: v, rel: 1}));
  }
  return adressen.filter(a => t.every(w => (a.label + ' ' + (a.naam || '')).toLowerCase().includes(w)))
    .sort((a, b) => ((b.fav || b.naam) ? 1 : 0) - ((a.fav || a.naam) ? 1 : 0) || (b.count || 0) - (a.count || 0)).slice(0, 5)
    .map(a => ({label: a.label, naam: a.naam, fav: !!(a.fav || a.naam), mine: 1, relatie: a.relatie}));
}
function savedList(kind) {
  if (kind === 'rel') {
    const seen = new Map();
    for (const r of sorted().reverse()) if (r.relatie && !seen.has(r.relatie.toLowerCase())) seen.set(r.relatie.toLowerCase(), r.relatie);
    return [...seen.values()].slice(0, 5).map(v => ({label: v, rel: 1}));
  }
  const f = favs().map(a => ({label: a.label, naam: a.naam, fav: true, relatie: a.relatie}));
  const recent = adressen.filter(a => !(a.fav || a.naam)).sort((a, b) => (b.last || '') > (a.last || '') ? 1 : -1).slice(0, 3)
    .map(a => ({label: a.label, mine: 1, relatie: a.relatie}));
  return [...f, ...recent];
}
let pdokCtl;
async function pdokSearch(q) {
  if (!navigator.onLine || q.replace(/\s/g, '').length < 3) return [];
  pdokCtl?.abort(); pdokCtl = new AbortController();
  const qs = new URLSearchParams({q, fq: 'type:adres', rows: '6', fl: 'weergavenaam,straatnaam,huis_nlt,postcode,woonplaatsnaam'});
  const r = await fetch(PDOK + 'free?' + qs, {signal: pdokCtl.signal});
  if (!r.ok) throw new Error('PDOK ' + r.status);
  const j = await r.json();
  return (j.response?.docs || []).map(d => ({label: d.straatnaam ? `${d.straatnaam} ${d.huis_nlt}, ${d.postcode || ''} ${d.woonplaatsnaam}`.replace(/\s+/g, ' ').replace(' ,', ',') : d.weergavenaam}));
}
function setupAC(wrap) {
  const input = wrap.querySelector('input'), kind = wrap.dataset.kind;
  const ul = document.createElement('ul'); ul.setAttribute('role', 'listbox'); ul.className = 'hide'; wrap.appendChild(ul);
  input.setAttribute('role', 'combobox'); input.setAttribute('aria-autocomplete', 'list');
  let items = [], sel = -1, t;
  const icon = it => it.rel ? `<span class="ico">${ICON.person}</span>` : it.fav ? `<span class="ico star">${ICON.star}</span>` : it.mine ? `<span class="ico">${ICON.clock}</span>` : `<span class="ico">${ICON.pin}</span>`;
  const draw = (info) => {
    if (!items.length && !info) { ul.classList.add('hide'); return; }
    ul.innerHTML = items.map((it, i) => `<li role="option" data-i="${i}" aria-selected="${i === sel}">${icon(it)}<span class="t">${it.naam ? `<b>${esc(it.naam)}</b><small>${esc(it.label)}</small>` : esc(it.label)}</span></li>`).join('') + (info ? `<li class="info">${esc(info)}</li>` : '');
    ul.classList.remove('hide');
  };
  const pick = it => {
    input.value = it.label; ul.classList.add('hide');
    if (input.id === 'n' && it.relatie && !F.r.value && soort === 'zakelijk') F.r.value = it.relatie;
    input.dispatchEvent(new Event('input'));
  };
  const showSaved = () => { items = savedList(kind); sel = -1; draw(items.length || kind ? '' : 'Tik op de ster om een adres te bewaren'); };
  input.addEventListener('focus', () => { if (input.value.trim().length < 2) showSaved(); });
  input.addEventListener('input', e => {
    if (!e.isTrusted) return;
    const q = input.value.trim(); sel = -1; clearTimeout(t);
    if (q.length < 2) { showSaved(); return; }
    items = localMatches(q, kind); draw();
    if (kind) return;
    if (!navigator.onLine) { draw(items.length ? '' : 'Offline: alleen bewaarde en eerder gebruikte adressen'); return; }
    t = setTimeout(async () => {
      try {
        const web = await pdokSearch(q);
        if (document.activeElement !== input) return;
        const seen = new Set(items.map(i => i.label.toLowerCase()));
        items = [...items, ...web.filter(w => !seen.has(w.label.toLowerCase()))].slice(0, 8);
        draw(items.length ? '' : 'Geen adres gevonden. Probeer postcode + huisnummer, bijv. 3511 ED 1');
      } catch (err) { if (err.name !== 'AbortError' && document.activeElement === input) draw('Adres opzoeken lukt nu niet. Typ het adres volledig.'); }
    }, 250);
  });
  input.addEventListener('keydown', e => {
    if (ul.classList.contains('hide') || !items.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); sel = (sel + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length; draw(); }
    else if (e.key === 'Enter' && sel >= 0) { e.preventDefault(); pick(items[sel]); }
    else if (e.key === 'Escape') ul.classList.add('hide');
  });
  ul.addEventListener('pointerdown', e => { const li = e.target.closest('li[data-i]'); if (li) { e.preventDefault(); pick(items[+li.dataset.i]); } });
  input.addEventListener('blur', () => { clearTimeout(t); setTimeout(() => ul.classList.add('hide'), 150); });
}
$$('#f .ac').forEach(setupAC);
[F.v, F.n].forEach(el => el.addEventListener('input', favState));

/* adres bewaren / wijzigen */
function addrSheet(a, isNew) {
  openSheet(`<div class="pane"><h2>${isNew ? 'Adres bewaren' : 'Bewaard adres'}</h2><p>Met een naam staat het adres als snelknop klaar.</p>
    <div class="group" style="margin-top:12px">
      <div class="cell"><label for="an">Naam</label><input id="an" placeholder="Thuis, Kantoor…" value="${esc(a.naam || '')}"></div>
      <div class="acwrap"><div class="k">Adres</div><div class="ac"><div class="inrow"><input id="aa" placeholder="Postcode + nr. of straat, plaats" value="${esc(a.label || '')}"></div></div></div>
      <div class="cell"><label for="ar">Relatie</label><input id="ar" placeholder="Optioneel" value="${esc(a.relatie || '')}"></div>
    </div>
    <div class="btns" style="grid-template-columns:1fr"><button type="button" class="btn" data-a="save">Bewaren</button></div>
    ${isNew ? '' : '<div class="btns" style="grid-template-columns:1fr;margin-top:8px"><button type="button" class="btn red" data-a="unfav">Niet meer bewaren</button></div>'}
  </div><div class="as cancel"><button type="button" data-close>Annuleren</button></div>`);
  setupAC($('#sheetin .ac'));
  if (!a.label) $('#aa').focus(); else if (!a.naam) $('#an').focus();
  $('#sheetin').onclick = async e => {
    const act = e.target.closest('[data-a]')?.dataset.a; if (!act) return;
    if (act === 'save') {
      const label = $('#aa').value.trim(); if (!label) { toast('Vul een adres in'); return; }
      const key = label.toLowerCase();
      if (a.key && a.key !== key) { const old = adressen.find(x => x.key === a.key); if (old) { old.fav = 0; old.naam = ''; await DB.put('adressen', old); } }
      const ex = adressen.find(x => x.key === key);
      const rec = {...(ex || {key, count: 0, last: now()}), label, naam: $('#an').value.trim(), relatie: $('#ar').value.trim(), fav: 1};
      await DB.put('adressen', rec); ex ? Object.assign(ex, rec) : adressen.push(rec);
      closeSheet(); toast(rec.naam ? `${rec.naam} bewaard` : 'Adres bewaard'); render();
    }
    if (act === 'unfav') {
      const ex = adressen.find(x => x.key === a.key);
      if (ex) { ex.fav = 0; ex.naam = ''; await DB.put('adressen', ex); }
      closeSheet(); toast('Adres niet meer bewaard'); render();
    }
  };
}
$$('.favbtn').forEach(b => b.addEventListener('click', () => {
  const label = $('#' + b.dataset.t).value.trim();
  if (!label) { toast('Vul eerst een adres in'); return; }
  const ex = adressen.find(x => x.key === label.toLowerCase());
  if (ex && (ex.fav || ex.naam)) addrSheet(ex, false);
  else addrSheet({...(ex || {}), key: label.toLowerCase(), label, naam: '', relatie: ex?.relatie || (b.dataset.t === 'n' && soort === 'zakelijk' ? F.r.value.trim() : '')}, true);
}));

$$('.gps').forEach(b => b.addEventListener('click', () => {
  const inp = $('#' + b.dataset.t);
  if (!navigator.geolocation) { toast('Locatie is niet beschikbaar op dit toestel'); return; }
  if (!navigator.onLine) { toast('Offline: adres bij locatie opzoeken kan niet. Kies uit je adresboek.'); return; }
  b.disabled = true; toast('Locatie bepalen…');
  navigator.geolocation.getCurrentPosition(async pos => {
    try {
      const qs = new URLSearchParams({lat: pos.coords.latitude, lon: pos.coords.longitude, type: 'adres', rows: '1'});
      const r = await fetch(PDOK + 'reverse?' + qs); const j = await r.json();
      const d = j.response?.docs?.[0];
      if (d?.weergavenaam) { const full = await pdokSearch(d.weergavenaam).catch(() => []); inp.value = full[0]?.label || d.weergavenaam; inp.dispatchEvent(new Event('input')); saveDraft(); toast('Adres ingevuld – controleer het even'); }
      else toast('Geen adres gevonden op deze plek');
    } catch { toast('Adres opzoeken mislukt'); }
    finally { b.disabled = false; }
  }, () => { b.disabled = false; toast('Geen toestemming voor locatie'); }, {enableHighAccuracy: true, timeout: 15000, maximumAge: 60000});
}));

/* ------------------------------------------------------------------ ritten-lijst */
function yearsList(extra) { return [...new Set([extra, new Date().getFullYear(), ...live().map(r => +r.datum.slice(0, 4))])].sort((a, b) => b - a); }
const dayName = s => new Date(s + 'T12:00:00').toLocaleDateString('nl-NL', {weekday: 'long', day: 'numeric', month: 'long'});
function renderList() {
  const all = sorted(), nr = numbers(all), warn = checks(all);
  $('#ly').innerHTML = yearsList(lYear).map(y => `<option${y === lYear ? ' selected' : ''}>${y}</option>`).join('');
  $('#lm').innerHTML = `<option value="0">Heel jaar</option>` + MN.map((m, i) => `<option value="${i + 1}"${i + 1 === lMonth ? ' selected' : ''}>${cap(m)}</option>`).join('');
  const rows = all.filter(r => +r.datum.slice(0, 4) === lYear && (!lMonth || +r.datum.slice(5, 7) === lMonth));
  const zk = kmOf(rows, 'zakelijk'), wk = kmOf(rows, 'woonwerk'), pk = kmOf(rows, 'prive');
  $('#lsum').innerHTML = `<div><b>${rows.length}</b><span>ritten</span></div><div class="c1"><b>${nf.format(zk)}</b><span>km zakelijk</span></div><div class="c2"><b>${nf.format(wk)}</b><span>km woon-werk</span></div><div class="c3"><b>${nf.format(pk)}</b><span>km privé</span></div>`;
  const nw = rows.filter(r => warn[r.id]).length;
  $('#lstat').innerHTML = rows.length ? `<div class="status ${nw ? 'bad' : 'ok'}"><i>${nw ? '!' : '✓'}</i>${nw ? `Niet sluitend · ${nw} melding${nw > 1 ? 'en' : ''}` : 'Sluitend · alle kilometerstanden sluiten aan'}</div>` : '';
  $('#pdf').textContent = 'PDF ' + (lMonth ? MN[lMonth - 1] : lYear);
  const days = new Map();
  rows.slice().reverse().forEach(r => { if (!days.has(r.datum)) days.set(r.datum, []); days.get(r.datum).push(r); });
  $('#list').innerHTML = rows.length ? [...days].map(([d, rs]) => `<div class="gh">${esc(dayName(d))}</div><div class="group">${rs.map(r => `<div class="ride" data-id="${esc(r.id)}" role="button" tabindex="0">
      <div class="dot ${esc(r.soort)}">${{zakelijk: 'Z', woonwerk: 'W', prive: 'P'}[r.soort] || ''}</div>
      <div class="nr">${esc(nr[r.id])}${r.dirty ? '<span class="unsynced" title="Nog niet gesynchroniseerd"></span>' : ''}</div>
      <div class="km">${nf.format(r.eind - r.begin)} km</div>
      <div class="rt">${esc(disp(r.van))} → ${esc(disp(r.naar))}</div>
      <div class="meta">${SL[r.soort] || ''} · ${nf.format(r.begin)} – ${nf.format(r.eind)}${r.relatie ? ' · ' + esc(r.relatie) : ''}${r.route ? ' · route: ' + esc(r.route) : ''}</div>
      ${warn[r.id] ? `<div class="w">${esc(warn[r.id])}</div>` : ''}</div>`).join('')}</div>`).join('')
    : `<div class="empty"><b>Geen ritten</b>in ${lMonth ? MN[lMonth - 1] + ' ' : ''}${lYear}</div>`;
}
$('#ly').addEventListener('change', e => { lYear = +e.target.value; renderList(); });
$('#lm').addEventListener('change', e => { lMonth = +e.target.value; renderList(); });
$('#list').addEventListener('click', e => { const el = e.target.closest('.ride'); if (el) rideMenu(el.dataset.id); });
$('#list').addEventListener('keydown', e => { if (e.key === 'Enter') { const el = e.target.closest('.ride'); if (el) rideMenu(el.dataset.id); } });
function rideMenu(id) {
  const r = rides.find(x => x.id === id); if (!r) return;
  const no = numbers(sorted())[id] || '';
  openSheet(`<div class="as"><div class="ttl"><b>Rit ${esc(no)} · ${nf.format(r.eind - r.begin)} km</b>${esc(fdate(r.datum))} · ${esc(r.van)} → ${esc(r.naar)}</div>
    <button type="button" data-a="edit">Wijzigen</button><button type="button" data-a="del" class="red">Verwijderen</button></div>
    <div class="as cancel"><button type="button" data-close>Annuleren</button></div>`);
  $('#sheetin').onclick = async e => {
    const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return;
    if (a === 'edit') { closeSheet(); editId = id; fillForm(r); $('#save').textContent = 'Wijziging opslaan'; renderQuick(); go('rit'); }
    if (a === 'del') {
      if (!e.target.dataset.sure) { e.target.dataset.sure = 1; e.target.textContent = 'Tik nogmaals om te verwijderen'; e.target.classList.add('bold'); return; }
      await storeRide({...r, deleted: true}); closeSheet(); toast('Verwijderd · terug te zetten in Instellingen'); render();
    }
  };
}

/* ------------------------------------------------------------------ overzicht */
function renderOver() {
  $('#oy').innerHTML = yearsList(oYear).map(y => `<option${y === oYear ? ' selected' : ''}>${y}</option>`).join('');
  const yr = sorted().filter(r => +r.datum.slice(0, 4) === oYear);
  const pk = kmOf(yr, 'prive'), zk = kmOf(yr, 'zakelijk'), wk = kmOf(yr, 'woonwerk');
  $('#opk').textContent = nf.format(pk);
  $('#omet').className = 'meter' + (pk > 500 ? ' over' : pk > 400 ? ' mid' : '');
  $('#omet i').style.width = Math.min(100, pk / 5) + '%';
  $('#omsg').textContent = !isZaak() ? 'Privéauto: de 500-km-grens geldt niet.' : pk > 500 ? `Grens overschreden met ${nf.format(pk - 500)} km: bijtelling van toepassing.` : `Nog ${nf.format(500 - pk)} km ruimte om bijtelling te voorkomen.`;
  const per = MN.map((m, i) => { const l = yr.filter(r => +r.datum.slice(5, 7) === i + 1); return {m, z: kmOf(l, 'zakelijk'), w: kmOf(l, 'woonwerk'), p: kmOf(l, 'prive')}; });
  const max = Math.max(1, ...per.map(x => x.z + x.w + x.p));
  $('#otb').innerHTML = per.map(({m, z, w, p}) => { const t = z + w + p; return `<div class="mrow"><span>${cap(m)}</span><span><span class="bars" style="width:${(t / max * 100).toFixed(1)}%">${t ? `<i style="width:${z / t * 100}%;background:var(--blue)"></i><i style="width:${w / t * 100}%;background:var(--indigo)"></i><i style="width:${p / t * 100}%;background:var(--orange)"></i>` : ''}</span></span><b>${t ? nf.format(t) : '–'}</b></div>`; }).join('')
    + `<div class="mrow tot"><span>Totaal</span><span></span><b>${nf.format(zk + wk + pk)} km</b></div>`;
  $('#ovg').innerHTML = `<div class="cell"><span class="k">Zakelijk</span><span class="v">${nf.format(zk)} km</span></div>
    <div class="cell"><span class="k">Woon-werk</span><span class="v">${nf.format(wk)} km</span></div>
    <div class="cell"><span class="k">Tarief</span><span class="v">${eur.format(rate())} per km</span></div>
    <div class="cell"><span class="k" style="font-weight:600;width:auto">Km-vergoeding</span><span class="v" style="color:var(--ink);font-weight:700">${eur.format((zk + wk) * rate())}</span></div>`;
}
$('#oy').addEventListener('change', e => { oYear = +e.target.value; renderOver(); });

/* ------------------------------------------------------------------ instellingen */
const row = (k, v, style = '') => `<div class="cell"><span class="k" style="width:auto">${k}</span><span class="v" style="${style}">${v}</span></div>`;
function renderInst() {
  const dirty = rides.filter(r => r.dirty).length;
  const persisted = cfg.persisted;
  $('#c-safe').innerHTML = row('Op deze telefoon', live().length + ' ritten')
    + row('Google Sheet', cfg.url ? (cfg.lastOk ? 'Gesynct ' + timeNL(cfg.lastOk) : 'Nog niet gelukt') : 'Niet ingesteld', cfg.url ? (cfg.lastOk ? 'color:var(--green)' : 'color:var(--orange)') : 'color:var(--red)')
    + row('Wacht op sync', dirty ? dirty + ' wijziging' + (dirty > 1 ? 'en' : '') : 'Niets', dirty ? 'color:var(--orange)' : '')
    + row('Laatste back-up', cfg.lastBackup ? timeNL(cfg.lastBackup) : 'Nog nooit')
    + (persisted ? row('Opslag', 'Beschermd', 'color:var(--green)') : persisted === false ? `<div class="cell" style="font-size:13px;color:var(--sec);padding:10px 16px">Zet de app op je beginscherm, dan beschermt je telefoon de opslag beter.</div>` : '');
  if (!$('#vf').contains(document.activeElement)) {
    $('#vm').value = veh.merk || ''; $('#vt').value = veh.type || ''; $('#vk').value = veh.kenteken || ''; $('#va').value = veh.soortauto || 'zaak';
    $('#v1').value = veh.van || ''; $('#v2').value = veh.tot || ''; $('#vb').value = veh.bestuurder || ''; $('#vr').value = veh.tarief || '0,25';
  }
  if (document.activeElement !== $('#su')) $('#su').value = cfg.url || '';
  if (document.activeElement !== $('#st')) $('#st').value = cfg.token || '';
  $('#sinfo').innerHTML = cfg.url ? row('Status', esc(syncText())) + (cfg.lastErr ? `<div class="cell" style="color:var(--red);font-size:15px;padding:10px 16px">${esc(cfg.lastErr)}</div>` : '') : '';
  $('#sinfo').classList.toggle('hide', !cfg.url);
  $('#binfo').textContent = cfg.lastBackup ? 'Laatste back-up: ' + timeNL(cfg.lastBackup) + '. Met terugzetten worden ritten samengevoegd; nieuwere versies blijven altijd staan.' : 'Download af en toe een back-upbestand als extra zekerheid. Met terugzetten worden ritten samengevoegd; nieuwere versies blijven altijd staan.';
  const fv = favs(), oth = adressen.filter(a => !(a.fav || a.naam)).sort((a, b) => (b.count || 0) - (a.count || 0)).slice(0, 10);
  $('#adrs').innerHTML = (fv.length || oth.length)
    ? fv.map(a => `<div class="adr" data-k="${esc(a.key)}"><span class="ico star">${ICON.star}</span><span class="t">${a.naam ? `<b>${esc(a.naam)}</b><small>${esc(a.label)}</small>` : esc(a.label)}</span><button type="button" data-ed>Wijzig</button></div>`).join('')
      + oth.map(a => `<div class="adr" data-k="${esc(a.key)}"><span class="ico">${ICON.clock}</span><span class="t">${esc(a.label)}<small style="display:block">${a.count || 0}× gebruikt</small></span><button type="button" data-fav>Bewaar</button><button type="button" class="del" data-x>Wis</button></div>`).join('')
    : '<div class="cell mut" style="font-size:15px">Nog geen adressen</div>';
  const tr = rides.filter(r => r.deleted).sort((a, b) => a.updated < b.updated ? 1 : -1).slice(0, 20);
  $('#trash').innerHTML = tr.length ? tr.map(r => `<div class="adr"><span class="ico">${ICON.clock}</span><span class="t">${esc(fdate(r.datum))} · ${nf.format(r.eind - r.begin)} km<small style="display:block">${esc(short(r.van))} → ${esc(short(r.naar))}</small></span><button type="button" data-restore="${esc(r.id)}">Terugzetten</button></div>`).join('') : '<div class="cell mut" style="font-size:15px">Leeg</div>';
  $('#ver').textContent = VERSION;
}
$('#vf').addEventListener('submit', async e => {
  e.preventDefault();
  veh = {merk: $('#vm').value.trim(), type: $('#vt').value.trim(), kenteken: $('#vk').value.trim().toUpperCase(), soortauto: $('#va').value,
    van: $('#v1').value, tot: $('#v2').value, bestuurder: $('#vb').value.trim(), tarief: $('#vr').value.trim() || '0,25', updated: now(), dirty: 1};
  await setKV('veh', veh); document.activeElement.blur(); toast('Voertuig opgeslagen'); render(); scheduleSync(500);
});
$('#adrs').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  const k = b.closest('.adr').dataset.k, a = adressen.find(x => x.key === k); if (!a) return;
  if ('ed' in b.dataset) addrSheet(a, false);
  if ('fav' in b.dataset) addrSheet(a, true);
  if ('x' in b.dataset) { await DB.del('adressen', k); adressen = adressen.filter(x => x.key !== k); renderInst(); }
});
$('#addadr').addEventListener('click', () => addrSheet({key: '', label: '', naam: ''}, true));
$('#trash').addEventListener('click', async e => {
  const id = e.target.closest('[data-restore]')?.dataset.restore; if (!id) return;
  const r = rides.find(x => x.id === id); if (r) { await storeRide({...r, deleted: false}); toast('Rit teruggezet'); render(); }
});
window.addEventListener('scroll', () => $('#hdr').classList.toggle('scrolled', scrollY > 4), {passive: true});

/* ------------------------------------------------------------------ synchronisatie (Google Sheets via Apps Script) */
let syncing = false, syncT, backoff = 0;
function syncText() {
  const dirty = rides.filter(r => r.dirty).length + (veh.dirty ? 1 : 0);
  if (!cfg.url) return 'Alleen op telefoon';
  if (syncing) return 'Synchroniseren…';
  if (!navigator.onLine) return dirty ? `Offline · ${dirty} wacht` : 'Offline';
  if (cfg.lastErr && dirty) return `Sync-fout · ${dirty} wacht`;
  if (dirty) return `${dirty} wacht op sync`;
  return cfg.lastOk ? 'Gesynct ' + timeNL(cfg.lastOk).split(' ')[1] : 'Klaar';
}
function setSyncChip() {
  const dirty = rides.filter(r => r.dirty).length + (veh.dirty ? 1 : 0);
  const c = $('#sync');
  c.className = syncing ? 'busy' : !cfg.url ? 'wait' : (cfg.lastErr && dirty) ? 'err' : dirty ? 'wait' : 'ok';
  c.querySelector('span').textContent = syncText();
}
function scheduleSync(ms = 1500) { clearTimeout(syncT); syncT = setTimeout(() => sync(), ms); setSyncChip(); }
const strip = r => { const {dirty, ...x} = r; return x; };

async function sync(manual) {
  if (syncing) return;
  if (!cfg.url || !cfg.token) { setSyncChip(); if (manual) toast('Stel eerst de web-app-URL en sleutel in'); return; }
  if (!navigator.onLine) { setSyncChip(); if (manual) toast('Geen verbinding – ritten staan veilig op je telefoon'); return; }
  syncing = true; setSyncChip();
  try {
    const dirty = rides.filter(r => r.dirty);
    const sent = new Map(dirty.map(r => [r.id, r.updated]));
    const vehSent = veh.dirty ? veh.updated : null;
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 45000);
    const res = await fetch(cfg.url, {method: 'POST', headers: {'Content-Type': 'text/plain;charset=utf-8'}, signal: ctl.signal,
      body: JSON.stringify({token: cfg.token, action: 'sync', device: cfg.device, since: cfg.lastSync || '', changes: dirty.map(strip), veh: veh.dirty ? strip(veh) : null})});
    clearTimeout(to);
    const txt = await res.text(); let j;
    try { j = JSON.parse(txt); } catch { throw new Error(/<html/i.test(txt) ? 'Web-app niet bereikbaar. Staat toegang op "Iedereen"?' : 'Onverwacht antwoord van Google'); }
    if (!j.ok) throw new Error(j.error || 'Onbekende fout');
    // verse kopie uit opslag: wijzigingen tijdens de sync blijven 'dirty'
    const fresh = new Map((await DB.all('rides')).map(r => [r.id, r]));
    const upd = [];
    for (const [id, u] of sent) { const r = fresh.get(id); if (r && r.updated === u) { r.dirty = 0; upd.push(r); } }
    for (const s of (j.rides || [])) {
      const l = fresh.get(s.id);
      if (!l || (!l.dirty && s.updated > l.updated)) { const m = {...s, dirty: 0}; upd.push(m); fresh.set(s.id, m); }
    }
    if (upd.length) await DB.putMany('rides', upd);
    rides = [...fresh.values()];
    if (j.veh && j.veh.updated && (!veh.updated || (j.veh.updated > veh.updated && !veh.dirty))) { veh = {...j.veh, dirty: 0}; await setKV('veh', veh); }
    else if (vehSent && veh.updated === vehSent) { veh.dirty = 0; await setKV('veh', veh); }
    cfg.lastSync = j.serverTime; cfg.lastOk = now(); cfg.lastErr = ''; await setKV('cfg', cfg);
    backoff = 0;
    if (manual) toast('Gesynchroniseerd' + (j.count != null ? ` · ${j.count} ritten in je sheet` : ''));
  } catch (e) {
    cfg.lastErr = e.name === 'AbortError' ? 'Time-out: geen antwoord van Google' : (e.message === 'Failed to fetch' ? 'Geen verbinding met Google' : e.message);
    await setKV('cfg', cfg).catch(() => {});
    backoff = Math.min((backoff || 15000) * 2, 600000); clearTimeout(syncT); syncT = setTimeout(() => sync(), backoff);
    if (manual) toast('Sync mislukt: ' + cfg.lastErr, 4000);
  } finally { syncing = false; render(); }
}
$('#sync').addEventListener('click', () => cfg.url ? sync(true) : go('inst'));
$('#snow').addEventListener('click', () => sync(true));
$('#ssave').addEventListener('click', async () => {
  const url = $('#su').value.trim(), token = $('#st').value.trim();
  if (!/^https:\/\/script\.google(usercontent)?\.com\//.test(url)) { toast('Plak de volledige web-app-URL (begint met https://script.google.com/)', 4000); return; }
  if (!token) { toast('Vul de sleutel in'); return; }
  const changed = url !== cfg.url;
  cfg.url = url; cfg.token = token; if (changed) { cfg.lastSync = ''; rides.forEach(r => { r.dirty = 1; }); await DB.putMany('rides', rides); if (veh.updated) veh.dirty = 1; } // nieuwe sheet: alles opnieuw versturen
  await setKV('cfg', cfg); toast('Verbinding testen…');
  await sync(true);
});
window.addEventListener('online', () => { backoff = 0; scheduleSync(500); });
window.addEventListener('offline', setSyncChip);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') scheduleSync(300); });
setInterval(() => { if (navigator.onLine && (rides.some(r => r.dirty) || veh.dirty)) sync(); }, 120000);
setInterval(() => { if (navigator.onLine && cfg.url && !syncing && document.visibilityState === 'visible') sync(); }, 600000);

/* ------------------------------------------------------------------ back-up */
async function share(file) {
  if (navigator.canShare?.({files: [file]})) { try { await navigator.share({files: [file], title: file.name}); return true; } catch (e) { if (e.name === 'AbortError') return false; } }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000); return true;
}
$('#bdl').addEventListener('click', async () => {
  const data = {app: 'rittenregistratie', versie: VERSION, gemaakt: now(), voertuig: strip(veh), ritten: rides.map(strip), adressen};
  const f = new File([JSON.stringify(data, null, 1)], `ritten-backup-${today()}.json`, {type: 'application/json'});
  if (await share(f)) { cfg.lastBackup = now(); await setKV('cfg', cfg); render(); }
});
$('#bimp').addEventListener('click', () => $('#bfile').click());
$('#bfile').addEventListener('change', async e => {
  const file = e.target.files[0]; e.target.value = ''; if (!file) return;
  try {
    const j = JSON.parse(await file.text());
    if (!Array.isArray(j.ritten)) throw new Error('Geen back-up van deze app');
    const cur = new Map(rides.map(r => [r.id, r])); const upd = [];
    for (const r of j.ritten) { const l = cur.get(r.id); if (r.id && r.datum && (!l || r.updated > l.updated)) { const m = {...r, dirty: 1}; upd.push(m); cur.set(r.id, m); } }
    if (upd.length) await DB.putMany('rides', upd);
    rides = [...cur.values()];
    for (const a of (j.adressen || [])) if (a.key && !adressen.find(x => x.key === a.key)) { await DB.put('adressen', a); adressen.push(a); }
    if (j.voertuig?.updated && (!veh.updated || j.voertuig.updated > veh.updated)) { veh = {...j.voertuig, dirty: 1}; await setKV('veh', veh); }
    toast(`${upd.length} ritten teruggezet of bijgewerkt`); render(); scheduleSync(500);
  } catch (err) { toast('Terugzetten mislukt: ' + err.message, 4000); }
});

/* ------------------------------------------------------------------ export: CSV en PDF */
function periodRows() { const all = sorted(); return {all, nr: numbers(all), warn: checks(all), rows: all.filter(r => +r.datum.slice(0, 4) === lYear && (!lMonth || +r.datum.slice(5, 7) === lMonth))}; }
const fname = ext => `ritten-${(veh.kenteken || 'auto').replace(/[^A-Za-z0-9-]/g, '')}-${lYear}${lMonth ? '-' + pad(lMonth) : ''}.${ext}`;
$('#csv').addEventListener('click', () => {
  const {nr, rows} = periodRows();
  const q = s => { s = String(s ?? ''); return /[;"\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const lines = [['Merk', veh.merk], ['Type', veh.type], ['Kenteken', veh.kenteken], ['Bestuurder', veh.bestuurder],
    ['Gebruiksperiode', (veh.van ? fdate(veh.van) : '?') + ' t/m ' + (veh.tot ? fdate(veh.tot) : 'heden')], ['Periode', (lMonth ? MN[lMonth - 1] + ' ' : '') + lYear], [],
    ['Ritnr', 'Datum', 'Beginstand', 'Eindstand', 'Kilometers', 'Vertrekadres', 'Aankomstadres', 'Soort rit', 'Bezochte relatie / doel', 'Afwijkende route'],
    ...rows.map(r => [nr[r.id], fdate(r.datum), r.begin, r.eind, r.eind - r.begin, r.van, r.naar, SL[r.soort], r.relatie, r.route])];
  share(new File(['﻿' + lines.map(l => l.map(q).join(';')).join('\r\n')], fname('csv'), {type: 'text/csv'}));
});
const loadJs = src => new Promise((ok, no) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => no(new Error('kon PDF-module niet laden')); document.head.appendChild(s); });
$('#pdf').addEventListener('click', async () => {
  const btn = $('#pdf'); btn.disabled = true;
  try {
    if (!window.jspdf) { for (const u of JSPDF) await loadJs(u); }
    const {jsPDF} = window.jspdf;
    const {all, nr, warn, rows} = periodRows();
    const zk = kmOf(rows, 'zakelijk'), wk = kmOf(rows, 'woonwerk'), pk = kmOf(rows, 'prive');
    const pcum = kmOf(all.filter(r => +r.datum.slice(0, 4) === lYear && (!lMonth || +r.datum.slice(5, 7) <= lMonth)), 'prive');
    const nw = rows.filter(r => warn[r.id]).length, per = (lMonth ? MN[lMonth - 1] + ' ' : '') + lYear;
    const pe = n => 'EUR ' + n.toFixed(2).replace('.', ',');
    const doc = new jsPDF({orientation: 'landscape', unit: 'mm', format: 'a4'});
    const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight();
    doc.setFont('helvetica', 'bold'); doc.setFontSize(18); doc.setTextColor(16); doc.text('Rittenregistratie ' + per, 14, 17);
    const col = (arr, x) => arr.forEach(([k, v], i) => { doc.setFontSize(9); doc.setTextColor(110); doc.setFont('helvetica', 'normal'); doc.text(k, x, 26 + i * 5); doc.setTextColor(16); doc.setFont('helvetica', 'bold'); doc.text(String(v), x + 32, 26 + i * 5); });
    col([['Voertuig', [veh.merk, veh.type].filter(Boolean).join(' ') || '-'], ['Kenteken', veh.kenteken || '-'], ['Soort auto', isZaak() ? 'Auto van de zaak' : 'Privéauto'], ['Bestuurder', veh.bestuurder || '-'], ['Gebruiksperiode', (veh.van ? fdate(veh.van) : '?') + ' t/m ' + (veh.tot ? fdate(veh.tot) : 'heden')]], 14);
    col([['Ritten', String(rows.length)], ['Km zakelijk', nf.format(zk)], ['Km woon-werk', nf.format(wk)], ['Km privé', nf.format(pk)], ['Km totaal', nf.format(zk + wk + pk)]], 112);
    col([['Km-vergoeding', pe((zk + wk) * rate())], ['Tarief', pe(rate()) + ' per km'], ['Privé-km t/m ' + (lMonth ? MN[lMonth - 1] : lYear), nf.format(pcum) + ' van 500'], ['Status', !rows.length ? 'Geen ritten' : nw ? nw + ' melding(en): niet sluitend' : 'Sluitend']], 182);
    doc.autoTable({startY: 54, head: [['Ritnr', 'Datum', 'Begin', 'Eind', 'Km', 'Van', 'Naar', 'Soort', 'Relatie / doel', 'Afwijkende route']],
      body: rows.map(r => [nr[r.id], fdate(r.datum), nf.format(r.begin), nf.format(r.eind), nf.format(r.eind - r.begin), r.van, r.naar, SL[r.soort], (r.relatie || '') + (warn[r.id] ? '\n! ' + warn[r.id] : ''), r.route || '']),
      styles: {font: 'helvetica', fontSize: 8, cellPadding: 1.6, textColor: 16, lineColor: 220, lineWidth: {bottom: 0.2}},
      headStyles: {fillColor: [16, 20, 24], textColor: 255, fontStyle: 'bold'},
      columnStyles: {0: {cellWidth: 23, fontStyle: 'bold'}, 1: {cellWidth: 19}, 2: {halign: 'right', cellWidth: 16}, 3: {halign: 'right', cellWidth: 16}, 4: {halign: 'right', cellWidth: 12}, 7: {cellWidth: 19}},
      margin: {left: 14, right: 14, bottom: 18},
      didParseCell: d => { if (d.section === 'body' && d.column.index === 7 && d.cell.raw === 'Privé') d.cell.styles.fillColor = [255, 216, 74]; }});
    if (!rows.length) { doc.setFontSize(10); doc.setTextColor(16); doc.text('Geen ritten in deze periode.', 14, 66); }
    const n = doc.internal.getNumberOfPages();
    for (let i = 1; i <= n; i++) { doc.setPage(i); doc.setFontSize(8); doc.setFont('helvetica', 'normal'); doc.setTextColor(90); doc.text('Handtekening bestuurder: ______________________________', 14, H - 8); doc.text(`Pagina ${i} van ${n}`, W - 14, H - 8, {align: 'right'}); }
    doc.setPage(n); doc.setFontSize(7); doc.text('Gemaakt op ' + fdate(today()), 14, H - 4);
    await share(new File([doc.output('blob')], fname('pdf'), {type: 'application/pdf'}));
  } catch (e) { toast('PDF maken mislukt: ' + e.message + (navigator.onLine ? '' : ' (open de app één keer met internet)'), 4500); }
  finally { btn.disabled = false; }
});

/* ------------------------------------------------------------------ render & start */
function render() {
  setSyncChip();
  if (view === 'ritten') renderList();
  if (view === 'over') renderOver();
  if (view === 'inst') renderInst();
  if (view === 'rit') renderQuick();
}

(async function start() {
  try {
    [rides, adressen] = await Promise.all([DB.all('rides'), DB.all('adressen')]);
    veh = await getKV('veh', {}); cfg = await getKV('cfg', {});
    if (!cfg.device) { cfg.device = 'tel-' + uid().slice(0, 8); await setKV('cfg', cfg); }
    if (navigator.storage?.persist) { cfg.persisted = await navigator.storage.persisted() || await navigator.storage.persist(); }
    const d = await getKV('draft', null);
    if (d && Object.values(d).some(v => v && v !== d.soort)) {
      if (d.editId && rides.find(r => r.id === d.editId)) { editId = d.editId; $('#save').textContent = 'Wijziging opslaan'; }
      Object.entries(F).forEach(([k, el]) => { el.value = d[k] ?? ''; }); setSoort(d.soort || 'zakelijk'); kmPreview();
      $('#draft').textContent = 'Je concept is teruggezet.';
    } else prefillNew();
    go('rit');
    if (!cfg.url && live().length >= 5 && !cfg.nagged) { cfg.nagged = 1; setKV('cfg', cfg); toast('Tip: stel synchronisatie in via Instellingen', 4000); }
    scheduleSync(1000);
  } catch (e) {
    document.querySelector('main').innerHTML = `<div class="status bad">De opslag op deze telefoon kan niet worden geopend (${esc(e.message || e)}). Gebruik je privé-navigatie? Open de app dan in een normaal venster.</div>`;
  }
})();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').then(reg => {
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w?.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) toast('Nieuwe versie geïnstalleerd – start de app opnieuw', 5000); });
    });
  }).catch(() => {});
}
