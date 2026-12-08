const DAY=86400000, MSK=10800000;
const kinds=['loaded','feed','transfer','repair'];
export function balance(rows){
  const result={};
  for(const key of [...kinds,'unassigned','clippedLoaded','unconfirmedEmpty']){
    result[key]=rows.reduce((s,r)=>s+(r[key]??0),0);
  }
  return result;
}

// Окно одного плеча фиксировано. Сначала резервируем его долю по времени,
// затем переносим только превышение на дни этого плеча со свободным пробегом.
// Совпадающие плечи делят суточный лимит пропорционально, независимо от порядка.
export function allocateLegs(rows,legs){
  const days=new Map(rows.map(d=>[d.day,d]));
  for(const d of rows) Object.assign(d,{loaded:0,feed:0,transfer:0,repair:0,
    clippedLoaded:0,unconfirmedEmpty:0,allocations:[],unassigned:d.km});
  for(const leg of legs){
    const {start,end,km,kind,id}=leg;
    if(!(end>start && km>0 && Number.isFinite(km))) continue;
    const parts=[];
    const first=Math.floor((start+MSK)/DAY)*DAY-MSK;
    const complete=end-first<=92*DAY && first>=Date.parse(rows[0].day)-MSK &&
      end<=Date.parse(rows.at(-1).day)-MSK+DAY;
    for(let s=Math.max(first,Date.parse(rows[0].day)-MSK);s<Math.min(end,Date.parse(rows.at(-1).day)-MSK+DAY);s+=DAY){
      const d=days.get(new Date(s+MSK).toISOString().slice(0,10));
      if(!d) continue;
      const requested=km*(Math.min(s+DAY,end)-Math.max(s,start))/(end-start);
      const capacity=d.km??0;
      parts.push({d,requested,claim:Math.min(capacity,requested),capacity});
    }
    const excess=parts.reduce((s,p)=>s+p.requested-p.claim,0);
    const spare=parts.reduce((s,p)=>s+p.capacity-p.claim,0);
    for(const p of parts){
      const extra=complete && spare>0?(p.capacity-p.claim)*Math.min(1,excess/spare):0;
      p.d.allocations.push({id,kind,estimated:leg.estimated,claim:p.claim+extra,
        shortage:excess>0?(p.requested-p.claim)*(complete?Math.max(0,1-spare/excess):1):0});
    }
  }
  for(const d of rows){
    for(const kind of kinds){
      const parts=d.allocations.filter(p=>p.kind===kind);
      const total=parts.reduce((s,p)=>s+p.claim,0);
      d[kind]=Math.min(d.unassigned??0,total);
      if(d.unassigned!==null) d.unassigned-=d[kind];
      for(const p of parts){
        p.km=total?p.claim*d[kind]/total:0;
        p.shortage+=Math.max(0,p.claim-p.km);
        d[kind==='loaded'?'clippedLoaded':'unconfirmedEmpty']+=p.shortage;
      }
    }
    d.residual=d.km===null?null:d.km-d.loaded;
  }
}
