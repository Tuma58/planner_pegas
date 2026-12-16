import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentClient } from '../src/login-policy.mjs';

test('Явные признаки браузера агента и обычные клиенты', () => {
  for (const ua of ['Codex/1','ChatGPT-User/1.0','OpenAI/1','Claude-User','Perplexity/2','Comet/1'])
    assert.ok(agentClient({'user-agent':ua}));
  assert.equal(agentClient({'signature-agent':'"https://chatgpt.com"'}),'openai');
  assert.equal(agentClient({'sec-ch-ua':'"Chromium";v="133", "ChatGPT Atlas";v="1"'}),'openai');
  assert.equal(agentClient({'x-requested-with':'com.openai.chatgpt'}),'openai');
  for (const ua of ['Mozilla/5.0 Chrome/159.0.0.0 Safari/537.36','Mobile/15E148 Safari/604.1',
    'Mozilla/5.0 Android wv','Firefox/133','Telegram','okhttp/4.0','curl/8','MyCodexApp',''])
    assert.equal(agentClient({'user-agent':ua}),null);
});

test('До чтения тела запроса: запрет, журнал без секретов, обычный вход и выход на API', t=>{
  const dir=mkdtempSync(join(tmpdir(),'planner-login-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  // Изолированный процесс для фоновых таймеров сервера. Сетевой порт не открывается.
  const result=spawnSync(process.execPath,['--input-type=module','-e',`
    import {server,closeServer} from './src/server.mjs';
    import {DatabaseSync} from 'node:sqlite';
    import {Readable} from 'node:stream';
    import {EventEmitter} from 'node:events';
    import assert from 'node:assert/strict';
    async function request(url,ua,body) {
      let read=false;
      const req=Object.assign(new Readable({read(){read=true;this.push(body);this.push(null);}}),
        {method:body?'POST':'GET',url,headers:{host:'localhost','user-agent':ua,'content-type':'application/json'},
         socket:{remoteAddress:'127.0.0.1'}});
      return new Promise(resolve=>{
        const res=Object.assign(new EventEmitter(),{
          headers:{},setHeader(k,v){this.headers[k]=v;},write(){},
          writeHead(status,headers){this.statusCode=status;Object.assign(this.headers,headers);},
          end(data){this.emit('finish');resolve({status:this.statusCode,headers:this.headers,data:String(data),read});}
        });
        server.emit('request',req,res);
      });
    }
    const db=new DatabaseSync(process.env.DATABASE_PATH,{readOnly:true});
    const body=JSON.stringify({username:process.env.ADMIN_USERNAME,password:process.env.ADMIN_PASSWORD});
    for(const url of ['/','/login.html?change=1']){
      const page=await request(url,'ChatGPT');
      assert.equal(page.status,403);
      assert.doesNotMatch(page.data,/<input|<form/);
      assert.match(page.data,/API-токен/);
    }
    for(const payload of [body,'{broken']){
      const blocked=await request('/api/auth/login','Codex/1',payload);
      assert.equal(blocked.status,403);
      assert.equal(blocked.read,false);
      assert.equal(blocked.headers['Set-Cookie'],undefined);
      assert.equal(JSON.parse(blocked.data).code,'agent_login_blocked');
    }
    assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n,0);
    const logs=db.prepare("SELECT * FROM audit_log WHERE action='agent_login_blocked'").all();
    assert.equal(logs.length,2);
    assert.ok(logs.every(x=>x.user_id===null && x.details_json===JSON.stringify({family:'openai'})));
    assert.equal((await request('/api/health','Codex')).status,200);
    const page=await request('/login.html','Chrome');
    assert.equal(page.status,200);
    assert.match(page.data,/id="loginNotice"/);
    const normal=await request('/api/auth/login','Chrome',body);
    assert.equal(normal.status,200);
    assert.ok(normal.headers['Set-Cookie']);
    db.close();
    await closeServer();
    process.exit(0);
  `],{cwd:new URL('../',import.meta.url),encoding:'utf8',timeout:15000,
    env:{...process.env,NODE_ENV:'test',DATABASE_PATH:join(dir,'test.db'),SYNC_WORKER_EMBEDDED:'false',
      ADMIN_USERNAME:'test-operator',ADMIN_PASSWORD:'Local-only-2026!',ADMIN_PASSWORD_FILE:''}});
  assert.equal(result.status,0,result.stderr.slice(-1400));
});
