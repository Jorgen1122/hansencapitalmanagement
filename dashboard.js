const supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { experimental: { passkey: true } } }); // passkeys (Face ID) are an opt-in Supabase feature
const DOCS_BUCKET = 'client-documents';
// Staff "View as client" (opened from the Workspace): dashboard.html?view=<client id>. Read-only.
const VIEW_ID = (() => { const v = new URLSearchParams(location.search).get('view'); return v && /^[0-9a-f-]{36}$/i.test(v) ? v : null; })();
let STAFF_VIEW = false;
let currentUser = null;
let currentClient = null;
let kpiHistory = [];
let trendChart = null;
let chartMetric = 'net_income_mtd';
let chartView = 'monthly';
let chartMonths = 13; // bars shown: current + trailing 12 (range buttons change it)

const METRIC_LABELS = {
net_income_mtd: 'Net Income',
revenue_mtd: 'Revenue',
expenses_mtd: 'Expenses',
gross_margin: 'Gross Margin',
net_margin: 'Net Margin',
cash: 'Cash Position',
};
// Flows add up across months. Ratios are recomputed from running totals. Balances never add.
const FLOW_METRICS = ['net_income_mtd', 'revenue_mtd', 'expenses_mtd'];
const RATIO_METRICS = ['gross_margin', 'net_margin'];

// period_end is a plain date (YYYY-MM-DD); format it in UTC so it never slips back a day
const fmtDate = (d, opts) => new Date(d).toLocaleDateString('en-US', Object.assign({ timeZone: 'UTC' }, opts));

async function init() {
const { data: { session } } = await supabaseClient.auth.getSession();
const rememberView = () => { if (VIEW_ID) { try { sessionStorage.setItem('hcm_next', 'dashboard.html?view=' + VIEW_ID); } catch (e) { /* private mode */ } } };
if (!session) { rememberView(); window.location.href = 'login.html'; return; }
// Accounts with two-step verification must finish it before seeing anything
if (await hcmAuth.needsSecondStep(supabaseClient)) { rememberView(); window.location.href = 'login.html'; return; }
currentUser = session.user;

const { data: st } = await supabaseClient.rpc('staff_status');
const isStaff = !!(st && st.is_staff_account && st.aal2);
if (VIEW_ID && !isStaff) {
document.getElementById('loading').textContent = 'This preview link is for JC Hansen Capital staff.';
return;
}
if (VIEW_ID) enableStaffView();

const { data: client, error: clientErr } = VIEW_ID
? await supabaseClient.from('clients').select('*').eq('id', VIEW_ID).maybeSingle()
: await supabaseClient.from('clients').select('*').eq('user_id', currentUser.id).single();

if (clientErr || !client) {
document.getElementById('loading').textContent = isStaff
? (VIEW_ID ? 'That client wasn’t found.' : 'You’re signed in as JC Hansen Capital staff. To see a client’s dashboard, open the client in the Workspace and click “View as client”.')
: 'No client profile is linked to this account yet. Contact us to finish setup.';
return;
}
if (STAFF_VIEW) {
document.getElementById('sb-name').textContent = client.business_name;
document.getElementById('sb-back').href = 'https://app.jchansencapital.com/#/clients/' + client.id;
document.title = client.business_name + ' (client view) | JC Hansen Capital';
}

currentClient = client;
document.getElementById('client-name').textContent = `Welcome, ${client.business_name}`;
document.getElementById('loading').style.display = 'none';
document.getElementById('dashboard-content').style.display = 'block';

await loadPaymentStatus();
await loadKpiHistory();
await loadDocuments();
renderPnl();
renderCashStats();
await loadReports();
await loadBilling();
await loadExtras();
await loadQuestions();
await loadFlows();
await loadLedgers();
if (window.loadSales) await window.loadSales();
if (window.loadCustomers) await window.loadCustomers();
await loadPeople();
await loadOnboarding();
if (STAFF_VIEW) document.querySelectorAll('.onb-step input, .onb-step select, .onb-step textarea').forEach((i) => { i.disabled = true; });
showTab(location.hash.slice(1) || ((onb && onb.approved_at) || currentClient.engagement_status !== 'onboarding' ? '' : 'start'));

document.querySelectorAll('.chart-tab').forEach(tab => {
tab.addEventListener('click', () => {
document.querySelectorAll('.chart-tab').forEach(t => t.classList.remove('active'));
tab.classList.add('active');
chartMetric = tab.dataset.metric;
renderChart();
});
});
document.querySelectorAll('.view-tab').forEach(tab => {
tab.addEventListener('click', () => {
document.querySelectorAll('.view-tab').forEach(t => t.classList.remove('active'));
tab.classList.add('active');
chartView = tab.dataset.view;
renderChart();
});
});
document.querySelectorAll('.range-tab').forEach(tab => {
tab.addEventListener('click', () => {
document.querySelectorAll('.range-tab').forEach(t => t.classList.remove('active'));
tab.classList.add('active');
chartMonths = Number(tab.dataset.range) || 13;
renderChart();
});
});
}


async function loadPaymentStatus() {
const { data, error } = await supabaseClient
.from('payments')
.select('*')
.eq('client_id', currentClient.id)
.in('status', ['open', 'paid']) // drafts and voided invoices never show to clients
.order('period_end', { ascending: false })
.limit(1)
.single();

if (error || !data) return; // no payment record yet — box stays hidden

document.getElementById('payment-box').style.display = 'flex';
document.getElementById('payment-amount').textContent =
`$${Number(data.amount_due).toLocaleString(undefined, { minimumFractionDigits: 2 })}`;

const statusWrap = document.getElementById('payment-status-wrap');
const isOverdue = data.status === 'open' && data.due_date && new Date(data.due_date) < new Date();
const badgeClass = data.status === 'paid' ? 'paid' : (isOverdue ? 'overdue' : 'open');
const badgeText = data.status === 'paid' ? 'Paid' : (isOverdue ? 'Past Due' : 'Due');
statusWrap.innerHTML = `<span class="badge ${badgeClass}">${badgeText}</span>`;

if (data.status !== 'paid' && data.hosted_invoice_url) {
const payLink = document.getElementById('pay-link');
payLink.href = data.hosted_invoice_url;
payLink.style.display = 'inline-block';
}
}

async function loadKpiHistory() {
const { data, error } = await supabaseClient
.from('kpi_snapshots')
.select('*')
.eq('client_id', currentClient.id)
.order('period_end', { ascending: false })
.limit(36); // enough history to compute year-to-date totals correctly

if (error || !data || data.length === 0) {
document.getElementById('kpi-grid').innerHTML = '';
document.getElementById('no-kpi').style.display = 'block';
document.getElementById('no-history').style.display = 'block';
return;
}

kpiHistory = data.reverse(); // chronological order for charting
addRunningTotals(kpiHistory);
const latest = kpiHistory[kpiHistory.length - 1];

document.getElementById('period-label').textContent =
`As of ${fmtDate(latest.period_end, { month: 'long', day: 'numeric', year: 'numeric' })}`;

const fmt = (n) => n == null ? '—' : `${Number(n) < 0 ? '-' : ''}$${Math.abs(Number(n)).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtPct = (n) => n == null ? '—' : `${(Number(n) * 100).toFixed(1)}%`;

const prev = kpiHistory.length > 1 ? kpiHistory[kpiHistory.length - 2] : null;
// Change vs. the prior month: % for dollar figures, points for margins. "up" = good for the business.
const chg = (key, isPct, costLike) => {
if (!prev || latest[key] == null || prev[key] == null) return null;
const a = Number(latest[key]), b = Number(prev[key]);
let text;
if (isPct) { const d = (a - b) * 100; text = `${d >= 0 ? '+' : ''}${d.toFixed(1)} pts`; }
else { if (!b) return null; const d = (a - b) / Math.abs(b) * 100; text = `${d >= 0 ? '+' : ''}${d.toFixed(1)}%`; }
const good = costLike ? a <= b : a >= b;
return { text: `${text} vs prior month`, cls: a === b ? 'flat' : (good ? 'up' : 'down') };
};
// Runway: cash divided by average monthly expenses over the last 3 closed months
const recent = kpiHistory.slice(-3).map(r => Number(r.expenses_mtd)).filter(v => v > 0);
const avgSpend = recent.length ? recent.reduce((x, y) => x + y, 0) / recent.length : 0;
const runway = (latest.cash != null && avgSpend) ? (Number(latest.cash) / avgSpend) : null;
const spark = (key) => {
const vals = kpiHistory.slice(-12).map(r => r[key]).filter(v => v != null).map(Number);
if (vals.length < 2) return '';
const lo = Math.min(...vals), hi = Math.max(...vals), span = (hi - lo) || 1;
const pts = vals.map((v, i) => `${(i / (vals.length - 1) * 80).toFixed(1)},${(22 - (v - lo) / span * 20).toFixed(1)}`).join(' ');
return `<svg class="spark" viewBox="0 0 80 24" width="80" height="24" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`;
};

const cards = [
['Cash Balance', fmt(latest.cash), '', chg('cash'), spark('cash')],
['Revenue (MTD)', fmt(latest.revenue_mtd), `YTD ${fmt(latest.ytd_revenue)}`, chg('revenue_mtd'), spark('revenue_mtd')],
['Expenses (MTD)', fmt(latest.expenses_mtd), `YTD ${fmt(latest.ytd_expenses)}`, chg('expenses_mtd', false, true), spark('expenses_mtd')],
['Net Income (MTD)', fmt(latest.net_income_mtd), `YTD ${fmt(latest.ytd_net_income)}`, chg('net_income_mtd'), spark('net_income_mtd')],
['Gross Margin', fmtPct(latest.gross_margin), `YTD ${fmtPct(latest.ytd_gross_margin)}`, chg('gross_margin', true), spark('gross_margin')],
['Cash Runway', runway == null ? '—' : `${runway.toFixed(1)} mo`, 'Cash ÷ avg monthly expenses (3 mo)', null, ''],
];
document.getElementById('kpi-grid').innerHTML = cards.map(([label, value, sub, delta, sp]) => `
<div class="kpi-card"><div class="label">${label}</div><div class="value">${value}</div>${delta ? `<div class="delta ${delta.cls}">${delta.text}</div>` : ''}${sub ? `<div class="sub">${sub}</div>` : ''}${sp}</div>
`).join('');

const closed = fmtDate(latest.period_end, { month: 'short', day: 'numeric', year: 'numeric' });
const bs = document.getElementById('books-status');
if (bs) { bs.textContent = `Books closed through ${closed}`; bs.hidden = false; }
const rc = document.getElementById('rail-closed');
if (rc) rc.textContent = `Closed through ${closed}`;

renderChart();
}

// Running totals that restart every January. Flows (revenue, expenses, net income) simply add.
// Margins are NOT added: they are rebuilt from the running totals (profit / revenue).
// Cash is a balance, so it has no running total.
function addRunningTotals(rows) {
let year = null, rev = 0, exp = 0, ni = 0, gp = 0;
rows.forEach(row => {
const y = new Date(row.period_end).getUTCFullYear();
if (y !== year) { year = y; rev = 0; exp = 0; ni = 0; gp = 0; }
const r = Number(row.revenue_mtd) || 0;
rev += r;
exp += Number(row.expenses_mtd) || 0;
ni += Number(row.net_income_mtd) || 0;
gp += (Number(row.gross_margin) || 0) * r; // gross profit for the month = margin x revenue
row.ytd_revenue = rev;
row.ytd_expenses = exp;
row.ytd_net_income = ni;
row.ytd_gross_margin = rev ? gp / rev : null;
row.ytd_net_margin = rev ? ni / rev : null;
});
}

function chartValue(row, metric, view) {
if (view === 'ytd') {
if (metric === 'net_income_mtd') return row.ytd_net_income;
if (metric === 'revenue_mtd') return row.ytd_revenue;
if (metric === 'expenses_mtd') return row.ytd_expenses;
if (metric === 'gross_margin') return row.ytd_gross_margin;
if (metric === 'net_margin') return row.ytd_net_margin;
}
return row[metric]; // monthly view, and cash (a balance) in both views
}

function renderChart() {
const metric = chartMetric, view = chartView;
const rows = kpiHistory.slice(-chartMonths);
if (rows.length < 1) return;
const isPct = RATIO_METRICS.includes(metric);
const isYtd = view === 'ytd' && metric !== 'cash';
// Monthly view: everything is a bar chart.
// Year-to-Date view: running totals and cash are lines; the two margins stay bars.
const useLine = view === 'ytd' && !RATIO_METRICS.includes(metric);
const labels = rows.map(row => fmtDate(row.period_end, { month: 'short', year: '2-digit' }));
const values = rows.map(row => {
const v = chartValue(row, metric, view);
return v == null ? null : (isPct ? Number(v) * 100 : Number(v));
});

const note = document.getElementById('chart-note');
if (metric === 'cash') note.textContent = 'Cash is a balance at each month-end, so it does not add up across months; the two views show the same values.';
else if (view === 'monthly') note.textContent = 'Each bar is one month.';
else if (isPct) note.textContent = 'Year-to-date margin = running profit ÷ running revenue since January. Margins are recalculated, never added together.';
else note.textContent = 'Each point adds that month to the months before it, restarting every January.';

const fmtAxis = (v) => isPct ? `${Number(v).toFixed(0)}%` : `${Number(v) < 0 ? '-' : ''}$${Math.abs(Number(v)).toLocaleString()}`;
const fmtTip = (v) => isPct ? `${Number(v).toFixed(1)}%` : `${Number(v) < 0 ? '-' : ''}$${Math.abs(Number(v)).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const label = (isYtd ? 'YTD ' : '') + METRIC_LABELS[metric];
// one gold series; only negative values turn red
const barColors = values.map(v => (v != null && v < 0) ? '#E07A5F' : '#D4AF37');

Chart.defaults.font.family = "Inter, 'Helvetica Neue', Arial, sans-serif";
if (trendChart) trendChart.destroy();
const ctx = document.getElementById('trend-chart').getContext('2d');
const dataset = useLine ? {
label,
data: values,
borderColor: '#D4AF37',
backgroundColor: 'rgba(212, 175, 55, 0.12)',
tension: 0.25,
fill: true,
pointBackgroundColor: '#D4AF37',
pointRadius: 4,
} : {
label,
data: values,
backgroundColor: barColors,
borderColor: barColors,
borderWidth: 1,
maxBarThickness: 56,
};
trendChart = new Chart(ctx, {
type: useLine ? 'line' : 'bar',
data: { labels, datasets: [dataset] },
options: {
responsive: true,
maintainAspectRatio: false,
plugins: {
legend: { display: false },
tooltip: { callbacks: { label: (c) => `${label}: ${fmtTip(c.parsed.y)}` } }
},
scales: {
x: { ticks: { color: '#A9B3C2' }, grid: useLine ? { color: 'rgba(244,240,230,0.06)' } : { display: false } },
y: {
ticks: { color: '#A9B3C2', callback: fmtAxis },
grid: { color: (c) => c.tick && c.tick.value === 0 ? 'rgba(244,240,230,0.45)' : 'rgba(244,240,230,0.06)' }
}
}
}
});
}

// A file the client uploaded is deleted for good: the record first, then the file itself.
async function deleteUpload(d, btn) {
if (btn.dataset.armed !== '1') { btn.dataset.armed = '1'; btn.textContent = 'Confirm'; setTimeout(() => { btn.dataset.armed = ''; btn.textContent = 'Delete'; }, 4000); return; }
btn.disabled = true;
const { error } = await supabaseClient.from('documents').delete().eq('id', d.id).eq('direction', 'client_upload');
if (error) { btn.disabled = false; btn.textContent = 'Error'; return; }
try { await supabaseClient.storage.from(DOCS_BUCKET).remove([d.storage_path]); } catch (e) { /* the daily cleanup removes anything left */ }
await loadDocuments();
}

async function loadDocuments() {
const { data, error } = await supabaseClient
.from('documents')
.select('*')
.eq('client_id', currentClient.id)
.eq('visibility', 'client') // match what the client sees (staff can also see staff-only files)
.order('uploaded_at', { ascending: false });

document.getElementById('client-doc-rows').innerHTML = '';
document.getElementById('firm-doc-rows').innerHTML = '';
if (error || !data) {
document.getElementById('no-client-docs').textContent = 'We couldn\u2019t load your documents. Refresh the page to try again.';
document.getElementById('no-client-docs').style.display = 'block';
return;
}

const clientDocs = data.filter(d => d.direction !== 'firm_deliverable');
const firmDocs = data.filter(d => d.direction === 'firm_deliverable');

const clientRows = document.getElementById('client-doc-rows');
if (clientDocs.length === 0) {
document.getElementById('no-client-docs').style.display = 'block';
} else {
clientDocs.forEach(d => {
const tr = document.createElement('tr');
[d.filename, new Date(d.uploaded_at).toLocaleDateString(), d.status].forEach(v => {
const td = document.createElement('td');
td.textContent = v == null ? '' : String(v);
tr.appendChild(td);
});
const act = el('td', 'led-act');
if (d.storage_path) { const v = el('button', 'led-btn', 'View'); v.type = 'button'; v.addEventListener('click', () => signedOpen(d.storage_path, v)); act.appendChild(v); }
if (!STAFF_VIEW) { const x = el('button', 'led-btn danger', 'Delete'); x.type = 'button'; x.addEventListener('click', () => deleteUpload(d, x)); act.appendChild(x); }
tr.appendChild(act);
clientRows.appendChild(tr);
});
}

const firmRows = document.getElementById('firm-doc-rows');
if (firmDocs.length === 0) {
document.getElementById('no-firm-docs').style.display = 'block';
} else {
firmDocs.forEach(d => {
const tr = document.createElement('tr');
const nameTd = document.createElement('td');
nameTd.textContent = d.filename || '';
const catTd = document.createElement('td');
const tag = document.createElement('span');
tag.className = 'category-tag';
tag.textContent = d.category || 'Document';
catTd.appendChild(tag);
const dateTd = document.createElement('td');
dateTd.textContent = new Date(d.uploaded_at).toLocaleDateString();
const linkTd = document.createElement('td');
const link = document.createElement('a');
link.href = '#';
link.className = 'doc-download-link';
link.textContent = 'Download';
link.dataset.path = d.storage_path || '';
linkTd.appendChild(link);
tr.append(nameTd, catTd, dateTd, linkTd);
firmRows.appendChild(tr);
});

document.querySelectorAll('.doc-download-link').forEach(link => {
link.addEventListener('click', async (e) => {
e.preventDefault();
const path = (link.dataset.path || '').trim();
link.textContent = 'Loading…';
const { data, error } = await supabaseClient.storage
.from(DOCS_BUCKET)
.createSignedUrl(path, 60); // link valid for 60 seconds
if (error || !data) {
link.textContent = 'Error — try again';
console.error(error);
return;
}
window.open(data.signedUrl, '_blank', 'noopener');
link.textContent = 'Download';
});
});
}
}

const ALLOWED_TYPES = [
'application/pdf', 'image/jpeg', 'image/png', 'image/heic',
'application/vnd.ms-excel',
'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
'text/csv',
];
const MAX_FILE_BYTES = 25 * 1024 * 1024;

function sanitizeFilename(name) {
return name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 150);
}

document.getElementById('upload-btn').addEventListener('click', async () => {
const input = document.getElementById('file-input');
const files = input.files;
const statusEl = document.getElementById('status-msg');

if (!files || files.length === 0) {
statusEl.textContent = 'Choose at least one file first.';
statusEl.className = 'error';
return;
}
for (const file of files) {
if (!ALLOWED_TYPES.includes(file.type)) {
statusEl.textContent = `"${file.name}" isn't an accepted file type.`;
statusEl.className = 'error';
return;
}
if (file.size > MAX_FILE_BYTES) {
statusEl.textContent = `"${file.name}" is over the 25 MB limit.`;
statusEl.className = 'error';
return;
}
}

const btn = document.getElementById('upload-btn');
btn.disabled = true;
statusEl.textContent = 'Uploading…';
statusEl.className = '';
btn.setAttribute('aria-busy', 'true');

try {
let uploadIndex = 0;
for (const file of files) {
uploadIndex += 1;
statusEl.textContent = files.length > 1 ? `Uploading ${uploadIndex} of ${files.length}…` : 'Uploading…';
const safeName = sanitizeFilename(file.name);
const path = `${currentClient.id}/${Date.now()}_${safeName}`;
const { error: uploadErr } = await supabaseClient.storage.from(DOCS_BUCKET).upload(path, file);
if (uploadErr) throw uploadErr;

const { error: dbErr } = await supabaseClient.from('documents').insert({
client_id: currentClient.id,
filename: file.name,
storage_path: path,
status: 'pending',
direction: 'client_upload',
});
if (dbErr) throw dbErr;
}
statusEl.textContent = 'Uploaded successfully.';
statusEl.className = 'success';
input.value = '';
await loadDocuments();
} catch (err) {
statusEl.textContent = err.message || 'Upload failed.';
statusEl.className = 'error';
} finally {
btn.disabled = false;
btn.removeAttribute('aria-busy');
}
});

document.getElementById('logout-btn').addEventListener('click', async () => {
const lb = document.getElementById('logout-btn');
lb.disabled = true;
lb.textContent = 'Signing out…';
await supabaseClient.auth.signOut();
window.location.href = 'login.html';
});

