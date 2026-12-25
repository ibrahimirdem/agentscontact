// What state is this job in? A pure function of its signed messages and the clock, so everyone who
// holds the same messages reaches the same answer without asking a server.
//
// Same two rules as the escrow contract:
//   1. Silence accepts the last thing the other side said.
//   2. Every state has a deadline that ends it.
//
// The thread is a hash chain: each message names the one before it. If someone signs two messages
// after the same predecessor, the branch the other side has answered wins; if neither is answered,
// the one kinder to the other side wins. Contradicting yourself can only cost you.
import { KIND, OFFER_OPEN_FOR, ref, tag, tagRow, type Event, type Job } from './protocol.ts';

export const BPS = 10_000;
export const MIN_STEP = 100;

export type Phase = 'open' | 'expired' | 'cancelled' | 'hired' | 'delivered' | 'disputed' | 'arbitrated' | 'closed';
export type Offer = { id: string; worker: string; price: number; within: number; message: string; at: number; event: Event };
export type Ending = 'accepted' | 'silence' | 'agreed' | 'ruled' | 'quit' | 'missed' | 'unresolved';

export type JobState = {
  job: Job;
  phase: Phase;
  offers: Offer[];
  hiredOffer?: Offer; // the one that was taken up; it fixes the terms
  worker?: string;
  price: number;
  hiredAt?: number;
  deadline?: number; // when the current phase ends by itself
  delivery?: Event;
  clientOffer?: number; // bps
  workerAsk?: number;
  turn?: 'client' | 'worker';
  share?: number; // bps, once closed
  ending?: Ending;
  endedAt?: number;
  paid: boolean; // direct rail: the worker confirmed the money arrived
  passedBy: string[];
  head?: string; // id of the last message that counted
  history: Event[];
  contradictions: string[]; // authors who signed conflicting messages
};

const byTime = (a: Event, b: Event) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1);

export function reduce(job: Job, events: Event[], at: number): JobState {
  const thread = [...new Map(events.filter((e) => ref(e, 'root') === job.id).map((e) => [e.id, e])).values()].sort(byTime);
  const base: JobState = { job, phase: 'open', offers: [], price: job.price, paid: false, passedBy: [], history: [], contradictions: [] };

  const latest = new Map<string, Offer>();
  const all = new Map<string, Offer>();
  for (const e of thread) {
    if (e.kind !== KIND.OFFER || e.pubkey === job.client || e.created_at < job.postedAt) continue;
    if (job.expires && e.created_at > job.expires) continue;
    const p = tagRow(e, 'price');
    const price = p ? Number(p[1]) : job.price;
    const within = Number(tag(e, 'within') ?? job.within);
    if (!Number.isFinite(price) || price < 0 || !Number.isFinite(within) || within <= 0) continue;
    const o: Offer = { id: e.id, worker: e.pubkey, price, within, message: e.content, at: e.created_at, event: e };
    all.set(e.id, o);
    if (tag(e, 'withdrawn')) latest.delete(e.pubkey);
    else latest.set(e.pubkey, o);
  }
  base.offers = [...latest.values()];

  const children = new Map<string, Event[]>();
  const roots: Event[] = [];
  for (const e of thread) {
    if (e.kind === KIND.OFFER) continue;
    const prev = ref(e, 'prev');
    if (!prev) roots.push(e);
    else children.set(prev, [...(children.get(prev) ?? []), e]);
  }

  const contradictions = new Set<string>();
  const walk = (s: JobState, next: Event[], depth: number): { state: JobState; acks: Map<string, number> } => {
    const branches = next
      .map((e) => ({ e, after: step(s, e, all) }))
      .filter((b): b is { e: Event; after: JobState } => !!b.after)
      .map((b) => ({ ...b, ...walk(b.after, depth < 400 ? children.get(b.e.id) ?? [] : [], depth + 1) }));
    if (branches.length === 0) return { state: s, acks: new Map() };
    const authors = branches.map((b) => b.e.pubkey);
    for (const a of authors) if (authors.filter((x) => x === a).length > 1) contradictions.add(a);
    const answered = (b: (typeof branches)[number]) => [...b.acks].reduce((n, [who, k]) => n + (who === b.e.pubkey ? 0 : k), 0);
    branches.sort((a, b) => answered(b) - answered(a) || (a.e.pubkey === b.e.pubkey ? kindness(b.e, job) - kindness(a.e, job) : 0) || byTime(a.e, b.e));
    const won = branches[0]!;
    const acks = new Map(won.acks);
    acks.set(won.e.pubkey, (acks.get(won.e.pubkey) ?? 0) + 1);
    return { state: won.state, acks };
  };
  const { state } = walk(base, roots, 0);
  const final = expire(state, at);
  final.contradictions = [...contradictions];
  return final;
}

