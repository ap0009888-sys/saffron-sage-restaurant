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

export const db = new DatabaseSync(path.join(DATA_DIR, 'restaurant.db'));
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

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

  db.prepare(
    `UPDATE orders SET table_code = UPPER(TRIM(table_number))
     WHERE table_code IS NULL OR table_code = ''`,
  ).run();

  db.exec('CREATE INDEX IF NOT EXISTS idx_orders_table_code ON orders(table_code)');
}

ensureOrderTableCode();

const SETTINGS_DEFAULTS = {
  webhook_url: '',
  whatsapp_phone_id: '',
  whatsapp_token: '',
  whatsapp_test_mode: '1',
  upi_id: 'saffronandsage@upi',
  google_review_url: '',
};

for (const [key, value] of Object.entries(SETTINGS_DEFAULTS)) {
  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(key, value);
}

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
    customerName: row.customer_name,
    phone: row.phone,
    whatsappOptIn: Boolean(row.whatsapp_opt_in),
    paymentMethod: row.payment_method,
    paymentStatus: row.payment_status,
    status: row.status,
    total: row.total,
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
          (table_number, table_code, customer_name, phone, whatsapp_opt_in, payment_method,
           payment_status, status, total, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        code,
        code,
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
         COALESCE(SUM(CASE WHEN payment_status = 'Unpaid' THEN total ELSE 0 END), 0) AS unpaidAmount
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

export function createTable({ tableCode, label = '', seats = 4 }) {
  const code = normaliseTableCode(tableCode);
  const fallbackLabel = /^T\d+$/.test(code) ? `Table ${code.slice(1)}` : `Table ${code}`;
  const info = db
    .prepare(
      `INSERT INTO tables (table_code, label, seats, is_active, created_at)
       VALUES (?, ?, ?, 1, ?)`,
    )
    .run(code, label || fallbackLabel, seats, Date.now());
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
  const today = dayTableTotals(start, end);

  return listTables({ includeInactive }).map((table) => ({
    ...table,
    activeOrders: busy.get(table.tableCode) ?? 0,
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
export function getTableBill(tableCode) {
  const table = getTableByCode(tableCode);
  if (!table) return null;

  const start = new Date();
  start.setHours(0, 0, 0, 0);

  // "Current session" = everything ordered at this table today, so a guest who
  // ordered twice sees one running bill instead of two.
  const rows = db
    .prepare(
      `SELECT * FROM orders
       WHERE COALESCE(table_code, table_number) = ? AND created_at >= ?
       ORDER BY created_at ASC, id ASC`,
    )
    .all(table.tableCode, start.getTime());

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
  const taxTotal = Math.round(grandTotal - grandTotal / 1.05);
  const cgst = Math.round(taxTotal / 2);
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
    taxTotal,
    grandTotal,
    paidAmount,
    dueAmount,
    payable: dueAmount,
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
};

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

// ---------------------------------------------------------------------------
// First-run seed: tables T1–T8, 8 menu items + 2 sample orders so the app is
// never empty.
// ---------------------------------------------------------------------------
function seedTables() {
  const count = db.prepare('SELECT COUNT(*) AS count FROM tables').get().count;
  if (count > 0) return;

  const insert = db.prepare(
    `INSERT OR IGNORE INTO tables (table_code, label, seats, is_active, created_at)
     VALUES (?, ?, 4, 1, ?)`,
  );
  const now = Date.now();
  for (let index = 1; index <= 8; index += 1) {
    insert.run(`T${index}`, `Table ${index}`, now);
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
backfillCustomers();

const tableCount = db.prepare('SELECT COUNT(*) AS count FROM tables').get().count;
console.log(`[db] SQLite ready at data/restaurant.db (${tableCount} tables)`);
