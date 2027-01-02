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
// So all faces of a gang together can take no more than they once gave, as long as everybody sees the same record.
// Signed messages cannot show what is being hidden. What closes that is a signature of the one whose trust is used:
// pledge.ts, and SPEC.md, "Hidden, or taken back" and "Reserved by signature".
import { answerable, BPS, PAY_TIME, type JobState } from './lifecycle.ts';
import { legsOf, leanOn, signedWays, standing, total } from './pledge.ts';
import type { Pledge, Vouch } from './protocol.ts';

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
  const blame = (since: number) => (s.ending === 'quit' ? Math.min(1, (s.endedAt! - since) / Math.max(1, s.job.within)) * 0.5 : 1);
  // The praise is for whoever did the work. The blame is also for whoever handed it on by themselves, or that would be the way out of it.
  const out: Evidence[] = answerable(s).map((p) => ({ from: s.job.client, to: p.who, good: p.who === s.worker ? value * word(s) : 0, bad: value * (1 - share) * blame(p.since), ...base })).filter((e) => e.to === s.worker || e.bad > 0);
  // Being served proves nothing about the client. Having paid does.
  if (s.job.rail.name === 'escrow' && share > 0) out.push({ from: s.worker, to: s.job.client, good: value * share, bad: 0, ...base });
  if (s.job.rail.name === 'direct' && share > 0) {
    if (s.paid) out.push({ from: s.worker, to: s.job.client, good: value * share, bad: 0, ...base });
    else if (o.at > s.endedAt + PAY_TIME) out.push({ from: s.worker, to: s.job.client, good: 0, bad: value * share, ...base });
  }
  return out;
}

type Edge = { good: number; bad: number; vouch: number; open: number };
type Load = Map<string, Map<string, number>>;
/** The way one piece of unpaid work took through the pipes. `through` is how much of it found one. */
type Way = { worker: string; client: string; used: Load; through: number };
const EPS = 1e-9;

export class TrustGraph {
  readonly options: TrustOptions;
  /** job → share (0..1) of its unpaid work that trust could carry when its turn came; `record` fills it */
  readonly covered = new Map<string, number>();
  /** job → credits of it that signatures carry, so that nothing hidden, dated back or taken back can touch them */
  readonly reserved = new Map<string, number>();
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
   * `worker` does unpaid work for `client`. Call in the order it happened.
   *
   * What the client receives uses up the pipes from the worker to the client. Finished work also frees pipes that
   * the worker had used up earlier; what it frees is taken off the new pipe the client owes the worker, or the
   * same work would count twice. So for any group: trust into it = trust at the start + work given − work taken.
   */
  owe(worker: string, client: string, value: number, at: number): number {
    const way = this.occupy(worker, client, value, at);
    this.settle(way, 1, 1);
    return way.through;
  }

  /** The work begins: it takes its place in the pipes. */
  occupy(worker: string, client: string, value: number, at: number): Way {
    const used: Load = new Map();
    const through = worker === client || value <= EPS ? 0 : this.push(worker, client, value * 2 ** (-Math.max(0, this.options.at - at) / this.options.halfLife), this.net, [used, this.owed]);
    for (const [a, row] of used) for (const [b, x] of row) if (x > EPS) this.lay(a, b, x);
    return { worker, client, used, through };
  }

  /** The work ended. `stays` is the share of its place that the client received, `frees` the share that also frees the way back. */
  settle(way: Way, stays: number, frees: number) {
    for (const [a, row] of way.used) for (const [b, x] of row) this.lay(a, b, x > 0 ? x * (stays - 1) : x * frees);
    this.lay(way.client, way.worker, way.through * frees);
  }

  /** What `from` has left for `to` in their own pipe, never below 0. An agent leaves this to its owner. */
  room(from: string, to: string): number {
    return Math.max(0, this.balance(from, to));
  }

