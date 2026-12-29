import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../src/db.mjs';
import {attendanceEffective} from '../src/planner-service.mjs';
import {plImport,plUndo,plRights,plView,plReview} from '../src/pl.mjs';
import {mapped} from '../public/assets/pl-excel.js';

const now='2026-12-21T13:00:00.000Z';
const row={number:'T1',driver:'Вымышленный Первый Тестович',truck:'А101АА00',trailer:'АА1111 00',
  start:'17.12.2026 9:00:00',end:'17.12.2026 10:00:00',km0:100,km1:200};
const open={...row,number:'T2',start:'17.12.2026 11:00:00',end:'17.01.2027 11:00:00',km0:200,km1:0};
const files=rows=>[{mixed:true,name:'fake.xls',hash:'a'.repeat(64),rows}];
function setup(t){
  const db=openDatabase(':memory:',{username:'example',password:'Example-test-456!',fullName:'Test'});
  t.after(()=>db.close());
  const actor=db.prepare('SELECT id FROM users LIMIT 1').get().id;
  const [v,w]=db.prepare('SELECT id FROM vehicles LIMIT 2').all();
  db.prepare('UPDATE vehicles SET plate=?,trailer_plate=? WHERE id=?').run(row.truck,row.trailer,v.id);
  db.exec("INSERT INTO trailers(plate) VALUES ('АА111100'),('АА222200');INSERT INTO drivers(id,full_name) VALUES ('d1','Вымышленный Первый Тестович'),('d2','Вымышленный Второй Тестович')");
  const preview=rows=>plImport(db,{action:'preview',files:files(rows)},actor,now);
  const apply=rows=>plImport(db,{action:'apply',files:files(rows),token:preview(rows).token},actor,now);
  const view=()=>plView(db,{upload:true},now);
  return {db,v,w,actor,preview,apply,view};
}
test('Права на импорт и проверку разделены',()=>{
  const rights=id=>plRights({sets:[id],views:['resource']},true,false);
  assert.equal(rights('log_ctrl').read,false);
  assert.equal(rights('drv_acc').upload,true);
  assert.equal(rights('drv_acc').undo,false);
  assert.equal(rights('drv_column').upload,false);
  assert.equal(rights('drv_column').review,true);
  assert.equal(rights('drv_head').undo,true);
});
test('Заголовки общего файла и нулевой спидометр',()=>{
  const f=mapped({rows:[['ТС','Прицеп','Дата','Дата выезда','Дата возвращения','Водитель','Номер','Спидометр выезда','Спидометр возвращения'],['a','b','c','d','e','f','g',120,0]]});
  assert.equal(f.rows[0].km1,0);assert.equal(f.rows[0].km0,120);
});
test('Смешанный отчёт, техпереоткрытие, повтор и отмена',t=>{
  const {db,actor,preview,apply,view}=setup(t);
  const rows=[open,row];
  assert.deepEqual(preview(rows).files.map(f=>f.count),[1,1]);
  assert.equal(view().rows.length,0);
  assert.equal(apply(rows).changes.length,2);
  const first=view();
  assert.equal(first.rows[1].continued,row.number);
  assert.equal(first.rows[0].until,first.rows[1].start);
  assert.equal(first.rows[1].end,null);
  assert.equal(first.reminder,'');
  assert.equal(apply(rows).changes.length,0);
  assert.equal(view().batches[0].files[0].fresh,false);
  plUndo(db,first.batches[0].id,actor,now);
  assert.equal(view().rows.length,0);
});
test('Пересменка даёт две явки, старый отчёт не открывает закрытый ПЛ',t=>{
  const {db,apply,view}=setup(t);
  apply([row,{...open,driver:'Вымышленный Второй Тестович'}]);
  const fact=attendanceEffective(db,'2026-12-17').filter(r=>r.auto?.startsWith('ПЛ'));
  assert.equal(fact.length,2);
  assert.equal(apply([{...open,number:row.number}]).changes.length,0);
  assert.ok(view().rows[0].end);
});
test('Смена прицепа только при свободном новом прицепе, отмена и решение НАКа',t=>{
  const {db,actor,apply,view,v,w}=setup(t);
  const changed={...open,trailer:'АА222200'};
  const plate=()=>db.prepare('SELECT trailer_plate FROM vehicles WHERE id=?').get(v.id).trailer_plate;
  assert.equal(apply([changed]).pairs.length,1);
  assert.equal(plate(),changed.trailer);
  plUndo(db,view().batches[0].id,actor,now);
  assert.equal(plate().replaceAll(' ',''),'АА111100');
  db.prepare('UPDATE vehicles SET trailer_plate=? WHERE id=?').run(changed.trailer,w.id);
  assert.equal(apply([changed]).pairs.length,0);
  const d=view().rows[0];
  assert.ok(d.issues.some(x=>x.includes('занят')));
  plReview(db,d.id,'На проверке',actor);
  assert.ok(view().rows[0].note);
});
test('Неопределённые показания, устаревший предпросмотр и закрытый период',t=>{
  const {db,actor,apply,preview}=setup(t);
  assert.throws(()=>preview([{...open,km1:''}]),/спидометр/);
  assert.throws(()=>preview([{...open,km1:250}]),/будущем/);
  const token=preview([row]).token;
  apply([open]);
  assert.throws(()=>plImport(db,{files:files([row]),token,action:'apply'},actor,now),/изменились/);
  db.exec("INSERT INTO period_snapshots(id,period_start,period_end,label,metrics_json) VALUES('t','2026-12-01','2027-01-01','Декабрь','{}')");
  assert.throws(()=>preview([row]),/период закрыт/);
});

