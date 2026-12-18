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
    import {server,closeServer} from './src/server.mjs';
    import {Readable} from 'node:stream';
    import {EventEmitter} from 'node:events';
    import assert from 'node:assert/strict';
    async function request(url,cookie='',body){
      const req=Object.assign(Readable.from(body?[Buffer.from(body)]:[]),{method:body?'POST':'GET',url,
        headers:{host:'localhost',cookie,'content-type':'application/json'},socket:{remoteAddress:'127.0.0.1'}});
      return new Promise(resolve=>{
        const res=Object.assign(new EventEmitter(),{headers:{},setHeader(k,v){this.headers[k]=v;},write(){},
          writeHead(status,headers){this.statusCode=status;Object.assign(this.headers,headers);},
          end(data){this.emit('finish');resolve({status:this.statusCode,headers:this.headers,data});}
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
    fixture.prepare("UPDATE users SET role='logist',roles=json_array('logist') WHERE username=?").run(process.env.ADMIN_USERNAME);
    assert.equal((await request(coverage,cookie)).status,403);
    fixture.close();
    await closeServer();
    process.exit(0);
  `],{cwd:new URL('../',import.meta.url),encoding:'utf8',timeout:20000,
    env:{...process.env,NODE_ENV:'test',DATABASE_PATH:join(dir,'test.db'),SYNC_WORKER_EMBEDDED:'false',
    ADMIN_USERNAME:'test-operator',ADMIN_PASSWORD:'Local-only-2026!',ADMIN_PASSWORD_FILE:''}});
  assert.equal(child.status,0,child.stderr.slice(-1400));
});
