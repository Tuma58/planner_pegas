import {createHash} from 'node:crypto';
import {trailerKey} from './fleet.mjs';
import {plateKey} from './fleet-registration.mjs';

const index=(rows,key)=>{
  const map=new Map();
  for(const row of rows){
    const value=key(row);
    if(!value)continue;
    if(!map.has(value))map.set(value,[]);
    map.get(value).push(row);
  }
  return value=>map.get(value)||[];
};

// Связи строим по исходным сцепкам до любых замен, включая автоматические.
// Участники без собственного открытого ПЛ остаются в группе как блокировка.
export function chainPlans({rows,trucks,trailers,moves=[],revision='',closed=()=>false}){
  const active=rows.filter(d=>!d.end);
  const documents=index(active,d=>d.vehicleId);
  const targets=index(active,d=>trailerKey(d.trailer));
  const owners=index(trucks,v=>trailerKey(v.trailer_plate));
  const cards=index(trailers,t=>trailerKey(t.plate));
  const vehicles=new Map(trucks.map(v=>[v.id,v]));
  const byPlate=index(trucks,v=>plateKey(v.plate));
  const edges=new Map();
  function link(a,b){
    if(!a||!b||a===b)return;
    for(const [x,y] of [[a,b],[b,a]]){
      if(!edges.has(x))edges.set(x,new Set());
      edges.get(x).add(y);
    }
  }
  for(const d of active){
    const key=trailerKey(d.trailer);
    const members=[...owners(key).map(v=>v.id),...targets(key).map(r=>r.vehicleId)].filter(Boolean);
    for(const id of members)link(members[0],id);
    const current=vehicles.get(d.vehicleId);
    for(const v of owners(trailerKey(current?.trailer_plate)))link(d.vehicleId,v.id);
  }
  const seen=new Set(),plans=[];
  for(const root of [...edges.keys()].sort()){
    if(seen.has(root))continue;
    const ids=new Set([root]);
    for(const id of ids){
      seen.add(id);
      for(const other of edges.get(id))ids.add(other);
    }
    const blockers=new Set(),warnings=new Set(),steps=[];
    for(const vehicleId of ids){
      const v=vehicles.get(vehicleId),list=documents(vehicleId);
      const truck=v?.plate||list[0]?.truck||'ТС';
      const block=reason=>blockers.add(truck+' · '+reason);
      if(!v||byPlate(plateKey(truck)).length!==1||v.status==='out')block('Недействующий или неоднозначный тягач');
      if(list.length!==1)block(list.length?'Несколько открытых ПЛ':'Нет открытого ПЛ для замены');
      const old=v?.trailer_plate||'',oldKey=trailerKey(old);
      const d=list.length===1?list[0]:null;
      const key=trailerKey(d?.trailer);
      const step={vehicleId,truck,old,plate:d?.trailer||'',number:d?.number||'',key:d?.key||'',start:d?.start||''};
      steps.push(step);
      if(!d)continue;
      if(!key)block('Не указан новый прицеп');
      if(plateKey(truck)!==plateKey(d.truck))block('Номер тягача изменился');
      if(!d.driverId)block('Не определён водитель');
      if(closed(d))block('Период закрыт');
      for(const name of new Set([oldKey,key].filter(Boolean))){
        const found=cards(name);
        if(found.length!==1||found[0].out_since||owners(name).length>1||byPlate(name).length)
          block('Проверьте карточку и держателя '+name);
      }
      if(targets(key).length>1)block('Несколько ПЛ претендуют на '+key);
      if(key===oldKey)block('ПЛ сохраняет текущий прицеп');
      for(const reason of d.issues||[]){
        if(reason==='Прицеп занят другим тягачом')continue;
        if(reason==='Сверить даты отпуска в карточке'||reason==='Выезд во время ремонта'||reason.startsWith('Проверить отсутствие')||reason==='ТС отмечено без водителя')
          warnings.add(truck+' · '+reason);
        else block(reason);
      }
      for(const move of moves){
        const involved=[move.from_vehicle_id,move.to_vehicle_id].includes(vehicleId);
        const affected=[oldKey,key].filter(Boolean).includes(trailerKey(move.trailer_plate));
        if(!involved&&!affected)continue;
        if(!move.applied_at)block('Есть запланированная перецепка');
        else if(involved&&!move.failure&&Date.parse(move.moved_at.replace(' ','T')+(/(Z|[+-]\d\d:\d\d)$/.test(move.moved_at)?'':'Z'))>Date.parse(d.start))
          block('Есть перецепка позднее выезда по ПЛ');
      }
    }
    // Начинаем со свободного прицепа. При замкнутом обмене порядок задаёт номер ТС.
    steps.sort((a,b)=>a.truck.localeCompare(b.truck,'ru'));
    let current=steps.find(s=>!owners(trailerKey(s.plate)).length);
    const cycle=!current;
    const ordered=[],left=new Set(steps);
    while(left.size){
      if(!current)current=left.values().next().value;
      ordered.push(current);
      left.delete(current);
      const old=trailerKey(current.old);
      current=old&&steps.find(s=>left.has(s)&&trailerKey(s.plate)===old);
    }
    const plan={steps:ordered,cycle,blockers:[...blockers],warnings:[...warnings]};
    const evidence=active.filter(d=>ids.has(d.vehicleId)).map(d=>[d.key,d.id,d.driverId,d.start,d.km0]);
    plan.id=createHash('sha256').update(JSON.stringify([revision,plan,evidence])).digest('hex');
    plans.push(plan);
  }
  return plans;
}
