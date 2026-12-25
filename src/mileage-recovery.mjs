import {midnight,ownerQuery,readDay} from './pilot-days.mjs';
import {mileageReport} from './mileage-report.mjs';

const day=86400;
const date=t=>new Date((t+10800)*1000).toISOString().slice(0,10);
const suspect=d=>['missing','estimated'].includes(d.quality);
const positive=n=>Number.isFinite(n)&&n>0&&n<=2000;

// Pilot v3 /track has data.tracks[].length; /trips can return a summary instead.
export function reconcileTrack(start,track,odo){
  const list=track?.data?.tracks??track?.data;
  const segments=Array.isArray(list)?list.map(s=>({ts:s.ts,te:s.te,gps:s.length??s.gps,maxspeed:s.maxspeed})):null;
  const points=Array.isArray(odo?.points)?odo.points.length===1?odo.points[0]:null:odo?.points;
  const answer=readDay(start,segments,points);
  if(answer.source==='GPS оценка')return {...answer,km:null,source:null,reason:'Граница суток внутри трека'};
  if(answer.source==='GPS МСК')answer.source='Трек Pilot';
  if(answer.source==='CAN МСК')answer.source='CAN Pilot';
  if(answer.km==null&&track==null&&odo==null)answer.reason='Нет ответа Pilot';
  return answer;
}

export async function recoverMileage(db,api,{now=Math.floor(Date.now()/1000),limit=1100,
  pause=()=>new Promise(resolve=>setTimeout(resolve,240)),workers=2}={}){
  const today=date(now),month=date(midnight(today.slice(0,8)+'01')-day).slice(0,7);
  const check=ownerQuery(db);
  const old=db.prepare('SELECT * FROM mileage_recovery WHERE vehicle_id=? AND day=?');
  const save=db.prepare(`INSERT INTO mileage_recovery(vehicle_id,day,binding_id,checked,attempts,reason,km,source,gps,can)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(vehicle_id,day) DO UPDATE SET
    binding_id=excluded.binding_id,checked=excluded.checked,attempts=excluded.attempts,
    reason=excluded.reason,km=excluded.km,source=excluded.source,gps=excluded.gps,can=excluded.can`);
  const queue=[];
  const stats={requested:0,saved:0,waiting:0};
  const fleet=mileageReport(db,date(now-120*day),today,null,{includeId:true}).perVehicle;
  for(const v of fleet){
    for(const d of v.details){
      if(!suspect(d)||d.distribution)continue;
      const start=midnight(d.day);
      const params={vehicle:v.vehicleId,day:d.day,start,stop:start+day};
      const binding=check.get(params);
      if(!binding||!/^\d+$/.test(binding.imei))continue;
      const prior=old.get(v.vehicleId,d.day);
      const same=prior?.binding_id===binding.id;
      if(same&&(prior.km!=null||now-prior.checked<Math.min(86400,3600*2**Math.min(5,prior.attempts))))continue;
      queue.push({params,binding,attempts:same?prior.attempts:0,priority:d.day.startsWith(month)?0:1});
    }
    await new Promise(resolve=>setImmediate(resolve));
  }
  queue.sort((a,b)=>a.attempts-b.attempts||a.priority-b.priority||b.params.start-a.params.start);
  stats.waiting=Math.max(0,queue.length-limit);
  const fetch=async path=>{try{return await api(path)}catch{return null}};
  let index=0,failures=0;
  async function run(){
    while(index<Math.min(limit,queue.length)&&failures<6){
      const {params,binding,attempts}=queue[index++];
      if(check.get(params)?.id!==binding.id)continue;
      const {vehicle,day:dt,start,stop}=params;
      const suffix='?imei='+encodeURIComponent(binding.imei)+'&ts='+start+'&te='+(stop-1);
      const track=await fetch('/api/v3/vehicles/track'+suffix);
      await pause();
      const odo=await fetch('/api/v3/vehicles/odo-fuel'+suffix);
      await pause();
      failures=(!track&&!odo)?failures+1:0;
      stats.requested++;
      if(check.get(params)?.id!==binding.id)continue;
      let r;
      try{r=reconcileTrack(start,track,odo)}catch{r={reason:'Некорректный трек Pilot'}}
      if([track,odo].some(x=>x?.imei!=null&&String(x.imei)!==binding.imei))r={reason:'Не совпал IMEI'};
      if(r.km!=null&&!positive(r.km))r={reason:'Недостоверное расстояние'};
      save.run(vehicle,dt,binding.id,now,attempts+1,r.reason,r.km??null,r.source??null,r.gps??null,r.can??null);
      if(r.km!=null)stats.saved++;
    }
  }
  await Promise.all(Array.from({length:workers},run));
  return stats;
}

