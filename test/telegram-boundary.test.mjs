import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  buildSignedInitData,
  extractInitDataFromRequest,
  parseMaxAgeSeconds,
  validateTelegramInitData,
} from '../telegram-auth.mjs';
import { createDemoServer, SERVICES } from '../server.mjs';

// Synthetic offline-only fixture token (never a real Telegram credential)
const FIXTURE_BOT_TOKEN = '000000000:OFFLINE_UNIT_TEST_FIXTURE_ONLY_NO_TELEGRAM';

const USER_A = { id: 100001, first_name: 'Анна', last_name: 'Лескова', username: 'anna_leskova' };
const USER_B = { id: 200002, first_name: 'Олег', last_name: 'Белов', username: 'oleg_belov' };
const USER_NO_HANDLE = { id: 300003, first_name: '  Мария\n\t', last_name: 'Орлова\x07' };

function makeTempDbPath() {
  const dir = mkdtempSync(join(tmpdir(), 'tg-booking-test-'));
  return { dir, dbPath: join(dir, 'test.sqlite') };
}

async function httpJson(baseUrl, path, { method = 'GET', body = undefined, rawBody = undefined, headers = {} } = {}) {
  const reqHeaders = { ...headers };
  let payload;
  if (rawBody !== undefined) {
    reqHeaders['Content-Type'] = reqHeaders['Content-Type'] || 'application/json';
    payload = rawBody;
  } else if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const resp = await fetch(`${baseUrl}${path}`, { method, headers: reqHeaders, body: payload });
  const data = await resp.json();
  return { status: resp.status, data, headers: resp.headers };
}

