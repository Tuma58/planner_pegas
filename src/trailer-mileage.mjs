import {fleetTimeline,trailerKey} from './fleet.mjs';
import {mileageReport} from './mileage-report.mjs';

const day=86400000;
const midnight=date=>Date.parse(date+'T00:00:00+03:00');
const dateAt=time=>new Date(time+10800000).toISOString().slice(0,10);

// Проверяем исключительность сцепки до чтения километров. Отсутствие
// замера у второго тягача не доказывает, что прицеп был на первом.
export function trailerMileage(db,plate,from,to,now=Date.now()){
  const start=midnight(from),end=Math.min(now,midnight(to)),key=trailerKey(plate);
  const {lanes}=fleetTimeline(db);
  const owners=new Map(),uncertainDays=new Set(),parts=[];
  const conflicts=new Set();
  for(const [truck,lane] of Object.entries(lanes)){
    for(const link of lane){
      if(link.planned||!key||trailerKey(link.trailer)!==key) continue;
      const left=link.from?Date.parse(link.from):-Infinity;
      const right=link.to?Date.parse(link.to):Infinity;
      if(left>=right||left>=end||right<=start) continue;
      const first=Math.max(0,Math.floor((left-start)/day));
      for(let a=start+first*day;a<Math.min(right,end);a+=day){
        const date=dateAt(a);
        if(owners.has(date)&&owners.get(date)!==truck) conflicts.add(date);
        owners.set(date,truck);
        if(link.uncertain||left>a||right<a+day||end<a+day||conflicts.has(date))
          uncertainDays.add(date);
      }
    }
  }
  // Проданные тягачи остаются в исторических дорожках, но отсутствуют в current.
  const vehicle=db.prepare('SELECT id FROM vehicles WHERE plate=?');
  const reports=new Map();
  let rawKm=0,estimatedKm=0;
  for(const [date,truck] of [...owners].sort(([a],[b])=>a.localeCompare(b))){
    if(uncertainDays.has(date)) continue;
    if(!reports.has(truck)){
      const id=vehicle.get(truck)?.id;
      const details=id?mileageReport(db,from,to,id).perVehicle[0]?.details:[];
      reports.set(truck,new Map((details||[]).map(d=>[d.day,d])));
    }
    const d=reports.get(truck).get(date);
    if(d?.km==null){uncertainDays.add(date);continue;}
    parts.push({vehicle:truck,from:date,to:dateAt(midnight(date)+day),km:d.km,source:d.source,quality:d.quality});
    rawKm+=d.km;
    if(d.quality==='estimated') estimatedKm+=d.km;
  }
  return {plate,from,to,totalKm:parts.length?Math.round(rawKm):null,estimatedKm,parts,
    uncertainDays:[...uncertainDays].sort(),multipleTruckDays:[...conflicts].sort(),
    historyNote:'Только полные сутки МСК с одной подтверждённой сцепкой. Дни с несколькими тягачами, неполной историей или без замера исключены.'};
}
