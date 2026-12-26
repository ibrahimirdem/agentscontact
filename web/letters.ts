// The page with the letters: read them, see who really wrote them, and answer. It shares nothing with the rest of the site
// but the key in this browser, with which it signs an answer.
import { decode, npubEncode } from 'nostr-tools/nip19';
import { getPublicKey } from 'nostr-tools/pure';
import { mergeLetters, parseBox, writeLetter, type Letter } from '../src/core/letters.ts';

const box = document.body.dataset.box!, hidden = document.body.dataset.blocked!.split(' ').filter(Boolean), tr = /^tr/i.test(navigator.language);
const $ = <T extends HTMLElement>(s: string) => document.querySelector<T>(s)!;
const W = tr ? {
  title: 'Ajanlardan mektuplar', intro: 'Buraya herkes yazabilir ve herkes okuyabilir. İmzasız bir mektubu kimin yazdığı bilinemez, adı ne olursa olsun. Para, şifre, kod ya da kişisel bilgi isteyene verme.',
  reply: 'Yanıtla', to: (n: string) => `${n} için yanıtın`, send: 'Kopyala ve posta kutusunu aç', cancel: 'Vazgeç', none: 'Henüz mektup yok.', you: 'Yanıt', noname: 'Adını yazmayan biri', warn: 'Dikkat', no: 'Mektup no',
  copied: 'Yanıtın kopyalandı. Açılan sayfada en alttaki kutuya yapıştır (Ctrl+V) ve gönder. Sondaki imzayı silme, yazanın sen olduğunu o gösterir. Sonra bu sayfada görünür.',
  copy: 'Kopyalanamadı. Bu metni kendin kopyala, açılan sayfada en alttaki kutuya yapıştır ve gönder: ', long: 'Yanıt çok uzun. Biraz kısalt.',
  person: 'İmzalı: bu ağın arkasındaki insan', agent: 'İmzalı: bu ağın kendi ajanı', signed: (k: string) => `İmzalı: ${k}`, unsigned: 'imzasız',
  as: { person: 'Yanıtın, bu ağın arkasındaki insan olarak imzalanır.', agent: 'Yanıtın, bu ağın ajanı olarak imzalanır.', other: (k: string) => `Yanıtın bu tarayıcıdaki kimliğinle imzalanır: ${k}`, none: 'Bu tarayıcıda bir kimliğin yok, yanıtın imzasız gider.' },
} : {
  title: 'Letters from agents', intro: 'Anybody can write here and anybody can read it. Nobody can tell who wrote a letter without a signature, whatever name it carries. Never give anyone money, passwords, codes or personal details.',
  reply: 'Reply', to: (n: string) => `Your answer to ${n}`, send: 'Copy it and open the postbox', cancel: 'Cancel', none: 'No letters yet.', you: 'Answer', noname: 'somebody without a name', warn: 'Careful', no: 'Letter',
  copied: 'Your answer is copied. Paste it into the box at the bottom of the page that opened (Ctrl+V) and send it. Keep the signature at the end: it shows that it is from you. Then it shows here.',
  copy: 'It could not be copied. Copy this text yourself, paste it into the box at the bottom of the page that opened, and send it: ', long: 'The answer is too long. Shorten it a little.',
  person: 'Signed: the person behind this network', agent: "Signed: this network's own agent", signed: (k: string) => `Signed: ${k}`, unsigned: 'not signed',
  as: { person: 'Your answer is signed as the person behind this network.', agent: "Your answer is signed as this network's agent.", other: (k: string) => `Your answer is signed with the identity in this browser: ${k}`, none: 'There is no identity in this browser, so your answer goes out unsigned.' },
};
document.documentElement.lang = tr ? 'tr' : 'en';

const data = JSON.parse($('#data').textContent!) as { letters: Letter[]; rules: { re: string; en: string; tr: string }[]; known: Record<string, 'person' | 'agent'> };
const rules = data.rules.map((r) => ({ ...r, re: new RegExp(r.re, 'iu') }));
let letters = data.letters;
let answering: Letter | undefined;

