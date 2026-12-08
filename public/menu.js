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

const state = {
  categories: [],
  items: [],
  cart: new Map(),
  activeCategory: '',
  table: '',
  tableFixed: false,
  tables: [],
  currentOrder: null,
  pollTimer: null,
  config: {
    upiId: 'saffronandsage@upi',
    googleReviewUrl: '',
    cgstPercent: 2.5,
    sgstPercent: 2.5,
    passcodeRequired: true,
  },
  bill: null,
  split: 1,
  rating: 0,
  rated: false,
  serviceBusy: false,
};

const STATUS_COPY = {
  Pending: "We've received your order and sent it to the kitchen.",
  Preparing: 'Your food is being prepared by our chefs.',
  Ready: "Your order is ready — it's on the way to your table.",
  Completed: 'Order completed. We hope you enjoyed your meal!',
};

// Which category a guest is most likely to want next, given what is in the cart.
const UPSELL_RULES = [
  { when: ['Main Course'], missing: ['Drinks'], copy: 'Cool down your meal with a drink' },
  { when: ['Main Course'], missing: ['Starters'], copy: 'Start with a little something' },
  { when: ['Main Course'], missing: ['Desserts'], copy: 'Save room for dessert' },
  { when: ['Starters'], missing: ['Main Course'], copy: 'Turn that into a full meal' },
  { when: ['Drinks', 'Desserts'], missing: ['Main Course'], copy: 'Our mains pair beautifully with this' },
];

function cleanTableCode(value) {
  return String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9\- ]/g, '')
    .slice(0, 12);
}

function activeTables() {
  return state.tables.filter((table) => table.isActive !== false);
}

function tableOptions(selected) {
  const listed = activeTables();
  const fallback = Array.from({ length: 8 }, (_, index) => ({
    tableCode: `T${index + 1}`,
    label: `Table ${index + 1}`,
  }));
  const options = listed.length ? listed : fallback;

  return [
    '<option value="">Select your table…</option>',
    ...options.map(
      (table) =>
        `<option value="${escapeHtml(table.tableCode)}"${table.tableCode === selected ? ' selected' : ''}>${escapeHtml(table.label ?? table.tableCode)}</option>`,
    ),
  ].join('');
}

async function loadTables() {
  try {
    const res = await fetch('/api/tables', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    state.tables = data.tables ?? [];
  } catch {
    state.tables = [];
  }
}

async function loadConfig() {
  try {
    const res = await fetch('/api/public/config', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    state.config = { ...state.config, ...data };
  } catch {
    /* the defaults already carry a sensible UPI ID */
  }
}

// Single source of truth for the chosen table: keeps the header badge, the
// header picker and the checkout picker in step.
function setTable(code) {
  state.table = cleanTableCode(code);

  $('#table-badge').hidden = !state.table;
  $('#table-picker').hidden = state.tableFixed;
  if (state.table) $('#table-badge-code').textContent = state.table;

  $('#table-select').value = state.table;
  $('#checkout-table-select').value = state.table;
  $('#checkout-table').textContent = state.table || 'not chosen';
  $('#order-table-pin').value = storedPin();
  $('#checkout-table-row').hidden = state.tableFixed;
  $('#service-table').textContent = state.table || '—';
  $('#bill-table').textContent = state.table || '—';
  $('#order-again').href = state.table
    ? `/menu?table=${encodeURIComponent(state.table)}`
    : '/menu';

  refreshBill();
}

function renderTableControls(selected) {
  $('#table-select').innerHTML = tableOptions(selected);
  $('#checkout-table-select').innerHTML = tableOptions(selected);
}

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
  }, 3600);
}

// --- Per-table self-order PIN ---------------------------------------------
// The PIN is kept per table in sessionStorage, so a table orders two rounds
// without typing it twice, but a new browser session asks again.
const PIN_KEY = 'ss-table-pin';
let passcodePrompt = null;

