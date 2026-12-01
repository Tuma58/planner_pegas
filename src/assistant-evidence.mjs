import {nextLoading} from './assistant-loading.mjs';
import districts from './data/assistant-city-districts.json' with {type:'json'};
import {activeVehicleForDriver} from './planner-service.mjs';
import {hasPermission} from './permissions.mjs';

const fold = s => s.toLowerCase().replaceAll('ё','е').trim();
const cities = new Map(Object.entries(districts).map(([city,areas])=>[fold(city),{city,areas}]));
const askPerson = /^(?:спроси|уточни|узнай)\s+у\s+(.+?)(?:\s*[,：:]\s*|\s+(?=(?:\p{L}+\s+ли|когда|где|почему|сколько|что|готова?)\s))([\s\S]+)$/iu;
export function evidenceIntent(q) {
  if (askPerson.test(q)) return 'draft';
  if (/^(?:как оформить|как настроить|инструкция|порядок)\s/iu.test(q)) return null;
  if (/погруз/iu.test(q) && /следующ|когда.*выехать|успе|крайний.*выезд/iu.test(q) && !/поставь|поручи|создай|пересмен|температур|следующ.{0,12}сутк/iu.test(q)) return 'loading';
  if (/температур/iu.test(q) && /прицеп|реф|датчик|\d{3}/iu.test(q)) return 'temperature';
  if (/задани/iu.test(q) && /отправил|отправлен|выслал|уведомил|уведомлен|передал/iu.test(q)) return 'notification';
  if (/выгру[зж]/iu.test(q) && /сибир|сфо/iu.test(q) && /сколько|город|количеств/iu.test(q)) return 'regional';
  if (/выгрузили|выгружен|выгрузился|завершили выгрузку|закончена выгрузка/iu.test(q) && !/успе|прогноз/iu.test(q)) return 'completion';
  return null;
}
function draft(q) {
  const [,person,raw]=q.match(askPerson);
  const body=raw.trim().replace(/^(\p{L}+)\s+ли\s+(?:он|она)\s+/iu,(_,verb)=>verb.replace(/ла?$/iu,'ли')+' ли Вы ');
  return {status:'message',person:person.trim(),body:body[0].toUpperCase()+body.slice(1),text:'Проверьте адресата и текст сообщения.'};
}
const reply=(text,source)=>({status:'answered',source,text,direct:true});
const clarify=text=>({status:'clarify',direct:true,text});
const dateKey=ms=>new Date(ms+3*3600000).toISOString().slice(0,10);
function locate(point) {
  const parts=fold(point).split(/[,;\n]/u).map(s=>s.trim());
  const matches=parts.map(s=>cities.get(s.replace(/^(?:город\s+|г(?:\.\s*|\s+))/u,''))).filter(Boolean);
  return matches.length && matches.every(m=>m.city===matches[0].city && m.areas.length===1) ? matches[0] : null;
}
function regional(db,q,now) {
  const day=q.match(/\d{4}-\d\d-\d\d/u)?.[0] || (/послезавтра/iu.test(q)?dateKey(now+172800000):/завтра/iu.test(q)?dateKey(now+86400000):/сегодня/iu.test(q)?dateKey(now):null);
  if(!day || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0,10)!==day) return clarify('На какую дату проверить плановые выгрузки? Можно указать дату в формате ГГГГ-ММ-ДД.');
  const rows=db.prepare(`SELECT t.vehicle_id,s.point FROM trip_stops s JOIN trips t ON t.id=s.trip_id
    WHERE s.kind='D' AND t.status<>'rejected' AND date(s.planned_arrival,'+3 hours')=?`).all(day);
  const byCity=new Map(),vehicles=new Set();
  let unknown=0;
  const points=new Set(rows.map(row=>row.point));
  const locations=new Map();
  if(points.size){
    for(const {name,address} of db.prepare('SELECT name,address FROM addresses').iterate()){
      for(const key of new Set([name,address])){
        if(!key || !points.has(key)) continue;
        if(!locations.has(key)) locations.set(key,new Set());
        locations.get(key).add(address||key);
      }
    }
  }
  for(const {vehicle_id,point} of rows) {
    const found=Array.from(locations.get(point)||[point||''],locate);
    if(!found[0] || !found.every(p=>p?.city===found[0].city)){unknown++;continue;}
    const {areas,city}=found[0];
    if(!areas.includes('Сибирский')) continue;
    vehicles.add(vehicle_id);
    if(!byCity.has(city)) byCity.set(city,new Set());
    byCity.get(city).add(vehicle_id);
  }
  return reply('План выгрузок на '+day+' (МСК), Сибирский федеральный округ. По распознанным точкам: '+vehicles.size+' ТС. '+
    Array.from(byCity,([city,v])=>city+' — '+v.size).sort().join(', ')+(unknown?' Без однозначного города: '+unknown+' точек. Итог может быть выше.':''),'Плановые точки выгрузки · справочник городов');
}
function notification(db,q,now,formatTime) {
  const words=fold(q).match(/[а-я-]+/gu)||[];
  const drivers=db.prepare("SELECT id,full_name FROM drivers WHERE status<>'fired'").all();
  const scored=drivers.map(d=>({d,score:fold(d.full_name).split(/\s+/).filter(name=>words.includes(name) || words.includes(name+'у') || words.includes(name+'а')).length}));
  const best=Math.max(1,...scored.map(x=>x.score));
  const exact=scored.filter(x=>x.score===best).map(x=>x.d);
  if(exact.length!==1) return clarify('Уточните имя и фамилию водителя для проверки отправки задания.');
  const d=exact[0],vehicle=activeVehicleForDriver(db,d.id,dateKey(now));
  if(!vehicle.vehicleId) return reply(d.full_name+' · В графике нет закреплённой машины. Отправку подтвердить не удалось.','График водителей');
  const rows=db.prepare(`SELECT coalesce(nullif(order_no,''),id) label,driver_notified_at FROM trips WHERE vehicle_id=? AND status IN ('plan','run')
    UNION ALL SELECT coalesce(nullif(purpose,''),id),driver_notified_at FROM vehicle_dispositions WHERE vehicle_id=? AND kind='transfer' AND arrived_at IS NULL`).all(vehicle.vehicleId,vehicle.vehicleId);
  return reply([d.full_name+' · '+vehicle.plate+'. Отправка конкретному водителю и получение им сообщения не подтверждены.',
    ...rows.map(r=>r.label+' — '+(r.driver_notified_at?'отметка об уведомлении в карточке '+formatTime(r.driver_notified_at):'отметка об уведомлении отсутствует'))].join('\n'),'График водителей · отметки назначений');
}
export function evidenceAnswer(db,user,q,now,{matchingVehicles,formatTime,platePattern,timestamp,calculation}) {
  const kind=evidenceIntent(q);
  if(!kind) return null;
  if(kind==='draft') return draft(q);
  if(!hasPermission(user,'planner:read')) return {status:'denied',direct:true,text:'Недостаточно прав для этого запроса.'};
  if(kind==='regional') return regional(db,q,now);
  if(/вчера|завтра|прошл|\d{1,4}[./-]\d{1,2}[./-]\d{1,4}|был[аио]?\s+температур/iu.test(q)) return reply('Для указанного периода нужен архив событий. Текущая карточка не подтверждает этот факт.','Период запроса');
  if(kind==='notification') return notification(db,q,now,formatTime);
  const ref=q.match(platePattern)?.[1] || q.match(/(?:^|[^\p{L}\d])(\d{3})(?![\p{L}\d])/iu)?.[1];
  if(!ref) return clarify('Укажите госномер машины.');
  const matches=matchingVehicles(db,ref);
  if(matches.length>1) return clarify('Уточните полный госномер: '+matches.map(v=>v.plate).join(', '));
  if(!matches.length) return reply('ТС '+ref+' не найдено в парке.','Парк ТС');
  const v=matches[0];
  if(kind==='loading') return nextLoading(db,v,now,{formatTime,timestamp,calculation});
  if(kind==='temperature'){
    if(/режим|должн|задан|планов|требуем/iu.test(q)){
      const trips=db.prepare("SELECT temperature_mode FROM trips WHERE vehicle_id=? AND status='run'").all(v.id);
      return reply(v.plate+' · Заданный режим по активным рейсам: '+(trips.map(t=>t.temperature_mode).filter(Boolean).join(', ')||'нет данных')+'.','Температурный режим рейса');
    }
    const rows=db.prepare('SELECT number,sensors_json FROM trailer_positions WHERE vehicle_id=?').all(v.id);
    const lines=rows.map(row=>{
      let sensors;
      try{sensors=JSON.parse(row.sensors_json);}catch{}
      const usable=(Array.isArray(sensors)?sensors:[]).filter(s=>s && /^(?:средняя температура|датчик температуры\s*\d+)/iu.test(s.name) && s.dig!=null && String(s.dig).trim() && Number.isFinite(Number(s.dig)));
      const fresh=s=>Number(s.at)>0 && now>=Number(s.at)*1000 && now-Number(s.at)*1000<=180*60000;
      const current=usable.filter(fresh);
      const latest=Math.max(0,...usable.map(s=>Number(s.at)||0).filter(at=>at>0 && at*1000<=now));
      const stale='Свежих показаний датчиков нет.'+(latest?' Последний замер '+formatTime(new Date(latest*1000).toISOString())+'.':'');
      const avg=current.find(s=>/^средняя/iu.test(s.name));
      return [row.number,...(avg?[avg]:current).map(s=>s.name+' '+Number(s.dig)+' °C на '+formatTime(new Date(Number(s.at)*1000).toISOString())),...(current.length?[]:[stale])].filter(Boolean).join(' · ');
    });
    return reply(v.plate+' · '+(lines.join('\n')||'Нет привязанного источника температуры прицепа.'),'Pilot · датчики прицепа');
  }
  const rows=db.prepare(`SELECT t.id,t.order_no,s.point,s.work_finished_at,s.actual_arrival,s.actual_departure FROM trips t LEFT JOIN trip_stops s ON s.trip_id=t.id AND s.kind='D'
    WHERE t.vehicle_id=? AND t.status='run' ORDER BY t.starts_at,s.seq`).all(v.id);
  if(!rows.length){
    const last=db.prepare("SELECT id,order_no,unloaded_at FROM trips WHERE vehicle_id=? AND status IN ('unloaded','done','paid') ORDER BY datetime(coalesce(unloaded_at,ends_at)) DESC,id DESC LIMIT 1").get(v.id);
    if(last) return reply(v.plate+' · Активного рейса нет. Последний завершённый рейс '+(last.order_no||last.id)+': '+(last.unloaded_at?'выгрузка отмечена '+formatTime(last.unloaded_at):'рейс закрыт, время выгрузки не указано')+'.','Карточка завершённого рейса');
  }
  return reply(v.plate+' · '+(rows.map(r=>'Рейс '+(r.order_no||r.id)+' · '+(r.point||'точка не указана')+' — '+(r.work_finished_at?'выгрузка завершена '+formatTime(r.work_finished_at):'завершение выгрузки не подтверждено'+(r.actual_departure?', отмечен выезд '+formatTime(r.actual_departure):r.actual_arrival?', отмечено прибытие '+formatTime(r.actual_arrival):''))).join('\n')||'Активный рейс не найден. Для проверки завершённого рейса нужен его номер.'),'Фактические отметки точек рейса');
}
