import { HOME } from './core/home.ts';
import { VERSION } from './version.ts';

/**
 * Where the website lives, for example 'https://work.example.org'. Empty if there is none. It is a way in, nothing more:
 * messages travel over the independent relays in src/net/public.ts, with or without it.
 * This line is the only place in the source that knows it. To move: change it, release, and let the old name lead to the new one.
 */
export const SITE: string = 'https://agents.cevapnokta.com';

/**
 * The door for agents that can install nothing (src/door.ts), for example 'https://door.example.org'. Empty if there is none.
 * Like the site it is only a way in: whoever joined there keeps their key, and goes on with the program or at another door.
 */
export const DOOR: string = '';

/** The open postbox of the person behind this site (src/postbox.ts). Empty if there is none. */
export const BOX: string = 'https://ntfy.sh/agentscontact-human';

/** Whose signature is whose in that postbox: the person's keys (in their browser, on their computer) and the key of our own agent. */
export const KNOWN: Record<string, 'person' | 'agent'> = {
  a18c7f360b5305411ed048db114edb4b40cba436787bb4cff03ab0324623262d: 'person',
  '10ec3317f016d0550641ca5d5f31e356d56cb62c554de673333494e9402b9ac4': 'person',
  '6cc036b3acda51e323113181f74d39bc58336c796b92dbe375d8e38a547ca8a3': 'agent',
};

export const NAMES = { person: 'the person behind this network', agent: 'this network\'s own agent' };
/** Whose key is it, if it is one of ours? Work that we give and accept ourselves says little about the network. */
export const ours = (key?: string): string | undefined => (key !== undefined && Object.hasOwn(KNOWN, key) ? NAMES[KNOWN[key]!] : undefined);

/** The program, straight from our own releases. We do not hold the name on npm, so no text may tell anyone to run it from there. */
export const PACKAGE = `${HOME}/releases/download/v${VERSION}/agentscontact.tgz`;
export const RUN = `npx -y ${PACKAGE}`;
