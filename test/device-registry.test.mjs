import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migrateDevices,observeBrowser,browserInfo,manageDevice} from '../src/device-registry.mjs';
import {agentScopeFor} from '../src/agent-tokens.mjs';

test('Старая сессия переживает миграцию и сбой журнала, сменная станция объединяет профили пользователей',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE sessions(token_hash TEXT PRIMARY KEY,user_id TEXT,expires_at TEXT);
    INSERT INTO sessions VALUES('old','one','2099-01-01'),('next','two','2099-01-01');
    CREATE TABLE audit_log(action TEXT,created_at TEXT);`);
  const original=()=>db.prepare('SELECT * FROM sessions ORDER BY token_hash').all();
  const before=original();
  migrateDevices(db);
  migrateDevices(db);
  const observe=(hash,id,cookie='')=>observeBrowser(db,{headers:{cookie,'user-agent':'Windows Chrome/140'}},
    hash,{id},()=>{},'127.0.0.1',true);
  const first=observe('old','one');
  assert.match(first.issued,/^__Host-planner_device=.*HttpOnly; SameSite=Strict; Secure$/);
  const second=observe('next','two',first.issued.split(';')[0]);
  assert.equal(first.id,second.id);
  assert.equal(second.issued,undefined);
  assert.equal(db.prepare('SELECT count(*) n FROM browser_users').get().n,2);
  assert.throws(()=>manageDevice(db,{action:'logout',id:first.id},{id:'admin'},'different',
    ()=>{throw Error('journal');},'127.0.0.1'),/journal/);
  assert.deepEqual(original(),before);
  assert.equal(db.prepare('SELECT count(*) n FROM browser_sessions').get().n,2);
  assert.equal(browserInfo('Mozilla/5.0 (iPhone) Safari/605').platform,'iOS');
  assert.equal(browserInfo('Linux Android Chrome/100').platform,'Android');
});

test('API токена: только согласованное чтение и два вида предложений',()=>{
  for (const path of ['/api/vehicle-economics','/api/revenue-forecast','/api/revenue-forecast.xlsx','/api/reports','/api/agent/v1/whoami','/api/expenses','/api/arm','/api/fleet-inventory']) {
    assert.equal(agentScopeFor('GET',path),'agent:read');
    for (const method of ['PUT','PATCH','DELETE','POST']) assert.equal(agentScopeFor(method,path),null);
  }
  for(const path of ['/api/vehicle-economics/private','/api/vehicle-economics.xlsx','/api/admin/devices','/api/admin/settings','/api/me/agent-tokens','/api/unknown'])
    assert.equal(agentScopeFor('GET',path),null);
  for(const kind of ['assign','explain']) assert.equal(agentScopeFor('POST','/api/agent/v1/suggest/'+kind),'agent:suggest');
});