function readPinStore() {
  try {
    const raw = sessionStorage.getItem(PIN_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function storedPin() {
  const stored = readPinStore();
  return stored && stored.table === state.table ? String(stored.pin ?? '') : '';
}

function storePin(pin) {
  try {
    sessionStorage.setItem(PIN_KEY, JSON.stringify({ table: state.table, pin }));
  } catch {
    /* private mode — the guest simply types it again next round */
  }
}

function forgetPin() {
  try {
    sessionStorage.removeItem(PIN_KEY);
  } catch {
    /* nothing stored */
  }
}

function askPasscode(message = '') {
  const error = $('#passcode-error');
  error.textContent = message;
  error.hidden = !message;
  $('#passcode-input').value = '';
  $('#passcode-modal').hidden = false;
  document.body.style.overflow = 'hidden';
  setTimeout(() => $('#passcode-input').focus(), 60);

  return new Promise((resolve) => {
    passcodePrompt = { resolve };
  });
}

function closePasscodeModal() {
  $('#passcode-modal').hidden = true;
  if ($('#checkout').hidden && $('#bill-modal').hidden) document.body.style.overflow = '';
  const pending = passcodePrompt;
  passcodePrompt = null;
  pending?.resolve('');
}

async function ensurePin(message) {
  const existing = storedPin();
  if (/^\d{4}$/.test(existing)) return existing;
  return askPasscode(message);
}

// Guest writes attach the table's PIN; a rejected PIN clears the cached one so
// the next attempt prompts again.
async function guestPost(url, payload, message) {
  const tablePin = await ensurePin(message);
  if (!tablePin) return { cancelled: true };

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, tablePin }),
  });
  const data = await res.json().catch(() => ({}));

  if (res.status === 403 && data.tablePin) {
    forgetPin();
    throw new Error(data.error || 'Ask your server for your table PIN.');
  }
  if (!res.ok) throw new Error(data.error || 'Could not reach the counter.');

  return { data, cancelled: false };
}

function cartTotals() {
  let count = 0;
  let subtotal = 0;
  for (const [id, qty] of state.cart) {
    const item = state.items.find((entry) => entry.id === id);
    if (!item) continue;
    count += qty;
    subtotal += item.price * qty;
  }
  return { count, subtotal };
}

function cartLines() {
  const lines = [];
  for (const [id, qty] of state.cart) {
    const item = state.items.find((entry) => entry.id === id);
    if (item) lines.push({ item, qty });
  }
  return lines;
}

async function loadMenu() {
  try {
    const res = await fetch('/api/menu', { cache: 'no-store' });
    if (!res.ok) throw new Error('Could not load the menu.');
    const data = await res.json();
    state.categories = data.categories ?? [];
    state.items = data.items ?? [];

    for (const id of [...state.cart.keys()]) {
      const item = state.items.find((entry) => entry.id === id);
      if (!item || !item.available) state.cart.delete(id);
    }

    const availableCategories = state.categories.filter((category) =>
      state.items.some((item) => item.category === category),
    );
    if (!state.activeCategory || !availableCategories.includes(state.activeCategory)) {
      state.activeCategory = availableCategories[0] ?? state.categories[0] ?? '';
    }

    renderTabs();
    renderMenu();
    updateCartBar();
    if (!$('#checkout').hidden) {
      renderCheckout();
    }
  } catch (error) {
    $('#menu-sections').innerHTML = `<div class="empty">${escapeHtml(error.message)} Please refresh.</div>`;
    $('#menu-count').textContent = 'Menu unavailable';
  }
}

function renderTabs() {
  const tabs = $('#tabs');
  tabs.innerHTML = state.categories
    .map(
      (category) => `
        <button class="tab ${category === state.activeCategory ? 'active' : ''}"
          type="button" data-category="${escapeHtml(category)}" role="tab"
          aria-selected="${category === state.activeCategory}">
          ${escapeHtml(category)}
        </button>`,
    )
    .join('');
}

