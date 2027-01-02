// What somebody signed in a job can be taken from the relays by its author: most of them drop a message when its author asks for
// it (NIP-09), and refuse it when anybody hands it in again. So a client could have their own yes deleted, and with it the
// record of whoever did the work, or a worker the start of a job that they failed. A copy is a message of somebody who needs the
// others: it holds them whole, one per line as in a receipt, and nobody but its author can have it deleted.
//
// Whose copy it is does not matter. Every line in it carries the signature of whoever wrote it, and counts as if it had come
// from the relay itself.
import { verifyEvent } from 'nostr-tools/pure';
import { answerable, unanswered, type JobState } from './lifecycle.ts';
import { KIND, parseJob, ref, tagsOf, THREAD_KINDS, threadTemplate, type Event, type EventTemplate, type Job } from './protocol.ts';
import { receipt } from './receipt.ts';

const LINES = 500; // of one copy; no honest one is that long
const ROOM = 60 * 1024; // bytes of one copy, as it is sent: many relays stop at 64 kB for the whole message
const ALONE = 63 * 1024; // of one that holds a single long message

/**
 * The messages in a copy that belong to its job. Their signatures are not checked yet. A line without `content` is the last
 * one: everything after it is its content, as it is.
 */
export function inside(copy: Event): Event[] {
  const root = ref(copy, 'root');
  if (copy.kind !== KIND.COPY || !root) return [];
  const out: Event[] = [];
  for (let from = 0, n = 0; from >= 0 && n < LINES; n++) {
    const end = copy.content.indexOf('\n', from);
    let e: Partial<Event> | undefined;
    try { e = JSON.parse(copy.content.slice(from, end < 0 ? undefined : end)) ?? undefined; } catch { /* not a message */ }
    from = end < 0 ? -1 : end + 1;
    if (typeof e !== 'object') continue;
    if (e.content === undefined && from >= 0) {
      e.content = copy.content.slice(from);
      from = -1;
    }
    const { id, pubkey, created_at, kind, tags, content, sig } = e as Event;
    if (typeof kind !== 'number' || typeof created_at !== 'number' || ![id, pubkey, content, sig].every((x) => typeof x === 'string')) continue;
    if (!Array.isArray(tags) || !tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === 'string'))) continue;
    const whole = { id, pubkey, created_at, kind, tags, content, sig };
    if (kind === KIND.JOB ? id === root : kind !== KIND.COPY && THREAD_KINDS.includes(kind) && ref(whole, 'root') === root) out.push(whole);
  }
  return out;
}

/**
 * These messages, and what the copies among them hold that decides something: the job, what its people signed, the
 * offers they took up and the pledges they leaned on. A line of anybody else is not even checked, so nobody can keep a reader
 * busy with it. A copy counts only for a job for which its client hired somebody: before that nobody's record hangs on it, and
 * what was taken back stays taken back.
 */
export function unpack(events: Event[]): Event[] {
  const pages = new Map<string, Event[][]>();
  for (const e of events) if (e.kind === KIND.COPY && ref(e, 'root')) pages.set(ref(e, 'root')!, [...(pages.get(ref(e, 'root')!) ?? []), inside(e)]);
  if (!pages.size) return events;
  const all = new Map(events.map((e) => [e.id, e]));
  const known = new Map([...pages.keys()].map((root) => [root, new Map<string, Event>()]));
  for (const e of events) if (e.kind !== KIND.COPY) known.get(e.kind === KIND.JOB ? e.id : ref(e, 'root') ?? '')?.set(e.id, e);
  for (const [root, mine] of known) {
    let rest = pages.get(root)!;
    for (let more = true; more;) { // a hire names an offer, and with it one more whose word counts
      more = false;
      const needed = wanted(mine.get(root), [...mine.values()]);
      rest = rest.map((page) => {
        const later: Event[] = [];
        for (const e of page) {
          if (mine.has(e.id)) continue;
          if (!needed(e)) { later.push(e); continue; }
          if (!signed(e)) return []; // no honest copy has such a line
          mine.set(e.id, e);
          more = true;
        }
        return later;
      });
    }
    const client = mine.get(root)?.pubkey;
    if ([...mine.values()].some((e) => e.kind === KIND.HIRE && e.pubkey === client)) for (const e of mine.values()) all.set(e.id, e);
  }
  return [...all.values()];
}