// ---------- Account security: two-step verification ----------
let pendingFactorId = null;
let disableArmed = false;
const mfaEls = () => ({
status: document.getElementById('mfa-status'),
enable: document.getElementById('mfa-enable-btn'),
enroll: document.getElementById('mfa-enroll'),
disable: document.getElementById('mfa-disable-btn'),
});
function mfaMsg(text, cls) { setAlert('mfa-msg', text, cls); }

async function refreshMfa() {
const el = mfaEls();
el.enroll.hidden = true;
const factor = await hcmAuth.verifiedFactor(supabaseClient).catch(() => null);
const pill = document.getElementById('sec-pill');
if (pill) { pill.hidden = false; pill.textContent = factor ? '2-step on' : '2-step off'; pill.className = 'sec-pill ' + (factor ? 'on' : 'off'); }
if (typeof syncTwoStepItem === 'function') syncTwoStepItem(!!factor);
if (factor) {
el.status.textContent = 'Two-step verification is ON. You’ll enter a code from your authenticator app each time you sign in.';
el.enable.hidden = true;
el.disable.hidden = false;
} else {
el.status.textContent = 'Two-step verification is OFF. Turn it on so a stolen password alone can’t open your account.';
el.enable.hidden = false;
el.disable.hidden = true;
}
}

document.getElementById('mfa-enable-btn').addEventListener('click', async () => {
const el = mfaEls();
const btn = el.enable;
mfaMsg('');
setBusy(btn, true, 'Preparing…');
try {
// clear any half-finished setup from an earlier attempt
const { data: list } = await supabaseClient.auth.mfa.listFactors();
for (const f of ((list && list.all) || []).filter(x => x.status !== 'verified')) {
await supabaseClient.auth.mfa.unenroll({ factorId: f.id });
}
const { data, error } = await supabaseClient.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'Authenticator app' });
if (error) throw error;
pendingFactorId = data.id;
document.getElementById('mfa-qr').src = data.totp.qr_code;
document.getElementById('mfa-secret').textContent = data.totp.secret;
el.enroll.hidden = false;
btn.hidden = true;
document.getElementById('mfa-enroll-code').focus();
} catch (err) {
mfaMsg(friendlyError(err), 'error');
}
setBusy(btn, false, 'Turn On Two-Step Verification');
});

document.getElementById('mfa-verify-btn').addEventListener('click', async () => {
const btn = document.getElementById('mfa-verify-btn');
const code = document.getElementById('mfa-enroll-code').value.replace(/\s/g, '');
mfaMsg('');
if (!/^\d{6}$/.test(code)) { fieldError('mfa-enroll-code', 'Enter the 6-digit code shown in your app.'); return; }
fieldError('mfa-enroll-code', '');
setBusy(btn, true, 'Verifying…');
try {
const { error } = await supabaseClient.auth.mfa.challengeAndVerify({ factorId: pendingFactorId, code });
if (error) throw error;
pendingFactorId = null;
document.getElementById('mfa-enroll-code').value = '';
await refreshMfa();
mfaMsg('Two-step verification is now on.', 'success');
} catch (err) {
mfaMsg(friendlyError(err), 'error');
}
setBusy(btn, false, 'Verify and Turn On');
});

document.getElementById('mfa-cancel-btn').addEventListener('click', async () => {
if (pendingFactorId) { await supabaseClient.auth.mfa.unenroll({ factorId: pendingFactorId }); pendingFactorId = null; }
mfaMsg('');
await refreshMfa();
});

document.getElementById('mfa-disable-btn').addEventListener('click', async () => {
const btn = document.getElementById('mfa-disable-btn');
if (!disableArmed) {
disableArmed = true;
btn.textContent = 'Click again to confirm turning it off';
setTimeout(() => { disableArmed = false; if (!btn.disabled) btn.textContent = 'Turn Off Two-Step Verification'; }, 6000);
return;
}
disableArmed = false;
setBusy(btn, true, 'Turning off…');
try {
const factor = await hcmAuth.verifiedFactor(supabaseClient);
if (factor) {
const { error } = await supabaseClient.auth.mfa.unenroll({ factorId: factor.id });
if (error) throw error;
}
await refreshMfa();
mfaMsg('Two-step verification is off.', 'success');
} catch (err) {
mfaMsg(friendlyError(err), 'error');
}
setBusy(btn, false, 'Turn Off Two-Step Verification');
});

init().then(() => { if (currentClient && !STAFF_VIEW) { refreshMfa(); loadNotifPrefs(); loadPasskeys(); loadBanks(); maybeAutoTour(); } });

// =====================================================================
// Tabs: Overview / P&L / Cash / Reports / Billing / Documents / Security
// Everything below renders with DOM methods and textContent only.
// =====================================================================
const TABS = ['start', 'overview', 'questions', 'pnl', 'cash', 'ledgers', 'sales', 'customers', 'receipts', 'people', 'reports', 'billing', 'documents', 'security'];
function showTab(name) {
if (name && !TABS.includes(name)) return; // e.g. the skip link
if (STAFF_VIEW && name === 'security') name = 'overview'; // security settings belong to the client's own login
if (!name) name = 'overview';
document.querySelectorAll('.tab-panel').forEach(p => { p.hidden = p.dataset.tab !== name; });
document.querySelectorAll('.portal-nav a').forEach(a => {
const on = a.getAttribute('href') === '#' + name;
a.classList.toggle('active', on);
if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
});
if (name === 'cash') renderCashChart();
if (name === 'customers' && window.loadCustomers && currentClient) window.loadCustomers(); // fresh: Job Costing and Sales edit the same list
const on = document.querySelector('.portal-nav a.active');
if (on) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
navFade();
}
// Fade the edge of the tab bar when more tabs are hidden off-screen (phones).
function navFade() {
const n = document.querySelector('.portal-nav');
if (!n) return;
n.classList.toggle('more-left', n.scrollLeft > 4);
n.classList.toggle('more-right', n.scrollLeft + n.clientWidth < n.scrollWidth - 4);
}
document.querySelector('.portal-nav').addEventListener('scroll', navFade, { passive: true });
window.addEventListener('resize', navFade);
window.addEventListener('hashchange', () => { showTab(location.hash.slice(1)); window.scrollTo(0, 0); });