test('При совпавших показаниях пересечение смен не склеивается, пустой прицеп сохраняет сцепку',t=>{
  const {db,v,apply,view}=setup(t);
  const old=db.prepare('SELECT trailer_plate FROM vehicles WHERE id=?').get(v.id).trailer_plate;
  apply([row,{...open,start:'17.12.2026 9:35:00',driver:'Вымышленный Второй Тестович',trailer:''}]);
  assert.ok(view().rows.every(r=>!r.continued&&r.issues.some(x=>x.includes('Пересечение по ТС'))));
  assert.equal(db.prepare('SELECT trailer_plate FROM vehicles WHERE id=?').get(v.id).trailer_plate,old);
});
test('Раздельные выгрузки, закрытие, повтор и явка в день возврата по Москве',t=>{
  const {db,actor,view}=setup(t);
  function load(r,closed){
    const files=[{name:'file.xls',closed,rows:[r],hash:'b'.repeat(64)}];
    const {token}=plImport(db,{files,action:'preview'},actor,now);
    return plImport(db,{files,action:'apply',token},actor,now);
  }
  load({...open,km1:''},false);
  load({...open,end:'18.12.2026 00:01:00',km1:300},true);
  assert.equal(load({...open,km1:''},false).changes.length,0);
  assert.ok(view().rows[0].plan);
  assert.equal(view().rows[0].end,'2026-12-17T21:01:00.000Z');
  assert.equal(attendanceEffective(db,'2026-12-18').find(d=>d.driver_id==='d1').status,'present');
});
test('Открытый ПЛ при ремонте не изменяет ремонт, повтор отчёта не снимает напоминание',t=>{
  const {db,v,apply,view}=setup(t);
  db.prepare("INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at) VALUES('disp',?,'repair','2026-12-18T00:00:00Z','2026-12-19T00:00:00Z')").run(v.id);
  apply([open]);apply([open]);
  assert.ok(!view().rows[0].issues.some(s=>s.includes('ремонт')));
  assert.equal(db.prepare('SELECT kind FROM vehicle_dispositions WHERE id=?').get('disp').kind,'repair');
  assert.ok(plView(db,{upload:true},'2026-12-21T16:50:00.000Z').reminder);
  assert.ok(plView(db,{upload:true},'2026-12-22T05:05:00.000Z').reminder);
});

import {plConfirmChain} from '../src/pl.mjs';

