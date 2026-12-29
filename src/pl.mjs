import {chainPlans} from './pl-chains.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {registry,correctDuplicate,moveTrailer,changePair,fleetTransaction,trailerKey} from './fleet.mjs';
import {plateKey} from './fleet-registration.mjs';
import {scheduleAttendanceFor} from './schedule.mjs';

export const plSchema = `
CREATE TABLE IF NOT EXISTS pl_launch(id INTEGER PRIMARY KEY CHECK(id=1),day TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pl_vehicle_notes(vehicle_id TEXT,at TEXT,actor TEXT,note TEXT);
CREATE TABLE IF NOT EXISTS pl_docs(key TEXT PRIMARY KEY,doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pl_batches(id TEXT PRIMARY KEY,at TEXT,actor TEXT,files TEXT,changes TEXT,pairs TEXT,undo TEXT);
CREATE TABLE IF NOT EXISTS pl_decisions(
  doc_key TEXT NOT NULL, fingerprint TEXT NOT NULL, at TEXT NOT NULL, actor TEXT NOT NULL,
  state TEXT NOT NULL, note TEXT NOT NULL, issues TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS pl_decisions_key ON pl_decisions(doc_key);
CREATE TABLE IF NOT EXISTS pl_notes(id TEXT PRIMARY KEY,at TEXT,actor TEXT,note TEXT);
`;
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const check=(condition,message)=>{if(!condition)throw Object.assign(Error(message),{status:409})};
const clean=x=>String(x??'').trim().replace(/\s+/g,' ');
const fio=x=>clean(x).toUpperCase().replaceAll('Ё','Е');
export const msk=t=>new Date(Date.parse(t)+10800000).toISOString().slice(0,10);
const startOf=d=>new Date(d+'T00:00:00+03:00').toISOString();
const next=d=>msk(new Date(Date.parse(startOf(d))+86400000).toISOString());
export function plRights(access,write,admin){
  const has=(...roles)=>access.sets.some(s=>roles.includes(s));
  const manage=admin||has('drv_head','admin');
  const read=admin||access.views.includes('resource')&&(manage||has('drv_column','drv_acc','dir_head'));
  return {read,upload:read&&write&&(manage||has('drv_acc')),review:read&&write&&(manage||has('drv_column')),undo:read&&write&&manage};
}
function time(value,n){
  const v=clean(value);
  let t;
  if(/^\d{5}([.,]\d+)?$/.test(v))t=(Math.round(Number(v.replace(',','.'))*86400)-25569*86400-10800)*1000;
  else{
    const m=v.match(/^(\d\d?)\.(\d\d?)\.(\d{4})(?:\s+(\d\d?):(\d\d)(?::(\d\d))?)?$/);
    check(m,n+'неверная дата или время');
    const day=m[3]+'-'+m[2].padStart(2,'0')+'-'+m[1].padStart(2,'0');
    t=Date.parse(day+'T'+(m[4]||'0').padStart(2,'0')+':'+(m[5]||'00')+':'+(m[6]||'00')+'+03:00');
    check(Number.isFinite(t)&&msk(new Date(t).toISOString())===day,n+'неверная дата');
  }
  check(t>=946684800000&&t<4102444800000,n+'некорректный год');
  return new Date(t).toISOString();
}
function parseRow(r,closed,n){
  const number=clean(r.number).toUpperCase(),driver=clean(r.driver),truck=clean(r.truck),trailer=clean(r.trailer);
  check(number&&driver&&truck&&[number,driver,truck,trailer].every(x=>x.length<180),n+'проверьте номер, водителя и ТС');
  const start=time(r.start,n),end=clean(r.end)?time(r.end,n):null;
  check(!closed||end,n+'нет фактического возвращения');
  check(!end||end>=start,n+'возвращение раньше выезда');
  const km=x=>{
    if(!clean(x))return null;
    const s=clean(x).replaceAll(' ','').replace(',','.');
    check(/^\d{1,9}(\.\d+)?$/.test(s),n+'неверное показание спидометра');
    return Number(s);
  };
  return {key:msk(time(r.date||r.start,n)).slice(0,4)+'/'+number,number,driver,truck,trailer,start,
    plan:closed?null:end,end:closed?end:null,km0:km(r.km0),km1:closed?km(r.km1):null,issuer:clean(r.issuer).slice(0,180)};
}
function unique(rows,key){
  const map=new Map();
  for(const row of rows){const k=key(row);map.set(k,map.has(k)?null:row)}
  return map;
}
const docs=db=>db.prepare('SELECT doc FROM pl_docs').all().map(r=>JSON.parse(r.doc));
const locked=(db,d,now)=>db.prepare('SELECT 1 FROM period_snapshots WHERE period_start<=? AND period_end>?').get(msk(d.end||now),msk(d.start));
const hasRegistry=db=>db.prepare("SELECT 1 FROM sqlite_master WHERE name='pl_docs'").get();
// Дата первого запуска сервера с модулем ПЛ, единая для всех сотрудников и перезапусков.
export function initPlLaunch(db,day=msk(new Date())){
  check(/^\d{4}-\d{2}-\d{2}$/.test(day)&&Number.isFinite(Date.parse(day))&&msk(startOf(day))===day,'Проверьте дату запуска ПЛ');
  db.prepare('INSERT OR IGNORE INTO pl_launch(id,day) VALUES(1,?)').run(day);
}
const launchDay=db=>db.prepare('SELECT day FROM pl_launch WHERE id=1').get()?.day||'';
const checkActive=d=>check(!d.archived,'ПЛ до даты запуска доступен только для просмотра');
export function plDay(db,day,now=new Date().toISOString()){
  const byDriver=new Map();
  if(!hasRegistry(db)||day<launchDay(db)||day>msk(now)||db.prepare('SELECT 1 FROM period_snapshots WHERE period_start<=? AND period_end>?').get(day,day))return byDriver;
  const rows=db.prepare("SELECT doc FROM pl_docs WHERE json_extract(doc,'$.start')<? AND (json_extract(doc,'$.end') IS NULL OR json_extract(doc,'$.end')>=?)").all(startOf(next(day)),startOf(day));
  for(const {doc} of rows){
    const d=JSON.parse(doc);
    if(!d.driverId||d.start>now)continue;
    if(!byDriver.has(d.driverId))byDriver.set(d.driverId,[]);
    byDriver.get(d.driverId).push(d);
  }
  return byDriver;
}
// Одна и та же проверка для табеля и реестра. Даты отсутствия в карточке
// уже календарные, а границы путевого листа хранятся в UTC.
function absenceState(driver,day,hand,schedule){
  const from=driver.absent_from?.slice(0,10), to=driver.absent_to?.slice(0,10);
  const card=from<=day && day<=to;
  const reason=hand?.status==='absent'?hand.reason:'';
  const sick=reason==='sick'||schedule?.plan==='бл'||schedule?.fact==='бл'||(card&&driver.status==='sick');
  const rest=['dayoff','vacation'].includes(reason)||schedule?.plan==='отп'||schedule?.fact==='отп'||
    (card&&driver.status!=='sick');
  const protectedAbsence=['truancy','intern','other'].includes(reason)||schedule?.fact==='бс';
  return {sick,rest,protectedAbsence};
}

