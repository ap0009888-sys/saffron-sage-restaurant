import { apiFetch, applySession, loadSession, redirectToLogin, wireLogout } from './session.js';
import { flashBanner, playChime, wireSoundAlerts } from './alerts.js';
import { qrSvg } from './qr.js';

const $ = (selector) => document.querySelector(selector);
const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});

const state = {
  tables: [],
  menu: [],
  requests: [],
  customers: [],
  feedback: [],
  crmTotals: { customers: 0, visits: 0, spend: 0, repeat: 0, averageSpend: 0 },
  filter: '',
  filterSignature: '',
  tab: 'summary',
};

const qrCache = new Map();

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toast(message, isError = false) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    el.hidden = true;
  }, 3000);
}

function timeOf(timestamp) {
  return new Date(timestamp).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
}

function prettyDate(date) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(year, month - 1, day).toLocaleDateString('en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
}

function menuUrl(code) {
  return `${window.location.origin}/menu?table=${encodeURIComponent(code)}`;
}

function qrFor(url) {
  if (!qrCache.has(url)) {
    let markup = '';
    try {
      markup = qrSvg(url, { size: 118, margin: 3 });
    } catch {
      markup = '<span class="muted small">QR unavailable</span>';
    }
    qrCache.set(url, markup);
  }
  return qrCache.get(url);
}

// --- Daily summary --------------------------------------------------------
async function loadSummary() {
  try {
    const query = state.filter ? `?table=${encodeURIComponent(state.filter)}` : '';
    const res = await apiFetch(`/api/admin/summary${query}`);
    if (!res.ok) throw new Error('Could not load today’s summary.');
    render(await res.json());
  } catch (error) {
    toast(error.message, true);
  }
}

function render(data) {
  state.filter = data.table ?? state.filter;

  $('#report-date').textContent = prettyDate(data.date);
  $('#summary-scope').textContent = data.table ? `Table ${data.table}` : 'All tables';
  $('#kpi-orders').textContent = data.totalOrders;
  $('#kpi-orders-note').textContent = `${data.totalOrders} ${data.totalOrders === 1 ? 'bill' : 'bills'} closed today`;
  $('#kpi-revenue').textContent = inr.format(data.revenue);
  $('#kpi-revenue-note').textContent = `Avg bill ${inr.format(data.averageOrderValue)} · Paid ${inr.format(data.paidAmount)} · Unpaid ${inr.format(data.unpaidAmount)}`;
  $('#kpi-cash').textContent = inr.format(data.cash.amount);
  $('#kpi-cash-note').textContent = `${data.cash.orders} ${data.cash.orders === 1 ? 'order' : 'orders'} paid in cash`;
  $('#kpi-upi').textContent = inr.format(data.upi.amount);
  $('#kpi-upi-note').textContent = `${data.upi.orders} ${data.upi.orders === 1 ? 'order' : 'orders'} paid by UPI`;

  const ops = data.ops ?? {};
  if (ops.tablePasscode !== undefined) {
    $('#passcode-value').textContent = ops.tablePasscode || '— — — —';
  }

  const csv = $('#download-csv');
  const query = `date=${encodeURIComponent(data.date)}${data.table ? `&table=${encodeURIComponent(data.table)}` : ''}`;
  csv.href = `/api/admin/export.csv?${query}`;
  csv.setAttribute(
    'download',
    `sales-${data.date}${data.table ? `-${data.table}` : ''}.csv`,
  );

  renderTopItems(data.topItems);
  renderRecent(data.recent);
}

function renderTopItems(items) {
  const list = $('#top-items');
  if (!items.length) {
    list.innerHTML = '<li class="admin-empty">No orders yet today.</li>';
    return;
  }

  const maxQty = Math.max(...items.map((item) => item.qty), 1);
  list.innerHTML = items
    .map(
      (item, index) => `
        <li class="top-row">
          <span class="top-name"><span class="rank">${index + 1}</span>${escapeHtml(item.name)}</span>
          <span class="top-figs"><strong>${item.qty} sold</strong> · ${inr.format(item.revenue)}</span>
          <span class="bar-track"><span class="bar-fill" style="width:${Math.max(6, (item.qty / maxQty) * 100)}%"></span></span>
        </li>`,
    )
    .join('');
}

