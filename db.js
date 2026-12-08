import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const CATEGORIES = ['Starters', 'Main Course', 'Drinks', 'Desserts'];
export const ORDER_STATUSES = ['Pending', 'Preparing', 'Ready', 'Completed'];
export const PAYMENT_METHODS = ['Cash', 'UPI'];

// node:sqlite is synchronous, and every route is written around that. The
// local file therefore stays the working copy the app reads and writes, while
// store.js copies the tables that changed into PostgreSQL when DATABASE_URL is
// set. See "PostgreSQL sync helpers" below for the API it uses.
const sqlite = new DatabaseSync(path.join(DATA_DIR, 'restaurant.db'));
sqlite.exec('PRAGMA journal_mode = WAL;');
sqlite.exec('PRAGMA foreign_keys = ON;');

/** Tables mirrored into PostgreSQL (sessions stay local: they are per-process). */
export const SYNC_TABLES = [
  'tables',
  'menu_items',
  'orders',
  'order_items',
  'service_requests',
  'feedback',
  'customers',
  'settings',
  'automation_logs',
  'whatsapp_messages',
];

const SYNCED = new Set(SYNC_TABLES);
const dirtyTables = new Set();

const WRITE_PATTERN =
  /\b(?:INSERT\s+(?:OR\s+[A-Z]+\s+)?INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+([a-z_][a-z0-9_]*)/gi;

function noteTablesWritten(sql) {
  const text = String(sql);
  if (!/(insert|replace|update|delete)/i.test(text)) return;
  WRITE_PATTERN.lastIndex = 0;
  let match;
  while ((match = WRITE_PATTERN.exec(text)) !== null) {
    const table = match[1].toLowerCase();
    if (SYNCED.has(table)) dirtyTables.add(table);
  }
}

/**
 * Same handle the rest of the app uses, with one addition: write statements
 * record their target table so the PostgreSQL copy stays in step.
 */
export const db = {
  prepare(sql) {
    noteTablesWritten(sql);
    return sqlite.prepare(sql);
  },
  exec(sql) {
    noteTablesWritten(sql);
    return sqlite.exec(sql);
  },
  close() {
    return sqlite.close();
  },
};

db.exec(`
  CREATE TABLE IF NOT EXISTS menu_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    price INTEGER NOT NULL,
    category TEXT NOT NULL,
    emoji TEXT NOT NULL DEFAULT '🍽️',
    available INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    table_number TEXT NOT NULL,
    customer_name TEXT,
    phone TEXT,
    whatsapp_opt_in INTEGER NOT NULL DEFAULT 0,
    payment_method TEXT NOT NULL,
    payment_status TEXT NOT NULL DEFAULT 'Unpaid',
    status TEXT NOT NULL DEFAULT 'Pending',
    total INTEGER NOT NULL,
    discount_amount INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    menu_item_id INTEGER,
    name TEXT NOT NULL,
    price INTEGER NOT NULL,
    qty INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at);
  CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS automation_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    order_id INTEGER,
    status TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS whatsapp_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER,
    customer_name TEXT,
    phone TEXT NOT NULL,
    body TEXT NOT NULL,
    mode TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_automation_logs_created ON automation_logs(created_at);
  CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_created ON whatsapp_messages(created_at);

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

  CREATE TABLE IF NOT EXISTS tables (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    table_code TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    seats INTEGER NOT NULL DEFAULT 4,
    is_active INTEGER NOT NULL DEFAULT 1,
    table_pin TEXT,
    is_locked INTEGER NOT NULL DEFAULT 0,
    session_started_at INTEGER,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS service_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    table_code TEXT NOT NULL,
    request_type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    note TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_service_requests_status
    ON service_requests(status, created_at);
  CREATE INDEX IF NOT EXISTS idx_service_requests_table
    ON service_requests(table_code, status);

  CREATE TABLE IF NOT EXISTS feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    table_code TEXT,
    order_id INTEGER,
    rating INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    name TEXT,
    phone TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_feedback_created ON feedback(created_at);

  CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_key TEXT NOT NULL UNIQUE,
    name TEXT,
    phone TEXT,
    visits INTEGER NOT NULL DEFAULT 0,
    total_spend INTEGER NOT NULL DEFAULT 0,
    last_order_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_customers_spend ON customers(total_spend);
`);

// --- Tables ---------------------------------------------------------------
export function normaliseTableCode(value) {
  return String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9\- ]/g, '')
    .slice(0, 12);
}

// Older databases store the table only on orders.table_number. Add the dedicated
// table_code column, backfill it from the existing values and keep both in sync
// so historical orders keep working untouched.
function ensureOrderTableCode() {
  const columns = db.prepare('PRAGMA table_info(orders)').all();
  if (!columns.some((column) => column.name === 'table_code')) {
    db.exec('ALTER TABLE orders ADD COLUMN table_code TEXT');
  }
  // Cooking instructions / spice level travel with the order to the kitchen.
  if (!columns.some((column) => column.name === 'note')) {
    db.exec('ALTER TABLE orders ADD COLUMN note TEXT');
  }
  // The owner can take a percentage or flat discount off a settled bill; the
  // order total itself becomes the amount actually collected.
  if (!columns.some((column) => column.name === 'discount_amount')) {
    db.exec('ALTER TABLE orders ADD COLUMN discount_amount INTEGER NOT NULL DEFAULT 0');
  }

  db.prepare(
    `UPDATE orders SET table_code = UPPER(TRIM(table_number))
     WHERE table_code IS NULL OR table_code = ''`,
  ).run();

  db.exec('CREATE INDEX IF NOT EXISTS idx_orders_table_code ON orders(table_code)');
}

ensureOrderTableCode();

// Per-table ordering PINs, a lock flag and the start of the current session are
// added in place so an existing restaurant.db keeps its data.
function ensureTableColumns() {
  const names = new Set(db.prepare('PRAGMA table_info(tables)').all().map((column) => column.name));
  if (!names.has('table_pin')) db.exec('ALTER TABLE tables ADD COLUMN table_pin TEXT');
  if (!names.has('is_locked')) {
    db.exec('ALTER TABLE tables ADD COLUMN is_locked INTEGER NOT NULL DEFAULT 0');
  }
  if (!names.has('session_started_at')) db.exec('ALTER TABLE tables ADD COLUMN session_started_at INTEGER');
}