/** How much a message gives to the other side. Only used between two messages of the same author. */
function kindness(e: Event, job: Job): number {
  if (e.kind === KIND.PROPOSAL) {
    const share = Number(tag(e, 'share') ?? 0);
    return e.pubkey === job.client ? share : BPS - share;
  }
  return e.kind === KIND.END && tag(e, 'reason') === 'quit' ? BPS : 0;
}

/** Let the clock close whatever it closes by `at`. */
function expire(s: JobState, at: number): JobState {
  if (s.phase === 'open' && s.job.expires && at > s.job.expires) return { ...s, phase: 'expired', endedAt: s.job.expires, deadline: undefined };
  if (s.deadline === undefined || at <= s.deadline) return s;
  if (s.phase === 'hired') return close(s, 0, 'missed', s.deadline);
  if (s.phase === 'delivered') return close(s, BPS, 'silence', s.deadline);
  if (s.phase === 'disputed') return close(s, s.turn === 'worker' ? s.clientOffer! : s.workerAsk!, 'silence', s.deadline);
  if (s.phase === 'arbitrated') return close(s, midpoint(s), 'unresolved', s.deadline);
  return s;
}

/** Is there someone who can decide when the two sides cannot? On the escrow rail the contract knows who. */
const judged = (job: Job) => !!job.arbiter || job.rail.name === 'escrow';
const midpoint = (s: JobState) => Math.floor((s.clientOffer! + s.workerAsk!) / 2);
const close = (s: JobState, share: number, ending: Ending, at: number): JobState => ({ ...s, phase: 'closed', share, ending, endedAt: at, deadline: undefined, turn: undefined });

