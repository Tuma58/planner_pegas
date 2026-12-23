import {movementModel,inspectSchedule} from './forecast-schedule.mjs';
// Единица расчёта — день фактической выгрузки МСК. Деньги до вывода не округляем.
import {calcSettings,tripNet,planNetForPeriod,DONE_STATUSES} from './money.mjs';
const DAY=86400000, MSK=10800000;
const day=ms=>new Date(ms+MSK).toISOString().slice(0,10);
const stamp=s=>s?Date.parse(s.replace(' ','T')+(/(Z|[+-]\d\d:\d\d)$/.test(s)?'':'Z')):NaN;
const median=a=>a.sort((x,y)=>x-y)[Math.floor(a.length/2)]||0;
const add=(m,k,v)=>m.set(k,(m.get(k)||0)+v);

// Модель приёмки, не расписание конкретного склада. Работа после
// сокращённого окна переносится на следующие сутки, факт не меняется.
const shortDays=new Set(['12-31','01-01','01-02','01-03','01-04','01-05','01-06','01-07','01-08',
  '02-23','03-08','05-01','05-09','06-12','11-04']);
const short=d=>shortDays.has(d.slice(5));
function receipt(ms){
  const local=ms+MSK;
  return short(day(ms)) && local%DAY>=18*3600000 ? ms-local%DAY+DAY : ms;
}
const route=t=>JSON.stringify([t.customer_name,t.from_zone_id,t.to_zone_id]);
function unavailable(v,from,to){
  return !v || v.status==='out' || v.in_since?.slice(0,10)>day(from)
    || (v.out_since && v.out_since.slice(0,10)<=day(to-1))
    || (v.status!=='work' && (!v.unavailable_from||stamp(v.unavailable_from)<to)
      && (!v.unavailable_to||stamp(v.unavailable_to)>from));
}

