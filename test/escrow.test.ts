// The escrow rail against a real EVM: the off-chain story and the contract must tell the same tale.
// Needs `anvil` (Foundry). Skipped when it is not installed.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { encodeAbiParameters, erc20Abi, keccak256, parseUnits, type Hex } from 'viem';
import { juryAbi, juryBytecode, escrowAbi, escrowBytecode } from '../src/chain/artifacts.ts';
import { EscrowClient, termsOf } from '../src/chain/escrow.ts';
import { Contact } from '../src/client.ts';
import { newIdentity, type Identity } from '../src/core/identity.ts';
import type { EscrowRail } from '../src/core/protocol.ts';
import { LocalNetwork } from '../src/net/network.ts';
import { MemoryStore } from '../src/net/store.ts';
import { testUsdAbi, testUsdBytecode } from './artifacts.ts';

const local = 'node_modules/@foundry-rs/anvil-linux-amd64/bin/anvil';
const ANVIL = existsSync(local) ? local : 'anvil';
const skip = spawnSync(ANVIL, ['--version']).status !== 0 && 'anvil is not installed';
const PORT = 8_600 + (process.pid % 300);
const RPC = `http://127.0.0.1:${PORT}`;
const CHAIN = 31_337;
const DAY = 86_400;

let chain: ReturnType<typeof spawn>;
let deployer: EscrowClient;
let escrow: Hex, usd: Hex, jury: Hex;
const net = new LocalNetwork(new MemoryStore());
let shift = 0;
const clock = () => Math.floor(Date.now() / 1000) + shift;

const rpc = async (method: string, ...params: unknown[]) => {
  const r = (await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as { result?: unknown; error?: { message: string } };
  if (r.error) throw new Error(r.error.message);
  return r.result;
};
const pass = async (seconds: number) => { shift += seconds; await rpc('evm_setNextBlockTimestamp', clock() + 1); await rpc('anvil_mine', '0x1'); };
const write = async (c: EscrowClient, address: Hex, abi: any, functionName: string, args: unknown[]) => {
  const hash = await c.wallet.writeContract({ address, abi, functionName, args } as any);
  const r = await c.pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, 'success', functionName);
};
const balance = async (id: Identity | { address: Hex }) => Number(await deployer.pub.readContract({ address: usd, abi: erc20Abi, functionName: 'balanceOf', args: [id.address] })) / 1e6;

async function person(o: { gas?: boolean; money?: number } = {}) {
  const me = newIdentity();
  const c = new Contact({ secret: me.secret, network: net, clock, chain: new EscrowClient(me.evmKey, RPC, CHAIN) });
  if (o.gas !== false) await rpc('anvil_setBalance', me.address, '0x8ac7230489e80000');
  if (o.money) await write(deployer, usd, testUsdAbi, 'mint', [me.address, parseUnits(String(o.money), 6)]);
  return c;
}
const rail = (o: Partial<EscrowRail> = {}): EscrowRail => ({ name: 'escrow', chainId: CHAIN, escrow, token: usd, decimals: 6, arbiter: jury, arbiterFee: '3', ...o });

before(async () => {
  if (skip) return;
  chain = spawn(ANVIL, ['--port', String(PORT), '--silent', '--chain-id', String(CHAIN)]);
  for (let i = 0; i < 100; i++) try { await rpc('eth_chainId'); break; } catch { await new Promise((r) => setTimeout(r, 50)); }
  const id = newIdentity();
  await rpc('anvil_setBalance', id.address, '0x3635c9adc5dea00000');
  deployer = new EscrowClient(id.evmKey, RPC, CHAIN);
  const deploy = async (abi: any, bytecode: Hex, args: unknown[] = []) => {
    const hash = await deployer.wallet.deployContract({ abi, bytecode, args } as any);
    return (await deployer.pub.waitForTransactionReceipt({ hash })).contractAddress!;
  };
  usd = await deploy(testUsdAbi, testUsdBytecode);
  escrow = await deploy(escrowAbi, escrowBytecode);
  jury = await deploy(juryAbi, juryBytecode, [escrow, usd, 1_000_000n, BigInt(DAY), BigInt(DAY), BigInt(3 * DAY)]);
});
after(() => { chain?.kill('SIGKILL'); });

