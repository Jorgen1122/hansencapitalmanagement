// =====================================================================
// Customers (portal): the business's customer list in one place: contact
// details, invoice terms, notes and the job-costing defaults (how often,
// usual price / hours / miles). Same records as Ledgers → Job Costing →
// Customers and the Sales customer pickers (client_customers), so a change
// here shows everywhere. Needs dashboard.js (supabaseClient, currentClient,
// STAFF_VIEW, el, money, fmtDate, statCards) and sales.js for "+ Invoice".
// DOM methods and textContent only.
// =====================================================================
(function () {
'use strict';
const C = { list: [], docs: [], jobs: [], payments: [], open: null, form: null, q: '', show: 'active', busy: false };
const $ = (id) => document.getElementById(id);
const usd = (n) => money(n, { cents: true });
const day = (d) => (d ? fmtDate(String(d).slice(0, 10) + 'T00:00:00Z', { month: 'short', day: 'numeric', year: 'numeric' }) : '—');
const num = (s) => { const v = parseFloat(String(s == null ? '' : s).replace(/[$,\s]/g, '')); return Number.isFinite(v) ? v : NaN; };
const r2 = (v) => Math.round(v * 100) / 100;
const TERMS = [['', 'Business default'], ['due_on_receipt', 'Due on receipt'], ['net_7', 'Net 7'], ['net_10', 'Net 10'], ['net_15', 'Net 15'], ['net_30', 'Net 30'], ['net_45', 'Net 45'], ['net_60', 'Net 60']];
const TERMS_LABEL = Object.fromEntries(TERMS);
const FREQ = [['as_needed', 'As needed'], ['weekly', 'Weekly'], ['every_2_weeks', 'Every 2 weeks'], ['every_3_weeks', 'Every 3 weeks'], ['monthly', 'Monthly']];
const FREQ_LABEL = Object.fromEntries(FREQ);
const errText = (e) => { const m = (e && (e.message || e.error_description)) || String(e || ''); return /foreign key|violates/i.test(m) ? 'This customer has invoices or payments, so they can’t be deleted. Archive them instead (untick “Still a customer”).' : m || 'Something went wrong. Try again.'; };
const must = (r) => { if (r.error) throw r.error; return r.data; };

function msg(text, ok) { const m = $('cu-msg'); m.textContent = text || ''; m.className = 'form-alert' + (text ? (ok ? ' success' : ' error') : ''); }
function btn(text, cls, onClick, title) { const b = el('button', cls || 'btn-plain btn-sm-plain', text); b.type = 'button'; if (title) b.title = title; b.addEventListener('click', onClick); return b; }
function input(type, value, attrs) { const i = el('input'); i.type = type; if (value != null) i.value = value; Object.assign(i, attrs || {}); return i; }
function select(options, value) { const s = el('select'); options.forEach(([v, l]) => { const o = el('option', null, l); o.value = v; s.appendChild(o); }); s.value = value == null ? '' : value; return s; }
function field(label, control, cls) { const l = el('label', cls || ''); l.append(document.createTextNode(label), control); return l; }

async function load() {
  const c = currentClient.id;
  const [cu, dc, jb, pm] = await Promise.all([
    supabaseClient.from('client_customers').select('*').eq('client_id', c).order('name').limit(2000),
    supabaseClient.from('sales_docs').select('id, number, kind, status, total, amount_paid, issue_date, due_date, customer_id').eq('client_id', c).neq('status', 'void').order('issue_date', { ascending: false }).limit(3000),
    supabaseClient.from('jobs').select('id, customer_id, start_date, status').eq('client_id', c).not('customer_id', 'is', null).limit(5000),
    supabaseClient.from('sales_payments').select('customer_id, amount, payment_date').eq('client_id', c).limit(5000),
  ]);
  C.list = must(cu) || []; C.docs = (!dc.error && dc.data) || []; C.jobs = (!jb.error && jb.data) || []; C.payments = (!pm.error && pm.data) || [];
  render();
}

function stats(cust) {
  const docs = C.docs.filter((d) => d.customer_id === cust.id);
  const invs = docs.filter((d) => d.kind === 'invoice' && d.status !== 'draft');
  const owed = r2(invs.reduce((a, d) => a + Math.max(Number(d.total) - Number(d.amount_paid), 0), 0));
  const yr = String(new Date().getFullYear());
  const billedYr = r2(invs.filter((d) => String(d.issue_date).startsWith(yr)).reduce((a, d) => a + Number(d.total), 0));
  const jobs = C.jobs.filter((j) => j.customer_id === cust.id && j.status !== 'cancelled');
  const pays = C.payments.filter((p) => p.customer_id === cust.id);
  const dates = [...docs.map((d) => d.issue_date), ...jobs.map((j) => j.start_date), ...pays.map((p) => p.payment_date)].filter(Boolean).sort();
  const today = new Date().toISOString().slice(0, 10);
  const overdue = invs.some((d) => ['open', 'partial'].includes(d.status) && d.due_date && d.due_date < today);
  return { docs, invs, owed, billedYr, jobs: jobs.length, last: dates.length ? dates[dates.length - 1] : null, overdue,
    estimates: docs.filter((d) => d.kind === 'estimate' && ['draft', 'sent', 'accepted'].includes(d.status)).length };
}

function render() {
  const body = $('cu-body'); body.textContent = '';
  const active = C.list.filter((c) => c.active);
  const all = C.list.map((c) => ({ c, s: stats(c) }));
  statCards('cu-stats', [
    ['Customers', String(active.length), C.list.length - active.length ? `${C.list.length - active.length} archived` : ''],
    ['Owed to you', usd(all.reduce((a, x) => a + x.s.owed, 0)), (n => n ? `${n} with a balance` : 'Nobody owes you')(all.filter((x) => x.s.owed > 0).length)],
    [`Billed in ${new Date().getFullYear()}`, usd(all.reduce((a, x) => a + x.s.billedYr, 0)), 'Finalized invoices'],
  ]);
  if (C.form) { body.appendChild(formView(C.form)); return; }
  if (C.open) { const c = C.list.find((x) => x.id === C.open); if (c) { body.appendChild(detailView(c)); return; } C.open = null; }

  const bar = el('div', 'cu-bar');
  const q = input('search', C.q, { placeholder: 'Search name, company, email or phone' }); q.setAttribute('aria-label', 'Search customers');
  q.addEventListener('input', () => { C.q = q.value; renderRows(); });
  const show = select([['active', 'Current customers'], ['archived', 'Archived'], ['all', 'All']], C.show); show.setAttribute('aria-label', 'Show');
  show.addEventListener('change', () => { C.show = show.value; renderRows(); });
  bar.append(q, show); body.appendChild(bar);
  const box = el('div'); body.appendChild(box);
  function renderRows() {
    box.textContent = '';
    const t = C.q.trim().toLowerCase();
    const rows = all.filter(({ c }) => (C.show === 'all' || (C.show === 'active' ? c.active : !c.active))
      && (!t || [c.name, c.company, c.email, c.phone, c.town].some((v) => v && String(v).toLowerCase().includes(t))));
    if (!rows.length) { box.appendChild(el('p', 'empty-note panel-empty', C.list.length ? 'No customers match.' : 'No customers yet. Add your first with “+ Customer”. They show up in Sales and Job Costing too.')); return; }
    const wrap = el('div', 'table-scroll'); const tbl = el('table', 'fin-table led-table cu-table');
    const thead = el('thead'), hr = el('tr');
    [['Customer'], ['Email'], ['Phone'], ['Terms'], ['Owed', 'r'], ['Last activity'], ['']].forEach(([h, cls]) => { const x = el('th', cls || null, h); x.scope = 'col'; hr.appendChild(x); });
    thead.appendChild(hr); const tb = el('tbody');
    rows.forEach(({ c, s }) => {
      const tr = el('tr', c.active ? null : 'row-dim');
      const n = el('td'); const b = el('button', 'job-open', c.name); b.type = 'button'; b.addEventListener('click', () => { C.open = c.id; render(); window.scrollTo({ top: $('cu-title').offsetTop - 90, behavior: 'smooth' }); });
      n.appendChild(b); if (c.company) n.appendChild(el('span', 'led-sub', ' ' + c.company));
      const owed = el('td', 'r' + (s.overdue ? ' neg' : ''), s.owed ? usd(s.owed) : '—');
      tr.append(n, el('td', null, c.email || '—'), el('td', 'nowrap', c.phone || '—'), el('td', null, c.terms ? TERMS_LABEL[c.terms] : 'Default'), owed, el('td', null, day(s.last)));
      const act = el('td', 'led-act'); if (!STAFF_VIEW) act.appendChild(btn('Edit', 'led-btn', () => { C.form = draft(c); render(); }));
      tr.appendChild(act); tb.appendChild(tr);
    });
    tbl.append(thead, tb); wrap.appendChild(tbl); box.appendChild(wrap);
  }
  renderRows();
}

function detailView(c) {
  const s = stats(c);
  const panel = el('div', 'sl-doc cu-detail');
  const head = el('div', 'sl-doc-head');
  const h = el('h3', 'sl-doc-title', c.name + ' '); if (!c.active) h.appendChild(el('span', 'badge muted', 'Archived'));
  const acts = el('div', 'led-actions');
  if (!STAFF_VIEW) {
    acts.appendChild(btn('+ Invoice', 'btn btn-sm', () => startDoc('invoice', c)));
    acts.appendChild(btn('+ Estimate', 'btn-plain btn-sm-plain', () => startDoc('estimate', c)));
    acts.appendChild(btn('Edit', 'led-btn', () => { C.form = draft(c); render(); }));
  }
  acts.appendChild(btn('Job costing', 'led-btn', () => { location.hash = '#ledgers'; if (typeof openCustomer === 'function') setTimeout(() => { try { jobsMode = 'customers'; openCustomer(c.id); } catch (e) { /* tab still opens */ } }, 50); }, 'Visits, hours and profit for this customer'));
  acts.appendChild(btn('Close', 'led-btn', () => { C.open = null; render(); }));
  head.append(h, acts); panel.appendChild(head);

  const meta = el('dl', 'sl-meta');
  const add = (k, v) => { if (v == null || v === '') return; meta.append(el('dt', null, k), el('dd', null, v)); };
  add('Company', c.company); add('Email', c.email); add('CC on emails', c.cc_emails); add('Phone', c.phone);
  add('Address', [c.address, c.town].filter(Boolean).join(', '));
  add('Invoice terms', c.terms ? TERMS_LABEL[c.terms] : 'Business default');
  add('How often', FREQ_LABEL[c.frequency] || c.frequency);
  add('Usual price', c.default_price != null ? usd(c.default_price) : null);
  add('Usual hours', c.default_hours != null ? String(Number(c.default_hours)) : null);
  add('Round-trip miles', c.round_trip_miles != null ? String(Number(c.round_trip_miles)) : null);
  add('Notes', c.notes);
  panel.appendChild(meta);

  const k = el('div', 'kpi-grid led-stats cu-kpis'); k.id = 'cu-detail-stats'; panel.appendChild(k);
  setTimeout(() => statCards('cu-detail-stats', [
    ['Owed', usd(s.owed), s.overdue ? 'Some of it is overdue' : (s.owed ? 'Not overdue' : 'All paid')],
    [`Billed in ${new Date().getFullYear()}`, usd(s.billedYr), `${s.invs.length} invoice${s.invs.length === 1 ? '' : 's'} in all`],
    ['Visits / jobs', String(s.jobs), s.estimates ? `${s.estimates} open estimate${s.estimates === 1 ? '' : 's'}` : ''],
  ]), 0);

  const docs = s.docs.slice(0, 12);
  if (docs.length) {
    panel.appendChild(el('p', 'rail-label jd-label', 'Invoices and estimates'));
    const wrap = el('div', 'table-scroll'); const t = el('table', 'fin-table led-table');
    const thead = el('thead'), hr = el('tr'); [['Number'], ['Date'], ['Status'], ['Total', 'r'], ['Owed', 'r']].forEach(([x, cls]) => hr.appendChild(el('th', cls || null, x))); thead.appendChild(hr);
    const tb = el('tbody');
    const label = (d) => d.kind === 'estimate' ? ({ draft: 'Draft', sent: 'Sent', accepted: 'Accepted', declined: 'Declined', expired: 'Expired', converted: 'Invoiced' })[d.status] || d.status
      : ({ draft: 'Draft', open: 'Unpaid', partial: 'Partly paid', paid: 'Paid' })[d.status] || d.status;
    docs.forEach((d) => { const tr = el('tr'); tr.append(el('td', null, d.number), el('td', null, day(d.issue_date)), el('td', null, label(d)), el('td', 'r', usd(d.total)),
      el('td', 'r', d.kind === 'invoice' && d.status !== 'draft' ? usd(Math.max(Number(d.total) - Number(d.amount_paid), 0)) : '—')); tb.appendChild(tr); });
    t.append(thead, tb); wrap.appendChild(t); panel.appendChild(wrap);
    if (s.docs.length > docs.length) panel.appendChild(el('p', 'led-sub', `Showing the latest ${docs.length}. See all in Sales.`));
  } else panel.appendChild(el('p', 'empty-note', 'No invoices or estimates yet.'));
  return panel;
}

// "+ Invoice" / "+ Estimate" from a customer: opens Sales with the customer filled in
function startDoc(kind, c) {
  if (window.salesNewDocForCustomer) window.salesNewDocForCustomer(kind, c.id);
  else location.hash = '#sales';
}

function draft(c) {
  return c ? { id: c.id, name: c.name || '', company: c.company || '', email: c.email || '', cc_emails: c.cc_emails || '', phone: c.phone || '', address: c.address || '',
    town: c.town || '', terms: c.terms || '', notes: c.notes || '', active: c.active !== false, frequency: c.frequency || 'as_needed',
    default_price: c.default_price == null ? '' : String(c.default_price), default_hours: c.default_hours == null ? '' : String(c.default_hours),
    round_trip_miles: c.round_trip_miles == null ? '' : String(c.round_trip_miles) }
    : { name: '', company: '', email: '', cc_emails: '', phone: '', address: '', town: '', terms: '', notes: '', active: true, frequency: 'as_needed', default_price: '', default_hours: '', round_trip_miles: '' };
}

function formView(f) {
  const form = el('form', 'led-form cu-form'); form.noValidate = true;
  form.appendChild(el('h3', 'sl-form-title', f.id ? `Edit ${f.name}` : 'New customer'));
  const g = el('div', 'led-grid');
  const v = {};
  const txt = (key, label, attrs, cls) => { const { type, ...rest } = attrs || {}; v[key] = input(type || 'text', f[key], rest); g.appendChild(field(label, v[key], cls)); };
  txt('name', 'Customer name', { maxLength: 120, placeholder: 'e.g. Amber Velasquez' }, 'span-2');
  txt('company', 'Company (optional)', { maxLength: 120 });
  txt('email', 'Email', { maxLength: 254, type: 'email', placeholder: 'Invoices and estimates go here' });
  txt('cc_emails', 'CC on emails (optional)', { maxLength: 500, placeholder: 'Comma separated' });
  txt('phone', 'Phone', { maxLength: 40, type: 'tel' });
  txt('address', 'Address', { maxLength: 300, placeholder: 'Street, city, state ZIP (prints on invoices)' }, 'span-2');
  txt('town', 'Town (for job costing)', { maxLength: 80 });
  v.terms = select(TERMS, f.terms); g.appendChild(field('Invoice terms', v.terms));
  txt('notes', 'Notes', { maxLength: 1000, placeholder: 'e.g. Gate code 1234, prefers text' }, 'span-all');
  form.appendChild(g);

  const jc = el('details', 'cu-jc'); if (f.default_price || f.default_hours || f.round_trip_miles || f.frequency !== 'as_needed') jc.open = true;
  jc.appendChild(el('summary', null, 'Job costing defaults (optional)'));
  const g2 = el('div', 'led-grid');
  v.frequency = select(FREQ, f.frequency); g2.appendChild(field('How often', v.frequency));
  const n2 = (key, label, ph) => { v[key] = input('text', f[key], { inputMode: 'decimal', placeholder: ph }); g2.appendChild(field(label, v[key])); };
  n2('default_price', 'Usual price', '0.00'); n2('default_hours', 'Usual hours', '0.0'); n2('round_trip_miles', 'Round-trip miles', '0');
  jc.appendChild(g2); jc.appendChild(el('p', 'led-sub', 'Used to fill in a visit in Job Costing and the price on “Invoice this job”.'));
  form.appendChild(jc);

  const act = input('checkbox'); act.checked = f.active;
  const chk = el('label', 'check-row'); chk.append(act, document.createTextNode(' Still a customer (untick to archive)')); form.appendChild(chk);

  const err = el('div', 'form-alert'); err.setAttribute('role', 'alert');
  const a = el('div', 'led-actions');
  const save = el('button', 'btn btn-sm', f.id ? 'Save changes' : 'Save customer'); save.type = 'submit';
  a.append(save, btn('Cancel', 'btn-plain btn-sm-plain', () => { C.form = null; render(); }));
  if (f.id) {
    const del = btn('Delete', 'btn-plain btn-sm-plain danger', () => {
      if (!del.dataset.armed) { del.dataset.armed = '1'; del.textContent = 'Click again to delete for good'; setTimeout(() => { delete del.dataset.armed; del.textContent = 'Delete'; }, 4000); return; }
      run(async () => { must(await supabaseClient.from('client_customers').delete().eq('id', f.id)); C.form = null; C.open = null; }, 'Customer deleted.', err);
    }, 'Only for a customer with no invoices or payments. Otherwise archive them.');
    a.appendChild(del);
  }
  form.append(a, err);
  form.addEventListener('submit', (e) => {
    e.preventDefault(); err.textContent = ''; err.className = 'form-alert';
    const fail = (t, at) => { err.textContent = t; err.className = 'form-alert error'; if (at) at.focus(); };
    const name = v.name.value.trim();
    if (!name) return fail('Enter the customer’s name.', v.name);
    const email = v.email.value.trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('That email doesn’t look right.', v.email);
    const cc = v.cc_emails.value.split(',').map((x) => x.trim()).filter(Boolean);
    if (cc.some((x) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x))) return fail('Check the CC emails (separate them with commas).', v.cc_emails);
    const n = (k) => { const s = v[k].value.trim(); if (!s) return null; const x = num(s); return Number.isFinite(x) && x >= 0 ? x : NaN; };
    const price = n('default_price'), hours = n('default_hours'), miles = n('round_trip_miles');
    if ([price, hours, miles].some((x) => Number.isNaN(x))) return fail('Usual price, hours and miles must be numbers (or blank).');
    const dupe = C.list.find((c) => c.id !== f.id && c.name.trim().toLowerCase() === name.toLowerCase());
    if (dupe && !form.dataset.dupeOk) { form.dataset.dupeOk = '1'; return fail(`You already have a customer named “${dupe.name}”. Click Save again to add another one anyway.`); }
    const rec = { name, company: v.company.value.trim() || null, email: email || null, cc_emails: cc.length ? cc.join(', ') : null, phone: v.phone.value.trim() || null,
      address: v.address.value.trim() || null, town: v.town.value.trim() || null, terms: v.terms.value || null, notes: v.notes.value.trim() || null, active: act.checked,
      frequency: v.frequency.value, default_price: price, default_hours: hours, round_trip_miles: miles };
    run(async () => {
      const r = f.id ? await supabaseClient.from('client_customers').update(rec).eq('id', f.id).select('id').single()
        : await supabaseClient.from('client_customers').insert(Object.assign({ client_id: currentClient.id }, rec)).select('id').single();
      const row = must(r); C.form = null; C.open = row.id;
    }, f.id ? 'Customer saved.' : 'Customer added. They’re ready to pick in Sales and Job Costing.', err);
  });
  setTimeout(() => v.name.focus(), 0);
  return form;
}

async function run(fn, done, errBox) {
  if (C.busy) return false;
  C.busy = true; msg('');
  try {
    await fn(); await load(); if (done) msg(done, true);
    // the same customers appear in Sales and Job Costing: refresh them
    if (window.loadSales) window.loadSales().catch(() => {});
    if (typeof loadLedgers === 'function') loadLedgers().catch(() => {});
    return true;
  } catch (e) {
    if (errBox) { errBox.textContent = errText(e); errBox.className = 'form-alert error'; } else msg(errText(e));
    return false;
  } finally { C.busy = false; }
}

$('cu-new').addEventListener('click', () => { C.form = draft(null); C.open = null; msg(''); render(); });
window.loadCustomers = () => load().catch((e) => { const b = $('cu-body'); b.textContent = ''; b.appendChild(el('p', 'empty-note panel-empty', 'Customers couldn’t load: ' + errText(e))); });
})();
