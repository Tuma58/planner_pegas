import {sheetTools} from './pl-controls.js';
import {renderHub} from './resource-hub.js';
import {mountPl,plCard} from './pl.js';
// Диспетчерская доска ресурса — гант по аналогии с главным планером:
// строки ТС с рейсами (тонкие полосы) и интервалами недоступности (цветные бары),
// плашки-счётчики состояний, справа — панель заданий сотрудника.
import { inventoryDialog } from './inventory.js';
import { api, attachSearch, dayPickerHtml, escapeHtml, formatDateTime, formValues, fromLocalInput, rangePickerHtml, toast, wireDayPicker, wireRangePicker, wireSelectSearch, tripBusyUntilMs, captureScrolls, restoreScrolls, tripBusyFromMs, renderInto } from './api.js';
import { demurrageDialog } from './demurrage.js';
import { regionOfPlace } from './sales.js';
import { transferDialog, transferPickVehicleDialog } from './transfer.js';
import { loadOpenQuestions, questionsForOwner, questionsStripHtml, wireQuestionsStrip } from './call-card.js';
import { bindResourceKeys, brushPaletteHtml, wireResourceBrush } from './resource-brush.js';

export const DISP_KINDS = [
  { kind: 'work', label: 'В работе', short: 'работа', color: 'var(--teal)' },
  { kind: 'reserve', label: 'Резерв', short: 'резерв', color: '#5a9e54' },
  { kind: 'repair', label: 'В ремонте', short: 'ремонт', color: '#bd8f42' },
  { kind: 'no_driver', label: 'Без водителя', short: 'без вод.', color: '#b06a55' },
  { kind: 'shift', label: 'Пересменка', short: 'пересм.', color: '#5e87ad' },
  { kind: 'transfer', label: 'Перегон порожним', short: 'перегон', color: '#7a8ea8' },
  { kind: 'base_visit', label: '📸 Заезд на базу', short: 'заезд', color: '#4e9c82' },
  { kind: 'pending', label: 'Ждёт назначенного рейса', short: '⏭ ждёт рейса', color: '#5b8bd0' },
  { kind: 'idle', label: 'Без заказа', short: 'без заказа', color: '#8a7fb3' },
  { kind: 'out', label: 'Выведен', short: 'выведен', color: '#8f9aa6' }
];

const kindMeta = kind => DISP_KINDS.find(item => item.kind === kind) || DISP_KINDS[0];

// Вахта водителя: рабочий ли день и до какого числа длится текущий период.
// Схема «on дней работы / off отдыха» от даты начала рабочего периода.
export function shiftStateAt(driver, dayIso) {
  const on = Number(driver?.shift_on);
  const off = Number(driver?.shift_off);
  if (!on || !off || !driver.shift_anchor) return null;
  const cycle = on + off;
  const dayMs = Date.parse(`${String(dayIso).slice(0, 10)}T00:00:00Z`);
  const diff = Math.floor((dayMs - Date.parse(`${String(driver.shift_anchor).slice(0, 10)}T00:00:00Z`)) / 86_400_000);
  const position = ((diff % cycle) + cycle) % cycle;
  const rest = position >= on;
  const periodEndMs = dayMs + ((rest ? cycle : on) - position - 1) * 86_400_000;
  return { rest, until: new Date(periodEndMs).toISOString().slice(0, 10) };
}

// График работы водителей: две проекции — «водители × дни: какое ТС» и
// «ТС × дни: какой водитель». Закрепления из истории аудита + текущего
// справочника; поверх — пересменки/«без водителя»/ремонт (диспозиции),
// отсутствия из карточки водителя и факт явки (✓/✗ с причиной).
// ── График работы водителей: основной вид вкладки «Ресурс» ──
// Две проекции (ТС × дни → водитель; водители × дни → ТС) с рейсами фоном,
// периодными закреплениями, вахтами, диспозициями и явкой.
const shortName = full => {
  const parts = String(full || '').split(/\s+/);
  return `${parts[0] || ''}${parts[1] ? ` ${parts[1][0]}.` : ''}`;
};

// Периодное закрепление, покрывающее момент дня, — приоритетнее постоянного.
const plannedAt = (planned, midMs, key, id) => (planned || []).filter(item =>
  item[key] === id && Date.parse(item.starts_at) <= midMs && Date.parse(item.ends_at) > midMs);

function buildScheduleTable({ payload, data, view, startIso, days: DAYS,
  query = '', filterKind = null, refDay = null, canWrite = false }) {
  const { assignments, planned, attendance, dispositions } = payload;
  // Режим фильтрации: на экране остаются только подходящие строки.
  // Поиск — по номеру, прицепу, ФИО; плашка-состояние — по состоянию
  // сцепки на выбранный день (у водителя — состояние его машины).
  const day0 = refDay || startIso;
  const needle = String(query || '').toLowerCase();
  const kindOf = vehicle => vehicle ? vehicleStateAt(vehicle, data, day0).kind : 'no_driver';
  const vehicleById = new Map(payload.vehicles.map(vehicle => [vehicle.id, vehicle]));
  const vehicles = payload.vehicles.filter(vehicle => {
    if (filterKind && kindOf(vehicle) !== filterKind) return false;
    return !needle || `${vehicle.plate} ${vehicle.trailer_plate || ''} ${vehicle.driver_name || ''}`
      .toLowerCase().includes(needle);
  });
  const drivers = payload.drivers.filter(driver => {
    const vehicle = driver.vehicle_id ? vehicleById.get(driver.vehicle_id) : null;
    if (filterKind && kindOf(vehicle) !== filterKind) return false;
    return !needle || `${driver.full_name} ${vehicle?.plate || ''} ${vehicle?.trailer_plate || ''}`
      .toLowerCase().includes(needle);
  });
  const plateOf = new Map(payload.vehicles.map(vehicle => [vehicle.id, vehicle.plate]));
  const driverById = new Map(payload.drivers.map(driver => [driver.id, driver]));
  const attByDriver = new Map(attendance.map(item => [`${item.driver_id}|${item.day}`, item]));
  const days = Array.from({ length: DAYS }, (_, index) =>
    new Date(Date.parse(`${startIso}T00:00:00Z`) + index * 86_400_000));
  const todayIso = new Date().toISOString().slice(0, 10);
  const trips = (data.trips || []).filter(trip => trip.status !== 'rejected');
  // Незавершённый рейс покрывает ячейку и после расчётного конца (до факта).
  const tripOf = (vehicleId, midMs) => trips.find(trip => trip.vehicle_id === vehicleId &&
    tripBusyFromMs(trip) <= midMs && midMs < tripBusyUntilMs(trip));
  const tripAt = (vehicleId, midMs) => Boolean(tripOf(vehicleId, midMs));
  // Куда едет — субъект РФ назначения (сокращённый), фолбэк — геозона/пункт.
  const shortRegion = value => String(value || '')
    .replace(/\s+(область|обл\.?|край|республика|респ\.?|автономный округ|АО)\s*$/i, '')
    .slice(0, 14);
  const tripDest = trip => {
    const region = regionOfPlace(data, trip.to_point, trip.to_name);
    return shortRegion(region) || String(trip.to_name || '').slice(0, 12)
      || String(trip.to_point || '').split(/[,\s]/)[0].slice(0, 12);
  };
  const ddmm = iso => iso ? String(iso).slice(0, 10).split('-').reverse().slice(0, 2).join('.') : '';
  const dayHead = days.map(day => {
    const iso = day.toISOString().slice(0, 10);
    const weekend = [0, 6].includes(day.getUTCDay());
    return `<th class="${weekend ? 'sched-we' : ''} ${iso === todayIso ? 'sched-today' : ''}">
      ${new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'numeric', timeZone: 'UTC' }).format(day)}</th>`;
  }).join('');
  const permAt = (driverId, midMs) => {
    const span = (assignments[driverId] || []).find(item =>
      (item.from == null || Date.parse(item.from) <= midMs) &&
      (item.to == null || Date.parse(item.to) > midMs));
    return span ? span.vehicleId : null;
  };
  // Машина водителя на день: периодное закрепление приоритетнее постоянного.
  const vehicleAtDay = (driverId, midMs) => {
    const period = plannedAt(planned, midMs, 'driver_id', driverId)[0];
    return period ? period.vehicle_id : permAt(driverId, midMs);
  };
  // Разрыв после пересменки (решение руководителя 15.09): пересменка,
  // заканчивающаяся сегодня или позже, гасит постоянное закрепление —
  // со дня её окончания фамилия берётся только из периодного назначения,
  // иначе ячейка ПУСТАЯ с подсветкой отклонения. Прошлые пересменки
  // историю не трогают (как в ленте водителей гант-сетки).
  const shiftEndsByVehicle = new Map();
  for (const item of dispositions) {
    if (item.kind !== 'shift') continue;
    const end = String(item.ends_at).slice(0, 10);
    if (end < todayIso) continue;
    if (!shiftEndsByVehicle.has(item.vehicle_id)) shiftEndsByVehicle.set(item.vehicle_id, []);
    shiftEndsByVehicle.get(item.vehicle_id).push(end);
  }
  const shiftGapAt = (vehicleId, iso) =>
    (shiftEndsByVehicle.get(vehicleId) || []).some(end => end <= iso);
  const dispoAt = (vehicleId, dayStartMs) => dispositions.filter(item =>
    item.vehicle_id === vehicleId &&
    Date.parse(item.starts_at) < dayStartMs + 86_400_000 &&
    Date.parse(item.ends_at) > dayStartMs);
  const absentAt = (driver, midMs) => driver.absent_from && driver.absent_to &&
    Date.parse(driver.absent_from) <= midMs && Date.parse(driver.absent_to) >= midMs;
  // Ячейка читается как «что происходит в этот день»: текст — событие
  // (выходной, пересменка, ремонт…), фамилия — только когда человек
  // работает. Интервал «без водителя» при закреплённом водителе — это его
  // выходной (так оформляют на предприятии). Из нескольких интервалов дня
  // главный — с наибольшим перекрытием, остальные в подсказке.
  const dispoMain = (vehicleId, dayStartMs) => {
    const dayEnd = dayStartMs + 86_400_000;
    return dispositions
      .filter(item => item.vehicle_id === vehicleId &&
        Date.parse(item.starts_at) < dayEnd && Date.parse(item.ends_at) > dayStartMs)
      .sort((a, b) =>
        (Math.min(Date.parse(b.ends_at), dayEnd) - Math.max(Date.parse(b.starts_at), dayStartMs)) -
        (Math.min(Date.parse(a.ends_at), dayEnd) - Math.max(Date.parse(a.starts_at), dayStartMs)));
  };
  const KIND_CELL = {
    out: ['sk-out', 'выведена'], repair: ['sk-repair', 'ремонт'],
    shift: ['sk-shift', 'пересменка'], reserve: ['sk-reserve', 'резерв']
  };

  let body;
  if (view === 'drivers') {
    body = drivers.map(driver => {
      const cells = days.map(day => {
        const iso = day.toISOString().slice(0, 10);
        const midMs = day.getTime() + 43_200_000;
        const period = plannedAt(planned, midMs, 'driver_id', driver.id)[0];
        const perm = permAt(driver.id, midMs);
        // После пересменки его машины сцепка не «его», пока не закрепили.
        const gap = !period && perm && shiftGapAt(perm, iso);
        const vehicleId = period ? period.vehicle_id : gap ? null : perm;
        const att = attByDriver.get(`${driver.id}|${iso}`);
        const absent = absentAt(driver, midMs);
        const shift = shiftStateAt(driver, iso);
        const main = vehicleId ? dispoMain(vehicleId, day.getTime())[0] : null;
        // Событие дня водителя: свой отдых → выходной его машины → диспозиция.
        let cls = '';
        let text = '';
        // Работа сверх вахты: по графику отдых, но машина в рейсе без
        // подмены или отмечен выход — «работает в выходной, увеличенный ФОТ».
        const restByPlan = absent || shift?.rest || main?.kind === 'no_driver';
        const substituted = vehicleId
          ? plannedAt(planned, midMs, 'vehicle_id', vehicleId).some(item => item.driver_id !== driver.id)
          : false;
        const overwork = restByPlan && !substituted &&
          (att?.status === 'present' || (vehicleId && tripAt(vehicleId, midMs)));
        if (overwork) { cls = 'sk-overwork'; text = plateOf.get(vehicleId) || '—'; }
        else if (absent) { cls = 'sk-rest'; text = driver.status === 'sick' ? 'болен' : 'отпуск'; }
        else if (shift?.rest) { cls = 'sk-rest'; text = 'межвахта'; }
        else if (main?.kind === 'no_driver') { cls = 'sk-rest'; text = 'выходной'; }
        else if (main && KIND_CELL[main.kind]) {
          [cls, text] = KIND_CELL[main.kind];
          text = `${text} · ${plateOf.get(vehicleId) || ''}`;
        } else if (vehicleId && tripAt(vehicleId, midMs)) {
          cls = 'sched-trip';
          text = plateOf.get(vehicleId) || '—';
        } else if (gap) cls = 'sk-gap';
        else text = plateOf.get(vehicleId) || '—';
        const destHtml = cls === 'sk-overwork'
          ? '<small class="sk-fot">работает в выходной · ↑ФОТ</small>'
          : period && (cls === 'sched-trip' || !cls)
            ? `<small class="sk-sub">подменный до ${ddmm(period.ends_at)}</small>`
            : cls === 'sched-trip'
              ? (dest => dest ? `<small class="sk-dest">→ ${escapeHtml(dest)}</small>` : '')(tripDest(tripOf(vehicleId, midMs)))
              : '';
        const clsAll = [cls,
          att?.status === 'present' ? 'att-ok' : att?.status === 'absent' ? 'att-bad' : '',
          period ? 'sk-period' : '', canWrite ? 'sched-act' : ''].filter(Boolean).join(' ');
        const title = [gap
            ? `после пересменки не закреплён (сцепка была ${plateOf.get(perm) || '—'}) — назначьте на период`
            : vehicleId ? plateOf.get(vehicleId) : 'без сцепки',
          period ? `закреплён на период до ${String(period.ends_at).slice(0, 10)}${period.note ? ` (${period.note})` : ''}` : '',
          att ? (att.status === 'present' ? 'вышел' : `невыход: ${att.reason}`) : '',
          absent ? `${text} по карточке` : '',
          shift ? (shift.rest ? `межвахта до ${shift.until}` : `вахта до ${shift.until}`) : '',
          ...(vehicleId ? dispoMain(vehicleId, day.getTime()) : [])
            .map(item => `${kindMeta(item.kind).label.toLowerCase()}${item.note ? `: ${item.note}` : ''}`)]
          .filter(Boolean).join(' · ');
        return `<td class="${clsAll}" ${canWrite
            ? `data-sched-driver="${driver.id}" data-sched-day="${iso}"` : ''}
          title="${escapeHtml(title)}${canWrite ? ' · клик — назначить ТС на период' : ''}">
          ${['выходной', 'межвахта', 'отпуск', 'болен'].includes(text.split(' ·')[0])
            ? `<i class="sk-dim">${text}</i>` : `<span class="mono">${escapeHtml(text)}</span>${destHtml}`}</td>`;
      }).join('');
      return `<tr><th class="sched-name">${escapeHtml(shortName(driver.full_name))}</th>${cells}</tr>`;
    }).join('');
  } else {
    body = vehicles.map(vehicle => {
      const cells = days.map(day => {
        const iso = day.toISOString().slice(0, 10);
        const midMs = day.getTime() + 43_200_000;
        const periodRows = plannedAt(planned, midMs, 'vehicle_id', vehicle.id);
        const periodHolders = periodRows
          .map(item => driverById.get(item.driver_id)).filter(Boolean);
        const permHolders = payload.drivers.filter(driver =>
          permAt(driver.id, midMs) === vehicle.id &&
          !plannedAt(planned, midMs, 'driver_id', driver.id).length);
        // Активная подмена вытесняет постоянного из ячейки полностью:
        // машину в эти дни ведёт подменный (постоянный — в подсказке).
        // Пустота бывает назначенной (период без водителя — «водителя
        // нет») и по умолчанию (после пересменки без назначения).
        const gapSet = !periodHolders.length && periodRows.some(row => !row.driver_id);
        const gap = gapSet || (!periodRows.length && shiftGapAt(vehicle.id, iso));
        const holders = periodHolders.length ? periodHolders : gap ? [] : permHolders;
        const resting = holders.filter(driver => shiftStateAt(driver, iso)?.rest ||
          absentAt(driver, midMs));
        const activeHolders = holders.filter(driver => !resting.includes(driver));
        const period = plannedAt(planned, midMs, 'vehicle_id', vehicle.id)[0];
        const main = dispoMain(vehicle.id, day.getTime())[0];
        const inTrip = tripAt(vehicle.id, midMs);
        let cls = '';
        let text = '';
        // «до какой даты» длится отдых — для призыва найти подмену.
        let restUntil = null;
        // Работа сверх вахты: держатель по графику отдыхает, подмены нет,
        // но машина в рейсе или человек отмечен вышедшим.
        const restingAll = holders.length && resting.length === holders.length;
        const restPlanned = (main?.kind === 'no_driver' && holders.length) || restingAll;
        const attToday = holders[0] ? attByDriver.get(`${holders[0].id}|${iso}`) : null;
        const overwork = restPlanned && !periodHolders.length &&
          (inTrip || attToday?.status === 'present');
        if (overwork) {
          cls = 'sk-overwork';
          text = shortName(holders[0].full_name);
        } else if (main?.kind === 'no_driver') {
          if (holders.length) { cls = 'sk-rest'; text = 'выходной'; restUntil = main.ends_at; }
          else if (gap) cls = 'sk-gap';
          else { cls = 'sk-nodrv'; text = 'нет водителя'; }
        } else if (main && KIND_CELL[main.kind]) [cls, text] = KIND_CELL[main.kind];
        else if (!activeHolders.length && holders.length) {
          cls = 'sk-rest';
          const first = holders[0];
          if (absentAt(first, midMs)) {
            text = first.status === 'sick' ? 'болен' : 'отпуск';
            restUntil = first.absent_to;
          } else {
            text = 'межвахта';
            restUntil = shiftStateAt(first, iso)?.until;
          }
        } else if (!holders.length) {
          if (gap) cls = 'sk-gap';
          else { cls = 'sk-nodrv'; text = 'нет водителя'; }
        } else if (inTrip) {
          cls = 'sched-trip';
          text = activeHolders.map(driver => shortName(driver.full_name)).join(', ');
        } else text = activeHolders.map(driver => shortName(driver.full_name)).join(', ');
        // В рейсе — фамилия, под ней направление в субъект РФ.
        // Подменный помечается явно; при рейсе направление уходит в подсказку.
        const destHtml = cls === 'sk-overwork'
          ? '<small class="sk-fot">работает в выходной · ↑ФОТ</small>'
          : periodHolders.length && (cls === 'sched-trip' || !cls)
            ? `<small class="sk-sub">подменный до ${ddmm(period?.ends_at)}</small>`
            : cls === 'sched-trip'
              ? (dest => dest ? `<small class="sk-dest">→ ${escapeHtml(dest)}</small>` : '')(tripDest(tripOf(vehicle.id, midMs)))
              : '';
        // Цель — максимум машино-дней: день отдыха/пустоты сегодня и дальше
        // требует действия. Клик по ячейке уже открывает подмену на период.
        const needSub = iso >= todayIso && (cls === 'sk-rest' || cls === 'sk-nodrv');
        // Сверхвахтенный день — подмена всё равно нужна, но формулировка иная:
        // призыв уже в строке ↑ФОТ, дублировать не нужно.
        const callHtml = needSub
          ? `<small class="sk-call">найти подмену${restUntil ? ` до ${ddmm(restUntil)}` : ''}</small>` : '';
        const clsAll = [cls, periodHolders.length ? 'sk-period' : '',
          canWrite ? 'sched-act' : ''].filter(Boolean).join(' ');
        const title = [holders.map(driver => {
            const shift = shiftStateAt(driver, iso);
            const own = plannedAt(planned, midMs, 'driver_id', driver.id)[0];
            return driver.full_name + (own ? ' (подменный)' : '') +
              (absentAt(driver, midMs) ? ' (отсутствие)'
                : shift ? (shift.rest ? ` (межвахта до ${shift.until})` : ` (вахта до ${shift.until})`) : '');
          }).join(', ') || (gap
            ? gapSet
              ? 'водителя нет — назначено пустым (снять: карточка 📌 у номера)'
              : `после пересменки водитель не назначен${permHolders.length
                ? ` (был ${permHolders.map(driver => shortName(driver.full_name)).join(', ')})` : ''} — закрепите на период`
            : 'водитель не закреплён'),
          periodHolders.length && permHolders.length
            ? `постоянный: ${permHolders.map(driver => driver.full_name).join(', ')}` : '',
          periodHolders.length && tripOf(vehicle.id, midMs)
            ? `едет → ${tripDest(tripOf(vehicle.id, midMs))}` : '',
          inTrip ? 'в рейсе' : '',
          ...dispoMain(vehicle.id, day.getTime())
            .map(item => `${kindMeta(item.kind).label.toLowerCase()}${item.note ? `: ${item.note}` : ''}`)]
          .filter(Boolean).join(' · ');
        return `<td class="${clsAll}" ${canWrite
            ? `data-sched-vehicle="${vehicle.id}" data-sched-day="${iso}"` : ''}
          title="${escapeHtml(title)}${canWrite ? ' · протяните по дням — закрепить водителя на период' : ''}">
          ${cls === 'sk-rest' || cls === 'sk-nodrv'
            ? `<i class="sk-dim">${escapeHtml(text)}</i>${callHtml}` : `${escapeHtml(text)}${destHtml}`}</td>`;
      }).join('');
      return `<tr><th class="sched-name"><span class="mono vlink" data-vinfo="${vehicle.id}"
        title="Карточка ТС">${escapeHtml(vehicle.plate)}</span>${canWrite
    ? `<button class="sched-pin" data-vdrv="${vehicle.id}"
        title="Периоды водителей сцепки: цепочка закреплений, дыры, удаление">📌</button>` : ''}</th>${cells}</tr>`;
    }).join('');
  }
  const total = view === 'drivers' ? payload.drivers.length : payload.vehicles.length;
  const shown = view === 'drivers' ? drivers.length : vehicles.length;
  const legend = `<p class="sched-legend">
    <span><i class="lg-chip" style="--c:var(--teal)"></i> в рейсе</span>
    <span><i class="lg-chip" style="--c:#5e87ad"></i> пересменка</span>
    <span><i class="lg-chip" style="--c:#b06a55"></i> нет водителя (некому работать)</span>
    <span><i class="lg-chip lg-gap"></i> пусто = водителя нет (после пересменки или снят)</span>
    <span><i class="lg-chip" style="--c:#bd8f42"></i> ремонт</span>
    <span><i class="lg-chip lg-stripe"></i> работает в выходной · ↑ФОТ</span>
    <span><i class="lg-chip" style="--c:#8a7fb3"></i> выходной · межвахта · отпуск</span>
    <span><i class="lg-edge" style="--c:var(--ok)"></i> вышел</span>
    <span><i class="lg-edge" style="--c:var(--bad)"></i> невыход</span>
    <span><i class="lg-dash"></i> закреплён на период</span></p>`;
  return `${legend}${shown < total ? `<p class="muted" style="margin:6px 10px">Фильтр: показано ${shown} из ${total}.
      ${shown ? '' : 'Ничего не подходит — сбросьте плашку-состояние или поиск.'}</p>` : ''}
    <table class="sched-table">
    <thead><tr><th class="sched-name">${view === 'drivers' ? 'Водитель' : 'Сцепка'}</th>${dayHead}</tr></thead>
    <tbody>${body}</tbody></table>`;
}

