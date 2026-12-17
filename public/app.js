const $ = id => document.getElementById(id);

let appMode = 'demo';
let tgInitData = '';
let tgIdentity = null;
let appState = null;
let selectedDate = '';
let selectedSlot = '';
let activeTab = 'bookings';

function readTelegramInitData() {
  const fromWebApp = window.Telegram?.WebApp?.initData;
  return typeof fromWebApp === 'string' ? fromWebApp.trim() : '';
}

async function api(url, method = 'GET', body = null, { useTelegramAuth = false } = {}) {
  const opts = { method, headers: {} };
  if (useTelegramAuth && tgInitData) {
    opts.headers.Authorization = `tma ${tgInitData}`;
  }
  if (body !== null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const resp = await fetch(url, opts);
  const data = await resp.json();
  return { ok: resp.ok, status: resp.status, data };
}

function showBanner(msg, isConflict = false) {
  const b = $('banner');
  b.textContent = msg;
  b.classList.remove('hidden', 'conflict');
  if (isConflict) b.classList.add('conflict');
}

function configureUiForTelegramMode() {
  $('app-subtitle').textContent = 'Telegram Mini App mode · Server-verified initData · Demo/admin routes disabled';
  $('tg-status-badge').textContent = 'HMAC initData';
  $('btn-reset').classList.add('hidden');
  $('btn-race').classList.add('hidden');
  $('kpi-tickets-wrap').classList.add('hidden');
  $('field-demo-client').classList.add('hidden');
  $('field-tg-identity').classList.remove('hidden');

  document.querySelectorAll('.tab').forEach(btn => {
    if (btn.dataset.tab !== 'bookings') btn.classList.add('hidden');
  });
  $('panel-tickets').classList.add('hidden');
  $('panel-events').classList.add('hidden');
}

function renderMiniApp(s) {
  if (appMode === 'demo') {
    const clientSel = $('sel-client');
    if (clientSel.options.length === 0) {
      s.clients.forEach(c => {
        const opt = document.createElement('option');
        opt.value = c.handle;
        opt.textContent = `${c.name} (${c.handle})`;
        clientSel.appendChild(opt);
      });
    }
  } else if (tgIdentity) {
    $('tg-identity-box').textContent = `${tgIdentity.displayName} (${tgIdentity.telegramHandle}) · id:${tgIdentity.telegramUserId}`;
  }

  const srvSel = $('sel-service');
  if (srvSel.options.length === 0) {
    s.services.forEach(srv => {
      const opt = document.createElement('option');
      opt.value = srv;
      opt.textContent = srv;
      srvSel.appendChild(opt);
    });
  }

  if (!selectedDate || !s.dates.some(d => d.date === selectedDate)) {
    selectedDate = s.dates[0].date;
  }

  const dateTabs = $('date-tabs');
  dateTabs.replaceChildren();
  s.dates.forEach(d => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'date-btn' + (d.date === selectedDate ? ' active' : '');
    btn.textContent = d.label;
    btn.addEventListener('click', () => {
      selectedDate = d.date;
      selectedSlot = '';
      renderMiniApp(appState);
    });
    dateTabs.appendChild(btn);
  });

  const slotStatusMap = new Map();
  if (appMode === 'telegram' && s.availability) {
    (s.availability[selectedDate] || []).forEach(item => {
      slotStatusMap.set(item.slotTime, item.status);
    });
  } else {
    s.slots.forEach(slot => slotStatusMap.set(slot, 'free'));
    s.bookings
      .filter(b => b.status === 'confirmed' && b.service_date === selectedDate)
      .forEach(b => slotStatusMap.set(b.slot_time, 'busy'));
  }

  if (!selectedSlot || slotStatusMap.get(selectedSlot) !== 'free') {
    const firstFree = s.slots.find(sl => slotStatusMap.get(sl) === 'free');
    selectedSlot = firstFree || '';
  }

  const grid = $('slot-grid');
  grid.replaceChildren();
  s.slots.forEach(slot => {
    const status = slotStatusMap.get(slot) || 'free';
    const isBusy = status !== 'free';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'slot-btn' + (isBusy ? ' busy' : '') + (!isBusy && slot === selectedSlot ? ' selected' : '');
    btn.disabled = isBusy;
    const tEl = document.createElement('b');
    tEl.textContent = slot;
    const sEl = document.createElement('small');
    sEl.textContent = status === 'mine' ? 'Моя бронь' : (isBusy ? 'Занят' : 'Свободен');
    btn.append(tEl, sEl);
    if (!isBusy) {
      btn.addEventListener('click', () => {
        selectedSlot = slot;
        renderMiniApp(appState);
      });
    }
    grid.appendChild(btn);
  });
}

