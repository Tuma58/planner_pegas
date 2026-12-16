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
    !row.linked && row.active && row.warnings.some(w=>w.startsWith('Дубль: госномер')) ?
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
    const source=rows[button.dataset.merge].plate;
    const target=prompt('Введите номер основной карточки точно как в реестре. Удаляемая копия — «'+source+'».');
    if (!target) return;
    const reason=prompt('Укажите основание после сверки документов и истории');
    if (!reason?.trim() || !confirm('Объединить «'+source+'» с «'+target+'»?')) return;
    await api('/api/trailers/merge',{method:'POST',body:JSON.stringify({source,target,reason})});
    await load(false);
  } catch(error) { el('message').textContent=error.message; }
  finally {button.disabled=false;}
};
load(false);