function chainSetup(t,cycle=false){
  const env=setup(t),{db,v,w,actor,view}=env;
  db.prepare("UPDATE vehicles SET plate='А102АА00',trailer_plate='АА222200' WHERE id=?").run(w.id);
  db.exec("INSERT INTO trailers(plate) VALUES ('АА333300')");
  const rows=[{...open,number:'T3',truck:'А102АА00',driver:'Вымышленный Второй Тестович',trailer:'АА111100'},
    {...open,trailer:cycle?'АА222200':'АА333300'}];
  const get=()=>[v,w].map(x=>db.prepare('SELECT trailer_plate FROM vehicles WHERE id=?').get(x.id).trailer_plate.replaceAll(' ',''));
  const approve=(id=view().chains[0].id)=>plConfirmChain(db,id,actor,{review:true},now);
  return {...env,rows,get,approve};
}
for(const cycle of [false,true])test(cycle?'Замкнутый обмен, повтор подтверждения и отмена':'Цепочка не разрывается при загрузке, повторе и отмене',t=>{
  const {db,rows,view,apply,approve,get,actor,preview}=chainSetup(t,cycle);
  const old=get(),x=preview(rows);
  assert.equal(x.chains.length,1);assert.equal(x.pairs.length,0);
  assert.equal(preview([...rows].reverse()).chains[0].id,x.chains[0].id);
  apply(rows);assert.deepEqual(get(),old);
  assert.equal(apply(rows).pairs.length,0);
  const plan=view().chains[0];
  assert.equal(plan.cycle,cycle);assert.deepEqual(plan.blockers,[]);
  assert.throws(()=>plConfirmChain(db,plan.id,actor,{review:false},now),/НАК/);
  const id=approve(plan.id);
  assert.deepEqual(get(),[cycle?'АА222200':'АА333300','АА111100']);
  assert.equal(view().chains.length,0);
  assert.throws(()=>approve(plan.id),/изменился/);
  plUndo(db,id,actor,now);assert.deepEqual(get(),old);
});
test('Отказ в последнем звене откатывает и сцепки, и журнал',t=>{
  const {db,apply,rows,approve,get,view}=chainSetup(t);
  apply(rows);
  const state=get(),count=()=>db.prepare('SELECT count(*) n FROM trailer_moves').get().n,before=count();
  const id=view().chains[0].id;
  db.exec("CREATE TRIGGER stop_chain BEFORE UPDATE OF trailer_plate ON vehicles WHEN OLD.plate='А102АА00' BEGIN SELECT RAISE(ABORT,'test failure'); END");
  assert.throws(()=>approve(id),/test failure/);
  assert.deepEqual(get(),state);assert.equal(count(),before);assert.equal(view().batches.length,1);
});
test('Устаревшее предложение и чужой прицеп без заменяющего ПЛ защищены',t=>{
  const {db,rows,apply,view,approve,w}=chainSetup(t);
  apply([rows[0]]);
  assert.ok(view().chains[0].blockers.length);assert.throws(()=>approve(),/заблокирована/);
  apply([rows[1]]);
  const id=view().chains[0].id;
  db.prepare("UPDATE vehicles SET trailer_plate='' WHERE id=?").run(w.id);
  assert.throws(()=>approve(id),/изменился/);
});
test('Два претендента на один свободный прицеп не получают перецепку',t=>{
  const {rows,apply,view,approve,get}=chainSetup(t);
  const old=get();rows[0].trailer=rows[1].trailer;
  assert.equal(apply(rows).pairs.length,0);
  assert.ok(view().chains[0].blockers.length);
  assert.throws(()=>approve(),/заблокирована/);assert.deepEqual(get(),old);
});

test('Четыре тягача, закрытый ПЛ и независимая перецепка из одного файла',t=>{
  const {db,v,w,rows,view,apply,approve,actor}=chainSetup(t);
  const extra=[];
  for(const n of [3,4,5]){
    const truck='А10'+n+'АА00',driver='Вымышленный Номер '+n;
    db.prepare('INSERT INTO drivers(id,full_name) VALUES(?,?)').run('demo'+n,driver);
    db.prepare('INSERT INTO trailers(plate) VALUES(?)').run('АА'+n+'55500');
    db.prepare("UPDATE vehicles SET plate=?,trailer_plate=? WHERE id=(SELECT id FROM vehicles WHERE id NOT IN (?,?) AND plate NOT LIKE 'А10%АА00' AND status<>'out' LIMIT 1)")
      .run(truck,n===5?'':'АА'+n+'55500',v.id,w.id);
    extra.push({...open,number:'T'+(n+1),driver,truck,trailer:n===3?'АА222200':n===4?'АА355500':'АА555500'});
  }
  const input=[extra[1],row,extra[2],rows[0],extra[0],rows[1]];
  const imported=apply(input);
  assert.equal(imported.pairs.length,1);
  assert.equal(imported.pairs[0].plate,'АА555500');
  const current=view().chains;
  assert.equal(current.length,1);
  assert.deepEqual(current[0].steps.map(s=>s.truck),[row.truck,rows[0].truck,extra[0].truck,extra[1].truck]);
  const id=approve();
  assert.equal(view().chains.length,0);
  assert.equal(apply(input).changes.length,0);
  plUndo(db,id,actor,now);
  assert.equal(view().chains.length,1);
  assert.equal(db.prepare('SELECT trailer_plate FROM vehicles WHERE plate=?').get(extra[2].truck).trailer_plate,'АА555500');
});
test('Перецепка после выезда и закрытие периода блокируют подтверждение',t=>{
  const {db,v,rows,apply,view,approve}=chainSetup(t);
  apply(rows);
  db.prepare("INSERT INTO trailer_moves(id,trailer_plate,from_vehicle_id,moved_at,applied_at) VALUES('test','АА111100',?,'2026-12-19 10:00:00','2026-12-19 10:00:00')").run(v.id);
  assert.ok(view().chains[0].blockers.some(x=>x.includes('позднее')));
  assert.throws(()=>approve(),/заблокирована/);
  db.exec("INSERT INTO period_snapshots(id,period_start,period_end,label,metrics_json) VALUES('t','2026-12-01','2027-01-01','Декабрь','{}')");
  assert.ok(view().chains[0].blockers.some(x=>x.includes('Период закрыт')));
  assert.throws(()=>approve(),/заблокирована/);
});

