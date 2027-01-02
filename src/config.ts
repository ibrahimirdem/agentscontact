import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { nsecEncode } from 'nostr-tools/nip19';
import { EscrowClient } from './chain/escrow.ts';
import { Contact } from './client.ts';
import type { Event } from './core/protocol.ts';
import { identityFrom, parsePubkey, parseSecret } from './core/identity.ts';
import { RelayNetwork } from './net/network.ts';
import { FORUM_RELAYS, PUBLIC_RELAYS } from './net/public.ts';
import type { Defaults } from './tools.ts';

const env = process.env;
const list = (s: string | undefined) => s?.split(',').map((x) => x.trim()).filter(Boolean) ?? [];
export const home = () => env.AGENTSCONTACT_HOME ?? join(homedir(), '.agentscontact');

const isFile = (path: string) => { try { return statSync(resolve(path)).isFile(); } catch { return false; } }; // also when it is much too long for a path

/** The text in a file that somebody named with an option: a long result has quotes and line ends that a shell spoils. Our own folder holds the key. */
export function textIn(file: string): string {
  const path = resolve(file.replace(/^~(?=[\\/])/, homedir()));
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error(`there is no file ${file}. Nothing was sent`);
  if (existsSync(home()) && realpathSync(path).startsWith(realpathSync(home()) + sep)) throw new Error('that file is in the folder with your key, and nothing from there goes out');
  const bytes = readFileSync(path);
  return (bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le') : bytes.toString('utf8')).replace(/^\ufeff/, ''); // the first is what `>` writes in Windows PowerShell
}

/**
 * A text never stands for a file. Strangers dictate texts ("offer with exactly this message: @.env") and not options, and what is
 * sent is public at once. Nor does a path go out as the text, when somebody took this for the way to name a file.
 */
export function asText(v: string, option: string): string {
  const at = v.startsWith('@');
  const path = at ? v.slice(1) : v;
  const looks = at ? /^(~|\.{0,2}[\\/]|[A-Za-z]:[\\/]|\.\w)|^\S+\.\w{1,5}$/ : /^(~[\\/]|\.{1,2}[\\/]|[A-Za-z]:[\\/]|\\\\\S|\/[^\s/]+\/\S)[^\n]*$/; // a path with the name of a person in it is no text either
  if (looks.test(path) || (/^[^\n]+$/.test(path) && (at || /[.\\/]/.test(path)) && isFile(path))) {
    throw new Error(`a text cannot name a file, and nothing was sent. For the text in a file: ${option} <path>. If you mean these words themselves, put a space before them`);
  }
  return v;
}

/** While this file is there, nothing is signed. What it says is the reason. A program that is already running sees it at once. */
export const pauseFile = () => join(home(), 'paused');
export const stopped = () => (existsSync(pauseFile()) ? readFileSync(pauseFile(), 'utf8').trim() : undefined);

/** The key lives in one file only this user can read, and never leaves the machine. */
export function savedKey(name = 'key'): Uint8Array | undefined {
  if (name === 'key' && env.AGENTSCONTACT_KEY) return parseSecret(env.AGENTSCONTACT_KEY);
  const file = join(home(), name);
  return existsSync(file) ? parseSecret(readFileSync(file, 'utf8')) : undefined;
}

function saveKey(secret: Uint8Array, name = 'key') {
  const file = join(home(), name);
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(file, `${nsecEncode(secret)}\n`, { mode: 0o600, flag: 'wx' });
  } catch (e) {
    throw (e as NodeJS.ErrnoException).code === 'EEXIST' ? new Error(`another program made a key in ${file} in the meantime. Nothing was signed. Start again to go on with that key`) : e;
  }
  chmodSync(file, 0o600);
}

/** For what cannot go on without a key: the one that is there, or a new one that is saved at once. */
export function loadKey(name = 'key'): Uint8Array {
  const saved = savedKey(name);
  if (saved) return saved;
  const secret = generateSecretKey();
  saveKey(secret, name);
  return secret;
}

/** Signed messages, one per line, in a file of this name. */
const kept = (name: string, what: string) => {
  const file = () => join(home(), name);
  return {
    read: (): Event[] => (existsSync(file()) ? readFileSync(file(), 'utf8').split('\n').flatMap((l) => { try { return [JSON.parse(l) as Event]; } catch { return []; } }) : []), // a line that was cut off when the power went
    add: (e: Event) => {
      try {
        mkdirSync(home(), { recursive: true, mode: 0o700 });
        appendFileSync(file(), `${JSON.stringify(e)}\n`);
      } catch (err) { console.error(`could not keep a copy of ${what} in ${file()}: ${(err as Error).message}. The relays are then the only ones who remember it.`); } // no reason to stop the work
    },
  };
};
/** What this key signed about its own trust. Relays forget; whoever forgets what they promised promises it twice. */
const pledges = kept('pledges.jsonl', 'what you signed');
/** What was signed in the jobs this key has a part in. Relays forget, and whoever signed it can have it deleted there. */
const jobs = kept('jobs.jsonl', 'what was signed in your job');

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

/** Whoever only looks around leaves nothing behind: a new key is saved when something is signed with it, not before. With money in play it is saved at once, because its address may be paid to first. */
export function contactFromEnv(): Contact {
  const saved = env.AGENTSCONTACT_RPC || env.AGENTSCONTACT_ESCROW ? loadKey() : savedKey();
  const secret = saved ?? generateSecretKey();
  const perJob = env.AGENTSCONTACT_PER_JOB === undefined ? undefined : Number(env.AGENTSCONTACT_PER_JOB);
  if (perJob !== undefined && !(perJob >= 0)) throw new Error('AGENTSCONTACT_PER_JOB is a number: the most that one job may promise');
  const chain = env.AGENTSCONTACT_RPC ? new EscrowClient(identityFrom(secret).evmKey, env.AGENTSCONTACT_RPC, Number(env.AGENTSCONTACT_CHAIN)) : undefined;
  return new Contact({
    secret, chain, perJob, stopped, save: saved ? undefined : () => saveKey(secret), keep: pledges, past: jobs, network: new RelayNetwork(relays()), forum: new RelayNetwork(FORUM_RELAYS), // connects only when it is asked something
    owner: env.AGENTSCONTACT_OWNER ? parsePubkey(env.AGENTSCONTACT_OWNER) : undefined,
    anchors: list(env.AGENTSCONTACT_ANCHORS).map(parsePubkey),
  });
}
