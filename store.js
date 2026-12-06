import { exportSnapshot, importSnapshot } from './db.js';

/**
 * Optional durable mirror for hosts with an ephemeral disk (Render free tier,
 * Fly machines, containers). When DATABASE_URL is set we keep a single JSON
 * snapshot of the restaurant in PostgreSQL:
 *
 *   boot    → pull the snapshot back into SQLite before the first request
 *   writes  → push a debounced snapshot after the mutation
 *
 * Without DATABASE_URL every function here is a no-op and the app keeps using
 * the local SQLite file exactly as before.
 */
const connectionString = String(process.env.DATABASE_URL ?? '').trim();
export const mirrorEnabled = Boolean(connectionString);

const SNAPSHOT_TABLE_SQL = `CREATE TABLE IF NOT EXISTS restaurant_snapshot (
  id integer PRIMARY KEY,
  payload jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

// Supabase / Render / Neon all need TLS; a local Postgres usually does not.
function usesSsl(url) {
  return !/^postgres(ql)?:\/\/[^@]*@?(localhost|127\.0\.0\.1)/.test(url) && !/localhost/.test(url);
}

let pool = null;
let timer = null;
let inflight = null;
let lastError = '';

export function mirrorStatus() {
  return { enabled: mirrorEnabled, ready: Boolean(pool), lastError };
}

async function connect() {
  if (!mirrorEnabled) return null;
  if (pool) return pool;

  const { default: pg } = await import('pg');
  const Pool = pg.Pool ?? pg.default?.Pool;
  pool = new Pool({
    connectionString,
    ssl: usesSsl(connectionString) ? { rejectUnauthorized: false } : undefined,
    max: 2,
    connectionTimeoutMillis: 12000,
    idleTimeoutMillis: 30000,
  });
  pool.on('error', (error) => {
    lastError = error.message;
    console.warn('[mirror] idle connection error:', error.message);
  });

  await pool.query(SNAPSHOT_TABLE_SQL);
  return pool;
}

async function pushSnapshot() {
  try {
    const client = await connect();
    if (!client) return false;
    await client.query(
      `INSERT INTO restaurant_snapshot (id, payload, updated_at)
       VALUES (1, $1::jsonb, now())
       ON CONFLICT (id) DO UPDATE SET payload = excluded.payload, updated_at = now()`,
      [JSON.stringify(exportSnapshot())],
    );
    lastError = '';
    return true;
  } catch (error) {
    lastError = error.message;
    console.warn('[mirror] snapshot upload failed:', error.message);
    return false;
  }
}

async function runMirror() {
  if (inflight) {
    scheduleMirror();
    return;
  }
  inflight = pushSnapshot().finally(() => {
    inflight = null;
  });
  await inflight;
}

export function scheduleMirror() {
  if (!mirrorEnabled) return;
  clearTimeout(timer);
  timer = setTimeout(runMirror, 4000);
  timer.unref?.();
}

/**
 * Loads the Postgres snapshot into SQLite. On a brand-new database the current
 * local data is uploaded instead, so the first deploy starts the mirror.
 */
export async function restoreFromMirror() {
  if (!mirrorEnabled) return { enabled: false, restored: false };

  const client = await connect();
  const { rows } = await client.query('SELECT payload FROM restaurant_snapshot WHERE id = 1');
  if (!rows.length) {
    await pushSnapshot();
    return { enabled: true, restored: false };
  }

  const counts = importSnapshot(rows[0].payload);
  return { enabled: true, restored: true, counts, updatedAt: rows[0].updated_at ?? null };
}

export async function flushMirror() {
  clearTimeout(timer);
  if (!pool) return;
  try {
    await pool.end();
    pool = null;
  } catch {
    /* closing a dead pool is not interesting */
  }
}
