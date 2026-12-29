import { createHash } from 'node:crypto';
import { rolesOf } from './permissions.mjs';
import { accessOf } from './access.mjs';
import { audit } from './db.mjs';

// Одно персональное исключение. Имя, логин и должность не дают право.
const personalId = 'a33ced27df026cd6b1323a55ad7684e5f43aec577100461caca90f2cc0e8c8d7';
export function canRelinkReturn(db, user, auth) {
  if (auth?.kind !== 'session' || !user?.id || Number(user.guest) || user.active === 0) return false;
  return rolesOf(user).includes('admin') ||
    createHash('sha256').update('return-relink:' + user.id).digest('hex') === personalId ||
    accessOf(db, user).sets.includes('log_head');
}

// Сравниваем UTC с точностью до секунды, как CURRENT_TIMESTAMP у внештатки.
// При исправлении важны факты на момент регистрации, а не сегодняшний статус.
export function returnTrips(db, vehicleId, at = new Date().toISOString()) {
  const rows = db.prepare(`WITH facts AS (
    SELECT t.id, t.customer_name, t.starts_at, t.to_point, t.status, t.unloaded_at,
      COALESCE(NULLIF(o.order_no,''),t.order_no) order_no, v.plate, datetime(t.unloaded_at) finish,
      EXISTS (SELECT 1 FROM trip_stops s WHERE s.trip_id=t.id AND s.kind='P'
        AND (datetime(s.work_finished_at)<=datetime(:at) OR datetime(s.actual_departure)<=datetime(:at))) loaded
    FROM trips t JOIN vehicles v ON v.id=t.vehicle_id LEFT JOIN orders o ON o.id=t.order_id
    WHERE t.vehicle_id=:vehicle AND t.status<>'rejected'
  )
  SELECT * FROM facts WHERE (finish BETWEEN datetime(:at,'-48 hours') AND datetime(:at))
    OR ((finish IS NULL OR finish>datetime(:at)) AND (loaded OR status IN ('plan','run')))
    ORDER BY datetime(starts_at), id`).all({ vehicle: vehicleId, at });
  const stamp = db.prepare('SELECT datetime(?) stamp').get(at).stamp;
  const previous = rows.filter(r => r.finish && r.finish <= stamp)
    .sort((a,b) => b.finish.localeCompare(a.finish))[0];
  const active = rows.filter(r => !r.finish || r.finish > stamp);
  const current = active.find(r => r.loaded) || active[0];
  return [current, previous].filter(Boolean).map(r => ({
    id: r.id, plate: r.plate, orderNo: r.order_no, customer: r.customer_name,
    destination: r.to_point, previous: r === previous, allowed: r === previous || Boolean(r.loaded),
    at: r === previous ? r.unloaded_at : r.starts_at
  }));
}

export function returnSource(db, id) {
  return db.prepare(`SELECT i.trip_id, i.created_at, t.vehicle_id, COALESCE(NULLIF(o.order_no,''),t.order_no) order_no
    FROM trip_incidents i JOIN trips t ON t.id=i.trip_id LEFT JOIN orders o ON o.id=t.order_id
    WHERE i.id=? AND i.kind='return' AND i.closed_at IS NULL`).get(id);
}

export function relinkReturn(db, user, auth, id, body, ip) {
  if (!canRelinkReturn(db, user, auth)) return { status: 403, error: 'Недостаточно прав' };
  const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
  if (!reason || reason.length > 300) return { status: 422, error: 'Укажите причину до 300 символов' };
  db.exec('BEGIN IMMEDIATE');
  let committed = false;
  try {
    const source = returnSource(db, id);
    if (!source || source.trip_id !== body.fromTripId || source.trip_id === body.tripId) {
      return { status: 409, error: 'Возврат уже изменён или закрыт. Обновите список' };
    }
    const target = returnTrips(db, source.vehicle_id, source.created_at)
      .find(r => r.allowed && r.id === body.tripId);
    if (!target) return { status: 422, error: 'Рейс недоступен на момент возврата' };
    const from = source.order_no || source.trip_id;
    const to = target.orderNo || target.id;
    const time = new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
    const line = `Исправлена привязка № ${from} → № ${to} · ${user.full_name || user.username} · ${time} МСК · ${reason}`;
    db.prepare(`UPDATE trip_incidents SET trip_id=?, comment=CASE WHEN comment='' THEN ?
      ELSE comment || char(10) || ? END WHERE id=?`).run(target.id, line, line, id);
    audit(db, user, 'return-relink', 'incident', id, {
      fromTripId: source.trip_id, tripId: target.id, from, to, reason
    }, ip);
    db.exec('COMMIT');
    committed = true;
    return { ok: true };
  } finally {
    if (!committed) db.exec('ROLLBACK');
  }
}
