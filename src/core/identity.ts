// One 32-byte secret is the whole identity: it signs messages on Nostr and money on any EVM chain.
// Nostr keys are x-only (the even-y point is implied), so an account's address can be computed by
// anyone from its public key alone. There is no registry to look up and nothing to link.
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import * as nip19 from 'nostr-tools/nip19';
import { publicKeyToAddress } from 'viem/utils';
import { bytesToHex, hexToBytes, type Hex } from 'viem';

export type Identity = { secret: Uint8Array; pubkey: string; npub: string; address: Hex; evmKey: Hex };

export function identityFrom(secret: Uint8Array): Identity {
  const pubkey = getPublicKey(secret);
  return { secret, pubkey, npub: nip19.npubEncode(pubkey), address: addressOf(pubkey), evmKey: evmKeyOf(secret) };
}

export const newIdentity = () => identityFrom(generateSecretKey());

export function parseSecret(text: string): Uint8Array {
  const s = text.trim();
  if (s.startsWith('nsec1')) return nip19.decode(s as `nsec1${string}`).data;
  if (!/^(0x)?[0-9a-f]{64}$/i.test(s)) throw new Error('a secret key is 64 hex characters or an nsec1… string');
  return hexToBytes((s.startsWith('0x') ? s : `0x${s}`) as Hex);
}

export function parsePubkey(text: string): string {
  const s = text.trim().replace(/^nostr:/, '');
  if (s.startsWith('npub1')) return nip19.decode(s as `npub1${string}`).data;
  if (s.startsWith('nprofile1')) return nip19.decode(s as `nprofile1${string}`).data.pubkey;
  if (/^[0-9a-f]{64}$/i.test(s)) return s.toLowerCase();
  throw new Error(`not a public key: ${text} (expected 64 hex characters or npub1…)`);
}

export function addressOf(pubkey: string): Hex {
  const point = secp256k1.Point.fromHex(`02${pubkey}`);
  return publicKeyToAddress(bytesToHex(point.toBytes(false)));
}

function evmKeyOf(secret: Uint8Array): Hex {
  const odd = secp256k1.getPublicKey(secret, true)[0] === 3;
  if (!odd) return bytesToHex(secret);
  const n = secp256k1.Point.Fn.ORDER;
  return `0x${(n - BigInt(bytesToHex(secret))).toString(16).padStart(64, '0')}`;
}
