import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {resolveAssistantQuery} from '../src/assistant-queries.mjs';
import {languageReply} from '../src/assistant-language-worker.mjs';
import {safeShape,bindRoute} from '../src/assistant-routing.mjs';

test('источник и период ответа для оперативных вопросов',()=>{
  const db=new DatabaseSync(':memory:');
  const now=Date.parse('2026-11-27T10:00:00Z');
  const user={id:'a',role:'dispatcher',active:1};
  const ask=q=>resolveAssistantQuery(db,user,q,now);
  try{
    db.exec(`CREATE TABLE vehicles(id,plate); INSERT INTO vehicles VALUES(1,'С669МХ58');
      CREATE TABLE trailer_positions(vehicle_id,number,sensors_json);
      CREATE TABLE trips(id,order_no,vehicle_id,status,starts_at,temperature_mode);
      INSERT INTO trips VALUES(1,'Тест',1,'run','2026-11-25','+2');
      CREATE TABLE trip_stops(trip_id,seq,kind,point,planned_arrival,actual_arrival,actual_departure,work_finished_at);
      INSERT INTO trip_stops VALUES(1,1,'D','г. Омск','2026-11-27 21:00','2026-11-27 09:00',NULL,NULL),
        (1,2,'D','Новосибирск','2026-11-28 15:00',NULL,NULL,NULL),
        (1,3,'D','ул. Новосибирская','2026-11-28 15:00',NULL,NULL,NULL),
        (1,4,'D','Чита','2026-11-28 15:00',NULL,NULL,NULL);
      CREATE TABLE addresses(name,address);
      CREATE TABLE assistant_language_jobs(user_id,request_key,original,state,operations,extra_queries);
      INSERT INTO assistant_language_jobs VALUES('a','q','669 выгрузили?','ready','["external_agent"]','[]');`);
    const q='Какая температура в прицепе 669?';
    const sensor=(name,dig,at)=>({name,dig,at});
    db.prepare('INSERT INTO trailer_positions VALUES(1,?,?)').run('прицеп',JSON.stringify([
      sensor('Ошибка Датчик температуры 1',1,now/1000),sensor('Средняя температура',-17.67,now/1000)]));
    assert.match(ask(q).text,/-17.67 °C/);
    assert.equal(resolveAssistantQuery(db,user,q,now+181*60000).text.includes('Свежих показаний датчиков нет'),true);
    assert.match(ask('Какой задан температурный режим для 669?').text,/\+2/);
    assert.equal(resolveAssistantQuery(db,{...user,role:'guard'},q,now).status,'denied');
    const report=ask('Сколько ТС завтра выгружаются в Сибири и в каких городах?').text;
    assert.match(report,/2026-11-28.*1 ТС/);assert.match(report,/Омск — 1/);assert.match(report,/Новосибирск — 1/);
    assert.match(report,/однозначного города: 1/);assert.doesNotMatch(report,/Чита/);
    assert.match(languageReply(db,user,'q','Прогноз выгрузки 669').text,/завершение выгрузки не подтверждено, отмечено прибытие/);
    db.exec("UPDATE trip_stops SET work_finished_at='2026-11-27 10:00' WHERE seq=1");
    assert.match(ask('669 выгрузили?').text,/выгрузка завершена/);
    assert.equal(bindRoute({primary:'forecast',secondary:'none'},q,[]),null);
    assert.equal(safeShape('Сумма за перевозку и температура в прицепе 669?'),null);
    assert.match(safeShape(q),/температура в прицепе #/);
    db.exec(`CREATE TABLE drivers(id,full_name,status,vehicle_id);
      INSERT INTO drivers VALUES('d','Загребин Дмитрий Владимирович','active',1),('m','Загребин Максим','active',NULL);
      CREATE TABLE driver_assignments(driver_id,vehicle_id,starts_at,ends_at,created_at);
      CREATE TABLE vehicle_dispositions(vehicle_id,kind,arrived_at,purpose,id,driver_notified_at);
      ALTER TABLE trips ADD COLUMN driver_notified_at;
      UPDATE trips SET driver_notified_at='2026-11-27 08:00';
      CREATE TABLE assistant_inbox(user_id,request_key,question,created_at);
      INSERT INTO assistant_inbox VALUES('a','p','Пересменка у Дмитрий Загребин?','2026-11-27 08:01'),
        ('a','n','Загребу отправили следующее задание?','2026-11-27 08:09');`);
    const notify='Загребу отправили следующее задание?';
    assert.equal(ask(notify).status,'clarify');
    const contextual=languageReply(db,user,'n',notify);
    assert.match(contextual.text,/Загребин Дмитрий.+получение им сообщения не подтверждены/);
    assert.match(contextual.text,/отметка об уведомлении в карточке/);
    db.exec("UPDATE assistant_inbox SET created_at='2026-11-27 07:00' WHERE request_key='p'");
    assert.equal(languageReply(db,user,'n',notify).status,'clarify');
    const draft=ask('спроси у Киселёвой написала ли она письмо?');
    assert.equal(draft.status,'message');assert.equal(draft.person,'Киселёвой');assert.equal(draft.body,'Написали ли Вы письмо?');
  }finally{db.close();}
});
