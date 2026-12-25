import {plSchema} from './pl.mjs';
import { migrateFleet } from './fleet.mjs';
import { migratePilotDays } from './pilot-days.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { hashPassword } from './security.mjs';
import { normalizeAllowedSubnets } from './network-access.mjs';
import { defaultSettings, distances, legacyZoneColors, vehicleTypes, zoneMetadata, zones } from './seed.mjs';
import { ROUND_TEMPLATES, roundRevenue } from '../public/assets/rounds.js';
import { CATEGORY_CFO_SEED, EXPENSE_CATEGORY_SEED } from './expenses.mjs';
import { migrateOrgStructure, migratePositionRoles } from './structure.mjs';
import { migrateCredentials } from './credentials.mjs';
import { migrateDesktop } from './desktop-trust.mjs';
import { migrateDevices } from './device-registry.mjs';
import { migrateAgentTokens } from './agent-tokens.mjs';
import { migrateAgentApiLog } from './agent-api.mjs';
import { migrateTicketKinds } from './helpdesk.mjs';
import { migrateMerger } from './merger-import.mjs';
import { migrateProcessControl } from './process-control.mjs';
import { migrateGoals } from './goals.mjs';
import { migrateAccess } from './access.mjs';
import { migrateSignals } from './signals.mjs';
import { migrateGate } from './gate.mjs';
import { migrateRelease } from './release.mjs';
import { migrateTripDocs } from './trip-docs.mjs';
import { migrateSafety } from './safety.mjs';
import { migrateVehicleCards, migrateWaybillHou } from './vehicle-card.mjs';
import { migrateGibdd } from './gibdd.mjs';
import { migrateBitrix } from './bitrix24.mjs';
import { migrateToirImport } from './toir-import.mjs';
import { migrateCrm } from './crm.mjs';
import { migrateTurnover, seedTurnoverSettings } from './turnover.mjs';
import { migrateParts } from './parts.mjs';
import { migrateArm } from './arm.mjs';
import { migrateWeightFrames } from './weightframes.mjs';
import { migrateParkingZones } from './paidparking.mjs';

const tk20Data = JSON.parse(fs.readFileSync(new URL('./tk20-data.json', import.meta.url), 'utf8'));
const addressesData = JSON.parse(fs.readFileSync(new URL('./addresses-data.json', import.meta.url), 'utf8'));

// Плановый километраж: прямая по координатам × дорожный коэффициент 1,2.
export const ROAD_FACTOR = 1.2;
// Каноническое написание номера прицепа: регистр и пробелы не различаются.
export const canonTrailerPlate = plate =>
  String(plate || '').toUpperCase().replace(/\s+/g, ' ').trim();
export function roadKm(latA, lonA, latB, lonB) {
  if (![latA, lonA, latB, lonB].every(Number.isFinite)) return null;
  const rad = value => value * Math.PI / 180;
  const h = Math.sin(rad(latB - latA) / 2) ** 2 +
    Math.cos(rad(latA)) * Math.cos(rad(latB)) * Math.sin(rad(lonB - lonA) / 2) ** 2;
  return Math.round(2 * 6371 * Math.asin(Math.sqrt(h)) * ROAD_FACTOR);
}
// База предприятия — Пенза: от неё считается справочное расстояние адреса.
export const BASE_POINT = { lat: 53.195063, lon: 45.018316 };