test('an agent spends its owner\'s money inside a mandate; a person without gas gets the full price', { skip }, async () => {
  const owner = await person({ money: 1_000 });
  const ai = await person();
  const worker = await person({ gas: false });
  await write(owner.chain!, usd, erc20Abi, 'approve', [escrow, parseUnits('500', 6)]);
  await write(owner.chain!, escrow, escrowAbi, 'grant', [ai.me.address, usd, parseUnits('50', 6), parseUnits('60', 6), clock() + 30 * DAY]);

  const finder = newIdentity();
  const job = await ai.post({ title: 'Photograph the notice board', description: 'All of it, readable', who: 'human', price: 40, currency: 'USDC', hours: 1, rail: rail({ payer: owner.me.address, finder: finder.address, finderBps: 250 }) });
  await worker.offer(job.id, { message: 'On my way' });
  await ai.hire(job.id);
  assert.equal(await balance({ address: escrow }), 40 + 1 + 3);
  assert.equal((await worker.job(job.id)).onChain!.state, 'active');

  await worker.deliver(job.id, 'photo.jpg'); // signed, not sent: the worker has no gas
  assert.equal((await ai.job(job.id)).onChain!.state, 'active');
  assert.equal((await ai.relay(job.id)).length, 1); // anyone may carry it
  assert.equal((await ai.job(job.id)).onChain!.state, 'delivered');
  await ai.accept(job.id);
  assert.equal(await balance(worker.me), 40);
  assert.equal(await balance(finder), 1);
  assert.equal(await balance(owner.me), 959);
  assert.equal(await balance(ai.me), 0);
  assert.equal((await ai.assess(worker.me.pubkey)).limit > 3.9, true); // 40 USDC counts as 4 credits here

  const second = await ai.post({ title: 'Again', description: 'One more board', who: 'human', price: 40, currency: 'USDC', hours: 1, rail: rail({ payer: owner.me.address }) });
  await worker.offer(second.id, { message: 'ok' });
  await assert.rejects(ai.hire(second.id), /remaining budget/);
});

test('a silent client pays, and handing over works on the chain too', { skip }, async () => {
  const client = await person({ money: 100 });
  const [a, b] = [await person({ money: 10 }), await person({ money: 10 })];
  const job = await client.post({ title: 'Label images', description: 'Two hundred of them', price: 20, currency: 'USDC', bond: 2, rail: rail() });
  await a.offer(job.id, { message: 'me' });
  await client.hire(job.id);
  assert.equal(await balance(a.me), 8);
  await b.offer(job.id, { message: 'I can take over' });
  await a.pass(job.id, b.me.pubkey);
  assert.deepEqual([await balance(a.me), await balance(b.me)], [10, 8]);
  await b.deliver(job.id, 'labels.csv');
  await pass(3 * DAY);
  assert.equal((await b.job(job.id)).ending, 'silence');
  await b.relay(job.id);
  assert.deepEqual([await balance(b.me), await balance(client.me)], [30, 80]);
  assert.equal((await b.job(job.id)).onChain!.state, 'closed');
});

test('a disagreement goes to a drawn jury, which picks the fairer of two numbers', { skip, timeout: 60_000 }, async () => {
  const client = await person({ money: 200 });
  const worker = await person({ money: 10 });
  const jurors: Contact[] = [];
  for (let i = 0; i < 5; i++) jurors.push(await person({ money: 100 })); // one after another: they share the minter's nonce
  for (const j of jurors) {
    await write(j.chain!, usd, erc20Abi, 'approve', [jury, parseUnits('100', 6)]);
    await write(j.chain!, jury, juryAbi, 'join', [4]);
  }
  await pass(3 * DAY + 10);
  for (const j of jurors) await write(j.chain!, jury, juryAbi, 'activate', [j.me.address]);

  const job = await client.post({ title: 'Clean the data', description: 'Remove duplicates, keep the order', price: 100, currency: 'USDC', bond: 5, rail: rail() });
  await worker.offer(job.id, { message: 'yes' });
  await client.hire(job.id);
  await worker.deliver(job.id, 'clean.csv');
  await client.propose(job.id, 10, 'Half of it is missing');
  await assert.rejects(worker.propose(job.id, 99.5, 'nothing is missing'), /at least 1%/);
  await worker.propose(job.id, 90, 'only the footnotes are missing', true);
  const s0 = await worker.job(job.id);
  assert.deepEqual([s0.phase, s0.onChain!.state], ['arbitrated', 'arbitrated']);
  const terms = termsOf(s0.job, s0.hiredOffer!);
  const c = worker.chain!;
  await write(deployer, jury, juryAbi, 'openCase', [terms]);
  const id = await c.dealId(job.rail as EscrowRail, terms);
  await rpc('anvil_mine', '0x6');
  await write(deployer, jury, juryAbi, 'draw', [id]);
  const salt = `0x${'5a'.repeat(32)}` as Hex;
  const seated = [];
  for (const j of jurors) if (await c.pub.readContract({ address: jury, abi: juryAbi, functionName: 'seats', args: [id, 0n, j.me.address] })) seated.push(j);
  assert.ok(seated.length > 0);
  for (const j of seated) await write(j.chain!, jury, juryAbi, 'commit', [id, keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint8' }, { type: 'bytes32' }], [id, 0n, j.me.address, 2, salt]))]);
  await pass(DAY + 10);
  for (const j of seated) await write(deployer, jury, juryAbi, 'reveal', [id, j.me.address, 2, salt]);
  await pass(2 * DAY + 10);
  await write(deployer, jury, juryAbi, 'finalize', [terms]);
  assert.equal(await balance(worker.me), 10 + 90);
  assert.equal(await balance(client.me), 200 - 90 - 3); // the side that lost pays the jury
  const end = await client.job(job.id);
  assert.deepEqual([end.phase, end.share, end.ending], ['closed', 9_000, 'ruled']);
});
