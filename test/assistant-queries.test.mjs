import {externalForecastPayload} from '../src/assistant-external-forecast.mjs';
import {nearestCity} from '../src/assistant-location.mjs';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { assistantReply, resolveAssistantQuery, saveAssistantQuestion } from '../src/assistant-queries.mjs';

test('помощник читает источники и проверяет доступ к данным ТС', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE zones(id, name);
      CREATE TABLE zone_aliases(zone_id, alias);
      CREATE TABLE route_rates(from_zone_id, to_zone_id, distance_km);
      CREATE TABLE vehicles(id, plate);
      CREATE TABLE vehicle_positions(vehicle_id, latitude, longitude, fixed_at);
      CREATE TABLE vehicle_dispositions(vehicle_id, kind, starts_at, ends_at);
      CREATE TABLE kb_articles(id, question, answer, section, updated_at, helped DEFAULT 0, not_helped DEFAULT 0, audience DEFAULT '');
      CREATE TABLE assistant_search_examples(phrase,article_id);
      INSERT INTO zones VALUES (1, 'Пенза'), (2, 'Самара');
      INSERT INTO route_rates VALUES (1, 2, 420);
      INSERT INTO vehicles VALUES (1, 'А123ВС58');
      INSERT INTO vehicle_positions VALUES (1, 53.2, 45, '2026-11-27T08:00:00Z');
      INSERT INTO vehicle_dispositions VALUES (1, 'shift', '2026-11-28T08:00:00Z', '2026-11-28T16:00:00Z');
      INSERT INTO kb_articles(id,question,answer,section,updated_at) VALUES (1, 'Как оформить пересменку?', 'Откройте график ТС.', 'График', '2026-11-27');
    `);
    const reader = { active: 1, role: 'dispatcher' };
    const guard = { active: 1, role: 'guard' };
    const now = Date.parse('2026-11-27T08:20:00Z');
    const ask = (question, user = reader) => resolveAssistantQuery(db, user, question, now);

    db.exec('CREATE TABLE assistant_operations(operation_key TEXT PRIMARY KEY,steps TEXT)');
    const combo = 'Где машина А123ВС58 и когда пересменка?';
    assert.equal(resolveAssistantQuery(db,reader,combo,now,true).status,'answered');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM assistant_operations').get().n,1);
    assert.equal(ask(combo,guard).status,'denied');
    db.exec('UPDATE vehicle_positions SET longitude=46');
    assert.ok(ask(combo).text.includes(nearestCity(53.2,46).km+' км'));
    db.exec('UPDATE vehicle_positions SET longitude=45');
    db.exec('DELETE FROM vehicle_positions');
    assert.equal(ask(combo).status,'missing');
    db.exec("INSERT INTO vehicle_positions VALUES(1,53.2,45,'2026-11-27T08:00:00Z')");
    assert.match(ask('Где ТС А123ВС58?').text, /До Пензы примерно/);
    assert.match(ask('Где машина A123BC58?').text, /устареть/);
    assert.equal(ask('Где ТС А123ВС58?', guard).status, 'denied');
    assert.equal(ask('Где ТС?').status, 'clarify');
    assert.equal(ask('Какое расстояние от Пензы до Самары?').text, '420 км');
    assert.match(ask('Когда пересменка А123ВС58?').text, /28 нояб.*11:00/);
    assert.equal(ask('Как оформить пересменку?', guard).text, 'Откройте график ТС.');
    db.exec(`INSERT INTO vehicles VALUES (2,'р287ма58'),(3,'А770ВС287');
      INSERT INTO vehicle_positions VALUES (2,53.1,45.2,'2026-11-27T08:19:00Z')`);
    for (const question of ['где 287?', 'ГДЕ 287?', 'Где Р287МА58?', 'Где P287MA58?']) {
      assert.match(ask(question).text,/р287ма58.*До Пензы примерно/iu);
    }
    assert.equal(ask('где 287?',guard).status,'denied');
    db.exec("INSERT INTO vehicles VALUES (4,'К287ХТ58')");
    assert.equal(ask('где 287?').status,'clarify');
    assert.match(ask('где 287?').text,/Р287МА58/);
    assert.match(ask('где 287?').text,/К287ХТ58/);
    assert.equal(ask('где заказ 287?').status,'missing');
    assert.equal(ask('Где ТС А321ВС58?').status, 'missing');
  } finally {
    db.close();
  }
});

test('обращение уходит резервному получателю один раз, связанный ответ возвращается автору', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE kb_articles(id, question, answer, section, updated_at, helped DEFAULT 0, not_helped DEFAULT 0, audience DEFAULT '');
      CREATE TABLE assistant_search_examples(phrase,article_id);
      CREATE TABLE users(id, username, active, guest, deleted_at);
      CREATE TABLE assistant_inbox(user_id, request_key, question, PRIMARY KEY(user_id,request_key));
      CREATE TABLE assistant_vehicle_context(user_id,request_key,plate,trip_id);
      CREATE TABLE assistant_handoffs(user_id,request_key,recipient_id,message_id);
      CREATE TABLE messages(id INTEGER PRIMARY KEY, text, reply_to_id, author_id, recipient_id, chat_id, deleted_at);
      INSERT INTO users VALUES ('owner', 'queue', 1, 0, NULL);
      INSERT INTO users VALUES ('guest', 'disabled', 1, 1, NULL);
    `);
    const author = { id: 'author', active: 1, role: 'dispatcher' };
    const question = 'Куда передавать бумажные документы?';
    const env = { ASSISTANT_FALLBACK_OWNER: 'queue' };
    const send = (database, user, message) => {
      const row = database.prepare('INSERT INTO messages(text,author_id,recipient_id) VALUES(?,?,?)')
        .run(message.text, user.id, message.recipientId);
      return { ok: true, id: row.lastInsertRowid };
    };
    saveAssistantQuestion(db, author, 'first', question, env, send);
    saveAssistantQuestion(db, author, 'first', question, env, send);
    assert.equal(db.prepare('SELECT COUNT(*) count FROM messages').get().count, 1);
    assert.equal(assistantReply(db, author, 'first', question).status, 'forwarded');

    db.exec(`
      INSERT INTO messages(text,reply_to_id,author_id,recipient_id) VALUES
        ('Ответ из другой переписки',1,'guest','author'),
        ('Ответ владельца',1,'owner','author');
    `);
    assert.equal(assistantReply(db, author, 'first', question).text, 'Ответ владельца');
    assert.equal(assistantReply(db, { ...author, id: 'guest' }, 'first', question).status, 'missing');
  } finally {
    db.close();
  }
});

