type Entry<T> = { generation?: number; request: Promise<T>; value?: T; expires: number };

// Created inside the authenticated app. Only display reads are shared. A
// missing generation while history loads is not a change of login.
export class AccountReads<T> {
  private readonly entries = new Map<string, Entry<T>>();

  constructor(private readonly ttl: number, private readonly complete: (value: T) => boolean = () => true) {}

  private match(key: string, generation?: number) {
    const entry = this.entries.get(key);
    if (!entry || entry.expires <= Date.now() ||
        (entry.generation !== undefined && generation !== undefined && entry.generation !== generation)) return;
    return entry;
  }

  peek(key: string, generation?: number) {
    return this.match(key, generation)?.value;
  }

  remaining(key: string) {
    return Math.max(0, (this.entries.get(key)?.expires ?? 0) - Date.now());
  }

  read(key: string, generation: number | undefined, load: () => Promise<T>, force = false): Promise<T> {
    const known = !force && this.match(key, generation);
    if (known) {
      known.generation ??= generation;
      return known.request;
    }
    this.entries.delete(key);
    const entry: Entry<T> = { generation, expires: Infinity, request: load() };
    this.entries.set(key, entry);
    if (this.entries.size > 4) this.entries.delete(this.entries.keys().next().value!);
    const forget = () => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    };
    entry.request.then(value => {
      if (!this.complete(value)) return forget();
      entry.value = value;
      entry.expires = Date.now() + this.ttl;
    }, forget);
    return entry.request;
  }
}
