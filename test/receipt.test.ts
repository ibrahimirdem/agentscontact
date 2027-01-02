import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { finalizeEvent } from 'nostr-tools/pure';
import { Contact } from '../src/client.ts';
import { newIdentity } from '../src/core/identity.ts';
import { reduce } from '../src/core/lifecycle.ts';
import { jobTemplate, KIND, parseJob, threadTemplate, type Event, type Job, type JobDraft } from '../src/core/protocol.ts';
import { readReceipt, receipt, writeReceipt } from '../src/core/receipt.ts';
import { LocalNetwork } from '../src/net/network.ts';
import { MemoryStore } from '../src/net/store.ts';
import { tellReceipt } from '../src/tools.ts';

const T0 = 1_800_000_000;
const DAY = 86_400;
const [client, worker, other] = [newIdentity(), newIdentity(), newIdentity()];
const post = (d: Partial<JobDraft> = {}) => parseJob(finalizeEvent(jobTemplate({ title: 'Çeviri', description: 'İki sayfa', price: 4, ...d }, T0), client.secret))!;
const say = (who: typeof client, job: Job, kind: number, at: number, tags: string[][] = [], o: { prev?: Event; offer?: Event; content?: string } = {}) =>
  finalizeEvent(threadTemplate(kind, job, { prev: o.prev?.id, offer: o.offer?.id, tags, content: o.content, at: T0 + at }), who.secret);
const share = (n: number) => [['share', String(n * 100)]];

function delivered(d: Partial<JobDraft> = {}) {
  const job = post(d);
  const offer = say(worker, job, KIND.OFFER, 10);
  const hire = say(client, job, KIND.HIRE, 20, [['p', worker.pubkey]], { offer });
  const start = say(worker, job, KIND.START, 30, [], { prev: hire });
  const delivery = say(worker, job, KIND.DELIVERY, 100, [], { prev: hire, content: 'bitti ✓' });
  return { job, offer, hire, start, delivery, all: [offer, hire, start, delivery] };
}
const check = (job: Job, events: Event[]) => readReceipt(writeReceipt(receipt(job, events)))[0]!;

test('a receipt holds what decided the job, and leads whoever reads it to the same end', () => {
  const { job, delivery, all } = delivered();
  const yes = say(client, job, KIND.PROPOSAL, 200, share(100), { prev: delivery });
  const noise = [say(other, job, KIND.OFFER, 12), say(other, job, KIND.PROPOSAL, 210, share(0), { prev: delivery })];
  const text = writeReceipt(receipt(job, [...all, yes, ...noise].reverse()));
  assert.deepEqual(text.split('\n').map((l) => JSON.parse(l).id), [job.event, ...all, yes].map((e) => e.id));
  assert.match(text, /^[\x20-\x7e\n]*$/); // a console with another code page cannot spoil it
  const [r] = readReceipt(text);
  assert.deepEqual([r!.state.ending, r!.state.share, r!.state.worker, r!.strangers, r!.gaps], ['accepted', 10_000, worker.pubkey, 0, 0]);
  const said = tellReceipt(r!);
  assert.match(said, /signed that the work is worth 100% of the price\. From the hire/);
  assert.match(said, /does not show that they belong to different people, that the work was good, or that the dates are true/);
  assert.match(said, /That is an answer about the work and no payment\. Credit is not a coin: nothing was handed over/);
  assert.match(said, /Nobody signed here that the job may be published anywhere else\./);
  assert.doesNotMatch(said, /acts for/);
  assert.match(said, /bitti ✓/);
});

test('an owner who is only named has not agreed to anything', () => {
  const { job, delivery, all } = delivered({ owner: other.pubkey });
  assert.match(tellReceipt(check(job, [...all, say(client, job, KIND.PROPOSAL, 200, share(100), { prev: delivery })])), new RegExp(`says that it acts for ${other.pubkey}\\. This file does not show that they agreed`));
});

test('silence is never read as a yes, however old the file is', () => {
  const { job, delivery, all } = delivered();
  assert.equal(reduce(job, all, T0 + 30 * DAY).ending, 'silence');
  const paid = say(worker, job, KIND.END, 20 * DAY, [['reason', 'paid']], { prev: delivery }); // the worker can move the clock of the file, not what it says
  for (const events of [all, [...all, paid]]) {
    const said = tellReceipt(check(job, events));
    assert.match(said, /No answer of the client is in this file\. That is not a yes/);
    assert.doesNotMatch(said, /is worth|accepted|an answer about the work/);
  }
});

