import test from 'node:test';
import assert from 'node:assert/strict';
import Zip from 'jszip';
import {openDatabase} from '../src/db.mjs';
import {vehicleEconomics,economicsPeriod,economicsExcel} from '../src/vehicle-economics.mjs';
import {previewDays,attachPreview} from '../src/mileage-preview.mjs';

function run(options={}){
  const first={id:'a',vehicle_id:'V',starts_at:'2026-11-29T01:00Z',unloaded_at:'2026-11-29T21:00Z',status:'done',to_address_id:'a'};
  const last={id:'b',vehicle_id:'V',starts_at:'2026-11-30T21:00Z',unloaded_at:'2026-12-01T04:00Z',status:'paid',
    empty_km:options.feed||0,from_address_id:'b',...options.last};
  const details=[{day:'2026-11-30',km:null,trips:[],quality:'missing',...options.day},
    {day:'2026-12-01',km:800,trips:['b'],quality:'estimated',source:'координаты'}];
  const addresses=[{id:'a',latitude:55,longitude:40},{id:'b',latitude:55,longitude:45}];
  const result=previewDays([{vehicleId:'V',details}],[last,first],options.states||[],addresses);
  assert.equal(details[0].adjustments,undefined);
  return [...result.get('V').values()];
}
test('Переход в декабрь: расчётное движение отдельно от исходного пробега',()=>{
  const [day,dec]=run();
  assert.equal(day.adjustments.length,1);
  assert.equal(day.adjustments[0].kind,'Координаты');
  assert.equal(dec.adjustments.length,0);
  const row={id:'V',km:0,revenue:40000,missing:1,days:[{day:day.day,km:null}]};
  const total={...row,aggregate:true};
  attachPreview([row],total,new Map([['V',new Map([[day.day,day]])]]),61);
  assert.equal(row.preview.filled,1);
  assert.equal(total.preview.missing,0);
  assert.equal(total.preview.withoutGeo,40000);
  assert.ok(total.preview.profit<40000);
  assert.equal(row.days[0].km,null);
});
const transfer={vehicle_id:'V',kind:'transfer',empty_km:390,address_id:'b',
  starts_at:'2026-11-29T21:00Z',departed_at:'2026-11-29T21:00Z',arrived_at:'2026-11-30T21:00Z'};
test('Подача и перегон совпали: перенос между месяцами не увеличивает пробег',()=>{
  const [a,b]=run({feed:390,states:[transfer]});
  assert.equal(a.adjustments[0].km,390);
  assert.equal(b.adjustments[0].km,-390);
  for(const opts of [{day:{km:0,quality:'measured'}},{day:{km:55,quality:'legacy'}},
    {states:[{...transfer,kind:'repair'}]},{states:[transfer,transfer]},
    {states:[{...transfer,departed_at:transfer.arrived_at}]},{last:{status:'run'}},{last:{unloaded_at:null}}]){
    assert.equal(run(opts)[0].adjustments.length,0);
  }
});
test('Предпросмотр из SQLite доступен отдельно, сохраняет базу и добавляет листы Excel',async t=>{
  const db=openDatabase(':memory:',{username:'example',password:'Example-test-456!',fullName:'Test'});
  t.after(()=>db.close());
  const period=economicsPeriod('2026-11-01','2026-11-30','2026-12-28');
  db.prepare("INSERT INTO vehicles(id,plate,type_id) SELECT 'unit','unit',id FROM vehicle_types LIMIT 1").run();
  const writes=()=>db.prepare('SELECT total_changes() n').get().n;
  const before=writes(),original=vehicleEconomics(db,period),report=vehicleEconomics(db,period,{preview:true});
  assert.equal(writes(),before);
  assert.equal(original.total.preview,undefined);
  assert.equal(report.fleet.profit,report.total.preview.profit);
  assert.equal(report.fleet.confirmed,null);
  assert.equal(report.fleet.margin,null);
  assert.equal(report.fleet.perKm,null);
  assert.equal(original.total.profit,report.total.profit);
  assert.equal(report.rows.find(x=>x.id==='unit').preview.profit,null);
  assert.equal(report.total.preview.missing,original.total.missing);
  const zip=await Zip.loadAsync(await economicsExcel(report));
  assert.match(await zip.file('xl/worksheets/sheet4.xml').async('string'),/Км после/);
  assert.match(await zip.file('xl/worksheets/sheet5.xml').async('string'),/Нет подтверждённого участка/);
});

