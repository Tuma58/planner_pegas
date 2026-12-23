import {states,statusHtml,freshnessHtml,matchesText,decisionCard} from './pl-controls.js';
import {api,escapeHtml as e,toast} from './api.js';
import {readPlFile,columns,mapped} from './pl-excel.js';

const url='/api/pl-1c';
const post=body=>api(url,{method:'POST',body:JSON.stringify(body)});
const stamp=t=>t?new Date(Date.parse(t)+10800000).toISOString().slice(0,16).replace('T',' '):'—';
const guard=fn=>async()=>{try{await fn()}catch(err){toast(err.message,'error')}};
const button=(id,text)=>'<button class="button small ghost" type="button" id="'+id+'">'+e(text)+'</button>';
const actions='<div class="modal-actions"><button class="button" data-close>Закрыть</button></div>';
const attr=value=>e(value).replaceAll('"','&quot;');
function chainCards(plans,canApprove=false){
  if(!plans?.length)return '';
  const count=plans.filter(p=>!p.blockers.length).length;
  return '<section id="plChains"><h3>Цепочки перецепок · '+plans.length+'</h3>'+
    '<p>Готовы к подтверждению · '+count+'　Требуют проверки · '+(plans.length-count)+
    '. Эти сцепки не меняются при загрузке ПЛ.</p>'+
    plans.map(plan=>{
      const blocked=plan.blockers.length>0;
      const title=plan.steps.map(s=>s.truck).join(' → ');
      const editable=blocked&&canApprove;
      const rows=plan.steps.map(s=>{
        const cells=[s.truck,s.old||'Свободен',s.plate||'Нет данных',s.number||'—'].map(v=>'<td>'+e(v)+'</td>').join('');
        const edit=editable&&s.vehicleId?'<button type="button" class="button small ghost" data-chain-truck="'+attr(s.vehicleId)+'" aria-label="Изменить сцепку · '+attr(s.truck)+'">Изменить сцепку</button>':'';
        return '<tr>'+cells+(editable?'<td>'+edit+'</td>':'')+'</tr>';
      }).join('');
      return '<details style="border-left:4px solid '+(blocked?'#c98627':'#128478')+';padding:6px 12px;margin:10px 0">'+
        '<summary style="cursor:pointer"><b>'+e(title)+'</b> · '+(blocked?'Проверить':plan.cycle?'Взаимный обмен':'Готово')+'</summary>'+
        '<table class="bi-table"><thead><tr><th>Тягач</th><th>Сейчас</th><th>По 1С</th><th>ПЛ</th>'+(editable?'<th>Действие</th>':'')+'</tr></thead><tbody>'+rows+'</tbody></table>'+
        [...plan.blockers,...plan.warnings].map(t=>'<div>'+e(t)+'</div>').join('')+
        (!blocked&&canApprove?'<button type="button" class="button small" data-chain="'+plan.id+'">Подтвердить всю цепочку · '+plan.steps.length+' ТС</button>':'')+'</details>';
    }).join('')+'</section>';
}
function revisions(changes){
  const items=changes.filter(c=>c.old).map(({old,d})=>{
    const describe=r=>[r.driver,r.truck,r.trailer,stamp(r.start),stamp(r.end||r.plan)+(r.end?' факт':' план'),r.km0??'—',r.km1??'—'].join(' · ');
    return '<p><b>'+e(d.number)+'</b><br>Было · '+e(describe(old))+'<br>Станет · '+e(describe(d))+'</p>';
  });
  return items.length?'<details><summary>Что изменится в ранее загруженных ПЛ</summary>'+items.join('')+'</details>':'';
}
function table(rows,review=false,link=false){
  return '<div class="bi-scroll" style="max-height:52vh;overflow:auto"><table class="bi-table"><thead><tr>'+
    ['ПЛ','Водитель','Тягач','Прицеп','Выезд МСК','План','Факт','Км выезд / возврат','Проверка'].map(h=>'<th>'+h+'</th>').join('')+
    '</tr></thead><tbody>'+rows.map(d=>'<tr>'+[d.number,d.driver,d.truck,d.trailer,stamp(d.start),stamp(d.plan),d.end?stamp(d.end):'Открыт',
      (d.km0??'—')+' / '+(d.km1??'—')].map((v,i)=>'<td>'+(link&&!d.archived&&i===2&&d.vehicleId?'<button type="button" class="button small ghost" data-open-truck="'+e(d.vehicleId)+'">'+e(String(v))+'</button>':e(String(v)))+'</td>').join('')+
      '<td style="white-space:normal;min-width:180px">'+e(d.issues.join(' · '))+
      (d.continued?'Продолжение '+e(d.continued):'')+
      (d.reviewState?'<br>'+statusHtml(d)+'<br><button type="button" class="button small ghost" data-review="'+d.id+'">'+(review&&!d.archived?'Карточка и решение':'Карточка ПЛ')+'</button>':'')+
      '</td></tr>').join('')+'</tbody></table></div>';
}
export function upload(context,refresh){
  context.showModal('<h2>Загрузить ПЛ из 1С</h2><p>Общий файл · спидометр возвращения равен 0 у открытых ПЛ. Для раздельных отчётов выберите соответствующие поля ниже.</p>'+
    ['Общий файл','Открытые · план','Закрытые · факт'].map((title,i)=>'<label style="display:block;margin:10px 0">'+title+' <input type="file" data-file="'+i+'" accept=".xls,.xlsx"></label>').join('')+
    '<div id="plColumns"></div>'+button('plRead','Проверить файлы')+'<div id="plPreview"></div>'+actions,'wide');
  const box=document.querySelector('#plColumns'),out=document.querySelector('#plPreview');
  const inputs=[...box.parentElement.querySelectorAll('[data-file]')].filter(el=>el.type==='file');
  let generation=0;
  for(const field of inputs)field.onchange=()=>{generation++;box.innerHTML=out.innerHTML=''};
  document.querySelector('#plRead').onclick=guard(async()=>{
    const version=++generation;
    box.innerHTML=out.innerHTML='';
    const selected=inputs.filter(f=>f.files.length);
    if(!selected.length||selected.length>1&&inputs[0].files.length)throw Error('Выберите общий файл или раздельные отчёты');
    const files=await Promise.all(selected.map(async el=>{
      const file=await readPlFile(el.files[0]);
      return {...file,mixed:el.dataset.file==='0',closed:el.dataset.file==='2',idx:columns(file.rows)};
    }));
    if(version!==generation)return;
    box.innerHTML=files.map((f,i)=>'<p>'+e(f.name)+' '+['km0','km1'].map((key,j)=>
      '<label>Спидометр '+(j?'возвращения':'выезда')+' <select data-km="'+key+'" data-idx="'+i+'"><option value="-1">Нет</option>'+
      f.idx.names.map((name,k)=>'<option value="'+k+'" '+(f.idx.index[key]===k?'selected':'')+'>'+e(name)+'</option>').join('')+'</select></label>').join(' ')+'</p>').join('')+button('plCheck','Предпросмотр');
    box.onchange=()=>{generation++;out.innerHTML=''};
    box.querySelector('#plCheck').onclick=guard(async()=>{
      const v=++generation;
      out.innerHTML='';
      for(const s of box.querySelectorAll('select'))files[s.dataset.idx].idx.index[s.dataset.km]=Number(s.value);
      for(const f of files){
        const {km0,km1}=f.idx.index;
        if(f.mixed&&(km0<0||km1<0))throw Error('Для общего файла выберите оба столбца спидометра');
        if(km0>=0&&km0===km1)throw Error('Нужны разные столбцы спидометра');
      }
      const data=files.map(f=>mapped(f,f.idx));
      const x=await post({action:'preview',files:data});
      if(v!==generation)return;
      const revised=x.changes.filter(c=>c.old).length;
      out.innerHTML='<h3>'+x.files.map(f=>(f.closed?'Закрытые':'Открытые')+' · '+f.count+(f.fresh?'':' (повтор файла)')).join(' / ')+'</h3>'+
        '<p>Новые '+(x.changes.length-revised)+' · изменения '+revised+' · пропущено '+x.ignored.length+' · автоматические перецепки '+x.pairs.length+'</p>'+
        x.pairs.map(p=>'<div>'+e(x.rows.find(d=>d.vehicleId===p.vehicleId)?.truck||'')+' · '+e(p.old)+' → '+e(p.plate)+'</div>').join('')+
        chainCards(x.chains)+revisions(x.changes)+table(x.rows)+button('plApply','Применить');
      out.querySelector('#plApply').onclick=guard(async()=>{
        const btn=out.querySelector('#plApply');btn.disabled=true;
        try{await post({action:'apply',files:data,token:x.token});context.closeModal();toast('Загрузка зарегистрирована');await refresh();await context.onReload?.()}
        finally{btn.disabled=false}
      });
    });
  });
}
export async function registry(context,refresh,issues=false,previous=null){
  const truck=async(id,tab='pair')=>{
    if(context.openTruck)return context.openTruck(id,tab);
    const {openPlTruck}=await import('./resource-hub.js');
    return openPlTruck(context,id,tab,refresh);
  };
  const data=await api(url);
  context.showModal('<section id="plReviewCard" hidden></section><section id="plRegistry"><h2>'+(issues?'Расхождения · НАК':'Реестр ПЛ')+'</h2>'+
    '<p>Требуют проверки · '+data.count+' ПЛ. Каждый документ учитывается один раз.</p>'+
    (data.launch?'<p>Проверяем выезды с '+e(data.launch)+'. Более ранние ПЛ доступны в фильтре «До запуска» без обязательного разбора.</p>':'')+
    (issues?chainCards(data.chains,data.rights.review):'')+
    '<div id="plFilters"><input type="search" placeholder="Номер, ФИО, тягач, прицеп"> с <input type="date"> по <input type="date"> '+
    '<label><input type="checkbox"> Открытые</label> <select aria-label="Статус проверки"><option value="">Все статусы</option>'+Object.entries(states).filter(([k])=>k!=='change').map(([k,t])=>'<option value="'+k+'">'+t+'</option>').join('')+'</select> <a href="/api/pl-1c?excel=1">Весь реестр в Excel</a></div>'+
    '<div id="plRows"></div><details><summary>История загрузок и перецепок</summary>'+data.batches.map(b=>'<p>'+stamp(b.at)+' · '+e(b.author||b.actor)+' · '+
      b.files.map(f=>f.binding?e(f.name):f.chain?'Цепочка · '+f.steps.map(s=>e(s.truck)+' ('+e(s.old||'—')+' → '+e(s.plate)+')').join(', '):e(f.name)+(f.closed?' · закрытые':' · открытые')+' ('+f.count+')'+(f.fresh?'':' · повтор')).join(', ')+(b.undo?' · отменено':data.rights.undo&&b.id===data.batches.find(x=>!x.undo&&x.changed)?.id?button('plUndo',b.files[0]?.binding?'Отменить сопоставление':b.files[0]?.chain?'Отменить цепочку':'Отменить загрузку'):'')+'</p>').join('')+'</details></section>'+actions,'wide');
  const filter=document.querySelector('#plFilters'),out=document.querySelector('#plRows');
  for(const btn of document.querySelectorAll('#plChains [data-chain]'))btn.onclick=guard(async()=>{
    btn.disabled=true;
    try{
      await post({action:'chain',id:btn.dataset.chain});
      toast('Цепочка подтверждена. Сцепки обновлены');
      await context.onReload?.();
      await refresh();await registry(context,refresh,true,filters());
    }finally{btn.disabled=false}
  });
  const [q,a,b,open]=filter.querySelectorAll('input'),status=filter.querySelector('select');
  const panel=document.querySelector('#plReviewCard'),list=document.querySelector('#plRegistry');
  const filters=()=>({q:q.value,a:a.value,b:b.value,open:open.checked,status:status.value});
  q.value=previous?.q||'';a.value=previous?.a||'';b.value=previous?.b||'';
  open.checked=previous?.open||false;status.value=previous?.status??(issues?'pending':'');
  function draw(){
    const rows=data.rows.filter(d=>(!open.checked||!d.end)&&(!issues||d.reviewState)&&(!status.value||d.reviewState===status.value)&&
      (!a.value||stamp(d.until).slice(0,10)>=a.value)&&(!b.value||stamp(d.start).slice(0,10)<=b.value)&&matchesText(d,q.value));
    out.innerHTML='<p>Документов · '+rows.length+'</p>'+table(rows,data.rights.review,data.rights.review);
    for(const b of out.querySelectorAll('[data-open-truck]'))b.onclick=guard(()=>truck(b.dataset.openTruck));
    for(const button of out.querySelectorAll('[data-review]'))button.onclick=()=>{
      const d=rows.find(x=>x.id===button.dataset.review);
      panel.hidden=false;list.hidden=true;
      const back=()=>{panel.hidden=true;list.hidden=false;button.focus()};
      const reload=async()=>{
        await context.onReload?.();await refresh();
        if(panel.isConnected)await registry(context,refresh,issues,filters());
      };
      decisionCard(panel,d,context,data.rights,back,reload,truck);
    };
  }
  filter.oninput=draw;draw();
  const chainButtons=list.querySelectorAll('[data-chain-truck]');
  for(const btn of chainButtons){
    const id=btn.dataset.chainTruck;
    if(previous?.chainTruck===id){
      btn.closest('details').open=true;
      btn.focus({preventScroll:true});
      btn.closest('details').scrollIntoView({block:'nearest'});
    }
    btn.onclick=guard(async()=>{
      const saved={...filters(),chainTruck:id};
      const {openPlTruck}=await import('./resource-hub.js');
      await openPlTruck(context,id,'pair',async()=>{
        await refresh();
        await registry(context,refresh,true,saved);
      });
    });
  }
  const undo=document.querySelector('#plUndo');
  if(undo)undo.onclick=guard(async()=>{
    if(!confirm('Отменить последнюю операцию и восстановить прежние сцепки?'))return;
    await post({action:'undo',id:data.batches.find(x=>!x.undo&&x.changed).id});await context.onReload?.();await refresh();await registry(context,refresh);
  });
}
export async function mountPl(container,context,arm=false,axis=null){
  const root=container.querySelector('[data-pl]');
  if(!root)return;
  async function refresh(){
    const data=await api(arm?url+'?arm=1':url);
    if(!root.isConnected)return;
    const count=data.count??data.rows.filter(d=>d.issues.length&&!d.note).length;
    root.innerHTML=(data.rights.upload?freshnessHtml(data):'')+
      (data.rights.upload?button('plLoad','Загрузить ПЛ из 1С'):'')+
      (arm?'':button('plList','Реестр ПЛ'))+(!arm||data.rights.review?button('plIssues','Требуют проверки · '+count):'');
    for(const [id,fn] of [['plLoad',()=>upload(context,refresh)],['plList',()=>registry(context,refresh)],['plIssues',()=>registry(context,refresh,true)]]){
      const el=root.querySelector('#'+id);if(el)el.onclick=guard(fn);
    }
    if(!arm){
      // Подсветка фактической смены в графике начинается с той же даты, что и явка.
      const facts=data.rows.filter(d=>d.driverId).map(d=>({
        name:d.linkedDriver||d.driver,from:d.archived?data.launch:stamp(d.start).slice(0,10),
        to:stamp(d.end).slice(0,10),through:stamp(d.until).slice(0,10),label:d.number+' · '+d.truck
      })).filter(d=>d.from<=d.through);
      container.plFacts=facts;
      document.dispatchEvent(new CustomEvent('planner-pl',{detail:facts}));
    }
    if(axis){
      const origin=Date.parse(axis.monthIso+'T00:00:00+03:00');
      for(const track of container.querySelectorAll('.track[data-vehicle]')){
        track.querySelectorAll('.pl-fact').forEach(el=>el.remove());
        for(const d of data.rows.filter(d=>d.vehicleId===track.dataset.vehicle)){
          const left=Math.max(0,(Date.parse(d.start)-origin)/86400000*axis.dayWidth);
          const right=Math.min(parseFloat(track.style.width),(Date.parse(d.until)-origin)/86400000*axis.dayWidth);
          if(right<=left)continue;
          const el=document.createElement('span');el.className='pl-fact';
          el.style.cssText='position:absolute;z-index:4;bottom:0;height:5px;background:#158779;left:'+left+'px;width:'+(right-left)+'px';
          el.title='ПЛ '+d.number+' · '+d.driver+' · '+d.trailer+' · '+stamp(d.start)+' — '+(d.end?stamp(d.end):'открыт');
          track.append(el);
        }
      }
    }
  }
  const user=context.state?.data?.user;
  if(user?.guest)return;
  if(user?.access?.sets&&!user.access.sets.some(s=>['drv_acc','drv_head','drv_column','dir_head','admin'].includes(s))&&user.role!=='admin'&&!user.roles?.includes('admin'))return;
  try{await refresh()}catch(error){
    if(user?.access?.sets?.some(s=>['drv_acc','drv_head','drv_column'].includes(s)))root.textContent='Не удалось загрузить реестр ПЛ';
    return;
  }
  if(arm&&root.isConnected){
    const timer=setInterval(()=>root.isConnected?refresh().catch(()=>{root.textContent='Не удалось проверить актуальность ПЛ'}):clearInterval(timer),60000);
  }
}

export async function plCard(el,field,value){
  if(!el)return;
  el.innerHTML='';
  el.dataset.lookup=value;
  if(!value)return;
  try{
    const data=await api(url);
    if(!el.isConnected||el.dataset.lookup!==value)return;
    const norm=s=>String(s).replace(/[\s-]/g,'').toUpperCase();
    const rows=data.rows.filter(d=>field==='trailer'?norm(d.trailer)===norm(value):d[field]===value);
    if(rows.length)el.innerHTML='<details><summary>Путевые листы 1С · '+rows.length+'</summary>'+table(rows.reverse())+'</details>';
  }catch{ /* карточка доступна и ролям без прав на ПЛ */ }
}
