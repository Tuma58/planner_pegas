import {hasPermission} from './permissions.mjs';

const months=['январ','феврал','март','апрел','ма[йяе]','июн','июл','август','сентябр','октябр','ноябр','декабр'];
const monthPattern=new RegExp(months.map(x=>'('+x+'[а-я]*)').join('|'),'giu');
const days=(date,offset)=>new Date(Date.parse(date+'T00:00:00Z')+offset*86400000).toISOString().slice(0,10);
const monthStart=(year,month)=>new Date(Date.UTC(year,month,1)).toISOString().slice(0,10);

export function staffShiftIntent(question){
  if (/^(?:отправь|напиши|передай|создай|поставь|спроси|как\s)|пересмен|зарплат|оплат|стоимост|ставк|преми|рубл|водител|экипаж/iu.test(question)) return false;
  return /смен[а-я]*|выход[а-я]*\s+на\s+работу/iu.test(question) && /сколько|количеств|отработ|число|выходил|явк|табель|план.факт/iu.test(question);
}

export function calendarPeriod(q,today){
  const year=Number(today.slice(0,4)),month=Number(today.slice(5,7))-1;
  const matches=[...q.matchAll(monthPattern)];
  if(matches.length>1 || /\d[./-]\d|(?:с|по|до)\s+\d{1,2}(?!\d)|\d{1,2}\s+(?:дн|недел)|квартал|позапрош|следующ/iu.test(q)) return null;
  if(matches.length){
    const index=matches[0].slice(1).findIndex(Boolean);
    const y=Number(q.match(/(?:19|20)\d{2}/u)?.[0] || (index>month?year-1:year));
    return [monthStart(y,index),monthStart(y,index+1)];
  }
  if(/месяц/iu.test(q) && /прошл|предыдущ|этот|этом|текущ/iu.test(q)){
    const m=month-Number(/прошл|предыдущ/iu.test(q));
    return [monthStart(year,m),monthStart(year,m+1)];
  }
  if(/вчера|сегодня/iu.test(q)){
    const start=days(today,/вчера/iu.test(q)?-1:0);
    return [start,days(start,1)];
  }
  return null;
}

const tokens=s=>(s.toLowerCase().replaceAll('ё','е').match(/[а-я-]+/gu)||[]).map(w=>w.replace(/(?:ом|ем)$/u,'').replace(/[аяеиуюй]$/u,''));
export function staffShiftAnswer(db,user,q,now=Date.now()){
  if(!hasPermission(user,'reports:read')) return {status:'denied',text:'Для просмотра смен сотрудников нужен доступ к отчётам.'};
  const today=new Date(now+10800000).toISOString().slice(0,10);
  const dates=calendarPeriod(q,today);
  const clarify=text=>({status:'clarify',direct:true,text});
  if(!dates) return clarify('Укажите один месяц и год, например «ноябрь 2026».');
  const terms=new Set(tokens(q));
  const staff=db.prepare("SELECT id,full_name FROM users WHERE deleted_at IS NULL AND trim(full_name)<>''").all();
  const ranked=staff.map(p=>({p,n:tokens(p.full_name).filter(t=>t.length>1&&terms.has(t)).length})).filter(x=>x.n);
  const max=Math.max(0,...ranked.map(x=>x.n));
  const candidates=ranked.filter(x=>x.n===max);
  const person=candidates.length===1?candidates[0].p:!max && /(?:^|\s)(?:я|мои|моих|меня)(?=\s|[?.!]|$)/iu.test(q)?user:null;
  if(!person) return clarify(candidates.length?'Уточните полное имя сотрудника: '+candidates.map(x=>x.p.full_name).join(', '):'Укажите имя и фамилию сотрудника.');
  const [from,requestedEnd]=dates;
  if(from>today) return {status:'answered',text:'Запрошенный период ещё не начался.'};
  const end=requestedEnd<days(today,1)?requestedEnd:days(today,1);
  const kind=/ночн/iu.test(q)?'night':/дневн/iu.test(q)?'day':'';
  // Same confirmation rule as the office staff report: one scheduled shift,
  // login on that date or, for an overnight shift, the following date.
  const logins=db.prepare("SELECT DISTINCT date(created_at) d FROM audit_log WHERE user_id=? AND action='login' AND created_at>=? AND created_at<date(?,'+1 day')").all(person.id,from,end);
  const seen=new Set(logins.map(r=>r.d));
  const shifts=db.prepare("SELECT day,kind FROM staff_shifts WHERE user_id=? AND day>=? AND day<? AND kind IN ('day','night')").all(person.id,from,end);
  const selected=shifts.filter(r=>!kind||r.kind===kind);
  const confirmed=selected.filter(s=>seen.has(s.day)||(s.kind==='night'&&seen.has(days(s.day,1)))).length;
  const fmt=d=>d.split('-').reverse().join('.');
  const lead=person.full_name+', '+fmt(from)+' — '+fmt(days(end,-1))+'. ';
  const label=kind==='night'?'ночных смен':kind==='day'?'дневных смен':'смен';
  return {status:'answered',text:lead+(shifts.length?'По графику '+label+': '+selected.length+'. Подтверждено входом: '+confirmed+'.':
    'График смен за период не заполнен. Определить число отработанных смен нельзя.')+
    ' Дней с входом в Планер: '+logins.filter(r=>r.d<end).length+'.'+(!shifts.length?' Сверьте график с ответственным за смены.':confirmed<selected.length?' Сверьте смены без отметки входа с ответственным за табель.':''),source:'Отчёт «Смены офиса» · график и журнал входов'};
}
