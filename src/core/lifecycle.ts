// What state is this job in? A pure function of its signed messages and the clock, so everyone who
// holds the same messages reaches the same answer without asking a server.
//
// Same two rules as the escrow contract:
//   1. Silence accepts the last thing the other side said.
//   2. Every state has a deadline that ends it.
//
// And one of its own, because the date of a hire is only what the client says it is: a hire binds nobody until
// the one who was hired says "I start" (or simply delivers). The time to deliver counts from there. For a day the job
// is theirs to take, whatever the client says: if a hire could be taken back at once, a client could read the finished
// work and then date a cancellation before the start. After that day the client may choose again, and a hire that is never
// taken up falls away without blame. On the escrow rail the worker has signed the terms and the chain keeps the time, so
// there the hire itself binds.
//
// Handing a job on works the same way: it asks the next one, and nobody can hand on what they owe by a signature of their
// own. Until the next one begins, the job stays with whoever had it. If that one says no or lets their time go by, it is as if
// it had never been handed on. And whoever handed it on still answers for it, unless the client agrees to the new one: otherwise a
// second key of one's own would take the blame for every job that one does not want to finish.
//
// The thread is a hash chain: each message names the one before it. If someone signs two messages
// after the same predecessor, the branch the other side has answered wins; if neither is answered,
// the one kinder to the other side wins. Contradicting yourself can only cost you.
import { KIND, letterOf, OFFER_OPEN_FOR, parsePledge, ref, tag, tagRow, type Event, type Job, type Pledge } from './protocol.ts';

export const BPS = 10_000;
export const MIN_STEP = 100;
export const HOLD = 86_400; // how long a hire waits for its answer before the client may choose again

export type Phase = 'open' | 'expired' | 'cancelled' | 'hired' | 'delivered' | 'disputed' | 'arbitrated' | 'closed';
export type Offer = { id: string; worker: string; price: number; within: number; message: string; at: number; letter?: string; letterMark?: string; event: Event }; // letter: these words came by it, `worker` only passed them on
export type Ending = 'accepted' | 'silence' | 'agreed' | 'ruled' | 'quit' | 'missed' | 'unresolved';

export type JobState = {
  job: Job;
  phase: Phase;
  offers: Offer[];
  hiredOffer?: Offer; // the one that was taken up; it fixes the terms
  worker?: string;
  price: number;
  hiredAt?: number;
  call?: Event; // the message that named the present worker: a hire, or the pass of whoever had it before
  loose?: boolean; // they have not begun, and the client need not wait for them any longer
  startedAt?: number; // when the worker said that they begin
  start?: Event; // the message that says so; a delivery says it too
  deadline?: number; // when the current phase ends by itself
  delivery?: Event;
  clientOffer?: number; // bps
  workerAsk?: number;
  turn?: 'client' | 'worker';
  share?: number; // bps, once closed
  ending?: Ending;
  late?: boolean; // silence had closed it, and the client said yes only then
  tooLate?: Event; // silence had closed it, and the client said only then that it was worth less. That is shown, and changes nothing
  endedAt?: number;
  paid: boolean; // direct rail: the worker signed that the money arrived, and nobody had it after them
  received: Event[]; // direct rail: everybody who had the job and signed that the money arrived with them. The last one has it
  passed: Passer[]; // who had it before the worker, the first one first
  next?: JobState; // it was handed on to someone who has not begun: how it looks for them. Until they begin, `worker` is who had it
  from?: JobState; // how it stood before it was handed on to the worker, for as long as it may go back
  asOf: number; // the time for which this was computed
  head?: string; // id of the last message that counted
  history: Event[];
  contradictions: string[]; // authors who signed conflicting messages
  pledges: Pledge[]; // who stands behind the client, for which worker
};

/** Someone who had the job and handed it on. `since`: when they began, or handed it on before they did. `until`: when they would have had to deliver. `call`: the message that had given it to them. */
export type Passer = { who: string; since: number; until: number; call: string; agreed?: boolean };

const byTime = (a: Event, b: Event) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1);

