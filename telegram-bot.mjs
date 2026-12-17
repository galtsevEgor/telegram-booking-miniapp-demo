import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = join(ROOT_DIR, 'data');

export const DEFAULT_API_BASE_URL = 'https://api.telegram.org';
export const DEFAULT_POLL_TIMEOUT_SEC = 20;
export const DEFAULT_POLL_INTERVAL_MS = 2000;
export const DEFAULT_CLAIM_LEASE_MS = 60_000;
export const DEFAULT_MAX_ATTEMPTS = 5;
export const DEFAULT_BACKOFF_BASE_MS = 5_000;
export const DEFAULT_BACKOFF_MAX_MS = 300_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 35_000;
export const DEFAULT_RETRY_AFTER_SEC = 5;
export const MAX_RETRY_AFTER_SEC = 3600;

export const TELEGRAM_BOT_LIMITATIONS = [
  'Opt-in transport is disabled by default (TELEGRAM_BOT_ENABLED=1 required) and runs as a single-process long-polling worker; multi-instance horizontal scaling requires a shared queue/webhook architecture.',
  'Reminder and /start delivery is at-least-once (best-effort with persisted SQLite state), NOT exactly-once: a crash after Telegram accepts sendMessage but before SQLite commits status="sent" can cause one duplicate delivery after lease recovery.',
  'Only reminders tied to confirmed bookings with a verified positive numeric telegram_user_id are eligible; demo bookings (telegram_user_id IS NULL) are never sent.',
  'Production Telegram Mini App web_app buttons require a valid HTTPS URL (TELEGRAM_MINIAPP_URL) and a bot token supplied only via environment variables.',
];

const TELEGRAM_USER_ID_RE = /^[1-9]\d{0,15}$/;
const START_COMMAND_RE = /^\/start(?:@[A-Za-z0-9_]{3,32})?(?:\s+([\s\S]*))?$/;
const BOT_TOKEN_URL_RE = /bot\d+:[A-Za-z0-9_-]+/g;

export function parseBooleanFlag(raw) {
  const normalized = String(raw ?? '').trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

export function isValidTelegramUserId(raw) {
  if (raw === null || raw === undefined) return false;
  const str = String(raw).trim();
  if (!TELEGRAM_USER_ID_RE.test(str)) return false;
  const num = Number(str);
  return Number.isSafeInteger(num) && num > 0;
}

export function isValidHttpsMiniAppUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (!parsed.hostname) return false;
  return true;
}

export function sanitizeBotError(message, botToken = '') {
  let out = String(message ?? 'Unknown error');
  if (typeof botToken === 'string' && botToken.trim()) {
    out = out.split(botToken.trim()).join('[REDACTED]');
  }
  out = out
    .replace(BOT_TOKEN_URL_RE, 'bot[REDACTED]')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return out.slice(0, 240) || 'Unknown error';
}

export function computeReminderDueAt(serviceDate, slotTime, sendBefore) {
  const visitMs = Date.parse(`${serviceDate}T${slotTime}:00.000Z`);
  if (!Number.isFinite(visitMs)) return null;
  const hoursMatch = String(sendBefore || '').match(/(\d+)\s*ч/i);
  const hoursBefore = hoursMatch ? Number(hoursMatch[1]) : 0;
  return new Date(visitMs - hoursBefore * 3600000).toISOString();
}

export function parseStartCommand(text) {
  if (typeof text !== 'string') return { isStart: false, startParam: '' };
  const trimmed = text.trim();
  const match = trimmed.match(START_COMMAND_RE);
  if (!match) return { isStart: false, startParam: '' };
  const startParam = (match[1] || '').trim().slice(0, 128);
  return { isStart: true, startParam };
}

export function buildStartMessagePayload(chatId, miniAppUrl, options = {}) {
  if (!isValidTelegramUserId(chatId)) {
    throw new Error('Invalid Telegram chat_id for /start reply');
  }
  if (!isValidHttpsMiniAppUrl(miniAppUrl)) {
    throw new Error('TELEGRAM_MINIAPP_URL must be a valid HTTPS URL');
  }
  const text = String(
    options.text || 'Добро пожаловать! Откройте Mini App для записи на слот, переноса или отмены визита.',
  ).trim();
  const buttonText = String(options.buttonText || 'Открыть запись (Mini App)').trim();

  return {
    chat_id: Number(chatId),
    text,
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: buttonText,
            web_app: { url: miniAppUrl },
          },
        ],
      ],
    },
  };
}

