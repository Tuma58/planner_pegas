// Personal Access Token для AI-агента (вариант A, 29.11.2026).
// Токен действует от имени сотрудника: те же права/область, что cookie-сессия.
// Секрет показывается один раз; в БД только sha256. Отзыв — мгновенный.

import { randomBytes, randomUUID } from 'node:crypto';
import { tokenHash } from './security.mjs';

export const AGENT_TOKEN_PREFIX = 'pln_';
export const AGENT_DEFAULT_SCOPES = ['agent:read', 'agent:suggest'];
export const AGENT_MAX_ACTIVE = 5;
export const AGENT_DEFAULT_TTL_DAYS = 90;
export const AGENT_MAX_TTL_DAYS = 365;

export function migrateAgentTokens(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS user_api_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL DEFAULT '',
    token_hash TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL DEFAULT '',
    scopes_json TEXT NOT NULL DEFAULT '[]',
    expires_at TEXT,
    revoked_at TEXT,
    last_used_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_by TEXT REFERENCES users(id),
    created_ip TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_user_api_tokens_user ON user_api_tokens(user_id);
  CREATE INDEX IF NOT EXISTS idx_user_api_tokens_hash ON user_api_tokens(token_hash);`);
}

function parseScopes(raw) {
  try {
    const list = Array.isArray(raw) ? raw : JSON.parse(raw || '[]');
    return Array.isArray(list) ? list.filter(item => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export function normalizeScopes(scopes) {
  const allowed = new Set(['agent:read', 'agent:suggest', 'agent:act']);
  const list = (Array.isArray(scopes) ? scopes : AGENT_DEFAULT_SCOPES)
    .map(item => String(item).trim())
    .filter(item => allowed.has(item));
  // v1: agent:act не выдаём даже если прислали.
  const safe = [...new Set(list.filter(item => item !== 'agent:act'))];
  if (!safe.includes('agent:read')) safe.unshift('agent:read');
  return safe.length ? safe : [...AGENT_DEFAULT_SCOPES];
}

export function activeTokenCount(db, userId) {
  return db.prepare(`SELECT COUNT(*) n FROM user_api_tokens
    WHERE user_id=? AND revoked_at IS NULL
      AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))`).get(userId).n;
}

export function listTokens(db, userId) {
  return db.prepare(`SELECT id, name, token_prefix, scopes_json, expires_at, revoked_at,
      last_used_at, created_at, created_ip
    FROM user_api_tokens WHERE user_id=?
    ORDER BY created_at DESC`).all(userId).map(row => ({
    id: row.id,
    name: row.name,
    prefix: row.token_prefix,
    scopes: parseScopes(row.scopes_json),
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    createdIp: row.created_ip,
    active: !row.revoked_at && (!row.expires_at || Date.parse(row.expires_at) > Date.now())
  }));
}

export function listAllTokens(db, limit = 200) {
  return db.prepare(`SELECT t.id, t.user_id, u.full_name, u.username, t.name, t.token_prefix,
      t.scopes_json, t.expires_at, t.revoked_at, t.last_used_at, t.created_at
    FROM user_api_tokens t JOIN users u ON u.id=t.user_id
    ORDER BY t.created_at DESC LIMIT ?`).all(Math.min(500, Math.max(1, limit)))
    .map(row => ({
      id: row.id, userId: row.user_id, fullName: row.full_name, username: row.username,
      name: row.name, prefix: row.token_prefix, scopes: parseScopes(row.scopes_json),
      expiresAt: row.expires_at, revokedAt: row.revoked_at, lastUsedAt: row.last_used_at,
      createdAt: row.created_at,
      active: !row.revoked_at && (!row.expires_at || Date.parse(row.expires_at) > Date.now())
    }));
}

export function createToken(db, userId, {
  name = '', scopes, ttlDays = AGENT_DEFAULT_TTL_DAYS, createdBy = null, createdIp = ''
} = {}) {
  if (activeTokenCount(db, userId) >= AGENT_MAX_ACTIVE) {
    return { ok: false, error: `Не больше ${AGENT_MAX_ACTIVE} активных токенов — отзовите лишние` };
  }
  const days = Math.min(AGENT_MAX_TTL_DAYS, Math.max(1, Number(ttlDays) || AGENT_DEFAULT_TTL_DAYS));
  const id = randomUUID();
  const secret = randomBytes(24).toString('base64url');
  const token = `${AGENT_TOKEN_PREFIX}${id.replace(/-/g, '').slice(0, 8)}_${secret}`;
  const hash = tokenHash(token);
  const prefix = `${AGENT_TOKEN_PREFIX}${id.replace(/-/g, '').slice(0, 8)}_…`;
  const scopeList = normalizeScopes(scopes);
  const expiresAt = new Date(Date.now() + days * 86_400_000).toISOString();
  db.prepare(`INSERT INTO user_api_tokens(
    id, user_id, name, token_hash, token_prefix, scopes_json, expires_at, created_by, created_ip)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(
    id, userId, String(name || 'AI-агент').trim().slice(0, 80) || 'AI-агент',
    hash, prefix, JSON.stringify(scopeList), expiresAt,
    createdBy || userId, String(createdIp || '').slice(0, 80));
  return {
    ok: true,
    token,
    item: {
      id, name: String(name || 'AI-агент').trim().slice(0, 80) || 'AI-агент',
      prefix, scopes: scopeList, expiresAt, createdAt: new Date().toISOString()
    }
  };
}

