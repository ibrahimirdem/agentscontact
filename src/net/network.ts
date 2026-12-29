// Where messages go. The rest of the code neither knows nor cares: a set of relays, a local database,
// or an array in memory all look the same, because every message carries its own proof.
import { verifyEvent } from 'nostr-tools/pure';
import { DELETION, KIND, type Event } from '../core/protocol.ts';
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
    if (e.kind !== DELETION && this.store.query([{ kinds: [DELETION], authors: [e.pubkey], '#e': [e.id], limit: 1 }]).length && this.mayGo(e)) throw new Error('blocked: its author deleted this');
    if (!this.store.put(e)) return false;
    if (e.kind === DELETION) {
      const ids = e.tags.filter((t) => t[0] === 'e' && t[1]).map((t) => t[1]!);
      const gone = ids.length ? this.store.query([{ ids, authors: [e.pubkey] }]).filter((x) => this.mayGo(x)) : [];
      this.store.remove(gone.map((x) => x.id));
    }
    for (const s of this.subs) if (s.filters.some((f) => matches(f, e))) s.on(e);
    return true;
  }

  /** What people say about themselves is theirs to take back. A job someone was hired for is also the other side's proof. */
  private mayGo(e: Event): boolean {
    if (e.kind === KIND.JOB) return !this.store.query([{ kinds: [KIND.HIRE], '#e': [e.id], limit: 1 }]).length;
    if (e.kind === KIND.OFFER) return !this.store.query([{ kinds: [KIND.HIRE, KIND.PASS], '#e': [e.id], limit: 1 }]).length;
    return e.kind === KIND.PROFILE || e.kind === KIND.VOUCH || e.kind === KIND.MANDATE || e.kind === KIND.COPY;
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

const PAGE = 1_000; // what one question asks for; most relays give 500
const FEW = 100; // no relay stops this early, so a shorter page is the last one
const MOST = 50_000; // and nobody reads more than this at once
const FILTERS = 10; // per question, and values per filter: what common relays accept
const VALUES = 200;

/** Long lists of ids or authors, cut into filters a relay will take. */
export function split(f: Filter): Filter[] {
  for (const [k, v] of Object.entries(f)) {
    if (!Array.isArray(v) || v.length <= VALUES) continue;
    const out: Filter[] = [];
    for (let i = 0; i < v.length; i += VALUES) out.push(...split({ ...f, [k]: v.slice(i, i + VALUES) }));
    return out;
  }
  return [f];
}

const HEX = /^[0-9a-f]{64}$/;
/**
 * Keys and ids also come out of tags that strangers wrote. One that is none makes a strict relay refuse the whole question, and
 * with it the answers about everything else. Nothing can match it, so it is not asked for.
 */
export function askable(filters: Filter[]): Filter[] {
  return filters.flatMap((f) => {
    const out: Filter = { ...f };
    for (const k of ['ids', 'authors', '#e', '#p'] as const) {
      if (!f[k]) continue;
      out[k] = f[k].filter((x) => HEX.test(x));
      if (!out[k].length) return [];
    }
    return [out];
  });
}

/** What happened when a relay was given what it lacked. `took`: what it has now. `said`: why it did not want some of it. */
export type Refill = { url: string; lacked: number; took: number; said: string[] };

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
  private rest = 0;

  constructor(url: string) {
    this.url = url;
  }

  private connect(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve();
    if (Date.now() < this.rest) return Promise.reject(new Error(`${this.url} is unreachable`)); // it was a moment ago: do not knock on every question
    return (this.opening ??= new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      let opened = false;
      const timer = setTimeout(() => ws.close(), 6_000);
      ws.onopen = () => {
        opened = true;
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
        if (!opened) this.rest = Date.now() + this.wait - 50;
        if (!this.closed && [...this.subs.values()].some((s) => s.on)) setTimeout(() => void this.connect().catch(() => {}), this.wait);
        this.wait = Math.min(this.wait * 2, 60_000);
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

  /**
   * Everything that matches. Relays answer with their newest few hundred, however much was asked for, so a filter
   * without a limit is read page by page: what is missing would otherwise be missing without anybody noticing.
   */
  async query(filters: Filter[]): Promise<Event[]> {
    const all = new Map<string, Event>();
    const read = async (fs: Filter[]) => {
      const es = await this.ask(fs);
      const fresh = es.filter((e) => !all.has(e.id));
      for (const e of fresh) all.set(e.id, e);
      return { es, fresh: fresh.length };
    };
    const parts = askable(filters).flatMap(split);
    for (let i = 0; i < parts.length; i += FILTERS) {
      const some = parts.slice(i, i + FILTERS);
      const first = await read(some.map((f) => ({ limit: PAGE, ...f })));
      for (const f of some) {
        if (f.limit !== undefined) continue;
        let page = first.es.filter((e) => matches(f, e));
        while (page.length >= FEW && all.size < MOST) {
          const next = await read([{ ...f, until: Math.min(...page.map((e) => e.created_at)), limit: PAGE }]);
          if (!next.fresh) break;
          page = next.es;
        }
      }
    }
    return [...all.values()];
  }

  private async ask(filters: Filter[], timeout = 8_000): Promise<Event[]> {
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

  /**
   * Give this relay what it lacks of these, newest first, a few at a time. A relay's yes is not worth much: some say it
   * and drop the message, because it is much like another. So ask for them back, and stop when none is there. And some
   * clear away what is older than a day or so: what is older than all they have would be gone again in a minute.
   */
  async refill(events: Event[], most = 100): Promise<Refill> {
    const kept = async (es: Event[]) => new Set((await this.query([{ ids: es.map((e) => e.id) }])).map((e) => e.id));
    const has = await kept(events);
    const lacks = events.filter((e) => !has.has(e.id)).sort((a, b) => b.created_at - a.created_at);
    const since = has.size ? Math.min(...events.filter((e) => has.has(e.id)).map((e) => e.created_at)) : 0;
    const wanted = lacks.filter((e) => e.created_at >= since).slice(0, most);
    const said = new Set<string>();
    if (lacks.some((e) => e.created_at < since)) said.add(`nothing from before ${new Date(since * 1000).toISOString().slice(0, 16)}Z is kept here`);
    let took = 0;
    for (let i = 0; i < wanted.length; i += 3) {
      const some = wanted.slice(i, i + 3);
      let yes = 0;
      for (const e of some) await this.publish(e).then(() => yes++, (x: Error) => said.add(x.message));
      const stayed = (await kept(some)).size;
      took += stayed;
      if (stayed < yes) said.add('yes, but it did not keep all of them');
      if (!stayed) break;
    }
    return { url: this.url, lacked: lacks.length, took, said: [...said] };
  }

  subscribe(all: Filter[], on: (e: Event) => void): () => void {
    const filters = askable(all);
    if (!filters.length) return () => {};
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

/** Many relays at once. A message is out as soon as one of them takes it; blocking it means blocking all of them. */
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

  /**
   * Relays forget, and some refuse a text that is much like the one before. A message carries its own signature, so
   * anyone may hand it over again. Give this only what its authors did not take back.
   */
  async refill(events: Event[]): Promise<Refill[]> {
    return Promise.all(this.links.map((l) => l.refill(events).catch((e: Error) => ({ url: l.url, lacked: 0, took: 0, said: [e.message] }))));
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
