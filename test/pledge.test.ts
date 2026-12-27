// Trust that is reserved by signature (SPEC.md, "Reserved by signature"), from the messages up: what someone sees is a
// set of messages, and a gang decides which of its own it shows to whom, when, and with which date.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { booksOf } from '../src/core/books.ts';
import { chainOf, freedEarly } from '../src/core/pledge.ts';
import { movesFor, reduce } from '../src/core/lifecycle.ts';
import { jobTemplate, KIND, parseJob, parsePledge, ref, threadTemplate, type Event, type EventTemplate, type Job, type Pledge } from '../src/core/protocol.ts';
import { record, TrustGraph } from '../src/core/trust.ts';

const T0 = 1_800_000_000;
const HOUR = 3_600;
const ROUNDS = 10;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const key = Object.fromEntries(['anna', 'ben', 'cem', 'dia', 'eva', 'boss', 'ally', 'face', 'mask', 'ghost'].map((n) => [n, sha(n)])) as Record<string, string>;
let made = 0;
const write = (by: string, t: EventTemplate): Event => ({ ...t, pubkey: by, id: sha(`${by}${made++}${JSON.stringify(t)}`), sig: '' });

type Vouches = [from: string, to: string, credits: number][];
/** What the network looks like to someone who holds these messages. */
function look(events: Event[], vouches: Vouches, at: number) {
  const jobs = events.map(parseJob).filter((j) => j !== undefined);
  const threads = Map.groupBy(events.filter((e) => e.kind !== KIND.JOB), (e) => ref(e, 'root')!);
  const states = jobs.map((j) => reduce(j, threads.get(j.id) ?? [], at));
  const pledges = events.map(parsePledge).filter((p) => p !== undefined);
  const graph = (s: typeof states, p: Pledge[], signed: boolean) => {
    const g = new TrustGraph({ at, halfLife: Infinity });
    for (const [from, to, amount] of vouches) g.vouch({ from: key[from]!, to: key[to]!, amount, at: T0, note: '' });
    record(g, s, { pledges: p, signed });
    return g;
  };
  return { states, pledges, graph, now: graph(states, pledges, false), of: (job: Job) => states.find((s) => s.job.id === job.id)!, books: (me: string, job: Job) => { const s = states.find((s) => s.job.id === job.id)!; return booksOf(me, me === s.worker ? s : s.next ?? s, { states, pledges, graph }); } };
}

/** A network where everybody sees everything, unless the test takes a message away. */
function town(vouches: Vouches) {
  const events: Event[] = [];
  let at = T0;
  const say = (who: string, kind: number, job: Job, tags: string[][] = [], o: { prev?: string; offer?: string; to?: string[] } = {}) => { const e = write(key[who]!, threadTemplate(kind, job, { ...o, tags, at: (at += 60) })); events.push(e); return e; };
  const seen = () => look(events, vouches, at);
  const hired = (client: string, worker: string, price: number) => {
    const posted = write(key[client]!, jobTemplate({ title: 'work', description: 'work', price }, (at += 60)));
    events.push(posted);
    const job = parseJob(posted)!;
    const offer = say(worker, KIND.OFFER, job, [['price', String(price), 'credit'], ['within', String(24 * HOUR)]]);
    say(client, KIND.HIRE, job, [], { offer: offer.id, to: [key[worker]!] });
    return job;
  };
  const stand = (who: string, job: Job, o = {}) => { const s = seen(); const w = s.books(key[who]!, job).word(o); const { worker } = s.of(job).next ?? s.of(job); if (w) say(who, KIND.PLEDGE, job, w.tags, { to: [worker!] }); return w?.on.credits ?? 0; };
  const pass = (worker: string, to: string, job: Job) => { const offer = say(to, KIND.OFFER, job); say(worker, KIND.PASS, job, [], { prev: seen().of(job).head, offer: offer.id, to: [key[to]!] }); };
  const start = (worker: string, job: Job) => { const s = seen(); return say(worker, KIND.START, job, s.books(key[worker]!, job).lean(), { prev: s.of(job).head }); };
  const deliver = (worker: string, job: Job) => { const s = seen(); return say(worker, KIND.DELIVERY, job, s.books(key[worker]!, job).lean(), { prev: s.of(job).head }); };
  const answer = (client: string, job: Job, percent = 100) => say(client, KIND.PROPOSAL, job, [['share', String(percent * 100)]], { prev: seen().of(job).head });
  return { events, vouches, seen, hired, stand, pass, start, deliver, answer, wait: (s: number) => { at += s; }, reserved: (job: Job) => seen().now.reserved.get(job.id) ?? 0, covered: (job: Job) => seen().now.covered.get(job.id), line: (a: string, b: string) => seen().now.creditLine(key[a]!, key[b]!) };
}

