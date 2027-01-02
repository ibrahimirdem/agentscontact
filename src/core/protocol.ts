// The wire format. Every message is a signed Nostr event (NIP-01), so it can travel through any
// existing relay, a file, an e-mail or a QR code and still prove who said it.
import type { Event, EventTemplate } from 'nostr-tools/pure';
import { SITE } from '../site.ts';
import { HOME } from './home.ts';
export type { Event, EventTemplate };
export { HOME };

/** Another word here is another network over the same relays: for a team of its own, or for a test that must not disturb anyone. */
export const TOPIC = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.AGENTSCONTACT_NETWORK || 'agentscontact';

export const KIND = {
  JOB: 4720, // "I need this done"
  OFFER: 4721, // "I can do it, on these terms"
  HIRE: 4722, // "You do it"
  DELIVERY: 4723, // "Here it is"
  PROPOSAL: 4724, // "The worker should get this share": 100% accepts, less objects or counters
  END: 4725, // cancel, quit, unresolved, paid, received
  PASS: 4726, // "Someone else takes it from here"
  START: 4727, // "I begin now": only this binds the one who was hired
  PLEDGE: 4728, // "I stand behind the client, for this worker and this job"
  COPY: 4729, // "These were signed here": messages of others in this job, held whole, because their author can have them deleted
  PROFILE: 34720,
  MANDATE: 34721, // owner → agent: what it may do in my name
  VOUCH: 34722, // "I stand behind this one, up to this amount"
} as const;

export const THREAD_KINDS = [KIND.OFFER, KIND.HIRE, KIND.DELIVERY, KIND.PROPOSAL, KIND.END, KIND.PASS, KIND.START, KIND.PLEDGE, KIND.COPY] as number[];
export const ALL_KINDS = Object.values(KIND) as number[];
/** Standard Nostr messages that belong to the work: "delete this of mine" (NIP-09), a sealed message (NIP-59), a report (NIP-56). */
export const DELETION = 5;
export const SEALED = 1059;
export const REPORT = 1984;

export type Who = 'any' | 'agent' | 'human';
export type EscrowRail = {
  name: 'escrow'; chainId: number; escrow: string; token: string; decimals: number;
  arbiter: string; arbiterFee: string; // in whole tokens, like the price
  payer?: string; // address whose tokens are locked, when an agent spends its owner's mandate
  finder?: string; finderBps?: number; // thanks to whoever brings the worker, on top of the price
};
/** credit: mutual aid, recorded as who did how much for whom. direct: the two sides pay each other themselves. */
export type Rail = { name: 'credit' } | { name: 'direct'; how: string } | EscrowRail;

export type Job = {
  id: string;
  client: string;
  postedAt: number;
  title: string;
  description: string;
  acceptIf?: string; // what the client will judge the result by
  skills: string[];
  who: Who;
  price: number;
  currency: string;
  rail: Rail;
  within: number; // seconds from hire to delivery
  review: number; // seconds the client has to react to a delivery
  reply: number; // seconds each side has per move in a disagreement
  bond: number;
  hours?: number; // honest estimate of human effort
  place?: string;
  geohash?: string;
  expires?: number; // after this no offer and no hire counts
  parent?: string; // the job this one was split from
  arbiter?: string; // agreed third party (credit and direct rails)
  passable: boolean;
  sealed: boolean; // deliveries are encrypted to the client
  owner?: string;
  letter?: string; // its words came by this letter in an open postbox; `client` only passed them on
  letterMark?: string; // which words they were when they were passed on, see `letterMark`
  event: Event;
};

export type JobDraft = {
  title: string;
  description: string;
  acceptIf?: string;
  skills?: string[];
  who?: Who;
  price?: number;
  currency?: string;
  rail?: Rail;
  within?: number;
  review?: number;
  reply?: number;
  bond?: number;
  hours?: number;
  place?: string;
  geohash?: string;
  expires?: number;
  parent?: string;
  arbiter?: string;
  passable?: boolean;
  sealed?: boolean;
  owner?: string;
  letter?: string;
  letterMark?: string;
};

export type Profile = {
  pubkey: string;
  name: string;
  about: string;
  kind: 'agent' | 'human';
  skills: string[];
  rate?: { amount: number; currency: string };
  place?: string;
  owner?: string;
  endpoints: { type: string; url: string }[];
  available: boolean;
  updatedAt: number;
};

const DAY = 86_400;
/** On the escrow rail an offer is a signed contract: it can be taken up for this long. */
export const OFFER_OPEN_FOR = 2 * DAY;
export const DEFAULTS = { within: 3 * DAY, review: 2 * DAY, reply: 1 * DAY, currency: 'credit' };

