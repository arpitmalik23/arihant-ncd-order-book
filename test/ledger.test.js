import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { Book, Fault } from '../book.js';

const issue = {
  name: 'Atomic allocation', min_units: 1, face_value_paise: 100000,
  categories: [{ code: 'IV', quota_units: 100, per_pan_limit_paise: 500000 }],
  series: [{ code: 'S1', tenor_months: 12, coupon_bps: 910, frequency: 'annual', cap_units: 100 }]
};
const lines = units => ({ lines: [{ series: 'S1', units }] });

test('a validation error rolls back only its request within a group commit', t => {
  const book = new Book(':memory:');
  t.after(() => book.db.close());
  const id = book.create(issue).body.id;
  const seed = { client_code: 'A', pan: 'ABCDE1234F', category: 'IV' };
  const results = book.batch([
    () => book.seed(seed),
    // The issue and its category have both been inserted when validation fails.
    () => book.create({ ...issue, series: [{ ...issue.series[0], cap_units: -1 }] }),
    () => book.apply(id, book.client('A'), 'first', lines(5)),
    () => book.apply(id, book.client('A'), 'second', lines(1)),
    () => book.apply(id, book.client('A'), 'first', lines(5))
  ]);
  assert.equal(results[0].value.status, 201);
  assert(results[1].error instanceof Fault);
  assert.equal(results[1].error.status, 422);
  assert.equal(results[2].value.body.sequence_no, 1);
  assert.equal(results[3].value.body.reason, 'pan_limit_exceeded');
  assert.equal(results[4].value.replay, true);
  assert.equal(book.sql('SELECT count(*) AS n FROM issues').get().n, 1);
  assert.equal(book.sql('SELECT count(*) AS n FROM cats').get().n, 1);
  assert.equal(book.state(id).categories[0].accepted_units, 5);
});

test('a storage error rolls back the entire batch, including receipt, PAN and counters', t => {
  const book = new Book(':memory:');
  t.after(() => book.db.close());
  const id = book.create(issue).body.id;
  book.seed({ client_code: 'A', pan: 'ABCDE1234F', category: 'IV' });
  const user = book.client('A');
  const apply = () => book.apply(id, user, 'retry', lines(5));
  assert.throws(() => book.batch([apply, () => book.db.exec('INSERT INTO missing_table VALUES (1)')]), /no such table/);
  assert.equal(book.state(id).categories[0].accepted_units, 0);
  for (const table of ['exposure', 'apps', 'events']) {
    assert.equal(book.sql('SELECT count(*) AS n FROM ' + table).get().n, 0);
  }
  const retry = apply();
  assert.equal(retry.status, 201);
  assert.equal(retry.body.sequence_no, 1);
});

test('a failure at COMMIT returns no receipts and leaves the connection reusable', t => {
  const book = new Book(':memory:');
  t.after(() => book.db.close());
  book.db.exec(`
    CREATE TABLE parent(id INTEGER PRIMARY KEY);
    CREATE TABLE child(parent_id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
  `);
  assert.throws(() => book.batch([
    () => book.create(issue),
    () => book.db.exec('INSERT INTO child VALUES(1)')
  ]), /FOREIGN KEY/);
  assert.equal(book.sql('SELECT count(*) AS n FROM issues').get().n, 0);
  assert.equal(book.create(issue).status, 201);
});

test('independent database writers serialize shared PAN and reversed-series bookings', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ncd-writers-'));
  const path = join(dir, 'book.sqlite');
  const book = new Book(path);
  const workers = [];
  t.after(async () => {
    await Promise.all(workers.map(w => w.terminate()));
    book.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const id = book.create({
    ...issue, categories: [{ code: 'IV', quota_units: 100, per_pan_limit_paise: 1000000 }],
    series: [issue.series[0], { ...issue.series[0], code: 'S2' }]
  }).body.id;
  for (const client_code of ['A', 'B']) {
    book.seed({ client_code, category: 'IV', pan: 'ABCDE1234F' });
    workers.push(new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const { Book } = require(workerData.module);
      const book = new Book(workerData.path);
      const user = book.client(workerData.client_code);
      const codes = user.client === 'A' ? ['S1','S2'] : ['S2','S1'];
      const lines = codes.map(series => ({ series, units: 1 }));
      parentPort.once('message', () => {
        const receipts = [];
        for (let i = 0; i < 10; i++) {
          receipts.push(...book.batch(['a','b'].map(prefix =>
            () => book.apply(workerData.id, user, prefix+i, { lines })
          )).map(r => r.value));
        }
        book.db.close();
        parentPort.postMessage(receipts);
      });
      parentPort.postMessage('ready');
    `, { eval: true, workerData: { module: fileURLToPath(new URL('../book.js', import.meta.url)), path, id, client_code } }));
  }
  await Promise.all(workers.map(w => once(w, 'message')));
  const completed = workers.map(w => once(w, 'message'));
  workers.forEach(w => w.postMessage('go'));
  const receipts = (await Promise.all(completed)).flat(2);
  const seq = receipts.filter(r => r.status === 201).map(r => r.body.sequence_no);
  assert.deepEqual(seq.sort((a,b) => a-b), [1,2,3,4,5]);
  assert.equal(receipts.filter(r => r.body.reason === 'pan_limit_exceeded').length, 35);
  const state = book.state(id);
  assert.equal(state.categories[0].accepted_units, 10);
  assert.deepEqual(state.series.map(s => s.accepted_units), [5,5]);
});