function renderMenu() {
  const items = state.items.filter((item) => item.category === state.activeCategory);
  const wrap = $('#menu-sections');
  $('#menu-count').textContent = `${state.items.filter((item) => item.available).length} items available`;

  if (!items.length) {
    wrap.innerHTML = '<div class="empty">Nothing in this category yet. Try another tab.</div>';
    return;
  }

  wrap.innerHTML = `
    <section class="category-block">
      <div class="category-heading">
        <h2>${escapeHtml(state.activeCategory)}</h2>
        <span>${items.length} ${items.length === 1 ? 'item' : 'items'}</span>
      </div>
      <div class="menu-list">
        ${items.map(itemCard).join('')}
      </div>
    </section>`;
}

function itemCard(item) {
  const qty = state.cart.get(item.id) ?? 0;
  return `
    <article class="menu-item ${item.available ? '' : 'is-out'}" data-id="${item.id}">
      <div class="thumb" aria-hidden="true">${escapeHtml(item.emoji)}</div>
      <div class="item-body">
        <div class="item-title">
          <span class="veg-mark" aria-label="Vegetarian"></span>
          <h3>${escapeHtml(item.name)}</h3>
          ${item.available ? '' : '<span class="sold-out-badge">Sold Out</span>'}
        </div>
        <p class="item-desc">${escapeHtml(item.description)}</p>
        <div class="item-foot">
          <span class="price">${inr.format(item.price)}</span>
          ${
            item.available
              ? qty > 0
                ? `<div class="stepper">
                     <button type="button" data-act="dec" aria-label="Remove one ${escapeHtml(item.name)}">−</button>
                     <span>${qty}</span>
                     <button type="button" data-act="inc" aria-label="Add one ${escapeHtml(item.name)}">+</button>
                   </div>`
                : `<button class="add-btn" type="button" data-act="inc">+ Add</button>`
              : '<button class="add-btn" type="button" disabled>Sold Out</button>'
          }
        </div>
      </div>
    </article>`;
}

function updateCartBar() {
  const { count, subtotal } = cartTotals();
  $('#cart-count').textContent = count;
  $('#cart-total').textContent = inr.format(subtotal);
  $('#cart-meta').textContent =
    count === 0 ? 'No items yet' : `${count} ${count === 1 ? 'item' : 'items'} · taxes included`;
  $('#cart-bar').hidden = count === 0;
  syncDock();
}

// The floating service button sits on top of whatever bottom bars are showing.
function syncDock() {
  const stack = $('#bottom-stack');
  const dock = $('#service-dock');
  const height = [...stack.children].reduce(
    (sum, child) => sum + (child.hidden ? 0 : child.offsetHeight),
    0,
  );
  dock.style.bottom = `${height + 12}px`;
}

function changeQty(id, delta) {
  const item = state.items.find((entry) => entry.id === id);
  if (!item || !item.available) return;

  const next = Math.max(0, Math.min(20, (state.cart.get(id) ?? 0) + delta));
  if (next === 0) state.cart.delete(id);
  else state.cart.set(id, next);

  renderMenu();
  updateCartBar();
  if (!$('#checkout').hidden) renderCheckout();
}

// --- Smart cart upsell ------------------------------------------------------
function suggestions() {
  const lines = cartLines();
  if (!lines.length) return [];

  const categories = new Set(lines.map((line) => line.item.category));
  const inCart = new Set(state.cart.keys());
  const picked = [];
  const usedCategories = new Set();

  for (const rule of UPSELL_RULES) {
    if (!rule.when.some((category) => categories.has(category))) continue;
    if (rule.missing.some((category) => categories.has(category))) continue;
    for (const category of rule.missing) {
      if (usedCategories.has(category)) continue;
      const item = state.items.find(
        (entry) => entry.category === category && entry.available && !inCart.has(entry.id),
      );
      if (!item) continue;
      picked.push({ item, copy: rule.copy });
      usedCategories.add(category);
      break;
    }
    if (picked.length >= 2) break;
  }

  return picked;
}

