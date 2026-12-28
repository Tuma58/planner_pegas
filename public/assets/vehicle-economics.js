import {api,escapeHtml as esc} from './api.js';

export function canReadEconomics(user){
  const a=user?.access;
  return !!(user?.expensesAccess && !user.guest && a?.money==='full' && a.scope?.all &&
    (a.legacy || a.views?.includes('boss')));
}

const number=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2});
const fmt=x=>x==null?'—':number.format(x);
const date=d=>d.split('-').reverse().join('.');
const head=labels=>'<thead><tr>'+labels.map(x=>`<th style="white-space:nowrap">${esc(x)}</th>`).join('')+'</tr></thead>';
const cells=values=>values.map(x=>`<td class="num" style="white-space:nowrap">${fmt(x)}</td>`).join('');
const table=(labels,rows)=>`<div class="bi-scroll" style="max-height:38vh"><table class="bi-table rtable">
  ${head(labels)}<tbody>${rows||'<tr><td>Нет записей</td></tr>'}</tbody></table></div>`;

function detail(r,metrics){
  const costs=Object.entries(metrics).map(([k,label])=>`<tr><td>${esc(label)}</td>${cells([r[k],r.perKm[k]])}</tr>`).join('');
  const docs=r.docs.map(d=>`<tr><td>${date(d.day)}</td><td>${esc(d.category)}<br>${esc(d.kind||'')}</td>
    <td>${esc(d.ref||'Без номера')}<br>${esc(d.id)}</td><td>${esc(d.party)}</td>${cells([d.gross,d.net])}
    <td>${esc(d.source)} · ${esc(d.basis)}<br>${esc(d.trip||'')}</td></tr>`).join('');
  const days=r.days.map(d=>`<tr><td>${date(d.day)}</td>${cells([d.km,d.loaded])}<td>${esc(d.source)} · ${esc(d.reason||'')}</td>
    <td>${esc(d.trips.join(', '))}</td></tr>`).join('');
  const changes=(r.days||[]).filter(d=>d.preview).map(d=>`<tr><td>${date(d.day)}</td>${cells([d.km,d.preview.km])}<td>${esc(d.preview.reason)}</td></tr>`).join('');
  return `<h3>${esc(r.plate)} · Расшифровка</h3>
    ${changes?'<h4>Расчётные изменения и пропуски</h4>'+table(['Дата','Км до','Км после','Основание'],changes):''}
    ${table(['Показатель','₽ без НДС','₽/км'],costs)}
    <h4>Рейсы и первичные документы · ${r.docs.length}</h4>
    ${table(['Дата','Статья','Документ / ID','Контрагент','Сумма, ₽','Без НДС, ₽','Источник / рейс'],docs)}
    ${r.id?'<h4>Пробег по дням</h4>'+table(['Дата','Всего, км','Гружёный, км','Источник','Рейсы'],days):''}`;
}

function fleetSummary(f,preview){
  const cards=[['Операционная прибыль',f.profit,'₽'],['Выручка без НДС',f.revenue,'₽'],
    ['Затраты по нормативу',f.cost,'₽'],['Общий пробег',f.km,'км'],
    ['Прибыль на км',f.perKm,'₽/км'],['Рентабельность',f.margin,'%'],
    ['Подтверждённый пробег',f.confirmed,'%']];
  return `<h3>Весь парк · ${f.vehicles} ТС${preview?' · после оценки пробега':''}</h3>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px">
    ${cards.map(([name,value,unit],i)=>`<div style="padding:12px;border:1px solid var(--line,#8885);border-radius:12px;${i?'':'background:#8095dc24'}">
      <small>${name}</small><br><strong style="font-size:1.15em">${value==null?'—':fmt(value)+' '+unit}</strong></div>`).join('')}</div>
    <p>Прибыльные <b>${f.positive}</b> · Убыточные <b>${f.negative}</b> · Нулевой результат ${f.zero} · Без расчёта ${f.unavailable}</p>
    <small>Подтверждение по одометру и телематике, без кэша и оценок. Машино-дней без данных — ${f.missing}.</small>`;
}

export async function economicsDialog(context,from,to,preview=false){
  const max=new Date(Date.now()+10800000-86400000).toISOString().slice(0,10);
  context.showModal(`<h2>Экономика каждого ТС</h2>
    <div class="modal-actions">
      <label class="field">С<input type="date" id="econFrom" max="${max}" required></label>
      <label class="field">По включительно<input type="date" id="econTo" max="${max}" required></label>
      <button class="button" id="econRefresh">Обновить</button>
      <button class="button ghost" data-close>Закрыть</button>
    </div><small>До 92 завершённых суток МСК</small>
    <p role="status" id="economicsWait"></p><div id="econResults"></div>`,'wide');
  const start=document.getElementById('econFrom'),end=document.getElementById('econTo');
  const wait=document.getElementById('economicsWait'),results=document.getElementById('econResults');
  start.value=from;
  end.value=to>max?max:to;
  let timer,request;
  async function load(){
    clearTimeout(timer);
    request?.abort();
    results.replaceChildren();
    if(!start.value||!end.value||end.value<start.value||end.value>max||
        end.valueAsNumber-start.valueAsNumber>91*86400000){
      wait.textContent='Выберите от 1 до 92 завершённых суток МСК. Проверьте порядок дат.';
      return;
    }
    const current=request=new AbortController();
    const query=new URLSearchParams({from:start.value,to:end.value});
    if(preview) query.set('preview','1');
    wait.textContent='Считаем пробег и сверяем документы…';
    try {
      const data=await api('/api/vehicle-economics?'+query,{signal:current.signal});
      if(!wait.isConnected||current.signal.aborted) return;
      wait.textContent='';
      renderReport(results,data,preview,()=>{preview=!preview;return load();});
    } catch(e){
      if(wait.isConnected&&!current.signal.aborted) wait.textContent=e.message;
    }
  }
  start.oninput=end.oninput=()=>{
    request?.abort();
    clearTimeout(timer);
    results.replaceChildren();
    wait.textContent='';
    timer=setTimeout(()=>{if(wait.isConnected) load();},400);
  };
  document.getElementById('econRefresh').onclick=load;
  return load();
}