  /** What `from` trusts `to` with, whether or not it is taken. */
  trust(from: string, to: string): number {
    const e = this.edges.get(from)?.get(to);
    return e ? Math.max(0, this.net(e)) : 0;
  }

  /** What is left of it, and below 0 if more is taken than there is. */
  balance(from: string, to: string): number {
    if (this.owners.get(from) === to) return Infinity;
    const e = this.edges.get(from)?.get(to);
    return (e ? this.net(e) : 0) - (this.owed.get(from)?.get(to) ?? 0);
  }

  /** Through whom unpaid work of `worker` for `client` would find its way now, the nearest to the client first. */
  between(worker: string, client: string, value: number): string[] {
    const used: Load = new Map();
    this.push(worker, client, value, this.net, [used, this.owed]);
    const out = [client];
    for (let i = 0; i < out.length; i++) for (const [a, row] of used) if ((row.get(out[i]!) ?? 0) > EPS && a !== worker && !out.includes(a)) out.push(a);
    return out.slice(1);
  }

  /** `x` of the pipe from `a` to `b` is taken; less than 0 frees it, or opens the way back. */
  lay(a: string, b: string, x: number) {
    const row = this.owed.get(a) ?? this.owed.set(a, new Map()).get(a)!;
    row.set(b, (row.get(b) ?? 0) + x);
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

export type RecordOptions = {
  pledges?: Pledge[]; // of all jobs, also of those that are not here: whoever hides a job must not hide what was signed for it
  view?: { from: string; known: Set<string> };
  signed?: boolean; // leave out unpaid work that only found a way: what remains are the books that signatures keep
};

/**
 * Everything the jobs say about trust, in the order it happened. `view` says who is looking, when only the
 * surroundings of one person are known: work given by someone outside them cannot be traced back to where it came
 * from, so it is laid onto the viewer's own pipes. Otherwise a gang could take the same amount again in every corner.
 *
 * What is signed comes first, whatever its date: it is taken from the pipe of the one who signed, and only they can free it.
 * The rest finds its way through what is left. There a job is two events. When it begins, it takes its place in the pipes,
 * and nothing that begins later can take that place from it, however late it ends. When it ends, it gives back what the
 * client did not receive and frees what the worker earned.
 */
export function record(graph: TrustGraph, states: JobState[], { pledges = [], view, signed = false }: RecordOptions = {}) {
  const { at, rates } = graph.options;
  const age = (when: number) => 2 ** (-Math.max(0, at - when) / graph.options.halfLife);
  const said = new Map(pledges.map((p) => [p.id, p]));
  const now = new Map(standing([...said.values()]).map((p) => [p.id, p]));
  for (const p of now.values()) for (const x of p.on) graph.lay(p.by, x.who, x.credits * age(p.at));
  const events: { at: number; idle: boolean; job: string; run: () => void }[] = [];
  for (const s of states) {
    const { client, id, rail, currency } = s.job;
    const active = s.phase === 'hired' || s.phase === 'delivered' || s.phase === 'disputed' || s.phase === 'arbitrated';
    if (!s.worker || (!active && s.phase !== 'closed')) continue;
    const worker = s.worker;
    const value = s.price * (rates[currency] ?? 0);
    const event = (when: number, run: () => void, idle = false) => events.push({ at: when, idle, job: id, run });
    const given = active ? value : (value * s.share!) / BPS;
    const earned = active ? 0 : value * word(s); // taken in silence is still taken, but it frees nothing for the worker

    // The signed part. What its client stands for opens the way back through those who signed, and is taken off the new pipe
    // the client owes the worker. That second half needs no more than the delivery the client answered: whatever turns up
    // later can only open what someone had already paid for with their own signature.
    const legs = rail.name === 'credit' ? legsOf(s, value, said, now) : [];
    let [sure, sureGiven, sureEarned, g, e] = [total(legs.map((l) => ({ credits: l.sure }))), 0, 0, given, earned];
    if (!active) for (const l of legs) {
      const got = Math.min(l.credits, g);
      const praised = Math.min(got, e);
      [g, e] = [g - got, e - praised];
      const [kept, back] = [Math.min(l.sure, got), Math.min(l.sure, praised)];
      [sureGiven, sureEarned] = [sureGiven + kept, sureEarned + back];
      if (l.who === client) continue; // their own pipe is freed by the work itself
      graph.lay(client, worker, praised * age(s.endedAt!));
      const nodes = [worker, ...l.way.map((p) => p.by), client];
      const oldest = age(Math.min((s.delivery ?? s.start)!.created_at, ...l.way.map((p) => p.at)));
      if (back > 0) for (let i = 1; i < nodes.length; i++) graph.lay(nodes[i]!, nodes[i - 1]!, -back * oldest);
    }
    if (legs.length) graph.reserved.set(id, active ? sure : sureGiven);

    // Whoever has begun comes before whoever was only hired: the date of a hire is the client's word, that of a start the
    // worker's own. For someone who has not begun, this says what would be left for them if they began now.
    const begun = s.startedAt ?? s.endedAt ?? s.hiredAt ?? s.job.postedAt;
    const lay = (from: string, amount: number, when: number) => { const way = graph.occupy(from, client, amount, when); return { way, found: way.through * 2 ** (Math.max(0, at - when) / graph.options.halfLife) }; };
    let [mine, theirs]: (ReturnType<typeof lay> | undefined)[] = [];
    const idle = s.phase === 'hired' && s.startedAt === undefined;
    if (rail.name === 'credit' && !signed) event(begun, () => {
      if (idle && !legs.length) { // what they could lean on if they began now
        const ways = signedWays([...now.values()], s.job, worker);
        const on = ways.length ? leanOn(ways, client, value, (who) => graph.room(worker, who)) : [];
        for (const x of on) graph.lay(worker, x.who, x.credits * age(begun));
        sure = total(on);
        if (sure > 0) graph.reserved.set(id, sure);
      }
      mine = lay(worker, value - sure, begun);
      if (active && value > 0) graph.covered.set(id, Math.min(1, (sure + mine.found) / value));
      if (view && !view.known.has(worker)) theirs = lay(view.from, value - sure - mine.found, begun);
    }, idle);

    if (active) for (const { who } of answerable(s)) graph.expose(client, who, value);
    if (rail.name === 'direct' && !s.paid && s.phase !== 'hired' && at <= (s.endedAt ?? at) + PAY_TIME) graph.expose(worker, client, given);
    if (active) continue;
    const ended = s.endedAt!;
    event(ended, () => {
      for (const e of evidenceFrom(s, graph.options)) graph.add(e);
      if (rail.name !== 'credit' || signed) return;
      const [open, praised] = [given - sureGiven, earned - sureEarned];
      const share = (amount: number, of: number) => (of > EPS ? Math.min(1, amount / of) : 0);
      const kept = Math.min(mine!.found, open);
      graph.settle(mine!.way, share(kept, mine!.found), share(Math.min(kept, praised), mine!.found));
      // What found no way at the start may find one now.
      const more = lay(worker, open - kept, ended);
      graph.settle(more.way, 1, share(Math.max(0, praised - kept), more.found));
      const rest = open - kept - more.found;
      if (given > 0) graph.covered.set(id, Math.min(1, 1 - rest / given));
      if (!theirs) return;
      graph.settle(theirs.way, share(rest, theirs.found), 0);
      lay(view!.from, rest - theirs.found, ended);
    });
  }
  // In the same second, jobs go by id, so that everyone agrees whose turn came first.
  events.sort((a, b) => Number(a.idle) - Number(b.idle) || a.at - b.at || (a.job === b.job ? 0 : a.job < b.job ? -1 : 1));
  for (const e of events) e.run();
}

/**
 * Mutual-aid balance: credits of work given minus credits received. Always sums to zero over everyone. Work that silence
 * accepted counts here, though it earns no trust: otherwise saying nothing would be the way to get work for free.
 */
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
