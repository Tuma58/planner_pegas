import {forecastLine,wireForecast} from './revenue-forecast.js';
import {api,escapeHtml as esc,toast} from './api.js';

const fmt=(x,n=2)=>Number.isFinite(x)?x.toLocaleString('ru-RU',{maximumFractionDigits:n}):'—';
const date=d=>d.split('-').reverse().join('.');
const section=(label,content)=>`<details style="margin-top:8px"><summary style="cursor:pointer;padding:7px 0;font-weight:650">${esc(label)}</summary>${content}</details>`;
const table=(heads,rows)=>`<div class="table-wrap bi-scroll" style="max-height:380px;overflow:auto"><table class="bi-table" style="width:100%;font-variant-numeric:tabular-nums;white-space:nowrap">
  <thead><tr>${heads.map((h,i)=>`<th style="text-align:${i?'right':'left'}">${esc(h)}</th>`).join('')}</tr></thead>
  <tbody>${rows.map(row=>'<tr>'+row.map((v,i)=>`<td style="text-align:${i?'right':'left'}">${esc(v??'—')}</td>`).join('')+'</tr>').join('')}</tbody></table></div>`;
const metrics=rows=>table(['Показатель','Факт','₽/км','База','База ₽/км','Δ к базе'],rows.map(a=>[
  a.name,fmt(a.value)+' '+a.unit,fmt(a.rate),fmt(a.previous),fmt(a.prevRate),
  (a.delta>0?'+':'')+fmt(a.delta)+(a.unit==='%'&&a.delta!==null?' п.п.':'')]));

function graph(box,r){
  const ds=box.querySelector('#briefScale').value==='week'?r.weeks:r.daily;
  const key=box.querySelector('#briefMetric').value;
  const values=ds.map(d=>key==='rate'?(d.km?d.net/d.km:null):d[key]);
  const max=Math.max(1,...values.filter(Number.isFinite));
  const buttons=ds.map((d,i)=>`<button data-index="${i}" title="${d.date} · ${fmt(values[i])}"
    style="cursor:pointer;flex:1;min-width:9px;max-width:85px;height:${values[i]===null?2:Math.max(3,values[i]/max*125)}px;background:${values[i]===null?'#999':'#7087cc'};border:0;border-radius:4px 4px 0 0"></button>`).join('');
  const area=box.querySelector('#briefPlot');
  area.innerHTML=`<div style="display:flex;align-items:end;gap:3px;height:135px;overflow:auto">${buttons}</div>
    <div style="display:flex;justify-content:space-between"><small>${date(r.from)}</small><small>${date(r.to)}</small></div>
    <p aria-live="polite"></p>`;
  function show(button){
    if(!button?.dataset.index)return;
    const d=ds[Number(button.dataset.index)];
    area.querySelectorAll('button').forEach(b=>b.style.opacity=b===button?'1':'.55');
    area.querySelector('p').textContent=`${d.date} · ${d.orders} рейс. · ${fmt(d.net)} ₽ · ${fmt(d.km)} км · ${fmt(d.km?d.net/d.km:null)} ₽/км · пропуски ${d.missing} ТС·сут`;
  }
  area.onmouseover=area.onclick=area.onfocusin=e=>show(e.target);
  show(area.querySelector('button'));
}

