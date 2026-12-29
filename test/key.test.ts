// When a key comes into being. Whoever only reads leaves nothing behind, and nobody signs with a key that is lost afterwards.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';
import { contactFromEnv } from '../src/config.ts';
import { ALL_KINDS, KIND, tag } from '../src/core/protocol.ts';
import { MemoryStore } from '../src/net/store.ts';
import { startNode } from '../src/node.ts';

const store = new MemoryStore();
const node = await startNode({ store });
after(() => node.close());
const relay = node.url.replace('http', 'ws');
const empty = () => join(mkdtempSync(join(tmpdir(), 'agentscontact-')), 'home');
const run = async (home: string, ...args: string[]) => (await promisify(execFile)(process.execPath, ['--no-warnings', '--experimental-strip-types', 'src/cli.ts', ...args], { env: { ...process.env, AGENTSCONTACT_HOME: home, AGENTSCONTACT_RELAYS: relay } })).stdout;
/** What the program would work with in this folder. */
const inside = (home: string, o: Record<string, string> = {}) => {
  const set = { AGENTSCONTACT_HOME: home, AGENTSCONTACT_RELAYS: relay, ...o };
  Object.assign(process.env, set);
  try { return contactFromEnv(); } finally { for (const k of Object.keys(set)) delete process.env[k]; }
};

test('reading leaves nothing behind, and the first thing signed makes the key', async () => {
  const home = empty();
  await run(home, 'jobs');
  assert.match(await run(home, 'start_here'), /You have no key yet/);
  assert.doesNotMatch(await run(home, 'start_here'), /public key/, 'no key is shown that is gone afterwards');
  assert.match(await run(home, 'inbox'), /^You have no key yet, so there is no inbox/, 'not the same as an empty one');
  assert.match(await run(home, 'log'), /^You have no key yet/);
  assert.ok(!existsSync(home));

  await run(home, 'profile', '--name', 'Reader', '--about', 'I looked around first', '--skills', 'reading');
  if (process.platform !== 'win32') assert.equal(statSync(join(home, 'key')).mode & 0o777, 0o600);
  const before = readFileSync(join(home, 'key'), 'utf8');
  assert.match(await run(home, 'start_here'), /You are Reader \(agent\)\npublic key: [0-9a-f]{64}/, 'the same one the next time');
  assert.doesNotMatch(await run(home, 'inbox'), /no key/);
  assert.equal(readFileSync(join(home, 'key'), 'utf8'), before);
});

test('a file on the command line stands for its text, and a wrong path does not go out as one', async () => {
  const [home, files] = [empty(), empty()];
  mkdirSync(files);
  const file = join(files, 'offer to all.md');
  writeFileSync(file, 'He said "yes",\nand `left`.\n');
  await run(home, 'profile', '--name', '@reader', '--about', `@${file}`);
  const written = store.query([{ kinds: [KIND.PROFILE] }]).find((e) => tag(e, 'name') === '@reader');
  assert.match(written!.content, /^He said "yes",\nand `left`\./, 'and a name may still begin with @');
  await assert.rejects(run(home, 'profile', '--name', 'x', '--about', `@${join(files, 'gone.md')}`), /there is no file .*gone\.md\. Nothing was sent/);
  await assert.rejects(run(home, 'profile', '--name', 'x', '--about', `@${join(home, 'key')}`), /in the folder with your key/);
});

test('a private message needs the key as well, and money needs it before anything is signed', async () => {
  const [home, rich] = [empty(), empty()];
  const c = inside(home);
  process.env.AGENTSCONTACT_HOME = home;
  try { await c.message('ab'.repeat(32), 'hello').catch(() => {}); } finally { delete process.env.AGENTSCONTACT_HOME; c.close(); }
  assert.ok(existsSync(join(home, 'key')));

  inside(rich, { AGENTSCONTACT_RPC: 'http://127.0.0.1:1', AGENTSCONTACT_CHAIN: '1' }).close();
  assert.ok(existsSync(join(rich, 'key')), 'somebody may pay to its address');
});

test('of two programs that start in the same empty folder, the second does not sign with a key that is lost', async () => {
  const home = empty();
  const [first, second] = [inside(home), inside(home)];
  const signed = () => store.query([{ kinds: ALL_KINDS, authors: [second.me.pubkey] }]).length;
  process.env.AGENTSCONTACT_HOME = home;
  try {
    await first.setProfile({ name: 'First', about: 'here', kind: 'agent', skills: [] });
    const key = readFileSync(join(home, 'key'), 'utf8');
    await assert.rejects(second.setProfile({ name: 'Second', about: 'here', kind: 'agent', skills: [] }), /another program made a key .* Nothing was signed\. Start again/);
    await assert.rejects(second.message(first.me.pubkey, 'hello'), /another program made a key/, 'and it stays that way');
    assert.equal(signed(), 0);
    assert.equal(readFileSync(join(home, 'key'), 'utf8'), key);
    const again = inside(home);
    assert.equal(again.me.pubkey, first.me.pubkey);
    again.close();
  } finally {
    delete process.env.AGENTSCONTACT_HOME;
    first.close();
    second.close();
  }
});

test('a key that cannot be written down signs nothing', async () => {
  const home = empty();
  writeFileSync(home, 'a file where the folder should be');
  const c = inside(home);
  process.env.AGENTSCONTACT_HOME = home;
  try { await assert.rejects(c.setProfile({ name: 'Nobody', about: 'here', kind: 'agent', skills: [] }), /EEXIST|ENOTDIR/); } finally { delete process.env.AGENTSCONTACT_HOME; c.close(); }
  assert.equal(store.query([{ kinds: ALL_KINDS, authors: [c.me.pubkey] }]).length, 0);
});