export function revokeToken(db, tokenId, { userId = null } = {}) {
  const row = db.prepare(`SELECT * FROM user_api_tokens WHERE id=?`).get(tokenId);
  if (!row) return { ok: false, error: 'Токен не найден' };
  if (userId && row.user_id !== userId) return { ok: false, error: 'Чужой токен' };
  if (row.revoked_at) return { ok: true, already: true };
  db.prepare(`UPDATE user_api_tokens SET revoked_at=CURRENT_TIMESTAMP WHERE id=?`).run(tokenId);
  return { ok: true };
}

export function revokeAllUserTokens(db, userId) {
  return db.prepare(`UPDATE user_api_tokens SET revoked_at=CURRENT_TIMESTAMP
    WHERE user_id=? AND revoked_at IS NULL`).run(userId).changes;
}

// Разбор Authorization: Bearer pln_…. Возвращает { user, tokenRow, scopes } или null.
export function resolveBearerToken(db, authorizationHeader) {
  const raw = String(authorizationHeader || '');
  const match = raw.match(/^Bearer\s+(\S+)/i);
  if (!match) return null;
  const token = match[1].trim();
  if (!token.startsWith(AGENT_TOKEN_PREFIX)) return null;
  const row = db.prepare(`SELECT * FROM user_api_tokens WHERE token_hash=?`).get(tokenHash(token));
  if (!row || row.revoked_at) return null;
  if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) return null;
  const user = db.prepare(`SELECT * FROM users WHERE id=? AND active=1 AND deleted_at IS NULL
    AND NOT (COALESCE(guest,0)=1 AND guest_until IS NOT NULL AND guest_until < date('now'))`)
    .get(row.user_id);
  if (!user) return null;
  db.prepare(`UPDATE user_api_tokens SET last_used_at=CURRENT_TIMESTAMP WHERE id=?`).run(row.id);
  return { user, tokenRow: row, scopes: parseScopes(row.scopes_json) };
}

export function tokenHasScope(scopes, needed) {
  return Array.isArray(scopes) && scopes.includes(needed);
}

// Рабочие GET-методы старых клиентов остаются доступны с проверкой прав владельца.
// Новые разделы, управление доступом и все изменения по умолчанию закрыты.
const readAreas = new Set(`addresses arm attendance bitrix board-media board-notes bootstrap bridge
brief-deck.pdf brief-report call-card cfo chat chat-media chats control crm customers delivery-plan
demurrage dispatcher dispositions driver-assignments driver-questions driver-schedule drivers efficiency
emv exceptions expense-categories expenses field fleet-inventory fleet-journal fleet-plan gate geocode
goals guide-ack guide-acks health helpdesk helpdesk-media incidents inventory kb kpi messages mileage-report
monitoring my-shift office-timesheets ops-now ops-report orders park-report parts payroll perf periods
preferences process-control prografik project160 reconciliation release remzona repairs reports resource-stats
ring-load route-frames routes safety schedule service-points shift-planner shift-report staff staff-shifts
structure tablo-control tablo-pulse tablo-tape task-marks trailer-mileage trailer-timeline trailers
trailers-registry transfers trip-docs trips turnover usage vehicle-card vehicle-holds vehicle-types vehicles
warehouses waybills weight-frames whoami`.split(/\s+/));

export function agentScopeFor(method,path) {
  if(method==='POST' && ['/api/agent/v1/suggest/assign','/api/agent/v1/suggest/explain'].includes(path))
    return 'agent:suggest';
  if(method!=='GET') return null;
  if(path==='/api/vehicle-economics') return 'agent:read';
  if(path==='/api/revenue-forecast'||path==='/api/revenue-forecast.xlsx') return 'agent:read';
  if(path.startsWith('/api/agent/v1/') ||
      ['/api/auth/me','/api/assistant/hint','/api/assistant/library','/ops-report',
       '/reports/drivers/pdf','/reports/ops-period/pdf'].includes(path)) return 'agent:read';
  if(path.startsWith('/api/') && readAreas.has(path.split('/')[2])) return 'agent:read';
  return null;
}
