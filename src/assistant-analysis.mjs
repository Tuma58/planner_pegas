// Each path below goes through its regular authenticated GET handler.
// Only labelled facts are projected into the answer; source payloads stay internal.
const number=value=>Number(value).toLocaleString('ru-RU',{maximumFractionDigits:1});
const fact=(text,attention=false,next='')=>({text,attention,next});
const sources=[
  {name:'Контроль процессов', path:'/api/process-control', match:/процесс|ситуаци|отклонени|стык|состояни.*планер/iu,
    facts(data,query) {
      const tokens=query.toLowerCase().match(/[а-яё]{4,}/gu)||[];
      const specific=tokens.filter(word=>! /^(?:процесс|планер|проанализ|проанали|анализ|состояни|ситуаци|отклонени|сделай|вывод)/u.test(word));
      const selected=data.processes.filter(p=>specific.some(word=>p.title.toLowerCase().includes(word.slice(0,5))));
      const items=selected.length ? selected : data.processes;
      const bad=items.filter(p=>p.status==='bad');
      const blind=items.filter(p=>p.status==='none');
      const result=[fact('На '+data.day+' проверено процессов: '+items.length+'. С отклонением: '+bad.length+'. Без оценки: '+blind.length+'.',bad.length>0)];
      for (const p of bad.slice(0,4)) {
        const checks=p.checks.filter(c=>c.value!=null).slice(0,3).map(c=>c.label+' — '+c.value+' '+(c.unit||''));
        result.push(fact(p.title+'. '+checks.join(', '),true));
      }
      return result;
    }},
  {name:'Моё рабочее место',path:'/api/arm',match:/работ|смен|задач|эффективност|нагрузк/iu,
    facts(data) {
      const items=data.zones.analysis.filter(x=>x.kind==='metric' && x.value!=null);
      const overdue=[...data.zones.tasks,...data.given].filter(x=>x.kind==='task' && x.tone==='neg');
      return [fact('В рабочем месте просроченных открытых задач: '+overdue.length+'.',overdue.length>0,'Проверьте сроки просроченных поручений и запросите статус у исполнителей.'),
        ...items.map(x=>fact(x.label+' — '+number(x.value)+' '+(x.unit||'')+(x.norm!=null?' при нормативе '+number(x.norm):'')+'. '+(x.note||''),['neg','warn'].includes(x.tone)))];
    }},
  {name:'Пульс дня',path:'/api/tablo-pulse',match:/показател|динамик|норматив|общая картина/iu,
    facts:d=>d.quotes.filter(q=>q.value!=null && q.norm!=null).map(q=>fact(q.label+' на '+d.today+' — '+number(q.value)+' '+q.unit+', медиана предыдущих дней — '+number(q.norm)+'.',q.tone==='bad'))},
  {name:'Ресурс за день',path:'/api/reports/resource-day',match:/парк|ресурс|сцепк|экипаж/iu,
    facts:d=>[fact('На '+d.day+' в парке '+d.fleet+' ТС. '+d.order.filter(k=>d.counters[k]>0).map(k=>d.titles[k]+' — '+d.counters[k]).join(', ')+'.')]},
  {name:'Ремзона',path:'/api/repairs',match:/ремонт|ремзон|техготовност/iu,
    facts:d=>[fact('В очереди на ремонт: '+d.items.filter(r=>r.status==='queued').length+'. В работе: '+d.items.filter(r=>r.status==='in_progress').length+'. Открытые запросы на выпуск: '+d.releaseRequests.filter(r=>r.status==='open').length+'.')]},
  {name:'Выпуск',path:'/api/release',match:/выпуск|техконтрол/iu,
    facts:({summary:s})=>[fact('В окне выпуска '+s.total+' ТС, опаздывают '+s.late+', в зоне риска '+s.risk+'.',s.late+s.risk>0,'Диспетчеру выпуска стоит проверить готовность машин с ближайшими сроками.')]},
  {name:'Безопасность движения',path:'/api/safety',match:/бдд|безопасност|дтп/iu,
    facts:d=>[fact('За '+d.from+' — '+d.to+' зарегистрировано ДТП: '+d.summary.dtp+'. Открытые события: '+d.summary.open+'. Требуют внимания сроки документов: '+d.summary.termsDue+'.',d.summary.open>0,'Проверьте открытые события БДД и назначенных ответственных.')]},
  {name:'Клиенты и расчёты',path:'/api/crm/summary',match:/клиент|долг|дебитор|договор/iu,
    facts:d=>[fact('На '+d.today+' клиентов с рейсами: '+d.coverage.withTrips+', с договором: '+d.coverage.withContract+'.'),...(d.totals?.overdueCount!=null?[fact('Просроченных оплат: '+d.totals.overdueCount+'.',d.totals.overdueCount>0,'Сверьте просроченные оплаты с ответственным за расчёты.')]:[])]},
  {name:'Центры финансовой ответственности',path:'/api/cfo',match:/финанс|затрат|расход|прибыл|цфо/iu,
    facts:d=>d.total?[fact('За '+d.from+' — '+d.to+' выручка '+number(d.total.revenue)+' ₽, затраты '+number(d.total.costs)+' ₽, результат '+number(d.total.profit)+' ₽.',d.total.profit<0)]:
      d.centers.filter(c=>Number.isFinite(c.net)).map(c=>fact(c.name+': затраты '+number(c.net)+' ₽ за '+d.from+' — '+d.to+'.'))},
  {name:'ФОТ водителей',path:'/api/payroll',match:/фот|зарплат|ведомост/iu,
    facts:d=>[fact('За '+d.from+' — '+d.to+' в ведомости '+d.totals.drivers+' водителей. К выплате '+number(d.totals.payable)+' ₽.')]},
  {name:'Движение персонала',path:'/api/turnover',match:/текучест|кадр|увольнен/iu,
    facts:d=>[fact('За '+d.from+' — '+d.to+' принято '+d.hired+', уволено '+d.fired+'.',d.fired>d.hired)]},
  {name:'Склад запчастей',path:'/api/parts/to-buy',match:/запчаст|склад|закуп/iu,
    facts:d=>[fact('На '+d.today+' требуется пополнение по '+d.items.length+' позициям склада.',d.items.length>0,'Сверьте потребность в запчастях с открытыми заказами поставщикам.')]}
];

