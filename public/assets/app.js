import {plCard} from './pl.js';
import { editFleetVehicle } from './fleet-editor.js';
import { api, attachSearch, escapeHtml, formatDate, formatDateTime, formValues, logout, money, routeLabel, setTimeZone, setupTheme, timeZone, toLocalInput, toast, transitHours, wireSelectSearch, tripBusyUntilMs, tripBusyFromMs, captureViewScroll, restoreViewScroll, windowWarningModal, setMoneyHidden } from './api.js';
import { renderGeoMap } from './map.js';
import { renderMonitoring } from './monitoring.js';
import { vehicleInfoDialog } from './vehicle-info.js';
import { periodAssignDialog, shiftStateAt } from './resource.js';
import { renderBoss } from './boss.js';
import { renderRoutes } from './routes.js';
import { renderDashboard } from './dashboard.js';
import { renderFlows } from './flows.js';
import { renderPrografik } from './prografik.js';
import { renderIncidents } from './incidents.js';
import { renderExpenses } from './expenses.js';
import { deliveryPlanDialog } from './delivery-plan.js';
import { fleetPlanDialog } from './fleet-plan.js';
import { buildReport, wireReport } from './reports.js';
import { assignDialog, editOrderDialog, renderSales, regionOfPlace } from './sales.js';
import { renderLogist } from './logist.js';
import { mountChatPage, setupChat, unmountChatPage } from './chat.js';
import { setupGuide } from './guide.js';
import { attendanceDialog, DISP_KINDS, parkScheduleKeeper, renderResource, timesheetDialog } from './resource.js';
import { fireReasonDialog, renderStaff } from './staff.js';
import { renderStructure } from './structure.js';
import { renderGoals } from './goals.js';
import { renderCfo } from './cfo.js';
import { renderField } from './field.js';
import { renderKpi } from './kpi.js';
import { renderGate } from './gate.js';
import { renderRelease } from './release.js';
import { renderTripDocs } from './trip-docs.js';
import { renderSafety } from './safety.js';
import { renderBridge } from './bridge.js';
import { openVehicleCard, renderToBoard } from './vehicle-card.js';
import { renderPayroll } from './payroll.js';
import { renderCrm, renderPayments } from './crm.js';
import { renderParts } from './parts.js';
import { renderReportsHub } from './reports-hub.js';
import { renderArm } from './arm.js';
import { renderRemzona } from './remzona.js';
import { transferPlaceOf, transferDialog } from './transfer.js';
import { callSearchDialog, setTopics, watchIncomingCalls } from './call-card.js';
import { setupVehicleHover } from './vehicle-hover.js';
import { renderDispatcher } from './dispatcher.js';
import { waitingLabel } from './pipeline.js';

// ТВ-режим табло переживает перезагрузку страницы (ночной рестарт
// ТВ-компьютера): выбор хранится в localStorage, и приложение сразу
// открывает «Дашборд», где ротация возобновится сама (dashboard.js).
let savedDashTv = false;
try { savedDashTv = localStorage.getItem('pl_dash_tv') === '1'; } catch { /* ок */ }

const state = {
  data: null,
  month: null,
  type: 'all',
  panel: null,
  view: savedDashTv ? 'dashboard' : 'gantt',
  permissions: new Set()
};

const byId = id => document.getElementById(id);
const can = permission => state.permissions.has(permission);
const daysBetween = (a, b) => (new Date(b) - new Date(a)) / 86_400_000;
const isoInput = date => toLocalInput(date);

function monthStart(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

function addMonths(date, count) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + count, 1));
}

function monthDays(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
}

// Отдел структуры направления СТ — по должности сотрудника (блок 1
// «Слияния», 05.11); роль — только фолбэк, пока должность не назначена.
// Цвет отдела закреплён бренд-платформой (Штаб — янтарь, Логистика —
// синий, Эксплуатация — зелёный, ТОиР — бирюза). Диспетчеры роли
// dispatcher — диспетчеры-логисты группы контроля, это Логистика;
// resource — диспетчер учёта и начальники колонн, это Эксплуатация.
const ROLE_DEPT = {
  admin: 'staff', manager: 'staff', accountant: 'staff',
  logist: 'log', sales: 'log', dispatcher: 'log',
  resource: 'drv',
  mechanic: 'toir'
};
const DEPT_LABELS = { staff: 'Штаб', log: 'Логистика', drv: 'Эксплуатация', toir: 'ТОиР' };

function setupUser() {
  setTimeZone(state.data.settings.general.timezone);
  const user = state.data.user;
  state.permissions = new Set(user.permissions);
  byId('officeTimesheet').hidden = !user.officeTimesheet;
  byId('profileName').textContent = user.fullName;
  // Роль-набор (07.11) — подписью набора, а не перечнем кодов прав.
  const roleTitle = user.access?.setTitles?.length ? user.access.setTitles.join(' + ') : user.roleLabel;
  byId('profileRole').textContent = user.guest ? `${roleTitle} · 👁 гостевой режим` : roleTitle;
  byId('profileRole').title = user.guest ? `Только просмотр: права редактирования отключены${user.guestUntil ? ` · доступ до ${formatDate(user.guestUntil)}` : ''}` : '';
  byId('avatar').textContent = user.fullName.trim().charAt(0).toUpperCase();
  const dept = user.dept || (user.roles || [user.role]).map(role => ROLE_DEPT[role]).find(Boolean);
  if (dept) {
    document.documentElement.dataset.dept = dept;
    byId('avatar').title = `Отдел: ${DEPT_LABELS[dept]}${user.positionTitle ? ` · ${user.positionTitle}` : ''}`;
    try { localStorage.setItem('pl_dept', dept); } catch { /* приватный режим */ }
  }
  renderCascade();
  // «Скрыто» вместо «0 ₽» у роли без денег (сервер вырезал суммы).
  setMoneyHidden(user.access && !user.access.legacy && user.access.money === 'none');
  // Стартовый экран — «Моё рабочее место» у всех (АРМ Э4, 07.11): у
  // руководителей отделов поле уже внутри АРМ. Исключение — пост КПП
  // (охраннику сразу нужен журнал въезда). Без АРМ — прежнее «Моё поле».
  // Вкладка перезагрузилась (самообновление после выкладки, F5) — человек
  // возвращается на экран, где работал, а не на стартовый (жалоба
  // диспетчеров 11.11: после автообновления выбрасывало на «Моё рабочее
  // место»). Экран помнит вкладка (sessionStorage); новый вход — стартовый.
  if (!state.fieldLanded) {
    let saved = '';
    try { saved = sessionStorage.getItem('pl_view') || ''; } catch { /* приват-режим */ }
    const known = saved && MAIN_VIEWS.find(view => view.id === saved);
    if (known && known.show() && viewAllowed(saved)) { state.fieldLanded = true; state.view = saved; }
  }
  if (!state.fieldLanded && user.access && !user.access.legacy) {
    const access = user.access;
    const guardPost = access.sets.length === 1 && access.sets[0] === 'guard';
    if (access.views.includes('arm') && !guardPost) { state.fieldLanded = true; state.view = 'arm'; }
    else if (access.views.includes('field')) { state.fieldLanded = true; state.view = 'field'; }
  }
  byId('settingsLink').classList.toggle('hidden', !(user.roles || [user.role]).includes('admin'));
}

function setupFilters() {
  const types = ['all', ...state.data.reference.vehicleTypes.map(type => type.name)];
  byId('typeFilter').innerHTML = `${types.map(type =>
    `<button data-type="${escapeHtml(type)}" class="${type === state.type ? 'active' : ''}">
      ${type === 'all' ? 'Все ТС' : escapeHtml(type)}
    </button>`).join('')}
    <input id="ganttSearch" class="block-search" placeholder="Поиск: ТС, водитель, заказчик, маршрут"
      value="${escapeHtml(state.ganttQuery || '')}">`;
  byId('typeFilter').onclick = event => {
    const button = event.target.closest('[data-type]');
    if (!button) return;
    state.type = button.dataset.type;
    setupFilters();
    renderTimeline();
  };
  attachSearch(byId('ganttSearch'), value => {
    state.ganttQuery = value;
    return renderTimeline();
  });
}

function conflictIds(trips) {
  const conflicts = new Set();
  const grouped = {};
  for (const trip of trips.filter(item => item.status !== 'rejected')) {
    (grouped[trip.vehicle_id] ||= []).push(trip);
  }
  for (const vehicleTrips of Object.values(grouped)) {
    for (let i = 0; i < vehicleTrips.length; i += 1) {
      for (let j = i + 1; j < vehicleTrips.length; j += 1) {
        const a = vehicleTrips[i];
        const b = vehicleTrips[j];
        const overlap = Math.min(new Date(a.ends_at), new Date(b.ends_at)) -
          Math.max(new Date(a.starts_at), new Date(b.starts_at));
        if (overlap > 6 * 3_600_000) {
          conflicts.add(a.id);
          conflicts.add(b.id);
        }
      }
    }
  }
  return conflicts;
}

function criticalIds(trips, dispositions) {
  // «Резерв под заказ» — не недоступность, критичность не создаёт.
  return new Set(trips.filter(trip => trip.status !== 'rejected' && dispositions.some(item =>
    item.kind !== 'reserve' && item.vehicle_id === trip.vehicle_id &&
    new Date(trip.starts_at) < new Date(item.ends_at) &&
    new Date(item.starts_at) < new Date(trip.ends_at))).map(trip => trip.id));
}

// Обозримый период канвы: неделя (−2…+5 от выбранной даты, по умолчанию),
// две недели (−3…+11) или календарный месяц. Чем короче период, тем шире
// день — на неделе видна почасовая детализация.
function ganttView() {
  const range = state.ganttRange || 'week';
  const anchorIso = state.selectedDay || new Date().toISOString().slice(0, 10);
  const anchorMs = Date.parse(`${anchorIso}T00:00:00Z`);
  const base = Number(state.data.settings.general.plannerCellWidth || 44);
  if (range === 'month') {
    const start = monthStart(new Date(anchorMs));
    return { range, start, days: monthDays(start), dayWidth: base };
  }
  if (range === 'two') return { range, start: new Date(anchorMs - 3 * 86_400_000), days: 14, dayWidth: base * 2 };
  return { range, start: new Date(anchorMs - 2 * 86_400_000), days: 7, dayWidth: base * 4 };
}

function renderTimeline() {
  const view = ganttView();
  const days = view.days;
  const dayWidth = view.dayWidth;
  const viewStart = view.start;
  const viewEnd = new Date(viewStart.getTime() + days * 86_400_000);
  document.documentElement.style.setProperty('--planner-day-width', `${dayWidth}px`);
  // Отклонённые рейсы на канву не попадают: оперативной информации они не
  // несут, а полупрозрачные плашки съедали читаемость (30 наложений).
  // История сохраняется в отчётности: «Руководитель → Отчёты → Отклонённые
  // рейсы» и реестр заявок; причина — в карточке рейса.
  const visibleTrips = state.data.trips.filter(trip =>
    trip.status !== 'rejected' &&
    new Date(trip.starts_at) < viewEnd && new Date(trip.ends_at) > viewStart);
  // Поиск по странице: строка остаётся, если совпала сцепка (номер, водитель,
  // тип) или любой её рейс месяца (маршрут, заказчик).
  const ganttQuery = (state.ganttQuery || '').toLowerCase();
  const vehicleMatches = vehicle =>
    `${vehicle.plate} ${vehicle.driver_name || ''} ${vehicle.type_name || ''}`.toLowerCase().includes(ganttQuery) ||
    visibleTrips.some(trip => trip.vehicle_id === vehicle.id &&
      `${routeLabel(trip)} ${trip.customer_name || ''}`.toLowerCase().includes(ganttQuery));
  // Фильтр по геозоне (клик в легенде): где сцепка находится НА ДАТУ —
  // выбранный день (клик по шапке / календарик) или сегодня. Позиция — зона
  // выгрузки последнего рейса, начавшегося к концу этой даты (идущий рейс —
  // зона, куда движется); без рейсов — зона приписки.
  const nowMoment = Date.now();
  const zoneDayIso = state.selectedDay || new Date().toISOString().slice(0, 10);
  const zoneDayEndMs = Date.parse(`${zoneDayIso}T23:59:59Z`);
  const legendDayLabelOf = () => new Intl.DateTimeFormat('ru-RU',
    { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${zoneDayIso}T12:00:00Z`));
  const zoneOfVehicleAt = vehicle => {
    const lastTrip = state.data.trips
      .filter(trip => trip.vehicle_id === vehicle.id && trip.status !== 'rejected' &&
        Date.parse(trip.starts_at) <= zoneDayEndMs)
      .sort((a, b) => b.ends_at.localeCompare(a.ends_at))[0];
    // Перегон порожним переставляет сцепку: после прибытия она стоит там,
    // куда её пригнали, а не там, где выгрузилась.
    const moved = transferPlaceOf(state.data, vehicle.id, zoneDayEndMs);
    if (moved && (!lastTrip || moved.at >= Date.parse(lastTrip.ends_at))) {
      const address = (state.data.reference.addresses || [])
        .find(item => item.name === moved.name);
      return address?.zone_name || moved.name || vehicle.zone_name;
    }
    return lastTrip ? lastTrip.to_name : vehicle.zone_name;
  };
  const vehicleInZone = vehicle => zoneOfVehicleAt(vehicle) === state.ganttZone;
  // Субъект местоположения сцепки на дату — тот же каскад, что в продажах:
  // адрес выгрузки заявки последнего рейса, иначе пункт/зона по справочнику.
  const regionOfVehicleAt = vehicle => {
    const lastTrip = state.data.trips
      .filter(trip => trip.vehicle_id === vehicle.id && trip.status !== 'rejected' &&
        Date.parse(trip.starts_at) <= zoneDayEndMs)
      .sort((a, b) => b.ends_at.localeCompare(a.ends_at))[0];
    const movedTo = transferPlaceOf(state.data, vehicle.id, zoneDayEndMs);
    if (movedTo && (!lastTrip || movedTo.at >= Date.parse(lastTrip.ends_at))) {
      return movedTo.region || regionOfPlace(state.data, movedTo.name, '');
    }
    if (!lastTrip) return regionOfPlace(state.data, '', vehicle.zone_name);
    const order = lastTrip.order_id
      ? (state.data.orders || []).find(item => item.id === lastTrip.order_id) : null;
    const byOrder = order?.to_address_id ? (state.data.reference.addresses || [])
      .find(item => item.id === order.to_address_id)?.region : '';
    if (byOrder) return byOrder;
    return regionOfPlace(state.data, lastTrip.to_point, lastTrip.to_name);
  };
  const vehicles = state.data.vehicles.filter(vehicle =>
    vehicle.status !== 'out' && (state.type === 'all' || vehicle.type_name === state.type) &&
    (!ganttQuery || vehicleMatches(vehicle)) &&
    (!state.ganttZone || vehicleInZone(vehicle)) &&
    (!state.ganttRegion || regionOfVehicleAt(vehicle) === state.ganttRegion) &&
    (!state.ganttState || vehicleDayState(vehicle, zoneDayIso).key === state.ganttState));
  const conflicts = conflictIds(state.data.trips);
  const critical = criticalIds(state.data.trips, state.data.dispositions || []);
  const dayLabel = ms => new Intl.DateTimeFormat('ru-RU',
    { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(ms));
  byId('periodLabel').textContent = view.range === 'month'
    ? new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(viewStart)
    : `${dayLabel(viewStart.getTime())} – ${dayLabel(viewEnd.getTime() - 86_400_000)}`;
  byId('rangeTabs').innerHTML = [['week', 'Неделя'], ['two', '2 нед'], ['month', 'Месяц']]
    .map(([key, label]) => `<button data-range="${key}" class="${view.range === key ? 'active' : ''}">${label}</button>`).join('');
  byId('rangeTabs').onclick = event => {
    const button = event.target.closest('[data-range]');
    if (!button) return;
    state.ganttRange = button.dataset.range;
    renderTimeline();
  };
  const todayIndex = Math.floor((Date.now() - viewStart.getTime()) / 86_400_000);
  const isToday = index => index === todayIndex;
  const dayIsoOf = index => new Date(viewStart.getTime() + index * 86_400_000).toISOString().slice(0, 10);
  const isSelected = index => state.selectedDay === dayIsoOf(index);
  const headerDays = Array.from({ length: days }, (_, index) => {
    const date = new Date(viewStart.getTime() + index * 86_400_000);
    const weekend = [0, 6].includes(date.getUTCDay());
    const hours = view.range === 'week'
      ? '<span class="hrs"><i>06</i><i>12</i><i>18</i></span>' : '';
    return `<div class="day-cell ${weekend ? 'weekend' : ''} ${isToday(index) ? 'today' : ''} ${isSelected(index) ? 'selected' : ''}"
      data-day-iso="${dayIsoOf(index)}" title="Аналитика дня"><strong>${date.getUTCDate()}</strong>
      <small>${new Intl.DateTimeFormat('ru-RU', { weekday: 'short', timeZone: 'UTC' }).format(date)}</small>${hours}</div>`;
  }).join('');
  // Цвета и подписи видов диспозиций — те же, что в «Ресурсе»: ремонт,
  // пересменка, без водителя и плановая работа различимы прямо на канве.
  const dispositionMeta = kind => DISP_KINDS.find(item => item.kind === kind) ||
    { label: kind, short: kind, color: 'var(--muted)' };
  const nowMs = Date.now();
  const rows = vehicles.map(vehicle => {
    const vehicleTrips = visibleTrips.filter(trip => trip.vehicle_id === vehicle.id);
    const dayStatus = vehicleDayState(vehicle, zoneDayIso);
    const grid = Array.from({ length: days }, (_, index) => {
      const date = new Date(viewStart.getTime() + index * 86_400_000);
      return `<div class="grid-day ${view.range === 'week' ? 'hours6' : ''} ${[0, 6].includes(date.getUTCDay()) ? 'weekend' : ''} ${isToday(index) ? 'today' : ''} ${isSelected(index) ? 'selected' : ''}"></div>`;
    }).join('');
    // Видимые границы рейсов строки (с min-width плашки) — по ним диспозиции
    // и хвосты уходят на второй план, чтобы канва не превращалась в кашу.
    const tripBoxes = vehicleTrips
      .filter(trip => trip.status !== 'rejected')
      .map(trip => {
        const bs = Math.max(0, daysBetween(viewStart, new Date(Math.max(new Date(trip.starts_at), viewStart)))) * dayWidth;
        return { l: bs, r: bs + Math.max(28,
          daysBetween(new Date(Math.max(new Date(trip.starts_at), viewStart)),
            new Date(Math.min(new Date(trip.ends_at), viewEnd))) * dayWidth - 3) };
      });
    const overlapsTrips = (l, r) => tripBoxes.some(box => l < box.r - 6 && box.l < r - 6);
    const dispositionBoxes = [];
    const dispositionBlocks = (state.data.dispositions || [])
      .filter(item => item.vehicle_id === vehicle.id &&
        new Date(item.starts_at) < viewEnd && new Date(item.ends_at) > viewStart)
      .map(item => {
        const visibleStart = new Date(Math.max(new Date(item.starts_at), viewStart));
        const visibleEnd = new Date(Math.min(new Date(item.ends_at), viewEnd));
        const left = Math.max(0, daysBetween(viewStart, visibleStart)) * dayWidth;
        const width = Math.max(10, daysBetween(visibleStart, visibleEnd) * dayWidth - 2);
        // Диспозиция, накрытая рейсом, — лентой по верхнему краю: цвет и
        // подсказка остаются, рейс читается целиком. Пересечение двух
        // диспозиций — вторая в нижней половине.
        const under = overlapsTrips(left, left + width);
        const lower = !under && dispositionBoxes.some(box => left < box.r - 6 && box.l < left + width - 6);
        dispositionBoxes.push({ l: left, r: left + width });
        const meta = dispositionMeta(item.kind);
        // «Резерв» — фоновая пометка плана, не событие: приглушается,
        // чтобы не спорить с плашками рейсов и проблемными диспозициями.
        return `<span class="dispo ${item.kind === 'reserve' ? 'reserve' : ''} ${under ? 'under' : ''} ${lower ? 'lower' : ''}" data-disposition="${item.id}"
          style="left:${left}px;width:${width}px;--dc:${meta.color}"
          title="${meta.label} · ${formatDateTime(item.starts_at)} → ${formatDateTime(item.ends_at)}${item.note ? `
${escapeHtml(item.note)}` : ''}"><b>${meta.short}</b>${item.note && width > 90 ? ` · ${escapeHtml(item.note)}` : ''}</span>`;
      }).join('');
    const calcSettings = state.data.settings.calculation;
    // Любое ВИДИМОЕ наложение плашек (конфликт назначения, вывод следующего
    // рейса на линию заранее, короткие рейсы с минимальной шириной 28px)
    // раскладывается в два яруса половинной высоты — обе плашки читаются.
    // Раньше ярусы получали только конфликты назначения, и штатные
    // пересечения плановых времён рисовались друг на друге.
    const laneEnds = [-Infinity, -Infinity];
    const sortedForLanes = [...vehicleTrips]
      .sort((a, b) => String(a.starts_at).localeCompare(String(b.starts_at)));
    const laneByTrip = new Map();
    for (const trip of sortedForLanes) {
      const bs = Math.max(0, daysBetween(viewStart, new Date(Math.max(new Date(trip.starts_at), viewStart)))) * dayWidth;
      const be = bs + Math.max(28,
        daysBetween(new Date(Math.max(new Date(trip.starts_at), viewStart)),
          new Date(Math.min(new Date(trip.ends_at), viewEnd))) * dayWidth - 3);
      if (bs >= laneEnds[0] - 6) { laneByTrip.set(trip.id, ''); laneEnds[0] = be; }
      else if (bs >= laneEnds[1] - 6) { laneByTrip.set(trip.id, 'split-bottom'); laneEnds[1] = be; }
      else {
        // Третье одновременное наложение — редкость: кладём в менее занятый ярус.
        const lane = laneEnds[0] <= laneEnds[1] ? 0 : 1;
        laneByTrip.set(trip.id, lane === 0 ? '' : 'split-bottom');
        laneEnds[lane] = Math.max(laneEnds[lane], be);
      }
      // Верхний ярус ужимается, только если нижний занят рядом.
    }
    // Плашкам верхнего яруса, соседствующим с нижним, — половинная высота.
    for (const trip of sortedForLanes) {
      if (laneByTrip.get(trip.id) !== '') continue;
      const bs = Math.max(0, daysBetween(viewStart, new Date(Math.max(new Date(trip.starts_at), viewStart)))) * dayWidth;
      const be = bs + Math.max(28,
        daysBetween(new Date(Math.max(new Date(trip.starts_at), viewStart)),
          new Date(Math.min(new Date(trip.ends_at), viewEnd))) * dayWidth - 3);
      const nearLower = sortedForLanes.some(other => laneByTrip.get(other.id) === 'split-bottom' &&
        (() => {
          const os = Math.max(0, daysBetween(viewStart, new Date(Math.max(new Date(other.starts_at), viewStart)))) * dayWidth;
          const oe = os + Math.max(28,
            daysBetween(new Date(Math.max(new Date(other.starts_at), viewStart)),
              new Date(Math.min(new Date(other.ends_at), viewEnd))) * dayWidth - 3);
          return bs < oe - 6 && os < be - 6;
        })());
      if (nearLower) laneByTrip.set(trip.id, 'split-top');
    }
    const laneOf = trip => laneByTrip.get(trip.id) || '';
    const trips = vehicleTrips.map(trip => {
      const visibleStart = new Date(Math.max(new Date(trip.starts_at), viewStart));
      const visibleEnd = new Date(Math.min(new Date(trip.ends_at), viewEnd));
      const left = Math.max(0, daysBetween(viewStart, visibleStart)) * dayWidth;
      const width = Math.max(28, daysBetween(visibleStart, visibleEnd) * dayWidth - 3);
      const color = trip.from_color || '#3b6ea5';
      // Порожний подгон перед рейсом: штрихованный хвост длиной во время
      // перегона (км/50 × 1,5 — отдых включён), обрезается краем окна.
      let emptyTail = '';
      const emptyKm = Number(trip.empty_km) || 0;
      if (emptyKm > 0 && trip.status !== 'rejected') {
        const tailMs = transitHours(emptyKm, calcSettings, 0) * 3_600_000;
        // Хвост не может начинаться, пока машина ещё в предыдущем рейсе:
        // порожний подгон физически идёт после освобождения. Раньше хвост
        // рисовался поверх плашки предыдущего рейса на всю высоту.
        const prevEndMs = Math.max(-Infinity, ...vehicleTrips
          .filter(other => other.id !== trip.id && other.status !== 'rejected' &&
            Date.parse(other.ends_at) <= Date.parse(trip.starts_at) + 60_000)
          .map(other => Date.parse(other.ends_at)));
        const tailStart = new Date(Math.max(Date.parse(trip.starts_at) - tailMs,
          Number.isFinite(prevEndMs) ? prevEndMs : -Infinity, viewStart.getTime()));
        const tailEnd = new Date(Math.min(Date.parse(trip.starts_at), viewEnd.getTime()));
        const tailWidth = daysBetween(tailStart, tailEnd) * dayWidth - 1;
        if (tailWidth > 3) {
          emptyTail = `<span class="empty-tail" data-empty-trip="${trip.id}" style="left:${Math.max(0,
            daysBetween(viewStart, tailStart) * dayWidth)}px;width:${tailWidth}px"
            title="Порожний подгон ~${Math.round(emptyKm)} км (~${Math.round(tailMs / 3_600_000)} ч)&#10;Клик — спот-запрос планированию: найти груз на это плечо"></span>`;
        }
      }
      return `${emptyTail}<button class="trip ${conflicts.has(trip.id) ? 'conflict' : ''} ${laneOf(trip)} ${critical.has(trip.id) ? 'critical' : ''} ${trip.status === 'rejected' ? 'rejected' : ''} ${trip.status === 'plan' ? 'plan' : ''} ${width < 70 ? 'tiny' : ''}"
        data-trip="${trip.id}" style="left:${left}px;width:${width}px;background-color:${color}"
        title="${trip.order_no ? `Рейс №${trip.order_no}&#10;` : ''}${escapeHtml(routeLabel(trip))}&#10;Геозоны: ${escapeHtml(trip.from_name)} → ${escapeHtml(trip.to_name)}&#10;${formatDateTime(trip.starts_at)} → ${formatDateTime(trip.ends_at)}&#10;${escapeHtml(trip.customer_name)}${emptyKm
          ? `&#10;Порожний подгон ~${Math.round(emptyKm)} км` : ''}">
        <strong>${escapeHtml(routeLabel(trip))}</strong>
        <small>${trip.order_no ? `№${escapeHtml(String(trip.order_no))} · ` : ''}${escapeHtml(trip.customer_name)}</small>
      </button>`;
    }).join('');
    // ── Разрывы между плашками ──
    // «Ожидание погрузки» (>6 ч до назначенного рейса, сверх подгона) —
    // пунктир; >24 ч — жёлтый и кликабельный (спот-запрос, как хвост).
    // «Простой без работы» (>24 ч после последнего события, впереди пусто) —
    // янтарная штриховка до линии «сейчас», клик — запрос загрузки продажам.
    const allVehicleTrips = state.data.trips
      .filter(trip => trip.vehicle_id === vehicle.id && trip.status !== 'rejected')
      .sort((a, b) => a.starts_at.localeCompare(b.starts_at));
    const vehicleDispositions = (state.data.dispositions || [])
      .filter(item => item.vehicle_id === vehicle.id);
    const dispoCovers = (fromMs, toMs) => vehicleDispositions.some(item =>
      Date.parse(item.starts_at) < toMs && Date.parse(item.ends_at) > fromMs);
    const gapBar = (fromMs, toMs, cls, title, dataAttr) => {
      const visFrom = Math.max(fromMs, viewStart.getTime());
      const visTo = Math.min(toMs, viewEnd.getTime());
      if (visTo - visFrom < 30 * 60_000) return '';
      const left = daysBetween(viewStart, new Date(visFrom)) * dayWidth;
      const width = daysBetween(new Date(visFrom), new Date(visTo)) * dayWidth - 1;
      return `<span class="${cls}" style="left:${left}px;width:${Math.max(4, width)}px"
        title="${title}" ${dataAttr || ''}></span>`;
    };
    let gapBars = '';
    for (let i = 1; i < allVehicleTrips.length; i += 1) {
      const previous = allVehicleTrips[i - 1];
      const next = allVehicleTrips[i];
      const tailMs = Number(next.empty_km)
        ? transitHours(Number(next.empty_km), calcSettings, 0) * 3_600_000 : 0;
      const waitFrom = Date.parse(previous.ends_at);
      const waitTo = Date.parse(next.starts_at) - tailMs;
      const waitMs = waitTo - waitFrom;
      if (waitMs > 6 * 3_600_000 && !dispoCovers(waitFrom, waitTo)) {
        const long = waitMs > 24 * 3_600_000;
        gapBars += gapBar(waitFrom, waitTo, `gap-wait ${long ? 'long' : ''}`,
          `Ожидание погрузки ~${Math.round(waitMs / 3_600_000)} ч (рейс назначен)${long
            ? '&#10;Клик — спот: вставить короткое плечо в паузу' : ''}`,
          long ? `data-empty-trip="${next.id}"` : '');
      }
    }
    const lastEndMs = Math.max(0,
      ...allVehicleTrips.map(trip => Date.parse(trip.ends_at)),
      ...vehicleDispositions.map(item => Date.parse(item.ends_at)));
    const hasFuture = allVehicleTrips.some(trip => Date.parse(trip.ends_at) > nowMoment) ||
      vehicleDispositions.some(item => Date.parse(item.ends_at) > nowMoment);
    if (!hasFuture && lastEndMs > 0 && nowMoment - lastEndMs > 24 * 3_600_000) {
      const idleDays = Math.floor((nowMoment - lastEndMs) / 86_400_000);
      gapBars += gapBar(lastEndMs, nowMoment, 'gap-idle',
        `Простой ${idleDays} дн с ${formatDateTime(new Date(lastEndMs).toISOString())} — работы нет&#10;Клик — запрос загрузки в планирование`,
        `data-request-load="${vehicle.id}"`);
    }
    return `<div class="vehicle-row">
      <div class="vehicle-cell ${dayStatus.cls === 'idle' ? 'cell-idle' : ''}"><span class="vehicle-stripe"></span>
        <span class="vehicle-title res-vtitle"><strong class="mono vlink" data-vinfo="${vehicle.id}"
          title="Карточка ТС: рейс, простой, ремонт, отметки контролёра">${escapeHtml(vehicle.plate)}</strong>
        <small>${(() => {
          // Активная периодная подмена видна прямо в подписи ганта
          // (ТЗ Никулиной, 12.11): машину ведёт подменный, не постоянный.
          // Период самого постоянного (вахта на своей машине) — не подмена.
          const sub = (state.data.driverAssignments || []).find(item =>
            item.vehicle_id === vehicle.id &&
            Date.parse(item.starts_at) <= nowMoment && Date.parse(item.ends_at) > nowMoment &&
            String(item.driver_name || '').trim() !== String(vehicle.driver_name || '').trim());
          return sub
            ? `<span class="gantt-sub" title="Подмена до ${String(sub.ends_at).slice(0, 10).split('-').reverse().slice(0, 2).join('.')} · постоянный: ${escapeHtml(vehicle.driver_name || '—')}">${escapeHtml(sub.driver_name || '🚫 без водителя')} ⇄</span>`
            : escapeHtml(vehicle.driver_name || 'без водителя');
        })()} · ${escapeHtml(vehicle.type_name)}${(() => {
          // Накат заступившего водителя (24.10): км/сут с заступления —
          // для выравнивания нагрузки логистом прямо с Ганта.
          const rr = vehicle.run_rate;
          if (!rr) return '';
          if (rr.fresh) return ` · <span class="runrate-low" title="Водитель заступил сегодня">📏 новый</span>`;
          const target = Number(state.data.settings?.calculation?.dailyKmTarget ?? 500) || 500;
          const low = rr.perDay < target * 0.7;
          return ` · <span class="${low ? 'runrate-low' : 'runrate'}" title="${rr.assigned ? `Накат заступившего водителя: ${rr.perDay} км/сут за ${rr.days} дн (с ${rr.since.slice(8, 10)}.${rr.since.slice(5, 7)})` : `Закрепление не оформлено — накат машины за ${rr.days} дн`}${low ? ' — мало наката, приоритет при назначении' : ''}">📏 ${rr.perDay}${rr.assigned ? '' : '*'}</span>`;
        })()}</small>
        <small class="vday vday-${dayStatus.cls}" ${dayStatus.color ? `style="color:${dayStatus.color}"` : ''}
          title="Занятость сцепки на ${legendDayLabelOf()}">${escapeHtml(dayStatus.text)}</small></span>
      </div>
      <div class="track" data-vehicle="${vehicle.id}" style="width:${days * dayWidth}px"><div class="track-grid">${grid}</div>${gapBars}${dispositionBlocks}${trips}</div>
    </div>`;
  }).join('');
  const nowLine = (nowMoment > viewStart.getTime() && nowMoment < viewEnd.getTime())
    ? `<div class="now-line" style="left:${236 + daysBetween(viewStart, new Date(nowMoment)) * dayWidth}px"
        title="Сейчас · ${formatDateTime(new Date(nowMoment).toISOString())}"></div>` : '';
  byId('timeline').innerHTML = vehicles.length
    ? `<div class="timeline-head"><div class="vehicle-cell">Сцепка · водитель</div>${headerDays}</div>${rows}${nowLine}`
    : '<div class="empty-state">Нет ТС по выбранному фильтру</div>';
  document.querySelectorAll('[data-trip]').forEach(button =>
    button.addEventListener('click', () => {
      if (button.dataset.suppress) { delete button.dataset.suppress; return; }
      openTrip(state.data.trips.find(trip => trip.id === button.dataset.trip));
    }));
  document.querySelectorAll('[data-disposition]').forEach(block =>
    block.addEventListener('click', () => {
      const item = (state.data.dispositions || []).find(entry => entry.id === block.dataset.disposition);
      if (!item) return;
      // Перегон правится своими этапами в контроле на линии, а не формой
      // недоступности: у неё нет такого вида, и сохранение превращало
      // перегон в ремонт (кейс с869рх58 28.08).
      if (item.kind === 'transfer') {
        showModal(`<h2>🚚 Перегон порожним</h2>
          <p class="muted"><span class="mono">${escapeHtml(item.vehicle_plate || '')}</span>
            · ${escapeHtml(item.from_label || '—')} → <b>${escapeHtml(item.to_name || '—')}</b>
            · ${escapeHtml(item.purpose || '')}</p>
          <p>Выезд ${formatDateTime(item.starts_at)} · прибытие ${formatDateTime(item.ends_at)}${item.empty_km
    ? ` · ~${Math.round(item.empty_km)} км порожним` : ''}</p>
          <p>Этап: ${item.arrived_at ? `✅ прибыл ${formatDateTime(item.arrived_at)}`
    : item.departed_at ? '🛣 в пути' : item.driver_notified_at ? '⏳ ждём выезда' : '📋 задание не отправлено'}</p>
          <p class="muted">Отметки этапов и отмена перегона — в блоке «Диспетчер» → «🚚 Перегоны порожним»
            или в «Ресурсе» в списке перегонов.</p>
          <div class="modal-actions"><button type="button" class="button ghost" data-close>Закрыть</button></div>`);
        return;
      }
      openDisposition(item);
    }));
  // Клик по полосе простоя: запрос загрузки в планирование по сцепке.
  document.querySelectorAll('[data-request-load]').forEach(bar =>
    bar.addEventListener('click', async () => {
      const vehicle = state.data.vehicles.find(item => item.id === bar.dataset.requestLoad);
      if (!vehicle) return;
      if (!confirm(`Запросить планирование: сцепка ${vehicle.plate} простаивает — нужна загрузка?`)) return;
      try {
        await api(`/api/vehicles/${vehicle.id}/request-load`, { method: 'POST' });
        toast('Запрос загрузки отправлен планированию');
      } catch (error) { toast(error.message, 'error'); }
    }));
  // Клик по порожнему хвосту: спот-запрос продажам — найти груз на пустое
  // плечо (откуда сцепка гонит порожняк → куда едет под погрузку).
  document.querySelectorAll('[data-empty-tail], [data-empty-trip]').forEach(tail =>
    tail.addEventListener('click', async () => {
      const trip = state.data.trips.find(item => item.id === tail.dataset.emptyTrip);
      if (!trip) return;
      const previous = state.data.trips
        .filter(item => item.vehicle_id === trip.vehicle_id && item.status !== 'rejected' &&
          item.ends_at <= trip.starts_at)
        .sort((a, b) => b.ends_at.localeCompare(a.ends_at))[0];
      const fromRegion = previous
        ? regionOfPlace(state.data, previous.to_point, previous.to_name)
        : regionOfPlace(state.data, '', state.data.vehicles
            .find(vehicle => vehicle.id === trip.vehicle_id)?.zone_name);
      const toRegion = regionOfPlace(state.data, trip.from_point, trip.from_name);
      if (!fromRegion || !toRegion) { toast('Субъекты плеча не распознаны', 'error'); return; }
      if (!confirm(`Спот-запрос планированию: найти груз ${fromRegion} → ${toRegion}` +
        ` (~${Math.round(trip.empty_km)} км порожним, ${trip.vehicle_plate})?`)) return;
      try {
        await api('/api/spot-request', { method: 'POST', body: JSON.stringify({
          fromRegion, toRegion, km: trip.empty_km, aroundIso: trip.starts_at,
          vehicleId: trip.vehicle_id, vehiclePlate: trip.vehicle_plate }) });
        toast('Спот-запрос отправлен планированию');
      } catch (error) { toast(error.message, 'error'); }
    }));
  enableTripDrag(dayWidth);
  enableDispositionDraw(dayWidth, viewStart);
  // При первом показе месяца с текущим днём фокус на «сегодня −3 … +7 дней»:
  // канва прокручивается так, чтобы слева было видно три прошедших дня,
  // а неделя вперёд оставалась в кадре.
  if (view.range === 'month' && todayIndex >= 0 && todayIndex < days &&
      state.autoScrolledMonth !== viewStart.getTime()) {
    state.autoScrolledMonth = viewStart.getTime();
    document.querySelector('.board').scrollLeft = Math.max(0, todayIndex - 3) * dayWidth;
  }
  const horizonStart = monthStart(new Date(`${state.data.settings.general.horizonStart}T00:00:00Z`));
  const horizonEnd = addMonths(horizonStart, Number(state.data.settings.general.horizonMonths || 12) - 1);
  byId('periodPrev').disabled = view.range === 'month' && state.month <= horizonStart;
  byId('periodNext').disabled = view.range === 'month' && state.month >= horizonEnd;
}

