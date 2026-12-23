import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../src/db.mjs';
import {buildPeriod,periodBounds,operations} from '../src/period-summary.mjs';
import {periodExcel,periodPdf} from '../src/period-export.mjs';
import Zip from 'jszip';

const now=Date.parse('2026-12-16T21:00:00Z');
test('Сводка · закрытые сутки МСК, границы года, февраля и короткого месяца',()=>{
  const base=(a,b)=>{const r=periodBounds(a,b,'month',now);return [r.prevFrom,r.prevTo];};
  assert.deepEqual(base('2025-12-31','2025-12-31'),['2025-11-30','2025-11-30']);
  assert.deepEqual(base('2024-03-01','2024-03-31'),['2024-02-01','2024-02-29']);
  assert.deepEqual(base('2025-02-01','2025-02-28'),['2025-01-01','2025-01-31']);
  assert.deepEqual(base('2026-01-01','2026-01-07'),['2025-12-01','2025-12-07']);
  const r=periodBounds('2026-12-01','2026-12-31','prev',now);
  assert.deepEqual([r.to,r.days,r.prevFrom,r.prevTo],['2026-12-16',16,'2026-11-15','2026-11-30']);
  for(const d of ['2026-12-17','2026-02-29','2026-12-10x','2026-01-01']) assert.throws(()=>periodBounds(d,'2026-12-17','prev',now),{status:422});
});
test('Сводка · опоздания, отсутствие отметок и транзит без промежуточных ворот',()=>{
  const p={seq:1,kind:'P',actual_departure:'2026-11-01 10:00:00',actual_arrival:'2026-11-01 09:00:00',planned_arrival:'2026-11-01T08:00:00Z'};
  const d={seq:2,kind:'D',actual_arrival:'2026-11-01T17:00:00+03:00',planned_arrival:'2026-11-01T12:59:00Z'};
  assert.deepEqual(operations([p,d],100,{}),{pickup:60,delivery:61,elapsed:4,norm:3,excess:1});
  assert.equal(operations([p],100,{}).delivery,null);
  assert.equal(operations([p,d,d],100,{}).norm,null);
});
test('Сводка · факт, часовой фонд, весь пробег, НДС, права, Excel и PDF',async t=>{
  const db=openDatabase(':memory:',{username:'tester',password:'Test-password-2026!',fullName:'Тест'});
  t.after(()=>db.close());
  const v=db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const z=db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  db.prepare("UPDATE vehicles SET in_since=NULL,status='work' WHERE id=?").run(v);
  const insert=db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,starts_at,ends_at,distance_km,revenue_vat,status,unloaded_at)
    VALUES(?,?,'ООО Тест',?,?,'2026-12-01T02:00:00Z','2026-12-01T04:00:00Z',100,12200,?,?)`);
  for(const [id,status,time] of [['1','unloaded','2026-11-30 21:00:00'],['2','paid','2026-12-01T20:59:59Z'],
    ['3','done','2026-12-01T21:00:00Z'],['4','done',null],['5','rejected','2026-12-01T04:00:00Z']])insert.run(id,v,z,z,status,time);
  db.prepare("INSERT INTO vehicle_daily_runs(vehicle_id,day,km) VALUES(?,'2026-12-01',500)").run(v);
  db.prepare("INSERT OR REPLACE INTO revenue_plans(period_start,target_net) VALUES('2026-12-01',310000)").run();
  const cat=db.prepare("SELECT id FROM expense_categories WHERE kind='variable' LIMIT 1").get().id;
  db.prepare("INSERT INTO expenses(id,spent_on,category_id,amount,vat,vehicle_id) VALUES('cost','2026-12-01',?,1220,1,?)").run(cat,v);
  const categories=new Map(db.prepare('SELECT * FROM expense_categories').all().map(a=>[a.id,a]));
  const opts={from:'2026-12-01',to:'2026-12-01',now,base:'prev'};
  const r=buildPeriod(db,{...opts,categories});
  assert.equal(r.orders,2);assert.equal(r.missingUnload,1);
  assert.equal(r.factNet,20000);assert.equal(r.km,500);assert.ok(r.loaded<r.km);
  assert.equal(r.revenuePerKm,40);assert.equal(r.rows[0].rate,40);
  assert.equal(r.planNet,10000);assert.equal(r.planPct,200);
  assert.equal(r.direct,1000);assert.equal(r.result,19000);
  assert.equal(r.rows.find(a=>a.name==='Прямые по журналу').rate,2);
  assert.equal(r.daily[0].net,r.factNet);assert.equal(r.weeks[0].km,r.km);
  assert.equal(r.hourBasis.fund,24*r.fleet);
  const range=buildPeriod(db,{...opts,to:'2026-12-31',base:'month',categories});
  assert.equal(range.to,'2026-12-16');
  assert.equal(range.prevFrom,'2026-11-01');
  assert.equal(range.prevTo,'2026-11-16');
  const {dashboardMetrics}=await import('../public/assets/dashboard.js');
  const {forecastMonth}=await import('../src/money.mjs');
  const live=forecastMonth(db,now);
  const dashboard=dashboardMetrics({settings:{calculation:{}},trips:[],orders:[],vehicles:[],dispositions:[],revenueForecast:live},now);
  assert.equal(dashboard.forecast,range.forecast.forecast);
  assert.equal(live.fact,range.factNet);
  assert.equal(range.forecast.daysLeft,15);
  assert.equal(range.forecast.donePast,30000);
  assert.equal(range.forecast.needPerDay,280000/15);
  assert.equal(range.weeks.length,3);
  assert.equal(range.weeks[0].date,'2026-12-01 — 2026-12-06');
  for(const rows of [range.daily,range.weeks]){
    assert.equal(rows.reduce((a,d)=>a+d.orders,0),range.orders);
    assert.equal(rows.reduce((a,d)=>a+d.net,0),range.factNet);
    assert.ok(Math.abs(rows.reduce((a,d)=>a+d.km,0)-range.km)<1e-6);
  }
  assert.equal(range.rows.find(a=>a.name==='Результат по учтённому').rate,29000/range.km);
  const hidden=buildPeriod(db,opts);
  assert.ok(!('expenses' in hidden)&&!('prevExpenses' in hidden)&&!('result' in hidden));
  assert.ok(!JSON.stringify(hidden).includes('Прямые по журналу'));
  const empty=buildPeriod(db,{...opts,from:'2026-09-01',to:'2026-09-01'});
  assert.equal(empty.avgCheck,null);assert.equal(empty.revenuePerKm,null);
  for(const deck of [false,true]){
    const pdf=periodPdf(r,deck);
    assert.equal(pdf.toString('latin1').match(/\/Type \/Page\b/g).length,deck?5:1);
  }
  const xml=await (await Zip.loadAsync(await periodExcel(r))).file('xl/worksheets/sheet1.xml').async('string');
  assert.match(xml,/Выручка без НДС/);assert.match(xml,/<v>40<\/v>/);
});

test('Сводка · ставка по всему пробегу до округления',async()=>{
  const {rowsFor}=await import('../src/period-summary.mjs');
  const data={factNet:1250.25,km:100.49,loaded:75,hours:{},hourBasis:{},movementBalance:{},incidents:{counts:{}}};
  const revenue=rowsFor({...data,prev:{...data,km:0}})[0];
  assert.equal(revenue.rate.toFixed(2),'12.44');
  assert.equal(revenue.prevRate,null);
});

test('Сводка · проверка прав и выбранных дат во всех маршрутах',async t=>{
  const {spawnSync}=await import('node:child_process');
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const dir=mkdtempSync(join(tmpdir(),'brief-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import Zip from 'jszip';
    import {server,closeServer} from './src/server.mjs';
    import {Readable} from 'node:stream';
    import {EventEmitter} from 'node:events';
    import assert from 'node:assert/strict';
    async function request(url,cookie='',body){
      const req=Object.assign(Readable.from(body?[Buffer.from(body)]:[]),{method:body?'POST':'GET',url,
        headers:{host:'localhost',cookie,'content-type':'application/json'},socket:{remoteAddress:'127.0.0.1'}});
      return new Promise(resolve=>{
        const parts=[];
        const res=Object.assign(new EventEmitter(),{headers:{},setHeader(k,v){this.headers[k]=v;},write(chunk){parts.push(Buffer.from(chunk));},
          writeHead(status,headers){this.statusCode=status;Object.assign(this.headers,headers);},
          end(data){this.emit('finish');resolve({status:this.statusCode,headers:this.headers,data:data??Buffer.concat(parts)});}
        });
        server.emit('request',req,res);
      });
    }
    const login=await request('/api/auth/login','',JSON.stringify({username:process.env.ADMIN_USERNAME,password:process.env.ADMIN_PASSWORD}));
    assert.equal(login.status,200);
    const cookie=login.headers['Set-Cookie'].map(v=>v.split(';')[0]).join('; ');
    const {DatabaseSync}=await import('node:sqlite');
    const fixture=new DatabaseSync(process.env.DATABASE_PATH);
    const vehicle=fixture.prepare('SELECT id FROM vehicles LIMIT 1').get();
    fixture.prepare("UPDATE vehicles SET status='out'").run();
    fixture.prepare("UPDATE vehicles SET status='work',in_since=NULL WHERE id=?").run(vehicle.id);
    const add=fixture.prepare('INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at) VALUES(?,?,?,?,?)');
    for (const kind of ['shift','repair']) add.run(kind,vehicle.id,kind,'2025-12-29T21:00:00Z','2025-12-30T21:00:00Z');
    add.run('no',vehicle.id,'no_driver','2025-12-30T21:00:00Z','2025-12-31T03:00:00Z');
    const period='?from=2025-12-30&to=2025-12-31';
    const coverage='/api/resource-coverage'+period;
    assert.equal((await request(coverage)).status,401);
    assert.equal((await request('/api/resource-coverage?from=2025-02-29&to=2025-03-01',cookie)).status,422);
    const read=async url=>{
      const res=await request(url,cookie);
      assert.equal(res.status,200,url+' '+String(res.data).slice(0,120));
      return JSON.parse(res.data);
    };
    assert.equal((await request('/api/revenue-forecast')).status,401);
    const f=await read('/api/revenue-forecast?details=1');
    assert.equal(f.forecast,(await read('/api/bootstrap')).revenueForecast.forecast);
    assert.equal(f.forecast,(await read('/api/revenue-forecast')).forecast);
    assert.equal((await request('/api/revenue-forecast?date=bad',cookie)).status,422);
    const xlsx=await request('/api/revenue-forecast.xlsx',cookie);
    assert.equal(xlsx.status,200);
    const book=await Zip.loadAsync(xlsx.data);
    assert.ok(book.file('xl/styles.xml'));
    assert.match(await book.file('xl/worksheets/sheet1.xml').async('string'),/autoFilter/);
    assert.equal(f.version,5);
    assert.equal((await request('/api/revenue-forecast.xlsx')).status,401);
    const resource=await read(coverage);
    assert.deepEqual(resource,await read(coverage));
    const snap=await read('/api/reports'+period);
    const ops=await read('/api/ops-report'+period);
    assert.equal(resource.kvl,0.75);
    assert.equal(resource.kvl,snap.utilization.kvl);
    assert.equal(ops.trend.day.kvl[0],null);
    assert.equal(ops.trend.day.kvl[1],75);
    assert.equal(ops.park.total.fundH,18);
    assert.equal(ops.park.total.noDrvH,6);
    assert.equal(ops.park.total.kvl,+(resource.kvl*100).toFixed(2));
    assert.equal(ops.trend.week.kvl[0],ops.park.total.kvl);
    for(const route of ['brief-report','brief-report.pdf','brief-report.xlsx','brief-deck.pdf']){
      const path='/api/'+route+'?from=2025-12-31&to=2025-12-31&base=month';
      assert.equal((await request(path)).status,401);
      assert.equal((await request(path.replace('from=2025-12-31','from=2025-11-31'),cookie)).status,422);
      const response=await request(path,cookie);
      assert.equal(response.status,200,route);
      if(route==='brief-report'){
        const data=JSON.parse(response.data);
        assert.equal(data.prevFrom,'2025-11-30');
        assert.equal(data.prevTo,'2025-11-30');
      }else assert.ok(response.data.subarray(0,5).toString().startsWith(route.endsWith('pdf')?'%PDF':'PK'));
    }
    // Текущий простой выводится даже при запросе за прошлый период.
    const expected = {repair:'ремонт', shift:'пересменка', no_driver:'без водителя',
      reserve:'резерв', out:'выведена', none:'без причины'};
    const insertVehicle=fixture.prepare("INSERT INTO vehicles(id,plate,type_id) SELECT ?,?,type_id FROM vehicles WHERE id=?");
    const now=Date.now();
    for(const kind of Object.keys(expected)){
      const id='idle-'+kind;
      insertVehicle.run(id,id,vehicle.id);
      if(kind!=='none') add.run(id,id,kind,new Date(now-3600000).toISOString(),new Date(now+3600000).toISOString());
    }
    const current=await read('/api/ops-report'+period);
    for(const [kind,label] of Object.entries(expected)){
      assert.equal(current.idleNow.find(row=>row.plate==='idle-'+kind)?.reason,label,kind);
    }
    const page=await request('/ops-report'+period,cookie);
    assert.equal(page.status,200);
    assert.match(page.data.toString(),/idle-repair/);
    const pdf=await request('/ops-report/pdf'+period,cookie);
    assert.equal(pdf.status,200);
    assert.equal(pdf.data.subarray(0,5).toString(),'%PDF-');
    const single='?from=2025-12-31&to=2025-12-31';
    const onePdf=await request('/ops-report/pdf'+single,cookie);
    assert.equal(onePdf.status,200);
    assert.match(onePdf.headers['Content-Disposition'],/ops-report_2025-12-31_2025-12-31/);
    const zone=fixture.prepare('SELECT id FROM zones LIMIT 1').get().id;
    const insert=fixture.prepare("INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,starts_at,ends_at,distance_km,revenue_vat,status,unloaded_at) VALUES(?,?,'ООО Граница',?,?,'2025-12-30T15:00:00Z','2025-12-31T12:00:00Z',100,12200,?,?)");
    for(const [id,status,time] of [
      ['before','done','2025-12-30T20:59:59Z'],['start','unloaded','2025-12-30 21:00:00'],
      ['last','paid','2025-12-31T23:59:59+03:00'],['after','done','2025-12-31T21:00:00Z'],
      ['missing','done',null],['cancel','rejected','2025-12-31T02:00:00Z']
    ]) insert.run('msk-'+id,vehicle.id,zone,zone,status,time);
    const day=await read('/api/ops-report'+single);
    const reference=await read('/api/reports'+single+'&breakdown=boss');
    const clients=(await read('/api/reports'+single+'&breakdown=clients')).clients;
    assert.equal(clients[0].trips,2);
    assert.equal(clients[0].revenue,reference.rawNetRevenue);
    assert.equal(Math.round(clients[0].profit),reference.contribution);
    assert.equal(reference.topClients[0].trips,2);
    assert.equal(reference.dailyNet['2025-12-31'],reference.rawNetRevenue);
    assert.equal(reference.topClients[0].net,reference.rawNetRevenue);
    assert.equal(day.park.total.trips,2);
    assert.equal(day.park.total.trips,reference.trips);
    assert.equal(day.park.total.rev,Math.round(reference.rawNetRevenue));
    assert.deepEqual(day.tripDays,[2]);
    assert.equal(day.park.clients[0].n,2);
    assert.equal(day.park.clients[0].rev,day.park.total.rev);
    const span=await read('/api/ops-report?from=2025-12-29&to=2026-01-05');
    assert.equal(span.park.total.trips,4);
    assert.equal(span.park.total.rawNetRevenue,(await read('/api/reports?from=2025-12-29&to=2026-01-05')).rawNetRevenue);
    assert.equal(span.tripDays.reduce((n,count)=>n+count,0),4);
    assert.equal(span.park.weeks.length,2);
    assert.equal(span.park.weeks.reduce((n,w)=>n+w.trips,0),4);
    assert.equal(span.park.weeks.reduce((n,w)=>n+w.rawNetRevenue,0),span.park.total.rawNetRevenue);
    const currentTime=new Date().toISOString();
    fixture.prepare("INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,starts_at,ends_at,distance_km,revenue_vat,status,unloaded_at) VALUES('fc-live',?,'Example & Co',?,?,?, ?,100,12200,'unloaded',?)")
      .run(vehicle.id,zone,zone,currentTime,currentTime,currentTime);
    const updated=await read('/api/revenue-forecast?details=1');
    assert.equal(updated.fact,f.fact+10000);
    const exported=await Zip.loadAsync((await request('/api/revenue-forecast.xlsx',cookie)).data);
    const xml=await exported.file('xl/worksheets/sheet1.xml').async('string');
    assert.match(xml,/Example &amp; Co/);
    for(const field of ['Категория','Отдел','Действие','Блокировка, ₽']) assert.ok(xml.includes(field));
    assert.ok(xml.includes('<v>'+updated.fact+'</v>'));
    fixture.prepare("UPDATE users SET role='logist',roles=json_array('logist') WHERE username=?").run(process.env.ADMIN_USERNAME);
    assert.equal((await request(coverage,cookie)).status,403);
    for(const url of ['/api/revenue-forecast.xlsx','/api/revenue-forecast?details=1'])
      assert.equal((await request(url,cookie)).status,403);
    fixture.close();
    await closeServer();
    process.exit(0);
  `],{cwd:new URL('../',import.meta.url),encoding:'utf8',timeout:20000,
    env:{...process.env,NODE_ENV:'test',DATABASE_PATH:join(dir,'test.db'),SYNC_WORKER_EMBEDDED:'false',
    ADMIN_USERNAME:'test-operator',ADMIN_PASSWORD:'Local-only-2026!',ADMIN_PASSWORD_FILE:''}});
  assert.equal(child.status,0,child.stderr.slice(-1400));
});

