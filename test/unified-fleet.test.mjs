import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../src/db.mjs';
import {changePair, fleetTimeline, fleetTransaction, migrateFleet, moveTrailer, projectTripFleet,
  registry, trailerAt, trailerSensors} from '../src/fleet.mjs';
import {applyScheduleSync} from '../src/schedule.mjs';
import {upsertPulled} from '../src/odata.mjs';
import {vehicleCard} from '../src/vehicle-card.mjs';

const first='АО0417 39', second='АО3097 58', third='АВ0101 58';
function fixture(t) {
  const db=openDatabase(':memory:',{username:'root',password:'Test-fleet-2026!',fullName:'Тест'});
  t.after(()=>db.close());
  const actor=db.prepare("SELECT id FROM users WHERE username='root'").get().id;
  const type=db.prepare('SELECT id FROM vehicle_types LIMIT 1').get().id;
  db.exec("UPDATE vehicles SET trailer_plate='' WHERE trailer_plate IS NOT NULL");
  for(const [id,plate,trailer] of [['one','Т913АТ58',first],['two','С569КО58',third]]) {
    db.prepare('UPDATE vehicles SET plate=? WHERE upper(plate)=? OR plate=?').run('legacy-'+id,plate,plate.toLowerCase());
    db.prepare('INSERT INTO vehicles(id,plate,trailer_plate,type_id) VALUES(?,?,?,?)').run(id,plate,trailer,type);
  }
  for(const p of [first,second,third]){
    db.prepare("DELETE FROM trailers WHERE replace(plate,' ','')=replace(?,' ','')").run(p);
    db.prepare('INSERT INTO trailers(plate,type_id) VALUES(?,?)').run(p,type);
  }
  return {db,actor,type};
}

test('913: карточка → график, защита от устаревшей копии, свободный прицеп, повторная миграция',t=>{
  const {db,actor}=fixture(t);
  const crew={id:'E',ts:[{id:'T1',crew:'E',tyagach:'т913ат58',pricep:first}],drv:[]};
  const pool=registry(db);
  assert.ok(pool.detached.some(t=>t.tp===second));
  const uid=pool.trailers.find(t=>t.plate===second).fleet_uid;
  assert.ok(uid);
  fleetTransaction(db,()=>changePair(db,{vehicleId:'one',plate:'AO309758',actor,expected:first,origin:'Настройки'}));
  const {crews}=applyScheduleSync(db,{crews:{E:crew}},actor);
  assert.equal(crews.E.ts[0].pricep,second);
  assert.equal(crews.E.ts[0].vehicleId,'one');
  const current=fleetTimeline(db).current;
  assert.equal(current['Т913АТ58'].trailer,second);
  assert.equal(vehicleCard(db,'one').history.moves.length,2);
  assert.equal(registry(db).attached.find(t=>t.tp===second).vehicle_id,'one');
  assert.ok(registry(db).detached.some(t=>t.tp===first));
  assert.throws(()=>moveTrailer(db,{trailerPlate:first,toVehicleId:'two',revision:pool.revision},actor),/изменился/);
  assert.throws(()=>fleetTransaction(db,()=>changePair(db,{vehicleId:'one',plate:'',expected:first})),/изменилась/);
  migrateFleet(db);
  assert.equal(registry(db).trailers.find(t=>t.plate===second).fleet_uid,uid);
  assert.equal(db.prepare('SELECT count(*) n FROM trailer_moves').get().n,2);
});

test('Обмен прицепами переносит датчики, но оставляет IMEI тягачей и закрытые документы',t=>{
  const {db,actor}=fixture(t);
  db.exec(`INSERT INTO trailer_positions(imei,number,vehicle_id) VALUES('11','АО0417 39','one'),('22','АВ0101 58','two');
    INSERT INTO vehicle_trackers(vehicle_id,imei) VALUES('one','001'),('two','002')`);
  moveTrailer(db,{trailerPlate:first,toVehicleId:'two',swap:true},actor);
  assert.equal(trailerSensors(db).byTruck.get('one').imei,'22');
  assert.equal(db.prepare("SELECT imei FROM vehicle_trackers WHERE vehicle_id='one'").get().imei,'001');
  const timeline=fleetTimeline(db);
  assert.equal(timeline.current['Т913АТ58'].trailer,third);
  assert.equal(timeline.current['С569КО58'].trailer,first);
  assert.equal(trailerAt(timeline,'Т913АТ58',timeline.asOf),third);
  assert.equal(trailerAt(timeline,'Т913АТ58','2020-01-01'),null);
  const [trip]=projectTripFleet(db,[{status:'paid',vehicle_plate:'Т913АТ58',ends_at:'2020-01-01',trailer_plate:third}]);
  assert.equal(trip.trailerHistoryKnown,false);
  assert.equal(trip.trailer_plate,null);
  assert.throws(()=>moveTrailer(db,{trailerPlate:second,toVehicleId:'one',movedAt:'2021-01-01'},actor),/поздняя/);
});

test('План не меняет факт, повтор исключён, закрытый период и коллизии блокируются',t=>{
  const {db,actor}=fixture(t);
  db.exec("INSERT INTO period_snapshots(id,period_start,period_end,label,metrics_json) VALUES('m','2020-03-01','2020-04-01','Март','{}')");
  assert.throws(()=>moveTrailer(db,{trailerPlate:second,toVehicleId:'one',movedAt:'2020-03-01'},actor),/закрыт/);
  const body={trailerPlate:second,toVehicleId:'one',movedAt:'2099-12-01'};
  assert.ok(moveTrailer(db,body,actor).planned);
  assert.throws(()=>moveTrailer(db,body,actor),/плановая/);
  const tl=fleetTimeline(db);
  assert.equal(tl.current['Т913АТ58'].trailer,first);
  assert.equal(tl.lanes['Т913АТ58'].at(-1).from,'2099-11-30T21:00:00.000Z');
  assert.throws(()=>fleetTransaction(db,()=>changePair(db,{vehicleId:'one',plate:'',actor})),/запланированную/);
  db.exec("UPDATE trailer_moves SET moved_at=datetime('now','-1 minute')");
  const plan=db.prepare('SELECT * FROM trailer_moves').get();
  moveTrailer(db,body,actor,plan);
  assert.equal(fleetTimeline(db).current['Т913АТ58'].trailer,second);
  assert.throws(()=>moveTrailer(db,body,actor,plan));
  assert.equal(db.prepare('SELECT metrics_json FROM period_snapshots').get().metrics_json,'{}');
});

test('1С: без поля сцепка сохранена, конфликт откатывается, неоднозначный номер изолирован',t=>{
  const {db}=fixture(t);
  const v={externalId:'1C-test',plate:'Т913АТ58',driverName:'Первый'};
  upsertPulled(db,'vehicles',v);
  assert.equal(fleetTimeline(db).current[v.plate].trailer,first);
  assert.throws(()=>upsertPulled(db,'vehicles',{...v,driverName:'Второй',trailerPlate:third}),/занят/);
  assert.equal(db.prepare("SELECT driver_name FROM vehicles WHERE id='one'").get().driver_name,'Первый');
  upsertPulled(db,'vehicles',{...v,trailerPlate:second});
  assert.equal(fleetTimeline(db).current[v.plate].trailer,second);
  db.exec("INSERT INTO trailers(plate) VALUES('AO309758')");
  const pool=registry(db);
  assert.ok(pool.conflicts.some(t=>t.problem==='Дубль карточки'));
  assert.ok(!pool.attached.some(t=>t.tp===second));
  assert.throws(()=>moveTrailer(db,{trailerPlate:second,toVehicleId:'two'}),/Дубль/);
});