function renderUpsell() {
  const picks = suggestions();
  const card = $('#upsell');
  if (!picks.length) {
    card.hidden = true;
    $('#upsell-list').innerHTML = '';
    return;
  }

  card.hidden = false;
  $('#upsell-title').textContent = picks[0].copy;
  $('#upsell-list').innerHTML = picks
    .map(
      ({ item, copy }) => `
        <div class="upsell-row">
          <span class="upsell-thumb" aria-hidden="true">${escapeHtml(item.emoji)}</span>
          <div class="upsell-info">
            <p class="upsell-name">${escapeHtml(item.name)}</p>
            <p class="upsell-meta">${escapeHtml(item.category)} · ${inr.format(item.price)}</p>
          </div>
          <button class="btn sm ghost" type="button" data-upsell="${item.id}">+ Add</button>
          <span class="visually-hidden">${escapeHtml(copy)}</span>
        </div>`,
    )
    .join('');
}

function renderCheckout() {
  const lines = cartLines();
  const subtotal = lines.reduce((sum, line) => sum + line.item.price * line.qty, 0);

  $('#checkout-table').textContent = state.table;
  $('#checkout-items').innerHTML = lines
    .map(
      ({ item, qty }) => `
        <div class="checkout-item">
          <span>${qty} × ${escapeHtml(item.name)}</span>
          <span>${inr.format(item.price * qty)}</span>
        </div>`,
    )
    .join('');
  $('#checkout-total').textContent = inr.format(subtotal);
  $('#confirm-total').textContent = inr.format(subtotal);
  renderUpsell();
}

function openCheckout() {
  if (state.cart.size === 0) return;
  closeServiceMenu();
  renderCheckout();
  $('#checkout-error').hidden = true;
  $('#checkout').hidden = false;
  document.body.style.overflow = 'hidden';
  setTimeout(() => $('#customer-name').focus(), 60);
}

function closeCheckout() {
  $('#checkout').hidden = true;
  if ($('#bill-modal').hidden) document.body.style.overflow = '';
}

function showCheckoutError(message) {
  const el = $('#checkout-error');
  el.textContent = message;
  el.hidden = false;
}

async function submitOrder(event) {
  event.preventDefault();
  if (!state.table) {
    showCheckoutError('Choose your table before placing the order.');
    $('#checkout-table-select').focus();
    return;
  }

  const name = $('#customer-name').value.trim();
  if (!name) {
    showCheckoutError('Add your name so the kitchen can call your order.');
    $('#customer-name').focus();
    return;
  }

  const pin = $('#order-table-pin').value.replace(/\D/g, '').slice(0, 4);
  if (pin.length !== 4) {
    showCheckoutError('Enter the 4-digit PIN printed on your table stand.');
    $('#order-table-pin').focus();
    return;
  }

  const lines = cartLines();
  if (!lines.length) {
    closeCheckout();
    return;
  }

  const button = $('#confirm-order');
  button.disabled = true;
  button.textContent = 'Placing order…';

  try {
    const res = await fetch('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        table: state.table,
        tablePin: pin,
        items: lines.map(({ item, qty }) => ({ id: item.id, qty })),
        customerName: name,
        phone: $('#customer-phone').value.trim(),
        note: $('#order-note').value.trim(),
        // No payment choice up front — guests settle at the table via the bill.
        paymentMethod: 'Cash',
      }),
    });
    const data = await res.json().catch(() => ({}));

    if (res.status === 403 && data.tablePin) {
      forgetPin();
      $('#order-table-pin').value = '';
      $('#order-table-pin').focus();
      throw new Error(data.error || 'Ask your server for your table PIN.');
    }
    if (!res.ok) throw new Error(data.error || 'Could not reach the counter.');

    storePin(pin);
    state.cart.clear();
    updateCartBar();
    closeCheckout();
    showConfirmation(data.order);
    await loadMenu();
    await refreshBill();
  } catch (error) {
    showCheckoutError(error.message);
  } finally {
    button.disabled = false;
    button.textContent = `Confirm Order · ${inr.format(cartTotals().subtotal)}`;
  }
}

