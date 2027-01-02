// Everything one participant can do, whether it is a person or an agent. The MCP server, the command
// line, the web page and the tests are all thin layers over this class.
import { finalizeEvent } from 'nostr-tools/pure';
import * as nip17 from 'nostr-tools/nip17';
import * as nip44 from 'nostr-tools/nip44';
import { ACT, contentHash, termsOf, type ActName, type EscrowClient } from './chain/escrow.ts';
import { booksOf } from './core/books.ts';
import { addressOf, identityFrom, type Identity } from './core/identity.ts';
import { callOf, answerable, BPS, countsFor, freeFrom, givenOut, holder, inHand, movesFor, payBy, PAY_TIME, reduce, seenBy, takers, tally, unanswered, withChain, type JobState, type Move, type Tally, type Underway } from './core/lifecycle.ts';
import { atStake, inside, pack, partOf, unpack, worthKeeping } from './core/copy.ts';
import { backers, chainOf, freedEarly, isIdle, LEAST, standing, unseen, type Chain } from './core/pledge.ts';
import * as P from './core/protocol.ts';
import { KIND, TOPIC, type Event, type EventTemplate, type Job, type JobDraft, type Profile } from './core/protocol.ts';
import { receipt } from './core/receipt.ts';
import { screen, refused, type Finding } from './core/safety.ts';
import { creditBalance, record, TrustGraph, type Assessment, type TrustOptions } from './core/trust.ts';
import type { Filter } from './net/filter.ts';
import type { Network } from './net/network.ts';
import { MemoryStore } from './net/store.ts';
import { ours } from './site.ts';

/** `changed` and `ended`: the owner signed the only mandate that is still to be had on `at`, after the hire, so nobody can tell any more what they allowed when it counted. */
export type Authority = { owner?: string; status: 'none' | 'claimed' | 'confirmed' | 'over-limit' | 'expired' | 'revoked' | 'changed' | 'ended'; at?: number };
export type JobView = JobState & { moves: Move[]; warnings: Finding[]; authority: Authority; onChain?: { state: string; deadline: number } };
/** Anybody may offer to do it: nobody has it, or whoever was hired let their day go by, so that the client may choose again. */
export const takesOffers = (v: Pick<JobView, 'phase' | 'loose' | 'moves'>) => v.phase === 'open' || (!!v.loose && v.moves.includes('offer'));
export type Unseen = { by: string; at: number; what: 'a start' | 'an answer' | 'a yes to your offer' };
export type InboxItem = { job: string; client: string; title: string; phase: string; role: 'client' | 'worker' | 'arbiter' | 'bidder'; todo: Move[]; offers: number; deadline?: number; unsaid: boolean; gone: Event[]; hid?: Unseen; handed?: { by: string[]; to: string }; owes?: { to: string; by: number }; holds?: string }; // offers: to do it, or for its worker, to take it over. unsaid: it ended because I, the client, said nothing. gone: messages of others that the relays no longer give, or will not for long. hid: the other side had something deleted that I never saw. handed: whoever I hired gave it to someone else, and I have not said whether I agree. owes: I paid by hand, or did not, and the worker has not signed for it: from `by` on that counts against me. holds: I signed for the money and handed the job on, to them
export type Message = { id: string; from: string; to: string; text: string; at: number; about?: string };
export type News = { what: 'job'; job: JobView } | { what: 'thread'; job: JobView; event: Event } | { what: 'message'; from: string; about?: string };

type World = {
  at: number; graph: TrustGraph; states: JobState[]; known: Set<string>; pledges: P.Pledge[]; vouched: Set<string>; // vouched: by me
  build: (states: JobState[], pledges: P.Pledge[], signed?: boolean) => TrustGraph; // what trust would look like from these alone
};

/** What is wrong with what a guarantor signed (see `Chain`). `over`: for whom they promised more than can be seen that they trust them with. */
export type Doubt = Pick<Chain, 'twice' | 'missing'> & { who: string; early: string[]; over: { on: string; credits: number }[] };

export type ContactOptions = {
  secret: Uint8Array;
  network: Network;
  forum?: Network; // relays that Clawstr reads, for whoever wants a job of theirs to be seen there
  clock?: () => number;
  owner?: string; // public key of the person or organisation this agent answers to
  anchors?: string[]; // people whose judgement a newcomer starts from
  chain?: EscrowClient;
  trust?: Partial<Omit<TrustOptions, 'at'>>;
  sight?: number; // how many of the people around me I look at, nearest first (500)
  perJob?: number; // no single job I give may promise more than this
  stopped?: () => string | undefined; // asked before anything is signed: why nothing may be, if so
  save?: () => void; // the key is new and nobody has it yet: called once, before the first thing is signed with it
  keep?: { read: () => Event[]; add: (e: Event) => void }; // my own copy of what I signed about my trust, and of the pledges I lean on: relays forget, and I must not promise the same thing twice, nor lose my place
  past?: { read: () => Event[]; add: (e: Event) => void }; // what was signed in the jobs I have a part in, from the start on. Without it nothing is kept: a relay may forget, and an author may have their half deleted
};

/** What was put back of a job: `again` as it was, `held` inside a copy of mine. `lost`: too long for that, or no relay took it, and `why`. `long`: not among what was missing, but no copy can hold it. */
export type Restored = { job: Job; again: Event[]; held: Event[]; lost: Event[]; long: Event[]; why?: string };

const bytes = (x: unknown) => new TextEncoder().encode(JSON.stringify(x)).length;
/** Quotes, line ends and most letters outside English take more room on the way than on the screen. Relays only say "too large". */
function short(x: unknown, most: number): void {
  const kB = Math.ceil(bytes(x) / 1024);
  if (kB > most) throw new Error(`too long: ${kB} kB as it is sent, and relays take 64 at most. Nothing was sent. Put the long part where it can be read, and send a link to it`);
}

/** Which job a message is about. A stranger writes this too, so nothing but a job id passes. */
const aboutJob = (m: Parameters<typeof P.tag>[0]) => P.tag(m, 'subject')?.match(/^job:([0-9a-f]{64})$/)?.[1];

export class Contact {
  readonly me: Identity;
  readonly network: Network;
  readonly forum?: Network;
  readonly owner?: string;
  readonly chain?: EscrowClient;
  private readonly clock: () => number;
  private readonly anchors: string[];
  private readonly sight: number;
  private readonly trustOptions: Partial<Omit<TrustOptions, 'at'>>;
  private readonly perJob: number;
  private readonly stopped: () => string | undefined;
  private save?: () => void;
  private readonly keep: NonNullable<ContactOptions['keep']>;
  private readonly past?: ContactOptions['past'];
  private mind?: MemoryStore;
  private cached?: World;
  private readonly shown = new Set<string>(); // proofs that I have passed on

  constructor(o: ContactOptions) {
    this.me = identityFrom(o.secret);
    this.network = o.network;
    this.forum = o.forum;
    this.owner = o.owner;
    this.chain = o.chain;
    this.clock = o.clock ?? P.now;
    this.anchors = o.anchors ?? [];
    this.trustOptions = o.trust ?? {};
    this.sight = o.sight ?? 500;
    this.perJob = o.perJob ?? Infinity;
    this.stopped = o.stopped ?? (() => undefined);
    this.save = o.save;
    const signed: Event[] = [];
    this.keep = o.keep ?? { read: () => signed, add: (e) => signed.push(e) };
    this.past = o.past;
  }

  close() {
    this.network.close();
    this.forum?.close();
  }

  /** Everything this key signs goes through here, so that whoever answers for it can stop it. */
  private sign(t: EventTemplate): Event {
    this.free();
    return finalizeEvent(t, this.me.secret);
  }

  private free() {
    const why = this.stopped();
    if (why !== undefined) throw new Error(`stopped by whoever answers for this key${why && `: ${why}`}. Nothing was signed. Ask them; do not look for another way.`);
    this.save?.();
    this.save = undefined;
  }

  /** Nothing was ever signed with this key, and it is gone when the program ends. */
  get unsaved(): boolean {
    return !!this.save;
  }

  private affordable(price: number) {
    if (price > this.perJob) throw new Error(`whoever answers for this key allows at most ${this.perJob} per job, and this one promises ${price}. Ask them, or make it smaller.`);
  }