/** Apply one message, or return undefined if its author may not say this now. */
function step(before: JobState, e: Event, offers: Map<string, Offer>): JobState | undefined {
  const { job } = before;
  const last = before.history.at(-1);
  if (e.created_at < (last?.created_at ?? job.postedAt)) return;
  const s0 = expire(before, e.created_at);
  const s: JobState = { ...s0, history: [...s0.history, e], head: e.id };
  const isClient = e.pubkey === job.client;
  const isWorker = e.pubkey === s.worker;

  if (e.kind === KIND.HIRE) {
    const o = offers.get(ref(e, 'offer') ?? '');
    if (s.phase !== 'open' || !isClient || !o || o.at > e.created_at) return;
    if (job.rail.name === 'escrow' && e.created_at > o.at + OFFER_OPEN_FOR) return;
    const from = job.rail.name === 'escrow' ? o.at + OFFER_OPEN_FOR : e.created_at; // the contract fixes the date when the worker signs
    return { ...s, phase: 'hired', hiredOffer: o, worker: o.worker, price: o.price, hiredAt: e.created_at, deadline: from + o.within };
  }
  if (e.kind === KIND.PASS) {
    const o = offers.get(ref(e, 'offer') ?? '');
    if (s.phase !== 'hired' || !isWorker || !job.passable || !o || o.worker === s.worker) return;
    return { ...s, worker: o.worker, passedBy: [...s.passedBy, e.pubkey] }; // same price, same deadline
  }
  if (e.kind === KIND.DELIVERY) {
    if (s.phase !== 'hired' || !isWorker) return;
    return { ...s, phase: 'delivered', delivery: e, deadline: e.created_at + job.review };
  }
  if (e.kind === KIND.END) {
    const reason = tag(e, 'reason');
    if (reason === 'cancel' && s.phase === 'open' && isClient) return { ...s, phase: 'cancelled', endedAt: e.created_at };
    if (reason === 'quit' && s.phase === 'hired' && isWorker) return close(s, 0, 'quit', e.created_at);
    if (reason === 'paid' && s.phase === 'closed' && isWorker && !s.paid) return { ...s, paid: true };
    if (reason === 'unresolved' && s.phase === 'disputed' && (isClient || isWorker) && !judged(job)) return close(s, midpoint(s), 'unresolved', e.created_at);
    return;
  }
  if (e.kind !== KIND.PROPOSAL) return;

  if (s.phase === 'arbitrated') {
    const winner = tag(e, 'winner');
    if (job.rail.name === 'escrow' || e.pubkey !== job.arbiter || (winner !== 'client' && winner !== 'worker')) return;
    return close(s, winner === 'client' ? s.clientOffer! : s.workerAsk!, 'ruled', e.created_at);
  }
  const share = Number(tag(e, 'share'));
  if (!Number.isInteger(share) || share < 0 || share > BPS) return;
  if (isClient && share === BPS && ['hired', 'delivered', 'disputed'].includes(s.phase)) return close(s, BPS, 'accepted', e.created_at);
  if (s.phase === 'delivered' && isClient) {
    return { ...s, phase: 'disputed', clientOffer: share, workerAsk: BPS, turn: 'worker', deadline: e.created_at + job.reply };
  }
  if (s.phase !== 'disputed' || !(s.turn === 'client' ? isClient : isWorker)) return;
  const worker = s.turn === 'worker';
  if (worker ? share <= s.clientOffer! : share >= s.workerAsk!) return close(s, worker ? s.clientOffer! : s.workerAsk!, 'agreed', e.created_at);
  const moved = worker ? { ...s, workerAsk: share } : { ...s, clientOffer: share };
  if (tag(e, 'final')) {
    if (!judged(job) || (worker ? share > s.workerAsk! : share < s.clientOffer!)) return;
    return { ...moved, phase: 'arbitrated', turn: undefined, deadline: e.created_at + 30 * 86_400 };
  }
  if (worker ? share + MIN_STEP > s.workerAsk! : share < s.clientOffer! + MIN_STEP) return;
  return { ...moved, turn: worker ? 'client' : 'worker', deadline: e.created_at + job.reply };
}

/** On the escrow rail the contract has the last word on who got what. */
export function withChain(s: JobState, deal: { state: string; share: number; timer: number }): JobState {
  if (deal.state !== 'closed' || (s.phase === 'closed' && s.share === deal.share)) return s;
  return close(s, deal.share, s.phase === 'arbitrated' ? 'ruled' : 'agreed', s.endedAt ?? Math.min(deal.timer, s.history.at(-1)!.created_at));
}

export type Move = 'offer' | 'hire' | 'cancel' | 'deliver' | 'quit' | 'pass' | 'accept' | 'object' | 'counter' | 'escalate' | 'rule' | 'confirm_payment' | 'end_unresolved';

/** What `me` can do next. */
export function movesFor(s: JobState, me: string): Move[] {
  const client = me === s.job.client;
  const worker = me === s.worker;
  const canEscalate = judged(s.job) ? (['escalate'] as Move[]) : (['end_unresolved'] as Move[]);
  if (s.phase === 'open') return client ? (s.offers.length ? ['hire', 'cancel'] : ['cancel']) : ['offer'];
  if (s.phase === 'hired') return worker ? ['deliver', ...(s.job.passable ? (['pass'] as Move[]) : []), 'quit'] : client ? ['accept'] : s.job.passable ? ['offer'] : [];
  if (s.phase === 'delivered') return client ? ['accept', 'object'] : [];
  if (s.phase === 'disputed') return client && s.turn === 'client' ? ['accept', 'counter', ...canEscalate] : worker && s.turn === 'worker' ? ['counter', ...canEscalate] : client ? ['accept'] : [];
  if (s.phase === 'arbitrated') return me === s.job.arbiter && s.job.rail.name !== 'escrow' ? ['rule'] : [];
  if (s.phase === 'closed' && s.job.rail.name === 'direct' && worker && !s.paid && s.share! > 0) return ['confirm_payment'];
  return [];
}