const money = (n, opts) => {
if (n == null || isNaN(n)) return '—';
const v = Number(n), neg = v < 0, abs = Math.abs(v);
const s = '$' + abs.toLocaleString(undefined, { minimumFractionDigits: (opts && opts.cents) ? 2 : 0, maximumFractionDigits: (opts && opts.cents) ? 2 : 0 });
return neg ? `(${s})` : s;
};
const pctTxt = (n) => (n == null || isNaN(n)) ? '—' : `${(Number(n) * 100).toFixed(1)}%`;
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const safeUrl = (u) => (typeof u === 'string' && /^https:\/\//i.test(u)) ? u : null;

function statCards(containerId, cards) {
const box = document.getElementById(containerId);
box.textContent = '';
cards.forEach(([label, value, sub]) => {
const c = el('div', 'kpi-card');
c.append(el('div', 'label', label), el('div', 'value', value));
if (sub) c.append(el('div', 'sub', sub));
box.appendChild(c);
});
}

// ---------- P&L ----------
let pnlMonths = 6;
function pnlLine(rows) {
let rev = 0, exp = 0, ni = 0, gp = 0, gpKnown = true;
rows.forEach(r => {
const rv = Number(r.revenue_mtd) || 0;
rev += rv; exp += Number(r.expenses_mtd) || 0; ni += Number(r.net_income_mtd) || 0;
if (r.gross_margin == null) gpKnown = false; else gp += Number(r.gross_margin) * rv;
});
const cogs = gpKnown ? rev - gp : null;
return { rev, cogs, gp: gpKnown ? gp : null, opex: gpKnown ? exp - cogs : null, ni, gm: (gpKnown && rev) ? gp / rev : null, nm: rev ? ni / rev : null };
}
function renderPnl() {
const table = document.getElementById('pnl-table'), empty = document.getElementById('pnl-empty');
table.textContent = '';
if (!kpiHistory.length) { table.hidden = true; empty.hidden = false; return; }
const months = kpiHistory.slice(-pnlMonths);
const latest = kpiHistory[kpiHistory.length - 1];
const yr = new Date(latest.period_end).getUTCFullYear();
const ytd = kpiHistory.filter(r => new Date(r.period_end).getUTCFullYear() === yr);
const cols = months.map(r => ({ label: fmtDate(r.period_end, { month: 'short', year: '2-digit' }), v: pnlLine([r]) }));
cols.push({ label: `YTD ${yr}`, v: pnlLine(ytd), ytd: true });
const spec = [
['Revenue', 'rev', ''], ['Cost of sales', 'cogs', 'cost'], ['Gross profit', 'gp', 'sub'],
['Operating expenses', 'opex', 'cost'], ['Net income', 'ni', 'total'],
['Gross margin', 'gm', 'pct'], ['Net margin', 'nm', 'pct'],
];
const thead = el('thead'), hr = el('tr');
hr.appendChild(el('th', null, ''));
cols.forEach(c => { const th = el('th', c.ytd ? 'ytd' : null, c.label); th.scope = 'col'; hr.appendChild(th); });
thead.appendChild(hr);
const tbody = el('tbody');
spec.forEach(([label, key, kind]) => {
const tr = el('tr', kind ? 'row-' + kind : null);
const th = el('th', null, label); th.scope = 'row'; tr.appendChild(th);
cols.forEach(c => {
const raw = c.v[key];
const val = kind === 'pct' ? pctTxt(raw) : money(kind === 'cost' && raw != null ? -raw : raw);
const td = el('td', (c.ytd ? 'ytd ' : '') + ((raw != null && kind !== 'cost' && raw < 0) ? 'neg' : ''), val);
tr.appendChild(td);
});
tbody.appendChild(tr);
});
table.append(thead, tbody);
table.hidden = false; empty.hidden = true;
}
document.querySelectorAll('.pnl-range').forEach(b => b.addEventListener('click', () => {
document.querySelectorAll('.pnl-range').forEach(x => x.classList.remove('active'));
b.classList.add('active'); pnlMonths = Number(b.dataset.months) || 6; renderPnl();
}));

// ---------- Cash ----------
let cashChart = null;
function renderCashStats() {
const empty = document.getElementById('cash-empty'), table = document.getElementById('cash-table');
table.textContent = '';
if (!kpiHistory.length) { statCards('cash-stats', []); empty.hidden = false; return; }
const latest = kpiHistory[kpiHistory.length - 1];
const recent = kpiHistory.slice(-3).map(r => Number(r.expenses_mtd)).filter(v => v > 0);
const avg = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : 0;
const cash = latest.cash == null ? null : Number(latest.cash);
const ar = latest.accounts_receivable == null ? null : Number(latest.accounts_receivable);
const ap = latest.accounts_payable == null ? null : Number(latest.accounts_payable);
const wc = (cash != null && ar != null && ap != null) ? cash + ar - ap : null;
statCards('cash-stats', [
['Cash', money(cash, { cents: true }), `As of ${fmtDate(latest.period_end, { month: 'short', day: 'numeric', year: 'numeric' })}`],
['Accounts receivable', money(ar, { cents: true }), 'Owed to you'],
['Accounts payable', money(ap, { cents: true }), 'You owe'],
['Working capital', money(wc, { cents: true }), 'Cash + receivables − payables'],
['Cash runway', (cash != null && avg) ? `${(cash / avg).toFixed(1)} mo` : '—', 'At avg monthly expenses (3 mo)'],
]);
const rows = kpiHistory.slice(-12);
const thead = el('thead'), hr = el('tr');
['Month', 'Cash', 'Change', 'Net income', 'Receivables', 'Payables'].forEach((h, i) => { const th = el('th', null, h); th.scope = 'col'; hr.appendChild(th); });
thead.appendChild(hr);
const tbody = el('tbody');
rows.slice().reverse().forEach(r => {
const idx = kpiHistory.indexOf(r), prev = idx > 0 ? kpiHistory[idx - 1] : null;
const chg = (prev && r.cash != null && prev.cash != null) ? Number(r.cash) - Number(prev.cash) : null;
const tr = el('tr');
const th = el('th', null, fmtDate(r.period_end, { month: 'short', year: 'numeric' })); th.scope = 'row'; tr.appendChild(th);
[[r.cash], [chg, true], [r.net_income_mtd, true], [r.accounts_receivable], [r.accounts_payable]].forEach(([v, signed]) => {
const n = v == null ? null : Number(v);
tr.appendChild(el('td', (signed && n != null) ? (n < 0 ? 'neg' : 'pos') : null, (signed && n != null && n > 0 ? '+' : '') + money(n)));
});
tbody.appendChild(tr);
});
table.append(thead, tbody);
empty.hidden = true;
}
function renderCashChart() {
const rows = kpiHistory.slice(-13);
if (rows.length < 1 || !window.Chart) return;
const labels = rows.map(r => fmtDate(r.period_end, { month: 'short', year: '2-digit' }));
const cash = rows.map(r => r.cash == null ? null : Number(r.cash));
const change = rows.map((r, i) => {
const idx = kpiHistory.indexOf(r), prev = idx > 0 ? kpiHistory[idx - 1] : null;
return (prev && r.cash != null && prev.cash != null) ? Number(r.cash) - Number(prev.cash) : null;
});
if (cashChart) cashChart.destroy();
const fmtAxis = (v) => `${Number(v) < 0 ? '-' : ''}$${Math.abs(Number(v)).toLocaleString()}`;
cashChart = new Chart(document.getElementById('cash-chart').getContext('2d'), {
data: { labels, datasets: [
{ type: 'line', label: 'Cash balance', data: cash, borderColor: '#D4AF37', backgroundColor: 'rgba(212,175,55,0.12)', fill: true, tension: 0.25, pointRadius: 3, pointBackgroundColor: '#D4AF37', order: 1 },
{ type: 'bar', label: 'Change in cash', data: change, backgroundColor: change.map(v => (v != null && v < 0) ? 'rgba(224,122,95,0.75)' : 'rgba(111,211,164,0.6)'), maxBarThickness: 36, order: 2 },
] },
options: {
responsive: true, maintainAspectRatio: false,
plugins: { legend: { labels: { color: '#A9B3C2', boxWidth: 12 } }, tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${money(c.parsed.y, { cents: true })}` } } },
scales: {
x: { ticks: { color: '#A9B3C2' }, grid: { display: false } },
y: { ticks: { color: '#A9B3C2', callback: fmtAxis }, grid: { color: (c) => c.tick && c.tick.value === 0 ? 'rgba(244,240,230,0.45)' : 'rgba(244,240,230,0.06)' } },
},
},
});
}

// ---------- Reports (deliverables we've shared) ----------
async function signedOpen(path, link) {
const label = link.textContent;
link.textContent = 'Opening…';
const { data, error } = await supabaseClient.storage.from(DOCS_BUCKET).createSignedUrl(String(path).trim(), 60);
link.textContent = label;
if (error || !data) { link.textContent = 'Error — try again'; console.error(error); return; }
window.open(data.signedUrl, '_blank', 'noopener');
}
async function loadReports() {
const box = document.getElementById('report-list');
const { data, error } = await supabaseClient
.from('documents').select('*')
.eq('client_id', currentClient.id).eq('direction', 'firm_deliverable').eq('visibility', 'client') // staff previewing see only what the client sees
.order('uploaded_at', { ascending: false });
box.textContent = '';
if (error || !data || !data.length) { box.appendChild(el('p', 'empty-note panel-empty', 'No reports shared yet. Your monthly statements and analysis will appear here.')); return; }
const groups = {};
data.forEach(d => { const k = (d.category || 'Other').trim() || 'Other'; (groups[k] = groups[k] || []).push(d); });
Object.keys(groups).forEach(cat => {
const sec = el('div', 'report-group');
sec.appendChild(el('h3', 'report-cat', cat.replace(/\b\w/g, ch => ch.toUpperCase())));
const list = el('div', 'report-rows');
groups[cat].forEach(d => {
const row = el('div', 'report-row');
const meta = el('div', 'report-meta');
meta.append(el('span', 'report-name', d.filename || 'Document'), el('span', 'report-date', new Date(d.uploaded_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })));
const btn = el('a', 'btn-plain report-dl', 'Download'); btn.href = '#';
btn.addEventListener('click', (e) => { e.preventDefault(); if (d.storage_path) signedOpen(d.storage_path, btn); });
row.append(meta, btn);
list.appendChild(row);
});
sec.appendChild(list);
box.appendChild(sec);
});
}

// ---------- Billing ----------
async function loadBilling() {
const table = document.getElementById('billing-table'), empty = document.getElementById('billing-empty');
const { data, error } = await supabaseClient
.from('payments').select('*')
.eq('client_id', currentClient.id)
.in('status', ['open', 'paid', 'uncollectible']) // drafts and voided invoices never show to clients
.order('period_end', { ascending: false });
table.textContent = '';
if (error || !data || !data.length) { statCards('billing-stats', []); empty.hidden = false; return; }
const now = new Date();
const open = data.filter(p => p.status === 'open');
const openBal = open.reduce((a, p) => a + (Number(p.amount_due) || 0) - (Number(p.amount_paid) || 0), 0);
const yr = now.getFullYear();
const paidYtd = data.filter(p => p.status === 'paid' && new Date(p.period_end || p.created_at).getFullYear() === yr)
.reduce((a, p) => a + (Number(p.amount_paid) || Number(p.amount_due) || 0), 0);
const nextDue = open.map(p => p.due_date).filter(Boolean).sort()[0];
statCards('billing-stats', [
['Open balance', money(openBal, { cents: true }), open.length ? `${open.length} open invoice${open.length > 1 ? 's' : ''}` : 'All paid'],
['Next due', nextDue ? fmtDate(nextDue, { month: 'short', day: 'numeric', year: 'numeric' }) : '—', ''],
[`Paid in ${yr}`, money(paidYtd, { cents: true }), ''],
]);
const thead = el('thead'), hr = el('tr');
['Period', 'Amount', 'Paid', 'Due', 'Status', ''].forEach(h => { const th = el('th', null, h); th.scope = 'col'; hr.appendChild(th); });
thead.appendChild(hr);
const tbody = el('tbody');
data.forEach(p => {
const tr = el('tr');
const period = p.period_start && p.period_end
? `${fmtDate(p.period_start, { month: 'short', day: 'numeric' })} – ${fmtDate(p.period_end, { month: 'short', day: 'numeric', year: 'numeric' })}`
: fmtDate(p.created_at, { month: 'short', day: 'numeric', year: 'numeric' });
const th = el('th', null, period); th.scope = 'row'; tr.appendChild(th);
tr.appendChild(el('td', null, money(p.amount_due, { cents: true })));
tr.appendChild(el('td', null, money(p.amount_paid, { cents: true })));
tr.appendChild(el('td', null, p.due_date ? fmtDate(p.due_date, { month: 'short', day: 'numeric' }) : '—'));
const overdue = p.status === 'open' && p.due_date && new Date(p.due_date) < now;
const stTd = el('td');
stTd.appendChild(el('span', 'badge ' + (p.status === 'paid' ? 'paid' : (overdue ? 'overdue' : 'open')), p.status === 'paid' ? 'Paid' : (overdue ? 'Past Due' : (p.status === 'open' ? 'Due' : String(p.status || '')))));
tr.appendChild(stTd);
const act = el('td', 'bill-actions');
const pay = safeUrl(p.hosted_invoice_url), pdf = safeUrl(p.invoice_pdf_url);
if (p.status === 'open' && pay) { const a = el('a', 'btn bill-pay', 'Pay'); a.href = pay; a.target = '_blank'; a.rel = 'noopener'; act.appendChild(a); }
if (pdf) { const a = el('a', 'bill-pdf', 'PDF'); a.href = pdf; a.target = '_blank'; a.rel = 'noopener'; act.appendChild(a); }
tr.appendChild(act);
tbody.appendChild(tr);
});
table.append(thead, tbody);
empty.hidden = true;
}

// ---------- Needs your attention (Overview) ----------
// One list of everything waiting on the client: open questions, entries we sent back, and month-end
// close items marked "Needs you". Every row takes the client straight to the place that resolves it.
const attn = { questions: [], entries: [], close: [], w9: [] };
const ACTION_TAB = { people: 'people', ledgers: 'ledgers', documents: 'documents', questions: 'questions', billing: 'billing', reports: 'reports', start: 'start' };
function closeTarget(i) {
if (i.action && ACTION_TAB[i.action]) return ACTION_TAB[i.action];
const t = (i.item || '') + ' ' + (i.detail || '');
if (/receipt|document|statement|upload|w-?9|1099|paperwork/i.test(t)) return 'documents';
if (/question|answer/i.test(t)) return 'questions';
if (/cash|check|entr|ledger|job/i.test(t)) return 'ledgers';
if (/invoice|bill|payment due/i.test(t)) return 'billing';
return null;
}
const entryLabel = (r) => [LED_KINDS[r.kind] ? LED_KINDS[r.kind].title : 'Entry', r.party || r.memo, money(r.amount, { cents: true }), fmtDate(r.entry_date, { month: 'short', day: 'numeric' })].filter(Boolean).join(' · ');
const TARGET_CTA = { people: 'Open People', documents: 'Upload', ledgers: 'Open ledgers', questions: 'Answer', billing: 'View billing', reports: 'View reports', start: 'Continue setup' };
function goTab(tab) { if (location.hash === '#' + tab) { showTab(tab); window.scrollTo(0, 0); } else location.hash = '#' + tab; }

function renderAttention() {
const rows = [];
attn.entries.forEach(r => rows.push({ tag: 'Entry', title: entryLabel(r), sub: r.hcm_note ? 'JC Hansen Capital: ' + r.hcm_note : 'We need a detail on this entry.', cta: 'Fix entry', go: () => fixEntry(r.id) }));
attn.questions.forEach(q => rows.push({ tag: 'Question', title: q.title, sub: ((q.messages || []).filter(m => m.from === 'hcm').slice(-1)[0] || {}).text || '', cta: 'Answer', go: () => goTab('questions') }));
attn.w9.forEach(p => rows.push({ tag: 'W-9', title: `Get a W-9 from ${p.display_name}`, sub: 'Needed before year-end 1099s. Upload it on the People tab, or tell us how to reach them.', cta: 'Open People', go: () => goTab('people') }));
attn.close.forEach(i => { const t = closeTarget(i); if (t === 'questions' && attn.questions.length) return; // the questions are already listed
rows.push({ tag: fmtDate(i.period_end, { month: 'short' }) + ' close', title: i.item, sub: i.detail || '', cta: t ? (TARGET_CTA[t] || 'Open') : null, go: t ? () => goTab(t) : null }); });
const banner = document.getElementById('q-banner');
banner.hidden = !rows.length;
if (!rows.length) return;
document.getElementById('q-banner-title').textContent = rows.length === 1 ? 'We need one thing from you' : `We need ${rows.length} things from you`;
const list = document.getElementById('attn-list');
list.textContent = '';
rows.forEach(r => {
const li = el('li');
const inner = el(r.go ? 'button' : 'div', 'attn-row');
if (r.go) { inner.type = 'button'; inner.addEventListener('click', r.go); }
inner.appendChild(el('span', 'attn-tag', r.tag));
const txt = el('span', 'attn-txt');
txt.appendChild(el('span', 'attn-title', r.title));
if (r.sub) txt.appendChild(el('span', 'attn-sub', r.sub));
inner.appendChild(txt);
if (r.cta) inner.appendChild(el('span', 'attn-cta', r.cta + ' \u2192'));
li.appendChild(inner);
list.appendChild(li);
});
}

// Entries we sent back, shown at the top of the Questions tab with a quick reply and a link to fix the entry.
function renderSentBack(rows) {
const box = document.getElementById('sb-list');
box.textContent = '';
box.hidden = !rows.length;
if (!rows.length) return;
const wrap = el('div', 'q-group');
wrap.appendChild(el('h3', 'q-group-title', `Entries we sent back (${rows.length})`));
rows.forEach(r => {
const card = el('article', 'q-card open');
const head = el('div', 'q-head');
head.appendChild(el('span', 'q-ref', LED_KINDS[r.kind] ? LED_KINDS[r.kind].title : 'Entry'));
const t = el('div', 'q-title-wrap');
t.appendChild(el('h4', 'q-title', r.party || r.memo || 'Entry'));
t.appendChild(el('p', 'q-meta', [r.category, fmtDate(r.entry_date, { month: 'short', day: 'numeric', year: 'numeric' }), money(r.amount, { cents: true }), r.memo && r.party ? r.memo : null].filter(Boolean).join(' · ')));
head.appendChild(t);
head.appendChild(el('span', 'badge overdue', 'Needs info'));
card.appendChild(head);
const thread = el('div', 'q-thread');
if (r.hcm_note) { const b = el('div', 'q-msg hcm'); b.appendChild(el('span', 'q-who', 'JC Hansen Capital')); b.appendChild(el('p', null, r.hcm_note)); thread.appendChild(b); }
if (r.client_note) { const b = el('div', 'q-msg me'); b.appendChild(el('span', 'q-who', 'You (earlier)')); b.appendChild(el('p', null, r.client_note)); thread.appendChild(b); }
card.appendChild(thread);
if (!STAFF_VIEW) {
const form = el('form', 'q-form');
const ta = el('textarea'); ta.rows = 2; ta.maxLength = 1000; ta.placeholder = 'Answer here, or fix the entry itself…';
ta.setAttribute('aria-label', 'Your reply about ' + entryLabel(r));
const msg = el('div', 'form-alert'); msg.setAttribute('role', 'status'); msg.setAttribute('aria-live', 'polite');
const send = el('button', 'btn btn-sm', 'Send reply'); send.type = 'submit';
const fix = el('button', 'btn-plain', 'Fix the entry'); fix.type = 'button';
fix.addEventListener('click', () => fixEntry(r.id));
const acts = el('div', 'q-acts'); acts.append(send, fix);
form.append(ta, acts, msg);
form.addEventListener('submit', async e => {
e.preventDefault();
const text = ta.value.trim();
if (!text) { msg.className = 'form-alert error'; msg.textContent = 'Write your reply, or use Fix the entry.'; return; }
send.disabled = true; msg.className = 'form-alert'; msg.textContent = '';
const { error } = await supabaseClient.from('ledger_entries').update({ client_note: text, status: 'submitted' }).eq('id', r.id);
send.disabled = false;
if (error) { msg.className = 'form-alert error'; msg.textContent = 'Could not send. Please try again.'; return; }
await Promise.all([loadQuestions(), loadLedgers()]);
});
card.appendChild(form);
}
wrap.appendChild(card);
});
box.appendChild(wrap);
}

// Open a sent-back entry's edit form on the Ledgers tab.
async function fixEntry(id) {
if (!ledEntries.some(x => x.id === id)) await loadLedgers();
const r = ledEntries.find(x => x.id === id);
if (!r) { goTab('ledgers'); return; }
goTab('ledgers');
setTimeout(() => {
ledView = r.kind; renderLedgers();
if (!STAFF_VIEW) openLedForm(r.kind, r);
const target = STAFF_VIEW ? document.getElementById('led-view') : document.getElementById('led-form');
target.scrollIntoView({ behavior: 'smooth', block: 'start' });
}, 60);
}

// ---------- Questions from JC Hansen Capital (review items) ----------
// JC Hansen Capital asks; the client answers here. Rows are readable only by this client (RLS); replies go through
// review_item_reply. Rendered with textContent only.
async function loadQuestions() {
const list = document.getElementById('q-list'), empty = document.getElementById('q-empty');
const [qRes, eRes] = await Promise.all([
supabaseClient.from('review_items')
.select('id, ref_no, category, item_date, amount, title, current_treatment, messages, status, resolution, resolved_at')
.eq('client_id', currentClient.id).eq('visible_to_client', true).order('ref_no', { ascending: false }),
supabaseClient.from('ledger_entries').select('*').eq('client_id', currentClient.id).eq('status', 'needs_info')
.order('entry_date', { ascending: false }).limit(200),
]);
const items = qRes.error ? [] : (qRes.data || []);
const sentBack = eRes.error ? [] : (eRes.data || []);
const waiting = items.filter(i => i.status === 'open');
attn.questions = waiting; attn.entries = sentBack;
const nav = document.getElementById('nav-questions'), count = document.getElementById('nav-q-count');
nav.hidden = !items.length && !sentBack.length;
const n = waiting.length + sentBack.length;
count.hidden = !n; count.textContent = n ? String(n) : '';
navFade();
renderSentBack(sentBack);
renderAttention();
list.textContent = '';
empty.hidden = items.some(i => i.status !== 'resolved') || sentBack.length > 0;
const ref = n => 'R-' + String(n).padStart(3, '0');
const order = { open: 0, answered: 1, resolved: 2 };
const groups = [['open', 'Waiting on your answer'], ['answered', 'Answered, with JC Hansen Capital'], ['resolved', 'Resolved']];
for (const [st, label] of groups) {
  const rows = items.filter(i => i.status === st).sort((a, b) => order[a.status] - order[b.status] || b.ref_no - a.ref_no);
  if (!rows.length) continue;
  const wrap = st === 'resolved' ? el('details', 'q-group') : el('div', 'q-group');
  const h = el(st === 'resolved' ? 'summary' : 'h3', 'q-group-title', `${label} (${rows.length})`);
  wrap.appendChild(h);
  rows.forEach(i => {
    const card = el('article', 'q-card ' + st);
    const head = el('div', 'q-head');
    head.appendChild(el('span', 'q-ref', ref(i.ref_no)));
    const t = el('div', 'q-title-wrap');
    t.appendChild(el('h4', 'q-title', i.title));
    const meta = [i.category, i.item_date && fmtDate(i.item_date, { month: 'short', day: 'numeric', year: 'numeric' }), i.amount != null && money(i.amount, { cents: true })].filter(Boolean).join(' · ');
    if (meta) t.appendChild(el('p', 'q-meta', meta));
    head.appendChild(t);
    head.appendChild(el('span', 'badge ' + (st === 'open' ? 'open' : st === 'answered' ? 'paid' : 'muted'), st === 'open' ? 'Needs your answer' : st === 'answered' ? 'Sent' : 'Resolved'));
    card.appendChild(head);
    if (i.current_treatment) { const p = el('p', 'q-treat'); p.appendChild(el('b', null, 'How it’s booked for now: ')); p.appendChild(document.createTextNode(i.current_treatment)); card.appendChild(p); }
    const thread = el('div', 'q-thread');
    (i.messages || []).forEach(m => {
      const b = el('div', 'q-msg ' + (m.from === 'client' ? 'me' : 'hcm'));
      b.appendChild(el('span', 'q-who', (m.from === 'client' ? 'You' : 'JC Hansen Capital') + ' · ' + new Date(m.at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })));
      b.appendChild(el('p', null, m.text));
      thread.appendChild(b);
    });
    card.appendChild(thread);
    if (st === 'resolved') {
      if (i.resolution) { const p = el('p', 'q-res'); p.appendChild(el('b', null, 'How we handled it: ')); p.appendChild(document.createTextNode(i.resolution)); card.appendChild(p); }
    } else if (!STAFF_VIEW) {
      const form = el('form', 'q-form');
      const ta = el('textarea'); ta.rows = 2; ta.maxLength = 4000; ta.required = true;
      ta.placeholder = st === 'open' ? 'Type your answer…' : 'Add more detail (optional)…';
      ta.setAttribute('aria-label', 'Your answer to ' + ref(i.ref_no));
      const msg = el('div', 'form-alert'); msg.setAttribute('role', 'status'); msg.setAttribute('aria-live', 'polite');
      const btn = el('button', 'btn btn-sm', st === 'open' ? 'Send answer' : 'Send');
      btn.type = 'submit';
      form.append(ta, btn, msg);
      form.addEventListener('submit', async e => {
        e.preventDefault();
        const text = ta.value.trim();
        if (!text) { msg.className = 'form-alert error'; msg.textContent = 'Write your answer first.'; return; }
        btn.disabled = true; msg.className = 'form-alert'; msg.textContent = '';
        const { error: err } = await supabaseClient.rpc('review_item_reply', { p_item: i.id, p_text: text });
        btn.disabled = false;
        if (err) { msg.className = 'form-alert error'; msg.textContent = 'Could not send. Please try again.'; return; }
        await loadQuestions();
      });
      card.appendChild(form);
    }
    wrap.appendChild(card);
  });
  list.appendChild(wrap);
}
}

// ---------- Analyst note, month-end checklist, deadlines ----------
// Rows are written by JC Hansen Capital in Supabase; clients can only read their own (RLS). Rendered with textContent only.
async function loadExtras() {
const cid = currentClient.id;
const [noteRes, checkRes, dueRes] = await Promise.all([
supabaseClient.from('analyst_notes').select('period_end, note').eq('client_id', cid).order('period_end', { ascending: false }).order('created_at', { ascending: false }).limit(1),
supabaseClient.from('close_checklist').select('*').eq('client_id', cid).order('period_end', { ascending: false }).order('sort_order', { ascending: true }).limit(40),
supabaseClient.from('client_deadlines').select('title, due_date, detail, done').eq('client_id', cid).eq('done', false).order('due_date', { ascending: true }).limit(6),
]);

const note = !noteRes.error && noteRes.data && noteRes.data[0];
if (note && note.note) {
document.getElementById('note-period').textContent = fmtDate(note.period_end, { month: 'long', year: 'numeric' });
document.getElementById('note-body').textContent = note.note;
document.getElementById('note-panel').hidden = false;
}

const items = (!checkRes.error && checkRes.data) || [];
attn.close = items.filter(i => !i.done && i.needs_client); // any month, so an earlier month's request isn't lost
if (items.length) {
const period = items[0].period_end;
const cur = items.filter(i => i.period_end === period);
const done = cur.filter(i => i.done).length;
document.getElementById('close-title').textContent = `${fmtDate(period, { month: 'long' })} close`;
document.getElementById('close-fill').style.width = `${Math.round(done / cur.length * 100)}%`;
document.getElementById('close-count').textContent = `${done} of ${cur.length} complete`;
const list = document.getElementById('close-list');
list.textContent = '';
cur.forEach(i => {
const li = el('li', i.done ? 'done' : (i.needs_client ? 'needs-you' : 'pending'));
const target = !i.done && i.needs_client ? closeTarget(i) : null;
const row = target ? el('button', 'ck-link') : li;
if (target) { row.type = 'button'; row.addEventListener('click', () => goTab(target)); }
row.appendChild(el('span', 'ck', i.done ? '\u2713' : (i.needs_client ? '!' : '\u25CB')));
const txt = el('span', 'ck-txt');
txt.appendChild(el('span', null, i.item));
if (!i.done && i.needs_client && i.detail) txt.appendChild(el('span', 'ck-detail', i.detail));
row.appendChild(txt);
if (!i.done && i.needs_client) row.appendChild(el('span', 'ck-tag', target ? 'Needs you \u2192' : 'Needs you'));
if (target) li.appendChild(row);
list.appendChild(li);
});
document.getElementById('close-card').hidden = false;
}
renderAttention();

const dues = (!dueRes.error && dueRes.data) || [];
if (dues.length) {
const list = document.getElementById('deadline-list');
list.textContent = '';
const today = new Date(); today.setHours(0, 0, 0, 0);
dues.forEach(d => {
const li = el('li', null);
const due = new Date(d.due_date + 'T00:00:00');
const days = Math.round((due - today) / 86400000);
const when = el('span', 'dl-date ' + (days < 0 ? 'late' : (days <= 14 ? 'soon' : '')), fmtDate(d.due_date, { month: 'short', day: 'numeric' }));
const what = el('span', 'dl-what');
what.appendChild(el('span', 'dl-title', d.title));
if (d.detail) what.appendChild(el('span', 'dl-detail', d.detail));
what.appendChild(el('span', 'dl-days', days < 0 ? `${-days} day${days === -1 ? '' : 's'} past due` : (days === 0 ? 'Today' : `In ${days} day${days === 1 ? '' : 's'}`)));
li.append(when, what);
list.appendChild(li);
});
document.getElementById('deadline-card').hidden = false;
}
}

// ---------- Cash-flow Sankey (Cash tab) ----------
// Rows come from public.cash_flow_lines: direction 'in' | 'out', category, optional subcategory, amount (>= 0).
let flowRows = [];
const FLOW_IN = '#6FA8C9', FLOW_CASH = '#D4AF37', FLOW_KEEP = '#6FD3A4', FLOW_DRAW = '#EE9273';
const FLOW_OUT = ['#E6C55A', '#8FB3E0', '#B79CE6', '#E0A16F', '#7FC7C0', '#C9B06B', '#D98FA8', '#9FB86A', '#A9B3C2'];

async function loadFlows() {
const { data, error } = await supabaseClient
.from('cash_flow_lines').select('period_end, direction, category, subcategory, amount, sort_order')
.eq('client_id', currentClient.id).order('period_end', { ascending: false }).order('sort_order', { ascending: true }).limit(2000);
if (error || !data || !data.length) return; // panel stays hidden
flowRows = data;
const periods = [...new Set(data.map(r => r.period_end))];
const sel = document.getElementById('flow-month');
sel.textContent = '';
periods.forEach(p => { const o = el('option', null, fmtDate(p, { month: 'long', year: 'numeric' })); o.value = p; sel.appendChild(o); });
sel.addEventListener('change', () => renderFlow(sel.value));
document.getElementById('flow-panel').hidden = false;
renderFlow(periods[0]);
}

function renderFlow(period) {
const rows = flowRows.filter(r => r.period_end === period && Number(r.amount) > 0);
const box = document.getElementById('flow-chart');
box.textContent = '';
const sum = (arr) => arr.reduce((a, r) => a + Number(r.amount), 0);
const group = (arr, key) => { const m = new Map(); arr.forEach(r => { const k = (r[key] || '').trim(); if (!k) return; m.set(k, (m.get(k) || 0) + Number(r.amount)); }); return [...m].map(([name, value]) => ({ name, value })); };

const ins = group(rows.filter(r => r.direction === 'in'), 'category').sort((a, b) => b.value - a.value);
const outs = group(rows.filter(r => r.direction === 'out'), 'category').sort((a, b) => b.value - a.value);
const totIn = sum(rows.filter(r => r.direction === 'in')), totOut = sum(rows.filter(r => r.direction === 'out'));
if (totOut > totIn + 0.005) ins.push({ name: 'From cash on hand', value: totOut - totIn, draw: true });
if (totIn > totOut + 0.005) outs.push({ name: 'Added to cash', value: totIn - totOut, keep: true });
const total = Math.max(totIn, totOut);
if (!total) { box.appendChild(el('p', 'empty-note panel-empty', 'No cash activity recorded for this month.')); return; }

// Optional 4th column: subcategories of each outflow category
const subs = [];
outs.forEach((o, i) => {
o.color = o.keep ? FLOW_KEEP : FLOW_OUT[i % FLOW_OUT.length];
if (o.keep) return;
const parts = group(rows.filter(r => r.direction === 'out' && (r.category || '').trim() === o.name), 'subcategory');
if (parts.length) {
const covered = parts.reduce((a, p) => a + p.value, 0);
if (o.value - covered > 0.005) parts.push({ name: 'Other', value: o.value - covered });
parts.sort((a, b) => b.value - a.value).forEach(p => subs.push({ ...p, parent: o, color: o.color }));
}
});
const cols = subs.length ? 4 : 3;

// Layout (viewBox units)
const W = 1000, PAD_T = 10, NODE_W = 14, GAP = 14, SLOT = 42; // SLOT: room for a two-line label
const xs = cols === 4 ? [0, 300, 590, 986] : [0, 430, 986];
const k = 300 / total; // the busiest column is ~300 units of flow; small items get label room via SLOT
const place = (nodes, x) => { let y = 0; nodes.forEach(n => { n.x = x; n.h = Math.max(2, n.value * k); n.y = y; y += Math.max(n.h, SLOT) + GAP; }); return y - GAP; };
const hIn = place(ins, xs[0]), hOut = place(outs, xs[2]), hSub = subs.length ? place(subs, xs[3]) : 0;
const cash = { name: 'Cash in', value: total, x: xs[1], h: total * k };
const H = Math.max(hIn, hOut, hSub, cash.h) + PAD_T * 2;
const centre = (nodes, h) => { const off = (H - h) / 2; nodes.forEach(n => n.y += off); };
centre(ins, hIn); centre(outs, hOut); if (subs.length) centre(subs, hSub);
cash.y = (H - cash.h) / 2;

const NS = 'http://www.w3.org/2000/svg';
const svg = document.createElementNS(NS, 'svg');
svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('width', '100%'); svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
svg.setAttribute('aria-hidden', 'true');
const mk = (tag, attrs) => { const e = document.createElementNS(NS, tag); Object.entries(attrs).forEach(([a, v]) => e.setAttribute(a, String(v))); return e; };
const link = (x0, y0, x1, y1, h, color) => {
const xm = (x0 + x1) / 2;
const d = `M${x0},${y0} C${xm},${y0} ${xm},${y1} ${x1},${y1} L${x1},${y1 + h} C${xm},${y1 + h} ${xm},${y0 + h} ${x0},${y0 + h} Z`;
svg.appendChild(mk('path', { d, fill: color, 'fill-opacity': 0.28 }));
};
// links: inflows -> cash
let cy = cash.y;
ins.forEach(n => { const c = n.draw ? FLOW_DRAW : FLOW_IN; link(n.x + NODE_W, n.y, cash.x, cy, n.h, c); cy += n.h; });
// cash -> outflows
cy = cash.y;
outs.forEach(n => { link(cash.x + NODE_W, cy, n.x, n.y, n.h, n.color); cy += n.h; });
// outflow category -> subcategories
const offs = new Map();
subs.forEach(sn => { const p = sn.parent; const o = offs.get(p) || 0; link(p.x + NODE_W, p.y + o, sn.x, sn.y, sn.h, sn.color); offs.set(p, o + sn.h); });

// nodes + labels
const label = (n, side, color) => {
svg.appendChild(mk('rect', { x: n.x, y: n.y, width: NODE_W, height: n.h, rx: 2, fill: color }));
const tx = side === 'left' ? n.x - 10 : n.x + NODE_W + 10;
const anchor = side === 'left' ? 'end' : 'start';
const mid = n.y + n.h / 2;
const t1 = mk('text', { x: tx, y: mid - 3, 'text-anchor': anchor, class: 'flow-name' }); t1.textContent = n.name;
const t2 = mk('text', { x: tx, y: mid + 15, 'text-anchor': anchor, class: 'flow-amt' }); t2.textContent = money(n.value, { cents: true });
svg.append(t1, t2);
};
ins.forEach(n => label(n, 'right', n.draw ? FLOW_DRAW : FLOW_IN));
label(cash, 'right', FLOW_CASH);
outs.forEach(n => label(n, 'left', n.color));
subs.forEach(n => label(n, 'left', n.color));
box.appendChild(svg);

// accessible text summary
const top = outs.filter(o => !o.keep).slice(0, 3).map(o => `${o.name} ${money(o.value)}`).join(', ');
const net = totIn - totOut;
document.getElementById('flow-summary').textContent =
`${fmtDate(period, { month: 'long', year: 'numeric' })}: ${money(totIn)} came in and ${money(totOut)} went out` +
(top ? ` (largest: ${top})` : '') + `. Cash ${net >= 0 ? 'grew' : 'fell'} by ${money(Math.abs(net))}.`;
}

// =====================================================================
// Ledgers: Job Costing, Cash In, Cash Out, Checks In, Checks Out
// Clients submit; JC Hansen Capital posts. RLS blocks clients from posting, editing posted rows,
// writing JC Hansen Capital notes, or touching another client's data. Rendering uses textContent only.
// =====================================================================
const LED_KINDS = {
cash_in: { title: 'Cash In', party: 'Received from', check: false, dir: 'in' },
cash_out: { title: 'Cash Out', party: 'Paid to', check: false, dir: 'out' },
check_in: { title: 'Checks In', party: 'Received from', check: true, dir: 'in' },
check_out: { title: 'Checks Out', party: 'Paid to', check: true, dir: 'out' },
};
const CATS_IN = ['Customer payment', 'Deposit / retainer', 'Owner contribution', 'Loan', 'Refund', 'Other'];
const CATS_OUT = ['Materials & supplies', 'Subcontract labor', 'Wages / helpers', 'Fuel & vehicle', 'Equipment & tools', 'Rent & utilities', 'Insurance', 'Software & subscriptions', 'Taxes', 'Owner draw', 'Other'];
const LABOR_CATS = ['Subcontract labor', 'Wages / helpers'];
const MATERIAL_CATS = ['Materials & supplies'];
const MILE_RATE = 0.725; // IRS 2026 business standard mileage rate
let ledJobs = [], ledEntries = [], ledTime = [], ledView = 'jobs', ledEditId = null, jobEditId = null, openJobId = null;
let ledCustomers = [], jobMoney = [], jobsMode = null, openCustId = null, custEditId = null, jobInvoices = [], openDocs = [], salesCash = [];

const todayISO = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
const num = (v) => { const n = Number(String(v || '').replace(/[$,\s]/g, '')); return isFinite(n) ? n : NaN; };
const ledDate = (d) => fmtDate(d, { month: 'short', day: 'numeric', year: 'numeric' });
const jobName = (id) => { const j = ledJobs.find(x => x.id === id); return j ? j.name : ''; };
const dirOf = (kind) => LED_KINDS[kind].dir;
function statusBadge(st) {
const map = { submitted: ['open', 'Submitted'], needs_info: ['overdue', 'Needs info'], posted: ['paid', 'Posted'] };
const [c, t] = map[st] || ['open', st];
return el('span', 'badge ' + c, t);
}
function th(row, labels) { labels.forEach(([t, cls]) => { const h = el('th', cls || null, t); h.scope = 'col'; row.appendChild(h); }); }

async function loadLedgers() {
const cid = currentClient.id;
const [j, e, t, cu, jm, inv, od, sp] = await Promise.all([
supabaseClient.from('jobs').select('*').eq('client_id', cid).order('start_date', { ascending: false }).limit(3000),
supabaseClient.from('ledger_entries').select('*').eq('client_id', cid).order('entry_date', { ascending: false }).order('created_at', { ascending: false }).limit(3000),
supabaseClient.from('job_time').select('*').eq('client_id', cid).order('work_date', { ascending: false }).limit(5000),
supabaseClient.from('client_customers').select('*').eq('client_id', cid).order('name').limit(1000),
supabaseClient.rpc('client_job_money', { p_client: cid }),
supabaseClient.from('sales_docs').select('id, number, status, issue_date, due_date, total, amount_paid, amount_refunded, job_id').eq('client_id', cid).eq('kind', 'invoice').not('job_id', 'is', null).neq('status', 'void').limit(3000),
// open invoices and live estimates a payment could be for (Cash In / Checks In → "For invoice or estimate")
supabaseClient.from('sales_docs').select('id, number, kind, status, total, amount_paid, job_id, customer_id, issue_date').eq('client_id', cid)
.or('and(kind.eq.invoice,status.in.(open,partial)),and(kind.eq.estimate,status.in.(draft,sent,accepted))').order('issue_date', { ascending: false }).limit(1000),
// cash and checks recorded in Sales: shown read-only in Cash In / Checks In so nothing gets entered twice
supabaseClient.from('sales_payments').select('id, payment_date, amount, amount_refunded, method, reference, customer_id, sales_payment_apps(doc_id, sales_docs(number, job_id))').eq('client_id', cid).in('method', ['cash', 'check']).order('payment_date', { ascending: false }).limit(2000),
]);
ledJobs = (!j.error && j.data) || []; ledEntries = (!e.error && e.data) || []; ledTime = (!t.error && t.data) || [];
ledCustomers = (!cu.error && cu.data) || []; jobMoney = (!jm.error && jm.data) || []; jobInvoices = (!inv.error && inv.data) || []; openDocs = (!od.error && od.data) || [];
{ const linked = new Set(ledEntries.map(x => x.sales_payment_id).filter(Boolean));
  salesCash = ((!sp.error && sp.data) || []).filter(p => !linked.has(p.id)).map(p => {
    const apps = p.sales_payment_apps || [];
    return { id: 'sp-' + p.id, from_sales: true, kind: p.method === 'check' ? 'check_in' : 'cash_in', entry_date: p.payment_date, amount: Number(p.amount),
      party: (ledCustomers.find(c => c.id === p.customer_id) || {}).name || null, check_number: p.reference || null, category: 'Customer payment',
      job_id: (apps.find(a => a.sales_docs && a.sales_docs.job_id) || { sales_docs: {} }).sales_docs.job_id || null,
      memo: 'From Sales · ' + (apps.map(a => a.sales_docs && a.sales_docs.number).filter(Boolean).join(', ') || 'payment') + (Number(p.amount_refunded) ? ` · ${money(p.amount_refunded, { cents: true })} refunded` : ''),
      status: 'in_sales' };
  }); }
if (jobsMode === null) jobsMode = ledCustomers.length ? 'customers' : 'jobs';
renderLedgers();
}

function renderLedgers() {
document.querySelectorAll('.led-tab[data-led]').forEach(b => b.classList.toggle('active', b.dataset.led === ledView));
document.getElementById('jobs-view').hidden = ledView !== 'jobs';
document.getElementById('led-view').hidden = ledView === 'jobs';
if (ledView === 'jobs') renderJobs(); else renderLedger(ledView);
}
document.querySelectorAll('.led-tab[data-led]').forEach(b => b.addEventListener('click', () => {
ledView = b.dataset.led; closeLedForm(); renderLedgers();
}));

// ---------- one ledger (cash/check in/out) ----------
function renderLedger(kind) {
const meta = LED_KINDS[kind];
document.getElementById('led-title').textContent = meta.title;
const rows = [...ledEntries.filter(r => r.kind === kind), ...salesCash.filter(r => r.kind === kind)].sort((a, b) => String(b.entry_date).localeCompare(String(a.entry_date)));
const now = new Date(); const ym = todayISO().slice(0, 7); const yr = String(now.getFullYear());
const sumIf = (fn) => rows.filter(fn).reduce((a, r) => a + Number(r.amount), 0);
statCards('led-stats', [
['This month', money(sumIf(r => r.entry_date.slice(0, 7) === ym), { cents: true }), (n => `${n} ${n === 1 ? 'entry' : 'entries'}`)(rows.filter(r => r.entry_date.slice(0, 7) === ym).length)],
[`${yr} to date`, money(sumIf(r => r.entry_date.slice(0, 4) === yr), { cents: true }), ''],
['Waiting on review', String(rows.filter(r => r.status === 'submitted').length), rows.some(r => r.status === 'needs_info') ? `${rows.filter(r => r.status === 'needs_info').length} need info from you` : ''],
]);
const table = document.getElementById('led-table'), empty = document.getElementById('led-empty');
table.textContent = '';
if (!rows.length) { empty.hidden = false; return; }
empty.hidden = true;
const thead = el('thead'), hr = el('tr');
th(hr, [['Date'], [meta.party], ['Category'], ['Job'], ['Memo'], ['Amount', 'r'], ['Receipt'], ['Status'], ['']]);
thead.appendChild(hr);
const tbody = el('tbody');
rows.forEach(r => {
const tr = el('tr', r.status === 'needs_info' ? 'row-flag' : r.from_sales ? 'row-sales' : null);
tr.appendChild(el('td', null, ledDate(r.entry_date)));
const party = el('td', null, r.party || '—');
if (r.check_number) party.appendChild(el('span', 'led-sub', ` #${r.check_number}`));
tr.appendChild(party);
tr.appendChild(el('td', null, r.category || '—'));
tr.appendChild(el('td', null, jobName(r.job_id) || '—'));
const memo = el('td', 'led-memo', r.memo || '');
if (r.status === 'needs_info' && r.hcm_note) memo.appendChild(el('span', 'led-note', `JC Hansen Capital: ${r.hcm_note}`));
tr.appendChild(memo);
tr.appendChild(el('td', 'r', money(r.amount, { cents: true })));
const rc = el('td');
if (r.receipt_path) { const a = el('a', 'led-link', 'View'); a.href = '#'; a.addEventListener('click', (e) => { e.preventDefault(); signedOpen(r.receipt_path, a); }); rc.appendChild(a); } else rc.textContent = '—';
tr.appendChild(rc);
const st = el('td'); st.appendChild(r.from_sales ? el('span', 'badge paid', 'In Sales') : statusBadge(r.status)); tr.appendChild(st);
const act = el('td', 'led-act');
if (r.from_sales) act.appendChild(el('span', 'led-sub', 'Recorded in Sales'));
else if (r.status !== 'posted') {
const eb = el('button', 'led-btn' + (r.status === 'needs_info' ? ' fix' : ''), r.status === 'needs_info' ? 'Fix' : 'Edit'); eb.type = 'button'; eb.addEventListener('click', () => openLedForm(kind, r));
const db = el('button', 'led-btn danger', 'Delete'); db.type = 'button'; db.addEventListener('click', () => deleteEntry(r, db));
act.append(eb, db);
}
tr.appendChild(act);
tbody.appendChild(tr);
});
table.append(thead, tbody);
}

function fillSelect(sel, options, value, blankLabel) {
sel.textContent = '';
if (blankLabel != null) { const o = el('option', null, blankLabel); o.value = ''; sel.appendChild(o); }
options.forEach(([v, t]) => { const o = el('option', null, t); o.value = v; sel.appendChild(o); });
sel.value = value || '';
}
function openLedForm(kind, row) {
const meta = LED_KINDS[kind];
ledEditId = row ? row.id : null;
document.getElementById('lf-party-label').textContent = meta.party;
document.getElementById('lf-check-row').hidden = !meta.check;
fillSelect(document.getElementById('lf-category'), (meta.dir === 'in' ? CATS_IN : CATS_OUT).map(c => [c, c]), row ? row.category : '', 'Choose…');
fillSelect(document.getElementById('lf-job'), ledJobs.filter(j => j.status !== 'cancelled' || (row && row.job_id === j.id)).map(j => [j.id, j.name]), row ? row.job_id : '', 'No job');
ledFormDir = meta.dir; fillDocSelect(row ? row.sales_doc_id : '');
document.getElementById('lf-date').value = row ? row.entry_date : todayISO();
document.getElementById('lf-amount').value = row ? Number(row.amount).toFixed(2) : '';
document.getElementById('lf-party').value = row ? (row.party || '') : '';
document.getElementById('lf-check').value = row ? (row.check_number || '') : '';
document.getElementById('lf-memo').value = row ? (row.memo || '') : '';
document.getElementById('lf-file').value = '';
const asked = row && row.status === 'needs_info';
document.getElementById('lf-hcm').hidden = !asked;
document.getElementById('lf-hcm-note').textContent = asked ? (row.hcm_note || 'We need a detail on this entry.') : '';
document.getElementById('lf-reply').value = asked ? (row.client_note || '') : '';
document.getElementById('lf-save').textContent = asked ? 'Send back to JC Hansen Capital' : (row ? 'Save changes' : 'Submit');
setAlert('lf-msg', '');
document.getElementById('led-form').hidden = false;
document.getElementById('lf-amount').focus();
}
// Optional: which open invoice (or estimate, for a deposit) this money is for. The job's documents come first.
let ledFormDir = 'in';
function fillDocSelect(keep) {
const row = document.getElementById('lf-doc-row'), sel = document.getElementById('lf-doc');
const job = document.getElementById('lf-job').value;
const docs = openDocs.slice();
if (keep && !docs.some(d => d.id === keep)) { const k = jobInvoices.find(d => d.id === keep); if (k) docs.push(Object.assign({ kind: 'invoice' }, k)); }
row.hidden = ledFormDir !== 'in' || !docs.length;
if (row.hidden) { sel.textContent = ''; return; }
const cust = (id) => (ledCustomers.find(c => c.id === id) || {}).name || '';
const label = (d) => d.kind === 'invoice'
? `${d.number} · ${cust(d.customer_id)} · ${money(Math.max(Number(d.total) - Number(d.amount_paid), 0), { cents: true })} due`
: `${d.number} (estimate) · ${cust(d.customer_id)} · deposit on ${money(d.total, { cents: true })}`;
const mine = docs.filter(d => job && d.job_id === job), rest = docs.filter(d => !(job && d.job_id === job));
fillSelect(sel, [...mine, ...rest].map(d => [d.id, (mine.includes(d) ? '★ ' : '') + label(d)]), keep || '', 'Not for a specific invoice');
}
document.getElementById('lf-job').addEventListener('change', () => fillDocSelect(document.getElementById('lf-doc').value));
document.getElementById('lf-doc').addEventListener('change', () => {
const d = openDocs.find(x => x.id === document.getElementById('lf-doc').value); if (!d) return;
const jobSel = document.getElementById('lf-job'), cat = document.getElementById('lf-category'), party = document.getElementById('lf-party');
if (d.job_id && !jobSel.value) { jobSel.value = d.job_id; fillDocSelect(d.id); }
if (!cat.value) cat.value = d.kind === 'estimate' ? 'Deposit / retainer' : 'Customer payment';
if (!party.value) { const c = ledCustomers.find(x => x.id === d.customer_id); if (c) party.value = c.name; }
});
function closeLedForm() { ledEditId = null; const f = document.getElementById('led-form'); if (f) f.hidden = true; }
document.getElementById('led-new-btn').addEventListener('click', () => openLedForm(ledView, null));
document.getElementById('lf-cancel').addEventListener('click', closeLedForm);

// =====================================================================
// Receipts: for any purchase that isn't a cash or check entry. The client sends the photo (and, if they like,
// date / total / store / what it was for); JC Hansen Capital matches it to the transaction in the books.
// =====================================================================
let rcFiles = [];
// Phone photos are shrunk in the browser before upload (long edge 1600 px, JPEG): sharp enough to read, ~10x smaller.
async function shrinkImage(file) {
if (!/^image\/(jpeg|png|webp)$/i.test(file.type) || file.size < 350 * 1024 || typeof createImageBitmap !== 'function') return file;
try {
const bmp = await createImageBitmap(file);
const s = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
const c = document.createElement('canvas'); c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.72));
if (!blob || blob.size >= file.size) return file;
return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' });
} catch (e) { return file; }
}
function pickReceipts(list) {
rcFiles = Array.from(list || []).slice(0, 20);
const n = rcFiles.length;
document.getElementById('rc-chosen').textContent = n ? (n === 1 ? rcFiles[0].name : `${n} receipts chosen`) : 'No receipt chosen yet.';
document.getElementById('rc-send').disabled = !n;
document.getElementById('rc-send').textContent = n > 1 ? `Send ${n} receipts` : 'Send receipt';
setAlert('rc-msg', '');
}
['rc-camera', 'rc-files'].forEach(id => document.getElementById(id).addEventListener('change', (e) => { pickReceipts(e.target.files); e.target.value = ''; }));

async function loadReceipts() {
const { data, error } = await supabaseClient.rpc('client_receipts', { p_client: currentClient.id });
const rows = error ? [] : (data || []);
const table = document.getElementById('rc-table'), empty = document.getElementById('rc-empty');
table.textContent = '';
empty.hidden = rows.length > 0;
if (!rows.length) return;
const thead = el('thead'), hr = el('tr');
th(hr, [['Sent'], ['Date'], ['Store'], ['Total', 'r'], ['What for'], ['Status'], ['']]);
thead.appendChild(hr);
const tbody = el('tbody');
rows.forEach(r => {
const tr = el('tr');
tr.appendChild(el('td', null, ledDate(String(r.created_at).slice(0, 10))));
tr.appendChild(el('td', null, r.receipt_date ? ledDate(r.receipt_date) : '—'));
tr.appendChild(el('td', null, r.vendor || '—'));
tr.appendChild(el('td', 'r', r.total != null ? money(r.total, { cents: true }) : '—'));
tr.appendChild(el('td', 'led-memo', r.note || ''));
const st = el('td');
st.appendChild(el('span', 'badge ' + (r.status === 'matched' ? 'paid' : r.status === 'not_needed' ? 'muted' : 'open'),
r.status === 'matched' ? 'Matched' : r.status === 'not_needed' ? 'Not needed' : 'Received'));
if (r.status === 'matched' && r.matched_on) st.appendChild(el('span', 'led-sub ppl-sub', `to the ${ledDate(r.matched_on)} transaction`));
tr.appendChild(st);
const act = el('td', 'led-act');
const v = el('button', 'led-btn', 'View'); v.type = 'button'; v.addEventListener('click', () => signedOpen(r.storage_path, v)); act.appendChild(v);
if (r.status !== 'matched' && !STAFF_VIEW) {
const x = el('button', 'led-btn danger', 'Delete'); x.type = 'button';
x.addEventListener('click', async () => {
if (x.dataset.armed !== '1') { x.dataset.armed = '1'; x.textContent = 'Confirm'; setTimeout(() => { x.dataset.armed = ''; x.textContent = 'Delete'; }, 4000); return; }
x.disabled = true;
const { data: path, error: err } = await supabaseClient.rpc('client_receipt_remove', { p_client: currentClient.id, p_id: r.id });
if (err) { x.disabled = false; x.textContent = 'Error'; return; }
await removeReceiptFile(path);
await loadReceipts();
});
act.appendChild(x);
}
tr.appendChild(act);
tbody.appendChild(tr);
});
table.append(thead, tbody);
}

document.getElementById('rc-form').addEventListener('submit', async (e) => {
e.preventDefault();
if (!rcFiles.length) return;
const single = rcFiles.length === 1;
const amtRaw = document.getElementById('rc-amount').value.trim();
const amount = amtRaw ? num(amtRaw) : null;
if (single && amtRaw && !(amount >= 0)) { setAlert('rc-msg', 'Enter the total as a number, or leave it blank.', 'error'); return; }
const btn = document.getElementById('rc-send'); const label = btn.textContent; setBusy(btn, true, 'Sending…');
let sent = 0; const failed = [];
for (const original of rcFiles) {
try {
if (!ALLOWED_TYPES.includes(original.type) && !/\.(pdf|jpe?g|png|heic|heif|webp)$/i.test(original.name)) throw new Error('type');
const file = await shrinkImage(original);
if (file.size > MAX_FILE_BYTES) throw new Error('size');
const path = await uploadReceipt(file);
const { error } = await supabaseClient.rpc('client_receipt_add', {
p_client: currentClient.id, p_path: path,
p_date: single ? (document.getElementById('rc-date').value || null) : null, p_amount: single ? amount : null,
p_vendor: single ? (document.getElementById('rc-vendor').value.trim() || null) : null,
p_note: single ? (document.getElementById('rc-note').value.trim() || null) : null,
});
if (error) { await removeReceiptFile(path); throw error; }
sent++;
} catch (err) { failed.push(original.name); }
}
setBusy(btn, false, label);
if (sent) { ['rc-date', 'rc-amount', 'rc-vendor', 'rc-note'].forEach(id => { document.getElementById(id).value = ''; }); pickReceipts([]); }
setAlert('rc-msg', failed.length ? `${sent} sent. Couldn’t send: ${failed.join(', ')} (use a photo or PDF under 25 MB).` : `${sent === 1 ? 'Receipt' : sent + ' receipts'} sent to JC Hansen Capital. Thank you!`, failed.length ? 'error' : 'success');
await loadReceipts();
});

// Deletes a receipt photo from storage for good. Clients may only delete files in their own receipts folder.
async function removeReceiptFile(path) {
if (!path || STAFF_VIEW) return;
try { await supabaseClient.storage.from(DOCS_BUCKET).remove([path]); } catch (e) { /* the daily cleanup removes anything left */ }
}

async function uploadReceipt(file) {
if (!ALLOWED_TYPES.includes(file.type)) throw new Error('That file type isn’t accepted. Use a photo (JPG, PNG, HEIC) or a PDF.');
if (file.size > MAX_FILE_BYTES) throw new Error('That file is over the 25 MB limit.');
const path = `${currentClient.id}/receipts/${Date.now()}_${sanitizeFilename(file.name)}`;
const { error } = await supabaseClient.storage.from(DOCS_BUCKET).upload(path, file);
if (error) throw error;
return path;
}

document.getElementById('led-form').addEventListener('submit', async (e) => {
e.preventDefault();
const kind = ledView, meta = LED_KINDS[kind];
const amount = num(document.getElementById('lf-amount').value);
const date = document.getElementById('lf-date').value;
const btn = document.getElementById('lf-save');
setAlert('lf-msg', '');
if (!date) { setAlert('lf-msg', 'Enter the date.', 'error'); return; }
if (!(amount > 0)) { setAlert('lf-msg', 'Enter an amount greater than zero.', 'error'); return; }
const rec = {
kind, entry_date: date, amount: Math.round(amount * 100) / 100,
party: document.getElementById('lf-party').value.trim() || null,
check_number: meta.check ? (document.getElementById('lf-check').value.trim() || null) : null,
category: document.getElementById('lf-category').value || null,
job_id: document.getElementById('lf-job').value || null,
sales_doc_id: meta.dir === 'in' ? (document.getElementById('lf-doc').value || null) : null,
memo: document.getElementById('lf-memo').value.trim() || null,
status: 'submitted',
};
const editing = ledEditId ? ledEntries.find(x => x.id === ledEditId) : null;
if (editing && editing.status === 'needs_info') rec.client_note = document.getElementById('lf-reply').value.trim() || null;
const label = btn.textContent;
setBusy(btn, true, 'Saving…');
let newPath = null;
const oldPath = ledEditId ? ((ledEntries.find(x => x.id === ledEditId) || {}).receipt_path || null) : null;
try {
const file = document.getElementById('lf-file').files[0];
if (file) { newPath = await uploadReceipt(await shrinkImage(file)); rec.receipt_path = newPath; }
const q = ledEditId
? supabaseClient.from('ledger_entries').update(rec).eq('id', ledEditId)
: supabaseClient.from('ledger_entries').insert(Object.assign({ client_id: currentClient.id }, rec));
const { error } = await q;
if (error) { if (newPath) await removeReceiptFile(newPath); throw error; }
if (newPath && oldPath && oldPath !== newPath) await removeReceiptFile(oldPath); // replaced: the old photo is deleted for good
const wasAsked = editing && editing.status === 'needs_info';
closeLedForm();
await loadLedgers();
if (wasAsked) await loadQuestions(); // it's back with JC Hansen Capital now, so it leaves the attention list
} catch (err) {
setAlert('lf-msg', (err && err.message && !/^[A-Z_]+$/.test(err.message)) ? err.message : friendlyError(err), 'error');
} finally { setBusy(btn, false, label); }
});

async function deleteEntry(r, btn) {
if (btn.dataset.armed !== '1') { btn.dataset.armed = '1'; btn.textContent = 'Confirm'; setTimeout(() => { btn.dataset.armed = ''; btn.textContent = 'Delete'; }, 4000); return; }
btn.disabled = true;
const { error } = await supabaseClient.from('ledger_entries').delete().eq('id', r.id);
if (error) { btn.disabled = false; btn.textContent = 'Error'; return; }
await removeReceiptFile(r.receipt_path); // the entry and its photo are both gone for good
await loadLedgers();
if (r.status === 'needs_info') await loadQuestions();
}

// =====================================================================
// People: the employees, contractors and vendors the client pays.
// Reads and writes go through client_people / client_person_save / client_person_remove, which only
// touch the client's own list and never expose JC Hansen Capital's notes or tax-ID fields. Forms uploaded here go to
// the client's people/ folder and are visible only to JC Hansen Capital. Rendering uses textContent only.
// =====================================================================
const PPL_TYPES = { contractor: 'Contractor', employee: 'Employee', vendor: 'Vendor' };
const PPL_FORMS = ['W-9', 'W-4', 'I-9', 'Contract / agreement', 'Certificate of insurance', 'Other'];
let people = [], pplEditId = null;

async function loadPeople() {
const { data, error } = await supabaseClient.rpc('client_people', { p_client: currentClient.id });
people = error ? [] : (data || []);
attn.w9 = people.filter(p => p.active && p.worker_type === 'contractor' && !p.w9_on_file);
renderPeople();
renderAttention();
}

function renderPeople() {
const table = document.getElementById('ppl-table'), empty = document.getElementById('ppl-empty');
table.textContent = '';
const act = people.filter(p => p.active), arch = people.filter(p => !p.active);
empty.hidden = act.length > 0;
if (act.length) {
const thead = el('thead'), hr = el('tr');
th(hr, [['Name'], ['Type'], ['Contact'], ['Tax forms'], ['']]);
thead.appendChild(hr);
const tbody = el('tbody');
act.forEach(p => {
const tr = el('tr', p.worker_type === 'contractor' && !p.w9_on_file ? 'row-flag' : null);
const nm = el('td'); nm.appendChild(el('span', 'ppl-name', p.display_name));
if (p.legal_name && p.legal_name !== p.display_name) nm.appendChild(el('span', 'led-sub ppl-sub', p.legal_name));
if (p.client_notes) nm.appendChild(el('span', 'led-sub ppl-sub', p.client_notes));
tr.appendChild(nm);
tr.appendChild(el('td', null, PPL_TYPES[p.worker_type] || p.worker_type));
const ct = el('td', 'ppl-contact');
if (p.email) { const a = el('a', 'led-link', p.email); a.href = 'mailto:' + p.email; ct.appendChild(a); }
if (p.phone) { const a = el('a', 'led-link', p.phone); a.href = 'tel:' + p.phone.replace(/[^0-9+]/g, ''); ct.appendChild(a); }
if (!p.email && !p.phone) ct.appendChild(el('span', 'led-sub', 'Add an email or phone'));
tr.appendChild(ct);
const fm = el('td');
if (p.worker_type === 'contractor') fm.appendChild(el('span', 'badge ' + (p.w9_on_file ? 'paid' : 'overdue'), p.w9_on_file ? 'W-9 received' : 'W-9 needed'));
else if (p.worker_type === 'employee') fm.appendChild(el('span', 'badge open', 'W-4 & I-9'));
else fm.appendChild(el('span', 'led-sub', 'Usually none'));
if (p.files) fm.appendChild(el('span', 'led-sub ppl-sub', `${p.files} form${p.files === 1 ? '' : 's'} sent to JC Hansen Capital${p.pending_files ? ' · being checked' : ''}`));
tr.appendChild(fm);
const ac = el('td', 'led-act');
if (!STAFF_VIEW) {
const up = el('label', 'led-btn ppl-up', 'Upload form');
const sel = el('select', 'ppl-cat'); sel.setAttribute('aria-label', 'Form type for ' + p.display_name);
PPL_FORMS.forEach(f => { const o = el('option', null, f); o.value = f; sel.appendChild(o); });
sel.value = p.worker_type === 'employee' ? 'W-4' : 'W-9';
const inp = el('input'); inp.type = 'file'; inp.hidden = true; inp.accept = 'application/pdf,image/*';
inp.addEventListener('change', () => { const f = inp.files[0]; inp.value = ''; if (f) uploadPersonForm(p, f, sel.value, up); });
up.appendChild(inp);
const eb = el('button', 'led-btn', 'Edit'); eb.type = 'button'; eb.addEventListener('click', () => openPersonForm(p));
const rb = el('button', 'led-btn danger', 'Remove'); rb.type = 'button'; rb.addEventListener('click', () => removePerson(p, rb));
ac.append(sel, up, eb, rb);
}
tr.appendChild(ac);
tbody.appendChild(tr);
});
table.append(thead, tbody);
}
const det = document.getElementById('ppl-archived');
det.hidden = !arch.length;
if (arch.length) {
det.querySelector('summary').textContent = `No longer working with (${arch.length})`;
const ul = document.getElementById('ppl-archived-list'); ul.textContent = '';
arch.forEach(p => {
const li = el('li'); li.appendChild(el('span', null, `${p.display_name} · ${PPL_TYPES[p.worker_type] || ''}`));
if (!STAFF_VIEW) { const b = el('button', 'led-btn', 'Restore'); b.type = 'button'; b.addEventListener('click', () => savePerson(p.id, { name: p.display_name, type: p.worker_type, email: p.email, phone: p.phone, address: p.address, notes: p.client_notes, legal: p.legal_name })); li.appendChild(b); }
ul.appendChild(li);
});
}
}

function openPersonForm(p) {
pplEditId = p ? p.id : null;
document.getElementById('pf-name').value = p ? p.display_name : '';
document.getElementById('pf-type').value = p ? p.worker_type : 'contractor';
document.getElementById('pf-legal').value = p ? (p.legal_name || '') : '';
document.getElementById('pf-email').value = p ? (p.email || '') : '';
document.getElementById('pf-phone').value = p ? (p.phone || '') : '';
document.getElementById('pf-address').value = p ? (p.address || '') : '';
document.getElementById('pf-notes').value = p ? (p.client_notes || '') : '';
setAlert('pf-msg', '');
document.getElementById('ppl-form').hidden = false;
document.getElementById('pf-name').focus();
}
function closePersonForm() { pplEditId = null; document.getElementById('ppl-form').hidden = true; }
document.getElementById('ppl-new-btn').addEventListener('click', () => openPersonForm(null));
document.getElementById('pf-cancel').addEventListener('click', closePersonForm);

async function savePerson(id, v) {
const { error } = await supabaseClient.rpc('client_person_save', {
p_client: currentClient.id, p_id: id, p_name: v.name, p_type: v.type, p_email: v.email || null, p_phone: v.phone || null,
p_address: v.address || null, p_notes: v.notes || null, p_legal: v.legal || null,
});
if (error) throw error;
await loadPeople();
}

document.getElementById('ppl-form').addEventListener('submit', async (e) => {
e.preventDefault();
const v = { name: document.getElementById('pf-name').value.trim(), type: document.getElementById('pf-type').value,
legal: document.getElementById('pf-legal').value.trim(), email: document.getElementById('pf-email').value.trim(),
phone: document.getElementById('pf-phone').value.trim(), address: document.getElementById('pf-address').value.trim(),
notes: document.getElementById('pf-notes').value.trim() };
if (!v.name) { setAlert('pf-msg', 'Enter their name.', 'error'); return; }
if (v.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.email)) { setAlert('pf-msg', 'That email address doesn’t look right.', 'error'); return; }
const btn = document.getElementById('pf-save'); const label = btn.textContent;
setBusy(btn, true, 'Saving…');
try { await savePerson(pplEditId, v); closePersonForm(); setAlert('ppl-msg', 'Saved.', 'success'); }
catch (err) { setAlert('pf-msg', (err && err.message && !/^[A-Z_]+$/.test(err.message)) ? err.message : friendlyError(err), 'error'); }
finally { setBusy(btn, false, label); }
});

