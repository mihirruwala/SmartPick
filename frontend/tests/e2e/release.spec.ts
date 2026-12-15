// Dashboard, operator hand-over, parcel search and registration -> storage hand-off, end to end
// against the real backend and a disposable PostgreSQL database.
import { test, expect, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { apiAs, signIn } from './helpers';

const uniq = () => Math.random().toString(36).slice(2, 7).toUpperCase();
const requireBackend = createRequire(join(import.meta.dirname, '..', '..', '..', 'backend', 'package.json'));
async function sql(text: string, params: unknown[] = []) {
  const { Client } = requireBackend('pg');
  const c = new Client({ connectionString: process.env.TEST_DATABASE_URL }); await c.connect();
  try { return (await c.query(text, params)).rows; } finally { await c.end(); }
}
const stat = (page: Page, label: string | RegExp) => page.locator('.stat-tile', { has: page.locator('.stat-label', { hasText: label }) }).locator('.stat-value');

async function registerViaUi(page: Page, reg: string, trk: string, cod = false) {
  const form = page.locator('form.form-grid').first();
  await form.getByLabel('Student name').fill('Test Student');
  await form.getByLabel('Registration number').fill(reg);
  await form.getByLabel('Tracking ID').fill(trk);
  if (cod) await form.getByLabel('Payment type').selectOption('COD');
  await form.getByRole('button', { name: /Add to parcel queue/ }).click();
  await expect(page.getByText(`Parcel ${trk} registered for ${reg}`)).toBeVisible();
}

test('register -> storage panel is pre-filled -> assign; dashboard and search update; state survives reload', async ({ page }) => {
  await signIn(page);
  await expect(stat(page, 'Registered today')).not.toBeEmpty();
  const before = Number(await stat(page, 'Registered today').textContent());
  const reg = `RL${uniq()}`, trk = `RL-${uniq()}`;
  await registerViaUi(page, reg, trk);
  // Hand-off: Assign storage loaded this student's registered parcel without retyping.
  await expect(page.locator('#storage-registration')).toHaveValue(reg);
  await page.getByLabel('Registered parcel').selectOption({ label: trk });
  await page.getByLabel('Available compartment').selectOption({ index: 1 });
  await page.getByRole('button', { name: /Assign parcel to compartment/ }).click();
  await expect(page.getByText(/Parcel stored in Slot/)).toBeVisible();
  await expect(stat(page, 'Registered today')).toHaveText(String(before + 1));
  await expect(page.locator('.activity-list li').first()).toContainText(trk);
  await page.locator('#parcel-search').fill(trk);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.locator('.data-table tbody tr')).toHaveCount(1);
  await expect(page.locator('.data-table tbody tr').first()).toContainText('STORED');
  await page.reload();
  await expect(page.locator('.compartment.occupied small', { hasText: trk })).toBeVisible();
  const db = await sql('SELECT parcel_status FROM parcels WHERE tracking_id=$1', [trk]);
  expect(db).toEqual([{ parcel_status: 'STORED' }]);
});

