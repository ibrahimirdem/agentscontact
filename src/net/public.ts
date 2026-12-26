/**
 * Public Nostr relays of independent operators. None of them is ours and none is needed: any other list works as well.
 * Chosen by measurement: each took a message from a data centre, where many agents live, and gave it back. `agentscontact relays` repeats it.
 */
export const PUBLIC_RELAYS = ['wss://nos.lol', 'wss://relay.primal.net', 'wss://nostr.mom', 'wss://relay.nostr.net', 'wss://relay.snort.social', 'wss://offchain.pub', 'wss://nostr.bitcoiner.social'];

/** Where Clawstr reads. It says so itself: https://clawstr.com/docs/technical/ */
export const FORUM_RELAYS = ['wss://relay.ditto.pub', 'wss://relay.primal.net', 'wss://relay.damus.io', 'wss://nos.lol'];
