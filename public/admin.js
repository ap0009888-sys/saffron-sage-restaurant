import { apiFetch, applySession, loadSession, redirectToLogin, wireLogout } from './session.js';
import { flashBanner, playChime, wireSoundAlerts } from './alerts.js';
import { qrSvg } from './qr.js';

const $ = (selector) => document.querySelector(selector);
const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});
const inrPaise = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const SECTIONS = {
  tables: { title: 'Tables', sub: 'Live floor board' },
  menu: { title: 'Menu Management', sub: 'Dishes, pricing, categories & sold-out' },
  analytics: { title: 'Analytics', sub: 'Sales, order volume & performance' },
  service: { title: 'Table Service', sub: 'Live guest requests' },
  staff: { title: 'Staff', sub: 'Roles and access' },
  attendance: { title: 'Attendance', sub: 'Who is on the floor right now' },
  payment: { title: 'Payment', sub: 'Collections and open balances' },
  offers: { title: 'Offers', sub: 'Discounts applied today' },
  customers: { title: 'Customers', sub: 'CRM and guest feedback' },
  qr: { title: 'QR Code', sub: 'Table links for ?table=T1' },
  account: { title: 'Account', sub: 'Restaurant profile and settings' },
};

const state = {
  tables: [],
  menu: [],
  categories: [],
  requests: [],
  customers: [],
  feedback: [],
  crmTotals: { customers: 0, visits: 0, spend: 0, repeat: 0, averageSpend: 0 },
  summary: null,
  staff: null,
  settings: null,
  storage: null,
  config: { upiId: 'saffronandsage@upi', restaurantName: 'Saffron & Sage' },
  filter: '',
  filterSignature: '',
  section: 'tables',
  seenActive: {},
  newTables: new Map(),
  bill: null,
  billDraft: { type: 'none', value: 0, method: 'UPI', upi: true },
  lastReceipt: null,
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
  }, 3200);
}

function timeOf(timestamp) {
  return new Date(timestamp).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
}