function renderBookings(s) {
  const list = $('bookings-list');
  list.replaceChildren();
  const active = s.bookings.filter(b => b.status === 'confirmed');
  const occupiedOnDates = new Set();
  if (appMode === 'telegram' && s.availability) {
    Object.entries(s.availability).forEach(([date, entries]) => {
      entries.forEach(item => {
        if (item.status !== 'free') occupiedOnDates.add(`${date}|${item.slotTime}`);
      });
    });
  } else {
    active.forEach(b => occupiedOnDates.add(`${b.service_date}|${b.slot_time}`));
  }

  active.forEach(b => {
    const card = document.createElement('div');
    card.className = 'row-card';

    const main = document.createElement('div');
    main.className = 'row-main';
    const title = document.createElement('b');
    title.textContent = `№${b.id} · ${b.service_date} ${b.slot_time} · ${b.service}`;
    const meta = document.createElement('div');
    meta.className = 'row-meta';
    meta.textContent = `${b.client_name} (${b.telegram_handle}) · статус: confirmed`;
    main.append(title, meta);

    const actions = document.createElement('div');
    actions.className = 'row-actions';

    const nextFreeSlot = s.slots.find(sl => sl !== b.slot_time && !occupiedOnDates.has(`${b.service_date}|${sl}`));
    if (nextFreeSlot) {
      const btnMove = document.createElement('button');
      btnMove.type = 'button';
      btnMove.className = 'act-btn';
      btnMove.textContent = `Перенести на ${nextFreeSlot}`;
      btnMove.addEventListener('click', async () => {
        const endpoint = appMode === 'telegram'
          ? `/api/tg/bookings/${b.id}/reschedule`
          : `/api/bookings/${b.id}/reschedule`;
        const res = await api(endpoint, 'POST', { serviceDate: b.service_date, slotTime: nextFreeSlot }, { useTelegramAuth: appMode === 'telegram' });
        showBanner(res.ok ? `Перенесено на ${b.service_date} ${nextFreeSlot} (старый слот ${b.slot_time} свободен)` : res.data.error, !res.ok);
        await refresh();
      });
      actions.appendChild(btnMove);
    }

    const btnCancel = document.createElement('button');
    btnCancel.type = 'button';
    btnCancel.className = 'act-btn warn';
    btnCancel.textContent = 'Отменить';
    btnCancel.addEventListener('click', async () => {
      const endpoint = appMode === 'telegram'
        ? `/api/tg/bookings/${b.id}/cancel`
        : `/api/bookings/${b.id}/cancel`;
      const res = await api(endpoint, 'POST', {}, { useTelegramAuth: appMode === 'telegram' });
      showBanner(res.ok ? `Бронь №${b.id} отменена, слот ${b.slot_time} снова свободен` : res.data.error, !res.ok);
      await refresh();
    });
    actions.appendChild(btnCancel);

    card.append(main, actions);
    list.appendChild(card);
  });

  const remList = $('reminders-list');
  remList.replaceChildren();
  s.reminders.filter(r => r.status === 'scheduled').slice(0, 6).forEach(r => {
    const rc = document.createElement('div');
    rc.className = 'rem-card';
    const head = document.createElement('b');
    head.textContent = `${r.send_before} · Бронь №${r.booking_id}`;
    const txt = document.createElement('span');
    txt.textContent = r.scheduled_text;
    rc.append(head, txt);
    remList.appendChild(rc);
  });
}

