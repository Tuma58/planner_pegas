// График для прогноза. Факты точек уточняют занятость, но не закрывают рейс.
import {roadKm} from './db.mjs';
import {transitHours} from './planner-service.mjs';

const H=3600000;
const labels={repair:'Ремонт',no_driver:'Нет водителя',reserve:'Резерв',out:'Вывод',
  shift:'Смена',transfer:'Перегон',base_visit:'База'};
const types=['Оформление','Прогноз','План','Подтверждено'];

export function movementModel(db,calc,stamp,now){
  const norms=JSON.parse(db.prepare("SELECT value FROM app_meta WHERE key='speed_norms'").get()?.value||'null');
  if(norms?.live) calc.liveSpeeds=norms.live;
  const travel=km=>transitHours(Math.max(0,Number(km)||0),calc,0)*H;
  const leg=db.prepare('SELECT median_hours h, hour_samples n FROM leg_fact_km WHERE key=?');
  function approach(km,origin,destination){
    const fallback=travel(km);
    if(!(km>0 && origin && destination && origin!==destination)) return fallback;
    const lane=leg.get('zone:'+ [origin,destination].sort().join('|'));
    if(!lane || lane.n<3 || !(lane.h>0)) return fallback;
    // Тот же коридор достоверности, что у smartTransitHoursFor.
    if(lane.h<km/(calc.liveSpeeds?.physFast||80) || lane.h>km/(calc.liveSpeeds?.physSlow||22)+8)
      return fallback;
    return lane.h*H*(1+Math.max(0,Number(calc.transitReservePct??10))/100);
  }
  const points=new Map();
  const actual=value=>stamp(value)<=now?stamp(value):0;
  for(const s of db.prepare(`SELECT s.trip_id,s.kind,s.actual_arrival,s.actual_departure,s.work_started_at,
    s.work_finished_at,s.driver_eta,s.auto_source FROM trip_stops s JOIN trips t ON t.id=s.trip_id
    WHERE t.status IN ('run','plan') ORDER BY s.trip_id,s.seq`).all()){
    const item=points.get(s.trip_id)||{};
    // Автозакрытие цепочкой не является независимым свидетельством местоположения.
    const arrival=s.auto_source==='chain'?0:actual(s.actual_arrival)||actual(s.work_started_at)||actual(s.actual_departure);
    if(arrival && !item.start) item.start=arrival;
    if(s.kind==='D'){
      item.arrival=arrival;
      item.finish=s.auto_source==='chain'?0:actual(s.actual_departure)||actual(s.work_finished_at);
      item.eta=!arrival && stamp(s.driver_eta)>now?stamp(s.driver_eta):0;
    }
    points.set(s.trip_id,item);
  }
  // Как в контроле Pilot, используем позицию не старше 15 минут.
  // Расстояние до конечной точки — нижняя граница, не подтверждение выгрузки.
  const destination=db.prepare(`SELECT p.fixed_at,p.latitude,p.longitude,a.latitude destLat,a.longitude destLon
    FROM vehicle_positions p JOIN orders o ON o.id=? JOIN addresses a ON a.id=o.to_address_id
    WHERE p.vehicle_id=?`);
  function gpsEta(t){
    if(!t.order_id || t.status!=='run') return 0;
    const pos=destination.get(t.order_id,t.vehicle_id);
    if(!pos || ![pos.latitude,pos.longitude,pos.destLat,pos.destLon].every(Number.isFinite)) return 0;
    const at=stamp(pos.fixed_at);
    if(!(at<=now && at>=now-15*60000 && at>=stamp(t.starts_at))) return 0;
    const km=roadKm(pos.latitude,pos.longitude,pos.destLat,pos.destLon);
    return now+transitHours(km,calc,1)*H;
  }
  function evidence(t){
    const point=t.status==='queue'?{}:points.get(t.id)||{};
    const arrival=actual(t.arrived_at)||point.arrival||0;
    return {start:point.start||arrival,arrival,finish:point.finish||0,eta:arrival?0:point.eta||0};
  }
  return {travel,evidence,approach,gpsEta};
}

export function inspectSchedule({prev,from,begin,planned,now,event,plateId}){
  const alerts=[];
  const issue=(level,team,message,action)=>alerts.push({level,team,message,action});
  let shift=0,blocked=false;
  if(prev){
    const gap=Math.max(0,prev.until-begin);
    const ref='После №'+prev.order;
    if(!prev.finished && (prev.late || event.start)){
      issue(0,'Диспетчеризация',ref+' нет закрытия'+(event.start?', следующий рейс начат':''),
        'Сверить точки и время выгрузки №'+prev.order);
    }
    if(!event.start && gap && !(prev.finished && from<now)){
      shift=gap;
      const level=prev.late?0:prev.plan>begin?2:1;
      issue(level,prev.late?'Диспетчеризация':'Логистика',ref+' не хватает '+Math.ceil(gap/60000)+' мин',
        'Сверить перегон и согласовать подачу');
    }
    if(event.start && prev.finished && prev.until>event.start)
      issue(3,'Диспетчеризация',ref+' пересекаются факты','Проверить время и тягач в обоих рейсах');
  }
  if(event.finish) issue(0,'Диспетчеризация','На точке есть завершение без закрытия','Проверить документы и факт выгрузки');
  function check(blocks,until,offline,projectedOffline){
    if(plateId && !event.finish && until>now){
      for(const [a,b,kind] of blocks){
        if(!kind || a>=until || b<=begin || b<=now) continue;
        const predicted=a>=planned;
        const approach=b<=from;
        const hard=['repair','no_driver','out'].includes(kind);
        const physical=hard && !predicted && (!event.start || b>event.start);
        if(physical) blocked=true;
        const level=predicted?1:physical && a<=now && begin<=now?3:2;
        const action=kind==='shift'?'Подтвердить передачу водителю':
          hard?'Проверить доступность или заменить ТС':'Согласовать окно распоряжения';
        issue(level,'Эксплуатация',(labels[kind]||'Распоряжение')+(approach?' на порожнем подходе':'')+
          (predicted?' только по прогнозу':''),action);
      }
      if(projectedOffline && !offline) issue(1,'Эксплуатация','ТС недоступно только по прогнозу','Уточнить время освобождения');
      if(offline){
        blocked=true;
        issue(3,'Эксплуатация','ТС недоступно','Проверить статус и замену ТС');
      }
    }
    alerts.sort((a,b)=>b.level-a.level);
    const main=alerts[0];
    const info={conflict:alerts.map(x=>x.message).join(' · '),conflictType:main?types[main.level]:'',
      team:main?.team||'',action:[...new Set(alerts.map(x=>x.action))].join(' · '),
      shiftMinutes:Math.ceil(shift/60000),approachAt:new Date(begin).toISOString(),
      evidenceAt:event.start?new Date(event.start).toISOString():null};
    return {blocked,info};
  }
  return {shift,check};
}
