import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildSignedInitData } from '../telegram-auth.mjs';
import { createDemoServer, SERVICES } from '../server.mjs';
import {
  buildStartMessagePayload,
  createTelegramBotAdapter,
  isValidHttpsMiniAppUrl,
  isValidTelegramUserId,
  parseStartCommand,
  sanitizeBotError,
} from '../telegram-bot.mjs';

// Synthetic offline-only fixture credentials (never real Telegram tokens or URLs)
const FIXTURE_BOT_TOKEN = '000000000:OFFLINE_BOT_ADAPTER_TEST_FIXTURE_ONLY';
const FIXTURE_MINIAPP_URL = 'https://booking.example.test/miniapp';

const USER_A = { id: 100001, first_name: 'Анна', last_name: 'Лескова', username: 'anna_leskova' };
const USER_B = { id: 200002, first_name: 'Олег', last_name: 'Белов', username: 'oleg_belov' };

function makeTempDbPath() {
  const dir = mkdtempSync(join(tmpdir(), 'tg-bot-adapter-test-'));
  return { dir, dbPath: join(dir, 'telegram.sqlite') };
}

async function httpJson(baseUrl, path, { method = 'GET', body = undefined, headers = {} } = {}) {
  const reqHeaders = { ...headers };
  let payload;
  if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const resp = await fetch(`${baseUrl}${path}`, { method, headers: reqHeaders, body: payload });
  const data = await resp.json();
  return { status: resp.status, data };
}

function makeMockTransport(handler) {
  const calls = [];
  const transport = async req => {
    calls.push({ apiMethod: req.apiMethod, url: req.url, body: req.body });
    return handler(req, calls.length);
  };
  return { calls, transport };
}