export function plAttendance(db,driver,day,hand,matches){
  const schedule=scheduleAttendanceFor(db,driver.full_name,day);
  const {sick,rest,protectedAbsence}=absenceState(driver,day,hand,schedule);
  if(protectedAbsence)return {review:'Проверить отсутствие '+day};
  if(sick){
    const yesterday=msk(new Date(Date.parse(startOf(day))-86400000).toISOString());
    const previous=db.prepare('SELECT status,reason FROM driver_attendance WHERE driver_id=? AND day=?').get(driver.id,yesterday);
    const wasSick=absenceState(driver,yesterday,previous,scheduleAttendanceFor(db,driver.full_name,yesterday)).sick;
    // Плановый возврат не завершает задание. Выезд во время болезни
    // не считается сдачей даже при наличии второго документа в тот же день.
    const returned=matches.every(d=>d.end&&msk(d.end)===day&&msk(d.start)<day);
    if(wasSick||!returned)return {sick:true,review:'Проверить ПЛ во время больничного '+day};
  }
  return {rest,sick,planned:!!schedule?.plan};
}

export function inspect(db,now){
  const rows=docs(db).sort((a,b)=>a.start.localeCompare(b.start)||a.key.localeCompare(b.key));
  if(!rows.length)return rows;
  const vehicles=db.prepare('SELECT id,plate,trailer_plate,sold_on FROM vehicles').all();
  const sold=new Map(vehicles.filter(v=>v.sold_on).map(v=>[v.id,v.sold_on]));
  const trailers=unique(db.prepare('SELECT plate,sold_on FROM trailers').all(),x=>trailerKey(x.plate));
  const prev=new Map(),active=[],launch=launchDay(db);
  for(const d of rows){
    d.issues=[];
    if(msk(d.start)<launch)d.archived=true;
    d.until=d.end||now;
    const k=trailerKey(d.trailer);
    if(!d.driverId)d.issues.push('Водитель не найден однозначно');
    if(!d.vehicleId)d.issues.push('ТС не найдено однозначно');
    if(!k||!trailers.get(k))d.issues.push('Проверьте прицеп');
    if(sold.has(d.vehicleId) && sold.get(d.vehicleId)<=msk(d.start))d.issues.push('Тягач продан');
    if(trailers.get(k)?.sold_on && trailers.get(k).sold_on<=msk(d.start))d.issues.push('Прицеп продан');
    if(!d.end&&d.plan&&d.plan<=now)d.issues.push('Плановое возвращение прошло, нет показания возврата');
    if(d.km0==null||d.end&&d.km1==null)d.issues.push('Нет показаний спидометра');
    if(d.km1!=null&&d.km0!=null&&d.km1<d.km0)d.issues.push('Пробег отрицательный');
    for(let i=active.length-1;i>=0;i--){
      const p=active[i];
      if(p.end&&p.end<=d.start){active.splice(i,1);continue}
      const why=p.vehicleId&&p.vehicleId===d.vehicleId?'Пересечение по ТС':
        p.driverId&&p.driverId===d.driverId?'Пересечение по водителю':
        k&&k===trailerKey(p.trailer)?'Пересечение по прицепу':'';
      if(why){p.issues.push(why+' · '+d.number);d.issues.push(why+' · '+p.number)}
    }
    check(d.issues.length<80,'Слишком много пересечений. Проверьте столбцы выгрузки');
    active.push(d);
    const p=prev.get(d.vehicleId);
    if(d.vehicleId)prev.set(d.vehicleId,d);
    if(p?.end&&d.km0!=null&&p.km1!=null&&d.km0!==p.km1)d.issues.push('Расхождение спидометра с '+p.number);
    if(p?.end&&p.driverId&&p.driverId===d.driverId&&k&&k===trailerKey(p.trailer)&&
       p.km1!=null&&p.km1===d.km0&&Date.parse(d.start)-Date.parse(p.end)<=3600000&&p.end<=d.start)d.previous=p;
    if(!d.end&&k&&d.vehicleId&&vehicles.some(v=>v.id===d.vehicleId&&trailerKey(v.trailer_plate)!==k)&&!vehicles.some(v=>v.id!==d.vehicleId&&trailerKey(v.trailer_plate)===k))d.unpaired=true;
    if(!d.end&&k&&vehicles.some(v=>v.id!==d.vehicleId&&trailerKey(v.trailer_plate)===k))d.issues.push('Прицеп занят другим тягачом');
  }
  const state=db.prepare("SELECT kind,starts_at FROM vehicle_dispositions WHERE vehicle_id=? AND kind IN ('repair','no_driver') AND datetime(starts_at)<datetime(?) AND datetime(ends_at)>datetime(?)");
  const card=db.prepare('SELECT id,full_name,status,absent_from,absent_to FROM drivers WHERE id=?');
  const hand=db.prepare('SELECT status,reason FROM driver_attendance WHERE driver_id=? AND day=?');
  const byDriver=Map.groupBy(rows.filter(d=>d.driverId),d=>d.driverId);
  for(const d of rows){
    const p=d.previous;
    delete d.previous;
    const tech=p&&!p.issues.length&&!d.issues.length;
    for(const s of state.all(d.vehicleId,d.until,d.start)){
      if(s.kind==='no_driver')d.issues.push('ТС отмечено без водителя');
      if(!tech&&s.kind==='repair'&&Date.parse(s.starts_at)<=Date.parse(d.start))d.issues.push('Выезд во время ремонта');
    }
    if(d.driverId){
      const driver=card.get(d.driverId);
      if(!driver)d.issues.push('Проверьте карточку водителя');
      else for(let day=msk(d.start);day<=msk(d.until);day=next(day)){
        const matches=byDriver.get(d.driverId).filter(x=>msk(x.start)<=day&&(!x.end||msk(x.end)>=day));
        const decision=plAttendance(db,driver,day,hand.get(d.driverId,day),matches);
        if(decision.review)d.issues.push(decision.review);
        // Полный день внутри обоих интервалов — повод сверить сроки
        // карточки. Информационное предупреждение не отменяет РВ.
        else if(decision.rest&&driver.absent_from?.slice(0,10)<day&&day<driver.absent_to?.slice(0,10)&&
          msk(d.start)<day&&day<msk(d.until)&&!d.issues.includes('Сверить даты отпуска в карточке'))
          d.issues.push('Сверить даты отпуска в карточке');
      }
    }
    if(tech&&!d.issues.length){p.until=d.start;d.continued=p.number}
    d.id=hash({...d,until:null});
    d.note=db.prepare('SELECT * FROM pl_notes WHERE id=?').get(d.id);
  }
  return rows;
}

