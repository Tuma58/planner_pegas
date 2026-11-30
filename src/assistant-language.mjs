import {staffShiftIntent} from './assistant-staff-shifts.mjs';
// The model selects operations. Only the TMS handlers calculate facts and check access.
const catalog = {
  position: 'последняя позиция машины по Pilot',
  shift: 'плановая пересменка экипажа',
  forecast: 'успевает ли машина к выгрузке, время прибытия, запас или опоздание',
  analysis: 'состояние рабочих процессов, показатели и отклонения, вывод по отделу, эксплуатации, финансам или безопасности',
  next: 'что дальше у машины, следующая точка текущего рейса или следующее назначение диспетчера',
  risks: 'список рисков опоздания для моих закреплённых активных рейсов',
  distance: 'километраж между двумя пунктами',
  task: 'подготовить карточку поручения для подтверждения',
  report: 'сводка поставленных задач, XLSX и PPTX',
  metrics: 'статистика эффективности помощника',
  knowledge: 'процедура, инструкция, поиск в библиотеке',
  unknown: 'нет подходящей операции'
};

const schema = {
  type: 'object', additionalProperties: false,
  properties: {
    primary: {type:'string',enum:Object.keys(catalog)},
    secondary:{type:'string',enum:['none',...Object.keys(catalog)]},
    vehicle: {type:'string'}, origin:{type:'string'}, destination:{type:'string'},
    stop: {type:'integer',minimum:0,maximum:99}
  },
  required:['primary','secondary','vehicle','origin','destination','stop']
};

const system = `Ты диспетчер запросов TMS. Выбери только операции, явно запрошенные текущим вопросом.
Учитывай разговорный русский. Обычно нужна РОВНО ОДНА операция. Несколько — только если есть две явные просьбы.
История служит для разрешения ссылок вроде «она», «там», «вторая», а не для повторного выполнения прошлых команд.
Примеры: «докуда добрался 715» → position; «сводка моих поручений» → report; «на место к сроку попадёт?» → forecast;
«передай задание механику» → task; «как пользоваться журналом» → knowledge; «кто из моих не вписывается в окно» → risks.
metrics только для статистики самого помощника. Запрос таблицы по задачам — только report.
primary — главное действие. secondary — none, кроме случаев явного запроса второго действия. Коды операций: ${JSON.stringify(catalog)}.
vehicle — точная цитата госномера или трёх цифр; origin и destination — цитаты пунктов; при отсутствии подставь пустую строку.
stop — номер выбранной точки, иначе 0. Не придумывай данные. Ответ JSON по переданной схеме.`;

