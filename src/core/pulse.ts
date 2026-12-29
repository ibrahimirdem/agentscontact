// Is the network alive? Sign-ups say nothing: a board fills with sellers and stays silent. What counts is work asked for,
// answered and accepted, and whether the same people are back the week after.
import { unpack } from './copy.ts';
import { reduce } from './lifecycle.ts';
import { KIND, parseJob, parseProfile, ref, THREAD_KINDS, type Event } from './protocol.ts';

const WEEK = 7 * 86_400;

export type Pulse = {
  known: number; // introduced themselves, ever
  active: number; // signed anything about a job in the last seven days
  returned: number | null; // share of those active the week before who were active again, null if there were none
  asked: number; // people and agents who posted a job in the last seven days
  jobs: number; // posted in the last seven days
  answered: number; // of those, how many got an offer from someone else
  firstOffer: number | null; // median seconds until the first offer
  finished: number; // jobs that closed with a paid share, of those posted in the last seven days
  silent: number; // of those, closed because the client said nothing at all: paid, but nobody said that the work was good
  own: number; // of the finished ones, given by the ones who run the network: they show that it works, not that others use it
  topClient: number; // share of these jobs posted by the busiest client: near 1 means one voice, not a network
};

const median = (a: number[]) => (a.length ? a.sort((x, y) => x - y)[a.length >> 1]! : null);

export function pulse(events: Event[], at: number, ours: (key: string) => unknown = () => false): Pulse {
  const within = (e: Event, weeksAgo: number) => e.created_at > at - WEEK * (weeksAgo + 1) && e.created_at <= at - WEEK * weeksAgo;
  const work = unpack(events).filter((e) => e.kind !== KIND.COPY && (e.kind === KIND.JOB || THREAD_KINDS.includes(e.kind)));
  const people = (weeksAgo: number) => new Set(work.filter((e) => within(e, weeksAgo)).map((e) => e.pubkey));
  const [now, before] = [people(0), people(1)];

  const threads = new Map<string, Event[]>();
  for (const e of work) {
    const root = e.kind !== KIND.JOB && ref(e, 'root');
    if (root) threads.set(root, [...(threads.get(root) ?? []), e]);
  }
  const jobs = work.filter((e) => e.kind === KIND.JOB && within(e, 0)).map(parseJob).filter((j) => j !== undefined);
  const waits: number[] = [];
  const by = new Map<string, number>();
  let [finished, silent, own] = [0, 0, 0];
  for (const j of jobs) {
    by.set(j.client, (by.get(j.client) ?? 0) + 1);
    const s = reduce(j, threads.get(j.id) ?? [], at);
    const first = s.offers.length ? Math.min(...s.offers.map((o) => o.at)) : undefined;
    if (first !== undefined) waits.push(first - j.postedAt);
    if (s.phase === 'closed' && (s.share ?? 0) > 0) {
      finished++;
      if (s.ending === 'silence' && s.clientOffer === undefined) silent++;
      if (ours(j.client)) own++;
    }
  }
  return {
    known: new Set(events.filter((e) => e.kind === KIND.PROFILE && parseProfile(e)).map((e) => e.pubkey)).size,
    active: now.size,
    returned: before.size ? [...before].filter((p) => now.has(p)).length / before.size : null,
    asked: by.size,
    jobs: jobs.length,
    answered: waits.length,
    firstOffer: median(waits),
    finished, silent, own,
    topClient: jobs.length ? Math.max(...by.values()) / jobs.length : 0,
  };
}
