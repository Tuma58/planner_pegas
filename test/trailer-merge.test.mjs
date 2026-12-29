import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase,audit} from '../src/db.mjs';
import {registry,previewTrailerMerge,applyTrailerMerge} from '../src/fleet.mjs';
import {fleetInventory,fleetJournal} from '../src/fleet-inventory.mjs';

function example(t,dual=true){
  const db=openDatabase(':memory:',{username:'example',password:'Example-test-456!',fullName:'Test'});
  t.after(()=>db.close());
  const user=db.prepare('SELECT id FROM users LIMIT 1').get();
  const [a,b]=db.prepare('SELECT id FROM vehicles LIMIT 2').all();
  const type=name=>db.prepare('SELECT id FROM vehicle_types WHERE name=?').get(name);
  const ta=type(dual?'Тушевоз':'Паллет 33'),tb=type('Допельшток');
  const [source,target,truck,other]=dual?['АН 8356 58','АН8356 58','Т018АВ58','С775РН58']:['АН0152 58','АН015258','Т021АВ58','В000АА00'];
  db.exec("UPDATE vehicles SET trailer_plate='',plate='demo-'||id;DELETE FROM trailers");
  const add=db.prepare('INSERT INTO trailers(plate,type_id,model,vin,note) VALUES(?,?,?,?,?)');
  add.run(source,ta.id,dual?'SKO 24/L-13 4 FP':null,'TESTVIN','текст копии');
  add.run(target,dual?ta.id:tb.id,'SKO 24',null,'основная');
  const hold=db.prepare('UPDATE vehicles SET plate=?,trailer_plate=? WHERE id=?');
  hold.run(truck,target,a.id);if(dual)hold.run(other,source,b.id);
  db.prepare('INSERT INTO pl_docs(key,doc) VALUES(?,?)').run('demo',JSON.stringify({number:dual?'8788':'8864',vehicleId:a.id,trailer:source,end:null}));
  if(!dual)db.prepare("INSERT INTO trailer_moves(id,trailer_plate,to_vehicle_id,applied_at,note) VALUES('m',?,?,CURRENT_TIMESTAMP,'история')").run(source,a.id);
  const preview=()=>previewTrailerMerge(db,target);
  const body={source,target,keep:a.id,typeId:dual?ta.id:tb.id,model:dual?'SKO 24/L-13 4 FP':'SKO 24',reason:'Проверено',token:preview().token};
  const apply=(params={},log=audit)=>applyTrailerMerge(db,{...body,...params},user,'test',log);
  return {db,a,b,source,target,apply,preview,body,truck,other};
}

