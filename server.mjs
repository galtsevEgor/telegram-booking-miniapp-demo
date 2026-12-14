import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT_DIR = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(ROOT_DIR, 'public');
const DATA_DIR = join(ROOT_DIR, 'data');
mkdirSync(DATA_DIR, { recursive: true });

const PORT = Number(process.env.PORT || 8795);
const HOST = process.env.HOST || '127.0.0.1';
const DB_PATH = join(DATA_DIR, 'demo.sqlite');

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS bookings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    service_date TEXT NOT NULL,
    slot_time TEXT NOT NULL,
    service TEXT NOT NULL,
    client_name TEXT NOT NULL,
    telegram_handle TEXT NOT NULL,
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
    status TEXT NOT NULL DEFAULT 'scheduled'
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

const SLOTS = ['10:00', '12:00', '14:00', '16:00', '18:00'];
const SERVICES = ['Диагностика системы', 'Обслуживание узла', 'Установка оборудования', 'Настройка датчиков'];
const CLIENTS = [
  { name: 'Анна Лескова', handle: '@anna_leskova' },
  { name: 'Илья Соколов', handle: '@ilya_sokolov' },
  { name: 'Мария Орлова', handle: '@maria_orlova' },
  { name: 'Олег Белов', handle: '@oleg_belov' },
];
const EXECUTORS = ['Мастер Андрей', 'Мастер Олег'];
const RU_MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

function buildDateOptions() {
  const base = new Date();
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

const sql = q => db.prepare(q);

function addEvent(kind, message) {
  const now = new Date().toISOString().slice(11, 19);
  sql('INSERT INTO events(time, kind, message) VALUES(?,?,?)').run(now, kind, message);
}

function createBookingTx({ serviceDate, slotTime, service, clientName, handle }) {
  const nowIso = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const info = sql(`
      INSERT INTO bookings(service_date, slot_time, service, client_name, telegram_handle, status, created_at)
      VALUES(?,?,?,?,?,'confirmed',?)
    `).run(serviceDate, slotTime, service, clientName, handle, nowIso);
    const bookingId = Number(info.lastInsertRowid);
    sql('INSERT INTO reminders(booking_id, send_before, scheduled_text, status) VALUES(?,?,?,?)')
      .run(bookingId, 'За 24 ч', `Напоминание для ${clientName} (${handle}): ${service} ${serviceDate} в ${slotTime}`, 'scheduled');
    sql('INSERT INTO reminders(booking_id, send_before, scheduled_text, status) VALUES(?,?,?,?)')
      .run(bookingId, 'За 2 ч', `Скоро визит (${slotTime}): ${service} · ${handle}`, 'scheduled');
    addEvent('booking', `Бронь №${bookingId} подтверждена: ${serviceDate} ${slotTime} · ${clientName} (${handle})`);
    db.exec('COMMIT');
    return { ok: true, status: 201, booking: sql('SELECT * FROM bookings WHERE id=?').get(bookingId) };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    if (String(err?.message || '').includes('UNIQUE')) {
      addEvent('conflict', `HTTP 409: слот ${serviceDate} ${slotTime} уже занят (UNIQUE индекс блокировал ${clientName})`);
      return { ok: false, status: 409, error: 'Слот уже занят другим клиентом (UNIQUE индекс)' };
    }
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
  const dates = buildDateOptions();
  const d1 = dates[0].date;
  createBookingTx({ serviceDate: d1, slotTime: '12:00', service: SERVICES[1], clientName: CLIENTS[0].name, handle: CLIENTS[0].handle });
  createBookingTx({ serviceDate: d1, slotTime: '18:00', service: SERVICES[2], clientName: CLIENTS[1].name, handle: CLIENTS[1].handle });

  const nowIso = new Date().toISOString();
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

const existingBookingsCount = sql('SELECT COUNT(*) AS cnt FROM bookings').get().cnt;
const existingTicketsCount = sql('SELECT COUNT(*) AS cnt FROM tickets').get().cnt;
if (existingBookingsCount === 0 && existingTicketsCount === 0) {
  seedDemoData(true);
}

function getState() {
  const dates = buildDateOptions();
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
      freeSlots: totalSlots - activeCount,
      activeBookings: activeCount,
      totalTickets: sql('SELECT COUNT(*) AS cnt FROM tickets').get().cnt,
      scheduledReminders: sql("SELECT COUNT(*) AS cnt FROM reminders WHERE status='scheduled'").get().cnt,
    },
  };
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
  });
  res.end(JSON.stringify(data));
}

