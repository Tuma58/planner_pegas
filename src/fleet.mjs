import { randomUUID, createHash } from 'node:crypto';
import { plateKey, resolveTrailer } from './fleet-registration.mjs';

const conflict = message => { throw Object.assign(new Error(message), {status:409}); };
const iso = value => new Date(value.includes('T') ? value : value.replace(' ','T')+'Z').toISOString();
const msk = value => new Date(Date.parse(value)+10800000).toISOString().slice(0,10);
export const trailerKey = value => ['','НЕТ','БЕЗПРИЦЕПА','—'].includes(plateKey(value)) ? '' : plateKey(value);

// No asynchronous work inside the lock. Can also run within a 1C import.
export function fleetTransaction(db, fn) {
  db.exec('SAVEPOINT fleet_edit');
  try {
    db.exec('UPDATE vehicles SET plate=plate WHERE 0');
    const result = fn();
    db.exec('RELEASE fleet_edit');
    return result;
  } catch (e) {
    db.exec('ROLLBACK TO fleet_edit; RELEASE fleet_edit');
    throw e;
  }
}

export function migrateFleet(db) {
  fleetTransaction(db, () => {
    // Initial observation, never a backdated move. Preserve original values for reconciliation.
    if(!db.prepare("SELECT 1 FROM app_meta WHERE key='fleet_baseline_v1'").get()) {
      const pairs=db.prepare('SELECT id,plate,trailer_plate,type_id FROM vehicles').all();
      db.prepare("INSERT INTO app_meta(key,value) VALUES('fleet_baseline_v1',?)")
        .run(JSON.stringify({at:new Date().toISOString(),pairs}));
    }
    const add = (table, field) => {
      if (!db.prepare('PRAGMA table_info('+table+')').all().some(c=>c.name===field))
        db.exec('ALTER TABLE '+table+' ADD COLUMN '+field+' TEXT');
    };
    add('trailers','fleet_uid');
    add('trailer_moves','origin');
    add('trailer_moves','failure');
    add('trailer_moves','expected_pair');
    db.exec(`UPDATE trailers SET fleet_uid=lower(hex(randomblob(16))) WHERE fleet_uid IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS trailer_uid ON trailers(fleet_uid);
      CREATE TRIGGER IF NOT EXISTS trailer_identity AFTER INSERT ON trailers
      WHEN NEW.fleet_uid IS NULL BEGIN
        UPDATE trailers SET fleet_uid=lower(hex(randomblob(16))) WHERE plate=NEW.plate;
      END;
      CREATE INDEX IF NOT EXISTS fleet_move_time ON trailer_moves(moved_at);`);
  });
}

export function registry(db) {
  const trucks = db.prepare(`SELECT v.id,v.plate,v.status,v.trailer_plate,v.in_since,v.out_since,
    v.type_id,t.name type_name FROM vehicles v LEFT JOIN vehicle_types t ON t.id=v.type_id WHERE v.sold_on IS NULL ORDER BY v.plate`).all();
  const trailers = db.prepare(`SELECT tr.plate,tr.fleet_uid,tr.out_since,tr.model,tr.type_id,t.name type_name
    FROM trailers tr LEFT JOIN vehicle_types t ON t.id=tr.type_id WHERE tr.sold_on IS NULL ORDER BY tr.plate`).all();
  const groups = new Map();
  function group(key) {
    if (!groups.has(key)) groups.set(key,{cards:[],holders:[]});
    return groups.get(key);
  }
  for (const t of trailers) group(trailerKey(t.plate)).cards.push(t);
  for (const v of trucks) if (trailerKey(v.trailer_plate)) group(trailerKey(v.trailer_plate)).holders.push(v);
  const last=new Map();
  for(const row of db.prepare(`SELECT trailer_plate,max(moved_at) at FROM trailer_moves
    WHERE applied_at IS NOT NULL AND failure IS NULL GROUP BY trailer_plate`).all()){
    const k=trailerKey(row.trailer_plate);
    if((last.get(k)||'')<row.at) last.set(k,row.at);
  }
  const attached=[], detached=[], conflicts=[];
  for (const [key,g] of groups) {
    const [card]=g.cards, [holder]=g.holders;
    const problem = !key ? 'Некорректный номер' : !card ? 'Нет карточки прицепа' :
      g.cards.length>1 ? 'Дубль карточки' : g.holders.length>1 ? 'Несколько тягачей' :
      holder?.status==='out' ? 'Закреплён за выведенным тягачом' :
      holder && card.out_since ? 'Прицеп выведен' : null;
    g.problem=problem;
    for (const c of g.cards) {
      c.holder_plate=g.holders.map(v=>v.plate).join(', ') || null;
      c.problem=problem;
    }
    const tp=card?.plate || holder?.trailer_plate;
    if (problem) conflicts.push({tp,problem,holders:g.holders.map(v=>v.plate)});
    else if (!card.out_since) {
      if (holder) attached.push({tp,plate:holder.plate,vehicle_id:holder.id});
      else detached.push({tp,at:last.get(key)||null});
    }
  }
  const revision=createHash('sha256').update(JSON.stringify([trucks,trailers])).digest('hex');
  return {trucks,trailers,groups,attached,detached,conflicts,revision};
}

