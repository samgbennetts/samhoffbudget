// SamHoffBudget — Cloudflare Worker API
// Serves /api/* from here; everything else comes from ./public (static assets).
// No npm dependencies: deploys as-is with `wrangler deploy`.

import { bankRoute, syncAll, BankError } from './bank.js';

const SESSION_DAYS = 60;
const PBKDF2_ITER = 100000;
const RECEIPT_MODEL_DEFAULT = '@cf/meta/llama-3.2-11b-vision-instruct';
const MAX_IMAGE_CHARS = 1_400_000; // ~1 MB of JPEG once base64-encoded

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
    }
    try {
      return await route(request, env, url);
    } catch (err) {
      if (err instanceof HttpError || err instanceof BankError) return json({ error: err.message }, err.status);
      console.error(err);
      return json({ error: 'Something went wrong on the server.' }, 500);
    }
  },

  // Daily bank sync (cron in wrangler.jsonc)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(syncAll(env).then((r) => console.log('bank sync', JSON.stringify(r))).catch((e) => console.error('bank sync failed', e)));
  },
};

// ---------- helpers ----------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg) => { throw new HttpError(400, msg); };

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

async function body(request) {
  try { return await request.json(); } catch { bad('Request body must be JSON.'); }
}

function toCents(v, field = 'amount') {
  if (v === null || v === undefined || v === '') bad(`${field} is required.`);
  const n = typeof v === 'number' ? v : Number(String(v).replace(/\s/g, '').replace(',', '.'));
  if (!Number.isFinite(n) || n < 0) bad(`${field} must be a positive number.`);
  return Math.round(n * 100);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;
function checkDate(d, field = 'date') {
  if (!DATE_RE.test(d || '') || isNaN(Date.parse(d + 'T00:00:00Z'))) bad(`${field} must be YYYY-MM-DD.`);
  return d;
}
function todayISO() { return new Date().toISOString().slice(0, 10); }
function thisMonth() { return todayISO().slice(0, 7); }
function monthRange(month) {
  const [y, m] = month.split('-').map(Number);
  const start = `${month}-01`;
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
  return [start, next];
}
function shiftMonth(month, delta) {
  let [y, m] = month.split('-').map(Number);
  m += delta;
  while (m < 1) { m += 12; y--; }
  while (m > 12) { m -= 12; y++; }
  return `${y}-${String(m).padStart(2, '0')}`;
}
function addInterval(dateStr, freq) {
  const d = new Date(dateStr + 'T00:00:00Z');
  const day = d.getUTCDate();
  if (freq === 'weekly') { d.setUTCDate(day + 7); return d.toISOString().slice(0, 10); }
  const months = { monthly: 1, quarterly: 3, yearly: 12 }[freq];
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + months;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); // keep the 31st as month-end
  return new Date(Date.UTC(y, m, Math.min(day, last))).toISOString().slice(0, 10);
}

function b64(bytes) { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); }
function randomToken(n = 32) { return b64(crypto.getRandomValues(new Uint8Array(n))).replace(/[+/=]/g, (c) => ({ '+': '-', '/': '_', '=': '' })[c]); }

