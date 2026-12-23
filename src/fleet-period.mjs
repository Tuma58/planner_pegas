// Для отчётов, которые раньше брали число машин в работе на текущий момент.
// Проданный тягач участвует только за дни до продажи.
export function workingFleetForPeriod(db,from,to) {
  const start=new Date(Date.parse(from)+10800000).toISOString().slice(0,10);
  const days=Math.max(1,Math.round((Date.parse(to)-Date.parse(from))/86400000));
  const row=db.prepare(`SELECT coalesce(sum(
    CASE WHEN sold_on IS NULL THEN ? ELSE min(?,max(0,julianday(sold_on)-julianday(?))) END
    ),0) vehicle_days FROM vehicles WHERE status='work' OR sold_from_status='work'`)
    .get(days,days,start);
  return row.vehicle_days/days;
}