// Периодное закрепление: форма + список действующих с удалением.
export function periodAssignDialog(context, preset = {}) {
  const { state } = context;
  const data = state.data;
  const today = new Date().toISOString().slice(0, 10);
  const items = (data.driverAssignments || [])
    .filter(item => String(item.ends_at).slice(0, 10) >= today)
    .sort((a, b) => String(a.starts_at).localeCompare(String(b.starts_at)));
  const canDelete = (data.user.permissions || []).includes('fleet:write');
  const canWrite = canDelete ||
    (context.ganttOnly && data.user.permissions?.includes('resource-gantt:write'));
  context.showModal(`<h2>📌 Закрепление на период</h2>
    <p class="muted">Подмена на межвахту или командировка: водитель работает на этой сцепке
      в заданные даты — поверх постоянного закрепления. Один водитель не может быть
      на двух ТС внахлёст.</p>
    ${canWrite ? `<form id="periodForm">
      <div class="form-grid">
        <label class="field">Водитель
          <input id="paDriverSearch" placeholder="🔍 фамилия" autocomplete="off">
          <select name="driverId" style="margin-top:4px">${(data.drivers || [])
            .map(driver => `<option value="${driver.id}" ${driver.id === preset.driverId ? 'selected' : ''}>${escapeHtml(driver.full_name)}${driver.vehicle_plate ? ` · ${escapeHtml(driver.vehicle_plate)}` : ''}</option>`).join('')}</select></label>
        <label class="field">Сцепка
          <input id="paVehicleSearch" placeholder="🔍 номер" autocomplete="off">
          <select name="vehicleId" style="margin-top:4px">${data.vehicles
            .filter(vehicle => vehicle.status !== 'out')
            .map(vehicle => `<option value="${vehicle.id}" ${vehicle.id === preset.vehicleId ? 'selected' : ''}>${escapeHtml(vehicle.plate)} · ${escapeHtml(vehicle.driver_name || 'без водителя')}</option>`).join('')}</select></label>
      </div>
      <div class="form-grid">
        <label class="field">С<input name="startsAt" type="date" required value="${preset.from || today}"></label>
        <label class="field">По (не включая)<input name="endsAt" type="date" required value="${preset.to || ''}"></label>
      </div>
      <label class="field">Заметка<input name="note" maxlength="200" placeholder="подмена на межвахту, командировка…"></label>
      <div class="modal-actions">
        <button type="button" class="button ghost" data-close>Закрыть</button>
        <button class="button">Закрепить</button>
      </div>
    </form>` : '<p class="muted">Изменения доступны роли с правом на парк.</p>'}
    <h3 style="margin-top:12px">Действующие и будущие <span class="scount">${items.length}</span></h3>
    <div class="list" style="max-height:30vh;overflow:auto">${items.map(item => `
      <div class="list-item" style="padding:5px 8px">
        <span style="flex:1;min-width:0"><b>${escapeHtml(item.driver_name || '🚫 пусто (водителя нет)')}</b>
          → <span class="mono">${escapeHtml(item.vehicle_plate)}</span>
          <small class="muted" style="display:block">${String(item.starts_at).slice(0, 10)} → ${String(item.ends_at).slice(0, 10)}${item.note ? ` · ${escapeHtml(item.note)}` : ''}</small></span>
        ${canDelete ? `<button class="button ghost small danger" data-pa-del="${item.id}">✕</button>` : ''}
      </div>`).join('') || '<p class="muted">Периодных закреплений нет.</p>'}</div>`);
  if (canWrite) {
    // Упрощение: курсор сразу в поиске водителя — сцепка и даты уже
    // заполнены кликом по ленте, остаётся набрать фамилию и Enter.
    setTimeout(() => document.getElementById('paDriverSearch')?.focus(), 50);
    wireSelectSearch(document.getElementById('paDriverSearch'),
      document.querySelector('#periodForm [name=driverId]'));
    wireSelectSearch(document.getElementById('paVehicleSearch'),
      document.querySelector('#periodForm [name=vehicleId]'));
    document.getElementById('periodForm').onsubmit = async event => {
      event.preventDefault();
      const values = formValues(event.currentTarget);
      try {
        await api('/api/driver-assignments', { method: 'POST', body: JSON.stringify(values) });
        toast('Закрепление на период сохранено');
        await context.onReload();
        periodAssignDialog(context);
      } catch (error) { toast(error.message, 'error'); }
    };
  }
  document.querySelectorAll('[data-pa-del]').forEach(button =>
    button.addEventListener('click', async () => {
      if (!confirm('Удалить периодное закрепление?')) return;
      try {
        await api(`/api/driver-assignments/${button.dataset.paDel}`, { method: 'DELETE' });
        toast('Закрепление удалено');
        await context.onReload();
        periodAssignDialog(context);
      } catch (error) { toast(error.message, 'error'); }
    }));
}

// ── Быстрое закрепление из таблицы графика (решение руководителя 15.09) ──
// Сценарий «01–14 Сараев, 15–30 Пономарёв, дальше пусто» делается
// протяжками: выделил дни → всплыло окошко → фамилия → готово. Ничего
// не назначил — дни остаются пустыми, это законное состояние.

const isoShort = iso => String(iso).slice(0, 10).split('-').reverse().slice(0, 2).join('.');
const isoAddDays = (iso, days) =>
  new Date(Date.parse(`${String(iso).slice(0, 10)}T00:00:00Z`) + days * 86_400_000)
    .toISOString().slice(0, 10);

// Кандидаты в окошко: сперва свои водители машины (постоянный и бывшие
// на ней по периодам), затем свободные без сцепки, затем остальные.
// Занятые периодом внахлёст уходят вниз с пометкой — сервер их всё
// равно отклонит, лучше сказать заранее.
function assignCandidates(data, vehicleId, fromIso, toIso) {
  const busyOf = driverId => (data.driverAssignments || []).find(item =>
    item.driver_id === driverId && item.vehicle_id !== vehicleId &&
    String(item.starts_at).slice(0, 10) < toIso && String(item.ends_at).slice(0, 10) > fromIso);
  const wasHere = new Set((data.driverAssignments || [])
    .filter(item => item.vehicle_id === vehicleId).map(item => item.driver_id));
  return (data.drivers || [])
    .filter(driver => driver.status !== 'fired')
    .map(driver => ({ driver, busy: busyOf(driver.id),
      rank: driver.vehicle_id === vehicleId ? 0 : wasHere.has(driver.id) ? 1
        : !driver.vehicle_id ? 2 : 3 }))
    .sort((a, b) => (a.busy ? 1 : 0) - (b.busy ? 1 : 0) || a.rank - b.rank ||
      a.driver.full_name.localeCompare(b.driver.full_name, 'ru'));
}

function closeAssignPop() {
  const pop = document.getElementById('assignPop');
  if (pop?.cleanup) pop.cleanup();
  pop?.remove();
}