async function hashPassword(password, saltB64) {
  const salt = saltB64 ? Uint8Array.from(atob(saltB64), (c) => c.charCodeAt(0)) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITER }, key, 256);
  return { hash: b64(new Uint8Array(bits)), salt: b64(salt) };
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function getCookie(request, name) {
  const c = request.headers.get('cookie') || '';
  const m = c.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : null;
}
function sessionCookie(token, maxAge) {
  return `shb_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

async function currentUser(request, env) {
  const token = getCookie(request, 'shb_session');
  if (!token) return null;
  return env.DB.prepare(
    `SELECT u.id, u.username, u.display_name FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token = ? AND s.expires_at > datetime('now')`
  ).bind(token).first();
}

function csvEscape(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function parseCSV(text) {
  const rows = []; let row = [], field = '', q = false;
  const delim = (text.split('\n')[0].match(/;/g) || []).length > (text.split('\n')[0].match(/,/g) || []).length ? ';' : ',';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') q = false;
      else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

// ---------- router ----------
async function route(request, env, url) {
  const method = request.method;
  const parts = url.pathname.replace(/^\/api\//, '').split('/').filter(Boolean);
  const [res, id, action] = parts;
  const DB = env.DB;

  // --- public endpoints ---
  if (res === 'setup' && method === 'GET') {
    const n = await DB.prepare('SELECT count(*) AS n FROM users').first('n');
    return json({ needsSetup: n === 0, setupCodeConfigured: !!env.SETUP_CODE });
  }
  if (res === 'setup' && method === 'POST') return setup(request, env);
  if (res === 'login' && method === 'POST') return login(request, env);
  if (res === 'reset' && method === 'POST') return resetPassword(request, env);
  if (res === 'logout' && method === 'POST') {
    const token = getCookie(request, 'shb_session');
    if (token) await DB.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie('', 0) });
  }

  // --- everything below needs a signed-in user ---
  const user = await currentUser(request, env);
  if (!user && res === 'bank' && id === 'callback') return Response.redirect(url.origin + '/#/login', 302);
  if (!user) throw new HttpError(401, 'Please sign in.');

  // Simple CSRF guard: state-changing calls must come from our own page.
  if (method !== 'GET') {
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) throw new HttpError(403, 'Cross-site request blocked.');
  }

  switch (res) {
    case 'me': return json({ user });
    case 'password': return changePassword(request, env, user);
    case 'users': return json({ users: (await DB.prepare('SELECT id, username, display_name FROM users ORDER BY id').all()).results });
    case 'categories': return categories(request, env, method, id);
    case 'transactions': return transactions(request, env, url, method, id, user);
    case 'budgets': return budgets(request, env, method);
    case 'bills': return bills(request, env, method, id, action, user);
    case 'summary': return summary(env, url);
    case 'reports': return reports(env, url);
    case 'export.csv': return exportCSV(env, url);
    case 'import': return importCSV(request, env, user);
    case 'receipts': return receipts(request, env, method, id, action, user);
    case 'bank': return bankRoute(request, env, url, user, parts);
  }
  throw new HttpError(404, 'Unknown API route.');
}

// ---------- auth ----------
async function setup(request, env) {
  const DB = env.DB;
  const n = await DB.prepare('SELECT count(*) AS n FROM users').first('n');
  if (n > 0) throw new HttpError(403, 'Accounts already exist. Sign in instead.');
  if (!env.SETUP_CODE) throw new HttpError(403, 'Add a SETUP_CODE secret in Cloudflare first (see README).');
  const b = await body(request);
  if (!b.code || !safeEqual(String(b.code), String(env.SETUP_CODE))) throw new HttpError(403, 'Setup code is wrong.');
  const users = Array.isArray(b.users) ? b.users.filter((u) => u && u.username) : [];
  if (!users.length) bad('Add at least one account.');
  const stmts = [];
  for (const u of users) {
    if (!/^[a-z0-9._-]{2,32}$/i.test(u.username)) bad(`Username "${u.username}" can only use letters, numbers, dots and dashes.`);
    if (!u.password || u.password.length < 8) bad(`Password for ${u.username} must be at least 8 characters.`);
    const { hash, salt } = await hashPassword(u.password);
    stmts.push(DB.prepare('INSERT INTO users (username, display_name, pw_hash, pw_salt) VALUES (?,?,?,?)')
      .bind(u.username.trim(), (u.display_name || u.username).trim(), hash, salt));
  }
  await DB.batch(stmts);
  return json({ ok: true, created: users.length });
}

async function login(request, env) {
  const b = await body(request);
  const u = await env.DB.prepare('SELECT * FROM users WHERE username = ?').bind(String(b.username || '').trim()).first();
  // Hash even when the user is missing so timing doesn't reveal usernames.
  const { hash } = await hashPassword(String(b.password || ''), u ? u.pw_salt : undefined);
  if (!u || !safeEqual(hash, u.pw_hash)) throw new HttpError(401, 'Wrong username or password.');
  const token = randomToken();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < datetime('now')"),
    env.DB.prepare(`INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now', '+${SESSION_DAYS} days'))`).bind(token, u.id),
  ]);
  return json({ user: { id: u.id, username: u.username, display_name: u.display_name } }, 200,
    { 'set-cookie': sessionCookie(token, SESSION_DAYS * 86400) });
}