function display(box,r){
  const query=new URLSearchParams({from:r.from,to:r.requestedTo,base:r.base});
  const links=[['brief-report.xlsx','Excel'],['brief-report.pdf','PDF · 1 стр.'],['brief-deck.pdf','Презентация PDF']];
  const body=r.rows.filter(a=>a.primary);
  const kpis=r.rows.filter(a=>['КТГ','КВЛ','КИП','Общий коэффициент'].includes(a.name)).map(a=>a.name+' '+fmt(a.value,2)+'%');
  box.innerHTML=`<p><b>${esc(r.caption)}</b></p>
    ${r.notice?'<p>'+esc(r.notice)+'</p>':''}
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:12px">
      <button class="button small" id="briefCopy">Скопировать текст</button>
      ${links.map(([file,label])=>`<a class="button small ghost" download href="/api/${file}?${query}">${label}</a>`).join('')}
    </div>
    ${metrics(body)}
    <small class="muted">Без НДС · ₽/км на весь пробег · Δ в единицах показателя</small>
    <p>${esc(kpis.join('  ·  '))}</p>
    <p>Нарушения / проверено · погрузка ${r.latePick}/${r.pickFacts} · выгрузка ${r.lateUnload}/${r.lateFacts} · транзит ${r.slow}/${r.transitFacts}</p>
    ${r.forecast?forecastLine(r.forecast):''}
    <strong>Внутренний помощник · выводы и действия</strong>
    ${r.notes.slice(0,3).map(n=>'<p style="margin:5px 0">'+esc(n)+'</p>').join('')}
    ${r.notes.length>3?section('Ещё рекомендации',r.notes.slice(3).map(n=>'<p>'+esc(n)+'</p>').join('')):''}
    ${section('График по дням и неделям',`<div class="fields">
      <label class="field">Шаг<select id="briefScale"><option value="day">Дни</option><option value="week">Недели · пн–вс</option></select></label>
      <label class="field">Показатель<select id="briefMetric"><option value="rate">₽/км</option><option value="net">Выручка, ₽</option><option value="km">Весь пробег, км</option><option value="loaded">Гружёный, км</option><option value="orders">Рейсы</option></select></label></div><div id="briefPlot"></div>`)}
    ${[...new Set(r.rows.map(a=>a.section))].map(group=>section(group,metrics(r.rows.filter(a=>a.section===group)))).join('')}
    ${section('ТС · движение и потери времени','<div id="briefCars"></div>')}
    ${section('Рейсы · опоздания и транзит','<div id="briefTrips"></div>')}
    ${section('Как считаем',r.methods.map(t=>'<p>'+esc(t)+'</p>').join(''))}`;
  wireForecast(box,r.forecast);
  box.querySelector('#briefCopy').onclick=async()=>{
    try {await navigator.clipboard.writeText(r.text);toast('Сводка скопирована');}
    catch {toast('Браузер не разрешил копирование','error');}
  };
  for(const s of box.querySelectorAll('select'))s.onchange=()=>graph(box,r);
  graph(box,r);
  function lazy(id,columns,list,render){
    const target=box.querySelector(id);
    target.parentElement.addEventListener('toggle',()=>{
      target.innerHTML=table(columns,list.map(render));
    },{once:true});
  }
  lazy('#briefCars',['ТС','Км','Без привязки','Ремонт, ч','Без водителя, ч','Простой, ч','Пересменка, ч','Резерв, ч','Источники · сутки'],r.vehicles,
    v=>[v.plate,fmt(v.km),fmt(v.unassigned),...['repair','noDriver','idle','shift','reserve'].map(k=>fmt(v.hours?.[k])),
      Object.entries(v.coverage||{}).map(([k,n])=>k+' '+n).join(' · ')]);
  lazy('#briefTrips',['ТС','Выгрузка МСК','Выручка, ₽','Погрузка Δ, мин','Выгрузка Δ, мин','Транзит, ч','Норма, ч','Сверх, ч','Рейс'],r.trips,
    t=>[t.plate,t.unloaded,...['net','pickup','delivery','elapsed','norm','excess'].map(k=>fmt(t[k])),t.number]);
}

export function briefDialog({showModal}){
  const yesterday=new Date(Date.now()+10800000-86400000).toISOString().slice(0,10);
  showModal(`<h2>Сводка периода</h2>
    <div style="display:flex;gap:8px;align-items:end;flex-wrap:wrap">
      <label class="field">С · МСК<input type="date" id="briefFrom" value="${yesterday.slice(0,7)}-01"></label>
      <label class="field">По включительно<input type="date" id="briefTo" value="${yesterday}"></label>
      <label class="field">Сравнение<select id="briefBase"><option value="prev">Предыдущий период</option><option value="month">Прошлый месяц</option></select></label>
      <button class="button small" id="briefGo">Сформировать</button>
    </div><div id="briefBody" aria-live="polite"></div><div class="modal-actions"><button class="button ghost" data-close>Закрыть</button></div>`,'wide');
  const box=document.getElementById('briefBody');
  let generation=0;
  async function run(){
    const seq=++generation;
    const query=new URLSearchParams({from:document.getElementById('briefFrom').value,to:document.getElementById('briefTo').value,base:document.getElementById('briefBase').value});
    box.textContent='Формируем сводку…';
    try {
      const r=await api('/api/brief-report?'+query);
      if(seq===generation&&box.isConnected)display(box,r);
    } catch(e){if(seq===generation)box.textContent=e.message;}
  }
  document.getElementById('briefGo').onclick=run;
  document.getElementById('briefBase').onchange=run;
  for(const id of ['briefFrom','briefTo'])document.getElementById(id).oninput=()=>{generation++;box.textContent='Сформируйте сводку за выбранные даты.';};
  run();
}
