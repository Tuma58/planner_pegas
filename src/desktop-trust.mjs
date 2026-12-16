import {loadRegistry} from './desktop-issuance.mjs';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { createHash, X509Certificate } from 'node:crypto';

export const desktopHost='desktop.planner.pegasavto.ru';
const digest=data=>createHash('sha256').update(data).digest('hex');

export function migrateDesktop(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS desktop_keys(
    id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','trusted','revoked')),
    label TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires INTEGER NOT NULL, reviewed_by TEXT, reviewed_at TEXT);
    CREATE INDEX IF NOT EXISTS desktop_sessions ON sessions(desktop_key) WHERE desktop_key IS NOT NULL;`);
}

// Only this listener can supply a peer. Never read a client identity from HTTP headers.
export function desktopServer(handler,env=process.env) {
  const read=name=>readFileSync(env[name]);
  const registry=loadRegistry(env);
  const chain=read('DESKTOP_TLS_CERT_FILE');
  const serverCert=new X509Certificate(chain);
  if (!serverCert.checkHost(desktopHost,{subject:'never'}) || Date.parse(serverCert.validFrom)>Date.now() ||
      Date.parse(serverCert.validTo)<=Date.now()) throw Error('Проверьте домен и срок серверного сертификата');
  const listener=https.createServer({
    key:read('DESKTOP_TLS_KEY_FILE'),cert:chain,
    ca:read('DESKTOP_CLIENT_CA_FILE'),crl:env.DESKTOP_CRL_FILE?read('DESKTOP_CRL_FILE'):undefined,
    requestCert:true,rejectUnauthorized:true,minVersion:'TLSv1.3'
  },(req,res)=>{
    const socket=req.socket;
    const cert=socket.getPeerX509Certificate();
    const expires=Date.parse(cert?.validTo);
    const issued=cert && registry.find(cert);
    if (!socket.authorized || socket.servername!==desktopHost ||
        ![desktopHost,desktopHost+':443'].includes(req.headers.host) ||
        !cert || cert.ca || !(expires>Date.now() && Date.parse(cert.validFrom)<=Date.now()) ||
        cert.toLegacyObject().subject.CN!=='Pegas Planner Desktop' ||
        !cert.keyUsage?.includes('1.3.6.1.5.5.7.3.2') ||
        !issued) {
      res.writeHead(403).end(); return;
    }
    req.desktopAdmitted=()=>!!registry.find(cert);
    req.desktopPeer={id:digest(cert.publicKey.export({type:'spki',format:'der'})),fingerprint:issued.fingerprint,expires,asset:issued.asset,platform:issued.platform};
    handler(req,res);
  });
  listener.refreshRegistry=registry.refresh;
  listener.once('listening',()=>{
    let failed=false;
    const timer=setInterval(()=>{
      try { registry.refresh(); failed=false; }
      catch {
        if (!failed) console.error('Реестр ИТ недоступен. Вход приложения приостановлен');
        failed=true;
      }
    },30000);
    timer.unref();
    listener.once('close',()=>clearInterval(timer));
  });
  return listener;
}

export function desktopAllowed(db,peer) {
  return !!db.prepare("SELECT 1 FROM desktop_keys WHERE id=? AND fingerprint=? AND status='trusted' AND expires>?")
    .get(peer.id,peer.fingerprint,Date.now());
}

export function desktopGate(db,req,res,path,audit,ip) {
  const peer=req.desktopPeer;
  if (!peer) return true;
  if (req.headers.authorization) { res.writeHead(403).end(); return false; }
  if (desktopAllowed(db,peer)) {
    req.desktopKey=peer.id;
    return true;
  }
  res.setHeader('Cache-Control','no-store');
  if (req.method!=='GET'||path!=='/') {
    res.writeHead(403,{'Content-Type':'application/json'}).end(JSON.stringify({error:'Нет доверия к ключу приложения'}));
    return false;
  }
  db.exec('SAVEPOINT desktop_enroll');
  try {
    const result=db.prepare('INSERT INTO desktop_keys(id,fingerprint,expires) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING')
      .run(peer.id,peer.fingerprint,peer.expires);
    if (result.changes) audit(db,null,'key_pending','desktop_key',peer.id,{asset:peer.asset,platform:peer.platform},ip);
    db.exec('RELEASE desktop_enroll');
  } catch(e) {
    db.exec('ROLLBACK TO desktop_enroll; RELEASE desktop_enroll'); throw e;
  }
  const row=db.prepare('SELECT status,fingerprint FROM desktop_keys WHERE id=?').get(peer.id);
  const pending=row.status==='pending' && row.fingerprint===peer.fingerprint;
  res.writeHead(403,{'Content-Type':'text/html; charset=utf-8'}).end(`<!doctype html><meta charset="utf-8">
    <title>Пегас-Планер</title><main><h1>${pending?'Ожидается подтверждение устройства':'Ключ недоступен'}</h1>
    <p>${pending?'Сверьте отпечаток с администратором и обновите страницу после одобрения.':'Обратитесь в ИТ для выпуска нового ключа.'}</p>
    <p>SHA-256</p><code>${peer.fingerprint}</code><p><a href="/">Обновить</a></p></main>`);
  return false;
}

export function desktopReport(db) {
  return db.prepare(`SELECT k.*,u.full_name reviewer,
    (SELECT count(*) FROM sessions s WHERE s.desktop_key=k.id AND datetime(s.expires_at)>CURRENT_TIMESTAMP) active
    FROM desktop_keys k LEFT JOIN users u ON u.id=k.reviewed_by ORDER BY k.created_at DESC`).all();
}

export function manageKey(db,body,user,audit,ip) {
  const {id,action}=body;
  const approve=action==='key_approve';
  if (typeof id!=='string'||(!approve && action!=='key_revoke')) return {error:'Некорректное действие'};
  const label=typeof body.label==='string'?body.label.trim():'';
  db.exec('SAVEPOINT desktop_review');
  try {
    const row=db.prepare('SELECT * FROM desktop_keys WHERE id=?').get(id);
    if (!row || row.status==='revoked' || (approve && (row.status!=='pending'||row.expires<=Date.now()||
        !label||label.length>100||String(body.check).trim().toLowerCase()!==row.fingerprint.slice(-12)))) {
      db.exec('RELEASE desktop_review');
      return {error:'Проверьте статус, название и последние 12 знаков отпечатка'};
    }
    db.prepare('UPDATE desktop_keys SET status=?,label=?,reviewed_by=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=?')
      .run(approve?'trusted':'revoked',approve?label:row.label,user.id,id);
    const closed=approve?0:db.prepare('DELETE FROM sessions WHERE desktop_key=?').run(id).changes;
    audit(db,user,action,'desktop_key',id,{before:row.status,closed},ip);
    db.exec('RELEASE desktop_review');
    return {ok:true,closed};
  } catch(e) {
    db.exec('ROLLBACK TO desktop_review; RELEASE desktop_review'); throw e;
  }
}