// Forgotten password: anyone holding the SETUP_CODE secret can set a new password.
async function resetPassword(request, env) {
  if (!env.SETUP_CODE) throw new HttpError(403, 'No SETUP_CODE secret is configured in Cloudflare.');
  const b = await body(request);
  if (!b.code || !safeEqual(String(b.code), String(env.SETUP_CODE))) throw new HttpError(403, 'Setup code is wrong.');
  if (!b.password || b.password.length < 8) bad('New password must be at least 8 characters.');
  const u = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(String(b.username || '').trim()).first();
  if (!u) throw new HttpError(404, 'No account with that username.');
  const n = await hashPassword(b.password);
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET pw_hash = ?, pw_salt = ? WHERE id = ?').bind(n.hash, n.salt, u.id),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(u.id),
  ]);
  return json({ ok: true });
}

async function changePassword(request, env, user) {
  if (request.method !== 'POST') throw new HttpError(405, 'Use POST.');
  const b = await body(request);
  const u = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
  const { hash } = await hashPassword(String(b.current || ''), u.pw_salt);
  if (!safeEqual(hash, u.pw_hash)) throw new HttpError(403, 'Current password is wrong.');
  if (!b.next || b.next.length < 8) bad('New password must be at least 8 characters.');
  const n = await hashPassword(b.next);
  await env.DB.prepare('UPDATE users SET pw_hash = ?, pw_salt = ? WHERE id = ?').bind(n.hash, n.salt, user.id).run();
  return json({ ok: true });
}

// ---------- categories ----------
async function categories(request, env, method, id) {
  const DB = env.DB;
  if (method === 'GET') {
    const r = await DB.prepare(
      `SELECT c.*, b.limit_cents FROM categories c LEFT JOIN budgets b ON b.category_id = c.id
       WHERE c.archived = 0 ORDER BY c.kind, c.sort, c.name`).all();
    return json({ categories: r.results });
  }
  if (method === 'POST') {
    const b = await body(request);
    if (!b.name) bad('Name is required.');
    if (!['expense', 'income'].includes(b.kind)) bad('Kind must be expense or income.');
    const r = await DB.prepare('INSERT INTO categories (name, kind, icon, color, sort) VALUES (?,?,?,?,?) RETURNING *')
      .bind(b.name.trim(), b.kind, b.icon || '•', b.color || '#64748b', Number(b.sort) || 50).first();
    return json({ category: r }, 201);
  }
  if (method === 'PUT' && id) {
    const b = await body(request);
    const r = await DB.prepare('UPDATE categories SET name = coalesce(?, name), icon = coalesce(?, icon), color = coalesce(?, color) WHERE id = ? RETURNING *')
      .bind(b.name ?? null, b.icon ?? null, b.color ?? null, id).first();
    if (!r) throw new HttpError(404, 'Category not found.');
    return json({ category: r });
  }
  if (method === 'DELETE' && id) {
    // Archive rather than delete so old entries keep their category.
    await DB.batch([
      DB.prepare('UPDATE categories SET archived = 1 WHERE id = ?').bind(id),
      DB.prepare('DELETE FROM budgets WHERE category_id = ?').bind(id),
    ]);
    return json({ ok: true });
  }
  throw new HttpError(405, 'Method not allowed.');
}

// ---------- transactions ----------
const TX_SELECT = `SELECT t.*, c.name AS category_name, c.icon AS category_icon, c.color AS category_color,
  u.display_name AS user_name FROM transactions t
  LEFT JOIN categories c ON c.id = t.category_id LEFT JOIN users u ON u.id = t.user_id`;

function txFields(b) {
  const kind = b.kind || 'expense';
  if (!['expense', 'income'].includes(kind)) bad('Type must be expense or income.');
  return {
    kind,
    amount_cents: toCents(b.amount),
    category_id: b.category_id ? Number(b.category_id) : null,
    date: checkDate(b.date || todayISO()),
    payee: (b.payee || '').trim() || null,
    note: (b.note || '').trim() || null,
    receipt_id: b.receipt_id ? Number(b.receipt_id) : null,
  };
}

