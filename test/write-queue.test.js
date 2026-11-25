import test from 'node:test';
import assert from 'node:assert/strict';
import { Book } from '../book.js';
import { WriteQueue } from '../write-queue.js';

test('queued writes preserve sequence order and the close boundary across batches', async t => {
  const book = new Book(':memory:');
  t.after(() => book.db.close());
  const queue = new WriteQueue(book);
  const client = 'test-account';
  book.seed({ client_code: client, pan: 'ABCDE1234F', category: 'I' });
  const user = book.client(client);
  const { body: issue } = book.create({
    name: 'Ordering', min_units: 10, face_value_paise: 100000,
    categories: [{ code: 'I', quota_units: 3000 }],
    series: [{ code: 'S1', cap_units: 3000, tenor_months: 12, frequency: 'annual', coupon_bps: 900 }]
  });
  const apply = key => queue.submit(() =>
    book.apply(issue.id, user, key, { lines: [{ series: 'S1', units: 10 }] }));

  const before = Array.from({ length: 130 }, (_, i) => apply(String(i)));
  const closing = queue.submit(() => book.close(issue.id));
  const after = Array.from({ length: 20 }, (_, i) => apply('late-' + i));
  const receipts = await Promise.all(before);
  receipts.forEach((r, i) => {
    assert.equal(r.status, 201);
    assert.equal(r.body.sequence_no, i + 1);
  });
  assert.equal((await closing).body.categories[0].accepted_units, 1300);
  for (const response of await Promise.all(after)) assert.equal(response.body.reason, 'issue_closed');
  assert.deepEqual((await apply('0')).body, receipts[0].body);
});
