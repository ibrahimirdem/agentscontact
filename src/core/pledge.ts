// Trust that is reserved by signature.
//
// Trust that merely finds a way can be taken from under you: someone shows a job with an older date, or takes back the
// vouch it went through. No rule that reads messages can prevent that, because nobody can prove what they were not shown.
// But a pipe has an owner. Whoever trusts B says themselves how much of that trust is taken, and for which job. Then each
// has only their own books to keep in order, and what others hide, date back or take back changes nothing in them.
import { BPS, seenBy, type JobState } from './lifecycle.ts';
import { KIND, tag, type Lean, type Pledge } from './protocol.ts';

const EPS = 1e-9;
/** The least that anyone signs for. Ageing and rounding always leave a crumb, and nobody can lean on that. */
export const LEAST = 0.01;
/** A hire that its worker has not taken up. It is only the client's word, so it takes no place from anybody. */
export const isIdle = (s: JobState) => s.phase === 'hired' && s.startedAt === undefined;
export const total = (xs: { credits: number }[]) => xs.reduce((sum, x) => sum + x.credits, 0);

/** The pledges as they stand now: a worker's last word on a job replaces their earlier ones, and what an author says came back is free. */
export function standing(pledges: Pledge[]): Pledge[] {
  const kept = new Map<string, number>();
  for (const p of pledges) for (const k of p.kept) kept.set(`${p.by} ${k.id}`, Math.min(kept.get(`${p.by} ${k.id}`) ?? Infinity, k.credits));
  const last = new Map<string, Pledge>();
  for (const p of pledges) {
    const key = p.kind === KIND.PLEDGE ? p.id : `${p.job} ${p.by}`;
    const q = last.get(key);
    if (!q || newer(p, q)) last.set(key, p);
  }
  return [...last.values()].map((p) => {
    let left = kept.get(`${p.by} ${p.id}`) ?? Infinity;
    return { ...p, on: p.on.map((x) => { const credits = Math.min(x.credits, left); left -= credits; return { ...x, credits }; }) };
  });
}
const newer = (p: Pledge, q: Pledge) => (Number(p.kind === KIND.DELIVERY) - Number(q.kind === KIND.DELIVERY) || p.at - q.at || (p.id > q.id ? 1 : -1)) > 0;

/** The pledges of a guarantor, and what is wrong with their order. */
export type Chain = {
  last: string; // the one that the next has to name
  twice?: [string, string]; // two that name the same one before them: a proof that needs nothing else
  missing: string[]; // named by a later one, and not to be seen here
};

/**
 * Each pledge names the one its author signed before it. So whoever promises the same trust to two people, and shows each
 * of them only their own, leaves a gap that the other can ask about, or two pledges in the same place.
 */
export function chainOf(by: string, pledges: Pledge[]): Chain {
  const own = pledges.filter((p) => p.kind === KIND.PLEDGE && p.by === by).sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  const ids = new Set(own.map((p) => p.id));
  const next = new Map<string, string>();
  const out: Chain = { last: '', missing: [] };
  for (const p of own) {
    const before = p.after!;
    const other = next.get(before);
    if (other) out.twice ??= [other, p.id];
    else next.set(before, p.id);
    if (before && !ids.has(before) && !out.missing.includes(before)) out.missing.push(before);
  }
  out.last = own.findLast((p) => !next.has(p.id))?.id ?? '';
  return out;
}

/**
 * Whose signature can mean something for a job: those whom its worker trusts, or `me`, and those whom these trust, as far as
 * the pledges lead. Anybody can sign for anybody, and nobody should have to look into what strangers sign.
 */
export function backers(pledges: Pledge[], s: JobState, me: string, trusts: (from: string, to: string) => boolean): string[] {
  const here = pledges.filter((p) => p.kind === KIND.PLEDGE && p.job === s.job.id && p.worker === s.worker);
  const out = [...new Set([s.worker!, me])];
  const roots = out.length;
  for (let i = 0; i < out.length; i++) for (const p of here) if (p.to === out[i] && !out.includes(p.by) && trusts(p.to, p.by)) out.push(p.by);
  return out.slice(roots);
}

/** Can everything be seen that the author of a pledge signed before it? */
function isWhole(p: Pledge, all: Map<string, Pledge>): boolean {
  let q: Pledge | undefined = p;
  while (q?.after) {
    const before = all.get(q.after);
    q = before?.kind === KIND.PLEDGE && before.by === p.by ? before : undefined;
  }
  return !!q;
}

/**
 * The pledges for a job on which nobody should lean yet: its author signed something before that cannot be seen, and may
 * have promised the same trust there. Whoever counts only what is whole leaves a liar no way without a trace: of two
 * complete stories, either one holds the other and the sum is there to see, or both have a pledge in the same place.
 * What the worker leans on already stays, and so does what `me` signed.
 */
