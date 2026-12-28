// Сценарий для сверки. Все поправки отделены от учётного пробега.
const DAY=86400000, MSK=10800000;
const date=ms=>new Date(ms).toISOString().slice(0,10);
const stamp=value=>{
  if (!value) return NaN;
  const s=String(value).replace(' ','T');
  return Math.floor(Date.parse(s.length===10?s:/Z$|[+-]\d\d:\d\d$/.test(s)?s:s+'Z')/1000)*1000;
};
const median=values=>{
  const a=[...values].sort((a,b)=>a-b),mid=Math.floor(a.length/2);
  return a.length%2?a[mid]:(a[mid-1]+a[mid])/2;
};
function group(rows,key){
  const out=new Map();
  for(const row of rows){
    const id=row[key];
    if(!out.has(id)) out.set(id,[]);
    out.get(id).push(row);
  }
  return out;
}
function distance(a,b){
  if(!a||!b) return NaN;
  const rad=Math.PI/180;
  const hav=x=>Math.sin(rad*x/2)**2;
  return 12742*Math.asin(Math.sqrt(hav(a.latitude-b.latitude)+
    Math.cos(rad*a.latitude)*Math.cos(rad*b.latitude)*hav(a.longitude-b.longitude)));
}
function path(t){
  let via;
  try {via=JSON.parse(t.via_json||'[]');} catch {return [];}
  if(!Array.isArray(via)) return [];
  return [t.from_address_id,...via.map(p=>p?.addressId),t.to_address_id];
}
function prepare(trips,points){
  const list=trips.filter(t=>['done','paid','unloaded'].includes(t.status)&&t.unloaded_at)
    .map(t=>({...t,a:stamp(t.starts_at),b:stamp(t.unloaded_at),feed:Math.max(0,t.empty_km||0)}))
    .filter(t=>t.a<t.b).sort((a,b)=>a.b-b.b||a.id.localeCompare(b.id));
  const history=new Map();
  for(const t of list){
    const ids=path(t);
    if(!ids.length) continue;
    const km=ids.slice(1).reduce((sum,id,i)=>sum+distance(points.get(ids[i]),points.get(id)),0);
    if(!(km>0)) continue;
    const key=JSON.stringify(ids);
    const h=history.get(key)||[];
    const sample=h.filter(r=>r.b<t.b&&r.b>=t.b-92*DAY&&Math.abs(r.feed-t.feed)<=Math.max(40,km*.08)).map(r=>r.gps_km);
    if(sample.length>=3&&km>=60&&t.feed<=km*.2&&t.distance_km>0){
      const m=median(sample);
      if(m>=.95*km&&m<=1.9*km&&median(sample.map(n=>Math.abs(n-m)))<=.1*m){
        t.analog=m;
        t.count=sample.length;
      }
    }
    if(t.gps_km>=.85*km&&t.gps_km<=2.5*km) h.push(t);
    history.set(key,h);
  }
  return list;
}
function segments(days,a,b){
  if(!(b>a)||b-a>92*DAY) return [];
  const parts=[];
  for(let u=Math.floor((a+MSK)/DAY)*DAY-MSK;u<b;u+=DAY){
    const day=days.get(date(u+MSK));
    if(!day) return [];
    parts.push({day,share:(Math.min(u+DAY,b)-Math.max(u,a))/(b-a)});
  }
  return parts;
}
const estimated=d=>d.quality==='estimated'&&d.source==='координаты';
function add(parts,kind,km,ref){
  for(const {day,share} of parts) day.adjustments.push({kind,km:km*share,ref});
}
function reconstruct(days,list,states,points){
  const events=states.map(q=>({...q,a:stamp(q.starts_at),b:stamp(q.arrived_at||q.ends_at)||Infinity}));
  const overlaps=(a,b,t,prev)=>list.some(x=>x!==t&&x!==prev&&x.a<b&&x.b>a);
  for(const [i,t] of list.entries()){
    const trip=segments(days,t.a,t.b);
    const whole=trip.length&&trip.every(({day})=>estimated(day)&&day.trips.includes(t.id));
    const prev=list[i-1];
    let adjusted=false;
    if(prev&&prev.b<t.a){
      const a=prev.b,b=t.a;
      const gap=segments(days,a,b);
      const holes=gap.filter(({day})=>day.quality==='missing');
      if(holes.length){
        const relevant=events.filter(q=>q.a<b+60000&&q.b>a-60000);
        const moves=relevant.filter(q=>q.kind==='transfer');
        const q=moves[0],x=points.get(prev.to_address_id),y=points.get(t.from_address_id);
        const line=distance(x,y),ref=(prev.order_no||prev.id)+' → '+(t.order_no||t.id);
        let reason;
        if(overlaps(a,b,t,prev)) reason='Пересечение рейсов';
        else if(relevant.some(q=>['repair','shift','out','no_driver'].includes(q.kind)&&q.a<b&&q.b>a))
          reason='Ремонт, пересменка или недоступность ТС';
        else if(!gap.every(({day})=>estimated(day)||day.quality==='missing')) reason='Часть пути уже покрыта замером или кэшем';
        else if(!whole) reason='Подача частично покрыта или за пределами окна';
        else if(moves.length>1) reason='Несколько перегонов';
        else if(q){
          const u=stamp(q.departed_at),v=stamp(q.arrived_at),km=q.empty_km;
          const part=segments(days,u,v);
          if(!(km>0&&v>u&&u>=a-60000&&v<=b+60000&&v-u<=3*DAY&&km*3600000<=100*(v-u))||
            !part.length||!part.every(({day})=>estimated(day)||day.quality==='missing'))
            reason='Нет надёжного времени или длины перегона';
          else if(km===t.feed&&q.address_id&&q.address_id===t.from_address_id){
            add(trip,'Перенос подачи',-km,ref);
            add(part,'Перенос подачи',km,ref);
            adjusted=true;
          }else if(t.feed<=30&&km>=line*.95&&km<=line*1.6&&distance(points.get(q.address_id),y)<=30){
            add(part,'Перегон',q.address_id===t.from_address_id?km-t.feed:km,ref);
            adjusted=true;
          }else reason='Возможное совпадение с подачей';
        }else if(b-a>3*DAY) reason='Более 72 часов между рейсами';
        else if(line>=100&&t.feed<=30&&line*1.2*3600000<90*(b-a)){
          add(gap,'Координаты',line*1.2-t.feed,ref);
          adjusted=true;
        }else reason='Недостаточно данных или подача уже учтена';
        for(const {day} of holes) day.review={ref,reason:reason||'Проверить распределение по времени'};
      }
    }
    // Не заменяем пробег неполного рейса, замер Pilot или пересекающиеся рейсы.
    if(!whole||adjusted||t.gps_km>0||!t.analog||overlaps(t.a,t.b,t)) continue;
    const delta=t.analog-t.distance_km-t.feed;
    if(delta) add(trip,'Аналоги',delta,String(t.order_no||t.id)+' ('+t.count+')');
  }
}

