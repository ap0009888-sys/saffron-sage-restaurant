import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CATEGORIES,
  ORDER_STATUSES,
  addAutomationLog,
  addWhatsAppMessage,
  createMenuItem,
  createOrder,
  db,
  getDaySummary,
  getOrder,
  getOrdersInRange,
  listActiveOrders,
  listAutomationLogs,
  listMenuItems,
  listWhatsAppMessages,
  readSettings,
  saveSettings,
  updateMenuItem,
  updateOrder,
} from './db.js';
import {
  ROLE_LABELS,
  SESSION_TTL_MS,
  clearLoginAttempts,
  configurePins,
  createSession,
  endSession,
  getSession,
  loginRetryAfterMs,
  recordFailedLogin,
  requireApi,
  requirePage,
  roleForPin,
  setSessionCookie,
} from './auth.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '200kb' }));
configurePins();

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// --- Sign in ---------------------------------------------------------------
app.get('/login', (req, res) => {
  const session = getSession(req, res);
  if (session) return res.redirect(302, '/kitchen');
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(PUBLIC_DIR, 'login.html'));
});

app.get('/api/auth/session', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const session = getSession(req, res);
  if (!session) return res.status(401).json({ error: 'Not signed in.', login: true });
  res.json({
    role: session.role,
    roleLabel: ROLE_LABELS[session.role],
    expiresAt: session.expiresAt,
    timeoutMinutes: Math.round(SESSION_TTL_MS / 60000),
  });
});

app.post('/api/auth/login', (req, res) => {
  const ip = clientIp(req);
  const waitMs = loginRetryAfterMs(ip);
  if (waitMs > 0) {
    res.set('Retry-After', String(Math.ceil(waitMs / 1000)));
    return res.status(429).json({
      error: `Too many wrong PINs. Try again in ${Math.max(1, Math.ceil(waitMs / 60000))} minute(s).`,
    });
  }

  const role = roleForPin(req.body?.pin);
  if (!role) {
    recordFailedLogin(ip);
    return res.status(401).json({ error: 'That PIN is not recognised.' });
  }

  clearLoginAttempts(ip);
  const { token, expiresAt } = createSession(role);
  setSessionCookie(res, token);
  res.set('Cache-Control', 'no-store');
  res.json({ role, roleLabel: ROLE_LABELS[role], redirect: '/kitchen', expiresAt });
});

app.post('/api/auth/logout', (req, res) => {
  endSession(req, res);
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true });
});

// --- Server-Sent Events: the kitchen board updates the instant an order changes.
const streamClients = new Set();

function broadcast(event, payload) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of streamClients) {
    try {
      client.write(frame);
    } catch {
      streamClients.delete(client);
    }
  }
}

app.get('/api/events', requireApi('owner', 'staff'), (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  streamClients.add(res);

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(heartbeat);
      streamClients.delete(res);
    }
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    streamClients.delete(res);
  });
});

// --- Pages ----------------------------------------------------------------
const page = (file) => (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(PUBLIC_DIR, file));
};

app.get(['/', '/menu'], page('menu.html'));
app.get('/kitchen', requirePage('owner', 'staff'), page('kitchen.html'));
app.get('/admin', requirePage('owner'), page('admin.html'));
app.get('/settings', requirePage('owner'), page('settings.html'));

// The private pages are only served through the guarded routes above, so the
// raw .html files stay behind the PIN even though public/ is served statically.
for (const name of ['kitchen', 'admin', 'settings']) {
  app.get(`/${name}.html`, (_req, res) => res.redirect(302, `/${name}`));
}

app.use(
  express.static(PUBLIC_DIR, {
    index: false,
    setHeaders(res) {
      res.set('Cache-Control', 'no-cache');
    },
  }),
);

// --- Menu -----------------------------------------------------------------
app.get('/api/menu', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ categories: CATEGORIES, items: listMenuItems() });
});