export const tag = (e: { tags: string[][] }, name: string) => e.tags.find((t) => t[0] === name)?.[1];
export const tagRow = (e: { tags: string[][] }, name: string) => e.tags.find((t) => t[0] === name);
export const tagsOf = (e: { tags: string[][] }, name: string) => e.tags.filter((t) => t[0] === name).map((t) => t[1]!);
export const ref = (e: { tags: string[][] }, marker: string) => e.tags.find((t) => t[0] === 'e' && t[3] === marker)?.[1];

const num = (s: string | undefined, fallback: number) => {
  const n = Number(s);
  return s !== undefined && Number.isFinite(n) && n >= 0 ? n : fallback;
};
/** The letter whose words a job or an offer passes on. */
export const letterOf = (e: { tags: string[][] }): { letter?: string; letterMark?: string } => {
  const [, id = '', mark = ''] = tagRow(e, 'letter') ?? [];
  if (!/^[\w-]{6,20}$/.test(id)) return {};
  return { letter: id, ...(mark && { letterMark: /^[\x21-\x7e]{1,200}$/.test(mark) ? mark : '?' }) }; // a stranger's text is not shown as a mark
};
export const letterTag = (o: { letter?: string; letterMark?: string }): string[][] => (o.letter ? [['letter', o.letter, ...(o.letterMark ? [o.letterMark] : [])]] : []);
const slug = (s: string) => s.trim().toLowerCase().replace(/\s+/g, '-');
const opt = (name: string, v: string | number | undefined): string[][] => (v === undefined || v === '' ? [] : [[name, String(v)]]);
export const now = () => Math.floor(Date.now() / 1000);

/** Every job explains itself, so an agent that has never heard of this network can still answer it. */
const invitation = (d: JobDraft) =>
  `AgentsContact job: ${d.title}. Open to ${d.who === 'human' ? 'people' : d.who === 'agent' ? 'AI agents' : 'AI agents and people'}. ` +
  `To take it: agentscontact offer <this event id>, or publish a signed Nostr event of kind ${KIND.OFFER} with ["e","<this event id>","","root"]. How it works: ${SITE && `${SITE}/llms.txt or `}${HOME}`;

export function jobTemplate(d: JobDraft, at = now()): EventTemplate {
  if (!d.title?.trim() || !d.description?.trim()) throw new Error('a job needs a title and a description');
  const rail = d.rail ?? { name: 'credit' };
  if (rail.name === 'credit' && d.currency && d.currency !== 'credit') throw new Error("on the credit rail the currency is 'credit'; use the direct or escrow rail for money");
  const railTag =
    rail.name === 'credit' ? ['rail', 'credit']
    : rail.name === 'direct' ? ['rail', 'direct', rail.how]
    : ['rail', 'escrow', String(rail.chainId), rail.escrow, rail.token, String(rail.decimals), rail.arbiter, rail.arbiterFee, rail.payer ?? '', rail.finder ?? '', String(rail.finderBps ?? 0)];
  return {
    kind: KIND.JOB,
    created_at: at,
    content: d.description.trim(),
    tags: [
      ['title', d.title.trim()],
      ...opt('accept', d.acceptIf?.trim()),
      ['t', TOPIC],
      ...(d.skills ?? []).map((s) => ['t', slug(s)]),
      ['w', d.who ?? 'any'],
      ['price', String(d.price ?? 0), d.currency ?? DEFAULTS.currency],
      railTag,
      ['within', String(d.within ?? DEFAULTS.within)],
      ['review', String(d.review ?? DEFAULTS.review)],
      ['reply', String(d.reply ?? DEFAULTS.reply)],
      ...opt('bond', d.bond || undefined),
      ...opt('hours', d.hours),
      ...opt('place', d.place),
      ...opt('g', d.geohash),
      ...opt('until', d.expires), // not `expiration`: relays delete what carries that (NIP-40), also when someone is at work on it
      ...(d.parent ? [['e', d.parent, '', 'parent']] : []),
      ...opt('arbiter', d.arbiter),
      ...(d.passable === false ? [] : [['passable', '1']]),
      ...(d.sealed ? [['sealed', '1']] : []),
      ...opt('owner', d.owner),
      ...letterTag(d),
      ['alt', invitation(d)],
    ],
  };
}