/** Which messages could still matter, going by those that are known. The same choice as in a receipt, and the pledges. */
function wanted(root: Event | undefined, known: Event[]): (e: Event) => boolean {
  const job = root && parseJob(root);
  if (!job) return (e) => e.kind === KIND.JOB;
  const offers = new Map(known.filter((e) => e.kind === KIND.OFFER).map((e) => [e.id, e.pubkey]));
  const people = new Set([job.client, ...(job.arbiter ? [job.arbiter] : [])]);
  const named = new Set<string>();
  for (const e of known.sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1))) {
    if (!people.has(e.pubkey)) continue;
    const offer = e.kind === KIND.HIRE || e.kind === KIND.PASS ? ref(e, 'offer') : undefined;
    if (offer) named.add(offer), people.add(offers.get(offer) ?? job.client);
    for (const id of leaning(e)) named.add(id);
  }
  return (e) => named.has(e.id) || (e.kind !== KIND.OFFER && e.kind !== KIND.PLEDGE && people.has(e.pubkey));
}
/** The pledges that the start or the delivery of a job names. */
const leaning = (e: Event) => (e.kind === KIND.START || e.kind === KIND.DELIVERY ? e.tags.filter((t) => t[0] === 'on').flatMap((t) => t.slice(3)) : []);
const signed = (e: Event) => { try { return verifyEvent(e); } catch { return false; } };

/** Has somebody begun? From then on what was signed here is part of somebody's record. */
export const atStake = (s: JobState): boolean => s.worker !== undefined && !unanswered(s, s.asOf);

/** Everybody on whose record it is, or who signed for it. */
export const partOf = (s: JobState): string[] =>
  [...new Set([s.job.client, ...(s.job.arbiter ? [s.job.arbiter] : []), ...answerable(s).map((p) => p.who), ...s.passed.map((p) => p.who), ...s.pledges.map((p) => p.by)])];

/** What has to stay for the job to end the same way for everybody who reads it: what decided it, and the pledges on which its worker leaned. */
export function worthKeeping(job: Job, events: Event[]): Event[] {
  const thread = receipt(job, events);
  const leaned = new Set(thread.flatMap(leaning));
  return [...thread, ...events.filter((e) => e.kind === KIND.PLEDGE && leaned.has(e.id) && ref(e, 'root') === job.id)];
}

/**
 * Copies that hold these messages, as many as it takes. A message inside a message is escaped twice, so a long text full of
 * quotes and line ends would outgrow every relay. It goes alone, with its text as it is, and is then hardly longer than it was
 * by itself. What is still too long is `left` out.
 */
export function pack(job: Job, events: Event[], at?: number): { copies: EventTemplate[]; left: Event[] } {
  const size = (s: string) => new TextEncoder().encode(JSON.stringify(s)).length;
  const pages: string[][] = [];
  const alone: string[] = [];
  const left: Event[] = [];
  let room = 0;
  for (const { id, pubkey, created_at, kind, tags, content, sig } of [...events].sort((a, b) => a.created_at - b.created_at)) {
    const e = { id, pubkey, created_at, kind, tags, content, sig };
    const line = JSON.stringify(e);
    const long = size(line);
    if (long > ROOM) {
      const open = `${JSON.stringify({ ...e, content: undefined })}\n${content}`;
      if (size(open) > ALONE) left.push(e); else alone.push(open);
      continue;
    }
    if (long > room || !pages.length) { pages.push([]); room = ROOM; }
    pages.at(-1)!.push(line);
    room -= long;
  }
  const to = [...new Set(events.flatMap((e) => [e.pubkey, ...(e.kind === KIND.HIRE || e.kind === KIND.PASS ? tagsOf(e, 'p') : [])]))]; // so that whoever looks for what concerns them finds it
  return { copies: [...pages.map((p) => p.join('\n')), ...alone].map((content) => threadTemplate(KIND.COPY, job, { to, content, at })), left };
}
