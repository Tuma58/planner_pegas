import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../src/db.mjs';
import {saveAssistantQuestion,assistantReply} from '../src/assistant-queries.mjs';

test('диалог диспетчера: место, факты двух точек и предельное время выезда',()=>{
  const db=openDatabase(':memory:',{username:'tester',password:'test-password',fullName:'Тест'});
  try{
    const admin=db.prepare("SELECT * FROM users WHERE username='tester'").get();
    const user={...admin,role:'dispatcher',roles_json:null};
    db.exec(`INSERT INTO vehicles(id,plate,type_id) SELECT 'test-v','А474ВС999',id FROM vehicle_types LIMIT 1;
      INSERT INTO trips(id,vehicle_id,from_zone_id,to_zone_id,starts_at,ends_at,distance_km,revenue_vat,status)
      SELECT 'test-t','test-v',id,id,datetime('now'),datetime('now','+1 day'),50,0,'run' FROM zones LIMIT 1;
      INSERT INTO trip_stops(id,trip_id,seq,kind,point,actual_arrival,work_finished_at,actual_departure)
      VALUES('d1','test-t',1,'D','Первая',datetime('now','-2 hours'),datetime('now','-1 hour'),datetime('now','-1 hour')),
      ('d2','test-t',2,'D','Вторая',datetime('now'),NULL,NULL);
      INSERT INTO trip_stops(id,trip_id,seq,kind,point,planned_arrival)
      VALUES('p','test-t',3,'P','Тестовый склад',datetime('now','+10 hours'));
      INSERT INTO vehicle_positions(vehicle_id,latitude,longitude,fixed_at) VALUES('test-v',53,45,datetime('now'));
      INSERT INTO addresses(id,name,address,latitude,longitude) VALUES('test-a','Тестовый склад','Тестовый склад',53.1,45.2);`);
    function ask(question,id){
      saveAssistantQuestion(db,user,id,question,{},()=>{});
      return assistantReply(db,user,id,question);
    }
    assert.match(ask('Где А474ВС999?','one').text,/А474ВС999/);
    const fact=ask('Выгрузили?','two');
    assert.match(fact.text,/Первая.+завершена/);assert.match(fact.text,/Вторая.+не подтверждено/);
    const q='Когда нужно выехать, чтобы успеть на следующую погрузку?';
    const forecast=ask(q,'three');
    assert.equal(forecast.tripId,'test-t');
    assert.match(forecast.text,/Тестовый склад.+нужно выехать до.+Уточните у водителя/);
    db.exec("UPDATE vehicle_positions SET fixed_at=datetime('now','-3 hours') WHERE vehicle_id='test-v'");
    assert.match(assistantReply(db,user,'three',q).text,/свежая позиция/);
    assert.equal(assistantReply(db,{id:'stranger',role:'guard',active:1},'three',q).status,'denied');
    assert.equal(assistantReply(db,{...user,id:'other'},'three',q).status,'clarify');
  }finally{db.close();}
});