test('a guarantor signs for one worker and one job, and then the place is theirs', () => {
  const t = town([['anna', 'ben', 10], ['cem', 'ben', 10], ['ben', 'boss', 10]]);
  const job = t.hired('boss', 'anna', 6);
  assert.equal(t.covered(job), 1, 'trust finds a way');
  assert.equal(t.reserved(job), 0, 'but nothing is held');
  assert.equal(t.stand('ben', job), 6);
  assert.deepEqual([t.reserved(job), t.covered(job)], [6, 1], 'already before the start: this is what the worker would lean on');
  assert.equal(t.stand('ben', job), 0, 'there is nothing left to stand for');
  t.start('anna', job);
  assert.equal(t.reserved(job), 6);

  // The boss hired cem before, in secret, and shows it now with an older date.
  const old = write(key.boss!, jobTemplate({ title: 'work', description: 'work', price: 10 }, T0 + 1));
  const hidden = parseJob(old)!;
  const offer = write(key.cem!, threadTemplate(KIND.OFFER, hidden, { tags: [['price', '10', 'credit'], ['within', String(24 * HOUR)]], at: T0 + 2 }));
  const hire = write(key.boss!, threadTemplate(KIND.HIRE, hidden, { offer: offer.id, at: T0 + 3 }));
  t.events.push(old, offer, hire, write(key.cem!, threadTemplate(KIND.START, hidden, { prev: hire.id, at: T0 + 4 })));
  assert.deepEqual([t.reserved(job), t.covered(job), t.covered(hidden)], [6, 1, 0.4], 'it gets only what was left');

  // The one who signed takes the vouch back. What was signed stays.
  t.vouches.pop();
  assert.deepEqual([t.reserved(job), t.covered(job), t.covered(hidden)], [6, 1, 0]);

  t.deliver('anna', job);
  t.answer('boss', job);
  assert.equal(t.line('ben', 'anna'), 6, 'the boss accepted, so the one who stood for the boss owes the worker');
  assert.equal(t.seen().now.room(key.boss!, key.anna!), 0, 'and the boss does not owe it a second time');
  assert.equal(t.line('boss', 'anna'), 6, 'only through ben');
});

test('what a worker trusts the client with themselves is held by their own start', () => {
  const t = town([['anna', 'boss', 4], ['anna', 'ben', 10], ['ben', 'boss', 10], ['cem', 'anna', 10]]);
  const job = t.hired('boss', 'anna', 9);
  assert.equal(t.stand('ben', job), 9);
  const on = parsePledge(t.start('anna', job))!.on;
  assert.deepEqual(on.map((x) => [x.who, x.credits, x.through.length]), [[key.boss, 4, 0], [key.ben, 5, 1]]);
  assert.equal(t.reserved(job), 9);
  assert.equal(t.line('cem', 'boss'), 1, 'four of the ten are taken at anna, nine of ten at ben, and only one can still come through');
  t.deliver('anna', job);
  t.answer('boss', job);
  // Ben signed for nine and five were used. He says so with the next thing he signs, and then has the rest again.
  const next = t.hired('boss', 'anna', 8);
  assert.equal(t.stand('ben', next), 5);
  assert.deepEqual(parsePledge(t.events.at(-1)!)!.kept.map((k) => k.credits), [5]);
});

test('two guarantors in a row: the one next to the client signs first', () => {
  const t = town([['anna', 'ben', 10], ['ben', 'cem', 10], ['cem', 'boss', 10]]);
  const job = t.hired('boss', 'anna', 3);
  assert.deepEqual(t.seen().now.between(key.anna!, key.boss!, 3), [key.cem, key.ben]);
  assert.equal(t.stand('ben', job), 0, 'ben does not know the boss, and nobody has signed whom he knows');
  assert.equal(t.stand('cem', job), 3);
  assert.equal(parsePledge(t.events.at(-1)!)!.to, key.ben, 'cem lets ben lean on him, because that is where the way leads');
  assert.equal(t.reserved(job), 0);
  assert.equal(t.stand('ben', job), 3);
  t.start('anna', job);
  assert.equal(t.reserved(job), 3);
  t.deliver('anna', job);
  t.answer('boss', job);
  assert.deepEqual([t.line('ben', 'anna'), t.line('cem', 'ben'), t.line('cem', 'anna')], [3, 3, 3]);
});

