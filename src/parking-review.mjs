import {midnight,ownerQuery} from './pilot-days.mjs';
import {mileageReport} from './mileage-report.mjs';

const day=86400;
// Один непрерывный интервал Pilot должен покрывать обе границы суток.
// Пустой ответ, сумма отдельных остановок и статус машины не доказывают стоянку.
export function parkingEvidence(answer,imei,start){
  const payload=answer?.data??answer;
  if(!payload||answer?.success===false||answer?.error||answer?.ok===false||
      [answer,payload].some(x=>x.imei!=null&&String(x.imei)!==imei)) return {status:'unavailable'};
  const arrays=[payload.parkings,payload.stops].filter(Array.isArray);
  if(!arrays.length) return {status:'unavailable'};
  let longest=0;
  for(const s of arrays.flat()){
    if(!s||s.imei!=null&&String(s.imei)!==imei) continue;
    const a=Number(s.ts),b=Number(s.te);
    if(!Number.isSafeInteger(a)||!Number.isSafeInteger(b)||a<=0||b<=a||
        s.duration!=null&&Math.abs(Number(s.duration)-(b-a))>1||
        s.duration!=null&&!Number.isFinite(Number(s.duration))) continue;
    longest=Math.max(longest,Math.min(start+day,b)-Math.max(start,a));
  }
  return {status:longest===day?'full':longest?'partial':'none',seconds:longest};
}

// Только просмотр, без подстановки нулей в учёт. Период запроса ограничен
// одним бортом и 31 сутками. Не отправляем наружу произвольный IMEI клиента.
export async function parkingReview(db,api,vehicle,{from,until}){
  const owner=ownerQuery(db);
  const car=mileageReport(db,from,until,vehicle).perVehicle[0];
  const result=[],groups=new Map();
  for(const d of car?.details||[]){
    if(d.km!==null) continue;
    const start=midnight(d.day);
    const params={vehicle,day:d.day,start,stop:start+day};
    const b=owner.get(params);
    const row={day:d.day,status:'unbound'};
    result.push(row);
    if(!b||!/^\d+$/.test(b.imei)) continue;
    if(!groups.has(b.id)) groups.set(b.id,[]);
    groups.get(b.id).push({params,row});
  }
  for(const [id,items] of groups){
    const first=items[0].params,last=items.at(-1).params;
    const b=owner.get(first);
    if(b?.id!==id) continue;
    const path='/api/v3/vehicles/track/stops?imei='+encodeURIComponent(b.imei)+'&ts='+first.start+'&te='+last.stop;
    const answer=await api(path);
    for(const {params,row} of items){
      if(owner.get(params)?.id!==id) continue;
      Object.assign(row,parkingEvidence(answer,b.imei,params.start));
    }
  }
  return {from,until,days:result};
}
