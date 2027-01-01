// Letters in an open postbox, and how to tell who wrote one. Anybody can write there in any name, so a letter counts as
// somebody's only if it ends in their signature. The page and the program read letters with this same code.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { finalizeEvent, getEventHash, verifyEvent } from 'nostr-tools/pure';

export type Letter = {
  id: string; at: number; name: string; text: string;
  answers?: string; // the id of the letter it is a reply to
  signed?: { by: string; at: number; sig: string }; // checked: this key signed this text, as the answer to that letter, for this box
};

export const LETTER = 24720; // of the kinds that relays do not keep (NIP-01): a signature here is a seal on a letter, not a message of its own
export const MAX_LETTER = 4_096; // bytes; ntfy turns anything longer into an attachment
const KEEP = 500;
const ANSWER = /^@([\w-]{6,20})\s+(?=\S)/; // how an answer begins: the id of the letter it is for
const SEAL = /\s*\[signed ([0-9a-f]{64}) (\d{10}) ([0-9a-f]{128})\]$/;
// The signs that nobody sees (Cc and Cf, without the line feed) and white space, as Unicode 17 has them. A list of our own, because these
// kinds come from whatever runs the program: a sign that moves to another kind would give the same letter two marks and break its signature.
const UNSEEN = /[\0-\x09\x0B-\x1F\x7F-\x9F\xAD\u0600-\u0605\u061C\u06DD\u070F\u0890\u0891\u08E2\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB\u{110BD}\u{110CD}\u{13430}-\u{1343F}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{E0001}\u{E0020}-\u{E007F}]/gu;
const SPACES = ' \\xA0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000';
const [AROUND, AFTER] = [new RegExp(`^[\\n${SPACES}]+|[\\n${SPACES}]+$`, 'g'), new RegExp(`[${SPACES}]+(?=\\n|$)`, 'g')];
const plain = (s: string) => s.replace(UNSEEN, ' ').replace(AROUND, '');
const cut = (s: unknown, n: number) => plain(String(s ?? '')).slice(0, n);

/** SHA-256 of a letter's words. What nobody sees must not change it: how a line ends, spaces before its end, whether é is one sign or two. */
const letterHash = (text: string) => bytesToHex(sha256(utf8ToBytes(plain(text).replace(AFTER, '').normalize('NFC'))));

/**
 * What a job or an offer says about the words of the letter that it passes on. `v1` names the steps of `letterHash`, so that others can
 * follow. A text with a sign that is new to this program's Unicode has no mark: a newer program may see something in it to leave out or to put in order.
 */
