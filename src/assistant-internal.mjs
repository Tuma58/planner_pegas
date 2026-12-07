// Серверный аналитик. Клиент передаёт вопрос, но не SQL, имена таблиц или права.
import {productAnswer,productIntent} from './assistant-product.mjs';
import {DatabaseSync} from 'node:sqlite';
import {hasPermission} from './permissions.mjs';
import {accessOf} from './access.mjs';
import {vehicleCardRights} from './vehicle-card.mjs';
import {agentSearch} from './agent-api.mjs';
import {activeDriverFor} from './planner-service.mjs';
import {searchVisibleMessages} from './messenger.mjs';
import {calendarPeriod} from './assistant-staff-shifts.mjs';
import {mileageReport} from './mileage-report.mjs';
import {releaseBoard} from './release.mjs';

const connections=new WeakMap();
export function openInternalReader(main,path){
  const reader=new DatabaseSync(path,{readOnly:true});
  reader.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000');
  connections.set(main,reader);
  return ()=>{connections.delete(main);reader.close();};
}
const secret=/парол|секрет|токен|api.?ключ|ключ.{0,12}(?:интеграц|доступ)|cookie|password|credential/iu;
export function internalIntent(q){
  if(secret.test(q) && !/как (?:сменить|создать|настроить)/iu.test(q)) return 'protected';
  if(/^(?:поставь|поручи|создай|отправь|напиши|спроси у|как оформить)/iu.test(q)) return null;
  const product=productIntent(q);
  if(product) return product;
  if(/(?:найди|поиск|поищи).*?(?:по всему планеру|во вс[её]м планере|во всех разделах)/iu.test(q)) return 'search';
  if(/интеграц|синхронизац|обмен с 1с/iu.test(q) && /статус|работа|успеш|сбо|ошиб|провер|состояни|последн/iu.test(q)) return 'integration';
  if(/переписк|в чатах|в сообщениях/iu.test(q) && /найди|поиск|поищи|упоминан/iu.test(q)) return 'messages';
  if(/досье|полную картину|все данные|сводк[ау] по (?:машине|борту|тс)/iu.test(q) && /\d{3}|машин|тягач|госномер/iu.test(q)) return 'dossier';
  if(/ремонт|неисправност|заказ.наряд|тоир|техконтрол|готов.{0,15}выпуск/iu.test(q) &&
     /\d{3}|госномер|машин|тягач|(?:^|\s)тс(?=\s|$)/iu.test(q)) return 'repair';
  if(/пробег|накат|сколько\s+(?:км|километров).*?(?:проех|прош)|сколько\s+(?:проех|наезд)/iu.test(q)) return 'mileage';
  return null;
}
const months=['январ','феврал','март','апрел','ма[йея]','июн','июл','август','сентябр','октябр','ноябр','декабр'];
function repairPeriod(q,now){
  const msk=new Date(now+10800000);
  const hits=[...q.matchAll(new RegExp(months.map(m=>'('+m+'[а-я]*)').join('|'),'giu'))];
  if(hits.length>1 || /\d[./-]\d|(?:с|по)\s+\d{1,2}(?!\d)|недел|дн[ея]|квартал|вчера|завтра/iu.test(q)) return null;
  if(!hits.length && !/месяц/iu.test(q)){
    return /\b20\d\d\b|период|год[ау]?\s*$/iu.test(q)?null:{};
  }
  const month=hits.length?hits[0].slice(1).findIndex(Boolean):msk.getUTCMonth()-Number(/прошл|предыдущ/iu.test(q));
  const year=Number(q.match(/\b20\d\d\b/u)?.[0] || msk.getUTCFullYear()-Number(month>msk.getUTCMonth()));
  const start=n=>new Date(Date.UTC(year,n,1)-10800000).toISOString();
  return {from:start(month),to:start(month+1),label:new Intl.DateTimeFormat('ru-RU',{month:'long',year:'numeric',timeZone:'Europe/Moscow'}).format(new Date(start(month)))};
}
const answer=(text,source)=>({status:'answered',direct:true,text,source});
const denied=()=>({status:'denied',direct:true,text:'Недостаточно прав для этого источника.'});
const clarify=text=>({status:'clarify',direct:true,text});
const state={queued:'в очереди',in_progress:'в работе',ready:'готов к выдаче',released:'выдан',cancelled:'отменён'};
const releaseState={ok:'на линии',ready:'готов',late:'срок прошёл',risk:'в зоне риска',wait:'ожидает'};

