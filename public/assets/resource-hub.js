import {mileageJournal} from './mileage-journal.js';
import {freshnessHtml} from './pl-controls.js';
import {api,escapeHtml as e,renderInto,toast} from './api.js';
import {upload,registry} from './pl.js';

function ensureStyles(){
  if(document.querySelector('link[data-resource-hub]'))return;
  const css=document.createElement('link');
  css.dataset.resourceHub='';
  css.rel='stylesheet';
  css.href=new URL('./resource-hub.css',import.meta.url);
  document.head.append(css);
}

if(typeof document!=='undefined')ensureStyles();
const day=86400000;
const date=t=>new Date(Date.parse(t)+10800000).toISOString().slice(0,16);
const stamp=t=>date(t).replace('T',' ');
const plus=(d,n)=>new Date(Date.parse(d)+n*day).toISOString().slice(0,10);
const key=s=>String(s||'').toUpperCase().replace(/Ё/g,'Е').replace(/[ABCEHKMOPTXY]/g,c=>'АВСЕНКМОРТХУ'['ABCEHKMOPTXY'.indexOf(c)]).replace(/[\s.-]/g,'');
const match=(items,q)=>items.some(x=>key(x).includes(key(q)));
const names={work:'В рейсе',transfer:'Перегон',idle:'Без активного статуса',reserve:'В резерве',repair:'В ремонте',shift:'Пересменка',no_driver:'Без водителя',out:'Выведено из эксплуатации',base_visit:'Заезд на базу'};
const metrics=[
  ['ktg','КТГ','Техническая готовность','tech','fund','Исправные часы / фонд часов'],
  ['kvl','КВЛ','Выход на линию','line','tech','Часы с экипажем / исправные часы'],
  ['kip','КИП','Использование парка','work','line','Работа и перегон / часы с экипажем'],
  ['coverage','Обеспеченность водителями','По табелю · Я + РВ','present','techDays','Явки Я и РВ / исправные машино-сутки']
];
const btn=(a,t,cls='')=>`<button type="button" class="${cls}" data-act="${e(a)}">${t}</button>`;
const num=x=>x==null?'—':x.toLocaleString('ru-RU',{maximumFractionDigits:2});
const search=t=>`<input type="search" placeholder="${t}" aria-label="${t}">`;
const post=(path,body)=>api('/api/'+path,{method:'POST',body:JSON.stringify(body)});
const active=(a,d)=>a.starts_at.slice(0,10)<=d&&d<a.ends_at.slice(0,10);
function reasons(v){
  const parts=[...Map.groupBy(v.events,d=>d.kind)].map(([kind,rows])=>{
    const d={kind,starts_at:rows.map(r=>r.starts_at).sort()[0],ends_at:rows.map(r=>r.ends_at).sort().at(-1)};
    const a=stamp(d.starts_at),b=stamp(d.ends_at);
    const end=b.endsWith('00:00')?plus(b.slice(0,10),-1)+' включительно':b;
    return (names[d.kind]||d.kind)+' · '+a+' — '+end;
  });
  if(!parts.length||v.onLine)parts.unshift(names[v.kind]||v.kind);
  if(v.rest)parts.push('По графику отдых');
  if(!v.crew.length)parts.push('Водитель не назначен');
  for(const d of v.crew)if(d.absent_from&&d.absent_from<=v.today&&(!d.absent_to||v.today<=d.absent_to))
    parts.push(d.full_name+' отсутствует с '+d.absent_from+(d.absent_to?' по '+d.absent_to:''));
  if(v.crew.length&&v.has('no_driver'))parts.push('Проверьте назначение и статус');
  if(['work','transfer'].includes(v.kind)&&!v.docs.length)parts.push('Сверить с 1С');
  return parts.join(' · ');
}

