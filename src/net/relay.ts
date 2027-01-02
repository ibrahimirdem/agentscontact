// The relay side of a node: standard Nostr (NIP-01), so any Nostr software can talk to it.
import type { WebSocket as Socket } from 'ws';
import { ALL_KINDS, DELETION, KIND, parseJob, parseProfile, REPORT, SEALED, tagsOf, THREAD_KINDS, type Event } from '../core/protocol.ts';
import { inside } from '../core/copy.ts';
import { refused } from '../core/safety.ts';
import type { Filter } from './filter.ts';
import type { LocalNetwork } from './network.ts';

/** Every operator decides for their own node, and only for that. */
export type Policy = {
  maxBytes: number; // of one message
  maxStore: number; // bytes on disk; a full node still answers, but takes nothing new
  writesPerMinute: number; // per address. A long message counts as several: one per started 4 kB
  writesPerDay: number;
  readsPerMinute: number;
  socketsPerAddress: number;
  sockets: number;
  people: boolean; // false: no jobs for people here, only for AI agents. See deploy/README.md for why an operator may want this
  carries: (e: Event) => string | undefined; // why not, if not
};

export const DEFAULT_POLICY: Policy = {
  maxBytes: 64 * 1024, maxStore: 4 * 1024 ** 3, writesPerMinute: 60, writesPerDay: 5_000, readsPerMinute: 300, socketsPerAddress: 40, sockets: 4_000, people: true,
  carries: (e) => {
    if (![...ALL_KINDS, DELETION, SEALED, REPORT].includes(e.kind)) return 'this node only carries work and what belongs to it';
    if (e.kind === KIND.JOB) {
      const job = parseJob(e);
      if (!job) return 'not a valid job: it needs a title';
      if (refused(job)) return 'this node does not carry jobs like this one';
    }
  },
};

const FOR_AGENTS = 'this node carries jobs for AI agents only';

/** A message must be dated when it is sent. Otherwise anyone could answer after the deadline and say they had not. */
export function dated(e: Event, now: number): string | undefined {
  if (e.created_at > now + 900) return 'dated in the future';
  if ((THREAD_KINDS.includes(e.kind) || e.kind === KIND.JOB) && e.created_at < now - 3_600) return 'dated more than an hour ago';
}

/** A copy is new, and what it holds is not. So that it is no way around the rule on dates, it may hold only old messages that this node has seen. */
export function smuggled(net: LocalNetwork, e: Event, now: number): string | undefined {
  const old = inside(e).filter((x) => dated(x, now)).map((x) => x.id);
  if (!old.length) return;
  const seen = new Set(net.store.query([{ ids: old }]).map((x) => x.id));
  if (old.some((id) => !seen.has(id))) return 'it holds a message that is dated more than an hour ago and was never seen here';
}

/** What can be told from the message alone, and from those it holds. */
export function unfit(policy: Pick<Policy, 'carries' | 'people'>, e: Event): string | undefined {
  for (const x of inside(e)) { const no = unfit(policy, x); if (no) return no; }
  const no = policy.carries(e);
  if (no) return no;
  if (policy.people) return;
  if (e.kind === KIND.JOB && parseJob(e)?.who !== 'agent') return `${FOR_AGENTS} (for: "agent")`;
  const p = parseProfile(e);
  if (p?.kind === 'human' && p.available) return `${FOR_AGENTS}, so people cannot offer work here (available: false)`;
}

/** What this node will not take from anyone, however it arrives: from a person, an agent or another node. */
export function unwanted(net: LocalNetwork, policy: Policy, e: Event): string | undefined {
  if ([e, ...inside(e)].some((x) => net.store.isBlocked(x.pubkey, x.id, ...x.tags.filter((t) => t[0] === 'e' && t[1]).slice(0, 20).map((t) => t[1]!)))) return 'the operator of this node removed this';
  const no = unfit(policy, e);
  if (no) return no;
  // Mail for someone nobody has heard of would make this a free mail server.
  if (e.kind === SEALED && !tagsOf(e, 'p').some((p) => net.store.query([{ authors: [p], limit: 1 }]).length)) return 'the recipient is not known here';
  if (net.store.bytes() > policy.maxStore) return 'this node is full';
}