async function transactions(request, env, url, method, id, user) {
  const DB = env.DB;
  if (method === 'GET' && id) {
    const t = await DB.prepare(TX_SELECT + ' WHERE t.id = ?').bind(id).first();
    if (!t) throw new HttpError(404, 'Entry not found.');
    return json({ transaction: t });
  }
  if (method === 'GET') {
    const where = [], args = [];
    const month = url.searchParams.get('month');
    if (month) {
      if (!MONTH_RE.test(month)) bad('month must be YYYY-MM.');
      const [s, e] = monthRange(month); where.push('t.date >= ? AND t.date < ?'); args.push(s, e);
    }
    const cat = url.searchParams.get('category');
    if (cat) { where.push('t.category_id = ?'); args.push(Number(cat)); }
    const kind = url.searchParams.get('kind');
    if (kind) { where.push('t.kind = ?'); args.push(kind); }
    if (url.searchParams.get('review') === '1') where.push('t.needs_review = 1');
    const q = url.searchParams.get('q');
    if (q) { where.push('(t.payee LIKE ? OR t.note LIKE ?)'); args.push(`%${q}%`, `%${q}%`); }
    const limit = Math.min(Number(url.searchParams.get('limit')) || 500, 2000);
    const sql = TX_SELECT + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ` ORDER BY t.date DESC, t.id DESC LIMIT ${limit}`;
    const r = await DB.prepare(sql).bind(...args).all();
    return json({ transactions: r.results });
  }
  if (method === 'POST') {
    const f = txFields(await body(request));
    const r = await DB.prepare(
      'INSERT INTO transactions (kind, amount_cents, category_id, date, payee, note, user_id, receipt_id) VALUES (?,?,?,?,?,?,?,?) RETURNING id')
      .bind(f.kind, f.amount_cents, f.category_id, f.date, f.payee, f.note, user.id, f.receipt_id).first();
    return json({ transaction: await DB.prepare(TX_SELECT + ' WHERE t.id = ?').bind(r.id).first() }, 201);
  }
  if (method === 'PUT' && id) {
    const f = txFields(await body(request));
    const r = await DB.prepare(
      'UPDATE transactions SET kind=?, amount_cents=?, category_id=?, date=?, payee=?, note=?, receipt_id=coalesce(?, receipt_id), needs_review=0 WHERE id=? RETURNING id')
      .bind(f.kind, f.amount_cents, f.category_id, f.date, f.payee, f.note, f.receipt_id, id).first();
    if (!r) throw new HttpError(404, 'Entry not found.');
    return json({ transaction: await DB.prepare(TX_SELECT + ' WHERE t.id = ?').bind(id).first() });
  }
  if (method === 'DELETE' && id) {
    await DB.prepare('DELETE FROM transactions WHERE id = ?').bind(id).run();
    return json({ ok: true });
  }
  throw new HttpError(405, 'Method not allowed.');
}

// ---------- budgets ----------
async function budgets(request, env, method) {
  const DB = env.DB;
  if (method === 'GET') {
    return json({ budgets: (await DB.prepare('SELECT * FROM budgets').all()).results });
  }
  if (method === 'PUT') {
    const b = await body(request);
    const list = Array.isArray(b.budgets) ? b.budgets : [b];
    const stmts = list.map((x) => {
      const cents = x.limit === '' || x.limit === null || x.limit === undefined ? 0 : toCents(x.limit, 'limit');
      return cents > 0
        ? DB.prepare('INSERT INTO budgets (category_id, limit_cents) VALUES (?,?) ON CONFLICT(category_id) DO UPDATE SET limit_cents = excluded.limit_cents').bind(Number(x.category_id), cents)
        : DB.prepare('DELETE FROM budgets WHERE category_id = ?').bind(Number(x.category_id));
    });
    if (stmts.length) await DB.batch(stmts);
    return json({ ok: true });
  }
  throw new HttpError(405, 'Method not allowed.');
}

// ---------- bills ----------
const FREQS = ['weekly', 'monthly', 'quarterly', 'yearly'];
function billFields(b) {
  if (!b.name) bad('Name is required.');
  if (!FREQS.includes(b.frequency)) bad('Frequency must be weekly, monthly, quarterly or yearly.');
  return {
    name: b.name.trim(), amount_cents: toCents(b.amount), category_id: b.category_id ? Number(b.category_id) : null,
    frequency: b.frequency, next_due: checkDate(b.next_due, 'next due date'), notes: (b.notes || '').trim() || null,
  };
}

