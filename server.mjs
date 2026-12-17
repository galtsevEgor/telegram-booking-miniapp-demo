import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_MAX_AGE_SECONDS,
  extractInitDataFromRequest,
  parseMaxAgeSeconds,
  validateTelegramInitData,
} from './telegram-auth.mjs';

const ROOT_DIR = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(ROOT_DIR, 'public');
const DEFAULT_DATA_DIR = join(ROOT_DIR, 'data');

export const SLOTS = ['10:00', '12:00', '14:00', '16:00', '18:00'];
export const SERVICES = ['Диагностика системы', 'Обслуживание узла', 'Установка оборудования', 'Настройка датчиков'];
const CLIENTS = [
  { name: 'Анна Лескова', handle: '@anna_leskova' },
  { name: 'Илья Соколов', handle: '@ilya_sokolov' },
  { name: 'Мария Орлова', handle: '@maria_orlova' },
  { name: 'Олег Белов', handle: '@oleg_belov' },
];
const EXECUTORS = ['Мастер Андрей', 'Мастер Олег'];
const RU_MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const DATE_ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const CSP_FRAME_ANCESTORS_RE = /^('none'|'self'|https:\/\/[a-z0-9.-]+)(\s+('self'|https:\/\/[a-z0-9.-]+))*$/i;
const MAX_JSON_BODY_BYTES = 8192;

const TELEGRAM_LIMITATIONS = [
  'Stateless initData verification remains valid until auth_date + TTL; add server sessions or replay nonces for stricter single-use tokens.',
  'server.mjs makes no outbound Telegram Bot API calls; optional /start and reminder delivery live in the separate opt-in telegram-bot.mjs worker (disabled by default, at-least-once delivery).',
  'Dispatcher/admin ticket operations and global state are intentionally disabled in telegram mode until operator RBAC is added.',
  'Local HTTP server only; production Telegram Mini Apps require an HTTPS reverse proxy and explicit frame-ancestors policy.',
];

function computeReminderDueAt(serviceDate, slotTime, sendBefore) {
  const visitMs = Date.parse(`${serviceDate}T${slotTime}:00.000Z`);
  if (!Number.isFinite(visitMs)) return null;
  const hoursMatch = String(sendBefore || '').match(/(\d+)\s*ч/i);
  const hoursBefore = hoursMatch ? Number(hoursMatch[1]) : 0;
  return new Date(visitMs - hoursBefore * 3600000).toISOString();
}

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function isLoopbackHost(host) {
  const normalized = String(host || '').trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1' || normalized === '[::1]';
}

function buildDateOptions(nowMs = Date.now()) {
  const base = new Date(nowMs);
  return [1, 2].map((offset, idx) => {
    const d = new Date(base.getTime() + offset * 86400000);
    const iso = d.toISOString().slice(0, 10);
    const dayPrefix = idx === 0 ? 'Завтра' : 'Послезавтра';
    const label = `${dayPrefix} · ${d.getUTCDate()} ${RU_MONTHS[d.getUTCMonth()]}`;
    return { date: iso, label };
  });
}

