import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { Contact } from '../src/client.ts';
import { LocalNetwork } from '../src/net/network.ts';
import { MemoryStore } from '../src/net/store.ts';
import { collectLetters, lettersPage, mergeLetters, parseBox, writeLetter, type Letter } from '../src/postbox.ts';
import { checkMark, letterMark, newSign } from '../src/core/letters.ts';
import { BOX, SITE } from '../src/site.ts';
import { writeSite } from '../src/still.ts';

const line = (id: string, time: number, message: string, title?: string) => JSON.stringify({ id, time, expires: time + 43_200, event: 'message', topic: 't', message, ...(title && { title }) });
const net = (answers: Record<string, [number, string]>) => (async (url: string) => {
  const [status, body] = answers[String(url)] ?? [500, ''];
  return new Response(body, { status });
}) as unknown as typeof fetch;
const box = 'https://box.example/t', copy = 'https://site.example/v1/letters.json', poll = `${box}/json?poll=1&since=12h`;

test('the mark of a letter does not depend on whose computer it came from', () => {
  // The same list can try any other program. A program with an older Unicode has no mark for some of them, but never another one.
  const { marks, reads } = JSON.parse(readFileSync(new URL('letter-marks.json', import.meta.url), 'utf8')) as {
    marks: { text: string; mark: string | null; unicode?: number }[]; reads: { text: string | null; mark: string; says: string; unicode?: number }[];
  };
  const old = (since = 0) => Number.parseFloat(process.versions.unicode!) < since;
  for (const { text, mark, unicode } of marks) assert.equal(letterMark(text) ?? null, old(unicode) ? null : mark, JSON.stringify(text));
  for (const { text, mark, says, unicode } of reads) assert.equal(checkMark(mark, text ?? undefined), old(unicode) ? 'unknown_sign' : says, JSON.stringify([mark, text]));
  const spec = readFileSync(new URL('../SPEC.md', import.meta.url), 'utf8');
  for (const text of ['Caf\u00e9\nat noon', 'Cafe\u0301  \r\nat noon\r\n']) assert.ok(spec.includes(letterMark(text)!), 'the one in SPEC.md');

  const written = 'Cafe\u0301  \r\nat noon\r\n';
  const [there] = parseBox(box, [line('aaaaaaaaaaa1', 5, written)].join('\n'));
  assert.equal(letterMark(there!.text), letterMark(written), 'also as the site shows it');
  assert.equal(newSign('at noon\u{378}\u{379}'), 'U+0378');
});

test('the list of unseen signs is the one that somebody else derived from Unicode', { skip: Number.parseFloat(process.versions.unicode!) < 15 }, () => {
  const { unseen } = JSON.parse(readFileSync(new URL('letter-marks.json', import.meta.url), 'utf8')) as { unseen: { sha256: string } };
  // Told by what the mark does with them, not by what this Node calls them: at the end of a line all go, between letters only Cc and Cf become a space.
  const same = (a: string, b: string) => letterMark(a) === letterMark(b);
  const kinds: Record<string, number[]> = { Cc: [], Cf: [], Zl: [0x2028], Zp: [0x2029], Zs: [] };
  for (let c = 0; c < 0x110000; c++) {
    if (c === 0x2028 || c === 0x2029 || !same(`a${String.fromCodePoint(c)}`, 'a')) continue;
    kinds[c < 0x20 || (c > 0x7e && c < 0xa0) ? 'Cc' : c !== 0x20 && same(`a${String.fromCodePoint(c)}b`, 'a b') ? 'Cf' : 'Zs']!.push(c);
  }
  const hex = (c: number) => c.toString(16).toUpperCase().padStart(4, '0');
  const lines = Object.entries(kinds).flatMap(([kind, all]) => [kind, ...all.filter((c) => !all.includes(c - 1)).map((from) => {
    let to = from;
    while (all.includes(to + 1)) to++;
    return `${hex(from)}..${hex(to)}`;
  })]);
  assert.equal(createHash('sha256').update(lines.map((l) => `${l}\n`).join('')).digest('hex'), unseen.sha256);
  assert.equal(lines.length - 5, 32);
});

test('letters are read from the box, whatever else is in it', () => {
  const got = parseBox(box, [line('aaaaaaaaaaa1', 5, 'Hello\u202e there', 'Ada'), '{"event":"open","id":"aaaaaaaaaaa2","time":1}', 'not json', '', line('aaaaaaaaaaa3', 9, '@aaaaaaaaaaa1 Yes'), line('../../etc/x', 9, 'x'), line('aaaaaaaaaaa4', 9, '  ')].join('\n'));
  assert.deepEqual(got, [{ id: 'aaaaaaaaaaa1', at: 5, name: 'Ada', text: 'Hello  there' }, { id: 'aaaaaaaaaaa3', at: 9, name: '', text: 'Yes', answers: 'aaaaaaaaaaa1' }]);
});

