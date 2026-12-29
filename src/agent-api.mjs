import { projectTripFleet } from './fleet.mjs';
// Agent API v1 — чтение (этап 2, 29.11.2026).
// Узкий контракт /api/agent/v1/*: область/деньги как у cookie-сессии,
// без записи. Rate limit + лёгкий журнал agent_api_log.

import { randomUUID } from 'node:crypto';
import { accessOf, stripOrders, stripTrips } from './access.mjs';
import { hasPermission, rolesOf } from './permissions.mjs';

export const AGENT_RATE_PER_TOKEN = 60;
export const AGENT_RATE_PER_USER = 120;
export const AGENT_RATE_WINDOW_MS = 60_000;
export const AGENT_LIST_DEFAULT = 50;
export const AGENT_LIST_MAX = 100;
export const AGENT_SEARCH_MAX = 40;

// Скользящее окно в памяти процесса (достаточно для одного инстанса).
const rateBuckets = new Map();

export function migrateAgentApiLog(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_api_log (
    id TEXT PRIMARY KEY,
    token_id TEXT,
    user_id TEXT,
    method TEXT NOT NULL DEFAULT 'GET',
    path TEXT NOT NULL DEFAULT '',
    status INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    ip TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_agent_api_log_created ON agent_api_log(created_at);
  CREATE INDEX IF NOT EXISTS idx_agent_api_log_token ON agent_api_log(token_id);`);
}

export function logAgentApi(db, {
  tokenId = null, userId = null, method = 'GET', path = '',
  status = 0, durationMs = 0, ip = ''
} = {}) {
  try {
    db.prepare(`INSERT INTO agent_api_log(
      id, token_id, user_id, method, path, status, duration_ms, ip)
      VALUES(?,?,?,?,?,?,?,?)`).run(
      randomUUID(), tokenId, userId, String(method).slice(0, 12),
      String(path).slice(0, 200), Number(status) || 0,
      Math.max(0, Math.round(Number(durationMs) || 0)),
      String(ip || '').slice(0, 80));
  } catch { /* журнал не должен ломать ответ */ }
}

function touchBucket(key, limit) {
  const now = Date.now();
  let bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.start >= AGENT_RATE_WINDOW_MS) {
    bucket = { start: now, count: 0 };
    rateBuckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > limit) {
    return {
      ok: false,
      retryAfterSec: Math.max(1, Math.ceil((bucket.start + AGENT_RATE_WINDOW_MS - now) / 1000))
    };
  }
  return { ok: true };
}

export function checkAgentRateLimit({ tokenId, userId } = {}) {
  if (tokenId) {
    const tokenHit = touchBucket(`t:${tokenId}`, AGENT_RATE_PER_TOKEN);
    if (!tokenHit.ok) return tokenHit;
  }
  if (userId) {
    const userHit = touchBucket(`u:${userId}`, AGENT_RATE_PER_USER);
    if (!userHit.ok) return userHit;
  }
  return { ok: true };
}

export function buildAgentMeta(db, user, extra = {}) {
  const access = accessOf(db, user);
  return {
    userId: user.id,
    scope: access.scope?.all ? 'all' : (access.scope?.depts || []).join(',') || '',
    money: access.money,
    auth: 'pat',
    ...extra
  };
}

function canReadPlanner(user) {
  return hasPermission(user, 'planner:read');
}

function canReadOrders(user) {
  return hasPermission(user, 'orders:write')
    || hasPermission(user, 'orders:read')
    || hasPermission(user, 'planner:read');
}

function pageLimit(raw, fallback = AGENT_LIST_DEFAULT) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(AGENT_LIST_MAX, Math.floor(n));
}

function moneyOf(db, user) {
  return accessOf(db, user).money;
}

function fleetTrips(db,rows,money) {
  return stripTrips(projectTripFleet(db,rows),money);
}

function compactTrip(row) {
  return {
    id: row.id,
    orderId: row.order_id || null,
    orderNo: row.order_no || null,
    status: row.status,
    plate: row.vehicle_plate || null,
    trailerPlate: row.trailer_plate || null, trailerHistoryKnown: row.trailerHistoryKnown,
    driverName: row.driver_name || null,
    vehicleType: row.vehicle_type || null,
    customerName: row.customer_name || null,
    fromName: row.from_name || null,
    toName: row.to_name || null,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    distanceKm: row.distance_km ?? null,
    revenueVat: row.revenue_vat ?? null,
    onLineAt: row.on_line_at || null,
    unloadedAt: row.unloaded_at || null
  };
}

function compactOrder(row) {
  return {
    id: row.id,
    orderNo: row.order_no || null,
    status: row.status,
    stage: row.stage || null,
    customerName: row.customer_name || null,
    fromName: row.from_name || null,
    toName: row.to_name || null,
    windowFrom: row.window_from,
    windowTo: row.window_to,
    tripId: row.trip_id || null,
    rateVat: row.rate_vat ?? null,
    temperatureMode: row.temperature_mode || null,
    bodyType: row.body_type || null
  };
}

const TRIP_SELECT = `SELECT t.*, v.plate vehicle_plate, v.trailer_plate, v.driver_name,
    vt.name vehicle_type, f.name from_name, d.name to_name
  FROM trips t
  JOIN vehicles v ON v.id=t.vehicle_id
  JOIN vehicle_types vt ON vt.id=v.type_id
  JOIN zones f ON f.id=t.from_zone_id
  JOIN zones d ON d.id=t.to_zone_id`;

const ORDER_SELECT = `SELECT o.*, f.name from_name, z.name to_name
  FROM orders o
  JOIN zones f ON f.id=o.from_zone_id
  JOIN zones z ON z.id=o.to_zone_id`;

export function agentSearch(db, user, { q = '', limit } = {}) {
  if (!canReadPlanner(user)) return { ok: false, status: 403, error: 'Нет права planner:read' };
  const query = String(q || '').trim().slice(0, 80);
  if (query.length < 2) return { ok: false, status: 422, error: 'q — минимум 2 символа' };
  const like = `%${query.replace(/[%_]/g, '')}%`;
  const cap = Math.min(AGENT_SEARCH_MAX, pageLimit(limit, 20));
  const money = moneyOf(db, user);

  const trips = fleetTrips(db,db.prepare(`${TRIP_SELECT}
    WHERE t.status <> 'rejected'
      AND (v.plate LIKE ? COLLATE NOCASE
        OR IFNULL(v.trailer_plate,'') LIKE ? COLLATE NOCASE
        OR IFNULL(t.customer_name,'') LIKE ? COLLATE NOCASE
        OR IFNULL(t.order_no,'') LIKE ? COLLATE NOCASE
        OR f.name LIKE ? COLLATE NOCASE OR d.name LIKE ? COLLATE NOCASE)
    ORDER BY t.starts_at DESC LIMIT ?`).all(like, like, like, like, like, like, cap), money)
    .map(compactTrip);

  const orders = canReadOrders(user)
    ? stripOrders(db.prepare(`${ORDER_SELECT}
      WHERE o.deleted_at IS NULL
        AND (IFNULL(o.order_no,'') LIKE ? COLLATE NOCASE
          OR IFNULL(o.customer_name,'') LIKE ? COLLATE NOCASE
          OR f.name LIKE ? COLLATE NOCASE OR z.name LIKE ? COLLATE NOCASE)
      ORDER BY o.window_from DESC LIMIT ?`).all(like, like, like, like, cap), money)
      .map(compactOrder)
    : [];

  const vehicles = db.prepare(`SELECT v.id, v.plate, v.trailer_plate, v.driver_name, vt.name type_name
    FROM vehicles v JOIN vehicle_types vt ON vt.id=v.type_id
    WHERE (v.plate LIKE ? COLLATE NOCASE
        OR IFNULL(v.trailer_plate,'') LIKE ? COLLATE NOCASE
        OR IFNULL(v.driver_name,'') LIKE ? COLLATE NOCASE)
    ORDER BY v.plate LIMIT ?`).all(like, like, like, Math.min(20, cap))
    .map(row => ({
      id: row.id, plate: row.plate, trailerPlate: row.trailer_plate,
      driverName: row.driver_name, typeName: row.type_name
    }));

  return {
    ok: true,
    data: { q: query, trips, orders, vehicles },
    meta: buildAgentMeta(db, user, { counts: {
      trips: trips.length, orders: orders.length, vehicles: vehicles.length
    } })
  };
}

export function agentListOrders(db, user, { status, q, limit, offset } = {}) {
  if (!canReadOrders(user)) return { ok: false, status: 403, error: 'Нет права на заявки' };
  const money = moneyOf(db, user);
  const cap = pageLimit(limit);
  const skip = Math.max(0, Number(offset) || 0);
  const st = String(status || '').trim();
  const query = String(q || '').trim().slice(0, 80);
  const like = query ? `%${query.replace(/[%_]/g, '')}%` : '';
  const rows = stripOrders(db.prepare(`${ORDER_SELECT}
    WHERE o.deleted_at IS NULL
      AND (?='' OR o.status=?)
      AND (?='' OR IFNULL(o.order_no,'') LIKE ? COLLATE NOCASE
        OR IFNULL(o.customer_name,'') LIKE ? COLLATE NOCASE
        OR f.name LIKE ? COLLATE NOCASE OR z.name LIKE ? COLLATE NOCASE)
    ORDER BY o.window_from DESC LIMIT ? OFFSET ?`)
    .all(st, st, like, like, like, like, like, cap, skip), money)
    .map(compactOrder);
  return {
    ok: true,
    data: { items: rows, limit: cap, offset: skip },
    meta: buildAgentMeta(db, user)
  };
}

export function agentGetOrder(db, user, orderId) {
  if (!canReadOrders(user)) return { ok: false, status: 403, error: 'Нет права на заявки' };
  const row = db.prepare(`${ORDER_SELECT} WHERE o.id=? AND o.deleted_at IS NULL`).get(orderId);
  if (!row) return { ok: false, status: 404, error: 'Заявка не найдена' };
  const [item] = stripOrders([row], moneyOf(db, user)).map(compactOrder);
  return { ok: true, data: item, meta: buildAgentMeta(db, user) };
}

export function agentListTrips(db, user, { status, q, limit, offset } = {}) {
  if (!canReadPlanner(user)) return { ok: false, status: 403, error: 'Нет права planner:read' };
  const money = moneyOf(db, user);
  const cap = pageLimit(limit);
  const skip = Math.max(0, Number(offset) || 0);
  const st = String(status || '').trim();
  const query = String(q || '').trim().slice(0, 80);
  const like = query ? `%${query.replace(/[%_]/g, '')}%` : '';
  const rows = fleetTrips(db,db.prepare(`${TRIP_SELECT}
    WHERE (?='' OR t.status=?)
      AND (?='' OR v.plate LIKE ? COLLATE NOCASE
        OR IFNULL(t.customer_name,'') LIKE ? COLLATE NOCASE
        OR IFNULL(t.order_no,'') LIKE ? COLLATE NOCASE
        OR f.name LIKE ? COLLATE NOCASE OR d.name LIKE ? COLLATE NOCASE)
    ORDER BY t.starts_at DESC LIMIT ? OFFSET ?`)
    .all(st, st, like, like, like, like, like, like, cap, skip), money)
    .map(compactTrip);
  return {
    ok: true,
    data: { items: rows, limit: cap, offset: skip },
    meta: buildAgentMeta(db, user)
  };
}

const tripStatuses = new Set(['plan', 'run', 'unloaded', 'done', 'paid', 'rejected']);
const dispatchSteps = new Set(['logist_confirm', 'entered_1c', 'driver_notified', 'on_line',
  'defer_1c', '1c_updated', 'docs_checked']);

// UTC в SQLite записан без часового пояса. Не отдаём произвольные строки из тела PATCH.
function eventTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?$/.test(value)) return null;
  const ms = Date.parse(value.replace(' ', 'T') + (/(Z|[+-]\d\d:\d\d)$/.test(value) ? '' : 'Z'));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function historyEvent(row) {
  let body = {};
  try { body = JSON.parse(row.details_json) || {}; } catch { /* старый журнал без JSON */ }
  const gps = row.action === 'gps-autofact';
  const driver = row.action === 'driver-step';
  const event = {
    recordedAt: eventTime(row.created_at), action: row.action, entity: row.entity,
    source: gps ? 'gps' : driver ? 'driver' : row.user_id ? 'employee' : 'unknown',
    actorName: gps ? null : driver ? (typeof body.driver === 'string' ? body.driver.slice(0, 160) : null)
      : row.full_name || null
  };
  // Статус в запросе не доказывает переход. PATCH может повторять старое значение.
  if (row.entity === 'trip' && ['create', 'update'].includes(row.action)) {
    if (tripStatuses.has(body.status)) event.requestedStatus = body.status;
    if (body.confirmEarly === true) event.confirmEarly = true;
    if (eventTime(body.factAt)) event.factAt = eventTime(body.factAt);
  }
  if (gps && tripStatuses.has(body.became)) event.resultStatus = body.became;
  if (row.action === 'arrived') event.factAt = eventTime(body.at);
  if (row.action === 'dispatch_step' && dispatchSteps.has(body.step)) event.step = body.step;
  if (row.entity !== 'trip') {
    event.stopSeq = row.seq;
    event.stopKind = row.kind;
    if (driver && ['arr', 'dep'].includes(body.phase)) event.phase = body.phase;
    if (row.entity === 'trip_stop' && row.action === 'update') {
      for (const key of ['actualArrival', 'workStartedAt', 'workFinishedAt', 'actualDeparture']) {
        if (body[key] === null || body[key] === '') event[key] = null;
        else if (eventTime(body[key])) event[key] = eventTime(body[key]);
      }
    }
  }
  return event;
}

export function agentTripHistory(db, user, tripId, { offset = 0 } = {}) {
  if (!user?.active || user.deleted_at || Number(user.guest) || !canReadPlanner(user) ||
      !(rolesOf(user).includes('admin') || accessOf(db, user).sets.includes('log_head'))) {
    return { ok: false, status: 403, error: 'Нет доступа к истории рейса' };
  }
  const trip = db.prepare('SELECT id,status,unloaded_at FROM trips WHERE id=?').get(tripId);
  if (!trip) return { ok: false, status: 404, error: 'Рейс не найден' };
  const skip = Number(offset);
  if (!Number.isSafeInteger(skip) || skip < 0 || skip > 2147483647) {
    return { ok: false, status: 422, error: 'Некорректное смещение' };
  }
  const limit = 100;
  // Связь с точкой только по её сохранённому ID. Не подбираем автора по смене или времени.
  const select = table => `SELECT id,user_id,action,entity,entity_id,created_at,details_json FROM ${table}
    WHERE (entity='trip' AND entity_id=$trip AND action IN ('create','update','arrived','dispatch_step','gps-autofact'))
       OR (entity='trip_stop' AND entity_id IN (SELECT id FROM stops) AND action IN ('create','update'))
       OR (entity='stop' AND entity_id IN (SELECT id FROM stops) AND action='driver-step')`;
  const rows = db.prepare(`WITH stops AS (SELECT id,seq,kind FROM trip_stops WHERE trip_id=$trip),
    events AS (${select('audit_log')} UNION ${select('audit_log_archive')})
    SELECT e.*,u.full_name,s.seq,s.kind FROM events e
      LEFT JOIN users u ON u.id=e.user_id
      LEFT JOIN stops s ON e.entity<>'trip' AND s.id=e.entity_id
    ORDER BY e.created_at DESC,e.id DESC LIMIT $take OFFSET $skip`)
    .all({ $trip: tripId, $take: limit + 1, $skip: skip });
  return { ok: true, data: {
    tripId, status: trip.status, unloadedAt: eventTime(trip.unloaded_at),
    items: rows.slice(0, limit).map(historyEvent),
    nextOffset: rows.length > limit ? skip + limit : null
  }, meta: buildAgentMeta(db, user) };
}

export function agentGetTrip(db, user, tripId) {
  if (!canReadPlanner(user)) return { ok: false, status: 403, error: 'Нет права planner:read' };
  const row = db.prepare(`${TRIP_SELECT} WHERE t.id=?`).get(tripId);
  if (!row) return { ok: false, status: 404, error: 'Рейс не найден' };
  const [item] = fleetTrips(db,[row], moneyOf(db, user)).map(compactTrip);
  return { ok: true, data: item, meta: buildAgentMeta(db, user) };
}

export function agentGuides(db, user, guides, { id } = {}) {
  if (!canReadPlanner(user) && !rolesOf(user).length) {
    return { ok: false, status: 403, error: 'Нет доступа к инструкциям' };
  }
  const list = Array.isArray(guides) ? guides : [];
  const meta = buildAgentMeta(db, user);
  if (id) {
    const guide = list.find(item => item.id === id);
    if (!guide) return { ok: false, status: 404, error: 'Раздел не найден' };
    return {
      ok: true,
      data: {
        id: guide.id, title: guide.title, updated: guide.updated || null,
        html: guide.html || ''
      },
      meta
    };
  }
  return {
    ok: true,
    data: {
      items: list.map(item => ({
        id: item.id, title: item.title, updated: item.updated || null
      }))
    },
    meta
  };
}

export function agentContext(db, user) {
  const access = accessOf(db, user);
  const today = new Date().toISOString().slice(0, 10);
  let shift = null;
  try {
    const row = db.prepare(`SELECT kind FROM staff_shifts
      WHERE user_id=? AND day=? AND kind IN ('day','night') LIMIT 1`).get(user.id, today);
    if (row) shift = { day: today, kind: row.kind };
  } catch { /* нет таблицы смен */ }

  const openOrders = canReadOrders(user)
    ? db.prepare(`SELECT COUNT(*) n FROM orders
        WHERE deleted_at IS NULL AND status='new'`).get().n
    : null;
  const runTrips = canReadPlanner(user)
    ? db.prepare(`SELECT COUNT(*) n FROM trips WHERE status='run'`).get().n
    : null;
  const planTrips = canReadPlanner(user)
    ? db.prepare(`SELECT COUNT(*) n FROM trips WHERE status='plan'`).get().n
    : null;

  return {
    ok: true,
    data: {
      today,
      shift,
      access: {
        sets: access.sets, setTitles: access.setTitles, money: access.money,
        scope: access.scope, views: access.views
      },
      open: { newOrders: openOrders, tripsRun: runTrips, tripsPlan: planTrips },
      guest: Boolean(Number(user.guest))
    },
    meta: buildAgentMeta(db, user)
  };
}

export function agentNormsSummary(db, user) {
  const access = accessOf(db, user);
  const allowed = hasPermission(user, 'reports:read')
    || access.money === 'full'
    || rolesOf(user).some(role => ['manager', 'admin'].includes(role));
  if (!allowed) return { ok: false, status: 403, error: 'Нормативы — для отчётов / полного уровня денег' };

  let speed = null;
  try {
    const raw = db.prepare(`SELECT value FROM app_meta WHERE key='speed_norms'`).get()?.value;
    speed = raw ? JSON.parse(raw) : null;
  } catch { speed = null; }

  // Только безопасные поля — без внутренних эвристик/секретов.
  const safeSpeed = speed && typeof speed === 'object' ? {
    vt: speed.vt ?? null,
    ve: speed.ve ?? null,
    vroad: speed.vroad ?? null,
    reserveP50: speed.reserveP50 ?? null,
    reserveP80: speed.reserveP80 ?? null,
    disciplinePct: speed.disciplinePct ?? null,
    updatedAt: speed.updatedAt || speed.at || null
  } : null;

  return {
    ok: true,
    data: { speed: safeSpeed },
    meta: buildAgentMeta(db, user)
  };
}

// Чистка старых записей журнала (вызов из сторожа / вручную).
export function pruneAgentApiLog(db, keepDays = 30) {
  const days = Math.min(365, Math.max(7, Number(keepDays) || 30));
  return db.prepare(`DELETE FROM agent_api_log
    WHERE datetime(created_at) < datetime('now', ?)`).run(`-${days} days`).changes;
}

// ── Suggest (этап 3): без записи в боевые таблицы ──

export function bumpAgentSuggestCount(db, kind = 'assign') {
  const key = kind === 'explain' ? 'agent_suggest_explain_n' : 'agent_suggest_assign_n';
  try {
    db.prepare(`INSERT INTO app_meta(key, value) VALUES(?, '1')
      ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT)`).run(key);
  } catch { /* счётчик не критичен */ }
}

export function agentSuggestCounts(db) {
  const num = key => Number(db.prepare(`SELECT value FROM app_meta WHERE key=?`).get(key)?.value) || 0;
  return { assign: num('agent_suggest_assign_n'), explain: num('agent_suggest_explain_n') };
}

function canSuggestAssign(user) {
  return hasPermission(user, 'trips:write')
    || hasPermission(user, 'orders:write')
    || hasPermission(user, 'planner:read');
}

// rankFn(order, { limit }) → [{ vehicle, km, typeName, dominant, reasons }]
// передаётся из server.mjs (тот же контур, что ночные черновики).
export function agentSuggestAssign(db, user, { orderId, limit = 5 } = {}, { rankFn } = {}) {
  if (!canSuggestAssign(user)) {
    return { ok: false, status: 403, error: 'Нет права на подбор ТС' };
  }
  if (Number(user.guest)) {
    return { ok: false, status: 403, error: 'Гостю подбор недоступен' };
  }
  const id = String(orderId || '').trim();
  if (!id) return { ok: false, status: 422, error: 'Нужен orderId' };
  if (typeof rankFn !== 'function') {
    return { ok: false, status: 500, error: 'Подбор не подключен' };
  }
  const order = db.prepare(`SELECT o.*, f.name from_name, z.name to_name
    FROM orders o
    JOIN zones f ON f.id=o.from_zone_id JOIN zones z ON z.id=o.to_zone_id
    WHERE o.id=? AND o.deleted_at IS NULL`).get(id);
  if (!order) return { ok: false, status: 404, error: 'Заявка не найдена' };
  if (order.trip_id) {
    return {
      ok: true,
      data: {
        orderId: order.id,
        orderNo: order.order_no || null,
        alreadyAssigned: true,
        tripId: order.trip_id,
        candidates: [],
        note: 'У заявки уже есть рейс — подбор не нужен'
      },
      meta: buildAgentMeta(db, user)
    };
  }
  const ranked = rankFn(order, { limit: Math.min(10, Math.max(1, Number(limit) || 5)) }) || [];
  const candidates = ranked.map((item, index) => ({
    rank: index + 1,
    vehicleId: item.vehicle.id,
    plate: item.vehicle.plate,
    typeName: item.typeName || item.vehicle.type_name || null,
    emptyKm: Math.round(item.km),
    dominantType: Boolean(item.dominant),
    reasons: item.reasons || [`подгон ~${Math.round(item.km)} км`]
  }));
  bumpAgentSuggestCount(db, 'assign');
  return {
    ok: true,
    data: {
      orderId: order.id,
      orderNo: order.order_no || null,
      customerName: order.customer_name,
      fromName: order.from_name,
      toName: order.to_name,
      windowFrom: order.window_from,
      windowTo: order.window_to,
      bodyType: order.body_type || '',
      alreadyAssigned: false,
      candidates,
      note: candidates.length
        ? 'Рекомендация без записи — назначение делает человек в планере'
        : 'Подходящих свободных ТС не найдено (кузов, окно, подгон, график)'
    },
    meta: buildAgentMeta(db, user, { suggest: 'assign', count: candidates.length })
  };
}

export function agentSuggestExplain(db, user, {
  question = '', entityType = '', entityId = '', guides = []
} = {}, { kbSearch, kbSearchGuides } = {}) {
  if (!hasPermission(user, 'planner:read') && !rolesOf(user).length) {
    return { ok: false, status: 403, error: 'Нет доступа' };
  }
  const q = String(question || '').trim().slice(0, 400);
  if (q.length < 3) return { ok: false, status: 422, error: 'question — минимум 3 символа' };

  // Контекст сущности (факты, не LLM).
  const facts = [];
  const et = String(entityType || '').trim();
  const eid = String(entityId || '').trim();
  if (et === 'order' && eid) {
    const order = db.prepare(`SELECT o.*, f.name from_name, z.name to_name
      FROM orders o JOIN zones f ON f.id=o.from_zone_id JOIN zones z ON z.id=o.to_zone_id
      WHERE o.id=? AND o.deleted_at IS NULL`).get(eid);
    if (order) {
      facts.push({
        kind: 'order',
        text: `Заявка №${order.order_no || '—'} · ${order.customer_name}: `
          + `${order.from_name} → ${order.to_name}, окно ${order.window_from}…${order.window_to}, `
          + `статус ${order.status}${order.trip_id ? ', есть рейс' : ', без ТС'}`
      });
    }
  }
  if (et === 'trip' && eid) {
    const trip = db.prepare(`SELECT t.*, v.plate, f.name from_name, d.name to_name
      FROM trips t JOIN vehicles v ON v.id=t.vehicle_id
      JOIN zones f ON f.id=t.from_zone_id JOIN zones d ON d.id=t.to_zone_id
      WHERE t.id=?`).get(eid);
    if (trip) {
      facts.push({
        kind: 'trip',
        text: `Рейс ${trip.plate} · ${trip.customer_name}: ${trip.from_name} → ${trip.to_name}, `
          + `${trip.starts_at}…${trip.ends_at}, статус ${trip.status}`
      });
    }
  }

  let kbHits = [];
  let guideHits = [];
  try {
    const articles = db.prepare(`SELECT id, question, answer, section, source
      FROM kb_articles ORDER BY updated_at DESC LIMIT 500`).all();
    if (typeof kbSearch === 'function') {
      kbHits = kbSearch(articles, q, 5).map(item => ({
        id: item.article.id,
        question: item.article.question,
        answer: item.article.answer,
        section: item.article.section || '',
        score: item.score
      }));
    }
  } catch { /* kb может отсутствовать */ }
  if (typeof kbSearchGuides === 'function' && Array.isArray(guides)) {
    guideHits = kbSearchGuides(guides, q, 3).map(item => ({
      id: item.guide.id,
      title: item.guide.title,
      updated: item.guide.updated || null,
      score: item.score,
      excerpt: String(item.guide.html || '').replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ').trim().slice(0, 400)
    }));
  }

  const parts = [];
  for (const fact of facts) parts.push(fact.text);
  if (kbHits[0]) parts.push(`Из базы знаний: ${kbHits[0].question} — ${kbHits[0].answer}`);
  else if (guideHits[0]) parts.push(`Из инструкции «${guideHits[0].title}»: ${guideHits[0].excerpt}`);
  if (!parts.length) {
    parts.push('По запросу в фактах, базе знаний и инструкциях ничего не найдено. '
      + 'Уточните формулировку или откройте «?» в планере.');
  }

  bumpAgentSuggestCount(db, 'explain');
  return {
    ok: true,
    data: {
      question: q,
      answer: parts.join('\n\n'),
      facts,
      kb: kbHits,
      guides: guideHits,
      note: 'Шаблонный ответ по фактам/KB/GUIDES без внешнего LLM'
    },
    meta: buildAgentMeta(db, user, {
      suggest: 'explain',
      kbHits: kbHits.length,
      guideHits: guideHits.length
    })
  };
}