test('Режим сравнения открывается отдельно, поиск и Excel сохраняют режим',async t=>{
  const {economicsDialog}=await import('../public/assets/vehicle-economics.js');
  t.mock.method(Date,'now',()=>Date.parse('2026-12-28T12:00Z'));
  const controls={},paths=[];
  const data={plate:'А001АА',km:10,missing:1,perKm:{},preview:{km:15,delta:5,missing:0,profit:85}};
  const dialog={showModal(html){
    dialog.html=html;
    for(const id of html.matchAll(/id="(\w+)"/g)) controls[id[1]]={isConnected:true,value:''};
    if(html.includes('id="econResults"')) controls.econResults={
      replaceChildren(){dialog.html='';},
      set innerHTML(content){dialog.showModal(content);}
    };
    if(html.includes('id="econMode"')) controls.econMode.value=html.includes('value="preview" selected')?'preview':'summary';
  }};
  globalThis.document={createElement:()=>({get innerHTML(){return this.textContent;}}),getElementById:id=>controls[id]};
  t.after(()=>delete globalThis.document);
  t.mock.method(globalThis,'fetch',async path=>{
    paths.push(path);
    const q=new URL(path,'https://example.test').searchParams;
    return Response.json({from:q.get('from'),to:q.get('to'),rate:61,rows:[data],total:data,fleet:{vehicles:1},
      unknown:{docs:[]},metrics:{},comparisonLabels:['Км до','Км после']});
  });
  await economicsDialog(dialog,'2026-11-01','2026-11-30');
  await controls.econPreview.onclick();
  assert.match(paths[1],/preview=1/);
  assert.match(dialog.html,/excel=1.*preview=1/);
  assert.match(controls.econGrid.innerHTML,/Км после/);
  controls.econSearch.value='999';
  controls.econSearch.oninput();
  assert.match(controls.econGrid.innerHTML,/Нет совпадений/);
  await controls.econPreview.onclick();
  assert.doesNotMatch(paths[2],/preview/);
  assert.match(dialog.html,/Весь парк · 1 ТС/);
  assert.match(dialog.html,/Операционная прибыль/);
  controls.econTo.value='2026-11-01';
  controls.econTo.oninput();
  assert.equal(dialog.html,'');
  await controls.econRefresh.onclick();
  assert.match(dialog.html,/from=2026-11-01.*to=2026-11-01.*excel=1/);
  controls.econTo.value='2026-10-31';
  await controls.econRefresh.onclick();
  assert.equal(paths.length,4);
  assert.match(controls.economicsWait.textContent,/порядок дат/);
  controls.econTo.value='2026-11-07';
  let release;
  t.mock.method(globalThis,'fetch',()=>new Promise(resolve=>{release=resolve;}));
  const pending=controls.econRefresh.onclick();
  controls.econTo.value='';
  controls.econTo.oninput();
  release(Response.json({}));
  await pending;
  assert.equal(controls.economicsWait.textContent,'');
  await controls.econRefresh.onclick();
  assert.equal(dialog.html,'');
});

test('Стоянка: один полный интервал МСК, без подмены пропусков нулём',async()=>{
  const {parkingEvidence}=await import('../src/parking-review.mjs');
  const ts=Date.parse('2026-11-01T00:00:00+03:00')/1000,te=ts+86400;
  const check=(...stops)=>parkingEvidence({data:{stops}},'123',ts).status;
  assert.equal(check({ts,te}),'full');
  assert.equal(check({ts,te:te-1},{ts:te-1,te}),'partial');
  assert.equal(check({ts,te,duration:200}),'none');
  assert.equal(check(),'none');
  assert.equal(check({ts,te,imei:'456'}),'none');
  assert.equal(parkingEvidence(null,'123',ts).status,'unavailable');
  assert.equal(parkingEvidence({parkings:[{ts:ts-60,te:te+60}]},'123',ts).status,'full');
});

test('Сверка запрашивает только привязанные дни, без записи в базу и выдачи IMEI',async t=>{
  const {parkingReview}=await import('../src/parking-review.mjs');
  const db=openDatabase(':memory:',{username:'example',password:'Example-test-456!',fullName:'Test'});
  t.after(()=>db.close());
  db.prepare("INSERT INTO vehicles(id,plate,type_id) SELECT 'park','park',id FROM vehicle_types LIMIT 1").run();
  const start=Date.parse('2026-11-02T00:00:00+03:00')/1000;
  db.prepare("INSERT INTO pilot_bindings(vehicle_id,imei,since) VALUES('park','12345',?)").run(start);
  const changes=()=>db.prepare('SELECT total_changes() n').get().n;
  const before=changes();
  const result=await parkingReview(db,async path=>{
    assert.equal(path,'/api/v3/vehicles/track/stops?imei=12345&ts='+start+'&te='+(start+86400));
    return {data:{parkings:[{ts:start,te:start+86400}]}};
  },'park',{from:'2026-11-01',until:'2026-11-03'});
  assert.deepEqual(result.days.map(x=>x.status),['unbound','full']);
  assert.ok(!JSON.stringify(result).includes('12345'));
  assert.equal(changes(),before);
});
