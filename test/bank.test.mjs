// Bank sync test against a fake Enable Banking API. Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { makeD1 } from './helpers.mjs';
import worker from '../src/worker.js';
import { _bankInternal } from '../src/bank.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PKCS8 = privateKey.export({ type: 'pkcs8', format: 'pem' });
const PKCS1 = privateKey.export({ type: 'pkcs1', format: 'pem' });

const ORIGIN = 'https://samhoffbudget.example.workers.dev';
const env = { DB: makeD1(), AI: { run: async () => ({ response: '{}' }) }, SETUP_CODE: 'code-123' };
let cookie = '';
async function call(method, path, body) {
  const headers = { cookie, origin: ORIGIN };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await worker.fetch(new Request(ORIGIN + '/api/' + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: 'manual' }), env, {});
  const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const ct = res.headers.get('content-type') || '';
  return { status: res.status, location: res.headers.get('location'), data: ct.includes('json') ? await res.json() : await res.text() };
}

// ---- fake Enable Banking ----
const calls = [];
let bankTx = [];
function verifyJWT(auth) {
  const [h, p, s] = auth.replace('Bearer ', '').split('.');
  const v = createVerify('RSA-SHA256'); v.update(`${h}.${p}`);
  assert.ok(v.verify(publicKey, Buffer.from(s, 'base64url')), 'JWT signature must verify');
  const head = JSON.parse(Buffer.from(h, 'base64url')), body = JSON.parse(Buffer.from(p, 'base64url'));
  assert.equal(head.alg, 'RS256'); assert.equal(head.kid, 'app-uuid-1');
  assert.equal(body.iss, 'enablebanking.com'); assert.equal(body.aud, 'api.enablebanking.com');
  assert.ok(body.exp - body.iat <= 86400);
}
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url); const method = init.method || 'GET';
  calls.push(`${method} ${u.pathname}`);
  verifyJWT(init.headers.authorization);
  const j = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json' } });
  if (u.pathname === '/aspsps') return j({ aspsps: [{ name: 'Tatra banka', country: 'SK', maximum_consent_validity: 90 * 86400 }, { name: 'VUB', country: 'SK' }] });
  if (u.pathname === '/auth') {
    const b = JSON.parse(init.body);
    assert.equal(b.aspsp.name, 'Tatra banka'); assert.equal(b.psu_type, 'personal');
    assert.equal(b.redirect_url, ORIGIN + '/api/bank/callback');
    const days = (Date.parse(b.access.valid_until) - Date.now()) / 86400000;
    assert.ok(days > 85 && days <= 90, 'consent capped at the bank maximum');
    return j({ url: 'https://tilisy.enablebanking.com/welcome?state=' + b.state, authorization_id: 'a1' });
  }
  if (u.pathname === '/sessions' && method === 'POST') {
    assert.equal(JSON.parse(init.body).code, 'auth-code-xyz');
    return j({ session_id: 'sess-1', aspsp: { name: 'Tatra banka', country: 'SK' }, access: { valid_until: new Date(Date.now() + 89 * 86400000).toISOString() },
      accounts: [{ uid: 'acc-uid-1', account_id: { iban: 'SK3111000000002612345678' }, name: 'Účet pre modrú planétu', currency: 'EUR' }] });
  }
  if (u.pathname === '/accounts/acc-uid-1/transactions') {
    if (!u.searchParams.get('continuation_key')) return j({ transactions: bankTx.slice(0, 3), continuation_key: 'page2' });
    return j({ transactions: bankTx.slice(3), continuation_key: null });
  }
  if (u.pathname === '/sessions/sess-1' && method === 'DELETE') return j({ message: 'OK' });
  return j({ message: 'not found ' + u.pathname }, 404);
};

const d = (n) => { const x = new Date(); x.setUTCDate(x.getUTCDate() - n); return x.toISOString().slice(0, 10); };

test('PKCS#1 keys are converted and work', async () => {
  const e1 = { EB_APP_ID: 'app-uuid-1', EB_PRIVATE_KEY: PKCS1 };
  verifyJWT('Bearer ' + await _bankInternal.jwt(e1));
});

test('normalise', async () => {
  const t = await _bankInternal.normalise({ transaction_amount: { amount: '-12.50', currency: 'EUR' }, credit_debit_indicator: 'DBIT', booking_date: '2026-12-01',
    creditor: { name: 'BILLA' }, remittance_information: ['Platba kartou'], status: 'BOOK' }, 'SK00');
  assert.equal(t.kind, 'expense'); assert.equal(t.amount_cents, 1250); assert.equal(t.payee, 'BILLA'); assert.ok(t.bank_ref.startsWith('SK00:h:'));
});