app.post('/api/menu', requireApi('owner'), (req, res, next) => {
  try {
    const body = req.body ?? {};
    const name = cleanText(body.name, 80);
    if (!name) throw new ApiError(400, 'Item name is required.');

    const category = String(body.category ?? '').trim();
    if (!CATEGORIES.includes(category)) throw new ApiError(400, 'Pick a valid category.');

    const price = Number(body.price);
    if (!Number.isInteger(price) || price < 1 || price > 100000) {
      throw new ApiError(400, 'Price must be a whole number between ₹1 and ₹1,00,000.');
    }

    const item = createMenuItem({
      name,
      description: cleanText(body.description, 300),
      price,
      category,
      emoji: cleanText(body.emoji, 8) || '🍽️',
    });
    broadcast('menu', { itemId: item.id });
    res.status(201).json({ item });
  } catch (error) {
    next(error);
  }
});

app.patch('/api/menu/:id', requireApi('owner'), (req, res, next) => {
  try {
    const id = toId(req.params.id);
    const body = req.body ?? {};
    const patch = {};

    if (body.name !== undefined) {
      const name = cleanText(body.name, 80);
      if (!name) throw new ApiError(400, 'Item name cannot be empty.');
      patch.name = name;
    }
    if (body.description !== undefined) patch.description = cleanText(body.description, 300);
    if (body.category !== undefined) {
      if (!CATEGORIES.includes(body.category)) throw new ApiError(400, 'Pick a valid category.');
      patch.category = body.category;
    }
    if (body.price !== undefined) {
      const price = Number(body.price);
      if (!Number.isInteger(price) || price < 1 || price > 100000) {
        throw new ApiError(400, 'Price must be a whole number between ₹1 and ₹1,00,000.');
      }
      patch.price = price;
    }
    if (body.available !== undefined) patch.available = Boolean(body.available);

    if (!Object.keys(patch).length) throw new ApiError(400, 'Nothing to update.');

    const item = updateMenuItem(id, patch);
    if (!item) throw new ApiError(404, 'Menu item not found.');
    broadcast('menu', { itemId: item.id });
    res.json({ item });
  } catch (error) {
    next(error);
  }
});

// --- Orders ---------------------------------------------------------------
app.get('/api/orders', requireApi('owner', 'staff'), (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ orders: listActiveOrders(), statuses: ORDER_STATUSES });
});

app.get('/api/orders/:id', (req, res, next) => {
  try {
    const order = getOrder(toId(req.params.id));
    if (!order) throw new ApiError(404, 'Order not found.');
    res.set('Cache-Control', 'no-store');
    res.json({ order });
  } catch (error) {
    next(error);
  }
});

app.post('/api/orders', (req, res, next) => {
  try {
    const body = req.body ?? {};
    const table = normaliseTable(body.table);
    const items = priceCart(body.items);

    const paymentMethod = normalisePaymentMethod(body.paymentMethod);
    const customerName = cleanText(body.customerName, 80) || null;
    const phone = normalisePhone(body.phone);
    const whatsappOptIn = body.whatsappOptIn === true || body.whatsappOptIn === 'true';

    if (whatsappOptIn && !phone) {
      throw new ApiError(400, 'Add a WhatsApp number to receive order updates.');
    }

    const order = createOrder({
      tableNumber: table,
      customerName,
      phone,
      whatsappOptIn,
      paymentMethod,
      items,
    });

    broadcast('orders', { orderId: order.id, event: 'created' });
    res.status(201).json({ order });

    // Fire-and-forget: the customer is never kept waiting on a webhook or WhatsApp call.
    queueAutomation('webhook:created', () => sendOrderWebhook(order));
    queueAutomation('whatsapp:placed', () => sendWhatsAppNotification(order, 'placed'));
  } catch (error) {
    next(error);
  }
});

