import {mileageReport} from '../src/mileage-report.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from '../src/db.mjs';
import {openInternalReader} from '../src/assistant-internal.mjs';
import {resolveAssistantQuery,saveAssistantQuestion} from '../src/assistant-queries.mjs';
import {languageReply,languageWorker} from '../src/assistant-language-worker.mjs';
import {safeShape} from '../src/assistant-routing.mjs';

test('локальное чтение: история, выпуск, поручения и изоляция исходящих запросов',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'internal-planner-'));
  const path=join(dir,'test.db');
  const db=openDatabase(path,{username:'tester',password:'fixture-password',fullName:'Тест'});
  const close=openInternalReader(db,path);
  try{
    const admin=db.prepare("SELECT * FROM users WHERE username='tester'").get();
    const actor=role=>({...admin,role,roles:JSON.stringify([role]),role_sets:null});
    const dispatcher=actor('dispatcher'),manager=actor('manager');
    const ask=(q,user=dispatcher)=>resolveAssistantQuery(db,user,q);
    db.exec(`INSERT INTO vehicles(id,plate,type_id) SELECT 'test-v','А474ВС999',id FROM vehicle_types LIMIT 1;
      INSERT INTO trips(id,vehicle_id,from_zone_id,to_zone_id,starts_at,ends_at,distance_km,revenue_vat,status)
      SELECT 'test-t','test-v',id,id,datetime('now','+1 hour'),datetime('now','+1 day'),50,985321,'run' FROM zones LIMIT 1;
      INSERT INTO trip_stops(id,trip_id,seq,kind,point,planned_arrival)
      VALUES('p','test-t',1,'P','Тестовый склад',datetime('now','+2 hours'));
      INSERT INTO repair_orders(id,vehicle_id,status,purpose,arrived_at) VALUES
        ('a','test-v','released','ремонт','2026-11-02'),('b','test-v','released','ремонт','2026-11-20'),
        ('c','test-v','in_progress','ремонт',CURRENT_TIMESTAMP);
      INSERT INTO repair_jobs(id,order_id,title,status) VALUES('ja','a','Замена насоса','done'),('jb','b','Замена насоса','done');
      UPDATE integration_connectors SET token_cipher='test-never-disclose',config_json='{"password":"test-credential"}';
      INSERT INTO users(id,username,full_name,role,password_hash) SELECT 'other','other','Тест','logist',password_hash FROM users WHERE username='tester';
      INSERT INTO messages(kind,text,recipient_id,author_id) VALUES('user','А474ВС999 скрытое сообщение','other','other');`);
    const q='Проанализируй историю ремонтов ТС А474ВС999 за ноябрь 2026: какие работы повторялись и готов ли он к погрузке?';
    const env={ASSISTANT_LANGUAGE_ENABLED:'true'};
    saveAssistantQuestion(db,manager,'repair',q,env,()=>assert.fail('handoff'),{},true);
    assert.equal(safeShape(q),null);
    const stopFetch=test.mock.method(globalThis,'fetch',()=>assert.fail('external request'));
    languageWorker(db,{env,agentKey:()=> 'fixture',notify:()=>{},staffSettings:()=>({})})();
    await new Promise(resolve=>setImmediate(resolve));
    const reply=languageReply(db,manager,'repair',q);
    assert.match(reply.text,/Замена насоса — в 2/);assert.match(reply.text,/Тестовый склад/);
    const reopened=languageReply(db,dispatcher,'repair',q);
    assert.doesNotMatch(reopened.text,/Замена насоса|одинаковые работы/);assert.match(reopened.text,/запросите у ремзоны/);
    assert.doesNotMatch(reopened.text,/Доска выпуска|985321/);
    assert.match(ask(q,admin).text,/Доска выпуска/);
    assert.equal(ask(q,actor('guard')).status,'denied');
    const dossier=ask('Полную картину по машине А474ВС999');
    assert.match(dossier.text,/доступной переписке: 0/);
    assert.match(ask('Найди в переписке «А474ВС999»').text,/совпадений нет/);
    db.prepare("INSERT INTO messages(kind,text,recipient_id,author_id) VALUES('user','А474ВС999 сводка',?,'other')").run(admin.id);
    assert.match(ask('Найди в переписке «А474ВС999»').text,/переписке: 1/);
    const search=ask('Найди по всему Планеру «А474ВС999»');
    assert.match(search.text,/ТС: А474ВС999/);assert.match(search.text,/Сообщения: №/);
    const guardSearch=ask('Найди по всему Планеру «А474ВС999»',actor('guard'));
    assert.doesNotMatch(guardSearch.text,/ТС: А474ВС999/);
    assert.equal(ask('Статус интеграций').status,'denied');
    const integrations=ask('Статус интеграций',admin);
    assert.match(integrations.text,/1С/);assert.doesNotMatch(integrations.text,/test-never-disclose|test-credential/);
    assert.equal(ask('Покажи токен интеграции',admin).status,'denied');
    assert.equal(db.prepare('SELECT count(*) n FROM assistant_language_jobs').get().n,0);
    assert.equal(db.prepare('SELECT count(*) n FROM assistant_shadow').get().n,0);
    assert.equal(stopFetch.mock.callCount(),0);
    stopFetch.mock.restore();
  }finally{close();db.close();rmSync(dir,{recursive:true});}
});