function history(db){
  return db.prepare('SELECT b.rowid,b.id,b.at,b.actor,u.full_name author,b.files,(json_array_length(b.changes)+json_array_length(b.pairs)) changed,b.undo FROM pl_batches b LEFT JOIN users u ON u.id=b.actor ORDER BY b.rowid DESC LIMIT 100').all()
    .map(b=>({...b,files:JSON.parse(b.files)}));
}
function proposals(db,rows,now){
  if(!rows.some(d=>!d.end))return [];
  const fleet=registry(db);
  const moves=db.prepare('SELECT rowid,* FROM trailer_moves WHERE failure IS NULL ORDER BY rowid').all();
  const revision=hash([fleet.revision,moves.at(-1)?.rowid,db.prepare('SELECT max(rowid) n FROM pl_batches').get().n]);
  const archive=new Set(rows.filter(d=>d.archived&&!d.end).map(d=>d.vehicleId));
  return chainPlans({...fleet,rows,moves,revision,closed:d=>locked(db,d,now)})
    .filter(plan=>!plan.steps.some(s=>archive.has(s.vehicleId)));
}

export function plConfirmChain(db,id,actor,rights,now=new Date().toISOString()){
  check(rights?.review,'Подтверждение доступно НАКу и руководителю');
  return fleetTransaction(db,()=>{
    const plan=proposals(db,inspect(db,now),now).find(p=>p.id===id);
    check(plan,'Состав цепочки изменился. Обновите расхождения');
    check(!plan.blockers.length,'Цепочка заблокирована. Обновите расхождения');
    const batch=randomUUID(),pairs=[];
    const move=(vehicleId,old,plate)=>{
      changePair(db,{vehicleId,plate,expected:old,actor,origin:'Цепочка ПЛ '+batch});
      pairs.push({vehicleId,old,plate,sequence:db.prepare('SELECT max(rowid) n FROM trailer_moves').get().n});
    };
    // Для цикла сначала освобождаем один прицеп. Остальные замены
    // выполняются только после освобождения очередного прицепа.
    const last=plan.steps.at(-1);
    if(plan.cycle)move(last.vehicleId,last.old,'');
    for(const step of plan.steps)move(step.vehicleId,plan.cycle&&step===last?'':step.old,step.plate);
    const files=[{chain:true,name:'Цепочка перецепок',steps:plan.steps,planId:id}];
    db.prepare('INSERT INTO pl_batches VALUES(?,?,?,?,?,?,NULL)').run(batch,now,actor,JSON.stringify(files),'[]',JSON.stringify(pairs));
    logPlChange(db,plan.steps.map(s=>s.vehicleId),actor,'Подтверждена перецепка по ПЛ',now);
    return batch;
  });
}
function pairing(db,d,actor){
  const v=db.prepare('SELECT trailer_plate FROM vehicles WHERE id=?').get(d.vehicleId);
  const old=v.trailer_plate||'';
  if(trailerKey(old)===trailerKey(d.trailer))return;
  check(!db.prepare("SELECT 1 FROM trailer_moves WHERE (from_vehicle_id=? OR to_vehicle_id=?) AND datetime(moved_at)>datetime(?)").get(d.vehicleId,d.vehicleId,d.start),'Есть более поздняя перецепка');
  changePair(db,{vehicleId:d.vehicleId,plate:d.trailer,expected:old,actor,origin:'ПЛ 1С '+d.number});
  return {vehicleId:d.vehicleId,old,plate:d.trailer,sequence:db.prepare('SELECT max(rowid) n FROM trailer_moves').get().n};
}
const save=(db,d)=>db.prepare('INSERT OR REPLACE INTO pl_docs VALUES(?,?)').run(d.key,JSON.stringify(d));
export function plImport(db,body,actor,now=new Date().toISOString()){
  return fleetTransaction(db,()=>{
    const preview=body.action==='preview';
    check(preview||body.action==='apply','Нужен предпросмотр');
    db.exec('SAVEPOINT pl_preview');
    const before=new Map(docs(db).map(d=>[d.key,d]));
    const drivers=unique(db.prepare("SELECT id,full_name FROM drivers WHERE status<>'fired'").all(),r=>fio(r.full_name));
    const trucks=unique(db.prepare('SELECT id,plate FROM vehicles').all(),r=>plateKey(r.plate));
    const files=[],seen=new Set(),pending=new Map(),ignored=[];
    check(Array.isArray(body.files)&&body.files.length>0&&body.files.length<=2,'Выберите один или два файла');
    let input=body.files;
    if(input.some(f=>f.mixed)){
      check(input.length===1&&Array.isArray(input[0].rows),'Выберите один общий файл');
      const f=input[0];
      input=[false,true].map(closed=>({...f,closed,rows:[]}));
      for(const [i,r] of f.rows.entries()){
        const n='Строка '+(i+2)+' · ';
        const km=Number(clean(r.km1).replaceAll(' ','').replace(',','.'));
        check(clean(r.km1)&&Number.isFinite(km)&&km>=0,n+'нужен спидометр возвращения (0 для открытого ПЛ)');
        const end=time(r.end,n);
        check(km===0||end<=now,n+'есть показание возвращения, но дата в будущем');
        input[Number(km>0)].rows.push(r);
      }
    }
    for(const f of [...input].sort((a,b)=>Number(a.closed)-Number(b.closed))){
      check(typeof f.closed==='boolean'&&!files.some(x=>x.closed===f.closed)&&/^[a-f0-9]{64}$/.test(f.hash)&&Array.isArray(f.rows)&&f.rows.length<=3000,'Проверьте тип файла и количество строк (до 3000)');
      const name=clean(f.name).slice(0,200);
      const repeated=db.prepare("SELECT 1 FROM pl_batches b,json_each(b.files) f WHERE b.undo IS NULL AND json_extract(f.value,'$.hash')=? AND json_extract(f.value,'$.closed')=? LIMIT 1").get(f.hash,Number(f.closed));
      files.push({name,closed:f.closed,hash:f.hash,count:f.rows.length,fresh:!repeated});
      for(const [i,row] of f.rows.entries()){
        const n=name+', строка '+(i+2)+' · ';
        const d=parseRow(row,f.closed,n);
        check(!f.mixed||d.km0!==null,n+'нет спидометра выезда');
        check(d.start<=now&&(!d.end||d.end<=now),n+'фактическая дата в будущем');
        check(!seen.has(f.closed+d.key),n+'дубликат номера');
        seen.add(f.closed+d.key);
        const old=pending.get(d.key)||before.get(d.key);
        if(old?.end&&!d.end){ignored.push(d.number);continue}
        if(d.end){
          d.plan=old?.plan||null;
          if(old&&d.km0==null)d.km0=old.km0;
          if(old&&d.km1==null)d.km1=old.km1;
        }
        d.vehicleId=trucks.get(plateKey(d.truck))?.id||null;
        d.driverId=drivers.get(fio(d.driver))?.id||null;
        // Ручное соответствие относится к одному документу, не ко всем однофамильцам.
        if(old?.manualDriver&&fio(old.driver)===fio(d.driver)&&!d.driverId&&
            db.prepare("SELECT 1 FROM drivers WHERE id=? AND status<>'fired'").get(old.driverId)){
          d.driverId=old.driverId;d.manualDriver=true;
        }
        if(old?.manualTruck&&plateKey(old.truck)===plateKey(d.truck)&&!d.vehicleId&&
            db.prepare("SELECT 1 FROM vehicles WHERE id=? AND status<>'out'").get(old.vehicleId)){
          d.vehicleId=old.vehicleId;d.manualTruck=true;
        }
        pending.set(d.key,d);
      }
    }
    const changes=[],pairs=[];
    for(const d of pending.values()){
      const old=before.get(d.key)||null;
      if(hash(old)===hash(d)){ignored.push(d.number);continue}
      check(!locked(db,d,now)&&(!old||!locked(db,old,now)),d.number+' · период закрыт');
      changes.push({old,d});save(db,d);
    }
    const rows=inspect(db,now);
    const chains=proposals(db,rows,now);
    const reserved=new Set(chains.flatMap(p=>p.steps.map(s=>s.vehicleId)));
    const changed=new Set(changes.map(c=>c.d.key));
    for(const d of rows){
      if(d.archived||reserved.has(d.vehicleId)||!changed.has(d.key)||d.end||d.continued||d.issues.length||!d.unpaired)continue;
      try{
        const pair=fleetTransaction(db,()=>pairing(db,d,actor));
        if(pair){pairs.push(pair);delete d.unpaired}
      }catch(e){
        if(e.status!==409)throw e;
        d.issues.push('Проверьте сцепку · '+e.message);
      }
    }
    const token=hash([files,changes,pairs,chains,rows.map(r=>[r.key,r.issues,r.continued]),db.prepare('SELECT max(rowid) n FROM pl_batches').get().n]);
    if(preview)db.exec('ROLLBACK TO pl_preview');
    else{
      check(token===body.token,'Данные изменились. Повторите предпросмотр');
      db.prepare('INSERT INTO pl_batches VALUES(?,?,?,?,?,?,NULL)').run(randomUUID(),now,actor,JSON.stringify(files),JSON.stringify(changes),JSON.stringify(pairs));
    }
    db.exec('RELEASE pl_preview');
    return {token,files,changes,ignored,pairs,chains,rows:rows.filter(r=>changed.has(r.key)||r.issues.length)};
  });
}
export function plUndo(db,id,actor,now=new Date().toISOString()){
  fleetTransaction(db,()=>{
    const last=db.prepare("SELECT * FROM pl_batches WHERE undo IS NULL AND (changes<>'[]' OR pairs<>'[]') ORDER BY rowid DESC LIMIT 1").get();
    check(last&&last.id===id,'Отменить можно только последнюю загрузку с изменениями');
    const chain=JSON.parse(last.files).find(f=>f.chain);
    if(chain)for(const step of chain.steps){
      const current=db.prepare('SELECT doc FROM pl_docs WHERE key=?').get(step.key);
      check(current&&!locked(db,JSON.parse(current.doc),now),'Период закрыт или ПЛ изменён');
    }
    for(const {old,d} of JSON.parse(last.changes)){
      check(!locked(db,d,now)&&(!old||!locked(db,old,now)),'Период закрыт');
      if(JSON.parse(last.files)[0]?.binding)writeChange(db,d.key,actor,'Отменено сопоставление',now);
      if(old)save(db,old);else db.prepare('DELETE FROM pl_docs WHERE key=?').run(d.key);
    }
    const pairs=JSON.parse(last.pairs);
    if(pairs.length)check(db.prepare('SELECT max(rowid) n FROM trailer_moves').get().n===pairs.at(-1).sequence,'После загрузки менялись сцепки');
    for(const p of pairs.reverse())changePair(db,{vehicleId:p.vehicleId,plate:p.old,expected:p.plate,actor,origin:'Отмена ПЛ '+id});
    db.prepare('UPDATE pl_batches SET undo=? WHERE id=?').run(JSON.stringify({actor,now}),id);
  });
}
// Учитываются только новые файлы. Отмена, повтор и перецепка не
// закрывают контрольное окно. Утром проверяем предыдущий вечер.
export function plFreshness(db,now){
  const day=msk(now),time=new Date(Date.parse(now)+10800000).toISOString().slice(11,16);
  const windows=[['11:00','11:30'],['15:00','15:30'],['19:45','20:00']];
  const current=windows.findLast(([start])=>start<=time);
  const [start,end]=current||windows.at(-1);
  const date=current?day:msk(new Date(Date.parse(now)-86400000).toISOString());
  const since=new Date(date+'T'+start+':00+03:00').toISOString();
  const last=[null,null];
  for(const row of db.prepare(`SELECT b.at,json_extract(f.value,'$.closed') closed
    FROM pl_batches b,json_each(b.files) f
    WHERE b.undo IS NULL AND json_extract(f.value,'$.fresh')=1
      AND json_extract(f.value,'$.closed') IS NOT NULL AND b.at<=?
    ORDER BY b.at DESC`).iterate(now)){
    last[row.closed]??=row.at;
    if(last.every(Boolean))break;
  }
  const missing=['открытые','закрытые'].filter((_,i)=>!last[i]||last[i]<since);
  const phase=!missing.length?'ok':(!current||time>=end)?'late':'due';
  return {last,missing,phase,date,start,end,onDuty:time>='08:00'&&time<='20:00'};
}

