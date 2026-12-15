// Integration tests for hand-over, search, dashboard, concurrency and HTTP hardening.
// Real PostgreSQL (TEST_DATABASE_URL, disposable). Run with --test-concurrency=1 (see package.json).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

const DB = process.env.TEST_DATABASE_URL;
if (!DB || /neon\.tech|render\.com/.test(DB)) throw new Error('Set TEST_DATABASE_URL to a disposable local database.');
Object.assign(process.env, { DATABASE_URL: DB, NODE_ENV: 'test', OPERATOR_LOGIN_PASSWORD: 'release-test-password', SESSION_SECRET: 'release-test-secret-'.padEnd(48, 'y'), ESP32_API_KEY: 'release-device-key', APP_TIMEZONE: 'Asia/Kolkata', PICKUP_OVERDUE_DAYS: '3' });

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { pool } = require('../src/db') as typeof import('../src/db');
let server: Server; let base = ''; let cookie = '';
async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) as any, headers: res.headers };
}
async function register(reg: string, trk: string, paymentType = 'PREPAID') {
  const r = await call('POST', '/api/parcels', { registrationNo: reg, studentName: 'Test Student', trackingId: trk, paymentType });
  assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.parcel_id as string;
}
async function freeCompartments(): Promise<string[]> {
  const slots = (await call('GET', '/api/slots')).body;
  return slots.flatMap((s: any) => s.compartments.filter((c: any) => c.occupancyStatus === 'EMPTY').map((c: any) => c.compartmentId));
}

before(async () => {
  await pool.query(readFileSync(join(__dirname, 'schema.sql'), 'utf8'));
  const app = (require('../src/server') as typeof import('../src/server')).default;
  server = app.listen(0); await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await call('POST', '/api/auth/login', { password: 'release-test-password' });
  cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
});
after(async () => { server?.close(); await pool.end(); });

test('new routes require an operator session', async () => {
  const saved = cookie; cookie = '';
  for (const [m, p] of [['GET', '/api/dashboard'], ['GET', '/api/parcels'], ['POST', '/api/parcels/00000000-0000-4000-8000-000000000000/collect']] as const) {
    assert.equal((await call(m, p, m === 'POST' ? {} : undefined)).status, 401, `${m} ${p}`);
  }
  cookie = saved;
});

test('hand-over: validation, ownership, success, and no double pickup', async () => {
  const id = await register('HO100', 'HO-TRK-1');
  const comp = (await freeCompartments())[0];
  assert.equal((await call('POST', `/api/parcels/${id}/collect`, { registrationNo: 'HO100', idChecked: true })).status, 409, 'not stored yet');
  assert.equal((await call('POST', `/api/parcels/${id}/store`, { compartmentId: comp })).status, 200);
  assert.equal((await call('POST', `/api/parcels/${id}/collect`, { registrationNo: 'HO100' })).status, 400, 'ID check must be confirmed');
  assert.equal((await call('POST', `/api/parcels/${id}/collect`, { registrationNo: 'OTHER1', idChecked: true })).status, 409, 'wrong student');
  assert.equal((await call('POST', `/api/parcels/not-a-uuid/collect`, { registrationNo: 'HO100', idChecked: true })).status, 400);
  const light = await call('POST', `/api/parcels/${id}/retrieve`);
  assert.equal(light.status, 202);

  const ok = await call('POST', `/api/parcels/${id}/collect`, { registrationNo: 'ho100', idChecked: true });
  assert.equal(ok.status, 200); assert.equal(ok.body.status, 'COLLECTED');
  assert.equal((await call('POST', `/api/parcels/${id}/collect`, { registrationNo: 'HO100', idChecked: true })).status, 409, 'second pickup rejected');

  const p = await pool.query('SELECT parcel_status, collected_at FROM parcels WHERE parcel_id=$1', [id]);
  assert.equal(p.rows[0].parcel_status, 'COLLECTED'); assert.ok(p.rows[0].collected_at);
  assert.equal((await pool.query('SELECT occupancy_status FROM compartments WHERE compartment_id=$1', [comp])).rows[0].occupancy_status, 'EMPTY');
  assert.equal((await pool.query('SELECT command_status FROM hardware_commands WHERE command_id=$1', [light.body.commandId])).rows[0].command_status, 'FAILED', 'stale light command closed');
  const device = await call('GET', '/api/device/commands/next', undefined, { 'x-device-key': 'release-device-key' });
  assert.equal(device.body.command, null, 'locker is not asked to light an empty compartment');
  assert.equal((await pool.query("SELECT COUNT(*)::int n FROM activity_logs WHERE parcel_id=$1 AND event_type='PARCEL_REMOVED'", [id])).rows[0].n, 1);
});

