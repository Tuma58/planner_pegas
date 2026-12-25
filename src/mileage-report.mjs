import {allocateLegs,balance} from './mileage-legs.mjs';
import {settingsObject} from './db.mjs';

const DAY = 86400000, MSK = 10800000;
const date = ms => new Date(ms).toISOString().slice(0,10);
const midnight = day => Date.parse(day+'T00:00:00+03:00');
const shift = (day,n) => date(Date.parse(day)+n*DAY);
const valid = n => Number.isFinite(n) && n>0 && n<=2000;
const sum = (rows,key) => rows.reduce((n,r)=>n+r[key],0);

// Доли маршрутов вычисляются относительно всего плеча, независимо от окна отчёта.
export function mileageRoutes(db,from,to,id=null) {
  const result = new Map(), legs=new Map();
  function add(vehicle,leg){ if(!legs.has(vehicle)) legs.set(vehicle,[]); legs.get(vehicle).push(leg); }
  const trips = db.prepare(`SELECT t.id,t.vehicle_id,t.distance_km,t.empty_km,t.gps_km,
      unixepoch(t.on_line_at) online, unixepoch(t.starts_at) a, unixepoch(coalesce(t.unloaded_at,t.ends_at)) b,
      (SELECT min(unixepoch(actual_departure)) FROM trip_stops WHERE trip_id=t.id AND kind='P') dep,
      (SELECT max(unixepoch(actual_arrival)) FROM trip_stops WHERE trip_id=t.id AND kind='D') arr
    FROM trips t WHERE t.status IN ('unloaded','done','paid','run')
      ${id===null?'':'AND t.vehicle_id=?'}
      AND (a<? OR coalesce(dep,online)<?) AND (b>? OR arr>?) ORDER BY t.id`).all(
        ...(id===null?[]:[id]),to/1000,to/1000,from/1000,from/1000);
  for (const t of trips) {
    if (!result.has(t.vehicle_id)) result.set(t.vehicle_id,new Map());
    const days=result.get(t.vehicle_id);
    function spread(start,end,km,key) {
      if(start==null || end==null || end<=start || !(km>0)) return;
      const a=start*1000,b=end*1000;
      for(let s=Math.max(from,Math.floor((a+MSK)/DAY)*DAY-MSK);s<Math.min(to,b);s+=DAY){
        const day=date(s+MSK);
        if(!days.has(day)) days.set(day,{route:0,loaded:0,trips:[],warnings:[]});
        const row=days.get(day);
        row[key]+=km*(Math.min(b,s+DAY)-Math.max(a,s))/(b-a);
        if(!row.trips.includes(t.id)) row.trips.push(t.id);
        if(key==='route' && t.empty_km>2000) row.warnings.push('Проверить подачу '+t.empty_km+' км');
      }
    }
    spread(t.a,t.b,Math.max(0,t.distance_km)+Math.max(0,t.empty_km),'route');
    const start=t.dep??t.online??t.a;
    const end=t.arr??t.b;
    if(start!=null && end>start) add(t.vehicle_id,{id:t.id,kind:'loaded',start:start*1000,end:end*1000,
      km:t.gps_km>0?t.gps_km:t.distance_km,estimated:!(t.gps_km>0) || t.dep==null || t.arr==null});
    if(t.empty_km>0 && start!=null){
      const known=t.online!=null && t.online<start;
      add(t.vehicle_id,{id:t.id,kind:'feed',start:known?t.online*1000:Math.floor((start*1000+MSK)/DAY)*DAY-MSK,
        end:known?start*1000:Math.floor((start*1000+MSK)/DAY)*DAY-MSK+DAY,km:t.empty_km,estimated:true});
    }
  }
  for(const r of db.prepare(`SELECT id,vehicle_id,kind,unixepoch(starts_at) a,
    unixepoch(coalesce(arrived_at,ends_at)) b,arrived_at,empty_km,repair_km FROM vehicle_dispositions
    WHERE kind IN ('transfer','repair') AND a<? AND b>? ${id===null?'':'AND vehicle_id=?'} ORDER BY id`)
    .all(to/1000,from/1000,...(id===null?[]:[id]))){
    add(r.vehicle_id,{id:r.id,kind:r.kind,start:r.a*1000,end:r.b*1000,
      km:r.kind==='repair'?r.repair_km:r.empty_km,estimated:!r.arrived_at});
  }
  return {result,legs};
}