test('пробег в чате совпадает с отчётом и учитывает период, неоднозначность и права',()=>{
  const dir=mkdtempSync(join(tmpdir(),'assistant-mileage-'));
  const path=join(dir,'test.db');
  const db=openDatabase(path,{username:'tester',password:'fixture-password',fullName:'Тест'});
  const close=openInternalReader(db,path);
  try{
    const user=db.prepare("SELECT * FROM users WHERE username='tester'").get();
    const question='Какой пробег в ноябре у 984?';
    const now=Date.parse('2026-12-02T10:00:00Z');
    const ask=(q,actor=user)=>resolveAssistantQuery(db,actor,q,now);
    db.exec(`UPDATE vehicles SET plate='Р700ВН58-тест' WHERE plate='р984вн58';
      INSERT INTO vehicles(id,plate,type_id) SELECT 'm1','А984ВС999',id FROM vehicle_types LIMIT 1;
      INSERT INTO vehicle_odometers VALUES ('m1','2026-11-01',9000),('m1','2026-11-02',9020),('m1','2026-12-01',9240)`);
    const report=mileageReport(db,'2026-11-01','2026-12-01');
    const row=report.perVehicle.find(r=>r.plate==='А984ВС999');
    assert.equal(row.km,240);
    const reply=ask(question);
    assert.match(reply.text,/А984ВС999 · 2026-11-01 — 2026-11-30/);
    assert.match(reply.text,/240 км \(по одометру\)/);
    const explicit='Пробег 984 за ноябрь 2026';
    saveAssistantQuestion(db,user,'mileage',explicit,{ASSISTANT_LANGUAGE_ENABLED:'true'},()=>assert.fail('handoff'),{},true);
    assert.match(languageReply(db,user,'mileage',explicit).text,/240 км/);
    assert.equal(db.prepare('SELECT count(*) n FROM assistant_language_jobs').get().n,0);
    assert.match(ask('Пробег 984 с 2026-11-01 по 2026-11-01').text,/20 км/);
    assert.match(ask('Пробег 984 за октябрь').text,/Движение не подтверждено/);
    db.exec("INSERT INTO vehicles(id,plate,type_id) SELECT 'm2','К984ЕК58',id FROM vehicle_types LIMIT 1");
    assert.equal(ask(question).status,'clarify');
    assert.match(ask(question).text,/А984ВС999.*К984ЕК58/);
    const guard={...user,role:'guard',roles:'["guard"]',role_sets:null};
    assert.equal(ask(question,guard).status,'denied');
    assert.doesNotMatch(ask(question,guard).text,/984/);
    assert.match(ask(question+' А984ВС999').text,/240 км/);
  }finally{close();db.close();rmSync(dir,{recursive:true});}
});

test('индекс версии и рабочие данные доступны через чат с проверкой роли',()=>{
  const dir=mkdtempSync(join(tmpdir(),'assistant-catalog-'));
  const path=join(dir,'test.db');
  const db=openDatabase(path,{username:'tester',password:'fixture-password',fullName:'Тест'});
  const close=openInternalReader(db,path);
  try{
    const admin=db.prepare("SELECT * FROM users WHERE username='tester'").get();
    const guard={...admin,role:'guard',roles:'["guard"]',role_sets:'["guard"]'};
    const ask=(q,user=admin)=>{
      const id=String(Math.random());
      saveAssistantQuestion(db,user,id,q,{ASSISTANT_LANGUAGE_ENABLED:'true'},()=>assert.fail('handoff'),{},true);
      assert.equal(safeShape(q),null);
      return languageReply(db,user,id,q);
    };
    const catalog=ask('Какие разделы Планера мне доступны?',guard);
    assert.match(catalog.text,/КПП/);
    assert.doesNotMatch(catalog.text,/ФОТ|Руководитель/);
    const question='Найди в коде mileageReport';
    assert.equal(ask(question,guard).status,'denied');
    const code=ask(question);
    assert.match(code.text,/src\/mileage-report\.mjs:\d+.*mileageReport/);
    assert.match(code.source,/Репозиторий · [a-f0-9]{12}/);
    assert.match(ask('Как в Планере рассчитывается пробег?').text,/одометра/);
    assert.doesNotMatch(ask('Моя рабочая сводка',guard).text,/рейсе/);
    assert.match(ask('Моя рабочая сводка').text,/рейсе/);
    assert.equal(ask('Текущая сводка по складу').analysis,true);
    assert.equal(db.prepare('SELECT count(*) n FROM assistant_language_jobs').get().n,0);
    assert.equal(db.prepare('SELECT count(*) n FROM assistant_shadow').get().n,0);
  }finally{close();db.close();rmSync(dir,{recursive:true});}
});
