/**
 * Minimal async queue used to bridge push-style ACP notifications and the
 * pull-style async generator that the AgentArts runtime turns into SSE.
 */

/**
 * @template T
 */
export class AsyncQueue {
  #items = [];
  #waiters = [];
  #closed = false;

  /**
   * @param {T} item
   * @returns {void}
   */
  push(item) {
    if (this.#closed) {
      return;
    }
    const waiter = this.#waiters.shift();
    if (waiter !== undefined) {
      waiter.resolve({ value: item, done: false });
      return;
    }
    this.#items.push(item);
  }

  /** Finish the queue; pending and future readers observe `done`. */
  close() {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) {
      waiter.resolve({ value: undefined, done: true });
    }
  }

  /**
   * Fail the queue; pending and future readers reject with `error`.
   *
   * @param {unknown} error
   */
  fail(error) {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) {
      waiter.reject(error);
    }
  }

  /**
   * @returns {Promise<{ value: T | undefined, done: boolean }>}
   */
  next() {
    const item = this.#items.shift();
    if (item !== undefined) {
      return Promise.resolve({ value: item, done: false });
    }
    if (this.#closed) {
      return Promise.resolve({ value: undefined, done: true });
    }
    return new Promise((resolve, reject) => {
      this.#waiters.push({ resolve, reject });
    });
  }

  /** Support `for await (const item of queue)`. */
  [Symbol.asyncIterator]() {
    return this;
  }
}

/**
 * Resolve with `promise`, or reject with a timeout error after `ms`.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {() => Error} makeError
 * @returns {Promise<T>}
 */
export function withTimeout(promise, ms, makeError) {
  if (!Number.isFinite(ms) || ms <= 0) {
    return promise;
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(makeError()), ms);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Sleep for `ms` (unref'd so it never keeps the process alive by itself).
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  });
}