// Для конкретной сводки выбираем только известные источники.
// Их обработчики GET повторно проверяют сессию и область сотрудника.
export function processSummaryIntent(question){
  return /(?:текущая сводка|оперативная сводка|сводка (?:сейчас|на сегодня)|что сейчас происходит)/iu.test(question)
    && sources.some(source=>source.match.test(question));
}

export async function processAnalysis(query,read,now=new Date()) {
  query=query.replace(/^Анализ процессов Планера\s*/iu,'');
  const selected=sources.filter(source=>source.match.test(query));
  const scope=selected.some(s=>s!==sources[0]) ? selected : sources;
  const facts=[],unavailable=[];
  let denied=0;
  // Keep the published order stable and bound the simultaneous load on the planner.
  for(let i=0;i<scope.length;i+=3){
    const batch=scope.slice(i,i+3);
    const results=await Promise.allSettled(batch.map(async source=>{
      const {status,data}=await read(source.path);
      return {status,items:status===200?source.facts(data,query):[]};
    }));
    results.forEach((result,index)=>{
      const source=batch[index];
      if(result.status==='rejected'){unavailable.push(source.name);return;}
      const {status,items}=result.value;
      if(status===401 || status===403){denied++;return;}
      if(status!==200){unavailable.push(source.name);return;}
      facts.push(...items.map(item=>({...item,source:source.name})));
    });
  }
  if (!facts.length && denied===scope.length) return {status:'denied',text:'Для этого анализа требуется доступ к выбранным экранам.'};
  if (!facts.length) return {status:'missing',text:'Недостаточно доступных показателей для вывода.'};
  const priority=facts.filter(f=>f.attention);
  const lead=priority[0] || facts[0];
  const next=priority.find(f=>f.next);
  const rest=facts.filter(f=>f!==lead);
  return {status:'answered',text:'Вывод. '+lead.text+' ('+lead.source+')'+
    (rest.length?'\n\n'+rest.map(f=>f.source+' · '+f.text).join('\n'):'')+
    (next?'\nСледующий шаг ('+next.source+'). '+next.next:'')+
    (unavailable.length?'\nНе удалось прочитать: '+unavailable.join(', ')+'.':''),
    source:'Срез Планера на '+now.toLocaleString('ru-RU',{timeZone:'Europe/Moscow'})+' МСК'};
}

