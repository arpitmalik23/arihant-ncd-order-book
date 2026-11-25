// Coalesce writes already waiting in the same event-loop turn. Flushing a full
// batch immediately bounds both queue memory and the synchronous work per batch.
const batchSize = 64;

export class WriteQueue {
  #pending = [];
  #scheduled;

  constructor(book) {
    this.book = book;
  }

  submit(operation) {
    return new Promise((resolve, reject) => {
      this.#pending.push({ operation, resolve, reject });
      if (this.#pending.length === batchSize) {
        clearImmediate(this.#scheduled);
        this.#flush();
      } else if (!this.#scheduled) {
        this.#scheduled = setImmediate(() => this.#flush());
      }
    });
  }

  #flush() {
    const pending = this.#pending;
    this.#pending = [];
    this.#scheduled = undefined;
    try {
      if (pending.length === 1) {
        const [entry] = pending;
        entry.resolve(entry.operation());
        return;
      }
      const results = this.book.batch(pending.map(entry => entry.operation));
      results.forEach((result, index) => {
        if (result.error) pending[index].reject(result.error);
        else pending[index].resolve(result.value);
      });
    } catch (error) {
      for (const entry of pending) entry.reject(error);
    }
  }
}