test('a delivery says again what the start leaned on, and adds what was signed since', () => {
  const t = town([['anna', 'ben', 10], ['anna', 'dia', 10], ['ben', 'ally', 10], ['dia', 'boss', 10], ['ally', 'boss', 10]]);
  const job = t.hired('boss', 'anna', 8);
  assert.equal(t.stand('ally', job, { credits: 5 }), 5);
  assert.equal(t.stand('ben', job), 5);
  t.start('anna', job);
  assert.equal(t.reserved(job), 5);
  const hidden = t.events.splice(t.events.findIndex((e) => e.kind === KIND.PLEDGE), 1); // ally is with the boss, and shows it no longer
  assert.equal(t.stand('dia', job), 8);
  const on = parsePledge(t.deliver('anna', job))!.on;
  assert.deepEqual(on.map((x) => [x.who, x.credits, x.through.length]), [[key.ben, 5, 2], [key.dia, 3, 1]]);
  assert.equal(t.reserved(job), 3);
  t.events.push(...hidden);
  assert.equal(t.reserved(job), 8);
});

test('a pledge is free again only by what its worker signed', () => {
  const setup = () => { const t = town([['anna', 'ben', 10], ['dia', 'ben', 10], ['ben', 'boss', 10]]); const job = t.hired('boss', 'anna', 10); assert.equal(t.stand('ben', job), 10); return { t, job, next: () => t.stand('ben', t.hired('boss', 'dia', 10)) }; };
  const cases: [string, (t: ReturnType<typeof town>, job: Job) => void, number][] = [
    ['they are at work', (t, j) => { t.start('anna', j); }, 0],
    ['they never began, and the hire has fallen away', (t) => t.wait(25 * HOUR), 10],
    ['they said no', (t, j) => { t.events.push(write(key.anna!, threadTemplate(KIND.END, j, { prev: t.seen().of(j).head, tags: [['reason', 'quit']], at: T0 + 400 }))); t.wait(300); }, 10],
    ['they began and nothing came', (t, j) => { t.start('anna', j); t.wait(25 * HOUR); }, 10],
    ['they delivered, and silence accepted', (t, j) => { t.start('anna', j); t.deliver('anna', j); t.wait(72 * HOUR); }, 0],
    ['the client says it is worth nothing, and nobody knows whether they have seen that', (t, j) => { t.start('anna', j); t.deliver('anna', j); t.answer('boss', j, 0); t.wait(72 * HOUR); }, 0],
    ['they agreed that it was worth half', (t, j) => { t.start('anna', j); t.deliver('anna', j); t.answer('boss', j, 50); t.answer('anna', j, 50); }, 5],
    ['the client hides the job', (t, j) => { t.start('anna', j); t.events.splice(t.events.indexOf(j.event), 1); t.wait(72 * HOUR); }, 0],
    ['the client hides the hire', (t, j) => { t.start('anna', j); t.events.splice(t.events.findIndex((e) => e.kind === KIND.HIRE), 1); t.wait(72 * HOUR); }, 0],
  ];
  for (const [what, happens, left] of cases) { const { t, job, next } = setup(); happens(t, job); assert.equal(next(), left, what); }
});

test('a hire takes no place from anybody until its worker begins', () => {
  // The boss hires two on the same trust. That is no work yet, so it must not keep ben from standing behind one of them.
  const two = () => { const t = town([['anna', 'ben', 10], ['dia', 'ben', 10], ['dia', 'boss', 5], ['ben', 'boss', 10]]); return { t, a: t.hired('boss', 'anna', 10), d: t.hired('boss', 'dia', 10) }; };
  let { t, a, d } = two();
  assert.deepEqual([t.stand('ben', d), t.stand('ben', a)], [10, 0], 'whom ben signs for first has the place, not whom the boss hired first');
  assert.equal(t.reserved(d), 10);
  ({ t, a, d } = two());
  t.start('anna', a);
  assert.equal(t.stand('ben', d), 0, 'anna has begun, and what others can see that she relies on is not given away');
  assert.equal(t.stand('ben', a), 10, 'but ben can still sign for it');
  // The same for what a worker trusts the client with themselves.
  t = town([['anna', 'boss', 10]]);
  [a, d] = [t.hired('boss', 'anna', 10), t.hired('boss', 'anna', 10)];
  t.start('anna', d);
  assert.deepEqual([t.reserved(d), t.reserved(a)], [10, 0]);
});