function renderTickets(s) {
  const box = $('tickets-list');
  box.replaceChildren();
  const labels = {
    new: 'Новая заявка',
    claimed: 'Взята в работу',
    assigned: 'Назначен мастер',
    done: 'Выполнена',
  };

  s.tickets.forEach(t => {
    const card = document.createElement('div');
    card.className = 'ticket-card';

    const top = document.createElement('div');
    top.className = 'ticket-top';
    const code = document.createElement('b');
    code.textContent = `${t.code} · ${t.client_name}`;
    const pill = document.createElement('span');
    pill.className = 'status-pill ' + t.status;
    pill.textContent = labels[t.status] || t.status;
    top.append(code, pill);

    const img = document.createElement('img');
    img.className = 'ticket-photo';
    img.src = t.photo_svg;
    img.alt = t.code;

    const desc = document.createElement('div');
    desc.className = 'ticket-desc';
    desc.textContent = t.description;

    const meta = document.createElement('div');
    meta.className = 'ticket-meta';
    meta.textContent = `${t.telegram_handle} · ${t.address}` + (t.executor ? ` · Исполнитель: ${t.executor}` : '');

    const btns = document.createElement('div');
    btns.className = 'ticket-btns';
    if (t.status === 'new') {
      const bClaim = document.createElement('button');
      bClaim.type = 'button';
      bClaim.className = 'act-btn';
      bClaim.textContent = 'Взять в работу';
      bClaim.addEventListener('click', async () => {
        await api(`/api/tickets/${t.id}/claim`, 'POST', { dispatcher: 'Диспетчер Анна' });
        await refresh();
      });
      btns.appendChild(bClaim);
    }
    if (t.status === 'new' || t.status === 'claimed') {
      s.executors.forEach(ex => {
        const bAssign = document.createElement('button');
        bAssign.type = 'button';
        bAssign.className = 'act-btn';
        bAssign.textContent = `Назначить: ${ex}`;
        bAssign.addEventListener('click', async () => {
          await api(`/api/tickets/${t.id}/assign`, 'POST', { executor: ex });
          await refresh();
        });
        btns.appendChild(bAssign);
      });
    }
    if (t.status === 'assigned') {
      const bDone = document.createElement('button');
      bDone.type = 'button';
      bDone.className = 'act-btn';
      bDone.textContent = 'Отметить выполненной';
      bDone.addEventListener('click', async () => {
        await api(`/api/tickets/${t.id}/complete`, 'POST', {});
        await refresh();
      });
      btns.appendChild(bDone);
    }

    card.append(top, img, desc, meta, btns);
    box.appendChild(card);
  });
}

function renderEvents(s) {
  const el = $('events-list');
  el.replaceChildren();
  s.events.forEach(ev => {
    const row = document.createElement('div');
    row.className = 'ev-row' + (ev.kind === 'conflict' ? ' conflict' : '');
    row.textContent = `[${ev.time}] [${ev.kind}] ${ev.message}`;
    el.appendChild(row);
  });
}

function applyState(s) {
  appState = s;
  $('kpi-free').textContent = String(s.stats.freeSlots);
  $('kpi-bookings').textContent = String(s.stats.activeBookings);
  if (appMode === 'demo') {
    $('kpi-tickets').textContent = String(s.stats.totalTickets);
  }
  $('kpi-reminders').textContent = String(s.stats.scheduledReminders);
  renderMiniApp(s);
  renderBookings(s);
  if (appMode === 'demo') {
    renderTickets(s);
    renderEvents(s);
  }
}

