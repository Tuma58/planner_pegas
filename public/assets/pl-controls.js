import {api,escapeHtml as e,toast} from './api.js';

export const states={pending:'Требует проверки',fixed:'Исправлено',confirmed:'Подтверждено',archive:'До запуска',change:'Корректировка'};
const stamp=t=>t?new Date(Date.parse(t)+10800000).toISOString().slice(0,16).replace('T',' '):'—';
const day=t=>stamp(t).slice(0,10);
const action=(k,t)=>`<button type="button" class="button small ghost" data-pl-do="${k}">${t}</button>`;

export function freshnessHtml(data){
  const f=data.freshness;
  if(!f)return '';
  const text=f.phase==='ok'?'Данные обновлены':f.phase==='late'?'Загрузка просрочена':'Пора загрузить ПЛ';
  const times=f.last.map((v,i)=>(i?'Закрытые':'Открытые')+' · '+(v?stamp(v):'нет загрузки')).join('　');
  return `<div class="pl-fresh ${f.phase}" role="status"><b>1С · ${text}</b>
    <div>${times} МСК</div>
    ${f.missing.length?'<div>Ожидаются '+e(f.missing.join(' и '))+' ПЛ · '+e(f.date)+' '+f.start+'–'+f.end+'</div>':''}
    <small>Загрузки в 11:00, 15:00 и 19:45 МСК. Повтор файла не обновляет время.</small></div>`;
}

export function statusHtml(d){
  return d.reviewState?`<span class="pl-state ${d.reviewState}">${states[d.reviewState]}</span>`:'';
}
const plateKey=s=>String(s||'').toUpperCase().replace(/Ё/g,'Е').replace(/[ABCEHKMOPTXY]/g,c=>'АВСЕНКМОРТХУ'['ABCEHKMOPTXY'.indexOf(c)]).replace(/[\s.-]/g,'');
export const matchesText=(d,q)=>[d.driver,d.truck,d.trailer,d.number,d.linkedDriver,d.linkedTruck,...d.issues].some(s=>plateKey(s).includes(plateKey(q)));

function lookup(el,items,label){
  el.innerHTML=`<label>${label}<input type="search" placeholder="Поиск по справочнику"></label><select aria-label="${label}"></select>`;
  const input=el.querySelector('input'),select=el.querySelector('select');
  input.oninput=()=>{
    const options=items.filter(([,name])=>plateKey(name).includes(plateKey(input.value)));
    select.replaceChildren(new Option(options.length?'Выберите…':'Нет совпадений',''),...options.map(([id,name])=>new Option(name,id)));
    if(input.value&&options.length===1)select.selectedIndex=1;
  };
  input.oninput();
  return select;
}