test('проверенные формулировки учитывают роль, оценку и конфликт статей', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE kb_articles(id,question,answer,section,updated_at,audience,helped,not_helped);
      CREATE TABLE assistant_search_examples(phrase,article_id);
      INSERT INTO kb_articles VALUES ('a','Оформление документов','Порядок А','','','logist',1,0);
      INSERT INTO assistant_search_examples VALUES ('как оформить ведомость','a');`);
    const ask = role => resolveAssistantQuery(db,{role,active:1},'Как оформить ведомость?');
    assert.equal(ask('logist').text,'Порядок А');
    assert.equal(ask('guard').status,'missing');
    db.exec("UPDATE kb_articles SET not_helped=2");
    assert.equal(ask('logist').status,'missing');
    db.exec(`UPDATE kb_articles SET not_helped=0;
      INSERT INTO kb_articles VALUES ('b','Справочник','Порядок Б','','','logist',1,0);
      INSERT INTO assistant_search_examples VALUES ('как оформить ведомость','b');`);
    assert.equal(ask('logist').status,'missing');
  } finally { db.close(); }
});

test('диалог «где 287?» → прогноз выгрузки → расчёт по координатам', () => {
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE vehicles(id,plate);
      INSERT INTO vehicles VALUES(1,'р287ма58');
      CREATE TABLE trips(id,vehicle_id,status,order_no);
      INSERT INTO trips VALUES('t',1,'run','123');
      CREATE TABLE trip_stops(trip_id,seq,kind,point,planned_arrival,actual_arrival,actual_departure);
      INSERT INTO trip_stops VALUES('t',1,'D','База',strftime('%Y-%m-%dT%H:%M:%SZ','now','+1 day'),NULL,NULL);
      CREATE TABLE addresses(name,address,latitude,longitude);
      INSERT INTO addresses VALUES('База','База',54.1,45.2);
      CREATE TABLE vehicle_positions(vehicle_id,latitude,longitude,fixed_at);
      INSERT INTO vehicle_positions VALUES(1,54,45.2,strftime('%Y-%m-%dT%H:%M:%SZ','now'));
      CREATE TABLE assistant_inbox(user_id,request_key,question,created_at DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE assistant_vehicle_context(user_id,request_key,plate,trip_id);
      CREATE TABLE assistant_handoffs(user_id,request_key,recipient_id,message_id);
      INSERT INTO assistant_inbox(user_id,request_key,question) VALUES
        ('u','1','где 287?'),('u','2','287 успевает на плановую выгрузку?'),
        ('other','3','где 123?'),('u','4','Проверь по координатам до выгрузки и подсчитай успевает ли');`);
    const ask=(key,role='dispatcher')=>assistantReply(db,{id:'u',active:1,role},key,
      db.prepare('SELECT question FROM assistant_inbox WHERE request_key=?').get(key).question,()=>({techSpeedKmh:50}));
    assert.equal(ask('1').source,'Pilot');
    assert.match(ask('2').text,/13 км/);
    assert.match(ask('4').text,/успевает с запасом/);
    db.prepare('UPDATE trips SET order_no=?').run('Ставка 77000');
    const question='287 успевает на выгрузку? Зарплата 55000.';
    const withMoney=assistantReply(db,{id:'u',active:1,role:'dispatcher'},'2',question,()=>({techSpeedKmh:50}));
    const outgoing=externalForecastPayload(withMoney);
    assert.equal(outgoing.operation,'assess_unloading_forecast');
    assert.deepEqual(Object.keys(outgoing.stops[0]).sort(),['marginMinutes','pastDeadline','priorUnconfirmed','remainingKm','state']);
    assert.doesNotMatch(JSON.stringify(outgoing),/Ставка|Зарплата|77000|55000|287|База/u);
    assert.equal(externalForecastPayload(ask('4','guard')),null);
    assert.equal(ask('4','guard').status,'denied');
    db.exec("UPDATE vehicle_positions SET fixed_at='2020-01-01T00:00:00Z'");
    assert.match(ask('4').text,/свежая позиция/);
    db.exec("INSERT INTO trip_stops SELECT trip_id,2,kind,point,planned_arrival,NULL,NULL FROM trip_stops");
    assert.match(ask('4').text,/Ближайшая выгрузка[\s\S]+Выгрузка 2/);
  } finally { db.close(); }
});