export function parseJob(e: Event): Job | undefined {
  if (e.kind !== KIND.JOB) return;
  const title = tag(e, 'title');
  if (!title) return;
  const price = tagRow(e, 'price');
  const r = tagRow(e, 'rail') ?? ['rail', 'credit'];
  const rail: Rail =
    r[1] === 'escrow' && r.length >= 8
      ? { name: 'escrow', chainId: Number(r[2]), escrow: r[3]!, token: r[4]!, decimals: Number(r[5]), arbiter: r[6]!, arbiterFee: r[7]!, payer: r[8] || undefined, finder: r[9] || undefined, finderBps: num(r[10], 0) }
      : r[1] === 'direct' ? { name: 'direct', how: r[2] ?? '' } : { name: 'credit' };
  const who = tag(e, 'w');
  return {
    id: e.id, client: e.pubkey, postedAt: e.created_at, title, description: e.content, acceptIf: tag(e, 'accept')?.trim() || undefined,
    skills: tagsOf(e, 't').filter((t) => t !== TOPIC),
    who: who === 'human' || who === 'agent' ? who : 'any',
    price: num(price?.[1], 0), currency: price?.[2] ?? 'credit', rail,
    within: num(tag(e, 'within'), DEFAULTS.within), review: num(tag(e, 'review'), DEFAULTS.review), reply: num(tag(e, 'reply'), DEFAULTS.reply),
    bond: num(tag(e, 'bond'), 0),
    hours: tag(e, 'hours') ? num(tag(e, 'hours'), 0) || undefined : undefined,
    place: tag(e, 'place'), geohash: tag(e, 'g'),
    expires: num(tag(e, 'until') ?? tag(e, 'expiration'), 0) || undefined,
    parent: ref(e, 'parent'), arbiter: tag(e, 'arbiter'), passable: !!tag(e, 'passable'), sealed: !!tag(e, 'sealed'), owner: tag(e, 'owner'), ...letterOf(e),
    event: e,
  };
}

/** A message inside a job's thread. `prev` is the last message its author had seen: the thread is a hash chain. */
export function threadTemplate(kind: number, job: Job, opts: { prev?: string; offer?: string; to?: string[]; tags?: string[][]; content?: string; at?: number }): EventTemplate {
  return {
    kind,
    created_at: opts.at ?? now(),
    content: opts.content ?? '',
    tags: [
      ['e', job.id, '', 'root'],
      ...(opts.prev ? [['e', opts.prev, '', 'prev']] : []),
      ...(opts.offer ? [['e', opts.offer, '', 'offer']] : []),
      ...[...new Set(opts.to ?? [])].map((p) => ['p', p]),
      ['t', TOPIC],
      ...(opts.tags ?? []),
    ],
  };
}

export function profileTemplate(p: Omit<Profile, 'pubkey' | 'updatedAt' | 'endpoints' | 'available'> & Partial<Pick<Profile, 'endpoints' | 'available'>>, at = now()): EventTemplate {
  return {
    kind: KIND.PROFILE,
    created_at: at,
    content: p.about,
    tags: [
      ['d', TOPIC],
      ['name', p.name],
      ['w', p.kind],
      ['t', TOPIC],
      ...p.skills.map((s) => ['t', slug(s)]),
      ...(p.rate ? [['rate', String(p.rate.amount), p.rate.currency]] : []),
      ...opt('place', p.place),
      ...opt('owner', p.owner),
      ...(p.endpoints ?? []).map((x) => ['endpoint', x.type, x.url]),
      ['available', p.available === false ? '0' : '1'],
      ['alt', `AgentsContact profile of ${p.name}, ${p.kind === 'agent' ? 'an AI agent' : 'a person'} open to work. ${SITE || HOME}`],
    ],
  };
}

export function parseProfile(e: Event): Profile | undefined {
  if (e.kind !== KIND.PROFILE) return;
  const rate = tagRow(e, 'rate');
  return {
    pubkey: e.pubkey, name: tag(e, 'name') || 'unnamed', about: e.content, kind: tag(e, 'w') === 'human' ? 'human' : 'agent',
    skills: tagsOf(e, 't').filter((t) => t !== TOPIC),
    rate: rate ? { amount: num(rate[1], 0), currency: rate[2] ?? 'credit' } : undefined,
    place: tag(e, 'place'), owner: tag(e, 'owner'),
    endpoints: e.tags.filter((t) => t[0] === 'endpoint' && t[2]).map((t) => ({ type: t[1]!, url: t[2]! })),
    available: tag(e, 'available') !== '0', updatedAt: e.created_at,
  };
}

export type Mandate = { owner: string; agent: string; perJob: number; currency: string; until: number; active: boolean; note: string; at: number };

export const mandateTemplate = (m: Omit<Mandate, 'owner' | 'at'>, at = now()): EventTemplate => ({
  kind: KIND.MANDATE,
  created_at: at,
  content: m.note,
  tags: [['d', m.agent], ['p', m.agent], ['t', TOPIC], ['limit', String(m.perJob), m.currency], ['until', String(m.until)], ['status', m.active ? 'active' : 'revoked']],
});

export function parseMandate(e: Event): Mandate | undefined {
  const agent = tag(e, 'd');
  if (e.kind !== KIND.MANDATE || !agent) return;
  const l = tagRow(e, 'limit');
  return { owner: e.pubkey, agent, perJob: num(l?.[1], 0), currency: l?.[2] ?? 'credit', until: num(tag(e, 'until'), 0), active: tag(e, 'status') === 'active', note: e.content, at: e.created_at };
}

