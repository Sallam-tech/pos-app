// POS_SHARED_TEST_PG_BIN must point to local PostgreSQL server, pg_dump and pg_restore binaries.
// This uses a fresh loopback cluster and never connects to a hosted shop.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { promisify } from 'node:util';

const bin = process.env.POS_SHARED_TEST_PG_BIN;
const run = promisify(execFile);
const require = createRequire(new URL('../../web/package.json', import.meta.url));
const migrations = fileURLToPath(new URL('../migrations/', import.meta.url));
const sqlString = (value) => `'${value.replaceAll("'", "''")}'`;
const uuid = (value) => `${sqlString(value)}::uuid`;
const json = (value) => `${sqlString(JSON.stringify(value))}::jsonb`;

async function unusedPort() {
  const server = createServer();
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    return server.address().port;
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
}

test('shared checkout on PostgreSQL', { skip: !bin && 'Set POS_SHARED_TEST_PG_BIN', timeout: 210000 }, async (t) => {
  const exec = (file, args) => run(path.join(bin, file + (process.platform === 'win32' ? '.exe' : '')), args,
    { timeout: 60000, windowsHide: true });
  await Promise.all([exec('pg_dump', ['--version']), exec('pg_restore', ['--version'])]);
  const base = await realpath(tmpdir());
  const temp = await mkdtemp(path.join(base, 'shop-pos-shared-test-'));
  const data = path.join(temp, 'cluster');
  const port = await unusedPort();
  const ctl = (args) => exec('pg_ctl', ['-D', data, ...args]);
  const { Pool } = require('pg');
  const pool = new Pool({ host: '127.0.0.1', port, database: 'postgres', user: 'postgres', connectionTimeoutMillis: 5000 });
  async function sql(query) {
    const client = await pool.connect();
    try {
      const result = await client.query({ text: query, rowMode: 'array' });
      return (Array.isArray(result) ? result : [result]).find((reply) => reply.rows.length)?.rows[0][0];
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  t.after(async () => {
    await pool.end();
    try { await ctl(['-w', '-m', 'immediate', 'stop']); }
    catch (error) {
      if (!/PID file .* does not exist/i.test(error.stderr ?? '')) throw error;
    }
    const verified = await realpath(temp);
    assert.equal(path.dirname(verified), base);
    assert.match(path.basename(verified), /^shop-pos-shared-test-/);
    await rm(verified, { recursive: true, force: true });
  });

  await exec('initdb', ['-D', data, '-U', 'postgres', '-A', 'trust', '--no-locale', '-E', 'UTF8']);
  await ctl(['-w', '-l', path.join(temp, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${port}`, 'start']);
  await sql('create role anon; create role authenticated;');
  const authFixture = `
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.jwt() returns jsonb language sql stable as
      $$ select current_setting('request.jwt.claims', true)::jsonb $$;
    create function auth.uid() returns uuid language sql stable as
      $$ select (auth.jwt()->>'sub')::uuid $$;
  `;
  const migrationFiles = (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort();
  async function initialiseShop(query) {
    await query(authFixture);
    for (const file of migrationFiles) await query(await readFile(path.join(migrations, file), 'utf8'));
  }
  await initialiseShop(sql);

  const passwordMethod = [{ method: 'password' }];
  const owner = { sub: randomUUID(), aal: 'aal2', amr: [...passwordMethod, { method: 'totp' }] };
  const passwordOwner = { ...owner, aal: 'aal1', amr: passwordMethod };
  const otpOwner = { ...passwordOwner, amr: [{ method: 'otp' }] };
  const salesperson = { sub: randomUUID(), aal: 'aal1', amr: passwordMethod };
  const outsider = { sub: randomUUID(), aal: 'aal2', amr: passwordMethod };
  await sql(`insert into auth.users values (${uuid(owner.sub)}), (${uuid(salesperson.sub)}), (${uuid(outsider.sub)})`);

  function request(claims, query, after = '') {
    const role = claims ? 'authenticated' : 'anon';
    return sql(`begin; set local role ${role}; set local request.jwt.claims = ${sqlString(JSON.stringify(claims ?? {}))}; ${query}; ${after} commit;`);
  }
  const rpc = (claims, name, args = []) => request(claims, `select public.${name}(${args.join(', ')})`);
  const ownerCall = (name, ...args) => rpc(passwordOwner, `pos_shared_${name}`, args);
  const device = () => ({ id: randomUUID(), secret: randomBytes(32).toString('hex') });
  const front = device(), back = device();
  const caller = (counter, name, ...args) => rpc(salesperson, `pos_shared_${name}`,
    [uuid(counter.id), sqlString(counter.secret), ...args]);
  const enroll = (counter, label) => ownerCall('enroll_counter', uuid(counter.id), sqlString(label),
    sqlString(createHash('sha256').update(Buffer.from(counter.secret, 'hex')).digest('hex')));
  const enrollCashier = (counter, label, claims = salesperson) => rpc(claims, 'pos_shared_enroll_cashier', [
    uuid(counter.id), sqlString(label), sqlString(createHash('sha256').update(Buffer.from(counter.secret, 'hex')).digest('hex')),
  ]);
  const line = (productId, overrides = {}) => ({ productId, quantity: '1', unitPricePaisa: '10500', discountPercent: '50', ...overrides });
  const sale = (...lines) => json({ lines, customerName: '', customerPhone: '' });
  const rejectCode = (promise, state) => assert.rejects(promise, { code: state });

  await rpc(owner, 'pos_bootstrap_owner', [sqlString('Fixture Shop')]);
  const { id: shopId } = await ownerCall('setup_shop');

  await t.test('in-app first publisher claims cannot displace an existing shop computer', async () => {
    const first = { sub: randomUUID(), aal: 'aal1', is_anonymous: true };
    const second = { sub: randomUUID(), aal: 'aal1', is_anonymous: true };
    await sql(`insert into auth.users values (${uuid(first.sub)}), (${uuid(second.sub)})`);
    const { code } = await rpc(owner, 'pos_create_device_enrollment');
    const claim = 'pos_claim_first_device_enrollment';
    const args = [sqlString(code), sqlString('First publisher')];
    await rejectCode(rpc(null, claim, args), '42501');
    await rejectCode(rpc(salesperson, claim, args), 'PT403');
    const { generation } = await rpc(first, claim, args);
    await rejectCode(rpc(second, claim, args), 'PT403');
    const later = await rpc(owner, 'pos_create_device_enrollment');
    await rejectCode(rpc(second, claim, [sqlString(later.code), sqlString('Other computer')]), 'PT409');
    assert.equal((await rpc(first, 'pos_device_status')).generation, generation);
    const { device } = await rpc(owner, 'pos_owner_status');
    assert.equal(device.label, 'First publisher');
    await rejectCode(rpc(second, 'pos_device_status'), 'PT403');
    await rpc(owner, 'pos_revoke_device', [uuid(device.id)]);
    assert.equal((await rpc(owner, 'pos_owner_status')).device, null);
    await rejectCode(rpc(second, claim, [sqlString(later.code), sqlString('Other computer')]), 'PT409');
  });

  await t.test('the owner password connects to the right shop and enrollment waits for cutover', async () => {
    assert.equal((await ownerCall('setup_shop')).ready, false);
    assert.deepEqual(await ownerCall('owner_connection'), { id: shopId, name: 'Fixture Shop', ready: false });
    assert.deepEqual(await ownerCall('admin_overview'), { shopName: 'Fixture Shop', ready: false });
    await rejectCode(rpc(salesperson, 'pos_shared_admin_overview'), 'PT403');
    await rejectCode(rpc(otpOwner, 'pos_shared_admin_overview'), 'PT403');
    await rejectCode(rpc(null, 'pos_shared_admin_overview'), '42501');
    await rejectCode(enroll(front, 'Front'), 'PT409');
    await rejectCode(rpc({ ...passwordOwner, amr: null }, 'pos_shared_setup_shop'), 'PT403');
    await rejectCode(rpc(otpOwner, 'pos_shared_owner_connection'), 'PT403');
    await rejectCode(rpc(salesperson, 'pos_shared_owner_connection'), 'PT403');
    await rejectCode(rpc(null, 'pos_shared_owner_connection'), '42501');
    await rejectCode(rpc(passwordOwner, 'pos_owner_status'), 'PT403');
    await rejectCode(rpc({ ...owner, is_anonymous: true }, 'pos_shared_setup_shop'), 'PT403');
    await rejectCode(rpc(outsider, 'pos_shared_setup_shop'), 'PT403');
    await rejectCode(rpc(null, 'pos_shared_setup_shop'), '42501');
    await sql(`insert into pos_shared.shops (shop_id, salesperson_id) values (${uuid(shopId)}, ${uuid(salesperson.sub)})`);
    await rejectCode(enroll(front, 'Front'), 'PT409');
    await rejectCode(enrollCashier(device(), 'Cashier before cutover'), 'PT409');
    await sql(`update pos_shared.shops set enabled = true where shop_id = ${uuid(shopId)}`);
    assert.equal((await ownerCall('setup_shop')).ready, true);
    assert.equal((await ownerCall('owner_connection')).ready, true);
    assert.deepEqual(await enroll(front, 'Front'), { id: front.id, label: 'Front' });
    assert.deepEqual(await enroll(front, 'Front'), { id: front.id, label: 'Front' });
    await enroll(back, 'Back');
    await rejectCode(enroll(front, 'Other label'), 'PT409');
    await rejectCode(enroll({ id: randomUUID(), secret: front.secret }, 'Duplicate secret'), 'PT409');
    assert.equal((await ownerCall('counters')).filter((entry) => entry.revokedAt === null).length, 2);
  });

  await t.test('assigned cashier enrollment is idempotent and cannot claim owner access or revive a revoked counter', async () => {
    const self = device();
    const label = 'New Windows counter';
    await rejectCode(enrollCashier(self, label, outsider), 'PT403');
    await rejectCode(enrollCashier(self, label, passwordOwner), 'PT403');
    await rejectCode(enrollCashier(self, label, { ...salesperson, is_anonymous: true }), 'PT403');
    await rejectCode(enrollCashier(self, label, { ...salesperson, amr: [{ method: 'otp' }] }), 'PT403');
    const original = { id: self.id, shopId, label };
    assert.deepEqual(await Promise.all([enrollCashier(self, label), enrollCashier(self, label)]), [original, original]);
    await rejectCode(enrollCashier(self, 'Different label'), 'PT409');
    await rejectCode(enrollCashier({ ...self, secret: device().secret }, label), 'PT409');
    await rejectCode(enrollCashier({ ...device(), secret: self.secret }, 'Second identity'), 'PT409');
    assert.deepEqual(await caller(self, 'offline_inventory'), { grant: null });
    assert.equal(await sql(`select count(*) from pos_shared.counters where id = ${uuid(self.id)} and enrolled_by = ${uuid(salesperson.sub)}`), '1');
    await rejectCode(rpc(salesperson, 'pos_shared_admin_overview'), 'PT403');
    await ownerCall('revoke_counter', uuid(self.id));
    await rejectCode(enrollCashier(self, label), 'PT409');
    await rejectCode(caller(self, 'offline_inventory'), 'PT403');
  });

  async function product(code, count) {
    const id = randomUUID();
    await sql(`insert into pos_shared.products values (${uuid(shopId)}, ${uuid(id)}, ${sqlString(code)},
      'Diapers', 'Large', 'PACK', true, 10500, 5000, ${count}, 0)`);
    return id;
  }
  const stock = (id) => sql(`select sellable_quantity || ':' || held_quantity from pos_shared.products where id = ${uuid(id)}`);
  const lastItem = await product('LAST', 1);
  const regular = await product('REGULAR', 8);

  await t.test('catalog allows assigned staff on both counters and hides stock, cost and secrets', async () => {
    for (const counter of [front, back]) {
      assert.deepEqual(await caller(counter, 'catalog', sqlString('last')), { items: [{
        id: lastItem, code: 'LAST', name: 'Diapers', unit: 'PACK', sizeLabel: 'Large', sellingPricePaisa: '10500',
      }] });
    }
    await rejectCode(caller({ ...front, secret: back.secret }, 'catalog', sqlString('last')), 'PT403');
    await rejectCode(rpc(outsider, 'pos_shared_catalog', [uuid(front.id), sqlString(front.secret), sqlString('last')]), 'PT403');
    await rejectCode(rpc(owner, 'pos_shared_catalog', [uuid(front.id), sqlString(front.secret), sqlString('last')]), 'PT403');
    await rejectCode(request(salesperson, 'select purchase_cost_paisa from pos_shared.products'), '42501');
  });

  await t.test('invalid baskets leave no stock held or sale pending', async () => {
    const key = uuid(randomUUID());
    for (const input of [json('bad'), json({ lines: ['bad'], customerName: '', customerPhone: '' }),
      sale(line(regular), line(regular)), sale(line(regular, { unitPricePaisa: '9901' })),
      sale(line(regular, { discountPercent: '65' }))]) {
      await rejectCode(caller(front, 'prepare_checkout', key, input), 'PT400');
    }
    await rejectCode(caller(front, 'prepare_checkout', key, sale(line(regular), line(randomUUID()))), 'PT409');
    assert.equal(await stock(regular), '8:0');
    assert.equal((await caller(front, 'checkout_status')).state, 'UNKNOWN');
  });

  await t.test('two counters race for the last item and retry returns the original receipt', async () => {
    const frontKey = randomUUID(), backKey = randomUUID();
    const sameBasket = sale(line(lastItem));
    const prepare = (counter, key) => request(salesperson,
      `select public.pos_shared_prepare_checkout(${uuid(counter.id)}, ${sqlString(counter.secret)}, ${uuid(key)}, ${sameBasket})`,
      'select pg_sleep(0.2);');
    const results = await Promise.allSettled([prepare(front, frontKey), prepare(back, backKey)]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(results.find((result) => result.status === 'rejected').reason.code, 'PT409');
    const frontWon = results[0].status === 'fulfilled';
    const counter = frontWon ? front : back, other = frontWon ? back : front;
    const key = uuid(frontWon ? frontKey : backKey);
    assert.equal(await stock(lastItem), '1:1');
    const pending = await caller(counter, 'checkout_status', key);
    assert.equal(pending.state, 'PREPARED');
    assert.equal(pending.preview.totalPaisa, '5300');
    assert.equal((await ownerCall('admin_overview')).salesPaisa, '0');
    assert.deepEqual(await caller(counter, 'prepare_checkout', key, sameBasket), pending);
    await rejectCode(caller(other, 'prepare_checkout', key, sale(line(regular))), 'PT409');
    assert.equal((await caller(other, 'checkout_status', key)).state, 'UNKNOWN');
    await rejectCode(caller(counter, 'commit_checkout', key, sqlString('5200')), 'PT400');
    assert.equal(await stock(lastItem), '1:1');

    // Concurrent retries may both observe success; the caller can discard the replies
    // and recover the original receipt using the same key.
    const paid = await Promise.all([caller(counter, 'commit_checkout', key, sqlString('6000')),
      caller(counter, 'commit_checkout', key, sqlString('6000'))]);
    const committed = await caller(counter, 'checkout_status', key);
    assert.equal(committed.state, 'COMMITTED');
    assert.equal(committed.receipt.totalPaisa, '5300');
    assert.deepEqual(committed.receipt.payment, { tenderedPaisa: '6000', changePaisa: '700', receivedPaisa: '5300' });
    assert.deepEqual(paid, [committed, committed]);
    assert.deepEqual(await caller(counter, 'commit_checkout', key, sqlString('6000')), committed);
    await rejectCode(caller(counter, 'commit_checkout', key, sqlString('7000')), 'PT409');
    assert.equal(await stock(lastItem), '0:0');
    assert.equal(await sql(`select count(*) from pos_shared.sale_payments where request_key = ${key}`), '1');
    assert.equal(await sql(`select count(*) from pos_shared.stock_movements where request_key = ${key}`), '1');
    assert.equal(await sql(`select total_paisa - cogs_paisa from pos_shared.checkouts where request_key = ${key}`), '300');
    const overview = await ownerCall('admin_overview');
    assert.equal(overview.businessDate, committed.receipt.businessDate);
    assert.equal(overview.salesPaisa, '5300');
    assert.equal(overview.invoiceCount, '1');
    assert.equal(overview.activeProducts, '2');
  });

  await t.test('a multi-item basket preserves receipt order and rolls back all data together', async () => {
    const first = await product('FIRST', 2), second = await product('SECOND', 2);
    const [left, right] = [first, second].sort();
    const key = uuid(randomUUID());
    await caller(front, 'prepare_checkout', key, sale(line(right), line(left)));
    const confirm = `select public.pos_shared_commit_checkout(${uuid(front.id)}, ${sqlString(front.secret)}, ${key}, '10600')`;
    await request(salesperson, confirm, 'rollback;');
    assert.equal(await stock(left), '2:1');
    assert.equal(await stock(right), '2:1');
    assert.equal(await sql(`select count(*) from pos_shared.sale_payments where request_key = ${key}`), '0');
    assert.equal(await sql(`select count(*) from pos_shared.stock_movements where request_key = ${key}`), '0');
    const { receipt } = await caller(front, 'commit_checkout', key, sqlString('10600'));
    assert.deepEqual(receipt.lines.map(({ productId }) => productId), [right, left]);
    assert.equal(receipt.totalPaisa, '10600');
    assert.equal(await stock(left), '1:0');
    assert.equal(await stock(right), '1:0');
  });

  await t.test('revocation preserves pending stock until owner resolves the original cash outcome', async () => {
    const requestKey = randomUUID(), key = uuid(requestKey);
    await caller(front, 'prepare_checkout', key, sale(line(regular)));
    assert.equal((await ownerCall('counters')).find((counter) => counter.id === front.id).pendingCheckout,
      requestKey);
    await rejectCode(caller(front, 'prepare_checkout', uuid(randomUUID()), sale(line(regular))), 'PT409');
    assert.deepEqual(await ownerCall('revoke_counter', uuid(front.id)), { revoked: true });
    await rejectCode(enroll(front, 'Front'), 'PT409');
    await rejectCode(caller(front, 'checkout_status', key), 'PT403');
    await rejectCode(rpc(salesperson, 'pos_shared_inspect_checkout', [key]), 'PT403');
    const original = await ownerCall('inspect_checkout', key);
    assert.equal(original.counterId, front.id);
    assert.equal(original.preview.totalPaisa, '5300');
    assert.equal(await stock(regular), '8:1');
    const cancellation = [key, sqlString('CANCEL_NO_CASH'), sqlString('Verified no tender was received')];
    await rejectCode(rpc(salesperson, 'pos_shared_reconcile_checkout', cancellation), 'PT403');
    assert.equal((await ownerCall('reconcile_checkout', ...cancellation)).state, 'CANCELLED');
    assert.equal((await ownerCall('reconcile_checkout', ...cancellation)).state, 'CANCELLED');
    assert.equal(await stock(regular), '8:0');
    assert.equal((await caller(back, 'catalog', sqlString('regular'))).items.length, 1);
  });

  await t.test('the Admin can record earlier cash exactly once with audit evidence', async () => {
    const key = uuid(randomUUID());
    await caller(back, 'prepare_checkout', key, sale(line(regular)));
    await sql(`update pos_shared.checkouts set prepared_at = now() - interval '1 day' where request_key = ${key}`);
    await rejectCode(caller(back, 'commit_checkout', key, sqlString('5300')), 'PT409');
    const paid = [key, sqlString('RECORD_CASH_RECEIVED'), sqlString('Counted the original drawer cash'),
      sqlString('5300'), "(now() at time zone 'Asia/Karachi')::date - 1"];
    const result = await ownerCall('reconcile_checkout', ...paid);
    assert.equal(result.state, 'COMMITTED');
    assert.deepEqual(await ownerCall('reconcile_checkout', ...paid), result);
    assert.equal(await sql(`select recovery_reason from pos_shared.checkouts where request_key = ${key}`), 'Counted the original drawer cash');
    assert.equal(await stock(regular), '7:0');
  });

  await t.test('offline stock excludes other counters, replays expired grants in order and releases only unused stock', async () => {
    const first = await product('OUTAGE', 3);
    const spare = device();
    await enroll(spare, 'Spare');
    const allocation = json([{ code: 'OUTAGE', quantity: '3' }]);
    await rejectCode(rpc(salesperson, 'pos_shared_issue_offline_stock', [uuid(back.id), allocation]), 'PT403');
    await rejectCode(rpc(otpOwner, 'pos_shared_issue_offline_stock', [uuid(back.id), allocation]), 'PT403');
    const grant = await ownerCall('issue_offline_stock', uuid(back.id), allocation);
    assert.deepEqual(await ownerCall('issue_offline_stock', uuid(back.id), allocation), grant);
    assert.equal(await stock(first), '3:3');
    await rejectCode(ownerCall('issue_offline_stock', uuid(spare.id), allocation), 'PT409');
    await rejectCode(caller(spare, 'prepare_checkout', uuid(randomUUID()), sale(line(first))), 'PT409');
    await rejectCode(ownerCall('release_offline_stock', uuid(back.id), uuid(grant.id)), 'PT409');
    await rejectCode(ownerCall('revoke_counter', uuid(back.id)), 'PT409');
    await rejectCode(sql(`update pos_shared.products set purchase_cost_paisa = 4000 where id = ${uuid(first)}`), 'PT409');
    assert.deepEqual((await caller(spare, 'offline_inventory')).grant, null);
    const inventory = (await caller(back, 'offline_inventory')).grant;
    assert.equal(inventory.items[0].allowance, '3');
    assert.equal(inventory.items[0].sellingPricePaisa, '10500');
    assert.equal(Object.hasOwn(inventory.items[0], 'purchaseCostPaisa'), false);
    assert.ok(inventory.expiresMs - inventory.serverMs <= 72 * 3600 * 1000);

    await sql(`update pos_shared.offline_grants set issued_at = now() - interval '4 days',
      expires_at = now() - interval '1 day' where id = ${uuid(grant.id)}`);
    await sql(`update pos_shared.products set selling_price_paisa = 12000 where id = ${uuid(first)}`);
    const originalMs = await sql("select floor(extract(epoch from now() - interval '2 days') * 1000)::bigint");
    const expiredMs = await sql("select floor(extract(epoch from now()) * 1000)::bigint");
    assert.ok((await caller(back, 'offline_inventory')).grant.expiresMs < Number(expiredMs));
    assert.equal(await stock(first), '3:3');
    const key = randomUUID();
    const upload = (counter, requestKey, sequence, at, quantity = '1', cash = '11000') =>
      caller(counter, 'upload_offline_sale', uuid(grant.id), uuid(requestKey), sequence, at,
        sqlString(cash), json([{ productId: first, quantity }]));
    await rejectCode(upload(spare, key, 1, originalMs), 'PT409');
    await rejectCode(upload(back, key, 2, originalMs), 'PT409');
    await rejectCode(upload(back, key, 1, expiredMs), 'PT409');
    await rejectCode(upload(back, key, 1, originalMs, '4'), 'PT409');
    await rejectCode(upload(back, key, 1, originalMs, '1', '10000'), 'PT400');
    assert.equal(await stock(first), '3:3');
    const results = await Promise.all([upload(back, key, 1, originalMs), upload(back, key, 1, originalMs)]);
    assert.deepEqual(results[0], results[1]);
    const { receipt } = results[0];
    assert.equal(receipt.number, key);
    assert.equal(receipt.recordedAtMs, String(originalMs));
    assert.equal(receipt.businessDate, new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Karachi' }).format(Number(originalMs)));
    assert.equal(receipt.totalPaisa, '10500');
    assert.deepEqual(receipt.payment, { tenderedPaisa: '11000', changePaisa: '500', receivedPaisa: '10500' });
    assert.equal(await stock(first), '2:2');
    await rejectCode(upload(back, key, 1, originalMs, '1', '12000'), 'PT409');
    assert.equal(await sql(`select count(*) from pos_shared.sale_payments where request_key = ${uuid(key)}`), '1');
    assert.equal(await sql(`select count(*) from pos_shared.stock_movements where request_key = ${uuid(key)}`), '1');
    assert.equal(await sql(`select cogs_paisa from pos_shared.checkouts where request_key = ${uuid(key)}`), '5000');
    const nextKey = randomUUID(), nextSaleMs = String(Number(originalMs) + 12 * 3600000);
    await rejectCode(upload(back, nextKey, 2, String(Number(originalMs) - 1)), 'PT409');
    assert.equal((await upload(back, nextKey, 2, nextSaleMs)).receipt.recordedAtMs, nextSaleMs);
    assert.equal(await stock(first), '1:1');
    await rejectCode(caller(back, 'seal_offline_stock', uuid(grant.id), 0), 'PT409');
    assert.deepEqual(await caller(back, 'seal_offline_stock', uuid(grant.id), 2), { sealed: true });
    await rejectCode(upload(back, randomUUID(), 3, nextSaleMs), 'PT409');
    assert.deepEqual(await ownerCall('release_offline_stock', uuid(back.id), uuid(grant.id)), { released: true });
    assert.deepEqual(await ownerCall('release_offline_stock', uuid(back.id), uuid(grant.id)), { released: true });
    assert.deepEqual(await upload(back, key, 1, originalMs), results[0]);
    assert.equal(await stock(first), '1:0');
    await sql(`update pos_shared.products set purchase_cost_paisa = 4000 where id = ${uuid(first)}`);
  });

  await t.test('refund rights stay with the original counter and cash syncs once at the original paid price', async () => {
    const first = await product('REFUND', 8);
    const counter = device();
    await enroll(counter, 'Refund counter');
    const online = uuid(randomUUID());
    await caller(counter, 'prepare_checkout', online, sale(line(first, { quantity: '2' })));
    await caller(counter, 'commit_checkout', online, sqlString('11000'));

    const allocation = json([{ code: 'REFUND', quantity: '2' }]);
    const grant = uuid((await ownerCall('issue_offline_stock', uuid(counter.id), allocation)).id);
    const otherGrant = uuid((await ownerCall('issue_offline_stock', uuid(back.id), allocation)).id);
    const at = await sql('select floor(extract(epoch from clock_timestamp()) * 1000)::bigint');
    const money = (quantity) => json([{ productId: first, quantity }]);
    const refund = (device, scope, key, sequence, invoice, quantity) =>
      caller(device, 'upload_offline_refund', scope, key, sequence, at, invoice, money(quantity));
    await rejectCode(request(salesperson, 'select total_paisa from pos_shared.refunds'), '42501');
    await rejectCode(caller(back, 'offline_refund_catalog', grant), 'PT409');
    await rejectCode(caller(back, 'offline_refund_catalog', otherGrant, online), 'PT400');
    assert.equal((await caller(back, 'offline_refund_catalog', otherGrant)).items.some(row => uuid(row.id) === online), false);
    const rows = await caller(counter, 'offline_refund_catalog', grant);
    assert.equal(rows.items.length, 1);
    assert.deepEqual(rows.items[0].lines[0], { productId: first, name: 'Diapers', code: 'REFUND', remaining: '2', unitPaisa: '5300' });

    const key = uuid(randomUUID());
    await rejectCode(refund(back, otherGrant, key, 1, online, '1'), 'PT409');
    await rejectCode(refund(counter, grant, key, 2, online, '1'), 'PT409');
    await rejectCode(refund(counter, grant, key, 1, online, '3'), 'PT409');
    const [firstReply, retry] = await Promise.all([refund(counter, grant, key, 1, online, '1'), refund(counter, grant, key, 1, online, '1')]);
    assert.deepEqual(firstReply, retry);
    assert.equal(firstReply.totalPaisa, '5300');
    assert.equal(firstReply.lines[0].quantity, '1');
    assert.equal(await stock(first), '6:4');
    assert.equal(await sql(`select count(*) from pos_shared.refunds where request_key = ${key}`), '1');
    await rejectCode(refund(counter, grant, key, 1, online, '2'), 'PT409');
    await rejectCode(refund(counter, grant, uuid(randomUUID()), 2, online, '2'), 'PT409');
    assert.equal((await caller(counter, 'offline_refund_catalog', grant)).items[0].lines[0].remaining, '1');
    await refund(counter, grant, uuid(randomUUID()), 2, online, '1');
    assert.deepEqual((await caller(counter, 'offline_refund_catalog', grant)).items, []);

    const queuedSale = uuid(randomUUID());
    await caller(counter, 'upload_offline_sale', grant, queuedSale, 3, at, sqlString('10500'), money('1'));
    const queuedRefund = uuid(randomUUID());
    assert.equal((await refund(counter, grant, queuedRefund, 4, queuedSale, '1')).totalPaisa, '10500');
    assert.deepEqual(await caller(counter, 'seal_offline_stock', grant, 4), { sealed: true });
    assert.equal(await stock(first), '5:3');
    assert.equal(await sql(`select sum(total_paisa) from pos_shared.refunds where grant_id = ${grant}`), '21100');
    const dashboard = await ownerCall('admin_overview');
    assert.equal(dashboard.refundsPaisa, '21100');
    assert.equal(BigInt(dashboard.netSalesPaisa), BigInt(dashboard.salesPaisa) - 21100n);
  });

  await t.test('ordered expenses and drawer counts keep one cash record and fence new activity', async () => {
    const item = await product('DRAWER', 5);
    const counter = device();
    await enroll(counter, 'Closing test');
    const grant = uuid((await ownerCall('issue_offline_stock', uuid(counter.id), json([{ code: 'DRAWER', quantity: '3' }]))).id);
    const at = await sql('select floor(extract(epoch from clock_timestamp()) * 1000)::bigint');
    const saleKey = uuid(randomUUID());
    await caller(counter, 'upload_offline_sale', grant, saleKey, 1, at, sqlString('11000'), json([{ productId: item, quantity: '1' }]));
    const expense = uuid(randomUUID()), closing = uuid(randomUUID());
    const post = (key, sequence, kind, details) =>
      caller(counter, 'upload_drawer_event', grant, key, sequence, at, sqlString(kind), json(details));
    const taxi = { description: 'Transport', amountPaisa: '1250' };
    const count = { description: '', openingPaisa: '10000', countedPaisa: '19000' };
    await rejectCode(post(closing, 3, 'close', count), 'PT409');
    const paid = await post(expense, 2, 'expense', taxi);
    assert.deepEqual(await post(expense, 2, 'expense', taxi), paid);
    await rejectCode(post(expense, 2, 'expense', { ...taxi, amountPaisa: '2000' }), 'PT409');
    const receipt = await post(closing, 3, 'close', count);
    assert.deepEqual(await post(closing, 3, 'close', count), receipt);
    assert.deepEqual(await caller(counter, 'drawer_state'), { closed: true, approved: false, businessDate: receipt.businessDate });
    await rejectCode(post(uuid(randomUUID()), 4, 'expense', taxi), 'PT409');
    await rejectCode(caller(counter, 'prepare_checkout', uuid(randomUUID()), sale(line(item))), 'PT409');
    await rejectCode(caller(counter, 'upload_offline_refund', grant, uuid(randomUUID()), 4, at, saleKey,
      json([{ productId: item, quantity: '1' }])), 'PT409');
    const report = await ownerCall('admin_drawers', sqlString(receipt.businessDate));
    assert.equal(report.expensesPaisa, '1250');
    assert.equal(report.expenses[0].description, 'Transport');
    assert.deepEqual(report.closings[0], { id: receipt.id, counter: 'Closing test', businessDate: receipt.businessDate,
      openingPaisa: '10000', countedPaisa: '19000', note: '', expectedPaisa: '19250', variancePaisa: '-250', approved: false, approvalNote: null });
    await rejectCode(rpc(salesperson, 'pos_shared_approve_drawer', [closing, sqlString('Verified')]), 'PT403');
    await rejectCode(ownerCall('approve_drawer', closing, sqlString('')), 'PT400');
    assert.deepEqual(await ownerCall('approve_drawer', closing, sqlString('Counted again')), { approved: true });
    assert.deepEqual(await ownerCall('approve_drawer', closing, sqlString('Counted again')), { approved: true });
    assert.equal((await ownerCall('admin_drawers', sqlString(receipt.businessDate))).closings[0].approved, true);
    assert.equal((await caller(counter, 'drawer_state')).approved, true);
  });

  await t.test('lost counter recovery fences renewals and reconciles verified counts once', async () => {
    const item = await product('MISSING', 8);
    const active = device(), aged = device();
    await enroll(active, 'Missing active');
    await enroll(aged, 'Missing expired');
    const stockLines = json([{ code: 'MISSING', quantity: '3' }]);
    const activeId = (await ownerCall('issue_offline_stock', uuid(active.id), stockLines)).id;
    const agedId = (await ownerCall('issue_offline_stock', uuid(aged.id), stockLines)).id;
    const expired = uuid(agedId), current = uuid(activeId);
    const evidence = json({ [item]: '1' });
    const expiry = (await caller(active, 'offline_inventory')).grant.expiresMs;
    await rejectCode(rpc(salesperson, 'pos_shared_report_missing_counter', [current, sqlString('Reported')]), 'PT403');
    await ownerCall('report_missing_counter', current, sqlString('Reported'));
    const frozen = (await caller(active, 'offline_inventory')).grant;
    assert.equal(frozen.expiresMs, expiry);
    assert.equal(frozen.sealed, true);
    await rejectCode(caller(active, 'prepare_checkout', uuid(randomUUID()), sale(line(item))), 'PT409');
    await rejectCode(ownerCall('reconcile_missing_counter', current, 0, sqlString('0'), sqlString('Counted'), evidence), 'PT409');
    await sql(`update pos_shared.offline_grants set expires_at = now() - interval '1 minute' where id = ${expired}`);
    await ownerCall('report_missing_counter', expired, sqlString('Unavailable'));
    assert.equal((await ownerCall('recovery_counters')).find(row => row.grantId === agedId).canReconcile, true);
    await rejectCode(ownerCall('reconcile_missing_counter', expired, 1, sqlString('0'), sqlString('Counted'), evidence), 'PT409');
    await rejectCode(ownerCall('reconcile_missing_counter', expired, 0, sqlString('0'), sqlString('Counted'), json({ [item]: '4' })), 'PT400');
    assert.equal(await stock(item), '8:6');
    const result = await ownerCall('reconcile_missing_counter', expired, 0, sqlString('-1500'), sqlString('Verified shelf and drawer'), evidence);
    assert.deepEqual(result, { reconciled: true, missingUnits: '2', cashDifferencePaisa: '-1500' });
    assert.deepEqual(await ownerCall('reconcile_missing_counter', expired, 0, sqlString('-1500'), sqlString('Verified shelf and drawer'), evidence), result);
    assert.equal(await stock(item), '6:3');
    assert.equal((await ownerCall('recovery_counters')).find(row => row.grantId === agedId).result.missingUnits, '2');
    assert.equal(await sql(`select count(*) from pos_shared.lost_counter_stock where grant_id = ${expired}`), '1');
    await rejectCode(caller(aged, 'drawer_state'), 'PT403');
    await rejectCode(caller(aged, 'upload_offline_sale', expired, uuid(randomUUID()), 1, 0, sqlString('10500'),
      json([{ productId: item, quantity: '1' }])), 'PT403');
  });

  await t.test('only inspected restocks return to stock and duplicate inspections are harmless', async () => {
    const item = await product('INSPECT', 10);
    const counter = device();
    await enroll(counter, 'Inspection test');
    const grant = uuid((await ownerCall('issue_offline_stock', uuid(counter.id), json([{ code: 'INSPECT', quantity: '5' }]))).id);
    const at = await sql('select floor(extract(epoch from clock_timestamp()) * 1000)::bigint');
    const saleKey = uuid(randomUUID()), refundKey = randomUUID();
    const lines = json([{ productId: item, quantity: '3' }]);
    await caller(counter, 'upload_offline_sale', grant, saleKey, 1, at, sqlString('31500'), lines);
    await caller(counter, 'upload_offline_refund', grant, uuid(refundKey), 2, at, saleKey, lines);
    assert.equal(await stock(item), '7:2');
    await rejectCode(rpc(salesperson, 'pos_shared_pending_inspections', []), 'PT403');
    const search = async () => (await ownerCall('pending_inspections', sqlString(refundKey))).at(0);
    assert.equal((await search()).lines[0].remaining, '3');
    const save = (version, restock, writeOff) => ownerCall('save_inspection', uuid(refundKey), version, sqlString('Verified condition'),
      json([{ productId: item, restock, writeOff }]));
    await rejectCode(save(0, '4', '0'), 'PT409');
    assert.deepEqual(await Promise.all([save(0, '1', '1'), save(0, '1', '1')]), [{ saved: true }, { saved: true }]);
    assert.equal(await stock(item), '8:2');
    await rejectCode(save(0, '2', '0'), 'PT409');
    const pending = await search();
    assert.equal(pending.revision, 1);
    assert.equal(pending.lines[0].remaining, '1');
    assert.deepEqual(await save(1, '1', '0'), { saved: true });
    assert.equal(await stock(item), '9:2');
    assert.equal(await search(), undefined);
  });

  await t.test('nightly and drawer backup requests produce one encrypted archive that restores into an isolated shop', async () => {
    const backup = await import('../cloud-archive/archive.mjs');
    const age = await import(pathToFileURL(require.resolve('age-encryption')).href);
    const identity = await age.generateIdentity(), recipient = await age.identityToRecipient(identity);
    const config = (user, database) => backup.databaseConfig(`postgresql://${user}@127.0.0.1:${port}/${database}?sslmode=disable`);
    await sql('create role pos_backup_fixture login; grant pos_backup_reader to pos_backup_fixture');
    await sql('create database pos_restore_evidence');
    const target = new Pool(config('postgres', 'pos_restore_evidence'));
    const worker = new Pool(config('pos_backup_fixture', 'postgres'));
    try {
      await initialiseShop(query => target.query(query));
      await rejectCode(worker.query('update pos_shared.products set held_quantity = 0'), '42501');
      await rejectCode(worker.query('select id from auth.users'), '42501');
      await rejectCode(rpc(salesperson, 'pos_shared_admin_overview'), 'PT403');
      const before = (await ownerCall('admin_overview')).backup;
      assert.deepEqual(before, { lastSnapshotAt: null, pending: '1' });

      const source = config('pos_backup_fixture', 'postgres');
      const expired = await backup.claimBackup(source);
      assert.deepEqual(expired.events.map(event => event.reason).sort(), ['drawer closing', 'nightly']);
      assert.equal(await backup.claimBackup(source), null);
      await sql(`update pos_backup.requests set lease_until = clock_timestamp() - interval '1 second' where lease_id = ${uuid(expired.id)}`);

      const runner = fileURLToPath(new URL('../cloud-archive/run.mjs', import.meta.url));
      const output = path.join(temp, 'github-output.txt');
      const folder = path.join(temp, 'archive-run');
      const cli = (command, ...args) => run(process.execPath, [runner, command, folder, ...args], { env: { ...process.env,
        GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: '', POS_BACKUP_PG_BIN: bin, POS_BACKUP_RECIPIENT: recipient,
        POS_BACKUP_DB_URL: `postgresql://pos_backup_fixture@127.0.0.1:${port}/postgres?sslmode=disable`, POS_BACKUP_CA_FILE: '',
      }, windowsHide: true });
      await cli('claim');
      assert.match(await readFile(output, 'utf8'), /ready=true\nname=shop-pos-[0-9a-f-]+/);
      const lease = JSON.parse(await readFile(path.join(folder, 'claim.json'), 'utf8'));
      assert.notEqual(lease.id, expired.id);
      await cli('create');
      const archive = path.join(folder, 'backup.age');
      const receipt = JSON.parse(await readFile(path.join(folder, 'receipt.json'), 'utf8'));
      assert.match(receipt.sha256, /^[0-9a-f]{64}$/);
      const encrypted = await readFile(archive);
      assert.match(encrypted.subarray(0, 24).toString(), /^age-encryption\.org\/v1/);
      assert.equal(encrypted.includes(Buffer.from('Closing test')), false);
      assert.equal((await ownerCall('admin_overview')).backup.lastSnapshotAt, null);

      await product('AFTER-SNAPSHOT', 1);
      const destination = config('postgres', 'pos_restore_evidence');
      await assert.rejects(backup.verifyRestore(source, { archive, identity, sha256: receipt.sha256, bin }), /isolated|fresh local/);
      await assert.rejects(backup.verifyRestore(destination, { archive, identity, sha256: '0'.repeat(64), bin }), /checksum/);
      await assert.rejects(backup.verifyRestore(destination, { archive, identity: await age.generateIdentity(), sha256: receipt.sha256, bin }));
      const verified = await backup.verifyRestore(destination, { archive, identity, sha256: receipt.sha256, bin });
      assert.equal(verified.capturedAt, receipt.capturedAt);
      assert.ok(verified.tablesVerified >= 15);
      assert.equal((await target.query("select count(*)::text as rows from pos_shared.products where code = 'AFTER-SNAPSHOT'")).rows[0].rows, '0');
      assert.equal((await target.query("select sum(expense_paisa)::text as amount from pos_shared.drawer_events")).rows[0].amount, '1250');
      await assert.rejects(backup.verifyRestore(destination, { archive, identity, sha256: receipt.sha256, bin }), /must be empty/);

      const completion = { id: lease.id, ...receipt, artifactId: '12345' };
      await assert.rejects(backup.confirmBackup(source, { ...completion, id: expired.id }), /confirmation/);
      assert.match((await cli('complete', '12345')).stdout, /Saved encrypted archive 12345/);
      await backup.confirmBackup(source, completion);
      await assert.rejects(backup.confirmBackup(source, { ...completion, artifactId: '12346' }), /confirmation/);
      assert.equal(await backup.claimBackup(source), null);
      const after = (await ownerCall('admin_overview')).backup;
      assert.equal(after.pending, '0');
      assert.equal(Date.parse(after.lastSnapshotAt), Date.parse(receipt.capturedAt));
    } finally {
      await Promise.all([target.end(), worker.end()]);
    }
  });
});