async function bills(request, env, method, id, action, user) {
  const DB = env.DB;
  const SEL = `SELECT b.*, c.name AS category_name, c.icon AS category_icon FROM bills b LEFT JOIN categories c ON c.id = b.category_id`;
  if (method === 'GET') {
    const r = await DB.prepare(SEL + ' WHERE b.active = 1 ORDER BY b.next_due, b.name').all();
    return json({ bills: r.results });
  }
  if (method === 'POST' && id && action === 'pay') {
    const bill = await DB.prepare('SELECT * FROM bills WHERE id = ? AND active = 1').bind(id).first();
    if (!bill) throw new HttpError(404, 'Bill not found.');
    const b = await body(request).catch(() => ({}));
    const date = b.date ? checkDate(b.date) : todayISO();
    const cents = b.amount !== undefined && b.amount !== '' ? toCents(b.amount) : bill.amount_cents;
    const next = addInterval(bill.next_due, bill.frequency);
    await DB.batch([
      DB.prepare('INSERT INTO transactions (kind, amount_cents, category_id, date, payee, note, user_id, bill_id) VALUES (?,?,?,?,?,?,?,?)')
        .bind('expense', cents, bill.category_id, date, bill.name, `Bill due ${bill.next_due}`, user.id, bill.id),
      DB.prepare('UPDATE bills SET next_due = ? WHERE id = ?').bind(next, bill.id),
    ]);
    return json({ ok: true, next_due: next });
  }
  if (method === 'POST' && id && action === 'skip') {
    const bill = await DB.prepare('SELECT * FROM bills WHERE id = ?').bind(id).first();
    if (!bill) throw new HttpError(404, 'Bill not found.');
    const next = addInterval(bill.next_due, bill.frequency);
    await DB.prepare('UPDATE bills SET next_due = ? WHERE id = ?').bind(next, id).run();
    return json({ ok: true, next_due: next });
  }
  if (method === 'POST') {
    const f = billFields(await body(request));
    const r = await DB.prepare('INSERT INTO bills (name, amount_cents, category_id, frequency, next_due, notes) VALUES (?,?,?,?,?,?) RETURNING id')
      .bind(f.name, f.amount_cents, f.category_id, f.frequency, f.next_due, f.notes).first();
    return json({ bill: await DB.prepare(SEL + ' WHERE b.id = ?').bind(r.id).first() }, 201);
  }
  if (method === 'PUT' && id) {
    const f = billFields(await body(request));
    const r = await DB.prepare('UPDATE bills SET name=?, amount_cents=?, category_id=?, frequency=?, next_due=?, notes=? WHERE id=? RETURNING id')
      .bind(f.name, f.amount_cents, f.category_id, f.frequency, f.next_due, f.notes, id).first();
    if (!r) throw new HttpError(404, 'Bill not found.');
    return json({ bill: await DB.prepare(SEL + ' WHERE b.id = ?').bind(id).first() });
  }
  if (method === 'DELETE' && id) {
    await DB.prepare('UPDATE bills SET active = 0 WHERE id = ?').bind(id).run();
    return json({ ok: true });
  }
  throw new HttpError(405, 'Method not allowed.');
}