function enrichReview(db,rows,now,review){
  const conflicting=db.prepare(`SELECT r.id,r.starts_at AS start,r.ends_at AS end,r.purpose,r.note,u.full_name AS author,
    r.updated_at AS updated FROM vehicle_dispositions r LEFT JOIN users u ON u.id=r.created_by
    WHERE r.vehicle_id=? AND r.kind='repair' AND datetime(r.starts_at)<=datetime(?) AND datetime(r.ends_at)>datetime(?)
    ORDER BY r.starts_at,r.id`);
  const transfers=db.prepare(`SELECT starts_at FROM vehicle_dispositions WHERE vehicle_id=? AND kind='transfer'
    AND datetime(starts_at)>=datetime(?) AND datetime(starts_at)<datetime(?) ORDER BY starts_at`);
  if(!rows.length)return;
  const day=msk(now);
  const drivers=new Map(db.prepare("SELECT id,vehicle_id,shift_on,shift_off,shift_anchor FROM drivers WHERE status<>'fired'").all().map(d=>[d.id,d]));
  const assignments=db.prepare('SELECT driver_id,vehicle_id FROM driver_assignments WHERE starts_at<=? AND ends_at>?').all(day,day);
  const repairs=new Set(db.prepare("SELECT vehicle_id FROM vehicle_dispositions WHERE kind='repair' AND datetime(starts_at)<=datetime(?) AND datetime(ends_at)>datetime(?)").all(now,now).map(r=>r.vehicle_id));
  const history=Map.groupBy(db.prepare(`SELECT h.rowid seq,h.*,u.full_name author FROM pl_decisions h
    LEFT JOIN users u ON h.actor=u.id ORDER BY h.rowid DESC`).all(),h=>h.doc_key);
  const author=db.prepare('SELECT full_name FROM users WHERE id=?');
  for(const d of rows){
    const legacy=d.note;
    if(d.manualTruck)d.linkedTruck=db.prepare('SELECT plate FROM vehicles WHERE id=?').get(d.vehicleId)?.plate;
    if(d.manualDriver)d.linkedDriver=db.prepare('SELECT full_name FROM drivers WHERE id=?').get(d.driverId)?.full_name;
    let assignment=null;
    if(!d.end&&d.vehicleId){
      const driver=drivers.get(d.driverId);
      const planned=assignments.filter(x=>x.vehicle_id===d.vehicleId);
      const actual=assignments.find(x=>x.driver_id===d.driverId);
      const assigned=planned.length?planned.some(x=>x.driver_id===d.driverId):!actual&&driver?.vehicle_id===d.vehicleId;
      const cycle=Number(driver?.shift_on)+Number(driver?.shift_off);
      const offset=(Date.parse(day)-Date.parse(driver?.shift_anchor?.slice(0,10)))/86400000;
      const rest=!planned.length&&cycle>0&&driver.shift_on&&driver.shift_off&&((offset%cycle)+cycle)%cycle>=driver.shift_on;
      d.assignmentIssue=!driver||!assigned||!!rest;
      if(driver&&d.assignmentIssue){
        assignment=[actual?.vehicle_id||driver.vehicle_id,planned.map(x=>x.driver_id).sort(),!!rest];
        d.issues.push('Проверить назначение водителя');
      }
      if(repairs.has(d.vehicleId))d.issues.push('Ремонт с открытым ПЛ');
    }
    const records=history.get(d.key)||[];
    d.decisions=records.map(h=>({...h,issues:JSON.parse(h.issues)}));
    if(legacy)d.decisions.push({...legacy,state:'confirmed',author:author.get(legacy.actor)?.full_name});
    const evidence=[d.id,d.issues,assignment];
    if(d.issues.includes('Выезд во время ремонта')){
      const intervals=conflicting.all(d.vehicleId,d.start,d.start);
      for(const r of intervals)r.transfers=transfers.all(d.vehicleId,r.start,r.end).map(x=>x.starts_at);
      evidence.push(intervals);
      if(review)d.repairs=intervals;
    }
    const fingerprint=hash(evidence);
    const last=records[0];
    const current=last?(last.state!=='change'&&last.fingerprint===fingerprint?last:null):legacy;
    d.reviewState=d.issues.length?(current?.state||(current?'confirmed':'pending')):records.length?'fixed':'';
    if(d.archived)d.reviewState='archive';
    d.note=d.reviewState==='pending'?null:current;
    d.version=hash([fingerprint,last?.seq||0]);
    d.fingerprint=fingerprint;
  }
}