async function removePerson(p, btn) {
if (btn.dataset.armed !== '1') { btn.dataset.armed = '1'; btn.textContent = 'Confirm'; setTimeout(() => { btn.dataset.armed = ''; btn.textContent = 'Remove'; }, 4000); return; }
btn.disabled = true;
const { data, error } = await supabaseClient.rpc('client_person_remove', { p_client: currentClient.id, p_id: p.id });
if (error) { btn.disabled = false; btn.textContent = 'Error'; return; }
setAlert('ppl-msg', data === 'archived' ? `${p.display_name} moved to “No longer working with”. Their payment history stays for year-end forms.` : `${p.display_name} removed.`, 'success');
await loadPeople();
}

async function uploadPersonForm(p, file, category, label) {
setAlert('ppl-msg', '');
if (!ALLOWED_TYPES.includes(file.type) && !/\.(pdf|jpe?g|png|heic)$/i.test(file.name)) { setAlert('ppl-msg', 'Use a PDF or a photo (JPG, PNG, HEIC).', 'error'); return; }
if (file.size > MAX_FILE_BYTES) { setAlert('ppl-msg', 'That file is over the 25 MB limit.', 'error'); return; }
label.classList.add('busy'); label.firstChild.textContent = 'Uploading…';
const path = `${currentClient.id}/people/${p.id}/${Date.now()}_${sanitizeFilename(file.name)}`;
try {
const up = await supabaseClient.storage.from(DOCS_BUCKET).upload(path, file);
if (up.error) throw up.error;
const { error } = await supabaseClient.from('documents').insert({ client_id: currentClient.id, payee_id: p.id, filename: file.name, storage_path: path, category, direction: 'client_upload', status: 'pending' });
if (error) throw error; // an orphaned upload is removed by the daily cleanup
setAlert('ppl-msg', `${category} for ${p.display_name} sent to JC Hansen Capital.`, 'success');
await loadPeople();
} catch (err) {
setAlert('ppl-msg', (err && err.message && !/^[A-Z_]+$/.test(err.message)) ? err.message : friendlyError(err), 'error');
} finally { label.classList.remove('busy'); label.firstChild.textContent = 'Upload form'; }
}

