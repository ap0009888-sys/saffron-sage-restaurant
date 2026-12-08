import crypto from 'node:crypto';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CATEGORIES,
  ORDER_STATUSES,
  SERVICE_REQUEST_TYPES,
  SNAPSHOT_VERSION,
  addAutomationLog,
  addWhatsAppMessage,
  createFeedback,
  createMenuItem,
  createOrder,
  createServiceRequest,
  createTable,
  db,
  ensureSettingDefaults,
  exportSnapshot,
  getDaySummary,
  getOrder,
  getOrdersInRange,
  getTableBill,
  getTableByCode,
  listActiveOrders,
  listAutomationLogs,
  listCustomers,
  listFeedback,
  listMenuItems,
  listServiceRequests,
  listTablesWithStats,
  importSnapshot,
  listWhatsAppMessages,
  normaliseTableCode,
  readSettings,
  recordCustomerContact,
  regenerateTablePin,
  resolveServiceRequest,
  saveSettings,
  settleTableBill,
  updateMenuItem,
  updateOrder,
  updateTable,
} from './db.js';
import {
  ROLE_LABELS,
  SESSION_TTL_MS,
  clearLoginAttempts,
  configurePins,
  countActiveSessions,
  createSession,
  endSession,
  getSession,
  isValidPin,
  loginAttemptsLeft,
  loginRetryAfterMs,
  pinManagedByEnv,
  recordFailedLogin,
  requireApi,
  requirePage,
  roleForPin,
  setPin,
  setSessionCookie,
} from './auth.js';
import {
  closePostgres,
  initPostgres,
  postgresEnabled,
  postgresStatus,
  scheduleFlush,
} from './store.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 3000;
// Render (and most PaaS hosts) need the server on every interface, not just loopback.
const HOST = process.env.HOST || '0.0.0.0';

const app = express();
app.disable('x-powered-by');
// A JSON backup restore can carry a year of orders, so the body limit is roomy.
app.use(express.json({ limit: '4mb' }));
configurePins();

class ApiError extends Error {
  constructor(status, message, extra = null) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

// Each table has its own PIN now, so the same code cannot be reused from the
// street. Tables created before PINs existed fall back to the daily passcode.
function verifyGuestPin(body, section) {
  const expected = String(section?.tablePin ?? '').trim();
  if (!expected) return verifyTablePasscode(body);

  const provided = String(body?.tablePin ?? body?.passcode ?? '').trim();
  const digest = (value) => crypto.createHash('sha256').update(String(value)).digest();
  const matches =
    provided.length === expected.length &&
    crypto.timingSafeEqual(digest(provided), digest(expected));

  if (!matches) {
    throw new ApiError(
      403,
      `Enter the 4-digit PIN for Table ${section.tableCode} — it is printed on the table stand.`,
      { tablePin: true },
    );
  }
}

// --- Guest throttling ------------------------------------------------------
// 10 writes a minute per IP is plenty for a table ordering rounds and still
// stops a single phone from flooding the kitchen.
const GUEST_WINDOW_MS = 60 * 1000;
const GUEST_MAX_WRITES = 10;
const guestBuckets = new Map();

function guestRateLimit(req, res, next) {
  const now = Date.now();
  const key = `${req.method}:${clientIp(req)}`;
  let bucket = guestBuckets.get(key);

  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + GUEST_WINDOW_MS };
    guestBuckets.set(key, bucket);
    if (guestBuckets.size > 2000) {
      for (const [entryKey, entry] of guestBuckets) {
        if (entry.resetAt <= now) guestBuckets.delete(entryKey);
      }
    }
  }

  bucket.count += 1;
  if (bucket.count > GUEST_MAX_WRITES) {
    const retrySeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.set('Retry-After', String(retrySeconds));
    return res.status(429).json({
      error: `Too many requests from this table — please wait ${Math.ceil(retrySeconds / 60)} minute(s) and try again.`,
    });
  }

  next();
}