export function plView(db,rights,now=new Date().toISOString(),arm=false){
  const batches=arm?[]:history(db);
  const freshness=plFreshness(db,now);
  const rows=arm&&!rights.review?[]:inspect(db,now);
  const chains=proposals(db,rows,now);
  const reserved=new Set(chains.flatMap(p=>p.steps.map(s=>s.vehicleId)));
  for(const d of rows)if(!d.end){
    if(reserved.has(d.vehicleId)){
      d.chain=true;
      d.issues.push('Входит в цепочку перецепок');
    }else if(d.unpaired)d.issues.push('Сцепка требует проверки');
  }
  enrichReview(db,rows,now,rights.review);
  const count=rows.filter(d=>d.reviewState==='pending').length;
  return {rights,launch:launchDay(db),batches,rows,chains,count,freshness,reminder:rights.upload&&freshness.onDuty&&freshness.missing.length?
    'Загрузите '+freshness.missing.join(' и ')+' ПЛ из 1С · '+freshness.date+' '+freshness.start+'–'+freshness.end:''};
}
// The browser selects a keeper, never supplies replacement plates.
export function duplicatePlans(fleet,rows){
  const open=rows.filter(d=>!d.end).sort((a,b)=>a.key.localeCompare(b.key));
  const plans=[];
  for(const [key,g] of fleet.groups){
    if(!key||g.cards.length!==1||g.holders.length<2)continue;
    const plate=g.cards[0].plate;
    for(const keep of g.holders){
      const blockers=new Set();
      if(g.cards[0].out_since||keep.status==='out')blockers.add('Проверьте статус тягача и прицепа');
      const used=new Set([key]);
      const steps=g.holders.map(v=>{
        const docs=open.filter(d=>d.vehicleId===v.id||(!d.vehicleId&&plateKey(d.truck)===plateKey(v.plate)));
        const claims=new Set(docs.map(d=>trailerKey(d.trailer)).filter(Boolean));
        if(claims.size>1||docs.some(d=>!d.vehicleId||!trailerKey(d.trailer)))
          blockers.add('Уточните открытые ПЛ на '+v.plate);
        const [claim]=claims;
        let next='';
        if(v.id===keep.id){
          next=plate;
          if(claim&&claim!==key)blockers.add('По ПЛ у '+v.plate+' другой прицеп');
        }else if(claim){
          const alt=fleet.groups.get(claim);
          if(used.has(claim)||!alt||alt.problem||alt.holders.length||alt.cards[0].out_since||v.status==='out')
            blockers.add('Прицеп по ПЛ '+v.plate+' занят или недоступен');
          else next=alt.cards[0].plate;
          used.add(claim);
        }
        if(next&&open.some(d=>trailerKey(d.trailer)===trailerKey(next)&&d.vehicleId!==v.id))
          blockers.add('Открытый ПЛ другого тягача на '+next);
        return {id:v.id,truck:v.plate,next,docs:docs.map(d=>[d.number,d.trailer])};
      });
      const plan={plate,keep:keep.id,truck:keep.plate,steps,blockers:[...blockers]};
      plans.push({...plan,token:hash([fleet.revision,plan])});
    }
  }
  return plans;
}

