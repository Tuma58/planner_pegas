import {api,escapeHtml as e} from './api.js';
const fmt=n=>n==null?'—':n.toLocaleString('ru-RU',{maximumFractionDigits:2});
const time=t=>new Date(t).toLocaleString('ru-RU',{timeZone:'Europe/Moscow',dateStyle:'short',timeStyle:'short'});
export function mileageJournal(el){
  const month=new Date(Date.now()+10800000).toISOString().slice(0,7);
  const end=new Date(Date.parse(month+'-01')-86400000).toISOString().slice(0,10);
  el.innerHTML=`<form><label>С <input type="date" name="from" required value="${end.slice(0,7)}-01"></label>
    <label>по <input type="date" name="to" required value="${end}"></label>
    <button>Обновить</button></form>
    <p><input placeholder="Госномер" type="search" aria-label="Госномер">
    <select aria-label="Состояние"><option value="all">Все проверки</option><option value="missing">Нет данных</option>
    <option value="estimated">Оценка</option><option value="restored">Восстановлено</option>
    <option value="repair">Ремонт</option><option value="pl">Путевые листы</option></select></p>
    <div data-result></div>`;
  const form=el.querySelector('form'),out=el.querySelector('[data-result]'),q=el.querySelector('[type=search]'),mode=el.querySelector('select');
  let seq=0,data;
  function render(){
    if(!data)return;
    const list=data.rows.filter(r=>r.plate.toLowerCase().includes(q.value.toLowerCase().trim()));
    const restored=r=>['CAN Pilot','Трек Pilot'].includes(r.source);
    const rows=list.filter(r=>mode.value==='all'||mode.value===r.quality||
      mode.value==='restored'&&restored(r)||mode.value==='repair'&&r.repair||mode.value==='pl'&&r.pl.length);
    const groups=new Map();
    for(const r of rows){
      if(!groups.has(r.plate))groups.set(r.plate,[]);
      groups.get(r.plate).push(r);
    }
    out.innerHTML=`<p>${data.from} — ${data.to} МСК. Без данных <b>${list.filter(r=>r.quality==='missing').length}</b> · оценка <b>${list.filter(r=>r.quality==='estimated').length}</b> · восстановлено <b>${list.filter(restored).length}</b>.</p>
      <p>Пробег ПЛ относится ко всему интервалу выезда. Не суммируйте его по дням. Ремонт не подтверждает стоянку.</p>
      ${[...groups].sort(([a],[b])=>a.localeCompare(b,'ru')).map(([plate,days])=>`<details><summary>${e(plate)} · ${days.length} дн.</summary>
      ${days.map(r=>`<p><b>${r.day} · ${fmt(r.km)} км</b> · ${e(r.source)} · ${e(r.reason||'')}
      <br>${e([r.repair?'Есть ремонт':'',...r.notes].filter(Boolean).join(' · '))}
      ${r.checked?`<br>Архив Pilot · ${time(r.checked*1000)} · попыток ${r.attempts} · ${e(r.result)}`:''}
      ${r.pl.map(b=>`<br>ПЛ ${e(b.number)} · ${time(b.start)} — ${time(b.end)} · ${fmt(b.km)} км · ${e(b.comparison)}`).join('')}</p>`).join('')}</details>`).join('')||'Нет совпадений'}`;
  }
  async function load(){
    const n=++seq;
    data=null;out.textContent='Проверяем пробег…';
    try{
      const answer=await api('/api/resource-stats/mileage-journal?'+new URLSearchParams(new FormData(form)));
      if(n===seq){data=answer;render()}
    }catch(err){if(n===seq)out.textContent=err.message}
  }
  form.onsubmit=ev=>{ev.preventDefault();load()};
  q.oninput=mode.onchange=render;
  load();
}