// Детерминированная аналитика внутри Планера. Слагаемые в сумме дают изменение выручки.
export function periodAnalysis(r,fmt){
  const divide=(value,km)=>km>0?value/km:null;
  const notes=[],p=r.prev;
  if(r.missing||p.missing||r.estimated||p.estimated) notes.push(
    `Покрытие · без данных ${r.missing} маш.-сут, оценка ${r.estimated}. В базе — ${p.missing} и ${p.estimated}. Сверить телематику до оценки ₽/км.`);
  if(!r.km) notes.push('Нет положительного пробега для расчёта ₽/км.');
  if(r.missingUnload) notes.push(`Диспетчеры · проверить ${r.missingUnload} завершённых рейсов без факта выгрузки. В выручку не вошли.`);
  if(r.days!==p.days) notes.push(`Разная длина периодов · ${r.days} и ${p.days} сут. Сравнивайте темп в сутки.`);
  if(r.km>0&&p.km>0){
    const volume=(r.km-p.km)*p.revenuePerKm,rate=r.km*(r.revenuePerKm-p.revenuePerKm);
    const signed=n=>(Math.round(n)>0?'+':'')+fmt(n,0);
    notes.push(`Выручка ${signed(r.factNet-p.factNet)} ₽ к базе. Вклад пробега ${signed(volume)} ₽, изменения ставки ${signed(rate)} ₽ (${fmt(r.revenuePerKm-p.revenuePerKm)} ₽/км).`);
    if(rate<0) notes.push('Логистика · сравнить долю гружёного пробега и тарифы по рейсам с базой.');
  }
  if(r.gap<0) notes.push(`До плана периода ${fmt(-r.gap,0)} ₽ (${fmt(divide(-r.gap,r.km))} ₽/км). Проверить объём подтверждённых выгрузок.`);
  if(r.slow||r.latePick||r.lateUnload) notes.push(`Диспетчеры · разобрать нарушения по этапам. Погрузка ${r.latePick}, транзит ${r.slow}, выгрузка ${r.lateUnload}.`);
  if(r.cost!=null && p.cost!=null && r.km>0 && p.km>0){
    const changes=r.rows.filter(a=>a.section==='Статьи'&&a.rate>a.prevRate).sort((a,b)=>(b.rate-b.prevRate)-(a.rate-a.prevRate));
    const top=changes[0];
    if(top)notes.push('Финансы · проверить статью «'+top.name+'». Максимальный рост затрат на '+fmt(top.rate-top.prevRate)+' ₽/км.');
  }
  const losses=[['repair','ТОиР · проверить сроки выпуска из ремонта'],['idle','Логистика · проверить ожидание заданий'],['noDriver','Эксплуатация · проверить укомплектованность']];
  const [key,label]=losses.sort((a,b)=>r.hours[b[0]]-r.hours[a[0]])[0];
  if(r.hours[key]>0)notes.push(label+` (${fmt(r.hours[key]/24)} маш.-сут).`);
  if(r.movementBalance.unassigned>0.5)notes.push('Эксплуатация · сверить движение без привязки с треками и перегонами.');
  const checks=notes.map(text=>fact(text,true));
  if(!checks.length) checks.push(fact('Нет достаточных данных для оценки изменения выручки.'));
  return checks;
}