export function reduce(job: Job, events: Event[], at: number): JobState {
  const thread = [...new Map(events.filter((e) => ref(e, 'root') === job.id).map((e) => [e.id, e])).values()].sort(byTime);
  const base: JobState = { job, phase: 'open', offers: [], price: job.price, paid: false, received: [], passed: [], asOf: at, history: [], contradictions: [], pledges: thread.filter((e) => e.kind === KIND.PLEDGE).map(parsePledge).filter((p) => p !== undefined) };

  const latest = new Map<string, Offer>();
  const all = new Map<string, Offer>();
  for (const e of thread) {
    if (e.kind !== KIND.OFFER || e.pubkey === job.client || e.created_at < job.postedAt) continue;
    if (job.expires && e.created_at > job.expires) continue;
    const p = tagRow(e, 'price');
    const price = p ? Number(p[1]) : job.price;
    const within = Number(tag(e, 'within') ?? job.within);
    if (!Number.isFinite(price) || price < 0 || !Number.isFinite(within) || within <= 0) continue;
    const o: Offer = { id: e.id, worker: e.pubkey, price, within, message: e.content, at: e.created_at, ...letterOf(e), event: e };
    all.set(e.id, o);
    if (tag(e, 'withdrawn')) latest.delete(e.pubkey);
    else latest.set(e.pubkey, o);
  }
  base.offers = [...latest.values()];

  const children = new Map<string, Event[]>();
  const starts = new Map<string, Event>(); // beside the chain: nothing names a start as the message before it, so older programs lose nothing
  const passes = new Map(thread.filter((e) => e.kind === KIND.PASS).map((e) => [e.id, ref(e, 'offer')]));
  const agreed = new Set<string>(); // passes to which the client said yes, by hiring that very offer after it. This needs no place in the chain
  const roots: Event[] = [];
  for (const e of thread) {
    if (e.kind === KIND.OFFER || e.kind === KIND.PLEDGE || e.kind === KIND.COPY) continue; // what a copy holds is taken out before (./copy.ts)
    const prev = ref(e, 'prev');
    if (e.kind === KIND.HIRE && e.pubkey === job.client && prev && passes.has(prev) && passes.get(prev) === ref(e, 'offer')) agreed.add(prev);
    if (e.kind === KIND.START) {
      const key = `${prev} ${e.pubkey}`;
      if (!starts.has(key)) starts.set(key, e); // the thread is in order of time: the first one counts
      continue;
    }
    if (e.kind === KIND.DELIVERY && !starts.has(`${prev} ${e.pubkey}`)) starts.set(`${prev} ${e.pubkey}`, e); // whoever delivers has begun
    if (!prev) roots.push(e);
    else children.set(prev, [...(children.get(prev) ?? []), e]);
  }

  const contradictions = new Set<string>();
  const walk = (s: JobState, next: Event[], depth: number): { state: JobState; acks: Map<string, number> } => {
    const branches = next
      .map((e) => ({ e, after: step(s, e, all, starts, agreed) }))
      .filter((b): b is { e: Event; after: JobState } => !!b.after)
      .map((b) => ({ ...b, ...walk(b.after, depth < 400 ? children.get(b.e.id) ?? [] : [], depth + 1) }));
    if (branches.length === 0) return { state: s, acks: new Map() };
    const authors = branches.map((b) => b.e.pubkey);
    for (const a of authors) if (authors.filter((x) => x === a).length > 1) contradictions.add(a);
    const begun = (b: (typeof branches)[number]) => Number((b.e.kind === KIND.HIRE || b.e.kind === KIND.PASS) && b.after.startedAt !== undefined); // a start is an answer too
    const answered = (b: (typeof branches)[number]) => [...b.acks].reduce((n, [who, k]) => n + (who === b.e.pubkey ? 0 : k), begun(b));
    branches.sort((a, b) => answered(b) - answered(a) || (a.e.pubkey === b.e.pubkey ? kindness(b.e, job) - kindness(a.e, job) : 0) || byTime(a.e, b.e));
    const won = branches[0]!;
    const acks = new Map(won.acks);
    acks.set(won.e.pubkey, (acks.get(won.e.pubkey) ?? 0) + 1);
    return { state: won.state, acks };
  };
  const { state } = walk(base, roots, 0);
  let final = expire(state, at);
  if (final.startedAt !== undefined && final.startedAt > at) final.startedAt = final.start = undefined;
  final.loose = loose(final, at);
  final.contradictions = [...contradictions];
  const asked = final;
  while (final.from && unanswered(final, at)) final = back(final);
  if (final !== asked) {
    final = { ...final, next: asked, contradictions: asked.contradictions };
    final.loose = loose(final, at);
  }
  const received = receivedBy(final, thread, at);
  for (const s of [final, asked]) Object.assign(s, { received, paid: !!received.length && received.at(-1)!.pubkey === s.worker });
  return final;
}

