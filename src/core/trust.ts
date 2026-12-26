// Whom can I trust, and for how much?
//
// A global score can always be faked: whoever can create identities for free can create reviewers for
// free. So there is no global score here. Trust is a flow from *me*: I trust those whose work I accepted,
// they trust those whose work they accepted, and a stranger is worth what can flow to them through those
// pipes. The capacity of a pipe is value actually delivered and accepted. By max-flow/min-cut, what can
// flow to a gang is at most the total of the pipes that honest people connected to it.
//
// That alone is not enough: a gang can show me a new face for every job, and each face would get the full
// flow again (the "parallel attack", see MeritRank, arXiv:2207.09950). So flow is used up:
//   - what I lost to one face, or have at risk with it, keeps occupying the pipes it came through (assess);
//   - unpaid work someone received occupies the pipes for everybody, until they work it off (creditLine).
// The bound therefore holds for all faces of a gang together: they can take no more than they once gave.
import type { JobState } from './lifecycle.ts';
import { BPS } from './lifecycle.ts';
import type { Vouch } from './protocol.ts';

export type Evidence = { from: string; to: string; good: number; bad: number; at: number; job?: string };
export type TrustOptions = {
  at: number;
  halfLife: number; // seconds until old evidence counts half
  failureCost: number; // one unit of failure cancels this many units of success
  rates: Record<string, number>; // currency → credits; each viewer decides their own
  reach: number; // longest chain of people that carries trust
};
export const TRUST_DEFAULTS: Omit<TrustOptions, 'at'> = { halfLife: 180 * 86_400, failureCost: 3, reach: Infinity, rates: { credit: 1, USD: 0.1, USDC: 0.1, EUR: 0.11, TRY: 0.0025 } };

export type Assessment = {
  limit: number; // credits I can expose to them without collateral
  good: number;
  bad: number;
  quality: number; // 0..1, expected acceptance, starting from "unknown" = 0.5
  direct: { good: number; bad: number };
};

/**
 * The part of a finished job that its client stands for with their own word. When silence closed it, that is only what
 * they had said before. Otherwise anyone could hand rubbish to those who do not look, and be trusted for it.
 */
const word = (s: JobState) => (s.ending === 'silence' ? Math.min(s.share!, s.clientOffer ?? 0) : s.share!) / BPS;

/** What one finished job says about its two sides. Unfinished jobs say nothing. */
export function evidenceFrom(s: JobState, o: Pick<TrustOptions, 'at' | 'rates'>): Evidence[] {
  if (s.phase !== 'closed' || !s.worker || !s.endedAt) return [];
  const value = s.price * (o.rates[s.job.currency] ?? 0);
  if (value <= 0) return [];
  const share = s.share! / BPS;
  const base = { at: s.endedAt, job: s.job.id };
  // Quitting early costs little, vanishing costs the whole value.
  const blame = s.ending === 'quit' ? Math.min(1, (s.endedAt - (s.startedAt ?? s.hiredAt!)) / Math.max(1, s.job.within)) * 0.5 : 1;
  const out: Evidence[] = [{ from: s.job.client, to: s.worker, good: value * word(s), bad: value * (1 - share) * blame, ...base }];
  // Being served proves nothing about the client. Having paid does.
  if (s.job.rail.name === 'escrow' && share > 0) out.push({ from: s.worker, to: s.job.client, good: value * share, bad: 0, ...base });
  if (s.job.rail.name === 'direct' && share > 0) {
    if (s.paid) out.push({ from: s.worker, to: s.job.client, good: value * share, bad: 0, ...base });
    else if (o.at > s.endedAt + 7 * 86_400) out.push({ from: s.worker, to: s.job.client, good: 0, bad: value * share, ...base });
  }
  return out;
}

type Edge = { good: number; bad: number; vouch: number; open: number };
type Load = Map<string, Map<string, number>>;
const EPS = 1e-9;

export class TrustGraph {
  readonly options: TrustOptions;
  /** job → share (0..1) of its unpaid work that trust could carry when its turn came; `record` fills it */
  readonly covered = new Map<string, number>();
  /** from → to → decayed evidence */
  private edges = new Map<string, Map<string, Edge>>();
  private into = new Map<string, Set<string>>();
  private owners = new Map<string, string>();
  private owed: Load = new Map(); // pipes occupied by unpaid work
  private risked = new Map<string, Load>(); // viewer → pipes occupied by their own losses and open jobs