export function unseen(pledges: Pledge[], s: JobState, me: string): Pledge[] {
  const all = new Map(pledges.map((p) => [p.id, p]));
  const here = pledges.filter((p) => p.job === s.job.id);
  const leaned = new Set(here.filter((p) => p.by === s.worker).flatMap((p) => p.on).flatMap((x) => x.through));
  return here.filter((p) => p.kind === KIND.PLEDGE && p.by !== me && !leaned.has(p.id) && !isWhole(p, all));
}

/** The ways from a worker (or `from`, a guarantor of theirs) to the client of a job that are signed at every step, and what each can still carry. */
export function signedWays(pledges: Pledge[], job: { id: string; client: string }, worker: string, start = worker): Lean[] {
  const left = pledges.filter((p) => p.kind === KIND.PLEDGE && p.job === job.id && p.worker === worker && p.on[0])
    .map((p) => ({ id: p.id, by: p.by, to: p.to, on: p.on[0]!.who, credits: p.on[0]!.credits, at: p.at })).sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  const follow = (to: string, by: string | undefined, seen: string[]): typeof left | undefined => {
    for (const p of left) {
      if (p.to !== to || (by !== undefined && p.by !== by) || p.credits <= EPS || seen.includes(p.by)) continue;
      const rest = p.on === job.client ? [] : follow(p.by, p.on, [...seen, p.by]);
      if (rest) return [p, ...rest];
    }
  };
  const out: Lean[] = [];
  for (let way; (way = follow(start, undefined, [worker, start, job.client])); ) {
    const credits = Math.min(...way.map((p) => p.credits));
    for (const p of way) p.credits -= credits;
    out.push({ who: way[0]!.by, credits, through: way.map((p) => p.id) });
  }
  return out;
}

/** What a worker can lean on for a job of this value, inside their own room: their own trust in the client first, then those who signed. */
export function leanOn(ways: Lean[], client: string, value: number, room: (who: string) => number): Lean[] {
  const out: Lean[] = [];
  for (const w of [{ who: client, credits: Infinity, through: [] }, ...ways]) {
    const credits = Math.min(w.credits, value - total(out), room(w.who) - total(out.filter((x) => x.who === w.who)));
    if (credits >= LEAST) out.push({ ...w, credits });
  }
  return out;
}

/** One thing that a worker leaned on. `sure` is the part of it whose way to the client is signed at every step and still stands. */
export type Leg = Lean & { sure: number; way: Pledge[] };

/**
 * What the worker of a job named in their delivery, or in their start as long as there is none. The client's word on the
 * delivery stands on exactly this, so nobody can lead the job another way afterwards.
 */
export function legsOf(s: JobState, value: number, said: Map<string, Pledge>, now: Map<string, Pledge>): Leg[] {
  const own = said.get((s.delivery ?? s.start)?.id ?? '');
  const spent = new Map<string, number>();
  const out: Leg[] = [];
  for (const [i, x] of (own?.on ?? []).entries()) {
    const credits = Math.min(x.credits, value - total(out));
    if (credits <= EPS) break;
    const way = wayOf(x, s, now);
    const left = (way ?? []).map((p) => p.on[0]!.credits - (spent.get(p.id) ?? 0));
    const sure = way ? Math.max(0, Math.min(credits, now.get(own!.id)?.on[i]?.credits ?? credits, ...left)) : 0;
    for (const p of way ?? []) spent.set(p.id, (spent.get(p.id) ?? 0) + sure);
    out.push({ ...x, credits, sure, way: way ?? [] });
  }
  return out;
}

/** The pledges that are named, if they lead from the worker to the client without a gap. */
function wayOf(x: Lean, s: JobState, now: Map<string, Pledge>): Pledge[] | undefined {
  if (new Set(x.through).size < x.through.length) return;
  const way: Pledge[] = [];
  let [from, by] = [s.worker!, x.who];
  for (const id of x.through) {
    const p = now.get(id);
    if (!p || p.kind !== KIND.PLEDGE || p.job !== s.job.id || p.worker !== s.worker || p.to !== from || p.by !== by || !p.on[0]) return;
    way.push(p);
    [from, by] = [p.by, p.on[0].who];
  }
  return by === s.job.client ? way : undefined;
}

/**
 * The word that `me` can give so that the worker of a job can lean on them: on the client, or on a guarantor who has signed
 * that `me` may lean on them. Never more than my own room. `to` is who leans on me: the worker, or a guarantor nearer to them.
 */
