import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../src/db.mjs';
import {registry,projectCrews} from '../src/fleet.mjs';
import {inspectVehicle,resolveTrailer} from '../src/fleet-registration.mjs';
import {salesArchive,saleDay,sellFleetUnit} from '../src/fleet-sales.mjs';
import {reportSnapshot,resourceSnapshot,resourceCoverage,vehicleUtilization,attendanceSummary} from '../src/planner-service.mjs';
import {resourceDayData} from '../src/resource-day.mjs';
import {mileageReport} from '../src/mileage-report.mjs';

const today=saleDay();
const offset=n=>new Date(Date.parse(today)+n*86400000).toISOString().slice(0,10);
const id='truck-test',plate='А382АА00';
function setup(t) {
  const db=openDatabase(':memory:',{username:'example',password:'Example-test-456!',fullName:'Test'});
  t.after(()=>db.close());
  const user=db.prepare('SELECT * FROM users LIMIT 1').get();
  db.prepare("INSERT INTO vehicles(id,plate,type_id) SELECT ?,?,id FROM vehicle_types LIMIT 1").run(id,plate);
  const sell=(patch={},allowed=true)=>sellFleetUnit(db,{kind:'truck',id,plate,soldOn:today,...patch},user,allowed,'local');
  return {db,sell};
}
function previous(db) {
  const from=offset(-3);
  const report=reportSnapshot(db,from,today);
  return [report.vehicles,report.fixed,report.utilization,resourceCoverage(db,from,today),
    attendanceSummary(db,from),resourceDayData(db,from),mileageReport(db,from,today,id),
    vehicleUtilization(db,from,today).items.find(v=>v.vehicleId===id)];
}
test('Продажа сохраняет прошлые дни, включая ремонт, обрывает фонд в полночь МСК',t=>{
  const {db,sell}=setup(t);
  db.prepare("INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at) VALUES('disp',?,'repair',?,?)")
    .run(id,offset(-2)+'T03:00:00.000Z',offset(-2)+'T09:00:00.000Z');
  const before=previous(db);
  assert.equal(before.at(-1).hours.repair,6);
  const current=reportSnapshot(db,today,offset(1));
  assert.equal(sell().status,'sold');
  assert.deepEqual(previous(db),before);
  assert.equal(reportSnapshot(db,today,offset(1)).vehicles,current.vehicles-1);
  assert.equal(vehicleUtilization(db,today,offset(1)).items.some(v=>v.vehicleId===id),false);
  assert.deepEqual(vehicleUtilization(db,offset(-3),offset(1)).items.find(v=>v.vehicleId===id),before.at(-1));
  assert.ok(!registry(db).trucks.some(v=>v.id===id));
  assert.ok(!resourceSnapshot(db).fleet.some(v=>v.id===id));
  assert.ok(inspectVehicle(db,id).blockers.includes('ТС продано'));
  assert.throws(()=>sell(),/уже продано/);
});
test('Выведенное ТС не возвращается в исторический фонд',t=>{
  const {db,sell}=setup(t);
  db.prepare("UPDATE vehicles SET status='out',out_since=? WHERE id=?").run(offset(-20),id);
  const before=previous(db);
  sell();
  assert.equal(salesArchive(db)[0].out_since,offset(-20));
  const crews={a:{ts:[{vehicleId:id,tyagach:plate}]}};
  projectCrews(db,crews);
  assert.equal(crews.a.ts[0].out,offset(-20));
  assert.deepEqual(previous(db),before);
});
test('Отказ в доступе, прошлая дата и сцепка не меняют парк. Свободный прицеп уходит в архив',t=>{
  const {db,sell}=setup(t);
  assert.throws(()=>sell({},false),{status:403});
  assert.throws(()=>sell({soldOn:offset(-1)}),{status:409});
  db.exec("INSERT INTO trailers(plate) VALUES ('АА123400');UPDATE vehicles SET trailer_plate='АА123400' WHERE id='truck-test'");
  const trailer={kind:'trailer',plate:'АА123400',id:db.prepare("SELECT fleet_uid FROM trailers WHERE plate='АА123400'").get().fleet_uid};
  assert.throws(()=>sell(),/отцепите/);
  assert.throws(()=>sell(trailer),/отцепите/);
  assert.equal(salesArchive(db).length,0);
  db.exec("UPDATE vehicles SET trailer_plate='' WHERE id='truck-test'");
  sell(trailer);
  assert.ok(!registry(db).trailers.some(r=>r.plate===trailer.plate));
  assert.match(resolveTrailer(db,'АА1234 00').error,/продан/);
  assert.equal(salesArchive(db)[0].kind,'trailer');
});

