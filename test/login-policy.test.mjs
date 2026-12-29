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
    async function request(url,ua,body,headers={}) {
      let read=false;
      const req=Object.assign(new Readable({read(){read=true;this.push(body);this.push(null);}}),
        {method:body?'POST':'GET',url,headers:{host:'localhost','user-agent':ua,'content-type':'application/json',...headers},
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
    const root='/api/admin/devices';
    const cookies=normal.headers['Set-Cookie'].map(v=>v.split(';')[0]);
    assert.equal(cookies.length,2);
    const admin={cookie:cookies.join('; ')};
    const get=async (path,headers)=>request(path,'Chrome',undefined,headers);
    const post=async(path,data,headers)=>request(path,'Chrome',JSON.stringify(data),headers);
    const report=async()=>JSON.parse((await get(root,admin)).data);
    const first=await report();
    assert.equal(first.mode,'observe');
    assert.equal(first.devices.length,1);
    assert.ok(first.devices[0].current);
    assert.equal(first.sessions.linked,1);
    assert.equal((await post(root,{action:'revoke',id:first.devices[0].id},admin)).status,422);
    const second=await request('/api/auth/login','Firefox',body);
    const other=second.headers['Set-Cookie'].map(v=>v.split(';')[0]);
    const secondClient={cookie:other.join('; ')};
    const again=await request('/api/auth/login','Firefox',body,{cookie:other[1]});
    assert.equal(again.headers['Set-Cookie'].length,1);
    const id=(await report()).devices.find(d=>!d.current).id;
    assert.equal((await post(root,{action:'confirm',kind:'shared',label:'Сменное',id},admin)).status,200);
    assert.equal((await report()).devices.find(d=>d.id===id).active,2);
    assert.equal(JSON.parse((await post(root,{action:'revoke',id},admin)).data).closed,2);
    assert.equal((await get('/api/auth/me',secondClient)).status,401);
    assert.equal((await get('/api/auth/me',admin)).status,200);
    assert.equal((await request('/api/auth/login','Firefox',body,{cookie:other[1]})).status,200);
    const tokens='/api/me/agent-tokens';
    const readOnly={scopes:['agent:read'],ttlDays:90};
    const canCreate=async()=>JSON.parse((await get(tokens,admin)).data).canCreateReadOnly;
    assert.equal(await canCreate(),true);
    const issued=JSON.parse((await post(tokens,readOnly,admin)).data);
    assert.deepEqual(issued.item.scopes,['agent:read']);
    const token=issued.token;
    assert.ok(token);
    const pat={authorization:'Bearer '+token};
    assert.equal((await get('/api/agent/v1/whoami',pat)).status,200);
    assert.equal((await get('/api/trailers-registry',pat)).status,200);
    for(const url of ['/api/revenue-forecast','/api/revenue-forecast?details=1','/api/revenue-forecast.xlsx']){
      assert.equal((await get(url,pat)).status,200);
      assert.equal((await post(url,{},pat)).status,403);
    }
    assert.equal((await get('/api/revenue-forecast/private',pat)).status,403);
    assert.equal((await get(root,pat)).status,403);
    assert.equal((await get('/api/admin/agent-tokens',pat)).status,403);
    assert.equal((await get(root,{...admin,authorization:'Bearer pln_invalid'})).status,401);
    for(const path of ['/api/agent/v1/suggest/assign','/api/arm/tasks','/api/auth/logout','/api/me/agent-tokens',root]){
      const denied=await post(path,{}, {...admin,...pat});
      assert.equal(denied.status,403);
      assert.equal(denied.read,false);
    }
    const last=await report();
    assert.ok(last.events.some(e=>e.action==='device_revoke'));
    assert.ok(last.events.some(e=>e.action==='agent_access_denied'));
    assert.equal(last.devices.length,2);
    assert.ok(!JSON.stringify(last).includes(token));
    assert.ok(!JSON.stringify(last).includes('cookie_hash'));
    // Меняем наборы одной тестовой учётной записи в действующей сессии.
    const fixture=new DatabaseSync(process.env.DATABASE_PATH);
    const history='/api/agent/v1/trips/history-test/history';
    fixture.exec("INSERT INTO trips(id,vehicle_id,from_zone_id,to_zone_id,starts_at,ends_at,distance_km,revenue_vat) SELECT 'history-test',v.id,z.id,z.id,'2026-11-01','2026-11-02',1,0 FROM vehicles v CROSS JOIN zones z LIMIT 1");
    assert.equal((await get(history,admin)).status,401);
    assert.equal((await get(history,pat)).status,200);
    assert.equal((await get(history.replace('history-test','absent'),pat)).status,404);
    assert.equal((await post(history,{},pat)).status,403);
    const setRoles=fixture.prepare("UPDATE users SET role='logist',roles=?,role_sets=?,guest=? WHERE username=?");
    const asLogist=(sets,guest=0)=>setRoles.run(JSON.stringify(['logist']),JSON.stringify(sets),guest,process.env.ADMIN_USERNAME);
    // После смены набора тот же действующий PAT должен сразу потерять доступ.
    asLogist(['log_assign','log_head']);
    assert.equal((await get(history,pat)).status,200);
    asLogist(['log_assign']);
    assert.equal((await get(history,pat)).status,403);
    assert.equal((await get(history.replace('history-test','absent'),pat)).status,403);
    asLogist(['log_head'],1);
    assert.equal((await get(history,pat)).status,403);
    asLogist(['log_assign','log_head']);
    assert.equal(await canCreate(),true);
    for(let i=0;i<2;i++){
      const response=await post(tokens,readOnly,admin);
      assert.equal(response.status,201);
      const {token:secret,item}=JSON.parse(response.data);
      assert.deepEqual(item.scopes,['agent:read']);
      assert.ok(Math.abs(Date.parse(item.expiresAt)-Date.now()-90*86400000)<10000);
      const h={authorization:'Bearer '+secret};
      const me=await get('/api/agent/v1/whoami',h);
      assert.equal(me.status,200);
      assert.deepEqual(JSON.parse(me.data).meta.scopes,['agent:read']);
      assert.equal((await post('/api/agent/v1/suggest/explain',{},h)).status,403);
    }
    asLogist(['log_assign']);
    assert.equal(await canCreate(),true);
    const selfRead=await post(tokens,{scopes:['agent:read']},admin);
    assert.equal(selfRead.status,201);
    assert.deepEqual(JSON.parse(selfRead.data).item.scopes,['agent:read']);
    const ordinary=await post(tokens,{},admin);
    assert.equal(ordinary.status,201);
    assert.deepEqual(JSON.parse(ordinary.data).item.scopes,['agent:read','agent:suggest']);
    assert.equal((await get('/api/agent/v1/whoami',pat)).status,200);
    asLogist(['log_head'],1);
    assert.equal((await post(tokens,readOnly,admin)).status,403);
    assert.equal(fixture.prepare('SELECT count(*) n FROM user_api_tokens').get().n,5);
    fixture.close();
    db.close();
    await closeServer();
    process.exit(0);
  `],{cwd:new URL('../',import.meta.url),encoding:'utf8',timeout:15000,
    env:{...process.env,NODE_ENV:'test',DATABASE_PATH:join(dir,'test.db'),SYNC_WORKER_EMBEDDED:'false',
      ADMIN_USERNAME:'test-operator',ADMIN_PASSWORD:'Local-only-2026!',ADMIN_PASSWORD_FILE:''}});
  assert.equal(result.status,0,result.stderr.slice(-1400));
});