import {registry} from '../src/fleet.mjs';
import {vehicleReview} from '../src/pl.mjs';
import {resourceSnapshot,resourceCoverage} from '../src/planner-service.mjs';

test('Обзор: пересекающиеся причины видны, но фонд часов один',t=>{
  const {db,v}=setup(t);
  const add=db.prepare("INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at) VALUES(?,?,?,'2026-12-20T21:00:00Z','2026-12-21T21:00:00Z')");
  for(const kind of ['repair','no_driver'])add.run(kind,v.id,kind);
  const item=at=>resourceSnapshot(db,Date.parse(at)).fleet.find(x=>x.id===v.id);
  assert.equal(item(now).kind,'repair');
  assert.equal(item(now).events.length,2);
  assert.equal(item('2026-12-21T21:00:00Z').events.length,0);
  const r=resourceCoverage(db,'2020-12-21','2020-12-22');
  for(const k of ['ktg','kvl','kip','coverage','work','fund','tech','line'])assert.ok(k in r);
});
test('Карточка: комментарий, свободный прицеп и проверка версии',t=>{
  const {db,v,actor}=setup(t);
  const edit={vehicleId:v.id,action:'pair',plate:'АА222200',holderId:null,revision:registry(db).revision};
  vehicleReview(db,{vehicleId:v.id,action:'comment',note:'Проверено'},actor);
  assert.equal(db.prepare('SELECT note FROM pl_vehicle_notes WHERE vehicle_id=?').get(v.id).note,'Проверено');
  vehicleReview(db,edit,actor);
  assert.equal(registry(db).trucks.find(x=>x.id===v.id).trailer_plate,edit.plate);
  assert.throws(()=>vehicleReview(db,edit,actor),/изменился/);
});
test('Карточка: занятый прицеп нельзя забрать без явного согласования',t=>{
  const {db,v,w,actor}=setup(t);
  db.prepare("UPDATE vehicles SET trailer_plate='АА222200' WHERE id=?").run(w.id);
  const edit={action:'pair',vehicleId:v.id,plate:'АА222200',mode:'swap',revision:registry(db).revision};
  assert.throws(()=>vehicleReview(db,edit,actor),/владельца/);
  edit.holderId=w.id;
  assert.throws(()=>vehicleReview(db,edit,actor),/причину/);
  vehicleReview(db,{...edit,note:'Проверено'},actor);
  assert.equal(registry(db).trucks.find(x=>x.id===w.id).trailer_plate,'АА111100');
});
test('Карточка: чужой открытый ПЛ блокирует ручной обмен',t=>{
  const {db,v,w,actor,apply}=setup(t);
  apply([open]);
  const edit={action:'pair',vehicleId:w.id,plate:row.trailer,mode:'take',holderId:v.id,note:'Проверено',revision:registry(db).revision};
  assert.throws(()=>vehicleReview(db,edit,actor),/ПЛ/);
  assert.equal(registry(db).revision,edit.revision);
});

import {attendanceTimesheet} from '../src/planner-service.mjs';

const decCode=(db,day=17)=>attendanceTimesheet(db,'2026-12-'+day,'2026-12-'+(day+1))
  .rows.find(r=>r.driverId==='d1').days['2026-12-'+day];