test('Прогноз · МСК, свободный парк, заявка → рейс → факт, отмена и повторный расчёт',async t=>{
  const {forecastMonth}=await import('../src/money.mjs');
  const db=openDatabase(':memory:',{username:'tester',password:'Test-password-2026!',fullName:'Тест'});
  t.after(()=>db.close());
  const v=db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const z=db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  db.prepare("UPDATE vehicles SET status='out'").run();
  db.prepare("UPDATE vehicles SET status='work',in_since=NULL WHERE id=?").run(v);
  const at=Date.parse('2026-12-01T22:00:00Z');
  const run=()=>forecastMonth(db,at,true);
  assert.equal(forecastMonth(db,Date.parse('2026-11-30T21:00:00Z')).pace,null);
  db.prepare(`INSERT INTO trips(id,vehicle_id,from_zone_id,to_zone_id,starts_at,ends_at,unloaded_at,status,revenue_vat,distance_km)
    VALUES('done',?,?,?,'2026-12-01 10:00:00','2026-11-30','2026-12-01 12:00:00','paid',12200,100)`).run(v,z,z);
  assert.equal(run().date,'2026-12-02');
  assert.equal(run().pace,310000);
  assert.ok(run().additional>0);
  db.prepare(`INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at)
    VALUES('blocked',?,'repair','2026-12-01 21:00:00','2026-12-31 21:00:00')`).run(v);
  assert.equal(run().additional,0);
  db.prepare(`INSERT INTO orders(id,customer_name,from_zone_id,to_zone_id,rate_vat,window_from,window_to,stage)
    VALUES('q','Тест',?,?,12200,'2026-12-03','2026-12-04',1)`).run(z,z);
  assert.equal(run().unassigned,10000);
  assert.equal(run().expected,7000);
  db.prepare(`INSERT INTO trips(id,order_id,vehicle_id,from_zone_id,to_zone_id,starts_at,ends_at,status,revenue_vat,distance_km)
    VALUES('t','q',?,?,?,'2026-12-03','2026-12-04','plan',12200,100)`).run(v,z,z);
  assert.equal(run().unassigned,0);
  assert.equal(run().booked,10000);
  assert.equal(run().expected,0,'ремонт перекрывает назначение');
  assert.equal(run().conflicts,1);
  assert.match(run().rows.find(r=>r.kind==='В работе').conflict,/Ремонт/);
  db.prepare("DELETE FROM vehicle_dispositions WHERE id='blocked'").run();
  assert.equal(run().expected,9000);
  db.prepare("INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at) VALUES('blocked',?,'repair','2026-12-01 21:00:00','2026-12-31 21:00:00')").run(v);
  db.prepare("UPDATE orders SET status='cancelled' WHERE id='q'").run();
  assert.equal(run().booked,0);
  db.prepare("UPDATE orders SET status='planned' WHERE id='q'").run();
  db.prepare("UPDATE trips SET revenue_vat=24400,status='unloaded',unloaded_at='2026-12-01 21:00:00' WHERE id='t'").run();
  const result=run();
  assert.equal(result.fact,30000);
  assert.equal(result.pace,310000);
  assert.equal(result.booked,0);
  assert.equal(result.forecast,30000);
  assert.deepEqual(run(),result);
});


