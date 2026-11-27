import { nearestCity } from './assistant-location.mjs';
import { roadKm, settingsObject } from './db.mjs';
import { transitHours } from './planner-service.mjs';
import { managesTasks, managementIntent, taskSnapshot } from './assistant-reports.mjs';
import { kbSearch, kbStem, kbTokens } from '../public/assets/kb.js';
import { hasPermission, rolesOf } from './permissions.mjs';

const missing = { status: 'missing', text: 'По этому вопросу пока нет ответа в подключённых источниках.' };
const missingFor = topic => ({ ...missing, topic });
const denied = { status: 'denied', text: 'Недостаточно прав для этого запроса.' };
const answer = (text, source) => ({ status: 'answered', text, source });
const clarify = text => ({ status: 'clarify', text });
const platePattern = /(?:^|[^\p{L}\d])([A-ZА-Я]\s*\d{3}\s*[A-ZА-Я]{2}\s*\d{2,3})(?!\d)/iu;
const latinPlate = 'ABEKMHOPCTYX';
const cyrillicPlate = 'АВЕКМНОРСТУХ';
// Диспетчеры часто называют машину только по трём цифрам основной части номера.
function vehicleReference(query) {
  const full = query.match(platePattern)?.[1];
  if (full) return full;
  return query.match(/(?:^|\s)(?:где(?:\s+(?:сейчас|находится))?(?:\s+(?:тс|машина|тягач))?|пересменка(?:\s+по)?|координаты(?:\s+тс)?)\s*[№#]?\s+(\d{3})(?=$|[?!.;,\s])/iu)?.[1];
}

function normalizePlate(value) {
  return value.replace(/\s/g, '').toUpperCase()
    .replace(/[ABEKMHOPCTYX]/g, char => cyrillicPlate[latinPlate.indexOf(char)]);
}

function matchingVehicles(db, reference) {
  const key = normalizePlate(reference);
  const digits = key.match(/\d{3}/)[0];
  return db.prepare('SELECT id, plate FROM vehicles WHERE plate LIKE ? ORDER BY plate').all('%'+digits+'%')
    .filter(vehicle => {
      const number = normalizePlate(vehicle.plate);
      return key.length === 3 ? /^[А-Я](\d{3})[А-Я]{2}\d{2,3}$/u.exec(number)?.[1] === key : number === key;
    });
}

const time = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Moscow'
});
function formatTime(value) {
  if (!value) return 'время неизвестно';
  const iso = value.replace(' ', 'T');
  const date = new Date(/(?:Z|[+-]\d{2}:\d{2})$/i.test(iso) ? iso : iso + 'Z');
  return Number.isFinite(+date) ? time.format(date) + ' МСК' : 'время неизвестно';
}

