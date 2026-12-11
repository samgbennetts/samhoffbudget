// End-to-end test of the API using Node's built-in SQLite as a stand-in for D1
// and a fake Workers AI. Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeD1 } from './helpers.mjs';
import worker, { _internal } from '../src/worker.js';

const fakeAI = {
  agreed: false,
  async run(model, input) {
    if (input.prompt === 'agree') { this.agreed = true; return { response: 'ok' }; }
    if (!this.agreed) throw new Error('5016: Prior to using this model, you must submit the prompt \'agree\'');
    assert.match(input.image, /^data:image\/jpeg;base64,/);
    return { response: 'Here you go:\n```json\n{"merchant":"Lidl Piešťany","date":"2026-12-10","total":"23,47","currency":"EUR","category":"Groceries","items":[{"sk":"Chlieb tmavý","en":"Dark bread","amount":1.29},{"sk":"Mlieko polotučné","en":"Semi-skimmed milk","amount":0.99}],"summary_en":"Weekly groceries at Lidl.",}\n```' };
  },
};

const env = { DB: makeD1(), AI: fakeAI, SETUP_CODE: 'letmein-123' };
const ORIGIN = 'https://samhoffbudget.example.workers.dev';
let cookie = '';
async function call(method, path, body, extraHeaders = {}) {
  const headers = { cookie, origin: ORIGIN, ...extraHeaders };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await worker.fetch(new Request(ORIGIN + '/api/' + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined }), env, {});
  const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const ct = res.headers.get('content-type') || '';
  return { status: res.status, data: ct.includes('json') ? await res.json() : await res.text() };
}

test('helpers', () => {
  assert.equal(_internal.addInterval('2026-01-31', 'monthly'), '2026-02-28');
  assert.equal(_internal.addInterval('2026-12-15', 'monthly'), '2027-01-15');
  assert.equal(_internal.addInterval('2026-11-30', 'quarterly'), '2027-02-28');
  assert.equal(_internal.addInterval('2026-12-29', 'weekly'), '2027-01-05');
  assert.equal(_internal.addInterval('2028-02-29', 'yearly'), '2029-02-28');
  assert.equal(_internal.toCents('12,34'), 1234);
  assert.equal(_internal.shiftMonth('2026-01', -1), '2025-12');
  assert.deepEqual(_internal.parseCSV('a;b\n"x;y";2\n'), [['a', 'b'], ['x;y', '2']]);
});

