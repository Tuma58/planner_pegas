import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../src/db.mjs';
import {safeShape,classifyRoute,eligibleRoutes,shadowWorker,trainingExamples} from '../src/assistant-routing.mjs';
import {saveAssistantQuestion} from '../src/assistant-queries.mjs';
import {languageWorker,languageReply} from '../src/assistant-language-worker.mjs';
const expected={primary:'position',secondary:'none',subject:'vehicle',period:'current',measure:'location'};
test('за пределы Планера уходит словарь, учебные данные и контрольные примеры разделены',async()=>{
  assert.equal(safeShape('Где ТС 287 Петров?'),'где тс #');
  assert.equal(safeShape('Цена перевозки 15000?'),null);
  const shape=safeShape('Маякни, где сейчас водитель Глеб Петров 987654?');
  await classifyRoute(shape,[],{key:'fixture',send:async(url,options)=>{
    assert.equal(url,'https://api.deepseek.com/chat/completions');
    assert.doesNotMatch(options.body,/Петров|987654|Глеб/iu);
    return Response.json({choices:[{message:{content:JSON.stringify(expected)}}]});
  }});
  const db=openDatabase(':memory:',{username:'reviewer',password:'fixture-password',fullName:'Тест'});
  try{
    const user=db.prepare("SELECT * FROM users WHERE username='reviewer'").get();
    const label=JSON.stringify(expected);
    const insert=(key,holdout,shape,match)=>{
      db.prepare('INSERT INTO assistant_inbox(user_id,request_key,question) VALUES(?,?,?)').run(user.id,key,shape);
      db.prepare('INSERT INTO assistant_shadow(user_id,request_key,shape,reference,result,matched,holdout) VALUES(?,?,?,?,?,?,?)').run(user.id,key,shape,label,label,match,holdout);
    };
    for(let i=0;i<20;i++) insert('t'+i,0,'training'+i,1);
    for(let i=0;i<9;i++) insert('v'+i,1,'validation'+i,1);
    insert('repeat',1,'validation0',1);
    assert.deepEqual(eligibleRoutes(db),[]);
    insert('v9',1,'validation9',1);
    assert.deepEqual(eligibleRoutes(db),['position']);
    assert.ok(trainingExamples(db,'new').every(r=>!r.question.includes('validation')));
    db.prepare('INSERT INTO assistant_feedback VALUES(?,?,?)').run(user.id,'t19','source');
    assert.deepEqual(eligibleRoutes(db),[]);
    assert.ok(trainingExamples(db,'new').every(r=>r.question!=='training19'));
    insert('err',1,'validation10',0);
    assert.deepEqual(eligibleRoutes(db),[]);
  }finally{db.close();}
});
test('сотрудник получает ответ DeepSeek, пока фоновый разбор ещё выполняется',async()=>{
  const db=openDatabase(':memory:',{username:'reviewer',password:'fixture-password',fullName:'Тест'});
  try{
    const user=db.prepare("SELECT * FROM users WHERE username='reviewer'").get();
    const question='Маякни, докуда доехала 287';
    const env={ASSISTANT_LANGUAGE_ENABLED:'true'};
    saveAssistantQuestion(db,user,'slow-shadow',question,env,()=>{}, {},true);
    const holding=Promise.withResolvers();
    const shadow=shadowWorker(db,async()=>{await holding.promise;return expected;})();
    const done=Promise.withResolvers();
    let remote=0;
    const run=languageWorker(db,{env,agentKey:()=> 'fixture',notify:done.resolve,sendMessage:()=>{},staffSettings:()=>({}),
      teacher:async()=>{remote++;return expected;},understand:()=>{throw Error('unexpected local inference');}});
    run();
    await done.promise;
    assert.equal(remote,1);
    assert.equal(db.prepare('select result from assistant_shadow').get().result,null);
    assert.notEqual(languageReply(db,user,'slow-shadow',question).status,'processing');
    holding.resolve();await shadow;
    assert.equal(JSON.parse(db.prepare('select result from assistant_shadow').get().result).primary,'position');
    assert.equal(trainingExamples(db,'other').length,0);
  }finally{db.close();}
});
