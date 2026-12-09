/**
 * Linking job descriptions to the ERP's job titles (titleMapPreview / titleMapApply / saveJob).
 * Runs the real API bundle against a temporary store, fake data and a fake ERP:  node --test tests/
 * Every name and code here is made up.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = await fs.mkdtemp(path.join(os.tmpdir(), 'lohr-test-'));
const DATA = path.join(TMP, 'blobs');
process.env.DATA_DIR = DATA;

let erpTitles = [];
let erpKeySeen = '';
const erp = http.createServer((req, res) => {
  erpKeySeen = req.headers['x-api-key'] || '';
  if (req.url !== '/api/integrations/v1/job-titles') { res.writeHead(404); return res.end(); }
  if (!/^lo_test1234_/.test(erpKeySeen)) { res.writeHead(401); return res.end('{}'); }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ data: { jobTitles: erpTitles, departments: [] } }));
});

let call;
const TOKEN = 'tok-admin', KEY = 'lo_test1234_' + 'x'.repeat(24);
const job = (code, dept, ar, en) => ({ code, dept, ar, en, b: { purpose: ['p', 'غ'], duties: [], kpis: [{ en: 'k', ar: 'م', w: 100 }], qual: {}, tech: [], beh: [], ov: {} } });

async function put(key, value) {
  const { getStore } = await import(path.join(ROOT, 'server/store.mjs'));
  await getStore().setJSON(key, value);
}

before(async () => {
  await new Promise((r) => erp.listen(0, '127.0.0.1', r));
  process.env.ERP_API_URL = 'http://127.0.0.1:' + erp.address().port + '/api';
  const out = path.join(TMP, 'api.bundle.mjs');
  execFileSync(path.join(ROOT, 'node_modules/.bin/esbuild'), ['netlify/functions/api.mjs', '--bundle', '--platform=node', '--format=esm',
    '--alias:@netlify/blobs=./server/store.mjs', '--outfile=' + out, '--log-level=warning'], { cwd: ROOT });
  await put('users', { 'owner@test.local': { name: 'Owner Test', role: 'admin', owner: true, active: true } });
  await put('sess/' + TOKEN, { email: 'owner@test.local', exp: Date.now() + 3600e3 });
  await put('mig/v3', { at: 'x' });
  // the repository's one-off data migrations are marked done so only the fake data below is in play
  const migrations = JSON.parse(await fs.readFile(path.join(ROOT, 'data/migrations.json'), 'utf8'));
  await put('edits', { applied: migrations.map((m) => m.id) });
  await put('data', {
    depts: [{ no: 5, en: 'Sales', ar: 'المبيعات' }, { no: 11, en: 'Marketing', ar: 'التسويق' }, { no: 12, en: 'CRM', ar: 'علاقات العملاء' }],
    jobs: [
      job('LO-SAL-01', 5, 'مدير المبيعات', 'Sales Manager'),          // already recoded in the ERP: LO-SAL-01 is an alias
      job('SAL-SC-001', 5, 'مستشار مبيعات', 'Sales Consultant'),        // already carries the new code
      job('LO-MKT-01', 11, 'مدير التسويق', 'Head of Marketing'),        // matched by folded name inside its department
      job('LO-CRM-02', 12, 'موظف إستقبال', 'Receptionist'),            // folded name (إ/ا) in CRM
      job('LO-CRM-09', 12, 'وظيفة لا مثيل لها', 'Nothing Like It'),    // no match: waits for HR
      job('LO-CRM-20', 12, 'وظيفة أولى', 'First Unknown'),              // waits for HR
      job('LO-CRM-21', 12, 'وظيفة ثانية', 'Second Unknown'),            // waits for HR
      job('LO-SAL-07', 5, 'مندوب', 'Sales Rep'),                         // two descriptions, one ERP title → duplicate
      job('LO-SAL-08', 5, 'مندوب', 'Sales Rep'),
    ],
    emps: [], profiles: {},
  });
  const api = (await import(out)).default;
  call = async (action, body = {}) => {
    const r = await api(new Request('http://local/api', { method: 'POST', body: JSON.stringify({ action, token: TOKEN, ...body }) }));
    return r.json();
  };
  erpTitles = [
    { code: 'SAL-SM-001', name: 'Sales Manager', nameAr: null, department: { code: 'SAL', name: 'المبيعات' }, aliases: [{ code: 'LO-SAL-01', name: 'Sales Manager' }] },
    { code: 'SAL-SC-001', name: 'Sales Consultant', nameAr: null, department: { code: 'SAL', name: 'المبيعات' }, aliases: [] },
    { code: 'MKT-MM-001', name: 'Marketing Manager', nameAr: 'مدير التسويق', department: { code: 'MKT', name: 'قسم التسويق' }, aliases: [] },
    { code: 'CRM-RCP-001', name: 'Receptionist', nameAr: 'موظف استقبال', department: { code: 'CRM', name: 'علاقات العملاء' }, aliases: [] },
    { code: 'MKT-RCP-001', name: 'Receptionist', nameAr: 'موظف استقبال', department: { code: 'MKT', name: 'قسم التسويق' }, aliases: [] },
    { code: 'SAL-REP-001', name: 'Sales Rep', nameAr: 'مندوب', department: { code: 'SAL', name: 'المبيعات' }, aliases: [] },
    { code: 'CRM-X-002', name: 'Spare', nameAr: 'احتياط', department: { code: 'CRM', name: 'علاقات العملاء' }, aliases: [] },
    { code: 'CRM-CX-001', name: 'CX Manager', nameAr: 'مدير تجربة العملاء', department: { code: 'CRM', name: 'علاقات العملاء' }, aliases: [] },
  ];
});
after(async () => { erp.close(); await fs.rm(TMP, { recursive: true, force: true }); });

test('nothing is read from the ERP before the owner sets the key', async () => {
  const r = await call('titleMapPreview');
  assert.equal(r.ok, false); assert.equal(r.error, 'erp_off');
  const k = await call('erpTitlesKey', { key: KEY });
  assert.equal(k.ok, true); assert.equal(k.configured, true); assert.equal(k.key, undefined);
});

test('matches by new code, by old code, and by folded name inside the department; the rest waits', async () => {
  const r = await call('titleMapPreview');
  assert.equal(r.ok, true, r.message);
  const by = Object.fromEntries(r.rows.map((x) => [x.code, x]));
  assert.deepEqual([by['SAL-SC-001'].status, by['SAL-SC-001'].method, by['SAL-SC-001'].erp], ['auto', 'new_code', 'SAL-SC-001']);
  assert.deepEqual([by['LO-SAL-01'].status, by['LO-SAL-01'].method, by['LO-SAL-01'].erp], ['auto', 'old_code', 'SAL-SM-001']);
  assert.deepEqual([by['LO-MKT-01'].status, by['LO-MKT-01'].method, by['LO-MKT-01'].erp], ['auto', 'name', 'MKT-MM-001']);
  assert.deepEqual([by['LO-CRM-02'].status, by['LO-CRM-02'].erp], ['auto', 'CRM-RCP-001'], 'same name in Marketing is not taken');
  assert.equal(by['LO-CRM-09'].status, 'pending');
  assert.equal(by['LO-SAL-07'].status, 'duplicate'); assert.equal(by['LO-SAL-08'].status, 'duplicate');
  assert.equal(r.summary.auto, 4); assert.equal(r.summary.pending, 3); assert.equal(r.summary.duplicate, 2);
  assert.equal(erpKeySeen, KEY);
});

test('nothing is saved by the preview; applying saves once and repeating changes nothing', async () => {
  let b = await call('bootstrap'); assert.deepEqual(b.jobMap, {});
  const p = await call('titleMapPreview');
  const a1 = await call('titleMapApply', { planHash: p.hash, decisions: { 'LO-CRM-09': 'CRM-CX-001' } });
  assert.equal(a1.ok, true, a1.message); assert.equal(a1.changed, 5);
  b = await call('bootstrap');
  assert.equal(b.jobMap['LO-SAL-01'].erp, 'SAL-SM-001'); assert.equal(b.jobMap['LO-SAL-01'].old, 'LO-SAL-01');
  assert.equal(b.jobMap['LO-CRM-09'].method, 'hr'); assert.equal(b.jobMap['LO-CRM-09'].by, 'Owner Test');
  assert.ok(b.jobs.find((j) => j.code === 'LO-SAL-01'), 'the description keeps its key');
  const p2 = await call('titleMapPreview');
  const a2 = await call('titleMapApply', { planHash: p2.hash, decisions: { 'LO-CRM-09': 'CRM-CX-001' } });
  assert.equal(a2.changed, 0);
  const b2 = await call('bootstrap'); assert.deepEqual(b2.jobMap, b.jobMap);
});

test('one ERP title cannot take two descriptions, and an unknown code is refused', async () => {
  const p = await call('titleMapPreview');
  const two = await call('titleMapApply', { planHash: p.hash, decisions: { 'LO-CRM-20': 'CRM-X-002', 'LO-CRM-21': 'CRM-X-002' } });
  assert.equal(two.ok, false); assert.match(two.message, /وصفين/);
  const unknown = await call('titleMapApply', { planHash: p.hash, decisions: { 'LO-CRM-20': 'NOPE-001' } });
  assert.equal(unknown.ok, false); assert.match(unknown.message, /غير موجود/);
  const taken = await call('titleMapApply', { planHash: p.hash, decisions: { 'LO-CRM-20': 'SAL-SM-001' } });
  assert.equal(taken.ok, false, 'a title already linked to another description is refused');
  const b = await call('bootstrap'); assert.equal(b.jobMap['LO-CRM-20'], undefined, 'nothing saved after a refusal');
  erpTitles.push({ code: 'SAL-SM-002', name: 'Sales Manager', nameAr: null, department: { code: 'SAL', name: 'المبيعات' }, aliases: [{ code: 'LO-SAL-01', name: '' }] });
  const p2 = await call('titleMapPreview');
  assert.equal(p2.rows.find((r) => r.code === 'LO-SAL-01').status, 'saved', 'a saved link stays even when a new alias appears');
  erpTitles.pop();
  const stale = await call('titleMapApply', { planHash: p.hash });
  assert.equal(stale.ok, true, 'the list is the same again, so the old preview still holds');
});

test('a new description is only written for a title that exists in the ERP', async () => {
  const no = await call('saveJob', { isNew: true, job: { ...job('LO-CRM-10', 12, 'وصف جديد', 'New JD') } });
  assert.equal(no.ok, false); assert.match(no.message, /الـ ERP/);
  erpTitles.push({ code: 'CRM-SUP-001', name: 'CRM Supervisor', nameAr: 'مشرف علاقات العملاء', department: { code: 'CRM', name: 'علاقات العملاء' }, aliases: [] });
  const p = await call('titleMapPreview'); await call('titleMapApply', { planHash: p.hash });
  const yes = await call('saveJob', { isNew: true, job: { ...job('LO-CRM-10', 12, 'مشرف علاقات العملاء', 'CRM Supervisor'), erpCode: 'CRM-SUP-001' } });
  assert.equal(yes.ok, true, yes.message);
  const b = await call('bootstrap'); assert.equal(b.jobMap['LO-CRM-10'].erp, 'CRM-SUP-001');
  const again = await call('saveJob', { isNew: true, job: { ...job('LO-CRM-11', 12, 'x', 'y'), erpCode: 'CRM-SUP-001' } });
  assert.equal(again.ok, false);
});

test('the feed the ERP pulls carries the new code next to the old one', async () => {
  const k = await call('erpKey', { regenerate: true }); assert.equal(k.ok, true, k.message);
  const f = await call('erpFeed', { key: k.key });
  const j = f.feed.jobs.find((x) => x.code === 'LO-MKT-01');
  assert.equal(j.erpCode, 'MKT-MM-001');
  assert.equal(f.feed.jobs.find((x) => x.code === 'LO-CRM-20').erpCode, null);
});
