import {roadKm,settingsObject} from './db.mjs';
import {transitHours} from './planner-service.mjs';

export function nextLoading(db,v,now,{formatTime,timestamp,calculation}){
  let trip;
  const result=text=>({...(trip?{tripId:trip.id}:{}),status:'answered',direct:true,source:'Точки рейса · Pilot · норматив Планера',text:v.plate+' · '+text});
  const trips=db.prepare("SELECT id,order_no,status FROM trips WHERE vehicle_id=? AND status IN ('run','plan') ORDER BY datetime(starts_at),id").all(v.id);
  const running=trips.filter(t=>t.status==='run');
  if(running.length>1) return result('У машины несколько активных рейсов. Диспетчеру нужно сверить очередность назначений: '+running.map(t=>t.order_no||t.id).join(', ')+'.');
  const stops=db.prepare('SELECT kind,point,seq,planned_arrival,actual_departure,actual_arrival FROM trip_stops WHERE trip_id=? ORDER BY seq');
  const pending=[];
  let target;
  for(const t of [...running,...trips.filter(t=>t.status==='plan')]){
    const rows=stops.all(t.id);
    if(!rows.length) return result('В рейсе '+(t.order_no||t.id)+' не заполнены точки. Уточните маршрут у логиста.');
    for(const s of rows.filter(s=>!s.actual_departure)){
      if(s.kind==='P' && !s.actual_arrival){target=s;trip=t;break;}
      pending.push(s);
    }
    if(target) break;
  }
  if(!target) return result('В назначениях нет предстоящей погрузки с открытым прибытием.');
  const label='Рейс '+(trip.order_no||trip.id)+', погрузка '+target.point+'. ';
  const plan=timestamp(target.planned_arrival);
  if(!Number.isFinite(plan)) return result(label+'Уточните плановое время прибытия.');
  const transfer=db.prepare(`SELECT id FROM vehicle_dispositions WHERE vehicle_id=? AND kind='transfer'
    AND arrived_at IS NULL AND datetime(starts_at)<=datetime(?) LIMIT 1`).get(v.id,target.planned_arrival);
  if(transfer) return result(label+'Перед погрузкой есть открытый порожний перегон. Диспетчеру нужно сверить маршрут перегона и время его завершения.');
  const gps=db.prepare('SELECT latitude,longitude,fixed_at FROM vehicle_positions WHERE vehicle_id=?').get(v.id);
  const age=now-timestamp(gps?.fixed_at);
  if(!Number.isFinite(age)||age<0||age>900000||![gps.latitude,gps.longitude].every(Number.isFinite)) return result(label+'План '+formatTime(target.planned_arrival)+'. Для расчёта нужна свежая позиция Pilot.');
  const lookup=db.prepare('SELECT DISTINCT latitude,longitude FROM addresses WHERE (name=? OR address=?) AND latitude IS NOT NULL AND longitude IS NOT NULL LIMIT 2');
  let prior=gps,km=0;
  for(const s of [...pending,target]){
    if(s.actual_arrival){
      if(s!==pending[0]) return result(label+'Отметки прибытия и выезда на предыдущих точках расходятся. Диспетчеру нужно сверить их последовательность.');
      continue;
    }
    const coords=lookup.all(s.point,s.point);
    if(coords.length!==1) return result(label+'Уточните координаты точки «'+s.point+'».');
    km+=roadKm(prior.latitude,prior.longitude,coords[0].latitude,coords[0].longitude);
    prior=coords[0];
  }
  const atStop=Boolean(pending[0]?.actual_arrival);
  const hours=transitHours(km,calculation?calculation():settingsObject(db).calculation,pending.length-Number(atStop));
  const deadline=plan-hours*3600000;
  if(!Number.isFinite(deadline)) return result(label+'Проверьте норматив транзита.');
  return result(label+'План прибытия '+formatTime(target.planned_arrival)+'. '+(atStop?'С текущей точки нужно выехать до ':'Расчётное предельное время отправления из текущей позиции — ')+formatTime(new Date(deadline).toISOString())+'. Маршрут около '+km+' км, норматив '+hours.toFixed(1)+' ч. GPS на '+formatTime(gps.fixed_at)+'. '+(now>deadline?'Расчётный срок выезда прошёл. Диспетчеру стоит согласовать окно погрузки.':atStop?'Уточните у водителя готовность к выезду.':'По текущей позиции запас около '+Math.floor((deadline-now)/60000)+' мин.'));
}