export function previewDays(fleet,trips,states,addresses){
  const points=new Map(addresses.filter(a=>a.latitude&&a.longitude&&Math.abs(a.latitude)<=90&&Math.abs(a.longitude)<=180).map(a=>[a.id,a]));
  const routes=group(prepare(trips,points),'vehicle_id'), events=group(states,'vehicle_id');
  const result=new Map();
  for(const v of fleet){
    const days=new Map(v.details.map(d=>[d.day,{...d,adjustments:[]}]));
    reconstruct(days,routes.get(v.vehicleId)||[],events.get(v.vehicleId)||[],points);
    result.set(v.vehicleId,days);
  }
  return result;
}

export function previewForPeriod(db,from,until,mileageReport){
  // Соседние сутки нужны только для построения цепочки. Состав парка
  // и документы остаются из основного запроса за выбранный период.
  const left=date(stamp(from)-92*DAY);
  const right=date(Math.min(stamp(until)+92*DAY,Date.now()+MSK));
  const fleet=mileageReport(db,left,right,null,{includeId:true}).perVehicle;
  const trips=db.prepare(`SELECT t.id,t.vehicle_id,t.starts_at,t.unloaded_at,t.status,t.order_no,
    t.distance_km,t.empty_km,t.gps_km,o.from_address_id,o.to_address_id,o.via_json
    FROM trips t LEFT JOIN orders o ON o.id=t.order_id AND o.deleted_at IS NULL
    WHERE t.status IN ('unloaded','paid','done') AND unixepoch(t.unloaded_at)>=?
    AND unixepoch(t.unloaded_at)<?`).all((stamp(left)-MSK-92*DAY)/1000,(stamp(right)-MSK)/1000);
  const states=db.prepare(`SELECT vehicle_id,kind,starts_at,ends_at,departed_at,arrived_at,empty_km,address_id
    FROM vehicle_dispositions WHERE unixepoch(starts_at)<? AND
    (coalesce(arrived_at,ends_at) IS NULL OR unixepoch(coalesce(arrived_at,ends_at))>=?)`)
    .all((stamp(right)-MSK)/1000,(stamp(left)-MSK)/1000);
  return previewDays(fleet,trips,states,db.prepare('SELECT id,latitude,longitude FROM addresses').all());
}

const round=n=>Math.round(n*100)/100;
export function attachPreview(rows,total,daysById,rate){
  function apply(row,delta,filled,geo){
    const km=row.km+delta;
    const available=row.aggregate||km>0||(!row.missing&&row.days.length);
    row.preview={km:round(km),delta:round(delta),filled,missing:row.missing-filled,
      geo:round(geo),profit:available?round(row.revenue-rate*km):null,
      withoutGeo:available?round(row.revenue-rate*(km-geo)):null};
  }
  let sum=0,count=0,coords=0;
  for(const row of rows){
    const map=daysById.get(row.id);
    let delta=0,filled=0,geo=0;
    for(const d of row.days){
      const ctx=map?.get(d.day);
      if(!ctx||ctx.km!==d.km) continue;
      const diff=ctx.adjustments.reduce((s,x)=>s+x.km,0);
      if(!ctx.adjustments.length&&d.km!==null) continue;
      const km=d.km===null&&!diff?null:(d.km??0)+diff;
      const reason=ctx.adjustments.map(x=>x.kind+' '+x.ref+' ('+round(x.km)+' км)').join(', ')||
        (ctx.review?ctx.review.ref+' — '+ctx.review.reason:'Нет подтверждённого участка');
      d.preview={km:km===null?null:round(km),reason};
      if(d.km===null&&km!==null) filled++;
      delta+=diff;
      geo+=ctx.adjustments.reduce((s,x)=>x.kind==='Координаты'?s+x.km:s,0);
    }
    apply(row,delta,filled,geo);
    sum+=delta;count+=filled;coords+=geo;
  }
  apply(total,sum,count,coords);
  return total.km+sum; // Для сводки до округления километров.
}

export const comparisonLabels=['Км до','Км после','Δ км','Из них по точкам, км','Пропуски до','Заполнено оценкой','Осталось','Прибыль до, ₽','Без оценки по точкам, ₽','Прибыль после, ₽'];
export function comparisonValues(r){
  const p=r.preview;
  return [r.km,p.km,p.delta,p.geo,r.missing,p.filled,p.missing,r.profit,p.withoutGeo,p.profit];
}
