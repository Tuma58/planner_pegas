import {fleetInventory,fleetJournal} from '../src/fleet-inventory.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase,audit} from '../src/db.mjs';
import {checkTruck,resolveTrailer,inspectVehicle,reconcileTrailers,correct6248,mergeTrailers} from '../src/fleet-registration.mjs';
import {upsertGibddFines} from '../src/gibdd.mjs';
import {mileageReport} from '../src/mileage-report.mjs';
import {saveVehicleCard} from '../src/vehicle-card.mjs';

test('Ошибочный ввод: зависимости, откат, архив СТС и сохранение действующей сцепки', t => {
  const db = openDatabase(':memory:',{username:'operator',fullName:'Operator',password:'Test-credentials-2026'});
  t.after(()=>db.close());
  const id = '2cdd5b6f-87bc-4a1d-be75-5ec22746f01e';
  const holder = '8c6d780f-889b-46af-bcb9-d8e07e5dc36f';
  const add = db.prepare(`INSERT INTO vehicles(id,plate,trailer_plate,type_id,updated_at,in_since)
    VALUES(?,?,?,(SELECT id FROM vehicle_types LIMIT 1),'2026-12-16 06:24:47','2026-12-16')`);
  db.exec("UPDATE vehicles SET plate='fixture-'||id, trailer_plate='' WHERE plate='р664кр58' OR trailer_plate LIKE '%6248%'");
  db.exec("DELETE FROM trailers WHERE plate LIKE '%6248%'");
  add.run(id,'ак6248 58','');
  add.run(holder,'р664кр58','АК 6248 58');
  db.exec("INSERT INTO trailers(plate) VALUES('АК 6248 58'),('АК6248 58')");
  db.prepare("INSERT INTO vehicle_cards(vehicle_id,sts_number,updated_by_name) VALUES(?,'12345','OnlineГИБДД')").run(id);
  db.prepare("INSERT INTO audit_log(id,action,entity,entity_id,created_at) VALUES('log','create','vehicle',?,'2026-12-16 06:24:47')").run(id);
  assert.equal(saveVehicleCard(db,holder,{sts_number:'123 45'},'test').status,409);
  assert.ok(checkTruck(db,'P664KP 58'));
  assert.ok(checkTruck(db,'AK 6248 58'));
  assert.ok(resolveTrailer(db,'Р664КР58').error);
  assert.equal(mileageReport(db,'2026-11-01','2026-12-01',id).perVehicle.length,0);
  assert.equal(mileageReport(db,'2026-12-01','2026-12-17',id).perVehicle[0].details.length,1);
  const source='АК6248 58',target='АК 6248 58',reason='Сверены документы';
  assert.throws(()=>mergeTrailers(db,{source:target,target:source,reason},null,'',audit),/vehicles/);
  db.prepare("UPDATE trailers SET model='SKO24' WHERE plate=?").run(source);
  const addFine = db.prepare(`INSERT INTO gibdd_fines(bill_id,vehicle_id,auto_cdi,status,amount,plate)
    VALUES(?,?,'12345','payed',750,'ак6248 58')`);
  for(let n=0;n<12;n++) addFine.run(String(n),id);
  assert.throws(()=>correct6248(db,audit),/постановлений/);
  addFine.run('12',id);
  db.prepare(`INSERT INTO joint_signals(id,joint_key,vehicle_id,opened_at)
    VALUES('case','drv_log',?,CURRENT_TIMESTAMP)`).run(id);
  db.prepare("INSERT INTO vehicle_trackers(vehicle_id,imei) VALUES(?,'test')").run(id);
  assert.throws(()=>correct6248(db,audit),/vehicle_trackers/);
  db.prepare('DELETE FROM vehicle_trackers WHERE vehicle_id=?').run(id);
  assert.throws(()=>correct6248(db,()=>{throw Error('audit failed')}),/audit failed/);
  assert.equal(inspectVehicle(db,id).card.sts_number,'12345');
  assert.equal(db.prepare('SELECT count(*) n FROM gibdd_fines WHERE vehicle_id=?').get(id).n,13);
  const before = fleetInventory(db,false).filter(x=>x.plate.includes('6248'));
  assert.equal(before.length,3);
  assert.ok(before.every(x=>x.warnings.some(w=>w.includes('Дубль: госномер'))));
  correct6248(db,audit);
  correct6248(db,audit);
  const items = fleetInventory(db,true).filter(x=>x.plate.includes('6248'));
  assert.equal(items.length,1);
  assert.equal(items[0].amount,9750);
  assert.equal(items[0].linked,'р664кр58');
  assert.equal(fleetInventory(db,false).find(x=>x.plate===target).amount,undefined);
  assert.ok(fleetJournal(db).some(x=>x.plate===target && x.action==='Перенос постановлений'));
  assert.equal(db.prepare('SELECT count(*) n FROM annulled_vehicles').get().n,1);
  assert.equal(JSON.parse(db.prepare('SELECT snapshot FROM annulled_vehicles').get().snapshot).card.sts_number,'12345');
  assert.equal(inspectVehicle(db,holder).vehicle.trailer_plate,target);
  assert.equal(resolveTrailer(db,'AK624858').plate,target);
  assert.equal(db.prepare('SELECT model FROM trailers WHERE plate=?').get(target).model,'SKO24');
  assert.ok(db.prepare("SELECT closed_at FROM joint_signals WHERE id='case'").get().closed_at);
  const fines=db.prepare('SELECT * FROM gibdd_fines').all();
  upsertGibddFines(db,fines);
  assert.equal(db.prepare('SELECT SUM(amount) amount FROM gibdd_fines WHERE trailer_plate=? AND vehicle_id IS NULL').get(target).amount,9750);
  upsertGibddFines(db,[{...fines[0],bill_id:'new'}]);
  assert.equal(db.prepare("SELECT trailer_plate FROM gibdd_fines WHERE bill_id='new'").get().trailer_plate,target);
});

