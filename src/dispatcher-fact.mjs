import {operationNameOf, shiftBounds} from './planner-service.mjs';

const hour = 3600000;
const half = 12 * hour;
const stamp = ms => new Date(ms + 3 * hour).toISOString().slice(11,19);
const sqlTime = ms => new Date(ms).toISOString().slice(0,19).replace('T',' ');
const isWork = plan => plan === 'Д' || plan === 'Н';

export function readActivity(db, people, start, end) {
  const owners = new Map();
  const user = db.prepare('SELECT 1 FROM users WHERE id=?');
  for (const [code, person] of Object.entries(people)) {
    if (!person.name || !Array.isArray(person.ids) || !person.ids.length) throw Error('Invalid roster');
    for (const id of person.ids) {
      if (owners.has(id) || !user.get(id)) throw Error('Unknown or repeated account');
      owners.set(id,code);
    }
  }
  const query = table => `SELECT id,user_id,created_at,action,entity,details_json FROM ${table}
    WHERE created_at>=? AND created_at<? AND user_id IN (${Array(owners.size).fill('?').join(',')})`;
  const args = [sqlTime(start),sqlTime(end),...owners.keys()];
  const rows = db.prepare(query('audit_log')+' UNION '+query('audit_log_archive')+' ORDER BY created_at');
  const activity = new Map(Object.keys(people).map(code=>[code,[]]));
  for (const row of rows.iterate(...args,...args)) {
    if (operationNameOf(row)) activity.get(owners.get(row.user_id)).push(Date.parse(row.created_at.replace(' ','T')+'Z'));
  }
  return activity;
}

// One row per Moscow start date. Keep the first two hours following an
// observed shift together with it, even across month boundaries.
export function calculate(days, times, start, now) {
  const slots = Array.from({length:days.length*2+2},()=>[]);
  for (const t of times) {
    const slot = Math.floor((t-start)/half)+1;
    if (t<now && slots[slot]) slots[slot].push(t);
  }
  const shifts = slots.map((events,index)=>({
    events, end:start+index*half, late:[], extended:false
  }));
  for (let i=1;i<shifts.length;i++) {
    const prev=shifts[i-1], next=shifts[i];
    if (!prev.events.length) continue;
    const cutoff=prev.end+2*hour;
    prev.late=next.events.filter(t=>t<=cutoff);
    next.events=next.events.filter(t=>t>cutoff);
    // A later event may be a separate shift. Never credit it twice.
    prev.extended=next.events.at(-1);
  }
  return days.map((plan,d)=>{
    const day=shifts[2*d+1], night=shifts[2*d+2];
    const expected=plan==='Д'?day:night;
    const active=[day,night].filter(s=>s.events.length);
    const main=active.includes(expected)?expected:active[0];
    const closed=now>=expected.end;
    if (!closed && (!main || now<main.end)) return {auto:'',info:[],level:'blank'};
    if (!main) return isWork(plan)
      ? {auto:'',info:['🔴 Нет операций',0],level:'red'}
      : {auto:plan,info:['По плану',0],level:'ok'};
    const kind=main===day?'Д':'Н';
    const all=active.flatMap(s=>[...s.events,...s.late]);
    const first=all[0], last=main.extended??all.at(-1);
    const delay=Math.max(0,last-main.end);
    const weak=main.events.length<2 || main.events.at(-1)-main.events[0]<hour;
    let auto='', label='По плану', level='ok';
    if (active.length>1 || main.extended) {
      level='red';
      label=active.length>1?'🔴 День и ночь · >2 ч':'🔴 После смены >2 ч';
    } else if (plan!==kind) {
      level='red'; label='🔴 Вне плана · '+kind;
    } else if (weak) {
      level='gray'; label='⚪ Мало данных';
    } else auto=kind;
    if (delay>hour/2 && level!=='red') {
      level='yellow'; label=weak?'🟡 Мало данных и задержка':'🟡 Задержка';
    }
    return {auto,level,info:[label,all.length,stamp(first),stamp(last),Math.ceil(delay/60000)]};
  });
}

export function monthlyFacts(db, month, people, rows, now) {
  if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(month) || month<'2027-01') throw Error('Invalid month');
  const start=Date.parse(shiftBounds(month+'-01').fromIso);
  const count=new Date(Date.UTC(+month.slice(0,4),+month.slice(5),0)).getUTCDate();
  const codes=Object.keys(people).sort();
  if (codes.length!==7 || rows.length!==count*7 || now<=start) throw Error('Invalid period or roster');
  const plans=new Map(codes.map(code=>[code,[]]));
  rows.forEach(([date,code,name,plan],i)=>{
    if (+date!==1+Math.floor(i/7) || code!=='D0'+(i%7+1) || people[code]?.name!==name ||
        !['Д','Н','В','ОТ'].includes(plan)) throw Error('Check layout and plan');
    plans.get(code).push(plan);
  });
  const activity=readActivity(db,people,start-half,Math.min(now,start+count*24*hour+half));
  const facts=new Map(codes.map(c=>[c,calculate(plans.get(c),activity.get(c),start,now)]));
  return rows.map(([day,code])=>facts.get(code)[day-1]);
}