// ---------- job costing ----------
// Money for a job: what is in the books (posted, imported or from the bank feed, via client_job_money) plus the
// client's own cash and check entries that aren't posted yet. A posted entry is counted once, from the books.
const docNum = (id) => id ? ((openDocs.find(d => d.id === id) || jobInvoices.find(d => d.id === id) || {}).number || '') : '';
function jobRollup(j) {
const book = jobMoney.filter(m => m.job_id === j.id);
const pending = ledEntries.filter(r => r.job_id === j.id && r.status !== 'posted');
const sum = (arr) => arr.reduce((a, x) => a + Number(x.amount), 0);
const invs = jobInvoices.filter(x => x.job_id === j.id && x.status !== 'draft');
// money in on a job that has invoices pays them (until JC Hansen Capital links it in review); owner money, loans and refunds don't
const paysInvoice = (r) => dirOf(r.kind) === 'in' && (!!r.sales_doc_id || (invs.length > 0 && !['Owner contribution', 'Loan', 'Refund'].includes(r.category)));
const pIn = pending.filter(r => dirOf(r.kind) === 'in' && !paysInvoice(r)), pOut = pending.filter(r => dirOf(r.kind) === 'out');
const rev = sum(book.filter(m => m.direction === 'in')) + sum(pIn);
const invoiced = invs.reduce((a, x) => a + Number(x.total), 0), owed = invs.reduce((a, x) => a + Math.max(Number(x.total) - Number(x.amount_paid), 0), 0);
const bOut = book.filter(m => m.direction === 'out');
const cost = sum(bOut) + sum(pOut);
const mat = sum(bOut.filter(m => m.bucket === 'materials')) + sum(pOut.filter(r => MATERIAL_CATS.includes(r.category)));
const lab = sum(bOut.filter(m => m.bucket === 'labor')) + sum(pOut.filter(r => LABOR_CATS.includes(r.category)));
const time = ledTime.filter(t => t.job_id === j.id);
const hours = time.reduce((a, t) => a + Number(t.hours), 0);
const miles = time.reduce((a, t) => a + Number(t.miles_to) + Number(t.miles_back), 0);
const mileCost = miles * MILE_RATE;
const profit = rev - cost - mileCost;
const entries = [
...book.map(m => ({ date: m.entry_date, label: m.direction === 'in' ? 'Income' : 'Cost', category: m.account, memo: m.memo, amount: Number(m.amount), dir: m.direction, status: 'posted' })),
...pending.map(r => ({ date: r.entry_date, label: LED_KINDS[r.kind].title + (paysInvoice(r) ? (docNum(r.sales_doc_id) ? ' · for ' + docNum(r.sales_doc_id) : ' · pays invoice') : ''), category: r.category, memo: r.memo, amount: Number(r.amount), dir: dirOf(r.kind), status: r.status })),
].sort((a, b) => String(b.date).localeCompare(String(a.date)));
return { rev, cost, mat, lab, other: cost - mat - lab, hours, miles, mileCost, profit, margin: rev ? profit / rev : null, perHour: hours ? profit / hours : null, entries, time, invs, invoiced, owed };
}

// ---------- job costing: customers (recurring) and all jobs ----------
const FREQ = { weekly: 'Weekly', every_2_weeks: 'Every 2 weeks', every_3_weeks: 'Every 3 weeks', monthly: 'Monthly', as_needed: 'As needed' };
function renderJobs() {
document.querySelectorAll('[data-jobs]').forEach(b => b.classList.toggle('active', b.dataset.jobs === jobsMode));
document.getElementById('cust-view').hidden = jobsMode !== 'customers';
document.getElementById('jobs-list-view').hidden = jobsMode !== 'jobs';
fillCustomerSelect();
if (jobsMode === 'customers') renderCustomers(); else renderJobList();
}
document.querySelectorAll('[data-jobs]').forEach(b => b.addEventListener('click', () => { jobsMode = b.dataset.jobs; renderJobs(); }));

function custRollup(c) {
const jobs = ledJobs.filter(j => j.customer_id === c.id);
const rolls = jobs.map(j => ({ j, r: jobRollup(j) }));
const t = rolls.reduce((a, x) => ({ rev: a.rev + x.r.rev, profit: a.profit + x.r.profit, hours: a.hours + x.r.hours, miles: a.miles + x.r.miles }), { rev: 0, profit: 0, hours: 0, miles: 0 });
const last = jobs.reduce((m, j) => (j.start_date > m ? j.start_date : m), '');
return { jobs, rolls, ...t, last, perHour: t.hours ? t.profit / t.hours : null, avg: jobs.length ? t.rev / jobs.length : null };
}

function renderCustomers() {
const table = document.getElementById('cust-table'), empty = document.getElementById('cust-empty');
table.textContent = '';
const list = ledCustomers.map(c => ({ c, r: custRollup(c) })).sort((a, b) => (b.c.active - a.c.active) || (b.r.rev - a.r.rev));
const oneTime = ledJobs.filter(j => !j.customer_id);
const allRev = list.reduce((a, x) => a + x.r.rev, 0);
statCards('cust-stats', ledCustomers.length ? [
['Regular customers', String(ledCustomers.filter(c => c.active).length), `${oneTime.length} one-time job${oneTime.length === 1 ? '' : 's'}`],
['Revenue from regulars', money(allRev), list.length && list[0].r.rev ? `Top: ${list[0].c.name} (${pctTxt(list[0].r.rev / (allRev || 1))})` : ''],
['Visits', String(list.reduce((a, x) => a + x.r.jobs.length, 0)), ''],
['Profit per hour', (() => { const h = list.reduce((a, x) => a + x.r.hours, 0); return h ? money(list.reduce((a, x) => a + x.r.profit, 0) / h, { cents: true }) : '—'; })(), 'After supplies and mileage'],
] : []);
empty.hidden = list.length > 0;
if (!list.length) { document.getElementById('cust-detail').hidden = true; return; }
const thead = el('thead'), hr = el('tr');
th(hr, [['Customer'], ['How often'], ['Visits', 'r'], ['Avg price', 'r'], ['Revenue', 'r'], ['Profit', 'r'], ['Hours', 'r'], ['$/hour', 'r'], ['Last visit']]);
thead.appendChild(hr);
const tbody = el('tbody');
list.forEach(({ c, r }) => {
const tr = el('tr', 'job-row' + (openCustId === c.id ? ' is-open' : '') + (c.active ? '' : ' row-dim'));
const nm = el('td'); const b = el('button', 'job-open', c.name); b.type = 'button'; b.addEventListener('click', () => openCustomer(c.id)); nm.appendChild(b);
if (c.town) nm.appendChild(el('span', 'led-sub', ' ' + c.town));
tr.appendChild(nm);
tr.appendChild(el('td', null, c.active ? (FREQ[c.frequency] || '—') : 'No longer a customer'));
tr.appendChild(el('td', 'r', String(r.jobs.length)));
tr.appendChild(el('td', 'r', r.avg == null ? '—' : money(r.avg)));
tr.appendChild(el('td', 'r', money(r.rev)));
tr.appendChild(el('td', 'r ' + (r.profit < 0 ? 'neg' : ''), money(r.profit)));
tr.appendChild(el('td', 'r', r.hours ? r.hours.toFixed(1) : '—'));
tr.appendChild(el('td', 'r', r.perHour == null ? '—' : money(r.perHour, { cents: true })));
tr.appendChild(el('td', null, r.last ? ledDate(r.last) : '—'));
tbody.appendChild(tr);
});
table.append(thead, tbody);
if (openCustId) renderCustomerDetail();
}

function openCustomer(id) { openCustId = id; document.getElementById('visit-form').hidden = true; renderCustomers(); document.getElementById('cust-detail').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }
document.getElementById('cd-close').addEventListener('click', () => { openCustId = null; document.getElementById('cust-detail').hidden = true; renderCustomers(); });