export function internalAnswer(main,user,q,now,{matchingVehicles,platePattern,formatTime}){
  const intent=internalIntent(q);
  if(!intent) return null;
  const db=connections.get(main);
  if(!user?.active || intent==='protected') return denied();
  if(!db) return answer('Внутренний источник временно недоступен.','Планер');
  db.exec('BEGIN');
  try {
    return readAnswer(db,user,q,now,intent,{matchingVehicles,platePattern,formatTime});
  } finally {db.exec('ROLLBACK');}
}

function readAnswer(db,user,q,now,intent,{matchingVehicles,platePattern,formatTime}){
  if(['guide','code','catalog','workday','processSummary'].includes(intent)) return productAnswer(db,user,q,intent);
  if(intent==='integration') return integrationStatus(db,user,formatTime);
  if(intent==='messages' || intent==='search') return searchProduct(db,user,q,intent,formatTime);
  if(!hasPermission(user,intent==='mileage'?'reports:read':'planner:read')) return denied();
  const ref=q.match(platePattern)?.[1] || q.match(/(?:^|[^\p{L}\d])(\d{3})(?![\p{L}\d])/iu)?.[1];
  if(!ref) return clarify('Укажите госномер машины.');
  const vehicles=matchingVehicles(db,ref);
  if(vehicles.length>1) return clarify('Уточните госномер: '+vehicles.map(v=>v.plate).join(', '));
  if(!vehicles.length) return answer('Совпадений в парке нет.','Парк ТС');
  const v=vehicles[0];
  if(intent==='mileage') return vehicleMileage(db,v,q.replace(ref,''),now);
  const access=accessOf(db,user);
  const lines=[v.plate];
  const window=repairPeriod(q.replace(ref,''),now);
  if(!window) return clarify('Для истории укажите один месяц и год, например «ноябрь 2026».');
  const history=Boolean(window.from)||intent==='dossier'||/истори|повтор|работы выполня|ремонтировали/iu.test(q);
  if(history && !vehicleCardRights(user,access,hasPermission).read) lines.push('История карточки ТС недоступна вашей роли.');
  else if(history){
    const params=[v.id];
    const date=window.from?" AND datetime(coalesce(r.arrived_at,r.created_at))>=datetime(?) AND datetime(coalesce(r.arrived_at,r.created_at))<datetime(?)":"";
    if(window.from) params.push(window.from,window.to);
    const orders=db.prepare(`SELECT count(*) n FROM repair_orders r WHERE r.vehicle_id=? AND r.status<>'cancelled'`+date).get(...params).n;
    const jobs=db.prepare(`SELECT j.title,count(DISTINCT r.id) n FROM repair_orders r JOIN repair_jobs j ON j.order_id=r.id
      WHERE r.vehicle_id=? AND r.status<>'cancelled' AND j.status='done' AND trim(j.title)<>''`+date+` GROUP BY trim(j.title) ORDER BY n DESC,j.title LIMIT 10`).all(...params);
    lines.push('Заезды '+(window.label?'за '+window.label:'за всю историю')+': '+orders+'. Завершённые работы (до 10 наименований): '+(jobs.map(j=>j.title+' — в '+j.n+' заказ-нар.').join(', ')||'нет отметок')+'.');
    const sheetMonth=window.from?new Date(Date.parse(window.from)+10800000).toISOString().slice(0,7):null;
    const sheets=db.prepare('SELECT count(*) n FROM repair_sheets WHERE vehicle_id=? AND (? IS NULL OR month=?)').get(v.id,sheetMonth,sheetMonth);
    lines.push('Ремонтные листы 1С за период: '+sheets.n+'.');
    if(/повтор|неисправност/iu.test(q)) lines.push(jobs.some(j=>j.n>1)?'Есть одинаковые работы в разных заездах. Причину повторной неисправности нужно сверить с диагностикой.':'Повтор одинаковых завершённых работ в заказ-нарядах не обнаружен.');
  }
  const active=db.prepare("SELECT status FROM repair_orders WHERE vehicle_id=? AND status IN ('queued','in_progress','ready') ORDER BY created_at DESC").all(v.id);
  lines.push('Текущее состояние ремзоны: '+(active.map(r=>state[r.status]).join(', ')||'открытых заказ-нарядов нет')+'.');
  if(intent==='dossier' || /выпуск|готов|погруз|рейс|рекоменд/iu.test(q)){
    const releaseAllowed=hasPermission(user,'release:write') || (access.legacy?hasPermission(user,'users:write'):access.views.includes('release'));
    if(releaseAllowed){
      const items=releaseBoard(db,now,v.id).items;
      lines.push('Доска выпуска: '+(items.map(r=>(r.orderNo||r.id)+' — '+releaseState[r.tone]).join(', ')||'машины нет в текущем окне')+'.');
    }
    const next=db.prepare(`SELECT s.point,s.planned_arrival,t.order_no FROM trips t JOIN trip_stops s ON s.trip_id=t.id
      WHERE t.vehicle_id=? AND t.status IN ('run','plan') AND s.kind='P' AND s.actual_arrival IS NULL AND s.actual_departure IS NULL
      AND datetime(s.planned_arrival)>=datetime(?) ORDER BY datetime(s.planned_arrival),t.id,s.seq LIMIT 1`).get(v.id,new Date(now).toISOString());
    lines.push(next?'Ближайшая будущая погрузка: '+next.point+', '+formatTime(next.planned_arrival)+'.':'Предстоящая погрузка с плановым временем не найдена.');
    if(next && active.length) lines.push('До подтверждения погрузки запросите у ремзоны фактическую готовность ТС и время выдачи.');
  }
  if(intent==='dossier'){
    const driver=activeDriverFor(db,v.id,new Date(now+10800000).toISOString());
    lines.push('Экипаж: '+(driver.name||'нет закреплённого водителя')+'.');
    const trips=db.prepare("SELECT order_no,status FROM trips WHERE vehicle_id=? AND status IN ('run','plan') ORDER BY starts_at").all(v.id);
    lines.push('Активные и плановые рейсы: '+(trips.map(t=>(t.order_no||'без номера')+' — '+(t.status==='run'?'в работе':'в плане')).join(', ')||'нет')+'.');
    const orders=db.prepare(`SELECT DISTINCT o.order_no FROM orders o JOIN trips t ON t.id=o.trip_id OR t.order_id=o.id
      WHERE t.vehicle_id=? AND t.status IN ('run','plan') AND o.deleted_at IS NULL`).all(v.id);
    lines.push('Заявки по этим рейсам: '+(orders.map(o=>o.order_no||'без номера').join(', ')||'нет связей')+'.');
    const messages=searchVisibleMessages(db,user,v.plate,{referencesOnly:true});
    lines.push('Упоминания госномера в доступной переписке: '+(messages.length>10?'более 10':messages.length)+'.');
    const linked=db.prepare(`SELECT count(*) n FROM arm_tasks WHERE (from_user_id=? OR to_user_id=?)
      AND status IN ('new','work') AND (instr(title,?)>0 OR instr(about,?)>0)`).get(user.id,user.id,v.plate,v.plate);
    lines.push('Открытых личных поручений с этим госномером в теме или названии: '+linked.n+'.');
  }
  return answer(lines.join('\n'),'Заказ-наряды ремзоны · Планер');
}

