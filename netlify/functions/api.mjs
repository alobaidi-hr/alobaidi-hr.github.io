/**
 * L-O HR — Job Descriptions, KPIs & Performance · API (Netlify Function + Netlify Blobs)
 * Prepared by HR Manager Aws Firas Al-Shalal — إعداد مدير الموارد البشرية أوس فراس الشلال
 */
import { getStore } from '@netlify/blobs';
import crypto from 'node:crypto';
import PUB from '../../data/seed.public.json' with { type: 'json' };
import MIGRATIONS from '../../data/migrations.json' with { type: 'json' };
let ENC = null;
async function loadEnc() { if (ENC) return ENC; for (const u of ['https://alobaidi-hr.github.io/data/seed.enc.json', 'https://raw.githubusercontent.com/alobaidi-hr/alobaidi-hr.github.io/main/data/seed.enc.json']) { try { const r = await fetch(u); if (r.ok) { ENC = await r.json(); return ENC; } } catch {} } err('seed_unavailable', 'تعذّر تحميل ملف البيانات المشفّر'); }

const SESSION_MS = 8 * 60 * 60 * 1000;
const MAX_FAILS = 6;
const RATES = [['ضعيف', 'Weak'], ['متوسط', 'Average'], ['جيد', 'Good'], ['ممتاز', 'Excellent']];
const TYPES = { annual: 1, mid: 1, quarter: 1, probation: 1 };
const STATUSES = ['new', 'printed', 'sent', 'signed'];

const store = () => getStore({ name: 'lo-hr', consistency: 'strong' });
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
const ok = (o = {}) => Response.json({ ok: true, ...o }, { headers: CORS });
const fail = (error, message) => Response.json({ ok: false, error, message }, { headers: CORS });
class ApiError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const err = (code, msg) => { throw new ApiError(code, msg); };
const now = () => new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Baghdad' });
const lower = (s) => String(s || '').trim().toLowerCase();

async function getJSON(key, def) { const v = await store().get(key, { type: 'json' }); return v == null ? def : v; }
async function setJSON(key, val) { await store().setJSON(key, val); }

/* ---------- data: public part in the repository, employee data encrypted until HR unlocks it ---------- */
let SEED = null, JOBS = {}, BASE = null;
/* HR edits (jobs, KPIs, employees, departments, criteria) are stored apart from the original data and applied on top */
function applyEdits(B, ed) {
  const merge = (list, key, map) => {
    map = map || {}; const out = list.map((x) => (Object.prototype.hasOwnProperty.call(map, key(x)) ? map[key(x)] : x)).filter(Boolean);
    const have = new Set(list.map(key)); for (const [k, v] of Object.entries(map)) if (v && !have.has(k)) out.push(v);
    return out;
  };
  return { ...B, jobs: merge(B.jobs, (j) => j.code, ed.jobs), emps: merge(B.emps, (e) => e[0], ed.emps),
    depts: merge(B.depts, (d) => String(d.no), ed.depts).sort((a, b) => a.no - b.no), crit: ed.crit || B.crit, profiles: ed.profiles || {}, orgs: ed.orgs || { companies: [], brands: [] }, jobMap: ed.jobMap || {}, erpTitles: ed.erpTitles || null };
}
async function loadData(required = true) {
  if (!BASE) { const d = await getJSON('data', null); if (d) BASE = { ...PUB, ...d }; }
  if (!BASE) { SEED = null; if (required) err('locked_data', 'بيانات النظام بانتظار التفعيل من مدير الموارد البشرية.'); return null; }
  let ed = await getJSON('edits', {});
  if (MIGRATIONS.some((m) => !(ed.applied || []).includes(m.id))) { ed = runMigrations(BASE, ed); await setJSON('edits', ed); }
  SEED = applyEdits(BASE, ed); JOBS = Object.fromEntries(SEED.jobs.map((j) => [j.code, j]));
  return SEED;
}
/* one-time data changes requested by HR, applied on top of the live edits (never twice) */
function runMigrations(B, ed) {
  ed = { ...ed, applied: [...(ed.applied || [])] };
  for (const m of MIGRATIONS) {
    if (ed.applied.includes(m.id)) continue;
    if (m.ops.some((o) => o.op === 'orgChart' || o.op === 'orgPairs' || o.op === 'enc') && !process.env.ORG_DATA_KEY) continue;
    const cur = () => applyEdits(B, ed), jobOf = (c) => cur().jobs.find((j) => j.code === c);
    const putJob = (j) => { ed.jobs = { ...(ed.jobs || {}), [j.code]: j }; };
    const putEmp = (e) => { ed.emps = { ...(ed.emps || {}), [e[0]]: e }; };
    /* 'enc' carries ops that name people: decrypted here, applied like the rest */
    for (const o of m.ops.flatMap((x) => (x.op === 'enc' ? decryptOrg(x.enc) : [x]))) {
      if (o.op === 'addJob' && !jobOf(o.job.code)) putJob(cleanJob(o.job));
      else if (o.op === 'jobReportsTo') for (const c of o.codes) { const j = jobOf(c); if (j) putJob({ ...j, b: { ...j.b, ov: { ...j.b.ov, 'Reports To': o.value } } }); }
      else if (o.op === 'orgPairs') { ed = applyOrgPairs(cur(), ed, decryptOrg(o.enc), m.by, m.id); }
      else if (o.op === 'orgChart') { const prev = ed.orgReport || {}, r = applyOrgChart(cur(), ed, decryptOrg(o.enc), m.by); ed = r.ed; ed.orgReport = { ...r.report, manual: prev.manual || [], id: m.id, at: now() }; }
      else if (o.op === 'jobPatch') { const j = jobOf(o.code); if (j) putJob(cleanJob({ ...j, b: { ...j.b, ...o.b, ov: { ...j.b.ov, ...(o.b.ov || {}) } } })); }
      else if (o.op === 'jobText') { const j = jobOf(o.code); if (j) putJob({ ...j, b: { ...j.b, duties: j.b.duties.map((p) => p.map((t) => String(t).split(o.from).join(o.to))) } }); }
      else if (o.op === 'moveEmp') {
        const e = cur().emps.find((x) => x[1] === o.name); if (!e || e[2] === o.to || !jobOf(o.to)) continue;
        const from = e[2], fd = (jobOf(from) || {}).dept; putEmp([e[0], e[1], o.to, e[3], e[4], e[5], e[6]]);
        const pf = { ...((ed.profiles || {})[e[0]] || {}) }; pf.history = [...(pf.history || []), { d: now(), t: 'move', from, to: o.to, fd, td: jobOf(o.to).dept, by: m.by }].slice(-50);
        ed.profiles = { ...(ed.profiles || {}), [e[0]]: pf };
      } else if (o.op === 'empRep') for (const e of cur().emps) { if (o.codes.includes(e[2])) putEmp([e[0], e[1], e[2], e[3], e[4], o.rep, o.rep_ar]); }
      else if (o.op === 'renumberEmp') {
        const all = cur().emps, e = all.find((x) => x[0] === o.from); if (!e || all.some((x) => x[0] === o.to)) continue;
        ed.emps = { ...(ed.emps || {}), [o.to]: [o.to, ...e.slice(1)] }; if (B.emps.some((x) => x[0] === o.from)) ed.emps[o.from] = null; else delete ed.emps[o.from];
        const pf = { ...((ed.profiles || {})[o.from] || {}) }; pf.history = [...(pf.history || []), { d: now(), t: 'renumber', from: o.from, to: o.to, by: m.by }].slice(-50);
        ed.profiles = { ...(ed.profiles || {}), [o.to]: pf }; delete ed.profiles[o.from];
        for (const [k, v] of Object.entries(ed.profiles)) if (v && v.mgrId === o.from) ed.profiles[k] = { ...v, mgrId: o.to };
      }
      else if (o.op === 'deptSet') { const d = cur().depts.find((x) => x.no === o.no); if (d) { const f = {}; for (const k of ['head', 'head_ar', 'rep', 'rep_ar']) if (o[k] !== undefined) f[k] = String(o[k]); ed.depts = { ...(ed.depts || {}), [String(o.no)]: { ...d, ...f } }; } }
      else if (o.op === 'empOrg') {
        /* reporting line and title for one employee; the manager is an employee (mgrId) or a name only (mgr) */
        const all = cur().emps, e = all.find((x) => x[0] === o.id); if (!e) continue; const me = o.mgrId ? all.find((x) => x[0] === o.mgrId) : null;
        const pf = { ...((ed.profiles || {})[e[0]] || {}) }, was = pf.mgr || e[5] || '';
        if (o.title !== undefined) pf.title = String(o.title); if (o.unit !== undefined) pf.unit = String(o.unit);
        if (me) { pf.mgrId = me[0]; pf.mgr = me[1]; delete pf.mgr_ar; } else if (o.mgr) { delete pf.mgrId; pf.mgr = String(o.mgr); if (o.mgr_ar) pf.mgr_ar = String(o.mgr_ar); else delete pf.mgr_ar; }
        pf.org = 'manual'; pf.history = [...(pf.history || []), { d: now(), t: 'org', fd: empDeptOf(cur(), e, pf), td: empDeptOf(cur(), e, pf), unit: pf.unit || '', from: was, to: pf.mgr || '', by: m.by }].slice(-50);
        ed.profiles = { ...(ed.profiles || {}), [e[0]]: pf };
        if (pf.mgr) putEmp([e[0], e[1], e[2], e[3], e[4], pf.mgr, pf.mgr_ar || pf.mgr]);
      }
      else if (o.op === 'deptHead') { const d = cur().depts.find((x) => x.no === o.no); if (d) ed.depts = { ...(ed.depts || {}), [String(o.no)]: { ...d, head: o.head, head_ar: o.head_ar } }; }
    }
    ed.applied.push(m.id);
  }
  return ed;
}
/* org-chart placements are personal data: they travel encrypted, the key lives only in the function's environment */
function decryptOrg(enc) {
  const key = Buffer.from(process.env.ORG_DATA_KEY || '', 'base64'); if (key.length !== 32) throw new Error('ORG_DATA_KEY');
  const dc = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(enc.iv, 'base64')); dc.setAuthTag(Buffer.from(enc.tag, 'base64'));
  return JSON.parse(Buffer.concat([dc.update(Buffer.from(enc.data, 'base64')), dc.final()]).toString('utf8'));
}
/* names written differently in different files: one spelling for matching only */
const NAME_ALIAS = { mohamed: 'mohammed', muhammad: 'mohammed', mohammad: 'mohammed', mohamad: 'mohammed', mohammd: 'mohammed', abdulah: 'abdullah', abdalla: 'abdullah', abdallah: 'abdullah', abdulla: 'abdullah',
  hassan: 'hasan', ahmad: 'ahmed', hussein: 'hussain', husain: 'hussain', hussin: 'hussain', husein: 'hussain', yousef: 'yousif', yusuf: 'yousif', yosif: 'yousif', khaled: 'khalid', omer: 'omar', satar: 'star', sattar: 'star',
  qader: 'qadir', kader: 'qadir', sleman: 'sulaiman', suleiman: 'sulaiman', mahmood: 'mahmoud', mahmod: 'mahmoud', ibraheem: 'ibrahim', ismaeel: 'ismail', esmail: 'ismail', rasheed: 'rashid', hameed: 'hamid', majeed: 'majid', saeed: 'said', saed: 'said', sadek: 'sadiq', sadeq: 'sadiq', noori: 'nouri' };
function nameKey(n) {
  let t = String(n || '').toLowerCase().replace(/[^a-z\u0600-\u06ff ]+/g, ' ').split(/\s+/).filter(Boolean);
  const out = []; for (let i = 0; i < t.length; i++) { let w = t[i];
    if ((w === 'abdul' || w === 'abd' || w === 'al' || w === 'el') && t[i + 1]) { w = (w === 'abd' ? 'abdul' : w) + t[++i]; }
    w = w.replace(/^al(?=[a-z]{3,})/, ''); out.push(NAME_ALIAS[w] || w); }
  return out;
}
function nameScore(a, b) {
  if (!a.length || !b.length) return 0; if (a.join(' ') === b.join(' ')) return 100;
  if (a[0] !== b[0]) return 0;
  const [sh, lg] = a.length <= b.length ? [a, b] : [b, a]; let j = 0;
  for (const w of lg) if (j < sh.length && w === sh[j]) j++;          /* the shorter name, in order, inside the longer */
  if (j === sh.length) return sh.length >= 3 ? 92 : 85;
  let k = 0; while (k < sh.length && a[k] === b[k]) k++;                /* same first three names, different tail */
  return k >= 3 ? 80 : 0;
}
/* second pass: spellings of the same Arabic name in Latin letters (Galoob/Chaloob, Isaa/Esaa, Ameer/Amir) */
function soundKey(w) {
  w = String(w || '').toLowerCase().replace(/^al(?=[a-z]{3,})/, '');
  w = w.replace(/ph/g, 'f').replace(/kh/g, 'x').replace(/gh/g, 'g').replace(/sh/g, '$').replace(/ch/g, 'g').replace(/dh|th|z/g, 'z').replace(/[qkjc]/g, 'g').replace(/v/g, 'f').replace(/w/g, 'u');
  w = w.replace(/h$/, '').replace(/[aeiouy]/g, '').replace(/(.)\1+/g, '$1');
  return w;
}
function lev1(a, b) { if (a === b) return true; if (Math.abs(a.length - b.length) > 1) return false; let i = 0, j = 0, d = 0;
  while (i < a.length && j < b.length) { if (a[i] === b[j]) { i++; j++; continue; } if (++d > 1) return false; if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; } }
  return d + (a.length - i) + (b.length - j) <= 1; }
/* names that sound alike in Latin letters but are different names */
const DISTINCT = new Set(['mohammed', 'mahmoud', 'ahmed', 'hamid', 'hamad', 'hammoud', 'amer', 'amir', 'omar', 'emad', 'imad', 'hadi', 'hady', 'saad', 'saud', 'said', 'sayed', 'ali', 'alaa', 'adel', 'adil', 'khalid', 'khalil', 'karim', 'kareem', 'nadhim', 'nazim', 'hasan', 'hussain', 'hassanein', 'mohanad', 'musa', 'nouri']);
const SAME = { muhaned: 'mohanad', mohaned: 'mohanad', muhanad: 'mohanad', muhannad: 'mohanad', mohannad: 'mohanad', ameer: 'amir', emad: 'imad', adil: 'adel', kareem: 'karim', hady: 'hadi', nazim: 'nadhim', sayed: 'said' };
const soundEq = (x, y) => { const cx = SAME[x] || x, cy = SAME[y] || y; if (cx === cy) return true; if (DISTINCT.has(cx) && DISTINCT.has(cy)) return false;
  const a = soundKey(x), b = soundKey(y); return a === b || (Math.min(a.length, b.length) >= 3 && lev1(a, b)); };
