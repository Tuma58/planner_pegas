// «Ресурс за день» (ТЗ Базуева 16.11): срез парка по состояниям за
// МСК-день — приоритет категорий и фолбэк «ремонт из заказ-наряда».
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../src/db.mjs';
import { resourceDayData } from '../src/resource-day.mjs';

function freshDb(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-resday-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  return db;
}

test('ресурс за день: категории по приоритету, итог сходится с парком', t => {
  const db = freshDb(t);
  const vehicles = db.prepare(`SELECT id, plate FROM vehicles WHERE status='work' ORDER BY plate LIMIT 4`).all();
  assert.ok(vehicles.length >= 4, 'в стартовой базе есть машины');
  const [onLine, inRepair, onShift, fallbackRepair] = vehicles;
  const zone = db.prepare(`SELECT id FROM zones LIMIT 1`).get().id;
  const day = '2026-11-15'; // МСК-день отчёта
  // Рейс, перекрывающий день (и одновременно пересменка — рейс главнее).
  db.prepare(`INSERT INTO trips(id, vehicle_id, from_zone_id, to_zone_id, starts_at, ends_at,
      status, customer_name, distance_km, revenue_vat) VALUES(?,?,?,?,?,?,?,?,0,0)`)
    .run(randomUUID(), onLine.id, zone, zone, '2026-11-14T20:00:00.000Z', '2026-11-15T10:00:00.000Z',
      'run', 'Тест-клиент');
  db.prepare(`INSERT INTO vehicle_dispositions(id, vehicle_id, kind, starts_at, ends_at, note)
      VALUES(?,?,?,?,?,?)`)
    .run(randomUUID(), onLine.id, 'shift', '2026-11-15T12:00:00.000Z', '2026-11-15T18:00:00.000Z', '');
  // Чистый ремонт диспозицией и чистая пересменка.
  db.prepare(`INSERT INTO vehicle_dispositions(id, vehicle_id, kind, starts_at, ends_at, note)
      VALUES(?,?,?,?,?,?)`)
    .run(randomUUID(), inRepair.id, 'repair', '2026-11-14T00:00:00.000Z', '2026-11-16T00:00:00.000Z', 'КПП');
  db.prepare(`INSERT INTO vehicle_dispositions(id, vehicle_id, kind, starts_at, ends_at, note)
      VALUES(?,?,?,?,?,?)`)
    .run(randomUUID(), onShift.id, 'shift', '2026-11-15T06:00:00.000Z', '2026-11-15T20:00:00.000Z', '');
  // Ремонт без диспозиции — фолбэк из заказ-наряда Ремзоны (в работе).
  db.prepare(`INSERT INTO repair_orders(id, vehicle_id, status, purpose)
      VALUES(?,?,?,?)`).run(randomUUID(), fallbackRepair.id, 'in_progress', 'ходовая');

  const report = resourceDayData(db, day);
  const byPlate = Object.fromEntries(report.rows.map(row => [row.plate, row]));
  assert.equal(byPlate[onLine.plate].category, 'line', 'рейс главнее пересменки');
  assert.equal(byPlate[inRepair.plate].category, 'repair');
  assert.equal(byPlate[onShift.plate].category, 'shift');
  assert.equal(byPlate[fallbackRepair.plate].category, 'repair', 'заказ-наряд без диспозиции');
  assert.match(byPlate[fallbackRepair.plate].detail, /заказ-наряд/);
  // Сумма категорий равна парку; вне диспозиций и рейсов — простой.
  const total = report.order.reduce((sum, key) => sum + report.counters[key], 0);
  assert.equal(total, report.fleet);
  assert.ok(report.counters.idle >= 0);
  // Соседний день пересменку onLine не видит, а раннюю пересменку — да.
  const nextDay = resourceDayData(db, '2026-11-16');
  assert.notEqual(nextDay.rows.find(row => row.plate === onShift.plate)?.category, 'shift');
});

