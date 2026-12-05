import { apiFetch, applySession, loadSession, redirectToLogin, wireLogout } from './session.js';

const $ = (selector) => document.querySelector(selector);
const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});

const COLUMNS = [
  { status: 'Pending', key: 'pending', hint: 'New orders waiting to be started' },
  { status: 'Preparing', key: 'preparing', hint: 'On the stove right now' },
  { status: 'Ready', key: 'ready', hint: 'Ready to be served' },
];

const NEXT_ACTION = {
  Pending: { label: 'Start Preparing', status: 'Preparing', cls: '' },
  Preparing: { label: 'Mark Ready', status: 'Ready', cls: 'success' },
  Ready: { label: 'Complete Order', status: 'Completed', cls: 'dark' },
};

const state = {
  orders: [],
  menu: [],
  tables: [],
  requests: [],
  filter: '',
  filterSignature: '',
  tab: 'live',
  seen: new Set(),
  firstLoad: true,
  loading: false,
  lastErrorAt: 0,
  availabilityOpen: false,
  seenRequests: new Set(),
};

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
  }, 2800);
}

function timeOf(timestamp) {
  return new Date(timestamp).toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

// --- Guest service requests ------------------------------------------------
async function loadRequests() {
  try {
    const res = await apiFetch('/api/service-requests');
    if (!res.ok) return;
    const data = await res.json();
    state.requests = data.requests ?? [];
    renderRequests();
  } catch {
    /* the next poll retries */
  }
}

function waitingFor(timestamp) {
  const minutes = Math.max(0, Math.round((Date.now() - timestamp) / 60000));
  return minutes < 1 ? 'just now' : `${minutes} min`;
}

function renderRequests() {
  const section = $('#service-alerts');
  const list = $('#alert-list');
  const fresh = new Set();
  for (const request of state.requests) {
    if (!state.seenRequests.has(request.id)) fresh.add(request.id);
    state.seenRequests.add(request.id);
  }

  section.hidden = state.requests.length === 0;
  $('#alerts-count').textContent = `${state.requests.length} open`;

  if (!state.requests.length) {
    list.innerHTML = '';
    return;
  }

  list.innerHTML = state.requests
    .map(
      (request) => `
        <article class="alert-banner ${request.type} ${fresh.has(request.id) ? 'fresh' : ''}" data-request="${request.id}">
          <span class="alert-table">${escapeHtml(request.tableCode)}</span>
          <div class="alert-body">
            <p class="alert-label">Table ${escapeHtml(request.tableCode)} — ${escapeHtml(request.label)}</p>
            <p class="alert-meta">Waiting ${waitingFor(request.createdAt)} · ${timeOf(request.createdAt)}</p>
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
    await loadRequests();
  } catch (error) {
    toast(error.message, true);
  }
}

// --- In stock / sold out drawer -------------------------------------------
async function loadAvailability() {
  try {
    const res = await apiFetch('/api/menu');
    if (!res.ok) return;
    const data = await res.json();
    state.menu = data.items ?? [];
    renderAvailability(data.categories ?? []);
  } catch {
    $('#availability-list').innerHTML = '<span class="muted small">Could not load the menu.</span>';
  }
}

function renderAvailability(categories = null) {
  const soldOut = state.menu.filter((item) => !item.available).length;
  $('#availability-status').textContent = soldOut
    ? `${soldOut} sold out`
    : `${state.menu.length} in stock`;
  $('#availability-status').className = `chip ${soldOut ? 'unpaid' : 'paid'}`;

  if (!state.availabilityOpen) return;

  const order = categories ?? [...new Set(state.menu.map((item) => item.category))];
  const groups = order
    .map((category) => ({
      category,
      items: state.menu.filter((item) => item.category === category),
    }))
    .filter((group) => group.items.length);

  $('#availability-list').innerHTML = groups
    .map(
      (group) => `
        <div class="availability-group">
          <p class="eyebrow">${escapeHtml(group.category)}</p>
          ${group.items
            .map(
              (item) => `
              <div class="availability-row ${item.available ? '' : 'is-out'}">
                <span class="availability-name">${escapeHtml(item.emoji)} ${escapeHtml(item.name)}</span>
                <button class="switch" type="button" role="switch"
                  aria-checked="${item.available}"
                  aria-label="Mark ${escapeHtml(item.name)} ${item.available ? 'sold out' : 'in stock'}"
                  data-availability="${item.id}"></button>
                <span class="availability ${item.available ? 'on' : ''}">${item.available ? 'In stock' : 'Sold Out'}</span>
              </div>`,
            )
            .join('')}
        </div>`,
    )
    .join('');
}

async function toggleDishAvailability(id) {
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
    renderAvailability();
    toast(`${data.item.name} is ${data.item.available ? 'back in stock' : 'sold out'}`);
  } catch (error) {
    toast(error.message, true);
    await loadAvailability();
  }
}

// --- Live tables overview --------------------------------------------------
function visibleOrders() {
  if (!state.filter) return state.orders;
  return state.orders.filter((order) => (order.tableCode ?? order.table) === state.filter);
}

async function loadTables() {
  try {
    const res = await apiFetch('/api/tables');
    if (!res.ok) return;
    const data = await res.json();
    state.tables = (data.tables ?? []).filter((table) => table.isActive !== false);
    renderTables();
    renderTableFilter();
  } catch {
    /* the board keeps its last known state; the next poll retries */
  }
}

function renderTables() {
  const tiles = $('#table-tiles');
  if (!state.tables.length) {
    tiles.innerHTML = '<span class="muted small">No active tables yet.</span>';
    $('#tables-status').textContent = 'No tables';
    return;
  }

  const busy = state.tables.filter((table) => table.activeOrders > 0).length;
  $('#tables-status').textContent = `${state.tables.length - busy} free · ${busy} occupied`;

  tiles.innerHTML = state.tables
    .map(
      (table) => `
        <div class="table-tile ${table.activeOrders > 0 ? 'is-occupied' : 'is-free'}">
          <span class="table-tile-code">${escapeHtml(table.tableCode)}</span>
          <span class="table-tile-meta">${
            table.activeOrders > 0
              ? `${table.activeOrders} active order${table.activeOrders === 1 ? '' : 's'}`
              : 'Free'
          }</span>
        </div>`,
    )
    .join('');
}

function renderTableFilter() {
  const select = $('#table-filter');
  const codes = state.tables.map((table) => table.tableCode);
  if (state.filter && !codes.includes(state.filter)) state.filter = '';

  // Rebuild only when the floor plan changes, so the 3s poll never closes an
  // open dropdown under the user's fingers.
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

// --- Live orders ----------------------------------------------------------
async function loadOrders() {
  if (state.loading) return;
  state.loading = true;
  try {
    const res = await apiFetch('/api/orders');
    if (!res.ok) throw new Error('Could not load orders.');
    const data = await res.json();
    state.orders = data.orders ?? [];
    renderBoard();
    $('#live-count').textContent = visibleOrders().length;
    $('#board-foot').textContent = `Auto-refreshing every 3 seconds · Updated ${new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
    loadTables();
  } catch {
    const now = Date.now();
    if (now - state.lastErrorAt > 12000) {
      state.lastErrorAt = now;
      toast('Connection lost — retrying…', true);
    }
  } finally {
    state.loading = false;
  }
}

function renderBoard() {
  const fresh = new Set();
  if (!state.firstLoad) {
    for (const order of state.orders) {
      if (!state.seen.has(order.id)) fresh.add(order.id);
    }
  }
  for (const order of state.orders) state.seen.add(order.id);
  state.firstLoad = false;

  const shown = visibleOrders();

  $('#board').innerHTML = COLUMNS.map((column) => {
    const orders = shown.filter((order) => order.status === column.status);
    return `
      <section class="column ${column.key}">
        <div class="column-head">
          <span class="column-dot" aria-hidden="true"></span>
          <h2>${column.status}</h2>
          <span class="chip subtle">${orders.length}</span>
        </div>
        <p class="column-hint">${column.hint}</p>
        ${
          orders.length
            ? orders.map((order) => orderCard(order, fresh.has(order.id))).join('')
            : `<div class="column-empty">No ${column.status.toLowerCase()} orders right now.</div>`
        }
      </section>`;
  }).join('');
}

function orderCard(order, isFresh) {
  const next = NEXT_ACTION[order.status];
  const paid = order.paymentStatus === 'Paid';

  return `
    <article class="order-card ${isFresh ? 'fresh' : ''}" data-order="${order.id}">
      <div class="order-card-top">
        <span class="order-table-badge">${escapeHtml(order.tableCode ?? order.table)}</span>
      </div>
      <div class="order-head">
        <div>
          <p class="order-number">#${order.orderNumber}</p>
          <p class="order-table">${timeOf(order.createdAt)} · ${escapeHtml(order.customerName ?? 'Walk-in guest')}</p>
        </div>
      </div>

      <ul class="order-items">
        ${order.items
          .map(
            (item) => `
              <li>
                <span class="order-item-name">
                  <span class="qty-pill">${item.qty}×</span>${escapeHtml(item.name)}
                </span>
                <span class="line-total">${inr.format(item.price * item.qty)}</span>
              </li>`,
          )
          .join('')}
      </ul>

      <div class="order-total"><span>Total</span><strong>${inr.format(order.total)}</strong></div>

      <div class="chips">
        <span class="chip ${order.paymentMethod === 'UPI' ? 'upi' : 'cash'}">${order.paymentMethod === 'UPI' ? 'UPI' : 'Cash'}</span>
        <span class="chip ${paid ? 'paid' : 'unpaid'}">${paid ? 'Paid' : 'Unpaid'}</span>
      </div>

      <div class="actions">
        ${next ? `<button class="btn sm ${next.cls}" type="button" data-action="status" data-order="${order.id}" data-next="${next.status}">${next.label}</button>` : ''}
        ${
          paid
            ? '<span class="paid-note">Payment received</span>'
            : `<button class="btn sm ghost" type="button" data-action="paid" data-order="${order.id}">Mark Paid</button>`
        }
      </div>
    </article>`;
}

async function patchOrder(id, body) {
  try {
    const res = await apiFetch(`/api/orders/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not update the order.');

    if (body.paymentStatus) {
      toast(`Order #${data.order.orderNumber} marked ${body.paymentStatus.toLowerCase()}`);
    } else {
      toast(`Order #${data.order.orderNumber} → ${body.status}`);
    }
    await loadOrders();
  } catch (error) {
    toast(error.message, true);
    await loadOrders();
  }
}

// --- Menu manager ---------------------------------------------------------
async function loadManager() {
  try {
    const res = await apiFetch('/api/menu');
    if (!res.ok) throw new Error('Could not load the menu.');
    const data = await res.json();
    state.menu = data.items ?? [];
    renderManager(data.categories ?? []);
  } catch (error) {
    $('#manager-list').innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`;
  }
}

function renderManager(categories) {
  const select = $('#add-category');
  if (select.options.length === 0) {
    select.innerHTML = categories
      .map((category) => `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`)
      .join('');
  }

  const available = state.menu.filter((item) => item.available).length;
  $('#menu-total').textContent = `${available} of ${state.menu.length} available`;

  const groups = categories
    .map((category) => ({
      category,
      items: state.menu.filter((item) => item.category === category),
    }))
    .filter((group) => group.items.length);

  $('#manager-list').innerHTML = groups
    .map(
      (group) => `
        <div class="manager-group">
          <h3>${escapeHtml(group.category)}</h3>
          ${group.items.map(managerRow).join('')}
        </div>`,
    )
    .join('');
}

function managerRow(item) {
  return `
    <div class="manager-row ${item.available ? '' : 'is-out'}" data-id="${item.id}">
      <div class="manager-info">
        <p class="manager-name">${escapeHtml(item.emoji)} ${escapeHtml(item.name)}</p>
        <p class="manager-desc">${escapeHtml(item.description)}</p>
      </div>
      <div class="manager-controls">
        <label class="price-edit">
          ₹
          <input type="number" min="1" max="100000" step="1" value="${item.price}"
            data-price aria-label="Price for ${escapeHtml(item.name)}" />
        </label>
        <button class="btn sm ghost" type="button" data-save="${item.id}">Save</button>
        <button class="switch" type="button" role="switch" aria-checked="${item.available}"
          aria-label="Toggle availability for ${escapeHtml(item.name)}" data-toggle="${item.id}"></button>
        <span class="availability ${item.available ? 'on' : ''}">${item.available ? 'Available' : 'Out of stock'}</span>
      </div>
    </div>`;
}

async function savePrice(id, value) {
  const price = Number(value);
  if (!Number.isInteger(price) || price < 1 || price > 100000) {
    toast('Enter a whole rupee price between ₹1 and ₹1,00,000.', true);
    return;
  }
  const item = state.menu.find((entry) => entry.id === id);
  await updateMenuItem(id, { price }, `${item?.name ?? 'Item'} priced at ${inr.format(price)}`);
}

async function toggleAvailability(id) {
  const item = state.menu.find((entry) => entry.id === id);
  if (!item) return;
  await updateMenuItem(
    id,
    { available: !item.available },
    `${item.name} is now ${item.available ? 'out of stock' : 'available'}`,
  );
}

async function updateMenuItem(id, patch, successMessage) {
  try {
    const res = await apiFetch(`/api/menu/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not update the item.');
    toast(successMessage);
    await loadManager();
  } catch (error) {
    toast(error.message, true);
    await loadManager();
  }
}

async function addItem(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const payload = {
    name: form.name.value.trim(),
    category: form.category.value,
    price: Number(form.price.value),
    description: form.description.value.trim(),
  };

  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const res = await apiFetch('/api/menu', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not add the item.');
    form.reset();
    toast(`${data.item.name} added to the menu`);
    await loadManager();
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
  }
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
    $('#tab-live').hidden = state.tab !== 'live';
    $('#tab-menu').hidden = state.tab !== 'menu';
    if (state.tab === 'menu') loadManager();
  });
});

