import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {parseRegistry,fingerprint} from '../src/desktop-issuance.mjs';

test('Допуск ИТ проверяет подпись, платформу, отпечаток и срок на каждом обращении',()=>{
  const keys=generateKeyPairSync('ed25519');
  const cert={raw:Buffer.from('fixture'),publicKey:generateKeyPairSync('ec',{namedCurve:'prime256v1'}).publicKey};
  const item={asset:'MAC-01',platform:'macOS',fingerprint:fingerprint(cert),evidence:'a'.repeat(64)};
  const payload=Buffer.from(JSON.stringify({version:1,audience:'desktop.planner.pegasavto.ru',issued:10,until:30,devices:[item]}));
  const signature=sign(null,payload,keys.privateKey);
  const find=parseRegistry(payload,signature,keys.publicKey,11);
  assert.equal(find(cert,15).asset,item.asset);
  assert.equal(find({...cert,publicKey:keys.publicKey},15),null);
  assert.equal(find({...cert,raw:Buffer.from('other')},15),null);
  assert.equal(find(cert,30),null);
  assert.throws(()=>parseRegistry(payload,signature,keys.publicKey,30));
  assert.throws(()=>parseRegistry(Buffer.concat([payload,Buffer.from(' ')]),signature,keys.publicKey,11));
});
