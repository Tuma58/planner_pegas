import {desktopServer,desktopHost} from '../../src/desktop-trust.mjs';
import {lookup} from 'node:dns/promises';
import {isIP} from 'node:net';
import {resolve} from 'node:path';

const dir=process.env.DESKTOP_CREDENTIALS_DIR;
const ip=process.env.DESKTOP_BIND_IP;
const expectations={DESKTOP_TLS_KEY_FILE:'tls.key',DESKTOP_TLS_CERT_FILE:'fullchain.pem',
  DESKTOP_CLIENT_CA_FILE:'client-ca.pem',DESKTOP_REGISTRY_FILE:'registry.json',
  DESKTOP_REGISTRY_SIGNATURE:'registry.sig',DESKTOP_REGISTRY_PUBLIC_KEY:'issuer.pub'};
let failed=false;
try {
  if (!dir) throw Error('Задайте DESKTOP_CREDENTIALS_DIR');
  const files=Object.fromEntries(Object.entries(expectations).map(([key,file])=>[key,resolve(dir,file)]));
  desktopServer(()=>{}, files);
  console.log('OK · TLS-контекст, имя и срок сертификата, подпись и срок реестра');
} catch(e) {failed=true;console.error('Нет готовности TLS ·',e.code||e.message);}
try {
  const records=await lookup(desktopHost,{all:true});
  if (!isIP(ip)||!records.length||records.some(r=>r.address!==ip)) throw Error('Проверьте выделенный адрес и все записи A/AAAA');
  console.log('OK · DNS соответствует выделенному адресу');
} catch(e) {failed=true;console.error('Нет готовности DNS ·',e.code||e.message);}
if (failed) process.exitCode=1;