export function resolveDuplicate(db,body,actor,rights,invalidate=()=>{}){
  check(rights?.review&&actor,'Нет права на сверку');
  return fleetTransaction(db,()=>{
    const note=clean(body.note);
    check(note&&note.length<=200,'Укажите причину исправления до 200 символов');
    const fleet=registry(db);
    const plan=duplicatePlans(fleet,docs(db)).find(p=>p.token===body.token&&p.keep===body.keep);
    check(plan&&plan.steps.some(s=>s.id===body.vehicleId),'Данные изменились. Обновите сверку прицепов');
    check(!plan.blockers.length,plan.blockers.join('. '));
    const text=plan.plate+' оставлен на '+plan.truck+'. '+plan.steps.filter(s=>s.id!==plan.keep)
      .map(s=>s.truck+' → '+(s.next||'без прицепа')).join(', ')+'. '+note;
    correctDuplicate(db,fleet,plan,actor,text);
    const ids=plan.steps.map(s=>s.id);
    logPlChange(db,ids,actor,text);
    const add=db.prepare('INSERT INTO pl_vehicle_notes VALUES(?,?,?,?)');
    const now=new Date().toISOString();
    for(const id of ids){
      add.run(id,now,actor,text);
      invalidate(id);
    }
    return ids;
  });
}