export function renderHub(container,ctx,tools){
  ensureStyles();
  const {state}=ctx, user=state.data.user;
  const journal=!user.guest&&(user.role==='admin'||user.roles?.includes('admin')||user.access?.sets?.includes('drv_head'));
  const bills=state.resourceView==='bills';
  const canRead=!user.guest&&(user.role==='admin'||user.roles?.includes('admin')||user.access?.sets?.some(s=>['drv_acc','drv_head','drv_column','dir_head','admin'].includes(s)));
  const html=`<section class="rh" data-view="${state.resourceView}">
    <header><h2>Ресурс</h2>${btn('fleet','Справочник ТС')}${btn('drivers','Водители')}${btn('inventory','Инвентаризация ТС')}${journal?btn('mileageJournal','Журнал пробега'):''}</header>
    <nav>${[['overview','Обзор'],['schedule','График'],['gantt','Гант'],...(canRead?[['bills','Путевые листы']]:[]),['attendance','Контроль явки'],['sheet','Табель']].map(([k,t])=>btn(k,t,k===state.resourceView?'selected':'')).join('')}</nav>
    <div data-nak></div><article>Загружаем парк…</article><dialog aria-label="Работа с ресурсом"></dialog></section>`;
  if(!renderInto(container,html)&&container.querySelector('.rh')?.refresh){
    container.querySelector('.rh').refresh();
    return;
  }
  const root=container.querySelector('.rh'), $=s=>root.querySelector(s), box=$('article'), dialog=$('dialog');
  let pl,fleet,drivers,groups,dayNow,period,summary,seq=0,stack=[],editing=false;
  const find=id=>fleet.find(v=>v.id===id);
  const fields=v=>[v.plate,v.trailer_plate,...v.crew.map(d=>d.full_name),...v.docs.flatMap(d=>[d.driver,d.trailer,d.number])];
  const actions={...tools,fleet:ctx.openFleet,drivers:ctx.openDrivers,close:()=>dialog.close(),
    back:()=>{stack.pop();show()},load:()=>upload(ctx,()=>refresh(true)),register:()=>registry(registryContext,refresh),issues:()=>registry(registryContext,refresh,true)};
  if(journal)actions.mileageJournal=()=>push('Журнал пробега',mileageJournal);
  const registryContext={...ctx,openTruck:(id,tab='pair')=>{
    const v=find(id);
    if(!v)return;
    ctx.closeModal();
    card(v,tab);
  }};
  for(const view of ['overview','schedule','gantt','bills'])actions[view]=()=>{
    state.resourceView=view;
    ctx.rerenderMain();
  };
  root.onclick=async ev=>{
    const b=ev.target.closest('[data-act]');
    if(!b)return;
    try{await actions[b.dataset.act]?.()}catch(err){toast(err.message,'error')}
  };
  function show(){
    editing=false;
    const page=stack.at(-1);
    dialog.innerHTML=`<header>${stack.length>1?btn('back','← Назад'):''}<h3>${e(page.title)}</h3>${btn('close','Закрыть ×')}</header><section></section>`;
    page.draw(dialog.querySelector('section'),page);
    if(!dialog.open)dialog.showModal();
    dialog.scrollTop=page.scroll||0;
  }
  function push(title,draw){
    if(stack.length)stack.at(-1).scroll=dialog.scrollTop;
    stack.push({title,draw});
    show();
  }
  dialog.onclose=()=>{if(!dialog.open){stack=[];editing=false;tools.finish?.()}};
  async function reload(){
    await ctx.onReload();
    if(root.isConnected)await refresh(true);
    dialog.close();
  }
  async function refresh(force=false){
    if(!force&&(dialog.open||root.contains(document.activeElement)&&document.activeElement.matches('input,select')))return;
    const n=++seq;
    try{
      const [snap,data]=await Promise.all([api('/api/resource-snapshot'),canRead?api('/api/pl-1c?hub=1'):null]);
      if(!root.isConnected||n!==seq||(!force&&(dialog.open||root.contains(document.activeElement)&&document.activeElement.matches('input,select'))))return;
      pl=data;
      dayNow=date(snap.at).slice(0,10);
      drivers=(state.data.drivers||[]).filter(d=>d.status!=='fired');
      const assignments=(state.data.driverAssignments||[]).filter(a=>active(a,dayNow));
      const open=pl?.rows.filter(d=>!d.end)||[];
      fleet=snap.fleet;
      for(const v of fleet){
        v.today=dayNow;
        v.docs=open.filter(d=>d.vehicleId===v.id);
        const planned=assignments.filter(a=>a.vehicle_id===v.id);
        v.crew=drivers.filter(d=>planned.length?planned.some(a=>a.driver_id===d.id):
          d.vehicle_id===v.id&&!assignments.some(a=>a.driver_id===d.id));
        v.rest=!planned.length&&v.crew.some(d=>tools.shiftStateAt(d,dayNow)?.rest);
        v.onLine=['work','transfer'].includes(v.kind);
        v.has=k=>v.events.some(d=>d.kind===k);
        v.out=v.status==='out'||v.in_since>dayNow;
        v.duplicate=pl?.duplicates?.some(p=>p.keep===v.id);
        v.reason=reasons(v)+(v.duplicate?' · Прицеп закреплён за несколькими тягачами':'');
      }
      const live=fleet.filter(v=>!v.out);
      const ready=!!pl?.batches.some(b=>!b.undo&&b.files.some(f=>f.fresh&&!f.closed))||open.length>0;
      groups=[
        ['Действующие ТС',live,'#86bbff'],['На линии',live.filter(v=>['work','transfer'].includes(v.kind)),'#61d6c6'],
        ...['reserve','repair','shift','no_driver'].map((k,i)=>[names[k],live.filter(v=>v.has(k)),['#99baff','#ffbc67','#baa2fa','#fa9999'][i]]),
        ['Без открытого ПЛ',ready?live.filter(v=>!v.docs.length):null,'#93e4ce'],
        ['Вне действующего парка',fleet.filter(v=>v.out)],
        ['Сверка прицепов',fleet.filter(v=>v.duplicate||v.docs.some(d=>!d.trailer||key(d.trailer)!==key(v.trailer_plate)||d.issues.some(x=>/прицеп/i.test(x)))),'Сравнить сцепки и закрепить прицеп'],
        ['Назначения водителей',fleet.filter(v=>v.docs.some(d=>d.assignmentIssue)),'Сверить ПЛ с графиком и закреплением'],
        ['Ремонт с открытым ПЛ',fleet.filter(v=>v.has('repair')&&v.docs.length),'Для информации, закрытие ПЛ не обязательно'],
        ['Тягач вне справочника',open.filter(d=>!d.vehicleId),'Уточнить госномер в 1С']
      ];
      groups.forEach(([title,rows],i)=>actions['group'+i]=()=>list(title,rows,i));
      if(tools.focus){
        if(!dialog.open){
          const v=find(tools.focus.id);
          if(!v)throw Error('Тягач не найден');
          ctx.closeModal();
          card(v,tools.focus.tab);
        }
        return;
      }
      drawHome(snap.at,open);
    }catch(err){
      if(tools.focus){toast(err.message,'error');tools.finish();return}
      if(n===seq)box.textContent=err.message
    }
  }
  root.refresh=refresh;
  refresh();


  function drawHome(at,open){
    const batch=pl?.batches.find(b=>!b.undo&&b.files.some(f=>f.fresh));
    if(pl?.rights.review){
      $('[data-nak]').innerHTML=btn('issues','Рабочее место НАКа · Требуют проверки '+pl.count+' ПЛ →','nak-open');
    }
    const counts=pl?[open.length,pl.rows.length-open.length,pl.rows.length]:[];
    const docs=pl?`<div class="columns"><div class="tile"><header><h3>Что проверить</h3><small>По открытым ПЛ</small></header>
      ${groups.slice(8).map(([t,r,h],j)=>btn('group'+(j+8),`<strong>${r.length}</strong><span>${t}<small>${h}</small></span>›`,'row')).join('')}</div>
      <div class="tile docs"><header><h3>Путевые листы</h3>${btn('register','Реестр →')}</header>
      ${freshnessHtml(pl)}${batch?'<small>'+e([...new Set(batch.files.filter(f=>f.fresh).map(f=>f.name))].join(', '))+'</small>':''}
      <div class="numbers">${counts.map((c,i)=>btn('docs'+i,'<b>'+c+'</b><small>'+['Открытые','Закрытые','Всего ПЛ'][i]+'</small>')).join('')}</div>
      <progress value="${open.length}" max="${counts[2]||1}"></progress>
      ${pl.rights.review?'':btn('issues','Требуют проверки · '+pl.count+' ПЛ →','pl-queue')}
      ${pl.rights.upload?'<button id="plLoad" data-act="load" class="primary">Загрузить из 1С</button>':''}</div></div>`:'';
    box.innerHTML=`<header><div><h2>${bills?'Путевые листы':'Обзор парка'}</h2><small>${stamp(at)} МСК</small></div>
      ${search('Найти тягач, прицеп или водителя')}${btn('lookup','Найти')}</header>
      ${bills?'':`<div class="cards">${groups.slice(0,7).map(([t,r,color],i)=>btn('group'+i,`<i style="background:${color}"></i>${t}<b>${r?.length??'—'} <small>›</small></b>`,'tile')).join('')}</div>
      <div class="tile"><header><h3>Показатели за период</h3><small class="warn"></small>
      <select aria-label="Период"><option>Сегодня</option><option>Вчера</option><option>Прошлая неделя</option><option>С начала месяца</option><option>Свой период</option></select>
      <span hidden><input aria-label="С" type="date"> — <input aria-label="По" type="date">${btn('calc','Рассчитать')}</span></header>
      <div class="numbers kpi"></div></div>`}${docs}
      <header><span>В справочнике ${fleet.length} ТС ${btn('group7','Вне действующего парка · '+groups[7][1].length)}</span>
      <small>Состояния могут пересекаться. Открытый ПЛ не подтверждает движение.</small></header>`;
    const q=$('article input');
    actions.lookup=()=>list('Поиск по парку',fleet,0,q.value);
    q.onkeydown=ev=>{if(ev.key==='Enter')actions.lookup()};
    counts.forEach((_,i)=>actions['docs'+i]=()=>list(['Открытые','Закрытые','Все ПЛ'][i],pl.rows.filter(d=>i===2||!!d.end===!!i),11));
    if(bills)return;
    const sel=$('article select'),[a,b]=box.querySelectorAll('input[type=date]');
    const mon=plus(dayNow,-((new Date(dayNow).getUTCDay()+6)%7));
    const ranges=[[dayNow,dayNow],[plus(dayNow,-1),plus(dayNow,-1)],[plus(mon,-7),plus(mon,-1)],[dayNow.slice(0,8)+'01',dayNow]];
    sel.selectedIndex=state.rhRange?.index||0;
    a.max=b.max=dayNow;
    [a.value,b.value]=state.rhRange?.dates||ranges[0];
    const slot=$('.kpi');
    actions.calc=async()=>{
      const index=sel.selectedIndex;
      a.parentElement.hidden=index!==4;
      if(index!==4)[a.value,b.value]=ranges[index];
      const dates=[a.value,b.value];
      const token=period=dates.join(' — ');
      $('.warn').textContent=b.value===dayNow?'Текущий день ещё не завершён':'';
      slot.textContent='Расчёт…';
      try{
        const r=await api('/api/resource-coverage?from='+a.value+'&to='+b.value);
        if(period!==token||!slot.isConnected)return;
        state.rhRange={index,dates};
        summary=r;
        slot.innerHTML=metrics.map(([k,t,h,x,y,f])=>{
          const val=r[k]==null?'—':num(r[k]*100)+'%';
          actions[k]=()=>push(t,el=>el.innerHTML=`<p>${token}</p><p>${f}</p><h2>${num(summary[x])} / ${num(summary[y])} = ${val}</h2><p>${k==='coverage'?'Учитываются оба водителя в день пересменки. Показатель может превышать 100%.':'По сумме часов за период. Резерв и простой с экипажем входят в часы на линии.'}</p>`);
          return btn(k,t+' ›<b>'+val+'</b><small>'+h+'</small>');
        }).join('');
      }catch(err){slot.textContent=err.message}
    };
    sel.onchange=actions.calc;
    actions.calc();
  }

  function list(title,rows,i,q=''){
    push(title,(el,page)=>{
      if(!rows){el.textContent=pl?'Сначала загрузите открытые ПЛ из 1С':'Нет доступа к ПЛ';return}
      el.innerHTML=search('Номер, водитель, прицеп, статус')+(i===6?'<p>Возможные причины по данным планировщика. Отсутствие ПЛ не означает неявку.</p>':'')+'<div></div>';
      const input=el.querySelector('input'),out=el.querySelector('div');
      input.value=page.q??q;
      input.oninput=()=>{
        page.q=input.value;
        const docs=i===11;
        const filtered=rows.filter(v=>match(docs?[v.truck,v.driver,v.trailer,v.number]:[...fields(v),v.reason],page.q));
        out.innerHTML=filtered.map((v,j)=>{
          const truck=docs?find(v.vehicleId):v;
          const title=docs?'ПЛ '+v.number+' · '+v.truck:v.plate+' · '+(v.trailer_plate||'без прицепа');
          const line=docs?[v.driver,v.trailer,stamp(v.start),v.end?stamp(v.end):'Открыт',...v.issues].join(' · '):
            [...v.crew.map(c=>c.full_name),v.reason,...v.docs.map(d=>'ПЛ '+d.number+' · '+d.driver+' · '+(d.trailer||'—'))].join(' · ');
          actions['item'+j]=()=>truck?card(truck,i===8?'pair':i===9?'driver':'status'):actions.registerFromList();
          return btn('item'+j,'<span>'+e(title)+'<small>'+e(line)+'</small></span>›','row');
        }).join('')||'<p>Нет записей</p>';
      };
      actions.registerFromList=()=>{dialog.close();return actions.register()};
      input.oninput();
    });
  }

  // Фильтр остаётся в карточке. В запрос попадает только выбранная запись справочника.
  function picker(el,title,items,initial,change){
    el.innerHTML=`<label>${title}${search('Поиск · '+title)}</label><select aria-label="${title}"></select>`;
    const input=el.querySelector('input'),select=el.querySelector('select');
    select.onchange=()=>change(select.value);
    input.oninput=()=>{
      const options=items.filter(([,label])=>match([label],input.value));
      select.replaceChildren(new Option(options.length?'Выберите…':'Нет совпадений',''),...options.map(([id,label])=>new Option(label,id)));
      select.value=input.value?(options.length===1?options[0][0]:''):initial||'';
      if(select.selectedIndex<0)select.selectedIndex=0;
      select.onchange();
    };
    input.oninput();
  }
  function card(v,tab){
    push(v.plate,el=>{
      el.innerHTML=`<p>${e(v.reason)}</p><p>Водитель · ${e(v.crew.map(d=>d.full_name).join(', ')||'—')}<br>Прицеп · ${e(v.trailer_plate||'—')}</p>
        ${pl?v.docs.map(d=>`<p class="tile">ПЛ ${e(d.number)} от ${stamp(d.start)}<br>${e(d.driver)} · ${e(d.trailer||'без прицепа')}<small>${e(d.issues.join(' · '))}</small></p>`).join('')||'<p>Нет открытого ПЛ в реестре</p>':''}
        <nav>${[['status','Состояние'],['driver','Водитель'],['pair','Сцепка'],['comment','Комментарий']].map(([k,t])=>{
          actions[k]=()=>{tab=k;show()};
          return btn(k,t,k===tab?'selected':'');
        }).join('')}</nav><form><div class="edit"></div><p role="alert"></p></form>`;
      const form=el.querySelector('form'),edit=form.querySelector('.edit');
      form.onsubmit=ev=>ev.preventDefault();
      if(!pl?.rights.review||v.out){edit.textContent='Только просмотр';return}
      const note='<label>Комментарий<textarea name="note" maxlength="200"></textarea></label>';
      const dates=`<div class="dates"><label>С<input type="date" name="start" value="${dayNow}"></label><label>По включительно<input type="date" name="end" value="${dayNow}"></label></div>`;
      const value=k=>form.elements.namedItem(k)?.value.trim();
      function save(action,fn){
        actions[action]=async()=>{
          if(editing)return;
          const warn=form.querySelector('[role=alert]');
          warn.textContent='';
          editing=true;
          try{
            const payload=await fn();
            if(!payload)return;
            const [path,body]=payload;
            await post(path,{fromPl:true,vehicleId:v.id,note:value('note'),...body});
            await reload();
            toast('Изменения сохранены');
          }catch(err){warn.textContent=err.message}
          finally{editing=false}
        };
      }
      const range=()=>{
        if(!value('start')||!value('end')||value('end')<value('start'))throw Error('Проверьте даты');
        return {startsAt:value('start'),endsAt:plus(value('end'),1)};
      };
      const doc=v.docs.length===1?v.docs[0]:null;
      if(tab==='comment'){
        edit.innerHTML=note+btn('add','Сохранить комментарий','primary')+pl.comments.filter(c=>c.vehicle_id===v.id).map(c=>'<p>'+stamp(c.at)+' · '+e(c.note)+'</p>').join('');
        save('add',()=>['pl-1c',{action:'comment'}]);
      }else if(tab==='driver'){
        edit.innerHTML='<div></div>'+dates+note+btn('assign','Назначить на период','primary');
        let driverId;
        picker(edit.firstChild,'Водитель',drivers.map(d=>[d.id,d.full_name+' · '+(d.vehicle_plate||'без ТС')]),doc?.driverId,id=>driverId=id);
        save('assign',()=>{
          if(!driverId)throw Error('Выберите водителя');
          const r=range();
          const hit=(state.data.driverAssignments||[]).filter(a=>(a.driver_id===driverId||a.vehicle_id===v.id)&&a.starts_at<r.endsAt&&a.ends_at>r.startsAt);
          if(hit.length&&!confirm('Пересечение назначений. Периоды могут сократиться. Продолжить?\n'+hit.map(a=>a.driver_name+' · '+a.vehicle_plate+' '+a.starts_at+' — '+a.ends_at).join('\n')))return;
          return ['driver-assignments',{driverId,...r}];
        });
      }else if(tab==='status'){
        if(v.onLine){edit.textContent='Есть действующий рейс или перегон. Сначала сверьте рейс. Можно исправить назначение или оставить комментарий.';return}
        edit.innerHTML='<div></div><div></div>'+dates+note+btn('set','Добавить состояние','primary');
        for(const [i,d] of v.events.entries()){
          const item=state.data.dispositions?.find(a=>a.vehicle_id===v.id&&a.kind===d.kind&&a.starts_at===d.starts_at);
          if(!ctx.openDisposition||!item||!['repair','reserve','no_driver','shift','out'].includes(d.kind))continue;
          edit.insertAdjacentHTML('beforeend',btn('edit'+i,'Изменить срок или снять · '+e(names[d.kind])));
          actions['edit'+i]=()=>{dialog.close();ctx.openDisposition(item)};
        }
        let kind,purpose;
        const why=edit.children[1];
        picker(why,'Причина ремонта',['ТО','плановый ремонт','поломка на линии','ДТП','шины','документы','прочее'].map(t=>[t,t]),'',id=>purpose=id);
        picker(edit.firstChild,'Состояние',['repair','reserve','shift','no_driver'].map(k=>[k,names[k]]),'',id=>{
          kind=id;why.hidden=id!=='repair';
        });
        save('set',()=>{
          if(!kind)throw Error('Выберите состояние');
          const r=range();
          if(v.events.length&&!confirm('У ТС есть активные состояния. Добавить новый интервал?'))return;
          return ['dispositions',{kind,purpose,startsAt:r.startsAt+'T00:00:00+03:00',endsAt:r.endsAt+'T00:00:00+03:00'}];
        });
      }else{
        const plans=pl.duplicates?.filter(p=>p.steps.some(s=>s.id===v.id))||[];
        if(plans.length){
          const first=plans[0];
          edit.innerHTML='<section class="tile"><h3>'+e(first.plate)+' · несколько тягачей</h3>'+
            first.steps.map(s=>'<p>'+e(s.truck)+' · '+(s.docs.map(([n,t])=>'ПЛ '+e(n)+' · '+e(t||'без прицепа')).join(', ')||'нет открытого ПЛ')+'</p>').join('')+
            '</section><div class="keeper"></div><div class="preview"></div>'+
            '<label>Причина исправления<textarea name="note" maxlength="200" required></textarea></label><div class="apply"></div>';
          const preview=edit.querySelector('.preview'),apply=edit.querySelector('.apply');
          picker(edit.querySelector('.keeper'),'Оставить '+e(first.plate)+' за тягачом',
            plans.map(p=>[p.keep,p.truck]),'',id=>{
              const plan=plans.find(p=>p.keep===id);
              apply.replaceChildren();
              preview.replaceChildren();
              if(!plan)return;
              if(plan.blockers.length){
                preview.innerHTML='<p class="warn">'+plan.blockers.map(e).join('<br>')+'</p>';
                return;
              }
              const summary=plan.steps.map(s=>s.truck+' → '+(s.next||'без прицепа'));
              preview.innerHTML='<h3>После исправления</h3>'+summary.map(s=>'<p>'+e(s)+'</p>').join('');
              apply.innerHTML=btn('resolveDuplicate','Исправить закрепление','primary');
              save('resolveDuplicate',()=>{
                if(!value('note'))throw Error('Укажите причину исправления');
                if(!confirm('Сохранить сцепки?\n'+summary.join('\n')))return;
                return ['pl-1c',{action:'resolveDuplicate',token:plan.token,keep:plan.keep}];
              });
            });
          return;
        }
        edit.innerHTML='<div></div><div class="preview"></div>'+note;
        const preview=edit.children[1];
        // У держателя прицепа может не быть собственного ПЛ или доступной
        // карточки прицепа. Причина должна быть видна ещё до выбора номера.
        const linked=pl.chains.find(c=>c.steps.some(s=>s.vehicleId===v.id));
        if(linked?.blockers.length){
          const rows=linked.steps.map(step=>{
            const target=step.plate?'по ПЛ '+step.plate:'нет однозначного назначения по ПЛ';
            return '<li>'+e(step.truck)+' · сейчас '+e(step.old||'без прицепа')+' · '+e(target)+'</li>';
          });
          preview.insertAdjacentHTML('beforebegin','<section class="tile" data-blocked><h3>Что мешает перецепке</h3>'+
            '<ul>'+rows.join('')+'</ul><div class="warn">'+linked.blockers.map(e).join('<br>')+'</div>'+
            (linked.warnings.length?'<small>'+linked.warnings.map(e).join('<br>')+'</small>':'')+'</section>');
        }
        const choices=pl.trailers.filter(t=>!t.out&&!t.problem);
        picker(edit.firstChild,'Новый прицеп',choices.map(t=>[t.plate,t.plate+' · '+(find(t.holder)?.plate||'свободен')]),
          choices.find(t=>key(t.plate)===key(doc?.trailer))?.plate,plate=>{
          const t=choices.find(x=>x.plate===plate);
          if(v.trailer_plate&&!choices.some(c=>key(c.plate)===key(v.trailer_plate))){
            preview.textContent='У текущего прицепа отсутствует однозначная действующая карточка. Проверьте справочник.';return
          }
          if(!t||t.holder===v.id){
            preview.textContent=t?'Уже закреплён':doc?.trailer&&!choices.some(c=>key(c.plate)===key(doc.trailer))?
              'Прицеп из ПЛ не найден однозначно среди действующих. Проверьте справочник или выберите другой.':'Выберите прицеп из справочника';return
          }
          const holder=find(t.holder);
          const claims=pl.rows.filter(d=>!d.end&&d.vehicleId!==v.id&&key(d.trailer)===key(plate));
          if(claims.length){preview.textContent='Открытый ПЛ на этот прицеп у '+claims.map(d=>d.truck).join(', ')+'. Сверьте ПЛ или выберите другой прицеп.';return}
          const chain=linked?.steps.some(s=>s.vehicleId===v.id&&key(s.plate)===key(plate))?linked:null;
          const conflict=v.docs.some(d=>d.trailer&&key(d.trailer)!==key(plate));
          const old=v.trailer_plate||'без прицепа';
          preview.innerHTML=`<p>${e(v.plate)} · ${e(old)} → ${e(plate)}</p>${conflict?'<p class="warn">Выбор отличается от открытого ПЛ. Укажите причину.</p>':''}`;
          if(holder)preview.innerHTML+='<p>Сейчас закреплён за '+e(holder.plate)+'</p>';
          if(chain&&!chain.blockers.length){
            preview.innerHTML+='<h3>Связанные изменения</h3>'+chain.steps.map(s=>'<p>'+e(s.truck)+' · '+e(s.old||'—')+' → '+e(s.plate)+'</p>').join('')+
              '<p class="warn">'+e([...chain.blockers,...chain.warnings].join(' · '))+'</p>';
            preview.innerHTML+=btn('chain','Подтвердить все изменения · '+chain.steps.length,'primary');
            save('chain',()=>['pl-1c',{action:'chain',id:chain.id}]);
            if(holder)return;
          }
          function option(mode,text){
            preview.innerHTML+=btn(mode,text,'primary');
            save(mode,()=>{
              if((holder||conflict)&&!value('note'))throw Error('Укажите причину в комментарии');
              if(holder&&!confirm(text+'?'))return;
              return ['pl-1c',{action:'pair',plate,mode,revision:pl.revision,holderId:t.holder||null}];
            });
          }
          if(holder){
            const canSwap=v.trailer_plate&&holder.docs.every(d=>key(d.trailer)===key(old))&&
              !pl.rows.some(d=>!d.end&&key(d.trailer)===key(old)&&d.vehicleId!==holder.id);
            if(canSwap)option('swap','Обменять · '+e(holder.plate)+' получит '+e(old));
            else if(!holder.docs.length)option('take','Передать · '+e(holder.plate)+' останется без прицепа');
            else {preview.innerHTML+='<p>Проверьте ПЛ второго тягача или выберите другой прицеп.</p>';return}
            preview.innerHTML+='<small>Укажите причину передачи в комментарии</small>';
          }else {
            preview.innerHTML+='<small>Прицеп свободен.'+(v.trailer_plate?' Освободится '+e(old):'')+'</small>';
            option('attach','Закрепить прицеп за '+e(v.plate));
          }
        });
      }
    });
  }
}


// На АРМ и в графике используется та же карточка ТС, без смены вкладки.
export async function openPlTruck(context,id,tab,refresh){
  const {shiftStateAt}=await import('./resource.js');
  const host=document.createElement('div');
  host.className='pl-drawer-host';
  document.body.append(host);
  const finish=()=>{host.remove();refresh().catch(err=>toast(err.message,'error'))};
  renderHub(host,context,{focus:{id,tab},shiftStateAt,finish});
}