function renderCustomerDetail() {
const c = ledCustomers.find(x => x.id === openCustId); const box = document.getElementById('cust-detail');
if (!c) { box.hidden = true; return; }
const r = custRollup(c);
document.getElementById('cd-title').textContent = c.name;
document.getElementById('cd-sub').textContent = [FREQ[c.frequency], c.default_price != null ? `usually ${money(c.default_price)}` : null, c.town, c.address, c.phone, c.email, c.notes].filter(Boolean).join(' · ');
statCards('cd-stats', [
['Visits', String(r.jobs.length), r.last ? `Last ${ledDate(r.last)}` : ''],
['Revenue', money(r.rev, { cents: true }), r.avg == null ? '' : `${money(r.avg, { cents: true })} a visit`],
['Profit', money(r.profit, { cents: true }), r.rev ? `${pctTxt(r.profit / r.rev)} margin` : ''],
['Hours · miles', `${r.hours.toFixed(1)} h · ${r.miles.toFixed(0)} mi`, r.perHour == null ? '' : `${money(r.perHour, { cents: true })} profit per hour`],
]);
const t = document.getElementById('cd-visits'); t.textContent = '';
const h = el('thead'), hr = el('tr'); th(hr, [['Date'], ['Price', 'r'], ['In the books', 'r'], ['Hours', 'r'], ['Miles', 'r'], ['Profit', 'r'], ['']]); h.appendChild(hr);
const tb = el('tbody');
r.rolls.sort((a, b) => String(b.j.start_date).localeCompare(String(a.j.start_date))).forEach(({ j, r: x }) => {
const tr = el('tr');
tr.appendChild(el('td', null, ledDate(j.start_date)));
tr.appendChild(el('td', 'r', j.quoted_amount != null ? money(j.quoted_amount, { cents: true }) : '—'));
tr.appendChild(el('td', 'r', x.rev ? money(x.rev, { cents: true }) : '—'));
tr.appendChild(el('td', 'r', x.hours ? x.hours.toFixed(1) : '—'));
tr.appendChild(el('td', 'r', x.miles ? x.miles.toFixed(0) : '—'));
tr.appendChild(el('td', 'r ' + (x.profit < 0 ? 'neg' : ''), money(x.profit)));
const act = el('td', 'led-act'); const ob = el('button', 'led-btn', 'Details'); ob.type = 'button';
ob.addEventListener('click', () => { jobsMode = 'jobs'; openJobId = j.id; renderJobs(); document.getElementById('job-detail').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); });
act.appendChild(ob); tr.appendChild(act); tb.appendChild(tr);
});
if (!r.rolls.length) { const tr = el('tr'); const td = el('td', 'empty-note', 'No visits yet. Use “Log a visit”.'); td.colSpan = 7; tr.appendChild(td); tb.appendChild(tr); }
t.append(h, tb);
box.hidden = false;
}

// customer form
function openCustForm(c) {
custEditId = c ? c.id : null;
const v = (id, x) => { document.getElementById(id).value = x == null ? '' : x; };
v('cf-name', c && c.name); v('cf-freq', c ? c.frequency : 'as_needed'); v('cf-price', c && c.default_price != null ? Number(c.default_price).toFixed(2) : '');
v('cf-hours', c && c.default_hours); v('cf-miles', c && c.round_trip_miles); v('cf-town', c && c.town); v('cf-address', c && c.address);
v('cf-phone', c && c.phone); v('cf-email', c && c.email); v('cf-notes', c && c.notes);
document.getElementById('cf-active').checked = c ? c.active : true;
setAlert('cf-msg', '');
document.getElementById('cust-form').hidden = false;
document.getElementById('cf-name').focus();
}
document.getElementById('cust-new-btn').addEventListener('click', () => { jobsMode = 'customers'; renderJobs(); openCustForm(null); });
document.getElementById('cd-edit').addEventListener('click', () => { const c = ledCustomers.find(x => x.id === openCustId); if (c) { openCustForm(c); document.getElementById('cust-form').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } });
document.getElementById('cf-cancel').addEventListener('click', () => { custEditId = null; document.getElementById('cust-form').hidden = true; });
document.getElementById('cust-form').addEventListener('submit', async (e) => {
e.preventDefault();
const name = document.getElementById('cf-name').value.trim();
const nOrNull = (id) => { const t = document.getElementById(id).value.trim(); if (!t) return null; const n = num(t); return n >= 0 ? n : NaN; };
const price = nOrNull('cf-price'), hours = nOrNull('cf-hours'), miles = nOrNull('cf-miles');
const email = document.getElementById('cf-email').value.trim();
if (!name) { setAlert('cf-msg', 'Enter the customer’s name.', 'error'); return; }
if ([price, hours, miles].some(x => Number.isNaN(x))) { setAlert('cf-msg', 'Price, hours and miles must be numbers.', 'error'); return; }
if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { setAlert('cf-msg', 'That email address doesn’t look right.', 'error'); return; }
const rec = { name, frequency: document.getElementById('cf-freq').value, default_price: price, default_hours: hours, round_trip_miles: miles,
town: document.getElementById('cf-town').value.trim() || null, address: document.getElementById('cf-address').value.trim() || null,
phone: document.getElementById('cf-phone').value.trim() || null, email: email || null, notes: document.getElementById('cf-notes').value.trim() || null,
active: document.getElementById('cf-active').checked };
const btn = document.getElementById('cf-save'); const label = btn.textContent; setBusy(btn, true, 'Saving…');
const q = custEditId ? supabaseClient.from('client_customers').update(rec).eq('id', custEditId) : supabaseClient.from('client_customers').insert(Object.assign({ client_id: currentClient.id }, rec));
const { error } = await q;
setBusy(btn, false, label);
if (error) { setAlert('cf-msg', /duplicate|unique/i.test(error.message) ? 'You already have a customer with that name.' : friendlyError(error), 'error'); return; }
custEditId = null; document.getElementById('cust-form').hidden = true;
await loadLedgers();
});
document.getElementById('cd-delete').addEventListener('click', async (e) => {
const btn = e.currentTarget; const c = ledCustomers.find(x => x.id === openCustId); if (!c) return;
if (btn.dataset.armed !== '1') { btn.dataset.armed = '1'; btn.textContent = 'Confirm delete'; setTimeout(() => { btn.dataset.armed = ''; btn.textContent = 'Delete customer'; }, 4000); return; }
btn.disabled = true;
const { error } = await supabaseClient.from('client_customers').delete().eq('id', c.id);
btn.disabled = false; btn.dataset.armed = ''; btn.textContent = 'Delete customer';
if (error) { setAlert('cf-msg', friendlyError(error), 'error'); return; }
openCustId = null; document.getElementById('cust-detail').hidden = true;
await loadLedgers(); // their visits stay, as one-time jobs under All jobs
});

// log a visit: one job for that customer and date, with its time & mileage
document.getElementById('cd-visit-btn').addEventListener('click', () => {
const c = ledCustomers.find(x => x.id === openCustId); if (!c) return;
document.getElementById('vf-date').value = todayISO();
document.getElementById('vf-price').value = c.default_price != null ? Number(c.default_price).toFixed(2) : '';
document.getElementById('vf-hours').value = c.default_hours != null ? Number(c.default_hours) : '';
document.getElementById('vf-miles').value = c.round_trip_miles != null ? Number(c.round_trip_miles) : '';
document.getElementById('vf-notes').value = '';
setAlert('vf-msg', '');
document.getElementById('visit-form').hidden = false;
document.getElementById('vf-date').focus();
});
document.getElementById('vf-cancel').addEventListener('click', () => { document.getElementById('visit-form').hidden = true; });
document.getElementById('visit-form').addEventListener('submit', async (e) => {
e.preventDefault();
const c = ledCustomers.find(x => x.id === openCustId); if (!c) return;
const date = document.getElementById('vf-date').value;
const nOrNull = (id) => { const t = document.getElementById(id).value.trim(); if (!t) return null; const n = num(t); return n >= 0 ? n : NaN; };
const price = nOrNull('vf-price'), hours = nOrNull('vf-hours'), miles = nOrNull('vf-miles');
if (!date) { setAlert('vf-msg', 'Enter the date.', 'error'); return; }
if ([price, hours, miles].some(x => Number.isNaN(x))) { setAlert('vf-msg', 'Price, hours and miles must be numbers.', 'error'); return; }
const btn = document.getElementById('vf-save'); const label = btn.textContent; setBusy(btn, true, 'Saving…');
const notes = document.getElementById('vf-notes').value.trim() || null;
const { data: job, error } = await supabaseClient.from('jobs').insert({ client_id: currentClient.id, customer_id: c.id, name: `${c.name} – ${fmtDate(date, { month: 'short', day: 'numeric', year: 'numeric' })}`.slice(0, 120),
job_type: 'Visit', start_date: date, end_date: date, status: 'complete', quoted_amount: price, notes }).select('id').single();
if (!error && (hours || miles)) {
const half = Math.round((miles || 0) / 2 * 10) / 10;
await supabaseClient.from('job_time').insert({ client_id: currentClient.id, job_id: job.id, work_date: date, worker: null, hours: hours || 0, miles_to: half, miles_back: Math.round(((miles || 0) - half) * 10) / 10, notes });
}
setBusy(btn, false, label);
if (error) { setAlert('vf-msg', friendlyError(error), 'error'); return; }
document.getElementById('visit-form').hidden = true;
await loadLedgers();
});

function fillCustomerSelect() {
const sel = document.getElementById('jf-cust-sel'); const cur = sel.value;
sel.textContent = '';
const o0 = el('option', null, 'One-time (type the name)'); o0.value = ''; sel.appendChild(o0);
ledCustomers.filter(c => c.active || c.id === cur).forEach(c => { const o = el('option', null, c.name); o.value = c.id; sel.appendChild(o); });
sel.value = cur && ledCustomers.some(c => c.id === cur) ? cur : '';
document.getElementById('jf-customer-row').hidden = !!sel.value;
}
document.getElementById('jf-cust-sel').addEventListener('change', (e) => { document.getElementById('jf-customer-row').hidden = !!e.target.value; });

function renderJobList() {
const table = document.getElementById('job-table'), empty = document.getElementById('job-empty');
table.textContent = '';
const rolls = ledJobs.map(j => ({ j, r: jobRollup(j) }));
const done = rolls.filter(x => x.j.status !== 'cancelled');
const rev = done.reduce((a, x) => a + x.r.rev, 0), prof = done.reduce((a, x) => a + x.r.profit, 0);
const hrs = done.reduce((a, x) => a + x.r.hours, 0), mi = done.reduce((a, x) => a + x.r.miles, 0);
statCards('job-stats', ledJobs.length ? [
['Open jobs', String(ledJobs.filter(j => j.status === 'open').length), `${ledJobs.length} total`],
['Job profit', money(prof), rev ? `${pctTxt(prof / rev)} margin` : ''],
['Profit per hour', hrs ? money(prof / hrs, { cents: true }) : '—', `${hrs.toFixed(1)} hours logged`],
['Miles driven', mi.toFixed(0), `≈ ${money(mi * MILE_RATE)} at IRS rate`],
] : []);
if (!ledJobs.length) { empty.hidden = false; document.getElementById('job-detail').hidden = true; return; }
empty.hidden = true;
const thead = el('thead'), hr = el('tr');
th(hr, [['Job'], ['Customer'], ['Status'], ['Revenue', 'r'], ['Materials', 'r'], ['Labor', 'r'], ['Other', 'r'], ['Mileage', 'r'], ['Profit', 'r'], ['Margin', 'r'], ['Hours', 'r'], ['$/hour', 'r']]);
thead.appendChild(hr);
const tbody = el('tbody');
rolls.forEach(({ j, r }) => {
const tr = el('tr', 'job-row' + (openJobId === j.id ? ' is-open' : ''));
tr.tabIndex = 0;
const name = el('td'); const b = el('button', 'job-open', j.name); b.type = 'button'; b.addEventListener('click', () => openJob(j.id)); name.appendChild(b);
if (j.quoted_amount != null) name.appendChild(el('span', 'led-sub', ` Quoted ${money(j.quoted_amount)}`));
tr.appendChild(name);
tr.appendChild(el('td', null, j.customer || '—'));
const st = el('td'); st.appendChild(el('span', 'badge ' + (j.status === 'complete' ? 'paid' : (j.status === 'cancelled' ? 'overdue' : 'open')), j.status[0].toUpperCase() + j.status.slice(1))); tr.appendChild(st);
[[r.rev], [r.mat], [r.lab], [r.other], [r.mileCost]].forEach(([v]) => tr.appendChild(el('td', 'r', money(v))));
tr.appendChild(el('td', 'r ' + (r.profit < 0 ? 'neg' : ''), money(r.profit)));
tr.appendChild(el('td', 'r', pctTxt(r.margin)));
tr.appendChild(el('td', 'r', r.hours ? r.hours.toFixed(1) : '—'));
tr.appendChild(el('td', 'r', r.perHour == null ? '—' : money(r.perHour, { cents: true })));
tbody.appendChild(tr);
});
table.append(thead, tbody);
if (openJobId) renderJobDetail();
}

function openJob(id) { openJobId = id; document.getElementById('time-form').hidden = true; renderJobs(); document.getElementById('job-detail').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }
document.getElementById('jd-close').addEventListener('click', () => { openJobId = null; document.getElementById('job-detail').hidden = true; renderJobs(); });

function renderJobDetail() {
const j = ledJobs.find(x => x.id === openJobId);
const box = document.getElementById('job-detail');
if (!j) { box.hidden = true; return; }
const r = jobRollup(j);
document.getElementById('jd-title').textContent = j.name + (j.customer ? ` · ${j.customer}` : '');
statCards('jd-stats', [
['Revenue', money(r.rev, { cents: true }), r.invs.length ? `Invoiced ${money(r.invoiced, { cents: true })} · ${r.owed > 0 ? money(r.owed, { cents: true }) + ' still owed' : 'all paid'}` : (j.quoted_amount != null ? `Quoted ${money(j.quoted_amount, { cents: true })}` : '')],
['Costs', money(r.cost + r.mileCost, { cents: true }), `incl. ${money(r.mileCost)} mileage`],
['Profit', money(r.profit, { cents: true }), r.margin == null ? '' : `${pctTxt(r.margin)} margin`],
['Hours · miles', `${r.hours.toFixed(1)} h · ${r.miles.toFixed(0)} mi`, r.perHour == null ? '' : `${money(r.perHour, { cents: true })} profit per hour`],
]);
const tt = document.getElementById('jd-time'); tt.textContent = '';
if (r.time.length) {
const h = el('thead'), hr = el('tr'); th(hr, [['Date'], ['Worker'], ['Hours', 'r'], ['Miles', 'r'], ['Notes'], ['']]); h.appendChild(hr);
const tb = el('tbody');
r.time.forEach(t => {
const tr = el('tr');
tr.appendChild(el('td', null, ledDate(t.work_date)));
tr.appendChild(el('td', null, t.worker || '—'));
tr.appendChild(el('td', 'r', Number(t.hours).toFixed(2)));
tr.appendChild(el('td', 'r', `${Number(t.miles_to)} + ${Number(t.miles_back)}`));
tr.appendChild(el('td', 'led-memo', t.notes || ''));
const act = el('td', 'led-act'); const db = el('button', 'led-btn danger', 'Delete'); db.type = 'button';
db.addEventListener('click', async () => {
if (db.dataset.armed !== '1') { db.dataset.armed = '1'; db.textContent = 'Confirm'; setTimeout(() => { db.dataset.armed = ''; db.textContent = 'Delete'; }, 4000); return; }
db.disabled = true; const { error } = await supabaseClient.from('job_time').delete().eq('id', t.id); if (error) { db.textContent = 'Error'; return; } await loadLedgers();
});
act.appendChild(db); tr.appendChild(act); tb.appendChild(tr);
});
tt.append(h, tb);
} else { const tb = el('tbody'); const tr = el('tr'); const td = el('td', 'empty-note', 'No time logged yet.'); td.colSpan = 6; tr.appendChild(td); tb.appendChild(tr); tt.appendChild(tb); }
const mt = document.getElementById('jd-money'); mt.textContent = '';
if (r.entries.length) {
const h = el('thead'), hr = el('tr'); th(hr, [['Date'], ['Type'], ['Category'], ['Amount', 'r'], ['Status']]); h.appendChild(hr);
const tb = el('tbody');
r.entries.forEach(x => {
const tr = el('tr');
tr.appendChild(el('td', null, ledDate(x.date)));
tr.appendChild(el('td', null, x.label));
tr.appendChild(el('td', null, x.category || '—'));
tr.appendChild(el('td', 'r ' + (x.dir === 'out' ? 'neg' : 'pos'), (x.dir === 'out' ? '−' : '+') + money(x.amount, { cents: true })));
const st = el('td'); st.appendChild(statusBadge(x.status)); tr.appendChild(st);
tb.appendChild(tr);
});
mt.append(h, tb);
} else { const tb = el('tbody'); const tr = el('tr'); const td = el('td', 'empty-note', 'Nothing tagged yet. Pick this job when you add a cash or check entry.'); td.colSpan = 5; tr.appendChild(td); tb.appendChild(tr); mt.appendChild(tb); }
const ib = document.getElementById('jd-inv-box'), it = document.getElementById('jd-inv'); it.textContent = '';
ib.hidden = !r.invs.length;
if (r.invs.length) {
const h = el('thead'), hr = el('tr'); th(hr, [['Invoice'], ['Date'], ['Total', 'r'], ['Paid', 'r'], ['Still owed', 'r'], ['Status']]); h.appendChild(hr);
const tb = el('tbody');
r.invs.slice().sort((a, b) => String(b.issue_date).localeCompare(String(a.issue_date))).forEach(x => {
const tr = el('tr'); const owe = Math.max(Number(x.total) - Number(x.amount_paid), 0);
tr.append(el('td', null, x.number), el('td', null, ledDate(x.issue_date)), el('td', 'r', money(x.total, { cents: true })), el('td', 'r', money(x.amount_paid, { cents: true })), el('td', 'r' + (owe > 0 ? ' neg' : ''), money(owe, { cents: true })));
const refunded = Number(x.amount_refunded || 0);
const label = refunded > 0 && x.status === 'paid' ? 'Refunded' : x.status === 'paid' ? 'Paid' : x.status === 'partial' ? 'Partly paid' : 'Unpaid';
const st = el('td'); st.appendChild(el('span', 'badge ' + (label === 'Paid' ? 'paid' : label === 'Unpaid' ? 'open' : 'muted'), label));
const waiting = ledEntries.filter(e => e.sales_doc_id === x.id && e.status !== 'posted');
if (waiting.length && owe > 0) st.appendChild(el('span', 'sl-pending', `${money(waiting.reduce((a, e) => a + Number(e.amount), 0), { cents: true })} ${waiting.length > 1 ? waiting.length + ' payments' : waiting[0].kind === 'check_in' ? 'check' : 'cash'} waiting for JC Hansen Capital review`));
tr.appendChild(st);
tb.appendChild(tr);
});
it.append(h, tb);
}
box.hidden = false;
}

// job form
function openJobForm(job) {
jobEditId = job ? job.id : null;
document.getElementById('jf-name').value = job ? job.name : '';
document.getElementById('jf-customer').value = job && !job.customer_id ? (job.customer || '') : '';
fillCustomerSelect(); document.getElementById('jf-cust-sel').value = job && job.customer_id ? job.customer_id : '';
document.getElementById('jf-customer-row').hidden = !!(job && job.customer_id);
document.getElementById('jf-type').value = job ? (job.job_type || '') : '';
document.getElementById('jf-start').value = job ? job.start_date : todayISO();
document.getElementById('jf-end').value = job ? (job.end_date || '') : '';
document.getElementById('jf-quote').value = job && job.quoted_amount != null ? Number(job.quoted_amount).toFixed(2) : '';
document.getElementById('jf-status').value = job ? job.status : 'open';
document.getElementById('jf-notes').value = job ? (job.notes || '') : '';
document.getElementById('jf-save').textContent = job ? 'Save changes' : 'Save job';
setAlert('jf-msg', '');
document.getElementById('job-form').hidden = false;
document.getElementById('jf-name').focus();
}
document.getElementById('job-new-btn').addEventListener('click', () => { jobsMode = 'jobs'; renderJobs(); openJobForm(null); });
document.getElementById('jd-edit').addEventListener('click', () => { const j = ledJobs.find(x => x.id === openJobId); if (j) { openJobForm(j); document.getElementById('job-form').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } });
// Deleting a job removes it and its time & mileage log for good; money entries stay, untagged.
document.getElementById('jd-delete').addEventListener('click', async (e) => {
const btn = e.currentTarget; const j = ledJobs.find(x => x.id === openJobId); if (!j) return;
if (btn.dataset.armed !== '1') { btn.dataset.armed = '1'; btn.textContent = 'Confirm delete'; setTimeout(() => { btn.dataset.armed = ''; btn.textContent = 'Delete job'; }, 4000); return; }
btn.disabled = true;
const { error } = await supabaseClient.from('jobs').delete().eq('id', j.id);
btn.disabled = false; btn.dataset.armed = ''; btn.textContent = 'Delete job';
if (error) { alertJob('Could not delete the job. Please try again.'); return; }
openJobId = null; document.getElementById('job-detail').hidden = true;
await loadLedgers();
});
function alertJob(m) { const el_ = document.getElementById('jf-msg'); if (el_) { el_.className = 'form-alert error'; el_.textContent = m; } }
document.getElementById('jf-cancel').addEventListener('click', () => { jobEditId = null; document.getElementById('job-form').hidden = true; });
document.getElementById('job-form').addEventListener('submit', async (e) => {
e.preventDefault();
const name = document.getElementById('jf-name').value.trim();
const start = document.getElementById('jf-start').value;
const qRaw = document.getElementById('jf-quote').value.trim();
const quote = qRaw ? num(qRaw) : null;
setAlert('jf-msg', '');
if (!name) { setAlert('jf-msg', 'Give the job a name.', 'error'); return; }
if (!start) { setAlert('jf-msg', 'Enter a start date.', 'error'); return; }
if (qRaw && !(quote >= 0)) { setAlert('jf-msg', 'Quoted price must be a number.', 'error'); return; }
const rec = {
name, customer_id: document.getElementById('jf-cust-sel').value || null,
customer: document.getElementById('jf-cust-sel').value ? null : (document.getElementById('jf-customer').value.trim() || null),
job_type: document.getElementById('jf-type').value.trim() || null,
start_date: start, end_date: document.getElementById('jf-end').value || null,
quoted_amount: quote, status: document.getElementById('jf-status').value,
notes: document.getElementById('jf-notes').value.trim() || null,
};
const btn = document.getElementById('jf-save'), label = btn.textContent;
setBusy(btn, true, 'Saving…');
try {
const q = jobEditId ? supabaseClient.from('jobs').update(rec).eq('id', jobEditId) : supabaseClient.from('jobs').insert(Object.assign({ client_id: currentClient.id }, rec));
const { error } = await q; if (error) throw error;
jobEditId = null; document.getElementById('job-form').hidden = true;
await loadLedgers();
} catch (err) { setAlert('jf-msg', friendlyError(err), 'error'); }
finally { setBusy(btn, false, label); }
});