describe('telegram-auth.mjs unit tests', () => {
  const fixedNowMs = 1_760_000_000_000;
  const fixedNowSec = Math.floor(fixedNowMs / 1000);

  it('accepts valid signed initData with username and extra Telegram fields', () => {
    const raw = buildSignedInitData({
      user: USER_A,
      authDate: fixedNowSec - 30,
      queryId: 'AAHdF6IQAAAAAN0XohDhrOrc',
      extra: { chat_instance: '-1234567890', chat_type: 'private', start_param: 'slot_booking' },
    }, FIXTURE_BOT_TOKEN);

    const res = validateTelegramInitData(raw, FIXTURE_BOT_TOKEN, { nowMs: fixedNowMs, maxAgeSeconds: 300 });
    assert.equal(res.ok, true);
    assert.equal(res.identity.telegramUserId, '100001');
    assert.equal(res.identity.displayName, 'Анна Лескова');
    assert.equal(res.identity.telegramHandle, '@anna_leskova');
    assert.equal(res.identity.hasUsername, true);
    assert.equal(res.authDate, fixedNowSec - 30);
    assert.equal(res.expiresAt, fixedNowSec - 30 + 300);
  });

  it('sanitizes control characters and falls back to tg:<id> when username is absent', () => {
    const raw = buildSignedInitData({ user: USER_NO_HANDLE, authDate: fixedNowSec }, FIXTURE_BOT_TOKEN);
    const res = validateTelegramInitData(raw, FIXTURE_BOT_TOKEN, { nowMs: fixedNowMs });
    assert.equal(res.ok, true);
    assert.equal(res.identity.displayName, 'Мария Орлова');
    assert.equal(res.identity.telegramHandle, 'tg:300003');
    assert.equal(res.identity.hasUsername, false);
  });

  it('rejects tampered payload, tampered auth_date, and wrong bot token', () => {
    const raw = buildSignedInitData({ user: USER_A, authDate: fixedNowSec }, FIXTURE_BOT_TOKEN);

    const tamperedUser = raw.replace('100001', '100002');
    const rUser = validateTelegramInitData(tamperedUser, FIXTURE_BOT_TOKEN, { nowMs: fixedNowMs });
    assert.equal(rUser.ok, false);
    assert.equal(rUser.code, 'INVALID_SIGNATURE');

    const tamperedDate = raw.replace(String(fixedNowSec), String(fixedNowSec + 1));
    const rDate = validateTelegramInitData(tamperedDate, FIXTURE_BOT_TOKEN, { nowMs: fixedNowMs });
    assert.equal(rDate.ok, false);
    assert.equal(rDate.code, 'INVALID_SIGNATURE');

    const rWrongToken = validateTelegramInitData(raw, '999999999:OTHER_TOKEN', { nowMs: fixedNowMs });
    assert.equal(rWrongToken.ok, false);
    assert.equal(rWrongToken.code, 'INVALID_SIGNATURE');
  });

  it('rejects duplicate parameters (parameter pollution), bad hash format, and oversized payloads', () => {
    const raw = buildSignedInitData({ user: USER_A, authDate: fixedNowSec }, FIXTURE_BOT_TOKEN);
    const dup = `${raw}&user=${encodeURIComponent(JSON.stringify(USER_B))}`;
    assert.equal(validateTelegramInitData(dup, FIXTURE_BOT_TOKEN, { nowMs: fixedNowMs }).code, 'DUPLICATE_PARAM');

    const badHash = raw.replace(/hash=[0-9a-f]{64}/, 'hash=not-a-valid-hex');
    assert.equal(validateTelegramInitData(badHash, FIXTURE_BOT_TOKEN, { nowMs: fixedNowMs }).code, 'INVALID_HASH_FORMAT');

    const oversized = 'a'.repeat(5000);
    assert.equal(validateTelegramInitData(oversized, FIXTURE_BOT_TOKEN, { nowMs: fixedNowMs }).code, 'INIT_DATA_TOO_LARGE');
  });

  it('enforces auth_date expiry and future clock-skew bounds', () => {
    const exactBoundary = buildSignedInitData({ user: USER_A, authDate: fixedNowSec - 300 }, FIXTURE_BOT_TOKEN);
    assert.equal(validateTelegramInitData(exactBoundary, FIXTURE_BOT_TOKEN, { nowMs: fixedNowMs, maxAgeSeconds: 300 }).ok, true);

    const expired = buildSignedInitData({ user: USER_A, authDate: fixedNowSec - 301 }, FIXTURE_BOT_TOKEN);
    const rExp = validateTelegramInitData(expired, FIXTURE_BOT_TOKEN, { nowMs: fixedNowMs, maxAgeSeconds: 300 });
    assert.equal(rExp.ok, false);
    assert.equal(rExp.code, 'INIT_DATA_EXPIRED');

    const future = buildSignedInitData({ user: USER_A, authDate: fixedNowSec + 60 }, FIXTURE_BOT_TOKEN);
    const rFut = validateTelegramInitData(future, FIXTURE_BOT_TOKEN, { nowMs: fixedNowMs, maxFutureSkewSeconds: 30 });
    assert.equal(rFut.ok, false);
    assert.equal(rFut.code, 'INIT_DATA_FROM_FUTURE');
  });

  it('rejects bot accounts, invalid user JSON, missing user, and invalid user ids', () => {
    const botData = buildSignedInitData({ user: { id: 555, is_bot: true, first_name: 'Bot' }, authDate: fixedNowSec }, FIXTURE_BOT_TOKEN);
    assert.equal(validateTelegramInitData(botData, FIXTURE_BOT_TOKEN, { nowMs: fixedNowMs }).code, 'BOT_USER_NOT_ALLOWED');

    const badJson = buildSignedInitData({ user: '{not-json', authDate: fixedNowSec }, FIXTURE_BOT_TOKEN);
    assert.equal(validateTelegramInitData(badJson, FIXTURE_BOT_TOKEN, { nowMs: fixedNowMs }).code, 'INVALID_USER_JSON');

    const missingUser = buildSignedInitData({ authDate: fixedNowSec, queryId: 'q1' }, FIXTURE_BOT_TOKEN);
    assert.equal(validateTelegramInitData(missingUser, FIXTURE_BOT_TOKEN, { nowMs: fixedNowMs }).code, 'MISSING_USER');

    const badId = buildSignedInitData({ user: { id: -1, first_name: 'Bad' }, authDate: fixedNowSec }, FIXTURE_BOT_TOKEN);
    assert.equal(validateTelegramInitData(badId, FIXTURE_BOT_TOKEN, { nowMs: fixedNowMs }).code, 'INVALID_USER_ID');
  });

  it('extracts initData only from Authorization tma or X-Telegram-Init-Data headers', () => {
    assert.equal(extractInitDataFromRequest({ headers: { authorization: 'tma foo=bar&hash=123' } }), 'foo=bar&hash=123');
    assert.equal(extractInitDataFromRequest({ headers: { 'x-telegram-init-data': 'baz=1' } }), 'baz=1');
    assert.equal(extractInitDataFromRequest({ headers: { authorization: 'Bearer secret' } }), '');
    assert.throws(() => parseMaxAgeSeconds('5'), /TELEGRAM_INIT_DATA_MAX_AGE_SEC/);
  });
});