function renderRecent(orders) {
  const body = $('#recent-orders');
  if (!orders.length) {
    body.innerHTML = '<tr><td colspan="6" class="admin-empty">No orders yet today.</td></tr>';
    return;
  }

  body.innerHTML = orders
    .map(
      (order) => `
        <tr>
          <td class="strong">#${order.orderNumber}</td>
          <td><span class="table-code">${escapeHtml(order.tableCode ?? order.table)}</span></td>
          <td class="strong">${inr.format(order.total)}</td>
          <td>
            <span class="chip ${order.paymentMethod === 'UPI' ? 'upi' : 'cash'}">${order.paymentMethod}</span>
            <span class="chip ${order.paymentStatus === 'Paid' ? 'paid' : 'unpaid'}">${order.paymentStatus}</span>
          </td>
          <td><span class="chip ${order.status.toLowerCase()}">${order.status}</span></td>
          <td class="muted">${timeOf(order.createdAt)}</td>
        </tr>`,
    )
    .join('');
}

function renderTableSales() {
  const body = $('#table-sales');
  if (!state.tables.length) {
    body.innerHTML = '<tr><td colspan="4" class="admin-empty">No tables yet.</td></tr>';
    $('#table-sales-total').textContent = '—';
    return;
  }

  const orders = state.tables.reduce((sum, table) => sum + table.orders, 0);
  const revenue = state.tables.reduce((sum, table) => sum + table.revenue, 0);
  $('#table-sales-total').textContent = `${orders} orders · ${inr.format(revenue)}`;

  body.innerHTML = state.tables
    .map(
      (table) => `
        <tr>
          <td>
            <span class="table-code">${escapeHtml(table.tableCode)}</span>
            <span class="muted small">${escapeHtml(table.label)}</span>
          </td>
          <td>${table.orders}</td>
          <td class="strong">${inr.format(table.revenue)}</td>
          <td>
            <span class="chip ${table.activeOrders > 0 ? 'occupied' : 'free'}">${
              table.activeOrders > 0
                ? `Occupied · ${table.activeOrders}`
                : 'Free'
            }</span>
          </td>
        </tr>`,
    )
    .join('');
}

// --- Table service requests -----------------------------------------------
function waitingFor(timestamp) {
  const minutes = Math.max(0, Math.round((Date.now() - timestamp) / 60000));
  return minutes < 1 ? 'waiting just now' : `waiting ${minutes} min`;
}

