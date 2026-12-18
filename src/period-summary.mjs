import {periodAnalysis} from './assistant-analysis.mjs';
import {reportSnapshot,transitHours} from './planner-service.mjs';
import {mileageReport} from './mileage-report.mjs';
import {planNetForPeriod} from './money.mjs';
import {incidentsSummary} from './incidents.mjs';
import {expensesSummary} from './expenses.mjs';

const DAY=86400000;
const day=ms=>new Date(ms).toISOString().slice(0,10);
const shift=(d,n)=>day(Date.parse(d)+n*DAY);
const length=(a,b)=>(Date.parse(b)-Date.parse(a))/DAY+1;
const reject=message=>{throw Object.assign(new Error(message),{status:422});};
const divide=(a,b)=>Number.isFinite(a)&&b>0?a/b:null;
const percent=(a,b)=>divide(a*100,b);
const stamp=s=>s?Date.parse(/(Z|[+-]\d\d:\d\d)$/.test(s)?s:s.replace(' ','T')+'Z'):NaN;
const local=ms=>new Date(ms+10800000).toISOString().slice(0,16).replace('T',' ');
export const fmt=(n,d=2)=>Number.isFinite(n)?n.toLocaleString('ru-RU',{maximumFractionDigits:d}):'—';

function priorMonth(date,end) {
  const d=new Date(date);
  const last=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),0));
  const monthEnd=shift(date,1).endsWith('-01');
  if (!(end&&monthEnd)) last.setUTCDate(Math.min(last.getUTCDate(),d.getUTCDate()));
  return day(+last);
}

export function periodBounds(from,to,base,now=Date.now()) {
  const today=day(now+10800000);
  for (const d of [from,to]) if (!/^\d{4}-\d{2}-\d{2}$/.test(d)||!Number.isFinite(Date.parse(d))||shift(d,0)!==d)
    reject('Проверьте календарные даты');
  if (to<from || length(from,to)>92) reject('Выберите от 1 до 92 суток');
  if (from>=today) reject('Нет завершённых суток МСК. Выберите дату до '+today);
  const requestedTo=to;
  if (to>=today) to=shift(today,-1);
  const days=length(from,to);
  if(!['prev','month',null,undefined].includes(base)) reject('Неизвестная база сравнения');
  const month=base==='month';
  const prevFrom=month?priorMonth(from,false):shift(from,-days);
  const prevTo=month?priorMonth(to,from.endsWith('-01')):shift(from,-1);
  return {from,to,today,requestedTo,days,base:month?'month':'prev',prevFrom,prevTo};
}

export function operations(stops,km,calc) {
  const pick=stops.find(s=>s.kind==='P'),drop=stops.findLast(s=>s.kind==='D');
  function delay(s) {
    const ms=stamp(s?.actual_arrival)-stamp(s?.planned_arrival);
    return Number.isFinite(ms)?ms/60000:null;
  }
  const elapsed=(stamp(drop?.actual_arrival)-stamp(pick?.actual_departure))/3600000;
  const valid=elapsed>0 && km>0 && pick.seq<drop.seq && stops.length===2;
  const norm=valid?transitHours(km,calc,0):null;
  return {pickup:delay(pick),delivery:delay(drop),elapsed:valid?elapsed:null,norm,
    excess:norm>0?Math.max(0,elapsed-norm):null};
}

function costs(db,from,to,categories,rate) {
  const items=db.prepare('SELECT category_id,amount,vat,vehicle_id,driver_id,trip_id,supplier FROM expenses WHERE spent_on BETWEEN ? AND ?').all(from,to);
  const summary=expensesSummary(items,rate,categories);
  const direct=i=>categories.get(i.category_id)?.kind==='variable'||i.vehicle_id||i.driver_id||i.trip_id;
  const sum=rows=>rows.reduce((n,i)=>n+(i.vat?i.amount/(1+Math.max(0,rate)):i.amount),0);
  const exact=(rows,key)=>rows.map(r=>({...r,net:sum(items.filter(i=>key(i)===r.key))}));
  const articles=exact(summary.byCategory,i=>i.category_id).map(r=>({...r,name:categories.get(r.key)?.name||r.key}));
  return {count:summary.count,total:summary.total,totalNet:sum(items),direct:sum(items.filter(direct)),articles,
    byKind:exact(summary.byKind,i=>categories.get(i.category_id)?.kind||'variable'),
    byCfo:exact(summary.byCfo,i=>categories.get(i.category_id)?.cfo||'staff'),
    top:articles.slice(0,5),suppliers:summary.bySupplier.slice(0,3)};
}