$('#table-filter').addEventListener('change', (event) => {
  state.filter = event.target.value;
  renderBoard();
  $('#live-count').textContent = visibleOrders().length;
});

$('#board').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const id = Number(button.dataset.order);
  button.disabled = true;
  if (button.dataset.action === 'status') {
    patchOrder(id, { status: button.dataset.next });
  } else {
    patchOrder(id, { paymentStatus: 'Paid' });
  }
});

$('#manager-list').addEventListener('click', (event) => {
  const save = event.target.closest('[data-save]');
  if (save) {
    const row = save.closest('.manager-row');
    savePrice(Number(save.dataset.save), row.querySelector('[data-price]').value);
    return;
  }
  const toggle = event.target.closest('[data-toggle]');
  if (toggle) {
    toggleAvailability(Number(toggle.dataset.toggle));
  }
});

$('#manager-list').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return;
  const input = event.target.closest('[data-price]');
  if (!input) return;
  event.preventDefault();
  const row = input.closest('.manager-row');
  savePrice(Number(row.dataset.id), input.value);
});

$('#alert-list').addEventListener('click', (event) => {
  const button = event.target.closest('[data-resolve]');
  if (!button) return;
  button.disabled = true;
  resolveRequest(Number(button.dataset.resolve));
});

$('#availability-toggle').addEventListener('click', async () => {
  state.availabilityOpen = !state.availabilityOpen;
  $('#availability-toggle').setAttribute('aria-expanded', String(state.availabilityOpen));
  $('#availability-body').hidden = !state.availabilityOpen;
  if (state.availabilityOpen) {
    if (!state.menu.length) await loadAvailability();
    else renderAvailability();
  }
});