app.patch('/api/orders/:id', requireApi('owner', 'staff'), (req, res, next) => {
  try {
    const id = toId(req.params.id);
    const body = req.body ?? {};
    const patch = {};

    if (body.status !== undefined) {
      if (!ORDER_STATUSES.includes(body.status)) throw new ApiError(400, 'Unknown order status.');
      patch.status = body.status;
    }
    if (body.paymentStatus !== undefined) {
      if (!['Paid', 'Unpaid'].includes(body.paymentStatus)) {
        throw new ApiError(400, 'Payment status must be Paid or Unpaid.');
      }
      patch.paymentStatus = body.paymentStatus;
    }
    if (!Object.keys(patch).length) throw new ApiError(400, 'Nothing to update.');

    const before = getOrder(id);
    if (!before) throw new ApiError(404, 'Order not found.');

    const order = updateOrder(id, patch);
    if (!order) throw new ApiError(404, 'Order not found.');
    broadcast('orders', { orderId: id, event: 'updated' });
    res.json({ order });

    if (order.paymentStatus === 'Paid' && before.paymentStatus !== 'Paid') {
      queueAutomation('webhook:paid', () => sendOrderWebhook(order));
    }
    if (order.status === 'Ready' && before.status !== 'Ready') {
      queueAutomation('whatsapp:ready', () => sendWhatsAppNotification(order, 'ready'));
    }
  } catch (error) {
    next(error);
  }
});

// --- Integrations & automation settings -----------------------------------
function publicSettings(settings) {
  return {
    webhookUrl: settings.webhookUrl,
    whatsappPhoneNumberId: settings.whatsappPhoneNumberId,
    whatsappTestMode: settings.whatsappTestMode,
    hasAccessToken: Boolean(settings.whatsappAccessToken),
    accessTokenPreview: settings.whatsappAccessToken
      ? `••••${settings.whatsappAccessToken.slice(-4)}`
      : '',
  };
}

function settingsSnapshot() {
  return {
    settings: publicSettings(readSettings()),
    logs: listAutomationLogs(40),
    inbox: listWhatsAppMessages(40),
  };
}

app.get('/api/settings', requireApi('owner'), (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(settingsSnapshot());
});

app.patch('/api/settings', requireApi('owner'), (req, res, next) => {
  try {
    const body = req.body ?? {};
    const patch = {};

    if (body.webhookUrl !== undefined) {
      const raw = String(body.webhookUrl ?? '').trim();
      if (raw) {
        let parsed;
        try {
          parsed = new URL(raw);
        } catch {
          throw new ApiError(400, 'Enter a valid webhook URL.');
        }
        if (!['http:', 'https:'].includes(parsed.protocol)) {
          throw new ApiError(400, 'Webhook URL must start with http:// or https://.');
        }
        patch.webhookUrl = parsed.toString();
      } else {
        patch.webhookUrl = '';
      }
    }

    if (body.whatsappPhoneNumberId !== undefined) {
      const id = String(body.whatsappPhoneNumberId ?? '').trim();
      if (id && !/^\d{5,30}$/.test(id)) {
        throw new ApiError(400, 'Phone Number ID should be the numeric ID from Meta.');
      }
      patch.whatsappPhoneNumberId = id;
    }

    if (body.accessToken !== undefined) {
      const token = String(body.accessToken ?? '').trim();
      if (token.length > 3000) throw new ApiError(400, 'Access token is too long.');
      if (token) patch.whatsappAccessToken = token;
    }

    if (body.whatsappTestMode !== undefined) {
      patch.whatsappTestMode = Boolean(body.whatsappTestMode);
    }

    if (!Object.keys(patch).length) throw new ApiError(400, 'Nothing to update.');

    saveSettings(patch);
    broadcast('automation', { channel: 'settings' });
    res.json(settingsSnapshot());
  } catch (error) {
    next(error);
  }
});