test('without the offer a yes shows what the client says about the work, and not what was agreed', () => {
  const { job, delivery, all } = delivered();
  const yes = say(client, job, KIND.PROPOSAL, 200, share(100), { prev: delivery });
  for (const left of [[KIND.OFFER], [KIND.OFFER, KIND.START]]) {
    const [r] = readReceipt(writeReceipt(receipt(job, [...all, yes]).filter((e) => !left.includes(e.kind as never)))); // taken out of the file, as by whoever carries it
    assert.deepEqual([r!.state.ending, r!.state.worker, r!.gaps, r!.strangers], [undefined, undefined, 1, 0], 'nothing counts, and nobody is taken for a stranger');
    const said = tellReceipt(r!);
    assert.match(said, /as it was posted\n[^]*handed in:[^]*the offer that it takes is not in this file\. So it does not show what was agreed[^]*signed 100% of the price\. That is what they say about the work, and no proof of the terms/);
    assert.doesNotMatch(said, /is worth 100%\.|anybody was hired|an answer about the work/);
    assert.match(said, /client hired someone \(does not count: it names an offer that is not in this file\)\n/);
    assert.match(said, /worker handed in \(does not count: without that offer, nobody was hired by the rules\)\n/);
  }
  assert.doesNotMatch(tellReceipt(readReceipt(writeReceipt(receipt(job, all).filter((e) => e.kind !== KIND.OFFER)))[0]!), /also signed/);
  const noise = say(other, job, KIND.DELIVERY, 90, [], { prev: all[1]! });
  assert.equal(readReceipt(writeReceipt([job.event, ...all.slice(1), noise]))[0]!.strangers, 1, 'only whoever is named by the hire is shown');
  const second = say(client, job, KIND.HIRE, 250, [['p', other.pubkey]], { prev: yes, offer: noise });
  assert.match(tellReceipt(readReceipt(writeReceipt([job.event, ...all, yes, second]))[0]!), /The client signed that the work is worth 100%/, 'a hire too many takes nothing from a whole record');
  const early = say(client, job, KIND.HIRE, 5, [['p', worker.pubkey]], { offer: all[0]! });
  assert.match(tellReceipt(readReceipt(writeReceipt([job.event, all[0]!, early]))[0]!), /does not show that anybody was hired/, 'the offer is there, and came after the hire');
  const direct = delivered({ currency: 'EUR', rail: { name: 'direct', how: 'transfer' } });
  const end = say(client, direct.job, KIND.PROPOSAL, 200, share(100), { prev: direct.delivery });
  const paid = say(worker, direct.job, KIND.END, 300, [['reason', 'paid']], { prev: end });
  assert.match(tellReceipt(readReceipt(writeReceipt([direct.job.event, direct.hire, direct.delivery, end, paid]))[0]!), /The worker signed that the payment arrived/);
  // Signed before the end, and by someone who handed the job on.
  const open = post({ currency: 'EUR', rail: { name: 'direct', how: 'transfer' }, passable: true });
  const offer = say(worker, open, KIND.OFFER, 10);
  const hire = say(client, open, KIND.HIRE, 20, [], { offer });
  const got = say(worker, open, KIND.END, 30, [['reason', 'received']], { prev: hire });
  const next = say(other, open, KIND.OFFER, 40);
  const pass = say(worker, open, KIND.PASS, 50, [], { prev: hire, offer: next });
  const done = say(other, open, KIND.DELIVERY, 100, [], { prev: pass });
  const tellAll = (more: Event[]) => tellReceipt(readReceipt(writeReceipt(receipt(open, [offer, hire, got, next, pass, done, ...more])))[0]!);
  const who = `worker ${worker.pubkey.slice(0, 8)}`;
  assert.match(tellAll([]), new RegExp(`${who} signed that the money arrived\n[^]*The payment arrived with ${who}, who signed that, and who handed the job on\\. The worker has not signed here that it reached them\\.`));
  const late = say(worker, open, KIND.END, 105, [['reason', 'received']], { prev: hire });
  assert.match(tellReceipt(readReceipt(writeReceipt(receipt(open, [offer, hire, next, pass, done, late])))[0]!), new RegExp(`arrived with ${who}, who signed that only after the worker had begun, and who handed the job on`));
  assert.match(tellAll([say(other, open, KIND.END, 110, [['reason', 'received']], { prev: pass })]), /\nThe worker signed that the payment arrived\./);
});