// ---------- dashboard summary ----------
async function summary(env, url) {
  const DB = env.DB;
  const month = url.searchParams.get('month') || thisMonth();
  if (!MONTH_RE.test(month)) bad('month must be YYYY-MM.');
  const [s, e] = monthRange(month);
  const trendStart = monthRange(shiftMonth(month, -5))[0];
  const soon = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);

  const [totals, byCat, trend, upcoming, recent, review] = await DB.batch([
    DB.prepare(`SELECT kind, sum(amount_cents) AS cents FROM transactions WHERE date >= ? AND date < ? GROUP BY kind`).bind(s, e),
    DB.prepare(`SELECT c.id, c.name, c.icon, c.color, b.limit_cents, coalesce(sum(t.amount_cents),0) AS spent_cents
      FROM categories c LEFT JOIN budgets b ON b.category_id = c.id
      LEFT JOIN transactions t ON t.category_id = c.id AND t.kind = 'expense' AND t.date >= ? AND t.date < ?
      WHERE c.kind = 'expense' AND (c.archived = 0 OR t.id IS NOT NULL)
      GROUP BY c.id HAVING spent_cents > 0 OR b.limit_cents IS NOT NULL ORDER BY spent_cents DESC`).bind(s, e),
    DB.prepare(`SELECT substr(date,1,7) AS month, kind, sum(amount_cents) AS cents FROM transactions
      WHERE date >= ? AND date < ? GROUP BY month, kind ORDER BY month`).bind(trendStart, e),
    DB.prepare(`SELECT b.*, c.icon AS category_icon FROM bills b LEFT JOIN categories c ON c.id = b.category_id
      WHERE b.active = 1 AND b.next_due <= ? ORDER BY b.next_due`).bind(soon),
    DB.prepare(TX_SELECT + ' ORDER BY t.date DESC, t.id DESC LIMIT 8'),
    DB.prepare('SELECT count(*) AS n FROM transactions WHERE needs_review = 1'),
  ]);
  const t = Object.fromEntries(totals.results.map((r) => [r.kind, r.cents]));
  const months = Array.from({ length: 6 }, (_, i) => shiftMonth(month, i - 5));
  const trendMap = Object.fromEntries(months.map((m) => [m, { month: m, income: 0, expense: 0 }]));
  for (const r of trend.results) if (trendMap[r.month]) trendMap[r.month][r.kind] = r.cents;
  const budgetTotal = byCat.results.reduce((a, r) => a + (r.limit_cents || 0), 0);
  return json({
    month,
    income_cents: t.income || 0,
    expense_cents: t.expense || 0,
    budget_total_cents: budgetTotal,
    categories: byCat.results,
    trend: months.map((m) => trendMap[m]),
    upcoming_bills: upcoming.results,
    recent: recent.results,
    to_review: review.results[0]?.n || 0,
    today: todayISO(),
  });
}

// ---------- reports ----------
async function reports(env, url) {
  const to = url.searchParams.get('to') || thisMonth();
  const from = url.searchParams.get('from') || shiftMonth(to, -11);
  if (!MONTH_RE.test(from) || !MONTH_RE.test(to)) bad('from and to must be YYYY-MM.');
  const s = monthRange(from)[0], e = monthRange(to)[1];
  const r = await env.DB.prepare(`SELECT substr(t.date,1,7) AS month, t.kind, t.category_id, c.name, c.icon, c.color,
      sum(t.amount_cents) AS cents, count(*) AS n
    FROM transactions t LEFT JOIN categories c ON c.id = t.category_id
    WHERE t.date >= ? AND t.date < ? GROUP BY month, t.kind, t.category_id ORDER BY month`).bind(s, e).all();
  return json({ from, to, rows: r.results });
}