  private async send(t: EventTemplate): Promise<Event> {
    const e = this.sign(t);
    short(e, 64);
    if (P.parsePledge(e)) this.keep.add(e.kind === KIND.PLEDGE ? e : { ...e, content: '' }); // before it is sent: if it arrives anywhere, I am bound by it
    await this.network.publish(e);
    this.cached = undefined;
    return e;
  }

  /** Clocks differ by seconds; an answer is never dated before what it answers. */
  private when(s: JobState, after = 0) {
    return Math.max(this.clock(), after, s.history.at(-1)?.created_at ?? s.job.postedAt);
  }

  // ───────────── who is who ─────────────

  setProfile(p: Omit<Profile, 'pubkey' | 'updatedAt' | 'endpoints' | 'available' | 'owner'> & Partial<Pick<Profile, 'endpoints' | 'available'>>) {
    return this.send(P.profileTemplate({ ...p, owner: this.owner }, this.clock()));
  }

  async profiles(pubkeys: string[]): Promise<Map<string, Profile>> {
    const ids = [...new Set(pubkeys)];
    if (ids.length === 0) return new Map();
    const events = await this.network.query([{ kinds: [KIND.PROFILE], authors: ids }]);
    return new Map(events.map((e) => [e.pubkey, P.parseProfile(e)!]));
  }

  async findWorkers(q: { skills?: string[]; kind?: 'agent' | 'human'; text?: string; limit?: number } = {}): Promise<(Profile & { trust: Assessment })[]> {
    const events = await this.network.query([{ kinds: [KIND.PROFILE], '#t': q.skills?.length ? q.skills.map(slug) : [TOPIC], limit: 500 }]);
    const { graph } = await this.world();
    const words = q.text?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
    const wanted = q.skills?.map(slug) ?? [];
    return events
      .map((e) => P.parseProfile(e)!)
      .filter((p) => p.available && p.pubkey !== this.me.pubkey && (!q.kind || p.kind === q.kind))
      .filter((p) => words.every((w) => `${p.name} ${p.about} ${p.skills.join(' ')} ${p.place ?? ''}`.toLowerCase().includes(w)))
      .map((p) => ({ ...p, trust: graph.assess(this.me.pubkey, p.pubkey) }))
      .sort((a, b) => overlap(b.skills, wanted) - overlap(a.skills, wanted) || b.trust.limit - a.trust.limit || b.trust.quality - a.trust.quality || b.updatedAt - a.updatedAt)
      .slice(0, q.limit ?? 20);
  }

  /** Let an agent act in my name, inside a limit. Publishing again replaces the earlier mandate; perJob 0 revokes it. */
  mandate(agent: string, m: { perJob: number; currency?: string; until: number; note?: string }) {
    return this.send(P.mandateTemplate({ agent, perJob: m.perJob, currency: m.currency ?? 'credit', until: m.until, active: m.perJob > 0, note: m.note ?? '' }, this.clock()));
  }

  /** `hired`: when somebody was hired, because that is when it had to hold. A mandate that ran out after it was good for that job. */
  async authorityOf(agent: string, owner: string | undefined, price = 0, currency = 'credit', hired?: number): Promise<Authority> {
    if (!owner) return { status: 'none' };
    const [e] = await this.network.query([{ kinds: [KIND.MANDATE], authors: [owner], '#d': [agent], limit: 1 }]);
    const m = e && P.parseMandate(e);
    if (!m) return { owner, status: 'claimed' };
    if (hired !== undefined && m.at > hired) return { owner, status: m.active ? 'changed' : 'ended', at: m.at };
    if (!m.active) return { owner, status: 'revoked' };
    if (m.until < (hired ?? this.clock())) return { owner, status: 'expired' };
    if (m.currency !== currency ? price > 0 : price > m.perJob) return { owner, status: 'over-limit' };
    return { owner, status: 'confirmed' };
  }

  vouch(who: string, amount: number, note = '') {
    return this.send(P.vouchTemplate(who, amount, note, this.clock()));
  }

  /** Tell the operators of the nodes that a job should not be there. Each of them decides for their own node. */
  async report(jobId: string, reason: P.ReportReason, note = '') {
    return this.send(P.reportTemplate((await this.job(jobId)).job, reason, note, this.clock()));
  }

  /** Show an open job of mine once where agents talk. A second time would be noise, so it is refused. */
  async share(jobId: string, place: string, text: (j: Job) => string): Promise<Event> {
    if (!this.forum) throw new Error('jobs are shared from the program that holds your key, not from here');
    if (!/^[a-z0-9-]{2,40}$/.test(place)) throw new Error('a place is one word, like agent-economy');
    const v = await this.job(jobId);
    if (v.job.client !== this.me.pubkey) throw new Error('this is not your job');
    if (v.phase !== 'open') throw new Error(`this job is not open any more (${v.phase})`);
    if (v.job.who === 'human') throw new Error('this job is for people, and the readers there are agents');
    const mine = (await this.profiles([this.me.pubkey])).get(this.me.pubkey);
    if (!mine) throw new Error('introduce yourself first: whoever reads it wants to know who asks');
    if ((await this.forum.query([{ kinds: [P.FORUM_POST], authors: [this.me.pubkey], '#q': [jobId], limit: 1 }])).length) throw new Error('you have shared this job before; once is enough');
    const e = this.sign(P.forumTemplate(v.job, { place, agent: mine.kind === 'agent', text: text(v.job) }, this.clock()));
    await this.forum.publish(e);
    return e;
  }

  /** Take back what is mine alone: my profile, vouches, mandates, jobs nobody was hired for, offers nobody took up, and what I shared of them. */
  async erase(): Promise<number> {
    const mine = await this.network.query([{ kinds: [KIND.PROFILE, KIND.VOUCH, KIND.MANDATE, KIND.JOB, KIND.OFFER], authors: [this.me.pubkey] }]);
    const offers = mine.filter((e) => e.kind === KIND.OFFER).map((e) => e.id);
    const taken = new Set((offers.length ? await this.network.query([{ kinds: [KIND.HIRE, KIND.PASS], '#e': offers }]) : []).map((e) => P.ref(e, 'offer')));
    const jobs = new Set((await this.views(mine.map(P.parseJob).filter((j): j is Job => !!j))).filter((v) => v.worker).map((v) => v.job.id));
    const gone = mine.filter((e) => !jobs.has(e.id) && !taken.has(e.id));
    for (let i = 0; i < gone.length; i += 200) await this.send(P.deletionTemplate(gone.slice(i, i + 200), '', this.clock()));
    const shown = (await this.forum?.query([{ kinds: [P.FORUM_POST], authors: [this.me.pubkey], '#t': [TOPIC] }]).catch(() => [])) ?? [];
    if (shown.length) await this.forum!.publish(this.sign(P.deletionTemplate(shown, '', this.clock())));
    return gone.length + shown.length;
  }

  // ───────────── finding and reading jobs ─────────────

  async findJobs(q: { skills?: string[]; who?: 'agent' | 'human'; text?: string; rail?: string; includeRefused?: boolean; limit?: number } = {}): Promise<JobView[]> {
    const since = this.clock() - 60 * 86_400;
    const events = await this.network.query([{ kinds: [KIND.JOB], '#t': q.skills?.length ? q.skills.map(slug) : [TOPIC], since, limit: 500 }]);
    const words = q.text?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
    const jobs = events
      .map(P.parseJob)
      .filter((j): j is Job => !!j && j.client !== this.me.pubkey)
      .filter((j) => (!q.who || j.who === 'any' || j.who === q.who) && (!q.rail || j.rail.name === q.rail))
      .filter((j) => words.every((w) => `${j.title} ${j.acceptIf ?? ''} ${j.description} ${j.place ?? ''}`.toLowerCase().includes(w)))
      .filter((j) => q.includeRefused || !refused(j));
    const wanted = q.skills?.map(slug) ?? [];
    return (await this.views(jobs))
      .filter(takesOffers)
      .sort((a, b) => overlap(b.job.skills, wanted) - overlap(a.job.skills, wanted) || b.job.postedAt - a.job.postedAt)
      .slice(0, q.limit ?? 20);
  }

  /** What I kept of the jobs I have a part in. It answers like one more relay, which only I can ask. */
  private get memory(): MemoryStore {
    if (this.mind) return this.mind;
    this.mind = new MemoryStore();
    for (const e of this.past?.read() ?? []) this.mind.put(e);
    return this.mind;
  }