// Лёгкое окошко закрепления у выделенных ячеек: даты уже заполнены
// протяжкой («по» — включительно, как выделено), остаётся фамилия.
// Клик по фамилии закрепляет сразу; Esc/мимо/«оставить пустым» — ничего.
function openAssignPop(context, { vehicleId, from, to, anchor = null, onDone = null }) {
  const { state } = context;
  const data = state.data;
  const vehicle = (data.vehicles || []).find(item => item.id === vehicleId);
  if (!vehicle) return;
  closeAssignPop();
  const lastInc = isoAddDays(to, -1);
  const pop = document.createElement('div');
  pop.id = 'assignPop';
  pop.className = 'apop';
  pop.innerHTML = `
    <div class="apop-head"><b class="mono">${escapeHtml(vehicle.plate)}</b>
      <span class="muted" id="apDays"></span>
      <button type="button" class="apop-x" title="Закрыть (Esc)">✕</button></div>
    <div class="apop-dates">
      <input type="date" id="apFrom" value="${from}">
      <span>→</span>
      <input type="date" id="apTo" value="${lastInc}" title="последний день, включительно">
    </div>
    <div class="apop-trim" id="apTrim" hidden></div>
    <input id="apSearch" placeholder="🔍 фамилия — клик по строке закрепляет" autocomplete="off">
    <div class="apop-list" id="apList"></div>
    <div class="apop-foot">
      <button type="button" class="button ghost small danger" id="apEmpty"
        title="Снять водителя: дни станут пустыми с подсветкой — периоды в диапазоне подрежутся, постоянный на эти дни не показывается">🚫 водителя нет</button>
      <a href="#" id="apCard">периоды машины →</a>
    </div>`;
  document.body.appendChild(pop);
  // Позиция: у ячейки, где отпустили мышь; без якоря — по центру.
  const place = () => {
    const width = pop.offsetWidth || 280;
    const height = pop.offsetHeight || 240;
    if (anchor) {
      pop.style.left = `${Math.min(Math.max(8, anchor.left), window.innerWidth - width - 8)}px`;
      pop.style.top = `${anchor.bottom + 6 + height > window.innerHeight
        ? Math.max(8, anchor.top - height - 6) : anchor.bottom + 6}px`;
    } else {
      pop.style.left = `${Math.max(8, (window.innerWidth - width) / 2)}px`;
      pop.style.top = `${Math.max(8, (window.innerHeight - height) / 3)}px`;
    }
  };
  const daysLabel = () => {
    const fromV = pop.querySelector('#apFrom').value;
    const lastV = pop.querySelector('#apTo').value;
    const days = Math.round((Date.parse(lastV) - Date.parse(fromV)) / 86_400_000) + 1;
    pop.querySelector('#apDays').textContent =
      days > 0 ? `${isoShort(fromV)} → ${isoShort(lastV)} · ${days} дн` : 'даты перепутаны';
    // Замена по факту: дни заняты другим периодом — предупреждаем, что он
    // будет подрезан (история до даты замены остаётся за прежним).
    const toV = isoAddDays(lastV, 1);
    const clip = (data.driverAssignments || []).filter(item =>
      item.vehicle_id === vehicleId &&
      String(item.starts_at).slice(0, 10) < toV && String(item.ends_at).slice(0, 10) > fromV);
    const trim = pop.querySelector('#apTrim');
    trim.hidden = !clip.length;
    trim.innerHTML = clip.length ? `⚠ заняты: ${clip.map(item =>
      `<b>${escapeHtml(item.driver_name || '🚫 пусто')}</b> по ${isoShort(isoAddDays(item.ends_at, -1))}`).join(' · ')}
      — период будет подрезан под замену` : '';
  };
  const commit = async driverId => {
    const fromV = pop.querySelector('#apFrom').value;
    const lastV = pop.querySelector('#apTo').value;
    if (!fromV || !lastV || lastV < fromV) { toast('Проверьте даты', 'error'); return; }
    const name = driverId
      ? (data.drivers || []).find(item => item.id === driverId)?.full_name || ''
      : '🚫 Водителя нет';
    try {
      const created = await api('/api/driver-assignments', { method: 'POST', body: JSON.stringify({
        driverId, vehicleId, startsAt: fromV, endsAt: isoAddDays(lastV, 1), note: '' }) });
      const trims = created.item?.trims || [];
      toast(`${name}: ${vehicle.plate} с ${isoShort(fromV)} по ${isoShort(lastV)}${trims.length
        ? ` · ${trims.map(trim => trim.label).join('; ')}` : ''}`);
      closeAssignPop();
      await context.onReload();
      if (onDone) onDone();
    } catch (error) { toast(error.message, 'error'); }
  };
  const renderList = () => {
    const query = pop.querySelector('#apSearch').value.trim().toLowerCase();
    const fromV = pop.querySelector('#apFrom').value;
    const toV = isoAddDays(pop.querySelector('#apTo').value, 1);
    const rows = assignCandidates(data, vehicleId, fromV, toV)
      .filter(({ driver }) => !query || driver.full_name.toLowerCase().includes(query))
      .slice(0, 8);
    pop.querySelector('#apList').innerHTML = rows.map(({ driver, busy, rank }) => `
      <div class="ap-row ${busy ? 'ap-busy' : ''}" data-ap-driver="${driver.id}" ${busy
    ? `data-ap-note="занят: ${escapeHtml(busy.vehicle_plate || '')} по ${isoShort(isoAddDays(busy.ends_at, -1))}"` : ''}>
        <span>${escapeHtml(driver.full_name)}</span>
        <small class="muted">${busy ? `⛔ ${escapeHtml(busy.vehicle_plate || '')} до ${isoShort(busy.ends_at)}`
    : rank === 0 ? 'этой машины' : rank === 1 ? 'работал на ней' : rank === 2 ? 'без сцепки'
      : escapeHtml(driver.vehicle_plate || '')}</small>
      </div>`).join('') || '<div class="ap-row muted">никого не нашлось</div>';
  };
  pop.querySelector('#apList').addEventListener('mousedown', event => {
    const row = event.target.closest('[data-ap-driver]');
    if (!row) return;
    event.preventDefault();
    if (row.classList.contains('ap-busy')) { toast(row.dataset.apNote, 'error'); return; }
    commit(row.dataset.apDriver);
  });
  pop.querySelector('#apSearch').addEventListener('input', renderList);
  pop.querySelector('#apSearch').addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const first = pop.querySelector('[data-ap-driver]:not(.ap-busy)');
    if (first) commit(first.dataset.apDriver);
  });
  pop.querySelectorAll('#apFrom, #apTo').forEach(input =>
    input.addEventListener('change', () => { daysLabel(); renderList(); }));
  pop.querySelector('.apop-x').onclick = closeAssignPop;
  pop.querySelector('#apEmpty').onclick = () => commit(null);
  pop.querySelector('#apCard').onclick = event => {
    event.preventDefault();
    closeAssignPop();
    vehicleDriversDialog(context, vehicleId);
  };
  const onKey = event => { if (event.key === 'Escape') closeAssignPop(); };
  const onOutside = event => { if (!pop.contains(event.target)) closeAssignPop(); };
  document.addEventListener('keydown', onKey);
  // Отложенно — чтобы mouseup самой протяжки не закрыл окошко.
  setTimeout(() => document.addEventListener('mousedown', onOutside), 0);
  pop.cleanup = () => {
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('mousedown', onOutside);
  };
  daysLabel();
  renderList();
  place();
  setTimeout(() => pop.querySelector('#apSearch')?.focus(), 30);
}

// Протяжка по строке машины в режиме «Просмотр»: выделение дней тем же
// жестом, что у кисти состояний, но результат — закрепление водителя.
// Одиночный клик = период на неделю от дня (даты правятся в окошке).
function wireScheduleAssign(box, context) {
  const { state } = context;
  let drag = null;
  const clear = () => box.querySelectorAll('.asel').forEach(cell => cell.classList.remove('asel'));
  const mark = () => {
    clear();
    const [a, b] = [drag.from, drag.to].sort();
    box.querySelectorAll(`[data-sched-vehicle="${drag.vehicleId}"]`).forEach(cell => {
      const day = cell.dataset.schedDay;
      if (day >= a && day <= b) cell.classList.add('asel');
    });
  };
  box.addEventListener('mousedown', event => {
    if (event.button !== 0 || (state.resourceBrush || 'view') !== 'view') return;
    const cell = event.target.closest('[data-sched-vehicle][data-sched-day]');
    if (!cell || event.target.closest('.vlink, .sched-pin')) return;
    event.preventDefault();
    drag = { vehicleId: cell.dataset.schedVehicle, from: cell.dataset.schedDay,
      to: cell.dataset.schedDay, moved: false };
    mark();
  });
  box.addEventListener('mouseover', event => {
    if (!drag) return;
    const cell = event.target.closest('[data-sched-vehicle][data-sched-day]');
    if (!cell || cell.dataset.schedVehicle !== drag.vehicleId) return;
    if (cell.dataset.schedDay !== drag.from) drag.moved = true;
    drag.to = cell.dataset.schedDay;
    mark();
  });
  box.addEventListener('mouseup', event => {
    if (!drag) return;
    const { vehicleId, from, to, moved } = drag;
    drag = null;
    clear();
    const [a, b] = [from, to].sort();
    const cell = event.target.closest('[data-sched-vehicle][data-sched-day]');
    openAssignPop(context, { vehicleId,
      from: a,
      // Одна ячейка — неделя по умолчанию; протяжка — ровно как выделено.
      to: moved ? isoAddDays(b, 1) : isoAddDays(a, 7),
      anchor: (cell || event.target.closest('td'))?.getBoundingClientRect() || null });
  });
  box.addEventListener('mouseleave', () => { drag = null; clear(); });
}

// Карточка «Периоды водителей сцепки»: цепочка на 30 дней вперёд —
// периоды, пересменки, постоянный водитель и дыры с кнопкой «Назначить».
// Одна машина — один экран, общий реестр парка остаётся в «На период».
export function vehicleDriversDialog(context, vehicleId) {
  const { state } = context;
  const data = state.data;
  const vehicle = (data.vehicles || []).find(item => item.id === vehicleId);
  if (!vehicle) return;
  const today = new Date().toISOString().slice(0, 10);
  const HORIZON = 30;
  const periods = (data.driverAssignments || [])
    .filter(item => item.vehicle_id === vehicleId)
    .sort((a, b) => String(a.starts_at).localeCompare(String(b.starts_at)));
  const shifts = (data.dispositions || [])
    .filter(item => item.vehicle_id === vehicleId && item.kind === 'shift');
  const futureShiftEnds = shifts
    .filter(item => String(item.ends_at).slice(0, 10) >= today)
    .map(item => String(item.ends_at).slice(0, 10)).sort();
  const dayInfo = day => {
    const period = periods.find(item =>
      String(item.starts_at).slice(0, 10) <= day && String(item.ends_at).slice(0, 10) > day);
    if (period) return period.driver_id
      ? { kind: 'period', name: period.driver_name, id: period.id }
      : { kind: 'empty', id: period.id };
    if (shifts.some(item =>
      String(item.starts_at).slice(0, 10) <= day && String(item.ends_at).slice(0, 10) >= day)) {
      return { kind: 'shift' };
    }
    if (futureShiftEnds.some(end => end <= day)) return { kind: 'gap' };
    return vehicle.driver_name
      ? { kind: 'base', name: vehicle.driver_name } : { kind: 'gap' };
  };
  const segments = [];
  for (let index = 0; index < HORIZON; index += 1) {
    const day = isoAddDays(today, index);
    const info = dayInfo(day);
    const last = segments[segments.length - 1];
    if (last && last.kind === info.kind && last.name === info.name && last.id === info.id) {
      last.len += 1;
    } else segments.push({ start: day, len: 1, ...info });
  }
  const canWrite = (data.user.permissions || []).includes('fleet:write');
  const past = periods.filter(item => String(item.ends_at).slice(0, 10) <= today).slice(-2);
  const range = seg => `${isoShort(seg.start)} → ${isoShort(isoAddDays(seg.start, seg.len - 1))}`;
  const rows = segments.map(seg => {
    if (seg.kind === 'period') {
      return `<div class="vdrv-row">
        <span class="vdrv-dates mono">${range(seg)}</span>
        <b style="flex:1">${escapeHtml(seg.name)}</b>
        <small class="muted">период</small>
        ${canWrite ? `<button class="button ghost small danger" data-vdrv-del="${seg.id}" title="Удалить закрепление">✕</button>` : ''}
      </div>`;
    }
    if (seg.kind === 'empty') {
      return `<div class="vdrv-row vdrv-gap">
        <span class="vdrv-dates mono">${range(seg)}</span>
        <span style="flex:1">🚫 водителя нет · назначено пустым</span>
        ${canWrite ? `<button class="button small" data-vdrv-fill data-from="${seg.start}"
          data-to="${isoAddDays(seg.start, seg.len)}">Назначить</button>
        <button class="button ghost small danger" data-vdrv-del="${seg.id}"
          title="Снять пустоту — вернётся постоянный водитель">✕</button>` : ''}
      </div>`;
    }
    if (seg.kind === 'shift') {
      return `<div class="vdrv-row vdrv-dim">
        <span class="vdrv-dates mono">${range(seg)}</span>
        <span style="flex:1">🔁 пересменка</span></div>`;
    }
    if (seg.kind === 'base') {
      return `<div class="vdrv-row vdrv-dim">
        <span class="vdrv-dates mono">${range(seg)}</span>
        <span style="flex:1">${escapeHtml(seg.name)}</span>
        <small class="muted">постоянный</small></div>`;
    }
    return `<div class="vdrv-row vdrv-gap">
      <span class="vdrv-dates mono">${range(seg)}</span>
      <span style="flex:1">пусто · ${seg.len} дн</span>
      ${canWrite ? `<button class="button small" data-vdrv-fill data-from="${seg.start}"
        data-to="${isoAddDays(seg.start, seg.len)}">Назначить</button>` : ''}
    </div>`;
  }).join('');
  context.showModal(`<h2 style="margin-bottom:2px">📌 Водители сцепки <span class="mono">${escapeHtml(vehicle.plate)}</span></h2>
    <p class="muted" style="margin:0 0 8px">30 дней вперёд. Даты включительно. Фамилия в графике
      стоит только на период закрепления; «пусто» после пересменки — назначьте, кто принимает
      машину, либо оставьте пустым, если некого.</p>
    ${past.length ? `<div class="vdrv-past muted">${past.map(item =>
    `${isoShort(item.starts_at)} → ${isoShort(isoAddDays(item.ends_at, -1))} · ${escapeHtml(item.driver_name)}`)
    .join(' · ')}</div>` : ''}
    <div id="plVehicle"></div><div class="vdrv-list">${rows}</div>
    ${canWrite ? `<div class="modal-actions" style="justify-content:space-between">
      <button type="button" class="button ghost small" data-vdrv-add>+ период</button>
      <button type="button" class="button ghost" data-close>Закрыть</button>
    </div>` : ''}`);
  plCard(document.querySelector('#plVehicle'),'vehicleId',vehicleId);
  const reopen = () => vehicleDriversDialog(context, vehicleId);
  document.querySelectorAll('[data-vdrv-del]').forEach(button =>
    button.addEventListener('click', async () => {
      if (!confirm('Удалить закрепление на период?')) return;
      try {
        await api(`/api/driver-assignments/${button.dataset.vdrvDel}`, { method: 'DELETE' });
        toast('Закрепление удалено');
        await context.onReload();
        reopen();
      } catch (error) { toast(error.message, 'error'); }
    }));
  document.querySelectorAll('[data-vdrv-fill]').forEach(button =>
    button.addEventListener('click', () => {
      context.closeModal();
      openAssignPop(context, { vehicleId,
        from: button.dataset.from, to: button.dataset.to, onDone: reopen });
    }));
  document.querySelector('[data-vdrv-add]')?.addEventListener('click', () => {
    const lastEnd = periods.length
      ? String(periods[periods.length - 1].ends_at).slice(0, 10) : today;
    const from = lastEnd > today ? lastEnd : today;
    context.closeModal();
    openAssignPop(context, { vehicleId, from, to: isoAddDays(from, 14), onDone: reopen });
  });
}

