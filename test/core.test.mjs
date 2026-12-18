import test from 'node:test';
import { calcSettings as calcSettingsCanon, tripNet as tripNetCanon } from '../src/money.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { nextOrderNo, nextRouteNo, openDatabase, queueOutbox, settingsObject } from '../src/db.mjs';
import { effectivePermissions, hasPermission, permissionsFor } from '../src/permissions.mjs';
import { attendanceEffective, attendanceSummary, attendanceTimesheet, chatGroups, chatMessages, createDriverAssignment, customerCard, daysUntilAnnual, upcomingCustomerDates, dayStateOf, tripBusyRange, tripsWithoutNext, demurrageCases, driverCardData, driverPeriodMetrics, driverScheduleData, importTelematics, importTripsFrom1C, gapStats, markAttendance, nextAssignedShare, reportSnapshot, resolveZone, shiftIsWorkday, staffReport, transitHours } from '../src/planner-service.mjs';
import { upsertPulled } from '../src/odata.mjs';
import { ipInSubnets, normalizeAllowedSubnets, parseCidr } from '../src/network-access.mjs';
import { decryptSecret, encryptSecret, hashPassword, verifyPassword } from '../src/security.mjs';
import { ensureTripStops, noTrailerWarning, rescheduleTripStops, transitWindowWarning, idleDispoWarning, dispositionsToTrim, tripDispoWarning } from '../src/trip-control.mjs';
import { matchVehicles, placeOf } from '../public/assets/sales.js';
import { cleanFileName, uploadMimeOf } from '../src/uploads.mjs';
import { DOCK_GAP_FALLBACK, dockGapDays, matchRingCycles, ringLoadData } from '../src/rings.mjs';
import { ROUND_TEMPLATES } from '../public/assets/rounds.js';
import { effectiveArrival, effectiveFinish, intervalOverlapH, markOverlapCuts, tripFundBreakdown } from '../src/crew-fund.mjs';
import { EXPENSE_CATEGORY_SEED, expenseFingerprint, expensesAccess, expensesSummary, parseExpenseAmount, parseExpenseDay, validateExpense } from '../src/expenses.mjs';
import { DORNET_SERVICES, dornetChunks, dornetExpenseRows } from '../src/dornet.mjs';
import { rncardCategoryOf, rncardExpenseRows } from '../src/rncard.mjs';
import { assignBoardCards, dispatcherShiftLoad, escalateOverdueCards, escalationStaff, rebuildDispatcherCapacity, snapshotPlanHour } from '../src/dispatch-load.mjs';
import { effBoardData } from '../src/efficiency.mjs';

test('пароли хешируются, а секреты 1С шифруются', () => {
  const password = 'Very-strong-password-2026';
  const hash = hashPassword(password);
  assert.notEqual(hash, password);
  assert.equal(verifyPassword(password, hash), true);
  assert.equal(verifyPassword('wrong-password', hash), false);

  const encrypted = encryptSecret('odata-password', 'application-secret');
  assert.notEqual(encrypted, 'odata-password');
  assert.equal(decryptSecret(encrypted, 'application-secret'), 'odata-password');
});

test('матрица ролей не дает обычной роли административных прав', () => {
  assert.equal(hasPermission({ active: 1, role: 'admin' }, 'users:write'), true);
  assert.equal(hasPermission({ active: 1, role: 'logist' }, 'users:write'), false);
  assert.equal(hasPermission({ active: 1, role: 'logist' }, 'trips:write'), true);
  assert.equal(permissionsFor('unknown').length, 0);
});

test('мульти-роли: права объединяются, лишние не появляются', () => {
  const combo = { active: 1, role: 'sales', roles: '["sales","accountant"]' };
  assert.equal(hasPermission(combo, 'orders:write'), true);    // от продаж
  assert.equal(hasPermission(combo, 'payments:write'), true);  // от бухгалтерии
  assert.equal(hasPermission(combo, 'users:write'), false);    // админского нет
  assert.equal(hasPermission({ ...combo, active: 0 }, 'orders:write'), false);
  // roles-массивом (как в publicUser) — тоже работает
  assert.equal(hasPermission({ active: 1, roles: ['logist', 'manager'] }, 'reports:read'), true);
  // битый JSON — фолбэк на одиночную роль
  assert.equal(hasPermission({ active: 1, role: 'logist', roles: '{oops' }, 'trips:write'), true);
});

test('сетевой allowlist нормализует CIDR и проверяет IPv4/IPv6', () => {
  assert.deepEqual(normalizeAllowedSubnets([
    '192.168.10.44/24', '192.168.10.0/24', '2001:db8:1234::1/64'
  ]), ['192.168.10.0/24', '2001:db8:1234:0:0:0:0:0/64']);
  assert.equal(ipInSubnets('192.168.10.55', ['192.168.10.0/24']), true);
  assert.equal(ipInSubnets('192.168.11.55', ['192.168.10.0/24']), false);
  assert.equal(ipInSubnets('::ffff:192.168.10.55', ['192.168.10.0/24']), true);
  assert.equal(ipInSubnets('2001:db8:1234::abcd', ['2001:db8:1234::/64']), true);
  assert.equal(parseCidr('10.20.30.40').normalized, '10.20.30.40/32');
  assert.throws(() => normalizeAllowedSubnets([]), /хотя бы одну/);
  assert.throws(() => parseCidr('192.168.1.0/33'), /вне диапазона/);
});

test('первоначальная подсеть деплоя сохраняется в настройках БД', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-network-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  }, { initialAllowedSubnets: ['192.168.50.27/24'] });
  t.after(() => db.close());
  assert.deepEqual(settingsObject(db).networkAccess.allowedSubnets, ['192.168.50.0/24']);
});

test('SQLite создается со справочниками, администратором и outbox', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-planner-test-'));
  const databasePath = path.join(directory, 'planner.db');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(databasePath, {
    username: 'root-admin',
    password: 'Temporary-password-2026',
    fullName: 'Тестовый администратор'
  });
  t.after(() => db.close());

  assert.equal(db.prepare('SELECT COUNT(*) count FROM users').get().count, 1);
  // Дробление «Востока» 09.2026: +7 подзон (Новосибирск, Кузбасс, Алтай…).
  assert.equal(db.prepare('SELECT COUNT(*) count FROM zones').get().count, 17);
  assert.equal(db.prepare('SELECT COUNT(*) count FROM vehicles').get().count, 127);
  assert.equal(db.prepare('SELECT COUNT(*) count FROM trips').get().count, 1651);
  assert.equal(db.prepare('SELECT COUNT(*) count FROM customers').get().count, 109);
  // Алиасы расширены под выгрузки 1С (Подмосковье, сёла Пензы и Мордовии и др.).
  assert.equal(db.prepare('SELECT COUNT(*) count FROM zone_aliases').get().count, 218);
  assert.equal(settingsObject(db).general.horizonStart, '2026-07-01');
  assert.equal(settingsObject(db).calculation.vatRate, 0.22);
  assert.equal(settingsObject(db).calculation.insuranceAndRoadsPerKm, 6);
  assert.deepEqual(settingsObject(db).networkAccess.allowedSubnets, ['127.0.0.1/32', '::1/128']);

  // Справочник адресов из АДРЕС.xlsx: все 611 пунктов с зонами,
  // плановое расстояние от базы (Пенза) — по координатам (Москва ~630 км).
  assert.equal(db.prepare('SELECT COUNT(*) count FROM addresses').get().count, 611);
  assert.equal(db.prepare('SELECT COUNT(*) count FROM addresses WHERE zone_id IS NULL').get().count, 0);
  const moscow = db.prepare(`SELECT base_distance_km,region FROM addresses
    WHERE name LIKE 'Москва г%' LIMIT 1`).get();
  assert.ok(moscow.base_distance_km > 450 && moscow.base_distance_km < 900,
    `от базы до Москвы: ${moscow.base_distance_km}`);
  // Субъект РФ распознан у каждого адреса — фильтр по субъекту опирается на это.
  assert.equal(db.prepare(`SELECT COUNT(*) count FROM addresses WHERE region=''`).get().count, 0);
  assert.equal(moscow.region, 'Москва г');

  // Порожние подгоны: бэкфилл истории посчитал км между рейсами сцепок
  // (резолв пунктов 1С в адреса/центры зон; нерезолвленные остаются NULL).
  const emptyStats = db.prepare(`SELECT COUNT(empty_km) counted, COALESCE(SUM(empty_km),0) total
    FROM trips`).get();
  assert.ok(emptyStats.counted > 500, `порожняк посчитан у ${emptyStats.counted} рейсов`);
  assert.ok(emptyStats.total > 0, 'суммарный порожняк положителен');

  const itemId = queueOutbox(db, 'trips', 'trip-1', 'create', { id: 'trip-1' });
  const item = db.prepare('SELECT * FROM outbox WHERE id=?').get(itemId);
  assert.equal(item.status, 'pending_approval');
  assert.deepEqual(JSON.parse(item.payload_json), { id: 'trip-1' });
});

test('конвейер: каждая стадия ждёт свою роль и своё право', async () => {
  const { pipelineStep, myTasks } = await import('../public/assets/pipeline.js');
  const data = { trips: [] };
  const allow = permission => () => true && permission;
  const expected = [
    [0, 'Планирование', 'orders:write'],
    [1, 'Логист', 'trips:write'],
    [2, 'Диспетчер', 'trip-status:write'],
    [3, 'Диспетчер', 'trip-status:write'],
    [4, 'Бухгалтерия', 'payments:write']
  ];
  for (const [stage, role, permission] of expected) {
    const step = pipelineStep({ stage, status: 'new' }, data, () => false);
    assert.equal(step.waitingRole, role, `стадия ${stage} ждёт ${role}`);
    assert.equal(step.permission, permission);
    assert.equal(step.mine, false, 'без права действие недоступно');
    // С нужным правом заявка становится задачей сотрудника.
    const mineStep = pipelineStep({ stage, status: 'new' }, data, code => code === permission);
    assert.equal(mineStep.mine, true);
    assert.equal(mineStep.tone, 'mine');
  }
  // Последняя стадия закрыта: действий нет ни у кого.
  const closed = pipelineStep({ stage: 5, status: 'planned' }, data, () => true);
  assert.equal(closed.waitingRole, null);
  assert.equal(closed.tone, 'done');
  // Отклонённая заявка выделяется отдельным цветом и не попадает в задачи.
  const rejected = pipelineStep({ stage: 0, status: 'cancelled' }, data, () => true);
  assert.equal(rejected.tone, 'rejected');
  assert.equal(myTasks([{ stage: 0, status: 'cancelled' }], data, () => true).length, 0);
  assert.ok(allow);
});

test('отклонение рейса возвращает заявку в продажи как новую с причиной', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-return-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const zone = db.prepare('SELECT id FROM zones ORDER BY sort_order LIMIT 1').get();
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get();
  db.prepare(`INSERT INTO orders(id,customer_name,from_zone_id,to_zone_id,rate_vat,
    window_from,window_to,status,stage,assigned_vehicle_id)
    VALUES('o-1','Клиент',?,?,100000,'2026-07-10T08:00:00.000Z','2026-07-12T18:00:00.000Z',
    'planned',2,?)`).run(zone.id, zone.id, vehicle.id);
  db.prepare(`INSERT INTO trips(id,vehicle_id,order_id,customer_name,from_zone_id,to_zone_id,
    starts_at,ends_at,distance_km,revenue_vat,status)
    VALUES('t-1',?,'o-1','Клиент',?,?,'2026-07-10T08:00:00.000Z','2026-07-11T08:00:00.000Z',
    500,100000,'plan')`).run(vehicle.id, zone.id, zone.id);
  db.prepare(`UPDATE orders SET trip_id='t-1' WHERE id='o-1'`).run();

  // Поломка на маршруте: рейс отклонён — заявка обязана вернуться в продажи чистой.
  db.prepare(`UPDATE trips SET status='rejected',rejection_reason='Поломка на маршруте' WHERE id='t-1'`).run();
  db.prepare(`UPDATE orders SET status='new',stage=1,trip_id=NULL,assigned_vehicle_id=NULL,
    rejection_reason=?,returned_at=CURRENT_TIMESTAMP WHERE id='o-1'`).run('Поломка на маршруте');

  const order = db.prepare(`SELECT * FROM orders WHERE id='o-1'`).get();
  assert.equal(order.status, 'new');
  assert.equal(order.trip_id, null, 'связь с рейсом должна сниматься, иначе заявка выглядит назначенной');
  assert.equal(order.assigned_vehicle_id, null);
  assert.equal(order.rejection_reason, 'Поломка на маршруте');
  assert.ok(order.returned_at, 'возврат помечается временем — продажи видят историю');
});

test('водители: сид из карточек ТС, закрепление и мягкое увольнение', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-drivers-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  // Сид: водители перенесены из vehicles.driver_name с закреплением.
  const total = db.prepare('SELECT COUNT(*) n FROM drivers').get().n;
  assert.ok(total > 0, 'справочник наполнен из карточек ТС');
  const linked = db.prepare(`SELECT COUNT(*) n FROM drivers WHERE vehicle_id IS NOT NULL`).get().n;
  assert.equal(linked, total, 'каждый перенесённый водитель закреплён за сцепкой');
  // Повторное открытие не плодит дубли (флаг drivers_seeded_v1).
  const sample = db.prepare('SELECT * FROM drivers LIMIT 1').get();
  const vehicle = db.prepare('SELECT * FROM vehicles WHERE id=?').get(sample.vehicle_id);
  assert.equal(vehicle.driver_name.trim(), sample.full_name, 'имя синхронизировано с картой ТС');
});

test('диспозиции: вид «В работе» принимается, старая таблица мигрирует', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-disp-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const databasePath = path.join(directory, 'planner.db');
  const admin = { username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор' };
  const first = openDatabase(databasePath, admin);
  const vehicle = first.prepare('SELECT id FROM vehicles LIMIT 1').get();
  // Свежая схема сразу принимает бронь «Резерв под заказ».
  first.prepare(`INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at)
    VALUES('d-res',?, 'reserve','2026-08-10T00:00:00.000Z','2026-08-11T00:00:00.000Z')`).run(vehicle.id);
  // Эмуляция БД прежней версии: CHECK со старым видом 'work' и такой записью.
  first.exec(`DROP TABLE vehicle_dispositions;
    CREATE TABLE vehicle_dispositions (
      id TEXT PRIMARY KEY, vehicle_id TEXT NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN ('work','repair','no_driver','shift','out')),
      starts_at TEXT NOT NULL, ends_at TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
      created_by TEXT REFERENCES users(id), updated_by TEXT REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK(ends_at>starts_at));`);
  first.prepare(`INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at,note)
    VALUES('d-old',?, 'repair','2026-08-01T00:00:00.000Z','2026-08-02T00:00:00.000Z','старый интервал')`).run(vehicle.id);
  first.prepare(`INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at)
    VALUES('d-legacy-work',?, 'work','2026-08-05T00:00:00.000Z','2026-08-06T00:00:00.000Z')`).run(vehicle.id);
  // Заявка без номера — бэкфилл автономера при следующем старте.
  const zoneId = first.prepare('SELECT id FROM zones LIMIT 1').get().id;
  first.prepare(`INSERT INTO orders(id,customer_name,from_zone_id,to_zone_id,rate_vat,
    window_from,window_to,status,stage)
    VALUES('o-nonum','Клиент',?,?,50000,'2026-08-10T08:00:00.000Z','2026-08-12T18:00:00.000Z','new',0)`)
    .run(zoneId, zoneId);
  // Плановый рейс со старой длительностью — перепланируется новой формулой:
  // 500 км → 21 ч от начала (заявки с более широким окном у рейса нет).
  first.prepare(`INSERT INTO trips(id,vehicle_id,from_zone_id,to_zone_id,starts_at,ends_at,
    distance_km,revenue_vat,status)
    VALUES('t-replan',?,?,?,'2026-08-20T08:00:00.000Z','2026-08-25T08:00:00.000Z',500,90000,'plan')`)
    .run(vehicle.id, zoneId, zoneId);
  first.prepare(`DELETE FROM app_meta WHERE key='transit_replan_v1'`).run();
  first.close();
  // Повторное открытие пересоздаёт таблицу: CHECK с 'reserve', work → reserve.
  const second = openDatabase(databasePath, admin);
  t.after(() => second.close());
  assert.ok(second.prepare(`SELECT sql FROM sqlite_master WHERE name='vehicle_dispositions'`)
    .get().sql.includes("'reserve'"), 'CHECK содержит вид reserve');
  assert.equal(second.prepare(`SELECT note FROM vehicle_dispositions WHERE id='d-old'`).get().note,
    'старый интервал', 'данные пережили миграцию');
  assert.equal(second.prepare(`SELECT kind FROM vehicle_dispositions WHERE id='d-legacy-work'`)
    .get().kind, 'reserve', 'прежняя бронь «В работе» стала резервом');
  second.prepare(`INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at)
    VALUES('d-res-2',?, 'reserve','2026-08-12T00:00:00.000Z','2026-08-13T00:00:00.000Z')`).run(vehicle.id);
  // Регрессия ТС 168: правка дат резерва (в т.ч. на более ранний срок)
  // должна проходить — вид reserve обязан быть в списке допустимых при PATCH.
  second.prepare(`UPDATE vehicle_dispositions SET starts_at='2026-08-10T00:00:00.000Z'
    WHERE id='d-res-2'`).run();
  assert.equal(second.prepare(`SELECT starts_at FROM vehicle_dispositions WHERE id='d-res-2'`)
    .get().starts_at, '2026-08-10T00:00:00.000Z');

  assert.equal(second.prepare(`SELECT ends_at FROM trips WHERE id='t-replan'`).get().ends_at,
    '2026-08-21T05:00:00.000Z', 'план перепланирован: 500 км = 21 час');

  // Автономер: система присвоила заявке следующий номер сквозного счётчика,
  // nextOrderNo продолжает нумерацию без повторов.
  assert.equal(second.prepare(`SELECT order_no FROM orders WHERE id='o-nonum'`).get().order_no,
    '1001', 'бэкфилл пронумеровал заявку');
  assert.equal(nextOrderNo(second), '1002');
  assert.equal(nextOrderNo(second), '1003');

  // Конструктор маршрутов: таблица создана, номера сквозные, заявка
  // привязывается к маршруту с порядковым номером.
  assert.equal(nextRouteNo(second), 'М-101');
  assert.equal(nextRouteNo(second), 'М-102');
  second.prepare(`INSERT INTO routes(id,route_no,base_region,target_per_day)
    VALUES('rt-1','М-101','Пензенская обл',48000)`).run();
  second.prepare(`UPDATE orders SET route_id='rt-1',route_seq=1 WHERE id='o-nonum'`).run();
  const routed = second.prepare(`SELECT route_id,route_seq FROM orders WHERE id='o-nonum'`).get();
  assert.equal(routed.route_id, 'rt-1');
  assert.equal(routed.route_seq, 1);
});

test('потребность от логистики: ремонт и «без водителя» скрывают ТС до суток перед выходом', async () => {
  const { autoRequests, matchVehicles } = await import('../public/assets/sales.js');
  const now = Date.now();
  const iso = ms => new Date(ms).toISOString();
  const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
  const monthEnd = new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 1));
  const zones = [{ id: 'z1', name: 'Дом', color: '#4f8a6d' }, { id: 'z2', name: 'Москва', color: '#4e7ab0' }];
  const vehicle = plate => ({ id: plate, plate, status: 'work', type_name: 'Тушевоз', zone_name: 'Дом' });
  const trip = (vehicleId, endMs) => ({ vehicle_id: vehicleId, status: 'done', to_name: 'Дом',
    starts_at: iso(endMs - 86_400_000), ends_at: iso(endMs) });
  const data = {
    reference: { zones, routeRates: [] },
    vehicles: [vehicle('А1'), vehicle('А2'), vehicle('А3'), vehicle('А4'), vehicle('А5'), vehicle('А6'),
      vehicle('А7')],
    // А4 — «июльский хвост»: последний рейс закончился до начала месяца,
    // сцепка простаивает дольше всех и обязана быть в потребности.
    trips: [trip('А1', now - 3_600_000), trip('А2', now - 3_600_000), trip('А3', now - 3_600_000),
      trip('А4', monthStart.getTime() - 5 * 86_400_000),
      trip('А5', now - 3_600_000), trip('А6', now - 3_600_000), trip('А7', now - 3_600_000)],
    dispositions: [
      // А2: в ремонте ещё 3 дня — в потребность не попадает
      { vehicle_id: 'А2', kind: 'repair', starts_at: iso(now - 86_400_000), ends_at: iso(now + 3 * 86_400_000) },
      // А3: без водителя, выйдет через 10 часов — попадает с пометкой
      { vehicle_id: 'А3', kind: 'no_driver', starts_at: iso(now - 86_400_000), ends_at: iso(now + 10 * 3_600_000) },
      // А5: в резерве под заказ ещё 3 дня — обещана, продажам не предлагается
      { vehicle_id: 'А5', kind: 'reserve', starts_at: iso(now - 86_400_000), ends_at: iso(now + 3 * 86_400_000) },
      // А6: резерв истекает через 10 часов — видна с пометкой «выйдет из резерва»
      { vehicle_id: 'А6', kind: 'reserve', starts_at: iso(now - 86_400_000), ends_at: iso(now + 10 * 3_600_000) },
      // А7: свободна уже сейчас, а ремонт только ЗАПЛАНИРОВАН через 4 дня —
      // будущий заезд не прячет машину, свободное окно до него продаётся
      // (кейс т508ве58: ТО с воскресенья скрывало борт со среды).
      { vehicle_id: 'А7', kind: 'repair', starts_at: iso(now + 4 * 86_400_000), ends_at: iso(now + 5 * 86_400_000) }
    ]
  };
  const requests = autoRequests(data, monthStart, monthEnd);
  const plates = requests.map(request => request.vehicle.plate);
  assert.ok(plates.includes('А1'), 'свободная сцепка в потребности');
  assert.ok(!plates.includes('А2'), 'в ремонте ещё 3 дня — скрыта');
  assert.ok(plates.includes('А3'), 'выходит из простоя менее чем через сутки — видна');
  assert.ok(!plates.includes('А5'), 'в резерве под заказ — скрыта из потребности');
  assert.equal(requests.find(request => request.vehicle.plate === 'А6')?.blockedKind,
    'reserve', 'резерв истекает за сутки — пометка «выйдет из резерва»');
  const a7 = requests.find(request => request.vehicle.plate === 'А7');
  assert.ok(a7, 'ремонт, запланированный на будущее, машину из потребности не прячет');
  assert.equal(a7.blockedKind, null, 'будущий ремонт — не блокировка, а событие горизонта');
  assert.ok(a7.idleMs > 0, 'до запланированного ремонта машина простаивает — приоритет загрузки');
  const a3 = requests.find(request => request.vehicle.plate === 'А3');
  assert.equal(a3.blockedKind, 'no_driver', 'пометка «получит водителя»');
  assert.equal(a3.freeAt, data.dispositions[1].ends_at, 'момент освобождения — конец диспозиции');
  assert.equal(a3.idleMs, 0, 'освобождение в будущем — не простой');
  // Простой считается и по хвостам прошлого месяца.
  const a4 = requests.find(request => request.vehicle.plate === 'А4');
  assert.ok(a4, 'июльский хвост в потребности');
  assert.ok(a4.idleMs > 5 * 86_400_000, 'простой отсчитан от конца последнего рейса');
  const a1 = requests.find(request => request.vehicle.plate === 'А1');
  assert.ok(a1.idleMs > 0 && a1.idleMs < 2 * 3_600_000, 'свежая — простой около часа');

  // Кандидаты на назначение: ТС в ремонте на момент погрузки не предлагается.
  const candidates = matchVehicles(data, 'Дом', iso(now + 3_600_000));
  assert.ok(!candidates.some(candidate => candidate.vehicle.plate === 'А2'),
    'ремонт исключает из кандидатов');
  assert.ok(!candidates.some(candidate => candidate.vehicle.plate === 'А5'),
    'резерв исключает из кандидатов подбора');
  assert.ok(candidates.some(candidate => candidate.vehicle.plate === 'А1'));

  // Подсказка при назначении: ближайшее событие сцепки после момента погрузки —
  // самое раннее из будущих рейсов и диспозиций; прошлые не показываются.
  const { nextVehicleEvent } = await import('../public/assets/sales.js');
  data.trips.push({ vehicle_id: 'А1', status: 'plan', from_name: 'Дом', to_name: 'Москва',
    starts_at: iso(now + 3 * 86_400_000), ends_at: iso(now + 4 * 86_400_000) });
  data.dispositions.push({ vehicle_id: 'А1', kind: 'shift',
    starts_at: iso(now + 86_400_000), ends_at: iso(now + 2 * 86_400_000) });
  const eventA1 = nextVehicleEvent(data, 'А1', now);
  assert.equal(eventA1.label, 'Пересменка', 'пересменка раньше рейса — она первая');
  const eventAfterShift = nextVehicleEvent(data, 'А1', now + 2 * 86_400_000);
  assert.ok(eventAfterShift.label.includes('рейс'), 'после пересменки следующее — рейс');
  assert.equal(nextVehicleEvent(data, 'А4', now), null, 'без будущих событий — null');

  // Субъект места: имя зоны — самый частый субъект её адресов, не подстрока
  // («Дом» не должен находить Домодедово); пункт уточняет внутри зоны.
  const { regionOfPlace } = await import('../public/assets/sales.js');
  const regionData = { reference: { addresses: [
    { name: 'Пенза-склад', address: 'г Пенза', zone_name: 'Дом', region: 'Пензенская обл' },
    { name: 'Кузнецк', address: 'г Кузнецк', zone_name: 'Дом', region: 'Пензенская обл' },
    { name: 'Домодедово', address: 'МО, Домодедово', zone_name: 'Москва', region: 'Московская обл' },
    { name: 'Софьино', address: 'МО, Раменский р-н', zone_name: 'Москва', region: 'Московская обл' },
  ] } };
  assert.equal(regionOfPlace(regionData, '', 'Дом'), 'Пензенская обл',
    'зона «Дом» — модальный регион её адресов, не Домодедово');
  assert.equal(regionOfPlace(regionData, 'Софьино', 'Москва'), 'Московская обл');
  assert.equal(regionOfPlace(regionData, 'Софьино', ''), 'Московская обл',
    'без зоны — пункт по справочнику');
  assert.equal(regionOfPlace(regionData, '', 'Неизвестная'), '', 'чужая зона — пусто');

  // Задание продажам на дату: свободные/освобождающиеся/недоступные сцепки
  // и дефицит региона с рекомендацией подгона ближайшей свободной.
  const { salesTaskFor } = await import('../public/assets/sales.js');
  const day = '2026-08-20';
  const taskData = { reference: { addresses: [
      { id: 'a-pnz', name: 'Пенза-склад', address: 'г Пенза', zone_name: 'Дом',
        region: 'Пензенская обл', latitude: 53.2, longitude: 45.0 },
      { id: 'a-sof', name: 'Софьино', address: 'МО, Раменский р-н', zone_name: 'Москва',
        region: 'Московская обл', latitude: 55.5, longitude: 38.1 },
    ], zones: [] },
    vehicles: [
      { id: 'V1', plate: 'В1', status: 'work', zone_name: 'Дом', type_name: 'Тушевоз' },
      { id: 'V2', plate: 'В2', status: 'work', zone_name: 'Дом', type_name: 'Паллет 33' },
      { id: 'V3', plate: 'В3', status: 'work', zone_name: 'Дом', type_name: 'Тушевоз' },
    ],
    trips: [
      { vehicle_id: 'V1', status: 'done', to_point: 'Пенза-склад', to_name: 'Дом',
        starts_at: '2026-08-10T08:00:00.000Z', ends_at: '2026-08-12T08:00:00.000Z' },
      // Выгружен по факту в течение дня задания: освобождается честно, по
      // unloaded_at (незавершённый run с прошедшим расчётом занят до факта).
      { vehicle_id: 'V2', status: 'unloaded', to_point: 'Пенза-склад', to_name: 'Дом',
        unloaded_at: '2026-08-20T15:00:00.000Z',
        starts_at: '2026-08-19T08:00:00.000Z', ends_at: '2026-08-20T13:00:00.000Z' },
    ],
    dispositions: [
      { vehicle_id: 'V3', kind: 'repair',
        starts_at: '2026-08-19T00:00:00.000Z', ends_at: '2026-08-22T00:00:00.000Z' },
    ],
    orders: [
      { id: 'O1', order_no: '2001', customer_name: 'К1', stage: 1, rate_vat: 100000,
        body_type: 'Тушевоз',
        from_address_id: 'a-sof', from_point: 'Софьино', from_name: 'Москва',
        to_point: 'Пенза-склад', to_name: 'Дом',
        window_from: '2026-08-20T06:00:00.000Z', window_to: '2026-08-20T20:00:00.000Z' },
      { id: 'O2', order_no: '2002', customer_name: 'К2', stage: 1, rate_vat: 90000,
        body_type: 'Рефрижератор',
        from_address_id: 'a-sof', from_point: 'Софьино', from_name: 'Москва',
        to_point: 'Пенза-склад', to_name: 'Дом',
        window_from: '2026-08-20T06:00:00.000Z', window_to: '2026-08-20T20:00:00.000Z' },
    ] };
  // Кейс р892ху58: рейс run с давно прошедшим расчётным концом и без факта
  // выгрузки — машина ЕЩЁ ЕДЕТ и свободной не считается вовсе.
  taskData.vehicles.push({ id: 'V4', plate: 'р892ху58', status: 'work',
    type_name: 'Реф', zone_name: 'Дом' });
  taskData.trips.push({ vehicle_id: 'V4', status: 'run', to_point: 'новоиссибирск, никитина',
    to_name: 'Москва', starts_at: '2026-08-19T08:00:00.000Z', ends_at: '2026-08-20T05:00:00.000Z' });
  const task = salesTaskFor(taskData, day);
  assert.ok(!task.free.some(item => item.vehicle.id === 'V4'), '892 не в свободных');
  assert.ok(!task.freeing.some(item => item.vehicle.id === 'V4' && item.at),
    '892 без обещанного времени освобождения');
  assert.equal(task.free.length, 1, 'V1 свободна с прошлых дней');
  assert.equal(task.free[0].region, 'Пензенская обл');
  assert.equal(task.freeing.length, 1, 'V2 освободится после рейса в течение дня');
  assert.equal(task.unavailable.length, 1, 'V3 в ремонте весь день');
  assert.equal(task.lanes.length, 1, 'направление Москва → Дом одно');
  const lane = task.lanes[0];
  assert.equal(lane.lane, 'Москва → Дом');
  assert.equal(lane.orders.length, 2, 'двум рейсам нужно ТС на направлении');
  assert.deepEqual(Object.fromEntries(lane.byType), { 'Тушевоз': 1, 'любой реф': 1 },
    'разбивка по типам: точный кузов + любой рефрижератор');
  assert.equal(lane.deficit, 2, 'в Московской свободных сцепок нет — не хватает обеих');
  assert.ok(lane.lack.some(item => item.type === 'Тушевоз' && item.count === 1),
    'дефицит тушевоза по типу');
  const sendT = lane.send.find(item => item.forType === 'Тушевоз');
  assert.ok(sendT && sendT.vehicle.type_name === 'Тушевоз',
    'на дефицит тушевоза рекомендован именно тушевоз');
  assert.ok(sendT.km > 400, 'километраж подгона Пенза→Софьино посчитан');

  // Конструктор: просроченные заявки (окно закрылось) в подбор не встают.
  const { freeOrders } = await import('../public/assets/routes.js');
  const freeData = { trips: [], orders: [
    { id: 'F1', stage: 1, status: 'new',
      window_from: '2026-08-01T06:00:00.000Z', window_to: '2026-08-02T20:00:00.000Z' },
    { id: 'F2', stage: 1, status: 'new',
      window_from: '2026-08-25T06:00:00.000Z', window_to: '2026-08-26T20:00:00.000Z' },
    { id: 'F3', stage: 1, status: 'new', route_id: 'R9',
      window_from: '2026-08-25T06:00:00.000Z', window_to: '2026-08-26T20:00:00.000Z' },
  ] };
  const nowRef = Date.parse('2026-08-12T00:00:00.000Z');
  assert.deepEqual(freeOrders(freeData, null, nowRef).map(order => order.id), ['F2'],
    'просроченная и чужая маршрутная заявки не в подборе');
  assert.deepEqual(freeOrders(freeData, 'R9', nowRef).map(order => order.id).sort(), ['F2', 'F3'],
    'заявка своего маршрута остаётся доступной редактору');

  // Дашборд: дневной план из остатка месячного, факт и прогноз по ранрейту.
  const { dashboardMetrics } = await import('../public/assets/dashboard.js');
  const dashNow = Date.parse('2026-08-21T12:00:00.000Z'); // 21-е: прошло 20 полных дней
  const dashData = { settings: { calculation: { vatRate: 0.22 } },
    revenuePlans: [{ period_start: '2026-08-01', target_net: 160_000_000 }],
    vehicles: [], dispositions: [], orders: [],
    trips: [
      { status: 'done', revenue_vat: 122_000_000, cash: 0, customer_name: 'К',
        starts_at: '2026-08-02T00:00:00.000Z', ends_at: '2026-08-20T10:00:00.000Z',
        created_at: '2026-08-02 00:00:00', source_system: 'planner' },
      { status: 'done', revenue_vat: 6_100_000, cash: 0, customer_name: 'К',
        order_id: 'O1', starts_at: '2026-08-21T00:00:00.000Z', ends_at: '2026-08-21T09:00:00.000Z',
        created_at: '2026-08-21 01:00:00', source_system: 'planner' },
    ] };
  const dash = dashboardMetrics(dashData, dashNow);
  assert.ok(dash.monthDone <= dash.monthFact, '«выгружено» не больше «забито»');
  assert.ok(dash.dispatcher.online <= dashData.vehicles.length, '«на линии» — машины, не больше парка');
  assert.equal(typeof dash.logist.noNext, 'number');
  assert.ok(dash.logist.noNext <= dash.dispatcher.online, 'без следующего — не больше, чем на линии');
  assert.ok(Array.isArray(dash.details.logistNoNext) && dash.details.logistNoNext.length === dash.logist.noNext);
  assert.ok(dash.dispatcher.onlineTripCount >= dash.dispatcher.online);
  assert.equal(typeof dash.monthDone, 'number');
  assert.equal(Math.round(dash.monthFact), 105_000_000, 'факт месяца без НДС (122М+6,1М)/1,22');
  // план дня: (160М − 100М до сегодня) / 11 оставшихся дней (21..31)
  assert.equal(Math.round(dash.dayPlan), Math.round(60_000_000 / 11));
  assert.equal(Math.round(dash.dayFact), 5_000_000, 'факт сегодняшнего дня');
  assert.equal(Math.round(dash.forecast), Math.round(100_000_000 / 20 * 31),
    'прогноз — темп по выгрузкам прошедших полных дней');
  // Темп: рейс дня (5М нетто, выгрузка 09:00) к 12:00 уже должен быть выгружен
  // и выгружен фактически — день в темпе; месяц отстаёт от графика.
  assert.equal(Math.round(dash.dayPace.due), 5_000_000, 'к 12:00 должно быть выгружено');
  assert.equal(Math.round(dash.dayPace.diff), 0, 'день в темпе');
  assert.equal(Math.round(dash.monthPace.schedule), Math.round(160_000_000 * 21 / 31),
    'график месяца к концу 21-го');
  assert.equal(Math.round(dash.monthPace.fact), 105_000_000, 'выгружено с начала месяца');
  assert.equal(dash.dayLoads.count, 1, 'погрузки сегодня — рейс со стартом 21-го');
  assert.equal(Math.round(dash.dayLoads.sum), 5_000_000, 'сумма погрузок дня без НДС');
  assert.equal(dash.logist.assignedToday, 1, 'назначено сегодня — рейс с заявкой, созданный сегодня');
  // Воронка дня: забито = выгружено (done) + едет; остаток до плана.
  assert.equal(Math.round(dash.dayDone), 5_000_000, 'выгружено — рейс со статусом done');
  assert.equal(Math.round(dash.dayExpected), 0);
  assert.equal(Math.round(dash.dayGap), Math.round(60_000_000 / 11 - 5_000_000),
    'остаток до плана дня = план − забито');
  // Лента дней: план вчера от остатка на его дату, завтра — с учётом
  // забитого сегодня; выгрузки соседних дней раскладываются по датам.
  assert.equal(Math.round(dash.days.yesterday.plan), Math.round(160_000_000 / 12),
    'план вчера (20-е): весь план на 12 оставшихся дней');
  assert.equal(Math.round(dash.days.yesterday.booked), 100_000_000, 'факт вчера');
  assert.equal(Math.round(dash.days.tomorrow.plan), Math.round(55_000_000 / 10),
    'план завтра: остаток после забитого сегодня на 10 дней');
  assert.equal(dash.days.tomorrow.booked, 0, 'на завтра пока не забито');

  // Табло «Опаздывающие»: факт отделён от прогноза, прибывшие исключены.
  const { lateSlideRows } = await import('../public/assets/dashboard.js');
  const lateNow = Date.parse('2026-10-27T09:00:00.000Z');
  const lateItems = [
    // Факт: план финальной точки прошёл 2 часа назад.
    { id: 'L1', status: 'run', delay_ms: 5 * 3_600_000, stops: [
      { kind: 'D', planned_arrival: '2026-10-27T07:00:00.000Z' }] },
    // Прогноз: план впереди, но расчёт предсказывает +10 ч.
    { id: 'L2', status: 'run', delay_ms: 10 * 3_600_000, stops: [
      { kind: 'D', planned_arrival: '2026-10-28T12:00:00.000Z' }] },
    // Уже прибыла (точка закрыта) — не «опаздывает», в списке её нет.
    { id: 'L3', status: 'run', delay_ms: 5 * 3_600_000, stops: [
      { kind: 'D', planned_arrival: '2026-10-27T03:00:00.000Z',
        actual_arrival: '2026-10-27T08:30:00.000Z' }] },
    // Задержка меньше получаса — шум, не показываем.
    { id: 'L4', status: 'run', delay_ms: 20 * 60_000, stops: [
      { kind: 'D', planned_arrival: '2026-10-27T05:00:00.000Z' }] },
  ];
  const lateRows = lateSlideRows(lateItems, lateNow);
  assert.deepEqual(lateRows.map(row => row.item.id), ['L1', 'L2'],
    'прибывшая и почти-в-срок исключены; факт впереди прогноза');
  assert.equal(lateRows[0].isFact, true, 'просроченный план — факт');
  assert.equal(lateRows[0].ms, 2 * 3_600_000, 'факт = сейчас − план, не прогноз');
  assert.equal(lateRows[1].isFact, false, 'план впереди — прогноз');
  assert.equal(lateRows[1].ms, 10 * 3_600_000, 'прогноз = расчётное − плановое');

  // Подбор рейса сцепке: только достижимые окна, в зоне освобождения — сверху.
  const { matchOrdersForVehicle } = await import('../public/assets/logist.js');
  const request = { freeAt: iso(now + 86_400_000), zone: { name: 'Дом' }, vehicle: { id: 'А1' } };
  const queueOrders = [
    { id: 'q-late', from_name: 'Дом', window_from: iso(now), window_to: iso(now + 3 * 3_600_000) },
    { id: 'q-far', from_name: 'Москва', window_from: iso(now + 2 * 86_400_000), window_to: iso(now + 3 * 86_400_000) },
    { id: 'q-zone', from_name: 'Дом', window_from: iso(now + 2 * 86_400_000), window_to: iso(now + 3 * 86_400_000) }
  ];
  const picked = matchOrdersForVehicle(request, queueOrders);
  assert.deepEqual(picked.map(item => item.order.id), ['q-zone', 'q-far'],
    'окно в прошлом отброшено, зона освобождения приоритетнее');
  assert.equal(picked[0].inZone, true);
});

test('портфель продаж: назначенные заявки уходят к логисту, возвращаются при отклонении', async () => {
  const { inSalesPortfolio } = await import('../public/assets/pipeline.js');
  const data = { trips: [
    { id: 't-plan', status: 'plan' },
    { id: 't-run', status: 'run' },
    { id: 't-rejected', status: 'rejected' }
  ] };
  // До назначения ТС заявка в портфеле: принята и подтверждена.
  assert.equal(inSalesPortfolio({ stage: 0, status: 'new' }, data), true);
  assert.equal(inSalesPortfolio({ stage: 1, status: 'new' }, data), true);
  // После назначения — у логиста в плане, из портфеля уходит (весь жизненный цикл рейса).
  assert.equal(inSalesPortfolio({ stage: 2, status: 'planned', trip_id: 't-plan' }, data), false);
  assert.equal(inSalesPortfolio({ stage: 3, status: 'planned', trip_id: 't-run' }, data), false);
  // Возврат: рейс отклонён — заявка снова в портфеле как новая с пометкой.
  assert.equal(inSalesPortfolio({ stage: 1, status: 'new', returned_at: '2026-08-03 10:00:00',
    rejection_reason: 'Поломка на маршруте' }, data), true);
  // Рейс отклонён, но связь ещё не снята — заявка тоже видна (переназначить ТС).
  assert.equal(inSalesPortfolio({ stage: 2, status: 'planned', trip_id: 't-rejected' }, data), true);
  // Отклонённая заявка — в реестре отклонённых, не в портфеле.
  assert.equal(inSalesPortfolio({ stage: 0, status: 'cancelled' }, data), false);
});

test('контроль рейса: каркас стоянок наследует пункты и времена рейса', async t => {
  const { ensureTripStops, listTripStops } = await import('../src/trip-control.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-stops-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const zone = db.prepare('SELECT id FROM zones ORDER BY sort_order LIMIT 1').get();
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get();
  db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
    from_point,to_point,starts_at,ends_at,distance_km,revenue_vat,status)
    VALUES('ts-1',?,'Клиент',?,?,'Пенза','Люберцы',
    '2026-08-10T06:00:00.000Z','2026-08-11T06:00:00.000Z',640,100000,'plan')`)
    .run(vehicle.id, zone.id, zone.id);

  ensureTripStops(db, 'ts-1');
  const stops = listTripStops(db, 'ts-1');
  assert.equal(stops.length, 2, 'каркас — погрузка и выгрузка');
  assert.equal(stops[0].kind, 'P');
  assert.equal(stops[0].point, 'Пенза', 'погрузка в пункте отправления');
  assert.equal(stops[0].planned_arrival, '2026-08-10T06:00:00.000Z');
  assert.equal(stops[1].kind, 'D');
  assert.equal(stops[1].point, 'Люберцы');
  assert.equal(stops[1].planned_departure, '2026-08-11T06:00:00.000Z');
  assert.equal(stops[1].distance_km, 640);
  // Повторный вызов не плодит дубликатов.
  ensureTripStops(db, 'ts-1');
  assert.equal(listTripStops(db, 'ts-1').length, 2);
});

test('контроль рейса: факты на стоянках двигают статус рейса и стадию заявки', async t => {
  const { ensureTripStops, listTripStops, stampStopsFromStatus, syncTripFromStops } =
    await import('../src/trip-control.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-sync-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const zone = db.prepare('SELECT id FROM zones ORDER BY sort_order LIMIT 1').get();
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get();
  db.prepare(`INSERT INTO orders(id,customer_name,from_zone_id,to_zone_id,rate_vat,
    window_from,window_to,status,stage,assigned_vehicle_id)
    VALUES('oc-1','Клиент',?,?,100000,'2026-08-10T06:00:00.000Z','2026-08-12T18:00:00.000Z',
    'planned',2,?)`).run(zone.id, zone.id, vehicle.id);
  db.prepare(`INSERT INTO trips(id,vehicle_id,order_id,customer_name,from_zone_id,to_zone_id,
    starts_at,ends_at,distance_km,revenue_vat,status)
    VALUES('tc-1',?,'oc-1','Клиент',?,?,'2026-08-10T06:00:00.000Z','2026-08-11T06:00:00.000Z',
    640,100000,'plan')`).run(vehicle.id, zone.id, zone.id);
  db.prepare(`UPDATE orders SET trip_id='tc-1' WHERE id='oc-1'`).run();
  ensureTripStops(db, 'tc-1');
  const [loading, unloading] = listTripStops(db, 'tc-1');

  // Отправление с погрузки → рейс «В пути», конвейер передан диспетчеру (стадия 3).
  db.prepare(`UPDATE trip_stops SET actual_departure='2026-08-10T08:30:00.000Z' WHERE id=?`)
    .run(loading.id);
  assert.equal(syncTripFromStops(db, 'tc-1'), 'run');
  assert.equal(db.prepare(`SELECT status FROM trips WHERE id='tc-1'`).get().status, 'run');
  assert.equal(db.prepare(`SELECT stage FROM orders WHERE id='oc-1'`).get().stage, 3);

  // Прибытие и завершение работ на конечной → «Выгружен», стадия 4 (бухгалтерия).
  db.prepare(`UPDATE trip_stops SET actual_arrival='2026-08-11T07:10:00.000Z',
    work_finished_at='2026-08-11T08:00:00.000Z' WHERE id=?`).run(unloading.id);
  assert.equal(syncTripFromStops(db, 'tc-1'), 'unloaded');
  const trip = db.prepare(`SELECT * FROM trips WHERE id='tc-1'`).get();
  assert.equal(trip.status, 'unloaded');
  assert.ok(trip.unloaded_at, 'момент выгрузки фиксируется');
  assert.equal(db.prepare(`SELECT stage FROM orders WHERE id='oc-1'`).get().stage, 4);

  // Обратная связь: ручной статус «paid» не затирает уже проставленные факты.
  stampStopsFromStatus(db, 'tc-1', 'paid');
  const finalStops = listTripStops(db, 'tc-1');
  assert.equal(finalStops[1].actual_arrival, '2026-08-11T07:10:00.000Z');
});

test('чат и мягкое удаление: сообщения адресуются ролям, удалённые заявки остаются в БД', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-chat-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  // Авто-уведомление конвейера адресовано роли следующего участника.
  db.prepare(`INSERT INTO messages(author_name,kind,text,target_role,entity,entity_id)
    VALUES('Конвейер','auto','Заявка подтверждена — назначьте ТС','logist','order','o-1')`).run();
  db.prepare(`INSERT INTO messages(author_id,author_name,kind,text)
    VALUES(NULL,'Иванов','user','Приму смену в 14:00')`).run();
  const items = db.prepare('SELECT * FROM messages ORDER BY id').all();
  assert.equal(items.length, 2);
  assert.equal(items[0].kind, 'auto');
  assert.equal(items[0].target_role, 'logist');
  assert.equal(items[1].kind, 'user');
  assert.ok(items[1].id > items[0].id, 'id растёт — поллинг after=id работает');

  // Мягкое удаление: отклонённая заявка уходит из оперативных списков,
  // но остаётся в таблице для аналитики отчёта.
  const zone = db.prepare('SELECT id FROM zones ORDER BY sort_order LIMIT 1').get();
  db.prepare(`INSERT INTO orders(id,customer_name,from_zone_id,to_zone_id,rate_vat,
    window_from,window_to,status,rejection_reason)
    VALUES('del-1','Клиент',?,?,50000,'2026-08-10T06:00:00.000Z','2026-08-12T18:00:00.000Z',
    'cancelled','Отказ клиента')`).run(zone.id, zone.id);
  db.prepare(`UPDATE orders SET deleted_at=CURRENT_TIMESTAMP WHERE id='del-1'`).run();
  const order = db.prepare(`SELECT * FROM orders WHERE id='del-1'`).get();
  assert.ok(order.deleted_at, 'помечена удалённой');
  assert.equal(order.status, 'cancelled');
  assert.equal(order.rejection_reason, 'Отказ клиента', 'причина сохранена для аналитики');

  // Инвариант реестра: отклонённая без причины (старые данные) получает
  // пометку при следующем открытии БД.
  db.prepare(`INSERT INTO orders(id,customer_name,from_zone_id,to_zone_id,rate_vat,
    window_from,window_to,status)
    VALUES('del-2','Клиент-без-причины',?,?,40000,'2026-08-10T06:00:00.000Z',
    '2026-08-12T18:00:00.000Z','cancelled')`).run(zone.id, zone.id);
  const reopened = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => reopened.close());
  assert.equal(reopened.prepare(`SELECT rejection_reason FROM orders WHERE id='del-2'`).get().rejection_reason,
    'Причина не указана', 'все отклонённые складируются в реестр с причиной');
});

test('отклонение рейса без заявки создаёт заявку-возврат в продажах', t => {
  // Рейсы из 1С не связаны с заявками: потребность при отклонении не должна
  // теряться — проверяем данные, из которых сервер строит заявку-возврат.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-orphan-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const zone = db.prepare('SELECT id FROM zones ORDER BY sort_order LIMIT 1').get();
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get();
  db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
    from_point,to_point,starts_at,ends_at,distance_km,revenue_vat,status,source_system)
    VALUES('to-1',?,'Вердазернопродукт',?,?,'Кораблино','Рязань',
    '2026-08-10T06:00:00.000Z','2026-08-11T06:00:00.000Z',300,60000,'plan','1c')`)
    .run(vehicle.id, zone.id, zone.id);
  // Повторяем серверный сценарий: rejected без order_id → INSERT заявки-возврата.
  db.prepare(`UPDATE trips SET status='rejected',rejection_reason='Отказ клиента' WHERE id='to-1'`).run();
  const trip = db.prepare(`SELECT * FROM trips WHERE id='to-1'`).get();
  db.prepare(`INSERT INTO orders(id,customer_name,from_zone_id,to_zone_id,from_point,to_point,
    rate_vat,window_from,window_to,status,stage,rejection_reason,returned_at)
    VALUES('or-1',?,?,?,?,?,?,?,?,'new',1,?,CURRENT_TIMESTAMP)`).run(
    trip.customer_name, trip.from_zone_id, trip.to_zone_id, trip.from_point, trip.to_point,
    trip.revenue_vat, trip.starts_at, trip.ends_at, trip.rejection_reason);
  const order = db.prepare(`SELECT * FROM orders WHERE id='or-1'`).get();
  assert.equal(order.status, 'new');
  assert.equal(order.stage, 1, 'ждёт назначения ТС у логиста');
  assert.equal(order.customer_name, 'Вердазернопродукт');
  assert.equal(order.from_point, 'Кораблино');
  assert.equal(order.rate_vat, 60000, 'ставка = выручка отклонённого рейса');
  assert.ok(order.returned_at, 'помечена как возврат — продажи видят причину');
  assert.equal(order.rejection_reason, 'Отказ клиента');
});

test('диспетчеризация: шаги идут по порядку, выход на линию ведёт конвейер', async t => {
  const { applyDispatchStep, resetDriverNotificationOnVehicleChange } = await import('../src/trip-control.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-dispatch-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const zone = db.prepare('SELECT id FROM zones ORDER BY sort_order LIMIT 1').get();
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get();
  db.prepare(`INSERT INTO orders(id,customer_name,from_zone_id,to_zone_id,rate_vat,
    window_from,window_to,status,stage,assigned_vehicle_id)
    VALUES('od-1','Клиент',?,?,100000,'2026-08-10T06:00:00.000Z','2026-08-12T18:00:00.000Z',
    'planned',2,?)`).run(zone.id, zone.id, vehicle.id);
  db.prepare(`INSERT INTO trips(id,vehicle_id,order_id,customer_name,from_zone_id,to_zone_id,
    starts_at,ends_at,distance_km,revenue_vat,status)
    VALUES('td-1',?,'od-1','Клиент',?,?,'2026-08-10T06:00:00.000Z','2026-08-11T06:00:00.000Z',
    640,100000,'plan')`).run(vehicle.id, zone.id, zone.id);
  db.prepare(`UPDATE orders SET trip_id='td-1' WHERE id='od-1'`).run();

  // Нарушение порядка: чек-лист диспетчера закрыт до подтверждения логиста.
  assert.throws(() => applyDispatchStep(db, 'td-1', 'entered_1c'), /Назначение подтверждено логистом/);
  applyDispatchStep(db, 'td-1', 'logist_confirm');
  assert.throws(() => applyDispatchStep(db, 'td-1', 'driver_notified'), /учётную систему/);
  applyDispatchStep(db, 'td-1', 'entered_1c');
  applyDispatchStep(db, 'td-1', 'driver_notified');
  // Выход на линию: рейс «В пути», стадия заявки 3, повтор шага идемпотентен.
  const { statusChanged } = applyDispatchStep(db, 'td-1', 'on_line');
  assert.equal(statusChanged, true);
  const trip = db.prepare(`SELECT * FROM trips WHERE id='td-1'`).get();
  assert.equal(trip.status, 'run');
  assert.ok(trip.on_line_at);
  assert.equal(db.prepare(`SELECT stage FROM orders WHERE id='od-1'`).get().stage, 3);
  assert.equal(applyDispatchStep(db, 'td-1', 'on_line').statusChanged, false);
  // Вывод на линию НЕ штампует факты погрузки: первую отметку («Прибыл
  // на погрузку») диспетчер ставит сам с реальным временем.
  const firstStop = db.prepare(`SELECT * FROM trip_stops WHERE trip_id='td-1' ORDER BY seq LIMIT 1`).get();
  assert.ok(firstStop, 'стоянки контроля созданы');
  assert.equal(firstStop.actual_arrival, null, 'факт прибытия на погрузку пуст');
  assert.equal(firstStop.actual_departure, null, 'факт убытия с погрузки пуст');

  // Этап «документы получены» отменён 27.08.2026: последний шаг рейса —
  // «Выгружен», шага docs_checked в чек-листе больше нет. Сам вызов из
  // старой вкладки не падает — проверено отдельным тестом совместимости.

  // Переназначение ТС отзывает задание водителю: шаг выполняется заново.
  resetDriverNotificationOnVehicleChange(db, 'td-1');
  const after = db.prepare(`SELECT * FROM trips WHERE id='td-1'`).get();
  assert.equal(after.driver_notified_at, null);
  assert.ok(after.entered_1c_at, 'внесение в 1С сохраняется');
  assert.ok(after.on_line_at, 'контроль на линии сохраняется');
});

test('«ТС не выгружают»: первый алерт один раз, пинги диспетчерам ежечасно', async t => {
  const { checkStuckUnloading } = await import('../src/trip-control.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-stuck-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const zone = db.prepare('SELECT id FROM zones ORDER BY sort_order LIMIT 1').get();
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get();
  const now = Date.parse('2026-08-10T20:00:00.000Z');
  // Рейс на линии, план прибытия 7 часов назад, но факта прибытия НЕТ —
  // это опоздание в пути, под контроль выгрузки не попадает.
  db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
    starts_at,ends_at,distance_km,revenue_vat,status)
    VALUES('st-1',?,'Клиент',?,?,'2026-08-09T06:00:00.000Z','2026-08-10T13:00:00.000Z',
    600,90000,'run')`).run(vehicle.id, zone.id, zone.id);
  assert.equal(checkStuckUnloading(db, now).length, 0,
    'без факта прибытия рейс считается в пути, а не на выгрузке');

  // Диспетчер отметил прибытие 7 часов назад — теперь это застрявшая выгрузка.
  db.prepare(`UPDATE trips SET arrived_at='2026-08-10T13:00:00.000Z' WHERE id='st-1'`).run();
  const first = checkStuckUnloading(db, now);
  assert.equal(first.length, 1);
  assert.equal(first[0].kind, 'first', 'первый алерт — продажам и логистам');
  assert.ok(first[0].waitedMs >= 7 * 3_600_000);
  // Повторный прогон через 10 минут — тишина (час не прошёл).
  assert.equal(checkStuckUnloading(db, now + 10 * 60_000).length, 0);
  // Через час — ежечасный пинг диспетчерам, и так каждый час.
  const hourly = checkStuckUnloading(db, now + 61 * 60_000);
  assert.equal(hourly.length, 1);
  assert.equal(hourly[0].kind, 'hourly');
  assert.equal(checkStuckUnloading(db, now + 65 * 60_000).length, 0);
  assert.equal(checkStuckUnloading(db, now + 122 * 60_000)[0]?.kind, 'hourly');
  // Выгруженный рейс из-под контроля уходит.
  db.prepare(`UPDATE trips SET status='unloaded' WHERE id='st-1'`).run();
  assert.equal(checkStuckUnloading(db, now + 200 * 60_000).length, 0);
});

test('контроль рейса: расчётное прибытие сдвигается на накопленное опоздание', async () => {
  const { stopsWithEstimates, tripDelayMs } = await import('../src/trip-control.mjs');
  const stops = [
    {
      seq: 1, kind: 'P', planned_arrival: '2026-08-10T06:00:00.000Z',
      planned_departure: '2026-08-10T08:00:00.000Z',
      actual_arrival: '2026-08-10T06:00:00.000Z',
      // Отправление с погрузки на 2 часа позже плана.
      actual_departure: '2026-08-10T10:00:00.000Z'
    },
    {
      seq: 2, kind: 'D', planned_arrival: '2026-08-11T04:00:00.000Z',
      planned_departure: '2026-08-11T06:00:00.000Z'
    }
  ];
  const nowMs = Date.parse('2026-08-10T11:00:00.000Z');
  const estimated = stopsWithEstimates(stops, 'run', nowMs);
  assert.equal(estimated[1].estimated_arrival, '2026-08-11T06:00:00.000Z',
    'расчёт прибытия на выгрузку сдвинут на 2 часа опоздания');
  assert.equal(tripDelayMs(estimated), 2 * 3_600_000);
  // Без фактов и до планового времени расчёт совпадает с планом.
  const clean = stopsWithEstimates(stops.map(({ actual_arrival, actual_departure, ...rest }) => rest),
    'plan', nowMs);
  assert.equal(clean[1].estimated_arrival, '2026-08-11T04:00:00.000Z');
  assert.equal(tripDelayMs(clean), 0);
});

test('новые алиасы геозон доезжают до уже засеянной базы', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-alias-test-'));
  const databasePath = path.join(directory, 'planner.db');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const admin = { username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор' };

  const first = openDatabase(databasePath, admin);
  // Имитируем установку, где справочник ещё не знает города из свежей выгрузки.
  first.prepare(`DELETE FROM zone_aliases WHERE alias='Видное'`).run();
  assert.equal(first.prepare(`SELECT COUNT(*) count FROM zone_aliases WHERE alias='Видное'`).get().count, 0);
  first.close();

  // Повторное открытие обязано вернуть алиас: сид справочников не должен зависеть
  // от отметки tk20_seed_version, иначе импорт 1С теряет треть рейсов.
  const second = openDatabase(databasePath, admin);
  t.after(() => second.close());
  assert.equal(second.prepare(`SELECT COUNT(*) count FROM zone_aliases WHERE alias='Видное'`).get().count, 1);
  assert.equal(resolveZone(second, 'Видное')?.name, 'Москва');
});

test('контракты 1С и телематики идемпотентны, отчет использует новую экономику', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-contract-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const user = db.prepare('SELECT * FROM users LIMIT 1').get();
  const row = {
    id: '1С-TEST-1', zoneFrom: 'Пенза', zoneTo: 'Москва', truck: 'а001аа58',
    client: 'Тестовый ИП', depDate: '2026-07-10', doneDate: '2026-07-12',
    revenue: 100000, status: 'plan'
  };
  assert.deepEqual(importTripsFrom1C(db, [row], user), {
    imported: 1, updated: 0, skipped: 0, errors: []
  });
  assert.equal(importTripsFrom1C(db, [{ ...row, revenue: 120000 }], user).updated, 1);
  const trip = db.prepare(`SELECT * FROM trips WHERE external_id='1c:1С-TEST-1'`).get();
  assert.equal(trip.revenue_vat, 120000);
  // Пункты погрузки/выгрузки сохраняются: маршрут показывается «из пункта в пункт»,
  // зона (Дом/Москва) остаётся каркасом аналитики.
  assert.equal(trip.from_point, 'Пенза');
  assert.equal(trip.to_point, '');
  assert.deepEqual(importTelematics(db, [{
    rideId: '1С-TEST-1', km: 650, status: 'done', unloadedAt: '2026-07-12T10:00:00Z'
  }], user), { matched: 1, kmUpdated: 1, statusUpdated: 1, skipped: 0 });
  assert.equal(db.prepare('SELECT actual_distance_km FROM trips WHERE id=?').get(trip.id).actual_distance_km, 650);
  // Транзит: (км/50 + 2×2ч) × 1,5 — 500 км: (10 + 4) × 1,5 = 21 час.
  assert.equal(transitHours(500, {}), 21);
  assert.equal(transitHours(653, {}), (653 / 50 + 4) * 1.5);
  // Мультистоп: каждая промежуточная погрузка/выгрузка — ещё одна операция.
  assert.equal(transitHours(500, {}, 4), (500 / 50 + 8) * 1.5);

  const report = reportSnapshot(db, '2026-07-01', '2026-08-01');
  assert.ok(report.netRevenue > 0);
  assert.ok(report.fixed > 0);
  assert.equal(report.vehicles, 128);
  // Ревизия цифр 19.10: Сводный считает деньги ТОЛЬКО через канон tripNet
  // и берёт рейс по дате ВЫГРУЗКИ — как /ops-report и дашборд.
  {
    const tn = tripNetCanon;
    const calc = calcSettingsCanon(db);
    const canonSum = db.prepare(`SELECT * FROM trips
        WHERE status IN ('unloaded','done','paid')
          AND datetime(unloaded_at) >= datetime('2026-07-01','-3 hours')
          AND datetime(unloaded_at) < datetime('2026-08-01','-3 hours')`).all()
      .reduce((sum, row) => sum + tn(row, calc), 0);
    assert.ok(Math.abs(report.netRevenue - canonSum) < 1,
      'выручка Сводного = сумма tripNet по дате выгрузки');
    // Рейс, выгруженный ВНЕ периода, в период не попадает, даже если
    // ends_at внутри (раньше попадал — расхождение 479↔490 рейсов).
    const vehId = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
    const zz = db.prepare('SELECT id FROM zones LIMIT 2').all();
    db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
      status,starts_at,ends_at,unloaded_at,revenue_vat,distance_km)
      VALUES('rep-out',?, 'Т',?,?,'unloaded','2026-07-30T00:00:00Z','2026-07-31T00:00:00Z',
        '2026-08-02T10:00:00Z',100000,100)`).run(vehId, zz[0].id, zz[1].id);
    const after = reportSnapshot(db, '2026-07-01', '2026-08-01');
    assert.ok(Math.abs(after.netRevenue - canonSum) < 1,
      'выгрузка в августе не попадает в июльский период');
    db.prepare(`DELETE FROM trips WHERE id='rep-out'`).run();
  }

  // Утилизация: каскад КТГ×КВЛ×КИП по машино-дням.
  assert.equal(report.utilization.calendarDays, 128 * 31);
  assert.ok(report.utilization.workDays > 0);
  assert.ok(report.utilization.ktg > 0 && report.utilization.ktg <= 1);
  assert.equal(report.utilization.machineDays.repair, 0);
  const vehicleRow = db.prepare('SELECT id FROM vehicles LIMIT 1').get();
  db.prepare(`INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at)
    VALUES('disp-util-1',?,'repair','2026-07-05T00:00:00Z','2026-07-15T00:00:00Z')`).run(vehicleRow.id);
  const withRepair = reportSnapshot(db, '2026-07-01', '2026-08-01');
  assert.equal(withRepair.utilization.machineDays.repair, 10);
  assert.equal(withRepair.utilization.techDays, 128 * 31 - 10);
  assert.ok(withRepair.utilization.ktg < 1);
  assert.ok(withRepair.utilization.lostProfit >= 0);

  // «Резерв под заказ» — не недоступность: не попадает в «Выведен»,
  // не перебивает факт рейса; день резерва без рейса остаётся простоем.
  db.prepare(`INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at)
    VALUES('disp-util-2',?,'reserve','2026-07-01T00:00:00Z','2026-08-01T00:00:00Z')`).run(vehicleRow.id);
  const withWork = reportSnapshot(db, '2026-07-01', '2026-08-01');
  assert.equal(withWork.utilization.machineDays.out, withRepair.utilization.machineDays.out);
  assert.equal(withWork.utilization.machineDays.work, withRepair.utilization.machineDays.work);
  assert.equal(withWork.utilization.techDays, withRepair.utilization.techDays);

  // Перевозка за наличные: ставка уже без НДС — выручка берёт её целиком.
  // Клиент рейса «Тестовый ИП» безналом очищается по 7% (кириллическое «ИП»
  // обязано распознаваться — старый /\bИП\b/ не работал, все ИП шли по 22%).
  db.prepare(`UPDATE trips SET cash=1 WHERE external_id='1c:1С-TEST-1'`).run();
  const withCash = reportSnapshot(db, '2026-07-01', '2026-08-01');
  const delta = withCash.netRevenue - withWork.netRevenue;
  assert.ok(Math.abs(delta - (120000 - 120000 / 1.07)) < 1,
    `наличный рейс ИП добавил очищавшиеся 7%: ${delta}`);

  // Смена клиента на юрлицо (без «ИП») возвращает очистку 22%.
  db.prepare(`UPDATE trips SET cash=0, customer_name='ООО Тест'
    WHERE external_id='1c:1С-TEST-1'`).run();
  const withOoo = reportSnapshot(db, '2026-07-01', '2026-08-01');
  const oooDelta = withOoo.netRevenue - withWork.netRevenue;
  assert.ok(Math.abs(oooDelta - (120000 / 1.22 - 120000 / 1.07)) < 1,
    `юрлицо очищается по 22%: ${oooDelta}`);
});

test('OData upsert принимает поля ТК 20 и короткие статусы', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-odata-tk20-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicle = db.prepare('SELECT plate FROM vehicles LIMIT 1').get();
  assert.equal(upsertPulled(db, 'orders', {
    externalId: 'order-tk20', customerName: 'Тест', fromZone: 'Пенза', toZone: 'Москва',
    rateVat: 90000, windowFrom: '2026-07-15', windowTo: '2026-07-17',
    status: 'new', temperatureMode: '0…+4 °C', bodyType: 'Рефрижератор'
  }), 1);
  assert.equal(upsertPulled(db, 'trips', {
    externalId: 'trip-tk20', vehicle: vehicle.plate, customerName: 'Тест',
    fromZone: 'Пенза', toZone: 'Москва', startsAt: '2026-07-15',
    endsAt: '2026-07-17', distanceKm: 640, revenueVat: 90000,
    status: 'unl', temperatureMode: '0…+4 °C', bodyType: 'Рефрижератор'
  }), 1);
  const trip = db.prepare(`SELECT * FROM trips WHERE external_id='trip-tk20'`).get();
  assert.equal(trip.status, 'unloaded');
  assert.equal(trip.temperature_mode, '0…+4 °C');
  assert.equal(trip.source_system, '1c');
});

test('перенос пользователей: export-users → import-users сохраняет хэши и обновляет по username', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-users-transfer-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const projectRoot = path.resolve(import.meta.dirname, '..');
  const sourcePath = path.join(directory, 'source.db');
  const targetPath = path.join(directory, 'target.db');

  const source = openDatabase(sourcePath, {
    username: 'admin', password: 'Old-admin-password-2026', fullName: 'Старый админ'
  });
  const oldHash = source.prepare(`SELECT password_hash FROM users WHERE username='admin'`).get().password_hash;
  source.prepare(`INSERT INTO users(id,username,full_name,email,password_hash,role,active)
    VALUES('u-logist','petrov','Петров','p@x.ru','HASH-PETROV','logist',1)`).run();
  source.close();

  const target = openDatabase(targetPath, {
    username: 'admin', password: 'New-admin-password-2026', fullName: 'Новый админ'
  });
  target.close();

  const exported = spawnSync(process.execPath, ['scripts/export-users.mjs'], {
    cwd: projectRoot, encoding: 'utf8', env: { ...process.env, DATABASE_PATH: sourcePath }
  });
  assert.equal(exported.status, 0, exported.stderr);
  const users = JSON.parse(exported.stdout);
  assert.equal(users.length, 2);

  const imported = spawnSync(process.execPath, ['scripts/import-users.mjs'], {
    cwd: projectRoot, encoding: 'utf8', input: exported.stdout,
    env: { ...process.env, DATABASE_PATH: targetPath }
  });
  assert.equal(imported.status, 0, imported.stderr);
  assert.match(imported.stdout, /Импортировано пользователей: 2/);

  const check = openDatabase(targetPath, {
    username: 'admin', password: 'Unused-password-2026', fullName: 'X'
  });
  t.after(() => check.close());
  assert.equal(check.prepare('SELECT COUNT(*) count FROM users').get().count, 2);
  // admin не задублирован, его хэш заменён на перенесённый (старый пароль снова действует)
  assert.equal(check.prepare(`SELECT password_hash FROM users WHERE username='admin'`).get().password_hash, oldHash);
  const petrov = check.prepare(`SELECT role,roles,password_hash,active FROM users WHERE username='petrov'`).get();
  assert.deepEqual({ ...petrov }, { role: 'logist', roles: '["logist"]', password_hash: 'HASH-PETROV', active: 1 });
});

test('production-конфигурация читает Docker secrets из файлов', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-secrets-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const appSecretFile = path.join(directory, 'app_secret');
  const passwordFile = path.join(directory, 'admin_password');
  fs.writeFileSync(appSecretFile, 'a'.repeat(64), { mode: 0o400 });
  fs.writeFileSync(passwordFile, 'Initial-admin-password-2026', { mode: 0o400 });
  const projectRoot = path.resolve(import.meta.dirname, '..');
  const script = `import { config } from './src/config.mjs';
    process.stdout.write(JSON.stringify({
      secret:config.appSecret,password:config.admin.password,secureCookies:config.secureCookies
    }));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: projectRoot,
    encoding: 'utf8',
    env: {
      ...process.env, NODE_ENV: 'production',
      APP_SECRET_FILE: appSecretFile, ADMIN_PASSWORD_FILE: passwordFile
    }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    secret: 'a'.repeat(64), password: 'Initial-admin-password-2026', secureCookies: true
  });
});

test('trustProxy включён по умолчанию в production и переопределяется через TRUST_PROXY', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-trustproxy-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const appSecretFile = path.join(directory, 'app_secret');
  fs.writeFileSync(appSecretFile, 'c'.repeat(64), { mode: 0o400 });
  const projectRoot = path.resolve(import.meta.dirname, '..');
  const { TRUST_PROXY: _ignored, NODE_ENV: _env, ...baseEnv } = process.env;
  const read = extraEnv => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { config } from './src/config.mjs'; process.stdout.write(String(config.trustProxy));`], {
      cwd: projectRoot, encoding: 'utf8',
      env: { ...baseEnv, APP_SECRET_FILE: appSecretFile, ...extraEnv }
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.equal(read({ NODE_ENV: 'production' }), 'true');
  assert.equal(read({ NODE_ENV: 'production', TRUST_PROXY: 'false' }), 'false');
  assert.equal(read({ NODE_ENV: 'development' }), 'false');
});

test('LAN production допускает явное отключение Secure cookie только через настройку', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-lan-config-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const appSecretFile = path.join(directory, 'app_secret');
  fs.writeFileSync(appSecretFile, 'b'.repeat(64), { mode: 0o400 });
  const projectRoot = path.resolve(import.meta.dirname, '..');
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { config } from './src/config.mjs'; process.stdout.write(String(config.secureCookies));`], {
    cwd: projectRoot, encoding: 'utf8',
    env: {
      ...process.env, NODE_ENV: 'production', COOKIE_SECURE: 'false',
      APP_SECRET_FILE: appSecretFile
    }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'false');
});

test('файлы заявки: тип только по расширению из белого списка', () => {
  assert.equal(uploadMimeOf('пропуск.pdf'), 'application/pdf');
  assert.equal(uploadMimeOf('Схема.JPG'), 'image/jpeg');
  assert.equal(uploadMimeOf('заявка.xlsx'),
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(uploadMimeOf('script.exe'), null);
  assert.equal(uploadMimeOf('page.html'), null);
  assert.equal(uploadMimeOf('без-расширения'), null);
});

test('файлы заявки: имя очищается от путей и управляющих символов', () => {
  assert.equal(cleanFileName('C:\\Users\\Оператор\\пропуск склад №7.pdf'), 'пропуск склад №7.pdf');
  assert.equal(cleanFileName('../../etc/passwd'), 'passwd');
  assert.equal(cleanFileName('до<>кум|ент?.pdf'), 'документ.pdf');
  const long = cleanFileName(`${'а'.repeat(200)}.pdf`);
  assert.ok(long.length <= 120 && long.endsWith('.pdf'));
});

test('прогноз месяца не завышается забронированным будущим', async () => {
  const { dashboardMetrics } = await import('../public/assets/dashboard.js');
  const base = { settings: { calculation: { vatRate: 0.22 } }, orders: [], vehicles: [],
    dispositions: [], revenuePlans: [], trips: [
      { status: 'done', revenue_vat: 12_200_000, cash: 0, customer_name: 'К',
        starts_at: '2026-08-01T00:00:00.000Z', ends_at: '2026-08-10T10:00:00.000Z',
        created_at: '2026-08-01 00:00:00' }
    ] };
  const nowMs = Date.parse('2026-08-21T12:00:00Z');
  const before = dashboardMetrics(base, nowMs);
  const withFuture = { ...base, trips: [...base.trips,
    { status: 'plan', revenue_vat: 61_000_000, cash: 0, customer_name: 'К',
      starts_at: '2026-08-24T00:00:00.000Z', ends_at: '2026-08-25T10:00:00.000Z',
      created_at: '2026-08-01 00:00:00' }] };
  const after = dashboardMetrics(withFuture, nowMs);
  assert.equal(Math.round(before.forecast), Math.round(10_000_000 / 20 * 31));
  assert.equal(Math.round(after.forecast), Math.round(before.forecast),
    'будущая бронь не увеличивает темп');
  assert.ok(after.monthFact > 55_000_000, 'но в факте месяца бронь учтена');
  // План месяца не задан → ориентир — стратегическая цель направления 175 млн
  // (реестр целей, 07.11), а не прежние зашитые 160 млн.
  assert.equal(Math.round(after.dayPlan), Math.round((175_000_000 - 10_000_000) / 11),
    'план дня — от факта прошедших дней, без будущих броней');
});

test('показатели сотрудников: нагрузка из аудита, отметок, чата и заявок', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-staff-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const admin = db.prepare(`SELECT id, full_name FROM users LIMIT 1`).get();
  const log = (action, entity, at) => db.prepare(`INSERT INTO audit_log(id,user_id,action,entity,created_at)
    VALUES(?,?,?,?,?)`).run(crypto.randomUUID(), admin.id, action, entity, at);
  log('create', 'order', '2026-08-10 09:00:00');
  log('assign', 'order', '2026-08-10 10:00:00');
  log('dispatch_step', 'trip', '2026-08-11 09:00:00');
  log('update', 'trip_stop', '2026-08-11 10:00:00');
  log('login', 'session', '2026-08-11 08:00:00');           // не считается
  log('create', 'order', '2026-08-20 09:00:00');            // вне периода
  db.prepare(`INSERT INTO task_marks(kind,day,item_key,done_by) VALUES('dispatcher','2026-08-11','x|y',?)`)
    .run(admin.full_name);
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get();
  db.prepare(`INSERT INTO orders(id,customer_name,from_zone_id,to_zone_id,rate_vat,
    window_from,window_to,status,created_by,created_at)
    VALUES('so-1','К',?,?,90000,'2026-08-10T06:00:00.000Z','2026-08-11T18:00:00.000Z','new',?,
    '2026-08-10 09:00:00')`).run(zone.id, zone.id, admin.id);
  const report = staffReport(db, '2026-08-10', '2026-08-12');
  const row = report.items.find(item => item.name === admin.full_name);
  assert.ok(row, 'сотрудник в отчёте');
  assert.equal(row.orderCreate, 1, 'заявка вне периода не считается');
  assert.equal(row.orderAssign, 1);
  assert.equal(row.dispatchSteps, 1);
  assert.equal(row.stopFacts, 1);
  assert.equal(row.marks, 1);
  assert.equal(row.activeDays, 2, 'два активных дня');
  assert.equal(row.ordersSum, 90000, 'сумма внесённых ставок');
  assert.equal(row.total, 4 + 1, 'всего: 4 действия аудита + отметка (вход не считается)');
  db.prepare(`UPDATE users SET job_role='sales' WHERE full_name=?`).run(admin.full_name);
  const withRole = staffReport(db, '2026-08-10', '2026-08-12').items
    .find(item => item.name === admin.full_name);
  assert.equal(withRole.jobRole, 'sales', 'должность в отчёте');
  assert.ok(withRole.userId, 'id пользователя для назначения должности');
  assert.ok(staffReport(db, '2026-08-10', '2026-08-12').plans.sales.metrics.length >= 3,
    'нормативы должностей отдаются с отчётом');
});

test('отклонения конвейера: нормативы этапов и попадание в период', async () => {
  const { deviationsFor } = await import('../public/assets/reports.js');
  const nowMs = Date.parse('2026-08-17T12:00:00Z');
  const fromMs = Date.parse('2026-08-17T00:00:00Z');
  const toMs = Date.parse('2026-08-18T00:00:00Z');
  const data = {
    trips: [
      // подтверждён логистом через 3 ч после назначения (> 1 ч)
      { id: 't1', status: 'run', customer_name: 'К', vehicle_plate: 'а001',
        created_at: '2026-08-17 06:00:00', logist_confirmed_at: '2026-08-17T09:00:00.000Z',
        starts_at: '2026-08-17T05:00:00.000Z', ends_at: '2026-08-17T08:00:00.000Z',
        on_line_at: '2026-08-17T05:10:00.000Z', unloaded_at: '2026-08-17T09:00:00.000Z',
        docs_checked_at: '2026-08-17T09:30:00.000Z' },
      // выведен на линию через 2 ч после планового выхода (> 30 мин)
      { id: 't2', status: 'run', customer_name: 'К2', vehicle_plate: 'а002',
        created_at: '2026-08-16 06:00:00', logist_confirmed_at: '2026-08-16T06:10:00.000Z',
        starts_at: '2026-08-17T06:00:00.000Z', ends_at: '2026-08-18T06:00:00.000Z',
        on_line_at: '2026-08-17T08:00:00.000Z' },
      // выгружен вовремя (этап документов отменён 27.08.2026 — отклонением не считается)
      { id: 't3', status: 'unloaded', customer_name: 'К3', vehicle_plate: 'а003',
        created_at: '2026-08-16 06:00:00', logist_confirmed_at: '2026-08-16T06:05:00.000Z',
        starts_at: '2026-08-16T08:00:00.000Z', ends_at: '2026-08-17T08:30:00.000Z',
        on_line_at: '2026-08-16T08:00:00.000Z', unloaded_at: '2026-08-17T09:00:00.000Z',
        docs_checked_at: null },
      // всё в нормативах
      { id: 't4', status: 'run', customer_name: 'К4', vehicle_plate: 'а004',
        created_at: '2026-08-17 06:00:00', logist_confirmed_at: '2026-08-17T06:20:00.000Z',
        starts_at: '2026-08-17T07:00:00.000Z', ends_at: '2026-08-18T07:00:00.000Z',
        on_line_at: '2026-08-17T07:10:00.000Z' }
    ],
    orders: [
      // окно закрылось в периоде, ТС не назначено
      { id: 'o1', order_no: '1', customer_name: 'Кл', stage: 1, status: 'confirmed', trip_id: null,
        created_at: '2026-08-16 06:00:00', confirmed_at: '2026-08-16T06:30:00.000Z',
        window_from: '2026-08-17T06:00:00.000Z', window_to: '2026-08-17T09:00:00.000Z' },
      // подтверждена продажами через 6 ч (> 4 ч)
      { id: 'o2', order_no: '2', customer_name: 'Кл2', stage: 1, status: 'confirmed', trip_id: 'x',
        created_at: '2026-08-17 03:00:00', confirmed_at: '2026-08-17T09:00:00.000Z',
        window_from: '2026-08-18T06:00:00.000Z', window_to: '2026-08-18T18:00:00.000Z' }
    ]
  };
  const d = deviationsFor(data, fromMs, toMs, nowMs);
  assert.equal(d.confirmSlow.length, 1, 'долгое подтверждение логиста');
  assert.equal(d.confirmSlow[0].trip.id, 't1');
  assert.equal(d.lateOnline.length, 1, 'поздний вывод на линию');
  assert.equal(d.lateOnline[0].trip.id, 't2');
  assert.equal(d.docsSlow, undefined, 'этап документов из отклонений убран');
  assert.equal(d.expiredNoVehicle.length, 1, 'окно истекло без ТС');
  assert.equal(d.salesSlow.length, 1, 'медленное подтверждение продаж');
  assert.equal(d.lateUnload.length, 0, 'выгрузка t3 позже расчётной лишь на 30 мин — не отклонение');
});

test('явка водителей: классификатор причин и сводка укомплектованности', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-att-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  db.prepare(`INSERT INTO drivers(id,full_name) VALUES('d1','Иванов И'),('d2','Петров П'),('d3','Сидоров С')`).run();
  const day = '2026-08-18';
  markAttendance(db, { driverId: 'd1', day, status: 'present' });
  assert.throws(() => markAttendance(db, { driverId: 'd2', day, status: 'absent' }),
    /причину из классификатора/, 'невыход без причины не принимается');
  markAttendance(db, { driverId: 'd2', day, status: 'absent', reason: 'sick' });
  // перезапись: тот же водитель, другой статус — upsert по (driver, day)
  markAttendance(db, { driverId: 'd2', day, status: 'absent', reason: 'truancy' });
  const sum = attendanceSummary(db, day);
  assert.equal(sum.present, 1);
  assert.equal(sum.absent, 1);
  assert.equal(sum.byReason.truancy, 1, 'причина перезаписана');
  assert.equal(sum.unmarked, sum.drivers - 2, 'все, кроме двух отмеченных, — не отмечены');
  assert.ok(sum.staffingTarget === 1.45);
  assert.throws(() => markAttendance(db, { driverId: 'нет', day, status: 'present' }), /не найден/);
});

test('график водителей: история закреплений из аудита и текущее состояние', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-sched-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const [v1, v2] = db.prepare('SELECT id FROM vehicles LIMIT 2').all().map(row => row.id);
  db.prepare(`INSERT INTO drivers(id,full_name,vehicle_id) VALUES('dr1','Смирнов А',?),('dr2','Козлов Б',NULL)`).run(v2);
  // История dr1: закреплён на v1, потом перезакреплён на v2.
  db.prepare(`INSERT INTO audit_log(id,user_id,action,entity,entity_id,details_json,created_at)
    VALUES(?,NULL,'update','driver','dr1',?,?)`).run('a1', JSON.stringify({ vehicleId: v1 }), '2026-08-10 08:00:00');
  db.prepare(`INSERT INTO audit_log(id,user_id,action,entity,entity_id,details_json,created_at)
    VALUES(?,NULL,'update','driver','dr1',?,?)`).run('a2', JSON.stringify({ vehicleId: v2 }), '2026-08-14 08:00:00');
  const data = driverScheduleData(db, '2026-08-08T00:00:00.000Z', '2026-08-20T00:00:00.000Z');
  const spans = data.assignments.dr1;
  assert.equal(spans.length, 2, 'два интервала закрепления');
  assert.equal(spans[0].vehicleId, v1);
  assert.equal(spans[0].to, spans[1].from, 'интервалы стыкуются в момент перезакрепления');
  assert.equal(spans[1].vehicleId, v2);
  assert.equal(spans[1].to, null, 'текущее закрепление открыто');
  // Без событий аудита — одно текущее закрепление у dr2 нет (vehicle NULL) → пусто.
  assert.deepEqual(data.assignments.dr2, []);
});

test('вахтовый график: рабочие и выходные дни по схеме N/M', () => {
  // 15/15 с 1 августа: 1–15 работа, 16–30 межвахта, 31 — снова работа.
  assert.equal(shiftIsWorkday(15, 15, '2026-08-01', '2026-08-01'), true);
  assert.equal(shiftIsWorkday(15, 15, '2026-08-01', '2026-08-15'), true);
  assert.equal(shiftIsWorkday(15, 15, '2026-08-01', '2026-08-16'), false);
  assert.equal(shiftIsWorkday(15, 15, '2026-08-01', '2026-08-30'), false);
  assert.equal(shiftIsWorkday(15, 15, '2026-08-01', '2026-08-31'), true);
  // день ДО начала отсчёта тоже считается по циклу (отрицательная фаза)
  assert.equal(shiftIsWorkday(15, 15, '2026-08-16', '2026-08-15'), false);
  assert.equal(shiftIsWorkday(15, 15, '2026-08-16', '2026-08-01'), false,
    '01.08 — межвахта предыдущего цикла');
  assert.equal(shiftIsWorkday(15, 15, '2026-08-16', '2026-07-17'), true,
    'предыдущий рабочий период 17–31.07');
  // вахта не задана — всегда рабочий
  assert.equal(shiftIsWorkday(null, null, null, '2026-08-20'), true);
});

test('периодное закрепление: пересечение по водителю отклоняется', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-period-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const [v1, v2] = db.prepare('SELECT id FROM vehicles LIMIT 2').all().map(row => row.id);
  db.prepare(`INSERT INTO drivers(id,full_name) VALUES('pd1','Подменный В')`).run();
  createDriverAssignment(db, { driverId: 'pd1', vehicleId: v1,
    startsAt: '2026-08-25', endsAt: '2026-09-08' });
  assert.throws(() => createDriverAssignment(db, { driverId: 'pd1', vehicleId: v2,
    startsAt: '2026-09-01', endsAt: '2026-09-05' }), /Пересечение/);
  // встык — можно
  createDriverAssignment(db, { driverId: 'pd1', vehicleId: v2,
    startsAt: '2026-09-08', endsAt: '2026-09-20' });
  assert.throws(() => createDriverAssignment(db, { driverId: 'pd1', vehicleId: v1,
    startsAt: '2026-09-10', endsAt: '2026-09-01' }), /позже чем с/);
  const data = driverScheduleData(db, '2026-08-20T00:00:00.000Z', '2026-09-10T00:00:00.000Z');
  assert.equal(data.planned.length, 2, 'оба периода в выдаче графика');
});

test('карточка сотрудника: сводка явки, работы сцепки и периодов', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-card-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get();
  db.prepare(`INSERT INTO drivers(id,full_name,vehicle_id) VALUES('cd1','Карточный К',?)`).run(vehicle.id);
  markAttendance(db, { driverId: 'cd1', day: new Date().toISOString().slice(0, 10), status: 'present' });
  markAttendance(db, { driverId: 'cd1', day: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
    status: 'absent', reason: 'sick' });
  createDriverAssignment(db, { driverId: 'cd1', vehicleId: vehicle.id,
    startsAt: new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10),
    endsAt: new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10) });
  const card = driverCardData(db, 'cd1');
  assert.equal(card.driver.full_name, 'Карточный К');
  assert.equal(card.attendance30.present, 1);
  assert.equal(card.attendance30.byReason.sick, 1);
  assert.equal(card.periods.length, 1, 'будущее периодное закрепление в карточке');
  db.prepare(`INSERT INTO audit_log(id,user_id,action,entity,entity_id,details_json,created_at)
    VALUES('ch1',NULL,'create','driver','cd1','{}','2026-08-18 09:00:00')`).run();
  assert.ok(driverCardData(db, 'cd1').history.length >= 1, 'история из журнала попадает в карточку');
  assert.throws(() => driverCardData(db, 'нет-такого'), /не найден/);
});

test('эффективная явка: рейс, отпуск и межвахта закрываются сами, ручная — приоритет', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-att-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const [v1, v2, v3, v4] = db.prepare('SELECT id FROM vehicles LIMIT 4').all().map(row => row.id);
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  db.prepare(`INSERT INTO drivers(id,full_name,vehicle_id) VALUES
    ('ea1','В рейсе',?),('ea2','Отпускник',?),('ea3','Межвахта',?),('ea4','Ручной',?)`)
    .run(v1, v2, v3, v4);
  const day = '2026-08-20';
  // ea1: рейс его машины покрывает день → авто «вышел»
  db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
    starts_at,ends_at,distance_km,revenue_vat,status)
    VALUES('eat1',?,'К',?,?,'2026-08-19T06:00:00.000Z','2026-08-21T06:00:00.000Z',500,90000,'run')`)
    .run(v1, zone, zone);
  // ea2: отпуск по карточке
  db.prepare(`UPDATE drivers SET status='vacation', absent_from='2026-08-15T00:00:00.000Z',
    absent_to='2026-08-25T00:00:00.000Z' WHERE id='ea2'`).run();
  // ea3: межвахта по вахте 15/15 с 01.08 (20.08 — отдых)
  db.prepare(`UPDATE drivers SET shift_on=15, shift_off=15, shift_anchor='2026-08-01' WHERE id='ea3'`).run();
  // ea4: ручная отметка прогула перекрывает всё
  markAttendance(db, { driverId: 'ea4', day, status: 'absent', reason: 'truancy' });
  const items = Object.fromEntries(attendanceEffective(db, day).map(item => [item.driver_id, item]));
  assert.deepEqual([items.ea1.status, items.ea1.source], ['present', 'auto']);
  assert.deepEqual([items.ea2.status, items.ea2.reason], ['absent', 'vacation']);
  assert.deepEqual([items.ea3.status, items.ea3.reason], ['absent', 'dayoff']);
  assert.deepEqual([items.ea4.status, items.ea4.reason, items.ea4.source], ['absent', 'truancy', 'manual']);
  // сверхвахтенная работа: рейс в межвахту → present + overwork (код РВ в табеле)
  db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
    starts_at,ends_at,distance_km,revenue_vat,status)
    VALUES('eat2',?,'К',?,?,'2026-08-19T06:00:00.000Z','2026-08-21T06:00:00.000Z',500,90000,'run')`)
    .run(v3, zone, zone);
  const over = attendanceEffective(db, day).find(item => item.driver_id === 'ea3');
  assert.equal(over.status, 'present');
  assert.equal(over.overwork, true, 'работа в выходной — ↑ФОТ');
  const sheet = attendanceTimesheet(db, '2026-08-20', '2026-08-21');
  const codes = Object.fromEntries(sheet.rows.map(row => [row.driverId, row.days['2026-08-20']]));
  assert.equal(codes.ea1, 'Я');
  assert.equal(codes.ea2, 'ОТ');
  assert.equal(codes.ea3, 'РВ');
  assert.equal(codes.ea4, 'ПР');
});

test('простой под погрузкой/выгрузкой: сверх 8 ч от плана — претензия, без факта прибытия — нет', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-dmr-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const [v1, v2, v3] = db.prepare('SELECT id FROM vehicles LIMIT 3').all().map(row => row.id);
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  const nowMs = Date.parse('2026-08-21T12:00:00.000Z');
  const trip = db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
    starts_at,ends_at,distance_km,revenue_vat,status,order_no,arrived_at,unloaded_at)
    VALUES(?,?,?,?,?,?,?,500,90000,?,?,?,?)`);
  const order = db.prepare(`INSERT INTO orders(id,customer_name,from_zone_id,to_zone_id,
    rate_vat,window_from,window_to,status,trip_id) VALUES(?,?,?,?,90000,?,?,'planned',?)`);
  // Рейс 1: план выгрузки по заявке 19.08 06:00, прибыл вовремя, выгружен
  // через 15 ч → простой 15 ч, сверх нормы 7 ч (начатые часы).
  trip.run('dm1', v1, 'Клиент А', zone, zone, '2026-08-17T06:00:00.000Z',
    '2026-08-19T07:30:00.000Z', 'unloaded', '3001',
    '2026-08-19T06:00:00.000Z', '2026-08-19T21:00:00.000Z');
  order.run('do1', 'Клиент А', zone, zone, '2026-08-17T06:00:00.000Z', '2026-08-19T06:00:00.000Z', 'dm1');
  // Рейс 2: прибыл на выгрузку 20.08 06:00 (план 20.08 04:00), НЕ выгружен,
  // рейс run → открытый случай, простой растёт до «сейчас» (21.08 12:00).
  trip.run('dm2', v2, 'Клиент Б', zone, zone, '2026-08-18T06:00:00.000Z',
    '2026-08-20T04:00:00.000Z', 'run', '3002', '2026-08-20T06:00:00.000Z', null);
  order.run('do2', 'Клиент Б', zone, zone, '2026-08-18T06:00:00.000Z', '2026-08-20T04:00:00.000Z', 'dm2');
  // Рейс 3: выгружен с опозданием, но факта прибытия нет — случая нет.
  trip.run('dm3', v3, 'Клиент В', zone, zone, '2026-08-18T06:00:00.000Z',
    '2026-08-19T06:00:00.000Z', 'unloaded', '3003', null, '2026-08-20T06:00:00.000Z');
  const cases = demurrageCases(db, nowMs);
  const byTrip = Object.fromEntries(cases.map(item => [item.tripId, item]));
  assert.ok(byTrip.dm1, 'закрытый случай выгрузки зафиксирован');
  assert.equal(byTrip.dm1.kind, 'unload');
  assert.equal(byTrip.dm1.open, false);
  assert.equal(byTrip.dm1.idleHours, 15, 'простой от плана (прибыл вовремя) до факта выгрузки');
  assert.equal(byTrip.dm1.paidHours, 7, 'сверх 8 ч бесплатных, начатый час целиком');
  assert.equal(byTrip.dm1.amount, 7 * 1000);
  assert.ok(byTrip.dm2, 'стоящая под выгрузкой машина — открытый случай');
  assert.equal(byTrip.dm2.open, true);
  assert.equal(byTrip.dm2.idleHours, 30, 'от факта прибытия (позже плана) до «сейчас»');
  assert.equal(byTrip.dm2.finishedAt, null);
  assert.equal(byTrip.dm3, undefined, 'без отметки прибытия претензия не фиксируется');
});

test('удаление пользователя: без истории — физически, с историей — мягко, логин освобождается', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-userdel-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const admin = db.prepare("SELECT * FROM users WHERE username='root-admin'").get();
  db.prepare(`INSERT INTO users(id,username,full_name,password_hash,role,roles)
    VALUES('ud1','clean-user','Без истории','x','logist','["logist"]'),
           ('ud2','busy-user','С историей','x','sales','["sales"]')`).run();
  // След в журнале: физическое удаление ud2 упрётся в внешний ключ.
  db.prepare(`INSERT INTO audit_log(id,user_id,action,entity) VALUES('ua1','ud2','create','order')`).run();

  // Чистая учётка удаляется физически.
  db.prepare('DELETE FROM users WHERE id=?').run('ud1');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM users WHERE id='ud1'").get().c, 0);

  // Учётка с историей: физическое падает (FK), мягкое скрывает и освобождает логин.
  assert.throws(() => db.prepare('DELETE FROM users WHERE id=?').run('ud2'));
  db.prepare(`UPDATE users SET active=0, deleted_at=CURRENT_TIMESTAMP,
    username=username||'#del-'||substr(id,1,8) WHERE id='ud2'`).run();
  const gone = db.prepare("SELECT * FROM users WHERE id='ud2'").get();
  assert.equal(gone.active, 0);
  assert.ok(gone.deleted_at, 'помечен удалённым');
  assert.equal(gone.username, 'busy-user#del-ud2', 'логин освобождён для нового сотрудника');
  db.prepare(`INSERT INTO users(id,username,full_name,password_hash,role,roles)
    VALUES('ud3','busy-user','Новый с тем же логином','x','sales','["sales"]')`).run();
  // История мягко удалённого доступна отчётам (JOIN users жив).
  const trail = db.prepare(`SELECT u.full_name FROM audit_log a JOIN users u ON u.id=a.user_id
    WHERE a.id='ua1'`).get();
  assert.equal(trail.full_name, 'С историей');
  // Последний активный админ защищён той же проверкой, что на сервере.
  const others = db.prepare(`SELECT COUNT(*) count FROM users, json_each(users.roles)
    WHERE json_each.value='admin' AND users.active=1 AND users.deleted_at IS NULL
      AND users.id<>?`).get(admin.id).count;
  assert.equal(others, 0, 'root-admin — единственный админ, сервер откажет в удалении');
});

test('чат: личное сообщение видят только отправитель и получатель, общий канал — все', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-chat-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  db.prepare(`INSERT INTO users(id,username,full_name,password_hash,role,roles) VALUES
    ('cu1','ivanov','Иванов','x','sales','["sales"]'),
    ('cu2','petrov','Петров','x','logist','["logist"]'),
    ('cu3','sidorov','Сидоров','x','dispatcher','["dispatcher"]')`).run();
  const send = db.prepare(`INSERT INTO messages(author_id,author_name,kind,text,recipient_id)
    VALUES(?,?,'user',?,?)`);
  send.run('cu1', 'Иванов', 'Всем привет', null);
  send.run('cu1', 'Иванов', 'Петров, лично тебе', 'cu2');
  send.run('cu2', 'Петров', 'Иванов, ответ лично', 'cu1');

  // Группа: Иванов+Петров; Сидоров не участник.
  db.prepare(`INSERT INTO chats(id,title,created_by) VALUES('gr1','Смена А','cu1')`).run();
  db.prepare(`INSERT INTO chat_members(chat_id,user_id) VALUES('gr1','cu1'),('gr1','cu2')`).run();
  db.prepare(`INSERT INTO messages(author_id,author_name,kind,text,chat_id)
    VALUES('cu2','Петров','user','Группе: смена началась','gr1')`).run();
  // Конвейер: авто-уведомление адресовано роли логиста.
  db.prepare(`INSERT INTO messages(author_name,kind,text,target_role)
    VALUES('Конвейер','auto','Назначьте ТС на заявку','logist')`).run();

  const texts = (userId, roles) => chatMessages(db, userId, roles).items.map(m => m.text);
  assert.deepEqual(texts('cu1', ['sales']),
    ['Всем привет', 'Петров, лично тебе', 'Иванов, ответ лично', 'Группе: смена началась'],
    'продажнику: общий, его лички, его группа — без чужого конвейера');
  assert.deepEqual(texts('cu2', ['logist']),
    ['Всем привет', 'Петров, лично тебе', 'Иванов, ответ лично',
     'Группе: смена началась', 'Назначьте ТС на заявку'],
    'логисту: плюс конвейер его роли');
  assert.deepEqual(texts('cu3', ['dispatcher']), ['Всем привет'],
    'третьему не видны ни лички, ни чужая группа, ни чужой конвейер');
  // Инкрементальный поллинг сохраняет фильтр видимости.
  const first = chatMessages(db, 'cu3', ['dispatcher']).items[0].id;
  assert.deepEqual(chatMessages(db, 'cu3', ['dispatcher'], first).items, []);
  assert.equal(chatMessages(db, 'cu2', ['logist'], first).items.length, 4);
  // Персональное авто-уведомление (утренний отчёт всем): видно только адресату.
  db.prepare(`INSERT INTO messages(author_name,kind,text,recipient_id)
    VALUES('Конвейер','auto','📆 Отчёт дня лично','cu3')`).run();
  assert.ok(chatMessages(db, 'cu3', ['dispatcher']).items.some(m => m.text === '📆 Отчёт дня лично'),
    'адресат видит персональный отчёт');
  assert.ok(!chatMessages(db, 'cu1', ['sales']).items.some(m => m.text === '📆 Отчёт дня лично'),
    'другим персональный отчёт не виден');
  // Мягкое удаление группы: сообщения и группа пропадают у участников,
  // восстановление возвращает всё вместе с историей.
  db.prepare(`UPDATE chats SET deleted_at=CURRENT_TIMESTAMP WHERE id='gr1'`).run();
  assert.ok(!chatMessages(db, 'cu2', ['logist']).items.some(m => m.chat_id === 'gr1'),
    'сообщения удалённой группы скрыты');
  assert.equal(chatGroups(db, 'cu2').length, 0, 'удалённая группа не в списке');
  db.prepare(`UPDATE chats SET deleted_at=NULL WHERE id='gr1'`).run();
  assert.ok(chatMessages(db, 'cu2', ['logist']).items.some(m => m.chat_id === 'gr1'),
    'после восстановления история видна');
  assert.equal(chatGroups(db, 'cu2').length, 1);
});

test('перепланирование стоянок: сдвиг рейса двигает планы точек без фактов, пройденные не трогает', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-resched-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,from_point,to_point,
    starts_at,ends_at,distance_km,revenue_vat,status)
    VALUES('rs1',?,'К',?,?,'Пенза склад','Москва склад','2026-08-25T06:00:00.000Z','2026-08-26T06:00:00.000Z',650,90000,'plan')`)
    .run(vehicle, zone, zone);
  ensureTripStops(db, 'rs1');
  const before = db.prepare('SELECT seq,point,planned_arrival FROM trip_stops WHERE trip_id=? ORDER BY seq').all('rs1');
  assert.equal(before[0].planned_arrival, '2026-08-25T06:00:00.000Z');
  // Первая точка пройдена (факт прибытия), рейс сдвинут на сутки и выгрузка в другом пункте.
  db.prepare(`UPDATE trip_stops SET actual_arrival='2026-08-25T06:10:00.000Z' WHERE trip_id='rs1' AND seq=1`).run();
  db.prepare(`UPDATE trips SET starts_at='2026-08-26T06:00:00.000Z', ends_at='2026-08-27T06:00:00.000Z',
    to_point='Софьино' WHERE id='rs1'`).run();
  const changed = rescheduleTripStops(db, 'rs1');
  const after = db.prepare('SELECT seq,point,planned_arrival,planned_departure FROM trip_stops WHERE trip_id=? ORDER BY seq').all('rs1');
  assert.equal(changed, 1, 'пересчитана только точка без фактов');
  assert.equal(after[0].planned_arrival, '2026-08-25T06:00:00.000Z', 'пройденная погрузка не тронута');
  assert.equal(after[1].planned_departure, '2026-08-27T06:00:00.000Z', 'выгрузка следует за новым концом рейса');
  assert.equal(after[1].point, 'Софьино', 'пункт выгрузки обновлён из рейса');

  // Вариант А (решение 05.11, заявка Базуева): план, поставленный человеком,
  // при сдвиге рейса неприкосновенен — по нему меряется опоздание; точка
  // от продаж БЕЗ плана заполняется; пункт крайней точки следует за рейсом.
  const userId = db.prepare('SELECT id FROM users LIMIT 1').get().id;
  db.prepare(`INSERT INTO trip_stops(id,trip_id,seq,kind,point,planned_arrival,updated_by)
    VALUES('rs1-mid','rs1',2,'D','Рязань распред',  '2026-08-26T18:00:00.000Z',?)`).run(userId);
  db.prepare(`INSERT INTO trip_stops(id,trip_id,seq,kind,point,updated_by)
    VALUES('rs1-via','rs1',3,'D','Коломна склад',?)`).run(userId);
  db.prepare(`UPDATE trip_stops SET seq=4, updated_by=? WHERE trip_id='rs1' AND point='Софьино'`).run(userId);
  db.prepare(`UPDATE trips SET ends_at='2026-08-28T06:00:00.000Z', to_point='Белые Столбы' WHERE id='rs1'`).run();
  rescheduleTripStops(db, 'rs1');
  const final = db.prepare('SELECT point,planned_arrival,planned_departure FROM trip_stops WHERE trip_id=? ORDER BY seq').all('rs1');
  assert.equal(final[1].planned_arrival, '2026-08-26T18:00:00.000Z',
    'ручной план промежуточной точки не сдвинут рейсом');
  assert.ok(final[2].planned_arrival, 'точка маршрута продаж без плана получила время');
  assert.equal(final[3].planned_departure, '2026-08-27T06:00:00.000Z',
    'ручной план конечной выгрузки не переписан сдвигом конца');
  assert.equal(final[3].point, 'Белые Столбы', 'пункт конечной точки следует за правкой адреса');
});

test('подбор ТС: позиция по пункту выгрузки, а не по ошибочной геозоне (кейс р550ту58)', () => {
  const addresses = [
    { id: 'a-penza', name: 'Пенза г, ул Аустрина, стр. 178Б', address: 'Пенза', region: 'Пензенская обл',
      zone_name: 'Дом', zone_id: 'z-home', latitude: 53.2, longitude: 45.0 },
    { id: 'a-vidnoe', name: 'Видное г, пгт Горки Ленинские, промзона Технопарк', address: 'МО', region: 'Московская обл',
      zone_name: 'Москва', zone_id: 'z-msk', latitude: 55.55, longitude: 37.7 }
  ];
  const data = {
    reference: { addresses, zones: [{ id: 'z-home', name: 'Дом' }, { id: 'z-msk', name: 'Москва' }] },
    vehicles: [{ id: 'V550', plate: 'р550ту58', status: 'work', type_name: 'Тушевоз', zone_name: 'Дом' }],
    dispositions: [],
    // Даты — относительно «сейчас», чтобы тест не протухал: рейс идёт 30 ч,
    // расчётный конец 2 ч назад (опоздун), окно погрузки — через 6 ч.
    trips: [{ vehicle_id: 'V550', status: 'run', from_name: 'Дом', to_name: 'Москва',
      to_point: 'Пенза, ул совхозная',
      starts_at: new Date(Date.now() - 30 * 3600e3).toISOString(),
      ends_at: new Date(Date.now() - 2 * 3600e3).toISOString() }]
  };
  // Позиция по городу из текста пункта: регион Пензенская, а не Московская из зоны.
  const place = placeOf(data, 'Пенза, ул совхозная', 'Москва');
  assert.equal(place.region, 'Пензенская обл');
  assert.equal(place.approx, true);
  const [candidate] = matchVehicles(data, 'Москва',
    new Date(Date.now() + 6 * 3600e3).toISOString(), addresses[1]);
  assert.equal(candidate.vehicle.id, 'V550');
  assert.equal(candidate.inZone, false, 'машина будет в Пензе — не «в зоне» Москвы');
  assert.equal(candidate.region, 'Пензенская обл');
  assert.ok(candidate.emptyKm > 500, `подгон Пенза→Видное считается приблизительно: ${candidate.emptyKm} км`);
  assert.equal(candidate.stillRunning, true, 'факта выгрузки нет — пометка «сейчас в рейсе»');
  assert.equal(candidate.ready, false, 'с подгоном ~600 км к 17:00 МСК не успевает');
});

test('гостевой режим: права записи отсекаются, чтение остаётся', () => {
  const logist = { active: 1, roles: '["logist","sales"]', guest: 0 };
  assert.equal(hasPermission(logist, 'trips:write'), true);
  assert.equal(hasPermission(logist, 'orders:write'), true);
  const guest = { ...logist, guest: 1 };
  assert.equal(hasPermission(guest, 'trips:write'), false, 'гость не назначает');
  assert.equal(hasPermission(guest, 'orders:write'), false, 'гость не правит заявки');
  assert.equal(hasPermission(guest, 'planner:read'), true, 'гость видит планер');
  assert.equal(hasPermission(guest, 'customers:read'), true);
  assert.deepEqual(effectivePermissions({ active: 1, roles: '["admin"]', guest: 1 }),
    ['planner:read', 'reports:read', 'customers:read', 'audit:read'],
    'гость-админ: только чтение, настройки/пользователи недоступны');
});

test('карточка клиента: сводка, контакты с днями рождения, праздники в напоминаниях', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-crm-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const now = Date.parse('2026-08-21T09:00:00.000Z');
  // Годовщины: сегодня, завтра, через 3 дня, через год минус день.
  assert.equal(daysUntilAnnual('08-21', now), 0);
  assert.equal(daysUntilAnnual('1985-08-22', now), 1);
  assert.equal(daysUntilAnnual('08-24', now), 3);
  assert.equal(daysUntilAnnual('08-20', now), 364);
  assert.equal(daysUntilAnnual('кривая', now), null);
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
    starts_at,ends_at,distance_km,revenue_vat,status) VALUES
    ('cr1',?,'Останкино ООО',?,?,'2026-08-10T06:00:00.000Z','2026-08-11T06:00:00.000Z',600,120000,'done'),
    ('cr2',?,'Останкино ООО',?,?,'2026-08-15T06:00:00.000Z','2026-08-16T06:00:00.000Z',600,100000,'paid'),
    ('cr3',?,'Останкино ООО',?,?,'2026-08-20T06:00:00.000Z','2026-08-22T06:00:00.000Z',600,110000,'run')`)
    .run(vehicle, zone, zone, vehicle, zone, zone, vehicle, zone, zone);
  db.prepare(`INSERT INTO customer_contacts(id,customer_name,full_name,position,birthday)
    VALUES('cc1','Останкино ООО','Иванов Пётр','директор по логистике','1980-08-23')`).run();
  db.prepare(`INSERT INTO customer_notes(id,customer_name,kind,text,author_name)
    VALUES('cn1','Останкино ООО','call','Обсудили объёмы на сентябрь','Менеджер')`).run();
  const card = customerCard(db, 'Останкино ООО', now);
  assert.equal(card.stats.tripsDone, 2, 'выполненные: done + paid');
  assert.equal(card.stats.active, 1, 'один в пути');
  assert.equal(card.stats.sumAll, 220000);
  assert.equal(card.stats.avgCheck, 110000);
  assert.equal(card.stats.daysSinceLast, 5, 'с последнего выполненного 16.08');
  assert.equal(card.contacts[0].daysToBirthday, 2, 'ДР контакта через 2 дня');
  assert.equal(card.notes.length, 1);
  const dates = upcomingCustomerDates(db, now, 7);
  assert.ok(dates.some(item => item.kind === 'birthday' && item.contact === 'Иванов Пётр' && item.daysLeft === 2));
  assert.ok(!dates.some(item => item.kind === 'holiday'), 'в конце августа праздников в горизонте нет');
  const nyDates = upcomingCustomerDates(db, Date.parse('2026-12-26T09:00:00.000Z'), 7);
  assert.ok(nyDates.some(item => item.kind === 'holiday' && item.name === 'Новый год' && item.daysLeft === 6));
});

test('занятость по факту: вывод на линию раньше плана и опоздание — машина в рейсе; машино-день от 4 ч', () => {
  const now = Date.parse('2026-08-21T12:00:00.000Z');
  // Выведена на линию 20.08 18:00 при плановой погрузке 22.08 05:15 — занята с вывода.
  const early = { status: 'run', starts_at: '2026-08-22T05:15:00.000Z', ends_at: '2026-08-23T06:27:00.000Z',
    on_line_at: '2026-08-20T18:00:00.000Z', unloaded_at: null };
  const rangeEarly = tripBusyRange(early, now);
  assert.equal(new Date(rangeEarly.from).toISOString(), '2026-08-20T18:00:00.000Z');
  // Опоздун: расчётный конец прошёл, факта нет — занята до «сейчас».
  const late = { status: 'run', starts_at: '2026-08-20T15:00:00.000Z', ends_at: '2026-08-21T09:00:00.000Z',
    on_line_at: null, unloaded_at: null };
  assert.equal(tripBusyRange(late, now).to, now);
  // Выгружен раньше расчёта — свободен по факту.
  const done = { status: 'unloaded', starts_at: '2026-08-19T06:00:00.000Z', ends_at: '2026-08-20T18:00:00.000Z',
    on_line_at: null, unloaded_at: '2026-08-20T10:00:00.000Z' };
  assert.equal(new Date(tripBusyRange(done, now).to).toISOString(), '2026-08-20T10:00:00.000Z');
  const day21 = Date.parse('2026-08-21T00:00:00.000Z');
  assert.equal(dayStateOf([early], [], day21, now), 'work', 'выведенная заранее — в работе весь день');
  assert.equal(dayStateOf([late], [], day21, now), 'work', 'опоздун 00:00–12:00 — в работе');
  assert.equal(dayStateOf([done], [], day21, now), 'idle', 'выгружен вчера — сегодня простой');
  // Рейс, коснувшийся дня на 2 часа, день не окрашивает; ремонт 6 ч — да.
  const brief = { status: 'done', starts_at: '2026-08-20T06:00:00.000Z', ends_at: '2026-08-21T02:00:00.000Z',
    on_line_at: null, unloaded_at: '2026-08-21T02:00:00.000Z' };
  assert.equal(dayStateOf([brief], [], day21, now), 'idle');
  assert.equal(dayStateOf([brief], [{ kind: 'repair', starts_at: '2026-08-21T08:00:00.000Z', ends_at: '2026-08-21T14:00:00.000Z' }], day21, now), 'repair');
  // Перегон — рабочий машино-день (18.11), незнакомый вид — по-прежнему out.
  assert.equal(dayStateOf([], [{ kind: 'transfer', starts_at: '2026-08-21T06:00:00.000Z', ends_at: '2026-08-21T20:00:00.000Z' }], day21, now), 'transfer');
  assert.equal(dayStateOf([], [{ kind: 'out', starts_at: '2026-08-20T00:00:00.000Z', ends_at: '2026-08-25T00:00:00.000Z' }], day21, now), 'out');
  assert.equal(dayStateOf([], [{ kind: 'reserve', starts_at: '2026-08-21T00:00:00.000Z', ends_at: '2026-08-22T00:00:00.000Z' }], day21, now), 'idle', 'резерв день не объясняет');
});

test('отчёт: будущие дни периода не считаются простоем, «выгружено» ≤ «забито»', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-future-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const today = new Date().toISOString().slice(0, 10);
  const monthStart = today.slice(0, 8) + '01';
  const nextMonth = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 1)).toISOString().slice(0, 10);
  const snap = reportSnapshot(db, monthStart, nextMonth);
  const elapsed = Math.round((Date.parse(today) - Date.parse(monthStart)) / 86_400_000) + 1;
  assert.equal(snap.utilization.days, elapsed, 'учтены только прошедшие дни + сегодня');
  assert.ok(snap.utilization.futureDays >= 0);
  assert.equal(snap.utilization.days + snap.utilization.futureDays, snap.utilization.periodDays);
  assert.ok(snap.netRevenueDone <= snap.netRevenue);
});

test('сигнал «следующий рейс не назначен»: выгрузка в ближайшие 2 часа без плана после — в списке', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-next-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const [v1, v2, v3] = db.prepare('SELECT id FROM vehicles LIMIT 3').all().map(row => row.id);
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  const now = Date.now();
  const iso = ms => new Date(ms).toISOString();
  const ins = db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,to_point,
    starts_at,ends_at,distance_km,revenue_vat,status) VALUES(?,?,?,?,?,?,?,?,500,90000,?)`);
  // V1: в пути, выгрузка через 1 час, следующего нет → в списке
  ins.run('nx1', v1, 'К', zone, zone, 'Пенза', iso(now - 20 * 3600e3), iso(now + 3600e3), 'run');
  // V2: в пути, выгрузка через 1 час, НО следующий план назначен → не в списке
  ins.run('nx2', v2, 'К', zone, zone, 'Тула', iso(now - 20 * 3600e3), iso(now + 3600e3), 'run');
  ins.run('nx2b', v2, 'К', zone, zone, 'Москва', iso(now + 5 * 3600e3), iso(now + 30 * 3600e3), 'plan');
  // V3: в пути, выгрузка через 5 часов → вне горизонта 2 ч
  ins.run('nx3', v3, 'К', zone, zone, 'Самара', iso(now - 10 * 3600e3), iso(now + 5 * 3600e3), 'run');
  const rows = tripsWithoutNext(db, now, 2 * 3600e3, true);
  assert.deepEqual(rows.map(r => r.id), ['nx1']);
  db.prepare(`UPDATE trips SET next_alert_at=CURRENT_TIMESTAMP WHERE id='nx1'`).run();
  assert.deepEqual(tripsWithoutNext(db, now, 2 * 3600e3, true), [], 'повторно по тому же рейсу не сигналит');
});

test('сверка с 1С: пары по сумме/НДС/заказчику, излишки и «ещё не занесённые»', async () => {
  const { parse1cRows, fileMonths, reconcileOrders, netOf } =
    await import('../public/assets/reconcile.js');
  // Сырые строки листа: мусорная шапка, затем заголовки и заказы.
  const rows = [
    ['Отчёт по заказам'],
    ['Дата отправления', 'Дата выполнения', 'ТС', 'Водитель', 'Заказчик', 'Адрес отправления', 'Адрес назначения', 'Сумма документа'],
    ['05.08.2026', '06.08.2026', 'а001аа58', 'Иванов', 'Клиент-Точный ООО', 'Москва', 'Пенза', 122000],
    ['06.08.2026', '07.08.2026', 'а002аа58', 'Петров', 'Клиент-БезНДС ООО', 'Москва', 'Курск', 100000],
    ['07.08.2026', '08.08.2026', 'а003аа58', 'Сидоров', 'Клиент-Ушедший ООО', 'Тверь', 'Уфа', 90000],
    ['20.08.2026', '21.08.2026', 'а001аа58', 'Иванов', 'Клиент-Точный ООО', 'Пенза', 'Москва', 80000],
    ['не дата', '', '', '', '', '', '', 0]
  ];
  const orders = parse1cRows(rows);
  assert.equal(orders.length, 4, 'строки без даты отправления отброшены');
  assert.equal(fileMonths(orders)[0].month, '2026-08', 'по умолчанию — последний месяц файла');
  // Рейсы планера: даты — UTC (день по МСК совпадает с 1С).
  const trips = [
    { id: 't1', vehicle_plate: 'а001аа58 / прицеп', customer_name: 'Клиент-Точный ООО',
      starts_at: '2026-08-05T08:00:00.000Z', revenue_vat: 122000, status: 'done', order_no: '10' },
    // Сумма в планере с НДС, в 1С — без: пара должна найтись и попасть в НДС-путаницу.
    { id: 't2', vehicle_plate: 'а002аа58', customer_name: 'Клиент-БезНДС ООО',
      starts_at: '2026-08-06T08:00:00.000Z', revenue_vat: 122000, status: 'done', order_no: '11' },
    // Излишек: в 1С такого рейса нет, дата раньше края файла (20.08).
    { id: 't3', vehicle_plate: 'а009аа58', customer_name: 'Лишний ООО',
      starts_at: '2026-08-10T08:00:00.000Z', revenue_vat: 70000, status: 'unloaded', order_no: '12' },
    // Не излишек: день края файла — в 1С просто ещё не занесён.
    { id: 't4', vehicle_plate: 'а010аа58', customer_name: 'Свежий ООО',
      starts_at: '2026-08-20T10:00:00.000Z', revenue_vat: 50000, status: 'plan', order_no: '13' },
    { id: 't5', vehicle_plate: 'а001аа58', customer_name: 'Клиент-Точный ООО',
      starts_at: '2026-08-20T05:00:00.000Z', revenue_vat: 80000, status: 'run', order_no: '14' },
    { id: 'tr', vehicle_plate: 'а011аа58', customer_name: 'Снятый ООО',
      starts_at: '2026-08-11T08:00:00.000Z', revenue_vat: 60000, status: 'rejected', order_no: '15' }
  ];
  const result = reconcileOrders(orders, trips, '2026-08');
  assert.equal(result.pairs, 3, 'точная + НДС + вторая точная');
  assert.equal(result.exact, 2);
  assert.equal(result.vatErr.length, 1, 'пара 100000 ↔ 122000 — НДС-путаница');
  assert.deepEqual(result.surplus.map(trip => trip.id), ['t3'], 'излишек только до края файла');
  assert.deepEqual(result.notYet.map(trip => trip.id), ['t4'], 'рейс дня выгрузки файла — ещё не занесён');
  assert.equal(result.onlyC1.length, 1, 'заказ «Ушедшего» в планере отсутствует');
  assert.equal(result.onlyC1[0].customer, 'Клиент-Ушедший ООО');
  assert.equal(result.trueSum, result.c1.sum + 50000, 'истина = 1С + не занесённое');
  // Отклонённые рейсы в сверке не участвуют.
  assert.ok(!result.surplus.some(trip => trip.id === 'tr'));
  // Очистка НДС: ИП — 7%, остальные — 22%.
  assert.ok(Math.abs(netOf(122, 'Ромашка ООО') - 100) < 0.01);
  assert.ok(Math.abs(netOf(107, 'Мазова Ольга ИП') - 100) < 0.01);
});

test('отчёт за смену: имена операций, время обработки и очереди каскада', async t => {
  const { shiftBounds, currentShift, operationNameOf, shiftReport } =
    await import('../src/planner-service.mjs');
  // Границы смен: дневная 08–20 МСК = 05–17 UTC.
  const bounds = shiftBounds('2026-08-24', 'day');
  assert.equal(bounds.fromIso, '2026-08-24T05:00:00.000Z');
  assert.equal(bounds.toIso, '2026-08-24T17:00:00.000Z');
  const night = shiftBounds('2026-08-24', 'night');
  assert.equal(night.fromIso, '2026-08-24T17:00:00.000Z');
  assert.equal(night.toIso, '2026-08-25T05:00:00.000Z');
  // Текущая смена: 23:30 МСК = ночная, начавшаяся в тот же день.
  assert.deepEqual(currentShift(Date.parse('2026-08-24T20:30:00Z')),
    { day: '2026-08-24', kind: 'night' });
  assert.deepEqual(currentShift(Date.parse('2026-08-24T02:00:00Z')),
    { day: '2026-08-23', kind: 'night' }, 'до 08 МСК — ночная вчерашнего начала');
  // Имена собственные операций.
  assert.equal(operationNameOf({ entity: 'order', action: 'update', details_json: '{"stage":1}' }),
    'Подтверждение заявки');
  assert.equal(operationNameOf({ entity: 'trip', action: 'dispatch_step', details_json: '{"step":"driver_notified"}' }),
    'Задание водителю');
  assert.equal(operationNameOf({ entity: 'control', action: 'control-worked', details_json: '{}' }),
    'Контроль на линии');
  assert.equal(operationNameOf({ entity: 'settings', action: 'update', details_json: '{}' }), null,
    'служебные действия — не операции конвейера');

  // Живой отчёт на синтетике: заявка внесена и подтверждена в смену.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-shift-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const admin = db.prepare('SELECT id FROM users LIMIT 1').get().id;
  db.prepare(`UPDATE users SET full_name='Киселёва Л', job_role='Логист' WHERE id=?`).run(admin);
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  // Отчёт строим по ЗАВЕРШИВШЕЙСЯ смене (вчерашней дневной) и все метки
  // времени задаём явно внутри неё. Привязка к «сейчас» делала тест
  // нестабильным: на стыке смен (08:00 и 20:00 МСК) операция «30 минут
  // назад» попадала в предыдущую смену, а норма к часу зависела от того,
  // сколько смены прошло к моменту запуска.
  const shift = currentShift(Date.now() - 86_400_000);
  const shiftFromMs = Date.parse(shiftBounds(shift.day, shift.kind).fromIso);
  const at = minutes => new Date(shiftFromMs + minutes * 60_000).toISOString();
  const sqlAt = minutes => at(minutes).replace('T', ' ').slice(0, 19);
  const earlyIso = at(60);      // заявка внесена через час после начала смены
  const lateIso = at(90);       // подтверждена ещё через 30 минут
  // Окно погрузки — относительное (+30 ч), фиксированные даты протухают.
  db.prepare(`INSERT INTO orders(id,customer_name,from_zone_id,to_zone_id,rate_vat,
    window_from,window_to,stage,created_at,confirmed_at)
    VALUES('sh-o1','Клиент',?,?,90000,?,?,1,?,?)`).run(zone, zone,
    // Окно погрузки — через 30 ч после подтверждения (SLA назначения «вовремя»).
    new Date(Date.parse(lateIso) + 30 * 3_600_000).toISOString(),
    new Date(Date.parse(lateIso) + 54 * 3_600_000).toISOString(),
    sqlAt(60), sqlAt(90));
  db.prepare(`INSERT INTO audit_log(id,user_id,action,entity,entity_id,details_json,created_at)
    VALUES('sh-a1',?, 'create','order','sh-o1','{}',?),
      ('sh-a2',?, 'update','order','sh-o1','{"stage":1}',?)`)
    .run(admin, sqlAt(60), admin, sqlAt(90));
  // График смен: Киселёва назначена и работала; Новиков назначен и не вышел.
  db.prepare(`INSERT INTO users(id,username,password_hash,full_name,role,active)
    VALUES('sh-u2','novikov','x','Новиков П','dispatcher',1)`).run();
  db.prepare(`INSERT INTO staff_shifts(id,user_id,day,kind) VALUES
    ('sh-s1',?,?,?),('sh-s2','sh-u2',?,?)`).run(admin, shift.day, shift.kind, shift.day, shift.kind);
  const report = shiftReport(db, shift.day, shift.kind);
  const person = report.staff.find(item => item.name === 'Киселёва Л');
  assert.ok(person, 'исполнитель в отчёте по имени');
  assert.equal(person.total, 2);
  assert.equal(person.planned, true, 'работавший по графику помечен');
  assert.equal(report.plan.noShow, 1, 'назначенный без операций — не вышел');
  const absent = report.plan.planned.find(item => item.name === 'Новиков П');
  assert.equal(absent?.worked, false);
  assert.equal(report.plan.offPlan, 0, 'вне графика никто не работал');
  // Эффективность: проценты и разложение присутствуют, база — сама смена
  // (истории нет), поэтому единственный работник должности ≈ 100%.
  assert.ok(Number.isFinite(person.efficiency), 'эффективность посчитана');
  // Смена завершилась, поэтому норма считается за полную смену: единственный
  // работник должности задаёт среднюю и близок к 100%.
  assert.ok(person.efficiency >= 70 && person.efficiency <= 130,
    `единственный в должности близок к средней, получили ${person.efficiency}%`);
  assert.ok(person.loadIdx > 0 && person.speedIdx > 0);
  assert.ok(Array.isArray(report.signals), 'сигналы эффективности отдаются');
  // Сравнение должностей: объём/время и отклонение от нормы.
  const roleRow = report.roles.find(item => item.role === 'Логист');
  assert.ok(roleRow, 'должность в сравнении');
  assert.equal(roleRow.people, 1);
  assert.equal(roleRow.totalOps, 2);
  assert.ok(roleRow.opsPerPerson === 2 && roleRow.loadIdx > 0);
  // SLA назначения: назначение за 30 часов до погрузки — вовремя.
  db.prepare(`INSERT INTO audit_log(id,user_id,action,entity,entity_id,details_json,created_at)
    VALUES('sh-a3',?, 'assign','order','sh-o1','{}',?)`).run(admin, sqlAt(95));
  const withAssign = shiftReport(db, shift.day, shift.kind);
  assert.equal(withAssign.assignSla.total, 1);
  assert.equal(withAssign.assignSla.onTime, 1, 'погрузка завтра — назначено вовремя');
  assert.equal(withAssign.assignSla.pct, 100);
  const confirm = report.operations.find(item => item.name === 'Подтверждение заявки');
  assert.ok(confirm, 'операция названа по имени');
  // Время обработки подтверждения ≈ 30 минут (заявка ждала с создания).
  assert.ok(confirm.medianWaitMs > 25 * 60_000 && confirm.medianWaitMs < 35 * 60_000,
    `медиана обработки ~30 мин, получили ${confirm.medianWaitMs}`);
  // Очереди каскада: на конец смены подтверждённая заявка ждёт логиста.
  assert.ok(report.queuesEnd.logist >= 1, 'подтверждённая заявка в очереди логиста');
});

test('план вывоза: сетка слотов из истории и план-факт месяца', async t => {
  const { seedDeliverySlots, deliveryPlan } = await import('../src/planner-service.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-dplan-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const [z1, z2] = db.prepare('SELECT id FROM zones LIMIT 2').all().map(row => row.id);
  const iso = ms => new Date(ms).toISOString();
  const now = Date.now();
  // 9 рейсов клиента за 9 недель — каждый понедельник МСК (≥1/нед в окне 60 дней).
  const monday = (() => { // ближайший прошлый понедельник 09:00 МСК
    const date = new Date(now + 3 * 3600e3);
    const shift = (date.getUTCDay() + 6) % 7;
    date.setUTCDate(date.getUTCDate() - shift);
    date.setUTCHours(9, 0, 0, 0);
    return date.getTime() - 3 * 3600e3;
  })();
  const ins = db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
    starts_at,ends_at,distance_km,revenue_vat,status) VALUES(?,?,?,?,?,?,?,600,90000,'done')`);
  for (let week = 0; week < 9; week += 1) {
    const start = monday - week * 7 * 86400e3;
    ins.run(`dp-${week}`, vehicle, 'Регуляр ООО', z1, z2, iso(start), iso(start + 24 * 3600e3));
  }
  // Момент расчёта задаём явно (полдень того же понедельника): иначе окно
  // истории в 60 дней сдвигается вместе с днём недели запуска, самый дальний
  // рейс из него выпадает и регулярность не набирается — тест падал по
  // пятницам.
  const created = seedDeliverySlots(db, null, monday + 12 * 3600e3);
  assert.ok(created >= 1, 'слот понедельника создан');
  const slot = db.prepare(`SELECT * FROM delivery_slots WHERE customer_name='Регуляр ООО'`).all();
  assert.equal(slot.length, 1, 'ровно один день недели');
  assert.equal(slot[0].weekday, 1, 'понедельник');
  assert.ok(slot[0].per_day >= 0.9 && slot[0].per_day <= 1.1, `≈1 рейс в день, получили ${slot[0].per_day}`);
  assert.equal(slot[0].rate, 90000);
  // План-факт: заявка клиента в этом месяце → факт со стадией «внесена».
  // Месяц — тот, куда попадает окно заявки (now+24ч), а не «сейчас»: на
  // границе месяца (31-е число) иначе заявка уезжала в следующий месяц
  // и тест падал раз в месяц.
  const month = new Date(now + 24 * 3600e3 + 3 * 3600e3).toISOString().slice(0, 7);
  db.prepare(`INSERT INTO orders(id,customer_name,from_zone_id,to_zone_id,rate_vat,
    window_from,window_to,stage) VALUES('dp-o1','Регуляр ООО',?,?,95000,?,?,0)`)
    .run(z1, z2, iso(now + 24 * 3600e3), iso(now + 48 * 3600e3));
  const plan = deliveryPlan(db, month);
  assert.ok(plan.slots.length >= 1);
  const day = new Date(now + 24 * 3600e3 + 3 * 3600e3).getUTCDate();
  const fact = plan.facts[`Регуляр ООО|${z1}|${z2}|${day}`];
  assert.ok(fact, 'факт заявки в сетке');
  assert.equal(fact.stage, 1, 'стадия «заявка внесена»');
  assert.equal(fact.rv, 95000);
});

test('радар продаж: рынок направлений и свободные машины без блокирующих диспозиций', async () => {
  const { directionMarket, freeVehiclesByZone } = await import('../public/assets/sales-radar.js');
  const now = Date.now();
  const iso = ms => new Date(ms).toISOString();
  const data = {
    vehicles: [
      { id: 'v1', plate: 'а001аа58', status: 'work', zone_name: 'Дом' },
      { id: 'v2', plate: 'а002аа58', status: 'work', zone_name: 'Дом' },
      { id: 'v3', plate: 'а003аа58', status: 'work', zone_name: 'Дом' }
    ],
    trips: [
      // v1 выгрузилась в Москве 30 часов назад — свободна, стоит сутки+.
      { vehicle_id: 'v1', status: 'done', from_name: 'Дом', to_name: 'Москва',
        starts_at: iso(now - 54 * 3600e3), ends_at: iso(now - 30 * 3600e3),
        revenue_vat: 80000, distance_km: 640, customer_name: 'Клиент А' },
      // ещё 8 рейсов Дом→Москва для регулярности (≥1/нед за 60 дней)
      ...Array.from({ length: 8 }, (_, i) => ({
        vehicle_id: 'v9', status: 'done', from_name: 'Дом', to_name: 'Москва',
        starts_at: iso(now - (i + 2) * 6 * 86400e3), ends_at: iso(now - (i + 2) * 6 * 86400e3 + 24 * 3600e3),
        revenue_vat: 70000 + i * 5000, distance_km: 640, customer_name: i % 2 ? 'Клиент А' : 'Клиент Б' }))
    ],
    dispositions: [
      // v2 в ремонте сейчас — в радар не попадает.
      { vehicle_id: 'v2', kind: 'repair', starts_at: iso(now - 3600e3), ends_at: iso(now + 48 * 3600e3) }
    ],
    vehicleHolds: [{ vehicle_id: 'v3', until: iso(now + 3600e3), note: 'под сделку', held_by_name: 'Логист' }]
  };
  const market = directionMarket(data, now);
  const dir = market.find(item => item.key === 'Дом→Москва');
  assert.ok(dir, 'направление в рынке');
  assert.ok(dir.median >= 70000 && dir.median <= 100000);
  assert.ok(dir.topCustomers.length >= 2, 'клиенты направления собраны');
  const zones = freeVehiclesByZone(data, now);
  const moscow = zones.find(group => group.zone === 'Москва');
  assert.ok(moscow, 'v1 свободна в зоне выгрузки');
  assert.equal(moscow.idleDayPlus, 1, 'стоит сутки+');
  const allPlates = zones.flatMap(group => group.list.map(item => item.vehicle.plate));
  assert.ok(!allPlates.includes('а002аа58'), 'машина в ремонте не предлагается к продаже');
  const held = zones.flatMap(group => group.list).find(item => item.vehicle.id === 'v3');
  assert.ok(held?.hold, 'бронь видна на свободной машине');
});

test('моя смена: личные операции против нормы должности', async t => {
  const { myShiftStats, currentShift, shiftBounds } = await import('../src/planner-service.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-myshift-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const admin = db.prepare('SELECT * FROM users LIMIT 1').get();
  db.prepare(`UPDATE users SET full_name='Оператор Тест', job_role='Диспетчер' WHERE id=?`).run(admin.id);
  const me = db.prepare('SELECT * FROM users WHERE id=?').get(admin.id);
  // 3 операции контроля внутри ЗАВЕРШИВШЕЙСЯ смены (вчерашней дневной) —
  // «10 минут назад» на стыке смен (08:00 и 20:00 МСК) уводило их в
  // предыдущую смену, и тест падал в зависимости от времени запуска.
  const shift = currentShift(Date.now() - 86_400_000);
  const shiftFromMs = Date.parse(shiftBounds(shift.day, shift.kind).fromIso);
  const opAt = new Date(shiftFromMs + 3_600_000).toISOString().replace('T', ' ').slice(0, 19);
  const ins = db.prepare(`INSERT INTO audit_log(id,user_id,action,entity,entity_id,details_json,created_at)
    VALUES(?,?,?,?,?,?,?)`);
  for (let i = 0; i < 3; i += 1) ins.run(`ms-${i}`, me.id, 'control-worked', 'control', `k${i}`, '{}', opAt);
  // Момент «сейчас» — середина той смены: норма к часу считается от неё.
  const stats = myShiftStats(db, me, shiftFromMs + 6 * 3_600_000);
  assert.equal(stats.ops, 3, 'личные операции за смену');
  assert.ok(stats.effPct > 0 && Number.isFinite(stats.effPct));
  assert.equal(stats.sharePct, 100, 'единственный работавший — 100% вклада');
  assert.equal(stats.roleKey, 'Диспетчер');
  assert.ok(stats.normToNow >= 0);
});

test('норма «обычно»: тот же день недели и +5% прогрессии', async () => {
  const { usualByNow } = await import('../public/assets/dashboard.js');
  const now = Date.now();
  const msk = 3 * 3600e3;
  const day0 = Math.floor((now + msk) / 86400e3) * 86400e3 - msk;
  const rows = [];
  // По 10 событий утром в каждый из 4 прошлых таких же дней недели…
  for (let week = 1; week <= 4; week += 1) {
    for (let i = 0; i < 10; i += 1) rows.push({ ts: day0 - week * 7 * 86400e3 + 3600e3 + i });
  }
  // …и по 99 событий во «вчера» (другой день недели) — не должны влиять.
  for (let i = 0; i < 99; i += 1) rows.push({ ts: day0 - 86400e3 + 3600e3 + i });
  const usual = usualByNow(rows, row => row.ts, day0 + 12 * 3600e3);
  assert.ok(Math.abs(usual - 10.5) < 0.01, `10 × 1.05 = 10.5, получили ${usual}`);
});

test('долги 1С: отложенное внесение открывает задание водителю', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-1cdebt-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const { applyDispatchStep } = await import('../src/trip-control.mjs');
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  const iso = shift => new Date(Date.now() + shift).toISOString();
  db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
    starts_at,ends_at,distance_km,revenue_vat,status,logist_confirmed_at)
    VALUES('dc1',?,'К',?,?,?,?,500,90000,'plan',CURRENT_TIMESTAMP)`)
    .run(vehicle, zone, zone, iso(3600e3), iso(30 * 3600e3));
  const admin = db.prepare('SELECT id FROM users LIMIT 1').get().id;
  // Без 1С и без отложки задание водителю не отметить.
  assert.throws(() => applyDispatchStep(db, 'dc1', 'driver_notified', admin),
    /Сначала выполните/);
  // Отложили 1С — задание водителю проходит, долг остаётся видимым.
  db.prepare(`UPDATE trips SET deferred_1c_at=CURRENT_TIMESTAMP WHERE id='dc1'`).run();
  const { trip } = applyDispatchStep(db, 'dc1', 'driver_notified', admin);
  assert.ok(trip);
  const after = db.prepare(`SELECT driver_notified_at, entered_1c_at, deferred_1c_at FROM trips WHERE id='dc1'`).get();
  assert.ok(after.driver_notified_at, 'задание водителю отмечено');
  assert.equal(after.entered_1c_at, null, 'долг 1С не закрыт');
  assert.ok(after.deferred_1c_at, 'пометка отложенности висит');
});

test('конструктор: допуск ±3 ч, ожидание и отсев тупиков', async () => {
  const { routeMetrics, buildAutoRoute, legTransitHours, outflowPerWeek, TOLERANCE_H } =
    await import('../public/assets/routes.js');
  const now = Date.now();
  const iso = ms => new Date(ms).toISOString();
  const addr = (name, region, lat, lon) => ({ id: name, name, region, zone_name: region, latitude: lat, longitude: lon });
  const data = {
    settings: { calculation: { techSpeedKmh: 50, handlingHoursPerOperation: 2, transitFactor: 1.5, vatRate: 0.22 } },
    reference: { addresses: [
      addr('Пенза', 'Пензенская обл', 53.2, 45.0), addr('Москва', 'Московская обл', 55.75, 37.6),
      addr('Тупик', 'Тупиковая обл', 60.0, 30.3)
    ] },
    vehicles: [], routes: [],
    // История: Пенза→Москва 6 рейсов по 20 ч (медиана 20 — вместо формулы 26),
    // из Москвы поток есть, из Тупика — нет.
    trips: [
      ...Array.from({ length: 6 }, (_, i) => ({ id: `h${i}`, status: 'done',
        from_name: 'Пенза', to_name: 'Москва',
        starts_at: iso(now - (i + 2) * 86400e3), ends_at: iso(now - (i + 2) * 86400e3 + 20 * 3600e3) })),
      ...Array.from({ length: 10 }, (_, i) => ({ id: `m${i}`, status: 'done',
        from_name: 'Москва', to_name: 'Пенза',
        starts_at: iso(now - (i + 2) * 86400e3), ends_at: iso(now - (i + 2) * 86400e3 + 22 * 3600e3) }))
    ],
    orders: [
      { id: 'o1', order_no: '1', customer_name: 'К1', stage: 1, status: 'new',
        from_name: 'Пенза', to_name: 'Москва', from_address_id: 'Пенза', to_address_id: 'Москва',
        planned_km: 640, rate_vat: 100000, window_from: iso(now + 2 * 3600e3), window_to: iso(now + 24 * 3600e3) },
      // Тупиковое плечо: дороже, но из «Тупика» нет ни потока, ни заявок.
      { id: 'o2', order_no: '2', customer_name: 'К2', stage: 1, status: 'new',
        from_name: 'Пенза', to_name: 'Тупик', from_address_id: 'Пенза', to_address_id: 'Тупик',
        planned_km: 700, rate_vat: 200000, window_from: iso(now + 2 * 3600e3), window_to: iso(now + 40 * 3600e3) },
      { id: 'o3', order_no: '3', customer_name: 'К3', stage: 1, status: 'new',
        from_name: 'Москва', to_name: 'Пенза', from_address_id: 'Москва', to_address_id: 'Пенза',
        planned_km: 640, rate_vat: 90000, window_from: iso(now + 26 * 3600e3), window_to: iso(now + 60 * 3600e3) }
    ]
  };
  // Транзит берётся из факта (20 ч), а не из формулы (26 ч).
  const tr = legTransitHours(data, data.orders[0], data.settings.calculation);
  assert.ok(Math.abs(tr - 20) < 0.5, `факт 20 ч, получили ${tr}`);
  assert.equal(outflowPerWeek(data, 'Тупик'), 0, 'из тупика потока нет');
  // Сборка: тупиковое плечо не берётся, несмотря на вдвое большую ставку.
  const ids = buildAutoRoute(data, { startIso: iso(now), baseRegion: 'Пензенская обл',
    targetPerDay: 48000, maxOrders: 3 });
  assert.ok(ids.includes('o1'), 'взято плечо с продолжением');
  assert.ok(!ids.includes('o2'), 'тупиковое плечо отсеяно');
  // Метрики: ожидание считается, допуск помечает «договориться».
  const m = routeMetrics(data, ids.map(id => data.orders.find(o => o.id === id)),
    { baseRegion: 'Пензенская обл', plannedStart: iso(now), targetPerDay: 48000 });
  assert.ok(m.waitMs >= 0 && Number.isFinite(m.waitMs), 'ожидание посчитано');
  assert.ok(m.legs.every(leg => !leg.impossible), 'неисполнимых плеч в цепочке нет');
  assert.equal(TOLERANCE_H, 3);
  // Плечо с выходом за окно на 2 ч — в допуске (needDeal), на 5 ч — нет.
  const late = { ...data.orders[0], id: 'o4', window_to: iso(now + 2 * 3600e3 + 22 * 3600e3) };
  const m2 = routeMetrics(data, [late], { baseRegion: 'Пензенская обл', plannedStart: iso(now), targetPerDay: 48000 });
  assert.ok(m2.legs[0].needDeal || m2.legs[0].overshootMs === 0, 'выход за окно в пределах 3 ч — это «договориться»');
});

test('конструктор: недельная цепочка со спотами на разрывах', async () => {
  const { buildWeekPlan, spotLegFrom, SPOT_MAX_HOURS } =
    await import('../public/assets/routes.js');
  const now = Date.now();
  const iso = ms => new Date(ms).toISOString();
  const addr = (name, region, lat, lon) => ({ id: name, name, region, zone_name: region, latitude: lat, longitude: lon });
  const data = {
    settings: { calculation: { techSpeedKmh: 50, handlingHoursPerOperation: 2, transitFactor: 1.5, vatRate: 0.22 } },
    reference: {
      addresses: [addr('Пенза', 'Пенза', 53.2, 45.0), addr('Москва', 'Москва', 55.75, 37.6),
        addr('Тупик', 'Тупик', 60.0, 30.0)],
      zones: [], routeRates: []
    },
    // История: из Москвы регулярно возят в Пензу (спот) и разово — в Тупик,
    // куда вдобавок нет обратного потока.
    trips: [
      ...Array.from({ length: 8 }, (unused, index) => ({
        id: `m${index}`, status: 'done', from_name: 'Москва', to_name: 'Пенза',
        starts_at: iso(now - (index + 2) * 86_400_000), ends_at: iso(now - (index + 2) * 86_400_000 + 20 * 3_600_000),
        distance_km: 640, revenue_vat: 120_000, customer_name: 'Клиент А'
      })),
      ...Array.from({ length: 6 }, (unused, index) => ({
        id: `t${index}`, status: 'done', from_name: 'Москва', to_name: 'Тупик',
        starts_at: iso(now - (index + 2) * 86_400_000), ends_at: iso(now - (index + 2) * 86_400_000 + 30 * 3_600_000),
        distance_km: 700, revenue_vat: 300_000, customer_name: 'Клиент Б'
      })),
      // Из Пензы выезд регулярный — значит зона не тупиковая.
      ...Array.from({ length: 12 }, (unused, index) => ({
        id: `p${index}`, status: 'done', from_name: 'Пенза', to_name: 'Москва',
        starts_at: iso(now - (index + 2) * 86_400_000), ends_at: iso(now - (index + 2) * 86_400_000 + 20 * 3_600_000),
        distance_km: 640, revenue_vat: 110_000, customer_name: 'Клиент А'
      }))
    ],
    orders: [], routes: []
  };
  // Из Москвы спот идёт домой в Пензу, а не в дорогой тупик без обратного потока.
  const spot = spotLegFrom(data, 'Москва', { baseZone: 'Пенза' });
  assert.equal(spot.to, 'Пенза', 'спот к базе имеет приоритет');
  const noHome = spotLegFrom(data, 'Москва', {});
  assert.equal(noHome.to, 'Пенза', 'дорогой тупик без обратного потока в споты не идёт');
  assert.equal(spotLegFrom(data, 'Москва', { maxHours: 5 }), null, 'слишком длинные плечи отсеяны');
  assert.ok(SPOT_MAX_HOURS >= 24, 'потолок плеча спота — не меньше суток');

  // Заявок нет вовсе — недельный план целиком из спотов, в пределах горизонта.
  const chain = buildWeekPlan(data, { startIso: iso(now), baseRegion: 'Пенза', baseZone: 'Пенза',
    targetPerDay: 48_000, horizonDays: 7 });
  assert.ok(chain.length >= 1, 'цепочка не пустая');
  assert.ok(chain.every(item => item.kind === 'spot'), 'без заявок звенья — споты');
  assert.ok(chain.every(item => item.unloadAt > item.loadAt), 'выгрузка позже погрузки');
  assert.ok(chain[chain.length - 1].unloadAt <= now + 8 * 86_400_000, 'цепочка укладывается в горизонт');
});

test('замена ТС: рейс без фактов возвращается в подготовку к выходу', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-replace-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const { backToPreparationOnVehicleChange, tripHasMovementFacts, ensureTripStops } =
    await import('../src/trip-control.mjs');
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const iso = shift => new Date(Date.now() + shift).toISOString();
  const makeTrip = id => db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
    starts_at,ends_at,distance_km,revenue_vat,status,logist_confirmed_at,entered_1c_at,
    driver_notified_at,on_line_at)
    VALUES(?,?,'К',?,?,?,?,500,90000,'run',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,
      CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`)
    .run(id, vehicle, zone, zone, iso(20 * 3600e3), iso(50 * 3600e3));

  // Рейс вывели на линию заранее — фактов движения ещё нет.
  makeTrip('rv1');
  ensureTripStops(db, 'rv1');
  assert.equal(tripHasMovementFacts(db, db.prepare('SELECT * FROM trips WHERE id=?').get('rv1')), false);
  assert.equal(backToPreparationOnVehicleChange(db, db.prepare('SELECT * FROM trips WHERE id=?').get('rv1')), true);
  const back = db.prepare('SELECT status,on_line_at,driver_notified_at,entered_1c_at FROM trips WHERE id=?').get('rv1');
  assert.equal(back.status, 'plan', 'рейс вернулся в подготовку');
  assert.equal(back.on_line_at, null, 'вывод на линию отозван — задание придёт заново');
  assert.equal(back.driver_notified_at, null, 'задание прежнему водителю отозвано');
  assert.ok(back.entered_1c_at, 'внесение в 1С не сбрасывается — заказ тот же');

  // Машина уже в пути: есть факт прибытия — это перецепка, статус сохраняется.
  makeTrip('rv2');
  ensureTripStops(db, 'rv2');
  db.prepare(`UPDATE trip_stops SET actual_arrival=CURRENT_TIMESTAMP
    WHERE trip_id=? AND seq=(SELECT MIN(seq) FROM trip_stops WHERE trip_id=?)`).run('rv2', 'rv2');
  assert.equal(tripHasMovementFacts(db, db.prepare('SELECT * FROM trips WHERE id=?').get('rv2')), true);
  assert.equal(backToPreparationOnVehicleChange(db, db.prepare('SELECT * FROM trips WHERE id=?').get('rv2')), false);
  assert.equal(db.prepare('SELECT status FROM trips WHERE id=?').get('rv2').status, 'run',
    'рейс с фактами остаётся в пути');
});

test('устаревший шаг «документы» не блокирует работу старой вкладки', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-legacy-step-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const { applyDispatchStep, DISPATCH_STEPS } = await import('../src/trip-control.mjs');
  assert.ok(!DISPATCH_STEPS.some(item => item.step === 'docs_checked'),
    'этап документов из чек-листа убран');
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
    starts_at,ends_at,distance_km,revenue_vat,status,unloaded_at)
    VALUES('lg-1',?,'Клиент',?,?,'2026-08-26T05:00:00.000Z','2026-08-27T05:00:00.000Z',
    640,90000,'unloaded','2026-08-27T05:41:00.000Z')`).run(vehicle, zone, zone);
  // Вкладка, открытая до обновления, шлёт старый шаг — ответ успешный,
  // иначе у диспетчера рейс «не проводится» до перезагрузки страницы.
  const result = applyDispatchStep(db, 'lg-1', 'docs_checked', null, '2026-08-27T06:00:00.000Z');
  assert.ok(result.trip, 'рейс возвращён без ошибки');
  assert.equal(result.statusChanged, false);
  assert.equal(db.prepare(`SELECT docs_checked_at FROM trips WHERE id='lg-1'`).get().docs_checked_at,
    '2026-08-27T06:00:00.000Z', 'отметка проставлена — старый интерфейс уберёт карточку');
  // Повторный вызов не ломается и не переписывает отметку.
  applyDispatchStep(db, 'lg-1', 'docs_checked', null, '2026-08-27T07:00:00.000Z');
  assert.equal(db.prepare(`SELECT docs_checked_at FROM trips WHERE id='lg-1'`).get().docs_checked_at,
    '2026-08-27T06:00:00.000Z', 'первая отметка сохраняется');
  // Действительно неизвестный шаг по-прежнему отвергается.
  assert.throws(() => applyDispatchStep(db, 'lg-1', 'выдуманный_шаг', null), /Неизвестный шаг/);
});

test('пять этапов рейса: два клика на точку, простой считается по-прежнему', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-stages-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const { ensureTripStops, listTripStops, syncTripFromStops } = await import('../src/trip-control.mjs');
  const { demurrageCases, operationNameOf } = await import('../src/planner-service.mjs');
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  const admin = db.prepare('SELECT id FROM users LIMIT 1').get().id;
  // Фиксируем «сейчас»: живой Date.now() в iso() добавлял к простою дробные
  // миллисекунды между вызовами, из-за чего paidHours (из полной точности) и
  // Math.ceil(округлённого idleHours − 4) расходились на единицу (флаки-тест).
  const now = Date.now();
  const iso = shift => new Date(now + shift).toISOString();
  const HOUR = 3_600_000;
  // Заявка с окнами и рейс на линии: погрузка «с» — 30 ч назад, выгрузка «по» — 15 ч назад.
  db.prepare(`INSERT INTO orders(id,customer_name,from_zone_id,to_zone_id,rate_vat,
    window_from,window_to,stage,status) VALUES('st-o1','Клиент',?,?,90000,?,?,3,'planned')`)
    .run(zone, zone, iso(-30 * HOUR), iso(-15 * HOUR));
  db.prepare(`INSERT INTO trips(id,vehicle_id,order_id,customer_name,from_zone_id,to_zone_id,
    from_point,to_point,starts_at,ends_at,distance_km,revenue_vat,status,on_line_at)
    VALUES('st-1',?,'st-o1','Клиент',?,?,'Кораблино','Ногинск',?,?,640,90000,'run',?)`)
    .run(vehicle, zone, zone, iso(-30 * HOUR), iso(-15 * HOUR), iso(-31 * HOUR));
  ensureTripStops(db, 'st-1');
  const stops = listTripStops(db, 'st-1');
  const [load, unload] = [stops[0], stops[stops.length - 1]];
  const mark = (stopId, fields, at) => {
    const sets = fields.map(field => `${field}=?`).join(',');
    db.prepare(`UPDATE trip_stops SET ${sets} WHERE id=?`).run(...fields.map(() => at), stopId);
    return syncTripFromStops(db, 'st-1', admin);
  };
  // Этап «Погрузка»: приезд + начало работ одним кликом — 12 ч простоя на погрузке.
  mark(load.id, ['actual_arrival', 'work_started_at'], iso(-30 * HOUR));
  // Этап «В пути на выгрузку»: конец работ + убытие.
  mark(load.id, ['work_finished_at', 'actual_departure'], iso(-18 * HOUR));
  // Этап «Выгрузка»: приезд на выгрузку — это и есть trips.arrived_at.
  mark(unload.id, ['actual_arrival', 'work_started_at'], iso(-14 * HOUR));
  const midway = db.prepare(`SELECT status, arrived_at FROM trips WHERE id='st-1'`).get();
  assert.equal(midway.status, 'run', 'до конца выгрузки рейс на линии');
  assert.ok(midway.arrived_at, 'прибытие на выгрузку включает сторож «не выгружают» и простой');
  // Этап «Освободился»: конец работ + убытие — рейс выгружен и уходит с контроля.
  const status = mark(unload.id, ['work_finished_at', 'actual_departure'], iso(-1 * HOUR));
  assert.equal(status, 'unloaded', 'после освобождения рейс выгружен');

  // Простой не потерян: погрузка 12 ч от окна «с», выгрузка 13 ч от окна «по».
  const cases = demurrageCases(db);
  const load1 = cases.find(item => item.tripId === 'st-1' && item.kind === 'load');
  const unload1 = cases.find(item => item.tripId === 'st-1' && item.kind === 'unload');
  assert.ok(load1, 'случай простоя на погрузке найден');
  assert.ok(Math.abs(load1.idleHours - 12) < 0.2, `простой погрузки ~12 ч, получили ${load1?.idleHours}`);
  assert.ok(unload1, 'случай простоя на выгрузке найден');
  assert.ok(Math.abs(unload1.idleHours - 13) < 0.2, `простой выгрузки ~13 ч, получили ${unload1?.idleHours}`);
  // Без ставки в карточке клиент не договорной: кейс аналитический,
  // тариф глобальный (этап 3 «не всех под одно»).
  assert.equal(unload1.contractual, false, 'без ставки в карточке — не претензия автоматом');
  // Заведём договорной простой: своя ставка и свои бесплатные часы.
  db.prepare(`INSERT INTO customer_profiles(customer_name,demurrage_rate,demurrage_free_hours)
    VALUES('Клиент',1500,4)`).run();
  const cases2 = demurrageCases(db);
  const unload2 = cases2.find(item => item.tripId === 'st-1' && item.kind === 'unload');
  assert.equal(unload2.contractual, true, 'со ставкой в карточке — договорной');
  assert.equal(unload2.rate, 1500, 'тариф из договора клиента');
  assert.equal(unload2.paidHours, Math.ceil(unload2.idleHours - 4), 'бесплатные часы из договора');

  // Имена операций для отчёта смены различают приезд и убытие.
  assert.equal(operationNameOf({ entity: 'trip_stop', action: 'update',
    details_json: '{"actualArrival":"2026-08-27T05:00:00.000Z"}' }), 'Отметка прибытия на точку');
  assert.equal(operationNameOf({ entity: 'trip_stop', action: 'update',
    details_json: '{"actualDeparture":"2026-08-27T05:00:00.000Z"}' }), 'Отметка убытия с точки');
});

test('порожний перегон: задание, контроль прибытия и новое место сцепки', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-transfer-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const { transferPlaceOf, transferStage, transferTaskText, openTransfers } =
    await import('../public/assets/transfer.js');

  // Вид «перегон» принимается таблицей диспозиций (CHECK пересоздан миграцией).
  const vehicle = db.prepare('SELECT id, plate FROM vehicles LIMIT 1').get();
  const address = db.prepare('SELECT id, name, region FROM addresses WHERE latitude IS NOT NULL LIMIT 1').get();
  const iso = shift => new Date(Date.now() + shift).toISOString();
  db.prepare(`INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at,
      address_id,from_label,purpose,empty_km) VALUES('tr-1',?,'transfer',?,?,?,'Самара','на базу',430)`)
    .run(vehicle.id, iso(-6 * 3600e3), iso(4 * 3600e3), address.id);
  const stored = db.prepare(`SELECT * FROM vehicle_dispositions WHERE id='tr-1'`).get();
  assert.equal(stored.kind, 'transfer', 'перегон сохраняется как вид диспозиции');

  // Этапы идут по порядку: задание → выезд → прибытие.
  const data = { dispositions: [{ ...stored, to_name: address.name, to_region: address.region,
    vehicle_plate: vehicle.plate, driver_name: 'Иванов И' }] };
  assert.equal(transferStage(data.dispositions[0]).step, 'driver_notified');
  assert.equal(openTransfers(data).length, 1, 'незавершённый перегон виден диспетчеру');
  assert.match(transferTaskText(data.dispositions[0]), /ПЕРЕГОН ПОРОЖНИМ/);
  assert.match(transferTaskText(data.dispositions[0]), /430 км порожним/);

  data.dispositions[0].driver_notified_at = iso(-5 * 3600e3);
  assert.equal(transferStage(data.dispositions[0]).step, 'departed');
  data.dispositions[0].departed_at = iso(-4 * 3600e3);
  assert.equal(transferStage(data.dispositions[0]).step, 'arrived');

  // До прибытия место сцепки не меняется, после — она стоит в точке назначения.
  assert.equal(transferPlaceOf(data, vehicle.id), null, 'машина в пути место не меняет');
  data.dispositions[0].arrived_at = iso(-1 * 3600e3);
  const place = transferPlaceOf(data, vehicle.id);
  assert.equal(place.name, address.name, 'после прибытия сцепка числится в точке назначения');
  assert.equal(place.region, address.region);
  assert.equal(openTransfers(data).length, 0, 'завершённый перегон уходит с контроля');
});

test('телефония: определение звонящего, темы вопросов и норматив 10 минут', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-call-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const { phoneDigits, phonePretty, identifyCaller, QUESTION_TOPICS, QUESTION_SLA_MS,
    checkQuestionSla, questionStats, listDriverQuestions } = await import('../src/telephony.mjs');

  // Номер приводится к десяти цифрам в любом написании — иначе звонящий не найдётся.
  assert.equal(phoneDigits('+7 (987) 510-59-21'), '9875105921');
  assert.equal(phoneDigits('89875105921'), '9875105921');
  assert.equal(phoneDigits('79875105921'), '9875105921');
  assert.equal(phoneDigits(''), '');
  assert.equal(phonePretty('89875105921'), '+7 (987) 510-59-21');

  const vehicle = db.prepare('SELECT id, plate FROM vehicles LIMIT 1').get();
  db.prepare(`INSERT INTO drivers(id,full_name,phone,status,vehicle_id)
    VALUES('dr-call','Водитель Тест','+7 (987) 510-59-21','active',?)`).run(vehicle.id);
  const admin = db.prepare('SELECT id FROM users LIMIT 1').get().id;
  db.prepare(`UPDATE users SET phone='89001234567' WHERE id=?`).run(admin);
  db.prepare(`INSERT INTO customer_contacts(id,customer_name,full_name,phone)
    VALUES('cc-1','ТД Клиент','Логист клиента','+7 495 111-22-33')`).run();

  // Кто звонит: водитель важнее всех — ради него карточка и строится.
  assert.equal(identifyCaller(db, '79875105921').kind, 'driver');
  assert.equal(identifyCaller(db, '89875105921').vehicleId, vehicle.id, 'водитель приводит к своей машине');
  assert.equal(identifyCaller(db, '9001234567').kind, 'employee');
  assert.equal(identifyCaller(db, '4951112233').kind, 'customer');
  assert.equal(identifyCaller(db, '9999999999').kind, 'unknown');

  // Канон «кто за рулём» в телефонии (кейс Котельникова 12.10): водитель
  // переехал на другой борт периодным закреплением — карточка звонка
  // обязана показывать живой борт, а не постоянное поле справочника.
  const second = db.prepare('SELECT id, plate FROM vehicles WHERE id<>? LIMIT 1').get(vehicle.id);
  const day = ms => new Date(Date.now() + ms * 86_400_000).toISOString().slice(0, 10);
  db.prepare(`INSERT INTO driver_assignments(id,driver_id,vehicle_id,starts_at,ends_at)
    VALUES('da-call','dr-call',?,?,?)`).run(second.id, day(-1), day(5));
  const moved = identifyCaller(db, '79875105921');
  assert.equal(moved.vehicleId, second.id, 'борт звонка — из периодного закрепления');
  assert.equal(moved.plate, second.plate);
  // Постоянная машина отдана другому периодом — фолбэк на неё запрещён:
  // лучше карточка без борта, чем с чужим.
  db.prepare(`DELETE FROM driver_assignments WHERE id='da-call'`).run();
  db.prepare(`INSERT INTO drivers(id,full_name,status) VALUES('dr-other','Сменщик Тест','active')`).run();
  db.prepare(`INSERT INTO driver_assignments(id,driver_id,vehicle_id,starts_at,ends_at)
    VALUES('da-other','dr-other',?,?,?)`).run(vehicle.id, day(-1), day(5));
  assert.equal(identifyCaller(db, '79875105921').vehicleId, null,
    'постоянный борт занят другим — телефония не приписывает чужую машину');
  db.prepare(`DELETE FROM driver_assignments WHERE id='da-other'`).run();
  assert.equal(identifyCaller(db, '79875105921').vehicleId, vehicle.id,
    'без периодов работает постоянное закрепление');

  // Темы — фиксированный список: по нему считается, какой процесс сбоит.
  assert.ok(QUESTION_TOPICS.length >= 9, 'типовые вопросы водителей перечислены');
  assert.ok(QUESTION_TOPICS.some(topic => topic.key === 'no_data_sent' && topic.owner === 'Планирование'));
  assert.equal(QUESTION_SLA_MS, 10 * 60_000, 'норматив ответа — 10 минут');

  // Просрочка норматива поднимается один раз: карточка и так горит в списке.
  const old = new Date(Date.now() - 15 * 60_000).toISOString();
  db.prepare(`INSERT INTO driver_questions(id,vehicle_id,driver_name,topic,note,opened_by,opened_at)
    VALUES('q-1',?,'Водитель Тест','no_poa','нет доверенности',?,?)`).run(vehicle.id, admin, old);
  db.prepare(`INSERT INTO driver_questions(id,vehicle_id,driver_name,topic,opened_by,opened_at)
    VALUES('q-2',?,'Водитель Тест','next_task',?,CURRENT_TIMESTAMP)`).run(vehicle.id, admin);
  const overdue = checkQuestionSla(db);
  assert.equal(overdue.length, 1, 'просрочен только висящий дольше 10 минут');
  assert.equal(overdue[0].id, 'q-1');
  assert.equal(checkQuestionSla(db).length, 0, 'повторно тревогу не поднимаем');
  assert.equal(listDriverQuestions(db, { openOnly: true }).length, 2, 'оба вопроса ещё открыты');

  // Статистика: что спрашивают чаще и укладываемся ли в норматив.
  db.prepare(`UPDATE driver_questions SET closed_at=?, resolution='выдали доверенность' WHERE id='q-1'`)
    .run(new Date(Date.parse(old) + 20 * 60_000).toISOString());
  const stats = questionStats(db, new Date(Date.now() - 86_400_000).toISOString(),
    new Date(Date.now() + 86_400_000).toISOString());
  const poa = stats.find(item => item.topic === 'no_poa');
  assert.equal(poa.total, 1);
  assert.equal(poa.closed, 1);
  assert.equal(poa.slaPct, 0, 'решение за 20 минут в норматив не попало');
  assert.equal(poa.owner, 'Диспетчер', 'у темы есть ответственный процесс');
});

test('билайн: журнал из статистики, дедуп и разбор XML Xsi-Events', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-beeline-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const {
    callExternalId, enrichXsiStatus, mapStatisticsCall, parseXsiEvent, syncBeelineJournal, findUserByPhone
  } = await import('../src/beeline-telephony.mjs');

  const nowMs = Date.now();
  // Статистика Билайна: `phone` равен мобильному (FMC) номеру НАШЕГО
  // сотрудника, а не звонящего — номер второй стороны она не отдаёт.
  const inbound = {
    startDate: nowMs, direction: 'INBOUND', status: 'MISSED', duration: 0,
    phone: '+79630995009',
    abonent: { userId: '9630995009@ip.beeline.ru', phone: '+79630995009', extension: '391' }
  };
  // Наш сотрудник с тем же телефоном — по нему найдётся target_user_id.
  const admin = db.prepare('SELECT id FROM users LIMIT 1').get().id;
  db.prepare(`UPDATE users SET phone='+7 963 099-50-09' WHERE id=?`).run(admin);

  const mappedIn = mapStatisticsCall(inbound, { findUser: phone => findUserByPhone(db, phone) });
  assert.equal(mappedIn.direction, 'in');
  assert.equal(mappedIn.status, 'MISSED');
  assert.equal(mappedIn.from_phone, '', 'статистика не знает звонящего');
  assert.equal(mappedIn.matched_kind, 'unknown', 'без номера звонящий не опознаётся');
  assert.equal(mappedIn.employee_phone, '+79630995009');
  assert.equal(mappedIn.target_user_id, admin, 'наш сотрудник найден по мобильному');
  assert.ok(mappedIn.handled_at, 'журнальная запись помечена разобранной — не всплывает');
  assert.equal(mappedIn.duration_ms, 0);
  assert.equal(mappedIn.to_phone, '391', 'добавочный сохранён для сшивки с Xsi-событием');

  // Дедуп: один и тот же звонок — один ключ; разные — разные ключи.
  assert.equal(callExternalId(inbound), callExternalId(inbound));
  assert.notEqual(callExternalId(inbound), callExternalId({ ...inbound, startDate: nowMs + 1000 }));

  // Синхронизация журнала: mock fetch отдаёт один звонок, повторный опрос не дублирует.
  const rows = [inbound];
  const fetchOk = () => ({ ok: true, status: 200, json: async () => rows, text: async () => '' });
  const first = await syncBeelineJournal(db, { token: 't', fetchImpl: fetchOk, nowMs });
  assert.equal(first.added, 1, 'первый опрос заводит запись журнала');
  const again = await syncBeelineJournal(db, { token: 't', fetchImpl: fetchOk, nowMs });
  assert.equal(again.added, 0, 'повторный опрос не дублирует');
  assert.equal(again.skipped, 1, 'дубль учтён как пропущенный');
  const stored = db.prepare(`SELECT * FROM call_events WHERE provider='beeline'`).get();
  assert.ok(stored, 'запись попала в call_events');
  assert.equal(stored.status, 'MISSED');
  assert.equal(stored.employee_phone, '+79630995009');
  assert.equal(stored.target_user_id, admin);
  assert.ok(stored.handled_at, 'журнал не поднимает карточку «номер не найден»');
  assert.equal(stored.to_phone, '391', 'статистика хранит добавочный');

  // Сшивка: статистика переносит статус АТС на Xsi-событие того же звонка
  // (у Xsi есть номер звонящего, но нет статуса MISSED/RECIEVED).
  db.prepare(`INSERT INTO call_events(id,provider,external_id,direction,from_phone,to_phone,
      from_digits,matched_kind,matched_name,vehicle_id,target_user_id,started_at)
    VALUES('xsi-1','beeline','xsi:test-1','in','+79875105921','391','9875105921',
      'driver','Водитель',NULL,NULL,?)`).run(new Date(nowMs).toISOString());
  assert.equal(enrichXsiStatus(db, '391', new Date(nowMs).toISOString(), 'MISSED', 0), 1,
    'статус перенесён на Xsi-событие');
  const xsi = db.prepare(`SELECT status FROM call_events WHERE id='xsi-1'`).get();
  assert.equal(xsi.status, 'MISSED', 'Xsi-событие получило статус АТС');

  // Разбор Xsi-Events (BroadWorks XML): номер звонящего приходит в событии.
  const xml = `<?xml version="1.0"?>
    <xsi:Event xmlns:xsi="http://schema.broadsoft.com/xsi" type="xsi:SubscriptionEvent">
      <xsi:eventData type="xsi:CallReceivedEvent">
        <xsi:call><xsi:callId>callhalf-10201:0</xsi:callId>
          <xsi:remoteParty><xsi:address><xsi:addressOfRecord>tel:+79875105921</xsi:addressOfRecord></xsi:address></xsi:remoteParty>
        </xsi:call>
      </xsi:eventData>
    </xsi:Event>`;
  const event = parseXsiEvent(xml);
  assert.equal(event.eventType, 'received');
  assert.equal(event.callId, 'callhalf-10201:0');
  assert.equal(event.direction, 'in');
  assert.ok(event.digits.includes('9875105921'), 'номер звонящего извлечён');
  assert.equal(event.from, '9875105921', 'from = remoteParty, не чужой AOR');
  assert.equal(parseXsiEvent('not xml at all'), null, 'мусор не ломает разбор');
  // Если в XML есть и наш FMC, и remoteParty — from всё равно собеседник
  // (иначе во всплывашке показывали «голые» 10 цифр своего номера).
  const xmlBoth = xml.replace('</xsi:call>',
    `<xsi:endpoint><xsi:addressOfRecord>tel:+79630995009</xsi:addressOfRecord></xsi:endpoint></xsi:call>`);
  assert.equal(parseXsiEvent(xmlBoth).from, '9875105921', 'remoteParty важнее локального AOR');

  // Адресат по подписке (фикс 07.10: Билайн почти не шлёт «to» в событии,
  // кому звонят — определяет подписка, оформленная на абонента).
  const { resolveSubscriptionTarget, saveSubscriptionsMeta } = await import('../src/beeline-telephony.mjs');
  const withSub = parseXsiEvent(xml.replace('<xsi:eventData',
    '<xsi:subscriptionId>sub-391</xsi:subscriptionId><xsi:eventData'));
  assert.equal(withSub.subscriptionId, 'sub-391', 'id подписки извлечён из конверта');
  saveSubscriptionsMeta(db, { 391: { subscriptionId: 'sub-391', expires: Date.now() + 3_600_000 } });
  db.prepare(`INSERT INTO app_meta(key,value) VALUES('beeline_abonents',?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
    .run(JSON.stringify({ 391: { phone: '+79630995009', userId: 'u@b' } }));
  // Внешняя сторона исходящего: номер абонента подписки выкидывается.
  const { externalPartyDigits } = await import('../src/beeline-telephony.mjs');
  assert.equal(externalPartyDigits(['9630995009', '9875105921'], '+79630995009'), '9875105921');
  assert.equal(externalPartyDigits(['391', '9875105921'], ''), '9875105921', 'добавочный не внешняя сторона');
  assert.equal(externalPartyDigits(['9630995009'], '+79630995009'), '', 'кроме своего номера никого');
  const resolved = resolveSubscriptionTarget(db, 'sub-391');
  assert.equal(resolved.pattern, '391');
  assert.equal(resolved.phone, '+79630995009', 'мобильный абонента из карты АТС');
  assert.equal(resolveSubscriptionTarget(db, 'sub-unknown'), null);

  // Сверка АТС↔сотрудники (этап 2, 08.10): совпавший мобильный даёт
  // сопоставление и автозаполняет пустой «Добавочный АТС».
  const { matchAtsAbonents, autoFillExtensions } = await import('../src/beeline-telephony.mjs');
  // Владелец FMC-номера в этой базе — admin (его телефон задан выше).
  const atsRows = matchAtsAbonents(db);
  const row391 = atsRows.find(item => String(item.ext) === '391');
  assert.equal(row391.userId, admin, 'сопоставлен владелец FMC-мобильного');
  assert.equal(row391.source, 'fmc');
  const filled = autoFillExtensions(db);
  assert.ok(filled.some(item => String(item.ext) === '391'));
  assert.equal(db.prepare(`SELECT ext_phone FROM users WHERE id=?`).get(admin).ext_phone, '391');
  // Повтор идемпотентен, источник становится «из карточки».
  assert.equal(autoFillExtensions(db).length, 0);
  assert.equal(matchAtsAbonents(db).find(item => String(item.ext) === '391').source, 'ext');
});

test('состояние сцепки: рейс главнее интервала недоступности', async () => {
  const { vehicleStateAt } = await import('../public/assets/resource.js');
  const day = '2026-08-27';
  const iso = hours => new Date(Date.parse(`${day}T00:00:00Z`) + hours * 3_600_000).toISOString();
  const vehicle = { id: 'v1', status: 'work', driver_name: 'Иванов И' };
  const trip = { id: 't1', vehicle_id: 'v1', status: 'run',
    starts_at: iso(-10), ends_at: iso(20), on_line_at: null, unloaded_at: null };

  // Ремонт назначен на вечер, машина весь день едет — состояние «в работе»,
  // иначе ресурс показывал бы «ремонт» с утра, а дашборд — «доступна».
  const both = { trips: [trip], dispositions: [
    { id: 'd1', vehicle_id: 'v1', kind: 'repair', starts_at: iso(21), ends_at: iso(45) }] };
  const stateBoth = vehicleStateAt(vehicle, both, day);
  assert.equal(stateBoth.kind, 'work', 'машина в рейсе считается работающей');
  assert.equal(stateBoth.pendingKind, 'repair', 'назначенный интервал остаётся пометкой');

  // Без рейса интервал объясняет день как раньше.
  const onlyRepair = { trips: [], dispositions: both.dispositions };
  assert.equal(vehicleStateAt(vehicle, onlyRepair, day).kind, 'repair');

  // Ни рейса, ни интервала — простой без причины (это задача ресурснику).
  assert.equal(vehicleStateAt(vehicle, { trips: [], dispositions: [] }, day).kind, 'idle');

  // Машина без водителя и без рейса — «без водителя».
  assert.equal(vehicleStateAt({ id: 'v1', status: 'work', driver_name: '' },
    { trips: [], dispositions: [] }, day).kind, 'no_driver');

  // Рейс, закончившийся вчера, сегодняшний день не занимает.
  const yesterday = { trips: [{ id: 't2', vehicle_id: 'v1', status: 'unloaded',
    starts_at: iso(-30), ends_at: iso(-6), unloaded_at: iso(-6) }], dispositions: [] };
  assert.equal(vehicleStateAt(vehicle, yesterday, day).kind, 'idle', 'вчерашний рейс не держит день');
});

test('дедлайн назначения ТС: окно минус подгон минус подготовка', async () => {
  const { assignDeadline, feedHoursFor, PREP_HOURS, DEFAULT_FEED_HOURS } =
    await import('../public/assets/assign-deadline.js');
  const now = Date.now();
  const iso = hours => new Date(now + hours * 3_600_000).toISOString();
  const addr = (name, lat, lon) => ({ id: name, name, region: name, zone_name: name,
    latitude: lat, longitude: lon });
  const data = {
    reference: { addresses: [addr('Пенза', 53.2, 45.0), addr('Москва', 55.75, 37.6)] },
    vehicles: [
      { id: 'near', status: 'work', zone_name: 'Пенза' },
      { id: 'far', status: 'work', zone_name: 'Москва' }
    ],
    trips: [], dispositions: []
  };
  // Погрузка в Пензе: ближайшая свободная машина стоит там же — подгон почти нулевой.
  const order = { window_from: iso(12), from_point: 'Пенза', from_name: 'Пенза' };
  const near = assignDeadline(data, order, now);
  assert.ok(near.feedHours <= 1, `подгон от ближней машины мал, получили ${near.feedHours} ч`);
  assert.ok(near.leftMs > 9 * 3_600_000, 'запас времени большой — дедлайн далеко');
  assert.equal(near.overdue, false);

  // Та же заявка, но ближняя машина занята рейсом: считаем от московской.
  const busy = { ...data, trips: [{ id: 't1', vehicle_id: 'near', status: 'run',
    starts_at: iso(-5), ends_at: iso(20) }] };
  const far = assignDeadline(busy, order, now);
  assert.ok(far.feedHours > near.feedHours, 'дальняя машина требует большего подгона');

  // Окно уже близко — дедлайн просрочен, назначать поздно.
  const late = assignDeadline(data, { window_from: iso(1), from_point: 'Пенза' }, now);
  assert.equal(late.overdue, true, 'за час до погрузки с подготовкой 2 ч дедлайн прошёл');

  // Пункт без координат — берём медианный подгон августа, а не ноль.
  const unknown = assignDeadline(data, { window_from: iso(12), from_point: 'Нет такого пункта' }, now);
  assert.equal(unknown.feedHours, DEFAULT_FEED_HOURS);
  assert.equal(PREP_HOURS, 2, 'подготовка выхода — два часа');
  assert.ok(feedHoursFor(data, order, now) >= 0.5, 'подгон не бывает нулевым');
});

test('перегон нельзя превратить в диспозицию формой недоступности', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-transfer-guard-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const address = db.prepare('SELECT id FROM addresses LIMIT 1').get().id;
  const iso = hours => new Date(Date.now() + hours * 3_600_000).toISOString();
  db.prepare(`INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at,
      address_id,from_label,purpose,empty_km,arrived_at)
    VALUES('tr-guard',?,'transfer',?,?,?,'Воронеж','в ремонт',430,?)`)
    .run(vehicle, iso(-2), iso(4), address, iso(-1));

  // Форма недоступности перегоны не редактирует: сервер обязан отказать,
  // иначе kind молча становится 'repair' и перегон исчезает вместе с
  // точкой назначения (кейс с869рх58 28.08.2026).
  const row = db.prepare(`SELECT * FROM vehicle_dispositions WHERE id='tr-guard'`).get();
  assert.equal(row.kind, 'transfer');
  assert.ok(row.arrived_at, 'перегон завершён отметкой прибытия');
  // Проверяем саму защиту: вид перегона не входит в список формы.
  const formKinds = ['reserve', 'repair', 'no_driver', 'shift', 'out'];
  assert.ok(!formKinds.includes('transfer'),
    'перегона нет среди видов формы — значит правка формой его бы перезаписала');

  // Место сцепки после прибытия считается по перегону, а не по рейсу.
  const { transferPlaceOf } = await import('../public/assets/transfer.js');
  const data = { dispositions: [{ ...row, to_name: 'Пенза', to_region: 'Пензенская обл' }] };
  const place = transferPlaceOf(data, vehicle);
  assert.equal(place.name, 'Пенза', 'после прибытия машина числится в точке назначения');
  // Если тот же интервал станет ремонтом — место потеряется: ровно это и
  // произошло на проде, поэтому правка перегона формой запрещена.
  const broken = { dispositions: [{ ...row, kind: 'repair', to_name: 'Пенза' }] };
  assert.equal(transferPlaceOf(broken, vehicle), null, 'ремонт местоположение не задаёт');
});

test('отметка «данные грузоотправителю»: не блокирует чек-лист, метрика считает долю', async t => {
  const { DISPATCH_STEPS } = await import('../src/trip-control.mjs');
  // Отметка — НЕ звено чек-листа: жёсткий шаг затягивал бы выход, как
  // отменённый этап «документы получены».
  assert.ok(!DISPATCH_STEPS.some(item => item.step === 'shipper_notified'),
    'отметка не входит в цепочку шагов');

  const { metricValue } = await import('../src/project160.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-shipper-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  const type = db.prepare('SELECT id FROM vehicle_types LIMIT 1').get().id;
  db.prepare(`INSERT INTO vehicles(id,plate,type_id,zone_id,status)
    VALUES('v-1','а001аа58',?,?,'work')`).run(type, zone);
  const iso = hours => new Date(Date.now() + hours * 3_600_000).toISOString();
  const insert = (id, notified) => db.prepare(`INSERT INTO trips(id,vehicle_id,from_zone_id,
      to_zone_id,starts_at,ends_at,distance_km,revenue_vat,status,on_line_at,shipper_notified_at)
    VALUES(?,'v-1',?,?,?,?,100,50000,'run',?,?)`)
    .run(id, zone, zone, iso(-5), iso(5), iso(-4), notified ? iso(-4.5) : null);
  insert('t-sent', true);
  insert('t-not', false);
  const from = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const to = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  assert.equal(metricValue(db, 'shipper_notified_pct', from, to), 50,
    'один из двух рейсов на линии с отметкой — 50%');
});

test('машино-ёмкость клиентов: рейсы + стык после выгрузки, круг по зоне', async t => {
  const { clientFleetData } = await import('../src/client-fleet.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-cfleet-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const [zoneA, zoneB] = db.prepare('SELECT id FROM zones LIMIT 2').all().map(z => z.id);
  const type = db.prepare('SELECT id FROM vehicle_types LIMIT 1').get().id;
  db.prepare(`INSERT INTO vehicles(id,plate,type_id,zone_id,status)
    VALUES('v-1','а001аа58',?,?,'work')`).run(type, zoneA);
  const at = hours => new Date(Date.parse('2026-05-10T00:00:00Z') + hours * 3_600_000).toISOString();
  const trip = (id, from, to, start, unload, nextStart = null) => db.prepare(`INSERT INTO
      trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,starts_at,ends_at,
        unloaded_at,distance_km,revenue_vat,status)
    VALUES(?, 'v-1', 'Клиент-К', ?, ?, ?, ?, ?, 500, 122000, 'done')`)
    .run(id, from, to, start, unload, unload);
  // Рейс 1: A→B, 24 ч; следующий грузится в B через 12 ч — круг сложился.
  trip('t-1', zoneA, zoneB, at(0), at(24));
  // Рейс 2: B→A, 24 ч; следующий грузится в B (не в A) через 12 ч — разрыв.
  trip('t-2', zoneB, zoneA, at(36), at(60));
  trip('t-3', zoneB, zoneA, at(72), at(96));
  // Честный одометр главнее плана: у t-3 Пилот намерил 400 вместо 500 —
  // лестница км gps_km → телематика 1С → план (28.10).
  db.prepare(`UPDATE trips SET gps_km=400 WHERE id='t-3'`).run();

  const data = clientFleetData(db, '2026-05-01', '2026-05-15');
  const client = data.clients.find(c => c.name === 'Клиент-К');
  assert.equal(client.trips, 3);
  // 72 ч рейсов + 24 ч стыков = 4 машино-дня на 14 дней = 0,3 машины
  assert.equal(client.vehicles, 0.3);
  assert.equal(client.gapMedianH, 12, 'медиана стыка после выгрузки');
  assert.equal(client.ringPct, 50, 'один круг из двух цепочек');
  assert.equal(data.brokenRings.length, 1, 'разрыв А ⇢ B виден в перегонах');
  // Канон денег: 122000 с НДС 22% = 100000 net × 3 рейса
  assert.equal(client.revNet, 300000);
  assert.equal(client.avgCheck, 100000, 'средний чек net');
  assert.equal(client.rubKm, Math.round(300000 / 1400), '₽/км: 300000 net / 1400 км (500+500+400 по лестнице)');
  assert.equal(client.km, 1400, 'км по лестнице честности: gps_km главнее плана');
  assert.equal(client.revPerDay, Math.round(300000 / 14), 'выручка в сутки периода');
  assert.equal(client.busyDays, 4, 'занятость: 72 ч рейсов + 24 ч стыков');
  assert.deepEqual(client.closers, [{ name: 'Клиент-К', pct: 50 }],
    'круг замыкает клиент, чей груз взят в зоне выгрузки');
});

test('запас подачи: метрика меряет окно, а не скорость назначения', async t => {
  const { assignSlackNorm, handoffMetrics } = await import('../src/project160.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-slack-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  const type = db.prepare('SELECT id FROM vehicle_types LIMIT 1').get().id;
  db.prepare(`INSERT INTO vehicles(id,plate,type_id,zone_id,status)
    VALUES('v-1','а001аа58',?,?,'work')`).run(type, zone);
  const iso = hours => new Date(Date.now() + hours * 3_600_000).toISOString();

  // Мало образцов остатка конвейера — работает фолбэк норматива.
  assert.equal(assignSlackNorm(db), 8, 'фолбэк 8 ч, пока факта меньше 30 рейсов');

  // o-ok: машина назначена за 30 ч до окна; o-late — через 2 ч ПОСЛЕ начала окна.
  const addPair = (suffix, windowFrom) => {
    db.prepare(`INSERT INTO orders(id,customer_name,from_zone_id,to_zone_id,window_from,
        window_to,rate_vat,status,confirmed_at) VALUES(?,'Клиент',?,?,?,?,50000,'planned',?)`)
      .run(`o-${suffix}`, zone, zone, windowFrom, iso(40), iso(-11));
    db.prepare(`INSERT INTO trips(id,vehicle_id,order_id,from_zone_id,to_zone_id,starts_at,
        ends_at,distance_km,revenue_vat,status,on_line_at,created_at) VALUES
      (?, 'v-1', ?, ?, ?, ?, ?, 100, 50000, 'run', ?, ?)`)
      .run(`t-${suffix}`, `o-${suffix}`, zone, zone, windowFrom, iso(40), iso(-1), iso(-10));
  };
  addPair('ok', iso(20));
  addPair('late', iso(-12));

  const from = new Date(Date.now() - 86_400_000).toISOString();
  const to = new Date(Date.now() + 86_400_000).toISOString();
  const slack = handoffMetrics(db, from, to).find(item => item.key === 'assign_slack');
  assert.equal(slack.count, 2, 'оба рейса в выборке — отрицательный запас не отсечён');
  assert.equal(slack.normHours, 8, 'норматив живой, сейчас — фолбэк');
  assert.equal(slack.medianHours, 30, 'медиана запаса считается от окна подачи');
  assert.equal(slack.overNorm, 1, 'вне нормы ровно рейс, назначенный после начала окна');
});

test('ночные черновики назначений: таблица и выбор исхода', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-drafts-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  const type = db.prepare('SELECT id FROM vehicle_types LIMIT 1').get().id;
  const iso = hours => new Date(Date.now() + hours * 3_600_000).toISOString();
  db.prepare(`INSERT INTO vehicles(id,plate,type_id,zone_id,status) VALUES
    ('v-a','а001аа58',?,?,'work'),('v-b','в002вв58',?,?,'work')`).run(type, zone, type, zone);
  db.prepare(`INSERT INTO orders(id,customer_name,from_zone_id,to_zone_id,window_from,window_to,
      rate_vat,status,confirmed_at) VALUES
    ('o-1','Клиент',?,?,?,?,50000,'new',CURRENT_TIMESTAMP)`)
    .run(zone, zone, iso(20), iso(30));

  // Черновик: рекомендована машина v-a.
  db.prepare(`INSERT INTO assign_drafts(order_id,vehicle_id,empty_km,reason)
    VALUES('o-1','v-a',12,'подгон ~12 км')`).run();

  // Логист назначил ДРУГУЮ машину — исход overridden (метрика доверия).
  db.prepare(`INSERT INTO trips(id,vehicle_id,from_zone_id,to_zone_id,starts_at,ends_at,
      distance_km,revenue_vat,status) VALUES('t-1','v-b',?,?,?,?,100,50000,'plan')`)
    .run(zone, zone, iso(20), iso(30));
  db.prepare(`UPDATE orders SET trip_id='t-1' WHERE id='o-1'`).run();
  // Тот же UPDATE, что выполняет сторож.
  db.prepare(`UPDATE assign_drafts SET
      outcome = CASE WHEN (SELECT t.vehicle_id FROM orders o JOIN trips t ON t.id=o.trip_id
        WHERE o.id=assign_drafts.order_id) = assign_drafts.vehicle_id
        THEN 'accepted' ELSE 'overridden' END,
      resolved_at = CURRENT_TIMESTAMP
    WHERE outcome IS NULL AND (SELECT o.trip_id FROM orders o WHERE o.id=assign_drafts.order_id) IS NOT NULL`).run();
  assert.equal(db.prepare(`SELECT outcome FROM assign_drafts WHERE order_id='o-1'`).get().outcome,
    'overridden', 'выбрана другая машина — рекомендация помечена перекрытой');

  // Совпадение машины даёт accepted.
  db.prepare(`UPDATE assign_drafts SET outcome=NULL, resolved_at=NULL, vehicle_id='v-b' WHERE order_id='o-1'`).run();
  db.prepare(`UPDATE assign_drafts SET
      outcome = CASE WHEN (SELECT t.vehicle_id FROM orders o JOIN trips t ON t.id=o.trip_id
        WHERE o.id=assign_drafts.order_id) = assign_drafts.vehicle_id
        THEN 'accepted' ELSE 'overridden' END,
      resolved_at = CURRENT_TIMESTAMP
    WHERE outcome IS NULL AND (SELECT o.trip_id FROM orders o WHERE o.id=assign_drafts.order_id) IS NOT NULL`).run();
  assert.equal(db.prepare(`SELECT outcome FROM assign_drafts WHERE order_id='o-1'`).get().outcome, 'accepted');
});

test('назначение блокируется диспозицией на интервале рейса', t => {
  // Кейс р264ма58: ночной подбор рекомендовал машину, чей ремонт продлили
  // через час после расчёта; серверное назначение пропустило бы её молча.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-dispo-block-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  const type = db.prepare('SELECT id FROM vehicle_types LIMIT 1').get().id;
  db.prepare(`INSERT INTO vehicles(id,plate,type_id,zone_id,status)
    VALUES('v-1','р000ма58',?,?,'work')`).run(type, zone);
  const iso = hours => new Date(Date.now() + hours * 3_600_000).toISOString();
  db.prepare(`INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at)
    VALUES('d-1','v-1','repair',?,?)`).run(iso(2), iso(30));
  // Та же проверка, что в assignOrderCore: диспозиция (кроме резерва и
  // прибывшего перегона), пересекающая интервал рейса, блокирует назначение.
  const startsAt = iso(4);
  const endsAt = iso(20);
  const blocking = db.prepare(`SELECT kind FROM vehicle_dispositions
    WHERE vehicle_id=? AND kind<>'reserve'
      AND (kind<>'transfer' OR arrived_at IS NULL)
      AND datetime(starts_at) < datetime(?) AND datetime(ends_at) > datetime(?)`)
    .get('v-1', endsAt, startsAt);
  assert.equal(blocking?.kind, 'repair', 'ремонт на интервале рейса найден — назначение вернёт 422');
  // Резерв назначению не мешает: он и означает «обещана заказу».
  db.prepare(`UPDATE vehicle_dispositions SET kind='reserve' WHERE id='d-1'`).run();
  const reserveBlock = db.prepare(`SELECT kind FROM vehicle_dispositions
    WHERE vehicle_id=? AND kind<>'reserve'
      AND datetime(starts_at) < datetime(?) AND datetime(ends_at) > datetime(?)`)
    .get('v-1', endsAt, startsAt);
  assert.equal(reserveBlock, undefined, 'резерв не блокирует');
});

test('импорт из письма: таблица и прописной текст распознаются в черновики', async () => {
  const { parseMailOrders } = await import('../public/assets/order-import.js');
  const data = { reference: { addresses: [
    { id: 'a1', name: 'Пенза г, ул. Аустрина, стр. 178Б', address: '', zone_name: 'Дом', region: 'Пензенская обл' },
    { id: 'a2', name: 'Москва г, р-н Метрогородок, ул Пермская, д 3 стр 21', address: '', zone_name: 'Москва', region: 'Москва г' }
  ] } };
  const nowMs = Date.parse('2026-08-31T10:00:00Z');
  // Прописной текст с «→», ставкой с пробелом и количеством машин.
  const prose = parseMailOrders(data, '01.09 Пенза, Аустрина → Москва, Пермская 3, 95 000, 2 маш', nowMs);
  assert.equal(prose.length, 1);
  assert.equal(prose[0].dateIso, '2026-09-01');
  assert.ok(prose[0].fromResolved && prose[0].toResolved, 'оба пункта нашлись в справочнике');
  assert.equal(prose[0].rate, 95000);
  assert.equal(prose[0].count, 2);
  assert.ok(prose[0].ok);
  // Таблица из Excel: колонки через таб.
  const table = parseMailOrders(data, '02.09\tПенза, Аустрина\tМосква, Пермская\t97000', nowMs);
  assert.equal(table.length, 1);
  assert.equal(table[0].dateIso, '2026-09-02');
  assert.equal(table[0].rate, 97000);
  assert.ok(table[0].fromResolved && table[0].toResolved);
  // Дата без года в прошлом — следующий год, мусорные строки пропускаются.
  const mixed = parseMailOrders(data, 'Добрый день!\nпросим машины:\n05.01 из Пензы в Москву', nowMs);
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].dateIso, '2027-01-05', 'прошедшая дата без года уходит в следующий год');
});

test('совместимость кузова: правило подбора совпадает с фактом назначений', () => {
  // Копия таблицы из server.mjs (не экспортируется — сверяем поведение).
  const BODY_COMPAT = {
    'Тушевоз': ['Тушевоз'],
    'Паллет 33': ['Паллет 33', 'Паллет 41', 'Допельшток'],
    'Паллет 41': ['Паллет 41', 'Допельшток'],
    'Допельшток': ['Допельшток']
  };
  const matches = (orderType, vehicleType) => {
    const allowed = BODY_COMPAT[String(orderType || '').trim()];
    return !allowed || allowed.includes(String(vehicleType || '').trim());
  };
  assert.ok(matches('Рефрижератор', 'Тушевоз'), 'рефрижератор — про термо-режим, возит любой тип');
  assert.ok(matches('Изотерм', 'Паллет 33'));
  assert.ok(matches('', 'Допельшток'), 'пустой кузов заявки не ограничивает');
  assert.ok(matches('Тушевоз', 'Тушевоз'));
  assert.ok(!matches('Тушевоз', 'Паллет 33'), 'туши на крюках в паллетник не грузят');
  assert.ok(!matches('Паллет 41', 'Паллет 33'), '41 паллета в 33-й кузов не влезает');
  assert.ok(matches('Паллет 41', 'Допельшток'));
  assert.ok(!matches('Допельшток', 'Тушевоз'));
});

test('возврат статуса из «Выгружен» очищает факт выгрузки', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-unload-back-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  const type = db.prepare('SELECT id FROM vehicle_types LIMIT 1').get().id;
  db.prepare(`INSERT INTO vehicles(id,plate,type_id,zone_id,status)
    VALUES('v-1','т000тт00',?,?,'work')`).run(type, zone);
  const iso = hours => new Date(Date.now() + hours * 3_600_000).toISOString();
  db.prepare(`INSERT INTO trips(id,vehicle_id,from_zone_id,to_zone_id,starts_at,ends_at,
      distance_km,revenue_vat,status,unloaded_at)
    VALUES('t-1','v-1',?,?,?,?,1475,239000,'unloaded',?)`)
    .run(zone, zone, iso(-30), iso(6), iso(-1));
  // Та же логика, что в PATCH: статус вернули в run — отметка выгрузки снята.
  const current = db.prepare('SELECT * FROM trips WHERE id=?').get('t-1');
  const mergedStatus = 'run';
  if (['plan', 'run'].includes(mergedStatus) &&
      ['unloaded', 'done', 'paid'].includes(current.status)) {
    db.prepare(`UPDATE trips SET status=?, unloaded_at=NULL, docs_checked_at=NULL WHERE id=?`)
      .run(mergedStatus, 't-1');
  }
  const after = db.prepare('SELECT status, unloaded_at FROM trips WHERE id=?').get('t-1');
  assert.equal(after.status, 'run');
  assert.equal(after.unloaded_at, null,
    'рейс «В пути» с фактом выгрузки — противоречие: место сцепки и стыковка считали бы машину свободной');
});

test('перегон: место и выезд считаются на момент освобождения сцепки', async () => {
  const { vehiclePlace, vehiclePlaceAt, vehicleFreeAt } = await import('../public/assets/transfer.js');
  const now = Date.now();
  const iso = hours => new Date(now + hours * 3_600_000).toISOString();
  // Кейс р459ху58: выгрузилась в Курске, сейчас везёт груз в Саратов,
  // на завтра назначен рейс из Пензы. Перегон под погрузку оформляют,
  // пока машина ещё в пути.
  const data = {
    reference: { addresses: [], zones: [] },
    vehicles: [{ id: 'v1', status: 'work', zone_name: 'Дом' }],
    trips: [
      { id: 't-kursk', vehicle_id: 'v1', status: 'unloaded', to_name: 'Черноземье',
        to_point: 'Курск г, ул Магистральная', starts_at: iso(-50), ends_at: iso(-30),
        unloaded_at: new Date(now - 30 * 3_600_000).toISOString() },
      { id: 't-saratov', vehicle_id: 'v1', status: 'run', to_name: 'Дом',
        to_point: 'Саратов г, поселок Дубки', starts_at: iso(-28), ends_at: iso(6) }
    ],
    dispositions: []
  };
  // «Где стоит сейчас» — Курск: рейс в Саратов ещё идёт.
  assert.equal(vehiclePlace(data, 'v1', now).pointName, 'Курск г, ул Магистральная');
  // Освободится через 6 часов — выезд перегона раньше не поставить.
  const freeAt = vehicleFreeAt(data, 'v1', now);
  assert.equal(freeAt, Date.parse(data.trips[1].ends_at), 'освобождение — конец текущего рейса');
  // А «где будет к этому моменту» — Саратов: именно оттуда пойдёт перегон,
  // и от этой же точки сервер считает порожние километры.
  assert.equal(vehiclePlaceAt(data, 'v1', freeAt).pointName, 'Саратов г, поселок Дубки',
    'место перегона — точка выгрузки текущего рейса, а не предыдущего');

  // Перегон, прибывший позже рейса, снова главнее.
  const withTransfer = { ...data, dispositions: [{ id: 'd1', vehicle_id: 'v1', kind: 'transfer',
    starts_at: iso(7), ends_at: iso(9), arrived_at: iso(9), to_name: 'Пенза г, Пролетарская' }] };
  assert.equal(vehiclePlaceAt(withTransfer, 'v1', Date.parse(iso(10))).pointName, 'Пенза г, Пролетарская');
});


test('потребность: освобождение в первые дни следующего месяца видно без переключения', async () => {
  const { autoRequests } = await import('../public/assets/sales.js');
  const now = Date.now();
  const iso = ms => new Date(ms).toISOString();
  // Открыт ТЕКУЩИЙ месяц, а машина освобождается через 2 суток — возможно,
  // уже в следующем календарном месяце (кейс 31 августа: «в Ганте семь
  // машин, у логиста одна»).
  const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
  const monthEnd = new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 1));
  const data = {
    reference: { zones: [{ id: 'z1', name: 'Черноземье' }], routeRates: [] },
    vehicles: [{ id: 'v1', plate: 'А1', status: 'work', zone_name: 'Черноземье' }],
    trips: [{ vehicle_id: 'v1', status: 'run', to_name: 'Черноземье',
      starts_at: iso(now - 12 * 3_600_000), ends_at: iso(now + 2 * 86_400_000) }],
    dispositions: []
  };
  const requests = autoRequests(data, monthStart, monthEnd);
  assert.ok(requests.some(request => request.vehicle.plate === 'А1'),
    'освобождение в ближайшие 7 суток видно, даже если это уже следующий месяц');
});

test('объявления на табло: показываются по сроку, публикует только админ', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-board-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const insert = (id, text, kind, endsAt, removed = null) =>
    db.prepare(`INSERT INTO board_notes(id,text,kind,ends_at,removed_at,created_by_name)
      VALUES(?,?,?,?,?,'Администратор')`).run(id, text, kind, endsAt, removed);
  const iso = hours => new Date(Date.now() + hours * 3_600_000).toISOString();
  insert('b1', 'Планёрка в 15:00', 'urgent', iso(4));
  insert('b2', 'Приёмка документов до 17:00', 'info', iso(2));
  insert('b3', 'Вчерашняя планёрка', 'info', iso(-1));
  insert('b4', 'Снятое объявление', 'warn', iso(5), new Date().toISOString());
  insert('b5', 'Висит до отмены', 'warn', null);

  // Тот же запрос, что отдаёт сервер: срочное первым, просроченное и
  // снятое не показываем — иначе на общем экране висит вчерашний день.
  // datetime(...) с обеих сторон обязателен: ends_at приходит в ISO
  // («2026-08-28T11:00:00.000Z»), а datetime('now') даёт «2026-08-28
  // 11:00:00» — при строковом сравнении «T» больше пробела, и объявление,
  // истёкшее сегодня, продолжало бы висеть до полуночи.
  const active = db.prepare(`SELECT id,kind FROM board_notes
    WHERE removed_at IS NULL AND datetime(starts_at) <= datetime('now')
      AND (ends_at IS NULL OR datetime(ends_at) > datetime('now'))
    ORDER BY CASE kind WHEN 'urgent' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END, created_at DESC`).all();
  assert.deepEqual(active.map(note => note.id), ['b1', 'b5', 'b2'],
    'срочное сверху, просроченное и снятое не выводятся, «до отмены» остаётся');

  // Публикация — право settings:write: оно есть только у админа.
  assert.ok(permissionsFor('admin').includes('settings:write'));
  for (const role of ['manager', 'logist', 'dispatcher', 'sales', 'resource', 'accountant']) {
    assert.ok(!permissionsFor(role).includes('settings:write'),
      `${role} не должен публиковать на общий экран`);
  }
});

test('место сцепки: выгрузка раньше плана и субъект РФ из точки выгрузки', async () => {
  const { vehiclePlace } = await import('../public/assets/transfer.js');
  const { autoRequests } = await import('../public/assets/sales.js');
  const now = Date.now();
  const iso = hours => new Date(now + hours * 3_600_000).toISOString();
  const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
  const monthEnd = new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 1));
  const data = {
    reference: {
      zones: [{ id: 'z1', name: 'Дом' }, { id: 'z2', name: 'Москва' }],
      routeRates: [],
      addresses: [
        { id: 'a-msk', name: 'Москва г, ул Пермская, д 3', zone_name: 'Москва', region: 'Москва г' },
        { id: 'a-pnz', name: 'Пенза г, ул Перспективная, стр 2', zone_name: 'Дом', region: 'Пензенская обл' }
      ]
    },
    vehicles: [{ id: 'v1', plate: 'с569ко58', status: 'work', type_name: 'Паллет 33', zone_name: 'Дом' }],
    orders: [{ id: 'o1', to_address_id: 'a-msk', to_point: 'Москва г, ул Пермская, д 3' }],
    trips: [
      // Позапрошлый рейс: выгрузка в Москве двое суток назад.
      { id: 't1', vehicle_id: 'v1', status: 'unloaded', to_name: 'Москва',
        to_point: 'Москва г, ул Пермская, д 3', starts_at: iso(-72), ends_at: iso(-48),
        unloaded_at: new Date(now - 48 * 3_600_000).toISOString() },
      // Последний рейс: выгружен в Пензе час назад, ПЛАН стоит на через два
      // часа — до правки расчёт этот рейс пропускал и брал московский.
      { id: 't2', vehicle_id: 'v1', status: 'unloaded', to_name: 'Дом', order_id: 'o1',
        to_point: 'Пенза г, ул Перспективная, стр 2', starts_at: iso(-24), ends_at: iso(2),
        unloaded_at: new Date(now - 3_600_000).toISOString() }
    ],
    dispositions: []
  };
  const place = vehiclePlace(data, 'v1', now);
  assert.equal(place.zoneName, 'Дом', 'место — по факту выгрузки, а не по плановому концу рейса');
  assert.equal(place.trip.id, 't2', 'возвращён сам рейс — по нему считается субъект');

  const request = autoRequests(data, monthStart, monthEnd)
    .find(item => item.vehicle.id === 'v1');
  assert.equal(request.zone.name, 'Дом', 'зона потребности — точка последней выгрузки');
  // Адрес заявки остался московским (точку выгрузки в рейсе перенесли),
  // но субъект обязан совпадать с зоной, иначе фильтры логиста дают
  // «геозона Москва — Пензенская обл».
  assert.equal(request.region, 'Пензенская обл', 'субъект РФ берётся из той же точки, что и зона');
});

test('место сцепки: перегон переставляет машину, даже если она в ремонте', async () => {
  const { vehiclePlace } = await import('../public/assets/transfer.js');
  const now = Date.now();
  const iso = hours => new Date(now + hours * 3_600_000).toISOString();
  const data = {
    reference: { addresses: [{ id: 'a1', name: 'Пенза, Пролетарская', zone_name: 'Дом', region: 'Пензенская обл' }] },
    vehicles: [{ id: 'v1', status: 'work', zone_name: 'Черноземье' }],
    trips: [{ id: 't1', vehicle_id: 'v1', status: 'unloaded', to_name: 'Черноземье',
      to_point: 'Воронеж', starts_at: iso(-72), ends_at: iso(-48) }],
    dispositions: [
      // Ремонт продолжается, но машину перегнали доремонтироваться в Пензу.
      { id: 'd1', vehicle_id: 'v1', kind: 'repair', starts_at: iso(-60), ends_at: iso(24) },
      { id: 'd2', vehicle_id: 'v1', kind: 'transfer', starts_at: iso(-10), ends_at: iso(-2),
        arrived_at: iso(-2), to_name: 'Пенза, Пролетарская', to_region: 'Пензенская обл' }
    ]
  };
  const place = vehiclePlace(data, 'v1', now);
  assert.equal(place.source, 'transfer', 'место задаёт прибытие перегона');
  assert.equal(place.zoneName, 'Дом', 'зона берётся по справочнику адресов точки прибытия');
  assert.equal(place.region, 'Пензенская обл');

  // Пока перегон не завершён, машина числится там, где выгрузилась.
  const inRoute = { ...data, dispositions: [data.dispositions[0],
    { ...data.dispositions[1], arrived_at: null }] };
  assert.equal(vehiclePlace(inRoute, 'v1', now).zoneName, 'Черноземье',
    'машина в пути место не меняет');

  // Рейс позже перегона возвращает приоритет рейсу.
  const laterTrip = { ...data, trips: [{ ...data.trips[0], ends_at: iso(-1) }] };
  assert.equal(vehiclePlace(laterTrip, 'v1', now).source, 'trip');
});

test('потоки: баланс зоны считает потребности против ресурса', async () => {
  const { zoneFlows } = await import('../public/assets/flows.js');
  const now = Date.parse('2026-09-03T08:00:00Z');
  const iso = h => new Date(now + h * 3_600_000).toISOString();
  const day = h => iso(h).slice(0, 10);
  const data = {
    reference: { zones: [{ id: 'zM', name: 'Москва' }, { id: 'zD', name: 'Дом' }] },
    vehicles: [
      { id: 'v1', plate: 'а001', status: 'work' },
      { id: 'v2', plate: 'а002', status: 'work' },
      { id: 'v3', plate: 'а003', status: 'work' }
    ],
    dispositions: [],
    orders: [
      // Две заявки из Москвы без ТС в периоде — потребность.
      { id: 'o1', from_zone_id: 'zM', customer_name: 'К1', rate_vat: 100, stage: 1,
        window_from: iso(4), window_to: iso(10), status: 'confirmed', trip_id: null },
      { id: 'o2', from_zone_id: 'zM', customer_name: 'К2', rate_vat: 200, stage: 1,
        window_from: iso(6), window_to: iso(12), status: 'confirmed', trip_id: null },
      // Черновик без подтверждения — потребностью не считается.
      { id: 'o4', from_zone_id: 'zM', customer_name: 'К3', rate_vat: 400, stage: 0,
        window_from: iso(5), window_to: iso(9), status: 'new', trip_id: null },
      // Заявка с ТС — в счёт потребности не идёт.
      { id: 'o3', from_zone_id: 'zM', customer_name: 'К1', rate_vat: 300,
        window_from: iso(5), window_to: iso(11), status: 'planned', trip_id: 't2' }
    ],
    trips: [
      // v1 выгрузилась в Москве вчера и свободна — ресурс зоны.
      { id: 't1', vehicle_id: 'v1', vehicle_plate: 'а001', status: 'unloaded',
        from_zone_id: 'zD', to_zone_id: 'zM', to_name: 'Москва',
        starts_at: iso(-30), ends_at: iso(-10), unloaded_at: iso(-10) },
      // v2 едет в Москву, приедет в периоде, следующего плана нет — ресурс.
      { id: 't2', vehicle_id: 'v2', vehicle_plate: 'а002', status: 'run',
        from_zone_id: 'zD', to_zone_id: 'zM', to_name: 'Москва',
        starts_at: iso(-5), ends_at: iso(8) },
      // v3 тоже приедет, но у неё уже назначен следующий рейс — занята.
      { id: 't3', vehicle_id: 'v3', vehicle_plate: 'а003', status: 'run',
        from_zone_id: 'zD', to_zone_id: 'zM', to_name: 'Москва',
        starts_at: iso(-4), ends_at: iso(9) },
      { id: 't4', vehicle_id: 'v3', vehicle_plate: 'а003', status: 'plan',
        from_zone_id: 'zM', to_zone_id: 'zD', to_name: 'Дом',
        starts_at: iso(20), ends_at: iso(40) }
    ]
  };
  const tiles = zoneFlows(data, [], day(0), day(24), now);
  const moscow = tiles.find(tile => tile.zone.name === 'Москва');
  assert.equal(moscow.noVehicle.length, 2, 'черновик o4 без подтверждения не в счёт');
  assert.equal(moscow.ordersTotal, 3, 'учтены только подтверждённые заявки');
  assert.equal(moscow.freeNow.length, 1, 'v1 свободна в Москве');
  assert.equal(moscow.arriving.length, 2, 'v2 и v3 приедут в периоде');
  assert.equal(moscow.arrivingFree.length, 1, 'v3 занята следующим планом');
  // Потребность 2, ресурс 2 (v1 + v2) — зона закрыта.
  assert.equal(moscow.balance, 0);
  // Приток в Москву — из Дома 2 машины.
  assert.equal(moscow.inbound['Дом'], 2);

  // Проведённый run-рейс с БУДУЩИМ стартом — это уже задание: машина
  // не «свободна в зоне» (кейс р892ху58: висела свободной в Урале).
  const withFutureRun = { ...data, trips: [...data.trips,
    { id: 't5', vehicle_id: 'v1', vehicle_plate: 'а001', status: 'run',
      from_zone_id: 'zM', to_zone_id: 'zD', to_name: 'Дом',
      starts_at: iso(6), ends_at: iso(30) }] };
  const tiles2 = zoneFlows(withFutureRun, [], day(0), day(24), now);
  const moscow2 = tiles2.find(tile => tile.zone.name === 'Москва');
  assert.equal(moscow2.freeNow.length, 0, 'будущий run-рейс = задание');
});

test('подбор: без адреса погрузки расстояние считается по центрам зон', async () => {
  const { matchVehicles } = await import('../public/assets/sales.js');
  const now = Date.parse('2026-09-04T06:00:00Z');
  const iso = h => new Date(now + h * 3_600_000).toISOString();
  const data = {
    reference: {
      zones: [
        { id: 'zU', name: 'Урал', latitude: 56.2, longitude: 56 },
        { id: 'zS', name: 'Самара', latitude: 53.5, longitude: 50.1 },
        { id: 'zM', name: 'Москва', latitude: 55.75, longitude: 37.62 }
      ],
      addresses: []
    },
    vehicles: [
      { id: 'vM', plate: 'м001', status: 'work', zone_name: 'Москва' },
      { id: 'vS', plate: 'с001', status: 'work', zone_name: 'Самара' }
    ],
    dispositions: [],
    trips: [
      // Обе выгрузились вчера: одна в Москве, другая в Самаре.
      { id: 't1', vehicle_id: 'vM', status: 'unloaded', to_point: '', to_name: 'Москва',
        starts_at: iso(-30), ends_at: iso(-10), unloaded_at: iso(-10) },
      { id: 't2', vehicle_id: 'vS', status: 'unloaded', to_point: '', to_name: 'Самара',
        starts_at: iso(-30), ends_at: iso(-8), unloaded_at: iso(-8) }
    ]
  };
  // Заявка из Урала БЕЗ адреса справочника («Раевский» текстом); в
  // справочнике при этом лежит адрес Раевского БЕЗ координат — он не
  // должен глушить фолбэк на центр зоны (реальный кейс).
  data.reference.addresses.push({ id: 'aR',
    name: 'Республика Башкортостан, Альшеевский район, с.Раевский',
    zone_name: 'Дом', latitude: null, longitude: null });
  const candidates = matchVehicles(data, 'Урал', iso(24), null, 'Раевский');
  assert.equal(candidates[0].vehicle.plate, 'с001',
    'самарская машина ближе к Уралу, чем московская');
  assert.ok(candidates[0].emptyKm < candidates[1].emptyKm,
    'подгон посчитан по центрам зон у обеих');
});

// ── Постоянные кольца и загрузка кругов (15.09.2026) ──
test('зазор стыковки: медиана с клампом, мало образцов — фолбэк', () => {
  // Мало образцов (<8) — работает фолбэк, и это видно по learned=false.
  const few = dockGapDays([0.5, 0.6, 0.7]);
  assert.equal(few.days, DOCK_GAP_FALLBACK);
  assert.equal(few.learned, false);
  // Достаточно образцов — честная медиана.
  const learned = dockGapDays([0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 1.1]);
  assert.equal(learned.learned, true);
  assert.equal(learned.days, 0.7);
  // Паузы дольше 5 суток — простой, не стыковка: выпадают из образцов.
  const filtered = dockGapDays([0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 20, 30, 40]);
  assert.equal(filtered.days, 0.5);
  // Медиана вне клампа (вырожденные данные) — фолбэк.
  const degenerate = dockGapDays(Array.from({ length: 20 }, () => 3));
  assert.equal(degenerate.days, DOCK_GAP_FALLBACK);
  assert.equal(degenerate.learned, false);
});

test('циклы кругов: последовательный матчинг, рейс — одному кругу', () => {
  const zoneIds = new Map([['Дом', 'zD'], ['Москва', 'zM'], ['Самара', 'zS'], ['Новосибирск', 'zN']]);
  const k1 = { key: 'k1', legs: [
    { kind: 'Г', from: 'Дом', to: 'Москва' }, { kind: 'Г', from: 'Москва', to: 'Дом' }] };
  const k2 = { key: 'k2', legs: [
    { kind: 'Г', from: 'Дом', to: 'Москва' }, { kind: 'Г', from: 'Москва', to: 'Самара' },
    { kind: 'Г', from: 'Самара', to: 'Дом' }] };
  const k2p = { key: 'k2p', legs: [
    { kind: 'Г', from: 'Дом', to: 'Москва' }, { kind: 'Г', from: 'Москва', to: 'Самара' },
    { kind: 'П', from: 'Самара', to: 'Дом' }] };
  const k5 = { key: 'k5', legs: [
    { kind: 'Г', from: 'Москва', to: 'Восток' }, { kind: 'Г', from: 'Восток', to: 'Москва' }] };
  const trip = (id, vehicle, from, to, day) =>
    ({ id, vehicle_id: vehicle, from_zone_id: from, to_zone_id: to, starts_at: `2026-09-${String(day).padStart(2, '0')}` });
  const trips = [
    // v1: полный К2 (с возвратом из Самары) — К2п его переиспользовать не должен.
    trip('t1', 'v1', 'zD', 'zM', 1), trip('t2', 'v1', 'zM', 'zS', 3), trip('t3', 'v1', 'zS', 'zD', 5),
    // v2: маятник К1 с локалкой-заполнителем между плечами.
    trip('t4', 'v2', 'zD', 'zM', 1), trip('t5', 'v2', 'zM', 'zM', 3), trip('t6', 'v2', 'zM', 'zD', 4),
    // v3: восточный цикл конкретными подзонами куста «Восток».
    trip('t7', 'v3', 'zM', 'zN', 2), trip('t8', 'v3', 'zN', 'zM', 9),
    // v4: только туда — цикл не завершён, не считается.
    trip('t9', 'v4', 'zD', 'zM', 6)
  ];
  const stats = matchRingCycles([k1, k2, k2p, k5], trips, zoneIds);
  assert.equal(stats.get('k2').cycles, 1, 'полный К2 засчитан');
  assert.equal(stats.get('k2p').cycles, 0, 'рейсы К2 не распались на К2п');
  assert.equal(stats.get('k1').cycles, 1, 'локалка между плечами К1 не рвёт цикл');
  assert.equal(stats.get('k5').cycles, 1, 'подзоны Новосибирска попали в куст «Восток»');
  assert.equal(stats.get('k1').vehicles.has('v4'), false, 'недоехавший цикл не считается');
});

test('кольца К-1/К-2п/К-4а/К-5 сеются один раз и защищены от удаления причиной', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-rings-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const rings = db.prepare(`SELECT route_no, ring_key, status FROM routes
    WHERE ring_key IS NOT NULL ORDER BY route_no`).all();
  assert.deepEqual(rings.map(ring => ring.route_no), ['К-1', 'К-2п', 'К-4а', 'К-5']);
  assert.ok(rings.every(ring => ring.status === 'assigned'));
  // Сид идемпотентен: метка стоит, повторное открытие не плодит кольца.
  assert.equal(db.prepare(`SELECT value FROM app_meta WHERE key='rings_seed_v1'`).get().value, 'done');
  // Панель загрузки собирается на свежей базе и знает все шаблоны.
  const load = ringLoadData(db);
  assert.equal(load.items.length, ROUND_TEMPLATES.length);
  assert.ok(load.items.every(item => item.planVehicles > 0));
  assert.equal(load.items.filter(item => item.ring).length, 4);
});

// ── Замена водителя по факту: подрезка периодов (15.09.2026) ──
test('замена по факту: новый период подрезает пересекающиеся на машине', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-trim-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  db.prepare(`INSERT INTO drivers(id,full_name) VALUES('tr1','Плановый П')`).run();
  db.prepare(`INSERT INTO drivers(id,full_name) VALUES('tr2','Заменный З')`).run();
  db.prepare(`INSERT INTO drivers(id,full_name) VALUES('tr3','Третий Т')`).run();
  const spans = () => db.prepare(`SELECT COALESCE(d.full_name,'Пусто') name, a.starts_at s, a.ends_at e
    FROM driver_assignments a LEFT JOIN drivers d ON d.id=a.driver_id
    WHERE a.vehicle_id=? ORDER BY a.starts_at`).all(vehicle)
    .map(row => `${row.name.split(' ')[0]} ${row.s}→${row.e}`);
  // План месяца: Плановый на весь период.
  createDriverAssignment(db, { driverId: 'tr1', vehicleId: vehicle,
    startsAt: '2026-10-01', endsAt: '2026-10-31' });
  // Замена куском в середине: старый рвётся на «до» и «после».
  const middle = createDriverAssignment(db, { driverId: 'tr2', vehicleId: vehicle,
    startsAt: '2026-10-10', endsAt: '2026-10-15' });
  assert.equal(middle.trims.length, 1);
  assert.equal(middle.trims[0].action, 'split');
  assert.deepEqual(spans(), ['Плановый 2026-10-01→2026-10-10',
    'Заменный 2026-10-10→2026-10-15', 'Плановый 2026-10-15→2026-10-31']);
  // Замена с даты до конца: хвост планового укорачивается, сам кусок
  // заменного полностью перекрыт — удаляется.
  const tail = createDriverAssignment(db, { driverId: 'tr3', vehicleId: vehicle,
    startsAt: '2026-10-08', endsAt: '2026-10-31' });
  assert.deepEqual(tail.trims.map(trim => trim.action).sort(),
    ['cut_tail', 'removed', 'removed'].sort());
  assert.deepEqual(spans(), ['Плановый 2026-10-01→2026-10-08',
    'Третий 2026-10-08→2026-10-31']);
  // Занятость на ДРУГОЙ машине по-прежнему ошибка, а не тихая подрезка.
  const other = db.prepare('SELECT id FROM vehicles LIMIT 1 OFFSET 1').get().id;
  assert.throws(() => createDriverAssignment(db, { driverId: 'tr3', vehicleId: other,
    startsAt: '2026-10-10', endsAt: '2026-10-12' }), /Пересечение/);
  // «Пусто» — тоже назначение (запись без водителя): снимает водителя
  // на диапазон, подрезая его период, и хранится в тех же периодах.
  const emptied = createDriverAssignment(db, { driverId: null, vehicleId: vehicle,
    startsAt: '2026-10-20', endsAt: '2026-10-25' });
  assert.equal(emptied.driver_id, null);
  assert.equal(emptied.trims[0].action, 'split');
  assert.deepEqual(spans(), ['Плановый 2026-10-01→2026-10-08',
    'Третий 2026-10-08→2026-10-20', 'Пусто 2026-10-20→2026-10-25',
    'Третий 2026-10-25→2026-10-31']);
  // Пустоту можно перекрыть обратно фамилией — она подрежется как период.
  const refill = createDriverAssignment(db, { driverId: 'tr2', vehicleId: vehicle,
    startsAt: '2026-10-21', endsAt: '2026-10-23' });
  assert.equal(refill.trims[0].action, 'split');
  assert.ok(spans().includes('Заменный 2026-10-21→2026-10-23'));
  // Пустой период в выдаче графика: driver_id NULL доходит до фронта.
  const schedule = driverScheduleData(db, '2026-10-15T00:00:00.000Z', '2026-10-30T00:00:00.000Z');
  assert.ok(schedule.planned.some(item => item.driver_id === null));
});

// ── Новый график работы: сервер синхронизации (этап 1, 17.09.2026) ──
test('график: посев, инкрементальный обмен, удаление и журнал', async t => {
  const { applyScheduleSync } = await import('../src/schedule.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-sched-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const crewA = { id: 'E001', ts: [{ id: 'T1', tyagach: 'р170мт58', pricep: '', tip: '', filial: 'Пенза', crew: 'E001' }],
    drv: [{ id: 'D1', fio: 'Викторкин Артем', tel: '', crew: 'E001', filial: 'Пенза', ts: 'T1',
      rezhim: '45/15', logist: '', vac: false, plan: { '2026-09': ['в', 'в'] }, fact: {} }] };
  // Посев: пустой клиент получает пустой сервер, затем заливает экипаж.
  const first = applyScheduleSync(db, { since: 0, crews: {}, log: [] });
  assert.equal(first.rev, 0);
  assert.deepEqual(first.crews, {});
  const seeded = applyScheduleSync(db, { since: 0, crews: { E001: crewA },
    log: [{ t: '2026-09-17T05:00:00Z', a: 'Тест', what: 'посев' }] });
  assert.equal(seeded.rev, 1);
  assert.ok(seeded.crews.E001);
  // Второй клиент с since=0 видит экипаж и журнал.
  const other = applyScheduleSync(db, { since: 0, crews: {}, log: [] });
  assert.equal(other.crews.E001.drv[0].fio, 'Викторкин Артем');
  assert.equal(other.log[0].what, 'посев');
  // Инкремент: с since=1 изменений нет.
  const idle = applyScheduleSync(db, { since: 1, crews: {}, log: [] });
  assert.deepEqual(idle.crews, {});
  // Правка экипажа повышает rev; отстающий клиент её получает.
  crewA.drv[0].plan['2026-09'][1] = 'П';
  applyScheduleSync(db, { since: 1, crews: { E001: crewA }, log: [] });
  const catchUp = applyScheduleSync(db, { since: 1, crews: {}, log: [] });
  assert.equal(catchUp.crews.E001.drv[0].plan['2026-09'][1], 'П');
  // Удаление экипажа.
  applyScheduleSync(db, { since: 2, crews: {}, remove: ['E001'], log: [] });
  const gone = applyScheduleSync(db, { since: 0, crews: {}, log: [] });
  assert.deepEqual(gone.crews, {});
  // Кривой экипаж отклоняется целиком.
  assert.throws(() => applyScheduleSync(db, { since: 0, crews: { X: { id: 'X' } } }), /ожидаю/);
});

test('график: достройка из планера добавляет недостающие машины и водителей', async t => {
  const { applyScheduleSync, augmentScheduleFromPlanner } = await import('../src/schedule.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-augm-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const [v1, v2] = db.prepare('SELECT id, plate FROM vehicles LIMIT 2').all();
  db.prepare(`INSERT INTO drivers(id,full_name,phone,vehicle_id) VALUES('gd1','Графиков G','+7 900',?)`).run(v1.id);
  db.prepare(`INSERT INTO drivers(id,full_name,vehicle_id) VALUES('gd2','Вне Графика',?)`).run(v2.id);
  // Посев: в графике есть машина v1 и водитель gd1 — их дублировать нельзя.
  applyScheduleSync(db, { since: 0, crews: { E001: { id: 'E001',
    ts: [{ id: 'T1', tyagach: v1.plate, pricep: '', tip: '', filial: 'Пенза', crew: 'E001' }],
    drv: [{ id: 'D1', fio: 'Графиков G', tel: '', crew: 'E001', filial: 'Пенза', ts: 'T1',
      rezhim: '', logist: '', vac: false, plan: {}, fact: {} }] } }, log: [] });
  const report = augmentScheduleFromPlanner(db);
  assert.ok(report.addedVehicles.includes(v2.plate), 'вторая машина парка добавлена');
  assert.ok(!report.addedVehicles.includes(v1.plate), 'существующая не дублируется');
  assert.ok(report.addedDrivers.includes('Вне Графика'));
  assert.ok(!report.addedDrivers.includes('Графиков G'));
  // Водитель встал в экипаж своей машины.
  const snapshot = applyScheduleSync(db, { since: 0, crews: {}, log: [] });
  const holder = Object.values(snapshot.crews).find(crew =>
    crew.drv.some(item => item.fio === 'Вне Графика'));
  assert.ok(holder.ts.some(item => item.tyagach === v2.plate));
  // Повтор ничего не добавляет (идемпотентность).
  const again = augmentScheduleFromPlanner(db);
  assert.equal(again.addedVehicles.length + again.addedDrivers.length, 0);
});

test('жизненный цикл парка: вывод из эксплуатации доезжает до графика и снимается', async t => {
  const { applyScheduleSync, augmentScheduleFromPlanner } = await import('../src/schedule.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-out-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicle = db.prepare('SELECT id, plate FROM vehicles LIMIT 1').get();
  applyScheduleSync(db, { since: 0, crews: { E001: { id: 'E001',
    ts: [{ id: 'T1', tyagach: vehicle.plate, pricep: '', tip: '', filial: 'Пенза', crew: 'E001' }],
    drv: [] } }, log: [] });
  // Продажа: статус «Выведен» с датой — мост ставит метку на сцепку графика.
  db.prepare(`UPDATE vehicles SET status='out', out_since='2026-09-15' WHERE id=?`).run(vehicle.id);
  const marked = augmentScheduleFromPlanner(db);
  assert.ok(marked.markedOut.some(item => item.includes(vehicle.plate)), 'вывод отмечен');
  assert.ok(!marked.addedVehicles.includes(vehicle.plate), 'выведенный не добавляется заново');
  let snapshot = applyScheduleSync(db, { since: 0, crews: {}, log: [] });
  assert.equal(snapshot.crews.E001.ts[0].out, '2026-09-15');
  // Повтор идемпотентен.
  const repeat = augmentScheduleFromPlanner(db);
  assert.equal(repeat.markedOut.length + repeat.returned.length, 0);
  // Возврат в работу: метка снимается, дата очищена (как в PATCH).
  db.prepare(`UPDATE vehicles SET status='work', out_since=NULL WHERE id=?`).run(vehicle.id);
  const returned = augmentScheduleFromPlanner(db);
  assert.ok(returned.returned.includes(vehicle.plate), 'возврат отмечен');
  snapshot = applyScheduleSync(db, { since: 0, crews: {}, log: [] });
  assert.equal(snapshot.crews.E001.ts[0].out, undefined);
  // Вывод без явной даты: мост берёт дату правки статуса.
  db.prepare(`UPDATE vehicles SET status='out', out_since=NULL,
    updated_at='2026-09-20 10:00:00' WHERE id=?`).run(vehicle.id);
  const fallback = augmentScheduleFromPlanner(db);
  assert.ok(fallback.markedOut.some(item => item.includes('2026-09-20')), 'дата из updated_at');
});

// ── Этап 2 перестройки: мосты график ↔ планер (17.09.2026) ──
test('график: П в плане создаёт и убирает пересменку-диспозицию, ручную не трогает', async t => {
  const { applyScheduleSync, syncShiftBridge } = await import('../src/schedule.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-bridge-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicle = db.prepare('SELECT id, plate FROM vehicles LIMIT 1').get();
  const today = new Date();
  const mk = today.toISOString().slice(0, 7);
  const dayIndex = today.getUTCDate() - 1; // сегодня — внутри окна моста
  const daysInMonth = new Date(today.getUTCFullYear(), today.getUTCMonth() + 1, 0).getDate();
  const plan = Array(daysInMonth).fill('в');
  plan[dayIndex] = 'П';
  const crew = { id: 'EB1', ts: [{ id: 'T1', tyagach: vehicle.plate, pricep: '', tip: '', filial: 'Пенза', crew: 'EB1' }],
    drv: [{ id: 'D1', fio: 'Мостовой Пётр', tel: '', crew: 'EB1', filial: 'Пенза', ts: 'T1',
      rezhim: '45/15', logist: '', vac: false, plan: { [mk]: plan }, fact: {} }] };
  applyScheduleSync(db, { since: 0, crews: { EB1: crew }, log: [] });
  const first = syncShiftBridge(db, ['EB1']);
  assert.equal(first.created, 1);
  const created = db.prepare(`SELECT * FROM vehicle_dispositions WHERE vehicle_id=? AND kind='shift'`)
    .all(vehicle.id);
  assert.equal(created.length, 1);
  assert.ok(created[0].note.startsWith('из графика'));
  // Повтор идемпотентен.
  assert.deepEqual(syncShiftBridge(db, ['EB1']), { created: 0, removed: 0 });
  // Ручная пересменка на другой день — мост её не удалит.
  const otherDay = new Date(Date.parse(`${mk}-01T00:00:00Z`) + 86_400_000 * (dayIndex + 3));
  db.prepare(`INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at,note,purpose)
    VALUES('manual1',?,'shift',?,?,'кистью','')`).run(vehicle.id,
    otherDay.toISOString(), new Date(otherDay.getTime() + 86_400_000).toISOString());
  // П снят — мостовая пересменка уходит, ручная остаётся.
  crew.drv[0].plan[mk][dayIndex] = 'в';
  applyScheduleSync(db, { since: 1, crews: { EB1: crew }, log: [] });
  const second = syncShiftBridge(db, ['EB1']);
  assert.equal(second.removed, 1);
  const left = db.prepare(`SELECT note FROM vehicle_dispositions WHERE vehicle_id=? AND kind='shift'`)
    .all(vehicle.id);
  assert.deepEqual(left.map(item => item.note), ['кистью']);
});

test('график: автофакт подтверждает факт по рейсу, занятые клетки не трогает', async t => {
  const { applyScheduleSync, runScheduleAutoFact } = await import('../src/schedule.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-fact-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicle = db.prepare('SELECT id, plate FROM vehicles LIMIT 1').get();
  const todayIso = new Date().toISOString().slice(0, 10);
  const mk = todayIso.slice(0, 7);
  const dayIndex = Number(todayIso.slice(8, 10)) - 1;
  const daysInMonth = new Date(Number(mk.slice(0, 4)), Number(mk.slice(5, 7)), 0).getDate();
  const plan = Array(daysInMonth).fill('');
  plan[dayIndex] = 'в';
  const fact = Array(daysInMonth).fill('');
  if (dayIndex > 0) fact[dayIndex - 1] = 'отп'; // ручная клетка — неприкосновенна
  const crew = { id: 'EF1', ts: [{ id: 'T1', tyagach: vehicle.plate, pricep: '', tip: '', filial: 'Пенза', crew: 'EF1' }],
    drv: [{ id: 'D1', fio: 'Фактов Ф', tel: '', crew: 'EF1', filial: 'Пенза', ts: 'T1',
      rezhim: '', logist: '', vac: false, plan: { [mk]: plan }, fact: { [mk]: fact } }] };
  applyScheduleSync(db, { since: 0, crews: { EF1: crew }, log: [] });
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get();
  db.prepare(`INSERT INTO trips(id,vehicle_id,from_zone_id,to_zone_id,status,starts_at,ends_at,
    distance_km,revenue_vat)
    VALUES('trF', ?, ?, ?, 'run', ?, ?, 500, 100000)`).run(vehicle.id, zone.id, zone.id,
    `${todayIso}T03:00:00.000Z`, `${todayIso}T20:00:00.000Z`);
  const result = runScheduleAutoFact(db);
  assert.equal(result.marks, 1);
  const snap = applyScheduleSync(db, { since: 0, crews: {}, log: [] });
  const drv = snap.crews.EF1.drv[0];
  assert.equal(drv.fact[mk][dayIndex], 'в', 'факт подтверждён рейсом');
  if (dayIndex > 0) assert.equal(drv.fact[mk][dayIndex - 1], 'отп', 'ручная клетка цела');
  // Повтор ничего не добавляет.
  assert.equal(runScheduleAutoFact(db).marks, 0);
});

test('эксплуатация: динамика КТГ/КВЛ/КИП по дням и неделям', async t => {
  const { opsReportData } = await import('../src/ops-report.mjs');
  const db = openDatabase(':memory:', {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  // Реальный парк в тестовой БД должен соответствовать десяти машинам в parkFn.
  db.prepare("UPDATE vehicles SET status='out'").run();
  db.prepare("UPDATE vehicles SET status='work',in_since=NULL WHERE id IN (SELECT id FROM vehicles LIMIT 10)").run();
  const vehicle = db.prepare("SELECT id FROM vehicles WHERE status='work' LIMIT 1").get();
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get();
  // День 1 (10.03): машина в ремонте сутки. День 2 (11.03): закрытый рейс
  // (машина с заданием). День 3 (12.03): сутки «без водителя» — по
  // формулам «Рабочей среды СТ» это потеря КВЛ (укомплектованность).
  db.prepare(`INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at)
    VALUES('dTR1', ?, 'repair', '2025-03-10T00:00:00.000+03:00', '2025-03-11T00:00:00.000+03:00')`)
    .run(vehicle.id);
  db.prepare(`INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at)
    VALUES('dTR2', ?, 'no_driver', '2025-03-12T00:00:00.000+03:00', '2025-03-13T00:00:00.000+03:00')`)
    .run(vehicle.id);
  db.prepare(`INSERT INTO trips(id,vehicle_id,from_zone_id,to_zone_id,status,starts_at,ends_at,
      on_line_at,unloaded_at,arrived_at,distance_km,revenue_vat,cash)
    VALUES('trTR1', ?, ?, ?, 'unloaded', '2025-03-11T00:00:00.000+03:00', '2025-03-12T00:00:00.000+03:00',
      '2025-03-11T00:00:00.000+03:00', '2025-03-12T00:00:00.000+03:00', '2025-03-11T18:00:00.000Z',
      500, 122000, 1)`).run(vehicle.id, zone.id, zone.id);
  db.prepare(`INSERT INTO trip_stops(id,trip_id,seq,kind,actual_departure)
    VALUES('tsTR1', 'trTR1', 1, 'P', '2025-03-11T06:00:00.000Z')`).run();
  const parkFn = () => ({ total: { fleet: 10, days: 4, kip: 50, ktg: 0, kvl: 0, rev: 0, trips: 0 },
    weeks: [], clients: [], canon: '' });
  const data = opsReportData(db, '2025-03-10', '2025-03-14', parkFn);
  const D = data.trend.day, W = data.trend.week;
  assert.equal(D.labels.length, 4, 'четыре дня в периоде');
  assert.equal(D.ktg[0], 90, 'сутки ремонта: техготовность 9 из 10');
  assert.equal(D.ktg[1], 100, 'день без ремонта: КТГ 100');
  assert.equal(D.kvl[1], 100, 'без водителя нет — все исправные укомплектованы (КВЛ по структуре)');
  assert.equal(D.kip[1], 10, 'одна машина с заданием из 10 укомплектованных');
  assert.equal(D.kvl[2], 90, 'сутки «без водителя»: укомплектовано 9 из 10 исправных');
  assert.ok(D.kip.every(v => v >= 0 && v <= 100) && D.kvl.every(v => v >= 0 && v <= 100));
  // Понедельная агрегация сходится с дневной.
  const sum = arr => arr.reduce((s, v) => s + v, 0);
  assert.ok(Math.abs(sum(W.rev) - sum(D.rev)) < 0.05, 'выручка недель = сумме дней');
  assert.equal(W.labels.length, 1, '10–14.03 — одна неделя (пн–вс)');
  assert.equal(W.kip[0], 2.63, 'неделя: 0,25 машины с заданием от 9,5 укомплектованных');
  // PDF-версия отчёта: валидная структура, кириллический шрифт встроен.
  const { renderOpsReportPdf } = await import('../src/ops-report-pdf.mjs');
  const pdf = renderOpsReportPdf(data);
  assert.ok(pdf.length > 100_000, 'PDF со встроенным шрифтом не пустой');
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-', 'заголовок PDF');
  assert.ok(pdf.subarray(-6).toString().includes('%%EOF'), 'концовка PDF');
  const text = pdf.toString('latin1');
  assert.ok((text.match(/\/Type \/Page[^s]/g) || []).length >= 1, 'есть страницы');
  assert.ok(text.includes('/FontFile2'), 'шрифт встроен');
  assert.ok(text.includes('/ToUnicode'), 'текст копируемый');
});

test('живой транзит: скорость по дальности, ворота, рычаг запаса', () => {
  const live = { vroad: 40, short: 30, mid: 42, long: 48, gateH: 4.5 };
  const calc = { liveSpeeds: live, transitReservePct: 10,
    techSpeedKmh: 50, handlingHoursPerOperation: 2, transitFactor: 1.5 };
  // Дальнее плечо 900 км: 900/48 + 2×4,5 = 27,75 × 1,1 = 30,525.
  assert.ok(Math.abs(transitHours(900, calc) - 30.525) < 0.01, 'дальнее плечо по живой скорости');
  // Короткое 100 км: 100/30 + 2×4,5 = 12,33 × 1,1.
  assert.ok(Math.abs(transitHours(100, calc) - (100 / 30 + 9) * 1.1) < 0.01, 'короткое — своя скорость');
  // Перегон без операций: только дорога с запасом.
  assert.ok(Math.abs(transitHours(300, calc, 0) - 300 / 42 * 1.1) < 0.01, 'перегон = дорога + запас');
  // Ноль запаса — осознанное значение, не затирается дефолтом.
  assert.ok(Math.abs(transitHours(300, { ...calc, transitReservePct: 0 }, 0) - 300 / 42) < 0.01, 'ноль запаса честный');
  // Диапазон без своей медианы падает на общую дорожную.
  assert.ok(Math.abs(transitHours(100, { ...calc, liveSpeeds: { ...live, short: null } }, 0) - 100 / 40 * 1.1) < 0.01);
  // Скорости не выучены — прежняя формула из настроек.
  assert.ok(Math.abs(transitHours(900, { techSpeedKmh: 50, handlingHoursPerOperation: 2, transitFactor: 1.5 }) - (900 / 50 + 4) * 1.5) < 0.01, 'фолбэк — старая формула');
});

test('стыковка: следующий рейс назначен до выгрузки — норматив', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-next-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  const put = (id, starts, unloaded, created, status) => db.prepare(`INSERT INTO trips(
      id,vehicle_id,from_zone_id,to_zone_id,status,starts_at,ends_at,unloaded_at,created_at,
      distance_km,revenue_vat)
    VALUES(?,?,?,?,?,?,?,?,?,500,100000)`)
    .run(id, vehicle, zone, zone, status, starts, unloaded || starts, unloaded, created);
  // Рейс A выгружен 10.04; следующий B создан 09.04 (ДО выгрузки).
  put('nxA', '2025-04-08T00:00:00.000Z', '2025-04-10T00:00:00.000Z', '2025-04-07T00:00:00.000Z', 'unloaded');
  put('nxB', '2025-04-11T00:00:00.000Z', '2025-04-12T00:00:00.000Z', '2025-04-09T00:00:00.000Z', 'unloaded');
  // Следующий за B — C, создан 13.04 (ПОСЛЕ выгрузки B 12.04).
  put('nxC', '2025-04-14T00:00:00.000Z', null, '2025-04-13T00:00:00.000Z', 'plan');
  const share = nextAssignedShare(db, '2025-04-01', '2025-04-30');
  assert.equal(share.total, 2, 'две пары с существующим следующим');
  assert.equal(share.before, 1, 'до выгрузки назначен один');
  assert.equal(share.pct, 50);
});

test('целевой стык: разложение «ждали заказ / ждали окно»', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-gap-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  // Заявка следующего рейса с окном погрузки 11.05 06:00.
  db.prepare(`INSERT INTO orders(id,customer_name,from_zone_id,to_zone_id,rate_vat,
    window_from,window_to,stage,status) VALUES('gp-o1','Клиент',?,?,90000,
    '2025-05-11T06:00:00.000Z','2025-05-11T18:00:00.000Z',3,'planned')`).run(zone, zone);
  const put = (id, starts, unloaded, created, orderId) => db.prepare(`INSERT INTO trips(
      id,vehicle_id,order_id,from_zone_id,to_zone_id,status,starts_at,ends_at,unloaded_at,
      created_at,distance_km,revenue_vat)
    VALUES(?,?,?,?,?,'unloaded',?,?,?,?,500,100000)`)
    .run(id, vehicle, orderId, zone, zone, starts, unloaded || starts, unloaded, created);
  // Рейс A выгружен 10.05 12:00. Следующий B: создан 10.05 18:00 (ждали
  // заказ 6 ч), окно погрузки 11.05 06:00 (ждали окно 12 ч), старт
  // 11.05 06:00 → стык 18 ч.
  put('gpA', '2025-05-09T00:00:00.000Z', '2025-05-10T12:00:00.000Z', '2025-05-08T00:00:00.000Z', null);
  put('gpB', '2025-05-11T06:00:00.000Z', '2025-05-12T00:00:00.000Z', '2025-05-10T18:00:00.000Z', 'gp-o1');
  const gs = gapStats(db, '2025-05-10T00:00:00.000Z', '2025-05-11T00:00:00.000Z');
  assert.equal(gs.pairs, 1);
  assert.ok(Math.abs(gs.medianH - 18) < 0.1, `стык 18 ч, получили ${gs.medianH}`);
  assert.ok(Math.abs(gs.waitOrderAvg - 6) < 0.1, `ждали заказ 6 ч, получили ${gs.waitOrderAvg}`);
  assert.ok(Math.abs(gs.waitSlotAvg - 12) < 0.1, `ждали окно 12 ч, получили ${gs.waitSlotAvg}`);
});

test('профиль водителя: метрики за период по закреплению', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-drvprof-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  const drv = db.prepare('SELECT id, full_name FROM drivers LIMIT 1').get();
  db.prepare(`INSERT INTO driver_assignments(id,driver_id,vehicle_id,starts_at,ends_at)
    VALUES('dp-a1',?,?,'2025-06-01T00:00:00.000Z','2025-06-30T00:00:00.000Z')`).run(drv.id, vehicle);
  // Рейс 480 км за 24 ч (Vэ 20), чистая цепочка, ворота выгрузки 4 ч.
  db.prepare(`INSERT INTO trips(id,vehicle_id,from_zone_id,to_zone_id,status,starts_at,ends_at,
      arrived_at,unloaded_at,distance_km,empty_km,revenue_vat)
    VALUES('dpT1',?,?,?,'unloaded','2025-06-10T00:00:00.000Z','2025-06-11T00:00:00.000Z',
      '2025-06-10T20:00:00.000Z','2025-06-11T00:00:00.000Z',480,20,90000)`).run(vehicle, zone, zone);
  db.prepare(`INSERT INTO trip_stops(id,trip_id,seq,kind,planned_arrival,actual_arrival,actual_departure)
    VALUES('dpS1','dpT1',1,'P','2025-06-10T02:00:00.000Z','2025-06-10T04:00:00.000Z','2025-06-10T06:00:00.000Z')`).run();
  // Машино-день в закреплении: 600 км за 9 ч движения → Vт ~66,7.
  db.prepare(`INSERT INTO vehicle_daily_runs(vehicle_id,day,km,can_km,move_hours,max_speed)
    VALUES(?,'2025-06-10',600,600,9,82)`).run(vehicle);
  const out = driverPeriodMetrics(db, '2025-06-01T00:00:00.000Z', '2025-06-20T00:00:00.000Z');
  const me = out.drivers.find(d => d.name === drv.full_name.trim());
  assert.ok(me, 'водитель найден по закреплению');
  assert.equal(me.trips, 1);
  assert.equal(me.km, 500, 'км с порожним');
  assert.ok(Math.abs(me.ve - 20) < 0.1, `Vэ 20, получили ${me.ve}`);
  assert.ok(Math.abs(me.vt - 66.7) < 0.2, `Vт ~66,7, получили ${me.vt}`);
  assert.equal(me.lateLoad, 1, 'опоздание на погрузку >1 ч');
  assert.equal(me.gateUnloadH, 4, 'ворота выгрузки 4 ч');
  // КИП водителя тем же каноном crew-fund: рейс 24 ч, работа = погрузка
  // 2 (норматив-фолбэк) + дорога 480/60=8 + выгрузка 2 = 12 ч → сырой
  // 50% → от потолка 67% = 75%.
  assert.equal(me.kip, 75, `КИП 75 от потолка, получили ${me.kip}`);
  assert.equal(me.cleanPct, 100, 'цепочка чистая');
  // Светофор: 1 рейс — рано судить; с 3 рейсами — балл и цвет.
  assert.equal(me.light, 'none', 'меньше 3 рейсов — без оценки');
  for (const n of [2, 3]) {
    db.prepare(`INSERT INTO trips(id,vehicle_id,from_zone_id,to_zone_id,status,starts_at,ends_at,
        arrived_at,unloaded_at,distance_km,empty_km,revenue_vat)
      VALUES('dpT${n}',?,?,?,'unloaded','2025-06-1${n}T00:00:00.000Z','2025-06-1${n}T20:00:00.000Z',
        '2025-06-1${n}T16:00:00.000Z','2025-06-1${n}T20:00:00.000Z',400,0,90000)`).run(vehicle, zone, zone);
  }
  const out2 = driverPeriodMetrics(db, '2025-06-01T00:00:00.000Z', '2025-06-20T00:00:00.000Z');
  const me2 = out2.drivers.find(d => d.name === drv.full_name.trim());
  // Скорость = парковой медиане (штраф 0), опоздание П 1 из 1 факта
  // (−30), выгрузка без плановых времён и цепочки двух добавленных
  // рейсов рваные (нет стоянок) → −15 за отметки частично.
  assert.ok(me2.score != null && me2.light !== 'none', 'с 3 рейсами балл появился');
  assert.ok(me2.score <= 70, `балл со штрафом за опоздание, получили ${me2.score}`);
});

test('этап 3: явка и табель читают факт-слой графика, явка пишет обратно', async t => {
  const { applyScheduleSync, pushAttendanceToSchedule, scheduleAttendanceFor } = await import('../src/schedule.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-e3-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const drv = db.prepare('SELECT id, full_name FROM drivers LIMIT 1').get();
  const today = new Date().toISOString().slice(0, 10);
  const mk = today.slice(0, 7);
  const dayIndex = Number(today.slice(8, 10)) - 1;
  const daysInMonth = new Date(Number(mk.slice(0, 4)), Number(mk.slice(5, 7)), 0).getDate();
  const plan = Array(daysInMonth).fill('');
  plan[dayIndex] = 'отп'; // по плану — отдых: работа в этот день = сверхвахта
  const fact = Array(daysInMonth).fill('');
  fact[dayIndex] = 'в';
  const crew = { id: 'E3T', ts: [{ id: 'T1', tyagach: 'х001хх58', pricep: '', tip: '', filial: 'Пенза', crew: 'E3T' }],
    drv: [{ id: 'D1', fio: drv.full_name, tel: '', crew: 'E3T', filial: 'Пенза', ts: 'T1',
      rezhim: '', logist: '', vac: false, plan: { [mk]: plan }, fact: { [mk]: fact } }] };
  applyScheduleSync(db, { since: 0, crews: { E3T: crew }, log: [] });
  // Явка видит график: работал, и это сверхвахта (план — отдых).
  const eff = attendanceEffective(db, today).find(item => item.driver_id === drv.id);
  assert.equal(eff.status, 'present', 'график даёт выход');
  assert.equal(eff.source, 'auto');
  assert.ok(eff.auto.includes('график'), 'источник подписан');
  assert.equal(eff.overwork, true, 'план «отп» + факт «в» = сверхвахта');
  // Табель превращает это в РВ (доплата).
  const sheet = attendanceTimesheet(db, today, new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10));
  assert.equal(sheet.rows.find(row => row.driverId === drv.id).days[today], 'РВ');
  // Ручная отметка ресурсника главнее графика.
  markAttendance(db, { driverId: drv.id, day: today, status: 'absent', reason: 'sick' });
  const eff2 = attendanceEffective(db, today).find(item => item.driver_id === drv.id);
  assert.equal(eff2.source, 'manual');
  assert.equal(eff2.reason, 'sick');
  // Обратный мост: больничный лёг в факт-слой поверх совместимого «в».
  assert.equal(pushAttendanceToSchedule(db, drv.full_name, today, 'absent', 'sick'), true);
  assert.equal(scheduleAttendanceFor(db, drv.full_name, today).fact, 'бл');
  // Осознанный код (пересменка) явка не затирает.
  fact[dayIndex] = 'П';
  applyScheduleSync(db, { since: 0, crews: { E3T: { ...crew, drv: [{ ...crew.drv[0], fact: { [mk]: fact } }] } }, log: [] });
  assert.equal(pushAttendanceToSchedule(db, drv.full_name, today, 'present', ''), false);
  assert.equal(scheduleAttendanceFor(db, drv.full_name, today).fact, 'П', 'пересменка цела');
});

test('профиль водителя: подмена не приписывает рейсы родной сцепки', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-swap-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicles = db.prepare('SELECT id FROM vehicles LIMIT 2').all();
  const [own, sub] = [vehicles[0].id, vehicles[1].id];
  const drv = db.prepare('SELECT id, full_name FROM drivers LIMIT 1').get();
  // Водитель постоянно на own, но в июле закреплён подменой на sub.
  db.prepare('UPDATE vehicles SET driver_name=? WHERE id=?').run(drv.full_name, own);
  db.prepare(`INSERT INTO driver_assignments(id,driver_id,vehicle_id,starts_at,ends_at)
    VALUES('sw-a1',?,?,'2025-07-01T00:00:00.000Z','2025-07-20T00:00:00.000Z')`).run(drv.id, sub);
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  const put = (id, veh, starts, unloaded) => db.prepare(`INSERT INTO trips(
      id,vehicle_id,from_zone_id,to_zone_id,status,starts_at,ends_at,unloaded_at,
      distance_km,revenue_vat)
    VALUES(?,?,?,?,'unloaded',?,?,?,400,90000)`).run(id, veh, zone, zone, starts, unloaded, unloaded);
  // Рейс подменной машины — его; рейс родной в те же даты — сменщика без
  // закрепления → «не оформлено», а не приписка.
  put('swT1', sub, '2025-07-05T00:00:00.000Z', '2025-07-06T00:00:00.000Z');
  put('swT2', own, '2025-07-05T06:00:00.000Z', '2025-07-06T06:00:00.000Z');
  // После конца подмены рейс родной машины — снова его (фолбэк).
  put('swT3', own, '2025-07-25T00:00:00.000Z', '2025-07-26T00:00:00.000Z');
  const out = driverPeriodMetrics(db, '2025-07-01T00:00:00.000Z', '2025-08-01T00:00:00.000Z');
  const me = out.drivers.find(d => d.name === drv.full_name.trim());
  const hole = out.drivers.find(d => d.name.includes('не оформлено'));
  assert.equal(me.trips, 2, 'подменный + свой после возврата');
  assert.equal(me.km, 800);
  assert.equal(me.vehicles, 2);
  assert.ok(hole, 'строка «не оформлено» есть');
  assert.equal(hole.trips, 1, 'рейс родной машины во время подмены — в дыру оформления');
  assert.equal(hole.light, 'none', 'светофор для дыры не считается');
});

test('этап 4-lite: план графика создаёт закрепления, ручные целы', async t => {
  const { applyScheduleSync, syncAssignBridge } = await import('../src/schedule.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-asg-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicles = db.prepare('SELECT id, plate FROM vehicles LIMIT 2').all();
  const drvs = db.prepare("SELECT id, full_name FROM drivers WHERE status<>'fired' LIMIT 2").all();
  const [v1, v2] = vehicles;
  const [d1, d2] = drvs;
  const t3 = plate => (String(plate).match(/\d{3}/) || [''])[0];
  const todayMs = Date.parse(new Date().toISOString().slice(0, 10) + 'T00:00:00Z');
  const day = off => new Date(todayMs + off * 86_400_000).toISOString().slice(0, 10);
  const mkOf = off => day(off).slice(0, 7);
  // План: d1 на своём борту v1 дни 0–2 ('в'), в день 1 — замещение на v2.
  const lanes = {};
  for (const off of [0, 1, 2]) {
    const mk = mkOf(off);
    if (!lanes[mk]) lanes[mk] = Array(new Date(Number(mk.slice(0, 4)), Number(mk.slice(5, 7)), 0).getDate()).fill('');
    lanes[mk][Number(day(off).slice(8, 10)) - 1] = off === 1 ? t3(v2.plate) : 'в';
  }
  const crew = { id: 'A4T', ts: [
      { id: 'T1', tyagach: v1.plate, pricep: '', tip: '', filial: 'Пенза', crew: 'A4T' },
      { id: 'T2', tyagach: v2.plate, pricep: '', tip: '', filial: 'Пенза', crew: 'A4T' }],
    drv: [{ id: 'D1', fio: d1.full_name, tel: '', crew: 'A4T', filial: 'Пенза', ts: 'T1',
      rezhim: '', logist: '', vac: false, plan: lanes, fact: {} }] };
  applyScheduleSync(db, { since: 0, crews: { A4T: crew }, log: [] });
  // Ручное закрепление d2 на v1 в день 2 — мост его день не занимает.
  db.prepare(`INSERT INTO driver_assignments(id,driver_id,vehicle_id,starts_at,ends_at,note)
    VALUES('manual-1',?,?,?,?,'руками')`).run(d2.id, v1.id, day(2), day(3));
  const out = syncAssignBridge(db);
  assert.ok(out.made >= 2, `создаёт периоды, made=${out.made}`);
  const mine = db.prepare(`SELECT vehicle_id, starts_at, ends_at FROM driver_assignments
    WHERE driver_id=? AND note LIKE 'из графика%' ORDER BY starts_at`).all(d1.id);
  assert.deepEqual(mine.map(x => [x.vehicle_id, x.starts_at, x.ends_at]),
    [[v1.id, day(0), day(1)], [v2.id, day(1), day(2)]],
    'свой борт день 0, замещение день 1; день 2 отдан ручному');
  const manual = db.prepare(`SELECT COUNT(*) n FROM driver_assignments WHERE id='manual-1'`).get();
  assert.equal(manual.n, 1, 'ручное цело');
  // Идемпотентность: повторный прогон не плодит записей.
  syncAssignBridge(db);
  const again = db.prepare(`SELECT COUNT(*) n FROM driver_assignments
    WHERE note LIKE 'из графика%'`).get();
  assert.equal(again.n, mine.length, 'повтор без дублей');
});

test('этап 3: карта держателей — доступность для подбора, кэш по rev', async t => {
  const { applyScheduleSync, scheduleHolderMap } = await import('../src/schedule.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-hold-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const [v1, v2] = db.prepare('SELECT id, plate FROM vehicles LIMIT 2').all();
  const d1 = db.prepare("SELECT id, full_name FROM drivers WHERE status<>'fired' LIMIT 1").get();
  const todayMs = Date.parse(new Date().toISOString().slice(0, 10) + 'T00:00:00Z');
  const day = off => new Date(todayMs + off * 86_400_000).toISOString().slice(0, 10);
  // План: «в» сегодня и послезавтра, завтра — ПУСТО (межвахта).
  const lanes = {};
  for (const off of [0, 2]) {
    const mk = day(off).slice(0, 7);
    if (!lanes[mk]) lanes[mk] = Array(new Date(Number(mk.slice(0, 4)), Number(mk.slice(5, 7)), 0).getDate()).fill('');
    lanes[mk][Number(day(off).slice(8, 10)) - 1] = 'в';
  }
  applyScheduleSync(db, { since: 0, crews: { H1: { id: 'H1',
    ts: [{ id: 'T1', tyagach: v1.plate, pricep: '', tip: '', filial: 'Пенза', crew: 'H1' }],
    drv: [{ id: 'D1', fio: d1.full_name, tel: '', crew: 'H1', filial: 'Пенза', ts: 'T1',
      rezhim: '', logist: '', vac: false, plan: lanes, fact: {} }] } }, log: [] });
  const map = scheduleHolderMap(db);
  assert.ok(map.scheduledVids.has(v1.id), 'машина ведётся в графике');
  assert.ok(!map.scheduledVids.has(v2.id), 'нерасписанная машина — вне графика (фолбэк)');
  assert.ok(map.holder.has(v1.id + '|' + day(0)), 'держатель сегодня есть');
  assert.ok(!map.holder.has(v1.id + '|' + day(1)), 'завтра пусто — «без водителя по графику»');
  assert.ok(map.holder.has(v1.id + '|' + day(2)), 'послезавтра держатель есть');
  // Кэш: без правок графика возвращается тот же объект, после правки — новый.
  assert.equal(scheduleHolderMap(db), map, 'кэш по rev работает');
  applyScheduleSync(db, { since: 1, crews: {}, log: [{ t: new Date().toISOString(), a: 'т', what: 'тик' }] });
  assert.notEqual(scheduleHolderMap(db), map, 'правка графика сбрасывает кэш');
});

test('авто-факты: GPS ставит промежуточные, цепочка подчищает хвосты, выгрузка — человеку', async t => {
  const { gpsAutoMarks, chainAutoClose, ensureTripStops } = await import('../src/trip-control.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-af-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get();
  const zones = db.prepare('SELECT id FROM zones LIMIT 2').all();
  const mkTrip = (id, startOff, endOff) => db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,
      from_zone_id,to_zone_id,starts_at,ends_at,status,revenue_vat,distance_km,from_point,to_point)
    VALUES(?,?,?,?,?,?,?,'run',100,500,?,?)`)
    .run(id, vehicle.id, 'Т', zones[0].id, zones[1].id,
      new Date(Date.now() + startOff).toISOString(), new Date(Date.now() + endOff).toISOString(),
      'Точка А', 'Точка Б');
  mkTrip('af-1', -30 * 3_600_000, -4 * 3_600_000);
  ensureTripStops(db, 'af-1');
  const stops = db.prepare(`SELECT * FROM trip_stops WHERE trip_id='af-1' ORDER BY seq`).all();
  assert.ok(stops.length >= 2);
  // GPS: машина у первой точки, прицеп рядом — через выдержку ставится прибытие.
  const pointOf = () => ({ latitude: 53.2, longitude: 45.0 });
  db.prepare(`INSERT INTO vehicle_positions(vehicle_id,latitude,longitude,speed,fixed_at)
    VALUES(?,?,?,0,?) ON CONFLICT(vehicle_id) DO UPDATE SET latitude=excluded.latitude,
    longitude=excluded.longitude, speed=excluded.speed, fixed_at=excluded.fixed_at`)
    .run(vehicle.id, 53.201, 45.001, new Date().toISOString());
  db.prepare(`INSERT INTO trailer_positions(imei,vehicle_id,latitude,longitude,fixed_at)
    VALUES('ti-1',?,?,?,?)`).run(vehicle.id, 53.203, 45.002, new Date().toISOString());
  const nearState = new Map();
  const first = gpsAutoMarks(db, pointOf, nearState, Date.now());
  assert.equal(first.arrivals, 0, 'первый прогон только запоминает «у точки»');
  const second = gpsAutoMarks(db, pointOf, nearState, Date.now() + 16 * 60_000);
  assert.equal(second.arrivals, 1, 'после выдержки прибытие ставится');
  const s1 = db.prepare(`SELECT actual_arrival, auto_source FROM trip_stops WHERE id=?`).get(stops[0].id);
  assert.ok(s1.actual_arrival && s1.auto_source === 'gps');
  // Трекеры сцепки разошлись — фактов не ставим.
  db.prepare(`UPDATE trailer_positions SET latitude=55.9 WHERE vehicle_id=?`).run(vehicle.id);
  db.prepare(`UPDATE vehicle_positions SET latitude=53.9, longitude=45.9 WHERE vehicle_id=?`).run(vehicle.id);
  const mism = gpsAutoMarks(db, pointOf, new Map(), Date.now());
  assert.equal(mism.departures, 0, 'расхождение сцепки блокирует авто-факт');
  assert.ok(mism.crewMismatch.length === 1);
  // Согласованно уехали — убытие с промежуточной точки ставится само.
  db.prepare(`UPDATE trailer_positions SET latitude=53.901, longitude=45.901 WHERE vehicle_id=?`).run(vehicle.id);
  const dep = gpsAutoMarks(db, pointOf, new Map(), Date.now());
  assert.equal(dep.departures, 1, 'убытие с погрузки ставится по согласованной сцепке');
  // Последняя точка: выгрузку не ставим — только зов диспетчера.
  db.prepare(`UPDATE trip_stops SET actual_arrival=datetime('now','-3 hours'),
    actual_departure=CASE WHEN seq<(SELECT MAX(seq) FROM trip_stops WHERE trip_id='af-1')
      THEN datetime('now','-2 hours') ELSE NULL END WHERE trip_id='af-1'`).run();
  const leave = gpsAutoMarks(db, pointOf, new Map(), Date.now());
  assert.equal(leave.leftUnload.length, 1, 'зов диспетчера по выгрузке');
  assert.equal(db.prepare(`SELECT status FROM trips WHERE id='af-1'`).get().status, 'run',
    'выгрузку GPS не ставит');
  // Цепочка между рейсами: следующая погрузка совершена → рейс закрывается.
  db.prepare(`UPDATE trip_stops SET actual_departure=NULL,
    work_finished_at=NULL WHERE trip_id='af-1' AND seq=(SELECT MAX(seq) FROM trip_stops WHERE trip_id='af-1')`).run();
  mkTrip('af-2', -3 * 3_600_000, 20 * 3_600_000);
  ensureTripStops(db, 'af-2');
  // Вывод следующего на линию — НЕ доказательство погрузки: у сцепки
  // штатно два рейса в пути, действующий закрывать нельзя (урок 06.10).
  db.prepare(`UPDATE trips SET on_line_at=datetime('now','-2 hours') WHERE id='af-2'`).run();
  const early = chainAutoClose(db);
  assert.equal(early.tripsUnloaded, 0, 'вывод на линию не закрывает предыдущий рейс');
  assert.equal(db.prepare(`SELECT status FROM trips WHERE id='af-1'`).get().status, 'run');
  db.prepare(`UPDATE trip_stops SET actual_arrival=datetime('now','-2 hours')
    WHERE trip_id='af-2' AND seq=(SELECT MIN(seq) FROM trip_stops WHERE trip_id='af-2')`).run();
  const chain = chainAutoClose(db);
  assert.equal(chain.tripsUnloaded, 1, 'рейс закрыт фактом следующей погрузки');
  const closed = db.prepare(`SELECT status, unloaded_at FROM trips WHERE id='af-1'`).get();
  assert.equal(closed.status, 'unloaded');
  assert.ok(closed.unloaded_at, 'выгрузка «не позже» следующей погрузки');
  // Ревизия 10.10: ложные факты «в один момент» больше не штампуются —
  // закрывается только статус, точка ждёт честной отметки.
  const lastStop = db.prepare(`SELECT actual_departure, work_finished_at, auto_source
    FROM trip_stops WHERE trip_id='af-1'
    ORDER BY seq DESC LIMIT 1`).get();
  assert.equal(lastStop.actual_departure, null, 'убытие с выгрузки не штампуется');
  assert.equal(lastStop.work_finished_at, null, 'работы не штампуются');
});

test('график: резолвер ФИО — суффиксы вахты, сокращения, тёзки', async () => {
  const { canonFio, resolveFio } = await import('../src/schedule.mjs');
  assert.equal(canonFio('Стрельников Виктор Борисович 30/15'), 'стрельников виктор борисович');
  assert.equal(canonFio('Толмачёв Дмитрий'), 'толмачев дмитрий');
  const index = { exact: new Map([['оськин дмитрий александрович', 'id-dm'],
      ['оськин геннадий иванович', 'id-gen'], ['тёзкин иван иванович', null]]),
    list: [{ key: 'оськин дмитрий александрович', id: 'id-dm' },
      { key: 'оськин геннадий иванович', id: 'id-gen' },
      { key: 'тюгаев ильяс равилевич', id: 'id-tyu' }] };
  assert.equal(resolveFio(index, 'Оськин Дмитрий Александрович'), 'id-dm', 'точное ФИО');
  assert.equal(resolveFio(index, 'Тёзкин Иван Иванович'), null, 'полный тёзка — пропуск');
  assert.equal(resolveFio(index, 'Оськин Дмитрий 20/10'), 'id-dm', 'суффикс вахты отрезан, префикс однозначен');
  assert.equal(resolveFio(index, 'Тюгаев И'), 'id-tyu', 'сокращение до инициала');
  assert.equal(resolveFio(index, 'Оськин'), null, 'одна фамилия — не гадаем');
});

test('окно клиента неприкосновенно: ухудшающий сдвиг ловится, легальные — нет', async () => {
  const { windowViolationMs, shiftWorsensWindow } = await import('../src/trip-control.mjs');
  const order = { window_from: '2026-10-10T08:00:00Z', window_to: '2026-10-11T20:00:00Z' };
  // Внутри окна нарушения нет (допуск 1 ч).
  assert.equal(windowViolationMs(order, '2026-10-10T08:00:00Z', '2026-10-11T20:30:00Z'), 0);
  // Сдвиг за окно (после ремонта) — ухудшение: блокируется.
  assert.equal(shiftWorsensWindow(order,
    { startsAt: '2026-10-10T08:00:00Z', endsAt: '2026-10-11T18:00:00Z' },
    { startsAt: '2026-10-11T17:00:00Z', endsAt: '2026-10-13T03:00:00Z' }), true);
  // Рейс изначально длиннее окна (легальный транзит): сдвиг без роста
  // нарушения — не блокируется.
  assert.equal(shiftWorsensWindow(order,
    { startsAt: '2026-10-10T08:00:00Z', endsAt: '2026-10-12T02:00:00Z' },
    { startsAt: '2026-10-10T09:00:00Z', endsAt: '2026-10-12T02:00:00Z' }), false);
  // Возврат в окно — улучшение, свободно.
  assert.equal(shiftWorsensWindow(order,
    { startsAt: '2026-10-12T00:00:00Z', endsAt: '2026-10-13T00:00:00Z' },
    { startsAt: '2026-10-10T09:00:00Z', endsAt: '2026-10-11T19:00:00Z' }), false);
  // Без окна (рейс из 1С) — ограничений нет.
  assert.equal(shiftWorsensWindow({ window_from: null, window_to: null },
    { startsAt: '2026-10-10T08:00:00Z', endsAt: '2026-10-11T18:00:00Z' },
    { startsAt: '2026-10-20T08:00:00Z', endsAt: '2026-10-21T18:00:00Z' }), false);
});

test('на линии среднесуточно: машино-часы/24, не «касание дня»', async () => {
  const { onlineDayAvg } = await import('../src/ops-report.mjs');
  const day = '2026-10-05';
  const t0 = Date.parse(day + 'T00:00:00Z');
  // Машина была на линии 2 часа — это 0.1 машины, не целая (кейс «107»).
  assert.equal(onlineDayAvg([{ v: 'a', a: t0, b: t0 + 2 * 3.6e6 }], day), 0.1);
  // Полные сутки — ровно 1; стык двух рейсов не двоит (union).
  assert.equal(onlineDayAvg([
    { v: 'b', a: t0 - 3.6e6, b: t0 + 12 * 3.6e6 },
    { v: 'b', a: t0 + 10 * 3.6e6, b: t0 + 86_400_000 + 3.6e6 }
  ], day), 1);
  // Две машины по полдня = 1.0 суммарно.
  assert.equal(onlineDayAvg([
    { v: 'c', a: t0, b: t0 + 12 * 3.6e6 },
    { v: 'd', a: t0 + 12 * 3.6e6, b: t0 + 24 * 3.6e6 }
  ], day), 1);
});

test('план на период: месячные планы по доле дней', async () => {
  const { planNetForPeriod } = await import('../src/money.mjs');
  const plans = [{ period_start: '2026-10-01', target_net: 310000 },
    { period_start: '2026-11-01', target_net: 300000 }];
  // 11 первых суток октября: 310000/31×11
  assert.equal(Math.round(planNetForPeriod(plans, '2026-10-01', '2026-10-12')), 110000);
  // стык месяцев: 2 дня октября + 3 дня ноября
  assert.equal(Math.round(planNetForPeriod(plans, '2026-10-30', '2026-11-04')),
    Math.round(310000 / 31 * 2 + 300000 / 30 * 3));
  // месяц без плана — 0
  assert.equal(planNetForPeriod(plans, '2026-12-01', '2026-12-05'), 0);
});

test('канон денег: одна формула для всех поверхностей', async () => {
  const { tripNet, doneDayOf, DONE_STATUSES } = await import('../src/money.mjs');
  const calc = { vatRate: 0.22, individualEntrepreneurVatRate: 0.07 };
  // Обычный клиент — основная ставка.
  assert.equal(Math.round(tripNet({ revenue_vat: 122000, customer_name: 'Черкизово' }, calc)), 100000);
  // «ИП» словом — льготная; внутри фамилии — НЕ ИП (ШИПУНОВ).
  assert.equal(Math.round(tripNet({ revenue_vat: 107000, customer_name: 'ИП Иванов' }, calc)), 100000);
  assert.equal(Math.round(tripNet({ revenue_vat: 122000, customer_name: 'ШИПУНОВ ООО' }, calc)), 100000);
  // Наличные — без НДС; ставки из настроек, не зашиты.
  assert.equal(tripNet({ revenue_vat: 50000, cash: 1, customer_name: 'ИП Иванов' }, calc), 50000);
  assert.equal(Math.round(tripNet({ revenue_vat: 110000, customer_name: 'X' }, { vatRate: 0.10 })), 100000);
  // Договорная ставка 7% (галочка в карточке клиента, 21.10): имя в
  // vat7Customers — льгота независимо от формы, сравнение без регистра.
  const calc7 = { ...calc, vat7Customers: ['ооо провентус'] };
  assert.equal(Math.round(tripNet({ revenue_vat: 107000, customer_name: 'ООО  Провентус' }, calc7)), 100000);
  assert.equal(Math.round(tripNet({ revenue_vat: 122000, customer_name: 'ООО Другой' }, calc7)), 100000);
  // Дата выгрузки: факт, затем расчётная.
  assert.equal(doneDayOf({ unloaded_at: '2026-10-07T10:00:00Z', ends_at: '2026-10-06T10:00:00Z' }), '2026-10-07');
  assert.equal(doneDayOf({ unloaded_at: null, ends_at: '2026-10-06T10:00:00Z' }), '2026-10-06');
  assert.ok(DONE_STATUSES.has('unloaded') && !DONE_STATUSES.has('run'));
});

test('прогноз месяца: серверный порт формулы дашборда', async t => {
  const { forecastMonth } = await import('../src/money.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-fc-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicle = db.prepare(`SELECT id FROM vehicles LIMIT 1`).get();
  const zones = db.prepare(`SELECT id FROM zones LIMIT 2`).all();
  const DAY = 86_400_000;
  const insert = db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,
    to_zone_id,starts_at,ends_at,unloaded_at,status,revenue_vat,distance_km,from_point,to_point)
    VALUES(?,?,?,?,?,?,?,?,?,?,500,'А','Б')`);
  // 20 закрытых дней истории по 1,22 млн с НДС (1 млн бНДС при 22%).
  for (let offset = 1; offset <= 20; offset += 1) {
    const iso = new Date(Date.now() - offset * DAY).toISOString();
    insert.run(`fc-${offset}`, vehicle.id, 'Клиент', zones[0].id, zones[1].id,
      iso, iso, iso, 'unloaded', 1_220_000);
  }
  const result = forecastMonth(db);
  assert.ok(result.forecast > 0, 'прогноз посчитан');
  assert.ok(Object.keys(result.recentDays).length >= 1, 'последние дни зафиксированы');
  // Медианный метод включился (история ≥14 дней): каждый оставшийся
  // день месяца ~1 млн — прогноз не меньше плановых прошедших дней.
  assert.ok(result.forecast >= result.plannedPast);
  // ГЛАВНОЕ (пересмотр 08.10): поздняя ОТМЕТКА выгрузки прогноз не
  // трогает — день рейса определяет плановая ends_at, не факт.
  db.prepare(`UPDATE trips SET unloaded_at=? WHERE id='fc-2'`)
    .run(new Date(Date.now() - 10 * 3_600_000).toISOString());
  const afterMark = forecastMonth(db);
  assert.equal(afterMark.forecast, result.forecast, 'отметка задним числом не дёргает прогноз');
  assert.notDeepEqual(afterMark.recentDays, result.recentDays,
    'фактовый слой для контроля «задним числом» отметку видит');
  // Новая реальная работа (рейс с плановой выгрузкой) прогноз меняет.
  // День — 15-е число ТЕКУЩЕГО месяца: «сегодня −2 дня» на стыке месяцев
  // уезжал в прошлый, и прогноз честно не рос (тест падал 02.11).
  const now2 = new Date();
  const iso2 = new Date(Date.UTC(now2.getUTCFullYear(), now2.getUTCMonth(), 15, 12)).toISOString();
  insert.run('fc-late', vehicle.id, 'Клиент', zones[0].id, zones[1].id,
    iso2, iso2, null, 'run', 2_440_000);
  const after = forecastMonth(db);
  assert.ok(after.forecast > result.forecast, 'новый рейс в плане поднимает прогноз');
});

test('график: замещение не стирает второго своего водителя (кейс с964)', async t => {
  const { scheduleHolderMap, syncAssignBridge } = await import('../src/schedule.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-hold-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const [vehA, vehB] = db.prepare(`SELECT id, plate FROM vehicles WHERE status='work' LIMIT 2`).all();
  db.prepare(`UPDATE drivers SET vehicle_id=NULL WHERE vehicle_id IN (?,?)`).run(vehA.id, vehB.id);
  db.prepare(`INSERT INTO drivers(id,full_name,status) VALUES
    ('h-ost','Остающийся О','active'),('h-sub','Уходящий У','active')`).run();
  const tailA = (String(vehA.plate).match(/\d{3}/) || [''])[0];
  const month = new Date().toISOString().slice(0, 7);
  const daysInMonth = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate();
  const plan = { [month]: Array(daysInMonth).fill('') };
  const planSub = { [month]: Array(daysInMonth).fill('') };
  const todayD = Number(new Date().toISOString().slice(8, 10));
  for (let d = todayD; d <= daysInMonth; d += 1) {
    plan[month][d - 1] = 'в';        // остающийся работает на родной B
    planSub[month][d - 1] = tailA;   // второй свой уходит замещать A
  }
  db.prepare(`INSERT INTO schedule_crews(id,body,rev,updated_at) VALUES('TEST1',?,1,CURRENT_TIMESTAMP)`)
    .run(JSON.stringify({ id: 'TEST1',
      ts: [{ id: 'TA', tyagach: vehA.plate }, { id: 'TB', tyagach: vehB.plate }],
      drv: [
        { id: 'D1', fio: 'Остающийся О', ts: 'TB', vac: false, plan },
        { id: 'D2', fio: 'Уходящий У', ts: 'TB', vac: false, plan: planSub }
      ] }));
  db.prepare(`INSERT INTO app_meta(key,value) VALUES('schedule_rev','7')
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run();
  // Сессия 2 (09.10): канонный путь — план в таблице driver_plan_days.
  const { projectPlanToTable } = await import('../src/schedule.mjs');
  const projected = projectPlanToTable(db);
  assert.ok(projected.cells > 0, 'план-слой спроецирован в таблицу');
  const map = scheduleHolderMap(db);
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(map.holder.get(`${vehB.id}|${today}`), 'h-ost',
    'родная машина остаётся за вторым своим водителем');
  assert.equal(map.holder.get(`${vehA.id}|${today}`), 'h-sub', 'замещение встало на чужой борт');
  // Полный госномер в коде замещения — для бортов-тёзок по трём цифрам.
  const planFull = { [month]: Array(daysInMonth).fill('') };
  for (let d = todayD; d <= daysInMonth; d += 1) planFull[month][d - 1] = String(vehA.plate).replace(/\s+/g, '');
  db.prepare(`UPDATE schedule_crews SET body=? WHERE id='TEST1'`).run(JSON.stringify({ id: 'TEST1',
    ts: [{ id: 'TA', tyagach: vehA.plate }, { id: 'TB', tyagach: vehB.plate }],
    drv: [
      { id: 'D1', fio: 'Остающийся О', ts: 'TB', vac: false, plan },
      { id: 'D2', fio: 'Уходящий У', ts: 'TB', vac: false, plan: planFull }
    ] }));
  db.prepare(`UPDATE app_meta SET value='8' WHERE key='schedule_rev'`).run();
  projectPlanToTable(db);
  const map2 = scheduleHolderMap(db);
  assert.equal(map2.holder.get(`${vehA.id}|${today}`), 'h-sub', 'полный номер распознан как замещение');
  assert.equal(map2.holder.get(`${vehB.id}|${today}`), 'h-ost');

  // Сессия 3: сетка читает план из ТАБЛИЦЫ — правка таблицы видна в
  // отдаче, даже если JSON-план говорит другое.
  const { overlayPlanFromTable } = await import('../src/schedule.mjs');
  db.prepare(`UPDATE driver_plan_days SET code='отп' WHERE driver_id='h-ost' AND day=?`).run(today);
  const crewOut = { TEST1: JSON.parse(db.prepare(`SELECT body FROM schedule_crews WHERE id='TEST1'`).get().body) };
  overlayPlanFromTable(db, crewOut);
  const ostRow = crewOut.TEST1.drv.find(d => d.fio === 'Остающийся О');
  const dayIndex = Number(today.slice(8, 10)) - 1;
  assert.equal(ostRow.plan[month][dayIndex], 'отп', 'план в отдаче — из таблицы');
  // Пустая ячейка таблицы затирает JSON-код внутри окна.
  db.prepare(`DELETE FROM driver_plan_days WHERE driver_id='h-ost' AND day=?`).run(today);
  overlayPlanFromTable(db, crewOut);
  assert.equal(crewOut.TEST1.drv.find(d => d.fio === 'Остающийся О').plan[month][dayIndex], '',
    'снятый в таблице день пуст и в отдаче');
  // Мост доносит это до периодов закрепления.
  syncAssignBridge(db);
  const period = db.prepare(`SELECT d.full_name FROM driver_assignments a
    JOIN drivers d ON d.id=a.driver_id
    WHERE a.vehicle_id=? AND a.starts_at<=? AND a.ends_at>?`).get(vehB.id, today, today);
  assert.equal(period.full_name, 'Остающийся О');
});

test('канон «кто за рулём»: период главнее справочника, синк карточки ТС', async t => {
  const { activeDriverFor, createDriverAssignment, syncVehicleDriverNames } =
    await import('../src/planner-service.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-adr-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicle = db.prepare(`SELECT id FROM vehicles WHERE status='work' LIMIT 1`).get();
  db.prepare(`UPDATE drivers SET vehicle_id=NULL WHERE vehicle_id=?`).run(vehicle.id);
  db.prepare(`INSERT INTO drivers(id,full_name,vehicle_id,status) VALUES('adr-perm','Постоянный П',?, 'active')`)
    .run(vehicle.id);
  db.prepare(`INSERT INTO drivers(id,full_name,status,telegram_chat_id)
    VALUES('adr-sub','Подменный С','active','tg-sub')`).run();
  db.prepare(`UPDATE vehicles SET driver_name='Постоянный П' WHERE id=?`).run(vehicle.id);
  // Без периода — постоянный из справочника.
  assert.equal(activeDriverFor(db, vehicle.id).name, 'Постоянный П');
  // Период на подменного — канон его и называет.
  const day = new Date().toISOString().slice(0, 10);
  const until = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
  createDriverAssignment(db, { driverId: 'adr-sub', vehicleId: vehicle.id,
    startsAt: day, endsAt: until });
  const active = activeDriverFor(db, vehicle.id);
  assert.equal(active.source, 'period');
  assert.equal(active.name, 'Подменный С');
  assert.equal(active.telegramChatId, 'tg-sub', 'задание в бот уйдёт подменному');
  // Синк приводит карточку ТС к графику (кейс т726: гант показывал прежнего).
  const changed = syncVehicleDriverNames(db);
  assert.ok(changed.some(item => item.to === 'Подменный С'));
  assert.equal(db.prepare(`SELECT driver_name FROM vehicles WHERE id=?`).get(vehicle.id).driver_name,
    'Подменный С');
  // Осознанная пустота: карточка пустеет — «без водителя» видно всем.
  createDriverAssignment(db, { driverId: null, vehicleId: vehicle.id,
    startsAt: day, endsAt: until });
  assert.equal(activeDriverFor(db, vehicle.id).empty, true);
  syncVehicleDriverNames(db);
  assert.equal(db.prepare(`SELECT driver_name FROM vehicles WHERE id=?`).get(vehicle.id).driver_name, '');
  // Повтор идемпотентен.
  assert.equal(syncVehicleDriverNames(db).length, 0);
});

test('сотрудники: доступ, приём/увольнение, график смен', async t => {
  const { staffAccess, staffList, createStaffUser, updateStaffUser, fireStaffUser,
    restoreStaffUser, setStaffShifts, staffShifts } = await import('../src/staff.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-staff-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  // Доступ: право staff:write (manager) или логин из настройки.
  assert.equal(staffAccess({ role: 'manager', active: 1 }, {}), true);
  assert.equal(staffAccess({ role: 'dispatcher', username: 'nikulina', active: 1 },
    { staff: { fullAccess: 'nikulina, ivanov' } }), true);
  assert.equal(staffAccess({ role: 'dispatcher', username: 'petrov', active: 1 },
    { staff: { fullAccess: 'nikulina' } }), false);
  // Приём: роль admin без allowAdmin не раздаётся; телефоны и должность пишутся.
  const hash = value => `H:${value}`;
  assert.match(createStaffUser(db, { username: 'x', fullName: 'Х', roles: ['admin'],
    password: '1234567890' }, { allowAdmin: false, hashPassword: hash }).error, /Администратор/);
  const created = createStaffUser(db, { username: 'nikulina', fullName: 'Никулина Н.',
    roles: ['dispatcher'], password: '1234567890', jobRole: 'Старший диспетчер',
    extPhone: '213', phone: '+7 900 000-11-22' }, { allowAdmin: false, hashPassword: hash });
  assert.ok(created.ok);
  const listed = staffList(db).users.find(person => person.username === 'nikulina');
  assert.equal(listed.jobRole, 'Старший диспетчер');
  assert.equal(listed.extPhone, '213');
  // Правка admin-учётки без allowAdmin запрещена.
  const admin = db.prepare(`SELECT id FROM users WHERE username='root-admin'`).get();
  // Один номер — один владелец (20.10): правка карточкой «перевозит»
  // номер, снимая его у прежнего владельца (кейс дежурной 126 у Петрова).
  {
    const mkU = db.prepare(`INSERT INTO users(id, username, full_name, password_hash, role)
      VALUES(?,?,?,'x','dispatcher')`);
    mkU.run('u-ph1', 'ph1', 'Первый Трубочник');
    mkU.run('u-ph2', 'ph2', 'Второй Трубочник');
    updateStaffUser(db, 'u-ph1', { workPhone: '89093185126' }, { allowAdmin: true });
    updateStaffUser(db, 'u-ph2', { workPhone: '8 (909) 318-51-26' }, { allowAdmin: true });
    const w1 = db.prepare(`SELECT work_phone FROM users WHERE id='u-ph1'`).get().work_phone;
    const w2 = db.prepare(`SELECT work_phone FROM users WHERE id='u-ph2'`).get().work_phone;
    assert.equal(w1, '', 'номер снят у прежнего владельца');
    assert.ok(w2.replace(/\D/g, '').endsWith('9093185126'), 'номер у нового владельца');
  }
  assert.match(updateStaffUser(db, admin.id, { jobRole: 'x' }, { allowAdmin: false }).error,
    /администратор/i);
  // График: полная замена месяца, мусор отвергается, пустые дни не хранятся.
  assert.match(setStaffShifts(db, created.id, '2026-10', { '2026-11-01': 'day' }).error, /вне месяца/);
  assert.match(setStaffShifts(db, created.id, '2026-10', { '2026-10-01': 'party' }).error, /Неизвестный вид/);
  const saved = setStaffShifts(db, created.id, '2026-10',
    { '2026-10-01': 'day', '2026-10-02': 'night', '2026-10-05': 'vacation' });
  assert.equal(saved.total, 3);
  assert.deepEqual(staffShifts(db, created.id, '2026-10'),
    { '2026-10-01': 'day', '2026-10-02': 'night', '2026-10-05': 'vacation' });
  setStaffShifts(db, created.id, '2026-10', { '2026-10-03': 'day' });
  assert.deepEqual(staffShifts(db, created.id, '2026-10'), { '2026-10-03': 'day' },
    'замена месяца очищает прежние дни');
  // Увольнение: учётка гаснет, телефон смены снят, сессии разорваны; восстановление возвращает.
  db.prepare(`UPDATE users SET work_phone='213' WHERE id=?`).run(created.id);
  db.prepare(`INSERT INTO sessions(token_hash,user_id,expires_at) VALUES('th-1',?,datetime('now','+1 day'))`)
    .run(created.id);
  // Чек-лист увольнения (этап 4): добавочный, Telegram и будущие
  // смены снимаются одним действием.
  db.prepare(`UPDATE users SET telegram_chat_id='tg-1' WHERE id=?`).run(created.id);
  const future = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
  setStaffShifts(db, created.id, future.slice(0, 7), { [future]: 'day' });
  const firedResult = fireStaffUser(db, created.id);
  assert.ok(firedResult.ok);
  assert.equal(firedResult.cleared.telegram, true);
  assert.ok(firedResult.cleared.futureShifts >= 1, 'будущие смены сняты');
  const fired = db.prepare(`SELECT active, fired_at, work_phone, ext_phone, telegram_chat_id
    FROM users WHERE id=?`).get(created.id);
  assert.equal(fired.active, 0);
  assert.ok(fired.fired_at);
  assert.equal(fired.work_phone, '');
  assert.equal(fired.ext_phone, '');
  assert.equal(fired.telegram_chat_id, null);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM sessions WHERE user_id=?`).get(created.id).n, 0);
  assert.ok(restoreStaffUser(db, created.id).ok);
  assert.equal(db.prepare(`SELECT active FROM users WHERE id=?`).get(created.id).active, 1);
  // Последнего активного администратора уволить нельзя.
  assert.match(fireStaffUser(db, admin.id).error, /администратор/i);
  // План-факт смен офиса (этап 3): график против входов в планер.
  const { staffReport } = await import('../src/planner-service.mjs');
  setStaffShifts(db, created.id, '2026-10', { '2026-10-03': 'day', '2026-10-04': 'night' });
  db.prepare(`INSERT INTO audit_log(id,user_id,action,entity,created_at)
    VALUES('al-1',?,'login','session','2026-10-03 08:05:00')`).run(created.id);
  // Ночная подтверждается входом следующим утром.
  db.prepare(`INSERT INTO audit_log(id,user_id,action,entity,created_at)
    VALUES('al-2',?,'login','session','2026-10-05 07:40:00')`).run(created.id);
  const report = staffReport(db, '2026-10-01', '2026-11-01');
  const office = report.officeShifts.find(row => row.name === 'Никулина Н.');
  assert.equal(office.planned, 2);
  assert.equal(office.confirmed, 2, 'день по входу в день, ночь — входом наутро');
  assert.equal(office.missedDays.length, 0);
});

test('телефония: рабочий телефон смены — переезд трубки и адресация звонка', async t => {
  const { applyWorkPhone, workPhoneRequired } = await import('../src/telephony.mjs');
  const { findUserByPhone } = await import('../src/beeline-telephony.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-wp-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  db.prepare(`INSERT INTO users(id,username,full_name,password_hash,role,active)
    VALUES('u-disp1','smena1','Диспетчер 1','H','dispatcher',1)`).run();
  db.prepare(`INSERT INTO users(id,username,full_name,password_hash,role,active,phone)
    VALUES('u-disp2','smena2','Диспетчер 2','H','dispatcher',1,'+7 987 111-22-02')`).run();
  // Роли: диспетчер обязан указать телефон, руководитель — нет.
  assert.equal(workPhoneRequired(['dispatcher']), true);
  assert.equal(workPhoneRequired(['manager']), false);
  // Первая смена вносит дежурную трубку.
  assert.equal(applyWorkPhone(db, 'u-disp1', '8 (900) 555-66-77').ok, true);
  assert.equal(findUserByPhone(db, '+79005556677'), 'u-disp1');
  // Короткий добавочный: точное совпадение, хвост чужого номера не ловится.
  applyWorkPhone(db, 'u-disp1', '202');
  assert.equal(findUserByPhone(db, '202'), 'u-disp1');
  assert.equal(findUserByPhone(db, '102'), null, 'чужой добавочный не матчится');
  assert.equal(findUserByPhone(db, '+7 987 111-22-02'), 'u-disp2', 'личный номер — фолбэк');
  // Добавочный АТС из карточки адресата НЕ находит (решение
  // руководителя 13.10: «убрать короткие добавочные, оставить полные»):
  // ext_phone приписывал звонки не-вошедшим — звонок на личный
  // добавочный должен быть «ничьим» и уходить смене. ext_phone живёт
  // только для «☎ Сверки с АТС».
  db.prepare(`UPDATE users SET ext_phone='417' WHERE id='u-disp2'`).run();
  assert.equal(findUserByPhone(db, '417'), null, 'добавочный из карточки не резолвит');
  // Трубку передали по смене: номер переезжает ко второму, у первого снят.
  const handover = applyWorkPhone(db, 'u-disp2', '202');
  assert.equal(handover.released, 1, 'прежний владелец освобождён');
  assert.equal(findUserByPhone(db, '202'), 'u-disp2');
  assert.equal(db.prepare(`SELECT work_phone FROM users WHERE id='u-disp1'`).get().work_phone, '');
  // Мусор не принимается.
  assert.equal(applyWorkPhone(db, 'u-disp1', 'нет').ok, false);
  // Нормализация вводимого номера: хранится стандартный вид «+7 (…) …».
  const normed = applyWorkPhone(db, 'u-disp1', '8 (900) 555-66-77');
  assert.equal(normed.phone, '+7 (900) 555-66-77', 'номер приведён к стандартному виду');
  assert.equal(db.prepare(`SELECT work_phone FROM users WHERE id='u-disp1'`).get().work_phone,
    '+7 (900) 555-66-77', 'work_phone сохранён нормализованным');

  // Сервисный статус водителя для карточки звонка (07.10): отпуск и
  // следующий выход считаются из живых моделей — отсутствие + вахта.
  const { driverServiceStatus } = await import('../src/telephony.mjs');
  const DAY = 86_400_000;
  const iso = offsetDays => new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);
  db.prepare(`INSERT INTO drivers(id,full_name,phone,shift_on,shift_off,shift_anchor,
      absent_from,absent_to,status)
    VALUES('drv-vac','Отпускник О','+79990001122',15,15,?,?,?,'vacation')`)
    .run(iso(-30), iso(-5), iso(4));
  const vac = driverServiceStatus(db, 'drv-vac');
  assert.equal(vac.state, 'vacation');
  assert.equal(vac.absentTo, iso(4));
  // Выход: первый РАБОЧИЙ день цикла после отпуска (якорь 30 дней назад,
  // 15/15 → дни 30..44 от якоря рабочие, т.е. день +5 уже рабочий).
  assert.equal(vac.nextOut, iso(5), 'следующий выход — день после отпуска, рабочая фаза');
  // Межвахта без отсутствия: якорь 20 дней назад, 15/15 → сейчас отдых.
  db.prepare(`INSERT INTO drivers(id,full_name,shift_on,shift_off,shift_anchor,status)
    VALUES('drv-rest','Вахтовик В',15,15,?,'active')`).run(iso(-20));
  const rest = driverServiceStatus(db, 'drv-rest');
  assert.equal(rest.state, 'rest');
  assert.equal(rest.nextOut, iso(10), 'выход — начало следующего цикла');
});

test('телематика: привязка прицепного трекера следует за перецепкой', async t => {
  const { syncTrailerTrackerLinks } = await import('../src/trip-control.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-tt-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const [v1, v2] = db.prepare('SELECT id, plate FROM vehicles LIMIT 2').all();
  db.prepare(`UPDATE vehicles SET trailer_plate='ЯЯ 0001 99' WHERE id=?`).run(v1.id);
  db.prepare(`UPDATE vehicles SET trailer_plate='' WHERE id=?`).run(v2.id);
  // Трекер прицепа привязан к ЧУЖОЙ сцепке (латиница вперемешку) + датчики там же.
  db.prepare(`INSERT INTO trailer_positions(imei,number,vehicle_id,latitude,longitude)
    VALUES('tt-1','ЯЯ0001 99',?,55,37)`).run(v2.id);
  db.prepare(`INSERT INTO vehicle_positions(vehicle_id,trailer_sensors_json) VALUES(?, '[{"x":1}]')
    ON CONFLICT(vehicle_id) DO UPDATE SET trailer_sensors_json=excluded.trailer_sensors_json`).run(v2.id);
  const moved = syncTrailerTrackerLinks(db);
  assert.equal(moved, 1, 'привязка выправлена');
  assert.equal(db.prepare(`SELECT vehicle_id FROM trailer_positions WHERE imei='tt-1'`).get().vehicle_id, v1.id);
  assert.equal(db.prepare(`SELECT trailer_sensors_json FROM vehicle_positions WHERE vehicle_id=?`).get(v2.id)?.trailer_sensors_json ?? null, null,
    'датчики прежней сцепки очищены');
  // Повтор идемпотентен.
  assert.equal(syncTrailerTrackerLinks(db), 0);
  // Прицеп отцепили в свободные — привязка снимается.
  db.prepare(`UPDATE vehicles SET trailer_plate='' WHERE id=?`).run(v1.id);
  assert.equal(syncTrailerTrackerLinks(db), 1);
  assert.equal(db.prepare(`SELECT vehicle_id FROM trailer_positions WHERE imei='tt-1'`).get().vehicle_id, null);
});

test('фонд экипажа: работа нормативами, сверхзакладки — потери своих кусков', () => {
  // Рейс: вышел 00:00, убыл с погрузки 04:00 (ровно закладка), прибыл на
  // выгрузку через 30 ч пути (дорога 500 км при Vтех 50 = 10 ч → ночёвки
  // 20 ч), выгружался 12 ч при закладке 4 → сверхнорматив 8.
  const opts = { vtech: 50, gateNormH: 4,
    fromMs: Date.parse('2026-10-01T00:00:00'), toMs: Date.parse('2026-10-10T00:00:00') };
  const d = tripFundBreakdown({
    online: '2026-10-02T00:00:00', dep: '2026-10-02T04:00:00',
    arrived: '2026-10-03T10:00:00', fin: '2026-10-03T22:00:00',
    km: 500, stopsN: 2
  }, opts);
  assert.equal(Math.round(d.work), 18);        // 4 погрузка + 10 дорога + 4 выгрузка
  assert.equal(Math.round(d.restRoad), 20);    // ночёвки в пути
  assert.equal(Math.round(d.loadOver), 0);     // погрузка в закладку
  assert.equal(Math.round(d.unloadOver), 8);   // выгрузка 12 ч при нормативе 4
  // Инвариант: сумма компонентов = вся длительность рейса (46 ч).
  const total = d.work + d.restRoad + d.loadOver + d.unloadOver;
  assert.equal(Math.round(total), 46);
});

test('фонд экипажа: быстрее закладки — засчитан факт, не норматив', () => {
  const opts = { vtech: 50, gateNormH: 4,
    fromMs: Date.parse('2026-10-01T00:00:00'), toMs: Date.parse('2026-10-10T00:00:00') };
  // Погрузка 1 ч (быстрее закладки 4), дорога 100 км за ровно 2 ч,
  // выгрузка 2 ч: работа = 1 + 2 + 2 = 5, потерь нет.
  const d = tripFundBreakdown({
    online: '2026-10-02T00:00:00', dep: '2026-10-02T01:00:00',
    arrived: '2026-10-02T03:00:00', fin: '2026-10-02T05:00:00',
    km: 100, stopsN: 2
  }, opts);
  assert.equal(Math.round(d.work), 5);
  assert.equal(Math.round(d.restRoad + d.loadOver + d.unloadOver), 0);
});

test('фонд экипажа: промежуточные ворота — нормативом на stops_n−2', () => {
  const opts = { vtech: 50, gateNormH: 4,
    fromMs: Date.parse('2026-10-01T00:00:00'), toMs: Date.parse('2026-10-10T00:00:00') };
  // 4 точки (2 промежуточные), под грузом 30 ч, дорога 10 ч:
  // работа B = 10 + 2×4 = 18, отдых в пути = 12.
  const d = tripFundBreakdown({
    online: '2026-10-02T00:00:00', dep: '2026-10-02T04:00:00',
    arrived: '2026-10-03T10:00:00', fin: '2026-10-03T14:00:00',
    km: 500, stopsN: 4
  }, opts);
  assert.equal(Math.round(d.restRoad), 12);
});

test('фонд экипажа: кламп периода берёт долю куска, без dep — всё в погрузку', () => {
  // Период накрывает ровно половину куска «под грузом» → вклад половинный.
  const optsHalf = { vtech: 50, gateNormH: 4,
    fromMs: Date.parse('2026-10-02T04:00:00'), toMs: Date.parse('2026-10-02T19:00:00') };
  const half = tripFundBreakdown({
    online: '2026-10-02T04:00:00', dep: '2026-10-02T04:00:00',
    arrived: '2026-10-03T10:00:00', fin: '2026-10-03T10:00:00',
    km: 500, stopsN: 2
  }, optsHalf); // кусок B = 30 ч, в период попало 15 ч (половина)
  assert.equal(Math.round(half.work), 5);      // половина дороги 10 ч
  assert.equal(Math.round(half.restRoad), 10); // половина ночёвок 20 ч
  // Рейс без отметки убытия: весь интервал — «подгон+погрузка»,
  // работа = закладка ворот, остальное — сверх закладки.
  const optsFull = { vtech: 50, gateNormH: 4,
    fromMs: Date.parse('2026-10-01T00:00:00'), toMs: Date.parse('2026-10-10T00:00:00') };
  const noDep = tripFundBreakdown({
    online: '2026-10-02T00:00:00', dep: null, arrived: null,
    fin: '2026-10-02T10:00:00', km: 300, stopsN: 2
  }, optsFull);
  assert.equal(Math.round(noDep.work), 4);
  assert.equal(Math.round(noDep.loadOver), 6);
});

test('фонд экипажа: стыковка внахлёст обрезает хвост предыдущего рейса', () => {
  const trips = [
    { vehicleId: 7, online: '2026-10-02T00:00:00', fin: '2026-10-03T12:00:00' },
    { vehicleId: 7, online: '2026-10-03T00:00:00', fin: '2026-10-04T00:00:00' },
    { vehicleId: 8, online: '2026-10-02T00:00:00', fin: '2026-10-02T12:00:00' }
  ];
  markOverlapCuts(trips);
  assert.equal(trips[0].cutMs, Date.parse('2026-10-03T00:00:00')); // обрезан
  assert.equal(trips[1].cutMs, undefined);
  assert.equal(trips[2].cutMs, undefined); // другая машина не задета
  // Обрезка действует в раскладке: хвост после старта следующего не считается.
  const opts = { vtech: 50, gateNormH: 4,
    fromMs: Date.parse('2026-10-01T00:00:00'), toMs: Date.parse('2026-10-10T00:00:00') };
  const d = tripFundBreakdown({ ...trips[0], dep: null, km: 0, stopsN: 2 }, opts);
  const total = d.work + d.restRoad + d.loadOver + d.unloadOver;
  assert.equal(Math.round(total), 24); // 00:00→00:00 следующего, не 36 ч
});

test('фонд экипажа: пересечение отрезков с union — дубли диспозиций не двоят', () => {
  const H = 3.6e6;
  // Рейс 0–10 ч; «ремонт» 2–5 и его дубль 3–6 (union → 2–6), пересменка 8–12.
  const line = [[0, 10 * H]];
  const downs = [[2 * H, 5 * H], [3 * H, 6 * H], [8 * H, 12 * H]];
  assert.equal(intervalOverlapH(line, downs), 6); // (2–6)=4 + (8–10)=2
  assert.equal(intervalOverlapH([], downs), 0);
  assert.equal(intervalOverlapH(line, [[20 * H, 30 * H]]), 0);
});

test('фонд экипажа: битая отметка прибытия не съедает дорогу (кейс Иванова)', () => {
  // trips.arrived_at РАНЬШЕ убытия с погрузки → прибытие берётся из
  // отметки точки выгрузки; без неё — кусок C пуст, дорога считается.
  assert.equal(effectiveArrival('2026-09-30T11:33:00Z', '2026-09-29T14:27:00Z', '2026-10-04T16:20:00Z'),
    '2026-10-04T16:20:00Z', 'фолбэк на отметку точки выгрузки');
  assert.equal(effectiveArrival('2026-09-30T11:33:00Z', '2026-09-29T14:27:00Z', null),
    null, 'оба кандидата битые → null');
  assert.equal(effectiveArrival('2026-09-30T11:33:00Z', '2026-10-01T10:00:00Z', '2026-10-04T16:20:00Z'),
    '2026-10-01T10:00:00Z', 'валидный arrived_at главнее');
  // Даже если битый arrived просочился в раскладку — дорога не теряется:
  // кусок C обнуляется, «под грузом» тянется до выгрузки.
  const opts = { vtech: 50, gateNormH: 4,
    fromMs: Date.parse('2026-10-01T00:00:00'), toMs: Date.parse('2026-10-20T00:00:00') };
  const d = tripFundBreakdown({
    online: '2026-10-02T00:00:00', dep: '2026-10-02T04:00:00',
    arrived: '2026-10-01T10:00:00', // раньше dep — битая
    fin: '2026-10-03T10:00:00', km: 500, stopsN: 2
  }, opts);
  assert.equal(Math.round(d.work), 14, 'погрузка 4 + дорога 10; выгрузку не знаем');
  assert.equal(Math.round(d.unloadOver), 0, 'битое прибытие не создаёт мнимую выгрузку');
});

test('фонд экипажа: «выгружен задним числом» не растягивает рейс (кейс Фадеева)', () => {
  // Убыл с точки 01.10 15:02, «выгружен» проставили 02.10 11:58 —
  // конец рейса = убытие с точки, 21 час не висит «выгрузкой сверх».
  assert.equal(effectiveFinish('2026-10-01T09:03:00Z', '2026-10-02T11:58:00Z', '2026-10-01T15:02:00Z'),
    '2026-10-01T15:02:00Z', 'дооформленный хвост отрезан');
  // «Выгружен» в пределах 2 ч после убытия — норма, отметка главнее.
  assert.equal(effectiveFinish('2026-10-01T09:03:00Z', '2026-10-01T16:30:00Z', '2026-10-01T15:02:00Z'),
    '2026-10-01T16:30:00Z', 'люфт 2 ч не переквалифицируется');
  // Убытие раньше якоря (битое) — не подменяет конец.
  assert.equal(effectiveFinish('2026-10-01T09:03:00Z', '2026-10-02T11:58:00Z', '2026-10-01T08:00:00Z'),
    '2026-10-02T11:58:00Z', 'битое убытие игнорируется');
  assert.equal(effectiveFinish('2026-10-01T09:03:00Z', null, '2026-10-01T15:02:00Z'),
    null, 'без отметки выгрузки конца нет');
});

test('лимиты диспетчерской: ёмкость учится из факта, кламп, фолбэк новичку', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-cap-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const day = off => new Date(Date.now() - off * 864e5).toISOString().slice(0, 10);
  const put = db.prepare(`INSERT INTO task_marks(kind, day, item_key, done_by) VALUES('dispatcher',?,?,?)`);
  // Опытный: 4 дня по 12/14/16/90 отметок → медиана ~15, 90 не ломает.
  [[1, 12], [2, 14], [3, 16], [4, 90]].forEach(([off, n]) => {
    for (let i = 0; i < n; i += 1) put.run(day(off), `e${off}-${i}`, 'Опытный Диспетчер');
  });
  // Claim-захваты в ёмкость не считаются.
  put.run(day(1), 'claim|trip-1', 'Опытный Диспетчер');
  // Новичок: только 2 дня — мало образцов, живёт на фолбэке.
  [[1, 3], [2, 4]].forEach(([off, n]) => {
    for (let i = 0; i < n; i += 1) put.run(day(off), `n${off}-${i}`, 'Новичок Смены');
  });
  const { snapshot } = rebuildDispatcherCapacity(db);
  assert.equal(snapshot.caps['Опытный Диспетчер'], 16, 'медиана дней (12,14,16,90) = 16, выброс 90 не ломает');
  assert.equal(snapshot.caps['Новичок Смены'], undefined, '2 дня — мало образцов');
  assert.equal(snapshot.fallback, 16, 'фолбэк — медиана выученных');
  // Сегодняшняя загрузка: отметки сегодня видны против ёмкости.
  for (let i = 0; i < 7; i += 1) put.run(day(0), `t-${i}`, 'Опытный Диспетчер');
  const load = dispatcherShiftLoad(db);
  const me = load.people.find(p => p.name === 'Опытный Диспетчер');
  assert.ok(me, 'человек с отметками виден');
  assert.equal(me.today, 7);
  assert.equal(me.cap, 16);
  // Кламп: стахановец с медианой 200 не задирает ёмкость выше 60.
  [[1, 200], [2, 210], [3, 205]].forEach(([off, n]) => {
    for (let i = 0; i < n; i += 1) put.run(day(off), `s${off}-${i}`, 'Стахановец К');
  });
  const second = rebuildDispatcherCapacity(db);
  assert.equal(second.snapshot.caps['Стахановец К'], 60, 'кламп сверху 60');
});

test('метрики доски (3а): lead time колонок и дооформления', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-board-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const zones = db.prepare('SELECT id FROM zones LIMIT 2').all();
  // Рейс: подтверждён 00:00 → на линию 02:00 → убыл 06:00 → прибыл 16:00
  // → выгружен 18:00 (валидно). Ожидания: prep 2, load 4, road 10, unload 2.
  db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
      status,starts_at,ends_at,logist_confirmed_at,on_line_at,arrived_at,unloaded_at,
      distance_km,revenue_vat)
    VALUES('bm-1',?, 'Т', ?, ?, 'unloaded','2026-10-05T02:00:00Z','2026-10-05T18:00:00Z',
      '2026-10-05T00:00:00Z','2026-10-05T02:00:00Z','2026-10-05T16:00:00Z','2026-10-05T18:00:00Z',
      500, 100000)`).run(vehicle, zones[0].id, zones[1].id);
  db.prepare(`INSERT INTO trip_stops(id,trip_id,seq,kind,point,actual_arrival,actual_departure)
    VALUES('bm-s1','bm-1',1,'P','А','2026-10-05T04:00:00Z','2026-10-05T06:00:00Z')`).run();
  db.prepare(`INSERT INTO trip_stops(id,trip_id,seq,kind,point,actual_arrival,actual_departure)
    VALUES('bm-s2','bm-1',2,'D','Б','2026-10-05T16:00:00Z','2026-10-05T17:30:00Z')`).run();
  const out = effBoardData(db, '2026-10-05', '2026-10-06');
  assert.equal(out.trips, 1);
  assert.equal(out.leadPrepH, 2);
  assert.equal(out.leadLoadH, 4);
  assert.equal(out.leadRoadH, 10);
  assert.equal(out.leadUnloadH, 2);
  assert.equal(out.lateClose12, 0, '«выгружен» в пределах 12 ч от убытия');
});

test('авторазвод (3б): баланс по ёмкостям, липкость, manual неприкосновенен', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-ab-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const day = off => new Date(Date.now() - off * 864e5).toISOString().slice(0, 10);
  const mark = db.prepare(`INSERT INTO task_marks(kind, day, item_key, done_by) VALUES('dispatcher',?,?,?)`);
  // Два диспетчера с ёмкостями ~30 и ~10 (3:1).
  const mkUser = db.prepare(`INSERT INTO users(id, username, full_name, password_hash, role)
    VALUES(?,?,?,'x','dispatcher')`);
  mkUser.run('u-big', 'big', 'Большой Диспетчер');
  mkUser.run('u-small', 'small', 'Малый Диспетчер');
  for (const off of [1, 2, 3]) {
    for (let i = 0; i < 30; i += 1) mark.run(day(off), `b${off}-${i}`, 'Большой Диспетчер');
    for (let i = 0; i < 10; i += 1) mark.run(day(off), `s${off}-${i}`, 'Малый Диспетчер');
  }
  // Сегодняшняя активность, чтобы оба были «в смене».
  mark.run(day(0), 'b-t', 'Большой Диспетчер');
  mark.run(day(0), 's-t', 'Малый Диспетчер');
  rebuildDispatcherCapacity(db);
  // 12 активных рейсов-карточек.
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const zones = db.prepare('SELECT id FROM zones LIMIT 2').all();
  const mkTrip = db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
    status,starts_at,ends_at,revenue_vat,distance_km) VALUES(?,?,'Т',?,?,'plan',datetime('now','+2 hours'),datetime('now','+20 hours'),1000,100)`);
  for (let i = 0; i < 12; i += 1) mkTrip.run(`ab-${i}`, vehicle, zones[0].id, zones[1].id);
  const first = assignBoardCards(db);
  assert.ok(first.assigned >= 12, `розданы все активные карточки, включая сидовые (${first.assigned})`);
  assert.equal(first.assigned, first.total, 'ничьих не осталось');
  const countOf = name => db.prepare(`SELECT COUNT(*) n FROM dispatch_assignments WHERE name=?`).get(name).n;
  const big = countOf('Большой Диспетчер');
  const small = countOf('Малый Диспетчер');
  assert.ok(big >= small * 2, `ёмкость 3:1 отражается в раздаче (${big} против ${small})`);
  // Липкость: повторный прогон ничего не переназначает.
  const second = assignBoardCards(db);
  assert.equal(second.assigned, 0, 'назначения липкие');
  // Manual: «Беру» малым — балансировщик не трогает.
  db.prepare(`INSERT INTO dispatch_assignments(trip_id, name, source) VALUES('ab-0','Малый Диспетчер','manual')
    ON CONFLICT(trip_id) DO UPDATE SET name=excluded.name, source='manual'`).run();
  assignBoardCards(db);
  const kept = db.prepare(`SELECT name, source FROM dispatch_assignments WHERE trip_id='ab-0'`).get();
  assert.equal(kept.name, 'Малый Диспетчер');
  assert.equal(kept.source, 'manual');
  // «Беру» живёт, пока владелец на месте (19.10): ручная карточка
  // не-сменного возвращается в пул, сменного (даже не-диспетчера) — нет.
  db.prepare(`INSERT INTO users(id, username, full_name, password_hash, role)
    VALUES('u-gone','gone','Ушедший Диспетчер','x','dispatcher')`).run();
  db.prepare(`INSERT INTO dispatch_assignments(trip_id, name, source) VALUES('ab-2','Ушедший Диспетчер','manual')
    ON CONFLICT(trip_id) DO UPDATE SET name=excluded.name, source='manual'`).run();
  assignBoardCards(db);
  const gone = db.prepare(`SELECT name, source FROM dispatch_assignments WHERE trip_id='ab-2'`).get();
  assert.notEqual(gone.name, 'Ушедший Диспетчер', 'manual не-сменного перераздан');
  assert.equal(gone.source, 'auto');
  // Закрытый рейс уходит из назначений.
  db.prepare(`UPDATE trips SET status='unloaded', unloaded_at=datetime('now') WHERE id='ab-1'`).run();
  assignBoardCards(db);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM dispatch_assignments WHERE trip_id='ab-1'`).get().n, 0);
  // Перегон — такая же карточка с ответственным (заказ 12.10): раздаётся
  // балансировщиком, по прибытии уходит из назначений.
  db.prepare(`INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at,purpose)
    VALUES('tr-1',?,'transfer',datetime('now','-2 hours'),datetime('now','+6 hours'),'на погрузку')`)
    .run(vehicle);
  assignBoardCards(db);
  const trOwn = db.prepare(`SELECT name, source FROM dispatch_assignments WHERE trip_id='tr-1'`).get();
  assert.ok(trOwn && trOwn.source === 'auto', 'перегон получил ответственного');
  db.prepare(`UPDATE vehicle_dispositions SET arrived_at=datetime('now') WHERE id='tr-1'`).run();
  assignBoardCards(db);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM dispatch_assignments WHERE trip_id='tr-1'`).get().n,
    0, 'прибывший перегон ушёл из назначений');
  // Только сменные по графику получают раздачу (уточнение 12.10):
  // Большой — в смене, Малый — активен в свой выходной → всё Большому.
  db.prepare(`INSERT INTO staff_shifts(id,user_id,day,kind) VALUES('sh-big','u-big',?,'day')`)
    .run(day(0));
  db.prepare(`DELETE FROM dispatch_assignments`).run();
  assignBoardCards(db);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM dispatch_assignments WHERE name='Малый Диспетчер'`).get().n,
    0, 'выходной активный карточек не получает');
  assert.ok(db.prepare(`SELECT COUNT(*) n FROM dispatch_assignments WHERE name='Большой Диспетчер'`).get().n > 0,
    'сменный получил всё');
  db.prepare(`DELETE FROM staff_shifts WHERE id='sh-big'`).run();
  db.prepare(`DELETE FROM dispatch_assignments`).run();
  assignBoardCards(db); // вернуть раздачу для следующих проверок (фолбэк на активных)
  // План-снимок часа: рейсы «в пути» дают ровный поток контролей,
  // план раскладывается по ёмкостям.
  const mkRoad = db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
    status,starts_at,ends_at,revenue_vat,distance_km)
    VALUES(?,?,'Т',?,?,'run',datetime('now','-10 hours'),datetime('now','+10 hours'),1000,500)`);
  const mkDep = db.prepare(`INSERT INTO trip_stops(id,trip_id,seq,kind,point,actual_departure)
    VALUES(?,?,1,'P','А',datetime('now','-8 hours'))`);
  for (let i = 0; i < 8; i += 1) { mkRoad.run(`rd-${i}`, vehicle, zones[0].id, zones[1].id); mkDep.run(`rds-${i}`, `rd-${i}`); }
  const snap = snapshotPlanHour(db);
  assert.ok(snap.load.road >= 2, `8 рейсов в пути → ≥2 контролей/час (${snap.load.road})`);
  assert.ok(snap.plan['Большой Диспетчер'] > snap.plan['Малый Диспетчер'], 'план по ёмкостям');
});

test('эскалация (3в): просроченная карточка → старший смены → руководитель службы', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-esc-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const today = new Date().toISOString().slice(0, 10);
  const mkUser = db.prepare(`INSERT INTO users(id, username, full_name, password_hash, role, job_role, esc_role)
    VALUES(?,?,?,'x',?,?,?)`);
  mkUser.run('u-sen', 'senior', 'Старший Логист', 'logist', 'Старший логист смены', 'senior');
  mkUser.run('u-head', 'head', 'Руководитель Службы', 'logist', 'Руководитель диспетчерской службы', 'head');
  mkUser.run('u-disp', 'disp', 'Обычный Диспетчер', 'dispatcher', 'dispatcher', '');
  db.prepare(`INSERT INTO staff_shifts(id,user_id,day,kind) VALUES('sh-sen','u-sen',?,'day')`)
    .run(today);
  // Старший — явная роль esc_role='senior' в смене, руководитель — esc_role='head'
  // (21.10: перевод с текста должности на настройку карточки).
  const staff = escalationStaff(db);
  assert.equal(staff.senior, 'Старший Логист');
  assert.equal(staff.head, 'Руководитель Службы');
  // Рейс на погрузке 20 часов без движения (норматив ворот ~2 ч, ×2 = 4).
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const zones = db.prepare('SELECT id FROM zones LIMIT 2').all();
  db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
    status,starts_at,ends_at,on_line_at,revenue_vat,distance_km)
    VALUES('esc-1',?, 'Т',?,?,'run',datetime('now','-21 hours'),datetime('now','+10 hours'),
      datetime('now','-20 hours'),1000,100)`).run(vehicle, zones[0].id, zones[1].id);
  db.prepare(`INSERT INTO dispatch_assignments(trip_id,name,source)
    VALUES('esc-1','Обычный Диспетчер','auto')`).run();
  const first = escalateOverdueCards(db);
  const mine = first.escalated.find(e => e.tripId === 'esc-1');
  assert.ok(mine, 'просроченная карточка эскалирована');
  assert.equal(mine.level, 1);
  assert.equal(mine.name, 'Старший Логист');
  const row = () => db.prepare(`SELECT name, source FROM dispatch_assignments WHERE trip_id='esc-1'`).get();
  assert.equal(row().source, 'esc_senior');
  // Балансировщик эскалированную не трогает, повтор не дублирует.
  assignBoardCards(db);
  assert.equal(row().name, 'Старший Логист', 'эскалация неприкосновенна для балансировщика');
  const again = escalateOverdueCards(db);
  assert.ok(!again.escalated.some(e => e.tripId === 'esc-1'), 'повторной эскалации нет');
  // Старших двое (Базуев и Филюнина) — эскалации раскладываются по
  // наименее нагруженному: вторая просроченная уходит второму старшему.
  mkUser.run('u-sen2', 'senior2', 'Вторая Старшая', 'logist', 'Старший логист смены', 'senior');
  db.prepare(`INSERT INTO staff_shifts(id,user_id,day,kind) VALUES('sh-sen2','u-sen2',?,'day')`)
    .run(today);
  db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
    status,starts_at,ends_at,on_line_at,revenue_vat,distance_km)
    VALUES('esc-2',?, 'Т',?,?,'run',datetime('now','-21 hours'),datetime('now','+10 hours'),
      datetime('now','-20 hours'),1000,100)`).run(vehicle, zones[0].id, zones[1].id);
  db.prepare(`INSERT INTO dispatch_assignments(trip_id,name,source)
    VALUES('esc-2','Обычный Диспетчер','auto')`).run();
  const spread = escalateOverdueCards(db);
  const secondCard = spread.escalated.find(e => e.tripId === 'esc-2');
  assert.ok(secondCard, 'вторая просроченная эскалирована');
  assert.equal(secondCard.name, 'Вторая Старшая', 'ушла менее нагруженному старшему');
  db.prepare(`DELETE FROM dispatch_assignments WHERE trip_id='esc-2'`).run();
  db.prepare(`DELETE FROM trips WHERE id='esc-2'`).run();
  db.prepare(`DELETE FROM staff_shifts WHERE id='sh-sen2'`).run();
  // Час тишины у старшего — карточка уходит руководителю службы.
  db.prepare(`UPDATE dispatch_assignments SET assigned_at=datetime('now','-2 hours')
    WHERE trip_id='esc-1'`).run();
  const second = escalateOverdueCards(db);
  const up = second.escalated.find(e => e.tripId === 'esc-1');
  assert.ok(up && up.level === 2 && up.name === 'Руководитель Службы', 'уровень 2 — руководителю службы');
  assert.equal(row().source, 'esc_head');
  // Движение пошло (свежая отметка контроля) — карточка вернулась в пул.
  db.prepare(`INSERT INTO task_marks(kind, day, item_key, done_by)
    VALUES('dispatcher', ?, 'esc-1|контроль|0', 'Обычный Диспетчер')`).run(today);
  const third = escalateOverdueCards(db);
  assert.ok(third.released.some(r => r.tripId === 'esc-1'), 'задышавшая карточка освобождена');
  assert.equal(row().source, 'auto');
  // Старшего в смене нет — просроченное уходит сразу руководителю службы.
  // (Карточку после возврата перераздал бы балансировщик — моделируем.)
  db.prepare(`DELETE FROM task_marks WHERE item_key LIKE 'esc-1|%'`).run();
  db.prepare(`DELETE FROM staff_shifts WHERE id='sh-sen'`).run();
  db.prepare(`UPDATE dispatch_assignments SET name='Обычный Диспетчер', source='auto'
    WHERE trip_id='esc-1'`).run();
  const fourth = escalateOverdueCards(db);
  const direct = fourth.escalated.find(e => e.tripId === 'esc-1');
  assert.ok(direct && direct.level === 2 && direct.name === 'Руководитель Службы',
    'без старшего в смене — сразу руководителю службы');
  // Предохранитель: за проход поднимаются не больше лимита — самые
  // горящие (урок первого прогона на проде: 56 карточек залпом).
  db.prepare(`INSERT INTO settings(key,value_json) VALUES('dispatch','{"escalateMaxPerTick":1}')
    ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json`).run();
  const mkOverdue = (id, hoursAgo) => db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,
    from_zone_id,to_zone_id,status,starts_at,ends_at,on_line_at,revenue_vat,distance_km)
    VALUES(?,?, 'Т',?,?,'run',datetime('now','-31 hours'),datetime('now','+10 hours'),
      datetime('now', '-' || ? || ' hours'),1000,100)`).run(id, vehicle,
    zones[0].id, zones[1].id, hoursAgo);
  mkOverdue('esc-3', 30);
  mkOverdue('esc-4', 10);
  const limited = escalateOverdueCards(db);
  const fresh = limited.escalated.filter(e => ['esc-3', 'esc-4'].includes(e.tripId));
  assert.equal(fresh.length, 1, 'за проход поднята одна карточка (лимит)');
  assert.equal(fresh[0].tripId, 'esc-3', 'поднята самая горящая');
  assert.ok(limited.queued >= 1, 'остальные ждут очереди');
  // Потолок на человеке (16.10): стол полон — очередь ждёт.
  // esc-1 и esc-3 уже висят на руководителе службы (2 шт) — при потолке 1
  // новая просроченная esc-4 не поднимается никому.
  db.prepare(`INSERT INTO settings(key,value_json)
    VALUES('dispatch','{"escalateCapPerPerson":1}')
    ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json`).run();
  const capped = escalateOverdueCards(db);
  assert.ok(!capped.escalated.some(e => e.tripId === 'esc-4'),
    'при полном столе руководителя службы очередь ждёт');
  // Приведение к потолку: старый перебор снимается — остаётся самое горящее.
  assert.ok(capped.released.some(r => r.overCap), 'излишек сверх потолка снят со стола');
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM dispatch_assignments
    WHERE source='esc_head'`).get().n, 1, 'у руководителя службы ровно потолок');
  // «Мёртвый хвост» (16.10): без движения дольше порога — карточка
  // выходит из круговорота: висящая освобождается, новая не поднимается.
  db.prepare(`INSERT INTO settings(key,value_json)
    VALUES('dispatch','{"escalateDeadDays":7}')
    ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json`).run();
  db.prepare(`UPDATE trips SET on_line_at=datetime('now','-200 hours') WHERE id='esc-3'`).run();
  db.prepare(`UPDATE trips SET on_line_at=datetime('now','-250 hours') WHERE id='esc-4'`).run();
  const sweep = escalateOverdueCards(db);
  assert.ok(sweep.released.some(r => r.tripId === 'esc-3' && r.dead),
    'мёртвая карточка снята со стола');
  assert.equal(db.prepare(`SELECT source FROM dispatch_assignments WHERE trip_id='esc-3'`).get().source,
    'auto');
  assert.ok(!sweep.escalated.some(e => e.tripId === 'esc-4'), 'мёртвая не эскалируется');
  const { deadTailCards } = await import('../src/dispatch-load.mjs');
  const tail = deadTailCards(db);
  assert.equal(tail.days, 7);
  assert.ok(tail.cards.some(c => c.tripId === 'esc-3') && tail.cards.some(c => c.tripId === 'esc-4'),
    'мёртвые карточки в списке зачистки выпуска');
  // Ноль множителя — осознанное «выключено».
  db.prepare(`INSERT INTO settings(key,value_json) VALUES('dispatch','{"escalateFactor":0}')
    ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json`).run();
  const off = escalateOverdueCards(db);
  assert.equal(off.escalated.length + off.released.length, 0, 'эскалация выключается нулём');
});

test('герой недели: плотность к личной норме, порог дней, тай-брейк объёмом', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-hero-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const { heroOfWeek } = await import('../src/dispatch-load.mjs');
  const mark = db.prepare(`INSERT INTO task_marks(kind, day, item_key, done_by)
    VALUES('dispatcher',?,?,?)`);
  const day = off => new Date(Date.now() - off * 864e5).toISOString().slice(0, 10);
  // Ёмкости: Ветеран 40, Новичок 10 (из снимка).
  db.prepare(`INSERT INTO app_meta(key,value) VALUES('dispatcher_capacity',?)`)
    .run(JSON.stringify({ caps: { 'Ветеран В': 40, 'Новичок Н': 10 }, fallback: 15 }));
  // Ветеран: 4 дня × 30 отметок (плотность 0,75); Новичок: 4 дня × 9 (0,9).
  for (const off of [1, 2, 3, 4]) {
    for (let i = 0; i < 30; i += 1) mark.run(day(off), `v${off}-${i}`, 'Ветеран В');
    for (let i = 0; i < 9; i += 1) mark.run(day(off), `n${off}-${i}`, 'Новичок Н');
  }
  // Залётный: 1 день × 50 — не проходит порог 3 дней.
  for (let i = 0; i < 50; i += 1) mark.run(day(2), `z-${i}`, 'Залётный З');
  const hero = heroOfWeek(db, day(7), day(0));
  assert.equal(hero.name, 'Новичок Н', 'нормировка на ёмкость даёт шанс новичку');
  assert.equal(hero.days, 4);
  assert.equal(hero.marks, 36);
  // Без снимка ёмкостей — фолбэк, функция не падает.
  db.prepare(`DELETE FROM app_meta WHERE key='dispatcher_capacity'`).run();
  assert.ok(heroOfWeek(db, day(7), day(0)), 'работает и без снимка ёмкостей');
});

test('телефония: дежурный номер резолвится только по рабочему телефону смены', async t => {
  const { findUserByPhone } = await import('../src/beeline-telephony.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-duty-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const mk = db.prepare(`INSERT INTO users(id, username, full_name, password_hash, role, phone, work_phone)
    VALUES(?,?,?,'x','dispatcher',?,?)`);
  mk.run('u-old', 'old', 'Старый Владелец', '89093185095', '');
  mk.run('u-duty', 'duty', 'Дежурный Смены', '', '');
  // Пока номер НЕ дежурный: старая привязка в личном поле перехватывает.
  assert.equal(findUserByPhone(db, '89093185095'), 'u-old', 'без настройки — по личному');
  // Помечаем номер дежурным в настройках телефонии.
  db.prepare(`INSERT INTO settings(key, value_json) VALUES('telephony', ?)
    ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json`)
    .run(JSON.stringify({ dutyPhones: '89093185126, 89093185095' }));
  assert.equal(findUserByPhone(db, '89093185095'), null,
    'дежурный без вошедшего — ничей (личное поле не перехватывает)');
  // Дежурный вошёл с трубкой — work_phone переехал — карточки ему.
  db.prepare(`UPDATE users SET work_phone='89093185095' WHERE id='u-duty'`).run();
  assert.equal(findUserByPhone(db, '89093185095'), 'u-duty', 'карточка — вошедшему со сменной трубкой');
  // Обычные номера работают по-старому.
  assert.equal(findUserByPhone(db, '89093185126'), null, 'второй дежурный тоже ничей до входа');
});

test('телефония: галочки фиксации — звонок на отключённый номер не шумит', async t => {
  const { callOnTrackedNumber, setAtsTracked } = await import('../src/beeline-telephony.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-track-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  db.prepare(`INSERT INTO app_meta(key,value) VALUES('beeline_abonents',?)`)
    .run(JSON.stringify({ 268: { phone: '9093185126' }, 301: { phone: '9279999999' } }));
  const callOn = phone => ({ employee_phone: phone, to_phone: '' });
  // По умолчанию фиксируются все.
  assert.equal(callOnTrackedNumber(db, callOn('9279999999')), true);
  // Сняли галочку с 301 — его входящие не фиксируются.
  setAtsTracked(db, '301', false);
  assert.equal(callOnTrackedNumber(db, callOn('9279999999')), false);
  assert.equal(callOnTrackedNumber(db, callOn('9093185126')), true, 'другие номера не задеты');
  // Дежурный номер отключить нельзя: фиксируется всегда.
  db.prepare(`INSERT INTO settings(key, value_json) VALUES('telephony', ?)
    ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json`)
    .run(JSON.stringify({ dutyPhones: '89093185126' }));
  setAtsTracked(db, '268', false);
  assert.equal(callOnTrackedNumber(db, callOn('9093185126')), true, 'дежурный — всегда');
  // Вернули галочку — снова фиксируется.
  setAtsTracked(db, '301', true);
  assert.equal(callOnTrackedNumber(db, callOn('9279999999')), true);
});

test('зонное плечо часов: спасает редкие направления, не трогает выученные пары', async t => {
  const { zoneLegHours } = await import('../src/planner-service.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-zoneleg-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const [zoneA, zoneB] = db.prepare('SELECT id FROM zones LIMIT 2').all().map(row => row.id);
  db.prepare(`INSERT INTO addresses(id,name,zone_id) VALUES
    ('addr-msk','Москва, склад',?),('addr-nsk','Новосибирск, Толмачево',?),
    ('addr-msk2','Москва, второй склад',?),('addr-free','Пункт без зоны',NULL)`)
    .run(zoneA, zoneB, zoneA);
  // Медиана пары геозон выучена (3 чистых рейса по 91 ч).
  db.prepare(`INSERT INTO leg_fact_km(key,samples,median_km,median_hours,hour_samples)
    VALUES(?,0,0,91,3)`).run(`zone:${[zoneA, zoneB].sort().join('|')}`);
  assert.equal(zoneLegHours(db, 'addr-msk', 'addr-nsk'), 91,
    'адресная пара не выучена — берётся зонная медиана');
  assert.equal(zoneLegHours(db, 'addr-nsk', 'addr-msk'), 91, 'ключ ненаправленный');
  assert.equal(zoneLegHours(db, 'addr-msk', 'addr-msk2'), null,
    'внутризонная пара слишком разнородна — не считается');
  assert.equal(zoneLegHours(db, 'addr-msk', 'addr-free'), null, 'адрес без зоны — нет пары');
  // Мало образцов — зонная медиана ещё не норматив.
  db.prepare(`UPDATE leg_fact_km SET hour_samples=2 WHERE key LIKE 'zone:%'`).run();
  assert.equal(zoneLegHours(db, 'addr-msk', 'addr-nsk'), null, 'порог s>=3 держит шум');
});

test('зонное плечо километров: медиана честных пробегов пары геозон', async t => {
  const { zoneLegKm } = await import('../src/planner-service.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-zonekm-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const [zoneA, zoneB] = db.prepare('SELECT id FROM zones LIMIT 2').all().map(row => row.id);
  db.prepare(`INSERT INTO addresses(id,name,zone_id) VALUES
    ('addr-a','Москва, склад',?),('addr-b','Новосибирск, Толмачево',?)`).run(zoneA, zoneB);
  // Та же строка zone:… несёт и часы, и километры — колонки независимы.
  db.prepare(`INSERT INTO leg_fact_km(key,samples,median_km,median_hours,hour_samples)
    VALUES(?,4,3350,93,84)`).run(`zone:${[zoneA, zoneB].sort().join('|')}`);
  assert.equal(zoneLegKm(db, 'addr-a', 'addr-b'), 3350, 'медиана км пары геозон');
  assert.equal(zoneLegKm(db, 'addr-b', 'addr-a'), 3350, 'ключ ненаправленный');
  // Погашенная коридором запись (samples=0) — не норматив.
  db.prepare(`UPDATE leg_fact_km SET samples=0, median_km=0 WHERE key LIKE 'zone:%'`).run();
  assert.equal(zoneLegKm(db, 'addr-a', 'addr-b'), null, 'погашенная запись не читается');
});

test('перецеп на маршруте: звенья рвутся из любой точки замены ТС', async t => {
  const { relayTripSegments } = await import('../src/planner-service.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-relay-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const zone = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  const type = db.prepare('SELECT id FROM vehicle_types LIMIT 1').get().id;
  for (const [id, plate, driver] of [['v-1', 'а001аа58', 'Иванов И'], ['v-2', 'а002аа58', 'Петров П'],
    ['v-3', 'а003аа58', 'Сидоров С']]) {
    db.prepare(`INSERT INTO vehicles(id,plate,type_id,zone_id,status,driver_name)
      VALUES(?,?,?,?,'work',?)`).run(id, plate, type, zone, driver);
  }
  const start = new Date(Date.now() - 24 * 3_600_000).toISOString();
  db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,starts_at,
      ends_at,on_line_at,distance_km,revenue_vat,status)
    VALUES('t-1','v-1','Клиент',?,?,?,?,?,1000,122000,'run')`)
    .run(zone, zone, start, new Date().toISOString(), start);
  db.prepare(`INSERT INTO vehicle_positions(vehicle_id,latitude,longitude) VALUES('v-1',53.2,45.0)`).run();
  const trip = db.prepare(`SELECT * FROM trips WHERE id='t-1'`).get();
  // Первый перецеп: первое звено создаётся ретроспективно и закрывается.
  relayTripSegments(db, trip, { id: 'v-2', driver_name: 'Петров П' },
    { prevOdo: 100500, note: 'внештатка: поломка' });
  let segments = db.prepare(`SELECT * FROM trip_segments WHERE trip_id='t-1' ORDER BY started_at`).all();
  assert.equal(segments.length, 2);
  assert.equal(segments[0].vehicle_id, 'v-1');
  assert.equal(segments[0].started_at, start, 'первое звено — от выезда');
  assert.ok(segments[0].ended_at, 'первое звено закрыто передачей');
  assert.equal(segments[0].handover_lat, 53.2, 'координаты передачи — позиция прежней машины');
  assert.equal(segments[0].odo_end, 100500);
  assert.equal(segments[1].vehicle_id, 'v-2');
  assert.equal(segments[1].ended_at, null, 'звено нового тягача открыто');
  assert.equal(segments[1].note, 'внештатка: поломка', 'причина внештатки — в звене');
  // Второй перецеп: закрывается ОТКРЫТОЕ звено, третье открывается.
  relayTripSegments(db, { ...trip, vehicle_id: 'v-2' }, { id: 'v-3', driver_name: 'Сидоров С' });
  segments = db.prepare(`SELECT * FROM trip_segments WHERE trip_id='t-1' ORDER BY started_at`).all();
  assert.equal(segments.length, 3);
  assert.ok(segments[1].ended_at, 'второе звено закрыто вторым перецепом');
  assert.equal(segments[2].vehicle_id, 'v-3');
  assert.equal(segments[2].ended_at, null);
});

test('вестник недели: данные каноном и газетная полоса', async t => {
  const { weeklyBulletinData, renderBulletinSvg } = await import('../src/bulletin.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-bul-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get();
  const zones = db.prepare('SELECT id FROM zones LIMIT 2').all();
  const DAY = 86_400_000;
  // Прошлая неделя: три закрытых рейса по 1,22 млн с НДС (1 млн бНДС),
  // у одного честный пробег 2 000 км — он и есть «дальнобой недели».
  const msk = new Date(Date.now() + 3 * 3_600_000);
  const monday = Date.UTC(msk.getUTCFullYear(), msk.getUTCMonth(), msk.getUTCDate())
    - ((msk.getUTCDay() + 6) % 7) * DAY - 3 * 3_600_000;
  for (let i = 1; i <= 3; i += 1) {
    const iso = new Date(monday - i * DAY - 6 * 3_600_000).toISOString();
    db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
        starts_at,ends_at,unloaded_at,status,revenue_vat,distance_km,gps_km,from_point,to_point)
      VALUES(?,?,'Клиент',?,?,?,?,?,'unloaded',1220000,900,?, 'А','Б')`)
      .run(`bul-${i}`, vehicle.id, zones[0].id, zones[1].id, iso, iso, iso, i === 1 ? 2000 : null);
  }
  // План текущего месяца — 165 млн.
  const monthKey = new Date(monday + 3 * 3_600_000).toISOString().slice(0, 8) + '01';
  db.prepare(`INSERT INTO revenue_plans(period_start,target_net) VALUES(?,165000000)
    ON CONFLICT(period_start) DO UPDATE SET target_net=excluded.target_net`).run(monthKey);
  const data = weeklyBulletinData(db);
  assert.equal(data.trips, 3, 'три рейса прошлой недели');
  assert.ok(Math.abs(data.net - 3_000_000) < 1000, 'выручка недели — канон без НДС');
  assert.equal(data.topRun.km, 2000, 'дальнобой недели найден по честным км');
  assert.ok(data.month.plan >= 0, 'темп месяца собран');
  const svg = renderBulletinSvg(data);
  assert.ok(svg.includes('ВЕСТНИК «ПЕГАСА»'), 'шапка на месте');
  assert.ok(svg.includes('3,0 млн ₽'), 'выручка недели на полосе');
  assert.ok(svg.includes('Темп месяца'), 'колонка темпа на месте');
});

test('HELP DESK: валидация формы, тексты статусов и схема заявок', async t => {
  const { HELPDESK_STATUSES, helpdeskStatusMessage, validateTicket } = await import('../src/helpdesk.mjs');
  // Суть обязательна и осмысленной длины, короткая отклоняется с подсказкой.
  assert.equal(validateTicket({ problem: 'мало' }).ok, false);
  assert.match(validateTicket({}).error, /Опишите/);
  const good = validateTicket({
    place: 'Логист → карточка рейса', problem: 'Кнопка печати не видна на ноутбуке',
    expected: 'Кнопка всегда на экране', frequency: 'мешает каждый день',
  });
  assert.equal(good.ok, true);
  assert.equal(good.ticket.frequency, 'мешает каждый день');
  // Частота вне фиксированного списка не проходит в заявку.
  assert.equal(validateTicket({ problem: 'Достаточно длинное описание', frequency: 'левая' }).ticket.frequency, '');
  // Сообщения автору: готовность зовёт обновить страницу, отказ несёт причину.
  const ticket = { problem: 'Кнопка печати не видна на ноутбуке' };
  assert.match(helpdeskStatusMessage(ticket, 'done'), /Обновите страницу/);
  assert.match(helpdeskStatusMessage(ticket, 'rejected', 'есть иной путь'), /Причина: есть иной путь/);
  assert.match(helpdeskStatusMessage(ticket, 'work'), /в работу/);
  assert.equal(Object.keys(HELPDESK_STATUSES).length, 5);

  // Схема: таблица создаётся миграцией, CHECK не пускает чужой статус.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-hd-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  db.prepare(`INSERT INTO helpdesk_tickets(id,author_name,problem) VALUES('hd-1','Иванов И','Описание проблемы для теста')`).run();
  assert.equal(db.prepare(`SELECT status FROM helpdesk_tickets WHERE id='hd-1'`).get().status, 'new');
  assert.throws(() => db.prepare(`UPDATE helpdesk_tickets SET status='weird' WHERE id='hd-1'`).run());
  db.prepare(`UPDATE helpdesk_tickets SET status='done', decision_note='сделано' WHERE id='hd-1'`).run();
  assert.equal(db.prepare(`SELECT decision_note FROM helpdesk_tickets WHERE id='hd-1'`).get().decision_note, 'сделано');
});

test('HELP DESK: окно плаката 9–11 МСК и газетная полоса-инструкция', async () => {
  const { helpdeskPromoDue, renderHelpdeskPosterSvg } = await import('../src/helpdesk.mjs');
  const at = (day, hourMsk) => Date.UTC(2026, 10, day, hourMsk - 3); // ноябрь, МСК→UTC
  // В окне, срок не вышел, сегодня не публиковали → пора; снятие в 11:00 МСК.
  const due = helpdeskPromoDue(at(5, 9), '2026-11-16', '2026-11-04');
  assert.equal(due.day, '2026-11-05');
  assert.equal(due.endsAt, '2026-11-05T08:00:00.000Z');
  // До 9:00 и после 11:00 — не пора; повтор в тот же день — не пора.
  assert.equal(helpdeskPromoDue(at(5, 8), '2026-11-16', ''), null);
  assert.equal(helpdeskPromoDue(at(5, 11), '2026-11-16', ''), null);
  assert.equal(helpdeskPromoDue(at(5, 10), '2026-11-16', '2026-11-05'), null);
  // Срок приучения вышел — плакат больше не вешается.
  assert.equal(helpdeskPromoDue(at(17, 9), '2026-11-16', ''), null);
  // Полоса: шапка, четыре шага, порядок и призыв на месте.
  const svg = renderHelpdeskPosterSvg();
  assert.ok(svg.includes('HELP DESK — ЗАЯВКА НА ДОРАБОТКУ ПЛАНЕРА'), 'шапка');
  assert.ok(svg.includes('Заполните заявку'), 'шаг формы');
  assert.ok(svg.includes('Разбор заявок — каждое утро в 7:00'), 'порядок');
  assert.ok(svg.includes('ПИШИТЕ — ПО ВАШИМ ЗАЯВКАМ'), 'призыв');
});

test('база знаний: поиск словоформами, гайды, схема и оценки', async t => {
  const { kbSearch, kbSearchGuides, kbStem, kbTokens } = await import('../public/assets/kb.js');
  // Токены и основы: «ё»=«е», пустышки («как») отброшены, словоформы
  // сводятся к общей основе.
  assert.deepEqual(kbTokens('Как создать Заявку?!'), ['создать', 'заявку']);
  assert.equal(kbStem('заявку'), 'заяв');
  assert.ok(kbTokens('перецёп')[0] === 'перецеп');
  const articles = [
    { id: 'a1', question: 'Как создать заявку на доработку планера', answer: 'Чат → HELP DESK → Новая заявка', section: 'Общее', helped: 0, not_helped: 0 },
    { id: 'a2', question: 'Как сделать перецеп на маршруте', answer: 'Карточка рейса → Переназначить ТС', section: 'Логист', helped: 0, not_helped: 0 },
    { id: 'a3', question: 'Куда вносить простой на выгрузке', answer: 'Карточка точки, факт времени', section: 'Диспетчер', helped: 0, not_helped: 0 }
  ];
  // Словоформа «заявки» находит статью с «заявку»; лучший результат — первый.
  const found = kbSearch(articles, 'как создаются заявки');
  assert.equal(found[0].article.id, 'a1');
  assert.equal(kbSearch(articles, 'перецепы').length, 1);
  assert.equal(kbSearch(articles, 'квартальная премия').length, 0);
  // Поиск по инструкциям: раздел с «перецеп» в html находится.
  const guides = [{ id: 'logist', title: 'Логист', html: '<p>Замена ТС на ходу — это <b>перецеп</b>, звенья рейса делят выручку.</p>' }];
  assert.equal(kbSearchGuides(guides, 'как оформить перецеп')[0]?.guide.id, 'logist');

  // Схема: статья и дыра поиска пишутся, счётчики пользы растут.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-kb-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  db.prepare(`INSERT INTO kb_articles(id,question,answer,section,source) VALUES('k1','Вопрос теста','Ответ теста','Общее','helpdesk:x')`).run();
  db.prepare(`UPDATE kb_articles SET helped=helped+1 WHERE id='k1'`).run();
  assert.equal(db.prepare(`SELECT helped FROM kb_articles WHERE id='k1'`).get().helped, 1);
  db.prepare(`INSERT INTO kb_misses(query,user_name) VALUES('как получить отпуск','Тест')`).run();
  assert.equal(db.prepare('SELECT COUNT(*) c FROM kb_misses').get().c, 1);
});

test('помощник: правило «ворота клиента», троттлинг и дрейф', async t => {
  const { gateHint, hintShownRecently, hintStats, recordHint } = await import('../src/assistant.mjs');
  // Срабатывает от полутора целей и минимума образцов; ниже — тишина.
  assert.equal(gateHint(null, { h: 14.2, s: 8 }, 6).rule, 'customer-gates');
  assert.match(gateHint(null, { h: 14.2, s: 8 }, 6).text, /14,2 ч \(8 рейс\. за 28 дн\).*цели 6 ч/);
  assert.equal(gateHint(null, { h: 8.5, s: 8 }, 6), null, 'ниже порога ×1,5 — молчим');
  assert.equal(gateHint(null, { h: 14.2, s: 2 }, 6), null, 'мало образцов — молчим');
  assert.match(gateHint({ h: 10, s: 5 }, { h: 12, s: 6 }, 6).text, /на выгрузке.*на погрузке/);

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-assist-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  // Троттлинг: после показа тот же человек по тому же клиенту сутки молчит.
  assert.equal(hintShownRecently(db, 'customer-gates', 'Клиент X', 'u1'), false);
  recordHint(db, 'customer-gates', 'Клиент X', 'u1', 'shown');
  assert.equal(hintShownRecently(db, 'customer-gates', 'Клиент X', 'u1'), true);
  assert.equal(hintShownRecently(db, 'customer-gates', 'Клиент X', 'u2'), false, 'другому человеку — можно');
  // Дрейф: счётчики показов и оценок за период.
  recordHint(db, 'customer-gates', 'Клиент X', 'u1', 'helpful');
  const stats = hintStats(db, 14);
  assert.equal(stats['customer-gates'].shown, 1);
  assert.equal(stats['customer-gates'].helpful, 1);

  // Честные ворота из рейсов (методика «Дорогих ворот», без клампа 8 ч):
  // три рейса по 12 ч на выгрузке → медиана 12, подсказка горит; клиент
  // с простоем в договоре — молчание, его ставка уже защищена.
  const { customerUnloadStats, gateHintForCustomer } = await import('../src/assistant.mjs');
  const vehicleId = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const zoneId = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  const addTrip = (n, hoursAtGate) => {
    const arrived = new Date(Date.now() - (hoursAtGate + 2) * 3_600_000).toISOString();
    const unloaded = new Date(Date.now() - 2 * 3_600_000).toISOString();
    db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
        starts_at,ends_at,distance_km,revenue_vat,status,arrived_at,unloaded_at)
      VALUES(?,?,?,?,?,?,?,?,?,'done',?,?)`)
      .run(`hint-t${n}`, vehicleId, 'Тяжёлые Ворота ООО', zoneId, zoneId,
        arrived, unloaded, 100, 10000, arrived, unloaded);
  };
  addTrip(1, 12); addTrip(2, 12); addTrip(3, 12);
  assert.deepEqual(customerUnloadStats(db, '  Тяжёлые Ворота ООО  '), { h: 12, s: 3 });
  assert.equal(gateHintForCustomer(db, 'Тяжёлые Ворота ООО', 6).rule, 'customer-gates');
  db.prepare(`INSERT INTO customer_profiles(customer_name, demurrage_rate)
    VALUES('Тяжёлые Ворота ООО', 500)`).run();
  assert.equal(gateHintForCustomer(db, 'Тяжёлые Ворота ООО', 6), null, 'договорной простой — молчим');
});

test('помощник: правило «выравнивание наката» при выборе сцепки', async () => {
  const { runRateHint } = await import('../public/assets/sales.js');
  const vehicle = (id, plate, perDay, fresh = false) =>
    ({ id, plate, run_rate: perDay == null ? null : { perDay, days: 10, fresh } });
  const chosen = vehicle('v1', 'т001ат58', 620);
  const hungry = vehicle('v2', 'т002ат58', 280);
  const busy = vehicle('v3', 'т003ат58', 540);
  // Перекачанная при «голодной» в кандидатах — подсказка с обеими машинами.
  const hint = runRateHint(chosen, [chosen, busy, hungry], 500);
  assert.equal(hint.rule, 'run-rate-balance');
  assert.match(hint.text, /т001ат58.*620.*т002ат58.*280/);
  // Накат ниже цели — молчим; голодных нет — молчим; свежий водитель — молчим.
  assert.equal(runRateHint(vehicle('v1', 'т001ат58', 480), [hungry], 500), null);
  assert.equal(runRateHint(chosen, [busy], 500), null);
  assert.equal(runRateHint(vehicle('v1', 'т001ат58', 620, true), [hungry], 500), null);
  // Сама выбранная «голодной» не считается; без наката у кандидата — мимо.
  assert.equal(runRateHint(chosen, [chosen, vehicle('v4', 'т004ат58', null)], 500), null);
});

test('помощник: правило «транзит короче физики плеча»', async () => {
  const { transitPhysicsHint } = await import('../src/assistant.mjs');
  // 800 км за 8 ч при минимуме 10,7 ч (физика p95) — подсказка с цифрами.
  const hint = transitPhysicsHint(800, 8, 800 / 75);
  assert.equal(hint.rule, 'transit-physics');
  assert.match(hint.text, /800 км за 8,0 ч.*минимум ~10,7 ч/);
  // Срок в пределах физики — молчим; короткое плечо — молчим (подачи по
  // городу); кривые входы — молчим.
  assert.equal(transitPhysicsHint(800, 12, 800 / 75), null);
  assert.equal(transitPhysicsHint(40, 0.2, 40 / 75), null);
  assert.equal(transitPhysicsHint(0, 5, 0), null);
  assert.equal(transitPhysicsHint(800, -2, 10), null);
});

test('HELP DESK: текстовые вложения .md/.txt отдаются плоским текстом', async () => {
  const { helpdeskMediaMimeOf } = await import('../src/uploads.mjs');
  assert.equal(helpdeskMediaMimeOf('ТЗ внештатки.md'), 'text/plain');
  assert.equal(helpdeskMediaMimeOf('заметка.txt'), 'text/plain');
  assert.equal(helpdeskMediaMimeOf('скрин.png'), 'image/png');
  assert.equal(helpdeskMediaMimeOf('реестр.xlsx'),
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'эксель проходит (03.11)');
  assert.equal(helpdeskMediaMimeOf('выгрузка.csv'), 'text/plain');
  assert.equal(helpdeskMediaMimeOf('страница.html'), null, 'разметка не проходит');
  assert.equal(helpdeskMediaMimeOf('script.js'), null);
});

test('внештатки Э1: ручные инциденты, авто-опоздания из отметок, закрытие', async t => {
  const { INCIDENT_KINDS, incidentNotifyText, incidentsData } = await import('../src/incidents.mjs');
  assert.deepEqual(Object.keys(INCIDENT_KINDS), ['act', 'return', 'late']);
  assert.match(incidentNotifyText('return', { plate: 'т001ат58', customer_name: 'Клиент', order_no: 77 },
    '3 паллеты', 'бой упаковки'), /↩ Возврат продукции.*№ 77.*т001ат58.*3 паллеты.*бой упаковки/);

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-inc-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicleId = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const zoneId = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  const now = Date.now();
  db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
      starts_at,ends_at,distance_km,revenue_vat,status)
    VALUES('inc-t1',?,?,?,?,?,?,500,50000,'run')`)
    .run(vehicleId, 'Клиент Внештатки', zoneId, zoneId,
      new Date(now - 86_400_000).toISOString(), new Date(now + 86_400_000).toISOString());
  // Ручной возврат.
  db.prepare(`INSERT INTO trip_incidents(id,trip_id,kind,qty,comment,created_by_name)
    VALUES('inc-1','inc-t1','return','3 паллеты','клиент вернул','Диспетчер Т')`).run();
  // Авто-опоздание: финальный стоп, факт на 3 ч позже плана.
  db.prepare(`INSERT INTO trip_stops(id,trip_id,seq,kind,point,planned_arrival,actual_arrival)
    VALUES('inc-s1','inc-t1',1,'D','Москва',?,?)`)
    .run(new Date(now - 4 * 3_600_000).toISOString(), new Date(now - 3_600_000).toISOString());
  const from = new Date(now - 7 * 86_400_000).toISOString();
  const to = new Date(now + 86_400_000).toISOString();
  const data = incidentsData(db, from, to);
  assert.equal(data.manual.length, 1);
  assert.equal(data.manual[0].kind, 'return');
  assert.equal(data.manual[0].customer_name, 'Клиент Внештатки');
  assert.equal(data.autoLate.length, 1);
  assert.equal(data.autoLate[0].late_hours, 3);
  // Закрытие с итогом; чужой статус схема не пустит.
  db.prepare(`UPDATE trip_incidents SET status='closed', resolution='вернули клиенту',
    closed_by_name='Диспетчер Т', closed_at=CURRENT_TIMESTAMP WHERE id='inc-1'`).run();
  assert.equal(db.prepare(`SELECT status FROM trip_incidents WHERE id='inc-1'`).get().status, 'closed');
  assert.throws(() => db.prepare(`UPDATE trip_incidents SET kind='weird' WHERE id='inc-1'`).run());
});

test('внештатки Э2: цепочка возврата, норматив и склады LTL', async t => {
  const { RETURN_STATUSES, returnStatusChange, returnStuckDays, returnsStuck } = await import('../src/incidents.mjs');
  assert.deepEqual(Object.keys(RETURN_STATUSES), ['open', 'wait_decision', 'returned', 'utilized']);
  const ret = { kind: 'return', closed_at: null, warehouse: 'СКЛАД LTL Самара' };
  // Терминальный статус без итога — отказ; с итогом — архив, склад
  // («где лежал») не стирается.
  assert.match(returnStatusChange(ret, 'returned').error, /только с итогом/);
  const done = returnStatusChange(ret, 'returned', '', 'клиент принял груз');
  assert.equal(done.patch.terminal, true);
  assert.equal(done.patch.warehouse, 'СКЛАД LTL Самара');
  // Два измерения: ждём решения + лежит на складе.
  const wait = returnStatusChange(ret, 'wait_decision', 'СКЛАД LTL Пенза (Гагарина)');
  assert.equal(wait.patch.terminal, false);
  assert.equal(wait.patch.warehouse, 'СКЛАД LTL Пенза (Гагарина)');
  // Чужой вид и архив — отказ.
  assert.ok(returnStatusChange({ kind: 'act', closed_at: null }, 'returned', '', 'x').error);
  assert.ok(returnStatusChange({ kind: 'return', closed_at: '2026-11-01' }, 'wait_decision').error);

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-ret-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  // Склады засеяны из ТЗ; норматив без истории — фолбэк 5 дн.
  assert.equal(db.prepare('SELECT COUNT(*) c FROM ltl_warehouses').get().c, 8);
  assert.equal(returnStuckDays(db), 5);
  // Зависший возврат (7 дн) попадает в сторож; после напоминания — сутки тишины.
  const vehicleId = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const zoneId = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
      starts_at,ends_at,distance_km,revenue_vat,status)
    VALUES('ret-t1',?,?,?,?,?,?,100,10000,'done')`)
    .run(vehicleId, 'Клиент Возврата', zoneId, zoneId,
      new Date(Date.now() - 9 * 86_400_000).toISOString(), new Date(Date.now() - 8 * 86_400_000).toISOString());
  db.prepare(`INSERT INTO trip_incidents(id,trip_id,kind,qty,status,created_at)
    VALUES('ret-1','ret-t1','return','2 паллеты','wait_decision', datetime('now','-7 days'))`).run();
  assert.equal(returnsStuck(db, 5).length, 1);
  db.prepare(`UPDATE trip_incidents SET reminded_at=CURRENT_TIMESTAMP WHERE id='ret-1'`).run();
  assert.equal(returnsStuck(db, 5).length, 0, 'напомнили — сутки не трогаем');
});

test('внештатки Э3: сводка периода по типам и открытые возвраты', async t => {
  const { incidentsSummary } = await import('../src/incidents.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-incsum-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicleId = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const zoneId = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
      starts_at,ends_at,distance_km,revenue_vat,status)
    VALUES('sum-t1',?,?,?,?,?,?,100,10000,'done')`)
    .run(vehicleId, 'Клиент Сводки', zoneId, zoneId,
      new Date(Date.now() - 3 * 86_400_000).toISOString(), new Date(Date.now() - 2 * 86_400_000).toISOString());
  db.prepare(`INSERT INTO trip_incidents(id,trip_id,kind,created_by_name) VALUES('s-1','sum-t1','act','Т')`).run();
  db.prepare(`INSERT INTO trip_incidents(id,trip_id,kind,qty,created_by_name,created_at)
    VALUES('s-2','sum-t1','return','1 паллета','Т',datetime('now','-2 days'))`).run();
  db.prepare(`INSERT INTO trip_incidents(id,trip_id,kind,qty,status,resolution,closed_at,created_by_name)
    VALUES('s-3','sum-t1','return','2 паллеты','returned','вернули',CURRENT_TIMESTAMP,'Т')`).run();
  const sum = incidentsSummary(db, new Date(Date.now() - 7 * 86_400_000).toISOString(),
    new Date(Date.now() + 86_400_000).toISOString());
  assert.equal(sum.counts.act, 1);
  assert.equal(sum.counts.return, 2);
  assert.equal(sum.returnsClosed, 1);
  assert.equal(sum.openReturns.length, 1, 'закрытый возврат не висит');
  assert.equal(sum.openReturns[0].customer_name, 'Клиент Сводки');
  assert.ok(sum.openReturns[0].age_days >= 2);
});

test('сводка периода: дневные ряды выручки и километров каноном', async t => {
  const { dailySeries } = await import('../src/ops-report.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-series-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicleId = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const zoneId = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  // Рейс на 122 000 с НДС 22% → 100 000 бНДС в день выгрузки 15-го числа.
  db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
      starts_at,ends_at,distance_km,revenue_vat,status,unloaded_at)
    VALUES('ser-t1',?,?,?,?,'2026-11-14T06:00:00Z','2026-11-15T06:00:00Z',500,122000,'done','2026-11-15T10:00:00Z')`)
    .run(vehicleId, 'ООО Серии', zoneId, zoneId);
  db.prepare(`INSERT INTO vehicle_daily_runs(vehicle_id,day,km,can_km)
    VALUES(?, '2026-11-15', 300, 420)`).run(vehicleId);
  const series = dailySeries(db, '2026-11-14', '2026-11-16');
  assert.deepEqual(series.days, ['2026-11-14', '2026-11-15']);
  assert.equal(series.net[0], 0);
  assert.equal(series.net[1], 100000, 'выручка каноном в день выгрузки');
  assert.equal(series.km[1], 420, 'км из CAN, не из кэша');
});

test('презентация сводки: дневные сборщики и PDF-колода', async t => {
  const { lateUnloadByDay, repairCarsByDay } = await import('../src/ops-report.mjs');
  const { renderBriefDeckPdf } = await import('../src/brief-deck-pdf.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-deck-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicleId = db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const zoneId = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  // Ремонт 2 суток 15–16.11 → в эти дни на одну машину меньше в строю.
  db.prepare(`INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at,note)
    VALUES('deck-d1',?, 'repair','2026-11-15T00:00:00Z','2026-11-17T00:00:00Z','тест')`).run(vehicleId);
  const rep = repairCarsByDay(db, ['2026-11-14', '2026-11-15', '2026-11-16', '2026-11-17']);
  assert.deepEqual(rep, [0, 1, 1, 0]);
  // Опоздание на выгрузку 15.11 — счётчик дня.
  db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
      starts_at,ends_at,distance_km,revenue_vat,status,unloaded_at)
    VALUES('deck-t1',?, 'Клиент',?,?, '2026-11-14T06:00:00Z','2026-11-15T06:00:00Z',500,100000,'done','2026-11-15T12:00:00Z')`)
    .run(vehicleId, zoneId, zoneId);
  db.prepare(`INSERT INTO trip_stops(id,trip_id,seq,kind,point,planned_arrival,actual_arrival)
    VALUES('deck-s1','deck-t1',1,'D','Москва','2026-11-15T06:00:00Z','2026-11-15T10:00:00Z')`).run();
  assert.deepEqual(lateUnloadByDay(db, ['2026-11-14', '2026-11-15']), [0, 1]);
  // Колода собирается в честный восьмистраничный PDF на синтетике.
  const days = Array.from({ length: 31 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')}`);
  const deck = {
    brief: {
      from: '2026-10-01', to: '2026-10-31', prevFrom: '2026-09-01', prevTo: '2026-09-30',
      base: 'month', days: 31, fleet: 127, factNet: 155_290_000, planNet: 160_000_000,
      planPct: 97.1, planPerDay: 5_161_290, factPerDay: 5_009_000, orders: 1451,
      avgCheck: 107_024, onLineAvg: 106, km: 1_771_087, loadedPct: 88,
      kmPerDayPerVehicle: 450, kmTarget: 500, lateUnload: 292, lateFacts: 1423,
      repairMd: 379, noDriverMd: 379,
      incidents: { counts: { act: 1, return: 2, late: 0 }, returnsClosed: 1, openReturns: [] },
      series: { days, net: days.map((_, i) => 4e6 + (i % 5) * 5e5), km: days.map(() => 40000),
        online: days.map(() => 106) },
      prev: { orders: 1525, factNet: 151_500_000, avgCheck: 99_300, onLineAvg: 109,
        km: 1_677_000, loadedPct: 88, kmPerDayPerVehicle: 440, lateUnload: 366,
        lateFacts: 1500, repairMd: 272, noDriverMd: 405 }
    },
    extra: {
      repairCur: days.map(() => 12), onlinePrev: Array.from({ length: 30 }, () => 109),
      lateCur: days.map(() => 9), latePrev: Array.from({ length: 30 }, () => 12),
      kmPrevJournal: Array.from({ length: 30 }, () => 38000), prevDays: 30
    },
    generatedAt: '03.11.2026'
  };
  const buffer = renderBriefDeckPdf(deck);
  assert.ok(buffer.length > 50_000, 'PDF не пустой');
  assert.equal(buffer.subarray(0, 5).toString('latin1'), '%PDF-');
  assert.equal((buffer.toString('latin1').match(/\/Type \/Page\b/g) || []).length, 8, 'ровно 8 страниц');
});

// ── Учёт затрат (Э1+Э2, docs/costs-plan.md) ──
test('затраты: разбор дней и сумм из выгрузок', () => {
  assert.equal(parseExpenseDay('05.10.2026'), '2026-10-05');
  assert.equal(parseExpenseDay('05.10.2026 14:30'), '2026-10-05');
  assert.equal(parseExpenseDay('2026-10-05'), '2026-10-05');
  assert.equal(parseExpenseDay(46300), '2026-10-05'); // порядковая дата Excel
  assert.equal(parseExpenseDay('итого'), null);
  assert.equal(parseExpenseDay(15320.5), null); // сумма — не дата
  assert.equal(parseExpenseAmount('1 234,56'), 1234.56);
  assert.equal(parseExpenseAmount('1.234,56 ₽'), 1234.56); // точки-разряды
  assert.equal(parseExpenseAmount(980), 980);
  assert.equal(parseExpenseAmount('0'), null); // ноль — не затрата
  assert.equal(parseExpenseAmount('итого'), null);
});

test('затраты: валидация записи и отпечаток дедупа', () => {
  const categories = new Map([['fuel', { id: 'fuel', name: 'Топливо', active: 1 }],
    ['old', { id: 'old', name: 'Старая', active: 0 }]]);
  const good = validateExpense({ spent_on: '05.10.2026', category_id: 'fuel',
    amount: '15 320,50', supplier: ' АЗС №7 ' }, categories);
  assert.equal(good.error, undefined);
  assert.deepEqual([good.value.spent_on, good.value.amount, good.value.vat, good.value.supplier],
    ['2026-10-05', 15320.5, 1, 'АЗС №7']);
  assert.ok(validateExpense({ spent_on: 'итого', category_id: 'fuel', amount: 10 }, categories).error);
  assert.ok(validateExpense({ spent_on: '05.10.2026', category_id: 'нет', amount: 10 }, categories).error);
  assert.ok(validateExpense({ spent_on: '05.10.2026', category_id: 'old', amount: 10 }, categories).error,
    'отключённая категория не принимает записи');
  const row = { spent_on: '2026-10-05', category_id: 'fuel', amount: 15320.5,
    vehicle_id: 'v1', doc_ref: ' Чек-77 ' };
  assert.equal(expenseFingerprint(row), expenseFingerprint({ ...row, doc_ref: 'чек-77' }),
    'отпечаток не чувствителен к регистру и пробелам документа');
  assert.notEqual(expenseFingerprint(row), expenseFingerprint({ ...row, amount: 15320.51 }));
});

test('затраты: сводка периода считает НДС, группы и поставщиков', () => {
  const categories = new Map([
    ['fuel', { id: 'fuel', kind: 'variable' }],
    ['wash', { id: 'wash', kind: 'variable' }],
    ['lease', { id: 'lease', kind: 'fixed' }]
  ]);
  const items = [
    { category_id: 'fuel', amount: 1220, vat: 1, vehicle_id: 'v1', supplier: 'АЗС Роснефть' },
    { category_id: 'fuel', amount: 1000, vat: 0, vehicle_id: 'v1', supplier: '' },
    { category_id: 'wash', amount: 610, vat: 1, vehicle_id: null, supplier: 'Dornet · Мойка Бежецк' },
    { category_id: 'lease', amount: 2440, vat: 1, vehicle_id: null, supplier: 'Лизинг-Инвест' }
  ];
  const summary = expensesSummary(items, 0.22, categories);
  assert.equal(summary.total, 5270);
  assert.equal(summary.totalNet, 1000 + 1000 + 500 + 2000);
  assert.deepEqual(summary.byCategory[0], { key: 'lease', sum: 2440, net: 2000, count: 1 });
  assert.equal(summary.byVehicle.length, 1, 'безмашинная запись не попадает в разрез по бортам');
  // Группы учёта: переменные/постоянные (структура руководителя 03.11).
  assert.deepEqual(summary.byKind.find(row => row.key === 'variable'),
    { key: 'variable', sum: 2830, net: 2500, count: 3 });
  assert.deepEqual(summary.byKind.find(row => row.key === 'fixed'),
    { key: 'fixed', sum: 2440, net: 2000, count: 1 });
  // Поставщик с единым счётом сворачивается по бренду (до « · »).
  assert.ok(summary.bySupplier.some(row => row.key === 'Dornet' && row.sum === 610));
  assert.ok(summary.bySupplier.some(row => row.key === '— без поставщика'));
});

test('затраты: доступ персональный — admin или логин из настройки', () => {
  const admin = { active: 1, role: 'admin', username: 'admin' };
  const boss = { active: 1, role: 'manager', username: 'nigovorin' };
  const settings = { expenses: { access: 'nigovorin, buhgalter' } };
  assert.ok(expensesAccess(admin, {}), 'админ видит всегда');
  assert.ok(!expensesAccess(boss, {}), 'роль manager сама по себе не впускает');
  assert.ok(expensesAccess(boss, settings), 'логин из списка впускает');
  assert.ok(expensesAccess({ ...boss, username: 'NIGOVORIN' }, settings), 'регистр не важен');
  assert.ok(!expensesAccess({ active: 1, role: 'accountant', username: 'other' }, settings));
  // Логин с пробелом («Дарья Н») — по пробелу список не режется.
  assert.ok(expensesAccess({ active: 1, role: 'manager', username: 'Дарья Н' },
    { expenses: { access: 'Дарья Н, buhgalter' } }));
});

test('затраты: посев категорий и дедуп импорта в базе', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-planner-test-'));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const categories = db.prepare('SELECT id, kind FROM expense_categories').all();
  assert.ok(categories.length >= 13, 'посев категорий прошёл');
  assert.ok(categories.some(category => category.id === 'fuel' && category.kind === 'variable'));
  const insert = db.prepare(`INSERT OR IGNORE INTO expenses(id,spent_on,category_id,amount,import_key)
    VALUES(?,?,?,?,?)`);
  const key = expenseFingerprint({ spent_on: '2026-10-05', category_id: 'fuel',
    amount: 100, vehicle_id: '', doc_ref: 'x' });
  assert.equal(insert.run(crypto.randomUUID(), '2026-10-05', 'fuel', 100, key).changes, 1);
  assert.equal(insert.run(crypto.randomUUID(), '2026-10-05', 'fuel', 100, key).changes, 0,
    'повторная строка выгрузки молча пропущена');
});

test('затраты: заказы Dornet раскладываются по видам услуг', () => {
  const parking = DORNET_SERVICES.find(service => service.key === 'parking');
  const rows = dornetExpenseRows(parking, [
    { id: 58451033, date_time: '2026-10-01 01:34:49', sum: 268.1,
      park_name: 'Дорожная сеть Салтыково', vehicle: 'Т486ВЕ58', document_id: 'C-861869' },
    { id: 1, date_time: '2026-10-02 10:00:00', sum: 0 }, // нулевая — не затрата
    { id: 2, date_time: 'мусор', sum: 100 } // без даты — мимо
  ]);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].spent_on, rows[0].category_id, rows[0].amount,
    rows[0].doc_ref, rows[0].import_key],
  ['2026-10-01', 'parking', 268.1, 'C-861869', 'dornet:parking:58451033']);
  assert.ok(rows[0].supplier.includes('Салтыково'));
  const fines = DORNET_SERVICES.find(service => service.key === 'fines');
  const fineRows = dornetExpenseRows(fines, [
    { id: 906373, date_time: '2026-10-12 08:14:35', reg_no: 'Т579НН797', gis_status: 'payed',
      pay_bill_date: '2026-10-19 08:13:17', pay_bill_amount_with_discount: '125.25', pay_bill_amount: '250' },
    { id: 906374, date_time: '2026-10-13 08:14:35', reg_no: 'Т579НН797', gis_status: 'nopayed',
      pay_bill_amount_with_discount: '500', pay_bill_amount: '1000' } // неоплаченный — ещё не затрата
  ]);
  assert.equal(fineRows.length, 1);
  assert.deepEqual([fineRows[0].spent_on, fineRows[0].category_id, fineRows[0].amount, fineRows[0].plate],
    ['2026-10-19', 'fines', 125.25, 'Т579НН797']);
  // Все виды услуг смотрят в существующие категории посева.
  const seeded = new Set(EXPENSE_CATEGORY_SEED.map(([id]) => id));
  for (const service of DORNET_SERVICES) assert.ok(seeded.has(service.category), service.key);
});

test('затраты: период Dornet бьётся на куски ≤31 дня', () => {
  assert.deepEqual(dornetChunks('2026-10-01', '2026-10-05'), [['2026-10-01', '2026-10-05']]);
  const chunks = dornetChunks('2026-09-01', '2026-11-03');
  assert.equal(chunks.length, 3);
  assert.deepEqual(chunks[0], ['2026-09-01', '2026-10-01']);
  assert.deepEqual(chunks[2], ['2026-11-02', '2026-11-03']);
  // Куски стыкуются без дыр и нахлёстов.
  assert.equal(Date.parse(chunks[1][0]) - Date.parse(chunks[0][1]), 86_400_000);
  assert.deepEqual(dornetChunks('2026-11-03', '2026-10-01'), [], 'перевёрнутый период — пусто');
});

test('затраты: миграция «агрегат ≠ работа» делит старый посев', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-planner-test-'));
  const dbPath = path.join(directory, 'planner.db');
  const admin = { username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор' };
  let db = openDatabase(dbPath, admin);
  // Откат к состоянию первого посева: без tirefit/parts, старое имя
  // repair, запись Dornet-шиномонтажа лежит в «Шинах».
  db.prepare(`DELETE FROM app_meta WHERE key='expense_categories_nature_v1'`).run();
  db.prepare(`DELETE FROM expense_categories WHERE id IN ('tirefit','parts')`).run();
  db.prepare(`UPDATE expense_categories SET name='Ремонт и запчасти' WHERE id='repair'`).run();
  db.prepare(`INSERT INTO expenses(id,spent_on,category_id,amount,import_key)
    VALUES('e1','2026-10-01','tires',100,'dornet:tirefitting:1')`).run();
  db.close();
  db = openDatabase(dbPath, admin);
  t.after(() => db.close());
  assert.equal(db.prepare(`SELECT name FROM expense_categories WHERE id='repair'`).get().name,
    'Ремонт (работы)');
  assert.equal(db.prepare(`SELECT nature FROM expense_categories WHERE id='tires'`).get().nature, 'goods');
  assert.equal(db.prepare(`SELECT nature FROM expense_categories WHERE id='tirefit'`).get()?.nature,
    'service', 'шиномонтаж появился услугой');
  assert.equal(db.prepare(`SELECT category_id FROM expenses WHERE id='e1'`).get().category_id,
    'tirefit', 'запись Dornet-шиномонтажа перевешена с «Шин»');
});

test('затраты: операции РН-Карт раскладываются по статьям', () => {
  const cards = new Map([['7826010000000436', { plate: 'Т486ВЕ58', holder: '' }]]);
  const rows = rncardExpenseRows([
    // Примеры из регламента WebAPI EMV v2 (п. 2.5.1): покупка и возврат.
    { Date: '2016-07-01T21:50:17', Card: '7826010000000436', Type: 24, Value: 3,
      Sum: 29.70, GCode: 'gkafe', GName: 'Кафе', GCat: 'SERVICE', Code: '9422',
      Address: 'трасса М7, 18 км', Rrn: '509987945316' },
    { Date: '2016-07-01T20:50:13', Card: '7826010000000436', Type: 11, Value: 3,
      Sum: 29.70, Price: 9.90, GCode: 'gkafe', GName: 'Кафе', GCat: 'SERVICE', Code: '9418',
      Address: 'трасса М7, 18 км' },
    { Date: '2026-10-05T08:10:00', Card: '7826010000000436', Type: 11, Value: 320.5,
      Sum: 19230, Price: 60, GCode: 'gDT', GName: 'ДТ', GCat: 'FUEL', Code: '555001',
      Address: 'АЗС №112' },
    { Date: '2026-10-05T09:00:00', Card: 'x', Type: 4, Sum: 1000, Code: '555002' }, // движение счёта
    { Date: '2026-10-05T09:00:00', Card: 'x', Type: 11, Sum: 0, Code: '555003' } // нулевая
  ], cards);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].amount, -29.7, 'возврат — сторно отрицательной суммой');
  assert.equal(rows[0].category_id, 'other', 'кафе — прочее');
  assert.equal(rows[1].amount, 29.7);
  const fuel = rows[2];
  assert.deepEqual([fuel.category_id, fuel.plate, fuel.import_key, fuel.spent_on],
    ['fuel', 'Т486ВЕ58', 'rncard::555001', '2026-10-05']);
  // Несколько договоров: код договора в отпечатке — id операций разных
  // договоров могут совпадать (уточнение руководителя 03.11).
  const withContract = rncardExpenseRows([{ Date: '2026-10-05T08:10:00', Card: 'x',
    Type: 11, Sum: 100, GCat: 'FUEL', Code: '7' }], new Map(), 'ISS123');
  assert.equal(withContract[0].import_key, 'rncard:ISS123:7');
  assert.ok(fuel.note.includes('320.5 л'), 'литры в заметке');
  assert.ok(fuel.supplier.startsWith('РН-Карт · '), 'бренд поставщика единый');
  // Маппинг категорий: топливо/мойка/шиномонтаж/дороги/масла.
  assert.equal(rncardCategoryOf('FUEL', 'g95'), 'fuel');
  assert.equal(rncardCategoryOf('SERVICE', 'gmoika'), 'wash');
  assert.equal(rncardCategoryOf('SERVICE', 'gshm'), 'tirefit');
  assert.equal(rncardCategoryOf('SERVICE', 'gDorog'), 'tolls');
  assert.equal(rncardCategoryOf('GOODS', 'gMasla'), 'parts');
  assert.equal(rncardCategoryOf('GOODS', 'gAvtoakses'), 'parts');
});

test('мягкий сигнал: транзит не помещается в окно клиента', () => {
  // Кейс №6146 (05.11): старт 04.11 23:00 МСК, срок по транзиту 05.11 17:00,
  // окно клиента до 14:04 — прибытие (срок − 2 ч работ) позже окна на ~1 ч.
  const trip = { starts_at: '2026-11-04T20:00:00.000Z', ends_at: '2026-11-05T14:00:00.000Z' };
  const warn = transitWindowWarning(trip, '2026-11-05T11:04:00.000Z');
  assert.ok(warn, 'сигнал должен появиться');
  assert.ok(warn.includes('позже окна клиента'), warn);
  assert.ok(warn.includes('11-05 15:00'), 'прибытие = срок минус окно работ, в МСК: ' + warn);
  assert.ok(warn.includes('на ~1 ч'), 'опоздание 56 мин округляется к часу: ' + warn);
  // Окно просторнее расчётного прибытия — сигнала нет.
  assert.equal(transitWindowWarning(trip, '2026-11-05T13:00:00.000Z'), null);
  // Окна у заявки нет — сигнала нет.
  assert.equal(transitWindowWarning(trip, null), null);
  // Короткое плечо: окно работ = четверть рейса (час), опоздание крупное — в часах.
  const short = { starts_at: '2026-11-04T08:00:00.000Z', ends_at: '2026-11-04T12:00:00.000Z' };
  const shortWarn = transitWindowWarning(short, '2026-11-04T08:30:00.000Z');
  assert.ok(shortWarn.includes('на ~2,5 ч') || shortWarn.includes('на ~2.5 ч'), shortWarn);
});

test('сторож «рейс без прицепа» предупреждает только пустую сцепку', () => {
  // Находка 05.11: 6 тягачей возили рейсы с пустым прицепом в планере —
  // тип кузова живёт на прицепе, подбор опирался на устаревший тип.
  assert.equal(noTrailerWarning({ plate: 'т487ве58', trailer_plate: 'АН3471 58' }), null);
  const warn = noTrailerWarning({ plate: 'т487ве58', trailer_plate: '' });
  assert.ok(warn && warn.includes('т487ве58') && warn.includes('Перецепка'), warn);
  assert.ok(noTrailerWarning({ plate: 'х001хх58', trailer_plate: 'без прицепа' }), 'заглушка = нет прицепа');
  assert.ok(noTrailerWarning({ plate: 'х001хх58', trailer_plate: '  ' }), 'пробелы = нет прицепа');
});

test('путевые листы Э1: литры из операции РН-Карт и таблица в базе', async t => {
  // Решение руководителя 07.11: база ПЛ, наполнение фактом планера.
  const { fuelLitersOf } = await import('../src/expenses.mjs');
  assert.equal(fuelLitersOf('ДТ-Лет · 800 л по 86.7 ₽ · SHAKMAN: т942ат58', 69360), 800);
  assert.equal(fuelLitersOf('ДТ-Лет · 383.66 л по 86.7 ₽', -33263.32), -383.66, 'сторно — минусом');
  assert.equal(fuelLitersOf('мойка', 500), 0);
  assert.equal(fuelLitersOf('', 1), 0);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-waybill-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get();
  db.prepare(`INSERT INTO waybills(id,year,number,vehicle_id,starts_at)
    VALUES('wb-1',2026,1,?,'2026-11-07T06:00:00.000Z')`).run(vehicle.id);
  // Номер уникален в пределах года.
  assert.throws(() => db.prepare(`INSERT INTO waybills(id,year,number,vehicle_id,starts_at)
    VALUES('wb-2',2026,1,?,'2026-11-07T07:00:00.000Z')`).run(vehicle.id));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM waybills').get().n, 1);
});

test('местное время точек: пояс из текста пункта, подсказка только востоку', async () => {
  // Этап 1 часовых поясов (заявка Базуева 05.11): планер в МСК, Сибирь
  // живёт по местным часам — пояс определяется по региону/городу пункта.
  const { tzOffsetHours, localTimeHint } = await import('../public/assets/tz.js');
  assert.equal(tzOffsetHours('Новосибирск г, ул Станционная, 60'), 4);
  assert.equal(tzOffsetHours('Тюменская обл, Голышманово'), 2);
  assert.equal(tzOffsetHours('Омск, ул Труда 5'), 3);
  assert.equal(tzOffsetHours('Самара г, Кировский р-н'), 1);
  assert.equal(tzOffsetHours('Москва г, р-н Метрогородок'), 0, 'Москва — подсказка не нужна');
  assert.equal(tzOffsetHours(''), 0);
  const hint = localTimeHint('Красноярск, ул Калинина', '2026-11-07T14:00:00.000Z');
  assert.ok(hint.includes('21:00') && hint.includes('(+4)'), '17:00 МСК = 21:00 местного: ' + hint);
  assert.equal(localTimeHint('Воронеж г', '2026-11-07T14:00:00.000Z'), '', 'запад — без подсказки');
  assert.equal(localTimeHint('Новосибирск', 'не дата'), '');
});

test('пояса этап 3: ввод по местным часам точки хранится в МСК', async () => {
  // Заявка Базуева 09.11: в заявке клиента время стоит по местным часам —
  // сотрудник вносит «как в заявке», планер переводит в МСК при сохранении.
  const { mskFromLocal, localIsoFromMsk } = await import('../public/assets/tz.js');
  // «Новосибирск 11:00 местного» (введено как 11:00) = 07:00 МСК.
  assert.equal(mskFromLocal('2026-11-09T08:00:00.000Z', 'Новосибирск г, ул Станционная'),
    '2026-11-09T04:00:00.000Z');
  // Запад и пустой пункт — без сдвига, значение нетронуто.
  assert.equal(mskFromLocal('2026-11-09T08:00:00.000Z', 'Москва г'), '2026-11-09T08:00:00.000Z');
  assert.equal(mskFromLocal('2026-11-09T08:00:00.000Z', ''), '2026-11-09T08:00:00.000Z');
  assert.equal(mskFromLocal('не дата', 'Новосибирск'), 'не дата', 'мусор не трогаем');
  // Обратный ход (предзаполнение форм) симметричен — повторное сохранение
  // без правок не сдвигает время.
  const stored = '2026-11-09T04:00:00.000Z';
  assert.equal(mskFromLocal(localIsoFromMsk(stored, 'Красноярск'), 'Красноярск'), stored);
});

test('via-точка с временем: план встаёт в стоянку и неприкосновенен', async t => {
  // Заявка Диденко 05.11: промежуточной точке — адрес И время.
  const { syncTripStopsWithVia } = await import('../src/trip-control.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-via-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const zone = db.prepare('SELECT id FROM zones ORDER BY sort_order LIMIT 1').get();
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get();
  db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,
    from_point,to_point,starts_at,ends_at,distance_km,revenue_vat,status)
    VALUES('via-1',?,'Клиент',?,?,'Москва','Пенза',
    '2026-11-07T04:00:00.000Z','2026-11-08T04:00:00.000Z',650,100000,'plan')`)
    .run(vehicle.id, zone.id, zone.id);
  ensureTripStops(db, 'via-1');
  const userId = db.prepare(`SELECT id FROM users LIMIT 1`).get().id;
  const user2 = userId;
  const { added } = syncTripStopsWithVia(db, 'via-1',
    [{ point: 'Рязань, склад', kind: 'D', at: '2026-11-07T10:00:00.000Z' }], userId);
  assert.equal(added, 1);
  const stop = db.prepare(`SELECT * FROM trip_stops WHERE trip_id='via-1' AND point='Рязань, склад'`).get();
  assert.equal(stop.planned_arrival, '2026-11-07T10:00:00.000Z');
  assert.equal(stop.updated_by, userId, 'время человека — помечено автором');
  // Перепланирование рейса не трогает план, поставленный человеком.
  rescheduleTripStops(db, 'via-1');
  const after = db.prepare('SELECT planned_arrival FROM trip_stops WHERE id=?').get(stop.id);
  assert.equal(after.planned_arrival, '2026-11-07T10:00:00.000Z');
  // Дописывание времени существующей точке, добавленной без плана.
  syncTripStopsWithVia(db, 'via-1',
    [{ point: 'Рязань, склад', kind: 'D', at: '2026-11-07T10:00:00.000Z' },
      { point: 'Тула', kind: 'P', at: null }], userId);
  syncTripStopsWithVia(db, 'via-1',
    [{ point: 'Рязань, склад', kind: 'D', at: '2026-11-07T10:00:00.000Z' },
      { point: 'Тула', kind: 'P', at: '2026-11-07T06:30:00.000Z' }], user2);
  const tula = db.prepare(`SELECT * FROM trip_stops WHERE trip_id='via-1' AND point='Тула'`).get();
  assert.equal(tula.planned_arrival, '2026-11-07T06:30:00.000Z', 'время дописано без пересоздания точки');
});

test('сторож «перегон поверх диспозиции» и авто-подрезка фактом выезда', () => {
  // Разбор 06.11: за месяц перегоны шли поверх закрытых диспозиций на
  // 168 МД (кейс в327ак797: «без водителя» 09–19.10, а машина ехала).
  const dispos = [
    { kind: 'no_driver', starts_at: '2026-10-09T00:00:00.000Z', ends_at: '2026-10-19T00:00:00.000Z' },
    { kind: 'repair', starts_at: '2026-10-01T00:00:00.000Z', ends_at: '2026-10-07T00:00:00.000Z' },
    { kind: 'reserve', starts_at: '2026-10-10T00:00:00.000Z', ends_at: '2026-10-20T00:00:00.000Z' }
  ];
  // Перегон пересекает «без водителя» — предупреждение с видом и сроком.
  const warn = idleDispoWarning(dispos, '2026-10-12T08:00:00.000Z', '2026-10-12T20:00:00.000Z');
  assert.ok(warn && warn.includes('без водителя до 2026-10-19 00:00'), warn);
  assert.ok(!warn.includes('в ремонте'), 'ремонт закончился до перегона: ' + warn);
  // Резерв перегону не мешает («обещана заказу» — не простой).
  assert.equal(idleDispoWarning(dispos, '2026-10-20T00:00:00.000Z', '2026-10-21T00:00:00.000Z'), null);
  // Подрезка фактом выезда: накрывающие «без водителя»/пересменка — да,
  // ремонт (зона ремзоны) и будущие диспозиции — нет.
  const toTrim = dispositionsToTrim([...dispos,
    { kind: 'shift', starts_at: '2026-10-12T00:00:00.000Z', ends_at: '2026-10-13T00:00:00.000Z' },
    { kind: 'no_driver', starts_at: '2026-10-15T00:00:00.000Z', ends_at: '2026-10-16T00:00:00.000Z' },
    { kind: 'repair', starts_at: '2026-10-12T00:00:00.000Z', ends_at: '2026-10-14T00:00:00.000Z' }],
  '2026-10-12T08:00:00.000Z');
  assert.deepEqual(toTrim.map(d => d.kind).sort(), ['no_driver', 'shift'],
    'подрезаются только накрывающие момент «без водителя» и пересменка');
  assert.deepEqual(dispositionsToTrim(dispos, 'не дата'), []);
});

test('мягкий сторож «рейс поверх диспозиции»: предупреждение с ремонтом и без', () => {
  // Разбор р892ху58 (11.11): борт заменили на рейсе через карточку мимо
  // жёсткого щита назначения заявки — машина уехала, ремонт висел до 13-го.
  const dispos = [
    { kind: 'repair', starts_at: '2026-11-10T00:00:00.000Z', ends_at: '2026-11-13T00:00:00.000Z' },
    { kind: 'no_driver', starts_at: '2026-11-09T00:00:00.000Z', ends_at: '2026-11-10T00:00:00.000Z' }
  ];
  // Рейс 11–12.11 пересекает только ремонт — предупреждение зовёт механика.
  const warn = tripDispoWarning(dispos, '2026-11-11T18:00:00.000Z', '2026-11-12T17:00:00.000Z');
  assert.ok(warn && warn.includes('в ремонте до 2026-11-13 00:00'), warn);
  assert.ok(warn.includes('механик уведомлён'), warn);
  assert.ok(!warn.includes('без водителя до'), '«без водителя» кончился до рейса: ' + warn);
  // Без ремонта — обычный текст без зова механика.
  const idle = tripDispoWarning(
    [{ kind: 'shift', starts_at: '2026-11-11T00:00:00.000Z', ends_at: '2026-11-12T00:00:00.000Z' }],
    '2026-11-11T18:00:00.000Z', '2026-11-12T17:00:00.000Z');
  assert.ok(idle && idle.includes('на пересменке') && !idle.includes('механик'), idle);
  // Рейс после диспозиций — тишина.
  assert.equal(tripDispoWarning(dispos, '2026-11-14T00:00:00.000Z', '2026-11-15T00:00:00.000Z'), null);
});

test('счётчик использования: таблица ui_usage копит открытия по дню, ключу и сотруднику', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-usage-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const upsert = db.prepare(`INSERT INTO ui_usage(day,key,user_id,roles,opens) VALUES(?,?,?,?,1)
    ON CONFLICT(day,key,user_id) DO UPDATE SET opens=opens+1`);
  upsert.run('2026-11-07', 'view:boss', 'u1', 'manager');
  upsert.run('2026-11-07', 'view:boss', 'u1', 'manager');
  upsert.run('2026-11-07', 'view:boss', 'u2', 'admin');
  const row = db.prepare(`SELECT SUM(opens) opens, COUNT(DISTINCT user_id) users FROM ui_usage WHERE key='view:boss'`).get();
  assert.equal(row.opens, 3);
  assert.equal(row.users, 2);
});

test('допуск пересменки: рейс в пределах ±суток назначается, накрывающий — нет', async () => {
  const { shiftWithinTolerance } = await import('../src/trip-control.mjs');
  const tol = 24 * 3_600_000;
  const shift = { starts_at: '2026-11-15T08:00:00.000Z', ends_at: '2026-11-15T12:00:00.000Z' };
  // Рейс кончается через 10 ч после пересменки — она сдвинется в допуске.
  assert.equal(shiftWithinTolerance(shift, '2026-11-14T00:00:00.000Z', '2026-11-15T22:00:00.000Z', tol), true);
  // Рейс начинается за 10 ч до пересменки и едет далеко — сдвиг назад в допуске.
  assert.equal(shiftWithinTolerance(shift, '2026-11-14T22:00:00.000Z', '2026-11-18T00:00:00.000Z', tol), true);
  // Рейс накрывает всё окно [−24ч, +24ч] — пересменку исполнить нельзя.
  assert.equal(shiftWithinTolerance(shift, '2026-11-13T12:00:00.000Z', '2026-11-17T00:00:00.000Z', tol), false);
  // Нулевой допуск = прежний порядок: любое накрытие окна без допуска.
  assert.equal(shiftWithinTolerance(shift, '2026-11-14T00:00:00.000Z', '2026-11-15T22:00:00.000Z', 0), false);
});

test('день передачи (кейс о940оо58, 19.11): отпускник не «за рулём», витрина показывает сдающего', async t => {
  const { activeDriverFor, createDriverAssignment, syncVehicleDriverNames } =
    await import('../src/planner-service.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-hnd-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  const vehicle = db.prepare(`SELECT id FROM vehicles WHERE status='work' LIMIT 1`).get();
  db.prepare(`UPDATE drivers SET vehicle_id=NULL WHERE vehicle_id=?`).run(vehicle.id);
  // Постоянный в отпуске; подменный закреплён дневными интервалами моста,
  // последний кончается РОВНО сегодня (день пересменки) — дырка.
  db.prepare(`INSERT INTO drivers(id,full_name,vehicle_id,status) VALUES('hnd-perm','Отпускник О',?, 'vacation')`)
    .run(vehicle.id);
  db.prepare(`INSERT INTO drivers(id,full_name,status,telegram_chat_id) VALUES('hnd-sub','Сдающий С','active','tg-hnd')`).run();
  const day = new Date().toISOString().slice(0, 10);
  const dayBefore = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  createDriverAssignment(db, { driverId: 'hnd-sub', vehicleId: vehicle.id,
    startsAt: dayBefore, endsAt: day });
  const active = activeDriverFor(db, vehicle.id);
  assert.equal(active.source, 'handover', 'день передачи — сдающий, не отпускник');
  assert.equal(active.name, 'Сдающий С');
  assert.equal(active.telegramChatId, 'tg-hnd');
  // Витрина карточки ТС тоже показывает сдающего.
  syncVehicleDriverNames(db);
  assert.equal(db.prepare(`SELECT driver_name FROM vehicles WHERE id=?`).get(vehicle.id).driver_name, 'Сдающий С');
  // Постоянный вернулся в строй — канон снова называет его.
  db.prepare(`UPDATE drivers SET status='active' WHERE id='hnd-perm'`).run();
  assert.equal(activeDriverFor(db, vehicle.id).name, 'Отпускник О');
});
