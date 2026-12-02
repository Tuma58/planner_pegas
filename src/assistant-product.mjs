import {processSummaryIntent} from './assistant-analysis.mjs';
import {GUIDES} from '../public/assets/guide.js';
import {accessOf} from './access.mjs';
import {hasPermission} from './permissions.mjs';
import {agentContext} from './agent-api.mjs';
import {searchProductIndex} from './product-index.mjs';

export function productIntent(q){
  if(/в (?:коде|исходниках|репозитории)|по (?:коду|репозиторию)|схем[аеу] (?:бд|базы данных)/iu.test(q)) return 'code';
  if(/(?:какие|покажи|перечисли).*?(?:источники|разделы).*?(?:доступны|планера|могу читать)/iu.test(q)) return 'catalog';
  if(/(?:моя смена сегодня|моя рабочая сводка|сводка моего рабочего дня)/iu.test(q)) return 'workday';
  if(processSummaryIntent(q)) return 'processSummary';
  if(/(?:как|откуда) (?:в планере )?(?:устроен|счита|рассчитыва|определя|бер[её]тся|формируется|работает)|(?:найди|поищи) в инструкци/iu.test(q)) return 'guide';
  return null;
}

function guideViews(db,user){
  const access=accessOf(db,user);
  if(!access.legacy) return ['common','prografik','dashboard',...access.views,...(access.views.includes('field')?['bridge']:[])];
  if(hasPermission(user,'users:write')) return GUIDES.map(g=>g.id);
  const views=['common','prografik','dashboard'];
  if(hasPermission(user,'planner:read')) views.push('dispatcher','gantt','monitoring','incidents');
  if(hasPermission(user,'orders:write')) views.push('sales','routes','flows');
  if(hasPermission(user,'trips:write')) views.push('logist','routes','flows');
  if(hasPermission(user,'fleet:write')) views.push('resource','remzona');
  if(hasPermission(user,'reports:read')) views.push('boss','remzona','flows');
  if(hasPermission(user,'staff:write')) views.push('staff');
  return views;
}

export function productAnswer(db,user,q,intent){
  const reply=(text,source)=>({status:'answered',direct:true,text,source});
  if(intent==='processSummary') return {status:'analysis',analysis:true,direct:true,text:'Анализ доступных рабочих данных'};
  if(intent==='workday'){
    const {today,shift,open}=agentContext(db,user).data;
    const labels={day:'дневная',night:'ночная'};
    const lines=['Смена на '+today+' — '+(labels[shift?.kind]||'в графике не указана')+'.'];
    if(open.newOrders!==null) lines.push('Новых заявок: '+open.newOrders+'.');
    if(open.tripsRun!==null) lines.push('По парку сейчас в рейсе: '+open.tripsRun+', запланировано: '+open.tripsPlan+'.');
    return reply(lines.join('\n'),'График сотрудника · заявки и рейсы');
  }
  const views=guideViews(db,user);
  if(intent==='catalog'){
    return reply(GUIDES.filter(g=>views.includes(g.id)).map(g=>g.title).join(', '),'Разделы справки Планера для вашей роли');
  }
  const technical=intent==='code';
  if(technical && !hasPermission(user,'settings:write')) return {status:'denied',direct:true,text:'Поиск по техническим материалам доступен администратору.'};
  const result=searchProductIndex(q,{technical,views});
  const source=(technical?'Репозиторий':'Инструкция сотрудников')+' · '+(result.section?result.section+' · ':'')+result.version;
  return reply(result.found || 'В доступных материалах этой версии подходящий источник не найден.',source);
}