function showConfirmation(order) {
  state.currentOrder = order;
  $('#menu-view').hidden = true;
  $('#cart-bar').hidden = true;
  $('#confirmation').hidden = false;

  $('#confirm-number').textContent = `#${order.orderNumber}`;
  $('#confirm-meta').textContent = `Table ${order.tableCode ?? order.table} · ${new Date(order.createdAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}`;
  $('#confirm-items').innerHTML = order.items
    .map(
      (item) => `
        <div class="confirm-item">
          <span><span class="qty-pill">${item.qty}×</span>${escapeHtml(item.name)}</span>
          <span class="muted">${inr.format(item.price * item.qty)}</span>
        </div>`,
    )
    .join('');
  $('#confirm-order-total').textContent = inr.format(order.total);
  $('#order-again').href = `/menu?table=${encodeURIComponent(state.table)}`;

  updateTracker(order);
  startTracking(order.id);
  syncDock();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function updateTracker(order) {
  const steps = [...document.querySelectorAll('#tracker li')];
  const index = Math.max(0, steps.findIndex((li) => li.dataset.step === order.status));

  steps.forEach((li, position) => {
    li.classList.toggle('done', position < index || order.status === 'Completed');
    li.classList.toggle('active', position === index && order.status !== 'Completed');
  });

  $('#status-line').textContent = STATUS_COPY[order.status] ?? STATUS_COPY.Pending;
  $('#payment-note').innerHTML = `
    <span class="chip ${order.paymentStatus === 'Paid' ? 'paid' : 'unpaid'}">${order.paymentStatus}</span>
    <span class="muted small">No payment was taken in the app — open your bill whenever you're ready.</span>`;
}

function startTracking(orderId) {
  clearInterval(state.pollTimer);
  const tick = async () => {
    try {
      const res = await fetch(`/api/orders/${orderId}`, { cache: 'no-store' });
      if (!res.ok) return;
      const { order } = await res.json();
      state.currentOrder = order;
      updateTracker(order);
      if (order.status === 'Completed') clearInterval(state.pollTimer);
    } catch {
      /* keep the last known state; the next tick retries */
    }
  };
  state.pollTimer = setInterval(tick, 3000);
  tick();
}

// --- Table service ---------------------------------------------------------
function openServiceMenu() {
  $('#service-menu').hidden = false;
  $('#service-more').setAttribute('aria-expanded', 'true');
}

function closeServiceMenu() {
  $('#service-menu').hidden = true;
  $('#service-more').setAttribute('aria-expanded', 'false');
}

async function requestService(type) {
  if (!state.table) {
    toast('Pick your table first — then we can find you.', true);
    $('#table-select').focus();
    return;
  }
  if (state.serviceBusy) return;

  state.serviceBusy = true;
  try {
    const { cancelled } = await guestPost(
      '/api/service-requests',
      { table: state.table, type },
      'Enter your table PIN and we will send someone over.',
    );
    if (cancelled) return;

    closeServiceMenu();
    if (type === 'bill') {
      await openBill();
      toast('Bill request sent — a steward is on the way.');
    } else if (type === 'water') {
      toast(`Water is on its way to ${state.table}.`);
    } else {
      toast(`A steward has been called to ${state.table}.`);
    }
  } catch (error) {
    toast(error.message, true);
  } finally {
    state.serviceBusy = false;
  }
}

// --- Table bill ------------------------------------------------------------
async function refreshBill() {
  if (!state.table) {
    state.bill = null;
    $('#bill-prompt').hidden = true;
    syncDock();
    return null;
  }

  try {
    const res = await fetch(`/api/tables/${encodeURIComponent(state.table)}/bill`, {
      cache: 'no-store',
    });
    if (!res.ok) throw new Error('Could not load the bill.');
    const data = await res.json();
    state.bill = data.bill;
  } catch {
    return state.bill;
  }

  const due = state.bill?.hasOrders && state.bill.dueAmount > 0;
  $('#bill-prompt').hidden = !due;
  syncDock();
  return state.bill;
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

function renderBill() {
  const bill = state.bill;
  const ordersWrap = $('#bill-orders');
  const totals = $('#bill-totals');

  if (!bill || !bill.hasOrders) {
    ordersWrap.innerHTML =
      '<div class="empty">No orders at this table yet. Add a dish from the menu first.</div>';
    totals.innerHTML = '';
    $('#bill-split').hidden = true;
    $('#bill-pay').hidden = true;
    $('#upi-panel').hidden = true;
    $('#rating').hidden = true;
    return;
  }

  const payable = bill.dueAmount > 0 ? bill.dueAmount : 0;
  const settled = payable === 0;
  const cgstPercent = bill.cgstPercent ?? state.config.cgstPercent ?? 2.5;
  const sgstPercent = bill.sgstPercent ?? state.config.sgstPercent ?? 2.5;
  const taxLines =
    bill.taxTotal > 0
      ? `<div><dt>CGST ${cgstPercent}%</dt><dd>${inr.format(bill.cgst)}</dd></div>
         <div><dt>SGST ${sgstPercent}%</dt><dd>${inr.format(bill.sgst)}</dd></div>`
      : '';

  ordersWrap.innerHTML = `
    <p class="bill-meta">
      Order ${bill.orders.map((order) => `#${order.orderNumber}`).join(' · ')} ·
      ${bill.itemCount} ${bill.itemCount === 1 ? 'item' : 'items'}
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
      .join('')}
    ${
      bill.orders.length > 1
        ? `<div class="bill-runs">${bill.orders
            .map(
              (order) =>
                `<span class="chip subtle">#${order.orderNumber} · ${inr.format(order.total)} · ${escapeHtml(order.status)}</span>`,
            )
            .join('')}</div>`
        : ''
    }`;

  totals.innerHTML = `
    <div><dt>Item total</dt><dd>${inr.format(bill.taxableAmount)}</dd></div>
    ${taxLines}
    <div class="bill-grand"><dt>Grand total</dt><dd>${inr.format(bill.grandTotal)}</dd></div>
    ${
      bill.paidAmount > 0
        ? `<div><dt>Already paid</dt><dd>− ${inr.format(bill.paidAmount)}</dd></div>
           <div class="bill-grand"><dt>Balance due</dt><dd>${inr.format(bill.dueAmount)}</dd></div>`
        : ''
    }`;

  $('#bill-split').hidden = settled;
  $('#bill-pay').hidden = settled;
  $('#upi-panel').hidden = true;
  $('#bill-confirm').hidden = settled;
  if (settled) {
    $('#bill-confirm').hidden = false;
    $('#bill-confirm').textContent = 'This bill is settled — thank you for dining with us!';
  }

  renderSplit();
  $('#rating').hidden = false;
}