export function projectCrews(db, crews) {
  if (!Object.keys(crews).length) return;
  const {trucks,groups}=registry(db);
  const sold=db.prepare(`SELECT id,plate,coalesce(out_since,substr(updated_at,1,10),sold_on) stop
    FROM vehicles WHERE sold_on IS NOT NULL`).all();
  const soldById=new Map(sold.map(v=>[v.id,v.stop]));
  const soldByPlate=new Map(sold.map(v=>[plateKey(v.plate),v.stop]));
  const byId=new Map(trucks.map(v=>[v.id,v]));
  const byPlate=new Map();
  for(const v of trucks){
    const key=plateKey(v.plate);
    byPlate.set(key,byPlate.has(key)?null:v);
  }
  for (const crew of Object.values(crews)) for (const row of crew.ts || []) {
    const stop=row.vehicleId ? soldById.get(row.vehicleId) : soldByPlate.get(plateKey(row.tyagach));
    if (stop) {
      if (!row.out || row.out>stop) row.out=stop;
      continue;
    }
    const v=row.vehicleId ? byId.get(row.vehicleId) : byPlate.get(plateKey(row.tyagach));
    if (v) {
      const group=groups.get(trailerKey(v.trailer_plate));
      Object.assign(row,{vehicleId:v.id,tyagach:v.plate,
        pricep:group?.problem ? v.trailer_plate : group?.cards[0]?.plate || '',tip:v.type_name || ''});
    }
  }
}

function ensureOpen(db, at) {
  const day=msk(iso(at));
  if (db.prepare('SELECT 1 FROM period_snapshots WHERE period_start<=? AND period_end>?').get(day,day))
    conflict('Период закрыт. Изменение сцепки запрещено');
}

