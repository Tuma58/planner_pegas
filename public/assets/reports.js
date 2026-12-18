// Печатные отчёты — перенос reportDoc из прототипа ТК 21 (6 видов).
// Экономика и утилизация — с сервера (/api/reports), разрез по клиентам и
// отклонённые — по данным bootstrap, история — /api/periods/history.
import { api, escapeHtml, formatDateTime, routeLabel } from './api.js';
import { pipelineStep, waitingLabel } from './pipeline.js';

export const REPORT_TITLES = {
  summary: 'Сводный отчёт руководителя',
  staff: 'Показатели сотрудников',
  deviations: 'Отклонения конвейера',
  econ: 'Экономика по типам ТС',
  clients: 'Экономика по клиентам',
  rejected: 'Отклонённые рейсы',
  drivers: 'Водители: профиль и дисциплина',
  'client-fleet': 'Машино-ёмкость клиентов',
  'dispatch-shift': 'Смена диспетчерской: план/факт',
  execution: 'Контроль выполнения рейсов',
  vehicles: 'Аналитика по сцепкам',
  conflicts: 'История конфликтов',
  'rejected-orders': 'Реестр заявок',
  'resource-day': 'Ресурс за день',
  'ops-period': 'Эксплуатация за период',
  history: 'История отчётных периодов'
};

const rub = value => `${Math.round(Number(value || 0)).toLocaleString('ru-RU')} ₽`;

// Обработчики отчёта «Показатели сотрудников»: селект должности (admin).
// Вызывается из openReport после вставки разметки в модал.
export function wireReport(kind, { reopen }) {
  // «Эксплуатация за период»: выбор периода прямо в окне (заказ 17.11 —
  // пикер хаба неочевиден) и PDF-презентация с сервера.
  if (kind === 'ops-period') {
    document.getElementById('opReload')?.addEventListener('click', () => {
      const from = document.getElementById('opFrom')?.value;
      const to = document.getElementById('opTo')?.value;
      if (from && to && to >= from) reopen(from, to);
    });
    document.getElementById('opPdf')?.addEventListener('click', event => {
      const { from, to } = event.currentTarget.dataset;
      window.location.assign(`/reports/ops-period/pdf?from=${from}&to=${to}`);
    });
    return;
  }
  // Отчёт водителей: кнопка «💾 Сохранить в PDF» — файл с сервера
  // (CSP запрещает инлайн-обработчики, вешаем здесь).
  if (kind === 'drivers') {
    document.getElementById('drvPdf')?.addEventListener('click', event => {
      const { from, to } = event.currentTarget.dataset;
      window.location.assign(`/reports/drivers/pdf?from=${from}&to=${to}`);
    });
    return;
  }
  if (kind !== 'staff') return;
  document.querySelectorAll('[data-staff-role]').forEach(select =>
    select.addEventListener('change', async () => {
      try {
        await api(`/api/admin/users/${select.dataset.staffRole}/job-role`, {
          method: 'PATCH', body: JSON.stringify({ jobRole: select.value }) });
        reopen();
      } catch (error) {
        const { toast } = await import('./api.js');
        toast(error.message, 'error');
      }
    }));
}
const pct = (value, digits = 1) => value == null ? '—' : `${(value * 100).toFixed(digits)}%`;
const isIP = name => /(?<![\p{L}\p{N}])ИП(?![\p{L}\p{N}])/iu.test(String(name || ''));
// Льготная ставка: ИП по имени или галочка «НДС 7% по договору» в карточке
// клиента (список в settings.calculation.vat7Customers).
const isLowVat = (name, calc) => isIP(name) || (calc?.vat7Customers || [])
  .includes(String(name || '').toLowerCase().replace(/\s+/g, ' ').trim());
const fmtDay = iso => new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', timeZone: 'UTC' })
  .format(new Date(`${iso}T12:00:00Z`));

const inRange = (trip, from, to) =>
  trip.ends_at >= `${from}T00:00:00` && trip.ends_at < `${to}T23:59:59` &&
  Date.parse(trip.ends_at) >= Date.parse(`${from}T00:00:00Z`) &&
  Date.parse(trip.ends_at) < Date.parse(`${to}T00:00:00Z`);

// Экономика по клиентам — клиентская свёртка по правилам ТК 21 (НДС ИП 7%).
function econByClient(data, from, to) {
  const calculation = data.settings.calculation;
  const map = new Map();
  data.trips.filter(trip => trip.status !== 'rejected' && inRange(trip, from, to)).forEach(trip => {
    const vat = trip.cash ? 0 : isLowVat(trip.customer_name, calculation)
      ? Number(calculation.individualEntrepreneurVatRate ?? 0.07)
      : Number(calculation.vatRate ?? 0.22);
    const net = Number(trip.revenue_vat) / (1 + vat);
    const days = Math.max(0, (Date.parse(trip.ends_at) - Date.parse(trip.starts_at)) / 86_400_000);
    const variable = (Number(trip.distance_km) + Number(trip.empty_km || 0)) *
      (Number(calculation.costPerKm || 0) + Number(calculation.insuranceAndRoadsPerKm || 0)) +
      days * (Number(calculation.driverPerTripDay || 0) + Number(calculation.refrigerationPerTripDay || 0));
    const item = map.get(trip.customer_name) || { customer: trip.customer_name, trips: 0, revenue: 0, profit: 0 };
    item.trips += 1;
    item.revenue += net;
    item.profit += net - variable;
    map.set(trip.customer_name, item);
  });
  return [...map.values()].map(item => ({ ...item, margin: item.revenue ? item.profit / item.revenue : 0 }))
    .sort((a, b) => b.revenue - a.revenue);
}

// Отклонения конвейера: несвоевременная обработка на каждом этапе.
// Нормативы — из регламентов ролей; событие попадает в период по моменту,
// когда норматив должен был быть выполнен. Чистая функция для тестов.
const devTs = value => value ? Date.parse(String(value).includes('T')
  ? value : `${String(value).replace(' ', 'T')}Z`) : NaN;
export function deviationsFor(data, fromMs, toMs, nowMs = Date.now()) {
  const HOUR = 3_600_000;
  const inPeriod = ms => Number.isFinite(ms) && ms >= fromMs && ms < toMs;
  const trips = (data.trips || []).filter(trip => trip.status !== 'rejected');
  const orders = (data.orders || []).filter(order => order.status !== 'cancelled' && !order.deleted_at);
  const lag = (doneMs, dueMs) => (Number.isFinite(doneMs) ? doneMs : nowMs) - dueMs;

  const confirmSlow = trips.filter(trip => inPeriod(devTs(trip.created_at)))
    .map(trip => ({ trip, ms: lag(devTs(trip.logist_confirmed_at), devTs(trip.created_at) + HOUR) }))
    .filter(item => item.ms > 0 && (item.trip.logist_confirmed_at ||
      ['plan'].includes(item.trip.status)));
  const lateOnline = trips.filter(trip => inPeriod(Date.parse(trip.starts_at)))
    .map(trip => ({ trip, ms: lag(devTs(trip.on_line_at), Date.parse(trip.starts_at) + HOUR / 2) }))
    .filter(item => item.ms > 0 && (item.trip.on_line_at || item.trip.status === 'plan'));
  const expiredNoVehicle = orders.filter(order => !order.trip_id &&
    Number(order.stage) === 1 && inPeriod(Date.parse(order.window_to)) &&
    Date.parse(order.window_to) < nowMs)
    .map(order => ({ order, ms: nowMs - Date.parse(order.window_to) }));
  const salesSlow = orders.filter(order => inPeriod(devTs(order.created_at)))
    .map(order => ({ order, ms: lag(devTs(order.confirmed_at), devTs(order.created_at) + 4 * HOUR) }))
    .filter(item => item.ms > 0 && (item.order.confirmed_at || Number(item.order.stage) === 0));
  const lateUnload = trips.filter(trip => trip.unloaded_at && inPeriod(Date.parse(trip.ends_at)))
    .map(trip => ({ trip, ms: devTs(trip.unloaded_at) - Date.parse(trip.ends_at) }))
    .filter(item => item.ms > 2 * HOUR);
  return { confirmSlow, lateOnline, expiredNoVehicle, salesSlow, lateUnload };
}

