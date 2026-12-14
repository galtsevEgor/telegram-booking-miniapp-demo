import assert from 'node:assert/strict';

const BASE = process.env.DEMO_URL || 'http://127.0.0.1:8795';

async function req(path, method = 'GET', body = null) {
  const opts = { method, headers: {} };
  if (body !== null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const resp = await fetch(BASE + path, opts);
  const data = await resp.json();
  return { status: resp.status, data };
}

async function run() {
  // 1. Empty reset
  const resetRes = await req('/api/reset', 'POST', { seed: false });
  assert.equal(resetRes.status, 200);
  const st0 = resetRes.data.state;
  assert.equal(st0.bookings.length, 0);
  assert.equal(st0.tickets.length, 0);
  const date1 = st0.dates[0].date;

  // 2. Normal booking 10:00 -> 201 + 2 reminders
  const b10 = await req('/api/bookings', 'POST', {
    serviceDate: date1,
    slotTime: '10:00',
    service: 'Диагностика системы',
    clientName: 'Анна Лескова',
    telegramHandle: '@anna_leskova',
  });
  assert.equal(b10.status, 201);
  const b10Id = b10.data.booking.id;
  const st1 = (await req('/api/state')).data;
  assert.equal(st1.reminders.filter(r => r.booking_id === b10Id && r.status === 'scheduled').length, 2);

  // 3. Concurrent race on 14:00 -> exactly one 201 and one 409
  const [c1, c2] = await Promise.all([
    req('/api/bookings', 'POST', {
      serviceDate: date1,
      slotTime: '14:00',
      service: 'Диагностика системы',
      clientName: 'Мария Орлова',
      telegramHandle: '@maria_orlova',
    }),
    req('/api/bookings', 'POST', {
      serviceDate: date1,
      slotTime: '14:00',
      service: 'Диагностика системы',
      clientName: 'Олег Белов',
      telegramHandle: '@oleg_belov',
    }),
  ]);
  const statuses = [c1.status, c2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [201, 409], `Expected [201, 409], got ${JSON.stringify(statuses)}`);
  const stRace = (await req('/api/state')).data;
  assert.equal(stRace.bookings.filter(b => b.service_date === date1 && b.slot_time === '14:00' && b.status === 'confirmed').length, 1);

  // 4. Atomic reschedule 10:00 -> 16:00 (and verify 10:00 is freed, conflicting reschedule -> 409)
  const failMove = await req(`/api/bookings/${b10Id}/reschedule`, 'POST', { serviceDate: date1, slotTime: '14:00' });
  assert.equal(failMove.status, 409);

  const okMove = await req(`/api/bookings/${b10Id}/reschedule`, 'POST', { serviceDate: date1, slotTime: '16:00' });
  assert.equal(okMove.status, 200);
  const movedId = okMove.data.booking.id;

  const rebook10 = await req('/api/bookings', 'POST', {
    serviceDate: date1,
    slotTime: '10:00',
    service: 'Настройка датчиков',
    clientName: 'Илья Соколов',
    telegramHandle: '@ilya_sokolov',
  });
  assert.equal(rebook10.status, 201);

  // 5. Cancel 16:00 -> frees slot immediately
  const cancelRes = await req(`/api/bookings/${movedId}/cancel`, 'POST', {});
  assert.equal(cancelRes.status, 200);
  const stAfterCancel = (await req('/api/state')).data;
  assert.equal(stAfterCancel.bookings.filter(b => b.id === movedId && b.status === 'cancelled').length, 1);
  assert.equal(stAfterCancel.bookings.filter(b => b.service_date === date1 && b.slot_time === '16:00' && b.status === 'confirmed').length, 0);

  // 6. Dispatcher ticket lifecycle
  const tNew = await req('/api/tickets', 'POST', {
    clientName: 'Дмитрий Титов',
    telegramHandle: '@dmitry_titov',
    address: 'ул. Садовая, 9',
    description: 'Не срабатывает датчик на вводе',
    photoKind: 'pipe',
  });
  assert.equal(tNew.status, 201);
  const tId = tNew.data.ticket.id;

  const tClaim1 = await req(`/api/tickets/${tId}/claim`, 'POST', { dispatcher: 'Диспетчер Светлана' });
  assert.equal(tClaim1.status, 200);
  const tClaim2 = await req(`/api/tickets/${tId}/claim`, 'POST', { dispatcher: 'Диспетчер Анна' });
  assert.equal(tClaim2.status, 409);

  const tAssign = await req(`/api/tickets/${tId}/assign`, 'POST', { executor: 'Мастер Андрей' });
  assert.equal(tAssign.status, 200);
  assert.equal(tAssign.data.ticket.status, 'assigned');

  const tDone = await req(`/api/tickets/${tId}/complete`, 'POST', {});
  assert.equal(tDone.status, 200);
  assert.equal(tDone.data.ticket.status, 'done');

  // Restore clean seeded demo state if requested
  if (process.argv.includes('--reset')) {
    const finalReset = await req('/api/reset', 'POST', { seed: true });
    assert.equal(finalReset.status, 200);
    assert.equal(finalReset.data.state.stats.activeBookings, 2);
    assert.equal(finalReset.data.state.stats.totalTickets, 2);
  }

  console.log('ALL 6 TELEGRAM BOOKING + DISPATCHER E2E CHECKS PASSED');
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
