// Agent API v1 suggest (этап 3): assign без записи, explain по KB/GUIDES.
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
import { createToken, tokenHasScope } from '../src/agent-tokens.mjs';
import {
  agentSuggestAssign, agentSuggestCounts, agentSuggestExplain, bumpAgentSuggestCount
} from '../src/agent-api.mjs';
import { GUIDES } from '../public/assets/guide.js';
import { kbSearch, kbSearchGuides } from '../public/assets/kb.js';

function freshDb(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-agent-sug-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(path.join(directory, 'planner.db'), {
    username: 'root-admin', password: 'Temporary-password-2026', fullName: 'Администратор'
  });
  t.after(() => db.close());
  return db;
}

function hire(db, fullName, setIds) {
  const r = createStaffUser(db, { fullName, positionId: 'st-p9' }, { hashPassword });
  assert.ok(r.ok, r.error);
  assignRoleSets(db, r.id, setIds);
  assert.ok(issueAccess(db, r.id, { hashPassword }).ok);
  return db.prepare('SELECT * FROM users WHERE id=?').get(r.id);
}

function seedOrder(db, { tripId = null } = {}) {
  const zones = db.prepare('SELECT id FROM zones LIMIT 2').all();
  const id = 'ord-sug-1';
  db.prepare(`INSERT INTO orders(id, customer_name, from_zone_id, to_zone_id, rate_vat,
    window_from, window_to, status, order_no, body_type, trip_id)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, 'Клиент Suggest', zones[0].id, zones[1].id, 100_000,
    '2026-12-01T08:00:00', '2026-12-01T18:00:00', 'new', '7777', 'Рефрижератор', tripId);
  return id;
}

test('suggest/assign: кандидаты из rankFn, БД не меняется', t => {
  const db = freshDb(t);
  const user = hire(db, 'Логист Suggest', ['log_assign']);
  const orderId = seedOrder(db);
  const vehicle = db.prepare('SELECT id, plate FROM vehicles LIMIT 1').get();
  const draftsBefore = db.prepare('SELECT COUNT(*) n FROM assign_drafts').get().n;
  const tripsBefore = db.prepare('SELECT COUNT(*) n FROM trips').get().n;

  const result = agentSuggestAssign(db, user, { orderId, limit: 3 }, {
    rankFn: () => [{
      vehicle: { id: vehicle.id, plate: vehicle.plate },
      km: 42.2, typeName: 'Паллет 33', dominant: true,
      reasons: ['подгон ~42 км', 'привычный тип клиента']
    }]
  });
  assert.ok(result.ok, result.error);
  assert.equal(result.data.candidates.length, 1);
  assert.equal(result.data.candidates[0].plate, vehicle.plate);
  assert.equal(result.data.candidates[0].emptyKm, 42);
  assert.equal(result.data.alreadyAssigned, false);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM assign_drafts').get().n, draftsBefore);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM trips').get().n, tripsBefore);
  assert.equal(agentSuggestCounts(db).assign, 1);
});

test('suggest/assign: уже назначена — пустые кандидаты; без orderId — 422', t => {
  const db = freshDb(t);
  const user = hire(db, 'Логист 2', ['log_assign']);
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get();
  const zones = db.prepare('SELECT id FROM zones LIMIT 2').all();
  db.prepare(`INSERT INTO trips(id, vehicle_id, customer_name, from_zone_id, to_zone_id,
    starts_at, ends_at, distance_km, revenue_vat, status)
    VALUES('trp-sug',?,?,?,?,?,?,?,?,?)`).run(
    vehicle.id, 'Клиент', zones[0].id, zones[1].id,
    '2026-12-01T10:00:00', '2026-12-02T10:00:00', 100, 50_000, 'plan');
  const orderId = seedOrder(db, { tripId: 'trp-sug' });
  const assigned = agentSuggestAssign(db, user, { orderId }, { rankFn: () => [{ vehicle, km: 1 }] });
  assert.ok(assigned.ok);
  assert.equal(assigned.data.alreadyAssigned, true);
  assert.equal(assigned.data.candidates.length, 0);

  assert.equal(agentSuggestAssign(db, user, {}, { rankFn: () => [] }).status, 422);
});

test('suggest/assign без trips/orders write у гостя — 403', t => {
  const db = freshDb(t);
  const user = hire(db, 'Гость Suggest', ['log_assign']);
  db.prepare(`UPDATE users SET guest=1 WHERE id=?`).run(user.id);
  const guest = db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
  const orderId = seedOrder(db);
  const denied = agentSuggestAssign(db, guest, { orderId }, { rankFn: () => [] });
  assert.equal(denied.status, 403);
});

test('suggest/explain: KB + GUIDES, без LLM', t => {
  const db = freshDb(t);
  const user = hire(db, 'Explain User', ['log_ctrl']);
  db.prepare(`INSERT INTO kb_articles(id, question, answer, section, source, created_by_name)
    VALUES(?,?,?,?,?,?)`).run(
    'kb-1', 'Как назначить машину на заявку?',
    'Откройте Логист, выберите заявку и назначьте ТС из списка свободных.',
    'логист', 'тест', 'Админ');

  const hit = agentSuggestExplain(db, user, {
    question: 'как назначить машину',
    guides: GUIDES
  }, { kbSearch, kbSearchGuides });
  assert.ok(hit.ok, hit.error);
  assert.match(hit.data.answer, /назнач/i);
  assert.ok(hit.data.kb.length >= 1);
  assert.equal(agentSuggestCounts(db).explain, 1);

  const short = agentSuggestExplain(db, user, { question: 'ок' }, { kbSearch, kbSearchGuides });
  assert.equal(short.status, 422);
});

test('suggest/explain с entity order добавляет факты', t => {
  const db = freshDb(t);
  const user = hire(db, 'Explain Order', ['log_ctrl']);
  const orderId = seedOrder(db);
  const hit = agentSuggestExplain(db, user, {
    question: 'что с этой заявкой',
    entityType: 'order',
    entityId: orderId,
    guides: []
  }, { kbSearch, kbSearchGuides });
  assert.ok(hit.ok);
  assert.ok(hit.data.facts.some(item => item.kind === 'order'));
  assert.match(hit.data.answer, /7777|Клиент Suggest/);
});

test('токен по умолчанию имеет agent:suggest', t => {
  const db = freshDb(t);
  const user = hire(db, 'Scope User', ['log_ctrl']);
  const pat = createToken(db, user.id, { name: 's' });
  assert.ok(tokenHasScope(pat.item.scopes, 'agent:suggest'));
});

test('bump counters независимы', t => {
  const db = freshDb(t);
  bumpAgentSuggestCount(db, 'assign');
  bumpAgentSuggestCount(db, 'assign');
  bumpAgentSuggestCount(db, 'explain');
  assert.deepEqual(agentSuggestCounts(db), { assign: 2, explain: 1 });
});