// Асинхронная дорисовка сетки графика во вкладке (данные — /api/driver-schedule).
async function loadResourceSchedule(container, context) {
  const { state } = context;
  const box = container.querySelector('#resScheduleWrap');
  if (!box) return;
  const DAYS = 14;
  const startIso = state.resourceSchedStart ||
    new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
  const endIso = new Date(Date.parse(`${startIso}T00:00:00Z`) + DAYS * 86_400_000)
    .toISOString().slice(0, 10);
  let payload;
  try {
    payload = await api(`/api/driver-schedule?from=${startIso}&to=${endIso}`);
  } catch (error) {
    box.innerHTML = `<p class="muted">${escapeHtml(error.message)}</p>`;
    return;
  }
  const canWrite = (state.data.user.permissions || []).includes('fleet:write');
  const monthEnd = new Date(Date.UTC(state.month.getUTCFullYear(), state.month.getUTCMonth() + 1, 1));
  const today = new Date().toISOString().slice(0, 10);
  const refDay = state.resourceDay ||
    (today >= state.month.toISOString().slice(0, 10) && today < monthEnd.toISOString().slice(0, 10)
      ? today : state.month.toISOString().slice(0, 10));
  const keepLeft = box.scrollLeft;
  const keepTop = box.scrollTop;
  box.innerHTML = buildScheduleTable({ payload, data: state.data,
    view: state.resourceView === 'drivers' ? 'drivers' : 'vehicles', startIso, days: DAYS,
    query: state.resourceQuery || '', filterKind: state.resourceFilter || null,
    refDay, canWrite });
  box.scrollLeft = keepLeft;
  box.scrollTop = keepTop;
  // Кисть состояний: протяжка по дням ставит интервал сразу, без формы.
  // Работает только в виде «по сцепкам» — там ячейка = машина × день.
  if (canWrite && state.resourceView !== 'drivers') {
    wireResourceBrush(container, context);
    bindResourceKeys(() => context);
  }
  // Навесы на сам wrap — один раз: box переживает тихие перерисовки
  // (renderInto с тем же каркасом), повторный навес задваивал бы окошки.
  if (canWrite && !box.dataset.schedWired) {
    box.dataset.schedWired = '1';
    // Закрепление из таблицы (упрощение 15.09, решение руководителя):
    // в виде «по сцепкам» период рисуется ПРОТЯЖКОЙ по дням строки —
    // отпустили мышь, всплыло окошко с фамилией. Одиночный клик — период
    // на неделю от дня. В виде «по водителям» клик открывает прежнюю
    // форму с пресетом (там водителю назначается ТС).
    box.addEventListener('click', event => {
      const pin = event.target.closest('[data-vdrv]');
      if (pin) { vehicleDriversDialog(context, pin.dataset.vdrv); return; }
      if (state.resourceView !== 'drivers') return;
      const cell = event.target.closest('[data-sched-day]');
      if (!cell || event.target.closest('.vlink')) return;
      const from = cell.dataset.schedDay;
      periodAssignDialog(context, {
        driverId: cell.dataset.schedDriver || undefined,
        from, to: isoAddDays(from, 7)
      });
    });
    wireScheduleAssign(box, context);
  }
}

// Явка водителей (контур ОУВ, перенос из v2): отметки за день с
// классификацией причин невыхода — каждый невыход обязан иметь причину.
// Табель за период на основе эффективной явки: строки — водители,
// колонки — дни, в ячейках коды (Я/РВ/В/ОТ/Б/ПР/С/П/·), итоги по кодам.
export async function timesheetDialog(context) {
  const now = new Date();
  let fromIso = `${now.toISOString().slice(0, 8)}01`;
  let toIso = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const render = async () => {
    let payload;
    try {
      payload = await api(`/api/attendance/timesheet?sources=1&from=${fromIso}&to=${toIso}`);
    } catch (error) { toast(error.message, 'error'); return; }
    const { days, rows, codes } = payload;
    const tools=sheetTools(payload);
    const CODE_CLS = { 'Я': 'ts-ok', 'РВ': 'ts-over', 'В': 'ts-off', 'ОТ': 'ts-off',
      'Б': 'ts-bad', 'ПР': 'ts-bad', 'С': 'ts-ok', 'П': '', '·': 'ts-none' };
    const head = days.map(day => `<th>${day.slice(8)}.${day.slice(5, 7)}</th>`).join('');
    const body = rows.map(row => `<tr>
      <th class="sched-name">${escapeHtml(row.name)}
        <small class="muted" style="display:block">${escapeHtml(row.plate || '')}</small></th>
      ${days.map(day => {
        const code = row.days[day] || '·';
        return tools.cell(row,day,CODE_CLS[code]||'',code,codes[code]||code);
      }).join('')}
      <td class="num"><b>${row.totals['Я'] || 0}</b></td>
      <td class="num">${row.totals['РВ'] || 0}</td>
      <td class="num">${(row.totals['ОТ'] || 0) + (row.totals['Б'] || 0)}</td>
      <td class="num ${row.totals['ПР'] ? 'danger' : ''}">${row.totals['ПР'] || 0}</td>
    </tr>`).join('');
    const sumCode = code => rows.reduce((sum, row) => sum + (row.totals[code] || 0), 0);
    context.showModal(`<div class="report printable-block">
      <h2 style="margin-bottom:6px">📋 Табель явки водителей</h2>
      <div class="bi-page ts-page">
      <div class="bi-kpis">
        <div class="metric dept-drv"><span class="l">Водителей</span><span class="v">${rows.length}<small>чел</small></span>
          <span class="d">${days.length} дн в периоде</span></div>
        <div class="metric pos"><span class="l" title="${escapeHtml(codes['Я'] || '')}">Я${codes['Я'] ? ` · ${escapeHtml(codes['Я'])}` : ''}</span><span class="v">${sumCode('Я')}<small>чел·дн</small></span></div>
        <div class="metric warn"><span class="l" title="${escapeHtml(codes['РВ'] || '')}">РВ${codes['РВ'] ? ` · ${escapeHtml(codes['РВ'])}` : ''}</span><span class="v">${sumCode('РВ')}<small>чел·дн</small></span></div>
        <div class="metric"><span class="l">ОТ + Б</span><span class="v">${sumCode('ОТ') + sumCode('Б')}<small>чел·дн</small></span></div>
        <div class="metric ${sumCode('ПР') ? 'neg' : ''}"><span class="l" title="${escapeHtml(codes['ПР'] || '')}">ПР${codes['ПР'] ? ` · ${escapeHtml(codes['ПР'])}` : ''}</span><span class="v">${sumCode('ПР')}<small>чел·дн</small></span></div>
      </div>
      <section class="section dept-drv">
      <div class="sec-h no-print"><span class="st">Табель по дням</span>
        <span class="hint">${Object.entries(codes).map(([code, label]) => `<b>${code}</b> ${label}`).join(' · ')}</span>
        <div class="sec-actions">${rangePickerHtml('tsFrom', 'tsTo', fromIso, toIso, 'период')}</div>
      </div>
      <p class="hint no-print">Нажмите день, чтобы открыть источник и ПЛ. ПЛ — путевой лист · Гр — график · Руч — вручную · Авт — карточка или интервал · ! — требуется проверка</p>
      <section id="plDayDetail" class="no-print" hidden></section>
      <div class="sched-wrap" style="max-height:52vh"><table class="sched-table ts-table">
        <thead><tr><th class="sched-name">Водитель</th>${head}
          <th class="num">Я</th><th class="num">РВ</th><th class="num">ОТ+Б</th><th class="num">ПР</th></tr></thead>
        <tbody>${body}</tbody></table></div>
      </section></div>
      <div class="modal-actions no-print">
        <button type="button" class="button ghost" id="tsPrint">Печать / PDF</button>
        <button type="button" class="button" data-close>Закрыть</button>
      </div></div>`, 'wide printable');
    tools.wire();
    document.getElementById('tsPrint').onclick = () => window.print();
    wireRangePicker(document, 'tsFrom', 'tsTo', (from, to) => {
      fromIso = from; toIso = to; render();
    });
  };
  await render();
}

export async function attendanceDialog(context) {
  let day = new Date().toISOString().slice(0, 10);
  const render = async () => {
    let payload;
    try {
      payload = await api(`/api/attendance?day=${day}`);
    } catch (error) { toast(error.message, 'error'); return; }
    const { summary, reasons, items } = payload;
    const staffingOk = summary.staffing >= summary.staffingTarget;
    // Автоматика закрывает штатное (рейс, отпуск, межвахта) — руками
    // отмечаются только внештатные статусы. Неотмеченные — первыми.
    const orderOfItem = item => item.source === null ? 0 : item.source === 'manual' ? 1 : 2;
    const sorted = [...items].sort((a, b) => orderOfItem(a) - orderOfItem(b) ||
      a.full_name.localeCompare(b.full_name, 'ru'));
    const autoBadge = item => item.source === 'auto'
      ? `<span class="badge ${item.status === 'present' ? (item.overwork ? 'warn' : 'ok') : ''}"
          title="Проставлено системой — ручная отметка перекроет">${item.overwork ? '⚡ ' : ''}авто: ${escapeHtml(item.auto)}${item.overwork ? ' · ↑ФОТ' : ''}</span>`
      : item.source === 'manual' ? '<span class="badge warn" title="Отмечено вручную">вручную</span>' : '';
    const rows = sorted.map(item => `<tr class="${item.source === null ? 'att-unmarked' : ''}">
      <td><strong>${escapeHtml(item.full_name)}</strong>${item.source === null
        ? ' <span class="bi-tag warn" title="Система не закрыла день — нужна отметка">нужна отметка</span>' : ''}</td>
      <td><span class="mono">${escapeHtml(item.vehicle_plate || 'без сцепки')}</span>${item.note ? `
        <small class="muted" style="display:block">${escapeHtml(item.note)}</small>` : ''}</td>
      <td>${autoBadge(item)}</td>
      <td class="att-acts"><button class="button small ${item.source === 'manual' && item.status === 'present' ? '' : 'ghost'}"
        data-att="present" data-driver="${item.driver_id}">✓ Вышел</button>
      <button class="button small ${item.source === 'manual' && item.status === 'absent' ? '' : 'ghost'}"
        data-att="absent" data-driver="${item.driver_id}">✗ Невыход</button>
      <select data-att-reason="${item.driver_id}" style="width:150px">
        <option value="">— причина —</option>
        ${Object.entries(reasons).map(([key, label]) =>
          `<option value="${key}" ${item.source === 'manual' && item.reason === key ? 'selected' : ''}>${label}</option>`).join('')}
      </select></td>
    </tr>`).join('');
    context.showModal(`<h2 style="margin-bottom:6px">Контроль явки
      <small class="muted" style="font-weight:400;font-size:12px"> · ПЛ подтверждает явку. Без ПЛ проверьте ремонт, ожидание машины и причины отсутствия.</small></h2>
      <div class="bi-page att-page">
      <div class="bi-kpis">
        <div class="metric pos"><span class="l">Вышли</span><span class="v">${summary.present}<small>вод</small></span></div>
        <div class="metric ${summary.absent ? 'neg' : ''}"><span class="l">Невыход</span><span class="v">${summary.absent}<small>вод</small></span>
          <span class="d">только с причиной</span></div>
        <div class="metric ${summary.unmarked ? 'warn' : 'pos'}" title="Рейсы, отпуска и межвахты система закрывает сама — отметьте только этих">
          <span class="l">Требуют отметки</span><span class="v">${summary.unmarked}<small>вод</small></span></div>
        ${summary.overwork ? `<div class="metric warn" title="Работа в выходной — повышенная оплата"><span class="l">⚡ В выходной</span>
          <span class="v">${summary.overwork}<small>вод</small></span><span class="d">↑ ФОТ</span></div>` : ''}
        <div class="metric ${staffingOk ? 'pos' : 'neg'}" title="Норматив укомплектованности — 1,45 водителя на сцепку">
          <span class="l">Укомплектованность</span><span class="v">${summary.staffing.toFixed(2)}<small>вод/сц</small></span>
          <span class="d">норматив ${summary.staffingTarget}</span></div>
      </div>
      <section class="section dept-drv">
        <div class="sec-h"><span class="st">Отметки дня</span>
          <span class="hint">неотмеченные — сверху</span>
          <div class="sec-actions">${dayPickerHtml('attDay', day)}
</div></div>
        <div class="sec-b flush"><div class="bi-scroll" style="max-height:50vh"><table class="bi-table att-table">
          <thead><tr><th>Водитель</th><th>Сцепка · примечание</th><th>Автоматика</th><th>Отметка</th></tr></thead>
          <tbody>${rows}</tbody></table></div></div>
      </section>
      </div>
      <div class="modal-actions"><button type="button" class="button" data-close>Закрыть</button></div>`, 'wide');
    wireDayPicker(document, 'attDay', value => { day = value; render(); });
    const mark = async body => {
      try {
        await api('/api/attendance', { method: 'POST', body: JSON.stringify({ ...body, day }) });
        render();
      } catch (error) { toast(error.message, 'error'); }
    };
    document.querySelectorAll('[data-att]').forEach(button => button.onclick = () => {
      const driverId = button.dataset.driver;
      if (button.dataset.att === 'present') {
        const note=prompt('Причина ручной явки (ремонт, ожидание ТС, другая работа)', '');
        if(note!==null)return mark({driverId,status:'present',note:note.trim()});
        return;
      }
      const reason = document.querySelector(`[data-att-reason="${driverId}"]`).value;
      if (!reason) {
        document.querySelector(`[data-att-reason="${driverId}"]`).disabled = false;
        toast('Выберите причину невыхода — без неё отметка не принимается', 'error');
        return;
      }
      mark({ driverId, status: 'absent', reason });
    });
    document.querySelectorAll('[data-att-reason]').forEach(select => select.onchange = () => {
      if (select.value) mark({ driverId: select.dataset.attReason, status: 'absent', reason: select.value });
    });
  };
  await render();
}