function parseIntInRange(raw, fallback, min, max, name) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return num;
}

function extractRetryAfterSeconds(json, headers) {
  const paramRetry = Number(json?.parameters?.retry_after);
  if (Number.isFinite(paramRetry) && paramRetry > 0) {
    return Math.min(MAX_RETRY_AFTER_SEC, Math.max(1, Math.ceil(paramRetry)));
  }
  let headerVal = null;
  if (headers && typeof headers.get === 'function') {
    headerVal = headers.get('retry-after');
  } else if (headers && typeof headers === 'object') {
    const key = Object.keys(headers).find(k => k.toLowerCase() === 'retry-after');
    headerVal = key ? headers[key] : null;
  }
  const headerRetry = Number(headerVal);
  if (Number.isFinite(headerRetry) && headerRetry > 0) {
    return Math.min(MAX_RETRY_AFTER_SEC, Math.max(1, Math.ceil(headerRetry)));
  }
  return DEFAULT_RETRY_AFTER_SEC;
}

export function ensureBotSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS bookings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      service_date TEXT NOT NULL,
      slot_time TEXT NOT NULL,
      service TEXT NOT NULL,
      client_name TEXT NOT NULL,
      telegram_handle TEXT NOT NULL,
      telegram_user_id TEXT,
      status TEXT NOT NULL DEFAULT 'confirmed',
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_active_slot
      ON bookings(service_date, slot_time)
      WHERE status = 'confirmed';
    CREATE TABLE IF NOT EXISTS reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL REFERENCES bookings(id),
      send_before TEXT NOT NULL,
      scheduled_text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'scheduled',
      due_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      claimed_at TEXT,
      sent_at TEXT,
      telegram_message_id INTEGER,
      last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS bot_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bot_processed_updates (
      update_id INTEGER PRIMARY KEY,
      chat_id TEXT,
      command TEXT,
      status TEXT NOT NULL,
      processed_at TEXT NOT NULL
    );
  `);

  const bookingCols = new Set(db.prepare('PRAGMA table_info(bookings)').all().map(c => c.name));
  if (!bookingCols.has('telegram_user_id')) {
    db.exec('ALTER TABLE bookings ADD COLUMN telegram_user_id TEXT;');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_bookings_owner ON bookings(telegram_user_id, status);');

  const reminderCols = new Set(db.prepare('PRAGMA table_info(reminders)').all().map(c => c.name));
  const reminderMigrations = [
    ['due_at', 'TEXT'],
    ['attempts', 'INTEGER NOT NULL DEFAULT 0'],
    ['next_attempt_at', 'TEXT'],
    ['claimed_at', 'TEXT'],
    ['sent_at', 'TEXT'],
    ['telegram_message_id', 'INTEGER'],
    ['last_error', 'TEXT'],
  ];
  for (const [colName, colType] of reminderMigrations) {
    if (!reminderCols.has(colName)) {
      db.exec(`ALTER TABLE reminders ADD COLUMN ${colName} ${colType};`);
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_reminders_delivery ON reminders(status, due_at, next_attempt_at);');

  // Backfill due_at for pre-existing reminders migrated from older schema versions
  const legacyReminders = db.prepare(`
    SELECT r.id, r.send_before, b.service_date, b.slot_time
    FROM reminders r
    INNER JOIN bookings b ON b.id = r.booking_id
    WHERE r.due_at IS NULL
  `).all();
  if (legacyReminders.length > 0) {
    const updateStmt = db.prepare('UPDATE reminders SET due_at = ? WHERE id = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of legacyReminders) {
        const dueAt = computeReminderDueAt(row.service_date, row.slot_time, row.send_before);
        if (dueAt) updateStmt.run(dueAt, row.id);
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }
}

export function createTelegramBotClient({
  botToken,
  apiBaseUrl = DEFAULT_API_BASE_URL,
  transport = null,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
} = {}) {
  const token = String(botToken ?? '').trim();
  if (!token) {
    throw new Error('TELEGRAM_BOT_TOKEN is required for Telegram Bot API client');
  }
  const normalizedBase = String(apiBaseUrl || DEFAULT_API_BASE_URL).trim().replace(/\/+$/, '');
  if (!transport && !isValidHttpsMiniAppUrl(normalizedBase)) {
    throw new Error('TELEGRAM_BOT_API_BASE must be a valid HTTPS URL');
  }

  async function defaultTransport({ url, headers, body, signal }) {
    const resp = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
    const text = await resp.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: resp.status, headers: resp.headers, json, text };
  }

  const execTransport = typeof transport === 'function' ? transport : defaultTransport;

  async function call(apiMethod, payload = {}, { signal = null } = {}) {
    const url = `${normalizedBase}/bot${token}/${apiMethod}`;
    const headers = { 'Content-Type': 'application/json' };

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, requestTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      const resp = await execTransport({
        apiMethod,
        method: 'POST',
        url,
        headers,
        body: payload,
        signal: controller.signal,
      });

      const status = Number(resp?.status ?? 0);
      let json = resp?.json ?? null;
      if (json === null && typeof resp?.text === 'string' && resp.text.trim()) {
        try {
          json = JSON.parse(resp.text);
        } catch {
          json = null;
        }
      }

      if (status >= 200 && status < 300 && json && json.ok === true) {
        return { ok: true, status, result: json.result };
      }

      const errorCode = Number(json?.error_code || status || 0);
      const rawDescription = json?.description || resp?.text || `HTTP ${status || 'error'}`;
      const error = sanitizeBotError(`HTTP ${errorCode}: ${rawDescription}`, token);

      if (status === 429 || errorCode === 429) {
        const retryAfterSec = extractRetryAfterSeconds(json, resp?.headers);
        return { ok: false, kind: 'rate_limit', status: 429, retryable: true, retryAfterSec, error };
      }
      if (status === 401 || errorCode === 401) {
        return { ok: false, kind: 'unauthorized', status: 401, retryable: true, error };
      }
      if (status >= 500 || errorCode >= 500) {
        return { ok: false, kind: 'server_error', status: status || errorCode, retryable: true, error };
      }
      if (status >= 400 && status < 500) {
        return { ok: false, kind: 'client_error', status, retryable: false, error };
      }
      return { ok: false, kind: 'invalid_response', status, retryable: true, error };
    } catch (err) {
      if (signal?.aborted) {
        return { ok: false, kind: 'aborted', status: 0, retryable: true, error: 'Request aborted' };
      }
      const msg = timedOut ? `Request timed out after ${requestTimeoutMs}ms` : (err?.message || String(err));
      return { ok: false, kind: 'network', status: 0, retryable: true, error: sanitizeBotError(msg, token) };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onExternalAbort);
    }
  }

  return { call };
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise(resolveSleep => {
    if (signal?.aborted) return resolveSleep();
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolveSleep();
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function createTelegramBotAdapter(options = {}) {
  const appMode = String(options.appMode ?? '').trim().toLowerCase();
  if (appMode === 'demo') {
    throw new Error('Refusing to start Telegram Bot API adapter in APP_MODE=demo (preserve demo isolation).');
  }

  const enabled = options.enabled !== undefined
    ? Boolean(options.enabled)
    : parseBooleanFlag(process.env.TELEGRAM_BOT_ENABLED);

  const nowProvider = typeof options.nowProvider === 'function' ? options.nowProvider : () => Date.now();
  const logger = options.logger ?? console;
  const pollTimeoutSeconds = parseIntInRange(
    options.pollTimeoutSeconds ?? process.env.TELEGRAM_BOT_POLL_TIMEOUT_SEC,
    DEFAULT_POLL_TIMEOUT_SEC,
    0,
    50,
    'TELEGRAM_BOT_POLL_TIMEOUT_SEC',
  );
  const pollIntervalMs = parseIntInRange(
    options.pollIntervalMs ?? process.env.TELEGRAM_BOT_POLL_INTERVAL_MS,
    DEFAULT_POLL_INTERVAL_MS,
    10,
    300_000,
    'TELEGRAM_BOT_POLL_INTERVAL_MS',
  );
  const claimLeaseMs = parseIntInRange(
    options.claimLeaseMs ?? process.env.TELEGRAM_REMINDER_LEASE_MS,
    DEFAULT_CLAIM_LEASE_MS,
    1_000,
    3_600_000,
    'TELEGRAM_REMINDER_LEASE_MS',
  );
  const maxAttempts = parseIntInRange(
    options.maxAttempts ?? process.env.TELEGRAM_REMINDER_MAX_ATTEMPTS,
    DEFAULT_MAX_ATTEMPTS,
    1,
    20,
    'TELEGRAM_REMINDER_MAX_ATTEMPTS',
  );
  const backoffBaseMs = parseIntInRange(options.backoffBaseMs, DEFAULT_BACKOFF_BASE_MS, 100, 600_000, 'backoffBaseMs');
  const backoffMaxMs = parseIntInRange(options.backoffMaxMs, DEFAULT_BACKOFF_MAX_MS, 100, 3_600_000, 'backoffMaxMs');

  const botToken = enabled
    ? String(options.botToken ?? process.env.TELEGRAM_BOT_TOKEN ?? '').trim()
    : '';
  const miniAppUrl = enabled
    ? String(options.miniAppUrl ?? process.env.TELEGRAM_MINIAPP_URL ?? '').trim()
    : '';

  if (enabled) {
    if (!botToken) {
      throw new Error('TELEGRAM_BOT_ENABLED=1 requires TELEGRAM_BOT_TOKEN (fail-closed).');
    }
    if (!isValidHttpsMiniAppUrl(miniAppUrl)) {
      throw new Error('TELEGRAM_BOT_ENABLED=1 requires a valid HTTPS TELEGRAM_MINIAPP_URL (fail-closed).');
    }
  }

  let db = options.db ?? null;
  let ownsDb = false;
  if (!db) {
    const dbPath = options.dbPath ?? process.env.DB_PATH ?? join(DEFAULT_DATA_DIR, 'telegram.sqlite');
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(resolve(dbPath)), { recursive: true });
    }
    db = new DatabaseSync(dbPath);
    ownsDb = true;
  }
  ensureBotSchema(db);

  const client = enabled
    ? createTelegramBotClient({
      botToken,
      apiBaseUrl: options.apiBaseUrl ?? process.env.TELEGRAM_BOT_API_BASE ?? DEFAULT_API_BASE_URL,
      transport: options.transport ?? null,
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    })
    : null;

  const sql = q => db.prepare(q);

  function getStateValue(key) {
    const row = sql('SELECT value FROM bot_state WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  function setStateValue(key, value) {
    const nowIso = new Date(nowProvider()).toISOString();
    sql(`
      INSERT INTO bot_state(key, value, updated_at)
      VALUES(?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(key, String(value), nowIso);
  }

  function getActiveRateLimitUntil() {
    const until = getStateValue('rate_limited_until');
    if (!until) return null;
    const untilMs = Date.parse(until);
    if (!Number.isFinite(untilMs) || untilMs <= nowProvider()) return null;
    return until;
  }

  function persistRateLimit(retryAfterSec) {
    const untilIso = new Date(nowProvider() + retryAfterSec * 1000).toISOString();
    const current = getActiveRateLimitUntil();
    if (!current || Date.parse(untilIso) > Date.parse(current)) {
      setStateValue('rate_limited_until', untilIso);
      return untilIso;
    }
    return current;
  }

  function advanceLastUpdateId(updateId) {
    const currentRaw = getStateValue('last_update_id');
    const current = currentRaw !== null ? Number(currentRaw) : null;
    if (current === null || !Number.isSafeInteger(current) || updateId > current) {
      setStateValue('last_update_id', String(updateId));
    }
  }

  function recordProcessedUpdate(updateId, chatId, command, status) {
    const nowIso = new Date(nowProvider()).toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      sql(`
        INSERT INTO bot_processed_updates(update_id, chat_id, command, status, processed_at)
        VALUES(?, ?, ?, ?, ?)
        ON CONFLICT(update_id) DO UPDATE SET status = excluded.status, processed_at = excluded.processed_at
      `).run(updateId, chatId, command, status, nowIso);
      advanceLastUpdateId(updateId);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  async function handleUpdate(update, { signal = null } = {}) {
    if (!enabled) {
      return { ok: false, disabled: true, action: 'disabled' };
    }
    if (!update || typeof update !== 'object' || !Number.isSafeInteger(update.update_id)) {
      return { ok: false, action: 'invalid_update' };
    }

    const updateId = update.update_id;
    const existing = sql('SELECT status FROM bot_processed_updates WHERE update_id = ?').get(updateId);
    if (existing) {
      advanceLastUpdateId(updateId);
      return { ok: true, action: 'duplicate_skipped', updateId };
    }

    const msg = update.message;
    if (!msg || typeof msg !== 'object') {
      recordProcessedUpdate(updateId, null, null, 'ignored');
      return { ok: true, action: 'ignored', reason: 'NOT_A_MESSAGE', updateId };
    }

    const parsed = parseStartCommand(msg.text);
    if (!parsed.isStart) {
      recordProcessedUpdate(updateId, msg.chat?.id ? String(msg.chat.id) : null, null, 'ignored');
      return { ok: true, action: 'ignored', reason: 'NOT_START_COMMAND', updateId };
    }

    const fromId = msg.from?.id;
    const chatId = msg.chat?.id;
    const validPrivateUser =
      msg.from?.is_bot !== true &&
      msg.chat?.type === 'private' &&
      isValidTelegramUserId(fromId) &&
      isValidTelegramUserId(chatId) &&
      String(fromId) === String(chatId);

    if (!validPrivateUser) {
      recordProcessedUpdate(updateId, chatId ? String(chatId) : null, '/start', 'ignored');
      return { ok: true, action: 'ignored', reason: 'INVALID_PRIVATE_USER_CHAT', updateId };
    }

    const rateLimitUntil = getActiveRateLimitUntil();
    if (rateLimitUntil) {
      return { ok: false, action: 'rate_limited', retryUntil: rateLimitUntil, updateId };
    }

    const payload = buildStartMessagePayload(chatId, miniAppUrl, {
      text: options.startMessageText,
      buttonText: options.startButtonText,
    });
    const res = await client.call('sendMessage', payload, { signal });

    if (res.ok) {
      recordProcessedUpdate(updateId, String(chatId), '/start', 'sent');
      return {
        ok: true,
        action: 'start_replied',
        updateId,
        chatId: String(chatId),
        messageId: res.result?.message_id ?? null,
      };
    }

    if (res.kind === 'rate_limit') {
      const retryUntil = persistRateLimit(res.retryAfterSec);
      return {
        ok: false,
        action: 'rate_limited',
        retryAfterSec: res.retryAfterSec,
        retryUntil,
        updateId,
        error: res.error,
      };
    }

    if (res.kind === 'client_error') {
      recordProcessedUpdate(updateId, String(chatId), '/start', 'failed_permanent');
      return {
        ok: false,
        action: 'failed_permanent',
        updateId,
        chatId: String(chatId),
        error: res.error,
      };
    }

    return {
      ok: false,
      action: 'retry_later',
      updateId,
      chatId: String(chatId),
      error: res.error,
    };
  }

  async function pollOnce({ signal = null } = {}) {
    if (!enabled) {
      return { ok: false, disabled: true, fetched: 0, replied: 0, skipped: 0, failed: 0 };
    }

    const activeLimit = getActiveRateLimitUntil();
    if (activeLimit) {
      return {
        ok: true,
        rateLimited: true,
        retryUntil: activeLimit,
        fetched: 0,
        replied: 0,
        skipped: 0,
        failed: 0,
      };
    }

    const lastIdRaw = getStateValue('last_update_id');
    const lastId = lastIdRaw !== null ? Number(lastIdRaw) : null;
    const reqBody = {
      timeout: pollTimeoutSeconds,
      allowed_updates: ['message'],
    };
    if (lastId !== null && Number.isSafeInteger(lastId)) {
      reqBody.offset = lastId + 1;
    }

    const res = await client.call('getUpdates', reqBody, { signal });
    if (!res.ok) {
      if (res.kind === 'rate_limit') {
        const retryUntil = persistRateLimit(res.retryAfterSec);
        return {
          ok: false,
          rateLimited: true,
          retryAfterSec: res.retryAfterSec,
          retryUntil,
          fetched: 0,
          replied: 0,
          skipped: 0,
          failed: 0,
          error: res.error,
        };
      }
      return {
        ok: false,
        fetched: 0,
        replied: 0,
        skipped: 0,
        failed: 0,
        error: res.error,
      };
    }

    const updates = Array.isArray(res.result)
      ? [...res.result].sort((a, b) => Number(a?.update_id ?? 0) - Number(b?.update_id ?? 0))
      : [];

    let replied = 0;
    let skipped = 0;
    let failed = 0;
    let rateLimited = false;
    let retryUntil = null;

    for (const update of updates) {
      const outcome = await handleUpdate(update, { signal });
      if (outcome.action === 'start_replied') {
        replied += 1;
      } else if (outcome.action === 'ignored' || outcome.action === 'duplicate_skipped') {
        skipped += 1;
      } else if (outcome.action === 'failed_permanent') {
        failed += 1;
      } else if (outcome.action === 'rate_limited') {
        rateLimited = true;
        retryUntil = outcome.retryUntil;
        break;
      } else {
        // Transient error: stop batch before advancing offset past failed update
        failed += 1;
        break;
      }
    }

    return {
      ok: !rateLimited && failed === 0,
      rateLimited,
      retryUntil,
      fetched: updates.length,
      replied,
      skipped,
      failed,
    };
  }

  function runReminderMaintenance(nowMs) {
    const leaseCutoffIso = new Date(nowMs - claimLeaseMs).toISOString();
    let reclaimed = 0;
    let expired = 0;

    db.exec('BEGIN IMMEDIATE');
    try {
      // 1. Cancel any scheduled reminder whose booking is no longer confirmed
      sql(`
        UPDATE reminders
        SET status = 'cancelled', claimed_at = NULL, next_attempt_at = NULL
        WHERE status = 'scheduled'
          AND booking_id IN (SELECT id FROM bookings WHERE status != 'confirmed')
      `).run();

      // 2. Recover stale 'sending' leases left behind by a previous process crash/restart
      const staleSending = sql(`
        SELECT r.id, r.attempts, b.status AS booking_status
        FROM reminders r
        INNER JOIN bookings b ON b.id = r.booking_id
        WHERE r.status = 'sending'
          AND (r.claimed_at IS NULL OR r.claimed_at <= ?)
      `).all(leaseCutoffIso);

      for (const row of staleSending) {
        if (row.booking_status !== 'confirmed') {
          sql("UPDATE reminders SET status = 'cancelled', claimed_at = NULL, next_attempt_at = NULL WHERE id = ? AND status = 'sending'").run(row.id);
        } else if (row.attempts >= maxAttempts) {
          sql("UPDATE reminders SET status = 'failed', claimed_at = NULL, next_attempt_at = NULL, last_error = ? WHERE id = ? AND status = 'sending'")
            .run('Claim lease expired after max attempts', row.id);
        } else {
          sql("UPDATE reminders SET status = 'scheduled', claimed_at = NULL, last_error = ? WHERE id = ? AND status = 'sending'")
            .run('Recovered stale sending lease after restart', row.id);
          reclaimed += 1;
        }
      }

      // 3. Expire unsent reminders whose visit time has already passed
      const scheduledRows = sql(`
        SELECT r.id, b.service_date, b.slot_time
        FROM reminders r
        INNER JOIN bookings b ON b.id = r.booking_id
        WHERE r.status = 'scheduled' AND b.status = 'confirmed'
      `).all();

      for (const row of scheduledRows) {
        const visitMs = Date.parse(`${row.service_date}T${row.slot_time}:00.000Z`);
        if (Number.isFinite(visitMs) && visitMs <= nowMs) {
          sql("UPDATE reminders SET status = 'expired', claimed_at = NULL, next_attempt_at = NULL WHERE id = ? AND status = 'scheduled'").run(row.id);
          expired += 1;
        }
      }

      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }

    return { reclaimed, expired };
  }

  function claimNextDueReminder(nowMs) {
    const nowIso = new Date(nowMs).toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      const candidate = sql(`
        SELECT r.id, r.booking_id, r.send_before, r.scheduled_text, r.due_at, r.attempts,
               b.telegram_user_id, b.service_date, b.slot_time
        FROM reminders r
        INNER JOIN bookings b ON b.id = r.booking_id
        WHERE r.status = 'scheduled'
          AND b.status = 'confirmed'
          AND b.telegram_user_id IS NOT NULL
          AND LENGTH(b.telegram_user_id) BETWEEN 1 AND 16
          AND b.telegram_user_id GLOB '[1-9]*'
          AND b.telegram_user_id NOT GLOB '*[^0-9]*'
          AND r.due_at IS NOT NULL
          AND r.due_at <= ?
          AND (r.next_attempt_at IS NULL OR r.next_attempt_at <= ?)
        ORDER BY r.due_at ASC, r.id ASC
        LIMIT 1
      `).get(nowIso, nowIso);

      if (!candidate) {
        db.exec('COMMIT');
        return null;
      }

      if (!isValidTelegramUserId(candidate.telegram_user_id)) {
        db.exec('COMMIT');
        return null;
      }

      const upd = sql(`
        UPDATE reminders
        SET status = 'sending', claimed_at = ?, attempts = attempts + 1
        WHERE id = ? AND status = 'scheduled'
      `).run(nowIso, candidate.id);

      db.exec('COMMIT');
      if (upd.changes !== 1) return null;
      return { ...candidate, attempts: candidate.attempts + 1 };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  async function deliverDueReminders({ limit = 20, signal = null } = {}) {
    if (!enabled) {
      return { ok: false, disabled: true, sent: 0, retried: 0, failed: 0, expired: 0, reclaimed: 0, rateLimited: false };
    }

    const startNowMs = nowProvider();
    const { reclaimed, expired } = runReminderMaintenance(startNowMs);

    const activeLimit = getActiveRateLimitUntil();
    if (activeLimit) {
      return {
        ok: true,
        rateLimited: true,
        retryUntil: activeLimit,
        sent: 0,
        retried: 0,
        failed: 0,
        expired,
        reclaimed,
      };
    }

    let sent = 0;
    let retried = 0;
    let failed = 0;
    let rateLimited = false;
    let retryUntil = null;

    for (let i = 0; i < limit; i += 1) {
      if (signal?.aborted) break;
      const nowMs = nowProvider();
      const claimed = claimNextDueReminder(nowMs);
      if (!claimed) break;

      const res = await client.call('sendMessage', {
        chat_id: Number(claimed.telegram_user_id),
        text: claimed.scheduled_text,
      }, { signal });

      const finishNowMs = nowProvider();
      const finishIso = new Date(finishNowMs).toISOString();

      if (res.ok) {
        sql(`
          UPDATE reminders
          SET status = 'sent', sent_at = ?, claimed_at = NULL, next_attempt_at = NULL,
              telegram_message_id = ?, last_error = NULL
          WHERE id = ?
        `).run(finishIso, res.result?.message_id ?? null, claimed.id);
        sent += 1;
        continue;
      }

      if (res.kind === 'rate_limit') {
        retryUntil = persistRateLimit(res.retryAfterSec);
        sql(`
          UPDATE reminders
          SET status = 'scheduled', claimed_at = NULL, next_attempt_at = ?, last_error = ?
          WHERE id = ? AND status = 'sending'
        `).run(retryUntil, res.error, claimed.id);
        retried += 1;
        rateLimited = true;
        break;
      }

      if (res.kind === 'client_error') {
        sql(`
          UPDATE reminders
          SET status = 'failed', claimed_at = NULL, next_attempt_at = NULL, last_error = ?
          WHERE id = ? AND status = 'sending'
        `).run(res.error, claimed.id);
        failed += 1;
        continue;
      }

      // Transient network / 5xx / 401 errors
      if (res.kind !== 'unauthorized' && claimed.attempts >= maxAttempts) {
        sql(`
          UPDATE reminders
          SET status = 'failed', claimed_at = NULL, next_attempt_at = NULL, last_error = ?
          WHERE id = ? AND status = 'sending'
        `).run(res.error, claimed.id);
        failed += 1;
      } else {
        const delayMs = Math.min(backoffMaxMs, backoffBaseMs * (2 ** Math.max(0, claimed.attempts - 1)));
        const nextAttemptIso = new Date(finishNowMs + delayMs).toISOString();
        sql(`
          UPDATE reminders
          SET status = 'scheduled', claimed_at = NULL, next_attempt_at = ?, last_error = ?
          WHERE id = ? AND status = 'sending'
        `).run(nextAttemptIso, res.error, claimed.id);
        retried += 1;
        if (res.kind === 'unauthorized' || res.kind === 'aborted') break;
      }
    }

    return {
      ok: !rateLimited && failed === 0,
      rateLimited,
      retryUntil,
      sent,
      retried,
      failed,
      expired,
      reclaimed,
    };
  }

  async function runCycle({ signal = null, reminderLimit = 20 } = {}) {
    if (!enabled) {
      return { ok: false, disabled: true };
    }
    const poll = await pollOnce({ signal });
    const reminders = await deliverDueReminders({ limit: reminderLimit, signal });
    return { ok: poll.ok && reminders.ok, poll, reminders };
  }

  let running = false;
  let loopController = null;
  let loopPromise = null;

  function start() {
    if (!enabled) {
      throw new Error(
        'Telegram Bot API transport is disabled by default. Set TELEGRAM_BOT_ENABLED=1 (or enabled: true) to opt in.',
      );
    }
    if (running) return { running: true };

    running = true;
    loopController = new AbortController();
    const { signal } = loopController;

    loopPromise = (async () => {
      while (!signal.aborted) {
        try {
          await runCycle({ signal });
        } catch (err) {
          logger?.error?.('Telegram bot cycle error:', sanitizeBotError(err?.message || String(err), botToken));
        }
        if (signal.aborted) break;
        await sleepAbortable(pollIntervalMs, signal);
      }
      running = false;
    })();

    return { running: true };
  }

  async function stop() {
    if (loopController) {
      loopController.abort();
    }
    if (loopPromise) {
      try {
        await loopPromise;
      } catch {}
    }
    running = false;
    loopController = null;
    loopPromise = null;
  }

  async function close() {
    await stop();
    if (ownsDb && db) {
      try { db.close(); } catch {}
    }
  }

  return {
    db,
    enabled,
    miniAppUrl,
    isEnabled: () => enabled,
    isRunning: () => running,
    handleUpdate,
    pollOnce,
    deliverDueReminders,
    runCycle,
    start,
    stop,
    close,
  };
}

const isMainModule = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  const envMode = String(process.env.APP_MODE ?? 'telegram').trim().toLowerCase();
  const enabled = parseBooleanFlag(process.env.TELEGRAM_BOT_ENABLED);

  if (!enabled) {
    console.log(
      'Telegram Bot API adapter is disabled by default. Set APP_MODE=telegram TELEGRAM_BOT_ENABLED=1 TELEGRAM_BOT_TOKEN=... TELEGRAM_MINIAPP_URL=https://... to opt in.',
    );
    process.exit(0);
  }

  if (envMode !== 'telegram') {
    console.error(`Refusing to start Telegram Bot API adapter with APP_MODE="${envMode}". Expected APP_MODE=telegram.`);
    process.exit(1);
  }

  let adapter;
  try {
    adapter = createTelegramBotAdapter({ appMode: envMode, enabled: true });
    adapter.start();
    console.log(`Telegram Bot API opt-in worker started (single-process long polling, Mini App: ${adapter.miniAppUrl})`);
  } catch (err) {
    console.error('Failed to start Telegram Bot API worker:', sanitizeBotError(err?.message || String(err), process.env.TELEGRAM_BOT_TOKEN));
    process.exit(1);
  }

  const shutdown = async () => {
    await adapter.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