function sendStatic(res, filePath, contentType) {
  const buf = readFileSync(filePath);
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
  });
  res.end(buf);
}

async function readJsonBody(req) {
  let raw = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 8192) throw new Error('Body too large');
  }
  return raw ? JSON.parse(raw) : {};
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${HOST}:${PORT}`);
    const pathname = url.pathname;

    if (req.method === 'GET' && pathname === '/') return sendStatic(res, join(PUBLIC_DIR, 'index.html'), 'text/html; charset=utf-8');
    if (req.method === 'GET' && pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (req.method === 'GET' && pathname === '/app.js') return sendStatic(res, join(PUBLIC_DIR, 'app.js'), 'application/javascript; charset=utf-8');
    if (req.method === 'GET' && pathname === '/style.css') return sendStatic(res, join(PUBLIC_DIR, 'style.css'), 'text/css; charset=utf-8');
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
      const clientName = String(b.clientName || '').trim();
      const handle = String(b.telegramHandle || '').trim();
      if (!serviceDate || !SLOTS.includes(slotTime) || !service || !clientName || !handle) {
        return sendJson(res, 400, { ok: false, error: 'Неверные параметры бронирования' });
      }
      const resTx = createBookingTx({ serviceDate, slotTime, service, clientName, handle });
      return sendJson(res, resTx.status, resTx);
    }

    if (req.method === 'POST' && pathname === '/api/race-demo') {
      const b = await readJsonBody(req);
      const dates = buildDateOptions();
      const serviceDate = String(b.serviceDate || dates[0].date);
      const slotTime = String(b.slotTime || '14:00');
      const service = String(b.service || SERVICES[0]);
      const baseUrl = `http://${HOST}:${PORT}/api/bookings`;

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
      const bookingId = Number(rescheduleMatch[1]);
      const b = await readJsonBody(req);
      const targetDate = String(b.serviceDate || '').trim();
      const targetSlot = String(b.slotTime || '').trim();
      if (!targetDate || !SLOTS.includes(targetSlot)) {
        return sendJson(res, 400, { ok: false, error: 'Неверная дата или слот для переноса' });
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        const old = sql('SELECT * FROM bookings WHERE id=?').get(bookingId);
        if (!old || old.status !== 'confirmed') {
          db.exec('ROLLBACK');
          return sendJson(res, 404, { ok: false, error: 'Активная бронь не найдена' });
        }
        sql("UPDATE bookings SET status='cancelled' WHERE id=?").run(bookingId);
        sql("UPDATE reminders SET status='cancelled' WHERE booking_id=?").run(bookingId);
        const nowIso = new Date().toISOString();
        const ins = sql(`
          INSERT INTO bookings(service_date, slot_time, service, client_name, telegram_handle, status, created_at)
          VALUES(?,?,?,?,?,'confirmed',?)
        `).run(targetDate, targetSlot, old.service, old.client_name, old.telegram_handle, nowIso);
        const newId = Number(ins.lastInsertRowid);
        sql('INSERT INTO reminders(booking_id, send_before, scheduled_text, status) VALUES(?,?,?,?)')
          .run(newId, 'За 24 ч', `Перенос: ${old.client_name} (${old.telegram_handle}) -> ${targetDate} ${targetSlot}`, 'scheduled');
        sql('INSERT INTO reminders(booking_id, send_before, scheduled_text, status) VALUES(?,?,?,?)')
          .run(newId, 'За 2 ч', `Скоро визит (${targetSlot}): ${old.service} · ${old.telegram_handle}`, 'scheduled');
        addEvent('reschedule', `Перенос №${bookingId} -> №${newId}: ${old.slot_time} освобождён, занят ${targetDate} ${targetSlot}`);
        db.exec('COMMIT');
        return sendJson(res, 200, { ok: true, booking: sql('SELECT * FROM bookings WHERE id=?').get(newId) });
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        if (String(err?.message || '').includes('UNIQUE')) {
          addEvent('conflict', `HTTP 409 при переносе №${bookingId}: слот ${targetDate} ${targetSlot} уже занят`);
          return sendJson(res, 409, { ok: false, error: 'Целевой слот уже занят другим клиентом' });
        }
        throw err;
      }
    }

    const cancelMatch = pathname.match(/^\/api\/bookings\/(\d+)\/cancel$/);
    if (req.method === 'POST' && cancelMatch) {
      const bookingId = Number(cancelMatch[1]);
      const old = sql('SELECT * FROM bookings WHERE id=?').get(bookingId);
      if (!old || old.status !== 'confirmed') {
        return sendJson(res, 404, { ok: false, error: 'Активная бронь не найдена' });
      }
      sql("UPDATE bookings SET status='cancelled' WHERE id=?").run(bookingId);
      sql("UPDATE reminders SET status='cancelled' WHERE booking_id=?").run(bookingId);
      addEvent('cancel', `Бронь №${bookingId} отменена: слот ${old.service_date} ${old.slot_time} свободен`);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/tickets') {
      const b = await readJsonBody(req);
      const clientName = String(b.clientName || CLIENTS[0].name).trim();
      const handle = String(b.telegramHandle || CLIENTS[0].handle).trim();
      const address = String(b.address || 'ул. Садовая, 9, кв. 12').trim();
      const description = String(b.description || 'Мигает индикатор контроллера после отключения света').trim();
      const photoKind = String(b.photoKind || 'panel').trim();
      const nextNum = 101 + sql('SELECT COUNT(*) AS cnt FROM tickets').get().cnt;
      const code = `REQ-${nextNum}`;
      const info = sql(`
        INSERT INTO tickets(code, client_name, telegram_handle, address, description, photo_svg, status, created_at)
        VALUES(?,?,?,?,?,?,'new',?)
      `).run(code, clientName, handle, address, description, makePhotoSvg(photoKind), new Date().toISOString());
      const ticketId = Number(info.lastInsertRowid);
      addEvent('ticket', `Заявка ${code} от ${clientName} (${handle}) с фото отправлена в чат диспетчера`);
      return sendJson(res, 201, { ok: true, ticket: sql('SELECT * FROM tickets WHERE id=?').get(ticketId) });
    }

    const claimMatch = pathname.match(/^\/api\/tickets\/(\d+)\/claim$/);
    if (req.method === 'POST' && claimMatch) {
      const ticketId = Number(claimMatch[1]);
      const b = await readJsonBody(req);
      const dispatcher = String(b.dispatcher || 'Диспетчер Светлана').trim();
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
      const ticketId = Number(assignMatch[1]);
      const b = await readJsonBody(req);
      const executor = String(b.executor || EXECUTORS[0]).trim();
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
      const ticketId = Number(completeMatch[1]);
      const existing = sql('SELECT * FROM tickets WHERE id=?').get(ticketId);
      if (!existing) return sendJson(res, 404, { ok: false, error: 'Заявка не найдена' });
      sql("UPDATE tickets SET status='done' WHERE id=?").run(ticketId);
      addEvent('dispatcher', `Заявка ${existing.code} отмечена выполненной`);
      return sendJson(res, 200, { ok: true, ticket: sql('SELECT * FROM tickets WHERE id=?').get(ticketId) });
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    console.error('Server error:', err);
    sendJson(res, 500, { ok: false, error: 'Internal server error' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Telegram demo stand listening on http://${HOST}:${PORT}`);
});