export function forecastMonth(db,now=Date.now(),details=false){
  const date=day(now), month=date.slice(0,7), first=month+'-01';
  const start=Date.parse(first)-MSK, today=Date.parse(date)-MSK;
  const end=Date.UTC(+month.slice(0,4),+month.slice(5),1)-MSK;
  const elapsed=(today-start)/DAY, daysLeft=(end-today)/DAY;
  const monthPlan=planNetForPeriod(db.prepare('SELECT period_start,target_net FROM revenue_plans').all(),first,day(end));
  const calc=calcSettings(db);
  const {travel,evidence,approach,gpsEta}=movementModel(db,calc,stamp,now);
  const fleet=db.prepare('SELECT id,plate,status,in_since,out_since,unavailable_from,unavailable_to FROM vehicles').all();
  const vehicles=new Map(fleet.map(v=>[v.id,v]));
  const plates=new Map(fleet.map(v=>[v.id,v.plate]));
  const trips=db.prepare(`SELECT t.id,t.order_id,da.name dispatcher,t.from_zone_id,t.to_zone_id,t.vehicle_id,t.order_no,t.customer_name,t.from_point,t.to_point,
    t.status,t.cash,t.revenue_vat,t.starts_at,t.ends_at,t.unloaded_at,t.arrived_at,t.empty_km,t.distance_km
    FROM trips t LEFT JOIN orders o ON o.id=t.order_id LEFT JOIN dispatch_assignments da ON da.trip_id=t.id
    WHERE t.status<>'rejected' AND (t.status IN ('unloaded','done','paid') OR (o.deleted_at IS NULL AND coalesce(o.status,'')<>'cancelled'
      AND t.id NOT IN (SELECT trip_id FROM orders WHERE trip_id IS NOT NULL AND
        (deleted_at IS NOT NULL OR status='cancelled'))))
    AND (t.status IN ('run','plan') OR datetime(t.unloaded_at)>=datetime(?,'-35 days','-3 hours'))`).all(date);
  // Подтверждённая заявка без рейса. Проверяем обе стороны связи.
  const queue=db.prepare(`SELECT o.id,o.from_zone_id,o.to_zone_id,o.assigned_vehicle_id vehicle_id,o.order_no,o.customer_name,
    o.from_point,o.to_point,'queue' status,o.cash,o.rate_vat revenue_vat,
    o.window_from starts_at,o.window_to ends_at FROM orders o
    WHERE o.deleted_at IS NULL AND o.status<>'cancelled' AND o.trip_id IS NULL
    AND (o.stage BETWEEN 1 AND 2 OR (o.stage=0 AND o.confirmed_at IS NOT NULL))
    AND o.id NOT IN (SELECT order_id FROM trips WHERE order_id IS NOT NULL AND status<>'rejected')`).all();
  const queueDemand=new Map(),facts=new Map(), reserved=new Map(), busy=new Map(), rows=[], history=[], delays=new Map();
  // Распоряжения включают ремонт, отсутствие водителя, резерв, смену и перегоны.
  for(const d of db.prepare(`SELECT vehicle_id,starts_at,ends_at,kind FROM vehicle_dispositions
    WHERE datetime(ends_at)>datetime(?,'-3 hours') AND datetime(starts_at)<datetime(?,'-3 hours')`).all(date,day(end))){
    if(!busy.has(d.vehicle_id)) busy.set(d.vehicle_id,[]);
    busy.get(d.vehicle_id).push([stamp(d.starts_at),stamp(d.ends_at),d.kind]);
  }
  const previous=new Map(),weighted=new Map(),breakdown=new Map();
  let overdueExpected=0;
  function bucket(date){
    if(!breakdown.has(date)) breakdown.set(date,{doneCount:0,openCount:0,openNet:0,
      lateCount:0,lateNet:0,lateExpected:0,unassignedCount:0,unassignedNet:0});
    return breakdown.get(date);
  }
  const conflictGroups={},lastDone=new Map();
  let conflicts=0,conflictNet=0,monthRisk=0,conflictExpected=0,blockedExpected=0,conflictOverdue=0;
  // Явное окно без водителя имеет приоритет над распоряжением о смене.
  const boundary=s=>s.length===10?stamp(s)-MSK:stamp(s);
  for(const a of db.prepare(`SELECT vehicle_id,starts_at,ends_at FROM driver_assignments
    WHERE driver_id IS NULL AND datetime(ends_at)>datetime(?) AND datetime(starts_at)<datetime(?)`)
    .all(new Date(now).toISOString(),new Date(end+MSK).toISOString())){
    const blocks=busy.get(a.vehicle_id)||[];
    blocks.push([boundary(a.starts_at),boundary(a.ends_at),'no_driver']);
    busy.set(a.vehicle_id,blocks);
  }
  let fact=0,booked=0,expected=0,carryOver=0,overdue=0,unassigned=0;
  function record(t,kind,net,probability,reason,eta,info={}){
    const b=bucket(day(eta));
    if(kind==='Факт') b.doneCount++;
    if(kind==='В работе'){b.openCount++;b.openNet+=net;}
    if(kind==='Просрочено'){b.lateCount++;b.lateNet+=net;b.lateExpected+=net*probability;}
    if(!t.vehicle_id && (kind==='В работе'||kind==='Просрочено')){
      b.unassignedCount++;b.unassignedNet+=net;
    }
    const owner=t.vehicle_id?'Диспетчеризация':'Логистика';
    if(details) rows.push({dispatcher:t.dispatcher||'',order:t.order_no||t.id,customer:t.customer_name,plate:plates.get(t.vehicle_id)||'—',
      route:[t.from_point,t.to_point].filter(Boolean).join(' → '),status:t.status,kind,net,probability,reason,
      start:t.starts_at,plan:t.ends_at,actual:t.unloaded_at,eta:day(eta),expected:net*probability,...info,team:info.team||owner});
  }
  for(const t of trips){
    if(!DONE_STATUSES.has(t.status)) continue;
    const at=stamp(t.unloaded_at);
    if(!(at<=now && at>=today-35*DAY)) continue;
    const net=tripNet(t,calc);
    if(t.vehicle_id && at>(lastDone.get(t.vehicle_id)?.until||0))
      lastDone.set(t.vehicle_id,{until:at,plan:stamp(t.ends_at),from:stamp(t.starts_at),finished:true,zone:t.to_zone_id,order:t.order_no||t.id});
    add(facts,day(at),net);
    if(at>=start){ fact+=net; record(t,'Факт',net,1,'Выгружено',at); }
    if(at<today){
      const duration=at-stamp(t.starts_at);
      if(duration>0 && net>0) history.push({net,duration,empty:t.empty_km||0});
      const key=route(t);
      if(!delays.has(key)) delays.set(key,[]);
      if(duration>0 && Number.isFinite(stamp(t.ends_at))) delays.get(key).push(at-stamp(t.ends_at));
    }
  }
  // Считаем в порядке подач. Задержка передаётся по цепочке только
  // пока её не поглотил запас времени до следующего порожнего подхода.
  const active=[...trips,...queue].filter(t=>!DONE_STATUSES.has(t.status))
    .sort((a,b)=>stamp(a.starts_at)-stamp(b.starts_at)||a.id.localeCompare(b.id));
  const nextStarted=new Set(),seen=new Set();
  for(const t of [...active].reverse()){
    if(!t.vehicle_id) continue;
    if(seen.has(t.vehicle_id) || lastDone.get(t.vehicle_id)?.from>stamp(t.starts_at)) nextStarted.add(t);
    if(evidence(t).start) seen.add(t.vehicle_id);
  }
  for(const t of active){
    const from=stamp(t.starts_at), planned=stamp(t.ends_at), net=tripNet(t,calc);
    if(!(from<end && Number.isFinite(planned))) continue;
    if(planned<start && (t.status!=='run'||nextStarted.has(t))) continue;
    const history=delays.get(route(t))||[];
    const sample=history.length>=5?history:[0];
    const late=planned<now;
    const event=evidence(t);
    const done=lastDone.get(t.vehicle_id);
    const prev=previous.get(t.vehicle_id) || (done?.from<from?done:null);
    const begin=from-approach(t.empty_km,prev?.zone,t.from_zone_id);
    const {shift,check}=inspectSchedule({prev,from,begin,planned,now,event,plateId:t.vehicle_id});
    const estimate=delay=>receipt(Math.max(now,event.eta,planned+shift+Math.max(0,delay)));
    // Для опоздавшего рейса берём только аналоги, которые к этому
    // моменту тоже не успели выгрузиться. Обещание водителя и GPS
    // ограничивают оценку снизу. Нет признаков движения — только контроль.
    const arrived=Boolean(event.arrival||event.finish);
    const gps=late&&!arrived&&!nextStarted.has(t)?gpsEta(t):0;
    const remaining=late?history.filter(delay=>planned+delay>now):[];
    const analogues=remaining.length>=5;
    const evidenceOk=late && !nextStarted.has(t) && t.status==='run' && t.vehicle_id &&
      (event.finish?event.finish>=today:arrived||event.eta||gps||(event.start && analogues));
    const afterDelay=delay=>receipt(Math.max(now,event.eta,gps,planned+shift,planned+delay));
    const eta=late?(event.finish?now:evidenceOk?afterDelay(!arrived && !event.eta && analogues?median(remaining):0):now)
      :estimate(median(sample));
    const until=event.finish||eta;
    const blocks=busy.get(t.vehicle_id)||[];
    const offlineTo=to=>unavailable(vehicles.get(t.vehicle_id),Math.max(now,begin),to);
    const {blocked,info}=check(blocks,until,offlineTo(planned),offlineTo(until));
    if(t.vehicle_id){
      // Без подтверждения освобождения просрочка не создаёт свободный
      // ресурс для продаж сегодня. Следующий рейс проверяется по событиям.
      blocks.push([begin,late&&!event.finish?Math.max(until,today+DAY):until]);
      busy.set(t.vehicle_id,blocks);
      previous.set(t.vehicle_id,{until,zone:t.to_zone_id,plan:planned,order:t.order_no||t.id,late,finished:Boolean(event.finish)});
    }
    const share=late?(evidenceOk && analogues && !arrived && !event.finish
      ?remaining.filter(delay=>afterDelay(delay)>=end).length/remaining.length:0)
      :sample.filter(delay=>estimate(delay)>=end).length/sample.length;
    Object.assign(info,{sample:history.length,etaAt:new Date(eta).toISOString(),transferRisk:share});
    if(late) info.delaySamples=remaining.length;
    const base=late&&!evidenceOk?0:!t.vehicle_id?0.7:arrived?0.98:t.status==='run'?0.95:0.9;
    const excluded=blocked && !event.start && eta<end;
    const p=excluded||eta>=end?0:base*(1-share);
    info.blockedExpected=excluded?net*base*(1-share):0;
    if(info.conflict){
      conflicts++;
      conflictNet+=net;
      conflictExpected+=net*p;
      blockedExpected+=info.blockedExpected;
      if(late) conflictOverdue+=net;
      const group=conflictGroups[info.conflictType]??={count:0,net:0,expected:0};
      group.count++;group.net+=net;group.expected+=net*p;
    }
    if(eta>=end){
      carryOver+=net;
      record(t,'Перенос',net,0,planned>=end?'За пределами месяца':shift?'Цепочка рейсов':short(day(planned))?'Окно приёмки':'История задержек',eta,info);
      continue;
    }
    const reason=late?(!evidenceOk?'Сверить факт выгрузки':event.finish?'Отметка завершения на точке':
      arrived?'Прибыл на выгрузку':event.eta?'Время от водителя':gps?'Позиция Pilot':'Отметка и история задержек'):!t.vehicle_id?'Нет ТС':arrived?'На выгрузке':t.status==='run'?'В пути':'ТС назначено';
    monthRisk+=net*share;
    add(weighted,day(eta),net*p);
    booked+=net;expected+=net*p;
    if(late){overdue+=net;overdueExpected+=net*p;}
    if(!t.vehicle_id){unassigned+=net;add(queueDemand,day(eta),net);}
    add(reserved,day(eta),net);
    record(t,late?'Просрочено':'В работе',net,p,reason,eta,info);
  }
  let donePast=0;
  for(let ts=start;ts<today;ts+=DAY)donePast+=facts.get(day(ts))||0;
  const pace=elapsed?donePast/elapsed*(elapsed+daysLeft):null;
  const recentDays={},daily=[],past=[];
  for(let i=1;i<=35;i++){
    const d=day(today-i*DAY),v=facts.get(d)||0;
    if(i<=3) recentDays[d]=Math.round(v);
    past.push(v);
  }
  // Выработка на машино-сутки с учётом порожнего подхода.
  const unit=median(history.map(h=>h.net/Math.max(1,h.duration/DAY+travel(h.empty)/DAY)));
  const minTime=history.length?Math.min(...history.map(h=>h.duration+travel(h.empty))):Infinity;
  const enough=past.filter(v=>v>0).length>=14;
  let additional=0,prior=0;
  for(let ts=start;ts<end;ts+=DAY){
    const d=day(ts),done=facts.get(d)||0,work=reserved.get(d)||0;
    let free=0,baseline=0;
    if(ts>=today){
      const offset=(ts-today)/DAY;
      baseline=enough?median(past.filter((_,i)=>(i+1+offset)%7===0)):elapsed?donePast/elapsed:0;
      for(const v of fleet){
        if(unavailable(v,ts,ts+DAY))continue;
        const begin=Math.max(Math.ceil(now/3600000)*3600000,ts);
        const close=ts+DAY-(short(d)?6*3600000:0);
        if(close-begin<minTime)continue;
        if(!busy.get(v.id)?.some(([a,b])=>a<close&&b>begin)) free+=(close-begin)/DAY;
      }
    }
    // Заказы без ТС ещё не занимают конкретную машину, но требуют
    // свободного ресурса. Не продаём этот ресурс второй раз.
    const capacity=Math.max(0,free*unit-(queueDemand.get(d)||0));
    const extra=Math.min(capacity,Math.max(0,baseline*(short(d)?0.75:1)-done-work));
    additional+=extra;
    const expectedDay=weighted.get(d)||0;
    const forecastDay=done+expectedDay+extra;
    daily.push({date:d,done,work,baseline,capacity,extra,expected:expectedDay,short:short(d),
      ...bucket(d),potential:done+work,forecast:forecastDay,
      target:monthPlan?Math.max(0,monthPlan-prior)/Math.round((end-ts)/DAY):null});
    prior+=forecastDay;
  }
  const forecast=fact+expected+additional;
  return {version:5,overdueExpected,conflictGroups,conflictExpected,blockedExpected,conflictOverdue,conflicts,conflictNet,monthRisk,date,month,asOf:day(today-DAY),computedAt:new Date(now).toISOString(),
    monthPlan,daysLeft,donePast,fact,booked,secured:fact+booked,expected,risk:booked-expected,
    overdue,unassigned,carryOver,additional,forecast,pace,recentDays,daily,
    gap:monthPlan?forecast-monthPlan:null,deficit:monthPlan?Math.max(0,monthPlan-fact-booked):null,
    needPerDay:monthPlan?Math.max(0,monthPlan-donePast)/daysLeft:null,...(details?{rows}:{})};
}