test('without the hire nobody was hired, and the file says that it is what is missing', () => {
  const { job, delivery, all } = delivered();
  const yes = say(client, job, KIND.PROPOSAL, 200, share(100), { prev: delivery });
  const read = (events: Event[]) => readReceipt(writeReceipt([job.event, ...events]))[0]!;
  const [offer] = all;
  const cut = read([...all, yes].filter((e) => e.kind !== KIND.HIRE));
  assert.deepEqual([cut.unhired, cut.state.phase, cut.state.worker, cut.lines.filter((l) => l.event.pubkey === worker.pubkey).length], [true, 'open', undefined, 0]);
  assert.match(tellReceipt(cut), /client said it is worth 100% \(does not count: the hire before it is not in this file\)/);
  assert.match(tellReceipt(cut), /the hire that they name is not in this file\. So it does not show that they were hired[^]*\d more messages in this file \(1 offer, [^)]*1 delivery\) have no part/);
  for (const events of [[], [offer!], [yes]]) assert.match(tellReceipt(read(events)), /\nThis file does not show that anybody was hired\./, 'nobody signed work here');
  const early = say(client, job, KIND.HIRE, 5, [['p', worker.pubkey]], { offer: offer! });
  assert.match(tellReceipt(read([early, offer!, say(worker, job, KIND.START, 30, [], { prev: early })])), /\nThis file does not show that anybody was hired\./, 'the hire is there, and came before the offer');
  const noise = say(other, job, KIND.DELIVERY, 90, [], { prev: yes });
  assert.equal(read([...all, noise]).unhired, undefined, 'a stranger takes nothing from a whole record');
});

test('an objection cannot be left out between the hire and a later yes', () => {
  const { job, delivery, all } = delivered();
  const no = say(client, job, KIND.PROPOSAL, 200, share(30), { prev: delivery });
  const yes = say(client, job, KIND.PROPOSAL, 400, share(100), { prev: no });
  assert.match(tellReceipt(check(job, [...all, no])), /the client signed 30% of the price, and the worker asks for 100%/);
  assert.equal(check(job, [...all, no, yes]).state.ending, 'accepted');
  const cut = check(job, [...all, yes]);
  assert.equal(cut.gaps, 1);
  const unbegun = check(job, [...all.filter((e) => e.kind !== KIND.START), no, yes]);
  assert.deepEqual([unbegun.gaps, unbegun.state.ending, unbegun.state.startedAt], [0, 'accepted', delivery.created_at]); // a start leaves no gap, and the text says so
  assert.match(tellReceipt(unbegun), /none between them is missing here, apart from a start/);
  assert.match(tellReceipt(cut), /client said it is worth 100% \(does not count: it names a message that is not in this file\)[^]*This file holds no yes\.[^]*1 of these messages names one that is not in this file, so a part is missing/);
});

test('an answer that came too late and two answers to the same message are shown', () => {
  const { job, delivery, all } = delivered();
  const late = say(client, job, KIND.PROPOSAL, 5 * DAY, share(50), { prev: delivery });
  assert.match(tellReceipt(check(job, [...all, late])), /client said it is worth 50%, after the job had closed by itself\n[^]*signed only after the job had closed by itself that it was worth 50% of the price\. That is no yes/);
  assert.match(tellReceipt(check(job, [...all, late, say(client, job, KIND.PROPOSAL, 6 * DAY, share(100), { prev: late })])), /worth 50%, after the job had closed by itself\n[^\n]*worth 100%, after the job had closed by itself\n[^]*worth 100% of the price, after the job had closed by itself\./);
  const [no, yes] = [say(client, job, KIND.PROPOSAL, 200, share(30), { prev: delivery }), say(client, job, KIND.PROPOSAL, 210, share(100), { prev: delivery })];
  assert.match(tellReceipt(check(job, [...all, no, yes])), /client said it is worth 30% \(does not count: they signed something else in answer to the same message, and that counts\)\n[^]*WARNING: client signed two different answers/);

  // A bare "does not count" is lost when somebody sums the file up, so each of them has its reason.
  const after = say(client, job, KIND.PROPOSAL, 300, share(20), { prev: yes });
  assert.match(tellReceipt(check(job, [...all, yes, after])), /client said it is worth 20% \(does not count: the job was over by then\)\n/);
  const rushed = say(worker, job, KIND.PROPOSAL, 150, share(100), { prev: delivery });
  assert.match(tellReceipt(check(job, [...all, rushed, yes])), /worker said it is worth 100% \(does not count: by the rules, they could not say this at that point\)\n/);
});