/**
 * Who signed that the money arrived. `received` stands beside the chain and names the hire or the pass that gave its author the
 * job, so it can be said before the work is done, and also by someone who handed the job on. Older programs do not know the word.
 * The order is that of the hands the job went through and not that of the dates: nobody can take the money back from the next one with a later word.
 */
function receivedBy(s: JobState, thread: Event[], at: number): Event[] {
  if (s.job.rail.name !== 'direct') return [];
  const had = [...s.passed, ...(s.worker && s.startedAt !== undefined ? [{ who: s.worker, call: s.call!.id }] : [])];
  const said = had.flatMap(({ who, call }) => {
    const since = s.history.find((e) => e.id === call)!.created_at;
    return thread.find((e) => e.kind === KIND.END && tag(e, 'reason') === 'received' && e.pubkey === who && ref(e, 'prev') === call && e.created_at >= since && e.created_at <= at) ?? [];
  });
  return [...said, ...s.history.filter((e) => e.kind === KIND.END && tag(e, 'reason') === 'paid')];
}

/** Whoever has the money signed that only after the present worker had begun, who could not know it then. Only as far as the dates are true. */
export const toldLate = (s: JobState) => { const got = s.received.at(-1); return !!got && got.pubkey !== s.worker && s.startedAt !== undefined && got.created_at > s.startedAt; };

/** Paid by hand: how long after the end the worker may be silent about the money before it counts against the client. */
export const PAY_TIME = 7 * 86_400;
/** Until when, as long as the worker has not signed that the money arrived. Who else signed for it changes nothing. */
export const payBy = (s: JobState) => (s.phase === 'closed' && s.job.rail.name === 'direct' && !s.paid && s.price > 0 && s.share! > 0 ? s.endedAt! + PAY_TIME : undefined);
/** Who signed for the money, handed the job on, and has nobody after them who signed that it reached them. */
export const holder = (s: JobState) => (s.received.length && !s.paid ? s.received.at(-1)!.pubkey : undefined);

/** Less was earned than the whole price, which came before the end: part of it should go back. `paid` is said after the end, about what was earned. */
export const tooMuch = (s: JobState) => s.phase === 'closed' && s.share! < BPS && s.received.length > 0 && tag(s.received.at(-1)!, 'reason') === 'received';

/** The last hire or pass that gave someone the job, also if they do not have it any more. */
export const callOf = (s: JobState, who: string) => (s.worker === who ? s.call?.id : s.passed.findLast((p) => p.who === who)?.call);

/** What `me` sees of it: whoever was asked to take it over sees it as theirs to begin. */
export const seenBy = (s: JobState, me: string): JobState => (s.next?.worker === me ? s.next : s);

/** Everybody who answers for the job towards the client: the worker, and whoever handed it on without the client's yes. */
export function answerable(s: JobState): { who: string; since: number }[] {
  const all = [...s.passed.filter((p) => !p.agreed), ...(s.worker ? [{ who: s.worker, since: s.startedAt ?? s.call!.created_at }] : [])];
  return all.filter((p, i) => all.findIndex((q) => q.who === p.who) === i); // whoever gets it back answers from when they first had it
}

/** The offers of those who want to take it over: they came after the client had chosen, and not from someone who handed it on since. */
export const takers = (s: JobState): Offer[] => (s.phase === 'hired' ? s.offers.filter((o) => o.worker !== s.worker && o.at >= s.hiredAt! && !(o.at <= s.call!.created_at && s.passed.some((p) => p.who === o.worker))) : []);

/** Does this job count for them? For whoever did it, and if less came of it than was agreed, for everybody who answers for it. */
export const countsFor = (s: JobState, who: string) => s.worker === who || (s.phase === 'closed' && s.share! < BPS && answerable(s).some((p) => p.who === who));

/** How much a message gives to the other side. Only used between two messages of the same author. */
function kindness(e: Event, job: Job): number {
  if (e.kind === KIND.PROPOSAL) {
    const share = Number(tag(e, 'share') ?? 0);
    return e.pubkey === job.client ? share : BPS - share;
  }
  return e.kind === KIND.END && tag(e, 'reason') === 'quit' ? BPS : 0;
}

/** Hired, but nobody has said yet that they do it. */
export const unanswered = (s: JobState, at: number) => s.phase === 'hired' && s.job.rail.name !== 'escrow' && (s.startedAt === undefined || s.startedAt > at);
/**
 * From when on the client may choose again, if nobody has begun by then. Or for someone who was asked to take the job over:
 * when it goes back to whoever had it. That is never more than half of the time that is left, or there would be none for them.
 */