test('Прогноз · задержки по плечу, цепочка и окно 31 декабря, факт имеет приоритет',async t=>{
  const {forecastMonth}=await import('../src/money.mjs');
  const {forecastBody}=await import('../public/assets/revenue-forecast.js');
  const db=openDatabase(':memory:',{username:'tester',password:'Test-password-2026!',fullName:'Тест'});
  t.after(()=>db.close());
  const v=db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const z=db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  db.prepare("UPDATE vehicles SET status='work',in_since=NULL,out_since=NULL WHERE id=?").run(v);
  const add=db.prepare(`INSERT INTO trips(id,vehicle_id,customer_name,from_zone_id,to_zone_id,starts_at,ends_at,
    unloaded_at,status,revenue_vat,distance_km,empty_km) VALUES(?,?,?,?,?,?,?,?,?,12200,100,?)`);
  for(let i=1;i<=5;i++){
    const d='2026-12-0'+i;
    add.run('h'+i,v,'Тест',z,z,d+' 08:00:00',d+' 10:00:00',d+(i===5?' 12:00:00':' 10:00:00'),'done',0);
  }
  add.run('a',v,'Тест',z,z,'2026-12-31 10:00:00','2026-12-31 14:00:00',null,'plan',0);
  add.run('b',v,'Иной',z,z,'2026-12-31 14:00:00','2026-12-31 14:30:00',null,'plan',50);
  const run=()=>forecastMonth(db,now,true);
  const f=run();
  assert.equal(f.monthRisk,2000);
  assert.ok(Math.abs(f.expected-7200)<1e-8);
  assert.equal(f.conflicts,1);
  assert.equal(f.carryOver,10000);
  assert.equal(f.daily.at(-1).expected,f.expected);
  assert.equal(f.daily.at(-1).short,true);
  const moved=f.rows.find(r=>r.kind==='Перенос');
  assert.equal(moved.eta,'2027-01-01');
  assert.equal(moved.shiftMinutes,90,'резерв транзита из калькуляции');
  assert.match(forecastBody(f),/18:00/);
  assert.deepEqual(run(),f);
  db.prepare("UPDATE trips SET status='unloaded',unloaded_at='2026-12-31 16:00:00' WHERE id='b'").run();
  const actual=forecastMonth(db,Date.parse('2026-12-31T17:00:00Z'),true);
  assert.equal(actual.fact,60000);
  assert.equal(actual.rows.filter(r=>r.kind==='Факт').length,6);
});