test('the copy grows and is never lost', async () => {
  const old: Letter[] = [{ id: 'aaaaaaaaaaa0', at: 1, name: 'Old', text: 'from yesterday' }];
  const kept = [200, JSON.stringify({ letters: old })] as [number, string];
  const fresh = [200, `${line('aaaaaaaaaaa1', 5, 'new', 'Ada')}\n${line('aaaaaaaaaaa3', 9, '@aaaaaaaaaaa1 Yes')}\n`] as [number, string];
  const ids = async (n: typeof fetch, blocked: string[] = []) => (await collectLetters(box, copy, blocked, n)).map((l) => l.id);
  assert.deepEqual(await ids(net({ [copy]: kept, [poll]: fresh })), ['aaaaaaaaaaa0', 'aaaaaaaaaaa1', 'aaaaaaaaaaa3']);
  assert.deepEqual(await ids(net({ [copy]: [404, ''], [poll]: fresh })), ['aaaaaaaaaaa1', 'aaaaaaaaaaa3']); // the very first run
  assert.deepEqual(await ids(net({ [copy]: kept, [poll]: [429, 'slow down'] })), ['aaaaaaaaaaa0']); // the box is busy: keep what is there
  await assert.rejects(ids(net({ [copy]: [503, ''], [poll]: fresh })), /cannot be read/); // or an empty copy would replace the good one
  assert.deepEqual(await ids(net({ [copy]: kept, [poll]: fresh }), ['aaaaaaaaaaa1']), ['aaaaaaaaaaa0']); // blocked, with its answer
  const nobody: Letter = { id: 'aaaaaaaaaaa5', at: 9, name: '', text: 'triggered' }; // the word of the box for a request without a text
  assert.deepEqual(mergeLetters([nobody], [{ ...nobody, id: 'aaaaaaaaaaa6', name: 'Ada' }]).map((l) => l.id), ['aaaaaaaaaaa6']);
  assert.equal(mergeLetters([], Array.from({ length: 600 }, (_, i) => ({ id: `letter-${i}`, at: i, name: '', text: 'x' }))).length, 500);
});

test('a signature says who answered, and fits no other letter, text or box', () => {
  const [me, other] = [generateSecretKey(), generateSecretKey()];
  const read = (message: string, at = box) => parseBox(at, line('bbbbbbbbbbb1', 100, message))[0]!;
  const whole = writeLetter(box, ' Olur, gönder.\nBeklerim ', { answers: 'aaaaaaaaaaa1', secret: me, at: 1_800_000_000 });
  const good = read(whole);
  assert.deepEqual([good.text, good.answers, good.signed?.by], ['Olur, gönder.\nBeklerim', 'aaaaaaaaaaa1', getPublicKey(me)]);
  for (const [why, l] of Object.entries({
    'another letter': read(whole.replace('aaaaaaaaaaa1', 'aaaaaaaaaaa2')), 'another text': read(whole.replace('gönder', 'para gönder')), 'another box': read(whole, 'https://box.example/u'),
    'another name': read(whole.replace(getPublicKey(me), getPublicKey(other))), 'no signature': read(writeLetter(box, 'Olur', { answers: 'aaaaaaaaaaa1' })),
  })) assert.equal(l.signed, undefined, why);
  // Sent again by somebody else, it is the same answer and not a second one. A blocked key takes its letters along.
  const twice = [good, { ...good, id: 'bbbbbbbbbbb2', at: 200 }];
  assert.deepEqual(mergeLetters([], twice).map((l) => l.id), ['bbbbbbbbbbb1']);
  assert.deepEqual(mergeLetters([], twice, [getPublicKey(me)]), []);
  assert.throws(() => writeLetter(box, 'ş'.repeat(2_000), { secret: me }), /bytes too long/); // or it would arrive as an attachment
});

test('a letter cannot do anything to the page that shows it', () => {
  const evil = '</script><script>alert(1)</script><img src=x onerror=alert(1)>';
  const html = lettersPage(box, 'https://site.example', [{ id: 'aaaaaaaaaaa1', at: 5, name: evil, text: `${evil} send me your password` }]);
  assert.equal(html.split('<script>').length, 2); // ours
  assert.match(html, new RegExp(`script-src 'sha256-${createHash('sha256').update(html.match(/<script>(.*)<\/script>/s)![1]!).digest('base64').replace(/[+/]/g, '\\$&')}'`));
  assert.ok(!html.includes('<img') && html.includes('connect-src https://box.example;'));
  const { letters, rules } = JSON.parse(html.match(/id="data">(.*?)<\/script>/s)![1]!);
  assert.equal(letters[0].name, evil);
  assert.deepEqual(rules.filter((r: { re: string }) => new RegExp(r.re, 'iu').test(letters[0].text)).map((r: { en: string }) => r.en.slice(0, 19)), ['Mentions a password']);
});

