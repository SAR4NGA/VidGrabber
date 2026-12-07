// A tiny FIFO counting semaphore. Used to bound how many downloads run at
// once. Plain ESM with no Electron imports so it can be unit-tested.

/**
 * @param {number} limit maximum concurrent holders (>= 1)
 */
export function createSemaphore(limit) {
  const max = Math.max(1, Math.floor(limit) || 1);
  let active = 0;
  const waiters = [];

  return {
    get limit() {
      return max;
    },
    get active() {
      return active;
    },
    get pending() {
      return waiters.length;
    },
    acquire() {
      if (active < max) {
        active += 1;
        return Promise.resolve();
      }
      return new Promise((resolve) => waiters.push(resolve));
    },
    release() {
      const next = waiters.shift();
      if (next) {
        // Hand the slot straight to the next waiter; `active` is unchanged.
        next();
      } else if (active > 0) {
        active -= 1;
      }
    },
  };
}