test('Инвентаризация: откат пяти пар, архив, перецепка, повторный запуск и конфликтные номера', t=>{
  const db=openDatabase(':memory:',{username:'operator',fullName:'Operator',password:'Test-credentials-2026'});
  t.after(()=>db.close());
  db.exec("UPDATE vehicles SET plate='fixture-'||id,trailer_plate=NULL; DELETE FROM trailers");
  const type=db.prepare("SELECT id FROM vehicle_types WHERE name='Тушевоз'").get().id;
  for (const [source,target,truck,model] of [
    ['АН747958','АН7479 58','т934ав58','KRONE SD'],
    ['АО3245 58','АО324558','т903ат58','KRONE SD'],
    ['АО621558','АО6215 58','с249ор58','SCHMITZ SPR 24/L'],
    ['АО041739','АО0417 39','с569ко58','SKO24'],
    ['АО2910 58','АО291058','т945ат58','КРОНЕ'],
    ['АН0152 58','АН015258','т021ав58','SKO 24'],
    ['АН8356 58','АН 8356 58','с775рн58','SKO 24']
  ]) {
    db.prepare('INSERT INTO vehicles(id,plate,trailer_plate,type_id) VALUES(?,?,?,?)').run(truck,truck,target,type);
    for(const plate of [source,target])
      db.prepare('INSERT INTO trailers(plate,type_id,model) VALUES(?,?,?)').run(plate,type,
        (target==='АН7479 58'?plate===source:plate===target)?model:null);
  }
  db.exec("INSERT INTO trailer_moves(id,trailer_plate,from_vehicle_id,moved_at,applied_at) VALUES('m','АО2910 58','т945ат58','2026-10-03 12:58:28',CURRENT_TIMESTAMP)");
  const all=()=>db.prepare('SELECT * FROM trailers ORDER BY plate').all();
  const move=()=>db.prepare("SELECT * FROM trailer_moves WHERE id='m'").get();
  const before=all(), original=move();
  assert.throws(()=>reconcileTrailers(db,(...args)=>{
    audit(...args);
    if(args[4]==='АО291058') throw Error('ошибка журнала');
  }),/ошибка журнала/);
  assert.deepEqual(all(),before);
  assert.deepEqual(move(),original);
  reconcileTrailers(db,audit);
  reconcileTrailers(db,audit);
  assert.equal(all().length,9);
  const conflict=x=>/0152|8356/.test(x.plate);
  assert.deepEqual(all().filter(conflict),before.filter(conflict));
  assert.equal(all().find(x=>x.plate==='АН7479 58').model,'KRONE SD');
  assert.equal(resolveTrailer(db,'ao 3245 58').plate,'АО324558');
  assert.deepEqual({...move()},{...original,trailer_plate:'АО291058'});
  const archive=JSON.parse(db.prepare("SELECT value FROM app_meta WHERE key='trailer_reconciliation_20261216'").get().value);
  assert.deepEqual(archive.flatMap(x=>x.moves),[{...original}]);
  assert.equal(fleetJournal(db).filter(e=>e.action==='Объединение').length,5);
});
