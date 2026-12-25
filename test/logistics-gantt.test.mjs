import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { hasPermission, logisticsFleetViewer } from '../src/permissions.mjs';

const editors = ['ca9847d9-2330-405b-9115-4c7f313bc6e8', '803e8556-b71d-431e-9950-e36b19be8e6a'];
test('Персональная выдача не расширяет роль логиста и не действует у гостя', () => {
  for (const id of editors) {
    const actor = {id, active:1, roles:['logist','sales','dispatcher']};
    assert.ok(hasPermission(actor,'resource-gantt:write'));
    assert.ok(logisticsFleetViewer(actor));
    for (const change of [{guest:1},{active:0},{roles:['sales']},{deleted_at:'2026-01-01'},{id:'other'}]) {
      assert.ok(!hasPermission({...actor,...change},'resource-gantt:write'));
    }
  }
});

test('Гант логистики — интервалы, закрепления и перецепки через API на временной базе', async t => {
  const dir = mkdtempSync(join(tmpdir(),'gantt-test-'));
  Object.assign(process.env,{NODE_ENV:'test', DATABASE_PATH:join(dir,'test.db'), SYNC_WORKER_EMBEDDED:'false',
    ADMIN_USERNAME:'test-operator',ADMIN_PASSWORD:'Local-only-2026!',ADMIN_PASSWORD_FILE:''});
  // Не запускаем фоновые опросы интеграций при импорте сервера.
  t.mock.timers.enable({apis:['setInterval','setTimeout']});
  const {server,closeServer} = await import('../src/server.mjs');
  const db = new DatabaseSync(process.env.DATABASE_PATH);
  t.after(async () => { db.close(); await closeServer(); rmSync(dir,{recursive:true,force:true}); });
  let cookie = '';
  async function call(method,url,body,status) {
    const req = Object.assign(Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]),{method,url,
      headers:{host:'localhost',cookie,'content-type':'application/json'},socket:{remoteAddress:'127.0.0.1'}});
    const result = await new Promise(resolve=>{
      const res = Object.assign(new EventEmitter(),{headers:{},write(){},setHeader(k,v){this.headers[k]=v;},
        writeHead(code,headers){this.statusCode=code;Object.assign(this.headers,headers);},
        end(data){this.emit('finish');resolve({status:this.statusCode,headers:this.headers,data});}
      });
      server.emit('request',req,res);
    });
    assert.equal(result.status,status,url+' '+result.status+' '+(result.status>=400?String(result.data).slice(0,120):''));
    if (url==='/api/auth/login') cookie=result.headers['Set-Cookie'].map(v=>v.split(';')[0]).join('; ');
    return JSON.parse(result.data);
  }
  const type=db.prepare('SELECT id FROM vehicle_types LIMIT 1').get().id;
  db.prepare("INSERT INTO vehicles(id,plate,type_id) VALUES('unit','Т123ХХ58',?)").run(type);
  db.prepare("INSERT INTO trailers(plate,type_id) VALUES('АВ9988 58',?)").run(type);
  db.exec("INSERT INTO drivers(id,full_name) VALUES('drv','Тестовый водитель')");
  const interval={vehicleId:'unit',kind:'shift',startsAt:'2030-01-01',endsAt:'2030-01-02'};
  for (const [index,id] of [...editors,'ordinary'].entries()) {
    const username='gantt'+index;
    db.prepare("INSERT INTO users(id,username,full_name,role,roles,password_hash,active) SELECT ?,?,'Тест','logist',?,password_hash,1 FROM users WHERE username=?")
      .run(id,username,JSON.stringify(['logist','sales','dispatcher']),process.env.ADMIN_USERNAME);
    cookie='';
    const {user}=await call('POST','/api/auth/login',{username,workPhone:'123',password:process.env.ADMIN_PASSWORD},200);
    assert.equal(user.permissions.includes('resource-gantt:write'),index<2);
    assert.equal(user.logisticsFleetViewer,true);
    await call('POST','/api/fleet-plan/balance-task',{},403);
    await call('DELETE','/api/dispositions/blocked',null,403);
    await call('DELETE','/api/driver-assignments/blocked',null,403);
    if (index===2) {
      await call('POST','/api/dispositions',interval,403);
      await call('PATCH','/api/dispositions/blocked',interval,403);
      await call('POST','/api/driver-assignments',{},403);
      await call('POST','/api/trailer-move',{},403);
      continue;
    }
    const row=await call('POST','/api/dispositions',interval,201);
    await call('PATCH','/api/dispositions/'+row.id,{...interval,endsAt:'2030-01-03'},200);
    assert.equal(db.prepare('SELECT updated_by FROM vehicle_dispositions WHERE id=?').get(row.id).updated_by,id);
    await call('POST','/api/driver-assignments',{...interval,driverId:'drv',startsAt:'2030-02-0'+(index+1),endsAt:'2030-02-0'+(index+2)},201);
    const pool=await call('GET','/api/trailers',null,200);
    await call('POST','/api/trailer-move',{trailerPlate:'АВ9988 58',toVehicleId:index?null:'unit',revision:pool.revision},200);
    assert.equal(Boolean(db.prepare("SELECT trailer_plate FROM vehicles WHERE id='unit'").get().trailer_plate),!index);
  }
});
