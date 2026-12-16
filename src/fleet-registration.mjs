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

export function archiveVehicle(db,id,reason,user,ip,audit,check) {
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) throw Error('Укажите причину до 500 символов');
  db.exec('BEGIN IMMEDIATE');
  try {
    const snapshot = inspectVehicle(db,id);
    if (snapshot.blockers.length) throw Error('Есть связи: '+snapshot.blockers.join(', '));
    if (!check(snapshot)) throw Error('Карточка изменилась. Повторите проверку');
    db.exec(`CREATE TABLE IF NOT EXISTS annulled_vehicles (
      id TEXT PRIMARY KEY, snapshot TEXT NOT NULL, reason TEXT NOT NULL, actor TEXT, archived_at TEXT DEFAULT CURRENT_TIMESTAMP)`);
    db.prepare('INSERT INTO annulled_vehicles(id,snapshot,reason,actor) VALUES(?,?,?,?)')
      .run(id,JSON.stringify(snapshot),reason.trim(),user?.id ?? null);
    db.prepare('DELETE FROM vehicle_cards WHERE vehicle_id=?').run(id);
    if (db.prepare('DELETE FROM vehicles WHERE id=?').run(id).changes !== 1) throw Error('Ошибка аннулирования');
    audit(db,user,'annul','vehicle',id,{reason,plate:snapshot.vehicle.plate},ip);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// Согласованное исправление ошибочной регистрации 16.12.2026.
export function correct6248(db,audit) {
  const id = '2cdd5b6f-87bc-4a1d-be75-5ec22746f01e';
  const key = 'correct_6248_20261216';
  if (!db.prepare('SELECT 1 FROM vehicles WHERE id=?').get(id) ||
      db.prepare('SELECT 1 FROM app_meta WHERE key=?').get(key)) return;
  db.prepare('INSERT INTO app_meta(key,value) VALUES(?,CURRENT_TIMESTAMP)').run(key);
  archiveVehicle(db,id,'Прицеп АК 6248 58 ошибочно зарегистрирован тягачом',null,'migration-6248',audit,
    ({vehicle,card,created}) => vehicle.plate === 'ак6248 58' && vehicle.status === 'work' &&
      vehicle.updated_at === '2026-12-16 06:24:47' && created?.created_at.startsWith('2026-12-16') &&
      card?.updated_by_name === 'OnlineГИБДД' && card.sts_number && !card.vin &&
      !db.prepare('SELECT 1 FROM vehicle_cards WHERE vehicle_id<>? AND sts_number=?').get(id,card.sts_number) &&
      db.prepare("SELECT 1 FROM vehicles WHERE id=? AND plate=? AND trailer_plate=?")
        .get('8c6d780f-889b-46af-bcb9-d8e07e5dc36f','р664кр58','АК 6248 58'));
}

// Объединяем только свободную копию без истории. Основной номер сохраняет все связи.
export function mergeTrailers(db,{source,target,reason},user,ip,audit) {
  if (!source || source === target || plateKey(source) !== plateKey(target) ||
      typeof reason !== 'string' || !reason.trim() || reason.length > 500) throw Error('Проверьте номера и основание');
  db.exec('BEGIN IMMEDIATE');
  try {
    const find = db.prepare('SELECT * FROM trailers WHERE plate=?');
    const copy = find.get(source);
    const main = find.get(target);
    if (!copy || !main || copy.note || copy.out_since || main.out_since ||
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
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