function makePhotoSvg(kind) {
  let shapes = '';
  let caption = '';
  if (kind === 'pipe') {
    caption = 'Фото клиента · узел под мойкой';
    shapes = `
      <rect x="28" y="42" width="184" height="14" rx="4" fill="#355C6B"/>
      <rect x="108" y="42" width="24" height="66" rx="4" fill="#194C3F"/>
      <circle cx="120" cy="64" r="14" fill="#E7EFE8" stroke="#C94D2F" stroke-width="3"/>
      <path d="M120 82 Q127 95 120 101 Q113 95 120 82 Z" fill="#1B82C5"/>
    `;
  } else if (kind === 'socket') {
    caption = 'Фото клиента · розетка на кухне';
    shapes = `
      <rect x="68" y="24" width="104" height="82" rx="14" fill="#FFFFFF" stroke="#43544F" stroke-width="3"/>
      <circle cx="120" cy="65" r="24" fill="#F1F6F5" stroke="#194C3F" stroke-width="2.5"/>
      <circle cx="110" cy="65" r="4" fill="#162521"/>
      <circle cx="130" cy="65" r="4" fill="#162521"/>
      <path d="M148 34 L162 24 L154 42 L168 38" stroke="#C94D2F" stroke-width="3" fill="none" stroke-linecap="round"/>
    `;
  } else {
    caption = 'Фото клиента · проверка блока';
    shapes = `
      <rect x="52" y="24" width="136" height="80" rx="8" fill="#103943" stroke="#71E7C5" stroke-width="2"/>
      <rect x="68" y="40" width="60" height="28" rx="4" fill="#E7EFE8"/>
      <circle cx="158" cy="48" r="8" fill="#C97A10"/>
      <circle cx="158" cy="74" r="8" fill="#71E7C5"/>
    `;
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="126" viewBox="0 0 240 126">
    <rect width="240" height="126" rx="10" fill="#E7EFE8"/>
    ${shapes}
    <text x="120" y="118" font-family="Segoe UI, sans-serif" font-size="11" font-weight="600" fill="#194C3F" text-anchor="middle">${caption}</text>
  </svg>`;
  return 'data:image/svg+xml;base64,' + Buffer.from(svg, 'utf8').toString('base64');
}

function parsePositiveIntId(raw) {
  const num = Number(raw);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function projectClientBooking(row) {
  if (!row) return null;
  return {
    id: row.id,
    service_date: row.service_date,
    slot_time: row.slot_time,
    service: row.service,
    client_name: row.client_name,
    telegram_handle: row.telegram_handle,
    status: row.status,
    created_at: row.created_at,
  };
}

async function readJsonBody(req) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    totalBytes += buf.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 8192 bytes');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'Malformed JSON request body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'INVALID_JSON', 'Request body must be a JSON object');
  }
  return parsed;
}

export function createDemoServer(options = {}) {
  const mode = String(options.mode ?? process.env.APP_MODE ?? 'demo').trim().toLowerCase();
  if (mode !== 'demo' && mode !== 'telegram') {
    throw new Error(`Unsupported APP_MODE "${mode}". Expected "demo" or "telegram".`);
  }

  const host = String(options.host ?? process.env.HOST ?? '127.0.0.1').trim();
  const port = options.port !== undefined ? Number(options.port) : Number(process.env.PORT ?? 8795);
  const allowInsecureRemoteDemo = Boolean(
    options.allowInsecureRemoteDemo ?? process.env.ALLOW_INSECURE_REMOTE_DEMO === '1',
  );
  const telegramBotToken = mode === 'telegram'
    ? String(options.telegramBotToken ?? process.env.TELEGRAM_BOT_TOKEN ?? '').trim()
    : '';
  const initDataMaxAgeSeconds = parseMaxAgeSeconds(
    options.initDataMaxAgeSeconds ?? process.env.TELEGRAM_INIT_DATA_MAX_AGE_SEC,
    DEFAULT_MAX_AGE_SECONDS,
  );
  const nowProvider = typeof options.nowProvider === 'function' ? options.nowProvider : () => Date.now();

  if (mode === 'telegram' && !telegramBotToken) {
    throw new Error('APP_MODE=telegram requires TELEGRAM_BOT_TOKEN to be configured (fail-closed).');
  }
  if (mode === 'demo' && !isLoopbackHost(host) && !allowInsecureRemoteDemo) {
    throw new Error(
      `Refusing to bind unauthenticated demo/admin routes to non-loopback host "${host}". ` +
      'Use HOST=127.0.0.1, switch to APP_MODE=telegram, or explicitly set ALLOW_INSECURE_REMOTE_DEMO=1.',
    );
  }

  const rawFrameAncestors = String(options.frameAncestors ?? process.env.TELEGRAM_FRAME_ANCESTORS ?? "'none'").trim();
  const frameAncestors = mode === 'telegram' && CSP_FRAME_ANCESTORS_RE.test(rawFrameAncestors)
    ? rawFrameAncestors
    : "'none'";

  const dbPath = options.dbPath ?? process.env.DB_PATH ?? join(DEFAULT_DATA_DIR, mode === 'telegram' ? 'telegram.sqlite' : 'demo.sqlite');
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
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
    CREATE TABLE IF NOT EXISTS tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT UNIQUE NOT NULL,
      client_name TEXT NOT NULL,
      telegram_handle TEXT NOT NULL,
      address TEXT NOT NULL,
      description TEXT NOT NULL,
      photo_svg TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'new',
      dispatcher TEXT,
      executor TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      time TEXT NOT NULL,
      kind TEXT NOT NULL,
      message TEXT NOT NULL
    );
  `);

  // Safe schema migration for pre-existing demo.sqlite / telegram.sqlite files
  const bookingColumns = db.prepare('PRAGMA table_info(bookings)').all();
  if (!bookingColumns.some(col => col.name === 'telegram_user_id')) {
    db.exec('ALTER TABLE bookings ADD COLUMN telegram_user_id TEXT;');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_bookings_owner ON bookings(telegram_user_id, status);');

  const reminderColumns = new Set(db.prepare('PRAGMA table_info(reminders)').all().map(col => col.name));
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
    if (!reminderColumns.has(colName)) {
      db.exec(`ALTER TABLE reminders ADD COLUMN ${colName} ${colType};`);
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_reminders_delivery ON reminders(status, due_at, next_attempt_at);');

  const sql = q => db.prepare(q);

  function addEvent(kind, message) {
    const now = new Date(nowProvider()).toISOString().slice(11, 19);
    sql('INSERT INTO events(time, kind, message) VALUES(?,?,?)').run(now, kind, message);
  }

  function isBookableDate(dateStr) {
    if (!DATE_ISO_RE.test(dateStr)) return false;
    return buildDateOptions(nowProvider()).some(d => d.date === dateStr);
  }

  function createBookingTx({ serviceDate, slotTime, service, clientName, handle, telegramUserId = null }) {
    const nowIso = new Date(nowProvider()).toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      const info = sql(`
        INSERT INTO bookings(service_date, slot_time, service, client_name, telegram_handle, telegram_user_id, status, created_at)
        VALUES(?,?,?,?,?,?,'confirmed',?)
      `).run(serviceDate, slotTime, service, clientName, handle, telegramUserId, nowIso);
      const bookingId = Number(info.lastInsertRowid);
      sql('INSERT INTO reminders(booking_id, send_before, scheduled_text, status, due_at) VALUES(?,?,?,?,?)')
        .run(bookingId, 'За 24 ч', `Напоминание для ${clientName} (${handle}): ${service} ${serviceDate} в ${slotTime}`, 'scheduled', computeReminderDueAt(serviceDate, slotTime, 'За 24 ч'));
      sql('INSERT INTO reminders(booking_id, send_before, scheduled_text, status, due_at) VALUES(?,?,?,?,?)')
        .run(bookingId, 'За 2 ч', `Скоро визит (${slotTime}): ${service} · ${handle}`, 'scheduled', computeReminderDueAt(serviceDate, slotTime, 'За 2 ч'));
      addEvent('booking', `Бронь №${bookingId} подтверждена: ${serviceDate} ${slotTime} · ${clientName} (${handle})`);
      db.exec('COMMIT');
      return { ok: true, status: 201, booking: sql('SELECT * FROM bookings WHERE id=?').get(bookingId) };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      if (String(err?.message || '').includes('UNIQUE')) {
        addEvent('conflict', `HTTP 409: слот ${serviceDate} ${slotTime} уже занят (UNIQUE индекс блокировал ${clientName})`);
        return { ok: false, status: 409, code: 'SLOT_ALREADY_TAKEN', error: 'Слот уже занят другим клиентом (UNIQUE индекс)' };
      }
      throw err;
    }
  }

  function rescheduleBookingTx({ bookingId, targetDate, targetSlot, requiredOwnerId = null }) {
    let deniedOwnerAudit = false;
    db.exec('BEGIN IMMEDIATE');
    try {
      const old = sql('SELECT * FROM bookings WHERE id=?').get(bookingId);
      if (!old || old.status !== 'confirmed') {
        db.exec('ROLLBACK');
        return { ok: false, status: 404, code: 'BOOKING_NOT_FOUND', error: 'Активная бронь не найдена' };
      }
      if (requiredOwnerId !== null && old.telegram_user_id !== requiredOwnerId) {
        deniedOwnerAudit = true;
        db.exec('ROLLBACK');
        addEvent('authz_denied', `Отклонён чужой перенос брони №${bookingId} от tg:${requiredOwnerId}`);
        // Return 404 rather than 403 to prevent sequential booking ID enumeration across users
        return { ok: false, status: 404, code: 'BOOKING_NOT_FOUND', error: 'Активная бронь не найдена' };
      }
      if (old.service_date === targetDate && old.slot_time === targetSlot) {
        db.exec('ROLLBACK');
        return { ok: false, status: 400, code: 'SAME_SLOT', error: 'Целевой слот совпадает с текущим' };
      }

      const upd = requiredOwnerId !== null
        ? sql("UPDATE bookings SET status='cancelled' WHERE id=? AND status='confirmed' AND telegram_user_id=?").run(bookingId, requiredOwnerId)
        : sql("UPDATE bookings SET status='cancelled' WHERE id=? AND status='confirmed'").run(bookingId);
      if (upd.changes !== 1) {
        db.exec('ROLLBACK');
        return { ok: false, status: 404, code: 'BOOKING_NOT_FOUND', error: 'Активная бронь не найдена' };
      }

      sql("UPDATE reminders SET status='cancelled', claimed_at=NULL, next_attempt_at=NULL WHERE booking_id=? AND status NOT IN ('sent', 'cancelled')").run(bookingId);
      const nowIso = new Date(nowProvider()).toISOString();
      const ins = sql(`
        INSERT INTO bookings(service_date, slot_time, service, client_name, telegram_handle, telegram_user_id, status, created_at)
        VALUES(?,?,?,?,?,?,'confirmed',?)
      `).run(targetDate, targetSlot, old.service, old.client_name, old.telegram_handle, old.telegram_user_id, nowIso);
      const newId = Number(ins.lastInsertRowid);
      sql('INSERT INTO reminders(booking_id, send_before, scheduled_text, status, due_at) VALUES(?,?,?,?,?)')
        .run(newId, 'За 24 ч', `Перенос: ${old.client_name} (${old.telegram_handle}) -> ${targetDate} ${targetSlot}`, 'scheduled', computeReminderDueAt(targetDate, targetSlot, 'За 24 ч'));
      sql('INSERT INTO reminders(booking_id, send_before, scheduled_text, status, due_at) VALUES(?,?,?,?,?)')
        .run(newId, 'За 2 ч', `Скоро визит (${targetSlot}): ${old.service} · ${old.telegram_handle}`, 'scheduled', computeReminderDueAt(targetDate, targetSlot, 'За 2 ч'));
      addEvent('reschedule', `Перенос №${bookingId} -> №${newId}: ${old.slot_time} освобождён, занят ${targetDate} ${targetSlot}`);
      db.exec('COMMIT');
      return { ok: true, status: 200, booking: sql('SELECT * FROM bookings WHERE id=?').get(newId) };
    } catch (err) {
      if (!deniedOwnerAudit) {
        try { db.exec('ROLLBACK'); } catch {}
      }
      if (String(err?.message || '').includes('UNIQUE')) {
        addEvent('conflict', `HTTP 409 при переносе №${bookingId}: слот ${targetDate} ${targetSlot} уже занят`);
        return { ok: false, status: 409, code: 'SLOT_ALREADY_TAKEN', error: 'Целевой слот уже занят другим клиентом' };
      }
      throw err;
    }
  }

  function cancelBookingTx({ bookingId, requiredOwnerId = null }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const old = sql('SELECT * FROM bookings WHERE id=?').get(bookingId);
      if (!old || old.status !== 'confirmed') {
        db.exec('ROLLBACK');
        return { ok: false, status: 404, code: 'BOOKING_NOT_FOUND', error: 'Активная бронь не найдена' };
      }
      if (requiredOwnerId !== null && old.telegram_user_id !== requiredOwnerId) {
        db.exec('ROLLBACK');
        addEvent('authz_denied', `Отклонена чужая отмена брони №${bookingId} от tg:${requiredOwnerId}`);
        return { ok: false, status: 404, code: 'BOOKING_NOT_FOUND', error: 'Активная бронь не найдена' };
      }

      const upd = requiredOwnerId !== null
        ? sql("UPDATE bookings SET status='cancelled' WHERE id=? AND status='confirmed' AND telegram_user_id=?").run(bookingId, requiredOwnerId)
        : sql("UPDATE bookings SET status='cancelled' WHERE id=? AND status='confirmed'").run(bookingId);
      if (upd.changes !== 1) {
        db.exec('ROLLBACK');
        return { ok: false, status: 404, code: 'BOOKING_NOT_FOUND', error: 'Активная бронь не найдена' };
      }

      sql("UPDATE reminders SET status='cancelled', claimed_at=NULL, next_attempt_at=NULL WHERE booking_id=? AND status NOT IN ('sent', 'cancelled')").run(bookingId);
      addEvent('cancel', `Бронь №${bookingId} отменена: слот ${old.service_date} ${old.slot_time} свободен`);
      db.exec('COMMIT');
      return { ok: true, status: 200 };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  function seedDemoData(seed = true) {
    db.exec('DELETE FROM reminders; DELETE FROM bookings; DELETE FROM tickets; DELETE FROM events;');
    db.exec("DELETE FROM sqlite_sequence WHERE name IN ('bookings','reminders','tickets','events');");
    if (!seed) {
      addEvent('reset', 'База стенда очищена (пустое состояние для автотеста)');
      return;
    }
    const dates = buildDateOptions(nowProvider());
    const d1 = dates[0].date;
    createBookingTx({ serviceDate: d1, slotTime: '12:00', service: SERVICES[1], clientName: CLIENTS[0].name, handle: CLIENTS[0].handle });
    createBookingTx({ serviceDate: d1, slotTime: '18:00', service: SERVICES[2], clientName: CLIENTS[1].name, handle: CLIENTS[1].handle });

    const nowIso = new Date(nowProvider()).toISOString();
    sql(`INSERT INTO tickets(code, client_name, telegram_handle, address, description, photo_svg, status, dispatcher, executor, created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run('REQ-101', 'Ольга Белова', '@olga_belova', 'ул. Лесная, 14, оф. 205',
        'Протекает узел учёта под мойкой, приложила фото', makePhotoSvg('pipe'),
        'assigned', 'Диспетчер Светлана', 'Мастер Андрей', nowIso);
    sql(`INSERT INTO tickets(code, client_name, telegram_handle, address, description, photo_svg, status, dispatcher, executor, created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run('REQ-102', 'Дмитрий Титов', '@dmitry_titov', 'пр. Мира, 82, кв. 19',
        'Искрит розетка на кухне при включении чайника', makePhotoSvg('socket'),
        'new', null, null, nowIso);
    addEvent('seed', 'Стартовое состояние загружено: 2 активные брони, 4 напоминания, 2 заявки диспетчера');
  }

  const seedOnEmpty = options.seedOnEmpty ?? (mode === 'demo');
  if (seedOnEmpty) {
    const existingBookingsCount = sql('SELECT COUNT(*) AS cnt FROM bookings').get().cnt;
    const existingTicketsCount = sql('SELECT COUNT(*) AS cnt FROM tickets').get().cnt;
    if (existingBookingsCount === 0 && existingTicketsCount === 0) {
      seedDemoData(true);
    }
  }

  function getState() {
    const dates = buildDateOptions(nowProvider());
    const bookings = sql('SELECT * FROM bookings ORDER BY id DESC').all();
    const activeCount = bookings.filter(b => b.status === 'confirmed').length;
    const totalSlots = dates.length * SLOTS.length;
    return {
      dates,
      slots: SLOTS,
      services: SERVICES,
      clients: CLIENTS,
      executors: EXECUTORS,
      bookings,
      reminders: sql('SELECT * FROM reminders ORDER BY id DESC').all(),
      tickets: sql('SELECT * FROM tickets ORDER BY id DESC').all(),
      events: sql('SELECT * FROM events ORDER BY id DESC LIMIT 40').all(),
      stats: {
        freeSlots: Math.max(0, totalSlots - activeCount),
        activeBookings: activeCount,
        totalTickets: sql('SELECT COUNT(*) AS cnt FROM tickets').get().cnt,
        scheduledReminders: sql("SELECT COUNT(*) AS cnt FROM reminders WHERE status='scheduled'").get().cnt,
      },
    };
  }

  function getTelegramSlotsForUser(telegramUserId) {
    const dates = buildDateOptions(nowProvider());
    const dateSet = new Set(dates.map(d => d.date));
    const confirmedRows = sql("SELECT id, service_date, slot_time, telegram_user_id FROM bookings WHERE status='confirmed'").all();
    const occupiedMap = new Map();
    for (const row of confirmedRows) {
      if (dateSet.has(row.service_date)) {
        occupiedMap.set(`${row.service_date}|${row.slot_time}`, row);
      }
    }

    const availability = {};
    let freeSlots = 0;
    for (const d of dates) {
      availability[d.date] = SLOTS.map(slotTime => {
        const hit = occupiedMap.get(`${d.date}|${slotTime}`);
        if (!hit) {
          freeSlots += 1;
          return { slotTime, status: 'free', bookingId: null };
        }
        if (hit.telegram_user_id === telegramUserId) {
          return { slotTime, status: 'mine', bookingId: hit.id };
        }
        return { slotTime, status: 'busy', bookingId: null };
      });
    }

    return {
      ok: true,
      dates,
      slots: SLOTS,
      services: SERVICES,
      availability,
      stats: { freeSlots },
    };
  }

  function getTelegramBookingsForUser(telegramUserId) {
    const bookings = sql('SELECT * FROM bookings WHERE telegram_user_id=? ORDER BY id DESC')
      .all(telegramUserId)
      .map(projectClientBooking);
    const reminders = sql(`
      SELECT r.id, r.booking_id, r.send_before, r.scheduled_text, r.status, r.due_at, r.sent_at
      FROM reminders r
      INNER JOIN bookings b ON b.id = r.booking_id
      WHERE b.telegram_user_id = ?
      ORDER BY r.id DESC
    `).all(telegramUserId);
    return {
      ok: true,
      bookings,
      reminders,
    };
  }

  function baseHeaders(contentType) {
    return {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': `default-src 'self'; script-src 'self'${mode === 'telegram' ? ' https://telegram.org/js/telegram-web-app.js' : ''}; img-src 'self' data:; base-uri 'none'; frame-ancestors ${frameAncestors}`,
    };
  }

  function sendJson(res, status, data) {
    res.writeHead(status, baseHeaders('application/json; charset=utf-8'));
    res.end(JSON.stringify(data));
  }

  function sendStatic(res, filePath, contentType) {
    let buf = readFileSync(filePath);
    if (mode === 'telegram' && contentType.startsWith('text/html')) {
      buf = buf.toString('utf8').replace(
        '<!-- telegram-sdk -->',
        '<script src="https://telegram.org/js/telegram-web-app.js?65"></script>',
      );
    }
    res.writeHead(200, baseHeaders(contentType));
    res.end(buf);
  }

  function requireDemoMode(res) {
    if (mode !== 'demo') {
      sendJson(res, 403, {
        ok: false,
        code: 'DEMO_ROUTE_DISABLED',
        error: 'Demo and unauthenticated dispatcher/admin routes are disabled in telegram mode',
      });
      return false;
    }
    return true;
  }

  function requireTelegramAuth(req, res) {
    if (!telegramBotToken) {
      sendJson(res, 503, {
        ok: false,
        code: 'TELEGRAM_AUTH_NOT_CONFIGURED',
        error: 'Telegram Mini App authentication is not enabled on this server',
      });
      return null;
    }
    const rawInitData = extractInitDataFromRequest(req);
    const result = validateTelegramInitData(rawInitData, telegramBotToken, {
      nowMs: nowProvider(),
      maxAgeSeconds: initDataMaxAgeSeconds,
    });
    if (!result.ok) {
      sendJson(res, 401, {
        ok: false,
        code: result.code,
        error: result.error,
      });
      return null;
    }
    return result;
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${host}:${port || 80}`);
      const pathname = url.pathname;

      // Static & non-sensitive health/config endpoints
      if (req.method === 'GET' && pathname === '/') return sendStatic(res, join(PUBLIC_DIR, 'index.html'), 'text/html; charset=utf-8');
      if (req.method === 'GET' && pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
      if (req.method === 'GET' && pathname === '/app.js') return sendStatic(res, join(PUBLIC_DIR, 'app.js'), 'application/javascript; charset=utf-8');
      if (req.method === 'GET' && pathname === '/style.css') return sendStatic(res, join(PUBLIC_DIR, 'style.css'), 'text/css; charset=utf-8');
      if (req.method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, { ok: true, mode });
      }
      if (req.method === 'GET' && pathname === '/api/config') {
        return sendJson(res, 200, {
          ok: true,
          mode,
          demoRoutesEnabled: mode === 'demo',
          telegramAuthEnabled: Boolean(telegramBotToken),
          initDataMaxAgeSeconds,
          limitations: TELEGRAM_LIMITATIONS,
        });
      }

      // =====================================================================
      // Optional Real Telegram Mini App Boundary (/api/tg/*)
      // Requires server-side verified signed initData on every request.
      // Strictly scopes all reads and mutations to verified telegram_user_id.
      // =====================================================================
      if (pathname === '/api/tg' || pathname.startsWith('/api/tg/')) {
        const auth = requireTelegramAuth(req, res);
        if (!auth) return;

        if (req.method === 'GET' && pathname === '/api/tg/me') {
          return sendJson(res, 200, {
            ok: true,
            mode,
            identity: auth.identity,
            authDate: auth.authDate,
            expiresAt: auth.expiresAt,
            capabilities: {
              ownBookings: true,
              slotAvailability: true,
              dispatcherAdmin: false,
            },
            limitations: TELEGRAM_LIMITATIONS,
          });
        }

        if (req.method === 'GET' && pathname === '/api/tg/slots') {
          return sendJson(res, 200, getTelegramSlotsForUser(auth.identity.telegramUserId));
        }

        if (req.method === 'GET' && pathname === '/api/tg/bookings') {
          return sendJson(res, 200, getTelegramBookingsForUser(auth.identity.telegramUserId));
        }

        if (req.method === 'POST' && pathname === '/api/tg/bookings') {
          const b = await readJsonBody(req);
          const serviceDate = String(b.serviceDate || '').trim();
          const slotTime = String(b.slotTime || '').trim();
          const service = String(b.service || '').trim();
          if (!isBookableDate(serviceDate) || !SLOTS.includes(slotTime) || !SERVICES.includes(service)) {
            return sendJson(res, 400, {
              ok: false,
              code: 'INVALID_BOOKING_PARAMS',
              error: 'Неверная дата, слот или услуга бронирования',
            });
          }
          // Client identity is derived exclusively from verified Telegram initData
          const resTx = createBookingTx({
            serviceDate,
            slotTime,
            service,
            clientName: auth.identity.displayName,
            handle: auth.identity.telegramHandle,
            telegramUserId: auth.identity.telegramUserId,
          });
          if (!resTx.ok) return sendJson(res, resTx.status, resTx);
          return sendJson(res, 201, { ok: true, booking: projectClientBooking(resTx.booking) });
        }

        const tgRescheduleMatch = pathname.match(/^\/api\/tg\/bookings\/(\d+)\/reschedule$/);
        if (req.method === 'POST' && tgRescheduleMatch) {
          const bookingId = parsePositiveIntId(tgRescheduleMatch[1]);
          if (!bookingId) {
            return sendJson(res, 400, { ok: false, code: 'INVALID_BOOKING_ID', error: 'Некорректный ID брони' });
          }
          const b = await readJsonBody(req);
          const targetDate = String(b.serviceDate || '').trim();
          const targetSlot = String(b.slotTime || '').trim();
          if (!isBookableDate(targetDate) || !SLOTS.includes(targetSlot)) {
            return sendJson(res, 400, {
              ok: false,
              code: 'INVALID_RESCHEDULE_PARAMS',
              error: 'Неверная дата или слот для переноса',
            });
          }
          const resTx = rescheduleBookingTx({
            bookingId,
            targetDate,
            targetSlot,
            requiredOwnerId: auth.identity.telegramUserId,
          });
          if (!resTx.ok) return sendJson(res, resTx.status, resTx);
          return sendJson(res, 200, { ok: true, booking: projectClientBooking(resTx.booking) });
        }

        const tgCancelMatch = pathname.match(/^\/api\/tg\/bookings\/(\d+)\/cancel$/);
        if (req.method === 'POST' && tgCancelMatch) {
          const bookingId = parsePositiveIntId(tgCancelMatch[1]);
          if (!bookingId) {
            return sendJson(res, 400, { ok: false, code: 'INVALID_BOOKING_ID', error: 'Некорректный ID брони' });
          }
          const resTx = cancelBookingTx({
            bookingId,
            requiredOwnerId: auth.identity.telegramUserId,
          });
          return sendJson(res, resTx.status, resTx);
        }

        return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: 'Not found' });
      }

      // =====================================================================
      // Local Demo & Dispatcher Stand Routes (/api/*)
      // Blocked in APP_MODE=telegram; loopback-only in APP_MODE=demo.
      // =====================================================================
      if (pathname.startsWith('/api/')) {
        if (!requireDemoMode(res)) return;
      }

      if (req.method === 'GET' && pathname === '/api/state') return sendJson(res, 200, getState());

      if (req.method === 'POST' && pathname === '/api/reset') {
        const body = await readJsonBody(req);
        const seed = body.seed === undefined ? true : Boolean(body.seed);
        seedDemoData(seed);
        return sendJson(res, 200, { ok: true, state: getState() });
      }

      if (req.method === 'POST' && pathname === '/api/bookings') {
        const b = await readJsonBody(req);
        const serviceDate = String(b.serviceDate || '').trim();
        const slotTime = String(b.slotTime || '').trim();
        const service = String(b.service || '').trim();
        const clientName = String(b.clientName || '').trim().slice(0, 80);
        const handle = String(b.telegramHandle || '').trim().slice(0, 64);
        if (!isBookableDate(serviceDate) || !SLOTS.includes(slotTime) || !SERVICES.includes(service) || !clientName || !handle) {
          return sendJson(res, 400, { ok: false, error: 'Неверные параметры бронирования' });
        }
        const resTx = createBookingTx({ serviceDate, slotTime, service, clientName, handle });
        return sendJson(res, resTx.status, resTx);
      }

      if (req.method === 'POST' && pathname === '/api/race-demo') {
        const b = await readJsonBody(req);
        const dates = buildDateOptions(nowProvider());
        const serviceDate = String(b.serviceDate || dates[0].date).trim();
        const slotTime = String(b.slotTime || '14:00').trim();
        const service = String(b.service || SERVICES[0]).trim();
        if (!isBookableDate(serviceDate) || !SLOTS.includes(slotTime) || !SERVICES.includes(service)) {
          return sendJson(res, 400, { ok: false, error: 'Неверные параметры для теста гонки' });
        }
        const addr = server.address();
        const boundPort = typeof addr === 'object' && addr ? addr.port : port;
        const loopbackHost = host === '::1' || host === '[::1]' ? '[::1]' : '127.0.0.1';
        const baseUrl = `http://${loopbackHost}:${boundPort}/api/bookings`;

        const [r1, r2] = await Promise.all([
          fetch(baseUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ serviceDate, slotTime, service, clientName: CLIENTS[2].name, telegramHandle: CLIENTS[2].handle }),
          }).then(async r => ({ status: r.status, body: await r.json() })),
          fetch(baseUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ serviceDate, slotTime, service, clientName: CLIENTS[3].name, telegramHandle: CLIENTS[3].handle }),
          }).then(async r => ({ status: r.status, body: await r.json() })),
        ]);

        return sendJson(res, 200, { ok: true, slot: `${serviceDate} ${slotTime}`, first: r1, second: r2, state: getState() });
      }

      const rescheduleMatch = pathname.match(/^\/api\/bookings\/(\d+)\/reschedule$/);
      if (req.method === 'POST' && rescheduleMatch) {
        const bookingId = parsePositiveIntId(rescheduleMatch[1]);
        if (!bookingId) return sendJson(res, 400, { ok: false, error: 'Некорректный ID брони' });
        const b = await readJsonBody(req);
        const targetDate = String(b.serviceDate || '').trim();
        const targetSlot = String(b.slotTime || '').trim();
        if (!isBookableDate(targetDate) || !SLOTS.includes(targetSlot)) {
          return sendJson(res, 400, { ok: false, error: 'Неверная дата или слот для переноса' });
        }
        const resTx = rescheduleBookingTx({ bookingId, targetDate, targetSlot });
        return sendJson(res, resTx.status, resTx);
      }

      const cancelMatch = pathname.match(/^\/api\/bookings\/(\d+)\/cancel$/);
      if (req.method === 'POST' && cancelMatch) {
        const bookingId = parsePositiveIntId(cancelMatch[1]);
        if (!bookingId) return sendJson(res, 400, { ok: false, error: 'Некорректный ID брони' });
        const resTx = cancelBookingTx({ bookingId });
        return sendJson(res, resTx.status, resTx);
      }

      if (req.method === 'POST' && pathname === '/api/tickets') {
        const b = await readJsonBody(req);
        const clientName = String(b.clientName || CLIENTS[0].name).trim().slice(0, 80);
        const handle = String(b.telegramHandle || CLIENTS[0].handle).trim().slice(0, 64);
        const address = String(b.address || 'ул. Садовая, 9, кв. 12').trim().slice(0, 160);
        const description = String(b.description || 'Мигает индикатор контроллера после отключения света').trim().slice(0, 500);
        const photoKind = String(b.photoKind || 'panel').trim();

        db.exec('BEGIN IMMEDIATE');
        let ticketId;
        let code;
        try {
          const maxId = Number(sql('SELECT COALESCE(MAX(id), 0) AS maxId FROM tickets').get().maxId);
          code = `REQ-${101 + maxId}`;
          const info = sql(`
            INSERT INTO tickets(code, client_name, telegram_handle, address, description, photo_svg, status, created_at)
            VALUES(?,?,?,?,?,?,'new',?)
          `).run(code, clientName, handle, address, description, makePhotoSvg(photoKind), new Date(nowProvider()).toISOString());
          ticketId = Number(info.lastInsertRowid);
          addEvent('ticket', `Заявка ${code} от ${clientName} (${handle}) с фото отправлена в чат диспетчера`);
          db.exec('COMMIT');
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch {}
          throw err;
        }
        return sendJson(res, 201, { ok: true, ticket: sql('SELECT * FROM tickets WHERE id=?').get(ticketId) });
      }

      const claimMatch = pathname.match(/^\/api\/tickets\/(\d+)\/claim$/);
      if (req.method === 'POST' && claimMatch) {
        const ticketId = parsePositiveIntId(claimMatch[1]);
        if (!ticketId) return sendJson(res, 400, { ok: false, error: 'Некорректный ID заявки' });
        const b = await readJsonBody(req);
        const dispatcher = String(b.dispatcher || 'Диспетчер Светлана').trim().slice(0, 80);
        const existing = sql('SELECT * FROM tickets WHERE id=?').get(ticketId);
        if (!existing) return sendJson(res, 404, { ok: false, error: 'Заявка не найдена' });
        const resUpd = sql("UPDATE tickets SET status='claimed', dispatcher=? WHERE id=? AND status='new'").run(dispatcher, ticketId);
        if (resUpd.changes === 0) {
          return sendJson(res, 409, { ok: false, error: `Заявка ${existing.code} уже взята в работу` });
        }
        addEvent('dispatcher', `${dispatcher} взял заявку ${existing.code} в работу`);
        return sendJson(res, 200, { ok: true, ticket: sql('SELECT * FROM tickets WHERE id=?').get(ticketId) });
      }

      const assignMatch = pathname.match(/^\/api\/tickets\/(\d+)\/assign$/);
      if (req.method === 'POST' && assignMatch) {
        const ticketId = parsePositiveIntId(assignMatch[1]);
        if (!ticketId) return sendJson(res, 400, { ok: false, error: 'Некорректный ID заявки' });
        const b = await readJsonBody(req);
        const executor = String(b.executor || EXECUTORS[0]).trim().slice(0, 80);
        const existing = sql('SELECT * FROM tickets WHERE id=?').get(ticketId);
        if (!existing) return sendJson(res, 404, { ok: false, error: 'Заявка не найдена' });
        if (existing.status === 'done') return sendJson(res, 409, { ok: false, error: 'Заявка уже закрыта' });
        const disp = existing.dispatcher || 'Диспетчер Светлана';
        sql("UPDATE tickets SET status='assigned', dispatcher=?, executor=? WHERE id=?").run(disp, executor, ticketId);
        addEvent('dispatcher', `По заявке ${existing.code} назначен исполнитель: ${executor}`);
        return sendJson(res, 200, { ok: true, ticket: sql('SELECT * FROM tickets WHERE id=?').get(ticketId) });
      }

      const completeMatch = pathname.match(/^\/api\/tickets\/(\d+)\/complete$/);
      if (req.method === 'POST' && completeMatch) {
        const ticketId = parsePositiveIntId(completeMatch[1]);
        if (!ticketId) return sendJson(res, 400, { ok: false, error: 'Некорректный ID заявки' });
        const existing = sql('SELECT * FROM tickets WHERE id=?').get(ticketId);
        if (!existing) return sendJson(res, 404, { ok: false, error: 'Заявка не найдена' });
        sql("UPDATE tickets SET status='done' WHERE id=?").run(ticketId);
        addEvent('dispatcher', `Заявка ${existing.code} отмечена выполненной`);
        return sendJson(res, 200, { ok: true, ticket: sql('SELECT * FROM tickets WHERE id=?').get(ticketId) });
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      if (err instanceof HttpError) {
        return sendJson(res, err.status, { ok: false, code: err.code, error: err.message });
      }
      console.error('Server error:', err);
      sendJson(res, 500, { ok: false, error: 'Internal server error' });
    }
  });

  function start() {
    return new Promise((resolveStart, rejectStart) => {
      server.once('error', rejectStart);
      server.listen(port, host, () => {
        server.off('error', rejectStart);
        const addr = server.address();
        resolveStart({
          host,
          port: typeof addr === 'object' && addr ? addr.port : port,
          mode,
        });
      });
    });
  }

  function close() {
    if (!server.listening) {
      try { db.close(); } catch {}
      return Promise.resolve();
    }
    return new Promise((resolveClose, rejectClose) => {
      server.close(err => {
        try { db.close(); } catch {}
        if (err) rejectClose(err);
        else resolveClose();
      });
    });
  }

  return { server, db, mode, start, close };
}

const isMainModule = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  const instance = createDemoServer();
  instance.start().then(({ host, port, mode }) => {
    console.log(`Telegram booking server (${mode} mode) listening on http://${host}:${port}`);
  }).catch(err => {
    console.error('Failed to start server:', err.message);
    process.exit(1);
  });
}