async function loadServiceRequests({ announce = false } = {}) {
  const before = new Set(state.requests.map((request) => request.id));
  try {
    const res = await apiFetch('/api/service-requests');
    if (!res.ok) throw new Error('Could not load service requests.');
    const data = await res.json();
    state.requests = data.requests ?? [];
    renderServiceRequests();

    if (announce) {
      const fresh = state.requests.filter((request) => !before.has(request.id));
      if (fresh.length) announceServiceRequests(fresh);
    }
  } catch (error) {
    $('#service-request-list').innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`;
  }
}

// Water, waiter and bill calls get a triple chime — deliberately different from
// the kitchen's double chime.
function announceServiceRequests(fresh) {
  const latest = fresh[fresh.length - 1];
  playChime('service');
  flashBanner({
    title: `Table ${latest.tableCode} — ${latest.label}`,
    detail:
      fresh.length > 1
        ? `${fresh.length} new service requests waiting in Table Service`
        : 'Open the Table Service tab to mark it done',
    tone: 'service',
  });
}

function renderServiceRequests() {
  const list = $('#service-request-list');
  const count = state.requests.length;

  $('#service-count').textContent = count;
  $('#service-count').className = count ? 'count-badge alert' : 'count-badge';
  $('#service-status').textContent = count
    ? `${count} open ${count === 1 ? 'request' : 'requests'}`
    : 'All clear';
  $('#service-status').className = `chip ${count ? 'unpaid' : 'paid'}`;

  if (!count) {
    list.innerHTML =
      '<div class="empty">No open requests — every table is looked after.</div>';
    return;
  }

  list.innerHTML = state.requests
    .map(
      (request) => `
        <article class="alert-banner ${request.type}" data-request="${request.id}">
          <span class="alert-table">${escapeHtml(request.tableCode)}</span>
          <div class="alert-body">
            <p class="alert-label">Table ${escapeHtml(request.tableCode)} — ${escapeHtml(request.label)}</p>
            <p class="alert-meta">${waitingFor(request.createdAt)} · raised at ${timeOf(request.createdAt)}</p>
          </div>
          <button class="btn sm dark" type="button" data-resolve="${request.id}">Mark Done</button>
        </article>`,
    )
    .join('');
}

async function resolveRequest(id) {
  try {
    const res = await apiFetch(`/api/service-requests/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'resolved' }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not close that request.');
    toast(`Table ${data.request.tableCode} request completed`);
    await loadServiceRequests();
  } catch (error) {
    toast(error.message, true);
    await loadServiceRequests();
  }
}

// --- Tables & QR links ----------------------------------------------------
async function loadTables() {
  try {
    const res = await apiFetch('/api/tables?all=1');
    if (!res.ok) throw new Error('Could not load the tables.');
    const data = await res.json();
    state.tables = data.tables ?? [];

    $('#tables-count').textContent = `${state.tables.filter((table) => table.isActive).length} active of ${state.tables.length}`;
    renderSummaryFilter();
    renderTableCards();
    renderTableSales();
  } catch (error) {
    toast(error.message, true);
  }
}

function renderSummaryFilter() {
  const select = $('#summary-table-filter');
  const codes = state.tables.map((table) => table.tableCode);
  if (state.filter && !codes.includes(state.filter)) state.filter = '';

  // Only rebuild on a floor-plan change; refreshing every 15s must not close
  // the dropdown while the owner is choosing a table.
  const signature = codes.join(',');
  if (state.filterSignature !== signature) {
    state.filterSignature = signature;
    select.innerHTML = [
      '<option value="">All tables</option>',
      ...codes.map((code) => `<option value="${escapeHtml(code)}">${escapeHtml(code)}</option>`),
    ].join('');
  }
  select.value = state.filter;
}

function renderTableCards() {
  const grid = $('#table-cards');
  if (!state.tables.length) {
    grid.innerHTML = '<div class="empty">No tables yet — add one above.</div>';
    return;
  }

  grid.innerHTML = state.tables
    .map((table) => {
      const url = menuUrl(table.tableCode);
      const occupied = table.activeOrders > 0;
      return `
        <article class="table-card ${occupied ? 'is-occupied' : 'is-free'} ${table.isActive ? '' : 'is-inactive'}" data-id="${table.id}">
          <div class="table-card-head">
            <span class="table-code">${escapeHtml(table.tableCode)}</span>
            <div class="table-card-title">
              <p class="table-card-label">${escapeHtml(table.label)}</p>
              <p class="muted small">${table.seats} seat${table.seats === 1 ? '' : 's'}</p>
            </div>
            <span class="chip ${occupied ? 'occupied' : 'free'}">${
              occupied ? `Occupied · ${table.activeOrders}` : 'Free'
            }</span>
          </div>

          <dl class="table-metrics">
            <div>
              <dt>Orders today</dt>
              <dd>${table.orders}</dd>
            </div>
            <div>
              <dt>Revenue today</dt>
              <dd>${inr.format(table.revenue)}</dd>
            </div>
          </dl>

          <div class="table-card-actions">
            <button class="btn sm ghost" type="button" data-copy="${escapeHtml(table.tableCode)}">Copy Table Link</button>
            <button class="switch" type="button" role="switch" aria-checked="${table.isActive}"
              aria-label="Toggle ${escapeHtml(table.label)}" data-toggle-table="${table.id}"></button>
            <span class="availability ${table.isActive ? 'on' : ''}">${table.isActive ? 'Active' : 'Inactive'}</span>
          </div>

          <div class="table-qr">
            ${qrFor(url)}
            <p class="table-qr-url">${escapeHtml(url)}</p>
          </div>
        </article>`;
    })
    .join('');
}