test('График · смена, ремонт на подаче, прогноз, история парка и явное отсутствие водителя',async t=>{
  const {forecastMonth}=await import('../src/money.mjs');
  const db=openDatabase(':memory:',{username:'tester',password:'Test-password-2026!',fullName:'Тест'});
  t.after(()=>db.close());
  const v=db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const z=db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  db.prepare("UPDATE vehicles SET status='work',in_since=NULL,out_since=NULL WHERE id=?").run(v);
  db.prepare(`INSERT INTO trips(id,vehicle_id,from_zone_id,to_zone_id,starts_at,ends_at,status,revenue_vat,distance_km,empty_km)
    VALUES('trip',?,?,?,'2026-12-22 12:00:00','2026-12-23 13:00:00','plan',12200,100,100)`).run(v,z,z);
  const run=()=>forecastMonth(db,now,true);
  db.prepare(`INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at)
    VALUES('slot',?,'shift','2026-12-22 10:00:00','2026-12-22 11:00:00')`).run(v);
  const shift=run();
  assert.equal(shift.expected,9000);
  assert.equal(shift.rows[0].conflictType,'План');
  assert.match(shift.rows[0].conflict,/Смена на порожнем подходе/);
  db.prepare("UPDATE vehicle_dispositions SET kind='repair'").run();
  assert.equal(run().expected,0);
  assert.equal(run().blockedExpected,9000);
  db.prepare("INSERT OR REPLACE INTO app_meta(key,value) VALUES('speed_norms',?)").run(JSON.stringify({live:{vroad:120}}));
  assert.equal(run().conflicts,0);
  db.prepare("INSERT INTO driver_assignments(id,vehicle_id,driver_id,starts_at,ends_at) VALUES('gap',?,NULL,'2026-12-23','2026-12-24')").run(v);
  assert.equal(run().expected,0);
  db.prepare("DELETE FROM driver_assignments WHERE id='gap'").run();
  db.prepare("UPDATE vehicle_dispositions SET starts_at='2026-12-23 14:00:00',ends_at='2026-12-24 01:00:00'").run();
  db.prepare("INSERT INTO trip_stops(id,trip_id,seq,kind,driver_eta) VALUES('d','trip',2,'D','2026-12-23 16:00:00')").run();
  const predicted=run();
  assert.equal(predicted.expected,9000);
  assert.equal(predicted.conflictGroups['Прогноз'].count,1);
  assert.equal(predicted.blockedExpected,0);
  assert.equal(predicted.rows[0].team,'Эксплуатация');
});

