import {internalIntent} from './assistant-internal.mjs';
import {evidenceIntent} from './assistant-evidence.mjs';
import {createHash} from 'node:crypto';
import {resolveAssistantQuery} from './assistant-queries.mjs';
import {validatePlan} from './assistant-language.mjs';
import {staffShiftIntent} from './assistant-staff-shifts.mjs';

const privateTopic=/зарплат|заработ|оклад|фот|эконом|сумм|тариф|выручк|марж|ставк|оплат|плат[её]ж|стои[тм]|деньг|преми|финанс|прибыл|убыт|расход|доход|цен[аыуе]|бюджет|рубл|себестоим|рентаб|₽|[$€]/iu;
// Only these literal dictionary terms (and constant placeholders) may leave the server.
// No free text, matched substrings, personal names, identifiers or numeric values.
const lexicon='где сейчас когда куда докуда доехал доехала добрался добралась находится местонахождение маякни какой какое какие сколько кто кому чьи мои моим мой меня нему него она он у по в на из до за от и ли там ему ей к во это этот этом прошлом предыдущем последняя следующий следующее дальше потом также второй вторую вовремя успевает успеем подоспеет опаздывает опоздать рискуем риск план плановую плановый фактически факт график рейс рейсам рейсов рейсе рейсы машина машины тс тягач борт водителя водитель экипаж сотрудник сотрудника логист диспетчер пересменка пересменку смена смен смену смены сменах отработал отработала отработано работал работала выходил выходила явка табель ночную ночных дневных раз дней неделю месяц месяце вчера сегодня январе феврале марте апреле мае июне июле августе сентябре октябре ноябре декабре погрузка выгрузка выгрузку точка точку расстояние далеко километров маршрут задания задание задачу задачи поручение поручения поручениям поручений поручениям отправь сообщение поручить поставь передай подготовь собери табличку таблицу отчёт отчет презентацию сводку процессы ситуацию проанализируй смотрим показатели работу эффективность помощника инструкция порядок как оформить какая температура прицепе датчик средняя режим выгрузили выгружен выгружаются завтра послезавтра каких городах отправили отправлено спроси написала письмо следующую погрузку погрузке выехать выезд крайний срок'.split(' ');
const vocabulary=new Set(lexicon);
export function safeShape(text){
  if(internalIntent(text) || privateTopic.test(text)) return null;
  const words=(text.toLowerCase().match(/[а-яёa-z]+|\d+/gu)||[]).slice(0,90);
  return words.map(w=>vocabulary.has(w)?w:'#').filter((w,i,a)=>w!=='#'||i===0||a[i-1]!=='#').join(' ');
}
export const routeNames=['position','shift','forecast','next','distance','risks','analysis','task','report','metrics','knowledge','staff_attendance','temperature','completion','regional','notification','loading','draft','unknown'];
const facets={subject:['employee','driver','vehicle','route','group','unknown'],period:['explicit','relative','current','unknown'],measure:['actual','planned','forecast','location','other']};
const fields={primary:routeNames,secondary:['none',...routeNames],...facets};
const schema={type:'object',additionalProperties:false,properties:Object.fromEntries(Object.entries(fields).map(([name,values])=>[name,{type:'string',enum:values}])),required:Object.keys(fields)};
const instruction='Разбери разрешённые слова запроса TMS. # означает скрытые реквизиты. Верни JSON полей primary,secondary,subject,period,measure. staff_attendance — число выходов офисного сотрудника, shift — пересменка машины или экипажа. position — текущее место или докуда доехала машина, в том числе «маякни докуда доехала #»; distance — километраж МЕЖДУ двумя названными пунктами. forecast — прибытие к сроку, next — следующее задание, risks — список рисков по нескольким рейсам, analysis — анализ процессов, report — сводка поручений, task — подготовка постановки задачи, knowledge — справочная инструкция, metrics — показатели самого помощника. Реквизиты привяжет Планер. Неизвестный источник: unknown. Для второго действия без явной просьбы: none. Допустимые значения: '+JSON.stringify(fields);
export async function classifyRoute(shape,context,{key,env=process.env,examples=[],send=fetch}={}){
  const messages=[{role:'system',content:instruction},{role:'user',content:JSON.stringify({examples,context,question:shape})}];
  let url,body,headers={'Content-Type':'application/json'};
  if(key){
    url='https://api.deepseek.com/chat/completions';headers.Authorization='Bearer '+key;
    body={model:'deepseek-flash',messages,temperature:0,max_tokens:160,thinking:{type:'disabled'},response_format:{type:'json_object'}};
  }else{
    url=new URL('/api/chat',env.ASSISTANT_MODEL_ENDPOINT || 'http://assistant-model:11434');
    if(url.protocol!=='http:' || !['localhost','127.0.0.1','assistant-model'].includes(url.hostname)) throw Error('Адрес локальной модели');
    body={model:'qwen2.5:1.5b',messages,stream:false,format:schema,options:{temperature:0,num_ctx:2048,num_thread:2,num_predict:160}};
  }
  const res=await send(url,{method:'POST',headers,body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(key?12000:45000)});
  if(!res.ok) throw Error('Модель недоступна');
  const payload=await res.json();
  const result=JSON.parse(key?payload.choices[0].message.content:payload.message.content);
  if(!Object.entries(fields).every(([k,vs])=>vs.includes(result[k]))) throw Error('Некорректный разбор');
  return Object.fromEntries(Object.keys(fields).map(k=>[k,result[k]]));
}
export function bindRoute(r,q,history){
  if(!r||r.primary==='unknown') return null;
  const intent=evidenceIntent(q);
  if(intent) return intent===r.primary && r.secondary==='none' ? {operations:[intent],queries:[q]} : null;
  if(['temperature','completion','regional','notification','loading','draft'].includes(r.primary)) return null;
  if(r.primary==='staff_attendance'){
    if(r.secondary!=='none' || !/смен|явк|табел|выход|рабочих дней/iu.test(q)) return null;
    return {operations:['staff_attendance'],queries:['Отчёт о сменах офиса '+q]};
  }
  if(r.secondary==='staff_attendance') return null;
  if(['position','next','shift','forecast','risks'].includes(r.primary) && /вчера|позавчера|прошл|недел[юея]|в (?:январ|феврал|март|апрел|мае|июн|июл|август|сентябр|октябр|ноябр|декабр)/iu.test(q)) return null;
  const operations=[r.primary,...(r.secondary==='none'?[]:[r.secondary])];
  const route=q.match(/от\s+(.+?)\s+до\s+(.+?)[?.!]*$/iu);
  return validatePlan({operations,origin:route?.[1],destination:route?.[2]},q,history);
}
// The reference label is determined by the operational handler and its actual source.
// Disagreement between two language models is never sufficient to create a teaching example.
export function referenceRoute(q,reply){
  const kind=evidenceIntent(q);
  const evidence={
    loading:['vehicle','forecast','Точки рейса · Pilot · норматив Планера'],temperature:['vehicle','actual','Pilot · датчики прицепа'],completion:['vehicle','actual','Фактические отметки точек рейса'],
    regional:['group','planned','Плановые точки выгрузки · справочник городов'],notification:['driver','actual','График водителей · отметки назначений']
  }[kind];
  if(evidence && reply.source===evidence[2] && reply.status==='answered') return {primary:kind,secondary:'none',subject:evidence[0],period:kind==='regional'?(/завтра|сегодня/iu.test(q)?'relative':'explicit'):'current',measure:evidence[1]};
  if(kind || reply.status!=='answered') return null;
  const src=reply.source||'';
  if(/\s(?:и|затем|также)\s/iu.test(q)) return null;
  let primary,subject,measure,period='current';
  if(staffShiftIntent(q) && src.startsWith('Отчёт «Смены офиса»')){
    primary='staff_attendance'; subject='employee';measure='actual';
    period=/сегодня|вчера|месяц/iu.test(q)?'relative':'explicit';
  }else if(src==='Pilot'){primary='position';subject='vehicle';measure='location';}
  else if(src.includes('норматив Планера') && /выгруз/iu.test(q)){primary='forecast';subject='vehicle';measure='forecast';}
  else if(src==='График ТС' || src.startsWith('График водителей')){primary='shift';subject=src.startsWith('График водителей')?'driver':'vehicle';measure='planned';}
  else if(src==='Справочник маршрутов'){primary='distance';subject='route';measure='other';}
  else return null;
  return {primary,secondary:'none',subject,period,measure};
}
export function recordShadow(db,user,id,question,direct){
  const shape=safeShape(question);
  if(!shape || shape==='#' || direct.status==='denied') return;
  const label=referenceRoute(question,direct);
  const holdout=createHash('sha256').update(shape).digest()[0]%3===0;
  db.prepare(`INSERT OR IGNORE INTO assistant_shadow(user_id,request_key,shape,reference,holdout) VALUES(?,?,?,?,?)`)
    .run(user.id,id,shape,label?JSON.stringify(label):null,+holdout);
}
export function eligibleRoutes(db){
  // Every distinct held-out wording must pass; repeated questions cannot inflate coverage.
  return db.prepare(`SELECT json_extract(reference,'$.primary') op FROM assistant_shadow WHERE reference IS NOT NULL AND result IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM assistant_feedback f WHERE f.user_id=assistant_shadow.user_id AND f.request_key=assistant_shadow.request_key)
    GROUP BY op HAVING NOT EXISTS(SELECT 1 FROM assistant_shadow bad WHERE bad.holdout=1 AND bad.matched=0 AND json_extract(bad.result,'$.primary')=json_extract(assistant_shadow.reference,'$.primary'))
      AND count(DISTINCT CASE WHEN holdout=0 THEN shape END)>=20
      AND count(DISTINCT CASE WHEN holdout=1 THEN shape END)>=10 AND min(CASE WHEN holdout=1 THEN matched ELSE 1 END)=1`).all().map(r=>r.op);
}
export function trainingExamples(db,shape){
  return db.prepare(`SELECT shape,reference FROM assistant_shadow WHERE holdout=0 AND reference IS NOT NULL AND matched=1 AND shape<>?
    AND NOT EXISTS (SELECT 1 FROM assistant_feedback f WHERE f.user_id=assistant_shadow.user_id AND f.request_key=assistant_shadow.request_key)
    GROUP BY shape HAVING count(DISTINCT reference)=1 ORDER BY max(rowid) DESC LIMIT 8`).all(shape).map(r=>({question:r.shape,route:JSON.parse(r.reference)}));
}
export function shadowWorker(db,classify=classifyRoute,env=process.env){
  let busy=false;
  return async function run(){
    if(busy) return;
    busy=true;
    try{
      for(;;){
        const row=db.prepare('SELECT * FROM assistant_shadow WHERE result IS NULL ORDER BY rowid LIMIT 1').get();
        if(!row) break;
        const examples=trainingExamples(db,row.shape);
        const previous=db.prepare(`SELECT q.question FROM assistant_inbox q JOIN assistant_inbox now
          ON now.user_id=q.user_id AND now.rowid>q.rowid WHERE now.user_id=? AND now.request_key=?
          AND datetime(q.created_at)>=datetime(now.created_at,'-30 minutes') ORDER BY q.rowid DESC LIMIT 4`).all(row.user_id,row.request_key)
          .reverse().map(r=>r.question);
        const context=previous.map(safeShape).filter(Boolean);
        let result;
        try {result=await classify(row.shape,context,{env,examples});}catch{result={error:'unavailable'};}
        const value=JSON.stringify(result);
        let matched=null;
        if(row.reference){
          matched=0;
          if(value===row.reference){
            const user=db.prepare('SELECT * FROM users WHERE id=? AND active=1 AND deleted_at IS NULL').get(row.user_id);
            const q=db.prepare('SELECT question FROM assistant_inbox WHERE user_id=? AND request_key=?').get(row.user_id,row.request_key);
            const original=db.prepare('SELECT original FROM assistant_language_jobs WHERE user_id=? AND request_key=?').get(row.user_id,row.request_key)?.original || q?.question;
            const plan=user && original && bindRoute(result,original,previous);
            if(plan?.queries.length===1){
              const now=Date.now();
              const actual=resolveAssistantQuery(db,user,original,now);
              const proposed=resolveAssistantQuery(db,user,plan.queries[0],now);
              matched=Number(actual.status==='answered' && proposed.status==='answered' && actual.text===proposed.text && actual.source===proposed.source);
            }
          }
        }
        db.prepare('UPDATE assistant_shadow SET result=?,matched=? WHERE user_id=? AND request_key=? AND result IS NULL')
          .run(value,matched,row.user_id,row.request_key);
      }
    }finally{busy=false;}
  };
}