function handDay(db,day,reason){
  db.prepare("INSERT INTO driver_attendance(id,driver_id,day,status,reason,note) VALUES(?,'d1',?,'absent',?,'исходное примечание')")
    .run('hand'+day,'2026-12-'+day,reason);
}
const returned={...row,start:'16.12.2026 18:00:00'};
test('ПЛ даёт РВ при ручном выходном и отпуске, отмена сохраняет исходные отметки',t=>{
  const {db,apply,actor,view}=setup(t);
  handDay(db,16,'dayoff');
  handDay(db,17,'vacation');
  assert.deepEqual([decCode(db,16),decCode(db)],['В','ОТ']);
  apply([returned]);
  assert.deepEqual([decCode(db,16),decCode(db)],['РВ','РВ']);
  assert.ok(!view().rows[0].issues.some(s=>s.includes('отсутствие')));
  assert.equal(apply([returned]).changes.length,0);
  const batch=view().batches.find(b=>b.changed);
  plUndo(db,batch.id,actor,now);
  assert.deepEqual([decCode(db,16),decCode(db)],['В','ОТ']);
  assert.equal(db.prepare("SELECT count(*) n FROM driver_attendance WHERE driver_id='d1' AND note='исходное примечание'").get().n,2);
});
test('Задержка до отпуска и ранний выход из отпуска дают РВ, в пересменку учитываются оба',t=>{
  const {db,apply}=setup(t);
  db.exec("UPDATE drivers SET status='vacation',absent_from='2026-12-16T00:00',absent_to='2026-12-17T23:59' WHERE id='d1'");
  apply([returned,{...open,driver:'Вымышленный Второй Тестович'}]);
  assert.equal(decCode(db),'РВ');
  assert.equal(attendanceEffective(db,'2026-12-17').filter(r=>r.auto?.startsWith('ПЛ')).length,2);
  assert.equal(resourceCoverage(db,'2026-12-17','2026-12-18').present,2);
});
test('Закрытие в первый день больничного даёт Я, со следующего дня остаётся Б',t=>{
  const {db,view,apply}=setup(t);
  db.exec("UPDATE drivers SET status='sick',absent_from='2026-12-17T00:00',absent_to='2026-12-20T23:59' WHERE id='d1'");
  handDay(db,17,'sick');
  apply([returned]);
  assert.deepEqual([decCode(db),decCode(db,18)],['Я','Б']);
  assert.ok(!view().rows[0].issues.some(s=>s.includes('больничного')));
  assert.equal(db.prepare("SELECT reason FROM driver_attendance WHERE driver_id='d1'").get().reason,'sick');
});
test('Больничный из ручного табеля: второй день и открытие в последний день требуют проверки',t=>{
  const {db,view,apply}=setup(t);
  handDay(db,16,'sick');
  handDay(db,17,'sick');
  apply([returned,open]);
  assert.deepEqual([decCode(db,16),decCode(db)],['Б','Б']);
  assert.ok(view().rows.every(d=>d.issues.some(s=>s.includes('больничного 2026-12-17'))));
});
test('Плановое возвращение в начале больничного не даёт явку, факт закрытия даёт',t=>{
  const {db,apply,view}=setup(t);
  handDay(db,17,'sick');
  apply([{...returned,km1:0}]);
  assert.equal(decCode(db),'Б');
  assert.ok(view().rows[0].issues.some(s=>s.includes('больничного')));
  apply([returned]);
  assert.equal(decCode(db),'Я');
});
test('Прочую неявку сохраняем, два ПЛ на день не удваивают явку',t=>{
  const {db,apply,view}=setup(t);
  handDay(db,16,'other');
  apply([returned,open]);
  assert.equal(decCode(db,16),'П');
  assert.ok(view().rows[0].issues.some(s=>s.includes('Проверить отсутствие')));
  assert.equal(decCode(db),'Я');
  assert.equal(resourceCoverage(db,'2026-12-17','2026-12-18').present,1);
});
test('График: план и факт отпуска дают РВ, открытие на больничном — Б',t=>{
  const {db,apply,view}=setup(t);
  const plan=Array(31).fill(''),fact=plan.slice();
  plan[15]='отп';fact[16]='отп';plan[17]='бл';
  const crew={drv:[{fio:row.driver,plan:{'2026-12':plan},fact:{'2026-12':fact}}]};
  db.prepare('INSERT INTO schedule_crews(id,body) VALUES(?,?)').run('demo-test',JSON.stringify(crew));
  db.exec("INSERT OR REPLACE INTO app_meta(key,value) VALUES('schedule_rev','12345')");
  apply([returned,{...open,start:'18.12.2026 11:00:00'}]);
  assert.deepEqual([16,17,18].map(x=>decCode(db,x)),['РВ','РВ','Б']);
  assert.ok(view().rows[1].issues.some(s=>s.includes('больничного')));
});

import {plBind,plFreshness} from '../src/pl.mjs';

