import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migratePilotDays,midnight,readDay,collectPilotDays} from '../src/pilot-days.mjs';
import {mileageReport} from '../src/mileage-report.mjs';

const day='2026-12-01',start=midnight(day),stop=start+86400;
const options={now:stop+60,days:1,pause:async()=>{}};
function fixture(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE vehicles(id PRIMARY KEY,plate,status,in_since,out_since);
    CREATE TABLE vehicle_trackers(vehicle_id PRIMARY KEY,imei,matched_at);
    CREATE TABLE vehicle_daily_runs(vehicle_id,day,km,can_km,move_hours,max_speed,PRIMARY KEY(vehicle_id,day));
    CREATE TABLE vehicle_odometers(vehicle_id,day,odo_km);
    CREATE TABLE settings(key,value_json);
    CREATE TABLE trips(id,vehicle_id,distance_km,empty_km,gps_km,starts_at,unloaded_at,ends_at,on_line_at,status);
    CREATE TABLE trip_stops(trip_id,kind,actual_departure,actual_arrival);
    CREATE TABLE vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at,arrived_at,empty_km,repair_km);
    CREATE TABLE period_snapshots(period_start,period_end);
    INSERT INTO vehicles VALUES('a','Тест','work',NULL,NULL);
    INSERT INTO vehicle_trackers VALUES('a','123','2026-11-01');`);
  migratePilotDays(db);migratePilotDays(db);
  return db;
}

test('Сутки МСК · пересечение полуночи делится один раз, повторы и скачки исключены',()=>{
  assert.equal(new Date(start*1000).toISOString(),'2026-11-30T21:00:00.000Z');
  const leg={ts:stop-3600,te:stop+3600,gps:80};
  const a=readDay(start,[leg,leg]),b=readDay(stop,[leg]);
  assert.equal(a.source,'GPS оценка');assert.equal(a.km+b.km,80);
  assert.equal(readDay(start,[leg,{...leg,gps:79}]).km,null);
  assert.equal(readDay(start,[{...leg,gps:500}]).km,null);
  assert.equal(readDay(start,[],{start_odo:50,stop_odo:10}).km,null);
  assert.equal(readDay(start,[leg],{start_odo:50,stop_odo:450}).km,null);
});

test('Пропуск GPS · повторный опрос CAN без дублей, источник и контрольная сумма',async t=>{
  const db=fixture(t);
  const calls=[];
  await collectPilotDays(db,async path=>{calls.push(path);return null;},options);
  assert.equal(calls.length,2);
  assert.ok(calls[1].endsWith('&ts='+start+'&te='+(stop-1)));
  assert.equal(db.prepare('SELECT km FROM pilot_day_checks').get().km,null);
  const api=async path=>path.includes('odo-fuel')?{points:{start_odo:1000,stop_odo:1360.25}}:{data:[]};
  assert.equal((await collectPilotDays(db,api,options)).requested,0);
  assert.equal((await collectPilotDays(db,api,{...options,now:stop+7200})).saved,1);
  assert.equal((await collectPilotDays(db,api,{...options,now:stop+10800})).requested,0);
  const r=mileageReport(db,day,'2026-12-02');
  assert.equal(r.rawKm,360.25);
  assert.equal(r.daily[0].quality.recovered.km,360.25);
  assert.equal(db.prepare('SELECT count(*) n FROM vehicle_daily_runs').get().n,1);
  db.exec("INSERT INTO vehicle_odometers VALUES('a','2026-12-01',4000),('a','2026-12-02',4361)");
  const verified=mileageReport(db,day,'2026-12-02');
  assert.equal(verified.rawKm,361);
  assert.equal(verified.daily[0].quality.measured.km,361);
});

test('Привязки · замена в середине дня, совпадение IMEI, закрытие месяца и вывод ТС',async t=>{
  const db=fixture(t);
  const skipped=async()=>assert.equal((await collectPilotDays(db,async()=>null,options)).requested,0);
  db.exec("UPDATE vehicle_trackers SET imei='456'");
  assert.equal(db.prepare('SELECT count(*) n FROM pilot_bindings').get().n,2);
  db.exec(`UPDATE pilot_bindings SET until=${start+3600} WHERE imei='123';
    UPDATE pilot_bindings SET since=${start+3600} WHERE imei='456';`);
  await skipped();
  db.exec(`UPDATE pilot_bindings SET until=${start} WHERE imei='123';
    UPDATE pilot_bindings SET since=${start} WHERE imei='456';
    INSERT INTO pilot_bindings(vehicle_id,imei,since) VALUES('b','456',0);`);
  await skipped();
  db.exec("DELETE FROM pilot_bindings WHERE vehicle_id='b'; UPDATE vehicles SET status='out',out_since='2026-11-01'");
  await skipped();
  db.exec("UPDATE vehicles SET status='work',out_since=NULL; INSERT INTO period_snapshots VALUES('2026-12-01','2027-01-01')");
  await skipped();
  assert.equal(db.prepare('SELECT count(*) n FROM pilot_day_checks').get().n,0);
});

test('Закрытие периода при опросе не даёт записать запоздалый результат',async t=>{
  const db=fixture(t);
  const api=async()=>{db.exec("INSERT INTO period_snapshots VALUES('2026-12-01','2027-01-01')");return {data:[],points:{start_odo:100,stop_odo:300}};};
  await collectPilotDays(db,api,options);
  assert.equal(db.prepare('SELECT count(*) n FROM pilot_day_checks').get().n,0);
});

test('Смена трекера исключает разность одометров разных устройств',t=>{
  const db=fixture(t);
  db.exec(`UPDATE vehicle_trackers SET imei='456';
    UPDATE pilot_bindings SET until=${start+3600} WHERE imei='123';
    UPDATE pilot_bindings SET since=${start+3600} WHERE imei='456';
    INSERT INTO vehicle_odometers VALUES('a','2026-12-01',10000),('a','2026-12-02',10300)`);
  const car=mileageReport(db,day,'2026-12-02').perVehicle[0];
  assert.equal(car.details[0].km,null);
  assert.equal(car.details[0].reason,'Смена трекера');
});

test('Сбой запроса GPS не отменяет проверку CAN и не перезаписывает старый кэш',async t=>{
  const db=fixture(t);
  db.exec("INSERT INTO vehicle_daily_runs VALUES('a','2026-12-01',100,NULL,0,0)");
  await collectPilotDays(db,async path=>{
    if(path.includes('/trips'))throw Error('timeout');
    return {points:{start_odo:1000,stop_odo:1275}};
  },options);
  assert.equal(db.prepare('SELECT km FROM vehicle_daily_runs').get().km,100);
  const dayTotal=mileageReport(db,day,'2026-12-02');
  assert.equal(dayTotal.rawKm,275);
  assert.equal(dayTotal.daily[0].quality.recovered.km,275);
});

import {recoverMileage,mileageJournal,reconcileTrack} from '../src/mileage-recovery.mjs';
import {vehicleEconomics} from '../src/vehicle-economics.mjs';

test('Архив Pilot · форматы треков, CAN, полночь, пропуски и расхождения',()=>{
  const leg={ts:start+100,te:start+3700,length:47.25};
  const track={data:{tracks:[leg,leg]}};
  assert.equal(reconcileTrack(start,track,null).km,47.25);
  assert.equal(reconcileTrack(start,null,{points:[{start_odo:100,stop_odo:155}]}).km,55);
  assert.equal(reconcileTrack(start,track,{points:{start_odo:100,stop_odo:280}}).km,null);
  assert.equal(reconcileTrack(start,{data:{tracks:[{...leg,ts:start-60}]}},null).km,null);
  assert.equal(reconcileTrack(start,{data:{tracks:[]}},null).km,null);
});

test('Архив · 120 суток, замена оценки, контроль ПЛ и ремонта, прибыль без двойного учёта',async t=>{
  const db=fixture(t);
  db.exec(`CREATE TABLE pl_docs(doc);
    CREATE TABLE expenses(id,vehicle_id,trip_id,category_id,spent_on);
    CREATE TABLE expense_categories(id,kind,name);
    UPDATE pilot_bindings SET since=${start};
    UPDATE pilot_bindings SET until=${stop};
    INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at) VALUES('r','a','repair','2026-12-01 05:00','2026-12-01 08:00');
    INSERT INTO trips(id,vehicle_id,distance_km,starts_at,ends_at,unloaded_at,status)
      VALUES('x','a',60,'2026-12-01 01:00','2026-12-01 09:00','2026-12-01 09:00','done')`);
  db.prepare('INSERT INTO pl_docs VALUES(?)').run(JSON.stringify({number:'1',vehicleId:'a',start:new Date(start*1000),end:new Date(stop*1000),km0:100,km1:180}));
  const period={from:day,to:day,until:'2026-12-02'};
  assert.equal(vehicleEconomics(db,period).total.cost,3660);
  const api=async path=>path.includes('/track?')?{data:{tracks:[{ts:start+100,te:start+5500,length:90}]}}:null;
  const opts={now:start+120*86400,pause:async()=>{}};
  assert.equal((await recoverMileage(db,api,opts)).saved,1);
  assert.equal((await recoverMileage(db,api,opts)).requested,0);
  assert.equal(vehicleEconomics(db,period).total.profit,-5490);
  const row=mileageJournal(db,day,period.until).rows[0];
  assert.ok(row.repair);
  assert.equal(row.pl[0].km,80);
  assert.equal(row.source,'Трек Pilot');
  assert.ok(row.notes.includes('Расхождение с ПЛ'));
  db.exec('DELETE FROM mileage_recovery');
  assert.equal((await recoverMileage(db,api,{...opts,now:opts.now+86400})).requested,0);
  await recoverMileage(db,async path=>{db.exec("INSERT INTO period_snapshots VALUES('2026-12-01','2026-12-02')");return api(path)},opts);
  assert.equal(db.prepare('SELECT count(*) n FROM mileage_recovery').get().n,0);
});