async function copyTableLink(code) {
  const url = menuUrl(code);
  try {
    if (!navigator.clipboard?.writeText) throw new Error('no clipboard');
    await navigator.clipboard.writeText(url);
  } catch {
    // Plain-http origins and older browsers have no async clipboard API.
    const field = document.createElement('textarea');
    field.value = url;
    field.setAttribute('readonly', '');
    field.style.position = 'fixed';
    field.style.opacity = '0';
    document.body.append(field);
    field.select();
    let copied = false;
    try {
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    }
    field.remove();
    if (!copied) {
      toast(`Copy failed — the link is ${url}`, true);
      return;
    }
  }
  toast(`Table ${code} link copied`);
}

async function toggleTable(id) {
  const table = state.tables.find((entry) => entry.id === id);
  if (!table) return;

  try {
    const res = await apiFetch(`/api/tables/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isActive: !table.isActive }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not update the table.');
    toast(`${data.table.tableCode} is now ${data.table.isActive ? 'active' : 'inactive'}`);
    await loadTables();
    await loadSummary();
  } catch (error) {
    toast(error.message, true);
    await loadTables();
  }
}

async function addTable(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const payload = {
    tableCode: form.tableCode.value.trim(),
    label: form.label.value.trim(),
    seats: Number(form.seats.value),
  };

  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const res = await apiFetch('/api/tables', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not add the table.');

    form.reset();
    form.seats.value = '4';
    toast(`${data.table.tableCode} added`);
    await loadTables();
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
  }
}

// --- Menu availability (86 a dish) ----------------------------------------
async function loadMenu() {
  try {
    const res = await apiFetch('/api/menu');
    if (!res.ok) throw new Error('Could not load the menu.');
    const data = await res.json();
    state.menu = data.items ?? [];
    renderAdminMenu(data.categories ?? []);
  } catch (error) {
    $('#admin-menu-list').innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`;
  }
}

function renderAdminMenu(categories) {
  const soldOut = state.menu.filter((item) => !item.available).length;
  $('#admin-menu-count').textContent = `${state.menu.length - soldOut} in stock · ${soldOut} sold out`;

  const groups = categories
    .map((category) => ({
      category,
      items: state.menu.filter((item) => item.category === category),
    }))
    .filter((group) => group.items.length);

  if (!groups.length) {
    $('#admin-menu-list').innerHTML = '<div class="empty">No dishes on the menu yet.</div>';
    return;
  }

  $('#admin-menu-list').innerHTML = groups
    .map(
      (group) => `
        <div class="manager-group">
          <h3>${escapeHtml(group.category)}</h3>
          ${group.items
            .map(
              (item) => `
              <div class="manager-row ${item.available ? '' : 'is-out'}" data-id="${item.id}">
                <div class="manager-info">
                  <p class="manager-name">${escapeHtml(item.emoji)} ${escapeHtml(item.name)}</p>
                  <p class="manager-desc">${inr.format(item.price)}</p>
                </div>
                <div class="manager-controls">
                  <button class="switch" type="button" role="switch" aria-checked="${item.available}"
                    aria-label="Toggle ${escapeHtml(item.name)} availability"
                    data-menu-toggle="${item.id}"></button>
                  <span class="availability ${item.available ? 'on' : ''}">${item.available ? 'In Stock' : 'Sold Out'}</span>
                </div>
              </div>`,
            )
            .join('')}
        </div>`,
    )
    .join('');
}

async function toggleDish(id) {
  const item = state.menu.find((entry) => entry.id === id);
  if (!item) return;

  try {
    const res = await apiFetch(`/api/menu/${id}/availability`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ available: !item.available }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not update the dish.');
    item.available = data.item.available;
    renderAdminMenu([...new Set(state.menu.map((entry) => entry.category))]);
    toast(`${data.item.name} is now ${data.item.available ? 'In Stock' : 'Sold Out'}`);
  } catch (error) {
    toast(error.message, true);
    await loadMenu();
  }
}

// --- Customer CRM & feedback ----------------------------------------------
async function loadCrm() {
  try {
    const res = await apiFetch('/api/admin/crm');
    if (!res.ok) throw new Error('Could not load the customer list.');
    const data = await res.json();
    state.customers = data.customers ?? [];
    state.crmTotals = data.totals ?? state.crmTotals;
    renderCrm();
  } catch (error) {
    $('#crm-rows').innerHTML = `<tr><td colspan="6" class="admin-empty">${escapeHtml(error.message)}</td></tr>`;
  }
}

function renderCrm() {
  const totals = state.crmTotals;
  $('#crm-guests').textContent = totals.customers;
  $('#crm-guests-note').textContent = `${totals.visits} total ${totals.visits === 1 ? 'visit' : 'visits'} recorded`;
  $('#crm-spend').textContent = inr.format(totals.spend);
  $('#crm-spend-note').textContent = `Avg ${inr.format(totals.averageSpend)} lifetime spend per guest`;
  $('#crm-repeat').textContent = totals.repeat;
  $('#crm-repeat-note').textContent = totals.customers
    ? `${Math.round((totals.repeat / totals.customers) * 100)}% of guests came back`
    : 'No repeat visits yet';

  const privateNotes = state.feedback.filter((entry) => entry.rating <= 3).length;
  $('#crm-private').textContent = privateNotes;
  $('#crm-private-note').textContent = 'Ratings of 1–3 stars needing a follow-up';

  const body = $('#crm-rows');
  if (!state.customers.length) {
    body.innerHTML = '<tr><td colspan="6" class="admin-empty">No guests yet — the first order fills this in.</td></tr>';
    return;
  }

  body.innerHTML = state.customers
    .map(
      (guest) => `
        <tr>
          <td class="strong">${escapeHtml(guest.name ?? 'Guest')}</td>
          <td class="muted">${guest.phone ? `+91 ${escapeHtml(guest.phone)}` : '—'}</td>
          <td>${guest.visits}</td>
          <td class="strong">${inr.format(guest.totalSpend)}</td>
          <td class="muted">${
            guest.lastOrderAt
              ? new Date(guest.lastOrderAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })
              : '—'
          }</td>
          <td>${
            guest.avgRating
              ? `<span class="chip ${guest.avgRating >= 4 ? 'paid' : 'unpaid'}">★ ${guest.avgRating}</span>`
              : '<span class="muted small">No rating</span>'
          }</td>
        </tr>`,
    )
    .join('');
}

async function loadFeedback() {
  try {
    const res = await apiFetch('/api/feedback');
    if (!res.ok) throw new Error('Could not load feedback.');
    const data = await res.json();
    state.feedback = data.feedback ?? [];
    renderFeedback(data.totals ?? {});
  } catch (error) {
    $('#feedback-list').innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`;
  }
}

function renderFeedback(totals) {
  $('#feedback-count').textContent = totals.count
    ? `${totals.count} ${totals.count === 1 ? 'note' : 'notes'} · avg ★ ${totals.average}`
    : 'No feedback yet';

  const list = $('#feedback-list');
  if (!state.feedback.length) {
    list.innerHTML =
      '<div class="empty">No feedback yet. It appears here the moment a guest rates their meal.</div>';
    return;
  }

  list.innerHTML = state.feedback
    .map(
      (entry) => `
        <article class="feedback-card ${entry.rating <= 3 ? 'is-private' : ''}">
          <div class="feedback-head">
            <span class="feedback-stars" aria-label="${entry.rating} out of 5">${'★'.repeat(entry.rating)}${'☆'.repeat(5 - entry.rating)}</span>
            <span class="chip ${entry.rating <= 3 ? 'unpaid' : 'paid'}">${entry.rating <= 3 ? 'Private' : 'Happy guest'}</span>
            <span class="muted small">${timeOf(entry.createdAt)}${
              entry.tableCode ? ` · Table ${escapeHtml(entry.tableCode)}` : ''
            }</span>
          </div>
          ${entry.note ? `<p class="feedback-note">${escapeHtml(entry.note)}</p>` : ''}
          <p class="muted small">${escapeHtml(entry.name ?? 'Anonymous')}${
            entry.phone ? ` · +91 ${escapeHtml(entry.phone)}` : ''
          }</p>
        </article>`,
    )
    .join('');
}

// --- Wiring ---------------------------------------------------------------
document.querySelectorAll('.dash-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    state.tab = tab.dataset.tab;
    document.querySelectorAll('.dash-tab').forEach((entry) => {
      const active = entry.dataset.tab === state.tab;
      entry.classList.toggle('active', active);
      entry.setAttribute('aria-selected', String(active));
    });
    $('#tab-summary').hidden = state.tab !== 'summary';
    $('#tab-service').hidden = state.tab !== 'service';
    $('#tab-tables').hidden = state.tab !== 'tables';
    $('#tab-menu').hidden = state.tab !== 'menu';
    $('#tab-guests').hidden = state.tab !== 'guests';
    if (state.tab === 'service') loadServiceRequests();
    if (state.tab === 'tables') loadTables();
    if (state.tab === 'menu') loadMenu();
    if (state.tab === 'guests') {
      loadFeedback();
      loadCrm();
    }
  });
});

$('#summary-table-filter').addEventListener('change', (event) => {
  state.filter = event.target.value;
  loadSummary();
});

$('#service-request-list').addEventListener('click', (event) => {
  const button = event.target.closest('[data-resolve]');
  if (!button) return;
  button.disabled = true;
  resolveRequest(Number(button.dataset.resolve));
});

$('#table-cards').addEventListener('click', (event) => {
  const copy = event.target.closest('[data-copy]');
  if (copy) {
    copyTableLink(copy.dataset.copy);
    return;
  }
  const toggle = event.target.closest('[data-toggle-table]');
  if (toggle) toggleTable(Number(toggle.dataset.toggleTable));
});

$('#admin-menu-list').addEventListener('click', (event) => {
  const toggle = event.target.closest('[data-menu-toggle]');
  if (toggle) toggleDish(Number(toggle.dataset.menuToggle));
});

$('#add-table-form').addEventListener('submit', addTable);

async function refresh() {
  await loadTables();
  await loadSummary();
  await loadServiceRequests();
  if (state.tab === 'menu') await loadMenu();
  if (state.tab === 'guests') {
    await loadFeedback();
    await loadCrm();
  }
}

async function init() {
  wireSoundAlerts();
  const session = await loadSession();
  if (!session) {
    redirectToLogin();
    return;
  }
  applySession(session);
  wireLogout();

  refresh();
  setInterval(() => {
    if (document.visibilityState === 'visible') refresh();
  }, 15000);

  // Guest taps arrive instantly; the 15s refresh is only a safety net.
  if ('EventSource' in window) {
    new EventSource('/api/events').addEventListener('service', () =>
      loadServiceRequests({ announce: true }),
    );
  }
}

init();
