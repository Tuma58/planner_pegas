# API AI-агента (PAT) — v1

Сотрудник создаёт персональный токен в планере (кнопка «🤖») и передаёт
его агенту. Агент вызывает API **от имени сотрудника** — те же роли,
область отдела и уровень денег.

## 4.4. Отдельный порт и сеть

Отдельный порт **не обходит** `networkAccess.allowedSubnets`.
Проверка IP идёт по адресу клиента на каждом запросе (с учётом
`TRUST_PROXY` / X-Real-IP), независимо от того, слушает ли приложение
`:3000` или агент вынесен на `:3001`.

Если агент снаружи офиса — либо VPN/маршрут в разрешённую подсеть,
либо расширение списка подсетей в «Настройки → Сеть и доступ». Firewall
на порту агента — дополнительный слой, не замена IP-проверки приложения.

В v1 agent API живёт на **том же** HTTP-сервере и порте, что планер
(`/api/agent/v1/…`). Отдельный listen — при необходимости позже.

## Авторизация

```
Authorization: Bearer pln_<…>
```

Токен: префикс `pln_`, секрет показывается **один раз** при создании.
В БД только sha256. Отзыв — мгновенный. При увольнении и сбросе пароля
админом все PAT сотрудника гаснут.

Scopes v1: `agent:read`, `agent:suggest` (запись `agent:act` не выдаётся).

Глобальный выключатель: `settings.agent.enabled` (по умолчанию включён;
`false` → `/api/agent/*` отвечает 503).

Лимиты: **60** запросов/мин на токен, **120**/мин на пользователя → 429.

Журнал вызовов: таблица `agent_api_log` (без секрета токена).

## Управление токенами (браузер, cookie-сессия)

| Метод | Путь |
|-------|------|
| GET | `/api/me/agent-tokens` |
| POST | `/api/me/agent-tokens` `{ name, ttlDays?, scopes? }` → `{ token, item }` |
| DELETE | `/api/me/agent-tokens/:id` |
| GET | `/api/admin/agent-tokens` (право `users:write`) |
| DELETE | `/api/admin/agent-tokens/:id` |

Гостю токены недоступны. Не больше 5 активных; TTL по умолчанию 90 дней (макс. 365).

GET списка своих токенов возвращает `canCreateReadOnly`. Только администратор
или сотрудник с набором `log_head` может выпустить для себя токен с
`scopes: ["agent:read"]`. При отсутствии права POST возвращает 403.
Без параметра `scopes` сохраняется обычный выпуск с чтением и рекомендациями
для всех сотрудников с прежним доступом. Проверить режим можно в `item.scopes`
и через `GET /api/agent/v1/whoami` в `meta.scopes`.

## Agent API — чтение (`agent:read`)

Единый формат: `{ ok, data, meta }` где `meta` содержит `userId`, `scope`, `money`.

| Метод | Путь | Содержание |
|-------|------|------------|
| GET | `/api/agent/v1/whoami` | id, ФИО, роли, permissions, access |
| GET | `/api/agent/v1/context` | смена, открытые new/plan/run |
| GET | `/api/agent/v1/search?q=` | заявки + рейсы + ТС (мин. 2 символа) |
| GET | `/api/agent/v1/orders` | список (`status`, `q`, `limit`, `offset`) |
| GET | `/api/agent/v1/orders/:id` | карточка заявки |
| GET | `/api/agent/v1/trips` | список рейсов |
| GET | `/api/agent/v1/trips/:id` | карточка рейса |
| GET | `/api/agent/v1/trips/:id/history` | события рейса и его стоянок из текущего и архивного журналов |
| GET | `/api/agent/v1/guides` | оглавление GUIDES; `?id=` — текст раздела |
| GET | `/api/agent/v1/norms/summary` | выжимка скоростных нормативов (отчёты / money full) |

Деньги (`rate_vat` / `revenue_vat`) обнуляются при уровне набора `money=none`
(как в bootstrap). Без `planner:read` — 403 на рейсы/поиск.

Ошибки: 401 (нет/битый PAT), 403 (нет права/scope), 422 (валидация),
429 (rate limit), 503 (агент выключен).

### История рейса

Нужен PAT с `agent:read` и правом владельца `planner:read`. Допускаются только
активные негостевые учётные записи администратора (роль `admin`) или руководителя
отдела логистики (набор `log_head`). Само право выпустить токен не открывает
историю. Проверка идёт при каждом запросе до поиска рейса. При отказе API
возвращает 403, при отсутствии рейса у допущенного пользователя — 404.

Возьмите `id` из списка рейсов. В `data` возвращаются текущие `tripId`, `status`,
`unloadedAt`, до 100 событий `items` от новых к старым и `nextOffset`. Для
следующей страницы передайте `?offset=...`. Значение null означает конец списка.
При одинаковой секунде порядок стабилен по ID, последовательность действий
внутри секунды установить нельзя. Время в UTC.

- `recordedAt` — время записи, `factAt` — явно указанное время факта, если есть.
  Поля стоянки содержат переданные отметки прибытия, начала и конца работ,
  убытия. Явный null в отметке стоянки означает её снятие.
- `actorName` — имя по учётной записи либо имя из отметки водителя.
  `source` принимает значения `employee`, `driver`, `gps` или `unknown`.
  Для отметки GPS смотрите `resultStatus`. Отсутствие автора не доказывает автоматику.
- `requestedStatus` — значение из запроса, которое могло совпадать с прежним.
  `confirmEarly` означает переданное подтверждение ранней выгрузки.
  Статус в запросе сам по себе не устанавливает автора фактической выгрузки.

История ограничена связанными событиями. Удалённые стоянки, пакетный импорт
и закрытие по следующей погрузке могут не иметь записи с идентификатором рейса.
Исходные тела запросов, комментарии, суммы и IP не выдаются.

В локальном Planner-Agent используйте `history ID` или `history А123ВС77 2026-11-01`
по дате плановой погрузки в Москве. При нескольких совпадениях уточните ID.

## Suggest (`agent:suggest`) — без записи

| Метод | Путь | Содержание |
|-------|------|------------|
| POST | `/api/agent/v1/suggest/assign` | `{ orderId, limit? }` → кандидаты ТС (тот же `rankVehiclesFor`, что ночные черновики) |
| POST | `/api/agent/v1/suggest/explain` | `{ question, entityType?, entityId? }` → ответ из фактов + KB + GUIDES |

Назначение в рейсы **не делается** — только рекомендация. Audit: `agent-suggest`.
Счётчики: `app_meta.agent_suggest_assign_n` / `agent_suggest_explain_n`.
Гостю assign недоступен. Без внешнего LLM.

Act/confirm — отдельное согласование (этап 4).

## Примеры

```bash
curl -sS -H "Authorization: Bearer pln_…" \
  "https://planner.example/api/agent/v1/whoami"

curl -sS -H "Authorization: Bearer pln_…" \
  "https://planner.example/api/agent/v1/search?q=9999"

curl -sS -H "Authorization: Bearer pln_…" \
  "https://planner.example/api/agent/v1/trips?status=run&limit=20"

curl -sS -H "Authorization: Bearer pln_…" \
  -H "Content-Type: application/json" \
  -d '{"orderId":"…"}' \
  "https://planner.example/api/agent/v1/suggest/assign"

curl -sS -H "Authorization: Bearer pln_…" \
  -H "Content-Type: application/json" \
  -d '{"question":"как назначить машину"}' \
  "https://planner.example/api/agent/v1/suggest/explain"
```

