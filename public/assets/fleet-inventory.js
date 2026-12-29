import {api,escapeHtml} from './api.js';
import {annulVehicle} from './fleet-registration.js';

const el = id => document.getElementById(id);
const esc = value => escapeHtml(String(value ?? ''));
const normalize = value => value.toLowerCase().replace(/[\s-]/g,'');
const money = new Intl.NumberFormat('ru-RU',{style:'currency',currency:'RUB'});
const time = new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',dateStyle:'short',timeStyle:'medium'});
let rows = [];
let journal = false;
let revision = 0;

function entry(row) {
  const at = new Date(row.at.replace(' ','T') + (row.at.includes('Z')?'':'Z'));
  return [row.plate,row.kind,time.format(at),row.action,row.author,row.date || '—',row.detail].map(x=>'<td>'+esc(x)+'</td>').join('');
}

function vehicle(row,index) {
  const related = row.id ? 'Рейсов' : 'Перецепок';
  const actions = row.id ? '<button class="button ghost small" data-review="'+index+'">Проверить связи</button>' :
    row.active && row.warnings.includes('Дубль карточки') ?
      '<button class="button ghost small" data-merge="'+index+'">Объединить</button>' : '';
  return `<td>${esc(row.plate)}<small>${esc(row.model)}</small></td>
    <td>${row.kind}<small>${row.active?'В парке':'Выведен'} ${esc(row.since)}</small></td>
    <td>${esc(row.linked || '—')}</td><td>${related} · ${row.operations}
    ${row.id?'<small>Ремонтов · '+row.repairs+'</small><small>Движение · '+esc(row.lastMotion || 'нет сведений')+'</small>':''}</td>
    <td>${row.fineCount} · к оплате ${row.unpaid}${row.amount!=null?'<small>'+money.format(row.amount)+'</small>':''}
    ${row.expenses!=null?'<small>Затраты за всё время · '+money.format(row.expenses)+'</small>':''}</td>
    <td>${row.warnings.map(esc).join('<br>') || '—'}</td><td>${actions}</td>`;
}

function draw() {
  const query = normalize(el('search').value);
  const filter = el('filter').value;
  const headings = journal ? ['Номер','Категория','Время МСК','Операция','Пользователь','Дата операции','Основание'] :
    ['Номер','Категория','Сцепка','История','Постановления','Что проверить','Действие'];
  const body = [];
  rows.forEach((row,index)=>{
    const text = [row.plate,row.linked,row.author,row.action,row.kind,row.detail,row.date].join(' ');
    if (query && !normalize(text).includes(query)) return;
    if (!journal && filter && !row.warnings.some(w=>w.includes(filter))) return;
    body.push('<tr>'+(journal?entry(row):vehicle(row,index))+'</tr>');
  });
  el('summary').textContent = 'Показано '+body.length+' из '+rows.length+
    (journal?' · по доступной истории аудита':' · по данным Планера и последней синхронизации. Перед объединением сверьте документы.');
  document.querySelector('thead').innerHTML='<tr>'+headings.map(h=>'<th>'+h+'</th>').join('')+'</tr>';
  document.querySelector('tbody').innerHTML=body.join('');
}

async function load(mode) {
  const current=++revision;
  journal=mode;
  rows=[];
  el('filter').hidden=mode;
  el('inventory').classList.toggle('ghost',mode);
  el('journal').classList.toggle('ghost',!mode);
  draw();
  el('message').textContent='Загрузка…';
  try {
    const data=await api(mode?'/api/fleet-journal':'/api/fleet-inventory');
    if(current!==revision) return;
    rows=data.items;
    el('message').textContent='';
    draw();
  } catch(error) {
    if(current===revision) el('message').textContent=error.message;
  }
}