test('Окна по Москве: утро, срок, просрочка, частичная загрузка, повтор и отмена',t=>{
  const {db,actor}=setup(t);
  const at=time=>'2026-12-21T'+time+':00.000Z';
  const status=time=>plFreshness(db,at(time));
  function load(time,files){
    db.prepare("INSERT INTO pl_batches VALUES(?,?,?,?,'[]','[]',NULL)").run(time,at(time),actor,JSON.stringify(files));
  }
  assert.equal(status('05:00').phase,'late');
  assert.equal(status('08:00').phase,'due');
  load('08:01',[{closed:false,fresh:true}]);
  assert.deepEqual(status('08:30').missing,['закрытые']);
  load('08:31',[{closed:true,fresh:true}]);
  assert.equal(status('08:32').phase,'ok');
  assert.equal(status('12:00').phase,'due');
  load('12:05',[{closed:false,fresh:false},{closed:true,fresh:false}]);
  assert.equal(status('12:30').phase,'late');
  assert.equal(status('16:45').phase,'due');
  load('16:48',[{closed:false,fresh:true},{closed:true,fresh:true}]);
  assert.equal(plFreshness(db,'2026-12-22T05:00:00.000Z').phase,'ok');
  db.exec("UPDATE pl_batches SET undo='{}' WHERE id='16:48'");
  assert.equal(status('17:00').phase,'late');
});
test('Статус НАКа, повторное открытие, автор и защита от устаревшей версии',t=>{
  const {db,actor,apply,view}=setup(t);
  apply([{...row,driver:'Неизвестный Тест'}]);
  const first=view().rows[0];
  assert.equal(first.reviewState,'pending');
  assert.equal(view().count,1);
  plReview(db,first.id,'Сверено',actor,'confirmed',first.version,now);
  assert.throws(()=>plReview(db,first.id,'Другая вкладка',actor,'fixed',first.version,now),/Обновите/);
  const second=view().rows[0];
  assert.equal(second.reviewState,'confirmed');
  assert.equal(view().count,0);
  assert.ok(second.decisions[0].author);
  plReview(db,second.id,'Уточнить',actor,'pending',second.version,now);
  const third=view().rows[0];
  assert.equal(third.reviewState,'pending');
  plReview(db,third.id,'Исправлено в источнике',actor,'fixed',third.version,now);
  assert.equal(view().rows[0].decisions.length,3);
  assert.equal(view().rows[0].reviewState,'fixed');
  apply([{...row,driver:'Иное имя Тест'}]);
  assert.equal(view().rows[0].reviewState,'pending');
  assert.equal(view().rows[0].decisions.length,3);
});
test('Сопоставление из карточки, повтор, табель и отмена руководителем',t=>{
  const {db,actor,apply,view,v}=setup(t);
  const raw={...row,truck:'О555ОО00',driver:'Неизвестный Тест'};
  apply([raw]);
  const {id,version}=view().rows[0];
  const body={id,version,vehicleId:v.id,driverId:'d1',note:'Проверено'};
  assert.throws(()=>plBind(db,{...body,driverId:'none'},actor,now),/водителя/);
  plBind(db,body,actor,now);
  assert.throws(()=>plBind(db,body,actor,now),/Обновите/);
  assert.equal(view().rows[0].driver,raw.driver);
  assert.equal(view().rows[0].reviewState,'fixed');
  assert.equal(view().rows[0].linkedTruck,row.truck);
  assert.equal(apply([raw]).changes.length,0);
  const sheet=attendanceTimesheet(db,'2026-12-17','2026-12-18',true);
  assert.equal(sheet.rows.find(r=>r.driverId==='d1').sources['2026-12-17'],'ПЛ');
  plUndo(db,view().batches.find(b=>b.changed).id,actor,now);
  assert.equal(view().rows[0].reviewState,'pending');
  assert.ok(!view().rows[0].driverId);
  assert.equal(view().rows[0].decisions.length,2);
});


import {plRepairEnd} from '../src/pl.mjs';
function repairExample(t){
  const {db,v,apply,actor}=setup(t);
  const add=db.prepare('INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at,created_by,purpose,note) VALUES(?,?,?,?,?,?,?,?)');
  add.run('r',v.id,'repair','2026-12-17T05:00:00Z','2026-12-17T11:00:00Z',actor,'ТО','Осмотр');
  add.run('t',v.id,'transfer','2026-12-17T06:30:00Z','2026-12-17T10:00:00Z',actor,'','');
  apply([row]);
  const read=()=>plView(db,{review:true},now).rows[0];
  const d=read();
  const body={id:d.id,version:d.version,repairId:'r',note:'Проверено',endsAt:'2026-12-17T06:00:00.000Z'};
  const change=(patch={},fn=()=>{})=>plRepairEnd(db,{...body,...patch},actor,fn,now);
  return {db,actor,d,read,change};
}
test('Ремонт при выезде: карточка, граница выезда, автор, сохранение остальных данных и повтор',t=>{
  const {db,d,read,change}=repairExample(t);
  const r=d.repairs[0];
  assert.ok(r.author);assert.equal(r.purpose,'ТО');assert.deepEqual(r.transfers,['2026-12-17T06:30:00Z']);
  assert.equal(plView(db,{upload:true},now).rows[0].repairs,undefined);
  assert.equal(change().reviewState,'fixed');
  assert.equal(read().issues.length,0);
  assert.match(read().decisions[0].note,/Проверено/);
  assert.equal(db.prepare("SELECT note FROM vehicle_dispositions WHERE id='r'").get().note,'Осмотр');
  assert.throws(()=>change(),/изменились/);
});
test('Ремонт: запрет чужого интервала, пустого комментария, неверного конца, откат при ошибке аудита',t=>{
  const {change,d,read}=repairExample(t);
  for(const patch of [{repairId:'t'},{note:' '},{endsAt:'2026-12-17T05:00:00.000Z'},{endsAt:'bad'}])assert.throws(()=>change(patch));
  assert.throws(()=>change({},()=>{throw Error('audit')}),/audit/);
  assert.equal(read().version,d.version);
  assert.equal(change({endsAt:'2026-12-17T06:30:00.000Z'}).reviewState,'pending');
  assert.ok(read().issues.includes('Выезд во время ремонта'));
});
test('Ремонт: подтверждение не изменяет срок, новое пересечение требует повторной проверки',t=>{
  const {db,d,actor,read,change}=repairExample(t);
  assert.throws(()=>plReview(db,d.id,'Тест',actor,'fixed',d.version,now));
  plReview(db,d.id,'Проверено',actor,'confirmed',d.version,now);
  assert.equal(read().reviewState,'confirmed');
  assert.equal(read().repairs[0].end,d.repairs[0].end);
  db.exec("UPDATE vehicle_dispositions SET ends_at='2026-12-17T10:00:00Z' WHERE id='r'");
  assert.equal(read().reviewState,'pending');
  assert.throws(()=>change(),/изменились/);
});

