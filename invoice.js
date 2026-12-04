// Customer view of one invoice or estimate (no login). The link carries a random token; the database
// stores only its hash and returns just this document (sales_public_doc). Rendered with textContent only.
(function () {
'use strict';
const sheet = document.getElementById('sheet');
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const usd = (n) => { const v = Number(n || 0); const s = '$' + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return v < 0 ? `(${s})` : s; };
const day = (d) => (d ? new Date(d + 'T00:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' }) : '');
const TERMS = { due_on_receipt: 'Due on receipt', net_7: 'Net 7', net_10: 'Net 10', net_15: 'Net 15', net_30: 'Net 30', net_45: 'Net 45', net_60: 'Net 60' };
const pct = (r) => (Number(r) * 100).toFixed(3).replace(/0+$/, '').replace(/\.$/, '') + '%';
const fail = (text) => { sheet.textContent = ''; sheet.appendChild(el('p', 'center', text)); };

const token = new URLSearchParams(location.search).get('t') || '';
if (!/^[0-9a-f]{48}$/.test(token)) { fail('This link isn’t complete. Check that you copied the whole link, or ask the business to send it again.'); return; }

const client = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
client.rpc('sales_public_doc', { p_token: token }).then(({ data, error }) => {
  if (error) { fail('This invoice couldn’t load right now. Try again in a minute.'); return; }
  if (!data) { fail('This link is no longer active. The business may have sent a newer one, or the invoice was cancelled.'); return; }
  render(data);
}).catch(() => fail('This invoice couldn’t load. Check your connection and try again.'));

function render(d) {
  const inv = d.kind === 'invoice';
  document.title = `${inv ? 'Invoice' : 'Estimate'} ${d.number} from ${d.business}`;
  sheet.textContent = '';
  const top = el('div', 'top');
  const left = el('div'); left.appendChild(el('p', 'biz', d.business)); if (d.reply_email) left.appendChild(el('p', 'sub', d.reply_email));
  const right = el('div', 'doc'); right.append(el('h1', '', inv ? 'Invoice' : 'Estimate'), el('p', 'num', d.number));
  const dl = el('dl'); const add = (k, v) => dl.append(el('dt', '', k), el('dd', '', v));
  add('Date', day(d.issue_date)); if (inv) { add('Terms', TERMS[d.terms] || d.terms); add('Due', day(d.due_date)); }
  right.appendChild(dl); top.append(left, right); sheet.appendChild(top);

  if (inv) {
    const paid = Number(d.balance) <= 0;
    const box = el('div', 'due-box' + (paid ? ' paid' : ''));
    const refunded = Number(d.refunded || 0);
    const l = el('div'); l.append(el('div', 'label', paid ? (refunded >= Number(d.amount_paid) && refunded > 0 ? 'Paid, then refunded' : 'Paid in full') : 'Amount due'), el('div', 'amt', usd(paid ? d.total : d.balance)));
    if (!paid && d.due_date) l.appendChild(el('p', 'note', 'Due ' + day(d.due_date)));
    const actions = el('div', 'actions no-print');
    if (!paid && !(Number(d.pending) > 0)) {
      const pay = el('button', 'btn primary', 'Pay online'); pay.type = 'button';
      if (d.can_pay) { pay.addEventListener('click', () => { pay.disabled = true; pay.textContent = 'Opening secure payment…'; startPay(pay); }); }
      else { pay.disabled = true; pay.title = 'Online payment isn’t set up for this business yet.'; }
      actions.appendChild(pay);
    }
    const pr = el('button', 'btn', 'Print or save PDF'); pr.type = 'button'; pr.addEventListener('click', () => window.print());
    actions.appendChild(pr);
    box.append(l, actions); sheet.appendChild(box);
    const justPaid = new URLSearchParams(location.search).get('paid') === '1';
    if (justPaid && !paid) sheet.appendChild(el('p', 'thanks no-print', Number(d.pending) > 0 ? 'Thank you! Your bank payment is processing. It usually takes about 4 business days to clear; this page will show it as paid then.' : 'Thank you! Your payment is being confirmed. Refresh in a moment to see it marked paid.'));
    else if (justPaid && paid) sheet.appendChild(el('p', 'thanks no-print', 'Thank you! Your payment was received.'));
    else if (!paid && Number(d.pending) > 0) sheet.appendChild(el('p', 'note no-print', 'A bank payment for this invoice is processing.'));
    else if (!paid && !d.can_pay) sheet.appendChild(el('p', 'note no-print', 'To pay, use the payment details below or contact the business.'));
  } else {
    sheet.appendChild(estimateBox(d));
  }

  const to = el('div', 'to'); const c = d.customer || {};
  to.append(el('h2', '', inv ? 'Bill to' : 'Prepared for'), el('p', '', [c.name, c.company, c.address].filter(Boolean).join('\n')));
  sheet.appendChild(to);

  const t = el('table'); const th = el('thead'); const hr = el('tr');
  [['Description', ''], ['Qty', 'r'], ['Rate', 'r'], ['Amount', 'r']].forEach(([h, c2]) => hr.appendChild(el('th', c2, h)));
  th.appendChild(hr); t.appendChild(th); const tb = el('tbody');
  (d.lines || []).forEach((l) => {
    const tr = el('tr'); const dc = el('td'); dc.appendChild(document.createTextNode(l.description || '')); if (l.service_date) dc.appendChild(el('div', 'sd', day(l.service_date)));
    tr.append(dc, el('td', 'r', String(Number(l.qty))), el('td', 'r', usd(l.rate)), el('td', 'r', usd(l.amount))); tb.appendChild(tr);
  });
  t.appendChild(tb); sheet.appendChild(t);
  const tot = el('table', 'tot'); const tbody = el('tbody');
  const row = (k, v, strong) => { const tr = el('tr', strong ? 'strong' : ''); tr.append(el('td', '', k), el('td', 'r', v)); tbody.appendChild(tr); };
  row('Subtotal', usd(d.subtotal)); if (Number(d.tax_total)) row(`Sales tax (${pct(d.tax_rate)})`, usd(d.tax_total));
  row('Total', usd(d.total), !inv);
  if (inv && Number(d.amount_paid)) row('Paid', '(' + usd(d.amount_paid) + ')');
  if (inv) row('Balance due', usd(d.balance), true);
  if (inv && Number(d.refunded)) row('Refunded to you', usd(d.refunded));
  tot.appendChild(tbody); sheet.appendChild(tot);
  if (inv && d.status === 'paid') { const s = el('p'); s.appendChild(el('span', 'stamp', 'Paid')); sheet.appendChild(s); }
  if (d.message) sheet.appendChild(el('div', 'msg', d.message));
  sheet.appendChild(el('div', 'foot', (d.footer ? d.footer + '\n' : '') + 'Thank you for your business.'));
}

// Estimate: accept (typed name = e-acceptance) or decline, once. Already answered: show the answer.
function estimateBox(d) {
  const box = el('div', 'due-box est-box' + (d.status === 'accepted' ? ' paid' : ''));
  const left = el('div');
  const total = el('div', 'amt', usd(d.total));
  if (d.status === 'accepted' || d.status === 'declined' || d.status === 'converted') {
    const when = d.responded_at ? new Date(d.responded_at).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }) : '';
    const word = d.status === 'declined' ? 'Declined' : 'Accepted';
    left.append(el('div', 'label', word), total);
    if (d.response_name || when) left.appendChild(el('p', 'note', `${word}${d.response_name ? ' by ' + d.response_name : ''}${when ? ' on ' + when : ''}.`));
    if (d.response_note) left.appendChild(el('p', 'note', '“' + d.response_note + '”'));
  } else {
    left.append(el('div', 'label', 'Estimate total'), total);
    if (d.status === 'expired') left.appendChild(el('p', 'note', 'This estimate has expired. Contact the business for an updated one.'));
  }
  const actions = el('div', 'actions no-print');
  const pr = el('button', 'btn', 'Print or save PDF'); pr.type = 'button'; pr.addEventListener('click', () => window.print());
  box.append(left, actions);
  const wrap = el('div');
  wrap.appendChild(box);
  if (d.can_respond) {
    const yes = el('button', 'btn primary', 'Accept estimate'); yes.type = 'button';
    const no = el('button', 'btn', 'Decline'); no.type = 'button';
    actions.append(yes, no, pr);
    const form = el('form', 'est-form no-print'); form.hidden = true; form.noValidate = true;
    const title = el('p', 'est-title', '');
    const nameLbl = el('label', '', 'Your full name'); const name = el('input'); name.type = 'text'; name.maxLength = 120; name.autocomplete = 'name'; nameLbl.appendChild(name);
    const noteLbl = el('label', '', 'Note to the business (optional)'); const note = el('textarea'); note.maxLength = 1000; note.rows = 3; noteLbl.appendChild(note);
    const legal = el('p', 'note', '');
    const err = el('p', 'est-err', ''); err.setAttribute('role', 'alert');
    const go = el('button', 'btn primary', 'Accept'); go.type = 'submit';
    const back = el('button', 'btn', 'Cancel'); back.type = 'button';
    const row = el('div', 'actions'); row.append(go, back);
    form.append(title, nameLbl, noteLbl, legal, row, err);
    let accept = true;
    const open = (a) => {
      accept = a; form.hidden = false; err.textContent = '';
      title.textContent = a ? `Accept estimate ${d.number} for ${usd(d.total)}` : `Decline estimate ${d.number}`;
      nameLbl.firstChild.textContent = a ? 'Your full name' : 'Your name (optional)';
      noteLbl.firstChild.textContent = a ? 'Note to the business (optional)' : 'Reason (optional)';
      legal.textContent = a ? `By typing your name and clicking Accept, you agree to the work and prices in this estimate from ${d.business}. This is not a payment; you'll get an invoice for the work.` : '';
      go.textContent = a ? 'Accept' : 'Decline estimate';
      (a ? name : note).focus();
    };
    yes.addEventListener('click', () => open(true));
    no.addEventListener('click', () => open(false));
    back.addEventListener('click', () => { form.hidden = true; });
    form.addEventListener('submit', (e) => {
      e.preventDefault(); err.textContent = '';
      if (accept && name.value.trim().length < 2) { err.textContent = 'Type your full name to accept.'; name.focus(); return; }
      go.disabled = true; go.textContent = accept ? 'Accepting…' : 'Declining…';
      client.rpc('sales_public_estimate_respond', { p_token: token, p_accept: accept, p_name: name.value.trim() || null, p_note: note.value.trim() || null })
        .then(({ data, error }) => {
          if (error || !data) { err.textContent = (error && error.message) || 'That didn’t go through. Try again in a minute.'; go.disabled = false; go.textContent = accept ? 'Accept' : 'Decline estimate'; return; }
          render(data);
          const n = el('p', 'thanks no-print', accept ? `Thank you! ${d.business} has been told you accepted.` : `Thanks for letting ${d.business} know.`);
          const top = sheet.querySelector('.top'); if (top) top.after(n); else sheet.prepend(n);
        })
        .catch(() => { err.textContent = 'That didn’t go through. Check your connection and try again.'; go.disabled = false; go.textContent = accept ? 'Accept' : 'Decline estimate'; });
    });
    wrap.appendChild(form);
  } else {
    actions.appendChild(pr);
  }
  return wrap;
}

// Online payment: Stripe Checkout on the business's own Stripe account (sales-pay edge function).
function startPay(btnEl) {
  client.functions.invoke('sales-pay', { body: { token } }).then(async ({ data, error }) => {
    let m = '';
    if (error) { m = 'Online payment couldn’t start. Please try again.'; try { const j = await error.context.json(); if (j && j.error) m = j.error; } catch (e) { /* keep */ } }
    else if (!data || !data.url) m = (data && data.error) || 'Online payment couldn’t start. Please try again.';
    if (m) { btnEl.disabled = false; btnEl.textContent = 'Pay online'; showNote(m); return; }
    location.href = data.url;
  }).catch(() => { btnEl.disabled = false; btnEl.textContent = 'Pay online'; showNote('Online payment couldn’t start. Check your connection and try again.'); });
}
function showNote(text) {
  let n = document.getElementById('pay-note');
  if (!n) { n = el('p', 'note no-print'); n.id = 'pay-note'; const box = sheet.querySelector('.due-box'); if (box) box.after(n); else sheet.appendChild(n); }
  n.textContent = text;
}
})();