export async function buildReport(kind, from, to, data) {
  // «Ресурс за день» (ТЗ Базуева 16.11): свой лёгкий срез без денег —
  // общий /api/reports ему не нужен. Дата отчёта — поле «с» периода.
  if (kind === 'resource-day') {
    const rd = await api(`/api/reports/resource-day?date=${from}`);
    const catRows = rd.order
      .filter(key => rd.counters[key])
      .map(key => `<h4>${escapeHtml(rd.titles[key])} <span class="scount">${rd.counters[key]}</span></h4>
        <table class="rtable bi-table"><thead><tr><th>Сцепка</th><th>Водитель</th><th>Тип</th><th>Что именно</th></tr></thead>
        <tbody>${rd.rows.filter(row => row.category === key).map(row =>
    `<tr><td class="mono">${escapeHtml(row.plate)}${row.trailer ? ` / ${escapeHtml(row.trailer)}` : ''}</td>
          <td>${escapeHtml(row.driver || '—')}</td><td>${escapeHtml(row.type || '')}</td>
          <td>${escapeHtml(row.detail || '')}</td></tr>`).join('')}</tbody></table>`).join('');
    return `<h3>🚛 Ресурс за день · ${fmtDay(rd.day)}</h3>
      <div class="rsums">
        <span class="rsum">Парк: <b>${rd.fleet}</b>${rd.fleet !== rd.fleetWork ? ` <small class="muted">(в работе ${rd.fleetWork})</small>` : ''}</span>
        ${rd.order.map(key => rd.counters[key]
    ? `<span class="rsum">${escapeHtml(rd.titles[key])}: <b>${rd.counters[key]}</b></span>` : '').join('')}</div>
      <div class="geohint">Срез за МСК-сутки ${fmtDay(rd.day)} (дата «с» в выборе периода). Категория машины — по
        главному занятию дня: рейс главнее ремонта, ремонт главнее пересменки. «Простой без
        оформления» — машина в работе парка, но за день ни рейса, ни диспозиции.</div>
      ${catRows || '<p class="muted">Парк пуст.</p>'}`;
  }
  // «Эксплуатация за период» (заказ руководителя 17.11): свой эндпоинт,
  // деньги сервер добавляет только уровню «все».
  if (kind === 'ops-period') {
    const d = await api(`/api/reports/ops-period?from=${from}&to=${to}`);
    const mdWork = d.md.work ?? (d.md.sum.line + (d.md.sum.transfer || 0));
    const planPct = d.md.plan ? Math.round(mdWork / d.md.plan * 1000) / 10 : 0;
    const perDay = value => d.days.length ? Math.round(value / d.days.length * 10) / 10 : 0;
    const lossParts = ['repair', 'no_driver', 'idle', 'shift', 'reserve']
      .filter(key => d.md.sum[key])
      .map(key => `${escapeHtml(d.titles[key])} <b>${d.md.sum[key]}</b> <small class="muted">(~${perDay(d.md.sum[key])}/день)</small>`);
    const attByDay = new Map(d.attendance.map(a => [a.day, a]));
    const dayRows = d.days.map(({ day, counters, fleetWork }) => {
      const a = attByDay.get(day) || {};
      return `<tr><td>${fmtDay(day)}</td><td class="num"><b>${counters.line}</b></td>
        <td class="num">${counters.transfer || 0}</td>
        <td class="num">${counters.repair}</td><td class="num">${counters.shift}</td>
        <td class="num">${counters.no_driver}</td><td class="num">${counters.idle}</td>
        <td class="num">${fleetWork}</td>
        <td class="num">${a.present ?? '—'}</td><td class="num">${a.sick ?? '—'}</td>
        <td class="num">${a.unmarked ? `<span class="pg-warn2">${a.unmarked}</span>` : (a.unmarked ?? '—')}</td></tr>`;
    }).join('');
    const turnoverRows = (d.turnover?.byMonth || []).map(m =>
      `<tr><td>${escapeHtml(m.month)}</td><td class="num">${m.hired}</td><td class="num">${m.fired}</td>
       <td class="num">${m.turnoverPct > (d.turnover.targetPct || 0) ? `<b class="pg-warn2">${m.turnoverPct}%</b>` : `${m.turnoverPct}%`}</td></tr>`).join('');
    const firedRows = (d.turnover?.recentFired || []).slice(0, 12).map(f =>
      `<tr><td>${escapeHtml(f.name)}</td><td>${fmtDay(f.firedOn)}</td>
       <td class="num">${f.tenureDays != null ? (f.tenureDays < 90 ? `<b class="pg-warn2">${f.tenureDays}</b>` : f.tenureDays) : '—'}</td>
       <td>${escapeHtml(f.reason || '')}</td></tr>`).join('');
    const inc = d.incidents;
    return `<h3>🚛 Эксплуатация за период · ${fmtDay(d.from)} — ${fmtDay(d.to)}</h3>
      <div class="bi-actions no-print" style="margin:2px 0 10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <label class="muted">Период:</label>
        <input type="date" id="opFrom" value="${d.from}"> — <input type="date" id="opTo" value="${d.to}">
        <button type="button" class="button ghost small" id="opReload">⟳ Пересчитать</button>
        <button type="button" class="button small" id="opPdf" data-from="${d.from}" data-to="${d.to}">📑 Презентация (PDF)</button>
      </div>
      <div class="rsums">
        <span class="rsum">Машино-дни план: <b>${d.md.plan}</b></span>
        <span class="rsum">В работе: <b>${mdWork}</b> <small class="muted">(${planPct}% · линия ${d.md.sum.line}${d.md.sum.transfer ? ` + перегоны ${d.md.sum.transfer}` : ''})</small></span>
        <span class="rsum">Потеряно: <b>${d.md.lost}</b></span>
        ${d.money ? `<span class="rsum">Нетто периода: <b>${rub(d.money.net)}</b></span>
        <span class="rsum">₽/машино-день линии: <b>${rub(d.money.perLineDay)}</b></span>
        <span class="rsum">Цена потерь: <b class="pg-warn2">${rub(d.money.lost)}</b></span>` : ''}</div>
      <div class="geohint">План = рабочий парк каждого дня периода (без выведенных); категории — канон «Ресурса за день»
        (рейс главнее ремонта, ремонт главнее пересменки). ${d.money ? 'Цена потерь — живой норматив периода: нетто выгрузок на машино-день линии, не зашитая ставка.' : ''}</div>
      ${d.goals ? `<h4>Против целей отдела <small class="muted">— «Цели и задачи», живые метрики за период</small></h4>
      <table class="rtable bi-table"><thead><tr><th></th><th>Показатель</th><th class="num">Факт</th><th class="num">Цель</th><th>Статус</th></tr></thead>
      <tbody>${d.goals.items.map(item => {
      const m = item.metric || {};
      const toneLabel = { ok: '✅ в цели', near: '🟡 рядом', miss: '🔴 мимо', info: 'справочно', none: '—' }[m.tone] || '—';
      return `<tr><td>${item.kind === 'dept' ? '<b>Цель отдела</b>' : 'Задача'}: ${escapeHtml(item.title)}</td>
        <td>${escapeHtml(m.label || '')}</td>
        <td class="num"><b>${m.value ?? '—'}</b>${m.unit && m.value != null ? ` ${escapeHtml(m.unit)}` : ''}</td>
        <td class="num">${m.target ?? '—'}</td>
        <td>${m.tone === 'miss' ? `<b class="pg-warn2">${toneLabel}</b>` : toneLabel}</td></tr>`;
    }).join('')}</tbody></table>
      <p class="muted">Каскад за период (канон «Сводного отчёта»): КТГ ${d.goals.cascade.ktg ?? '—'} · КВЛ ${d.goals.cascade.kvl ?? '—'} · КИП ${d.goals.cascade.kip ?? '—'} · КЭИП ${d.goals.cascade.keip ?? '—'}.</p>` : ''}
      <h4>Потери по причинам <small class="muted">— машино-дни</small></h4>
      <p>${lossParts.join(' · ') || '<span class="muted">потерь нет</span>'}</p>
      ${d.staff ? `<h4>Штат водителей</h4>
      <div class="rsums">
        <span class="rsum">Всего: <b>${d.staff.headcount ?? '—'}</b>${d.staff.headcountAvg ? ` <small class="muted">(в среднем за период ${(Math.round(d.staff.headcountAvg * 10) / 10).toLocaleString('ru-RU')})</small>` : ''}</span>
        <span class="rsum">Принято: <b>${d.staff.hired ?? '—'}</b></span>
        <span class="rsum">Уволено: <b>${d.staff.fired ?? '—'}</b></span>
        <span class="rsum">Больничных, чел.-дней: <b>${d.staff.sickDays}</b></span>
        ${d.staff.turnoverPct != null ? `<span class="rsum">Текучесть периода: ${d.turnover?.targetPct != null && d.staff.turnoverPct > d.turnover.targetPct ? `<b class="pg-warn2">${d.staff.turnoverPct}%</b>` : `<b>${d.staff.turnoverPct}%</b>`}${d.turnover?.targetPct != null ? ` <small class="muted">(цель ${d.turnover.targetPct}%/мес)</small>` : ''}</span>` : ''}</div>` : ''}
      <h4>По дням</h4>
      <table class="rtable bi-table"><thead><tr><th>День</th><th class="num">На линии</th><th class="num">Перегон</th><th class="num">Ремонт</th>
        <th class="num">Пересм.</th><th class="num">Без экип.</th><th class="num">Простой</th><th class="num">Парк</th>
        <th class="num">Явка</th><th class="num">Больничный</th><th class="num">Нет отметки</th></tr></thead><tbody>${dayRows}</tbody></table>
      ${d.staffing != null ? `<p class="muted">Укомплектованность: <b>${(Math.round(d.staffing * 100) / 100).toLocaleString('ru-RU')}</b> экипажа на машину${d.staffingTarget ? ` при цели ${d.staffingTarget}` : ''}.</p>` : ''}
      ${turnoverRows ? `<h4>Текучесть <small class="muted">— месяцы, пересекающие период · цель ${d.turnover.targetPct}%/мес</small></h4>
      <table class="rtable bi-table"><thead><tr><th>Месяц</th><th class="num">Нанято</th><th class="num">Уволено</th><th class="num">Текучесть</th></tr></thead>
        <tbody>${turnoverRows}</tbody></table>` : ''}
      ${firedRows ? `<h4>Уволенные в период <small class="muted">— стаж меньше 90 дней подсвечен</small></h4>
      <table class="rtable bi-table"><thead><tr><th>Водитель</th><th>Дата</th><th class="num">Стаж, дн</th><th>Причина</th></tr></thead>
        <tbody>${firedRows}</tbody></table>` : ''}
      ${inc ? `<h4>Внештатки периода</h4>
      <div class="rsums"><span class="rsum">Акты: <b>${inc.counts.act}</b></span>
        <span class="rsum">Возвраты: <b>${inc.counts.return}</b> <small class="muted">(закрыто ${inc.returnsClosed})</small></span>
        <span class="rsum">Опоздания ручные: <b>${inc.counts.late}</b></span>
        <span class="rsum">Авто-опоздания &gt;1 ч: <b>${inc.autoLate}</b></span>
        <span class="rsum">Возвратов открыто сейчас: <b>${inc.openReturns.length}</b></span></div>` : ''}`;
  }
  const report = await api(`/api/reports?from=${from}&to=${to}`);
  const u = report.utilization;
  const md = u.machineDays;
  let body = '';

  const typeRows = mapRow => report.byVehicleType.map(mapRow).join('');
  const rejectedTrips = data.trips
    .filter(trip => trip.status === 'rejected' && inRange(trip, from, to))
    .sort((a, b) => a.starts_at.localeCompare(b.starts_at));

  if (kind === 'summary') {
    body = `<div class="rsums">
        <span class="rsum">КТГ: <b>${pct(u.ktg)}</b></span><span class="rsum">КВЛ: <b>${pct(u.kvl, 2)}</b></span>
        <span class="rsum">КИП: <b>${pct(u.kip)}</b></span><span class="rsum">В работе: <b>${pct(u.overall)}</b></span></div>
      <div class="rsums">
        <span class="rsum">Выручка б.НДС: <b>${rub(report.netRevenue)}</b></span>
        <span class="rsum">Марж. доход: <b>${rub(report.contribution)}</b></span>
        <span class="rsum">Постоянные: <b>${rub(report.fixed)}</b>${report.fixed ? '' : ' <small class="muted">(ставки лизинга/накладных не заданы — Настройки→Калькуляция)</small>'}</span>
        <span class="rsum">Опер. прибыль: <b>${rub(report.operationalProfit)}</b></span>
        <span class="rsum">Опер. маржа: <b>${pct(report.operationalMargin)}</b></span>
        <span class="rsum">Упущено: <b>${rub(u.lostProfit)}</b></span></div>
      <h4>Экономика по типам ТС</h4>
      <table class="rtable bi-table"><thead><tr><th>Тип</th><th class="num">Рейсов</th><th class="num">Машин</th><th class="num">Выручка б.НДС</th><th class="num">Опер. прибыль</th><th class="num">Опер. маржа</th></tr></thead>
        <tbody>${typeRows(row => `<tr><td>${escapeHtml(row.vehicleType)}</td><td class="num">${row.trips}</td><td class="num">${row.vehicles}</td>
          <td class="num">${rub(row.netRevenue)}</td><td class="num">${rub(row.operationalProfit)}</td>
          <td class="num">${row.netRevenue ? pct(row.operationalProfit / row.netRevenue) : '—'}</td></tr>`) ||
          '<tr><td colspan=6>Нет рейсов за период</td></tr>'}</tbody></table>
      <h4>Отклонённые рейсы за период: ${rejectedTrips.length}</h4>
      <table class="rtable bi-table"><thead><tr><th>ТС</th><th>Маршрут</th><th>Начало</th><th>Причина</th></tr></thead>
        <tbody>${rejectedTrips.map(trip => `<tr><td class="mono">${escapeHtml(trip.vehicle_plate || '')}</td>
          <td>${escapeHtml(routeLabel(trip))}</td><td>${formatDateTime(trip.starts_at)}</td>
          <td>${escapeHtml(trip.rejection_reason || '—')}</td></tr>`).join('') ||
          '<tr><td colspan=4>Отклонённых нет</td></tr>'}</tbody></table>`;
  } else if (kind === 'deviations') {
    const fromMs = Date.parse(`${from}T00:00:00Z`);
    const toMs = Date.parse(`${to}T00:00:00Z`);
    const d = deviationsFor(data, fromMs, toMs);
    const lagLabel = ms => ms >= 86_400_000 ? `${Math.round(ms / 86_400_000 * 10) / 10} сут`
      : `${Math.round(ms / 3_600_000 * 10) / 10} ч`;
    const open = item => item ? '' : ' <span class="badge bad">не сделано до сих пор</span>';
    const section = (title, hint, rows, cols) => `<h4>${title} <span class="scount">${rows.length}</span></h4>
      <p class="geohint">${hint}</p>
      ${rows.length ? `<table class="rtable bi-table"><thead><tr>${cols.map(c => `<th>${c}</th>`).join('')}</tr></thead>
        <tbody>${rows.join('')}</tbody></table>` : '<p class="muted">Отклонений нет.</p>'}`;
    const total = d.confirmSlow.length + d.lateOnline.length + d.expiredNoVehicle.length +
      d.salesSlow.length + d.lateUnload.length;
    body = `<div class="rsums">
        <span class="rsum">Всего отклонений: <b>${total}</b></span>
        <span class="rsum">Логист: <b>${d.confirmSlow.length + d.expiredNoVehicle.length}</b></span>
        <span class="rsum">Диспетчер: <b>${d.lateOnline.length}</b></span>
        <span class="rsum">Планирование: <b>${d.salesSlow.length}</b></span>
        <span class="rsum">Дорога/клиент: <b>${d.lateUnload.length}</b></span></div>
      <div class="geohint">Несвоевременная обработка на каждом этапе конвейера за период.
        Нормативы — из регламентов: подтверждение логиста 1 ч, вывод на линию — к плановому
        времени (+30 мин), подтверждение планированием 4 ч.
        Для отчёта «за смену» задайте период в один день.</div>
      ${section('Логист · подтверждение назначения дольше 1 часа',
        'Пока назначение не подтверждено, диспетчер не готовит выход.',
        d.confirmSlow.map(({ trip, ms }) => `<tr><td>${escapeHtml(routeLabel(trip))} · ${escapeHtml(trip.customer_name || '')}</td>
          <td class="mono">${escapeHtml(trip.vehicle_plate || '')}</td>
          <td>${formatDateTime(trip.created_at)}</td>
          <td class="num danger">+${lagLabel(ms)}${open(trip.logist_confirmed_at)}</td></tr>`),
        ['Рейс', 'ТС', 'Назначен', 'Сверх норматива'])}
      ${section('Логист · окно погрузки истекло без назначения ТС',
        'Заявка стояла в очереди, пока окно не закрылось, — потребность потеряна или требует нового окна.',
        d.expiredNoVehicle.map(({ order, ms }) => `<tr><td>${order.order_no ? `№ ${escapeHtml(order.order_no)} · ` : ''}${escapeHtml(order.customer_name)}</td>
          <td>${escapeHtml(routeLabel(order))}</td>
          <td>${formatDateTime(order.window_to)}</td>
          <td class="num danger">${lagLabel(ms)} назад</td></tr>`),
        ['Заявка', 'Маршрут', 'Окно закрылось', 'Как давно'])}
      ${section('Диспетчер · поздний вывод на линию (позже плана на 30+ мин)',
        'От фактического времени выхода считаются опоздания по всему рейсу.',
        d.lateOnline.map(({ trip, ms }) => `<tr><td>${escapeHtml(routeLabel(trip))} · ${escapeHtml(trip.customer_name || '')}</td>
          <td class="mono">${escapeHtml(trip.vehicle_plate || '')}</td>
          <td>${formatDateTime(trip.starts_at)}</td>
          <td class="num danger">+${lagLabel(ms)}${open(trip.on_line_at)}</td></tr>`),
        ['Рейс', 'ТС', 'Плановый выход', 'Задержка'])}
      ${section('Планирование · подтверждение заявки дольше 4 часов',
        'Заявка внесена, но не подтверждена — конвейер не начинается (порог 4 ч).',
        d.salesSlow.map(({ order, ms }) => `<tr><td>${order.order_no ? `№ ${escapeHtml(order.order_no)} · ` : ''}${escapeHtml(order.customer_name)}</td>
          <td>${escapeHtml(routeLabel(order))}</td>
          <td>${formatDateTime(order.created_at ? String(order.created_at).replace(' ', 'T') + 'Z' : order.window_from)}</td>
          <td class="num danger">+${lagLabel(ms)}${open(order.confirmed_at)}</td></tr>`),
        ['Заявка', 'Маршрут', 'Внесена', 'Сверх норматива'])}
      ${section('Дорога/клиент · выгрузка позже расчётной более чем на 2 часа',
        'Справочно: причина может быть в дороге, погрузке или клиенте — материал для разбора.',
        d.lateUnload.map(({ trip, ms }) => `<tr><td>${escapeHtml(routeLabel(trip))} · ${escapeHtml(trip.customer_name || '')}</td>
          <td class="mono">${escapeHtml(trip.vehicle_plate || '')}</td>
          <td>${formatDateTime(trip.ends_at)}</td>
          <td class="num danger">+${lagLabel(ms)}</td></tr>`),
        ['Рейс', 'ТС', 'Расчётная выгрузка', 'Опоздание'])}`;
  } else if (kind === 'staff') {
    const staff = await api(`/api/reports/staff?from=${from}&to=${to}`);
    const isAdmin = (data.user.permissions || []).includes('users:write');
    const num = value => Number(value || 0) || '·';
    const fmtPlan = (key, value) => key === 'ordersSum' ? rub(value) : Math.round(value);
    const pctBadge = (fact, plan) => {
      if (!plan) return '<span class="muted">—</span>';
      const pct = Math.round(fact / plan * 100);
      const tone = pct >= 100 ? 'ok' : pct >= 70 ? 'warn' : 'bad';
      return `<span class="badge ${tone}">${pct}%</span>`;
    };
    const roleSelect = row => isAdmin ? `<select data-staff-role="${row.userId}" title="Должность для отчётности — на права не влияет">
        <option value="">— должность —</option>
        ${Object.entries(staff.plans).map(([key, plan]) =>
          `<option value="${key}" ${row.jobRole === key ? 'selected' : ''}>${plan.label}</option>`).join('')}
      </select>` : '';
    // План = норматив на активный день × активные дни сотрудника в периоде.
    const section = (roleKey, plan) => {
      const rows = staff.items.filter(row => row.jobRole === roleKey);
      if (!rows.length) return '';
      return `<h4>${plan.label} <span class="scount">${rows.length}</span></h4>
        <table class="rtable bi-table"><thead><tr><th>Сотрудник</th><th class="num">Дней</th>
          ${plan.metrics.map(([, label]) => `<th class="num" colspan="3">${label}</th>`).join('')}
          <th class="num">Всего действий</th>${isAdmin ? '<th></th>' : ''}</tr>
          <tr><th></th><th></th>${plan.metrics.map(() =>
            '<th class="num">факт</th><th class="num">план</th><th class="num">%</th>').join('')}
          <th></th>${isAdmin ? '<th></th>' : ''}</tr></thead>
        <tbody>${rows.map(row => `<tr><td>${escapeHtml(row.name)}</td>
          <td class="num">${num(row.activeDays)}</td>
          ${plan.metrics.map(([key, , norm]) => {
            const fact = Number(row[key] || 0);
            const target = norm * Number(row.activeDays || 0);
            return `<td class="num"><b>${key === 'ordersSum' ? rub(fact) : num(fact)}</b></td>
              <td class="num muted">${target ? fmtPlan(key, target) : '—'}</td>
              <td class="num">${pctBadge(fact, target)}</td>`;
          }).join('')}
          <td class="num">${num(row.total)}</td>
          ${isAdmin ? `<td>${roleSelect(row)}</td>` : ''}</tr>`).join('')}</tbody></table>`;
    };
    const unassigned = staff.items.filter(row => !row.jobRole);
    // Назначение должностей — заметным блоком в начале отчёта (только admin):
    // селекты в хвостах широких таблиц легко не заметить.
    const rolesPanel = isAdmin ? `<details class="staff-roles" ${unassigned.length ? 'open' : ''}>
      <summary><b>👥 Назначение должностей</b> · без должности: ${unassigned.length} из ${staff.items.length}
        <small class="muted">(на права не влияет — только нормативы план/факта)</small></summary>
      <div class="staff-roles-grid">${staff.items.map(row =>
        `<label class="staff-role-row"><span>${escapeHtml(row.name)}</span>${roleSelect(row)}</label>`).join('')}</div>
    </details>` : '';
    // План-факт смен офиса (этап 3 «Сотрудников», 08.10): график из
    // карточек против входов в планер.
    const officePanel = (staff.officeShifts || []).length ? `<h4>📅 Смены офиса (по графику из карточек)</h4>
      <p class="geohint">План — график смен в карточке сотрудника («Сотрудники»),
        факт — вход в планер в день смены (ночная засчитывается и входом
        следующим утром). Пропуск ≠ прогул: сначала проверьте, вёлся ли график.</p>
      <table class="rtable bi-table"><thead><tr><th>Сотрудник</th><th>Должность</th>
        <th class="num">Смен (Д/Н)</th><th class="num">Подтверждено входом</th><th>Пропуски</th></tr></thead>
      <tbody>${staff.officeShifts.map(row => {
    const pct = row.planned ? Math.round(row.confirmed / row.planned * 100) : 0;
    return `<tr><td>${escapeHtml(row.name)}</td><td>${escapeHtml(row.jobRole || '—')}</td>
        <td class="num">${row.planned} <small class="muted">(${row.day}/${row.night})</small></td>
        <td class="num"><span class="badge ${pct >= 90 ? 'ok' : pct >= 60 ? 'warn' : 'bad'}">${row.confirmed} · ${pct}%</span></td>
        <td>${row.missedDays.length ? row.missedDays.map(day => `${day.slice(8)}.${day.slice(5, 7)}`).join(', ') : '<span class="muted">—</span>'}</td></tr>`;
  }).join('')}</tbody></table>` : '';
    const freshRows = staff.items.filter(row => row.factMarks);
    const freshPanel = freshRows.length ? `<h4>🕐 Свежесть отметок контроля</h4>
      <p class="geohint">Разница между временем факта и моментом его внесения в планер.
        «В моменте» — до 30 минут: живой контроль. Большая медиана — факты
        оформляются задним числом, аварии и опоздания система видит с опозданием.</p>
      <table class="rtable bi-table"><thead><tr><th>Сотрудник</th><th class="num">Отметок</th>
        <th class="num">В моменте</th><th class="num">Медиана запаздывания</th></tr></thead>
      <tbody>${freshRows.sort((a, b) => (b.factRealtime / b.factMarks) - (a.factRealtime / a.factMarks))
        .map(row => { const pctRt = Math.round(row.factRealtime / row.factMarks * 100);
          return `<tr><td>${escapeHtml(row.name)}</td><td class="num">${row.factMarks}</td>
          <td class="num"><b class="${pctRt >= 50 ? 'ok' : pctRt >= 20 ? '' : 'bad'}">${pctRt}%</b></td>
          <td class="num">${row.factLagMedianH} ч</td></tr>`; }).join('')}</tbody></table>` : '';
    const logistRows = staff.items.filter(row => row.assignOrders >= 5);
    const logistPanel = logistRows.length ? `<h4>🧭 Логисты: точность и стыковка</h4>
      <p class="geohint">«С первого раза» — заявка назначена одним действием, без переназначений
        (переделка = двойная работа всей цепочки). «Зазор стыковки» — медиана ожидания машины
        между предыдущим рейсом и назначенным: чем плотнее, тем больше маржи с машино-дня.</p>
      <table class="rtable bi-table"><thead><tr><th>Логист</th><th class="num">Заявок</th>
        <th class="num">С первого раза</th><th class="num">Зазор стыковки (медиана)</th></tr></thead>
      <tbody>${logistRows.sort((a, b) => (b.assignFirstTryPct || 0) - (a.assignFirstTryPct || 0))
        .map(row => `<tr><td>${escapeHtml(row.name)}</td><td class="num">${row.assignOrders}</td>
          <td class="num"><b class="${row.assignFirstTryPct >= 70 ? 'ok' : row.assignFirstTryPct >= 55 ? '' : 'bad'}">${row.assignFirstTryPct}%</b></td>
          <td class="num">${row.assignGapMedianH != null ? `${row.assignGapMedianH} ч <small class="muted">(${row.assignGapCount} стыков)</small>` : '—'}</td></tr>`).join('')}</tbody></table>` : '';
    // Этап 3 Ресурса (24.09): сверхвахта водителей к доплате — дни РВ
    // из табеля (работал, когда по плану графика — отдых).
    const overworkPanel = (staff.overworkDrivers || []).length
      ? `<h4>🚚 Водители: сверхвахта к доплате (РВ)</h4>
        <table class="rtable bi-table"><thead><tr><th>Водитель</th><th>ТС</th>
          <th class="num">Дней РВ</th><th class="num">Всего рабочих</th></tr></thead>
        <tbody>${staff.overworkDrivers.slice(0, 25).map(row => `<tr>
          <td>${escapeHtml(row.name.slice(0, 30))}</td><td class="mono">${escapeHtml(row.plate || '—')}</td>
          <td class="num"><b>${row.rvDays}</b></td><td class="num">${row.workDays}</td></tr>`).join('')}
        </tbody></table>
        <p class="muted" style="margin:2px 0 10px">РВ = работал в день, который по плану
          графика или вахте — отдых (↑ФОТ). Источник — факт-слой «📋 Графика» и явка;
          подробности по дням — Ресурс → Табель.${staff.overworkDrivers.length > 25
            ? ` Показаны первые 25 из ${staff.overworkDrivers.length}.` : ''}</p>`
      : '';
    // Стыковка по назначающим (28.09): кто держит «следующий до выгрузки».
    const gapTargetPct = 85;
    const assignersPanel = (staff.nextAssigners || []).length
      ? `<h4>⏱ Стыковка по назначающим (кто создаёт следующий рейс)</h4>
        <table class="rtable bi-table"><thead><tr><th>Сотрудник</th><th class="num">Пар</th>
          <th class="num">До выгрузки</th><th class="num">Медиана стыка, ч</th>
          <th class="num">Опоздание назначения, ч</th></tr></thead>
        <tbody>${staff.nextAssigners.map(row => `<tr>
          <td>${escapeHtml(row.name.slice(0, 28))}</td><td class="num">${row.pairs}</td>
          <td class="num"><b><span class="${row.beforePct >= gapTargetPct ? '' : row.beforePct >= 70 ? 'warn' : 'bad'}">${row.beforePct}%</span></b></td>
          <td class="num">${row.gapMedianH ?? '—'}</td>
          <td class="num">${row.lagMedianH != null ? '+' + row.lagMedianH : '—'}</td></tr>`).join('')}
        </tbody></table>
        <p class="muted" style="margin:2px 0 10px">Пара — рейс машины и её следующий рейс;
          «до выгрузки» — следующий был создан раньше фактической выгрузки (цель 85%;
          такой стык ~8 ч против ~28 у созданных после). «Опоздание назначения» — медиана
          «создал через N часов после выгрузки» среди опоздавших. Сигнал «🔎 Освобождаются
          без груза» приходит заранее — разбирать его нужно в день получения, не утром после.</p>`
      : '';
    body = `${officePanel}${freshPanel}${logistPanel}${assignersPanel}${overworkPanel}${rolesPanel}<div class="geohint">План/факт по каждому сотруднику: план = норматив на активный день
        × активные дни в периоде (нормативы по должностям — базовые, скажите руководителю
        планера, если нужно их подстроить). Должность назначается администратором прямо здесь
        и не влияет на права доступа. «Дней» — активные дни в системе.</div>
      ${Object.entries(staff.plans).map(([key, plan]) => section(key, plan)).join('')}
      ${unassigned.length ? `<h4>Без должности <span class="scount">${unassigned.length}</span></h4>
        <p class="geohint">Назначьте должность — появится план/факт по её нормативам.</p>
        <table class="rtable bi-table"><thead><tr><th>Сотрудник</th><th class="num">Дней</th>
          <th class="num">Заявок</th><th class="num">Назначено ТС</th><th class="num">Чек-лист</th>
          <th class="num">Факты на линии</th><th class="num">Отметки</th><th class="num">Всего действий</th>
          ${isAdmin ? '<th></th>' : ''}</tr></thead>
        <tbody>${unassigned.map(row => `<tr><td>${escapeHtml(row.name)}</td>
          <td class="num">${num(row.activeDays)}</td>
          <td class="num">${num(row.orderCreate)}</td><td class="num">${num(row.orderAssign)}</td>
          <td class="num">${num(row.dispatchSteps)}</td><td class="num">${num(row.stopFacts)}</td>
          <td class="num">${num(row.marks)}</td><td class="num"><b>${num(row.total)}</b></td>
          ${isAdmin ? `<td>${roleSelect(row)}</td>` : ''}</tr>`).join('')}</tbody></table>` : ''}`;
  // Вид «Использование парка» удалён (ревизия отчётов 19.10): его каскад
  // и машино-дни дублировали /ops-report по устаревшей методике.
  } else if (kind === 'econ') {
    body = `<div class="rsums">
        <span class="rsum">Выручка б.НДС: <b>${rub(report.netRevenue)}</b></span>
        <span class="rsum">Марж. доход: <b>${rub(report.contribution)}</b></span>
        <span class="rsum">Постоянные: <b>${rub(report.fixed)}</b>${report.fixed ? '' : ' <small class="muted">(ставки лизинга/накладных не заданы — Настройки→Калькуляция)</small>'}</span>
        <span class="rsum">Опер. прибыль: <b>${rub(report.operationalProfit)}</b></span>
        <span class="rsum">Опер. маржа: <b>${pct(report.operationalMargin)}</b></span></div>
      <div class="geohint">Постоянные затраты (лизинг+накладные) отнесены на календарные машино-дни сцепок каждого типа за период.</div>
      <table class="rtable bi-table"><thead><tr><th>Тип ТС</th><th class="num">Рейсов</th><th class="num">Машин</th><th class="num">Выручка б.НДС</th><th class="num">Марж. доход</th><th class="num">Постоянные</th><th class="num">Опер. прибыль</th><th class="num">Опер. маржа</th></tr></thead>
        <tbody>${typeRows(row => `<tr><td>${escapeHtml(row.vehicleType)}</td><td class="num">${row.trips}</td><td class="num">${row.vehicles}</td>
          <td class="num">${rub(row.netRevenue)}</td><td class="num">${rub(row.contribution)}</td><td class="num">${rub(row.fixed)}</td>
          <td class="num ${row.operationalProfit < 0 ? 'danger' : ''}">${rub(row.operationalProfit)}</td>
          <td class="num">${row.netRevenue ? pct(row.operationalProfit / row.netRevenue) : '—'}</td></tr>`) ||
          '<tr><td colspan=8>Нет рейсов за период</td></tr>'}
        <tr class="tot"><td>Итого</td><td class="num">${report.trips}</td><td class="num"></td>
          <td class="num">${rub(report.netRevenue)}</td><td class="num">${rub(report.contribution)}</td>
          <td class="num">${rub(report.fixed)}</td><td class="num">${rub(report.operationalProfit)}</td>
          <td class="num">${pct(report.operationalMargin)}</td></tr></tbody></table>`;
  } else if (kind === 'clients') {
    const clients = econByClient(data, from, to);
    const ipCount = clients.filter(row => isLowVat(row.customer, data.settings.calculation)).length;
    const totals = clients.reduce((sum, row) =>
      ({ trips: sum.trips + row.trips, revenue: sum.revenue + row.revenue, profit: sum.profit + row.profit }),
      { trips: 0, revenue: 0, profit: 0 });
    body = `<div class="rsums"><span class="rsum">Заказчиков: <b>${clients.length}</b></span>
        <span class="rsum">из них со ставкой 7% (ИП и договорные): <b>${ipCount}</b></span>
        <span class="rsum">Выручка б.НДС: <b>${rub(totals.revenue)}</b></span>
        <span class="rsum">Марж. доход: <b>${rub(totals.profit)}</b></span>
        <span class="rsum">Маржа: <b>${totals.revenue ? pct(totals.profit / totals.revenue) : '—'}</b></span></div>
      <div class="geohint">Сортировка по выручке${clients.length > 40 ? ' · показаны первые 40' : ''}. Выручка без НДС учитывает ставку по клиенту (ИП — 7%).</div>
      <table class="rtable bi-table"><thead><tr><th>Заказчик</th><th class="num">НДС</th><th class="num">Рейсов</th><th class="num">Выручка б.НДС</th><th class="num">Марж. доход</th><th class="num">Маржа</th></tr></thead>
        <tbody>${clients.slice(0, 40).map(row => `<tr><td>${escapeHtml(row.customer)}${isIP(row.customer) ? ' <span class="badge">ИП</span>' : isLowVat(row.customer, data.settings.calculation) ? ' <span class="badge">7%</span>' : ''}</td>
          <td class="num">${isLowVat(row.customer, data.settings.calculation) ? '7%' : '22%'}</td><td class="num">${row.trips}</td>
          <td class="num">${rub(row.revenue)}</td><td class="num">${rub(row.profit)}</td>
          <td class="num ${row.margin < 0 ? 'danger' : ''}">${pct(row.margin)}</td></tr>`).join('') ||
          '<tr><td colspan=6>Нет рейсов за период</td></tr>'}</tbody></table>`;
  } else if (kind === 'conflicts') {
    // История конфликтов за период: оперативный реестр «Требует решения»
    // очищается от прошлого автоматически, а здесь конфликты воспроизводятся
    // из данных рейсов на любую глубину.
    const periodTrips = data.trips.filter(trip => trip.status !== 'rejected' && inRange(trip, from, to));
    const byVehicle = new Map();
    periodTrips.forEach(trip => {
      if (!byVehicle.has(trip.vehicle_id)) byVehicle.set(trip.vehicle_id, []);
      byVehicle.get(trip.vehicle_id).push(trip);
    });
    const pairs = [];
    for (const vehicleTrips of byVehicle.values()) {
      for (let i = 0; i < vehicleTrips.length; i += 1) {
        for (let j = i + 1; j < vehicleTrips.length; j += 1) {
          const a = vehicleTrips[i], b = vehicleTrips[j];
          const overlap = Math.min(Date.parse(a.ends_at), Date.parse(b.ends_at)) -
            Math.max(Date.parse(a.starts_at), Date.parse(b.starts_at));
          if (overlap > 6 * 3_600_000) pairs.push({ a, b, hours: Math.round(overlap / 3_600_000) });
        }
      }
    }
    pairs.sort((x, y) => y.hours - x.hours);
    const criticalTrips = periodTrips.filter(trip => (data.dispositions || []).some(item =>
      item.kind !== 'reserve' && item.vehicle_id === trip.vehicle_id &&
      Date.parse(trip.starts_at) < Date.parse(item.ends_at) &&
      Date.parse(item.starts_at) < Date.parse(trip.ends_at)));
    const topVehicles = new Map();
    pairs.forEach(pair => topVehicles.set(pair.a.vehicle_plate,
      (topVehicles.get(pair.a.vehicle_plate) || 0) + 1));
    const topRows = [...topVehicles.entries()].sort((x, y) => y[1] - x[1]).slice(0, 10)
      .map(([plate, count]) => `<tr><td class="mono">${escapeHtml(plate)}</td><td class="num">${count}</td></tr>`).join('');
    body = `<div class="rsums">
        <span class="rsum">Конфликтных пар: <b>${pairs.length}</b></span>
        <span class="rsum">Рейсов на простое (критичных): <b>${criticalTrips.length}</b></span>
        <span class="rsum">Рейсов за период: <b>${periodTrips.length}</b></span></div>
      <h4>Наложения рейсов по одной сцепке (пересечение &gt; 6 ч)</h4>
      <table class="rtable bi-table"><thead><tr><th>ТС</th><th>Рейс 1</th><th>Рейс 2</th><th class="num">Пересечение</th></tr></thead>
        <tbody>${pairs.map(pair => `<tr><td class="mono">${escapeHtml(pair.a.vehicle_plate || '')}</td>
          <td>${escapeHtml(routeLabel(pair.a))} · ${formatDateTime(pair.a.starts_at)}</td>
          <td>${escapeHtml(routeLabel(pair.b))} · ${formatDateTime(pair.b.starts_at)}</td>
          <td class="num">${pair.hours} ч</td></tr>`).join('') ||
          '<tr><td colspan=4>Конфликтов за период не было</td></tr>'}</tbody></table>
      <h4>ТС с наибольшим числом конфликтов</h4>
      <table class="rtable bi-table"><thead><tr><th>ТС</th><th class="num">Конфликтов</th></tr></thead>
        <tbody>${topRows || '<tr><td colspan=2>—</td></tr>'}</tbody></table>
      <h4>Рейсы, пересекавшиеся с простоями (ремонт/без водителя)</h4>
      <table class="rtable bi-table"><thead><tr><th>ТС</th><th>Маршрут</th><th>Начало</th><th>Заказчик</th></tr></thead>
        <tbody>${criticalTrips.map(trip => `<tr><td class="mono">${escapeHtml(trip.vehicle_plate || '')}</td>
          <td>${escapeHtml(routeLabel(trip))}</td>
          <td>${formatDateTime(trip.starts_at)}</td><td>${escapeHtml(trip.customer_name || '—')}</td></tr>`).join('') ||
          '<tr><td colspan=4>Таких рейсов не было</td></tr>'}</tbody></table>`;
  } else if (kind === 'rejected') {
    const byReason = {};
    rejectedTrips.forEach(trip => {
      const reason = trip.rejection_reason || 'не указана';
      byReason[reason] = (byReason[reason] || 0) + 1;
    });
    const summary = Object.entries(byReason).sort((a, b) => b[1] - a[1])
      .map(([reason, count]) => `<span class="rsum">${escapeHtml(reason)}: <b>${count}</b></span>`).join('');
    body = `<div class="geohint">Всего отклонено за период: <b>${rejectedTrips.length}</b></div>
      <div class="rsums">${summary || '—'}</div>
      <table class="rtable bi-table"><thead><tr><th>ТС</th><th>Маршрут</th><th>Начало</th><th>Заказчик</th><th>Причина</th></tr></thead>
        <tbody>${rejectedTrips.map(trip => `<tr><td class="mono">${escapeHtml(trip.vehicle_plate || '')}</td>
          <td>${escapeHtml(routeLabel(trip))}</td><td>${formatDateTime(trip.starts_at)}</td>
          <td>${escapeHtml(trip.customer_name || '—')}</td><td>${escapeHtml(trip.rejection_reason || 'не указана')}</td></tr>`).join('') ||
          '<tr><td colspan=5>Отклонённых нет</td></tr>'}</tbody></table>`;
  } else if (kind === 'execution') {
    // Дисциплина выполнения: план/факт прибытия по стоянкам контроля.
    // Рейсы без диспетчерских отметок показываются отдельно — по ним
    // пунктуальность оценить нельзя.
    const LATE_MS = 30 * 60_000;
    const { items } = await api(`/api/control?from=${from}T00:00:00.000Z&to=${to}T23:59:59.999Z`);
    const rows = items.map(trip => {
      const last = trip.stops[trip.stops.length - 1] || {};
      const hasFacts = trip.stops.some(stop => stop.actual_arrival || stop.actual_departure);
      const delay = hasFacts && last.actual_arrival && last.planned_arrival
        ? Date.parse(last.actual_arrival) - Date.parse(last.planned_arrival) : null;
      return { trip, last, hasFacts, delay };
    });
    const withFacts = rows.filter(row => row.delay != null);
    const late = withFacts.filter(row => row.delay > LATE_MS);
    const onTime = withFacts.length - late.length;
    const avgLate = late.length
      ? late.reduce((sum, row) => sum + row.delay, 0) / late.length : 0;
    const byDirection = new Map();
    late.forEach(row => byDirection.set(row.trip.to_name,
      (byDirection.get(row.trip.to_name) || 0) + 1));
    const directionRows = [...byDirection.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
      .map(([zone, count]) => `<tr><td>${escapeHtml(zone)}</td><td class="num">${count}</td></tr>`).join('');
    const deviation = row => row.delay == null ? '<span class="muted">без отметок</span>'
      : row.delay > LATE_MS ? `<span style="color:var(--bad);font-weight:700">+${waitingLabel(row.delay)}</span>`
        : '<span style="color:var(--ok);font-weight:700">вовремя</span>';
    body = `<div class="rsums">
        <span class="rsum">Рейсов в периоде: <b>${rows.length}</b></span>
        <span class="rsum">С отметками контроля: <b>${withFacts.length}</b></span>
        <span class="rsum">Вовремя (±30 мин): <b>${withFacts.length ? pct(onTime / withFacts.length) : '—'}</b></span>
        <span class="rsum">Опозданий: <b>${late.length}</b></span>
        <span class="rsum">Средняя задержка: <b>${late.length ? waitingLabel(avgLate) : '—'}</b></span></div>
      <div class="geohint">Факты отмечает диспетчер на вкладке «Контроль»; рейсы без отметок в пунктуальности не участвуют.</div>
      <table class="rtable bi-table"><thead><tr><th>ТС</th><th>Маршрут</th><th>Заказчик</th>
        <th>План прибытия</th><th>Факт прибытия</th><th class="num">Отклонение</th></tr></thead>
        <tbody>${rows.sort((a, b) => (b.delay ?? -1) - (a.delay ?? -1)).map(row => `<tr>
          <td class="mono">${escapeHtml(row.trip.vehicle_plate || '')}</td>
          <td>${escapeHtml(routeLabel(row.trip))}</td>
          <td>${escapeHtml(row.trip.customer_name || '—')}</td>
          <td>${row.last.planned_arrival ? formatDateTime(row.last.planned_arrival) : '—'}</td>
          <td>${row.last.actual_arrival ? formatDateTime(row.last.actual_arrival) : '—'}</td>
          <td class="num">${deviation(row)}</td></tr>`).join('') ||
          '<tr><td colspan=6>Рейсов за период нет</td></tr>'}</tbody></table>
      <h4>Опоздания по направлениям</h4>
      <table class="rtable bi-table"><thead><tr><th>Геозона назначения</th><th class="num">Опозданий</th></tr></thead>
        <tbody>${directionRows || '<tr><td colspan=2>Опозданий не было</td></tr>'}</tbody></table>`;
  } else if (kind === 'vehicles') {
    // Вклад каждой сцепки: тот же серверный расчёт, что и в модалке
    // «Аналитика» блока «Ресурс» — машино-дни, КТГ, использование, выручка.
    const stats = await api(`/api/resource-stats?from=${from}&to=${to}`);
    const rows = [...stats.items].sort((a, b) => a.utilization - b.utilization);
    const worst = rows.slice(0, 3).map(row => row.plate).join(', ');
    body = `<div class="rsums">
        <span class="rsum">Сцепок: <b>${rows.length}</b></span>
        <span class="rsum">Период: <b>${stats.days} дн</b></span>
        <span class="rsum">Худшие по использованию: <b>${escapeHtml(worst)}</b></span></div>
      <div class="geohint">Проблемные сверху. Машино-дни по состояниям (методика midpoint), выручка без НДС по дате выполнения.</div>
      <table class="rtable bi-table"><thead><tr><th>Сцепка</th><th>Водитель</th><th>Тип</th>
        <th class="num">Работа</th><th class="num">Ремонт</th><th class="num">Без вод.</th>
        <th class="num">Простой</th><th class="num">КТГ</th><th class="num">Использование</th>
        <th class="num">Движение, км</th><th class="num">Гружёные по выгрузке, км</th><th class="num">Порожние, км</th>
        <th class="num">% порожн.</th><th class="num">Рейсов</th><th class="num">Выручка б.НДС</th></tr></thead><tbody>
      ${rows.map(row => `<tr><td class="mono">${escapeHtml(row.plate)}</td>
        <td>${escapeHtml(row.driver || '—')}</td><td>${escapeHtml(row.type)}</td>
        <td class="num">${row.work+row.transfer}</td><td class="num">${row.repair}</td>
        <td class="num">${row.noDriver}</td><td class="num">${row.idle}</td>
        <td class="num">${(row.ktg * 100).toFixed(0)}%</td>
        <td class="num ${row.utilization < 0.45 ? 'danger' : ''}">${(row.utilization * 100).toFixed(0)}%</td>
        <td class="num">${row.movementKm??'—'}${row.movementBalance && row.movementKm!=null?`<small style="display:block">Подача ${Math.round(row.movementBalance.feed)} · перегон ${Math.round(row.movementBalance.transfer)} · ремонт ${Math.round(row.movementBalance.repair)} · без привязки ${Math.round(row.movementBalance.unassigned)}</small>`:''}</td>
        <td class="num">${(row.loadedKm || 0).toLocaleString('ru-RU')}</td>
        <td class="num">${(row.emptyKm || 0).toLocaleString('ru-RU')}</td>
        <td class="num ${row.emptyRatio > 0.25 ? 'danger' : ''}">${((row.emptyRatio || 0) * 100).toFixed(0)}%</td>
        <td class="num">${row.trips}</td><td class="num">${rub(row.netRevenue)}</td></tr>`).join('')}
      </tbody></table>`;
  } else if (kind === 'rejected-orders') {
    // Реестр заявок: подтверждённые в работе, отклонённые и вернувшиеся из плана —
    // с причинами, плюс где конвейер стоит дольше всего.
    const all = data.orders || [];
    const rejected = all.filter(order => order.status === 'cancelled');
    const returned = all.filter(order => order.status === 'new' && order.returned_at);
    const confirmed = all.filter(order => order.status !== 'cancelled' && order.confirmed_at);
    const byStage = {};
    confirmed.forEach(order => {
      const step = pipelineStep(order, data, () => false);
      const bucket = (byStage[step.label] ||= { count: 0, waitMs: 0 });
      bucket.count += 1;
      bucket.waitMs += step.sinceMs;
    });
    const stageRows = Object.entries(byStage)
      .sort((a, b) => b[1].waitMs / b[1].count - a[1].waitMs / a[1].count)
      .map(([label, item]) => `<tr><td>${escapeHtml(label)}</td><td class="num">${item.count}</td>
        <td class="num">${waitingLabel(item.waitMs / item.count)}</td></tr>`).join('');
    const confirmedRows = confirmed.map(order => {
      const step = pipelineStep(order, data, () => false);
      return `<tr><td>${escapeHtml(order.customer_name)}</td>
        <td class="mono">${escapeHtml(order.order_no || '—')}</td>
        <td>${escapeHtml(routeLabel(order))}</td>
        <td>${formatDateTime(order.window_from)}</td>
        <td class="num">${rub(order.rate_vat)}${Number(order.cash) ? ' <span class="badge">нал.</span>' : ''}</td>
        <td class="mono">${escapeHtml(step.plate || '—')}</td>
        <td>${escapeHtml(step.label)}</td></tr>`;
    }).join('');
    const byReason = {};
    [...rejected, ...returned].forEach(order => {
      const reason = order.rejection_reason || 'не указана';
      byReason[reason] = (byReason[reason] || 0) + 1;
    });
    const summary = Object.entries(byReason).sort((a, b) => b[1] - a[1])
      .map(([reason, count]) => `<span class="rsum">${escapeHtml(reason)}: <b>${count}</b></span>`).join('');
    const rows = items => items.map(order => `<tr>
      <td>${escapeHtml(order.customer_name)}</td>
      <td>${escapeHtml(routeLabel(order))}</td>
      <td>${formatDateTime(order.window_from)}</td>
      <td class="num">${rub(order.rate_vat)}</td>
      <td>${escapeHtml(order.rejection_reason || 'не указана')}${order.deleted_at
        ? ` <span class="badge">удалена ${formatDateTime(order.deleted_at)}</span>` : ''}</td></tr>`).join('');
    body = `<div class="geohint">Подтверждено: <b>${confirmed.length}</b> ·
        отклонено: <b>${rejected.length}</b> · вернулось из плана: <b>${returned.length}</b></div>
      <div class="rsums">${summary || '—'}</div>
      <h4>Где конвейер ждёт дольше всего</h4>
      <table class="rtable bi-table"><thead><tr><th>Стадия</th><th>Заявок</th><th>Среднее ожидание</th></tr></thead>
        <tbody>${stageRows || '<tr><td colspan=3>Нет заявок в работе</td></tr>'}</tbody></table>
      <h4>Подтверждённые заявки в работе</h4>
      <table class="rtable bi-table"><thead><tr><th>Заказчик</th><th>№ заказа</th><th>Маршрут</th><th>Окно с</th><th>Ставка</th><th>ТС</th><th>Стадия</th></tr></thead>
        <tbody>${confirmedRows || '<tr><td colspan=6>Подтверждённых заявок нет</td></tr>'}</tbody></table>
      <h4>Отклонённые заявки</h4>
      <table class="rtable bi-table"><thead><tr><th>Заказчик</th><th>Маршрут</th><th>Окно с</th><th>Ставка</th><th>Причина</th></tr></thead>
        <tbody>${rows(rejected) || '<tr><td colspan=5>Отклонённых заявок нет</td></tr>'}</tbody></table>
      <h4>Вернулись из плана в планирование</h4>
      <table class="rtable bi-table"><thead><tr><th>Заказчик</th><th>Маршрут</th><th>Окно с</th><th>Ставка</th><th>Причина возврата</th></tr></thead>
        <tbody>${rows(returned) || '<tr><td colspan=5>Возвратов нет</td></tr>'}</tbody></table>`;
  } else if (kind === 'drivers') {
    // Профиль водителей (24.09): едет или стоит — по каждому за период.
    // Водитель рейса определяется закреплением на момент старта.
    const dr = await api(`/api/reports/drivers?from=${from}&to=${to}`);
    const P = dr.park;
    const cellVe = d => d.ve == null ? '—'
      : `<span class="${P.ve && d.ve < P.ve * 0.8 ? 'bad' : ''}">${d.ve.toFixed(1)}</span>`;
    const cellLate = (late, facts) => !facts ? '—'
      : `<span class="${late / facts > 0.3 ? 'bad' : ''}">${late}/${facts}</span>`;
    const cellClean = d => d.cleanPct == null ? '—'
      : `<span class="${d.cleanPct < 70 ? 'bad' : ''}">${d.cleanPct}%</span>`;
    const LIGHT = { green: '🟢', yellow: '🟡', red: '🔴', none: '⚪' };
    body = `<div class="rsums">
        <span class="rsum">Водителей с рейсами: <b>${dr.drivers.length}</b></span>
        <span class="rsum">🟢 <b>${dr.drivers.filter(d => d.light === 'green').length}</b></span>
        <span class="rsum">🟡 <b>${dr.drivers.filter(d => d.light === 'yellow').length}</b></span>
        <span class="rsum">🔴 <b>${dr.drivers.filter(d => d.light === 'red').length}</b></span>
        <span class="rsum">Медиана парка: рейс целиком <b>${P.ve ?? '—'} км/ч</b></span>
        <span class="rsum">в движении <b>${P.vt ?? '—'} км/ч</b></span>
        <span class="rsum">ворота выгрузки <b>${P.gateUnloadH ?? '—'} ч</b></span>
        <span class="rsum">КИП <b>${P.kip ?? '—'}%</b></span>
        <button type="button" class="button small" id="drvPdf" data-from="${from}" data-to="${to}"
          title="Скачать этот отчёт файлом PDF на компьютер">💾 Сохранить в PDF</button></div>
      <p class="geohint">Оценка = 100 − отставание скорости рейса от парковой медианы (до 40) −
        опоздания на погрузку (до 30) − опоздания на выгрузку (до 15) − рваные отметки (до 15).
        🟢 80+ — норма · 🟡 60–79 — внимание · 🔴 до 60 — разбор · ⚪ меньше 3 рейсов — рано судить.
        Ворота выгрузки в оценку не входят — это время клиента.</p>
      <p class="geohint">Как читать: <b>«Рейс целиком»</b> ниже парковой на 20%+ (красным) —
        водитель много стоит; смотрите «В движении»: если и она низкая — вопрос к машине
        или стилю езды, если нормальная — к организации (ворота, стыки). <b>«Ворота
        выгрузки»</b> — справочная колонка: это время клиента, водителя им не винят.
        <b>«КИП»</b> — работа в рейсах (дорога по км/живой техскорости + норматив
        ворот на каждую операцию) от времени его рейсов, относительно нормы
        ${P.kipCeiling ?? 67}% рабочего времени. Это ЛИЧНЫЙ измеритель водителя —
        не путать с КИП парка в опер-отчёте (там с 05.11 формулы «Рабочей
        среды»: машины с заданием от укомплектованных); межрейсовые
        ожидания водителю не вменяются.
        <b>«Отметки»</b> — доля рейсов с чистой цепочкой прибыл→убыл→прибыл→выгружен:
        низкая доля значит, что фактам по этим рейсам верить нельзя. Водитель рейса —
        по закреплению на момент старта; «В движении» считается по машино-дням
        закреплений — у водителя без закрепления в «Ресурсе» там прочерк.</p>
      <table class="rtable bi-table"><thead><tr><th>Оценка</th><th>Водитель</th><th class="num">Рейсов</th>
        <th class="num">км (с порожним)</th><th class="num">Рейс целиком, км/ч</th>
        <th class="num">В движении, км/ч</th><th class="num">КИП</th><th class="num">Опозд. П</th>
        <th class="num">Опозд. В</th><th class="num">Ворота В, ч</th><th class="num">Отметки</th></tr></thead>
      <tbody>${dr.drivers.map(d => `<tr><td>${LIGHT[d.light] || '⚪'} <b>${d.score ?? '—'}</b></td>
        <td>${escapeHtml(d.name.slice(0, 30))}${d.vehicles > 1 ? ` <small class="muted">×${d.vehicles} ТС</small>` : ''}</td>
        <td class="num">${d.trips}</td><td class="num">${d.km.toLocaleString('ru-RU')}</td>
        <td class="num"><b>${cellVe(d)}</b></td><td class="num">${d.vt ?? '—'}</td>
        <td class="num">${d.kip == null ? '—' : `<span class="${P.kip && d.kip < P.kip * 0.8 ? 'bad' : ''}">${d.kip}%</span>`}</td>
        <td class="num">${cellLate(d.lateLoad, d.loadFacts)}</td>
        <td class="num">${cellLate(d.lateUnload, d.unloadFacts)}</td>
        <td class="num">${d.gateUnloadH ?? '—'}</td><td class="num">${cellClean(d)}</td></tr>`).join('')
        || '<tr><td colspan=11>Рейсов за период нет</td></tr>'}</tbody></table>
      <p class="muted" style="margin-top:6px">Сверхвахта и доплаты появятся здесь после
        этапа 3 перестройки Ресурса (явка ↔ факт графика).</p>`;
  } else if (kind === 'client-fleet') {
    // Машино-ёмкость клиентов (28.10): рейсы клиента + стык после его
    // выгрузки = сколько машин парка он фактически занимает; «круг» —
    // доля следующих грузов из зоны его выгрузки.
    const cf = await api(`/api/reports/client-fleet?from=${from}&to=${to}`);
    const main = cf.clients.filter(c => c.vehicles >= 1);
    const rest = cf.clients.filter(c => c.vehicles < 1);
    const restVehicles = Math.round(rest.reduce((s, c) => s + c.vehicles, 0) * 10) / 10;
    const restRev = rest.reduce((s, c) => s + c.revNet, 0);
    const mln = v => (v / 1e6).toLocaleString('ru-RU', { maximumFractionDigits: 1 });
    const closersCell = c => !c.closers?.length ? '—'
      : c.closers.map(x => `${escapeHtml(x.name.slice(0, 22))} <small class="muted">${x.pct}%</small>`).join('<br>');
    const row = c => `<tr><td>${escapeHtml(c.name.slice(0, 40))}</td>
      <td class="num">${c.trips}</td><td class="num">${mln(c.revNet)}</td>
      <td class="num">${(c.revPerDay / 1000).toFixed(0)}</td>
      <td class="num">${(c.avgCheck / 1000).toFixed(0)}</td>
      <td class="num">${c.rubKm == null ? '—' : `<span class="${cf.varCostKm && c.rubKm < cf.varCostKm ? 'bad' : ''}">${c.rubKm}</span>`}</td>
      <td class="num"><b>${c.vehicles.toLocaleString('ru-RU')}</b></td>
      <td class="num">${c.vehiclesGap ? `<span class="${c.vehiclesGap >= 1.5 ? 'bad' : ''}">${c.vehiclesGap.toLocaleString('ru-RU')}</span>` : '—'}</td>
      <td class="num"><b>${(c.revPerVd / 1000).toFixed(0)}</b></td>
      <td class="num">${c.gapMedianH == null ? '—' : `<span class="${c.gapMedianH >= 18 ? 'bad' : ''}">${c.gapMedianH}</span>`}</td>
      <td class="num">${c.ringPct == null ? '—' : `<span class="${c.ringPct < 50 ? 'bad' : ''}">${c.ringPct}%</span>`}</td>
      <td>${closersCell(c)}</td></tr>`;
    body = `<div class="rsums">
        <span class="rsum">Парк: <b>${cf.fleet}</b></span>
        <span class="rsum">Занято клиентами: <b>${cf.totalVehicles.toLocaleString('ru-RU')} маш.</b></span>
        <span class="rsum">из них в стыках: <b>${cf.totalGapVehicles.toLocaleString('ru-RU')} маш.</b></span>
        <span class="rsum">Период: <b>${cf.days} дн.</b></span></div>
      <p class="geohint">Машино-ёмкость = машино-дни в рейсах клиента + стык после его
        выгрузки (хвост до следующей погрузки — его оставляет география клиента:
        есть обратный груз — хвоста нет). <b>«Круг»</b> — доля случаев, когда следующий
        груз взят прямо в зоне выгрузки клиента; низкий круг и долгий стык —
        кандидат на кольцевой маршрут или обратную загрузку. <b>«Замыкает»</b> —
        клиенты, чьи грузы фактически подхватываются в зоне выгрузки (доля от всех
        цепочек). ₽/км красным — ниже переменной себестоимости. Деньги — канон без НДС.</p>
      <table class="rtable bi-table"><thead><tr><th>Клиент</th><th class="num">Рейсов</th>
        <th class="num">Выручка, млн</th><th class="num">т₽/сутки</th><th class="num">Чек, т₽</th>
        <th class="num">₽/км</th><th class="num">Машин</th><th class="num">из них стык</th>
        <th class="num">т₽/маш-день</th><th class="num">Стык, ч</th><th class="num">Круг</th>
        <th>Замыкает круг</th></tr></thead>
      <tbody>${main.map(row).join('') || '<tr><td colspan=12>Рейсов за период нет</td></tr>'}
      ${rest.length ? `<tr><td class="muted">Остальные (${rest.length} клиентов)</td>
        <td class="num muted">${rest.reduce((s, c) => s + c.trips, 0)}</td>
        <td class="num muted">${mln(restRev)}</td>
        <td class="num muted">${(restRev / cf.days / 1000).toFixed(0)}</td>
        <td colspan=2></td>
        <td class="num muted">${restVehicles.toLocaleString('ru-RU')}</td>
        <td colspan=5></td></tr>` : ''}</tbody></table>
      <h4>Где рвутся круги (следующий груз не в зоне выгрузки)</h4>
      <table class="rtable bi-table"><thead><tr><th>Перегон</th><th class="num">Раз за период</th></tr></thead>
      <tbody>${cf.brokenRings.map(b => `<tr><td>${escapeHtml(b.route)}</td>
        <td class="num">${b.count}</td></tr>`).join('') || '<tr><td colspan=2>Разрывов нет</td></tr>'}
      </tbody></table>
      <p class="muted" style="margin-top:6px">Самые частые перегоны — готовые задания планированию
        на обратную загрузку: груз из зоны слева превращает перегон в кольцо.</p>`;
  } else if (kind === 'dispatch-shift') {
    // Авторазвод против факта (этап 3б): план часа — снимок балансировщика
    // (объём карточек + профили наплывов по ёмкостям), факт — отметки
    // контроля и шаги подготовки по людям. На расхождении учится система.
    const day = from;
    const ds = await api(`/api/reports/dispatch-shift?day=${day}`);
    const names = ds.people;
    const cell = (h, name) => {
      const plan = h.plan?.[name];
      const fc = h.factCtrl?.[name] || 0;
      const fp = h.factPrep?.[name] || 0;
      const fact = fc + fp;
      if (plan == null && !fact) return '<td class="muted">·</td>';
      const ratio = plan ? fact / plan : null;
      const cls = plan == null ? '' : ratio >= 0.7 ? 'ok' : fact === 0 ? 'bad' : 'warn';
      return `<td class="num dsf-${cls}" title="план ${plan ?? '—'} · контроль ${fc} · подготовка ${fp}">${plan != null ? plan : '—'} / <b>${fact}</b></td>`;
    };
    const rowsHtml = ds.hours.map(h => `<tr>
      <td><b>${String(h.hour).padStart(2, '0')}</b></td>
      <td class="muted">${h.load ? `${h.load.road}к ${h.load.prep}п ${h.load.unload}в ${h.load.questions}?` : '—'}</td>
      ${names.map(n => cell(h, n)).join('')}</tr>`).join('');
    const tot = name => {
      let plan = 0, fact = 0;
      for (const h of ds.hours) {
        plan += Number(h.plan?.[name] || 0);
        fact += (h.factCtrl?.[name] || 0) + (h.factPrep?.[name] || 0);
      }
      return `<td class="num"><b>${plan.toFixed(0)} / ${fact}</b></td>`;
    };
    body = `<p class="geohint">День = дата «с» в пикере периода. В ячейке: <b>план / факт</b> —
      план часа снимает балансировщик авторазвода (объём карточек + выученные профили наплывов,
      разложенные по личным ёмкостям), факт — отметки контроля и шаги подготовки человека.
      Зелёное — факт ≥ 70% плана, жёлтое — частично, красное — план был, факта нет.
      Расхождения кормят самообучение: ёмкости и профили пересчитываются ночью.</p>
      <table class="rtable bi-table"><thead><tr><th>Час</th><th>нагрузка (к·п·в·?)</th>
        ${names.map(n => `<th class="num">${escapeHtml(n.split(' ').slice(0, 2).join(' '))}</th>`).join('')}</tr></thead>
      <tbody>${rowsHtml}</tbody>
      <tfoot><tr><td colspan="2"><b>Итог</b></td>${names.map(tot).join('')}</tr></tfoot></table>`;
  } else if (kind === 'speed') {
    const sp = await api(`/api/reports/speed?from=${from}&to=${to}`);
    const techSum = sp.techDays.reduce((a, d) => ({ km: a.km + d.km, h: a.h + d.h }), { km: 0, h: 0 });
    const opSum = sp.opDays.reduce((a, d) => ({ km: a.km + d.km, h: a.h + d.h, n: a.n + d.trips }), { km: 0, h: 0, n: 0 });
    const techAvg = techSum.h > 0 ? techSum.km / techSum.h : null;
    const opAvg = opSum.h > 0 ? opSum.km / opSum.h : null;
    // График динамики: две линии по дням (тех. и экспл. скорость).
    const days = [...new Set([...sp.techDays.map(d => d.day), ...sp.opDays.map(d => d.day)])].sort();
    const techBy = new Map(sp.techDays.map(d => [d.day, d.h > 0 ? d.km / d.h : null]));
    const opBy = new Map(sp.opDays.map(d => [d.day, d.h > 0 ? d.km / d.h : null]));
    const W = 640, Hg = 160, maxY = 80;
    const x = i => 30 + i * (W - 40) / Math.max(1, days.length - 1);
    const y = v => 10 + (Hg - 30) * (1 - Math.min(v, maxY) / maxY);
    const line = getter => days.map((d, i) => {
      const v = getter(d);
      return v == null ? null : `${x(i).toFixed(0)},${y(v).toFixed(0)}`;
    }).filter(Boolean).join(' ');
    const chart = days.length >= 2 ? `<svg viewBox="0 0 ${W} ${Hg}" style="width:100%;max-width:${W}px;background:var(--panel2);border-radius:8px">
      ${[20, 40, 60, 80].map(v => `<line x1="30" y1="${y(v)}" x2="${W - 10}" y2="${y(v)}" style="stroke:var(--line)" stroke-dasharray="3"/>
        <text x="2" y="${y(v) + 4}" font-size="10" style="fill:var(--muted)">${v}</text>`).join('')}
      <polyline points="${line(d => techBy.get(d))}" fill="none" stroke="#1f9d55" stroke-width="2"/>
      <polyline points="${line(d => opBy.get(d))}" fill="none" stroke="#c0742e" stroke-width="2"/>
      ${days.map((d, i) => i % Math.ceil(days.length / 10) === 0
        ? `<text x="${x(i)}" y="${Hg - 4}" font-size="9" style="fill:var(--muted)" text-anchor="middle">${d.slice(8, 10)}.${d.slice(5, 7)}</text>` : '').join('')}
      <text x="${W - 150}" y="18" font-size="11" fill="#1f9d55">— техническая</text>
      <text x="${W - 150}" y="32" font-size="11" fill="#c0742e">— эксплуатационная</text>
    </svg>` : '<p class="muted">Мало дней с данными GPS — дневные пробеги копятся ночным сборщиком.</p>';
    const vehRows = sp.byVehicle.filter(r => r.op != null);
    const worstVeh = [...vehRows].sort((a, b) => a.op - b.op).slice(0, 5);
    const bestVeh = [...vehRows].sort((a, b) => b.op - a.op).slice(0, 3);
    const byDriver = new Map();
    for (const r of vehRows) {
      const name = (r.driver || '').trim();
      if (!name) continue;
      const agg = byDriver.get(name) || { ops: [], techs: [], plates: [] };
      agg.ops.push(r.op); if (r.tech) agg.techs.push(r.tech); agg.plates.push(r.plate);
      byDriver.set(name, agg);
    }
    const drivers = [...byDriver.entries()].map(([name, a]) => ({ name,
      op: a.ops.reduce((x, y) => x + y, 0) / a.ops.length,
      tech: a.techs.length ? a.techs.reduce((x, y) => x + y, 0) / a.techs.length : null,
      plates: a.plates.join(', ') }));
    const worstDrv = [...drivers].sort((a, b) => a.op - b.op).slice(0, 5);
    const bestDrv = [...drivers].sort((a, b) => b.op - a.op).slice(0, 3);
    const slowCust = [...sp.byCustomer].sort((a, b) => (b.dwellH ?? 0) - (a.dwellH ?? 0)).slice(0, 5);
    const fastCust = [...sp.byCustomer].sort((a, b) => b.op - a.op).slice(0, 3);
    const vtable = rows => `<table class="rtable bi-table"><thead><tr><th>ТС</th><th>Водитель</th>
      <th class="num">Экспл.</th><th class="num">Техн.</th><th class="num">Макс</th></tr></thead>
      <tbody>${rows.map(r => `<tr><td class="mono">${escapeHtml(r.plate)}</td><td>${escapeHtml((r.driver || '').slice(0, 24))}</td>
        <td class="num"><b>${r.op ?? '—'}</b></td><td class="num">${r.tech ?? '—'}</td>
        <td class="num ${r.maxSpeed > 110 ? 'bad' : ''}">${r.maxSpeed ? Math.round(r.maxSpeed) : '—'}</td></tr>`).join('')}</tbody></table>`;
    body = `<div class="rsums">
        <span class="rsum">Техническая (в движении): <b>${techAvg ? techAvg.toFixed(1) : '—'} км/ч</b></span>
        <span class="rsum">Эксплуатационная (рейс целиком): <b>${opAvg ? opAvg.toFixed(1) : '—'} км/ч</b></span>
        <span class="rsum">Рейсов: <b>${opSum.n}</b></span>
        <span class="rsum">GPS-пробег: <b>${Math.round(techSum.km).toLocaleString('ru-RU')} км</b></span>
        ${techAvg && opAvg ? `<span class="rsum">Машина движется <b>${Math.round(opAvg / techAvg * 100)}%</b> времени рейса</span>` : ''}
        ${sp.skipped ? `<span class="rsum" title="Рейсы со скоростью вне 5–80 км/ч: почти всегда кривые плановые километры (заглушка 500 км на дальнем плече) — исключены из расчёта, чтобы не топить показатели машин и водителей. Чините дистанции в заявках">⚠ отброшено рейсов с кривыми км: <b>${sp.skipped}</b></span>` : ''}</div>
      <p class="geohint">Техническая — пробег с одометра CAN-шины (у машин без CAN — фолбэк GPS)
        на часы движения; потолок ~65–70. Эксплуатационная —
        километры рейса на всё его время: разрыв между ними = стоянки (погрузка, выгрузка, очереди,
        отдых). Рычаг — не газ, а сокращение стоянок: смотрите разрез «Клиенты».</p>
      ${(() => {
        // Водопад скорости (этап 1 проекта «Скорости», 22.09): куда
        // уходит время рейса — только по чистым цепочкам отметок
        // (мониторинг — справка, канон времени — наша механика).
        const wf = sp.waterfall;
        const sn = sp.norms;
        if (!wf) return '';
        const perTrip = v => (v / wf.n).toFixed(1);
        const pct = v => Math.round(v / wf.totH * 100);
        const vRoad = wf.roadH ? (wf.km / wf.roadH).toFixed(1) : '—';
        const vTrip = wf.totH ? (wf.km / wf.totH).toFixed(1) : '—';
        const discipline = wf.total ? Math.round(wf.n / wf.total * 100) : 0;
        return `<h4>⏱ Куда уходит скорость — средний рейс за период (${wf.n} рейсов с чистой цепочкой отметок)</h4>
        <table class="rtable bi-table"><thead><tr><th>Фаза рейса</th><th class="num">Часов</th><th class="num">Доля времени</th><th>Чей процесс</th></tr></thead><tbody>
          <tr><td>Подача и ожидание погрузки</td><td class="num">${perTrip(wf.preH)}</td><td class="num">${pct(wf.preH)}%</td><td>логистика</td></tr>
          <tr><td>Ворота погрузки</td><td class="num">${perTrip(wf.loadH)}</td><td class="num">${pct(wf.loadH)}%</td><td>клиент/претензии</td></tr>
          <tr><td>Дорога (убыл с погрузки → прибыл на выгрузку)</td><td class="num">${perTrip(wf.roadH)}</td><td class="num">${pct(wf.roadH)}%</td><td>водитель + РТО</td></tr>
          <tr><td><b>Ворота выгрузки</b> <small class="muted">цель ${sp.gateTarget || 6} ч</small></td><td class="num"><b>${perTrip(wf.unloadH)}</b></td><td class="num"><b>${pct(wf.unloadH)}%</b></td><td>клиент/претензии</td></tr>
          <tr><td><b>Весь рейс</b></td><td class="num"><b>${perTrip(wf.totH)}</b></td><td class="num">100%</td><td>${Math.round(wf.km / wf.n)} км в среднем</td></tr>
        </tbody></table>
        <p class="muted" style="margin:4px 0 2px">Каскад скоростей: в движении <b>${techAvg ? techAvg.toFixed(1) : '—'}</b> (Пилот, справка)
          → по дороге с отдыхом <b>${vRoad}</b> → рейс целиком <b>${vTrip} км/ч</b> (канон по отметкам).
          Разрыв «дорога → рейс» — это ворота и подача: главный рычаг — ворота выгрузки.</p>
        <p class="muted" style="margin:2px 0 8px">Дисциплина отметок: чистая цепочка у <b>${wf.n} из ${wf.total}</b> рейсов периода (${discipline}%) —
          только они учат нормативы. Жёлтые «📡 сверьте отметку» в Диспетчере поднимают эту долю.${sn && sn.ve != null
            ? ` Живые нормативы 28 дн: Vт ${sn.vt ?? '—'} · дорожная ${sn.vroad ?? '—'} · Vэ ${sn.ve} км/ч (реестр «🧠 Живые нормативы»).` : ''}</p>`;
      })()}
      ${chart}
      <h4>🚛 ТС: тянут скорость вниз</h4>${vtable(worstVeh)}
      <h4 style="margin-top:8px">🚛 ТС: лучшие</h4>${vtable(bestVeh)}
      <h4 style="margin-top:8px">👤 Водители: медленные рейсы</h4>
      <table class="rtable bi-table"><thead><tr><th>Водитель</th><th>ТС</th><th class="num">Экспл.</th><th class="num">Техн.</th></tr></thead>
      <tbody>${worstDrv.map(d => `<tr><td>${escapeHtml(d.name.slice(0, 28))}</td><td class="mono">${escapeHtml(d.plates)}</td>
        <td class="num"><b>${d.op.toFixed(1)}</b></td><td class="num">${d.tech ? d.tech.toFixed(0) : '—'}</td></tr>`).join('')}</tbody></table>
      <p class="muted" style="margin:2px 0 8px">Лучшие: ${bestDrv.map(d => `${escapeHtml(d.name.split(' ')[0])} ${d.op.toFixed(0)}`).join(' · ')} км/ч.
        Низкая эксплуатационная при нормальной технической — водитель долго стоит (загрузка/отдых/дисциплина), а не медленно едет.</p>
      <h4>🏭 Клиенты: где машины теряют время</h4>
      <table class="rtable bi-table"><thead><tr><th>Клиент</th><th class="num">Рейсов</th>
        <th class="num">Ср. время на точке</th><th class="num">Экспл. скорость рейсов</th></tr></thead>
      <tbody>${slowCust.map(c => `<tr><td>${escapeHtml(c.name.slice(0, 30))}</td><td class="num">${c.trips}</td>
        <td class="num ${c.dwellH > (sp.gateTarget || 6) ? 'bad' : ''}"><b>${c.dwellH ?? '—'} ч</b></td><td class="num">${c.op}</td></tr>`).join('')}</tbody></table>
      <p class="muted" style="margin:2px 0">Быстрые клиенты: ${fastCust.map(c => `${escapeHtml(c.name.slice(0, 18))} ${c.op}`).join(' · ')} км/ч.
        Долгие стоянки у клиента — кандидаты на претензии «⏳ Простои П/В».</p>`;
  } else if (kind === 'history') {
    const history = await api('/api/periods/history');
    const plans = Object.fromEntries((data.revenuePlans || []).map(plan => [plan.period_start, Number(plan.target_net)]));
    const liveLabel = new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' })
      .format(new Date(`${from}T00:00:00Z`));
    const livePlan = plans[`${from.slice(0, 7)}-01`] || 0;
    const rows = [{
      label: liveLabel, live: true, revenuePlan: livePlan, metrics: report
    }, ...history.items.map(item => ({
      label: item.label, live: false, currentBasis: item.currentBasis,
      revenuePlan: Number(item.metrics.revenuePlan || 0), metrics: item.metrics
    }))].map(row => {
      const m = row.metrics;
      const util = row.currentBasis || m.utilization || {};
      const execution = row.revenuePlan ? Math.round(m.netRevenue / row.revenuePlan * 100) : null;
      return `<tr><td>${escapeHtml(row.label)}${row.live ? ' <span class="badge ok">текущий</span>' : ''}</td>
        <td class="num">${row.revenuePlan ? rub(row.revenuePlan) : '—'}</td>
        <td class="num">${rub(m.factRevenue)}</td><td class="num">${rub(m.netRevenue)}</td>
        <td class="num ${execution != null && execution < 90 ? 'danger' : ''}">${execution != null ? `${execution}%` : '—'}</td>
        <td class="num ${m.operationalProfit < 0 ? 'danger' : ''}">${rub(m.operationalProfit)}</td>
        <td class="num">${pct(m.operationalMargin)}</td>
        <td class="num">${pct(util.ktg)}/${pct(util.kvl, 2)}/${pct(util.kip)}</td>
        <td class="num">${m.trips}</td></tr>`;
    }).join('');
    body = `<div class="geohint">Завершённые периоды фиксируются кнопкой «🏁 Закрыть период» в кабине руководителя.
      «Заработано» — вся выручка без НДС по дате выгрузки; «Выполнено» — уже выгружено. Коэффициенты за все периоды рассчитаны по актуальным часам, суммы закрытых периодов взяты из снимков.</div>
      <table class="rtable bi-table"><thead><tr><th>Период</th><th class="num">План</th><th class="num">Выполнено</th><th class="num">Заработано</th><th class="num">Вып. плана</th><th class="num">Опер. прибыль</th><th class="num">Опер. маржа</th><th class="num">КТГ/КВЛ/КИП</th><th class="num">Рейсов</th></tr></thead>
        <tbody>${rows}</tbody></table>
      ${history.items.length ? '' : '<div class="geohint" style="margin-top:8px">Завершённых периодов пока нет.</div>'}`;
  }

  // Экранный вид — BI (шапка-полоса, плитки .rsum, таблицы .bi-table);
  // печать идёт тем же модалом (window.print) — @media print в bi/boss.css.
  return `<div class="report boss-report">
    <div class="boss-report-h">
      <h3><span style="color:var(--teal);font-weight:800">Пегас-Авто</span> · ${REPORT_TITLES[kind] || 'Отчёт'}</h3>
      <div class="geohint">Период: ${fmtDay(from)} – ${fmtDay(to)} (${u.days} дн) · сформирован ${new Date().toLocaleDateString('ru-RU')}</div>
    </div>
    ${body}
  </div>`;
}
