import {createHash} from 'node:crypto';
import {hasPermission} from './permissions.mjs';
import {activeVehicleForDriver} from './planner-service.mjs';
import {externalForecastPayload} from './assistant-external-forecast.mjs';
import {resolveAssistantQuery} from './assistant-queries.mjs';
import {scheduleAttendanceFor} from './schedule.mjs';
import {nearestCity} from './assistant-location.mjs';

const operations={
  fleet:'Состояние парка и распределение рейсов по статусам',
  assignment:'Задания, поручения, занятость или следующее действие',
  route:'Рейс, маршрут, направление, погрузка или выгрузка',
  location:'Местоположение и свежесть GPS',
  forecast:'Проверить прогноз прибытия, успевает ли машина, риски опоздания',
  shift:'Пересменка и график машины'
};
const topics={fleet:/парк|сколько.*(?:машин|рейсов|тягачей)|сводк.*рейс/iu,assignment:/задани|задач|поручен|занят|дела[ею]т|что дальше|работает/iu,
  forecast:/успе|опозд|прогноз|транзит/iu,route:/рейс|маршрут|вез[её]т|куда|точк|грузк/iu, location:/где|местополож|координат/iu,shift:/пересмен|график/iu};
const tools={
  fleet:'Прочитать количество машин, активных и запланированных рейсов по Планеру.',
  subject:'Найти названного водителя или машину. При нескольких совпадениях запросить уточнение у сотрудника.',
  vehicle:'Узнать текущее закрепление водителя за машиной.',
  trips:'Получить активные и плановые рейсы выбранной машины.',
  stops:'Прочитать незавершённые точки всех найденных рейсов и плановое время.',
  tasks:'Узнать открытые поручения выбранному водителю, выданные автором вопроса.',
  position:'Узнать удалённость от ближайшего крупного города и время GPS.',
  forecast:'Рассчитать нормативное прибытие по всем точкам и проверить пропущенные отметки.',
  shift:'Узнать следующую пересменку в графике машины.'
};
const schemas=Object.entries(tools).map(([name,description])=>({type:'function',function:{name,description,
  parameters:{type:'object',properties:{},additionalProperties:false}}}));
const blocked=/зарплат|оклад|экономик|экономич|сумм|тариф|выручк|марж|ставк|оплат|стоимост|деньг|преми|финанс|₽/iu;
const words=text=>(text.toLowerCase().replaceAll('ё','е').match(/[а-я-]+/gu)||[]);
const stem=w=>w.replace(/(?:ого|ему|ову|еву|[аяуюеиый])$/u,m=>m==='ову'?'ов':m==='еву'?'ев':'');
const fingerprint=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const iso=v=>v && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
const display=v=>v ? new Date(v).toLocaleString('ru-RU',{timeZone:'Europe/Moscow'})+' МСК' : 'время не указано';

export function agentIntent(question) {
  if (blocked.test(question) || /^(создай|поставь|отправь|напиши|поручи|подготовь|как\s)/iu.test(question)) return [];
  return Object.keys(topics).filter(key=>topics[key].test(question));
}

