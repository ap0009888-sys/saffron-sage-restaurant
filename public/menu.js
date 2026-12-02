const $ = (selector) => document.querySelector(selector);
const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});

const state = {
  categories: [],
  items: [],
  cart: new Map(),
  activeCategory: '',
  table: 'T1',
  currentOrder: null,
  pollTimer: null,
};

const STATUS_COPY = {
  Pending: "We've received your order and sent it to the kitchen.",
  Preparing: 'Your food is being prepared by our chefs.',
  Ready: "Your order is ready — it's on the way to your table.",
  Completed: 'Order completed. We hope you enjoyed your meal!',
};

function getTable() {
  const raw = new URLSearchParams(window.location.search).get('table');
  const clean = String(raw ?? 'T1')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9\- ]/g, '')
    .slice(0, 12);
  return clean || 'T1';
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
  }, 3200);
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
      if (!state.items.some((item) => item.id === id)) state.cart.delete(id);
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
              : '<span class="out-label">Out of stock</span>'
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
  $('#cart-bar').hidden = count === 0 || !$('#confirmation').hidden;
}

function changeQty(id, delta) {
  const item = state.items.find((entry) => entry.id === id);
  if (!item || !item.available) return;

  const next = Math.max(0, Math.min(20, (state.cart.get(id) ?? 0) + delta));
  if (next === 0) state.cart.delete(id);
  else state.cart.set(id, next);

  renderMenu();
  updateCartBar();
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
}

function openCheckout() {
  if (state.cart.size === 0) return;
  renderCheckout();
  $('#checkout-error').hidden = true;
  $('#checkout').hidden = false;
  document.body.style.overflow = 'hidden';
  setTimeout(() => $('#customer-name').focus(), 60);
}

function closeCheckout() {
  $('#checkout').hidden = true;
  document.body.style.overflow = '';
}

function showCheckoutError(message) {
  const el = $('#checkout-error');
  el.textContent = message;
  el.hidden = false;
}

async function submitOrder(event) {
  event.preventDefault();
  const lines = cartLines();
  if (!lines.length) {
    closeCheckout();
    return;
  }

  const phone = $('#customer-phone').value.trim();
  const whatsappOptIn = $('#whatsapp-optin').checked;
  if (whatsappOptIn && !phone) {
    showCheckoutError('Add your WhatsApp number to receive order updates.');
    return;
  }

  const paymentMethod = $('#checkout-form input[name="paymentMethod"]:checked').value;
  const button = $('#confirm-order');
  button.disabled = true;
  button.textContent = 'Placing order…';

  try {
    const res = await fetch('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        table: state.table,
        items: lines.map(({ item, qty }) => ({ id: item.id, qty })),
        customerName: $('#customer-name').value.trim(),
        phone,
        whatsappOptIn,
        paymentMethod,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not place the order. Please try again.');

    state.cart.clear();
    updateCartBar();
    closeCheckout();
    showConfirmation(data.order);
    await loadMenu();
  } catch (error) {
    showCheckoutError(error.message);
  } finally {
    button.disabled = false;
    button.innerHTML = `Confirm Order · <span id="confirm-total">${inr.format(cartTotals().subtotal)}</span>`;
  }
}

function showConfirmation(order) {
  state.currentOrder = order;
  $('#menu-view').hidden = true;
  $('#cart-bar').hidden = true;
  $('#confirmation').hidden = false;

  $('#confirm-number').textContent = `#${order.orderNumber}`;
  $('#confirm-meta').textContent = `Table ${order.table} · ${new Date(order.createdAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}`;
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

  const total = inr.format(order.total);
  const paymentLine =
    order.paymentMethod === 'Cash'
      ? `Please pay <strong>${total}</strong> in cash at the counter.`
      : `Pay <strong>${total}</strong> by UPI at the counter, quoting order <strong>#${order.orderNumber}</strong>.`;
  const statusLine =
    order.paymentStatus === 'Paid'
      ? ' Payment received — thank you!'
      : ' Payment status: <strong>Unpaid</strong>.';

  $('#payment-note').innerHTML = `
    <span class="chip ${order.paymentMethod === 'UPI' ? 'upi' : 'cash'}">${order.paymentMethod === 'UPI' ? 'UPI / Online' : 'Cash at Counter'}</span>
    ${paymentLine}${statusLine}`;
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

$('#place-order').addEventListener('click', openCheckout);
$('#close-checkout').addEventListener('click', closeCheckout);
$('#checkout').addEventListener('click', (event) => {
  if (event.target === $('#checkout')) closeCheckout();
});
$('#checkout-form').addEventListener('submit', submitOrder);
$('#whatsapp-optin').addEventListener('change', (event) => {
  if (event.target.checked && !$('#customer-phone').value.trim()) {
    $('#customer-phone').focus();
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !$('#checkout').hidden) closeCheckout();
});

state.table = getTable();
$('#table-badge').textContent = `Table ${state.table}`;
$('#checkout-table').textContent = state.table;
$('#order-again').href = `/menu?table=${encodeURIComponent(state.table)}`;
loadMenu();