async function refreshTelegramMode() {
  tgInitData = readTelegramInitData();
  if (!tgInitData) {
    $('tg-identity-box').textContent = 'Нет Telegram WebApp initData';
    showBanner('Режим Telegram Mini App: откройте приложение внутри Telegram для передачи подписанного initData. Демо- и админ-маршруты отключены.', true);
    return;
  }

  const [meRes, slotsRes, bookingsRes] = await Promise.all([
    api('/api/tg/me', 'GET', null, { useTelegramAuth: true }),
    api('/api/tg/slots', 'GET', null, { useTelegramAuth: true }),
    api('/api/tg/bookings', 'GET', null, { useTelegramAuth: true }),
  ]);

  if (!meRes.ok || !slotsRes.ok || !bookingsRes.ok) {
    const errMsg = meRes.data?.error || slotsRes.data?.error || bookingsRes.data?.error || 'Ошибка авторизации Telegram initData';
    showBanner(errMsg, true);
    return;
  }

  tgIdentity = meRes.data.identity;
  const activeOwn = bookingsRes.data.bookings.filter(b => b.status === 'confirmed').length;
  const scheduledOwnReminders = bookingsRes.data.reminders.filter(r => r.status === 'scheduled').length;

  applyState({
    dates: slotsRes.data.dates,
    slots: slotsRes.data.slots,
    services: slotsRes.data.services,
    availability: slotsRes.data.availability,
    bookings: bookingsRes.data.bookings,
    reminders: bookingsRes.data.reminders,
    stats: {
      freeSlots: slotsRes.data.stats.freeSlots,
      activeBookings: activeOwn,
      scheduledReminders: scheduledOwnReminders,
    },
  });
}

async function refresh() {
  if (appMode === 'telegram') {
    await refreshTelegramMode();
    return;
  }
  const res = await api('/api/state');
  if (res.ok) applyState(res.data);
}

document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => {
    activeTab = btn.dataset.tab;
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t === btn));
    ['bookings', 'tickets', 'events'].forEach(name => {
      $('panel-' + name).classList.toggle('hidden', name !== activeTab);
    });
  });
});

$('btn-book').addEventListener('click', async () => {
  if (!selectedSlot) {
    showBanner('На эту дату нет свободных слотов', true);
    return;
  }

  if (appMode === 'telegram') {
    const res = await api('/api/tg/bookings', 'POST', {
      serviceDate: selectedDate,
      slotTime: selectedSlot,
      service: $('sel-service').value,
    }, { useTelegramAuth: true });
    showBanner(res.ok ? `Подтверждена бронь №${res.data.booking.id} на ${selectedDate} ${selectedSlot}` : res.data.error, !res.ok);
    await refresh();
    return;
  }

  const cOpt = $('sel-client').selectedOptions[0];
  const name = cOpt.textContent.split(' (')[0];
  const res = await api('/api/bookings', 'POST', {
    serviceDate: selectedDate,
    slotTime: selectedSlot,
    service: $('sel-service').value,
    clientName: name,
    telegramHandle: cOpt.value,
  });
  showBanner(res.ok ? `Подтверждена бронь №${res.data.booking.id} на ${selectedDate} ${selectedSlot}` : res.data.error, !res.ok);
  await refresh();
});

$('btn-race').addEventListener('click', async () => {
  const slotToRace = selectedSlot || '14:00';
  const res = await api('/api/race-demo', 'POST', {
    serviceDate: selectedDate,
    slotTime: slotToRace,
    service: $('sel-service').value,
  });
  if (res.ok) {
    const s1 = res.data.first.status;
    const s2 = res.data.second.status;
    showBanner(
      `Гонка 2 клиентов за слот ${res.data.slot}: Запрос 1 -> HTTP ${s1}, Запрос 2 -> HTTP ${s2} (UNIQUE индекс не пустил дубль)`,
      s1 === 409 && s2 === 409,
    );
    applyState(res.data.state);
  }
});

$('btn-new-ticket').addEventListener('click', async () => {
  await api('/api/tickets', 'POST', {
    clientName: 'Анна Лескова',
    telegramHandle: '@anna_leskova',
    address: 'ул. Садовая, 9, кв. 12',
    description: 'Контроллер давления мигает красным индикатором после скачка напряжения',
    photoKind: 'panel',
  });
  await refresh();
});

$('btn-reset').addEventListener('click', async () => {
  $('banner').classList.add('hidden');
  const res = await api('/api/reset', 'POST', { seed: true });
  if (res.ok) applyState(res.data.state);
});

async function bootstrap() {
  try {
    const cfg = await api('/api/config');
    if (cfg.ok && cfg.data.mode === 'telegram') {
      appMode = 'telegram';
      configureUiForTelegramMode();
      window.Telegram?.WebApp?.ready?.();
    }
  } catch {
    // Fall back to default local demo mode if /api/config is unreachable
  }
  await refresh();
}

bootstrap();
