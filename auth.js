import crypto from 'node:crypto';
import { db } from './db.js';

export const SESSION_COOKIE = 'ss_session';
export const ROLE_LABELS = { owner: 'Owner', staff: 'Staff' };

const PIN_PATTERN = /^\d{4,8}$/;
const DEFAULT_PINS = { owner: '2468', staff: '1357' };
const PIN_SETTING = { owner: 'owner_pin_hash', staff: 'staff_pin_hash' };
const ENV_VAR = { owner: 'OWNER_PIN', staff: 'STAFF_PIN' };
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;
// After the fifth wrong PIN the counter locks for this long instead of only
// until the rolling window expires.
const LOGIN_COOLDOWN_MS = 5 * 60 * 1000;

const requestedMinutes = Number(process.env.SESSION_TIMEOUT_MINUTES);
const sessionMinutes =
  Number.isFinite(requestedMinutes) && requestedMinutes >= 5 && requestedMinutes <= 1440
    ? Math.round(requestedMinutes)
    : 480;

export const SESSION_TTL_MS = sessionMinutes * 60 * 1000;

function readSetting(key) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? '';
}

function writeSetting(key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

function hashPin(pin, salt = crypto.randomBytes(16).toString('hex')) {
  return `${salt}:${crypto.scryptSync(String(pin), salt, 32).toString('hex')}`;
}

function pinMatches(pin, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, digest] = stored.split(':');
  let expected;
  try {
    expected = Buffer.from(digest, 'hex');
  } catch {
    return false;
  }
  const actual = crypto.scryptSync(String(pin), salt, 32);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

/**
 * Seeds PIN hashes on first run and applies OWNER_PIN / STAFF_PIN on every start
 * when set, so an operator can rotate a PIN with an env var and a restart.
 */
export function configurePins() {
  for (const role of ['owner', 'staff']) {
    const envPin = String(process.env[ENV_VAR[role]] ?? '').trim();
    if (envPin) {
      if (PIN_PATTERN.test(envPin)) {
        writeSetting(PIN_SETTING[role], hashPin(envPin));
        continue;
      }
      console.warn(`[auth] Ignoring ${ENV_VAR[role]} — use 4 to 8 digits.`);
    }
    if (!readSetting(PIN_SETTING[role])) {
      writeSetting(PIN_SETTING[role], hashPin(DEFAULT_PINS[role]));
    }
  }
}

export function isValidPin(pin) {
  return PIN_PATTERN.test(String(pin ?? '').trim());
}

/** The PIN can be forced from the environment, in which case the DB copy is ignored. */
export function pinManagedByEnv(role) {
  return Boolean(String(process.env[ENV_VAR[role]] ?? '').trim());
}

export function setPin(role, pin) {
  if (!['owner', 'staff'].includes(role)) throw new Error('Unknown role.');
  if (!isValidPin(pin)) throw new Error('PINs must be 4 to 8 digits.');
  writeSetting(PIN_SETTING[role], hashPin(String(pin).trim()));
}

export function roleForPin(pin) {
  const candidate = String(pin ?? '').trim();
  if (!PIN_PATTERN.test(candidate)) return null;
  for (const role of ['owner', 'staff']) {
    if (pinMatches(candidate, readSetting(PIN_SETTING[role]))) return role;
  }
  return null;
}

// --- Sessions -------------------------------------------------------------
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function parseCookies(header = '') {
  const jar = {};
  for (const part of String(header).split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    const key = part.slice(0, index).trim();
    const raw = part.slice(index + 1).trim();
    if (!key) continue;
    try {
      jar[key] = decodeURIComponent(raw);
    } catch {
      jar[key] = raw;
    }
  }
  return jar;
}

export function setSessionCookie(res, token) {
  res.append(
    'Set-Cookie',
    `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(
      SESSION_TTL_MS / 1000,
    )}`,
  );
}

export function clearSessionCookie(res) {
  res.append(
    'Set-Cookie',
    `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
  );
}

export function createSession(role) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  db.prepare(
    'INSERT INTO sessions (token_hash, role, created_at, expires_at) VALUES (?, ?, ?, ?)',
  ).run(hashToken(token), role, now, expiresAt);
  return { token, expiresAt };
}

/**
 * Reads the session cookie, expires it when due, and slides the idle timeout
 * forward (at most once a minute) so an active shift stays signed in.
 */
export function getSession(req, res) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return null;

  const row = db
    .prepare('SELECT role, expires_at FROM sessions WHERE token_hash = ?')
    .get(hashToken(token));
  if (!row) return null;

  const now = Date.now();
  if (row.expires_at <= now) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
    if (res) clearSessionCookie(res);
    return null;
  }

  if (res && row.expires_at - now < SESSION_TTL_MS - 60_000) {
    const expiresAt = now + SESSION_TTL_MS;
    db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(
      expiresAt,
      hashToken(token),
    );
    setSessionCookie(res, token);
    return { role: row.role, expiresAt };
  }

  return { role: row.role, expiresAt: row.expires_at };
}

export function endSession(req, res) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (token) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
  }
  clearSessionCookie(res);
}

/** Signed-in staff counts for the dashboard's attendance view. */
export function countActiveSessions() {
  const now = Date.now();
  const rows = db
    .prepare('SELECT role, COUNT(*) AS count FROM sessions WHERE expires_at > ? GROUP BY role')
    .all(now);
  const counts = { owner: 0, staff: 0 };
  for (const row of rows) {
    if (row.role in counts) counts[row.role] = row.count;
  }
  return counts;
}

// --- Guards ---------------------------------------------------------------
export function requirePage(...roles) {
  return (req, res, next) => {
    const session = getSession(req, res);
    if (!session) {
      const params = new URLSearchParams({ next: req.originalUrl });
      if ((req.headers.cookie ?? '').includes(`${SESSION_COOKIE}=`)) {
        params.set('expired', '1');
      }
      return res.redirect(302, `/login?${params.toString()}`);
    }
    if (!roles.includes(session.role)) {
      return res.redirect(302, '/kitchen?restricted=1');
    }
    res.locals.session = session;
    next();
  };
}

export function requireApi(...roles) {
  return (req, res, next) => {
    const session = getSession(req, res);
    if (!session) {
      return res.status(401).json({ error: 'Sign in to continue.', login: true });
    }
    if (!roles.includes(session.role)) {
      return res.status(403).json({ error: 'Owner access is required for this action.' });
    }
    req.session = session;
    next();
  };
}

// --- Login throttling -----------------------------------------------------
const attempts = new Map();

export function loginRetryAfterMs(ip) {
  const entry = attempts.get(ip);
  if (!entry) return 0;
  if (entry.resetAt <= Date.now()) {
    attempts.delete(ip);
    return 0;
  }
  return entry.count >= MAX_LOGIN_ATTEMPTS ? entry.resetAt - Date.now() : 0;
}

export function loginAttemptsLeft(ip) {
  const entry = attempts.get(ip);
  if (!entry || entry.resetAt <= Date.now()) return MAX_LOGIN_ATTEMPTS;
  return Math.max(0, MAX_LOGIN_ATTEMPTS - entry.count);
}

export function recordFailedLogin(ip) {
  const now = Date.now();
  const entry = attempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    attempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    return;
  }
  entry.count += 1;
  if (entry.count >= MAX_LOGIN_ATTEMPTS) {
    entry.resetAt = now + LOGIN_COOLDOWN_MS;
  }
}

export function clearLoginAttempts(ip) {
  attempts.delete(ip);
}