async function exportCSV(env, url) {
  const where = [], args = [];
  const from = url.searchParams.get('from'), to = url.searchParams.get('to');
  if (from) { where.push('t.date >= ?'); args.push(checkDate(from, 'from')); }
  if (to) { where.push('t.date <= ?'); args.push(checkDate(to, 'to')); }
  const r = await env.DB.prepare(TX_SELECT + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY t.date, t.id').bind(...args).all();
  const lines = [['date', 'type', 'amount', 'category', 'payee', 'note', 'added_by'].join(',')];
  for (const t of r.results) {
    lines.push([t.date, t.kind, (t.amount_cents / 100).toFixed(2), t.category_name, t.payee, t.note, t.user_name].map(csvEscape).join(','));
  }
  return new Response('﻿' + lines.join('\n'), {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="samhoffbudget-${todayISO()}.csv"` },
  });
}

// Accepts our own export, or a HomeBudget-style CSV with date/amount/category/payee/notes columns.
async function importCSV(request, env, user) {
  const DB = env.DB;
  const b = await body(request);
  const rows = parseCSV(String(b.csv || ''));
  if (rows.length < 2) bad('The CSV file looks empty.');
  const head = rows[0].map((h) => h.trim().toLowerCase().replace(/^﻿/, ''));
  const col = (...names) => head.findIndex((h) => names.some((n) => h === n || h.includes(n)));
  const ci = { date: col('date', 'dátum'), amount: col('amount', 'suma'), category: col('category', 'kategória'),
    type: col('type', 'kind'), payee: col('payee', 'merchant', 'description'), note: col('note', 'memo') };
  if (ci.date < 0 || ci.amount < 0) bad('The CSV needs at least "date" and "amount" columns.');
  const cats = (await DB.prepare('SELECT id, name, kind FROM categories').all()).results;
  const findCat = (name, kind) => cats.find((c) => c.name.toLowerCase() === String(name || '').trim().toLowerCase() && c.kind === kind);
  const stmts = [], newCats = new Map(), errors = [];
  const parseDate = (d) => {
    d = d.trim();
    if (DATE_RE.test(d)) return d;
    const m = d.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/); // 31.12.2026 (Slovak style)
    return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null;
  };
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const date = parseDate(r[ci.date] || '');
    let raw = Number(String(r[ci.amount] || '').replace(/[^\d,.-]/g, '').replace(',', '.'));
    if (!date || !Number.isFinite(raw)) { errors.push(i + 1); continue; }
    const catName = ci.category >= 0 ? (r[ci.category] || '').trim() : '';
    let kind = 'expense';
    if (ci.type >= 0) kind = /^(inc|príj|prij)/i.test(String(r[ci.type]).trim()) ? 'income' : 'expense';
    else if (raw > 0 && cats.some((c) => c.kind === 'income' && c.name.toLowerCase() === catName.toLowerCase())) kind = 'income';
    let catId = null;
    if (catName) {
      const c = findCat(catName, kind);
      if (c) catId = c.id;
      else {
        const key = kind + '|' + catName.toLowerCase();
        if (!newCats.has(key)) {
          const nc = await DB.prepare('INSERT INTO categories (name, kind, sort) VALUES (?,?,60) RETURNING id').bind(catName, kind).first();
          newCats.set(key, nc.id); cats.push({ id: nc.id, name: catName, kind });
        }
        catId = newCats.get(key);
      }
    }
    stmts.push(DB.prepare('INSERT INTO transactions (kind, amount_cents, category_id, date, payee, note, user_id) VALUES (?,?,?,?,?,?,?)')
      .bind(kind, Math.round(Math.abs(raw) * 100), catId, date,
        ci.payee >= 0 ? (r[ci.payee] || '').trim() || null : null, ci.note >= 0 ? (r[ci.note] || '').trim() || null : null, user.id));
  }
  for (let i = 0; i < stmts.length; i += 50) await DB.batch(stmts.slice(i, i + 50));
  return json({ imported: stmts.length, skipped_rows: errors, new_categories: newCats.size });
}

// ---------- receipts: photo -> AI read + English translation ----------
async function receipts(request, env, method, id, action, user) {
  const DB = env.DB;
  if (method === 'GET' && id && action === 'image') {
    const r = await DB.prepare('SELECT image FROM receipts WHERE id = ?').bind(id).first();
    if (!r) throw new HttpError(404, 'Receipt not found.');
    const m = r.image.match(/^data:(image\/[a-z+]+);base64,(.*)$/);
    if (!m) throw new HttpError(500, 'Stored image is damaged.');
    const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
    return new Response(bytes, { headers: { 'content-type': m[1], 'cache-control': 'private, max-age=86400' } });
  }
  if (method === 'GET' && id) {
    const r = await DB.prepare('SELECT id, merchant, receipt_date, total_cents, items_json, summary_en, created_at FROM receipts WHERE id = ?').bind(id).first();
    if (!r) throw new HttpError(404, 'Receipt not found.');
    return json({ receipt: { ...r, items: JSON.parse(r.items_json || '[]') } });
  }
  if (method === 'POST' && !id) {
    const b = await body(request);
    const image = String(b.image || '');
    if (!/^data:image\/(jpeg|png|webp);base64,/.test(image)) bad('Send the photo as a JPEG, PNG or WebP image.');
    if (image.length > MAX_IMAGE_CHARS) bad('Photo is too large. Try again — the app shrinks photos before sending.');
    const cats = (await DB.prepare("SELECT id, name FROM categories WHERE kind = 'expense' AND archived = 0").all()).results;

    let parsed = null, raw = '', aiError = null;
    try {
      raw = await readReceipt(env, image, cats.map((c) => c.name));
      parsed = extractJSON(raw);
    } catch (err) {
      aiError = err.message || String(err);
      console.error('receipt AI failed', err);
    }
    const items = Array.isArray(parsed?.items) ? parsed.items.slice(0, 60).map((it) => ({
      sk: String(it.sk ?? it.original ?? it.name ?? '').slice(0, 120),
      en: String(it.en ?? it.english ?? it.translation ?? '').slice(0, 120),
      amount: Number.isFinite(Number(it.amount)) ? Number(it.amount) : null,
    })) : [];
    const total = parsed && Number.isFinite(Number(String(parsed.total).replace(',', '.'))) ? Math.round(Number(String(parsed.total).replace(',', '.')) * 100) : null;
    const date = parsed && DATE_RE.test(parsed.date || '') ? parsed.date : null;
    const merchant = parsed?.merchant ? String(parsed.merchant).slice(0, 120) : null;
    const summaryEn = parsed?.summary_en ? String(parsed.summary_en).slice(0, 500) : null;
    const guess = parsed?.category ? cats.find((c) => c.name.toLowerCase() === String(parsed.category).toLowerCase()) : null;

    const row = await DB.prepare(
      'INSERT INTO receipts (image, merchant, receipt_date, total_cents, items_json, summary_en, raw_ai, user_id) VALUES (?,?,?,?,?,?,?,?) RETURNING id')
      .bind(image, merchant, date, total, JSON.stringify(items), summaryEn, raw.slice(0, 8000), user.id).first();
    return json({
      receipt: { id: row.id, merchant, date, total_cents: total, items, summary_en: summaryEn, category_id: guess ? guess.id : null },
      ai_ok: !!parsed,
      ai_error: aiError,
    }, 201);
  }
  if (method === 'DELETE' && id) {
    await DB.prepare('DELETE FROM receipts WHERE id = ?').bind(id).run();
    return json({ ok: true });
  }
  throw new HttpError(405, 'Method not allowed.');
}

async function readReceipt(env, image, categoryNames) {
  if (!env.AI) throw new Error('Workers AI is not bound (check wrangler.jsonc).');
  const model = env.RECEIPT_MODEL || RECEIPT_MODEL_DEFAULT;
  const system = 'You read shop receipts from Slovakia and the Czech Republic and answer with JSON only.';
  const prompt = `Read this receipt. Reply with ONE JSON object and nothing else, in this shape:
{"merchant": "shop name", "date": "YYYY-MM-DD", "total": 12.34, "currency": "EUR",
 "category": "one of: ${categoryNames.join(', ')}",
 "items": [{"sk": "item text exactly as printed", "en": "English translation", "amount": 1.29}],
 "summary_en": "one short English sentence describing the purchase"}
Rules: amounts are numbers with a dot for decimals. "total" is the final amount paid (look for SPOLU, CELKOM, K ÚHRADE, CELKEM, TOTAL).
Translate every item name from Slovak or Czech into plain English. Use null when something is unreadable.`;
  const run = () => env.AI.run(model, {
    messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
    image,
    max_tokens: 1500,
    temperature: 0.1,
  });
  let out;
  try {
    out = await run();
  } catch (err) {
    // First use of Llama 3.2 Vision requires accepting Meta's licence once.
    if (/agree|licen[cs]e/i.test(String(err && err.message))) {
      await env.AI.run(model, { prompt: 'agree' });
      out = await run();
    } else throw err;
  }
  return typeof out === 'string' ? out : (out.response ?? JSON.stringify(out));
}

function extractJSON(text) {
  if (!text) return null;
  if (typeof text === 'object') return text;
  const cleaned = text.replace(/```(?:json)?/g, '');
  const start = cleaned.indexOf('{'), end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(cleaned.slice(start, end + 1)); } catch {
    try { return JSON.parse(cleaned.slice(start, end + 1).replace(/,\s*([}\]])/g, '$1')); } catch { return null; }
  }
}

// exported for tests
export const _internal = { addInterval, parseCSV, extractJSON, toCents, shiftMonth, monthRange, hashPassword };
