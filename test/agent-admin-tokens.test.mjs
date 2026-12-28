// Администратор выпускает токен агента за сотрудника без его входа.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('Админ выпускает токен за сотрудника; PAT не ждёт смены пароля', t => {
  const dir = mkdtempSync(join(tmpdir(), 'planner-agent-admin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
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
          end(data){this.emit('finish');resolve({status:this.statusCode,headers:this.headers,data:String(data||''),read});}
        });
        server.emit('request',req,res);
      });
    }
    const login=async (username,password)=>{
      const response=await request('/api/auth/login','Chrome',JSON.stringify({username,password}));
      assert.equal(response.status,200,response.data);
      return {cookie:response.headers['Set-Cookie'].map(v=>v.split(';')[0]).join('; ')};
    };
    const admin=await login(process.env.ADMIN_USERNAME, process.env.ADMIN_PASSWORD);
    const created=await request('/api/admin/users','Chrome',JSON.stringify({
      username:'sharov.r', fullName:'Шариков РВ', password:'Report-agent-2026', roles:['manager']
    }), admin);
    assert.equal(created.status,201,created.data);
    const userId=JSON.parse(created.data).id;
    const listed=JSON.parse((await request('/api/admin/agent-tokens','Chrome',undefined,admin)).data);
    assert.ok(listed.candidates.some(item=>item.id===userId));
    const issued=await request('/api/admin/agent-tokens','Chrome',JSON.stringify({
      userId, name:'GPT финансовые отчёты'
    }), admin);
    assert.equal(issued.status,201,issued.data);
    const payload=JSON.parse(issued.data);
    assert.ok(payload.token.startsWith('pln_'));
    assert.deepEqual(payload.item.scopes,['agent:read']);
    assert.equal(payload.item.username,'sharov.r');
    const pat={authorization:'Bearer '+payload.token};
    const me=await request('/api/agent/v1/whoami','curl',undefined,pat);
    assert.equal(me.status,200,me.data);
    assert.equal(JSON.parse(me.data).data.username,'sharov.r');
    assert.deepEqual(JSON.parse(me.data).meta.scopes,['agent:read']);
    assert.equal((await request('/api/admin/agent-tokens','curl',undefined,pat)).status,403);
    assert.equal((await request('/api/admin/agent-tokens','curl',JSON.stringify({userId,name:'x'}),pat)).status,403);
    const db=new DatabaseSync(process.env.DATABASE_PATH);
    db.prepare('UPDATE users SET must_change_password=1 WHERE id=?').run(userId);
    assert.equal((await request('/api/agent/v1/whoami','curl',undefined,pat)).status,200);
    db.prepare('UPDATE users SET guest=1 WHERE id=?').run(userId);
    const guestDenied=await request('/api/admin/agent-tokens','Chrome',JSON.stringify({
      userId, name:'гость'
    }), admin);
    assert.equal(guestDenied.status,422);
    db.close();
    await closeServer();
    process.exit(0);
  `], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 15000,
    env: { ...process.env, NODE_ENV: 'test', DATABASE_PATH: join(dir, 'test.db'), SYNC_WORKER_EMBEDDED: 'false',
      ADMIN_USERNAME: 'test-operator', ADMIN_PASSWORD: 'Local-only-2026!', ADMIN_PASSWORD_FILE: '' }
  });
  assert.equal(result.status, 0, result.stderr.slice(-1400) || result.stdout.slice(-1400));
});