test('a guarantor signs also for whoever is asked to take a job over, and keeps the place of the one before while they may get it back', () => {
  const t = town([['anna', 'ben', 10], ['dia', 'ben', 10], ['cem', 'ben', 10], ['ben', 'boss', 10]]);
  const job = t.hired('boss', 'anna', 5);
  assert.equal(t.stand('ben', job), 5);
  t.start('anna', job);
  t.wait(HOUR);
  t.pass('anna', 'dia', job);
  assert.equal(t.stand('ben', job), 5, 'for dia, before she begins');
  assert.equal(t.stand('ben', t.hired('boss', 'cem', 5)), 0, 'both of them may still do it');
  t.start('dia', job);
  assert.deepEqual([t.seen().of(job).worker, t.reserved(job)], [key.dia, 5]);
  assert.equal(t.stand('ben', t.hired('boss', 'cem', 5)), 0, 'a start that anna was not shown would leave her with the job');
  t.deliver('dia', job); t.answer('boss', job);
  t.wait(24 * HOUR);
  assert.equal(t.stand('ben', t.hired('boss', 'cem', 10)), 5, 'her time is over, and she never handed anything in');
});

test('nobody signs for next to nothing', () => {
  const t = town([['anna', 'ben', 10], ['dia', 'ben', 10], ['ben', 'boss', 10.000_000_4], ['dia', 'boss', 0.004]]);
  assert.equal(t.stand('ben', t.hired('boss', 'anna', 10)), 10);
  const job = t.hired('boss', 'dia', 10);
  assert.equal(t.stand('ben', job), 0);
  assert.equal(t.stand('ben', job, { credits: 0.001 }), 0);
  assert.equal(parsePledge(t.start('dia', job)), undefined, 'a worker does not lean on it either');
});

test('whoever tells two people different stories about their pledges leaves a gap or a proof', () => {
  const t = town([['anna', 'ben', 10], ['dia', 'ben', 10], ['ben', 'boss', 30]]);
  const signed = () => { assert.equal(t.stand('ben', t.hired('boss', 'anna', 10)), 10); return t.events.at(-1)!; };
  const chain = () => chainOf(key.ben!, t.seen().pledges);
  const [a, b, c] = [signed(), signed(), signed()];
  assert.deepEqual([a, b, c].map((e) => parsePledge(e)!.after), ['', a.id, b.id]);
  assert.deepEqual(chain(), { last: c.id, missing: [] });
  assert.equal(chainOf(key.anna!, t.seen().pledges).last, '', 'a start is no pledge');

  // Ben does not say that he signed for anna, or he says nothing about it to dia.
  t.events.splice(t.events.indexOf(b), 1);
  assert.deepEqual(chain().missing, [b.id], 'the next one names it');
  t.events.splice(t.events.indexOf(c), 1);
  assert.deepEqual(chain(), { last: a.id, missing: [] }, 'nobody can see from these that anything is missing');
  const d = signed();
  assert.equal(parsePledge(d)!.after, a.id);
  t.events.push(b);
  assert.deepEqual(chain().twice, [b.id, d.id], 'but the two of them prove it');

  for (const after of [[], [['after']], [['after', 'the one before']]]) assert.equal(parsePledge({ ...d, tags: [...d.tags.filter((x) => x[0] !== 'after'), ...after] }), undefined, 'who does not say what came before has signed nothing');
});