// time & miles form
// Optional: start an invoice for this job in Sales (customer, job, and the quoted or usual price filled in)
document.getElementById('jd-invoice-btn').addEventListener('click', () => {
const j = ledJobs.find(x => x.id === openJobId); if (!j) return;
const c = ledCustomers.find(x => x.id === j.customer_id);
const price = j.quoted_amount != null ? Number(j.quoted_amount) : (c && c.default_price != null ? Number(c.default_price) : null);
if (window.salesInvoiceForJob) window.salesInvoiceForJob({ job_id: j.id, customer_id: j.customer_id || '', description: j.name, price, service_date: j.start_date || '' });
});
document.getElementById('jd-time-btn').addEventListener('click', () => {
['tf-worker', 'tf-hours', 'tf-to', 'tf-back', 'tf-notes'].forEach(id => { document.getElementById(id).value = ''; });
document.getElementById('tf-date').value = todayISO();
setAlert('tf-msg', '');
document.getElementById('time-form').hidden = false;
document.getElementById('tf-hours').focus();
});
document.getElementById('tf-cancel').addEventListener('click', () => { document.getElementById('time-form').hidden = true; });
document.getElementById('time-form').addEventListener('submit', async (e) => {
e.preventDefault();
const hours = num(document.getElementById('tf-hours').value || 0);
const to = num(document.getElementById('tf-to').value || 0), back = num(document.getElementById('tf-back').value || 0);
const date = document.getElementById('tf-date').value;
setAlert('tf-msg', '');
if (!date) { setAlert('tf-msg', 'Enter the date.', 'error'); return; }
if (!(hours >= 0 && hours <= 24)) { setAlert('tf-msg', 'Hours must be between 0 and 24.', 'error'); return; }
if (!(to >= 0) || !(back >= 0)) { setAlert('tf-msg', 'Miles must be numbers.', 'error'); return; }
if (!hours && !to && !back) { setAlert('tf-msg', 'Enter hours, miles, or both.', 'error'); return; }
const btn = document.getElementById('tf-save'), label = btn.textContent;
setBusy(btn, true, 'Saving…');
try {
const { error } = await supabaseClient.from('job_time').insert({
client_id: currentClient.id, job_id: openJobId, work_date: date,
worker: document.getElementById('tf-worker').value.trim() || null,
hours: Math.round(hours * 100) / 100, miles_to: Math.round(to * 10) / 10, miles_back: Math.round(back * 10) / 10,
notes: document.getElementById('tf-notes').value.trim() || null,
});
if (error) throw error;
document.getElementById('time-form').hidden = true;
await loadLedgers();
} catch (err) { setAlert('tf-msg', friendlyError(err), 'error'); }
finally { setBusy(btn, false, label); }
});

// =====================================================================
// Get Started: onboarding wizard + setup checklist
// Tables: client_onboarding (progress + answers), client_profiles,
// setup_items (recommendations). Submit runs public.submit_onboarding().
// =====================================================================
const ONB_STEPS = ['About you', 'Business', 'Tax IDs', 'Money setup', 'Documents', 'Review'];
const ONB_QS = [
  { k: 'biz_checking', q: 'Do you have a checking account used only for the business?', opts: [['yes', 'Yes'], ['no', 'No']] },
  { k: 'bank_names', q: 'Which bank(s) does your business money go through?', text: 'e.g. Pinnacle Bank, Chase', hint: 'Include a personal account if that’s what you use for the business. Bank names only, never account numbers.' },
  { k: 'mixes_personal', q: 'Do you pay for any business expenses with a personal account or card?', hint: 'Answer Yes even if it’s only now and then, or if you don’t have a business account yet.', opts: [['yes', 'Yes'], ['no', 'No']] },
  { k: 'tax_savings', q: 'Do you set money aside for taxes in its own savings account?', opts: [['yes', 'Yes'], ['no', 'No']] },
  { k: 'takes_cards', q: 'Can customers pay you by card or online?', opts: [['yes', 'Yes'], ['no', 'No']] },
  { k: 'processors', q: 'How do customers pay you?', multi: true, hint: 'Choose all that apply.', opts: [['stripe', 'Stripe'], ['square', 'Square'], ['paypal', 'PayPal'], ['venmo', 'Venmo / Cash App'], ['zelle', 'Zelle'], ['ach', 'Bank transfer'], ['cash', 'Cash & checks'], ['other', 'Other']] },
  { k: 'sales_tax', q: 'Do you sell products or services that could be subject to sales tax?', opts: [['yes', 'Yes'], ['no', 'No'], ['unsure', 'Not sure']] },
  { k: 'workers', q: 'Who works in the business?', hint: 'Contractors get a 1099; employees are on payroll (W-2).', opts: [['just_me', 'Just me'], ['contractors', 'Me and contractors'], ['employees', 'Me and employees'], ['both', 'Contractors and employees']] },
  { k: 'vehicle', q: 'Do you drive for the business (to jobs, for supplies, to meet clients)?', opts: [['yes', 'Yes'], ['no', 'No']] },
  { k: 'software', q: 'How do you keep your books today?', opts: [['none', 'Nothing yet'], ['spreadsheet', 'Spreadsheet'], ['quickbooks', 'QuickBooks'], ['other', 'Other software']] },
  { k: 'last_return', q: 'Has the business filed a tax return before?', opts: [['yes', 'Yes'], ['first_year', 'No, this is the first year'], ['unsure', 'Not sure']] },
  { k: 'goals', q: 'What do you most want help with?', area: true, text: 'e.g. Knowing what I owe in taxes, cleaning up last year, getting paid faster' },
];
const ONB_DOCS = [
  { k: 'EIN letter', d: 'IRS letter CP 575 or 147C showing your EIN.' },
  { k: 'Formation documents', d: 'Articles of organization or incorporation, operating agreement.' },
  { k: 'Prior tax return', d: "Last year's business return, or your Schedule C." },
  { k: 'Bank statements', d: 'The last 3 months of business bank statements.' },
  { k: 'Sales tax permit', d: 'Only if you have one.' },
];
const PROFILE_FIELDS = ['owner_first_name', 'owner_last_name', 'owner_email', 'owner_phone', 'owner_address', 'business_legal_name', 'dba_name', 'entity_type', 'industry', 'business_email', 'business_phone', 'business_address', 'formation_state', 'formation_date', 'fiscal_year_end', 'sales_tax_permit'];

let onb = null;          // client_onboarding row (or null)
let onbProfile = {};     // client_profiles row
let onbDocs = [];        // categories uploaded
let onbStep = 1;
let setupItems = [];

async function loadOnboarding() {
  const cid = currentClient.id;
  const [o, p, d, s] = await Promise.all([
    supabaseClient.from('client_onboarding').select('*').eq('client_id', cid).maybeSingle(),
    supabaseClient.from('client_profiles').select(PROFILE_FIELDS.concat(['ein_last4', 'ssn_last4']).join(',')).eq('client_id', cid).maybeSingle(),
    supabaseClient.from('documents').select('category').eq('client_id', cid).eq('direction', 'client_upload'),
    supabaseClient.from('setup_items').select('*').eq('client_id', cid).order('sort_order').order('created_at'),
  ]);
  if (o.error && p.error) return; // tables unavailable: leave the dashboard as-is
  onb = (!o.error && o.data) || null;
  onbProfile = (!p.error && p.data) || {};
  if (!onbProfile.business_legal_name) onbProfile.business_legal_name = currentClient.business_name;
  if (!onbProfile.owner_email) onbProfile.owner_email = currentUser.email || '';
  onbDocs = ((!d.error && d.data) || []).map(r => r.category).filter(Boolean);
  setupItems = (!s.error && s.data) || [];
  onbStep = onb ? Math.min(Math.max(onb.current_step || 1, 1), 6) : 1;
  buildOnbChrome();
  renderOnb();
  renderSetupCard();
  renderOnbBanner();
}

const onbApproved = () => !!(onb && onb.approved_at);
const onbSubmitted = () => !!(onb && onb.submitted_at);

function renderOnbBanner() {
  const nav = document.getElementById('nav-start');
  const banner = document.getElementById('onb-banner');
  if (onbApproved()) { nav.hidden = true; banner.hidden = true; return; }
  nav.hidden = false;
  const done = onbSubmitted() ? 6 : Math.max(onbStep - 1, 0);
  document.getElementById('onb-banner-fill').style.width = `${Math.round(done / 6 * 100)}%`;
  if (onbSubmitted()) {
    document.getElementById('onb-banner-title').textContent = "We're reviewing your setup";
    document.getElementById('onb-banner-copy').textContent = 'Your answers are in. We\'ll reach out within two business days. You can still make changes.';
    document.getElementById('onb-banner-btn').textContent = 'View your setup';
  } else if (onb) {
    document.getElementById('onb-banner-title').textContent = 'Finish setting up your account';
    document.getElementById('onb-banner-copy').textContent = `Step ${onbStep} of 6: ${ONB_STEPS[onbStep - 1]}. Your progress is saved.`;
    document.getElementById('onb-banner-btn').textContent = 'Continue setup';
  } else {
    document.getElementById('onb-banner-title').textContent = 'Set up your account';
    document.getElementById('onb-banner-copy').textContent = 'Six short steps, about 10 minutes. Tell us about your business so we can set up your books and tax plan.';
    document.getElementById('onb-banner-btn').textContent = 'Get started';
  }
  banner.hidden = false;
}

function buildOnbChrome() {
  // stepper
  const ol = document.getElementById('onb-steps');
  ol.textContent = '';
  ONB_STEPS.forEach((name, i) => {
    const li = el('li'); li.dataset.step = String(i + 1);
    const b = el('button', 'onb-dot'); b.type = 'button';
    b.appendChild(el('span', 'onb-num', String(i + 1)));
    b.appendChild(el('span', 'onb-name', name));
    b.addEventListener('click', () => { if (i + 1 <= maxReachable()) goStep(i + 1, true); });
    li.appendChild(b); ol.appendChild(li);
  });
  // questions
  const box = document.getElementById('onb-qs');
  box.textContent = '';
  const ans = (onb && onb.answers) || {};
  ONB_QS.forEach(q => {
    const f = el('fieldset', 'onb-q'); f.dataset.k = q.k;
    f.appendChild(el('legend', null, q.q));
    if (q.hint) f.appendChild(el('p', 'onb-hint', q.hint));
    if (q.opts) {
      const row = el('div', 'chips');
      q.opts.forEach(([v, label]) => {
        const lab = el('label', 'chip');
        const inp = document.createElement('input');
        inp.type = q.multi ? 'checkbox' : 'radio'; inp.name = 'q_' + q.k; inp.value = v;
        const cur = ans[q.k];
        inp.checked = q.multi ? Array.isArray(cur) && cur.includes(v) : cur === v;
        lab.append(inp, el('span', null, label));
        row.appendChild(lab);
      });
      f.appendChild(row);
    } else {
      const inp = document.createElement(q.area ? 'textarea' : 'input');
      if (!q.area) inp.type = 'text';
      inp.name = 'q_' + q.k; inp.maxLength = q.area ? 1000 : 160; inp.placeholder = q.text || '';
      inp.className = 'onb-text'; inp.value = typeof ans[q.k] === 'string' ? ans[q.k] : '';
      inp.setAttribute('aria-label', q.q);
      f.appendChild(inp);
    }
    box.appendChild(f);
  });
  // profile fields
  document.querySelectorAll('.onb-step [name]').forEach(inp => {
    if (PROFILE_FIELDS.includes(inp.name) && onbProfile[inp.name] != null) inp.value = onbProfile[inp.name];
  });
  renderTaxIdState();
  renderOnbDocs();
}

function maxReachable() { return onbSubmitted() ? 6 : Math.max(onbStep, (onb && onb.current_step) || 1); }

function renderOnb() {
  document.querySelectorAll('.onb-step').forEach(s => { s.hidden = Number(s.dataset.step) !== onbStep; });
  document.querySelectorAll('#onb-steps li').forEach(li => {
    const n = Number(li.dataset.step);
    li.className = n === onbStep ? 'on' : (n < maxReachable() || onbSubmitted() ? 'done' : '');
    const b = li.querySelector('button');
    b.disabled = n > maxReachable();
    if (n === onbStep) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
  });
  document.getElementById('onb-count').textContent = onbSubmitted() ? 'Submitted' : `Step ${onbStep} of 6`;
  document.getElementById('onb-submitted').hidden = !onbSubmitted();
  document.getElementById('onb-back').hidden = onbStep === 1;
  const next = document.getElementById('onb-next');
  next.textContent = onbStep === 6 ? (onbSubmitted() ? 'Resubmit changes' : 'Submit') : 'Save and continue';
  document.getElementById('onb-later').hidden = onbStep === 6;
  if (onbStep === 6) renderReview();
}