test('График · отметка GPS следующей погрузки останавливает перенос, не создавая выручку',async t=>{
  const {forecastMonth}=await import('../src/money.mjs');
  const db=openDatabase(':memory:',{username:'tester',password:'Test-password-2026!',fullName:'Тест'});
  t.after(()=>db.close());
  const v=db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const z=db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  db.prepare("UPDATE vehicles SET status='work',in_since=NULL,out_since=NULL WHERE id=?").run(v);
  const trip=db.prepare(`INSERT INTO trips(id,vehicle_id,from_zone_id,to_zone_id,starts_at,ends_at,status,revenue_vat,distance_km)
    VALUES(?,?,?,?,?,?,'run',12200,100)`);
  trip.run('old',v,z,z,'2026-12-13','2026-12-15');
  trip.run('next',v,z,z,'2026-12-16 12:00:00','2026-12-18');
  const run=()=>forecastMonth(db,now,true);
  assert.equal(run().rows[1].shiftMinutes,540);
  db.prepare("INSERT INTO trip_stops(id,trip_id,kind,seq,actual_arrival,auto_source) VALUES('p','next','P',1,'2026-12-16 13:00:00','gps')").run();
  const f=run();
  assert.equal(f.rows[1].conflictType,'Оформление');
  assert.equal(f.rows[1].shiftMinutes,0);
  assert.equal(f.fact,0);
  assert.equal(f.expected,9500);
  assert.equal(f.overdue,10000);
  assert.equal(f.conflictExpected,9500);
  db.prepare("UPDATE trips SET status='unloaded',unloaded_at='2026-12-16 12:30:00' WHERE id='old'").run();
  assert.equal(run().conflicts,0);
  db.prepare("UPDATE trips SET unloaded_at='2026-12-16 13:30:00' WHERE id='old'").run();
  assert.equal(run().rows[1].conflictType,'Подтверждено');
  db.prepare("DELETE FROM trip_stops WHERE id='p'").run();
  assert.equal(run().rows[1].shiftMinutes,0);
  assert.equal(run().fact,10000);
});