export function wordFor(me: string, s: JobState, value: number, now: Pledge[], room: (who: string) => number, to = s.worker!): Lean | undefined {
  const { job, worker } = s;
  const here = now.filter((p) => p.kind === KIND.PLEDGE && p.job === job.id && p.worker === worker && p.on[0]);
  const on = (who: string, by?: string) => total(here.filter((p) => p.on[0]!.who === who && (by === undefined || p.by === by)).map((p) => p.on[0]!));
  const need = value - total(here.filter((p) => p.by === me).map((p) => p.on[0]!));
  const direct = Math.min(need, value - on(job.client), room(job.client));
  if (direct >= LEAST) return { who: job.client, credits: direct, through: [] };
  for (const w of signedWays(here, job, worker!, me)) {
    const credits = Math.min(need, w.credits - on(w.who, me), room(w.who));
    if (credits >= LEAST && w.who !== to) return { ...w, credits };
  }
}

/**
 * How much of a pledge is really used, once that is certain, or undefined while it is not. Only what the worker signed can
 * lower it: that they quit, that they agreed to less, or that nothing came from them in time. Whoever handed the job on may
 * still get it back, so that is no end before their time is over. A client who shows one thing
 * to the worker and another to the guarantor could otherwise free the same trust twice.
 */
export function usedOf(p: Pledge, state: JobState | undefined, value: number, pledges: Pledge[]): number | undefined {
  if (!state) return;
  const s = seenBy(state, p.worker);
  const theirs = pledges.filter((q) => q.job === p.job && q.by === p.worker && (q.id === p.id || q.on.some((x) => x.through.includes(p.id))));
  const at = s.worker === p.worker;
  if (at && s.phase !== 'closed') return;
  if (!theirs.length) return 0; // they never leaned on it, and it is too late to begin
  if (theirs.some((q) => q.kind === KIND.DELIVERY && q.id !== s.delivery?.id)) return;
  if (!at) return s.passed.some((x) => x.who === p.worker && s.asOf > x.until) ? 0 : undefined;
  if (!s.delivery) return 0;
  const said = s.history.filter((e) => e.kind === KIND.PROPOSAL && e.pubkey === p.worker).map((e) => Number(tag(e, 'share'))).at(-1) ?? BPS;
  let left = (value * Math.max(s.share!, said)) / BPS;
  let used = 0;
  const all = new Map(pledges.map((q) => [q.id, q]));
  for (const l of legsOf(s, value, all, all)) {
    const got = Math.min(l.credits, left);
    left -= got;
    if (p.kind !== KIND.PLEDGE) used += got;
    else if (l.through.includes(p.id)) used += Math.min(got, l.sure || got);
  }
  return used;
}

/**
 * The pledges of someone who says that they are free again, although what can be seen of the job says otherwise. A lie looks
 * like this, and so does a message that came late. If the job cannot be seen at all, nothing can be said about it.
 */
export function freedEarly(by: string, pledges: Pledge[], state: (job: string) => JobState | undefined): string[] {
  const free = new Map(standing(pledges).map((p) => [p.id, total(p.on)]));
  return pledges.filter((p) => {
    const s = p.kind === KIND.PLEDGE && p.by === by ? state(p.job) : undefined;
    const said = free.get(p.id)!;
    return s && said < total(p.on) - LEAST && said < (usedOf(p, s, s.price, pledges) ?? Infinity) - LEAST;
  }).map((p) => p.id);
}

/**
 * What `me` can take back of their own earlier words, because it was not used. `balance` is how I stand with someone. If it
 * is below 0, I have already given away what a pledge had opened towards them, and the message that opened it is gone. Then
 * that much of the pledge was used, whatever can be seen today. If another guarantor leaned on it, they may have seen what I
 * was not shown, so I wait until they have taken theirs back.
 */
export function unused(me: string, now: Pledge[], pledges: Pledge[], state: (job: string) => JobState | undefined, balance: (who: string) => number): Pledge['kept'] {
  const lacking = new Map<string, number>();
  return now.filter((p) => p.by === me && p.on.length).flatMap((p) => {
    const s = state(p.job);
    let credits = usedOf(p, s, s?.price ?? 0, pledges);
    if (credits === undefined) return [];
    if (p.to !== p.worker) credits = Math.max(credits, total(now.filter((q) => q.kind === KIND.PLEDGE && q.job === p.job && q.worker === p.worker && q.by === p.to && q.on[0]?.who === me).flatMap((q) => q.on)));
    if (credits >= total(p.on) - EPS) return [];
    if (p.to !== me) {
      const lack = lacking.get(p.to) ?? Math.max(0, -balance(p.to));
      const more = Math.min(lack, total(p.on) - credits);
      lacking.set(p.to, lack - more);
      credits += more;
    }
    return credits < total(p.on) - EPS ? [{ id: p.id, credits }] : [];
  });
}