export function decisionCard(el,d,context,rights,back,after,truck){
  const editable=rights.review&&!d.archived;
  const bind=editable&&(!d.driverId||!d.vehicleId);
  const review=editable&&d.issues.length;
  const repairs=d.repairs||[];
  const repairHtml=repairs.map((r,i)=>`<section class="pl-repair">
    <strong>Ремонт · ${stamp(r.start)} — ${stamp(r.end)} МСК</strong>
    <p>Причина · ${e(r.purpose||'не указана')}　Оформил · ${e(r.author||'нет данных')}</p>
    ${r.note?'<p>Примечание · '+e(r.note)+'</p>':''}
    <p>Выезд по ПЛ · ${stamp(d.start)}　Начало перегона · ${r.transfers.map(stamp).join(', ')||'нет данных за период ремонта'}</p>
    ${editable?action('editEnd'+i,'Изменить время окончания ремонта'):''}
    <div data-end="${i}" hidden>
      <label>Окончание ремонта, МСК<input type="datetime-local" value="${stamp(r.end).replace(' ','T')}"></label>
      <small></small>
    </div>
  </section>`).join('');
  el.innerHTML=`<div class="pl-decision">
    ${action('back','← К списку')} <b>ПЛ ${e(d.number)}</b> ${statusHtml(d)}
    <h3>${e(d.driver)} · ${e(d.truck)} · ${e(d.trailer||'без прицепа')}</h3>
    <p>Выезд ${stamp(d.start)} · ${d.end?'Возврат '+stamp(d.end):'Открыт, план '+stamp(d.plan)} МСК</p>
    ${d.linkedDriver||d.linkedTruck?'<p>Сопоставлено в планировщике · '+e([d.linkedDriver,d.linkedTruck].filter(Boolean).join(' · '))+'</p>':''}
    <ul>${d.issues.map(x=>'<li>'+e(x)+'</li>').join('')}</ul>
    ${d.archived?'<p>ПЛ оформлен до запуска. Только просмотр, решение не требуется.</p>':''}
    ${repairHtml}
    ${editable&&d.vehicleId?'<div class="pl-tools">'+action('driver','Назначить водителя')+action('pair','Изменить сцепку')+action('status','Состояние ТС')+'</div>':''}
    ${bind?'<p>Сопоставление действует только для этого ПЛ. Проверьте выбор перед сохранением. Привязка водителя влияет на табель.</p><div data-driver></div><div data-truck></div>':''}
    ${review||bind?'<label>Комментарий к решению<textarea maxlength="500" rows="2" placeholder="Что проверили или исправили"></textarea></label>':''}
    <div class="pl-tools">
    ${bind?action('bind','Сопоставить со справочником'):''}
    ${editable&&repairs.length?action('repairEnd','Сохранить время и проверить'):''}
    ${review?Object.entries(states).filter(([k])=>k!=='archive'&&k!=='change'&&k!==d.reviewState&&!(repairs.length&&k==='fixed')).map(([k,t])=>action(k,k==='pending'?'Вернуть на проверку':repairs.length&&k==='confirmed'?'Подтвердить без изменений':t)).join(''):''}</div>
    <p role="alert"></p>
    <h3>История изменений</h3>
    ${d.decisions.map(h=>`<p><b>${states[h.state]}</b> · ${stamp(h.at)} МСК · ${e(h.author||h.actor)}<br>${e(h.note)}<br><small>${e(h.issues?.join(' · ')||'')}</small></p>`).join('')||'Пока нет решений'}
  </div>`;
  const $=s=>el.querySelector(s);
  const data=context.state.data;
  const driver=bind&&!d.driverId&&lookup($('[data-driver]'),(data.drivers||[]).filter(x=>x.status!=='fired').map(x=>[x.id,x.full_name+' · '+(x.vehicle_plate||'без ТС')]),'Водитель');
  const vehicle=bind&&!d.vehicleId&&lookup($('[data-truck]'),data.vehicles.filter(v=>v.status!=='out').map(v=>[v.id,v.plate]),'Тягач');
  let busy=false,selected=-1;
  const saveEnd=$('[data-pl-do=repairEnd]');
  const confirmUnchanged=$('[data-pl-do=confirmed]');
  if(saveEnd)saveEnd.hidden=true;
  const readEnd=i=>Date.parse($('[data-end="'+i+'"] input').value+'+03:00');
  function editEnd(i){
    selected=selected===i?-1:i;
    repairs.forEach((r,j)=>{
      const box=$('[data-end="'+j+'"]');
      const button=$('[data-pl-do=editEnd'+j+']');
      box.hidden=j!==selected;
      button.textContent=box.hidden?'Изменить время окончания ремонта':'Отменить ввод';
      if(box.hidden)return;
      const input=box.querySelector('input');
      input.oninput=()=>{
        const end=readEnd(j);
        box.querySelector('small').textContent=!(end>Date.parse(r.start))?'Укажите время позже начала ремонта':
          end>Date.parse(d.start)?'Выезд останется внутри ремонта. ПЛ потребует проверки.':'Выезд не пересекается с этим ремонтом.';
      };
      input.oninput();input.focus();
    });
    saveEnd.hidden=selected<0;
    if(confirmUnchanged)confirmUnchanged.hidden=selected>=0;
  }
  el.onclick=async ev=>{
    const key=ev.target.closest('[data-pl-do]')?.dataset.plDo;
    if(!key||busy)return;
    const alert=$('[role=alert]');
    alert.textContent='';
    if(key==='back')return back();
    try{
      busy=true;
      if(['driver','status','pair'].includes(key))return await truck(d.vehicleId,key);
      if(key.startsWith('editEnd'))return editEnd(Number(key.slice(7)));
      const note=$('textarea').value.trim();
      if(!note)throw Error('Добавьте комментарий к решению');
      const body={action:'review',state:key,note,id:d.id,version:d.version};
      if(key==='repairEnd'){
        const r=repairs[selected],end=readEnd(selected);
        if(!(end>Date.parse(r.start)))throw Error('Окончание ремонта должно быть позже начала');
        if(end===Date.parse(r.end))throw Error('Укажите новое время окончания ремонта');
        body.action='repairEnd';body.repairId=r.id;body.endsAt=new Date(end).toISOString();
        if(!confirm(d.truck+' · изменить окончание ремонта с '+stamp(r.end)+' на '+stamp(body.endsAt)+' МСК?'))return;
      }
      if(key==='confirmed'&&repairs.length&&d.issues.length>1&&!confirm('Подтвердить все расхождения этого ПЛ без изменений?'))return;
      if(key==='bind'){
        body.action='bind';
        body.driverId=driver?.value||'';
        body.vehicleId=vehicle?.value||'';
        if(!body.driverId&&!body.vehicleId)throw Error('Выберите водителя или тягач');
        const choices=[driver,vehicle].filter(x=>x?.value).map(x=>x.selectedOptions[0].textContent);
        if(!confirm('Сопоставить ПЛ '+d.number+' с карточками '+choices.join(', ')+'?'))return;
      }
      const result=await api('/api/pl-1c',{method:'POST',body:JSON.stringify(body)});
      toast(key==='repairEnd'?(result.issues.length?'Время сохранено. Проверить · '+result.issues.join(' · '):'Ремонт обновлён. Расхождения устранены'):'Изменения сохранены');
      await after();
    }catch(err){alert.textContent=err.message}finally{busy=false}
  };
}