export const freeFrom = (s: JobState): number => {
  const asked = s.call!.created_at;
  return Math.max(asked + Math.min(HOLD, s.from ? Math.floor((s.from.deadline! - asked) / 2) : s.hiredOffer!.within), s.next ? freeFrom(s.next) : 0);
};
const loose = (s: JobState, at: number) => unanswered(s, at) && at >= freeFrom(s);
const reopen = (s: JobState): JobState => ({ ...s, phase: 'open', worker: undefined, hiredOffer: undefined, hiredAt: undefined, call: undefined, startedAt: undefined, start: undefined, deadline: undefined, price: s.job.price, passed: [], from: undefined });
/** As if it had not been handed on. */
const back = (s: JobState): JobState => ({ ...s.from!, offers: s.offers, history: s.history, head: s.head });

/** Let the clock close whatever it closes by `at`. */
function expire(s: JobState, at: number): JobState {
  if (s.from && loose(s, at)) return expire(back(s), at);
  if (s.phase === 'open' && s.job.expires && at > s.job.expires) return { ...s, phase: 'expired', endedAt: s.job.expires, deadline: undefined };
  if (s.deadline === undefined || at <= s.deadline) return s;
  if (unanswered(s, at)) return expire(reopen(s), at);
  if (s.phase === 'hired') return close(s, 0, 'missed', s.deadline);
  if (s.phase === 'delivered') return close(s, BPS, 'silence', s.deadline);
  if (s.phase === 'disputed') return close(s, s.turn === 'worker' ? s.clientOffer! : s.workerAsk!, 'silence', s.deadline);
  if (s.phase === 'arbitrated') return close(s, midpoint(s), 'unresolved', s.deadline);
  return s;
}

/** Is there someone who can decide when the two sides cannot? On the escrow rail the contract knows who. */
const judged = (job: Job) => !!job.arbiter || job.rail.name === 'escrow';
/** The client let it close without a word, and can still say for the record that it was worth less. */
const regrettable = (s: JobState) => s.phase === 'closed' && s.ending === 'silence' && s.clientOffer === undefined && !s.tooLate;
const midpoint = (s: JobState) => Math.floor((s.clientOffer! + s.workerAsk!) / 2);
const close = (s: JobState, share: number, ending: Ending, at: number): JobState => ({ ...s, phase: 'closed', share, ending, endedAt: at, deadline: undefined, turn: undefined });