ensureTableColumns();

const SETTINGS_DEFAULTS = {
  webhook_url: '',
  whatsapp_phone_id: '',
  whatsapp_token: '',
  whatsapp_test_mode: '1',
  upi_id: 'saffronandsage@upi',
  google_review_url: '',
  table_passcode: '4590',
  cgst_percent: '2.5',
  sgst_percent: '2.5',
};

// Runs on boot and again after a restore, so a backup taken before a setting
// existed never leaves the app without a value.
export function ensureSettingDefaults() {
  const insert = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries(SETTINGS_DEFAULTS)) insert.run(key, value);
}

ensureSettingDefaults();

const MENU_SEED = [
  {
    name: 'Paneer Tikka',
    emoji: '🧀',
    category: 'Starters',
    price: 289,
    description:
      'Char-grilled cottage cheese in a hung-curd marinade with ajwain and Kashmiri chilli, served with mint chutney.',
  },
  {
    name: 'Crispy Corn Chaat',
    emoji: '🌽',
    category: 'Starters',
    price: 199,
    description:
      'Golden fried sweet corn tossed with onion, curry leaf, lemon and a generous pinch of chaat masala.',
  },
  {
    name: 'Dal Makhani',
    emoji: '🍲',
    category: 'Main Course',
    price: 329,
    description:
      'Black lentils simmered overnight with butter and cream. Served with two butter rotis.',
  },
  {
    name: 'Paneer Butter Masala',
    emoji: '🍛',
    category: 'Main Course',
    price: 359,
    description:
      'Paneer cubes in a silky tomato-cashew gravy with kasuri methi. Served with jeera rice.',
  },
  {
    name: 'Masala Chai',
    emoji: '☕',
    category: 'Drinks',
    price: 79,
    description: 'Assam leaf tea brewed with ginger, green cardamom and fresh milk.',
  },
  {
    name: 'Cold Coffee Shake',
    emoji: '🥤',
    category: 'Drinks',
    price: 169,
    description:
      'Double-shot cold brew blended with milk and vanilla, topped with a scoop of vanilla ice cream.',
  },
  {
    name: 'Gulab Jamun (2 pcs)',
    emoji: '🍮',
    category: 'Desserts',
    price: 129,
    description: 'Warm khoya dumplings soaked in cardamom-rose syrup.',
  },
  {
    name: 'Chocolate Brownie',
    emoji: '🍫',
    category: 'Desserts',
    price: 199,
    description: 'Fudge brownie with roasted walnuts, served warm with vanilla ice cream.',
  },
];

function mapMenuItem(row) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    price: row.price,
    category: row.category,
    emoji: row.emoji,
    available: Boolean(row.available),
  };
}

function mapOrder(row, items = []) {
  return {
    id: row.id,
    orderNumber: 1000 + row.id,
    table: row.table_number,
    tableCode: row.table_code ?? row.table_number,
    note: row.note ?? '',
    customerName: row.customer_name,
    phone: row.phone,
    whatsappOptIn: Boolean(row.whatsapp_opt_in),
    paymentMethod: row.payment_method,
    paymentStatus: row.payment_status,
    status: row.status,
    total: row.total,
    discountAmount: row.discount_amount ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    items: items.map((item) => ({
      id: item.id,
      menuItemId: item.menu_item_id,
      name: item.name,
      price: item.price,
      qty: item.qty,
    })),
  };
}

const CATEGORY_ORDER_SQL = `CASE category
  WHEN 'Starters' THEN 0
  WHEN 'Main Course' THEN 1
  WHEN 'Drinks' THEN 2
  WHEN 'Desserts' THEN 3
  ELSE 4 END`;

export function listMenuItems() {
  return db
    .prepare(`SELECT * FROM menu_items ORDER BY ${CATEGORY_ORDER_SQL}, id`)
    .all()
    .map(mapMenuItem);
}

export function getMenuItem(id) {
  const row = db.prepare('SELECT * FROM menu_items WHERE id = ?').get(id);
  return row ? mapMenuItem(row) : null;
}