test('Архив не стирает историю сцепки и рейсов. Открытый рейс блокирует продажу',async t=>{
  const {db,sell}=setup(t);
  const {fleetTimeline,trailerAt}=await import('../src/fleet.mjs');
  const {workingFleetForPeriod}=await import('../src/fleet-period.mjs');
  const h=offset(-3)+'T12:00:00.000Z',end=offset(-2)+'T12:00:00.000Z';
  db.prepare("INSERT INTO trailer_moves(id,trailer_plate,from_vehicle_id,moved_at,applied_at) VALUES('detach','АА111100',?,?,?)").run(id,end,end);
  db.prepare("INSERT INTO trailer_moves(id,trailer_plate,to_vehicle_id,moved_at,applied_at) VALUES('attach','АА111100',?,?,?)").run(id,h,h);
  db.prepare("INSERT INTO trips(id,vehicle_id,from_zone_id,to_zone_id,starts_at,ends_at,distance_km,revenue_vat,status) SELECT 'travel',?,id,id,?,?,100,5000,'run' FROM zones LIMIT 1").run(id,h,end);
  assert.throws(()=>sell(),/рейс/);
  db.exec("UPDATE trips SET status='done',unloaded_at=ends_at WHERE id='travel'");
  const before=previous(db);
  const fleet=workingFleetForPeriod(db,offset(-1),today);
  sell();
  assert.equal(workingFleetForPeriod(db,offset(-1),today),fleet);
  assert.equal(workingFleetForPeriod(db,offset(-1),offset(1)),fleet-0.5);
  assert.deepEqual(previous(db),before);
  const timeline=fleetTimeline(db);
  assert.equal(trailerAt(timeline,plate,h),'АА111100');
  assert.equal(timeline.current[plate],undefined);
});
test('Закрытие путевого и снятие закрепления обязательны. Ошибка записи журнала откатывает продажу',t=>{
  const {db,sell}=setup(t);
  db.exec("INSERT INTO drivers(id,full_name,vehicle_id) VALUES('d','Тестовый Водитель','truck-test')");
  assert.throws(()=>sell(),/водителя/);
  db.exec("UPDATE drivers SET vehicle_id=NULL WHERE id='d';CREATE TABLE IF NOT EXISTS pl_docs(key TEXT PRIMARY KEY,doc TEXT NOT NULL)");
  db.prepare("INSERT INTO pl_docs VALUES('test',?)").run(JSON.stringify({truck:plate,end:null}));
  assert.throws(()=>sell(),/путевой/);
  db.exec("DELETE FROM pl_docs WHERE key='test'");
  const table='audit_log';
  db.exec("CREATE TRIGGER test_fail BEFORE INSERT ON "+table+" BEGIN SELECT RAISE(ABORT,'test failure'); END");
  assert.throws(()=>sell(),/test failure/);
  assert.equal(salesArchive(db).length,0);
  assert.equal(db.prepare("SELECT status FROM vehicles WHERE id=?").get(id).status,'work');
});

test('Продажа не стирает пройденный пробег дня продажи и не добавляет будущие дни',t=>{
  const {db,sell}=setup(t);
  db.prepare("INSERT INTO trips(id,vehicle_id,from_zone_id,to_zone_id,starts_at,ends_at,unloaded_at,distance_km,revenue_vat,status) SELECT 'sale-morning',?,id,id,?,?,?,120,5000,'done' FROM zones LIMIT 1").run(id,today+'T03:00:00.000Z',today+'T07:00:00.000Z',today+'T07:00:00.000Z');
  db.prepare("INSERT INTO vehicle_daily_runs(vehicle_id,day,km,can_km) VALUES(?,?,?,?)").run(id,today,120,120);
  const before=mileageReport(db,today,offset(1),id);
  assert.equal(before.totalKm,120);
  const fund=reportSnapshot(db,today,offset(1)).vehicles;
  sell();
  assert.equal(reportSnapshot(db,today,offset(1)).vehicles,fund-1);
  assert.equal(mileageReport(db,today,offset(1),id).totalKm,120);
  assert.equal(mileageReport(db,offset(1),offset(2),id).totalKm,0);
});