test('hand-over of a cash-on-delivery parcel requires and records payment', async () => {
  const id = await register('COD200', 'COD-TRK-1', 'COD');
  assert.equal((await call('POST', `/api/parcels/${id}/store`, { compartmentId: (await freeCompartments())[0] })).status, 200);
  const refused = await call('POST', `/api/parcels/${id}/collect`, { registrationNo: 'COD200', idChecked: true });
  assert.equal(refused.status, 409); assert.match(refused.body.error, /cash-on-delivery/);
  assert.equal((await pool.query('SELECT parcel_status FROM parcels WHERE parcel_id=$1', [id])).rows[0].parcel_status, 'STORED', 'refusal changes nothing');
  const ok = await call('POST', `/api/parcels/${id}/collect`, { registrationNo: 'COD200', idChecked: true, paymentReceived: true });
  assert.equal(ok.status, 200); assert.equal(ok.body.paymentRecorded, true);
  assert.equal((await pool.query('SELECT payment_status FROM parcels WHERE parcel_id=$1', [id])).rows[0].payment_status, 'PAID');
});

test('concurrency: 8 simultaneous hand-overs of one parcel record exactly one pickup', async () => {
  const id = await register('RACE300', 'RACE-TRK-1');
  await call('POST', `/api/parcels/${id}/store`, { compartmentId: (await freeCompartments())[0] });
  const results = await Promise.all(Array.from({ length: 8 }, () => call('POST', `/api/parcels/${id}/collect`, { registrationNo: 'RACE300', idChecked: true })));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409, 409, 409, 409, 409, 409, 409]);
  assert.equal((await pool.query("SELECT COUNT(*)::int n FROM activity_logs WHERE parcel_id=$1 AND event_type='PARCEL_REMOVED'", [id])).rows[0].n, 1);
});

test('concurrency: two parcels racing for one compartment — only one is stored there', async () => {
  const a = await register('RACE400', 'RACE-TRK-A'), b = await register('RACE401', 'RACE-TRK-B');
  const comp = (await freeCompartments())[0];
  const results = await Promise.all([a, b, a, b].map(id => call('POST', `/api/parcels/${id}/store`, { compartmentId: comp })));
  assert.equal(results.filter(r => r.status === 200).length, 1, JSON.stringify(results.map(r => r.status)));
  assert.equal((await pool.query("SELECT COUNT(*)::int n FROM parcels WHERE compartment_id=$1 AND parcel_status='STORED'", [comp])).rows[0].n, 1);
});

test('search: by tracking ID, registration number, name; status filter; pagination; wildcard safety', async () => {
  for (let i = 0; i < 25; i++) await register(`PG${String(i).padStart(3, '0')}`, `PAGE-${String(i).padStart(3, '0')}`);
  const page1 = await call('GET', '/api/parcels?q=PAGE-&pageSize=10');
  assert.equal(page1.status, 200); assert.equal(page1.body.total, 25); assert.equal(page1.body.items.length, 10);
  const page3 = await call('GET', '/api/parcels?q=PAGE-&pageSize=10&page=3');
  assert.equal(page3.body.items.length, 5);
  const ids = new Set([...page1.body.items, ...(await call('GET', '/api/parcels?q=PAGE-&pageSize=10&page=2')).body.items, ...page3.body.items].map((p: any) => p.parcel_id));
  assert.equal(ids.size, 25, 'pages do not overlap');
  assert.equal((await call('GET', '/api/parcels?q=pg007')).body.items[0].tracking_id, 'PAGE-007', 'case-insensitive registration match');
  assert.equal((await call('GET', '/api/parcels?q=Test%20Student&pageSize=1')).body.items.length, 1, 'name search');
  assert.equal((await call('GET', '/api/parcels?q=%25')).body.total, 0, '% is matched literally, not as a wildcard');
  const stored = await call('GET', '/api/parcels?status=COLLECTED');
  assert.ok(stored.body.items.every((p: any) => p.parcel_status === 'COLLECTED') && stored.body.total >= 3);
  assert.equal((await call('GET', '/api/parcels?status=LOST')).status, 400);
  assert.equal((await call('GET', '/api/parcels?pageSize=500')).status, 400, 'page size is bounded');
});

test('dashboard: figures match the database', async () => {
  // One parcel stored 5 days ago -> overdue (threshold 3 days).
  const old = await register('OLD500', 'OLD-TRK-1');
  await call('POST', `/api/parcels/${old}/store`, { compartmentId: (await freeCompartments())[0] });
  await pool.query("UPDATE parcels SET stored_at = NOW() - INTERVAL '5 days' WHERE parcel_id=$1", [old]);
  const d = await call('GET', '/api/dashboard');
  assert.equal(d.status, 200);
  const q = (await pool.query(`SELECT COUNT(*) FILTER (WHERE parcel_status='STORED')::int stored, COUNT(*) FILTER (WHERE parcel_status='REGISTERED')::int reg,
      COUNT(*) FILTER (WHERE parcel_status='COLLECTED')::int col FROM parcels`)).rows[0];
  assert.equal(d.body.parcels.awaitingPickup, q.stored);
  assert.equal(d.body.parcels.awaitingStorage, q.reg);
  assert.equal(d.body.parcels.collectedToday, q.col);
  assert.equal(d.body.parcels.overdue, 1);
  assert.equal(d.body.compartments.total, 6);
  assert.equal(d.body.compartments.occupied + d.body.compartments.available + d.body.compartments.outOfService, 6);
  assert.equal(d.body.compartments.occupied, q.stored);
  assert.equal(d.body.recent.length, 10);
  assert.ok(['REGISTERED', 'STORED', 'COLLECTED'].includes(d.body.recent[0].kind));
  assert.equal(d.body.timezone, 'Asia/Kolkata'); assert.equal(d.body.overdueAfterDays, 3);
});

