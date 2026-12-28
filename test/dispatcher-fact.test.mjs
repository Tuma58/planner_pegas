import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {calculate} from '../src/dispatcher-fact.mjs';
import {sync} from '../scripts/dispatcher-fact.mjs';
const h=3600000;
const start=Date.parse('2027-01-01T05:00:00Z');
const run=(plan,hours,now=48)=>calculate(plan,hours.map(t=>start+Math.round(t*h)),start,start+now*h);

test('Задержка после дня, точные границы и слабый сигнал',()=>{
  for(const [delay,level] of [[1800,'ok'],[1801,'yellow'],[7200,'yellow'],[7201,'red']]){
    const [row]=run(['Д'],[1,10,12+delay/3600]);
    assert.equal(row.level,level);
    assert.equal(row.auto,level==='red'?'':'Д');
    assert.equal(row.info[3],new Date(start+15*h+delay*1000).toISOString().slice(11,19));
  }
  assert.equal(run(['Д'],[1])[0].level,'gray');
  assert.equal(run(['Д'],[],11)[0].level,'blank');
  assert.equal(run(['Д'],[])[0].level,'red');
  assert.equal(run(['ОТ'],[3,6])[0].level,'red');
  assert.equal(run(['Н'],[3,6])[0].auto,'');
});
test('Ночная смена принадлежит дате начала, включая задержку утром',()=>{
  const [night,off]=run(['Н','В'],[13,21,24.75]);
  assert.equal(night.auto,'Н');
  assert.deepEqual(night.info.slice(1),[3,'21:00:00','08:45:00',45]);
  assert.equal(off.auto,'В');
  assert.equal(run(['В'],[-7,-2,0.5])[0].auto,'В');
  assert.equal(run(['Н'],[16,21],22)[0].auto,'');
  assert.equal(run(['Н','В'],[13,21,27])[0].level,'red');
});

test('Временная БД, архив, повтор, сохранность ручного ввода и отказ без прав',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE users(id TEXT);
    CREATE TABLE audit_log(id TEXT,user_id TEXT,created_at TEXT,action TEXT,entity TEXT,details_json TEXT);
    INSERT INTO audit_log VALUES('a','u1','2027-01-01 06:00:00','create','order','{}');
    CREATE TABLE audit_log_archive AS SELECT * FROM audit_log;
    INSERT INTO audit_log VALUES('b','u1','2027-01-01 15:00:00','create','order','{}'),
    ('c','u1','2027-01-01 18:00:00','login','session','{}');`);
  const people={};
  for(let n=1;n<=7;n++){
    db.prepare('INSERT INTO users VALUES(?)').run('u'+n);
    people['D0'+n]={name:'Тест '+n,ids:['u'+n]};
  }
  db.exec('PRAGMA query_only=ON');
  const config={people,month:'2027-01',spreadsheet:'demo'.repeat(6),sheetId:10};
  const values=[['Январь','Код','Диспетчер','План'],...Array.from({length:217},(_,i)=>
    [Math.floor(i/7)+1,'D0'+(i%7+1),'Тест '+(i%7+1),i?'В':'Д'])];
  const writes=[];
  const fake=async (url,{body})=>{
    if(url.endsWith(':batchUpdate')){
      assert.ok(!body.includes('Тест'));
      writes.push(JSON.parse(body).requests);
      return Response.json({});
    }
    return Response.json({valueRanges:[
      {valueRange:{range:"'Факт Январь 2027'!E4:M4",values:[titles]}},
      {valueRange:{range:"'Факт Январь 2027'!A4:D221",values}}]});
  };
  const titles=['Авто','✎ Вручную','Итог','Сверка','Операций','Первая','Последняя','После, мин','Комментарий'];
  const go=()=>sync(db,config,'demo',fake,start+48*h);
  await go();await go();
  assert.deepEqual(writes[0],writes[1]);
  const blocks=writes[0].map(r=>r.updateCells);
  assert.equal(blocks[0].rows[0].values[0].userEnteredValue.stringValue,'Д');
  assert.equal(blocks[2].rows[0].values[0].userEnteredValue.numberValue,2);
  for(const b of blocks) for(const r of b.rows) r.values.forEach((_,i)=>
    assert.ok([4,7,8,9,10,11].includes(b.start.columnIndex+i)));
  await assert.rejects(sync(db,config,'demo',async()=>new Response('',{status:403})),/403/);
  await assert.rejects(sync(db,config,'',fake));
  titles.reverse();
  await assert.rejects(go());
  titles.reverse();
  values.reverse();
  await assert.rejects(go());
  assert.equal(writes.length,2);
});
