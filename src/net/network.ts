// Where messages go. The rest of the code neither knows nor cares: a set of relays, a local database,
// or an array in memory all look the same, because every message carries its own proof.
import { verifyEvent } from 'nostr-tools/pure';
import type { Event } from '../core/protocol.ts';
import { matches, newer, slotOf, type Filter } from './filter.ts';
import type { Store } from './store.ts';

export interface Network {
  /** Resolves with where it was accepted; throws if nobody accepted it. */
  publish(e: Event): Promise<string[]>;
  query(filters: Filter[]): Promise<Event[]>;
  subscribe(filters: Filter[], on: (e: Event) => void): () => void;
  close(): void;
}

export class LocalNetwork implements Network {
  private subs = new Set<{ filters: Filter[]; on: (e: Event) => void }>();
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** Verify, store and hand on. Returns false for something already known. */
  ingest(e: Event): boolean {
    if (!verifyEvent(e)) throw new Error('invalid: bad id or signature');
    if (!this.store.put(e)) return false;
    for (const s of this.subs) if (s.filters.some((f) => matches(f, e))) s.on(e);
    return true;
  }

  async publish(e: Event) {
    this.ingest(e);
    return ['local'];
  }
  async query(filters: Filter[]) { return this.store.query(filters); }
  subscribe(filters: Filter[], on: (e: Event) => void) {
    const s = { filters, on };
    this.subs.add(s);
    return () => void this.subs.delete(s);
  }
  close() { this.store.close(); }
}

type Pending = { events: Event[]; done: (e: Event[]) => void; on?: (e: Event) => void };

/** One relay over WebSocket, reconnecting by itself. Works in browsers and in Node. */
class RelayLink {
  readonly url: string;
  private ws?: WebSocket;
  private opening?: Promise<void>;
  private subs = new Map<string, { filters: Filter[] } & Pending>();
  private oks = new Map<string, (r: { ok: boolean; why: string }) => void>();
  private n = 0;
  private closed = false;
  private wait = 1_000;

  constructor(url: string) {
    this.url = url;
  }

  private connect(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve();
    return (this.opening ??= new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const timer = setTimeout(() => ws.close(), 6_000);
      ws.onopen = () => {
        clearTimeout(timer);
        this.wait = 1_000;
        this.opening = undefined;
        for (const [id, s] of this.subs) if (s.on) ws.send(JSON.stringify(['REQ', id, ...s.filters])); // live subscriptions survive a reconnect
        resolve();
      };
      ws.onmessage = (m) => this.receive(String(m.data));
      ws.onerror = () => {};
      ws.onclose = () => {
        clearTimeout(timer);
        this.opening = undefined;
        reject(new Error(`${this.url} is unreachable`));
        for (const [id, s] of this.subs) if (!s.on) { this.subs.delete(id); s.done(s.events); }
        for (const settle of this.oks.values()) settle({ ok: false, why: 'connection closed' });
        if (!this.closed && [...this.subs.values()].some((s) => s.on)) {
          setTimeout(() => void this.connect().catch(() => {}), this.wait);
          this.wait = Math.min(this.wait * 2, 60_000);
        }
      };
    }));
  }

  private receive(text: string) {
    let m: unknown[];
    try { m = JSON.parse(text); } catch { return; }
    const [type, id] = m as [string, string];
    if (type === 'EVENT') {
      const s = this.subs.get(id);
      const e = m[2] as Event;
      if (!s || !s.filters.some((f) => matches(f, e)) || !verifyEvent(e)) return; // relays are not trusted
      if (s.on) s.on(e);
      else s.events.push(e);
    } else if (type === 'EOSE' || type === 'CLOSED') {
      const s = this.subs.get(id);
      if (s && !s.on) {
        this.subs.delete(id);
        if (type === 'EOSE') this.ws?.send(JSON.stringify(['CLOSE', id]));
        s.done(s.events);
      }
    } else if (type === 'OK') {
      this.oks.get(id)?.({ ok: m[2] === true, why: String(m[3] ?? '') });
    }
  }

  async query(filters: Filter[], timeout = 8_000): Promise<Event[]> {
    await this.connect();
    const id = `q${++this.n}`;
    return new Promise((done) => {
      const timer = setTimeout(() => { if (this.subs.delete(id)) done(s.events); }, timeout);
      const s = { filters, events: [] as Event[], done: (es: Event[]) => { clearTimeout(timer); done(es); } };
      this.subs.set(id, s);
      this.ws!.send(JSON.stringify(['REQ', id, ...filters]));
    });
  }

  async publish(e: Event, timeout = 8_000): Promise<void> {
    await this.connect();
    const r = await new Promise<{ ok: boolean; why: string }>((settle) => {
      const timer = setTimeout(() => settle({ ok: false, why: 'no answer' }), timeout);
      this.oks.set(e.id, (r) => { clearTimeout(timer); settle(r); });
      this.ws!.send(JSON.stringify(['EVENT', e]));
    });
    this.oks.delete(e.id);
    if (!r.ok) throw new Error(r.why || 'refused');
  }

  subscribe(filters: Filter[], on: (e: Event) => void): () => void {
    const id = `s${++this.n}`;
    this.subs.set(id, { filters, events: [], done: () => {}, on });
    const live = this.ws?.readyState === WebSocket.OPEN;
    if (live) this.ws!.send(JSON.stringify(['REQ', id, ...filters]));
    else void this.connect().catch(() => {});
    return () => {
      this.subs.delete(id);
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(['CLOSE', id]));
    };
  }

  close() {
    this.closed = true;
    this.subs.clear();
    this.ws?.close();
  }
}