// Для каждого дня читаем соседние снимки даже за границами запроса.
// Распределение многодневной разности не является суточным измерением.
export function mileageReport(db,fromDay,toDayExcl,vehicleId=null,{includeId=false}={}) {
  const from=midnight(fromDay),to=midnight(toDayExcl),days=(to-from)/DAY;
  if(!Number.isInteger(days)||days<=0) throw new RangeError('Неверный период пробега');
  const target=Number(settingsObject(db).calculation?.dailyKmTarget)||500;
  const fleet=db.prepare(`SELECT * FROM vehicles ${vehicleId===null?'':'WHERE id=?'} ORDER BY plate`)
    .all(...(vehicleId===null?[]:[vehicleId]));
  const odo=db.prepare('SELECT day,odo_km FROM vehicle_odometers WHERE vehicle_id=? AND day BETWEEN ? AND ? ORDER BY day');
  const runs=db.prepare('SELECT day,km,can_km FROM vehicle_daily_runs WHERE vehicle_id=? AND day>=? AND day<?');
  const verified=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pilot_day_checks'").get()
    ?db.prepare('SELECT day,km,source,reason,attempts,checked FROM pilot_day_checks WHERE vehicle_id=? AND day>=? AND day<?'):null;
  const history=verified?db.prepare('SELECT since,until,imei FROM pilot_bindings WHERE vehicle_id=? ORDER BY since'):null;
  const recovered=verified?db.prepare(`SELECT r.day,r.km,r.source,r.reason FROM mileage_recovery r
    JOIN pilot_bindings b ON b.id=r.binding_id AND b.vehicle_id=r.vehicle_id
    WHERE r.vehicle_id=? AND r.day>=? AND r.day<? AND r.km>0
      AND b.since<=unixepoch(r.day,'-3 hours') AND (b.until IS NULL OR b.until>=unixepoch(r.day,'+21 hours'))
      AND NOT EXISTS (SELECT 1 FROM pilot_bindings x WHERE (x.imei=b.imei OR x.vehicle_id=b.vehicle_id)
        AND x.id<>b.id AND x.since<unixepoch(r.day,'+21 hours') AND (x.until IS NULL OR x.until>unixepoch(r.day,'-3 hours')))`):null;
  const begin=shift(fromDay,-92),finish=shift(toDayExcl,92);
  const left=shift(begin,-184),right=shift(finish,92);
  const {result:byCar,legs}=mileageRoutes(db,midnight(left),midnight(right),vehicleId);
  const daily=Array.from({length:days},(_,i)=>({day:shift(fromDay,i),km:0,loaded:0,coverage:{}}));
  const perVehicle=[],sources={};
  for(const v of fleet){
    if (v.in_since >= toDayExcl) continue;
    const checked=new Map((verified?.all(v.id,left,right)??[]).map(r=>[r.day,r]));
    const restored=new Map((recovered?.all(v.id,left,right)??[]).map(r=>[r.day,r]));
    const track=new Map(runs.all(v.id,left,right).map(r=>[r.day,r]));
    const route=byCar.get(v.id) || new Map();
    const bindings=history?.all(v.id)??[];
    const readings=odo.all(v.id,left,right);
    const intervals=new Map();
    let stale=false;
    for(let i=1;i<readings.length;i++){
      const a=readings[i-1],b=readings[i],delta=b.odo_km-a.odo_km;
      const n=(Date.parse(b.day)-Date.parse(a.day))/DAY;
      if(n>92 || n<1){stale=false;continue;}
      let movement=0;
      for(let j=0;j<n;j++){
        const d=shift(a.day,j),r=track.get(d);
        movement+=Math.max(restored.get(d)?.km??0,checked.get(d)?.km??0,valid(r?.km)?r.km:0,valid(r?.can_km)?r.can_km:0,route.get(d)?.route||0);
      }
      const stuck=delta===0 && movement>0 || movement>1000 && delta<movement/10;
      // Never subtract readings from opposite sides of a tracker change.
      const changed=bindings.some(link=>link.until!=null && link.until>=midnight(a.day)/1000 && link.until<midnight(b.day)/1000);
      const reason=changed?'Смена трекера':delta<0 || a.odo_km<0?'Сброс':delta>2000*n?'Скачок':
        stuck?'Зависание':stale?'После зависания':null;
      stale=stuck;
      for(let j=0;j<n;j++){
        const day=shift(a.day,j);
        if(day>=begin && day<finish) intervals.set(day,{
          km:delta*(j+1)/n-delta*j/n,reason,
          distribution:n>1&&!reason?{from:a.day,toExclusive:b.day,delta}:undefined});
      }
    }
    const needed=new Set(daily.map(d=>d.day));
    const active=(legs.get(v.id)||[]).filter(l=>l.start<to && l.end>from && l.km>0);
    for(const l of active) if(l.end>l.start && l.end-l.start<=92*DAY){
      for(let ms=Math.floor((l.start+MSK)/DAY)*DAY-MSK;ms<l.end;ms+=DAY) needed.add(date(ms+MSK));
    }
    const expanded=[...needed].sort().map(day=>{
      const verifiedDay=checked.get(day),r=track.get(day),o=intervals.get(day),t=route.get(day);
      let km=null,source='нет данных',reason=o?.reason || 'Нет пригодной пары показаний';
      if(o && !o.reason){km=o.km;source=km?'одометр':'стоянка';reason=o.distribution?'Распределено по дням':null;}
      else if(restored.has(day)&&(!valid(verifiedDay?.km)||verifiedDay.source==='GPS оценка')){
        ({km,source,reason}=restored.get(day));
      }
      else if(valid(verifiedDay?.km)){km=verifiedDay.km;source=verifiedDay.source;reason=verifiedDay.reason;}
      else if(valid(r?.can_km)||valid(r?.km)){km=valid(r.can_km)?r.can_km:r.km;source='кэш';}
      else if(t?.route>0){km=t.route;source='координаты';reason+=' · нет достоверного суточного трека';}
      const warnings=[...(t?.warnings||[])];
      if(verifiedDay?.km===null&&!restored.has(day))warnings.push(verifiedDay.reason);
      if(v.out_since && day>=v.out_since)warnings.push('Проверить привязку после вывода ТС');
      const quality=km===null?'missing':o?.distribution||['координаты','GPS оценка'].includes(source)?'estimated':
        source==='кэш'?'legacy':source==='одометр'||source==='стоянка'?'measured':'recovered';
      return {day,km,source,reason,quality,distribution:o?.distribution,trips:t?.trips||[],warnings};
    });
    allocateLegs(expanded,active);
    // Продажа исключает ТС из фонда с начала суток, но не удаляет
    // уже отражённый пробег этих суток. Пустую строку продажи и дни после неё не добавляем.
    const details=expanded.filter(d=>d.day>=fromDay && d.day<toDayExcl && (!v.in_since || d.day>=v.in_since) &&
      (!v.sold_on || d.day<v.sold_on || (d.day===v.sold_on && (d.km>0 || d.trips.length))));
    if(v.sold_on && !details.length) continue;
    if((v.sold_from_status || v.status)==='out' && !details.some(d=>d.km!==null || d.trips.length)) continue;
    const coverage={};
    details.forEach(d=>{
      const row=daily[(midnight(d.day)-from)/DAY];
      row.quality??={};
      const bucket=row.quality[d.quality]??={days:0,km:0};
      bucket.days++;bucket.km+=d.km??0;
      row.km+=d.km??0;row.loaded+=d.loaded;
      for(const k of ['feed','transfer','repair','unassigned','clippedLoaded','unconfirmedEmpty']) row[k]=(row[k]||0)+(d[k]??0);
      row.coverage[d.source]=(row.coverage[d.source]||0)+1;
      coverage[d.source]=(coverage[d.source]||0)+1;
    });
    const names=Object.keys(coverage);
    const source=names.length===1?names[0]:'смешанный';
    sources[source]=(sources[source]||0)+1;
    const rawKm=sum(details,'km'),rawLoaded=sum(details,'loaded');
    perVehicle.push({...(includeId?{vehicleId:v.id}:{}),balance:balance(details),plate:v.plate,km:Math.round(rawKm),rawKm,rawLoaded,loaded:Math.round(rawLoaded),
      empty:Math.round(rawKm-rawLoaded),perDay:Math.round(rawKm/details.length),source,coverage,details});
  }
  const rawKm=sum(daily,'km'),rawLoaded=sum(daily,'loaded');
  let cumulative=0;
  for(const d of daily){
    d.displayKm=Math.round(cumulative+d.km)-Math.round(cumulative);
    cumulative+=d.km;
  }
  return {version:'daily-msk-3',balance:balance(perVehicle.map(v=>v.balance)),from:fromDay,to:shift(toDayExcl,-1),days,target,daily,rawKm,rawLoaded,
    totalKm:Math.round(rawKm),loadedKm:Math.round(rawLoaded),emptyKm:Math.round(rawKm-rawLoaded),
    perDayPerVehicle:perVehicle.length?Math.round(rawKm/days/perVehicle.length):0,
    fleet:perVehicle.length,sources,perVehicle:perVehicle.sort((a,b)=>b.rawKm-a.rawKm)};
}
