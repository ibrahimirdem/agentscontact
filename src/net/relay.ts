// The relay side of a node: standard Nostr (NIP-01), so any Nostr software can talk to it.
import type { WebSocket as Socket } from 'ws';
import { ALL_KINDS, KIND, parseJob, THREAD_KINDS, type Event } from '../core/protocol.ts';
import { refused } from '../core/safety.ts';
import type { Filter } from './filter.ts';
import type { LocalNetwork } from './network.ts';

export type Policy = {
  maxBytes: number;
  perMinute: number; // messages one address may send
  /** What this node will not carry. Every operator decides for their own node, and only for that. */
  carries: (e: Event) => string | undefined;
};

const OTHER_KINDS = [0, 3, 5, 1059, 1984, 10_002, 10_050]; // profiles, follows, deletions, private messages, reports, relay lists

export const DEFAULT_POLICY: Policy = {
  maxBytes: 128 * 1024,
  perMinute: 120,
  carries: (e) => {
    if (!ALL_KINDS.includes(e.kind) && !OTHER_KINDS.includes(e.kind)) return 'this node only carries work and what belongs to it';
    if (e.kind === KIND.JOB) {
      const job = parseJob(e);
      if (!job) return 'not a valid job: it needs a title';
      if (refused(job)) return 'this node does not carry jobs like this one';
    }
  },
};

/** A message must be dated when it is sent. Otherwise anyone could answer after the deadline and say they had not. */
export function dated(e: Event, now: number): string | undefined {
  if (e.created_at > now + 900) return 'dated in the future';
  if ((THREAD_KINDS.includes(e.kind) || e.kind === KIND.JOB) && e.created_at < now - 3_600) return 'dated more than an hour ago';
}

export class RateLimit {
  private seen = new Map<string, { n: number; until: number }>();
  readonly perMinute: number;
  constructor(perMinute: number) {
    this.perMinute = perMinute;
  }
  ok(key: string, now = Date.now()): boolean {
    const s = this.seen.get(key);
    if (!s || s.until < now) {
      if (this.seen.size > 10_000) this.seen.clear();
      this.seen.set(key, { n: 1, until: now + 60_000 });
      return true;
    }
    return ++s.n <= this.perMinute;
  }
}

/** Accept a message from outside, or say why not. */
export function admit(net: LocalNetwork, policy: Policy, e: Event, now = Math.floor(Date.now() / 1000)): { ok: boolean; fresh: boolean; why: string } {
  try {
    if (typeof e?.kind !== 'number' || !Array.isArray(e.tags)) return { ok: false, fresh: false, why: 'invalid: not an event' };
    if (JSON.stringify(e).length > policy.maxBytes) return { ok: false, fresh: false, why: 'invalid: too large' };
    const no = dated(e, now) ?? policy.carries(e);
    if (no) return { ok: false, fresh: false, why: `blocked: ${no}` };
    const fresh = net.ingest(e);
    return { ok: true, fresh, why: fresh ? '' : 'duplicate: already have this event' };
  } catch (err) {
    return { ok: false, fresh: false, why: (err as Error).message };
  }
}

export function serveSocket(ws: Socket, ip: string, net: LocalNetwork, policy: Policy, limit: RateLimit, onFresh: (e: Event) => void) {
  const subs = new Map<string, () => void>();
  const send = (...m: unknown[]) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m));
  ws.on('message', (raw) => {
    let m: unknown;
    try { m = JSON.parse(raw.toString()); } catch { return send('NOTICE', 'not JSON'); }
    if (!Array.isArray(m)) return send('NOTICE', 'expected an array');
    const [type, a] = m;
    if (type === 'EVENT') {
      if (!limit.ok(ip)) return send('OK', a?.id ?? '', false, 'rate-limited: slow down');
      const r = admit(net, policy, a as Event);
      send('OK', a?.id ?? '', r.ok, r.why);
      if (r.fresh) onFresh(a as Event);
    } else if (type === 'REQ' && typeof a === 'string') {
      const filters = m.slice(2, 12) as Filter[];
      if (!filters.every((f) => f && typeof f === 'object' && !Array.isArray(f))) return send('CLOSED', a, 'invalid: bad filter');
      subs.get(a)?.();
      if (subs.size > 30) return send('CLOSED', a, 'error: too many subscriptions');
      try {
        for (const e of net.store.query(filters).reverse()) send('EVENT', a, e);
      } catch {
        return send('CLOSED', a, 'invalid: bad filter');
      }
      send('EOSE', a);
      subs.set(a, net.subscribe(filters, (e) => send('EVENT', a, e)));
    } else if (type === 'CLOSE') {
      subs.get(a)?.();
      subs.delete(a);
    } else send('NOTICE', `unknown message ${String(type)}`);
  });
  ws.on('close', () => subs.forEach((stop) => stop()));
  ws.on('error', () => ws.close());
}
