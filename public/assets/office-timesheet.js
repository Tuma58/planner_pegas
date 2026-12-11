import {api,escapeHtml} from './api.js';
const el=id=>document.getElementById(id), esc=x=>escapeHtml(String(x??'')).replaceAll('\"','&quot;'), url='/api/office-timesheets';
const money=c=>new Intl.NumberFormat('ru-RU',{style:'currency',currency:'RUB'}).format(c/100);
const month=el('month'),dep=el('dept'),mode=el('mode');
let data,record,dirty=false,previous,busy=false;
el('marks').innerHTML='Я Д Н 12 6 СС МЦ АР ВР В ОТ ДО Б О ОГ ДЕК УВ'.split(' ').concat(['Д 1.2','Н 1.2','Д 1.25','Н 1.25']).map(v=>'<option value="'+v+'"></option>').join('');
function choices(element,options){
  for(const v of new Set(options)) element.add(new Option(v,v));
}
function draw(){
  dirty=false;
  previous=[month.value,dep.value,mode.value];
  const group=data.records.filter(r=>r.period===month.value);
  record=group.find(r=>r.department===dep.value);
  const {status,rows,history}=record, role=data.role, pay=mode.value==='pay',fact=mode.value==='days';
  const editable=pay?['Черновик','Утверждён'].includes(status):status==='Черновик'&&role!=='accountant';
  const total=rs=>money(rs.reduce((sum,r)=>sum+(r.cents||0),0));
  el('status').textContent=status;
  el('summary').textContent=pay?'ФОТ за месяц '+total(group.flatMap(g=>g.rows))+' · '+group.map(g=>g.department+' '+total(g.rows)).join(' · '):
    'Сотрудников '+rows.filter(r=>!r.financeOnly).length+' · Смен по факту '+rows.reduce((sum,r)=>sum+(r.shifts||0),0);
  el('error').textContent='';
  const buttons=el('actions');
  buttons.replaceChildren();
  function action(label,next){
    const btn=document.createElement('button');
    btn.textContent=label;btn.onclick=()=>save(next);buttons.append(btn);
  }
  if(mode.value==='compare'||mode.value==='leave'){
    drawCalendar(record,mode.value==='leave',editable);
    el('log').textContent=history.filter(h=>h.mode==='leave').map(h=>h.at+' · '+h.by+' · '+h.reason).join(' / ')||'Изменений отпусков нет';
    return;
  }
  if(editable) action('Сохранить');
  if(status==='Черновик'&&(role==='lead'||(role==='director'&&dep.value==='Штаб'))) action('На согласование','На согласовании');
  if(status==='На согласовании'&&role==='director') action('Утвердить','Утверждён');
  if(['На согласовании','Утверждён','Начислено'].includes(status)&&role==='director') action('Вернуть','Черновик');
  if(status==='Утверждён'&&role==='accountant') action('Подтвердить начисления','Начислено');
  if(status==='Начислено'&&role==='director') action('Закрыть месяц','Закрыт');
  const headers=pay?['Сотрудник','Начислено, ₽','Основание']:['Сотрудник','Смены',...(fact?['Поправка','Доп. работы и примечания']:[]),...rows[0].days.map((_,i)=>i+1)];
  const field=(v,cls='',attrs='')=>editable?'<input class="'+cls+'" '+attrs+' value="'+esc(v)+'">':esc(v);
  el('grid').innerHTML='<table><thead><tr>'+headers.map(h=>'<th>'+h+'</th>').join('')+'</tr></thead><tbody>'+rows.map((r,i)=>{
    if(!pay&&r.financeOnly)return '';
    const cells=pay?[field(r.cents==null?'':(r.cents/100).toFixed(2),'amount'),field(r.payNote,'note')]:
      [fact?r.shifts??'—':r.plan.filter(x=>x&&!['ОТ','ДО','Б','УВ','В','ДЕК','О','ОГ'].includes(x)).length,
      ...(fact?[field(r.adjustment,'adj','type="number"'),field(r.comment,'note')]:[]),
      ...r[mode.value].map(v=>field(v,'mark','list="marks"'))];
    return '<tr data-index="'+i+'"><td>'+esc(r.name)+'<small>'+esc(r.position)+'</small></td>'+cells.map(x=>'<td>'+x+'</td>').join('')+'</tr>';
  }).join('')+'</tbody></table>';
  el('help').textContent=pay?'При изменении суммы укажите основание. Пустая сумма означает отсутствие начисления.':'Я — явка, Д / Н — день / ночь, 12 / 6 — часы, СС — старший смены, МЦ — мастер цеха, АР / ВР — административная и внутренняя работа, В — выходной, ДО — без оплаты, ОТ — отпуск, Б — больничный, О — отсутствие, ОГ — отгул, ДЕК — декрет, УВ — увольнение. При детализации месячного итога обнулите поправку.';
  el('log').innerHTML=history.slice().reverse().map(h=>'<p>'+esc(new Date(h.at).toLocaleString('ru-RU'))+' · '+esc(h.by)+' · '+esc(h.to||({pay:'ФОТ',days:'Факт',plan:'План',leave:'Отпуска'})[h.mode])+' '+esc(h.reason)+(h.changes||[]).map(c=>'<br>'+esc(rows.find(r=>r.code===c.code)?.name)+' · '+esc(h.finance?(c.from==null?'—':money(c.from))+' → '+(c.to==null?'—':money(c.to)):c.to.flatMap((v,i)=>v!==c.from[i]?[String(i+1)+': '+(c.from[i]||'—')+' → '+(v||'—')]:[]).join(', '))+' '+esc(c.note)).join('')+'</p>').join('')||'Изменений пока нет';
}
async function save(next){
  if(busy)return;
  try{
    if(next&&dirty)throw Error('Сначала сохраните изменения');
    const {period,department,revision}=record;
    const body={period,department,revision,next,mode:mode.value};
    if(next==='Черновик'){body.reason=prompt('Причина возврата');if(!body.reason)return;}
    if(next==='Закрыт'&&!confirm('Закрыть табель отдела без дальнейшего редактирования?'))return;
    if(!next)body.edits=[...document.querySelectorAll('tr.changed')].map(tr=>{
      const code=record.rows[tr.dataset.index].code,note=tr.querySelector('.note')?.value;
      if(mode.value==='pay'){
        const amount=tr.querySelector('.amount').value.trim().replace(',','.');
        if(amount&&!/^\d+(\.\d{1,2})?$/.test(amount))throw Error('Проверьте сумму');
        return {code,note,cents:amount?Math.round(Number(amount)*100):null};
      }
      return {code,note,adjustment:Number(tr.querySelector('.adj')?.value||0),marks:[...tr.querySelectorAll('.mark')].map(x=>x.value.trim())};
    });
    busy=true;el('grid').inert=true;
    data=await api(url,{method:'POST',body:JSON.stringify(body)});
    draw();
  }catch(e){el('error').textContent=e.message;}
  finally{busy=false;el('grid').inert=false;}
}
el('grid').oninput=e=>{dirty=true;e.target.closest('tr').classList.add('changed');};
window.onbeforeunload=e=>{if(dirty){e.preventDefault();e.returnValue='';}};
try{
  data=await api(url);
  choices(month,data.records.map(r=>r.period));choices(dep,data.records.map(r=>r.department));
  if(data.role!=='lead')mode.add(new Option('Начисления и ФОТ','pay'));
  for(const control of [month,dep,mode])control.onchange=()=>{
    if(busy||(dirty&&!confirm('Отменить несохранённые изменения?'))){[month.value,dep.value,mode.value]=previous;return;}
    draw();
  };
  draw();
}catch(e){el('error').textContent=e.message;}