function soundMatch(ka, kb) { /* first two names agree by sound */
  if (ka.length < 2 || kb.length < 2) return false;
  if (!(soundEq(ka[0], kb[0]) && soundEq(ka[1], kb[1]))) return false;
  if (ka.length >= 3 && kb.length >= 3) return ka.slice(2).some((x) => kb.slice(2).some((y) => soundEq(x, y))); /* both give a third name: one of them must agree too */
  return true;
}
/* place each person of the chart on the matching employee; unclear names are reported, never guessed */
function applyOrgChart(D, ed, people, by) {
  ed = { ...ed, emps: { ...(ed.emps || {}) }, profiles: { ...(ed.profiles || {}) } };
  const emps = D.emps.map((e) => ({ e, k: nameKey(e[1]) })), used = new Set(), report = { matched: [], unmatched: [], ambiguous: [], notInChart: [] }, left = [];
  /* placements HR made by hand are kept: those employees are not offered to the chart again */
  for (const x of emps) { const pf = ed.profiles[x.e[0]]; if (pf && pf.org === 'manual') used.add(x.e[0]); }
  const place = (p, e, s) => {
    used.add(e[0]);
    const pf = { ...(ed.profiles[e[0]] || {}) }, from = empDeptOf(D, e, pf);
    Object.assign(pf, { dept: p.d, unit: p.u, unit_en: p.ue, title: p.t, mgr: p.m, lead: !!p.l, org: 'chart' });
    if (from !== p.d) pf.history = [...(pf.history || []), { d: now(), t: 'org', fd: from, td: p.d, unit: p.u, by }].slice(-50);
    ed.profiles[e[0]] = pf;
    if (p.m) { const mp = people.find((x) => x.n === p.m); ed.emps[e[0]] = [e[0], e[1], e[2], e[3], e[4], p.m + (mp ? ' — ' + mp.t : ''), p.m + (mp ? ' — ' + mp.t : '')]; }
    report.matched.push({ n: p.n, id: e[0], name: e[1], d: p.d, u: p.u, s });
  };
  const city = (e) => String((e[3] || '') + ' ' + (e[4] || '')).toLowerCase();
  const CITY = { Baghdad: /baghdad|\u0628\u063a\u062f\u0627\u062f|hq/, Erbil: /erbil|\u0623\u0631\u0628\u064a\u0644|\u0627\u0631\u0628\u064a\u0644/, Mosul: /mosul|\u0645\u0648\u0635\u0644/ };
  for (const p of people) {
    const k = nameKey(p.n); let c = emps.map((x) => ({ ...x, s: nameScore(k, x.k) })).filter((x) => x.s > 0 && !used.has(x.e[0]));
    const best = Math.max(0, ...c.map((x) => x.s)); c = c.filter((x) => x.s === best);
    if (c.length > 1 && p.c && CITY[p.c]) { const cc = c.filter((x) => CITY[p.c].test(city(x.e))); if (cc.length) c = cc; }
    if (!c.length) { left.push(p); continue; }
    if (c.length > 1) { report.ambiguous.push({ n: p.n, t: p.t, d: p.d, u: p.u, ids: c.map((x) => x.e[0]) }); continue; }
    place(p, c[0].e, best);
  }
  /* second pass by sound: a match only when it is the one employee for that person AND the one person for that employee */
  const cand = left.map((p) => { const k = nameKey(p.n); let c = emps.filter((x) => !used.has(x.e[0]) && soundMatch(k, x.k));
    if (c.length > 1 && p.c && CITY[p.c]) { const cc = c.filter((x) => CITY[p.c].test(city(x.e))); if (cc.length) c = cc; } return { p, c }; });
  for (const { p, c } of cand) {
    if (c.length === 1 && cand.filter((o) => o.c.some((x) => x.e[0] === c[0].e[0])).length === 1 && !used.has(c[0].e[0])) { place(p, c[0].e, 70); continue; }
    if (c.length > 1) report.ambiguous.push({ n: p.n, t: p.t, d: p.d, u: p.u, ids: c.map((x) => x.e[0]) });
    else if (c.length === 1) report.ambiguous.push({ n: p.n, t: p.t, d: p.d, u: p.u, ids: [c[0].e[0]] });
    else report.unmatched.push({ n: p.n, t: p.t, d: p.d, u: p.u });
  }
  for (const x of emps) if (!used.has(x.e[0])) report.notInChart.push({ id: x.e[0], name: x.e[1] });
  report.notInChart = report.notInChart.filter((x) => !(ed.profiles[x.id] && ed.profiles[x.id].org === 'manual'));
  return { ed, report };
}
/* names HR decided by hand (spellings too far apart for the machine): chart name -> employee number */
function applyOrgPairs(D, ed, pairs, by, mid) {
  const src = MIGRATIONS.find((m) => m.ops.some((o) => o.op === 'orgChart'));
  const people = decryptOrg(src.ops.find((o) => o.op === 'orgChart').enc);
  ed = { ...ed, emps: { ...(ed.emps || {}) }, profiles: { ...(ed.profiles || {}) } };
  const R = ed.orgReport = { ...(ed.orgReport || { matched: [], unmatched: [], ambiguous: [], notInChart: [] }) };
  for (const { n, id } of pairs) {
    const p = people.find((x) => x.n === n), e = D.emps.find((x) => x[0] === id); if (!p || !e) continue;
    const pf = { ...(ed.profiles[e[0]] || {}) }; if (pf.org === 'manual') continue;
    const from = empDeptOf(D, e, pf);
    Object.assign(pf, { dept: p.d, unit: p.u, unit_en: p.ue, title: p.t, mgr: p.m, lead: !!p.l, org: 'chart' });
    if (from !== p.d) pf.history = [...(pf.history || []), { d: now(), t: 'org', fd: from, td: p.d, unit: p.u, by }].slice(-50);
    ed.profiles[e[0]] = pf;
    if (p.m) { const mp = people.find((x) => x.n === p.m); ed.emps[e[0]] = [e[0], e[1], e[2], e[3], e[4], p.m + (mp ? ' — ' + mp.t : ''), p.m + (mp ? ' — ' + mp.t : '')]; }
    R.unmatched = (R.unmatched || []).filter((x) => x.n !== n); R.ambiguous = (R.ambiguous || []).filter((x) => x.n !== n);
    R.notInChart = (R.notInChart || []).filter((x) => x.id !== id);
    R.matched = (R.matched || []).filter((x) => x.id !== id).concat([{ n, id, name: e[1], d: p.d, u: p.u, s: 'hr', by }]);
  }
  R.pairs = mid; R.at = now();
  return ed;
}
const empDeptOf = (D, e, pf) => (pf && pf.dept ? Number(pf.dept) : ((D.jobs.find((j) => j.code === e[2]) || {}).dept || 0));
function decrypt(pass) {
  const key = crypto.scryptSync(String(pass), Buffer.from(ENC.salt, 'base64'), 32, { N: 16384, r: 8, p: 1 });
  const buf = Buffer.from(ENC.data, 'base64'), tag = buf.subarray(buf.length - 16), body = buf.subarray(0, buf.length - 16);
  const dc = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ENC.iv, 'base64')); dc.setAuthTag(tag);
  return JSON.parse(Buffer.concat([dc.update(body), dc.final()]).toString('utf8'));
}
function cleanJob(j) {
  const s = (v, n = 2000) => String(v == null ? '' : v).trim().slice(0, n), b = j.b || {};
  const pair = (p, n) => [s(p && p[0], n), s(p && p[1], n)];
  const list = (l) => (Array.isArray(l) ? l : []).map((p) => pair(p, 600)).filter((p) => p[0] || p[1]).slice(0, 40);
  const kpis = (Array.isArray(b.kpis) ? b.kpis : []).map((k) => ({ en: s(k.en, 300), ar: s(k.ar, 300), t_en: s(k.t_en, 300), t_ar: s(k.t_ar, 300), m_en: s(k.m_en, 300), m_ar: s(k.m_ar, 300), f_en: s(k.f_en, 60), f_ar: s(k.f_ar, 60), w: Math.round(Number(k.w) * 100) / 100 || 0 })).filter((k) => k.en || k.ar);
  const q = b.qual || {}, o = b.ov || {};
  return { code: s(j.code, 20).toUpperCase(), dept: Number(j.dept), en: s(j.en, 150), ar: s(j.ar, 150),
    b: { purpose: pair(b.purpose, 1500), duties: list(b.duties), kpis,
      qual: { Education: pair(q.Education, 600), Experience: pair(q.Experience, 600), Languages: pair(q.Languages, 600) },
      tech: list(b.tech), beh: list(b.beh), auth: list(b.auth),
      ov: { 'Reports To': pair(o['Reports To'], 200), Grade: [s((o.Grade || [])[0], 200)], Branches: [s((o.Branches || [])[0], 200)], Headcount: [s((o.Headcount || [])[0], 20)], 'Employment Type': [s((o['Employment Type'] || [])[0], 200)], Function: pair(o.Function, 200), Scope: pair(o.Scope, 300) } } };
}
/* ---------- linking the portal's job descriptions to the ERP's job titles ---------- */
const erpCodeOf = (code) => { const m = SEED && SEED.jobMap && SEED.jobMap[code]; return m && m.erp ? m.erp : ''; };
const ERP_API_URL = () => (process.env.ERP_API_URL || '').replace(/\/+$/, '');
const erpLinkInfo = (rec) => ({ configured: !!(rec && rec.key), url: ERP_API_URL(), at: rec ? rec.at : '', by: rec ? rec.by : '', tail: rec && rec.key ? rec.key.slice(-4) : '' });
/* the same folding as the ERP's search: alef forms, yaa/alef maqsura, taa marbuta/haa, hamza seats, tashkeel, digits */
function foldTitle(t) {
  return String(t == null ? '' : t).normalize('NFKC').replace(/[ً-ٰٟـ]/g, '').replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
/* portal department name → the ERP's name for it (as in the ERP's own DEPARTMENT_ALIASES) */
const DEPARTMENT_ALIASES = { 'المالية والمحاسبة': 'المالية والحسابات', 'أسطول النقل': 'النقل', 'المستودعات': 'المخازن', 'الأمن': 'الأمن والحراسة', 'التسويق': 'قسم التسويق', 'علاقات العملاء': 'علاقات العملاء', 'تجربة العملاء': 'علاقات العملاء' };
async function fetchErpTitles() {
  const url = ERP_API_URL(); const rec = await getJSON('secret/erpApi', null);
  if (!url) err('erp_off', 'عنوان الـ ERP غير مضبوط على الخادم (ERP_API_URL).');
  if (!rec || !rec.key) err('erp_off', 'ضع مفتاح قراءة الـ ERP أولاً (صلاحية org.read).');
  let res; try { res = await fetch(url + '/integrations/v1/job-titles', { headers: { 'X-API-Key': rec.key, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) }); }
  catch { err('erp_down', 'تعذّر الوصول إلى الـ ERP. حاول بعد قليل.'); }
  if (res.status === 401 || res.status === 403) err('erp_auth', 'رفض الـ ERP المفتاح. تأكد أنه فعّال وصلاحيته org.read.');
  if (!res.ok) err('erp_down', 'ردّ الـ ERP بخطأ (' + res.status + ').');
  const body = await res.json().catch(() => null), d = body && body.data;
  if (!d || !Array.isArray(d.jobTitles)) err('erp_down', 'ردّ الـ ERP بصيغة غير متوقعة.');
  const s = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const titles = d.jobTitles.filter((t) => t && t.code).map((t) => ({ code: s(t.code, 30), name: s(t.name, 160), nameAr: s(t.nameAr, 160), nameEn: s(t.nameEn, 160),
    dept: t.department ? { code: s(t.department.code, 40), name: s(t.department.name, 160) } : null,
    aliases: (Array.isArray(t.aliases) ? t.aliases : []).map((a) => ({ code: s(a && a.code, 30), name: s(a && a.name, 160) })) }));
  return { titles };
}
/* JD department ↔ ERP department: the ERP name (through the aliases), or the unit in the JD code (LO-SAL-xx) = the ERP code's first part */
function sameDept(job, dept, erpTitle) {
  const unit = (/^LO-([A-Z]+)-/.exec(job.code) || [])[1];
  if (unit && (erpTitle.code.split('-')[0] === unit || (erpTitle.dept && erpTitle.dept.code.toUpperCase() === unit))) return true;
  if (!erpTitle.dept || !dept) return false;
  const want = new Set([DEPARTMENT_ALIASES[String(dept.ar || '').trim()], dept.ar, dept.en].filter(Boolean).map(foldTitle));
  return want.has(foldTitle(erpTitle.dept.name)) || want.has(foldTitle(erpTitle.dept.code));
}
/* the matching table: saved link → new code → old code (the ERP's aliases) → folded name in the same department; never guessed */
function planTitleMap(seed, erp) {
  const byCode = new Map(erp.titles.map((t) => [t.code.toUpperCase(), t]));
  const byAlias = new Map(); for (const t of erp.titles) for (const a of t.aliases) if (a.code) { const k = a.code.toUpperCase(); byAlias.set(k, [...(byAlias.get(k) || []), t]); }
  const map = seed.jobMap || {};
  const rows = seed.jobs.map((j) => {
    const dept = seed.depts.find((d) => d.no === j.dept), base = { code: j.code, ar: j.ar, en: j.en, dept: j.dept, deptName: dept ? dept.ar : '' };
    const saved = map[j.code];
    if (saved && saved.erp && byCode.has(saved.erp.toUpperCase())) return { ...base, status: 'saved', method: saved.method || 'saved', erp: byCode.get(saved.erp.toUpperCase()).code };
    if (saved && saved.erp && byAlias.has(saved.erp.toUpperCase()) && byAlias.get(saved.erp.toUpperCase()).length === 1) return { ...base, status: 'auto', method: 'recoded', erp: byAlias.get(saved.erp.toUpperCase())[0].code };
    if (byCode.has(j.code.toUpperCase())) return { ...base, status: 'auto', method: 'new_code', erp: byCode.get(j.code.toUpperCase()).code };
    const viaOld = byAlias.get(j.code.toUpperCase()) || [];
    if (viaOld.length === 1) return { ...base, status: 'auto', method: 'old_code', erp: viaOld[0].code };
    if (viaOld.length > 1) return { ...base, status: 'ambiguous', method: 'old_code', candidates: viaOld.map((t) => t.code) };
    const names = new Set([j.ar, j.en].filter(Boolean).map(foldTitle).filter(Boolean));
    const viaName = erp.titles.filter((t) => sameDept(j, dept, t) && [t.name, t.nameAr, t.nameEn, ...t.aliases.map((a) => a.name)].some((n) => n && names.has(foldTitle(n))));
    if (viaName.length === 1) return { ...base, status: 'auto', method: 'name', erp: viaName[0].code };
    if (viaName.length > 1) return { ...base, status: 'ambiguous', method: 'name', candidates: viaName.map((t) => t.code) };
    return { ...base, status: 'pending' };
  });
  /* one ERP title, one description: two descriptions landing on the same title are both held for HR */
  const claims = {}; for (const r of rows) if (r.erp) (claims[r.erp] = claims[r.erp] || []).push(r);
  for (const list of Object.values(claims)) if (list.length > 1) for (const r of list) { if (r.status === 'saved') continue; r.candidates = [r.erp]; r.status = 'duplicate'; r.with = list.filter((x) => x !== r).map((x) => x.code); delete r.erp; }
  const count = (st) => rows.filter((r) => r.status === st).length;
  const summary = { total: rows.length, saved: count('saved'), auto: count('auto'), pending: count('pending'), duplicate: count('duplicate') + count('ambiguous'), erpTitles: erp.titles.length,
    erpWithoutJd: erp.titles.filter((t) => !rows.some((r) => r.erp === t.code)).length };
  const hash = crypto.createHash('sha256').update(JSON.stringify([rows.map((r) => [r.code, r.status, r.erp || '', (r.candidates || []).join(',')]), erp.titles.map((t) => t.code)])).digest('hex').slice(0, 16);
  return { rows, summary, hash };
}
function checkKpis(k) {
  if (k.length < 1 || k.length > 15) err('invalid', 'عدد مؤشرات الأداء بين 1 و 15');
  if (k.some((x) => x.w <= 0)) err('invalid', 'كل مؤشر يحتاج وزناً أكبر من صفر');
  const sum = Math.round(k.reduce((t, x) => t + x.w, 0) * 100) / 100; if (Math.abs(sum - 100) > 0.5) err('invalid', 'مجموع أوزان المؤشرات يجب أن يساوي 100% (الحالي ' + sum + '%)');
}
const PURPOSES = ['periodic', 'raise', 'promo_raise', 'promo', 'move', 'confirm'];
const REC_KEYS = ['PROMO', 'CONF', 'EXT', 'KEEP', 'DEV', 'PIP', 'TERM'];
function cleanPurpose(p) {
  p = p || {}; const s = (v, n) => String(v == null ? '' : v).trim().slice(0, n), num = (v) => { const x = Number(v); return Number.isFinite(x) && x >= 0 ? Math.round(x * 100) / 100 : null; };
  const k = PURPOSES.includes(p.k) ? p.k : 'periodic';
  const o = { k, why: s(p.why, 1500) };
  if (k === 'raise' || k === 'promo_raise') { o.mode = ['pct', 'iqd', 'usd', 'amt'].includes(p.mode) ? p.mode : 'pct'; o.val = num(p.val); if (o.mode === 'pct' && o.val > 100) err('invalid', 'نسبة الزيادة غير منطقية'); }
  if (k === 'promo' || k === 'promo_raise' || k === 'move') { o.job = s(p.job, 20); o.txt = s(p.txt, 150); }
  if (k !== 'periodic') o.date = s(p.date, 10);
  return o;
}
const cleanSig = (x) => (typeof x === 'string' && /^data:image\/(png|jpeg|webp);base64,/.test(x) && x.length < 90000 ? x : '');
const WF_NAMES = { employee: 'بانتظار توقيع الموظف', head: 'عند مدير القسم', hr: 'مراجعة الموارد البشرية', ops: 'عند مدير العمليات', gm: 'عند المدير العام', ceo: 'عند الرئيس التنفيذي', returned: 'مُعاد للمقيّم', done: 'معتمد نهائياً', cancelled: 'ملغاة' };
const PROFILE_KEYS = ['empno', 'phone', 'email', 'hire', 'birth', 'company', 'brand', 'grade', 'contract', 'nat', 'address', 'notes'];
/* an employee's department: the org-structure placement when HR set one, otherwise the job's department */
const empDept = (e) => { const pf = SEED && SEED.profiles && SEED.profiles[e[0]]; return pf && pf.dept ? Number(pf.dept) : (JOBS[e[2]] ? JOBS[e[2]].dept : 0); };

async function settings() { return { ...PUB.settings, ...(await getJSON('settings', {})) }; }
const publicSettings = (s) => ({ company_ar: s.company_ar, company_en: s.company_en, system_title: s.system_title, theme: s.theme, logo: s.logo || '' });

async function users() {
  let u = await getJSON('users', null);
  if (!u) { u = PUB.users; await setJSON('users', u); }
  return u;
}
const hash = (pw, salt) => crypto.pbkdf2Sync(String(pw), salt, 120000, 32, 'sha256').toString('base64');
const randCode = () => crypto.randomBytes(3).toString('hex').toUpperCase();
const ROLES = ['admin', 'manager', 'ops', 'gm', 'ceo', 'auditor'];
const roleOf = (u) => (ROLES.includes(u.role) ? u.role : 'manager');
const deptList = (u) => (roleOf(u) === 'manager' ? (u.depts || []).map(Number) : roleOf(u) === 'auditor' ? [] : 'ALL');
const permsOf = (u) => (u.role === 'admin' ? { jd: true, emp: true } : { jd: !!(u.perms && u.perms.jd), emp: !!(u.perms && u.perms.emp) });
const publicUser = (email, u) => ({ email, name: u.name, title: u.title || '', role: roleOf(u), depts: deptList(u), allJD: roleOf(u) !== 'manager' || !!u.allJD, perms: permsOf(u), sig: u.sig || '', owner: isOwner(u), grants: grantsOf(u), cap: capOf(u), scope: u.role === 'auditor' ? (u.scope || { companies: [], branches: [] }) : null });
/* admin, or a manager given the edit permission — limited to his own departments */
async function editor(token, kind, depts) {
  const a = await auth(token), pu = publicUser(a.email, a.u); if (pu.role === 'admin') return a;
  if (!pu.perms[kind]) err('forbidden', 'ليست لديك صلاحية التعديل');
  for (const d of depts) if (d != null && !pu.depts.includes(Number(d))) err('forbidden', 'هذا خارج أقسامك');
  return a;
}

async function logVisit(email, name, action, ref) {
  const v = await getJSON('visits', []);
  v.push([now(), email, name, action, String(ref || '').slice(0, 80)]);
  if (v.length > 5000) v.splice(0, v.length - 5000);
  await setJSON('visits', v);
  /* every action that changes something (not opening a screen) reaches the administrators' bell */
  if (!NOTE_SKIP.has(action)) { try { await pushNotes((await roleEmails('admin')).filter((e) => e !== lower(email)).map((e) => [e, { k: 'info', a: action, r: String(ref || '').slice(0, 80), by: name, link: '#/dashboard' }])); } catch (e) { console.error('notes', e); } }
}

/* ---------- notifications: one list per person, stored on the server, read on every device ---------- */
const NOTE_SKIP = new Set(['home', 'jd', 'kpi', 'gov', 'signed', 'emp', 'org', 'box', 'eval', 'self', 'mine', 'approvals', 'records', 'data', 'library', 'inbox', 'archive', 'trash', 'users', 'activity', 'law', 'settings', 'dashboard', 'live', 'view', 'login', 'signed-open', 'lib-open', 'record-view']);
async function roleEmails(role) { return Object.entries(await users()).filter(([, x]) => x && x.active !== false && x.role === role).map(([e]) => lower(e)); }
async function pushNotes(list) {
  list = list.filter((x) => x && lower(x[0])); if (!list.length) return;
  const all = await getJSON('notif', {}), ts = now();
  for (const [em, n] of list) { const k = lower(em), a = all[k] = all[k] || []; a.unshift({ id: crypto.randomBytes(6).toString('base64url'), at: ts, read: false, ...n }); if (a.length > 200) a.length = 200; }
  await setJSON('notif', all);
}
/* who must act next on an evaluation form, as the ERP's «اعتماداتي» */
async function stageNotes(r, by) {
  const st = r.wf.stage, who = r.emp.name + ' — ' + r.period, to = []; let t = '', link = '#/approvals', k = 'task';
  if (st === 'head' && r.wf.head && r.wf.head.email && !r.wf.head.skipped) { to.push(r.wf.head.email); t = 'استمارة تقييم بانتظار اعتمادك كمدير القسم'; }
  else if (st === 'hr') { to.push(...(await roleEmails('admin'))); t = 'استمارة تقييم بانتظار مراجعة الموارد البشرية'; link = '#/inbox'; }
  else if (st === 'ops' && r.wf.ops) { to.push(r.wf.ops.email); t = 'استمارة تقييم بانتظار اعتمادك كمدير العمليات'; }
  else if (st === 'gm') { to.push(...(await roleEmails('gm'))); t = 'استمارة تقييم بانتظار اعتماد المدير العام'; }
  else if (st === 'ceo') { to.push(...(await roleEmails('ceo'))); t = 'استمارة تقييم بانتظار مصادقة الرئيس التنفيذي'; }
  else if (st === 'returned') { to.push(r.ev.email); t = 'أُعيدت إليك استمارة تقييم للتعديل'; link = '#/mine'; }
  else if (st === 'done') { to.push(r.ev.email); t = 'اعتُمدت استمارة التقييم نهائياً'; link = '#/mine'; k = 'info'; }
  else if (st === 'employee') { to.push(r.ev.email); t = 'الاستمارة بانتظار توقيع الموظف — أرسل له رابط الاطلاع'; link = '#/mine'; }
  const me = lower(by);
  await pushNotes([...new Set(to.map(lower))].filter((e) => e && e !== me).map((e) => [e, { k, t, b: who, a: 'wf-' + st, link, ref: r.id }]));
}

/* ---------- signed paper forms: who may upload and see ---------- */
async function signedUser(token) { const a = await auth(token); if (roleOf(a.u) === 'auditor') err('forbidden', 'المدقق يطّلع على السجلات المعتمدة فقط'); return a; }
function deptScope(email, u) { const dl = publicUser(email, u).depts; return (d) => dl === 'ALL' || dl.includes(Number(d)); }
const sgState = (x) => (x.st ? x : { ...x, st: 'approved' });
function sgDept(x) { const e = x.empId ? SEED.emps.find((y) => y[0] === x.empId) : null; return e ? empDept(e) : Number(x.dept) || 0; }
function sgCanSee(email, u, it) { return u.role === 'admin' || it.email === email || (it.empId && deptScope(email, u)(sgDept(it))); }
async function linkPaper(all, ev, item, u, email, noSave) {
  ev.paper = { doc: item.id, at: now(), by: u.name }; ev.wf && logAct(ev, { name: u.name, email, cap: capOf(u) }, 'paper_signed', { note: item.file + (item.by !== u.name ? ' — رفعه ' + item.by : '') });
  if (!noSave) await setJSON('evals', all);
}

/* ---------- auth ---------- */
async function startSession(email, u, all) {
  const token = crypto.randomBytes(24).toString('hex');
  await setJSON('sess/' + token, { email, exp: Date.now() + SESSION_MS });
  u.last_login = now(); u.visits = (u.visits || 0) + 1; all[email] = u;
  await setJSON('users', all);
  await logVisit(email, u.name, 'login', '');
  return { token, user: publicUser(email, u) };
}
async function auth(token) {
  if (!token) err('auth', 'انتهت الجلسة، سجّل الدخول مرة أخرى');
  const s = await getJSON('sess/' + token, null);
  if (!s || s.exp < Date.now()) err('auth', 'انتهت الجلسة، سجّل الدخول مرة أخرى');
  const all = await users(), u = all[s.email];
  if (!u || u.active === false) err('auth', 'الحساب غير فعّال');
  if (s.exp - Date.now() < SESSION_MS / 2) await setJSON('sess/' + token, { email: s.email, exp: Date.now() + SESSION_MS });
  return { email: s.email, u, all };
}
async function admin(token) { const a = await auth(token); if (a.u.role !== 'admin') err('forbidden', 'هذه الصفحة لمدير النظام فقط'); return a; }

/* ---------- evaluations ---------- */
function calc(kpis, a, b, type) {
  let sw = 0, ss = 0, anyLow = false, allHi = true;
  kpis.forEach((k, i) => { const v = a[i]; if (v !== null && v !== undefined) { sw += k.w; ss += k.w * v; if (v < 5) anyLow = true; if (v < 6) allHi = false; } });
  let bw = 0, bs = 0; SEED.crit.forEach((c, i) => { bw += c[2]; bs += c[2] * b[i]; });
  const r1 = (x) => Math.round(x * 10) / 10;
  const A = ss / sw * 10, B = bs / bw * 10, F = r1(0.6 * A + 0.4 * B), rc = [];
  if (F >= 85 && allHi) rc.push('PROMO');
  if (type === 'probation') rc.push(F >= 70 ? 'CONF' : 'EXT');
  if (F < 70 || anyLow) rc.push('DEV');
  if (F < 65) rc.push('PIP');
  if (F < 55) rc.push('TERM');
  if (!rc.length) rc.push('KEEP');
  return { A: r1(A), B: r1(B), F, r: F >= 85 ? 3 : F >= 70 ? 2 : F >= 55 ? 1 : 0, rc };
}
const score = (v, allowNull) => {
  if ((v === null || v === undefined || v === '') && allowNull) return null;
  const n = Number(v); if (!(n >= 0 && n <= 10) || Math.round(n) !== n) err('invalid', 'درجة غير صالحة'); return n;
};
/* ---------- renaming an employee: the new name replaces the old one wherever it is a live label ----------
   Frozen evidence keeps what was true when it was made: version snapshots, signatures, and the sealed content of
   official records (its sha is untouched); the record's index line shows the current name with the old one beside it. */
const sameName = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
const isLetter = (c) => !!c && /[\p{L}\p{N}]/u.test(c);
const swapName = (txt, from, to) => {
  const t = String(txt || ''), f = String(from || '').trim(); if (!t || !f) return t; if (sameName(t, f)) return to;
  const lo = t.toLowerCase(), lf = f.toLowerCase(); let i = lo.indexOf(lf);
  while (i >= 0) { if (!isLetter(t[i - 1]) && !isLetter(t[i + f.length])) return t.slice(0, i) + to + t.slice(i + f.length); i = lo.indexOf(lf, i + 1); }
  return t;
};
function renameRefs(ed, id, from, to) {
  /* edits only: other employees reporting to him, department heads, org placements */
  let reports = 0, heads = 0;
  for (const x of SEED.emps) {
    if (x[0] === id) continue;
    const r5 = swapName(x[5], from, to), r6 = swapName(x[6], from, to);
    if (r5 !== String(x[5] || '') || r6 !== String(x[6] || '')) { const cur = (ed.emps && ed.emps[x[0]]) || x; ed.emps[x[0]] = [cur[0], cur[1], cur[2], cur[3], cur[4], r5, r6]; reports++; }
    const pf = ed.profiles[x[0]]; if (pf && pf.mgr && swapName(pf.mgr, from, to) !== pf.mgr) { ed.profiles[x[0]] = { ...pf, mgr: swapName(pf.mgr, from, to) }; }
  }
  for (const d of SEED.depts) {
    const h = swapName(d.head, from, to), ha = swapName(d.head_ar, from, to);
    if (h !== String(d.head || '') || ha !== String(d.head_ar || '')) { ed.depts = { ...(ed.depts || {}), [String(d.no)]: { ...d, ...(ed.depts && ed.depts[String(d.no)]), head: h, head_ar: ha } }; heads++; }
  }
  if (ed.orgReport) for (const k of ['matched', 'manual']) for (const m of ed.orgReport[k] || []) if (m.id === id) m.name = to;
  return { reports, heads };
}
async function renameStored(id, from, to) {
  const out = { evals: 0, records: 0, signed: 0, selfs: 0, trash: 0 };
  const all = await evals(); let ch = false;
  for (const r of Object.values(all)) {
    if (r.emp && r.emp.id === id && r.emp.name !== to) { r.emp.name = to; out.evals++; ch = true; }
    if (r.emp && r.emp.id !== id && r.emp.rep && swapName(r.emp.rep, from, to) !== r.emp.rep) { r.emp.rep = swapName(r.emp.rep, from, to); ch = true; }
  }
  if (ch) await setJSON('evals', all);
  const idx = await recIndex(); let rc = false;
  for (const it of Object.values(idx.items)) if (it.emp && it.emp.id === id && it.emp.name !== to) { if (!it.emp.nameAtRecord) it.emp.nameAtRecord = it.emp.name; it.emp.name = to; out.records++; rc = true; }
  if (rc) await setJSON('records', idx);
  const sg = await getJSON('signed', {}); let sc = false;
  for (const it of Object.values(sg)) if (it.empId === id && it.empName !== to) { it.empName = to; out.signed++; sc = true; }
  if (sc) await setJSON('signed', sg);
  const sf = await getJSON('selfs', {}); let fc = false;
  for (const x of Object.values(sf)) if (x.emp && x.emp.id === id && x.emp.name !== to) { x.emp.name = to; out.selfs++; fc = true; }
  if (fc) await setJSON('selfs', sf);
  const tr = await getJSON('trash', {}); let tc = false;
  for (const x of Object.values(tr)) if (x.emp && x.emp.id === id && x.emp.name !== to) { x.emp.name = to; out.trash++; tc = true; }
  if (tc) await setJSON('trash', tr);
  return out;
}
/* employee numbers follow the company pattern LAC-<site>-<nnn> (LAC-BG-060): the site code comes from colleagues at the same work site */
const SITE_CODES = [[/baghdad|\u0628\u063a\u062f\u0627\u062f/i, 'BG'], [/erbil|\u0627\u0631\u0628\u064a\u0644|\u0623\u0631\u0628\u064a\u0644/i, 'ER'], [/mosul|\u0645\u0648\u0635\u0644/i, 'MO'], [/basra|\u0628\u0635\u0631\u0629|\u0627\u0644\u0628\u0635\u0631\u0629/i, 'BS'], [/hq|iraq|\u0627\u0644\u0639\u0631\u0627\u0642|head ?office|\u0627\u0644\u0625\u062f\u0627\u0631\u0629/i, 'HQ']];
function siteCode(en, ar) {
  const key = String(en || '').trim().toLowerCase(), kar = String(ar || '').trim();
  const tally = {};
  for (const x of SEED.emps) { const m = /^LAC-([A-Z]{2,3})-\d+$/.exec(x[0]); if (!m) continue; if ((key && String(x[3] || '').trim().toLowerCase() === key) || (kar && String(x[4] || '').trim() === kar)) tally[m[1]] = (tally[m[1]] || 0) + 1; }
  const best = Object.entries(tally).sort((a, b) => b[1] - a[1])[0]; if (best) return best[0];
  const t = key + ' ' + kar; for (const [re, c] of SITE_CODES) if (re.test(t)) return c;
  return 'HQ';
}
function nextEmpId(en, ar) {
  const code = siteCode(en, ar), re = new RegExp('^LAC-' + code + '-(\\d+)$');
  /* deleted employees keep their profile and evaluations under their id, so their numbers are never given again */
  const used = new Set([...SEED.emps.map((x) => x[0]), ...(BASE ? BASE.emps.map((x) => x[0]) : []), ...Object.keys(SEED.profiles || {})]);
  let max = 0, width = 3; for (const k of used) { const m = re.exec(k); if (m) { max = Math.max(max, Number(m[1])); width = Math.max(width, m[1].length); } }
  let n = max + 1, id; do { id = 'LAC-' + code + '-' + String(n).padStart(width, '0'); n++; } while (used.has(id));
  return id;
}
async function evals() { await migrateV3(); return getJSON('evals', {}); }
/* incoming box for managers / GM / CEO: evaluations and self-assessments that reach them */
async function boxItems(email, u) {
  const role = roleOf(u), pu = publicUser(email, u), inD = (d) => pu.depts === 'ALL' || pu.depts.includes(Number(d)), out = [];
  for (const x of Object.values(await evals())) {
    const w = x.wf || null, st = w ? w.stage : '';
    let take = false, act = false, why = '';
    if (role === 'gm') { take = !!(w && (st === 'gm' || st === 'ceo' || st === 'done' || (w.sig && w.sig.gm))); act = st === 'gm'; why = act ? 'بانتظار اعتمادك ومصادقتك' : st === 'done' ? 'معتمد نهائياً' : ''; }
    else if (role === 'ceo') { take = !!(w && w.ceo && (st === 'ceo' || st === 'done')); act = st === 'ceo'; why = act ? 'حالة استثنائية بانتظار مصادقتك' : 'تمت المصادقة'; }
    else if (role === 'ops') { take = !!(w && w.ops && w.ops.email === email); act = take && st === 'ops'; why = act ? 'بانتظار اعتمادك كمدير العمليات' : st === 'done' ? 'معتمد نهائياً' : ''; }
    else if (role === 'manager' && w && st === 'head' && w.head && w.head.email === email) { take = true; act = true; why = 'بانتظار اعتمادك كمدير القسم'; }
    else if (role === 'manager') { take = x.ev.email === email || inD(x.emp.dept); act = !!(w && st === 'returned' && x.ev.email === email); why = act ? 'أُعيد إليك للتعديل' : x.ev.email === email ? (w && st === 'done' ? 'اعتُمد تقييمك نهائياً' : w && st === 'hr' ? 'وقّع الموظف — لدى الموارد البشرية' : w && st === 'head' ? 'لدى مدير القسم' : w && /^(ops|gm|ceo)$/.test(st) ? 'قيد الاعتماد لدى الإدارة' : '') : 'تقييم لموظف في قسمك'; }
    else if (role === 'admin') { take = !!(w && st === 'hr'); act = take; why = 'وقّع الموظف — بانتظار مراجعتك'; }
    if (take) out.push({ k: 'eval', key: 'e:' + x.id, at: x.updated, act, why, eval: x });
  }
  if (role === 'manager' || role === 'admin') for (const x of Object.values(await getJSON('selfs', {}))) {
    if (x.status !== 'done' || !(x.by === email || (role === 'manager' && inD(x.emp.dept)))) continue;
    out.push({ k: 'self', key: 's:' + x.code, at: x.submitted, act: false, why: 'وصل التقييم الذاتي للموظف', self: { code: x.code, emp: x.emp, type: x.type, period: x.period, F: x.F, r: x.r, submitted: x.submitted } });
  }
  const seen = ((await getJSON('seen', {}))[email]) || {};
  for (const i of out) i.unread = !seen[i.key] || seen[i.key] < i.at;
  return out.sort((a, b) => (Number(b.act) - Number(a.act)) || (a.at < b.at ? 1 : -1));
}

/* ================= v3: versions, raise, recall / cancel / HR edit, official approvals register ================= */
const GRANTS = ['recall', 'cancel', 'edit', 'exec'];
const isOwner = (u) => u.role === 'admin' && !!u.owner;
const grantsOf = (u) => { const g = {}; for (const k of GRANTS) g[k] = isOwner(u) || (u.role === 'admin' && !!(u.grants && u.grants[k])); return g; };
const capOf = (u) => (isOwner(u) ? 'owner' : u.role === 'admin' ? 'hr' : u.role === 'manager' ? 'evaluator' : u.role);
/* the department head who approves after the employee: one manager per department, marked by HR */
const CHAIN_DEF = { head: true, ops: true, ceo: true, changeOps: true };
async function chainCfg() { const c = (await getJSON('settings', {})).chain || {}; return { ...CHAIN_DEF, ...c }; }
async function headFor(r) {
  if (!(await chainCfg()).head) return { skipped: 'off' };
  const e = Object.entries(await users()).find(([, x]) => x.active !== false && x.role === 'manager' && (x.heads || []).map(Number).includes(Number(r.emp.dept)));
  if (!e) return { skipped: 'none' };
  return { email: e[0], name: e[1].name, title: e[1].title || '', ...(e[0] === r.ev.email ? { skipped: 'self' } : {}) };
}
const afterEmployee = (r) => { r.wf.stage = r.wf.head && r.wf.head.email && !r.wf.head.skipped ? 'head' : 'hr'; };
const CAP_NAMES = { owner: 'مالك النظام', hr: 'الموارد البشرية', evaluator: 'المقيّم', gm: 'المدير العام', ceo: 'الرئيس التنفيذي', auditor: 'المدقق الداخلي', employee: 'الموظف', ops: 'مدير العمليات', head: 'مدير القسم' };
const sha = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex');
const needGrant = (u, k) => { if (!grantsOf(u)[k]) err('forbidden', 'ليست لديك صلاحية هذا الإجراء (تُمنح من مالك النظام)'); };
const LIB_CHUNK = 3 * 1024 * 1024, LIB_MAX = 80 * 1024 * 1024, LIB_MIME = ['application/pdf', 'video/mp4', 'video/webm', 'image/jpeg', 'image/png'];
const LIB_CATS = [['guide', '\u0623\u062f\u0644\u0629 \u0627\u0644\u0627\u0633\u062a\u062e\u062f\u0627\u0645'], ['video', '\u0641\u064a\u062f\u064a\u0648\u0647\u0627\u062a \u062a\u0639\u0644\u064a\u0645\u064a\u0629'], ['policy', '\u0627\u0644\u0633\u064a\u0627\u0633\u0627\u062a \u0648\u0627\u0644\u0646\u0645\u0627\u0630\u062c'], ['training', '\u0627\u0644\u062a\u062f\u0631\u064a\u0628']];
const needReason = (s, min = 5) => { s = String(s || '').trim().slice(0, 1500); if (s.length < min) err('invalid', 'السبب إلزامي'); return s; };

/* exchange rate: IQD per 1 USD, set by HR; a raise stores the rate it was computed with */
const rnd = (x, d) => { const f = 10 ** d; return Math.round((Number(x) + Number.EPSILON) * f) / f; };
const curRound = (cur, x) => rnd(x, cur === 'USD' ? 2 : 0);
function computeRaise(p, fx) {
  const cur = p.cur === 'USD' ? 'USD' : 'IQD', mode = ['pct', 'iqd', 'usd'].includes(p.mode) ? p.mode : 'pct';
  const base = Number(p.base), val = Number(p.val), rate = Number(fx && fx.rate);
  if (!(base > 0) || base > 1e10) err('invalid', 'اكتب الراتب الأساسي الحالي');
  if (!(val > 0) || val > 1e10) err('invalid', 'اكتب قيمة الزيادة (نسبة أو مبلغ)');
  if (mode === 'pct' && val > 100) err('invalid', 'نسبة الزيادة غير منطقية');
  if (!(rate > 0)) err('rate_required', 'سعر صرف الدولار غير محدد في النظام. يحدده مدير الموارد البشرية من الإعدادات أولاً.');
  const b = curRound(cur, base);
  let inc;
  if (mode === 'pct') inc = curRound(cur, b * rnd(val, 2) / 100);
  else if ((mode === 'iqd' && cur === 'IQD') || (mode === 'usd' && cur === 'USD')) inc = curRound(cur, val);
  else if (mode === 'iqd') inc = rnd(rnd(val, 0) / rate, 2);
  else inc = rnd(rnd(val, 2) * rate, 0);
  if (!(inc > 0)) err('invalid', 'الزيادة بعد التقريب تساوي صفراً');
  return { base: b, cur, mode, val: mode === 'iqd' ? rnd(val, 0) : rnd(val, 2), rate, rateDate: fx.date || '', inc,
    pct: mode === 'pct' ? rnd(val, 2) : rnd(inc / b * 100, 2),
    iqd: mode === 'iqd' ? rnd(val, 0) : cur === 'IQD' ? inc : rnd(inc * rate, 0),
    usd: mode === 'usd' ? rnd(val, 2) : cur === 'USD' ? inc : rnd(inc / rate, 2),
    newBase: curRound(cur, b + inc) };
}
const isRaise = (k) => k === 'raise' || k === 'promo_raise';
const isPromo = (k) => k === 'promo' || k === 'promo_raise' || k === 'move';
/* purpose with raise / promotion; the server always recomputes the amounts */
function buildPurpose(p, e, fx, keep) {
  p = p || {}; const o = cleanPurpose(p), s = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  if (o.k !== 'periodic') { if (!/^\d{4}-\d{2}-\d{2}$/.test(o.date || '')) err('invalid', 'حدد تاريخ النفاذ'); }
  if (isRaise(o.k)) {
    o.mode = ['pct', 'iqd', 'usd'].includes(p.mode) ? p.mode : 'pct'; o.cur = p.cur === 'USD' ? 'USD' : 'IQD';
    const fxOk = (keep && keep.rate) || (fx && fx.rate);
    if (p.allowIncomplete && (!(Number(p.base) > 0) || !fxOk)) {
      if (!(Number(p.val) > 0)) err('invalid', 'اكتب قيمة الزيادة (نسبة أو مبلغ)');
      o.val = Number(p.val); o.base = Number(p.base) > 0 ? Number(p.base) : null; o.incomplete = !fxOk ? 'rate' : 'base';
    } else {
    const rate = keep && keep.rate && !p.refreshRate ? { rate: keep.rate, date: keep.rateDate } : fx;
    Object.assign(o, computeRaise({ base: p.base, cur: p.cur, mode: p.mode, val: p.val }, rate));
    }
  }
  if (isPromo(o.k) || isRaise(o.k)) {
    const pf = (SEED.profiles || {})[e[0]] || {};
    o.jobFrom = e[2]; o.titleFrom = (JOBS[e[2]] && (JOBS[e[2]].ar || JOBS[e[2]].en)) || '';
    o.gradeFrom = s(p.gradeFrom != null && p.gradeFrom !== '' ? p.gradeFrom : pf.grade, 40);
    if (isPromo(o.k)) { if (o.job && !JOBS[o.job]) err('invalid', 'الوظيفة الجديدة غير معرّفة'); o.titleTo = o.job ? (JOBS[o.job].ar || JOBS[o.job].en) : o.txt; o.gradeTo = s(p.gradeTo, 40); if (!o.titleTo && !o.gradeTo) err('invalid', 'حدد المسمى أو الدرجة بعد الترقية/النقل'); }
  }
  return o;
}

function calcWith(kpis, cw, a, b, type) {
  let sw = 0, ss = 0, anyLow = false, allHi = true;
  kpis.forEach((k, i) => { const v = a[i]; if (v !== null && v !== undefined) { sw += k.w; ss += k.w * v; if (v < 5) anyLow = true; if (v < 6) allHi = false; } });
  let bw = 0, bs = 0; cw.forEach((c, i) => { bw += c[2]; bs += c[2] * b[i]; });
  const r1 = (x) => Math.round(x * 10) / 10;
  const A = ss / sw * 10, B = bs / bw * 10, F = r1(0.6 * A + 0.4 * B), rc = [];
  if (F >= 85 && allHi) rc.push('PROMO');
  if (type === 'probation') rc.push(F >= 70 ? 'CONF' : 'EXT');
  if (F < 70 || anyLow) rc.push('DEV');
  if (F < 65) rc.push('PIP');
  if (F < 55) rc.push('TERM');
  if (!rc.length) rc.push('KEEP');
  return { A: r1(A), B: r1(B), F, r: F >= 85 ? 3 : F >= 70 ? 2 : F >= 55 ? 1 : 0, rc };
}
const CONTENT = ['type', 'period', 'emp', 'a', 'b', 'A', 'B', 'F', 'r', 'rc', 'n', 'pp', 'rcs', 'k', 'cw', 'ev'];
const snapOf = (r) => JSON.parse(JSON.stringify(Object.fromEntries(CONTENT.map((k) => [k, r[k] === undefined ? null : r[k]]))));
const NOTE_NAMES = { s: 'نقاط القوة', d: 'مجالات التحسين', t: 'الاحتياجات التدريبية', g: 'أهداف الفترة القادمة', e: 'ملاحظات الموظف' };
const PP_NAMES = { k: 'الغرض', why: 'المبرر', base: 'الراتب الأساسي الحالي', cur: 'عملة الراتب', mode: 'أساس الزيادة', val: 'قيمة الأساس', rate: 'سعر الصرف', inc: 'الزيادة بعملة الراتب', pct: 'نسبة الزيادة', iqd: 'الزيادة بالدينار', usd: 'الزيادة بالدولار', newBase: 'الراتب الأساسي الجديد', date: 'تاريخ النفاذ', job: 'الوظيفة الجديدة', txt: 'المسمى الجديد', titleTo: 'المسمى بعد', gradeFrom: 'الدرجة قبل', gradeTo: 'الدرجة بعد' };
/* field-by-field differences between two snapshots, with readable labels */
function diffSnap(o, n) {
  const out = [], add = (f, label, a, b) => { if (JSON.stringify(a ?? null) !== JSON.stringify(b ?? null)) out.push({ f, label, from: a ?? null, to: b ?? null }); };
  (n.k || []).forEach((k, i) => add('a.' + i, 'مؤشر: ' + (k.ar || k.en), (o.a || [])[i], n.a[i]));
  (n.cw || []).forEach((c, i) => add('b.' + i, 'معيار: ' + (c[1] || c[0]), (o.b || [])[i], n.b[i]));
  for (const k of Object.keys(NOTE_NAMES)) add('n.' + k, NOTE_NAMES[k], (o.n || {})[k] || '', (n.n || {})[k] || '');
  const op = o.pp || {}, np = n.pp || {};
  for (const k of new Set([...Object.keys(op), ...Object.keys(np)])) if (!['rateDate', 'jobFrom', 'titleFrom', 'refreshRate'].includes(k)) add('pp.' + k, PP_NAMES[k] || k, op[k], np[k]);
  add('rcs', 'التوصيات', o.rcs || [], n.rcs || []);
  add('A', 'درجة القسم أ', o.A, n.A); add('B', 'درجة القسم ب', o.B, n.B); add('F', 'الدرجة النهائية', o.F, n.F); add('rc', 'توصيات النظام', o.rc, n.rc);
  return out;
}
/* append-only: entries are only ever pushed */
function logAct(r, who, act, x = {}) {
  r.wf.log = r.wf.log || [];
  r.wf.log.push({ at: now(), by: who.name, email: who.email || '', cap: who.cap || '', act, v: r.v || 1, round: r.wf.round || 0, ...x });
}
function addVersion(r, who, kind, reason, prev) {
  const snap = snapOf(r), v = (r.versions || []).length + 1;
  const changes = prev ? diffSnap(prev, snap) : [];
  r.versions = r.versions || [];
  r.versions.push({ v, at: now(), kind, by: { name: who.name, email: who.email, cap: who.cap }, reason: reason || '', changes,
    scoreFrom: prev ? prev.F : null, scoreTo: snap.F, sha: sha(snap), snap });
  r.v = v; return changes;
}
function pushSig(r, role, s) { r.wf.sigs = r.wf.sigs || []; const x = { role, ...s, v: r.v || 1, round: r.wf.round || 0 }; r.wf.sigs.push(x); r.wf.sig[role] = x; return x; }
/* who took part in the current version / round (for separation of duties) */
function involved(r) {
  const w = r.wf, cur = (w.sigs || []).filter((s) => s.v === r.v && s.round === w.round);
  const editors = (r.versions || []).filter((x) => x.kind === 'hr_edit' || x.kind === 'correction').map((x) => x.by.email);
  const head = (w.sigs || []).filter((s) => s.role === 'head' && s.v === r.v).slice(-1)[0];
  return { evaluator: r.ev.email, head: head && head.email, forwarder: (cur.find((s) => s.role === 'hr') || {}).email, ops: (cur.find((s) => s.role === 'ops') || {}).email, gm: (cur.find((s) => s.role === 'gm') || {}).email, editors };
}
/* existing evaluations get version 1 from their current content; nothing is archived retroactively */
let MIGRATED = false;
async function migrateV3() {
  if (MIGRATED) return; const m = await getJSON('mig/v3', null); if (m) { MIGRATED = true; return; }
  const all = await getJSON('evals', {}), ts = now();
  for (const r of Object.values(all)) {
    if (r.v) continue;
    r.submitted = r.submitted || r.created;
    if (!r.wf) r.wf = { stage: r.status === 'signed' ? 'done' : 'hr', ceo: false, ack: crypto.randomBytes(9).toString('base64url'), sig: {}, log: [] };
    r.wf.round = ['gm', 'ceo', 'done'].includes(r.wf.stage) ? 1 : 0;
    r.versions = []; const snap = snapOf(r);
    r.versions.push({ v: 1, at: r.created, kind: 'migrated', by: { name: r.ev.name, email: r.ev.email, cap: 'evaluator' }, reason: '', changes: [], scoreFrom: null, scoreTo: r.F, sha: sha(snap), snap });
    r.v = 1; r.wf.sigs = [];
    for (const [role, s] of Object.entries(r.wf.sig || {})) { const x = { role, ...s, v: 1, round: role === 'mgr' || role === 'emp' ? 0 : r.wf.round }; r.wf.sigs.push(x); r.wf.sig[role] = x; }
    if (r.wf.stage === 'done') r.legacyDone = true;
  }
  await setJSON('evals', all);
  const us = await users(); for (const u of Object.values(us)) if (u.role === 'admin' && u.owner === undefined) u.owner = true; await setJSON('users', us);
  const st = await getJSON('settings', {}); if (!st.records_start) st.records_start = ts; await setJSON('settings', st);
  await setJSON('mig/v3', { at: ts }); MIGRATED = true;
}

/* ---------- official approvals register ---------- */
const EXEC_NAMES = { na: 'لا يوجد أثر تنفيذي', scheduled: 'مجدول — قبل تاريخ النفاذ', due: 'مستحق التنفيذ', executed: 'نُفّذ', reversal_pending: 'بانتظار عكس الأثر', reversed: 'عُكس الأثر', adjust_pending: 'بانتظار التسوية', adjusted: 'سُوّي', cancelled: 'أُلغي التنفيذ' };
const REC_STATUS = { active: 'سارٍ', superseded: 'مستبدل', cancelled: 'ملغى' };
const today = () => now().slice(0, 10);
const hasEffect = (pp) => !!pp && pp.k !== 'periodic' && pp.k !== 'confirm';
const execInit = (pp) => (!hasEffect(pp) ? 'na' : (pp.date || '') > today() ? 'scheduled' : 'due');
const execNow = (x) => (x.exec.status === 'scheduled' && (x.effective || '') <= today() ? 'due' : x.exec.status);
async function recIndex() { return getJSON('records', { seq: {}, items: {} }); }
function empMeta(id) {
  const e = (SEED && SEED.emps.find((x) => x[0] === id)) || null, pf = (SEED && SEED.profiles[id]) || {};
  const co = ((SEED && SEED.orgs.companies) || []).find((c) => c.id === pf.company), br = ((SEED && SEED.orgs.brands) || []).find((c) => c.id === pf.brand);
  return { branch: e ? (e[4] || e[3]) : '', branch_en: e ? e[3] : '', company: pf.company || '', companyName: co ? (co.ar || co.en) : '', brandName: br ? (br.ar || br.en) : '' };
}
function nextRef(idx, prefix) { const y = today().slice(0, 4), k = prefix + y; idx.seq[k] = (idx.seq[k] || 0) + 1; return prefix + '-' + y + '-' + String(idx.seq[k]).padStart(6, '0'); }
/* archive an evaluation that reached final approval: exactly once per (evaluation, version) */
async function archiveEval(r, extra = {}) {
  if (r.legacyDone && !extra.force) return null;
  const idx = await recIndex();
  const have = Object.values(idx.items).find((x) => x.srcId === r.id && x.v === r.v);
  if (have) { if (r.recordRef !== have.ref) { r.recordRef = have.ref; } return have; }
  const dept = SEED && SEED.depts.find((d) => d.no === r.emp.dept), meta = empMeta(r.emp.id);
  const ref = nextRef(idx, 'OR'), ts = now(), fin = ['mgr', 'emp', 'head', 'hr', 'ops', 'gm', 'ceo'].map((k) => r.wf.sig[k]).filter(Boolean);
  const content = { eval: JSON.parse(JSON.stringify(r)), versions: r.versions.map((x) => ({ v: x.v, at: x.at, kind: x.kind, by: x.by, reason: x.reason, sha: x.sha })) };
  const item = { ref, type: 'performance_eval', typeName: 'تقييم أداء', module: 'performance', srcId: r.id, v: r.v, round: r.wf.round,
    title: (r.pp && r.pp.k !== 'periodic' ? ({ raise: 'زيادة راتب', promo_raise: 'ترقية مع زيادة', promo: 'ترقية', move: 'نقل', confirm: 'تثبيت' })[r.pp.k] + ' — ' : '') + ({ annual: 'سنوي', mid: 'نصف سنوي', quarter: 'ربع سنوي', probation: 'نهاية التجربة' }[r.type] || r.type) + ' ' + r.period,
    emp: { id: r.emp.id, name: r.emp.name, code: r.emp.code, erpCode: r.emp.erpCode || erpCodeOf(r.emp.code), dept: r.emp.dept, deptName: dept ? dept.ar : '', branch: meta.branch, company: meta.company, companyName: meta.companyName, brand: meta.brandName },
    F: r.F, archived: ts, approvedAt: (fin.find((s) => s.role === (r.wf.ceo ? 'ceo' : 'gm')) || {}).at || ts, submitted: r.submitted, effective: (r.pp && r.pp.date) || '',
    status: 'active', exec: { status: execInit(r.pp), history: [] }, supersedes: extra.supersedes || '', supersededBy: '', cancelledBy: '', changeRequests: [], notes: [],
    chain: fin.map((s) => ({ role: s.role, name: s.name, title: s.title || '', email: s.email || '', at: s.at, v: s.v, round: s.round })), sha: sha(content) };
  await setJSON('rec/' + ref, { ...item, content });
  idx.items[ref] = item; await setJSON('records', idx);
  r.recordRef = ref; return item;
}
/* retry: any final approval not yet in the register (e.g. a failed write) is archived now */
async function sweepRecords() {
  const st = await settings(); if (!st.records_start) return 0;
  const all = await evals(); let n = 0;
  for (const r of Object.values(all)) if (r.wf && r.wf.stage === 'done' && !r.legacyDone && !r.recordRef) { await archiveEval(r); n++; }
  if (n) await setJSON('evals', all);
  return n;
}
function scopeOk(u, item) {
  if (u.role !== 'auditor') return true;
  const sc = u.scope || {}, co = sc.companies || [], br = sc.branches || [];
  return (!co.length || co.includes(item.emp.company)) && (!br.length || br.includes(item.emp.branch));
}
async function recReader(token) {
  const a = await auth(token); if (!['admin', 'ops', 'gm', 'ceo', 'auditor'].includes(a.u.role)) err('forbidden', 'سجل الموافقات للإدارة والموارد البشرية والتدقيق فقط'); return a;
}
const recSummary = (x) => ({ ...x, exec: { ...x.exec, status: execNow(x) }, notesOpen: (x.notes || []).filter((n) => n.status !== 'closed').length });

/* a permanently deleted form leaves only who, when and why (no content) */
async function tombstone(r, me, reason) {
  const l = await getJSON('purged', []); l.push({ id: r.id, emp: { id: r.emp.id, name: r.emp.name }, type: r.type, period: r.period, stage: r.wf && r.wf.stage, recordRef: r.recordRef || '', at: now(), by: me.u.name, email: me.email, reason: reason || '' });
  await setJSON('purged', l.slice(-2000));
}
/* ---------- routes ---------- */
const R_ = {} ;
const R = {
  async branding() { return { settings: publicSettings(await settings()) }; },

  async login({ email, password }) {
    email = lower(email); const pw = String(password || '').trim();
    const fk = 'fail/' + crypto.createHash('sha1').update(email).digest('hex');
    const f = await getJSON(fk, { n: 0, t: 0 });
    if (f.n >= MAX_FAILS && Date.now() - f.t < 15 * 60 * 1000) err('locked', 'محاولات كثيرة غير صحيحة. حاول بعد 15 دقيقة.');
    const all = await users(), u = all[email];
    const bad = async () => { await setJSON(fk, { n: (Date.now() - f.t < 15 * 60 * 1000 ? f.n : 0) + 1, t: Date.now() }); err('bad_login', 'البريد الإلكتروني أو كلمة المرور غير صحيحة'); };
    if (!u || !pw) return bad();
    if (u.active === false) err('inactive', 'الحساب موقوف. راجع مدير الموارد البشرية.');
    const codeOk = (u.code && pw.toUpperCase() === String(u.code).toUpperCase()) || (u.code_hash && crypto.createHash('sha256').update(pw.toUpperCase()).digest('hex') === u.code_hash);
    if (codeOk) {
      const st = crypto.randomBytes(16).toString('hex');
      await setJSON('setup/' + st, { email, exp: Date.now() + 30 * 60 * 1000 });
      await store().delete(fk);
      return { needsPassword: true, setupToken: st, name: u.name };
    }
    if (!u.hash || hash(pw, u.salt) !== u.hash) return bad();
    await store().delete(fk);
    return startSession(email, u, all);
  },
  async setPassword({ setupToken, password }) {
    const s = await getJSON('setup/' + setupToken, null);
    if (!s || s.exp < Date.now()) err('expired', 'انتهت صلاحية رمز التفعيل. سجّل الدخول مرة أخرى بالرمز.');
    if (String(password || '').length < 8) err('weak', 'كلمة المرور يجب أن تكون 8 أحرف على الأقل');
    const all = await users(), u = all[s.email]; if (!u) err('bad_login', 'الحساب غير موجود');
    u.salt = crypto.randomBytes(12).toString('hex'); u.hash = hash(password, u.salt); u.code = ''; delete u.code_hash;
    await store().delete('setup/' + setupToken);
    return startSession(s.email, u, all);
  },
  async changePassword({ token, old, password }) {
    const { email, u, all } = await auth(token);
    if (!u.hash || hash(old, u.salt) !== u.hash) err('bad_login', 'كلمة المرور الحالية غير صحيحة');
    if (String(password || '').length < 8) err('weak', 'كلمة المرور يجب أن تكون 8 أحرف على الأقل');
    u.salt = crypto.randomBytes(12).toString('hex'); u.hash = hash(password, u.salt); all[email] = u; await setJSON('users', all);
    return {};
  },
  async logout({ token }) { if (token) await store().delete('sess/' + token); return {}; },

  async bootstrap({ token }) {
    const { email, u } = await auth(token), pu = publicUser(email, u), dl = pu.depts;
    if (!(await loadData(false))) { if (pu.role === 'admin') err('locked_data', 'admin'); err('locked_data', 'النظام بانتظار تفعيل البيانات من مدير الموارد البشرية. حاول لاحقاً.'); }
    const inDept = (d) => dl === 'ALL' || dl.includes(Number(d));
    const st = await settings();
    const res = {
      user: pu, settings: publicSettings(st), depts: SEED.depts,
      jobs: SEED.jobs.filter((j) => pu.allJD || inDept(j.dept)),
      emps: SEED.emps.filter((e) => inDept(empDept(e))),
      crit: SEED.crit, authority: SEED.authority, orgs: SEED.orgs, jobMap: SEED.jobMap, erpTitles: SEED.erpTitles ? SEED.erpTitles.titles : null,
      evals: Object.values(await evals()).filter((x) => x.ev.email === email).sort((a, b) => (a.updated < b.updated ? 1 : -1)),
    };
    res.profiles = {}; for (const e of res.emps) if (SEED.profiles[e[0]]) res.profiles[e[0]] = SEED.profiles[e[0]];
    if (pu.role === 'admin') {
      res.settings.notify_email = st.notify_email || ''; res.settings.app_url = st.app_url || '';
      res.law = SEED.law; res.gaps = SEED.gaps;
      res.unread = Object.values(await evals()).filter((x) => !x.read).length;
      res.signedPending = Object.values(await getJSON('signed', {})).filter((x) => x.st === 'pending').length;
    }
    res.boxUnread = (await boxItems(email, u)).filter((i) => i.unread).length;
    res.fx = st.fx || null; res.chain = await chainCfg();
    if (['admin', 'ops', 'gm', 'ceo', 'auditor'].includes(pu.role)) {
      if (pu.role === 'admin') { try { await sweepRecords(); } catch (e) { console.error('sweep', e); } }
      const idx = await recIndex(), its = Object.values(idx.items).filter((x) => scopeOk(u, x)), crs = Object.values(await getJSON('chreqs', {}));
      res.recStats = { total: its.length, due: its.filter((x) => ['due', 'reversal_pending', 'adjust_pending'].includes(execNow(x))).length, notes: its.reduce((t, x) => t + (x.notes || []).filter((n) => n.status !== 'closed').length, 0),
        changes: crs.filter((c) => (pu.role === 'ops' && c.status === 'pending_ops' && c.ops && c.ops.email === email) || (pu.role === 'gm' && c.status === 'pending_gm') || (pu.role === 'ceo' && c.status === 'pending_ceo')).length };
    }
    if (pu.role === 'admin') { const us = Object.entries(await users()); res.users = us.filter(([, x]) => x.role === 'admin').map(([e, x]) => ({ email: e, name: x.name })); res.opsUsers = us.filter(([, x]) => x.role === 'ops' && x.active !== false).map(([e, x]) => ({ email: e, name: x.name, title: x.title || '' })); res.heads = Object.fromEntries(us.filter(([, x]) => x.role === 'manager' && x.active !== false).flatMap(([e, x]) => (x.heads || []).map((h) => [h, x.name]))); }
    return res;
  },
  async unlockData({ token, passphrase }) {
    await admin(token);
    await loadEnc(); let d; try { d = decrypt(passphrase); } catch { err('bad_key', 'مفتاح البيانات غير صحيح'); }
    await setJSON('data', d); BASE = null; SEED = null; await loadData(); return {};
  },
  async logView({ token, kind, ref }) { const { email, u } = await auth(token); await logVisit(email, u.name, String(kind || 'view').slice(0, 20), ref); return {}; },

  async submitEval({ token, rec = {} }) {
    await loadData();
    const { email, u } = await auth(token), pu = publicUser(email, u), dl = pu.depts;
    const e = SEED.emps.find((x) => x[0] === String(rec.empId)); if (!e) err('invalid', 'الموظف غير موجود');
    const job = JOBS[e[2]]; if (!job) err('invalid', 'وظيفة الموظف غير معرّفة');
    const dept = empDept(e); if (dl !== 'ALL' && !dl.includes(dept)) err('forbidden', 'هذا الموظف ليس ضمن قسمك');
    if (!TYPES[rec.type]) err('invalid', 'نوع التقييم غير صالح');
    const period = String(rec.period || '').slice(0, 20); if (!period) err('invalid', 'حدد الفترة');
    const a = (rec.a || []).map((v) => score(v, true)), b = (rec.b || []).map((v) => score(v, false));
    const ex0 = rec.id ? (await evals())[rec.id] : null, nk = ex0 ? ex0.k.length : job.b.kpis.length, nc = ex0 ? ex0.cw.length : SEED.crit.length;
    if (a.length !== nk || b.length !== nc) err('invalid', 'عدد الدرجات لا يطابق النموذج، حدّث الصفحة');
    if (a.every((v) => v === null)) err('invalid', 'يجب تقييم مؤشر أداء واحد على الأقل');
    const c = ex0 ? {} : calc(job.b.kpis, a, b, rec.type), clip = (s) => String(s || '').slice(0, 1500), n = rec.n || {};
    const all = await evals();
    let ex = rec.id && all[rec.id] ? all[rec.id] : null;
    if (!rec.id) ex = Object.values(all).find((x) => x.ev.email === email && x.emp.id === e[0] && x.type === rec.type && x.period === period && (!x.wf || x.wf.stage !== 'cancelled')) || null;
    if (ex && ex.ev.email !== email) err('forbidden', pu.role === 'admin' ? 'تعديل الموارد البشرية يتم من «تعديل الموارد البشرية» مع ذكر السبب' : 'هذه الاستمارة لمقيّم آخر');
    if (ex && (ex.status === 'signed' || (ex.wf && ex.wf.stage === 'done'))) err('locked', 'هذا التقييم معتمد ومحفوظ ولا يمكن تعديله. التصحيح يتم بطلب من سجل الموافقات الرسمية.');
    if (ex && ex.wf && ex.wf.stage === 'cancelled') err('locked', 'هذه الاستمارة ملغاة');
    if (ex && ex.wf && !['employee', 'returned'].includes(ex.wf.stage)) err('locked', 'التقييم قيد الاعتماد ولا يمكن تعديله الآن. راجع الموارد البشرية.');
    const sig = cleanSig(rec.sig) || (u.sig || ''); if (!sig) err('invalid', 'التوقيع الإلكتروني للمقيّم مطلوب');
    const fx = (await settings()).fx, pp = buildPurpose({ ...(rec.pp || {}), allowIncomplete: true }, e, fx, null);
    const ts = now(), id = ex ? ex.id : crypto.randomBytes(5).toString('hex').toUpperCase();
    const out = {
      id, created: ex ? ex.created : ts, updated: ts, submitted: ex ? (ex.submitted || ex.created) : ts, resubmitted: ex ? ts : '', type: rec.type, period,
      emp: { id: e[0], name: e[1], code: e[2], erpCode: erpCodeOf(e[2]), dept, br: e[4] || e[3], rep: e[6] || e[5] },
      a, b, ...c, n: { s: clip(n.s), d: clip(n.d), t: clip(n.t), g: clip(n.g) },
      pp, rcs: (Array.isArray(rec.rcs) ? rec.rcs : []).filter((x, i, a) => REC_KEYS.includes(x) && a.indexOf(x) === i),
      k: ex0 ? ex0.k : job.b.kpis.map((x) => ({ en: x.en, ar: x.ar, t_en: x.t_en, t_ar: x.t_ar, w: x.w })), cw: ex0 ? ex0.cw : SEED.crit.map((x) => [x[0], x[1], x[2]]),
      ev: { email: ex ? ex.ev.email : email, name: String(rec.evName || u.name).slice(0, 80), title: String(rec.evTitle || u.title || '').slice(0, 80) },
      status: ex ? ex.status : 'new', read: false, versions: ex ? ex.versions || [] : [], v: ex ? ex.v : 0,
    };
    if (ex0) Object.assign(out, calcWith(out.k, out.cw, a, b, rec.type));
    const xw = (ex && ex.wf) || {};
    out.wf = { stage: 'employee', ceo: false, round: xw.round || 0, ack: xw.ack || crypto.randomBytes(9).toString('base64url'), sig: {}, sigs: xw.sigs || [], log: xw.log || [], recalled: xw.recalled || null };
    const who = { name: u.name, email, cap: 'evaluator' };
    const changes = addVersion(out, who, ex ? 'resubmit' : 'submit', '', ex ? snapOf(ex) : null);
    pushSig(out, 'mgr', { name: out.ev.name, title: out.ev.title, email: out.ev.email, at: ts, img: sig }); out.wf.head = await headFor(out); out.wf.ops = null;
    logAct(out, who, ex ? 'resubmit' : 'submit', { changes, scoreFrom: ex ? ex.F : null, scoreTo: out.F, stFrom: ex ? ex.wf && ex.wf.stage : '', stTo: 'employee' });
    const sf = Object.values(await getJSON('selfs', {})).filter((x) => x.status === 'done' && x.emp.id === e[0] && x.type === rec.type && x.period === period).sort((a, b) => (a.submitted < b.submitted ? 1 : -1))[0];
    if (sf) out.self = { code: sf.code, a: sf.a, b: sf.b, A: sf.A, B: sf.B, F: sf.F, r: sf.r, n: sf.n, at: sf.submitted };
    all[id] = out; await setJSON('evals', all);
    await logVisit(email, u.name, ex ? 'eval-update' : 'eval-submit', e[0] + ' ' + period);
    try { await stageNotes(out, email); } catch (er) { console.error('notes', er); }
    return { eval: out };
  },
  async myEvals({ token }) { const { email } = await auth(token); return { evals: Object.values(await evals()).filter((x) => x.ev.email === email) }; },

  async listEvals({ token }) { await admin(token); return { evals: Object.values(await evals()).sort((a, b) => (a.updated < b.updated ? 1 : -1)) }; },
  async markEval({ token, id, status, read, archived }) {
    await admin(token); const all = await evals(); if (!all[id]) err('not_found', 'التقييم غير موجود');
    if (status !== undefined) { if (!STATUSES.includes(status)) err('invalid', 'حالة غير صالحة'); const w = all[id].wf || {}; if ((status === 'signed') !== (w.stage === 'done') && (status === 'signed' || all[id].status === 'signed')) err('locked', 'الاعتماد النهائي يتم عبر سلسلة الاعتماد فقط'); all[id].status = status; }
    if (read !== undefined) all[id].read = !!read;
    if (archived !== undefined) all[id].archived = !!archived;
    await setJSON('evals', all); return {};
  },
  async deleteEval({ token, id, reason, permanent }) {
    const me = await admin(token), all = await evals(); if (!all[id]) err('not_found', 'التقييم غير موجود');
    const r = all[id], w0 = r.wf || {}, guarded = !!r.recordRef || w0.round > 0 || ['done', 'cancelled', 'ops', 'gm', 'ceo'].includes(w0.stage);
    /* a form that was forwarded, approved, cancelled or archived: only the system owner deletes it, with a reason; it goes to the bin and can be restored */
    if (guarded && !isOwner(me.u)) err('locked', 'لا تُحذف استمارة أُحيلت للاعتماد أو اعتُمدت أو أُلغيت إلا من مالك النظام. استخدم «إلغاء» مع السبب.');
    if (permanent && !isOwner(me.u)) err('forbidden', 'الحذف النهائي لمالك النظام فقط');
    if (guarded || permanent) reason = needReason(reason);
    const ts = now(), who = { name: me.u.name, email: me.email, cap: capOf(me.u) };
    if (r.wf) logAct(r, who, 'deleted', { reason: reason || '', stFrom: w0.stage, stTo: 'deleted' });
    if (r.recordRef) { const idx = await recIndex(), it = idx.items[r.recordRef]; if (it) { it.sourceDeleted = { at: ts, by: me.u.name, email: me.email, reason, permanent: !!permanent }; await setJSON('records', idx); } }
    if (permanent) { await tombstone(r, me, reason); delete all[id]; await setJSON('evals', all); await logVisit(me.email, me.u.name, 'eval-purge', id + ' ' + reason.slice(0, 60)); return {}; }
    const t = await getJSON('trash', {}); t[id] = { ...r, deleted: ts, deletedBy: me.email, deletedReason: reason || '' }; delete all[id];
    await setJSON('trash', t); await setJSON('evals', all); await logVisit(me.email, me.u.name, 'eval-delete', id + (reason ? ' ' + reason.slice(0, 60) : '')); return {};
  },
  async saveJob({ token, job, isNew }) {
    await loadData(); const j = cleanJob(job || {}); const meJ = await editor(token, 'jd', [j.dept, JOBS[j.code] && JOBS[j.code].dept]);
    if (!/^[A-Z0-9][A-Z0-9-]{1,19}$/.test(j.code)) err('invalid', 'رمز الوظيفة غير صالح (أحرف إنجليزية وأرقام وشرطة، مثل LO-HR-05)');
    if (!SEED.depts.some((d) => d.no === j.dept)) err('invalid', 'اختر القسم');
    if (!j.ar && !j.en) err('invalid', 'اكتب المسمى الوظيفي');
    if (isNew && JOBS[j.code]) err('exists', 'يوجد وصف وظيفي بنفس الرمز');
    let newLink = null;
    if (isNew && SEED.erpTitles) {
      /* the ERP is the only source of titles: a new description is written for a title that exists there and has none yet */
      const want = String((job || {}).erpCode || '').trim().toUpperCase(), t = SEED.erpTitles.titles.find((x) => x.code.toUpperCase() === want);
      if (!t) err('invalid', 'اختر المسمى من قائمة مسميات الـ ERP. المسمى الجديد يُنشأ في الـ ERP أولاً ثم يظهر هنا.');
      if (Object.values(SEED.jobMap).some((m) => m && m.erp === t.code)) err('exists', 'لهذا المسمى وصف وظيفي في البوابة بالفعل');
      newLink = t;
    }
    if (!isNew && !JOBS[j.code]) err('not_found', 'الوصف الوظيفي غير موجود');
    checkKpis(j.b.kpis);
    const ed = await getJSON('edits', {}); ed.jobs = ed.jobs || {}; ed.jobs[j.code] = j;
    if (newLink) { const a = await auth(token); ed.jobMap = { ...(ed.jobMap || {}), [j.code]: { erp: newLink.code, name: newLink.name, dept: newLink.dept, old: j.code, method: 'new_jd', at: now(), by: a.u.name } }; }
    await setJSON('edits', ed);
    await logVisit(meJ.email, meJ.u ? meJ.u.name : meJ.email, isNew ? 'jd-new' : 'jd-save', j.code + ' ' + (j.ar || j.en));
    return { job: j };
  },
  /* ---------- job-description drafts: a proposed revision waits for review and approval; the live description changes
     only on approval, and the one it replaces is kept in the version history ---------- */
  async jdDraftGet({ token, code }) {
    await loadData(); await auth(token); const ed = await getJSON('edits', {}), all = ed.jdDrafts || {};
    const drafts = Object.values(all).filter((d) => d && (d.code === code || d.base === code)).map((d) => ({ ...d, empName: d.forEmp ? ((SEED.emps.find((e) => e[0] === d.forEmp) || [])[1] || '') : '' }));
    return { drafts, versions: ((ed.jdVersions || {})[code] || []).map((v) => ({ v: v.v, at: v.at, by: v.by, approvedBy: v.approvedBy, reason: v.reason, title: [v.job.ar, v.job.en] })) };
  },
  async jdVersionGet({ token, code, v }) {
    await loadData(); await auth(token); const ed = await getJSON('edits', {});
    const x = ((ed.jdVersions || {})[code] || []).find((y) => y.v === Number(v)); if (!x) err('not_found', 'الإصدار غير موجود');
    return { version: x };
  },
  /* a draft either revises a description in place, or (forEmp) proposes a new description for one employee only: on
     approval it is created and that employee alone moves to it; the old description stays as it is for everyone else */
  async jdDraftSave({ token, code, job, note, base, forEmp }) {
    await loadData(); code = String(code || '').trim().toUpperCase();
    const isNewJd = !JOBS[code];
    if (isNewJd) {
      if (!/^[A-Z0-9][A-Z0-9-]{1,19}$/.test(code)) err('invalid', 'رمز الوظيفة غير صالح');
      if (!JOBS[base]) err('invalid', 'حدد الوصف الحالي للموظف');
      const e = SEED.emps.find((x) => x[0] === String(forEmp || '')); if (!e) err('invalid', 'حدد الموظف');
      if (e[2] !== base) err('invalid', 'الموظف ليس على الوصف المحدد');
    }
    const j = cleanJob({ ...(job || {}), code }); const me = await editor(token, 'jd', [j.dept, isNewJd ? JOBS[base].dept : JOBS[code].dept]);
    if (!SEED.depts.some((d) => d.no === j.dept)) err('invalid', 'اختر القسم');
    if (!j.ar && !j.en) err('invalid', 'اكتب المسمى الوظيفي'); checkKpis(j.b.kpis);
    const ed = await getJSON('edits', {}); ed.jdDrafts = ed.jdDrafts || {}; const cur = ed.jdDrafts[code];
    if (cur && cur.status === 'review') err('locked', 'المسودة بانتظار الاعتماد. اطلب إعادتها للتعديل أولاً.');
    const ts = now(), who = { name: me.u.name, email: me.email };
    ed.jdDrafts[code] = { code, job: j, note: String(note || '').trim().slice(0, 600), status: 'draft', by: cur ? cur.by : who, at: cur ? cur.at : ts, updated: ts, editedBy: who,
      base: isNewJd ? base : '', forEmp: isNewJd ? String(forEmp) : '', log: [...(cur ? cur.log || [] : []), { at: ts, by: who.name, a: cur ? 'edited' : 'created' }].slice(-40) };
    await setJSON('edits', ed); await logVisit(me.email, me.u.name, 'jd-draft', code + ' ' + (j.ar || j.en));
    return { draft: ed.jdDrafts[code] };
  },
  async jdDraftSubmit({ token, code }) {
    await loadData(); const ed = await getJSON('edits', {}), d = (ed.jdDrafts || {})[code]; if (!d) err('not_found', 'لا توجد مسودة');
    const me = await editor(token, 'jd', [d.job.dept, JOBS[code] && JOBS[code].dept]); if (d.status === 'review') err('locked', 'المسودة محالة للاعتماد بالفعل');
    d.status = 'review'; d.submitted = now(); d.submittedBy = { name: me.u.name, email: me.email }; d.log.push({ at: d.submitted, by: me.u.name, a: 'submitted' });
    await setJSON('edits', ed); await logVisit(me.email, me.u.name, 'jd-draft-submit', code + ' ' + (d.job.ar || d.job.en));
    const to = [...(await roleEmails('gm')), ...(await roleEmails('admin'))].filter((e) => e !== lower(me.email) && e !== lower(d.by.email));
    await pushNotes(to.map((e) => [e, { k: 'task', t: 'مسودة وصف وظيفي بانتظار الاعتماد: ' + (d.job.ar || d.job.en), by: me.u.name, link: '#/jd/' + encodeURIComponent(d.base || code) }]));
    return { draft: d };
  },
  async jdDraftDecide({ token, code, decision, reason }) {
    await loadData(); const a = await auth(token), role = a.u.role;
    if (!(role === 'admin' || role === 'gm' || role === 'ceo')) err('forbidden', 'الاعتماد للمدير العام أو الرئيس التنفيذي أو مدير النظام');
    const ed = await getJSON('edits', {}), d = (ed.jdDrafts || {})[code]; if (!d) err('not_found', 'لا توجد مسودة');
    if (d.status !== 'review') err('invalid', 'المسودة لم تُحل للاعتماد بعد');
    const mine = [d.by.email, d.editedBy && d.editedBy.email, d.submittedBy && d.submittedBy.email].map(lower);
    if (mine.includes(lower(a.email))) err('forbidden', 'لا يعتمد المسودة من أعدّها أو عدّلها');
    const ts = now(), why = String(reason || '').trim().slice(0, 600);
    if (decision === 'return' || decision === 'reject') {
      if (why.length < 5) err('invalid', 'اكتب سبب الإعادة');
      d.status = 'draft'; d.log.push({ at: ts, by: a.u.name, a: 'returned', reason: why }); await setJSON('edits', ed);
      await logVisit(a.email, a.u.name, 'jd-draft-return', code + ' ' + why.slice(0, 50));
      await pushNotes([[d.by.email, { k: 'task', t: 'أُعيدت مسودة الوصف الوظيفي للتعديل: ' + (d.job.ar || d.job.en), by: a.u.name, link: '#/jd/' + encodeURIComponent(d.base || code) }]]);
      return { draft: d };
    }
    if (decision !== 'approve') err('invalid', 'قرار غير معروف');
    ed.jdVersions = ed.jdVersions || {}; const hist = ed.jdVersions[code] = ed.jdVersions[code] || [];
    if (JOBS[code]) hist.push({ v: hist.length + 1, at: ts, by: d.by.name, approvedBy: a.u.name, reason: d.note || why, job: JSON.parse(JSON.stringify(JOBS[code])) });
    ed.jobs = ed.jobs || {}; ed.jobs[code] = d.job;
    if (d.forEmp) {
      const e = SEED.emps.find((x) => x[0] === d.forEmp);
      if (e && e[2] === d.base) {
        ed.emps = ed.emps || {}; ed.profiles = ed.profiles || {}; const ne = [...e]; ne[2] = code; ed.emps[e[0]] = ne;
        const pf = ed.profiles[e[0]] = { ...(ed.profiles[e[0]] || (SEED.profiles || {})[e[0]] || {}) };
        pf.history = [...(pf.history || []), { d: ts, t: 'move', from: d.base, to: code, fd: JOBS[d.base] ? JOBS[d.base].dept : null, td: d.job.dept, by: a.email, why: 'اعتماد وصف وظيفي جديد' }].slice(-50);
        if (d.job.dept !== (JOBS[d.base] || {}).dept) pf.dept = d.job.dept;
      }
    }
    d.log.push({ at: ts, by: a.u.name, a: 'approved', reason: why }); delete ed.jdDrafts[code];
    await setJSON('edits', ed); await logVisit(a.email, a.u.name, 'jd-draft-approve', code + ' ' + (d.job.ar || d.job.en));
    await pushNotes([[d.by.email, { k: 'info', t: 'اعتُمد الوصف الوظيفي الجديد: ' + (d.job.ar || d.job.en) + ' — حدّث المسمى في الـ ERP', by: a.u.name, link: '#/jd/' + encodeURIComponent(d.base || code) }]]);
    return { approved: true, version: hist.length };
  },
  async jdDraftDiscard({ token, code }) {
    await loadData(); const ed = await getJSON('edits', {}), d = (ed.jdDrafts || {})[code]; if (!d) err('not_found', 'لا توجد مسودة');
    const me = await editor(token, 'jd', [d.job.dept]); if (d.status === 'review' && me.u.role !== 'admin') err('locked', 'المسودة محالة للاعتماد');
    delete ed.jdDrafts[code]; await setJSON('edits', ed); await logVisit(me.email, me.u.name, 'jd-draft-discard', code);
    return {};
  },
  async deleteJob({ token, code }) {
    await admin(token); await loadData(); if (!JOBS[code]) err('not_found', 'الوصف الوظيفي غير موجود');
    const n = SEED.emps.filter((e) => e[2] === code).length; if (n) err('in_use', 'لا يمكن حذف الوصف: عليه ' + n + ' موظف. انقلهم لوظيفة أخرى أولاً');
    const ed = await getJSON('edits', {}); ed.jobs = ed.jobs || {};
    if (BASE.jobs.some((x) => x.code === code)) ed.jobs[code] = null; else delete ed.jobs[code];
    await setJSON('edits', ed); return {};
  },
  async revertJob({ token, code }) {
    await admin(token); await loadData(); const ed = await getJSON('edits', {});
    if (!BASE.jobs.some((x) => x.code === code)) err('invalid', 'هذا وصف مضاف وليس له نسخة أصلية');
    if (ed.jobs) delete ed.jobs[code]; await setJSON('edits', ed); return {};
  },
  async saveEmp({ token, emp, isNew }) {
    await loadData(); const s = (v, n = 120) => String(v == null ? '' : v).trim().slice(0, n); emp = emp || {};
    const e = [s(emp.id, 30), s(emp.name), s(emp.code, 20), s(emp.br_en), s(emp.br_ar), s(emp.rep), s(emp.rep_ar)];
    if (isNew && !e[0]) e[0] = nextEmpId(e[3], e[4]);
    if (!e[0] || !e[1]) err('invalid', 'اكتب الاسم');
    const wantDept = emp.dept != null && emp.dept !== '' ? Number(emp.dept) : null;
    if (wantDept !== null && !SEED.depts.some((d) => d.no === wantDept)) err('invalid', 'القسم غير موجود');
    const mgrE = emp.mgrId ? SEED.emps.find((x) => x[0] === String(emp.mgrId)) : null; if (emp.mgrId && !mgrE) err('invalid', 'المدير المباشر غير موجود');
    if (mgrE && mgrE[0] === e[0]) err('invalid', 'لا يكون الموظف مديراً لنفسه');
    if (!JOBS[e[2]]) err('invalid', 'اختر الوظيفة');
    const old = SEED.emps.find((x) => x[0] === e[0]);
    if (isNew && old) err('exists', 'يوجد موظف بنفس الرقم الوظيفي'); if (!isNew && !old) err('not_found', 'الموظف غير موجود');
    const me = await editor(token, 'emp', [wantDept !== null ? wantDept : JOBS[e[2]].dept, old && empDept(old)]);
    const ed = await getJSON('edits', {}); ed.emps = ed.emps || {}; ed.profiles = ed.profiles || {}; ed.emps[e[0]] = e;
    const pf = { ...(ed.profiles[e[0]] || {}) }, f = emp.profile || {};
    for (const k of PROFILE_KEYS) if (f[k] !== undefined) pf[k] = s(f[k], k === 'notes' ? 1500 : 200);
    if (pf.empno) { pf.empno = String(pf.empno).replace(/\s+/g, ''); if (!/^[0-9A-Za-z-]{1,20}$/.test(pf.empno)) err('invalid', 'رقم الموظف غير صالح'); const dup = Object.keys(ed.profiles).find((k) => k !== e[0] && ed.emps[k] !== null && ed.profiles[k] && ed.profiles[k].empno === pf.empno); if (dup) err('exists', 'رقم الموظف ' + pf.empno + ' مسجّل لموظف آخر (' + dup + ')'); } else delete pf.empno;
    if (emp.title !== undefined) pf.title = s(emp.title, 120);
    if (wantDept !== null) { if (wantDept !== JOBS[e[2]].dept) pf.dept = wantDept; else if (pf.org !== 'chart') delete pf.dept; }
    if (emp.mgrId !== undefined) { if (mgrE) { pf.mgrId = mgrE[0]; pf.mgr = mgrE[1]; } else { delete pf.mgrId; } }
    pf.history = pf.history || [];
    if (isNew) pf.history.push({ d: now(), t: 'hire', to: e[2], by: me.email });
    else if (old[2] !== e[2]) pf.history.push({ d: now(), t: 'move', from: old[2], to: e[2], fd: empDept(old), td: JOBS[e[2]].dept, by: me.email });
    let renamed = null;
    if (!isNew && old[1] !== e[1]) { pf.history.push({ d: now(), t: 'rename', from: old[1], to: e[1], by: me.email }); renamed = renameRefs(ed, e[0], old[1], e[1]); }
    pf.history = pf.history.slice(-50); ed.profiles[e[0]] = pf;
    await setJSON('edits', ed);
    if (renamed) { Object.assign(renamed, await renameStored(e[0], old[1], e[1])); await logVisit(me.email, me.u ? me.u.name : me.email, 'emp-rename', e[0] + ': ' + old[1] + ' > ' + e[1]); }
    else await logVisit(me.email, me.u ? me.u.name : me.email, isNew ? 'emp-new' : 'emp-save', e[0] + ' ' + e[1]);
    return { emp: e, profile: pf, renamed };
  },
  async deleteEmp({ token, id }) {
    await loadData(); const old = SEED.emps.find((x) => x[0] === id); if (!old) err('not_found', 'الموظف غير موجود');
    const meD = await editor(token, 'emp', [empDept(old)]);
    const ed = await getJSON('edits', {}); ed.emps = ed.emps || {};
    if (BASE.emps.some((x) => x[0] === id)) ed.emps[id] = null; else delete ed.emps[id];
    await setJSON('edits', ed); await logVisit(meD.email, meD.u ? meD.u.name : meD.email, 'emp-delete', id + ' ' + old[1]); return {};
  },
  async saveDept({ token, dept, isNew }) {
    await admin(token); await loadData(); const s = (v) => String(v == null ? '' : v).trim().slice(0, 150);
    const no = isNew ? Math.max(0, ...SEED.depts.map((d) => d.no)) + 1 : Number(dept && dept.no);
    if (!isNew && !SEED.depts.some((d) => d.no === no)) err('not_found', 'القسم غير موجود');
    const d = { no, en: s(dept.en), ar: s(dept.ar), head: s(dept.head), head_ar: s(dept.head_ar), rep: s(dept.rep), rep_ar: s(dept.rep_ar) };
    if (!d.ar && !d.en) err('invalid', 'اكتب اسم القسم');
    const ed = await getJSON('edits', {}); ed.depts = ed.depts || {}; ed.depts[String(no)] = d; await setJSON('edits', ed);
    { const a = await auth(token); await logVisit(a.email, a.u.name, 'dept-save', no + ' ' + (d.ar || d.en)); }
    return { dept: d };
  },
  async setPhoto({ token, id, photo }) {
    await loadData(); const e = SEED.emps.find((x) => x[0] === id); if (!e) err('not_found', 'الموظف غير موجود');
    await editor(token, 'emp', [empDept(e)]);
    const ed = await getJSON('edits', {}); ed.profiles = ed.profiles || {}; const pf = ed.profiles[id] = ed.profiles[id] || {};
    if (photo) { if (typeof photo !== 'string' || !/^data:image\/(jpeg|png|webp);base64,/.test(photo) || photo.length > 300000) err('invalid', 'الصورة كبيرة جداً أو بصيغة غير مدعومة'); await setJSON('photo/' + id, { p: photo }); pf.ph = Date.now(); }
    else { await store().delete('photo/' + id); delete pf.ph; }
    await setJSON('edits', ed); return { ph: pf.ph || 0 };
  },
  async getPhoto({ token, id }) {
    await loadData(); const { email, u } = await auth(token), pu = publicUser(email, u); const e = SEED.emps.find((x) => x[0] === id); if (!e) err('not_found', 'الموظف غير موجود');
    if (pu.depts !== 'ALL' && !pu.depts.includes(empDept(e))) err('forbidden', 'هذا الموظف ليس ضمن قسمك');
    const r = await getJSON('photo/' + id, null); return { photo: r ? r.p : '' };
  },
  async saveOrgs({ token, orgs }) {
    await admin(token); const s = (v) => String(v == null ? '' : v).trim().slice(0, 120), o = orgs || {};
    const id = (v) => s(v).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20);
    const companies = (o.companies || []).map((c) => ({ id: id(c.id) || ('C' + Math.random().toString(36).slice(2, 7)), ar: s(c.ar), en: s(c.en), logo: typeof c.logo === 'string' && c.logo.startsWith('data:image/') && c.logo.length < 80000 ? c.logo : '' })).filter((c) => c.ar || c.en).slice(0, 50);
    const brands = (o.brands || []).map((c) => ({ id: id(c.id) || ('B' + Math.random().toString(36).slice(2, 7)), ar: s(c.ar), en: s(c.en), company: id(c.company) })).filter((c) => c.ar || c.en).slice(0, 100);
    const ed = await getJSON('edits', {}); ed.orgs = { companies, brands }; await setJSON('edits', ed); return { orgs: ed.orgs };
  },
  async saveCrit({ token, crit }) {
    await admin(token); await loadData(); const s = (v, n = 600) => String(v == null ? '' : v).trim().slice(0, n);
    const c = (Array.isArray(crit) ? crit : []).map((x) => [s(x[0], 120), s(x[1], 120), Math.round(Number(x[2]) * 100) / 100 || 0, s(x[3]), s(x[4])]).filter((x) => x[0] || x[1]);
    if (c.length < 1 || c.length > 15) err('invalid', 'عدد المعايير بين 1 و 15');
    const sum = c.reduce((t, x) => t + x[2], 0); if (c.some((x) => x[2] <= 0) || Math.abs(sum - 100) > 0.5) err('invalid', 'مجموع أوزان المعايير يجب أن يساوي 100% (الحالي ' + sum + '%)');
    const ed = await getJSON('edits', {}); ed.crit = c; await setJSON('edits', ed); return {};
  },
  /* ---------- employee self-assessment (link + code, no account needed) ---------- */
  async createSelf({ token, empId, type, period }) {
    await loadData(); const { email, u } = await auth(token), pu = publicUser(email, u);
    const e = SEED.emps.find((x) => x[0] === String(empId)); if (!e) err('not_found', 'الموظف غير موجود');
    const job = JOBS[e[2]], dept = empDept(e); if (pu.depts !== 'ALL' && !pu.depts.includes(dept)) err('forbidden', 'هذا الموظف ليس ضمن قسمك');
    if (!TYPES[type]) err('invalid', 'نوع التقييم غير صالح'); period = String(period || '').slice(0, 20); if (!period) err('invalid', 'حدد الفترة');
    const all = await getJSON('selfs', {});
    const open = Object.values(all).find((x) => x.emp.id === e[0] && x.type === type && x.period === period && x.status === 'open'); if (open) return { self: open };
    const code = crypto.randomBytes(9).toString('base64url');
    const x = { code, emp: { id: e[0], name: e[1], code: e[2], dept }, type, period, by: email, byName: u.name, created: now(), status: 'open',
      k: job.b.kpis.map((k) => ({ en: k.en, ar: k.ar, t_en: k.t_en, t_ar: k.t_ar, w: k.w })), cw: SEED.crit.map((c) => [c[0], c[1], c[2], c[3], c[4]]) };
    all[code] = x; await setJSON('selfs', all); await logVisit(email, u.name, 'self-request', e[0] + ' ' + period); return { self: x };
  },
  async listSelf({ token }) {
    await loadData(); const { email, u } = await auth(token), pu = publicUser(email, u);
    return { selfs: Object.values(await getJSON('selfs', {})).filter((x) => pu.depts === 'ALL' || pu.depts.includes(x.emp.dept)).sort((a, b) => (a.created < b.created ? 1 : -1)) };
  },
  async deleteSelf({ token, code }) {
    const { email, u } = await auth(token), pu = publicUser(email, u), all = await getJSON('selfs', {}), x = all[code]; if (!x) err('not_found', 'الطلب غير موجود');
    if (pu.role !== 'admin' && x.by !== email) err('forbidden', 'يمكن حذف الطلب من منشئه أو الموارد البشرية');
    delete all[code]; await setJSON('selfs', all); return {};
  },
  async selfForm({ code }) {
    const x = (await getJSON('selfs', {}))[String(code || '')]; if (!x) err('not_found', 'الرابط غير صالح أو انتهت صلاحيته');
    const st = await settings();
    return { self: { emp: x.emp, type: x.type, period: x.period, k: x.k, cw: x.cw, status: x.status, a: x.a, b: x.b, n: x.n, F: x.F, r: x.r, submitted: x.submitted, byName: x.byName }, settings: publicSettings(st) };
  },
  async selfSubmit({ code, a, b, n }) {
    const all = await getJSON('selfs', {}), x = all[String(code || '')]; if (!x) err('not_found', 'الرابط غير صالح أو انتهت صلاحيته');
    if (x.status === 'done') err('locked', 'تم إرسال التقييم الذاتي مسبقاً');
    a = (a || []).map((v) => score(v, true)); b = (b || []).map((v) => score(v, false));
    if (a.length !== x.k.length || b.length !== x.cw.length) err('invalid', 'أكمل جميع الدرجات');
    if (a.every((v) => v === null)) err('invalid', 'قيّم مؤشراً واحداً على الأقل');
    let sw = 0, ss = 0; x.k.forEach((k, i) => { if (a[i] !== null) { sw += k.w; ss += k.w * a[i]; } });
    let bw = 0, bs = 0; x.cw.forEach((c, i) => { bw += c[2]; bs += c[2] * b[i]; });
    const r1 = (v) => Math.round(v * 10) / 10, A = r1(ss / sw * 10), B = r1(bs / bw * 10), F = r1(0.6 * A + 0.4 * B);
    const clip = (v) => String(v || '').slice(0, 1500); n = n || {};
    Object.assign(x, { a, b, A, B, F, r: F >= 85 ? 3 : F >= 70 ? 2 : F >= 55 ? 1 : 0, n: { ach: clip(n.ach), ch: clip(n.ch), t: clip(n.t), g: clip(n.g) }, status: 'done', submitted: now() });
    await setJSON('selfs', all);
    const ev = await evals(); let ch = false;
    for (const r of Object.values(ev)) if (r.emp.id === x.emp.id && r.type === x.type && r.period === x.period) { r.self = { code: x.code, a, b, A, B, F, r: x.r, n: x.n, at: x.submitted }; ch = true; }
    if (ch) await setJSON('evals', ev);
    return { F, r: x.r };
  },
  /* ---------- approvals: employee › HR review › GM final approval › (CEO, optional) ---------- */
  async setMySig({ token, img }) {
    const { email, all } = await auth(token); const s = img ? cleanSig(img) : ''; if (img && !s) err('invalid', 'التوقيع غير صالح');
    all[email].sig = s; await setJSON('users', all); return { sig: s };
  },
  async ackForm({ code }) {
    const r = Object.values(await evals()).find((x) => x.wf && x.wf.ack === String(code || '')); if (!r) err('not_found', 'الرابط غير صالح أو انتهت صلاحيته');
    const st = await settings();
    return { eval: { id: r.id, emp: r.emp, type: r.type, period: r.period, k: r.k, cw: r.cw, a: r.a, b: r.b, A: r.A, B: r.B, F: r.F, r: r.r, n: r.n, pp: r.pp, ev: { name: r.ev.name, title: r.ev.title }, stage: r.wf.stage, empSig: r.wf.sig.emp || null }, settings: publicSettings(st) };
  },
  async ackSign({ code, img, note }) {
    const all = await evals(), r = Object.values(all).find((x) => x.wf && x.wf.ack === String(code || '')); if (!r) err('not_found', 'الرابط غير صالح أو انتهت صلاحيته');
    if (r.wf.stage !== 'employee') err('locked', 'تم توقيع هذا التقييم مسبقاً');
    const sig = cleanSig(img); if (!sig) err('invalid', 'التوقيع مطلوب'); const ts = now();
    pushSig(r, 'emp', { name: r.emp.name, at: ts, img: sig }); r.n.e = String(note || '').slice(0, 1500); r.wf.head = await headFor(r); afterEmployee(r); r.read = false; r.updated = ts;
    logAct(r, { name: r.emp.name, email: '', cap: 'employee' }, 'employee-sign', { stFrom: 'employee', stTo: r.wf.stage }); await setJSON('evals', all);
    try { await pushNotes([[r.ev.email, { k: 'info', t: 'وقّع الموظف على استمارة التقييم', b: r.emp.name + ' — ' + r.period, a: 'wf-employee', link: '#/mine', ref: r.id }]]); await stageNotes(r, ''); } catch (er) { console.error('notes', er); }
    return { stage: r.wf.stage };
  },
  async wfAction({ token, id, act, img, note, ceo, ops, v, round }) {
    await loadData(false);
    const { email, u } = await auth(token), role = roleOf(u), all = await evals(), r = all[id]; if (!r) err('not_found', 'التقييم غير موجود');
    const ts = now(), sig = cleanSig(img) || u.sig || '', who = { name: u.name, title: u.title || '', email, at: ts, img: sig }, actor = { name: u.name, email, cap: capOf(u) };
    note = String(note || '').slice(0, 600); const from = r.wf.stage;
    const need = (st, roles) => { if (!roles.includes(role)) err('forbidden', 'ليست لديك صلاحية هذا الإجراء'); if (!st.includes(r.wf.stage)) err('invalid', 'المرحلة الحالية: ' + WF_NAMES[r.wf.stage]); };
    const needSig = () => { if (!sig) err('invalid', 'التوقيع الإلكتروني مطلوب'); };
    /* an approval is bound to the version and round it reviewed */
    const bound = () => { if (Number(v) !== r.v || Number(round) !== r.wf.round) err('stale_version', 'تغيّرت الاستمارة بعد فتحها (النسخة الحالية ' + r.v + '). حدّث الصفحة وراجع النسخة الأخيرة قبل الاعتماد.'); };
    const inv = involved(r), sep = (list) => { if (list.filter(Boolean).includes(email)) err('forbidden', 'فصل المهام: لا يعتمد من أحال الاستمارة أو عدّلها أو اعتمدها في مرحلة سابقة'); };
    const mine = (k) => { if (!(r.wf[k] && r.wf[k].email === email)) err('forbidden', 'هذه الاستمارة مسندة إلى ' + ((r.wf[k] && r.wf[k].name) || 'شخص آخر')); };
    const clear = (...ks) => { for (const k of ks) delete r.wf.sig[k]; };
    if (act === 'paper_ack') {
      /* the employee signed on paper: HR records it, the chain continues to the department head */
      need(['employee'], ['admin']); pushSig(r, 'emp', { name: r.emp.name, at: ts, paper: true, by: u.name }); r.wf.head = await headFor(r); afterEmployee(r);
    } else if (act === 'head_approve') { need(['head'], ['manager']); mine('head'); bound(); sep([inv.evaluator, ...inv.editors]); needSig(); pushSig(r, 'head', who); r.wf.stage = 'hr'; r.read = false; }
    else if (act === 'head_return') { need(['head'], ['manager']); mine('head'); r.wf.stage = 'returned'; r.wf.sig = { mgr: r.wf.sig.mgr }; }
    else if (act === 'hr_forward') {
      need(['hr'], ['admin']); needSig();
      if (r.pp && r.pp.incomplete) err('invalid', 'أكمل بيانات الزيادة (الراتب الأساسي والعملة) من «تعديل الموارد البشرية» قبل الإحالة');
      let op = null; const cfg = await chainCfg();
      if (ops && !cfg.ops) err('invalid', 'خطوة مدير العمليات معطّلة من مالك النظام');
      if (ceo && !cfg.ceo) err('invalid', 'مصادقة الرئيس التنفيذي معطّلة من مالك النظام');
      if (ops) {
        const ou = (await users())[lower(ops)]; if (!ou || ou.role !== 'ops' || ou.active === false) err('invalid', 'مدير العمليات المختار غير موجود أو غير فعّال');
        if (lower(ops) === r.ev.email) err('forbidden', 'فصل المهام: مدير العمليات هو مقيّم هذه الاستمارة');
        op = { email: lower(ops), name: ou.name, title: ou.title || '' };
      }
      r.wf.round = (r.wf.round || 0) + 1; clear('ops', 'gm', 'ceo');
      pushSig(r, 'hr', who); r.wf.ceo = !!ceo; r.wf.ops = op; r.wf.stage = op ? 'ops' : 'gm';
    } else if (act === 'hr_return') { need(['hr'], ['admin']); r.wf.stage = 'returned'; r.wf.sig = { mgr: r.wf.sig.mgr }; }
    else if (act === 'ops_approve') { need(['ops'], ['ops']); mine('ops'); bound(); sep([inv.evaluator, inv.head, inv.forwarder, ...inv.editors]); needSig(); pushSig(r, 'ops', who); r.wf.stage = 'gm'; }
    else if (act === 'ops_return') { need(['ops'], ['ops']); mine('ops'); r.wf.stage = 'hr'; clear('hr', 'ops'); }
    else if (act === 'gm_approve') { need(['gm'], ['gm']); bound(); sep([inv.head, inv.forwarder, inv.ops, ...inv.editors]); needSig(); pushSig(r, 'gm', who); r.wf.stage = r.wf.ceo ? 'ceo' : 'done'; }
    else if (act === 'gm_return') { need(['gm'], ['gm']); r.wf.stage = 'hr'; clear('hr', 'ops'); }
    else if (act === 'ceo_approve') { need(['ceo'], ['ceo']); bound(); sep([inv.head, inv.forwarder, inv.ops, inv.gm, ...inv.editors]); needSig(); pushSig(r, 'ceo', who); r.wf.stage = 'done'; }
    else if (act === 'ceo_return') { need(['ceo'], ['ceo']); r.wf.stage = 'hr'; clear('hr', 'ops', 'gm'); }
    else if (act === 'set_ceo') { need(['hr', 'employee', 'head'], ['admin']); if (ceo && !(await chainCfg()).ceo) err('invalid', 'مصادقة الرئيس التنفيذي معطّلة من مالك النظام'); r.wf.ceo = !!ceo; }
    else err('bad_action', 'إجراء غير معروف');
    if (r.wf.stage === 'done') { r.status = 'signed'; r.doneAt = ts; }
    logAct(r, actor, act, { note, stFrom: from, stTo: r.wf.stage }); r.updated = ts;
    if (r.wf.stage === 'done') { try { await archiveEval(r); } catch (e) { console.error('archive', e); } }
    await setJSON('evals', all);
    await logVisit(email, u.name, 'wf-' + act, r.emp.id);
    if (r.wf.stage !== from) { try { await stageNotes(r, email); } catch (er) { console.error('notes', er); } }
    return { eval: r };
  },
  async myBox({ token }) { const { email, u } = await auth(token); const items = await boxItems(email, u); return { items, unread: items.filter((i) => i.unread).length }; },
  async boxSeen({ token, keys }) {
    const { email, u } = await auth(token), items = await boxItems(email, u), want = keys === 'all' ? null : new Set((Array.isArray(keys) ? keys : []).map(String));
    const all = await getJSON('seen', {}), m = all[email] || {};
    for (const i of items) if (!want || want.has(i.key)) m[i.key] = i.at;
    all[email] = m; await setJSON('seen', all); return { unread: items.filter((i) => !m[i.key] || m[i.key] < i.at).length };
  },
  async listApprovals({ token }) {
    const { email, u } = await auth(token), role = roleOf(u); const l = Object.values(await evals());
    let out = [];
    if (role === 'admin') out = l.filter((x) => x.wf && x.wf.stage !== 'done' && x.wf.stage !== 'cancelled');
    else if (role === 'gm') out = l.filter((x) => x.wf && (x.wf.stage === 'gm' || (x.wf.sig.gm && x.wf.sig.gm.email === email)));
    else if (role === 'ceo') out = l.filter((x) => x.wf && (x.wf.stage === 'ceo' || (x.wf.sig.ceo && x.wf.sig.ceo.email === email)));
    else if (role === 'ops') out = l.filter((x) => x.wf && x.wf.ops && x.wf.ops.email === email);
    else out = l.filter((x) => x.wf && (x.ev.email === email || (x.wf.head && x.wf.head.email === email && !x.wf.head.skipped)));
    return { evals: out.sort((a, b) => (a.updated < b.updated ? 1 : -1)) };
  },
  async listTrash({ token }) { await admin(token); return { evals: Object.values(await getJSON('trash', {})).sort((a, b) => (a.deleted < b.deleted ? 1 : -1)) }; },
  async restoreEval({ token, id }) {
    await admin(token); const t = await getJSON('trash', {}), all = await evals(); if (!t[id]) err('not_found', 'التقييم غير موجود في السلة');
    if (all[id]) err('exists', 'يوجد تقييم أحدث لنفس الموظف والنوع والفترة — احذفه أولاً ثم استرجع هذا');
    const r = { ...t[id] }; delete r.deleted; delete r.deletedBy; delete r.deletedReason; all[id] = r; delete t[id];
    if (r.recordRef) { const idx = await recIndex(), it = idx.items[r.recordRef]; if (it && it.sourceDeleted) { delete it.sourceDeleted; await setJSON('records', idx); } }
    await setJSON('evals', all); await setJSON('trash', t); return { eval: r };
  },
  async purgeEval({ token, id }) {
    const me = await admin(token); if (!isOwner(me.u)) err('forbidden', 'الحذف النهائي لمالك النظام فقط'); let t = await getJSON('trash', {});
    const gone = id === '*' ? Object.values(t) : t[id] ? [t[id]] : null; if (!gone) err('not_found', 'التقييم غير موجود في السلة');
    for (const r of gone) { await tombstone(r, me, r.deletedReason || 'حذف نهائي من سلة المحذوفات'); delete t[r.id]; }
    if (gone.some((r) => r.recordRef)) { const idx = await recIndex(); for (const r of gone) { const it = r.recordRef && idx.items[r.recordRef]; if (it) it.sourceDeleted = { ...(it.sourceDeleted || { at: now(), by: me.u.name, reason: r.deletedReason || '' }), permanent: true }; } await setJSON('records', idx); }
    await setJSON('trash', t); await logVisit(me.email, me.u.name, 'eval-purge', id === '*' ? 'all ' + gone.length : id); return {};
  },

  /* ---------- v3: exchange rate, raise preview ---------- */
  /* the owner controls the approval chain, and can move forms already in progress onto it */
  async saveChain({ token, chain = {} }) {
    const { email, u } = await admin(token); if (!isOwner(u)) err('forbidden', 'سلسلة الاعتماد يتحكم بها مالك النظام فقط');
    const st = await getJSON('settings', {}), c = Object.fromEntries(Object.keys(CHAIN_DEF).map((k) => [k, chain[k] !== undefined ? !!chain[k] : (st.chain || CHAIN_DEF)[k] !== false]));
    st.chain = c; st.chainLog = (st.chainLog || []).concat([{ at: now(), by: u.name, email, chain: c }]).slice(-100); await setJSON('settings', st);
    await logVisit(email, u.name, 'chain-settings', JSON.stringify(c)); return { chain: c };
  },
  async chainInflight({ token, apply, ids }) {
    await loadData(false); const { email, u } = await admin(token); if (!isOwner(u)) err('forbidden', 'تطبيق السلسلة على الاستمارات الجارية لمالك النظام فقط');
    const all = await evals(), out = [], want = Array.isArray(ids) ? new Set(ids.map(String)) : null, ts = now();
    for (const r of Object.values(all)) {
      const w = r.wf; if (!w || !['hr', 'ops', 'gm', 'ceo'].includes(w.stage) || w.sig.head) continue;
      const h = await headFor(r); if (!h.email || h.skipped) continue;
      out.push({ id: r.id, emp: r.emp, period: r.period, type: r.type, stage: w.stage, head: h, ev: r.ev.name });
      if (apply && (!want || want.has(r.id))) {
        const from = w.stage; w.head = h; w.stage = 'head'; for (const k of ['hr', 'ops', 'gm', 'ceo']) delete w.sig[k]; r.updated = ts;
        logAct(r, { name: u.name, email, cap: capOf(u) }, 'chain_applied', { reason: 'تطبيق سلسلة الاعتماد الجديدة: تمر الاستمارة على مدير القسم ثم تُحال من جديد', stFrom: from, stTo: 'head' });
      }
    }
    if (apply) { await setJSON('evals', all); await logVisit(email, u.name, 'chain-apply', String(want ? want.size : out.length)); }
    return { items: out, applied: apply ? out.filter((x) => !want || want.has(x.id)).length : 0 };
  },
  /* ---------- org structure: placement report and manual placement ---------- */
  async orgReport({ token }) { await admin(token); const ed = await getJSON('edits', {}); return { report: ed.orgReport || null }; },
  async setOrg({ token, empId, dept, unit, title, mgr }) {
    await loadData(); const { email, u } = await admin(token), e = SEED.emps.find((x) => x[0] === String(empId)); if (!e) err('not_found', 'الموظف غير موجود');
    dept = Number(dept); if (dept && !SEED.depts.some((d) => d.no === dept)) err('invalid', 'القسم غير موجود');
    const s = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
    const ed = await getJSON('edits', {}); ed.profiles = ed.profiles || {}; const pf = { ...(ed.profiles[e[0]] || {}) }, from = empDept(e);
    if (dept) pf.dept = dept; else delete pf.dept;
    pf.unit = s(unit, 120); pf.title = s(title, 120); pf.mgr = s(mgr, 120); pf.org = 'manual';
    if (from !== (dept || (JOBS[e[2]] || {}).dept)) pf.history = [...(pf.history || []), { d: now(), t: 'org', fd: from, td: dept || (JOBS[e[2]] || {}).dept, unit: pf.unit, by: email }].slice(-50);
    ed.profiles[e[0]] = pf;
    if (pf.mgr) { ed.emps = ed.emps || {}; ed.emps[e[0]] = [e[0], e[1], e[2], e[3], e[4], pf.mgr, pf.mgr]; }
    if (ed.orgReport) { const R = ed.orgReport; R.unmatched = (R.unmatched || []); R.notInChart = (R.notInChart || []).filter((x) => x.id !== e[0]); R.manual = (R.manual || []).concat([{ id: e[0], name: e[1], d: dept, u: pf.unit, at: now(), by: u.name }]).slice(-500); }
    await setJSON('edits', ed); await logVisit(email, u.name, 'org-set', e[0] + ' > ' + dept); return { profile: pf };
  },
  async orgResolve({ token, chartName, empId }) {
    /* a chart name that did not match: HR picks the employee, the chart placement is applied to him */
    const { u } = await admin(token), ed = await getJSON('edits', {}), R = ed.orgReport; if (!R) err('not_found', 'لا يوجد تقرير هيكل');
    const p = [...(R.unmatched || []), ...(R.ambiguous || [])].find((x) => x.n === chartName); if (!p) err('not_found', 'الاسم غير موجود في قائمة غير المطابَق');
    const r = await R_.setOrg({ token, empId, dept: p.d, unit: p.u, title: p.t, mgr: '' });
    const ed2 = await getJSON('edits', {}); const R2 = ed2.orgReport; R2.unmatched = (R2.unmatched || []).filter((x) => x.n !== chartName); R2.ambiguous = (R2.ambiguous || []).filter((x) => x.n !== chartName);
    R2.matched = (R2.matched || []).concat([{ n: chartName, id: String(empId), d: p.d, u: p.u, s: 0, by: u.name }]); await setJSON('edits', ed2); return r;
  },

  /* ---------- signed paper forms: every user uploads for the employees in his scope; the admin reviews and approves ---------- */
  async signedUpload({ token, file = {} }) {
    await loadData(); const { email, u } = await signedUser(token), adm = u.role === 'admin', inD = deptScope(email, u);
    const d = String(file.data || ''); if (!/^data:(application\/pdf|image\/(jpeg|png|webp));base64,/.test(d)) err('invalid', 'الصيغ المقبولة: PDF أو صورة');
    if (d.length > 5_500_000) err('too_large', 'الملف أكبر من 4 ميغابايت — صغّره أو قسّمه');
    const all = await evals(), e = file.empId ? SEED.emps.find((x) => x[0] === String(file.empId)) : null; if (file.empId && !e) err('invalid', 'الموظف غير موجود');
    if (!adm && !e) err('invalid', 'حدّد الموظف صاحب الملف');
    if (!adm && !inD(empDept(e))) err('forbidden', 'هذا الموظف ليس ضمن أقسامك');
    const kind = file.kind === 'jd' ? 'jd' : file.evalId ? 'eval' : 'other';
    const ev = kind !== 'jd' && file.evalId ? all[String(file.evalId)] : null; if (kind !== 'jd' && file.evalId && !ev) err('invalid', 'الاستمارة غير موجودة');
    if (ev && e && ev.emp.id !== e[0]) err('invalid', 'الاستمارة لا تخص هذا الموظف');
    const emp = e || (ev ? SEED.emps.find((x) => x[0] === ev.emp.id) : null);
    const id = 'SD' + crypto.randomBytes(5).toString('hex').toUpperCase(), ts = now();
    await setJSON('sdoc/' + id, { d });
    const item = { id, file: String(file.name || '').slice(0, 160), mime: d.slice(5, d.indexOf(';')), size: Math.round(d.length * 0.75), at: ts, by: u.name, email,
      kind, empId: emp ? emp[0] : '', empName: emp ? emp[1] : '', dept: emp ? empDept(emp) : 0, evalId: ev ? ev.id : '', period: ev ? ev.period : '', type: ev ? ev.type : '', how: ['filename', 'ocr', 'manual'].includes(file.how) ? file.how : emp ? 'manual' : '',
      st: adm ? 'approved' : 'pending' };
    if (adm) Object.assign(item, { revBy: u.name, revAt: ts });
    const idx = await getJSON('signed', {}); idx[id] = item; await setJSON('signed', idx);
    if (ev && adm) await linkPaper(all, ev, item, u, email);
    await logVisit(email, u.name, 'signed-upload', id + ' ' + (item.empId || 'unassigned') + (adm ? '' : ' pending'));
    if (!adm) { try { await pushNotes((await roleEmails('admin')).map((e) => [e, { k: 'task', t: 'مستند موقّع بانتظار مراجعتك', b: (item.empName || item.file) + ' — من ' + u.name, a: 'signed-upload', link: '#/signed', ref: id }])); } catch (er) { console.error('notes', er); } }
    return { item };
  },
  async signedList({ token }) {
    await loadData(); const { email, u } = await signedUser(token), inD = deptScope(email, u), adm = u.role === 'admin';
    const items = Object.values(await getJSON('signed', {})).map(sgState).filter((x) => adm || x.email === email || (x.empId && inD(sgDept(x))));
    return { items: items.sort((a, b) => (a.at < b.at ? 1 : -1)) };
  },
  async signedGet({ token, id }) {
    await loadData(); const { email, u } = await signedUser(token), it = (await getJSON('signed', {}))[id]; if (!it || !sgCanSee(email, u, it)) err('not_found', 'الملف غير موجود');
    const f = await getJSON('sdoc/' + id, null); if (!f) err('not_found', 'محتوى الملف غير موجود'); await logVisit(email, u.name, 'signed-open', id); return { item: sgState(it), data: f.d };
  },
  async signedAssign({ token, id, empId, evalId }) {
    await loadData(); const { email, u } = await admin(token), idx = await getJSON('signed', {}), it = idx[id]; if (!it) err('not_found', 'الملف غير موجود');
    const all = await evals(), e = SEED.emps.find((x) => x[0] === String(empId)); if (!e) err('invalid', 'الموظف غير موجود');
    const ev = evalId && it.kind !== 'jd' ? all[String(evalId)] : null; if (evalId && it.kind !== 'jd' && (!ev || ev.emp.id !== e[0])) err('invalid', 'الاستمارة لا تخص هذا الموظف');
    if (it.evalId && all[it.evalId] && all[it.evalId].paper && all[it.evalId].paper.doc === id) delete all[it.evalId].paper;
    Object.assign(it, { empId: e[0], empName: e[1], dept: empDept(e), evalId: ev ? ev.id : '', period: ev ? ev.period : '', type: ev ? ev.type : '', how: 'manual', assignedBy: u.name, assignedAt: now() });
    if (ev && sgState(it).st === 'approved') ev.paper = { doc: id, at: now(), by: u.name };
    await setJSON('signed', idx); await setJSON('evals', all); await logVisit(email, u.name, 'signed-assign', id + ' > ' + e[0]); return { item: it };
  },
  async signedReview({ token, act, ids, empId, dept, all: every, reason }) {
    /* the admin approves or rejects what the users uploaded: chosen files, one employee, one department, or everything waiting */
    await loadData(); const { email, u } = await admin(token);
    if (!['approve', 'reject'].includes(act)) err('invalid', 'إجراء غير معروف');
    if (act === 'reject') reason = needReason(reason);
    const idx = await getJSON('signed', {}), want = Array.isArray(ids) ? new Set(ids.map(String)) : null;
    if (!want && !empId && !dept && every !== true) err('invalid', 'حدّد الملفات أو الموظف أو القسم');
    const pick = Object.values(idx).filter((x) => sgState(x).st === 'pending' && (want ? want.has(x.id) : empId ? x.empId === String(empId) : dept ? sgDept(x) === Number(dept) : true));
    if (!pick.length) err('not_found', 'لا توجد ملفات بانتظار المراجعة بهذا الاختيار');
    const evs = await evals(), ts = now(); let linked = 0;
    for (const it of pick) {
      Object.assign(it, { st: act === 'approve' ? 'approved' : 'rejected', revBy: u.name, revEmail: email, revAt: ts }); if (act === 'reject') it.revNote = reason; else delete it.revNote;
      if (act === 'approve' && it.evalId && evs[it.evalId] && it.kind !== 'jd') { await linkPaper(evs, evs[it.evalId], it, u, email, true); linked++; }
    }
    await setJSON('signed', idx); if (linked) await setJSON('evals', evs);
    try {
      const per = {}; for (const it of pick) if (it.email && lower(it.email) !== lower(email)) (per[lower(it.email)] = per[lower(it.email)] || []).push(it);
      await pushNotes(Object.entries(per).map(([e, l]) => [e, { k: 'info', t: act === 'approve' ? 'اعتُمدت مستنداتك الموقّعة' : 'رُفضت مستنداتك الموقّعة', b: l.length + ' ملف: ' + l.slice(0, 3).map((x) => x.empName || x.file).join('، ') + (act === 'reject' ? ' — السبب: ' + reason : ''), a: 'signed-' + act, link: '#/signed' }]));
    } catch (er) { console.error('notes', er); }
    await logVisit(email, u.name, 'signed-' + act, pick.length + (want ? ' files' : empId ? ' emp ' + empId : dept ? ' dept ' + dept : ' all') + (reason ? ' ' + reason.slice(0, 40) : ''));
    return { count: pick.length, items: pick };
  },
  async signedDelete({ token, id, reason }) {
    const { email, u } = await signedUser(token); reason = needReason(reason); const idx = await getJSON('signed', {}), it = idx[id]; if (!it) err('not_found', 'الملف غير موجود');
    if (u.role !== 'admin' && !(it.email === email && sgState(it).st !== 'approved')) err('forbidden', 'يحذف الرافع ملفه قبل اعتماده فقط');
    const all = await evals(); if (it.evalId && all[it.evalId] && all[it.evalId].paper && all[it.evalId].paper.doc === id) { delete all[it.evalId].paper; await setJSON('evals', all); }
    delete idx[id]; await setJSON('signed', idx); await store().delete('sdoc/' + id); await logVisit(email, u.name, 'signed-delete', id + ' ' + reason.slice(0, 60)); return {};
  },

  /* ---------- educational library: presentations (PDF) and videos for everyone signed in ---------- */
  async libList({ token }) {
    const { u } = await auth(token), idx = await getJSON('library', {});
    const items = Object.values(idx).filter((x) => x.st === 'ready' || u.role === 'admin').sort((a, b) => (a.order || 0) - (b.order || 0) || (a.at < b.at ? 1 : -1));
    return { items, cats: LIB_CATS };
  },
  async libBegin({ token, meta = {} }) {
    const { email, u } = await admin(token), s = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
    const mime = s(meta.mime, 60), size = Number(meta.size), chunks = Number(meta.chunks);
    if (!LIB_MIME.includes(mime)) err('invalid', 'الصيغ المقبولة: PDF أو فيديو MP4/WebM أو صورة');
    if (!(size > 0 && size <= LIB_MAX)) err('too_large', 'أقصى حجم للملف 80 ميغابايت');
    if (!(Number.isInteger(chunks) && chunks >= 1 && chunks === Math.ceil(size / LIB_CHUNK))) err('invalid', 'تقسيم الملف غير صحيح');
    const title = s(meta.title, 160); if (title.length < 3) err('invalid', 'اكتب عنواناً للمادة');
    const id = 'LB' + crypto.randomBytes(5).toString('hex').toUpperCase();
    const item = { id, title, desc: s(meta.desc, 600), cat: LIB_CATS.some((c) => c[0] === meta.cat) ? meta.cat : 'guide', file: s(meta.name, 160), mime, size, chunks, st: 'uploading', at: now(), by: u.name, email, order: Number(meta.order) || 0 };
    const th = String(meta.thumb || ''); if (/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(th) && th.length < 200000) item.thumb = th;
    const idx = await getJSON('library', {}); idx[id] = item; await setJSON('library', idx); return { item, chunk: LIB_CHUNK };
  },
  async libChunk({ token, id, n, data }) {
    await admin(token); const it = (await getJSON('library', {}))[id]; if (!it) err('not_found', 'المادة غير موجودة');
    if (it.st !== 'uploading') err('invalid', 'اكتمل رفع هذه المادة'); n = Number(n);
    if (!(Number.isInteger(n) && n >= 0 && n < it.chunks)) err('invalid', 'رقم الجزء غير صحيح');
    const d = String(data || ''); if (!/^[A-Za-z0-9+/]*={0,2}$/.test(d) || !d.length) err('invalid', 'محتوى الجزء غير صالح');
    const want = n < it.chunks - 1 ? LIB_CHUNK : it.size - LIB_CHUNK * (it.chunks - 1); if (Buffer.byteLength(d, 'base64') !== want) err('invalid', 'حجم الجزء لا يطابق الملف');
    await store().set('libf/' + id + '/' + n, d); return {};
  },
  async libCommit({ token, id }) {
    const { email, u } = await admin(token), idx = await getJSON('library', {}), it = idx[id]; if (!it) err('not_found', 'المادة غير موجودة');
    const { blobs } = await store().list({ prefix: 'libf/' + id + '/' }); if (blobs.length !== it.chunks) err('incomplete', 'لم تكتمل أجزاء الملف — أعد الرفع');
    it.st = 'ready'; it.readyAt = now(); await setJSON('library', idx); await logVisit(email, u.name, 'lib-upload', id + ' ' + it.title.slice(0, 50)); return { item: it };
  },
  async libGet({ token, id, n }) {
    const { email, u } = await auth(token), it = (await getJSON('library', {}))[id]; if (!it || (it.st !== 'ready' && u.role !== 'admin')) err('not_found', 'المادة غير موجودة');
    n = Number(n) || 0; if (!(n >= 0 && n < it.chunks)) err('invalid', 'رقم الجزء غير صحيح');
    const d = await store().get('libf/' + id + '/' + n); if (d == null) err('not_found', 'جزء من الملف مفقود');
    if (n === 0) await logVisit(email, u.name, 'lib-open', id); return { data: d, n, chunks: it.chunks };
  },
  async libEdit({ token, id, meta = {} }) {
    const { email, u } = await admin(token), idx = await getJSON('library', {}), it = idx[id]; if (!it) err('not_found', 'المادة غير موجودة');
    const s = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
    if (meta.title != null) { const t = s(meta.title, 160); if (t.length < 3) err('invalid', 'اكتب عنواناً للمادة'); it.title = t; }
    if (meta.desc != null) it.desc = s(meta.desc, 600); if (LIB_CATS.some((c) => c[0] === meta.cat)) it.cat = meta.cat; if (meta.order != null) it.order = Number(meta.order) || 0;
    await setJSON('library', idx); await logVisit(email, u.name, 'lib-edit', id); return { item: it };
  },
  async libDelete({ token, id, reason }) {
    const { email, u } = await admin(token); reason = needReason(reason); const idx = await getJSON('library', {}), it = idx[id]; if (!it) err('not_found', 'المادة غير موجودة');
    for (let n = 0; n < it.chunks; n++) await store().delete('libf/' + id + '/' + n);
    delete idx[id]; await setJSON('library', idx); await logVisit(email, u.name, 'lib-delete', id + ' ' + reason.slice(0, 60)); return {};
  },

  /* ---------- direct link for the ERP: read-only feed behind a key the owner issues ---------- */
  async erpKey({ token, regenerate }) {
    const { email, u } = await admin(token); if (!isOwner(u)) err('forbidden', 'مفتاح الربط يصدره مالك النظام فقط');
    const s = await getJSON('settings', {});
    if (!regenerate) return { active: !!s.erpKeyHash, issued: s.erpKeyAt || '', last: s.erpLastPull || '' };
    const key = 'lohr_' + crypto.randomBytes(24).toString('base64url');
    s.erpKeyHash = crypto.createHash('sha256').update(key).digest('hex'); s.erpKeyAt = now(); s.erpKeyBy = u.name; await setJSON('settings', s);
    await logVisit(email, u.name, 'erp-key', 'issued'); return { key, active: true, issued: s.erpKeyAt };
  },
  async erpFeed({ key }) {
    const s = await getJSON('settings', {}); if (!s.erpKeyHash || !key) err('auth', 'مفتاح الربط غير صالح');
    const h = crypto.createHash('sha256').update(String(key)).digest(); if (!crypto.timingSafeEqual(h, Buffer.from(s.erpKeyHash, 'hex'))) err('auth', 'مفتاح الربط غير صالح');
    await loadData();
    const evs = Object.values(await evals()).filter((r) => r.wf && r.wf.stage === 'done');
    s.erpLastPull = now(); await setJSON('settings', s); await logVisit('erp', 'ERP', 'erp-pull', evs.length + ' evals');
    return { feed: { format: 'lo-hr.feed', version: 1, exportedAt: now(), source: 'L-O HR System',
      departments: SEED.depts.map((d) => ({ no: d.no, en: d.en, ar: d.ar })),
      jobs: SEED.jobs.map((j) => ({ code: j.code, erpCode: erpCodeOf(j.code) || null, dept: j.dept, en: j.en, ar: j.ar, b: j.b })),
      employees: SEED.emps.map((e) => { const pf = SEED.profiles[e[0]] || {}; return { id: e[0], name: e[1], job: e[2], dept: empDept(e), unit: pf.unit || '', title: pf.title || '', manager: pf.mgr || e[5] || '', branch: e[3] || '' }; }),
      evaluations: evs.map((r) => ({ id: r.id, empId: r.emp.id, type: r.type, period: r.period, score: r.F, rating: r.r, recommendations: r.rcs || r.rc, version: r.v, approvedAt: r.doneAt || '', record: r.recordRef || '',
        action: r.pp && r.pp.k !== 'periodic' ? { kind: r.pp.k, effective: r.pp.date || '', pct: r.pp.pct, iqd: r.pp.iqd, usd: r.pp.usd, currency: r.pp.cur, newBasic: r.pp.newBase, jobTo: r.pp.job || '', titleTo: r.pp.titleTo || '', gradeTo: r.pp.gradeTo || '' } : null })) } };
  },
  /* ---------- job titles from the ERP: the ERP is the only source of names and codes (read only) ---------- */
  async erpTitlesKey({ token, key, clear }) {
    const { email, u } = await admin(token); if (!isOwner(u)) err('forbidden', 'مفتاح قراءة الـ ERP يضعه مالك النظام فقط');
    if (clear) { await store().delete('secret/erpApi'); await logVisit(email, u.name, 'erp-titles-key', 'cleared'); return erpLinkInfo(null); }
    if (key === undefined) return erpLinkInfo(await getJSON('secret/erpApi', null));
    key = String(key || '').trim(); if (!/^lo_[A-Za-z0-9]{8}_[A-Za-z0-9_-]{20,}$/.test(key)) err('invalid', 'المفتاح غير صالح. انسخه كما ظهر في الـ ERP («الربط»، صلاحية org.read).');
    const rec = { key, at: now(), by: u.name }; await setJSON('secret/erpApi', rec); await logVisit(email, u.name, 'erp-titles-key', 'set'); return erpLinkInfo(rec);
  },
  async titleMapPreview({ token }) {
    await admin(token); await loadData();
    const erp = await fetchErpTitles(); const plan = planTitleMap(SEED, erp);
    return { ...plan, erpTitles: erp.titles.map((t) => ({ code: t.code, name: t.name, nameAr: t.nameAr, dept: t.dept })) };
  },
  async titleMapApply({ token, decisions, planHash }) {
    const { email, u } = await admin(token); await loadData();
    const erp = await fetchErpTitles(); const plan = planTitleMap(SEED, erp);
    if (planHash && planHash !== plan.hash) err('stale', 'تغيّرت قائمة الـ ERP أو الأوصاف منذ المعاينة. اعرض المعاينة من جديد.');
    decisions = decisions && typeof decisions === 'object' ? decisions : {};
    const byCode = new Map(erp.titles.map((t) => [t.code.toUpperCase(), t]));
    const final = {};
    for (const r of plan.rows) {
      if (r.status === 'auto' || r.status === 'saved') { final[r.code] = r.erp; continue; }
      const want = String(decisions[r.code] || '').trim().toUpperCase(); if (!want) continue;
      const t = byCode.get(want); if (!t) err('invalid', 'المسمى ' + want + ' غير موجود في الـ ERP');
      final[r.code] = t.code;
    }
    const used = {}; for (const [c, e] of Object.entries(final)) { if (used[e]) err('invalid', 'المسمى ' + e + ' اختير لوصفين: ' + used[e] + ' و' + c + '. كل مسمى في الـ ERP له وصف واحد.'); used[e] = c; }
    const ed = await getJSON('edits', {}), old = ed.jobMap || {}, next = { ...old }, ts = now(); let changed = 0;
    for (const r of plan.rows) {
      const e = final[r.code]; if (!e) continue;
      if (old[r.code] && old[r.code].erp === e) continue;
      const t = byCode.get(e.toUpperCase());
      next[r.code] = { erp: t.code, name: t.name, nameAr: t.nameAr || '', dept: t.dept, old: r.code, method: r.status === 'auto' ? r.method : 'hr', at: ts, by: u.name, email }; changed++;
    }
    const snap = { at: ts, titles: erp.titles.map((t) => ({ code: t.code, name: t.name, nameAr: t.nameAr || '', dept: t.dept })) };
    const sameSnap = ed.erpTitles && JSON.stringify(ed.erpTitles.titles) === JSON.stringify(snap.titles);
    if (!changed && sameSnap) return { changed: 0, summary: plan.summary };
    ed.jobMap = next; ed.erpTitles = sameSnap ? ed.erpTitles : snap;
    ed.titleMapRuns = (ed.titleMapRuns || []).concat([{ at: ts, by: u.name, email, changed, summary: plan.summary }]).slice(-100);
    await setJSON('edits', ed); await logVisit(email, u.name, 'title-map', changed + ' linked');
    return { changed, summary: plan.summary };
  },
  async saveFx({ token, rate }) {
    const { email, u } = await admin(token), x = Number(rate); if (!(x > 0 && x < 1e6)) err('invalid', 'سعر الصرف غير صالح');
    const s = await getJSON('settings', {}); const fx = { rate: rnd(x, 4), date: today(), at: now(), by: u.name, email };
    s.fxLog = (s.fxLog || []).concat([fx]).slice(-200); s.fx = fx; await setJSON('settings', s); await logVisit(email, u.name, 'fx-set', String(fx.rate));
    return { fx };
  },
  async raisePreview({ token, pp, keepRate }) {
    await auth(token); const st = await settings(); const fx = keepRate && keepRate.rate ? keepRate : st.fx;
    return { raise: computeRaise(pp || {}, fx), fx: st.fx || null };
  },
  async getEval({ token, id }) {
    const { email, u } = await auth(token), r = (await evals())[id]; if (!r) err('not_found', 'التقييم غير موجود');
    const role = roleOf(u), mine = r.ev.email === email;
    if (!(mine || ['admin', 'gm', 'ceo'].includes(role))) {
      if (role === 'auditor' && r.recordRef) { const it = (await recIndex()).items[r.recordRef]; if (it && scopeOk(u, it)) return { eval: r }; }
      err('forbidden', 'ليست لديك صلاحية عرض هذا التقييم');
    }
    return { eval: r };
  },
  /* ---------- v3: HR / owner on a form in review ---------- */
  async hrEdit({ token, id, rec = {}, reason }) {
    await loadData(); const { email, u } = await admin(token); needGrant(u, 'edit'); reason = needReason(reason);
    const all = await evals(), r = all[id]; if (!r) err('not_found', 'التقييم غير موجود');
    const st = r.wf.stage;
    if (st === 'ops' || st === 'gm' || st === 'ceo') err('recall_first', 'الاستمارة محالة إلى ' + WF_NAMES[st] + '. استرجعها أولاً ثم عدّلها.');
    if (st === 'done') err('locked', 'الاستمارة معتمدة ومؤرشفة. التعديل يتم بطلب تصحيح من سجل الموافقات الرسمية.');
    if (st !== 'hr') err('invalid', 'التعديل متاح في مرحلة مراجعة الموارد البشرية فقط (المرحلة الحالية: ' + WF_NAMES[st] + ')');
    if (r.ev.email === email) err('forbidden', 'لا يعدّل المقيّم استمارته من هنا');
    const e = SEED.emps.find((x) => x[0] === r.emp.id) || [r.emp.id, r.emp.name, r.emp.code];
    const a = (rec.a || r.a).map((v) => score(v, true)), b = (rec.b || r.b).map((v) => score(v, false));
    if (a.length !== r.k.length || b.length !== r.cw.length) err('invalid', 'عدد الدرجات لا يطابق الاستمارة');
    if (a.every((v) => v === null)) err('invalid', 'يجب تقييم مؤشر أداء واحد على الأقل');
    const prev = snapOf(r), clip = (s) => String(s || '').slice(0, 1500), n = rec.n || r.n;
    const fx = (await settings()).fx;
    const pp = rec.pp ? buildPurpose(rec.pp, e, fx, r.pp) : r.pp;
    const next = { ...r, a, b, ...calcWith(r.k, r.cw, a, b, r.type), n: { s: clip(n.s), d: clip(n.d), t: clip(n.t), g: clip(n.g), e: r.n.e || '' }, pp,
      rcs: (Array.isArray(rec.rcs) ? rec.rcs : r.rcs || []).filter((x, i, l) => REC_KEYS.includes(x) && l.indexOf(x) === i) };
    if (!diffSnap(prev, snapOf(next)).length) err('no_change', 'لا يوجد تغيير على الاستمارة');
    Object.assign(r, next);
    const who = { name: u.name, email, cap: capOf(u) }, changes = addVersion(r, who, 'hr_edit', reason, prev);
    logAct(r, who, 'hr_edit', { reason, changes, scoreFrom: prev.F, scoreTo: r.F, stFrom: st, stTo: st });
    r.updated = now(); await setJSON('evals', all); await logVisit(email, u.name, 'eval-hr-edit', r.emp.id); return { eval: r };
  },
  async recall({ token, id, reason }) {
    const { email, u } = await admin(token); needGrant(u, 'recall'); reason = needReason(reason);
    const all = await evals(), r = all[id]; if (!r) err('not_found', 'التقييم غير موجود');
    const st = r.wf.stage; if (!['ops', 'gm', 'ceo'].includes(st)) err('invalid', 'الاسترجاع متاح بعد الإحالة إلى مدير العمليات أو المدير العام أو الرئيس التنفيذي وقبل الاعتماد النهائي');
    const who = { name: u.name, email, cap: capOf(u) };
    r.wf.recalled = { at: now(), by: u.name, email, cap: who.cap, reason, v: r.v, round: r.wf.round, from: st };
    r.wf.stage = 'hr'; r.wf.sig = { mgr: r.wf.sig.mgr, emp: r.wf.sig.emp, ...(r.wf.sig.head ? { head: r.wf.sig.head } : {}) };
    logAct(r, who, 'recall', { reason, stFrom: st, stTo: 'hr' }); r.updated = now(); r.read = false;
    await setJSON('evals', all); await logVisit(email, u.name, 'eval-recall', r.emp.id); return { eval: r };
  },
  async cancelEval({ token, id, reason }) {
    const { email, u } = await admin(token); needGrant(u, 'cancel'); reason = needReason(reason);
    const all = await evals(), r = all[id]; if (!r) err('not_found', 'التقييم غير موجود');
    const st = r.wf.stage;
    if (st === 'done') err('locked', 'الاستمارة معتمدة ومؤرشفة. الإلغاء يتم بطلب إلغاء من سجل الموافقات الرسمية.');
    if (st === 'cancelled') err('invalid', 'الاستمارة ملغاة مسبقاً');
    const who = { name: u.name, email, cap: capOf(u) };
    r.wf.cancelled = { at: now(), by: u.name, email, cap: who.cap, reason, from: st }; r.wf.stage = 'cancelled';
    logAct(r, who, 'cancel', { reason, stFrom: st, stTo: 'cancelled' }); r.updated = now();
    await setJSON('evals', all); await logVisit(email, u.name, 'eval-cancel', r.emp.id); return { eval: r };
  },

  /* ---------- v3: official approvals register ---------- */
  async listRecords({ token }) {
    await loadData(false); const { u } = await recReader(token); if (u.role === 'admin') await sweepRecords();
    const idx = await recIndex(); return { records: Object.values(idx.items).filter((x) => scopeOk(u, x)).map(recSummary).sort((a, b) => (a.archived < b.archived ? 1 : -1)) };
  },
  async getRecord({ token, ref }) {
    const { email, u } = await recReader(token), idx = await recIndex(), it = idx.items[ref]; if (!it || !scopeOk(u, it)) err('not_found', 'السجل غير موجود');
    const full = await getJSON('rec/' + ref, null); if (!full) err('not_found', 'محتوى السجل غير موجود');
    const intact = sha(full.content) === it.sha;
    const crs = Object.values(await getJSON('chreqs', {})).filter((c) => c.ref === ref);
    await logVisit(email, u.name, 'record-view', ref);
    return { record: { ...recSummary(it), content: full.content, intact }, changes: crs };
  },
  async recordNote({ token, ref, text }) {
    const { email, u } = await recReader(token); if (u.role !== 'auditor') err('forbidden', 'ملاحظات التدقيق للمدقق الداخلي');
    text = needReason(text, 3); const idx = await recIndex(), it = idx.items[ref]; if (!it || !scopeOk(u, it)) err('not_found', 'السجل غير موجود');
    it.notes = it.notes || []; it.notes.push({ id: crypto.randomBytes(4).toString('hex'), at: now(), by: u.name, email, text, status: 'open', replies: [] });
    await setJSON('records', idx); return { record: recSummary(it) };
  },
  async noteReply({ token, ref, noteId, text, status }) {
    const { email, u } = await recReader(token), idx = await recIndex(), it = idx.items[ref]; if (!it || !scopeOk(u, it)) err('not_found', 'السجل غير موجود');
    const n = (it.notes || []).find((x) => x.id === noteId); if (!n) err('not_found', 'الملاحظة غير موجودة');
    if (text) n.replies.push({ at: now(), by: u.name, email, cap: capOf(u), text: String(text).slice(0, 1500) });
    if (status) { if (!['open', 'answered', 'closed'].includes(status)) err('invalid', 'حالة غير صالحة'); if (status === 'closed' && u.role !== 'auditor') err('forbidden', 'إغلاق الملاحظة للمدقق الداخلي'); n.status = status; }
    else if (text && u.role !== 'auditor' && n.status === 'open') n.status = 'answered';
    await setJSON('records', idx); return { record: recSummary(it) };
  },
  async markExec({ token, ref, status, note }) {
    const { email, u } = await admin(token); needGrant(u, 'exec'); note = needReason(note, 3);
    const idx = await recIndex(), it = idx.items[ref]; if (!it) err('not_found', 'السجل غير موجود');
    const cur = execNow(it), MOVES = { due: 'executed', reversal_pending: 'reversed', adjust_pending: 'adjusted' };
    if (cur === 'scheduled') err('invalid', 'لم يحن تاريخ النفاذ (' + it.effective + ')');
    if (MOVES[cur] !== status) err('invalid', 'الحالة التنفيذية الحالية: ' + EXEC_NAMES[cur]);
    if (status === 'executed' && it.status !== 'active') err('invalid', 'السجل ' + REC_STATUS[it.status] + ' ولا يُنفّذ');
    it.exec.history.push({ at: now(), by: u.name, email, from: cur, to: status, note }); it.exec.status = status; it.exec.at = now(); it.exec.by = u.name;
    await setJSON('records', idx); await logVisit(email, u.name, 'record-exec', ref + ' ' + status); return { record: recSummary(it) };
  },
  /* correction / cancellation of an archived record: a linked request with its own approval chain */
  async requestChange({ token, ref, kind, reason, rec }) {
    await loadData(); const { email, u } = await admin(token); needGrant(u, kind === 'cancel' ? 'cancel' : 'edit'); reason = needReason(reason);
    if (!['correct', 'cancel'].includes(kind)) err('invalid', 'نوع الطلب غير صالح');
    const idx = await recIndex(), it = idx.items[ref]; if (!it) err('not_found', 'السجل غير موجود');
    if (it.status !== 'active') err('invalid', 'السجل ' + REC_STATUS[it.status] + ' ولا يقبل طلبات');
    const all = await getJSON('chreqs', {}); if (Object.values(all).some((c) => c.ref === ref && c.status.startsWith('pending'))) err('exists', 'يوجد طلب قيد الاعتماد على هذا السجل');
    const r = (await evals())[it.srcId]; if (!r) err('not_found', 'الاستمارة الأصلية غير موجودة');
    if (r.ev.email === email) err('forbidden', 'المقيّم لا يطلب تغيير سجل تقييمه');
    const cfg = await chainCfg(), opsU = r.wf.ops && cfg.changeOps ? (await users())[r.wf.ops.email] : null;
    const ops = opsU && opsU.role === 'ops' && opsU.active !== false && r.wf.ops.email !== email ? r.wf.ops : null;
    const c = { id: '', ref, kind, reason, by: u.name, email, cap: capOf(u), at: now(), status: ops ? 'pending_ops' : 'pending_gm', ops, ceo: !!r.wf.ceo && cfg.ceo, sigs: [], log: [] };
    if (kind === 'correct') {
      const e = SEED.emps.find((x) => x[0] === r.emp.id) || [r.emp.id, r.emp.name, r.emp.code];
      const a = (rec && rec.a || r.a).map((v) => score(v, true)), b = (rec && rec.b || r.b).map((v) => score(v, false));
      if (a.length !== r.k.length || b.length !== r.cw.length) err('invalid', 'عدد الدرجات لا يطابق الاستمارة');
      const n = (rec && rec.n) || r.n, clip = (s) => String(s || '').slice(0, 1500);
      const pp = rec && rec.pp ? buildPurpose(rec.pp, e, (await settings()).fx, r.pp) : r.pp;
      const next = { ...snapOf(r), a, b, ...calcWith(r.k, r.cw, a, b, r.type), n: { s: clip(n.s), d: clip(n.d), t: clip(n.t), g: clip(n.g), e: r.n.e || '' }, pp,
        rcs: (Array.isArray(rec && rec.rcs) ? rec.rcs : r.rcs || []).filter((x, i, l) => REC_KEYS.includes(x) && l.indexOf(x) === i) };
      if (pp && pp.incomplete) err('invalid', 'أكمل بيانات الزيادة');
      c.proposed = next; c.changes = diffSnap(snapOf(r), next); if (!c.changes.length) err('no_change', 'لا يوجد تغيير');
      c.scoreFrom = r.F; c.scoreTo = next.F;
    }
    const seq = await getJSON('chreqs_seq', {}), y = today().slice(0, 4); seq[y] = (seq[y] || 0) + 1; await setJSON('chreqs_seq', seq);
    c.id = 'RC-' + y + '-' + String(seq[y]).padStart(5, '0'); c.log.push({ at: c.at, by: u.name, act: 'request', note: reason });
    all[c.id] = c; await setJSON('chreqs', all); it.changeRequests = (it.changeRequests || []).concat([c.id]); await setJSON('records', idx);
    await logVisit(email, u.name, 'record-change-request', ref + ' ' + c.id); return { change: c };
  },
  async listChanges({ token }) {
    const { u } = await recReader(token), idx = await recIndex();
    return { changes: Object.values(await getJSON('chreqs', {})).filter((c) => idx.items[c.ref] && scopeOk(u, idx.items[c.ref])).sort((a, b) => (a.at < b.at ? 1 : -1)) };
  },
  async changeAction({ token, id, act, img, note }) {
    await loadData(false); const { email, u } = await auth(token), role = roleOf(u), all = await getJSON('chreqs', {}), c = all[id]; if (!c) err('not_found', 'الطلب غير موجود');
    note = String(note || '').slice(0, 600); const ts = now(), sig = cleanSig(img) || u.sig || '';
    if (act === 'withdraw') { if (c.email !== email || !c.status.startsWith('pending')) err('forbidden', 'يسحب الطلب من قدّمه قبل اعتماده'); c.status = 'withdrawn'; c.log.push({ at: ts, by: u.name, act, note }); await setJSON('chreqs', all); return { change: c }; }
    const stage = { pending_ops: 'ops', pending_gm: 'gm', pending_ceo: 'ceo' }[c.status] || ''; if (!stage) err('invalid', 'الطلب ليس قيد الاعتماد');
    if (role !== stage || (stage === 'ops' && c.ops.email !== email)) err('forbidden', 'الطلب بانتظار ' + ({ ops: 'مدير العمليات', gm: 'المدير العام', ceo: 'الرئيس التنفيذي' }[stage]));
    const evs = await evals(), r = evs[(await recIndex()).items[c.ref].srcId];
    if (email === c.email || email === r.ev.email || c.sigs.some((s) => s.email === email)) err('forbidden', 'فصل المهام: لا يعتمد الطلب من قدّمه أو من قيّم الموظف أو من وقّعه سابقاً');
    if (act === 'reject') { c.status = 'rejected'; c.log.push({ at: ts, by: u.name, act, note }); await setJSON('chreqs', all); return { change: c }; }
    if (act !== 'approve') err('bad_action', 'إجراء غير معروف'); if (!sig) err('invalid', 'التوقيع الإلكتروني مطلوب');
    c.sigs.push({ role: stage, name: u.name, title: u.title || '', email, at: ts, img: sig }); c.log.push({ at: ts, by: u.name, act: 'approve', note });
    if (stage === 'ops') { c.status = 'pending_gm'; await setJSON('chreqs', all); return { change: c }; }
    if (stage === 'gm' && c.ceo) { c.status = 'pending_ceo'; await setJSON('chreqs', all); return { change: c }; }
    /* final approval: apply */
    const idx = await recIndex(), it = idx.items[c.ref]; if (it.status !== 'active') err('invalid', 'السجل لم يعد سارياً');
    const who = { name: c.by, email: c.email, cap: c.cap }, wasExec = execNow(it);
    if (c.kind === 'cancel') {
      it.status = 'cancelled'; it.cancelledBy = c.id; it.cancelledAt = ts;
      const to = wasExec === 'executed' || wasExec === 'adjusted' ? 'reversal_pending' : ['scheduled', 'due'].includes(wasExec) ? 'cancelled' : wasExec;
      if (to !== wasExec) { it.exec.history.push({ at: ts, by: 'النظام', from: wasExec, to, note: 'إلغاء معتمد بالطلب ' + c.id }); it.exec.status = to; }
      r.recordCancelled = c.id; logAct(r, { name: u.name, email, cap: role }, 'record_cancelled', { reason: c.reason, ref: c.ref, change: c.id });
    } else {
      const prev = snapOf(r); Object.assign(r, { ...c.proposed, emp: r.emp, ev: r.ev, k: r.k, cw: r.cw, type: r.type, period: r.period });
      addVersion(r, who, 'correction', c.reason, prev); r.wf.round = (r.wf.round || 0) + 1;
      for (const s of c.sigs) pushSig(r, s.role, { name: s.name, title: s.title, email: s.email, at: s.at, img: s.img, change: c.id });
      logAct(r, who, 'correction', { reason: c.reason, changes: c.changes, scoreFrom: prev.F, scoreTo: r.F, ref: c.ref, change: c.id });
      r.recordRef = ''; await setJSON('evals', evs);
      const nx = await archiveEval(r, { supersedes: c.ref }); const idx2 = await recIndex(), old = idx2.items[c.ref];
      old.status = 'superseded'; old.supersededBy = nx.ref; old.supersededAt = ts;
      if (wasExec === 'executed' || wasExec === 'adjusted') { if (hasEffect(r.pp)) { idx2.items[nx.ref].exec = { status: 'adjust_pending', history: [{ at: ts, by: 'النظام', from: 'new', to: 'adjust_pending', note: 'تصحيح سجل منفّذ ' + c.ref }] }; } }
      else if (['scheduled', 'due'].includes(wasExec)) { old.exec.history.push({ at: ts, by: 'النظام', from: wasExec, to: 'cancelled', note: 'استُبدل بالسجل ' + nx.ref }); old.exec.status = 'cancelled'; }
      c.newRef = nx.ref; c.status = 'approved'; c.doneAt = ts;
      await setJSON('records', idx2); await setJSON('evals', evs); await setJSON('chreqs', all);
      await logVisit(email, u.name, 'record-corrected', c.ref + '>' + nx.ref); return { change: c };
    }
    c.status = 'approved'; c.doneAt = ts;
    await setJSON('records', idx); await setJSON('evals', evs); await setJSON('chreqs', all);
    await logVisit(email, u.name, 'record-cancelled', c.ref); return { change: c };
  },

  async listUsers({ token }) {
    const { all } = await admin(token), ev = Object.values(await evals()), vis = await getJSON('visits', []);
    return { users: Object.entries(all).map(([email, u]) => ({
      email, name: u.name, title: u.title || '', role: u.role, depts: deptList(u), allJD: !!u.allJD, active: u.active !== false, perms: permsOf(u),
      owner: isOwner(u), grants: grantsOf(u), scope: u.scope || null, heads: u.heads || [], activated: !!u.hash, code: u.hash ? '' : (u.code || ''), created: u.created || '', lastLogin: u.last_login || '',
      logins: u.visits || 0, actions: vis.filter((v) => v[1] === email).length, evals: ev.filter((x) => x.ev.email === email).length })) };
  },
  async saveUser({ token, user: d = {} }) {
    const me = await admin(token), all = me.all, email = lower(d.email);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) err('invalid', 'البريد الإلكتروني غير صالح');
    const role = ROLES.includes(d.role) ? d.role : 'manager', depts = role !== 'manager' ? [] : (d.depts || []).map(Number).filter((n) => n > 0);
    if (role === 'manager' && !depts.length) err('invalid', 'حدد قسماً واحداً على الأقل للمدير');
    if (email === me.email && (role !== 'admin' || d.active === false)) err('invalid', 'لا يمكنك إزالة صلاحية المدير أو إيقاف حسابك');
    const cur = all[email]; let code = '';
    const meOwner = isOwner(me.u), keep = cur || {};
    if (!meOwner && cur && isOwner(cur)) err('forbidden', 'حساب مالك النظام يعدّله المالك فقط');
    if (!meOwner && ((d.grants && GRANTS.some((k) => !!d.grants[k] !== !!(keep.grants && keep.grants[k]))) || (d.owner !== undefined && !!d.owner !== !!keep.owner))) err('forbidden', 'منح الصلاحيات الحساسة لمالك النظام فقط');
    const grants = meOwner ? Object.fromEntries(GRANTS.map((k) => [k, role === 'admin' && !!(d.grants && d.grants[k])])) : (keep.grants || {});
    const owner = meOwner ? role === 'admin' && !!d.owner : !!keep.owner;
    if (email === me.email && meOwner && !owner) err('invalid', 'لا يمكنك إزالة صفة المالك عن حسابك');
    const ids = (l) => (Array.isArray(l) ? l : []).map((x) => String(x).slice(0, 120)).filter(Boolean).slice(0, 50);
    const scope = role === 'auditor' ? { companies: ids(d.scope && d.scope.companies), branches: ids(d.scope && d.scope.branches) } : null;
    if (!meOwner && (role === 'auditor' || role === 'admin') && (!cur || cur.role !== role)) err('forbidden', 'منح دور الموارد البشرية أو التدقيق لمالك النظام فقط');
    const heads = role === 'manager' ? (d.heads || []).map(Number).filter((n) => depts.includes(n)) : [];
    for (const h of heads) { const o = Object.entries(all).find(([m, x]) => m !== email && x.active !== false && x.role === 'manager' && (x.heads || []).map(Number).includes(h)); if (o) err('exists', 'القسم ' + h + ' له مدير قسم معتمد: ' + o[1].name + '. أزله منه أولاً.'); }
    all[email] = { ...keep, heads, name: String(d.name || '').slice(0, 80), title: String(d.title || '').slice(0, 80), role, depts, allJD: !!d.allJD, active: d.active !== false, perms: { jd: !!(d.perms && d.perms.jd), emp: !!(d.perms && d.perms.emp) }, grants, owner, scope };
    if (!cur) { code = randCode(); all[email].code = code; all[email].created = now(); all[email].visits = 0; }
    await setJSON('users', all); return { code };
  },
  async resetUser({ token, email }) {
    const { all } = await admin(token), u = all[lower(email)]; if (!u) err('not_found', 'المستخدم غير موجود');
    const code = randCode(); u.code = code; delete u.hash; delete u.salt; await setJSON('users', all); return { code };
  },
  async deleteUser({ token, email }) {
    const me = await admin(token); email = lower(email); if (email === me.email) err('invalid', 'لا يمكنك حذف حسابك');
    delete me.all[email]; await setJSON('users', me.all); return {};
  },
  /* the ERP's department tree (read only, org.read key), with where each job description and portal department sits in it.
     Cached 10 minutes. The JD → ERP title link uses the saved link, else the automatic match (display only, never saved here). */
  async erpOrg({ token, refresh }) {
    await loadData(); await auth(token);
    const url = ERP_API_URL(), rec = await getJSON('secret/erpApi', null);
    if (!url || !rec || !rec.key) return { configured: false };
    let c = await getJSON('erpOrgCache', null);
    if (!c || refresh || Date.now() - (c.t || 0) > 10 * 60e3) {
      let res; try { res = await fetch(url + '/integrations/v1/org', { headers: { 'X-API-Key': rec.key, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) }); }
      catch { if (c) return { configured: true, stale: true, ...c }; err('erp_down', 'تعذّر الوصول إلى الـ ERP. حاول بعد قليل.'); }
      if (!res.ok) { if (c) return { configured: true, stale: true, ...c }; err('erp_down', 'ردّ الـ ERP بخطأ (' + res.status + ').'); }
      const d = ((await res.json().catch(() => null)) || {}).data || {}, sv = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
      const all = (d.departments || []).filter((x) => x && x.code && x.isActive !== false);
      const byId = new Map(all.map((x) => [String(x.id), x]));
      const depts = all.map((x) => ({ code: sv(x.code, 40), name: sv(x.name, 160), parent: x.parentId && byId.has(String(x.parentId)) ? sv(byId.get(String(x.parentId)).code, 40) : '' }));
      const deptCodes = new Set(depts.map((x) => x.code.toUpperCase()));
      const titleDept = {}; for (const t of d.jobTitles || []) if (t && t.code && t.departmentId && byId.has(String(t.departmentId))) titleDept[String(t.code).toUpperCase()] = sv(byId.get(String(t.departmentId)).code, 40);
      let plan = null; try { plan = planTitleMap(SEED, await fetchErpTitles()); } catch { plan = null; }
      const jdDept = {};
      if (plan) for (const r of plan.rows) if (r.erp && titleDept[r.erp.toUpperCase()]) jdDept[r.code] = titleDept[r.erp.toUpperCase()];
      const top = (code) => { let x = depts.find((y) => y.code === code), n = 0; while (x && x.parent && n++ < 10) x = depts.find((y) => y.code === x.parent); return x ? x.code : code; };
      const portalDept = {};
      for (const pd of SEED.depts) {
        const votes = {}; for (const j of SEED.jobs) if (j.dept === pd.no && jdDept[j.code]) { const k = top(jdDept[j.code]); votes[k] = (votes[k] || 0) + 1; }
        let best = Object.keys(votes).sort((a, b) => votes[b] - votes[a])[0];
        if (!best) {
          const want = new Set([DEPARTMENT_ALIASES[String(pd.ar || '').trim()], pd.ar, pd.en].filter(Boolean).map(foldTitle));
          const hit = depts.find((x) => !x.parent && (want.has(foldTitle(x.name)) || want.has(foldTitle(x.code))));
          if (hit) best = hit.code;
        }
        if (!best) { const units = {}; for (const j of SEED.jobs) if (j.dept === pd.no) { const u = (/^LO-([A-Z]+)-/.exec(j.code) || [])[1]; if (u && deptCodes.has(u)) units[u] = (units[u] || 0) + 1; } best = Object.keys(units).sort((a, b) => units[b] - units[a])[0]; }
        if (best) portalDept[pd.no] = best;
      }
      c = { t: Date.now(), at: now(), depts, jdDept, portalDept };
      await setJSON('erpOrgCache', c);
    }
    return { configured: true, at: c.at, depts: c.depts, jdDept: c.jdDept, portalDept: c.portalDept };
  },
  /* ---------- resigned / separated employees: archived, not erased. The record leaves the active lists and
     counts; their evaluations and signed papers stay; HR can restore or delete for good. ---------- */
  async archiveEmp({ token, id, date, reason, note, moveTo, deactivate }) {
    await loadData(); const { email, u } = await admin(token);
    const old = SEED.emps.find((x) => x[0] === String(id)); if (!old) err('not_found', 'الموظف غير موجود');
    const REASONS = ['استقالة', 'إنهاء خدمة', 'انتهاء عقد', 'تقاعد', 'وفاة', 'نقل إلى شركة أخرى', 'أخرى'];
    if (!REASONS.includes(reason)) err('invalid', 'اختر سبب ترك العمل');
    date = String(date || '').slice(0, 10); if (!/^\d{4}-\d\d-\d\d$/.test(date)) err('invalid', 'اكتب تاريخ ترك العمل');
    const ed = await getJSON('edits', {}); ed.emps = ed.emps || {}; ed.profiles = ed.profiles || {}; ed.archived = ed.archived || {};
    const reports = SEED.emps.filter((x) => x[0] !== old[0] && ((ed.profiles[x[0]] || {}).mgrId === old[0]));
    let to = null; if (moveTo) { to = SEED.emps.find((x) => x[0] === String(moveTo)); if (!to || to[0] === old[0]) err('invalid', 'المدير البديل غير موجود'); }
    for (const r of reports) { const pf = ed.profiles[r[0]] = { ...(ed.profiles[r[0]] || {}) }; if (to) { pf.mgrId = to[0]; pf.mgr = to[1]; } else { delete pf.mgrId; delete pf.mgr; } }
    const pf = { ...(ed.profiles[old[0]] || {}) }; pf.history = (pf.history || []).concat([{ d: now(), t: 'archive', reason, date, by: email }]); ed.profiles[old[0]] = pf;
    ed.archived[old[0]] = { e: old.slice(), dept: empDept(old), date, reason, note: String(note || '').slice(0, 600), at: now(), by: u.name, email, moved: reports.map((r) => r[0]), to: to ? to[0] : '' };
    if (BASE.emps.some((x) => x[0] === old[0])) ed.emps[old[0]] = null; else delete ed.emps[old[0]];
    if (ed.positions && ed.positions.list) for (const o of ed.positions.list) { const had = (o.emps || []).includes(old[0]) || o.emp === old[0]; if (!had) continue; o.emps = (o.emps || (o.emp ? [o.emp] : [])).filter((x) => x !== old[0]); delete o.emp; o.count = Math.max(Number(o.count) || 0, o.emps.length + 1); o.note = ('ترك ' + old[1] + ' في ' + date + '. ' + (o.note || '')).slice(0, 400); }
    await setJSON('edits', ed);
    let account = '';
    if (deactivate && pf.email) { const us = await users(), k = lower(pf.email); if (us[k] && us[k].active !== false && us[k].role !== 'admin') { us[k].active = false; await setJSON('users', us); account = k; } }
    await logVisit(email, u.name, 'emp-archive', old[0] + ' ' + old[1] + ' — ' + reason + ' ' + date);
    return { archived: old[0], moved: reports.length, account };
  },
  async listArchived({ token }) {
    await loadData(); await admin(token); const ed = await getJSON('edits', {}), P = ed.profiles || {};
    return { items: Object.entries(ed.archived || {}).map(([id, a]) => ({ id, name: a.e[1], code: a.e[2], br_ar: a.e[4], br_en: a.e[3], rep_ar: a.e[6], dept: a.dept, empno: (P[id] || {}).empno || '', title: (P[id] || {}).title || '', date: a.date, reason: a.reason, note: a.note, at: a.at, by: a.by, moved: (a.moved || []).length })).sort((x, y) => (x.date < y.date ? 1 : -1)) };
  },
  async restoreEmp({ token, id }) {
    await loadData(); const { email, u } = await admin(token);
    const ed = await getJSON('edits', {}), a = (ed.archived || {})[String(id)]; if (!a) err('not_found', 'غير موجود في الأرشيف');
    if (SEED.emps.some((x) => x[0] === String(id))) err('exists', 'الموظف موجود في القائمة الحالية');
    if (!JOBS[a.e[2]]) err('invalid', 'وظيفته ' + a.e[2] + ' لم تعد موجودة: أعد تعيينه من شاشة الموظفين');
    ed.emps = ed.emps || {}; ed.emps[String(id)] = a.e; delete ed.archived[String(id)];
    ed.profiles = ed.profiles || {}; const pf = ed.profiles[String(id)] = { ...(ed.profiles[String(id)] || {}) }; pf.history = (pf.history || []).concat([{ d: now(), t: 'restore', by: email }]);
    await setJSON('edits', ed); await logVisit(email, u.name, 'emp-restore', id + ' ' + a.e[1]); return { restored: id };
  },
  async purgeArchived({ token, id, reason }) {
    await loadData(); const { email, u } = await admin(token); reason = needReason(reason);
    const ed = await getJSON('edits', {}), a = (ed.archived || {})[String(id)]; if (!a) err('not_found', 'غير موجود في الأرشيف');
    delete ed.archived[String(id)]; await setJSON('edits', ed);
    await logVisit(email, u.name, 'emp-purge', id + ' ' + a.e[1] + ' — ' + reason.slice(0, 40)); return { purged: id };
  },
  /* ---------- the position chart: positions, not people. One card per position (duplicates merged) with its
     approved seats, the people who hold it, and what is still to hire; solid lines report, dotted lines are functional. ---------- */
  async positionsGet({ token }) {
    await loadData(); const { u } = await auth(token);
    if (!(u.role === 'admin' || /^(gm|ceo|ops)$/.test(u.role))) err('forbidden', 'هيكل المناصب للموارد البشرية والإدارة العليا');
    const ed = await getJSON('edits', {}), P = ed.positions || { list: [], rev: 0 }, byId = new Map(SEED.emps.map((e) => [e[0], e]));
    const list = (P.list || []).map((x) => {
      const ids = (Array.isArray(x.emps) ? x.emps : x.emp ? [x.emp] : []).filter((id) => byId.has(id));
      const occ = ids.map((id) => { const e = byId.get(id), pf = SEED.profiles[id] || {}; return { id, name: e[1], empno: pf.empno || '', br: e[4] || e[3] || '' }; });
      return { ...x, emps: ids, emp: undefined, count: Math.max(Number(x.count) || 0, ids.length, ids.length ? 0 : 1), hire: Number(x.hire) === Number(x.hire) && x.hire !== true ? Number(x.hire) || 0 : (x.hire ? 1 : 0), dotted: Array.isArray(x.dotted) ? x.dotted : [], occ };
    });
    return { list, rev: P.rev || 0, at: P.at || '', by: P.by || '', canEdit: u.role === 'admin' };
  },
  async positionsSave({ token, list, rev }) {
    await loadData(); const { email, u } = await admin(token);
    const ed = await getJSON('edits', {}), cur = ed.positions || { list: [], rev: 0 };
    if (Number(rev || 0) !== Number(cur.rev || 0)) err('conflict', 'عدّل شخص آخر الهيكل قبل قليل. أعد فتح الشاشة ثم عدّل مرة أخرى.');
    if (!Array.isArray(list) || list.length > 2000) err('invalid', 'قائمة المناصب غير صالحة');
    const sv = (v, n) => String(v == null ? '' : v).trim().slice(0, n), ids = new Set(), occ = new Map(), empIds = new Set(SEED.emps.map((e) => e[0]));
    const out = list.map((x, i) => {
      const id = sv(x.id, 20); if (!/^P-\d{1,6}$/.test(id) || ids.has(id)) err('invalid', 'رمز منصب مكرر أو غير صالح: ' + id); ids.add(id);
      const emps = [...new Set((Array.isArray(x.emps) ? x.emps : x.emp ? [x.emp] : []).map((v) => sv(v, 30)).filter((v) => empIds.has(v)))].slice(0, 500);
      for (const e of emps) { if (occ.has(e)) err('invalid', 'الموظف ' + e + ' مسند إلى منصبين'); occ.set(e, id); }
      const count = Math.min(999, Math.max(emps.length, Math.round(Number(x.count) || 0), emps.length ? 0 : 1));
      const o = { id, ar: sv(x.ar, 120), en: sv(x.en, 120), jd: sv(x.jd, 20), dept: Number(x.dept) || 0, parent: sv(x.parent, 20), dotted: [...new Set((Array.isArray(x.dotted) ? x.dotted : []).map((v) => sv(v, 20)))].slice(0, 6), emps, count,
        hire: Math.max(0, Math.min(count - emps.length, Math.round(Number(x.hire) || 0))), prio: x.prio === 'urgent' ? 'urgent' : '', target: /^\d{4}-\d\d$/.test(String(x.target || '')) ? x.target : '', note: sv(x.note, 400), order: Number(x.order) || i };
      if (!o.ar && !o.en) err('invalid', 'كل منصب يحتاج مسمى');
      if (o.jd && !JOBS[o.jd]) o.jd = '';
      return o;
    });
    for (const o of out) { if (o.parent && !ids.has(o.parent)) o.parent = ''; o.dotted = o.dotted.filter((d) => ids.has(d) && d !== o.id && d !== o.parent); }
    const par = new Map(out.map((o) => [o.id, o.parent]));
    for (const o of out) { let x = o.parent, n = 0; while (x) { if (x === o.id || ++n > 2000) err('invalid', 'حلقة في التبعية عند ' + (o.ar || o.en)); x = par.get(x); } }
    const before = cur.list || [], added = out.filter((o) => !before.some((b) => b.id === o.id)).length, removed = before.filter((b) => !ids.has(b.id)).length;
    ed.positions = { list: out, rev: (cur.rev || 0) + 1, at: now(), by: u.name };
    await setJSON('edits', ed);
    await logVisit(email, u.name, 'pos-save', out.length + ' منصب' + (added ? ' +' + added : '') + (removed ? ' -' + removed : ''));
    return { rev: ed.positions.rev, at: ed.positions.at };
  },
  /* a first draft from today's data: one position per job description (or title within a department), holding everyone
     in it; its parent is the position most of its holders' managers hold. Approved seats from each JD's headcount. */
  async positionsBuild({ token, vacancies }) {
    await loadData(); await admin(token);
    const P = SEED.profiles || {}, key = (t) => foldTitle(String(t || '').split(/\s+[—–-]\s+|\s*\(/)[0]);
    const byName = new Map(); for (const e of SEED.emps) { const k = key(e[1]); if (k && !byName.has(k)) byName.set(k, e[0]); }
    const headOf = new Map(); for (const d of SEED.depts) { const h = byName.get(key(d.head)) || byName.get(key(d.head_ar)); if (h) headOf.set(d.no, h); }
    const mgrOf = (e) => { const pf = P[e[0]] || {}; if (pf.mgrId && pf.mgrId !== e[0] && SEED.emps.some((x) => x[0] === pf.mgrId)) return pf.mgrId; const r = byName.get(key(e[5])) || byName.get(key(e[6])); if (r && r !== e[0]) return r; const h = headOf.get(empDept(e)); return h && h !== e[0] ? h : ''; };
    const gKey = (e) => e[2] && JOBS[e[2]] ? 'J:' + e[2] : 'T:' + empDept(e) + ':' + foldTitle((P[e[0]] || {}).title || e[2] || '');
    const groups = new Map(), posOfEmp = new Map(); let n = 0;
    for (const e of SEED.emps) {
      const k = gKey(e); let g = groups.get(k);
      if (!g) { const j = JOBS[e[2]] || {}, pf = P[e[0]] || {}; g = { id: 'P-' + String(++n).padStart(4, '0'), ar: j.ar || pf.title || '', en: j.en || '', jd: JOBS[e[2]] ? e[2] : '', dept: empDept(e), parent: '', dotted: [], emps: [], count: 0, hire: 0, prio: '', target: '', note: '' }; groups.set(k, g); }
      g.emps.push(e[0]); posOfEmp.set(e[0], g.id);
    }
    const list = [...groups.values()], byPos = new Map(list.map((g) => [g.id, g])), par = new Map();
    const cyc = (c, m) => { let x = m, k = 0; while (x && k++ < 3000) { if (x === c) return true; x = par.get(x); } return false; };
    /* top of the tree first: positions whose holders have no manager, then by how senior the manager's position is */
    for (const g of list) {
      const votes = {}; for (const id of g.emps) { const m = mgrOf(SEED.emps.find((x) => x[0] === id)), mp = m && posOfEmp.get(m); if (mp && mp !== g.id) votes[mp] = (votes[mp] || 0) + 1; }
      const order = Object.keys(votes).sort((a, b) => votes[b] - votes[a]), others = order.slice(1);
      for (const c of order) { if (!cyc(g.id, c)) { par.set(g.id, c); break; } }
      g.dotted = others.filter((d) => d !== par.get(g.id)).slice(0, 3);
    }
    for (const g of list) g.parent = par.get(g.id) || '';
    let vac = 0;
    for (const g of list) {
      g.count = g.emps.length;
      if (vacancies && g.jd) { const want = parseInt(String(((JOBS[g.jd].b.ov || {}).Headcount || [])[0] || '').replace(/[^\d]/g, ''), 10); if (want && want <= 200 && want > g.count) { vac += want - g.count; g.count = want; g.note = 'العدد المعتمد من الوصف الوظيفي'; } }
    }
    /* job descriptions nobody holds become vacant positions (their headcount, else one seat), placed under whoever
       the JD says it reports to; positions whose JD reports to a vacant role move under it, keeping their acting
       line as a dotted one */
    const reportsTo = (j) => { const r = (j && j.b && j.b.ov && j.b.ov['Reports To']) || []; return [r[0], r[1]].filter(Boolean).map((t) => String(t)); };
    const posOfText = (txt) => { const id = byName.get(key(txt)); return id && posOfEmp.get(id); };
    const added = [];
    if (vacancies) for (const j of SEED.jobs) {
      if (list.some((g) => g.jd === j.code)) continue;
      let want = parseInt(String(((j.b.ov || {}).Headcount || [])[0] || '').replace(/[^\d]/g, ''), 10); if (!want || want > 200) want = 1;
      let parent = ''; for (const t of reportsTo(j)) { parent = posOfText(t) || ''; if (parent) break; }
      if (!parent) { const h = headOf.get(j.dept); parent = (h && posOfEmp.get(h)) || ''; }
      const g = { id: 'P-' + String(++n).padStart(4, '0'), ar: j.ar || '', en: j.en || '', jd: j.code, dept: j.dept, parent, dotted: [], emps: [], count: want, hire: 0, prio: '', target: '', note: 'وصف وظيفي بلا شاغل — شاغر' };
      list.push(g); added.push(g); vac += want;
    }
    if (added.length) {
      const fold = (t) => foldTitle(String(t || '').split(/\s+[—–-]\s+|\s*\(/)[0]);
      const vacant = new Map(); for (const g of added) for (const t of [g.ar, g.en]) if (t) vacant.set(fold(t), g.id);
      const par2 = new Map(list.map((g) => [g.id, g.parent]));
      const cyc2 = (c, m) => { let x = m, k = 0; while (x && k++ < 3000) { if (x === c) return true; x = par2.get(x); } return false; };
      for (const g of list) {
        if (!g.jd || !g.emps.length) continue;
        const v = reportsTo(JOBS[g.jd]).map((t) => vacant.get(fold(t))).find(Boolean);
        if (!v || v === g.parent || cyc2(g.id, v)) continue;
        if (g.parent) g.dotted = [g.parent, ...g.dotted.filter((d) => d !== g.parent)].slice(0, 6);
        g.parent = v; par2.set(g.id, v);
      }
      /* roots left without a manager go under a vacant managing position of their own department */
      const lvl = (t) => /(مدير|manager|head|رئيس|director)/i.test(String(t || ''));
      for (const g of list) {
        if (g.parent || added.includes(g)) continue;
        const v = added.find((x) => x.dept && x.dept === g.dept && lvl(x.ar + ' ' + x.en) && !cyc2(g.id, x.id));
        if (v) { g.parent = v.id; par2.set(g.id, v.id); }
      }
    }
    return { list, vacancies: vac, roots: list.filter((o) => !o.parent).length, merged: SEED.emps.length - groups.size };
  },
  /* ---------- view-only links to the position chart, for people without an account: the token is shown once and
     only its sha256 is kept; 1–90 days; revoked or expired links answer exactly like an unknown one. ---------- */
  async posShareList({ token }) {
    await loadData(); await admin(token);
    const ed = await getJSON('edits', {}), now0 = Date.now();
    return { links: (ed.posShares || []).map((l) => ({ id: l.id, note: l.note, at: l.at, by: l.by, exp: l.exp, opens: l.opens || 0, last: l.last || '', state: l.revoked ? 'revoked' : Date.parse(l.exp) < now0 ? 'expired' : 'active' })) };
  },
  async posShareCreate({ token, days, note }) {
    await loadData(); const { email, u } = await admin(token);
    const d = Math.round(Number(days)); if (!(d >= 1 && d <= 90)) err('invalid', 'مدة الرابط من يوم إلى 90 يوماً');
    const ed = await getJSON('edits', {}), tok = crypto.randomBytes(24).toString('base64url');
    const l = { id: crypto.randomBytes(6).toString('hex'), hash: crypto.createHash('sha256').update(tok).digest('hex'), note: String(note || '').trim().slice(0, 120), at: now(), by: u.name, exp: new Date(Date.now() + d * 864e5).toISOString(), opens: 0 };
    ed.posShares = [l, ...(ed.posShares || [])].slice(0, 100);
    await setJSON('edits', ed);
    await logVisit(email, u.name, 'pos-share', 'رابط اطلاع على هيكل المناصب لمدة ' + d + ' يوم' + (l.note ? ' — ' + l.note : ''));
    return { id: l.id, token: tok, exp: l.exp };
  },
  async posShareRevoke({ token, id }) {
    await loadData(); const { email, u } = await admin(token);
    const ed = await getJSON('edits', {}), l = (ed.posShares || []).find((x) => x.id === id); if (!l) err('not_found', 'الرابط غير موجود');
    l.revoked = now(); await setJSON('edits', ed);
    await logVisit(email, u.name, 'pos-share-revoke', 'إلغاء رابط اطلاع على هيكل المناصب' + (l.note ? ' — ' + l.note : ''));
    return { ok: true };
  },
  async posSharePublic({ share }) {
    await loadData();
    const tok = String(share || ''), hash = /^[A-Za-z0-9_-]{20,64}$/.test(tok) ? crypto.createHash('sha256').update(tok).digest('hex') : '';
    const ed = await getJSON('edits', {}), l = hash && (ed.posShares || []).find((x) => x.hash === hash);
    if (!l || l.revoked || Date.parse(l.exp) < Date.now()) err('not_found', 'الرابط غير صالح أو انتهت صلاحيته');
    l.opens = (l.opens || 0) + 1; l.last = now(); await setJSON('edits', ed);
    const byId = new Map(SEED.emps.map((e) => [e[0], e])), P = ed.positions || { list: [] }, used = new Set();
    const list = (P.list || []).map((x) => {
      const ids = (Array.isArray(x.emps) ? x.emps : x.emp ? [x.emp] : []).filter((id) => byId.has(id)); used.add(Number(x.dept) || 0);
      return { id: x.id, ar: x.ar || '', en: x.en || '', jd: x.jd ? (erpCodeOf(x.jd) || x.jd) : '', dept: Number(x.dept) || 0, parent: x.parent || '', dotted: x.dotted || [], emps: ids.map((_, i) => 'h' + i),
        count: Math.max(Number(x.count) || 0, ids.length, ids.length ? 0 : 1), hire: Number(x.hire) || 0, prio: x.prio || '', target: x.target || '', note: '', occ: ids.map((id) => ({ id: '', name: byId.get(id)[1], empno: '' })) };
    });
    const st = await settings();
    return { list, at: P.at || '', exp: l.exp, depts: SEED.depts.filter((d) => used.has(d.no)).map((d) => ({ no: d.no, ar: d.ar, en: d.en })), settings: publicSettings(st) };
  },
  async notifList({ token }) {
    const { email } = await auth(token), l = ((await getJSON('notif', {}))[lower(email)] || []).slice(0, 150);
    return { items: l, unread: l.filter((n) => !n.read).length, tasks: l.filter((n) => !n.read && n.k === 'task').length };
  },
  async notifRead({ token, ids, all: every }) {
    const { email } = await auth(token), st = await getJSON('notif', {}), l = st[lower(email)] || [], w = new Set((Array.isArray(ids) ? ids : []).map(String));
    let n = 0; for (const x of l) if (!x.read && (every === true || w.has(x.id))) { x.read = true; n++; }
    if (n) await setJSON('notif', st); return { changed: n };
  },
  /* live screen: the newest actions after `since` (a 'YYYY-MM-DD HH:MM:SS' Baghdad time). Admin sees everyone; others only themselves. */
  async liveFeed({ token, since, limit }) {
    const { email, u } = await auth(token), all = u.role === 'admin';
    const v = await getJSON('visits', []), s = String(since || ''), n = Math.min(Number(limit) || 600, 2000), out = [];
    for (let i = v.length - 1; i >= 0 && out.length < n; i--) { const x = v[i]; if (s && x[0] < s) break; if (all || x[1] === email) out.push(x); }
    return { now: now(), all, visits: out };
  },
  async listVisits({ token, limit }) { await admin(token); const v = await getJSON('visits', []); return { visits: v.slice(-Math.min(Number(limit) || 400, 2000)).reverse() }; },
  async saveSettings({ token, settings: d = {} }) {
    await admin(token); const s = await getJSON('settings', {});
    for (const k of ['company_ar', 'company_en', 'system_title', 'notify_email', 'theme', 'app_url', 'logo']) {
      if (d[k] === undefined) continue;
      let v = String(d[k]);
      if (k === 'logo' && v && (v.length > 60000 || !v.startsWith('data:image/'))) err('invalid', 'الشعار كبير جداً أو بصيغة غير مدعومة');
      s[k] = k === 'logo' ? v : v.slice(0, 200);
    }
    await setJSON('settings', s); return { settings: publicSettings(await settings()) };
  },
};

Object.assign(R_, R);
export default async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (req.method === 'GET') return ok({ service: 'L-O HR API', version: '1.0' });
  let body; try { body = JSON.parse(await req.text()); } catch { return fail('bad_request', 'طلب غير صالح'); }
  const fn = R[body.action]; if (!fn) return fail('bad_action', 'إجراء غير معروف');
  try { await migrateV3(); return ok(await fn(body)); }
  catch (e) { if (e instanceof ApiError) return fail(e.code, e.message); console.error(e); return fail('server', 'حدث خطأ في الخادم، أعد المحاولة'); }
};

export const config = { path: '/api' };
