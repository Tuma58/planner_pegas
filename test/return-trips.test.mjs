import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { returnDialog } from '../public/assets/incidents.js';

test('Форма возврата не выбирает рейс за сотрудника и блокирует рейс без погрузки', async t => {
  let html;
  const form = {};
  const context = { showModal(value) { html = value; } };
  const trips = [{ id:'next', allowed:false, orderNo:'20', customer:'Клиент', destination:'Город',
    at:'2026-01-03T10:00:00Z', plate:'Пример' }];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ trips, vehicleId:'test' }));
  globalThis.document = {
    createElement: () => ({ get innerHTML() { return this.textContent; } }),
    getElementById: () => form
  };
  t.after(() => { delete globalThis.document; });
  await returnDialog(context, { id:'next' });
  assert.match(html, /value="next" required\s+style="width:auto" disabled/);
  assert.doesNotMatch(html, /type="submit"/);
  trips.push({ ...trips[0], id:'past', orderNo:'19', previous:true, allowed:true });
  await returnDialog(context, { id:'next' });
  assert.doesNotMatch(html, /checked/);
  assert.match(html, /Предыдущий · № 19/);
  assert.match(html, /Клиент/);
  assert.match(html, /Выгрузка: Город/);
  assert.match(html, /name="qty".*required/);
  await returnDialog(context, null, { id:'incident', trip_id:'next' });
  assert.match(html, /name="reason".*required/);
  assert.doesNotMatch(html, /name="qty"/);
});

// Изолируем конфигурацию и фоновые таймеры сервера. Сокет не открываем.
test('Возвраты после выгрузки: выбор, серверные запреты и исправление с историей', t => {
  const dir = mkdtempSync(join(tmpdir(), 'return-trips-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', '(' + scenario + ')()'], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 90000,
    env: { SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir, NODE_ENV: 'test',
      DATABASE_PATH: join(dir, 'test.db'), SYNC_WORKER_EMBEDDED: 'false',
      ADMIN_USERNAME: 'local-test', ADMIN_PASSWORD: 'Test-local-2026!', ADMIN_PASSWORD_FILE: '' }
  });
  assert.equal(result.status, 0, result.stderr.slice(-2000) || String(result.error));
});