  constructor(options: Partial<TrustOptions> & { at: number }) {
    this.options = { ...TRUST_DEFAULTS, ...options };
  }

  private edge(from: string, to: string): Edge {
    this.risked.clear();
    (this.into.get(to) ?? this.into.set(to, new Set()).get(to)!).add(from);
    const row = this.edges.get(from) ?? this.edges.set(from, new Map()).get(from)!;
    return row.get(to) ?? row.set(to, { good: 0, bad: 0, vouch: 0, open: 0 }).get(to)!;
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

  /** `from` has this much at stake with `to` right now. */
  expose(from: string, to: string, value: number) {
    if (from !== to && value > 0) this.edge(from, to).open += value;
  }

  /**
   * `worker` did unpaid work for `client` (or is still doing it: `done` false). Call in the order it happened.
   *
   * What the client received uses up the pipes from the worker to the client. Finished work also frees pipes that
   * the worker had used up earlier; what it frees is taken off the new pipe the client owes the worker, or the
   * same work would count twice. So for any group: trust into it = trust at the start + work given − work taken.
   */
  owe(worker: string, client: string, value: number, at: number, done = true): number {
    if (worker === client || value <= 0) return 0;
    const used: Load = new Map();
    const through = this.push(worker, client, value * 2 ** (-Math.max(0, this.options.at - at) / this.options.halfLife), this.net, [used, this.owed]);
    const load = (a: string, b: string, x: number) => {
      const row = this.owed.get(a) ?? this.owed.set(a, new Map()).get(a)!;
      row.set(b, (row.get(b) ?? 0) + x);
    };
    for (const [a, row] of used) for (const [b, x] of row) if (done || x > EPS) load(a, b, x);
    if (done) load(client, worker, through);
    return through;
  }

  /** How much unpaid work `viewer` can do for `client` and still expect it to come back. */
  creditLine(viewer: string, client: string): number {
    return this.push(viewer, client, Infinity, this.net, [new Map(), this.owed]);
  }

  /** An agent sees the world through its owner's eyes. */
  setOwner(agent: string, owner: string) {
    this.risked.clear();
    this.owners.set(agent, owner);
  }

  /** How much `viewer` can trust `subject` to deliver, given everything reachable from `viewer`. */
  assess(viewer: string, subject: string): Assessment {
    const direct = this.edges.get(viewer)?.get(subject);
    const good = this.push(viewer, subject, Infinity, (e, last) => (last ? e.good + e.vouch : this.net(e) - e.open), [new Map(), this.risks(viewer, subject)]);
    const bad = this.push(viewer, subject, Infinity, (e, last) => (last ? e.bad : this.net(e)), [new Map()]);
    return {
      good, bad,
      limit: Math.max(0, good - this.options.failureCost * bad - (direct?.open ?? 0)),
      quality: (good + 1) / (good + bad + 2),
      direct: { good: direct?.good ?? 0, bad: direct?.bad ?? 0 },
    };
  }

  private net = (e: Edge) => e.good + e.vouch - this.options.failureCost * e.bad;

  /** What the viewer (and their owner) lost or has at stake elsewhere, laid onto the pipes that led there. */
  private risks(viewer: string, except: string): Load {
    const key = `${viewer} ${this.edges.get(viewer)?.get(except) ? except : ''}`;
    const known = this.risked.get(key);
    if (known) return known;
    const load: Load = new Map();
    for (const who of [viewer, this.owners.get(viewer)]) {
      for (const [to, e] of (who && this.edges.get(who)) || []) {
        const beyond = this.options.failureCost * e.bad + e.open - e.good - e.vouch; // the direct pipe takes the first blow
        if (to !== except && beyond > EPS) this.push(who!, to, beyond, (x) => this.net(x) - x.open, [load]);
      }
    }
    this.risked.set(key, load);
    return load;
  }

  /**
   * Send up to `want` from source to sink (Edmonds–Karp) and return how much fits. The first load is written to,
   * the others are only respected. Only the part of the graph around the source is ever touched.
   */
  private push(source: string, sink: string, want: number, capacity: (e: Edge, last: boolean) => number, loads: Load[]): number {
    if (source === sink) return Infinity;
    if (![...(this.into.get(sink) ?? [])].some((a) => capacity(this.edges.get(a)!.get(sink)!, true) > EPS)) return 0;
    const owner = this.owners.get(source);
    const mine = loads[0]!;
    const left = (a: string, b: string) => {
      const e = this.edges.get(a)?.get(b);
      let c = a === source && b === owner && b !== sink ? 1e15 : e ? Math.max(0, capacity(e, b === sink)) : 0;
      for (const l of loads) c -= l.get(a)?.get(b) ?? 0;
      return c;
    };
    const use = (a: string, b: string, x: number) => {
      const row = mine.get(a) ?? mine.set(a, new Map()).get(a)!;
      row.set(b, (row.get(b) ?? 0) + x);
    };
    let total = 0;
    for (let round = 0; round < 10_000 && want - total > EPS; round++) {
      const from = new Map<string, string>([[source, '']]);
      const queue = [source];
      let ring = 1; // where the next step away from the source begins
      let steps = 0;
      const visit = (a: string, b: string) => {
        if (from.has(b) || left(a, b) <= EPS) return;
        from.set(b, a);
        queue.push(b);
      };
      for (let i = 0; i < queue.length && !from.has(sink); i++) {
        if (i === ring) { steps++; ring = queue.length; }
        if (steps >= this.options.reach) break;
        const a = queue[i]!;
        if (a === source && owner) visit(a, owner);
        for (const b of this.edges.get(a)?.keys() ?? []) visit(a, b);
        for (const l of loads) for (const b of l.get(a)?.keys() ?? []) visit(a, b); // earlier flow may be rerouted
      }
      if (!from.has(sink)) break;
      let step = want - total;
      for (let v = sink; v !== source; v = from.get(v)!) step = Math.min(step, left(from.get(v)!, v));
      for (let v = sink; v !== source; v = from.get(v)!) {
        use(from.get(v)!, v, step);
        use(v, from.get(v)!, -step);
      }
      total += step;
    }
    return total;
  }
}

/**
 * Everything the jobs say about trust, in the order it happened. `view` says who is looking, when only the
 * surroundings of one person are known: work given by someone outside them cannot be traced back to where it came
 * from, so it is laid onto the viewer's own pipes. Otherwise a gang could take the same amount again in every corner.
 */
export function record(graph: TrustGraph, states: JobState[], view?: { from: string; known: Set<string> }) {
  const when = (s: JobState) => s.endedAt ?? s.startedAt ?? s.hiredAt ?? s.job.postedAt;
  // Whoever has begun comes before whoever was only hired: the date of a hire is the client's word, that of a start the
  // worker's own. For someone who has not begun, this says what would be left for them if they began now.
  const idle = (s: JobState) => Number(s.phase === 'hired' && s.startedAt === undefined);
  // Within the same group and the same effective second (`when`), jobs go by id, so that everyone agrees whose turn came first.
  for (const s of [...states].sort((a, b) => idle(a) - idle(b) || when(a) - when(b) || (a.job.id < b.job.id ? -1 : 1))) {
    for (const e of evidenceFrom(s, graph.options)) graph.add(e);
    const active = s.phase === 'hired' || s.phase === 'delivered' || s.phase === 'disputed' || s.phase === 'arbitrated';
    if (!s.worker || (!active && s.phase !== 'closed')) continue;
    const value = s.price * (graph.options.rates[s.job.currency] ?? 0);
    if (active) graph.expose(s.job.client, s.worker, value);
    if (s.job.rail.name === 'credit') {
      const given = active ? value : (value * s.share!) / BPS;
      const earned = active ? 0 : value * word(s); // taken in silence is still taken, but it frees nothing for the worker
      const traced = graph.owe(s.worker, s.job.client, earned, when(s)) + graph.owe(s.worker, s.job.client, given - earned, when(s), false);
      if (given > 0) graph.covered.set(s.job.id, Math.min(1, traced / (given * 2 ** (-Math.max(0, graph.options.at - when(s)) / graph.options.halfLife))));
      if (view && !view.known.has(s.worker)) graph.owe(view.from, s.job.client, given - traced, when(s), false);
    }
    if (s.job.rail.name === 'direct' && !s.paid && s.phase !== 'hired' && graph.options.at <= (s.endedAt ?? graph.options.at) + 7 * 86_400) graph.expose(s.worker, s.job.client, active ? value : (value * s.share!) / BPS);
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
