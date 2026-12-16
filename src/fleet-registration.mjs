import { normCdi } from './gibdd.mjs';
import { createHash } from 'node:crypto';

const letters = Object.fromEntries([...'ABEKMHOPCTYX'].map((c,i) => [c,'АВЕКМНОРСТУХ'[i]]));
export function plateKey(value) {
  return String(value ?? '').toUpperCase().replace(/[\s-]/g,'').replace(/[ABEKMHOPCTYX]/g,c => letters[c]);
}

export function checkTruck(db, plate, exceptId) {
  const key = plateKey(plate);
  if (!key) return 'Укажите госномер тягача';
  if (/^[А-ЯA-Z]{2}\d{6,7}$/.test(key)) return 'Формат номера прицепа. Проверьте категорию ТС';
  if (db.prepare('SELECT plate FROM trailers').all().some(t => plateKey(t.plate) === key))
    return 'Номер зарегистрирован в справочнике прицепов';
  const fleet = db.prepare('SELECT id,plate,trailer_plate FROM vehicles').all();
  if (fleet.some(v => plateKey(v.trailer_plate) === key)) return 'Номер занят прицепом в сцепке';
  if (fleet.some(v => v.id !== exceptId && plateKey(v.plate) === key)) return 'Тягач с таким номером уже зарегистрирован';
}

export function resolveTrailer(db, input) {
  const raw = String(input ?? '').trim();
  const key = plateKey(raw);
  if (!key || key === 'БЕЗПРИЦЕПА') return {plate:''};
  if (/^[А-ЯA-Z]\d{3}[А-ЯA-Z]{2}\d{2,3}$/.test(key)) return {error:'Указан номер тягача вместо прицепа'};
  if (db.prepare('SELECT plate FROM vehicles').all().some(v => plateKey(v.plate) === key))
    return {error:'Номер прицепа занят тягачом'};
  const matches = db.prepare('SELECT plate FROM trailers').all().filter(t => plateKey(t.plate) === key);
  if (matches.length > 1 && !matches.some(t => t.plate === raw))
    return {error:'Несколько записей прицепа. Выберите точный номер из реестра'};
  return {plate:matches.length === 1 ? matches[0].plate : raw};
}

const quote = name => '"' + name.replaceAll('"','""') + '"';
export function inspectVehicle(db,id) {
  const vehicle = db.prepare('SELECT * FROM vehicles WHERE id=?').get(id);
  if (!vehicle) throw Error('ТС отсутствует в парке');
  const card = db.prepare('SELECT * FROM vehicle_cards WHERE vehicle_id=?').get(id) || null;
  const blockers = [];
  if (vehicle.external_id) blockers.push('Связь с внешней системой');
  if (vehicle.driver_name || vehicle.trailer_plate) blockers.push('Закреплён водитель или прицеп');
  // Проверяем также каскадные ссылки и старые таблицы без внешнего ключа.
  for (const {name} of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
    if (name === 'vehicle_cards') continue;
    const table = quote(name);
    const columns = db.prepare('PRAGMA table_info('+table+')').all().map(c=>c.name);
    const keys = new Set(columns.filter(c=>/(^|_)(vehicle|truck|tractor)_id$/.test(c)));
    for (const fk of db.prepare('PRAGMA foreign_key_list('+table+')').all()) {
      if (fk.table === 'vehicles') keys.add(fk.from);
    }
    if (name === 'outbox') keys.add('entity_id');
    if (!keys.size) continue;
    const where = [...keys].map(k=>quote(k)+'=?').join(' OR ');
    const count = db.prepare('SELECT COUNT(*) n FROM '+table+' WHERE '+where).get(...Array(keys.size).fill(id)).n;
    if (count) blockers.push(name+' ('+count+')');
  }
  const created = db.prepare(`SELECT a.created_at,u.full_name FROM audit_log a LEFT JOIN users u ON u.id=a.user_id
    WHERE a.entity='vehicle' AND a.entity_id=? AND a.action='create' ORDER BY a.created_at LIMIT 1`).get(id);
  const fingerprint = createHash('sha256').update(JSON.stringify([vehicle,card])).digest('hex');
  return {vehicle,card,blockers,created,fingerprint};
}

export function archiveVehicle(db,id,reason,user,ip,audit,check,history=null) {
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) throw Error('Укажите причину до 500 символов');
  db.exec('SAVEPOINT fleet_action');
  try {
    const snapshot = inspectVehicle(db,id);
    if (history) {
      snapshot.history = history;
      snapshot.blockers = snapshot.blockers.filter(item=>item !== 'joint_signals ('+history.signals.length+')');
    }
    if (snapshot.blockers.length) throw Error('Есть связи: '+snapshot.blockers.join(', '));
    if (!check(snapshot)) throw Error('Карточка изменилась. Повторите проверку');
    db.exec(`CREATE TABLE IF NOT EXISTS annulled_vehicles (
      id TEXT PRIMARY KEY, snapshot TEXT NOT NULL, reason TEXT NOT NULL, actor TEXT, archived_at TEXT DEFAULT CURRENT_TIMESTAMP)`);
    db.prepare('INSERT INTO annulled_vehicles(id,snapshot,reason,actor) VALUES(?,?,?,?)')
      .run(id,JSON.stringify(snapshot),reason.trim(),user?.id ?? null);
    db.prepare('DELETE FROM vehicle_cards WHERE vehicle_id=?').run(id);
    if (db.prepare('DELETE FROM vehicles WHERE id=?').run(id).changes !== 1) throw Error('Ошибка аннулирования');
    audit(db,user,'annul','vehicle',id,{reason,plate:snapshot.vehicle.plate},ip);
    db.exec('RELEASE fleet_action');
  } catch (error) {
    db.exec('ROLLBACK TO fleet_action; RELEASE fleet_action');
    throw error;
  }
}