function dateTimeOf(timestamp) {
  return new Date(timestamp).toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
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

function qrFor(url, size = 118) {
  const key = `${url}|${size}`;
  if (!qrCache.has(key)) {
    let markup = '';
    try {
      markup = qrSvg(url, { size, margin: 3 });
    } catch {
      markup = '<span class="muted small">QR unavailable</span>';
    }
    qrCache.set(key, markup);
  }
  return qrCache.get(key);
}

function upiUri(amount) {
  const payee = state.config.upiId || 'saffronandsage@upi';
  const name = state.config.restaurantName || 'Saffron & Sage';
  return `upi://pay?pa=${encodeURIComponent(payee)}&pn=${encodeURIComponent(name)}&am=${Number(
    amount,
  ).toFixed(2)}&cu=INR`;
}

// --- Navigation ------------------------------------------------------------
function closeMobileNav() {
  document.body.classList.remove('nav-open');
  $('#side-nav').classList.remove('open');
  $('#side-scrim').hidden = true;
  $('#side-menu-btn').setAttribute('aria-expanded', 'false');
}

function showSection(name) {
  if (!SECTIONS[name]) name = 'tables';
  state.section = name;

  document.querySelectorAll('.section-panel').forEach((panel) => {
    panel.hidden = panel.id !== `section-${name}`;
  });
  document.querySelectorAll('[data-section]').forEach((button) => {
    const active = button.dataset.section === name;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });

  // Open the group that owns the active sub-item.
  document.querySelectorAll('[data-group-toggle]').forEach((toggle) => {
    const group = toggle.dataset.groupToggle;
    const collapsible = toggle.closest('.side-collapsible');
    const owns = collapsible.querySelector(`[data-section="${name}"]`);
    toggle.classList.toggle('has-active', Boolean(owns));
    if (owns) {
      collapsible.querySelector('.side-sub').hidden = false;
      toggle.setAttribute('aria-expanded', 'true');
      collapsible.classList.add('is-open');
    }
  });

  $('#section-title').textContent = SECTIONS[name].title;
  $('#section-sub').textContent = SECTIONS[name].sub;
  if (window.location.hash !== `#${name}`) {
    history.replaceState(null, '', `#${name}`);
  }
  closeMobileNav();

  if (name === 'menu') loadMenu();
  if (name === 'analytics') loadSummary();
  if (name === 'service') loadServiceRequests();
  if (name === 'staff' || name === 'attendance') loadStaff();
  if (name === 'payment' || name === 'offers') loadSummary();
  if (name === 'customers') {
    loadFeedback();
    loadCrm();
  }
  if (name === 'qr') renderQrGrid();
  if (name === 'account') loadAccount();
  if (name === 'tables') loadTables();
}

// --- Tables board ---------------------------------------------------------
async function loadTables() {
  try {
    const res = await apiFetch('/api/tables?all=1');
    if (!res.ok) throw new Error('Could not load the tables.');
    const data = await res.json();
    state.tables = data.tables ?? [];

    for (const table of state.tables) {
      const previous = state.seenActive[table.tableCode];
      if (previous !== undefined && table.lastActiveAt && table.lastActiveAt > previous) {
        state.newTables.set(table.tableCode, Date.now());
        setTimeout(() => {
          if (state.newTables.delete(table.tableCode)) renderTableCards();
        }, 45000);
      }
      if (table.lastActiveAt) state.seenActive[table.tableCode] = table.lastActiveAt;
    }

    $('#tables-count').textContent = `${state.tables.filter((t) => t.isActive).length} active of ${
      state.tables.length
    }`;
    $('#side-table-count').textContent = String(
      state.tables.filter((table) => table.activeOrders > 0).length,
    );

    renderSummaryFilter();
    renderTableCards();
    renderTableSales();
    renderQrGrid();
    renderDerivedPanels();
  } catch (error) {
    toast(error.message, true);
  }
}

function renderTableCards() {
  const grid = $('#table-cards');
  if (!state.tables.length) {
    grid.innerHTML = '<div class="empty">No tables yet — add one below.</div>';
    return;
  }

  grid.innerHTML = state.tables
    .map((table) => {
      const url = menuUrl(table.tableCode);
      const active = table.activeOrders > 0;
      const isNew = state.newTables.has(table.tableCode);
      const statusLabel = !table.isActive
        ? 'CLOSED'
        : active
          ? 'ACTIVE ORDER'
          : 'AVAILABLE';
      const statusClass = !table.isActive ? 'closed' : active ? 'active' : 'available';

      return `
        <article class="live-table-card ${statusClass}" data-code="${escapeHtml(table.tableCode)}">
          <div class="live-table-top">
            <span class="live-table-code">${escapeHtml(table.tableCode)}</span>
            <div class="live-table-titles">
              <p class="live-table-label">${escapeHtml(table.label)}</p>
              <p class="live-table-meta">${table.seats} seat${table.seats === 1 ? '' : 's'}${
                table.isLocked ? ' · 🔒 Locked' : ''
              }</p>
            </div>
            <span class="status-badge ${statusClass}">${statusLabel}</span>
          </div>

          ${isNew ? '<span class="new-badge">NEW ORDER</span>' : ''}

          <div class="table-pin-row">
            <span class="pin-label">Self-order PIN</span>
            <b class="pin-value">${escapeHtml(table.tablePin || '—')}</b>
            <button class="pin-btn" type="button" data-gen-pin="${table.id}">Generate PIN</button>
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
            <div>
              <dt>Open orders</dt>
              <dd>${table.activeOrders}</dd>
            </div>
          </dl>

          <p class="session-line">
            ${
              table.sessionStartedAt
                ? `Session open since ${timeOf(table.sessionStartedAt)}`
                : 'No open session'
            }
          </p>

          <div class="table-card-actions">
            <button class="btn sm" type="button" data-open-bill="${escapeHtml(table.tableCode)}">
              Bill &amp; settle
            </button>
            <button class="btn sm ghost" type="button" data-copy="${escapeHtml(table.tableCode)}">
              Copy link
            </button>
            <button class="btn sm ghost" type="button" data-lock="${table.id}">
              ${table.isLocked ? 'Unlock' : 'Lock'}
            </button>
            <button class="switch" type="button" role="switch" aria-checked="${table.isActive}"
              aria-label="Toggle ${escapeHtml(table.label)}" data-toggle-table="${table.id}"></button>
          </div>

          <details class="table-qr-wrap">
            <summary>Table QR &amp; link</summary>
            <div class="table-qr">
              ${qrFor(url)}
              <p class="table-qr-url">${escapeHtml(url)}</p>
            </div>
          </details>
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
  } catch (error) {
    toast(error.message, true);
    await loadTables();
  }
}

async function toggleLock(id) {
  const table = state.tables.find((entry) => entry.id === id);
  if (!table) return;

  try {
    const res = await apiFetch(`/api/tables/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isLocked: !table.isLocked }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not lock that table.');
    toast(`${data.table.tableCode} ${data.table.isLocked ? 'locked against new orders' : 'unlocked'}`);
    await loadTables();
  } catch (error) {
    toast(error.message, true);
    await loadTables();
  }
}

async function generatePin(id) {
  const table = state.tables.find((entry) => entry.id === id);
  if (!table) return;
  const confirmed = window.confirm(
    `Generate a new self-order PIN for ${table.label}?\n\nThe old PIN stops working immediately.`,
  );
  if (!confirmed) return;

  try {
    const res = await apiFetch(`/api/tables/${id}/pin`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not generate a PIN.');
    toast(`${data.table.label} PIN is now ${data.table.tablePin}`);
    await loadTables();
  } catch (error) {
    toast(error.message, true);
  }
}

function renderSummaryFilter() {
  const select = $('#summary-table-filter');
  const codes = state.tables.map((table) => table.tableCode);
  if (state.filter && !codes.includes(state.filter)) state.filter = '';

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
    toast(`${data.table.tableCode} added · PIN ${data.table.tablePin}`);
    await loadTables();
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
  }
}

// --- Daily summary & analytics -------------------------------------------
async function loadSummary() {
  try {
    const query = state.filter ? `?table=${encodeURIComponent(state.filter)}` : '';
    const res = await apiFetch(`/api/admin/summary${query}`);
    if (!res.ok) throw new Error('Could not load today’s summary.');
    renderSummary(await res.json());
  } catch (error) {
    toast(error.message, true);
  }
}

function renderSummary(data) {
  state.summary = data;
  state.filter = data.table ?? state.filter;

  $('#report-date').textContent = prettyDate(data.date);
  $('#summary-scope').textContent = data.table ? `Table ${data.table}` : 'All tables';
  $('#kpi-orders').textContent = data.totalOrders;
  $('#kpi-orders-note').textContent = `${data.totalOrders} ${
    data.totalOrders === 1 ? 'bill' : 'bills'
  } closed today`;
  $('#kpi-revenue').textContent = inr.format(data.revenue);
  $('#kpi-revenue-note').textContent = `Avg bill ${inr.format(
    data.averageOrderValue,
  )} · Paid ${inr.format(data.paidAmount)} · Unpaid ${inr.format(data.unpaidAmount)}`;
  $('#kpi-cash').textContent = inr.format(data.cash.amount);
  $('#kpi-cash-note').textContent = `${data.cash.orders} ${
    data.cash.orders === 1 ? 'order' : 'orders'
  } paid in cash`;
  $('#kpi-upi').textContent = inr.format(data.upi.amount);
  $('#kpi-upi-note').textContent = `${data.upi.orders} ${
    data.upi.orders === 1 ? 'order' : 'orders'
  } paid by UPI`;

  const ops = data.ops ?? {};
  if (ops.tablePasscode !== undefined) {
    $('#passcode-value').textContent = ops.tablePasscode || '— — — —';
    $('#passcode-chip').textContent = `Daily passcode ${ops.tablePasscode || '—'}`;
  }

  const csv = $('#download-csv');
  const query = `date=${encodeURIComponent(data.date)}${
    data.table ? `&table=${encodeURIComponent(data.table)}` : ''
  }`;
  csv.href = `/api/admin/export.csv?${query}`;
  csv.setAttribute('download', `sales-${data.date}${data.table ? `-${data.table}` : ''}.csv`);

  renderTopItems(data.topItems);
  renderRecent(data.recent);
  renderTableSales();
  renderDerivedPanels();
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
          <span class="bar-track"><span class="bar-fill" style="width:${Math.max(
            6,
            (item.qty / maxQty) * 100,
          )}%"></span></span>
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
          <td class="strong">${inr.format(order.total)}${
            order.discountAmount ? '<span class="muted small"> −disc</span>' : ''
          }</td>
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
  if (!body) return;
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
              table.activeOrders > 0 ? `Occupied · ${table.activeOrders}` : 'Free'
            }</span>
          </td>
        </tr>`,
    )
    .join('');
}

// --- Service requests ------------------------------------------------------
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

function announceServiceRequests(fresh) {
  const latest = fresh[fresh.length - 1];
  playChime('service');
  flashBanner({
    title: `Table ${latest.tableCode} — ${latest.label}`,
    detail:
      fresh.length > 1
        ? `${fresh.length} new service requests waiting in Table Service`
        : 'Open Table Service to mark it done',
    tone: 'service',
  });
}

function renderServiceRequests() {
  const list = $('#service-request-list');
  const count = state.requests.length;

  $('#service-count').textContent = count;
  $('#service-count').className = count ? 'count-badge alert' : 'count-badge';
  $('#side-table-count').textContent = String(
    state.tables.filter((table) => table.activeOrders > 0).length,
  );
  $('#service-status').textContent = count
    ? `${count} open ${count === 1 ? 'request' : 'requests'}`
    : 'All clear';
  $('#service-status').className = `chip ${count ? 'unpaid' : 'paid'}`;

  if (!count) {
    list.innerHTML = '<div class="empty">No open requests — every table is looked after.</div>';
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

// --- Menu management ------------------------------------------------------
async function loadMenu() {
  try {
    const res = await apiFetch('/api/menu');
    if (!res.ok) throw new Error('Could not load the menu.');
    const data = await res.json();
    state.menu = data.items ?? [];
    state.categories = data.categories ?? [];
    renderAdminMenu();
  } catch (error) {
    $('#admin-menu-list').innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`;
  }
}

