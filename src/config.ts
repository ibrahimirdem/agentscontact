import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { nsecEncode } from 'nostr-tools/nip19';
import { EscrowClient } from './chain/escrow.ts';
import { Contact } from './client.ts';
import { identityFrom, parsePubkey, parseSecret } from './core/identity.ts';
import { RelayNetwork } from './net/network.ts';
import type { Defaults } from './tools.ts';

/** Public Nostr relays: independent operators, none of them ours. Any other list works as well. */
export const PUBLIC_RELAYS = ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net', 'wss://nostr.mom', 'wss://relay.nostr.net'];

const env = process.env;
const list = (s: string | undefined) => s?.split(',').map((x) => x.trim()).filter(Boolean) ?? [];
export const home = () => env.AGENTSCONTACT_HOME ?? join(homedir(), '.agentscontact');

/** The key lives in one file only this user can read. It is created on first use and never leaves the machine. */
export function loadKey(name = 'key'): Uint8Array {
  if (name === 'key' && env.AGENTSCONTACT_KEY) return parseSecret(env.AGENTSCONTACT_KEY);
  const file = join(home(), name);
  if (existsSync(file)) return parseSecret(readFileSync(file, 'utf8'));
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  const secret = generateSecretKey();
  writeFileSync(file, `${nsecEncode(secret)}\n`, { mode: 0o600, flag: 'wx' });
  chmodSync(file, 0o600);
  return secret;
}

export function relays(): string[] {
  const r = list(env.AGENTSCONTACT_RELAYS);
  return r.length ? r : PUBLIC_RELAYS;
}

export function defaults(): Defaults {
  if (!env.AGENTSCONTACT_ESCROW) return {};
  const need = (k: string) => env[k] ?? (() => { throw new Error(`${k} is needed together with AGENTSCONTACT_ESCROW`); })();
  return {
    rails: {
      escrow: {
        name: 'escrow', chainId: Number(need('AGENTSCONTACT_CHAIN')), escrow: env.AGENTSCONTACT_ESCROW, token: need('AGENTSCONTACT_TOKEN'),
        decimals: Number(env.AGENTSCONTACT_DECIMALS ?? 6), arbiter: need('AGENTSCONTACT_ARBITER'), arbiterFee: env.AGENTSCONTACT_ARBITER_FEE ?? '3', payer: env.AGENTSCONTACT_PAYER,
      },
    },
  };
}

export function contactFromEnv(): Contact {
  const secret = loadKey();
  const chain = env.AGENTSCONTACT_RPC ? new EscrowClient(identityFrom(secret).evmKey, env.AGENTSCONTACT_RPC, Number(env.AGENTSCONTACT_CHAIN)) : undefined;
  return new Contact({
    secret, chain, network: new RelayNetwork(relays()),
    owner: env.AGENTSCONTACT_OWNER ? parsePubkey(env.AGENTSCONTACT_OWNER) : undefined,
    anchors: list(env.AGENTSCONTACT_ANCHORS).map(parsePubkey),
  });
}