// --- Owner reports --------------------------------------------------------
app.get('/api/admin/summary', requireApi('owner'), (req, res, next) => {
  try {
    const { start, end, date } = resolveDay(req.query.date);
    res.set('Cache-Control', 'no-store');
    res.json({ date, ...getDaySummary(start, end) });
  } catch (error) {
    next(error);
  }
});

app.get('/api/admin/export.csv', requireApi('owner'), (req, res, next) => {
  try {
    const { start, end, date } = resolveDay(req.query.date);
    const orders = getOrdersInRange(start, end);

    const header = [
      'Order ID',
      'Date',
      'Time',
      'Table',
      'Customer',
      'Phone',
      'WhatsApp Opt-in',
      'Items',
      'Item Count',
      'Total (INR)',
      'Payment Method',
      'Payment Status',
      'Order Status',
    ];

    const rows = orders.map((order) => {
      const when = new Date(order.createdAt);
      const items = order.items.map((item) => `${item.qty}x ${item.name}`).join('; ');
      return [
        order.orderNumber,
        when.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
        when.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }),
        order.table,
        order.customerName ?? '',
        order.phone ?? '',
        order.whatsappOptIn ? 'Yes' : 'No',
        items,
        order.items.reduce((sum, item) => sum + item.qty, 0),
        order.total,
        order.paymentMethod,
        order.paymentStatus,
        order.status,
      ];
    });

    const totals = orders.reduce(
      (acc, order) => {
        acc.items += order.items.reduce((sum, item) => sum + item.qty, 0);
        acc.revenue += order.total;
        return acc;
      },
      { items: 0, revenue: 0 },
    );

    const csv = [header, ...rows, [], ['TOTAL', '', '', '', '', '', '', '', totals.items, totals.revenue, '', '', '']]
      .map((row) => row.map(csvCell).join(','))
      .join('\r\n');

    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="sales-${date}.csv"`,
      'Cache-Control': 'no-store',
    });
    res.send(`\uFEFF${csv}`);
  } catch (error) {
    next(error);
  }
});

// --- Helpers --------------------------------------------------------------
function clientIp(req) {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function cleanText(value, maxLength) {
  if (value === undefined || value === null) return '';
  return String(value).replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function toId(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id < 1) throw new ApiError(400, 'Invalid id.');
  return id;
}

function normaliseTable(value) {
  const table = String(value ?? 'T1')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9\- ]/g, '')
    .slice(0, 12);
  return table || 'T1';
}

function normalisePaymentMethod(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (['cash', 'cash at counter'].includes(raw)) return 'Cash';
  if (['upi', 'upi / online', 'upi/online', 'online'].includes(raw)) return 'UPI';
  throw new ApiError(400, 'Choose Cash at Counter or UPI / Online.');
}

function normalisePhone(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (!digits) return null;
  if (!/^(?:91)?[6-9]\d{9}$/.test(digits)) {
    throw new ApiError(400, 'Enter a valid 10-digit Indian mobile number.');
  }
  return digits.slice(-10);
}

function priceCart(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new ApiError(400, 'Your cart is empty.');
  }

  const merged = new Map();
  for (const entry of rawItems) {
    const id = Number(entry?.id ?? entry?.menuItemId);
    const qty = Number(entry?.qty ?? entry?.quantity);
    if (!Number.isInteger(id) || id < 1) throw new ApiError(400, 'Invalid item in cart.');
    if (!Number.isInteger(qty) || qty < 1 || qty > 20) {
      throw new ApiError(400, 'Quantity must be between 1 and 20.');
    }
    merged.set(id, (merged.get(id) ?? 0) + qty);
  }

  const menu = new Map(listMenuItems().map((item) => [item.id, item]));
  const priced = [];

  for (const [id, qty] of merged) {
    const item = menu.get(id);
    if (!item) throw new ApiError(400, 'One of the items is no longer on the menu.');
    if (!item.available) throw new ApiError(409, `${item.name} is out of stock right now.`);
    if (qty > 20) throw new ApiError(400, 'Maximum 20 of one item per order.');
    priced.push({ menuItemId: item.id, name: item.name, price: item.price, qty });
  }

  return priced;
}

function resolveDay(dateValue) {
  let base = new Date();
  let date = null;

  if (typeof dateValue === 'string' && dateValue.trim()) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateValue.trim())) {
      throw new ApiError(400, 'Date must look like YYYY-MM-DD.');
    }
    const [year, month, day] = dateValue.split('-').map(Number);
    base = new Date(year, month - 1, day);
    if (Number.isNaN(base.getTime())) throw new ApiError(400, 'Invalid date.');
    date = dateValue.trim();
  }

  const start = new Date(base.getFullYear(), base.getMonth(), base.getDate()).getTime();
  const end = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1).getTime();
  const iso = [
    base.getFullYear(),
    String(base.getMonth() + 1).padStart(2, '0'),
    String(base.getDate()).padStart(2, '0'),
  ].join('-');

  return { start, end, date: date ?? iso };
}

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// --- Outbound automation --------------------------------------------------
function queueAutomation(label, task) {
  task().catch((error) => console.error(`[automation:${label}]`, error));
}

function describeError(error) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'timed out after 6s';
  return error?.message ?? 'network error';
}

function webhookPayload(order) {
  return {
    order_id: order.orderNumber,
    table_no: order.table,
    items: order.items.map((item) => ({ name: item.name, qty: item.qty, price: item.price })),
    total_amount: order.total,
    payment_method: order.paymentMethod,
    status: order.status,
    created_at: new Date(order.createdAt).toISOString(),
  };
}

async function sendOrderWebhook(order) {
  const settings = readSettings();
  if (!settings.webhookUrl) return;

  let host = settings.webhookUrl;
  try {
    host = new URL(settings.webhookUrl).host;
  } catch {
    /* keep the raw value for the log */
  }

  try {
    const response = await fetch(settings.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'SaffronSage/1.0' },
      body: JSON.stringify(webhookPayload(order)),
      redirect: 'follow',
      signal: AbortSignal.timeout(6000),
    });

    addAutomationLog({
      type: 'Webhook',
      orderId: order.id,
      status: response.ok ? 'Success' : 'Failed',
      detail: response.ok
        ? `HTTP ${response.status} · order #${order.orderNumber} synced to ${host}`
        : `HTTP ${response.status} from ${host}`,
    });
  } catch (error) {
    addAutomationLog({
      type: 'Webhook',
      orderId: order.id,
      status: 'Failed',
      detail: `${host} · ${describeError(error)}`,
    });
  }

  broadcast('automation', { orderId: order.id, channel: 'webhook' });
}