const unloadForecast = text => /выгруз/iu.test(text) && /успе|опозд|прибуд|прогноз|транзит|прибыт/iu.test(text);
const forecastPlate = text => vehicleReference(text) || text.match(/^\s*(\d{3})(?=\s|[?!.,]|$)/u)?.[1]
  || text.match(/(?:тс|машин[аыу]|номер)\s*[№#]?\s*(\d{3})(?!\d)/iu)?.[1];

function forecastContext(db,user,id,text) {
  if (!unloadForecast(text) || forecastPlate(text)) return text;
  const earlier = db.prepare(`SELECT prev.question FROM assistant_inbox here JOIN assistant_inbox prev
    ON prev.user_id=here.user_id AND prev.rowid<here.rowid
    AND datetime(prev.created_at)>=datetime(here.created_at,'-30 minutes')
    WHERE here.user_id=? AND here.request_key=? ORDER BY prev.rowid DESC LIMIT 6`).all(user.id,id);
  for (const item of earlier) {
    const plate = unloadForecast(item.question) ? forecastPlate(item.question) : vehicleReference(item.question);
    if (plate) return text+' ТС '+plate;
    if (!unloadForecast(item.question)) break;
  }
  return text;
}

function forecast(db,user,query,now,calculation) {
  if (!hasPermission(user,'planner:read')) return denied;
  const plate = forecastPlate(query);
  if (!plate) return clarify('Для какой машины проверить выгрузку? Укажите госномер.');
  const vehicles = matchingVehicles(db,plate);
  if (vehicles.length>1) return clarify('Уточните полный госномер: '+vehicles.map(v=>normalizePlate(v.plate)).join(', '));
  const unavailable = text => ({status:'missing',topic:'position',text});
  if (!vehicles.length) return unavailable('В парке нет машины с таким номером.');
  const vehicle=vehicles[0];
  const stops=db.prepare(`SELECT t.id trip_id,t.order_no,s.seq,s.kind,s.point,s.planned_arrival,s.actual_arrival,s.actual_departure
    FROM trips t LEFT JOIN trip_stops s ON s.trip_id=t.id
    WHERE t.vehicle_id=? AND t.status='run' ORDER BY t.id,s.seq`).all(vehicle.id);
  const candidates=stops.filter(s=>s.kind==='D' && !s.actual_departure);
  if (!candidates.length) return unavailable(vehicle.plate+' · Нет предстоящей выгрузки в активном рейсе.');
  const choices=candidates.map((s,i)=>(i+1)+'. Рейс '+(s.order_no||s.trip_id)+' · '+s.point);
  const index=query.match(/(?:точк[ау]|вариант)\s*[№#]?\s*(\d+)/iu);
  const target=index ? candidates[Number(index[1])-1] : candidates.length===1 ? candidates[0] : null;
  if (!target) return clarify(vehicle.plate+' · Выберите выгрузку, например «точка 1».\n'+choices.join('\n'));
  const prefix=vehicle.plate+' · рейс '+(target.order_no||target.trip_id)+' · '+target.point+'\n';
  const plan=Date.parse(target.planned_arrival);
  if (!Number.isFinite(plan)) return unavailable(prefix+'Для точки не указано плановое время прибытия.');
  if (target.actual_arrival) return answer(prefix+'Прибытие зафиксировано '+formatTime(target.actual_arrival)+'. План: '+formatTime(target.planned_arrival)+'.','Факты рейса');
  const gps=db.prepare('SELECT latitude,longitude,fixed_at FROM vehicle_positions WHERE vehicle_id=?').get(vehicle.id);
  const age=now-Date.parse(gps?.fixed_at);
  if (!Number.isFinite(age)||age<0||age>15*60000||![gps.latitude,gps.longitude].every(Number.isFinite)) {
    return unavailable(prefix+'План: '+formatTime(target.planned_arrival)+'. Для прогноза нужна свежая позиция Pilot.');
  }
  const pending=stops.filter(s=>s.trip_id===target.trip_id && !s.actual_departure && s.seq<=target.seq);
  let previous=gps,km=0;
  for (const stop of pending) {
    const points=db.prepare(`SELECT DISTINCT latitude,longitude FROM addresses WHERE (name=? OR address=?)
      AND latitude IS NOT NULL AND longitude IS NOT NULL LIMIT 2`).all(stop.point,stop.point);
    if (points.length!==1) return unavailable(prefix+'Требуются однозначные координаты точки «'+stop.point+'».');
    km+=roadKm(previous.latitude,previous.longitude,points[0].latitude,points[0].longitude);
    previous=points[0];
  }
  const hours=transitHours(km,calculation ? calculation() : settingsObject(db).calculation,pending.length-1);
  const eta=now+hours*3600000,delta=Math.round((plan-eta)/60000);
  const conclusion=delta<0 ? 'По нормативу машина рискует опоздать на '+Math.abs(delta)+' мин.' : 'По нормативу машина успевает с запасом '+delta+' мин.';
  return {...answer(conclusion+'\n'+prefix+'План: '+formatTime(target.planned_arrival)+'. Прогноз: '+formatTime(new Date(eta).toISOString())+
    '. '+(delta>=0?'Расчётный запас ':'Расчётное опоздание ')+Math.abs(delta)+' мин.\nОценка расстояния по координатам с дорожным коэффициентом: '+km+
    ' км. Норматив транзита: '+hours.toFixed(1)+' ч. Позиция на '+formatTime(gps.fixed_at)+'.','Pilot · точки рейса · норматив Планера'),marginMinutes:delta};
}

function composeVehicleAnswer(db,user,query,now,learn) {
  const position = /где|координат|местоположен|позици/iu.test(query);
  const shift = /пересмен/iu.test(query);
  const route = query.match(/расстояни[ея].*?от\s+(.+?)\s+до\s+(.+?)(?:[?!.;,]|$)/iu);
  const steps = [position && 'position',shift && 'shift',route && 'route'].filter(Boolean);
  if (steps.length < 2) return null;
  if (!hasPermission(user,'planner:read')) return denied;
  const plate = vehicleReference(query);
  if (!plate) return clarify('Укажите госномер машины для составного запроса.');
  const key = steps.join('+');
  const stored = db.prepare('SELECT steps FROM assistant_operations WHERE operation_key=?').get(key);
  const plan = stored?.steps === JSON.stringify(steps) ? JSON.parse(stored.steps) : steps;
  const prompts = {position:'Где ТС '+plate+'?', shift:'Когда пересменка '+plate+'?',route:route?.[0]};
  const answers = plan.map(step => resolveSingleQuery(db,user,prompts[step],now));
  const clarification = answers.find(item => item.status === 'clarify');
  if (clarification) return clarification;
  const allAnswered = answers.every(item => item.status==='answered');
  if (learn && allAnswered && !stored) {
    db.prepare('INSERT INTO assistant_operations(operation_key,steps) VALUES(?,?) ON CONFLICT DO NOTHING')
      .run(key,JSON.stringify(plan));
  }
  const labels = {position:'Позиция',shift:'Пересменка',route:'Расстояние'};
  const text = answers.map((item,i)=>labels[plan[i]]+' — '+item.text+(item.source?' ('+item.source+')':''));
  if (/успе|успев/iu.test(query)) text.push('Для оценки прибытия нужны место пересменки и прогноз времени в пути.');
  return {status:allAnswered?'answered':'missing',text:text.join('\n'),topic:plan[answers.findIndex(item=>item.status!=='answered')]};
}

export function resolveAssistantQuery(db,user,query,now=Date.now(),learn=false,calculation) {
  if (!managementIntent(query) && unloadForecast(query)) return forecast(db,user,query,now,calculation);
  if (!managementIntent(query) && !/^(как|инструкция|порядок)\s/iu.test(query)) {
    const composed = composeVehicleAnswer(db,user,query,now,learn);
    if (composed) return composed;
  }
  return resolveSingleQuery(db,user,query,now,calculation);
}

function resolveSingleQuery(db, user, query, now, calculation) {
  if (query.startsWith('Анализ процессов Планера') || /^(?:проанализируй|оцени|сделай вывод).*?(?:процесс|ситуаци|парк|смен|работу|финанс|показател|задолжен)/iu.test(query)) {
    return {status:'analysis',analysis:true,text:'Анализ доступных рабочих данных'};
  }
  if (query==='Риски выгрузки по закреплённым за мной рейсам') {
    if (!hasPermission(user,'planner:read')) return denied;
    const vehicles=db.prepare(`SELECT DISTINCT v.plate FROM dispatch_assignments a
      JOIN trips t ON t.id=a.trip_id JOIN vehicles v ON v.id=t.vehicle_id
      WHERE t.status='run' AND a.name=? ORDER BY v.plate`).all(user.full_name || '');
    if (!vehicles.length) return answer('За вами нет закреплённых активных рейсов.','Диспетчерская');
    const lines=[];
    let unknown=0;
    for (const vehicle of vehicles) {
      const result=forecast(db,user,'Успевает на выгрузку ТС '+vehicle.plate+'?',now,calculation);
      if (result.marginMinutes<0) lines.push(result.text);
      else if (!Number.isFinite(result.marginMinutes)) {
        unknown++;
        lines.push(vehicle.plate+' · '+result.text);
      }
    }
    return answer('Проверено закреплённых машин: '+vehicles.length+'. Требуют уточнения: '+unknown+'.\n'+
      (lines.join('\n') || 'Расчётных опозданий нет.'),'Диспетчерская · Pilot · норматив Планера');
  }
  if (/эффективност[ьи] помощника|отч[её]т по помощнику/iu.test(query)) {
    if (!managesTasks(user)) return denied;
    const counts = db.prepare(`SELECT COUNT(*) total, COUNT(h.message_id) forwarded
      FROM assistant_inbox q LEFT JOIN assistant_handoffs h USING(user_id,request_key)
      WHERE datetime(q.created_at)>=datetime('now','-30 days')`).get();
    const learned = db.prepare('SELECT COUNT(*) count FROM assistant_search_examples').get().count;
    const model=db.prepare(`SELECT COUNT(*) total,SUM(state='ready') ready,SUM(state='unavailable') failures,ROUND(AVG(elapsed_ms)) ms
      FROM assistant_language_jobs WHERE state<>'pending' AND datetime(created_at)>=datetime('now','-30 days')`).get();
    return answer('За 30 дней вопросов: '+counts.total+', передано ответственным: '+counts.forwarded+
      '. Формулировок в библиотеке: '+learned+'. Модель разобрала '+(model.ready||0)+' из '+model.total+
      ' сложных вопросов. Сбоев: '+(model.failures||0)+'. Среднее время обработки: '+(model.ms||0)+' мс.','Журнал помощника');
  }
  const intent = managementIntent(query);
  if (intent) {
    if (!managesTasks(user)) return denied;
    return {status: intent, text: intent === 'task' ? 'Проверьте исполнителя, срок и критерий выполнения.' : 'Сводка поставленных вами задач.'};
  }
  if (/^(?:как|инструкция|порядок)\s/iu.test(query)) return searchKnowledge(db, query, user);
  const route = query.match(/расстояни[ея].*?от\s+(.+?)\s+до\s+(.+?)[?!.]*$/iu);
  const shift = /пересмен/iu.test(query);
  const plate = vehicleReference(query);
  const position = /где|позици|местоположен|координат/iu.test(query) &&
    (plate || /(?:^|[^\p{L}])ТС(?!\p{L})|машин|тягач|госномер/iu.test(query));
  if (!(route || shift || position)) return searchKnowledge(db, query, user);
  if (!hasPermission(user, 'planner:read')) return denied;
  if (route) {
    const zones = db.prepare('SELECT id, name FROM zones').all();
    const aliases = db.prepare('SELECT zone_id id, alias name FROM zone_aliases').all();
    const points = [...zones, ...aliases];
    const matchIds = value => {
      const name = value.trim().toLowerCase().replaceAll('ё', 'е');
      const exact = points.filter(row => row.name.toLowerCase().replaceAll('ё', 'е') === name);
      if (exact.length) return [...new Set(exact.map(row => row.id))];
      const key = kbTokens(name).map(kbStem).join(' ');
      if (!key) return [];
      return [...new Set(points.filter(row => kbTokens(row.name).map(kbStem).join(' ') === key)
        .map(row => row.id))];
    };
    const from = matchIds(route[1]);
    const to = matchIds(route[2]);
    if (from.length > 1 || to.length > 1) return clarify('Уточните пункты отправления и назначения.');
    if (!from.length || !to.length) return missingFor('route');
    const row = db.prepare('SELECT distance_km FROM route_rates WHERE from_zone_id=? AND to_zone_id=?').get(from[0], to[0]);
    return row?.distance_km > 0 ? answer(`${row.distance_km} км`, 'Справочник маршрутов') : missingFor('route');
  }
  if (!plate) return clarify(shift ? 'Укажите госномер машины для поиска пересменки.' : 'Укажите госномер машины.');
  const vehicles = matchingVehicles(db,plate);
  if (!vehicles.length) return missingFor(shift ? 'shift' : 'position');
  if (vehicles.length > 1) return clarify('Уточните полный госномер: '+vehicles.map(v=>normalizePlate(v.plate)).join(', ')+'.');
  const vehicle = vehicles[0];
  if (shift) {
    const row = db.prepare(`SELECT starts_at, ends_at FROM vehicle_dispositions
      WHERE vehicle_id=? AND kind='shift' AND datetime(ends_at)>datetime(?)
      ORDER BY starts_at LIMIT 1`).get(vehicle.id, new Date(now).toISOString());
    return row ? answer(`${vehicle.plate}. Плановая пересменка: ${formatTime(row.starts_at)} — ${formatTime(row.ends_at)}.`, 'График ТС') : missingFor('shift');
  }
  const row = db.prepare('SELECT latitude, longitude, fixed_at FROM vehicle_positions WHERE vehicle_id=?').get(vehicle.id);
  if (!row || row.latitude == null || row.longitude == null) return missingFor('position');
  const city=nearestCity(row.latitude,row.longitude);
  if (!city) return missingFor('position');
  const age=now-Date.parse(row.fixed_at);
  const fresh=Number.isFinite(age) && age>=0 && age<15*60000;
  return answer(`${vehicle.plate}. ${city.km===0 ? "У центра города "+city.name : "До "+city.genitive+" примерно "+city.km+" км"}.
Позиция на ${formatTime(row.fixed_at)}.${fresh ? '' : ' Данные могли устареть.'}`, 'Pilot');
}

export function knowledgePhrase(text) {
  return text.toLocaleLowerCase('ru').replaceAll('ё','е').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
}

export function knowledgeAudiences(user) {
  return JSON.stringify(['', ...rolesOf(user)]);
}

function searchKnowledge(db, query, user) {
  const audiences = knowledgeAudiences(user);
  const items = db.prepare('SELECT id, question, answer, section FROM kb_articles WHERE audience IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC LIMIT 500').all(audiences);
  const [first, second] = kbSearch(items, query, 2);
  const exact = items.find(article => knowledgePhrase(article.question) === knowledgePhrase(query));
  if (exact) return answer(exact.answer, 'Справка · ' + exact.question);
  const learned = db.prepare(`SELECT DISTINCT a.id, a.question, a.answer FROM assistant_search_examples e
    JOIN kb_articles a ON a.id=e.article_id WHERE e.phrase=? AND a.audience IN (SELECT value FROM json_each(?)) AND a.not_helped<=a.helped LIMIT 2`)
    .all(knowledgePhrase(query),audiences);
  if (learned.length === 1) return answer(learned[0].answer, 'Справка · ' + learned[0].question);
  if (!first || first.score < Math.max(3, kbTokens(query).length * 2)) return missing;
  if (first.score === second?.score) return clarify('Найдено несколько подходящих статей. Уточните вопрос.');
  return answer(first.article.answer, `Справка · ${first.article.question}`);
}

const ownerSettings = {
  position: 'ASSISTANT_POSITION_OWNER',
  route: 'ASSISTANT_ROUTE_OWNER',
  shift: 'ASSISTANT_SHIFT_OWNER'
};

export function saveAssistantQuestion(db, user, id, question, env, sendMessage, staff = {}) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const { changes } = db.prepare(`INSERT INTO assistant_inbox(user_id,request_key,question)
      VALUES(?,?,?) ON CONFLICT(user_id,request_key) DO NOTHING`).run(user.id, id, question);
    if (changes) {
      let needsModel=false;
      if (env.ASSISTANT_LANGUAGE_ENABLED==='true') {
        const direct=resolveAssistantQuery(db,user,forecastContext(db,user,id,question));
        const linkedRecipient=managementIntent(question)==='task' && /(?:^|\s)(ему|ей)(?:\s|[.,?!]|$)/iu.test(question);
        const mixed = managementIntent(question) && /выгруз|позици|пересмен|координат|опоздан/iu.test(question);
        needsModel=linkedRecipient || mixed || (direct.status==='missing' && !direct.topic) || direct.status==='clarify';
      }
      if (needsModel) {
        db.prepare('INSERT INTO assistant_language_jobs(user_id,request_key,original) VALUES(?,?,?)').run(user.id,id,question);
      } else finishAssistantQuestion(db,user,id,question,env,sendMessage,staff);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function finishAssistantQuestion(db,user,id,query,env,sendMessage,staff,original=query) {
  if (managesTasks(user) && managementIntent(query)==='report') {
    const snapshot=taskSnapshot(db,user,query);
    db.prepare('INSERT OR IGNORE INTO assistant_reports VALUES(?,?,?)').run(user.id,id,JSON.stringify(snapshot));
  }
  if (!managementIntent(query)) handoffMissingQuery(db,user,id,query,env,sendMessage,staff,original);
}

export function clarifyQuestion(db,user,id,original,detail,env,sendMessage,staff) {
  const question = /пересмен|расстояни|где|^как\s/iu.test(detail) ? detail : original.replace(/[?!.,]+$/,'')+' '+detail;
  if (question.length>500) return false;
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT question FROM assistant_inbox WHERE user_id=? AND request_key=?').get(user.id,id);
    if (row?.question === original && resolveAssistantQuery(db,user,forecastContext(db,user,id,original)).status === 'clarify') {
      db.prepare('UPDATE assistant_inbox SET question=? WHERE user_id=? AND request_key=?').run(question,user.id,id);
      handoffMissingQuery(db,user,id,question,env,sendMessage,staff);
    } else if (row?.question !== question) {
      db.exec('ROLLBACK');
      return false;
    }
    db.exec('COMMIT');
    return true;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function handoffMissingQuery(db, user, id, question, env, sendMessage, staff,original=question) {
  const result = resolveAssistantQuery(db, user, forecastContext(db,user,id,question), Date.now(), true);
  if (result.status !== 'missing') return;
  const dutyRole = {position:'dispatcher',route:'logist',shift:'resource'}[result.topic];
  const owners = [];
  if (dutyRole) {
    const local = new Date(Date.now() + 3 * 3600000);
    const minutes = local.getUTCHours()*60 + local.getUTCMinutes();
    for (const [kind,hours] of [['day',staff.dayHours || '08:00–20:00'],['night',staff.nightHours || '20:00–08:00']]) {
      const clock = String(hours).match(/^(\d{2}):(\d{2})\s*[-–—]\s*(\d{2}):(\d{2})$/);
      if (!clock) continue;
      const start = Number(clock[1])*60+Number(clock[2]);
      const end = Number(clock[3])*60+Number(clock[4]);
      const overnight = start > end;
      if (overnight ? minutes>=end && minutes<start : minutes<start || minutes>=end) continue;
      const day = new Date(+local - (overnight && minutes<end ? 86400000 : 0)).toISOString().slice(0,10);
      const duty = db.prepare(`SELECT u.* FROM staff_shifts s JOIN users u ON u.id=s.user_id
        WHERE s.day=? AND s.kind=? AND u.active=1 AND u.guest=0 AND u.deleted_at IS NULL AND u.id<>?
        AND NOT EXISTS(SELECT 1 FROM staff_shifts off WHERE off.day=s.day AND off.user_id=u.id AND off.kind IN ('sick','vacation'))
        ORDER BY u.username`).all(day,kind,user.id).filter(candidate=>rolesOf(candidate).includes(dutyRole));
      if (duty.length===1) owners.push(duty[0].username);
    }
  }
  owners.push(env[ownerSettings[result.topic]],env.ASSISTANT_FALLBACK_OWNER);
  const lookup = db.prepare(`SELECT * FROM users WHERE username=? COLLATE NOCASE
    AND active=1 AND guest=0 AND deleted_at IS NULL AND id<>?`);
  for (const owner of owners) {
    if (!owner?.trim()) continue;
    const recipient = lookup.get(owner.trim(), user.id);
    if (!recipient || (result.topic && !hasPermission(recipient, 'planner:read'))) continue;
    const message = sendMessage(db, user, { text: original, recipientId: recipient.id });
    if (!message.ok) throw new Error(message.error);
    db.prepare(`INSERT INTO assistant_handoffs(user_id,request_key,recipient_id,message_id)
      VALUES(?,?,?,?)`).run(user.id, id, recipient.id, message.id);
    return;
  }
}

export function assistantReply(db, user, id, question, calculation) {
  const current = resolveAssistantQuery(db, user, forecastContext(db,user,id,question),Date.now(),false,calculation);
  if (current.status === 'denied') return current;
  if (current.status === 'report') {
    const row = db.prepare('SELECT snapshot FROM assistant_reports WHERE user_id=? AND request_key=?').get(user.id,id);
    if (!row) return missing;
    const report = JSON.parse(row.snapshot);
    const lines = report.rows.map(r => r.department + ' · открыто ' + r.open + ', просрочено ' + r.overdue + ', выполнено ' + r.done);
    return {...current,text:[report.period,...(lines.length ? lines : ['Задач за период нет.'])].join('\n'),source:report.source};
  }
  if (current.status === 'task') {
    const task = db.prepare('SELECT task_id FROM assistant_task_links WHERE user_id=? AND request_key=?').get(user.id,id);
    return task ? answer('Задача поставлена. Статус доступен в АРМ.', 'Моё рабочее место') : current;
  }
  const handoff = db.prepare(`SELECT recipient_id, message_id FROM assistant_handoffs
    WHERE user_id=? AND request_key=?`).get(user.id, id);
  if (!handoff) return current;
  const reply = db.prepare(`SELECT id, text FROM messages
    WHERE reply_to_id=? AND author_id=? AND recipient_id=? AND chat_id IS NULL
      AND deleted_at IS NULL AND trim(text) <> ''
    ORDER BY id DESC LIMIT 1`).get(handoff.message_id, handoff.recipient_id, user.id);
  if (reply) return { ...answer(reply.text, 'Ответ ответственного в мессенджере'), messageId: reply.id };
  return { status: 'forwarded', text: (unloadForecast(question) ? current.text+'\n' : '')+'Вопрос передан ответственному. Ответ появится в истории помощника.' };
}