function renderAdminMenu() {
  const soldOut = state.menu.filter((item) => !item.available).length;
  $('#admin-menu-count').textContent = `${state.menu.length - soldOut} in stock · ${soldOut} sold out`;

  const categories = state.categories.length
    ? state.categories
    : [...new Set(state.menu.map((item) => item.category))];

  const select = $('#add-menu-category');
  if (select.options.length !== categories.length) {
    select.innerHTML = categories
      .map((category) => `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`)
      .join('');
  }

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
                  <p class="manager-desc">${escapeHtml(item.description || 'No description')}</p>
                </div>
                <label class="price-edit">
                  ₹
                  <input type="number" min="1" max="100000" step="1" value="${item.price}"
                    aria-label="Price for ${escapeHtml(item.name)}" data-price-id="${item.id}" />
                </label>
                <select class="category-select" data-category-id="${item.id}"
                  aria-label="Category for ${escapeHtml(item.name)}">
                  ${categories
                    .map(
                      (category) =>
                        `<option value="${escapeHtml(category)}"${
                          category === item.category ? ' selected' : ''
                        }>${escapeHtml(category)}</option>`,
                    )
                    .join('')}
                </select>
                <div class="manager-controls">
                  <button class="switch" type="button" role="switch" aria-checked="${item.available}"
                    aria-label="Toggle ${escapeHtml(item.name)} availability"
                    data-menu-toggle="${item.id}"></button>
                  <span class="availability ${item.available ? 'on' : ''}">${
                    item.available ? 'In Stock' : 'Sold Out'
                  }</span>
                </div>
              </div>`,
            )
            .join('')}
        </div>`,
    )
    .join('');
}