test('ориентир Pilot: Омск, точная граница между городами и отсутствующие координаты',()=>{
  assert.equal(nearestCity(54.99,73.37).genitive,'Омска');
  const two=[['А','А',55,40],['Б','Б',55,42]];
  assert.equal(nearestCity(55,40.9999,two).name,'А');
  assert.equal(nearestCity(55,41.0001,two).name,'Б');
  assert.equal(nearestCity(55,40,two).km,0);
  assert.equal(nearestCity(null,40,two),null);
});

test('девять рабочих формулировок: позиция, все выгрузки, задание, водитель и личное сообщение',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE vehicles(id,plate);
      INSERT INTO vehicles VALUES(1,'Р287МА58'),(2,'Р459ХУ58'),(3,'С669МХ58');
      CREATE TABLE vehicle_positions(vehicle_id,latitude,longitude,fixed_at);
      INSERT INTO vehicle_positions SELECT id,55,73,CURRENT_TIMESTAMP FROM vehicles;
      CREATE TABLE trips(id,vehicle_id,status,order_no,starts_at);
      INSERT INTO trips VALUES('t1',1,'run','101','2026-11-25'),('t2',2,'run','102','2026-11-25'),
        ('t3',3,'run','103','2026-11-25'),('next',2,'plan','104','2026-11-28');
      CREATE TABLE trip_stops(trip_id,seq,kind,point,planned_arrival,actual_arrival,actual_departure);
      INSERT INTO trip_stops SELECT id,1,'D','Склад',datetime('now','+2 days'),NULL,NULL FROM trips;
      INSERT INTO trip_stops SELECT trip_id,2,'D','Терминал',planned_arrival,NULL,NULL FROM trip_stops WHERE trip_id='t1';
      CREATE TABLE addresses(id,name,address,latitude,longitude);
      INSERT INTO addresses VALUES(1,'Склад','Склад',55,74),(2,'Терминал','Терминал',55,75);
      CREATE TABLE vehicle_dispositions(vehicle_id,kind,purpose,address_id,starts_at,ends_at,arrived_at);
      CREATE TABLE drivers(id,full_name,status,vehicle_id);
      INSERT INTO drivers VALUES('driver','Апаликов Иван','active',2);
      CREATE TABLE driver_assignments(driver_id,vehicle_id,starts_at,ends_at,created_at);
      CREATE TABLE app_meta(key,value);
      CREATE TABLE schedule_crews(id,body);
      CREATE TABLE assistant_inbox(user_id,request_key,question,created_at DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE assistant_vehicle_context(user_id,request_key,plate,trip_id);
      CREATE TABLE assistant_handoffs(user_id,request_key,recipient_id,message_id);`);
    const day=new Date(Date.now()+86400000).toISOString().slice(0,10);
    const codes=Array(Number(day.slice(8))-1).fill('').concat('П');
    db.prepare('INSERT INTO schedule_crews VALUES(?,?)').run('crew',JSON.stringify({id:'crew',drv:[{fio:'Апаликов Иван',plan:{[day.slice(0,7)]:codes}}]}));
    const ask=q=>{
      db.prepare('INSERT INTO assistant_inbox(user_id,request_key,question) VALUES(?,?,?)').run('u',q,q);
      return assistantReply(db,{id:'u',role:'dispatcher',active:1},q,q,()=>({techSpeedKmh:50}));
    };
    assert.match(ask('где 287?').text,/Р287МА58/);
    assert.match(ask('287 успевает на плановую выгрузку?').text,/Склад[\s\S]+Терминал/);
    assert.match(ask('Проверь по координатам от фактического местоположения до выгрузки, и по норме транзитного времени подсчитай успевает к платновому времени выгрузки или нет').text,/Ближайшая выгрузка[\s\S]+Выгрузка 2/);
    db.exec("UPDATE trip_stops SET planned_arrival='2020-01-01T00:00:00Z' WHERE trip_id='t1' AND seq=1");
    const overdue=ask('287 успевает на выгрузку?');
    assert.match(overdue.text,/Плановый срок уже прошёл[\s\S]+Прогноз условный/);
    assert.match(ask('где 459').text,/Р459ХУ58/);
    assert.match(ask('какое у него следующее задание?').text,/Р459ХУ58[\s\S]+102[\s\S]+104/);
    assert.match(ask('где 669?').text,/С669МХ58/);
    assert.match(ask('успевает на выгрузку?').text,/С669МХ58[\s\S]+Прогноз/);
    assert.match(ask('когда пересменка у Апаликова?').text,/Апаликов Иван · Р459ХУ58.+По графику водителя/);
    const draft=ask('отправь сообщение Глебу Петрову,\nСпроси как дела?');
    assert.equal(draft.status,'message');
    assert.equal(draft.body,'Как дела?');
    db.exec("INSERT INTO drivers VALUES('second','Апаликов Пётр','active',NULL)");
    assert.equal(ask('Когда пересменка у Апаликова?').status,'clarify');
  } finally { db.close(); }
});
