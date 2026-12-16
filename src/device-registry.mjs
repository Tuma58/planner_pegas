import {randomUUID} from 'node:crypto';
import {newSessionToken, tokenHash, parseCookies} from './security.mjs';

export function migrateDevices(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS browser_devices (
      id TEXT PRIMARY KEY, cookie_hash TEXT NOT NULL UNIQUE,
      platform TEXT NOT NULL, browser TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'personal', status TEXT NOT NULL DEFAULT 'observed',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_seen TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS browser_sessions (
      session_hash TEXT PRIMARY KEY REFERENCES sessions(token_hash) ON DELETE CASCADE,
      device_id TEXT NOT NULL REFERENCES browser_devices(id)
    );
    CREATE INDEX IF NOT EXISTS browser_session_device ON browser_sessions(device_id);
    CREATE TABLE IF NOT EXISTS browser_users (
      device_id TEXT NOT NULL REFERENCES browser_devices(id), user_id TEXT NOT NULL,
      last_seen TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(device_id,user_id)
    );
    CREATE INDEX IF NOT EXISTS audit_device_activity ON audit_log(action,created_at);
  `);
}

export function browserInfo(ua='') {
  const platform = /Android/i.test(ua)?'Android':/iPhone|iPad|iPod/i.test(ua)?'iOS':
    /Windows/i.test(ua)?'Windows':/Macintosh/i.test(ua)?'macOS':/Linux/i.test(ua)?'Linux':'Не определена';
  const browser = /Edg[AiOS]*\//i.test(ua)?'Edge':/Firefox|FxiOS/i.test(ua)?'Firefox':
    /Chrome|CriOS/i.test(ua)?'Chrome / Chromium':/Safari/i.test(ua)?'Safari':'Другой';
  return {platform,browser};
}

// Маркер служит только для инвентаризации, не даёт прав и не заменяет сессию.
export function observeBrowser(db,req,hash,user,audit,ip,secure) {
  const cookieName=secure?'__Host-planner_device':'planner_device';
  let raw=parseCookies(req.headers.cookie)[cookieName];
  let issued;
  db.exec('SAVEPOINT observe_browser');
  try {
    let device= db.prepare('SELECT device_id id FROM browser_sessions WHERE session_hash=?').get(hash);
    if (!device) {
      device=raw && db.prepare('SELECT id FROM browser_devices WHERE cookie_hash=?').get(tokenHash(raw));
      if (!device) {
        const {platform,browser}=browserInfo(req.headers['user-agent']);
        raw=newSessionToken();
        device={id:randomUUID()};
        db.prepare('INSERT INTO browser_devices(id,cookie_hash,platform,browser) VALUES(?,?,?,?)')
          .run(device.id,tokenHash(raw),platform,browser);
        issued=cookieName+'='+raw+'; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict'+(secure?'; Secure':'');
      }
      db.prepare('INSERT INTO browser_sessions(session_hash,device_id) VALUES(?,?)').run(hash,device.id);
      audit(db,user,'device_seen','browser_device',device.id,{},ip);
    }
    db.prepare('UPDATE browser_devices SET last_seen=CURRENT_TIMESTAMP WHERE id=?').run(device.id);
    db.prepare(`INSERT INTO browser_users(device_id,user_id) VALUES(?,?)
      ON CONFLICT(device_id,user_id) DO UPDATE SET last_seen=CURRENT_TIMESTAMP`).run(device.id,user.id);
    db.exec('RELEASE observe_browser');
    return {id:device.id,issued};
  } catch(e) {
    db.exec('ROLLBACK TO observe_browser; RELEASE observe_browser');
    throw e;
  }
}

export function deviceReport(db,current) {
  const devices=db.prepare(`SELECT d.id,d.platform,d.browser,d.label,d.kind,d.status,d.created_at,d.last_seen,
    (SELECT count(*) FROM browser_sessions b JOIN sessions s ON b.session_hash=s.token_hash
      WHERE b.device_id=d.id AND datetime(s.expires_at)>CURRENT_TIMESTAMP) active
    FROM browser_devices d ORDER BY last_seen DESC`).all();
  const byId=new Map(devices.map(d=>[d.id,{...d,current:d.id===current,users:[]}]));
  for(const u of db.prepare(`SELECT b.device_id,u.full_name name,p.dept_key dept,b.last_seen FROM browser_users b
      LEFT JOIN users u ON u.id=b.user_id LEFT JOIN org_positions p ON p.id=u.position_id
      ORDER BY b.last_seen DESC`).all()) byId.get(u.device_id)?.users.push(u);
  const sessions=db.prepare(`SELECT count(*) total,count(b.device_id) linked,count(s.desktop_key) desktop FROM sessions s
    LEFT JOIN browser_sessions b ON b.session_hash=s.token_hash WHERE datetime(s.expires_at)>CURRENT_TIMESTAMP`).get();
  const tokens=db.prepare(`SELECT count(*) total,count(last_used_at) used FROM user_api_tokens
    WHERE revoked_at IS NULL AND (expires_at IS NULL OR datetime(expires_at)>CURRENT_TIMESTAMP)`).get();
  const events=db.prepare(`SELECT a.created_at,a.action,a.ip,u.full_name name,
      CASE WHEN a.entity IN ('browser_device','desktop_key') THEN a.entity_id END device
    FROM audit_log a LEFT JOIN users u ON u.id=a.user_id
    WHERE a.action IN ('key_pending','key_approve','key_revoke','device_seen','device_confirm','device_revoke','device_logout','agent_login_blocked',
      'agent_access_denied','agent-pat-create','agent-pat-revoke','agent-pat-revoke-admin','login','login_failed','logout')
    ORDER BY a.created_at DESC,a.rowid DESC LIMIT 200`).all();
  return {mode:'observe',devices:[...byId.values()],sessions,tokens,events};
}

export function manageDevice(db,body,user,current,audit,ip) {
  const {id,action}=body||{};
  if(typeof id!=='string'||!['confirm','revoke','logout'].includes(action)) return {error:'Проверьте действие'};
  if(id===current && action!=='confirm') return {error:'Нельзя завершить свою сессию из реестра'};
  const row=db.prepare('SELECT status,kind,label FROM browser_devices WHERE id=?').get(id);
  if(!row) return {error:'Устройство не найдено'};
  const label=String(body.label||'').trim();
  if(action==='confirm' && (!label || label.length>100 || !['personal','shared','mobile'].includes(body.kind)))
    return {error:'Проверьте название и тип рабочего места'};
  db.exec('SAVEPOINT manage_device');
  try {
    let closed=0;
    if(action==='confirm') {
      db.prepare("UPDATE browser_devices SET status='confirmed',kind=?,label=? WHERE id=?").run(body.kind,label,id);
    } else {
      if(action==='revoke') db.prepare("UPDATE browser_devices SET status='revoked' WHERE id=?").run(id);
      closed=db.prepare(`DELETE FROM sessions WHERE token_hash IN
        (SELECT session_hash FROM browser_sessions WHERE device_id=?)`).run(id).changes;
    }
    audit(db,user,'device_'+action,'browser_device',id,{before:row,closed},ip);
    db.exec('RELEASE manage_device');
    return {ok:true,closed};
  } catch(e) {
    db.exec('ROLLBACK TO manage_device; RELEASE manage_device');
    throw e;
  }
}