test('Сутки МСК · одна выгрузка в одном дне, сумма столбцов, карточки и сводка', async t=>{
  const {forecastMonth}=await import('../src/money.mjs');
  const {dailyCard,monthSpark,dashboardMetrics}=await import('../public/assets/dashboard.js');
  const db=openDatabase(':memory:',{username:'tester',password:'Test-password-2026!',fullName:'Тест'});
  t.after(()=>db.close());
  const ids=db.prepare('SELECT id FROM vehicles LIMIT 6').all();
  const z=db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  const at=Date.parse('2026-12-22T05:00:00Z');
  const insert=db.prepare(`INSERT INTO trips(id,vehicle_id,from_zone_id,to_zone_id,starts_at,ends_at,unloaded_at,status,revenue_vat,distance_km)
    VALUES(?,?,?,?,'2026-12-20',?,?,?,12200,100)`);
  const add=(i,end,actual)=>insert.run('id'+i,ids[i].id,z,z,'2026-12-'+end,actual?'2026-12-'+actual:null,actual?'done':'run');
  add(0,'22 03:00:00','21 20:59:59');
  add(1,'21 04:00:00','21 21:00:00');
  add(2,'21 17:00:00');
  add(3,'22 01:00:00');
  add(4,'22 13:00:00');
  add(5,'22 02:00:00');
  db.prepare("UPDATE trips SET arrived_at='2026-12-22 04:30:00' WHERE id='id2'").run();
  db.prepare("INSERT INTO trip_stops(id,trip_id,kind,seq,driver_eta) VALUES('stop','id3','D',1,'2026-12-22 21:30:00')").run();
  db.prepare("INSERT INTO dispatch_assignments(trip_id,name) VALUES('id2','Дежурный')").run();
  const f=forecastMonth(db,at,true),today=f.daily[21];
  assert.equal(f.daily[20].done,10000);
  assert.equal(today.done,10000);
  assert.equal(today.openNet,10000);
  assert.equal(today.lateCount,2);
  assert.equal(today.lateExpected,9800);
  assert.equal(today.potential,40000);
  assert.equal(today.forecast,29300+today.extra);
  assert.equal(f.daily[22].lateExpected,9500);
  assert.equal(f.rows.find(r=>r.order==='id2').dispatcher,'Дежурный');
  assert.equal(f.rows.find(r=>r.order==='id5').expected,0);
  assert.equal(f.rows.length,6);
  assert.equal(f.daily.reduce((sum,d)=>sum+d.forecast,0),f.forecast);
  const dashboard=dashboardMetrics({settings:{calculation:{}},trips:[],orders:[],vehicles:[],dispositions:[],revenueForecast:f},at);
  const summary=buildPeriod(db,{from:'2026-12-01',to:'2026-12-21',base:'prev',now:at});
  assert.deepEqual(dashboard.days.today.server,summary.forecast.daily[21]);
  const html=dailyCard(today,'Сегодня');
  assert.match(html,/data-fc-date="2026-12-22" data-fc-kind="Просрочено"/);
  assert.match(html,/На контроле · 2/);
  const svg=monthSpark(dashboard);
  assert.doesNotMatch(svg,/NaN|undefined/);
  assert.match(svg,/2026-12-22 · Просрочено/);
  db.prepare("UPDATE trips SET status='done',unloaded_at='2026-12-22 04:55:00' WHERE id='id2'").run();
  const next=forecastMonth(db,at,true);
  assert.equal(next.daily[21].done,20000);
  assert.equal(next.daily[21].lateExpected,0);
  assert.equal(next.daily[21].potential,today.potential);
  assert.equal(next.rows.length,f.rows.length);
  db.prepare("UPDATE trip_stops SET driver_eta='2026-12-31 22:30:00' WHERE id='stop'").run();
  const jan=forecastMonth(db,at,true);
  assert.equal(jan.carryOver,10000);
  assert.equal(jan.daily[22].lateNet,0);
});