function whatsappBody(order, kind) {
  const firstName = order.customerName ? order.customerName.split(' ')[0] : 'there';
  const payLabel =
    order.paymentMethod === 'UPI' ? 'UPI at the counter' : 'cash at the counter';

  if (kind === 'ready') {
    return `Good news ${firstName}! Your order #${order.orderNumber} is READY at Saffron & Sage.\n\nTable ${order.table} · ₹${order.total} to pay (${payLabel}).\n\nPlease keep this order number handy. Enjoy your meal!`;
  }

  const lines = order.items.map((item) => `${item.qty} × ${item.name}`).join('\n');
  return `Namaste ${firstName}! Your order #${order.orderNumber} is confirmed at Saffron & Sage.\n\n${lines}\n\nTotal: ₹${order.total} (${payLabel})\nTable: ${order.table}\n\nWe'll message you here when your food is ready.`;
}

async function sendWhatsAppNotification(order, kind) {
  if (!order.phone || !order.whatsappOptIn) return;

  const settings = readSettings();
  const body = whatsappBody(order, kind);
  const label = kind === 'ready' ? 'ready update' : 'order confirmation';

  if (settings.whatsappTestMode) {
    addWhatsAppMessage({
      orderId: order.id,
      customerName: order.customerName,
      phone: order.phone,
      body,
      mode: 'Simulated',
      status: 'Captured',
    });
    addAutomationLog({
      type: 'WhatsApp',
      orderId: order.id,
      status: 'Success',
      detail: `Simulated ${label} to +91 ${order.phone}`,
    });
    broadcast('whatsapp', { orderId: order.id });
    broadcast('automation', { orderId: order.id, channel: 'whatsapp' });
    return;
  }

  if (!settings.whatsappPhoneNumberId || !settings.whatsappAccessToken) {
    addAutomationLog({
      type: 'WhatsApp',
      orderId: order.id,
      status: 'Failed',
      detail: `${label} not sent — add Phone Number ID and Access Token, or turn on Test Mode.`,
    });
    broadcast('automation', { orderId: order.id, channel: 'whatsapp' });
    return;
  }

  const endpoint = `https://graph.facebook.com/v20.0/${encodeURIComponent(settings.whatsappPhoneNumberId)}/messages`;

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${settings.whatsappAccessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: `91${order.phone}`,
        type: 'text',
        text: { body },
      }),
      signal: AbortSignal.timeout(8000),
    });

    const data = await response.json().catch(() => ({}));

    if (response.ok) {
      addWhatsAppMessage({
        orderId: order.id,
        customerName: order.customerName,
        phone: order.phone,
        body,
        mode: 'Live',
        status: 'Sent',
      });
      addAutomationLog({
        type: 'WhatsApp',
        orderId: order.id,
        status: 'Success',
        detail: `Meta accepted ${label} for +91 ${order.phone}${data?.messages?.[0]?.id ? ` (${data.messages[0].id})` : ''}`,
      });
    } else {
      addWhatsAppMessage({
        orderId: order.id,
        customerName: order.customerName,
        phone: order.phone,
        body,
        mode: 'Live',
        status: 'Failed',
      });
      addAutomationLog({
        type: 'WhatsApp',
        orderId: order.id,
        status: 'Failed',
        detail: `Meta rejected ${label}: ${data?.error?.message ?? `HTTP ${response.status}`}`,
      });
    }
  } catch (error) {
    addAutomationLog({
      type: 'WhatsApp',
      orderId: order.id,
      status: 'Failed',
      detail: `${label} failed: ${describeError(error)}`,
    });
  }

  broadcast('automation', { orderId: order.id, channel: 'whatsapp' });
}