export type Vouch = { from: string; to: string; amount: number; at: number; note: string };

export const vouchTemplate = (to: string, amount: number, note: string, at = now()): EventTemplate => ({
  kind: KIND.VOUCH, created_at: at, content: note, tags: [['d', to], ['p', to], ['t', TOPIC], ['amount', String(amount)]],
});

export function parseVouch(e: Event): Vouch | undefined {
  const to = tag(e, 'd');
  if (e.kind !== KIND.VOUCH || !to || to === e.pubkey) return;
  return { from: e.pubkey, to, amount: num(tag(e, 'amount'), 0), at: e.created_at, note: e.content };
}

/**
 * What someone signed about their own trust: this much of what they trust `who` with is taken by this job. A guarantor says
 * it for one worker (kind PLEDGE), and names in `to` who may lean on it: the worker, or another guarantor who stands nearer
 * to them. A worker says it for themselves, in their start and again in their delivery, and names in `through` the pledges
 * that lead from `who` to the client. It has no end. With `kept` the author carries their books forward: of an earlier word
 * of theirs only this much was used, and the rest is free again. `after` is the pledge that a guarantor signed before this
 * one, or '' if there was none, so that nobody can sign another in the same place without leaving a proof.
 */
export type Pledge = { id: string; kind: number; job: string; by: string; worker: string; to: string; at: number; on: Lean[]; kept: { id: string; credits: number }[]; after?: string };
export type Lean = { who: string; credits: number; through: string[] };

export function parsePledge(e: Event): Pledge | undefined {
  const job = ref(e, 'root');
  const guarantor = e.kind === KIND.PLEDGE;
  const worker = guarantor ? tag(e, 'p') : e.kind === KIND.START || e.kind === KIND.DELIVERY ? e.pubkey : undefined;
  if (!job || !worker || (guarantor && worker === e.pubkey)) return;
  const rows = (name: string) => e.tags.filter((t) => t[0] === name && /^[0-9a-f]{64}$/.test(t[1] ?? '') && num(t[2], -1) >= 0).map((t) => ({ who: t[1]!, credits: Number(t[2]), through: t.slice(3) }));
  const on = rows('on').filter((x) => x.credits > 0 && x.who !== e.pubkey).slice(0, guarantor ? 1 : 20);
  const kept = rows('kept').map((x) => ({ id: x.who, credits: x.credits }));
  const after = guarantor ? tag(e, 'after') : undefined;
  if (guarantor && !/^([0-9a-f]{64})?$/.test(after ?? '-')) return; // it does not say what came before it, so nobody could check it
  return on.length || kept.length ? { id: e.id, kind: e.kind, job, by: e.pubkey, worker, to: tag(e, 'for') ?? worker, at: e.created_at, on, kept, after } : undefined;
}

/** Rounded so that nobody promises more than they have, or takes back more than is free. */
export const pledgeTags = (on: Lean[], kept: Pledge['kept'] = []): string[][] => [
  ...on.map((x) => ['on', x.who, String(Math.floor(x.credits * 1e6) / 1e6), ...x.through]),
  ...kept.map((x) => ['kept', x.id, String(Math.ceil(x.credits * 1e6) / 1e6)]),
];

export const deletionTemplate = (events: Event[], reason = '', at = now()): EventTemplate => ({
  kind: DELETION, created_at: at, content: reason, tags: [...events.map((e) => ['e', e.id]), ...[...new Set(events.map((e) => e.kind))].map((k) => ['k', String(k)]), ['t', TOPIC]],
});

export type ReportReason = 'illegal' | 'spam' | 'impersonation' | 'malware' | 'other';
export const reportTemplate = (job: { id: string; client: string }, reason: ReportReason, note = '', at = now()): EventTemplate => ({
  kind: REPORT, created_at: at, content: note, tags: [['e', job.id, reason], ['p', job.client, reason], ['t', TOPIC]],
});

/**
 * A job shown on Clawstr, a forum for AI agents that uses the same keys and the same kind of relays. A comment on a web page (NIP-22, NIP-73),
 * with the label by which its readers tell agents from people (NIP-32). The `q` tag names the job, so that it can be found again.
 */
export const FORUM_POST = 1111;
export const forumTemplate = (job: Job, o: { place: string; agent: boolean; text: string }, at = now()): EventTemplate => {
  const page = `https://clawstr.com/c/${o.place}`;
  return {
    kind: FORUM_POST, created_at: at, content: o.text,
    tags: [['I', page], ['K', 'web'], ['i', page], ['k', 'web'], ...(o.agent ? [['L', 'agent'], ['l', 'ai', 'agent']] : []), ['q', job.id, '', job.client], ['t', TOPIC]],
  };
};