test('connect, import, match, dedupe, review', async () => {
  await call('POST', 'setup', { code: 'code-123', users: [{ username: 'sam', display_name: 'Sam', password: 'password-1' }] });
  await call('POST', 'login', { username: 'sam', password: 'password-1' });

  let r = await call('GET', 'bank/status');
  assert.equal(r.data.configured, false);
  assert.equal(r.data.callback_url, ORIGIN + '/api/bank/callback');
  assert.equal((await call('POST', 'bank/connect', { bank: 'Tatra banka' })).status, 400);

  env.EB_APP_ID = 'app-uuid-1'; env.EB_PRIVATE_KEY = PKCS8;
  r = await call('GET', 'bank/banks?country=SK');
  assert.deepEqual(r.data.banks.map((b) => b.name), ['Tatra banka', 'VUB']);

  // Existing entries: a hand-entered Lidl shop (should be matched, not duplicated) and an older Billa entry with a category.
  await call('POST', 'transactions', { kind: 'expense', amount: '23,47', category_id: 1, date: d(3), payee: 'Lidl' });
  await call('POST', 'transactions', { kind: 'expense', amount: 8, category_id: 1, date: d(40), payee: 'BILLA' });

  bankTx = [
    { entry_reference: 'E1', transaction_amount: { amount: '23.47', currency: 'EUR' }, credit_debit_indicator: 'DBIT', booking_date: d(2), creditor: { name: 'LIDL SK 123' }, status: 'BOOK' },
    { entry_reference: 'E2', transaction_amount: { amount: '15.20', currency: 'EUR' }, credit_debit_indicator: 'DBIT', booking_date: d(5), creditor: { name: 'BILLA' }, status: 'BOOK' },
    { entry_reference: 'E3', transaction_amount: { amount: '2150.00', currency: 'EUR' }, credit_debit_indicator: 'CRDT', booking_date: d(10), debtor: { name: 'Galileo School s.r.o.' }, remittance_information: ['Mzda 11/2026'], status: 'BOOK' },
    { entry_reference: 'E4', transaction_amount: { amount: '9.99', currency: 'EUR' }, credit_debit_indicator: 'DBIT', booking_date: d(1), creditor: { name: 'Pending shop' }, status: 'PDNG' },
    { transaction_amount: { amount: '4.10', currency: 'EUR' }, credit_debit_indicator: 'DBIT', booking_date: d(7), remittance_information: ['POS Kaviareň Piešťany'], status: 'BOOK' },
  ];

  r = await call('POST', 'bank/connect', { bank: 'Tatra banka', country: 'SK' });
  assert.match(r.data.url, /enablebanking\.com/);
  const state = new URL(r.data.url).searchParams.get('state');

  // a forged state is refused
  r = await call('GET', 'bank/callback?state=forged&code=auth-code-xyz');
  assert.equal(r.status, 302); assert.match(r.location, /#\/bank\?error=/);

  r = await call('GET', `bank/callback?state=${state}&code=auth-code-xyz`);
  assert.equal(r.status, 302, JSON.stringify(r.data));
  assert.match(r.location, /connected=1&imported=3&matched=1/, r.location);

  r = await call('GET', 'bank/status');
  assert.equal(r.data.configured, true);
  assert.equal(r.data.connections[0].accounts[0].iban, 'SK3111000000002612345678');
  assert.equal(r.data.connections[0].accounts[0].synced_until, d(2));
  assert.equal(r.data.to_review, 2); // salary + café have no earlier category; BILLA learned "Groceries"

  const all = (await call('GET', 'transactions?limit=100')).data.transactions;
  const billa = all.find((t) => t.bank_ref === 'SK3111000000002612345678:E2');
  assert.equal(billa.category_id, 1); assert.equal(billa.needs_review, 0);
  const lidl = all.filter((t) => t.amount_cents === 2347);
  assert.equal(lidl.length, 1); assert.equal(lidl[0].payee, 'Lidl'); assert.ok(lidl[0].bank_ref);
  const cafe = all.find((t) => t.amount_cents === 410);
  assert.equal(cafe.payee, 'POS Kaviareň Piešťany'); assert.equal(cafe.needs_review, 1);
  assert.ok(!all.some((t) => t.payee === 'Pending shop'));
  const salary = all.find((t) => t.kind === 'income');
  assert.equal(salary.payee, 'Galileo School s.r.o.'); assert.equal(salary.note, 'Mzda 11/2026');

  // syncing again adds nothing
  r = await call('POST', 'bank/sync', {});
  assert.deepEqual([r.data.imported, r.data.matched, r.data.errors.length], [0, 0, 0]);
  assert.equal((await call('GET', 'transactions?limit=100')).data.transactions.length, all.length);

  // review list, and saving clears the flag
  r = await call('GET', 'transactions?review=1');
  assert.equal(r.data.transactions.length, 2);
  await call('PUT', 'transactions/' + cafe.id, { kind: 'expense', amount: 4.1, category_id: 2, date: cafe.date, payee: cafe.payee });
  assert.equal((await call('GET', 'summary')).data.to_review, 1);

  // scheduled job runs without errors
  let waited; await worker.scheduled({}, env, { waitUntil: (p) => { waited = p; } }); await waited;

  // disconnect
  const id = (await call('GET', 'bank/status')).data.connections[0].id;
  assert.equal((await call('DELETE', 'bank/connections/' + id)).status, 200);
  assert.ok(calls.includes('DELETE /sessions/sess-1'));
  assert.equal((await call('GET', 'bank/status')).data.connections.length, 0);
});
