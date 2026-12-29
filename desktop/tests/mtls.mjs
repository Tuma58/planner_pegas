import {execFileSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {generateKeyPairSync,sign} from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {desktopHost,desktopServer} from '../../src/desktop-trust.mjs';

const dir=mkdtempSync(join(tmpdir(),'planner-mtls-'));
const file=name=>join(dir,name);
const read=name=>readFileSync(file(name));
const ssl=args=>execFileSync('openssl',args,{cwd:dir,stdio:'pipe'});
const login='/api/auth/login', me='/api/auth/me', devices='/api/admin/devices';
const credentials={username:'test-operator',password:'Local-only-2026!'};
Object.assign(process.env,{NODE_ENV:'test',DATABASE_PATH:file('pilot.db'),SYNC_WORKER_EMBEDDED:'false',
  ADMIN_USERNAME:credentials.username,ADMIN_PASSWORD:credentials.password,ADMIN_PASSWORD_FILE:''});
let tls,closeServer;
try {
  const gen=['-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes','-days','1'];
  ssl(['req','-x509',...gen,'-subj','/CN=Pilot Test CA','-addext','basicConstraints=critical,CA:TRUE','-keyout','ca.key','-out','ca.pem']);
  for (const id of ['server','a','b','wrong','unlisted']) {
    const host=id==='server';
    ssl(['req','-new',...(id==='b'?['-newkey','rsa:2048','-nodes']:gen),'-subj','/CN='+(host?desktopHost:'Pegas Planner Desktop'),'-keyout',id+'.key','-out',id+'.csr']);
    writeFileSync(file('ext'),'basicConstraints=CA:FALSE\nextendedKeyUsage='+(host||id==='wrong'?'serverAuth':'clientAuth')+
      (host?'\nsubjectAltName=DNS:'+desktopHost:''));
    ssl(['x509','-req','-in',id+'.csr','-CA','ca.pem','-CAkey','ca.key','-CAcreateserial','-days','1','-extfile','ext','-out',id+'.pem']);
  }
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  writeFileSync(file('evidence'),'only for test');
  writeFileSync(file('input'),JSON.stringify(['a','b'].map(asset=>({asset,certificate:file(asset+'.pem'),
    attestation:file('evidence'),appIsolationVerified:true}))));
  execFileSync(process.execPath,['desktop/it/registry.mjs',file('input'),file('registry')]);
  const registry=read('registry');
  assert.deepEqual(JSON.parse(registry).devices.map(d=>d.platform),['macOS','Windows']);
  writeFileSync(file('signature'),sign(null,registry,privateKey));
  writeFileSync(file('issuer'),publicKey.export({format:'pem',type:'spki'}));
  const app=await import('../../src/server.mjs');
  closeServer=app.closeServer;
  const web=app.server;
  tls=desktopServer((req,res)=>web.emit('request',req,res),{DESKTOP_TLS_KEY_FILE:file('server.key'),
    DESKTOP_TLS_CERT_FILE:file('server.pem'),DESKTOP_CLIENT_CA_FILE:file('ca.pem'),
    DESKTOP_REGISTRY_FILE:file('registry'),DESKTOP_REGISTRY_SIGNATURE:file('signature'),DESKTOP_REGISTRY_PUBLIC_KEY:file('issuer')});
  for (const s of [web,tls]) await once(s.listen(0,'127.0.0.1'),'listening');
  function send(id,path,cookie='',body,headers={}) {
    return new Promise((resolve,reject)=>{
      const req=(id?https:http).request({host:'127.0.0.1',port:(id?tls:web).address().port,path,agent:false,
        method:body?'POST':'GET',headers:{host:id?desktopHost:'localhost',cookie,'content-type':'application/json',...headers},
        ...(id?{servername:desktopHost,ca:read('ca.pem')}:{}),
        ...(id&&id!=='none'?{cert:read(id+'.pem'),key:read(id+'.key')}:{})},res=>{
        let data='';
        res.on('data',v=>data+=v);
        res.on('end',()=>resolve({status:res.statusCode,data,cookie:(res.headers['set-cookie']||[]).map(v=>v.split(';')[0]).join('; '),
          secure:res.headers['set-cookie']?.[0].includes('; Secure')}));
      });
      req.on('error',reject);
      req.end(body?JSON.stringify(body):undefined);
    });
  }
  await assert.rejects(send('none','/'),/certificate|alert|socket hang up/i);
  await assert.rejects(send('wrong','/'),/certificate|alert|socket hang up/i);
  assert.equal((await send('a','/','',null,{host:'localhost'})).status,403);
  assert.equal((await send('unlisted','/')).status,403);
  const admin=await send('',login,'',credentials);
  assert.equal(admin.status,200);
  const report=async()=>JSON.parse((await send('',devices,admin.cookie)).data);
  const review=body=>send('',devices,admin.cookie,body);
  const sessions={},keys={};
  for (const id of ['a','b']) {
    for(let i=0;i<2;i++) assert.match((await send(id,'/')).data,/Ожидается/);
    assert.equal((await send(id,login,'',credentials)).status,403);
    const pending=(await report()).keys.filter(k=>k.status==='pending');
    assert.equal(pending.length,1);
    const key=keys[id]=pending[0];
    const request={id:key.id,action:'key_approve',label:id};
    assert.equal((await review(request)).status,422);
    assert.equal((await review({...request,check:key.fingerprint.slice(-12)})).status,200);
    assert.match((await send(id,'/')).data,/Ключ приложения подтверждён/);
    const signed=await send(id,login,'',credentials,{origin:'https://'+desktopHost});
    assert.equal(signed.status,200);
    assert.ok(signed.secure);
    sessions[id]=signed.cookie;
    assert.equal((await send(id,me,signed.cookie)).status,200);
    assert.equal((await send('',me,signed.cookie,null,{'x-desktop-key':key.id})).status,401);
    assert.equal((await send(id,me,admin.cookie)).status,401);
  }
  assert.equal((await send('b',me,sessions.a)).status,401);
  const revoke={id:keys.a.id,action:'key_revoke'};
  assert.equal((await send('b',devices,sessions.b,revoke)).status,403);
  assert.equal(JSON.parse((await review(revoke)).data).closed,1);
  assert.equal((await send('a',me,sessions.a)).status,403);
  assert.equal((await send('a',login,'',credentials)).status,403);
  assert.equal((await send('b',me,sessions.b)).status,200);
  assert.equal((await send('',me,admin.cookie)).status,200);
  assert.equal((await report()).events.filter(e=>e.action.startsWith('key_')).length,5);
  writeFileSync(file('signature'),Buffer.alloc(64));
  assert.throws(()=>tls.refreshRegistry());
  assert.equal((await send('b',me,sessions.b)).status,403);
  assert.equal((await send('',me,admin.cookie)).status,200);
  writeFileSync(file('signature'),sign(null,registry,privateKey));
  tls.refreshRegistry();
  assert.equal((await send('b',me,sessions.b)).status,200);
  console.log('mTLS OK · два ключа, изоляция, отзыв, журнал и обычный вход');
} catch(e) {console.error(e);process.exitCode=1;}
finally {
  if (tls?.listening) await new Promise(resolve=>tls.close(resolve));
  if (closeServer) await closeServer();
  rmSync(dir,{recursive:true,force:true});
}
process.exit(process.exitCode||0);