// The daily passcode is written on the counter, so someone ordering from home
// cannot guess their way into the kitchen queue.
function verifyTablePasscode(body) {
  const expected = readSettings().tablePasscode;
  if (!expected) return;

  const provided = String(body?.passcode ?? '').trim();
  const digest = (value) => crypto.createHash('sha256').update(String(value)).digest();
  const matches = provided.length === expected.length && crypto.timingSafeEqual(digest(provided), digest(expected));

  if (!matches) {
    throw new ApiError(
      403,
      "Wrong table passcode — ask your server for today's 4-digit code.",
      { passcode: true },
    );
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
    const left = loginAttemptsLeft(ip);
    return res.status(401).json({
      error:
        left > 0
          ? `That PIN is not recognised. ${left} ${left === 1 ? 'try' : 'tries'} left before a 5-minute cooldown.`
          : 'Too many wrong PINs — sign-in is paused for 5 minutes.',
      attemptsLeft: left,
    });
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

// Rotating the door PINs needs the current owner PIN, so a stolen staff session
// cannot lock the owner out of their own restaurant.
app.post('/api/auth/pins', requireApi('owner'), (req, res, next) => {
  try {
    const ip = clientIp(req);
    const waitMs = loginRetryAfterMs(ip);
    if (waitMs > 0) {
      res.set('Retry-After', String(Math.ceil(waitMs / 1000)));
      throw new ApiError(429, 'Too many wrong PINs. Try again in a few minutes.');
    }

    const body = req.body ?? {};
    if (roleForPin(body.currentPin) !== 'owner') {
      recordFailedLogin(ip);
      throw new ApiError(401, 'Your current owner PIN is not correct.');
    }

    const changes = {};
    if (body.ownerPin !== undefined && String(body.ownerPin).trim()) {
      changes.owner = String(body.ownerPin).trim();
    }
    if (body.staffPin !== undefined && String(body.staffPin).trim()) {
      changes.staff = String(body.staffPin).trim();
    }
    if (!Object.keys(changes).length) {
      throw new ApiError(400, 'Enter a new owner PIN, a new staff PIN, or both.');
    }

    for (const [role, pin] of Object.entries(changes)) {
      if (!isValidPin(pin)) throw new ApiError(400, `${ROLE_LABELS[role]} PIN must be 4 to 8 digits.`);
      if (pinManagedByEnv(role)) {
        throw new ApiError(
          409,
          `${ROLE_LABELS[role]} PIN is set by the ${role === 'owner' ? 'OWNER_PIN' : 'STAFF_PIN'} environment variable. Change it there instead.`,
        );
      }
    }

    if (changes.owner && changes.staff && changes.owner === changes.staff) {
      throw new ApiError(400, 'Owner and staff PINs must be different.');
    }
    if (changes.owner && !changes.staff && roleForPin(changes.owner) === 'staff') {
      throw new ApiError(400, 'That is the current staff PIN — pick a different owner PIN.');
    }
    if (changes.staff && !changes.owner && roleForPin(changes.staff) === 'owner') {
      throw new ApiError(400, 'That is the current owner PIN — pick a different staff PIN.');
    }

    for (const [role, pin] of Object.entries(changes)) setPin(role, pin);
    clearLoginAttempts(ip);
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, changed: Object.keys(changes) });
  } catch (error) {
    next(error);
  }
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

  // Every mutation is announced on the stream, so this is the one place that
  // needs to remember to copy the changed tables to PostgreSQL.
  scheduleFlush();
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

// Kitchen staff can 86 a dish without being able to touch its price.
app.patch('/api/menu/:id/availability', requireApi('owner', 'staff'), (req, res, next) => {
  try {
    if (typeof req.body?.available !== 'boolean') {
      throw new ApiError(400, 'Send available: true or false.');
    }
    const item = updateMenuItem(toId(req.params.id), { available: req.body.available });
    if (!item) throw new ApiError(404, 'Menu item not found.');
    broadcast('menu', { itemId: item.id, available: item.available });
    res.json({ item });
  } catch (error) {
    next(error);
  }
});

// --- Public config for the customer menu ----------------------------------
// Guests need the payee UPI ID and the review link to render the bill screen;
// nothing else from settings is exposed.
app.get('/api/public/config', (_req, res) => {
  const settings = readSettings();
  res.set('Cache-Control', 'no-store');
  res.json({
    restaurantName: 'Saffron & Sage',
    upiId: settings.upiId,
    googleReviewUrl: settings.googleReviewUrl,
    cgstPercent: settings.cgstPercent,
    sgstPercent: settings.sgstPercent,
    gstPercent: settings.cgstPercent + settings.sgstPercent,
    // Guests only learn whether a passcode is needed, never the code itself.
    passcodeRequired: Boolean(settings.tablePasscode),
  });
});

// --- Tables ---------------------------------------------------------------
app.get('/api/tables', (req, res, next) => {
  try {
    const session = getSession(req, res);
    const { start, end } = resolveDay(req.query.date);
    const includeInactive = req.query.all === '1' && session?.role === 'owner';
    const tables = listTablesWithStats(start, end, { includeInactive });

    res.set('Cache-Control', 'no-store');
    // The customer menu is public, so guests get the picker data only —
    // occupancy and takings stay behind the PIN.
    res.json({
      tables: session
        ? tables
        : tables.map(({ tableCode, label, seats, isActive }) => ({
            tableCode,
            label,
            seats,
            isActive,
          })),
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/tables', requireApi('owner'), (req, res, next) => {
  try {
    const body = req.body ?? {};
    const code = normaliseTableCode(body.tableCode ?? body.code);
    if (!/^[A-Z0-9][A-Z0-9\- ]{0,11}$/.test(code)) {
      throw new ApiError(400, 'Table code should be 1-12 letters or digits, like T9.');
    }
    if (getTableByCode(code)) throw new ApiError(409, `Table ${code} already exists.`);

    const seats = body.seats === undefined ? 4 : Number(body.seats);
    if (!Number.isInteger(seats) || seats < 1 || seats > 40) {
      throw new ApiError(400, 'Seats must be a whole number between 1 and 40.');
    }

    let table;
    try {
      table = createTable({ tableCode: code, label: cleanText(body.label, 40), seats });
    } catch (error) {
      if (String(error?.message ?? '').includes('UNIQUE')) {
        throw new ApiError(409, `Table ${code} already exists.`);
      }
      throw error;
    }

    broadcast('tables', { tableCode: table.tableCode });
    res.status(201).json({ table });
  } catch (error) {
    next(error);
  }
});

app.patch('/api/tables/:id', requireApi('owner'), (req, res, next) => {
  try {
    const id = toId(req.params.id);
    const body = req.body ?? {};
    const patch = {};

    if (body.label !== undefined) {
      const label = cleanText(body.label, 40);
      if (!label) throw new ApiError(400, 'Label cannot be empty.');
      patch.label = label;
    }
    if (body.seats !== undefined) {
      const seats = Number(body.seats);
      if (!Number.isInteger(seats) || seats < 1 || seats > 40) {
        throw new ApiError(400, 'Seats must be a whole number between 1 and 40.');
      }
      patch.seats = seats;
    }
    if (body.isActive !== undefined) patch.isActive = Boolean(body.isActive);
    if (body.isLocked !== undefined) patch.isLocked = Boolean(body.isLocked);
    if (!Object.keys(patch).length) throw new ApiError(400, 'Nothing to update.');

    const table = updateTable(id, patch);
    if (!table) throw new ApiError(404, 'Table not found.');
    broadcast('tables', { tableCode: table.tableCode });
    res.json({ table });
  } catch (error) {
    next(error);
  }
});

// Rotating one table's self-order PIN is a normal shift task, but it stays
// owner-only so staff cannot hand out a code without the floor plan owner.
app.post('/api/tables/:id/pin', requireApi('owner'), (req, res, next) => {
  try {
    const table = regenerateTablePin(toId(req.params.id));
    if (!table) throw new ApiError(404, 'Table not found.');
    broadcast('tables', { tableCode: table.tableCode, pin: true });
    res.set('Cache-Control', 'no-store');
    res.json({ table });
  } catch (error) {
    next(error);
  }
});

// --- Guest self-service: water, waiter, bill -------------------------------
app.post('/api/service-requests', guestRateLimit, (req, res, next) => {
  try {
    const body = req.body ?? {};
    const code = normaliseTable(body.table);
    if (!code) throw new ApiError(400, 'Choose your table before calling for service.');

    const section = getTableByCode(code);
    if (!section) throw new ApiError(400, `Table ${code} is not part of the floor plan.`);
    if (!section.isActive) {
      throw new ApiError(409, `Table ${section.tableCode} is not open right now.`);
    }
    verifyGuestPin(body, section);

    const type = String(body.type ?? body.requestType ?? '').trim().toLowerCase();
    if (!SERVICE_REQUEST_TYPES[type]) {
      throw new ApiError(400, 'Pick water, a waiter, or the bill.');
    }

    const { request, duplicate } = createServiceRequest({
      tableCode: section.tableCode,
      requestType: type,
      note: cleanText(body.note, 200),
    });

    if (!duplicate) {
      broadcast('service', { id: request.id, tableCode: request.tableCode, type });
    }
    res.set('Cache-Control', 'no-store');
    res.status(duplicate ? 200 : 201).json({ request, duplicate });
  } catch (error) {
    next(error);
  }
});

app.get('/api/service-requests', requireApi('owner', 'staff'), (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ requests: listServiceRequests({ status: 'open' }) });
});

app.patch('/api/service-requests/:id', requireApi('owner', 'staff'), (req, res, next) => {
  try {
    if (req.body?.status !== 'resolved') throw new ApiError(400, 'Only resolving a request is supported.');
    const request = resolveServiceRequest(toId(req.params.id));
    if (!request) throw new ApiError(404, 'That request is already gone.');
    broadcast('service', { id: request.id, tableCode: request.tableCode, type: request.type });
    res.json({ request });
  } catch (error) {
    next(error);
  }
});

// The running bill for a table, used by the guest's "View & Pay Bill" sheet.
app.get('/api/tables/:code/bill', (req, res, next) => {
  try {
    const bill = getTableBill(req.params.code, readSettings());
    if (!bill) throw new ApiError(404, 'That table is not part of the floor plan.');
    res.set('Cache-Control', 'no-store');
    res.json({ bill });
  } catch (error) {
    next(error);
  }
});

// Applies a discount, records the payment method and closes the table session.
app.post('/api/tables/:code/settle', requireApi('owner', 'staff'), (req, res, next) => {
  try {
    const body = req.body ?? {};
    const rawMethod = String(body.paymentMethod ?? 'UPI').trim().toLowerCase();
    const paymentMethod =
      ['Cash', 'UPI', 'Card'].find((method) => method.toLowerCase() === rawMethod) ?? 'UPI';

    const rawValue = body.discountValue === undefined || body.discountValue === ''
      ? 0
      : Number(body.discountValue);
    if (!Number.isFinite(rawValue) || rawValue < 0) {
      throw new ApiError(400, 'Discount must be zero or a positive number.');
    }

    const { receipt, table } = settleTableBill(normaliseTable(req.params.code), {
      discountType: body.discountType ?? 'none',
      discountValue: rawValue,
      paymentMethod,
    });

    broadcast('orders', { event: 'settled', tableCode: receipt.tableCode });
    broadcast('tables', { tableCode: receipt.tableCode, settled: true });
    res.set('Cache-Control', 'no-store');
    res.json({ receipt, table });
  } catch (error) {
    if (error instanceof ApiError) return next(error);
    next(new ApiError(400, error.message || 'Could not settle this bill.'));
  }
});

// --- Guest feedback -------------------------------------------------------
app.post('/api/feedback', (req, res, next) => {
  try {
    const body = req.body ?? {};
    const rating = Number(body.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      throw new ApiError(400, 'Pick a rating from 1 to 5 stars.');
    }

    const note = cleanText(body.note, 600);
    if (rating <= 3 && !note) {
      throw new ApiError(400, 'Tell us what went wrong so we can fix it.');
    }

    const code = normaliseTable(body.table) || null;
    if (code && !getTableByCode(code)) {
      throw new ApiError(400, `Table ${code} is not part of the floor plan.`);
    }

    const orderId = body.orderId ? toId(body.orderId) : null;
    if (orderId && !getOrder(orderId)) throw new ApiError(404, 'Order not found.');

    const name = cleanText(body.name, 80) || null;
    const phone = normalisePhone(body.phone);

    const feedback = createFeedback({
      tableCode: code,
      orderId,
      rating,
      note,
      name,
      phone,
    });

    if (name || phone) recordCustomerContact({ name, phone });

    broadcast('feedback', { id: feedback.id, rating });
    res.set('Cache-Control', 'no-store');
    res.status(201).json({ feedback, googleReviewUrl: readSettings().googleReviewUrl });
  } catch (error) {
    next(error);
  }
});

app.get('/api/feedback', requireApi('owner'), (req, res) => {
  const rating = Number(req.query.rating);
  const only = Number.isInteger(rating) && rating >= 1 && rating <= 5 ? rating : null;
  const all = listFeedback(50);
  res.set('Cache-Control', 'no-store');
  res.json({
    feedback: only ? all.filter((entry) => entry.rating === only) : all,
    totals: {
      count: all.length,
      private: all.filter((entry) => entry.rating <= 3).length,
      average: all.length
        ? Math.round((all.reduce((sum, entry) => sum + entry.rating, 0) / all.length) * 10) / 10
        : null,
    },
  });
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

app.post('/api/orders', guestRateLimit, (req, res, next) => {
  try {
    const body = req.body ?? {};
    const code = normaliseTable(body.table);
    if (!code) throw new ApiError(400, 'Choose your table before placing the order.');

    const section = getTableByCode(code);
    if (!section) throw new ApiError(400, `Table ${code} is not part of the floor plan.`);
    if (!section.isActive) {
      throw new ApiError(409, `Table ${section.tableCode} is not open for orders right now.`);
    }
    if (section.isLocked) {
      throw new ApiError(409, `Table ${section.tableCode} is locked — ask a server for help.`);
    }
    verifyGuestPin(body, section);

    const items = priceCart(body.items);

    const paymentMethod = normalisePaymentMethod(body.paymentMethod);
    const customerName = cleanText(body.customerName, 80);
    if (!customerName) throw new ApiError(400, 'Add your name so the kitchen can call your order.');
    const phone = normalisePhone(body.phone);
    const whatsappOptIn = body.whatsappOptIn === true || body.whatsappOptIn === 'true';

    if (whatsappOptIn && !phone) {
      throw new ApiError(400, 'Add a WhatsApp number to receive order updates.');
    }

    const order = createOrder({
      tableNumber: section.tableCode,
      tableCode: section.tableCode,
      note: cleanText(body.note, 160),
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
    upiId: settings.upiId,
    googleReviewUrl: settings.googleReviewUrl,
    tablePasscode: settings.tablePasscode,
    cgstPercent: settings.cgstPercent,
    sgstPercent: settings.sgstPercent,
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
    storage: postgresStatus(),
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

    if (body.upiId !== undefined) {
      const upi = String(body.upiId ?? '').trim();
      if (upi && !/^[A-Za-z0-9._\-]{2,64}@[A-Za-z]{2,32}$/.test(upi)) {
        throw new ApiError(400, 'UPI ID should look like saffronandsage@upi.');
      }
      patch.upiId = upi;
    }

    if (body.googleReviewUrl !== undefined) {
      const raw = String(body.googleReviewUrl ?? '').trim();
      if (raw) {
        let parsed;
        try {
          parsed = new URL(raw);
        } catch {
          throw new ApiError(400, 'Enter a valid Google review link.');
        }
        if (!['http:', 'https:'].includes(parsed.protocol)) {
          throw new ApiError(400, 'The review link must start with http:// or https://.');
        }
        patch.googleReviewUrl = parsed.toString();
      } else {
        patch.googleReviewUrl = '';
      }
    }

    if (body.tablePasscode !== undefined) {
      const code = String(body.tablePasscode ?? '').trim();
      if (!/^\d{4}$/.test(code)) {
        throw new ApiError(400, 'The daily table passcode must be exactly 4 digits.');
      }
      patch.tablePasscode = code;
    }

    for (const [field, label] of [
      ['cgstPercent', 'CGST'],
      ['sgstPercent', 'SGST'],
    ]) {
      if (body[field] === undefined) continue;
      const value = Number(body[field]);
      if (!Number.isFinite(value) || value < 0 || value > 28) {
        throw new ApiError(400, `${label} % must be a number between 0 and 28.`);
      }
      patch[field] = Math.round(value * 100) / 100;
    }

    if (!Object.keys(patch).length) throw new ApiError(400, 'Nothing to update.');

    saveSettings(patch);
    broadcast('automation', { channel: 'settings' });
    res.json(settingsSnapshot());
  } catch (error) {
    next(error);
  }
});

// --- Backup & restore ------------------------------------------------------
app.get('/api/admin/backup', requireApi('owner'), (_req, res) => {
  const snapshot = exportSnapshot();
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

  res.set({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="saffron-sage-backup-${stamp}.json"`,
    'Cache-Control': 'no-store',
  });
  res.send(JSON.stringify(snapshot, null, 2));
});

app.post('/api/admin/restore', requireApi('owner'), (req, res, next) => {
  try {
    const payload = req.body?.backup ?? req.body;
    if (!payload || typeof payload !== 'object') {
      throw new ApiError(400, 'Upload a backup file first.');
    }

    let counts;
    try {
      counts = importSnapshot(payload);
    } catch (error) {
      throw new ApiError(400, error.message || 'That file could not be restored.');
    }

    // A backup never carries PIN hashes, so make sure both roles still work.
    configurePins();
    ensureSettingDefaults();

    for (const channel of ['menu', 'tables', 'orders', 'service', 'automation']) {
      broadcast(channel, { restored: true });
    }

    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, restored: counts, version: SNAPSHOT_VERSION });
  } catch (error) {
    next(error);
  }
});

// --- Owner reports --------------------------------------------------------
app.get('/api/admin/summary', requireApi('owner'), (req, res, next) => {
  try {
    const { start, end, date } = resolveDay(req.query.date);
    const table = normaliseTableCode(req.query.table) || null;
    const settings = readSettings();
    res.set('Cache-Control', 'no-store');
    res.json({
      date,
      ...getDaySummary(start, end, table),
      // The counter writes the passcode on the stand every morning, so the
      // owner dashboard always shows today's code.
      ops: {
        tablePasscode: settings.tablePasscode,
        cgstPercent: settings.cgstPercent,
        sgstPercent: settings.sgstPercent,
        storageMirror: postgresEnabled,
      },
    });
  } catch (error) {
    next(error);
  }
});

// Who is on the floor right now, for the Staff & Attendance sections.
app.get('/api/admin/staff', requireApi('owner'), (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    activeSessions: countActiveSessions(),
    timeoutMinutes: Math.round(SESSION_TTL_MS / 60000),
    roles: [
      { role: 'owner', label: ROLE_LABELS.owner, pinManagedByEnv: pinManagedByEnv('owner') },
      { role: 'staff', label: ROLE_LABELS.staff, pinManagedByEnv: pinManagedByEnv('staff') },
    ],
  });
});

app.get('/api/admin/export.csv', requireApi('owner'), (req, res, next) => {
  try {
    const { start, end, date } = resolveDay(req.query.date);
    const tableFilter = normaliseTableCode(req.query.table) || null;
    const orders = getOrdersInRange(start, end).filter(
      (order) => !tableFilter || (order.tableCode ?? order.table) === tableFilter,
    );

    const header = [
      'Order ID',
      'Date',
      'Time',
      'Table',
      'Table Code',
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
        order.tableCode ?? order.table,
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

    const totalsRow = new Array(header.length).fill('');
    totalsRow[0] = 'TOTAL';
    totalsRow[9] = totals.items;
    totalsRow[10] = totals.revenue;

    const csv = [header, ...rows, [], totalsRow]
      .map((row) => row.map(csvCell).join(','))
      .join('\r\n');

    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="sales-${date}${tableFilter ? `-${tableFilter}` : ''}.csv"`,
      'Cache-Control': 'no-store',
    });
    res.send(`\uFEFF${csv}`);
  } catch (error) {
    next(error);
  }
});

// --- Customer CRM ---------------------------------------------------------
app.get('/api/admin/crm', requireApi('owner'), (_req, res) => {
  const customers = listCustomers();
  const spend = customers.reduce((sum, entry) => sum + entry.totalSpend, 0);
  const visits = customers.reduce((sum, entry) => sum + entry.visits, 0);
  res.set('Cache-Control', 'no-store');
  res.json({
    customers,
    totals: {
      customers: customers.length,
      visits,
      spend,
      repeat: customers.filter((entry) => entry.visits > 1).length,
      averageSpend: customers.length ? Math.round(spend / customers.length) : 0,
    },
  });
});

app.get('/api/admin/crm.csv', requireApi('owner'), (_req, res) => {
  const customers = listCustomers();
  const when = (timestamp) =>
    timestamp
      ? new Date(timestamp).toLocaleString('en-IN', {
          day: '2-digit',
          month: 'short',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        })
      : '';

  const header = [
    'Name',
    'Phone',
    'Visits',
    'Total Spend (INR)',
    'Average Bill (INR)',
    'Last Order',
    'First Seen',
    'Feedback Count',
    'Average Rating',
  ];

  const rows = customers.map((entry) => [
    entry.name ?? '',
    entry.phone ? `+91 ${entry.phone}` : '',
    entry.visits,
    entry.totalSpend,
    entry.visits ? Math.round(entry.totalSpend / entry.visits) : 0,
    when(entry.lastOrderAt),
    when(entry.createdAt),
    entry.feedbackCount,
    entry.avgRating ?? '',
  ]);

  const csv = [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
  const stamp = new Date().toISOString().slice(0, 10);

  res.set({
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="customer-crm-${stamp}.csv"`,
    'Cache-Control': 'no-store',
  });
  res.send(`\uFEFF${csv}`);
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
  return normaliseTableCode(value ?? '');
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
  res.status(status).json({
    error: error.message || 'Something went wrong.',
    ...(error.extra ?? {}),
  });
});

// Optional PostgreSQL store: create the tables, then either seed an empty
// server from the local file or load the existing data down, before the first
// request arrives.
if (postgresEnabled) {
  try {
    const state = await initPostgres();
    // The server may predate a setting or the PIN hashes.
    configurePins();
    console.log(
      state.seeded
        ? '[db] DATABASE_URL connected — empty PostgreSQL seeded with the local data'
        : `[db] DATABASE_URL connected — loaded ${state.counts.orders} orders, ` +
            `${state.counts.menu_items} menu items, ${state.counts.tables} tables from PostgreSQL`,
    );
  } catch (error) {
    console.warn(`[db] DATABASE_URL unavailable (${error.message}) — using SQLite only.`);
  }
}

const server = app.listen(PORT, HOST, () => {
  const displayHost = HOST === '0.0.0.0' ? '127.0.0.1' : HOST;
  const base = `http://${displayHost}:${PORT}`;
  console.log('');
  console.log('  Saffron & Sage — Restaurant Order & Kitchen Automation');
  console.log('  ----------------------------------------------------');
  console.log(`  Listening       ${HOST}:${PORT}`);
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
  process.on(signal, async () => {
    for (const client of streamClients) client.end();
    // Save anything still queued for PostgreSQL before the process goes away.
    await closePostgres();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  });
}