test('АН8356: две модели и два тягача, сохранить 018 и снять лишнюю связь с 775',t=>{
  const {db,a,b,source,target,apply,preview,body,truck,other}=example(t);
  const list=fleetInventory(db,false);
  assert.equal(list.find(x=>x.plate===source).linked,other);
  assert.equal(list.find(x=>x.plate===target).linked,truck);
  assert.deepEqual(preview().holders.filter(h=>h.allowed).map(h=>h.id),[a.id]);
  assert.throws(()=>apply({keep:b.id}),/тягач/);
  assert.throws(()=>apply({model:''}),/модель/);
  const before=db.prepare('SELECT * FROM pl_docs').all();
  apply();
  const f=registry(db);
  assert.equal(f.trailers.length,1);
  assert.equal(f.trailers[0].model,body.model);
  assert.equal(f.trailers[0].holder_plate,truck);
  assert.equal(f.trucks.find(v=>v.id===b.id).trailer_plate,'');
  assert.equal(f.conflicts.length,0);
  assert.equal(db.prepare('SELECT from_vehicle_id FROM trailer_moves WHERE trailer_plate=?').get(target).from_vehicle_id,b.id);
  assert.deepEqual(db.prepare('SELECT * FROM pl_docs').all(),before);
  assert.ok(fleetJournal(db).some(x=>x.action==='Объединение'&&x.detail.includes(source)&&x.detail.includes(truck)));
  assert.throws(()=>apply(),/две карточки/);
});
test('АН0152: перенести перецепку и реквизиты, сохранить тип, UID и историю',t=>{
  const {db,apply,source,target,preview,body,truck}=example(t,false);
  const uid=db.prepare('SELECT fleet_uid FROM trailers WHERE plate=?').get(target).fleet_uid;
  db.prepare("INSERT INTO gibdd_fines(bill_id,trailer_plate) VALUES('f',?)").run(source);
  assert.throws(()=>apply(),/изменились/);
  const token=preview().token;
  assert.throws(()=>apply({token,typeId:''}),/тип кузова/);
  assert.throws(()=>apply({token,reason:''}),/основание/);
  assert.equal(preview().moves,1);
  apply({token});
  const card=db.prepare('SELECT * FROM trailers WHERE plate=?').get(target);
  assert.equal(card.fleet_uid,uid);assert.equal(card.type_id,body.typeId);
  assert.equal(card.vin,'TESTVIN');assert.equal(card.note,'основная\nтекст копии');
  assert.equal(db.prepare("SELECT trailer_plate FROM gibdd_fines WHERE bill_id='f'").get().trailer_plate,target);
  assert.equal(db.prepare("SELECT trailer_plate FROM trailer_moves WHERE id='m' AND note='история'").get().trailer_plate,target);
  const row=fleetInventory(db,false).find(x=>x.plate===target);
  assert.equal(row.linked,truck);assert.equal(row.operations,1);
});
test('Конфликт документов и ошибка аудита не оставляют частичных изменений',t=>{
  const {db,apply,target,preview}=example(t);
  const before=registry(db).revision;
  assert.throws(()=>apply({},()=>{throw Error('audit failed')}),/audit failed/);
  assert.equal(registry(db).revision,before);
  assert.equal(db.prepare('SELECT count(*) n FROM trailer_moves').get().n,0);
  db.prepare("UPDATE trailers SET vin='OTHER' WHERE plate=?").run(target);
  assert.throws(preview,/VIN/);
});
test('Сверка запрещена при конфликте открытых ПЛ, плановой передаче или закрытом периоде',t=>{
  const {db,b,target,apply,preview}=example(t);
  db.exec("INSERT INTO period_snapshots(id,period_start,period_end,label,metrics_json) VALUES('lock','2020-01-01','2099-01-01','test','{}')");
  assert.throws(()=>apply(),/закрыт/);
  db.exec('DELETE FROM period_snapshots');
  db.prepare("INSERT INTO trailer_moves(id,trailer_plate,to_vehicle_id,moved_at,applied_at) VALUES('p',?,?,datetime('now','+1 day'),NULL)").run(target,b.id);
  assert.throws(preview,/запланированную/);
  db.exec("DELETE FROM trailer_moves WHERE id='p'");
  db.prepare('INSERT INTO pl_docs(key,doc) VALUES(?,?)').run('extra',JSON.stringify({vehicleId:b.id,trailer:target,end:null}));
  assert.throws(preview,/ПЛ/);
});
test('АН0152: можно оставить карточку с пробелом независимо от исходного тягача',t=>{
  const {db,apply,source,target,truck}=example(t,false);
  const oldDoc=db.prepare("SELECT doc FROM pl_docs WHERE key='demo'").get().doc;
  const typeId=db.prepare('SELECT type_id FROM trailers WHERE plate=?').get(source).type_id;
  apply({source:target,target:source,typeId});
  assert.equal(db.prepare('SELECT trailer_plate FROM vehicles WHERE plate=?').get(truck).trailer_plate,source);
  assert.equal(db.prepare('SELECT type_id FROM vehicles WHERE plate=?').get(truck).type_id,typeId);
  assert.equal(db.prepare("SELECT doc FROM pl_docs WHERE key='demo'").get().doc,oldDoc);
  assert.equal(db.prepare('SELECT count(*) n FROM trailers').get().n,1);
});
test('Разные СТС или ещё одна карточка в архиве требуют отдельной проверки',t=>{
  const {db,preview}=example(t,false);
  db.exec('UPDATE trailers SET sts_number=fleet_uid');
  assert.throws(preview,/СТС/);
  db.exec("UPDATE trailers SET sts_number=NULL;INSERT INTO trailers(plate,sold_on) VALUES('АН 0152 58','2026-01-01')");
  assert.throws(preview,/архив/);
});