test('full flow', async () => {
  // not signed in
  assert.equal((await call('GET', 'me')).status, 401);
  assert.equal((await call('GET', 'setup')).data.needsSetup, true);

  // setup
  assert.equal((await call('POST', 'setup', { code: 'wrong', users: [] })).status, 403);
  let r = await call('POST', 'setup', { code: 'letmein-123', users: [
    { username: 'sam', display_name: 'Sam', password: 'correct-horse' },
    { username: 'sarah', display_name: 'Sarah', password: 'battery-staple' }] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await call('POST', 'setup', { code: 'letmein-123', users: [{ username: 'x', password: '12345678' }] })).status, 403);

  // login
  assert.equal((await call('POST', 'login', { username: 'sam', password: 'nope-nope' })).status, 401);
  r = await call('POST', 'login', { username: 'SAM', password: 'correct-horse' });
  assert.equal(r.status, 200); assert.equal(r.data.user.display_name, 'Sam'); assert.ok(cookie.startsWith('shb_session='));
  assert.equal((await call('GET', 'me')).data.user.username, 'sam');

  // cross-site write is blocked
  assert.equal((await call('POST', 'transactions', { amount: 1 }, { origin: 'https://evil.example' })).status, 403);

  // categories + transactions
  const cats = (await call('GET', 'categories')).data.categories;
  const groceries = cats.find((c) => c.name === 'Groceries');
  const salary = cats.find((c) => c.name === 'Salary');
  r = await call('POST', 'transactions', { kind: 'expense', amount: '45,60', category_id: groceries.id, date: '2026-12-05', payee: 'Tesco', note: 'weekly shop' });
  assert.equal(r.status, 201); assert.equal(r.data.transaction.amount_cents, 4560); assert.equal(r.data.transaction.user_name, 'Sam');
  const txId = r.data.transaction.id;
  await call('POST', 'transactions', { kind: 'income', amount: 2100, category_id: salary.id, date: '2026-12-01', payee: 'Galileo School' });
  await call('POST', 'transactions', { kind: 'expense', amount: 30, category_id: groceries.id, date: '2026-11-20' });
  assert.equal((await call('POST', 'transactions', { amount: -5 })).status, 400);
  assert.equal((await call('POST', 'transactions', { amount: 5, date: '12/05/2026' })).status, 400);
  r = await call('PUT', 'transactions/' + txId, { kind: 'expense', amount: 46, category_id: groceries.id, date: '2026-12-05', payee: 'Tesco' });
  assert.equal(r.data.transaction.amount_cents, 4600);
  r = await call('GET', 'transactions?month=2026-12');
  assert.equal(r.data.transactions.length, 2);
  assert.equal((await call('GET', 'transactions?month=2026-12&q=tesco')).data.transactions.length, 1);

  // budgets
  await call('PUT', 'budgets', { budgets: [{ category_id: groceries.id, limit: '400' }, { category_id: salary.id, limit: '' }] });
  r = await call('GET', 'summary?month=2026-12');
  assert.equal(r.data.income_cents, 210000);
  assert.equal(r.data.expense_cents, 4600);
  assert.equal(r.data.budget_total_cents, 40000);
  assert.equal(r.data.trend.length, 6);
  assert.equal(r.data.trend.at(-2).expense, 3000); // November
  assert.equal(r.data.categories.find((c) => c.id === groceries.id).spent_cents, 4600);

  // bills
  r = await call('POST', 'bills', { name: 'Rent', amount: 650, frequency: 'monthly', next_due: '2026-12-31', category_id: cats.find((c) => c.name === 'Housing & rent').id });
  assert.equal(r.status, 201);
  const billId = r.data.bill.id;
  r = await call('POST', `bills/${billId}/pay`, { date: '2026-12-10' });
  assert.equal(r.data.next_due, '2027-01-31');
  r = await call('POST', `bills/${billId}/pay`);              // no body at all
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.next_due, '2027-02-28');
  assert.equal((await call('GET', 'transactions?month=2026-12')).data.transactions.filter((t) => t.payee === 'Rent' && t.bill_id === billId).length >= 1, true);

  // reports + CSV export/import
  r = await call('GET', 'reports?from=2026-11&to=2026-12');
  assert.ok(r.data.rows.length >= 3);
  r = await call('GET', 'export.csv');
  assert.match(r.data, /date,type,amount,category,payee,note,added_by/);
  assert.match(r.data, /2026-12-05,expense,46.00,Groceries,Tesco/);
  r = await call('POST', 'import', { csv: 'Date;Category;Amount;Payee;Notes\n03.12.2026;Groceries;12,50;Billa;milk\n04.12.2026;Pets;20;Zoo shop;\nbad;row;x;;\n' });
  assert.equal(r.data.imported, 2); assert.equal(r.data.new_categories, 1); assert.deepEqual(r.data.skipped_rows, [4]);

  // receipts (first call triggers the licence "agree" path)
  const tinyJpeg = 'data:image/jpeg;base64,' + Buffer.from('fake-jpeg-bytes').toString('base64');
  r = await call('POST', 'receipts', { image: tinyJpeg });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.ai_ok, true);
  assert.equal(r.data.receipt.total_cents, 2347);
  assert.equal(r.data.receipt.merchant, 'Lidl Piešťany');
  assert.equal(r.data.receipt.items[0].en, 'Dark bread');
  assert.equal(r.data.receipt.category_id, groceries.id);
  const rid = r.data.receipt.id;
  r = await call('GET', `receipts/${rid}`);
  assert.equal(r.data.receipt.items.length, 2);
  const img = await worker.fetch(new Request(`${ORIGIN}/api/receipts/${rid}/image`, { headers: { cookie } }), env, {});
  assert.equal(img.headers.get('content-type'), 'image/jpeg');
  assert.equal(Buffer.from(await img.arrayBuffer()).toString(), 'fake-jpeg-bytes');
  assert.equal((await call('POST', 'receipts', { image: 'data:text/html;base64,AAAA' })).status, 400);

  // password change, logout
  assert.equal((await call('POST', 'password', { current: 'wrong', next: 'new-password-1' })).status, 403);
  assert.equal((await call('POST', 'password', { current: 'correct-horse', next: 'new-password-1' })).status, 200);
  await call('POST', 'logout');
  assert.equal((await call('GET', 'me')).status, 401);
  assert.equal((await call('POST', 'login', { username: 'sam', password: 'new-password-1' })).status, 200);

  // forgotten password via setup code
  assert.equal((await call('POST', 'reset', { code: 'nope', username: 'sarah', password: 'reset-pass-9' })).status, 403);
  assert.equal((await call('POST', 'reset', { code: 'letmein-123', username: 'sarah', password: 'reset-pass-9' })).status, 200);
  assert.equal((await call('POST', 'login', { username: 'sarah', password: 'reset-pass-9' })).status, 200);
});
