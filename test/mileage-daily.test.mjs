import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mileageReport} from '../src/mileage-report.mjs';
const day=i=>new Date(Date.UTC(2026,8,1+i)).toISOString().slice(0,10);
function fixture(){
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE settings(key,value_json);
    CREATE TABLE vehicles(id PRIMARY KEY,plate,status);
    CREATE TABLE vehicle_daily_runs(vehicle_id,day,km,can_km,PRIMARY KEY(vehicle_id,day));
    CREATE TABLE vehicle_odometers(vehicle_id,day,odo_km,PRIMARY KEY(vehicle_id,day));
    CREATE TABLE vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at,arrived_at,empty_km,repair_km);
    CREATE TABLE trips(id,vehicle_id,distance_km,empty_km,gps_km,starts_at,unloaded_at,ends_at,on_line_at,status);
    CREATE TABLE trip_stops(trip_id,kind,actual_departure,actual_arrival);`);
  return db;
}
test('125 ТС × 91 день, 14 недельных отрезков, 3 месяца и единое окно',()=>{
  const db=fixture();
  const run=db.prepare('INSERT INTO vehicle_daily_runs VALUES(?,?,?,null)');
  const odo=db.prepare('INSERT INTO vehicle_odometers VALUES(?,?,?)');
  for(let v=0;v<125;v++){
    db.prepare("INSERT INTO vehicles VALUES(?,?,'work')").run(v,'ТС'+v);
    for(let i=0;i<91;i++){
      if(i%5) run.run(v,day(i),300+v+i/10);
      if(i%9===0 && i<55) odo.run(v,day(i),1000+i*402+v);
    }
  }
  const all=mileageReport(db,day(0),day(91));
  assert.equal(all.fleet,125);
  assert.equal(all.daily.reduce((s,r)=>s+r.displayKm,0),all.totalKm);
  for(const cuts of [[0,30,61,91],[0,...Array.from({length:13},(_,i)=>6+i*7),91]]){
    const totals=new Map();
    for(let i=1;i<cuts.length;i++){
      const part=mileageReport(db,day(cuts[i-1]),day(cuts[i]));
      for(const r of part.perVehicle) totals.set(r.plate,(totals.get(r.plate)||0)+r.rawKm);
    }
    for(const r of all.perVehicle) assert.ok(Math.abs(totals.get(r.plate)-r.rawKm)<1e-7);
  }
  db.close();
});
test('частичный кэш, старая метка UTC, полночь МСК, нулевой CAN и контроль разности',()=>{
  const db=fixture();
  db.exec(`INSERT INTO vehicles VALUES(1,'ТС','work');
    INSERT INTO trips VALUES('A',1,14405,0,null,'2026-09-30 21:00:00','2026-10-25T21:00:00Z',null,'2026-09-30T21:00:00Z','done');
    INSERT INTO vehicle_daily_runs VALUES(1,'2026-10-26',1212,0),(1,'2026-10-27',1000,null),(1,'2026-10-28',1000,null);
    INSERT INTO vehicle_odometers VALUES(1,'2026-11-01',100),(1,'2026-11-04',1100),(1,'2026-11-05',1100),(1,'2026-11-06',20),(1,'2026-11-07',4000);`);
  const oct=mileageReport(db,'2026-10-01','2026-11-01');
  assert.equal(oct.totalKm,17617);
  assert.equal(oct.perVehicle[0].coverage['нет данных'],3);
  assert.equal(mileageReport(db,'2026-10-26','2026-10-27').totalKm,1212);
  const nov=mileageReport(db,'2026-11-01','2026-11-07');
  assert.equal(nov.totalKm,1000);
  const rows=nov.perVehicle[0].details;
  assert.equal(rows[1].distribution.delta,1000);
  assert.equal(rows[3].source,'стоянка');
  assert.equal(rows[4].reason,'Сброс');
  assert.equal(rows[5].reason,'Скачок');
  db.close();
});

import {vehicleHours,ratios} from '../src/report-hours.mjs';
test('ранний выход, перенос выгрузки через полночь, перегон, ремонт, выпуск и пересечение',()=>{
  const start=Date.parse('2026-10-31T21:00:00Z');
  const at=h=>new Date(start+h*3600000).toISOString();
  const trips=[{status:'plan',starts_at:at(0),ends_at:at(24)},
    {status:'done',on_line_at:at(-2),starts_at:at(-1),ends_at:at(-0.5),unloaded_at:at(4)}];
  const {hours,intervals}=vehicleHours(trips,[
    {kind:'transfer',starts_at:at(4),ends_at:at(8)},
    {kind:'repair',starts_at:at(7),ends_at:at(13)}],start,start+86400000);
  assert.equal(hours.work,4);assert.equal(hours.transfer,3);assert.equal(hours.repair,6);
  assert.equal(hours.idle,11);assert.equal(ratios(hours).fund,24);
  assert.equal(intervals.filter(i=>i.overlap.length).length,1);
});

test('плечо через месяц: 100 + 900 вместо отсечения до 100 + 500, другие дни недоступны',()=>{
  const db=fixture();
  db.exec(`INSERT INTO vehicles VALUES(1,'A','work');
    INSERT INTO vehicle_daily_runs VALUES(1,'2026-10-31',100,null),(1,'2026-11-01',900,null),(1,'2026-11-02',700,null);
    INSERT INTO trips VALUES('T',1,1000,0,1000,'2026-10-30 21:00:00','2026-11-01 21:00:00',null,null,'done');
    INSERT INTO trip_stops VALUES('T','P','2026-10-30 21:00:00',null),('T','D',null,'2026-11-01 21:00:00');
    INSERT INTO vehicle_dispositions VALUES('X',1,'transfer','2026-11-02 01:00','2026-11-02 03:00',null,200,0),
      ('R',1,'repair','2026-11-02 04:00','2026-11-02 06:00',null,0,120);`);
  const whole=mileageReport(db,'2026-10-31','2026-11-03');
  assert.deepEqual(whole.daily.map(d=>d.loaded),[100,900,0]);
  assert.equal(whole.balance.unassigned,380);
  assert.equal(whole.balance.transfer,200);
  assert.equal(whole.balance.repair,120);
  assert.equal(mileageReport(db,'2026-11-01','2026-11-02').rawLoaded,900);
  db.exec("UPDATE trips SET gps_km=1300,empty_km=50");
  const b=mileageReport(db,'2026-10-31','2026-11-03').balance;
  assert.equal(b.clippedLoaded,300);
  assert.equal(b.unconfirmedEmpty,50);
  assert.equal(b.unassigned,380);
  db.close();
});

test('конкурирующие рейсы, подача и ремонт не удваивают суточный пробег',()=>{
  const db=fixture();
  db.exec(`INSERT INTO vehicles VALUES(1,'A','work');
    INSERT INTO vehicle_daily_runs VALUES(1,'2026-10-31',120,null),(1,'2026-11-01',600,null);
    INSERT INTO trips VALUES('T',1,500,80,500,'2026-10-31 18:00','2026-11-01 19:00',null,'2026-10-31 18:00','done'),
      ('U',1,300,0,300,'2026-11-01 01:00','2026-11-01 19:00',null,null,'done');
    INSERT INTO trip_stops VALUES('T','P','2026-10-31 21:00',null),('T','D',null,'2026-11-01 18:00');
    INSERT INTO vehicle_dispositions VALUES('R',1,'repair','2026-10-31 01:00','2026-10-31 06:00',null,0,70);`);
  const whole=mileageReport(db,'2026-10-31','2026-11-02');
  assert.deepEqual(whole.balance,{loaded:600,feed:80,transfer:0,repair:40,unassigned:0,clippedLoaded:200,unconfirmedEmpty:30});
  assert.equal(whole.daily[0].feed,80);
  assert.equal(whole.daily[1].loaded,600);
  db.close();
});