// Names, numbers, addresses, task titles and the original question are local only.
export function agentSession(db,user,question,history=[]) {
  const intent=agentIntent(question);
  const canRead=()=>hasPermission(db.prepare("SELECT * FROM users WHERE id=? AND active=1 AND deleted_at IS NULL AND (coalesce(guest,0)=0 OR guest_until IS NULL OR guest_until>=date('now'))").get(user.id),'planner:read');
  if (!intent.length || !canRead()) return null;
  function match(text) {
    const tokens=words(text).map(stem);
    const drivers=db.prepare("SELECT id,full_name FROM drivers WHERE status<>'fired' ORDER BY full_name,id").all();
    const scored=drivers.map(d=>{
      const name=words(d.full_name).map(stem);
      const score=tokens.includes(name[0]) ? name.filter(w=>tokens.includes(w)).length : 0;
      return {d,score};
    }).filter(x=>x.score);
    if (!scored.length) {
      const employees=db.prepare("SELECT id,full_name FROM users WHERE active=1 AND deleted_at IS NULL AND id<>?").all(user.id);
      const ranked=employees.map(e=>({e,score:words(e.full_name||'').map(stem).filter(w=>w.length>2 && tokens.includes(w)).length})).filter(x=>x.score);
      if(ranked.length) return {employees:ranked.filter(x=>x.score===Math.max(...ranked.map(y=>y.score))).map(x=>x.e)};
    }
    if (scored.length) return {drivers:scored.filter(x=>x.score===Math.max(...scored.map(y=>y.score))).map(x=>x.d)};
    const plate=text.match(/(?:^|[^\p{L}\d])([а-яa-z]\d{3}[а-яa-z]{2}\d{2,3}|\d{3})(?![\p{L}\d])/iu)?.[1];
    if(plate) return {vehicles:db.prepare('SELECT id,plate FROM vehicles ORDER BY plate').all().filter(v=>plate.length===3?v.plate.match(/\d{3}/)?.[0]===plate:v.plate.toLowerCase()===plate.toLowerCase())};
    return null;
  }
  let subject=match(question);
  if (!subject && /(?:^|\s)(него|него же|неё|нее|он|она|ему|ей)(?:\s|[?!.]|$)/iu.test(question) && history.length) subject=match(history.at(-1));
  if (!subject && intent.includes('fleet')) subject={fleet:true};
  if (!subject) return null;
  const employees=subject.employees, people=subject.drivers || employees, matches=people || subject.vehicles || [];
  const lines=new Map(), outputs=new Map();
  let vehicle=null,trips=[];
  const put=(name,data,text)=>{outputs.set(name,data);lines.set(name,text);return data;};
  function read(name) {
    if (!canRead()) throw Error('access');
    if (!Object.hasOwn(tools,name)) return {error:'unknown_tool'};
    if (outputs.has(name)) return outputs.get(name);
    if (name==='fleet' && subject.fleet) {
      const counts=db.prepare(`SELECT (SELECT count(*) FROM vehicles) vehicles, count(*) FILTER (WHERE status='run') running,
        count(*) FILTER (WHERE status='plan') planned FROM trips WHERE status IN ('run','plan')`).get();
      return put(name,counts,'В справочнике '+counts.vehicles+' машин. В пути '+counts.running+' рейсов, запланировано '+counts.planned+'.');
    }
    if(subject.fleet) return {requires:'fleet'};
    if (name==='subject') return put(name,{type:employees?'employee':people?'driver':'vehicle',matches:matches.length},
      matches.length===1?(people?matches[0].full_name:matches[0].plate):'Уточните '+(people?'ФИО сотрудника':'полный госномер')+'. '+matches.map(x=>x.full_name||x.plate).join(', '));
    if (!outputs.has('subject') || matches.length!==1) return {requires:'subject'};
    if (name==='tasks' && people) {
      const personColumn=employees?'to_user_id':'to_driver_id';
      const rows=db.prepare(`SELECT title,status FROM arm_tasks WHERE from_user_id=? AND ${personColumn}=? AND status IN ('new','work') ORDER BY due_at,id`).all(user.id,people[0].id);
      return put(name,{open:rows.length},rows.length?'Выданные вами поручения: '+rows.map(r=>r.title).join('; '):'Открытых поручений от вас этому сотруднику нет.');
    }
    if(employees) return {error:'employee_has_no_vehicle_tool'};
    if(name==='vehicle') {
      vehicle=people?activeVehicleForDriver(db,people[0].id):{vehicleId:matches[0].id,plate:matches[0].plate};
      return put(name,{assigned:Boolean(vehicle.vehicleId)},vehicle.vehicleId?'Машина '+vehicle.plate+'.':'Машина сейчас не закреплена.');
    }
    if (!outputs.has('vehicle')) return {requires:'vehicle'};
    if (!vehicle.vehicleId) return {assigned:false};
    if (name==='trips') {
      trips=db.prepare("SELECT id,order_no,status FROM trips WHERE vehicle_id=? AND status IN ('run','plan') ORDER BY starts_at,id").all(vehicle.vehicleId);
      const transfer=db.prepare(`SELECT d.starts_at,a.name FROM vehicle_dispositions d LEFT JOIN addresses a ON a.id=d.address_id
        WHERE d.vehicle_id=? AND d.kind='transfer' AND d.arrived_at IS NULL ORDER BY d.starts_at LIMIT 1`).get(vehicle.vehicleId);
      const text=trips.length?'Рейсы: '+trips.map(r=>(r.order_no||r.id)+(r.status==='run'?' (в пути)':' (план)')).join(', ')+'.':'Активных и плановых рейсов нет.';
      return put(name,{trips:trips.map((r,i)=>({trip:i+1,status:r.status})),nextTransferAt:iso(transfer?.starts_at)},
        text+(transfer?' Порожний перегон: '+(transfer.name||'точка не указана')+', '+display(iso(transfer.starts_at))+'.':''));

    }
    if(name==='stops'){
      if(!outputs.has('trips')) return {requires:'trips'};
      const facts=[],details=[];
      for(const [i,t] of trips.entries()){
        const rows=db.prepare('SELECT kind,point,planned_arrival,actual_arrival FROM trip_stops WHERE trip_id=? AND actual_departure IS NULL ORDER BY seq').all(t.id);
        for(const s of rows){
          const at=iso(s.planned_arrival);
          facts.push({trip:i+1,kind:s.kind==='D'?'unloading':'loading',at,arrived:Boolean(s.actual_arrival)});
          details.push((t.order_no||t.id)+' · '+(s.kind==='D'?'Выгрузка':'Погрузка')+' — '+s.point+' · план '+display(at)+(s.actual_arrival?' · прибытие отмечено':' · прибытие не отмечено')+'.');
        }
      }
      return put(name,facts,details.join('\n') || 'Незавершённых точек нет.');
    }
    if(name==='forecast'){
      const reply=resolveAssistantQuery(db,user,'Успевает на выгрузку ТС '+vehicle.plate+'?');
      const payload=externalForecastPayload(reply);
      return put(name,payload?.stops || {state:'unavailable'},reply.text);
    }
    if(name==='position'){
      const p=db.prepare('SELECT latitude,longitude,fixed_at FROM vehicle_positions WHERE vehicle_id=?').get(vehicle.vehicleId);
      const city=p && nearestCity(p.latitude,p.longitude), at=iso(p?.fixed_at);
      return put(name,{km:city?.km??null,at},city?'До '+city.genitive+' примерно '+city.km+' км. Позиция на '+display(at)+'.':'Позиция отсутствует.');
    }
    if(name==='shift'){
      if(people){
        for(let i=0;i<90;i++){
          const day=new Date(Date.now()+10800000+i*86400000).toISOString().slice(0,10);
          if(['П','РП'].includes(scheduleAttendanceFor(db,people[0].full_name,day)?.plan))
            return put(name,{driverShift:day},'По графику водителя пересменка '+day.split('-').reverse().join('.')+'.');
        }
      }
      const s=db.prepare("SELECT starts_at FROM vehicle_dispositions WHERE vehicle_id=? AND kind='shift' AND datetime(ends_at)>CURRENT_TIMESTAMP ORDER BY starts_at LIMIT 1").get(vehicle.vehicleId);
      return put(name,{at:iso(s?.starts_at)},s?'Пересменка машины: '+display(iso(s.starts_at))+'.':'В графике машины пересменка не указана.');
    }
    return {error:'not_applicable'};
  }
  function complete(){
    if(subject.fleet){read('fleet');return;}
    read('subject');
    if(matches.length!==1) return;
    if(!employees) read('vehicle');
    if(intent.includes('assignment') && people) read('tasks');
    if(vehicle?.vehicleId) {
      if(intent.includes('assignment')||intent.includes('route')){read('trips');read('stops');}
      if(intent.includes('forecast')) read('forecast');
      if(intent.includes('location')) read('position');
      if(intent.includes('shift')) read('shift');
    }
  }
  const allowed=subject.fleet?['fleet']:['subject',...(!employees?['vehicle']:[]),
    ...(intent.includes('assignment') && people?['tasks']:[]),
    ...(!employees && (intent.includes('assignment') || intent.includes('route'))?['trips','stops']:[]),
    ...(!employees?intent.filter(k=>['location','forecast','shift'].includes(k)).map(k=>k==='location'?'position':k):[])];
  return {intent:intent.map(k=>operations[k]),allowed,read,complete,lines,outputs,canRead};
}