test('hand-over: needs ID confirmation, Escape cancels, double-click records one pickup, compartment freed', async ({ page }) => {
  await signIn(page);
  const reg = `HO${uniq()}`, trk = `HO-${uniq()}`;
  await registerViaUi(page, reg, trk);
  await page.getByLabel('Registered parcel').selectOption({ label: trk });
  await page.getByLabel('Available compartment').selectOption({ index: 1 });
  await page.getByRole('button', { name: /Assign parcel to compartment/ }).click();
  await expect(page.getByText(/Parcel stored in Slot/)).toBeVisible();
  const collectedBefore = Number(await stat(page, 'Collected today').textContent());

  await page.locator('#lookup-registration').fill(reg);
  await page.getByRole('button', { name: 'Look up' }).click();
  const row = page.locator('.parcel-row', { hasText: trk });
  await row.getByRole('button', { name: 'Mark collected…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Confirm pickup' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Mark as collected' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect((await sql('SELECT parcel_status FROM parcels WHERE tracking_id=$1', [trk]))[0].parcel_status).toBe('STORED');

  await row.getByRole('button', { name: 'Mark collected…' }).click();
  await dialog.getByLabel(/I checked the student’s ID card/).check();
  const posts: string[] = []; page.on('request', r => { if (r.url().endsWith('/collect')) posts.push(r.url()); });
  await dialog.getByRole('button', { name: 'Mark as collected' }).dblclick();
  await expect(page.getByText(`Parcel ${trk} handed over`)).toBeVisible();
  expect(posts).toHaveLength(1);
  await expect(row.locator('.pill')).toHaveText('COLLECTED');
  await expect(row.getByRole('button', { name: 'Mark collected…' })).toHaveCount(0);
  await expect(stat(page, 'Collected today')).toHaveText(String(collectedBefore + 1));
  await expect(page.locator('.compartment.occupied small', { hasText: trk })).toHaveCount(0);
  const db = await sql(`SELECT p.parcel_status, c.occupancy_status, (SELECT COUNT(*)::int FROM activity_logs a WHERE a.parcel_id=p.parcel_id AND a.event_type='PARCEL_REMOVED') AS removals
                          FROM parcels p JOIN compartments c USING (compartment_id) WHERE p.tracking_id=$1`, [trk]);
  expect(db).toEqual([{ parcel_status: 'COLLECTED', occupancy_status: 'EMPTY', removals: 1 }]);
});

test('hand-over of a COD parcel requires confirming payment', async ({ page }) => {
  await signIn(page);
  const reg = `CD${uniq()}`, trk = `CD-${uniq()}`;
  await registerViaUi(page, reg, trk, true);
  await page.getByLabel('Registered parcel').selectOption({ label: trk });
  await page.getByLabel('Available compartment').selectOption({ index: 1 });
  await page.getByRole('button', { name: /Assign parcel to compartment/ }).click();
  await expect(page.getByText(/Parcel stored in Slot/)).toBeVisible();
  await page.locator('#lookup-registration').fill(reg);
  await page.getByRole('button', { name: 'Look up' }).click();
  await page.locator('.parcel-row', { hasText: trk }).getByRole('button', { name: 'Mark collected…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Confirm pickup' });
  await expect(dialog).toContainText('Cash on delivery — not yet paid');
  await dialog.getByLabel(/I checked the student’s ID card/).check();
  await expect(dialog.getByRole('button', { name: 'Mark as collected' })).toBeDisabled();
  await dialog.getByLabel(/I collected the cash-on-delivery payment/).check();
  await dialog.getByRole('button', { name: 'Mark as collected' }).click();
  await expect(page.getByText('handed over and COD payment recorded')).toBeVisible();
  expect((await sql('SELECT payment_status FROM parcels WHERE tracking_id=$1', [trk]))[0].payment_status).toBe('PAID');
});

test('hand-over failure from the server is shown in the dialog and nothing changes', async ({ page }) => {
  await signIn(page);
  const reg = `HF${uniq()}`, trk = `HF-${uniq()}`;
  await registerViaUi(page, reg, trk);
  await page.getByLabel('Registered parcel').selectOption({ label: trk });
  await page.getByLabel('Available compartment').selectOption({ index: 1 });
  await page.getByRole('button', { name: /Assign parcel to compartment/ }).click();
  await expect(page.getByText(/Parcel stored in Slot/)).toBeVisible();
  await page.locator('#lookup-registration').fill(reg);
  await page.getByRole('button', { name: 'Look up' }).click();
  await page.route('**/collect', r => r.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Service temporarily unavailable"}' }));
  await page.locator('.parcel-row', { hasText: trk }).getByRole('button', { name: 'Mark collected…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Confirm pickup' });
  await dialog.getByLabel(/I checked the student’s ID card/).check();
  await dialog.getByRole('button', { name: 'Mark as collected' }).click();
  await expect(dialog.getByRole('alert')).toHaveText(/Service temporarily unavailable/);
  await expect(dialog.getByRole('button', { name: 'Mark as collected' })).toBeEnabled();
  expect((await sql('SELECT parcel_status FROM parcels WHERE tracking_id=$1', [trk]))[0].parcel_status).toBe('STORED');
});

test('parcel search: status filter, pagination, empty state, clear', async ({ page }) => {
  await signIn(page);
  const tag = `PG${uniq()}`;
  for (let i = 0; i < 13; i++) expect((await apiAs(page, 'POST', '/api/parcels', { registrationNo: `${tag}${i}`, studentName: 'Paging Student', trackingId: `${tag}-T${String(i).padStart(2, '0')}`, paymentType: 'PREPAID' })).status).toBe(201);
  await page.locator('#parcel-search').fill(tag);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.locator('.parcels .refresh')).toHaveText('13 found');
  await expect(page.locator('.data-table tbody tr')).toHaveCount(10);
  await page.getByRole('button', { name: 'Next →' }).click();
  await expect(page.locator('.data-table tbody tr')).toHaveCount(3);
  await expect(page.getByText('Page 2 of 2')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next →' })).toBeDisabled();
  await page.getByLabel('Status').selectOption('COLLECTED');
  await expect(page.getByText('No parcels match this search.')).toBeVisible();
  await page.getByRole('button', { name: 'Clear' }).click();
  await expect(page.locator('#parcel-search')).toHaveValue('');
});

test('a compartment in an inactive slot shows "Out of service", not "Available", and is not offered', async ({ page }) => {
  await sql("UPDATE slots SET slot_status='INACTIVE' WHERE slot_no=3");
  try {
    await signIn(page);
    const slot3 = page.locator('.slot-card', { has: page.getByText('Slot 3', { exact: true }) });
    await expect(slot3.locator('.compartment').first()).toContainText('Out of service');
    const reg = `OS${uniq()}`, trk = `OS-${uniq()}`;
    await registerViaUi(page, reg, trk);
    await expect(page.getByLabel('Available compartment').locator('option', { hasText: 'Slot 3' })).toHaveCount(0);
    await expect(stat(page, 'Compartments free').locator('xpath=..').locator('.stat-note')).toContainText('out of service');
  } finally { await sql("UPDATE slots SET slot_status='ACTIVE' WHERE slot_no=3"); }
});

test('dashboard shows an error instead of fake numbers when the API fails', async ({ page }) => {
  await page.route('**/api/dashboard', r => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Internal server error"}' }));
  await signIn(page);
  await expect(page.locator('.dashboard').getByRole('alert')).toHaveText(/Internal server error/);
  await expect(page.locator('.stat-value')).toHaveCount(0);
});

test('HTTP caching: index.html revalidates, hashed assets are immutable', async ({ request }) => {
  const html = await request.get('/');
  expect(html.headers()['cache-control']).toBe('no-cache');
  const asset = (await html.text()).match(/\/assets\/[^"]+\.js/)![0];
  expect((await request.get(asset)).headers()['cache-control']).toContain('immutable');
});

const deviceCall = (page: Page, method: string, path: string, body?: unknown) => page.evaluate(async ([m, p, b]) => {
  const r = await fetch(p as string, { method: m as string, headers: { 'x-device-key': 'e2e-device-key', ...(b ? { 'content-type': 'application/json' } : {}) }, body: b ? JSON.stringify(b) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
}, [method, path, body] as const);

test('locker loop with a simulated ESP32: light -> received -> lit -> sensor pickup, all shown live', async ({ page }) => {
  await signIn(page);
  const reg = `LK${uniq()}`, trk = `LK-${uniq()}`;
  await registerViaUi(page, reg, trk);
  await page.getByLabel('Registered parcel').selectOption({ label: trk });
  await page.getByLabel('Available compartment').selectOption({ index: 1 });
  await page.getByRole('button', { name: /Assign parcel to compartment/ }).click();
  await expect(page.getByText(/Parcel stored in Slot/)).toBeVisible();
  await page.locator('#lookup-registration').fill(reg);
  await page.getByRole('button', { name: 'Look up' }).click();
  await page.locator('.parcel-row', { hasText: trk }).getByRole('button', { name: 'Light compartment' }).click();
  await expect(page.getByText(/Waiting for the locker to pick up/)).toBeVisible();
  const cmd = (await deviceCall(page, 'GET', '/api/device/commands/next')).body.command;
  expect(cmd).toBeTruthy();
  await expect(page.getByText(/The locker received the command/)).toBeVisible({ timeout: 5000 });
  await deviceCall(page, 'POST', `/api/device/commands/${cmd.command_id}/result`, { result: 'EXECUTED' });
  await expect(page.getByText(/is lit\. Waiting for the student to take the parcel/)).toBeVisible({ timeout: 5000 });
  await deviceCall(page, 'POST', '/api/device/events', { sourceEventKey: `e2e-loop-${cmd.command_id}`, slotNo: cmd.slot_no, compartmentNo: cmd.compartment_no });
  await expect(page.getByText(`Picked up — the locker sensor recorded ${trk}`)).toBeVisible({ timeout: 10000 });
  await expect(page.locator('.parcel-row', { hasText: trk }).locator('.pill')).toHaveText('COLLECTED');
  await page.reload();
  await expect(page.getByTestId('locker-status')).toContainText('Locker online');
  await expect(page.locator('.activity-list li').first()).toContainText('by locker sensor');
});

test('locker offline: Overview warns, and a light command reports that the ESP32 did not pick it up', async ({ page }) => {
  test.setTimeout(60000);
  await sql("UPDATE hardware_devices SET last_seen_at = NOW() - INTERVAL '10 minutes'");
  await signIn(page);
  await expect(page.getByTestId('locker-status')).toContainText('Locker offline');
  await expect(page.getByTestId('locker-status')).toContainText('10 min ago');
  const reg = `OF${uniq()}`, trk = `OF-${uniq()}`;
  await registerViaUi(page, reg, trk);
  await page.getByLabel('Registered parcel').selectOption({ label: trk });
  await page.getByLabel('Available compartment').selectOption({ index: 1 });
  await page.getByRole('button', { name: /Assign parcel to compartment/ }).click();
  await expect(page.getByText(/Parcel stored in Slot/)).toBeVisible();
  await page.locator('#lookup-registration').fill(reg);
  await page.getByRole('button', { name: 'Look up' }).click();
  await page.locator('.parcel-row', { hasText: trk }).getByRole('button', { name: 'Light compartment' }).click();
  await expect(page.getByText(/hasn’t picked up the light command .* after 30 seconds/)).toBeVisible({ timeout: 40000 });
  // Clean up so later tests are not served this stale command.
  await sql("UPDATE hardware_commands SET command_status='FAILED', completed_at=NOW() WHERE command_status='PENDING'");
});
