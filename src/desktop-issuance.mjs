import {createPublicKey, verify, createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';

export function platformFor(key) {
  if (key.asymmetricKeyType==='ec' && key.asymmetricKeyDetails.namedCurve==='prime256v1') return 'macOS';
  if (key.asymmetricKeyType==='rsa' && [2048,3072,4096].includes(key.asymmetricKeyDetails.modulusLength)) return 'Windows';
  return null;
}
export const fingerprint=cert=>createHash('sha256').update(cert.raw).digest('hex');

export function parseRegistry(data,signature,key,now=Date.now()) {
  if (key.asymmetricKeyType!=='ed25519' || !verify(null,data,key,signature))
    throw Error('Неверная подпись реестра ИТ');
  const {version,audience,issued,until,devices}=JSON.parse(data);
  if (version!==1 || audience!=='desktop.planner.pegasavto.ru' || !Number.isSafeInteger(issued) ||
      !Number.isSafeInteger(until) || issued>now || until<=now || until-issued>7*86400000 ||
      !Array.isArray(devices)) throw Error('Неверный или просроченный реестр ИТ');
  const entries=new Map();
  for (const row of devices) {
    if (!/^[a-f0-9]{64}$/.test(row.fingerprint) || !/^[a-f0-9]{64}$/.test(row.evidence) ||
        !['Windows','macOS'].includes(row.platform) || typeof row.asset!=='string' ||
        !/^[a-zA-Z0-9_-]{1,60}$/.test(row.asset) || entries.has(row.fingerprint))
      throw Error('Некорректная запись реестра ИТ');
    entries.set(row.fingerprint,row);
  }
  return (cert,time=Date.now())=>{
    const row=entries.get(fingerprint(cert));
    return time>=issued && time<until && row && row.platform===platformFor(cert.publicKey) ? row : null;
  };
}

export function loadRegistry(env) {
  // Pin the provisioned verification key for the lifetime of the listener.
  const key=createPublicKey(readFileSync(env.DESKTOP_REGISTRY_PUBLIC_KEY));
  let lookup,latest=0;
  function refresh() {
    try {
      const data=readFileSync(env.DESKTOP_REGISTRY_FILE);
      const next=parseRegistry(data,readFileSync(env.DESKTOP_REGISTRY_SIGNATURE),key);
      const {issued}=JSON.parse(data);
      if (issued<latest) throw Error('Устаревший реестр ИТ');
      latest=issued;
      lookup=next;
    } catch (e) {
      lookup=null;
      throw e;
    }
  }
  refresh();
  return {refresh,find:cert=>lookup?.(cert)};
}