test('эксплуатация за период: машино-дни сходятся, деньги — живой норматив периода', async t => {
  const db = freshDb(t);
  const { opsPeriodData } = await import('../src/resource-day.mjs');
  const vehicles = db.prepare(`SELECT id, plate FROM vehicles WHERE status='work' ORDER BY plate LIMIT 2`).all();
  const zone = db.prepare(`SELECT id FROM zones LIMIT 1`).get().id;
  // Выгруженный рейс в периоде (нетто считается) и ремонт на оба дня.
  db.prepare(`INSERT INTO trips(id, vehicle_id, from_zone_id, to_zone_id, starts_at, ends_at,
      unloaded_at, status, customer_name, distance_km, revenue_vat) VALUES(?,?,?,?,?,?,?,?,?,0,122000)`)
    .run(randomUUID(), vehicles[0].id, zone, zone, '2026-11-14T06:00:00.000Z', '2026-11-14T20:00:00.000Z',
      '2026-11-14T21:00:00.000Z', 'done', 'Тест-клиент');
  db.prepare(`INSERT INTO vehicle_dispositions(id, vehicle_id, kind, starts_at, ends_at, note)
      VALUES(?,?,?,?,?,?)`)
    .run(randomUUID(), vehicles[1].id, 'repair', '2026-11-13T00:00:00.000Z', '2026-11-17T00:00:00.000Z', '');

  const nowMs = Date.parse('2026-11-17T09:00:00Z');
  const d = opsPeriodData(db, '2026-11-14', '2026-11-15', { withMoney: true, nowMs });
  assert.equal(d.days.length, 2);
  // План = рабочий парк каждого дня; сумма категорий дня = парк.
  assert.equal(d.md.plan, d.days.reduce((sum, day) => sum + day.fleetWork, 0));
  for (const day of d.days) {
    const total = d.order.reduce((sum, key) => sum + day.counters[key], 0);
    assert.equal(total, day.fleet, day.day);
  }
  assert.equal(d.md.sum.line, 1, 'один машино-день на линии');
  assert.ok(d.md.sum.repair >= 2, 'ремонт в оба дня');
  assert.equal(d.md.lost, d.md.plan - d.md.sum.line);
  // Деньги: нетто 122000/1.22=100000, на 1 машино-день линии; без права денег — null.
  assert.equal(d.money.net, 100000);
  assert.equal(d.money.perLineDay, 100000);
  assert.equal(d.money.lost, d.md.lost * 100000);
  assert.equal(opsPeriodData(db, '2026-11-14', '2026-11-15', { nowMs }).money, null);
  // Будущее обрезается по сегодня, слишком длинный период — отказ.
  assert.equal(opsPeriodData(db, '2026-11-16', '2026-12-31', { nowMs }).to, '2026-11-17');
  assert.ok(opsPeriodData(db, '2026-01-01', '2026-11-15', { nowMs }).error);
  // Явка и внештатки присутствуют строками.
  assert.equal(d.attendance.length, 2);
  assert.ok(d.incidents && typeof d.incidents.autoLate === 'number');
  // Штат: общее число, принято/уволено и больничные за период.
  assert.ok(d.staff);
  assert.ok(Number.isFinite(d.staff.headcount), 'штат из табеля');
  assert.ok(Number.isFinite(d.staff.hired) && Number.isFinite(d.staff.fired), 'принято/уволено из driverTurnover за период');
  assert.equal(d.staff.sickDays, d.attendance.reduce((sum, a) => sum + (a.sick || 0), 0));
});

test('«против целей отдела» в отчёте за период: цель drv с метрикой и каскад', async t => {
  const db = freshDb(t);
  const { opsPeriodData } = await import('../src/resource-day.mjs');
  const nowMs = Date.parse('2026-11-17T09:00:00Z');
  const d = opsPeriodData(db, '2026-11-10', '2026-11-16', { nowMs });
  assert.ok(d.goals, 'блок целей присутствует');
  assert.ok(d.goals.items.length >= 1);
  const dept = d.goals.items.find(item => item.kind === 'dept');
  assert.ok(dept, 'цель отдела есть');
  assert.equal(dept.metric.label.slice(0, 3), 'КВЛ');
  assert.ok(['ok', 'near', 'miss', 'info', 'none'].includes(dept.metric.tone));
  assert.ok('kvl' in d.goals.cascade);
});