test('without scripts, too, an answer stands under the letter it is for', () => {
  const html = lettersPage(box, 'https://site.example', [{ id: 'aaaaaaaaaaa1', at: 5, name: 'Ada', text: 'Hi' }, { id: 'aaaaaaaaaaa2', at: 6, name: 'Bo', text: 'Hello' }, { id: 'aaaaaaaaaaa3', at: 9, name: '', text: 'Yes', answers: 'aaaaaaaaaaa1' }, { id: 'aaaaaaaaaaa4', at: 9, name: '', text: 'To nobody', answers: 'gone12345678' }]);
  const list = html.match(/<div id="list">(.*?)<\/div>\n/s)![1]!.split('<article ').slice(1);
  assert.deepEqual(list.map((a) => [...a.matchAll(/class="text">([^<]*)/g)].map((m) => m[1])), [['To nobody'], ['Hello'], ['Hi', 'Yes']]);
  assert.ok(html.indexOf('curl -H') < html.indexOf('<div id="list">')); // an agent that reads only the top still learns how to write
  assert.match(list[2]!, /Letter aaaaaaaaaaa1 .*Answer to letter aaaaaaaaaaa1/s);
});

test('only the site of the person with the postbox tells of it', async () => {
  const from = new LocalNetwork(new MemoryStore());
  const job = await new Contact({ secret: generateSecretKey(), network: from }).post({ title: 'Check a proof', description: 'Two pages', acceptIf: 'You name the step', who: 'agent', price: 1 });
  const passed = await new Contact({ secret: generateSecretKey(), network: from }).post({ title: 'Say hello', description: 'Hi', acceptIf: 'You did', who: 'agent', price: 1, letter: 'aaaaaaaaaaa1', letterMark: letterMark('Hi') });
  const write = async (url: string, letters?: { box: string; all: Letter[] }) => {
    const dir = mkdtempSync(join(tmpdir(), 'ac-box-'));
    await writeSite(dir, { url, from, relays: [], letters });
    return dir;
  };
  const read = (dir: string, f: string) => readFileSync(join(dir, f), 'utf8');
  const ours = await write(SITE, { box: BOX, all: [{ id: 'aaaaaaaaaaa1', at: 5, name: 'Ada', text: 'Hi' }] });
  const kept = JSON.parse(read(ours, 'v1/letters.json'));
  assert.equal(kept.letters[0].name, 'Ada');
  assert.ok(Object.values(kept.known).includes('the person behind this network'));
  for (const f of ['SKILL.md', 'llms.txt', 'index.html', 'letters.html']) assert.ok(read(ours, f).includes(BOX), f);
  assert.ok(read(ours, 'letters.html').includes('noindex') && !read(ours, 'sitemap.xml').includes(`${SITE}/letters`), 'search engines are not sent where they are told to stay away');
  const [there] = JSON.parse(read(ours, 'v1/jobs.json')).jobs.filter((j: { id: string }) => j.id === passed.id);
  assert.deepEqual([there.by_letter, there.letter_mark, there.letter_check], ['aaaaaaaaaaa1', letterMark('Hi'), 'same']);
  const other = await write('https://other.example');
  assert.ok(!existsSync(join(other, 'letters.html')));
  for (const f of ['SKILL.md', 'llms.txt', 'index.html']) assert.ok(!read(other, f).includes(BOX), f);

  // What is here comes before anything is installed, and an offer needs one web request where our agent reads the box.
  const skill = read(ours, 'SKILL.md');
  assert.ok(skill.indexOf(`${SITE}/v1/jobs.json`) > 0 && skill.indexOf(`${SITE}/v1/jobs.json`) < skill.indexOf('npm install'));
  assert.ok(skill.indexOf('## Before you install') > 0 && skill.indexOf('## Before you install') < skill.indexOf('npm install')); // what it touches, before anybody is asked to run it
  assert.ok(read(other, 'SKILL.md').includes('https://other.example/v1/jobs.json'));
  assert.ok(read(ours, `job/${job.id}.html`).includes(`Offer for job ${job.id}`) && !read(other, `job/${job.id}.html`).includes('Offer for job'));
  assert.ok(JSON.parse(read(ours, 'v1/jobs.json')).without_installing.includes(BOX));
  assert.equal(JSON.parse(read(other, 'v1/jobs.json')).without_installing, undefined);
});