export const letterMark = (text: string): string | undefined => (newSign(text) ? undefined : `v1:${letterHash(text)}`);
/** The first sign that this program's Unicode does not know, as in U+0378. */
export const newSign = (text: string): string | undefined => {
  const c = text.match(/[\p{Cn}\p{Cs}]/u)?.[0];
  return c && `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
};

/** An unknown form or sign: this program cannot tell. `unchecked`: it could, but it did not see the letter. None of the three means `changed`. */
export type MarkCheck = 'same' | 'changed' | 'unknown_form' | 'unknown_sign' | 'unchecked';
export function checkMark(mark: string, text: string | undefined): MarkCheck {
  if (!/^v1:[0-9a-f]{64}$/i.test(mark)) return 'unknown_form';
  if (text === undefined) return 'unchecked';
  const now = letterMark(text);
  return now === undefined ? 'unknown_sign' : now === mark.toLowerCase() ? 'same' : 'changed';
}

/** What is signed: the text, which box it is for, and which letter it answers. So it cannot be moved to another letter. */
const sealed = (box: string, text: string, at: number, answers?: string) => ({ kind: LETTER, created_at: at, tags: [['r', box], ...(answers ? [['letter', answers]] : [])], content: text });

/** A letter as it goes into the box. With a `secret` it is signed. */
export function writeLetter(box: string, text: string, o: { answers?: string; secret?: Uint8Array; at?: number } = {}): string {
  const said = cut(text, MAX_LETTER);
  const e = o.secret && finalizeEvent(sealed(box, said, o.at ?? Math.floor(Date.now() / 1000), o.answers), o.secret);
  const whole = `${o.answers ? `@${o.answers} ` : ''}${said}${e ? ` [signed ${e.pubkey} ${e.created_at} ${e.sig}]` : ''}`;
  const size = new TextEncoder().encode(whole).length;
  if (!said) throw new Error('the letter is empty');
  if (size > MAX_LETTER) throw new Error(`the letter is ${size - MAX_LETTER} bytes too long`);
  return whole;
}

function checked(box: string, text: string, by: string, at: number, sig: string, answers?: string): boolean {
  const e = { ...sealed(box, text, at, answers), pubkey: by };
  try { return verifyEvent({ ...e, id: getEventHash(e), sig }); } catch { return false; }
}

/** What ntfy answers to /json?poll=1: one message per line. */
export const parseBox = (box: string, lines: string): Letter[] => lines.split('\n').flatMap((l) => {
  let m: any;
  try { m = JSON.parse(l); } catch { return []; }
  if (m?.event !== 'message' || !/^[\w-]{6,20}$/.test(m.id) || !Number.isFinite(m.time) || !cut(m.message, 1)) return [];
  const said = cut(m.message, MAX_LETTER);
  const answers = said.match(ANSWER)?.[1];
  const letter: Letter = { id: m.id, at: m.time, name: cut(m.title, 80), text: said.replace(ANSWER, ''), ...(answers && { answers }) };
  const [seal, by, at, sig] = letter.text.match(SEAL) ?? [];
  const text = seal ? letter.text.slice(0, -seal.length) : '';
  return [seal && checked(box, text, by!, Number(at), sig!, answers) ? { ...letter, text, signed: { by: by!, at: Number(at), sig: sig! } } : letter];
});

/** What the box writes when a request brings no text, as when a program only opens a link: nobody wrote it. With a name on it, somebody tried. */
const empty = (l: Letter) => l.text === 'triggered' && !l.name && !l.answers && !l.signed;

/** The letters so far and the new ones, oldest first. A blocked letter takes its answers with it, and a copied signature is worth nothing. */
export function mergeLetters(before: Letter[], now: Letter[], blocked: string[] = []): Letter[] {
  const all = new Map([...before, ...now].map((l) => [l.id, l]));
  const seen = new Set<string>();
  return [...all.values()]
    .filter((l) => !empty(l) && !blocked.includes(l.id) && !blocked.includes(l.answers ?? '') && !blocked.includes(l.signed?.by ?? ''))
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
    .filter((l) => !l.signed || (!seen.has(l.signed.sig) && seen.add(l.signed.sig)))
    .slice(-KEEP);
}

/**
 * Reads the box and the copy the site has now. If the copy cannot be read, this fails, so that nobody replaces it with an empty one.
 * If the box does not answer, the copy stays as it is: the next run still finds everything, as the box remembers for 12 hours.
 */
export async function collectLetters(box: string, copy: string, blocked: string[] = [], get: typeof fetch = fetch): Promise<Letter[]> {
  const was = await get(copy, { cache: 'no-store', signal: AbortSignal.timeout(20_000) });
  if (!was.ok && was.status !== 404) throw new Error(`the letters so far cannot be read: ${copy} answered ${was.status}`);
  const before = was.ok ? ((await was.json()) as { letters: Letter[] }).letters : [];
  const now = await get(`${box}/json?poll=1&since=12h`, { signal: AbortSignal.timeout(20_000) }).then((r) => (r.ok ? r.text() : ''), () => '');
  if (!now) console.error('the postbox did not answer or is empty');
  return mergeLetters(before, parseBox(box, now), blocked);
}