function showDragLabel(x, y, text) {
  let element = document.getElementById('draglabel');
  if (!element) {
    element = document.createElement('div');
    element.id = 'draglabel';
    element.className = 'draglabel';
    document.body.append(element);
  }
  element.style.left = `${x + 12}px`;
  element.style.top = `${y - 32}px`;
  element.innerHTML = text;
  element.style.display = 'block';
}

function hideDragLabel() {
  const element = document.getElementById('draglabel');
  if (element) element.style.display = 'none';
}

// Перетаскивание рейсов по канве (перенос по дням/сцепкам, ручки изменения длительности) — по ТК 21.
function enableTripDrag(dayWidth) {
  if (!can('trips:write')) return;
  const dayMs = 86_400_000;
  document.querySelectorAll('.trip').forEach(element => {
    const trip = state.data.trips.find(item => item.id === element.dataset.trip);
    if (!trip || trip.status === 'rejected') return;
    element.insertAdjacentHTML('beforeend', '<span class="hres l"></span><span class="hres r"></span>');
    const durationDays = Math.max(1, Math.round(daysBetween(trip.starts_at, trip.ends_at)));
    let mode = null, startX = 0, moved = false, deltaDays = 0, targetVehicle = null;
    let originLeft = 0, originWidth = 0;
    element.addEventListener('pointerdown', event => {
      mode = event.target.classList.contains('hres')
        ? (event.target.classList.contains('l') ? 'l' : 'r') : 'move';
      startX = event.clientX; moved = false; deltaDays = 0; targetVehicle = null;
      originLeft = parseFloat(element.style.left); originWidth = parseFloat(element.style.width);
      element.setPointerCapture(event.pointerId);
      element.classList.add('dragging');
      event.preventDefault();
    });
    element.addEventListener('pointermove', event => {
      if (!mode) return;
      const dx = event.clientX - startX;
      if (Math.abs(dx) > 3) moved = true;
      if (!moved) return;
      deltaDays = Math.round(dx / dayWidth);
      if (mode === 'move') {
        element.style.left = `${originLeft + deltaDays * dayWidth}px`;
        element.style.pointerEvents = 'none';
        const track = document.elementFromPoint(event.clientX, event.clientY)?.closest('.track');
        element.style.pointerEvents = '';
        targetVehicle = track?.dataset.vehicle && track.dataset.vehicle !== trip.vehicle_id
          ? track.dataset.vehicle : null;
      } else if (mode === 'r') {
        deltaDays = Math.max(deltaDays, 1 - durationDays);
        element.style.width = `${Math.max(28, originWidth + deltaDays * dayWidth)}px`;
      } else {
        deltaDays = Math.min(deltaDays, durationDays - 1);
        element.style.left = `${originLeft + deltaDays * dayWidth}px`;
        element.style.width = `${Math.max(28, originWidth - deltaDays * dayWidth)}px`;
      }
      const shiftStart = mode !== 'r' ? deltaDays : 0;
      const shiftEnd = mode !== 'l' ? deltaDays : 0;
      const from = new Date(Date.parse(trip.starts_at) + shiftStart * dayMs);
      const to = new Date(Date.parse(trip.ends_at) + shiftEnd * dayMs);
      const plate = targetVehicle
        ? state.data.vehicles.find(vehicle => vehicle.id === targetVehicle)?.plate : '';
      showDragLabel(event.clientX, event.clientY,
        `${formatDateTime(from)} → ${formatDateTime(to)}${plate ? `<span> · на ${escapeHtml(plate)}</span>` : ''}`);
    });
    element.addEventListener('pointerup', async event => {
      if (!mode) return;
      const finished = mode;
      mode = null;
      element.releasePointerCapture(event.pointerId);
      element.classList.remove('dragging');
      hideDragLabel();
      if (!moved) return;
      element.dataset.suppress = '1';
      const shift = value => new Date(Date.parse(value) + deltaDays * dayMs).toISOString();
      let payload = null;
      if (finished === 'move' && (deltaDays || targetVehicle)) {
        payload = { startsAt: shift(trip.starts_at), endsAt: shift(trip.ends_at) };
        if (targetVehicle) payload.vehicleId = targetVehicle;
      } else if (finished === 'r' && deltaDays) {
        payload = { endsAt: shift(trip.ends_at) };
      } else if (finished === 'l' && deltaDays) {
        payload = { startsAt: shift(trip.starts_at) };
      }
      if (!payload) { renderTimeline(); return; }
      try {
        const result = await api(`/api/trips/${trip.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
        toast(targetVehicle ? 'Рейс перенесён на другую сцепку' : 'Сроки рейса обновлены');
        await reload();
        // Мягкий сторож: рейс лёг поверх диспозиции (ремонт/стоянка).
        windowWarningModal(showModal, [result.dispoWarning], '⚠ Рейс перенесён — проверьте');
      } catch (error) {
        toast(error.message, 'error');
        renderTimeline();
      }
    });
  });
}

// Рисование интервала недоступности мышью по пустой области строки ТС — по ТК 21.
function enableDispositionDraw(dayWidth, viewStart) {
  if (!can('fleet:write')) return;
  const dayMs = 86_400_000;
  document.querySelectorAll('.track').forEach(track => {
    track.addEventListener('pointerdown', event => {
      if (event.target.closest('.trip') || event.target.closest('.dispo')) return;
      const rect = track.getBoundingClientRect();
      const startDay = Math.floor((event.clientX - rect.left) / dayWidth);
      const selection = document.createElement('span');
      selection.className = 'draw-select';
      track.append(selection);
      let range = [startDay, startDay + 1];
      const update = day => {
        range = [Math.min(startDay, day), Math.max(startDay, day) + 1];
        selection.style.left = `${range[0] * dayWidth}px`;
        selection.style.width = `${(range[1] - range[0]) * dayWidth - 2}px`;
      };
      update(startDay);
      track.setPointerCapture(event.pointerId);
      const onMove = moveEvent => update(Math.floor((moveEvent.clientX - rect.left) / dayWidth));
      const onUp = () => {
        track.removeEventListener('pointermove', onMove);
        track.removeEventListener('pointerup', onUp);
        selection.remove();
        openDisposition(null, {
          vehicle_id: track.dataset.vehicle,
          starts_at: new Date(viewStart.getTime() + range[0] * dayMs).toISOString(),
          ends_at: new Date(viewStart.getTime() + range[1] * dayMs).toISOString()
        });
      };
      track.addEventListener('pointermove', onMove);
      track.addEventListener('pointerup', onUp);
    });
  });
}

// Занятость сцепки на дату: активный рейс, оформленная диспозиция или простой.
// Используется ячейками Ганта, фильтрами состояний и их счётчиками.
function vehicleDayState(vehicle, dayIso) {
  const dayStartMs = Date.parse(`${dayIso}T00:00:00Z`);
  const dayEndMs = dayStartMs + 86_399_000;
  const shortPlace = value => String(value || '').split(',')[0].trim().slice(0, 20);
  // Рейс без факта выгрузки занимает день и после расчётного конца.
  const activeTrip = state.data.trips
    .filter(trip => trip.vehicle_id === vehicle.id && trip.status !== 'rejected' &&
      tripBusyFromMs(trip) <= dayEndMs && tripBusyUntilMs(trip) > dayStartMs)
    .sort((a, b) => a.starts_at.localeCompare(b.starts_at))[0];
  if (activeTrip) {
    // Правило «два рейса»: у машины в пути должен быть назначен следующий.
    const hasNext = activeTrip.status !== 'run' || state.data.trips.some(trip =>
      trip.vehicle_id === vehicle.id && trip.status === 'plan' && trip.id !== activeTrip.id &&
      Date.parse(trip.starts_at) >= Date.parse(activeTrip.starts_at));
    return { key: 'trip', cls: 'trip', color: 'var(--teal)',
      text: `⇢ из ${shortPlace(activeTrip.from_point || activeTrip.from_name)} в ${shortPlace(activeTrip.to_point || activeTrip.to_name)}${hasNext ? '' : ' · ⏭ след. не назначен'}` };
  }
  // Диспозиция объясняет день, если ПЕРЕСЕКАЕТ его (короткий дневной ремонт
  // 08:00–15:00 — тоже причина); из нескольких берётся большая по перекрытию.
  const dayCeilMs = dayStartMs + 86_400_000;
  const overlapMs = item => Math.min(Date.parse(item.ends_at), dayCeilMs) -
    Math.max(Date.parse(item.starts_at), dayStartMs);
  const disposition = (state.data.dispositions || [])
    .filter(item => item.vehicle_id === vehicle.id &&
      Date.parse(item.starts_at) < dayCeilMs && Date.parse(item.ends_at) > dayStartMs)
    .sort((a, b) => overlapMs(b) - overlapMs(a))[0];
  if (disposition) {
    const meta = DISP_KINDS.find(item => item.kind === disposition.kind) ||
      { label: disposition.kind, color: 'var(--muted)' };
    // Перегон объясняет день конкретнее вида: важно, куда и зачем гонят.
    if (disposition.kind === 'transfer') {
      return { key: 'transfer', cls: 'dispo', color: meta.color,
        text: `🚚 перегон в ${shortPlace(disposition.to_name)}${disposition.arrived_at
          ? ' · прибыл' : ` · ${disposition.purpose || 'порожним'}`}` };
    }
    return { key: disposition.kind, cls: 'dispo', color: meta.color,
      text: `${meta.label} до ${formatDate(disposition.ends_at)}` };
  }
  const lastTrip = state.data.trips
    .filter(trip => trip.vehicle_id === vehicle.id && trip.status !== 'rejected' &&
      Date.parse(trip.starts_at) <= dayEndMs)
    .sort((a, b) => b.ends_at.localeCompare(a.ends_at))[0];
  const zone = lastTrip ? lastTrip.to_name : vehicle.zone_name;
  return { key: 'idle', cls: 'idle', color: 'var(--warn)',
    text: `⚠ простой в «${zone}» — причины нет` };
}

function renderLegend() {
  // Зоны легенды — фильтр строк Ганта: остаются сцепки, чьи рейсы месяца
  // проходят через зону или которые освобождаются в ней. Повторный клик — сброс.
  const legendDay = state.selectedDay || new Date().toISOString().slice(0, 10);
  const legendDayLabel = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', timeZone: 'UTC' })
    .format(new Date(`${legendDay}T12:00:00Z`));
  byId('legend').innerHTML = state.data.reference.zones.map(zone =>
    `<span class="lg clickable ${state.ganttZone === zone.name ? 'active' : ''}" data-lg-zone="${escapeHtml(zone.name)}"
      title="Сцепки в зоне «${escapeHtml(zone.name)}» на ${legendDayLabel} (сегодня или выбранный день)">
      <span class="sw" style="background:${zone.color}"></span>${escapeHtml(zone.name)}${state.ganttZone === zone.name
        ? ` · ${legendDayLabel} ✕` : ''}</span>`).join('');
  // Фильтры по состоянию на ту же дату: в рейсе, простой, ремонт, резерв…
  const legendDayIso = state.selectedDay || new Date().toISOString().slice(0, 10);
  const activeFleet = state.data.vehicles.filter(vehicle => vehicle.status !== 'out');
  const stateCount = key => activeFleet
    .filter(vehicle => vehicleDayState(vehicle, legendDayIso).key === key).length;
  const stateChips = [
    { key: 'trip', label: 'в рейсе', color: 'var(--teal)' },
    { key: 'idle', label: 'простой', color: 'var(--warn)' },
    ...DISP_KINDS.filter(item => ['reserve', 'repair', 'no_driver', 'shift', 'transfer', 'base_visit'].includes(item.kind))
      .map(item => ({ key: item.kind, label: item.short, color: item.color }))
  ];
  byId('legend').innerHTML += `<span class="lg-sep"></span>` + stateChips.map(chip =>
    `<span class="lg clickable ${state.ganttState === chip.key ? 'active' : ''}" data-lg-state="${chip.key}"
      title="Сцепки в состоянии «${chip.label}» на ${legendDayLabel}">
      <span class="sw" style="background:${chip.color}"></span>${chip.label} ${stateCount(chip.key)}${state.ganttState === chip.key ? ' ✕' : ''}</span>`).join('');
  // Фильтр по субъекту РФ: местоположение сцепки на дату (по пункту выгрузки
  // последнего рейса через справочник адресов).
  const regionList = [...new Set((state.data.reference.addresses || [])
    .map(item => item.region).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ru'));
  byId('legend').innerHTML += `<span class="lg-sep"></span>
    <select id="ganttRegionFilter" class="lg-region ${state.ganttRegion ? 'active' : ''}"
      title="Сцепки в субъекте РФ на ${legendDayLabel}">
      <option value="">Все субъекты</option>
      ${regionList.map(region => `<option value="${escapeHtml(region)}"
        ${state.ganttRegion === region ? 'selected' : ''}>${escapeHtml(region)}</option>`).join('')}
    </select>`;
  byId('ganttRegionFilter').onchange = event => {
    state.ganttRegion = event.currentTarget.value || null;
    renderLegend();
    renderTimeline();
  };
  byId('legend').onclick = event => {
    const zoneChip = event.target.closest('[data-lg-zone]');
    if (zoneChip) {
      state.ganttZone = state.ganttZone === zoneChip.dataset.lgZone ? null : zoneChip.dataset.lgZone;
      renderLegend();
      renderTimeline();
      return;
    }
    const stateChip = event.target.closest('[data-lg-state]');
    if (stateChip) {
      state.ganttState = state.ganttState === stateChip.dataset.lgState ? null : stateChip.dataset.lgState;
      renderLegend();
      renderTimeline();
    }
  };
}

// Главные экраны (перенос ролевых экранов ТК 21), доступ по правам.
const MAIN_VIEWS = [
  { id: 'gantt', title: 'Гант', show: () => true },
  // «Продажи» → «Планирование» (решение руководителя 05.11): это группа
  // планирования и анализа отдела Логистики; код вида и роли — прежний.
  { id: 'sales', title: 'Планирование', show: () => can('orders:write') },
  { id: 'logist', title: 'Логист', show: () => can('trips:write') },
  { id: 'routes', title: 'Конструктор', show: () => can('orders:write') || can('trips:write') },
  { id: 'dispatcher', title: 'Диспетчер', show: () => true },
  { id: 'monitoring', title: 'Мониторинг', show: () => true },
  { id: 'log-fleet', title: 'План парка', show: () => can('planner:read') },
  { id: 'log-resource', title: 'Гант ресурса', show: () => can('planner:read') },
  { id: 'resource', title: 'Ресурс', show: () => can('fleet:write') },
  // Блок «Ремзона» — отдельная вкладка (НЕ часть Ресурса): этап
  // автономной конструкции, на подбор и гант пока не влияет.
  { id: 'remzona', title: 'Ремзона', show: () => can('fleet:write') || can('reports:read') },
  // «⚠ Внештатки» (Э1, 03.11): акты, возвраты, опоздания — видна всем,
  // заводит инциденты диспетчер из карточки рейса.
  { id: 'incidents', title: 'Внештатки', show: () => true },
  // «Производственный график» (Э1–Э5, перенос из лаборатории 16.11):
  // один экран вместо трёх — доступен ВСЕМ, как Гант и Дашборд (решение
  // руководителя 16.11). Деньги по-прежнему только уровню money=full,
  // назначения и черновик «Применить» — только правам записи.
  { id: 'prografik', title: 'Производственный график', show: () => true },
  { id: 'flows', title: 'Потоки', show: () => can('orders:write') || can('trips:write') || can('reports:read') },
  { id: 'delivery', title: 'План вывоза', show: () => can('orders:write') || can('trips:write') || can('reports:read') },
  { id: 'fleetplan', title: 'План парка', show: () => !state.data.user.logisticsFleetViewer && (can('trips:write') || can('fleet:write') || can('reports:read')) },
  { id: 'boss', title: 'Руководитель', show: () => can('reports:read') },
  // «💸 Затраты» (03.11, docs/costs-plan.md): доступ персональный —
  // admin и логины из настройки «Доступ к затратам» (решение 03.11).
  { id: 'expenses', title: 'Затраты', show: () => Boolean(state.data?.user?.expensesAccess) },
  // Справочник сотрудников: staff:write (руководитель, админ) или логин
  // из настройки «полный доступ» — сервер считает флаг staffAccess сам.
  { id: 'staff', title: 'Сотрудники', show: () => Boolean(state.data?.user?.staffAccess) },
  // АРМ «Моё рабочее место» (Э1, 07.11): пилотным должностям — первым.
  { id: 'arm', title: 'Моё рабочее место', show: () => Boolean(viewInSet('arm')) },
  { id: 'dashboard', title: 'Дашборд', show: () => true },
  // 💬 Мессенджер (12.11): полноэкранный чат — доступен ВСЕМ, как Гант
  // и Дашборд (решение руководителя).
  { id: 'messenger', title: 'Мессенджер', show: () => true },
  // Обзор структуры СТ (блок 1 «Слияния», 05.11) — видят все.
  { id: 'structure', title: 'Структура', show: () => true },
  // Цели и задачи направления (блок 2 «Слияния», 07.11) — видят все.
  { id: 'goals', title: 'Цели и задачи', show: () => true },
  // ЦФО и затраты (блок 3 «Слияния», 07.11): общий — в Штабе, руководителю
  // отдела — затраты его отдела в блоке отдела (сервер отдаёт cfoScope).
  // «◉ Моё поле» (Э1, 07.11) — поле управления руководителя отдела.
  // «Моё поле»: у руководителя отдела с АРМ поле живёт внутри АРМ (Э4) —
  // отдельный пункт только у направления (поле направления — панель Штаба).
  { id: 'field', title: 'Поле', show: () => {
    const access = state.data?.user?.access;
    if (access && !access.legacy && !access.scope?.all && access.views?.includes('arm')) return false;
    return Boolean(access?.views?.includes('field') || (access?.legacy && can('reports:read')));
  } },
  // «◎ KPI и каскад» (блок 4, 07.11) — Штаб и руководители отделов.
  { id: 'kpi', title: 'KPI и каскад', show: () => {
    const access = state.data?.user?.access;
    return Boolean(access?.views?.includes('kpi') || (access?.legacy && can('reports:read')));
  } },
  // «🚧 КПП» (07.11) — пост охранника-парковщика; Штаб видит журнал.
  { id: 'gate', title: 'КПП', show: () => {
    const access = state.data?.user?.access;
    return Boolean(can('gate:write') || access?.views?.includes('gate') || (access?.legacy && can('users:write')));
  } },
  // «🛫 Выпуск» (П2, 07.11) — контролёр техсостояния и Эксплуатация.
  { id: 'release', title: 'Выпуск', show: () => {
    const access = state.data?.user?.access;
    return Boolean(can('release:write') || access?.views?.includes('release') || (access?.legacy && can('users:write')));
  } },
  // Чек-лист продукта 07.11: «Документы» (П5), «Безопасность движения»
  // (БДД), «Отчёты отдела» (руководитель логистики).
  { id: 'docs', title: 'Документы', show: () => Boolean(viewInSet('docs') || (legacyAccess() && can('fleet:write'))) },
  { id: 'safety', title: 'Безопасность', show: () => Boolean(can('safety:write') || viewInSet('safety') || (legacyAccess() && can('users:write'))) },
  { id: 'logreports', title: 'Отчёты отдела', show: () => Boolean(viewInSet('logreports') && !viewInSet('reports')) },
  // «Мои отчёты» (Система отчётов, 07.11): реестр по уровням, у отдела — свои.
  { id: 'reports', title: 'Мои отчёты', show: () => Boolean(viewInSet('reports') || (legacyAccess() && can('reports:read'))) },
  { id: 'parts', title: 'Склад запчастей', show: () => Boolean(viewInSet('parts') || (legacyAccess() && (can('fleet:write') || can('reports:read')))) },
  // Модули чек-листа: «ТО по парку» (нормы ТО по каждой машине), ФОТ
  // водителей (ведомость руководителя направления), CRM и «К оплате».
  { id: 'toboard', title: 'ТО по парку', show: () => Boolean(viewInSet('toboard') || (legacyAccess() && (can('fleet:write') || can('release:write')))) },
  { id: 'payroll', title: 'ФОТ водителей', show: () => Boolean(viewInSet('payroll') || (legacyAccess() && can('users:write'))) },
  { id: 'crm', title: 'CRM', show: () => Boolean(viewInSet('crm') || (legacyAccess() && (can('orders:write') || can('reports:read')))) },
  { id: 'payments', title: 'К оплате', show: () => Boolean(viewInSet('payments') || (legacyAccess() && can('payments:write'))) },
  { id: 'cfo', title: 'ЦФО и затраты', show: () => Boolean(state.data?.user?.cfoScope) },
  // ⚓ «Мостик недели» (Фридман, 14.11) — еженедельный обзор руководителя.
  { id: 'bridge', title: 'Мостик недели', show: () => Boolean(can('reports:read')
    || (state.data?.user?.access && !state.data.user.access.legacy && state.data.user.access.views?.includes('field'))) }
];

// Навигатор по структуре направления СТ (как в «Рабочей среде СТ»):
// экраны — в отделах и их группах (блок 1 «Слияния», 05.11), у отдела —
// его коэффициент каскада. Диспетчер, Мониторинг и Внештатки — работа
// группы контроля Логистики; Эксплуатации — Ресурс и План парка.
// Гант и Дашборд — общие для всех отделов (решение руководителя 05.11):
// отдельный блок «Общее» над отделами, без коэффициента.
const NAV_GROUPS = [
  // Прографик — в «Общем» (решение руководителя 16–17.11: доступен всем,
  // как Гант и Дашборд; в блоке «Логистика» он был невидим чужим отделам).
  { dept: '', title: 'Общее', coef: '', sub: [
    { title: '', views: ['arm', 'dashboard', 'gantt', 'prografik', 'messenger'] }] },
  // Штаб — «Панели» в порядке «Рабочей среды СТ» (скрин руководителя
  // 07.11): поле направления, обзор структуры, цели и задачи, ЦФО; новые
  // панели (KPI, процессы, отчёты, P&L, машино-дни…) встают сюда по мере
  // блоков. Ниже — рабочие экраны Штаба.
  { dept: 'staff', title: 'Штаб', coef: 'КЭИП', sub: [
    { title: 'Панели', views: ['field', 'bridge', 'structure', 'goals', 'cfo', 'kpi', 'reports'] },
    { title: 'Работа Штаба', views: ['boss', 'staff', 'office-timesheet', 'payroll', 'payments', 'expenses', 'safety', 'gate'] }] },
  { dept: 'log', title: 'Логистика', coef: 'КИП', sub: [
    { title: '', views: ['log-fleet', 'log-resource'] },
    { title: 'Планирование и анализ', views: ['reports', 'logreports', 'crm', 'sales', 'routes', 'delivery', 'flows'] },
    { title: 'Назначение', views: ['logist'] },
    { title: 'Контроль', views: ['dispatcher', 'monitoring', 'incidents'] }] },
  { dept: 'drv', title: 'Эксплуатация', coef: 'КВЛ', sub: [
    // «ТО по парку» — экран ТОиР (решение руководителя 11.11).
    { title: '', views: ['reports', 'release', 'docs', 'resource', 'fleetplan', 'payroll'] }] },
  { dept: 'toir', title: 'ТОиР', coef: 'КТГ', sub: [
    { title: '', views: ['reports', 'remzona', 'toboard', 'parts'] }] }
];
NAV_GROUPS.forEach(group => { group.views = group.sub.flatMap(item => item.views); });
const VIEW_META = {
  field: ['◉', 'Поле управления отдела: коэффициент, потери, стыки, очереди, люди, деньги'],
  docs: ['📄', 'Документы после выгрузки: что сдано, что ждём, просрочка по нормативу'],
  safety: ['🛡', 'Безопасность движения: ДТП, нарушения, режим труда и отдыха, допуски'],
  bridge: ['⚓', 'Мостик недели: выполнено, сорвано с причинами, точки контроля, переносы, хаос'],
  logreports: ['▤', 'Отчёты отдела логистики: сводный, экономика по клиентам и типам ТС'],
  arm: ['🧭', 'Моё рабочее место: анализ, план, выполнение и задачи — по вашей должности'],
  reports: ['▤', 'Мои отчёты: отчёты по уровням — откуда цифры, кто видит, как открыть'],
  parts: ['🔩', 'Склад запчастей: остатки, приход, расход на наряды, неснижаемый запас, к закупке'],
  toboard: ['🔧', 'ТО по парку: остаток до ТО по нормам каждой машины, документы ТС'],
  payroll: ['₽', 'ФОТ водителей: начисление по км и гарантии за период'],
  crm: ['🤝', 'CRM: клиенты, договоры, дебиторка, воронка продаж'],
  payments: ['💳', 'К оплате: рейсы по сроку оплаты договора, просрочка'],
  release: ['🛫', 'Выпуск на линию: чек-лист выхода, техконтроль, «В ремонт»'],
  gate: ['🚧', 'Журнал КПП стоянки базы: въезд и выезд одной кнопкой'],
  kpi: ['◎', 'Каскад, два KPI отдела, сквозной контроль соседа, KPI должностей'],
  cfo: ['₽', 'Затраты по центрам ответственности, ₽ на машино-день, управляемые потери'],
  goals: ['◉', 'Миссия, цели направления и задачи отделов — на живых показателях'],
  structure: ['◫', 'Отделы, группы и должности: штат, факт, вакансии, паспорта'],
  dashboard: ['◧', 'План-факт предприятия на сегодня и прогноз месяца'],
  boss: ['▤', 'Операционный отчёт: каскад, экономика, отклонения'],
  staff: ['☰', 'Справочник сотрудников, смены и табель'],
  expenses: ['₽', 'Учёт затрат по статьям и машинам'],
  sales: ['✎', 'Группа планирования: заявки клиентов, согласование, план перевозок'],
  logist: ['⇄', 'Назначение рейсов на машины'],
  routes: ['⌖', 'Конструктор маршрутов из точек'],
  gantt: ['▦', 'Сцепки и рейсы на календаре'],
  prografik: ['▦', 'Один экран: спрос, свободные машины и деньги по зонам и дням'],
  flows: ['⇶', 'Потоки грузов между зонами'],
  delivery: ['▥', 'План вывоза по клиентам'],
  dispatcher: ['◎', 'Доска контроля рейсов: выход, погрузка, путь, выгрузка'],
  monitoring: ['⌁', 'Машины на карте по GPS'],
  resource: ['▣', 'Экипажи, график, недоступность ТС'],
  'log-fleet': ['▧', 'План парка · только просмотр'],
  'log-resource': ['▣', 'Гант ресурса · только просмотр'],
  fleetplan: ['▧', 'Закрепление парка по кругам'],
  incidents: ['⚠', 'Акты, возвраты, опоздания'],
  remzona: ['⚙', 'Заезды в ремонт: очередь, работы, выпуск']
};
const CASCADE = [['КТГ', 'toir'], ['КВЛ', 'drv'], ['КИП', 'log'], ['КЭИП', 'staff']];

function renderCascade() {
  const mine = document.documentElement.dataset.dept;
  byId('cascadeChips').innerHTML = CASCADE.map(([coef, dept], index) =>
    `${index ? '<span class="casc-sep">→</span>' : ''}<span class="casc${dept === mine ? ' on' : ''}" title="${coef}: отдел ${NAV_GROUPS.find(group => group.dept === dept).title}">${coef}</span>`).join('');
}

// Роль-набор (поле управления, 07.11): экраны — только из набора; без
// наборов (переходный период) — прежняя видимость по правам.
// Перенос по отделам (10.11): учётка без набора ролей (её отдел ещё не
// включён) видит только экраны прежнего планера — новые экраны Слияния
// приходят вместе с набором. Администратор видит всё.
const LEGACY_VIEWS = ['gantt', 'sales', 'logist', 'routes', 'dispatcher', 'monitoring', 'resource', 'remzona',
  'incidents', 'flows', 'delivery', 'fleetplan', 'prografik', 'boss', 'expenses', 'staff', 'dashboard'];
function viewAllowed(id) {
  if (id === 'log-fleet' || id === 'log-resource') {
    return can('planner:read') && viewAllowed('logist') && (can('trips:write') || state.data.user.logisticsFleetViewer);
  }
  // Мессенджер, дашборд и производственный график доступны всем без
  // оглядки на наборы (решения руководителя 12.11 и 16.11): общая
  // видимость достижения плана и единый экран планирования.
  if (id === 'messenger' || id === 'dashboard' || id === 'prografik') return true;
  const access = state.data?.user?.access;
  if (!access || access.legacy) {
    return (state.data?.user?.roles || []).includes('admin') || LEGACY_VIEWS.includes(id);
  }
  // «Затраты» — персональный доступ (галка в карточке), вне набора ролей.
  if (id === 'expenses' && state.data?.user?.expensesAccess) return true;
  // «Мостик недели» — руководители: «Поле» в наборе (своего кода у
  // наборов нет; сервер пускает по тем же правам).
  if (id === 'bridge') return access.views.includes('field');
  return access.views.includes(id);
}
const DEPT_PANELS = ['field', 'structure', 'goals', 'cfo', 'kpi'];
const viewInSet = id => state.data?.user?.access?.views?.includes(id);
const legacyAccess = () => !state.data?.user?.access || state.data.user.access.legacy;

// «Отчёты отдела» руководителя логистики (чек-лист 07.11): те же отчёты
// периода, что у руководителя направления, — сервер пускает по роли.
function renderLogReports(container) {
  const today = new Date().toISOString().slice(0, 10);
  const from = state.logReportsFrom || `${today.slice(0, 7)}-01`;
  const to = state.logReportsTo || today;
  const kinds = [['summary', 'Сводный отчёт за период'], ['clients', 'Экономика по клиентам'], ['econ', 'Экономика по типам ТС'],
    ['client-fleet', 'Машино-ёмкость клиентов'], ['rejected', 'Отклонённые рейсы'], ['rejected-orders', 'Реестр заявок'], ['execution', 'Контроль выполнения рейсов'],
    ['resource-day', 'Ресурс за день (дата «с»)'],
    ['ops-period', 'Эксплуатация за период (ресурс, машино-дни, люди)']];
  container.innerHTML = `<div class="bi-page"><div class="bi-sub"><h2>Отчёты отдела логистики</h2>
      <p>Отчёты периода по клиентам, экономике и исполнению — открываются окном с печатью и PDF.</p>
      <div class="bi-actions"><input type="date" id="lrFrom" value="${from}"> — <input type="date" id="lrTo" value="${to}"></div></div>
    <div class="bi-grid">${kinds.map(([kind, title]) => `<section class="section s4"><div class="sec-h"><span class="st">${escapeHtml(title)}</span></div>
      <div class="sec-b"><button class="button primary" data-lr="${kind}">📄 Сформировать</button></div></section>`).join('')}</div></div>`;
  container.querySelector('#lrFrom').onchange = event => { state.logReportsFrom = event.currentTarget.value; };
  container.querySelector('#lrTo').onchange = event => { state.logReportsTo = event.currentTarget.value; };
  container.onclick = event => {
    const button = event.target.closest('[data-lr]');
    if (!button) return;
    trackUsage(`report:logreports:${button.dataset.lr}`);
    openReport(button.dataset.lr, state.logReportsFrom || from, state.logReportsTo || to);
  };
}
// У области «всё направление» поле — «Поле направления» (Э2, 07.11).
function viewTitle(view) {
  const access = state.data?.user?.access;
  if (view.id === 'field' && (!access || access.legacy || access.scope.all)) return 'Поле направления';
  return view.title;
}

// Точечное обновление бейджей навигатора (зовёт чат каждые 20 с):
// навигатор не перерисовывается — меняются только кружки с числами.
function refreshNavBadges(state) {
  for (const [id, raw] of Object.entries(state.navBadges || {})) {
    const button = document.querySelector(`.navlink[data-view="${id}"]`);
    if (!button) continue;
    const count = Number(raw || 0);
    let badge = button.querySelector('.nav-badge');
    if (!count) { badge?.remove(); continue; }
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'nav-badge';
      button.appendChild(badge);
    }
    badge.textContent = count > 99 ? '99+' : String(count);
  }
}

// Сворачиваемые блоки меню (заказ руководителя 14.11: «неудобно
// вертикальное пролистывание»): клик по заголовку блока прячет его
// экраны, выбор запоминается и ГЛАВНЕЕ автораскрытия — свёрнутый
// вручную блок (включая Штаб с активным экраном) остаётся свёрнутым.
// Пока ничего не настроено — свёрнуто всё, кроме «Общего» и блока
// текущего экрана; поиск экрана показывает всё.
const NAV_CLOSED_KEY = 'pl_nav_closed';
function navClosedSaved() {
  try {
    const saved = JSON.parse(localStorage.getItem(NAV_CLOSED_KEY) || 'null');
    if (Array.isArray(saved)) return new Set(saved);
  } catch { /* приват-режим */ }
  return null;
}
// Переключаем от ВИДИМОГО состояния: при первом клике (ничего не
// сохранено) слепок текущего вида становится сохранённым выбором.
let navActiveKey = '';
function navToggleBlock(key, nowClosed) {
  let closed = navClosedSaved();
  if (!closed) {
    closed = new Set(['staff', 'log', 'drv', 'toir', 'refs']);
    if (navActiveKey) closed.delete(navActiveKey);
  }
  if (nowClosed) closed.delete(key); else closed.add(key);
  try { localStorage.setItem(NAV_CLOSED_KEY, JSON.stringify([...closed])); } catch { /* приват-режим */ }
  renderViewTabs();
}

function renderViewTabs() {
  const views = MAIN_VIEWS.filter(view => view.show() && viewAllowed(view.id));
  const byIdView = new Map(views.map(view => [view.id, view]));
  if (state.data?.user?.officeTimesheet) {
    const profileLink = byId('officeTimesheet');
    byIdView.set('office-timesheet', {id: 'office-timesheet', title: profileLink.textContent, href: profileLink.getAttribute('href')});
  }
  const query = (byId('navSearch')?.value || '').trim().toLowerCase();
  const navSaved = navClosedSaved();
  const navClosed = navSaved || new Set(['staff', 'log', 'drv', 'toir', 'refs']);
  navActiveKey = '';
  // Заголовок-переключатель: стрелка + счётчик скрытых экранов.
  const blockTitle = (key, title, chip, closedNow, hidden) =>
    `<div class="blocktitle nav-toggle" data-navtoggle="${key}"><span><span class="nav-chev">${closedNow ? '▸' : '▾'}</span>${title}${closedNow && hidden ? ` <span class="nav-hidden-n">${hidden}</span>` : ''}</span>${chip}</div>`;
  const link = view => {
    const [icon] = VIEW_META[view.id] || ['•'];
    const title = viewTitle(view);
    if (view.href) return `<a href="${view.href}" class="navlink" title="${title}"><span class="nav-ico">▦</span><span class="nav-t">${title}</span></a>`;
    // Количественный бейдж (идея руководителя 12.11, образец — Битрикс24):
    // мессенджер — непрочитанные, АРМ — мои открытые задачи.
    const count = Number(state.navBadges?.[view.id] || 0);
    const badge = count > 0 ? `<span class="nav-badge">${count > 99 ? '99+' : count}</span>` : '';
    return `<button data-view="${view.id}" class="navlink${view.id === state.view ? ' active' : ''}" title="${title}">`
      + `<span class="nav-ico">${icon}</span><span class="nav-t">${title}</span>${badge}</button>`;
  };
  const placed = new Set();
  // Мини-структура отдела (07.11): у руководителя отдела панели
  // «Структура», «Цели и задачи», «ЦФО» стоят в блоке ЕГО отдела (сервер
  // отдаёт их по области), а не в Штабе.
  const access = state.data?.user?.access;
  const cfoScope = state.data?.user?.cfoScope;
  const ownDept = access && !access.legacy && !access.scope.all ? access.scope.depts[0]
    : cfoScope && !cfoScope.all ? cfoScope.depts[0] : null;
  const moved = access && !access.legacy && !access.scope.all ? DEPT_PANELS : ['cfo'];
  const groups = NAV_GROUPS.map(group => ({ ...group, sub: group.sub.map((sub, index) => {
    let viewsOf = sub.views;
    if (ownDept && group.dept === 'staff') viewsOf = viewsOf.filter(id => !moved.includes(id));
    if (ownDept && group.dept === ownDept && index === (ownDept === 'log' ? 1 : 0)) {
      viewsOf = [...new Set([...moved.filter(id => byIdView.has(id)), ...viewsOf])];
    }
    return { ...sub, views: viewsOf };
  }) }));
  // Один экран — одно место в меню: экран, перечисленный в нескольких
  // группах («Мои отчёты», «ТО по парку», «ФОТ»), стоит в группе СВОЕГО
  // отдела, у направления — в первой по порядку. Чужие отделы не видны.
  const ownerOf = new Map();
  const order = groups.map((group, index) => index)
    .sort((a, b) => (groups[b].dept === ownDept) - (groups[a].dept === ownDept) || a - b);
  for (const index of order) {
    for (const sub of groups[index].sub) for (const id of sub.views) if (!ownerOf.has(id) && byIdView.has(id)) ownerOf.set(id, index);
  }
  const groupsHtml = groups.map((group, groupIndex) => {
    const subs = group.sub.map(sub => {
      const items = sub.views.filter(id => ownerOf.get(id) === groupIndex).map(id => byIdView.get(id)).filter(Boolean)
        .filter(view => !query || view.title.toLowerCase().includes(query));
      items.forEach(view => placed.add(view.id));
      return items.length ? (sub.title ? `<div class="nav-sub">${sub.title}</div>` : '') + items.map(link).join('') : '';
    }).join('');
    // «⚠ Требует решения» живёт в блоке Логистики (заказ 12.11: чистка
    // шапки) — пункт с красным счётчиком, клик открывает реестр.
    const exceptionsItem = group.dept === 'log' ? (() => {
      const count = Number(state.exceptions?.count || 0);
      return `<button data-refaction="exceptions" class="navlink" title="Требует решения — реестр проблем">
        <span class="nav-ico">⚠</span><span class="nav-t">Требует решения</span>
        ${count ? `<span class="nav-badge">${count > 99 ? '99+' : count}</span>` : ''}</button>`;
    })() : '';
    if (!subs) return '';
    const key = group.dept || 'common';
    const active = subs.includes(`data-view="${state.view}"`) && subs.includes(' active');
    if (active) navActiveKey = key;
    // Сохранённый выбор главнее автораскрытия: вручную свёрнутый блок
    // (даже с активным экраном) остаётся свёрнутым (заказ 14.11: Штаб).
    const closedNow = Boolean(!query && navClosed.has(key) && (navSaved || !active));
    const hidden = (subs.match(/class="navlink/g) || []).length + (exceptionsItem ? 1 : 0);
    return `<div class="nav-block${group.dept ? ` dept-${group.dept}` : ' nav-common'}${closedNow ? ' nav-closed' : ''}">`
      + blockTitle(key, group.title, group.coef ? `<span class="owner-chip chip-${group.dept}">${group.coef}</span>` : '', closedNow, hidden)
      + `${subs}${exceptionsItem}</div>`;
  }).join('');
  // Экран вне групп (новый, ещё не разнесённый по отделам) не теряется.
  const rest = views.filter(view => !placed.has(view.id)
    && !NAV_GROUPS.some(group => group.views.includes(view.id))
    && (!query || view.title.toLowerCase().includes(query)));
  // «Справочники» в навигаторе (заказ руководителя 12.11: шапку чистим,
  // Карта и справочники переезжают в левое меню — доступ всем, как был).
  const refsClosed = Boolean(!query && navClosed.has('refs'));
  const refsHtml = `<div class="nav-block nav-common${refsClosed ? ' nav-closed' : ''}">${blockTitle('refs', 'Справочники', '', refsClosed, can('planner:read') ? 4 : 3)}
    <button data-refaction="geo" class="navlink"><span class="nav-ico">🗺</span><span class="nav-t">Карта геозон</span></button>
    <button data-refaction="customers" class="navlink"><span class="nav-ico">📒</span><span class="nav-t">Заказчики</span></button>
    ${can('planner:read') ? '<button data-refaction="fleet" class="navlink"><span class="nav-ico">▣</span><span class="nav-t">Транспортные средства</span></button>' : ''}
    <button data-refaction="addresses" class="navlink"><span class="nav-ico">📍</span><span class="nav-t">Адреса</span></button>
  </div>`;
  byId('viewTabs').innerHTML = views.length > 1
    ? groupsHtml + (rest.length ? `<div class="nav-block"><div class="blocktitle"><span>Прочее</span></div>${rest.map(link).join('')}</div>` : '') + refsHtml
    : '';
  byId('viewTabs').querySelectorAll('[data-navtoggle]').forEach(title =>
    title.addEventListener('click', () => navToggleBlock(title.dataset.navtoggle,
      title.closest('.nav-block').classList.contains('nav-closed'))));
  byId('viewTabs').querySelectorAll('[data-refaction]').forEach(button =>
    button.addEventListener('click', () => {
      const action = button.dataset.refaction;
      if (action === 'geo') openGeoMap();
      else if (action === 'customers') showCustomers();
      else if (action === 'fleet') openFleetDirectory();
      else if (action === 'addresses') openAddressBook();
      else if (action === 'exceptions') openExceptions();
    }));
  // Экран вне набора (вход, смена роли) — первый экран из меню.
  if (!byIdView.has(state.view) && views.length) {
    const first = byId('viewTabs').querySelector('[data-view]')?.dataset.view;
    state.view = first || views[0].id;
    byId('viewTabs').querySelectorAll('[data-view]').forEach(button =>
      button.classList.toggle('active', button.dataset.view === state.view));
  }
  const current = byIdView.get(state.view);
  byId('pageTitle').textContent = current ? viewTitle(current) : '';
  byId('pageHint').textContent = state.view === 'log-resource' && can('resource-gantt:write')
    ? 'Гант ресурса · редактирование' : VIEW_META[state.view]?.[1] || '';
  byId('viewTabs').onclick = event => {
    const button = event.target.closest('[data-view]');
    if (!button) return;
    state.view = button.dataset.view;
    try { sessionStorage.setItem('pl_view', state.view); } catch { /* приват-режим */ }
    if (state.view === 'boss') state.bossWarm = true;
    trackUsage(`view:${state.view}`);
    renderViewTabs();
    renderMain();
  };
  const backButton = byId('navBack');
  if (backButton) {
    backButton.onclick = goBackView;
    backButton.disabled = !(state.viewHistory || []).length;
    if (!backButton.dataset.bound) {
      backButton.dataset.bound = '1';
      document.addEventListener('keydown', event => {
        if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === 'ArrowLeft') {
          event.preventDefault();
          goBackView();
        }
      });
    }
  }
  const search = byId('navSearch');
  if (search && !search.dataset.bound) {
    search.dataset.bound = '1';
    search.oninput = () => renderViewTabs();
    byId('navCollapse').onclick = () => {
      const collapsed = document.documentElement.dataset.nav === 'collapsed';
      if (collapsed) delete document.documentElement.dataset.nav;
      else document.documentElement.dataset.nav = 'collapsed';
      try { localStorage.setItem('pl_nav', collapsed ? '' : 'collapsed'); } catch { /* приватный режим */ }
    };
  }
}

// 📊 Счётчик использования (07.11): открытие экрана или отчёта — одна
// отметка на сервер; ошибки молча глотаются, работе не мешают.
function trackUsage(key) {
  try {
    fetch('/api/usage', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }), credentials: 'same-origin' }).catch(() => {});
  } catch { /* не мешаем работе */ }
}
// Отчёты руководителя — кнопки с id bossXxx; «Сформировать» — вид отчёта.
document.addEventListener('click', event => {
  const button = event.target.closest?.('button[id^="boss"]');
  if (!button || ['bossSearch', 'bossDailyCopy', 'bossDailyBody'].includes(button.id)) return;
  const kind = button.id === 'bossReport' ? `:${document.getElementById('bossReportKind')?.value || ''}` : '';
  trackUsage(`report:${button.id}${kind}`);
}, true);

// ← Назад на предыдущий экран (заказ руководителя 20.11): история
// переходов пишется ЗДЕСЬ, в renderMain — единственной точке, через
// которую проходят все смены экрана (клики меню, data-goview табло,
// setView из кода). Возврат — кнопка «←» в шапке или Alt+←.
function trackViewHistory() {
  if (state.histView && state.histView !== state.view) {
    if (state.backNav) state.backNav = false;
    else {
      state.viewHistory = state.viewHistory || [];
      if (state.viewHistory.at(-1) !== state.histView) {
        state.viewHistory.push(state.histView);
        if (state.viewHistory.length > 30) state.viewHistory.shift();
      }
    }
  }
  state.histView = state.view;
  const back = byId('navBack');
  if (back) back.disabled = !(state.viewHistory || []).length;
}

function goBackView() {
  const prev = (state.viewHistory || []).pop();
  if (!prev || prev === state.view) { if (prev === state.view) goBackView(); return; }
  state.backNav = true;
  state.view = prev;
  try { sessionStorage.setItem('pl_view', state.view); } catch { /* приват-режим */ }
  renderViewTabs();
  renderMain();
}

function renderMain() {
  trackViewHistory();
  const isGantt = state.view === 'gantt';
  const isResource = state.view === 'resource';
  // Нативный график (сессия 4): перед перерисовкой любого другого вида
  // живой узел графика паркуется в body, иначе innerHTML его снесёт.
  if (!(isResource && (state.resourceView || 'overview') === 'schedule')) parkScheduleKeeper();
  // Мессенджер — живой узел чата: перед рендером другого вида узел
  // возвращается в body, иначе innerHTML его уничтожит (как у графика).
  if (state.view !== 'messenger') unmountChatPage();
  // Ресурс — тоже гант: ему нужны навигация по месяцу и прокрутка, но его
  // канва скроллится внутри .resscroll (шапка фильтров закреплена), поэтому
  // класс .canvas (ширина по контенту) — только у Ганта.
  // Главный вид Ресурса — встроенный «📋 График» (04.10): навигация
  // месяца, фильтры и правая панель относятся к гантам — при Графике
  // они прячутся, страница графика несёт свои контролы сама.
  if (isResource && !state.resourceView) state.resourceView = 'overview';
  // Отпечаток дифф-рендера живёт на #timeline: при смене вкладки его
  // надо сбросить, иначе возврат на вкладку с неизменными данными
  // оставил бы на экране разметку предыдущей (гант пишет напрямую).
  if (state.renderedView !== state.view + '/' + (state.resourceView || '')) {
    delete byId('timeline').dataset.render;
    state.renderedView = state.view + '/' + (state.resourceView || '');
  }
  const isResourceGantt = isResource && state.resourceView === 'gantt';
  const timelineView = isGantt || isResourceGantt || state.view === 'log-resource';
  ['periodPrev', 'periodLabel', 'periodNext', 'scrollNav'].forEach(id =>
    byId(id).classList.toggle('hidden', !timelineView));
  byId('tbContext')?.classList.toggle('hidden', !timelineView);
  byId('typeFilter').classList.toggle('hidden', !isGantt);
  byId('rangeTabs').classList.toggle('hidden', !isGantt);
  byId('legend').classList.toggle('hidden', !isGantt);
  // Правая панель осталась только у гант-вида «Ресурса» (задания
  // сотрудника): Гант — информационное пространство на всю ширину,
  // оперативная сводка переехала на доску продаж.
  byId('sidepanel').classList.toggle('hidden', !isResourceGantt);
  document.querySelector('.planner-layout').classList.toggle('full', !isResourceGantt);
  // Канва тянется по контенту (месяц дней), доски — по ширине окна.
  byId('timeline').classList.toggle('canvas', isGantt);
  if (isGantt) {
    renderTimeline();
  } else if (state.view === 'boss') {
    // Щит iframe (жалоба 22.09): тик автообновления затирал живой отчёт
    // эксплуатации плейсхолдером — слетали выбранные внутри период и
    // тема. Ops-вид уже живёт — renderBoss сам выйдет, не трогая iframe.
    if (!byId('timeline').querySelector('#opsFrame')) {
      byId('timeline').innerHTML = '<div class="empty-state">Загрузка отчёта…</div>';
    }
    renderBoss(byId('timeline'), { state, can, onReload: reload, openReport, showModal, closeModal });
  } else if (state.view === 'sales') {
    renderSales(byId('timeline'), {
      state, can, onReload: reload, showModal, closeModal, openTrip,
      openAssign: order => assignDialog(order, state.data, showModal, closeModal, reload)
    });
  } else if (state.view === 'log-resource') {
    renderResource(byId('timeline'), can('resource-gantt:write')
      ? { state, ganttOnly: true, openDisposition, showModal, closeModal, onReload: reload }
      : { state, readOnly: true });
  } else if (state.view === 'resource') {
    renderResource(byId('timeline'), {
      state, can, openDisposition, openFleet: openFleetDirectory,
      openDrivers: openDriversDirectory, openStats: openResourceStats,
      showModal, closeModal, rerenderMain: renderMain,
      onReload: reload, taskContainer: byId('sidepanel')
    });
  } else if (state.view === 'field') {
    renderField(byId('timeline'), { state, can, showModal, closeModal, onReload: reload });
  } else if (state.view === 'docs') {
    renderTripDocs(byId('timeline'), { state, can, showModal, closeModal, onReload: reload });
  } else if (state.view === 'bridge') {
    renderBridge(byId('timeline'), { state, showModal, closeModal });
  } else if (state.view === 'safety') {
    renderSafety(byId('timeline'), { state, can, showModal, closeModal, onReload: reload });
  } else if (state.view === 'arm') {
    renderArm(byId('timeline'), { state, can, showModal, closeModal, onReload: reload });
  } else if (state.view === 'reports') {
    renderReportsHub(byId('timeline'), { state, can, showModal, closeModal, onReload: reload, openReport, trackUsage,
      access: state.data?.user?.access,
      setView: view => { state.view = view; trackUsage(`view:${view}`); renderViewTabs(); renderMain(); } });
  } else if (state.view === 'parts') {
    renderParts(byId('timeline'), { state, can, showModal, closeModal, onReload: reload });
  } else if (state.view === 'toboard') {
    renderToBoard(byId('timeline'), { state, can, showModal, closeModal, onReload: reload });
  } else if (state.view === 'payroll') {
    renderPayroll(byId('timeline'), { state, can, showModal, closeModal, onReload: reload });
  } else if (state.view === 'crm') {
    renderCrm(byId('timeline'), { state, can, showModal, closeModal, onReload: reload });
  } else if (state.view === 'payments') {
    renderPayments(byId('timeline'), { state, can, showModal, closeModal, onReload: reload });
  } else if (state.view === 'logreports') {
    renderLogReports(byId('timeline'));
  } else if (state.view === 'release') {
    renderRelease(byId('timeline'), { state, can, showModal, closeModal, onReload: reload });
  } else if (state.view === 'gate') {
    renderGate(byId('timeline'), { state, can, showModal, closeModal, onReload: reload });
  } else if (state.view === 'kpi') {
    renderKpi(byId('timeline'), { state, can, showModal, closeModal, onReload: reload });
  } else if (state.view === 'cfo') {
    renderCfo(byId('timeline'), { state, can, showModal, closeModal, onReload: reload });
  } else if (state.view === 'goals') {
    renderGoals(byId('timeline'), { state, can, showModal, closeModal, onReload: reload });
  } else if (state.view === 'structure') {
    renderStructure(byId('timeline'), { state, can, showModal, closeModal, onReload: reload });
  } else if (state.view === 'staff') {
    renderStaff(byId('timeline'), {
      state, can, showModal, closeModal, onReload: reload,
      openDrivers: openDriversDirectory,
      openDriverCard: driverId => {
        const driver = (state.data.drivers || []).find(item => item.id === driverId);
        if (driver) driverCardDialog(driver, () => renderStaff(byId('timeline'), {
          state, can, showModal, closeModal, onReload: reload, openDrivers: openDriversDirectory
        }));
        else openDriversDirectory();
      }
    });
  } else if (state.view === 'remzona') {
    byId('timeline').innerHTML = '<div class="empty-state">Загружаю ремзону…</div>';
    renderRemzona(byId('timeline'), { state, can, showModal, closeModal, onReload: reload });
  } else if (state.view === 'dashboard') {
    renderDashboard(byId('timeline'), { state, can, onReload: reload, onSoftReload: softReload, showModal, closeModal });
  } else if (state.view === 'messenger') {
    byId('timeline').innerHTML = '';
    mountChatPage(byId('timeline'));
  } else if (state.view === 'monitoring') {
    renderMonitoring(byId('timeline'), { state, can, showModal, closeModal, onReload: reload });
  } else if (state.view === 'incidents') {
    renderIncidents(byId('timeline'), { state, can, onReload: reload, showModal, closeModal });
  } else if (state.view === 'expenses') {
    renderExpenses(byId('timeline'), { state, can, onReload: reload, showModal, closeModal });
  } else if (state.view === 'prografik') {
    renderPrografik(byId('timeline'), { state, can, onReload: reload, showModal, closeModal });
  } else if (state.view === 'flows') {
    renderFlows(byId('timeline'), {
      state, can, onReload: reload, showModal, closeModal, openTrip,
      openAssign: order => assignDialog(order, state.data, showModal, closeModal, reload, { autoConfirm: can('trips:write') })
    });
  } else if (state.view === 'delivery') {
    // Прелоадер — только на пустом контейнере: тихий тик не мигает
    // «Загружаю…» поверх живой сетки (разбор мерцания 05.10).
    if (!byId('timeline').querySelector('.plan-grid:not(.fleet-plan)')) {
      byId('timeline').innerHTML = '<div class="empty-state">Загружаю план вывоза…</div>';
    }
    deliveryPlanDialog({ state, can, showModal, closeModal, onReload: reload, planTarget: byId('timeline') },
      state.deliveryMonth || '', state.deliveryFlt || {});
  } else if (state.view === 'fleetplan' || state.view === 'log-fleet') {
    if (!byId('timeline').querySelector('.fp-page')) {
      byId('timeline').innerHTML = '<div class="empty-state">Загружаю план парка…</div>';
    }
    fleetPlanDialog({ state, can, showModal, closeModal, onReload: reload, openTrip,
      readOnly: state.view === 'log-fleet', planTarget: byId('timeline') }, state.fleetMonth || '', state.fleetFlt || {});
  } else if (state.view === 'routes') {
    renderRoutes(byId('timeline'), { state, can, onReload: reload, showModal, closeModal });
  } else if (state.view === 'dispatcher') {
    renderDispatcher(byId('timeline'), { state, can, showModal, closeModal, onReload: reload, onSoftReload: softReload, openTrip });
  } else if (state.view === 'logist') {
    renderLogist(byId('timeline'), {
      state, can, onReload: reload, showModal, closeModal, openTrip, openNewTrip,
      openExceptions,
      // Логист назначает сам — его подтверждение проходит автоматически.
      openAssign: order => assignDialog(order, state.data, showModal, closeModal, reload, { autoConfirm: true })
    });
  }
}

async function openReport(kind, from, to) {
  showModal('<div class="empty-state">Формирование отчёта…</div>', 'wide');
  try {
    const content = await buildReport(kind, from, to, state.data);
    showModal(`${content}
      <div class="modal-actions no-print">
        <button type="button" class="button ghost" id="reportPrint">Печать / PDF</button>
        <button type="button" class="button" data-close>Закрыть</button>
      </div>`, 'wide printable');
    byId('reportPrint').onclick = () => window.print();
    // reopen принимает новый период (пикер в окне «Эксплуатации за
    // период»); без аргументов — прежние даты, как раньше.
    wireReport(kind, { reopen: (newFrom, newTo) => openReport(kind, newFrom || from, newTo || to) });
  } catch (error) {
    toast(error.message, 'error');
    closeModal();
  }
}

// Меню «📚 Справочники» в тулбаре: как в мобильных — открылось по тапу,
// закрывается выбором пункта или кликом мимо.
(() => {
  const menu = byId('refsMenu');
  if (!menu) return; // кнопка переехала в навигатор (12.11)
  document.addEventListener('click', event => {
    if (!menu.contains(event.target)) menu.removeAttribute('open');
  });
  menu.querySelectorAll('.tb-menu-list button').forEach(button =>
    button.addEventListener('click', () => menu.removeAttribute('open')));
})();

async function refreshExceptions() {
  try {
    state.exceptions = await api('/api/exceptions');
    // Пункт «⚠ Требует решения» в навигаторе (чип из шапки переехал 12.11).
    const navItem = document.querySelector('[data-refaction="exceptions"]');
    if (navItem) {
      const count = Number(state.exceptions.count || 0);
      let badge = navItem.querySelector('.nav-badge');
      if (!count) badge?.remove();
      else {
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'nav-badge';
          navItem.appendChild(badge);
        }
        badge.textContent = count > 99 ? '99+' : String(count);
      }
    }
    const chip = byId('exceptionsChip');
    if (!chip) return;
    // Плашка (решение руководителя 28.09): компактный бейдж, не мешает
    // визуализации; полный реестр — по клику, подпись — в тултипе.
    chip.textContent = state.exceptions.count ? `⚠ ${state.exceptions.count}` : '⚠';
    chip.title = state.exceptions.count
      ? `Требует решения: ${state.exceptions.count} — клик откроет реестр`
      : 'Требующих решения нет';
    chip.classList.remove('hidden');
    chip.classList.toggle('warn', state.exceptions.count > 0);
  } catch { /* нет права planner:read — чип остаётся скрытым */ }
}

// После выполненного действия проблема исчезает из реестра: данные перезагружаются,
// шторка перерисовывается уже без решённой позиции (или закрывается, если проблем нет).
async function resolveAndRefresh(action, successMessage) {
  try {
    await action();
    toast(successMessage);
    // Позиция прокрутки реестра переживает перерисовку (жалоба 05.10:
    // «подтвердил — перекинуло в начало, снова прокручивать»): человек
    // разбирает список сверху вниз и продолжает с того же места.
    const keepScroll = document.querySelector('#modalRoot .modal')?.scrollTop || 0;
    await reload();
    await refreshExceptions();
    if (state.exceptions?.count > 0 || (state.exceptions?.unavailableVehicles || []).length) {
      openExceptions();
      requestAnimationFrame(() => {
        const box = document.querySelector('#modalRoot .modal');
        if (box) box.scrollTop = keepScroll;
      });
    } else closeModal();
  } catch (error) { toast(error.message, 'error'); }
}

function openExceptions() {
  const data = state.exceptions;
  if (!data) return;
  const tripRow = (trip, badge, title, actions) => `<div class="list-item exrow">
    <span style="flex:1;min-width:0">
      <strong>${escapeHtml(routeLabel(trip))}</strong>
      <small class="muted" style="display:block"><span class="mono">${escapeHtml(trip.vehicle_plate || '')}</span>
        · ${formatDateTime(trip.starts_at)} · ${escapeHtml(trip.customer_name)}
        ${trip.rejection_reason ? ` · ${escapeHtml(trip.rejection_reason)}` : ''}</small>
    </span>
    <span class="exactions"><span class="badge ${badge}">${title}</span>${actions}</span>
  </div>`;
  const section = (title, items, badge, actionsFor) => items.length
    ? `<h3>${title} (${items.length})</h3><div class="list">${items.map(trip =>
        tripRow(trip, badge, title, actionsFor(trip))).join('')}</div>`
    : '';

  const criticalActions = trip => `
    ${can('trips:write') ? `<button class="button ghost small" data-ex-shift="${trip.id}"
      title="Перенести начало рейса на конец интервала недоступности. Сработает, только если рейс остаётся в окне клиента — окно меняет планирование правкой заявки; иначе смените ТС или верните заявку планированию">Сдвинуть после простоя</button>` : ''}
    <button class="button ghost small" data-ex-open="${trip.id}">Открыть</button>`;
  const conflictActions = trip => `
    <button class="button ghost small" data-ex-open="${trip.id}"
      title="Откройте рейс и измените сроки или сцепку — конфликт уйдёт сам">Открыть</button>`;
  // Отклонённые рейсы ушли из оперативного реестра — их реестр с причинами
  // формирует отчёт руководителя «Отклонённые рейсы».
  // Опоздания в пути временно убраны из оперативного реестра (по решению
  // пользователя, вернёмся позже) — пунктуальность видна в отчёте
  // «Контроль выполнения рейсов».
  const delayedSection = '';

  const orderSection = (title, items, badge, note, actionsFor) => items.length
    ? `<h3>${title} (${items.length})</h3><div class="list">${items.map(order => `<div class="list-item exrow">
        <span style="flex:1;min-width:0">
          <strong>${escapeHtml(order.customer_name)}</strong> · ${escapeHtml(routeLabel(order))}
          <small class="muted" style="display:block">${note}: ${escapeHtml(order.rejection_reason || 'без причины')}</small>
        </span>
        <span class="exactions"><span class="badge ${badge}">${title}</span>${actionsFor(order)}</span>
      </div>`).join('')}</div>`
    : '';
  // Отклонённые заявки не показываются в оперативном реестре: они
  // архивируются с причиной в «Отклонённых заявках» доски продаж
  // (оттуда же возвращаются в работу) и в отчёте «Реестр заявок».
  const returnedOrderActions = () => `<button class="button ghost small" data-ex-to-sales
    title="Перейти в планирование и назначить ТС заново">В планирование</button>`;

  // Неоформленные порожние перегоны (04.10; подача переработана 05.10 —
  // «надо идти в сторону интуитивного инструмента»): строка говорит,
  // ЧТО случилось и ЧТО нажать. Прошлые переезды подтверждаются одним
  // кликом, будущие — планируются формой.
  const transferGapsSection = (data.transferGaps || []).length
    ? `<h3>🚚 Машина переехала — перегона в системе нет (${data.transferGaps.length})</h3>
      <div class="geohint" style="margin:0 0 6px">Между выгрузкой и следующей погрузкой — большое плечо,
        а порожнего перегона в системе нет. Пока его нет, планер держит машину в старой точке: подбор ТС,
        стыковка и порожний пробег в экономике — врут. Прошлый переезд подтверждается одной кнопкой.</div>
      <div class="list">${data.transferGaps.map((gap, index) => `<div class="list-item exrow">
        <span style="flex:1;min-width:0">
          <strong class="mono">${escapeHtml(gap.plate)}</strong> ${gap.past
    ? `— переехала ~${gap.km} км, перегон не оформлен`
    : `— предстоит переезд ~${gap.km} км к погрузке`}
          <small class="muted" style="display:block">выгрузка ${formatDateTime(gap.free_at)} — ${escapeHtml((gap.from_point || '').slice(0, 40))}
            · погрузка ${formatDateTime(gap.must_by)} (${escapeHtml((gap.customer_name || '').slice(0, 24))}) — ${escapeHtml((gap.to_point || '').slice(0, 40))}</small>
        </span>
        <span class="exactions">
          ${gap.past && gap.to_address_id && can('fleet:write') ? `<button class="button small" data-ex-confirm="${index}"
            title="Подтвердить факт одним нажатием: перегон запишется задним числом — от точки выгрузки к точке погрузки, с порожним километражем; задание диспетчеру не создаётся">✓ Да, переехала — записать</button>` : ''}
          ${can('fleet:write') ? `<button class="button ghost small" data-ex-transfer="${index}"
            title="${gap.past ? 'Если машина ехала не так — оформить перегон вручную' : 'Спланировать перегон: диспетчер и водитель получат задание'}">${gap.past ? '✎ Иначе' : '🚚 Спланировать'}</button>` : ''}
          <button class="button ghost small" data-ex-open="${escapeHtml(gap.trip_id)}" title="Открыть следующий рейс пары">Рейс</button></span>
      </div>`).join('')}
      <div class="geohint">Порог — «Настройки → Перегон требует оформления, км». Если точка указана с ошибкой и машина никуда не ездила — откройте «Рейс» и поправьте адрес.</div></div>`
    : '';
  const unavailable = (data.unavailableVehicles || []).length
    ? `<h3>ТС вне работы</h3><div class="list">${data.unavailableVehicles.map(row =>
        `<div class="list-item"><span>${{ repair: 'В ремонте', no_driver: 'Без водителя', out: 'Выведены' }[row.status] || row.status}</span>
         <span class="badge warn">${row.count}</span></div>`).join('')}
      <div class="geohint">Управляется в «Ресурсе» и карточках ТС; счётчик информационный.</div>`
    : '';
  showModal(`<h2>Требует решения</h2>
    ${data.count === 0 ? '<p class="muted">Проблем нет — план чист.</p>' : ''}
    ${delayedSection}
    ${section('Критичный', data.critical, 'bad', criticalActions)}
    ${section('Конфликт', data.conflicts, 'warn', conflictActions)}
    ${orderSection('Вернулась из плана', data.returnedOrders || [], 'warn', 'причина возврата', returnedOrderActions)}
    ${transferGapsSection}
    ${unavailable}
    <div class="modal-actions"><button type="button" class="button ghost" data-close>Закрыть</button></div>`);

  const tripById = id => state.data.trips.find(item => item.id === id);
  document.querySelectorAll('[data-ex-open]').forEach(button =>
    button.addEventListener('click', () => {
      const trip = tripById(button.dataset.exOpen);
      if (trip) { closeModal(); openTrip(trip); }
    }));
  // Подтверждение прошлого переезда одним нажатием: перегон задним
  // числом от выгрузки к погрузке, этапы закрыты, диспетчеру не шумим.
  document.querySelectorAll('[data-ex-confirm]').forEach(button =>
    button.addEventListener('click', () => {
      const gap = (data.transferGaps || [])[Number(button.dataset.exConfirm)];
      if (!gap) return;
      resolveAndRefresh(() => api('/api/transfers', { method: 'POST', body: JSON.stringify({
        vehicleId: gap.vehicle_id, addressId: gap.to_address_id,
        startsAt: gap.free_at, endsAt: gap.must_by, purpose: 'под погрузку',
        note: 'факт подтверждён из реестра «перегон не оформлен»', pastFact: true
      }) }), `Перегон ${gap.plate} записан задним числом: ~${gap.km} км порожним`);
    }));
  // Оформление порожнего перегона прямо из реестра: машина и «откуда»
  // уже подставлены формой (она сама считает место и освобождение).
  document.querySelectorAll('[data-ex-transfer]').forEach(button =>
    button.addEventListener('click', () => {
      const gap = (data.transferGaps || [])[Number(button.dataset.exTransfer)];
      const vehicle = (state.data.vehicles || []).find(item => item.id === gap?.vehicle_id);
      if (!vehicle) { toast('Сцепка не найдена', 'error'); return; }
      transferDialog(vehicle, state.data, {
        state, can, showModal, closeModal,
        onReload: async () => { await reload(); await refreshExceptions(); }
      }, { fromLabel: gap.from_point });
    }));
  // Критичный: перенос рейса за конец пересекающего интервала недоступности.
  document.querySelectorAll('[data-ex-shift]').forEach(button =>
    button.addEventListener('click', () => {
      const trip = tripById(button.dataset.exShift);
      if (!trip) return;
      const blocker = (state.data.dispositions || [])
        .filter(item => item.kind !== 'reserve' && item.vehicle_id === trip.vehicle_id &&
          Date.parse(trip.starts_at) < Date.parse(item.ends_at) &&
          Date.parse(item.starts_at) < Date.parse(trip.ends_at))
        .sort((a, b) => b.ends_at.localeCompare(a.ends_at))[0];
      if (!blocker) { toast('Интервал недоступности уже снят', 'error'); return; }
      const duration = Date.parse(trip.ends_at) - Date.parse(trip.starts_at);
      const startsAt = blocker.ends_at;
      const endsAt = new Date(Date.parse(startsAt) + duration).toISOString();
      resolveAndRefresh(
        () => api(`/api/trips/${trip.id}`, { method: 'PATCH', body: JSON.stringify({ startsAt, endsAt }) }),
        `Рейс перенесён на ${formatDateTime(startsAt)}`);
    }));
  document.querySelectorAll('[data-ex-to-sales]').forEach(button =>
    button.addEventListener('click', () => {
      closeModal();
      document.querySelector('[data-view="sales"]')?.click();
    }));
  document.querySelectorAll('[data-ex-control]').forEach(button =>
    button.addEventListener('click', () => {
      closeModal();
      document.querySelector('[data-view="dispatcher"]')?.click();
    }));
}

function openGeoMap() {
  // День по умолчанию: сегодня, если попадает в открытый месяц, иначе 1-е число месяца.
  const monthEnd = addMonths(state.month, 1);
  let day = new Date();
  if (day < state.month || day >= monthEnd) day = new Date(state.month);
  const dayMs = 86_400_000;
  const rerender = () => {
    const dayIso = day.toISOString().slice(0, 10);
    byId('geoLabel').textContent = new Intl.DateTimeFormat('ru-RU', {
      day: 'numeric', month: 'long', timeZone: 'UTC'
    }).format(day);
    byId('geoBody').innerHTML = renderGeoMap(state.data, dayIso);
  };
  showModal(`<h2>🗺 Карта геозон</h2>
    <div class="period-nav" style="margin:8px 0 12px">
      <button class="button ghost small" id="geoPrev">←</button>
      <strong id="geoLabel"></strong>
      <button class="button ghost small" id="geoNext">→</button>
    </div>
    <div id="geoBody"></div>
    <div class="modal-actions"><button type="button" class="button ghost" data-close>Закрыть</button></div>`, 'wide');
  byId('geoPrev').onclick = () => { day = new Date(day.getTime() - dayMs); rerender(); };
  byId('geoNext').onclick = () => { day = new Date(day.getTime() + dayMs); rerender(); };
  rerender();
}

function calculation(fromId, toId, revenue = 0, customerName = '') {
  const settings = state.data.settings.calculation;
  const rate = state.data.reference.routeRates.find(item =>
    item.from_zone_id === fromId && item.to_zone_id === toId)
    || state.data.reference.routeRates.find(item =>
      item.from_zone_id === toId && item.to_zone_id === fromId);
  const distance = Number(rate?.distance_km || 700);
  const gross = Number(revenue || rate?.default_rate_vat || 0);
  const days = transitHours(distance, settings) / 24;
  // Льготный НДС: явная галочка в карточке клиента (список приходит в
  // settings.vat7Customers) или форма «ИП» в имени — как в каноне денег.
  const vat = (settings.vat7Customers || [])
    .includes(String(customerName || '').toLowerCase().replace(/\s+/g, ' ').trim())
    || /(?<![\p{L}\p{N}])ИП(?![\p{L}\p{N}])/iu.test(customerName)
    ? Number(settings.individualEntrepreneurVatRate ?? 0.07)
    : Number(settings.vatRate ?? 0.22);
  const variable = distance *
    (Number(settings.costPerKm || 0) + Number(settings.insuranceAndRoadsPerKm || 0)) +
    days * (Number(settings.driverPerTripDay || 0) + Number(settings.refrigerationPerTripDay || 0));
  const profit = gross / (1 + vat) - variable;
  return { distance, gross, days, profit };
}

function zoneOptions(selected) {
  return state.data.reference.zones.map(zone =>
    `<option value="${zone.id}" ${zone.id === selected ? 'selected' : ''}>${escapeHtml(zone.name)}</option>`).join('');
}

function vehicleOptions(selected) {
  return state.data.vehicles.filter(vehicle => vehicle.status === 'work').map(vehicle =>
    `<option value="${vehicle.id}" ${vehicle.id === selected ? 'selected' : ''}>${escapeHtml(vehicle.plate)} · ${escapeHtml(vehicle.type_name)} · ${escapeHtml(vehicle.driver_name || 'без водителя')}</option>`).join('');
}

// Карточка ТС: клик по госномеру с data-vinfo в любой вкладке (Гант,
// продажи, ресурс) — полная картина по сцепке для всех ролей.
document.addEventListener('click', event => {
  const link = event.target.closest('[data-vinfo]');
  if (!link || !state.data) return;
  event.stopPropagation();
  // onReload нужен карточке для действий (перегон): без него кнопка скрыта.
  if (link.closest('[data-fleet-preview]')) {
    return vehicleInfoDialog(link.dataset.vinfo, state.data, { showModal, closeModal, readOnly: true });
  }
  vehicleInfoDialog(link.dataset.vinfo, state.data, { showModal, closeModal, onReload: reload, state, can });
});

function showModal(content, variant = '') {
  byId('modalRoot').innerHTML = `<div class="modal-backdrop"><div class="modal ${variant}">${content}</div></div>`;
  byId('modalRoot').querySelector('.modal-backdrop').onclick = event => {
    if (event.target.classList.contains('modal-backdrop')) closeModal();
  };
  document.querySelectorAll('[data-close]').forEach(button => button.onclick = closeModal);
}

function closeModal() {
  byId('modalRoot').innerHTML = '';
}

function openNewTrip(order = null) {
  const start = order?.window_from || new Date(state.month).toISOString();
  const end = order?.window_to || new Date(new Date(start).getTime() + 2 * 86_400_000).toISOString();
  showModal(`<form id="tripForm">
    <h2>Новый рейс</h2><p class="muted">Рейс будет сохранен в БД, а для 1С появится исходящее изменение.</p>
    <label class="field">Сцепка
      <input id="tripVehicleSearch" placeholder="🔍 поиск: номер, водитель, тип" autocomplete="off">
      <select name="vehicleId" required style="margin-top:4px">${vehicleOptions()}</select></label>
    <div class="form-grid">
      <label class="field">Откуда<select name="fromZoneId">${zoneOptions(order?.from_zone_id)}</select></label>
      <label class="field">Куда<select name="toZoneId">${zoneOptions(order?.to_zone_id)}</select></label>
    </div>
    <label class="field">Заказчик<input name="customerName" value="${escapeHtml(order?.customer_name || '')}"></label>
    <div class="form-grid">
      <label class="field">Температурный режим<input name="temperatureMode" value="${escapeHtml(order?.temperature_mode || '')}"></label>
      <label class="field">Тип кузова<input name="bodyType" value="${escapeHtml(order?.body_type || '')}"></label>
    </div>
    <div class="form-grid">
      <label class="field">Начало<input name="startsAt" type="datetime-local" value="${isoInput(start)}" required></label>
      <label class="field">Окончание<input name="endsAt" type="datetime-local" value="${isoInput(end)}" required></label>
    </div>
    <label class="field">Выручка с НДС, ₽<input name="revenueVat" type="number" min="0" value="${order?.rate_vat || ''}"></label>
    <div class="metric" id="tripCalculation"></div>
    <div class="modal-actions"><button type="button" class="button ghost" data-close>Отмена</button><button class="button">Добавить рейс</button></div>
  </form>`);
  const form = byId('tripForm');
  wireSelectSearch(byId('tripVehicleSearch'), form.querySelector('[name=vehicleId]'));
  const update = () => {
    const values = formValues(form);
    const result = calculation(values.fromZoneId, values.toZoneId, values.revenueVat, values.customerName);
    byId('tripCalculation').innerHTML =
      `<span>${result.distance.toLocaleString('ru-RU')} км · ${result.days.toFixed(1)} сут.</span>
       <strong class="${result.profit < 0 ? 'danger' : ''}">Прибыль ${money(result.profit)}</strong>`;
  };
  form.addEventListener('input', update);
  update();
  form.onsubmit = async event => {
    event.preventDefault();
    const values = formValues(form);
    const calc = calculation(values.fromZoneId, values.toZoneId, values.revenueVat, values.customerName);
    try {
      const result = await api('/api/trips', { method: 'POST', body: JSON.stringify({
        ...values, orderId: order?.id, distanceKm: calc.distance,
        revenueVat: Number(values.revenueVat || calc.gross)
      }) });
      closeModal();
      toast('Рейс добавлен');
      await reload();
      // Мягкий сторож: рейс создан на борту, который по планеру стоит.
      windowWarningModal(showModal, [result.dispoWarning], '⚠ Рейс добавлен — проверьте');
    } catch (error) { toast(error.message, 'error'); }
  };
}

function openTrip(trip) {
  const editable = can('trips:write');
  const statusEditable = editable || can('trip-status:write') || can('payments:write');
  // Набор статусов — по правам (с мульти-ролями права объединяются):
  // только payments:write → доступна лишь отметка оплаты.
  const allowedStatuses = !editable && !can('trip-status:write') && can('payments:write')
    ? state.data.settings.statuses.filter(([id]) => [trip.status, 'paid'].includes(id))
    : state.data.settings.statuses;
  const statuses = allowedStatuses.map(([id, label]) =>
    `<option value="${id}" ${trip.status === id ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('');
  showModal(`<form id="editTripForm">
    <h2>${escapeHtml(routeLabel(trip))}</h2>
    ${trip.from_point || trip.to_point ? `<p class="muted">Геозоны: ${escapeHtml(trip.from_name)} → ${escapeHtml(trip.to_name)}</p>` : ''}
    <p class="muted mono">${escapeHtml(trip.vehicle_plate)} · ${escapeHtml(trip.customer_name || 'без заказчика')}</p>
    <p class="muted">${formatDateTime(trip.starts_at)} → ${formatDateTime(trip.ends_at)} ·
      ${Math.round(daysBetween(trip.starts_at, trip.ends_at) * 24)} ч в рейсе</p>
    <div class="summary-grid">
      <div class="metric"><span>Пробег</span><strong>${Number(trip.distance_km).toLocaleString('ru-RU')} км</strong></div>
      <div class="metric"><span>Выручка с НДС</span><strong>${money(trip.revenue_vat)}</strong></div>
    </div>
    ${statusEditable ? `<label class="field">Статус<select name="status">${statuses}</select></label>
      <label class="field">Причина отклонения<select name="rejectionReason">
        <option value="">— не указана —</option>
        ${state.data.settings.rejectionReasons.map(reason => `<option ${trip.rejection_reason === reason ? 'selected' : ''}>${escapeHtml(reason)}</option>`).join('')}
      </select></label>` : ''}
    ${editable ? `<div class="form-grid">
      <label class="field">Начало<input name="startsAt" type="datetime-local" value="${isoInput(trip.starts_at)}" required></label>
      <label class="field">Окончание<input name="endsAt" type="datetime-local" value="${isoInput(trip.ends_at)}" required></label>
    </div>` : ''}
    <div class="modal-actions">
      ${editable ? '<button type="button" class="button danger" id="deleteTrip">Удалить</button>' : ''}
      ${trip.order_id && (editable || can('orders:write')) ? `<button type="button" class="button ghost" id="tripToOrder"
        title="Изменить потребность клиента: сумму, окно, пункты">Заявка</button>` : ''}
      <button type="button" class="button ghost" id="tripToControl"
        title="Подготовка выхода, линия и внештатные ситуации">Диспетчер</button>
      <button type="button" class="button ghost" data-close>Закрыть</button>
      ${statusEditable ? '<button class="button">Сохранить</button>' : ''}
    </div>
  </form>`);
  byId('tripToControl').onclick = () => {
    closeModal();
    state.dispatcherQuery = trip.vehicle_plate || '';
    document.querySelector('[data-view="dispatcher"]')?.click();
  };
  // Звенья рейса (перецеп на маршруте): кто какое плечо вёз и доля выручки.
  api(`/api/trips/${trip.id}/segments`).then(({ items }) => {
    if (!items?.length) return;
    const form = byId('editTripForm');
    const actions = form?.querySelector('.modal-actions');
    if (!form || !actions) return;
    const box = document.createElement('div');
    const fmt = iso => iso ? new Date(iso).toLocaleString('ru-RU',
      { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' }) : '…';
    box.innerHTML = `<h3 style="margin:8px 0 4px">🔗 Звенья рейса (перецеп)</h3>
      ${items.map(segment => `<div class="list-item" style="padding:4px 8px">
        <span style="flex:1"><strong class="mono">${escapeHtml(segment.plate)}</strong>
          ${segment.driver_name ? ` · ${escapeHtml(segment.driver_name.split(' ')[0])}` : ''}
          <small class="muted" style="display:block">${fmt(segment.started_at)} → ${fmt(segment.ended_at)}
            ${segment.km != null ? ` · ${Math.round(segment.km)} км` : ''}</small></span>
        <b>${segment.revenue_share != null
          ? `${Math.round(segment.revenue_share * 100)}% · ${money(Math.round(trip.revenue_vat * segment.revenue_share))}`
          : '<small class="muted">доля ночью</small>'}</b></div>`).join('')}
      <small class="muted">Доли — по честным км плеч (одометры CAN); выручка рейса делится между тягачами.</small>`;
    form.insertBefore(box, actions);
  }).catch(() => { /* звеньев нет — рейс цельный */ });
  // Блок логиста: правка потребности (сумма, окно) прямо из карточки рейса.
  const tripToOrder = byId('tripToOrder');
  if (tripToOrder) tripToOrder.onclick = () => {
    const order = state.data.orders.find(item => item.id === trip.order_id);
    if (!order) { toast('Заявка не найдена', 'error'); return; }
    closeModal();
    editOrderDialog(order, state.data, { showModal, closeModal, onReload: reload, openTrip });
  };
  const form = byId('editTripForm');
  form.onsubmit = async event => {
    event.preventDefault();
    const payload = formValues(form);
    // Выгрузка сильно раньше плана — почти всегда перепутана машина:
    // сервер вернёт 422 без подтверждения, спрашиваем заранее.
    if (payload.status === 'unloaded' && trip.status !== 'unloaded' &&
        Date.parse(trip.ends_at) - Date.now() > 24 * 3_600_000) {
      const earlyH = Math.round((Date.parse(trip.ends_at) - Date.now()) / 3_600_000);
      if (!confirm(`До плановой выгрузки ещё ${earlyH} ч. Точно выгружен именно этот рейс (${trip.vehicle_plate})?`)) return;
      payload.confirmEarly = true;
    }
    try {
      const result = await api(`/api/trips/${trip.id}`, {
        method: 'PATCH', body: JSON.stringify(payload)
      });
      closeModal(); toast('Рейс обновлен'); await reload();
      // Мягкий сторож: борт рейса по планеру стоит (ремонт/без водителя…).
      windowWarningModal(showModal, [result.dispoWarning], '⚠ Рейс сохранён — проверьте');
    } catch (error) { toast(error.message, 'error'); }
  };
  if (editable) byId('deleteTrip').onclick = async () => {
    if (!confirm('Удалить рейс?')) return;
    try {
      await api(`/api/trips/${trip.id}`, { method: 'DELETE' });
      closeModal(); toast('Рейс удален'); await reload();
    } catch (error) { toast(error.message, 'error'); }
  };
}

// Карточка ТС: правка существующей сцепки или создание новой (vehicle = null).
// after — возврат в вызвавший экран (например, в справочник ТС) после сохранения.
function openVehicle(vehicle = null, after = null) {
  editFleetVehicle(vehicle,{reference:state.data.reference,canAnnulVehicle:state.data.user.canAnnulVehicle,
    showModal,closeModal,source:'resource',onSaved:async()=>{await reload();after?.();}});
}

// Быстрая замена одного поля сцепки (водитель, прицеп) из справочника ТС.
function replaceVehicleField(vehicle, field, title, after) {
  if (field==='trailerPlate') {
    openVehicle(vehicle,after);
    byId('vehicleForm').elements.trailerPlate.focus();
    return;
  }
  const current = field === 'driverName' ? vehicle.driver_name : vehicle.trailer_plate;
  showModal(`<form id="replaceForm"><h2>${title}</h2>
    <p class="muted"><span class="mono">${escapeHtml(vehicle.plate)}</span> · сейчас: ${escapeHtml(current || '—')}</p>
    <label class="field">${field === 'driverName' ? 'Новый водитель' : 'Новый прицеп'}
      <input name="${field}" value="${escapeHtml(current || '')}" required autofocus></label>
    <div class="modal-actions"><button type="button" class="button ghost" data-close>Отмена</button>
      <button class="button">Заменить</button></div></form>`);
  byId('replaceForm').onsubmit = async event => {
    event.preventDefault();
    try {
      await api(`/api/vehicles/${vehicle.id}`, {
        method: 'PATCH', body: JSON.stringify(formValues(event.currentTarget))
      });
      closeModal(); toast('Замена выполнена'); await reload();
      if (after) after();
    } catch (error) { toast(error.message, 'error'); }
  };
}

// Аналитика ресурса: вклад каждой сцепки за открытый месяц — машино-дни
// по состояниям, КТГ, использование со светофором и выручка. Те же формулы,
// что в отчёте руководителя (общий серверный расчёт).
async function openResourceStats() {
  const from = state.month.toISOString().slice(0, 10);
  const to = addMonths(state.month, 1).toISOString().slice(0, 10);
  showModal('<div class="empty-state">Расчёт аналитики…</div>', 'wide');
  let stats;
  try {
    stats = await api(`/api/resource-stats?from=${from}&to=${to}`);
  } catch (error) { toast(error.message, 'error'); closeModal(); return; }
  const rows = [...stats.items].sort((a, b) => a.utilization - b.utilization);
  const light = value => value >= 0.7 ? 'ok' : value >= 0.45 ? 'warn' : 'bad';
  const monthLabel = new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' })
    .format(state.month);
  showModal(`<h2>Аналитика ресурса · ${escapeHtml(monthLabel)}</h2>
    <p class="muted">${stats.days} дн · машино-дни по состояниям, проблемные сверху ·
      те же формулы, что в отчёте руководителя (КТГ, использование фонда)</p>
    <div style="overflow:auto;max-height:62vh"><table class="rtable"><thead><tr>
      <th>Сцепка</th><th class="num">Работа</th><th class="num">Ремонт</th><th class="num">Без вод.</th>
      <th class="num">Пересм.</th><th class="num">Простой</th><th class="num">КТГ</th>
      <th class="num">Использование</th><th class="num">Движение, км</th><th class="num">Подгон и ремонт, км</th><th class="num">Рейсов</th><th class="num">Выручка б.НДС</th>
    </tr></thead><tbody>
    ${rows.map(row => `<tr>
      <td><strong class="mono">${escapeHtml(row.plate)}</strong>
        <small class="muted" style="display:block">${escapeHtml(row.driver || 'без водителя')} · ${escapeHtml(row.type)}</small></td>
      <td class="num">${row.work+row.transfer}</td><td class="num ${row.repair > 5 ? 'bad' : ''}">${row.repair}</td>
      <td class="num ${row.noDriver > 5 ? 'bad' : ''}">${row.noDriver}</td>
      <td class="num">${row.shift}</td>
      <td class="num ${row.idle > 7 ? 'bad' : row.idle > 3 ? 'warn' : ''}">${row.idle}</td>
      <td class="num">${(row.ktg * 100).toFixed(0)}%</td>
      <td class="num"><span class="badge ${light(row.utilization)}">${(row.utilization * 100).toFixed(0)}%</span></td>
      <td class="num">${row.movementKm??'—'}${row.movementBalance && row.movementKm!=null?`<small style="display:block">Подача ${Math.round(row.movementBalance.feed)} · перегон ${Math.round(row.movementBalance.transfer)} · ремонт ${Math.round(row.movementBalance.repair)} · без привязки ${Math.round(row.movementBalance.unassigned)}</small>`:''}</td><td class="num">${row.emptyKm}</td>
      <td class="num">${row.trips}</td>
      <td class="num">${money(row.netRevenue)}</td></tr>`).join('')}
    </tbody></table></div>
    <div class="modal-actions"><button type="button" class="button ghost" data-close>Закрыть</button></div>`, 'wide');
}

// Справочник водителей блока «Ресурс»: закрепление за сцепками,
// отпуска/болезни (авто-интервал «без водителя» на ТС), «кто без машины».
function openDriversDirectory() {
  const drivers = state.data.drivers || [];
  const vehicles = state.data.vehicles;
  const back = () => openDriversDirectory();
  // Поиск прощает «ё»: «Королев» находит «Королёва» — иначе человека не
  // находили и заводили дубля (кейс 02.11, второй после волны 31.10).
  const yo = value => String(value || '').toLowerCase().replace(/ё/g, 'е');
  const query = yo(state.driversQuery);
  const matched = drivers.filter(driver => !query ||
    yo(`${driver.full_name} ${driver.phone} ${driver.vehicle_plate || ''}`).includes(query));
  const freeDrivers = matched.filter(driver => !driver.vehicle_id && driver.status === 'active');
  // «Без машины» — фильтр-кнопка, а не простыня фамилий: 60 имён сплошным
  // текстом съедали пол-экрана и не читались (ревизия 31.10).
  const filtered = state.driversFreeOnly ? freeDrivers : matched;
  const statusMeta = {
    active: ['в строю', 'ok'], vacation: ['отпуск', 'warn'], sick: ['болен', 'warn']
  };
  // Свободные сцепки + текущая сцепка водителя — для перезакрепления.
  const vehicleOptionsFor = driver => {
    const taken = new Set(drivers.filter(d => d.vehicle_id && d.id !== driver.id).map(d => d.vehicle_id));
    return `<option value="">— без машины —</option>` + vehicles
      .filter(vehicle => vehicle.status !== 'out' && (!taken.has(vehicle.id) || vehicle.id === driver.vehicle_id))
      .map(vehicle => `<option value="${vehicle.id}" ${vehicle.id === driver.vehicle_id ? 'selected' : ''}>${escapeHtml(vehicle.plate)}</option>`).join('');
  };
  const row = driver => {
    const [label, tone] = statusMeta[driver.status] || [driver.status, 'warn'];
    return `<tr>
      <td><span class="vlink" data-driver-card="${driver.id}"
          title="Карточка сотрудника: все данные, явка, работа, история">${escapeHtml(driver.full_name)}</span>
        ${driver.shift_on ? `<small class="muted" style="display:block">вахта ${driver.shift_on}/${driver.shift_off} с ${formatDate(driver.shift_anchor)}</small>` : ''}
        ${driver.absent_from ? `<small class="muted" style="display:block">отсутствие ${formatDate(driver.absent_from)} — ${formatDate(driver.absent_to)}</small>` : ''}</td>
      <td class="mono">${escapeHtml(driver.phone || '—')}</td>
      <td><select data-drv-vehicle="${driver.id}" title="Закрепление за сцепкой">${vehicleOptionsFor(driver)}</select></td>
      <td><span class="badge ${tone}">${label}</span></td>
      <td class="num" style="white-space:nowrap">
        <button class="button ghost small" data-drv-absent="${driver.id}" title="Отпуск или больничный с датами — на сцепку встанет интервал «без водителя»">Отсутствие</button>
        <button class="button ghost small" data-drv-edit="${driver.id}" title="ФИО, телефон, примечание">✎</button>
        <button class="button ghost small danger" data-drv-fire="${driver.id}" title="Уволить (мягко, с открепления сцепки)">✕</button>
      </td></tr>`;
  };
  showModal(`<h2>Справочник водителей</h2>
    <div class="salesfilter" style="margin-bottom:8px">
      <input id="driversSearch" class="block-search" placeholder="Поиск: ФИО, телефон, сцепка" value="${escapeHtml(state.driversQuery || '')}" style="flex:1;min-width:170px">
      <span class="muted">${filtered.length} из ${drivers.length}</span>
      <button class="button small" id="driverAdd">+ Водитель</button>
    </div>
    ${freeDrivers.length ? `<div class="geohint" style="margin-bottom:8px">🚶 Без машины: <b>${freeDrivers.length}</b> —
      закрепите за свободной сцепкой. <button class="button ghost small" id="driversFreeToggle">${state.driversFreeOnly
  ? 'Показать всех' : 'Показать только их'}</button></div>` : ''}
    <div style="overflow:auto;max-height:60vh"><table class="rtable"><thead><tr>
      <th>Водитель</th><th>Телефон</th><th>Сцепка</th><th>Статус</th><th></th>
    </tr></thead><tbody>${filtered.map(row).join('') || '<tr><td colspan=5 class="muted">Никого не найдено</td></tr>'}</tbody></table></div>
    <details id="firedBlock" style="margin-top:8px"><summary class="muted" style="cursor:pointer">🚪 Уволенные — показать (восстановление случайно удалённых)</summary>
      <div id="firedList" class="muted" style="padding:6px 0">Загрузка…</div></details>
    <div class="modal-actions"><button type="button" class="button ghost" data-close>Закрыть</button></div>`, 'wide');

  byId('firedBlock').addEventListener('toggle', async event => {
    if (!event.currentTarget.open) return;
    const box = byId('firedList');
    try {
      const fired = await api('/api/drivers/fired');
      box.innerHTML = (fired.items || []).map(driver => `<div class="list-item" style="padding:5px 10px">
        <span style="flex:1">${escapeHtml(driver.full_name)}
          <small class="muted" style="display:block">${escapeHtml(driver.phone || 'телефона нет')}</small></span>
        <button class="button ghost small" data-drv-restore="${driver.id}"
          title="Вернуть в штат: снова появится в справочнике, явке и подборе">↩ Вернуть в штат</button>
      </div>`).join('') || 'Уволенных нет.';
      box.querySelectorAll('[data-drv-restore]').forEach(button => {
        button.onclick = async () => {
          button.disabled = true;
          try {
            const result = await api(`/api/drivers/${button.dataset.drvRestore}/restore`, { method: 'POST', body: '{}' });
            toast(result.vehiclePlate
              ? `Водитель возвращён в штат и закреплён за ${result.vehiclePlate} (по карточке ТС)`
              : 'Водитель возвращён в штат');
            await reload();
            back();
          } catch (error) { toast(error.message, 'error'); button.disabled = false; }
        };
      });
    } catch (error) { box.textContent = error.message; }
  }, { once: true });

  attachSearch(byId('driversSearch'), value => {
    state.driversQuery = value;
    return openDriversDirectory();
  });
  byId('driverAdd').onclick = () => driverEditDialog(null, back);
  const freeToggle = byId('driversFreeToggle');
  if (freeToggle) freeToggle.onclick = () => {
    state.driversFreeOnly = !state.driversFreeOnly;
    openDriversDirectory();
  };
  const byDriver = id => drivers.find(driver => driver.id === id);
  document.querySelectorAll('[data-drv-vehicle]').forEach(select =>
    select.onchange = async () => {
      try {
        await api(`/api/drivers/${select.dataset.drvVehicle}`, {
          method: 'PATCH', body: JSON.stringify({ vehicleId: select.value || null })
        });
        toast(select.value ? 'Водитель закреплён за сцепкой' : 'Водитель откреплён');
        await reload();
        back();
      } catch (error) { toast(error.message, 'error'); }
    });
  document.querySelectorAll('[data-driver-card]').forEach(element =>
    element.onclick = () => driverCardDialog(byDriver(element.dataset.driverCard), back));
  document.querySelectorAll('[data-drv-absent]').forEach(button =>
    button.onclick = () => driverAbsentDialog(byDriver(button.dataset.drvAbsent), back));
  document.querySelectorAll('[data-drv-edit]').forEach(button =>
    button.onclick = () => driverEditDialog(byDriver(button.dataset.drvEdit), back));
  document.querySelectorAll('[data-drv-fire]').forEach(button =>
    button.onclick = () => {
      const driver = byDriver(button.dataset.drvFire);
      fireReasonDialog({ showModal, closeModal }, driver.full_name,
        'Сцепка будет откреплена, история сохранится.', async (reason, firedOn) => {
          await api(`/api/drivers/${driver.id}`, { method: 'DELETE', body: JSON.stringify({ reason, firedOn }) });
          toast('Водитель уволен');
          await reload();
          back();
        });
    });
}

// Карточка водителя: создание или правка ФИО/телефона/примечания.
// Карточка сотрудника: все данные по водителю в одном окне — личные
// данные, закрепления (постоянное и периодные), вахта, явка за 30 дней,
// работа сцепки и история событий из журнала. Действия — те же диалоги.
async function driverCardDialog(driver, after) {
  let card;
  try {
    card = await api(`/api/drivers/${driver.id}/card`);
  } catch (error) { toast(error.message, 'error'); return; }
  const d = card.driver;
  const statusMeta = { active: ['в строю', 'ok'], vacation: ['отпуск', 'warn'], sick: ['болен', 'warn'] };
  const [statusLabel, statusTone] = statusMeta[d.status] || [d.status, 'warn'];
  const shift = shiftStateAt(d, new Date().toISOString());
  const att = card.attendance30;
  const reasons = Object.entries(att.byReason)
    .map(([key, count]) => `${card.reasons[key] || key}: ${count}`).join(' · ');
  const actionLabel = { create: 'принят на работу', update: 'изменение карточки',
    'assign-period': 'закрепление на период', 'unassign-period': 'снято периодное закрепление',
    attendance: 'отметка явки', delete: 'уволен' };
  const historyRows = card.history.map(item => {
    let extra = '';
    try {
      const details = JSON.parse(item.details_json);
      if (item.action === 'attendance') extra = details.status === 'present' ? '— вышел'
        : `— невыход (${card.reasons[details.reason] || details.reason})`;
      else if (item.action === 'delete' && details.reason) extra = `— ${details.reason}`;
      else if ('vehicleId' in (details || {})) extra = details.vehicleId ? '— перезакрепление сцепки' : '— откреплён от сцепки';
    } catch { /* детали не критичны */ }
    return `<div class="vinfo-note"><b>${formatDateTime(String(item.created_at).replace(' ', 'T') + 'Z')}</b>
      · ${actionLabel[item.action] || item.action} ${escapeHtml(extra)}
      ${item.by_name ? `<small class="muted"> · ${escapeHtml(item.by_name)}</small>` : ''}</div>`;
  }).join('') || '<p class="muted">Событий в журнале нет.</p>';
  showModal(`<h2>👤 ${escapeHtml(d.full_name)} <span class="badge ${statusTone}">${statusLabel}</span></h2><div id="plDriver"></div>
    <p class="muted">${escapeHtml(d.phone || 'телефон не указан')}${d.note ? ` · ${escapeHtml(d.note)}` : ''}
      · принят ${formatDate(d.created_at)}</p>
    <div class="vinfo-state">
      <div class="vinfo-row"><b>Закрепление:</b> ${d.vehicle_plate
        ? `<span class="mono vlink" data-vinfo="${d.vehicle_id}">${escapeHtml(d.vehicle_plate)}</span>${d.trailer_plate ? ` / ${escapeHtml(d.trailer_plate)}` : ''}`
        : '<span class="danger">без сцепки</span>'}</div>
      ${d.shift_on ? `<div class="vinfo-row"><b>Вахта ${d.shift_on}/${d.shift_off}:</b>
        ${shift ? (shift.rest ? `<span class="danger">межвахта до ${shift.until}</span>` : `работает до ${shift.until}`) : ''}
        <small class="muted">(с ${formatDate(d.shift_anchor)})</small></div>` : ''}
      ${d.absent_from ? `<div class="vinfo-row danger">Отсутствие: ${formatDate(d.absent_from)} — ${formatDate(d.absent_to)}</div>` : ''}
      ${card.periods.length ? `<div class="vinfo-row"><b>📌 На период:</b> ${card.periods.map(item =>
        `${escapeHtml(item.vehicle_plate)} ${String(item.starts_at).slice(0, 10)} → ${String(item.ends_at).slice(0, 10)}${item.note ? ` (${escapeHtml(item.note)})` : ''}`).join('; ')}</div>` : ''}
    </div>
    <div class="task-kpis" style="margin:8px 0">
      <div class="task-kpi"><b>${att.present}</b><span>выходов за 30 дн</span></div>
      <div class="task-kpi ${att.absent ? 'warn' : ''}"><b>${att.absent}</b><span>невыходов${reasons ? ` · ${reasons}` : ''}</span></div>
      <div class="task-kpi"><b>${card.trips30.count}</b><span>рейсов сцепки за 30 дн</span></div>
      <div class="task-kpi"><b>${Math.round(card.trips30.km).toLocaleString('ru-RU')}</b><span>км · выручка ${money(card.trips30.revenue)}</span></div>
    </div>
    <div style="background:var(--panel2);border-radius:10px;padding:10px 12px;margin:8px 0">
      <h3 style="margin:0 0 6px;font-size:12px;color:var(--muted)">📅 МЕСЯЦ —
        <button type="button" class="button ghost small" id="dcMPrev">◀</button>
        <b id="dcMonthLabel"></b>
        <button type="button" class="button ghost small" id="dcMNext">▶</button>
        <small class="muted" style="font-weight:400;margin-left:8px">Д — вахтовый рабочий день,
        🌙 — межвахта; протяните по дням, чтобы оформить отпуск/больничный</small>
      </h3>
      <div class="staff-cal" id="dcCal"></div>
    </div>
    <details><summary><b>История событий (журнал)</b></summary>
      <div style="max-height:26vh;overflow:auto;margin-top:6px">${historyRows}</div></details>
    <div class="modal-actions">
      <button type="button" class="button ghost small" id="dcEdit">✎ Изменить</button>
      <button type="button" class="button ghost small" id="dcAbsent">Отсутствие</button>
      <button type="button" class="button ghost small" id="dcPeriod">📌 На период</button>
      ${can('fleet:write') || state.data.user?.staffAccess
        ? '<button type="button" class="button ghost small danger" id="dcFire" title="Мягкое увольнение: сцепка открепится, история сохранится; вернуть можно через «Водители → Уволенные»">✕ Уволить</button>' : ''}
      <button type="button" class="button ghost" data-close>Закрыть</button>
    </div>`, 'wide');
  plCard(byId('plDriver'),'driverId',driver.id);
  const dcFire = byId('dcFire');
  if (dcFire) dcFire.onclick = () => fireReasonDialog({ showModal, closeModal }, d.full_name,
    'Сцепка будет откреплена, история сохранится; вернуть можно через «Водители → Уволенные».',
    async (reason, firedOn) => {
      await api(`/api/drivers/${d.id}`, { method: 'DELETE', body: JSON.stringify({ reason, firedOn }) });
      toast('Водитель уволен');
      await reload();
      after?.();
    });
  // Календарь месяца в стиле карточки сотрудника (решение 07.10): вахта и
  // отсутствия ОТОБРАЖАЮТСЯ из живых моделей (вторую истину не плодим),
  // протяжка по дням предзаполняет штатный диалог «Отсутствие».
  {
    const month = state.drvCardMonth || new Date().toISOString().slice(0, 7);
    const [calYear, calMon] = month.split('-').map(Number);
    const daysTotal = new Date(Date.UTC(calYear, calMon, 0)).getUTCDate();
    const todayIso = new Date().toISOString().slice(0, 10);
    const cycleOn = Number(d.shift_on || 0), cycleOff = Number(d.shift_off || 0);
    const anchorMs = d.shift_anchor ? Date.parse(String(d.shift_anchor).slice(0, 10)) : NaN;
    const absFrom = d.absent_from ? String(d.absent_from).slice(0, 10) : null;
    const absTo = d.absent_to ? String(d.absent_to).slice(0, 10) : null;
    const absKind = d.status === 'sick' ? ['k-sick', 'Б'] : ['k-vacation', 'ОТ'];
    const WD = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
    byId('dcMonthLabel').textContent = month;
    byId('dcCal').innerHTML = Array.from({ length: daysTotal }, (_, index) => {
      const iso = `${month}-${String(index + 1).padStart(2, '0')}`;
      const weekday = new Date(Date.UTC(calYear, calMon - 1, index + 1)).getUTCDay();
      let cls = 'k-off', mark = WD[weekday], hint = 'график закреплений';
      if (cycleOn && cycleOff && Number.isFinite(anchorMs)) {
        const offset = Math.floor((Date.parse(iso) - anchorMs) / 86_400_000);
        const inCycle = ((offset % (cycleOn + cycleOff)) + (cycleOn + cycleOff)) % (cycleOn + cycleOff);
        if (offset >= 0 && inCycle < cycleOn) { cls = 'k-day'; mark = 'Д'; hint = 'вахтовый рабочий день'; }
        else if (offset >= 0) { mark = '🌙'; hint = 'межвахта'; }
      }
      if (absFrom && iso >= absFrom && iso <= (absTo || absFrom)) {
        [cls, mark] = absKind; hint = absKind[1] === 'Б' ? 'больничный' : 'отпуск';
      }
      return `<button type="button" class="staff-day ${cls} ${iso === todayIso ? 'today' : ''} ${[0, 6].includes(weekday) ? 'we' : ''}"
        data-dc-day="${iso}" title="${hint}"><b>${index + 1}</b><small>${mark}</small></button>`;
    }).join('');
    byId('dcMPrev').onclick = () => { state.drvCardMonth =
      new Date(Date.UTC(calYear, calMon - 2, 1)).toISOString().slice(0, 7); driverCardDialog(driver, after); };
    byId('dcMNext').onclick = () => { state.drvCardMonth =
      new Date(Date.UTC(calYear, calMon, 1)).toISOString().slice(0, 7); driverCardDialog(driver, after); };
    let dragFrom = null;
    const calBox = byId('dcCal');
    calBox.addEventListener('mousedown', event => {
      const cell = event.target.closest('[data-dc-day]');
      if (cell) { dragFrom = cell.dataset.dcDay; event.preventDefault(); }
    });
    calBox.addEventListener('mouseup', event => {
      const cell = event.target.closest('[data-dc-day]');
      if (!dragFrom) return;
      const from = dragFrom, to = cell ? cell.dataset.dcDay : dragFrom;
      dragFrom = null;
      driverAbsentDialog(d, () => driverCardDialog(driver, after),
        { from: from <= to ? from : to, to: from <= to ? to : from });
    });
  }
  byId('dcEdit').onclick = () => driverEditDialog(driver, () => driverCardDialog(driver, after));
  byId('dcAbsent').onclick = () => driverAbsentDialog(driver, () => driverCardDialog(driver, after));
  byId('dcPeriod').onclick = () => periodAssignDialog({ state, showModal, closeModal, onReload: reload },
    { driverId: driver.id });
}

function driverEditDialog(driver, after) {
  showModal(`<form id="driverForm"><h2>${driver ? 'Карточка водителя' : 'Новый водитель'}</h2>
    <label class="field">ФИО<input name="fullName" value="${escapeHtml(driver?.full_name || '')}" required></label>
    ${driver ? '' : `<label class="field">Дата приёма <small class="muted">от неё считаются стаж и текучесть</small>
      <input name="hiredOn" type="date" value="${new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10)}" required></label>`}
    <label class="field">Телефон<input name="phone" value="${escapeHtml(driver?.phone || '')}"></label>
    <label class="field">Примечание<input name="note" value="${escapeHtml(driver?.note || '')}"></label>
    <div class="field"><span>Вахтовый график <small class="muted">(пусто — без вахты; при закреплении
        за ТС межвахта видна в графике и карточке ТС)</small></span>
      <div class="form-grid" style="grid-template-columns:1fr 1fr 1.4fr">
        <label class="field">Работа, дней<input name="shiftOn" type="number" min="1" max="90"
          value="${driver?.shift_on || ''}" placeholder="15"></label>
        <label class="field">Отдых, дней<input name="shiftOff" type="number" min="1" max="90"
          value="${driver?.shift_off || ''}" placeholder="15"></label>
        <label class="field">Начало рабочего периода<input name="shiftAnchor" type="date"
          value="${(driver?.shift_anchor || '').slice(0, 10)}"></label>
      </div></div>
    <div class="modal-actions"><button type="button" class="button ghost" data-close>Отмена</button>
      <button class="button">Сохранить</button></div></form>`);
  byId('driverForm').onsubmit = async event => {
    event.preventDefault();
    const values = formValues(event.currentTarget);
    try {
      // 409 — похожий водитель уже есть (щит от дублей 31.10): человек
      // подтверждает, что это настоящий полный тёзка, и повтор проходит.
      try {
        await api(driver ? `/api/drivers/${driver.id}` : '/api/drivers', {
          method: driver ? 'PATCH' : 'POST', body: JSON.stringify(values)
        });
      } catch (error) {
        if (!driver && /такой водитель уже есть/i.test(error.message)
            && window.confirm(`${error.message}.\n\nСоздать всё равно?`)) {
          await api('/api/drivers', { method: 'POST',
            body: JSON.stringify({ ...values, forceDuplicate: true }) });
        } else throw error;
      }
      closeModal(); toast(driver ? 'Водитель обновлён' : 'Водитель добавлен');
      await reload();
      if (after) after();
    } catch (error) { toast(error.message, 'error'); }
  };
}

// Отсутствие водителя: отпуск/болезнь с датами. На закреплённую сцепку
// автоматически ставится интервал «без водителя» — календарь и потребность
// сразу видят недоступность.
function driverAbsentDialog(driver, after, preset = {}) {
  // preset.from/preset.to — дни, протянутые в календаре карточки (07.10).
  const presetFrom = preset.from ? `${preset.from}T08:00` : null;
  const presetTo = preset.to ? `${preset.to}T20:00` : null;
  showModal(`<form id="absentForm"><h2>Отсутствие · ${escapeHtml(driver.full_name)}</h2>
    ${driver.vehicle_plate ? `<p class="muted">Сцепка <span class="mono">${escapeHtml(driver.vehicle_plate)}</span>
      получит интервал «без водителя» на эти даты.</p>` : '<p class="muted">Водитель не закреплён за сцепкой.</p>'}
    <label class="field">Причина<select name="status">
      <option value="vacation" ${driver.status === 'vacation' ? 'selected' : ''}>Отпуск</option>
      <option value="sick" ${driver.status === 'sick' ? 'selected' : ''}>Больничный</option>
      <option value="active">Вернулся в строй</option>
    </select></label>
    <div class="form-grid">
      <label class="field">С<input name="absentFrom" type="datetime-local" value="${presetFrom || toLocalInput(driver.absent_from) || ''}"></label>
      <label class="field">По<input name="absentTo" type="datetime-local" value="${presetTo || toLocalInput(driver.absent_to) || ''}"></label>
    </div>
    <div class="modal-actions"><button type="button" class="button ghost" data-close>Отмена</button>
      <button class="button">Сохранить</button></div></form>`);
  byId('absentForm').onsubmit = async event => {
    event.preventDefault();
    const values = formValues(event.currentTarget);
    if (values.status === 'active') { values.absentFrom = null; values.absentTo = null; }
    try {
      await api(`/api/drivers/${driver.id}`, { method: 'PATCH', body: JSON.stringify(values) });
      closeModal();
      toast(values.status === 'active' ? 'Водитель в строю' : 'Отсутствие оформлено');
      await reload();
      if (after) after();
    } catch (error) { toast(error.message, 'error'); }
  };
}

// Один вход для общего справочника и Ресурса. Сохраняем ограничения экрана Ресурса.
async function confirmFleetSale(kind,unit,back) {
  let today;
  try { ({today}=await api('/api/fleet-sales')); }
  catch (e) { toast(e.message); return; }
  const id=kind==='truck'?unit.id:unit.fleet_uid;
  const plate=unit.plate;
  showModal(`<h2>Подтвердить продажу?</h2>
    <p>${kind==='truck'?'Тягач':'Прицеп'} <strong>${escapeHtml(plate)}</strong> · ${today.split('-').reverse().join('.')} (МСК)</p>
    <p>ТС исчезнет из рабочих списков и перейдёт в архив. История сохранится. Вернуть ТС через справочник будет нельзя.</p>
    <p role="alert" id="saleError"></p>
    <div class="modal-actions"><button class="button ghost" id="saleCancel">Отмена</button>
    <button class="button" id="saleConfirm">Подтвердить продажу</button></div>`);
  byId('saleCancel').onclick=back;
  const submit=byId('saleConfirm'), message=byId('saleError');
  submit.onclick=async()=>{
    submit.disabled=true;
    try {
      await api('/api/fleet-sales',{method:'POST',body:JSON.stringify({kind,id,plate,soldOn:today})});
    } catch (e) { message.textContent=e.message; submit.disabled=false; return; }
    closeModal();
    await reload();
    openFleetDirectory('sold');
  };
}

function openFleetDirectory(tab = 'trucks', initialFilter = '') {
  if (!can('planner:read')) return;
  const editable = can('fleet:write') && viewAllowed('resource') && !state.data.user.guest;
  const vehicles = state.data.vehicles.filter(v => tab !== 'pairs' || v.trailer_plate);
  const back = () => openFleetDirectory(tab);
  const tabs = { trucks: 'Тягачи', trailers: 'Прицепы', pairs: 'Сцепки', history: 'История перецепок', sold: 'Архив проданных ТС' };
  const nav = `<div class="salesfilter" style="margin-bottom:10px">
    ${Object.entries(tabs).map(([id,title]) => `<button class="button small ${id === tab ? '' : 'ghost'}" data-directory="${id}">${title}</button>`).join('')}
    ${state.data.user.canAnnulVehicle ? '<a class="button ghost small" href="/fleet-inventory.html">Инвентаризация ТС</a>' : ''}
    ${editable ? '' : '<span class="muted">Только просмотр</span>'}</div>`;
  function bindTabs() {
    byId('modalRoot').querySelectorAll('[data-directory]').forEach(button => {
      button.onclick = () => openFleetDirectory(button.dataset.directory);
    });
  }
  if (tab === 'trailers' || tab === 'history' || tab === 'sold') {
    showModal(`<h2>Справочник ТС</h2>${nav}
      <input id="directoryFilter" placeholder="Поиск по номеру или состоянию">
      <div id="directoryRows" style="overflow:auto;max-height:60vh">Загрузка…</div>
      <div class="modal-actions"><button class="button ghost" data-close>Закрыть</button></div>`, 'wide');
    bindTabs();
    const target = byId('directoryRows'), input = byId('directoryFilter');
    input.value=initialFilter;
    const history = tab === 'history';
    const sold = tab === 'sold';
    api(sold ? '/api/fleet-sales' : history ? '/api/trailer-timeline' : '/api/trailers-registry').then(data => {
      if (!target.isConnected) return;
      const headers = sold ? ['Номер','Вид','Модель','Статус','Вывод','Продажа'] : history ? ['Начало, МСК', 'Тягач', 'Прицеп', 'Состояние'] : ['Прицеп', 'Модель', 'Тип', 'Тягач', 'Состояние'];
      const fmt = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'medium' });
      const date = day => day?.split('-').reverse().join('.');
      const rows = sold ? data.items.map(item => [item.plate,item.kind==='truck'?'Тягач':'Прицеп',
        item.model,'Продан',date(item.out_since),date(item.sold_on)]) : history ? Object.entries(data.lanes).flatMap(([plate,lane]) =>
        lane.filter(e => e.from && !e.observed).map(e => ({ ...e, plate })))
        .sort((a,b) => Date.parse(b.from) - Date.parse(a.from))
        .map(e => [fmt.format(new Date(e.from)), e.plate, e.trailer || 'Без прицепа',
          e.planned ? 'План' : e.uncertain ? 'Требует сверки' : 'Факт'])
        : data.trailers.map(t => [t.plate, t.model, t.type_name, t.holder_plate,
          t.problem || (t.out_since ? 'Выведен' : t.holder_plate ? 'Закреплён' : 'Свободен')]);
      const norm = value => value.toLowerCase().replace(/\s/g, '');
      const render = () => {
        const matches = rows.filter(row => norm(row.join(' ')).includes(norm(input.value)));
        const action = row => {
          if (sold) {
            const item=data.items[rows.indexOf(row)];
            return item.kind==='truck' ? `<button class="button ghost small" data-passport="${escapeHtml(item.id)}">Паспорт и история</button>`
              : `<button class="button ghost small" data-trailer-history="${escapeHtml(item.plate)}">История перецепок</button>`;
          }
          return editable && !history ? `<button class="button ghost small" data-sell-trailer="${rows.indexOf(row)}">Оформить продажу</button>` : '';
        };
        target.innerHTML = `<table class="rtable"><thead><tr>${headers.map(h => `<th>${h}</th>`).join('')}<th></th></tr></thead>
          <tbody>${matches.map(row => `<tr>${row.map(x => `<td>${escapeHtml(x || '—')}</td>`).join('')}<td>${action(row)}</td></tr>`).join('')}</tbody></table>
          ${matches.length ? '' : '<p class="muted">Записей нет</p>'}`;
      };
      target.onclick = event => {
        const {sellTrailer,passport,trailerHistory}=event.target.dataset;
        if (trailerHistory) openFleetDirectory('history',trailerHistory);
        if (sellTrailer!==undefined) confirmFleetSale('trailer',data.trailers[Number(sellTrailer)],back);
        if (passport) openVehicleCard(passport,{showModal,closeModal,can:()=>false});
      };
      input.oninput = render;
      render();
    }).catch(() => { target.textContent = 'Не удалось загрузить данные. Повторите выбор вкладки.'; });
    return;
  }
  const statusLabel = { work: 'В работе', repair: 'В ремонте', no_driver: 'Без водителя', out: 'Выведен' };
  const statusTone = { work: 'ok', repair: 'warn', no_driver: 'warn', out: '' };
  const query = (state.fleetQuery || '').toLowerCase();
  const filtered = vehicles.filter(vehicle => !query ||
    [vehicle.plate, vehicle.trailer_plate, vehicle.driver_name, vehicle.type_name]
      .some(value => String(value || '').toLowerCase().includes(query)));
  showModal(`<h2>Справочник ТС</h2>${nav}
    <div class="salesfilter" style="margin-bottom:8px">
      <input id="fleetSearch" placeholder="Поиск: тягач, прицеп, водитель, тип" value="${escapeHtml(state.fleetQuery || '')}" style="flex:1;min-width:180px">
      <span class="muted">${filtered.length} из ${vehicles.length}</span>
      ${editable ? '<button class="button small" id="fleetAdd">+ Сцепка</button>' : ''}
    </div>
    <div style="overflow:auto;max-height:60vh"><table class="rtable"><thead><tr>
      <th>Тягач</th><th>Прицеп</th><th>Тип</th><th>Водитель</th><th>Зона</th><th>Состояние</th><th></th>
    </tr></thead><tbody>${filtered.map(vehicle => `<tr>
      <td class="mono"><strong>${escapeHtml(vehicle.plate)}</strong></td>
      <td class="mono">${escapeHtml(vehicle.trailer_plate || '—')}${vehicle.fleet_warning ? `<small class="badge bad">${escapeHtml(vehicle.fleet_warning)}</small>` : ''}</td>
      <td>${escapeHtml(vehicle.type_name || '—')}</td>
      <td>${escapeHtml(vehicle.driver_name || '—')}</td>
      <td>${escapeHtml(vehicle.zone_name || '—')}</td>
      <td><span class="badge ${statusTone[vehicle.status] || 'warn'}">${statusLabel[vehicle.status] || vehicle.status}</span></td>
      <td class="num" style="white-space:nowrap">
        ${editable ? `<button class="button ghost small" data-fleet-edit="${vehicle.id}" title="Карточка ТС">✎</button>
        <button class="button ghost small" data-fleet-driver="${vehicle.id}" title="Замена водителя">Водитель</button>
        <button class="button ghost small" data-fleet-trailer="${vehicle.id}" title="Замена прицепа">Прицеп</button>
        <button class="button ghost small" data-fleet-plan="${vehicle.id}" title="Планировать диспозицию">План</button>
        <button class="button ghost small" data-sell-truck="${vehicle.id}">Оформить продажу</button>` : ''}
      </td></tr>`).join('') || '<tr><td colspan=7 class="muted">Ничего не найдено</td></tr>'}</tbody></table></div>
    <div class="modal-actions"><button type="button" class="button ghost" data-close>Закрыть</button></div>`, 'wide');
  bindTabs();
  const search = byId('fleetSearch');
  attachSearch(search, value => {
    if (!search.isConnected) return;
    state.fleetQuery = value;
    return back();
  });
  if (!editable) return;
  byId('fleetAdd').onclick = () => openVehicle(null, back);
  const byVehicle = id => vehicles.find(vehicle => vehicle.id === id);
  document.querySelectorAll('[data-sell-truck]').forEach(button =>
    button.onclick = () => confirmFleetSale('truck',byVehicle(button.dataset.sellTruck),back));
  document.querySelectorAll('[data-fleet-edit]').forEach(button =>
    button.onclick = () => openVehicle(byVehicle(button.dataset.fleetEdit), back));
  document.querySelectorAll('[data-fleet-driver]').forEach(button =>
    button.onclick = () => replaceVehicleField(byVehicle(button.dataset.fleetDriver), 'driverName', 'Замена водителя', back));
  document.querySelectorAll('[data-fleet-trailer]').forEach(button =>
    button.onclick = () => replaceVehicleField(byVehicle(button.dataset.fleetTrailer), 'trailerPlate', 'Замена прицепа', back));
  document.querySelectorAll('[data-fleet-plan]').forEach(button =>
    button.onclick = () => openDisposition(null, {
      vehicle_id: button.dataset.fleetPlan,
      starts_at: new Date().toISOString(),
      ends_at: new Date(Date.now() + 86_400_000).toISOString()
    }));
}

function openDisposition(item = null, prefill = null) {
  // Планирование ТС по диспозициям: «Резерв» — сцепка обещана под заказ
  // (уходит из потребности и подбора), остальные виды — недоступность.
  // «Резерв» временно убран из выбора (решение руководителя 20.08.2026):
  // существующие резервные интервалы дорабатывают свой срок, опция остаётся
  // только при редактировании такого интервала.
  const kinds = [
    ['repair', 'В ремонте'], ['no_driver', 'Без водителя'],
    ['shift', 'Пересменка'], ['out', 'Выведен'],
    // «Заезд на базу» (12.11): напоминалка, назначение НЕ блокирует.
    ['base_visit', '📸 Заезд на базу (не блокирует рейсы)'],
    ...(item?.kind === 'reserve' ? [['reserve', 'Резерв под заказ']] : [])
  ];
  const source = item || prefill;
  const start = source?.starts_at || new Date().toISOString();
  const end = source?.ends_at || new Date(Date.now() + 86_400_000).toISOString();
  showModal(`<form id="dispositionForm"><h2>${item ? 'Диспозиция ТС' : 'Новая диспозиция'}</h2>
    <label class="field">Сцепка<select name="vehicleId">${vehicleOptions(source?.vehicle_id)}</select></label>
    <label class="field">Вид<select name="kind">${kinds.map(([id, label]) =>
      `<option value="${id}" ${item?.kind === id ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
    <div class="form-grid">
      <label class="field">С<input name="startsAt" type="datetime-local" value="${isoInput(start)}" required></label>
      <label class="field">До<input name="endsAt" type="datetime-local" value="${isoInput(end)}" required></label>
    </div>
    <label class="field" id="repairPurposeField" style="display:none">Причина заезда
      <select name="purpose">
        ${['ТО', 'плановый ремонт', 'поломка на линии', 'ДТП', 'шины', 'документы', 'прочее']
          .map(reason => `<option ${item?.purpose === reason ? 'selected' : ''}>${reason}</option>`).join('')}
      </select></label>
    <label class="field" id="repairPlaceField" style="display:none">Место ремонта (сервис)
      <input name="repairPlace" list="repairPlaces" autocomplete="off"
        placeholder="адрес из справочника — посчитается ремонтный пробег"
        value="${escapeHtml(item?.address_id
          ? (state.data.reference.addresses || []).find(a => a.id === item.address_id)?.name || '' : '')}">
      <datalist id="repairPlaces">${(state.data.reference.addresses || [])
        .map(a => `<option value="${escapeHtml(a.name)}"></option>`).join('')}</datalist>
    </label>
    <label class="field">Комментарий<input name="note" value="${escapeHtml(item?.note || '')}"></label>
    <p class="muted" id="dispShiftHint" style="display:none;margin:4px 0 0"></p>
    <div class="modal-actions">
      ${item && can('fleet:write') ? '<button type="button" class="button danger" id="deleteDisposition">Удалить</button>' : ''}
      <button type="button" class="button ghost" data-close>Отмена</button>
      <button class="button">Сохранить</button>
    </div></form>`);
  // Поле сервиса видно только для «В ремонте».
  const dispositionForm = byId('dispositionForm');
  const toggleRepairPlace = () => {
    const isRepair = dispositionForm.elements.kind.value === 'repair';
    byId('repairPlaceField').style.display = isRepair ? '' : 'none';
    byId('repairPurposeField').style.display = isRepair ? '' : 'none';
  };
  dispositionForm.elements.kind.addEventListener('change', toggleRepairPlace);
  toggleRepairPlace();
  // Мягкий рубеж пересменки: подсказка пиковых и свободных дней сетки —
  // чтобы пересменки не ставились на дни, где парк нужен сетке целиком.
  const toggleShiftHint = async () => {
    const hint = byId('dispShiftHint');
    if (dispositionForm.elements.kind.value !== 'shift') { hint.style.display = 'none'; return; }
    try {
      const dp = await api(`/api/delivery-plan?month=${new Date().toISOString().slice(0, 7)}`);
      const byWd = Array.from({ length: 7 }, () => 0);
      for (const slot of dp.slots) byWd[slot.weekday] += slot.per_day * ((slot.transit_hours || 24) + 8) / 24;
      const WDL = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
      const order = byWd.map((need, wd) => ({ wd, need: Math.round(need) })).sort((a, b) => b.need - a.need);
      // Допуск логистов (13.11): точное время пересменки открывает им
      // назначение рейсов вокруг неё в пределах допуска из Настроек.
      const tolRaw = state.data.settings?.calculation?.shiftAssignToleranceH;
      const tolH = tolRaw === '' || tolRaw == null ? 24 : Number(tolRaw) || 0;
      hint.innerHTML = `⚖ Пики сетки: <b>${order.slice(0, 2).map(item => `${WDL[item.wd]} (${item.need})`).join(', ')}</b>
        · свободнее: ${order.slice(-2).reverse().map(item => `${WDL[item.wd]} (${item.need})`).join(', ')}
        — пересменку лучше ставить на свободные дни.${tolH > 0
          ? `<br>⏱ Укажите точное время в полях «С»/«До»: логисты смогут назначать рейсы
        с допуском ±${tolH} ч вокруг пересменки без причины — чем точнее время, тем шире им коридор.` : ''}`;
      hint.style.display = '';
    } catch { hint.style.display = 'none'; }
  };
  dispositionForm.elements.kind.addEventListener('change', toggleShiftHint);
  toggleShiftHint();
  byId('dispositionForm').onsubmit = async event => {
    event.preventDefault();
    const values = formValues(event.currentTarget);
    // Текст сервиса → адрес справочника (точное имя/начало/подстрока).
    const repairAddress = values.kind === 'repair' && values.repairPlace
      ? (state.data.reference.addresses || []).find(a =>
          a.name.toLowerCase() === values.repairPlace.trim().toLowerCase())
        || (state.data.reference.addresses || []).find(a =>
          a.name.toLowerCase().startsWith(values.repairPlace.trim().toLowerCase()))
      : null;
    values.addressId = repairAddress?.id || null;
    delete values.repairPlace;
    try {
      await api(item ? `/api/dispositions/${item.id}` : '/api/dispositions', {
        method: item ? 'PATCH' : 'POST',
        body: JSON.stringify(values)
      });
      closeModal(); toast('Интервал сохранен'); await reload();
    } catch (error) { toast(error.message, 'error'); }
  };
  if (item && can('fleet:write')) byId('deleteDisposition').onclick = async () => {
    try {
      await api(`/api/dispositions/${item.id}`, { method: 'DELETE' });
      closeModal(); toast('Интервал удален'); await reload();
    } catch (error) { toast(error.message, 'error'); }
  };
}

async function showCustomers() {
  try {
    const { items } = await api('/api/customers');
    const canAdd = can('orders:write');
    showModal(`<h2>Справочник заказчиков</h2><p class="muted">${items.length} записей из БД ·
        новый клиент прикрепляется к геозонам основного направления</p>
      ${canAdd ? `<form id="newCustomerForm" class="salesfilter" style="margin-bottom:10px;flex-wrap:wrap">
        <input name="name" placeholder="Название клиента" required style="flex:1;min-width:170px">
        <select name="fromZoneId" title="Геозона погрузки (прикрепление)">${zoneOptions()}</select>
        <span class="muted">→</span>
        <select name="toZoneId" title="Геозона выгрузки">${zoneOptions()}</select>
        <input name="averageRateVat" type="number" min="0" placeholder="ставка, ₽" style="width:110px">
        <button class="button small">+ Клиент</button>
      </form>` : ''}
      <div class="table-wrap"><table><thead><tr><th>Заказчик</th><th>Маршрут</th><th>Рейсов</th><th>Средняя ставка</th></tr></thead>
      <tbody>${items.map(item => `<tr><td>${escapeHtml(item.name)}</td><td>${escapeHtml(item.from_name || '—')} → ${escapeHtml(item.to_name || '—')}</td>
      <td>${item.trip_count}</td><td>${money(item.average_rate_vat)}</td></tr>`).join('')}</tbody></table></div>
      <div class="modal-actions"><button class="button ghost" data-close>Закрыть</button></div>`, 'wide');
    const form = byId('newCustomerForm');
    if (form) form.onsubmit = async event => {
      event.preventDefault();
      try {
        await api('/api/customers', {
          method: 'POST', body: JSON.stringify(formValues(event.currentTarget))
        });
        toast('Клиент добавлен и прикреплён к геозоне');
        state.customersDirectory = null;
        showCustomers();
      } catch (error) { toast(error.message, 'error'); }
    };
  } catch (error) { toast(error.message, 'error'); }
}

// Справочник адресов из 1С: пункты погрузки/выгрузки с геозоной, координатами
// и плановым расстоянием от базы (Пенза). Выбор адреса в заявке даёт
// плановый километраж маршрута — он уходит в рейс и экономику.
function openAddressBook(query = '', region = '') {
  const items = state.data.reference.addresses || [];
  const needle = query.trim().toLowerCase();
  const regions = [...new Set(items.map(item => item.region).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'ru'));
  const filtered = items.filter(item =>
    (!region || item.region === region) &&
    (!needle || `${item.name} ${item.address} ${item.region || ''} ${item.zone_name || ''}`
      .toLowerCase().includes(needle)));
  const shown = filtered.slice(0, 80);
  const canAdd = can('orders:write');
  showModal(`<h2>Справочник адресов</h2>
    <p class="muted">${items.length} пунктов · геозона и плановое расстояние от базы (Пенза) ·
      выбор адреса в заявке даёт плановый километраж маршрута</p>
    <div class="salesfilter" style="margin-bottom:8px">
      <input id="addressSearch" class="block-search" placeholder="Поиск: пункт, адрес, субъект, геозона"
        value="${escapeHtml(query)}" style="flex:1">
      <select id="addressRegion" title="Фильтр по субъекту РФ">
        <option value="">Все субъекты</option>
        ${regions.map(item =>
          `<option value="${escapeHtml(item)}" ${region === item ? 'selected' : ''}>${escapeHtml(item)}</option>`).join('')}
      </select>
      ${canAdd ? `<button type="button" class="button ghost small" id="addrZoneAudit"
        title="Найти пункты, где зона противоречит субъекту/городу в имени">⚠ Ревизия зон</button>` : ''}
    </div>
    <div id="addrAuditBox"></div>
    ${canAdd ? `<form id="newAddressForm" class="salesfilter" style="margin-bottom:6px;flex-wrap:wrap">
      <input name="name" placeholder="Наименование пункта" required style="flex:1;min-width:170px">
      <input name="address" placeholder="Полный адрес" style="flex:2;min-width:220px">
      <button type="button" class="button ghost small" id="geoLookup"
        title="Найти адрес и координаты в OpenStreetMap">🌍 Найти</button>
      <input name="region" placeholder="Субъект (обл/респ)" style="width:150px">
      <select name="zoneId" title="Геозона: пусто — определится по имени пункта (алиасы городов)">
        <option value="">— зона: авто —</option>${zoneOptions()}</select>
      <input name="latitude" placeholder="широта" style="width:90px">
      <input name="longitude" placeholder="долгота" style="width:90px">
      <button class="button small">+ Адрес</button>
    </form>
    <div id="geoResults" class="list" style="margin-bottom:8px"></div>` : ''}
    <div class="table-wrap" style="max-height:50vh;overflow:auto"><table>
      <thead><tr><th>Пункт</th><th>Субъект</th><th>Геозона</th><th class="num">От базы, км</th><th>Адрес</th><th></th></tr></thead>
      <tbody>${shown.map(item => `<tr>
        <td><b>${escapeHtml(item.name)}</b>${item.external_code ? `<br><small class="muted mono">${escapeHtml(item.external_code)}</small>` : ''}</td>
        <td>${escapeHtml(item.region || '—')}</td>
        <td>${escapeHtml(item.zone_name || '—')}</td>
        <td class="num">${item.base_distance_km ? Math.round(item.base_distance_km) : '—'}</td>
        <td><small class="muted">${escapeHtml(item.address || '')}</small></td>
        <td style="white-space:nowrap">${canAdd ? `
          <button type="button" class="button ghost small" data-addr-edit="${item.id}" title="Редактировать пункт">✏</button>
          <button type="button" class="button ghost small" data-addr-del="${item.id}" title="Удалить пункт (только не используемый заявками)">🗑</button>` : ''}</td></tr>`).join('')}</tbody>
    </table></div>
    ${filtered.length > shown.length
      ? `<p class="muted">Показано ${shown.length} из ${filtered.length} — уточните поиск.</p>` : ''}
    <div class="modal-actions"><button class="button ghost" data-close>Закрыть</button></div>`, 'wide');
  attachSearch(byId('addressSearch'), value => openAddressBook(value, region));
  byId('addressRegion').onchange = event => openAddressBook(query, event.currentTarget.value);
  // Геокодинг из OSM: варианты списком, клик заполняет адрес и координаты.
  byId('geoLookup')?.addEventListener('click', async () => {
    const form = byId('newAddressForm');
    // Ищем по полю «адрес»; если оно пусто — по наименованию (без склейки:
    // произвольные названия складов ломают поиск по карте).
    const queryText = (form.elements.address.value || form.elements.name.value).trim();
    if (queryText.length < 3) return toast('Введите наименование или адрес для поиска', 'error');
    byId('geoResults').innerHTML = '<p class="muted">Ищем в OpenStreetMap…</p>';
    try {
      const { items } = await api(`/api/geocode?q=${encodeURIComponent(queryText)}`);
      byId('geoResults').innerHTML = items.length ? items.map((item, index) =>
        `<button type="button" class="list-item sugtruck" data-geo="${index}">
          <span style="flex:1;min-width:0"><small>${escapeHtml(item.name)}</small>
          <small class="muted" style="display:block">${item.latitude.toFixed(5)}, ${item.longitude.toFixed(5)}${item.region ? ` · ${escapeHtml(item.region)}` : ''}</small></span>
        </button>`).join('')
        : '<p class="muted">Ничего не найдено — уточните запрос.</p>';
      byId('geoResults').querySelectorAll('[data-geo]').forEach(button =>
        button.addEventListener('click', () => {
          const item = items[Number(button.dataset.geo)];
          form.elements.address.value = item.name;
          form.elements.latitude.value = item.latitude;
          form.elements.longitude.value = item.longitude;
          if (item.region && !form.elements.region.value) form.elements.region.value = item.region;
          byId('geoResults').innerHTML =
            '<p class="muted">✓ Координаты подставлены — проверьте геозону и нажмите «+ Адрес».</p>';
        }));
    } catch (error) {
      byId('geoResults').innerHTML = `<p class="danger">${escapeHtml(error.message)}</p>`;
    }
  });
  const form = byId('newAddressForm');
  if (form) form.onsubmit = async event => {
    event.preventDefault();
    try {
      await api('/api/addresses', {
        method: 'POST', body: JSON.stringify(formValues(event.currentTarget))
      });
      toast('Адрес добавлен в справочник');
      await reload();
      openAddressBook(query, region);
    } catch (error) { toast(error.message, 'error'); }
  };
  // Ручное редактирование и удаление пункта.
  document.querySelectorAll('[data-addr-edit]').forEach(button =>
    button.addEventListener('click', () => {
      const item = items.find(address => address.id === button.dataset.addrEdit);
      if (item) editAddressDialog(item, query, region);
    }));
  document.querySelectorAll('[data-addr-del]').forEach(button =>
    button.addEventListener('click', async () => {
      const item = items.find(address => address.id === button.dataset.addrDel);
      if (!item || !confirm(`Удалить пункт «${item.name}» из справочника?`)) return;
      try {
        await api(`/api/addresses/${item.id}`, { method: 'DELETE' });
        toast('Пункт удалён');
        await reload();
        openAddressBook(query, region);
      } catch (error) { toast(error.message, 'error'); }
    }));
  // Ревизия зон: пункты, где зона противоречит субъекту/городу в имени.
  // «Исправить» меняет зону пункта и пересчитывает активные заявки по нему.
  byId('addrZoneAudit')?.addEventListener('click', async () => {
    const box = byId('addrAuditBox');
    box.innerHTML = '<p class="muted">⏳ Проверяю справочник…</p>';
    try {
      const { items } = await api('/api/addresses/audit');
      if (!items.length) { box.innerHTML = '<p class="muted">✓ Противоречий зон не найдено.</p>'; return; }
      const fixOne = async item => {
        const result = await api(`/api/addresses/${item.id}`, {
          method: 'PATCH', body: JSON.stringify({ zoneId: item.shouldBeId }) });
        return result.ordersTouched || 0;
      };
      box.innerHTML = `<div class="scolh">Зона противоречит имени пункта <span>${items.length}</span>
          <button type="button" class="button small" id="addrFixAll">Исправить все</button>
          <small class="muted" style="font-weight:400">· «исправить» также пересчитает активные заявки по пункту</small></div>
        <div class="list" style="max-height:30vh;overflow:auto">${items.map((item, index) => `
          <div class="list-item" data-audit-row="${index}">
            <span style="flex:1;min-width:0">${escapeHtml(item.name.slice(0, 60))}
              <small class="muted" style="display:block">в справочнике: «${escapeHtml(item.zone || '—')}» ·
                ревизия предлагает: <b>«${escapeHtml(item.shouldBe)}»</b>
                (по: ${escapeHtml(item.via)}) · заявок: ${item.used}</small></span>
            <button type="button" class="button ghost small" data-audit-fix="${index}">Исправить</button>
          </div>`).join('')}</div>`;
      box.querySelectorAll('[data-audit-fix]').forEach(button =>
        button.addEventListener('click', async () => {
          button.disabled = true;
          try {
            const touched = await fixOne(items[Number(button.dataset.auditFix)]);
            button.closest('[data-audit-row]').style.opacity = 0.45;
            button.textContent = `✓${touched ? ` +${touched} заяв.` : ''}`;
            await reload();
          } catch (error) { button.disabled = false; toast(error.message, 'error'); }
        }));
      byId('addrFixAll').onclick = async event => {
        event.target.disabled = true;
        let done = 0;
        let touched = 0;
        for (const item of items) {
          try { touched += await fixOne(item); done += 1; }
          catch (error) { toast(`${item.name.slice(0, 30)}: ${error.message}`, 'error'); }
        }
        toast(`Исправлено пунктов: ${done}, пересчитано заявок: ${touched}`);
        await reload();
        openAddressBook(query, region);
      };
    } catch (error) {
      box.innerHTML = `<p class="danger">${escapeHtml(error.message)}</p>`;
    }
  });
}

// «🤖» — токены AI-агента (PAT): сотрудник выдаёт Bearer pln_… для Cursor
// и внешних агентов; права = его роли. Секрет показывается один раз.
function setupAgentTokensButton() {
  if (state.data.user?.guest || byId('agentTokToggle')) return;
  const chatSound = document.querySelector('.chat-panel .chat-sound');
  const host = chatSound || document.querySelector('.toolbar-end') || document.querySelector('.profile');
  if (!host) return;
  const toggle = document.createElement('button');
  toggle.id = 'agentTokToggle';
  toggle.className = 'button ghost small';
  toggle.title = 'Токен AI-агента (API от вашего имени)';
  toggle.textContent = '🤖';
  if (chatSound) chatSound.prepend(toggle);
  else host.prepend(toggle);
  const renderList = async () => {
    const { items, canCreateReadOnly } = await api('/api/me/agent-tokens');
    const scopeLabel = item => item.scopes?.includes('agent:suggest')
      ? 'Чтение и рекомендации' : 'Только чтение';
    const rows = items.length
      ? `<div class="table-wrap"><table><thead><tr>
          <th>Имя</th><th>Prefix</th><th>Срок</th><th>Использован</th><th></th></tr></thead>
          <tbody>${items.map(item => `<tr>
            <td>${escapeHtml(item.name)}${item.active ? '' : ' <small class="muted">отозван</small>'}
              <br><small class="muted">${scopeLabel(item)}</small></td>
            <td><code>${escapeHtml(item.prefix)}</code></td>
            <td>${item.expiresAt ? escapeHtml(formatDateTime(item.expiresAt)) : '—'}</td>
            <td>${item.lastUsedAt ? escapeHtml(formatDateTime(item.lastUsedAt)) : 'ещё нет'}</td>
            <td>${item.active
              ? `<button type="button" class="button ghost small danger" data-revoke="${escapeHtml(item.id)}">Отозвать</button>`
              : ''}</td>
          </tr>`).join('')}</tbody></table></div>`
      : '<p class="muted">Активных токенов нет — создайте для Cursor или другого агента.</p>';
    showModal(`<h2>🤖 Подключить агента</h2>
      <p class="muted">Токен действует <b>от вашего имени</b>: агент видит те же данные.
        Для отчётов оставьте <b>«Только чтение»</b>. Изменять рейсы нельзя.
        Секрет показывается <b>один раз</b>.</p>
      ${rows}
      <form id="agentTokForm" class="fields" style="margin-top:12px">
        <label class="field">Имя агента<input name="name" placeholder="например: GPT отчёты" maxlength="80"></label>
        <label class="field">Срок, дней<input name="ttlDays" type="number" min="1" max="365" value="90"></label>
        ${canCreateReadOnly ? `<fieldset class="roles-set"><legend>Что разрешено агенту</legend>
          <label class="check"><input type="radio" name="mode" value="read" checked>
            Только чтение — данные без рекомендаций</label>
          <label class="check"><input type="radio" name="mode" value="suggest">
            Чтение и рекомендации</label>
        </fieldset>` : `<p class="muted">Будет выпущен токен с чтением и рекомендациями.</p>`}
        <div class="modal-actions">
          <button type="button" class="button ghost" data-close>Закрыть</button>
          <button class="button">Выпустить токен</button>
        </div>
      </form>`);
    byId('agentTokForm').onsubmit = async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const submit = form.querySelector('button[type="submit"], button:not([type])');
      if (submit.disabled) return;
      submit.disabled = true;
      try {
        const readOnly = canCreateReadOnly && form.elements.mode?.value !== 'suggest';
        const result = await api('/api/me/agent-tokens', {
          method: 'POST',
          body: JSON.stringify({
            name: form.elements.name.value.trim() || 'AI-агент',
            ttlDays: Number(form.elements.ttlDays.value) || 90,
            scopes: readOnly ? ['agent:read'] : ['agent:read', 'agent:suggest']
          })
        });
        showModal(`<h2>🤖 Токен создан</h2>
          <p><b>${scopeLabel(result.item)}</b></p>
          <p class="muted">Скопируйте сейчас — повторно секрет не показать. Агенту передайте токен, не пароль.</p>
          <p><code style="user-select:all;word-break:break-all;display:block;padding:8px;background:var(--surface-2,#f4f4f4);border-radius:6px">${escapeHtml(result.token)}</code></p>
          <p class="muted">Проверка: <code>GET /api/agent/v1/whoami</code> с заголовком <code>Authorization: Bearer …</code></p>
          <div class="modal-actions">
            <button type="button" class="button ghost" id="agentTokBack">К списку</button>
            <button type="button" class="button" data-close>Готово</button>
          </div>`);
        byId('agentTokBack').onclick = () => { renderList().catch(error => toast(error.message, 'error')); };
      } catch (error) { submit.disabled = false; toast(error.message, 'error'); }
    };
    document.querySelectorAll('[data-revoke]').forEach(button => {
      button.onclick = async () => {
        if (!confirm('Отозвать токен? Агент сразу потеряет доступ.')) return;
        try {
          await api(`/api/me/agent-tokens/${button.dataset.revoke}`, { method: 'DELETE' });
          toast('Токен отозван');
          await renderList();
        } catch (error) { toast(error.message, 'error'); }
      };
    });
  };
  toggle.onclick = () => { renderList().catch(error => toast(error.message, 'error')); };
}

// «🔔» — Telegram-уведомления на телефон: привязка чата по коду и режим
// (только аварии / все уведомления). Кнопка видна, если админ настроил бота.
function setupTelegramButton() {
  if (!state.data.settings.telegram?.enabled || byId('tgToggle')) return;
  // Кнопка живёт в шапке чата, рядом с настройками звука (чистка шапки
  // 12.11): Телеграм настраивают один раз — место в тулбаре не окупала.
  const chatSound = document.querySelector('.chat-panel .chat-sound');
  if (!chatSound) return;
  const toggle = document.createElement('button');
  toggle.id = 'tgToggle';
  toggle.className = 'button ghost small';
  toggle.title = 'Уведомления планера в Telegram на телефон';
  toggle.textContent = '📲';
  chatSound.prepend(toggle);
  toggle.onclick = async () => {
    const user = state.data.user;
    if (user.telegramLinked) {
      showModal(`<h2>🔔 Telegram привязан</h2>
        <p class="muted">Уведомления приходят на ваш телефон. Режим:</p>
        <label class="check"><input type="radio" name="tgMode" value="critical"
          ${user.telegramMode !== 'all' ? 'checked' : ''}> Только аварии
          (🚨 простои, ⚖ узкие дни, невыход в окно)</label>
        <label class="check"><input type="radio" name="tgMode" value="all"
          ${user.telegramMode === 'all' ? 'checked' : ''}> Все уведомления моей роли и общие рассылки</label>
        <div class="modal-actions">
          <button type="button" class="button danger ghost" id="tgUnlink">Отвязать</button>
          <button type="button" class="button ghost" data-close>Закрыть</button>
          <button type="button" class="button" id="tgSaveMode">Сохранить</button>
        </div>`);
      byId('tgSaveMode').onclick = async () => {
        const mode = document.querySelector('[name="tgMode"]:checked')?.value || 'critical';
        try {
          await api('/api/telegram/mode', { method: 'POST', body: JSON.stringify({ mode }) });
          user.telegramMode = mode;
          toast('Режим сохранён');
          closeModal();
        } catch (error) { toast(error.message, 'error'); }
      };
      byId('tgUnlink').onclick = async () => {
        try {
          await api('/api/telegram/mode', { method: 'POST', body: JSON.stringify({ mode: 'off' }) });
          user.telegramLinked = false;
          toast('Telegram отвязан');
          closeModal();
        } catch (error) { toast(error.message, 'error'); }
      };
      return;
    }
    try {
      const { code, botName } = await api('/api/telegram/link', { method: 'POST' });
      showModal(`<h2>🔔 Привязать Telegram</h2>
        <p class="muted">Уведомления планера будут приходить в мессенджер на телефон.</p>
        <ol style="line-height:1.9;margin:0 0 8px 18px">
          <li>Откройте бота: ${botName
            ? `<a href="https://t.me/${escapeHtml(botName)}?start=${code}" target="_blank" rel="noopener"><b>@${escapeHtml(botName)}</b></a>
              (по ссылке код подставится сам — просто нажмите «Start»)`
            : 'найдите бота планера в Telegram (имя — у администратора)'}</li>
          <li>Или отправьте боту вручную: <code style="user-select:all">/start ${code}</code></li>
          <li>Бот ответит «Привязано» — готово. Код действует 15 минут.</li>
        </ol>
        <p class="muted">По умолчанию приходят только аварии; режим меняется здесь же после привязки.</p>
        <div class="modal-actions"><button type="button" class="button ghost" data-close>Закрыть</button></div>`);
    } catch (error) { toast(error.message, 'error'); }
  };
}

// Редактирование пункта справочника: имя, адрес, субъект, зона, координаты
// (с поиском в OSM). Смена зоны пересчитает активные заявки по пункту.
function editAddressDialog(item, query, region) {
  showModal(`<form id="editAddressForm">
    <h2>✏ ${escapeHtml(item.name.slice(0, 50))}</h2>
    <label class="field">Наименование пункта
      <input name="name" value="${escapeHtml(item.name)}" required></label>
    <label class="field">Полный адрес
      <input name="address" value="${escapeHtml(item.address || '')}"></label>
    <div class="form-grid">
      <label class="field">Субъект (обл/респ)
        <input name="region" value="${escapeHtml(item.region || '')}"></label>
      <label class="field">Геозона<select name="zoneId">${zoneOptions(item.zone_id)}</select></label>
    </div>
    <div class="form-grid">
      <label class="field">Широта<input name="latitude" value="${item.latitude ?? ''}" inputmode="decimal"></label>
      <label class="field">Долгота<input name="longitude" value="${item.longitude ?? ''}" inputmode="decimal"></label>
    </div>
    <div id="editGeoResults" class="list"></div>
    <div class="modal-actions">
      <button type="button" class="button ghost" id="editGeoLookup" title="Найти координаты в OpenStreetMap">🌍 Найти</button>
      <button type="button" class="button ghost" id="editAddrBack">← К справочнику</button>
      <button class="button">Сохранить</button>
    </div>
  </form>`);
  const form = byId('editAddressForm');
  byId('editAddrBack').onclick = () => openAddressBook(query, region);
  byId('editGeoLookup').onclick = async () => {
    const text = (form.elements.address.value || form.elements.name.value).trim();
    if (text.length < 3) { toast('Введите наименование или адрес', 'error'); return; }
    byId('editGeoResults').innerHTML = '<p class="muted">Ищем в OpenStreetMap…</p>';
    try {
      const { items: hits } = await api(`/api/geocode?q=${encodeURIComponent(text)}`);
      byId('editGeoResults').innerHTML = hits.length ? hits.map((hit, index) =>
        `<button type="button" class="list-item sugtruck" data-edit-geo="${index}">
          <small>${escapeHtml(hit.name)}</small></button>`).join('')
        : '<p class="muted">Не найдено — уточните запрос.</p>';
      byId('editGeoResults').querySelectorAll('[data-edit-geo]').forEach(button =>
        button.addEventListener('click', () => {
          const hit = hits[Number(button.dataset.editGeo)];
          form.elements.latitude.value = hit.latitude;
          form.elements.longitude.value = hit.longitude;
          if (hit.region && !form.elements.region.value) form.elements.region.value = hit.region;
          byId('editGeoResults').innerHTML = '<p class="muted">✓ Координаты подставлены.</p>';
        }));
    } catch (error) {
      byId('editGeoResults').innerHTML = `<p class="danger">${escapeHtml(error.message)}</p>`;
    }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    try {
      const result = await api(`/api/addresses/${item.id}`, {
        method: 'PATCH', body: JSON.stringify(formValues(form))
      });
      toast(`Пункт обновлён${result.ordersTouched ? ` · пересчитано заявок: ${result.ordersTouched}` : ''}`);
      await reload();
      openAddressBook(query, region);
    } catch (error) { toast(error.message, 'error'); }
  };
}

// Аналитика выбранного дня: рейсы (выходят / в работе / прибывают),
// состояние парка на полдень, выручка дня и конфликты. Открывается кнопкой
// «Сегодня», выбором даты в тулбаре и кликом по дню в шапке Ганта.
function showDayAnalytics(dayIso) {
  const data = state.data;
  state.selectedDay = dayIso;
  renderMain();
  renderLegend();
  const dayStart = Date.parse(`${dayIso}T00:00:00Z`);
  const dayEnd = dayStart + 86_400_000;
  const midpoint = dayStart + 43_200_000;
  const dayLabel = new Intl.DateTimeFormat('ru-RU',
    { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(dayStart));

  const trips = state.data.trips.filter(trip => trip.status !== 'rejected');
  const active = trips.filter(trip =>
    Date.parse(trip.starts_at) < dayEnd && Date.parse(trip.ends_at) > dayStart);
  const starting = active.filter(trip => Date.parse(trip.starts_at) >= dayStart);
  const ending = active.filter(trip => Date.parse(trip.ends_at) <= dayEnd);

  // Парк на полдень: рейс важнее диспозиции, резерв и простой различаются.
  const dispositionAt = {};
  (state.data.dispositions || [])
    .filter(item => Date.parse(item.starts_at) <= midpoint && midpoint < Date.parse(item.ends_at))
    .forEach(item => { dispositionAt[item.vehicle_id] = item.kind; });
  const busy = new Set(active.map(trip => trip.vehicle_id));
  const fleet = state.data.vehicles.filter(vehicle => vehicle.status === 'work');
  const counts = { work: 0, reserve: 0, repair: 0, no_driver: 0, shift: 0, out: 0, idle: 0 };
  fleet.forEach(vehicle => {
    if (busy.has(vehicle.id)) counts.work += 1;
    else if (dispositionAt[vehicle.id]) counts[dispositionAt[vehicle.id]] += 1;
    else counts.idle += 1;
  });

  // Выручка дня — по рейсам, завершающимся в этот день (б. НДС, наличные целиком).
  const calc = state.data.settings.calculation;
  const netOf = trip => trip.revenue_vat / (1 + (trip.cash ? 0
    : (calc.vat7Customers || [])
      .includes(String(trip.customer_name || '').toLowerCase().replace(/\s+/g, ' ').trim())
      || /(?<![\p{L}\p{N}])ИП(?![\p{L}\p{N}])/iu.test(trip.customer_name)
      ? Number(calc.individualEntrepreneurVatRate ?? 0.07) : Number(calc.vatRate ?? 0.22)));
  const dayNet = ending.reduce((sum, trip) => sum + netOf(trip), 0);

  // Конфликты дня: рейс пересекается с недоступностью сцепки (резерв — не конфликт).
  const conflicts = active.filter(trip => (state.data.dispositions || []).some(item =>
    item.kind !== 'reserve' && item.vehicle_id === trip.vehicle_id &&
    Date.parse(trip.starts_at) < Date.parse(item.ends_at) &&
    Date.parse(item.starts_at) < Date.parse(trip.ends_at) &&
    Date.parse(item.starts_at) < dayEnd && Date.parse(item.ends_at) > dayStart));

  const tripRow = (trip, note) => `<div class="skpi-row" data-day-trip="${trip.id}" title="Открыть карточку рейса">
    <span style="flex:1;min-width:0"><strong>${escapeHtml(routeLabel(trip))}</strong>
      · <span class="mono">${escapeHtml(trip.vehicle_plate || '')}</span>
      <small class="muted" style="display:block">${escapeHtml(trip.customer_name || 'без заказчика')} · ${note}</small></span>
    <b>${money(trip.revenue_vat)}</b></div>`;
  const listBlock = (title, rows, empty) => `<h3 style="margin:14px 0 6px;font-size:var(--fs-sm);color:var(--muted);text-transform:uppercase">${title}</h3>
    <div class="list">${rows || `<p class="muted">${empty}</p>`}</div>`;

  showModal(`<h2>Аналитика дня · ${dayLabel}</h2>
    <div class="summary-grid" style="grid-template-columns:repeat(4,1fr)">
      <div class="metric"><span>Рейсов в работе</span><strong>${active.length}</strong></div>
      <div class="metric"><span>Выходят на линию</span><strong>${starting.length}</strong></div>
      <div class="metric"><span>Прибывают / выгрузка</span><strong>${ending.length}</strong></div>
      <div class="metric"><span>Выручка дня б. НДС</span><strong>${money(dayNet)}</strong></div>
    </div>
    <p class="muted" style="margin:4px 0 0">Парк на этот день: в рейсе ${counts.work} ·
      резерв ${counts.reserve} · ремонт ${counts.repair} · без водителя ${counts.no_driver} ·
      пересменка ${counts.shift} · <b>простаивают ${counts.idle}</b>${conflicts.length
        ? ` · <span class="danger">конфликтов: ${conflicts.length}</span>` : ''}</p>
    ${listBlock(`Выходят на линию (${starting.length})`,
      starting.slice(0, 8).map(trip => tripRow(trip, `выход ${formatDateTime(trip.starts_at)}`)).join(''),
      'Выходов в этот день нет.')}
    ${listBlock(`Прибывают на выгрузку (${ending.length})`,
      ending.slice(0, 8).map(trip => tripRow(trip, `прибытие ${formatDateTime(trip.ends_at)}`)).join(''),
      'Прибытий в этот день нет.')}
    ${conflicts.length ? listBlock(`⚠ Конфликты (${conflicts.length})`,
      conflicts.slice(0, 5).map(trip => tripRow(trip, 'рейс пересекается с недоступностью сцепки')).join(''), '') : ''}
    <div class="modal-actions">
      <button type="button" class="button ghost" id="dayShowOnCanvas">Показать на канве</button>
      <button type="button" class="button ghost" data-close>Закрыть</button>
    </div>`, 'wide');
  document.querySelectorAll('[data-day-trip]').forEach(row =>
    row.addEventListener('click', () => {
      const trip = state.data.trips.find(item => item.id === row.dataset.dayTrip);
      if (trip) { closeModal(); openTrip(trip); }
    }));
  byId('dayShowOnCanvas').onclick = () => {
    closeModal();
    if (state.view !== 'gantt') { state.view = 'gantt'; renderViewTabs(); renderMain(); }
    const index = Math.floor((dayStart - state.month.getTime()) / 86_400_000);
    if (index < 0 || index >= monthDays(state.month)) {
      state.month = monthStart(new Date(dayStart));
      renderTimeline();
    }
    scrollToDay(Math.max(0, Math.floor((dayStart - state.month.getTime()) / 86_400_000) - 3));
  };
}

async function reload(prefetched = null) {
  if (!prefetched) byId('syncState').textContent = '● обновление…';
  state.data = prefetched || await api('/api/bootstrap');
  // Версия снимка с сервера: тихое автообновление сравнивает её лёгким
  // запросом и не качает 10 МБ, пока данные не менялись. Фолбэк для
  // сервера без rev — прежнее сравнение полного JSON.
  state.dataRev = state.data.rev || '';
  state.dataSnapshot = state.dataRev ? '' : JSON.stringify(state.data);
  byId('syncState').textContent = '● синхронно';
  setupUser();
  setupFilters();
  renderLegend();
  renderViewTabs();
  renderMain();
  trackUsage(`view:${state.view}`);
  refreshExceptions();
  // Темы вопросов и подписка на входящие звонки — после первой загрузки:
  // список тем приходит с сервера, чтобы форма и статистика не расходились.
  if (!state.callWatchStarted) {
    state.callWatchStarted = true;
    api('/api/driver-questions?open=1').then(payload => setTopics(payload.topics)).catch(() => {});
    watchIncomingCalls(callContext());
    // Подсказка дежурства (этап 3, 08.10): по графику сегодня смена —
    // тихий тост раз в сутки на рабочем месте.
    const shift = state.data.user?.todayShift;
    if (shift) {
      const today = new Date().toISOString().slice(0, 10);
      let shown = null;
      try { shown = localStorage.getItem('pl_shift_toast'); } catch { /* ок */ }
      if (shown !== today) {
        try { localStorage.setItem('pl_shift_toast', today); } catch { /* ок */ }
        toast(`📅 По графику сегодня ваша ${shift.kind === 'day' ? 'дневная' : 'ночная'} смена (${shift.hours})`);
      }
    }
  }
}

// ── Автообновление для всех вкладок ──
// Раз в 60 с данные перезагружаются и активная вкладка перерисовывается —
// действия коллег (заявки, назначения, отметки) видны без ручного обновления.
// Пауза: фоновая вкладка браузера, открытый модал или фокус в поле ввода —
// чтобы не сбивать заполняемые формы и открытые карточки.
let lastAutoRefresh = Date.now();
// Прокрутка и движение мыши по спискам = «сотрудник сейчас работает»:
// перерисовка ждёт, пока он не оторвётся. Объявление до autoRefreshTick —
// иначе первый тик поймал бы TDZ.
let lastUserActivity = 0;
const markActivity = () => { lastUserActivity = Date.now(); };
window.addEventListener('scroll', markActivity, { passive: true, capture: true });
window.addEventListener('wheel', markActivity, { passive: true });
window.addEventListener('touchmove', markActivity, { passive: true });
// Протяжка мышью (кисть, рисование интервалов, выделение) — святое:
// перерисовка посреди неё рвёт жест и роняет введённое (решение
// руководителя 18.09 «правки тихо пропадали»). Кнопка зажата — тик ждёт.
let mouseHeld = false;
window.addEventListener('mousedown', () => { mouseHeld = true; markActivity(); },
  { passive: true, capture: true });
window.addEventListener('mouseup', () => { mouseHeld = false; markActivity(); },
  { passive: true, capture: true });

async function autoRefreshTick(force = false) {
  if (!state.data) return;
  if (!force) {
    if (document.hidden) return;
    if (byId('modalRoot').innerHTML.trim()) return;
    if (mouseHeld) return;
    const tag = document.activeElement?.tagName;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) return;
    // Раскрытое меню «⋯ Инструменты» (и любой открытый дроп-details без
    // памяти) перерисовка захлопнула бы посреди выбора — тик ждёт.
    if (document.querySelector('details.tb-menu[open], details.tools[open]')) return;
  }
  // Не дёргаем экран, пока сотрудник читает: если он только что прокручивал
  // или водил мышью по списку, обновление ждёт следующего тика.
  if (!force && Date.now() - lastUserActivity < 8_000) return;
  // Лёгкая проверка версии: подавляющее большинство тиков заканчивается
  // здесь — ни снимка, ни перерисовки, экран не шелохнётся.
  const tickStarted = performance.now();
  if (state.dataRev) {
    try {
      const info = await api('/api/bootstrap/rev');
      // Самообновление вкладки (09.11): на сервере новая версия
      // интерфейса — вкладка тихо перезагружается в спокойный момент.
      // Иначе вкладки с кодом до диеты тика живут неделями и качают
      // полный снимок 21 МБ каждую минуту (замер Э0: 2,9 ГБ за полчаса).
      if (maybeSelfReload(info.assetVersion)) return;
      if (info.rev && info.rev === state.dataRev) { lastAutoRefresh = Date.now(); return; }
      // Э1 диеты тика (04.11): изменившееся доезжает дельтой (килобайты),
      // полный снимок 21 МБ — входам и плановому часовому рефрешу
      // (сходимость после пропущенных дельт и выпадения из окна истории).
      // Сотрудник занят (карточка, ввод, зажатая мышь) — полный снимок всё
      // равно не применится; раньше он качался и выбрасывался КАЖДУЮ минуту
      // (21,5 МБ и ~1,5 с сервера у всех — «подвисает», 11.11). Пока занят —
      // дельтой; плановый полный снимок — когда освободится.
      if (info.sync && state.data?.sync && (Date.now() - lastFullRefresh < 60 * 60_000 || userBusy())) {
        const applied = await applyDeltaTick(info, tickStarted);
        if (applied) { lastAutoRefresh = Date.now(); return; }
      }
    } catch {
      byId('syncState').textContent = '● нет связи — повторю через минуту';
      return;
    }
  }
  // Занят — полный снимок не качаем вовсе (следующий тик попробует снова).
  if (!force && state.dataRev && userBusy()) return;
  // Полный снимок прокрутки: страница и все прокручиваемые области.
  const viewScroll = captureViewScroll();
  let fresh;
  try { fresh = await api('/api/bootstrap'); } catch {
    byId('syncState').textContent = '● нет связи — повторю через минуту';
    return;
  }
  lastAutoRefresh = Date.now();
  // Снимок качается секунды: если за это время сотрудник начал печатать,
  // зажал мышь или открыл карточку — перерисовку не начинаем, данные
  // доедут следующим тиком (rev не обновлён — проверка это увидит).
  if (!force && (mouseHeld || byId('modalRoot').innerHTML.trim() ||
      ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName))) return;
  if (!state.dataRev && JSON.stringify(fresh) === state.dataSnapshot) return;
  // Поисковые поля и фильтры переживают перерисовку: значения и фокус
  // снимаются до reload и возвращаются после («в поисковом режиме всё
  // слетало» — жалоба 09.09). Восстановленное значение получает событие
  // input, чтобы фильтр списка применился заново.
  const keptInputs = [...document.querySelectorAll('input[id], select[id]')]
    .filter(el => el.value && el.type !== 'checkbox' && el.type !== 'radio')
    .map(el => ({ id: el.id, value: el.value,
      focused: document.activeElement === el, caret: el.selectionStart }));
  await reload(fresh);
  for (const kept of keptInputs) {
    const el = document.getElementById(kept.id);
    if (!el || el.value === kept.value) continue;
    if (el.value) continue; // поле уже заполнено новой разметкой — не трогаем
    el.value = kept.value;
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    if (kept.focused && typeof el.focus === 'function') {
      el.focus();
      if (Number.isFinite(kept.caret) && typeof el.setSelectionRange === 'function') {
        try { el.setSelectionRange(kept.caret, kept.caret); } catch { /* select */ }
      }
    }
  }
  // Восстанавливаем сразу: блоки, чья разметка не изменилась, вообще не
  // перерисовывались, остальным возвращаем позицию до кадра отрисовки.
  restoreViewScroll(viewScroll);
  lastFullRefresh = Date.now();
  sendPerfBeacon(tickStarted, 'full', 0);
}

// Слияние дельты с локальным списком по id: изменённые заменяются,
// новые добавляются, заявки с deleted_at выкидываются; порядок
// восстанавливается сортировкой — потребители рассчитывают на неё.
function mergeById(list, changed, sortKey, dropDeleted = false) {
  if (!changed.length) return list;
  const byId = new Map(list.map(item => [item.id, item]));
  for (const item of changed) {
    if (dropDeleted && item.deleted_at) byId.delete(item.id);
    else byId.set(item.id, item);
  }
  return [...byId.values()]
    .sort((a, b) => String(a[sortKey] || '').localeCompare(String(b[sortKey] || '')));
}

// Дельта-тик (Э1): сверив паспорт разделов, забирает только изменившееся.
// Мягкое обновление для таймеров экранов (Диспетчер раз в 60 с, Дашборд
// раз в 90 с): перерисовка на уже загруженных данных, без полного снимка.
// Раньше таймеры звали reload() — 21,5 МБ с каждой открытой вкладки
// диспетчера каждую минуту (главный источник подвисаний, найден 11.11 по
// журналу веб-сервера). Свежие рейсы и заявки привозит общий тик дельтой.
// Щит: пока человек занят или только что двигал мышью — экран не дёргаем,
// следующий тик таймера обновит.
function softReload() {
  if (!state.data) return reload();
  if (userBusy() || Date.now() - lastUserActivity < 8_000) return undefined;
  return reload(state.data);
}

// Щит ввода: карточка открыта, курсор в поле, мышь зажата.
function userBusy() {
  return Boolean(mouseHeld || byId('modalRoot')?.innerHTML.trim()
    || ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName));
}

// true — тик обслужен (или отложен щитом ввода до следующего), false —
// нужен полный снимок (слишком большая дельта или ошибка).
async function applyDeltaTick(info, tickStarted) {
  const sync = state.data.sync;
  const tripsChanged = info.sync.trips.at !== sync.trips.at || info.sync.trips.n !== sync.trips.n;
  const ordersChanged = info.sync.orders.at !== sync.orders.at || info.sync.orders.n !== sync.orders.n;
  const smallChanged = info.sync.small !== sync.small;
  if (!tripsChanged && !ordersChanged && !smallChanged) {
    state.dataRev = info.rev;
    state.data.rev = info.rev;
    state.data.sync = info.sync;
    return true;
  }
  let delta = null;
  let small = null;
  try {
    if (tripsChanged || ordersChanged) {
      delta = await api('/api/bootstrap/delta?' +
        (tripsChanged ? `tripsSince=${encodeURIComponent(sync.trips.at)}` : '') +
        (ordersChanged ? `&ordersSince=${encodeURIComponent(sync.orders.at)}` : ''));
      // Гигантская дельта (массовый пересчёт, долгий сон вкладки) —
      // дешевле и надёжнее забрать полный снимок.
      if (delta.trips.length + delta.orders.length > 1500) return false;
    }
    if (smallChanged) small = await api('/api/bootstrap?part=small');
  } catch { return false; }
  // Щит ввода, как у полного пути: сотрудник начал печатать, пока дельта
  // качалась — ничего не применяем, следующий тик повторит.
  if (mouseHeld || byId('modalRoot').innerHTML.trim() ||
      ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return true;
  const viewScroll = captureViewScroll();
  if (delta) {
    state.data.trips = mergeById(state.data.trips, delta.trips, 'starts_at');
    state.data.orders = mergeById(state.data.orders, delta.orders, 'window_from', true);
    state.data.sync = delta.sync;
    state.data.rev = delta.rev; // reload берёт dataRev отсюда
  }
  if (small) {
    for (const [key, value] of Object.entries(small)) {
      if (key === 'trips' || key === 'orders') continue;
      state.data[key] = value;
    }
  }
  if (small?.vehicles) {
    const trucks=new Map(small.vehicles.map(v=>[v.id,v]));
    for(const trip of state.data.trips){
      const v=trucks.get(trip.vehicle_id);
      if(v && ['plan','run'].includes(trip.status)){
        trip.trailer_plate=v.trailer_plate;
        trip.vehicle_type=v.type_name;
      }
    }
  }
  const renderStarted = performance.now();
  await reload(state.data);
  restoreViewScroll(viewScroll);
  sendPerfBeacon(tickStarted, 'delta', Math.round(performance.now() - renderStarted));
  return true;
}

// ⚙ Маячок скорости (Э0): раз в ~3 минуты клиент сообщает, сколько
// длился тик и сколько долгих задач заморозили вкладку — руководитель
// видит в самонастройке, у кого и где виснет.
let lastBeaconAt = 0;
let longTaskCount = 0;
try {
  new PerformanceObserver(list => { longTaskCount += list.getEntries().length; })
    .observe({ entryTypes: ['longtask'] });
} catch { /* браузер без longtask — маячок просто без этого счётчика */ }
function sendPerfBeacon(tickStarted, kind, renderMs = 0) {
  if (Date.now() - lastBeaconAt < 3 * 60_000) return;
  lastBeaconAt = Date.now();
  const tickMs = Math.round(performance.now() - tickStarted);
  api('/api/perf-beacon', { method: 'POST', body: JSON.stringify({
    view: `${state.view || ''}·${kind}`, tickMs, renderMs,
    longTasks: longTaskCount }) }).catch(() => { /* маячок не мешает работе */ });
  longTaskCount = 0;
}

// Тихое самообновление вкладки при новой версии интерфейса (09.11).
// Щиты: версия запоминается с первого тика; перезагрузка — только в
// простое (минута без действий, нет модалки и зажатой мыши) и не чаще
// раза в 10 минут (sessionStorage — защита от цикла, если ассеты
// почему-то не сменились).
let knownAssetVersion = '';
// Сколько вкладка должна простоять без действий, чтобы тихо обновиться
// на новую версию: настройка performance.selfReloadIdleMin (по умолчанию
// 10 минут — раньше была минута, и диспетчера обновляло посреди работы).
function selfReloadIdleMs() {
  const minutes = Number(state.data?.settings?.performance?.selfReloadIdleMin ?? 10);
  return (Number.isFinite(minutes) && minutes >= 0 ? minutes : 10) * 60_000;
}
function maybeSelfReload(assetVersion) {
  if (!assetVersion) return false;
  if (!knownAssetVersion) { knownAssetVersion = assetVersion; return false; }
  if (knownAssetVersion === assetVersion) return false;
  if (mouseHeld || byId('modalRoot').innerHTML.trim()
    || ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)
    || Date.now() - lastUserActivity < selfReloadIdleMs()) return false;
  let lastReload = 0;
  try { lastReload = Number(sessionStorage.getItem('pl_av_reload_at')) || 0; } catch { /* приват-режим */ }
  if (Date.now() - lastReload < 10 * 60_000) return false;
  try { sessionStorage.setItem('pl_av_reload_at', String(Date.now())); } catch { /* приват-режим */ }
  location.reload();
  return true;
}

let lastFullRefresh = Date.now();
setInterval(() => autoRefreshTick(), 60_000);
// Вернулись к вкладке после паузы — данные обновляются сразу, не дожидаясь тика.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && Date.now() - lastAutoRefresh > 60_000) autoRefreshTick();
});
// Ручной вызов для диагностики (консоль): window.plRefresh();
// window.plState — состояние для разбора (только чтение глазами).
window.plRefresh = () => autoRefreshTick(true);
window.plState = state;

byId('logout').onclick = logout;
// Названия экранов для выбора прав в наборе (Структура, 10.11).
window.plViewTitles = Object.fromEntries(MAIN_VIEWS.map(view => [view.id, view.title]));
// 🔑 Смена своего пароля (10.11): текущий + новый дважды; прочие сессии
// закрываются, эта остаётся.
byId('changePassword').onclick = () => {
  showModal(`<form id="pwdForm"><h2>🔑 Сменить пароль</h2>
    <label class="field">Текущий пароль <input name="current" type="password" autocomplete="current-password" required></label>
    <label class="field">Новый пароль <small class="muted">не короче 10 символов, буквы и цифры</small>
      <input name="next" type="password" autocomplete="new-password" minlength="10" required></label>
    <label class="field">Новый пароль ещё раз <input name="repeat" type="password" autocomplete="new-password" required></label>
    <div class="form-error" id="pwdError"></div>
    <div class="modal-actions"><button type="button" class="button ghost" data-close>Отмена</button>
      <button class="button primary">Сменить</button></div></form>`);
  byId('pwdForm').addEventListener('submit', async event => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    if (values.next !== values.repeat) { byId('pwdError').textContent = 'Новые пароли не совпадают'; return; }
    try {
      await api('/api/me/password', { method: 'POST', body: JSON.stringify({ current: values.current, next: values.next }) });
      closeModal();
      toast('Пароль изменён; другие открытые сессии закрыты');
    } catch (error) { byId('pwdError').textContent = error.message; }
  });
};
// Звонок водителя доступен любому сотруднику: вопрос может прилететь кому
// угодно, а ответ должен быть под рукой без перехода по блокам.
const callContext = () => ({ state, can, showModal, closeModal, onReload: reload });
// Подсказка по сцепке: задержал курсор на госномере секунду — видно
// текущее состояние и следующее задание, без клика и без запроса к серверу.
setupVehicleHover(() => state.data);
byId('callButton').onclick = () => callSearchDialog(callContext(), state.data);
// 🔍 Единая кнопка поиска (ТЗ Никулиной, утверждена руководителем 13.11):
// одно место на всех экранах — правая зона тулбара. Клик находит поисковое
// поле текущего экрана (тулбар или рабочая зона, модалки не в счёт),
// фокусирует и подсвечивает; на экране без поиска — поиск по экранам.
byId('globalSearch').onclick = () => {
  const field = [...document.querySelectorAll(
    '.toolbar input[type="search"], .toolbar input[placeholder*="оиск"], main input[type="search"], main input[placeholder*="оиск"]')]
    .find(el => el.offsetParent && el.id !== 'navSearch');
  const target = field || byId('navSearch');
  if (!field) toast('На этом экране своего поиска нет — открыл поиск по экранам');
  target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  target.focus();
  target.classList.remove('search-flash');
  void target.offsetWidth; // перезапуск анимации при повторном клике
  target.classList.add('search-flash');
};
setupTheme();



const shiftGanttAnchor = direction => {
  const view = ganttView();
  const anchorIso = state.selectedDay || new Date().toISOString().slice(0, 10);
  const shiftDays = view.range === 'two' ? 14 : 7;
  selectDay(new Date(Date.parse(`${anchorIso}T00:00:00Z`) + direction * shiftDays * 86_400_000)
    .toISOString().slice(0, 10));
};
byId('periodPrev').onclick = () => {
  if (state.view === 'gantt' && (state.ganttRange || 'week') !== 'month') return shiftGanttAnchor(-1);
  if (!byId('periodPrev').disabled) state.month = addMonths(state.month, -1);
  renderMain();
};
byId('periodNext').onclick = () => {
  if (state.view === 'gantt' && (state.ganttRange || 'week') !== 'month') return shiftGanttAnchor(1);
  if (!byId('periodNext').disabled) state.month = addMonths(state.month, 1);
  renderMain();
};

// ── Горизонтальная прокрутка ганта ─────────────────────────────────────────
const board = document.querySelector('.board');

function dayWidthNow() {
  return Number(state.data?.settings.general.plannerCellWidth || 44);
}

// Актуальный горизонтальный скроллер: у «Ресурса» — внутренний .resscroll,
// у Ганта — сама доска.
function hScroller() {
  return document.querySelector('.resscroll') || board;
}

// Плавная прокрутка своими силами: нативный behavior:'smooth' доступен не везде.
function smoothScrollTo(left) {
  const scroller = hScroller();
  const start = scroller.scrollLeft;
  const target = Math.max(0, Math.min(left, scroller.scrollWidth - scroller.clientWidth));
  const delta = target - start;
  if (!delta) return;
  // В фоновой вкладке requestAnimationFrame заморожен — прокручиваем мгновенно.
  if (document.hidden) { scroller.scrollLeft = target; return; }
  const startedAt = performance.now();
  const duration = 220;
  const step = now => {
    const t = Math.min(1, (now - startedAt) / duration);
    scroller.scrollLeft = start + delta * (1 - (1 - t) ** 3);
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// Прокрутка к дню месяца (0-based), день оказывается у левого края видимой канвы.
function scrollToDay(index) {
  smoothScrollTo(Math.max(0, index * dayWidthNow() - 2));
}

byId('scrollLeft').onclick = () => smoothScrollTo(hScroller().scrollLeft - 7 * dayWidthNow());
byId('scrollRight').onclick = () => smoothScrollTo(hScroller().scrollLeft + 7 * dayWidthNow());
byId('scrollToday').onclick = () => {
  const todayIndex = Math.floor((Date.now() - state.month.getTime()) / 86_400_000);
  const days = monthDays(state.month);
  if (todayIndex < 0 || todayIndex >= days) {
    // Сегодня вне открытого месяца — сначала переключаем месяц.
    state.month = monthStart(new Date());
    renderTimeline();
  }
  // Фокус «сегодня −3 … +7»: слева видны три прошедших дня.
  scrollToDay(Math.max(0, Math.floor((Date.now() - state.month.getTime()) / 86_400_000) - 3));
  selectDay(new Date().toISOString().slice(0, 10));
};
// Выбор даты: подсветка дня, пересчёт занятости и фильтров — без модалки.
// Аналитика дня осталась на клике по дню в шапке канвы.
function selectDay(dayIso) {
  state.selectedDay = dayIso;
  const dayMs = Date.parse(`${dayIso}T00:00:00Z`);
  if (dayMs < state.month.getTime() || dayMs >= addMonths(state.month, 1).getTime()) {
    state.month = monthStart(new Date(dayMs));
  }
  renderMain();
  renderLegend();
  scrollToDay(Math.max(0, Math.floor((dayMs - state.month.getTime()) / 86_400_000) - 3));
}
byId('dayPicker').onchange = event => {
  if (event.currentTarget.value) selectDay(event.currentTarget.value);
};
// Клик по дню в шапке Ганта — аналитика дня (drag-прокрутка клик подавляет).
board.addEventListener('click', event => {
  const cell = event.target.closest('.day-cell[data-day-iso]');
  if (!cell) return;
  const head = event.target.closest('.timeline-head');
  if (head?.dataset.suppressClick) { delete head.dataset.suppressClick; return; }
  showDayAnalytics(cell.dataset.dayIso);
});

// Перетаскивание канвы за шапку дней (drag-scroll) — как в настольных гантах.
board.addEventListener('pointerdown', event => {
  const head = event.target.closest('.timeline-head');
  if (!head || event.target.closest('.vehicle-cell')) return;
  // В «Ресурсе» канва прокручивается внутри .resscroll, в Ганте — доской.
  const scroller = head.closest('.resscroll') || board;
  const startX = event.clientX;
  const startLeft = scroller.scrollLeft;
  try { head.setPointerCapture(event.pointerId); } catch { /* синтетические события без capture */ }
  head.classList.add('dragging-scroll');
  const onMove = moveEvent => {
    if (Math.abs(moveEvent.clientX - startX) > 5) head.dataset.suppressClick = '1';
    scroller.scrollLeft = startLeft - (moveEvent.clientX - startX);
  };
  const stop = () => {
    head.removeEventListener('pointermove', onMove);
    head.classList.remove('dragging-scroll');
  };
  head.addEventListener('pointermove', onMove);
  head.addEventListener('pointerup', stop, { once: true });
  head.addEventListener('pointercancel', stop, { once: true });
});

// Shift+колесо и тачпад работают нативно; обычное колесо над шапкой дней —
// тоже горизонтально (вертикали у шапки нет).
board.addEventListener('wheel', event => {
  const head = event.target.closest('.timeline-head');
  if (!event.shiftKey && head && Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
    (head.closest('.resscroll') || board).scrollLeft += event.deltaY;
    event.preventDefault();
  }
}, { passive: false });

try {
  state.data = await api('/api/bootstrap');
  // Планер открывается на текущем месяце (фокус на «сегодня −3 … +7 дней»);
  // если сегодня вне горизонта планирования — на начале горизонта.
  const horizonStart = monthStart(new Date(`${state.data.settings.general.horizonStart}T00:00:00Z`));
  const horizonEnd = addMonths(horizonStart, Number(state.data.settings.general.horizonMonths || 12));
  const currentMonth = monthStart(new Date());
  state.month = currentMonth >= horizonStart && currentMonth < horizonEnd ? currentMonth : horizonStart;
  setupUser();
  setupFilters();
  renderLegend();
  renderViewTabs();
  renderMain();
  refreshExceptions();
  state.refreshNavBadges = () => refreshNavBadges(state);
  setupChat(state);
  setupTelegramButton();
  setupAgentTokensButton();
  setupGuide({
    views: () => MAIN_VIEWS.filter(view => view.show()).map(view => view.id),
    activeView: () => state.view,
    showModal
  });
  // Явка и табель из графика (этап 3/В, 04.10): диалоги зовутся
  // напрямую — и по ссылке /planner?open=attendance|timesheet, и по
  // postMessage из встроенной рамки графика (кнопки «Явка»/«Табель»).
  const dialogContext = { state, can, showModal, closeModal, onReload: reload };
  const openStaffDialog = what => {
    if (what === 'attendance') attendanceDialog(dialogContext);
    if (what === 'timesheet') timesheetDialog(dialogContext);
  };
  const params = new URLSearchParams(location.search);
  const linkedTripId=params.get('trip');
  if(linkedTripId && can('planner:read')){
    const trip=state.data.trips.find(t=>t.id===linkedTripId);
    if(trip) openTrip(trip);
    else toast('Рейс отсутствует в доступной выборке Планера.', 'error');
  }
  const openParam = params.get('open');
  if (openParam === 'attendance' || openParam === 'timesheet') {
    state.view = 'resource';
    renderViewTabs();
    renderMain();
    setTimeout(() => openStaffDialog(openParam), 400);
  }
  window.addEventListener('message', event => {
    if (event.origin !== location.origin) return;
    if (event.data && event.data.pegas === 'openDialog') openStaffDialog(event.data.what);
  });
  // Нативная вкладка графика (сессия 4): те же диалоги — событием.
  window.addEventListener('pegas:open-dialog', event => openStaffDialog(event.detail));
} catch (error) {
  if (!error.message.includes('Требуется вход')) toast(error.message, 'error');
}
