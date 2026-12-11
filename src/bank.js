// SamHoffBudget — read-only bank sync through Enable Banking (PSD2 account information).
// Needs: EB_APP_ID (variable) and EB_PRIVATE_KEY (secret, the .pem file from Enable Banking).

const EB_API = 'https://api.enablebanking.com';
const FIRST_SYNC_DAYS = 90;      // how far back the first import goes
const OVERLAP_DAYS = 5;          // re-read a few days each sync to catch late bookings
const MATCH_WINDOW_DAYS = 4;     // bank date vs. manual/receipt entry date
const CONSENT_DAYS = 180;        // asked for; the bank may give less

export class BankError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ---------- signing (RS256 JWT, as Enable Banking requires) ----------
const keyCache = new Map();

function pemToDer(pem) {
  const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}
// Wrap an old-style "BEGIN RSA PRIVATE KEY" (PKCS#1) key into PKCS#8, which WebCrypto needs.
function pkcs1ToPkcs8(pkcs1) {
  const len = (n) => n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : n < 0x10000 ? [0x82, n >> 8, n & 255] : [0x83, n >> 16, (n >> 8) & 255, n & 255];
  const algId = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octet = [0x04, ...len(pkcs1.length)];
  const inner = [0x02, 0x01, 0x00, ...algId, ...octet];
  const total = inner.length + pkcs1.length;
  const out = new Uint8Array([0x30, ...len(total), ...inner, ...pkcs1]);
  return out;
}
async function signingKey(env) {
  const pem = env.EB_PRIVATE_KEY;
  if (keyCache.has(pem)) return keyCache.get(pem);
  let der = pemToDer(pem);
  if (/BEGIN RSA PRIVATE KEY/.test(pem)) der = pkcs1ToPkcs8(der);
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  keyCache.set(pem, key);
  return key;
}
const b64url = (bytes) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const b64urlJSON = (o) => b64url(new TextEncoder().encode(JSON.stringify(o)));

async function jwt(env) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64urlJSON({ typ: 'JWT', alg: 'RS256', kid: env.EB_APP_ID });
  const body = b64urlJSON({ iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat: now, exp: now + 3600 });
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', await signingKey(env), new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(new Uint8Array(sig))}`;
}

export function bankConfigured(env) { return !!(env.EB_APP_ID && env.EB_PRIVATE_KEY); }

