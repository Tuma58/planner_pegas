import { registry,trailerKey } from './fleet.mjs';
import { plateKey } from './fleet-registration.mjs';

function grouped(db,sql) {
  return new Map(db.prepare(sql).all().map(row => [row.id,row]));
}

export function fleetInventory(db, money) {
  const trucks = db.prepare(`SELECT v.id,v.plate,v.status,v.in_since,v.external_id,v.trailer_plate,
    v.driver_name,c.sts_number,c.vin,t.pilot_number FROM vehicles v
    LEFT JOIN vehicle_cards c ON c.vehicle_id=v.id LEFT JOIN vehicle_trackers t ON t.vehicle_id=v.id WHERE v.sold_on IS NULL`).all();
  const trailers = db.prepare('SELECT plate,model,out_since,sts_number,vin FROM trailers WHERE sold_on IS NULL').all();
  const trips = grouped(db,"SELECT vehicle_id id,count(*) n FROM trips WHERE status<>'rejected' GROUP BY vehicle_id");
  const motion = grouped(db,'SELECT vehicle_id id,max(day) day FROM vehicle_daily_runs WHERE km>0 OR can_km>0 GROUP BY vehicle_id');
  const costs = money ? grouped(db,'SELECT vehicle_id id,sum(amount) amount FROM expenses GROUP BY vehicle_id') : new Map();
  const repairs = grouped(db,'SELECT vehicle_id id,count(*) n FROM repair_orders GROUP BY vehicle_id');
  const moves = grouped(db,'SELECT trailer_plate id,count(*) n FROM trailer_moves GROUP BY trailer_plate');
  const fines = grouped(db,`SELECT coalesce(vehicle_id,trailer_plate) id,count(*) n,sum(amount) amount,
    sum(CASE WHEN status='nopayed' THEN 1 ELSE 0 END) unpaid FROM gibdd_fines
    WHERE vehicle_id IS NOT NULL OR trailer_plate IS NOT NULL GROUP BY coalesce(vehicle_id,trailer_plate)`);
  const {groups}=registry(db);
  const scheduled=new Map();
  for(const {body} of db.prepare('SELECT body FROM schedule_crews').all()){
    try{ for(const v of JSON.parse(body).ts || []) scheduled.set(plateKey(v.tyagach),v.pricep); }
    catch { /* a damaged crew cannot provide a reliable association */ }
  }
  const issues = new Map();
  const rows = [...trucks,...trailers];
  for (const row of rows) issues.set(row,[]);
  for (const [field,label] of [['plate','госномер'],['vin','VIN'],['sts_number','СТС'],['external_id','ID 1С']]) {
    const groups = new Map();
    for (const row of rows) {
      const key = field==='external_id' ? row[field] : plateKey(row[field]);
      if (!key) continue;
      if (!groups.has(key)) groups.set(key,[]);
      groups.get(key).push(row);
    }
    for (const group of groups.values()) {
      if (group.length<2) continue;
      for (const row of group) issues.get(row).push('Дубль: '+label+' · сверить с '+group.filter(x=>x!==row).map(x=>x.plate).join(', '));
    }
  }
  const mismatches = new Set();
  const byId = new Map(rows.map(row=>[row.id || row.plate,row]));
  for (const fine of db.prepare('SELECT DISTINCT vehicle_id,trailer_plate,plate,auto_cdi FROM gibdd_fines').all()) {
    const owner = fine.vehicle_id || fine.trailer_plate;
    if (!owner) continue;
    const row = byId.get(owner);
    if (row && (plateKey(fine.auto_cdi)!==plateKey(row.sts_number) || plateKey(fine.plate)!==plateKey(row.plate))) mismatches.add(owner);
  }
  return rows.map(row=>{
    const warnings=issues.get(row);
    const key=row.id || row.plate;
    const active=row.id ? row.status!=='out' : !row.out_since;
    const group=groups.get(trailerKey(row.id ? row.trailer_plate : row.plate));
    const holder=group?.cards.length>1
      ? group.holders.find(v=>v.trailer_plate===row.plate) : group?.holders[0];
    if(group?.problem) warnings.push(group.problem);
    if(row.id && scheduled.has(plateKey(row.plate)) &&
      trailerKey(scheduled.get(plateKey(row.plate)))!==trailerKey(row.trailer_plate))
      warnings.push('В старой копии графика другой прицеп. Для отображения используется реестр');
    const plate=plateKey(row.plate);
    if (row.id ? !/^[А-Я]\d{3}[А-Я]{2}\d{2,3}$/.test(plate) : !/^[А-Я]{2}\d{6,7}$/.test(plate))
      warnings.push('Проверить формат и категорию номера');
    if (!row.vin) warnings.push('Уточнить VIN');
    if (!row.sts_number) warnings.push('Уточнить СТС');
    if (mismatches.has(key)) warnings.push('Сверить СТС и номер с ГИБДД');
    if (row.id && active) {
      if (!row.driver_name) warnings.push('Нет водителя');
      if (!trips.has(key)) warnings.push('Нет рейсов');
      if (!motion.has(key)) warnings.push('Нет данных о движении');
      if (!row.external_id) warnings.push('Нет привязки к 1С');
      if (!row.pilot_number) warnings.push('Нет номера Pilot');
      else if (!plateKey(row.pilot_number).includes(plate)) warnings.push('Сверить номер Pilot');
      if (!row.in_since) warnings.push('Уточнить дату ввода');
    }
    if (!row.id && !holder && !moves.has(key)) warnings.push('Нет сцепки и перецепок');
    const fine=fines.get(key);
    return {id:row.id,plate:row.plate,kind:row.id?'Тягач':'Прицеп',active,warnings,
      linked:row.id?row.trailer_plate:holder?.plate,model:row.model,hasSts:Boolean(row.sts_number),
      since:row.in_since,lastMotion:motion.get(key)?.day,operations:row.id?trips.get(key)?.n||0:moves.get(key)?.n||0,
      repairs:repairs.get(key)?.n||0,expenses:costs.get(key)?.amount,
      fineCount:fine?.n||0,unpaid:fine?.unpaid||0,amount:money?fine?.amount:undefined};
  });
}