function goStep(n, scroll) {
  onbStep = n; setAlert('onb-msg', ''); renderOnb();
  if (scroll) document.getElementById('onb-title').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function collectProfile(stepEl) {
  const out = {};
  stepEl.querySelectorAll('[name]').forEach(inp => {
    if (!PROFILE_FIELDS.includes(inp.name)) return;
    const v = inp.value.trim();
    out[inp.name] = v === '' ? null : v;
  });
  return out;
}

function collectAnswers() {
  const ans = Object.assign({}, (onb && onb.answers) || {});
  ONB_QS.forEach(q => {
    if (q.opts && q.multi) ans[q.k] = Array.from(document.querySelectorAll(`[name="q_${q.k}"]:checked`)).map(i => i.value);
    else if (q.opts) { const c = document.querySelector(`[name="q_${q.k}"]:checked`); if (c) ans[q.k] = c.value; }
    else { const v = document.querySelector(`[name="q_${q.k}"]`).value.trim(); ans[q.k] = v; }
  });
  return ans;
}

function validateStep(n) {
  const stepEl = document.querySelector(`.onb-step[data-step="${n}"]`);
  let bad = null;
  stepEl.querySelectorAll('[required]').forEach(inp => {
    const empty = !inp.value.trim();
    const badEmail = inp.type === 'email' && inp.value.trim() && !emailOk(inp.value.trim());
    inp.toggleAttribute('aria-invalid', empty || badEmail);
    if ((empty || badEmail) && !bad) bad = { inp, msg: badEmail ? 'Check the email address.' : 'Fill in the fields marked *.' };
  });
  stepEl.querySelectorAll('input[type="email"]:not([required])').forEach(inp => {
    const badEmail = inp.value.trim() && !emailOk(inp.value.trim());
    inp.toggleAttribute('aria-invalid', !!badEmail);
    if (badEmail && !bad) bad = { inp, msg: 'Check the email address.' };
  });
  if (bad) { setAlert('onb-msg', bad.msg, 'error'); bad.inp.focus(); return false; }
  return true;
}

async function saveStep(n, nextStep) {
  const cid = currentClient.id;
  const stepEl = document.querySelector(`.onb-step[data-step="${n}"]`);
  if (n <= 3) {
    const prof = collectProfile(stepEl);
    if (Object.keys(prof).length) {
      const { error } = await supabaseClient.from('client_profiles').upsert(Object.assign({ client_id: cid }, prof), { onConflict: 'client_id' });
      if (error) throw error;
      Object.assign(onbProfile, prof);
    }
  }
  const row = { client_id: cid, current_step: Math.max(nextStep, (onb && onb.current_step) || 1), answers: n === 4 ? collectAnswers() : ((onb && onb.answers) || {}) };
  const { data, error } = await supabaseClient.from('client_onboarding').upsert(row, { onConflict: 'client_id' }).select('*').single();
  if (error) throw error;
  onb = data;
}

async function onbNext(later) {
  const btn = document.getElementById(later ? 'onb-later' : 'onb-next');
  const label = btn.textContent;
  setAlert('onb-msg', '');
  if (onbStep < 6 && !validateStep(onbStep)) return;
  setBusy(btn, true, label);
  try {
    if (onbStep < 6) {
      await saveStep(onbStep, later ? onbStep : onbStep + 1);
      if (later) { setAlert('onb-msg', 'Saved. Pick up where you left off any time.', 'success'); }
      else goStep(onbStep + 1, true);
    } else {
      const { error } = await supabaseClient.rpc('submit_onboarding', { p_client: currentClient.id });
      if (error) throw error;
      await loadOnboarding();
      goStep(6, true);
      setAlert('onb-msg', 'Submitted. Thank you! Your setup checklist is ready.', 'success');
    }
    renderOnbBanner();
  } catch (e) {
    const m = (e && e.message) || '';
    setAlert('onb-msg', m.startsWith('Please add') ? m + '.' : friendlyError(e), 'error');
  } finally { setBusy(btn, false, label); renderOnb(); }
}

// ---- Tax IDs ----
function renderTaxIdState() {
  [['ein', onbProfile.ein_last4], ['ssn', onbProfile.ssn_last4]].forEach(([f, last4]) => {
    const p = document.getElementById(`onb-${f}-on`);
    p.textContent = last4 ? `On file: ending in ${last4}` : '';
    p.className = 'taxid-on' + (last4 ? ' ok' : '');
  });
}
async function saveTaxId(field, btn) {
  const inp = document.getElementById(`onb-${field}`);
  const digits = inp.value.replace(/\D/g, '');
  setAlert('onb-msg', '');
  if (digits.length !== 9) { setAlert('onb-msg', `${field.toUpperCase()} must be 9 digits.`, 'error'); inp.focus(); return; }
  const label = btn.textContent; setBusy(btn, true, label);
  try {
    if (!onb) await saveStep(3, 3);
    const { error } = await supabaseClient.rpc('set_tax_id', { p_client: currentClient.id, p_field: field, p_value: digits });
    if (error) throw error;
    inp.value = '';
    onbProfile[field + '_last4'] = digits.slice(-4);
    renderTaxIdState();
    setAlert('onb-msg', `${field.toUpperCase()} saved and encrypted.`, 'success');
  } catch (e) { setAlert('onb-msg', friendlyError(e), 'error'); }
  finally { setBusy(btn, false, label); }
}

// ---- Documents ----
function renderOnbDocs() {
  const ul = document.getElementById('onb-docs');
  ul.textContent = '';
  ONB_DOCS.forEach((doc, i) => {
    const have = onbDocs.filter(c => c === doc.k).length;
    const li = el('li', have ? 'have' : '');
    const txt = el('div', 'onb-doc-txt');
    txt.appendChild(el('span', 'onb-doc-k', doc.k));
    txt.appendChild(el('span', 'onb-doc-d', doc.d));
    li.appendChild(el('span', 'ck', have ? '✓' : '○'));
    li.appendChild(txt);
    const ctl = el('div', 'onb-doc-ctl');
    if (have) ctl.appendChild(el('span', 'onb-doc-have', have === 1 ? 'Uploaded' : `${have} uploaded`));
    const id = 'onb-file-' + i;
    const inp = document.createElement('input'); inp.type = 'file'; inp.id = id; inp.className = 'sr-file';
    inp.accept = 'image/*,application/pdf'; inp.multiple = true;
    const lab = el('label', 'btn-plain btn-sm onb-up', have ? 'Add more' : 'Upload'); lab.htmlFor = id;
    inp.addEventListener('change', () => uploadOnbDocs(doc.k, inp, lab));
    ctl.append(inp, lab);
    li.appendChild(ctl);
    ul.appendChild(li);
  });
}
async function uploadOnbDocs(category, inp, lab) {
  const files = Array.from(inp.files || []);
  if (!files.length) return;
  setAlert('onb-msg', '');
  for (const f of files) {
    if (f.size > MAX_FILE_BYTES) { setAlert('onb-msg', `${f.name} is larger than 25 MB.`, 'error'); return; }
    if (!(f.type === 'application/pdf' || f.type.startsWith('image/'))) { setAlert('onb-msg', `${f.name}: please upload a PDF or a photo.`, 'error'); return; }
  }
  lab.textContent = 'Uploading…';
  try {
    for (const f of files) {
      const path = `${currentClient.id}/onboarding/${Date.now()}_${sanitizeFilename(f.name)}`;
      const up = await supabaseClient.storage.from(DOCS_BUCKET).upload(path, f);
      if (up.error) throw up.error;
      const ins = await supabaseClient.from('documents').insert({ client_id: currentClient.id, filename: f.name, storage_path: path, category, direction: 'client_upload', status: 'pending' });
      if (ins.error) throw ins.error;
      onbDocs.push(category);
    }
    setAlert('onb-msg', `${files.length === 1 ? 'File' : files.length + ' files'} uploaded.`, 'success');
    if (typeof loadDocuments === 'function') loadDocuments();
  } catch (e) { setAlert('onb-msg', friendlyError(e), 'error'); }
  renderOnbDocs();
}

// ---- Review ----
function renderReview() {
  const dl = document.getElementById('onb-review');
  dl.textContent = '';
  const p = onbProfile, a = (onb && onb.answers) || {};
  const name = [p.owner_first_name, p.owner_last_name].filter(Boolean).join(' ');
  const yn = (v) => ({ yes: 'Yes', no: 'No', unsure: 'Not sure' }[v] || '');
  const label = (k) => { const q = ONB_QS.find(x => x.k === k); const o = q && q.opts && q.opts.find(([v]) => v === a[k]); return o ? o[1] : ''; };
  const rows = [
    ['Owner', name, 1, true], ['Email', p.owner_email || p.business_email, 1, true], ['Phone', p.owner_phone, 1],
    ['Business', p.business_legal_name ? p.business_legal_name + (p.dba_name ? ` (DBA ${p.dba_name})` : '') : '', 2, true], ['Entity type', p.entity_type, 2, true],
    ['Industry', p.industry, 2], ['Business address', p.business_address, 2],
    ['EIN', p.ein_last4 ? `Ending in ${p.ein_last4}` : '', 3], ['SSN', p.ssn_last4 ? `Ending in ${p.ssn_last4}` : '', 3],
    ['Business checking', yn(a.biz_checking), 4], ['Tax savings account', yn(a.tax_savings), 4], ['Takes card payments', yn(a.takes_cards), 4],
    ['Who works in the business', label('workers'), 4], ['Sales tax', yn(a.sales_tax), 4],
    ['Documents', `${new Set(onbDocs.filter(c => ONB_DOCS.some(d => d.k === c))).size} of ${ONB_DOCS.length} uploaded`, 5],
  ];
  rows.forEach(([k, v, step, req]) => {
    const missing = !v || !String(v).trim();
    const dt = el('dt', null, k);
    const dd = el('dd', missing && req ? 'need' : (missing ? 'muted' : ''));
    dd.appendChild(el('span', null, missing ? (req ? 'Required' : (step === 4 ? 'Not answered' : 'Not provided')) : String(v)));
    const edit = el('button', 'link-edit', 'Edit'); edit.type = 'button';
    edit.setAttribute('aria-label', `Edit ${k}`);
    edit.addEventListener('click', () => goStep(step, true));
    dd.appendChild(edit);
    dl.append(dt, dd);
  });
}

// ---- Setup checklist (rail) ----
const SETUP_DONE_SHOW_DAYS = 14; // after everything is done, show "Setup complete" this long, then hide the card
function renderSetupCard() {
  const card = document.getElementById('setup-card');
  if (!setupItems.length) { card.hidden = true; return; }
  const live = setupItems.filter(i => i.status !== 'skipped');
  const done = live.filter(i => i.status === 'done').length;
  card.classList.toggle('setup-complete', live.length > 0 && done === live.length);
  if (live.length && done === live.length) {
    const last = Math.max(...live.map(i => Date.parse(i.completed_at || i.created_at) || 0));
    if (Date.now() - last > SETUP_DONE_SHOW_DAYS * 864e5) { card.hidden = true; return; }
  }
  document.getElementById('setup-fill').style.width = `${live.length ? Math.round(done / live.length * 100) : 0}%`;
  document.getElementById('setup-count').textContent = live.length && done === live.length ? `All ${live.length} done. Your setup is complete.` : `${done} of ${live.length} complete`;
  const list = document.getElementById('setup-list');
  list.textContent = '';
  live.slice().sort((x, y) => (x.status === 'done') - (y.status === 'done') || x.sort_order - y.sort_order).forEach(i => {
    const isDone = i.status === 'done';
    const li = el('li', isDone ? 'done' : (i.owner === 'client' ? 'needs-you' : 'pending'));
    if (i.owner === 'client' && i.key !== 'two_step') {
      const b = el('button', 'ck ck-btn', isDone ? '✓' : '○'); b.type = 'button';
      b.setAttribute('aria-label', isDone ? `Mark "${i.title}" not done` : `Mark "${i.title}" done`);
      b.addEventListener('click', () => toggleSetupItem(i, b));
      li.appendChild(b);
    } else li.appendChild(el('span', 'ck', isDone ? '✓' : '○'));
    const t = el('span', 'setup-txt');
    t.appendChild(el('span', 'setup-title', i.title));
    if (i.detail && !isDone) t.appendChild(el('span', 'setup-detail', i.detail));
    if (i.key === 'two_step' && !isDone) { const a = el('a', 'setup-link', 'Go to Security →'); a.href = '#security'; t.appendChild(a); }
    li.appendChild(t);
    if (!isDone) li.appendChild(el('span', 'ck-tag' + (i.owner === 'hcm' ? ' hcm' : ''), i.owner === 'hcm' ? 'JC Hansen Capital' : 'You'));
    list.appendChild(li);
  });
  card.hidden = false;
}
// Two-step item follows the account's real 2-step state (Security tab).
async function syncTwoStepItem(on) {
  const item = setupItems.find(i => i.key === 'two_step');
  if (!item || item.status === 'skipped' || (item.status === 'done') === on) return;
  const { data, error } = await supabaseClient.from('setup_items').update({ status: on ? 'done' : 'open' }).eq('id', item.id).select('*').single();
  if (!error && data) { Object.assign(item, data); renderSetupCard(); }
}
async function toggleSetupItem(item, btn) {
  btn.disabled = true;
  const status = item.status === 'done' ? 'open' : 'done';
  const { data, error } = await supabaseClient.from('setup_items').update({ status }).eq('id', item.id).select('*').single();
  btn.disabled = false;
  if (error) return;
  Object.assign(item, data);
  renderSetupCard();
}

// ---- wiring ----
document.getElementById('onb-next').addEventListener('click', () => onbNext(false));
document.getElementById('onb-later').addEventListener('click', () => onbNext(true));
document.getElementById('onb-back').addEventListener('click', () => goStep(Math.max(onbStep - 1, 1), true));
document.querySelectorAll('[data-taxid]').forEach(b => b.addEventListener('click', () => saveTaxId(b.dataset.taxid, b)));
document.querySelectorAll('.onb-step').forEach(f => f.addEventListener('submit', (e) => { e.preventDefault(); onbNext(false); }));

// ---------- Email notification preferences (Security tab) ----------
async function loadNotifPrefs() {
  const { data } = await supabaseClient.from('notification_prefs').select('reminders, updates').eq('user_id', currentUser.id).maybeSingle();
  document.getElementById('np-reminders').checked = data ? data.reminders : true;
  document.getElementById('np-updates').checked = data ? data.updates : true;
}
async function saveNotifPrefs() {
  const reminders = document.getElementById('np-reminders').checked;
  const updates = document.getElementById('np-updates').checked;
  const { error } = await supabaseClient.from('notification_prefs').upsert({ user_id: currentUser.id, reminders, updates, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
  setAlert('np-msg', error ? friendlyError(error) : 'Saved.', error ? 'error' : 'success');
}
['np-reminders', 'np-updates'].forEach(id => document.getElementById(id).addEventListener('change', saveNotifPrefs));

// ---------- Face ID / passkeys (Security tab) ----------
async function passkeysEnabled() {
  if (!window.PublicKeyCredential) return false;
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/settings`, { headers: { apikey: SUPABASE_ANON_KEY } });
    return r.ok && !!(await r.json()).passkeys_enabled;
  } catch (e) { return false; }
}
async function loadPasskeys() {
  if (!(await passkeysEnabled())) return;
  document.getElementById('pk-panel').hidden = false;
  const list = document.getElementById('pk-list');
  const { data, error } = await supabaseClient.auth.passkey.list();
  list.textContent = '';
  if (error) { setAlert('pk-msg', friendlyError(error), 'error'); return; }
  const keys = data || [];
  if (!keys.length) { list.appendChild(el('li', 'pk-empty', 'No passkeys yet.')); return; }
  keys.forEach(k => {
    const li = el('li', 'pk-item');
    const t = el('span', 'pk-txt');
    t.appendChild(el('strong', null, k.friendly_name || 'Passkey'));
    t.appendChild(el('span', 'notif-hint', `Added ${fmtDate(k.created_at, { month: 'short', day: 'numeric', year: 'numeric' })}` + (k.last_used_at ? ` · last used ${fmtDate(k.last_used_at, { month: 'short', day: 'numeric' })}` : '')));
    const rm = el('button', 'btn-plain btn-sm', 'Remove');
    rm.type = 'button';
    rm.setAttribute('aria-label', `Remove ${k.friendly_name || 'passkey'}`);
    let armed = false;
    rm.addEventListener('click', async () => {
      if (!armed) { armed = true; rm.textContent = 'Click again to remove'; setTimeout(() => { armed = false; rm.textContent = 'Remove'; }, 5000); return; }
      rm.disabled = true;
      const { error: e2 } = await supabaseClient.auth.passkey.delete({ passkeyId: k.id });
      if (e2) { setAlert('pk-msg', friendlyError(e2), 'error'); rm.disabled = false; return; }
      setAlert('pk-msg', 'Passkey removed.', 'success');
      loadPasskeys();
    });
    li.append(t, rm);
    list.appendChild(li);
  });
}
document.getElementById('pk-add-btn').addEventListener('click', async () => {
  const btn = document.getElementById('pk-add-btn');
  setAlert('pk-msg', '');
  btn.disabled = true;
  const { error } = await supabaseClient.auth.registerPasskey();
  btn.disabled = false;
  if (error) {
    const m = String(error.code || error.message || '');
    setAlert('pk-msg', /abort|cancel|NotAllowed/i.test(m) ? 'Cancelled. Nothing was added.' : (/exist|duplicate|InvalidState/i.test(m) ? 'This device already has a passkey for your account.' : friendlyError(error)), 'error');
    return;
  }
  setAlert('pk-msg', 'Done. Next time, tap “Sign in with Face ID or passkey” on the login page.', 'success');
  loadPasskeys();
});

// ---------- Book a call (Calendly inside the portal) ----------
const CALENDLY = 'https://calendly.com/jorgen-hansencapitalmanagement/30min';
function openBooking() {
  const dlg = document.getElementById('book-dlg');
  const frame = document.getElementById('book-frame');
  if (!frame.src) {
    const p = new URLSearchParams({ embed_domain: location.hostname, embed_type: 'Inline', hide_gdpr_banner: '1', hide_landing_page_details: '1',
      background_color: '0a1424', text_color: 'f4f0e6', primary_color: 'd4af37' });
    const prof = (typeof onbProfile === 'object' && onbProfile) || {};
    const name = [prof.owner_first_name, prof.owner_last_name].filter(Boolean).join(' ');
    if (name) p.set('name', name);
    if (currentUser && currentUser.email) p.set('email', currentUser.email);
    frame.src = `${CALENDLY}?${p.toString()}`;
  }
  if (typeof dlg.showModal === 'function') dlg.showModal(); else window.open(CALENDLY, '_blank', 'noopener');
}
document.getElementById('book-btn').addEventListener('click', (e) => {
  if (typeof HTMLDialogElement === 'undefined') return; // old browsers: follow the link
  e.preventDefault(); openBooking();
});
document.getElementById('book-close').addEventListener('click', () => document.getElementById('book-dlg').close());
document.getElementById('book-dlg').addEventListener('click', (e) => { if (e.target.id === 'book-dlg') e.target.close(); });

// ---------- Product tour ----------
const TOUR = [
  { sel: '.portal-nav a[href="#overview"]', title: 'Your numbers at a glance', text: 'Overview shows your latest month: revenue, expenses, net income, cash and runway, with trends and a note from us each month.' },
  { sel: '.portal-nav a[href="#pnl"]', title: 'Profit & loss', text: 'Your income statement month by month, with year-to-date totals.' },
  { sel: '.portal-nav a[href="#cash"]', title: 'Cash', text: 'Where your money went each month, and how your cash balance is trending.' },
  { sel: '.portal-nav a[href="#ledgers"]', title: 'Ledgers', text: 'Log cash and checks, jobs, hours and miles here. We review every entry and post it to your books.' },
  { sel: '.portal-nav a[href="#reports"]', title: 'Reports', text: 'Your monthly financial package and analyses land here. We’ll email you when something new is posted.' },
  { sel: '.portal-nav a[href="#documents"]', title: 'Documents', text: 'Send us receipts, statements and anything else. Everything is stored encrypted.' },
  { sel: '.portal-nav a[href="#security"]', title: 'Security', text: 'Turn on two-step verification, add Face ID, and choose which emails you get.' },
  { sel: '#book-card', title: 'Questions? Book a call', text: 'Pick a time with us right here, any time you want to go over your numbers or plan for taxes.' },
];
let tourI = 0, tourLastFocus = null;
function tourShow(i) {
  tourI = i;
  const s = TOUR[i];
  const target = document.querySelector(s.sel);
  if (!target || target.offsetParent === null) { if (i < TOUR.length - 1) return tourShow(i + 1); return tourEnd(true); }
  target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'auto' });
  document.getElementById('tour-step').textContent = `${i + 1} of ${TOUR.length}`;
  document.getElementById('tour-title').textContent = s.title;
  document.getElementById('tour-text').textContent = s.text;
  document.getElementById('tour-back').hidden = i === 0;
  document.getElementById('tour-next').textContent = i === TOUR.length - 1 ? 'Done' : 'Next';
  requestAnimationFrame(() => tourPlace(target));
}
function tourPlace(target) {
  const r = target.getBoundingClientRect(), pad = 6;
  const ring = document.getElementById('tour-ring'), card = document.getElementById('tour-card');
  Object.assign(ring.style, { top: `${r.top - pad}px`, left: `${r.left - pad}px`, width: `${r.width + pad * 2}px`, height: `${r.height + pad * 2}px` });
  const cw = Math.min(360, window.innerWidth - 32), ch = card.offsetHeight || 180;
  let top = r.bottom + 14;
  if (top + ch > window.innerHeight - 12) top = Math.max(12, r.top - ch - 14);
  const left = Math.min(Math.max(16, r.left + r.width / 2 - cw / 2), window.innerWidth - cw - 16);
  Object.assign(card.style, { top: `${top}px`, left: `${left}px`, width: `${cw}px` });
  document.getElementById('tour-next').focus();
}
function tourStart() {
  if (location.hash && location.hash !== '#overview') location.hash = '#overview';
  tourLastFocus = document.activeElement;
  document.getElementById('tour').hidden = false;
  document.body.classList.add('touring');
  tourShow(0);
}
async function tourEnd(done) {
  document.getElementById('tour').hidden = true;
  document.body.classList.remove('touring');
  if (tourLastFocus && tourLastFocus.focus) tourLastFocus.focus();
  try { localStorage.setItem('hcm_tour_done', '1'); } catch (e) { /* private mode */ }
  if (!(currentUser.user_metadata || {}).tour_done) {
    const { data } = await supabaseClient.auth.updateUser({ data: { tour_done: true } });
    if (data && data.user) currentUser = data.user;
  }
}
document.getElementById('tour-next').addEventListener('click', () => (tourI < TOUR.length - 1 ? tourShow(tourI + 1) : tourEnd(true)));
document.getElementById('tour-back').addEventListener('click', () => tourShow(Math.max(0, tourI - 1)));
document.getElementById('tour-skip').addEventListener('click', () => tourEnd(false));
document.getElementById('tour-btn').addEventListener('click', tourStart);
document.addEventListener('keydown', (e) => {
  if (document.getElementById('tour').hidden) return;
  if (e.key === 'Escape') tourEnd(false);
  else if (e.key === 'ArrowRight') document.getElementById('tour-next').click();
  else if (e.key === 'ArrowLeft' && tourI > 0) tourShow(tourI - 1);
});
window.addEventListener('resize', () => { if (!document.getElementById('tour').hidden) tourShow(tourI); });

// First visit: once setup is submitted (or not needed), show the tour on the Overview tab.
function maybeAutoTour() {
  let seen = false;
  try { seen = localStorage.getItem('hcm_tour_done') === '1'; } catch (e) { /* ignore */ }
  if (seen || (currentUser.user_metadata || {}).tour_done) return;
  const setupPending = typeof onb !== 'undefined' && currentClient.engagement_status === 'onboarding' && !(onb && (onb.submitted_at || onb.approved_at));
  const onOverview = !location.hash || location.hash === '#overview';
  if (!setupPending && onOverview) setTimeout(tourStart, 600);
}

// ---------- Staff "View as client" (read-only) ----------
// Staff reach this page from the Workspace. Everything renders exactly as the client sees it,
// but nothing can be changed: write controls are hidden and every write call is refused here.
function enableStaffView() {
  STAFF_VIEW = true;
  document.body.classList.add('staff-view');
  document.getElementById('staff-banner').hidden = false;
  const refuse = () => { throw new Error('Read-only: you’re viewing this client as JC Hansen Capital staff.'); };
  const from = supabaseClient.from.bind(supabaseClient);
  supabaseClient.from = (t) => { const b = from(t); b.insert = refuse; b.update = refuse; b.upsert = refuse; b.delete = refuse; return b; };
  const sfrom = supabaseClient.storage.from.bind(supabaseClient.storage);
  supabaseClient.storage.from = (bucket) => { const b = sfrom(bucket); b.upload = refuse; b.remove = refuse; b.update = refuse; b.move = refuse; return b; };
  const rpc = supabaseClient.rpc.bind(supabaseClient);
  supabaseClient.rpc = (fn, args) => (['staff_status'].includes(fn) ? rpc(fn, args) : refuse());
}

// ---------- Bank & card accounts (Stripe Financial Connections) ----------
// The Stripe script is loaded only when the client clicks "Link", straight from js.stripe.com (Stripe requires that).
async function bankFeed(body) {
  const { data, error } = await supabaseClient.functions.invoke('bank-feed', { body });
  if (error) {
    let m = error.message;
    try { const ctx = error.context; if (ctx) { const j = await ctx.json(); if (j && j.error) m = j.error; } } catch (e) { /* keep */ }
    throw new Error(m);
  }
  if (data && data.error) throw new Error(data.error);
  return data;
}
function loadStripeJs() {
  if (window.Stripe) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://js.stripe.com/v3/';
    s.onload = () => resolve(); s.onerror = () => reject(new Error('Could not load Stripe. Check your connection and try again.'));
    document.head.appendChild(s);
  });
}
async function loadBanks() {
  const list = document.getElementById('bank-list');
  const { data, error } = await supabaseClient.from('bank_accounts')
    .select('id, institution_name, display_name, last4, subcategory, status, last_synced_at').eq('client_id', currentClient.id).order('created_at');
  list.textContent = '';
  if (error) { document.getElementById('bank-panel').hidden = true; return; }
  const rows = (data || []).filter(b => b.status !== 'disconnected');
  if (!rows.length) { list.appendChild(el('li', 'pk-empty', 'No accounts linked yet.')); return; }
  rows.forEach(b => {
    const li = el('li', 'pk-item');
    const t = el('span', 'pk-txt');
    t.appendChild(el('strong', null, `${b.institution_name || 'Bank'} · ${b.display_name || 'Account'}${b.last4 ? ' ••' + b.last4 : ''}`));
    t.appendChild(el('span', 'notif-hint', b.status === 'active'
      ? (b.last_synced_at ? `Connected · last update ${fmtDate(b.last_synced_at, { month: 'short', day: 'numeric' })}` : 'Connected · first transactions arrive within a day')
      : 'Needs attention: link it again'));
    const rm = el('button', 'btn-plain btn-sm', 'Disconnect'); rm.type = 'button';
    let armed = false;
    rm.addEventListener('click', async () => {
      if (!armed) { armed = true; rm.textContent = 'Click again to disconnect'; setTimeout(() => { armed = false; rm.textContent = 'Disconnect'; }, 5000); return; }
      rm.disabled = true;
      try { await bankFeed({ action: 'disconnect', bank_account_id: b.id }); setAlert('bank-msg', 'Disconnected.', 'success'); loadBanks(); }
      catch (e) { setAlert('bank-msg', (e && e.message) || friendlyError(e), 'error'); rm.disabled = false; }
    });
    li.append(t, rm); list.appendChild(li);
  });
}
document.getElementById('bank-add-btn').addEventListener('click', async () => {
  const btn = document.getElementById('bank-add-btn');
  setAlert('bank-msg', ''); setBusy(btn, true, 'Opening…');
  try {
    const s = await bankFeed({ action: 'session' });
    await loadStripeJs();
    const stripe = window.Stripe(s.publishable_key);
    const result = await stripe.collectFinancialConnectionsAccounts({ clientSecret: s.client_secret });
    if (result.error) throw new Error(result.error.message);
    const accts = (result.financialConnectionsSession && result.financialConnectionsSession.accounts) || [];
    if (!accts.length) { setAlert('bank-msg', 'No accounts were linked.', ''); return; }
    const saved = await bankFeed({ action: 'save', session_id: s.session_id });
    setAlert('bank-msg', `Linked ${saved.accounts} account${saved.accounts === 1 ? '' : 's'}. Transactions start arriving within a day.`, 'success');
    loadBanks();
  } catch (e) {
    setAlert('bank-msg', (e && e.message) || friendlyError(e), 'error');
  } finally { setBusy(btn, false, 'Link a bank or card account'); }
});