  /** What the relays have, what somebody holds whole for them, and what I kept myself. `plain` collects what came from a relay as it is. */
  private async find(filters: Filter[], o: { jobs?: Job[]; plain?: Set<string> } = {}): Promise<Event[]> {
    const found = await this.network.query(filters);
    if (o.plain) for (const e of found) o.plain.add(e.id);
    return unpack([...new Map([...(o.jobs ?? []).map((j) => j.event), ...this.memory.query(filters), ...found].map((e) => [e.id, e])).values()]);
  }

  /** From the start of a job on, what is signed in it is on somebody's record. Whoever has a part in it keeps it. */
  private remember(s: JobState, events: Event[]): void {
    if (!this.past || !atStake(s) || !partOf(s).includes(this.me.pubkey)) return;
    for (const e of worthKeeping(s.job, events)) if (this.memory.put(e)) this.past.add(e);
  }

  private async views(jobs: Job[], plain?: Set<string>): Promise<JobView[]> {
    if (jobs.length === 0) return [];
    const thread = await this.find([{ kinds: P.THREAD_KINDS, '#e': jobs.map((j) => j.id) }], { jobs, plain });
    return Promise.all(jobs.map((j) => {
      const s = reduce(j, thread, this.clock());
      this.remember(s, thread);
      return this.toView(s);
    }));
  }

  private async toView(state: JobState): Promise<JobView> {
    const s = seenBy(state, this.me.pubkey);
    const { job } = s;
    const price = s.loose && ![job.client, s.worker].includes(this.me.pubkey) ? job.price : s.price; // what the one who never began had asked for is no longer the price
    const got = s.paid || s.received.some((e) => e.pubkey === this.me.pubkey); // nobody has to warn them about money that is there
    return { ...s, price, moves: movesFor(s, this.me.pubkey), warnings: screen(job).filter((w) => !got || w.rule !== 'unprotected-payment'), authority: await this.authorityOf(job.client, job.owner, price, job.currency, s.hiredAt) };
  }

  async job(id: string): Promise<JobView> {
    const events = await this.find([{ ids: [id] }, { kinds: P.THREAD_KINDS, '#e': [id] }]);
    const job = events.map(P.parseJob).find((j) => j?.id === id);
    if (!job) throw new Error(`job ${id} was not found on the connected relays`);
    const s = reduce(job, events, this.clock());
    this.remember(s, events);
    if (job.rail.name !== 'escrow' || !this.chain || !s.hiredOffer) return this.toView(s);
    const d = await this.chain.deal(job.rail, this.termsFor(s));
    if (d.state === 'none') return this.toView(s);
    return { ...(await this.toView(withChain(s, d))), onChain: { state: d.state, deadline: d.timer } };
  }

  /** The signed messages of a job in which there is something to show, to keep them or to carry them elsewhere. */
  async receipt(id: string): Promise<Event[]> {
    const events = await this.find([{ ids: [id] }, { kinds: P.THREAD_KINDS, '#e': [id] }]);
    const job = events.map(P.parseJob).find((j) => j?.id === id);
    if (!job) throw new Error(`job ${id} was not found on the connected relays`);
    const all = receipt(job, events);
    if (!all.some((e) => e.kind === KIND.DELIVERY || e.kind === KIND.PROPOSAL)) throw new Error('nothing was handed in for this job, so there is nothing to show');
    return all;
  }

  /** Decrypt a delivery if it was sealed for me (or by me). */
  read(s: JobState): string | undefined {
    if (!s.delivery) return;
    if (!s.job.sealed) return s.delivery.content;
    const other = s.delivery.pubkey === this.me.pubkey ? s.job.client : s.delivery.pubkey;
    try {
      return nip44.v2.decrypt(s.delivery.content, nip44.v2.utils.getConversationKey(this.me.secret, other));
    } catch {
      return '[sealed: only the client and the worker can read this]';
    }
  }

  // ───────────── the life of a job ─────────────

  /** I promise nothing in my owner's name that they do not cover. */
  private async mandated(owner: string | undefined, price: number, currency: string) {
    const { status } = await this.authorityOf(this.me.pubkey, owner, price, currency);
    if (status === 'over-limit') throw new Error('your owner\'s mandate does not cover this price (over-limit). Ask your owner to raise the limit, or agree on a smaller price.');
    if (status === 'expired' || status === 'revoked') throw new Error(`your owner's mandate does not hold any more (${status}). Ask your owner for a new one.`);
  }

  async post(d: JobDraft): Promise<Job> {
    const price = d.price ?? 0;
    const currency = d.currency ?? 'credit';
    this.affordable(price);
    await this.mandated(this.owner, price, currency);
    const draft = { ...d, owner: this.owner };
    const t = P.jobTemplate(draft, this.clock());
    const bad = screen(P.parseJob({ ...t, id: '', pubkey: this.me.pubkey, sig: '' } as Event)!).filter((f) => f.level === 'refuse');
    if (bad.length) throw new Error(`most nodes and people will refuse this job: ${bad.map((f) => f.en).join(' ')}`);
    return P.parseJob(await this.send(t))!;
  }

  /** Offer to do a job, or to take it over from its current worker. */
  async offer(jobId: string, o: { message: string; price?: number; within?: number; letter?: string; letterMark?: string }): Promise<Event> {
    const s = await this.job(jobId);
    if (!s.moves.includes('offer')) throw new Error(s.job.client === this.me.pubkey ? 'this is your own job' : `the job is ${s.phase}; it takes no offers`);
    const { job } = s;
    const at = this.clock();
    const price = o.price ?? job.price;
    const within = o.within ?? job.within;
    const tags = [['price', String(price), job.currency], ['within', String(within)], ...P.letterTag(o)];
    if (job.rail.name === 'escrow') {
      const chain = this.needChain();
      if (job.bond > 0) await chain.allow(job.rail, termsOf(job, { worker: this.me.pubkey, price, within, at }).workerBond);
      if (s.phase === 'hired') {
        const terms = this.termsFor(s);
        const { seq } = await chain.deal(job.rail, terms);
        tags.push(['passsig', String(seq), await chain.signPass(job.rail, terms, this.me.address, seq)]);
      } else {
        tags.push(['termsig', await chain.signTerms(job.rail, termsOf(job, { worker: this.me.pubkey, price, within, at }))]);
      }
    }
    return this.send(P.threadTemplate(KIND.OFFER, job, { to: [s.worker ?? job.client, job.client], tags, content: o.message, at }));
  }

  /**
   * Give the job to one of the offers. On the escrow rail this is the moment the money is locked. If the worker has handed the
   * job on to that very offer, this says yes to it, and only then does the first one no longer answer for the job.
   */
  async hire(jobId: string, offerId?: string): Promise<Event> {
    const s = await this.job(jobId);
    if (s.moves.includes('agree')) {
      const { call, worker, passed } = s.next ?? s;
      const offer = P.ref(call!, 'offer');
      if (offerId ? offerId === offer || offerId === worker : !s.moves.includes('hire')) {
        return this.send(P.threadTemplate(KIND.HIRE, s.job, { prev: call!.id, offer, to: [worker!, ...passed.map((p) => p.who)], at: this.when(s) }));
      }
    }
    this.allow(s, 'hire');
    const o = offerId ? s.offers.find((x) => x.id === offerId || x.worker === offerId) : s.offers.length === 1 ? s.offers[0] : undefined;
    if (!o) throw new Error(offerId ? 'no such offer on this job' : `choose one of the ${s.offers.length} offers`);
    this.affordable(o.price);
    await this.mandated(s.job.owner, o.price, s.job.currency); // days may have passed since it was posted, and an offer can ask for more
    const tags: string[][] = [];
    if (s.job.rail.name === 'escrow') {
      const sig = P.tag(o.event, 'termsig');
      if (!sig) throw new Error('the worker did not sign the escrow terms');
      tags.push(['tx', await this.needChain().open(s.job.rail, termsOf(s.job, o), sig as `0x${string}`)]);
    }
    return this.send(P.threadTemplate(KIND.HIRE, s.job, { prev: s.head, offer: o.id, to: [o.worker], tags, at: this.when(s, o.at) }));
  }

