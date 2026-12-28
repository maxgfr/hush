/**
 * The part of IndexedDB the app uses, in memory: write transactions run one after the other and
 * reach the store only when they commit, and a full storage is reported at that moment.
 */
type Handler = (() => void) | null;

class FakeRequest {
  result: unknown;
  error: unknown = null;
  onsuccess: Handler = null;
  onerror: Handler = null;
  onupgradeneeded: Handler = null;
  onblocked: Handler = null;
}

const later = () => new Promise((r) => setTimeout(r, 0));

class FakeTransaction {
  error: unknown = null;
  oncomplete: Handler = null;
  onabort: Handler = null;
  onerror: Handler = null;
  private readonly work: { req: FakeRequest; run: (data: Map<string, unknown>) => unknown }[] = [];
  private aborted = false;
  private wrote = false;

  constructor(
    private readonly idb: FakeIndexedDB,
    private readonly name: string,
    private readonly write: boolean,
  ) {
    const before = write ? idb.writes : Promise.resolve();
    const done = before.then(() => this.play());
    if (write) idb.writes = done;
  }

  abort(): void {
    this.aborted = true;
  }

  objectStore() {
    const add = (run: (data: Map<string, unknown>) => unknown) => {
      const req = new FakeRequest();
      this.work.push({ req, run });
      return req;
    };
    const put = (value: unknown, key: string) => (data: Map<string, unknown>) => {
      this.wrote = true;
      data.set(key, structuredClone(value));
      return key;
    };
    return {
      get: (key: string) => add((data) => structuredClone(data.get(key))),
      put: (value: unknown, key: string) => add(put(value, key)),
      add: (value: unknown, key: string) =>
        add((data) => {
          if (data.has(key)) throw new DOMException("exists", "ConstraintError");
          return put(value, key)(data);
        }),
      delete: (key: string) => add((data) => void data.delete(key)),
      clear: () => add((data) => void data.clear()),
    };
  }

  private async play(): Promise<void> {
    await later();
    const data = new Map(this.idb.databases.get(this.name));
    for (let next = this.work.shift(); next && !this.aborted; next = this.work.shift()) {
      try {
        next.req.result = next.run(data);
        next.req.onsuccess?.();
      } catch (e) {
        next.req.error = e;
        this.error = e;
        this.aborted = true;
        next.req.onerror?.();
      }
      await later();
    }
    if (this.write && this.idb.refuses) {
      this.error = new DOMException("refused", "UnknownError");
      this.aborted = true;
    }
    if (!this.aborted && this.wrote && this.idb.full) {
      this.error = new DOMException("full", "QuotaExceededError");
      this.aborted = true;
    }
    if (this.aborted) {
      this.onabort?.();
      return;
    }
    // One that only read must not put back what it saw over a write made meanwhile.
    if (this.write) this.idb.databases.set(this.name, data);
    this.oncomplete?.();
  }
}

export class FakeIndexedDB {
  readonly databases = new Map<string, Map<string, unknown>>();
  writes: Promise<void> = Promise.resolve();
  full = false;
  /** Another tab has the database open: deleting it waits for that tab. */
  held = false;
  /** The browser fails every write and deletion. */
  refuses = false;

  open(name: string): FakeRequest {
    const req = new FakeRequest();
    req.result = {
      createObjectStore: () => {},
      transaction: (_store: string, mode: string) =>
        new FakeTransaction(this, name, mode === "readwrite"),
      close: () => {},
    };
    void later().then(() => {
      if (!this.databases.has(name)) {
        this.databases.set(name, new Map());
        req.onupgradeneeded?.();
      }
      req.onsuccess?.();
    });
    return req;
  }

  deleteDatabase(name: string): FakeRequest {
    const req = new FakeRequest();
    if (!this.held && !this.refuses) this.databases.delete(name);
    void later().then(() => {
      if (this.refuses) req.onerror?.();
      else if (this.held) req.onblocked?.();
      else req.onsuccess?.();
    });
    return req;
  }
}
