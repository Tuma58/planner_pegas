import {plDay,plAttendance} from './pl.mjs';
import { fleetTimeline, trailerAt } from './fleet.mjs';
import { checkTruck, plateKey } from './fleet-registration.mjs';
import {vehicleHours,ratios,hourTotals,emptyHours} from './report-hours.mjs';
import {mileageReport} from './mileage-report.mjs';
import { randomUUID } from 'node:crypto';
import { calcSettings, tripNet } from './money.mjs';
import { scheduleAttendanceFor } from './schedule.mjs';
import { audit, settingsObject } from './db.mjs';
import { crewNorms, effectiveArrival, effectiveFinish, markOverlapCuts, tripFundBreakdown } from './crew-fund.mjs';
import { directionGoals } from '../public/assets/goals-core.js';

export const TRIP_STATUS = {
  plan: 'plan', run: 'run', unl: 'unloaded', unloaded: 'unloaded',
  done: 'done', pay: 'paid', paid: 'paid', rej: 'rejected', rejected: 'rejected'
};

export function resolveZone(db, value) {
  const normalized = String(value || '').trim();
  if (!normalized) return null;
  return db.prepare(`SELECT z.* FROM zones z WHERE z.name=? COLLATE NOCASE
    UNION ALL
    SELECT z.* FROM zone_aliases a JOIN zones z ON z.id=a.zone_id
    WHERE a.alias=? COLLATE NOCASE LIMIT 1`).get(normalized, normalized) || null;
}

// Транзитное время рейса: движение (50 км/ч) + две грузовые операции
// (по 2 ч), сумма × 1,5 — запас включает отдых водителя, после ends_at
// сцепка готова к следующему рейсу.
export function transitHours(distanceKm, calculation = {}, operations = 2) {
  const km = Number(distanceKm || 0);
  const live = calculation.liveSpeeds;
  if (live && (live.vroad || live.mid)) {
    // Живой транзит (этап 2 проекта «Скорости», 22.09): дорожная
    // скорость из отметок парка по дальности плеча (короткое — город,
    // дальнее — трасса; отдых уже внутри медиан), ворота — средние
    // живые, поверх — только запас надёжности обещания (рычаг
    // руководителя transitReservePct; ноль — осознанное «без запаса»).
    const speed = (km < 200 ? live.short : km <= 600 ? live.mid : live.long)
      || live.vroad || live.mid;
    const perOperation = live.gateH || Number(calculation.handlingHoursPerOperation || 2);
    const reserve = 1 + Math.max(0, Number(calculation.transitReservePct ?? 10)) / 100;
    return (km / speed + operations * perOperation) * reserve;
  }
  // Скорости ещё не выучены — прежняя формула из настроек калькуляции.
  const speed = Number(calculation.techSpeedKmh || 50);
  const perOperation = Number(calculation.handlingHoursPerOperation || 2);
  const factor = Number(calculation.transitFactor || 1.5);
  return (km / speed + operations * perOperation) * factor;
}

// Зонное плечо часов дороги — средний этаж каскада умного транзита
// (28.10, кейс №5781: Новосибирск грузится каждый раз с нового адреса
// Москвы, адресные пары копят по одному образцу и отвергаются порогом
// «≥2», транзит падал на скоростную формулу — обещание 126 ч при живом
// факте плеча 91 ч). Медиану часов чистых рейсов пары ГЕОЗОН адресов
// пишет rebuildTransitFacts под ключом zone:...; внутризонная пара
// слишком разнородна (Москва→Москва — и 20, и 600 км) и не считается.
// Коридор физики к значению прикладывает читатель (smartTransitHoursFor),
// у которого есть километраж конкретной заявки.
export function zoneLegHours(db, fromAddressId, toAddressId) {
  if (!fromAddressId || !toAddressId) return null;
  const zoneOf = db.prepare('SELECT zone_id FROM addresses WHERE id=?');
  const from = zoneOf.get(fromAddressId)?.zone_id;
  const to = zoneOf.get(toAddressId)?.zone_id;
  if (!from || !to || from === to) return null;
  const row = db.prepare(`SELECT median_hours h, hour_samples s FROM leg_fact_km
    WHERE key=?`).get(`zone:${[from, to].sort().join('|')}`);
  return row && row.s >= 3 && row.h > 0 ? row.h : null;
}

// Зонное плечо КИЛОМЕТРОВ — тот же средний этаж для плановых км (28.10,
// вторая серия кейса №5781: честные одометры дальних рейсов есть у 87%,
// но адресные пары редких направлений не копят 2 образцов — план падал
// на прямую × средний коэффициент и завышал Новосибирск на ~400 км).
// Медиану пишет rebuildLegFacts в колонку median_km строк zone:…;
// коридор прямой (×1,05…×1,65) прикладывает читатель по своей паре.
export function zoneLegKm(db, fromAddressId, toAddressId) {
  if (!fromAddressId || !toAddressId) return null;
  const zoneOf = db.prepare('SELECT zone_id FROM addresses WHERE id=?');
  const from = zoneOf.get(fromAddressId)?.zone_id;
  const to = zoneOf.get(toAddressId)?.zone_id;
  if (!from || !to || from === to) return null;
  const row = db.prepare(`SELECT median_km km, samples s FROM leg_fact_km
    WHERE key=?`).get(`zone:${[from, to].sort().join('|')}`);
  return row && row.s >= 3 && row.km > 0 ? row.km : null;
}