$('#availability-list').addEventListener('click', (event) => {
  const toggle = event.target.closest('[data-availability]');
  if (toggle) toggleDishAvailability(Number(toggle.dataset.availability));
});

$('#add-item-form').addEventListener('submit', addItem);

function tickClock() {
  $('#clock').textContent = new Date().toLocaleTimeString('en-IN', { hour12: false });
}

function connectStream() {
  if (!('EventSource' in window)) return;
  const source = new EventSource('/api/events');
  source.addEventListener('orders', () => loadOrders());
  source.addEventListener('tables', () => loadTables());
  source.addEventListener('service', () => loadRequests());
  source.addEventListener('menu', () => {
    if (state.tab === 'menu') loadManager();
    if (state.availabilityOpen) loadAvailability();
  });
}

async function init() {
  tickClock();
  setInterval(tickClock, 1000);

  const session = await loadSession();
  if (!session) {
    redirectToLogin();
    return;
  }
  applySession(session);
  wireLogout();

  if (new URLSearchParams(window.location.search).get('restricted') === '1') {
    toast('That page needs the Owner PIN — the kitchen board is open to staff.', true);
    window.history.replaceState({}, '', '/kitchen');
  }

  loadOrders();
  loadRequests();
  setInterval(() => {
    if (document.visibilityState === 'visible') loadOrders();
  }, 3000);
  setInterval(() => {
    if (document.visibilityState === 'visible') loadRequests();
  }, 8000);
  connectStream();

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      loadOrders();
      loadRequests();
    }
  });
}

init();