const SCHEMA = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY, value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS routes (
  id TEXT PRIMARY KEY, route_no TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK(status IN ('draft','handed','assigned','done','cancelled')),
  base_region TEXT NOT NULL DEFAULT '', planned_start TEXT,
  target_per_day REAL NOT NULL DEFAULT 48000,
  vehicle_id TEXT REFERENCES vehicles(id),
  comment TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES users(id), updated_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS order_files (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  file_name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
  uploaded_by TEXT REFERENCES users(id),
  uploaded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_order_files_order ON order_files(order_id);
CREATE TABLE IF NOT EXISTS dispatch_assignments (
  trip_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'auto' CHECK(source IN ('auto','manual','esc_senior','esc_head')),
  assigned_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS dispatch_plan_hours (
  day TEXT NOT NULL, hour INTEGER NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY(day, hour)
);
CREATE TABLE IF NOT EXISTS task_marks (
  kind TEXT NOT NULL CHECK(kind IN ('sales','logist','dispatcher')),
  day TEXT NOT NULL, item_key TEXT NOT NULL,
  done_by TEXT NOT NULL DEFAULT '', done_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(kind, day, item_key)
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  full_name TEXT NOT NULL, email TEXT, password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin','logist','resource','dispatcher','sales','accountant','manager')),
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_by TEXT REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS zones (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, color TEXT NOT NULL, sort_order INTEGER NOT NULL,
  external_id TEXT UNIQUE, latitude REAL, longitude REAL
);
CREATE TABLE IF NOT EXISTS zone_aliases (
  id TEXT PRIMARY KEY, zone_id TEXT NOT NULL REFERENCES zones(id) ON DELETE CASCADE,
  alias TEXT NOT NULL UNIQUE COLLATE NOCASE
);
CREATE TABLE IF NOT EXISTS vehicle_types (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, external_id TEXT UNIQUE
);
CREATE TABLE IF NOT EXISTS route_rates (
  id TEXT PRIMARY KEY, from_zone_id TEXT NOT NULL REFERENCES zones(id),
  to_zone_id TEXT NOT NULL REFERENCES zones(id), distance_km REAL NOT NULL,
  default_rate_vat REAL NOT NULL, UNIQUE(from_zone_id,to_zone_id)
);
CREATE TABLE IF NOT EXISTS vehicles (
  id TEXT PRIMARY KEY, plate TEXT NOT NULL UNIQUE COLLATE NOCASE, trailer_plate TEXT,
  type_id TEXT NOT NULL REFERENCES vehicle_types(id), driver_name TEXT,
  zone_id TEXT REFERENCES zones(id), status TEXT NOT NULL DEFAULT 'work'
    CHECK(status IN ('work','repair','no_driver','out')),
  unavailable_from TEXT, unavailable_to TEXT, external_id TEXT UNIQUE, external_etag TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, from_zone_id TEXT REFERENCES zones(id),
  to_zone_id TEXT REFERENCES zones(id), trip_count INTEGER NOT NULL DEFAULT 0,
  average_rate_vat REAL NOT NULL DEFAULT 0, trips_per_month REAL NOT NULL DEFAULT 0,
  external_id TEXT UNIQUE, external_etag TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(name,from_zone_id,to_zone_id)
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, customer_id TEXT REFERENCES customers(id), customer_name TEXT NOT NULL,
  from_zone_id TEXT NOT NULL REFERENCES zones(id), to_zone_id TEXT NOT NULL REFERENCES zones(id),
  rate_vat REAL NOT NULL, window_from TEXT NOT NULL, window_to TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','planned','cancelled')),
  temperature_mode TEXT NOT NULL DEFAULT '', body_type TEXT NOT NULL DEFAULT '',
  stage INTEGER NOT NULL DEFAULT 0 CHECK(stage BETWEEN 0 AND 5),
  assigned_vehicle_id TEXT REFERENCES vehicles(id), trip_id TEXT REFERENCES trips(id),
  external_id TEXT UNIQUE, external_etag TEXT, created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS trips (
  id TEXT PRIMARY KEY, vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
  order_id TEXT REFERENCES orders(id), customer_name TEXT NOT NULL DEFAULT '',
  from_zone_id TEXT NOT NULL REFERENCES zones(id), to_zone_id TEXT NOT NULL REFERENCES zones(id),
  starts_at TEXT NOT NULL, ends_at TEXT NOT NULL, distance_km REAL NOT NULL,
  revenue_vat REAL NOT NULL, status TEXT NOT NULL DEFAULT 'plan'
    CHECK(status IN ('plan','run','unloaded','done','paid','rejected')),
  rejection_reason TEXT, external_id TEXT UNIQUE, external_etag TEXT,
  temperature_mode TEXT NOT NULL DEFAULT '', body_type TEXT NOT NULL DEFAULT '',
  actual_distance_km REAL, unloaded_at TEXT, source_system TEXT NOT NULL DEFAULT 'planner',
  created_by TEXT REFERENCES users(id), updated_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_trips_period ON trips(starts_at,ends_at);
CREATE INDEX IF NOT EXISTS idx_trips_vehicle ON trips(vehicle_id);
CREATE TABLE IF NOT EXISTS vehicle_dispositions (
  id TEXT PRIMARY KEY, vehicle_id TEXT NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('reserve','repair','no_driver','shift','out')),
  starts_at TEXT NOT NULL, ends_at TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES users(id), updated_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK(ends_at>starts_at)
);
CREATE INDEX IF NOT EXISTS idx_vehicle_dispositions_period
  ON vehicle_dispositions(vehicle_id,starts_at,ends_at);
CREATE TABLE IF NOT EXISTS drivers (
  id TEXT PRIMARY KEY, full_name TEXT NOT NULL, phone TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','vacation','sick','fired')),
  vehicle_id TEXT REFERENCES vehicles(id) ON DELETE SET NULL,
  absent_from TEXT, absent_to TEXT, note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS driver_assignments (
  id TEXT PRIMARY KEY,
  driver_id TEXT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  vehicle_id TEXT NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  starts_at TEXT NOT NULL, ends_at TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_driver_assignments_span ON driver_assignments(driver_id, starts_at);
CREATE TABLE IF NOT EXISTS driver_attendance (
  id TEXT PRIMARY KEY, driver_id TEXT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  day TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('present','absent')),
  reason TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
  marked_by TEXT REFERENCES users(id), marked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(driver_id, day)
);
CREATE INDEX IF NOT EXISTS idx_driver_attendance_day ON driver_attendance(day);
CREATE TABLE IF NOT EXISTS addresses (
  id TEXT PRIMARY KEY, external_code TEXT UNIQUE,
  name TEXT NOT NULL, address TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT '',
  zone_id TEXT REFERENCES zones(id),
  latitude REAL, longitude REAL,
  base_distance_km REAL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author_id TEXT REFERENCES users(id), author_name TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'user' CHECK(kind IN ('user','auto')),
  text TEXT NOT NULL, target_role TEXT, entity TEXT, entity_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY, title TEXT NOT NULL,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS chat_members (
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  added_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(chat_id, user_id)
);
CREATE TABLE IF NOT EXISTS chat_hidden (
  user_id TEXT NOT NULL REFERENCES users(id),
  room_key TEXT NOT NULL,
  hidden_after INTEGER NOT NULL DEFAULT 0,
  hidden_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(user_id, room_key)
);
-- Мессенджер Э3 (12.11): реакции, закрепление/тишина переписок,
-- серверные отметки прочтения (галочки ✓✓ и кросс-девайс в будущем).
CREATE TABLE IF NOT EXISTS message_reactions (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  user_name TEXT NOT NULL DEFAULT '',
  emoji TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(message_id, user_id, emoji)
);
CREATE TABLE IF NOT EXISTS chat_prefs (
  user_id TEXT NOT NULL REFERENCES users(id),
  room_key TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  muted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(user_id, room_key)
);
CREATE TABLE IF NOT EXISTS chat_reads (
  user_id TEXT NOT NULL REFERENCES users(id),
  room_key TEXT NOT NULL,
  last_read_id INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(user_id, room_key)
);
CREATE TABLE IF NOT EXISTS customer_profiles (
  customer_name TEXT PRIMARY KEY,
  inn TEXT NOT NULL DEFAULT '', segment TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','prospect','sleeping','lost')),
  manager_id TEXT REFERENCES users(id),
  contract_no TEXT NOT NULL DEFAULT '', contract_until TEXT,
  payment_days INTEGER, conditions TEXT NOT NULL DEFAULT '',
  next_contact_at TEXT, tags TEXT NOT NULL DEFAULT '',
  updated_by TEXT REFERENCES users(id), updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS customer_contacts (
  id TEXT PRIMARY KEY, customer_name TEXT NOT NULL,
  full_name TEXT NOT NULL, position TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '',
  birthday TEXT, note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_customer_contacts_name ON customer_contacts(customer_name);
CREATE TABLE IF NOT EXISTS customer_notes (
  id TEXT PRIMARY KEY, customer_name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'note' CHECK(kind IN ('note','call','meeting','email','congrats','claim')),
  text TEXT NOT NULL, author_id TEXT REFERENCES users(id), author_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_customer_notes_name ON customer_notes(customer_name, created_at);
CREATE TABLE IF NOT EXISTS trip_stops (
  id TEXT PRIMARY KEY, trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'D' CHECK(kind IN ('P','D')),
  point TEXT NOT NULL DEFAULT '',
  planned_arrival TEXT, planned_departure TEXT,
  actual_arrival TEXT, actual_departure TEXT,
  work_started_at TEXT, work_finished_at TEXT,
  distance_km REAL NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '',
  updated_by TEXT REFERENCES users(id), updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_trip_stops_trip ON trip_stops(trip_id,seq);
CREATE TABLE IF NOT EXISTS demurrage_claims (
  id TEXT PRIMARY KEY, trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  stop_kind TEXT NOT NULL CHECK(stop_kind IN ('load','unload')),
  customer_name TEXT NOT NULL DEFAULT '', order_no TEXT NOT NULL DEFAULT '',
  vehicle_plate TEXT NOT NULL DEFAULT '', driver_name TEXT NOT NULL DEFAULT '',
  point TEXT NOT NULL DEFAULT '',
  plan_at TEXT NOT NULL, arrived_at TEXT NOT NULL, finished_at TEXT,
  idle_hours REAL NOT NULL DEFAULT 0, paid_hours REAL NOT NULL DEFAULT 0,
  rate REAL NOT NULL DEFAULT 0, amount REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','billed','cancelled')),
  created_day TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(trip_id, stop_kind)
);
CREATE TABLE IF NOT EXISTS route_spots (
  id TEXT PRIMARY KEY, route_id TEXT NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL DEFAULT 0,
  from_zone_id TEXT REFERENCES zones(id), to_zone_id TEXT REFERENCES zones(id),
  from_label TEXT NOT NULL DEFAULT '', to_label TEXT NOT NULL DEFAULT '',
  planned_load TEXT, planned_unload TEXT,
  expected_rate REAL NOT NULL DEFAULT 0, expected_km REAL NOT NULL DEFAULT 0,
  candidates TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','requested','closed')),
  order_id TEXT REFERENCES orders(id),
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS vehicle_holds (
  vehicle_id TEXT PRIMARY KEY REFERENCES vehicles(id) ON DELETE CASCADE,
  until TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
  held_by TEXT REFERENCES users(id), held_by_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- Объявления на общий экран (табло): админ выводит сообщение поверх
-- дашборда — планёрка, сбой 1С, аврал. Живёт до срока (ends_at) или до
-- снятия (removed_at), после чего перестаёт отдаваться клиенту.
-- Ночные черновики назначений: с 20:00 до 08:00 логистов нет, заявки
-- копятся (медиана вечерних — 17 часов против дневных 2–3). Ночью система
-- сама подбирает каждой заявке лучшую машину; утром логист подтверждает в
-- один клик или выбирает другую. Итог хранится ради метрики качества:
-- accepted / overridden показывают, можно ли подбору доверять больше.
CREATE TABLE IF NOT EXISTS assign_drafts (
  order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
  empty_km REAL,
  reason TEXT NOT NULL DEFAULT '',
  computed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  outcome TEXT CHECK(outcome IN ('accepted','overridden')),
  resolved_at TEXT
);
-- План парка: каждой машине назначается типовой круг (шаблон К1–К8 из
-- rounds.js) — по нему «🚛 План парка» раскатывает прогноз занятости на
-- месяц вперёд и показывает свободный ресурс под новых клиентов.
CREATE TABLE IF NOT EXISTS vehicle_round_plans (
  vehicle_id TEXT PRIMARY KEY REFERENCES vehicles(id) ON DELETE CASCADE,
  round_key TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  updated_by TEXT REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- Журнал перецепок: прицеп в момент времени закреплён ровно за одним
-- тягачом (vehicles.trailer_plate — источник правды), а перестановки
-- фиксируются здесь — история для экономики и разборов. to_vehicle_id NULL
-- означает «отцеплен, стоит без тягача».
CREATE TABLE IF NOT EXISTS trailer_moves (
  id TEXT PRIMARY KEY,
  trailer_plate TEXT NOT NULL,
  from_vehicle_id TEXT REFERENCES vehicles(id),
  to_vehicle_id TEXT REFERENCES vehicles(id),
  note TEXT NOT NULL DEFAULT '',
  moved_by TEXT REFERENCES users(id),
  moved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS board_notes (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL, subtext TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'info' CHECK(kind IN ('info','warn','urgent')),
  starts_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ends_at TEXT,
  created_by TEXT REFERENCES users(id), created_by_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  removed_at TEXT, removed_by_name TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS delivery_slots (
  id TEXT PRIMARY KEY, customer_name TEXT NOT NULL,
  from_zone_id TEXT NOT NULL REFERENCES zones(id),
  to_zone_id TEXT NOT NULL REFERENCES zones(id),
  weekday INTEGER NOT NULL CHECK(weekday BETWEEN 0 AND 6),
  per_day REAL NOT NULL DEFAULT 1,
  rate REAL NOT NULL DEFAULT 0,
  transit_hours REAL NOT NULL DEFAULT 24,
  updated_by TEXT REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(customer_name, from_zone_id, to_zone_id, weekday)
);
CREATE TABLE IF NOT EXISTS staff_shifts (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('day','night','vacation','sick')),
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id, day, kind)
);
CREATE TABLE IF NOT EXISTS reconciliation_snapshots (
  id TEXT PRIMARY KEY, month TEXT NOT NULL, file_name TEXT NOT NULL DEFAULT '',
  summary_json TEXT NOT NULL,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS revenue_plans (
  period_start TEXT PRIMARY KEY, target_net REAL NOT NULL DEFAULT 0,
  updated_by TEXT REFERENCES users(id), updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS period_snapshots (
  id TEXT PRIMARY KEY, period_start TEXT NOT NULL UNIQUE, period_end TEXT NOT NULL,
  label TEXT NOT NULL, metrics_json TEXT NOT NULL, closed_by TEXT REFERENCES users(id),
  closed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS integration_connectors (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, base_url TEXT NOT NULL DEFAULT '',
  token_cipher TEXT, enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  config_json TEXT NOT NULL DEFAULT '{}', last_success_at TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS user_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  theme TEXT NOT NULL DEFAULT 'light' CHECK(theme IN ('light','dark','system')),
  preferences_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS integration_config (
  id INTEGER PRIMARY KEY CHECK(id=1), base_url TEXT NOT NULL DEFAULT '', username TEXT NOT NULL DEFAULT '',
  password_cipher TEXT, enabled INTEGER NOT NULL DEFAULT 0, pull_interval_min INTEGER NOT NULL DEFAULT 30,
  write_enabled INTEGER NOT NULL DEFAULT 0, write_policy TEXT NOT NULL DEFAULT 'manual'
    CHECK(write_policy IN ('manual','automatic')), verify_tls INTEGER NOT NULL DEFAULT 1,
  last_success_at TEXT, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS integration_mappings (
  entity TEXT PRIMARY KEY, entity_set TEXT NOT NULL, direction TEXT NOT NULL DEFAULT 'pull',
  field_map_json TEXT NOT NULL, filter_query TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS sync_cursors (
  entity TEXT PRIMARY KEY, cursor_value TEXT, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS sync_jobs (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL,
  finished_at TEXT, pulled INTEGER NOT NULL DEFAULT 0, pushed INTEGER NOT NULL DEFAULT 0,
  error_text TEXT, details_json TEXT NOT NULL DEFAULT '{}'
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_running_sync_job
  ON sync_jobs((1)) WHERE status='running';
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY, entity TEXT NOT NULL, entity_id TEXT NOT NULL, operation TEXT NOT NULL,
  payload_json TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending_approval'
    CHECK(status IN ('pending_approval','approved','processing','sent','failed','cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, last_error TEXT,
  approved_by TEXT REFERENCES users(id), approved_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), action TEXT NOT NULL,
  entity TEXT NOT NULL, entity_id TEXT, details_json TEXT NOT NULL DEFAULT '{}',
  ip TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT OR IGNORE INTO integration_config(id) VALUES(1);
INSERT OR IGNORE INTO integration_connectors(id,name) VALUES('telematics','Телематика / мониторинг');
`;

const asJson = value => JSON.stringify(value);

export function openDatabase(databasePath, admin, options = {}) {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  db.exec(plSchema);
  migrateColumns(db);
  seed(db, admin, options);
  // После сида: миграция читает settings.calculation (на свежей базе
  // настройки появляются только в seed).
  migrateGibdd(db);
  migrateFleet(db);
  migrateBitrix(db);
  migrateToirImport(db);
  migrateWeightFrames(db);
  migrateParkingZones(db);
  seedDrivers(db);
  seedAddresses(db);
  backfillEmptyKm(db);
  return db;
}

// Водители как сущность: однократный перенос имён из карточек ТС
// в справочник drivers с закреплением за сцепкой. Выполняется после сида
// (на свежей БД парк уже заполнен). Дальше правки идут через справочник,
// vehicles.driver_name синхронизируется как витрина.
function seedDrivers(db) {
  if (db.prepare(`SELECT 1 FROM app_meta WHERE key='drivers_seeded_v1'`).get()) return;
  const rows = db.prepare(`SELECT id,driver_name FROM vehicles
    WHERE driver_name IS NOT NULL AND TRIM(driver_name)<>''`).all();
  const seen = new Set();
  const insert = db.prepare(`INSERT INTO drivers(id,full_name,vehicle_id) VALUES(?,?,?)`);
  for (const row of rows) {
    const name = row.driver_name.trim();
    // Один водитель может значиться на нескольких сцепках — закрепляем за первой.
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    insert.run(randomUUID(), name, row.id);
  }
  db.prepare(`INSERT OR IGNORE INTO app_meta(key,value) VALUES('drivers_seeded_v1','1')`).run();
}

function migrateColumns(db) {
  const ensure = (table, column, definition) => {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some(item => item.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  };
  ensure('zones', 'latitude', 'REAL');
  ensure('zones', 'longitude', 'REAL');
  // Причина замены рекомендованного подбором ТС: заполняется логистом при
  // назначении другого ТС — без неё сервер назначение не принимает.
  ensure('assign_drafts', 'override_reason', 'TEXT');
  // Отметка попытки автогеокодинга адреса: неудачные не долбятся каждый
  // тик сторожа — повтор не раньше чем через неделю.
  ensure('addresses', 'geocode_try_at', 'TEXT');
  // Telegram-уведомления: chat_id привязанного мессенджера и режим
  // (critical — только аварии, all — все уведомления роли и личные).
  ensure('users', 'telegram_chat_id', 'TEXT');
  ensure('users', 'telegram_mode', 'TEXT');
  // Бот водителей: чат водителя (привязка по номеру телефона через
  // «поделиться контактом»).
  ensure('drivers', 'telegram_chat_id', 'TEXT');
  // Жизненный цикл парка: дата вывода из эксплуатации (продажа/списание).
  // Ставится вместе со статусом «Выведен» (можно задним числом), при
  // возврате в работу очищается; график читает её мостом достройки.
  ensure('vehicles', 'in_since', 'TEXT');
  ensure('vehicles', 'out_since', 'TEXT');
  ensure('vehicles', 'sold_on', 'TEXT');
  ensure('vehicles', 'sold_from_status', 'TEXT');
  // Модели техники (заказ руководителя 05.11): модель тягача — на сцепке;
  // модель прицепа — ниже, после создания справочника прицепов.
  ensure('vehicles', 'model', 'TEXT');
  // Прогноз водителя: «буду на выгрузке к…» из бота — показывается в
  // контроле и двигает расчёт следующего события.
  ensure('trip_stops', 'driver_eta', 'TEXT');
  // Кто поставил факт точки автоматически: 'gps' или 'chain' (05.10).
  ensure('trip_stops', 'auto_source', 'TEXT');
  // Мониторинг Pilot-GPS: сопоставление сцепки с трекером и последняя
  // известная позиция (история — следующим этапом, чтобы БД не пухла).
  db.exec(`CREATE TABLE IF NOT EXISTS vehicle_trackers (
    vehicle_id TEXT PRIMARY KEY REFERENCES vehicles(id) ON DELETE CASCADE,
    imei TEXT NOT NULL, agent_id INTEGER, pilot_number TEXT NOT NULL DEFAULT '',
    matched_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  db.exec(`CREATE TABLE IF NOT EXISTS vehicle_positions (
    vehicle_id TEXT PRIMARY KEY REFERENCES vehicles(id) ON DELETE CASCADE,
    latitude REAL, longitude REAL, speed REAL, direction REAL,
    fixed_at TEXT, received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  // Трекер прицепа сцепки (двери, температуры) и сырые датчики обоих.
  ensure('vehicle_trackers', 'trailer_imei', 'TEXT');
  ensure('vehicle_trackers', 'trailer_agent_id', 'INTEGER');
  ensure('vehicle_trackers', 'trailer_number', 'TEXT');
  ensure('vehicle_positions', 'sensors_json', 'TEXT');
  ensure('vehicle_positions', 'trailer_sensors_json', 'TEXT');
  // Прицепы — самостоятельные объекты мониторинга: свой трекер, своя
  // позиция (видно отцепленные и свободные), датчики температур/дверей.
  // Дневные пробеги из GPS: сырьё отчёта «Скорости парка» (техническая
  // скорость = км/часы движения). Наполняет ночной сборщик из Пилота.
  db.exec(`CREATE TABLE IF NOT EXISTS vehicle_daily_runs (
    vehicle_id TEXT NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    km REAL NOT NULL DEFAULT 0,
    move_hours REAL NOT NULL DEFAULT 0,
    max_speed REAL,
    PRIMARY KEY (vehicle_id, day))`);
  // Фактические плечи: медианный пробег чистых рейсов по паре адресов —
  // самообучающийся справочник для плановых километров (точнее формулы).
  db.exec(`CREATE TABLE IF NOT EXISTS leg_fact_km (
    key TEXT PRIMARY KEY,
    samples INTEGER NOT NULL,
    median_km REAL NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  // Самообучающийся транзит: у плеча, кроме км, копится медиана ЧИСТОЙ
  // дороги (вывод на линию → прибытие на выгрузку) — план-даты рейса
  // считаются из факта, формула остаётся фолбэком для новых плеч.
  ensure('leg_fact_km', 'median_hours', 'REAL');
  ensure('leg_fact_km', 'hour_samples', 'INTEGER NOT NULL DEFAULT 0');
  // Фактические «ворота» погрузки/выгрузки: медиана часов на точке по
  // адресу (точно) и по клиенту (фолбэк). Ключи: addr-load:<id>,
  // addr-unload:<id>, cust-load:<имя>, cust-unload:<имя>.
  // Журнал GPS-подсказок «похоже, прибыл»: по нему меряется точность
  // сторожа (доля подсказок, подтверждённых отметкой) — метрика доверия.
  db.exec(`CREATE TABLE IF NOT EXISTS gps_hint_log (
    id TEXT PRIMARY KEY,
    trip_id TEXT NOT NULL,
    stop_id TEXT,
    kind TEXT NOT NULL DEFAULT 'arrival',
    sent_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  db.exec(`CREATE TABLE IF NOT EXISTS gate_facts (
    key TEXT PRIMARY KEY,
    samples INTEGER NOT NULL,
    median_hours REAL NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  // Пробег с одометра CAN-шины (методика руководителя 08.09): точнее GPS;
  // GPS-км остаются в km — пригодятся для отклонений от маршрута.
  ensure('vehicle_daily_runs', 'can_km', 'REAL');
  migratePilotDays(db);
  // Журнал показаний одометра (конструкция руководителя 20.10): снимок
  // CAN-одометра на 00:00 МСК каждого дня; отчёт пробегов за период —
  // РАЗНОСТЬ снимков на границах (стабильно и мгновенно, без живого
  // опроса Пилота при формировании). day — дата МСК.
  db.exec(`CREATE TABLE IF NOT EXISTS vehicle_odometers (
    vehicle_id TEXT NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    odo_km REAL NOT NULL,
    PRIMARY KEY (vehicle_id, day))`);
  db.exec(`CREATE TABLE IF NOT EXISTS trailer_positions (
    imei TEXT PRIMARY KEY,
    number TEXT NOT NULL DEFAULT '',
    vehicle_id TEXT REFERENCES vehicles(id) ON DELETE SET NULL,
    latitude REAL, longitude REAL, speed REAL,
    fixed_at TEXT, sensors_json TEXT,
    received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  ensure('customers', 'trips_per_month', 'REAL NOT NULL DEFAULT 0');
  ensure('orders', 'temperature_mode', "TEXT NOT NULL DEFAULT ''");
  ensure('orders', 'body_type', "TEXT NOT NULL DEFAULT ''");
  ensure('orders', 'stage', 'INTEGER NOT NULL DEFAULT 0');
  ensure('orders', 'assigned_vehicle_id', 'TEXT REFERENCES vehicles(id)');
  ensure('orders', 'trip_id', 'TEXT REFERENCES trips(id)');
  // Авто-факты по GPS (05.10): «GPS уехал от выгрузки» — диспетчера зовут
  // один раз, отметка-дедуп здесь.
  ensure('trips', 'gps_left_alert_at', 'TEXT');
  ensure('trips', 'temperature_mode', "TEXT NOT NULL DEFAULT ''");
  ensure('trips', 'body_type', "TEXT NOT NULL DEFAULT ''");
  ensure('trips', 'actual_distance_km', 'REAL');
  ensure('trips', 'unloaded_at', 'TEXT');
  ensure('trips', 'source_system', "TEXT NOT NULL DEFAULT 'planner'");
  // Пункты погрузки/выгрузки: маршрут показывается «из пункта в пункт»
  // (Пенза → Видное), геозоны остаются каркасом ставок, экономики и карты.
  ensure('orders', 'from_point', "TEXT NOT NULL DEFAULT ''");
  ensure('orders', 'to_point', "TEXT NOT NULL DEFAULT ''");
  ensure('trips', 'from_point', "TEXT NOT NULL DEFAULT ''");
  ensure('trips', 'to_point', "TEXT NOT NULL DEFAULT ''");
  // Жизненный цикл заявки: причина отклонения либо возврата из плана и момент возврата.
  // Отклонённая заявка = status 'cancelled' с заполненной причиной; вернувшаяся из плана —
  // снова 'new', но с непустым returned_at, чтобы продажи видели историю.
  ensure('orders', 'rejection_reason', 'TEXT');
  ensure('orders', 'returned_at', 'TEXT');
  // Конвейер: момент входа в текущую стадию (видно, сколько заявка ждёт действия)
  // и подтверждение продажами — для реестра в отчёте руководителя.
  ensure('orders', 'stage_changed_at', 'TEXT');
  ensure('orders', 'confirmed_at', 'TEXT');
  // Шаги диспетчеризации рейса: подтверждение назначения логистом, затем
  // чек-лист диспетчера — заказ внесён в учётную систему (1С ведётся отдельно),
  // задание водителю отправлено, рейс на контроле на линии.
  // Мягкое удаление отклонённой заявки: уходит из оперативных списков,
  // но остаётся в БД для аналитики (реестр отклонённых в отчёте).
  ensure('orders', 'deleted_at', 'TEXT');
  // Комментарий сотрудника к потребности: уточнения по рейсу (адрес, контакт,
  // особенности погрузки) — едет по конвейеру от продаж до диспетчера.
  ensure('orders', 'comment', "TEXT NOT NULL DEFAULT ''");
  // Экономика по заказам: ID заказа клиента (сцепка с фактом выполнения)
  // и перевозка за наличные — наличная ставка уже без НДС.
  // Оба поля наследуются рейсом при назначении ТС.
  ensure('orders', 'order_no', "TEXT NOT NULL DEFAULT ''");
  ensure('orders', 'cash', 'INTEGER NOT NULL DEFAULT 0');
  // Адреса погрузки/выгрузки из справочника и плановый километраж по ним.
  ensure('addresses', 'region', "TEXT NOT NULL DEFAULT ''");
  ensure('orders', 'from_address_id', 'TEXT REFERENCES addresses(id)');
  ensure('orders', 'to_address_id', 'TEXT REFERENCES addresses(id)');
  ensure('orders', 'planned_km', 'REAL');
  // Промежуточные пункты маршрута: [{point, kind: 'P'|'D', addressId}] —
  // мультистоп заявки; при назначении становятся стоянками рейса.
  ensure('orders', 'via_json', "TEXT NOT NULL DEFAULT '[]'");
  ensure('trips', 'order_no', "TEXT NOT NULL DEFAULT ''");
  ensure('trips', 'cash', 'INTEGER NOT NULL DEFAULT 0');
  // Порожний подгон к погрузке этого рейса (учёт следующего рейса) и
  // ремонтный пробег: место ремонта у диспозиции + км до сервиса.
  ensure('trips', 'empty_km', 'REAL');
  ensure('vehicle_dispositions', 'address_id', 'TEXT REFERENCES addresses(id)');
  ensure('vehicle_dispositions', 'repair_km', 'REAL');
  // Ремзона: одометр борта (CAN) на момент заезда — основа счётчика ТО.
  ensure('vehicle_dispositions', 'odometer_km', 'REAL');
  // Номер заявки присваивает система: сквозной счётчик в app_meta (с 1001).
  // Заявки без номера нумеруются по времени создания при каждом старте —
  // идемпотентно подхватываются и старые, и созданные обходными путями.
  {
    let sequence = Number(db.prepare(
      `SELECT value FROM app_meta WHERE key='order_no_seq'`).get()?.value || 1000);
    const blank = db.prepare(`SELECT id FROM orders WHERE order_no=''
      ORDER BY datetime(created_at), rowid`).all();
    const stamp = db.prepare('UPDATE orders SET order_no=? WHERE id=?');
    for (const row of blank) stamp.run(String(++sequence), row.id);
    db.prepare(`INSERT INTO app_meta(key,value) VALUES('order_no_seq',?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(sequence));
  }
  // Кузова пополнены реальными типами парка: Тушевоз, Допельшток, Паллет 33/41.
  // Идемпотентно дополняем существующие настройки, не трогая правки админа.
  // Классификатор отказов пополнен реальными причинами переназначений:
  // «Прочее» съедало 59 случаев за две недели, потому что честных вариантов
  // (машина не выгрузилась в слот, водитель опаздывает, перенос, дубль)
  // в списке не было. Дополняем идемпотентно, правки админа не трогаем.
  {
    const row = db.prepare(`SELECT value_json FROM settings WHERE key='rejectionReasons'`).get();
    if (row) {
      const reasons = JSON.parse(row.value_json);
      const extra = ['ТС не выгружено в слот (прошлый рейс)', 'Опоздание водителя',
        'Перенос по дате', 'Дубль заявки', 'Замена ТС'];
      const missing = extra.filter(reason => !reasons.includes(reason));
      if (missing.length) {
        const index = Math.max(0, reasons.indexOf('Прочее'));
        reasons.splice(index, 0, ...missing);
        db.prepare(`UPDATE settings SET value_json=? WHERE key='rejectionReasons'`)
          .run(JSON.stringify(reasons));
      }
    }
  }
  const orderOptionsRow = db.prepare(`SELECT value_json FROM settings WHERE key='orderOptions'`).get();
  if (orderOptionsRow) {
    const orderOptions = JSON.parse(orderOptionsRow.value_json);
    const requiredBodies = ['Тушевоз', 'Допельшток', 'Паллет 33', 'Паллет 41'];
    const bodies = orderOptions.bodyTypes || [];
    const missing = requiredBodies.filter(body => !bodies.includes(body));
    if (missing.length) {
      orderOptions.bodyTypes = [...bodies, ...missing];
      db.prepare(`UPDATE settings SET value_json=? WHERE key='orderOptions'`)
        .run(JSON.stringify(orderOptions));
    }
  }
  // Нормативы транзитного времени: 50 км/ч, 2 ч на грузовую операцию,
  // коэффициент 1,5 (включает отдых водителя — после рейса сцепка готова).
  // Идемпотентно дополняем существующие настройки, не трогая правки админа.
  const calculationRow = db.prepare(`SELECT value_json FROM settings WHERE key='calculation'`).get();
  if (calculationRow) {
    const calculation = JSON.parse(calculationRow.value_json);
    if (calculation.techSpeedKmh == null) {
      calculation.techSpeedKmh = 50;
      calculation.handlingHoursPerOperation = 2;
      calculation.transitFactor = 1.5;
      db.prepare(`UPDATE settings SET value_json=? WHERE key='calculation'`)
        .run(JSON.stringify(calculation));
    }
    // Запас надёжности обещаний, % (этап 2 проекта «Скорости», 22.09):
    // рычаг руководителя поверх живого транзита; ноль — осознанное
    // «без запаса», дефолт подставляется только вместо пустоты.
    if (calculation.transitReservePct == null) {
      calculation.transitReservePct = 10;
      db.prepare(`UPDATE settings SET value_json=? WHERE key='calculation'`)
        .run(JSON.stringify(calculation));
    }
    // Цель по воротам выгрузки, ч (этап 3, решение руководителя 22.09):
    // диагностика «дорогих ворот»; превышение у договорных клиентов —
    // претензия, у остальных — задание продажам.
    if (calculation.gateTargetHours == null) {
      calculation.gateTargetHours = 6;
      db.prepare(`UPDATE settings SET value_json=? WHERE key='calculation'`)
        .run(JSON.stringify(calculation));
    }
    // Цель стыковки (разбор 23.09): доля рейсов, у которых следующий
    // назначен ДО выгрузки (такой стык 8 ч против 27,6 у «после»).
    if (calculation.nextAssignTargetPct == null) {
      calculation.nextAssignTargetPct = 85;
      db.prepare(`UPDATE settings SET value_json=? WHERE key='calculation'`)
        .run(JSON.stringify(calculation));
    }
    // Целевой стык между рейсами, ч (рычаг руководителя, 24.09): от него
    // живут дедлайны поиска груза, сигналы и дрейф в сводках. 8 ч — стык
    // лучших пар из разбора 23.09.
    if (calculation.targetGapHours == null) {
      calculation.targetGapHours = 8;
      db.prepare(`UPDATE settings SET value_json=? WHERE key='calculation'`)
        .run(JSON.stringify(calculation));
    }
  }
  // Нормативы простоя под погрузкой/выгрузкой: бесплатный порог 8 ч от
  // планового времени операции, сверх — счёт клиенту по тарифу за начатый час.
  const demurrageRow = db.prepare(`SELECT value_json FROM settings WHERE key='calculation'`).get();
  if (demurrageRow) {
    const calculation = JSON.parse(demurrageRow.value_json);
    if (calculation.demurrageFreeHours == null) {
      calculation.demurrageFreeHours = 8;
      calculation.demurrageRatePerHour = 1000;
      db.prepare(`UPDATE settings SET value_json=? WHERE key='calculation'`)
        .run(JSON.stringify(calculation));
    }
  }
  // Перепланирование по новой формуле транзита: у рейсов в статусе «план»
  // (не начатых) конец пересчитывается — (км/50 + 2×3ч) × 1,5 от начала,
  // но не раньше окна заказа клиента. Стоянки без фактов пересоберутся
  // по новым временам сами (ensureTripStops). Однократно.
  if (!db.prepare(`SELECT 1 FROM app_meta WHERE key='transit_replan_v1'`).get()) {
    const calcRow = db.prepare(`SELECT value_json FROM settings WHERE key='calculation'`).get();
    const calc = calcRow ? JSON.parse(calcRow.value_json) : {};
    const speed = Number(calc.techSpeedKmh || 50);
    const perOperation = Number(calc.handlingHoursPerOperation || 3);
    const factor = Number(calc.transitFactor || 1.5);
    const plans = db.prepare(`SELECT t.id,t.starts_at,t.distance_km,o.window_to
      FROM trips t LEFT JOIN orders o ON o.trip_id=t.id WHERE t.status='plan'`).all();
    const update = db.prepare(`UPDATE trips SET ends_at=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`);
    const clearStops = db.prepare(`DELETE FROM trip_stops WHERE trip_id=?
      AND actual_arrival IS NULL AND actual_departure IS NULL
      AND work_started_at IS NULL AND work_finished_at IS NULL`);
    for (const trip of plans) {
      const transitMs = (Number(trip.distance_km || 0) / speed + 2 * perOperation) * factor * 3_600_000;
      const endMs = Math.max(Date.parse(trip.starts_at) + transitMs,
        trip.window_to ? Date.parse(trip.window_to) : 0);
      if (!Number.isFinite(endMs)) continue;
      update.run(new Date(endMs).toISOString(), trip.id);
      clearStops.run(trip.id);
    }
    db.prepare(`INSERT OR IGNORE INTO app_meta(key,value) VALUES('transit_replan_v1','1')`).run();
  }
  // Норматив грузовой операции снижен с 3 до 2 часов (решение руководителя,
  // 07.08.2026): обновляем сохранённую настройку, если админ её не менял,
  // и перепланируем не начатые рейсы по новой формуле — с учётом
  // промежуточных пунктов заявки (операции = 2 + заезды) и окна клиента.
  if (!db.prepare(`SELECT 1 FROM app_meta WHERE key='transit_replan_v2'`).get()) {
    const calcRow = db.prepare(`SELECT value_json FROM settings WHERE key='calculation'`).get();
    const calc = calcRow ? JSON.parse(calcRow.value_json) : {};
    if (Number(calc.handlingHoursPerOperation) === 3) {
      calc.handlingHoursPerOperation = 2;
      db.prepare(`UPDATE settings SET value_json=? WHERE key='calculation'`)
        .run(JSON.stringify(calc));
    }
    const speed = Number(calc.techSpeedKmh || 50);
    const perOperation = Number(calc.handlingHoursPerOperation || 2);
    const factor = Number(calc.transitFactor || 1.5);
    const plans = db.prepare(`SELECT t.id,t.starts_at,t.distance_km,o.window_to,o.via_json
      FROM trips t LEFT JOIN orders o ON o.trip_id=t.id WHERE t.status='plan'`).all();
    const update = db.prepare(`UPDATE trips SET ends_at=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`);
    const clearStops = db.prepare(`DELETE FROM trip_stops WHERE trip_id=?
      AND actual_arrival IS NULL AND actual_departure IS NULL
      AND work_started_at IS NULL AND work_finished_at IS NULL`);
    for (const trip of plans) {
      let viaCount = 0;
      try { viaCount = (JSON.parse(trip.via_json || '[]') || []).length; } catch { viaCount = 0; }
      const operations = 2 + viaCount;
      const transitMs = (Number(trip.distance_km || 0) / speed + operations * perOperation)
        * factor * 3_600_000;
      const endMs = Math.max(Date.parse(trip.starts_at) + transitMs,
        trip.window_to ? Date.parse(trip.window_to) : 0);
      if (!Number.isFinite(endMs)) continue;
      update.run(new Date(endMs).toISOString(), trip.id);
      clearStops.run(trip.id);
    }
    db.prepare(`INSERT OR IGNORE INTO app_meta(key,value) VALUES('transit_replan_v2','1')`).run();
  }
  // Донесённым из 1С рейсам — выгрузка = дате выполнения (решение
  // руководителя 25.09): у 1846 закрытых импортированных рейсов
  // (июнь–август) unloaded_at пуст — канон по выгрузкам терял август
  // на 18,4 млн против плитки. Только 1С (external_id), только с
  // прошедшим концом; живые рейсы планера не трогаем. Однократно.
  if (!db.prepare(`SELECT 1 FROM app_meta WHERE key='unloaded_backfill_1c_v1'`).get()) {
    const done = db.prepare(`UPDATE trips SET unloaded_at = ends_at
      WHERE status IN ('unloaded','done','paid') AND unloaded_at IS NULL
        AND external_id IS NOT NULL AND datetime(ends_at) < datetime('now')`).run().changes;
    if (done) console.log(`Бэкфилл выгрузок 1С: проставлено ${done} рейсам (unloaded_at = ends_at)`);
    db.prepare(`INSERT OR IGNORE INTO app_meta(key,value) VALUES('unloaded_backfill_1c_v1','1')`).run();
  }
  // Отметки «отработано» в заданиях живут неделю после своей даты — дальше мусор.
  db.prepare(`DELETE FROM task_marks WHERE day < date('now','-7 day')`).run();
  // Вид 'dispatcher' добавлен позже: CHECK старой таблицы его не пускает —
  // пересоздаём с переносом отметок.
  const marksSql = db.prepare(`SELECT sql FROM sqlite_master WHERE name='task_marks'`).get()?.sql || '';
  if (!marksSql.includes('dispatcher')) {
    db.exec(`BEGIN;
      ALTER TABLE task_marks RENAME TO task_marks_old;
      CREATE TABLE task_marks (
        kind TEXT NOT NULL CHECK(kind IN ('sales','logist','dispatcher')),
        day TEXT NOT NULL, item_key TEXT NOT NULL,
        done_by TEXT NOT NULL DEFAULT '', done_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(kind, day, item_key)
      );
      INSERT INTO task_marks SELECT * FROM task_marks_old;
      DROP TABLE task_marks_old;
      COMMIT;`);
  }
  // Инвариант реестра отклонённых: у каждой отклонённой заявки есть причина.
  // Новые пути отклонения требуют её обязательно (сервер вернёт 422);
  // записи, созданные до этого правила, получают явную пометку.
  db.exec(`UPDATE orders SET rejection_reason='Причина не указана'
    WHERE status='cancelled' AND (rejection_reason IS NULL OR rejection_reason='')`);
  ensure('task_marks', 'note', "TEXT NOT NULL DEFAULT ''");
  ensure('orders', 'route_id', 'TEXT');
  ensure('orders', 'route_seq', 'INTEGER');
  ensure('trips', 'logist_confirmed_at', 'TEXT');
  ensure('trips', 'entered_1c_at', 'TEXT');
  ensure('trips', 'driver_notified_at', 'TEXT');
  ensure('trips', 'on_line_at', 'TEXT');
  // Отметка «планирование уведомлено об опоздании» — чтобы диспетчер видел,
  // что клиенту уже сообщили о переносе прибытия.
  ensure('trips', 'delay_notified_at', 'TEXT');
  // Отметка последнего авто-уведомления ресурснику по сцепке (без водителя /
  // без заказа 3+ дня) — не чаще раза в сутки.
  ensure('vehicles', 'resource_alert_at', 'TEXT');
  // Факт прибытия под выгрузку (отмечает диспетчер): до него затянувшийся
  // рейс — «опоздание в пути», после — отсчёт выгрузки и простоя.
  ensure('trips', 'arrived_at', 'TEXT');
  ensure('trips', 'docs_checked_at', 'TEXT');
  // Вахтовый график водителя: N дней работы / M отдыха от даты начала
  // рабочего периода; пусто — без вахты (считается рабочим всегда).
  ensure('drivers', 'shift_on', 'INTEGER');
  ensure('drivers', 'shift_off', 'INTEGER');
  ensure('drivers', 'shift_anchor', 'TEXT');
  // Должность сотрудника для отчётности (план/факт): не влияет на права —
  // только на то, какие нормативы применяются в «Показателях сотрудников».
  ensure('users', 'job_role', "TEXT NOT NULL DEFAULT ''");
  // Руководитель службы и т.п.: из автораспределения диспетчерской исключён.
  ensure('users', 'dispatch_exempt', 'INTEGER NOT NULL DEFAULT 0');
  // Роль в эскалациях доски — ЯВНАЯ настройка карточки сотрудника
  // (перевод с текста должности, заказ руководителя 21.10):
  // '' — не участвует, 'senior' — старший смены, 'head' — руководитель
  // диспетчерской службы. Разовая миграция ниже переносит текущие
  // должности; дальше текст должности на эскалации не влияет.
  ensure('users', 'esc_role', "TEXT NOT NULL DEFAULT ''");
  ensure('users', 'deleted_at', 'TEXT');
  ensure('users', 'guest', 'INTEGER NOT NULL DEFAULT 0');
  if (!db.prepare(`SELECT 1 FROM app_meta WHERE key='esc_role_seeded'`).get()) {
    for (const u of db.prepare(`SELECT id, job_role FROM users
        WHERE COALESCE(esc_role,'')='' AND deleted_at IS NULL`).all()) {
      const job = String(u.job_role || '').toLowerCase();
      const role = job.includes('руковод') && job.includes('диспетчер') ? 'head'
        : job.includes('старш') ? 'senior' : '';
      if (role) db.prepare(`UPDATE users SET esc_role=? WHERE id=?`).run(role, u.id);
    }
    db.prepare(`INSERT OR IGNORE INTO app_meta(key,value) VALUES('esc_role_seeded','1')`).run();
  }
  // Телефон сотрудника: по нему определяется входящий звонок и по нему же
  // водителю дают контакт механика, диспетчера смены, начальника колонны.
  ensure('users', 'phone', "TEXT NOT NULL DEFAULT ''");
  // Рабочий телефон ТЕКУЩЕЙ смены (добавочный или дежурная трубка):
  // вводится при входе в планер и определяет, у кого всплывает карточка
  // входящего звонка. Дежурный номер переезжает между сотрудниками —
  // при входе нового владельца у прежнего снимается (решение 07.10).
  ensure('users', 'work_phone', "TEXT NOT NULL DEFAULT ''");
  // Справочник сотрудников (вкладка «Сотрудники», решение 07.10):
  // кадровые даты и постоянный добавочный АТС — в отличие от
  // work_phone, который живёт одну смену.
  ensure('users', 'hired_at', 'TEXT');
  ensure('users', 'fired_at', 'TEXT');
  ensure('users', 'ext_phone', "TEXT NOT NULL DEFAULT ''");
  ensure('messages', 'recipient_id', 'TEXT');
  ensure('messages', 'chat_id', 'TEXT');
  ensure('chats', 'deleted_at', 'TEXT');
  // Мессенджер (12.11): ответ-цитата, правка и мягкое удаление сообщений;
  // external_* — фундамент моста во внешние мессенджеры (Битрикс24:
  // message id / DIALOG_ID), чтобы при интеграции не перестраивать схему.
  ensure('messages', 'reply_to_id', 'INTEGER');
  ensure('messages', 'updated_at', 'TEXT');
  ensure('messages', 'deleted_at', 'TEXT');
  ensure('messages', 'external_source', 'TEXT');
  ensure('messages', 'external_id', 'TEXT');
  // Мессенджер Э2 (12.11): вложения в сообщениях и штамп реакции —
  // по нему открытые вкладки коллег узнают о новых реакциях (since).
  ensure('messages', 'media_id', 'TEXT');
  ensure('messages', 'media_mime', 'TEXT');
  ensure('messages', 'media_name', 'TEXT');
  ensure('messages', 'reacted_at', 'TEXT');
  // Закреплённые сообщения (Э4, 12.11): полоса над лентой переписки.
  ensure('messages', 'pinned_at', 'TEXT');
  ensure('messages', 'pinned_by_name', 'TEXT');
  ensure('chats', 'external_source', 'TEXT');
  ensure('chats', 'external_id', 'TEXT');
  ensure('trips', 'sum_confirmed_at', 'TEXT');
  ensure('trips', 'sum_confirmed_by', 'TEXT');
  ensure('trips', 'next_alert_at', 'TEXT');
  ensure('orders', 'confirm_alert_at', 'TEXT');
  // Сторож SLA назначения: время последнего сигнала «ТС не назначено».
  ensure('orders', 'assign_alert_at', 'TEXT');
  // Этап «документы получены» введён 13.08.2026: рейсам, выгруженным
  // до внедрения, отметка проставляется задним числом — иначе диспетчеры
  // получили бы сотни исторических задач разом. Однократно.
  if (!db.prepare(`SELECT 1 FROM app_meta WHERE key='docs_backfill_v1'`).get()) {
    db.prepare(`UPDATE trips SET docs_checked_at=COALESCE(unloaded_at, updated_at)
      WHERE status IN ('unloaded','done','paid') AND docs_checked_at IS NULL`).run();
    db.prepare(`INSERT OR IGNORE INTO app_meta(key,value) VALUES('docs_backfill_v1','1')`).run();
  }
  // «ТС не выгружают»: момент первого алерта (продажам и логистам),
  // момент последнего ежечасного пинга диспетчерам и выставленный
  // клиенту простой (входит в выручку рейса).
  ensure('trips', 'unload_alert_at', 'TEXT');
  ensure('trips', 'unload_ping_at', 'TEXT');
  ensure('trips', 'demurrage_vat', 'REAL NOT NULL DEFAULT 0');
  // Метка «зависание в пути уже подсвечено»: сторож runHangWatch шлёт
  // сигнал по рейсу один раз (кейс Винторга: 123 ч стоянки молча).
  ensure('trips', 'hang_alert_at', 'TEXT');
  // Рейс назначен зелёным коридором автоназначения: метка для контроля
  // качества — отмена/замена такого рейса человеком сигналит руководителю.
  ensure('trips', 'auto_assigned', 'INTEGER NOT NULL DEFAULT 0');
  // Честный пробег рейса: CAN-одометр Пилота за интервал «выезд → выгрузка»
  // (собирает collectTripGpsKm). Точен в отличие от суммы календарных дней.
  ensure('trips', 'gps_km', 'REAL');
  ensure('trips', 'gps_km_tried_at', 'TEXT');
  // Постоянные кольца парка (решение руководителя 15.09): маршрут с
  // ring_key — стоячий цикл из шаблона кругов. Удалить нельзя — только
  // закрыть с причиной (close_reason), закрытие видит руководитель.
  // Урок: 30 маршрутов М-101…130 сотрудники тихо удалили за два месяца.
  ensure('routes', 'ring_key', 'TEXT');
  ensure('routes', 'close_reason', "TEXT NOT NULL DEFAULT ''");
  // Долги перед учётной системой: заказ отправлен в рейс без внесения в 1С
  // (deferred_1c_at) или после замены ТС данные в 1С требуют обновления
  // (needs_1c_update_at + пометка что изменилось); alert — антиспам сторожа.
  ensure('trips', 'deferred_1c_at', 'TEXT');
  ensure('trips', 'needs_1c_update_at', 'TEXT');
  ensure('trips', 'needs_1c_note', "TEXT NOT NULL DEFAULT ''");
  ensure('trips', 'debt_1c_alert_at', 'TEXT');
  // Данные водителя и ТС направлены грузоотправителю: без них машину не
  // пускают на погрузку (пропуск на КПП). Параллельная отметка подготовки,
  // НЕ звено чек-листа — не всем клиентам данные нужны, и жёсткий шаг
  // затягивал бы выход (урок отменённого этапа «документы получены»).
  ensure('trips', 'shipper_notified_at', 'TEXT');
  ensure('trips', 'shipper_notified_by', "TEXT NOT NULL DEFAULT ''");
  // Штамп ранней ступени сторожа стыковки (23.09): продажам за 6–24 ч
  // до выгрузки, отдельно от next_alert_at логиста (6 ч).
  ensure('trips', 'next_sales_alert_at', 'TEXT');
  // Слот плана вывоза, правленный вручную: автопересев из истории его не
  // трогает — иначе договорённости продаж перетирались бы статистикой.
  ensure('delivery_slots', 'manual', 'INTEGER NOT NULL DEFAULT 0');
  // Стойкая связь слота с карточкой клиента: имя остаётся для показа,
  // а id переживает переименование. Досветка старых строк — linkCustomerIds.
  ensure('delivery_slots', 'customer_id', 'TEXT REFERENCES customers(id)');
  // Вид плеча-спота: 'sell' — настоящий спот, задача продаж найти груз;
  // 'attach' — гарантированное плечо сетки, его закрывает логист заявкой.
  // Продажам показываются только 'sell': гарантированное первое плечо
  // в их заданиях только путало.
  ensure('route_spots', 'kind', "TEXT NOT NULL DEFAULT 'sell'");
  db.prepare(`UPDATE route_spots SET kind='attach'
    WHERE candidates LIKE 'плечо сетки%' AND kind='sell'`).run();
  // Причина срыва в претензии: заполнена у «ложных подач» (рейс снят с
  // причиной «Отказ клиента»/«Нет груза»), пустая — обычный сверхнормативный
  // простой из ежедневного расчёта.
  ensure('demurrage_claims', 'reason', "TEXT NOT NULL DEFAULT ''");
  // Договорной простой клиента (этап 3 проекта «Скорости», 22.09):
  // ставка ₽/ч и бесплатные часы в профиле. ПУСТО = у клиента простой
  // в договоре не заведён — автоматика претензий его не трогает
  // (решение руководителя «не всех под одно»), глобальные настройки
  // остаются только аналитикой.
  ensure('customer_profiles', 'demurrage_rate', 'REAL');
  ensure('customer_profiles', 'demurrage_free_hours', 'REAL');
  // НДС 7% по договору (заказ руководителя 21.10): галочка в карточке
  // клиента — льготная ставка действует на все деньги клиента (канон
  // tripNet и расчёт при внесении заявки), независимо от формы «ИП/ООО».
  ensure('customer_profiles', 'vat_low', 'INTEGER NOT NULL DEFAULT 0');
  // Медиа на табло (26.10, заказ руководителя): к объявлению можно
  // приложить картинку или видео — в ТВ-режиме оно играет на весь экран.
  ensure('board_notes', 'media_id', 'TEXT');
  ensure('board_notes', 'media_mime', "TEXT NOT NULL DEFAULT ''");
  // Бэкфилл истории: рейсы, созданные до появления диспетчеризации, пришли из
  // 1С (внесены и подтверждены по определению); идущие и завершённые уже
  // на линии. Однократно, чтобы не завалить логиста и диспетчера прошлым.
  if (!db.prepare(`SELECT 1 FROM app_meta WHERE key='dispatch_backfill_v1'`).get()) {
    db.exec(`UPDATE trips SET
        logist_confirmed_at=COALESCE(logist_confirmed_at,created_at),
        entered_1c_at=COALESCE(entered_1c_at,created_at)
      WHERE status<>'rejected';
      UPDATE trips SET
        driver_notified_at=COALESCE(driver_notified_at,created_at),
        on_line_at=COALESCE(on_line_at,created_at)
      WHERE status IN ('run','unloaded','done','paid');`);
    db.prepare(`INSERT OR IGNORE INTO app_meta(key,value) VALUES('dispatch_backfill_v1','1')`).run();
  }
  // Разовое восстановление после дефекта замены ТС: до 26.08.2026 замена
  // сцепки на рейсе, выведенном на линию, отзывала задание водителю, но
  // оставляла рейс «В пути» — задание на вывод новой сцепки диспетчеру не
  // приходило, а машина числилась занятой авансом. Признак испорченной
  // записи точный: рейс на линии, задание водителю отозвано, фактов
  // движения нет. Такие рейсы возвращаются в подготовку к выходу.
  if (!db.prepare(`SELECT 1 FROM app_meta WHERE key='vehicle_change_prep_v1'`).get()) {
    db.exec(`UPDATE trips SET status='plan', on_line_at=NULL, updated_at=CURRENT_TIMESTAMP
      WHERE status='run' AND driver_notified_at IS NULL AND on_line_at IS NOT NULL
        AND arrived_at IS NULL AND unloaded_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM trip_stops s WHERE s.trip_id=trips.id
          AND (s.actual_arrival IS NOT NULL OR s.work_started_at IS NOT NULL
            OR s.work_finished_at IS NOT NULL OR s.actual_departure IS NOT NULL));
      UPDATE orders SET stage=2, updated_at=CURRENT_TIMESTAMP
        WHERE stage=3 AND trip_id IN (SELECT id FROM trips WHERE status='plan');`);
    db.prepare(`INSERT OR IGNORE INTO app_meta(key,value) VALUES('vehicle_change_prep_v1','1')`).run();
  }
  // ── Работа с входящими вопросами водителей (27.08.2026) ──
  // Точки сервиса: мойка, шиномонтаж, стоянка, заправка, ремзона. Водитель
  // на линии спрашивает «где помыться» — ответ должен быть в системе, а не
  // в памяти диспетчера. Координаты нужны, чтобы предложить ближайшую.
  db.exec(`CREATE TABLE IF NOT EXISTS service_points (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('wash','service','tire','parking','fuel','rest')),
    name TEXT NOT NULL, address TEXT NOT NULL DEFAULT '', region TEXT NOT NULL DEFAULT '',
    latitude REAL, longitude REAL, phone TEXT NOT NULL DEFAULT '',
    work_hours TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    created_by TEXT REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);

  // Вопрос водителя: фиксируется в момент звонка, норматив решения 10 минут.
  // Тема — из фиксированного списка: только так видно, какие сбои процесса
  // порождают звонки, и что чинить в подготовке рейса.
  db.exec(`CREATE TABLE IF NOT EXISTS driver_questions (
    id TEXT PRIMARY KEY,
    vehicle_id TEXT REFERENCES vehicles(id), trip_id TEXT REFERENCES trips(id),
    driver_name TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '',
    topic TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
    opened_by TEXT REFERENCES users(id), opened_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    escalated_at TEXT,
    closed_by TEXT REFERENCES users(id), closed_at TEXT, resolution TEXT NOT NULL DEFAULT '',
    call_id TEXT)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_driver_questions_open
    ON driver_questions(closed_at,opened_at)`);

  // События телефонии: сюда пишет вебхук АТС, отсюда интерфейс поднимает
  // карточку звонящего. Таблица живёт и до подключения телефонии — звонки
  // можно заводить вручную, а после интеграции пойдут те же записи.
  db.exec(`CREATE TABLE IF NOT EXISTS call_events (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL DEFAULT 'manual',
    external_id TEXT, direction TEXT NOT NULL DEFAULT 'in',
    from_phone TEXT NOT NULL DEFAULT '', to_phone TEXT NOT NULL DEFAULT '',
    from_digits TEXT NOT NULL DEFAULT '',
    matched_kind TEXT NOT NULL DEFAULT 'unknown', matched_id TEXT,
    matched_name TEXT NOT NULL DEFAULT '', vehicle_id TEXT REFERENCES vehicles(id),
    target_user_id TEXT REFERENCES users(id),
    started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    status TEXT NOT NULL DEFAULT '', duration_ms INTEGER,
    employee_phone TEXT NOT NULL DEFAULT '',
    handled_by TEXT REFERENCES users(id), handled_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  // Билайн: статус завершения (MISSED/RECIEVED/PLACED), длительность и наш
  // сотрудник-абонент — для журнала звонков.
  ensure('call_events', 'status', "TEXT NOT NULL DEFAULT ''");
  ensure('call_events', 'duration_ms', 'INTEGER');
  ensure('call_events', 'employee_phone', "TEXT NOT NULL DEFAULT ''");
  db.exec(`CREATE INDEX IF NOT EXISTS idx_call_events_time ON call_events(started_at)`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_call_events_external
    ON call_events(provider,external_id) WHERE external_id IS NOT NULL`);

  // График смен офисных сотрудников: таблица staff_shifts существовала
  // (день/ночь, отчёт смены) — вкладка «Сотрудники» (07.10) пишет в НЕЁ ЖЕ
  // (канон един), добавляя виды «отпуск» и «больничный». CHECK расширяется
  // пересозданием таблицы (ALTER CHECK в SQLite нет), разово и идемпотентно.
  const shiftsCheck = db.prepare(`SELECT sql FROM sqlite_master
    WHERE type='table' AND name='staff_shifts'`).get()?.sql || '';
  if (shiftsCheck && !shiftsCheck.includes('vacation')) {
    db.exec(`PRAGMA foreign_keys=OFF;
      BEGIN IMMEDIATE;
      CREATE TABLE staff_shifts_new (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        day TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('day','night','vacation','sick')),
        created_by TEXT REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, day, kind)
      );
      INSERT INTO staff_shifts_new SELECT * FROM staff_shifts;
      DROP TABLE staff_shifts;
      ALTER TABLE staff_shifts_new RENAME TO staff_shifts;
      COMMIT;
      PRAGMA foreign_keys=ON;`);
  }

  // КАНОН план-слоя графика (сессия 2 «график — часть планера», 09.10):
  // коды дней водителей из JSON-блоков графика проецируются в таблицу —
  // планер (карта держателей, мосты) читает ЕЁ, а не парсит JSON.
  // Пишется проекцией при каждом сохранении графика; вакансии и
  // несопоставленные ФИО остаются только в JSON (они не водители).
  db.exec(`CREATE TABLE IF NOT EXISTS driver_plan_days (
    driver_id TEXT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    code TEXT NOT NULL,
    vehicle_id TEXT REFERENCES vehicles(id),
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(driver_id, day))`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_driver_plan_days_day ON driver_plan_days(day)`);

  // Выпуски «Повышения эффективности» (09.10): недельные (пт 08:00),
  // месячные (23:59 последнего дня) и ручные за период — снимок данных,
  // план следующей недели и сверка с планом прошлого выпуска.
  db.exec(`CREATE TABLE IF NOT EXISTS eff_issues (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('week','month','custom')),
    period_start TEXT NOT NULL, period_end TEXT NOT NULL,
    base_start TEXT, base_end TEXT,
    data_json TEXT NOT NULL, plan_json TEXT NOT NULL DEFAULT '[]',
    review_json TEXT,
    created_by TEXT REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_eff_issues_period ON eff_issues(kind, period_start)`);

  // ── Внутренний проект «160 млн» (27.08.2026) ──
  // Инициативы развития продукта с ожидаемым и фактическим эффектом:
  // каждое изменение должно быть привязано к метрике, а не к ощущению.
  db.exec(`CREATE TABLE IF NOT EXISTS project_initiatives (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL, area TEXT NOT NULL DEFAULT '',
    baseline TEXT NOT NULL DEFAULT '', target TEXT NOT NULL DEFAULT '',
    effect_rub REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'todo' CHECK(status IN ('todo','doing','done','dropped')),
    result TEXT NOT NULL DEFAULT '', sort_order INTEGER NOT NULL DEFAULT 0,
    created_by TEXT REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    done_at TEXT)`);
  // Метрика инициативы: если её можно посчитать из данных, статус не надо
  // проставлять вручную — прогресс виден сам. Вручную остаётся только то,
  // что измерить нельзя.
  ensure('project_initiatives', 'metric_key', "TEXT NOT NULL DEFAULT ''");
  ensure('project_initiatives', 'metric_target', 'REAL');
  ensure('project_initiatives', 'owner_side', "TEXT NOT NULL DEFAULT 'team'");

  // Снимок метрик «как было»: без него эффект изменения недоказуем.
  db.exec(`CREATE TABLE IF NOT EXISTS project_snapshots (
    id TEXT PRIMARY KEY, label TEXT NOT NULL DEFAULT '',
    period_from TEXT NOT NULL, period_to TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_by TEXT REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);

  // Мульти-роли: JSON-массив; колонка role остаётся основной ролью (roles[0]).
  ensure('users', 'roles', 'TEXT');
  db.exec(`UPDATE users SET roles=json_array(role) WHERE roles IS NULL`);
  // Диспозиция «Резерв под заказ» (бывш. «В работе»): сцепка обещана под работу.
  // SQLite не меняет CHECK через ALTER — таблица пересоздаётся с новым списком
  // видов, прежние записи kind='work' переводятся в 'reserve'.
  const dispositionsSql = db.prepare(
    `SELECT sql FROM sqlite_master WHERE type='table' AND name='vehicle_dispositions'`).get()?.sql || '';
  if (dispositionsSql && !dispositionsSql.includes("'reserve'")) {
    db.exec(`BEGIN IMMEDIATE;
      ALTER TABLE vehicle_dispositions RENAME TO vehicle_dispositions_legacy;
      CREATE TABLE vehicle_dispositions (
        id TEXT PRIMARY KEY, vehicle_id TEXT NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('reserve','repair','no_driver','shift','out')),
        starts_at TEXT NOT NULL, ends_at TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
        created_by TEXT REFERENCES users(id), updated_by TEXT REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK(ends_at>starts_at)
      );
      INSERT INTO vehicle_dispositions(id,vehicle_id,kind,starts_at,ends_at,note,
        created_by,updated_by,created_at,updated_at)
      SELECT id,vehicle_id,CASE WHEN kind='work' THEN 'reserve' ELSE kind END,
        starts_at,ends_at,note,created_by,updated_by,created_at,updated_at
      FROM vehicle_dispositions_legacy;
      DROP TABLE vehicle_dispositions_legacy;
      CREATE INDEX IF NOT EXISTS idx_vehicle_dispositions_period
        ON vehicle_dispositions(vehicle_id,starts_at,ends_at);
      COMMIT;`);
  }
  // Роль «Механик» (блок «Ремзона», 14.09.2026): список ролей в CHECK
  // users расширяется пересозданием таблицы по её же схеме — как у
  // vehicle_dispositions ниже. users — родитель множества FK, поэтому
  // на время танца внешние ключи выключаются (имена ссылок не меняются).
  const usersSql = db.prepare(
    `SELECT sql FROM sqlite_master WHERE type='table' AND name='users'`).get()?.sql || '';
  if (usersSql && !usersSql.includes("'mechanic'")) {
    const rebuiltUsers = usersSql
      .replace(/CREATE TABLE\s+"?users"?/i, 'CREATE TABLE users_new')
      .replace(/role IN \([^)]*\)/i,
        "role IN ('admin','logist','resource','dispatcher','sales','accountant','manager','mechanic')");
    db.exec(`PRAGMA foreign_keys=OFF;
      BEGIN IMMEDIATE;
      ${rebuiltUsers};
      INSERT INTO users_new SELECT * FROM users;
      DROP TABLE users;
      ALTER TABLE users_new RENAME TO users;
      COMMIT;
      PRAGMA foreign_keys=ON;`);
  }
  // Порожний перегон (27.08.2026): машина едет пустой из точки освобождения
  // туда, где нужна — под погрузку, домой, в ремонт, на пересменку. Это не
  // рейс (нет груза и выручки, иначе поехали бы в отчёты и сверку 1С), а вид
  // диспозиции с заданием водителю и контролем прибытия. Факт прибытия
  // становится местоположением сцепки для следующего назначения.
  const dispositionsSqlNow = db.prepare(
    `SELECT sql FROM sqlite_master WHERE type='table' AND name='vehicle_dispositions'`).get()?.sql || '';
  if (dispositionsSqlNow && !dispositionsSqlNow.includes("'transfer'")) {
    // Пересоздаём таблицу ПО ЕЁ ЖЕ схеме, меняя только список видов: колонки
    // за время жизни базы добавлялись через ensure (address_id, repair_km),
    // и переписывать их список вручную — верный способ потерять данные.
    const rebuilt = dispositionsSqlNow
      .replace(/CREATE TABLE\s+"?vehicle_dispositions"?/i, 'CREATE TABLE vehicle_dispositions_new')
      .replace(/kind IN \([^)]*\)/i, "kind IN ('reserve','repair','no_driver','shift','out','transfer')");
    db.exec(`BEGIN IMMEDIATE;
      ${rebuilt};
      INSERT INTO vehicle_dispositions_new SELECT * FROM vehicle_dispositions;
      DROP TABLE vehicle_dispositions;
      ALTER TABLE vehicle_dispositions_new RENAME TO vehicle_dispositions;
      CREATE INDEX IF NOT EXISTS idx_vehicle_dispositions_period
        ON vehicle_dispositions(vehicle_id,starts_at,ends_at);
      COMMIT;`);
  }
  // «Заезд на базу» (12.11.2026, кейс р259ун58): метку «загнать на базу
  // проездом» ставили видом «ремонт», и жёсткий щит назначения закрывал
  // борт. Отдельный вид base_visit назначение НЕ блокирует — только
  // напоминает назначившему спланировать маршрут с заездом.
  const dispositionsSqlBase = db.prepare(
    `SELECT sql FROM sqlite_master WHERE type='table' AND name='vehicle_dispositions'`).get()?.sql || '';
  if (dispositionsSqlBase && !dispositionsSqlBase.includes("'base_visit'")) {
    const rebuiltBase = dispositionsSqlBase
      .replace(/CREATE TABLE\s+"?vehicle_dispositions"?/i, 'CREATE TABLE vehicle_dispositions_new')
      .replace(/kind IN \([^)]*\)/i,
        "kind IN ('reserve','repair','no_driver','shift','out','transfer','base_visit')");
    db.exec(`BEGIN IMMEDIATE;
      ${rebuiltBase};
      INSERT INTO vehicle_dispositions_new SELECT * FROM vehicle_dispositions;
      DROP TABLE vehicle_dispositions;
      ALTER TABLE vehicle_dispositions_new RENAME TO vehicle_dispositions;
      CREATE INDEX IF NOT EXISTS idx_vehicle_dispositions_period
        ON vehicle_dispositions(vehicle_id,starts_at,ends_at);
      COMMIT;`);
  }
  // ── «Пусто» как назначение (15.09.2026, решение руководителя) ──
  // Период без водителя (driver_id NULL) — осознанная пустота в графике
  // закреплений: перекрывает постоянного, рисуется пустой ячейкой с
  // подсветкой, подрезается заменой как обычный период. Снимаем NOT NULL
  // пересозданием по живой схеме (паттерн users/dispositions выше).
  const assignSql = db.prepare(
    `SELECT sql FROM sqlite_master WHERE type='table' AND name='driver_assignments'`).get()?.sql || '';
  if (/driver_id\s+TEXT\s+NOT\s+NULL/i.test(assignSql)) {
    const rebuiltAssign = assignSql
      .replace(/CREATE TABLE\s+"?driver_assignments"?/i, 'CREATE TABLE driver_assignments_new')
      .replace(/driver_id\s+TEXT\s+NOT\s+NULL/i, 'driver_id TEXT');
    db.exec(`PRAGMA foreign_keys=OFF;
      BEGIN IMMEDIATE;
      ${rebuiltAssign};
      INSERT INTO driver_assignments_new SELECT * FROM driver_assignments;
      DROP TABLE driver_assignments;
      ALTER TABLE driver_assignments_new RENAME TO driver_assignments;
      CREATE INDEX IF NOT EXISTS idx_driver_assignments_span
        ON driver_assignments(driver_id, starts_at);
      COMMIT;
      PRAGMA foreign_keys=ON;`);
  }
  // ── Эскалация и перегоны на доске (3в + заказ 12.10.2026) ──
  // source получает esc_senior (старший смены) и esc_head (руководитель
  // диспетчерской службы), а trip_id становится «id карточки» — рейса
  // ИЛИ перегона (vehicle_dispositions), поэтому FK на trips уходит.
  // Пересоздание по целевой схеме (паттерн driver_assignments выше).
  const dispatchSql = db.prepare(
    `SELECT sql FROM sqlite_master WHERE type='table' AND name='dispatch_assignments'`).get()?.sql || '';
  if (dispatchSql && (!dispatchSql.includes('esc_senior') || /REFERENCES/i.test(dispatchSql))) {
    db.exec(`PRAGMA foreign_keys=OFF;
      BEGIN IMMEDIATE;
      CREATE TABLE dispatch_assignments_new (
        trip_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'auto' CHECK(source IN ('auto','manual','esc_senior','esc_head')),
        assigned_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO dispatch_assignments_new SELECT * FROM dispatch_assignments;
      DROP TABLE dispatch_assignments;
      ALTER TABLE dispatch_assignments_new RENAME TO dispatch_assignments;
      COMMIT;
      PRAGMA foreign_keys=ON;`);
  }
  // ── Разовый сброс залпа эскалаций 12.10.2026 ──
  // Первый прогон 3в сработал до заведения должности старшего смены и
  // поднял 56 карточек разом на руководителя службы. Залп возвращается
  // в общий пул; дальше работает предохранитель maxPerTick.
  if (!db.prepare(`SELECT 1 FROM app_meta WHERE key='esc_first_sweep_reset'`).get()) {
    const swept = db.prepare(`UPDATE dispatch_assignments
      SET source='auto', assigned_at=CURRENT_TIMESTAMP
      WHERE source IN ('esc_senior','esc_head')`).run();
    db.prepare(`INSERT INTO app_meta(key,value) VALUES('esc_first_sweep_reset',?)`)
      .run(JSON.stringify({ at: new Date().toISOString(), swept: Number(swept.changes || 0) }));
  }
  // ── Ознакомление с инструкциями (14.09.2026): цифровая «подпись» ──
  // Сотрудник подтверждает ознакомление с редакцией раздела инструкций
  // кнопкой «✓ Ознакомлен»; при новой редакции (updated) подтверждение
  // запрашивается заново. Руководитель видит, кто не ознакомился.
  // ── Новый график работы (перестройка Ресурса, этап 1, 17.09.2026) ──
  // Экипаж хранится JSON-блоком в формате прототипа руководителя
  // (протокол /api/schedule/sync, last-write-wins по экипажу);
  // нормализация в таблицы планера — этап 2 перестройки.
  db.exec(`CREATE TABLE IF NOT EXISTS schedule_crews (
    id TEXT PRIMARY KEY,
    body TEXT NOT NULL,
    rev INTEGER NOT NULL DEFAULT 0,
    updated_by TEXT REFERENCES users(id),
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS schedule_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    t TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    what TEXT NOT NULL DEFAULT '',
    who TEXT NOT NULL DEFAULT '',
    rev INTEGER NOT NULL DEFAULT 0,
    user_id TEXT REFERENCES users(id)
  );
  CREATE INDEX IF NOT EXISTS idx_schedule_crews_rev ON schedule_crews(rev);
  CREATE INDEX IF NOT EXISTS idx_schedule_log_rev ON schedule_log(rev);`);
  db.exec(`CREATE TABLE IF NOT EXISTS guide_acks (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    guide_id TEXT NOT NULL,
    guide_updated TEXT NOT NULL,
    acked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, guide_id, guide_updated)
  );`);
  // ── Справочник прицепов (правило руководителя 14.09.2026): тип кузова
  // живёт на ПРИЦЕПЕ — тип тягача подтягивается от прицепа при перецепке
  // и сверяется на исполнении, вручную не проставляется. Справочник
  // самонаполняющийся: первая сцепка учит тип прицепа, дальше прицеп
  // диктует тип каждой машине, к которой цепляется.
  db.exec(`CREATE TABLE IF NOT EXISTS trailers (
    plate TEXT PRIMARY KEY,
    type_id TEXT REFERENCES vehicle_types(id),
    note TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );`);
  // Жизненный цикл прицепа: выведенный (продан/списан) не предлагается
  // перецепке и не вписывается в сцепку; вывод — только у отцепленного.
  ensure('trailers', 'out_since', 'TEXT');
  ensure('trailers', 'sold_on', 'TEXT');
  // Модель прицепа (05.11): живёт на прицепе, как тип — при перецепке
  // уезжает вместе с ним. Посев из выгрузки ССТС разовым скриптом.
  ensure('trailers', 'model', 'TEXT');
  // Разовое наполнение из текущих сцепок: тип прицепа = тип машины, на
  // которой он закреплён; у дублей с разными типами тип остаётся пустым
  // (находка инвентаризации — решает человек).
  if (!db.prepare(`SELECT value FROM app_meta WHERE key='trailers_seed_v1'`).get()) {
    const groups = new Map();
    for (const row of db.prepare(`SELECT trailer_plate, type_id FROM vehicles
      WHERE COALESCE(trailer_plate,'')<>''`).all()) {
      const canon = canonTrailerPlate(row.trailer_plate);
      if (!groups.has(canon)) groups.set(canon, new Set());
      groups.get(canon).add(row.type_id);
    }
    const insert = db.prepare(`INSERT OR IGNORE INTO trailers(plate,type_id) VALUES(?,?)`);
    for (const [canon, types] of groups) {
      insert.run(canon, types.size === 1 ? [...types][0] : null);
    }
    db.prepare(`INSERT INTO app_meta(key,value) VALUES('trailers_seed_v1','done')
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run();
  }
  // ── Постоянные кольца парка (решение руководителя 15.09.2026) ──
  // К1/К2п/К4а/К5 заводятся маршрутами-кольцами один раз: номер К-*,
  // ring_key связывает с шаблоном (rounds.js — единственный источник
  // экономики круга). Борта закрепляются через «План парка»
  // (vehicle_round_plans), загрузка — панель «⭕ Загрузка кругов».
  if (!db.prepare(`SELECT value FROM app_meta WHERE key='rings_seed_v1'`).get()) {
    const seedRings = [['k1', 'К-1'], ['k2p', 'К-2п'], ['k4a', 'К-4а'], ['k5', 'К-5']];
    const insert = db.prepare(`INSERT INTO routes(id,route_no,status,base_region,
      target_per_day,comment,ring_key) VALUES(?,?,?,?,?,?,?)`);
    for (const [key, routeNo] of seedRings) {
      const round = ROUND_TEMPLATES.find(item => item.key === key);
      if (!round) continue;
      if (db.prepare(`SELECT id FROM routes WHERE ring_key=?`).get(key)) continue;
      insert.run(randomUUID(), routeNo, 'assigned', 'Пензенская обл',
        Math.round(roundRevenue(round) / 1.22 / round.days),
        `Постоянное кольцо парка. ${round.note}`, key);
    }
    db.prepare(`INSERT INTO app_meta(key,value) VALUES('rings_seed_v1','done')
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run();
  }
  // ── Звенья рейса (экономика перецепа, 14.09.2026) ──
  // Перецеп на маршруте рвёт рейс между тягачами: выручка и километры
  // должны делиться по плечам, иначе прежний тягач работал «бесплатно»,
  // а новый получает всю выручку при половине пробега. Звено = кусок
  // рейса одного тягача; создаются автоматически при замене ТС на
  // идущем рейсе. Доли выручки делит ночной сборщик по честным км
  // (CAN-одометры за интервалы звеньев), фолбэк — по длительности.
  db.exec(`CREATE TABLE IF NOT EXISTS trip_segments (
    id TEXT PRIMARY KEY,
    trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
    vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
    driver_name TEXT NOT NULL DEFAULT '',
    started_at TEXT NOT NULL,
    ended_at TEXT,
    handover_lat REAL, handover_lon REAL,
    odo_start REAL, odo_end REAL,
    km REAL,
    revenue_share REAL,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_trip_segments_trip ON trip_segments(trip_id);`);
  // ── Блок «Ремзона» (14.09.2026): АВТОНОМНАЯ конструкция ──
  // Заказ-наряды ремзоны — отдельная сущность, НЕ диспозиция: блок
  // строится с полноценным фундаментом (статусная модель, работы,
  // одометры, механики), но до этапа интеграции ни на подбор, ни на
  // гант, ни на занятость машин не влияет.
  db.exec(`CREATE TABLE IF NOT EXISTS repair_orders (
    id TEXT PRIMARY KEY,
    vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
    status TEXT NOT NULL DEFAULT 'queued'
      CHECK(status IN ('queued','in_progress','ready','released','cancelled')),
    purpose TEXT NOT NULL,
    complaint TEXT NOT NULL DEFAULT '',
    odometer_km REAL,
    planned_out TEXT,
    mechanic_id TEXT REFERENCES users(id),
    arrived_at TEXT, work_started_at TEXT, finished_at TEXT, released_at TEXT,
    note TEXT NOT NULL DEFAULT '',
    created_by TEXT REFERENCES users(id), updated_by TEXT REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_repair_orders_vehicle ON repair_orders(vehicle_id, status);
  CREATE TABLE IF NOT EXISTS repair_jobs (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL REFERENCES repair_orders(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    parts TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'todo' CHECK(status IN ('todo','done')),
    hours REAL,
    mechanic_id TEXT REFERENCES users(id),
    done_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_repair_jobs_order ON repair_jobs(order_id);`);
  // Поля перегона: откуда вышли, зачем едем и три факта исполнения.
  ensure('vehicle_dispositions', 'from_label', "TEXT NOT NULL DEFAULT ''");
  ensure('vehicle_dispositions', 'purpose', "TEXT NOT NULL DEFAULT ''");
  ensure('vehicle_dispositions', 'empty_km', 'REAL NOT NULL DEFAULT 0');
  ensure('vehicle_dispositions', 'driver_notified_at', 'TEXT');
  // Ребрендинг «Пегас-Авто» (решение руководителя 04.11.2026): рабочая
  // тема по платформе — тёмная, но только для НОВЫХ пользователей. Метка
  // фиксирует момент перехода один раз; кто создан раньше и тему не
  // выбирал — остаётся в привычной светлой.
  db.prepare(`INSERT OR IGNORE INTO app_meta(key,value)
    VALUES('brand_dark_default_from', datetime('now'))`).run();
  // Имя компании в Настройках: прежнее «PegasLogistic» → «Пегас-Авто»
  // (разово, по метке; осознанно введённое другое имя не трогаем).
  if (!db.prepare(`SELECT 1 FROM app_meta WHERE key='brand_rename_v1'`).get()) {
    const row = db.prepare(`SELECT value_json FROM settings WHERE key='general'`).get();
    if (row) {
      const general = JSON.parse(row.value_json);
      if (general.companyName === 'PegasLogistic') general.companyName = 'Пегас-Авто';
      if (general.appName === 'Диспетчерская') general.appName = 'Планер';
      db.prepare(`UPDATE settings SET value_json=? WHERE key='general'`).run(JSON.stringify(general));
    }
    db.prepare(`INSERT OR IGNORE INTO app_meta(key,value) VALUES('brand_rename_v1','1')`).run();
  }
  migrateOrgStructure(db);
  migrateGoals(db);
  migrateAccess(db);
  migratePositionRoles(db);
  migrateCredentials(db);
  migrateAgentTokens(db);
  migrateDevices(db);
  ensure('sessions','desktop_key','TEXT');
  migrateDesktop(db);
  migrateAgentApiLog(db);
  migrateMerger(db);
  migrateProcessControl(db);
  migrateSignals(db);
  migrateGate(db);
  migrateRelease(db);
  migrateTripDocs(db);
  migrateSafety(db);
  migrateVehicleCards(db);
  migrateGibdd(db);
  ensure('trailers','sts_number','TEXT');
  ensure('trailers','vin','TEXT');
  ensure('gibdd_fines','trailer_plate','TEXT REFERENCES trailers(plate) CHECK(trailer_plate IS NULL OR vehicle_id IS NULL)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_fines_trailer ON gibdd_fines(trailer_plate)');
  migrateCrm(db);
  seedTurnoverSettings(db);
  migrateTurnover(db);
  migrateParts(db);
  migrateArm(db);
  // «Продажи» → «Планирование» (решение руководителя 05.11): область
  // инициатив проекта «160 млн» хранится текстом — разовый перенос.
  if (!db.prepare(`SELECT 1 FROM app_meta WHERE key='sales_rename_v1'`).get()) {
    db.prepare(`UPDATE project_initiatives SET area='Планирование' WHERE area='Продажи'`).run();
    db.prepare(`INSERT OR IGNORE INTO app_meta(key,value) VALUES('sales_rename_v1','1')`).run();
  }
  ensure('vehicle_dispositions', 'departed_at', 'TEXT');
  ensure('vehicle_dispositions', 'arrived_at', 'TEXT');
  // Перецепка с датой (решение руководителя 21.09): applied_at — момент
  // фактического применения; NULL = плановая, применит сторож в свой час.
  // Backfill: все прежние записи журнала — свершившиеся факты.
  ensure('trailer_moves', 'applied_at', 'TEXT');
  if (!db.prepare(`SELECT value FROM app_meta WHERE key='trailer_applied_backfill_v1'`).get()) {
    db.prepare(`UPDATE trailer_moves SET applied_at=moved_at WHERE applied_at IS NULL`).run();
    db.prepare(`INSERT INTO app_meta(key,value) VALUES('trailer_applied_backfill_v1',datetime('now'))`).run();
  }
  // ── 🛟 HELP DESK (02.11.2026): заявки сотрудников на доработку планера ──
  // Форма в чате: любой сотрудник описывает, что мешает; заявки видят все,
  // статусы меняет руководитель, автор получает личные уведомления.
  db.exec(`CREATE TABLE IF NOT EXISTS helpdesk_tickets (
    id TEXT PRIMARY KEY,
    author_id TEXT REFERENCES users(id),
    author_name TEXT NOT NULL DEFAULT '',
    place TEXT NOT NULL DEFAULT '',
    problem TEXT NOT NULL,
    expected TEXT NOT NULL DEFAULT '',
    frequency TEXT NOT NULL DEFAULT '',
    media_id TEXT, media_mime TEXT,
    status TEXT NOT NULL DEFAULT 'new'
      CHECK(status IN ('new','review','work','done','rejected')),
    decision_note TEXT NOT NULL DEFAULT '',
    decided_by_name TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_helpdesk_status ON helpdesk_tickets(status, created_at);`);
  migrateTicketKinds(db);
  // ── 📚 База знаний (02.11.2026, этап 1 «внутреннего помощника») ──
  // Копилка «вопрос → ответ»: статьи рождаются из заявок HELP DESK
  // («вопрос обучения» одной кнопкой становится статьёй) и пишутся
  // руководителем; каждая несёт счётчики пользы («помогло/нет») —
  // бесполезные статьи видны и переписываются. Вопросы, на которые
  // ничего не нашлось, копятся в kb_misses — это карта дыр базы.
  db.exec(`CREATE TABLE IF NOT EXISTS kb_articles (
    id TEXT PRIMARY KEY,
    question TEXT NOT NULL,
    answer TEXT NOT NULL,
    section TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    created_by_name TEXT NOT NULL DEFAULT '',
    helped INTEGER NOT NULL DEFAULT 0,
    not_helped INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS kb_misses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    query TEXT NOT NULL,
    user_name TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );`);
  // ── Блок «Внештатки и возвраты», Э1 (03.11, план docs/returns-plan.md) ──
  // Ручные инциденты рейса: акт на выгрузке, возврат продукции,
  // опоздание без отметок. Словарь статусов заложен с запасом под Э2
  // (цепочка возврата: загрузили → ждём решения → склад/утилизация/
  // осуществлён), warehouse — склад LTL из справочника Э2.
  db.exec(`CREATE TABLE IF NOT EXISTS trip_incidents (
    id TEXT PRIMARY KEY,
    trip_id TEXT NOT NULL REFERENCES trips(id),
    kind TEXT NOT NULL CHECK(kind IN ('act','return','late')),
    qty TEXT NOT NULL DEFAULT '',
    comment TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open'
      CHECK(status IN ('open','closed','loaded','wait_decision','to_warehouse','utilized','returned')),
    warehouse TEXT NOT NULL DEFAULT '',
    resolution TEXT NOT NULL DEFAULT '',
    created_by TEXT REFERENCES users(id),
    created_by_name TEXT NOT NULL DEFAULT '',
    closed_by_name TEXT NOT NULL DEFAULT '',
    closed_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_trip_incidents ON trip_incidents(kind, status, created_at);
  CREATE INDEX IF NOT EXISTS idx_trip_incidents_trip ON trip_incidents(trip_id);`);
  // Э2 (03.11): склады LTL — живой справочник (правит руководитель/админ
  // со вкладки «Внештатки»), и напоминание сторожа по зависшим возвратам.
  db.exec(`CREATE TABLE IF NOT EXISTS ltl_warehouses (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    address TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    contact TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );`);
  ensure('trip_incidents', 'reminded_at', 'TEXT');
  // ── Путевые листы, Э1 (07.11, решение руководителя): база ПЛ внутри
  // планера, наполнение фактом (водитель по графику, одометры из журнала,
  // топливо РН-Карт), печатная форма по приказу Минтранса № 390. Без
  // интеграций: подписи и ГИС ЭПД — этапы 2–3, поля заложены заранее.
  db.exec(`CREATE TABLE IF NOT EXISTS waybills (
    id TEXT PRIMARY KEY,
    year INTEGER NOT NULL,
    number INTEGER NOT NULL,
    vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
    driver_id TEXT REFERENCES drivers(id),
    driver_name TEXT NOT NULL DEFAULT '',
    trip_id TEXT REFERENCES trips(id),
    starts_at TEXT NOT NULL,
    ends_at TEXT,
    odo_start INTEGER,
    odo_end INTEGER,
    fuel_liters REAL,
    med_pre_at TEXT,
    med_post_at TEXT,
    med_provider TEXT NOT NULL DEFAULT '',
    med_external_id TEXT NOT NULL DEFAULT '',
    tech_pre_at TEXT,
    tech_by TEXT NOT NULL DEFAULT '',
    tech_source TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','issued','closed')),
    -- Фундамент обмена с ГИС ЭПД (этап 3): оператор ИС ЭПД, id документа
    -- у оператора, статус обмена и журнал квитанций. Пока пусто.
    epd_provider TEXT NOT NULL DEFAULT '',
    epd_external_id TEXT NOT NULL DEFAULT '',
    epd_status TEXT NOT NULL DEFAULT ''
      CHECK(epd_status IN ('','queued','sent','signing','registered','rejected','error')),
    epd_log_json TEXT NOT NULL DEFAULT '[]',
    note TEXT NOT NULL DEFAULT '',
    created_by TEXT REFERENCES users(id),
    updated_by TEXT REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_waybills_number ON waybills(year, number);
  CREATE INDEX IF NOT EXISTS idx_waybills_vehicle ON waybills(vehicle_id, starts_at);
  CREATE INDEX IF NOT EXISTS idx_waybills_trip ON waybills(trip_id);`);
  migrateWaybillHou(db);
  // Счётчик использования экранов и отчётов (решение руководителя 07.11,
  // проект «Слияние»: удалять лишнее только по данным). Одна строка —
  // день × ключ (экран или отчёт) × сотрудник; роли — на момент открытия.
  db.exec(`CREATE TABLE IF NOT EXISTS ui_usage (
    day TEXT NOT NULL, key TEXT NOT NULL, user_id TEXT NOT NULL,
    roles TEXT NOT NULL DEFAULT '', opens INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(day, key, user_id))`);
  // Титулы подписей листа по ролям — фундамент этапа 2 (УКЭП механика и
  // организации, УНЭП водителя через Госключ, титул медика от поставщика):
  // каркас из четырёх ролей рождается вместе с листом, этапы 2–3 только
  // проставляют подписи и внешние ссылки, схему менять не придётся.
  db.exec(`CREATE TABLE IF NOT EXISTS waybill_signatures (
    id TEXT PRIMARY KEY,
    waybill_id TEXT NOT NULL REFERENCES waybills(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK(role IN ('dispatcher','medic','mechanic','driver')),
    signer_name TEXT NOT NULL DEFAULT '',
    sign_kind TEXT NOT NULL DEFAULT 'paper' CHECK(sign_kind IN ('paper','ukep','unep','simple')),
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','signed','declined')),
    signed_at TEXT,
    external_ref TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(waybill_id, role)
  );`);
  // Имя вложения HELP DESK (03.11): таблицы и тексты скачиваются со
  // своим именем и расширением, а не как безликий id.
  ensure('helpdesk_tickets', 'media_name', "TEXT NOT NULL DEFAULT ''");
  // Первичное наполнение — адреса из ТЗ Базуева (HELP DESK 02.11);
  // дальше справочник живёт руками, повторный запуск ничего не трогает.
  if (!db.prepare(`SELECT value FROM app_meta WHERE key='ltl_warehouses_seed_v1'`).get()) {
    const seed = db.prepare(`INSERT OR IGNORE INTO ltl_warehouses(id,name,address,phone,contact)
      VALUES(?,?,?,?,?)`);
    const rows = [
      ['СКЛАД LTL Пенза (Гагарина)', 'г. Пенза, ул. Гагарина, д. 1', '+79875287204', 'Владислав'],
      ['СКЛАД LTL Пенза (Строителей)', 'г. Пенза, ул. Строителей, 35', '+79875287204', 'Владислав'],
      ['СКЛАД LTL Волгоград', 'г. Волгоград, ул. Революционная, 2М', '+79610819004', 'Артем'],
      ['СКЛАД LTL Новосибирск', 'Новосибирская обл., Толмачевский сельсовет, платформа 3307 км, дом 30, РусАгромаркет', '+79231352858', 'Виктор'],
      ['СКЛАД LTL Самара', 'Волжское ш., д. 108, Агропарк, врт. 17', '+79277392110', 'Евгений'],
      ['СКЛАД LTL Родники', 'МО, Раменский м. о., п. Родники, ул. Трудовая, 10, к. 8, въезд через КПП 4', '+79110154252', ''],
      ['Склад LTL Санкт-Петербург', 'Ленинградская обл., Всеволожский р-н, п. Ковалёво, Поперечная ул., д. 17 (Рефкарс)', '+79110154252', ''],
      ['Склад LTL Екатеринбург', 'г. Екатеринбург, ул. 11-я Самородная, 5А, ООО РЕФТРАНС', '+79502086389', 'Виктор']
    ];
    for (const [name, address, phone, contact] of rows) {
      seed.run(randomUUID(), name, address, phone, contact);
    }
    db.prepare(`INSERT INTO app_meta(key,value) VALUES('ltl_warehouses_seed_v1',datetime('now'))`).run();
  }
  ensure('kb_articles','audience',"TEXT NOT NULL DEFAULT ''");
  db.exec(`CREATE TABLE IF NOT EXISTS assistant_inbox (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    request_key TEXT NOT NULL,
    question TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(user_id, request_key)
  );
  CREATE INDEX IF NOT EXISTS idx_assistant_inbox_history ON assistant_inbox(user_id, created_at);
  CREATE TABLE IF NOT EXISTS assistant_language_jobs (
    user_id TEXT NOT NULL, request_key TEXT NOT NULL, original TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', operations TEXT NOT NULL DEFAULT '[]',
    extra_queries TEXT NOT NULL DEFAULT '[]', elapsed_ms INTEGER, opened INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(user_id,request_key),
    FOREIGN KEY(user_id,request_key) REFERENCES assistant_inbox(user_id,request_key) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS assistant_language_pending ON assistant_language_jobs(created_at) WHERE state='pending';
  CREATE TABLE IF NOT EXISTS assistant_feedback (
    user_id TEXT NOT NULL,request_key TEXT NOT NULL,reason TEXT NOT NULL,
    PRIMARY KEY(user_id,request_key),
    FOREIGN KEY(user_id,request_key) REFERENCES assistant_inbox(user_id,request_key) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS assistant_shadow (
    user_id TEXT NOT NULL, request_key TEXT NOT NULL, shape TEXT NOT NULL, reference TEXT,
    teacher TEXT, result TEXT, matched INTEGER, holdout INTEGER NOT NULL,
    PRIMARY KEY(user_id,request_key),
    FOREIGN KEY(user_id,request_key) REFERENCES assistant_inbox(user_id,request_key) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS assistant_shadow_pending ON assistant_shadow(user_id,request_key) WHERE result IS NULL;
  CREATE TABLE IF NOT EXISTS assistant_agent_results (
    user_id TEXT NOT NULL,request_key TEXT NOT NULL,result_json TEXT NOT NULL,
    PRIMARY KEY(user_id,request_key),
    FOREIGN KEY(user_id,request_key) REFERENCES assistant_inbox(user_id,request_key) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS assistant_operations (
    operation_key TEXT PRIMARY KEY, steps TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS assistant_reports (
    user_id TEXT NOT NULL, request_key TEXT NOT NULL, snapshot TEXT NOT NULL,
    PRIMARY KEY(user_id,request_key),
    FOREIGN KEY(user_id,request_key) REFERENCES assistant_inbox(user_id,request_key) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS assistant_vehicle_context (
    user_id TEXT NOT NULL,request_key TEXT NOT NULL, plate TEXT NOT NULL,trip_id TEXT,
    PRIMARY KEY(user_id,request_key),
    FOREIGN KEY(user_id,request_key) REFERENCES assistant_inbox(user_id,request_key) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS assistant_delivery (
    user_id TEXT NOT NULL, request_key TEXT NOT NULL, display_ms INTEGER, message_id INTEGER, recipient_id TEXT,
    PRIMARY KEY(user_id, request_key),
    FOREIGN KEY(user_id,request_key) REFERENCES assistant_inbox(user_id,request_key) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS assistant_task_links (
    user_id TEXT NOT NULL, request_key TEXT NOT NULL, task_id TEXT NOT NULL,
    PRIMARY KEY(user_id,request_key),
    FOREIGN KEY(user_id,request_key) REFERENCES assistant_inbox(user_id,request_key) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS assistant_handoffs (
    user_id TEXT NOT NULL,
    request_key TEXT NOT NULL,
    recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    message_id INTEGER NOT NULL UNIQUE,
    PRIMARY KEY(user_id, request_key),
    FOREIGN KEY(user_id, request_key) REFERENCES assistant_inbox(user_id, request_key) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS assistant_reply_reads (
    user_id TEXT NOT NULL,
    request_key TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    PRIMARY KEY(user_id, request_key),
    FOREIGN KEY(user_id, request_key) REFERENCES assistant_handoffs(user_id, request_key) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS assistant_search_examples (
    phrase TEXT NOT NULL, article_id TEXT NOT NULL REFERENCES kb_articles(id) ON DELETE CASCADE,
    PRIMARY KEY(phrase,article_id)
  );
  CREATE TABLE IF NOT EXISTS assistant_library_reviews (
    message_id INTEGER PRIMARY KEY,
    article_id TEXT,
    decision TEXT NOT NULL CHECK(decision IN ('published','archived')),
    reviewer_id TEXT,
    reviewed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_messages_assistant_reply ON messages(reply_to_id)
    WHERE reply_to_id IS NOT NULL;`);
  // Подсказки помощника (ступень 2, 02.11): журнал показов и оценок —
  // троттлинг «раз в сутки на человека» и дрейф пользы правил.
  db.exec(`CREATE TABLE IF NOT EXISTS assistant_hints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rule TEXT NOT NULL,
    context TEXT NOT NULL DEFAULT '',
    user_id TEXT,
    action TEXT NOT NULL CHECK(action IN ('shown','helpful','useless')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_assistant_hints
    ON assistant_hints(rule, context, user_id, action, created_at);`);
  // ── ⚙ Скорость, Э4 (04.11, docs/performance-plan.md) ──
  // Индексы горячих запросов: лента/счётчики чата и отчётные выборки по
  // времени сканировали таблицы целиком (124 тыс. сообщений, 95 тыс.
  // строк аудита). Архивные таблицы — приёмники ночного переноса
  // старья (runArchiveSweep): той же формы, без ограничений.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at);
  CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id) WHERE chat_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_messages_recipient ON messages(recipient_id) WHERE recipient_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at)`);
  // ── ⚙ Скорость, хвост 09.11: /api/exceptions дёргается каждым тиком
  // диспетчерской и сканировал trips/orders целиком (p50 415 мс).
  // Актуальные рейсы ищутся по ends_at, возвраты — частичным индексом
  // (строк с returned_at единицы на тысячи заявок).
  db.exec(`CREATE INDEX IF NOT EXISTS idx_trips_ends ON trips(ends_at);
  CREATE INDEX IF NOT EXISTS idx_orders_returned ON orders(returned_at) WHERE returned_at IS NOT NULL`);
  db.exec(`CREATE TABLE IF NOT EXISTS messages_archive AS SELECT * FROM messages WHERE 0`);
  db.exec(`CREATE TABLE IF NOT EXISTS audit_log_archive AS SELECT * FROM audit_log WHERE 0`);
  // Назначение поверх диспозиции (заявка Базуева, решение руководителя
  // 04.11): пересменка/резерв и прочее НЕ-ремонт назначается с
  // обязательной причиной — причины копятся здесь и анализируются через
  // месяц (улучшают правила). Ремонт — жёсткий запрет с запросом
  // выпуска у ремзоны (remzona_release_requests).
  db.exec(`CREATE TABLE IF NOT EXISTS dispo_overrides (
    id TEXT PRIMARY KEY,
    order_id TEXT, vehicle_id TEXT NOT NULL,
    kind TEXT NOT NULL, dispo_ends_at TEXT,
    reason TEXT NOT NULL,
    created_by_name TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS remzona_release_requests (
    id TEXT PRIMARY KEY,
    vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
    order_id TEXT,
    need_by TEXT,
    note TEXT NOT NULL DEFAULT '',
    requested_by TEXT, requested_by_name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','done','declined')),
    resolution TEXT NOT NULL DEFAULT '',
    resolved_by_name TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    resolved_at TEXT
  );`);
  // ── Учёт затрат (03.11.2026, docs/costs-plan.md) ──
  // Категории — живой справочник (правит руководитель/админ, active
  // вместо удаления); kind — характер для будущего норматива ₽/км:
  // variable ложится на километры, fixed — на машино-дни.
  db.exec(`CREATE TABLE IF NOT EXISTS expense_categories (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL DEFAULT 'variable' CHECK(kind IN ('variable','fixed')),
    active INTEGER NOT NULL DEFAULT 1,
    sort INTEGER NOT NULL DEFAULT 0)`);
  // Журнал фактических затрат: одна запись — один расход. Сумма — как в
  // документе, vat говорит, включён ли НДС; привязки к машине/водителю/
  // рейсу необязательны; import_key — отпечаток строки выгрузки
  // (уникальный индекс молча глотает повторную загрузку того же файла).
  db.exec(`CREATE TABLE IF NOT EXISTS expenses (
    id TEXT PRIMARY KEY,
    spent_on TEXT NOT NULL,
    category_id TEXT NOT NULL REFERENCES expense_categories(id),
    amount REAL NOT NULL,
    vat INTEGER NOT NULL DEFAULT 1,
    vehicle_id TEXT REFERENCES vehicles(id),
    driver_id TEXT REFERENCES drivers(id),
    trip_id TEXT REFERENCES trips(id),
    supplier TEXT NOT NULL DEFAULT '',
    doc_ref TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'manual' CHECK(source IN ('manual','import','api')),
    import_key TEXT,
    created_by TEXT REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_expenses_day ON expenses(spent_on);
  CREATE INDEX IF NOT EXISTS idx_expenses_vehicle ON expenses(vehicle_id, spent_on);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_expenses_import
    ON expenses(import_key) WHERE import_key IS NOT NULL;`);
  // Коннектор «Дорожная сеть» (Dornet) — API-источник журнала затрат:
  // токен шифруется как у телематики, cid юрлица — в config_json.
  db.prepare(`INSERT OR IGNORE INTO integration_connectors(id,name,base_url)
    VALUES('dornet','Дорожная сеть (Dornet)','https://back.dornet.ru')`).run();
  // РН-Карт (Роснефть) — топливный процессинг: пароль шифруется,
  // логин ЛК и код договора (ISS…) — в config_json.
  db.prepare(`INSERT OR IGNORE INTO integration_connectors(id,name,base_url)
    VALUES('rncard','РН-Карт (Роснефть)','https://lkapi.rn-card.ru')`).run();
  // Природа статьи (принцип руководителя 03.11): goods — материал/
  // агрегат, service — услуга/работа. Шины ≠ шиномонтаж.
  ensure('expense_categories', 'nature', "TEXT NOT NULL DEFAULT 'service'");
  if (!db.prepare(`SELECT value FROM app_meta WHERE key='expense_categories_seed_v1'`).get()) {
    const seedCategory = db.prepare(`INSERT OR IGNORE INTO expense_categories(id,name,kind,sort,nature)
      VALUES(?,?,?,?,?)`);
    EXPENSE_CATEGORY_SEED.forEach(([id, name, kind, nature], index) =>
      seedCategory.run(id, name, kind, index, nature));
    db.prepare(`INSERT INTO app_meta(key,value) VALUES('expense_categories_seed_v1',datetime('now'))`).run();
  }
  // Справочник «как связаться с заказчиком» (заявка Дарьи Н из HELP DESK,
  // 03.11): канал связи (MAX-чат, почта, менеджер) ложится контактом в
  // карточку клиента. Данные — src/customer-contact-notes.json (без
  // паролей площадок — секретам в репозитории не место); матч имён —
  // нормализацией с отбросом форм собственности + подстрока; клиент,
  // которого нет в базе, пропускается с перечнем в логе.
  if (!db.prepare(`SELECT value FROM app_meta WHERE key='customer_contact_notes_seed_v1'`).get()) {
    try {
      const notes = JSON.parse(fs.readFileSync(
        new URL('./customer-contact-notes.json', import.meta.url), 'utf8'));
      const normName = value => String(value || '').toLowerCase().replace(/[«»"()]/g, ' ')
        .replace(/\b(ооо|оао|ао|зао|ип|тд|тк|мпк|спк|мпбк)\b/g, ' ').replace(/\s+/g, ' ').trim();
      const customers = db.prepare('SELECT name FROM customers').all();
      const byNorm = new Map(customers.map(c => [normName(c.name), c.name]));
      const exists = db.prepare(`SELECT 1 FROM customer_contacts
        WHERE customer_name=? AND full_name=?`);
      const insertContact = db.prepare(`INSERT INTO customer_contacts(id,customer_name,
        full_name,position,note) VALUES(?,?,?,?,?)`);
      let added = 0;
      const missed = [];
      for (const item of notes) {
        const n = normName(item.customer);
        // Точный матч, иначе подстрочный: обе стороны не короче 6 знаков
        // (в базе живут обрубки вроде «пен» — им чужие контакты не
        // достаются), из кандидатов берётся самый длинный.
        const candidates = customers.filter(c => {
          const cn = normName(c.name);
          if (!cn || !n || Math.min(cn.length, n.length) < 6) return false;
          return cn.includes(n) || n.includes(cn);
        }).sort((a, b) => normName(b.name).length - normName(a.name).length);
        const found = byNorm.get(n) || candidates[0]?.name;
        if (!found) { missed.push(item.customer); continue; }
        const fullName = String(item.name || item.channel || '').trim().slice(0, 120);
        if (!fullName || exists.get(found, fullName)) continue;
        insertContact.run(randomUUID(), found, fullName,
          String(item.channel || '').trim().slice(0, 80),
          String(item.extra || '').trim().slice(0, 500));
        added += 1;
      }
      db.prepare(`INSERT INTO app_meta(key,value) VALUES('customer_contact_notes_seed_v1',?)`)
        .run(JSON.stringify({ at: new Date().toISOString(), added, missed }));
      console.log(`Справочник связи с заказчиками: добавлено ${added} контактов` +
        (missed.length ? `; не найдены клиенты: ${missed.join(', ')}` : ''));
    } catch (error) { console.error('посев справочника связи:', error.message); }
  }
  // Разовая миграция «агрегат ≠ работа» (03.11): на базах, посеянных
  // первым списком, статья «Ремонт и запчасти» делится на «Запчасти»
  // (материал) и «Ремонт (работы)» (услуга), появляется «Шиномонтаж»;
  // уже загруженные записи Dornet перевешиваются по природе услуги.
  if (!db.prepare(`SELECT value FROM app_meta WHERE key='expense_categories_nature_v1'`).get()) {
    const insertCategory = db.prepare(`INSERT OR IGNORE INTO expense_categories(id,name,kind,sort,nature)
      VALUES(?,?,?,?,?)`);
    EXPENSE_CATEGORY_SEED.forEach(([id, name, kind, nature], index) =>
      insertCategory.run(id, name, kind, index, nature));
    // Природа и порядок — по посеву; имя правим только нетронутое
    // («Ремонт и запчасти» → «Ремонт (работы)»), ручные правки целы.
    const align = db.prepare(`UPDATE expense_categories SET nature=?, sort=? WHERE id=?`);
    EXPENSE_CATEGORY_SEED.forEach(([id, , , nature], index) => align.run(nature, index, id));
    db.prepare(`UPDATE expense_categories SET name='Ремонт (работы)'
      WHERE id='repair' AND name='Ремонт и запчасти'`).run();
    const moved = db.prepare(`UPDATE expenses SET category_id='tirefit'
      WHERE category_id='tires' AND import_key LIKE 'dornet:tirefitting:%'`).run().changes;
    const movedStore = db.prepare(`UPDATE expenses SET category_id='parts'
      WHERE category_id='repair' AND import_key LIKE 'dornet:store:%'`).run().changes;
    db.prepare(`INSERT INTO app_meta(key,value) VALUES('expense_categories_nature_v1',?)`)
      .run(JSON.stringify({ at: new Date().toISOString(), tirefit: moved, parts: movedStore }));
    if (moved || movedStore) {
      console.log(`Затраты: шиномонтаж отделён от шин (${moved}), расходники → запчасти (${movedStore})`);
    }
  }
  // ЦФО статьи (блок 3 «Слияния», 07.11): владелец затраты по структуре
  // СТ; новые статьи «Эвакуация ТС» и «Пропуск, ГЛОНАСС»; эвакуация из
  // Dornet перевешивается из «Прочего». Ручная разметка не трогается —
  // ставится только пустая.
  ensure('expense_categories', 'cfo', "TEXT NOT NULL DEFAULT ''");
  if (!db.prepare(`SELECT value FROM app_meta WHERE key='expense_categories_cfo_v1'`).get()) {
    const insertCategory = db.prepare(`INSERT OR IGNORE INTO expense_categories(id,name,kind,sort,nature)
      VALUES(?,?,?,?,?)`);
    EXPENSE_CATEGORY_SEED.forEach(([id, name, kind, nature], index) =>
      insertCategory.run(id, name, kind, index, nature));
    const mark = db.prepare(`UPDATE expense_categories SET cfo=? WHERE id=? AND cfo=''`);
    for (const [id, cfo] of Object.entries(CATEGORY_CFO_SEED)) mark.run(cfo, id);
    db.prepare(`UPDATE expense_categories SET cfo='staff' WHERE cfo=''`).run();
    const evac = db.prepare(`UPDATE expenses SET category_id='evac'
      WHERE category_id='other' AND import_key LIKE 'dornet:tow:%'`).run().changes;
    db.prepare(`INSERT INTO app_meta(key,value) VALUES('expense_categories_cfo_v1',?)`)
      .run(JSON.stringify({ at: new Date().toISOString(), evac }));
    if (evac) console.log(`Затраты: эвакуация Dornet отделена от «Прочего» (${evac})`);
  }
}

// Справочник адресов из выгрузки 1С «АДРЕС.xlsx»: 611 пунктов с геозонами
// и координатами. Плановое расстояние от базы (Пенза) считается при сиде;
// повторный запуск дозаливает только новые коды (INSERT OR IGNORE).
function seedAddresses(db) {
  const zoneByName = Object.fromEntries(
    db.prepare('SELECT id,name FROM zones').all().map(row => [row.name, row.id]));
  const insert = db.prepare(`INSERT OR IGNORE INTO addresses(
    id,external_code,name,address,region,zone_id,latitude,longitude,base_distance_km)
    VALUES(?,?,?,?,?,?,?,?,?)`);
  const backfillRegion = db.prepare(`UPDATE addresses SET region=?
    WHERE external_code=? AND region=''`);
  for (const item of addressesData) {
    insert.run(randomUUID(), item.code, item.name, item.address, item.region || '',
      zoneByName[item.zone] || null, item.lat, item.lon,
      roadKm(item.lat, item.lon, BASE_POINT.lat, BASE_POINT.lon));
    if (item.region) backfillRegion.run(item.region, item.code);
  }
}

// Бэкфилл порожних подгонов по истории: для каждого рейса — расстояние
// от точки выгрузки предыдущего рейса сцепки до пункта погрузки текущего.
// Имя зоны резолвится в центр зоны, пункт — в адрес справочника; без
// координат empty_km остаётся NULL («неизвестно», не ноль). Однократно.
function backfillEmptyKm(db) {
  if (db.prepare(`SELECT 1 FROM app_meta WHERE key='empty_km_backfill_v1'`).get()) return;
  const cache = new Map();
  const resolvePoint = text => {
    const needle = String(text || '').trim();
    if (needle.length < 2) return null;
    if (cache.has(needle)) return cache.get(needle);
    const found = db.prepare(`SELECT latitude,longitude FROM zones
        WHERE name=? COLLATE NOCASE AND latitude IS NOT NULL`).get(needle)
      || db.prepare(`SELECT latitude,longitude FROM addresses
        WHERE name=? COLLATE NOCASE AND latitude IS NOT NULL LIMIT 1`).get(needle)
      || db.prepare(`SELECT latitude,longitude FROM addresses
        WHERE name LIKE ? AND latitude IS NOT NULL LIMIT 1`).get(`${needle}%`)
      || db.prepare(`SELECT latitude,longitude FROM addresses
        WHERE name LIKE ? AND latitude IS NOT NULL LIMIT 1`).get(`%${needle}%`)
      || null;
    cache.set(needle, found);
    return found;
  };
  const update = db.prepare('UPDATE trips SET empty_km=? WHERE id=? AND empty_km IS NULL');
  for (const vehicle of db.prepare('SELECT id FROM vehicles').all()) {
    const trips = db.prepare(`SELECT t.id,t.from_point,t.to_point,zf.name from_zone,zt.name to_zone
      FROM trips t JOIN zones zf ON zf.id=t.from_zone_id JOIN zones zt ON zt.id=t.to_zone_id
      WHERE t.vehicle_id=? AND t.status<>'rejected' ORDER BY t.starts_at`).all(vehicle.id);
    for (let index = 1; index < trips.length; index += 1) {
      const origin = resolvePoint(trips[index - 1].to_point || trips[index - 1].to_zone);
      const target = resolvePoint(trips[index].from_point || trips[index].from_zone);
      if (!origin || !target) continue;
      update.run(roadKm(origin.latitude, origin.longitude, target.latitude, target.longitude),
        trips[index].id);
    }
  }
  db.prepare(`INSERT OR IGNORE INTO app_meta(key,value) VALUES('empty_km_backfill_v1','1')`).run();
}

function seed(db, admin, options) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const putSetting = db.prepare('INSERT OR IGNORE INTO settings(key,value_json) VALUES(?,?)');
    for (const [key, value] of Object.entries(defaultSettings)) putSetting.run(key, asJson(value));
    if (options.initialAllowedSubnets?.length &&
        !db.prepare(`SELECT 1 FROM app_meta WHERE key='network_access_initialized'`).get()) {
      const allowedSubnets = normalizeAllowedSubnets(options.initialAllowedSubnets);
      db.prepare(`UPDATE settings SET value_json=?,updated_at=CURRENT_TIMESTAMP WHERE key='networkAccess'`)
        .run(asJson({ allowedSubnets }));
      db.prepare(`INSERT INTO app_meta(key,value) VALUES('network_access_initialized','1')`).run();
    }

    const putZone = db.prepare('INSERT OR IGNORE INTO zones(id,name,color,sort_order) VALUES(?,?,?,?)');
    zones.forEach(([name, color], index) => putZone.run(randomUUID(), name, color, index));

    // Миграция палитры зон (v22): заменяем только прежние дефолтные цвета любого
    // поколения, изменённые администратором значения не трогаем. Идемпотентно по app_meta.
    if (!db.prepare(`SELECT 1 FROM app_meta WHERE key='zone_palette_v22'`).get()) {
      const updateColor = db.prepare('UPDATE zones SET color=? WHERE name=? AND color=?');
      zones.forEach(([name, color]) => {
        for (const legacy of legacyZoneColors[name] || []) updateColor.run(color, name, legacy);
      });
      db.prepare(`INSERT OR IGNORE INTO app_meta(key,value) VALUES('zone_palette_v22','1')`).run();
    }

    const putType = db.prepare('INSERT OR IGNORE INTO vehicle_types(id,name) VALUES(?,?)');
    vehicleTypes.forEach(name => putType.run(randomUUID(), name));

    const zoneId = name => db.prepare('SELECT id FROM zones WHERE name=?').get(name).id;
    const typeId = name => db.prepare('SELECT id FROM vehicle_types WHERE name=?').get(name).id;

    // Координаты и алиасы геозон обновляются при каждом открытии БД, а не только при первом
    // засеве: справочник городов пополняется по мере новых выгрузок 1С и должен доезжать
    // до уже работающих установок. INSERT OR IGNORE не трогает добавленные администратором.
    const updateZoneGeo = db.prepare('UPDATE zones SET latitude=?,longitude=? WHERE id=?');
    const putAlias = db.prepare('INSERT OR IGNORE INTO zone_aliases(id,zone_id,alias) VALUES(?,?,?)');
    for (const [name, metadata] of Object.entries(zoneMetadata)) {
      const id = zoneId(name);
      updateZoneGeo.run(metadata.latitude, metadata.longitude, id);
      metadata.aliases.forEach(alias => putAlias.run(randomUUID(), id, alias));
    }

    const putRate = db.prepare(`
      INSERT OR IGNORE INTO route_rates(id,from_zone_id,to_zone_id,distance_km,default_rate_vat)
      VALUES(?,?,?,?,?)`);
    distances.forEach(([from, to, km, rate]) =>
      putRate.run(randomUUID(), zoneId(from), zoneId(to), km, rate));

    if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
      db.prepare(`
        INSERT INTO users(id,username,full_name,password_hash,role,roles)
        VALUES(?,?,?,?, 'admin', '["admin"]')`
      ).run(randomUUID(), admin.username, admin.fullName, hashPassword(admin.password));
    }
    applyTk20Seed(db, zoneId, typeId);

    const mappings = [
      ['vehicles', 'Catalog_ТранспортныеСредства', 'pull',
        { externalId: 'Ref_Key', plate: 'Description', driverName: 'Водитель', trailerPlate: 'Прицеп' }],
      ['customers', 'Catalog_Контрагенты', 'pull',
        { externalId: 'Ref_Key', name: 'Description' }],
      ['orders', 'Document_ЗаявкаНаПеревозку', 'both',
        { externalId: 'Ref_Key', customerName: 'Контрагент_Description', fromZone: 'ЗонаОтправления',
          toZone: 'ЗонаНазначения', rateVat: 'Сумма', windowFrom: 'ДатаПогрузки',
          windowTo: 'ДатаДоставки', status: 'Статус', temperatureMode: 'ТемпературныйРежим',
          bodyType: 'ТипКузова', idempotencyKey: 'IntegrationKey' }],
      ['trips', 'Document_Рейс', 'both',
        { externalId: 'Ref_Key', vehicle: 'ТранспортноеСредство_Key',
          customerName: 'Контрагент_Description', fromZone: 'ЗонаОтправления',
          toZone: 'ЗонаНазначения', startsAt: 'ДатаНачала', endsAt: 'ДатаОкончания',
          distanceKm: 'Расстояние', revenueVat: 'Сумма', status: 'Статус',
          temperatureMode: 'ТемпературныйРежим', bodyType: 'ТипКузова',
          idempotencyKey: 'IntegrationKey' }]
    ];
    const putMapping = db.prepare(`
      INSERT OR IGNORE INTO integration_mappings(entity,entity_set,direction,field_map_json)
      VALUES(?,?,?,?)`);
    mappings.forEach(row => putMapping.run(row[0], row[1], row[2], asJson(row[3])));
    if (db.prepare(`SELECT value FROM app_meta WHERE key='odata_mapping_version'`).get()?.value !== '2') {
      const updateMapping = db.prepare(`UPDATE integration_mappings
        SET entity_set=?,direction=?,field_map_json=?,updated_at=CURRENT_TIMESTAMP WHERE entity=?`);
      for (const row of mappings) updateMapping.run(row[1], row[2], asJson(row[3]), row[0]);
      db.prepare(`INSERT INTO app_meta(key,value) VALUES('odata_mapping_version','2')
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run();
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function applyTk20Seed(db, zoneId, typeId) {
  if (db.prepare(`SELECT 1 FROM app_meta WHERE key='tk20_seed_version' AND value=?`).get(String(tk20Data.version))) {
    return;
  }

  const general = { ...defaultSettings.general, horizonStart: tk20Data.horizonStart };
  const updateSetting = db.prepare(`INSERT INTO settings(key,value_json,updated_at)
    VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET
    value_json=excluded.value_json,updated_at=CURRENT_TIMESTAMP`);
  updateSetting.run('general', asJson(general));
  updateSetting.run('calculation', asJson(defaultSettings.calculation));
  updateSetting.run('orderOptions', asJson(defaultSettings.orderOptions));

  const legacyTrips = db.prepare(`SELECT COUNT(*) count FROM trips
    WHERE external_id IS NULL AND starts_at>='2026-08-01' AND starts_at<'2026-09-01'`).get().count;
  const totalTrips = db.prepare('SELECT COUNT(*) count FROM trips').get().count;
  if (totalTrips === 12 && legacyTrips === 12) db.prepare('DELETE FROM trips').run();

  const putVehicleCompatible = db.prepare(`INSERT INTO vehicles(
      id,plate,type_id,driver_name,trailer_plate,zone_id,status)
    VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(plate) DO UPDATE SET type_id=excluded.type_id,driver_name=excluded.driver_name,
      trailer_plate=excluded.trailer_plate,updated_at=CURRENT_TIMESTAMP`);
  for (const vehicle of tk20Data.vehicles) {
    putVehicleCompatible.run(
      randomUUID(), vehicle.p, typeId(vehicle.t), vehicle.d || '', vehicle.trailer || '',
      zoneId(vehicle.zone || 'Дом'), normalizeVehicleStatus(vehicle.status));
  }

  const incomingPlates = new Set(tk20Data.vehicles.map(vehicle => vehicle.p.toLocaleLowerCase('ru-RU')));
  if (totalTrips === 12 && legacyTrips === 12) {
    for (const vehicle of db.prepare('SELECT id,plate FROM vehicles').all()) {
      if (!incomingPlates.has(vehicle.plate.toLocaleLowerCase('ru-RU')) &&
          !db.prepare('SELECT 1 FROM trips WHERE vehicle_id=? LIMIT 1').get(vehicle.id)) {
        db.prepare('DELETE FROM vehicles WHERE id=?').run(vehicle.id);
      }
    }
  }

  const findCustomer = db.prepare(`SELECT id FROM customers
    WHERE name=? AND from_zone_id=? AND to_zone_id=? LIMIT 1`);
  const putCustomer = db.prepare(`INSERT INTO customers(
    id,name,from_zone_id,to_zone_id,trip_count,average_rate_vat,trips_per_month)
    VALUES(?,?,?,?,?,?,?)`);
  const updateCustomer = db.prepare(`UPDATE customers SET trip_count=?,average_rate_vat=?,
    trips_per_month=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`);
  for (const [name, from, to, count, rate, tripsPerMonth] of tk20Data.customers) {
    const fromId = zoneId(from);
    const toId = zoneId(to);
    const current = findCustomer.get(name, fromId, toId);
    if (current) updateCustomer.run(count || 0, rate || 0, tripsPerMonth || 0, current.id);
    else putCustomer.run(randomUUID(), name, fromId, toId, count || 0, rate || 0, tripsPerMonth || 0);
  }

  const adminId = db.prepare('SELECT id FROM users ORDER BY created_at LIMIT 1').get().id;
  const findVehicle = db.prepare('SELECT id FROM vehicles WHERE plate=? COLLATE NOCASE');
  const putTrip = db.prepare(`INSERT INTO trips(
    id,vehicle_id,customer_name,from_zone_id,to_zone_id,starts_at,ends_at,
    distance_km,revenue_vat,status,external_id,source_system,created_by,updated_by)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(external_id) DO NOTHING`);
  const horizon = Date.parse(`${tk20Data.horizonStart}T00:00:00.000Z`);
  tk20Data.trips.forEach((row, index) => {
    const [plate, from, to, startDay, durationDays, distance, revenue, customer, status] = row;
    const startsAt = new Date(horizon + Number(startDay) * 86_400_000).toISOString();
    const endsAt = new Date(horizon + (Number(startDay) + Number(durationDays)) * 86_400_000).toISOString();
    putTrip.run(
      randomUUID(), findVehicle.get(plate).id, customer || '', zoneId(from), zoneId(to),
      startsAt, endsAt, Number(distance || 0), Number(revenue || 0), normalizeTripStatus(status),
      `html-tk20:J${index}`, 'html-tk20', adminId, adminId);
  });

  db.prepare(`INSERT INTO app_meta(key,value) VALUES('tk20_seed_version',?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(tk20Data.version));
  db.prepare(`INSERT INTO app_meta(key,value) VALUES('tk20_source_sha256',?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(tk20Data.sourceSha256);
}

function normalizeTripStatus(status) {
  return ({ unl: 'unloaded', pay: 'paid', rej: 'rejected' })[status] || status || 'plan';
}

function normalizeVehicleStatus(status) {
  return ({ rep: 'repair', nodrv: 'no_driver' })[status] || status || 'work';
}

// Следующий номер заявки из сквозного счётчика системы.
// Номер маршрута конструктора: М-101, М-102… — сквозной счётчик.
export function nextRouteNo(db) {
  const row = db.prepare(`SELECT value FROM app_meta WHERE key='route_no_seq'`).get();
  const next = row ? Number(row.value) + 1 : 101;
  db.prepare(`INSERT INTO app_meta(key,value) VALUES('route_no_seq',?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(next));
  return `М-${next}`;
}

export function nextOrderNo(db) {
  const sequence = Number(db.prepare(
    `SELECT value FROM app_meta WHERE key='order_no_seq'`).get()?.value || 1000) + 1;
  db.prepare(`INSERT INTO app_meta(key,value) VALUES('order_no_seq',?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(sequence));
  return String(sequence);
}

export function settingsObject(db) {
  return Object.fromEntries(db.prepare('SELECT key,value_json FROM settings').all()
    .map(row => [row.key, JSON.parse(row.value_json)]));
}

export function audit(db, user, action, entity, entityId, details = {}, ip = '') {
  db.prepare(`INSERT INTO audit_log(id,user_id,action,entity,entity_id,details_json,ip)
    VALUES(?,?,?,?,?,?,?)`).run(
    randomUUID(), user?.id || null, action, entity, entityId || null, asJson(details), ip);
}

export function queueOutbox(db, entity, entityId, operation, payload, automatic = false) {
  const existing = db.prepare(`SELECT * FROM outbox
    WHERE entity=? AND entity_id=? AND status IN ('pending_approval','approved')
    ORDER BY created_at DESC LIMIT 1`).get(entity, entityId);
  if (existing) {
    if (existing.operation === 'create' && operation === 'delete') {
      db.prepare(`UPDATE outbox SET status='cancelled',last_error='Локальное создание отменено до отправки',
        updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(existing.id);
      return existing.id;
    }
    const effectiveOperation = existing.operation === 'create' ? 'create' : operation;
    db.prepare(`UPDATE outbox SET operation=?,payload_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
      .run(effectiveOperation, asJson(payload), existing.id);
    return existing.id;
  }
  const id = randomUUID();
  db.prepare(`INSERT INTO outbox(
    id,entity,entity_id,operation,payload_json,idempotency_key,status)
    VALUES(?,?,?,?,?,?,?)`).run(
    id, entity, entityId, operation, asJson(payload),
    `${entity}:${entityId}:${operation}:${Date.now()}`, automatic ? 'approved' : 'pending_approval');
  return id;
}
