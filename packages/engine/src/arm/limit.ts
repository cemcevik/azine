/** Runs at most `max` tasks at once; the rest wait their turn in order. */
export class ConcurrencyLimit {
  readonly #max: number;
  readonly #waiting: (() => void)[] = [];
  #active = 0;

  constructor(max: number) {
    this.#max = max;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    // A finished task hands its slot straight to the next waiter, so a task
    // arriving meanwhile can't take it first.
    if (this.#active < this.#max) {
      this.#active += 1;
    } else {
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    }

    try {
      return await task();
    } finally {
      const next = this.#waiting.shift();

      if (next === undefined) {
        this.#active -= 1;
      } else {
        next();
      }
    }
  }
}