function measure(db,from,to,ctx,details) {
  const end=shift(to,1),days=length(from,to);
  const m=mileageReport(db,from,end);
  const daily=m.daily.map(d=>({date:d.day,km:d.km,loaded:d.loaded,net:0,orders:0,
    missing:d.coverage['нет данных']||0,estimated:d.quality?.estimated?.days||0,quality:d.quality}));
  const stops=Map.groupBy(db.prepare(`SELECT s.trip_id,s.seq,s.kind,s.planned_arrival,s.actual_arrival,s.actual_departure
    FROM trips t JOIN trip_stops s ON t.id=s.trip_id WHERE t.status IN ('unloaded','done','paid')
    AND datetime(t.unloaded_at)>=datetime(?,'-3 hours') AND datetime(t.unloaded_at)<datetime(?,'-3 hours')
    ORDER BY s.trip_id,s.seq,s.id`).all(from,end),s=>s.trip_id);
  const trips=[],vehicles=[];
  const snap=reportSnapshot(db,from,end,{
    trip(t,net) {
      const unloaded=local(stamp(t.unloaded_at));
      const d=daily[length(from,unloaded.slice(0,10))-1];
      d.net+=net; d.orders++;
      trips.push({id:t.id,number:t.order_no||t.id,plate:t.plate,unloaded,net,status:t.status,...operations(stops.get(t.id)||[],t.distance_km,ctx.calc)});
    },
    vehicle(v,hours) { if (details) vehicles.push({plate:v.plate,hours}); }
  });
  const u=snap.utilization,h=u.hours;
  const count=fn=>trips.filter(fn).length;
  const net=snap.rawNetRevenue;
  const km=m.rawKm,loaded=m.rawLoaded;
  const plan=daily.every(d=>ctx.plans.some(p=>p.period_start.slice(0,7)===d.date.slice(0,7)&&p.target_net>0))
    ?planNetForPeriod(ctx.plans,from,end):null;
  const coverage=daily.reduce((s,d)=>s+d.missing,0);
  const quality={};
  for(const d of daily)for(const [kind,value] of Object.entries(d.quality||{})){
    const bucket=quality[kind]??={km:0,days:0};
    bucket.km+=value.km;bucket.days+=value.days;
  }
  const metrics={quality,days,orders:snap.trips,factNet:net,planNet:plan||null,planPct:plan?percent(net,plan):null,
    gap:plan?net-plan:null,planPerDay:plan?plan/days:null,factPerDay:net/days,
    avgCheck:divide(net,snap.trips),perTruckDay:divide(net,u.hourBasis.fund/24),
    fleet:u.vehicles,onLineAvg:u.onlineByDay.reduce((a,b)=>a+b,0)/days,
    onlineByDay:u.onlineByDay,hours:h,hourBasis:u.hourBasis,
    repairMd:h.repair/24,noDriverMd:h.noDriver/24,km,loaded,empty:km-loaded,
    loadedPct:percent(loaded,km),kmTarget:m.target,kmPerDayPerVehicle:divide(km,m.daily.reduce((s,d)=>s+Object.values(d.coverage).reduce((a,b)=>a+b,0),0)),
    movementBalance:m.balance,missing:coverage,estimated:daily.reduce((s,d)=>s+d.estimated,0),
    missingUnload:snap.missingUnloadCount,revenuePerKm:divide(net,km),
    lateFacts:count(t=>t.delivery!==null),lateUnload:count(t=>t.delivery>60),
    pickFacts:count(t=>t.pickup!==null),latePick:count(t=>t.pickup>60),
    transitFacts:count(t=>t.excess!==null),slow:count(t=>t.excess>0)};
  if(ctx.categories){
    const e=costs(db,from,to,ctx.categories,Number(ctx.calc.vatRate??0.22));
    metrics.expenses=e;
    if(e.count) Object.assign(metrics,{direct:e.direct,cost:e.totalNet,result:net-e.totalNet});
  }
  metrics.incidents=incidentsSummary(db,from+'T00:00:00+03:00',end+'T00:00:00+03:00');
  if(details){
    const byPlate=new Map(vehicles.map(v=>[v.plate,v]));
    for(const car of m.perVehicle){
      const v=byPlate.get(car.plate)??{plate:car.plate};
      if(!v.hours) vehicles.push(v);
      Object.assign(v,{km:car.rawKm,loaded:car.rawLoaded,unassigned:car.balance.unassigned,coverage:car.coverage});
    }
    const group=Map.groupBy(daily,d=>shift(d.date,-((new Date(d.date).getUTCDay()+6)%7)));
    const weeks=Array.from(group.values(),ds=>({date:ds[0].date+' — '+ds.at(-1).date,
      ...Object.fromEntries(['km','net','orders','loaded','missing','estimated'].map(k=>[k,ds.reduce((a,d)=>a+d[k],0)]))}));
    daily.forEach((d,i)=>d.online=u.onlineByDay[i]);
    Object.assign(metrics,{trips,vehicles,daily,weeks,
      series:{days:daily.map(d=>d.date),net:daily.map(d=>d.net),km:m.daily.map(d=>d.displayKm),online:u.onlineByDay}});
  }
  return metrics;
}

