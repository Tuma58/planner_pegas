// Новый график работы и закрепления водителей (перестройка Ресурса,
// этап 1, утверждён руководителем 17.09.2026). Страница — перенесённый
// прототип руководителя (src/pages/schedule.html|js); хранение — экипаж
// целиком JSON-блоком (schedule_crews) + журнал правок (schedule_log);
// обмен — протокол прототипа: POST /api/schedule/sync
// {since, crews{}, remove[], log[]} → {rev, crews с rev>since, log}.
// Экипаж: {id, ts:[{id,tyagach,pricep,tip,filial,crew}],
//          drv:[{id,fio,tel,crew,filial,ts,rezhim,logist,vac,plan{},fact{}}]}.
// Нормализация в таблицы планера — этап 2 (мосты), сейчас блок автономен:
// оперативная работа старой вкладки не задета ничем.
import { projectCrews } from './fleet.mjs';
import { randomUUID } from 'node:crypto';

const metaGet = (db, key) => db.prepare('SELECT value FROM app_meta WHERE key=?').get(key)?.value;
const metaSet = (db, key, value) => db.prepare(`INSERT INTO app_meta(key,value) VALUES(?,?)
  ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, String(value));

// Один вызов обмена: принять изменения клиента (last-write-wins по
// экипажу), вернуть чужие изменения после since. Всё одной транзакцией.
export function applyScheduleSync(db, body = {}, userId = null) {
  const since = Number(body.since) || 0;
  const crews = body.crews && typeof body.crews === 'object' ? body.crews : {};
  const remove = Array.isArray(body.remove) ? body.remove : [];
  const log = Array.isArray(body.log) ? body.log : [];
  for (const [id, crew] of Object.entries(crews)) {
    if (!crew || typeof crew !== 'object' || !Array.isArray(crew.ts) || !Array.isArray(crew.drv)) {
      throw Object.assign(new Error(`Экипаж ${id}: ожидаю {id, ts[], drv[]}`), { status: 422 });
    }
  }
  db.exec('BEGIN IMMEDIATE');
  let rev;
  try {
    rev = Number(metaGet(db, 'schedule_rev') || 0);
    if (Object.keys(crews).length || remove.length || log.length) {
      rev += 1;
      // ── Сверка по водителю (12.11, боль эксплуатации) ──
      // Перенос водителя меняет ДВА экипажа (исходный и целевой), а обмен
      // идёт last-write-wins по экипажу: два сотрудника параллельно — и
      // устаревшая копия исходного экипажа «возвращала» уже переведённого
      // водителя (дубль в двух экипажах). Правило развода: водитель из
      // присланного экипажа выбрасывается, если на сервере он уже в другом
      // экипаже, который клиент прислал НЕ его и который менялся ПОСЛЕ
      // базиса клиента (since) — чужой свежий перенос главнее устаревшей
      // копии. Если же тот экипаж не менялся с базиса — это осознанный
      // перенос клиента: водитель удаляется из прежнего экипажа на сервере.
      const driverHome = new Map(); // d.id → { crewId, rev, fio }
      for (const row of db.prepare('SELECT id, body, rev FROM schedule_crews').all()) {
        try {
          for (const d of (JSON.parse(row.body).drv || [])) {
            if (d && d.id && !d.vac) driverHome.set(String(d.id), { crewId: row.id, rev: row.rev, fio: d.fio || '' });
          }
        } catch { /* битый блок не валит обмен */ }
      }
      const untangled = [];
      const dropFromServerCrew = (crewId, drvId) => {
        const row = db.prepare('SELECT body FROM schedule_crews WHERE id=?').get(crewId);
        if (!row) return;
        const bodyObj = JSON.parse(row.body);
        bodyObj.drv = (bodyObj.drv || []).filter(d => String(d?.id) !== String(drvId));
        db.prepare(`UPDATE schedule_crews SET body=?, rev=?, updated_by=?, updated_at=CURRENT_TIMESTAMP
          WHERE id=?`).run(JSON.stringify(bodyObj), rev, userId, crewId);
      };
      for (const [id, crew] of Object.entries(crews)) {
        const keep = [];
        for (const d of (crew.drv || [])) {
          const home = d && d.id && !d.vac ? driverHome.get(String(d.id)) : null;
          if (!home || home.crewId === String(id).slice(0, 40) || crews[home.crewId]) { keep.push(d); continue; }
          if (home.rev > since) {
            // Чужой свежий перенос: в присланную копию не возвращаем.
            untangled.push(`${d.fio || d.id}: остался в ${home.crewId}, копия в ${id} отброшена`);
          } else {
            // Осознанный перенос клиента: убрать из прежнего экипажа.
            dropFromServerCrew(home.crewId, d.id);
            keep.push(d);
          }
        }
        crew.drv = keep;
      }
      projectCrews(db, crews);
      const upsert = db.prepare(`INSERT INTO schedule_crews(id,body,rev,updated_by,updated_at)
        VALUES(?,?,?,?,CURRENT_TIMESTAMP)
        ON CONFLICT(id) DO UPDATE SET body=excluded.body, rev=excluded.rev,
          updated_by=excluded.updated_by, updated_at=CURRENT_TIMESTAMP`);
      for (const [id, crew] of Object.entries(crews)) {
        upsert.run(String(id).slice(0, 40), JSON.stringify(crew), rev, userId);
      }
      if (untangled.length) {
        db.prepare(`INSERT INTO schedule_log(t,author,what,who,rev,user_id) VALUES(?,?,?,?,?,?)`)
          .run(new Date().toISOString().slice(0, 19).replace('T', ' '), 'планер',
            `авторазвод одновременных правок: ${untangled.join('; ')}`.slice(0, 400), '', rev, userId);
      }
      const drop = db.prepare('DELETE FROM schedule_crews WHERE id=?');
      for (const id of remove) drop.run(String(id).slice(0, 40));
      const addLog = db.prepare(`INSERT INTO schedule_log(t,author,what,who,rev,user_id)
        VALUES(?,?,?,?,?,?)`);
      // Дедуп (12.11): вкладка, получившая чужие записи с сервера, могла
      // переслать их как свои — та же запись не пишется второй раз.
      const logSeen = db.prepare(`SELECT 1 FROM schedule_log WHERE t=? AND author=? AND what=? AND who=?`);
      for (const entry of log.slice(0, 400)) {
        const vals = [String(entry.t || new Date().toISOString()).slice(0, 40),
          String(entry.a || '').slice(0, 80), String(entry.what || '').slice(0, 400),
          String(entry.who || '').slice(0, 120)];
        if (logSeen.get(...vals)) continue;
        addLog.run(...vals, rev, userId);
      }
      // Журнал не растёт бесконечно: как в прототипе, живут последние 800.
      db.prepare(`DELETE FROM schedule_log WHERE id NOT IN
        (SELECT id FROM schedule_log ORDER BY id DESC LIMIT 800)`).run();
      metaSet(db, 'schedule_rev', rev);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  // КАНОН план-слоя (сессия 2, 09.10): изменённые экипажи сразу
  // проецируются в driver_plan_days; удаление экипажа — полная
  // проекция (строки его водителей надо перезаписать).
  try {
    if (remove.length) projectPlanToTable(db);
    else if (Object.keys(crews).length) projectPlanToTable(db, Object.keys(crews));
  } catch (error) { console.error('проекция плана графика:', error.message); }
  const outCrews = {};
  for (const row of db.prepare('SELECT id, body FROM schedule_crews WHERE rev > ?').all(since)) {
    try { outCrews[row.id] = JSON.parse(row.body); } catch { /* битый блок не отдаём */ }
  }
  // Сессия 3 (09.10): живой план клиенту — из канон-таблицы.
  try { overlayPlanFromTable(db, outCrews); }
  catch (error) { console.error('план из таблицы:', error.message); }
  const outLog = db.prepare(`SELECT t, author a, what, who FROM schedule_log
    WHERE rev > ? ORDER BY id DESC LIMIT 400`).all(since);
  projectCrews(db, outCrews);
  return { rev, crews: outCrews, log: outLog };
}

// ── КАНОН план-слоя: проекция JSON-графика в driver_plan_days ──────
// Сессия 2 «график — часть планера» (09.10): таблица — первичный
// источник для планера; JSON остаётся носителем UI до переноса
// страницы. Проецируются только сопоставленные водители (однозначное
// ФИО) без строк-вакансий; окно — 35 дней назад (медианы/история)
// и до конца следующего месяца.
export function projectPlanToTable(db, crewIds = null) {
  const crews = loadCrews(db, crewIds);
  if (!crews.size) return { drivers: 0, cells: 0 };
  const fioIndex = buildFioIndex(db);
  const vehByPlate = new Map(db.prepare('SELECT id, plate FROM vehicles').all()
    .map(v => [canonPlate(v.plate), v.id]));
  const todayMs = Date.parse(new Date().toISOString().slice(0, 10) + 'T00:00:00Z');
  const fromDay = dayIso(todayMs, -35);
  const end = new Date(todayMs);
  end.setUTCMonth(end.getUTCMonth() + 2, 1);
  const toDay = end.toISOString().slice(0, 10);
  const months = new Set();
  for (let ms = Date.parse(fromDay); ms < Date.parse(toDay); ms += 86_400_000 * 20) {
    months.add(new Date(ms).toISOString().slice(0, 7));
  }
  const del = db.prepare(`DELETE FROM driver_plan_days WHERE driver_id=? AND day>=? AND day<?`);
  const put = db.prepare(`INSERT INTO driver_plan_days(driver_id, day, code, vehicle_id)
    VALUES(?,?,?,?) ON CONFLICT(driver_id, day) DO UPDATE SET
    code=excluded.code, vehicle_id=excluded.vehicle_id, updated_at=CURRENT_TIMESTAMP`);
  let drivers = 0;
  let cells = 0;
  // Мерж строк одного водителя (кейс Толмачёва/Семисотова 11.10: человек
  // в двух строках графика — старой и новой, пустая строка затирала план
  // через del+put «последний победил»). Сначала собирается объединённый
  // план по водителю (непустой код побеждает пустоту, при двух непустых —
  // поздняя строка), запись в таблицу — одним проходом.
  const planByDriver = new Map();
  for (const crew of crews.values()) {
    const ownOf = new Map((crew.ts || []).map(ts =>
      [ts.id, vehByPlate.get(canonPlate(ts.tyagach)) || null]));
    for (const drv of crew.drv || []) {
      if (drv.vac) continue;
      const driverId = resolveFio(fioIndex, drv.fio);
      if (!driverId) continue;
      if (!planByDriver.has(driverId)) planByDriver.set(driverId, new Map());
      const slot = planByDriver.get(driverId);
      const own = ownOf.get(drv.ts) || null;
      for (const mk of months) {
        const arr = (drv.plan || {})[mk];
        if (!arr) continue;
        for (let index = 0; index < arr.length; index += 1) {
          const code = String(arr[index] || '').trim();
          if (!code) continue;
          const day = `${mk}-${String(index + 1).padStart(2, '0')}`;
          if (day < fromDay || day >= toDay) continue;
          slot.set(day, { code, own });
        }
      }
    }
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [driverId, slot] of planByDriver) {
      drivers += 1;
      del.run(driverId, fromDay, toDay);
      for (const [day, cell] of slot) {
        put.run(driverId, day, cell.code, cell.own);
        cells += 1;
      }
    }
    // Будущий план уволенных — мусор: их строки больше не резолвятся и
    // не перезаписываются, а старые дни продолжали держать борта
    // (ревизия 11.11: fired-дубль «Тюгаев Ильяс» держал р892ху58 кодом
    // 892). История (прошлые дни) остаётся — её читает табель.
    db.prepare(`DELETE FROM driver_plan_days WHERE day>=? AND driver_id IN
      (SELECT id FROM drivers WHERE status='fired')`).run(dayIso(todayMs, 0));
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { drivers, cells };
}

// Сессия 3 (09.10): ЧТЕНИЕ плана — из таблицы. При отдаче экипажей
// клиенту план-слой сопоставленных водителей подменяется данными
// driver_plan_days в её окне (−35 дней … конец следующего месяца);
// старые месяцы и строки-вакансии остаются из JSON. Так таблица —
// единственный источник живого плана: что бы её ни поменяло, сетка
// покажет это при следующем обмене.
export function overlayPlanFromTable(db, crewsObj) {
  const fioIndex = buildFioIndex(db);
  const todayMs = Date.parse(new Date().toISOString().slice(0, 10) + 'T00:00:00Z');
  const fromDay = dayIso(todayMs, -35);
  const end = new Date(todayMs);
  end.setUTCMonth(end.getUTCMonth() + 2, 1);
  const toDay = end.toISOString().slice(0, 10);
  const byDriver = new Map();
  for (const row of db.prepare(`SELECT driver_id, day, code FROM driver_plan_days
      WHERE day>=? AND day<?`).all(fromDay, toDay)) {
    if (!byDriver.has(row.driver_id)) byDriver.set(row.driver_id, new Map());
    byDriver.get(row.driver_id).set(row.day, row.code);
  }
  const months = new Set();
  for (let ms = Date.parse(fromDay); ms < Date.parse(toDay); ms += 86_400_000 * 20) {
    months.add(new Date(ms).toISOString().slice(0, 7));
  }
  for (const crew of Object.values(crewsObj || {})) {
    for (const drv of crew.drv || []) {
      if (drv.vac) continue;
      const driverId = resolveFio(fioIndex, drv.fio);
      if (!driverId) continue;
      const cells = byDriver.get(driverId) || new Map();
      drv.plan = drv.plan || {};
      for (const mk of months) {
        const daysInMonth = new Date(Number(mk.slice(0, 4)), Number(mk.slice(5, 7)), 0).getDate();
        const arr = Array(daysInMonth).fill('');
        for (let dayNo = 1; dayNo <= daysInMonth; dayNo += 1) {
          const iso = `${mk}-${String(dayNo).padStart(2, '0')}`;
          if (iso < fromDay || iso >= toDay) {
            // Край окна: дни вне таблицы берём из прежнего JSON-плана.
            arr[dayNo - 1] = String((drv.plan[mk] || [])[dayNo - 1] || '');
          } else {
            arr[dayNo - 1] = cells.get(iso) || '';
          }
        }
        drv.plan[mk] = arr;
      }
    }
  }
  return crewsObj;
}

// ── Этап 2 перестройки: мосты график ↔ оперативный планер ──────────
// Направления выбраны без циклов: план людей ЖИВЁТ в графике и
// транслируется в диспозиции планера (пересменки — их читают подбор ТС,
// гант, сторожа); факт работы ЖИВЁТ в планере (рейсы/перегоны) и
// подтверждает факт-слой графика. Обратных записей нет.

const dayIso = (base, offset) =>
  new Date(base + offset * 86_400_000).toISOString().slice(0, 10);
// Каноническое ФИО для сличения график ↔ планер (то же правило, что в
// достройке: скобки-пометки отбрасываются, регистр и пробелы неважны).
const fioWords = value => String(value || '').toLowerCase().replace(/ё/g, 'е')
  .replace(/\([^)]*\)/g, ' ').split(/\s+/)
  .filter(word => word && !/^\d+\/\d+$/.test(word)); // «20/10» — режим вахты, не имя
export const canonFio = value => fioWords(value).join(' ');

// Единый резолвер «ФИО графика → водитель справочника» (сессия 4-prep,
// 11.10): точное каноническое ФИО (null при тёзках), а для сокращённых
// записей графика («Тюгаев И», «Пупков Сергей») — префикс, если он
// указывает РОВНО на одного активного водителя; неоднозначное — пропуск.
export function buildFioIndex(db) {
  const exact = new Map();
  const list = [];
  for (const row of db.prepare(`SELECT id, full_name FROM drivers WHERE status<>'fired'`).all()) {
    const key = canonFio(row.full_name);
    exact.set(key, exact.has(key) ? null : row.id);
    list.push({ key, id: row.id });
  }
  return { exact, list };
}
export function resolveFio(index, fio) {
  const key = canonFio(fio);
  if (!key) return null;
  if (index.exact.has(key)) return index.exact.get(key);
  if (key.split(' ').length < 2) return null; // одна фамилия — не гадаем
  const hits = index.list.filter(item => item.key.startsWith(key));
  return hits.length === 1 ? hits[0].id : null;
}
const canonPlate = value => String(value || '').toLowerCase().replace(/\s+/g, '');
const tail3 = plate => (String(plate).match(/\d{3}/) || [''])[0];
const crews0 = db => db.prepare('SELECT COUNT(*) c FROM schedule_crews').get().c;

function loadCrews(db, ids = null) {
  const rows = ids
    ? ids.map(id => db.prepare('SELECT id, body FROM schedule_crews WHERE id=?').get(id)).filter(Boolean)
    : db.prepare('SELECT id, body FROM schedule_crews').all();
  const out = new Map();
  for (const row of rows) {
    try { out.set(row.id, JSON.parse(row.body)); } catch { /* битый блок пропускаем */ }
  }
  return out;
}

// «Уволенные не должны выходить в графике» (ТЗ Никулиной, 12.11):
// строка уволенного в экипаже глушится — помечается drv.fired (датой),
// отвязывается от сцепки, будущий план с сегодняшнего дня чистится.
// История до увольнения остаётся — её читает табель. Активный тёзка
// (не уволенный с тем же каноном ФИО) строку защищает. Идемпотентно:
// заглушенные повторно не трогаются, запись только при изменениях.
export function muteFiredInSchedule(db, userId = null) {
  const firedKeys = new Set();
  for (const row of db.prepare(`SELECT full_name FROM drivers WHERE status='fired'`).all()) {
    const key = canonFio(row.full_name);
    if (key) firedKeys.add(key);
  }
  if (!firedKeys.size) return { muted: 0 };
  for (const row of db.prepare(`SELECT full_name FROM drivers WHERE status<>'fired'`).all()) {
    firedKeys.delete(canonFio(row.full_name));
  }
  if (!firedKeys.size) return { muted: 0 };
  const todayIso = new Date().toISOString().slice(0, 10);
  const mkToday = todayIso.slice(0, 7);
  const dayToday = Number(todayIso.slice(8, 10));
  const changedCrews = {};
  let muted = 0;
  for (const [crewId, body] of loadCrews(db)) {
    let changed = false;
    for (const drv of body.drv || []) {
      if (drv.vac || drv.fired) continue;
      const key = canonFio(drv.fio);
      if (!key || !firedKeys.has(key)) continue;
      drv.fired = todayIso;
      if (drv.ts) drv.ts = '';
      for (const [mk, arr] of Object.entries(drv.plan || {})) {
        if (!Array.isArray(arr) || mk < mkToday) continue;
        const from = mk === mkToday ? dayToday : 1;
        for (let i = from - 1; i < arr.length; i += 1) arr[i] = '';
      }
      changed = true;
      muted += 1;
    }
    if (changed) changedCrews[crewId] = body;
  }
  if (!muted) return { muted: 0 };
  applyScheduleSync(db, { crews: changedCrews,
    log: [{ what: `уволенные заглушены в графике: ${muted} строк (авто)`, who: 'система' }] },
  userId);
  return { muted };
}

// Код дня водителя из план-слоя. r = {mk, d} не нужен: день ISO.
const planCode = (drv, iso) => {
  const arr = (drv.plan || {})[iso.slice(0, 7)];
  return arr ? String(arr[Number(iso.slice(8, 10)) - 1] || '') : '';
};
const factCode = (drv, iso) => {
  const arr = (drv.fact || {})[iso.slice(0, 7)];
  return arr ? String(arr[Number(iso.slice(8, 10)) - 1] || '') : '';
};
const setFact = (drv, iso, code) => {
  drv.fact = drv.fact || {};
  const mk = iso.slice(0, 7);
  if (!drv.fact[mk]) {
    const days = new Date(Number(mk.slice(0, 4)), Number(mk.slice(5, 7)), 0).getDate();
    drv.fact[mk] = Array(days).fill('');
  }
  drv.fact[mk][Number(iso.slice(8, 10)) - 1] = code;
};
const setPlan = (drv, iso, code) => {
  drv.plan = drv.plan || {};
  const mk = iso.slice(0, 7);
  if (!drv.plan[mk]) {
    const days = new Date(Number(mk.slice(0, 4)), Number(mk.slice(5, 7)), 0).getDate();
    drv.plan[mk] = Array(days).fill('');
  }
  drv.plan[mk][Number(iso.slice(8, 10)) - 1] = code;
};
const nextDayIso = iso => new Date(Date.parse(`${iso}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const prevDayIso = iso => new Date(Date.parse(`${iso}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

// ── Мост «карточка → график» (заказ руководителя 17.11: отметки в
// графике и карточке идут одинаково). «Отсутствие» с датами проставляет
// план-коды отп/бл на период — в пустые клетки и поверх «в»; осознанные
// коды, поставленные руками, не затираются. До 92 дней — сторож от
// кривых дат.
export function pushAbsenceToSchedule(db, fio, fromIso, toIso, kind, author = 'карточка', userId = null) {
  const code = kind === 'sick' ? 'бл' : 'отп';
  const from = String(fromIso || '').slice(0, 10);
  const to = String(toIso || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from) return 0;
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > 92) return 0;
  const hit = scheduleFioMap(db).get(canonFio(fio));
  if (!hit) return 0;
  const fresh = loadCrews(db, [hit.crewId]).get(hit.crewId);
  if (!fresh) return 0;
  const drv = (fresh.drv || []).find(row => canonFio(row.fio) === canonFio(fio));
  if (!drv) return 0;
  let written = 0;
  for (let day = from; day <= to; day = nextDayIso(day)) {
    const current = planCode(drv, day);
    if (current === code) continue;
    if (current && current !== 'в') continue;
    setPlan(drv, day, code);
    written += 1;
  }
  if (!written) return 0;
  applyScheduleSync(db, { since: Number(metaGet(db, 'schedule_rev') || 0),
    crews: { [hit.crewId]: fresh },
    log: [{ t: new Date().toISOString(), a: author,
      what: `карточка: ${code === 'бл' ? 'больничный' : 'отпуск'} ${drv.fio} ${from}…${to}`, who: drv.fio }] }, userId);
  return written;
}

// ── Мост «график → карточка» (та же симметрия): непрерывный план-период
// отп/бл, накрывающий сегодня, фиксируется в карточке водителя — статус
// и даты отсутствия; явка, подбор и справочник видят одно и то же.
// Период кончился или кода нет — статус отпуск/болен с истёкшими датами
// возвращается в строй (симметрия снятия). Уволенных не трогаем.
export function syncCardsFromSchedule(db, crewIds = null, nowMs = Date.now()) {
  const today = new Date(nowMs + 3 * 3_600_000).toISOString().slice(0, 10);
  const crews = loadCrews(db, crewIds);
  const index = buildFioIndex(db);
  const get = db.prepare('SELECT id, status, absent_from, absent_to FROM drivers WHERE id=?');
  const put = db.prepare(`UPDATE drivers SET status=?, absent_from=?, absent_to=?,
    updated_at=CURRENT_TIMESTAMP WHERE id=?`);
  let updated = 0;
  for (const crew of crews.values()) {
    for (const drv of crew.drv || []) {
      const id = resolveFio(index, drv.fio);
      if (!id) continue;
      const row = get.get(id);
      if (!row || row.status === 'fired') continue;
      const codeToday = planCode(drv, today);
      if (codeToday === 'отп' || codeToday === 'бл') {
        let from = today;
        for (let step = 0; step < 92; step += 1) {
          const prev = prevDayIso(from);
          if (planCode(drv, prev) !== codeToday) break;
          from = prev;
        }
        let to = today;
        for (let step = 0; step < 92; step += 1) {
          const next = nextDayIso(to);
          if (planCode(drv, next) !== codeToday) break;
          to = next;
        }
        const status = codeToday === 'бл' ? 'sick' : 'vacation';
        const absentFrom = `${from}T00:00`;
        const absentTo = `${to}T23:59`;
        if (row.status === status && row.absent_from === absentFrom && row.absent_to === absentTo) continue;
        put.run(status, absentFrom, absentTo, id);
        updated += 1;
      } else if (['vacation', 'sick'].includes(row.status)
          && row.absent_to && String(row.absent_to).slice(0, 10) < today) {
        // Период в графике кончился, даты карточки истекли — в строй.
        put.run('active', null, null, id);
        updated += 1;
      }
    }
  }
  return updated;
}

// ── Этап 3 перестройки (запуск руководителя 24.09): явка и табель
// читают ФАКТ-СЛОЙ графика, ручная отметка явки пишется обратно.
// Направления без циклов: график — источник кода дня для явки (авто-
// слой ниже ручной отметки ресурсника), явка ресурсника — единственная
// обратная запись, и только в пустые/совместимые клетки.

// Карта «каноническое ФИО → строка графика» с кэшем по schedule_rev:
// весь график парсится один раз и живёт, пока его никто не правил
// (attendanceEffective зовёт нас на каждый день табеля).
let fioMapCache = { rev: -1, map: null };
export function scheduleFioMap(db) {
  const rev = Number(metaGet(db, 'schedule_rev') || 0);
  if (fioMapCache.rev === rev && fioMapCache.map) return fioMapCache.map;
  const map = new Map();
  for (const crew of loadCrews(db).values()) {
    for (const drv of crew.drv || []) {
      if (drv.vac) continue;
      const key = canonFio(drv.fio);
      if (key && !map.has(key)) map.set(key, { crewId: crew.id, drv });
    }
  }
  fioMapCache = { rev, map };
  return map;
}

// Коды дня графика для явки. Рабочие: в (работал), П/РП (пересменка),
// Р (ремонт), цифры (замещение на другом борту). Отсутствия: отп/бл/бс.
export function scheduleAttendanceFor(db, fio, iso) {
  const hit = scheduleFioMap(db).get(canonFio(fio));
  if (!hit) return null;
  return { fact: factCode(hit.drv, iso), plan: planCode(hit.drv, iso) };
}

// Обратный мост: ручная отметка явки → факт-слой графика. Пишем только
// коды с однозначным смыслом (вышел/отпуск/больничный) и только в
// пустую клетку или поверх совместимого «в» — осознанные П/Р/бс/замены
// сотрудник ставил руками, явка их не затирает.
const ATTENDANCE_FACT = { vacation: 'отп', sick: 'бл' };
// Пакетная запись (массовая отметка «все вышли» — 150+ человек): один
// проход по карте, каждый экипаж читается и пишется один раз, один
// подъём rev. Возвращает число записанных клеток.
export function pushAttendanceBatch(db, items, author = 'явка', userId = null) {
  const map = scheduleFioMap(db);
  const crews = new Map();
  const log = [];
  let written = 0;
  for (const item of items) {
    const code = item.status === 'present' ? 'в'
      : item.status === 'absent' ? ATTENDANCE_FACT[item.reason] || null : null;
    if (!code) continue;
    const hit = map.get(canonFio(item.fio));
    if (!hit) continue;
    // Экипаж читаем свежим из БД один раз: кэш карты — только для
    // поиска, мутировать его до успешной записи нельзя.
    if (!crews.has(hit.crewId)) {
      const fresh = loadCrews(db, [hit.crewId]).get(hit.crewId);
      if (!fresh) continue;
      crews.set(hit.crewId, { crew: fresh, dirty: false });
    }
    const slot = crews.get(hit.crewId);
    const drv = (slot.crew.drv || []).find(row => canonFio(row.fio) === canonFio(item.fio));
    if (!drv) continue;
    const current = factCode(drv, item.iso);
    if (current === code) continue;
    if (current && current !== 'в') continue;
    setFact(drv, item.iso, code);
    slot.dirty = true;
    written += 1;
    log.push({ t: new Date().toISOString(), a: author,
      what: `явка: ${drv.fio} ${item.iso.slice(8, 10)}.${item.iso.slice(5, 7)} → ${code}`, who: drv.fio });
  }
  const changed = Object.fromEntries([...crews.entries()]
    .filter(([, slot]) => slot.dirty).map(([id, slot]) => [id, slot.crew]));
  if (!Object.keys(changed).length) return 0;
  applyScheduleSync(db, { since: Number(metaGet(db, 'schedule_rev') || 0),
    crews: changed, log: log.slice(0, 200) }, userId);
  return written;
}
export function pushAttendanceToSchedule(db, fio, iso, status, reason, author = 'явка', userId = null) {
  return pushAttendanceBatch(db, [{ fio, iso, status, reason }], author, userId) > 0;
}

// ── Этап 4-lite (решение руководителя 28.09): держатели бортов из
// ПЛАН-слоя графика → периодные закрепления driver_assignments.
// Только ЗАПИСЬ (читатели закреплений не меняются): рабочий код
// в/П/РП/Р у своего водителя = он за бортом; код-замещение NNN =
// водитель в этот день на борту NNN (свой борт на день освобождает).
// Защиты в духе автофакта: горизонт от сегодня, держатель однозначен
// (двое на борту — день пропускаем), ручные закрепления и дни клэшей
// с ними неприкосновенны, свои записи (note «из графика») полностью
// пересобираются — правка плана сразу отражается. Идемпотентно.
// Карта держателей бортов по дням из ПЛАН-слоя графика — общая основа
// моста закреплений (этап 4-lite) и потребителей доступности (этап 3:
// подбор ТС). Кэш по schedule_rev: график не менялся — карта та же.
const MANY = Symbol('двое на борту');
const holderCaches = new WeakMap(); // по db: в тестах баз несколько
export function scheduleHolderMap(db, horizonDays = 35) {
  const rev = Number(metaGet(db, 'schedule_rev') || 0);
  const today = new Date().toISOString().slice(0, 10);
  const cached = holderCaches.get(db);
  if (cached && cached.rev === rev && cached.today === today &&
      cached.horizonDays === horizonDays) return cached;
  const todayMs = Date.parse(today + 'T00:00:00Z');
  const horizon = [...Array(horizonDays)].map((_, i) => dayIso(todayMs, i));
  // КАНОН (сессия 2, 09.10): план-слой читается из driver_plan_days;
  // JSON парсится только пока таблица пуста (до разовой миграции).
  const tableCells = db.prepare(`SELECT COUNT(*) c FROM driver_plan_days
    WHERE day>=? AND day<?`).get(horizon[0], dayIso(todayMs, horizonDays)).c;
  if (tableCells > 0) {
    const idByFio = new Map();
    for (const row of db.prepare(`SELECT id, full_name FROM drivers WHERE status<>'fired'`).all()) {
      const key = canonFio(row.full_name);
      idByFio.set(key, idByFio.has(key) ? null : row.id);
    }
    const workVehicles = db.prepare(`SELECT id, plate FROM vehicles WHERE status='work'`).all();
    const vehByPlate = new Map(workVehicles.map(v => [canonPlate(v.plate), v.id]));
    const byTail = new Map();
    for (const v of workVehicles) {
      const t3 = tail3(v.plate);
      if (t3) byTail.set(t3, byTail.has(t3) ? 'many' : v.id);
    }
    const holder = new Map();
    // Претенденты дня: кто и каким кодом держит борт — расшифровка MANY
    // для сторожа «двое держат борт» (ревизия 11.11, кейс р892ху58).
    const claims = new Map();
    const put = (vid, day, drvId, code) => {
      const key = vid + '|' + day;
      holder.set(key, holder.has(key) && holder.get(key) !== drvId ? MANY : drvId);
      (claims.get(key) || claims.set(key, new Map()).get(key)).set(drvId, code);
    };
    const drop = (vid, day, drvId) => {
      const key = vid + '|' + day;
      if (holder.get(key) === drvId) holder.delete(key);
      claims.get(key)?.delete(drvId);
    };
    const rows = db.prepare(`SELECT driver_id, day, code, vehicle_id FROM driver_plan_days
      WHERE day>=? AND day<?`).all(horizon[0], dayIso(todayMs, horizonDays));
    for (const pass of [0, 1]) {
      for (const row of rows) {
        const code = row.code;
        if (pass === 0 && ['в', 'П', 'РП', 'Р'].includes(code) && row.vehicle_id) {
          put(row.vehicle_id, row.day, row.driver_id, code);
        }
        if (pass === 1 && (/^\d{3}$/.test(code) || vehByPlate.has(canonPlate(code)))) {
          const sub = /^\d{3}$/.test(code) ? byTail.get(code) : vehByPlate.get(canonPlate(code));
          if (row.vehicle_id) drop(row.vehicle_id, row.day, row.driver_id);
          if (sub && sub !== 'many') put(sub, row.day, row.driver_id, code);
        }
      }
    }
    const scheduledVids = new Set([...holder.keys()].map(key => key.split('|')[0]));
    const tailConflicts = [...byTail.entries()].filter(([, v]) => v === 'many').map(([t]) => t);
    const built = { rev, today, horizonDays, crewCount: crews0(db), holder, MANY, idByFio,
      claims, horizon, horizonSet: new Set(horizon), scheduledVids, tailConflicts };
    holderCaches.set(db, built);
    return built;
  }
  const crews = loadCrews(db);
  // ФИО графика → водитель планера: единый резолвер (ревизия 11.11 —
  // прежний точный матч расходился с материализацией: короткая строка
  // «Тюгаев Ильяс» в мосте пропадала, а план её уже жил у активного).
  const fioIndex = buildFioIndex(db);
  const idByFio = new Map();
  for (const row of db.prepare(`SELECT id, full_name FROM drivers WHERE status<>'fired'`).all()) {
    const key = canonFio(row.full_name);
    idByFio.set(key, idByFio.has(key) ? null : row.id);
  }
  const vehByPlate = new Map(db.prepare('SELECT id, plate FROM vehicles').all()
    .map(v => [canonPlate(v.plate), v.id]));
  const ownVehicle = new Map();
  const byTail = new Map();
  for (const crew of crews.values()) {
    for (const ts of crew.ts || []) {
      const vid = vehByPlate.get(canonPlate(ts.tyagach));
      if (!vid) continue;
      ownVehicle.set(crew.id + '|' + ts.id, vid);
      const t3 = tail3(ts.tyagach);
      if (t3) byTail.set(t3, byTail.has(t3) ? 'many' : vid);
    }
  }
  // Держатель каждого борта по дням: сначала свои, замещения NNN поверх.
  const holder = new Map();
  const claims = new Map();
  const put = (vid, day, drvId, code) => {
    const key = vid + '|' + day;
    holder.set(key, holder.has(key) && holder.get(key) !== drvId ? MANY : drvId);
    (claims.get(key) || claims.set(key, new Map()).get(key)).set(drvId, code);
  };
  // Уходя замещать чужой борт, водитель снимает с родной машины ТОЛЬКО
  // СЕБЯ: у экипажа бывает два своих водителя, и второй остаётся
  // держателем (баг 08.10: «726» Котельникова стирал Горшкова с с964 —
  // машина две недели числилась без водителя при заполненном графике).
  const drop = (vid, day, drvId) => {
    const key = vid + '|' + day;
    if (holder.get(key) === drvId) holder.delete(key);
    claims.get(key)?.delete(drvId);
  };
  // Замещение: три цифры борта ИЛИ полный госномер — полный номер
  // обязателен, когда в парке борта-тёзки по хвосту (мина «964»).
  const passes = [
    codes => ['в', 'П', 'РП', 'Р'].includes(codes.code),
    codes => /^\d{3}$/.test(codes.code) || vehByPlate.has(canonPlate(codes.code))
  ];
  for (const pass of [0, 1]) {
    for (const crew of crews.values()) {
      for (const drv of crew.drv || []) {
        if (drv.vac) continue;
        const drvId = resolveFio(fioIndex, drv.fio);
        if (!drvId) continue;
        const own = ownVehicle.get(crew.id + '|' + drv.ts);
        for (const day of horizon) {
          const code = planCode(drv, day);
          if (!code) continue;
          if (pass === 0 && passes[0]({ code }) && own) put(own, day, drvId, code);
          if (pass === 1 && passes[1]({ code })) {
            const sub = /^\d{3}$/.test(code) ? byTail.get(code)
              : vehByPlate.get(canonPlate(code));
            if (own) drop(own, day, drvId);
            if (sub && sub !== 'many') put(sub, day, drvId, code);
          }
        }
      }
    }
  }
  // Машины, которые вообще ведутся в графике (есть держатель хоть в один
  // день горизонта): только для них пустой день = осознанное «без водителя».
  const scheduledVids = new Set([...holder.keys()].map(key => key.split('|')[0]));
  const horizonSet = new Set(horizon);
  // Неоднозначные трёхзначные хвосты бортов: замещение таким кодом
  // игнорируется молча — пусть об этом знает сторож (мина «964»:
  // с964рв58 и р964нт58 в одном парке).
  const tailConflicts = [...byTail.entries()].filter(([, v]) => v === 'many').map(([t]) => t);
  const built = { rev, today, horizonDays, crewCount: crews.size,
    holder, MANY, idByFio, claims, horizon, horizonSet, scheduledVids, tailConflicts };
  holderCaches.set(db, built);
  return built;
}

// ── Сторожа чистоты графика (ревизия 11.11, кейс р892ху58) ──────────
// 1) «Двое держат борт»: день, на который претендуют два РАЗНЫХ водителя
//    (мост закреплений такие дни молча пропускает — борт остаётся без
//    водителя, карточка ТС показывает отпускника, штрафы вешаются не на
//    того). 2) «Один человек двумя строками графика»: строки экипажей,
//    резолвящиеся в одного активного водителя, — источник задвоений.
export function scheduleConflicts(db) {
  const map = scheduleHolderMap(db);
  const plateOf = new Map(db.prepare('SELECT id, plate FROM vehicles').all()
    .map(v => [v.id, v.plate]));
  const nameOf = new Map(db.prepare('SELECT id, full_name, status FROM drivers').all()
    .map(d => [d.id, d.full_name + (d.status === 'fired' ? ' (уволен)' : '')]));
  // Двое держат борт: агрегируем по борту и составу претендентов.
  const groups = new Map();
  for (const [key, who] of map.claims || []) {
    if (who.size < 2) continue;
    const [vid, day] = key.split('|');
    const names = [...who.entries()]
      .map(([id, code]) => `${nameOf.get(id) || '?'} [${code}]`).sort().join(' ⚡ ');
    const gkey = vid + '::' + names;
    const item = groups.get(gkey) || { plate: plateOf.get(vid) || '?', names, days: [] };
    item.days.push(day);
    groups.set(gkey, item);
  }
  const doubleHolders = [...groups.values()]
    .map(g => ({ ...g, days: g.days.sort() }))
    .sort((a, b) => b.days.length - a.days.length);
  // Дубль-строки: несколько строк экипажей на одного активного водителя.
  const fioIndex = buildFioIndex(db);
  const rowsByDriver = new Map();
  for (const [crewId, crew] of loadCrews(db)) {
    for (const drv of crew.drv || []) {
      if (drv.vac || !String(drv.fio || '').trim()) continue;
      const id = resolveFio(fioIndex, drv.fio);
      if (!id) continue;
      (rowsByDriver.get(id) || rowsByDriver.set(id, []).get(id))
        .push({ crewId, fio: String(drv.fio) });
    }
  }
  const dupRows = [...rowsByDriver.entries()]
    .filter(([, rows]) => rows.length > 1)
    .map(([id, rows]) => ({ driver: nameOf.get(id) || '?',
      rows: rows.map(r => `«${r.fio}» (экипаж ${r.crewId})`) }));
  // Сверка диспозиций с план-слоем (заказ 11.11): гант и график — разные
  // хранилища, мост работает только из графика в планер, поэтому ручная
  // диспозиция в ганте план людей не меняет. Расхождения — человеку:
  // 1) машина стоит (ремонт/без водителя/выведена), а держатель в графике
  //    с рабочим кодом — перепланировать человека или снять диспозицию;
  // 2) пересменка в ганте без кода «П» у водителей борта — график о ней
  //    не знает (мостовые пересменки рождаются из «П» и сюда не попадают).
  const KIND_LABEL = { repair: '🔧 ремонт', no_driver: '👤 без водителя', out: '⛔ выведена' };
  const dispoWork = new Map();
  const shiftNoP = new Map();
  const horizonFrom = map.horizon[0];
  const horizonTo = map.horizon[map.horizon.length - 1];
  for (const d of db.prepare(`SELECT vehicle_id vid, kind, starts_at, ends_at
      FROM vehicle_dispositions WHERE kind IN ('repair','no_driver','out','shift')
        AND starts_at < ? AND ends_at > ?`).all(horizonTo + 'T23:59:59Z', horizonFrom)) {
    if (!map.scheduledVids.has(d.vid)) continue; // борт в графике не ведётся
    for (const day of map.horizon) {
      const from = Date.parse(day + 'T00:00:00Z');
      if (!(Date.parse(d.starts_at) < from + 86_400_000 && Date.parse(d.ends_at) > from)) continue;
      const who = map.claims?.get(d.vid + '|' + day);
      if (d.kind === 'shift') {
        // Пересменка есть, а кода «П» в плане дня нет ни у кого на борту.
        if (who && ![...who.values()].includes('П')) {
          const item = shiftNoP.get(d.vid) || { plate: plateOf.get(d.vid) || '?', days: [] };
          item.days.push(day);
          shiftNoP.set(d.vid, item);
        }
        continue;
      }
      const holderId = map.holder.get(d.vid + '|' + day);
      if (!holderId) continue; // держателя нет — диспозиция и план согласны
      const names = holderId === map.MANY
        ? [...(who?.keys() || [])].map(id => nameOf.get(id) || '?').join(' ⚡ ')
        : nameOf.get(holderId) || '?';
      const gkey = d.vid + '::' + d.kind + '::' + names;
      const item = dispoWork.get(gkey) || { plate: plateOf.get(d.vid) || '?',
        kind: KIND_LABEL[d.kind] || d.kind, driver: names, days: [] };
      item.days.push(day);
      dispoWork.set(gkey, item);
    }
  }
  const uniqDays = list => [...new Set(list)].sort();
  return { doubleHolders, dupRows,
    dispoWork: [...dispoWork.values()]
      .map(g => ({ ...g, days: uniqDays(g.days) }))
      .sort((a, b) => b.days.length - a.days.length),
    shiftNoP: [...shiftNoP.values()].map(g => ({ ...g, days: uniqDays(g.days) })) };
}

export function syncAssignBridge(db, userId = null, horizonDays = 35) {
  const map = scheduleHolderMap(db, horizonDays);
  if (!map.crewCount) return { made: 0, days: 0 };
  const { holder, idByFio, horizon } = map;
  const today = horizon[0];
  // Дни, занятые ручными закреплениями (или клэшем водителя на другом
  // борту руками), вычитаем из своих.
  const manualVeh = new Set();
  const manualDrv = new Set();
  for (const row of db.prepare(`SELECT vehicle_id, driver_id, starts_at, ends_at
      FROM driver_assignments WHERE note NOT LIKE 'из графика%' AND ends_at > ?`).all(today)) {
    for (const day of horizon) {
      if (row.starts_at <= day && row.ends_at > day) {
        manualVeh.add(row.vehicle_id + '|' + day);
        if (row.driver_id) manualDrv.add(row.driver_id + '|' + day);
      }
    }
  }
  // Пересборка своих записей: будущая часть удаляется, пересекающие
  // сегодня — подрезаются (история остаётся историей).
  db.exec('BEGIN IMMEDIATE');
  let made = 0;
  let days = 0;
  try {
    db.prepare(`DELETE FROM driver_assignments
      WHERE note LIKE 'из графика%' AND starts_at >= ?`).run(today);
    db.prepare(`UPDATE driver_assignments SET ends_at=?
      WHERE note LIKE 'из графика%' AND starts_at < ? AND ends_at > ?`).run(today, today, today);
    const insert = db.prepare(`INSERT INTO driver_assignments(
        id,driver_id,vehicle_id,starts_at,ends_at,note,created_by)
      VALUES(?,?,?,?,?,'из графика',?)`);
    const byVehicle = new Map();
    for (const [key, drvId] of holder) {
      if (drvId === MANY) continue;
      const [vid, day] = key.split('|');
      if (manualVeh.has(vid + '|' + day) || manualDrv.has(drvId + '|' + day)) continue;
      if (!byVehicle.has(vid)) byVehicle.set(vid, new Map());
      byVehicle.get(vid).set(day, drvId);
    }
    for (const [vid, map] of byVehicle) {
      let start = null;
      let prevDay = null;
      let prevDrv = null;
      const flush = () => {
        if (!start) return;
        insert.run(randomUUID(), prevDrv, vid, start, dayIso(Date.parse(prevDay + 'T00:00:00Z'), 1), userId);
        made += 1;
        start = null;
      };
      for (const day of horizon) {
        const drvId = map.get(day);
        if (!drvId) { flush(); prevDay = null; prevDrv = null; continue; }
        days += 1;
        if (!start || drvId !== prevDrv) { flush(); start = day; }
        prevDay = day;
        prevDrv = drvId;
      }
      flush();
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { made, days };
}

// Мост «П в плане → пересменка-диспозиция машины» для изменённых
// экипажей. Создаёт shift-сутки с пометкой «из графика», убирает свои
// же пометки, если П сняли; ручные интервалы старой вкладки не трогает,
// при пересечении с любой существующей диспозицией — день пропускает.
export function syncShiftBridge(db, crewIds, userId = null, horizonDays = 35) {
  const crews = loadCrews(db, crewIds);
  if (!crews.size) return { created: 0, removed: 0 };
  const vehicleByPlate = new Map(db.prepare(`SELECT id, plate FROM vehicles`).all()
    .map(row => [canonPlate(row.plate), row.id]));
  const todayMs = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  const result = { created: 0, removed: 0 };
  for (const crew of crews.values()) {
    for (const ts of crew.ts || []) {
      const vehicleId = vehicleByPlate.get(canonPlate(ts.tyagach));
      if (!vehicleId) continue;
      // Желаемые дни пересменки: П/РП у СВОЕГО водителя этой машины.
      const want = new Map();
      for (const drv of crew.drv || []) {
        if (drv.ts !== ts.id) continue;
        for (let offset = 0; offset < horizonDays; offset += 1) {
          const iso = dayIso(todayMs, offset);
          if (['П', 'РП'].includes(planCode(drv, iso))) want.set(iso, drv.fio);
        }
      }
      const horizonIso = dayIso(todayMs, horizonDays);
      const existing = db.prepare(`SELECT id, starts_at, ends_at, note FROM vehicle_dispositions
        WHERE vehicle_id=? AND kind='shift' AND starts_at < ? AND ends_at > ?`)
        .all(vehicleId, `${horizonIso}T00:00:00.000Z`, new Date(todayMs).toISOString());
      const mine = existing.filter(item => String(item.note).startsWith('из графика'));
      const mineByDay = new Map(mine.map(item => [String(item.starts_at).slice(0, 10), item]));
      for (const [iso, fio] of want) {
        if (mineByDay.has(iso)) continue;
        const dayStart = `${iso}T00:00:00.000Z`;
        const dayEnd = new Date(Date.parse(dayStart) + 86_400_000).toISOString();
        // Любая существующая диспозиция в этих сутках — день не наш.
        const busy = db.prepare(`SELECT 1 FROM vehicle_dispositions
          WHERE vehicle_id=? AND starts_at < ? AND ends_at > ? LIMIT 1`)
          .get(vehicleId, dayEnd, dayStart);
        if (busy) continue;
        db.prepare(`INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at,note,purpose,created_by,updated_by)
          VALUES(?,?,?,?,?,?,'',?,?)`).run(randomUUID(), vehicleId, 'shift',
          dayStart, dayEnd, `из графика: ${String(fio).split(/\s+/)[0]}`, userId, userId);
        result.created += 1;
      }
      for (const item of mine) {
        const iso = String(item.starts_at).slice(0, 10);
        if (!want.has(iso)) {
          db.prepare('DELETE FROM vehicle_dispositions WHERE id=?').run(item.id);
          result.removed += 1;
        }
      }
    }
  }
  return result;
}

// Автофакт: рейс или перегон машины в день D подтверждает факт-слой
// того, кто по ПЛАНУ был за рулём (свой водитель с «в»/«П»/«РП» или
// замещающий по хвосту номера). Пустая клетка факта получает плановый
// код; занятую руками не трогаем; «двое на машине» — пропуск.
export function runScheduleAutoFact(db, userId = null, daysBack = 3) {
  const crews = loadCrews(db);
  if (!crews.size) return { marks: 0 };
  const todayMs = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  const fromIso = new Date(todayMs - daysBack * 86_400_000).toISOString();
  const nowIso = new Date().toISOString();
  const busyByVehicle = new Map();
  const markBusy = (vehicleId, fromMs, toMs) => {
    if (!busyByVehicle.has(vehicleId)) busyByVehicle.set(vehicleId, []);
    busyByVehicle.get(vehicleId).push([fromMs, toMs]);
  };
  for (const trip of db.prepare(`SELECT vehicle_id, starts_at, ends_at, unloaded_at, status
      FROM trips WHERE status<>'rejected' AND starts_at < ? AND COALESCE(unloaded_at, ends_at) > ?`)
    .all(nowIso, fromIso)) {
    const from = Date.parse(trip.starts_at);
    const rawTo = trip.unloaded_at ? Date.parse(trip.unloaded_at)
      : ['plan', 'run'].includes(trip.status)
        ? Math.max(Date.parse(trip.ends_at), Date.now()) : Date.parse(trip.ends_at);
    markBusy(trip.vehicle_id, from, rawTo);
  }
  for (const move of db.prepare(`SELECT vehicle_id, starts_at, ends_at FROM vehicle_dispositions
      WHERE kind='transfer' AND starts_at < ? AND ends_at > ?`).all(nowIso, fromIso)) {
    markBusy(move.vehicle_id, Date.parse(move.starts_at), Date.parse(move.ends_at));
  }
  const vehicleByPlate = new Map(db.prepare('SELECT id, plate FROM vehicles').all()
    .map(row => [canonPlate(row.plate), row.id]));
  const touched = new Set();
  let marks = 0;
  // Покрытие обкатки: сколько машино-дней с работой план назвал
  // однозначно — гейт этапа 3 (замер руководителю каждое утро).
  const counters = { busyDays: 0, noHolder: 0, many: 0, already: 0 };
  for (const crew of crews.values()) {
    for (const ts of crew.ts || []) {
      const vehicleId = vehicleByPlate.get(canonPlate(ts.tyagach));
      const spans = vehicleId ? busyByVehicle.get(vehicleId) : null;
      if (!spans) continue;
      for (let offset = 0; offset <= daysBack; offset += 1) {
        const iso = dayIso(todayMs, -offset);
        const dayStart = Date.parse(`${iso}T00:00:00Z`);
        if (!spans.some(([from, to]) => from < dayStart + 86_400_000 && to > dayStart)) continue;
        // Кто за рулём по плану: свой водитель или замещающий по хвосту.
        const holders = [];
        for (const other of crews.values()) {
          for (const drv of other.drv || []) {
            const code = planCode(drv, iso);
            if ((drv.ts === ts.id && ['в', 'П', 'РП'].includes(code)) ||
                (code && code === tail3(ts.tyagach))) {
              holders.push({ crew: other, drv, code });
            }
          }
        }
        counters.busyDays += 1;
        if (!holders.length) { counters.noHolder += 1; continue; }
        if (holders.length > 1) { counters.many += 1; continue; }
        const { crew: holderCrew, drv, code } = holders[0];
        if (factCode(drv, iso)) { counters.already += 1; continue; }
        setFact(drv, iso, code);
        touched.add(holderCrew.id);
        marks += 1;
      }
    }
  }
  if (touched.size) {
    const snapshot = Object.fromEntries([...crews].filter(([id]) => touched.has(id)));
    applyScheduleSync(db, {
      since: Number(metaGet(db, 'schedule_rev') || 0),
      crews: snapshot,
      log: [{ t: new Date().toISOString(), a: 'планер',
        what: `автофакт: рейсы и перегоны подтвердили ${marks} отметок факта` }]
    }, userId);
  }
  return { marks, ...counters };
}

// Достройка из планера (решение руководителя 17.09: «данные по ТС и
// водителям достраиваем из планера»). Идемпотентна: добавляет только
// то, чего в графике нет. Машины планера вне графика — в экипаж
// «Резерв» (руководитель раскидает по экипажам в самом графике);
// активные водители планера вне графика — в экипаж их машины.
export function augmentScheduleFromPlanner(db, userId = null) {
  const rows = db.prepare('SELECT id, body FROM schedule_crews').all();
  if (!rows.length) return { added: 0, note: 'график пуст — сначала посев' };
  const crews = new Map(rows.map(row => [row.id, JSON.parse(row.body)]));
  projectCrews(db,Object.fromEntries(crews));
  const canon = value => String(value || '').toLowerCase().replace(/\s+/g, '');
  const tsByPlate = new Map();
  const crewByTsId = new Map();
  let maxT = 0;
  let maxD = 0;
  for (const crew of crews.values()) {
    for (const ts of crew.ts || []) {
      tsByPlate.set(canon(ts.tyagach), ts);
      crewByTsId.set(ts.id, crew);
      maxT = Math.max(maxT, Number(String(ts.id).replace(/\D/g, '')) || 0);
    }
    for (const drv of crew.drv || []) {
      maxD = Math.max(maxD, Number(String(drv.id).replace(/\D/g, '')) || 0);
    }
  }
  // Сличение людей: полное ФИО, а при сокращённой записи в графике
  // («Тулчин Олег» против «Тулчин Олег Иванович» в планере) — по
  // «Фамилия Имя», только когда такая пара однозначна с обеих сторон.
  // Суффиксы-пометки в скобках («(н)») в сравнении не участвуют
  // (canonFio/fioWords — модульные, ими же живёт мост явки этапа 3).
  const pairOf = value => fioWords(value).slice(0, 2).join(' ');
  const fioSet = new Set();
  const pairCount = new Map();
  const monthKeys = new Set();
  for (const crew of crews.values()) {
    for (const drv of crew.drv || []) {
      if (drv.vac) continue;
      fioSet.add(canonFio(drv.fio));
      const pair = pairOf(drv.fio);
      if (pair) pairCount.set(pair, (pairCount.get(pair) || 0) + 1);
      for (const layer of ['plan', 'fact']) {
        // Только валидные «ГГГГ-ММ»: строка, заведённая старым прототипом,
        // несла ключи «aug»/«sep» — daysIn давал NaN, Array(NaN) ронял
        // всю ежечасную достройку (сбой 20.10, экипаж X179…944).
        Object.keys(drv[layer] || {}).forEach(key => {
          if (/^\d{4}-\d{2}$/.test(key)) monthKeys.add(key);
        });
      }
    }
  }
  // Пустые ленты всех месяцев графика: клиентская сетка ждёт массив дней
  // у каждого водителя, добавленный без лент ронял бы рендер и кисть.
  const daysIn = key => new Date(Number(key.slice(0, 4)), Number(key.slice(5, 7)), 0).getDate();
  const blankLayers = () => {
    const plan = {};
    const fact = {};
    for (const key of monthKeys) {
      plan[key] = Array(daysIn(key)).fill('');
      fact[key] = Array(daysIn(key)).fill('');
    }
    return { plan, fact };
  };
  const report = { addedVehicles: [], addedDrivers: [], fixes: [], markedOut: [], returned: [] };
  const touched = new Set();
  // Опечатка исходного файла: т492ат58 нет в парке, на проде — т492ве58.
  const typo = tsByPlate.get('т492ат58');
  if (typo && !tsByPlate.get('т492ве58') &&
      db.prepare(`SELECT 1 FROM vehicles WHERE LOWER(REPLACE(plate,' ',''))='т492ве58'`).get()) {
    typo.tyagach = 'т492ве58';
    tsByPlate.set('т492ве58', typo);
    report.fixes.push('т492ат58 → т492ве58');
    touched.add(typo.crew);
  }
  let reserve = crews.get('E-RES') || null;
  const ensureReserve = () => {
    if (reserve) return reserve;
    reserve = { id: 'E-RES', ts: [], drv: [] };
    crews.set(reserve.id, reserve);
    return reserve;
  };
  const vehicles = db.prepare(`SELECT v.id, v.plate, v.trailer_plate, t.name type_name
    FROM vehicles v LEFT JOIN vehicle_types t ON t.id=v.type_id
    WHERE v.status<>'out'`).all();
  for (const vehicle of vehicles) {
    if (tsByPlate.has(canon(vehicle.plate))) continue;
    const crew = ensureReserve();
    const ts = { id: `T${++maxT}`, vehicleId:vehicle.id, tyagach: vehicle.plate,
      pricep: vehicle.trailer_plate || '', tip: String(vehicle.type_name || '').slice(0, 12),
      filial: 'Пенза', crew: crew.id };
    crew.ts.push(ts);
    tsByPlate.set(canon(vehicle.plate), ts);
    crewByTsId.set(ts.id, crew);
    report.addedVehicles.push(vehicle.plate);
    touched.add(crew.id);
  }
  // Вывод из эксплуатации: статус «Выведен» в справочнике доезжает до
  // графика меткой ts.out (дата вывода) — клиент запирает клетки строки
  // машины с этой даты и прячет сцепку, когда весь видимый период после
  // вывода и коды водителей пусты. Возврат в работу метку снимает.
  const outByPlate = new Map(db.prepare(`SELECT plate,
      COALESCE(out_since, substr(updated_at,1,10)) out_since
    FROM vehicles WHERE status='out'`).all()
    .map(row => [canon(row.plate), row.out_since]));
  for (const crew of crews.values()) {
    for (const ts of crew.ts || []) {
      const out = outByPlate.get(canon(ts.tyagach)) || null;
      if (out && ts.out !== out) {
        ts.out = out;
        report.markedOut.push(`${ts.tyagach} с ${out}`);
        touched.add(crew.id);
      } else if (!out && ts.out) {
        delete ts.out;
        report.returned.push(ts.tyagach);
        touched.add(crew.id);
      }
    }
  }
  const drivers = db.prepare(`SELECT d.full_name, d.phone, v.plate FROM drivers d
    LEFT JOIN vehicles v ON v.id=d.vehicle_id WHERE d.status<>'fired'`).all();
  const plannerPairCount = new Map();
  for (const driver of drivers) {
    const pair = pairOf(driver.full_name);
    if (pair) plannerPairCount.set(pair, (plannerPairCount.get(pair) || 0) + 1);
  }
  for (const driver of drivers) {
    if (fioSet.has(canonFio(driver.full_name))) continue;
    const pair = pairOf(driver.full_name);
    if (pair && pairCount.get(pair) === 1 && plannerPairCount.get(pair) === 1) continue;
    const ts = driver.plate ? tsByPlate.get(canon(driver.plate)) : null;
    const crew = ts ? crewByTsId.get(ts.id) : ensureReserve();
    crew.drv.push({ id: `D${++maxD}`, fio: driver.full_name, tel: driver.phone || '',
      crew: crew.id, filial: ts?.filial || 'Пенза', ts: ts?.id || '',
      rezhim: '', logist: '', vac: false, ...blankLayers() });
    fioSet.add(canonFio(driver.full_name));
    report.addedDrivers.push(driver.full_name);
    touched.add(crew.id);
  }
  if (touched.size) {
    applyScheduleSync(db, {
      since: Number(metaGet(db, 'schedule_rev') || 0),
      crews: Object.fromEntries([...crews].filter(([id]) => touched.has(id))),
      log: [{ t: new Date().toISOString(), a: 'планер',
        what: `достройка из планера: машин +${report.addedVehicles.length}, ` +
          `водителей +${report.addedDrivers.length}` +
          (report.markedOut.length ? `, выведены: ${report.markedOut.join(', ')}` : '') +
          (report.returned.length ? `, возвращены в работу: ${report.returned.join(', ')}` : '') +
          (report.fixes.length ? `, исправления: ${report.fixes.join(', ')}` : '') }]
    }, userId);
  }
  return report;
}