// Перецеп на маршруте: идущий рейс продолжает другой тягач — звено
// прежнего закрывается моментом передачи (координаты из последней
// позиции, CAN-одометр от вызывающего), звено нового открывается.
// ЕДИНАЯ точка всех путей замены ТС на идущем рейсе: назначение заявки,
// карточка рейса/Гант, внештатная ситуация в контроле на линии (до
// 29.10 звенья рвал только путь назначения — 92 замены за 45 дней
// прошли мимо, и выручка целиком уходила последнему тягачу). Доли
// выручки по звеньям делит ночной collectSegmentEconomy.
// trip — строка trips ДО замены (прежний vehicle_id), next — строка
// нового ТС; одометры передаёт вызывающий (у сервера есть canOdometerKm).
export function relayTripSegments(db, trip, next, { prevOdo = null, nextOdo = null, note = '' } = {}) {
  const handoverIso = new Date().toISOString();
  const pos = db.prepare(`SELECT latitude, longitude FROM vehicle_positions
    WHERE vehicle_id=?`).get(trip.vehicle_id);
  const open = db.prepare(`SELECT id FROM trip_segments
    WHERE trip_id=? AND ended_at IS NULL`).get(trip.id);
  if (open) {
    db.prepare(`UPDATE trip_segments SET ended_at=?, handover_lat=?, handover_lon=?,
      odo_end=? WHERE id=?`).run(handoverIso, pos?.latitude ?? null,
      pos?.longitude ?? null, prevOdo, open.id);
  } else {
    // Первое звено — ретроспективно, от фактического выезда.
    const firstDep = db.prepare(`SELECT MIN(actual_departure) v FROM trip_stops
      WHERE trip_id=? AND kind='P' AND actual_departure IS NOT NULL`).get(trip.id)?.v;
    const prevDriver = db.prepare('SELECT driver_name FROM vehicles WHERE id=?')
      .get(trip.vehicle_id)?.driver_name || '';
    db.prepare(`INSERT INTO trip_segments(id,trip_id,vehicle_id,driver_name,
        started_at,ended_at,handover_lat,handover_lon,odo_end,note)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(), trip.id, trip.vehicle_id,
      prevDriver, firstDep || trip.on_line_at || trip.starts_at, handoverIso,
      pos?.latitude ?? null, pos?.longitude ?? null, prevOdo,
      'звено закрыто заменой ТС на маршруте');
  }
  db.prepare(`INSERT INTO trip_segments(id,trip_id,vehicle_id,driver_name,started_at,odo_start,note)
    VALUES(?,?,?,?,?,?,?)`).run(randomUUID(), trip.id, next.id,
    next.driver_name || '', handoverIso, nextOdo, note);
  return handoverIso;
}

function routeDistance(db, fromId, toId) {
  if (fromId === toId) return 40;
  return Number(db.prepare(`SELECT distance_km FROM route_rates
    WHERE (from_zone_id=? AND to_zone_id=?) OR (from_zone_id=? AND to_zone_id=?)
    ORDER BY CASE WHEN from_zone_id=? THEN 0 ELSE 1 END LIMIT 1`)
    .get(fromId, toId, toId, fromId, fromId)?.distance_km || 500);
}

function isoDate(value, field) {
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) throw Object.assign(new Error(`Некорректное поле ${field}`), { status: 422 });
  return new Date(millis).toISOString();
}

export function importTripsFrom1C(db, rows, user) {
  if (!Array.isArray(rows)) throw Object.assign(new Error('Ожидается массив записей'), { status: 422 });
  const settings = settingsObject(db).calculation;
  const result = { imported: 0, updated: 0, skipped: 0, errors: [] };
  const defaultType = db.prepare(`SELECT id FROM vehicle_types WHERE name='Тушевоз'`).get()?.id;
  const findVehicle = db.prepare('SELECT * FROM vehicles WHERE plate=? COLLATE NOCASE');
  const insertVehicle = db.prepare(`INSERT INTO vehicles(
    id,plate,type_id,driver_name,trailer_plate,zone_id,status,external_id)
    VALUES(?,?,?,?,?,?, 'work',?)`);
  const findTrip = db.prepare('SELECT id FROM trips WHERE external_id=?');
  const insertTrip = db.prepare(`INSERT INTO trips(
    id,vehicle_id,customer_name,from_zone_id,to_zone_id,from_point,to_point,starts_at,ends_at,
    distance_km,revenue_vat,status,external_id,source_system,created_by,updated_by)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const updateTrip = db.prepare(`UPDATE trips SET vehicle_id=?,customer_name=?,from_zone_id=?,to_zone_id=?,
    from_point=?,to_point=?,starts_at=?,ends_at=?,distance_km=?,revenue_vat=?,status=?,source_system='1c',
    updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`);

  db.exec('BEGIN IMMEDIATE');
  try {
    rows.forEach((row, index) => {
      try {
        if (!row?.id) throw new Error('id обязателен');
        const from = resolveZone(db, row.zoneFrom ?? row.from);
        const to = resolveZone(db, row.zoneTo ?? row.to);
        if (!from || !to) throw new Error('не распознана геозона/город');
        const plate = String(row.truck || '').trim();
        if (!plate) throw new Error('truck обязателен');
        let vehicle = findVehicle.get(plate) || db.prepare('SELECT id,plate,sold_on FROM vehicles').all()
          .find(item => plateKey(item.plate) === plateKey(plate));
        if (!vehicle) {
          const invalid = checkTruck(db,plate);
          if (invalid) throw Error(invalid);
          const requestedType = db.prepare('SELECT id FROM vehicle_types WHERE name=?').get(row.type || '')?.id;
          const id = randomUUID();
          insertVehicle.run(
            id, plate, requestedType || defaultType, String(row.driver || ''), '',
            from.id, `1c:vehicle:${plate.toLocaleLowerCase('ru-RU')}`);
          audit(db,user,'create','vehicle',id,{plate,source:'1C'});
          vehicle = findVehicle.get(plate);
        }
        const startsAt = isoDate(row.depDate, 'depDate');
        if (vehicle.sold_on && startsAt>=reportBoundary(vehicle.sold_on,'from')) throw Error('ТС продано');
        const distance = Number(row.km) > 0 ? Number(row.km) : routeDistance(db, from.id, to.id);
        const endsAt = row.doneDate
          ? isoDate(row.doneDate, 'doneDate')
          : new Date(Date.parse(startsAt) + transitHours(distance, settings) * 3_600_000).toISOString();
        if (Date.parse(endsAt) <= Date.parse(startsAt)) {
          throw new Error('doneDate должна быть позже depDate');
        }
        const externalId = `1c:${row.id}`;
        const current = findTrip.get(externalId);
        // Пункт из выгрузки сохраняется как есть: если это не имя зоны — маршрут
        // будет показан «из пункта в пункт» при неизменной зональной аналитике.
        const fromPoint = String(row.zoneFrom ?? row.from ?? '').trim();
        const toPoint = String(row.zoneTo ?? row.to ?? '').trim();
        const values = [
          vehicle.id, String(row.client || ''), from.id, to.id,
          fromPoint === from.name ? '' : fromPoint, toPoint === to.name ? '' : toPoint,
          startsAt, endsAt, distance, Number(row.revenue || 0), TRIP_STATUS[row.status] || 'plan'
        ];
        if (current) {
          updateTrip.run(...values, user.id, current.id);
          result.updated += 1;
        } else {
          insertTrip.run(randomUUID(), ...values, externalId, '1c', user.id, user.id);
          result.imported += 1;
        }
      } catch (error) {
        result.skipped += 1;
        if (result.errors.length < 50) result.errors.push({ index, id: row?.id || null, error: error.message });
      }
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return result;
}

export function importTelematics(db, records, user) {
  if (!Array.isArray(records)) throw Object.assign(new Error('Ожидается массив записей'), { status: 422 });
  const result = { matched: 0, kmUpdated: 0, statusUpdated: 0, skipped: 0 };
  const find = db.prepare(`SELECT * FROM trips WHERE id=? OR external_id=? OR external_id=? LIMIT 1`);
  const update = db.prepare(`UPDATE trips SET actual_distance_km=?,distance_km=?,status=?,
    unloaded_at=?,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of records) {
      const rideId = String(row?.rideId || row?.id || '');
      const trip = find.get(rideId, rideId, `1c:${rideId}`);
      if (!trip) {
        result.skipped += 1;
        continue;
      }
      const km = Number(row.km) > 0 ? Math.round(Number(row.km)) : trip.actual_distance_km;
      const status = row.status ? (TRIP_STATUS[row.status] || trip.status) : trip.status;
      const unloadedAt = row.unloadedAt ? isoDate(row.unloadedAt, 'unloadedAt') : trip.unloaded_at;
      update.run(km, km || trip.distance_km, status, unloadedAt, user.id, trip.id);
      if (trip.order_id) {
        const stage = ({ plan: 2, run: 3, unloaded: 4, done: 5, paid: 5, rejected: 1 })[status] || 2;
        db.prepare(`UPDATE orders SET stage=?,status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
          .run(stage, status === 'rejected' ? 'new' : 'planned', trip.order_id);
      }
      result.matched += 1;
      if (Number(row.km) > 0) result.kmUpdated += 1;
      if (row.status) result.statusUpdated += 1;
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return result;
}

// Нормативы на АКТИВНЫЙ день по должности — для план/факта в отчёте
// «Показатели сотрудников». Значения по умолчанию; подстраиваются под
// предприятие правкой этой таблицы.
// Расчёт от суточных целей (60 отправок и 5 млн выгрузок в день) и штата
// смены: продажи 2, логист 1, диспетчер 2. Смены чередуются, поэтому за
// свой активный день состав пропускает ВЕСЬ суточный объём — норматив
// на активный день сотрудника равен суточной цели, делённой на штат смены.
// Факты прода 18–19.08: отправок 48–62, выгрузок 5,3–5,9 млн, шагов
// чек-листа 356–371/день, фактов на линии до 381/день — цели достижимы.
export const STAFF_PLANS = {
  sales: { label: 'Планирование', metrics: [
    ['orderCreate', 'Заявок внесено', 35],
    ['ordersSum', 'Сумма внесённого, ₽', 2_900_000],
    ['orderAssign', 'Назначено ТС', 8]
  ] },
  logist: { label: 'Логист', metrics: [
    ['orderAssign', 'Назначено ТС', 60],
    ['dispatchSteps', 'Подтверждений/шагов', 60],
    ['orderUpdate', 'Правок заявок', 15]
  ] },
  dispatcher: { label: 'Диспетчер', metrics: [
    ['dispatchSteps', 'Шагов чек-листа', 120],
    ['stopFacts', 'Фактов на линии', 150],
    ['marks', 'Отметок контроля', 12]
  ] },
  resource: { label: 'Ресурс', metrics: [
    ['dispositions', 'Диспозиций', 5],
    ['marks', 'Отметок явки/задач', 3],
    ['tripEdits', 'Правок парка/рейсов', 5]
  ] }
};

// Показатели сотрудников: нагрузка каждого за период [fromDay..toDay]
// (from включительно, to — исключая, как в остальных отчётах). Источники:
// журнал аудита (все действия, кроме входов),
// отметки задач (там автор — имя смены), сообщения чата и внесённые заявки
// с суммами ставок. Роль не группируем — на проде права шире должностей.
export function staffReport(db, fromDay, toDay) {
  const fromTs = `${fromDay} 00:00:00`;
  const toEx = `${toDay} 00:00:00`;
  const byId = new Map();
  const rowOf = (id, name) => {
    const key = String(name || '').trim() || id || '—';
    if (!byId.has(key)) {
      byId.set(key, { name: key, activeDays: 0, total: 0, orderCreate: 0, orderUpdate: 0,
        orderAssign: 0, ordersSum: 0, dispatchSteps: 0, stopFacts: 0, tripEdits: 0,
        dispositions: 0, routes: 0, files: 0, marks: 0, chat: 0 });
    }
    return byId.get(key);
  };
  const jobRoles = new Map(db.prepare(`SELECT full_name, job_role, id FROM users`).all()
    .map(row => [row.full_name, { jobRole: row.job_role || '', userId: row.id }]));
  for (const r of db.prepare(`
    SELECT u.full_name name, COUNT(*) total,
      COUNT(DISTINCT date(a.created_at)) activeDays,
      SUM(a.entity='order' AND a.action='create') orderCreate,
      SUM(a.entity='order' AND a.action='update') orderUpdate,
      SUM(a.entity='order' AND a.action='assign') orderAssign,
      SUM(a.entity='trip' AND a.action='dispatch_step') dispatchSteps,
      SUM(a.entity='trip_stop' OR (a.entity='trip' AND a.action='arrived')) stopFacts,
      SUM(a.entity='trip' AND a.action IN ('create','update','delete')) tripEdits,
      SUM(a.entity='disposition') dispositions,
      SUM(a.entity='route') routes,
      SUM(a.entity='order-file') files
    FROM audit_log a JOIN users u ON u.id=a.user_id
    WHERE a.created_at >= ? AND a.created_at < ? AND a.entity <> 'session'
    GROUP BY a.user_id`).all(fromTs, toEx)) {
    Object.assign(rowOf(null, r.name), { ...r, name: rowOf(null, r.name).name });
  }
  for (const r of db.prepare(`SELECT done_by name, COUNT(*) c FROM task_marks
    WHERE day >= ? AND day < ? GROUP BY done_by`).all(fromDay, toDay)) {
    rowOf(null, r.name).marks += r.c;
  }
  for (const r of db.prepare(`SELECT author_name name, COUNT(*) c FROM messages
    WHERE created_at >= ? AND created_at < ? AND kind='user' AND author_name <> '' GROUP BY author_name`)
    .all(fromTs, toEx)) {
    rowOf(null, r.name).chat += r.c;
  }
  for (const r of db.prepare(`SELECT u.full_name name, SUM(o.rate_vat) s FROM orders o
    JOIN users u ON u.id=o.created_by
    WHERE o.created_at >= ? AND o.created_at < ? GROUP BY o.created_by`).all(fromTs, toEx)) {
    rowOf(null, r.name).ordersSum += Number(r.s || 0);
  }
  // Свежесть отметок контроля: разница между временем факта (какое
  // проставили) и моментом внесения. Отслеживание в реальном времени
  // против «оформления истории» в конце смены.
  const lagsByName = new Map();
  for (const r of db.prepare(`SELECT u.full_name name, s.actual_arrival fact, s.updated_at entered
    FROM trip_stops s JOIN users u ON u.id=s.updated_by
    WHERE s.actual_arrival IS NOT NULL AND s.updated_at >= ? AND s.updated_at < ?`)
    .all(fromTs, toEx)) {
    const lag = (Date.parse(String(r.entered).replace(' ', 'T') + 'Z') - Date.parse(r.fact)) / 3_600_000;
    if (!Number.isFinite(lag) || lag < -0.2) continue;
    if (!lagsByName.has(r.name)) lagsByName.set(r.name, []);
    lagsByName.get(r.name).push(lag);
  }
  for (const [name, lags] of lagsByName) {
    lags.sort((a, b) => a - b);
    const row = rowOf(null, name);
    row.factMarks = lags.length;
    row.factRealtime = lags.filter(h => h <= 0.5).length;
    row.factLagMedianH = Math.round(lags[Math.floor(lags.length / 2)] * 10) / 10;
  }
  // Точность и плотность назначений логистов: по цепочкам назначений
  // заявок — доля «с первого раза» и стыковочный зазор машины перед
  // финально назначенным рейсом (сколько сцепка ждала между рейсами).
  const nameById = new Map(db.prepare('SELECT id, full_name FROM users').all()
    .map(row => [row.id, row.full_name]));
  const assignChains = new Map();
  for (const row of db.prepare(`SELECT user_id, entity_id order_id, created_at, details_json
    FROM audit_log WHERE action='assign' AND entity='order' AND created_at >= ? AND created_at < ?
    ORDER BY entity_id, created_at`).all(fromTs, toEx)) {
    if (!assignChains.has(row.order_id)) assignChains.set(row.order_id, []);
    assignChains.get(row.order_id).push(row);
  }
  const logistAgg = new Map();
  for (const chain of assignChains.values()) {
    for (const row of chain) {
      const name = nameById.get(row.user_id) || '—';
      const agg = logistAgg.get(name) || { touched: 0, firstTry: 0, gaps: [] };
      logistAgg.set(name, agg);
    }
    const participants = new Set(chain.map(row => nameById.get(row.user_id) || '—'));
    for (const name of participants) {
      const agg = logistAgg.get(name);
      agg.touched += 1;
      if (chain.length === 1) agg.firstTry += 1;
    }
    const last = chain[chain.length - 1];
    let tripId = null;
    try { tripId = JSON.parse(last.details_json).tripId; } catch { /* старые записи */ }
    if (!tripId) continue;
    const trip = db.prepare(`SELECT vehicle_id, starts_at, status FROM trips WHERE id=?`).get(tripId);
    if (!trip || trip.status === 'rejected') continue;
    const prevEnd = db.prepare(`SELECT MAX(COALESCE(unloaded_at, ends_at)) e FROM trips
      WHERE vehicle_id=? AND status<>'rejected' AND id<>? AND COALESCE(unloaded_at, ends_at) <= ?`)
      .get(trip.vehicle_id, tripId, trip.starts_at).e;
    if (!prevEnd) continue;
    const gapH = (Date.parse(trip.starts_at) - Date.parse(String(prevEnd).replace(' ', 'T') +
      (String(prevEnd).includes('Z') ? '' : 'Z'))) / 3_600_000;
    if (Number.isFinite(gapH) && gapH >= 0 && gapH < 240) {
      logistAgg.get(nameById.get(last.user_id) || '—').gaps.push(gapH);
    }
  }
  for (const [name, agg] of logistAgg) {
    if (!agg.touched) continue;
    const row = rowOf(null, name);
    row.assignOrders = agg.touched;
    row.assignFirstTryPct = Math.round(agg.firstTry / agg.touched * 100);
    agg.gaps.sort((a, b) => a - b);
    row.assignGapMedianH = agg.gaps.length
      ? Math.round(agg.gaps[Math.floor(agg.gaps.length / 2)] * 10) / 10 : null;
    row.assignGapCount = agg.gaps.length;
  }
  // Этап 3 перестройки Ресурса (24.09): сверхвахта водителей к доплате —
  // дни РВ из табеля (работал, когда по плану графика/вахте — отдых).
  // Табель ограничен 62 днями — длинный период честно урезаем с хвоста.
  let overworkDrivers = [];
  try {
    const capFrom = (Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86_400_000 > 62
      ? new Date(Date.parse(`${toDay}T00:00:00Z`) - 62 * 86_400_000).toISOString().slice(0, 10)
      : fromDay;
    const sheet = attendanceTimesheet(db, capFrom, toDay);
    overworkDrivers = sheet.rows
      .map(row => ({ name: row.name, plate: row.plate,
        rvDays: row.totals['РВ'] || 0, workDays: (row.totals['Я'] || 0) + (row.totals['РВ'] || 0) }))
      .filter(row => row.rvDays > 0)
      .sort((a, b) => b.rvDays - a.rvDays);
  } catch { /* табель не собрался — секция просто пустая */ }
  // Стыковка по назначающим (28.09): кто создаёт следующий рейс до
  // выгрузки, а кто после — за период отчёта.
  let nextAssigners = [];
  try {
    nextAssigners = nextAssignersReport(db, `${fromDay}T00:00:00.000Z`, `${toDay}T00:00:00.000Z`);
  } catch { /* секция просто пустая */ }
  // ── План-факт смен офиса (этап 3 «Сотрудников», 08.10) ──
  // План — график из карточки сотрудника (staff_shifts), факт — вход
  // в планер в день смены (ночная засчитывается и входом следующим
  // утром: смена 20–08 переходит через полночь).
  const todayIso = new Date().toISOString().slice(0, 10);
  const loginDays = new Map();
  for (const row of db.prepare(`SELECT user_id, date(created_at) d FROM audit_log
      WHERE action='login' AND created_at >= ? AND created_at < datetime(?, '+1 day')
      GROUP BY user_id, d`).all(fromTs, toEx)) {
    if (!loginDays.has(row.user_id)) loginDays.set(row.user_id, new Set());
    loginDays.get(row.user_id).add(row.d);
  }
  const officeAgg = new Map();
  for (const row of db.prepare(`SELECT s.user_id, s.day, s.kind, u.full_name, u.job_role
      FROM staff_shifts s JOIN users u ON u.id=s.user_id
      WHERE s.day >= ? AND s.day < ? AND s.kind IN ('day','night')
        AND u.deleted_at IS NULL`).all(fromDay, toDay)) {
    const agg = officeAgg.get(row.user_id) || { name: row.full_name,
      jobRole: row.job_role || '', planned: 0, day: 0, night: 0, confirmed: 0, missedDays: [] };
    officeAgg.set(row.user_id, agg);
    agg.planned += 1;
    agg[row.kind] += 1;
    const logins = loginDays.get(row.user_id);
    const nextDay = new Date(Date.parse(`${row.day}T00:00:00Z`) + 86_400_000)
      .toISOString().slice(0, 10);
    if (logins?.has(row.day) || (row.kind === 'night' && logins?.has(nextDay))) {
      agg.confirmed += 1;
    } else if (row.day < todayIso) {
      agg.missedDays.push(row.day);
    }
  }
  const officeShifts = [...officeAgg.values()]
    .map(agg => ({ ...agg, missedDays: agg.missedDays.slice(0, 6) }))
    .sort((a, b) => b.planned - a.planned);

  return { plans: STAFF_PLANS, officeShifts, overworkDrivers, nextAssigners, items: [...byId.values()]
    .map(item => ({ ...item,
      jobRole: jobRoles.get(item.name)?.jobRole || '',
      userId: jobRoles.get(item.name)?.userId || null,
      total: item.total + item.marks + item.chat }))
    .sort((a, b) => b.total - a.total) };
}

// Вахтовый график: рабочий ли день по схеме «on дней работы / off отдыха
// от даты начала рабочего периода». Без заданной вахты день считается
// рабочим — график не ограничивает.
export function shiftIsWorkday(onDays, offDays, anchorIso, dayIso) {
  const on = Number(onDays);
  const off = Number(offDays);
  if (!on || !off || !anchorIso) return true;
  const cycle = on + off;
  const diff = Math.floor((Date.parse(`${String(dayIso).slice(0, 10)}T00:00:00Z`) -
    Date.parse(`${String(anchorIso).slice(0, 10)}T00:00:00Z`)) / 86_400_000);
  const position = ((diff % cycle) + cycle) % cycle;
  return position < on;
}

// Явка водителей (перенос из v2, контур ОУВ): классификатор причин
// невыхода — каждый невыход обязан иметь причину.
export const ABSENCE_REASONS = {
  sick: 'Больничный',
  vacation: 'Отпуск',
  dayoff: 'Выходной по графику',
  truancy: 'Прогул',
  intern: 'Стажировка / обучение',
  other: 'Прочее'
};

// Отметка явки: upsert по (водитель, день). Невыход без причины не принимается.
export function markAttendance(db, { driverId, day, status, reason = '', note = '', userId = null }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) {
    throw Object.assign(new Error('Нужен день в формате ГГГГ-ММ-ДД'), { status: 422 });
  }
  if (!['present', 'absent'].includes(status)) {
    throw Object.assign(new Error('Статус явки: present или absent'), { status: 422 });
  }
  if (status === 'absent' && !ABSENCE_REASONS[reason]) {
    throw Object.assign(new Error('Невыход обязан иметь причину из классификатора'), { status: 422 });
  }
  const driver = db.prepare(`SELECT id FROM drivers WHERE id=? AND status<>'fired'`).get(driverId);
  if (!driver) throw Object.assign(new Error('Водитель не найден'), { status: 404 });
  db.prepare(`INSERT INTO driver_attendance(id,driver_id,day,status,reason,note,marked_by)
    VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(driver_id,day) DO UPDATE SET status=excluded.status,reason=excluded.reason,
      note=excluded.note,marked_by=excluded.marked_by,marked_at=CURRENT_TIMESTAMP`)
    .run(randomUUID(), driverId, day, status,
      status === 'absent' ? reason : '', String(note || ''), userId);
  return db.prepare(`SELECT * FROM driver_attendance WHERE driver_id=? AND day=?`).get(driverId, day);
}

// Карточка сотрудника (водителя): все данные одним запросом — личные
// данные, явка за 30 дней, работа его сцепки, периодные закрепления
// и история событий из журнала (приём, перезакрепления, явка, периоды).
export function driverCardData(db, driverId) {
  const driver = db.prepare(`SELECT d.*, v.plate vehicle_plate, v.trailer_plate
    FROM drivers d LEFT JOIN vehicles v ON v.id=d.vehicle_id WHERE d.id=?`).get(driverId);
  if (!driver) throw Object.assign(new Error('Водитель не найден'), { status: 404 });
  const att = { present: 0, absent: 0, byReason: {} };
  for (const row of db.prepare(`SELECT status, reason, COUNT(*) c FROM driver_attendance
    WHERE driver_id=? AND day >= date('now','-30 days') GROUP BY status, reason`).all(driverId)) {
    if (row.status === 'present') att.present += row.c;
    else { att.absent += row.c; att.byReason[row.reason] = (att.byReason[row.reason] || 0) + row.c; }
  }
  // Выручка сцепки — КАНОН бНДС (ревизия 09.10: тут была сумма С НДС,
  // карточка расходилась со всеми отчётами).
  const trips30 = (() => {
    if (!driver.vehicle_id) return { count: 0, km: 0, revenue: 0 };
    const calc = calcSettings(db);
    const rows = db.prepare(`SELECT cash, customer_name, revenue_vat,
        distance_km + COALESCE(empty_km, 0) km
      FROM trips WHERE vehicle_id=? AND status<>'rejected'
        AND datetime(ends_at) >= datetime('now','-30 days') AND datetime(ends_at) <= datetime('now')`)
      .all(driver.vehicle_id);
    return { count: rows.length,
      km: rows.reduce((sum, row) => sum + Number(row.km || 0), 0),
      revenue: rows.reduce((sum, row) => sum + tripNet(row, calc), 0) };
  })();
  return {
    driver,
    attendance30: att,
    trips30,
    periods: db.prepare(`SELECT a.*, v.plate vehicle_plate FROM driver_assignments a
      JOIN vehicles v ON v.id=a.vehicle_id
      WHERE a.driver_id=? AND a.ends_at >= date('now') ORDER BY a.starts_at`).all(driverId),
    history: db.prepare(`SELECT action, details_json, created_at,
        (SELECT full_name FROM users WHERE id=a.user_id) by_name
      FROM audit_log a WHERE entity='driver' AND entity_id=?
      ORDER BY created_at DESC LIMIT 20`).all(driverId)
  };
}

// ── КАНОН «кто за рулём» (решение руководителя 08.10) ──
// Единственный источник правды о водителе машины на дату: действующее
// ПЕРИОДНОЕ закрепление из графика (включая осознанную пустоту) →
// иначе постоянное закрепление из справочника. Кейс т726/с964:
// пересменка сместилась, график это знал, а карточка ТС и задание
// водителю смотрели мимо — 35 машин из 128 были в слепой зоне.
export function activeDriverFor(db, vehicleId, at = new Date().toISOString()) {
  const day = String(at).slice(0, 10);
  const period = db.prepare(`SELECT a.driver_id, d.full_name, d.phone, d.telegram_chat_id,
      d.status driver_status
    FROM driver_assignments a LEFT JOIN drivers d ON d.id=a.driver_id
    WHERE a.vehicle_id=? AND a.starts_at<=? AND a.ends_at>?
    ORDER BY a.created_at DESC LIMIT 1`).get(vehicleId, day, day);
  if (period) {
    return { source: 'period', empty: !period.driver_id,
      driverId: period.driver_id || null, name: period.full_name || '',
      phone: period.phone || '', telegramChatId: period.telegram_chat_id || null };
  }
  const permanent = db.prepare(`SELECT id, full_name, phone, telegram_chat_id, status FROM drivers
    WHERE vehicle_id=? AND status<>'fired' LIMIT 1`).get(vehicleId);
  if (permanent && !['vacation', 'sick'].includes(permanent.status)) {
    return { source: 'permanent', empty: false, driverId: permanent.id,
      name: permanent.full_name, phone: permanent.phone || '',
      telegramChatId: permanent.telegram_chat_id || null };
  }
  // День передачи (кейс о940оо58, 19.11): постоянный в отпуске/болен, а
  // дневное закрепление подменного кончилось ровно сегодня — до
  // пересменки машина физически у сдающего, он и «за рулём» для витрины,
  // телефонии и заданий; принимающий начнётся своим периодом с завтра.
  const handover = db.prepare(`SELECT a.driver_id, d.full_name, d.phone, d.telegram_chat_id
    FROM driver_assignments a LEFT JOIN drivers d ON d.id=a.driver_id
    WHERE a.vehicle_id=? AND substr(a.ends_at,1,10)=? AND a.driver_id IS NOT NULL
    ORDER BY a.created_at DESC LIMIT 1`).get(vehicleId, day);
  if (handover && handover.driver_id) {
    return { source: 'handover', empty: false, driverId: handover.driver_id,
      name: handover.full_name || '', phone: handover.phone || '',
      telegramChatId: handover.telegram_chat_id || null };
  }
  if (permanent) {
    return { source: 'permanent', empty: false, driverId: permanent.id,
      name: permanent.full_name, phone: permanent.phone || '',
      telegramChatId: permanent.telegram_chat_id || null };
  }
  const card = String(db.prepare(`SELECT driver_name FROM vehicles WHERE id=?`)
    .get(vehicleId)?.driver_name || '').trim();
  return { source: 'card', empty: !card, driverId: null, name: card, phone: '', telegramChatId: null };
}

// Обратная сторона канона «кто за рулём»: на каком борту водитель СЕЙЧАС.
// Периодное закрепление главнее постоянного; постоянное годится, только
// если машина на эту дату не отдана периодом другому (или осознанной
// пустоте). Кейс телефонии 12.10: Котельников переехал на т726 периодом,
// а карточка его звонка показывала с964 из постоянного поля справочника.
export function activeVehicleForDriver(db, driverId, at = new Date().toISOString()) {
  const day = String(at).slice(0, 10);
  const period = db.prepare(`SELECT a.vehicle_id, v.plate FROM driver_assignments a
      JOIN vehicles v ON v.id=a.vehicle_id
      WHERE a.driver_id=? AND a.starts_at<=? AND a.ends_at>?
      ORDER BY a.created_at DESC LIMIT 1`).get(driverId, day, day);
  if (period) return { source: 'period', vehicleId: period.vehicle_id, plate: period.plate };
  const permanent = db.prepare(`SELECT d.vehicle_id, v.plate FROM drivers d
      JOIN vehicles v ON v.id=d.vehicle_id WHERE d.id=?`).get(driverId);
  if (!permanent) return { source: 'none', vehicleId: null, plate: '' };
  const occupied = db.prepare(`SELECT driver_id FROM driver_assignments
      WHERE vehicle_id=? AND starts_at<=? AND ends_at>?
      ORDER BY created_at DESC LIMIT 1`).get(permanent.vehicle_id, day, day);
  if (occupied && occupied.driver_id !== driverId) {
    return { source: 'none', vehicleId: null, plate: '' };
  }
  return { source: 'permanent', vehicleId: permanent.vehicle_id, plate: permanent.plate };
}

// Материализация канона в старую витрину: карточка ТС (vehicles.
// driver_name) следует за действующим периодом — гант, подбор и формы,
// читающие строку, показывают того, кто реально за рулём. Возвращает
// список изменённых бортов для лога/уведомления.
export function syncVehicleDriverNames(db) {
  const changed = [];
  for (const vehicle of db.prepare(`SELECT id, plate, driver_name FROM vehicles
      WHERE status='work'`).all()) {
    const active = activeDriverFor(db, vehicle.id);
    if (active.source === 'card') continue; // синхронизировать не с чем
    const want = active.empty ? '' : active.name;
    if (String(vehicle.driver_name || '').trim() === want) continue;
    db.prepare(`UPDATE vehicles SET driver_name=?, updated_at=CURRENT_TIMESTAMP
      WHERE id=?`).run(want, vehicle.id);
    changed.push({ plate: vehicle.plate, from: String(vehicle.driver_name || '').trim(), to: want });
  }
  return changed;
}

// Периодное закрепление водителя за ТС (подмена на межвахту, командировка):
// поверх постоянного закрепления, на интервал дат. Один водитель не может
// быть закреплён на два ТС внахлёст — пересечение отклоняется.
export function createDriverAssignment(db, { driverId, vehicleId, startsAt, endsAt, note = '', userId = null }) {
  if (!/^\d{4}-\d{2}-\d{2}/.test(String(startsAt || '')) || !/^\d{4}-\d{2}-\d{2}/.test(String(endsAt || '')) ||
      String(endsAt) <= String(startsAt)) {
    throw Object.assign(new Error('Нужен период: даты с и по (по — позже чем с)'), { status: 422 });
  }
  // «Пусто» — тоже назначение (15.09): driverId не передан — период без
  // водителя. Перекрывает постоянного (ячейки пустые с подсветкой),
  // проверок занятости не требует.
  const empty = !driverId;
  const driver = empty ? null
    : db.prepare(`SELECT id,full_name FROM drivers WHERE id=? AND status<>'fired'`).get(driverId);
  if (!empty && !driver) throw Object.assign(new Error('Водитель не найден'), { status: 404 });
  const vehicle = db.prepare(`SELECT id,plate FROM vehicles WHERE id=? AND sold_on IS NULL`).get(vehicleId);
  if (!vehicle) throw Object.assign(new Error('Сцепка не найдена'), { status: 404 });
  // Занятость на ДРУГОЙ машине — ошибка: снять человека с чужой сцепки
  // втихую нельзя, подрежьте период там, где он стоит. Пересечения на
  // ЭТОЙ машине — не ошибка, а замена: они подрезаются ниже.
  // Исключение (этап 4-lite, 28.09): автозакрепления моста «из графика»
  // человеку не принадлежат — ручная правка их просто вытесняет (мост
  // пересоберёт свои по актуальному плану при следующем сохранении).
  const clash = empty ? null : db.prepare(`SELECT a.id, v.plate FROM driver_assignments a
    JOIN vehicles v ON v.id=a.vehicle_id
    WHERE a.driver_id=? AND a.vehicle_id<>? AND a.starts_at < ? AND a.ends_at > ?
      AND a.note NOT LIKE 'из графика%'`)
    .get(driverId, vehicleId, endsAt, startsAt);
  if (clash) {
    throw Object.assign(new Error(`Пересечение: водитель уже закреплён на ${clash.plate} в этот период`), { status: 422 });
  }
  if (!empty) {
    db.prepare(`DELETE FROM driver_assignments
      WHERE driver_id=? AND vehicle_id<>? AND note LIKE 'из графика%'
        AND starts_at >= ? AND ends_at <= ?`).run(driverId, vehicleId, startsAt, endsAt);
    db.prepare(`UPDATE driver_assignments SET ends_at=?
      WHERE driver_id=? AND vehicle_id<>? AND note LIKE 'из графика%'
        AND starts_at < ? AND ends_at > ? AND ends_at <= ?`)
      .run(startsAt, driverId, vehicleId, startsAt, startsAt, endsAt);
    db.prepare(`UPDATE driver_assignments SET starts_at=?
      WHERE driver_id=? AND vehicle_id<>? AND note LIKE 'из графика%'
        AND starts_at >= ? AND starts_at < ? AND ends_at > ?`)
      .run(endsAt, driverId, vehicleId, startsAt, endsAt, endsAt);
  }
  // Замена по факту (решение руководителя 15.09): новый период приводит
  // план к факту — пересекающиеся периоды этой машины подрезаются, дни
  // до замены остаются за прежним водителем, как и было в жизни. Замена
  // куском в середине рвёт старый период на «до» и «после»; полностью
  // перекрытый — удаляется. Всё одной транзакцией.
  const trims = [];
  const id = randomUUID();
  db.exec('BEGIN IMMEDIATE');
  try {
    const overlaps = db.prepare(`SELECT a.*, COALESCE(d.full_name,'Пусто') driver_name
      FROM driver_assignments a
      LEFT JOIN drivers d ON d.id=a.driver_id
      WHERE a.vehicle_id=? AND a.starts_at < ? AND a.ends_at > ?`).all(vehicleId, endsAt, startsAt);
    for (const old of overlaps) {
      if (old.starts_at < startsAt && old.ends_at > endsAt) {
        db.prepare(`UPDATE driver_assignments SET ends_at=? WHERE id=?`).run(startsAt, old.id);
        db.prepare(`INSERT INTO driver_assignments(id,driver_id,vehicle_id,starts_at,ends_at,note,created_by)
          VALUES(?,?,?,?,?,?,?)`).run(randomUUID(), old.driver_id, vehicleId,
          endsAt, old.ends_at, old.note, userId);
        trims.push({ driver: old.driver_name, action: 'split',
          label: `${old.driver_name}: разрыв, до ${startsAt} и с ${endsAt}` });
      } else if (old.starts_at < startsAt) {
        db.prepare(`UPDATE driver_assignments SET ends_at=? WHERE id=?`).run(startsAt, old.id);
        trims.push({ driver: old.driver_name, action: 'cut_tail',
          label: `${old.driver_name}: подрезан до ${startsAt}` });
      } else if (old.ends_at > endsAt) {
        db.prepare(`UPDATE driver_assignments SET starts_at=? WHERE id=?`).run(endsAt, old.id);
        trims.push({ driver: old.driver_name, action: 'cut_head',
          label: `${old.driver_name}: начнётся с ${endsAt}` });
      } else {
        db.prepare(`DELETE FROM driver_assignments WHERE id=?`).run(old.id);
        trims.push({ driver: old.driver_name, action: 'removed',
          label: `${old.driver_name}: период снят целиком` });
      }
    }
    db.prepare(`INSERT INTO driver_assignments(id,driver_id,vehicle_id,starts_at,ends_at,note,created_by)
      VALUES(?,?,?,?,?,?,?)`).run(id, empty ? null : driverId, vehicleId, startsAt, endsAt,
      String(note || '').slice(0, 200), userId);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  const row = db.prepare(`SELECT * FROM driver_assignments WHERE id=?`).get(id);
  row.trims = trims;
  return row;
}

// График работы водителей: две проекции (водители × дни → ТС;
// ТС × дни → водитель). История закреплений восстанавливается из журнала
// аудита (перезакрепление пишет vehicleId), текущее закрепление — из
// справочника; пересменки/«без водителя»/ремонты — интервалы диспозиций,
// отсутствия — из карточки водителя, факт — из явки.
export function driverScheduleData(db, fromIso, toIso) {
  const drivers = db.prepare(`SELECT d.id,d.full_name,d.status,d.vehicle_id,
      d.absent_from,d.absent_to,d.shift_on,d.shift_off,d.shift_anchor,v.plate FROM drivers d
      LEFT JOIN vehicles v ON v.id=d.vehicle_id
      WHERE d.status<>'fired' ORDER BY d.full_name`).all();
  const vehicles = db.prepare(`SELECT id,plate,trailer_plate,driver_name,coalesce(sold_from_status,status) status
      FROM vehicles WHERE status<>'out' OR (sold_from_status<>'out' AND sold_on>?)
      ORDER BY plate`).all(fromIso.slice(0,10));
  const tsIso = value => new Date(Date.parse(String(value).includes('T')
    ? value : `${String(value).replace(' ', 'T')}Z`)).toISOString();
  const events = db.prepare(`SELECT entity_id driver_id, details_json, created_at
      FROM audit_log WHERE entity='driver' AND action='update'
      ORDER BY created_at`).all()
    .map(row => {
      try {
        const details = JSON.parse(row.details_json);
        return 'vehicleId' in details
          ? { driverId: row.driver_id, vehicleId: details.vehicleId || null, at: tsIso(row.created_at) }
          : null;
      } catch { return null; }
    })
    .filter(Boolean);
  const byDriver = new Map();
  for (const event of events) {
    if (!byDriver.has(event.driverId)) byDriver.set(event.driverId, []);
    byDriver.get(event.driverId).push(event);
  }
  // Интервалы закреплений: [событие; следующее событие). Без событий —
  // текущее закрепление на всю ось; до первого события история неизвестна.
  const assignments = {};
  for (const driver of drivers) {
    const list = byDriver.get(driver.id) || [];
    const spans = [];
    if (!list.length) {
      if (driver.vehicle_id) spans.push({ vehicleId: driver.vehicle_id, from: null, to: null });
    } else {
      for (let index = 0; index < list.length; index += 1) {
        if (list[index].vehicleId) {
          spans.push({ vehicleId: list[index].vehicleId,
            from: list[index].at, to: list[index + 1]?.at || null });
        }
      }
    }
    assignments[driver.id] = spans;
  }
  return {
    drivers, vehicles, assignments,
    planned: db.prepare(`SELECT a.id,a.driver_id,a.vehicle_id,a.starts_at,a.ends_at,a.note
      FROM driver_assignments a WHERE a.starts_at < ? AND a.ends_at > ?`).all(toIso, fromIso),
    attendance: db.prepare(`SELECT driver_id,day,status,reason FROM driver_attendance
      WHERE day >= ? AND day <= ?`).all(fromIso.slice(0, 10), toIso.slice(0, 10)),
    dispositions: db.prepare(`SELECT vehicle_id,kind,starts_at,ends_at,note
      FROM vehicle_dispositions WHERE starts_at < ? AND ends_at > ?`)
      .all(toIso, fromIso)
  };
}

// Сводка явки за день + укомплектованность (норматив 1,45 водителя на ТС).
// Для сопоставленных ПЛ сначала применяются правила plAttendance.
// В остальных случаях ручная отметка приоритетна, остальное система
// выводит сама — цель: начальник автоколонны отмечает только внештатное.
// Авто-правила: машина водителя в рейсе в этот день → «вышел» (если по
// графику у него отдых — это работа в выходной, overwork/↑ФОТ);
// отпуск/больничный по карточке → невыход с той причиной; межвахта по
// вахте или интервал «без водителя» на его машине → «выходной по графику».
// Периодная подмена уводит машину у постоянного на эти дни.
export function attendanceEffective(db, day, explain=false) {
  const dayStartIso = `${day}T00:00:00.000Z`;
  const dayEndIso = `${day}T23:59:59.999Z`;
  const midIso = `${day}T12:00:00.000Z`;
  const bills = plDay(db,day);
  const manual = new Map(db.prepare(`SELECT * FROM driver_attendance WHERE day=?`).all(day)
    .map(row => [row.driver_id, row]));
  const drivers = db.prepare(`SELECT d.*, v.plate vehicle_plate FROM drivers d
    LEFT JOIN vehicles v ON v.id=d.vehicle_id WHERE d.status<>'fired'
    ORDER BY d.full_name`).all();
  const planned = db.prepare(`SELECT driver_id, vehicle_id FROM driver_assignments
    WHERE starts_at <= ? AND ends_at > ?`).all(day, day);
  const plannedByDriver = new Map(planned.map(item => [item.driver_id, item.vehicle_id]));
  const plannedVehicles = new Set(planned.map(item => item.vehicle_id));
  // Незавершённый рейс (план/в пути) покрывает день и после расчётного
  // конца — водитель за рулём, пока не проставлен факт выгрузки.
  const tripOn = db.prepare(`SELECT 1 FROM trips WHERE vehicle_id=? AND status<>'rejected'
    AND starts_at < ?
    AND (ends_at > ? OR (status IN ('plan','run') AND ends_at > datetime('now','-3 days'))) LIMIT 1`);
  const noDriverOn = db.prepare(`SELECT 1 FROM vehicle_dispositions WHERE vehicle_id=?
    AND kind='no_driver' AND starts_at < ? AND ends_at > ? LIMIT 1`);
  return drivers.map(driver => {
    const base = { driver_id: driver.id, full_name: driver.full_name,
      vehicle_plate: driver.vehicle_plate || '', note: manual.get(driver.id)?.note || '' };
    const hand = manual.get(driver.id);
    const matches = bills.get(driver.id);
    if (matches) {
      const decision = plAttendance(db,driver,day,hand,matches);
      if (!decision.review) {
        const shiftRest = !decision.planned && !shiftIsWorkday(driver.shift_on,driver.shift_off,driver.shift_anchor,day);
        return {...base,status:'present',reason:'',source:'auto',
          vehicle_plate:[...new Set(matches.map(d=>d.truck))].join(', '),
          auto:'ПЛ № '+matches.map(d=>d.number).join(', ')+(decision.sick?' · сдача в первый день больничного':''),
          overwork:Boolean(decision.rest || shiftRest)};
      }
      if (decision.sick && hand?.status!=='present') {
        return {...base,status:'absent',reason:'sick',source:hand?.reason==='sick'?'manual':'auto',auto:decision.review};
      }
    }
    if (hand) return { ...base, status: hand.status, reason: hand.reason, source: 'manual' };
    // Машина водителя на этот день: периодная подмена приоритетнее.
    const vehicleId = plannedByDriver.get(driver.id) ||
      (driver.vehicle_id && !plannedVehicles.has(driver.vehicle_id) ? driver.vehicle_id : null);
    const restByShift = !shiftIsWorkday(driver.shift_on, driver.shift_off, driver.shift_anchor, day);
    const absentCard = driver.absent_from && driver.absent_to &&
      driver.absent_from <= dayEndIso && driver.absent_to >= dayStartIso;
    // Этап 3 перестройки Ресурса (24.09): факт-слой ГРАФИКА — главный
    // авто-источник явки (ниже только ручная отметка ресурсника).
    // Сверхвахта: работал в день, который по ПЛАНУ графика — отдых
    // («отп»). Заполненный рабочий план глушит старую вахтовую модель
    // (график — источник плана); лишь при пустом плане дня решают
    // прежние вахта/карточка отсутствия.
    const sched = scheduleAttendanceFor(db, driver.full_name, day);
    if (sched?.fact) {
      const code = sched.fact;
      const overwork = sched.plan === 'отп' ||
        (sched.plan === '' && Boolean(restByShift || absentCard));
      if (code === 'в') {
        return { ...base, status: 'present', reason: '', source: 'auto',
          auto: 'график: работал', overwork };
      }
      if (code === 'П' || code === 'РП') {
        return { ...base, status: 'present', reason: '', source: 'auto',
          auto: 'график: пересменка', overwork };
      }
      if (code === 'Р') {
        return { ...base, status: 'present', reason: '', source: 'auto',
          auto: 'график: ремонт', overwork };
      }
      if (/^\d/.test(code)) {
        return { ...base, status: 'present', reason: '', source: 'auto',
          auto: `график: замещение (${code})`, overwork };
      }
      if (code === 'отп') {
        return { ...base, status: 'absent', reason: 'vacation', source: 'auto',
          auto: 'график: отпуск' };
      }
      if (code === 'бл') {
        return { ...base, status: 'absent', reason: 'sick', source: 'auto',
          auto: 'график: больничный' };
      }
      if (code === 'бс') {
        return { ...base, status: 'absent', reason: 'other', source: 'auto',
          auto: 'график: без сохранения' };
      }
      // Незнакомый код — вниз по прежнему каскаду.
    }
    const trip = (!bills.size || explain) && vehicleId && tripOn.get(vehicleId, dayEndIso, dayStartIso);
    if (explain && bills.size && !matches && trip) base.checkTrip=true;
    const inTrip = !bills.size && trip;
    if (inTrip) {
      return { ...base, status: 'present', reason: '', source: 'auto',
        auto: 'в рейсе', overwork: Boolean(restByShift || absentCard) };
    }
    // План-код отпуска/больничного закрывает день и без факта (заказ
    // 17.11: явка — только внештатное; рейс выше — работа в отпуск
    // остаётся сверхвахтой).
    if (sched && !sched.fact && (sched.plan === 'отп' || sched.plan === 'бл')) {
      return { ...base, status: 'absent',
        reason: sched.plan === 'бл' ? 'sick' : 'vacation', source: 'auto',
        auto: sched.plan === 'бл' ? 'график: больничный (план)' : 'график: отпуск (план)' };
    }
    if (absentCard) {
      return { ...base, status: 'absent',
        reason: driver.status === 'sick' ? 'sick' : 'vacation', source: 'auto',
        auto: driver.status === 'sick' ? 'больничный по карточке' : 'отпуск по карточке' };
    }
    if (restByShift) return { ...base, status: 'absent', reason: 'dayoff',
      source: 'auto', auto: 'межвахта по графику' };
    if (!bills.size && vehicleId && noDriverOn.get(vehicleId, dayEndIso, dayStartIso)) {
      return { ...base, status: 'absent', reason: 'dayoff', source: 'auto',
        auto: 'выходной (интервал)' };
    }
    return { ...base, status: null, reason: '', source: null };
  });
}

// Табель за период на основе эффективной явки. Коды: Я — работал,
// РВ — работа в выходной (↑ФОТ), В — выходной по графику, ОТ — отпуск,
// Б — больничный, ПР — прогул, С — стажировка, П — прочее, · — не отмечено.
export const TIMESHEET_CODES = {
  'Я': 'работал', 'РВ': 'работа в выходной (↑ФОТ)', 'В': 'выходной по графику',
  'ОТ': 'отпуск', 'Б': 'больничный', 'ПР': 'прогул', 'С': 'стажировка',
  'П': 'прочее', '·': 'не отмечено'
};
const timesheetCode = item => {
  if (item.status === 'present') return item.overwork ? 'РВ' : 'Я';
  if (item.status === 'absent') {
    return { dayoff: 'В', vacation: 'ОТ', sick: 'Б', truancy: 'ПР',
      intern: 'С', other: 'П' }[item.reason] || 'П';
  }
  return '·';
};
export function attendanceTimesheet(db, fromDay, toDay, withSources=false) {
  const days = [];
  for (let ms = Date.parse(`${fromDay}T00:00:00Z`);
       ms < Date.parse(`${toDay}T00:00:00Z`); ms += 86_400_000) {
    days.push(new Date(ms).toISOString().slice(0, 10));
    if (days.length > 62) throw Object.assign(new Error('Период табеля — не больше 62 дней'), { status: 422 });
  }
  const rows = new Map();
  for (const day of days) {
    for (const item of attendanceEffective(db, day, withSources)) {
      if (!rows.has(item.driver_id)) {
        rows.set(item.driver_id, { driverId: item.driver_id, name: item.full_name,
          plate: item.vehicle_plate, days: {}, totals: {} });
      }
      const row = rows.get(item.driver_id);
      const code = timesheetCode(item);
      row.days[day] = code;
      if(withSources){
        if(item.checkTrip)(row.checkDays??=[]).push(day);
        row.sources??={};
        row.sources[day]=item.source==='manual'?'Вручную':item.auto?.startsWith('ПЛ №')?'ПЛ':item.auto||'Нет отметки';
      }
      row.totals[code] = (row.totals[code] || 0) + 1;
    }
  }
  return { days, codes: TIMESHEET_CODES,
    rows: [...rows.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru')) };
}

export function attendanceSummary(db, day) {
  const drivers = db.prepare(`SELECT COUNT(*) count FROM drivers WHERE status<>'fired'`).get().count;
  const vehicles = db.prepare(`SELECT COUNT(*) count FROM vehicles
    WHERE status<>'out' OR (sold_from_status<>'out' AND sold_on>?)`).get(day).count;
  const items = attendanceEffective(db, day);
  const byReason = {};
  let present = 0;
  let absent = 0;
  let overwork = 0;
  for (const item of items) {
    if (item.status === 'present') { present += 1; if (item.overwork) overwork += 1; }
    else if (item.status === 'absent') {
      absent += 1;
      byReason[item.reason] = (byReason[item.reason] || 0) + 1;
    }
  }
  return {
    drivers, vehicles, present, absent, byReason, overwork,
    unmarked: Math.max(0, drivers - present - absent),
    staffing: vehicles ? drivers / vehicles : 0,
    staffingTarget: 1.45
  };
}

// ── Занятость сцепки рейсом — по ФАКТУ, единая методика для отчётов ──
// Начало — вывод на линию (on_line_at), если он раньше плановой погрузки
// (машина едет на погрузку, ресурс занят); конец — фактическая выгрузка,
// у незавершённого (план/в пути) — не раньше «сейчас». Плановые даты рейса
// занижали «машин на линии»: выведенные заранее и опаздывающие выпадали.
const busyTs = value => value
  ? Date.parse(String(value).includes('T') ? value : `${String(value).replace(' ', 'T')}Z`) : NaN;
export function tripBusyRange(trip, nowMs = Date.now()) {
  const plannedFrom = Date.parse(trip.starts_at);
  const onLine = busyTs(trip.on_line_at);
  const from = Number.isFinite(onLine) ? Math.min(onLine, plannedFrom) : plannedFrom;
  const plannedTo = Date.parse(trip.ends_at);
  let to;
  if (trip.status === 'plan' || trip.status === 'run') to = Math.max(plannedTo, nowMs);
  else {
    const fact = busyTs(trip.unloaded_at);
    to = Number.isFinite(fact) ? fact : plannedTo;
  }
  return { from, to: Math.max(to, from) };
}

// Состояние машино-дня: диспозиция (кроме резерва) с наибольшим пересечением
// с днём от 4 часов → её вид; иначе рейсы по факту суммарно ≥ 4 часов в дне
// → «в работе»; иначе простой. Порог в четверть суток вместо прежней
// «пробы по полудню»: короткий дневной ремонт или рейс, начатый после
// обеда, больше не теряются, а 10-минутное касание день не окрашивает.
export const DAY_STATE_MIN_MS = 4 * 3_600_000;
export function dayStateOf(trips, dispositions, dayStartMs, nowMs = Date.now()) {
  const dayEndMs = dayStartMs + 86_400_000;
  const overlap = (from, to) => Math.max(0, Math.min(to, dayEndMs) - Math.max(from, dayStartMs));
  let best = null;
  for (const row of dispositions) {
    if (row.kind === 'reserve') continue;
    const ms = overlap(Date.parse(row.starts_at), Date.parse(row.ends_at));
    if (ms >= DAY_STATE_MIN_MS && (!best || ms > best.ms)) best = { ms, kind: row.kind };
  }
  // Перегон (transfer) — рабочий машино-день: машина едет к погрузке по
  // заданию (разбор 18.11: 252 МД ноября падали в «выведена» и резали
  // КТГ/КЭИП на ~12 пунктов). Прочие незнакомые виды — по-прежнему out.
  if (best) return best.kind === 'repair' ? 'repair' : best.kind === 'no_driver' ? 'noDriver'
    : best.kind === 'shift' ? 'shift' : best.kind === 'transfer' ? 'transfer' : 'out';
  const tripMs = trips.reduce((sum, trip) => {
    const range = tripBusyRange(trip, nowMs);
    return sum + overlap(range.from, range.to);
  }, 0);
  return tripMs >= DAY_STATE_MIN_MS ? 'work' : 'idle';
}

function reportBoundary(value,field) {
  return isoDate(/^\d{4}-\d{2}-\d{2}$/.test(value)?value+'T00:00:00+03:00':value,field);
}

function fleetEvents(db, from, to) {
  const dispositionRows = db.prepare(`SELECT vehicle_id,kind,starts_at,ends_at
    FROM vehicle_dispositions WHERE datetime(starts_at)<datetime(?) AND datetime(ends_at)>datetime(?)`).all(to, from);
  // Рейсы — с запасом по датам (вывод на линию раньше плана, опоздание позже).
  const tripRows = db.prepare(`SELECT vehicle_id,status,starts_at,ends_at,on_line_at,unloaded_at FROM trips
    WHERE status<>'rejected' AND datetime(coalesce(on_line_at,starts_at))<datetime(?) AND (status='run' OR datetime(coalesce(unloaded_at,ends_at))>datetime(?))`).all(to, from);
  const byVehicleDispositions = Map.groupBy(dispositionRows, row => row.vehicle_id);
  const byVehicleTrips = Map.groupBy(tripRows, row => row.vehicle_id);
  return {byVehicleDispositions, byVehicleTrips};
}

const DAY_MS = 86400000;
export function moscowTomorrowMs(now = Date.now()) {
  const offset = 3 * 3600000;
  return (Math.floor((now + offset) / DAY_MS) + 1) * DAY_MS - offset;
}

// События читаем один раз. Разбиваем уже разрешённые интервалы по полуночи МСК.
export function fleetHourDays(db, fromDay, toExclusive) {
  const from = reportBoundary(fromDay, 'from');
  const to = reportBoundary(toExclusive, 'to');
  const start = Date.parse(from);
  const end = Math.min(Date.parse(to), moscowTomorrowMs());
  if (end <= start) return [];
  const days = Array.from({length: (end - start) / DAY_MS}, emptyHours);
  const {byVehicleDispositions, byVehicleTrips} = fleetEvents(db, from, to);
  const now = Date.now();
  for (const v of db.prepare("SELECT id,in_since,sold_on FROM vehicles WHERE status<>'out' OR sold_from_status<>'out'").all()) {
    const first = start + firstFleetDay(v, start) * DAY_MS;
    const stopAt = start + fleetEndDay(v,start,days.length) * DAY_MS;
    if (first >= stopAt) continue;
    const {intervals} = vehicleHours(byVehicleTrips.get(v.id) || [],
      byVehicleDispositions.get(v.id) || [], first, stopAt, now);
    for (const interval of intervals) {
      let a = Date.parse(interval.from);
      const b = Date.parse(interval.to);
      while (a < b) {
        const index = Math.floor((a - start) / DAY_MS);
        const stop = Math.min(b, start + (index + 1) * DAY_MS);
        days[index][interval.kind] += (stop - a) / 3600000;
        a = stop;
      }
    }
  }
  return days;
}

export function resourceSnapshot(db, now = Date.now()) {
  const at = new Date(now).toISOString();
  const {byVehicleTrips, byVehicleDispositions} = fleetEvents(db, at, new Date(now + 1000).toISOString());
  const fleet = db.prepare("SELECT id,plate,status,trailer_plate,in_since FROM vehicles WHERE sold_on IS NULL ORDER BY plate").all();
  for (const v of fleet) {
    v.events = (byVehicleDispositions.get(v.id) || []).filter(d => Date.parse(d.starts_at) <= now);
    v.kind = vehicleHours(byVehicleTrips.get(v.id) || [], v.events, now-1, now, now).intervals[0].kind;
  }
  return {at, fleet};
}

export function resourceCoverage(db, from, toExclusive) {
  const days = fleetHourDays(db, from, toExclusive);
  const basis = hourTotals(days).basis;
  const {tech, kvl} = basis;
  let present = 0;
  for (let i = 0; i < days.length; i++) {
    const date = new Date(Date.parse(from) + i * DAY_MS).toISOString().slice(0, 10);
    present += attendanceSummary(db, date).present;
  }
  const techDays = tech / 24;
  return {...basis, present, techDays, kvl, coverage: techDays > 0 ? present / techDays : null, days: days.length};
}

export function reportSnapshot(db, fromValue, toValue, detail = null) {
  const from = reportBoundary(fromValue, 'from');
  const to = reportBoundary(toValue, 'to');
  if (Date.parse(to) <= Date.parse(from)) throw Object.assign(new Error('Период задан неверно'), { status: 422 });
  const calculation = settingsObject(db).calculation;
  // КАНОН ОТЧЁТНОСТИ (ревизия цифр 19.10): рейс попадает в период по дате
  // ВЫГРУЗКИ (как /ops-report и дашборд), раньше — по ends_at, и «Сводный
  // руководителя» расходился с эталоном и по рейсам (479↔490), и по деньгам.
  // datetime() нормализует смешанные форматы дат («2026-10-05 10:00» и
  // «2026-10-05T10:00Z» живут в базе вперемешку) — строковое сравнение с
  // ISO-границей теряло рейсы начала периода и ловила чужие в конце.
  // LEFT JOIN типов: рейс машины без типа не должен выпадать из денег.
  const trips = db.prepare(`SELECT t.*,date(t.unloaded_at,'+3 hours') unload_day_msk,v.plate,COALESCE(vt.name,'без типа') vehicle_type
    FROM trips t JOIN vehicles v ON v.id=t.vehicle_id
    LEFT JOIN vehicle_types vt ON vt.id=v.type_id
    WHERE t.status IN ('unloaded','done','paid')
      AND datetime(t.unloaded_at) >= datetime(?)
      AND datetime(t.unloaded_at) < datetime(?)
    ORDER BY t.unloaded_at`).all(from, to);
  const days = Math.max(1, (Date.parse(to) - Date.parse(from)) / 86_400_000);
  const fleet = db.prepare("SELECT id,plate,in_since,sold_on FROM vehicles WHERE status<>'out' OR sold_from_status<>'out'").all()
    .filter(v => firstFleetDay(v,Date.parse(from)) < fleetEndDay(v,Date.parse(from),days));
  const vehicleCount = fleet.length;
  const soldDays = new Map(fleet.filter(v=>v.sold_on).map(v=>[v.id,fleetEndDay(v,Date.parse(from),days)]));
  // Будущие дни периода (открытый месяц до его конца) в машино-дни не входят:
  // по ним ещё нет ни рейсов, ни фактов — они считались бы простоем всего
  // парка и занижали КИП (за 1–31 августа 21-го числа КИП был 66% вместо 94%).
  const tomorrowIso = new Date(moscowTomorrowMs()).toISOString();
  const effectiveTo = Date.parse(to) < Date.parse(tomorrowIso) ? to : tomorrowIso;
  const countedDays = Math.max(0, Math.round((Date.parse(effectiveTo) - Date.parse(from)) / 86_400_000));
  const byType = new Map();
  let netRevenue = 0;
  let netRevenueDone = 0;
  let contribution = 0;
  let factRevenue = 0;
  let emptyKmTotal = 0;
  const calcCanon = calcSettings(db);
  for (const trip of trips) {
    // Деньги — только через канон tripNet (money.mjs): раньше здесь жила
    // собственная копия формулы НДС, и суммы расходились с эталоном.
    const net = tripNet(trip, calcCanon);
    const tripDays = Math.max(0, (Date.parse(trip.ends_at) - Date.parse(trip.starts_at)) / 86_400_000);
    // Порожний подгон — затрата этого рейса: километровые ставки на него тоже.
    const emptyKm = Number(trip.empty_km || 0);
    emptyKmTotal += emptyKm;
    const variable = (Number(trip.distance_km) + emptyKm) *
      (Number(calculation.costPerKm || 0) + Number(calculation.insuranceAndRoadsPerKm || 0)) +
      tripDays * (Number(calculation.driverPerTripDay || 0) + Number(calculation.refrigerationPerTripDay || 0));
    const margin = net - variable;
    detail?.trip(trip, net, margin);
    netRevenue += net;
    if (trip.status === 'unloaded' || trip.status === 'done' || trip.status === 'paid') netRevenueDone += net;
    contribution += margin;
    if (['done', 'paid'].includes(trip.status)) factRevenue += net;
    const item = byType.get(trip.vehicle_type) || { vehicleType: trip.vehicle_type, trips: 0, netRevenue: 0, contribution: 0, vehicles: new Set() };
    item.trips += 1;
    item.netRevenue += net;
    item.contribution += margin;
    item.vehicles.add(trip.vehicle_id);
    byType.set(trip.vehicle_type, item);
  }
  // Сопоставимость с дашбордом (замечание руководителя 19.10: «нужно в
  // день» различалось): bookedNet — ЗАБИТО периода (выгружено + назначенное
  // с ожидаемой выгрузкой в периоде), netPast — выгружено ДО сегодняшних
  // суток, remainingDays — остаток дней периода ВКЛЮЧАЯ сегодня. Формула
  // дашборда: нужно/сут = (план − netPast) / remainingDays.
  const bookedFuture = db.prepare(`SELECT t.* FROM trips t
      WHERE t.status IN ('plan','run')
        AND datetime(COALESCE(t.unloaded_at, t.ends_at)) >= datetime(?)
        AND datetime(COALESCE(t.unloaded_at, t.ends_at)) < datetime(?)`).all(from, to)
    .reduce((sum, trip) => sum + tripNet(trip, calcCanon), 0);
  const bookedNet = netRevenue + bookedFuture;
  const todayStartMs = Date.parse(new Date(Date.now()+10800000).toISOString().slice(0, 10) + 'T00:00:00+03:00');
  let netPast = 0;
  for (const trip of trips) {
    const doneMs = Date.parse(String(trip.unloaded_at || trip.ends_at).replace(' ', 'T')
      + (String(trip.unloaded_at || trip.ends_at).includes('Z') ? '' : 'Z'));
    if (Number.isFinite(doneMs) && doneMs < todayStartMs) netPast += trip.revenue_vat ? tripNet(trip, calcCanon) : 0;
  }
  const remainingDays = (todayStartMs >= Date.parse(from) && todayStartMs < Date.parse(to))
    ? Math.round((Date.parse(to) - todayStartMs) / 86_400_000) : 0;

  const fixedPerVehicleDay =
    Number(calculation.leasePerVehicleDay || 0) + Number(calculation.overheadPerVehicleDay || 0);
  const fixed = fixedPerVehicleDay * fleet.reduce((total,v) => total + fleetEndDay(v,Date.parse(from),days) - firstFleetDay(v,Date.parse(from)),0);
  const operationalProfit = contribution - fixed;

  // Утилизация парка по машино-дням (каскад КТГ×КВЛ×КИП из ТК 21):
  // КТГ — техническая готовность (без ремонта), КВЛ — выход на линию (есть водитель),
  // КИП — использование (в рейсе). День относится к состоянию по своей середине.

  const {byVehicleDispositions, byVehicleTrips} = fleetEvents(db, from, to);
  const dayCount = countedDays;
  const fromMs = Date.parse(from);
  const hours = emptyHours();
  const breakdown=[];
  const onlineByDay=Array(dayCount).fill(0);
  const machineDays = { work: 0, transfer: 0, repair: 0, noDriver: 0, shift: 0, idle: 0, out: 0 };
  for (const vehicle of fleet) {
    const vehicleDispositions = byVehicleDispositions.get(vehicle.id) || [];
    const vehicleTrips = byVehicleTrips.get(vehicle.id) || [];
    const firstDay = firstFleetDay(vehicle,fromMs);
    const endDay = fleetEndDay(vehicle,fromMs,dayCount);
    const balance=vehicleHours(vehicleTrips,vehicleDispositions,fromMs+firstDay*86400000,fromMs+endDay*86400000);
    detail?.vehicle(vehicle, balance.hours);
    for(const key in hours) hours[key]+=balance.hours[key];
    if(dayCount===1 && firstDay===0){
      const h=balance.hours;
      const kind=h.work?'trip':h.transfer?'transfer':Object.keys(h).filter(k=>h[k]>0 && k!=='idle').sort((a,b)=>h[b]-h[a])[0]||'idle';
      breakdown.push({vehicleId:vehicle.id,plate:vehicle.plate,bucket:kind==='noDriver'?'no_driver':kind,...balance});
    }
    for (let day = firstDay; day < endDay; day += 1) {
      const start=fromMs+day*86400000;
      if(balance.intervals.some(r=>['work','transfer'].includes(r.kind) && Date.parse(r.from)<start+86400000 && Date.parse(r.to)>start)) onlineByDay[day]++;
      machineDays[dayStateOf(vehicleTrips, vehicleDispositions, fromMs + day * 86_400_000)] += 1;
    }
  }
  const calendarDays = Object.values(machineDays).reduce((a,b)=>a+b,0);
  const techDays = calendarDays - machineDays.repair - machineDays.out;
  const lineDays = techDays - machineDays.noDriver - machineDays.shift;
  // Цель — производная КТГ×КВЛ×КИП из реестра целей направления (07.11).
  const utilizationTarget = directionGoals(calculation).use / 100;
  const tripDaysTotal = trips.reduce((sum, trip) =>
    sum + Math.max(0, (Date.parse(trip.ends_at) - Date.parse(trip.starts_at)) / 86_400_000), 0);
  const marginPerTripDay = tripDaysTotal ? contribution / tripDaysTotal : 0;
  const normDays = calendarDays * utilizationTarget;
  // Работа = рейсы + перегоны: перегон — часть задания (18.11).
  const workAndTransfer = machineDays.work + machineDays.transfer;
  const lostProfit = Math.max(0, normDays - workAndTransfer) * marginPerTripDay;
  const utilization = {
    hours,hourBasis:ratios(hours),breakdown,onlineByDay,
    vehicles: fleet.length, days: dayCount, periodDays: Math.round(days),
    futureDays: Math.max(0, Math.round(days) - dayCount), calendarDays, machineDays,
    techDays, lineDays, workDays: workAndTransfer, idleDays: machineDays.idle,
    utilizationTarget, normDays: Math.round(normDays),
    marginPerTripDay: Math.round(marginPerTripDay),
    lostProfit: Math.round(lostProfit)
  };

  const {ktg,kvl,kip,overall} = utilization.hourBasis;
  Object.assign(utilization, {ktg,kvl,kip,overall});
  // Доверие автоподбору за период: сколько рекомендаций принято, сколько
  // заменено и почему — причины замен обязательны и копятся здесь.
  const trustRow = db.prepare(`SELECT
      SUM(CASE WHEN outcome='accepted' THEN 1 ELSE 0 END) accepted,
      SUM(CASE WHEN outcome='overridden' THEN 1 ELSE 0 END) overridden
    FROM assign_drafts WHERE resolved_at>=? AND resolved_at<?`).get(from, to);
  // Свежесть отметок контроля за период — сводно для «Отчёта дня».
  const freshLags = db.prepare(`SELECT actual_arrival fact, updated_at entered FROM trip_stops
    WHERE actual_arrival IS NOT NULL AND updated_at >= ? AND updated_at < ?`)
    .all(String(from).slice(0, 19).replace('T', ' '), String(to).slice(0, 19).replace('T', ' '))
    .map(r => (Date.parse(String(r.entered).replace(' ', 'T') + 'Z') - Date.parse(r.fact)) / 3_600_000)
    .filter(h => Number.isFinite(h) && h > -0.2).sort((a, b) => a - b);
  const controlFreshness = freshLags.length ? {
    marks: freshLags.length,
    realtimePct: Math.round(freshLags.filter(h => h <= 0.5).length / freshLags.length * 100),
    medianH: Math.round(freshLags[Math.floor(freshLags.length / 2)] * 10) / 10,
    driverMarks: db.prepare(`SELECT COUNT(*) n FROM audit_log WHERE action='driver-step'
      AND created_at >= ? AND created_at < ?`)
      .get(String(from).slice(0, 19).replace('T', ' '), String(to).slice(0, 19).replace('T', ' ')).n
  } : null;

  const assignTrust = {
    accepted: trustRow.accepted || 0,
    overridden: trustRow.overridden || 0,
    overrides: db.prepare(`SELECT v.plate recommended, d.override_reason reason,
        d.resolved_at, va.plate assigned, o.customer_name customer
      FROM assign_drafts d
      JOIN vehicles v ON v.id=d.vehicle_id
      JOIN orders o ON o.id=d.order_id
      LEFT JOIN trips t ON t.id=o.trip_id
      LEFT JOIN vehicles va ON va.id=t.vehicle_id
      WHERE d.outcome='overridden' AND d.resolved_at>=? AND d.resolved_at<?
      ORDER BY d.resolved_at DESC LIMIT 40`).all(from, to)
  };

  const repairKmTotal = db.prepare(`SELECT COALESCE(SUM(repair_km),0) total
    FROM vehicle_dispositions WHERE kind='repair' AND starts_at>=? AND starts_at<?`)
    .get(from, to).total;
  const loadedKmTotal = trips.reduce((sum, trip) => sum + Number(trip.distance_km || 0), 0);
  const perKmRate = Number(calculation.costPerKm || 0) + Number(calculation.insuranceAndRoadsPerKm || 0);

  return {
    utilization,
    rawNetRevenue:netRevenue,
    missingUnloadCount:db.prepare(`SELECT count(*) n FROM trips WHERE status IN ('unloaded','done','paid')
      AND datetime(unloaded_at) IS NULL AND datetime(ends_at)>=datetime(?) AND datetime(ends_at)<datetime(?)`).get(from,to).n,
    assignTrust,
    controlFreshness,
    emptyKm: Math.round(emptyKmTotal),
    repairKm: Math.round(repairKmTotal),
    loadedKm: Math.round(loadedKmTotal),
    emptyRatio: loadedKmTotal + emptyKmTotal + repairKmTotal
      ? (emptyKmTotal + repairKmTotal) / (loadedKmTotal + emptyKmTotal + repairKmTotal) : 0,
    emptyCost: Math.round((emptyKmTotal + repairKmTotal) * perKmRate),
    from, to, days, trips: trips.length, vehicles: vehicleCount,
    factRevenue: Math.round(factRevenue), netRevenue: Math.round(netRevenue), netRevenueDone: Math.round(netRevenueDone),
    bookedNet: Math.round(bookedNet), netPast: Math.round(netPast), remainingDays,
    contribution: Math.round(contribution), fixed: Math.round(fixed),
    operationalProfit: Math.round(operationalProfit),
    operationalMargin: netRevenue ? operationalProfit / netRevenue : 0,
    byVehicleType: [...byType.values()].map(item => {
      const typeFixed = fixedPerVehicleDay * [...item.vehicles].reduce((n,id)=>n+(soldDays.get(id) ?? days),0);
      return {
        ...item, vehicles: item.vehicles.size, netRevenue: Math.round(item.netRevenue),
        contribution: Math.round(item.contribution),
        fixed: Math.round(typeFixed), operationalProfit: Math.round(item.contribution - typeFixed)
      };
    }).sort((a, b) => b.operationalProfit - a.operationalProfit)
  };
}

// Аналитика ресурса: вклад каждой сцепки за период — машино-дни по
// состояниям (та же методика midpoint, что и в reportSnapshot), КТГ,
// использование и выручка без НДС по дате выполнения. Используется
// модалкой «Аналитика» в «Ресурсе» и отчётом руководителя «По сцепкам».
export function vehicleUtilization(db, fromValue, toValue) {
  const from = reportBoundary(fromValue, 'from');
  const to = reportBoundary(toValue, 'to');
  if (Date.parse(to) <= Date.parse(from)) {
    throw Object.assign(new Error('Период задан неверно'), { status: 422 });
  }
  const calculation = calcSettings(db); // канон: включает vat7Customers
  // Будущие дни периода не учитываются (см. reportSnapshot).
  const tomorrowMs = moscowTomorrowMs();
  const dayCount = Math.max(0, Math.round((Math.min(Date.parse(to), tomorrowMs) - Date.parse(from)) / 86_400_000));
  const fromMs = Date.parse(from);
  const fleet = db.prepare(`SELECT v.id,v.plate,v.in_since,v.sold_on,v.driver_name,vt.name type_name FROM vehicles v
    JOIN vehicle_types vt ON vt.id=v.type_id WHERE v.status<>'out' OR v.sold_from_status<>'out' ORDER BY v.plate`).all();
  const dispositionRows = db.prepare(`SELECT vehicle_id,kind,starts_at,ends_at
    FROM vehicle_dispositions WHERE datetime(starts_at)<datetime(?) AND datetime(ends_at)>datetime(?)`).all(to, from);
  const tripRows = db.prepare(`SELECT vehicle_id,status,starts_at,ends_at,on_line_at,unloaded_at FROM trips
    WHERE status<>'rejected' AND datetime(coalesce(on_line_at,starts_at))<datetime(?) AND (status='run' OR datetime(coalesce(unloaded_at,ends_at))>datetime(?))`).all(to, from);
  const revenueRows = db.prepare(`SELECT vehicle_id,customer_name,revenue_vat,cash,distance_km,empty_km
    FROM trips WHERE status IN ('unloaded','done','paid') AND datetime(unloaded_at)>=datetime(?) AND datetime(unloaded_at)<datetime(?)`).all(from, to);
  const repairKmByVehicle = new Map(db.prepare(`SELECT vehicle_id, SUM(repair_km) total
    FROM vehicle_dispositions WHERE kind='repair' AND repair_km IS NOT NULL
      AND starts_at>=? AND starts_at<? GROUP BY vehicle_id`).all(from, to)
    .map(row => [row.vehicle_id, row.total]));
  const byVehicleDispositions = Map.groupBy(dispositionRows, row => row.vehicle_id);
  const byVehicleTrips = Map.groupBy(tripRows, row => row.vehicle_id);
  const byVehicleRevenue = Map.groupBy(revenueRows, row => row.vehicle_id);
  const mskDay = ms=>new Date(ms+10800000).toISOString().slice(0,10);
  const start=mskDay(Date.parse(from)),end=mskDay(Math.min(Date.parse(to),Date.now()));
  const movement=start<end && dayCount<=366 ? mileageReport(db,start,end) : null;
  const byPlate=new Map(movement?.perVehicle.map(r=>[r.plate,r])||[]);
  const items = fleet.filter(v=>firstFleetDay(v,fromMs)<fleetEndDay(v,fromMs,dayCount)).map(vehicle => {
    const dispositions = byVehicleDispositions.get(vehicle.id) || [];
    const trips = byVehicleTrips.get(vehicle.id) || [];
    const firstDay = firstFleetDay(vehicle,fromMs);
    const endDay = fleetEndDay(vehicle,fromMs,dayCount);
    const balance=vehicleHours(trips,dispositions,fromMs+firstDay*86400000,fromMs+endDay*86400000);
    const basis=ratios(balance.hours);
    const counts = { work: 0, transfer: 0, repair: 0, noDriver: 0, shift: 0, idle: 0, out: 0 };
    for (let day = firstDay; day < endDay; day += 1) {
      counts[dayStateOf(trips, dispositions, fromMs + day * 86_400_000)] += 1;
    }
    const netRevenue = (byVehicleRevenue.get(vehicle.id) || [])
      .reduce((sum, trip) => sum + tripNet(trip, calculation), 0);
    const vehicleTripRows = byVehicleRevenue.get(vehicle.id) || [];
    const loadedKm = vehicleTripRows.reduce((sum, row) => sum + Number(row.distance_km || 0), 0);
    const emptyKm = vehicleTripRows.reduce((sum, row) => sum + Number(row.empty_km || 0), 0) +
      Number(repairKmByVehicle.get(vehicle.id) || 0);
    return {
      vehicleId: vehicle.id, plate: vehicle.plate,
      driver: vehicle.driver_name || '', type: vehicle.type_name,
      ...counts,
      movementKm:byPlate.get(vehicle.plate)?.source==='нет данных'?null:byPlate.get(vehicle.plate)?.km??null,
      movementBalance:byPlate.get(vehicle.plate)?.balance,
      movementSource:byPlate.get(vehicle.plate)?.source??null,
      loadedKm: Math.round(loadedKm),
      emptyKm: Math.round(emptyKm),
      emptyRatio: loadedKm + emptyKm ? emptyKm / (loadedKm + emptyKm) : 0,
      trips: vehicleTripRows.length,
      hours:balance.hours, ktg:basis.ktg, utilization:basis.overall,
      netRevenue: Math.round(netRevenue)
    };
  });
  return { from, to, days: dayCount, items, movementTo:movement?.to, movementKm:movement?.totalKm };
}

// ── Простой под погрузкой и под выгрузкой (претензии клиентам) ──
// Отсчёт — от планового времени операции по заявке клиента (окно «с»/«по»),
// но не раньше фактического прибытия: опоздание машины на точку виной
// клиента не является. Конец — факт завершения операции (убытие, окончание
// работ, выгрузка); у стоящих сейчас — текущий момент, простой растёт.
// Случай без отметки прибытия не фиксируется: претензия бездоказательна.
// Сверх бесплатного норматива (demurrageFreeHours) клиенту выставляется
// каждый начатый час по тарифу demurrageRatePerHour.
const demurrageTs = value => value
  ? Date.parse(String(value).includes('T') ? value : `${String(value).replace(' ', 'T')}Z`)
  : NaN;

export function demurrageSettings(db) {
  const row = db.prepare(`SELECT value_json FROM settings WHERE key='calculation'`).get();
  const calculation = row ? JSON.parse(row.value_json) : {};
  return {
    freeHours: Number(calculation.demurrageFreeHours ?? 8),
    rate: Number(calculation.demurrageRatePerHour ?? 1000)
  };
}

export function demurrageCases(db, nowMs = Date.now()) {
  const { freeHours, rate } = demurrageSettings(db);
  // Договорной простой из профиля клиента (этап 3, 22.09): у кого ставка
  // заведена — их часы/тариф и признак contractual (только такие кейсы
  // становятся претензиями автоматически); остальным глобальные
  // настройки — аналитика «дорогих ворот», не претензия.
  const contracts = new Map(db.prepare(`SELECT customer_name, demurrage_rate, demurrage_free_hours
      FROM customer_profiles WHERE demurrage_rate IS NOT NULL AND demurrage_rate > 0`).all()
    .map(row => [row.customer_name.trim().toLowerCase(),
      { rate: row.demurrage_rate, freeHours: row.demurrage_free_hours ?? freeHours }]));
  const since = new Date(nowMs - 45 * 86_400_000).toISOString();
  const trips = db.prepare(`SELECT t.id,t.status,t.starts_at,t.ends_at,t.order_id,t.order_no,
      t.customer_name,t.from_point,t.to_point,t.arrived_at,t.unloaded_at,t.on_line_at,
      v.plate vehicle_plate,v.trailer_plate,v.driver_name
    FROM trips t JOIN vehicles v ON v.id=t.vehicle_id
    WHERE t.status<>'rejected' AND t.ends_at>?`).all(since);
  const couplings=fleetTimeline(db);
  // Батч вместо N+1 (04.11, находка Э0 «Скорости»): по запросу заказа и
  // точек на КАЖДЫЙ из ~2,5 тыс. рейсов окна этот расчёт держал event
  // loop ~1,5 с на каждой пересборке кэша — теперь три запроса на всех.
  const ordersBatch = db.prepare(`SELECT * FROM orders
    WHERE deleted_at IS NULL AND (
      trip_id IN (SELECT id FROM trips WHERE status<>'rejected' AND ends_at>?)
      OR id IN (SELECT order_id FROM trips
        WHERE status<>'rejected' AND ends_at>? AND order_id IS NOT NULL))`).all(since, since);
  const orderByTrip = new Map();
  const orderById = new Map();
  for (const order of ordersBatch) {
    if (order.trip_id) orderByTrip.set(order.trip_id, order);
    orderById.set(order.id, order);
  }
  const stopsByTrip = new Map();
  for (const stop of db.prepare(`SELECT s.* FROM trip_stops s
      JOIN trips t ON t.id=s.trip_id
      WHERE t.status<>'rejected' AND t.ends_at>? ORDER BY s.trip_id, s.seq`).all(since)) {
    if (!stopsByTrip.has(stop.trip_id)) stopsByTrip.set(stop.trip_id, []);
    stopsByTrip.get(stop.trip_id).push(stop);
  }
  const cases = [];
  const push = (trip, order, kind, point, planMs, arrivedMs, endMs, open) => {
    const customer = trip.customer_name || order?.customer_name || '';
    const contract = contracts.get(customer.trim().toLowerCase()) || null;
    const caseFree = contract ? contract.freeHours : freeHours;
    const caseRate = contract ? contract.rate : rate;
    // План неизвестен (нет заявки и дат) — отсчёт от прибытия.
    const startMs = Number.isFinite(planMs) ? Math.max(planMs, arrivedMs) : arrivedMs;
    const idleHours = (endMs - startMs) / 3_600_000;
    if (!(idleHours > caseFree)) return;
    const paidHours = Math.ceil(idleHours - caseFree);
    cases.push({
      tripId: trip.id, kind, open,
      customer,
      contractual: Boolean(contract),
      orderNo: String(trip.order_no || order?.order_no || ''),
      vehiclePlate: trip.vehicle_plate, trailerPlate: trailerAt(couplings,trip.vehicle_plate,new Date(arrivedMs).toISOString()) || '',
      driverName: trip.driver_name || '', point: point || '',
      planAt: new Date(Number.isFinite(planMs) ? planMs : arrivedMs).toISOString(),
      arrivedAt: new Date(arrivedMs).toISOString(),
      finishedAt: open ? null : new Date(endMs).toISOString(),
      idleHours: Math.round(idleHours * 10) / 10,
      paidHours, rate: caseRate, amount: paidHours * caseRate
    });
  };
  for (const trip of trips) {
    const order = orderByTrip.get(trip.id) || (trip.order_id ? orderById.get(trip.order_id) : null) || null;
    const stops = stopsByTrip.get(trip.id) || [];
    const firstLoad = stops.find(stop => stop.kind === 'P');
    const lastUnload = [...stops].reverse().find(stop => stop.kind === 'D');
    // Погрузка: план — окно «с» заявки; факты — первая P-стоянка,
    // завершение — убытие/окончание работ/вывод на линию.
    const loadArrived = demurrageTs(firstLoad?.actual_arrival);
    if (Number.isFinite(loadArrived)) {
      const loadPlan = demurrageTs(order?.window_from) || demurrageTs(trip.starts_at);
      const loadEnd = demurrageTs(firstLoad?.actual_departure)
        || demurrageTs(firstLoad?.work_finished_at) || demurrageTs(trip.on_line_at);
      const open = !Number.isFinite(loadEnd) && trip.status === 'plan';
      if (Number.isFinite(loadEnd) || open) {
        push(trip, order, 'load', firstLoad?.point || trip.from_point,
          loadPlan, loadArrived, Number.isFinite(loadEnd) ? loadEnd : nowMs, open);
      }
    }
    // Выгрузка: план — окно «по» заявки; факты — последняя D-стоянка
    // либо этапы рейса (прибыл на выгрузку / выгружен).
    const unloadArrived = demurrageTs(lastUnload?.actual_arrival) || demurrageTs(trip.arrived_at);
    if (Number.isFinite(unloadArrived)) {
      const unloadPlan = demurrageTs(order?.window_to) || demurrageTs(trip.ends_at);
      const unloadEnd = demurrageTs(lastUnload?.actual_departure)
        || demurrageTs(lastUnload?.work_finished_at) || demurrageTs(trip.unloaded_at);
      const open = !Number.isFinite(unloadEnd) && trip.status === 'run';
      if (Number.isFinite(unloadEnd) || open) {
        push(trip, order, 'unload', lastUnload?.point || trip.to_point,
          unloadPlan, unloadArrived, Number.isFinite(unloadEnd) ? unloadEnd : nowMs, open);
      }
    }
  }
  cases.sort((a, b) => Number(b.open) - Number(a.open) || b.amount - a.amount);
  return cases;
}

// Лёгкая сводка для bootstrap: плашки во всех блоках.
export function demurrageSummary(db, nowMs = Date.now()) {
  const cases = demurrageCases(db, nowMs);
  const open = cases.filter(item => item.open);
  const monthPrefix = new Date(nowMs).toISOString().slice(0, 7);
  const month = db.prepare(`SELECT COUNT(*) c, COALESCE(SUM(amount),0) s
    FROM demurrage_claims WHERE status<>'cancelled' AND created_day LIKE ?`)
    .get(`${monthPrefix}%`);
  return {
    openCount: open.length,
    openLoad: open.filter(item => item.kind === 'load').length,
    openUnload: open.filter(item => item.kind === 'unload').length,
    openAmount: open.reduce((sum, item) => sum + item.amount, 0),
    monthCount: month.c, monthAmount: month.s
  };
}

// ── Внутренний чат: видимость сообщений ──
// Четыре вида переписок (как в Telegram):
// «Общий» — людские сообщения без адресата, видят все;
// «Конвейер» — авто-уведомления процесса, каждому по его ролям
//   (target_role входит в роли сотрудника; без target_role — всем);
// личные — только отправитель и получатель;
// группы — участники чата (chat_members). Поллинг инкрементальный по id.
export function chatMessages(db, userId, userRoles = [], after = 0, changedSince = '') {
  // Руководитель направления работает под учёткой admin (решение 11.11),
  // а уведомления «руководителю» адресуются роли manager — админ видит
  // их тоже, иначе ТЗ и заявки уходят в пустоту (разбор 12.11).
  const effectiveRoles = userRoles.includes('admin') && !userRoles.includes('manager')
    ? [...userRoles, 'manager'] : userRoles;
  const rolesJson = JSON.stringify(effectiveRoles);
  const visible = `(
    (recipient_id IS NULL AND chat_id IS NULL AND kind='user')
    OR (kind='auto' AND chat_id IS NULL AND recipient_id IS NULL
        AND (target_role IS NULL OR target_role IN (SELECT value FROM json_each(?))))
    OR recipient_id=? OR (author_id=? AND recipient_id IS NOT NULL)
    OR chat_id IN (SELECT m.chat_id FROM chat_members m
        JOIN chats c ON c.id=m.chat_id AND c.deleted_at IS NULL WHERE m.user_id=?)
  )`;
  const params = [rolesJson, userId, userId, userId];
  // Удалённые отдаются строкой-заглушкой (пузырь «удалено» в ленте),
  // правленые — с updated_at, ответы — с хвостом цитаты (reply_*).
  const fields = `m.*,
    r.author_name reply_author,
    CASE WHEN r.deleted_at IS NOT NULL THEN '' ELSE substr(r.text, 1, 120) END reply_text,
    (SELECT json_group_array(json_object('emoji', x.emoji, 'userId', x.user_id, 'name', x.user_name))
      FROM message_reactions x WHERE x.message_id=m.id) reactions`;
  const items = (after > 0
    ? db.prepare(`SELECT ${fields} FROM (SELECT * FROM messages WHERE id>? AND ${visible}
        ORDER BY id LIMIT 300) m
        LEFT JOIN messages r ON r.id=m.reply_to_id ORDER BY m.id`).all(after, ...params)
    : db.prepare(`SELECT ${fields} FROM (SELECT * FROM messages WHERE ${visible}
        ORDER BY id DESC LIMIT 300) m
        LEFT JOIN messages r ON r.id=m.reply_to_id ORDER BY m.id`).all(...params))
    .map(item => item.deleted_at ? { ...item, text: '' } : item);
  const lastId = db.prepare('SELECT MAX(id) id FROM messages').get().id || 0;
  // Правки и удаления между опросами: открытые у коллег вкладки заменяют
  // такие сообщения на месте (новых id у правок нет — одним after их
  // не увидеть). Сравнение строковое: формат CURRENT_TIMESTAMP стабилен.
  let changed = [];
  if (changedSince) {
    changed = db.prepare(`SELECT ${fields} FROM (SELECT * FROM messages WHERE ${visible}
        AND (updated_at >= ? OR deleted_at >= ? OR reacted_at >= ?) ORDER BY id DESC LIMIT 100) m
        LEFT JOIN messages r ON r.id=m.reply_to_id ORDER BY m.id`)
      .all(...params, changedSince, changedSince, changedSince)
      .map(item => item.deleted_at ? { ...item, text: '' } : item);
  }
  return { items, lastId, changed, serverNow: new Date().toISOString().slice(0, 19).replace('T', ' ') };
}

// Группы пользователя со списком участников — для списка чатов.
export function chatGroups(db, userId) {
  return db.prepare(`SELECT c.id, c.title, c.created_by,
      (SELECT json_group_array(json_object('id', u.id, 'name', u.full_name))
       FROM chat_members m JOIN users u ON u.id=m.user_id WHERE m.chat_id=c.id) members
    FROM chats c
    WHERE c.deleted_at IS NULL
      AND c.id IN (SELECT chat_id FROM chat_members WHERE user_id=?)
    ORDER BY c.title`).all(userId)
    .map(row => ({ ...row, members: JSON.parse(row.members || '[]') }));
}


// ── CRM-карточка клиента: праздники, ближайшие даты, сводка ──
// Поздравления — часть ведения клиента: дни рождения контактов и деловые
// праздники напоминаются продажам заранее (чат «Конвейер») и видны в карточке.
export const HOLIDAYS = [
  { mmdd: '01-01', name: 'Новый год', before: 7 },
  { mmdd: '02-23', name: 'День защитника Отечества', before: 3 },
  { mmdd: '03-08', name: 'Международный женский день', before: 3 },
  { mmdd: '05-01', name: 'Праздник Весны и Труда', before: 2 },
  { mmdd: '05-09', name: 'День Победы', before: 2 },
  { mmdd: '06-12', name: 'День России', before: 2 },
  { mmdd: '11-04', name: 'День народного единства', before: 2 },
  { mmdd: '11-20', name: 'День работника транспорта', before: 3 }
];

// Дней до ближайшей годовщины даты 'MM-DD' (или 'YYYY-MM-DD') от nowMs (UTC-дни).
export function daysUntilAnnual(value, nowMs = Date.now()) {
  const mmdd = String(value || '').slice(-5);
  if (!/^\d{2}-\d{2}$/.test(mmdd)) return null;
  const today = new Date(nowMs);
  const todayUtc = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  for (const year of [today.getUTCFullYear(), today.getUTCFullYear() + 1]) {
    const target = Date.parse(`${year}-${mmdd}T00:00:00Z`);
    if (!Number.isFinite(target)) return null;
    const diff = Math.round((target - todayUtc) / 86_400_000);
    if (diff >= 0) return diff;
  }
  return null;
}

// Ближайшие поводы: дни рождения контактов клиентов и праздники в горизонте.
export function upcomingCustomerDates(db, nowMs = Date.now(), horizonDays = 7) {
  const items = [];
  for (const contact of db.prepare(`SELECT * FROM customer_contacts WHERE birthday IS NOT NULL AND birthday<>''`).all()) {
    const daysLeft = daysUntilAnnual(contact.birthday, nowMs);
    if (daysLeft === null || daysLeft > horizonDays) continue;
    items.push({ kind: 'birthday', customer: contact.customer_name, contactId: contact.id,
      contact: contact.full_name, position: contact.position, date: contact.birthday.slice(-5), daysLeft });
  }
  for (const holiday of HOLIDAYS) {
    const daysLeft = daysUntilAnnual(holiday.mmdd, nowMs);
    if (daysLeft === null || daysLeft > Math.max(horizonDays, holiday.before)) continue;
    items.push({ kind: 'holiday', name: holiday.name, date: holiday.mmdd, daysLeft, before: holiday.before });
  }
  return items.sort((a, b) => a.daysLeft - b.daysLeft);
}

export function customerCard(db, name, nowMs = Date.now()) {
  const profile = db.prepare('SELECT * FROM customer_profiles WHERE customer_name=?').get(name) || {
    customer_name: name, inn: '', segment: '', status: 'active', manager_id: null,
    contract_no: '', contract_until: null, payment_days: null, conditions: '', next_contact_at: null,
    tags: '', vat_low: 0
  };
  const manager = profile.manager_id
    ? db.prepare('SELECT full_name FROM users WHERE id=?').get(profile.manager_id)?.full_name || '' : '';
  const contacts = db.prepare('SELECT * FROM customer_contacts WHERE customer_name=? ORDER BY full_name').all(name)
    .map(contact => ({ ...contact, daysToBirthday: contact.birthday ? daysUntilAnnual(contact.birthday, nowMs) : null }));
  const notes = db.prepare(`SELECT * FROM customer_notes WHERE customer_name=?
    ORDER BY created_at DESC LIMIT 60`).all(name);
  const orders = db.prepare(`SELECT o.*, t.status trip_status, t.vehicle_id, v.plate vehicle_plate
    FROM orders o LEFT JOIN trips t ON t.id=o.trip_id LEFT JOIN vehicles v ON v.id=t.vehicle_id
    WHERE o.customer_name=? AND o.deleted_at IS NULL ORDER BY o.window_from DESC LIMIT 40`).all(name);
  const trips = db.prepare(`SELECT status, starts_at, ends_at, revenue_vat, from_zone_id, to_zone_id,
      from_point, to_point,
      (SELECT name FROM zones WHERE id=trips.from_zone_id) from_name,
      (SELECT name FROM zones WHERE id=trips.to_zone_id) to_name
    FROM trips WHERE customer_name=? AND status<>'rejected'`).all(name);
  const ms30 = nowMs - 30 * 86_400_000;
  const ms90 = nowMs - 90 * 86_400_000;
  const doneStatuses = new Set(['unloaded', 'done', 'paid']);
  const done = trips.filter(trip => doneStatuses.has(trip.status));
  const endMs = trip => Date.parse(trip.ends_at);
  const sum = list => list.reduce((acc, trip) => acc + Number(trip.revenue_vat || 0), 0);
  const last30 = done.filter(trip => endMs(trip) >= ms30);
  const last90 = done.filter(trip => endMs(trip) >= ms90);
  const lanes = {};
  for (const trip of trips) {
    const key = `${trip.from_name || ''} → ${trip.to_name || ''}`;
    lanes[key] = (lanes[key] || 0) + 1;
  }
  const claims = db.prepare(`SELECT COUNT(*) c, COALESCE(SUM(amount),0) s FROM demurrage_claims
    WHERE customer_name=? AND status<>'cancelled'`).get(name);
  const lastTripMs = done.length ? Math.max(...done.map(endMs)) : null;
  return {
    name, profile: { ...profile, manager_name: manager }, contacts, notes, orders,
    stats: {
      tripsTotal: trips.length, tripsDone: done.length,
      active: trips.filter(trip => trip.status === 'plan' || trip.status === 'run').length,
      count30: last30.length, sum30: sum(last30), count90: last90.length, sum90: sum(last90),
      sumAll: sum(done), avgCheck: done.length ? sum(done) / done.length : 0,
      lastTripAt: lastTripMs ? new Date(lastTripMs).toISOString() : null,
      daysSinceLast: lastTripMs ? Math.floor((nowMs - lastTripMs) / 86_400_000) : null,
      firstTripAt: trips.length ? trips.map(trip => trip.starts_at).sort()[0] : null,
      topLanes: Object.entries(lanes).sort((a, b) => b[1] - a[1]).slice(0, 4)
        .map(([lane, count]) => ({ lane, count })),
      claimsCount: claims.c, claimsSum: claims.s,
      // Внештатки клиента за 180 дней (Э3, 03.11): акты и возвраты —
      // аргумент продажам о качестве работы с этим клиентом.
      incidents: (() => {
        const result = { act: 0, return: 0 };
        for (const row of db.prepare(`SELECT i.kind, COUNT(*) c FROM trip_incidents i
            JOIN trips t ON t.id=i.trip_id
            WHERE trim(t.customer_name)=trim(?) AND i.kind IN ('act','return')
              AND datetime(i.created_at) > datetime('now','-180 days')
            GROUP BY i.kind`).all(name)) result[row.kind] = row.c;
        return result;
      })(),
      // Фактические «ворота» клиента (медианы из gate_facts) — аргумент для
      // договора: сколько бесплатного простоя закладывать и какой тариф.
      gateLoad: db.prepare(`SELECT median_hours h, samples s FROM gate_facts WHERE key=?`)
        .get(`cust-load:${String(name).trim().toLowerCase()}`) || null,
      gateUnload: db.prepare(`SELECT median_hours h, samples s FROM gate_facts WHERE key=?`)
        .get(`cust-unload:${String(name).trim().toLowerCase()}`) || null
    },
    dates: upcomingCustomerDates(db, nowMs, 30).filter(item => item.kind === 'holiday' || item.customer === name)
  };
}


// ── Правило «два рейса»: машины в пути без назначенного следующего рейса ──
// Выборка для сигнала логисту: плановая выгрузка в ближайшие horizonMs
// (по умолчанию 2 часа) или уже просрочена, а следующего рейса (план с
// началом не раньше текущего) у машины нет; по каждому рейсу — один раз
// (trips.next_alert_at).
export function tripsWithoutNext(db, nowMs = Date.now(), horizonMs = 2 * 3_600_000, onlyUnalerted = true) {
  const until = new Date(nowMs + horizonMs).toISOString();
  const rows = db.prepare(`SELECT t.id, t.vehicle_id, t.starts_at, t.ends_at, t.to_point, t.customer_name,
      t.next_alert_at, t.next_sales_alert_at, v.plate,
      (SELECT name FROM zones WHERE id=t.to_zone_id) to_name
    FROM trips t JOIN vehicles v ON v.id=t.vehicle_id
    WHERE t.status='run' AND t.ends_at<=? ORDER BY t.ends_at`).all(until);
  const hasNext = db.prepare(`SELECT 1 FROM trips WHERE vehicle_id=? AND status='plan'
    AND id<>? AND starts_at>=? LIMIT 1`);
  return rows.filter(trip => (!onlyUnalerted || !trip.next_alert_at) &&
    !hasNext.get(trip.vehicle_id, trip.id, trip.starts_at));
}

// Разложение фактических стыков (проект «Целевой стык», 24.09): для пар
// «рейс → следующий той же машины» с выгрузкой в периоде — часы стыка
// (выгрузка → старт следующего) и из чего он состоит: ждали ЗАКАЗ
// (следующий ещё не был создан), ждали ОКНО погрузки клиента, прочее
// (подгон и хвосты). Стыки дольше 7 суток отбрасываются (простой, не стык).
export function gapStats(db, fromIso, toIso) {
  const ts = value => value ? Date.parse(String(value).replace(' ', 'T')) : NaN;
  const winStmt = db.prepare('SELECT window_from FROM orders WHERE id=?');
  const byVehicle = new Map();
  for (const trip of db.prepare(`SELECT vehicle_id, starts_at, unloaded_at, created_at, order_id
      FROM trips WHERE status<>'rejected'
        AND starts_at >= datetime(?, '-40 day') AND starts_at < datetime(?, '+10 day')
      ORDER BY vehicle_id, starts_at`).all(fromIso, toIso)) {
    if (!byVehicle.has(trip.vehicle_id)) byVehicle.set(trip.vehicle_id, []);
    byVehicle.get(trip.vehicle_id).push(trip);
  }
  const gaps = [];
  let waitOrderSum = 0;
  let waitSlotSum = 0;
  for (const list of byVehicle.values()) {
    for (let i = 0; i + 1 < list.length; i += 1) {
      const a = list[i];
      const b = list[i + 1];
      const unlo = ts(a.unloaded_at);
      if (!Number.isFinite(unlo) || a.unloaded_at < fromIso || a.unloaded_at >= toIso) continue;
      const gapH = (ts(b.starts_at) - unlo) / 3.6e6;
      if (!(gapH >= 0 && gapH <= 7 * 24)) continue;
      const created = ts(b.created_at);
      const waitOrder = Number.isFinite(created) ? Math.min(gapH, Math.max(0, (created - unlo) / 3.6e6)) : 0;
      const win = b.order_id ? ts(winStmt.get(b.order_id)?.window_from) : NaN;
      const waitSlot = Number.isFinite(win)
        ? Math.max(0, Math.min((win - Math.max(unlo, Number.isFinite(created) ? created : unlo)) / 3.6e6, gapH - waitOrder))
        : 0;
      gaps.push(gapH);
      waitOrderSum += waitOrder;
      waitSlotSum += waitSlot;
    }
  }
  if (!gaps.length) return { pairs: 0, medianH: null, avgH: null, waitOrderAvg: null, waitSlotAvg: null, gaps: [] };
  const sorted = [...gaps].sort((x, y) => x - y);
  const round1 = value => Math.round(value * 10) / 10;
  return {
    pairs: gaps.length,
    medianH: round1(sorted[Math.floor(sorted.length / 2)]),
    avgH: round1(gaps.reduce((s, v) => s + v, 0) / gaps.length),
    waitOrderAvg: round1(waitOrderSum / gaps.length),
    waitSlotAvg: round1(waitSlotSum / gaps.length),
    gaps
  };
}

// Стыковка по назначающим (заказ 28.09): те же пары «рейс → следующий»,
// атрибуция — кто СОЗДАЛ следующий рейс. Показывает, кто держит цель
// «следующий до выгрузки», а кто разбирает выгрузки задним числом.
export function nextAssignersReport(db, fromIso, toIso) {
  const ts = value => value ? Date.parse(String(value).replace(' ', 'T')) : NaN;
  const median = list => { list.sort((a, b) => a - b); return list.length ? list[Math.floor(list.length / 2)] : null; };
  const names = new Map(db.prepare('SELECT id, full_name FROM users').all()
    .map(row => [row.id, row.full_name]));
  const byVehicle = new Map();
  for (const trip of db.prepare(`SELECT vehicle_id, starts_at, unloaded_at, created_at, created_by
      FROM trips WHERE status<>'rejected'
        AND starts_at >= datetime(?, '-40 day') AND starts_at < datetime(?, '+10 day')
      ORDER BY vehicle_id, starts_at`).all(fromIso, toIso)) {
    if (!byVehicle.has(trip.vehicle_id)) byVehicle.set(trip.vehicle_id, []);
    byVehicle.get(trip.vehicle_id).push(trip);
  }
  const agg = new Map();
  for (const list of byVehicle.values()) {
    for (let i = 0; i + 1 < list.length; i += 1) {
      const a = list[i];
      const b = list[i + 1];
      const unlo = ts(a.unloaded_at);
      if (!Number.isFinite(unlo) || a.unloaded_at < fromIso || a.unloaded_at >= toIso) continue;
      const gap = (ts(b.starts_at) - unlo) / 3.6e6;
      if (!(gap >= 0 && gap <= 7 * 24)) continue;
      const who = names.get(b.created_by) || 'система/1С';
      if (!agg.has(who)) agg.set(who, { name: who, pairs: 0, before: 0, gaps: [], lag: [] });
      const item = agg.get(who);
      item.pairs += 1;
      item.gaps.push(gap);
      const created = ts(b.created_at);
      if (Number.isFinite(created) && created <= unlo) item.before += 1;
      else if (Number.isFinite(created)) item.lag.push((created - unlo) / 3.6e6);
    }
  }
  const round1 = value => value == null ? null : Math.round(value * 10) / 10;
  return [...agg.values()].filter(item => item.pairs >= 5).map(item => ({
    name: item.name, pairs: item.pairs,
    beforePct: Math.round(item.before / item.pairs * 100),
    gapMedianH: round1(median(item.gaps)),
    lagMedianH: item.lag.length ? round1(median(item.lag)) : null
  })).sort((a, b) => b.pairs - a.pairs);
}

// Норматив стыковки (разбор 23.09): доля рейсов периода, у которых
// следующий рейс той же машины был СОЗДАН до фактической выгрузки —
// такой стык в среднем 8 ч против 27,6 у назначенных после. Пары без
// следующего рейса вовсе не считаются (следующий мог ещё не появиться).
// Цель руководителя — calculation.nextAssignTargetPct.
export function nextAssignedShare(db, fromIso, toIso) {
  const ts = value => value ? Date.parse(String(value).replace(' ', 'T')) : NaN;
  const nextStmt = db.prepare(`SELECT created_at FROM trips
    WHERE vehicle_id=? AND status<>'rejected' AND starts_at>? ORDER BY starts_at LIMIT 1`);
  let before = 0;
  let total = 0;
  for (const trip of db.prepare(`SELECT vehicle_id, starts_at, unloaded_at FROM trips
      WHERE status IN ('unloaded','done','paid') AND unloaded_at >= ? AND unloaded_at < ?`)
    .all(fromIso, toIso)) {
    const next = nextStmt.get(trip.vehicle_id, trip.starts_at);
    if (!next) continue;
    total += 1;
    if (ts(next.created_at) <= ts(trip.unloaded_at)) before += 1;
  }
  return { before, total, pct: total ? Math.round(before / total * 100) : null };
}

// ── Профиль водителя (заказ 24.09): метрики за период по каждому ──
// Водитель рейса — по закреплению driver_assignments на момент старта
// (пересадки учтены честно), фолбэк — текущий водитель сцепки. Vт — по
// машино-дням его закреплений (Пилот, справка); Vэ, опоздания, ворота
// и дисциплина отметок — из нашей механики (канон). Ворота выгрузки —
// в колонке отдельно: это клиентский процесс, водителя им не винят.
export function driverPeriodMetrics(db, fromIso, toIso) {
  const ts = value => value ? Date.parse(String(value).replace(' ', 'T')) : NaN;
  const median = list => { list.sort((a, b) => a - b); return list.length ? list[Math.floor(list.length / 2)] : null; };
  const assigns = db.prepare(`SELECT a.vehicle_id, a.starts_at, a.ends_at, d.full_name name
      FROM driver_assignments a JOIN drivers d ON d.id=a.driver_id
      WHERE a.starts_at < ? AND a.ends_at > ?`).all(toIso, fromIso);
  const currentName = new Map(db.prepare(`SELECT id, driver_name FROM vehicles`).all()
    .map(row => [row.id, (row.driver_name || '').trim()]));
  // Разбор Трещёва/Танцырева 28.09: пока постоянный водитель закреплён
  // подменой на ДРУГОЙ машине, рейсы его родной сцепки водит неоформленный
  // сменщик — фолбэк «текущий водитель» приписывал их постоянному, и у
  // человека выходили два борта разом с задвоенными километрами. Такие
  // рейсы теперь честно падают в строку «не оформлено», а не в приписку.
  const UNASSIGNED = '⚠ не оформлено (замена без закрепления)';
  const driverOf = (vehicleId, startsAt) => {
    const hit = assigns.find(a => a.vehicle_id === vehicleId && a.starts_at <= startsAt && a.ends_at > startsAt);
    if (hit?.name) return hit.name.trim();
    const current = (currentName.get(vehicleId) || '').trim();
    if (!current) return '';
    const busyElsewhere = assigns.some(a => a.name.trim() === current &&
      a.vehicle_id !== vehicleId && a.starts_at <= startsAt && a.ends_at > startsAt);
    return busyElsewhere ? UNASSIGNED : current;
  };
  const stopsStmt = db.prepare(`SELECT kind, seq, planned_arrival, actual_arrival, actual_departure
    FROM trip_stops WHERE trip_id=? ORDER BY seq`);
  const byDriver = new Map();
  const box = name => {
    if (!byDriver.has(name)) {
      byDriver.set(name, { name, trips: 0, km: 0, veList: [], lateLoad: 0, loadFacts: 0,
        lateUnload: 0, unloadFacts: 0, gates: [], clean: 0, chainTotal: 0,
        vehicles: new Set(), vtKm: 0, vtH: 0, kipWork: 0, kipTotal: 0 });
    }
    return byDriver.get(name);
  };
  // КИП водителя — тем же каноном работы экипажа (crew-fund.mjs), что
  // отчёт парка: работа = дорога (км/Vтех) + норматив ворот на каждую
  // операцию; база — время ЕГО рейсов (межрейсовые ожидания водителю
  // не вменяются — это ожидание заказа). Потолок — из настроек.
  const norms = crewNorms(db);
  const ceiling = Number(settingsObject(db).calculation?.kipCeilingPct ?? 67) / 100;
  const fundOpts = { ...norms, fromMs: Date.parse(fromIso), toMs: Date.parse(toIso) };
  const periodTrips = db.prepare(`SELECT id, vehicle_id, starts_at, on_line_at, arrived_at,
      unloaded_at, ends_at, distance_km, empty_km,
      COALESCE(actual_distance_km, distance_km) loaded_km,
      (SELECT COUNT(*) FROM trip_stops s2 WHERE s2.trip_id=trips.id) stops_n,
      (SELECT MIN(s.actual_departure) FROM trip_stops s
        WHERE s.trip_id=trips.id AND s.kind='P' AND s.actual_departure IS NOT NULL) dep,
      (SELECT MAX(s.actual_arrival) FROM trip_stops s
        WHERE s.trip_id=trips.id AND s.kind='D' AND s.actual_arrival IS NOT NULL) arr_d,
      (SELECT MAX(s.actual_departure) FROM trip_stops s
        WHERE s.trip_id=trips.id AND s.kind='D' AND s.actual_departure IS NOT NULL) dep_d
      FROM trips
      WHERE status IN ('unloaded','done','paid')
        AND COALESCE(unloaded_at, ends_at) >= ? AND COALESCE(unloaded_at, ends_at) < ?`)
    .all(fromIso, toIso)
    .map(trip => {
      const arrived = effectiveArrival(trip.dep, trip.arrived_at, trip.arr_d);
      return { ...trip, vehicleId: trip.vehicle_id,
        online: trip.on_line_at || trip.starts_at, arrived,
        fin: effectiveFinish(arrived || trip.dep, trip.unloaded_at, trip.dep_d)
          || trip.unloaded_at || trip.ends_at,
        km: trip.loaded_km, stopsN: trip.stops_n };
    });
  markOverlapCuts(periodTrips);
  for (const trip of periodTrips) {
    const name = driverOf(trip.vehicle_id, trip.starts_at);
    if (!name) continue;
    const item = box(name);
    const fund = tripFundBreakdown(trip, fundOpts);
    item.kipWork += fund.work;
    item.kipTotal += fund.work + fund.restRoad + fund.loadOver + fund.unloadOver;
    item.trips += 1;
    item.km += Number(trip.distance_km || 0) + Number(trip.empty_km || 0);
    item.vehicles.add(trip.vehicle_id);
    const totH = (ts(trip.unloaded_at) - ts(trip.starts_at)) / 3.6e6;
    const km = Number(trip.distance_km) || 0;
    if (totH >= 1 && totH <= 240 && km / totH >= 5 && km / totH <= 80) item.veList.push(km / totH);
    const stops = stopsStmt.all(trip.id);
    const load = stops.find(stop => stop.kind === 'P');
    const unload = [...stops].reverse().find(stop => stop.kind === 'D');
    if (load?.actual_arrival && load.planned_arrival) {
      item.loadFacts += 1;
      if (ts(load.actual_arrival) - ts(load.planned_arrival) > 3.6e6) item.lateLoad += 1;
    }
    if (unload?.actual_arrival && unload.planned_arrival) {
      item.unloadFacts += 1;
      if (ts(unload.actual_arrival) - ts(unload.planned_arrival) > 3.6e6) item.lateUnload += 1;
    }
    const gate = (ts(trip.fin) - ts(trip.arrived)) / 3.6e6;
    if (gate > 0.2 && gate < 72) item.gates.push(gate);
    // Дисциплина отметок — чистая цепочка фактов (без планового старта).
    const parr = ts(load?.actual_arrival);
    const dep = ts(load?.actual_departure);
    const arr = ts(trip.arrived_at);
    const fin = ts(trip.unloaded_at);
    item.chainTotal += 1;
    if ([parr, dep, arr, fin].every(Number.isFinite) && parr <= dep && dep <= arr && arr <= fin) {
      item.clean += 1;
    }
  }
  // Vт по машино-дням внутри закреплений (CAN при согласованности ≤85).
  const runsStmt = db.prepare(`SELECT day, km, can_km, move_hours FROM vehicle_daily_runs
    WHERE vehicle_id=? AND day >= ? AND day < ? AND move_hours > 0.5`);
  for (const a of assigns) {
    const item = byDriver.get(a.name.trim());
    if (!item) continue;
    const from = a.starts_at > fromIso ? a.starts_at.slice(0, 10) : fromIso.slice(0, 10);
    const to = a.ends_at < toIso ? a.ends_at.slice(0, 10) : toIso.slice(0, 10);
    for (const run of runsStmt.all(a.vehicle_id, from, to)) {
      const can = Number(run.can_km) || 0;
      item.vtKm += can > 0 && can / run.move_hours <= 85 ? can : Number(run.km) || 0;
      item.vtH += run.move_hours;
    }
  }
  const round1 = value => value == null ? null : Math.round(value * 10) / 10;
  const drivers = [...byDriver.values()].filter(item => item.trips >= 1).map(item => ({
    name: item.name, trips: item.trips, km: Math.round(item.km),
    vehicles: item.vehicles.size,
    ve: round1(median(item.veList)),
    vt: item.vtH > 3 ? round1(item.vtKm / item.vtH) : null,
    lateLoad: item.lateLoad, loadFacts: item.loadFacts,
    lateUnload: item.lateUnload, unloadFacts: item.unloadFacts,
    gateUnloadH: round1(median(item.gates)),
    cleanPct: item.chainTotal ? Math.round(item.clean / item.chainTotal * 100) : null,
    kip: item.kipTotal > 4 ? Math.min(100, Math.round(item.kipWork / item.kipTotal
      / (ceiling > 0 ? ceiling : 1) * 100)) : null
  })).sort((a, b) => b.trips - a.trips);
  // Строка «не оформлено» в парковые медианы и светофор не входит —
  // это дыра оформления, а не водитель.
  const real = drivers.filter(d => d.name !== UNASSIGNED);
  const park = {
    ve: round1(median(real.map(d => d.ve).filter(v => v != null))),
    vt: round1(median(real.map(d => d.vt).filter(v => v != null))),
    gateUnloadH: round1(median(real.map(d => d.gateUnloadH).filter(v => v != null))),
    kip: round1(median(real.map(d => d.kip).filter(v => v != null))),
    kipCeiling: Math.round((ceiling > 0 ? ceiling : 1) * 100)
  };
  // Светофор эффективности (заказ руководителя 25.09): балл 0–100 по
  // той же оценочной шкале, что рейтинг водителей при назначении.
  // Скорость меряется ОТНОСИТЕЛЬНО парковой медианы периода (не
  // зашитой цифры): полный штраф — отставание на 30%+. Ворота выгрузки
  // в балл не входят — это клиентский процесс.
  for (const d of drivers) {
    if (d.trips < 3 || d.name === UNASSIGNED) { d.score = null; d.light = 'none'; continue; }
    let score = 100;
    if (d.ve != null && park.ve) {
      score -= 40 * Math.min(1, Math.max(0, (park.ve - d.ve) / (park.ve * 0.3)));
    }
    if (d.loadFacts) score -= 30 * (d.lateLoad / d.loadFacts);
    if (d.unloadFacts) score -= 15 * (d.lateUnload / d.unloadFacts);
    if (d.cleanPct != null) score -= 15 * (1 - d.cleanPct / 100);
    d.score = Math.round(score);
    d.light = d.score >= 80 ? 'green' : d.score >= 60 ? 'yellow' : 'red';
  }
  return { drivers, park };
}

// ── Рейтинг водителей ──
// Переназначения ТС чаще всего случаются из-за того, что машина не
// выгрузилась в слот или водитель опоздал, — рейтинг делает это видимым
// ДО назначения. Считается по фактам точек контроля за 60 суток; водитель
// берётся текущий по сцепке (пересадки размывают точность — честно живём
// с этим, пока явка не свяжет водителя с рейсом).
// Балл: 100 − 45×доля опозданий на погрузку (>1 ч) − 35×доля поздних
// выгрузок (>2 ч) − 20×нормированная средняя задержка. 🟢 ≥85, 🟡 ≥65, 🔴 ниже.
export function driverRatings(db, nowMs = Date.now()) {
  const fromIso = new Date(nowMs - 60 * 86_400_000).toISOString();
  const rows = db.prepare(`SELECT t.vehicle_id,
      COUNT(DISTINCT t.id) trips_n,
      SUM(CASE WHEN s.kind='P' AND s.seq=1 AND s.actual_arrival IS NOT NULL
        AND s.planned_arrival IS NOT NULL
        AND julianday(s.actual_arrival) - julianday(s.planned_arrival) > 1.0/24 THEN 1 ELSE 0 END) late_load,
      SUM(CASE WHEN s.kind='P' AND s.seq=1 AND s.actual_arrival IS NOT NULL
        AND s.planned_arrival IS NOT NULL THEN 1 ELSE 0 END) load_facts,
      AVG(CASE WHEN s.actual_arrival IS NOT NULL AND s.planned_arrival IS NOT NULL
        THEN MAX(0, (julianday(s.actual_arrival) - julianday(s.planned_arrival)) * 24) END) avg_delay_h
    FROM trips t JOIN trip_stops s ON s.trip_id=t.id
    WHERE t.status<>'rejected' AND t.starts_at>=?
    GROUP BY t.vehicle_id`).all(fromIso);
  // Поздним считается ПРИБЫТИЕ на выгрузку (>2 ч к плану точки), а не сама
  // выгрузка: затяжку под окном у клиента водителю не вменяем — это простой
  // клиента, он идёт в претензии, не в рейтинг.
  const lateUnload = new Map(db.prepare(`SELECT t.vehicle_id,
      SUM(CASE WHEN julianday(s.actual_arrival) - julianday(s.planned_arrival) > 2.0/24 THEN 1 ELSE 0 END) late,
      COUNT(*) n
    FROM trips t JOIN trip_stops s ON s.trip_id=t.id
    WHERE t.status<>'rejected' AND t.starts_at>=? AND s.kind='D'
      AND s.actual_arrival IS NOT NULL AND s.planned_arrival IS NOT NULL
      AND s.seq=(SELECT MAX(seq) FROM trip_stops WHERE trip_id=t.id)
    GROUP BY t.vehicle_id`).all(fromIso).map(row => [row.vehicle_id, row]));
  const out = [];
  for (const row of rows) {
    const unload = lateUnload.get(row.vehicle_id) || { late: 0, n: 0 };
    const lateLoadShare = row.load_facts ? row.late_load / row.load_facts : 0;
    const lateUnloadShare = unload.n ? unload.late / unload.n : 0;
    const delayNorm = Math.min(1, (row.avg_delay_h || 0) / 6);
    const score = Math.max(0, Math.round(100 - 45 * lateLoadShare - 35 * lateUnloadShare - 20 * delayNorm));
    out.push({
      vehicle_id: row.vehicle_id, tripsN: row.trips_n, score,
      grade: score >= 85 ? 'A' : score >= 65 ? 'B' : 'C',
      lateLoadPct: row.load_facts ? Math.round(lateLoadShare * 100) : null,
      lateUnloadPct: unload.n ? Math.round(lateUnloadShare * 100) : null,
      avgDelayH: row.avg_delay_h ? Math.round(row.avg_delay_h * 10) / 10 : 0,
      facts: row.load_facts + unload.n
    });
  }
  return out;
}

// ── Отчёт за смену: операции сотрудников по именам и время обработки ──
// Смены по 12 часов (МСК): дневная 08:00–20:00, ночная 20:00–08:00
// следующего дня. Источник операций — журнал аудита (каждое действие несёт
// исполнителя и момент); «время обработки» — сколько задание ждало этого
// шага от момента, когда предыдущее звено каскада его передало.

const MSK_MS = 3 * 3_600_000;

// Границы смены: dayIso — дата НАЧАЛА смены (по МСК), kind: day | night.
export function shiftBounds(dayIso, kind = 'day') {
  const startHour = kind === 'night' ? 20 : 8;
  const startMs = Date.parse(`${dayIso}T00:00:00Z`) + startHour * 3_600_000 - MSK_MS;
  return {
    fromIso: new Date(startMs).toISOString(),
    toIso: new Date(startMs + 12 * 3_600_000).toISOString(),
    label: kind === 'night'
      ? `ночная смена ${dayIso} 20:00 — 08:00`
      : `дневная смена ${dayIso} 08:00 — 20:00`
  };
}

// Текущая смена на момент nowMs: дата начала + вид.
export function currentShift(nowMs = Date.now()) {
  const msk = new Date(nowMs + MSK_MS);
  const hour = msk.getUTCHours();
  if (hour >= 8 && hour < 20) return { day: msk.toISOString().slice(0, 10), kind: 'day' };
  // Ночная: началась сегодня в 20:00 либо вчера (если сейчас до 08:00).
  const startDay = hour >= 20 ? msk : new Date(msk.getTime() - 86_400_000);
  return { day: startDay.toISOString().slice(0, 10), kind: 'night' };
}

// Имя собственное операции по записи аудита; null — операция не конвейерная
// (настройки, чат, справочники) и в отчёт смены не входит.
export function operationNameOf(row) {
  const details = (() => { try { return JSON.parse(row.details_json || '{}'); } catch { return {}; } })();
  if (row.entity === 'order') {
    if (row.action === 'create') return details.from === 'rejected-trip' ? null : 'Внесение заявки';
    if (row.action === 'assign') return 'Назначение ТС';
    if (row.action === 'delete') return 'Удаление заявки';
    if (row.action === 'update') {
      if (details.status === 'cancelled') return 'Отклонение заявки';
      if (details.status === 'new' && Number(details.stage) === 0) return 'Возврат заявки в работу';
      if (Number(details.stage) === 1 && Object.keys(details).length === 1) return 'Подтверждение заявки';
      return 'Правка заявки';
    }
    return null;
  }
  if (row.entity === 'trip') {
    if (row.action === 'dispatch_step') {
      return {
        logist_confirm: 'Подтверждение назначения',
        entered_1c: 'Проведение заказа в 1С',
        driver_notified: 'Задание водителю',
        on_line: 'Вывод на контроль линии',
        // Этап отменён 27.08.2026, имя оставлено для отчётов за прошлые смены.
        docs_checked: 'Проверка документов'
      }[details.step] || null;
    }
    if (row.action === 'confirm-sum') return 'Уточнение суммы по заявке';
    if (row.action === 'arrived') return 'Отметка прибытия';
    if (row.action === 'demurrage') return 'Фиксация простоя';
    if (row.action === 'notify_delay') return 'Уведомление об опоздании';
    if (row.action === 'create') return 'Создание рейса вручную';
    if (row.action === 'update') {
      if (details.status === 'rejected') return 'Снятие рейса';
      if (details.status === 'run') return 'Отметка выхода в рейс';
      if (details.status === 'unloaded') return 'Отметка выгрузки';
      if (details.status === 'done') return 'Завершение рейса';
      if (details.status === 'paid') return 'Отметка оплаты';
      return 'Правка рейса';
    }
    return null;
  }
  if (row.entity === 'control' && row.action === 'control-worked') return 'Контроль на линии';
  if (row.entity === 'demurrage') {
    if (row.action === 'demurrage-status') {
      const status = details.status;
      if (status === 'billed') return 'Выставление претензии';
      if (status === 'cancelled') return 'Отмена претензии';
      return 'Возврат претензии в работу';
    }
    return null;
  }
  if (row.entity === 'driver' && row.action === 'attendance') return 'Отметка явки водителя';
  if (row.entity === 'trip_stop') {
    // Этапы рейса отмечают парой фактов: приезд (прибытие + начало работ)
    // и убытие (конец работ + отправление) — по ним и называем операцию.
    if (details.actualArrival) return 'Отметка прибытия на точку';
    if (details.actualDeparture) return 'Отметка убытия с точки';
    return 'Правка стоянки контроля';
  }
  if (row.entity === 'route') {
    if (row.action === 'create') return 'Сборка маршрута';
    if (row.action === 'assign') return 'Назначение маршрута';
    return null;
  }
  return null;
}

// Метки времени в базе двух видов: ISO с зоной (клиентские) и
// «ГГГГ-ММ-ДД ЧЧ:ММ:СС» без зоны (CURRENT_TIMESTAMP, это UTC) — вторые
// без явного «Z» парсились бы как местное время (сдвиг на 3 часа).
const serverTimeMs = value => {
  const text = String(value || '');
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(text)
    ? `${text.replace(' ', 'T')}Z` : text);
};

// Время обработки: момент, когда задание стало доступно исполнителю
// (передано предыдущим звеном каскада), — для операции из аудита.
function operationBaseMs(db, row, name) {
  const order = () => db.prepare(
    'SELECT created_at, confirmed_at FROM orders WHERE id=?').get(row.entity_id);
  const trip = () => db.prepare(
    `SELECT created_at, logist_confirmed_at, entered_1c_at, driver_notified_at
     FROM trips WHERE id=?`).get(row.entity_id);
  try {
    if (name === 'Подтверждение заявки') return serverTimeMs(order()?.created_at);
    if (name === 'Назначение ТС') {
      const found = order();
      return serverTimeMs(found?.confirmed_at || found?.created_at);
    }
    if (name === 'Подтверждение назначения') return serverTimeMs(trip()?.created_at);
    if (name === 'Проведение заказа в 1С') return serverTimeMs(trip()?.logist_confirmed_at);
    if (name === 'Задание водителю') return serverTimeMs(trip()?.entered_1c_at);
    if (name === 'Вывод на контроль линии') return serverTimeMs(trip()?.driver_notified_at);
  } catch { return NaN; }
  return NaN;
}

const median = values => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

// Каскад: очередь каждого звена в момент atIso (состояние восстанавливается
// по колонкам времени — отчёт честен и для прошлых смен).
export function cascadeQueues(db, atIso) {
  const at = atIso;
  const confirmQueue = db.prepare(`SELECT COUNT(*) c FROM orders
    WHERE deleted_at IS NULL AND created_at<=? AND (confirmed_at IS NULL OR confirmed_at>?)
      AND (status<>'cancelled' OR updated_at>?) AND trip_id IS NULL AND stage=0`).get(at, at, at).c;
  const assignQueue = db.prepare(`SELECT COUNT(*) c FROM orders
    WHERE deleted_at IS NULL AND status='new' AND stage=1 AND trip_id IS NULL
      AND confirmed_at<=?`).get(at).c;
  const dispatchQueue = db.prepare(`SELECT COUNT(*) c FROM trips
    WHERE status='plan' AND logist_confirmed_at<=? AND (on_line_at IS NULL OR on_line_at>?)`).get(at, at).c;
  const logistConfirmQueue = db.prepare(`SELECT COUNT(*) c FROM trips
    WHERE status='plan' AND created_at<=? AND (logist_confirmed_at IS NULL OR logist_confirmed_at>?)`).get(at, at).c;
  const payQueue = db.prepare(`SELECT COUNT(*) c FROM trips
    WHERE status IN ('unloaded','done') AND unloaded_at<=?`).get(at).c;
  return {
    sales: confirmQueue, logistConfirm: logistConfirmQueue,
    logist: assignQueue, dispatcher: dispatchQueue, accountant: payQueue
  };
}

// Строки аудита за интервал → операции конвейера с исполнителем,
// должностью и временем обработки (общий проход для смены и для базы
// «средний показатель системы»).
function collectOperations(db, fromIso, toIso) {
  const rows = db.prepare(`SELECT a.action, a.entity, a.entity_id, a.details_json,
      a.created_at, u.full_name, u.job_role, u.role
    FROM audit_log a LEFT JOIN users u ON u.id=a.user_id
    WHERE a.created_at>=? AND a.created_at<? AND a.user_id IS NOT NULL
    ORDER BY a.created_at`).all(
    fromIso.replace('T', ' ').slice(0, 19), toIso.replace('T', ' ').slice(0, 19));
  const list = [];
  let otherCount = 0;
  for (const row of rows) {
    const name = operationNameOf(row);
    if (!name) { otherCount += 1; continue; }
    const atMs = serverTimeMs(row.created_at);
    const baseMs = operationBaseMs(db, row, name);
    list.push({
      name,
      who: row.full_name || '—',
      jobRole: row.job_role || row.role || '—',
      entityId: row.entity_id,
      atMs,
      waitMs: Number.isFinite(baseMs) && Number.isFinite(atMs) && atMs >= baseMs
        ? atMs - baseMs : null
    });
  }
  return { list, otherCount };
}

export function shiftReport(db, dayIso, kind = 'day') {
  const bounds = shiftBounds(dayIso, kind);
  const { list, otherCount } = collectOperations(db, bounds.fromIso, bounds.toIso);
  const staff = new Map();
  const operations = new Map();
  for (const op of list) {
    const { who, name, waitMs } = op;
    if (!staff.has(who)) staff.set(who, { name: who, jobRole: op.jobRole === '—' ? '' : op.jobRole, total: 0, ops: new Map(), waits: [] });
    const person = staff.get(who);
    person.total += 1;
    person.ops.set(name, (person.ops.get(name) || 0) + 1);
    if (waitMs !== null) person.waits.push(waitMs);
    if (!operations.has(name)) operations.set(name, { name, total: 0, waits: [], by: new Map() });
    const operation = operations.get(name);
    operation.total += 1;
    operation.by.set(who, (operation.by.get(who) || 0) + 1);
    if (waitMs !== null) operation.waits.push(waitMs);
  }
  const pack = list => [...list.values()].map(item => ({
    ...item,
    ops: item.ops ? [...item.ops.entries()].sort((a, b) => b[1] - a[1]) : undefined,
    by: item.by ? [...item.by.entries()].sort((a, b) => b[1] - a[1]) : undefined,
    medianWaitMs: median(item.waits), waits: undefined,
    withTime: item.waits.length
  }));
  // План-факт по людям: назначенные на смену по графику против фактически
  // работавших (по операциям). Не вышедшие и работавшие вне графика — отдельно.
  const planned = db.prepare(`SELECT s.user_id, u.full_name, u.job_role
    FROM staff_shifts s JOIN users u ON u.id=s.user_id
    WHERE s.day=? AND s.kind=? AND u.active=1 AND u.deleted_at IS NULL
    ORDER BY u.full_name`).all(dayIso, kind);
  const worked = new Set(staff.keys());
  const plannedNames = new Set(planned.map(person => person.full_name));

  // ── Эффективность в процентах против «среднего показателя системы» ──
  // База — операции той же ДОЛЖНОСТИ за 7 суток до конца смены (включая её):
  // средняя нагрузка на человеко-смену и медиана времени обработки.
  // Эффективность = 60% индекс нагрузки (операций к средней) +
  // 40% индекс скорости (средняя медиана к личной); компоненты ограничены
  // ×2,5, чтобы один выброс не рисовал «1000%».
  const baseFrom = new Date(Date.parse(bounds.toIso) - 7 * 86_400_000).toISOString();
  const base = collectOperations(db, baseFrom, bounds.toIso).list;
  const roleShiftLoad = new Map(); // должность → Map(сотрудник|смена → операций)
  const roleWaits = new Map();     // должность → все времена обработки
  for (const op of base) {
    const shiftKey = `${op.who}|${Math.floor(op.atMs / (12 * 3_600_000))}`;
    if (!roleShiftLoad.has(op.jobRole)) roleShiftLoad.set(op.jobRole, new Map());
    const loads = roleShiftLoad.get(op.jobRole);
    loads.set(shiftKey, (loads.get(shiftKey) || 0) + 1);
    if (op.waitMs !== null) {
      if (!roleWaits.has(op.jobRole)) roleWaits.set(op.jobRole, []);
      roleWaits.get(op.jobRole).push(op.waitMs);
    }
  }
  const roleBaseline = new Map();
  for (const [role, loads] of roleShiftLoad) {
    const perShift = [...loads.values()];
    roleBaseline.set(role, {
      avgLoad: perShift.reduce((sum, value) => sum + value, 0) / perShift.length,
      medianWait: median(roleWaits.get(role) || [])
    });
  }
  const clamp = value => Math.min(2.5, value);
  const packedStaff = pack(staff).sort((a, b) => b.total - a.total)
    .map(person => {
      const roleKey = person.jobRole || '—';
      const baseline = roleBaseline.get(roleKey);
      const loadIdx = baseline?.avgLoad ? clamp(person.total / baseline.avgLoad) : 1;
      const speedIdx = baseline?.medianWait && person.medianWaitMs
        ? clamp(baseline.medianWait / person.medianWaitMs) : 1;
      return {
        ...person, planned: plannedNames.has(person.name),
        efficiency: Math.round(100 * (0.6 * loadIdx + 0.4 * speedIdx)),
        loadIdx: Math.round(loadIdx * 100) / 100,
        speedIdx: Math.round(speedIdx * 100) / 100,
        baseLoad: baseline ? Math.round(baseline.avgLoad * 10) / 10 : null,
        baseWaitMs: baseline?.medianWait ?? null
      };
    });

  // Сигналы: неэффективные, перегруженные должности, узкое место процесса.
  const signals = [];
  for (const person of packedStaff) {
    if (person.total >= 3 && person.efficiency < 70) {
      signals.push({ kind: 'low', text: `${person.name} — ${person.efficiency}% ` +
        `(нагрузка ×${person.loadIdx} от средней по должности, скорость ×${person.speedIdx}): разобрать причины` });
    }
  }
  const byRole = new Map();
  for (const person of packedStaff) {
    const key = person.jobRole || '—';
    if (!byRole.has(key)) byRole.set(key, []);
    byRole.get(key).push(person);
  }

  // Сравнение должностей: те же объём и время — сколько людей и операций,
  // операций на человека, медиана обработки смены и отклонение должности
  // от СВОЕЙ базы за 7 дней (между собой должности сравниваются по
  // отклонению от нормы: операции у ролей разные по природе).
  const roleWaitsShift = new Map();
  for (const op of list) {
    if (op.waitMs === null) continue;
    if (!roleWaitsShift.has(op.jobRole)) roleWaitsShift.set(op.jobRole, []);
    roleWaitsShift.get(op.jobRole).push(op.waitMs);
  }
  const roles = [...byRole.entries()].map(([role, people]) => {
    const totalOps = people.reduce((sum, person) => sum + person.total, 0);
    const opsPerPerson = totalOps / people.length;
    const medianWaitMs = median(roleWaitsShift.get(role) || []);
    const baseline = roleBaseline.get(role);
    return {
      role, people: people.length, totalOps,
      opsPerPerson: Math.round(opsPerPerson * 10) / 10,
      medianWaitMs,
      baseLoad: baseline ? Math.round(baseline.avgLoad * 10) / 10 : null,
      baseWaitMs: baseline?.medianWait ?? null,
      // Шкала едина с личной эффективностью: индексы ограничены ×2,5.
      loadIdx: baseline?.avgLoad ? Math.round(clamp(opsPerPerson / baseline.avgLoad) * 100) / 100 : null,
      speedIdx: baseline?.medianWait && medianWaitMs
        ? Math.round(clamp(baseline.medianWait / medianWaitMs) * 100) / 100 : null
    };
  }).sort((a, b) => b.totalOps - a.totalOps);
  for (const [role, people] of byRole) {
    const baseline = roleBaseline.get(role);
    if (!baseline?.avgLoad) continue;
    const avgNow = people.reduce((sum, person) => sum + person.total, 0) / people.length;
    if (avgNow >= baseline.avgLoad * 1.5 && avgNow >= 10) {
      signals.push({ kind: 'overload', text: `Должность «${role}»: нагрузка ×${Math.round(avgNow / baseline.avgLoad * 10) / 10} ` +
        `от обычной (${Math.round(avgNow)} операций на человека при средней ${Math.round(baseline.avgLoad)}) — возможен перегруз, рассмотрите усиление` });
    }
  }
  // SLA назначения: доля машин, назначенных за ≥6 часов до погрузки, —
  // честная метрика логистов вместо «времени от подтверждения» (ранние
  // заявки раздували медиану и маскировали реальные срывы).
  const ASSIGN_SLA_MS = 6 * 3_600_000;
  const windowOf = db.prepare('SELECT window_from FROM orders WHERE id=?');
  let assignTotal = 0;
  let assignOnTime = 0;
  for (const op of list) {
    if (op.name !== 'Назначение ТС') continue;
    const loadMs = serverTimeMs(windowOf.get(op.entityId)?.window_from);
    if (!Number.isFinite(loadMs)) continue;
    assignTotal += 1;
    if (op.atMs <= loadMs - ASSIGN_SLA_MS) assignOnTime += 1;
  }
  const assignSla = assignTotal
    ? { total: assignTotal, onTime: assignOnTime, pct: Math.round(assignOnTime / assignTotal * 100) }
    : null;
  if (assignSla && assignSla.total >= 5 && assignSla.pct < 95) {
    signals.push({ kind: 'process', text: `SLA назначения ТС: вовремя (за ≥6 ч до погрузки) ${assignSla.onTime} ` +
      `из ${assignSla.total} (${assignSla.pct}% при цели 95%) — смотрите светофор дедлайнов в очереди логиста` });
  }

  // Узкое место процесса: операция с наибольшим суммарным временем ожидания.
  const slowest = pack(operations)
    .filter(operation => operation.medianWaitMs && operation.total >= 3)
    .sort((a, b) => b.medianWaitMs * b.total - a.medianWaitMs * a.total)[0];
  if (slowest && slowest.medianWaitMs > 3_600_000) {
    const hours = Math.round(slowest.medianWaitMs / 360_000) / 10;
    signals.push({ kind: 'process', text: `Узкое место процесса: «${slowest.name}» — задания ждут в среднем ${hours} ч ` +
      `(${slowest.total} за смену). Здесь процесс стоит упростить или добавить руки` });
  }

  return {
    ...bounds, day: dayIso, kind,
    staff: packedStaff,
    roles,
    assignSla,
    operations: pack(operations).sort((a, b) => b.total - a.total),
    otherCount,
    signals,
    plan: {
      planned: planned.map(person => ({
        name: person.full_name, jobRole: person.job_role || '',
        worked: worked.has(person.full_name)
      })),
      noShow: planned.filter(person => !worked.has(person.full_name)).length,
      offPlan: packedStaff.filter(person => !person.planned).length
    },
    queuesStart: cascadeQueues(db, bounds.fromIso),
    queuesEnd: cascadeQueues(db, bounds.toIso)
  };
}

// ── План вывоза грузов от клиентов: недельная сетка слотов и план-факт ──
// Слот: клиент + плечо (зоны) + день недели (0=вс) + рейсов в день + ставка.
// «Заполнить из истории» строит сетку из регулярных плеч за 60 суток
// (клиент+направление с частотой ≥1 рейс/нед) — распределение по дням
// недели нормируется к фактической частоте.

export function seedDeliverySlots(db, userId = null, nowMs = Date.now()) {
  const fromIso = new Date(nowMs - 60 * 86_400_000).toISOString();
  const rows = db.prepare(`SELECT t.customer_name, t.from_zone_id, t.to_zone_id,
      t.starts_at, t.ends_at, t.revenue_vat
    FROM trips t WHERE t.status<>'rejected' AND t.starts_at>=?`).all(fromIso);
  const weeksSpan = (nowMs - Date.parse(fromIso)) / (7 * 86_400_000);
  const legs = new Map();
  for (const trip of rows) {
    const key = `${trip.customer_name}|${trip.from_zone_id}|${trip.to_zone_id}`;
    if (!legs.has(key)) legs.set(key, { n: 0, rv: 0, transit: 0, days: new Array(7).fill(0) });
    const leg = legs.get(key);
    leg.n += 1; leg.rv += trip.revenue_vat;
    leg.transit += (Date.parse(trip.ends_at) - Date.parse(trip.starts_at)) / 3_600_000;
    leg.days[new Date(Date.parse(trip.starts_at) + 3 * 3_600_000).getUTCDay()] += 1;
  }
  const upsert = db.prepare(`INSERT INTO delivery_slots(id,customer_id,customer_name,from_zone_id,to_zone_id,
      weekday,per_day,rate,transit_hours,updated_by)
    VALUES(?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(customer_name,from_zone_id,to_zone_id,weekday) DO UPDATE SET
      customer_id=excluded.customer_id,
      per_day=excluded.per_day, rate=excluded.rate, transit_hours=excluded.transit_hours,
      updated_by=excluded.updated_by, updated_at=CURRENT_TIMESTAMP`);
  // Стойкая связь слота с карточкой клиента — по id, а не строке-имени.
  const customerIds = new Map(db.prepare('SELECT id, name FROM customers').all()
    .map(row => [String(row.name).trim().toLowerCase(), row.id]));
  // Плечи с ручными слотами автопересев обходит стороной: продажи
  // договорились с клиентом о конкретной сетке — статистика её не главнее.
  const manualLegs = new Set(db.prepare(`SELECT DISTINCT customer_name||'|'||from_zone_id||'|'||to_zone_id key
    FROM delivery_slots WHERE manual=1`).all().map(row => row.key));
  let created = 0;
  for (const [key, leg] of legs) {
    if (leg.n / weeksSpan < 1) continue;
    if (manualLegs.has(key)) continue;
    const [customer, fromZone, toZone] = key.split('|');
    const perWeek = leg.n / weeksSpan;
    for (let weekday = 0; weekday < 7; weekday += 1) {
      const perDay = Math.round(leg.days[weekday] / leg.n * perWeek * 100) / 100;
      if (perDay < 0.3) continue;
      upsert.run(randomUUID(), customerIds.get(customer.trim().toLowerCase()) || null,
        customer, fromZone, toZone, weekday,
        perDay, Math.round(leg.rv / leg.n), Math.round(leg.transit / leg.n), userId);
      created += 1;
    }
  }
  return created;
}

// План-факт месяца: слоты + факт заявок по «клиент|плечо|день» + параметры сетки.
export function deliveryPlan(db, month) {
  const slots = db.prepare(`SELECT s.*, f.name from_name, t.name to_name
    FROM delivery_slots s JOIN zones f ON f.id=s.from_zone_id JOIN zones t ON t.id=s.to_zone_id
    ORDER BY s.customer_name, f.name, t.name, s.weekday`).all();
  const monthStart = Date.parse(`${month}-01T00:00:00Z`);
  const daysInMonth = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  const orders = db.prepare(`SELECT o.customer_name, o.from_zone_id, o.to_zone_id,
      o.window_from, o.rate_vat, o.trip_id,
      (SELECT status FROM trips WHERE id=o.trip_id) trip_status
    FROM orders o WHERE o.deleted_at IS NULL AND o.status<>'cancelled'
      AND o.window_from>=? AND o.window_from<?`).all(
    new Date(monthStart - 3 * 3_600_000).toISOString(),
    new Date(monthStart + daysInMonth * 86_400_000 - 3 * 3_600_000).toISOString());
  const facts = {};
  for (const order of orders) {
    const day = new Date(Date.parse(order.window_from) + 3 * 3_600_000).getUTCDate();
    const key = `${order.customer_name}|${order.from_zone_id}|${order.to_zone_id}|${day}`;
    if (!facts[key]) facts[key] = { n: 0, rv: 0, stage: 0 };
    const fact = facts[key];
    fact.n += 1; fact.rv += order.rate_vat;
    const stage = ['unloaded', 'done', 'paid'].includes(order.trip_status) ? 3
      : order.trip_id ? 2 : 1;
    fact.stage = Math.max(fact.stage, stage);
  }
  // Цель месяца (без НДС) — чтобы шапка плана сразу показывала, закрывает
  // ли сетка цель. Свежесть сетки — чтобы было видно, что она протухла.
  const target = db.prepare(`SELECT target_net FROM revenue_plans WHERE period_start=?`)
    .get(`${month}-01`)?.target_net || 0;
  const gridUpdatedAt = db.prepare('SELECT MAX(updated_at) m FROM delivery_slots').get().m;
  // Последние пункты по каждому плечу — заготовка для «+ Заявка из плана»:
  // менеджер получает форму с адресами прошлой заявки, а не пустую.
  const lastPoints = {};
  for (const row of db.prepare(`SELECT customer_name, from_zone_id, to_zone_id,
      from_point, to_point, from_address_id, to_address_id, temperature_mode, body_type,
      MAX(created_at) m
    FROM orders WHERE deleted_at IS NULL
    GROUP BY customer_name, from_zone_id, to_zone_id`).all()) {
    lastPoints[`${row.customer_name}|${row.from_zone_id}|${row.to_zone_id}`] = {
      fromPoint: row.from_point, toPoint: row.to_point,
      fromAddressId: row.from_address_id, toAddressId: row.to_address_id,
      temperatureMode: row.temperature_mode, bodyType: row.body_type
    };
  }
  return { month, daysInMonth, slots, facts, firstWeekday: new Date(monthStart).getUTCDay(),
    targetNet: target, gridUpdatedAt, lastPoints };
}

// ── «Моя смена»: личная мотивационная сводка сотрудника на дашборде ──
// Операции пользователя за текущую смену против нормы его должности
// (среднее на человеко-смену за 7 суток, пропорционально прошедшей части
// смены). Эффективность — та же формула, что в отчёте смены: 60% нагрузка
// + 40% скорость, компоненты ограничены ×2,5.
export function myShiftStats(db, user, nowMs = Date.now()) {
  const shift = currentShift(nowMs);
  const bounds = shiftBounds(shift.day, shift.kind);
  const elapsed = Math.min(1, Math.max(0.05,
    (nowMs - Date.parse(bounds.fromIso)) / (12 * 3_600_000)));
  const current = collectOperations(db, bounds.fromIso, new Date(nowMs).toISOString()).list;
  const myName = user.full_name || user.username || '';
  const mine = current.filter(op => op.who === myName);
  const myWaits = mine.filter(op => op.waitMs !== null).map(op => op.waitMs);
  // База должности за 7 суток (включая текущую смену).
  const roleKey = user.job_role || user.role || '—';
  const baseFrom = new Date(nowMs - 7 * 86_400_000).toISOString();
  const base = collectOperations(db, baseFrom, new Date(nowMs).toISOString()).list
    .filter(op => op.jobRole === roleKey || (roleKey === (user.role || '') && op.jobRole === roleKey));
  const perShift = new Map();
  const baseWaits = [];
  for (const op of base) {
    const key = `${op.who}|${Math.floor(op.atMs / (12 * 3_600_000))}`;
    perShift.set(key, (perShift.get(key) || 0) + 1);
    if (op.waitMs !== null) baseWaits.push(op.waitMs);
  }
  const shifts = [...perShift.values()];
  const avgShift = shifts.length ? shifts.reduce((sum, value) => sum + value, 0) / shifts.length : 0;
  const normToNow = avgShift * elapsed;
  const clamp = value => Math.min(2.5, value);
  const loadIdx = normToNow ? clamp(mine.length / normToNow) : 1;
  const myMedian = median(myWaits);
  const baseMedian = median(baseWaits);
  const speedIdx = baseMedian && myMedian ? clamp(baseMedian / myMedian) : 1;
  return {
    shiftLabel: bounds.label,
    ops: mine.length,
    normToNow: Math.round(normToNow * 10) / 10,
    avgShift: Math.round(avgShift * 10) / 10,
    effPct: Math.round(100 * (0.6 * loadIdx + 0.4 * speedIdx)),
    loadIdx: Math.round(loadIdx * 100) / 100,
    speedIdx: Math.round(speedIdx * 100) / 100,
    medianWaitMs: myMedian || null,
    baseWaitMs: baseMedian || null,
    sharePct: current.length ? Math.round(mine.length / current.length * 100) : 0,
    roleKey
  };
}

// Интервал участия в парке [ввод, продажа). Ранее выведенные не возвращаются в фонд.
function fleetEndDay(vehicle,fromMs,days) {
  return vehicle.sold_on ? Math.min(days,firstFleetDay({in_since:vehicle.sold_on},fromMs)) : days;
}
function firstFleetDay(vehicle,fromMs) {
  if (!vehicle.in_since) return 0;
  const startDay = new Date(fromMs + 10800000).toISOString().slice(0,10);
  return Math.max(0,(Date.parse(vehicle.in_since)-Date.parse(startDay))/86400000);
}
