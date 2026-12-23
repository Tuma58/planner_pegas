import {fleetTransaction, registry, trailerKey} from './fleet.mjs';
import {plateKey} from './fleet-registration.mjs';
import {audit} from './db.mjs';

export const saleDay = () => new Date(Date.now()+10800000).toISOString().slice(0,10);

export function salesArchive(db) {
  return db.prepare(`SELECT 'truck' kind,id,plate,model,out_since,sold_on,'sold' status
    FROM vehicles WHERE sold_on IS NOT NULL
    UNION ALL SELECT 'trailer',fleet_uid,plate,model,out_since,sold_on,'sold'
    FROM trailers WHERE sold_on IS NOT NULL ORDER BY sold_on DESC,plate`).all();
}

function check(ok,message,status=409) {
  if (!ok) throw Object.assign(new Error(message),{status});
}

export function sellFleetUnit(db,body,user,allowed,ip) {
  check(allowed && user && !Number(user.guest),'Нет права на продажу ТС',403);
  return fleetTransaction(db,()=>{
    const {kind,id,plate,soldOn}=body || {};
    check(typeof id==='string' && typeof plate==='string','Укажите ТС',400);
    const truck=kind==='truck';
    check(truck || kind==='trailer','Неверный вид ТС',400);
    check(soldOn===saleDay(),'Подтвердите продажу на текущую дату по Москве');
    check(!db.prepare('SELECT 1 FROM period_snapshots WHERE period_start<=? AND period_end>?')
      .get(soldOn,soldOn),'Период закрыт');
    const unit=truck ? db.prepare('SELECT * FROM vehicles WHERE id=?').get(id||'')
      : db.prepare('SELECT * FROM trailers WHERE plate=?').get(plate||'');
    check(unit && unit.plate===plate && (truck || unit.fleet_uid===id),'Карточка изменилась. Обновите справочник');
    check(!unit.sold_on,'ТС уже продано');
    check(!unit.in_since || unit.in_since<=soldOn,'Дата ввода позже продажи');
    check(!unit.out_since || unit.out_since<=soldOn,'Дата вывода позже продажи');
    const pending=db.prepare('SELECT * FROM trailer_moves WHERE applied_at IS NULL AND failure IS NULL').all();
    check(!pending.some(m=>truck ? [m.from_vehicle_id,m.to_vehicle_id].includes(id)
      : trailerKey(m.trailer_plate)===trailerKey(plate)),'Сначала отмените запланированную перецепку');
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='pl_docs'").get()) {
      const open=db.prepare("SELECT doc FROM pl_docs WHERE json_extract(doc,'$.end') IS NULL").all();
      check(!open.some(row=>{
        const d=JSON.parse(row.doc);
        return truck ? d.vehicleId===id || plateKey(d.truck)===plateKey(plate)
          : trailerKey(d.trailer)===trailerKey(plate);
      }),'Сначала закройте путевой лист');
    }
    if (truck) {
      check(!trailerKey(unit.trailer_plate),'Сначала отцепите прицеп');
      check(!db.prepare("SELECT 1 FROM trips WHERE vehicle_id=? AND status IN ('plan','run')").get(id),
        'Сначала завершите рейс или переназначьте план');
      check(!db.prepare("SELECT 1 FROM waybills WHERE vehicle_id=? AND status<>'closed'").get(id),
        'Сначала закройте путевой лист в планировщике');
      check(!db.prepare("SELECT 1 FROM repair_orders WHERE vehicle_id=? AND status NOT IN ('released','cancelled')").get(id),
        'Сначала завершите ремонт');
      check(!db.prepare("SELECT 1 FROM drivers WHERE vehicle_id=? AND status<>'fired'").get(id),
        'Сначала снимите закрепление водителя');
      check(!db.prepare("SELECT 1 FROM driver_assignments WHERE vehicle_id=? AND driver_id IS NOT NULL AND ends_at>?")
        .get(id,soldOn),'Сначала завершите назначение в графике водителей');
      // out сохраняет совместимость с потребителями оперативного статуса.
      // У ранее выведенного тягача график может опираться на прежний updated_at.
      db.prepare(`UPDATE vehicles SET sold_on=?,sold_from_status=status,
        out_since=CASE WHEN status='out' THEN out_since ELSE ? END,
        updated_at=CASE WHEN status='out' THEN updated_at ELSE CURRENT_TIMESTAMP END,status='out'
        WHERE id=?`).run(soldOn,soldOn,id);
    } else {
      const group=registry(db).groups.get(trailerKey(plate));
      check(group && !group.problem && !group.holders.length,'Сначала проверьте сцепку и отцепите прицеп');
      db.prepare(`UPDATE trailers SET sold_on=?,out_since=coalesce(out_since,?),updated_at=CURRENT_TIMESTAMP
        WHERE plate=?`).run(soldOn,soldOn,plate);
    }
    audit(db,user,'sell',truck?'vehicle':'trailer',truck?id:plate,
      {plate,soldOn,previousStatus:unit.status,previousOutSince:unit.out_since},ip);
    return {ok:true,status:'sold',plate,soldOn};
  });
}
