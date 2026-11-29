// PAT AI-агента (вариант A, 29.11.2026): создание, отзыв, Bearer, scopes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/db.mjs';
import { hashPassword } from '../src/security.mjs';
import { createStaffUser } from '../src/staff.mjs';
import { assignRoleSets } from '../src/access.mjs';
import { issueAccess } from '../src/credentials.mjs';
import { fireStaffUser } from '../src/staff.mjs';
import {
  AGENT_MAX_ACTIVE, AGENT_TOKEN_PREFIX, createToken, listTokens,
  normalizeScopes, resolveBearerToken, revokeAllUserTokens, revokeToken,
  tokenHasScope
} from '../src/agent-tokens.mjs';

function freshDb(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-agent-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  return db;
}

function hire(db, fullName = 'Агентов Тест') {
  const r = createStaffUser(db, { fullName, positionId: 'st-p9' }, { hashPassword });
  assert.ok(r.ok, r.error);
  assignRoleSets(db, r.id, ['log_ctrl']);
  assert.ok(issueAccess(db, r.id, { hashPassword }).ok);
  return r.id;
}

test('normalizeScopes: дефолт read+suggest, act отбрасывается', () => {
  assert.deepEqual(normalizeScopes(undefined), ['agent:read', 'agent:suggest']);
  assert.deepEqual(normalizeScopes(['agent:act', 'agent:suggest']), ['agent:read', 'agent:suggest']);
  assert.ok(tokenHasScope(['agent:read'], 'agent:read'));
  assert.ok(!tokenHasScope(['agent:read'], 'agent:suggest'));
});

test('создание токена: pln_ префикс, секрет один раз, в БД только хэш', t => {
  const db = freshDb(t);
  const userId = hire(db);
  const created = createToken(db, userId, { name: 'Cursor', ttlDays: 30 });
  assert.ok(created.ok, created.error);
  assert.match(created.token, new RegExp(`^${AGENT_TOKEN_PREFIX}`));
  assert.ok(created.token.length > 20);
  const row = db.prepare('SELECT * FROM user_api_tokens WHERE id=?').get(created.item.id);
  assert.ok(row);
  assert.ok(!row.token_hash.includes(created.token));
  assert.equal(row.name, 'Cursor');
  assert.ok(listTokens(db, userId).some(item => item.id === created.item.id && item.active));
});

test('resolveBearer: валидный / отозванный / чужой префикс', t => {
  const db = freshDb(t);
  const userId = hire(db);
  const created = createToken(db, userId, { name: 'test' });
  const hit = resolveBearerToken(db, `Bearer ${created.token}`);
  assert.ok(hit);
  assert.equal(hit.user.id, userId);
  assert.ok(hit.scopes.includes('agent:read'));

  assert.equal(resolveBearerToken(db, 'Bearer not-a-pat'), null);
  assert.equal(resolveBearerToken(db, `Bearer ${AGENT_TOKEN_PREFIX}deadbeef_xxx`), null);

  revokeToken(db, created.item.id, { userId });
  assert.equal(resolveBearerToken(db, `Bearer ${created.token}`), null);
});

test('лимит активных токенов', t => {
  const db = freshDb(t);
  const userId = hire(db);
  for (let i = 0; i < AGENT_MAX_ACTIVE; i += 1) {
    assert.ok(createToken(db, userId, { name: `t${i}` }).ok);
  }
  const over = createToken(db, userId, { name: 'extra' });
  assert.ok(!over.ok);
  assert.match(over.error, /Не больше/);
});

test('увольнение и сброс пароля гасят PAT', t => {
  const db = freshDb(t);
  const userId = hire(db);
  const a = createToken(db, userId, { name: 'a' });
  const b = createToken(db, userId, { name: 'b' });
  assert.ok(resolveBearerToken(db, `Bearer ${a.token}`));

  const n = revokeAllUserTokens(db, userId);
  assert.equal(n, 2);
  assert.equal(resolveBearerToken(db, `Bearer ${a.token}`), null);
  assert.equal(resolveBearerToken(db, `Bearer ${b.token}`), null);

  const userId2 = hire(db, 'Второй Тест');
  const c = createToken(db, userId2, { name: 'c' });
  // issueAccess повторно (сброс) — гасит PAT в credentials.mjs
  assert.ok(issueAccess(db, userId2, { hashPassword }).ok);
  assert.equal(resolveBearerToken(db, `Bearer ${c.token}`), null);

  const userId3 = hire(db, 'Третий Тест');
  const d = createToken(db, userId3, { name: 'd' });
  assert.ok(fireStaffUser(db, userId3).ok);
  assert.equal(resolveBearerToken(db, `Bearer ${d.token}`), null);
});

test('чужой токен отозвать нельзя', t => {
  const db = freshDb(t);
  const a = hire(db, 'Владелец А');
  const b = hire(db, 'Владелец Б');
  const created = createToken(db, a, { name: 'mine' });
  const fail = revokeToken(db, created.item.id, { userId: b });
  assert.ok(!fail.ok);
  assert.match(fail.error, /Чужой/);
  assert.ok(resolveBearerToken(db, `Bearer ${created.token}`));
});
