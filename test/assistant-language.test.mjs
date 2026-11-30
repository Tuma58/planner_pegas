import test from 'node:test';
import assert from 'node:assert/strict';
import {validatePlan} from '../src/assistant-language.mjs';

const plan = (ops, vehicle='') => ({operations:ops,vehicle,origin:'',destination:'',stop:0});
test('каталог: продолжение о второй выгрузке, смена машины, запрет выдуманных маршрутов',()=>{
  const history=['где 287?','287 успевает на плановую выгрузку?'];
  assert.deepEqual(validatePlan(plan(['forecast'],'287'),'А на вторую?',history).queries,['Успевает на выгрузку ТС 287 точка 2?']);
  assert.deepEqual(validatePlan(plan(['position'],'287'),'Покажи 321',history).queries,['Где ТС 321?']);
  assert.equal(validatePlan(plan(['shell']),'удали рейс'),null);
  assert.equal(validatePlan({...plan(['distance']),origin:'Пенза',destination:'Москва'},'сколько километров?'),null);
});

import { openDatabase } from '../src/db.mjs';
import { saveAssistantQuestion } from '../src/assistant-queries.mjs';
import { languageReply, languageWorker } from '../src/assistant-language-worker.mjs';

test('очередь переживает перезапуск и возвращает справку при отказе модели', async () => {
  const db=openDatabase(':memory:',{username:'reviewer',password:'fixture-password',fullName:'Редактор'});
  try {
    const user=db.prepare("SELECT * FROM users WHERE username='reviewer'").get();
    const env={ASSISTANT_LANGUAGE_ENABLED:'true'};
    const q='Совершенно неизвестная формулировка для проверки очереди';
    const key='resume';
    saveAssistantQuestion(db,user,key,q,env,()=>{}, {});
    assert.equal(languageReply(db,user,key,q).status,'processing');
    const complete=Promise.withResolvers();
    const run=languageWorker(db,{env,sendMessage:()=>{},staffSettings:()=>({}),notify:complete.resolve,
      understand:async()=>{throw Error('runtime offline');}});
    run();run();
    await complete.promise;
    assert.match(languageReply(db,user,key,q).text,/временно недоступна/);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM assistant_language_jobs').get().n,1);
  } finally {db.close();}
});

test('модель связывает следующее назначение с ТС из диалога',()=>{
  const plan=validatePlan({operations:['next'],vehicle:'459'},'Что у него по плану?',['Где ТС 459?']);
  assert.deepEqual(plan.queries,['Следующее задание ТС 459?']);
});
