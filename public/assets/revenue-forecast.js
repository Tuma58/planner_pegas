import {api} from './api.js';
// В таблицах экранируем только текстовые узлы, без создания DOM на каждую ячейку.
const esc=value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const rub=n=>Number.isFinite(n)?Math.round(n).toLocaleString('ru-RU')+' ₽':'—';
const date=d=>d.slice(0,10).split('-').reverse().join('.');
const time=s=>s?new Date(s.replace(' ','T')+(/(Z|[+-]\d\d:\d\d)$/.test(s)?'':'Z'))
  .toLocaleString('ru-RU',{timeZone:'Europe/Moscow',dateStyle:'short',timeStyle:'short'}):'—';
export const forecastButton='<button type="button" class="button small ghost" data-revenue>Расчёт</button>';
export function forecastLine(f){
  return `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:10px 0">
    <strong>Прогноз ${f.month.split('-').reverse().join('.')} · ${rub(f.forecast)}</strong>
    <span class="muted">${f.gap==null?'План не задан':(f.gap>=0?'+':'')+rub(f.gap)+' к плану'} · без НДС</span>
    ${forecastButton}</div>`;
}
const table=(cols,rows)=>`<div style="overflow:auto;max-height:42vh"><table class="bi-table" style="white-space:nowrap;width:100%">
<thead><tr>${cols.map(c=>'<th>'+esc(c)+'</th>').join('')}</tr></thead>
<tbody>${rows.map(row=>'<tr>'+row.map(c=>'<td>'+esc(String(c??'—'))+'</td>').join('')+'</tr>').join('')}</tbody></table></div>`;
export function forecastBody(f){
  const line=(label,n,strong=false)=>`<div style="display:flex;justify-content:space-between;gap:8px;padding:6px 0;${strong?'font-weight:700;border-top:1px solid currentColor':''}">
    <span>${label}</span><span style="white-space:nowrap">${rub(n)}</span></div>`;
  return `<small class="muted">${time(f.computedAt)} МСК · без НДС</small>
    ${line('Выгружено',f.fact)}
    ${line('По заказам с учётом риска',f.expected)}
    ${line('Дополнительная загрузка',f.additional)}
    ${line('Прогноз месяца',f.forecast,true)}
    ${line('План',f.monthPlan||null)}
    ${line('По темпу до '+date(f.asOf),f.pace)}
    ${f.finalFact==null?'':line('Итог месяца',f.finalFact)+line('Ошибка прогноза',f.forecast-f.finalFact)}
    <details><summary>Заказы и риски</summary>
      ${line('В работе до конца месяца',f.booked)}${line('Из них без ТС',f.unassigned)}
      ${line('Факт и подтверждённые заказы',f.secured)}${line('Не хватает заказов до плана',f.deficit)}
      ${line('Под риском',f.risk)}${line('Просрочено по ставкам',f.overdue)}
      ${f.version>=5?line('В том числе в прогнозе',f.overdueExpected):''}
      ${line('Переносы за пределы месяца',f.carryOver)}${line('Нужно в сутки с начала дня',f.needPerDay)}
      ${f.version>=3?(f.version===3?line('Конфликты графика · '+f.conflicts+' рейс(ов)',f.conflictNet):'')+line('Риск переноса по истории рейсов',f.monthRisk):''}
    </details>
    ${f.version>=4?`<details><summary>Конфликты графика · ${f.conflicts}</summary>
      ${line('Ставки конфликтующих рейсов',f.conflictNet)}
      ${line('Уже в прогнозе',f.conflictExpected)}
      ${line('Исключено из-за недоступности ТС с учётом веса',f.blockedExpected)}
      ${line('Из них просрочено по ставкам',f.conflictOverdue)}
      ${table(['Причина','Рейсы','Ставки','В прогнозе'],Object.entries(f.conflictGroups).map(([k,g])=>[k,g.count,rub(g.net),rub(g.expected)]))}
      <p class="muted">У каждого рейса одна основная категория. Риск уже учтён. Для действий по бортам откройте реестр и выберите «Конфликт ТС».</p>
    </details>`:''}
    <details><summary>По дням · ₽</summary>${table(['День','Факт','В работе','На контроле','Потенциал','Ожидаем с риском','Из них просрочка','Добор','Прогноз','Цель','Окно МСК'],
      f.daily.map(d=>[date(d.date),...[d.done,d.openNet??d.work,d.lateNet,d.potential,d.expected,d.lateExpected,d.extra,d.forecast??(d.done+d.expected+d.extra),d.target].map(rub),d.short?'до 18:00':'—']))}</details>
    <details><summary>Как считаем</summary><p>Факт по времени выгрузки МСК. По темпу учитываются только закрытые сутки.
    Веса предварительные. На выгрузке 98%, в пути 95%, назначено 90%, без ТС 70%. ${f.version>=5?'Просрочка учитывается по отметкам на точках, времени водителя, свежей позиции Pilot или истории сопоставимых задержек. Без подтверждающих данных остаётся на контроле с нулевым вкладом.':'Просроченные до уточнения и переносы исключены из ожидаемой суммы.'}</p>
    <p>Ориентир по дню недели за пять недель или среднее с начала месяца. Дополнительный объём ограничен оценкой свободных машино-суток с учётом порожнего пробега. ${f.version>=3?'На праздничные даты и 31 декабря принято условное окно до 18:00 МСК. Поздние выгрузки сдвигаются на следующие сутки. Окно склада нужно подтвердить. При пяти и более рейсах клиента между теми же зонами за 35 дней учитываются медианная задержка и доля опозданий за границу месяца. Смена водителя сама по себе не исключает выручку. Ремонт, вывод или отсутствие водителя блокируют план при пересечении с подачей. Фактические отметки имеют приоритет. Конфликты и риск пересекаются, их суммы не складываются.':'Снимок без праздничной поправки.'}</p></details>`;
}
function register(box,f,dateFilter,kindFilter){
  box.innerHTML=`<details><summary>Реестр · ${f.rows.length}</summary>
    <div style="display:flex;flex-wrap:wrap;gap:6px;margin:10px 0">
    <input type="search" aria-label="Поиск по реестру" placeholder="Клиент, заказ, ТС, диспетчер">
    <select aria-label="Группа"><option value="">Все</option><option>В работе</option><option>Просрочено</option><option>Перенос</option><option>Факт</option></select>
    <input type="date" aria-label="День выгрузки МСК">
    <select aria-label="Проверка"><option>Все строки</option><option>Конфликт ТС</option><option>Риск переноса</option><option>Без ТС</option></select>
    <select aria-label="Ответственный отдел"><option value="">Все отделы</option><option>Логистика</option><option>Эксплуатация</option><option>Диспетчеризация</option></select>
    <select aria-label="Категория"><option value="">Все категории</option><option>Оформление</option><option>Прогноз</option><option>План</option><option>Подтверждено</option></select>
    <select aria-label="Сортировка"><option>По сумме</option><option>По дате</option></select>
    <a class="button small" download href="/api/revenue-forecast.xlsx">Excel · все</a></div>
    <section></section></details>`;
  const [input,day]=box.querySelectorAll('input'),[group,risk,team,category,sort]=box.querySelectorAll('select');
  const render=()=>{
    const rows=f.rows.filter(r=>(!team.value||r.team===team.value)&&(!category.value||r.conflictType===category.value)&&(!day.value||day.value===r.eta)&&
      [true,r.conflict,r.transferRisk>0||r.kind==='Перенос',r.plate==='—'][risk.selectedIndex]&&(!group.value||group.value===r.kind)&&
      [r.order,r.customer,r.route,r.plate,r.dispatcher].join(' ').toLowerCase().includes(input.value.toLowerCase().trim()))
      .sort((a,b)=>sort.selectedIndex?a.eta.localeCompare(b.eta):b.net-a.net);
    const total=rows.reduce((n,r)=>n+r.expected,0);
    const net=rows.reduce((n,r)=>n+r.net,0);
    const daily=f.daily.find(d=>d.date===day.value);
    const extra=daily&&!group.value&&!team.value&&!category.value&&!risk.selectedIndex&&!input.value?daily.extra:0;
    box.querySelector('section').innerHTML=`<p>Строк · ${rows.length} &nbsp; Ставки · ${rub(net)} &nbsp; В прогнозе · ${rub(total)}${extra?" + добор без заявок "+rub(extra)+" = "+rub(total+extra):""}</p>`+table(['Заказ','Клиент','ТС','В прогнозе','Категория','Отдел','Диспетчер','Действие','Конфликт','Блокировка, ₽','Выезд под подачу','Группа','Состояние','Перенос','История, шт.','Сумма','Вес','Риск','Маршрут','Погрузка','План','Оценка','Факт'],
      rows.map(r=>[r.order,r.customer,r.plate,rub(r.expected),r.conflictType,r.team,r.dispatcher||'—',r.action,r.conflict||'—',rub(r.blockedExpected),time(r.approachAt),r.kind,r.reason,
        r.kind==='Перенос'?'100%':r.sample>=5?Math.round(r.transferRisk*100)+'%':'—',r.sample,rub(r.net),Math.round(r.probability*100)+'%',
        rub(r.kind==='Перенос'?0:r.net-r.expected),r.route,time(r.start),time(r.plan),time(r.etaAt||r.actual),time(r.actual)]));
  };
  input.oninput=day.onchange=risk.onchange=team.onchange=category.onchange=group.onchange=sort.onchange=render;
  const panel=box.querySelector('details');
  if(dateFilter){
    day.value=dateFilter;
    group.value=kindFilter||'';
    panel.open=true;
    render();
  }
  panel.ontoggle=e=>{
    box.closest('dialog').style.width=e.target.open?'min(1240px,96vw)':'min(640px,94vw)';
    if(e.target.open)render();
  };
}
export function wireForecast(root,f){
  if(!f)return;
  for(const button of root.querySelectorAll('[data-revenue],[data-fc-date]'))button.onclick=async event=>{
    const {fcDate,fcKind}=button.dataset;
    event.stopPropagation();
    const modal=document.createElement('dialog');
    modal.className='revenue-calc';
    modal.style.cssText='width:min(640px,94vw);max-height:88dvh;overflow:auto;box-sizing:border-box;padding:20px;border:1px solid #80808066;border-radius:14px;color:inherit;background:var(--panel,Canvas);font-variant-numeric:tabular-nums';
    modal.innerHTML=`<form method="dialog" style="display:flex;justify-content:space-between;align-items:center">
      <strong>Расчёт · ${f.month}</strong><button class="button small">Закрыть</button></form>

      <div data-calc><article>${forecastBody(f)}</article><div data-register>Загрузка реестра…</div>
      <details><summary>Утренние снимки</summary><input type="date" aria-label="Дата снимка" max="${f.date}"><div></div></details></div>`;
    (document.fullscreenElement||document.body).append(modal);
    if(fcDate){
      modal.querySelector('strong').textContent=date(fcDate)+' · '+(fcKind||'Все рейсы')+' · без НДС';
      modal.querySelector('article').hidden=true;
      modal.style.width='min(1240px,96vw)';
    }
    modal.onclose=()=>modal.remove();
    modal.showModal();
    const picker=modal.querySelector('input[aria-label="Дата снимка"]');
    picker.onchange=async()=>{
      const key=picker.value;
      if(!key)return;
      try{
        const saved=await api('/api/revenue-forecast?date='+key);
        if(key===picker.value)picker.nextElementSibling.innerHTML=forecastBody(saved);
      }catch{picker.nextElementSibling.textContent='Снимок недоступен';}
    };
    const box=modal.querySelector('[data-register]');
    try{
      const latest=await api('/api/revenue-forecast?details=1');
      if(latest.forecast!==f.forecast||latest.fact!==f.fact||latest.conflicts!==f.conflicts||latest.version!==f.version){
        modal.querySelector('article').innerHTML='<p>Данные обновились после открытия отчёта.</p>'+forecastBody(latest);
      }
      register(box,latest,fcDate,fcKind);
    }catch{box.textContent='Реестр недоступен';}
  };
}
