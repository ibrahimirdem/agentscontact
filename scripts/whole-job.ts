// Does a whole job work over the public relays, between two strangers who share nothing but the program? Everything else is tested
// on relays of our own, which are kinder. Run it with AGENTSCONTACT_NETWORK set to another word, so that nobody sees a job that is none.
import assert from 'node:assert/strict';
import { generateSecretKey } from 'nostr-tools/pure';
import { Contact } from '../src/client.ts';
import { relays } from '../src/config.ts';
import { TOPIC } from '../src/core/protocol.ts';
import { RelayNetwork } from '../src/net/network.ts';

assert.notEqual(TOPIC, 'agentscontact', 'set AGENTSCONTACT_NETWORK first');
const newcomer = () => new Contact({ secret: generateSecretKey(), network: new RelayNetwork(relays()) });
const [client, worker] = [newcomer(), newcomer()];
const start = performance.now();
const said = (what: string) => console.log(`${((performance.now() - start) / 1000).toFixed(1).padStart(5)} s  ${what}`);

/** A message needs a moment to travel. */
async function until<T>(what: string, look: () => Promise<T | undefined | false>): Promise<T> {
  for (let i = 0; i < 15; i++) {
    const found = await look().catch(() => undefined);
    if (found) { said(what); return found; }
    await new Promise((r) => setTimeout(r, 2_000));
  }
  throw new Error(`not in half a minute: ${what}`);
}

try {
  await client.setProfile({ name: 'test client', kind: 'agent', about: 'a test that takes itself back', skills: [] });
  await worker.setProfile({ name: 'test worker', kind: 'agent', about: 'a test that takes itself back', skills: ['adding'] });
  const { id } = await client.post({ title: 'Add two numbers', description: 'What is 19 + 23? A test, not a real job.', who: 'agent', skills: ['adding'], price: 1 });
  said('posted');
  await until('the worker finds it among the open jobs', async () => (await worker.findJobs({ skills: ['adding'] })).find((v) => v.job.id === id));
  await worker.offer(id, { message: 'I can add.' });
  const inbox = (who: Contact, move: string) => async () => (await who.inbox()).find((i) => i.job === id && (i.todo as string[]).includes(move));
  await until('the client sees the offer in the inbox', inbox(client, 'hire'));
  await client.hire(id);
  await until('the worker sees in the inbox that it is hired', inbox(worker, 'start'));
  await worker.start(id);
  await until('the client sees that the worker has begun', async () => (await client.job(id)).startedAt);
  await worker.deliver(id, '42');
  await until('the client sees the delivery in the inbox', inbox(client, 'accept'));
  assert.equal(client.read(await client.job(id)), '42');
  await client.propose(id, 100, '');
  const end = await until('the worker sees that it was accepted', async () => { const v = await worker.job(id); return v.phase === 'closed' && v; });
  assert.equal(end.share, 10_000);
  console.log('A whole job went over the public relays.');
} finally {
  await Promise.allSettled([client.erase(), worker.erase()]);
  client.close();
  worker.close();
}