/** Apply one message, or return undefined if its author may not say this now. */
function step(before: JobState, e: Event, offers: Map<string, Offer>, starts: Map<string, Event>, agreed: Set<string>): JobState | undefined {
  const { job } = before;
  const last = before.history.at(-1);
  if (e.created_at < (last?.created_at ?? job.postedAt)) return;
  const s0 = expire(before, e.created_at);
  let s: JobState = { ...s0, history: [...s0.history, e], head: e.id };
  const isClient = e.pubkey === job.client;
  const isWorker = e.pubkey === s.worker;
  /** When the one who is named by this hire or pass said that they begin. */
  const begun = (worker: string) => {
    const start = starts.get(`${e.id} ${worker}`);
    return start && start.created_at >= e.created_at ? start : undefined;
  };
  if (isClient && loose(s, e.created_at) && (e.kind === KIND.HIRE || (e.kind === KIND.END && tag(e, 'reason') === 'cancel'))) s = expire(reopen(s), e.created_at);

  if (e.kind === KIND.HIRE) {
    const o = offers.get(ref(e, 'offer') ?? '');
    if (s.phase !== 'open' || !isClient || !o || o.at > e.created_at) return;
    if (job.rail.name === 'escrow' && e.created_at > o.at + OFFER_OPEN_FOR) return;
    const said = begun(o.worker);
    const start = said && said.created_at <= e.created_at + o.within ? said : undefined;
    const from = job.rail.name === 'escrow' ? o.at + OFFER_OPEN_FOR : start?.created_at ?? e.created_at; // the contract fixes the date when the worker signs
    return { ...s, phase: 'hired', hiredOffer: o, worker: o.worker, price: o.price, hiredAt: e.created_at, call: e, startedAt: start?.created_at, start, deadline: from + o.within };
  }
  if (e.kind === KIND.PASS) {
    const o = offers.get(ref(e, 'offer') ?? '');
    if (s.phase !== 'hired' || !isWorker || !job.passable || !o || o.worker === s.worker) return;
    const passer: Passer = { who: e.pubkey, since: unanswered(s, e.created_at) ? e.created_at : s.startedAt ?? s.call!.created_at, until: s.deadline!, call: s.call!.id };
    const passed = [...s.passed, passer].map((p) => (agreed.has(e.id) ? { ...p, agreed: true } : p));
    // Same price and, once the clock runs, the same deadline: the client was promised a day.
    const asked: JobState = { ...s, from: s, worker: o.worker, call: e, startedAt: undefined, start: undefined, passed };
    const start = begun(o.worker);
    if (!start || (job.rail.name !== 'escrow' && start.created_at >= freeFrom(asked))) return asked;
    return { ...asked, startedAt: start.created_at, start, deadline: unanswered(s, e.created_at) ? start.created_at + s.hiredOffer!.within : s.deadline };
  }
  if (e.kind === KIND.DELIVERY) {
    if (s.phase !== 'hired' || !isWorker) return;
    return { ...s, phase: 'delivered', delivery: e, startedAt: s.startedAt !== undefined && s.startedAt <= e.created_at ? s.startedAt : e.created_at, deadline: e.created_at + job.review };
  }
  if (e.kind === KIND.END) {
    const reason = tag(e, 'reason');
    if (reason === 'cancel' && isClient && (s.phase === 'open' || (s.phase === 'expired' && s0.phase === 'hired'))) return { ...s, phase: 'cancelled', endedAt: e.created_at };
    // Saying no is not quitting: the job is open again, or back with whoever handed it on, without the offer of the one who said no.
    if (reason === 'quit' && isWorker && unanswered(s, e.created_at)) {
      s = { ...s, offers: s.offers.filter((o) => o.worker !== e.pubkey || o.at > e.created_at) };
      return s.from ? back(s) : reopen(s);
    }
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
  // Silence closed it, which says nothing about the work. The client can still say it, and only then does it count as trust.
  if (isClient && s.phase === 'closed' && s.ending === 'silence' && share === s.share && share > (s.clientOffer ?? 0)) return { ...s, ending: share === BPS ? 'accepted' : 'agreed', late: true, tooLate: undefined };
  // Or that it was worth less, if they had said nothing at all. The worker had no chance to answer, so it is only kept beside the end: once, or it would be a way to go on for ever.
  if (isClient && regrettable(s) && share < s.share!) return { ...s, tooLate: e };
  if (isClient && share === BPS && ['hired', 'delivered', 'disputed'].includes(s.phase)) {
    while (s.from && unanswered(s, e.created_at)) s = back(s); // whoever has not begun has done nothing yet
    return close(s, BPS, 'accepted', e.created_at);
  }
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

/** How jobs ended: by the client's yes to all of it, by nobody saying a word, by a dispute, or without any work handed in. */
export type Tally = { accepted: number; late: number; silent: number; silentAt?: number; regretted: number; disputes: JobState[]; missed: number }; // late: how many of the accepted ones silence had closed before; silentAt: the last time; regretted: how many of the silent ones the client called worth less afterwards; disputes: the newest first
export function tally(states: JobState[]): Tally {
  const t: Tally = { accepted: 0, late: 0, silent: 0, regretted: 0, disputes: [], missed: 0 };
  for (const s of states) {
    if (s.phase !== 'closed') continue;
    if (s.ending === 'quit' || s.ending === 'missed') t.missed++;
    else if (s.ending === 'silence' && s.clientOffer === undefined) { t.silent++; if (s.tooLate) t.regretted++; t.silentAt = Math.max(t.silentAt ?? 0, s.endedAt!); }
    else if (s.share === BPS && s.ending !== 'silence' && s.ending !== 'ruled') { t.accepted++; if (s.late) t.late++; }
    else t.disputes.push(s);
  }
  t.disputes.sort((a, b) => b.endedAt! - a.endedAt!);
  return t;
}

/** What older programs count otherwise, the newest change first. Add a line whenever `tally` or `countsFor` changes so that a number can differ: the version alone moves with every release. */
export const COUNTED_BEFORE = [
  'up to 0.1.13, a payment that was signed for before the end did not count',
  'up to 0.1.12, a job that was handed on and not paid in full counted only for whoever had it last',
  'up to 0.1.10 (27 December 2026), silence counted like a yes',
];

/** What is begun and not over: at work, handed in and waiting for the client's word, or in a dispute. `since` and `due` are those of the one that comes first. */
export type Underway = { working: number; since?: number; due?: number; waiting: number; waitingSince?: number; disputed: number };
/** `since` says when it began for the one who is looked at, or nothing if it is none of theirs. A hire that nobody took up is only the client's word, and counts for nobody. */
function underway(states: JobState[], since: (s: JobState) => number | undefined): Underway {
  const u: Underway = { working: 0, waiting: 0, disputed: 0 };
  for (const s of states) {
    const began = since(s);
    if (began === undefined) continue;
    if (s.phase === 'hired') { u.working++; u.since = Math.min(u.since ?? Infinity, began); u.due = Math.min(u.due ?? Infinity, s.deadline!); }
    if (s.phase === 'delivered') { u.waiting++; u.waitingSince = Math.min(u.waitingSince ?? Infinity, s.delivery!.created_at); }
    if (s.phase === 'disputed' || s.phase === 'arbitrated') u.disputed++;
  }
  return u;
}
/** The jobs someone has in hand, also those they handed on without the client's yes. */
export const inHand = (states: JobState[], who: string) => underway(states, (s) => answerable(s).find((p) => p.who === who && (who !== s.worker || !unanswered(s, s.asOf)))?.since);
/** The jobs someone gave, and what of them waits for their word. */
export const givenOut = (states: JobState[], who: string) => underway(states, (s) => (s.job.client === who && s.worker && !unanswered(s, s.asOf) ? s.startedAt ?? s.hiredAt : undefined));

export type Move = 'offer' | 'hire' | 'cancel' | 'start' | 'deliver' | 'quit' | 'pass' | 'accept' | 'object' | 'counter' | 'escalate' | 'rule' | 'confirm_payment' | 'end_unresolved' | 'agree' | 'regret';

/** What `me` can do next. */
export function movesFor(state: JobState, me: string): Move[] {
  const s = seenBy(state, me);
  // The money may come before the work is done, and to someone who hands the job on afterwards. Whoever it came to can say so once for each time they had the job.
  const call = s.job.rail.name === 'direct' && !s.paid && s.phase !== 'open' ? callOf(s, me) : undefined;
  const had = call && (me !== s.worker || (s.phase !== 'closed' && s.startedAt !== undefined)) && !s.received.some((e) => ref(e, 'prev') === call);
  return [...turnOf(s, me), ...(had ? (['confirm_payment'] as Move[]) : [])];
}

function turnOf(s: JobState, me: string): Move[] {
  const waiting = s.phase === 'hired' && s.job.rail.name !== 'escrow' && s.startedAt === undefined;
  const client = me === s.job.client;
  const worker = me === s.worker;
  const canEscalate = judged(s.job) ? (['escalate'] as Move[]) : (['end_unresolved'] as Move[]);
  const over = s.job.expires !== undefined && s.asOf > s.job.expires; // no offer and no hire counts any more
  if (s.phase === 'open') return client ? (s.offers.length ? ['hire', 'cancel'] : ['cancel']) : ['offer'];
  if (s.phase === 'hired' && worker && s.next) return []; // the one they asked has some time to begin
  if (s.phase === 'hired' && worker) return [...(waiting ? (['start'] as Move[]) : []), 'deliver', ...(s.job.passable ? (['pass'] as Move[]) : []), 'quit'];
  if (s.phase === 'hired' && client) return ['accept', ...((s.next ?? s).passed.some((p) => !p.agreed) ? (['agree'] as Move[]) : []), ...(s.loose && !over && s.offers.some((o) => o.worker !== s.worker) ? (['hire'] as Move[]) : []), ...(s.loose ? (['cancel'] as Move[]) : [])];
  if (s.phase === 'hired') return (s.job.passable || s.loose) && !over ? ['offer'] : []; // to take it over, or to be chosen in the place of someone who does not begin
  if (s.phase === 'delivered') return client ? ['accept', 'object'] : [];
  if (s.phase === 'disputed') return client && s.turn === 'client' ? ['accept', 'counter', ...canEscalate] : worker && s.turn === 'worker' ? ['counter', ...canEscalate] : client ? ['accept'] : [];
  if (s.phase === 'arbitrated') return me === s.job.arbiter && s.job.rail.name !== 'escrow' ? ['rule'] : [];
  if (s.phase === 'closed' && s.ending === 'silence' && client && s.share! > (s.clientOffer ?? 0)) return regrettable(s) ? ['accept', 'regret'] : ['accept'];
  if (s.phase === 'closed' && s.job.rail.name === 'direct' && worker && !s.paid && s.share! > 0) return ['confirm_payment'];
  return [];
}
