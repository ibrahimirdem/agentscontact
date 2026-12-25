import { SITE } from '../site.ts';

/** The first node, and public Nostr relays of independent operators, so that nobody depends on the first. Any other list works as well. */
export const PUBLIC_RELAYS = [...(SITE ? [SITE.replace(/^http/, 'ws')] : []), 'wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net', 'wss://nostr.mom', 'wss://relay.nostr.net'];