describe('telegram-bot.mjs opt-in guards & helpers', () => {
  it('validates HTTPS Mini App URLs, Telegram user IDs, /start parsing, and token redaction', () => {
    assert.equal(isValidHttpsMiniAppUrl('https://booking.example.test/app'), true);
    assert.equal(isValidHttpsMiniAppUrl('http://booking.example.test/app'), false);
    assert.equal(isValidHttpsMiniAppUrl('javascript:alert(1)'), false);
    assert.equal(isValidHttpsMiniAppUrl('https://user:pass@booking.example.test'), false);
    assert.equal(isValidHttpsMiniAppUrl(''), false);

    assert.equal(isValidTelegramUserId('100001'), true);
    assert.equal(isValidTelegramUserId(200002), true);
    assert.equal(isValidTelegramUserId('0'), false);
    assert.equal(isValidTelegramUserId('-5'), false);
    assert.equal(isValidTelegramUserId('123abc'), false);
    assert.equal(isValidTelegramUserId(null), false);

    assert.deepEqual(parseStartCommand('/start'), { isStart: true, startParam: '' });
    assert.deepEqual(parseStartCommand('/start booking_1'), { isStart: true, startParam: 'booking_1' });
    assert.deepEqual(parseStartCommand('/start@booking_demo_bot promo'), { isStart: true, startParam: 'promo' });
    assert.equal(parseStartCommand('/help').isStart, false);
    assert.equal(parseStartCommand('hello /start').isStart, false);

    const payload = buildStartMessagePayload('100001', FIXTURE_MINIAPP_URL);
    assert.equal(payload.chat_id, 100001);
    assert.equal(payload.reply_markup.inline_keyboard[0][0].web_app.url, FIXTURE_MINIAPP_URL);

    const redacted = sanitizeBotError(
      `Fetch failed https://api.telegram.org/bot${FIXTURE_BOT_TOKEN}/sendMessage`,
      FIXTURE_BOT_TOKEN,
    );
    assert.ok(!redacted.includes(FIXTURE_BOT_TOKEN));
    assert.ok(redacted.includes('[REDACTED]'));
  });

  it('stays disabled by default and never touches HTTP transport unless opted in', async () => {
    const { dir, dbPath } = makeTempDbPath();
    const { calls, transport } = makeMockTransport(() => {
      throw new Error('Transport must never be called when disabled');
    });
    const adapter = createTelegramBotAdapter({ dbPath, transport });
    try {
      assert.equal(adapter.isEnabled(), false);
      assert.throws(() => adapter.start(), /disabled by default/);
      assert.equal((await adapter.pollOnce()).disabled, true);
      assert.equal((await adapter.deliverDueReminders()).disabled, true);
      assert.equal((await adapter.handleUpdate({ update_id: 1 })).disabled, true);
      assert.equal(calls.length, 0);
    } finally {
      await adapter.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when enabled without token, without valid HTTPS URL, or in demo mode', () => {
    const { dir, dbPath } = makeTempDbPath();
    try {
      assert.throws(
        () => createTelegramBotAdapter({ appMode: 'demo', enabled: true, botToken: FIXTURE_BOT_TOKEN, miniAppUrl: FIXTURE_MINIAPP_URL, dbPath }),
        /APP_MODE=demo/,
      );
      assert.throws(
        () => createTelegramBotAdapter({ enabled: true, botToken: '', miniAppUrl: FIXTURE_MINIAPP_URL, dbPath }),
        /TELEGRAM_BOT_TOKEN/,
      );
      assert.throws(
        () => createTelegramBotAdapter({ enabled: true, botToken: FIXTURE_BOT_TOKEN, miniAppUrl: 'http://insecure.example.test', dbPath }),
        /HTTPS TELEGRAM_MINIAPP_URL/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('telegram-bot.mjs /start polling, idempotency & 429 handling', () => {
  let dir;
  let dbPath;
  let nowMs;

  beforeEach(() => {
    const tmp = makeTempDbPath();
    dir = tmp.dir;
    dbPath = tmp.dbPath;
    nowMs = Date.parse('2026-12-17T10:00:00.000Z');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('handles private /start with HTTPS Mini App button, ignores groups/bots, and persists offset across restarts', async () => {
    let pollCount = 0;
    let nextMsgId = 500;
    const { calls, transport } = makeMockTransport(req => {
      if (req.apiMethod === 'getUpdates') {
        pollCount += 1;
        if (pollCount === 1) {
          return {
            status: 200,
            json: {
              ok: true,
              result: [
                {
                  update_id: 10,
                  message: { message_id: 1, from: USER_A, chat: { id: USER_A.id, type: 'private' }, text: '/start' },
                },
                {
                  update_id: 11,
                  message: { message_id: 2, from: USER_B, chat: { id: -999111, type: 'group' }, text: '/start' },
                },
                {
                  update_id: 12,
                  message: { message_id: 3, from: { id: 777, is_bot: true }, chat: { id: 777, type: 'private' }, text: '/start' },
                },
                {
                  update_id: 13,
                  message: { message_id: 4, from: USER_B, chat: { id: USER_B.id, type: 'private' }, text: 'просто текст' },
                },
                {
                  update_id: 14,
                  message: { message_id: 5, from: USER_B, chat: { id: USER_B.id, type: 'private' }, text: '/start@booking_bot ref42' },
                },
              ],
            },
          };
        }
        return { status: 200, json: { ok: true, result: [] } };
      }
      if (req.apiMethod === 'sendMessage') {
        nextMsgId += 1;
        return { status: 200, json: { ok: true, result: { message_id: nextMsgId } } };
      }
      throw new Error(`Unexpected method ${req.apiMethod}`);
    });

    const adapter1 = createTelegramBotAdapter({
      enabled: true,
      botToken: FIXTURE_BOT_TOKEN,
      miniAppUrl: FIXTURE_MINIAPP_URL,
      dbPath,
      transport,
      nowProvider: () => nowMs,
    });

    const res1 = await adapter1.pollOnce();
    assert.equal(res1.ok, true);
    assert.equal(res1.fetched, 5);
    assert.equal(res1.replied, 2);
    assert.equal(res1.skipped, 3);

    const sentMessages = calls.filter(c => c.apiMethod === 'sendMessage');
    assert.equal(sentMessages.length, 2);
    assert.equal(sentMessages[0].body.chat_id, USER_A.id);
    assert.equal(sentMessages[0].body.reply_markup.inline_keyboard[0][0].web_app.url, FIXTURE_MINIAPP_URL);
    assert.equal(sentMessages[1].body.chat_id, USER_B.id);
    assert.equal(sentMessages[1].body.reply_markup.inline_keyboard[0][0].web_app.url, FIXTURE_MINIAPP_URL);
    await adapter1.close();

    // Simulate process restart with a fresh adapter on the same SQLite database
    const adapter2 = createTelegramBotAdapter({
      enabled: true,
      botToken: FIXTURE_BOT_TOKEN,
      miniAppUrl: FIXTURE_MINIAPP_URL,
      dbPath,
      transport,
      nowProvider: () => nowMs,
    });
    try {
      const res2 = await adapter2.pollOnce();
      assert.equal(res2.ok, true);
      const secondPollCall = calls.filter(c => c.apiMethod === 'getUpdates')[1];
      assert.equal(secondPollCall.body.offset, 15);

      // Replaying an already-processed update_id must be skipped without sending a duplicate reply
      const replay = await adapter2.handleUpdate({
        update_id: 10,
        message: { message_id: 1, from: USER_A, chat: { id: USER_A.id, type: 'private' }, text: '/start' },
      });
      assert.equal(replay.action, 'duplicate_skipped');
      assert.equal(calls.filter(c => c.apiMethod === 'sendMessage').length, 2);
    } finally {
      await adapter2.close();
    }
  });

  it('respects 429 retry_after on /start without advancing offset past the failed update', async () => {
    let sendAttempt = 0;
    const { calls, transport } = makeMockTransport(req => {
      if (req.apiMethod === 'getUpdates') {
        return {
          status: 200,
          json: {
            ok: true,
            result: [
              { update_id: 21, message: { message_id: 1, from: USER_A, chat: { id: USER_A.id, type: 'private' }, text: '/start' } },
            ],
          },
        };
      }
      if (req.apiMethod === 'sendMessage') {
        sendAttempt += 1;
        if (sendAttempt === 1) {
          return {
            status: 429,
            json: { ok: false, error_code: 429, description: 'Too Many Requests: retry after 12', parameters: { retry_after: 12 } },
          };
        }
        return { status: 200, json: { ok: true, result: { message_id: 901 } } };
      }
      throw new Error(`Unexpected method ${req.apiMethod}`);
    });

    const adapter = createTelegramBotAdapter({
      enabled: true,
      botToken: FIXTURE_BOT_TOKEN,
      miniAppUrl: FIXTURE_MINIAPP_URL,
      dbPath,
      transport,
      nowProvider: () => nowMs,
    });

    try {
      const first = await adapter.pollOnce();
      assert.equal(first.rateLimited, true);
      assert.equal(first.replied, 0);

      // During cooldown window: zero outbound calls
      const callsBeforeCooldown = calls.length;
      nowMs += 5_000;
      const blocked = await adapter.pollOnce();
      assert.equal(blocked.rateLimited, true);
      assert.equal(calls.length, callsBeforeCooldown);

      // After retry_after elapses: update 21 is retried (offset was NOT advanced past 21) and succeeds
      nowMs += 8_000;
      const retried = await adapter.pollOnce();
      assert.equal(retried.ok, true);
      assert.equal(retried.replied, 1);
    } finally {
      await adapter.close();
    }
  });
});

describe('telegram-bot.mjs reminder delivery, isolation, cancel/reschedule & recovery', () => {
  let dir;
  let dbPath;
  let srv;
  let baseUrl;
  let nowMs;

  function authHeaders(user) {
    const authDate = Math.floor(nowMs / 1000);
    const raw = buildSignedInitData({ user, authDate, queryId: `q-${user.id}` }, FIXTURE_BOT_TOKEN);
    return { Authorization: `tma ${raw}` };
  }

  beforeEach(async () => {
    nowMs = Date.parse('2026-12-17T10:00:00.000Z');
    const tmp = makeTempDbPath();
    dir = tmp.dir;
    dbPath = tmp.dbPath;
    srv = createDemoServer({
      mode: 'telegram',
      host: '127.0.0.1',
      port: 0,
      dbPath,
      telegramBotToken: FIXTURE_BOT_TOKEN,
      nowProvider: () => nowMs,
    });
    const { port } = await srv.start();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('delivers reminders strictly to verified numeric telegram_user_id owners and accounts for cancel and reschedule', async () => {
    const slotsRes = await httpJson(baseUrl, '/api/tg/slots', { headers: authHeaders(USER_A) });
    const date1 = slotsRes.data.dates[0].date; // 2026-12-18

    // User A books 14:00 (will be cancelled), User B books 16:00 (will be rescheduled to 18:00)
    const bookingA = await httpJson(baseUrl, '/api/tg/bookings', {
      method: 'POST',
      headers: authHeaders(USER_A),
      body: { serviceDate: date1, slotTime: '14:00', service: SERVICES[0] },
    });
    assert.equal(bookingA.status, 201);

    const bookingB = await httpJson(baseUrl, '/api/tg/bookings', {
      method: 'POST',
      headers: authHeaders(USER_B),
      body: { serviceDate: date1, slotTime: '16:00', service: SERVICES[1] },
    });
    assert.equal(bookingB.status, 201);

    // Inject unowned demo booking (NULL) and malformed non-numeric owner ('123abc') directly into SQLite
    const nullIns = srv.db.prepare(`
      INSERT INTO bookings(service_date, slot_time, service, client_name, telegram_handle, telegram_user_id, status, created_at)
      VALUES(?,?,?,?,?,NULL,'confirmed',?)
    `).run(date1, '10:00', SERVICES[0], 'Demo Client', '@demo', new Date(nowMs).toISOString());
    srv.db.prepare('INSERT INTO reminders(booking_id, send_before, scheduled_text, status, due_at) VALUES(?,?,?,?,?)')
      .run(Number(nullIns.lastInsertRowid), 'За 24 ч', 'Demo reminder must NEVER be sent', 'scheduled', '2026-12-17T10:00:00.000Z');

    const badIns = srv.db.prepare(`
      INSERT INTO bookings(service_date, slot_time, service, client_name, telegram_handle, telegram_user_id, status, created_at)
      VALUES(?,?,?,?,?,'123abc','confirmed',?)
    `).run(date1, '12:00', SERVICES[0], 'Malformed Owner', '@bad', new Date(nowMs).toISOString());
    srv.db.prepare('INSERT INTO reminders(booking_id, send_before, scheduled_text, status, due_at) VALUES(?,?,?,?,?)')
      .run(Number(badIns.lastInsertRowid), 'За 24 ч', 'Malformed owner reminder must NEVER be sent', 'scheduled', '2026-12-17T10:00:00.000Z');

    // Cancel User A's booking and reschedule User B's booking from 16:00 -> 18:00
    assert.equal((await httpJson(baseUrl, `/api/tg/bookings/${bookingA.data.booking.id}/cancel`, {
      method: 'POST',
      headers: authHeaders(USER_A),
      body: {},
    })).status, 200);

    const movedB = await httpJson(baseUrl, `/api/tg/bookings/${bookingB.data.booking.id}/reschedule`, {
      method: 'POST',
      headers: authHeaders(USER_B),
      body: { serviceDate: date1, slotTime: '18:00' },
    });
    assert.equal(movedB.status, 200);
    const movedBId = movedB.data.booking.id;

    let msgSeq = 100;
    const { calls, transport } = makeMockTransport(req => {
      msgSeq += 1;
      return { status: 200, json: { ok: true, result: { message_id: msgSeq } } };
    });

    const adapter = createTelegramBotAdapter({
      enabled: true,
      botToken: FIXTURE_BOT_TOKEN,
      miniAppUrl: FIXTURE_MINIAPP_URL,
      dbPath,
      transport,
      nowProvider: () => nowMs,
    });

    try {
      // At 2026-12-17T10:00:00Z, User B's 18:00 slot (due 24h before = 2026-12-17T18:00:00Z) is NOT due yet;
      // demo/malformed bookings ARE past due_at but must be completely ignored!
      const early = await adapter.deliverDueReminders();
      assert.equal(early.sent, 0);
      assert.equal(calls.length, 0);

      // Advance to 2026-12-17T18:05:00Z -> only User B's new 18:00 'За 24 ч' reminder is due
      nowMs = Date.parse('2026-12-17T18:05:00.000Z');
      const r24 = await adapter.deliverDueReminders();
      assert.equal(r24.sent, 1);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].body.chat_id, USER_B.id);
      assert.ok(calls[0].body.text.includes('18:00'));

      // Re-running delivery immediately must be idempotent (0 new sends)
      assert.equal((await adapter.deliverDueReminders()).sent, 0);
      assert.equal(calls.length, 1);

      // Advance to 2026-12-18T16:05:00Z -> User B's 'За 2 ч' reminder becomes due
      nowMs = Date.parse('2026-12-18T16:05:00.000Z');
      const r2 = await adapter.deliverDueReminders();
      assert.equal(r2.sent, 1);
      assert.equal(calls.length, 2);
      assert.equal(calls[1].body.chat_id, USER_B.id);
      assert.ok(calls[1].body.text.includes('18:00'));

      // Cancelling User B's booking AFTER both reminders were sent must preserve status='sent'
      assert.equal((await httpJson(baseUrl, `/api/tg/bookings/${movedBId}/cancel`, {
        method: 'POST',
        headers: authHeaders(USER_B),
        body: {},
      })).status, 200);
      const bReminders = srv.db.prepare('SELECT status, telegram_message_id FROM reminders WHERE booking_id = ?').all(movedBId);
      assert.equal(bReminders.every(r => r.status === 'sent' && r.telegram_message_id > 100), true);
    } finally {
      await adapter.close();
    }
  });

  it('handles 429 retry_after across restarts, permanent 403 failures, transient 5xx, and stale-lease recovery', async () => {
    const slotsRes = await httpJson(baseUrl, '/api/tg/slots', { headers: authHeaders(USER_A) });
    const date1 = slotsRes.data.dates[0].date; // 2026-12-18

    // Create bookings for User A (10:00) and User B (12:00)
    const bA = await httpJson(baseUrl, '/api/tg/bookings', {
      method: 'POST',
      headers: authHeaders(USER_A),
      body: { serviceDate: date1, slotTime: '10:00', service: SERVICES[0] },
    });
    const bB = await httpJson(baseUrl, '/api/tg/bookings', {
      method: 'POST',
      headers: authHeaders(USER_B),
      body: { serviceDate: date1, slotTime: '12:00', service: SERVICES[1] },
    });
    assert.equal(bA.status, 201);
    assert.equal(bB.status, 201);

    // Move clock to 2026-12-17T13:00:00Z so both 'За 24 ч' reminders are due (10:00 and 12:00)
    nowMs = Date.parse('2026-12-17T13:00:00.000Z');

    let step = 0;
    const { calls, transport } = makeMockTransport(req => {
      step += 1;
      if (step === 1) {
        // First send hits 429 with retry_after=15 (and intentionally includes token in description to verify redaction)
        return {
          status: 429,
          json: {
            ok: false,
            error_code: 429,
            description: `Too Many Requests on bot${FIXTURE_BOT_TOKEN}`,
            parameters: { retry_after: 15 },
          },
        };
      }
      if (step === 2) {
        // Retry for User A hits transient 500
        return { status: 500, json: { ok: false, error_code: 500, description: 'Internal error' } };
      }
      if (step === 3) {
        // User B permanently blocked the bot (403)
        return { status: 403, json: { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' } };
      }
      // Subsequent retries for User A succeed
      return { status: 200, json: { ok: true, result: { message_id: 700 + step } } };
    });

    const adapter1 = createTelegramBotAdapter({
      enabled: true,
      botToken: FIXTURE_BOT_TOKEN,
      miniAppUrl: FIXTURE_MINIAPP_URL,
      dbPath,
      transport,
      nowProvider: () => nowMs,
      backoffBaseMs: 2_000,
      claimLeaseMs: 30_000,
    });

    // Tick 1: User A hits 429 -> batch pauses immediately (User B is NOT attempted in the same tick)
    const t1 = await adapter1.deliverDueReminders();
    assert.equal(t1.rateLimited, true);
    assert.equal(t1.retried, 1);
    assert.equal(calls.length, 1);

    const remA24 = srv.db.prepare("SELECT status, last_error, next_attempt_at FROM reminders WHERE booking_id = ? AND send_before = 'За 24 ч'")
      .get(bA.data.booking.id);
    assert.equal(remA24.status, 'scheduled');
    assert.ok(!remA24.last_error.includes(FIXTURE_BOT_TOKEN));
    await adapter1.close();

    // Restart adapter while still inside 429 cooldown -> 0 outbound calls
    const adapter2 = createTelegramBotAdapter({
      enabled: true,
      botToken: FIXTURE_BOT_TOKEN,
      miniAppUrl: FIXTURE_MINIAPP_URL,
      dbPath,
      transport,
      nowProvider: () => nowMs,
      backoffBaseMs: 2_000,
      claimLeaseMs: 30_000,
    });

    try {
      nowMs += 10_000;
      const duringCooldown = await adapter2.deliverDueReminders();
      assert.equal(duringCooldown.rateLimited, true);
      assert.equal(calls.length, 1);

      // Advance past 15s cooldown -> step 2 (User A 500 -> backoff 4s), step 3 (User B 403 -> failed)
      nowMs += 6_000;
      const t2 = await adapter2.deliverDueReminders();
      assert.equal(t2.retried, 1);
      assert.equal(t2.failed, 1);

      const remB24 = srv.db.prepare("SELECT status, last_error FROM reminders WHERE booking_id = ? AND send_before = 'За 24 ч'")
        .get(bB.data.booking.id);
      assert.equal(remB24.status, 'failed');
      assert.ok(remB24.last_error.includes('403'));

      // Advance past exponential backoff -> User A succeeds on step 4
      nowMs += 10_000;
      const t3 = await adapter2.deliverDueReminders();
      assert.equal(t3.sent, 1);
      assert.equal(t3.failed, 0);

      // Simulate crash mid-send for User A's 'За 2 ч' reminder: stuck in 'sending' with claimed_at = nowMs
      nowMs = Date.parse('2026-12-18T08:10:00.000Z');
      const remA2Row = srv.db.prepare("SELECT id FROM reminders WHERE booking_id = ? AND send_before = 'За 2 ч'")
        .get(bA.data.booking.id);
      srv.db.prepare("UPDATE reminders SET status = 'sending', claimed_at = ?, attempts = 1 WHERE id = ?")
        .run(new Date(nowMs).toISOString(), remA2Row.id);

      // Before lease expires (30s): not double-claimed
      nowMs += 10_000;
      const beforeLease = await adapter2.deliverDueReminders();
      assert.equal(beforeLease.reclaimed, 0);
      assert.equal(beforeLease.sent, 0);

      // After lease expires: reclaimed and delivered (at-least-once recovery)
      nowMs += 25_000;
      const afterLease = await adapter2.deliverDueReminders();
      assert.equal(afterLease.reclaimed, 1);
      assert.equal(afterLease.sent, 1);

      // Already-sent reminders are never re-sent after another restart
      await adapter2.close();
      const adapter3 = createTelegramBotAdapter({
        enabled: true,
        botToken: FIXTURE_BOT_TOKEN,
        miniAppUrl: FIXTURE_MINIAPP_URL,
        dbPath,
        transport,
        nowProvider: () => nowMs,
      });
      try {
        const afterRestart = await adapter3.deliverDueReminders();
        assert.equal(afterRestart.sent, 0);
      } finally {
        await adapter3.close();
      }
    } finally {
      await adapter2.close();
    }
  });

  it('does not resurrect a reminder cancelled mid-flight and expires past-visit reminders', async () => {
    const slotsRes = await httpJson(baseUrl, '/api/tg/slots', { headers: authHeaders(USER_A) });
    const date1 = slotsRes.data.dates[0].date; // 2026-12-18

    const bA = await httpJson(baseUrl, '/api/tg/bookings', {
      method: 'POST',
      headers: authHeaders(USER_A),
      body: { serviceDate: date1, slotTime: '10:00', service: SERVICES[0] },
    });
    const bookingId = bA.data.booking.id;

    // Transport cancels the booking via API while sendMessage is in-flight, then returns 429
    const { transport } = makeMockTransport(async () => {
      await httpJson(baseUrl, `/api/tg/bookings/${bookingId}/cancel`, {
        method: 'POST',
        headers: authHeaders(USER_A),
        body: {},
      });
      return { status: 429, json: { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 5 } } };
    });

    nowMs = Date.parse('2026-12-17T10:30:00.000Z');
    const adapter = createTelegramBotAdapter({
      enabled: true,
      botToken: FIXTURE_BOT_TOKEN,
      miniAppUrl: FIXTURE_MINIAPP_URL,
      dbPath,
      transport,
      nowProvider: () => nowMs,
    });

    try {
      await adapter.deliverDueReminders();
      const rows = srv.db.prepare('SELECT status FROM reminders WHERE booking_id = ?').all(bookingId);
      assert.equal(rows.every(r => r.status === 'cancelled'), true);

      // Book a new slot and jump past its visit time -> reminders expire instead of sending late
      const bB = await httpJson(baseUrl, '/api/tg/bookings', {
        method: 'POST',
        headers: authHeaders(USER_B),
        body: { serviceDate: date1, slotTime: '14:00', service: SERVICES[0] },
      });
      nowMs = Date.parse('2026-12-19T00:00:00.000Z');
      const expRes = await adapter.deliverDueReminders();
      assert.equal(expRes.sent, 0);
      assert.equal(expRes.expired, 2);
      const bBRows = srv.db.prepare('SELECT status FROM reminders WHERE booking_id = ?').all(bB.data.booking.id);
      assert.equal(bBRows.every(r => r.status === 'expired'), true);
    } finally {
      await adapter.close();
    }
  });

  it('migrates legacy reminders schema, backfills due_at, and supports clean start/stop single-process loop', async () => {
    const legacy = makeTempDbPath();
    const rawDb = new DatabaseSync(legacy.dbPath);
    rawDb.exec(`
      CREATE TABLE bookings (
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
      CREATE TABLE reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        booking_id INTEGER NOT NULL REFERENCES bookings(id),
        send_before TEXT NOT NULL,
        scheduled_text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'scheduled'
      );
      INSERT INTO bookings(service_date, slot_time, service, client_name, telegram_handle, telegram_user_id, status, created_at)
      VALUES('2026-12-18', '12:00', 'Диагностика системы', 'Анна', '@anna', '100001', 'confirmed', '2026-12-17T09:00:00.000Z');
      INSERT INTO reminders(booking_id, send_before, scheduled_text, status)
      VALUES(1, 'За 24 ч', 'Legacy due reminder', 'scheduled');
    `);
    rawDb.close();

    let sentDone;
    const deliveredPromise = new Promise(resolve => { sentDone = resolve; });
    const { calls, transport } = makeMockTransport(req => {
      if (req.apiMethod === 'getUpdates') {
        return { status: 200, json: { ok: true, result: [] } };
      }
      if (req.apiMethod === 'sendMessage') {
        sentDone();
        return { status: 200, json: { ok: true, result: { message_id: 321 } } };
      }
      throw new Error(`Unexpected method ${req.apiMethod}`);
    });

    const adapter = createTelegramBotAdapter({
      enabled: true,
      botToken: FIXTURE_BOT_TOKEN,
      miniAppUrl: FIXTURE_MINIAPP_URL,
      dbPath: legacy.dbPath,
      transport,
      pollIntervalMs: 25,
      pollTimeoutSeconds: 0,
      nowProvider: () => Date.parse('2026-12-17T12:05:00.000Z'),
    });

    try {
      const migrated = adapter.db.prepare('SELECT due_at FROM reminders WHERE id = 1').get();
      assert.equal(migrated.due_at, '2026-12-17T12:00:00.000Z');

      adapter.start();
      assert.equal(adapter.isRunning(), true);
      await deliveredPromise;
      await adapter.stop();
      assert.equal(adapter.isRunning(), false);

      assert.ok(calls.some(c => c.apiMethod === 'sendMessage' && c.body.chat_id === 100001));
      const finalRow = adapter.db.prepare('SELECT status, telegram_message_id FROM reminders WHERE id = 1').get();
      assert.equal(finalRow.status, 'sent');
      assert.equal(finalRow.telegram_message_id, 321);
    } finally {
      await adapter.close();
      rmSync(legacy.dir, { recursive: true, force: true });
    }
  });
});