const nextDayIso = dayIso => new Date(Date.parse(`${dayIso}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

// Состояние сцепки на день: диспозиция > статус ТС > рейс > без заказа.
export function vehicleStateAt(vehicle, data, dayIso) {
  // РЕЙС ГЛАВНЕЕ ДИСПОЗИЦИИ (27.08.2026). Раньше приоритет был у интервала,
  // и машина, которая весь день едет, показывалась «в ремонте» только из-за
  // ремонта, назначенного на вечер. Отсюда же расходились цифры: ресурс
  // считал «в работе 88», дашборд — «можно задействовать 102».
  // Занятость рейсом считаем по пересечению суток — той же меркой, что и
  // дашборд, иначе счётчики снова разъедутся.
  const dayStart = Date.parse(`${dayIso}T00:00:00Z`);
  const dayCeil = dayStart + 86_400_000;
  const overlapMs = item => Math.min(Date.parse(item.ends_at), dayCeil) -
    Math.max(Date.parse(item.starts_at), dayStart);
  const disposition = (data.dispositions || [])
    .filter(item => item.vehicle_id === vehicle.id &&
      Date.parse(item.starts_at) < dayCeil && Date.parse(item.ends_at) > dayStart)
    .sort((a, b) => overlapMs(b) - overlapMs(a))[0];
  const onTrip = data.trips.some(trip => trip.vehicle_id === vehicle.id && trip.status !== 'rejected' &&
    tripBusyFromMs(trip) < dayCeil && tripBusyUntilMs(trip) > dayStart);
  // Машина в рейсе — «в работе», а назначенный на тот же день интервал
  // остаётся пометкой: он важен (вечером она встанет), но не отменяет того,
  // что сейчас она везёт груз.
  if (onTrip) return { ...kindMeta('work'), pendingKind: disposition?.kind || null };
  if (disposition) return kindMeta(disposition.kind);
  if (vehicle.status === 'out') return kindMeta('out');
  if (vehicle.status === 'repair') return kindMeta('repair');
  if (vehicle.status === 'no_driver' || !vehicle.driver_name) return kindMeta('no_driver');
  // Назначенный БУДУЩИЙ рейс (план или проведённый заранее) — машина не
  // «без заказа», она ждёт свой рейс (кейс т553ве58: выгрузилась 03.09,
  // следующий рейс 05.09 — а ресурс вешал «без заказа»).
  const nextTrip = data.trips
    .filter(trip => trip.vehicle_id === vehicle.id && ['plan', 'run'].includes(trip.status) &&
      Date.parse(trip.starts_at) >= dayCeil)
    .sort((a, b) => a.starts_at.localeCompare(b.starts_at))[0];
  if (nextTrip) return { ...kindMeta('pending'), nextTripAt: nextTrip.starts_at };
  return kindMeta('idle');
}

// Задания ресурсника: машины, по которым на выбранную дату нет ни заказа,
// ни заполненной диспозиции — по каждой нужно либо дать заказ (логисту),
// либо оформить причину простоя. Давно простаивающие — сверху.
function renderResourceTasks(container, context, refDay, withState) {
  const { state } = context;
  const data = state.data;
  // Подсветка заданий, которые иначе живут «на словах»: телефоны водителей
  // (без них карточка звонка не опознаёт звонящего), брошенная явка и
  // машины, зависшие после окончания ремонта/подмены.
  const tasksNowMs = Date.now();
  const phones = (data.drivers || []).filter(item => !item.dismissed_at);
  const phoneFilled = phones.filter(item => String(item.phone || '').trim()).length;
  const attLastDay = data.attendanceLastDay || null;
  const attGapDays = attLastDay
    ? Math.floor((tasksNowMs - Date.parse(`${attLastDay}T00:00:00Z`)) / 86_400_000) : null;
  const hangingAfterDispo = (data.dispositions || []).filter(item =>
    ['repair', 'no_driver', 'shift'].includes(item.kind) &&
    Date.parse(item.ends_at) < tasksNowMs && tasksNowMs - Date.parse(item.ends_at) < 3 * 86_400_000 &&
    !(data.trips || []).some(trip => trip.vehicle_id === item.vehicle_id &&
      ['plan', 'run'].includes(trip.status) && Date.parse(trip.ends_at) > Date.parse(item.ends_at)) &&
    !(data.dispositions || []).some(other => other.vehicle_id === item.vehicle_id &&
      other.id !== item.id && Date.parse(other.starts_at) >= Date.parse(item.ends_at)));
  const adminTasks = [];
  if (phones.length && phoneFilled < phones.length * 0.9) {
    adminTasks.push(`<div class="list-item" style="padding:6px 9px">
      <span style="flex:1;min-width:0"><strong>📞 Телефоны водителей: ${phoneFilled} из ${phones.length}</strong>
        <small class="muted" style="display:block">Без телефона карточка звонка не опознаёт водителя —
          вопросы и SLA не работают. Заполняйте в справочнике водителей.</small></span>
      <button class="button small" id="taskPhones">Открыть</button>
    </div>`);
  }
  if (attGapDays === null || attGapDays > 1) {
    adminTasks.push(`<div class="list-item" style="padding:6px 9px">
      <span style="flex:1;min-width:0"><strong>📋 Явка не велась ${attGapDays === null ? 'ни разу' : `${attGapDays} дн`}</strong>
        <small class="muted" style="display:block">Загрузите ПЛ из 1С и проверьте оставшиеся дни без отметок.</small></span>
      <button class="button small" id="taskAttendance">Отметить</button>
    </div>`);
  }
  for (const item of hangingAfterDispo.slice(0, 4)) {
    const vehicle = (data.vehicles || []).find(v => v.id === item.vehicle_id);
    if (!vehicle) continue;
    adminTasks.push(`<div class="list-item" style="padding:6px 9px">
      <span style="flex:1;min-width:0"><strong>⏰ <span class="mono vlink" data-vinfo="${vehicle.id}">${escapeHtml(vehicle.plate)}</span>:
        ${item.kind === 'repair' ? 'ремонт' : item.kind === 'shift' ? 'пересменка' : 'подмена'} закончился ${formatDateTime(item.ends_at)}</strong>
        <small class="muted" style="display:block">Рейса после нет — машина вышла? Продлите интервал
          или передайте логисту в работу.</small></span>
    </div>`);
  }
  const midpoint = Date.parse(`${refDay}T12:00:00Z`);
  const tasks = withState
    .filter(({ stateNow }) => stateNow.kind === 'idle' || stateNow.kind === 'no_driver')
    .map(({ vehicle, stateNow }) => {
      // Незаполненная диспозиция: состояние вычислено из карточки/простоя,
      // но интервального объяснения в календаре нет.
      const dayStart = Date.parse(`${refDay}T00:00:00Z`);
      const hasDisposition = (data.dispositions || []).some(item =>
        item.vehicle_id === vehicle.id &&
        Date.parse(item.starts_at) < dayStart + 86_400_000 &&
        Date.parse(item.ends_at) > dayStart);
      if (hasDisposition) return null;
      const lastTrip = data.trips
        .filter(trip => trip.vehicle_id === vehicle.id && trip.status !== 'rejected' &&
          tripBusyUntilMs(trip) <= midpoint)
        .sort((a, b) => b.ends_at.localeCompare(a.ends_at))[0];
      const idleMs = lastTrip ? midpoint - tripBusyUntilMs(lastTrip) : null;
      return { vehicle, stateNow, lastTrip, idleMs };
    })
    .filter(Boolean)
    .sort((a, b) => (b.idleMs ?? Infinity) - (a.idleMs ?? Infinity));

  const idleLabel = ms => {
    if (ms == null) return 'без рейсов в данных';
    const days = Math.floor(ms / 86_400_000);
    return days >= 1 ? `простой ${days} дн` : `простой ${Math.max(1, Math.floor(ms / 3_600_000))} ч`;
  };

  // Дыры по водителям на ближайшую неделю: у машины нет действующего
  // водителя на день (постоянный отсутствует/на межвахте и периодной
  // подмены нет) — задание «назначить водителя на ТС».
  const noDriverTasks = [];
  const planned = data.driverAssignments || [];
  for (const vehicle of data.vehicles.filter(item => item.status === 'work')) {
    let gapFrom = null;
    let gapTo = null;
    for (let offset = 0; offset < 7; offset += 1) {
      const dayMs = Date.parse(`${refDay}T00:00:00Z`) + offset * 86_400_000;
      const iso = new Date(dayMs).toISOString().slice(0, 10);
      const midMs = dayMs + 43_200_000;
      const periodHolder = planned.some(item => item.vehicle_id === vehicle.id &&
        Date.parse(item.starts_at) <= midMs && Date.parse(item.ends_at) > midMs);
      if (periodHolder) continue;
      const perm = (data.drivers || []).find(driver => driver.vehicle_id === vehicle.id);
      const permAway = !perm ||
        (perm.absent_from && perm.absent_to &&
          Date.parse(perm.absent_from) <= midMs && Date.parse(perm.absent_to) >= midMs) ||
        shiftStateAt(perm, iso)?.rest ||
        planned.some(item => item.driver_id === perm.id && item.vehicle_id !== vehicle.id &&
          Date.parse(item.starts_at) <= midMs && Date.parse(item.ends_at) > midMs);
      if (permAway) {
        if (!gapFrom) gapFrom = iso;
        gapTo = new Date(dayMs + 86_400_000).toISOString().slice(0, 10);
      }
    }
    if (gapFrom) noDriverTasks.push({ vehicle, gapFrom, gapTo });
  }

  // Колонка решений: не «вся картина, ищите сами», а список того, что
  // сегодня требует действия. Каждая строка закрывается одним кликом.
  const nowMs = Date.now();
  const soonMs = nowMs + 36 * 3_600_000;
  // Выходят из ремонта в ближайшие сутки-полтора: машину пора планировать.
  const fromRepair = (data.dispositions || []).filter(item =>
    ['repair', 'no_driver'].includes(item.kind) &&
    Date.parse(item.ends_at) > nowMs && Date.parse(item.ends_at) <= soonMs)
    .map(item => ({ item, vehicle: (data.vehicles || []).find(v => v.id === item.vehicle_id) }))
    .filter(row => row.vehicle);
  // Перегоны, где что-то встало: задание не отправлено или машина опаздывает.
  const transferAlerts = (data.dispositions || []).filter(item => item.kind === 'transfer' &&
    !item.arrived_at && (!item.driver_notified_at || Date.parse(item.ends_at) < nowMs - 2 * 3_600_000));
  // Водители на межвахте, за которыми закреплена машина без подмены.
  // Конфликт данных: машина в рейсе, и на тот же день висит интервал
  // недоступности. Раньше такие случаи прятались — состояние показывалось
  // по интервалу, и «в работе» было занижено на 10 машин.
  const dayStartMs = Date.parse(`${refDay}T00:00:00Z`);
  const dayCeilMs = dayStartMs + 86_400_000;
  const conflicts = [];
  for (const vehicle of (data.vehicles || []).filter(item => item.status === 'work')) {
    const trip = (data.trips || []).find(item => item.vehicle_id === vehicle.id &&
      item.status !== 'rejected' && tripBusyFromMs(item) < dayCeilMs && tripBusyUntilMs(item) > dayStartMs);
    if (!trip) continue;
    const item = (data.dispositions || []).find(entry => entry.vehicle_id === vehicle.id &&
      entry.kind !== 'transfer' && Date.parse(entry.starts_at) < dayCeilMs &&
      Date.parse(entry.ends_at) > dayStartMs);
    if (item) conflicts.push({ vehicle, item, trip });
  }

  const restingDrivers = (data.drivers || []).filter(driver => {
    if (!driver.vehicle_id || !driver.shift_on || !driver.shift_off) return false;
    const rest = shiftStateAt(driver, refDay)?.rest;
    if (!rest) return false;
    return !(data.driverAssignments || []).some(item => item.vehicle_id === driver.vehicle_id &&
      Date.parse(item.starts_at) <= nowMs && Date.parse(item.ends_at) > nowMs);
  });
  // Отпускники/больные с закреплённой машиной без подмены (разбор 19.11,
  // кейс о940оо58 и систематика: Серков/Танцырев/Рожнов) — та же боль,
  // что межвахта без подмены, но по статусу карточки.
  const absentDrivers = (data.drivers || []).filter(driver => {
    if (!driver.vehicle_id || !['vacation', 'sick'].includes(driver.status)) return false;
    return !(data.driverAssignments || []).some(item => item.vehicle_id === driver.vehicle_id &&
      Date.parse(item.starts_at) <= nowMs && Date.parse(item.ends_at) > nowMs);
  });

  // Плашка (решение руководителя 28.09): панель по умолчанию свёрнута в
  // узкую полоску с числом — гант Ресурса получает всю ширину; клик
  // разворачивает, выбор запоминается на этом устройстве.
  let collapsed = true;
  try { collapsed = localStorage.getItem('plResTasks') !== 'open'; } catch { /* приватный режим */ }
  container.classList.toggle('collapsed', collapsed);
  const toggleBtn = (label, title) =>
    `<button class="side-collapse ${tasks.length ? 'warn' : ''}" id="resTasksToggle" title="${title}">${label}</button>`;
  if (collapsed) {
    container.innerHTML = toggleBtn(`⚠ ${tasks.length}`,
      `Что требует решения: ${tasks.length} — клик развернёт панель`) +
      `<div class="side-vlabel">Требует решения</div>`;
    container.querySelector('#resTasksToggle').onclick = () => {
      try { localStorage.setItem('plResTasks', 'open'); } catch { /* некритично */ }
      renderResourceTasks(container, context, refDay, withState);
    };
    return;
  }
  container.innerHTML = toggleBtn('⟩ Свернуть', 'Свернуть панель в плашку') +
    `<h2>Что требует решения</h2>
    <p class="muted">На ${refDay.split('-').reverse().join('.')} — по одному действию на строку.</p>
    <div class="bi-kpis res-side-kpis">
      <div class="metric ${tasks.length ? 'warn' : 'pos'}"><span class="l">Требуют внимания</span>
        <span class="v">${tasks.length}<small>маш</small></span></div>
      <div class="metric dept-drv"><span class="l">Всего в парке</span>
        <span class="v">${withState.length}<small>маш</small></span></div>
    </div>
    ${adminTasks.length ? `<div class="task-sec"><b>📌 Задания руководителя (${adminTasks.length})</b>
      <div class="list" style="margin-top:6px">${adminTasks.join('')}</div>
    </div>` : ''}
    ${conflicts.length ? `<div class="task-sec"><b>⚠ Рейс и интервал в один день (${conflicts.length})</b>
      <p class="muted" style="margin:4px 0">Машина едет, но на этот же день оформлен ремонт,
        пересменка или «без водителя». Либо интервал пора закрыть, либо рейс нужно переносить.</p>
      <div class="list" style="margin-top:6px">${conflicts.slice(0, 8).map(row => `
        <div class="list-item" style="flex-wrap:wrap">
          <span style="flex:1;min-width:0"><strong class="mono">${escapeHtml(row.vehicle.plate)}</strong>
            <small class="muted" style="display:block">${escapeHtml(kindMeta(row.item.kind).label)}
              ${formatDateTime(row.item.starts_at)} — ${formatDateTime(row.item.ends_at)}
              ${row.item.note ? ` · ${escapeHtml(row.item.note)}` : ''}</small>
            <small class="muted" style="display:block">рейс: ${escapeHtml(row.trip.from_name || '')}
              → ${escapeHtml(row.trip.to_name || '')} · до ${formatDateTime(row.trip.ends_at)}</small></span>
          <span style="display:flex;gap:5px">
            <button class="button ghost small" data-vinfo="${row.vehicle.id}" title="Карточка сцепки">🚛</button>
            <button class="button ghost small danger" data-conflict-drop="${row.item.id}"
              title="Убрать интервал — рейс останется">✕ интервал</button>
          </span>
        </div>`).join('')}</div></div>` : ''}
    ${transferAlerts.length ? `<div class="task-sec"><b>🚚 Перегоны без движения (${transferAlerts.length})</b>
      <div class="list" style="margin-top:6px">${transferAlerts.slice(0, 6).map(item => `
        <div class="list-item" style="flex-wrap:wrap">
          <span style="flex:1;min-width:0"><strong class="mono">${escapeHtml(item.vehicle_plate)}</strong>
            <small class="muted" style="display:block">→ ${escapeHtml(item.to_name || '')}
              · ${item.driver_notified_at ? 'опаздывает' : 'задание водителю не отправлено'}</small></span>
          <button class="button ghost small" data-vinfo="${item.vehicle_id}">🚛</button>
        </div>`).join('')}</div></div>` : ''}
    ${fromRepair.length ? `<div class="task-sec"><b>🔧 Освобождаются в ближайшие сутки (${fromRepair.length})</b>
      <div class="list" style="margin-top:6px">${fromRepair.slice(0, 6).map(row => `
        <div class="list-item" style="flex-wrap:wrap">
          <span style="flex:1;min-width:0"><strong class="mono">${escapeHtml(row.vehicle.plate)}</strong>
            <small class="muted" style="display:block">${row.item.kind === 'repair' ? 'из ремонта' : 'ждёт водителя'}
              до ${formatDateTime(row.item.ends_at)}${row.item.note ? ` · ${escapeHtml(row.item.note)}` : ''}</small></span>
          <button class="button small" data-task-load="${row.vehicle.id}"
            title="Сообщить планированию: сцепка освобождается, нужна загрузка">Запросить загрузку</button>
        </div>`).join('')}</div></div>` : ''}
    ${restingDrivers.length ? `<div class="task-sec"><b>🛏 Водители на межвахте без подмены (${restingDrivers.length})</b>
      <div class="list" style="margin-top:6px">${restingDrivers.slice(0, 6).map(driver => {
    const vehicle = (data.vehicles || []).find(v => v.id === driver.vehicle_id);
    return `<div class="list-item" style="flex-wrap:wrap">
          <span style="flex:1;min-width:0"><strong>${escapeHtml(driver.full_name)}</strong>
            <small class="muted" style="display:block">сцепка ${escapeHtml(vehicle?.plate || '—')}
              · вахта ${driver.shift_on}/${driver.shift_off}</small></span>
          <button class="button small" data-task-assign-driver="${driver.vehicle_id}"
            data-gap-from="${refDay}" data-gap-to="${new Date(Date.parse(`${refDay}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10)}"
            title="Назначить подменного водителя на период">Подменный</button>
        </div>`;
  container.querySelector('#taskPhones')?.addEventListener('click', () => context.openDrivers?.());
  container.querySelector('#taskAttendance')?.addEventListener('click', () => attendanceDialog(context));

  }).join('')}</div></div>` : ''}
    ${absentDrivers.length ? `<div class="task-sec"><b>🌴 Отпуск/больничный с машиной без подмены (${absentDrivers.length})</b>
      <div class="list" style="margin-top:6px">${absentDrivers.slice(0, 6).map(driver => {
    const vehicle = (data.vehicles || []).find(v => v.id === driver.vehicle_id);
    return `<div class="list-item" style="flex-wrap:wrap">
          <span style="flex:1;min-width:0"><strong>${escapeHtml(driver.full_name)}</strong>
            <small class="muted" style="display:block">сцепка ${escapeHtml(vehicle?.plate || '—')}
              · ${driver.status === 'sick' ? 'больничный' : 'отпуск'}${driver.absent_to ? ` до ${String(driver.absent_to).slice(0, 10)}` : ''}</small></span>
          <button class="button small" data-task-assign-driver="${driver.vehicle_id}"
            data-gap-from="${refDay}" data-gap-to="${new Date(Date.parse(`${refDay}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10)}"
            title="Назначить подменного водителя на период">Подменный</button>
        </div>`;
  }).join('')}</div></div>` : ''}
    ${noDriverTasks.length ? `<div class="task-sec"><b>👤 Назначить водителя на ТС (${noDriverTasks.length})</b>
      <div class="list" style="margin-top:6px">${noDriverTasks.slice(0, 8).map(task => `
        <div class="list-item" style="padding:6px 9px">
          <span style="flex:1;min-width:0"><strong class="mono">${escapeHtml(task.vehicle.plate)}</strong>
            <small class="muted" style="display:block">без водителя ${task.gapFrom.split('-').reverse().slice(0, 2).join('.')} → ${task.gapTo.split('-').reverse().slice(0, 2).join('.')}
              ${task.vehicle.driver_name ? `· постоянный: ${escapeHtml(task.vehicle.driver_name)}` : '· постоянного нет'}</small></span>
          <button class="button small" data-task-assign-driver="${task.vehicle.id}"
            data-gap-from="${task.gapFrom}" data-gap-to="${task.gapTo}"
            title="Периодное закрепление подменного водителя на эти даты">Назначить</button>
        </div>`).join('')}${noDriverTasks.length > 8 ? `<p class="muted">…и ещё ${noDriverTasks.length - 8}</p>` : ''}</div></div>` : ''}
    <div class="list">${tasks.map(({ vehicle, stateNow, lastTrip, idleMs }) => `
      <div class="list-item pipe-mine" style="flex-wrap:wrap">
        <span style="flex:1;min-width:0">
          <strong class="mono">${escapeHtml(vehicle.plate)}</strong>
          <span style="color:${stateNow.color};font-size:var(--fs-xs);font-weight:700"> · ${stateNow.label}</span>
          <small class="muted" style="display:block">${escapeHtml(vehicle.driver_name || 'без водителя')} · ${idleLabel(idleMs)}</small>
          ${lastTrip ? `<small class="muted" style="display:block">последний рейс: ${escapeHtml(lastTrip.to_point || lastTrip.to_name)} · ${formatDateTime(lastTrip.ends_at)}</small>` : ''}
        </span>
        <span style="display:flex;gap:5px">
          ${stateNow.kind === 'idle' ? `<button class="button small" data-task-load="${vehicle.id}"
            title="Авто-сообщение планированию: сцепка свободна, подберите заявку">Запросить загрузку</button>` : ''}
          <button class="button ghost small" data-task-transfer="${vehicle.id}"
            title="Перегон порожним: под погрузку, на базу, в ремонт, на пересменку">🚚 Перегон</button>
          <button class="button ghost small" data-task-disposition="${vehicle.id}">Диспозиция</button>
        </span>
      </div>`).join('') || '<p class="muted">Все машины при деле: у каждой есть заказ или оформленный простой.</p>'}
    </div>`;

  container.querySelector('#resTasksToggle').onclick = () => {
    try { localStorage.setItem('plResTasks', 'closed'); } catch { /* некритично */ }
    renderResourceTasks(container, context, refDay, withState);
  };
  container.querySelectorAll('[data-task-assign-driver]').forEach(button =>
    button.addEventListener('click', () => periodAssignDialog(context, {
      vehicleId: button.dataset.taskAssignDriver,
      from: button.dataset.gapFrom, to: button.dataset.gapTo
    })));
  container.querySelectorAll('[data-conflict-drop]').forEach(button =>
    button.addEventListener('click', async () => {
      if (!confirm('Убрать интервал недоступности? Рейс останется на месте.')) return;
      try {
        await api(`/api/dispositions/${button.dataset.conflictDrop}`, { method: 'DELETE' });
        toast('Интервал убран');
        await context.onReload();
      } catch (error) { toast(error.message, 'error'); }
    }));
  container.querySelectorAll('[data-task-transfer]').forEach(button =>
    button.addEventListener('click', () => {
      const vehicle = (context.state.data.vehicles || [])
        .find(item => item.id === button.dataset.taskTransfer);
      if (vehicle) transferDialog(vehicle, context.state.data, context);
    }));
  container.querySelectorAll('[data-task-disposition]').forEach(button =>
    button.addEventListener('click', () => context.openDisposition(null, {
      vehicle_id: button.dataset.taskDisposition,
      // Сутки refDay в часовом поясе предприятия, а не UTC.
      starts_at: fromLocalInput(`${refDay}T00:00`),
      ends_at: fromLocalInput(`${nextDayIso(refDay)}T00:00`)
    })));
  // Замыкание задания: запрос загрузки уходит продажам авто-сообщением
  // (им придёт тост со звуком), сцепку подберут в «Потребности от логистики».
  container.querySelectorAll('[data-task-load]').forEach(button =>
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await api(`/api/vehicles/${button.dataset.taskLoad}/request-load`, { method: 'POST' });
        toast('Планирование уведомлено — запрос загрузки отправлен');
      } catch (error) {
        button.disabled = false;
        toast(error.message, 'error');
      }
    }));
}

// Вид «График» — главный вид вкладки Ресурс. Сессия 4 (11.10): график
// живёт НАТИВНО в планере, без iframe. Узел с разметкой страницы
// создаётся ОДИН раз и хранится в document.body (#schedKeeper, скрыт),
// во вкладку лишь переставляется: schedule.js навешивает слушатели при
// единственной загрузке, и переключения видов их не убивают. Страница
// /schedule остаётся рабочей страховкой (тот же фрагмент и скрипт).
let scheduleKeeperPromise = null;
function ensureScheduleKeeper() {
  if (scheduleKeeperPromise) return scheduleKeeperPromise;
  scheduleKeeperPromise = (async () => {
    if (!document.getElementById('schedCss')) {
      const link = document.createElement('link');
      link.id = 'schedCss';
      link.rel = 'stylesheet';
      link.href = '/schedule.css';
      document.head.appendChild(link);
    }
    const keeper = document.createElement('div');
    keeper.id = 'schedKeeper';
    keeper.className = 'schedview embed';
    keeper.dataset.native = '1';
    keeper.hidden = true;
    document.body.appendChild(keeper);
    const res = await fetch('/schedule/fragment', { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`График не загрузился (${res.status})`);
    keeper.innerHTML = await res.text();
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/schedule.js';
      script.onload = resolve;
      script.onerror = () => reject(new Error('schedule.js не загрузился'));
      document.body.appendChild(script);
    });
    return keeper;
  })();
  scheduleKeeperPromise.catch(() => {
    document.getElementById('schedKeeper')?.remove();
    scheduleKeeperPromise = null; // следующий заход попробует заново
  });
  return scheduleKeeperPromise;
}
// Парковка перед чужими перерисовками: узел возвращается в body скрытым,
// иначе container.innerHTML соседнего вида снесёт живой график.
export function parkScheduleKeeper() {
  const keeper = document.getElementById('schedKeeper');
  if (keeper) {
    keeper.hidden = true;
    if (keeper.parentElement !== document.body) document.body.appendChild(keeper);
  }
}
// Период показателей независим от горизонта редактирования графика.
function coveragePanel(container, state, defaultDay) {
  const panel = container.querySelector('[data-resource-coverage]');
  if (!panel) return;
  if (!panel.childElementCount) {
    panel.innerHTML = `<span class="resctl-group">
      <label>С <input type="date" data-start></label>
      <label>по <input type="date" data-end></label>
      <button class="button small ghost" type="button">Рассчитать</button>
    </span><output aria-live="polite"></output>`;
    const a = panel.querySelector('[data-start]'), b = panel.querySelector('[data-end]');
    for (const input of [a, b]) input.oninput = () => {
      panel.dataset.editing = 'yes';
      panel.currentCoverage = null;
      panel.querySelector('output').textContent = 'Нажмите «Рассчитать» для выбранного периода';
    };
    panel.querySelector('button').onclick = () => {
      delete panel.dataset.editing;
      state.coverageFrom = a.value;
      state.coverageTo = b.value;
      loadCoverage(panel, a.value, b.value);
    };
  }
  if (panel.dataset.editing) return;
  const a = panel.querySelector('[data-start]'), b = panel.querySelector('[data-end]');
  a.value = state.coverageFrom ?? defaultDay;
  b.value = state.coverageTo ?? defaultDay;
  loadCoverage(panel, a.value, b.value);
}

async function loadCoverage(panel, from, to) {
  const out = panel.querySelector('output');
  const request = Symbol();
  panel.currentCoverage = request;
  if (!from || !to || to < from || Date.parse(to) - Date.parse(from) >= 62 * 86400000) {
    out.textContent = 'Выберите от 1 до 62 дней включительно';
    return;
  }
  if (!out.childElementCount || panel.dataset.period !== from + to) out.textContent = 'Расчёт показателей…';
  panel.dataset.period = from + to;
  try {
    const r = await api(`/api/resource-coverage?from=${from}&to=${to}`);
    if (request !== panel.currentCoverage) return;
    const pct = value => value == null ? '—' : (value * 100).toFixed(2).replace('.', ',') + '%';
    if (!r.days) {
      out.textContent = 'Нет прошедших или текущих дней в выбранном периоде';
      return;
    }
    out.innerHTML = `<span title="Укомплектованные часы / исправные часы">КВЛ <b>${pct(r.kvl)}</b></span>
      <span title="Оценка численности по табелю. Не показывает число свободных водителей.">Обеспеченность водителями <b>${pct(r.coverage)}</b></span>
      <small>Я + РВ · ${r.present} / ${r.techDays.toFixed(2).replace('.', ',')} испр. машино-суток · ${r.days} дн. МСК</small>`;
  } catch (error) {
    if (request === panel.currentCoverage) out.textContent = error.message;
  }
}

const coverageHtml = '<div class="sec-h resource-coverage" data-resource-coverage></div>';
const moscowDay = () => new Date(Date.now() + 10800000).toISOString().slice(0, 10);

function renderScheduleNative(container, context) {
  const { state } = context;
  const html = `<div class="resboard schedwrap res-bi-sched">
    <div class="schedhead sec-h">
      <span class="st">График работы</span><button class="button ghost small" data-home>Обзор</button><span data-pl></span><button class="button small ghost" id="plAtt">Контроль явки</button><button class="button small ghost" id="plSheet">Табель</button>
      <span class="resctl-group">
        <button class="button small" id="resViewSchedule">📋 График</button>
        <button class="button small ghost" id="resViewGantt"
          title="Классический гант ресурса: рейсы, диспозиции, сервисные инструменты (перегон, перецепка, явка, табель)">Гант</button>
      </span>
      ${state.data.user.canAnnulVehicle ? '<a class="button ghost small" href="/fleet-inventory.html">Инвентаризация ТС</a>' : ''}
      ${context.openFleet ? '<button class="button ghost small" id="schedFleet">Справочник ТС</button>' : ''}
      ${context.openDrivers ? `<button class="button ghost small" id="schedDrivers"
        title="Справочник водителей: добавить и уволить, отпуска и больничные, закрепление за сцепками">Водители</button>` : ''}
      <span class="hint schedhint">экипажи · план/факт · пересменки · сверхвахта к доплате — главный инструмент планирования людей</span>
    </div>
    ${coverageHtml}
    <div id="schedSlot"><div class="muted" id="schedLoad">⏳ График загружается…</div></div>
  </div>`;
  if (renderInto(container, html)) {
    container.querySelector('#resViewGantt').onclick = () => {
      parkScheduleKeeper();
      state.resourceView = 'gantt';
      (context.rerenderMain || (() => renderResource(container, context)))();
    };
    container.querySelector('[data-home]').onclick=()=>{state.resourceView='overview';context.rerenderMain()};
    mountPl(container,context);
    container.querySelector('#plAtt').onclick=()=>attendanceDialog(context);
    container.querySelector('#plSheet').onclick=()=>timesheetDialog(context);
    container.querySelector('#schedFleet')?.addEventListener('click',()=>context.openFleet());
    const driversButton = container.querySelector('#schedDrivers');
    if (driversButton) driversButton.onclick = () => context.openDrivers();
  }
  coveragePanel(container, state, state.resourceDay || moscowDay());
  const slot = container.querySelector('#schedSlot');
  if (slot) {
    ensureScheduleKeeper().then(keeper => {
      // Пока грузились, пользователь мог уйти с вида — не вытаскиваем.
      if (!document.body.contains(slot) || state.resourceView !== 'schedule') return;
      container.querySelector('#schedLoad')?.remove();
      if (keeper.parentElement !== slot)       slot.appendChild(keeper);
      if(container.plFacts)document.dispatchEvent(new CustomEvent('planner-pl',{detail:container.plFacts}));
      const wasHidden=keeper.hidden;
      keeper.hidden = false;
      if(wasHidden) window.dispatchEvent(new Event('pegas:fleet'));
    }).catch(error => {
      const note = container.querySelector('#schedLoad');
      if (note) note.textContent = `⚠ ${error.message} — обновите страницу или откройте /schedule`;
    });
  }
  if (context.taskContainer) context.taskContainer.innerHTML = '';
}

export async function renderResource(container, context) {
  const { state, readOnly = false, ganttOnly = false } = context;
  const fullResource = !readOnly && !ganttOnly;
  const data = state.data;
  // Этап 4 перестройки (04.10): старая сетка «По ТС/По водителям»
  // выведена; вкладка открывается с обзора парка.
  // Код сетки остаётся в файле страховкой до стабилизации.
  if (fullResource && !['overview','bills','gantt','schedule'].includes(state.resourceView)) {
    state.resourceView = 'overview';
  }
  const view = fullResource ? state.resourceView : 'gantt';
  if (view === 'schedule') return renderScheduleNative(container, context);
  parkScheduleKeeper();
  if (view==='overview'||view==='bills') return renderHub(container,context,{
    shiftStateAt,attendance:()=>attendanceDialog(context),sheet:()=>timesheetDialog(context),
    inventory:()=>inventoryDialog(context,'resource')
  });
  // Разметка и метрики главного ганта: та же ширина дня, sticky-шапка и колонка,
  // выходные и маркер «сегодня» — ресурс выглядит и ведёт себя как гант.
  const dayWidth = Number(data.settings.general.plannerCellWidth || 44);
  document.documentElement.style.setProperty('--planner-day-width', `${dayWidth}px`);
  const monthEnd = new Date(Date.UTC(state.month.getUTCFullYear(), state.month.getUTCMonth() + 1, 1));
  const days = Math.round((monthEnd - state.month) / 86_400_000);
  const today = moscowDay();
  const monthIso = state.month.toISOString().slice(0, 10);
  const inMonth = today >= monthIso && today < monthEnd.toISOString().slice(0, 10);
  const refDay = state.resourceDay || (inMonth ? today : monthIso);
  const filter = state.resourceFilter || null;
  const todayIndex = Math.floor((Date.now() - state.month.getTime()) / 86_400_000);

  const withState = data.vehicles.map(vehicle => ({
    vehicle, stateNow: vehicleStateAt(vehicle, data, refDay)
  }));
  const counts = {};
  withState.forEach(({ stateNow }) => { counts[stateNow.kind] = (counts[stateNow.kind] || 0) + 1; });
  // Режим фильтрации: состояние на день + текстовый поиск по сцепке.
  const query = (state.resourceQuery || '').toLowerCase();
  const visible = withState
    .filter(({ stateNow }) => !filter || stateNow.kind === filter)
    .filter(({ vehicle }) => !query ||
      `${vehicle.plate} ${vehicle.trailer_plate || ''} ${vehicle.driver_name || ''} ${vehicle.type_name || ''}`
        .toLowerCase().includes(query));

  const badges = DISP_KINDS.map(item =>
    `<button class="dbadge ${filter === item.kind ? 'on' : ''}" data-kind="${item.kind}" style="--dc:${item.color}"
      title="${escapeHtml(item.label)} на ${refDay.split('-').reverse().join('.')} — клик: показать только их">
      <span class="dbl">${item.short}</span><span class="dbn">${counts[item.kind] || 0}</span></button>`).join('');

  const headerDays = Array.from({ length: days }, (_, index) => {
    const date = new Date(Date.UTC(state.month.getUTCFullYear(), state.month.getUTCMonth(), index + 1));
    const weekend = [0, 6].includes(date.getUTCDay());
    return `<div class="day-cell ${weekend ? 'weekend' : ''} ${index === todayIndex ? 'today' : ''}"><strong>${index + 1}</strong>
      <small>${new Intl.DateTimeFormat('ru-RU', { weekday: 'short', timeZone: 'UTC' }).format(date)}</small></div>`;
  }).join('');

  const grid = Array.from({ length: days }, (_, index) => {
    const date = new Date(Date.UTC(state.month.getUTCFullYear(), state.month.getUTCMonth(), index + 1));
    return `<div class="grid-day ${[0, 6].includes(date.getUTCDay()) ? 'weekend' : ''} ${index === todayIndex ? 'today' : ''}"></div>`;
  }).join('');

  const rows = visible.map(({ vehicle, stateNow }) => {
    const monthTrips = data.trips
      .filter(trip => trip.vehicle_id === vehicle.id && trip.status !== 'rejected' &&
        new Date(trip.starts_at) < monthEnd && new Date(trip.ends_at) > state.month);
    const trips = monthTrips.map(trip => {
      const start = Math.max(0, (Date.parse(trip.starts_at) - state.month.getTime()) / 86_400_000);
      const end = Math.min(days, (Date.parse(trip.ends_at) - state.month.getTime()) / 86_400_000);
      const width = Math.max((end - start) * dayWidth - 2, 6);
      const route = `${trip.from_point || trip.from_name}→${trip.to_point || trip.to_name}`;
      // Информативная плашка: маршрут прямо на полосе (когда влезает) и полный
      // тултип — заказчик, времена, статус.
      return `<span class="tripu" style="left:${(start * dayWidth).toFixed(0)}px;width:${width.toFixed(0)}px"
        title="${escapeHtml(route)} · ${escapeHtml(trip.customer_name || 'без заказчика')}
${formatDateTime(trip.starts_at)} → ${formatDateTime(trip.ends_at)}">${width >= 68 ? escapeHtml(route) : ''}</span>`;
    }).join('');
    const bars = (data.dispositions || [])
      .filter(item => item.vehicle_id === vehicle.id &&
        new Date(item.starts_at) < monthEnd && new Date(item.ends_at) > state.month)
      .map(item => {
        const meta = kindMeta(item.kind);
        const start = Math.max(0, (Date.parse(item.starts_at) - state.month.getTime()) / 86_400_000);
        const end = Math.min(days, (Date.parse(item.ends_at) - state.month.getTime()) / 86_400_000);
        return `<span class="dbar" data-disposition="${item.id}"
          style="left:${(start * dayWidth).toFixed(0)}px;width:${Math.max((end - start) * dayWidth - 3, 18).toFixed(0)}px;background:${meta.color}"
          title="${meta.label} · ${formatDateTime(item.starts_at)} → ${formatDateTime(item.ends_at)}${item.note ? `
${escapeHtml(item.note)}` : ''}"><b>${meta.short}</b>${item.note ? ` · ${escapeHtml(item.note)}` : ''}</span>`;
      }).join('');
    // Занятость за месяц — сразу видно недогруженные сцепки.
    const busyDays = Math.min(days, Math.round(monthTrips.reduce((sum, trip) =>
      sum + (Math.min(monthEnd, new Date(trip.ends_at)) - Math.max(state.month, new Date(trip.starts_at))) / 86_400_000, 0)));
    // Лента водителей (решение руководителя 15.09): фамилия — в ячейках
    // на период закрепления. Периодное закрепление главнее постоянного;
    // после пересменки, которая заканчивается сегодня или позже, дни без
    // назначенного периода — ПУСТЫЕ с подсветкой «нет водителя»: ресурсник
    // обязан явно закрепить следующего. Прошлые пересменки историю не гасят.
    const dayIso = index => new Date(state.month.getTime() + index * 86_400_000).toISOString().slice(0, 10);
    const vehPeriods = (data.driverAssignments || []).filter(item => item.vehicle_id === vehicle.id);
    const futureShiftEnds = (data.dispositions || [])
      .filter(item => item.vehicle_id === vehicle.id && item.kind === 'shift' &&
        String(item.ends_at).slice(0, 10) >= today)
      .map(item => String(item.ends_at).slice(0, 10)).sort();
    const driverAt = day => {
      const period = vehPeriods.find(item =>
        String(item.starts_at).slice(0, 10) <= day && String(item.ends_at).slice(0, 10) > day);
      // Период без водителя — назначенная пустота: рисуется как разрыв.
      if (period) return period.driver_id
        ? { name: period.driver_name, kind: 'period' } : { name: '', kind: 'gap' };
      const shiftEnd = [...futureShiftEnds].reverse().find(end => end <= day);
      if (shiftEnd) return { name: '', kind: 'gap' };
      return vehicle.driver_name ? { name: vehicle.driver_name, kind: 'base' } : { name: '', kind: 'gap' };
    };
    const shortName = full => {
      const parts = String(full).trim().split(/\s+/);
      return parts[0] + (parts[1] ? ` ${parts[1][0]}.` : '');
    };
    const bandSegs = [];
    for (let index = 0; index < days; index += 1) {
      const at = driverAt(dayIso(index));
      const last = bandSegs[bandSegs.length - 1];
      if (last && last.name === at.name && last.kind === at.kind) last.len += 1;
      else bandSegs.push({ start: index, len: 1, ...at });
    }
    const bands = bandSegs.map(seg => {
      const left = (seg.start * dayWidth).toFixed(0);
      const width = Math.max(seg.len * dayWidth - 2, 8).toFixed(0);
      if (seg.kind === 'gap') return `<span class="drv-band drv-gap" data-drvassign="${vehicle.id}"
        data-drvday="${dayIso(seg.start)}" data-drvto="${dayIso(Math.min(seg.start + seg.len, days))}"
        style="left:${left}px;width:${width}px"
        title="Нет назначенного водителя (после пересменки)${readOnly ? '' : ' — кликните, чтобы закрепить на период'}">${seg.len * dayWidth >= 76 ? '⚠ нет водителя' : '⚠'}</span>`;
      return `<span class="drv-band ${seg.kind === 'period' ? 'drv-period' : ''}" data-drvassign="${vehicle.id}"
        data-drvday="${dayIso(seg.start)}" data-drvto="${dayIso(Math.min(seg.start + seg.len, days))}"
        style="left:${left}px;width:${width}px"
        title="${escapeHtml(seg.name)}${seg.kind === 'period' ? ' · закрепление на период' : ' · постоянное закрепление'}${readOnly ? '' : ' — клик: закрепить другого на период'}">${seg.len * dayWidth >= 46 ? escapeHtml(shortName(seg.name)) : ''}</span>`;
    }).join('');
    return `<div class="vehicle-row">
      <div class="vehicle-cell"><span class="vehicle-stripe" style="background:${stateNow.color}"></span>
        <span class="vehicle-title res-vtitle"><strong class="mono vlink" data-vinfo="${vehicle.id}"
          title="Карточка ТС: рейс, простой, ремонт, отметки контролёра">${escapeHtml(vehicle.plate)}</strong>
        <small>${escapeHtml(vehicle.driver_name || 'без водителя')} · <span style="color:${stateNow.color}">${stateNow.label}</span></small>
        <small>${escapeHtml(vehicle.trailer_plate || 'без прицепа')} · ${escapeHtml(vehicle.type_name || '')} · ${monthTrips.length} р. / ${busyDays} дн</small></span>
      </div>
      <div class="track" data-vehicle="${vehicle.id}" style="width:${days * dayWidth}px">
        <div class="track-grid">${grid}</div>${trips}${bars}
        <div class="drv-lane">${bands}</div></div>
    </div>`;
  }).join('');

  const savedScrolls = captureScrolls(container);
  const questions = !fullResource ? [] : questionsForOwner(await loadOpenQuestions(), 'Ресурс');
  // Перегоны порожним: ресурсник должен видеть, кто из парка едет пустым и
  // когда освободится, — иначе машина «пропадает» из планирования.
  const activeTransfers = (data.dispositions || [])
    .filter(item => item.kind === 'transfer' && !item.arrived_at)
    .sort((a, b) => String(a.starts_at).localeCompare(String(b.starts_at)));
  const transfersHtml = activeTransfers.length ? `<section class="section res-transfers">
    <div class="sec-h"><span class="st">🚚 Перегоны порожним</span><span class="bi-tag">${activeTransfers.length}</span>
      <span class="hint">этапы отмечает диспетчер в «Контроле на линии»; после «Прибыл» машина числится в точке назначения</span></div>
    <div class="sec-b flush"><div class="bi-scroll" style="max-height:190px"><table class="bi-table">
      <thead><tr><th>Сцепка</th><th>Водитель</th><th>Маршрут</th><th class="r">км</th>
        <th class="r">Выезд</th><th class="r">Прибытие</th><th>Этап</th><th></th></tr></thead>
      <tbody>${activeTransfers.map(item => {
    const stage = !item.driver_notified_at ? '📋 задание не отправлено'
      : !item.departed_at ? '⏳ ждём выезда' : '🛣 в пути';
    const late = item.departed_at && Date.now() - Date.parse(item.ends_at) > 2 * 3_600_000;
    return `<tr>
      <td><strong class="mono">${escapeHtml(item.vehicle_plate)}</strong></td>
      <td>${escapeHtml(item.driver_name || 'без водителя')}</td>
      <td>${escapeHtml(item.from_label || '—')} → <b>${escapeHtml(item.to_name || '—')}</b>
        ${item.purpose ? `<small class="muted" style="display:block">${escapeHtml(item.purpose)}</small>` : ''}</td>
      <td class="num">${item.empty_km ? `~${Math.round(item.empty_km)}` : '—'}</td>
      <td class="num">${formatDateTime(item.starts_at)}</td>
      <td class="num">${formatDateTime(item.ends_at)}</td>
      <td><span class="bi-tag ${late ? 'neg' : 'warn'}">${stage}${late ? ' · опаздывает' : ''}</span></td>
      <td class="r"><button class="button ghost small" data-vinfo="${item.vehicle_id}"
          title="Карточка сцепки">🚛</button></td>
    </tr>`;
  }).join('')}</tbody></table></div></div>
  </section>` : '';

  const html = `<div class="resboard res-bi" ${readOnly ? 'data-fleet-preview' : ''}>
    <div class="bi-kpis bi-kpis-row res-kpis">
      <div class="metric dept-drv res-total"><span class="l">Сцепок в парке</span>
        <span class="v">${withState.length}<small>маш</small></span>
        <span class="d">${filter || query ? `показано ${visible.length}` : `на ${refDay.split('-').reverse().join('.')}`}</span></div>
      ${badges}${filter ? '<button class="dbadge clear" data-kind="">✕ сброс</button>' : ''}</div>
    ${fullResource ? coverageHtml : ''}
    ${!fullResource ? '' : questionsStripHtml(questions, { title: '📞 Вопросы водителей — ресурсу', compact: true, open: state.resourceQuestionsOpen })}
    ${transfersHtml}
    <section class="section dept-drv res-gantt">
    <div class="sec-h reshead">
      <span class="st">Гант ресурса</span>
      <span class="hint">${readOnly ? 'Только просмотр · рейсы, интервалы и водители' : 'рейсы · интервалы · лента водителей — протяжка по треку оформляет диспозицию'}</span>
      <div class="resctl sec-actions">
        <span class="resctl-group">
          ${dayPickerHtml('resourceDay', refDay, 'день')}
          ${view !== 'gantt' ? dayPickerHtml('resSchedStart',
          state.resourceSchedStart || new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10),
          'график с') : ''}
          <input id="resourceSearch" class="block-search" placeholder="Поиск: тягач, прицеп, водитель"
            value="${escapeHtml(state.resourceQuery || '')}">
          ${filter || query ? `<span class="muted" style="font-size:var(--fs-xs)">показано ${visible.length} из ${withState.length}</span>` : ''}
        </span>
        ${!fullResource ? '' : `<span class="resctl-group">
          ${context.openStats ? '<button class="button ghost small" id="resourceStats" title="Машино-дни, КТГ и выручка по каждой сцепке за месяц">Аналитика</button>' : ''}
          ${context.openDrivers ? '<button class="button ghost small" id="resourceDrivers" title="Справочник водителей: закрепление, отпуска, кто без машины">Водители</button>' : ''}
          <button class="button ghost small" data-home>Обзор</button><span data-pl></span><button class="button ghost small" id="resourceAttendance"
            title="Явка водителей на день: невыход — только с причиной из классификатора">Контроль явки</button>
          <button class="button ghost small" id="resourceTimesheet"
            title="Табель явки за период: Я/РВ/В/ОТ/Б/ПР по каждому водителю, печать">📋 Табель</button>
          <button class="button ghost small" id="resourceDemurrage"
            title="Простой под погрузкой/выгрузкой: случаи сверх норматива и история претензий клиентам">⏳ Простои</button>
          <button class="button ghost small" id="resourceInventory"
            title="Сквозная проверка ресурса: дубли прицепов, забытые машины, висящие рейсы, дыры справочника водителей">🔍 Ревизия</button>
        </span>
        <span class="resctl-group">
          <button class="button ghost small" id="resourceTransfer"
            title="Перегон порожним: отправить машину под погрузку, на базу, в ремонт или на пересменку">🚚 Перегон</button>
        </span>`}
        ${readOnly ? '' : `<span class="resctl-group">
          <button class="button ghost small" id="resourceTrailerMove"
            title="Перецепка прицепа: снять с одного тягача и повесить на другой (или отцепить) — прицеп числится ровно за одной сцепкой">🔗 Перецепка</button>
          <button class="button ghost small" id="resourcePeriod"
            title="Периодные закрепления водителей за ТС: подмены на межвахту, командировки">📌 На период</button>
          ${fullResource ? `
          <button class="button small" id="resourceSchedulePage"
            title="График работы и закрепления — главный инструмент планирования людей: экипажи, план/факт, вахтовые режимы, сверхвахта к доплате; явка, табель и закрепления питаются отсюда">📋 График</button>
          ${state.data.user.canAnnulVehicle ? '<a class="button ghost small" href="/fleet-inventory.html">Инвентаризация ТС</a>' : ''}
      ${context.openFleet ? '<button class="button ghost small" id="resourceFleet" title="Весь парк: карточки, замена водителя и прицепа, планирование">Справочник ТС</button>' : ''}
          ` : ''}
          <button class="button small" id="resourceAdd">+ диспозиция</button>
        </span>`}
      </div>
    </div>
    ${view !== 'gantt' && view !== 'drivers'
    ? brushPaletteHtml(state) : ''}
    ${view === 'gantt' ? `<div class="resscroll">
      <div class="timeline">
        <div class="timeline-head"><div class="vehicle-cell">Сцепка · водитель</div>${headerDays}</div>
        ${rows || '<div class="empty-state">Нет ТС в выбранном состоянии</div>'}
      </div>
    </div>` : `<div class="sched-wrap" id="resScheduleWrap" style="max-height:none">
      <p class="muted" style="padding:10px">⏳ Загружаю график работы…</p>
    </div>`}
    </section>
  </div>`;

  // Разметка не изменилась — DOM не трогаем: без мигания и прыжков.
  const changed = renderInto(container, html);
  if (fullResource) coveragePanel(container, state, refDay);
  if (!changed) {
    restoreScrolls(container, savedScrolls);
    // Каркас тот же, но данные могли смениться (закрепление из окошка,
    // тихое автообновление): график дорисовывается всегда, иначе свежие
    // изменения не видны до перерисовки каркаса.
    if (view !== 'gantt') loadResourceSchedule(container, context);
    return;
  }
  if (fullResource) wireQuestionsStrip(container, context, questions);
  container.querySelector('[data-questions-toggle]')?.addEventListener('toggle', event => {
    state.resourceQuestionsOpen = event.currentTarget.open;
  });
  restoreScrolls(container, savedScrolls);

  // Фокус как в главном ганте: «сегодня −3 дня» при первом показе месяца.
  if (todayIndex >= 0 && todayIndex < days && state.resourceScrolledMonth !== state.month.getTime()) {
    state.resourceScrolledMonth = state.month.getTime();
    const scroller = container.querySelector('.resscroll');
    if (scroller) scroller.scrollLeft = Math.max(0, todayIndex - 3) * dayWidth;
  }

  // Панель заданий сотрудника справа (по аналогии с боковой панелью ганта).
  if (context.taskContainer) renderResourceTasks(context.taskContainer, context, refDay, withState);

  container.querySelectorAll('.dbadge').forEach(button =>
    button.addEventListener('click', () => {
      const kind = button.dataset.kind;
      state.resourceFilter = kind && kind !== filter ? kind : null;
      renderResource(container, context);
    }));
  wireDayPicker(container, 'resourceDay', value => {
    state.resourceDay = value;
    renderResource(container, context);
  });
  wireDayPicker(container, 'resSchedStart', value => {
    state.resourceSchedStart = value;
    renderResource(container, context);
  });
  attachSearch(container.querySelector('#resourceSearch'), value => {
    state.resourceQuery = value;
    return renderResource(container, context);
  });
  // Просмотр заканчивается после фильтров, до команд и обработчиков перетаскивания.
  if (readOnly) return;
  if (fullResource) {
    if (context.openStats) container.querySelector('#resourceStats').onclick = () => context.openStats();
    if (context.openDrivers) container.querySelector('#resourceDrivers').onclick = () => context.openDrivers();
    const home=container.querySelector('[data-home]');
    if(home)home.onclick=()=>{state.resourceView='overview';context.rerenderMain()};
    mountPl(container,context,false,{monthIso,dayWidth});
    container.querySelector('#resourceAttendance').onclick = () => attendanceDialog(context);
    container.querySelector('#resourceTimesheet').onclick = () => timesheetDialog(context);
    container.querySelector('#resourceDemurrage').onclick = () => demurrageDialog(context);
    container.querySelector('#resourceInventory').onclick = () => inventoryDialog(context, 'resource');
    // Перегон из шапки: сначала выбираем сцепку, дальше обычная форма перегона.
    container.querySelector('#resourceTransfer').onclick = () => transferPickVehicleDialog(context);
    container.querySelector('#resourceSchedulePage').onclick = () => {
      state.resourceView = 'schedule';
      (context.rerenderMain || (() => renderResource(container, context)))();
    };
    if (state.resourceView !== 'gantt') loadResourceSchedule(container, context);
    if (context.openFleet) container.querySelector('#resourceFleet').onclick = () => context.openFleet();
  }
  container.querySelector('#resourceTrailerMove').onclick = () => trailerMoveDialog(context);
  container.querySelector('#resourcePeriod').onclick = () => periodAssignDialog(context);
  container.querySelector('#resourceAdd').onclick = () => context.openDisposition(null, {
    vehicle_id: data.vehicles[0]?.id,
    starts_at: fromLocalInput(`${refDay}T00:00`),
    ends_at: fromLocalInput(`${nextDayIso(refDay)}T00:00`)
  });
  // ── Рисование интервалов мышью ──
  // Протяжка по свободным дням трека выделяет период и открывает форму
  // диспозиции с этими датами; перетаскивание края существующего бара
  // меняет его границы (PATCH), клик по середине — открывает правку.
  const dayIso = index => new Date(state.month.getTime() + index * 86_400_000).toISOString().slice(0, 10);
  const dayFromX = (track, clientX) => {
    const rect = track.getBoundingClientRect();
    return Math.max(0, Math.min(days - 1, Math.floor((clientX - rect.left) / dayWidth)));
  };

  container.querySelectorAll('.track[data-vehicle]').forEach(track =>
    track.addEventListener('pointerdown', event => {
      if (event.button !== 0 || event.target.closest('.dbar')) return;
      const startDay = dayFromX(track, event.clientX);
      const box = document.createElement('div');
      box.className = 'draw-select';
      track.appendChild(box);
      let lastDay = startDay;
      const paint = day => {
        const a = Math.min(startDay, day);
        const b = Math.max(startDay, day);
        box.style.left = `${a * dayWidth}px`;
        box.style.width = `${(b - a + 1) * dayWidth}px`;
      };
      paint(startDay);
      const move = ev => { lastDay = dayFromX(track, ev.clientX); paint(lastDay); };
      const up = () => {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        box.remove();
        const a = Math.min(startDay, lastDay);
        const b = Math.max(startDay, lastDay);
        context.openDisposition(null, {
          vehicle_id: track.dataset.vehicle,
          starts_at: fromLocalInput(`${dayIso(a)}T00:00`),
          ends_at: fromLocalInput(`${dayIso(b + 1)}T00:00`)
        });
      };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
    }));

  // Упрощённое закрепление на период (15.09): клик по ленте водителя —
  // диалог с уже заполненными сцепкой и датами сегмента, осталось выбрать
  // водителя и нажать «Закрепить».
  container.querySelectorAll('[data-drvassign]').forEach(band =>
    band.addEventListener('click', () => periodAssignDialog(context, {
      vehicleId: band.dataset.drvassign,
      from: band.dataset.drvday < today ? today : band.dataset.drvday,
      to: band.dataset.drvto
    })));
  container.querySelectorAll('[data-disposition]').forEach(bar => {
    const item = (data.dispositions || []).find(row => row.id === bar.dataset.disposition);
    if (!item) return;
    let resizing = false;
    // Курсор-подсказка у краёв бара.
    bar.addEventListener('pointermove', event => {
      if (resizing) return;
      const rect = bar.getBoundingClientRect();
      const nearEdge = event.clientX - rect.left < 8 || rect.right - event.clientX < 8;
      bar.style.cursor = nearEdge ? 'ew-resize' : 'pointer';
    });
    bar.addEventListener('pointerdown', event => {
      const rect = bar.getBoundingClientRect();
      const edge = event.clientX - rect.left < 8 ? 'left'
        : (rect.right - event.clientX < 8 ? 'right' : null);
      if (event.button !== 0 || !edge) return;
      event.preventDefault();
      event.stopPropagation();
      resizing = true;
      const track = bar.closest('.track');
      const startIdx = Math.max(0, (Date.parse(item.starts_at) - state.month.getTime()) / 86_400_000);
      const endIdx = Math.min(days, (Date.parse(item.ends_at) - state.month.getTime()) / 86_400_000);
      let lastDay = null;
      const move = ev => {
        lastDay = dayFromX(track, ev.clientX);
        if (edge === 'left') {
          const a = Math.min(lastDay, Math.ceil(endIdx) - 1);
          bar.style.left = `${a * dayWidth}px`;
          bar.style.width = `${Math.max((endIdx - a) * dayWidth - 3, 18)}px`;
        } else {
          const b = Math.max(lastDay, Math.floor(startIdx));
          bar.style.width = `${Math.max((b + 1 - startIdx) * dayWidth - 3, 18)}px`;
        }
      };
      const up = async () => {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        setTimeout(() => { resizing = false; }, 0);
        if (lastDay == null) { renderResource(container, context); return; }
        try {
          const body = edge === 'left'
            ? { startsAt: fromLocalInput(`${dayIso(Math.min(lastDay, Math.ceil(endIdx) - 1))}T00:00`) }
            : { endsAt: fromLocalInput(`${dayIso(Math.max(lastDay, Math.floor(startIdx)) + 1)}T00:00`) };
          await api(`/api/dispositions/${item.id}`, { method: 'PATCH', body: JSON.stringify(body) });
          toast('Границы интервала обновлены');
          await context.onReload?.();
        } catch (error) {
          toast(error.message, 'error');
          renderResource(container, context);
        }
      };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
    });
    bar.addEventListener('click', event => {
      if (resizing) { event.stopPropagation(); return; }
      context.openDisposition(item);
    });
  });
}