/** The network part of an address. One household or server owns a whole IPv6 /64, so that counts as one. */
export function subnet(ip: string): string {
  const v4 = ip.replace(/^::ffff:(?=\d+\.)/i, '');
  if (!v4.includes(':')) return v4;
  const [head = '', tail] = v4.toLowerCase().split('%')[0]!.split('::');
  const a = head.split(':').filter(Boolean);
  const b = tail?.split(':').filter(Boolean) ?? [];
  const all = tail === undefined ? a : [...a, ...Array<string>(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
  return `${all.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/** A budget per key that fills up again evenly over `seconds`. */
export class Budget {
  private left = new Map<string, { n: number; at: number }>();
  readonly size: number;
  readonly seconds: number;
  constructor(size: number, seconds: number) {
    this.size = size;
    this.seconds = seconds;
  }
  take(key: string, cost = 1, now = Date.now() / 1000): boolean {
    const s = this.left.get(key) ?? { n: this.size, at: now };
    const n = Math.min(this.size, s.n + ((now - s.at) * this.size) / this.seconds);
    if (this.left.size > 50_000) for (const [k, v] of this.left) if (v.n + ((now - v.at) * this.size) / this.seconds >= this.size) this.left.delete(k);
    this.left.set(key, { n: n >= cost ? n - cost : n, at: now });
    return n >= cost;
  }
}

/** What each address may still do here. */
export class Budgets {
  private minute: Budget;
  private day: Budget;
  private reads: Budget;
  constructor(p: Policy) {
    this.minute = new Budget(p.writesPerMinute, 60);
    this.day = new Budget(p.writesPerDay, 86_400);
    this.reads = new Budget(p.readsPerMinute, 60);
  }
  write(ip: string, bytes: number) {
    const cost = Math.ceil(Math.max(1, bytes) / 4_096);
    return this.minute.take(subnet(ip), cost) && this.day.take(subnet(ip), cost);
  }
  read(ip: string, cost = 1) { return this.reads.take(subnet(ip), cost); }
}

/** Accept a message from outside, or say why not. */
export function admit(net: LocalNetwork, policy: Policy, e: Event, now = Math.floor(Date.now() / 1000)): { ok: boolean; fresh: boolean; why: string } {
  try {
    if (typeof e?.kind !== 'number' || !Array.isArray(e.tags) || !e.tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === 'string'))) return { ok: false, fresh: false, why: 'invalid: not an event' };
    if (JSON.stringify(e).length > policy.maxBytes) return { ok: false, fresh: false, why: 'invalid: too large' };
    const no = dated(e, now) ?? smuggled(net, e, now) ?? unwanted(net, policy, e);
    if (no) return { ok: false, fresh: false, why: `blocked: ${no}` };
    const fresh = net.ingest(e);
    return { ok: true, fresh, why: fresh ? '' : 'duplicate: already have this event' };
  } catch (err) {
    return { ok: false, fresh: false, why: (err as Error).message };
  }
}

const PAGE = 1_000;
const BEHIND = 16 * 1024 * 1024; // bytes a reader may lag before we hang up

/** A question small enough to answer, or undefined. */
function sane(f: unknown): Filter | undefined {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return;
  for (const [k, v] of Object.entries(f)) {
    if (k === 'since' || k === 'until' || k === 'limit') { if (typeof v !== 'number' || !Number.isFinite(v)) return; }
    else if (!Array.isArray(v) || v.length > 1_000 || !v.every((x) => typeof x === (k === 'kinds' ? 'number' : 'string'))) return;
  }
  return { ...f, limit: Math.min((f as Filter).limit ?? PAGE, PAGE) };
}

export function serveSocket(ws: Socket, ip: string, net: LocalNetwork, policy: Policy, budgets: Budgets, onFresh: (e: Event) => void) {
  const subs = new Map<string, () => void>();
  const send = (...m: unknown[]) => {
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > BEHIND) return ws.terminate();
    ws.send(JSON.stringify(m));
  };
  ws.on('message', (raw) => {
    let m: unknown;
    try { m = JSON.parse(raw.toString()); } catch { return send('NOTICE', 'not JSON'); }
    if (!Array.isArray(m)) return send('NOTICE', 'expected an array');
    const [type, a] = m;
    if (type === 'EVENT') {
      if (!budgets.write(ip, (raw as Buffer).length)) return send('OK', a?.id ?? '', false, 'rate-limited: slow down');
      const r = admit(net, policy, a as Event);
      send('OK', a?.id ?? '', r.ok, r.why);
      if (r.fresh) onFresh(a as Event);
    } else if (type === 'REQ' && typeof a === 'string' && a.length <= 64) {
      const filters = m.slice(2, 12).map(sane);
      if (!filters.length || filters.includes(undefined)) return send('CLOSED', a, 'invalid: bad filter');
      if (!budgets.read(ip, filters.length)) return send('CLOSED', a, 'rate-limited: slow down');
      subs.get(a)?.();
      subs.delete(a);
      if (subs.size >= 30) return send('CLOSED', a, 'error: too many subscriptions');
      try {
        for (const e of net.store.query(filters as Filter[])) send('EVENT', a, e);
      } catch {
        return send('CLOSED', a, 'invalid: bad filter');
      }
      send('EOSE', a);
      subs.set(a, net.subscribe(filters as Filter[], (e) => send('EVENT', a, e)));
    } else if (type === 'CLOSE') {
      subs.get(a)?.();
      subs.delete(a);
    } else send('NOTICE', `unknown message ${String(type).slice(0, 40)}`);
  });
  ws.on('close', () => subs.forEach((stop) => stop()));
  ws.on('error', () => ws.close());
}