const departments={drv:'Эксплуатация',toir:'ТОиР',log:'Логистика',staff:'Штаб',variable:'Переменные',fixed:'Постоянные'};
export function rowsFor(r) {
  const rows=[];
  const add=(section,name,read,unit='₽',primary=false)=>{
    const value=read(r)??null,previous=read(r.prev)??null;
    const monetary=unit==='₽';
    const delta=value!==null&&previous!==null?value-previous:null;
    rows.push({section,name,value,unit,previous,delta,primary,
      rate:monetary?divide(value,r.km):null,prevRate:monetary?divide(previous,r.prev.km):null});
  };
  const money=(name,key,primary)=>add('Экономика',name,x=>x[key],'₽',primary);
  money('Выручка без НДС','factNet',true);
  money('План выручки','planNet',true);
  money('Отклонение от плана','gap');
  if (r.expenses) {
    money('Прямые по журналу','direct',true);
    money('Все затраты','cost',true);
    money('Результат по учтённому','result',true);
  }
  add('Экономика','Выполнение плана',x=>x.planPct,'%');
  add('Экономика','Выгруженные рейсы',x=>x.orders,'шт.',true);
  // Для средних величин делим на соответствующий средний пробег.
  for(const [name,key] of [['Средний чек','avgCheck'],['Выручка в сутки','factPerDay'],['На тягач в сутки','perTruckDay'],['План в сутки','planPerDay']]){
    money(name,key);
    const row=rows.at(-1),numerator=key==='planPerDay'?'planNet':'factNet';
    row.rate=row.value===null?null:divide(r[numerator],r.km);
    row.prevRate=row.previous===null?null:divide(r.prev[numerator],r.prev.km);
  }
  for(const [name,key] of [['Весь пробег','km'],['Гружёный','loaded'],['Порожний и остаток','empty'],['Подача','feed'],['Перегон','transfer'],['В ремонт','repair'],['Без привязки','unassigned']])
    add('Движение',name,x=>x[key]??x.movementBalance[key],'км',key==='km'||key==='unassigned');
  for(const [key,name] of Object.entries({measured:'Одометр',recovered:'Восстановлено Pilot',legacy:'Прежний кэш',estimated:'Расчётная оценка'}))
    add('Источники пробега',name,x=>x.quality?.[key]?.km??0,'км');
  add('Источники пробега','Нет данных',x=>x.missing,'маш.-сут');
  add('Движение','Доля гружёного',x=>x.loadedPct,'%');
  add('Движение','На ТС в сутки',x=>x.kmPerDayPerVehicle,'км');
  add('Движение','Цель на ТС в сутки',x=>x.kmTarget,'км');
  add('Парк','На линии в среднем',x=>x.onLineAvg,'ТС/сут');
  for(const [key,name] of Object.entries({ktg:'КТГ',kvl:'КВЛ',kip:'КИП',overall:'Общий коэффициент'}))
    add('Парк',name,x=>x.hourBasis[key]==null?null:100*x.hourBasis[key],'%');
  for(const [key,name] of Object.entries({work:'Рейс',transfer:'Перегон',repair:'Ремонт',noDriver:'Без водителя',shift:'Пересменка',reserve:'Резерв',idle:'Простой',out:'Вне работы'}))
    add('Парк',name,x=>x.hours[key]/24,'маш.-сут');
  for (const [label,late,facts] of [['Погрузка','latePick','pickFacts'],['Выгрузка','lateUnload','lateFacts'],['Транзит','slow','transitFacts']]){
    add('Операции',label+' в срок',x=>percent(x[facts]-x[late],x[facts]),'%');
    add('Операции',label+' · нарушений',x=>x[facts]?x[late]:null,'шт.');
    add('Операции',label+' · проверено',x=>x[facts],'шт.');
  }
  add('По отделам','Логистика · гружёный пробег',x=>x.loadedPct,'%');
  add('По отделам','ТОиР · ремонт в фонде',x=>percent(x.hours.repair,x.hourBasis.fund),'%');
  add('По отделам','Эксплуатация · без экипажа',x=>percent(x.hours.noDriver+x.hours.shift,x.hourBasis.fund),'%');
  add('По отделам','Диспетчеры · охват отметками выгрузки',x=>percent(x.lateFacts,x.orders),'%');
  add('Операции','Акты',x=>x.incidents.counts.act,'шт.');
  add('Операции','Возвраты',x=>x.incidents.counts.return,'шт.');
  if(r.expenses) for (const field of ['byKind','byCfo','articles']) {
    const items=new Map([...r.prev.expenses[field],...r.expenses[field]].map(a=>[a.key,a]));
    for(const [key,item] of items) add(field==='articles'?'Статьи':'Группы и ЦФО',item.name||departments[key]||key,
      x=>x.expenses.count?(x.expenses[field].find(a=>a.key===key)?.net??0):null);
  }
  return rows;
}