// Перецепка прицепа: прицеп → тягач-приёмник. Если у приёмника уже есть
// прицеп — обмен (галка) или отцеп его прицепа в свободные. Каждая
// перестановка пишется в журнал — история для экономики и разборов.
async function trailerMoveDialog(context) {
  let pool;
  try {
    pool = await api('/api/trailers');
  } catch (error) { toast(error.message, 'error'); return; }
  const data = context.state.data;
  const vehicles = (data.vehicles || []).filter(vehicle => vehicle.status !== 'out')
    .sort((a, b) => a.plate.localeCompare(b.plate, 'ru'));
  const options = [
    ...pool.attached.map(item => ({ value: item.tp, label: `${item.tp} · сейчас на ${item.plate}` })),
    ...pool.detached.map(item => ({ value: item.tp, label: `${item.tp} · без тягача` }))
  ];
  context.showModal(`<form id="trailerMoveForm">
    <h2>🔗 Перецепка прицепа</h2><div id="plTrailer"></div>
    <p class="muted">Прицеп числится ровно за одной сцепкой. Перестановка снимает его со
      старого тягача и вешает на новый; журнал сохраняет историю.</p>
    <label class="field">Прицеп
      <select name="trailerPlate" required>
        <option value="">— выберите —</option>
        ${options.map(item => `<option value="${escapeHtml(item.value)}">${escapeHtml(item.label)}</option>`).join('')}
      </select></label>
    ${pool.conflicts?.length ? `<details><summary>Нужна сверка · ${pool.conflicts.length}</summary>
      ${pool.conflicts.map(c=>escapeHtml(c.tp+' · '+c.problem)).join('<br>')}</details>` : ''}
    <label class="field">Куда
      <select name="toVehicleId">
        <option value="">🅿 Отцепить (без тягача)</option>
        ${vehicles.map(vehicle => `<option value="${vehicle.id}">${escapeHtml(vehicle.plate)}
          · ${escapeHtml(vehicle.driver_name || 'без водителя')}${String(vehicle.trailer_plate || '').trim()
    ? ` · сейчас с ${escapeHtml(vehicle.trailer_plate)}` : ' · без прицепа'}</option>`).join('')}
      </select></label>
    <label class="checkline"><input type="checkbox" name="swap"> Обменять прицепы
      <small class="muted">— если у приёмника есть свой прицеп, он уедет на прежний тягач;
      без галки прицеп приёмника отцепится в свободные</small></label>
    <label class="field">Причина / примечание<input name="note" maxlength="200"
      placeholder="например: 875 в ремонте — прицеп работать должен"></label>
    <div class="modal-actions">
      <button type="button" class="button ghost" data-close>Отмена</button>
      <button class="button">🔗 Перецепить</button>
    </div></form>`);
  document.querySelector('#trailerMoveForm [name=trailerPlate]').addEventListener('change',event=>
    plCard(document.querySelector('#plTrailer'),'trailer',event.target.value));
  document.getElementById('trailerMoveForm').onsubmit = async event => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    try {
      const result = await api('/api/trailer-move', { method: 'POST', body: JSON.stringify({
        trailerPlate: values.trailerPlate, toVehicleId: values.toVehicleId || null,
        revision: pool.revision, swap: Boolean(values.swap), note: values.note || ''
      }) });
      context.closeModal();
      window.dispatchEvent(new Event('pegas:fleet'));
      toast(`Перецеплено: ${result.moved}`);
      await context.onReload();
    } catch (error) { toast(error.message, 'error'); }
  };
}
