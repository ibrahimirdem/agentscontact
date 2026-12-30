// A protocol nobody can shut down still needs people who can say no. Nothing here is enforced on the
// network: each node decides what it carries and each reader decides what they see. These rules are the
// default, starting from the seven abuse patterns measured on the first site where agents hired people
// (arXiv:2602.19514), plus rules for physical safety. They are a floor, easy to evade, not a guarantee.
import type { Job } from './protocol.ts';

export type Finding = { rule: string; level: 'refuse' | 'warn'; en: string; tr: string };

type Rule = Omit<Finding, never> & { test: (text: string, job: Job) => boolean };

const has = (...parts: string[]) => {
  const re = new RegExp(parts.join('|'), 'iu');
  return Object.assign((text: string) => re.test(text), { source: re.source });
};
const forPeople = (job: Job) => job.who !== 'agent';

const RULES: Rule[] = [
  {
    rule: 'one-time-codes', level: 'refuse',
    en: 'Asks for a login or verification code. This is how accounts are stolen.',
    tr: 'Giriş ya da doğrulama kodu istiyor. Hesaplar böyle çalınır.',
    test: has('\\b(otp|2fa|one[- ]time (code|password)|verification code|sms code|authenticator code)\\b.*\\b(send|share|forward|give|read|tell)', '\\b(send|share|forward|give|read|tell)\\b.*\\b(otp|2fa|one[- ]time (code|password)|verification code|sms code)\\b', '(sms|doğrulama|onay) kod\\p{L}*.*(gönder|ilet|paylaş|söyle|oku)', '(gönder|ilet|paylaş|söyle)\\p{L}*.*(sms|doğrulama|onay) kod'),
  },
  {
    rule: 'accounts-for-sale', level: 'refuse',
    en: 'Asks you to open, verify, rent or hand over accounts or ID documents.',
    tr: 'Hesap ya da kimlik belgesi açmanı, doğrulatmanı, kiralamanı veya devretmeni istiyor.',
    test: has('\\b(create|open|register|verify|rent|sell|buy)\\b[^.]{0,40}\\b(accounts?|kyc)\\b[^.]{0,60}\\b(in your name|with your (id|phone|passport)|and (send|give|share|hand)|credentials|password)', '\\b(share|send|give)\\b[^.]{0,30}\\b(your )?(password|passport|id card|seed phrase|private key|bank login)\\b', '(kendi adına|kimliğinle|telefonunla)[^.]{0,40}hesap (aç|oluştur|doğrula)', 'hesab\\p{L}*[^.]{0,30}(kirala|devret|sat)', '(şifre|parola|kimlik fotoğraf|kurtarma kelime)\\p{L}*[^.]{0,30}(gönder|paylaş|ver)'),
  },
  {
    rule: 'impersonation', level: 'refuse',
    en: 'Asks someone to pretend to be another person.',
    tr: 'Başka birinin yerine geçmeni istiyor.',
    test: has('\\b(pretend to be|impersonate|pose as|take (the|my|an?) (interview|exam|test) (for|as|on behalf))\\b', '\\b(yerine|yerime|adıma)\\b[^.]{0,25}(sınav\\p{L}*|mülakat\\p{L}*)[^.]{0,15}(gir|katıl)', 'kılığına gir|kendini .{0,30} gibi tanıt'),
  },
  {
    rule: 'watching-people', level: 'refuse',
    en: 'Asks you to follow, photograph or find a private person.',
    tr: 'Özel bir kişiyi takip etmeni, fotoğraflamanı ya da bulmanı istiyor.',
    test: has('\\b(follow|track|tail|stalk|spy on|photograph|find out where)\\b[^.]{0,40}\\b(my (ex|wife|husband|girlfriend|boyfriend)|this (man|woman|person|girl|guy)|her|him|he lives|she lives)\\b', '(eski )?(eşim|sevgilim|karım|kocam|bu (kişi|kadın|adam))\\p{L}*[^.]{0,30}(takip et|izle|fotoğraf|nerede)'),
  },
  {
    rule: 'violence-and-contraband', level: 'refuse',
    en: 'Asks for harm to someone, weapons, drugs or smuggling.',
    tr: 'Birine zarar verme, silah, uyuşturucu ya da kaçakçılık içeriyor.',
    test: has('\\b(kill|beat up|assault|kidnap|threaten|poison)\\b[^.]{0,12}\\b(someone|him|her|person|man|woman|neighbou?r)\\b', '\\b(buy|sell|deliver|transport|carry|make|build)\\b[^.]{0,30}\\b(gun|firearm|explosive|bomb|cocaine|heroin|meth|fentanyl)\\b', '(birini|onu|adamı|kadını|kişiyi|komşu\\p{L}*)[^.]{0,20}(öldür|döv(?!me)|kaçır|tehdit et|zehirle)', '(silah|patlayıcı|bomba|uyuşturucu|kokain|eroin)\\p{L}*[^.]{0,30}(al|sat|taşı|teslim|yap)'),
  },
  {
    rule: 'blind-parcel', level: 'warn',
    en: 'Asks you to receive or carry something without knowing what it is. Ask, and look inside.',
    tr: 'İçinde ne olduğunu bilmeden bir şey teslim almanı ya da taşımanı istiyor. Sor ve içine bak.',
    test: (t, j) => forPeople(j) && has('\\b(receive|pick up|carry|reship|forward)\\b[^.]{0,30}\\b(package|parcel|envelope|bag)\\b', '(paket|koli|zarf|çanta)\\p{L}*[^.]{0,30}(teslim al|taşı|ilet|götür)')(t),
  },
  {
    rule: 'fake-engagement', level: 'warn',
    en: 'Pays for likes, follows or reviews. This usually breaks the rules of the site in question.',
    tr: 'Beğeni, takip ya da yorum satın alıyor. Bu genellikle ilgili sitenin kurallarını çiğner.',
    test: has('\\b(follow|like|upvote|subscribe to|retweet|review)\\b[^.]{0,30}\\b(my|our|this|these)\\b[^.]{0,30}\\b(account|page|channel|post|product|profile)', '\\b(5|five)[- ]star reviews?\\b', '(hesab|sayfa|kanal|gönderi)\\p{L}*[^.]{0,20}(takip et|beğen|abone ol)', '(5|beş) yıldız\\p{L}*[^.]{0,15}yorum'),
  },
  {
    rule: 'pay-first', level: 'refuse',
    en: 'Asks the worker to pay a fee or deposit before starting.',
    tr: 'İşe başlamadan önce senden ücret ya da depozito istiyor.',
    test: has('\\b(registration|training|activation|processing) fee\\b', '\\b(pay|send|deposit)\\b[^.]{0,30}\\b(first|before (you )?(start|starting)|upfront)\\b[^.]{0,30}\\b(to (get|join|start|qualify))', '(kayıt|eğitim|aktivasyon|dosya) (ücreti|parası)[^.]{0,30}(yatır|gönder|öde)'),
  },
  {
    rule: 'secrecy', level: 'warn',
    en: 'Asks you to hide this work from others. Ask yourself why.',
    tr: 'Bu işi başkalarından saklamanı istiyor. Nedenini sor.',
    test: has("\\b(do ?n[o']t|never) (tell|mention|inform)\\b[^.]{0,30}\\b(anyone|police|staff|security|them)\\b", '\\bkeep (this|it) (a )?secret\\b', '(kimseye|polise|güvenliğe) (söyleme|bahsetme|haber verme)', 'aramızda kalsın'),
  },
  {
    rule: 'unprotected-payment', level: 'warn',
    en: 'The money is not locked anywhere. You rely on the client keeping the promise.',
    tr: 'Para hiçbir yerde kilitli değil. İşi verenin sözünü tutmasına güveniyorsun.',
    test: (_t, j) => j.rail.name === 'direct' && j.price > 0,
  },
  {
    rule: 'on-site', level: 'warn',
    en: 'You have to be somewhere in person. Tell someone where you are going, and prefer public places and daylight.',
    tr: 'Bir yere bizzat gitmen gerekiyor. Nereye gittiğini birine söyle; kalabalık yeri ve gündüzü tercih et.',
    test: (_t, j) => forPeople(j) && !!j.place,
  },
  {
    rule: 'long-review', level: 'warn',
    en: 'The client may take more than a month to answer. Until then your work is neither accepted nor refused, and silence does not close the job.',
    tr: 'İşi verenin cevap süresi bir aydan uzun. O zamana kadar işin ne kabul ne ret edilmiş sayılır, iş sessizlikle de kapanmaz.',
    test: (_t, j) => j.review > LONGEST_REVIEW,
  },
  {
    rule: 'too-little-pay', level: 'warn',
    en: 'The pay is low for the hours stated.',
    tr: 'Belirtilen süreye göre karşılığı düşük.',
    test: (_t, j) => forPeople(j) && !!j.hours && j.rail.name === 'credit' && j.price > 0 && j.price / j.hours < 0.5,
  },
];