function drawCalendar(rec,leaveMode,editable){
  const people=rec.rows.filter(r=>!r.financeOnly);
  const grid=el('grid'),actions=el('actions');
  const sum=field=>people.reduce((s,r)=>s+(r[field]||0),0);
  const table=(heads,body)=>'<table><thead><tr>'+heads.map(x=>'<th>'+esc(x)+'</th>').join('')+'</tr></thead><tbody>'+body+'</tbody></table>';
  if(!leaveMode){
    const off=['В','О','ОГ','УВ','ОТ','ДО','ДЕК','Б'];
    el('summary').textContent='Смены, план / факт '+sum('planned')+' / '+sum('shifts')+' · Часы '+sum('plannedHours')+' / '+sum('actualHours')+' · Вне плана '+sum('extra')+' · Пропуски '+sum('missed');
    grid.innerHTML=table(['Сотрудник','Строка','Смены','Часы','Вне плана','Пропуски',...people[0].days.map((_,i)=>i+1)],people.map(r=>[r.effective,r.days].map((marks,f)=>{
      const cells=marks.map((v,i)=>{
        const p=r.effective[i];
        const cls=!v?'empty':f&&off.includes(p)&&!off.includes(v)?'extra':['ОТ','ДО','ДЕК'].includes(v)?'leave':
          f&&p&&p!==v?'diff':v==='В'?'rest':f&&v===p?'ok':'';
        return '<td class="'+cls+'">'+esc(v)+'</td>';
      });
      return '<tr><td>'+esc(r.name)+'</td><td>'+(f?'Факт':'План')+'</td><td>'+(f?r.shifts??'—':r.planned)+'</td><td>'+(f?r.actualHours:r.plannedHours)+'</td><td>'+(f?r.extra:'')+'</td><td>'+(f?r.missed:'')+'</td>'+cells.join('')+'</tr>';
    }).join('')).join(''));
    el('help').textContent='План учитывает утверждённые отсутствия. Часы рассчитаны по кодам 6 и 12. Дни с пропущенной отметкой не сравниваются.';
    return;
  }
  el('summary').textContent='Отсутствий '+rec.calendar.length+' · Заявок '+rec.calendar.filter(x=>x.status==='Заявка').length;
  el('help').textContent='ОТ — ежегодный отпуск, ДО — без оплаты, ДЕК — декрет, Б — больничный, ОГ — отгул. Переходящие периоды вносите по месяцам. Отмена восстанавливает исходный план.';
  grid.innerHTML=table(['Сотрудник','Код','С','По','Дней','Статус','Пересечение','Действия'],rec.calendar.map((x,i)=>{
    const cols=[people.find(r=>r.code===x.code)?.name,x.type,x.start,x.end,x.days,x.status,x.conflict?'Есть':'—'];
    return '<tr>'+cols.map(v=>'<td>'+esc(v)+'</td>').join('')+'<td>'+(editable&&x.status!=='Факт'?((x.status==='Заявка'?'<button data-i="'+i+'" data-status="Утверждён">Утвердить</button> ':'')+'<button data-i="'+i+'" data-status="Отменён">Отменить</button>'):'')+'</td></tr>';
  }).join(''));
  if(!editable)return;
  const form=document.createElement('form');
  form.innerHTML='<select name="code">'+people.map(r=>'<option value="'+esc(r.code)+'">'+esc(r.name)+'</option>').join('')+'</select> <select name="type">'+['ОТ','ДО','ДЕК','Б','ОГ'].map(x=>'<option>'+x+'</option>').join('')+'</select> '+['start','end'].map(n=>'<input required type="date" name="'+n+'" min="'+rec.period+'-01" max="'+rec.period+'-'+people[0].days.length+'">').join(' ')+' <button>Добавить заявку</button>';
  actions.append(form);
  async function send(leave){
    if(busy)return;
    busy=true;
    try{
      const {period,department,revision}=rec;
      data=await api(url,{method:'POST',body:JSON.stringify({period,department,revision,mode:'leave',leave})});
      draw();
    }catch(e){el('error').textContent=e.message;}finally{busy=false;}
  }
  form.onsubmit=e=>{e.preventDefault();send({...Object.fromEntries(new FormData(form)),status:'Заявка'});};
  grid.querySelectorAll('button').forEach(btn=>btn.onclick=()=>send({...rec.calendar[btn.dataset.i],status:btn.dataset.status}));
}
