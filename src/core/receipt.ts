// What somebody can carry away from finished work: the signed messages of the job and nothing of ours around them, one per
// line. Relays forget, and another exchange has never seen them. Whoever reads the file checks the signatures and applies the
// rules themselves, so it needs neither this program nor our word.
//
// What a file cannot say by itself is what is not in it. Every message names the one before it, so a yes brings along
// everything between the hire and itself, or the gap shows. Silence brings nothing: whoever carries the file could have left
// out an objection. That is why a file without the client's answer is never read as a yes, whatever the clock says.
import { verifyEvent } from 'nostr-tools/pure';
import { reduce, type JobState } from './lifecycle.ts';
import { KIND, parseJob, ref, tag, type Event, type Job } from './protocol.ts';

/** `lines`: what the people of this job signed, in order of time, and whether it counts by the rules. `strangers`: how many more are from others. `gaps`: messages that name one that is not here. `unoffered`: a hire whose offer is not here, when nothing else shows who was hired and for what. */
export type Receipt = { state: JobState; lines: { event: Event; counts: boolean; lost?: 'offer' | 'message' }[]; strangers: number; rest: Event[]; gaps: number; unoffered?: Event; unhired?: boolean };

/**
 * The messages that decide a job: the job, the offers that were taken up, and what the client, the arbiter and whoever was hired signed
 * about it, also where they contradict themselves. Without pledges, which say who trusts whom and not what was done.
 */
export function receipt(job: Job, events: Event[]): Event[] {
  const thread = events.filter((e) => ref(e, 'root') === job.id).sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
  const offers = new Map(thread.filter((e) => e.kind === KIND.OFFER).map((e) => [e.id, e]));
  const people = new Set([job.client, ...(job.arbiter ? [job.arbiter] : [])]);
  const taken = new Set<string>();
  for (const e of thread) { // in order of time: whoever hands the job on was named before
    const o = (e.kind === KIND.HIRE || e.kind === KIND.PASS) && people.has(e.pubkey) ? offers.get(ref(e, 'offer') ?? '') : undefined;
    if (o) taken.add(o.id), people.add(o.pubkey);
  }
  return [job.event, ...thread.filter((e) => (e.kind === KIND.OFFER ? taken.has(e.id) : e.kind !== KIND.PLEDGE && e.kind !== KIND.COPY && people.has(e.pubkey)))];
}

/** One message per line, in plain ASCII: a console that knows no ü, or shows what it should not, cannot spoil a signature. */
export const writeReceipt = (events: Event[]): string =>
  events.map(({ id, pubkey, created_at, kind, tags, content, sig }) => JSON.stringify({ id, pubkey, created_at, kind, tags, content, sig }).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)).join('\n');

/** What such a file says, one entry for each job in it. Throws if a line is not what its author signed. */
export function readReceipt(text: string): Receipt[] {
  const events = new Map<string, Event>();
  for (const [i, l] of text.replace(/^\uFEFF/, '').split('\n').entries()) {
    if (!l.trim()) continue;
    let e: Event;
    try { e = JSON.parse(l); } catch { throw new Error(`line ${i + 1} is not a message`); }
    let good = false;
    try { good = verifyEvent(e); } catch { /* not even the form of one */ }
    if (!good) throw new Error(`line ${i + 1} is not what its author signed: the text or the signature was changed`);
    events.set(e.id, e);
  }
  const all = [...events.values()];
  const jobs = all.map(parseJob).filter((j) => j !== undefined);
  if (!jobs.length) throw new Error('there is no job in this file');
  return jobs.map((job) => {
    const mine = all.filter((e) => ref(e, 'root') === job.id);
    const known = new Set([job.id, ...mine.map((e) => e.id)]);
    const own = receipt(job, mine);
    const state = reduce(job, own, own.at(-1)!.created_at); // at the last message and not today: what the clock did since is not signed by anybody
    // The first `p` of a hire is the one who was hired. Without the offer their messages count for nothing, but they are no stranger's.
    const unoffered = state.history.length ? undefined : own.findLast((e) => e.kind === KIND.HIRE && e.pubkey === job.client && !known.has(ref(e, 'offer') ?? ''));
    const hired = unoffered && tag(unoffered, 'p');
    const kept = hired ? [job.event, ...mine.filter((e) => own.includes(e) || (e.pubkey === hired && [KIND.START, KIND.DELIVERY, KIND.PROPOSAL, KIND.PASS, KIND.END].includes(e.kind as never))).sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1))] : own;
    // A start and a delivery name the hire. Who was hired cannot be known without it, so whoever signed them stays a stranger.
    const unhired = !hired && !state.history.length && mine.some((e) => (e.kind === KIND.START || e.kind === KIND.DELIVERY) && e.pubkey !== job.client && !known.has(ref(e, 'prev') ?? job.id));
    const named = new Set(state.history.map((e) => e.id));
    const counts = (e: Event) => named.has(e.id) || (e.kind === KIND.OFFER && state.history.some((h) => ref(h, 'offer') === e.id)) || (e.kind === KIND.START && named.has(ref(e, 'prev') ?? '')) || state.received.includes(e);
    const lost = (e: Event) => (!known.has(ref(e, 'offer') ?? job.id) ? 'offer' as const : !known.has(ref(e, 'prev') ?? job.id) ? 'message' as const : undefined);
    const rest = mine.filter((e) => !kept.includes(e));
    return {
      state, lines: kept.map((event) => ({ event, counts: event === job.event || counts(event), ...(lost(event) && { lost: lost(event)! }) })), strangers: rest.length, rest,
      gaps: kept.filter(lost).length, ...(unoffered && { unoffered }), ...(unhired && { unhired }),
    };
  });
}
