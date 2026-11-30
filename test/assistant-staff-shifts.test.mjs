import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {resolveAssistantQuery} from '../src/assistant-queries.mjs';
import {languageReply} from '../src/assistant-language-worker.mjs';
import {validatePlan} from '../src/assistant-language.mjs';
test('кадровый отчёт: период, ночная смена через границу месяца, незаполненный график и права',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    db.exec(`CREATE TABLE users(id,full_name,deleted_at);
      CREATE TABLE staff_shifts(user_id,day,kind); CREATE TABLE audit_log(user_id,created_at,action);
      INSERT INTO users VALUES('e','Петров Глеб',NULL),('k','Иванов Илья',NULL);
      INSERT INTO audit_log VALUES('e','2026-11-10 01:00:00','login'),('e','2026-11-10 18:00:00','login');
      INSERT INTO staff_shifts VALUES('k','2026-10-31','night'),('k','2026-10-02','day'),('k','2026-10-03','day');
      INSERT INTO audit_log VALUES('k','2026-11-01 03:00:00','login'),('k','2026-10-02 04:00:00','login');`);
    const ask=(q,role='manager')=>resolveAssistantQuery(db,{active:1,role},q,Date.parse('2026-11-27T08:00:00Z'));
    const q='Сколько смен в ноябре отработал Глеб Петров?';
    assert.match(ask(q).text,/27.11.2026.+График смен за период не заполнен.+Дней с входом в Планер: 1/);
    assert.equal(ask(q,'guard').status,'denied');
    db.exec("CREATE TABLE assistant_language_jobs(user_id,request_key,state,extra_queries,operations,original)");
    db.prepare("INSERT INTO assistant_language_jobs VALUES('mgr','old','ready','[]',?,?)").run('["shift"]',q);
    const recovered=languageReply(db,{id:'mgr',role:'manager',active:1},'old','Когда пересменка у логиста?');
    assert.match(recovered.text,/Петров Глеб.+График смен за период не заполнен/);
    assert.match(ask('Сколько ночных смен в прошлом месяце отработал Илья Иванов?').text,/ночных смен: 1.+Подтверждено входом: 1/);
    assert.match(ask('Сколько дневных смен отработал Иванов в октябре 2026?').text,/дневных смен: 2.+Подтверждено входом: 1/);
    assert.equal(ask('Сколько смен отработал Иванов?').status,'clarify');
    db.exec("INSERT INTO users VALUES('t','Иванов Павел',NULL)");
    assert.equal(ask('Сколько смен отработал Иванов в октябре?').status,'clarify');
    for(const op of ['shift','risks']) assert.equal(validatePlan({operations:[op]},q),null);
  } finally{db.close();}
});