export function fleetJournal(db) {
  const actions = {create:'Создание',update:'Изменение',vehicle_card_update:'Реквизиты',annul:'Аннулирование',
    merge:'Объединение',transfer_fines:'Перенос постановлений',commission:'Ввод',withdraw:'Вывод',restore:'Возврат'};
  const select = table => `SELECT created_at,action,entity,entity_id,details_json,user_id,ip FROM ${table}
    WHERE entity IN ('vehicle','trailer') AND action IN (${Object.keys(actions).map(()=>'?').join(',')})`;
  const events=db.prepare(`SELECT a.*,u.full_name,v.plate current_plate,v.in_since FROM
    (${select('audit_log')} UNION ALL ${select('audit_log_archive')}) a
    LEFT JOIN users u ON u.id=a.user_id LEFT JOIN vehicles v ON v.id=a.entity_id
    ORDER BY a.created_at DESC`).all(...Object.keys(actions),...Object.keys(actions));
  const names=new Map();
  return events.map(event=>{
    let info={};
    try { info=JSON.parse(event.details_json)||{}; } catch { /* старое событие */ }
    const trailer=event.entity==='trailer';
    const plate=trailer?event.entity_id:info.plate || names.get(event.entity_id) || event.current_plate;
    if (plate) names.set(event.entity_id,info.previousPlate || plate);
    const system=event.ip==='inventory-20261216'?'Система · инвентаризация':event.ip==='migration-6248'?'Система · исправление 6248':info.source==='1C'?'1С':'Нет сведений';
    return {at:event.created_at,plate:plate||'Нет сведений',kind:trailer?'Прицеп':'Тягач',
      action:actions[event.action],author:event.full_name || system,
      date:info.inSince || info.outSince || (event.action==='create'?event.in_since:null),
      detail:event.action==='merge'&&info.copy?.plate
        ? [info.copy.plate+' → '+plate,info.keep,info.reason].filter(Boolean).join(' · ')
        : info.reason || info.copy?.plate || ''};
  });
}
