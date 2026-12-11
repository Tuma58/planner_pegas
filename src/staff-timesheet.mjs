import {compareMonth,setLeave} from './office-leave.mjs';
// Google Sheets values, A1 through the monthly adjustment column.
// Review only. Never replace scheduled staff_shifts with actual attendance.
const absent = new Set(['ОТ','ДО','Б','УВ','В','ДЕК','О','ОГ']);
const worked = new Set(['Я','Д','Н','СС','МЦ','АР','ВР','6','12','Д 1.2','Н 1.2','Д 1.25','Н 1.25']);
export function previewTimesheet(values, department, period) {
  const [meta, header, ...rows] = values;
  if (!/^\d{4}-(0[1-9]|1[012])$/.test(period)) throw Error('Неверный период');
  const [year, month] = period.split('-');
  const count = new Date(Date.UTC(+year,+month,0)).getUTCDate();
  if (meta[0] !== department || meta[2] !== month+'/'+year ||
      header[7+count] !== 'Поправка смен' ||
      Array.from({length:count},(_,i)=>Number(header[7+i])).some((v,i)=>v!==i+1))
    throw Error('Проверьте отдел, период и календарь');
  const seen = new Set();
  return rows.map(row=>{
    const [code,name,position] = row;
    if (!code || !name || !position || seen.has(code)) throw Error('Пустая карточка или повтор кода');
    seen.add(code);
    const adjustment = Number(row[7+count] || 0);
    if (!Number.isInteger(adjustment)) throw Error('Неверная поправка');
    const days = Array.from({length:count},(_,i)=>String(row[7+i]??'').trim());
    for (const mark of days) if (mark && !absent.has(mark) && !worked.has(mark))
      throw Error('Неизвестная отметка '+mark);
    const shifts = days.some(Boolean) || adjustment ? days.filter(v=>worked.has(v)).length+adjustment : null;
    if ((shifts??0)<0 || (shifts===null ? !!row[4] : String(shifts)!==String(row[4])))
      throw Error('Расхождение смен '+code);
    return {department,period,code,name,position,days,adjustment,shifts,comment:row[6]||'',
      needsReview:!!adjustment || shifts===null || code.startsWith('TMP-')};
  });
}

const transitions = {
  'Черновик':{'На согласовании':'lead'},
  'На согласовании':{'Черновик':'director','Утверждён':'director'},
  'Утверждён':{'Начислено':'accountant','Черновик':'director'},
  'Начислено':{'Закрыт':'director','Черновик':'director'}
};
// Actor capabilities must come from the server, never from sheet cells.
export function transitionTimesheet(record, next, actor, reason='') {
  const required = transitions[record.status]?.[next];
  if (!actor.id || !required || actor.capability!==required ||
      (required==='lead' && actor.department!==record.department)) throw Error('Переход запрещён');
  if (next==='Черновик' && !reason.trim()) throw Error('Укажите причину возврата');
  return {...record,status:next,history:[...(record.history||[]),{
    from:record.status,to:next,by:actor.id,at:new Date().toISOString(),reason
  }]};
}

export const departments = ['Штаб','Логистика','Отдел эксплуатации','ТОиР'];
// Explicit user IDs only. A general staff or admin role does not grant payroll access.
export function sheetActor(user, config = process.env.STAFF_TIMESHEET_ACCESS, directorId = process.env.STAFF_TIMESHEET_DIRECTOR_ID) {
  if (!user?.id || Number(user.guest) || Number(user.must_change_password)) return null;
  if (user.id === directorId) return {id:user.id, capability:'director'};
  if (!config) return null;
  let grants;
  try { grants = JSON.parse(config); } catch { return null; }
  const grant = grants?.[user.id];
  if (['director','accountant'].includes(grant)) return {id:user.id, capability:grant};
  return departments.includes(grant) ? {id:user.id,capability:'lead',department:grant} : null;
}