test('перегон — рабочая категория (18.11): видна в ресурсе и не считается потерей', async t => {
  const db = freshDb(t);
  const { opsPeriodData } = await import('../src/resource-day.mjs');
  const vehicle = db.prepare(`SELECT id, plate FROM vehicles WHERE status='work' LIMIT 1`).get();
  db.prepare(`INSERT INTO vehicle_dispositions(id, vehicle_id, kind, starts_at, ends_at, note)
    VALUES(?,?,?,?,?,?)`)
    .run(randomUUID(), vehicle.id, 'transfer', '2026-11-14T02:00:00.000Z', '2026-11-15T20:00:00.000Z', 'подача к погрузке');
  const day = resourceDayData(db, '2026-11-14');
  assert.equal(day.rows.find(row => row.plate === vehicle.plate)?.category, 'transfer');
  const total = day.order.reduce((sum, key) => sum + day.counters[key], 0);
  assert.equal(total, day.fleet, 'сумма категорий с перегоном сходится');
  const nowMs = Date.parse('2026-11-17T09:00:00Z');
  const d = opsPeriodData(db, '2026-11-14', '2026-11-15', { nowMs });
  assert.ok(d.md.sum.transfer >= 2);
  assert.equal(d.md.work, d.md.sum.line + d.md.sum.transfer);
  assert.equal(d.md.lost, d.md.plan - d.md.work, 'перегон не в потерях');
});

test('КВЛ и явки независимы, часы не дублируются, выход за 100% разрешён только обеспеченности', async t => {
  const {resourceCoverage, reportSnapshot, markAttendance, fleetHourDays} = await import('../src/planner-service.mjs');
  const {hourTotals} = await import('../src/report-hours.mjs');
  const db = openDatabase(':memory:', {username:'test-admin', password:'Temporary-password-2026', fullName:'Тест'});
  t.after(() => db.close());
  const [a,b] = db.prepare('SELECT id FROM vehicles LIMIT 2').all();
  db.prepare("UPDATE vehicles SET status='out'").run();
  db.prepare("UPDATE vehicles SET in_since=NULL,status='work' WHERE id IN (?,?)").run(a.id,b.id);
  const drivers = db.prepare("SELECT id FROM drivers WHERE status<>'fired' LIMIT 3").all();
  assert.equal(drivers.length,3);
  const day = '2025-03-10', end = '2025-03-11';
  for (const driver of drivers) markAttendance(db,{day, driverId:driver.id, status:'present'});
  const add = db.prepare('INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at) VALUES(?,?,?,?,?)');
  const start='2025-03-09T21:00:00Z',stop='2025-03-10T21:00:00Z';
  add.run('r',a.id,'repair',start,stop);
  add.run('s',a.id,'shift',start,stop);
  add.run('n',b.id,'no_driver',start,'2025-03-10T03:00:00Z');
  add.run('s2',b.id,'shift',start,'2025-03-10T00:00:00Z');
  const coverage = resourceCoverage(db, day, end);
  assert.equal(coverage.kvl,0.75);
  assert.equal(coverage.techDays,1);
  assert.ok(coverage.coverage>=3);
  assert.equal(coverage.coverage,coverage.present);
  const u = reportSnapshot(db,day,end).utilization;
  assert.equal(u.kvl,coverage.kvl);
  assert.equal(u.ktg*u.kvl*u.kip,u.overall);
  const week = hourTotals(fleetHourDays(db,day,'2025-03-12')).basis;
  assert.equal(week.kvl,66/72);
  add.run('o',b.id,'out',start,stop);
  const empty=resourceCoverage(db,day,end);
  assert.equal(empty.kvl,null);
  assert.equal(empty.coverage,null);
});
