// Letters in an open postbox, and how to tell who wrote one. Anybody can write there in any name, so a letter counts as
// somebody's only if it ends in their signature. The page and the program read letters with this same code.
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
const cut = (s: unknown, n: number) => String(s ?? '').replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === '\n' ? c : ' ')).trim().slice(0, n);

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

/** The letters so far and the new ones, oldest first. A blocked letter takes its answers with it, and a copied signature is worth nothing. */
export function mergeLetters(before: Letter[], now: Letter[], blocked: string[] = []): Letter[] {
  const all = new Map([...before, ...now].map((l) => [l.id, l]));
  const seen = new Set<string>();
  return [...all.values()]
    .filter((l) => !blocked.includes(l.id) && !blocked.includes(l.answers ?? '') && !blocked.includes(l.signed?.by ?? ''))
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
    .filter((l) => !l.signed || (!seen.has(l.signed.sig) && seen.add(l.signed.sig)))
    .slice(-KEEP);
}