export function importSheets(db, source) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('CREATE TABLE IF NOT EXISTS office_timesheets(period TEXT, department TEXT, revision INTEGER, payload TEXT, PRIMARY KEY(period,department))');
    for (const [period, groups] of Object.entries(source.months)) {
      const seen = new Set();
      for (const department of departments) {
        const rows = previewTimesheet(groups[department],department,period);
        if (!rows.length) throw Error('Пустой отдел');
        for (const row of rows) {
          if (seen.has(row.code)) throw Error('Повтор сотрудника');
          seen.add(row.code);
          row.plan = row.days.map(()=> '');
          if (period==='2026-11') {
            const matches = source.pay.filter(([d,n])=>d===department && n===row.name);
            if (matches.length!==1) throw Error('Проверьте сопоставление начислений');
            [, ,row.cents,row.payNote] = matches[0];
          } else row.cents = null;
        }
        if (department==='Штаб' && period==='2026-11') {
          const extra = source.pay.find(([d,n])=>d===department && n==='Руководитель направления');
          if (extra) rows.push({code:'direction',name:extra[1],cents:extra[2],payNote:extra[3],financeOnly:true});
        }
        const record = {period,department,leaves:[],status:'Черновик',history:[],rows};
        for (const leave of source.leaves?.[period]?.[department] || []) {
          setLeave(record,{id:'import',capability:'director'},leave);
        }
        db.prepare('INSERT INTO office_timesheets VALUES (?,?,1,?)').run(period,department,JSON.stringify(record));
      }
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

function view(record, actor) {
  if (actor.capability!=='lead') return record;
  const rows = record.rows.filter(r=>!r.financeOnly).map(({cents,payNote,...rest})=>rest);
  return {...record,rows,history:record.history.filter(h=>!h.finance)};
}

export function sheets(db, actor, body=null) {
  if (!actor || !['lead','director','accountant'].includes(actor.capability)) throw Error('Нет доступа');
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='office_timesheets'").get())
    throw Error('Табели ещё не импортированы');
  const records = db.prepare('SELECT * FROM office_timesheets ORDER BY period DESC, department').all()
    .filter(r=>actor.capability!=='lead'||r.department===actor.department)
    .map(r=>({...JSON.parse(r.payload),revision:r.revision}));
  if (body) {
    const idx = records.findIndex(r=>r.period===body.period && r.department===body.department);
    let rec = records[idx];
    if (!rec || rec.revision!==body.revision) throw Error('Обновите табель или проверьте доступ');
    const director = actor.capability==='director';
    if (body.mode==='leave' && !body.next) {
      setLeave(rec,actor,body.leave||{});
    } else if (body.next) {
      if (body.next==='Начислено' && rec.rows.some(r=>r.cents==null && !r.payNote))
        throw Error('Для пропущенных начислений укажите причину');
      const who = director && rec.department==='Штаб' && body.next==='На согласовании'
        ? {...actor,capability:'lead',department:'Штаб'} : actor;
      rec = transitionTimesheet(rec,body.next,who,String(body.reason||'').slice(0,500));
    } else {
      const finance = body.mode==='pay';
      if (finance ? (actor.capability==='lead'||!['Черновик','Утверждён'].includes(rec.status))
        : (rec.status!=='Черновик'||actor.capability==='accountant'||!['plan','days'].includes(body.mode)))
        throw Error('Изменение запрещено');
      if (!Array.isArray(body.edits)||!body.edits.length) throw Error('Нет изменений');
      const changes=[];
      for (const edit of body.edits) {
        const row=rec.rows.find(r=>r.code===edit.code);
        if (!row || (!finance && row.financeOnly)) throw Error('Неизвестный код');
        const note=String(edit.note??'').slice(0,500);
        if (finance) {
          if (!note.trim() || (edit.cents!==null && (!Number.isSafeInteger(edit.cents)||edit.cents<0)))
            throw Error('Проверьте сумму и основание');
          changes.push({code:row.code,from:row.cents,to:edit.cents,note,oldNote:row.payNote});
          row.cents=edit.cents; row.payNote=note;
        } else {
          const marks=edit.marks;
          if (!Array.isArray(marks)||marks.length!==row.days.length||
              marks.some(v=>v!==''&&!worked.has(v)&&!absent.has(v))) throw Error('Проверьте отметки');
          changes.push({code:row.code,from:row[body.mode],to:marks,oldNote:row.comment,note,oldAdjustment:row.adjustment});
          row[body.mode]=marks;
          if (body.mode==='days') {
            if (!Number.isInteger(edit.adjustment)||Math.abs(edit.adjustment)>31) throw Error('Проверьте поправку');
            row.adjustment=edit.adjustment;
            changes.at(-1).adjustment=row.adjustment;
            row.comment=note;
            row.shifts=marks.some(Boolean)||row.adjustment ? marks.filter(v=>worked.has(v)).length+row.adjustment : null;
            if (row.shifts<0) throw Error('Отрицательное число смен');
          }
        }
      }
      rec.history.push({at:new Date().toISOString(),by:actor.id,mode:body.mode,finance,changes});
    }
    const result=db.prepare('UPDATE office_timesheets SET payload=?, revision=revision+1 WHERE period=? AND department=? AND revision=?')
      .run(JSON.stringify(rec),rec.period,rec.department,rec.revision);
    if (!result.changes) throw Error('Табель уже изменён');
    rec.revision++;
    records[idx]=rec;
  }
  return {role:actor.capability,records:records.map(r=>compareMonth(view(r,actor)))};
}