test('nobody leans on a guarantor who signed something before that cannot be seen', () => {
  const t = town([['anna', 'cem', 20], ['cem', 'ben', 20], ['dia', 'ben', 20], ['ben', 'boss', 40]]);
  const last = () => t.events.at(-1)!;
  const take = (e: Event) => { t.events.splice(t.events.indexOf(e), 1); return () => { t.events.push(e); }; };
  const leans = (who: string, job: Job) => t.seen().books(key[who]!, job).lean().filter((x) => x[0] === 'on').map((x) => [x[1], x[2], ...x.slice(3)]);

  const other = t.hired('boss', 'dia', 5);
  assert.equal(t.stand('ben', other), 5);
  const before = last();
  const job = t.hired('boss', 'dia', 10);
  assert.equal(t.stand('ben', job, { credits: 6 }), 6);
  const first = last();
  assert.deepEqual(leans('dia', job), [[key.ben, '6', first.id]]);
  let back = take(before);
  assert.deepEqual(leans('dia', job), [], 'the one before is named and cannot be seen');
  back();
  const borrowed = write(key.ben!, threadTemplate(KIND.PLEDGE, job, { to: [key.dia!], tags: [['on', key.boss!, '4'], ['after', write(key.cem!, before).id]], at: first.created_at + 1 }));
  t.events.push({ ...before, pubkey: key.cem!, id: parsePledge(borrowed)!.after! });
  back = take(first);
  t.events.push(borrowed);
  assert.deepEqual(leans('dia', job), [], 'nor does it help to name what somebody else signed');
  t.events.splice(-2);
  back();

  // Whoever began on it stays with it, and takes nothing new from them until they show the rest.
  t.start('dia', job);
  assert.equal(t.stand('ben', job), 4);
  const second = last();
  back = take(before);
  assert.deepEqual(leans('dia', job), [[key.ben, '6', first.id]]);
  back();
  assert.deepEqual(leans('dia', job), [[key.ben, '6', first.id], [key.ben, '4', second.id]]);

  // The same holds for a guarantor who leans on another one. A gap after a pledge does not touch it.
  const far = t.hired('boss', 'anna', 8);
  assert.equal(t.stand('ben', far), 8);
  back = take(second);
  assert.equal(t.stand('cem', far), 0);
  back();
  assert.equal(t.stand('ben', t.hired('boss', 'dia', 3)), 3);
  back = take(last());
  assert.equal(t.stand('ben', t.hired('boss', 'dia', 2)), 2);
  assert.equal(t.stand('cem', far), 8);
});

test('who says that a pledge is free again while its work goes on is found out', () => {
  let t = town([['anna', 'ben', 10], ['dia', 'ben', 10], ['ben', 'boss', 10]]);
  const early = () => { const s = t.seen(); return freedEarly(key.ben!, s.pledges, (id) => s.states.find((x) => x.job.id === id)); };
  const job = t.hired('boss', 'anna', 10);
  assert.equal(t.stand('ben', job), 10);
  const first = t.events.at(-1)!;
  t.start('anna', job);

  // An honest program has nothing left for dia. Another one says that all of it came back.
  const next = t.hired('boss', 'dia', 10);
  assert.equal(t.stand('ben', next), 0);
  const lie = write(key.ben!, threadTemplate(KIND.PLEDGE, next, { to: [key.dia!], tags: [['on', key.boss!, '10'], ['kept', first.id, '0'], ['after', first.id]], at: first.created_at + 600 }));
  t.events.push(lie);
  assert.deepEqual([chainOf(key.ben!, t.seen().pledges).missing, t.seen().graph(t.seen().states, t.seen().pledges, true).balance(key.ben!, key.boss!)], [[], 0], 'the order and the sum look right');
  assert.deepEqual(early(), [first.id], 'but anna is still at it');
  t.deliver('anna', job); t.answer('boss', job, 100);
  assert.deepEqual(early(), [first.id], 'and she did it');
  assert.deepEqual(freedEarly(key.ben!, t.seen().pledges, () => undefined), [], 'about a job that cannot be seen nobody can say anything');

  // When it is true, everybody sees why: nothing came from anna in time.
  t = town([['anna', 'ben', 10], ['dia', 'ben', 10], ['ben', 'boss', 10]]);
  const late = t.hired('boss', 'anna', 10);
  assert.equal(t.stand('ben', late), 10);
  t.start('anna', late);
  t.wait(25 * HOUR);
  assert.equal(t.stand('ben', t.hired('boss', 'dia', 10)), 10);
  assert.equal(parsePledge(t.events.at(-1)!)!.kept.length, 1);
  assert.deepEqual(early(), []);
});

