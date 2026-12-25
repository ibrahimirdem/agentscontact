// Whom can I trust, and for how much?
//
// A global score can always be faked: whoever can create identities for free can create reviewers for
// free (Cheng & Friedman 2005 prove that no symmetric reputation function resists this). So there is no
// global score here. Trust is a flow from *me*: I trust those whose work I accepted, they trust those
// whose work they accepted, and a stranger is worth what can flow to them through those pipes.
//
// The capacity of a pipe is value actually delivered and accepted. By max-flow/min-cut, a gang of any
// number of fake accounts can never receive more than the total of the pipes that honest people
// connected to it. To be trusted with X, first deliver X of real work to someone I can reach.
import type { JobState } from './lifecycle.ts';
import { BPS } from './lifecycle.ts';
import type { Vouch } from './protocol.ts';

export type Evidence = { from: string; to: string; good: number; bad: number; at: number; job?: string };
export type TrustOptions = {
  at: number;
  halfLife: number; // seconds until old evidence counts half
  failureCost: number; // one unit of failure cancels this many units of success
  rates: Record<string, number>; // currency → credits; each viewer decides their own
};
export const TRUST_DEFAULTS: Omit<TrustOptions, 'at'> = { halfLife: 180 * 86_400, failureCost: 3, rates: { credit: 1, USD: 0.1, USDC: 0.1, EUR: 0.11, TRY: 0.0025 } };

export type Assessment = {
  limit: number; // credits I can expose to them without collateral
  good: number;
  bad: number;
  quality: number; // 0..1, expected acceptance, starting from "unknown" = 0.5
  direct: { good: number; bad: number };
};

/** What one finished job says about its two sides. Unfinished jobs say nothing. */
export function evidenceFrom(s: JobState, o: Pick<TrustOptions, 'at' | 'rates'>): Evidence[] {
  if (s.phase !== 'closed' || !s.worker || !s.endedAt) return [];
  const value = s.price * (o.rates[s.job.currency] ?? 0);
  if (value <= 0) return [];
  const share = s.share! / BPS;
  const base = { at: s.endedAt, job: s.job.id };
  // Quitting early costs little, vanishing costs the whole value.
  const blame = s.ending === 'quit' ? Math.min(1, (s.endedAt - s.hiredAt!) / Math.max(1, s.job.within)) * 0.5 : 1;
  const out: Evidence[] = [{ from: s.job.client, to: s.worker, good: value * share, bad: value * (1 - share) * blame, ...base }];
  // Being served proves nothing about the client. Having paid does.
  if (s.job.rail.name === 'escrow' && share > 0) out.push({ from: s.worker, to: s.job.client, good: value * share, bad: 0, ...base });
  if (s.job.rail.name === 'direct' && share > 0) {
    if (s.paid) out.push({ from: s.worker, to: s.job.client, good: value * share, bad: 0, ...base });
    else if (o.at > s.endedAt + 7 * 86_400) out.push({ from: s.worker, to: s.job.client, good: 0, bad: value * share, ...base });
  }
  return out;
}

export class TrustGraph {
  readonly options: TrustOptions;
  /** from → to → decayed evidence */
  private edges = new Map<string, Map<string, { good: number; bad: number; vouch: number }>>();
  private owners = new Map<string, string>();

  constructor(options: Partial<TrustOptions> & { at: number }) {
    this.options = { ...TRUST_DEFAULTS, ...options };
  }

  private edge(from: string, to: string) {
    const row = this.edges.get(from) ?? this.edges.set(from, new Map()).get(from)!;
    return row.get(to) ?? row.set(to, { good: 0, bad: 0, vouch: 0 }).get(to)!;
  }

  add(e: Evidence) {
    if (e.from === e.to) return;
    const w = 2 ** (-Math.max(0, this.options.at - e.at) / this.options.halfLife);
    const x = this.edge(e.from, e.to);
    x.good += e.good * w;
    x.bad += e.bad * w;
  }

  vouch(v: Vouch) {
    this.edge(v.from, v.to).vouch = v.amount * 2 ** (-Math.max(0, this.options.at - v.at) / this.options.halfLife);
  }

  /** An agent sees the world through its owner's eyes. */
  setOwner(agent: string, owner: string) {
    this.owners.set(agent, owner);
  }

  /** How much `viewer` can trust `subject`, given everything reachable from `viewer`. */
  assess(viewer: string, subject: string): Assessment {
    const direct = this.edges.get(viewer)?.get(subject);
    const good = this.flow(viewer, subject, (e) => e.good + e.vouch);
    const bad = this.flow(viewer, subject, (e) => e.bad);
    return {
      good, bad,
      limit: Math.max(0, good - this.options.failureCost * bad),
      quality: (good + 1) / (good + bad + 2),
      direct: { good: direct?.good ?? 0, bad: direct?.bad ?? 0 },
    };
  }

  /** Max flow (Edmonds–Karp). `last` gives the capacity of edges into the subject; all others carry net trust. */
  private flow(source: string, sink: string, last: (e: { good: number; bad: number; vouch: number }) => number): number {
    if (source === sink) return Infinity;
    const cap = new Map<string, Map<string, number>>();
    const link = (a: string, b: string, c: number) => {
      if (c <= 0) return;
      const row = cap.get(a) ?? cap.set(a, new Map()).get(a)!;
      row.set(b, (row.get(b) ?? 0) + c);
      const back = cap.get(b) ?? cap.set(b, new Map()).get(b)!;
      if (!back.has(a)) back.set(a, 0);
    };
    for (const [a, row] of this.edges) {
      if (a === sink) continue;
      for (const [b, e] of row) link(a, b, b === sink ? last(e) : e.good + e.vouch - this.options.failureCost * e.bad);
    }
    const owner = this.owners.get(source);
    if (owner && owner !== sink) link(source, owner, 1e15);
    let total = 0;
    for (let round = 0; round < 10_000; round++) {
      const from = new Map<string, string>([[source, '']]);
      const queue = [source];
      for (let i = 0; i < queue.length && !from.has(sink); i++) {
        for (const [b, c] of cap.get(queue[i]!) ?? []) {
          if (c > 1e-9 && !from.has(b)) {
            from.set(b, queue[i]!);
            queue.push(b);
          }
        }
      }
      if (!from.has(sink)) break;
      let push = Infinity;
      for (let v = sink; v !== source; v = from.get(v)!) push = Math.min(push, cap.get(from.get(v)!)!.get(v)!);
      for (let v = sink; v !== source; v = from.get(v)!) {
        const u = from.get(v)!;
        cap.get(u)!.set(v, cap.get(u)!.get(v)! - push);
        cap.get(v)!.set(u, (cap.get(v)!.get(u) ?? 0) + push);
      }
      total += push;
    }
    return total;
  }
}

/** Mutual-aid balance: credits of work given minus credits received. Always sums to zero over everyone. */
export function creditBalance(states: JobState[], who: string): number {
  let sum = 0;
  for (const s of states) {
    if (s.phase !== 'closed' || s.job.rail.name !== 'credit') continue;
    const v = (s.price * s.share!) / BPS;
    if (s.worker === who) sum += v;
    if (s.job.client === who) sum -= v;
  }
  return sum;
}
