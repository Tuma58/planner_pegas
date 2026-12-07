// Сначала ремонт и вывод из эксплуатации, затем работа, затем причины простоя.
// Пересечения сохраняются отдельно, каждая миллисекунда входит в фонд один раз.
const priority=['repair','out','work','transfer','noDriver','shift','reserve','idle'];
const utc=value=>value?Date.parse(/(Z|[+-]\d\d:\d\d)$/.test(value)?value:value.replace(' ','T')+'Z'):NaN;
export function vehicleHours(trips,dispositions,start,end,now=Date.now()){
  const ranges=[];
  function add(kind,a,b){
    a=Math.max(start,a);b=Math.min(end,b);
    if(b>a) ranges.push({kind,a,b});
  }
  for(const t of trips){
    if(!['run','done','unloaded','paid'].includes(t.status)) continue;
    const begin=utc(t.on_line_at);
    add('work',Number.isFinite(begin)?begin:utc(t.starts_at),t.status==='run'?now:utc(t.unloaded_at));
  }
  for(const d of dispositions){
    const kind=d.kind==='no_driver'?'noDriver':d.kind;
    add(priority.includes(kind)?kind:'out',utc(d.starts_at),utc(d.ends_at));
  }
  const cuts=[...new Set([start,end,...ranges.flatMap(r=>[r.a,r.b])])].sort((a,b)=>a-b);
  const hours=Object.fromEntries(priority.map(k=>[k,0]));
  const intervals=[];
  for(let i=1;i<cuts.length;i++){
    const a=cuts[i-1],b=cuts[i];
    const active=ranges.filter(r=>r.a<b && r.b>a).map(r=>r.kind);
    const kind=priority.find(k=>active.includes(k))||'idle';
    hours[kind]+=(b-a)/3600000;
    intervals.push({from:new Date(a).toISOString(),to:new Date(b).toISOString(),kind,overlap:active.length>1?active:[]});
  }
  return {hours,intervals};
}
export function ratios(h){
  const fund=Object.values(h).reduce((a,b)=>a+b,0);
  const tech=fund-h.repair-h.out,line=tech-h.noDriver-h.shift,work=h.work+h.transfer;
  const ratio=(a,b)=>b>0?a/b:null;
  return {fund,tech,line,work,ktg:ratio(tech,fund),kvl:ratio(line,tech),kip:ratio(work,line),overall:ratio(work,fund)};
}
