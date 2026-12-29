import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migrateDesktop,desktopGate,desktopAllowed,manageKey} from '../src/desktop-trust.mjs';

function fixture(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE sessions(desktop_key TEXT); INSERT INTO sessions VALUES(NULL)');
  migrateDesktop(db);
  migrateDesktop(db);
  const peer={id:'a'.repeat(64),fingerprint:'b'.repeat(64),expires:Date.now()+3600000};
  const approve={id:peer.id,action:'key_approve',label:'Пилот',check:peer.fingerprint.slice(-12)};
  const review=(body,audit=()=>{})=>manageKey(db,body,{id:'admin'},audit,'127.0.0.1');
  const enroll=(desktopPeer=peer)=>desktopGate(db,{desktopPeer,headers:{},method:'GET'},
    {setHeader(){},writeHead(){return this},end(){}},'/',()=>{},'127.0.0.1');
  assert.equal(enroll(),false);
  return {db,peer,approve,review,enroll};
}

test('Привязка к конкретному сертификату и сроку действия',t=>{
  const {db,peer,approve,review,enroll}=fixture(t);
  assert.ok(review(approve).ok);
  assert.equal(enroll(),true);
  assert.equal(enroll({...peer,fingerprint:'c'.repeat(64)}),false);
  db.exec('UPDATE desktop_keys SET expires=1');
  assert.equal(desktopAllowed(db,peer),false);
  assert.ok(review(approve).error);
  assert.equal(enroll(),false);
});

test('Отзыв атомарен с записью в журнал и необратим для того же ключа',t=>{
  const {db,peer,approve,review,enroll}=fixture(t);
  const revoke={id:peer.id,action:'key_revoke'};
  const fail=()=>{throw new Error('audit unavailable')};
  assert.throws(()=>review(approve,fail),/audit unavailable/);
  assert.equal(enroll(),false);
  assert.ok(review(approve).ok);
  db.prepare('INSERT INTO sessions VALUES(?),(?), (?)').run(peer.id,peer.id,'another');
  assert.throws(()=>review(revoke,fail),/audit unavailable/);
  assert.equal(enroll(),true);
  assert.equal(review(revoke).closed,2);
  assert.deepEqual(db.prepare('SELECT * FROM sessions').all().map(row=>row.desktop_key),[null,'another']);
  assert.equal(enroll(),false);
  assert.ok(review(approve).error);
  assert.ok(review(revoke).error);
});

test('Отказ в подтверждении истёкшей заявки',t=>{
  const {db,approve,review}=fixture(t);
  db.exec('UPDATE desktop_keys SET expires=0');
  assert.ok(review(approve).error);
  assert.equal(db.prepare('SELECT status FROM desktop_keys').get().status,'pending');
});
