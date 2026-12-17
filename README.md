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
| `server.mjs` | HTTP-сервер (`127.0.0.1:8795`), SQLite (`node:sqlite`), транзакции, partial unique индекс и модель Telegram-событий |
| `public/` | Статический интерфейс Mini App, диспетчерского чата и журнала SQL без внешних зависимостей |
| `check.mjs` | Автопроверка 6 сквозных сценариев (`--reset` сбрасывает базу в чистое демо-состояние после теста) |
| `assets/` | Скриншоты работы стенда и схема архитектуры с отчётом 6/6 |

---

## Запуск и автопроверка

Требуется только Node.js 22+ (внешняя установка пакетов или Docker не требуются; для Node `22.5`-`22.12` нужен флаг `--experimental-sqlite`, в `22.13+` он включён по умолчанию):

```sh
node --experimental-sqlite server.mjs
```

Откройте http://127.0.0.1:8795/ в браузере. В отдельном терминале можно прогнать 6 сквозных E2E-сценариев:

```sh
node check.mjs --reset
```

Проверка проверяет пустой сброс, обычную бронь с двумя напоминаниями, параллельную гонку двух клиентов (`Promise.all` -> `[201, 409]`), перенос слота (включая `409` на занятый), отмену с освобождением слота и полный цикл диспетчерской заявки (`claim` -> повторный `claim` `409` -> `assign` -> `complete`).