test('a job that was handed on keeps everybody who had it, and pledges stay out', () => {
  const job = post({ passable: true });
  const offer = say(worker, job, KIND.OFFER, 10);
  const hire = say(client, job, KIND.HIRE, 20, [], { offer });
  const start = say(worker, job, KIND.START, 30, [], { prev: hire });
  const second = say(other, job, KIND.OFFER, 40);
  const pass = say(worker, job, KIND.PASS, 50, [], { prev: hire, offer: second });
  const begun = say(other, job, KIND.START, 60, [], { prev: pass });
  const delivery = say(other, job, KIND.DELIVERY, 100, [], { prev: pass });
  const yes = say(client, job, KIND.PROPOSAL, 200, share(100), { prev: delivery });
  const all = [offer, hire, start, second, pass, begun, delivery, yes];
  const pledge = say(client, job, KIND.PLEDGE, 25);
  assert.deepEqual(receipt(job, [...all, pledge]).map((e) => e.id), [job.id, ...all.map((e) => e.id)]);
  const r = check(job, all);
  assert.deepEqual([r.state.worker, r.state.ending, r.lines.every((l) => l.counts)], [other.pubkey, 'accepted', true]);
  assert.match(tellReceipt(r), new RegExp(`worker ${worker.pubkey.slice(0, 8)}: ${worker.pubkey}`));
});

test('a file with a changed word is refused, and two files make one', () => {
  const [a, b] = [delivered(), delivered({ title: 'Another' })];
  const texts = [a, b].map((x) => writeReceipt(receipt(x.job, x.all)));
  assert.deepEqual(readReceipt(texts.join('\n')).map((r) => r.state.job.id), [a.job.id, b.job.id]);
  assert.throws(() => readReceipt(texts[0]!.replace('bitti', 'durdu')), /line 5 is not what its author signed/);
  assert.throws(() => readReceipt(`${texts[0]}\nhello`), /line 6 is not a message/);
  assert.throws(() => readReceipt(`${texts[0]}\nnull`), /line 6 is not what/);
  assert.throws(() => readReceipt(texts[0]!.split('\n').slice(1).join('\n')), /no job in this file/);
});

test('the program writes a receipt only for work, and checks one without a relay and without a key', async () => {
  let clock = T0;
  const network = new LocalNetwork(new MemoryStore());
  const [c, w] = [client, worker].map((i) => new Contact({ secret: i.secret, network, clock: () => (clock += 10) })) as [Contact, Contact];
  const { id } = await c.post({ title: 'Count', description: 'The words of a poem', price: 1 });
  await w.offer(id, { message: 'I can' });
  await c.hire(id, (await c.job(id)).offers[0]!.id);
  await w.start(id);
  await assert.rejects(c.receipt(id), /nothing was handed in/);
  await w.deliver(id, 'Twelve');
  await c.accept(id, 'thanks');
  const folder = mkdtempSync(join(tmpdir(), 'receipt-'));
  const text = writeReceipt(await new Contact({ secret: other.secret, network }).receipt(id)); // anybody can make one, not only the two
  const file = (name: string, data: Buffer) => { writeFileSync(join(folder, name), data); return join(folder, name); };
  for (const f of [file('a', Buffer.from(text)), file('b', Buffer.from(`\uFEFF${text.replaceAll('\n', '\r\n')}\r\n`, 'utf16le'))]) { // the second as Windows PowerShell writes it
    const out = execFileSync(process.execPath, ['src/cli.ts', 'receipt', '--check', f], { env: { ...process.env, HOME: folder, USERPROFILE: folder, AGENTSCONTACT_HOME: folder, AGENTSCONTACT_RELAYS: 'ws://127.0.0.1:1' }, encoding: 'utf8' });
    assert.match(out, /signed that the work is worth 100% of the price/);
  }
  assert.deepEqual(readdirSync(folder).sort(), ['a', 'b']);
});