async function scenario() {
  const { default: assert } = await import('node:assert/strict');
  const { server, closeServer } = await import('./src/server.mjs');
  const { DatabaseSync } = await import('node:sqlite');
  const { Readable } = await import('node:stream');
  const { EventEmitter } = await import('node:events');
  const { returnTrips, canRelinkReturn } = await import('./src/return-trips.mjs');
  const db = new DatabaseSync(process.env.DATABASE_PATH);
  let cookie = '';
  async function request(url, body, expected = 200) {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      method: body ? 'POST' : 'GET', url, socket: { remoteAddress: '127.0.0.1' },
      headers: { host: 'localhost', 'user-agent': 'Chrome', cookie, 'content-type': 'application/json' }
    });
    const response = await new Promise(resolve => {
      const res = Object.assign(new EventEmitter(), {
        headers: {}, setHeader(k,v) { this.headers[k] = v; }, write() {},
        writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers); },
        end(data) { this.emit('finish'); resolve({ status: this.statusCode, headers: this.headers, data }); }
      });
      server.emit('request', req, res);
    });
    assert.equal(response.status, expected, url + ' ' + String(response.data).slice(0,150));
    if (!cookie) cookie = response.headers['Set-Cookie'].map(s => s.split(';')[0]).join('; ');
    return JSON.parse(response.data);
  }
  await request('/api/auth/login', { username: process.env.ADMIN_USERNAME, password: process.env.ADMIN_PASSWORD });
  const user = db.prepare('SELECT * FROM users WHERE username=?').get(process.env.ADMIN_USERNAME);
  const v = 'sample-truck', other = 'second-truck';
  for (const id of [v,other]) db.prepare('INSERT INTO vehicles(id,plate,type_id) SELECT ?,?,id FROM vehicle_types LIMIT 1').run(id,id);
  const z = db.prepare('SELECT id FROM zones LIMIT 1').get().id;
  const time = hours => new Date(Date.now() + hours * 3600000).toISOString();
  const add = (id, vehicle, start, status, finish) => db.prepare(`INSERT INTO trips
    (id,vehicle_id,from_zone_id,to_zone_id,starts_at,ends_at,status,unloaded_at,distance_km,revenue_vat,customer_name,to_point)
    VALUES(?,?,?,?,?,?,?,?,100,0,'Пример','Город')`)
    .run(id,vehicle,z,z,time(start),time(start+2),status,finish);
  add('before',v,-3,'unloaded',time(-1));
  add('next',v,12,'plan',null);
  add('foreign',other,-3,'unloaded',time(-1));
  const list = await request('/api/trips/next/return-trips');
  assert.deepEqual(list.trips.map(r => [r.id,r.allowed]), [['next',false],['before',true]]);
  const payload = { kind:'return', vehicleId:v, qty:'1 паллета' };
  await request('/api/trips/next/incidents', payload, 422);
  await request('/api/trips/foreign/incidents', payload, 422);
  await request('/api/trips/before/incidents', { ...payload, qty:' ' }, 422);
  await request('/api/trips/next/incidents', { kind:'act' }, 201);
  await request('/api/trips/next/incidents', { kind:'late' }, 201);
  const { id } = await request('/api/trips/before/incidents', payload, 201);
  const row = () => db.prepare('SELECT * FROM trip_incidents WHERE id=?').get(id);
  assert.equal(row().trip_id,'before');
  db.exec("UPDATE trips SET status='run' WHERE id='next'");
  await request('/api/trips/next/incidents', payload, 422);
  db.prepare("INSERT INTO trip_stops(id,trip_id,kind,seq,work_finished_at) VALUES('p','next','P',1,?)").run(time(1));
  await request('/api/trips/next/incidents', payload, 422);
  db.prepare("UPDATE trip_stops SET work_finished_at=? WHERE id='p'").run(time(-0.5));
  await request('/api/trips/next/incidents', payload, 201);
  db.exec("UPDATE trips SET status='rejected' WHERE id='next'");
  assert.deepEqual((await request('/api/vehicles/'+v+'/return-trips')).trips.map(t=>t.id), ['before']);
  assert.equal(returnTrips(db,v,time(48)).length,0);
  // Старая ошибочная запись: с тех пор успели выгрузить и следующий рейс.
  db.prepare("UPDATE trips SET unloaded_at=? WHERE id='before'").run(time(-101));
  db.prepare("UPDATE trips SET status='unloaded',unloaded_at=? WHERE id='next'").run(time(-75));
  db.prepare("UPDATE trip_incidents SET trip_id='next',created_at=?,warehouse='Склад' WHERE id=?").run(time(-100),id);
  const path = '/api/incidents/'+id;
  const fix = { fromTripId:'next', tripId:'before', reason:'Проверили накладную' };
  const roles = (role,sets) => db.prepare('UPDATE users SET role=?,roles=?,role_sets=? WHERE id=?')
    .run(role,JSON.stringify([role]),JSON.stringify(sets),user.id);
  assert.equal(canRelinkReturn(db,user,{kind:'pat'}),false);
  assert.equal(canRelinkReturn(db,{...user,guest:1},{kind:'session'}),false);
  assert.equal((await request('/api/incidents')).canRelink,true);
  roles('dispatcher',[]);
  assert.equal((await request('/api/incidents')).canRelink,false);
  await request(path+'/return-trips',null,403);
  await request(path+'/relink',fix,403);
  roles('manager',[]);
  await request(path+'/relink',fix,403);
  roles('dispatcher',['log_head']);
  assert.equal((await request(path+'/return-trips')).trips[0].id,'before');
  await request(path+'/relink',{...fix,tripId:'foreign'},422);
  await request(path+'/relink',{...fix,reason:''},422);
  await request(path+'/relink',fix);
  await request(path+'/relink',fix,409);
  assert.equal(row().trip_id,'before');
  assert.equal(row().warehouse,'Склад');
  assert.equal(row().qty,payload.qty);
  assert.match(row().comment,/Проверили накладную/);
  const logs = db.prepare("SELECT * FROM audit_log WHERE entity_id=? AND action='return-relink'").all(id);
  assert.equal(logs.length,1);
  assert.equal(logs[0].user_id,user.id);
  assert.equal(JSON.parse(logs[0].details_json).fromTripId,'next');
  db.prepare('UPDATE trip_incidents SET closed_at=CURRENT_TIMESTAMP WHERE id=?').run(id);
  await request(path+'/relink',{...fix,fromTripId:'before',tripId:'next'},409);
  db.close();
  await closeServer();
  process.exit(0);
}
