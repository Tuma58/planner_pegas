// Offline: the signer must verify attestation evidence and application isolation first.
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash,X509Certificate} from 'node:crypto';
import {platformFor,fingerprint} from '../../src/desktop-issuance.mjs';
const [input,output]=process.argv.slice(2);
const issued=Date.now();
const devices=JSON.parse(readFileSync(input)).map(({asset,certificate,attestation,appIsolationVerified})=>{
  const cert=new X509Certificate(readFileSync(certificate));
  const evidence=readFileSync(attestation);
  if (appIsolationVerified!==true || !evidence.length || !platformFor(cert.publicKey) || cert.ca ||
      cert.toLegacyObject().subject.CN!=='Pegas Planner Desktop' ||
      !cert.keyUsage?.includes('1.3.6.1.5.5.7.3.2') ||
      Date.parse(cert.validFrom)>issued || Date.parse(cert.validTo)<=issued) throw Error('Проверьте допуск '+asset);
  return {asset,platform:platformFor(cert.publicKey),fingerprint:fingerprint(cert),
    evidence:createHash('sha256').update(evidence).digest('hex')};
});
writeFileSync(output,JSON.stringify({version:1,audience:'desktop.planner.pegasavto.ru',
  issued,until:issued+7*86400000,devices},null,2),{flag:'wx',mode:0o600});