export function mileageJournal(db,from,to){
  const report=mileageReport(db,from,to,null,{includeId:true});
  const rows=[];
  const checks=db.prepare('SELECT * FROM mileage_recovery WHERE vehicle_id=? AND day=?');
  const repairs=db.prepare(`SELECT starts_at,ends_at FROM vehicle_dispositions WHERE vehicle_id=? AND kind='repair'
    AND unixepoch(starts_at)<? AND unixepoch(ends_at)>?`);
  const links=db.prepare('SELECT id,since,until FROM pilot_bindings WHERE vehicle_id=? AND since<? AND (until IS NULL OR until>?)');
  const locked=db.prepare('SELECT 1 FROM period_snapshots WHERE period_start<=? AND period_end>?');
  const owner=ownerQuery(db);
  const bills=db.prepare(`SELECT doc FROM pl_docs WHERE json_extract(doc,'$.end') IS NOT NULL
    AND unixepoch(json_extract(doc,'$.start'))<? AND unixepoch(json_extract(doc,'$.end'))>?`).all(midnight(to),midnight(from)).map(x=>JSON.parse(x.doc));
  for(const v of report.perVehicle){
    const id=v.vehicleId;
    const docs=bills.filter(b=>b.vehicleId===id);
    const comparison=new Map();
    for(const b of docs){
      const a=Date.parse(b.start),z=Date.parse(b.end);
      let label='Нет надёжной пары показаний';
      if(b.km1>b.km0&&b.km0>0&&z>a){
        const km=b.km1-b.km0;
        const seen=v.details.filter(d=>midnight(d.day)*1000<z&&(midnight(d.day)+day)*1000>a);
        const inside=seen.filter(d=>midnight(d.day)*1000>=a&&(midnight(d.day)+day)*1000<=z);
        const sum=days=>days.reduce((acc,d)=>acc+(d.km??0),0);
        const complete=a>=midnight(from)*1000&&z<=midnight(to)*1000&&
          seen.length===Math.ceil((z+10800000)/86400000)-Math.floor((a+10800000)/86400000);
        const overlap=docs.some(j=>j!==b&&Date.parse(j.start)<z&&Date.parse(j.end)>a);
        label=overlap?'Пересечение ПЛ':!complete?'ПЛ пересекает границы отчёта':
          km+1<sum(inside)?'ПЛ меньше пробега полных суток':
          seen.some(suspect)?'Нужна сверка спорных суток':
          km>sum(seen)+1?'ПЛ больше пробега всех пересечённых суток':
          'В пределах суточных сумм';
      }
      comparison.set(b,label);
    }
    const service=repairs.all(id,midnight(to),midnight(from));
    const bindings=links.all(id,midnight(to),midnight(from));
    for(const d of v.details){
      const start=midnight(d.day),stop=start+day;
      const recovery=checks.get(id,d.day);
      const notes=[...d.warnings];
      const active=bindings.filter(b=>b.since<stop&&(b.until==null||b.until>start));
      if(!active.length)notes.push('Нет привязки');
      else if(active.length!==1||active[0].since>start||active[0].until!=null&&active[0].until<stop)notes.push('Смена или пересечение трекеров');
      const repair=service.some(r=>Date.parse(r.starts_at)<stop*1000&&Date.parse(r.ends_at)>start*1000);
      if(repair&&d.km>0)notes.push('Проверить движение во время ремонта');
      const pl=docs.filter(b=>Date.parse(b.start)<stop*1000&&Date.parse(b.end)>start*1000).map(b=>{
        const km=b.km1>b.km0&&b.km0>0?b.km1-b.km0:null;
        const full=Date.parse(b.start)===start*1000&&Date.parse(b.end)===stop*1000;
        if(full&&km!=null&&d.km!=null&&Math.abs(km-d.km)>1)notes.push('Расхождение с ПЛ');
        return {number:b.number,km,start:b.start,end:b.end,full,comparison:comparison.get(b)};
      });
      if(!suspect(d)&&!recovery&&!notes.length&&!pl.length)continue;
      if(locked.get(d.day,d.day))notes.push('Период закрыт');
      else if(!owner.get({vehicle:id,day:d.day,start,stop}))notes.push('Нет однозначной действующей привязки или ТС выведено');
      rows.push({plate:v.plate,day:d.day,km:d.km,quality:d.quality,source:d.source,reason:d.reason,
        repair,pl,notes,attempts:recovery?.attempts||0,checked:recovery?.checked,result:recovery?.reason});
    }
  }
  return {from,to:report.to,rows};
}