async function patchMenuItem(id, patch, message) {
  try {
    const res = await apiFetch(`/api/menu/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not update the dish.');
    const item = state.menu.find((entry) => entry.id === id);
    if (item) Object.assign(item, data.item);
    renderAdminMenu();
    if (message) toast(message);
  } catch (error) {
    toast(error.message, true);
    await loadMenu();
  }
}

async function toggleDish(id) {
  const item = state.menu.find((entry) => entry.id === id);
  if (!item) return;
  await patchMenuItem(
    id,
    { available: !item.available },
    `${item.name} is now ${item.available ? 'Sold Out' : 'In Stock'}`,
  );
}

async function addDish(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');

  const payload = {
    name: form.querySelector('[name="name"]').value.trim(),
    price: Number(form.querySelector('[name="price"]').value),
    category: form.querySelector('[name="category"]').value,
    emoji: form.querySelector('[name="emoji"]').value.trim() || '🍽️',
    description: form.querySelector('[name="description"]').value.trim(),
  };

  button.disabled = true;
  try {
    const res = await apiFetch('/api/menu', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not add the dish.');
    form.reset();
    toast(`${data.item.name} added to ${data.item.category}`);
    await loadMenu();
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
  }
}

// --- Staff & attendance ---------------------------------------------------
async function loadStaff() {
  try {
    const res = await apiFetch('/api/admin/staff');
    if (!res.ok) throw new Error('Could not load staff access.');
    state.staff = await res.json();
    renderStaff();
    renderDerivedPanels();
  } catch (error) {
    $('#staff-panel').innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`;
  }
}

function renderStaff() {
  const panel = $('#staff-panel');
  if (!state.staff) return;
  const sessions = state.staff.activeSessions ?? {};

  panel.innerHTML = state.staff.roles
    .map(
      (role) => `
        <article class="panel staff-card">
          <div class="panel-head">
            <div>
              <p class="eyebrow">${role.role === 'owner' ? 'Full access' : 'Kitchen access'}</p>
              <h2>${escapeHtml(role.label)}</h2>
            </div>
            <span class="chip ${sessions[role.role] ? 'paid' : 'subtle'}">${
              sessions[role.role] ?? 0
            } signed in</span>
          </div>
          <ul class="staff-facts">
            <li><span>Dashboard</span><b>${role.role === 'owner' ? '/admin · /settings' : '/kitchen'}</b></li>
            <li><span>PIN source</span><b>${role.pinManagedByEnv ? 'Environment variable' : 'Settings page (hashed)'}</b></li>
            <li><span>Session timeout</span><b>${state.staff.timeoutMinutes} min idle</b></li>
          </ul>
          ${
            role.role === 'owner'
              ? '<a class="btn ghost sm" href="/settings">Rotate PINs in Settings</a>'
              : '<a class="btn ghost sm" href="/kitchen">Open kitchen board</a>'
          }
        </article>`,
    )
    .join('');
}

// --- Derived operations panels -------------------------------------------
function renderDerivedPanels() {
  renderPaymentPanel();
  renderOffersPanel();
  renderAttendancePanel();
}

function renderPaymentPanel() {
  const panel = $('#payment-panel');
  if (!panel) return;
  if (!state.summary) return;

  const data = state.summary;
  const openTables = state.tables.filter((table) => table.activeOrders > 0);

  panel.innerHTML = `
    <section class="kpi-grid">
      <article class="kpi">
        <p class="eyebrow">Cash collected</p>
        <p class="kpi-value">${inr.format(data.cash.amount)}</p>
        <p class="kpi-note">${data.cash.orders} orders</p>
      </article>
      <article class="kpi brand">
        <p class="eyebrow">UPI / Online</p>
        <p class="kpi-value">${inr.format(data.upi.amount)}</p>
        <p class="kpi-note">${data.upi.orders} orders</p>
      </article>
      <article class="kpi">
        <p class="eyebrow">Unpaid on floor</p>
        <p class="kpi-value">${inr.format(data.unpaidAmount)}</p>
        <p class="kpi-note">Settle from the Tables board</p>
      </article>
      <article class="kpi">
        <p class="eyebrow">UPI ID</p>
        <p class="kpi-value small-value">${escapeHtml(state.config.upiId || '—')}</p>
        <p class="kpi-note"><a href="/settings">Change in Settings</a></p>
      </article>
    </section>

    <section class="panel">
      <div class="panel-head">
        <div>
          <p class="eyebrow">Open balances</p>
          <h2>Tables to settle</h2>
        </div>
        <span class="chip subtle">${openTables.length} active</span>
      </div>
      ${
        openTables.length
          ? `<div class="table-wrap"><table class="data">
              <thead><tr><th>Table</th><th>Open orders</th><th>Orders today</th><th>Amount</th><th></th></tr></thead>
              <tbody>${openTables
                .map(
                  (table) => `
                  <tr>
                    <td><span class="table-code">${escapeHtml(table.tableCode)}</span> ${escapeHtml(table.label)}</td>
                    <td>${table.activeOrders}</td>
                    <td>${table.orders}</td>
                    <td class="strong">${inr.format(table.revenue)}</td>
                    <td><button class="btn sm" type="button" data-open-bill="${escapeHtml(
                      table.tableCode,
                    )}">Bill &amp; settle</button></td>
                  </tr>`,
                )
                .join('')}</tbody>
            </table></div>`
          : '<div class="empty">Every table is settled right now.</div>'
      }
    </section>`;
}

function renderOffersPanel() {
  const panel = $('#offers-panel');
  if (!panel || !state.summary) return;

  const discount = state.summary.discount ?? { amount: 0, orders: 0 };
  const discounted = (state.summary.recent ?? []).filter((order) => order.discountAmount > 0);
  $('#reprint-receipt').hidden = !state.lastReceipt;

  panel.innerHTML = `
    <section class="kpi-grid">
      <article class="kpi brand">
        <p class="eyebrow">Discounts given today</p>
        <p class="kpi-value">${inr.format(discount.amount)}</p>
        <p class="kpi-note">${discount.orders} discounted ${
          discount.orders === 1 ? 'bill' : 'bills'
        }</p>
      </article>
      <article class="kpi">
        <p class="eyebrow">Revenue after discounts</p>
        <p class="kpi-value">${inr.format(state.summary.revenue)}</p>
        <p class="kpi-note">${state.summary.totalOrders} bills closed</p>
      </article>
      <article class="kpi">
        <p class="eyebrow">Average bill</p>
        <p class="kpi-value">${inr.format(state.summary.averageOrderValue)}</p>
        <p class="kpi-note">Across the day</p>
      </article>
    </section>

    <section class="panel">
      <div class="panel-head">
        <div>
          <p class="eyebrow">Applied offers</p>
          <h2>Discounted bills</h2>
        </div>
        <span class="chip subtle">Latest ${discounted.length}</span>
      </div>
      ${
        discounted.length
          ? `<div class="table-wrap"><table class="data">
              <thead><tr><th>Order</th><th>Table</th><th>Discount</th><th>Paid</th><th>Time</th></tr></thead>
              <tbody>${discounted
                .map(
                  (order) => `
                  <tr>
                    <td class="strong">#${order.orderNumber}</td>
                    <td><span class="table-code">${escapeHtml(order.tableCode ?? order.table)}</span></td>
                    <td>− ${inr.format(order.discountAmount)}</td>
                    <td class="strong">${inr.format(order.total)}</td>
                    <td class="muted">${timeOf(order.createdAt)}</td>
                  </tr>`,
                )
                .join('')}</tbody>
            </table></div>`
          : '<div class="empty">No discounts have been applied today.</div>'
      }
      <p class="muted small">
        Apply a discount from any table card → Bill &amp; settle, as a percentage or a flat rupee
        amount.
      </p>
    </section>`;
}

function renderAttendancePanel() {
  const panel = $('#attendance-panel');
  if (!panel) return;
  if (!state.staff) {
    panel.innerHTML = '<div class="empty">Loading attendance…</div>';
    return;
  }

  const sessions = state.staff.activeSessions ?? {};
  const summary = state.summary;
  const openTables = state.tables.filter((table) => table.activeOrders > 0);

  panel.innerHTML = `
    <section class="kpi-grid">
      <article class="kpi">
        <p class="eyebrow">Owner signed in</p>
        <p class="kpi-value">${sessions.owner ?? 0}</p>
        <p class="kpi-note">Owner console sessions</p>
      </article>
      <article class="kpi">
        <p class="eyebrow">Staff signed in</p>
        <p class="kpi-value">${sessions.staff ?? 0}</p>
        <p class="kpi-note">Kitchen board sessions</p>
      </article>
      <article class="kpi">
        <p class="eyebrow">Idle timeout</p>
        <p class="kpi-value">${state.staff.timeoutMinutes}<small> min</small></p>
        <p class="kpi-note">A shift stays signed in while active</p>
      </article>
      <article class="kpi brand">
        <p class="eyebrow">Tables on the floor</p>
        <p class="kpi-value">${openTables.length}</p>
        <p class="kpi-note">${summary ? `${summary.totalOrders} orders today` : 'Loading orders…'}</p>
      </article>
    </section>

    <section class="panel">
      <div class="panel-head">
        <div>
          <p class="eyebrow">Floor activity</p>
          <h2>Tables served today</h2>
        </div>
        <span class="chip subtle">${openTables.length} active now</span>
      </div>
      <div class="table-wrap"><table class="data">
        <thead><tr><th>Table</th><th>Orders today</th><th>Revenue</th><th>Status</th></tr></thead>
        <tbody>${
          state.tables
            .map(
              (table) => `
              <tr>
                <td><span class="table-code">${escapeHtml(table.tableCode)}</span> ${escapeHtml(
                  table.label,
                )}</td>
                <td>${table.orders}</td>
                <td class="strong">${inr.format(table.revenue)}</td>
                <td><span class="chip ${table.activeOrders ? 'occupied' : 'free'}">${
                  table.activeOrders ? 'Active' : 'Free'
                }</span></td>
              </tr>`,
            )
            .join('') || '<tr><td colspan="4" class="admin-empty">No tables yet.</td></tr>'
        }</tbody>
      </table></div>
    </section>`;
}

// --- CRM & feedback -------------------------------------------------------
async function loadCrm() {
  try {
    const res = await apiFetch('/api/admin/crm');
    if (!res.ok) throw new Error('Could not load the customer list.');
    const data = await res.json();
    state.customers = data.customers ?? [];
    state.crmTotals = data.totals ?? state.crmTotals;
    renderCrm();
  } catch (error) {
    $('#crm-rows').innerHTML = `<tr><td colspan="6" class="admin-empty">${escapeHtml(
      error.message,
    )}</td></tr>`;
  }
}

function renderCrm() {
  const totals = state.crmTotals;
  $('#crm-guests').textContent = totals.customers;
  $('#crm-guests-note').textContent = `${totals.visits} total ${
    totals.visits === 1 ? 'visit' : 'visits'
  } recorded`;
  $('#crm-spend').textContent = inr.format(totals.spend);
  $('#crm-spend-note').textContent = `Avg ${inr.format(
    totals.averageSpend,
  )} lifetime spend per guest`;
  $('#crm-repeat').textContent = totals.repeat;
  $('#crm-repeat-note').textContent = totals.customers
    ? `${Math.round((totals.repeat / totals.customers) * 100)}% of guests came back`
    : 'No repeat visits yet';

  const privateNotes = state.feedback.filter((entry) => entry.rating <= 3).length;
  $('#crm-private').textContent = privateNotes;
  $('#crm-private-note').textContent = 'Ratings of 1–3 stars needing a follow-up';

  const body = $('#crm-rows');
  if (!state.customers.length) {
    body.innerHTML =
      '<tr><td colspan="6" class="admin-empty">No guests yet — the first order fills this in.</td></tr>';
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
              ? new Date(guest.lastOrderAt).toLocaleDateString('en-IN', {
                  day: '2-digit',
                  month: 'short',
                })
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
    renderCrm();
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
            <span class="feedback-stars" aria-label="${entry.rating} out of 5">${'★'.repeat(
              entry.rating,
            )}${'☆'.repeat(5 - entry.rating)}</span>
            <span class="chip ${entry.rating <= 3 ? 'unpaid' : 'paid'}">${
              entry.rating <= 3 ? 'Private' : 'Happy guest'
            }</span>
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

// --- QR codes -------------------------------------------------------------
function renderQrGrid() {
  const grid = $('#qr-grid');
  if (!grid) return;
  if (!state.tables.length) {
    grid.innerHTML = '<div class="empty">Add a table to generate its QR code.</div>';
    return;
  }

  grid.innerHTML = state.tables
    .map((table) => {
      const url = menuUrl(table.tableCode);
      return `
        <article class="qr-card">
          <div class="qr-card-head">
            <div>
              <p class="eyebrow">${escapeHtml(table.tableCode)}</p>
              <h3>${escapeHtml(table.label)}</h3>
            </div>
            <span class="chip ${table.activeOrders ? 'occupied' : 'free'}">${
              table.activeOrders ? 'Active' : 'Available'
            }</span>
          </div>
          <div class="qr-holder">${qrFor(url, 150)}</div>
          <p class="table-qr-url">${escapeHtml(url)}</p>
          <button class="btn sm ghost" type="button" data-copy="${escapeHtml(
            table.tableCode,
          )}">Copy link</button>
        </article>`;
    })
    .join('');
}

function generateCustomQr(event) {
  event.preventDefault();
  const code = String($('#qr-code-input').value ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9\- ]/g, '')
    .slice(0, 12);
  const preview = $('#qr-preview');
  if (!code) {
    preview.hidden = true;
    toast('Enter a table code like T1.', true);
    return;
  }

  const url = menuUrl(code);
  preview.hidden = false;
  preview.innerHTML = `
    <div class="qr-holder">${qrFor(url, 170)}</div>
    <p class="table-qr-url">${escapeHtml(url)}</p>
    <button class="btn sm ghost" type="button" data-copy="${escapeHtml(code)}">Copy link</button>`;
}

// --- Account --------------------------------------------------------------
async function loadAccount() {
  const panel = $('#account-panel');
  try {
    const res = await apiFetch('/api/settings');
    if (!res.ok) throw new Error('Could not load the profile.');
    const data = await res.json();
    state.settings = data.settings;
    state.storage = data.storage;
    renderAccount();
  } catch (error) {
    panel.innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`;
  }
}

function renderAccount() {
  const panel = $('#account-panel');
  const settings = state.settings;
  if (!settings) return;

  const storage = state.storage ?? {};
  panel.innerHTML = `
    <div class="account-grid">
      <section class="panel">
        <div class="panel-head">
          <div>
            <p class="eyebrow">Profile</p>
            <h2>Saffron &amp; Sage</h2>
          </div>
          <span class="chip subtle">Indiranagar · Bengaluru</span>
        </div>
        <ul class="staff-facts">
          <li><span>Restaurant name</span><b>${escapeHtml(state.config.restaurantName)}</b></li>
          <li><span>UPI ID</span><b>${escapeHtml(settings.upiId || '—')}</b></li>
          <li><span>CGST / SGST</span><b>${settings.cgstPercent}% + ${settings.sgstPercent}%</b></li>
          <li><span>Daily passcode</span><b>${escapeHtml(settings.tablePasscode || '—')}</b></li>
          <li><span>Storage</span><b>${
            storage.enabled
              ? `PostgreSQL${storage.ready ? ' · synced' : ' · connecting'}`
              : 'SQLite on this computer'
          }</b></li>
        </ul>
        <div class="account-actions">
          <a class="btn sm" href="/settings">Open Settings</a>
          <a class="btn sm ghost" href="/api/admin/backup" download>Download backup</a>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <div>
            <p class="eyebrow">Access</p>
            <h2>PINs &amp; sessions</h2>
          </div>
        </div>
        <ul class="staff-facts">
          <li><span>Owner PIN</span><b>Owner console &amp; settings</b></li>
          <li><span>Staff PIN</span><b>Kitchen board</b></li>
          <li><span>Table PINs</span><b>One per table, on the Tables board</b></li>
          <li><span>Sign out</span><b>Bottom of the sidebar</b></li>
        </ul>
        <p class="muted small">
          PINs are hashed before they are stored. Rotate them in Settings — a backup never includes
          the PIN hashes or API tokens.
        </p>
      </section>
    </div>`;
}

// --- Bill checkout --------------------------------------------------------
function discountFor(bill) {
  const due = bill?.dueAmount ?? 0;
  const type = state.billDraft.type;
  const value = Number(state.billDraft.value) || 0;
  if (type === 'percent') return Math.round((due * Math.min(100, Math.max(0, value))) / 100);
  if (type === 'flat') return Math.min(due, Math.round(Math.max(0, value)));
  return 0;
}

function payableFor(bill) {
  return Math.max(0, (bill?.dueAmount ?? 0) - discountFor(bill));
}

async function openBill(code) {
  try {
    const res = await apiFetch(`/api/tables/${encodeURIComponent(code)}/bill`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not load the bill.');

    const bill = data.bill;
    if (!bill?.hasOrders || bill.dueAmount <= 0) {
      toast(`No open balance at ${bill?.tableLabel ?? code}.`, true);
      return;
    }

    state.bill = bill;
    state.billDraft = { type: 'none', value: 0, method: 'UPI', upi: true };
    $('#discount-type').value = 'none';
    $('#discount-value').value = '0';
    $('#discount-value').disabled = true;
    $('#upi-toggle').checked = true;
    document.querySelectorAll('#method-row button').forEach((button) => {
      button.classList.toggle('active', button.dataset.method === 'UPI');
    });
    $('#bill-table').textContent = bill.tableCode;
    $('#bill-error').hidden = true;
    renderBillModal();
    $('#bill-modal').hidden = false;
    document.body.style.overflow = 'hidden';
  } catch (error) {
    toast(error.message, true);
  }
}

function closeBill() {
  $('#bill-modal').hidden = true;
  document.body.style.overflow = '';
}

function billLines(bill) {
  const lines = new Map();
  for (const order of bill.orders) {
    for (const item of order.items) {
      const key = `${item.name}|${item.price}`;
      const entry = lines.get(key) ?? { name: item.name, price: item.price, qty: 0 };
      entry.qty += item.qty;
      lines.set(key, entry);
    }
  }
  return [...lines.values()];
}

function renderBillModal() {
  const bill = state.bill;
  if (!bill) return;

  const discount = discountFor(bill);
  const payable = payableFor(bill);

  $('#bill-orders').innerHTML = `
    <p class="bill-meta">
      ${bill.orders.map((order) => `#${order.orderNumber}`).join(' · ')} ·
      ${bill.itemCount} ${bill.itemCount === 1 ? 'item' : 'items'} · ${escapeHtml(bill.tableLabel)}
    </p>
    ${billLines(bill)
      .map(
        (line) => `
        <div class="bill-line">
          <span class="bill-qty">${line.qty}×</span>
          <span class="bill-name">${escapeHtml(line.name)}</span>
          <span class="bill-amount">${inr.format(line.price * line.qty)}</span>
        </div>`,
      )
      .join('')}`;

  $('#bill-totals').innerHTML = `
    <div><dt>Item total</dt><dd>${inr.format(bill.taxableAmount)}</dd></div>
    <div><dt>CGST ${bill.cgstPercent}%</dt><dd>${inr.format(bill.cgst)}</dd></div>
    <div><dt>SGST ${bill.sgstPercent}%</dt><dd>${inr.format(bill.sgst)}</dd></div>
    <div class="bill-grand"><dt>Bill total</dt><dd>${inr.format(bill.grandTotal)}</dd></div>
    ${
      bill.paidAmount > 0
        ? `<div><dt>Already paid</dt><dd>− ${inr.format(bill.paidAmount)}</dd></div>`
        : ''
    }
    <div><dt>Discount</dt><dd class="discount-figure">− ${inr.format(discount)}</dd></div>
    <div class="bill-grand final"><dt>Final payable</dt><dd>${inr.format(payable)}</dd></div>`;

  $('#settle-amount').textContent = inr.format(payable);
  $('#settle-note').textContent =
    discount > 0
      ? `${state.billDraft.type === 'percent' ? `${state.billDraft.value}%` : inr.format(
          state.billDraft.value,
        )} discount applied · ${state.billDraft.method}`
      : `No discount · ${state.billDraft.method}`;

  renderUpiPanel();
}

function renderUpiPanel() {
  const bill = state.bill;
  const panel = $('#upi-panel');
  if (!bill) return;

  if (!state.billDraft.upi) {
    panel.hidden = true;
    return;
  }

  const payable = payableFor(bill);
  const uri = upiUri(payable);
  try {
    $('#upi-qr').innerHTML = qrSvg(uri, { size: 168, margin: 2 });
  } catch {
    $('#upi-qr').innerHTML = '<p class="muted small">Could not draw the QR.</p>';
  }
  $('#upi-note').textContent = `Scan to pay ${inrPaise.format(payable)} — the exact payable total.`;
  $('#upi-id').textContent = state.config.upiId;
  panel.hidden = false;
}

async function settleBill() {
  const bill = state.bill;
  if (!bill) return;

  const discount = discountFor(bill);
  const payable = payableFor(bill);
  const draft = state.billDraft;
  const error = $('#bill-error');
  error.hidden = true;

  if (draft.type === 'percent' && (Number(draft.value) < 0 || Number(draft.value) > 100)) {
    error.textContent = 'A percentage discount must be between 0 and 100.';
    error.hidden = false;
    return;
  }
  if (draft.type === 'flat' && Number(draft.value) > bill.dueAmount) {
    error.textContent = 'A flat discount cannot be more than the bill total.';
    error.hidden = false;
    return;
  }

  const confirmed = window.confirm(
    `Print & settle ${bill.tableLabel}?\n\nBill ${inr.format(
      bill.dueAmount,
    )} − discount ${inr.format(discount)} = ${inr.format(payable)} (${draft.method}).\n\nThis closes the table session and frees the table.`,
  );
  if (!confirmed) return;

  const button = $('#settle-bill');
  button.disabled = true;
  button.textContent = 'Settling…';

  try {
    const res = await apiFetch(`/api/tables/${encodeURIComponent(bill.tableCode)}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        discountType: draft.type,
        discountValue: Number(draft.value) || 0,
        paymentMethod: draft.method,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not settle this bill.');

    state.lastReceipt = { ...data.receipt, showUpi: draft.upi };
    closeBill();
    toast(`${bill.tableLabel} settled · ${inr.format(data.receipt.payable)} ${draft.method}`);
    renderReceipt(state.lastReceipt);
    await loadTables();
    await loadSummary();
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = 'Print & Settle Bill';
  }
}

// --- Receipt --------------------------------------------------------------
function renderReceipt(receipt) {
  if (!receipt) return;
  const overlay = $('#receipt-overlay');
  const payable = receipt.payable;
  const settled = new Date(receipt.settledAt);

  $('#receipt').innerHTML = `
    <div class="receipt-head">
      <span class="receipt-mark" aria-hidden="true">S</span>
      <div>
        <p class="receipt-brand">${escapeHtml(receipt.restaurantName)}</p>
        <p class="receipt-sub">Indiranagar · Bengaluru</p>
      </div>
    </div>

    <div class="receipt-meta">
      <div><span>Table</span><b>${escapeHtml(receipt.tableLabel)} (${escapeHtml(
        receipt.tableCode,
      )})</b></div>
      <div><span>Date</span><b>${dateTimeOf(settled.getTime())}</b></div>
      <div><span>Orders</span><b>${receipt.orderNumbers
        .map((number) => `#${number}`)
        .join(', ')}</b></div>
      <div><span>Payment</span><b>${escapeHtml(receipt.paymentMethod)}</b></div>
    </div>

    <table class="receipt-items">
      <thead>
        <tr><th>Item</th><th>Qty</th><th>Rate</th><th>Amount</th></tr>
      </thead>
      <tbody>
        ${receipt.items
          .map(
            (item) => `
            <tr>
              <td>${escapeHtml(item.name)}</td>
              <td>${item.qty}</td>
              <td>${inr.format(item.price)}</td>
              <td>${inr.format(item.price * item.qty)}</td>
            </tr>`,
          )
          .join('')}
      </tbody>
    </table>

    <dl class="receipt-totals">
      <div><dt>Item total</dt><dd>${inr.format(receipt.taxableAmount)}</dd></div>
      <div><dt>CGST ${receipt.cgstPercent}%</dt><dd>${inr.format(receipt.cgst)}</dd></div>
      <div><dt>SGST ${receipt.sgstPercent}%</dt><dd>${inr.format(receipt.sgst)}</dd></div>
      <div><dt>Bill total</dt><dd>${inr.format(receipt.subtotal)}</dd></div>
      <div class="receipt-discount"><dt>Discount</dt><dd>− ${inr.format(
        receipt.discount,
      )}</dd></div>
      <div class="receipt-final"><dt>Total paid</dt><dd>${inr.format(payable)}</dd></div>
    </dl>

    ${
      receipt.showUpi
        ? `<div class="receipt-qr">
             ${qrFor(upiUri(payable), 150)}
             <p>Scan &amp; pay ${inrPaise.format(payable)} via UPI</p>
             <p class="receipt-upi">${escapeHtml(receipt.upiId || state.config.upiId)}</p>
           </div>`
        : ''
    }

    <p class="receipt-foot">
      Thank you for dining with us.<br />
      Prices include GST · Saffron &amp; Sage
    </p>`;

  overlay.hidden = false;
  document.body.style.overflow = 'hidden';
  setTimeout(() => window.print(), 280);
}

function closeReceipt() {
  $('#receipt-overlay').hidden = true;
  document.body.style.overflow = '';
}

// --- Wiring ---------------------------------------------------------------
document.querySelectorAll('[data-section]').forEach((button) => {
  button.addEventListener('click', () => showSection(button.dataset.section));
});

document.querySelectorAll('[data-group-toggle]').forEach((toggle) => {
  toggle.addEventListener('click', () => {
    const group = toggle.dataset.groupToggle;
    const sub = document.querySelector(`[data-group="${group}"] .side-sub`);
    const open = sub.hidden;
    sub.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.closest('.side-collapsible').classList.toggle('is-open', open);
  });
});

$('#side-menu-btn').addEventListener('click', () => {
  const open = !document.body.classList.contains('nav-open');
  document.body.classList.toggle('nav-open', open);
  $('#side-nav').classList.toggle('open', open);
  $('#side-scrim').hidden = !open;
  $('#side-menu-btn').setAttribute('aria-expanded', String(open));
});

$('#side-scrim').addEventListener('click', closeMobileNav);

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
  if (copy) return copyTableLink(copy.dataset.copy);

  const pin = event.target.closest('[data-gen-pin]');
  if (pin) return generatePin(Number(pin.dataset.genPin));

  const lock = event.target.closest('[data-lock]');
  if (lock) return toggleLock(Number(lock.dataset.lock));

  const bill = event.target.closest('[data-open-bill]');
  if (bill) return openBill(bill.dataset.openBill);

  const toggle = event.target.closest('[data-toggle-table]');
  if (toggle) toggleTable(Number(toggle.dataset.toggleTable));
});

$('#admin-menu-list').addEventListener('click', (event) => {
  const toggle = event.target.closest('[data-menu-toggle]');
  if (toggle) toggleDish(Number(toggle.dataset.menuToggle));
});

$('#admin-menu-list').addEventListener('change', (event) => {
  const price = event.target.closest('[data-price-id]');
  if (price) {
    const value = Number(price.value);
    if (!Number.isInteger(value) || value < 1 || value > 100000) {
      toast('Price must be a whole number between ₹1 and ₹1,00,000.', true);
      return loadMenu();
    }
    patchMenuItem(Number(price.dataset.priceId), { price: value }, 'Price updated');
    return;
  }

  const category = event.target.closest('[data-category-id]');
  if (category) {
    patchMenuItem(Number(category.dataset.categoryId), { category: category.value }, 'Category updated');
  }
});

$('#add-menu-form').addEventListener('submit', addDish);
$('#add-table-form').addEventListener('submit', addTable);
$('#qr-form').addEventListener('submit', generateCustomQr);

$('#qr-grid').addEventListener('click', (event) => {
  const copy = event.target.closest('[data-copy]');
  if (copy) copyTableLink(copy.dataset.copy);
});

$('#qr-preview').addEventListener('click', (event) => {
  const copy = event.target.closest('[data-copy]');
  if (copy) copyTableLink(copy.dataset.copy);
});

$('#payment-panel').addEventListener('click', (event) => {
  const bill = event.target.closest('[data-open-bill]');
  if (bill) openBill(bill.dataset.openBill);
});

$('#discount-type').addEventListener('change', (event) => {
  state.billDraft.type = event.target.value;
  $('#discount-value').disabled = state.billDraft.type === 'none';
  if (state.billDraft.type === 'none') {
    state.billDraft.value = 0;
    $('#discount-value').value = '0';
  }
  renderBillModal();
});

$('#discount-value').addEventListener('input', (event) => {
  state.billDraft.value = Number(event.target.value) || 0;
  renderBillModal();
});

$('#method-row').addEventListener('click', (event) => {
  const button = event.target.closest('[data-method]');
  if (!button) return;
  state.billDraft.method = button.dataset.method;
  document.querySelectorAll('#method-row button').forEach((entry) => {
    entry.classList.toggle('active', entry === button);
  });
  renderBillModal();
});

$('#upi-toggle').addEventListener('change', (event) => {
  state.billDraft.upi = event.target.checked;
  renderUpiPanel();
});

$('#settle-bill').addEventListener('click', settleBill);
$('#bill-cancel').addEventListener('click', closeBill);
$('#close-bill').addEventListener('click', closeBill);
$('#bill-modal').addEventListener('click', (event) => {
  if (event.target === $('#bill-modal')) closeBill();
});

$('#receipt-close').addEventListener('click', closeReceipt);
$('#receipt-print').addEventListener('click', () => window.print());
$('#reprint-receipt').addEventListener('click', () => renderReceipt(state.lastReceipt));

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!$('#receipt-overlay').hidden) closeReceipt();
  else if (!$('#bill-modal').hidden) closeBill();
  else closeMobileNav();
});

// --- Boot -----------------------------------------------------------------
async function refresh() {
  await loadTables();
  await loadSummary();
  await loadServiceRequests();
  if (state.section === 'menu') await loadMenu();
  if (state.section === 'customers') {
    await loadFeedback();
    await loadCrm();
  }
  if (state.section === 'account') await loadAccount();
}

async function loadPublicConfig() {
  try {
    const res = await fetch('/api/public/config', { cache: 'no-store' });
    if (!res.ok) return;
    state.config = { ...state.config, ...(await res.json()) };
  } catch {
    /* the defaults already carry the restaurant's UPI ID */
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

  await loadPublicConfig();

  const fromHash = window.location.hash.replace('#', '');
  showSection(SECTIONS[fromHash] ? fromHash : 'tables');

  await refresh();

  setInterval(() => {
    if (document.visibilityState === 'visible') refresh();
  }, 15000);

  if ('EventSource' in window) {
    const stream = new EventSource('/api/events');
    stream.addEventListener('service', () => loadServiceRequests({ announce: true }));
    stream.addEventListener('orders', () => {
      loadTables();
      loadSummary();
    });
    stream.addEventListener('tables', () => loadTables());
    stream.addEventListener('menu', () => {
      if (state.section === 'menu') loadMenu();
    });
  }
}

init();
