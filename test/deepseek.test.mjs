import assert from 'node:assert/strict';
import test from 'node:test';
import { probeDeepSeek } from '../src/deepseek.mjs';

test('проверка DeepSeek передаёт только ключ фиксированному сервису и проверяет список моделей', async () => {
  const ok = await probeDeepSeek('fixture',async (url,options) => {
    assert.equal(url,'https://api.deepseek.com/models');
    assert.deepEqual(options.headers,{Authorization:'Bearer fixture'});
    assert.equal(options.body,undefined);
    assert.equal(options.redirect,'error');
    return Response.json({data:[{id:'test-model'}]});
  });
  assert.deepEqual(ok,{ok:true});
  for (const status of [401,403,429,500,200]) {
    const failure = await probeDeepSeek('fixture',async () => Response.json({error:'fixture'},{status}));
    assert.ok(failure.error);
    assert.ok(!JSON.stringify(failure).includes('fixture'));
  }
});

import {openDatabase} from '../src/db.mjs';
import {agentSession,runDeepSeekAgent,renderAgentResult} from '../src/deepseek-agent.mjs';

test('агент сам читает инструменты, защищает поля и перепроверяет доступ при открытии истории', async()=>{
  const db=openDatabase(':memory:',{username:'reader',password:'fixture-password',fullName:'Администратор'});
  try{
    const u=db.prepare("SELECT * FROM users WHERE username='reader'").get();
    db.prepare('INSERT INTO drivers(id,full_name) VALUES(?,?)').run('df','Тестов Дмитрий');
    db.prepare("INSERT INTO arm_tasks(id,from_user_id,to_user_id,to_driver_id,title,due_at) VALUES('tf',?,'','df','Сверить: премия 987654','2030-01-01')").run(u.id);
    const question='Какое задание у Тестова Дмитрия?';
    const session=agentSession(db,u,question,['личное сообщение: ставка 77777']);
    let round=0;
    const send=async(url,opts)=>{
      assert.equal(url,'https://api.deepseek.com/chat/completions');
      assert.doesNotMatch(opts.body,/Тестов|987654|77777|премия|ставка/iu);
      if(JSON.parse(opts.body).response_format) return Response.json({choices:[{message:{content:'{"selected":["tasks"]}'}}]});
      const batch=[['subject'],['tasks','vehicle']][round++];
      const message=batch?{tool_calls:batch.map((name,i)=>({id:'c'+i,type:'function',function:{name,arguments:'{}'}}))}:{content:'Есть открытое поручение.'};
      return Response.json({choices:[{message}]});
    };
    const result=await runDeepSeekAgent(session,'fixture',send);
    assert.ok(result.external);
    assert.deepEqual(result.calls,['subject','tasks','vehicle']);
    assert.match(renderAgentResult(session,result).text,/Сверить/);
    assert.equal(agentSession(db,u,'Какая зарплата у Тестова?'),null);
    let failure=await runDeepSeekAgent(agentSession(db,u,question),'fixture',async()=>Response.json({},{status:503}));
    assert.equal(failure.external,false);
    assert.match(renderAgentResult(agentSession(db,u,question),failure).text,/Ниже факты Планера/);
    db.prepare("INSERT INTO drivers(id,full_name) VALUES('df2','Тестов Пётр')").run();
    const qualified=agentSession(db,u,question);
    assert.equal(qualified.read('subject').matches,1);
    const ambiguous=agentSession(db,u,'Что делает Тестов?');
    ambiguous.complete();
    assert.equal(ambiguous.outputs.size,1);
    assert.match(ambiguous.lines.get('subject'),/Уточните/);
    db.prepare("UPDATE users SET active=0 WHERE id=?").run(u.id);
    assert.equal(renderAgentResult(session,result).status,'denied');
  }finally{db.close();}
});