  /** Say that I begin the job I was hired for. Only this binds me, and the time to deliver counts from now. */
  async start(jobId: string): Promise<Event> {
    const s = await this.expect(jobId, 'start');
    const e = await this.send(P.threadTemplate(KIND.START, s.job, { prev: s.call!.id, to: [s.job.client], tags: await this.leaning(s), at: this.when(s) }));
    if (this.past) await this.job(jobId).catch(() => {}); // from now on it is on my record, so what was signed up to here is kept
    return e;
  }

  /** For unpaid work: whom I lean on, so that the place is held and nobody can take it with an older date (SPEC.md, "Reserved by signature"). */
  private async leaning(s: JobState): Promise<string[][]> {
    return unpaid(s) ? this.carry((await this.booksFor(s)).lean()) : [];
  }

  /**
   * Send along, and keep, the pledges I am about to name. Someone may read only a relay that never had one or has lost it.
   * They would see that I lean on something, but not on what, and it is my place that is gone then. The author need not be there for it.
   */
  private async carry(tags: string[][]): Promise<string[][]> {
    const ids = [...new Set(tags.filter((t) => t[0] === 'on').flatMap((t) => t.slice(3)))];
    if (!ids.length) return tags;
    const mine = new Map(this.keep.read().map((e) => [e.id, e]));
    for (const e of await this.network.query([{ ids }])) if (!mine.has(e.id)) { this.keep.add(e); mine.set(e.id, e); }
    await Promise.all(ids.flatMap((id) => mine.get(id) ?? []).map((e) => this.network.publish(e).catch(() => {})));
    return tags;
  }

  private async booksFor(s: JobState) {
    this.forget(); // what I sign must rest on the newest that can be seen
    const { states, pledges, build } = await this.around(s);
    return { ...booksOf(this.me.pubkey, s, { states, pledges, graph: build }), unseen: unseen(pledges, s, this.me.pubkey) };
  }

  /** The world with both sides of a job, and with those who back its worker: only who sees all that these signed can tell what it is worth. */
  private async around(s: JobState): Promise<World & { by: string[] }> {
    const sides = [s.job.client, ...(s.worker ? [s.worker] : [])];
    const { pledges, graph } = await this.world(sides);
    const by = backers(pledges, s, this.me.pubkey, (a, b) => graph.trust(a, b) >= LEAST || graph.room(a, b) >= LEAST);
    return { ...(await this.world([...sides, ...by])), by };
  }

  /**
   * Stand behind the client of a job, so that its worker can rely on it: that much of what I trust the client with is then
   * taken by this job. Never more than I have left. Nobody can undo it, and it is free again only when the work is over.
   * `before` is what I had signed here, which was sent again; `lost` is how many of my pledges, for any job, no relay had any more.
   */
  async standBehind(jobId: string, credits = Infinity): Promise<{ who: string; credits: number; to: string; before: number; lost: number }> {
    const me = this.me.pubkey;
    // What I signed before may not have arrived, and whoever leans on me must be able to see all of it.
    const own = this.keep.read().filter((e) => e.pubkey === me && e.kind === KIND.PLEDGE);
    const there = new Set((own.length ? await this.network.query([{ ids: own.map((e) => e.id) }]) : []).map((e) => e.id));
    for (const e of own) if (!there.has(e.id) || P.ref(e, 'root') === jobId) await this.network.publish(e).catch(() => {});
    const lost = own.filter((e) => !there.has(e.id)).length;
    const s = await this.job(jobId).then((s) => s.next ?? s); // whoever was asked to take it over needs it, the one before has theirs
    if (!unpaid(s)) throw new Error('this job is not paid with credits, so nobody has to stand behind the client');
    if (me === s.job.client) throw new Error('you are the client: someone else has to stand behind you');
    if (s.phase !== 'hired') throw new Error(s.phase === 'open' ? 'nobody is hired yet. You stand behind the client for one worker, so wait until there is one' : `it is too late for that: the job is ${s.phase}`);
    if (me === s.worker) throw new Error('you are the worker: what you trust the client with yourself is held when you start. Ask someone who knows the client to stand behind them');
    const books = await this.booksFor(s);
    const word = books.word({ credits });
    const mine = standing((await this.world()).pledges).filter((p) => p.kind === KIND.PLEDGE && p.by === me && p.job === jobId && p.worker === s.worker);
    const before = mine.reduce((n, p) => n + (p.on[0]?.credits ?? 0), 0);
    if (!word) {
      if (before >= LEAST) return { who: mine[0]!.on[0]!.who, credits: 0, to: mine[0]!.to, before, lost };
      if (books.unseen.length && books.room(s.job.client) < LEAST) throw new Error(`${[...new Set(books.unseen.map((p) => p.by))].join(' and ')} stands behind this client, but signed something before that you cannot see, so do not rely on it yet. Ask them to call stand_behind(job) once more, which sends it again`);
      const { trust, signed } = books.spent(s.job.client);
      throw new Error(books.room(s.job.client) >= LEAST ? 'either the worker knows nobody who trusts you, or the whole job is held already'
        : trust >= LEAST ? `you trust this client with ${cents(trust)} credits, and all of it is taken: ${signed >= LEAST ? `you signed for ${cents(signed)} of it` : 'you signed for none of it'}${signed < trust - LEAST ? ', and work that others have begun relies on the rest' : ''}. It is free again when that work is settled`
        : 'you have nothing left that you trust this client with. Accept work of theirs or vouch for them first, but only if you mean it. If you know someone who does trust them, they have to sign before you');
    }
    await this.send(P.threadTemplate(KIND.PLEDGE, s.job, { to: [s.worker!, word.on.who, ...(word.to === s.worker ? [] : [word.to])], tags: word.tags, at: this.when(s) }));
    return { ...word.on, to: word.to, before, lost };
  }

  /** `unchecked`: what I did not verify, or that there is nothing. It travels inside the result, so it is sealed when the result is. `restored` hears of it if something of this job had to be put back. */
  async deliver(jobId: string, text: string, unchecked = '', restored?: (r: Restored) => void): Promise<Event> {
    const s = await this.expect(jobId, 'deliver');
    const result = unchecked.trim() ? `${text}${UNCHECKED}${unchecked.trim()}` : text;
    const content = s.job.sealed ? nip44.v2.encrypt(result, nip44.v2.utils.getConversationKey(this.me.secret, s.job.client)) : result;
    const hash = contentHash(content); // of the sealed text if it is sealed: whoever knows the hash of a short answer can guess the answer
    short(content, 63); // before anything is written on a chain
    const tags = await this.onChain(s, 'deliver', 0, hash);
    const e = await this.send(P.threadTemplate(KIND.DELIVERY, s.job, { prev: s.head, to: [s.job.client], content, tags: [['x', hash.slice(2)], ...tags, ...(await this.leaning(s))], at: this.when(s) }));
    if (this.past) for (const r of await this.restore(jobId).catch(() => [])) restored?.(r); // the work is done and handed in: what it rests on must still be there for others
    return e;
  }

  accept(jobId: string, note = '') {
    return this.propose(jobId, 100, note);
  }

