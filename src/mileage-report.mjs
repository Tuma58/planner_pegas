import {settingsObject} from './db.mjs';

// Тело отчёта «Пробеги» (лестница «одометр → кэш → координаты» с
// защитами от сбойных трекеров и залипших одометров): используется
// роутом выше и ежечасным сторожем среднесуточного наката.
export function mileageReport(db, fromDay, toDayExcl, vehicleId = null) {
  const MSK = 3 * 3_600_000;
  const fromMs = Date.parse(fromDay + 'T00:00:00Z') - MSK;
  const toMs = Date.parse(toDayExcl + 'T00:00:00Z') - MSK;
  const periodDays = (toMs - fromMs) / 86_400_000;
  const target = Number(settingsObject(db).calculation?.dailyKmTarget ?? 500) || 500;
  const fleet = db.prepare(`SELECT v.id, v.plate FROM vehicles v
    WHERE v.status='work' ${vehicleId === null ? '' : 'AND v.id=?'} ORDER BY v.plate`).all(...(vehicleId === null ? [] : [vehicleId]));
  const odoAt = db.prepare(`SELECT odo_km FROM vehicle_odometers WHERE vehicle_id=? AND day=?`);
  // Нулевой кэш — не источник: у машины со сбойным трекером дневной
  // кэш забит нулями при живых рейсах (21.10: 35 машин «0 км» при
  // 7–13 рейсах). Пустая сумма проваливает лестницу дальше, к
  // «координатам»; честная стоянка и там даст ноль → «стоянка/нет».
  const cacheKm = vehicleId => {
    let km = 0;
    for (const r of db.prepare(`SELECT day, COALESCE(can_km, km) v FROM vehicle_daily_runs
        WHERE vehicle_id=? AND day >= ? AND day < ?`).all(vehicleId, fromDay, toDayExcl)) {
      km += Number(r.v || 0);
    }
    return km > 0 ? km : null;
  };
  // «По координатам»: плечи рейсов (плановые км выучены из фактических
  // плеч) + порожние подгоны, доля — по времени рейса внутри периода.
  const coordKm = new Map();
  const loadedByVehicle = new Map();
  for (const trip of db.prepare(`SELECT t.vehicle_id, t.gps_km, t.distance_km, t.empty_km,
      t.starts_at, t.on_line_at, t.unloaded_at, t.ends_at,
      (SELECT MIN(s.actual_departure) FROM trip_stops s WHERE s.trip_id=t.id
        AND s.kind='P' AND s.actual_departure IS NOT NULL) dep,
      (SELECT MAX(s.actual_arrival) FROM trip_stops s WHERE s.trip_id=t.id
        AND s.kind='D' AND s.actual_arrival IS NOT NULL) arr
    FROM trips t WHERE t.status IN ('unloaded','done','paid','run')
      ${vehicleId === null ? '' : 'AND t.vehicle_id=?'}
      AND t.starts_at < ? AND COALESCE(t.unloaded_at, t.ends_at) > ?`).all(
    ...(vehicleId === null ? [] : [vehicleId]), new Date(toMs).toISOString(), new Date(fromMs).toISOString())) {
    const ta = Date.parse(trip.starts_at);
    const tb = Date.parse(trip.unloaded_at || trip.ends_at);
    if (Number.isFinite(ta) && Number.isFinite(tb) && tb > ta) {
      const share = Math.max(0, Math.min(toMs, tb) - Math.max(fromMs, ta)) / (tb - ta);
      if (share > 0) {
        coordKm.set(trip.vehicle_id, (coordKm.get(trip.vehicle_id) || 0)
          + (Number(trip.distance_km || 0) + Number(trip.empty_km || 0)) * share);
      }
    }
    const la = Date.parse(trip.dep || trip.on_line_at || '');
    const lb = Date.parse(trip.arr || trip.unloaded_at || trip.ends_at || '');
    if (Number.isFinite(la) && Number.isFinite(lb) && lb > la) {
      const overlap = Math.max(0, Math.min(toMs, lb) - Math.max(fromMs, la));
      if (overlap) {
        const tripKm = Number(trip.gps_km) > 0 ? Number(trip.gps_km) : Number(trip.distance_km || 0);
        loadedByVehicle.set(trip.vehicle_id,
          (loadedByVehicle.get(trip.vehicle_id) || 0) + tripKm * overlap / (lb - la));
      }
    }
  }
  const perVehicle = [];
  let totalKm = 0;
  let loadedTotal = 0;
  const sources = { 'одометр': 0, 'кэш': 0, 'координаты': 0, 'стоянка/нет': 0 };
  // Залипший КРАЙ периода (кейс 30.10: т495ве58 — одометр застыл на
  // 354 835 с 16.09 по 08.10, ожил 27.10 на 374 959; разность «01.10 →
  // 30.10» вобрала ~8 000 км конца сентября, и порожняк машины раздулся
  // до 51% при парковых 13%). Снимок на краю, равный снимку недельной
  // давности при живом движении той недели (>300 км дневного трека), —
  // не показание, а константа: разности через него веры нет, лестница
  // идёт дальше (кэш → координаты). Стоянку (ремонт, межвахта) проверка
  // не трогает: там движения нет и одометр честно неподвижен.
  const weekRun = db.prepare(`SELECT SUM(km) s FROM vehicle_daily_runs
    WHERE vehicle_id=? AND day>=? AND day<?`);
  const stuckEdge = (vehicleId, day) => {
    const cur = odoAt.get(vehicleId, day)?.odo_km;
    const weekAgo = new Date(Date.parse(day + 'T00:00:00Z') - 7 * 86_400_000)
      .toISOString().slice(0, 10);
    const ago = odoAt.get(vehicleId, weekAgo)?.odo_km;
    if (!Number.isFinite(cur) || !Number.isFinite(ago) || cur !== ago) return false;
    return (weekRun.get(vehicleId, weekAgo, day)?.s || 0) > 300;
  };
  for (const v of fleet) {
    let km = null;
    let source = 'стоянка/нет';
    const a = odoAt.get(v.id, fromDay)?.odo_km;
    const b = odoAt.get(v.id, toDayExcl)?.odo_km;
    if (Number.isFinite(a) && Number.isFinite(b)) {
      const delta = b - a;
      // Залипший CAN-одометр (кейс 21.10: т925ат58/т929ат58 — разность 0
      // при 7 рейсах): показание-константа даёт ничтожную разность на
      // фоне километров рейсов периода. Коридор здравого смысла: если
      // рейсы насчитали >1000 км, а одометр — меньше их десятой доли,
      // ему нет веры, лестница идёт дальше (кэш → координаты).
      const planned = coordKm.get(v.id) || 0;
      const stuck = planned > 1000 && delta < planned * 0.1;
      if (delta >= 0 && delta <= periodDays * 2000 && !stuck
          && !stuckEdge(v.id, fromDay) && !stuckEdge(v.id, toDayExcl)) {
        km = delta; source = 'одометр';
      }
    }
    if (km === null) {
      const c = cacheKm(v.id);
      if (c !== null) { km = c; source = 'кэш'; }
    }
    if (km === null) {
      const c = coordKm.get(v.id);
      if (c > 0) { km = c; source = 'координаты'; }
    }
    sources[source] += 1;
    const loaded = Math.min(km || 0, loadedByVehicle.get(v.id) || 0);
    totalKm += km || 0;
    loadedTotal += loaded;
    perVehicle.push({ plate: v.plate, km: Math.round(km || 0),
      loaded: Math.round(loaded), empty: Math.round(Math.max(0, (km || 0) - loaded)),
      perDay: Math.round((km || 0) / periodDays), source });
  }
  perVehicle.sort((a, b) => b.km - a.km);
  return {
    from: fromDay, to: new Date(toMs - 1 + MSK).toISOString().slice(0, 10),
    days: periodDays, target,
    totalKm: Math.round(totalKm), loadedKm: Math.round(loadedTotal),
    emptyKm: Math.round(totalKm - loadedTotal),
    perDayPerVehicle: fleet.length ? Math.round(totalKm / periodDays / fleet.length) : 0,
    fleet: fleet.length, sources, perVehicle
  };
}