// Only validated interpretations can become user-visible conclusions.
function conclusions(facts){
  const choices={};
  const trips=facts.get('trips')?.trips || [];
  const running=trips.filter(t=>t.status==='run').length;
  if(running>1) choices.parallel='В Планере одновременно открыты несколько рейсов. Очерёдность заданий между ними требует подтверждения диспетчера.';
  else if(running===1) choices.active='За машиной числится один рейс в работе.';
  const stops=facts.get('stops') || [];
  if(stops.some(s=>s.arrived)) choices.arrival='По одной или нескольким точкам отмечено прибытие, но отметки убытия ещё нет.';
  if(stops.some(s=>!s.arrived && s.at && Date.parse(s.at)<Date.now())) choices.overdue='У одной или нескольких точек прошёл плановый срок без отметки прибытия. Фактическое прохождение нужно уточнить.';
  if(facts.has('tasks')) choices.tasks=facts.get('tasks').open?'Есть открытые поручения от вас.':'Открытых поручений от вас нет.';
  if(facts.has('vehicle') && !facts.get('vehicle').assigned) choices.unassigned='Закрепление машины за водителем отсутствует.';
  if(facts.has('position')) choices.location='Ориентир рассчитан по последней доступной позиции, если она зафиксирована.';
  if(facts.has('shift')) choices.shift='Проверен график пересменки.';
  if(facts.has('forecast')) choices.forecast='Прогноз зависит от актуальности GPS и отметок по точкам рейса.';
  if(!Object.keys(choices).length) choices.facts='Результат проверки приведён ниже.';
  return choices;
}

