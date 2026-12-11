export const leaveTypes = ['ОТ','ДО','ДЕК','Б','ОГ'];
const rest=new Set([...leaveTypes,'В','О','УВ']);
const working=mark=>Boolean(mark)&&!rest.has(mark);
const hours=marks=>marks.reduce((sum,m)=>sum+(['6','12'].includes(m)?Number(m):0),0);
const overlaps=(a,b)=>a.start<=b.end&&b.start<=a.end;
function dateOK(x) {
  return typeof x==='string' && /^\d{4}-\d\d-\d\d$/.test(x)
    && Number.isFinite(Date.parse(x)) && new Date(x).toISOString().slice(0,10)===x;
}
export function setLeave(rec,actor,input) {
  if(rec.status!=='Черновик'||actor.capability==='accountant')throw Error('Табель закрыт для редактирования');
  const {code,start,end,type,status}=input;
  if(!rec.rows.some(r=>!r.financeOnly&&r.code===code)||!leaveTypes.includes(type)||
    !['Заявка','Утверждён','Отменён'].includes(status)||!dateOK(start)||!dateOK(end)||
    start>end||start.slice(0,7)!==rec.period||end.slice(0,7)!==rec.period)
    throw Error('Проверьте сотрудника, вид и даты в пределах месяца');
  const list=rec.leaves??=[];
  const entry={code,start,end,type,status};
  const prev=list.find(x=>x.code===code&&x.start===start&&x.end===end&&x.type===type);
  if(prev && status==='Заявка' && prev.status!=='Отменён')throw Error('Отсутствие уже зарегистрировано');
  if(status==='Отменён'&&!prev)throw Error('Запись не найдена');
  if(status==='Утверждён'&&list.some(x=>x!==prev&&x.code===code&&x.status==='Утверждён'&&overlaps(entry,x)))
    throw Error('У сотрудника уже есть утверждённое отсутствие');
  rec.history.push({by:actor.id,at:new Date().toISOString(),mode:'leave',reason:[code,type,start,end,status].join(' '),previous:prev?.status});
  if(prev)prev.status=status;else list.push(entry);
}
export function compareMonth(record) {
  const leaves=(record.leaves||[]).filter(x=>x.status!=='Отменён');
  const historical=record.rows.filter(r=>!r.financeOnly).flatMap(r=>r.days.flatMap((type,i)=>{
    const day=record.period+'-'+String(i+1).padStart(2,'0');
    if(!leaveTypes.includes(type)||leaves.some(x=>x.code===r.code&&x.type===type&&x.start<=day&&x.end>=day))return [];
    return [{code:r.code,start:day,end:day,type,status:'Факт'}];
  }));
  const calendar=[...leaves,...historical].map(x=>({...x,days:1+(Date.parse(x.end)-Date.parse(x.start))/86400000,
    conflict:leaves.some(y=>x!==y&&overlaps(x,y))}));
  const rows=record.rows.map(row=>{
    if(row.financeOnly)return row;
    const approved=calendar.filter(x=>x.code===row.code&&x.status==='Утверждён');
    const effective=row.plan.map((mark,i)=>{
      const day=record.period+'-'+String(i+1).padStart(2,'0');
      return approved.find(x=>x.start<=day&&day<=x.end)?.type||mark;
    });
    const extra=row.days.filter((v,i)=>working(v)&&rest.has(effective[i])).length;
    const missed=row.days.filter((v,i)=>rest.has(v)&&working(effective[i])).length;
    return {...row,effective,extra,missed,planned:effective.filter(working).length,
      plannedHours:hours(effective),actualHours:hours(row.days)};
  });
  return {...record,rows,calendar};
}