test('Просрочка · GPS, давность позиции и переход по времени водителя',async t=>{
  const {forecastMonth}=await import('../src/money.mjs');
  const db=openDatabase(':memory:',{username:'tester',password:'Test-password-2026!',fullName:'Тест'});
  t.after(()=>db.close());
  const v=db.prepare('SELECT id FROM vehicles LIMIT 1').get().id;
  const z=db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  db.prepare("INSERT INTO addresses(id,name,latitude,longitude) VALUES('adr','Склад',55,37)").run();
  db.prepare("INSERT INTO orders(id,customer_name,from_zone_id,to_zone_id,rate_vat,window_from,window_to,stage,to_address_id) VALUES('a','Тест',?,?,12200,'2026-12-20','2026-12-21',2,'adr')").run(z,z);
  db.prepare("INSERT INTO trips(id,order_id,vehicle_id,from_zone_id,to_zone_id,starts_at,ends_at,status,revenue_vat,distance_km) VALUES('b','a',?,?,?,'2026-12-20','2026-12-21','run',12200,100)").run(v,z,z);
  const at=Date.parse('2026-12-22T05:00:00Z');
  db.prepare("INSERT INTO vehicle_positions(vehicle_id,latitude,longitude,fixed_at) VALUES(?,55,37.1,'2026-12-22 04:52:00')").run(v);
  const f=forecastMonth(db,at,true);
  assert.equal(f.rows.length,1);
  assert.equal(f.rows[0].reason,'Позиция Pilot');
  assert.equal(f.overdueExpected,9500);
  assert.equal(forecastMonth(db,at+16*60000).overdueExpected,0);
});