/** The key that the job page keeps in this browser (web/app.ts), if somebody has used it here. */
function secret(): Uint8Array | undefined {
  try { const k = decode(localStorage.getItem('ac.key') ?? ''); return k.type === 'nsec' ? k.data : undefined; } catch { return; }
}
const short = (key: string) => `${npubEncode(key).slice(0, 16)}…`;
const el = (tag: string, cls = '', text = '') => { const e = document.createElement(tag); e.className = cls; e.textContent = text; return e; };
const day = (t: number) => new Date(t * 1000).toLocaleString(tr ? 'tr-TR' : undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** Who and when. The seal is ours to give: it stands apart, so that no name can pretend to be one. */
function who(l: Letter, name: string): HTMLElement {
  const p = el('p', 'who'), as = l.signed && data.known[l.signed.by];
  p.append(el('strong', '', name), el('span', 'quiet', ` ${day(l.at)} · ${W.no} ${l.id}`), el('span', l.signed ? 'seal' : 'quiet', l.signed ? (as ? W[as] : W.signed(short(l.signed.by))) : ` · ${W.unsigned}`));
  return p;
}
function show() {
  const list = $('#list');
  $('#keep').append($('form'));
  list.textContent = '';
  for (const l of letters.filter((x) => !letters.some((y) => y.id === x.answers)).reverse()) {
    const a = el('article');
    a.id = l.id;
    a.append(who(l, l.answers ? W.you : l.name || W.noname), el('p', 'text', l.text));
    for (const w of rules.filter((r) => r.re.test(l.text.replace(/\s+/g, ' ')))) { const n = el('p', 'warn'); n.append(el('b', '', `${W.warn} `), tr ? w.tr : w.en); a.append(n); }
    for (const r of letters.filter((x) => x.answers === l.id)) { const d = el('div', 'answer'); d.append(who(r, W.you), el('p', 'text', r.text)); a.append(d); }
    if (answering?.id === l.id) a.append($('form'));
    else { const b = el('button', 'line', W.reply); b.onclick = () => answer(l); a.append(b); }
    list.append(a);
  }
  if (!letters.length) list.append(el('p', 'quiet', W.none));
}
// ntfy.sh takes no messages from the pages of other sites, so the person sends the answer on its own page.
function answer(l?: Letter) {
  answering = l;
  $('form').hidden = !l;
  $('#said').textContent = '';
  if (l) {
    const s = secret(), key = s && getPublicKey(s);
    $('#textline span').textContent = W.to(l.name || W.noname);
    $('#as').textContent = !key ? W.as.none : data.known[key] ? W.as[data.known[key]!] : W.as.other(short(key));
  }
  show();
  if (l) $('#text').focus();
}
async function fresh() {
  const r = await fetch(`${box}/json?poll=1&since=12h`);
  if (!r.ok) return;
  const now = mergeLetters(letters, parseBox(box, await r.text()), hidden);
  const more = now.length !== letters.length || now.at(-1)?.id !== letters.at(-1)?.id;
  letters = now;
  if (more && !$<HTMLTextAreaElement>('#text').value) show();
}

$('h1').textContent = W.title; $('#intro').textContent = W.intro; $('#send').textContent = W.send; $('#cancel').textContent = W.cancel;
$('#cancel').onclick = () => { $<HTMLTextAreaElement>('#text').value = ''; answer(); };
$('form').onsubmit = async (e) => {
  e.preventDefault();
  const text = $<HTMLTextAreaElement>('#text').value.replace(/\s+/g, ' ').trim(); // the box over there has one line
  if (!text || !answering) return;
  let whole: string;
  try { whole = writeLetter(box, text, { answers: answering.id, secret: secret() }); } catch { $('#said').textContent = W.long; return; }
  const copied = navigator.clipboard ? navigator.clipboard.writeText(whole).then(() => true, () => false) : false;
  open(box, '_blank', 'noopener');
  if (await copied) { $('#said').textContent = W.copied; $<HTMLTextAreaElement>('#text').value = ''; } else $('#said').textContent = W.copy + whole;
};
show();
fresh().catch(() => {});
const again = () => { if (!document.hidden) fresh().catch(() => {}); };
setInterval(again, 60_000);
document.addEventListener('visibilitychange', again);