/** Many relays at once. A message is out as soon as one of them takes it; blocking it means blocking all of them. */
/** Wait for everyone, but once one has succeeded give the others only a moment: a dead relay must not slow down the rest. */
function enough<T>(tasks: Promise<T>[], grace = 1_200): Promise<(PromiseSettledResult<T> | undefined)[]> {
  return new Promise((done) => {
    const out: (PromiseSettledResult<T> | undefined)[] = tasks.map(() => undefined);
    let left = tasks.length;
    let timer: ReturnType<typeof setTimeout> | undefined;
    tasks.forEach((t, i) => void t.then((value) => { out[i] = { status: 'fulfilled', value }; }, (reason) => { out[i] = { status: 'rejected', reason }; }).then(() => {
      if (--left === 0) { clearTimeout(timer); done(out); } else if (out[i]!.status === 'fulfilled') timer ??= setTimeout(() => done([...out]), grace);
    }));
  });
}

export class RelayNetwork implements Network {
  private links: RelayLink[];

  constructor(urls: string[]) {
    if (urls.length === 0) throw new Error('at least one relay is needed');
    this.links = [...new Set(urls)].map((u) => new RelayLink(u));
  }

  async publish(e: Event) {
    const results = await enough(this.links.map((l) => l.publish(e)));
    const ok = this.links.filter((_, i) => results[i]?.status === 'fulfilled').map((l) => l.url);
    if (ok.length === 0) {
      throw new Error(`no relay accepted the message: ${results.map((r, i) => `${this.links[i]!.url}: ${(r as PromiseRejectedResult).reason?.message}`).join('; ')}`);
    }
    return ok;
  }

  async query(filters: Filter[]) {
    const results = (await enough(this.links.map((l) => l.query(filters)))).filter((r) => r !== undefined);
    if (results.every((r) => r.status === 'rejected')) throw new Error(`no relay is reachable: ${this.links.map((l) => l.url).join(', ')}`);
    return merge(results.flatMap((r) => (r.status === 'fulfilled' ? r.value : [])));
  }

  subscribe(filters: Filter[], on: (e: Event) => void) {
    const seen = new Set<string>();
    const stops = this.links.map((l) => l.subscribe(filters, (e) => {
      if (seen.has(e.id)) return;
      seen.add(e.id);
      on(e);
    }));
    return () => stops.forEach((s) => s());
  }

  close() { this.links.forEach((l) => l.close()); }
}

/** Relays may hold different versions of the same thing: keep the newest of each. */
export function merge(events: Event[]): Event[] {
  const out = new Map<string, Event>();
  for (const e of events) {
    const key = slotOf(e) ?? e.id;
    const old = out.get(key);
    if (!old || newer(e, old)) out.set(key, e);
  }
  return [...out.values()].sort((a, b) => b.created_at - a.created_at);
}