export function buildPeriod(db,{from,to,base,calc={},categories,now=Date.now()}){
  const range=periodBounds(from,to,base,now);
  const ctx={calc,categories,plans:db.prepare('SELECT period_start,target_net FROM revenue_plans').all()};
  const r={...range,...measure(db,range.from,range.to,ctx,true),
    prev:measure(db,range.prevFrom,range.prevTo,ctx,false),forecast:null};
  if(categories) r.prevExpenses=r.prev.expenses;
  const start=r.today.slice(0,7)+'-01';
  if(r.to>=start){
    const elapsed=length(start,r.today)-1;
    const end=day(Date.UTC(+start.slice(0,4),+start.slice(5,7),1));
    const daysLeft=length(r.today,end)-1;
    const monthPlan=planNetForPeriod(ctx.plans,start,end);
    const full=r.from===start&&r.to===shift(r.today,-1);
    const monthKm=full?r.km:mileageReport(db,start,r.today).rawKm;
    const donePast=full?r.factNet:reportSnapshot(db,start,r.today).rawNetRevenue;
    const forecast=donePast/elapsed*(daysLeft+elapsed);
    r.forecast={asOf:shift(r.today,-1),monthKm,kmPerDay:monthKm/elapsed,projectedKm:monthKm/elapsed*(daysLeft+elapsed),month:start.slice(0,7),monthPlan,forecast,daysLeft,donePast,
      gap:monthPlan?forecast-monthPlan:null,needPerDay:monthPlan?Math.max(0,monthPlan-donePast)/daysLeft:null};
  }
  r.rows=rowsFor(r);
  r.notes=periodAnalysis(r,fmt).map(f=>f.text);
  r.caption=[r.from+' — '+r.to+' · '+r.days+' сут МСК','База '+r.prevFrom+' — '+r.prevTo+' · '+r.prev.days+' сут'].join('   /   ');
  r.notice=r.requestedTo!==r.to?'Выбрано по '+r.requestedTo+'. Включены только завершённые сутки по '+r.to+'.':'';
  if(r.forecast){
    const f=r.forecast;
    const money=(n,k)=>fmt(n,0)+' ₽ ('+fmt(divide(n,k))+' ₽/км)';
    r.outlook='Прогноз '+f.month+' по темпу с начала месяца по '+f.asOf+' · '+money(f.forecast,f.projectedKm)+
      (f.monthPlan?' из '+money(f.monthPlan,f.projectedKm)+'. Нужно '+money(f.needPerDay,f.kmPerDay)+'/сут, осталось '+f.daysLeft+' дн.':' · план не задан');
  }
  r.methods=[
    '₽/км — на весь физический пробег. План на фактические км, прогноз на ожидаемые км месяца. Без НДС.',
    'Средние ставки рассчитаны на средний пробег той же единицы. Расчёт до округления. Прочерк — нет базы.',
    'Парк · КТГ = исправные часы / фонд, КВЛ = укомплектованные / исправные, КИП = работа / укомплектованные. Общий = работа / фонд.',
    'Опоздание — более 60 минут на первой погрузке или последней выгрузке. Транзит — от убытия до прибытия по прямым рейсам с двумя отметками, по текущей норме Планера.',
    'Выручка — по факту выгрузки. Пробег — движение внутри периода, включая переходящие рейсы. Без привязки входит в остаток.',
    'Показатели отделов описывают процессы. При отсутствии плана хотя бы на один месяц общий план не рассчитывается.',
    ...(categories?['Прямые — переменные или с привязкой к ТС, водителю либо рейсу, один раз. Результат — выручка минус весь журнал.']:[])
  ];
  r.text=[r.caption,r.notice,...r.rows.filter(a=>a.primary).map(a=>a.name+' · '+fmt(a.value)+' '+a.unit+(a.unit==='₽'?' · '+fmt(a.rate)+' ₽/км':'')),
    'КТГ / КВЛ / КИП / общий · '+['ktg','kvl','kip','overall'].map(k=>r.hourBasis[k]==null?'—':fmt(100*r.hourBasis[k],2)+'%').join(' / '),
    'Нарушения / проверено · погрузка '+r.latePick+'/'+r.pickFacts+', выгрузка '+r.lateUnload+'/'+r.lateFacts+', транзит '+r.slow+'/'+r.transitFacts,
    r.outlook,...r.notes].filter(Boolean).join('\n');
  return r;
}