describe('Server startup security guards & legacy DB migration', () => {
  it('fails closed when APP_MODE=telegram has no TELEGRAM_BOT_TOKEN', () => {
    const { dir, dbPath } = makeTempDbPath();
    try {
      assert.throws(
        () => createDemoServer({ mode: 'telegram', telegramBotToken: '', dbPath, port: 0 }),
        /APP_MODE=telegram requires TELEGRAM_BOT_TOKEN/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses binding unauthenticated demo mode to non-loopback host by default', () => {
    const { dir, dbPath } = makeTempDbPath();
    try {
      assert.throws(
        () => createDemoServer({ mode: 'demo', host: '0.0.0.0', dbPath, port: 0 }),
        /non-loopback host/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns 503 on /api/tg/me in demo mode when TELEGRAM_BOT_TOKEN is unset', async () => {
    const { dir, dbPath } = makeTempDbPath();
    const srv = createDemoServer({ mode: 'demo', host: '127.0.0.1', port: 0, dbPath, telegramBotToken: '' });
    try {
      const { port } = await srv.start();
      const res = await httpJson(`http://127.0.0.1:${port}`, '/api/tg/me');
      assert.equal(res.status, 503);
      assert.equal(res.data.code, 'TELEGRAM_AUTH_NOT_CONFIGURED');
    } finally {
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const mode of ['demo', 'telegram']) {
    it('isolates SDK and token use in ' + mode + ' mode', async () => {
      const { dir, dbPath } = makeTempDbPath();
      const srv = createDemoServer({ mode, host: '127.0.0.1', port: 0, dbPath, telegramBotToken: FIXTURE_BOT_TOKEN });
      try {
        const { port } = await srv.start();
        const base = 'http://127.0.0.1:' + port;
        const page = await fetch(base);
        const html = await page.text();
        const telegram = mode === 'telegram';
        assert.equal(html.includes('https://telegram.org/js/telegram-web-app.js'), telegram);
        assert.equal(page.headers.get('content-security-policy').includes('telegram.org'), telegram);
        assert.ok(!html.includes(FIXTURE_BOT_TOKEN));
        const cfg = await httpJson(base, '/api/config');
        assert.equal(cfg.data.telegramAuthEnabled, telegram);
        if (!telegram) assert.equal((await httpJson(base, '/api/tg/me')).status, 503);
      } finally {
        await srv.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it('safely migrates a pre-existing bookings table missing telegram_user_id', async () => {
    const { dir, dbPath } = makeTempDbPath();
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE bookings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        service_date TEXT NOT NULL,
        slot_time TEXT NOT NULL,
        service TEXT NOT NULL,
        client_name TEXT NOT NULL,
        telegram_handle TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'confirmed',
        created_at TEXT NOT NULL
      );
      INSERT INTO bookings(service_date, slot_time, service, client_name, telegram_handle, status, created_at)
      VALUES('2026-12-18', '12:00', 'Диагностика системы', 'Legacy User', '@legacy', 'confirmed', '2026-12-17T00:00:00.000Z');
    `);
    legacyDb.close();

    const srv = createDemoServer({ mode: 'demo', host: '127.0.0.1', port: 0, dbPath, seedOnEmpty: false });
    try {
      const cols = srv.db.prepare('PRAGMA table_info(bookings)').all();
      assert.equal(cols.some(c => c.name === 'telegram_user_id'), true);
      const count = srv.db.prepare('SELECT COUNT(*) AS cnt FROM bookings').get().cnt;
      assert.equal(count, 1);
    } finally {
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Telegram Mini App boundary HTTP integration (APP_MODE=telegram)', () => {
  let dir;
  let srv;
  let baseUrl;
  let currentNowMs;

  function authHeaders(user, { ageSec = 0, token = FIXTURE_BOT_TOKEN, headerMode = 'authorization' } = {}) {
    const authDate = Math.floor(currentNowMs / 1000) - ageSec;
    const raw = buildSignedInitData({ user, authDate, queryId: `q-${user.id}` }, token);
    return headerMode === 'x-header'
      ? { 'X-Telegram-Init-Data': raw }
      : { Authorization: `tma ${raw}` };
  }

  beforeEach(async () => {
    currentNowMs = Date.now();
    const tmp = makeTempDbPath();
    dir = tmp.dir;
    srv = createDemoServer({
      mode: 'telegram',
      host: '127.0.0.1',
      port: 0,
      dbPath: tmp.dbPath,
      telegramBotToken: FIXTURE_BOT_TOKEN,
      initDataMaxAgeSeconds: 120,
      nowProvider: () => currentNowMs,
    });
    const { port } = await srv.start();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('blocks all demo and unauthenticated dispatcher/admin routes with 403', async () => {
    const validHeaders = authHeaders(USER_A);

    const cfg = await httpJson(baseUrl, '/api/config');
    assert.equal(cfg.status, 200);
    assert.equal(cfg.data.mode, 'telegram');
    assert.equal(cfg.data.demoRoutesEnabled, false);
    assert.equal(cfg.data.telegramAuthEnabled, true);

    const blockedRoutes = [
      ['/api/state', 'GET', undefined],
      ['/api/reset', 'POST', { seed: true }],
      ['/api/race-demo', 'POST', {}],
      ['/api/bookings', 'POST', {}],
      ['/api/tickets', 'POST', {}],
      ['/api/tickets/1/claim', 'POST', { dispatcher: 'Evil' }],
    ];
    for (const [path, method, body] of blockedRoutes) {
      const res = await httpJson(baseUrl, path, { method, body, headers: validHeaders });
      assert.equal(res.status, 403, `Expected 403 on ${method} ${path}, got ${res.status}`);
      assert.equal(res.data.code, 'DEMO_ROUTE_DISABLED');
    }
  });

  it('rejects missing, query-string-only, tampered, stale, and future initData with 401', async () => {
    const validRaw = buildSignedInitData({ user: USER_A, authDate: Math.floor(currentNowMs / 1000) }, FIXTURE_BOT_TOKEN);

    assert.equal((await httpJson(baseUrl, '/api/tg/me')).status, 401);
    assert.equal((await httpJson(baseUrl, `/api/tg/me?initData=${encodeURIComponent(validRaw)}`)).status, 401);

    const tampered = validRaw.replace('100001', '999999');
    const rTampered = await httpJson(baseUrl, '/api/tg/me', { headers: { Authorization: `tma ${tampered}` } });
    assert.equal(rTampered.status, 401);
    assert.equal(rTampered.data.code, 'INVALID_SIGNATURE');

    const rExpired = await httpJson(baseUrl, '/api/tg/me', { headers: authHeaders(USER_A, { ageSec: 121 }) });
    assert.equal(rExpired.status, 401);
    assert.equal(rExpired.data.code, 'INIT_DATA_EXPIRED');

    const rFuture = await httpJson(baseUrl, '/api/tg/me', { headers: authHeaders(USER_A, { ageSec: -120 }) });
    assert.equal(rFuture.status, 401);
    assert.equal(rFuture.data.code, 'INIT_DATA_FROM_FUTURE');
  });

  it('derives booking identity solely from verified initData and enforces cross-user isolation', async () => {
    const slotsRes = await httpJson(baseUrl, '/api/tg/slots', { headers: authHeaders(USER_A, { headerMode: 'x-header' }) });
    assert.equal(slotsRes.status, 200);
    const date1 = slotsRes.data.dates[0].date;

    // User A sends spoofed identity fields in body; server must ignore them
    const createA = await httpJson(baseUrl, '/api/tg/bookings', {
      method: 'POST',
      headers: authHeaders(USER_A),
      body: {
        serviceDate: date1,
        slotTime: '10:00',
        service: SERVICES[0],
        clientName: 'Spoofed Admin',
        telegramHandle: '@spoofed',
        telegramUserId: '200002',
      },
    });
    assert.equal(createA.status, 201);
    assert.equal(createA.data.booking.client_name, 'Анна Лескова');
    assert.equal(createA.data.booking.telegram_handle, '@anna_leskova');
    const bookingAId = createA.data.booking.id;

    // User B sees 0 own bookings and 0 reminders
    const listB = await httpJson(baseUrl, '/api/tg/bookings', { headers: authHeaders(USER_B) });
    assert.equal(listB.status, 200);
    assert.equal(listB.data.bookings.length, 0);
    assert.equal(listB.data.reminders.length, 0);

    // User B sees 10:00 as 'busy' with NO bookingId and NO PII; User A sees 'mine' with bookingId
    const slotsB = await httpJson(baseUrl, '/api/tg/slots', { headers: authHeaders(USER_B) });
    const slot10B = slotsB.data.availability[date1].find(s => s.slotTime === '10:00');
    assert.deepEqual(slot10B, { slotTime: '10:00', status: 'busy', bookingId: null });

    const slotsA = await httpJson(baseUrl, '/api/tg/slots', { headers: authHeaders(USER_A) });
    const slot10A = slotsA.data.availability[date1].find(s => s.slotTime === '10:00');
    assert.deepEqual(slot10A, { slotTime: '10:00', status: 'mine', bookingId: bookingAId });

    // Cross-user reschedule & cancel by User B must fail (404 anti-enumeration) and leave User A untouched
    const hijackMove = await httpJson(baseUrl, `/api/tg/bookings/${bookingAId}/reschedule`, {
      method: 'POST',
      headers: authHeaders(USER_B),
      body: { serviceDate: date1, slotTime: '16:00' },
    });
    assert.equal(hijackMove.status, 404);

    const hijackCancel = await httpJson(baseUrl, `/api/tg/bookings/${bookingAId}/cancel`, {
      method: 'POST',
      headers: authHeaders(USER_B),
      body: {},
    });
    assert.equal(hijackCancel.status, 404);

    // Verify User A's booking and both scheduled reminders are still intact
    const listA = await httpJson(baseUrl, '/api/tg/bookings', { headers: authHeaders(USER_A) });
    assert.equal(listA.data.bookings.length, 1);
    assert.equal(listA.data.bookings[0].status, 'confirmed');
    assert.equal(listA.data.bookings[0].slot_time, '10:00');
    assert.equal(listA.data.reminders.filter(r => r.status === 'scheduled').length, 2);

    // Own reschedule 10:00 -> 16:00 succeeds and frees 10:00 for User B
    const moveA = await httpJson(baseUrl, `/api/tg/bookings/${bookingAId}/reschedule`, {
      method: 'POST',
      headers: authHeaders(USER_A),
      body: { serviceDate: date1, slotTime: '16:00' },
    });
    assert.equal(moveA.status, 200);
    const movedAId = moveA.data.booking.id;

    const bookBOnFreed10 = await httpJson(baseUrl, '/api/tg/bookings', {
      method: 'POST',
      headers: authHeaders(USER_B),
      body: { serviceDate: date1, slotTime: '10:00', service: SERVICES[1] },
    });
    assert.equal(bookBOnFreed10.status, 201);

    // User A rescheduling onto User B's 10:00 gets 409 and keeps 16:00 confirmed (atomic rollback)
    const conflictMove = await httpJson(baseUrl, `/api/tg/bookings/${movedAId}/reschedule`, {
      method: 'POST',
      headers: authHeaders(USER_A),
      body: { serviceDate: date1, slotTime: '10:00' },
    });
    assert.equal(conflictMove.status, 409);

    // Rescheduling onto own same slot returns 400
    const sameSlotMove = await httpJson(baseUrl, `/api/tg/bookings/${movedAId}/reschedule`, {
      method: 'POST',
      headers: authHeaders(USER_A),
      body: { serviceDate: date1, slotTime: '16:00' },
    });
    assert.equal(sameSlotMove.status, 400);
    assert.equal(sameSlotMove.data.code, 'SAME_SLOT');

    // Own cancel succeeds once and returns 404 on repeat
    const cancel1 = await httpJson(baseUrl, `/api/tg/bookings/${movedAId}/cancel`, {
      method: 'POST',
      headers: authHeaders(USER_A),
      body: {},
    });
    assert.equal(cancel1.status, 200);

    const cancel2 = await httpJson(baseUrl, `/api/tg/bookings/${movedAId}/cancel`, {
      method: 'POST',
      headers: authHeaders(USER_A),
      body: {},
    });
    assert.equal(cancel2.status, 404);
  });

  it('enforces single-slot uniqueness and atomic cancel/reschedule under concurrency', async () => {
    const slotsRes = await httpJson(baseUrl, '/api/tg/slots', { headers: authHeaders(USER_A) });
    const date1 = slotsRes.data.dates[0].date;

    // Two distinct authenticated Telegram users race for 14:00
    const [rA, rB] = await Promise.all([
      httpJson(baseUrl, '/api/tg/bookings', {
        method: 'POST',
        headers: authHeaders(USER_A),
        body: { serviceDate: date1, slotTime: '14:00', service: SERVICES[0] },
      }),
      httpJson(baseUrl, '/api/tg/bookings', {
        method: 'POST',
        headers: authHeaders(USER_B),
        body: { serviceDate: date1, slotTime: '14:00', service: SERVICES[0] },
      }),
    ]);

    const raceStatuses = [rA.status, rB.status].sort((a, b) => a - b);
    assert.deepEqual(raceStatuses, [201, 409]);

    const winnerUser = rA.status === 201 ? USER_A : USER_B;
    const loserUser = rA.status === 201 ? USER_B : USER_A;
    const winnerBookingId = (rA.status === 201 ? rA : rB).data.booking.id;

    // Loser cannot cancel winner's booking
    const loserCancel = await httpJson(baseUrl, `/api/tg/bookings/${winnerBookingId}/cancel`, {
      method: 'POST',
      headers: authHeaders(loserUser),
      body: {},
    });
    assert.equal(loserCancel.status, 404);

    // Concurrent cancel + reschedule by winner on the same booking -> strictly [200, 404]
    const [op1, op2] = await Promise.all([
      httpJson(baseUrl, `/api/tg/bookings/${winnerBookingId}/cancel`, {
        method: 'POST',
        headers: authHeaders(winnerUser),
        body: {},
      }),
      httpJson(baseUrl, `/api/tg/bookings/${winnerBookingId}/reschedule`, {
        method: 'POST',
        headers: authHeaders(winnerUser),
        body: { serviceDate: date1, slotTime: '18:00' },
      }),
    ]);
    assert.deepEqual([op1.status, op2.status].sort((a, b) => a - b), [200, 404]);
  });

  it('returns 400 on malformed JSON / invalid booking params and 413 on oversized bodies', async () => {
    const headers = authHeaders(USER_A);

    const badJson = await httpJson(baseUrl, '/api/tg/bookings', {
      method: 'POST',
      headers,
      rawBody: '{"broken',
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.data.code, 'INVALID_JSON');

    const tooBig = await httpJson(baseUrl, '/api/tg/bookings', {
      method: 'POST',
      headers,
      rawBody: JSON.stringify({ pad: 'x'.repeat(9000) }),
    });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.data.code, 'PAYLOAD_TOO_LARGE');

    const badDate = await httpJson(baseUrl, '/api/tg/bookings', {
      method: 'POST',
      headers,
      body: { serviceDate: '1999-01-01', slotTime: '10:00', service: SERVICES[0] },
    });
    assert.equal(badDate.status, 400);
    assert.equal(badDate.data.code, 'INVALID_BOOKING_PARAMS');
  });
});