export function vehicleReview(db,body,actor){
  return fleetTransaction(db,()=>applyReview(db,body,actor));
}
function applyReview(db,body,actor){
  const v=db.prepare("SELECT id,trailer_plate FROM vehicles WHERE id=? AND status<>'out'").get(body.vehicleId);
  check(v,'Проверьте тягач');
  const note=clean(body.note);
  check(note.length<=200,'Комментарий до 200 символов');
  if(body.action==='comment'){
    check(note,'Введите комментарий');
    db.prepare('INSERT INTO pl_vehicle_notes VALUES(?,?,?,?)').run(v.id,new Date().toISOString(),actor,note);
    return;
  }
  const fleet=registry(db);
  check(body.revision===fleet.revision,'Состав парка изменился. Обновите обзор');
  const key=trailerKey(body.plate), group=fleet.groups.get(key);
  check(group&&!group.problem,'Проверьте карточку прицепа');
  const holder=group.holders[0];
  check((holder?.id||null)===body.holderId,'Проверьте владельца прицепа');
  if(holder)check(holder.status!=='out'&&note&&['swap','take'].includes(body.mode),'Укажите действие и причину передачи');
  const swap=!!holder&&body.mode==='swap';
  const open=inspect(db,new Date().toISOString()).filter(d=>!d.end);
  if(holder){
    const other=open.filter(d=>d.vehicleId===holder.id);
    check(!other.length||swap&&other.every(d=>trailerKey(d.trailer)===trailerKey(v.trailer_plate)),
      'Сверьте открытые ПЛ второго тягача');
  }
  for(const d of open.filter(d=>d.trailer)){
    const k=trailerKey(d.trailer);
    if(k===key)check(d.vehicleId===v.id,'Другой открытый ПЛ на этот прицеп');
    if(d.vehicleId===v.id&&k!==key)check(note,'Укажите причину отличия от ПЛ');
    if(swap&&k===trailerKey(v.trailer_plate))check(d.vehicleId===holder.id,'Прежний прицеп занят по ПЛ');
  }
  moveTrailer(db,{trailerPlate:body.plate,toVehicleId:v.id,revision:body.revision,swap,note},actor);
  logPlChange(db,[v.id,holder?.id],actor,'Изменена сцепка · '+body.plate+' · '+note);
}