// Согласованное исправление ошибочной регистрации 16.12.2026.
export function correct6248(db,audit) {
  const id = '2cdd5b6f-87bc-4a1d-be75-5ec22746f01e';
  if (!db.prepare('SELECT 1 FROM vehicles WHERE id=?').get(id)) return;
  const source = 'АК6248 58';
  const target = 'АК 6248 58';
  const reason = 'Прицеп АК 6248 58 ошибочно зарегистрирован тягачом';
  db.exec('BEGIN IMMEDIATE');
  try {
    const {vehicle,card,created} = inspectVehicle(db,id);
    const holder = db.prepare('SELECT * FROM vehicles WHERE id=?').get('8c6d780f-889b-46af-bcb9-d8e07e5dc36f');
    if (vehicle.plate !== 'ак6248 58' || vehicle.status !== 'work' ||
        vehicle.updated_at !== '2026-12-16 06:24:47' || !created?.created_at.startsWith('2026-12-16') ||
        card?.updated_by_name !== 'OnlineГИБДД' || !card.sts_number || card.vin ||
        holder?.plate !== 'р664кр58' || holder.trailer_plate !== target)
      throw Error('Изменилась карточка или сцепка 6248');
    const sts = normCdi(card.sts_number);
    const other = db.prepare(`SELECT sts_number FROM vehicle_cards WHERE vehicle_id<>?
      UNION ALL SELECT sts_number FROM trailers WHERE plate<>?`).all(id,target);
    if (!sts || other.some(row=>normCdi(row.sts_number)===sts)) throw Error('Конфликт СТС');
    const fines = db.prepare('SELECT * FROM gibdd_fines WHERE vehicle_id=?').all(id);
    const total = fines.reduce((sum,row)=>sum+Math.round(row.amount*100),0);
    if (fines.length !== 13 || total !== 975000 ||
        fines.some(f=>f.status!=='payed' || normCdi(f.auto_cdi)!==sts || plateKey(f.plate)!==plateKey(target)))
      throw Error('Проверьте состав постановлений 6248');
    const signals = db.prepare('SELECT * FROM joint_signals WHERE vehicle_id=?').all(id);
    if (signals.some(row=>row.joint_key!=='drv_log')) throw Error('Другие сигналы по 6248');
    const main = db.prepare('SELECT * FROM trailers WHERE plate=?').get(target);
    if (!main || main.out_since || (main.sts_number && normCdi(main.sts_number)!==sts))
      throw Error('Проверьте оригинал прицепа');
    const moves = db.prepare('SELECT * FROM trailer_moves WHERE trailer_plate=?').all(source);
    if (moves.some(move=>!move.applied_at)) throw Error('Есть запланированная перецепка 6248');
    db.prepare('UPDATE trailer_moves SET trailer_plate=? WHERE trailer_plate=?').run(target,source);
    mergeTrailers(db,{source,target,reason},null,'migration-6248',audit);
    db.prepare('UPDATE trailers SET sts_number=? WHERE plate=?').run(card.sts_number,target);
    db.prepare('UPDATE gibdd_fines SET vehicle_id=NULL,trailer_plate=?,plate=? WHERE vehicle_id=?').run(target,target,id);
    db.prepare(`UPDATE joint_signals SET closed_at=CURRENT_TIMESTAMP,close_reason=?
      WHERE vehicle_id=? AND closed_at IS NULL`).run(reason,id);
    // Сохраняем исходную связь закрытых сигналов в архиве вместе с карточкой.
    archiveVehicle(db,id,reason,null,'migration-6248',audit,()=>true,{fines,signals,moves});
    audit(db,null,'transfer_fines','trailer',target,{reason,count:fines.length,from:id},'migration-6248');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// Объединяем только свободную копию без истории. Основной номер сохраняет все связи.
export function mergeTrailers(db,{source,target,reason},user,ip,audit) {
  if (!source || source === target || plateKey(source) !== plateKey(target) ||
      typeof reason !== 'string' || !reason.trim() || reason.length > 500) throw Error('Проверьте номера и основание');
  db.exec('SAVEPOINT fleet_action');
  try {
    const find = db.prepare('SELECT * FROM trailers WHERE plate=?');
    const copy = find.get(source);
    const main = find.get(target);
    if (!copy || !main || copy.vin || copy.sts_number || copy.note || copy.out_since || main.out_since ||
        (copy.model && main.model && copy.model !== main.model) || copy.type_id !== main.type_id)
      throw Error('Проверьте модели, типы и статус прицепов');
    const tables = db.prepare(`SELECT DISTINCT m.name FROM sqlite_master m,pragma_table_info(m.name) c
      WHERE m.type='table' AND c.name='trailer_plate'`).all();
    for (const {name} of tables) {
      if (db.prepare('SELECT 1 FROM '+quote(name)+' WHERE trailer_plate=? LIMIT 1').get(source))
        throw Error('Сначала разберите связи прицепа: '+name);
    }
    if (copy.model && !main.model)
      db.prepare('UPDATE trailers SET model=?,updated_at=CURRENT_TIMESTAMP WHERE plate=?').run(copy.model,target);
    db.prepare('DELETE FROM trailers WHERE plate=?').run(source);
    audit(db,user,'merge','trailer',target,{copy,main,reason},ip);
    db.exec('RELEASE fleet_action');
  } catch (error) {
    db.exec('ROLLBACK TO fleet_action; RELEASE fleet_action');
    throw error;
  }
}