test('dashboard counts an inactive slot as out of service', async () => {
  await pool.query("UPDATE slots SET slot_status='INACTIVE' WHERE slot_no=3");
  const d = await call('GET', '/api/dashboard');
  assert.ok(d.body.compartments.outOfService >= 1);
  await pool.query("UPDATE slots SET slot_status='ACTIVE' WHERE slot_no=3");
});

test('cross-site POSTs are blocked; same-origin and device calls are not', async () => {
  const evil = await call('POST', '/api/parcels', { registrationNo: 'X9', studentName: 'X', trackingId: 'EVIL-1', paymentType: 'PREPAID' }, { origin: 'https://evil.example' });
  assert.equal(evil.status, 403);
  const same = await call('POST', '/api/parcels', { registrationNo: 'X9', studentName: 'X', trackingId: 'SAME-1', paymentType: 'PREPAID' }, { origin: base });
  assert.equal(same.status, 201);
  const dev = await call('GET', '/api/device/commands/next', undefined, { 'x-device-key': 'release-device-key' });
  assert.equal(dev.status, 200);
});

const dev = { 'x-device-key': 'release-device-key' };

test('locker health: online right after a poll, offline once polls stop', async () => {
  await call('GET', '/api/device/commands/next', undefined, dev);
  let d = (await call('GET', '/api/dashboard')).body.locker;
  assert.deepEqual([d.configured, d.online], [true, true]);
  await pool.query("UPDATE hardware_devices SET last_seen_at = NOW() - INTERVAL '2 minutes'");
  d = (await call('GET', '/api/dashboard')).body.locker;
  assert.equal(d.online, false, 'a stale last_seen_at means offline, whatever device_status says');
  assert.equal(d.offlineAfterSeconds, 15);
});

test('light command status is visible to the desk: PENDING -> ACKNOWLEDGED -> EXECUTED', async () => {
  const id = await register('LT600', 'LT-TRK-1');
  await call('POST', `/api/parcels/${id}/store`, { compartmentId: (await freeCompartments())[0] });
  const cmd = (await call('POST', `/api/parcels/${id}/retrieve`)).body.commandId;
  assert.equal((await call('GET', `/api/parcels/commands/${cmd}`)).body.status, 'PENDING');
  const polled = (await call('GET', '/api/device/commands/next', undefined, dev)).body.command;
  assert.equal(polled.command_id, cmd);
  assert.equal((await call('GET', `/api/parcels/commands/${cmd}`)).body.status, 'ACKNOWLEDGED');
  await call('POST', `/api/device/commands/${cmd}/result`, { result: 'EXECUTED' }, dev);
  const s = (await call('GET', `/api/parcels/commands/${cmd}`)).body;
  assert.equal(s.status, 'EXECUTED'); assert.ok(s.completedAt);
  assert.equal((await call('GET', '/api/parcels/commands/not-a-uuid')).status, 400);
  assert.equal((await call('GET', '/api/parcels/commands/00000000-0000-4000-8000-000000000000')).status, 404);
});

test('desk hand-over while the locker is lighting the compartment does not break the ESP32 report', async () => {
  const id = await register('LT700', 'LT-TRK-2');
  await call('POST', `/api/parcels/${id}/store`, { compartmentId: (await freeCompartments())[0] });
  const cmd = (await call('POST', `/api/parcels/${id}/retrieve`)).body.commandId;
  await call('GET', '/api/device/commands/next', undefined, dev); // ESP32 picked it up: ACKNOWLEDGED
  assert.equal((await call('POST', `/api/parcels/${id}/collect`, { registrationNo: 'LT700', idChecked: true })).status, 200);
  const report = await call('POST', `/api/device/commands/${cmd}/result`, { result: 'EXECUTED' }, dev);
  assert.equal(report.status, 200, 'firmware can still close its command');
});

test('locker sensor after a desk hand-over: rejected cleanly, nothing changes twice', async () => {
  const id = await register('LT800', 'LT-TRK-3');
  const comp = (await freeCompartments())[0];
  await call('POST', `/api/parcels/${id}/store`, { compartmentId: comp });
  const loc = (await pool.query('SELECT s.slot_no, c.compartment_no FROM compartments c JOIN slots s USING (slot_id) WHERE c.compartment_id=$1', [comp])).rows[0];
  await call('POST', `/api/parcels/${id}/collect`, { registrationNo: 'LT800', idChecked: true });
  const ev = await call('POST', '/api/device/events', { sourceEventKey: `after-desk-${id}`, slotNo: loc.slot_no, compartmentNo: loc.compartment_no }, dev);
  assert.equal(ev.status, 409);
  assert.equal((await pool.query("SELECT COUNT(*)::int n FROM activity_logs WHERE parcel_id=$1 AND event_type='PARCEL_REMOVED'", [id])).rows[0].n, 1);
});