export function sheetTools(payload){
  const documents=Map.groupBy(payload.documents||[],d=>d.driverId);
  const cells=[];
  function cell(row,date,cls,code,label){
    const source=row.sources?.[date]||'';
    const missing=row.checkDays?.includes(date);
    const docs=(documents.get(row.driverId)||[]).filter(d=>day(d.start)<=date&&date<=(d.end?day(d.end):day(new Date().toISOString())));
    // Ошибка сцепки сама по себе не оспаривает явку за каждый день ПЛ.
    const disputed=missing||docs.some(d=>d.reviewState==='pending'&&(
      d.issues.some(x=>x.endsWith(' '+date))||
      docs.some(other=>other!==d&&Date.parse(other.start)<(d.end?Date.parse(d.end):Infinity)&&
        Date.parse(d.start)<(other.end?Date.parse(other.end):Infinity))));
    if(!source)return '<td class="'+cls+'" title="'+e(label)+'">'+e(code)+'</td>';
    const short=source==='ПЛ'?'ПЛ':source==='Вручную'?'Руч':source.startsWith('график')||source.includes('вахта')?'Гр':source==='в рейсе'?'Рейс':source==='Нет отметки'?'':'Авт';
    const title=label+' · '+source+(disputed?' · Требует проверки':'')+(docs.length?' · Открыть ПЛ':'');
    const idx=cells.push({row,date,source,docs,code,missing})-1;
    return `<td class="${cls} ${code==='РВ'?'pl-rv':''} ${disputed?'pl-dispute':''}" title="${e(title)}"><button type="button" data-cell="${idx}" aria-label="${e(row.name+' '+date+' '+title)}">${e(code)}<small>${e(short)}${disputed?' !':''}</small></button></td>`;
  }
  function wire(){
    const table=document.querySelector('#modalRoot .ts-table');
    const detail=document.getElementById('plDayDetail');
    table.onclick=ev=>{
      const btn=ev.target.closest('[data-cell]');
      if(!btn)return;
      const {row,date,source,docs,code,missing}=cells[btn.dataset.cell];
      detail.innerHTML=`<button class="button small ghost" type="button" data-hide>Закрыть ×</button>
        <b>${e(row.name)} · ${date} · ${e(code)}</b><p>Источник · ${e(source)}</p>
        ${missing?'<p>У тягача есть рейс, но личный ПЛ не найден. Проверьте назначение и полноту выгрузки.</p>':''}
        ${docs.map(d=>`<div><b>ПЛ ${e(d.number)}</b> ${statusHtml(d)}<br>${e(d.truck)} · ${e(d.trailer||'без прицепа')} · выезд ${stamp(d.start)} · ${d.end?'возврат '+stamp(d.end):'открыт, план '+stamp(d.plan)} МСК
        <br>Спидометр при выезде и возвращении · ${e(String(d.km0??'—'))} / ${e(String(d.km1??'—'))}
        ${d.linkedTruck||d.linkedDriver?'<br>Сопоставлено · '+e([d.linkedTruck,d.linkedDriver].filter(Boolean).join(' · ')):''}
        <p>${e(d.issues.join(' · '))}</p></div>`).join('')||(payload.documents?'Нет сопоставленного ПЛ за день':'')}`;
      detail.hidden=false;
      detail.querySelector('[data-hide]').onclick=()=>{detail.hidden=true;btn.focus()};
      detail.scrollIntoView({block:'nearest'});
    };
  }
  return {cell,wire};
}