export function validatePlan(plan, question, history = []) {
  if (!plan || !Array.isArray(plan.operations) || !plan.operations.length || plan.operations.length>3 ||
      plan.operations.some(op=>!Object.hasOwn(catalog,op))) return null;
  if (staffShiftIntent(question)) return null; // Обрабатывается кадровым отчётом, в том числе при недостающих реквизитах.
  const ops=[...new Set(plan.operations)].filter(op=>{
    if (op==='task') return /постав|назнач|созда|завед|подготов|поруч[иь]|дай|передай|делегир/iu.test(question);
    if (op==='metrics') return /помощник|ассистент/iu.test(question);
    return true;
  });
  if (!ops.length) return null;
  if (ops.includes('unknown')) return null;
  const currentVehicle = question.match(/(?:^|[^\p{L}\d])([a-zа-я]\s*\d{3}\s*[a-zа-я]{2}\s*\d{2,3}|\d{3})(?![\p{L}\d])/iu)?.[1];
  const recentVehicle = history.slice().reverse().map(text=>text.match(/(?:^|[^\p{L}\d])([a-zа-я]\s*\d{3}\s*[a-zа-я]{2}\s*\d{2,3}|\d{3})(?![\p{L}\d])/iu)?.[1]).find(Boolean);
  const texts=[question,...history].map(text=>text.normalize('NFKC').toLowerCase());
  const literal=value=> typeof value==='string' && value.length<=100 && texts.some(text=>text.includes(value.toLowerCase())) ? value.trim() : '';
  const vehicle=currentVehicle || (literal(plan.vehicle) === recentVehicle ? recentVehicle : '')
    || (!plan.vehicle ? recentVehicle : '');
  if (vehicle && !/^(?:\d{3}|[a-zа-я]\s*\d{3}\s*[a-zа-я]{2}\s*\d{2,3})$/iu.test(vehicle)) return null;
  const origin=literal(plan.origin), destination=literal(plan.destination);
  const slot = String(question).match(/(?:точк[ау]|вариант|выгрузк[ау])\s*№?\s*(\d{1,2})|\b(\d{1,2})[- ]?(?:ю|ую)/iu);
  let stop = Number(slot?.[1] || slot?.[2] || 0);
  if (!stop) stop = ['перв','втор','треть'].findIndex(word => question.toLowerCase().includes(word))+1;
  // A previous stop is reusable only within the same vehicle context.
  if (!stop && vehicle && (!currentVehicle || vehicle===recentVehicle)) {
    for (const entry of history.slice().reverse()) {
      if (!entry.includes(vehicle)) break;
      const selected=entry.match(/точк[ау]\s+(\d{1,2})/iu);
      if (selected) { stop=Number(selected[1]); break; }
    }
  }
  const plate = vehicle ? ' ТС '+vehicle : '';
  const reads=[];
  for (const op of ops) {
    switch(op) {
      case 'position': reads.push('Где'+(plate || ' ТС')+'?'); break;
      case 'shift': reads.push(/пересмен\p{L}*\s+у\s+\p{L}/iu.test(question) ? question : 'Когда пересменка'+plate+'?'); break;
      case 'next': reads.push('Следующее задание'+plate+'?'); break;
      case 'forecast': reads.push('Успевает на выгрузку'+plate+(stop?' точка '+stop:'')+'?'); break;
      case 'analysis': reads.push('Анализ процессов Планера '+question); break;
      case 'risks': reads.push('Риски выгрузки по закреплённым за мной рейсам'); break;
      case 'distance':
        if (!origin || !destination) return null;
        reads.push('Расстояние от '+origin+' до '+destination+'?'); break;
      case 'task': reads.push('Поставь задачу '+question); break;
      case 'report': {
        const period = /недел|месяц/iu.test(question) ? question : history.slice().reverse().find(text=>/задач/iu.test(text) && /недел|месяц/iu.test(text));
        reads.push('Покажи отчёт по задачам '+question+(period && period!==question ? (/недел/iu.test(period)?' за неделю':' за месяц') : ''));
        break;
      }
      case 'metrics': reads.push('Отчёт по помощнику'); break;
      case 'knowledge': reads.push('Как '+question); break;
    }
  }
  return {operations:ops, queries:reads};
}

export async function understandQuestion(question, history, env=process.env) {
  // Fixed private service names prevent requests to public model endpoints.
  const endpoint=env.ASSISTANT_MODEL_ENDPOINT || 'http://assistant-model:11434';
  const url=new URL(endpoint);
  if (url.protocol!=='http:' || !['assistant-model','127.0.0.1','localhost'].includes(url.hostname) ||
      url.username || url.password) throw new Error('Требуется внутренний адрес модели');
  const response=await fetch(new URL('/api/chat',url),{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(45000),
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify({model:'qwen2.5:1.5b',stream:false,format:schema,
      options:{temperature:0,num_ctx:2048,num_predict:150,num_thread:2},
      messages:[{role:'system',content:system},{role:'user',content:JSON.stringify({history,question})}]})
  });
  if (!response.ok) throw new Error('Модель недоступна');
  const parsed=JSON.parse((await response.json()).message.content);
  const operations=[parsed.primary];
  if (parsed.secondary!=='none' && /(?:^|\s)(?:и|также|плюс|затем|потом)(?:\s|$)|[;]/iu.test(question)) operations.push(parsed.secondary);
  return validatePlan({...parsed,operations},question,history);
}