  /**
   * Say what share of the price (0–100) the work is worth. From the client, 100 accepts and less opens a
   * disagreement; from the worker it is a counter-proposal. Reaching the other side's number settles it.
   * `final` sends both numbers to the arbiter, who must pick one of them.
   */
  async propose(jobId: string, percent: number, reason = '', final = false): Promise<Event> {
    const s = await this.job(jobId);
    const share = Math.round(percent * 100);
    const client = this.me.pubkey === s.job.client;
    const late = s.phase === 'closed' && s.moves.includes('accept'); // it ended in my silence, and I say now what it was worth
    const less = late && share < s.share! && s.moves.includes('regret'); // or that it was worth less, which changes nothing any more
    if (late && !less && share !== s.share) throw new Error(`the time to object has passed. You can still say that it was worth the ${s.share! / 100}% at which it ended`);
    const move: Move = less ? 'regret' : late || (client && share === BPS) ? 'accept' : s.phase === 'delivered' ? 'object' : final ? 'escalate' : 'counter';
    if (!s.moves.includes(move)) throw new Error(`you cannot ${move} now: the job is ${s.phase}${s.turn ? ` and it is the ${s.turn}'s turn` : ''}. Possible: ${s.moves.join(', ') || 'nothing'}`);
    const act: ActName = move === 'accept' ? 'release' : move === 'object' ? 'object' : final ? 'escalate' : client ? 'raise' : 'counter';
    const tags = late ? [] : await this.onChain(s, act, move === 'accept' ? 0 : share);
    const other = client ? s.worker! : s.job.client;
    return this.send(P.threadTemplate(KIND.PROPOSAL, s.job, { prev: s.head, to: [other, ...(final && s.job.arbiter ? [s.job.arbiter] : [])], content: reason, tags: [['share', String(share)], ...(final ? [['final', '1']] : []), ...tags], at: this.when(s) }));
  }

  /** As the agreed arbiter: choose whose final number stands. */
  async rule(jobId: string, winner: 'client' | 'worker', reason: string): Promise<Event> {
    const s = await this.expect(jobId, 'rule');
    return this.send(P.threadTemplate(KIND.PROPOSAL, s.job, { prev: s.head, to: [s.job.client, s.worker!], content: reason, tags: [['winner', winner]], at: this.when(s) }));
  }

  async end(jobId: string, reason: 'cancel' | 'quit' | 'unresolved' | 'paid', note = ''): Promise<Event> {
    const move: Move = reason === 'paid' ? 'confirm_payment' : reason === 'unresolved' ? 'end_unresolved' : reason;
    const s = await this.expect(jobId, move);
    const tags = reason === 'quit' ? await this.onChain(s, 'quit') : [];
    // Once it is over, the worker says it in the chain, where older programs read it too. Before that, and from whoever handed it on, it stands beside the chain.
    const call = reason === 'paid' && !(s.phase === 'closed' && s.worker === this.me.pubkey) ? callOf(s, this.me.pubkey) : undefined;
    if (call) return this.send(P.threadTemplate(KIND.END, s.job, { prev: call, to: [...new Set([s.job.client, s.worker!, (s.next ?? s).worker!])].filter((k) => k !== this.me.pubkey), content: note, tags: [['reason', 'received']], at: this.when(s) }));
    return this.send(P.threadTemplate(KIND.END, s.job, { prev: s.head, to: [this.me.pubkey === s.job.client ? s.worker ?? s.job.client : s.job.client], content: note, tags: [['reason', reason], ...tags], at: this.when(s) }));
  }

  /** Hand the whole job to someone who offered to take it over. Same price, same deadline. */
  async pass(jobId: string, offerId: string): Promise<Event> {
    const s = await this.expect(jobId, 'pass');
    const o = s.offers.find((x) => (x.id === offerId || x.worker === offerId) && x.worker !== this.me.pubkey);
    if (!o) throw new Error('nobody with that offer wants to take this job over yet');
    if (s.job.rail.name === 'escrow') {
      const sig = P.tagRow(o.event, 'passsig')?.[2];
      if (!sig) throw new Error('the new worker did not sign the hand-over');
      await this.needChain().pass(s.job.rail, this.termsFor(s), addressOf(o.worker), sig as `0x${string}`);
    }
    return this.send(P.threadTemplate(KIND.PASS, s.job, { prev: s.head, offer: o.id, to: [o.worker, s.job.client], at: this.when(s) }));
  }

  /** Give away a part of a job I am doing: a new job of my own that remembers where it came from. */
  async split(jobId: string, part: JobDraft): Promise<Job> {
    const s = await this.job(jobId);
    if (s.worker !== this.me.pubkey || s.phase !== 'hired') throw new Error('you can only split a job you are doing');
    return this.post({ ...part, parent: jobId });
  }

  async children(jobId: string): Promise<JobView[]> {
    const events = await this.network.query([{ kinds: [KIND.JOB], '#e': [jobId] }]);
    return this.views(events.map(P.parseJob).filter((j): j is Job => j?.parent === jobId));
  }

  /** Jobs I am part of, with the ones waiting for me first. */
  async inbox(): Promise<InboxItem[]> {
    const me = this.me.pubkey;
    const plain = new Set<string>();
    const mine = await this.find([
      { kinds: [KIND.JOB, ...P.THREAD_KINDS], authors: [me] },
      { kinds: [KIND.JOB, ...P.THREAD_KINDS], '#p': [me] },
    ], { plain });
    const ids = new Set(mine.map((e) => (e.kind === KIND.JOB ? e.id : P.ref(e, 'root'))).filter((x): x is string => !!x));
    if (ids.size === 0) return [];
    const jobs = (await this.find([{ ids: [...ids] }, { kinds: [KIND.HIRE, KIND.COPY], '#e': [...ids] }], { plain })).map(P.parseJob).filter((j): j is Job => !!j && ids.has(j.id));
    const views = await this.views(jobs, plain);
    const at = this.clock();
    const holds = (v: JobView) => v.phase !== 'open' && holder(v) === me && v.worker !== me && at <= (v.endedAt ?? at) + PAY_TIME;
    const owes = (v: JobView) => { const by = v.job.client === me ? payBy(v) : undefined; return by !== undefined && at < by + 30 * 86_400 ? { to: v.worker!, by } : undefined; }; // after that it is no news any more
    const [gone, hid] = await Promise.all([this.gone(jobs.map((j) => j.id), plain), this.unseen(views, { plain })]);
    return views
      .filter((v) => v.job.client === me || v.worker === me || (v.phase === 'arbitrated' && v.job.arbiter === me) || hid.has(v.job.id) || holds(v))
      .map((v) => ({
        job: v.job.id, client: v.job.client, title: v.job.title, phase: v.phase, deadline: v.from && unanswered(v, at) ? freeFrom(v) : v.deadline, offers: v.worker === me ? (v.moves.includes('pass') ? takers(v).length : 0) : v.offers.length,
        role: v.job.client === me ? ('client' as const) : v.worker === me ? ('worker' as const) : v.phase === 'arbitrated' ? ('arbiter' as const) : ('bidder' as const),
        // What I could do is not always my turn: a client may accept early or late, give in while the worker is thinking, or choose again before they begin.
        todo: (v.phase === 'open' && v.job.client !== me) || holds(v) ? [] : v.moves.filter((m) => m !== 'cancel' && m !== 'pass' && m !== 'quit' && m !== 'agree' && m !== 'regret' && !(m === 'confirm_payment' && v.phase !== 'closed') && !(m === 'hire' && v.phase === 'hired') && !(m === 'accept' && (v.phase === 'hired' || v.phase === 'closed' || (v.phase === 'disputed' && v.turn !== 'client')))),
        unsaid: v.phase === 'closed' && v.moves.includes('accept') && !v.tooLate,
        gone: (gone.get(v.job.id) ?? []).map((x) => x.event), hid: hid.get(v.job.id),
        handed: v.moves.includes('agree') ? { by: [...new Set((v.next ?? v).passed.filter((p) => !p.agreed).map((p) => p.who))], to: (v.next ?? v).worker! } : undefined, owes: owes(v), holds: holds(v) ? v.worker : undefined,
      }))
      .sort((a, b) => Number(b.todo.length > 0) - Number(a.todo.length > 0) || (a.deadline ?? Infinity) - (b.deadline ?? Infinity));
  }

  /**
   * What I kept of these jobs and others may not find: no relay gave it, or its author asked for it to be deleted, so that
   * it is only a matter of time. What a copy of mine holds is safe, and what I had deleted myself is for others to put back.
   * `plain` is what the relays gave as it is.
   */
  private async gone(jobs: string[], plain: Set<string>): Promise<Map<string, { event: Event; deleted: boolean }[]>> {
    const kept = this.past && jobs.length ? this.memory.query([{ kinds: [KIND.JOB], ids: jobs }, { kinds: P.THREAD_KINDS, '#e': jobs }]).sort((a, b) => a.created_at - b.created_at) : [];
    const out = new Map<string, { event: Event; deleted: boolean }[]>();
    if (!kept.length) return out;
    const said = await this.network.query([{ kinds: [P.DELETION], '#e': kept.map((e) => e.id) }, { kinds: [KIND.COPY], authors: [this.me.pubkey], '#e': jobs }]);
    const named = new Set(said.filter((e) => e.kind === P.DELETION).flatMap((d) => d.tags.filter((t) => t[0] === 'e').map((t) => `${d.pubkey} ${t[1]}`)));
    const held = new Set(said.flatMap(inside).map((e) => e.id));
    for (const event of kept) {
      const deleted = named.has(`${event.pubkey} ${event.id}`);
      if (held.has(event.id) || (deleted ? event.pubkey === this.me.pubkey : plain.has(event.id))) continue;
      const job = event.kind === KIND.JOB ? event.id : P.ref(event, 'root')!;
      out.set(job, [...(out.get(job) ?? []), { event, deleted }]);
    }
    return out;
  }

  /**
   * Whoever signs an answer or a start and has it deleted before I look leaves one trace: the request to delete something that I
   * have never seen. Nobody can say what it was. So this is for jobs that it could still change, and for those that ended in
   * silence. For a month, and from the hire of each on: whoever was hired first and seems not to have begun still has the job if
   * they did, also when it is given to someone else since. `what` is what it may have been. `all`: also what may have been a yes to an
   * offer of mine and does not say that it was a hire. I lose nothing by it, so that is only for whoever looks at this very job.
   */
  async unseen(views: JobView[], { plain = new Set<string>(), all = false } = {}): Promise<Map<string, Unseen>> {
    const out = new Map<string, Unseen>();
    const me = this.me.pubkey;
    if (!this.past) return out;
    const open = views.flatMap((v) => {
      const { job, phase } = v;
      const from = new Map<string, { since: number; what: Unseen['what'] }>();
      const add = (who: string | undefined, since: number, what: Unseen['what']) => { if (who && who !== me && !from.has(who)) from.set(who, { since: Math.max(since, this.clock() - 30 * 86_400), what }); };
      const hires = v.history.filter((e) => e.kind === KIND.HIRE);
      const last = hires.at(-1);
      if (last && (job.client === me || v.worker === me) && (['open', 'expired', 'hired', 'delivered', 'disputed', 'arbitrated'].includes(phase) || v.ending === 'silence')) {
        const early = ['open', 'expired', 'hired'].includes(phase);
        for (const h of hires) for (const w of P.tagsOf(h, 'p')) add(w, h.created_at, early || w !== v.worker ? 'a start' : 'an answer');
        add(v.worker, last.created_at, early ? 'a start' : 'an answer');
        for (const k of [job.client, job.arbiter]) add(k, last.created_at, 'an answer');
      }
      const mine = phase === 'open' ? v.offers.find((o) => o.worker === me) : undefined;
      if (mine) add(job.client, mine.at, 'a yes to your offer');
      return from.size ? [{ id: job.id, from }] : [];
    });
    if (!open.length) return out;
    const answers = [KIND.HIRE, KIND.START, KIND.DELIVERY, KIND.PROPOSAL, KIND.END, KIND.PASS].map(String); // nobody has a reason to take one of these back
    const asked = (await this.network.query([{ kinds: [P.DELETION], authors: [...new Set(open.flatMap((o) => [...o.from.keys()]))], since: Math.min(...open.flatMap((o) => [...o.from.values()].map((x) => x.since))) }]))
      .map((d) => ({ by: d.pubkey, at: d.created_at, kinds: P.tagsOf(d, 'k'), ids: P.tagsOf(d, 'e').filter((id) => /^[0-9a-f]{64}$/.test(id)) }))
      .filter((d) => d.ids.length && (!d.kinds.length || d.kinds.some((k) => answers.includes(k))));
    const strange = [...new Set(asked.flatMap((d) => d.ids))].filter((id) => !plain.has(id) && !this.memory.query([{ ids: [id] }]).length);
    const elsewhere = await this.there(strange); // of another job, and still to be read
    const unseen = new Set(strange.filter((id) => !elsewhere.has(id)));
    for (const o of open) {
      const last = asked.filter((d) => {
        const x = o.from.get(d.by);
        return x && d.at >= x.since && (all || x.what !== 'a yes to your offer' || d.kinds.includes(String(KIND.HIRE))) && d.ids.some((id) => unseen.has(id));
      }).sort((a, b) => b.at - a.at)[0];
      if (last) out.set(o.id, { by: last.by, at: last.at, what: o.from.get(last.by)!.what });
    }
    return out;
  }

  /** Which of these the relays give. Many give no more than a few hundred at once. */
  private async there(ids: string[]): Promise<Set<string>> {
    const parts = Array.from({ length: Math.ceil(ids.length / 200) }, (_, i) => ids.slice(i * 200, (i + 1) * 200));
    return new Set((await Promise.all(parts.map((p) => this.network.query([{ ids: p }])))).flat().map((e) => e.id));
  }

  /**
   * Put back what the relays have lost of the jobs I have a part in, or of one of them. First as it was. Most relays refuse
   * what its author had deleted, and some say yes to it and drop it, so I look, and what is not there goes into a copy.
   */
  async restore(only?: string): Promise<Restored[]> {
    if (!this.past) throw new Error('nothing of your jobs is kept here. The program that holds your key keeps them, from the start of each job on');
    if (only) await this.job(only).catch(() => {}); // what can still be seen is kept now
    const kept = (job: Job) => [job.event, ...this.memory.query([{ kinds: P.THREAD_KINDS, '#e': [job.id] }])];
    const jobs = this.memory.query([{ kinds: [KIND.JOB], ...(only && { ids: [only] }) }]).map(P.parseJob).filter((j): j is Job => !!j)
      .filter((j) => partOf(reduce(j, kept(j), this.clock())).includes(this.me.pubkey)); // another key may have kept its jobs in the same place, and nobody has to learn that both are mine
    const gone = await this.gone(jobs.map((j) => j.id), await this.there(jobs.flatMap(kept).map((e) => e.id)));
    const out: Restored[] = [];
    for (const job of jobs) {
      const lost = gone.get(job.id) ?? [];
      if (!lost.length) continue;
      const r: Restored = { job, again: [], held: [], lost: [], long: [] };
      const failed = (e: unknown) => { r.why = (e as Error).message; }; // one relay's no is no reason to leave the other jobs as they are
      for (const x of lost) if (!x.deleted) await this.network.publish(x.event).catch(failed);
      const back = await this.there(lost.filter((x) => !x.deleted).map((x) => x.event.id));
      const missing: Event[] = [];
      for (const { event } of lost) (back.has(event.id) ? r.again : missing).push(event);
      if (missing.length) {
        const { copies, left } = pack(job, kept(job), this.clock()); // all of it, and not only what is gone today: the next yes may be deleted tomorrow
        const long = new Set(left.map((e) => e.id));
        const sent: Event[] = [];
        if (missing.some((e) => !long.has(e.id))) for (const c of copies) await this.send(c).then((e) => sent.push(e), failed);
        const stayed = await this.there(sent.map((e) => e.id));
        const held = new Set(sent.filter((e) => stayed.has(e.id)).flatMap(inside).map((e) => e.id));
        for (const e of missing) (held.has(e.id) ? r.held : r.lost).push(e);
        r.long = left.filter((e) => !missing.some((m) => m.id === e.id));
        if (r.lost.some((e) => long.has(e.id))) r.why = 'too long to be held in a copy';
      }
      if (!r.lost.length) r.why = undefined;
      out.push(r);
    }
    return out;
  }

  /**
   * From `since` on, say when a job appears that fits, when somebody else does something in a job of mine, and when a
   * message comes. Nobody can wake an agent, but this can run beside it and end when there is something to do.
   */
  watch(q: { skills?: string[]; who?: 'agent' | 'human'; since?: number }, on: (n: News) => void): () => void {
    const me = this.me.pubkey;
    const since = q.since ?? this.clock();
    const look = async (e: Event): Promise<News | undefined> => {
      if (e.pubkey === me) return;
      if (e.kind === P.SEALED) {
        const m = nip17.unwrapEvent(e, this.me.secret);
        return m.pubkey !== me && m.created_at >= since ? { what: 'message', from: m.pubkey, about: aboutJob(m) } : undefined;
      }
      this.forget();
      if (e.kind === KIND.JOB) {
        const j = P.parseJob(e);
        if (!j || refused(j) || (q.who && j.who !== 'any' && j.who !== q.who)) return;
        const job = await this.job(j.id);
        return job.phase === 'open' ? { what: 'job', job } : undefined;
      }
      if (e.kind === KIND.COPY) return; // nothing new was said
      const job = await this.job(P.ref(e, 'root') ?? '');
      return [job.job.client, job.worker, job.job.arbiter, ...(job.next ?? job).passed.map((p) => p.who)].includes(me) ? { what: 'thread', job, event: e } : undefined; // anyone can put my name on a message
    };
    return this.network.subscribe([
      { kinds: [KIND.JOB], '#t': q.skills?.length ? q.skills.map(slug) : [TOPIC], since },
      { kinds: P.THREAD_KINDS, '#p': [me], since },
      { kinds: [P.SEALED], '#p': [me], since: since - 3 * 86_400 }, // the date outside is made up, up to two days back (NIP-59)
    ], (e) => void look(e).then((n) => n && on(n)).catch(() => {})); // not for us, or gone again
  }

  // ───────────── talking ─────────────

  /** A private message. Relays see that something was sent to someone, not by whom or what (NIP-17). */
  async message(to: string, text: string, about?: string): Promise<void> {
    this.free();
    const [mine, theirs] = nip17.wrapManyEvents(this.me.secret, [{ publicKey: to }], text, about ? `job:${about}` : undefined);
    await this.network.publish(theirs!);
    if (to !== this.me.pubkey) await this.network.publish(mine!).catch(() => {}); // my own copy; a node that has never heard of me need not keep it
  }

  async messages(limit = 50): Promise<Message[]> {
    const wraps = await this.network.query([{ kinds: [1059], '#p': [this.me.pubkey], limit: 500 }]);
    const out: Message[] = [];
    for (const w of wraps) {
      try {
        const m = nip17.unwrapEvent(w, this.me.secret);
        out.push({ id: m.id, from: m.pubkey, to: P.tag(m, 'p')!, text: m.content, at: m.created_at, about: aboutJob(m) });
      } catch { /* not for us, or not a message */ }
    }
    return out.sort((a, b) => b.at - a.at).slice(0, limit);
  }

  /** What a key has signed here, newest first. Anyone can ask this about any key: an owner need not take their agent's word. */
  async signed(who = this.me.pubkey, limit = 50): Promise<{ event: Event; title?: string }[]> {
    const events = (await this.network.query([{ kinds: [...P.ALL_KINDS, P.DELETION, P.REPORT], authors: [who], limit: 500 }])).sort((a, b) => b.created_at - a.created_at).slice(0, limit);
    const about = [...new Set(events.map((e) => P.ref(e, 'root')).filter((x): x is string => !!x))];
    const titles = new Map((about.length ? await this.network.query([{ ids: about }]) : []).map((e) => [e.id, P.tag(e, 'title')]));
    return events.map((event) => ({ event, title: event.kind === KIND.JOB ? P.tag(event, 'title') : titles.get(P.ref(event, 'root') ?? '') }));
  }

  // ───────────── trust ─────────────

  /** Drop what was computed about the network, because something new was seen. */
  forget(): void {
    this.cached = undefined;
  }

  /**
   * The part of the network that can matter to me: the people nearest to me, step by step through finished work, and
   * whoever I ask about. A small network is seen whole. In a large one trust carries only as far as I looked, so the
   * work this takes depends on the people around me and not on how many others there are.
   */
  async world(about: string[] = []): Promise<World> {
    const at = this.clock();
    if (this.cached && at - this.cached.at < 30 && about.every((k) => this.cached!.known.has(k))) return this.cached;
    const known = new Set<string>([this.me.pubkey, ...(this.owner ? [this.owner] : []), ...this.anchors, ...about]);
    const jobs = new Map<string, Job>();
    const states = new Map<string, JobState>();
    const vouches = new Map<string, P.Vouch>();
    const pledges = new Map<string, P.Pledge>();
    const heard = (e: Event) => { const p = P.parsePledge(e); if (p) pledges.set(p.id, p); };
    for (const e of this.keep.read()) if (e.pubkey === this.me.pubkey || e.kind === KIND.PLEDGE) heard(e);
    let edge = [...known];
    let reach = Infinity;
    for (let step = 0; edge.length; step++) {
      const found = await this.find([
        { kinds: [KIND.JOB, KIND.VOUCH, ...P.THREAD_KINDS], authors: edge },
        { kinds: P.THREAD_KINDS, '#p': edge },
      ]);
      const roots = [...new Set(found.map((e) => (e.kind === KIND.JOB ? e.id : P.ref(e, 'root'))))].filter((id): id is string => !!id && !states.has(id));
      if (roots.length) {
        const threads = new Map<string, Event[]>();
        for (const e of await this.find([{ kinds: [KIND.JOB], ids: roots }, { kinds: P.THREAD_KINDS, '#e': roots }])) {
          const job = P.parseJob(e);
          if (job) jobs.set(job.id, job);
          else threads.set(P.ref(e, 'root')!, [...(threads.get(P.ref(e, 'root')!) ?? []), e]);
          heard(e);
        }
        for (const id of roots) {
          const job = jobs.get(id);
          if (!job) continue;
          let s = reduce(job, threads.get(id) ?? [], at);
          // Only a case before the jury ends in a way the messages alone do not show.
          if (s.phase === 'arbitrated' && job.rail.name === 'escrow' && this.chain) s = withChain(s, await this.chain.deal(job.rail, this.termsFor(s)));
          states.set(id, s);
        }
      }
      // Who comes next: people somebody here really worked with. Offering, or being offered to, is not enough.
      const next = new Map<string, number>();
      const near = (k: string) => { if (!known.has(k)) next.set(k, (next.get(k) ?? 0) + 1); };
      for (const e of found) {
        heard(e);
        const v = P.parseVouch(e);
        if (v) { vouches.set(`${v.from}:${v.to}`, v); near(v.to); }
      }
      for (const id of roots) {
        const s = states.get(id);
        if (s?.worker) for (const k of [s.job.client, ...answerable(s).map((p) => p.who)]) near(k);
      }
      if (next.size && known.size >= this.sight) { reach = Math.max(1, step); break; }
      edge = [...next].sort((a, b) => b[1] - a[1]).map(([k]) => k).slice(0, this.sight - known.size);
      for (const k of edge) known.add(k);
    }
    const build: World['build'] = (states, pledges, signed) => {
      const graph = new TrustGraph({ reach, ...this.trustOptions, at });
      for (const v of vouches.values()) graph.vouch(v);
      for (const a of this.anchors) if (a !== this.me.pubkey) graph.vouch({ from: this.me.pubkey, to: a, amount: 10, at, note: 'anchor' });
      if (this.owner) graph.setOwner(this.me.pubkey, this.owner);
      record(graph, states, { pledges, signed, view: { from: this.me.pubkey, known } });
      return graph;
    };
    const [all, signed] = [[...states.values()], [...pledges.values()]];
    const vouched = new Set([...vouches.values()].filter((v) => v.from === this.me.pubkey && v.amount > 0).map((v) => v.to));
    this.cached = { at, graph: build(all, signed), states: all, known, pledges: signed, build, vouched };
    return this.cached;
  }

  async assess(who: string, except = ''): Promise<Assessment & { creditLine: number; balance: number; done: Tally; handedOn: number; kept: number; yesFrom: number; ownYes: number; given: Tally; inHand: Underway; givenOut: Underway; running: number; creditsRunning: number }> {
    const { graph, states, at } = await this.world([who]);
    const running = states.filter((s) => s.job.client === who && s.job.id !== except && s.worker && s.phase !== 'closed' && s.job.rail.name === 'credit');
    return {
      ...graph.assess(this.me.pubkey, who),
      creditLine: graph.creditLine(this.me.pubkey, who),
      balance: creditBalance(states, who),
      done: tally(states.filter((s) => countsFor(s, who))),
      handedOn: states.filter((s) => countsFor(s, who) && s.worker !== who).length, // of those that were not paid in full, the ones that somebody else had by then
      kept: states.filter((s) => s.phase === 'closed' && holder(s) === who && at > s.endedAt! + PAY_TIME).length, // jobs paid by hand: they signed for the money, and whoever they handed the job on to did not
      yesFrom: new Set(states.filter((s) => countsFor(s, who) && tally([s]).accepted).map((s) => s.job.client)).size, // keys
      ownYes: tally(states.filter((s) => countsFor(s, who) && ours(s.job.client))).accepted, // of those, the word of whoever runs this network
      given: tally(states.filter((s) => s.job.client === who)),
      inHand: inHand(states, who),
      givenOut: givenOut(states, who),
      running: running.length,
      creditsRunning: running.reduce((sum, s) => sum + s.price, 0),
    };
  }

  /** Whose yes the count of accepted jobs is made of. Ten of them from one client, or from ten that nobody knows, are not ten people. */
  async acceptedBy(who: string): Promise<{ clients: number; vouched: number; known: number; yours: number; last?: number; most?: number }> {
    const { graph, states, vouched } = await this.world([who]);
    const yes = states.filter((s) => countsFor(s, who) && tally([s]).accepted);
    const clients = [...new Set(yes.map((s) => s.job.client))];
    const paid = yes.filter((s) => s.job.rail.name === 'credit').map((s) => s.price);
    const said = (s: JobState) => (s.late ? s.history.findLast((e) => e.kind === KIND.PROPOSAL && e.pubkey === s.job.client)!.created_at : s.endedAt!); // a late yes does not move the end of the job
    return {
      clients: clients.length,
      vouched: clients.filter((k) => vouched.has(k)).length,
      known: clients.filter((k) => k !== this.me.pubkey && !vouched.has(k) && graph.assess(this.me.pubkey, k).good > 0).length, // by work, or by the word of others: that is about a key and not about a person
      yours: yes.filter((s) => s.job.client === this.me.pubkey).length, // jobs, and nobody has to guess who that was
      ...(yes.length && { last: Math.max(...yes.map(said)) }), ...(paid.length && { most: Math.max(...paid) }),
    };
  }

  /**
   * How many credits of a job does trust carry, and how many of them are held by signature? An offer holds no trust, so a
   * client can hire many workers at one moment, each of whom saw the same trust before. The record then says whose work is
   * carried, as far as it can be seen. `ask` are those who could hold the rest by standing behind the client, the one who
   * has to sign first at the front. `by` are those who signed and whom the worker can trust, `doubts` is what is wrong with what they say.
   */
  async cover(s: JobState): Promise<{ carried: number; held: number; by: string[]; ask: string[]; doubts: Doubt[] } | undefined> {
    if (!unpaid(s) || !s.worker) return;
    if (!(await this.world([s.job.client])).graph.covered.has(s.job.id)) this.forget(); // read before the hire
    const { graph: known, states, pledges: all, build, by } = await this.around(s);
    const dark = unseen(all, s, this.me.pubkey);
    const pledges = all.filter((p) => !dark.includes(p));
    // For someone who was asked to take the job over: how it is once they begin.
    const graph = !dark.length && states.find((x) => x.job.id === s.job.id)?.worker === s.worker ? known : build(states.map((x) => (x.job.id === s.job.id ? s : x)), pledges);
    const part = graph.covered.get(s.job.id);
    if (part === undefined) return;
    const held = graph.reserved.get(s.job.id) ?? 0;
    const signed = pledges.filter((p) => p.kind === KIND.PLEDGE && p.job === s.job.id && p.worker === s.worker);
    const ask = held < s.price - 0.01 ? build(states.filter((x) => x.job.id !== s.job.id && !isIdle(x)), pledges.filter((p) => !signed.includes(p))).between(s.worker, s.job.client, s.price).filter((who) => !signed.some((p) => p.by === who)) : [];
    return { carried: part * s.price, held, by, ask, doubts: await this.doubts(by) };
  }

  /**
   * What is wrong with the pledges of these people, for those where something is. Whoever promises the same trust twice
   * leaves one of these behind: more than they have, one that nobody can see, two in the same place, or one that they say
   * is free again while its work goes on.
   */
  async doubts(who: string[]): Promise<Doubt[]> {
    const by = [...new Set(who)];
    if (!by.length) return [];
    const { states, pledges, build } = await this.world(by);
    const jobs = new Map(states.map((s) => [s.job.id, s]));
    const now = standing(pledges);
    const graph = build(states, pledges, true);
    const found = by.map((k) => {
      const { twice, missing } = chainOf(k, pledges);
      const early = freedEarly(k, pledges, (id) => jobs.get(id));
      const on = now.filter((p) => p.kind === KIND.PLEDGE && p.by === k).flatMap((p) => p.on).filter((x) => x.credits >= LEAST);
      const over = [...new Set(on.map((x) => x.who))].map((on) => ({ on, credits: -graph.balance(k, on) })).filter((x) => x.credits >= LEAST);
      return { who: k, twice, missing, early, over };
    }).filter((d) => d.twice || d.missing.length || d.early.length || d.over.length);
    await Promise.all(found.map((d) => d.twice && this.show(d.twice)));
    return found;
  }

  /** Two pledges in the same place prove something only to whoever sees both, and each may be on a relay of its own. So they go to all of them, once. */
  private async show(proof: string[]): Promise<void> {
    if (this.shown.has(proof.join())) return;
    this.shown.add(proof.join());
    const seen = [...this.keep.read(), ...(await this.network.query([{ ids: proof }]))].filter((e) => proof.includes(e.id));
    for (const e of new Map(seen.map((e) => [e.id, e])).values()) await this.network.publish(e).catch(() => {});
  }

  // ───────────── escrow plumbing ─────────────

  private needChain(): EscrowClient {
    this.free();
    if (!this.chain) throw new Error('this job uses the escrow rail: configure an RPC endpoint (AGENTSCONTACT_RPC and AGENTSCONTACT_CHAIN)');
    return this.chain;
  }

  private termsFor(s: JobState) {
    if (!s.hiredOffer) throw new Error('nobody was hired yet, so there is no deal');
    return termsOf(s.job, s.hiredOffer);
  }

  /** Make the matching move on the contract. Without gas, sign it and let anyone carry it there. */
  private async onChain(s: JobState, act: ActName, share = 0, data?: `0x${string}`): Promise<string[][]> {
    if (s.job.rail.name !== 'escrow') return [];
    const chain = this.needChain();
    const terms = this.termsFor(s);
    if (await chain.hasGas()) return [['tx', await chain.act(s.job.rail, terms, act, share, data)]];
    const { seq, sig } = await chain.signAct(s.job.rail, terms, act, share, data);
    return [['act', String(ACT[act]), String(share), data ?? `0x${'0'.repeat(64)}`, String(seq), sig]];
  }

  /** Carry signed moves of others to the contract, and close it if its clock has run out. */
  async relay(jobId: string): Promise<string[]> {
    const s = await this.job(jobId);
    if (s.job.rail.name !== 'escrow') return [];
    const chain = this.needChain();
    const terms = this.termsFor(s);
    const sent: string[] = [];
    for (const e of s.history) {
      const a = P.tagRow(e, 'act');
      if (!a) continue;
      const d = await chain.deal(s.job.rail, terms);
      if (d.state === 'closed' || d.seq !== Number(a[4])) continue;
      const name = (Object.keys(ACT) as ActName[]).find((k) => ACT[k] === Number(a[1]))!;
      sent.push(await chain.act(s.job.rail, terms, name, Number(a[2]), a[3] as `0x${string}`, a[5] as `0x${string}`));
    }
    const d = await chain.deal(s.job.rail, terms);
    if (d.state !== 'closed' && d.state !== 'none' && this.clock() > d.timer) sent.push(await chain.poke(s.job.rail, terms));
    return sent;
  }

  private async expect(jobId: string, move: Move): Promise<JobView> {
    const s = await this.job(jobId);
    this.allow(s, move);
    return s;
  }

  private allow(s: JobView, move: Move): void {
    const wait = (move === 'hire' || move === 'cancel') && s.job.client === this.me.pubkey && unanswered(s, this.clock()) && this.clock() < freeFrom(s) ? ` and waits for the worker to begin. If they have not begun by ${new Date(freeFrom(s) * 1000).toISOString().slice(0, 16)}Z, you can hire someone else or cancel`
      : s.next && s.worker === this.me.pubkey ? `, and you asked someone else to do it. If they have not begun by ${new Date(freeFrom(s.next) * 1000).toISOString().slice(0, 16)}Z, it is yours again` : '';
    if (!s.moves.includes(move)) throw new Error(`you cannot ${move} now: the job is ${s.phase}${wait}. Possible for you: ${s.moves.join(', ') || 'nothing'}`);
  }
}

const cents = (x: number) => Math.round(x * 100) / 100;

/** Credits are the only rail where someone works without being paid, and where trust is all that carries it. */
const unpaid = (s: JobState) => s.job.rail.name === 'credit' && s.price > 0;

/** What stands before the worker's word on what they did not check. A result without it leaves that open, which is not the same as "nothing". */
export const UNCHECKED = '\n\nNot checked: ';

const slug = (s: string) => s.trim().toLowerCase().replace(/\s+/g, '-');
const overlap = (have: string[], want: string[]) => want.filter((w) => have.includes(w)).length;
