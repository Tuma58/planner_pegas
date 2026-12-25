// Closed Moscow days. Never infer tracker ownership before the first recorded match.
const DAY=86400;
const dayAt=seconds=>new Date((seconds+10800)*1000).toISOString().slice(0,10);
export const midnight=day=>Date.parse(day+'T00:00:00+03:00')/1000;
const positive=x=>Number.isFinite(x)&&x>0&&x<=2000;

export function migratePilotDays(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS pilot_bindings(
      id INTEGER PRIMARY KEY, vehicle_id TEXT NOT NULL, imei TEXT NOT NULL,
      since INTEGER NOT NULL, until INTEGER);
    CREATE INDEX IF NOT EXISTS pilot_binding_device ON pilot_bindings(imei,since,until);
    CREATE UNIQUE INDEX IF NOT EXISTS pilot_current_binding ON pilot_bindings(vehicle_id) WHERE until IS NULL;
    INSERT OR IGNORE INTO pilot_bindings(vehicle_id,imei,since)
      SELECT vehicle_id,imei,unixepoch(matched_at) FROM vehicle_trackers
      WHERE imei<>'' AND imei NOT GLOB '*[^0-9]*' AND unixepoch(matched_at) IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS pilot_bind_insert AFTER INSERT ON vehicle_trackers BEGIN
      INSERT INTO pilot_bindings(vehicle_id,imei,since) SELECT NEW.vehicle_id,NEW.imei,unixepoch() WHERE NEW.imei<>'' AND NEW.imei NOT GLOB '*[^0-9]*';
    END;
    CREATE TRIGGER IF NOT EXISTS pilot_bind_change AFTER UPDATE OF imei,vehicle_id ON vehicle_trackers
      WHEN OLD.imei IS NOT NEW.imei OR OLD.vehicle_id<>NEW.vehicle_id BEGIN
      UPDATE pilot_bindings SET until=unixepoch() WHERE vehicle_id=OLD.vehicle_id AND until IS NULL;
      INSERT INTO pilot_bindings(vehicle_id,imei,since) SELECT NEW.vehicle_id,NEW.imei,unixepoch() WHERE NEW.imei<>'' AND NEW.imei NOT GLOB '*[^0-9]*';
    END;
    CREATE TRIGGER IF NOT EXISTS pilot_bind_delete AFTER DELETE ON vehicle_trackers BEGIN
      UPDATE pilot_bindings SET until=unixepoch() WHERE vehicle_id=OLD.vehicle_id AND until IS NULL;
    END;
    CREATE TABLE IF NOT EXISTS pilot_day_checks(
      vehicle_id TEXT NOT NULL, day TEXT NOT NULL, binding_id INTEGER NOT NULL,
      attempts INTEGER NOT NULL, checked INTEGER NOT NULL, retry INTEGER,
      reason TEXT NOT NULL, gps REAL, can REAL, km REAL, source TEXT,
      PRIMARY KEY(vehicle_id,day));
    CREATE TABLE IF NOT EXISTS mileage_recovery(
      vehicle_id TEXT NOT NULL, day TEXT NOT NULL, binding_id INTEGER NOT NULL,
      checked INTEGER NOT NULL, attempts INTEGER NOT NULL, reason TEXT NOT NULL,
      km REAL, source TEXT, gps REAL, can REAL, PRIMARY KEY(vehicle_id,day));
    CREATE INDEX IF NOT EXISTS pilot_days_date ON pilot_day_checks(day);
  `);
}

export function readDay(start,segments,points){
  const stop=start+DAY;
  let gps=0,seconds=0,maximum=0,last=-Infinity,split=false;
  const seen=new Set();
  const fail=reason=>({reason,km:null,source:null});
  const a=Number(points?.start_odo),b=Number(points?.stop_odo);
  const can=a>0&&b>0&&positive(b-a)?b-a:null;
  if(!Array.isArray(segments)&&!can)return fail('Нет ответа GPS');
  if(!Array.isArray(segments))segments=[];
  for(const s of [...segments].sort((a,b)=>a.ts-b.ts)){
    const begin=Number(s.ts),end=Number(s.te);
    if(end<=start||begin>=stop)continue;
    if(!Number.isFinite(begin)||!Number.isFinite(end)||begin<=0||end<=begin)return fail('Некорректное время');
    const overlap=Math.min(stop,end)-Math.max(start,begin);
    const key=[begin,end,s.gps].join('/');
    if(seen.has(key))continue;
    seen.add(key);
    if(begin<last)return fail('Пересечение GPS');
    last=end;
    if(s.gps==null||!Number.isFinite(+s.gps)||+s.gps<0)return fail('Нет длины участка');
    if(+s.gps*3600/(end-begin)>180)return fail('Скачок GPS');
    if(overlap!==end-begin)split=true;
    gps+=s.gps*overlap/(end-begin);
    seconds+=overlap;
    maximum=Math.max(maximum,Number(s.maxspeed)||0);
  }
  if(gps>2000)return fail('Скачок GPS');
  const stats={gps,can,hours:seconds/3600,maximum:Number.isFinite(maximum)?maximum:0};
  if(can&&positive(gps)&&Math.abs(can-gps)>Math.max(30,0.2*can))
    return {...stats,...fail('Расхождение CAN и GPS')};
  if(can)return {...stats,km:can,source:'CAN МСК',reason:'Одометр за сутки'};
  if(positive(gps))return {...stats,km:gps,source:split?'GPS оценка':'GPS МСК',
    reason:split?'Переходящий сегмент распределён по времени':'Сумма поездок'};
  // An empty API array is not evidence that the vehicle was stationary.
  return {...stats,...fail('Нет подтверждения движения')};
}

export function ownerQuery(db){
  return db.prepare(`SELECT b.id,b.imei,b.since FROM pilot_bindings b JOIN vehicles v ON v.id=b.vehicle_id
    WHERE b.vehicle_id=:vehicle AND b.since<=:start AND (b.until IS NULL OR b.until>=:stop)
    AND (v.in_since IS NULL OR v.in_since<=:day)
    AND (NULLIF(v.out_since,'') IS NULL OR v.out_since>:day)
    AND (v.status<>'out' OR v.out_since>:day)
    AND NOT EXISTS(SELECT 1 FROM pilot_bindings x WHERE x.vehicle_id=b.vehicle_id AND x.id<>b.id
      AND x.since<:stop AND (x.until IS NULL OR x.until>:start))
    AND NOT EXISTS(SELECT 1 FROM pilot_bindings x WHERE x.imei=b.imei AND x.id<>b.id
      AND x.since<:stop AND (x.until IS NULL OR x.until>:start))
    AND NOT EXISTS(SELECT 1 FROM period_snapshots WHERE period_start<=:day AND period_end>:day)`);
}

export async function collectPilotDays(db,api,{now=Math.floor(Date.now()/1000),days=35,limit=220,
  pause=()=>new Promise(resolve=>setTimeout(resolve,250))}={}){
  const result={requested:0,saved:0,unverified:0,pending:0};
  const fleet=db.prepare('SELECT DISTINCT vehicle_id FROM pilot_bindings').all();
  const check=ownerQuery(db);
  const previous=db.prepare('SELECT retry,attempts,binding_id,source FROM pilot_day_checks WHERE vehicle_id=? AND day=?');
  const existing=db.prepare(`SELECT 1 FROM vehicle_daily_runs WHERE vehicle_id=? AND day=? AND
    (km BETWEEN 0.001 AND 2000 OR can_km BETWEEN 0.001 AND 2000)`);
  const save=db.prepare(`INSERT INTO pilot_day_checks(vehicle_id,day,binding_id,attempts,checked,retry,reason,gps,can,km,source)
    VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(vehicle_id,day) DO UPDATE SET
    binding_id=excluded.binding_id,attempts=excluded.attempts,checked=excluded.checked,retry=excluded.retry,
    reason=excluded.reason,gps=excluded.gps,can=excluded.can,
    km=CASE WHEN excluded.binding_id=binding_id THEN coalesce(excluded.km,km) ELSE excluded.km END,
    source=CASE WHEN excluded.binding_id=binding_id THEN coalesce(excluded.source,source) ELSE excluded.source END`);
  const daily=db.prepare(`INSERT INTO vehicle_daily_runs(vehicle_id,day,km,can_km,move_hours,max_speed)
    VALUES(?,?,?,?,?,?) ON CONFLICT(vehicle_id,day) DO NOTHING`);
  const candidates=[];
  for(let i=1;i<=days;i++){
    const day=dayAt(now-i*DAY),start=midnight(day),stop=start+DAY;
    for(const {vehicle_id:vehicle} of fleet){
      const params={vehicle,day,start,stop};
      const binding=check.get(params);
      if(!binding||!/^\d+$/.test(binding.imei)){result.unverified++;continue;}
      const old=previous.get(vehicle,day);
      if(old?.binding_id===binding.id && (old.retry===null||old.retry>now))continue;
      const cached=!!existing.get(vehicle,day);
      candidates.push({params,binding,cached,attempts:old?.binding_id===binding.id?old.attempts:0});
    }
  }
  // Old failures cannot monopolise the queue, even after restart.
  candidates.sort((a,b)=>a.attempts-b.attempts || a.cached-b.cached);
  for(const {params,binding,attempts} of candidates.slice(0,limit)){
    const {vehicle,day,start,stop}=params;
    const path='?imei='+encodeURIComponent(binding.imei);
    result.requested++;
    let data;
    try{
      // Fetch the preceding day too: Pilot can group a segment by its start.
      const fetch=async url=>{
        try {return await api(url);} catch {return null;}
      };
      const trips=await fetch('/api/v3/vehicles/trips'+path+'&ts='+Math.max(binding.since,start-DAY)+'&te='+(stop-1));
      await pause();
      const odo=await fetch('/api/v3/vehicles/odo-fuel'+path+'&ts='+start+'&te='+(stop-1));
      const segments=trips?.data?.trips??trips?.data?.tracks??trips?.data;
      const points=Array.isArray(odo?.points)?(odo.points.length===1?odo.points[0]:null):odo?.points;
      data=readDay(start,Array.isArray(segments)?segments.map(s=>({...s,gps:s.gps??s.length})):null,points);
    }catch{data={reason:'Ошибка опроса'};}
    await pause();
    if(check.get(params)?.id!==binding.id)continue;
    const again=data.km==null||(data.source!=='CAN МСК'&&attempts<2);
    const retry=again?now+Math.min(DAY,3600*2**Math.min(5,attempts)):null;
    db.exec('SAVEPOINT pilot_save');
    try{
      save.run(vehicle,day,binding.id,attempts+1,now,retry,data.reason,data.gps??null,data.can??null,data.km??null,data.source??null);
      if(data.km!=null){
        if(data.source!=='GPS оценка')daily.run(vehicle,day,data.gps,data.can,data.hours,data.maximum);
        result.saved++;
      }else result.pending++;
      db.exec('RELEASE pilot_save');
    }catch(e){db.exec('ROLLBACK TO pilot_save; RELEASE pilot_save');throw e;}
  }
  return result;
}