import {trailerMileage} from '../src/trailer-mileage.mjs';

test('После объединения сутки с двумя тягачами исключены, расходы, ПЛ и суммы штрафов сохранены',t=>{
  const {db,a,b,source,target,apply,preview}=example(t);
  db.exec("DELETE FROM trailer_moves; UPDATE vehicles SET in_since='2026-01-01',status='work',out_since=NULL");
  for(const [id,p,km,status] of [[a.id,target,100,'payed'],[b.id,source,200,'nopayed']]){
    db.prepare(`INSERT INTO trailer_moves(id,trailer_plate,to_vehicle_id,moved_at,applied_at)
      VALUES(?,?,?,?,'2026-11-12 00:00:00')`).run(id,p,id,id===a.id?'2026-11-10 21:00:00':'2026-11-11 21:00:00');
    for(let i=0;i<3;i++) db.prepare('INSERT INTO vehicle_odometers(vehicle_id,day,odo_km) VALUES(?,?,?)')
      .run(id,'2026-11-'+(11+i),10000+i*km);
    db.prepare('INSERT INTO gibdd_fines(bill_id,trailer_plate,amount,status) VALUES(?,?,?,?)').run(id,p,km*10,status);
    db.prepare("INSERT INTO expenses(id,vehicle_id,spent_on,category_id,amount) VALUES(?,?,'2026-11-12','fuel',?)").run(id,id,km*5);
  }
  const read=()=>['expenses','pl_docs','gibdd_fines','trailer_moves'].map(t=>db.prepare('SELECT * FROM '+t+' ORDER BY rowid').all().map(r=>({...r})));
  const before=read(),token=preview().token;
  assert.throws(()=>apply({token},()=>{throw Error('rollback')}),/rollback/);
  assert.deepEqual(read(),before);
  apply({token});
  const after=read();
  assert.deepEqual(after.slice(0,2),before.slice(0,2));
  for(const i of [2,3])assert.deepEqual(after[i].slice(0,2),before[i].map(r=>({...r,trailer_plate:target})));
  const result=trailerMileage(db,source,'2026-11-11','2026-11-13');
  assert.equal(result.totalKm,100);
  assert.deepEqual(result.parts.map(p=>p.from),['2026-11-11']);
  assert.deepEqual(result.uncertainDays,['2026-11-12']);
  assert.deepEqual(result.multipleTruckDays,result.uncertainDays);
  db.prepare('DELETE FROM vehicle_odometers WHERE vehicle_id=?').run(b.id);
  assert.equal(trailerMileage(db,target,'2026-11-12','2026-11-13').totalKm,null);
});

test('Передача ровно в полночь МСК разделяет пробег, архивный тягач сохраняет историю',t=>{
  const {db,a,b,source,target,apply,preview}=example(t);
  db.exec("DELETE FROM trailer_moves; UPDATE vehicles SET in_since='2026-01-01',status='work',out_since=NULL");
  const add=db.prepare('INSERT INTO trailer_moves(id,trailer_plate,from_vehicle_id,to_vehicle_id,moved_at,applied_at) VALUES(?,?,?,?,?,CURRENT_TIMESTAMP)');
  add.run('first',source,null,b.id,'2026-11-10 21:00:00');
  add.run('second',target,b.id,a.id,'2026-11-11 21:00:00');
  db.prepare("UPDATE vehicles SET trailer_plate='' WHERE id=?").run(b.id);
  apply({token:preview().token});
  db.prepare("UPDATE vehicles SET sold_on='2026-11-14' WHERE id=?").run(b.id);
  const km=db.prepare('INSERT INTO vehicle_daily_runs(vehicle_id,day,km) VALUES(?,?,?)');
  km.run(b.id,'2026-11-11',200);
  km.run(a.id,'2026-11-12',100);
  const result=trailerMileage(db,target,'2026-11-11','2026-11-13');
  assert.deepEqual(result.multipleTruckDays,[]);
  assert.deepEqual(result.parts.map(x=>x.km),[200,100]);
  assert.equal(result.totalKm,300);
});