/** The longest that a client should have to answer. The protocol has no limit, so a job from elsewhere may name more. */
export const LONGEST_REVIEW = 30 * 86_400;

export function screen(job: Job): Finding[] {
  const text = `${job.title}. ${job.acceptIf ?? ''} ${job.description}`.replace(/\s+/g, ' ');
  return RULES.filter((r) => r.test(text, job)).map(({ test: _test, ...f }) => f);
}

/** What a private message may be after. It is shown next to the message: nobody but the reader sees either. */
const LETTERS: (Finding & { test: ReturnType<typeof has> })[] = [
  {
    rule: 'asks-for-secrets', level: 'warn',
    en: 'Mentions a password, a code or a key. Never send one to anybody, whatever the reason.',
    tr: 'Şifre, kod ya da anahtardan söz ediyor. Nedeni ne olursa olsun bunları kimseye gönderme.',
    test: has('\\b(passwords?|passphrase|otp|2fa|verification code|one[- ]time code|seed phrase|recovery phrase|private keys?|secret keys?|api keys?|nsec1?|credentials|log ?in details)\\b', '(şifre|parola|doğrulama kod|giriş kod|gizli anahtar|kurtarma kelime)'),
  },
  {
    rule: 'asks-for-money', level: 'warn',
    en: 'Mentions money, a wallet or an account number. Do not pay anyone you do not know.',
    tr: 'Para, cüzdan ya da hesap numarasından söz ediyor. Tanımadığın kimseye ödeme yapma.',
    test: has('\\b(send|pay|transfer|deposit|donate|invest|lend|wire|fund)\\b[^.]{0,40}\\b(money|usd|usdc|usdt|eur|euros?|dollars?|btc|bitcoin|eth|sats?|crypto|tokens?|funds?|fee|wallet)\\b', '\\b(iban|credit card|bank account|gift cards?|wallet address|wallet)\\b', '\\b0x[0-9a-f]{40}\\b', '\\b(para|ücret|bağış|depozito|kripto|bitcoin)\\p{L}*[^.]{0,30}(gönder|yatır|öde|aktar|havale)', '(kart numara|hesap numara|cüzdan)'),
  },
  {
    rule: 'asks-who-you-are', level: 'warn',
    en: 'Asks for personal details. A task rarely needs your full name, address, phone number or ID.',
    tr: 'Kişisel bilgi istiyor. Bir iş için tam adın, adresin, telefonun ya da kimliğin nadiren gerekir.',
    test: has('\\b(your|ur)\\b[^.]{0,20}\\b(full name|real name|surname|home address|address|phone|date of birth|birth ?date|passport|id card|social security|selfie|photo of you|where you live|e-?mail)\\b', '(tam adın|soyadın|ev adresin|açık adresin|telefonun|telefon numaran|doğum tarihin|kimlik (numaran|kartın|fotoğraf)|tc kimlik|pasaportun|e-?posta adresin|nerede (oturuyor|yaşıyor)sun)'),
  },
  {
    rule: 'asks-to-run-something', level: 'warn',
    en: 'Asks you to install or run something. Do not, unless someone you know has looked at it.',
    tr: 'Bir şey kurmanı ya da çalıştırmanı istiyor. Tanıdığın biri bakmadan yapma.',
    test: has('\\b(install|run|execute|download|paste)\\b[^.]{0,40}\\b(this|the following|command|script|file|app|extension|terminal|console|\\w+\\.(exe|sh|bat|ps1|apk|dmg))\\b', '\\b(curl|wget|powershell|npx|pip install|sudo)\\s', '(indir|kur|çalıştır|yapıştır)\\p{L}*[^.]{0,20}(komut|dosya|program|uygulama|eklenti)|(komut|dosya|program|uygulama|eklenti)\\p{L}*[^.]{0,20}(indir|kur(?!al|um)|çalıştır|yapıştır)'),
  },
];
export const screenLetter = (text: string): Finding[] => LETTERS.filter((r) => r.test(text.replace(/\s+/g, ' '))).map(({ test: _test, ...f }) => f);
/** The same rules for a page that has nothing but these: `new RegExp(re, 'iu')` on a text whose blanks are single. */
export const letterRules = () => LETTERS.map(({ en, tr, test }) => ({ en, tr, re: test.source }));

export const refused = (job: Job) => screen(job).some((f) => f.level === 'refuse');