function integrationStatus(db,user,formatTime){
  if(!hasPermission(user,'settings:write')) return denied();
  const rows=db.prepare('SELECT name,enabled,last_success_at FROM integration_connectors ORDER BY name').all();
  const erp=db.prepare('SELECT enabled,last_success_at FROM integration_config WHERE id=1').get();
  if(erp) rows.push({name:'1С',...erp});
  const last=db.prepare('SELECT status,started_at,finished_at FROM sync_jobs ORDER BY started_at DESC LIMIT 1').get();
  const statusNames={running:'выполняется',done:'завершён',success:'завершён',failed:'ошибка',error:'ошибка'};
  const sync=last?'\nПоследний запуск обмена: '+formatTime(last.started_at)+', '+(statusNames[last.status]||'статус требует проверки')+'.':'';
  return answer(rows.map(r=>r.name+' — '+(r.enabled?'включена':'выключена')+', последняя успешная проверка: '+(r.last_success_at?formatTime(r.last_success_at):'нет отметки')).join('\n')+sync||'Подключения не зарегистрированы.','Настройки · состояния коннекторов');
}

function searchProduct(db,user,q,intent,formatTime){
  const term=q.match(/[«"]([^»"]{2,80})[»"]/u)?.[1] || q.match(/(?:про|по слову|по фразе)\s+(.{2,80}?)[?!.]*$/iu)?.[1];
  if(!term) return clarify('Укажите фразу для поиска в кавычках.');
  const rows=searchVisibleMessages(db,user,term,{referencesOnly:true});
  if(intent==='search'){
    const lines=[];
    if(hasPermission(user,'planner:read') && /[\p{L}\d]{2}/u.test(term)){
      const found=agentSearch(db,user,{q:term,limit:10});
      if(found.ok){
        const {vehicles,orders,trips}=found.data;
        if(vehicles.length) lines.push('ТС: '+vehicles.map(v=>v.plate).join(', '));
        if(orders.length) lines.push('Заявки: '+orders.map(o=>o.orderNo||o.id).join(', '));
        if(trips.length) lines.push('Рейсы: '+trips.map(t=>(t.orderNo||t.id)+' ('+t.status+')').join(', '));
      }
    }
    const tasks=db.prepare(`SELECT id,status FROM arm_tasks WHERE (from_user_id=? OR to_user_id=?)
      AND instr(title,?)>0 ORDER BY created_at DESC LIMIT 10`).all(user.id,user.id,term);
    if(tasks.length) lines.push('Свои поручения: '+tasks.map(t=>t.id+' ('+t.status+')').join(', '));
    if(rows.length) lines.push('Сообщения: '+rows.slice(0,10).map(r=>'№'+r.id).join(', '));
    return answer(lines.length?'Совпадения (до 10 на раздел):\n'+lines.join('\n'):'Совпадений в доступных рейсах, заявках, ТС, личных поручениях и переписке нет.','Поиск по рабочим данным');
  }
  return answer(rows.length?'Совпадения в доступной переписке: '+(rows.length>10?'более 10':rows.length)+'. Последние сообщения: '+rows.slice(0,10).map(r=>'№'+r.id+' ('+formatTime(r.created_at)+')').join(', ')+'.':'В доступной переписке совпадений нет.','Поиск мессенджера');
}

function vehicleMileage(db,vehicle,question,now){
  const today=new Date(now+10800000).toISOString().slice(0,10);
  const dayAfter=day=>new Date(Date.parse(day)+86400000).toISOString().slice(0,10);
  const range=question.match(/(?:^|\s)с\s+(\d{4}-\d{2}-\d{2})\s+по\s+(\d{4}-\d{2}-\d{2})(?!\d)/iu);
  const validDay=day=>Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0,10)===day;
  const period=range && validDay(range[1]) && validDay(range[2]) ? [range[1],dayAfter(range[2])] : calendarPeriod(question,today);
  if(!period || period[1]<=period[0]) return clarify('Укажите месяц или даты, например «с 2026-11-01 по 2026-11-30».');
  const [from,requestedEnd]=period;
  const source='Отчёт «Пробеги»';
  if(from>=today) return answer('За этот период ещё нет завершённых суток по Москве.',source);
  const end=requestedEnd>today?today:requestedEnd;
  if((Date.parse(end)-Date.parse(from))/86400000>92) return clarify('Выберите период до 92 суток.');
  const report=mileageReport(db,from,end,vehicle.id);
  const row=report.perVehicle[0];
  const label=vehicle.plate+' · '+from+' — '+report.to+'. ';
  if(!row) return answer(label+'Машина отсутствует в отчёте по рабочему парку.',source);
  if(row.source==='нет данных') return answer(label+'Движение не подтверждено. Нет пригодных показаний.',source);
  const basis={'смешанный':'по нескольким источникам, дней без данных: '+(row.coverage['нет данных']||0),'стоянка':'стоянка по одометру','одометр':'по одометру','кэш':'по доступным дневным данным CAN/GPS','координаты':'оценка по координатам рейсов'};
  return answer(label+'Пробег '+row.km.toLocaleString('ru-RU')+' км ('+basis[row.source]+').',source);
}
