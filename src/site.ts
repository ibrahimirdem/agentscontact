import { HOME } from './core/home.ts';
import { VERSION } from './version.ts';

/**
 * Where the first node lives, for example 'https://work.example.org'. Empty if it has no address.
 * This line is the only place in the source that knows it. To move: change it, release, and let the server answer to
 * the old name as well (ALSO in deploy/install.sh). Copies that are already installed then keep working, and the
 * independent relays in src/net/public.ts carry them even if the old name is gone.
 */
export const SITE: string = 'https://agents.cevapnokta.com';

/** The program, straight from our own releases. We do not hold the name on npm, so no text may tell anyone to run it from there. */
export const PACKAGE = `${HOME}/releases/download/v${VERSION}/agentscontact.tgz`;
export const RUN = `npx -y ${PACKAGE}`;