async function chooseMerge(row) {
  const post=body=>api('/api/trailers/merge',{method:'POST',body:JSON.stringify(body)});
  const data=await post({preview:true,plate:row.plate});
  const modal=document.createElement('dialog');
  modal.className='merge-trailers';
  const options=(list,blank)=> (blank?'<option value="">Выберите…</option>':'')+
    list.map(([value,label])=>'<option value="'+esc(value)+'">'+esc(label)+'</option>').join('');
  const field=(title,key,list)=>list.length?'<label>'+title+'<select name="'+key+'" required>'+
    options(list,list.length>1)+'</select></label>':'';
  const models=[...new Set(data.cards.map(c=>c.model).filter(Boolean))].map(m=>[m,m]);
  const types=[...new Map(data.cards.filter(c=>c.typeId).map(c=>[c.typeId,c.type]))];
  const trucks=data.holders.filter(v=>v.allowed).map(v=>[v.id,v.truck]);
  modal.innerHTML='<form><h2>Объединить карточки прицепа</h2>'+
    data.cards.map(c=>'<p><b>'+esc(c.plate)+'</b> · '+esc(c.model||'модель не указана')+' · '+esc(c.type||'тип не указан')+'</p>').join('')+
    data.holders.map(v=>'<p>'+esc(v.truck)+' · '+esc(v.plate)+' · '+esc(v.documents.length?'ПЛ '+v.documents.join(', '):'без открытого ПЛ')+'</p>').join('')+
    field('Основная карточка','target',data.cards.map(c=>[c.plate,c.plate]))+
    field('Оставить прицеп за тягачом','keep',trucks)+
    field('Модель по документам','model',models)+field('Тип кузова по документам','typeId',types)+
    '<label>Основание после сверки документов<textarea name="reason" maxlength="500" required></textarea></label>'+
    '<div class="merge-result" aria-live="polite"></div><p role="alert"></p>'+
    '<div class="modal-actions"><button type="button" class="button ghost">Отмена</button>'+
    '<button type="submit" class="button">Объединить</button></div></form>';
  document.body.append(modal);
  const form=modal.querySelector('form'),result=form.querySelector('.merge-result');
  const get=k=>form.elements.namedItem(k)?.value.trim()||'';
  const source=()=>data.cards.find(c=>c.plate!==get('target')).plate;
  function show(){
    const keep=data.holders.find(v=>v.id===get('keep'));
    const lines=['Сохранятся все перецепки ('+data.moves+') и постановления ('+data.fines+').'];
    if(get('target'))lines.push('Карточка «'+source()+'» будет удалена. Останется «'+get('target')+'».');
    if(keep){
      lines.push('Прицеп останется на '+keep.truck+'.');
      for(const v of data.holders)if(v!==keep)lines.push(v.truck+' останется без прицепа.');
    }
    result.textContent=lines.join('\n');
  }
  form.onchange=show;
  show();
  const cancel=form.querySelector('[type=button]'),submit=form.querySelector('[type=submit]');
  cancel.onclick=()=>modal.close();
  modal.onclose=()=>modal.remove();
  modal.oncancel=ev=>{if(submit.disabled)ev.preventDefault()};
  form.onsubmit=async ev=>{
    ev.preventDefault();
    if(submit.disabled)return;
    show();
    if(!confirm(result.textContent+'\nПодтвердить объединение?'))return;
    submit.disabled=cancel.disabled=true;
    try{
      await post({token:data.token,target:get('target'),source:source(),keep:get('keep'),
        model:get('model'),typeId:get('typeId'),reason:get('reason')});
      modal.close();
      await load(false);
    }catch(error){form.querySelector('[role=alert]').textContent=error.message}
    finally{submit.disabled=cancel.disabled=false}
  };
  modal.showModal();
}

el('inventory').onclick=()=>load(false);
el('journal').onclick=()=>load(true);
el('refresh').onclick=()=>load(journal);
el('search').oninput=draw;
el('filter').onchange=draw;
el('list').onclick=async event=>{
  const button=event.target.closest('button');
  if (!button || journal) return;
  button.disabled=true;
  try {
    if (button.dataset.review!==undefined) {
      if (await annulVehicle(rows[button.dataset.review].id)) await load(false);
      return;
    }
    await chooseMerge(rows[button.dataset.merge]);
  } catch(error) { el('message').textContent=error.message; }
  finally {button.disabled=false;}
};
load(false);
