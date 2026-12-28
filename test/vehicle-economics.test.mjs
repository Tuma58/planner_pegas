import test from 'node:test';
import assert from 'node:assert/strict';
import Zip from 'jszip';
import {openDatabase} from '../src/db.mjs';
import {vehicleEconomics,economicsPeriod,economicsExcel} from '../src/vehicle-economics.mjs';
import {canReadEconomics} from '../public/assets/vehicle-economics.js';

test('Экономика ТС: закрытые сутки МСК, границы и права',()=>{
  const period=(a,b)=>economicsPeriod(a,b,'2026-12-03');
  assert.deepEqual(period('2026-12-02','2026-12-31'),{from:'2026-12-02',to:'2026-12-02',until:'2026-12-03'});
  assert.equal(period('2026-12-03','2026-12-03'),null);
  assert.equal(period('2026-02-29','2026-03-01'),null);
  assert.equal(period('2026-01-01','2026-04-04'),null);
  const u={expensesAccess:true,access:{views:['boss'],scope:{all:true},money:'full'}};
  assert.ok(canReadEconomics(u));
  for(const patch of [{guest:true},{expensesAccess:false},{access:{...u.access,money:'none'}},{access:{...u.access,scope:{all:false}}}])
    assert.equal(canReadEconomics({...u,...patch}),false);
});

test('Экономика ТС: НДС, МСК, общий км, расшифровки и Excel',async t=>{
  const db=openDatabase(':memory:',{username:'example',password:'Example-test-456!',fullName:'Test'});
  t.after(()=>db.close());
  for(const id of ['A','B']) db.prepare('INSERT INTO vehicles(id,plate,type_id) SELECT ?,?,id FROM vehicle_types LIMIT 1').run(id,id);
  const day='2026-11-01';
  db.prepare("INSERT INTO vehicle_daily_runs(vehicle_id,day,km,can_km) VALUES('A',?,100,100)").run(day);
  const trip=db.prepare(`INSERT INTO trips(id,vehicle_id,from_zone_id,to_zone_id,starts_at,ends_at,unloaded_at,distance_km,revenue_vat,status)
    SELECT ?,'A',id,id,?,?,?,?,1220,? FROM zones LIMIT 1`);
  trip.run('t','2026-10-31T21:00Z','2026-11-01T04:00Z','2026-11-01T04:00Z',60,'paid');
  trip.run('after','2026-11-01T21:00Z','2026-11-01T21:00Z','2026-11-01T21:00Z',0,'done');
  trip.run('plan','2026-10-31T21:00Z','2026-11-01T04:00Z',null,5,'plan');
  const expense=db.prepare('INSERT INTO expenses(id,spent_on,category_id,amount,vat,vehicle_id,trip_id,doc_ref) VALUES(?,?,?,?,?,?,?,?)');
  expense.run('1',day,'fuel',122,1,'A','t','ГСМ-1');
  expense.run('2',day,'salary',150,0,null,'t','ФОТ');
  expense.run('3',day,'repair',20,0,'A',null,'Ремонт');
  expense.run('4',day,'lease',30,0,'A',null,'Лизинг');
  expense.run('5',day,'parts',40,0,'B',null,'=1+1');
  expense.run('6',day,'fuel',70,0,'B','t','Конфликт');
  expense.run('7',day,'other',80,0,null,null,'Без ТС');
  const before=db.prepare('SELECT total_changes() n').get().n;
  const report=vehicleEconomics(db,economicsPeriod(day,day,'2026-12-01'));
  assert.equal(db.prepare('SELECT total_changes() n').get().n,before);
  const [a,b]=report.rows;
  assert.deepEqual([a.id,a.revenue,a.km,a.loaded,a.empty,a.fixed,a.variable,a.cost,a.profit,a.margin],['A',1000,100,60,40,180,120,6100,-5100,-510]);
  assert.deepEqual(a.perKm,{revenue:10,variable:1.2,fixed:1.8,salary:1.5,fuel:1,maintenance:0.2,lease:0.3,actual:3,cost:61,profit:-51});
  assert.equal(b.perKm.profit,null);
  assert.equal(b.margin,null);
  assert.equal(report.total.perKm.profit,-51);
  assert.equal(report.unknown.actual,150);
  assert.equal(a.docs.length,5);
  assert.equal(b.profit,null);
  assert.equal(report.total.actual,340);
  assert.equal(report.total.cost,6100);
  assert.deepEqual(report.fleet,{vehicles:report.rows.length,positive:0,negative:1,zero:0,unavailable:report.rows.length-1,
    missing:report.rows.length-1,profit:-5100,revenue:1000,km:100,cost:6100,margin:-510,perKm:-51,confirmed:0});
  db.prepare("UPDATE settings SET value_json=json_set(value_json,'$.vehicleEconomicsRate',60.25) WHERE key='calculation'").run();
  const custom=vehicleEconomics(db,economicsPeriod(day,day,'2026-12-01'));
  assert.equal(custom.total.cost,6025);
  assert.equal(custom.total.profit,-5025);
  const zip=await Zip.loadAsync(await economicsExcel(report));
  const fleet=await zip.file('xl/worksheets/sheet4.xml').async('string');
  assert.match(fleet,/Операционная прибыль/);
  assert.match(fleet,/-5100/);
  assert.ok(fleet.includes('autoFilter ref="A1:B18"'));
  assert.match(fleet,/2026-11-01/);
  const sheets=await Promise.all([1,2,3].map(n=>zip.file('xl/worksheets/sheet'+n+'.xml').async('string')));
  assert.ok(sheets[0].includes('autoFilter ref="A3:AB'));
  assert.ok(sheets[1].includes('ГСМ-1'));
  assert.ok(sheets[2].includes('кэш'));
  const xml=sheets.join('');
  for(const value of ['ГСМ-1','Конфликт','<v>61</v>','<v>-5100</v>','=1+1']) assert.ok(xml.includes(value));
  assert.ok(!xml.includes('<f>'));
});