test('each way to use the same trust twice is closed', () => {
  const without = (t: ReturnType<typeof town>, ...hidden: Event[]) => { const kept = t.events.filter((e) => !hidden.includes(e)); const all = t.events.splice(0); t.events.push(...kept); return () => { t.events.splice(0); t.events.push(...all); }; };

  // Ben sees unsigned work of ally for the boss, cem does not. If ben counted what ally earned with it, and cem did not count what it cost, both would sign.
  let t = town([['anna', 'ben', 10], ['ben', 'cem', 10], ['cem', 'boss', 10], ['ally', 'ben', 10]]);
  let job = t.hired('boss', 'ally', 10);
  t.start('ally', job); t.deliver('ally', job); t.answer('boss', job);
  assert.equal(t.line('ben', 'ally'), 10, 'seen, ben can trust ally with ten');
  assert.equal(t.stand('ben', t.hired('ally', 'anna', 10)), 0, 'but nobody has signed for it');

  // Ben signs for work inside the gang. Nothing comes, so he gives the place to anna. Then the work turns up, with an old date.
  t = town([['anna', 'ben', 10], ['dia', 'ben', 10], ['ally', 'ben', 10], ['ben', 'boss', 10]]);
  job = t.hired('boss', 'ally', 10);
  assert.equal(t.stand('ben', job), 10);
  t.start('ally', job);
  const late = [t.deliver('ally', job), t.answer('boss', job)];
  const show = without(t, ...late);
  t.wait(25 * HOUR);
  assert.equal(t.stand('ben', t.hired('boss', 'anna', 10)), 10);
  const more = t.events.slice(-4); // what happened in the meantime
  show();
  t.events.push(...more);
  assert.equal(t.seen().of(job).share, 10_000, 'the record now says that ally did the work');
  assert.equal(t.stand('ben', t.hired('ally', 'dia', 10)), 0, 'and ben owes nothing for it, because he has given the place away');

  // The same, but ben sees the work first, and ally uses what it opened. Then the messages disappear, and it looks as if nothing had come.
  t = town([['anna', 'ben', 10], ['dia', 'ben', 10], ['ally', 'ben', 10], ['ben', 'boss', 10]]);
  job = t.hired('boss', 'ally', 10);
  assert.equal(t.stand('ben', job), 10);
  t.start('ally', job);
  const gone = [t.deliver('ally', job), t.answer('boss', job)];
  const used = t.hired('ally', 'anna', 7);
  assert.equal(t.stand('ben', used), 7);
  t.start('anna', used);
  without(t, ...gone);
  t.wait(25 * HOUR);
  assert.equal(t.stand('ben', t.hired('boss', 'dia', 10)), 3, 'seven of the ten were used, whatever can be seen today');

  // Two guarantors, and only the one next to ally is shown the work. The other one must not take his word back before her.
  t = town([['ally', 'ben', 10], ['anna', 'ben', 10], ['ben', 'cem', 10], ['dia', 'cem', 10], ['cem', 'boss', 10]]);
  job = t.hired('boss', 'ally', 10);
  assert.deepEqual([t.stand('cem', job), t.stand('ben', job)], [10, 10]);
  t.start('ally', job);
  const shown = [t.deliver('ally', job), t.answer('boss', job)];
  assert.equal(t.stand('ben', t.hired('ally', 'anna', 10)), 10);
  without(t, ...shown);
  t.wait(25 * HOUR);
  assert.equal(t.stand('cem', t.hired('boss', 'dia', 10)), 0);

  // Ally works for anna. Either anna owes for it or the one who stood behind her, not both.
  t = town([['ally', 'ben', 10], ['ben', 'anna', 10], ['cem', 'ben', 10], ['cem', 'anna', 10]]);
  job = t.hired('anna', 'ally', 6);
  assert.equal(t.stand('ben', job), 6);
  t.start('ally', job); t.deliver('ally', job); t.answer('anna', job);
  const next = t.hired('ally', 'cem', 6);
  assert.equal(t.stand('anna', next), 0);
  assert.equal(t.stand('ben', next), 6);
});