export function createMenuItem({ name, description = '', price, category, emoji = '🍽️', available = true }) {
  const info = db
    .prepare(
      `INSERT INTO menu_items (name, description, price, category, emoji, available, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(name, description, price, category, emoji, available ? 1 : 0, Date.now());
  return getMenuItem(Number(info.lastInsertRowid));
}

export function updateMenuItem(id, patch) {
  const existing = db.prepare('SELECT * FROM menu_items WHERE id = ?').get(id);
  if (!existing) return null;

  const fields = [];
  const values = [];
  if (patch.name !== undefined) {
    fields.push('name = ?');
    values.push(patch.name);
  }
  if (patch.description !== undefined) {
    fields.push('description = ?');
    values.push(patch.description);
  }
  if (patch.price !== undefined) {
    fields.push('price = ?');
    values.push(patch.price);
  }
  if (patch.category !== undefined) {
    fields.push('category = ?');
    values.push(patch.category);
  }
  if (patch.emoji !== undefined) {
    fields.push('emoji = ?');
    values.push(patch.emoji);
  }
  if (patch.available !== undefined) {
    fields.push('available = ?');
    values.push(patch.available ? 1 : 0);
  }
  if (!fields.length) return getMenuItem(id);

  values.push(id);
  db.prepare(`UPDATE menu_items SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return getMenuItem(id);
}

export function getOrder(id) {
  const row = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  if (!row) return null;
  const items = db
    .prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id')
    .all(id);
  return mapOrder(row, items);
}

function insertOrderRow({
  tableNumber,
  tableCode = null,
  note = '',
  customerName = null,
  phone = null,
  whatsappOptIn = false,
  paymentMethod,
  paymentStatus = 'Unpaid',
  status = 'Pending',
  items,
  createdAt = Date.now(),
}) {
  const total = items.reduce((sum, item) => sum + item.price * item.qty, 0);
  const now = createdAt;
  const code = normaliseTableCode(tableCode ?? tableNumber);

  db.exec('BEGIN IMMEDIATE');
  try {
    const info = db
      .prepare(
        `INSERT INTO orders
          (table_number, table_code, note, customer_name, phone, whatsapp_opt_in, payment_method,
           payment_status, status, total, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        code,
        code,
        note,
        customerName,
        phone,
        whatsappOptIn ? 1 : 0,
        paymentMethod,
        paymentStatus,
        status,
        total,
        now,
        now,
      );

    const orderId = Number(info.lastInsertRowid);
    const insertItem = db.prepare(
      'INSERT INTO order_items (order_id, menu_item_id, name, price, qty) VALUES (?, ?, ?, ?, ?)',
    );
    for (const item of items) {
      insertItem.run(orderId, item.menuItemId ?? null, item.name, item.price, item.qty);
    }

    recordCustomerVisit({ name: customerName, phone, spend: total, at: now });

    db.exec('COMMIT');
    return orderId;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function createOrder(payload) {
  const id = insertOrderRow(payload);
  return getOrder(id);
}

export function listActiveOrders() {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);

  const rows = db
    .prepare(
      `SELECT * FROM orders
       WHERE status IN ('Pending', 'Preparing', 'Ready') AND created_at >= ?
       ORDER BY created_at ASC`,
    )
    .all(startOfToday.getTime());

  const itemsByOrder = new Map();
  if (rows.length) {
    const placeholders = rows.map(() => '?').join(',');
    const items = db
      .prepare(`SELECT * FROM order_items WHERE order_id IN (${placeholders}) ORDER BY id`)
      .all(...rows.map((row) => row.id));
    for (const item of items) {
      if (!itemsByOrder.has(item.order_id)) itemsByOrder.set(item.order_id, []);
      itemsByOrder.get(item.order_id).push(item);
    }
  }

  return rows.map((row) => mapOrder(row, itemsByOrder.get(row.id) ?? []));
}

export function updateOrder(id, patch) {
  const existing = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  if (!existing) return null;

  const fields = [];
  const values = [];
  if (patch.status !== undefined) {
    fields.push('status = ?');
    values.push(patch.status);
  }
  if (patch.paymentStatus !== undefined) {
    fields.push('payment_status = ?');
    values.push(patch.paymentStatus);
  }
  if (!fields.length) return getOrder(id);

  fields.push('updated_at = ?');
  values.push(Date.now());
  values.push(id);
  db.prepare(`UPDATE orders SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return getOrder(id);
}

export function getDaySummary(start, end, tableCode = null) {
  const tableFilter = normaliseTableCode(tableCode) || null;
  const filter = tableFilter ? ' AND COALESCE(o.table_code, o.table_number) = ?' : '';
  const args = tableFilter ? [start, end, tableFilter] : [start, end];

  const totals = db
    .prepare(
      `SELECT
         COUNT(*) AS totalOrders,
         COALESCE(SUM(total), 0) AS revenue,
         COALESCE(SUM(CASE WHEN payment_method = 'Cash' THEN total ELSE 0 END), 0) AS cashAmount,
         COALESCE(SUM(CASE WHEN payment_method = 'Cash' THEN 1 ELSE 0 END), 0) AS cashOrders,
         COALESCE(SUM(CASE WHEN payment_method = 'UPI' THEN total ELSE 0 END), 0) AS upiAmount,
         COALESCE(SUM(CASE WHEN payment_method = 'UPI' THEN 1 ELSE 0 END), 0) AS upiOrders,
         COALESCE(SUM(CASE WHEN payment_status = 'Paid' THEN total ELSE 0 END), 0) AS paidAmount,
         COALESCE(SUM(CASE WHEN payment_status = 'Unpaid' THEN total ELSE 0 END), 0) AS unpaidAmount,
         COALESCE(SUM(discount_amount), 0) AS discountAmount,
         COALESCE(SUM(CASE WHEN discount_amount > 0 THEN 1 ELSE 0 END), 0) AS discountOrders
       FROM orders o
       WHERE o.created_at >= ? AND o.created_at < ?${filter}`,
    )
    .get(...args);

  const topItems = db
    .prepare(
      `SELECT oi.name, SUM(oi.qty) AS qty, SUM(oi.qty * oi.price) AS revenue
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       WHERE o.created_at >= ? AND o.created_at < ?${filter}
       GROUP BY oi.name
       ORDER BY qty DESC, revenue DESC
       LIMIT 8`,
    )
    .all(...args);

  const recentIds = db
    .prepare(
      `SELECT o.id FROM orders o
       WHERE o.created_at >= ? AND o.created_at < ?${filter}
       ORDER BY o.created_at DESC
       LIMIT 6`,
    )
    .all(...args);

  return {
    table: tableFilter,
    totalOrders: totals.totalOrders,
    revenue: totals.revenue,
    averageOrderValue: totals.totalOrders ? Math.round(totals.revenue / totals.totalOrders) : 0,
    cash: { orders: totals.cashOrders, amount: totals.cashAmount },
    upi: { orders: totals.upiOrders, amount: totals.upiAmount },
    paidAmount: totals.paidAmount,
    unpaidAmount: totals.unpaidAmount,
    discount: { amount: totals.discountAmount, orders: totals.discountOrders },
    topItems,
    recent: recentIds.map((row) => getOrder(row.id)).filter(Boolean),
  };
}

export function getOrdersInRange(start, end) {
  return db
    .prepare('SELECT * FROM orders WHERE created_at >= ? AND created_at < ? ORDER BY created_at ASC')
    .all(start, end)
    .map((row) => {
      const items = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(row.id);
      return mapOrder(row, items);
    });
}

// --- Table registry & occupancy -------------------------------------------
function mapTable(row) {
  return {
    id: row.id,
    tableCode: row.table_code,
    label: row.label,
    seats: row.seats,
    isActive: Boolean(row.is_active),
    tablePin: row.table_pin ?? '',
    isLocked: Boolean(row.is_locked),
    sessionStartedAt: row.session_started_at ?? null,
  };
}

export function listTables({ includeInactive = false } = {}) {
  const rows = db
    .prepare(`SELECT * FROM tables ${includeInactive ? '' : 'WHERE is_active = 1'} ORDER BY id`)
    .all();
  return rows.map(mapTable);
}

export function getTable(id) {
  const row = db.prepare('SELECT * FROM tables WHERE id = ?').get(id);
  return row ? mapTable(row) : null;
}

export function getTableByCode(code) {
  const normalised = normaliseTableCode(code);
  if (!normalised) return null;
  const row = db.prepare('SELECT * FROM tables WHERE table_code = ?').get(normalised);
  return row ? mapTable(row) : null;
}

/** A fresh 4-digit self-order PIN for one table. */
export function generateTablePin() {
  return String(crypto.randomInt(1000, 10000));
}

export function regenerateTablePin(id) {
  const existing = getTable(id);
  if (!existing) return null;
  let pin = generateTablePin();
  while (pin === existing.tablePin) pin = generateTablePin();
  return updateTable(id, { tablePin: pin });
}

/** Existing floor plans get a PIN the first time the new build boots. */
export function assignMissingTablePins() {
  const rows = db.prepare("SELECT id FROM tables WHERE table_pin IS NULL OR table_pin = ''").all();
  for (const row of rows) {
    db.prepare('UPDATE tables SET table_pin = ? WHERE id = ?').run(generateTablePin(), row.id);
  }
  return rows.length;
}

export function createTable({ tableCode, label = '', seats = 4, tablePin = null }) {
  const code = normaliseTableCode(tableCode);
  const fallbackLabel = /^T\d+$/.test(code) ? `Table ${code.slice(1)}` : `Table ${code}`;
  const pin = /^\d{4}$/.test(String(tablePin ?? '')) ? String(tablePin) : generateTablePin();
  const info = db
    .prepare(
      `INSERT INTO tables (table_code, label, seats, is_active, table_pin, created_at)
       VALUES (?, ?, ?, 1, ?, ?)`,
    )
    .run(code, label || fallbackLabel, seats, pin, Date.now());
  return getTable(Number(info.lastInsertRowid));
}

export function updateTable(id, patch) {
  const existing = db.prepare('SELECT * FROM tables WHERE id = ?').get(id);
  if (!existing) return null;

  const fields = [];
  const values = [];
  if (patch.label !== undefined) {
    fields.push('label = ?');
    values.push(patch.label);
  }
  if (patch.seats !== undefined) {
    fields.push('seats = ?');
    values.push(patch.seats);
  }
  if (patch.isActive !== undefined) {
    fields.push('is_active = ?');
    values.push(patch.isActive ? 1 : 0);
  }
  if (patch.isLocked !== undefined) {
    fields.push('is_locked = ?');
    values.push(patch.isLocked ? 1 : 0);
  }
  if (patch.tablePin !== undefined) {
    fields.push('table_pin = ?');
    values.push(String(patch.tablePin));
  }
  if (!fields.length) return mapTable(existing);

  values.push(id);
  db.prepare(`UPDATE tables SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return getTable(id);
}

function activeOrderCounts(since) {
  const rows = db
    .prepare(
      `SELECT COALESCE(table_code, table_number) AS code, COUNT(*) AS count
       FROM orders
       WHERE status IN ('Pending', 'Preparing', 'Ready') AND created_at >= ?
       GROUP BY code`,
    )
    .all(since);
  return new Map(rows.map((row) => [row.code, row.count]));
}

// Lets the table board mark a table with a "New" badge when an order lands.
function activeTableActivity(since) {
  const rows = db
    .prepare(
      `SELECT COALESCE(table_code, table_number) AS code, MAX(created_at) AS last_order_at
       FROM orders
       WHERE status IN ('Pending', 'Preparing', 'Ready') AND created_at >= ?
       GROUP BY code`,
    )
    .all(since);
  return new Map(rows.map((row) => [row.code, row.last_order_at]));
}

function dayTableTotals(start, end) {
  const rows = db
    .prepare(
      `SELECT COALESCE(table_code, table_number) AS code,
              COUNT(*) AS orders,
              COALESCE(SUM(total), 0) AS revenue
       FROM orders
       WHERE created_at >= ? AND created_at < ?
       GROUP BY code`,
    )
    .all(start, end);
  return new Map(rows.map((row) => [row.code, { orders: row.orders, revenue: row.revenue }]));
}

export function listTablesWithStats(start, end, { includeInactive = false } = {}) {
  const busy = activeOrderCounts(start);
  const fresh = activeTableActivity(start);
  const today = dayTableTotals(start, end);

  return listTables({ includeInactive }).map((table) => ({
    ...table,
    activeOrders: busy.get(table.tableCode) ?? 0,
    lastActiveAt: fresh.get(table.tableCode) ?? null,
    orders: today.get(table.tableCode)?.orders ?? 0,
    revenue: today.get(table.tableCode)?.revenue ?? 0,
  }));
}

// --- Guest service requests -----------------------------------------------
export const SERVICE_REQUEST_TYPES = {
  water: 'Bring Water',
  waiter: 'Call Waiter',
  bill: 'Request Bill (QR / Cash)',
};

const SERVICE_DEDUPE_MS = 3 * 60 * 1000;

function mapServiceRequest(row) {
  return {
    id: row.id,
    tableCode: row.table_code,
    type: row.request_type,
    label: SERVICE_REQUEST_TYPES[row.request_type] ?? row.request_type,
    note: row.note,
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at ?? null,
  };
}

export function createServiceRequest({ tableCode, requestType, note = '' }) {
  const code = normaliseTableCode(tableCode);
  const type = String(requestType ?? '').trim().toLowerCase();
  if (!SERVICE_REQUEST_TYPES[type]) throw new Error('Unknown service request type.');

  const now = Date.now();
  // A double tap (or a flaky phone connection) must not flood the kitchen.
  const existing = db
    .prepare(
      `SELECT * FROM service_requests
       WHERE table_code = ? AND request_type = ? AND status = 'open' AND created_at >= ?
       ORDER BY id DESC LIMIT 1`,
    )
    .get(code, type, now - SERVICE_DEDUPE_MS);

  if (existing) return { request: mapServiceRequest(existing), duplicate: true };

  const info = db
    .prepare(
      `INSERT INTO service_requests (table_code, request_type, status, note, created_at)
       VALUES (?, ?, 'open', ?, ?)`,
    )
    .run(code, type, String(note).slice(0, 200), now);

  const row = db
    .prepare('SELECT * FROM service_requests WHERE id = ?')
    .get(Number(info.lastInsertRowid));
  return { request: mapServiceRequest(row), duplicate: false };
}

export function listServiceRequests({ status = 'open', limit = 40 } = {}) {
  const rows =
    status === 'all'
      ? db
          .prepare('SELECT * FROM service_requests ORDER BY created_at DESC, id DESC LIMIT ?')
          .all(limit)
      : db
          .prepare(
            `SELECT * FROM service_requests WHERE status = ?
             ORDER BY created_at ASC, id ASC LIMIT ?`,
          )
          .all(status, limit);
  return rows.map(mapServiceRequest);
}

export function resolveServiceRequest(id) {
  const row = db.prepare('SELECT * FROM service_requests WHERE id = ?').get(id);
  if (!row) return null;
  const resolvedAt = Date.now();
  db.prepare("UPDATE service_requests SET status = 'resolved', resolved_at = ? WHERE id = ?").run(
    resolvedAt,
    id,
  );
  return mapServiceRequest({ ...row, status: 'resolved', resolved_at: resolvedAt });
}

// --- Table bill ------------------------------------------------------------
export function getTableBill(tableCode, tax = {}) {
  const table = getTableByCode(tableCode);
  if (!table) return null;

  const start = new Date();
  start.setHours(0, 0, 0, 0);

  // "Current session" = everything ordered at this table since the last
  // settlement (or since opening today), so a guest who orders twice sees one
  // running bill and a settled table starts clean.
  const since = Math.max(start.getTime(), table.sessionStartedAt ?? 0);
  const rows = db
    .prepare(
      `SELECT * FROM orders
       WHERE COALESCE(table_code, table_number) = ? AND created_at >= ?
       ORDER BY created_at ASC, id ASC`,
    )
    .all(table.tableCode, since);

  const orders = rows.map((row) =>
    mapOrder(
      row,
      db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(row.id),
    ),
  );

  const itemCount = orders.reduce(
    (sum, order) => sum + order.items.reduce((count, item) => count + item.qty, 0),
    0,
  );
  const grandTotal = orders.reduce((sum, order) => sum + order.total, 0);
  const paidAmount = orders
    .filter((order) => order.paymentStatus === 'Paid')
    .reduce((sum, order) => sum + order.total, 0);
  const dueAmount = grandTotal - paidAmount;

  // Menu prices already include GST, so the tax split is carved out of the total.
  const cgstPercent = taxRate(tax.cgstPercent, 2.5);
  const sgstPercent = taxRate(tax.sgstPercent, 2.5);
  const rate = (cgstPercent + sgstPercent) / 100;
  const taxTotal = rate > 0 ? Math.round(grandTotal - grandTotal / (1 + rate)) : 0;
  const cgst = rate > 0 ? Math.round(taxTotal * (cgstPercent / (cgstPercent + sgstPercent))) : 0;
  const sgst = taxTotal - cgst;

  return {
    tableCode: table.tableCode,
    tableLabel: table.label,
    seats: table.seats,
    hasOrders: orders.length > 0,
    orders,
    itemCount,
    taxableAmount: grandTotal - taxTotal,
    cgst,
    sgst,
    cgstPercent,
    sgstPercent,
    taxTotal,
    grandTotal,
    paidAmount,
    dueAmount,
    payable: dueAmount,
    isLocked: table.isLocked,
    sessionStartedAt: table.sessionStartedAt,
  };
}

/**
 * Closes a table's session: applies the discount to the open orders, marks them
 * paid with the chosen method, and clears the session so the table reads
 * AVAILABLE until the next order. Returns a print-ready receipt snapshot.
 */
export function settleTableBill(
  tableCode,
  { discountType = 'none', discountValue = 0, paymentMethod = 'UPI' } = {},
) {
  const bill = getTableBill(tableCode, readSettings());
  if (!bill) throw new Error('That table is not part of the floor plan.');
  if (!bill.hasOrders) throw new Error('There is no open bill at this table.');
  if (bill.dueAmount <= 0) throw new Error('This bill is already settled.');

  const due = bill.dueAmount;
  const type = ['none', 'percent', 'flat'].includes(discountType) ? discountType : 'none';
  const rawValue = Number(discountValue);
  if (!Number.isFinite(rawValue) || rawValue < 0) {
    throw new Error('Enter a valid discount.');
  }

  let discount = 0;
  if (type === 'percent') {
    if (rawValue > 100) throw new Error('A percentage discount cannot be more than 100%.');
    discount = Math.round((due * rawValue) / 100);
  } else if (type === 'flat') {
    discount = Math.min(due, Math.round(rawValue));
  }

  const payable = Math.max(0, due - discount);
  const method = ['Cash', 'UPI', 'Card'].includes(paymentMethod) ? paymentMethod : 'UPI';
  const now = Date.now();
  const unpaid = bill.orders.filter((order) => order.paymentStatus !== 'Paid');
  const orderIds = bill.orders.map((order) => order.id);
  let remaining = discount;

  db.exec('BEGIN IMMEDIATE');
  try {
    // Spread the discount across the open orders so the day's takings add up.
    unpaid.forEach((order, index) => {
      const share =
        index === unpaid.length - 1
          ? remaining
          : Math.min(remaining, Math.round((order.total * discount) / due));
      remaining -= share;
      db.prepare(
        `UPDATE orders
           SET total = ?, discount_amount = discount_amount + ?, payment_method = ?,
               payment_status = 'Paid', status = 'Completed', updated_at = ?
         WHERE id = ?`,
      ).run(Math.max(0, order.total - share), share, method, now, order.id);
    });

    // Anything already paid as part of this session is closed with it too.
    const placeholders = orderIds.map(() => '?').join(', ');
    db.prepare(
      `UPDATE orders SET status = 'Completed', updated_at = ? WHERE id IN (${placeholders})`,
    ).run(now, ...orderIds);

    db.prepare(
      'UPDATE tables SET session_started_at = ?, is_locked = 0 WHERE table_code = ?',
    ).run(now, bill.tableCode);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  const lines = new Map();
  for (const order of bill.orders) {
    for (const item of order.items) {
      const key = `${item.name}|${item.price}`;
      const entry = lines.get(key) ?? { name: item.name, price: item.price, qty: 0 };
      entry.qty += item.qty;
      lines.set(key, entry);
    }
  }

  return {
    receipt: {
      restaurantName: 'Saffron & Sage',
      tableCode: bill.tableCode,
      tableLabel: bill.tableLabel,
      settledAt: now,
      orderNumbers: bill.orders.map((order) => order.orderNumber),
      items: [...lines.values()],
      itemCount: bill.itemCount,
      taxableAmount: bill.taxableAmount,
      cgst: bill.cgst,
      sgst: bill.sgst,
      cgstPercent: bill.cgstPercent,
      sgstPercent: bill.sgstPercent,
      subtotal: bill.grandTotal,
      discount,
      discountType: type,
      discountValue: type === 'none' ? 0 : rawValue,
      payable,
      paymentMethod: method,
      upiId: readSettings().upiId,
    },
    table: getTableByCode(bill.tableCode),
  };
}

// --- Guest feedback --------------------------------------------------------
function mapFeedback(row) {
  return {
    id: row.id,
    tableCode: row.table_code,
    orderId: row.order_id,
    rating: row.rating,
    note: row.note,
    name: row.name,
    phone: row.phone,
    createdAt: row.created_at,
  };
}

export function createFeedback({
  tableCode = null,
  orderId = null,
  rating,
  note = '',
  name = null,
  phone = null,
}) {
  const now = Date.now();
  const info = db
    .prepare(
      `INSERT INTO feedback (table_code, order_id, rating, note, name, phone, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      tableCode ? normaliseTableCode(tableCode) : null,
      orderId,
      rating,
      String(note).slice(0, 600),
      name,
      phone,
      now,
    );
  return mapFeedback(db.prepare('SELECT * FROM feedback WHERE id = ?').get(Number(info.lastInsertRowid)));
}

export function listFeedback(limit = 50) {
  return db
    .prepare('SELECT * FROM feedback ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(limit)
    .map(mapFeedback);
}

// --- Customer CRM ----------------------------------------------------------
function customerKey(name, phone) {
  const cleanPhone = phone ? String(phone).replace(/\D/g, '').slice(-10) : '';
  if (cleanPhone) return `p:${cleanPhone}`;
  const cleanName = name ? String(name).trim().toLowerCase().slice(0, 80) : '';
  return cleanName ? `n:${cleanName}` : null;
}

const CUSTOMER_UPSERT = `INSERT INTO customers
    (customer_key, name, phone, visits, total_spend, last_order_at, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(customer_key) DO UPDATE SET
    name = COALESCE(excluded.name, customers.name),
    phone = COALESCE(excluded.phone, customers.phone),
    visits = customers.visits + excluded.visits,
    total_spend = customers.total_spend + excluded.total_spend,
    last_order_at = COALESCE(excluded.last_order_at, customers.last_order_at),
    updated_at = excluded.updated_at`;

export function recordCustomerVisit({ name = null, phone = null, spend = 0, at = Date.now() }) {
  const key = customerKey(name, phone);
  if (!key) return null;

  const cleanPhone = phone ? String(phone).replace(/\D/g, '').slice(-10) : null;
  db.prepare(CUSTOMER_UPSERT).run(
    key,
    name ? String(name).trim().slice(0, 80) : null,
    cleanPhone || null,
    1,
    spend,
    at,
    at,
    at,
  );
  return db.prepare('SELECT * FROM customers WHERE customer_key = ?').get(key);
}

// A guest who leaves feedback without ordering still belongs in the CRM.
export function recordCustomerContact({ name = null, phone = null }) {
  const key = customerKey(name, phone);
  if (!key) return null;
  const now = Date.now();
  const cleanPhone = phone ? String(phone).replace(/\D/g, '').slice(-10) : null;

  db.prepare(
    `INSERT INTO customers
       (customer_key, name, phone, visits, total_spend, last_order_at, created_at, updated_at)
     VALUES (?, ?, ?, 0, 0, NULL, ?, ?)
     ON CONFLICT(customer_key) DO UPDATE SET
       name = COALESCE(excluded.name, customers.name),
       phone = COALESCE(excluded.phone, customers.phone),
       updated_at = excluded.updated_at`,
  ).run(key, name ? String(name).trim().slice(0, 80) : null, cleanPhone || null, now, now);

  return db.prepare('SELECT * FROM customers WHERE customer_key = ?').get(key);
}

export function listCustomers() {
  return db
    .prepare(
      `SELECT c.*,
         (SELECT COUNT(*) FROM feedback f WHERE c.phone IS NOT NULL AND f.phone = c.phone)
           AS feedback_count,
         (SELECT AVG(f.rating) FROM feedback f WHERE c.phone IS NOT NULL AND f.phone = c.phone)
           AS avg_rating
       FROM customers c
       ORDER BY c.total_spend DESC, c.visits DESC, c.last_order_at DESC, c.id DESC`,
    )
    .all()
    .map((row) => ({
      id: row.id,
      name: row.name,
      phone: row.phone,
      visits: row.visits,
      totalSpend: row.total_spend,
      lastOrderAt: row.last_order_at,
      createdAt: row.created_at,
      feedbackCount: row.feedback_count,
      avgRating: row.avg_rating === null ? null : Math.round(row.avg_rating * 10) / 10,
    }));
}

// Existing databases have orders but no CRM rows yet — build the ledger once.
function backfillCustomers() {
  const existing = db.prepare('SELECT COUNT(*) AS count FROM customers').get().count;
  if (existing > 0) return;

  const orders = db
    .prepare(
      'SELECT customer_name, phone, total, created_at FROM orders ORDER BY created_at ASC, id ASC',
    )
    .all();

  for (const order of orders) {
    recordCustomerVisit({
      name: order.customer_name,
      phone: order.phone,
      spend: order.total,
      at: order.created_at,
    });
  }
}

// --- Settings & automation -----------------------------------------------
const SETTING_FIELDS = {
  webhookUrl: 'webhook_url',
  whatsappPhoneNumberId: 'whatsapp_phone_id',
  whatsappAccessToken: 'whatsapp_token',
  whatsappTestMode: 'whatsapp_test_mode',
  upiId: 'upi_id',
  googleReviewUrl: 'google_review_url',
  tablePasscode: 'table_passcode',
  cgstPercent: 'cgst_percent',
  sgstPercent: 'sgst_percent',
};

function taxRate(value, fallback = 2.5) {
  const rate = Number(value);
  return Number.isFinite(rate) && rate >= 0 && rate <= 28 ? rate : fallback;
}

export function readSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const map = Object.fromEntries(rows.map((row) => [row.key, row.value]));
  return {
    webhookUrl: map.webhook_url ?? '',
    whatsappPhoneNumberId: map.whatsapp_phone_id ?? '',
    whatsappAccessToken: map.whatsapp_token ?? '',
    whatsappTestMode: map.whatsapp_test_mode !== '0',
    upiId: map.upi_id ?? '',
    googleReviewUrl: map.google_review_url ?? '',
    tablePasscode: /^\d{4}$/.test(map.table_passcode ?? '')
      ? map.table_passcode
      : SETTINGS_DEFAULTS.table_passcode,
    cgstPercent: taxRate(map.cgst_percent),
    sgstPercent: taxRate(map.sgst_percent),
  };
}

export function saveSettings(patch) {
  const upsert = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );

  for (const [field, key] of Object.entries(SETTING_FIELDS)) {
    if (patch[field] === undefined) continue;
    const value =
      typeof patch[field] === 'boolean' ? (patch[field] ? '1' : '0') : String(patch[field]);
    upsert.run(key, value);
  }

  return readSettings();
}

// --- Backup & restore ------------------------------------------------------
const SNAPSHOT_COLUMNS = {
  menu_items: [
    'id',
    'name',
    'description',
    'price',
    'category',
    'emoji',
    'available',
    'created_at',
  ],
  tables: [
    'id',
    'table_code',
    'label',
    'seats',
    'is_active',
    'table_pin',
    'is_locked',
    'session_started_at',
    'created_at',
  ],
  settings: ['key', 'value'],
  orders: [
    'id',
    'table_number',
    'table_code',
    'note',
    'customer_name',
    'phone',
    'whatsapp_opt_in',
    'payment_method',
    'payment_status',
    'status',
    'total',
    'discount_amount',
    'created_at',
    'updated_at',
  ],
  order_items: ['id', 'order_id', 'menu_item_id', 'name', 'price', 'qty'],
  customers: [
    'id',
    'customer_key',
    'name',
    'phone',
    'visits',
    'total_spend',
    'last_order_at',
    'created_at',
    'updated_at',
  ],
  feedback: ['id', 'table_code', 'order_id', 'rating', 'note', 'name', 'phone', 'created_at'],
  service_requests: [
    'id',
    'table_code',
    'request_type',
    'status',
    'note',
    'created_at',
    'resolved_at',
  ],
};

// Secrets never leave the device in a backup file: a restore keeps whatever
// token and PIN hashes are already stored here.
const SNAPSHOT_SECRET_KEYS = ['whatsapp_token', 'owner_pin_hash', 'staff_pin_hash'];
export const SNAPSHOT_VERSION = 1;

export function exportSnapshot() {
  const data = {};
  for (const [table, columns] of Object.entries(SNAPSHOT_COLUMNS)) {
    const rows = db.prepare(`SELECT ${columns.join(', ')} FROM ${table}`).all();
    data[table] =
      table === 'settings'
        ? rows.filter((row) => !SNAPSHOT_SECRET_KEYS.includes(row.key))
        : rows;
  }

  return {
    app: 'saffron-and-sage',
    version: SNAPSHOT_VERSION,
    exportedAt: new Date().toISOString(),
    data,
  };
}

function snapshotValue(value) {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value === undefined) return null;
  return value;
}

/**
 * Replaces the whole operational database with a backup. Runs in one
 * transaction so a bad file leaves the restaurant's data untouched.
 */
export function importSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new Error('That file is not a Saffron & Sage backup.');
  }

  const data = snapshot.data && typeof snapshot.data === 'object' ? snapshot.data : snapshot;
  const unknown = Object.keys(data).filter((key) => !SNAPSHOT_COLUMNS[key]);
  if (unknown.length) {
    throw new Error(`Unknown section in the backup: ${unknown.slice(0, 3).join(', ')}.`);
  }
  for (const table of ['menu_items', 'tables', 'orders', 'customers']) {
    if (!Array.isArray(data[table])) {
      throw new Error(`The backup is missing its ${table.replace('_', ' ')} section.`);
    }
  }

  const preserved = db
    .prepare(
      `SELECT key, value FROM settings WHERE key IN (${SNAPSHOT_SECRET_KEYS.map(() => '?').join(', ')})`,
    )
    .all(...SNAPSHOT_SECRET_KEYS);

  const counts = {};
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const table of Object.keys(SNAPSHOT_COLUMNS)) {
      db.prepare(`DELETE FROM ${table}`).run();
    }
    try {
      db.prepare('DELETE FROM sqlite_sequence').run();
    } catch {
      /* sqlite_sequence only exists after the first AUTOINCREMENT insert */
    }

    for (const [table, columns] of Object.entries(SNAPSHOT_COLUMNS)) {
      const rows = Array.isArray(data[table]) ? data[table] : [];
      counts[table] = rows.length;

      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const cols = columns.filter((column) => row[column] !== undefined);
        if (!cols.length) continue;
        db.prepare(
          `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        ).run(...cols.map((column) => snapshotValue(row[column])));
      }
    }

    const restoreSecret = db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    for (const row of preserved) restoreSecret.run(row.key, row.value);

    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  ensureSettingDefaults();
  return counts;
}

export function addAutomationLog({ type, orderId = null, status, detail = '' }) {
  db.prepare(
    'INSERT INTO automation_logs (type, order_id, status, detail, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(type, orderId, status, String(detail).slice(0, 600), Date.now());
}

export function listAutomationLogs(limit = 40) {
  return db
    .prepare('SELECT * FROM automation_logs ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(limit)
    .map((row) => ({
      id: row.id,
      type: row.type,
      orderId: row.order_id,
      orderNumber: row.order_id ? 1000 + row.order_id : null,
      status: row.status,
      detail: row.detail,
      createdAt: row.created_at,
    }));
}

export function addWhatsAppMessage({
  orderId = null,
  customerName = null,
  phone,
  body,
  mode,
  status,
}) {
  db.prepare(
    `INSERT INTO whatsapp_messages (order_id, customer_name, phone, body, mode, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(orderId, customerName, phone, body, mode, status, Date.now());
}

export function listWhatsAppMessages(limit = 40) {
  return db
    .prepare(
      `SELECT * FROM (
         SELECT * FROM whatsapp_messages ORDER BY created_at DESC, id DESC LIMIT ?
       ) ORDER BY created_at ASC, id ASC`,
    )
    .all(limit)
    .map((row) => ({
      id: row.id,
      orderId: row.order_id,
      orderNumber: row.order_id ? 1000 + row.order_id : null,
      customerName: row.customer_name,
      phone: row.phone,
      body: row.body,
      mode: row.mode,
      status: row.status,
      createdAt: row.created_at,
    }));
}

// --- PostgreSQL sync helpers (used by store.js) ----------------------------
function assertSynced(table) {
  if (!SYNCED.has(table)) throw new Error(`Unknown table: ${table}`);
}

/** Column metadata straight from SQLite, so both stores share one schema. */
export function tableColumns(table) {
  assertSynced(table);
  return sqlite
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((column) => ({
      name: column.name,
      type: String(column.type ?? ''),
      notNull: Boolean(column.notnull),
      defaultValue: column.dflt_value ?? null,
      primaryKey: Boolean(column.pk),
    }));
}

export function tableRowCounts() {
  const counts = {};
  for (const table of SYNC_TABLES) {
    counts[table] = sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
  }
  return counts;
}

export function readTableRows(table) {
  assertSynced(table);
  return sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
}

/** Replaces one table with rows loaded from PostgreSQL, in one transaction. */
export function writeTableRows(table, rows) {
  assertSynced(table);
  const columns = tableColumns(table).map((column) => column.name);
  const insert = sqlite.prepare(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
  );
  const values = (row) =>
    columns.map((column) => {
      const value = row[column];
      if (value === undefined) return null;
      if (typeof value === 'boolean') return value ? 1 : 0;
      return value;
    });

  sqlite.exec('BEGIN IMMEDIATE');
  try {
    sqlite.prepare(`DELETE FROM ${table}`).run();
    for (const row of rows) insert.run(...values(row));
    sqlite.exec('COMMIT');
  } catch (error) {
    sqlite.exec('ROLLBACK');
    throw error;
  }

  return rows.length;
}

export function pendingTables() {
  return SYNC_TABLES.filter((table) => dirtyTables.has(table));
}

export function clearPendingTables(tables = SYNC_TABLES) {
  for (const table of tables) dirtyTables.delete(table);
}

// ---------------------------------------------------------------------------
// First-run seed: tables T1–T8, 8 menu items + 2 sample orders so the app is
// never empty.
// ---------------------------------------------------------------------------
function seedTables() {
  const count = db.prepare('SELECT COUNT(*) AS count FROM tables').get().count;
  if (count > 0) return;

  const insert = db.prepare(
    `INSERT OR IGNORE INTO tables (table_code, label, seats, is_active, table_pin, created_at)
     VALUES (?, ?, 4, 1, ?, ?)`,
  );
  const now = Date.now();
  for (let index = 1; index <= 8; index += 1) {
    insert.run(`T${index}`, `Table ${index}`, generateTablePin(), now);
  }
}

function seedIfEmpty() {
  const menuCount = db.prepare('SELECT COUNT(*) AS count FROM menu_items').get().count;
  if (menuCount === 0) {
    for (const item of MENU_SEED) {
      createMenuItem(item);
    }
  }

  const orderCount = db.prepare('SELECT COUNT(*) AS count FROM orders').get().count;
  if (orderCount === 0) {
    const menu = listMenuItems();
    const byName = new Map(menu.map((item) => [item.name, item]));
    const pick = (name, qty) => {
      const item = byName.get(name);
      return { menuItemId: item.id, name: item.name, price: item.price, qty };
    };

    insertOrderRow({
      tableNumber: 'T3',
      customerName: 'Ritika Sharma',
      phone: '9876543210',
      whatsappOptIn: true,
      paymentMethod: 'Cash',
      paymentStatus: 'Unpaid',
      status: 'Pending',
      items: [pick('Paneer Tikka', 1), pick('Masala Chai', 2)],
      createdAt: Date.now() - 1000 * 60 * 8,
    });

    insertOrderRow({
      tableNumber: 'T5',
      customerName: 'Arjun Mehta',
      phone: '9820011223',
      whatsappOptIn: false,
      paymentMethod: 'UPI',
      paymentStatus: 'Paid',
      status: 'Preparing',
      items: [pick('Cold Coffee Shake', 1), pick('Chocolate Brownie', 1)],
      createdAt: Date.now() - 1000 * 60 * 22,
    });
  }
}

seedTables();
seedIfEmpty();
assignMissingTablePins();
backfillCustomers();

const tableCount = db.prepare('SELECT COUNT(*) AS count FROM tables').get().count;
console.log(`[db] SQLite ready at data/restaurant.db (${tableCount} tables)`);
