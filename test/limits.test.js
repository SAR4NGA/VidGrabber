import test from 'node:test';
import assert from 'node:assert/strict';

import { createSemaphore } from '../src/main/limits.js';

test('bounds concurrency and hands slots to waiters FIFO', async () => {
  const sem = createSemaphore(2);

  await sem.acquire();
  await sem.acquire();
  assert.equal(sem.active, 2);
  assert.equal(sem.pending, 0);

  const order = [];
  const third = sem.acquire().then(() => order.push('third'));
  const fourth = sem.acquire().then(() => order.push('fourth'));

  assert.equal(sem.pending, 2);
  assert.equal(sem.active, 2);

  sem.release();
  await third;
  assert.deepEqual(order, ['third']);
  assert.equal(sem.active, 2, 'slot is handed over, not freed');

  sem.release();
  await fourth;
  assert.deepEqual(order, ['third', 'fourth']);

  sem.release();
  sem.release();
  assert.equal(sem.active, 0);
});

test('never exceeds the limit under a burst', async () => {
  const sem = createSemaphore(3);
  let running = 0;
  let peak = 0;

  const jobs = Array.from({ length: 12 }, () =>
    (async () => {
      await sem.acquire();
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      sem.release();
    })(),
  );

  await Promise.all(jobs);
  assert.ok(peak <= 3, `peak concurrency ${peak} exceeded the limit`);
  assert.equal(sem.active, 0);
});

test('clamps an invalid limit to at least one', () => {
  assert.equal(createSemaphore(0).limit, 1);
  assert.equal(createSemaphore(-5).limit, 1);
  assert.equal(createSemaphore(4.9).limit, 4);
});
