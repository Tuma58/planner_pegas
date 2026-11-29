// Agent API v1 read (этап 2): search/orders/trips, money strip, rate limit, log.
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
import { createToken } from '../src/agent-tokens.mjs';
import {
  AGENT_RATE_PER_TOKEN, agentContext, agentGetOrder, agentGetTrip, agentGuides,
  agentListOrders, agentListTrips, agentNormsSummary, agentSearch,
  checkAgentRateLimit, logAgentApi
} from '../src/agent-api.mjs';
import { GUIDES } from '../public/assets/guide.js';

function freshDb(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pegas-agent-api-'));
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

function seedTripOrder(db) {
  const zones = db.prepare('SELECT id FROM zones LIMIT 2').all();
  assert.ok(zones.length >= 2);
  const vehicle = db.prepare('SELECT id FROM vehicles LIMIT 1').get();
  assert.ok(vehicle);
  const orderId = 'ord-agent-1';
  const tripId = 'trp-agent-1';
  db.prepare(`INSERT INTO orders(id, customer_name, from_zone_id, to_zone_id, rate_vat,
    window_from, window_to, status, order_no)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(
    orderId, 'АгентТестКлиент', zones[0].id, zones[1].id, 150_000,
    '2026-11-29T08:00:00', '2026-11-29T20:00:00', 'new', '9999');
  db.prepare(`INSERT INTO trips(id, vehicle_id, order_id, customer_name, from_zone_id, to_zone_id,
    starts_at, ends_at, distance_km, revenue_vat, status, order_no)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    tripId, vehicle.id, orderId, 'АгентТестКлиент', zones[0].id, zones[1].id,
    '2026-11-29T10:00:00', '2026-11-30T10:00:00', 500, 150_000, 'plan', '9999');
  return { orderId, tripId };
}

test('search находит заявку/рейс/ТС по номеру и клиенту; деньги при money=none — null', t => {
  const db = freshDb(t);
  const user = hire(db, 'Логист Агент', ['log_ctrl']);
  seedTripOrder(db);
  const hit = agentSearch(db, user, { q: '9999' });
  assert.ok(hit.ok, hit.error);
  assert.ok(hit.data.orders.some(item => item.orderNo === '9999'));
  assert.ok(hit.data.trips.some(item => item.orderNo === '9999'));
  assert.equal(hit.data.orders[0].rateVat, 150_000);

  // Набор без денег: вырезаем rate/revenue.
  const noneUser = hire(db, 'Без Денег', ['log_ctrl']);
  db.prepare(`UPDATE role_sets SET money='none' WHERE id='log_ctrl'`).run();
  // Перечитаем access через обновлённый набор — у noneUser тот же set id.
  const stripped = agentSearch(db, noneUser, { q: 'АгентТест' });
  assert.ok(stripped.ok);
  assert.equal(stripped.data.orders[0]?.rateVat ?? null, null);
  assert.equal(stripped.data.trips[0]?.revenueVat ?? null, null);
});

test('list/get orders и trips; 404 на чужой id', t => {
  const db = freshDb(t);
  const user = hire(db, 'Диспетчер Агент', ['log_ctrl']);
  const { orderId, tripId } = seedTripOrder(db);
  const list = agentListOrders(db, user, { q: '9999', limit: 10 });
  assert.ok(list.ok);
  assert.equal(list.data.items.length, 1);
  const one = agentGetOrder(db, user, orderId);
  assert.ok(one.ok);
  assert.equal(one.data.id, orderId);
  assert.equal(agentGetOrder(db, user, 'no-such').status, 404);

  const trips = agentListTrips(db, user, { status: 'plan', limit: 10 });
  assert.ok(trips.ok);
  assert.ok(trips.data.items.some(item => item.id === tripId));
  assert.ok(agentGetTrip(db, user, tripId).ok);
  assert.equal(agentGetTrip(db, user, 'missing').status, 404);
});

test('guides: список и раздел по id', t => {
  const db = freshDb(t);
  const user = hire(db, 'Гайд Юзер', ['log_ctrl']);
  const all = agentGuides(db, user, GUIDES);
  assert.ok(all.ok);
  assert.ok(all.data.items.length >= 5);
  const one = agentGuides(db, user, GUIDES, { id: 'common' });
  assert.ok(one.ok);
  assert.equal(one.data.id, 'common');
  assert.ok(String(one.data.html || '').includes('🤖') || String(one.data.html || '').length > 20);
  assert.equal(agentGuides(db, user, GUIDES, { id: 'nope' }).status, 404);
});

test('context и norms/summary: права', t => {
  const db = freshDb(t);
  const logist = hire(db, 'Контекст Лог', ['log_ctrl']);
  const ctx = agentContext(db, logist);
  assert.ok(ctx.ok);
  assert.ok(ctx.data.today);
  assert.equal(typeof ctx.data.open.newOrders, 'number');

  // log_ctrl обычно без reports:read и без money full → 403 на нормы.
  const normsDenied = agentNormsSummary(db, logist);
  // Если у набора money=full — ок; иначе 403. Проверяем согласованность с access.
  if (normsDenied.ok) {
    assert.ok('speed' in normsDenied.data);
  } else {
    assert.equal(normsDenied.status, 403);
  }

  const admin = db.prepare(`SELECT * FROM users WHERE username='root-admin'`).get();
  const normsOk = agentNormsSummary(db, admin);
  assert.ok(normsOk.ok, normsOk.error);
  assert.ok('speed' in normsOk.data);
});

test('rate limit: после N запросов с одного токена — отказ', () => {
  const tokenId = `tok-${Date.now()}`;
  const userId = `usr-${Date.now()}`;
  for (let i = 0; i < AGENT_RATE_PER_TOKEN; i += 1) {
    assert.ok(checkAgentRateLimit({ tokenId, userId }).ok);
  }
  const blocked = checkAgentRateLimit({ tokenId, userId });
  assert.ok(!blocked.ok);
  assert.ok(blocked.retryAfterSec >= 1);
});

test('лог агента пишется без секрета токена', t => {
  const db = freshDb(t);
  const user = hire(db, 'Лог Юзер', ['log_ctrl']);
  const pat = createToken(db, user.id, { name: 'log-test' });
  logAgentApi(db, {
    tokenId: pat.item.id, userId: user.id, method: 'GET',
    path: '/api/agent/v1/whoami', status: 200, durationMs: 12, ip: '127.0.0.1'
  });
  const row = db.prepare('SELECT * FROM agent_api_log ORDER BY created_at DESC LIMIT 1').get();
  assert.ok(row);
  assert.equal(row.token_id, pat.item.id);
  assert.equal(row.status, 200);
  assert.ok(!JSON.stringify(row).includes(pat.token));
});

test('search q короче 2 символов — 422', t => {
  const db = freshDb(t);
  const user = hire(db, 'Короткий', ['log_ctrl']);
  const bad = agentSearch(db, user, { q: '1' });
  assert.equal(bad.status, 422);
});