function link(db, vehicleId, plate) {
  const result=db.prepare(`UPDATE vehicles SET trailer_plate=?,
    type_id=coalesce((SELECT type_id FROM trailers WHERE plate=?),type_id),
    updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(plate,plate,vehicleId);
  if (!result.changes) conflict('ТС отсутствует');
  // Drop only the truck's cached copy of the old sensors, retain the original telemetry.
  db.prepare('UPDATE vehicle_positions SET trailer_sensors_json=NULL WHERE vehicle_id=?').run(vehicleId);
}

function record(db, plate, from, to, {at,actor,origin,note=''}) {
  db.prepare(`INSERT INTO trailer_moves(id,trailer_plate,from_vehicle_id,to_vehicle_id,
    moved_by,origin,note,moved_at,applied_at) VALUES(?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)`)
    .run(randomUUID(),plate,from,to,actor || null,origin,note,at);
}

// Called inside the same transaction as the other fields of the truck.
export function changePair(db, {vehicleId,plate,actor,origin,expected,typeId}) {
  const fleet=registry(db);
  const v=fleet.trucks.find(v=>v.id===vehicleId);
  if (!v) conflict('Тягач не найден');
  const old=trailerKey(v.trailer_plate), key=trailerKey(plate);
  if (expected!==undefined && trailerKey(expected)!==old) conflict('Сцепка изменилась. Обновите карточку');
  if (old===key) return;
  const at=db.prepare('SELECT CURRENT_TIMESTAMP at').get().at;
  ensureOpen(db,at);
  const group=fleet.groups.get(key);
  const pending=db.prepare('SELECT * FROM trailer_moves WHERE applied_at IS NULL').all();
  if(pending.some(m=>[m.from_vehicle_id,m.to_vehicle_id].includes(vehicleId) ||
      [old,key].filter(Boolean).includes(trailerKey(m.trailer_plate))))
    conflict('Проверьте запланированную перецепку перед заменой');
  if (old && (fleet.groups.get(old).cards.length>1 || fleet.groups.get(old).holders.length>1))
    conflict('Неоднозначная сцепка. Требуется инвентаризация');
  if (key) {
    if (v.status==='out') conflict('Тягач выведен из эксплуатации');
    const resolved=resolveTrailer(db,plate);
    if (resolved.error || group?.problem) conflict(resolved.error || group.problem);
    if (group?.cards[0].out_since) conflict('Прицеп выведен из эксплуатации');
    if (group?.holders.length) conflict('Прицеп уже занят. Используйте перецепку');
    plate=resolved.plate;
    if (!group) db.prepare('INSERT INTO trailers(plate,type_id) VALUES(?,?)').run(plate,typeId || null);
  }
  if (old) record(db,v.trailer_plate,vehicleId,null,{at,actor,origin});
  link(db,vehicleId,key ? plate : '');
  if (key) record(db,plate,null,vehicleId,{at,actor,origin});
  refreshOwners(db,[vehicleId]);
}

// Called under the PL review transaction. Never detach the retained tractor.
export function correctDuplicate(db, fleet, plan, actor, note) {
  const at=db.prepare('SELECT CURRENT_TIMESTAMP at').get().at;
  ensureOpen(db,at);
  const ids=new Set(plan.steps.map(s=>s.id));
  const keys=new Set(plan.steps.map(s=>trailerKey(s.next)).filter(Boolean));
  const pending=db.prepare('SELECT * FROM trailer_moves WHERE applied_at IS NULL').all();
  if(pending.some(m=>ids.has(m.from_vehicle_id)||ids.has(m.to_vehicle_id)||keys.has(trailerKey(m.trailer_plate))))
    conflict('Проверьте запланированную перецепку перед исправлением');
  const info={at,actor,origin:'Сверка прицепов',note};
  for(const s of plan.steps){
    if(s.id===plan.keep)continue;
    const next=fleet.groups.get(trailerKey(s.next));
    if(s.next&&(!next||next.problem||next.holders.length||next.cards[0].out_since))
      conflict('Прицеп для замены недоступен');
    record(db,plan.plate,s.id,null,info);
    link(db,s.id,s.next);
    if(s.next)record(db,s.next,null,s.id,info);
  }
  refreshOwners(db,[...ids]);
}


// Интерактивная сверка. Автоматические миграции по-прежнему используют
// строгий mergeTrailers без переноса связей.
function mergeSnapshot(db,plate) {
  const key=trailerKey(plate);
  const fleet=registry(db), group=fleet.groups.get(key);
  if(!key||!group||group.cards.length!==2)conflict('Нужны ровно две карточки одного номера. Обновите список');
  if(db.prepare('SELECT plate FROM trailers WHERE sold_on IS NOT NULL').all().some(c=>trailerKey(c.plate)===key))
    conflict('В архиве есть проданный прицеп с тем же номером. Сверьте историю');
  const cards=group.cards.map(c=>db.prepare('SELECT * FROM trailers WHERE plate=?').get(c.plate));
  const {holders}=group;
  if(cards.some(c=>c.out_since||c.sold_on)||holders.some(v=>v.status==='out'))
    conflict('Проверьте статус прицепа и тягачей');
  for(const [field,label] of [['vin','VIN'],['sts_number','СТС']]){
    const values=cards.map(c=>plateKey(c[field])).filter(Boolean);
    if(new Set(values).size>1)conflict('Разные '+label+'. Сверьте документы до объединения');
  }
  const ids=new Set(holders.map(v=>v.id));
  const all=db.prepare('SELECT * FROM trailer_moves').all();
  if(all.some(m=>!m.applied_at&&(trailerKey(m.trailer_plate)===key||ids.has(m.from_vehicle_id)||ids.has(m.to_vehicle_id))))
    conflict('Проверьте запланированную перецепку');
  const moves=all.filter(m=>trailerKey(m.trailer_plate)===key);
  const fines=db.prepare('SELECT bill_id,trailer_plate FROM gibdd_fines WHERE trailer_plate IS NOT NULL').all()
    .filter(x=>trailerKey(x.trailer_plate)===key);
  const open=db.prepare("SELECT doc FROM pl_docs WHERE json_extract(doc,'$.end') IS NULL").all()
    .map(r=>JSON.parse(r.doc)).filter(d=>trailerKey(d.trailer)===key||ids.has(d.vehicleId));
  const owners=new Set(open.filter(d=>trailerKey(d.trailer)===key).map(d=>d.vehicleId));
  if(owners.size>1||[...owners].some(id=>!ids.has(id)))
    conflict('Открытые ПЛ указывают на разные тягачи или другую сцепку. Сначала сверьте ПЛ');
  const choices=holders.filter(v=>(!owners.size||owners.has(v.id))&&
    !open.some(d=>d.vehicleId===v.id&&d.trailer&&trailerKey(d.trailer)!==key));
  if(holders.length&&!choices.length)conflict('Текущая сцепка противоречит открытому ПЛ');
  const preview={
    cards:group.cards.map(c=>({plate:c.plate,model:c.model,type:c.type_name,typeId:c.type_id})),
    holders:holders.map(v=>({id:v.id,truck:v.plate,plate:v.trailer_plate,allowed:choices.includes(v),
      documents:open.filter(d=>d.vehicleId===v.id).map(d=>d.number)})),
    moves:moves.length,fines:fines.length,
    token:createHash('sha256').update(JSON.stringify([cards,holders,open,moves,fines])).digest('hex')
  };
  return {cards,holders,choices,preview,moves,fines};
}

export function previewTrailerMerge(db,plate) {
  return mergeSnapshot(db,plate).preview;
}

export function applyTrailerMerge(db,body,user,ip,audit,invalidate=()=>{}) {
  return fleetTransaction(db,()=>{
    const {cards,holders,choices,preview,moves,fines}=mergeSnapshot(db,body.target);
    if(!body.token||body.token!==preview.token)conflict('Данные изменились. Повторите сверку');
    const main=cards.find(c=>c.plate===body.target),copy=cards.find(c=>c.plate===body.source);
    if(!main||!copy||main===copy)conflict('Проверьте выбор карточек');
    const reason=typeof body.reason==='string'?body.reason.trim():'';
    if(!reason||reason.length>500)conflict('Укажите основание до 500 символов');
    const keep=choices.find(v=>v.id===body.keep);
    if(holders.length?!keep:body.keep)conflict('Выберите тягач по открытым ПЛ');
    const choose=(field,value,label)=>{
      const values=new Set(cards.map(c=>c[field]).filter(Boolean));
      if(!values.size)return null;
      if(!values.has(value))conflict('Выберите '+label+' из карточек');
      return value;
    };
    const model=choose('model',body.model,'модель'),type=choose('type_id',body.typeId,'тип кузова');
    const note=[...new Set([main.note,copy.note].filter(Boolean))].join('\n');
    const at=db.prepare('SELECT CURRENT_TIMESTAMP at').get().at;
    ensureOpen(db,at);
    const target=main.plate;
    const move=db.prepare('UPDATE trailer_moves SET trailer_plate=? WHERE id=?');
    const fine=db.prepare('UPDATE gibdd_fines SET trailer_plate=? WHERE bill_id=?');
    for(const m of moves)if(m.trailer_plate!==target)move.run(target,m.id);
    for(const f of fines)if(f.trailer_plate!==target)fine.run(target,f.bill_id);
    db.prepare(`UPDATE trailers SET model=?,type_id=?,vin=?,sts_number=?,note=?,updated_at=CURRENT_TIMESTAMP
      WHERE plate=?`).run(model,type,main.vin||copy.vin||null,main.sts_number||copy.sts_number||null,note,target);
    for(const v of holders){
      if(v!==keep)record(db,target,v.id,null,{at,actor:user.id,origin:'Объединение прицепов',note:reason});
      link(db,v.id,v===keep?target:'');
      invalidate(v.id);
    }
    db.prepare('DELETE FROM trailers WHERE plate=?').run(copy.plate);
    refreshOwners(db,holders.map(v=>v.id));
    audit(db,user,'merge','trailer',target,{reason,copy,main,holders,keep:keep?.plate,model,type,
      moves:moves.map(m=>[m.id,m.trailer_plate]),fines:fines.map(f=>[f.bill_id,f.trailer_plate])},ip);
    return {plate:target,truck:keep?.plate||null,moves:moves.length,fines:fines.length};
  });
}

export function moveTrailer(db, body, actor, plan=null) {
  return fleetTransaction(db,()=>{
    const fleet=registry(db);
    if (body.revision && body.revision!==fleet.revision) conflict('Состав парка изменился. Откройте подбор заново');
    const key=trailerKey(body.trailerPlate), group=fleet.groups.get(key);
    if (!group || group.problem) conflict(group?.problem || 'Прицеп не найден в реестре');
    const [card]=group.cards,[holder]=group.holders, plate=card.plate;
    if (card.out_since) conflict('Прицеп выведен из эксплуатации');
    const target=body.toVehicleId ? fleet.trucks.find(v=>v.id===body.toVehicleId) :
      body.toVehiclePlate ? fleet.trucks.find(v=>plateKey(v.plate)===plateKey(body.toVehiclePlate)) : null;
    if ((body.toVehicleId || body.toVehiclePlate) && !target) conflict('Тягач не найден');
    if (target?.status==='out') conflict('Тягач выведен из эксплуатации');
    if (holder?.id===target?.id) conflict(target?'Прицеп уже на этой сцепке':'Прицеп уже свободен');
    const old=trailerKey(target?.trailer_plate);
    if(body.swap && (!holder || !target || !old)) conflict('Для обмена нужны две полные сцепки');
    const previous=fleet.groups.get(old);
    if (previous?.problem) conflict(previous.problem+' у приёмника');
    const pair=JSON.stringify([holder?.id || null,old]);
    if (plan?.expected_pair && plan.expected_pair!==pair) conflict('Сцепка изменилась после планирования');
    const raw=plan?'':String(body.movedAt || '').trim();
    const ms=plan ? Date.parse(iso(plan.moved_at)) : !raw ? Date.now() :
      Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(raw)?raw+'T00:00:00+03:00':raw);
    if (!Number.isFinite(ms) || (raw.length===10 && msk(new Date(ms).toISOString())!==raw)) conflict('Проверьте дату');
    if(plan && ms>Date.now()) conflict('Время плановой перецепки ещё не наступило');
    const at=new Date(ms).toISOString().slice(0,19).replace('T',' ');
    ensureOpen(db,at);
    for(const v of [holder,target]) if(v?.in_since && v.in_since>msk(iso(at))) conflict('Дата раньше ввода ТС');
    const note=String(body.note || '').slice(0,200);
    const relevant=db.prepare(`SELECT * FROM trailer_moves WHERE failure IS NULL AND (applied_at IS NULL
      OR datetime(moved_at)>datetime(?))`).all(at).filter(m=>m.id!==plan?.id &&
      ([key,old].filter(Boolean).includes(trailerKey(m.trailer_plate)) ||
       [holder?.id,target?.id].filter(Boolean).some(id=>id===m.from_vehicle_id || id===m.to_vehicle_id)));
    if (relevant.some(m=>m.applied_at)) conflict('Есть более поздняя перецепка. Проверьте историю');
    if (relevant.some(m=>!m.applied_at)) conflict('Есть пересекающаяся плановая перецепка');
    if (!plan && ms>Date.now()) {
      if (!target || body.swap) conflict('Для плановой перецепки выберите тягач без обмена');
      db.prepare(`INSERT INTO trailer_moves(id,trailer_plate,from_vehicle_id,to_vehicle_id,note,moved_by,moved_at,origin,expected_pair)
        VALUES(?,?,?,?,?,?,?,'План',?)`).run(randomUUID(),plate,holder?.id || null,target.id,note,actor,at,pair);
      return {ok:true,planned:true,moved:plate+' → '+target.plate+' с '+msk(iso(at))};
    }
    const info={at,actor,note,origin:plan?'План':body.source==='schedule'?'График':'Ресурс'};
    if (holder) link(db,holder.id,'');
    if (old) {
      const displaced=previous.cards[0].plate;
      const swap=body.swap && holder;
      if (swap) link(db,holder.id,displaced);
      record(db,displaced,target.id,swap?holder.id:null,info);
    }
    if (target) link(db,target.id,plate);
    refreshOwners(db,[holder?.id,target?.id].filter(Boolean));
    if (plan) {
      if (!db.prepare(`UPDATE trailer_moves SET from_vehicle_id=?,applied_at=CURRENT_TIMESTAMP
        WHERE id=? AND applied_at IS NULL`).run(holder?.id || null,plan.id).changes) conflict('План уже обработан');
    } else record(db,plate,holder?.id || null,target?.id || null,info);
    return {ok:true,planned:false,moved:plate+': '+(holder?.plate || 'свободен')+' → '+(target?.plate || 'отцеплен'),
      trailerPlate:plate,from:holder?.plate || null,to:target?.plate || null,vehicleId:target?.id || holder?.id};
  });
}

// Group both sides of a swap before building half-open intervals.
// No event is invented for the original assignment.
export function fleetTimeline(db) {
  const {trucks,groups,revision}=registry(db);
  // Архивные дорожки нужны истории перецепок и карточкам завершённых рейсов.
  const sold=db.prepare('SELECT id,plate,status,trailer_plate FROM vehicles WHERE sold_on IS NOT NULL').all();
  trucks.push(...sold);
  const current=Object.create(null), lanes=Object.create(null), byId=new Map(), history=new Map();
  for (const v of trucks) {
    const group=groups.get(trailerKey(v.trailer_plate));
    const trailer=group?.holders.length===1 && !group.problem ? group.cards[0].plate : v.trailer_plate || '';
    current[v.plate]={id:v.id,trailer,type:v.type_name,status:v.status,problem:group?.problem || null};
    byId.set(v.id,v.plate);
    history.set(v.id,new Map());
  }
  const moves=db.prepare(`SELECT * FROM trailer_moves WHERE failure IS NULL AND note NOT LIKE '%[не применена:%'
    ORDER BY datetime(moved_at),rowid`).all();
  for (const move of moves) {
    if (!move.applied_at) continue;
    const at=iso(move.moved_at);
    for (const id of [move.from_vehicle_id,move.to_vehicle_id]) {
      const events=history.get(id);
      if(!events) continue;
      const event=events.get(at) || {from:at,trailer:''};
      if (id===move.to_vehicle_id) event.trailer=move.trailer_plate;
      else event.previous=move.trailer_plate;
      events.set(at,event);
    }
  }
  const baseline=JSON.parse(db.prepare("SELECT value FROM app_meta WHERE key='fleet_baseline_v1'").get()?.value || '{}');
  const originals=new Map((baseline.pairs || []).map(v=>[v.id,v.trailer_plate || '']));
  for(const [id,events] of history) {
    const plate=byId.get(id),actual=current[plate];
    const list=[...events.values()];
    if(originals.has(id) && (!list.length || list[0].from>baseline.at) &&
       trailerKey(originals.get(id))===trailerKey(list.length ? list[0].previous : actual.trailer)){
      list.unshift({from:baseline.at,trailer:originals.get(id),observed:true});
    }
    const lane=[{from:null,to:list[0]?.from || null,trailer:list[0]?.previous || (!list.length?actual.trailer:''),uncertain:true}];
    list.forEach((event,i)=>{
      const next=list[i+1];
      const diverged=trailerKey(event.trailer)!==trailerKey(next ? next.previous : actual.trailer);
      lane.push({from:event.from,to:next?.from || null,observed:event.observed,
        trailer:!next?actual.trailer:event.trailer,
        uncertain:diverged || Boolean(actual.problem)});
    });
    lanes[plate]=lane;
  }
  for (const m of moves) {
    if (m.applied_at) continue;
    const at=iso(m.moved_at), target=byId.get(m.to_vehicle_id);
    if(!target || !lanes[target] || current[target].status==='out') continue;
    for(const [plate,lane] of Object.entries(lanes)) {
      if(plate!==target && trailerKey(lane.at(-1).trailer)!==trailerKey(m.trailer_plate)) continue;
      lane.at(-1).to=at;
      lane.push({from:at,to:null,trailer:plate===target?m.trailer_plate:'',planned:true});
    }
  }
  for (const v of sold) delete current[v.plate];
  return {asOf:new Date().toISOString(),current,lanes,revision};
}

export function trailerAt(timeline, plate, time) {
  const t=Date.parse(time);
  if (!Number.isFinite(t)) return null;
  const seg=timeline.lanes[plate]?.find(s=>(!s.from || Date.parse(s.from)<=t) && (!s.to || t<Date.parse(s.to)));
  return !seg || seg.uncertain || seg.planned ? null : seg.trailer;
}

// Physical IMEIs stay with the equipment. Only the current owner projection changes.
export function trailerSensors(db) {
  const {groups}=registry(db);
  const positions=db.prepare('SELECT imei,number,sensors_json FROM trailer_positions').all();
  const byKey=new Map(), byTruck=new Map(), owner=new Map();
  for(const p of positions) {
    const key=trailerKey(p.number);
    if(key) byKey.set(key,byKey.has(key)?null:p);
  }
  for(const [key,g] of groups) {
    const p=byKey.get(key), v=g.holders[0];
    if(!p || !v || g.problem) continue;
    owner.set(p.imei,v.id);
    byTruck.set(v.id,p);
  }
  return {owner,byTruck};
}

export function projectTripFleet(db, rows) {
  if(!rows.length) return rows;
  const timeline=fleetTimeline(db);
  for (const row of rows) {
    if(!['unloaded','done','paid','rejected'].includes(row.status)) continue;
    const when=row.unloaded_at || row.ends_at;
    row.trailer_plate=trailerAt(timeline,row.vehicle_plate,when);
    row.trailerHistoryKnown=row.trailer_plate!==null;
  }
  return rows;
}

function refreshOwners(db,ids) {
  const {byTruck}=trailerSensors(db);
  for (const id of ids) {
    const sensor=byTruck.get(id);
    db.prepare('UPDATE trailer_positions SET vehicle_id=NULL WHERE vehicle_id=?').run(id);
    db.prepare(`UPDATE vehicle_trackers SET trailer_imei=?, trailer_number=?,
      trailer_agent_id=CASE WHEN trailer_imei=? THEN trailer_agent_id ELSE NULL END WHERE vehicle_id=?`)
      .run(sensor?.imei ?? null,sensor?.number ?? null,sensor?.imei ?? null,id);
  }
  for(const id of ids) if(byTruck.has(id))
    db.prepare('UPDATE trailer_positions SET vehicle_id=? WHERE imei=?').run(id,byTruck.get(id).imei);
}