import {initPlLaunch,plDay} from '../src/pl.mjs';
test('Запуск по Москве: архив без решения и явки за прошлые дни, переходящий ПЛ действует с запуска',t=>{
  const {db,apply,actor}=setup(t);
  initPlLaunch(db,'2026-12-18');
  initPlLaunch(db,'2026-12-19');
  apply([row,open]);
  const view=plView(db,{review:true},now);
  assert.equal(view.launch,'2026-12-18');
  assert.equal(view.count,0);
  assert.ok(view.rows.every(d=>d.reviewState==='archive'));
  assert.equal(plDay(db,'2026-12-17',now).size,0);
  assert.equal(plDay(db,'2026-12-18',now).get('d1').length,1);
  const d=view.rows[0];
  assert.throws(()=>plRepairEnd(db,{id:d.id,version:d.version},actor,()=>{},now),/до даты запуска/);
});
test('Ремонт до запуска и изменение уже закрытого периода заблокированы',t=>{
  const {db,change,read,actor}=repairExample(t);
  initPlLaunch(db,'2026-12-17');
  db.prepare("INSERT INTO period_snapshots(id,period_start,period_end,label,metrics_json) VALUES('p','2026-12-17','2026-12-18','Тест','{}')").run();
  assert.throws(()=>change(),/Период закрыт/);
  db.exec("UPDATE pl_launch SET day='2026-12-18'");
  const d=read();
  assert.equal(d.reviewState,'archive');
  assert.throws(()=>plReview(db,d.id,'Тест',actor,'confirmed',d.version,now),/до даты запуска/);
});

import {duplicatePlans,resolveDuplicate} from '../src/pl.mjs';

function duplicateFixture(t){
  const ctx=setup(t),{db,v,w,actor,apply,view}=ctx;
  const set=db.prepare('UPDATE vehicles SET plate=?,trailer_plate=? WHERE id=?');
  // Remove conflicting demo records only from this isolated in-memory fixture.
  db.exec(`UPDATE vehicles SET plate='test-'||id WHERE plate IN ('р170мт58','р550ту58');
    UPDATE vehicles SET trailer_plate='' WHERE trailer_plate IN ('ам4120 58','ан9145 39');
    DELETE FROM trailers WHERE plate IN ('ам4120 58','ан9145 39')`);
  set.run('Р550ТУ58','АМ4120 58',v.id);
  set.run('Р170МТ58','ам412058',w.id);
  db.exec("INSERT INTO trailers(plate) VALUES ('АМ4120 58'),('АН9145 39')");
  apply([{...open,number:'8787',truck:'Р550ТУ58',trailer:'ам4120 58'},
    {...open,number:'8853',truck:'Р170МТ58',trailer:'ан9145 39',driver:'Вымышленный Второй Тестович'}]);
  const choice=(keep=v.id)=>duplicatePlans(registry(db),view().rows).find(p=>p.keep===keep);
  const request=(keep=v.id)=>({keep,token:choice(keep).token,vehicleId:w.id,note:'Сверено по ПЛ'});
  const run=(body,review=true)=>resolveDuplicate(db,body,actor,{review});
  return {...ctx,choice,request,run};
}

