// Сначала ремонт и вывод из эксплуатации, затем работа, затем причины простоя.
// Пересечения сохраняются отдельно, каждая миллисекунда входит в фонд один раз.
const priority=['repair','out','work','transfer','noDriver','shift','reserve','idle'];
export const emptyHours = () => Object.fromEntries(priority.map(key => [key, 0]));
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
  const hours=emptyHours();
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
  // Суммируем непересекающиеся часы снизу вверх, чтобы исключить
  // остаток от вычитания при полностью недоступном парке.
  const work = h.work + h.transfer;
  const line = work + h.idle + (h.reserve || 0);
  const tech = line + h.noDriver + h.shift;
  const fund = tech + h.repair + h.out;
  const ratio=(a,b)=>b>0?a/b:null;
  return {fund,tech,line,work,ktg:ratio(tech,fund),kvl:ratio(line,tech),kip:ratio(work,line),overall:ratio(work,fund)};
}

// Коэффициенты периода — отношения сумм часов, без усреднения процентов дней.
export function hourTotals(days) {
  const hours = emptyHours();
  for (const day of days) {
    for (const key of Object.keys(hours)) hours[key] += day[key];
  }
  return {hours, basis: ratios(hours)};
}

export function cascadePercent(basis) {
  const pct = value => value == null ? null : +(value * 100).toFixed(2);
  return {ktg: pct(basis.ktg), kvl: pct(basis.kvl), kip: pct(basis.kip), koef: pct(basis.overall)};
}