async function eb(env, method, path, body) {
  if (!bankConfigured(env)) throw new BankError(400, 'Bank sync is not set up yet: add EB_APP_ID and EB_PRIVATE_KEY in Cloudflare (see README).');
  const res = await fetch(EB_API + path, {
    method,
    headers: { authorization: 'Bearer ' + await jwt(env), 'content-type': 'application/json', accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { message: text }; }
  if (!res.ok) {
    const msg = data.message || data.detail || data.error || `HTTP ${res.status}`;
    const err = new BankError(res.status >= 500 ? 502 : 400, `Enable Banking: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
    err.ebStatus = res.status; err.ebCode = data.code || data.error;
    throw err;
  }
  return data;
}

// ---------- helpers ----------
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (dateStr, n) => { const d = new Date(dateStr + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const firstText = (...xs) => xs.find((x) => typeof x === 'string' && x.trim())?.trim() || null;

async function sha(text) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(h)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Turn one Enable Banking transaction into our fields.
export async function normalise(t, iban) {
  const amount = Math.abs(Number(String(t.transaction_amount?.amount ?? '').replace(',', '.')));
  const kind = t.credit_debit_indicator === 'CRDT' ? 'income' : 'expense';
  const date = t.booking_date || t.value_date || t.transaction_date;
  const remit = Array.isArray(t.remittance_information) ? t.remittance_information.filter(Boolean).join(' · ') : (t.remittance_information || '');
  const counterparty = kind === 'expense' ? firstText(t.creditor?.name, t.debtor?.name) : firstText(t.debtor?.name, t.creditor?.name);
  const payee = (counterparty || firstText(remit.split(' · ')[0], t.note) || 'Bank payment').slice(0, 120);
  const ref = firstText(t.entry_reference, t.transaction_id)
    || 'h:' + await sha([iban, date, kind, t.transaction_amount?.amount, remit, counterparty].join('|'));
  return {
    bank_ref: `${iban || 'acct'}:${ref}`,
    kind, amount_cents: Math.round(amount * 100), date, payee,
    note: [remit && remit !== payee ? remit : null, t.transaction_amount?.currency && t.transaction_amount.currency !== 'EUR' ? `in ${t.transaction_amount.currency}` : null]
      .filter(Boolean).join(' · ').slice(0, 300) || null,
    booked: !t.status || t.status === 'BOOK',
    valid: Number.isFinite(amount) && amount > 0 && /^\d{4}-\d{2}-\d{2}$/.test(date || ''),
  };
}

// ---------- API handlers ----------
export async function bankRoute(request, env, url, user, parts) {
  const DB = env.DB;
  const [, sub, id] = parts; // ['bank', sub, id]
  const method = request.method;

  if (sub === 'status' && method === 'GET') {
    const conns = (await DB.prepare(`SELECT c.*, u.display_name AS user_name FROM bank_connections c LEFT JOIN users u ON u.id = c.user_id
      WHERE c.status != 'removed' ORDER BY c.id`).all()).results;
    const accts = (await DB.prepare('SELECT * FROM bank_accounts').all()).results;
    const review = await DB.prepare('SELECT count(*) AS n FROM transactions WHERE needs_review = 1').first('n');
    const today = iso(new Date());
    return json({
      configured: bankConfigured(env),
      callback_url: url.origin + '/api/bank/callback',
      to_review: review,
      connections: conns.map((c) => ({
        ...c,
        expired: c.valid_until ? c.valid_until.slice(0, 10) < today : false,
        accounts: accts.filter((a) => a.connection_id === c.id),
      })),
    });
  }

  if (sub === 'banks' && method === 'GET') {
    const country = (url.searchParams.get('country') || 'SK').toUpperCase();
    const r = await eb(env, 'GET', `/aspsps?country=${encodeURIComponent(country)}&psu_type=personal&service=AIS`);
    return json({ banks: (r.aspsps || []).map((a) => ({ name: a.name, country: a.country, logo: a.logo, max_days: a.maximum_consent_validity ? Math.floor(a.maximum_consent_validity / 86400) : null })) });
  }

  if (sub === 'connect' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    const name = String(b.bank || '').trim(), country = String(b.country || 'SK').toUpperCase();
    if (!name) throw new BankError(400, 'Choose a bank.');
    const state = crypto.randomUUID();
    // Ask for the bank's own maximum, capped at CONSENT_DAYS.
    let days = CONSENT_DAYS;
    try {
      const list = await eb(env, 'GET', `/aspsps?country=${country}&psu_type=personal&service=AIS`);
      const a = (list.aspsps || []).find((x) => x.name === name);
      if (a?.maximum_consent_validity) days = Math.min(days, Math.floor(a.maximum_consent_validity / 86400));
    } catch { /* fall back to default */ }
    const validUntil = new Date(Date.now() + (days - 1) * 86400000).toISOString();
    const r = await eb(env, 'POST', '/auth', {
      access: { valid_until: validUntil },
      aspsp: { name, country },
      state,
      redirect_url: url.origin + '/api/bank/callback',
      psu_type: 'personal',
      language: 'en',
    });
    await DB.batch([
      DB.prepare("DELETE FROM bank_pending WHERE created_at < datetime('now','-1 hour')"),
      DB.prepare('INSERT INTO bank_pending (state, user_id, aspsp_name, aspsp_country) VALUES (?,?,?,?)').bind(state, user.id, name, country),
    ]);
    return json({ url: r.url });
  }

  if (sub === 'callback' && method === 'GET') {
    const back = (q) => Response.redirect(url.origin + '/#/bank?' + q, 302);
    const state = url.searchParams.get('state'), code = url.searchParams.get('code');
    const err = url.searchParams.get('error');
    const pending = state ? await DB.prepare("SELECT * FROM bank_pending WHERE state = ? AND created_at > datetime('now','-1 hour')").bind(state).first() : null;
    if (state) await DB.prepare('DELETE FROM bank_pending WHERE state = ?').bind(state).run();
    if (err) return back('error=' + encodeURIComponent(url.searchParams.get('error_description') || err));
    if (!pending || pending.user_id !== user.id) return back('error=' + encodeURIComponent('That bank login expired or did not start here. Please try again.'));
    if (!code) return back('error=' + encodeURIComponent('The bank did not send an approval code.'));
    try {
      const s = await eb(env, 'POST', '/sessions', { code });
      const ins = await DB.prepare('INSERT INTO bank_connections (session_id, aspsp_name, aspsp_country, valid_until, user_id) VALUES (?,?,?,?,?) RETURNING id')
        .bind(s.session_id, s.aspsp?.name || pending.aspsp_name, s.aspsp?.country || pending.aspsp_country, s.access?.valid_until || null, user.id).first();
      const accounts = s.accounts || [];
      if (accounts.length) {
        await DB.batch(accounts.map((a) => DB.prepare(
          'INSERT INTO bank_accounts (uid, connection_id, iban, name, currency) VALUES (?,?,?,?,?) ON CONFLICT(uid) DO UPDATE SET connection_id = excluded.connection_id')
          .bind(a.uid, ins.id, a.account_id?.iban || a.all_account_ids?.[0]?.identification || null, a.name || a.product || null, a.currency || null)));
      }
      // Older connections to the same bank by the same person are replaced.
      await DB.prepare("UPDATE bank_connections SET status = 'replaced' WHERE id != ? AND user_id = ? AND aspsp_name = ? AND status = 'active'")
        .bind(ins.id, user.id, pending.aspsp_name).run();
      const result = await syncConnection(env, ins.id);
      return back(`connected=${accounts.length}&imported=${result.imported}&matched=${result.matched}`);
    } catch (e) {
      console.error('bank callback', e);
      return back('error=' + encodeURIComponent(e.message || 'Could not finish connecting.'));
    }
  }

  if (sub === 'sync' && method === 'POST') {
    const r = await syncAll(env);
    return json(r);
  }

  if (sub === 'connections' && id && method === 'DELETE') {
    const c = await DB.prepare('SELECT * FROM bank_connections WHERE id = ?').bind(id).first();
    if (!c) throw new BankError(404, 'Connection not found.');
    try { await eb(env, 'DELETE', `/sessions/${encodeURIComponent(c.session_id)}`); } catch (e) { console.warn('delete session', e.message); }
    await DB.batch([
      DB.prepare("UPDATE bank_connections SET status = 'removed' WHERE id = ?").bind(id),
      DB.prepare('DELETE FROM bank_accounts WHERE connection_id = ?').bind(id),
    ]);
    return json({ ok: true });
  }

  throw new BankError(404, 'Unknown bank route.');
}

// ---------- sync ----------
export async function syncAll(env) {
  const conns = (await env.DB.prepare("SELECT id FROM bank_connections WHERE status = 'active'").all()).results;
  const out = { connections: conns.length, imported: 0, matched: 0, errors: [] };
  for (const c of conns) {
    try {
      const r = await syncConnection(env, c.id);
      out.imported += r.imported; out.matched += r.matched;
    } catch (e) { out.errors.push(e.message); }
  }
  return out;
}

export async function syncConnection(env, connectionId) {
  const DB = env.DB;
  const conn = await DB.prepare('SELECT * FROM bank_connections WHERE id = ?').bind(connectionId).first();
  const accounts = (await DB.prepare('SELECT * FROM bank_accounts WHERE connection_id = ?').bind(connectionId).all()).results;
  const today = iso(new Date());
  let imported = 0, matched = 0;

  if (conn.valid_until && conn.valid_until.slice(0, 10) < today) {
    await DB.prepare("UPDATE bank_connections SET status = 'expired', last_error = ? WHERE id = ?")
      .bind('Bank approval has run out. Connect the bank again.', connectionId).run();
    return { imported, matched };
  }

  // Learn categories from earlier entries with the same payee.
  const known = (await DB.prepare(`SELECT lower(payee) AS p, kind, category_id FROM transactions
    WHERE payee IS NOT NULL AND category_id IS NOT NULL AND needs_review = 0 ORDER BY date DESC LIMIT 3000`).all()).results;
  const guess = new Map();
  for (const k of known) if (!guess.has(k.kind + '|' + k.p)) guess.set(k.kind + '|' + k.p, k.category_id);

  try {
    for (const acct of accounts) {
      const from = acct.synced_until ? addDays(acct.synced_until, -OVERLAP_DAYS) : addDays(today, -FIRST_SYNC_DAYS);
      let key = null, latest = acct.synced_until, pages = 0;
      do {
        const qs = new URLSearchParams({ date_from: from });
        if (key) qs.set('continuation_key', key);
        const r = await eb(env, 'GET', `/accounts/${encodeURIComponent(acct.uid)}/transactions?${qs}`);
        for (const raw of r.transactions || []) {
          const t = await normalise(raw, acct.iban);
          if (!t.valid || !t.booked) continue;
          if (!latest || t.date > latest) latest = t.date;
          const res = await saveBankTransaction(DB, t, acct.iban, guess, conn.user_id);
          if (res === 'imported') imported++; else if (res === 'matched') matched++;
        }
        key = r.continuation_key || null;
      } while (key && ++pages < 50);
      await DB.prepare("UPDATE bank_accounts SET last_synced = datetime('now'), synced_until = ? WHERE uid = ?").bind(latest, acct.uid).run();
    }
    await DB.prepare('UPDATE bank_connections SET last_error = NULL WHERE id = ?').bind(connectionId).run();
  } catch (e) {
    const expired = e.ebStatus === 401 || e.ebStatus === 403 || /expired|revoked|EXPIRED_SESSION|CLOSED_SESSION/i.test(String(e.ebCode || e.message));
    await DB.prepare('UPDATE bank_connections SET status = ?, last_error = ? WHERE id = ?')
      .bind(expired ? 'expired' : 'active', expired ? 'The bank no longer accepts this approval. Connect the bank again.' : e.message, connectionId).run();
    throw e;
  }
  return { imported, matched };
}

// Returns 'exists' | 'matched' | 'imported'
async function saveBankTransaction(DB, t, iban, guess, userId) {
  if (await DB.prepare('SELECT 1 AS x FROM transactions WHERE bank_ref = ?').bind(t.bank_ref).first('x')) return 'exists';

  // Same amount and direction, entered by hand or from a receipt within a few days, not yet linked to the bank.
  const match = await DB.prepare(`SELECT id FROM transactions
     WHERE bank_ref IS NULL AND kind = ? AND amount_cents = ? AND date BETWEEN ? AND ?
     ORDER BY abs(julianday(date) - julianday(?)), id LIMIT 1`)
    .bind(t.kind, t.amount_cents, addDays(t.date, -MATCH_WINDOW_DAYS), addDays(t.date, MATCH_WINDOW_DAYS), t.date).first();
  if (match) {
    await DB.prepare('UPDATE transactions SET bank_ref = ?, bank_account = ? WHERE id = ?').bind(t.bank_ref, iban, match.id).run();
    return 'matched';
  }

  const cat = guess.get(t.kind + '|' + t.payee.toLowerCase()) || null;
  await DB.prepare(`INSERT INTO transactions (kind, amount_cents, category_id, date, payee, note, user_id, bank_ref, bank_account, needs_review)
     VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .bind(t.kind, t.amount_cents, cat, t.date, t.payee, t.note, userId, t.bank_ref, iban, cat ? 0 : 1).run();
  return 'imported';
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}

export const _bankInternal = { pkcs1ToPkcs8, jwt, normalise };