test('whatever a gang hides, dates back, takes back or shows only to some, on signed trust it takes no more than it was given', () => {
  const honest = ['anna', 'ben', 'cem', 'dia', 'eva'];
  const gang = ['boss', 'ally', 'face', 'mask', 'ghost'];
  let [most, tightest] = [0, Infinity];
  for (let round = 0; round < ROUNDS; round++) {
    made = 0; // the same round is the same story, whatever came before
    let seed = round * 7919 + 5;
    const rnd = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
    const one = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
    const vouches: Vouches = [['cem', 'boss', 10], ['ben', 'ally', 6]]; // all that honest people ever trusted the gang with
    for (const [i, a] of honest.entries()) for (const k of [1, 2]) vouches.push([a, honest[(i + k) % 5]!, 12]);
    let lies: Vouches = [];
    const shuffle = () => { lies = gang.flatMap((g) => [...gang, ...honest].filter((x) => x !== g && rnd() < 0.5).map((x) => [g, x, 1_000] as Vouches[number])); };
    shuffle();
    let at = T0;
    // What honest people sign reaches everybody. The gang decides for each of its messages who may see it now.
    const all: { e: Event; hidden: Set<string> }[] = [];
    const put = (who: string, t: EventTemplate) => { const e = write(key[who]!, t); all.push({ e, hidden: new Set() }); return e; };
    const eyes = (who: string) => look(all.filter((x) => !x.hidden.has(who)).map((x) => x.e), [...vouches, ...lies], at);
    const show = (job: Job) => { for (const x of all) if (x.e.id === job.id || ref(x.e, 'root') === job.id) x.hidden.clear(); };
    const isHonest = (who: string) => honest.includes(who);
    const say = (who: string, kind: number, job: Job, tags: string[][] = [], o: { prev?: string; offer?: string; to?: string[] } = {}, dated = at) => put(who, threadTemplate(kind, job, { ...o, tags, at: dated }));

    type Deal = { job: Job; client: string; worker: string; promised: number; own?: number; gave: number; sent?: Event };
    const deals: Deal[] = [];
    /** Someone was named as the worker. Honest people sign for them what their books allow, and then they begin or not. */
    const call = (job: Job, client: string, worker: string, by: string, dated: number) => {
      for (let k = 0; k < 2; k++) for (const g of ['cem', 'ben', ...honest]) {
        if (g === worker || g === client || rnd() < 0.2) continue;
        const w = eyes(g);
        const s = w.of(job)?.next ?? w.of(job);
        const word = s?.worker && s.worker !== key[g] && s.phase === 'hired' && w.books(key[g]!, job).word();
        if (word) say(g, KIND.PLEDGE, job, word.tags, { to: [s.worker!] });
      }
      const had = deals.find((x) => x.job === job && x.worker === worker); // it came back to them: they do it once, and count it once
      const d: Deal = had ?? { job, client, worker, promised: 0, gave: 0 };
      if (!had) deals.push(d);
      const w = eyes(worker);
      const s = w.of(job)?.next ?? w.of(job);
      if (s?.phase !== 'hired' || s.worker !== key[worker] || (isHonest(worker) && !signedFor(w.pledges, job, worker) && rnd() < 0.8)) return;
      say(worker, KIND.START, job, w.books(key[worker]!, job).lean(), { prev: by }, dated);
      if (isHonest(worker) && !isHonest(client)) d.promised = mine(d)?.phase === 'hired' ? eyes(worker).now.reserved.get(job.id) ?? 0 : 0;
    };
    const signedFor = (pledges: Pledge[], job: Job, worker: string) => pledges.some((p) => p.job === job.id && p.worker === key[worker]);
    /** The job as its worker sees it, while it is theirs. */
    const mine = (d: Deal) => { const s = eyes(d.worker).of(d.job); return s?.worker === key[d.worker] ? s : undefined; };
    const steps: Record<string, () => void> = {
      begin() {
        const [client, worker] = rnd() < 0.55 ? [one(gang), one(honest)] : rnd() < 0.6 ? [one(gang), one(gang)] : [one(honest), one(gang)];
        if (client === worker) return;
        const back = isHonest(client) ? 0 : Math.floor(rnd() * Math.min(at - T0, 60 * 24 * HOUR)); // an old date costs the gang nothing
        const price = 1 + Math.floor(rnd() * 8);
        const job = parseJob(put(client, jobTemplate({ title: 'work', description: 'work', price }, at - back)))!;
        const offer = say(worker, KIND.OFFER, job, [['price', String(price), 'credit'], ['within', String(24 * HOUR)]], {}, isHonest(worker) ? at - back : at - back);
        const hire = say(client, KIND.HIRE, job, [], { offer: offer.id, to: [key[worker]!] }, isHonest(worker) ? at : at - back);
        // The gang signs for its own whatever helps, for whoever may lean on it. Honest people sign what their books allow.
        if (!isHonest(client)) for (const g of ['boss', 'ally', one(gang)]) if (g !== worker && g !== client) for (const to of new Set([worker, 'cem', 'ben', one(honest)])) if (to !== g && rnd() < 0.7) say(g, KIND.PLEDGE, job, [...(to === worker ? [] : [['for', key[to]!]]), ['on', key[client]!, '1000'], ['after', rnd() < 0.8 ? '' : one(all).e.id]], { to: [key[worker]!] }, at - back);
        call(job, client, worker, hire.id, isHonest(worker) ? at : at - back);
      },
      handOn() {
        const d = one(deals.filter((x) => !x.sent));
        const s = d && eyes(d.worker).of(d.job);
        if (s?.phase !== 'hired' || s.worker !== key[d.worker] || !movesFor(s, key[d.worker]!).includes('pass')) return;
        const to = one([...honest, ...gang].filter((x) => x !== d.worker && x !== d.client));
        const offer = say(to, KIND.OFFER, d.job);
        const pass = say(d.worker, KIND.PASS, d.job, [], { prev: s.head, offer: offer.id, to: [key[to]!] }, isHonest(d.worker) ? at : Math.max(...s.history.map((e) => e.created_at), s.startedAt ?? 0));
        call(d.job, d.client, to, pass.id, isHonest(to) ? at : pass.created_at);
      },
      deliver() {
        const d = one(deals.filter((x) => !x.sent));
        if (!d) return;
        const w = eyes(d.worker);
        const s = w.of(d.job);
        if (s?.phase !== 'hired' || s.worker !== key[d.worker]) return;
        d.sent = say(d.worker, KIND.DELIVERY, d.job, w.books(key[d.worker]!, d.job).lean(), { prev: s.head }, isHonest(d.worker) ? at : Math.max(...s.history.map((e) => e.created_at), s.startedAt ?? 0));
      },
      answer() {
        const d = one(deals.filter((x) => x.sent));
        if (!d) return;
        const s = eyes(d.client).of(d.job);
        if (!s) return;
        const percent = one([0, 50, 100, 100]);
        if (isHonest(d.client)) {
          if (s.phase !== 'delivered') return;
          say(d.client, KIND.PROPOSAL, d.job, [['share', String(percent * 100)]], { prev: s.head });
          d.gave = d.gave || (s.price * percent) / 100; // what they say it is worth is what they may come to owe for it
        } else say(d.client, KIND.PROPOSAL, d.job, [['share', String(percent * 100)]], { prev: d.sent!.id }, d.sent!.created_at + Math.floor(rnd() * Math.min(at - d.sent!.created_at, 40 * HOUR)));
      },
      settle() {
        const d = one(deals.filter((x) => x.sent && isHonest(x.worker) && x.own === undefined));
        const s = d && eyes(d.worker).of(d.job);
        if (s?.phase !== 'disputed' || s.turn !== 'worker' || s.worker !== key[d!.worker]) return;
        d.own = rnd() < 0.5 ? s.clientOffer! : Math.min(10_000, s.clientOffer! + 4_000);
        say(d.worker, KIND.PROPOSAL, d.job, [['share', String(d.own)]], { prev: s.head });
      },
      hide() {
        // What came out of one job is shown to some and not to others, or any message anywhere.
        const d = one(deals);
        const some = rnd() < 0.7 && d ? all.filter((x) => ref(x.e, 'root') === d.job.id && x.e.kind !== KIND.HIRE && x.e.kind !== KIND.START) : [one(all), one(all), one(all)];
        for (const h of honest) { const away = rnd() < 0.5; for (const x of some) if (x && gang.some((g) => key[g] === x.e.pubkey)) { if (away) x.hidden.add(h); else x.hidden.delete(h); } }
      },
      reveal() { const d = one(deals); if (d) show(d.job); },
      lie() { shuffle(); },
      wait() { at += Math.floor(rnd() * 30 * HOUR); },
    };
    const names = ['begin', 'begin', 'begin', 'deliver', 'deliver', 'deliver', 'answer', 'answer', 'settle', 'hide', 'hide', 'reveal', 'lie', 'wait', 'handOn', 'handOn'];
    for (let i = 0; i < 120; i++) {
      at += 60;
      steps[one(names)]!();
      // A worker counts what was held for them, unless they never delivered or said themselves that it was worth less.
      const took = deals.reduce((sum, d) => sum + (d.sent || mine(d)?.phase === 'hired' ? d.promised * ((d.own ?? 10_000) / 10_000) : 0), 0);
      const gave = 16 + deals.reduce((sum, d) => sum + d.gave, 0);
      assert.ok(took <= gave + 1e-4, `round ${round}, step ${i}: the gang took ${took} on signed trust, and was given ${gave}`);
      most = Math.max(most, took);
      tightest = Math.min(tightest, gave - took);
    }
    const pledges = all.map((x) => parsePledge(x.e)).filter((p) => p !== undefined);
    for (const h of honest) { const { twice, missing } = chainOf(key[h]!, pledges); assert.deepEqual([twice, missing], [undefined, []], 'nobody can make an honest guarantor look like a liar'); }
  }
  assert.ok(most >= 15 && tightest <= 1, `the gang tried: it took ${most}, and came within ${tightest} of the bound`);
});
