import { apiFetch, applySession, loadSession, redirectToLogin, wireLogout } from './session.js';

const $ = (selector) => document.querySelector(selector);
const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});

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

async function loadSummary() {
  try {
    const res = await apiFetch('/api/admin/summary');
    if (!res.ok) throw new Error('Could not load today’s summary.');
    render(await res.json());
  } catch (error) {
    toast(error.message, true);
  }
}

function render(data) {
  $('#report-date').textContent = prettyDate(data.date);
  $('#kpi-orders').textContent = data.totalOrders;
  $('#kpi-orders-note').textContent = `${data.totalOrders} ${data.totalOrders === 1 ? 'bill' : 'bills'} closed today`;
  $('#kpi-revenue').textContent = inr.format(data.revenue);
  $('#kpi-revenue-note').textContent = `Avg bill ${inr.format(data.averageOrderValue)} · Paid ${inr.format(data.paidAmount)} · Unpaid ${inr.format(data.unpaidAmount)}`;
  $('#kpi-cash').textContent = inr.format(data.cash.amount);
  $('#kpi-cash-note').textContent = `${data.cash.orders} ${data.cash.orders === 1 ? 'order' : 'orders'} paid in cash`;
  $('#kpi-upi').textContent = inr.format(data.upi.amount);
  $('#kpi-upi-note').textContent = `${data.upi.orders} ${data.upi.orders === 1 ? 'order' : 'orders'} paid by UPI`;

  const csv = $('#download-csv');
  csv.href = `/api/admin/export.csv?date=${encodeURIComponent(data.date)}`;
  csv.setAttribute('download', `sales-${data.date}.csv`);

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
          <td>Table ${escapeHtml(order.table)}</td>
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

async function init() {
  const session = await loadSession();
  if (!session) {
    redirectToLogin();
    return;
  }
  applySession(session);
  wireLogout();

  loadSummary();
  setInterval(() => {
    if (document.visibilityState === 'visible') loadSummary();
  }, 15000);
}

init();