function renderReport(results,data,preview,toggle){
  const {rows,total,unknown,metrics}=data;
  const url='/api/vehicle-economics?'+new URLSearchParams({from:data.from,to:data.to,excel:'1',...(preview?{preview:'1'}:{})});
  results.innerHTML=`<div class="modal-actions"><b>${date(data.from)} – ${date(data.to)}</b>
    <a class="button" href="${esc(url)}" download>Скачать Excel</a></div>
    ${fleetSummary(data.fleet,preview)}
    <p>Норматив <b>${fmt(data.rate)} ₽/км</b> включает переменные и постоянные затраты. Прибыль = выручка без НДС по выгрузке − норматив × общий пробег. Сутки МСК.</p>
    <p class="muted">Все статьи журнала показаны для сверки и повторно из прибыли не вычитаются. При пропусках результат предварительный.
    Все ₽/км на общий пробег. * В исходном расчёте дней без данных о пробеге — ${total.missing}, оценочных — ${total.estimated}.</p>
    ${unknown.docs.length?`<button class="button ghost" id="econUnknown">Без привязки · ${unknown.docs.length} документов · расходы ${fmt(unknown.actual)} ₽ вне итога</button>`:''}
    ${preview?'<p>Сравнение носит расчётный характер. Километры между точками распределены по времени. Рейтинг и основные показатели сохранены.</p>':''}
    <div class="modal-actions"><button class="button ghost" id="econPreview">${preview?'Исходный отчёт':'Сравнить пробег'}</button><input type="search" id="econSearch" placeholder="Поиск по госномеру" aria-label="Госномер">
    <select id="econMode" aria-label="Показатели"><option value="summary">Рейтинг</option><option value="cost">Суммы, ₽</option>
    <option value="rate">На общий км</option><option value="km">Пробег</option>${preview?'<option value="preview" selected>Сравнение</option>':''}</select></div>
    <div id="econGrid"></div><p class="muted">Выберите госномер для сверки документов и пробега. Итог по всему парку.</p>
    <div id="econDetail"></div>`;
  const grid=document.getElementById('econGrid'),search=document.getElementById('econSearch'),mode=document.getElementById('econMode');
  document.getElementById('econPreview').onclick=toggle;
  const open=r=>{
    const target=document.getElementById('econDetail');
    target.innerHTML=detail(r,metrics);
    target.scrollIntoView({block:'start'});
  };
  document.getElementById('econUnknown')?.addEventListener('click',()=>open(unknown));
  const normalize=s=>s.toLowerCase().replace(/\s/g,'');
  function render(){
    const keys=Object.keys(metrics);
    const [labels,values]=({
      preview:[data.comparisonLabels,r=>[r.km,r.preview.km,r.preview.delta,r.preview.geo,r.missing,r.preview.filled,r.preview.missing,r.profit,r.preview.withoutGeo,r.preview.profit]],
      summary:[['Общий, км','Выручка, ₽','Норматив, ₽','Опер. прибыль, ₽','Рентаб., %','Прибыль ₽/км'],
        r=>[r.km,r.revenue,r.cost,r.profit,r.margin,r.perKm.profit]],
      cost:[Object.values(metrics),r=>keys.map(k=>r[k])],
      rate:[Object.values(metrics).map(m=>m+' ₽/км'),r=>keys.map(k=>r.perKm[k])],
      km:[['Общий, км','Гружёный','Порожний','Нет данных, дн.','Оценка, дн.'],r=>[r.km,r.loaded,r.empty,r.missing,r.estimated]]
    })[mode.value];
    const body=rows.map((r,i)=>normalize(r.plate).includes(normalize(search.value))?
      `<tr><td>${r.rank??'—'}</td><td><button class="button small ghost" data-car="${i}">${esc(r.plate)}${r.missing?" *":""}</button></td>${cells(values(r))}</tr>`:'').join('');
    grid.innerHTML=table(['№','ТС',...labels],`<tr style="font-weight:700"><td></td><td>Парк</td>${cells(values(total))}</tr>`+
      (body||'<tr><td colspan="2">Нет совпадений</td></tr>'));
  }
  grid.onclick=e=>{const b=e.target.closest('[data-car]');if(b) open(rows[Number(b.dataset.car)]);};
  mode.onchange=search.oninput=render;
  render();
}