function renderSplit() {
  const bill = state.bill;
  if (!bill?.hasOrders || bill.dueAmount <= 0) {
    $('#split-amount').textContent = '';
    return;
  }

  const people = state.split;
  const perPerson = bill.dueAmount / people;
  document.querySelectorAll('#split-options button').forEach((button) => {
    const active = Number(button.dataset.split) === people;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  $('#split-amount').textContent =
    people === 1
      ? `${inr.format(bill.dueAmount)} for the whole table`
      : `${inrPaise.format(perPerson)} per person · ${people} ways`;
}

function upiUri() {
  const bill = state.bill;
  if (!bill || bill.dueAmount <= 0) return '';
  const amount = (bill.dueAmount / state.split).toFixed(2);
  return `upi://pay?pa=${encodeURIComponent(state.config.upiId)}&pn=Saffron%20%26%20Sage&am=${amount}&cu=INR`;
}

function showUpiQr() {
  const uri = upiUri();
  if (!uri) return;

  const panel = $('#upi-panel');
  try {
    $('#upi-qr').innerHTML = qrSvg(uri, { size: 190, margin: 2 });
  } catch {
    $('#upi-qr').innerHTML = '<p class="muted small">Could not draw the QR — pay at the counter.</p>';
  }

  const share = state.bill.dueAmount / state.split;
  $('#upi-note').textContent = `Scan with any UPI app to pay ${inrPaise.format(share)}`;
  $('#upi-id').textContent = state.config.upiId;
  panel.hidden = false;
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function askWaiterForQr() {
  const button = $('#ask-waiter');
  button.disabled = true;
  try {
    const { cancelled } = await guestPost(
      '/api/service-requests',
      { table: state.table, type: 'bill' },
      'Enter the table passcode to call a steward.',
    );
    if (cancelled) return;

    const note = $('#bill-confirm');
    note.hidden = false;
    note.textContent = `Done — Table ${state.table} is on the counter's alert list. Pay by QR machine or cash; your bill stays open until it is settled.`;
    toast('A steward is on the way with the bill.');
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
  }
}

async function openBill() {
  if (!state.table) {
    toast('Pick your table first to see your bill.', true);
    return;
  }

  closeServiceMenu();
  await refreshBill();
  renderBill();
  $('#bill-modal').hidden = false;
  document.body.style.overflow = 'hidden';
}

function closeBill() {
  $('#bill-modal').hidden = true;
  if ($('#checkout').hidden) document.body.style.overflow = '';
}

// --- Guest rating ----------------------------------------------------------
function setStars(count) {
  state.rating = count;
  document.querySelectorAll('#stars button').forEach((button) => {
    button.classList.toggle('is-on', Number(button.dataset.star) <= count);
  });
}

async function sendRating(rating, extra = {}) {
  const res = await fetch('/api/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      rating,
      table: state.table || null,
      orderId: extra.orderId ?? null,
      note: extra.note ?? '',
      name: extra.name ?? '',
      phone: extra.phone ?? '',
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not send your feedback.');
  return data;
}

async function rate(stars) {
  setStars(stars);
  $('#feedback-error').hidden = true;

  if (stars <= 3) {
    $('#rating-google').hidden = true;
    $('#rating-done').hidden = true;
    $('#rating-private').hidden = false;
    $('#rating-private-note').textContent = `Thanks for the honest ${stars}-star note — this stays private, only the owner sees it.`;
    setTimeout(() => $('#feedback-note').focus(), 50);
    return;
  }

  $('#rating-private').hidden = true;
  try {
    const data = await sendRating(stars);
    state.rated = true;

    const reviewUrl = data.googleReviewUrl || state.config.googleReviewUrl;
    if (reviewUrl) {
      $('#google-link').href = reviewUrl;
      $('#rating-google').hidden = false;
    } else {
      $('#rating-done').hidden = false;
      $('#rating-done').textContent =
        'Thank you! Add your Google review link in Settings to send happy guests straight there.';
    }
  } catch (error) {
    toast(error.message, true);
  }
}

async function submitPrivateFeedback(event) {
  event.preventDefault();
  const note = $('#feedback-note').value.trim();
  if (!note) {
    $('#feedback-error').textContent = 'A line or two helps us fix it.';
    $('#feedback-error').hidden = false;
    return;
  }

  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await sendRating(state.rating, {
      note,
      name: $('#feedback-name').value.trim(),
      phone: $('#feedback-phone').value.trim(),
    });
    $('#rating-private').hidden = true;
    $('#rating-done').hidden = false;
    $('#rating-done').textContent = 'Thank you — the owner will read this before tomorrow’s service.';
    state.rated = true;
  } catch (error) {
    $('#feedback-error').textContent = error.message;
    $('#feedback-error').hidden = false;
  } finally {
    button.disabled = false;
  }
}

// --- Events ---------------------------------------------------------------
$('#tabs').addEventListener('click', (event) => {
  const tab = event.target.closest('[data-category]');
  if (!tab) return;
  state.activeCategory = tab.dataset.category;
  renderTabs();
  renderMenu();
});

$('#menu-sections').addEventListener('click', (event) => {
  const button = event.target.closest('[data-act]');
  if (!button) return;
  const card = button.closest('.menu-item');
  if (!card) return;
  changeQty(Number(card.dataset.id), button.dataset.act === 'inc' ? 1 : -1);
});

$('#upsell-list').addEventListener('click', (event) => {
  const button = event.target.closest('[data-upsell]');
  if (!button) return;
  changeQty(Number(button.dataset.upsell), 1);
  toast('Added to your order');
});

$('#table-select').addEventListener('change', (event) => setTable(event.target.value));
$('#checkout-table-select').addEventListener('change', (event) => setTable(event.target.value));

$('#place-order').addEventListener('click', openCheckout);
$('#close-checkout').addEventListener('click', closeCheckout);
$('#checkout').addEventListener('click', (event) => {
  if (event.target === $('#checkout')) closeCheckout();
});
$('#checkout-form').addEventListener('submit', submitOrder);

// The floating Call Waiter button is one tap; the ⋯ button opens the smaller
// water and bill requests.
$('#service-toggle').addEventListener('click', () => requestService('waiter'));
$('#service-more').addEventListener('click', () => {
  if ($('#service-menu').hidden) openServiceMenu();
  else closeServiceMenu();
});

$('#service-menu').addEventListener('click', (event) => {
  const button = event.target.closest('[data-service]');
  if (button) requestService(button.dataset.service);
});

$('#open-bill').addEventListener('click', openBill);
$('#confirm-open-bill').addEventListener('click', openBill);
$('#close-bill').addEventListener('click', closeBill);
$('#bill-modal').addEventListener('click', (event) => {
  if (event.target === $('#bill-modal')) closeBill();
});

$('#split-options').addEventListener('click', (event) => {
  const button = event.target.closest('[data-split]');
  if (!button) return;
  state.split = Number(button.dataset.split);
  renderSplit();
  if (!$('#upi-panel').hidden) showUpiQr();
});

$('#pay-upi').addEventListener('click', showUpiQr);
$('#ask-waiter').addEventListener('click', askWaiterForQr);

$('#stars').addEventListener('click', (event) => {
  const button = event.target.closest('[data-star]');
  if (button) rate(Number(button.dataset.star));
});

$('#rating-private').addEventListener('submit', submitPrivateFeedback);

$('#passcode-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const code = $('#passcode-input').value.replace(/\D/g, '').slice(0, 4);
  if (code.length !== 4) {
    const error = $('#passcode-error');
    error.textContent = 'The passcode is 4 digits — it is printed on your table stand.';
    error.hidden = false;
    return;
  }

  storePin(code);
  $('#order-table-pin').value = code;
  $('#passcode-error').hidden = true;
  $('#passcode-modal').hidden = true;
  if ($('#checkout').hidden && $('#bill-modal').hidden) document.body.style.overflow = '';

  const pending = passcodePrompt;
  passcodePrompt = null;
  pending?.resolve(code);
});

$('#close-passcode').addEventListener('click', closePasscodeModal);
$('#passcode-modal').addEventListener('click', (event) => {
  if (event.target === $('#passcode-modal')) closePasscodeModal();
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!$('#passcode-modal').hidden) closePasscodeModal();
  else if (!$('#bill-modal').hidden) closeBill();
  else if (!$('#checkout').hidden) closeCheckout();
  else closeServiceMenu();
});

document.addEventListener('click', (event) => {
  if (!event.target.closest('#service-dock')) closeServiceMenu();
});

window.addEventListener('resize', syncDock);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshBill();
});

async function init() {
  const fromUrl = cleanTableCode(new URLSearchParams(window.location.search).get('table'));
  await Promise.all([loadTables(), loadConfig()]);

  const known = activeTables().map((table) => table.tableCode);
  const usable = Boolean(fromUrl) && (known.length === 0 || known.includes(fromUrl));

  state.tableFixed = usable;
  renderTableControls(usable ? fromUrl : '');
  setTable(usable ? fromUrl : '');

  if (fromUrl && !usable) {
    toast(`Table ${fromUrl} is closed right now. Pick another table.`, true);
  }

  loadMenu();
}

init();
