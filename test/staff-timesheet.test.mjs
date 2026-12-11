import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {departments,importSheets,sheetActor,sheets} from '../src/staff-timesheet.mjs';
const lead={id:'1',capability:'lead',department:'ТОиР'}, director={id:'2',capability:'director'},accountant={id:'3',capability:'accountant'};
const month='2026-11';
function fixture(){
  const db=new DatabaseSync(':memory:');
  const source={months:{[month]:{}},pay:[]};
  departments.forEach((d,i)=>{
    source.months[month][d]=[[d,'','11/2026'],[...Array(7),...Array.from({length:30},(_,n)=>n+1),'Поправка смен'],
      ['id'+i,'name'+i,'job',15,'1','','','Д',...Array(29).fill('')]];
    source.pay.push([d,'name'+i,10000,'secret']);
  });
  importSheets(db,source);
  return {db,source};
}
test('Явная выдача прав и изоляция отделов',()=>{
  const {db}=fixture();
  assert.equal(sheetActor({id:'1',role:'admin'},'{}'),null);
  assert.equal(sheetActor({id:'1',guest:1},'{"1":"director"}'),null);
  assert.deepEqual(sheetActor({id:'1'},'{"1":"ТОиР"}'),lead);
  assert.deepEqual(sheetActor({id:'2'},'{}','2'),director);
  assert.equal(sheetActor({id:'1',role:'admin'},'{}','2'),null);
  assert.equal(sheetActor({id:'2',guest:1},'{}','2'),null);
  assert.equal(sheetActor({id:'2',must_change_password:1},'{}','2'),null);
  const r=sheets(db,lead);
  assert.equal(r.records.length,1);
  assert.doesNotMatch(JSON.stringify(r),/secret|cents|name0/);
  for(const change of [{department:'Штаб',next:'На согласовании'},{mode:'pay',edits:[{code:'id3',cents:0,note:'x'}]},{next:'Утверждён'}])
    assert.throws(()=>sheets(db,lead,{period:month,department:'ТОиР',revision:1,...change}));
});
test('Согласование, возврат, ФОТ и блокировка закрытого табеля',()=>{
  const {db}=fixture();
  let revision=1;
  function send(actor,x){
    const res=sheets(db,actor,{period:month,department:'ТОиР',revision,...x});
    revision++;return res.records.find(r=>r.department==='ТОиР');
  }
  const marks=['Д','Н',...Array(28).fill('')];
  const edits=[{code:'id3',marks,adjustment:1,note:'Работы'}];
  assert.equal(send(lead,{mode:'plan',edits}).rows[0].shifts,1);
  assert.equal(send(lead,{mode:'days',edits}).rows[0].shifts,3);
  assert.throws(()=>send(lead,{revision:1,mode:'days',edits}));
  send(lead,{next:'На согласовании'});
  assert.throws(()=>send(director,{next:'Черновик'}));
  send(director,{next:'Черновик',reason:'Проверить'});
  send(lead,{next:'На согласовании'});
  send(director,{next:'Утверждён'});
  send(accountant,{mode:'pay',edits:[{code:'id3',cents:22500,note:'secret'}]});
  assert.doesNotMatch(JSON.stringify(sheets(db,lead)),/secret|22500/);
  send(accountant,{next:'Начислено'});
  const closed=send(director,{next:'Закрыт'});
  assert.equal(closed.rows[0].cents,22500);
  assert.equal(closed.history.length,9);
  assert.throws(()=>send(director,{next:'Черновик',reason:'x'}));
  assert.throws(()=>send(lead,{mode:'days',edits}));
});
test('Повторный импорт не заменяет историю',()=>{
  const {db,source}=fixture();
  assert.throws(()=>importSheets(db,source));
  assert.equal(sheets(db,director).records.length,4);
});
test('Отпуск меняет только план, отмена восстанавливает график',()=>{
  const {db}=fixture();
  let revision=1;
  const send=change=>{
    const r=sheets(db,lead,{department:'ТОиР',period:month,revision,...change}).records[0];
    revision=r.revision;
    return r;
  };
  const marks=['12','6','В',...Array(27).fill('')];
  const entry={code:'id3',start:'2026-11-01',end:'2026-11-02',type:'ОТ'};
  const update=(status,patch={})=>send({mode:'leave',leave:{...entry,status,...patch}});
  send({mode:'plan',edits:[{code:'id3',marks}]});
  assert.equal(update('Заявка').rows[0].plannedHours,18);
  const r=update('Утверждён');
  assert.equal(r.calendar[0].days,2);
  assert.equal(r.rows[0].extra,1);
  assert.equal(r.rows[0].missed,0);
  assert.equal(r.rows[0].plannedHours,0);
  assert.equal(r.rows[0].days[0],'Д');
  assert.throws(()=>update('Утверждён',{type:'ДО'}));
  assert.throws(()=>update('Заявка',{end:'2026-11-31'}));
  assert.throws(()=>update('Заявка',{code:'id1'}));
  assert.deepEqual(update('Отменён').rows[0].effective,marks);
  const result=send({mode:'days',edits:[{code:'id3',marks:['Б','6','12',...Array(27).fill('')],adjustment:0}]});
  assert.equal(result.rows[0].extra,1);
  assert.equal(result.rows[0].missed,1);
  assert.equal(result.rows[0].actualHours,18);
  assert.equal(result.calendar[0].status,'Факт');
});
