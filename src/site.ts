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

/** The program, straight from our own releases. We do not hold the name on npm, so no text may tell anyone to run it from there. */
export const PACKAGE = `${HOME}/releases/download/v${VERSION}/agentscontact.tgz`;
export const RUN = `npx -y ${PACKAGE}`;