// --- Fallbacks ------------------------------------------------------------
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API route not found.' });
});

app.use((req, res) => {
  res.status(404).type('text/plain').send('Page not found. Try /menu, /kitchen or /admin.');
});

app.use((error, _req, res, _next) => {
  if (error instanceof SyntaxError && 'body' in error) {
    return res.status(400).json({ error: 'Invalid JSON body.' });
  }
  const status = error.status ?? 500;
  if (status >= 500) console.error('[server]', error);
  res.status(status).json({ error: error.message || 'Something went wrong.' });
});

const server = app.listen(PORT,'0.0.0.0', () => {
  const base = `http://${HOST}:${PORT}`;
  console.log('');
  console.log('  Saffron & Sage — Restaurant Order & Kitchen Automation');
  console.log('  ----------------------------------------------------');
  console.log(`  Customer menu   ${base}/menu?table=T1`);
  console.log(`  Kitchen board   ${base}/kitchen`);
  console.log(`  Owner summary   ${base}/admin`);
  console.log(`  Staff sign in   ${base}/login`);
  console.log(`  Session timeout ${Math.round(SESSION_TTL_MS / 60000)} min of inactivity`);
  console.log('');
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Start with: PORT=3001 npm start`);
    process.exit(1);
  }
  throw error;
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    for (const client of streamClients) client.end();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  });
}

//Bind server to 0.0.0.0
