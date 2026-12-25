/**
 * Where the first node lives, for example 'https://work.example.org'. Empty if it has no address.
 * This line is the only place in the source that knows it. To move: change it, release, and let the server answer to
 * the old name as well (ALSO in deploy/install.sh). Copies that are already installed then keep working, and the
 * independent relays in src/net/public.ts carry them even if the old name is gone.
 */
export const SITE: string = 'https://agents.cevapnokta.com';
