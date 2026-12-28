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

export async function economicsDialog(context,from,to,preview=false){
  const query=new URLSearchParams({from,to});
  if(preview) query.set('preview','1');
  context.showModal('<h2>Экономика каждого ТС</h2><p id="economicsWait">Считаем пробег и сверяем документы…</p><button class="button ghost" data-close>Закрыть</button>','wide');
  const wait=document.getElementById('economicsWait');
  let data;
  try {data=await api('/api/vehicle-economics?'+query);}
  catch(e){if(wait.isConnected) wait.textContent=e.message; return;}
  if(!wait.isConnected) return;
  const {rows,total,unknown,metrics}=data;
  const url='/api/vehicle-economics?'+new URLSearchParams({from:data.from,to:data.to,excel:'1',...(preview?{preview:'1'}:{})});
  context.showModal(`<div class="modal-actions"><a class="button" href="${esc(url)}" download>Скачать Excel</a>
    <button class="button ghost" data-close>Закрыть</button></div>
    <h2>Экономика каждого ТС · ${date(data.from)} – ${date(data.to)}</h2>
    <p>Норматив <b>${fmt(data.rate)} ₽/км</b> включает переменные и постоянные затраты. Прибыль = выручка без НДС по выгрузке − норматив × общий пробег. Сутки МСК.</p>
    <p class="muted">Все статьи журнала показаны для сверки и повторно из прибыли не вычитаются. При пропусках результат предварительный.
    Все ₽/км на общий пробег. * Дней без данных о пробеге — ${total.missing}, оценочных — ${total.estimated}.</p>
    ${unknown.docs.length?`<button class="button ghost" id="econUnknown">Без привязки · ${unknown.docs.length} документов · расходы ${fmt(unknown.actual)} ₽ вне итога</button>`:''}
    ${preview?'<p>Сравнение носит расчётный характер. Километры между точками распределены по времени. Рейтинг и основные показатели сохранены.</p>':''}
    <div class="modal-actions"><button class="button ghost" id="econPreview">${preview?'Исходный отчёт':'Сравнить пробег'}</button><input type="search" id="econSearch" placeholder="Поиск по госномеру" aria-label="Госномер">
    <select id="econMode" aria-label="Показатели"><option value="summary">Рейтинг</option><option value="cost">Суммы, ₽</option>
    <option value="rate">На общий км</option><option value="km">Пробег</option>${preview?'<option value="preview" selected>Сравнение</option>':''}</select></div>
    <div id="econGrid"></div><p class="muted">Выберите госномер для сверки документов и пробега. Итог по всему парку.</p>
    <div id="econDetail"></div>`,'wide');
  const grid=document.getElementById('econGrid'),search=document.getElementById('econSearch'),mode=document.getElementById('econMode');
  document.getElementById('econPreview').onclick=()=>economicsDialog(context,from,to,!preview);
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