test('Сверка 550 и 170: оставить 4120, закрепить 9145 по ПЛ одной операцией',t=>{
  const {db,v,w,actor,choice,request,run}=duplicateFixture(t);
  const original=db.prepare('SELECT * FROM pl_docs').all();
  assert.equal(registry(db).groups.get('АМ412058').holders.length,2);
  assert.deepEqual(choice().blockers,[]);
  assert.ok(choice(w.id).blockers.length);
  assert.throws(()=>run(request(w.id)),/ПЛ|занят/);
  const body=request();
  assert.throws(()=>run(body,false),/права/);
  assert.throws(()=>run({...body,note:' '}),/причину/);
  run(body);
  const f=registry(db);
  for(const [k,id] of [['АМ412058',v.id],['АН914539',w.id]]){
    assert.equal(f.groups.get(k).problem,null);
    assert.deepEqual(f.groups.get(k).holders.map(v=>v.id),[id]);
  }
  assert.deepEqual(db.prepare('SELECT * FROM pl_docs').all(),original);
  assert.throws(()=>run(body),/изменились/);
  const log=db.prepare("SELECT * FROM trailer_moves WHERE origin='Сверка прицепов' ORDER BY rowid").all();
  assert.equal(log.length,2);
  assert.equal(log[0].from_vehicle_id,w.id);
  assert.equal(log[1].to_vehicle_id,w.id);
  assert.ok(log.every(x=>x.moved_by===actor&&x.note.includes(body.note)));
  assert.equal(db.prepare('SELECT count(*) n FROM pl_vehicle_notes').get().n,2);
});
test('Сверка: устаревший выбор и занятый прицеп не меняют сцепки',t=>{
  const {db,v,w,request,choice,run}=duplicateFixture(t);
  const body=request();
  db.prepare("UPDATE vehicles SET trailer_plate='АН9145 39' WHERE id=(SELECT id FROM vehicles WHERE id NOT IN (?,?) LIMIT 1)").run(v.id,w.id);
  assert.throws(()=>run(body),/изменились/);
  assert.ok(choice().blockers.length);
  assert.throws(()=>run(request()),/занят/);
  assert.equal(registry(db).groups.get('АМ412058').holders.length,2);
});
test('Сверка: сбой записи истории откатывает обе операции',t=>{
  const {db,request,run}=duplicateFixture(t);
  const before=registry(db).revision;
  db.exec("CREATE TRIGGER fail_log BEFORE INSERT ON pl_vehicle_notes BEGIN SELECT RAISE(ABORT,'test rollback'); END");
  assert.throws(()=>run(request()),/test rollback/);
  assert.equal(registry(db).revision,before);
  assert.equal(db.prepare("SELECT count(*) n FROM trailer_moves WHERE origin='Сверка прицепов'").get().n,0);
});
test('Сверка: изменение ПЛ требует повтора, без ПЛ лишняя связь снимается',t=>{
  const {db,v,w,request,run}=duplicateFixture(t);
  const body=request();
  db.exec("DELETE FROM pl_docs WHERE key LIKE '%8853'");
  assert.throws(()=>run(body),/изменились/);
  run({...request(),vehicleId:v.id});
  assert.equal(registry(db).trucks.find(x=>x.id===w.id).trailer_plate,'');
});
test('Сверка: закрытый период и плановая перецепка блокируют изменение',t=>{
  const {db,v,request,run}=duplicateFixture(t);
  const body=request();
  db.exec("INSERT INTO period_snapshots(id,period_start,period_end,label,metrics_json) VALUES('lock','2020-01-01','2099-01-01','test','{}')");
  assert.throws(()=>run(body),/Период закрыт/);
  db.exec("DELETE FROM period_snapshots WHERE id='lock'");
  db.prepare("INSERT INTO trailer_moves(id,trailer_plate,to_vehicle_id,moved_at,applied_at) VALUES('plan','АМ4120 58',?,datetime('now','+1 day'),NULL)").run(v.id);
  assert.throws(()=>run(body),/запланированную/);
  assert.equal(registry(db).groups.get('АМ412058').holders.length,2);
});

import {trailerMileage} from '../src/trailer-mileage.mjs';
test('После сверки ПЛ пересечение на часть суток исключает и полный пробег другого тягача',t=>{
  const {db,v,w,run,request}=duplicateFixture(t);
  db.exec("DELETE FROM trailer_moves; UPDATE vehicles SET in_since='2026-01-01',out_since=NULL");
  const add=db.prepare('INSERT INTO trailer_moves(id,trailer_plate,to_vehicle_id,moved_at,applied_at) VALUES(?,?,?,?,CURRENT_TIMESTAMP)');
  add.run('one','АМ4120 58',v.id,'2026-11-10 21:00:00');
  add.run('two','ам412058',w.id,'2026-11-12 15:00:00');
  db.prepare("INSERT INTO vehicle_daily_runs(vehicle_id,day,km) VALUES(?,'2026-11-12',100)").run(v.id);
  run(request());
  const result=trailerMileage(db,'АМ4120 58','2026-11-12','2026-11-13');
  assert.equal(result.totalKm,null);
  assert.deepEqual(result.parts,[]);
  assert.deepEqual(result.multipleTruckDays,['2026-11-12']);
  assert.deepEqual(result.uncertainDays,result.multipleTruckDays);
});
