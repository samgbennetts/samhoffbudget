// SamHoffBudget — frontend (no build step, no libraries)

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const view = $('#view');

const state = { user: null, categories: [], month: new Date().toISOString().slice(0, 7) };

// ---------- utilities ----------
const fmt = new Intl.NumberFormat('sk-SK', { style: 'currency', currency: 'EUR' });
const money = (cents) => fmt.format((cents || 0) / 100);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const today = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
const monthName = (m) => new Date(m + '-15').toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
const shortMonth = (m) => new Date(m + '-15').toLocaleDateString('en-GB', { month: 'short' });
const dayLabel = (d) => new Date(d + 'T12:00').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
function shiftMonth(m, delta) { const d = new Date(m + '-15'); d.setMonth(d.getMonth() + delta); return d.toISOString().slice(0, 7); }
const centsToInput = (c) => c == null ? '' : (c / 100).toFixed(2);

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), 2600);
}

async function api(path, opts = {}) {
  const res = await fetch('/api/' + path, {
    method: opts.method || 'GET',
    headers: opts.body !== undefined ? { 'content-type': 'application/json' } : {},
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  if (res.status === 401 && !path.startsWith('login') && !path.startsWith('setup')) {
    state.user = null; location.hash = '#/login'; throw new Error('Please sign in.');
  }
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error(data?.error || `Error ${res.status}`);
  return data;
}

async function loadCategories() {
  state.categories = (await api('categories')).categories;
}
const catById = (id) => state.categories.find((c) => c.id === Number(id));

function catIcon(c) {
  const color = c?.category_color || c?.color || '#64748b';
  return `<div class="ico" style="background:${esc(color)}22">${esc(c?.category_icon || c?.icon || '•')}</div>`;
}

function txItem(t) {
  return `<li data-id="${t.id}" onclick="location.hash='#/add/${t.id}'">
    ${catIcon(t)}
    <div class="main">
      <div>${esc(t.payee || t.category_name || 'Entry')}</div>
      <div class="muted small">${esc(t.category_name || 'No category')}${t.note ? ' · ' + esc(t.note) : ''}${t.user_name ? ' · ' + esc(t.user_name) : ''}${t.receipt_id ? ' · 🧾' : ''}${t.bank_ref ? ' · 🏦' : ''}${t.needs_review ? ' · <b style="color:var(--amber)">check</b>' : ''}</div>
    </div>
    <div class="amt ${t.kind}">${t.kind === 'income' ? '+' : '−'}${money(t.amount_cents)}</div>
  </li>`;
}

function monthNav() {
  return `<div class="monthnav">
    <button data-m="-1" aria-label="Previous month">‹</button>
    <strong>${monthName(state.month)}</strong>
    <button data-m="1" aria-label="Next month">›</button></div>`;
}
function bindMonthNav(rerender) {
  $$('.monthnav button').forEach((b) => b.onclick = () => { state.month = shiftMonth(state.month, Number(b.dataset.m)); rerender(); });
}

function budgetBar(spent, limit) {
  if (!limit) return '';
  const pct = Math.min(100, Math.round((spent / limit) * 100));
  const cls = spent > limit ? 'over' : pct >= 85 ? 'warn' : '';
  return `<div class="bar ${cls}"><i style="width:${pct}%"></i></div>`;
}

// ---------- simple SVG charts ----------
function barChart(trend) {
  const W = 340, H = 150, pad = 22, n = trend.length, gw = (W - pad) / n;
  const max = Math.max(1, ...trend.flatMap((t) => [t.income, t.expense]));
  const bars = trend.map((t, i) => {
    const x = pad + i * gw + gw * 0.15, bw = gw * 0.33;
    const hi = (t.income / max) * (H - 30), he = (t.expense / max) * (H - 30);
    return `<rect x="${x}" y="${H - 18 - hi}" width="${bw}" height="${hi}" rx="3" fill="var(--green)"><title>Income ${money(t.income)}</title></rect>
      <rect x="${x + bw + 2}" y="${H - 18 - he}" width="${bw}" height="${he}" rx="3" fill="var(--red)"><title>Spent ${money(t.expense)}</title></rect>
      <text x="${x + bw}" y="${H - 4}" text-anchor="middle">${shortMonth(t.month)}</text>`;
  }).join('');
  return `<div class="chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Income and spending by month">
    <line x1="${pad}" x2="${W}" y1="${H - 18}" y2="${H - 18}" stroke="var(--line)"/>${bars}</svg>
    <div class="legend"><span><i style="background:var(--green)"></i>Income</span><span><i style="background:var(--red)"></i>Spent</span></div></div>`;
}

function donut(rows) {
  const total = rows.reduce((a, r) => a + r.cents, 0);
  if (!total) return '<p class="empty">No spending in this period.</p>';
  const R = 52, C = 2 * Math.PI * R; let off = 0;
  const arcs = rows.map((r) => {
    const len = (r.cents / total) * C;
    const s = `<circle r="${R}" cx="70" cy="70" fill="none" stroke="${esc(r.color || '#64748b')}" stroke-width="22"
      stroke-dasharray="${len} ${C - len}" stroke-dashoffset="${-off}" transform="rotate(-90 70 70)"><title>${esc(r.name)} ${money(r.cents)}</title></circle>`;
    off += len; return s;
  }).join('');
  const legend = rows.slice(0, 10).map((r) => `<span><i style="background:${esc(r.color || '#64748b')}"></i>${esc(r.icon || '')} ${esc(r.name || 'No category')} · ${Math.round((r.cents / total) * 100)}%</span>`).join('');
  return `<div class="chart" style="display:grid;grid-template-columns:140px 1fr;gap:12px;align-items:center">
    <svg viewBox="0 0 140 140" role="img" aria-label="Spending by category">${arcs}
      <text x="70" y="66" text-anchor="middle" style="font-size:10px">Total</text>
      <text x="70" y="82" text-anchor="middle" style="font-size:13px;font-weight:700;fill:var(--ink)">${money(total)}</text></svg>
    <div class="legend" style="flex-direction:column">${legend}</div></div>`;
}

// ---------- screens ----------
const routes = {
  async login() {
    const setup = await api('setup');
    if (setup.needsSetup) return routes.setup(setup);
    view.innerHTML = `<div class="center card">
      <h1>Sign in</h1>
      <form id="f">
        <label for="u">Username</label><input id="u" autocomplete="username" autocapitalize="none" required>
        <label for="p">Password</label><input id="p" type="password" autocomplete="current-password" required>
        <div class="err" id="err"></div>
        <button class="btn block">Sign in</button>
      </form>
      <details style="margin-top:14px"><summary class="small muted">Forgot password?</summary>
        <form id="rf"><p class="muted small">Use the SETUP_CODE secret from Cloudflare to set a new password.</p>
          <label>Setup code</label><input id="rc" type="password" required>
          <label>Username</label><input id="ru" autocapitalize="none" required>
          <label>New password (8+ characters)</label><input id="rp" type="password" minlength="8" autocomplete="new-password" required>
          <div class="err" id="rerr"></div><button class="btn ghost block">Reset password</button></form></details></div>`;
    $('#rf').onsubmit = async (e) => {
      e.preventDefault();
      try { await api('reset', { method: 'POST', body: { code: $('#rc').value, username: $('#ru').value, password: $('#rp').value } }); toast('Password reset — sign in now'); e.target.closest('details').open = false; }
      catch (err) { $('#rerr').textContent = err.message; }
    };
    $('#f').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const r = await api('login', { method: 'POST', body: { username: $('#u').value, password: $('#p').value } });
        state.user = r.user; await loadCategories(); location.hash = '#/home';
      } catch (err) { $('#err').textContent = err.message; }
    };
  },

  async setup(info) {
    if (!info || typeof info !== 'object') info = await api('setup');
    if (!info.needsSetup) { location.hash = '#/login'; return; }
    view.innerHTML = `<div class="center card">
      <h1>Welcome to SamHoffBudget</h1>
      <p class="muted small">Create the two accounts. You'll need the setup code you saved in Cloudflare.${info.setupCodeConfigured ? '' : '<br><b>No setup code is configured yet — add the SETUP_CODE secret first (see README).</b>'}</p>
      <form id="f">
        <label>Setup code</label><input id="code" type="password" required>
        <h2 style="margin-top:16px">Account 1</h2>
        <div class="grid2"><div><label>Username</label><input id="u1" value="sam" autocapitalize="none" required></div>
        <div><label>Display name</label><input id="d1" value="Sam"></div></div>
        <label>Password (8+ characters)</label><input id="p1" type="password" minlength="8" autocomplete="new-password" required>
        <h2 style="margin-top:16px">Account 2</h2>
        <div class="grid2"><div><label>Username</label><input id="u2" value="sarah" autocapitalize="none"></div>
        <div><label>Display name</label><input id="d2" value="Sarah"></div></div>
        <label>Password (8+ characters)</label><input id="p2" type="password" minlength="8" autocomplete="new-password">
        <div class="err" id="err"></div>
        <button class="btn block">Create accounts</button>
      </form></div>`;
    $('#f').onsubmit = async (e) => {
      e.preventDefault();
      const users = [{ username: $('#u1').value, display_name: $('#d1').value, password: $('#p1').value }];
      if ($('#u2').value && $('#p2').value) users.push({ username: $('#u2').value, display_name: $('#d2').value, password: $('#p2').value });
      try {
        await api('setup', { method: 'POST', body: { code: $('#code').value, users } });
        toast('Accounts created — sign in now'); routes.login();
      } catch (err) { $('#err').textContent = err.message; }
    };
  },

  async home() {
    const render = async () => {
      const s = await api('summary?month=' + state.month);
      const left = s.budget_total_cents ? s.budget_total_cents - s.categories.reduce((a, c) => a + (c.limit_cents ? c.spent_cents : 0), 0) : null;
      view.innerHTML = `${monthNav()}
        ${s.to_review ? `<a href="#/entries/review" class="card row between" style="display:flex;background:var(--amber-soft);border-color:transparent;color:var(--amber)">
          <span>🏦 <b>${s.to_review}</b> bank ${s.to_review === 1 ? 'payment needs' : 'payments need'} a category</span><span>Review →</span></a>` : ''}
        <div class="grid2" style="margin-bottom:14px">
          <div class="stat in"><span class="muted small">Income</span><b>${money(s.income_cents)}</b></div>
          <div class="stat out"><span class="muted small">Spent</span><b>${money(s.expense_cents)}</b></div>
        </div>
        <div class="card"><div class="row between"><h2>Balance</h2><b class="amt ${s.income_cents - s.expense_cents >= 0 ? 'income' : ''}">${money(s.income_cents - s.expense_cents)}</b></div>
          ${left !== null ? `<div class="muted small">Budget left this month: <b style="color:${left < 0 ? 'var(--red)' : 'var(--ink)'}">${money(left)}</b> of ${money(s.budget_total_cents)}</div>` : '<div class="muted small"><a href="#/budgets">Set monthly budgets →</a></div>'}
        </div>
        ${s.upcoming_bills.length ? `<div class="card"><div class="row between"><h2>Bills due soon</h2><a href="#/bills" class="small">All bills</a></div>
          <ul class="list">${s.upcoming_bills.map((b) => billItem(b, s.today)).join('')}</ul></div>` : ''}
        <div class="card"><div class="row between"><h2>Budgets</h2><a href="#/budgets" class="small">Edit</a></div>
          ${s.categories.length ? `<ul class="list">${s.categories.map((c) => `<li style="display:block">
            <div class="row between"><span>${esc(c.icon)} ${esc(c.name)}</span>
            <span class="amt">${money(c.spent_cents)}${c.limit_cents ? ` <span class="muted small">/ ${money(c.limit_cents)}</span>` : ''}</span></div>
            ${budgetBar(c.spent_cents, c.limit_cents)}</li>`).join('')}</ul>` : '<p class="empty">Nothing spent yet this month.</p>'}
        </div>
        <div class="card"><h2>Last 6 months</h2>${barChart(s.trend)}</div>
        <div class="card"><div class="row between"><h2>Recent</h2><a href="#/entries" class="small">All entries</a></div>
          ${s.recent.length ? `<ul class="list">${s.recent.map(txItem).join('')}</ul>` : '<p class="empty">No entries yet. Tap ＋ to add one, or scan a receipt.</p>'}</div>`;
      bindMonthNav(render); bindBillButtons(render);
    };
    await render();
  },

  async entries(arg) {
    let q = '';
    const review = arg === 'review';
    const render = async () => {
      const r = await api(review ? 'transactions?review=1' : `transactions?month=${state.month}${q ? '&q=' + encodeURIComponent(q) : ''}`);
      if (review) {
        view.innerHTML = `<h1>Bank payments to check</h1>
          <p class="muted small">These came from your bank and need a category. Tap one, pick a category and save. Next time the same shop gets that category automatically.</p>
          <div class="card" style="padding-top:4px">${r.transactions.length ? `<ul class="list">${r.transactions.map(txItem).join('')}</ul>` : '<p class="empty">All done ✓</p>'}</div>`;
        return;
      }
      const byDay = {};
      r.transactions.forEach((t) => (byDay[t.date] ||= []).push(t));
      const inc = r.transactions.filter((t) => t.kind === 'income').reduce((a, t) => a + t.amount_cents, 0);
      const exp = r.transactions.filter((t) => t.kind === 'expense').reduce((a, t) => a + t.amount_cents, 0);
      view.innerHTML = `${monthNav()}
        <input class="search" id="q" type="search" placeholder="Search payee or note" value="${esc(q)}">
        <div class="muted small" style="margin-bottom:6px">${r.transactions.length} entries · in ${money(inc)} · out ${money(exp)}</div>
        <div class="card" style="padding-top:4px">${Object.keys(byDay).length ? Object.entries(byDay).map(([d, list]) =>
          `<div class="daylabel">${dayLabel(d)}</div><ul class="list">${list.map(txItem).join('')}</ul>`).join('') : '<p class="empty">No entries this month.</p>'}</div>`;
      bindMonthNav(render);
      const qi = $('#q');
      qi.onchange = () => { q = qi.value.trim(); render(); };
    };
    await render();
  },

  async add(id) {
    let tx = { kind: 'expense', date: today(), category_id: null, amount_cents: null, payee: '', note: '', receipt_id: null };
    if (id) tx = (await api('transactions/' + id)).transaction;
    let receipt = null;
    if (tx.receipt_id) receipt = (await api('receipts/' + tx.receipt_id).catch(() => null))?.receipt;

    const render = () => {
      const cats = state.categories.filter((c) => c.kind === tx.kind);
      view.innerHTML = `<h1>${id ? 'Edit entry' : 'New entry'}</h1>
        ${!id ? `<label class="scan" for="cam">📷 Scan a receipt<br><span class="small" style="font-weight:400">Reads the total and translates Slovak items into English</span></label>
          <input id="cam" type="file" accept="image/*" capture="environment" hidden>` : ''}
        <div id="receiptBox">${receipt ? receiptCard(receipt) : ''}</div>
        ${tx.bank_ref ? `<div class="card small muted">🏦 From your bank${tx.bank_account ? ' (' + esc(tx.bank_account) + ')' : ''}${tx.needs_review ? ' — choose a category and save' : ''}</div>` : ''}
        <form id="f" class="card" style="margin-top:14px">
          <div class="seg"><button type="button" data-k="expense" class="${tx.kind === 'expense' ? 'on' : ''}">Expense</button>
            <button type="button" data-k="income" class="${tx.kind === 'income' ? 'on' : ''}">Income</button></div>
          <label for="amount">Amount (€)</label>
          <input id="amount" class="bigamount" inputmode="decimal" placeholder="0.00" value="${centsToInput(tx.amount_cents)}" required>
          <label>Category</label>
          <div class="catgrid">${cats.map((c) => `<button type="button" data-c="${c.id}" class="${Number(tx.category_id) === c.id ? 'on' : ''}"><span>${esc(c.icon)}</span>${esc(c.name)}</button>`).join('')}</div>
          <div class="grid2">
            <div><label for="date">Date</label><input id="date" type="date" value="${esc(tx.date)}" required></div>
            <div><label for="payee">${tx.kind === 'income' ? 'From' : 'Shop / payee'}</label><input id="payee" value="${esc(tx.payee)}"></div>
          </div>
          <label for="note">Note</label><textarea id="note" rows="2">${esc(tx.note)}</textarea>
          <div class="err" id="err"></div>
          <div class="actions">${id ? '<button type="button" class="btn danger" id="del">Delete</button>' : ''}<button class="btn">Save</button></div>
        </form>`;

      $$('.seg button').forEach((b) => b.onclick = () => { readForm(); tx.kind = b.dataset.k; tx.category_id = null; render(); });
      $$('.catgrid button').forEach((b) => b.onclick = () => { $$('.catgrid button').forEach((x) => x.classList.remove('on')); b.classList.add('on'); tx.category_id = Number(b.dataset.c); });
      if ($('#cam')) $('#cam').onchange = (e) => e.target.files[0] && scanReceipt(e.target.files[0]);
      $('#f').onsubmit = save;
      if ($('#del')) $('#del').onclick = async () => {
        if (!confirm('Delete this entry?')) return;
        await api('transactions/' + id, { method: 'DELETE' }); toast('Deleted'); history.back();
      };
    };
    const readForm = () => {
      if (!$('#amount')) return;
      const a = $('#amount').value.replace(',', '.');
      tx.amount_cents = a ? Math.round(Number(a) * 100) : null;
      tx.date = $('#date').value; tx.payee = $('#payee').value; tx.note = $('#note').value;
    };
    const save = async (e) => {
      e.preventDefault(); readForm();
      const payload = { kind: tx.kind, amount: $('#amount').value, category_id: tx.category_id, date: tx.date, payee: tx.payee, note: tx.note, receipt_id: tx.receipt_id };
      try {
        await api('transactions' + (id ? '/' + id : ''), { method: id ? 'PUT' : 'POST', body: payload });
        toast(id ? 'Saved' : 'Added');
        if (id && tx.needs_review) history.back(); else location.hash = id ? '#/entries' : '#/home';
      } catch (err) { $('#err').textContent = err.message; }
    };

    async function scanReceipt(file) {
      readForm();
      $('#receiptBox').innerHTML = `<div class="card row"><span class="spinner"></span> Reading and translating the receipt… (about 10–20 seconds)</div>`;
      try {
        const image = await shrinkImage(file);
        const r = await api('receipts', { method: 'POST', body: { image } });
        receipt = r.receipt;
        tx.receipt_id = receipt.id;
        if (r.ai_ok) {
          if (receipt.total_cents != null) tx.amount_cents = receipt.total_cents;
          if (receipt.date) tx.date = receipt.date;
          if (receipt.merchant) tx.payee = receipt.merchant;
          if (receipt.category_id) tx.category_id = receipt.category_id;
          const names = receipt.items.map((i) => i.en).filter(Boolean);
          if (names.length && !tx.note) tx.note = names.slice(0, 8).join(', ') + (names.length > 8 ? '…' : '');
          toast('Receipt read — check the details and save');
        } else {
          toast("Photo saved, but it couldn't be read. Fill in the amount yourself.");
        }
        render();
      } catch (err) {
        $('#receiptBox').innerHTML = `<div class="card err">${esc(err.message)}</div>`;
      }
    }
    render();
  },

  async receipt(id) {
    const r = (await api('receipts/' + id)).receipt;
    view.innerHTML = `<h1>Receipt</h1>${receiptCard(r, true)}`;
  },

  async bills() {
    const render = async () => {
      const r = await api('bills');
      const now = today();
      const monthly = r.bills.reduce((a, b) => a + b.amount_cents * ({ weekly: 52 / 12, monthly: 1, quarterly: 1 / 3, yearly: 1 / 12 })[b.frequency], 0);
      view.innerHTML = `<div class="row between"><h1>Bills & recurring</h1><button class="btn small" id="new">＋ New</button></div>
        <div class="muted small" style="margin-bottom:10px">About ${money(monthly)} a month in regular bills</div>
        <div class="card">${r.bills.length ? `<ul class="list">${r.bills.map((b) => billItem(b, now, true)).join('')}</ul>` : '<p class="empty">No bills yet. Add rent, energy, phone, subscriptions…</p>'}</div>
        <div id="formBox"></div>`;
      $('#new').onclick = () => billForm();
      $$('[data-edit]').forEach((el) => el.onclick = () => billForm(r.bills.find((b) => b.id === Number(el.dataset.edit))));
      bindBillButtons(render);
    };
    const billForm = (b = { name: '', amount_cents: null, category_id: null, frequency: 'monthly', next_due: today(), notes: '' }) => {
      const cats = state.categories.filter((c) => c.kind === 'expense');
      $('#formBox').innerHTML = `<form class="card" id="bf"><h2>${b.id ? 'Edit bill' : 'New bill'}</h2>
        <label>Name</label><input id="bn" value="${esc(b.name)}" placeholder="e.g. Rent, ZSE electricity, Netflix" required>
        <div class="grid2"><div><label>Amount (€)</label><input id="ba" inputmode="decimal" value="${centsToInput(b.amount_cents)}" required></div>
        <div><label>How often</label><select id="bfq">${['weekly', 'monthly', 'quarterly', 'yearly'].map((f) => `<option ${b.frequency === f ? 'selected' : ''}>${f}</option>`).join('')}</select></div></div>
        <div class="grid2"><div><label>Next due</label><input id="bd" type="date" value="${esc(b.next_due)}" required></div>
        <div><label>Category</label><select id="bc"><option value="">—</option>${cats.map((c) => `<option value="${c.id}" ${Number(b.category_id) === c.id ? 'selected' : ''}>${esc(c.icon)} ${esc(c.name)}</option>`).join('')}</select></div></div>
        <label>Notes</label><input id="bno" value="${esc(b.notes)}" placeholder="Variable symbol, account, etc.">
        <div class="err" id="berr"></div>
        <div class="actions">${b.id ? '<button type="button" class="btn danger" id="bdel">Remove</button>' : ''}<button class="btn">Save</button></div></form>`;
      $('#formBox').scrollIntoView({ behavior: 'smooth' });
      $('#bf').onsubmit = async (e) => {
        e.preventDefault();
        const body = { name: $('#bn').value, amount: $('#ba').value, frequency: $('#bfq').value, next_due: $('#bd').value, category_id: $('#bc').value || null, notes: $('#bno').value };
        try { await api('bills' + (b.id ? '/' + b.id : ''), { method: b.id ? 'PUT' : 'POST', body }); toast('Bill saved'); render(); }
        catch (err) { $('#berr').textContent = err.message; }
      };
      if ($('#bdel')) $('#bdel').onclick = async () => { if (confirm('Remove this bill? Past payments stay in your entries.')) { await api('bills/' + b.id, { method: 'DELETE' }); render(); } };
    };
    await render();
  },

  async budgets() {
    const s = await api('summary?month=' + state.month);
    const spent = Object.fromEntries(s.categories.map((c) => [c.id, c.spent_cents]));
    const cats = state.categories.filter((c) => c.kind === 'expense');
    view.innerHTML = `<h1>Monthly budgets</h1>
      <p class="muted small">Set a monthly limit for any category. Leave it empty for no limit. Spending shown is for ${monthName(state.month)}.</p>
      <form id="f" class="card"><ul class="list">${cats.map((c) => `<li style="display:block">
        <div class="row between"><span>${esc(c.icon)} ${esc(c.name)}</span><span class="muted small">spent ${money(spent[c.id] || 0)}</span></div>
        <input data-c="${c.id}" inputmode="decimal" placeholder="No limit" value="${centsToInput(c.limit_cents)}" style="margin-top:6px">
        ${budgetBar(spent[c.id] || 0, c.limit_cents)}</li>`).join('')}</ul>
        <div class="err" id="err"></div><button class="btn block">Save budgets</button></form>`;
    $('#f').onsubmit = async (e) => {
      e.preventDefault();
      const budgets = $$('[data-c]').map((i) => ({ category_id: Number(i.dataset.c), limit: i.value.replace(',', '.') }));
      try { await api('budgets', { method: 'PUT', body: { budgets } }); await loadCategories(); toast('Budgets saved'); location.hash = '#/home'; }
      catch (err) { $('#err').textContent = err.message; }
    };
  },

  async reports() {
    let range = 6;
    const render = async () => {
      const to = state.month, from = shiftMonth(to, -(range - 1));
      const r = await api(`reports?from=${from}&to=${to}`);
      const months = Array.from({ length: range }, (_, i) => shiftMonth(from, i));
      const trend = months.map((m) => ({ month: m, income: 0, expense: 0 }));
      const byCat = {};
      for (const row of r.rows) {
        const t = trend.find((x) => x.month === row.month); if (t) t[row.kind] += row.cents;
        if (row.kind === 'expense') {
          const k = row.category_id || 0;
          byCat[k] ||= { name: row.name || 'No category', icon: row.icon, color: row.color, cents: 0, perMonth: {} };
          byCat[k].cents += row.cents; byCat[k].perMonth[row.month] = (byCat[k].perMonth[row.month] || 0) + row.cents;
        }
      }
      const cats = Object.values(byCat).sort((a, b) => b.cents - a.cents);
      const totIn = trend.reduce((a, t) => a + t.income, 0), totOut = trend.reduce((a, t) => a + t.expense, 0);
      view.innerHTML = `<h1>Reports</h1>
        <div class="seg" style="grid-template-columns:repeat(3,1fr);margin-bottom:12px">
          ${[3, 6, 12].map((n) => `<button type="button" data-r="${n}" class="${range === n ? 'on' : ''}">${n} months</button>`).join('')}</div>
        <div class="muted small" style="margin-bottom:10px">${monthName(from)} – ${monthName(to)}</div>
        <div class="grid2" style="margin-bottom:14px">
          <div class="stat in"><span class="muted small">Income</span><b>${money(totIn)}</b></div>
          <div class="stat out"><span class="muted small">Spent</span><b>${money(totOut)}</b></div>
          <div class="stat"><span class="muted small">Saved</span><b>${money(totIn - totOut)}</b></div>
          <div class="stat"><span class="muted small">Avg spend / month</span><b>${money(totOut / range)}</b></div>
        </div>
        <div class="card"><h2>Income vs spending</h2>${barChart(trend)}</div>
        <div class="card"><h2>Where the money went</h2>${donut(cats)}</div>
        <div class="card"><h2>By category</h2><ul class="list">${cats.map((c) => `<li><div class="ico" style="background:${esc(c.color || '#64748b')}22">${esc(c.icon || '•')}</div>
          <div class="main"><div>${esc(c.name)}</div><div class="muted small">avg ${money(c.cents / range)} / month</div></div><div class="amt">${money(c.cents)}</div></li>`).join('') || '<p class="empty">No spending yet.</p>'}</ul></div>
        <div class="card"><h2>Export & import</h2>
          <p class="muted small">Download entries as a spreadsheet file (opens in Excel), or bring in a CSV export from HomeBudget or a bank.</p>
          <div class="actions"><a class="btn ghost" href="/api/export.csv?from=${months[0]}-01&to=${monthEnd(to)}">⬇ Export CSV</a>
          <label class="btn ghost" style="margin:0">⬆ Import CSV<input type="file" id="imp" accept=".csv,text/csv" hidden></label></div>
          <div class="err" id="err"></div></div>`;
      $$('[data-r]').forEach((b) => b.onclick = () => { range = Number(b.dataset.r); render(); });
      $('#imp').onchange = async (e) => {
        const f = e.target.files[0]; if (!f) return;
        try {
          const r = await api('import', { method: 'POST', body: { csv: await f.text() } });
          toast(`Imported ${r.imported} entries${r.skipped_rows.length ? `, skipped ${r.skipped_rows.length} rows` : ''}`);
          await loadCategories(); render();
        } catch (err) { $('#err').textContent = err.message; }
      };
    };
    await render();
  },

  async bank() {
    const params = new URLSearchParams(location.hash.split('?')[1] || '');
    const render = async (notice = '') => {
      const s = await api('bank/status');
      const fmtDate = (d) => d ? new Date(d.length > 10 ? d : d + 'T12:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
      const active = s.connections.filter((c) => c.status === 'active' && !c.expired);
      view.innerHTML = `<h1>Bank connection</h1>${notice}
        ${!s.configured ? `<div class="card"><h2>One-time setup needed</h2>
          <p class="small">Bank sync uses <b>Enable Banking</b> (free for your own accounts). Follow “Connect Tatra banka” in the README, then add these two secrets in Cloudflare: <code>EB_APP_ID</code> and <code>EB_PRIVATE_KEY</code>.</p>
          <p class="small">When Enable Banking asks for a redirect URL, use:<br><code style="word-break:break-all">${esc(s.callback_url)}</code></p></div>` : ''}
        ${s.to_review ? `<a href="#/entries/review" class="card row between" style="display:flex;background:var(--amber-soft);border-color:transparent;color:var(--amber)"><span>🏦 <b>${s.to_review}</b> to check</span><span>Review →</span></a>` : ''}
        ${s.connections.length ? s.connections.map((c) => {
          const status = c.status === 'active' && !c.expired ? `<span class="badge ok">connected until ${fmtDate(c.valid_until)}</span>`
            : c.status === 'replaced' ? '<span class="badge">replaced</span>' : '<span class="badge late">needs reconnecting</span>';
          return `<div class="card"><div class="row between"><h2 style="margin:0">${esc(c.aspsp_name)}</h2>
            <button class="btn small ghost" data-remove="${c.id}">Disconnect</button></div>
            <div class="small" style="margin:6px 0">${status} <span class="muted">· by ${esc(c.user_name || '?')}</span></div>
            ${c.last_error ? `<div class="err">${esc(c.last_error)}</div>` : ''}
            <ul class="list">${c.accounts.map((a) => `<li><div class="ico" style="background:var(--line)">🏦</div>
              <div class="main"><div>${esc(a.name || 'Account')}</div><div class="muted small">${esc(a.iban || '')}</div></div>
              <div class="muted small" style="text-align:right">synced<br>${a.last_synced ? fmtDate(a.last_synced) : 'never'}</div></li>`).join('')}</ul></div>`;
        }).join('') : (s.configured ? '<div class="card empty">No bank connected yet.</div>' : '')}
        ${s.configured ? `<div class="card"><h2>${active.length ? 'Connect another account' : 'Connect your bank'}</h2>
          <p class="muted small">You'll log in on your bank's own page and approve read-only access. SamHoffBudget can see payments but can't move money.</p>
          <label for="bk">Bank</label><select id="bk"><option>Loading banks…</option></select>
          <div class="err" id="err"></div>
          <div class="actions"><button class="btn" id="go">Connect</button>${active.length ? '<button class="btn ghost" id="sync">⟳ Sync now</button>' : ''}</div>
          <p class="muted small">Payments sync automatically every morning. Each person can connect their own account.</p></div>` : ''}`;

      $$('[data-remove]').forEach((b) => b.onclick = async () => {
        if (!confirm('Disconnect this bank? Payments already imported stay in your entries.')) return;
        await api('bank/connections/' + b.dataset.remove, { method: 'DELETE' }); toast('Disconnected'); render();
      });
      if (!s.configured) return;
      api('bank/banks?country=SK').then((r) => {
        const sel = $('#bk'); if (!sel) return;
        const banks = r.banks.sort((x, y) => x.name.localeCompare(y.name));
        sel.innerHTML = banks.map((b) => `<option ${/tatra/i.test(b.name) ? 'selected' : ''}>${esc(b.name)}</option>`).join('') || '<option value="">No banks found</option>';
      }).catch((e) => { if ($('#err')) $('#err').textContent = e.message; });
      $('#go').onclick = async () => {
        const bank = $('#bk').value; if (!bank) return;
        $('#go').disabled = true; $('#go').innerHTML = '<span class="spinner"></span> Opening your bank…';
        try { const r = await api('bank/connect', { method: 'POST', body: { bank, country: 'SK' } }); location.href = r.url; }
        catch (e) { $('#err').textContent = e.message; $('#go').disabled = false; $('#go').textContent = 'Connect'; }
      };
      if ($('#sync')) $('#sync').onclick = async () => {
        $('#sync').disabled = true; $('#sync').innerHTML = '<span class="spinner"></span> Syncing…';
        try {
          const r = await api('bank/sync', { method: 'POST', body: {} });
          render(`<div class="card small">Synced: ${r.imported} new, ${r.matched} matched to entries you already had.${r.errors.length ? '<div class="err">' + r.errors.map(esc).join('<br>') + '</div>' : ''}</div>`);
        } catch (e) { $('#err').textContent = e.message; $('#sync').disabled = false; $('#sync').textContent = '⟳ Sync now'; }
      };
    };
    let notice = '';
    if (params.get('error')) notice = `<div class="card err">${esc(params.get('error'))}</div>`;
    else if (params.has('connected')) notice = `<div class="card" style="background:var(--green-soft);border-color:transparent">✓ Connected ${esc(params.get('connected'))} account(s). Imported ${esc(params.get('imported') || 0)} payments, matched ${esc(params.get('matched') || 0)} to entries you already had.</div>`;
    await render(notice);
  },

  async settings() {
    const users = (await api('users')).users;
    view.innerHTML = `<h1>Settings</h1>
      <div class="card"><h2>Signed in as ${esc(state.user.display_name)}</h2>
        <p class="muted small">Shared budget with: ${users.map((u) => esc(u.display_name)).join(', ')}</p>
        <button class="btn ghost" id="out">Sign out</button></div>
      <div class="card"><h2>Bank</h2><p class="muted small">Bring in payments from Tatra banka automatically.</p><a href="#/bank" class="btn ghost">🏦 Bank connection</a></div>
      <div class="card"><h2>Budgets</h2><a href="#/budgets" class="btn ghost">Set monthly limits</a></div>
      <div class="card"><h2>Categories</h2><ul class="list" id="cats">${state.categories.map((c) => `<li>
        <div class="ico" style="background:${esc(c.color)}22">${esc(c.icon)}</div><div class="main"><div>${esc(c.name)}</div><div class="muted small">${c.kind}</div></div>
        <button class="btn small ghost" data-del="${c.id}">Remove</button></li>`).join('')}</ul>
        <form id="nc" class="grid2" style="margin-top:10px;grid-template-columns:56px 1fr 110px auto;align-items:end">
          <div><label>Icon</label><input id="ni" value="🏷️" maxlength="4"></div>
          <div><label>New category</label><input id="nn" required></div>
          <div><label>Type</label><select id="nk"><option value="expense">expense</option><option value="income">income</option></select></div>
          <button class="btn small">Add</button></form></div>
      <form class="card" id="pw"><h2>Change password</h2>
        <label>Current password</label><input id="pc" type="password" autocomplete="current-password" required>
        <label>New password (8+ characters)</label><input id="pn" type="password" minlength="8" autocomplete="new-password" required>
        <div class="err" id="perr"></div><button class="btn">Change password</button></form>
      <p class="muted small" style="text-align:center">Tip: on your phone, use “Add to Home Screen” to open SamHoffBudget like an app.</p>`;
    $('#out').onclick = async () => { await api('logout', { method: 'POST' }); state.user = null; location.hash = '#/login'; };
    $$('[data-del]').forEach((b) => b.onclick = async () => {
      if (!confirm('Remove this category? Existing entries keep it.')) return;
      await api('categories/' + b.dataset.del, { method: 'DELETE' }); await loadCategories(); routes.settings();
    });
    $('#nc').onsubmit = async (e) => {
      e.preventDefault();
      const colors = ['#0ea5e9', '#f97316', '#84cc16', '#a855f7', '#14b8a6', '#f43f5e', '#eab308'];
      await api('categories', { method: 'POST', body: { name: $('#nn').value, icon: $('#ni').value, kind: $('#nk').value, color: colors[Math.floor(Math.random() * colors.length)] } });
      await loadCategories(); toast('Category added'); routes.settings();
    };
    $('#pw').onsubmit = async (e) => {
      e.preventDefault();
      try { await api('password', { method: 'POST', body: { current: $('#pc').value, next: $('#pn').value } }); toast('Password changed'); e.target.reset(); }
      catch (err) { $('#perr').textContent = err.message; }
    };
  },
};

function monthEnd(m) { const d = new Date(m + '-01T12:00'); d.setMonth(d.getMonth() + 1); d.setDate(0); return d.toISOString().slice(0, 10); }

function billItem(b, now, editable = false) {
  const days = Math.round((new Date(b.next_due) - new Date(now)) / 86400000);
  const badge = days < 0 ? `<span class="badge late">${-days}d late</span>` : days === 0 ? '<span class="badge due">today</span>'
    : days <= 7 ? `<span class="badge due">in ${days}d</span>` : `<span class="badge ok">${dayLabel(b.next_due)}</span>`;
  return `<li><div class="ico" style="background:var(--line)">${esc(b.category_icon || '📅')}</div>
    <div class="main" ${editable ? `data-edit="${b.id}" style="cursor:pointer"` : ''}><div>${esc(b.name)}</div>
      <div class="muted small">${badge} ${money(b.amount_cents)} · ${b.frequency}${b.notes ? ' · ' + esc(b.notes) : ''}</div></div>
    <div class="row" style="gap:6px"><button class="btn small ghost" data-skip="${b.id}" title="Skip this one">Skip</button>
    <button class="btn small" data-pay="${b.id}">Paid</button></div></li>`;
}
function bindBillButtons(rerender) {
  $$('[data-pay]').forEach((btn) => btn.onclick = async (e) => {
    e.stopPropagation(); btn.disabled = true;
    try { const r = await api(`bills/${btn.dataset.pay}/pay`, { method: 'POST', body: {} }); toast('Marked paid — next due ' + dayLabel(r.next_due)); rerender(); }
    catch (err) { toast(err.message); btn.disabled = false; }
  });
  $$('[data-skip]').forEach((btn) => btn.onclick = async (e) => {
    e.stopPropagation();
    if (!confirm('Skip this payment and move to the next due date?')) return;
    const r = await api(`bills/${btn.dataset.skip}/skip`, { method: 'POST', body: {} }); toast('Next due ' + dayLabel(r.next_due)); rerender();
  });
}

function receiptCard(r, full = false) {
  const items = r.items || [];
  return `<div class="card"><div class="receipt-preview">
      <a href="/api/receipts/${r.id}/image" target="_blank"><img src="/api/receipts/${r.id}/image" alt="Receipt photo"></a>
      <div><h2 style="margin:0">${esc(r.merchant || 'Receipt')}</h2>
        <div class="muted small">${r.receipt_date || r.date ? dayLabel(r.receipt_date || r.date) : 'Date not found'} · ${r.total_cents != null ? money(r.total_cents) : 'total not found'}</div>
        ${r.summary_en ? `<p class="small" style="margin:.4rem 0 0">${esc(r.summary_en)}</p>` : ''}</div></div>
    ${items.length ? `<details ${full ? 'open' : ''} style="margin-top:10px"><summary class="small">Items in English (${items.length})</summary>
      <table class="items">${items.map((i) => `<tr><td>${esc(i.en || '—')}<div class="sk">${esc(i.sk)}</div></td><td>${i.amount != null ? money(Math.round(i.amount * 100)) : ''}</td></tr>`).join('')}</table></details>` : ''}
  </div>`;
}

// Shrink a phone photo to ~1600px JPEG so it uploads fast and fits in the database.
async function shrinkImage(file) {
  const bmp = await createImageBitmap(file).catch(() => null);
  const img = bmp || await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('Could not open that photo.')); i.src = URL.createObjectURL(file); });
  const max = 1600, w = img.width, h = img.height, s = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas'); c.width = Math.round(w * s); c.height = Math.round(h * s);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  let q = 0.8, url = c.toDataURL('image/jpeg', q);
  while (url.length > 1_300_000 && q > 0.4) { q -= 0.1; url = c.toDataURL('image/jpeg', q); }
  return url;
}

// ---------- router ----------
async function router() {
  const [, name = 'home', arg] = location.hash.replace(/^#/, '').split('?')[0].split('/');
  const isAuth = name === 'login' || name === 'setup';
  if (!state.user && !isAuth) {
    try { state.user = (await api('me')).user; await loadCategories(); }
    catch { return; } // api() already redirected to #/login
  }
  $('#tabbar').hidden = !state.user || isAuth;
  $('#settingsLink').hidden = !state.user || isAuth;
  $$('#tabbar a').forEach((a) => a.classList.toggle('active', a.dataset.tab === name));
  const fn = routes[name] || routes.home;
  view.innerHTML = '<div class="empty"><span class="spinner"></span></div>';
  try { await fn(arg); window.scrollTo(0, 0); }
  catch (err) { if (state.user) view.innerHTML = `<div class="card err">${esc(err.message)}</div>`; }
}
window.addEventListener('hashchange', router);
router();