function writeChange(db,key,actor,text,now){
  db.prepare("INSERT INTO pl_decisions VALUES(?,'',?,?,'change',?,'[]')").run(key,now,actor,text);
}
export function logPlChange(db,ids,actor,text,now=new Date().toISOString()){
  const targets=new Set(ids.filter(Boolean));
  for(const d of docs(db))if(!d.end&&targets.has(d.vehicleId))writeChange(db,d.key,actor,text,now);
}
export function plBind(db,body,actor,now=new Date().toISOString()){
  return fleetTransaction(db,()=>{
    const row=plView(db,{review:true},now).rows.find(d=>d.id===body.id&&d.version===body.version);
    check(row,'Обновите карточку ПЛ');
    checkActive(row);
    const old=docs(db).find(d=>d.key===row.key);
    check(!locked(db,old,now),'Период закрыт');
    const note=clean(body.note);
    check(note&&note.length<=500,'Укажите основание сопоставления');
    const d={...old},changes=[];
    if(body.driverId){
      const driver=db.prepare("SELECT id,full_name FROM drivers WHERE id=? AND status<>'fired'").get(body.driverId);
      check(driver&&!old.driverId,'Проверьте водителя и текущую привязку');
      d.driverId=driver.id;d.manualDriver=true;changes.push('Водитель · '+driver.full_name);
    }
    if(body.vehicleId){
      const truck=db.prepare("SELECT id,plate FROM vehicles WHERE id=? AND status<>'out'").get(body.vehicleId);
      check(truck&&!old.vehicleId,'Проверьте тягач и текущую привязку');
      d.vehicleId=truck.id;d.manualTruck=true;changes.push('Тягач · '+truck.plate);
    }
    check(changes.length,'Выберите запись из справочника');
    save(db,d);
    const description=changes.join(' / ')+' · '+note;
    db.prepare('INSERT INTO pl_batches VALUES(?,?,?,?,?,?,NULL)').run(randomUUID(),now,actor,
      JSON.stringify([{binding:true,name:'Сопоставление ПЛ '+d.number}]),JSON.stringify([{old,d}]),'[]');
    writeChange(db,d.key,actor,description,now);
  });
}

// Изменение ровно одного интервала из актуального расхождения. Остальные поля ремонта сохраняются.
export function plRepairEnd(db,body,actor,onUpdate,now=new Date().toISOString()){
  return fleetTransaction(db,()=>{
    const d=plView(db,{review:true},now).rows.find(x=>x.id===body.id);
    check(d&&d.version===body.version,'Данные изменились. Обновите карточку ПЛ');
    checkActive(d);
    const repair=d.repairs?.find(r=>r.id===body.repairId);
    check(repair,'Этот ремонт не связан с выездом по ПЛ');
    const note=clean(body.note);
    check(note&&note.length<=500,'Укажите комментарий до 500 символов');
    const end=Date.parse(body.endsAt);
    check(Number.isFinite(end)&&new Date(end).toISOString()===body.endsAt&&end>Date.parse(repair.start),
      'Окончание ремонта должно быть позже начала');
    check(end!==Date.parse(repair.end),'Время окончания не изменилось');
    const from=msk(new Date(Math.min(end,Date.parse(repair.end))).toISOString());
    const through=msk(new Date(Math.max(end,Date.parse(repair.end))-1).toISOString());
    check(from>=launchDay(db),'Нельзя изменить время до запуска ПЛ');
    check(!db.prepare('SELECT 1 FROM period_snapshots WHERE period_start<=? AND period_end>?').get(through,from),'Период закрыт');
    const result=db.prepare(`UPDATE vehicle_dispositions SET ends_at=?,updated_by=?,updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND vehicle_id=? AND kind='repair' AND ends_at=?`).run(body.endsAt,actor,repair.id,d.vehicleId,repair.end);
    check(result.changes===1,'Обновите карточку ПЛ');
    const stamp=t=>new Date(Date.parse(t)+10800000).toISOString().slice(0,19).replace('T',' ');
    writeChange(db,d.key,actor,'Окончание ремонта · '+stamp(repair.end)+' → '+stamp(body.endsAt)+' МСК · '+note,now);
    onUpdate(repair.id,{vehicleId:d.vehicleId,previousEnd:repair.end,endsAt:body.endsAt,plId:d.id,note});
    const updated=plView(db,{review:true},now).rows.find(x=>x.key===d.key);
    return {ok:true,issues:updated.issues,reviewState:updated.reviewState};
  });
}
export function plReview(db,id,note,actor,state='confirmed',version,now=new Date().toISOString()){
  return fleetTransaction(db,()=>{
    check(['pending','fixed','confirmed'].includes(state),'Выберите статус решения');
    check(clean(note)&&clean(note).length<=500,'Укажите решение до 500 символов');
    const d=plView(db,{review:true},now).rows.find(r=>r.id===id);
    check(d?.issues.length && (version?d.version===version:!d.decisions.length),'Обновите список расхождений');
    checkActive(d);
    check(d.reviewState!==state,'Этот статус уже установлен');
    check(state!=='fixed'||!d.repairs?.length,'Измените время ремонта или подтвердите данные без изменений');
    db.prepare('INSERT INTO pl_decisions VALUES(?,?,?,?,?,?,?)').run(
      d.key,d.fingerprint,now,actor,state,clean(note),JSON.stringify(d.issues));
  });
}
