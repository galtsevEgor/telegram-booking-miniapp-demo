<div align="center">

# Telegram-бот диспетчера и Booking Mini App

**Локальный демонстрационный стенд без внешних зависимостей (`Node.js 22` + `SQLite` partial unique index): запись по слотам с защитой от двойного бронирования, перенос/отмена, очередь напоминаний и диспетчерский чат с фото**

[![CI](https://github.com/galtsevEgor/telegram-booking-miniapp-demo/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/galtsevEgor/telegram-booking-miniapp-demo/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-194C3F?style=flat-square)](LICENSE)
![Node.js 22](https://img.shields.io/badge/Node.js-22%20(node:sqlite)-194C3F?style=flat-square&logo=nodedotjs&logoColor=white)
![Telegram Bot & Mini App](https://img.shields.io/badge/Telegram-Bot%20%26%20Mini%20App%20UI-181715?style=flat-square&logo=telegram&logoColor=white)
![Partial UNIQUE Index](https://img.shields.io/badge/SQL-Partial%20UNIQUE%20Guard-181715?style=flat-square&logo=sqlite&logoColor=white)
![E2E Check](https://img.shields.io/badge/E2E-6%2F6%20Passed-194C3F?style=flat-square)

</div>

<p align="center">
  <img src="assets/01-booking-race-conflict.png" alt="Booking Mini App с живым тестом гонки за слот 201 vs 409 и очередью напоминаний" width="100%" />
</p>

> **Демо-данные:** локальная реконструкция коммерческой архитектуры для портфолио Егора Гальцева. На стенде используются вымышленные клиенты, адреса и встроенные SVG-превью заявок без токенов Telegram или базы реального заказчика.

---

В режиме `demo` сервер игнорирует токен окружения и работает с `demo.sqlite`. В режиме `telegram` он использует отдельную `telegram.sqlite` и подключает [официальный Mini App SDK](https://core.telegram.org/bots/webapps#initializing-mini-apps) в HTML. При переопределении `DB_PATH` используйте разные файлы для этих режимов.

## Галерея стенда

<table>
  <tr>
    <td width="100%" valign="top">
      <a href="assets/02-dispatcher-work-chat.png">
        <img src="assets/02-dispatcher-work-chat.png" alt="Диспетчерский рабочий чат с фото поломок и кнопками захвата и назначения мастера" width="100%" />
      </a>
      <p align="center"><sub><b>Диспетчерский чат</b> - заявки клиентов с описанием и фото, статусы (<code>Новая заявка -> Взята -> Назначен мастер</code>) и защита от повторного захвата.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="100%" valign="top">
      <a href="assets/03-telegram-bot-architecture.png">
        <img src="assets/03-telegram-bot-architecture.png" alt="Схема 4-этапного потока бронирования и результаты 6/6 E2E проверки" width="100%" />
      </a>
      <p align="center"><sub><b>Архитектура и E2E-проверка <code>check.mjs</code> (6 / 6)</b> - модель partial unique индекса, атомарный перенос и диспетчеризация.</sub></p>
    </td>
  </tr>
</table>

---

## Как устроен стенд

1. **Защита последнего свободного слота (`idx_active_slot`):**
   В базе создана таблица `bookings` с частичным уникальным индексом:
   `CREATE UNIQUE INDEX idx_active_slot ON bookings(service_date, slot_time) WHERE status = 'confirmed'`.
   При одновременной попытке двух клиентов занять один слот в транзакции `BEGIN IMMEDIATE` первый запрос фиксируется (`HTTP 201 Created`), а второй получает контролируемый отказ `HTTP 409 Conflict` по ограничению БД.
2. **Атомарный перенос и отмена с освобождением слота:**
   Запрос `POST /api/bookings/:id/reschedule` в одной транзакции переводит прежнюю бронь в `cancelled` и вставляет новую запись на целевой слот. Если целевой слот уже занят, транзакция откатывается (`HTTP 409`) с сохранением старой брони. Отмена (`POST /api/bookings/:id/cancel`) сразу освобождает слот для новой записи.
3. **Очередь напоминаний (`reminders`):**
   При подтверждении или переносе брони автоматически планируются два напоминания (`За 24 ч` и `За 2 ч`), а при отмене прежние уведомления отменяются.
4. **Диспетчерский чат с фото (`tickets`):**
   Клиентская заявка (`POST /api/tickets`) поступает со статусом `new` и вложением фото. Захват диспетчером (`POST /api/tickets/:id/claim`) обновляет запись только при условии `WHERE id=? AND status='new'`, поэтому два диспетчера не возьмут одну заявку одновременно (второй получит `HTTP 409`), после чего назначается мастер (`assign`) и закрывается задача (`complete`).

---

## Структура проекта

| Файл / папка | Назначение |
| --- | --- |
| `server.mjs` | HTTP-сервер (`127.0.0.1:8795`), SQLite (`node:sqlite`), транзакции, partial unique индекс, режимы `demo` / `telegram` и защита от удалённого экспонирования демо-маршрутов |
| `telegram-auth.mjs` | Независимый адаптер валидации Telegram Mini App `initData` (HMAC-SHA256 по `WebAppData`, `timingSafeEqual`, проверка `auth_date` TTL / future skew, защита от дубликатов параметров, извлечение безопасной идентичности) |
| `telegram-bot.mjs` | Отдельный opt-in адаптер Telegram Bot API (выключен по умолчанию): обработка `/start` с inline-кнопкой открытия HTTPS Mini App (`web_app`), однопроцессный long polling и доставка напоминаний только реальным `telegram_user_id` |
| `public/` | Статический интерфейс Mini App, диспетчерского чата и журнала SQL без внешних зависимостей (в режиме `telegram` скрывает демо/админ-элементы и работает через `/api/tg/*`) |
| `check.mjs` | Автопроверка 6 сквозных сценариев локального демо (`--reset` сбрасывает базу в чистое демо-состояние после теста) |
| `test/telegram-boundary.test.mjs` | Регрессионные unit + integration тесты (`node:test`): подпись `initData`, просрочка/подделка, изоляция пользователей, конкурентные гонки и блокировка админ-маршрутов |
| `test/telegram-bot.test.mjs` | Офлайн-тесты opt-in адаптера Bot API (подставной HTTP-транспорт и временная SQLite): `/start`, фильтрация только реальных `telegram_user_id`, отмена/перенос, `429 retry_after`, рестарт и восстановление lease |
| `.env.example` | Шаблон необязательных переменных окружения без реальных токенов |
| `assets/` | Скриншоты работы стенда и схема архитектуры с отчётом 6/6 |

---

## Опциональная граница реального Telegram Mini App (`APP_MODE=telegram`)

По умолчанию стенд запускается в локальном режиме **`APP_MODE=demo`** (только на loopback-адресе `127.0.0.1`; попытка биндинга `demo`-режима на внешний интерфейс вроде `0.0.0.0` блокируется при старте, чтобы не открыть `/api/reset` и диспетчерские маршруты наружу).

Для интеграции с реальным Telegram Mini App реализован опциональный fail-closed режим **`APP_MODE=telegram`**:

1. **Серверная валидация `initData` (`telegram-auth.mjs`):**
   - Каждый запрос к `/api/tg/*` обязан передавать подписанный `initData` в заголовке `Authorization: tma <initData>` или `X-Telegram-Init-Data` (query-параметры намеренно игнорируются, чтобы не утекать в логи).
   - Проверяется подпись `HMAC_SHA256(HMAC_SHA256("WebAppData", TELEGRAM_BOT_TOKEN), data_check_string)` через `crypto.timingSafeEqual`, отклоняются дубликаты параметров, невалидный формат `hash`, боты (`is_bot: true`), устаревшие (`auth_date` старше `TELEGRAM_INIT_DATA_MAX_AGE_SEC`, по умолчанию 300 сек) и будущие метки времени (допуск clock skew — 30 сек).
2. **Безопасная идентичность и изоляция пользователей:**
   - Идентичность клиента (`telegram_user_id`, очищенное имя, `@username` или fallback `tg:<id>`) извлекается строго из проверенного `initData` на сервере; поля `clientName` / `telegramHandle` / `telegramUserId` из тела запроса игнорируются.
   - `GET /api/tg/slots` возвращает только статусы `free` / `busy` / `mine` без раскрытия чужих имён, хэндлов или ID броней.
   - `GET /api/tg/bookings`, `POST /api/tg/bookings/:id/reschedule` и `POST /api/tg/bookings/:id/cancel` работают только со своими бронями (`telegram_user_id`). Попытка изменить или отменить чужую бронь возвращает `HTTP 404` (защита от перебора последовательных ID) и фиксируется в аудит-журнале.
3. **Блокировка демо- и админ-маршрутов:**
   - При `APP_MODE=telegram` без `TELEGRAM_BOT_TOKEN` сервер отказывается стартовать (fail-closed), а база не наполняется фейковыми демо-бронями.
   - Все локальные демо- и диспетчерские маршруты (`/api/state`, `/api/reset`, `/api/race-demo`, `/api/bookings*`, `/api/tickets*`) возвращают `HTTP 403` (`DEMO_ROUTE_DISABLED`).

4. **Отдельный opt-in адаптер Telegram Bot API (`telegram-bot.mjs`):**
   - Транспорт **выключен по умолчанию** (`TELEGRAM_BOT_ENABLED=0`); без явного флага `TELEGRAM_BOT_ENABLED=1`, `APP_MODE=telegram`, `TELEGRAM_BOT_TOKEN` и валидного HTTPS `TELEGRAM_MINIAPP_URL` воркер не выполняет сетевых вызовов (fail-closed) и отказывается запускаться в режиме `demo`.
   - **`/start` + HTTPS Mini App кнопка:** отвечает только на личные сообщения реальных пользователей (`chat.type === 'private'`, `is_bot !== true`, `chat.id === from.id`) клавиатурой `inline_keyboard` с кнопкой `web_app: { url: TELEGRAM_MINIAPP_URL }`; сохраняет `last_update_id` и `bot_processed_updates` в SQLite для идемпотентности после рестарта.
   - **Доставка напоминаний только реальным пользователям:** выбирает исключительно подтверждённые (`confirmed`) брони с валидным числовым `telegram_user_id` (`demo`-брони с `NULL` и нечисловые значения никогда не отправляются). Учитывает отмену и перенос (в том числе гонку отмены во время отправки), просрочку прошедших визитов (`expired`), `HTTP 429` (`retry_after` с сохранённым глобальным cooldown в `bot_state`), exponential backoff при `5xx`/сетевых сбоях, постоянный `failed` при `400`/`403` и восстановление зависших `sending`-lease после рестарта. Токен бота маскируется в ошибках и не попадает в БД/логи.

### Явные ограничения адаптера

- **Доставка `at-least-once`, а не `exactly-once`:** у Telegram Bot API `sendMessage` нет ключа идемпотентности. Если процесс упадёт *после* того как Telegram принял сообщение, но *до* фиксации `status='sent'` (или `bot_processed_updates`) в SQLite, после истечения lease (`TELEGRAM_REMINDER_LEASE_MS`) возможна повторная доставка.
- **Однопроцессный long polling и SQLite:** `server.mjs` сам не делает исходящих запросов к Telegram; `telegram-bot.mjs` рассчитан на один процесс поверх общей `telegram.sqlite` (WAL). Для горизонтального масштабирования потребуются webhook/очередь и PostgreSQL.
- **Stateless TTL-окно `initData`:** перехваченный `initData` остаётся валидным до `auth_date + TELEGRAM_INIT_DATA_MAX_AGE_SEC`. Для одноразовой защиты от повторного воспроизведения в проде поверх валидации выдают короткоживущую серверную сессию.
- **Диспетчерский / админ-контур в `telegram`-режиме отключён:** маршруты заявок и общего состояния намеренно недоступны, пока не добавлена отдельная авторизация операторов (RBAC / allowlist).
- **Транспорт и embedding:** `server.mjs` слушает локальный HTTP; реальный Telegram Mini App и кнопка `web_app` требуют HTTPS (reverse proxy, например Nginx/Caddy) и явной настройки `TELEGRAM_FRAME_ANCESTORS` (по умолчанию `'none'`).

---

## Запуск и автопроверка

Требуется только Node.js 22+ (внешняя установка пакетов или Docker не требуются; для Node `22.5`-`22.12` нужен флаг `--experimental-sqlite`, в `22.13+` он включён по умолчанию):

```sh
# 1. Локальный демо-стенд (без токенов и секретов)
node --experimental-sqlite server.mjs
```

Откройте http://127.0.0.1:8795/ в браузере. В отдельном терминале можно прогнать 6 сквозных E2E-сценариев локального демо и регрессионный набор для Telegram-границы:

```sh
# 2. E2E-проверка локального демо (6 сценариев)
node check.mjs --reset

# 3. Регрессионные тесты auth, isolation и opt-in Bot API адаптера (офлайн, без реального Telegram)
node --experimental-sqlite --test test/telegram-boundary.test.mjs test/telegram-bot.test.mjs
```

Опциональный запуск в режиме Telegram Mini App и отдельного opt-in Bot API воркера (пример с локальным reverse proxy; реальный токен задаётся только через переменные окружения и никогда не коммитится):

```sh
APP_MODE=telegram TELEGRAM_BOT_TOKEN="<your-bot-token>" TELEGRAM_INIT_DATA_MAX_AGE_SEC=300 node --experimental-sqlite server.mjs
APP_MODE=telegram TELEGRAM_BOT_ENABLED=1 TELEGRAM_BOT_TOKEN="<your-bot-token>" TELEGRAM_MINIAPP_URL="https://booking.example.com" node --experimental-sqlite telegram-bot.mjs
```

Автопроверки покрывают: пустой сброс, обычную бронь с двумя напоминаниями, параллельную гонку двух клиентов (`Promise.all` -> `[201, 409]`), атомарный перенос слота (включая `409` на занятый), отмену с освобождением слота, цикл диспетчерской заявки, а также криптографическую проверку `initData`, защиту от подмены/просрочки/дублирования параметров, межучетную изоляцию и блокировку демо/админ-маршрутов.
