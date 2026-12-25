// The escrow rail: turns a job and an offer into contract terms that both sides can compute and sign.
import { sha256 } from '@noble/hashes/sha2.js';
import {
  createPublicClient, createWalletClient, defineChain, erc20Abi, http, parseUnits, toBytes, toHex, zeroAddress, zeroHash,
  type Account, type Chain, type Hex, type PublicClient, type Transport, type WalletClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { addressOf } from '../core/identity.ts';
import type { Offer } from '../core/lifecycle.ts';
import { OFFER_OPEN_FOR, type EscrowRail, type Job } from '../core/protocol.ts';
import { escrowAbi } from './artifacts.ts';

export type Terms = {
  client: Hex; worker: Hex; payer: Hex; token: Hex; arbiter: Hex; finder: Hex;
  price: bigint; workerBond: bigint; arbiterFee: bigint; finderBps: number;
  openBy: number; deliverBy: number; reviewWindow: number; replyWindow: number; rulingWindow: number;
  passable: boolean; job: Hex;
};

export const ACT = { deliver: 0, quit: 1, release: 2, object: 3, counter: 4, raise: 5, escalate: 6 } as const;
export type ActName = keyof typeof ACT;
export const STATES = ['none', 'active', 'delivered', 'disputed', 'arbitrated', 'closed'] as const;
const RULING_WINDOW = 30 * 86_400;

const address = <const N extends string>(name: N) => ({ name, type: 'address' }) as const;
const TYPES = {
  Terms: [
    address('client'), address('worker'), address('payer'), address('token'), address('arbiter'), address('finder'),
    { name: 'price', type: 'uint128' }, { name: 'workerBond', type: 'uint128' }, { name: 'arbiterFee', type: 'uint128' }, { name: 'finderBps', type: 'uint16' },
    { name: 'openBy', type: 'uint40' }, { name: 'deliverBy', type: 'uint40' },
    { name: 'reviewWindow', type: 'uint32' }, { name: 'replyWindow', type: 'uint32' }, { name: 'rulingWindow', type: 'uint32' },
    { name: 'passable', type: 'bool' }, { name: 'job', type: 'bytes32' },
  ],
  Action: [{ name: 'deal', type: 'bytes32' }, { name: 'act', type: 'uint8' }, { name: 'share', type: 'uint16' }, { name: 'data', type: 'bytes32' }, { name: 'seq', type: 'uint32' }],
  Pass: [{ name: 'deal', type: 'bytes32' }, address('next'), { name: 'seq', type: 'uint32' }],
} as const;

/** Both sides compute the same terms from the same two signed messages. Nothing is negotiated out of band. */
export function termsOf(job: Job, offer: Pick<Offer, 'worker' | 'price' | 'within' | 'at'>): Terms {
  if (job.rail.name !== 'escrow') throw new Error('not an escrow job');
  const r = job.rail;
  const units = (n: number | string) => parseUnits(String(n), r.decimals);
  const openBy = offer.at + OFFER_OPEN_FOR;
  const client = addressOf(job.client);
  return {
    client, worker: addressOf(offer.worker), payer: (r.payer as Hex) || client, token: r.token as Hex, arbiter: r.arbiter as Hex, finder: (r.finder as Hex) || zeroAddress,
    price: units(offer.price), workerBond: units(job.bond), arbiterFee: units(r.arbiterFee), finderBps: r.finderBps ?? 0,
    openBy, deliverBy: openBy + offer.within, reviewWindow: job.review, replyWindow: job.reply, rulingWindow: RULING_WINDOW,
    passable: job.passable, job: `0x${job.id}`,
  };
}

export const contentHash = (content: string): Hex => toHex(sha256(toBytes(content)));

export class EscrowClient {
  readonly account: Account;
  readonly pub: PublicClient<Transport, Chain>;
  readonly wallet: WalletClient<Transport, Chain, Account>;
  readonly chainId: number;

  constructor(evmKey: Hex, rpc: string, chainId: number) {
    this.chainId = chainId;
    const chain = defineChain({ id: chainId, name: `chain ${chainId}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
    this.account = privateKeyToAccount(evmKey);
    this.pub = createPublicClient({ chain, transport: http(rpc), pollingInterval: 500 });
    this.wallet = createWalletClient({ chain, transport: http(rpc), account: this.account });
  }

  private domain(rail: EscrowRail) {
    return { name: 'AgentsContact', version: '1', chainId: rail.chainId, verifyingContract: rail.escrow as Hex };
  }

  private at(rail: EscrowRail) {
    if (rail.chainId !== this.chainId) throw new Error(`this job settles on chain ${rail.chainId}, but the configured RPC is for chain ${this.chainId}`);
    return { address: rail.escrow as Hex, abi: escrowAbi } as const;
  }

  private async sent(hash: Hex): Promise<Hex> {
    const r = await this.pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`transaction ${hash} was reverted`);
    return hash;
  }

  signTerms(rail: EscrowRail, terms: Terms): Promise<Hex> {
    return this.wallet.signTypedData({ domain: this.domain(rail), types: { Terms: TYPES.Terms }, primaryType: 'Terms', message: terms });
  }

  async dealId(rail: EscrowRail, terms: Terms): Promise<Hex> {
    return this.pub.readContract({ ...this.at(rail), functionName: 'hashTerms', args: [terms] });
  }

  async deal(rail: EscrowRail, terms: Terms) {
    const d = await this.pub.readContract({ ...this.at(rail), functionName: 'deals', args: [await this.dealId(rail, terms)] });
    return { ...d, state: STATES[d.state]! };
  }

  /** Allow the escrow to take exactly what this deal needs from my account. */
  async allow(rail: EscrowRail, amount: bigint) {
    if (amount === 0n) return;
    const token = { address: rail.token as Hex, abi: erc20Abi } as const;
    const have = await this.pub.readContract({ ...token, functionName: 'allowance', args: [this.account.address, rail.escrow as Hex] });
    if (have < amount) await this.sent(await this.wallet.writeContract({ ...token, functionName: 'approve', args: [rail.escrow as Hex, amount] }));
  }

  locked(t: Terms) { return t.price + (t.price * BigInt(t.finderBps)) / 10_000n + t.arbiterFee; }

  async open(rail: EscrowRail, terms: Terms, workerSig: Hex): Promise<Hex> {
    if (terms.payer.toLowerCase() === this.account.address.toLowerCase()) await this.allow(rail, this.locked(terms));
    const { request } = await this.pub.simulateContract({ ...this.at(rail), account: this.account, functionName: 'open', args: [terms, '0x', workerSig] });
    return this.sent(await this.wallet.writeContract(request));
  }

  /** Sign a move so that anyone can carry it to the chain. The signer needs no gas. */
  async signAct(rail: EscrowRail, terms: Terms, act: ActName, share = 0, data: Hex = zeroHash) {
    const deal = await this.dealId(rail, terms);
    const { seq } = await this.deal(rail, terms);
    const sig = await this.wallet.signTypedData({ domain: this.domain(rail), types: { Action: TYPES.Action }, primaryType: 'Action', message: { deal, act: ACT[act], share, data, seq } });
    return { seq, sig };
  }

  async act(rail: EscrowRail, terms: Terms, act: ActName, share = 0, data: Hex = zeroHash, sig: Hex = '0x'): Promise<Hex> {
    const { request } = await this.pub.simulateContract({ ...this.at(rail), account: this.account, functionName: 'act', args: [terms, ACT[act], share, data, sig] });
    return this.sent(await this.wallet.writeContract(request));
  }

  async signPass(rail: EscrowRail, terms: Terms, next: Hex, seq: number): Promise<Hex> {
    const deal = await this.dealId(rail, terms);
    return this.wallet.signTypedData({ domain: this.domain(rail), types: { Pass: TYPES.Pass }, primaryType: 'Pass', message: { deal, next, seq } });
  }

  async pass(rail: EscrowRail, terms: Terms, next: Hex, nextSig: Hex): Promise<Hex> {
    const { request } = await this.pub.simulateContract({ ...this.at(rail), account: this.account, functionName: 'pass', args: [terms, next, '0x', nextSig] });
    return this.sent(await this.wallet.writeContract(request));
  }

  async poke(rail: EscrowRail, terms: Terms): Promise<Hex> {
    const { request } = await this.pub.simulateContract({ ...this.at(rail), account: this.account, functionName: 'poke', args: [terms] });
    return this.sent(await this.wallet.writeContract(request));
  }

  async hasGas() { return (await this.pub.getBalance({ address: this.account.address })) > 0n; }
}