export async function runDeepSeekAgent(session,key,send=fetch,enabled=()=>true){
  const messages=[{role:'system',content:'Ты диспетчер Планера. Сам запроси факты только доступными функциями. Для задания водителя нужны субъект, закрепление, поручения, рейсы и точки всех рейсов. Для неоднозначного субъекта требуется уточнение. В финале дай краткий вывод по-русски без идентификаторов: имена, адреса и точные реквизиты Планер приложит сам. Различай план и факт.'},
    {role:'user',content:JSON.stringify({request:session.intent,asOf:new Date().toISOString()})}];
  const calls=[];
  let conclusion='',failure='';
  const signal=AbortSignal.timeout(50000);
  try {
    for(let round=0;round<8;round++){
      if(!enabled() || !session.canRead()) throw Error('disabled');
      const response=await send('https://api.deepseek.com/chat/completions',{method:'POST',redirect:'error',signal,
        headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
        body:JSON.stringify({model:'deepseek-flash',thinking:{type:'disabled'},temperature:0,max_tokens:450,messages,tools:schemas.filter(t=>session.allowed.includes(t.function.name))})});
      if(!response.ok) throw Error('provider');
      const message=(await response.json()).choices?.[0]?.message;
      if(!message) throw Error('format');
      if(!message.tool_calls?.length){
        const before=session.outputs.size;
        session.complete();
        if(before!==session.outputs.size){
          messages.push({role:'user',content:'Дополнительные проверенные факты: '+JSON.stringify(Object.fromEntries(session.outputs))});
          continue;
        }
        const supported=conclusions(session.outputs);
        if(!enabled() || !session.canRead()) throw Error('disabled');
        const ranking=await send('https://api.deepseek.com/chat/completions',{method:'POST',redirect:'error',signal,
          headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify({
            model:'deepseek-flash',thinking:{type:'disabled'},temperature:0,max_tokens:100,response_format:{type:'json_object'},
            messages:[{role:'system',content:'Выбери до трёх наиболее важных для ответа подтверждённых выводов. Верни JSON {"selected":["код"]}. При наличии конфликта рейсов или пропущенных отметок укажи их.'},
              {role:'user',content:JSON.stringify({request:session.intent,choices:supported})}]
          })});
        if(!ranking.ok) throw Error('provider');
        const selected=JSON.parse((await ranking.json()).choices[0].message.content).selected;
        if(!Array.isArray(selected) || !selected.length || selected.some(k=>!Object.hasOwn(supported,k))) throw Error('invalid_selection');
        conclusion=[...new Set(selected)].slice(0,3).map(k=>supported[k]).join(' ');
        break;
      }
      messages.push({role:'assistant',content:null,tool_calls:message.tool_calls});
      for(const call of message.tool_calls){
        const result=session.allowed.includes(call.function.name)?session.read(call.function.name):{error:'unavailable'};
        if(session.allowed.includes(call.function.name)) calls.push(call.function.name);
        messages.push({role:'tool',tool_call_id:call.id,content:JSON.stringify(result)});
      }
    }
    if(!conclusion) throw Error('incomplete');
  } catch { failure='Внешний анализ не завершён. Ниже факты Планера.'; }
  session.complete();
  return {conclusion:failure || conclusion,external:!failure,calls,steps:[...session.lines.keys()],fingerprint:fingerprint([...session.lines])};
}

export function renderAgentResult(session,result){
  if(!session || !session.canRead()) return {status:'denied',text:'Данные недоступны для текущих прав.'};
  for(const step of result.steps) session.read(step);
  const same=fingerprint([...session.lines])===result.fingerprint;
  if(session.outputs.has('subject') && session.outputs.get('subject').matches!==1)
    return {status:'answered',text:session.lines.get('subject'),source:'Справочник Планера',languageRead:true};
  return {status:'answered',text:[same?result.conclusion:'Данные Планера обновились. Актуальные факты:',...session.lines.values()].join('\n'),
    source:(same && result.external?'DeepSeek · ':'')+'Планер · '+result.steps.map(s=>({fleet:'парк и рейсы',subject:'справочник',vehicle:'закрепления',trips:'рейсы',stops:'точки рейса',tasks:'АРМ',position:'Pilot',forecast:'норматив транзита',shift:'график ТС'})[s]).join(', '),languageRead:true};
}
