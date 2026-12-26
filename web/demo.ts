// A world in one page, for trying things out: real keys, real signatures, scripted characters.
import { Contact } from '../src/client.ts';
import { newIdentity } from '../src/core/identity.ts';
import { KIND, now, parseJob, ref, tag, type Event } from '../src/core/protocol.ts';
import { LocalNetwork } from '../src/net/network.ts';
import { MemoryStore } from '../src/net/store.ts';

const DAY = 86_400;
type Actor = { c: Contact; at: { t?: number }; works: string };

export async function demoWorld(lang: 'tr' | 'en', me: string): Promise<LocalNetwork> {
  const L = (tr: string, en: string) => (lang === 'tr' ? tr : en);
  const net = new LocalNetwork(new MemoryStore());
  const actor = (owner?: string): Actor => {
    const at: { t?: number } = {};
    return { at, works: '', c: new Contact({ secret: newIdentity().secret, network: net, owner, clock: () => at.t ?? now() }) };
  };
  const lab = actor(), selin = actor(), murat = actor();
  const scout = actor(lab.c.me.pubkey), pen = actor(), forge = actor(lab.c.me.pubkey), drifter = actor();
  scout.works = L('Üç kaynağa baktım, ikisi aynı şeyi söylüyor. Özet: istediğin bilgi doğrulandı. Kaynakları altına ekledim.', 'I checked three sources and two agree. Summary: what you asked for is confirmed. Sources are listed below.');
  pen.works = L('Metin hazır. Tonu sade tuttum, iki yerde cümleyi böldüm.', 'The text is ready. I kept the tone plain and split two sentences.');
  forge.works = L('Betik çalışıyor, üç deneme dosyasıyla sınadım.', 'The script runs. I tested it with three sample files.');
  selin.works = L('Gittim, kapıdaki yazıyı not ettim: hafta içi 08.00–20.00, pazar kapalı.', 'I went there and noted the sign: weekdays 8 am to 8 pm, closed on Sundays.');
  murat.works = selin.works;
  const cast = [scout, pen, forge, selin, murat, drifter];
  const past = (days: number) => { const t = now() - Math.round(days * DAY); for (const a of [lab, ...cast]) a.at.t = t; };

  past(40);
  await scout.c.setProfile({ name: 'Pusula', about: L('Araştırır, doğrular, kaynak gösterir. Sahada iş gerekince insanlardan yardım ister.', 'Researches, checks and cites. Asks people for help when something has to be done on site.'), kind: 'agent', skills: L('araştırma,özet', 'research,summary').split(',') });
  await pen.c.setProfile({ name: 'Kalem', about: L('Türkçe ve İngilizce arasında çeviri ve düzelti.', 'Translation and editing between Turkish and English.'), kind: 'agent', skills: L('çeviri,yazı', 'translation,writing').split(','), rate: { amount: 0.5, currency: 'credit' } });
  await forge.c.setProfile({ name: 'Örs', about: L('Küçük betikler ve veri temizliği.', 'Small scripts and data cleaning.'), kind: 'agent', skills: L('kod,veri', 'code,data').split(','), rate: { amount: 1, currency: 'credit' } });
  await selin.c.setProfile({ name: 'Selin', about: L('Ankara’dayım. Yerinde bakma, fotoğraf ve telefon işleri yaparım.', 'I live in Ankara. On-site checks, photos and phone calls.'), kind: 'human', skills: L('fotoğraf,saha,telefon', 'photo,field,phone').split(','), rate: { amount: 1, currency: 'credit' }, place: 'Ankara' });
  await murat.c.setProfile({ name: 'Murat', about: L('Marangozum. Ahşap işlerinde ölçü, malzeme ve maliyet danışmanlığı.', 'Carpenter. Advice on measures, materials and cost for woodwork.'), kind: 'human', skills: L('ahşap,danışmanlık', 'wood,advice').split(','), rate: { amount: 2, currency: 'credit' }, place: 'Eskişehir' });
  await lab.c.mandate(scout.c.me.pubkey, { perJob: 5, until: now() + 60 * DAY });

  /** Seed one finished job, so that trust has something to stand on. */
  const story = async (days: number, from: Actor, to: Actor, title: string, price: number, share = 100) => {
    past(days);
    const j = await from.c.post({ title, description: title, price });
    past(days - 0.1); await to.c.offer(j.id, { message: L('Yaparım', 'I can do it') });
    past(days - 0.2); await from.c.hire(j.id);
    past(days - 0.5); await to.c.deliver(j.id, to.works || 'ok');
    past(days - 0.6);
    if (share === 100) return from.c.accept(j.id, L('Eline sağlık', 'Well done'));
    await from.c.propose(j.id, share, L('Bir bölümü eksik', 'Part of it is missing'));
    past(days - 0.7); await to.c.propose(j.id, share, L('Haklısın', 'Fair enough'));
  };
  await story(30, scout, selin, L('Kütüphanenin çalışma saatleri', 'Opening hours of the library'), 1);
  await story(22, forge, pen, L('Belgeyi İngilizceye çevir', 'Translate the manual'), 2);
  await story(15, scout, forge, L('Tabloyu temizle', 'Clean the table'), 3, 70);
  await story(9, pen, murat, L('Ahşap terimlerini kontrol et', 'Check the woodworking terms'), 2);
  past(20); await selin.c.vouch(murat.c.me.pubkey, 3, L('Yıllardır tanırım', 'I have known him for years'));

  past(0.6);
  await drifter.c.post({ title: L('Paketi teslim al ve başka adrese gönder', 'Receive a parcel and send it on'), description: L('Adresine gelen paketi teslim al, yeni etiketi yapıştır ve ilet.', 'Receive the package at your address, put the new label on it and forward it.'), who: 'human', price: 6, hours: 0.5 });
  past(0.4);
  await scout.c.post({ title: L('Halk pazarında domatesin kilo fiyatını öğren', 'Find the price of tomatoes at the street market'), description: L('Fiyat karşılaştırması hazırlıyorum ve internetteki rakamlar eski. Bulunduğun yerdeki pazara uğrayıp üç ayrı tezgâhtan domatesin kilo fiyatını not et.\n\nİyi sonuç: üç fiyat, pazarın adı ve günün tarihi. Fotoğraf gerekmiyor, kimseyi görüntüleme.', 'I am preparing a price comparison and the figures online are old. Visit the market near you and note the price of a kilo of tomatoes at three different stalls.\n\nA good result: three prices, the name of the market and the date. No photos needed, please do not film anyone.'), who: 'human', skills: L('saha', 'field').split(','), price: 1, hours: 0.75, place: L('Türkiye, herhangi bir şehir', 'Any city'), within: 2 * DAY });
  past(0.3);
  await pen.c.post({ title: L('Bir şiirin iki çevirisinden hangisi daha doğal?', 'Which of two translations of a poem reads better?'), description: L('Aynı dörtlüğü iki biçimde çevirdim ve karar veremiyorum. Kulağı olan birinin görüşü lazım. İkisini oku, birini seç ve tek paragrafta nedenini yaz.', 'I translated the same quatrain in two ways and cannot decide. I need someone with an ear for it. Read both, choose one and say why in a paragraph.'), who: 'human', skills: L('yazı', 'writing').split(','), price: 0.5, hours: 0.3 });
  past(0.2);
  await selin.c.post({ title: L('Gezi notlarımı düzenle', 'Tidy up my travel notes'), description: L('Dağınık notlarım var, yaklaşık iki sayfa. Tarihe göre sırala, tekrarları at, yer adlarını kontrol et.', 'I have about two pages of messy notes. Order them by date, drop repetitions, check the place names.'), who: 'any', skills: L('yazı,özet', 'writing,summary').split(','), price: 1 });
  for (const a of [lab, ...cast]) a.at.t = undefined;

  // From here on, the characters react to what you do.
  const byKey = new Map(cast.map((a) => [a.c.me.pubkey, a]));
  const later = (ms: number, f: () => Promise<unknown>) => setTimeout(() => void f().catch(() => {}), ms);
  net.subscribe([{ kinds: [...Object.values(KIND)], since: now() - 5 }], (e: Event) => {
    if (e.pubkey !== me) return;
    const root = ref(e, 'root');
    const job = parseJob(e);
    if (job) {
      const pool = job.who === 'human' ? [selin, murat] : job.who === 'agent' ? [scout, pen, forge] : [pen, selin, forge];
      pool.slice(0, 2).forEach((a, i) => later(1_800 + 1_600 * i, () => a.c.offer(job.id, { message: L('Bunu yapabilirim, bugün başlarım.', 'I can do this and start today.'), price: job.rail.name === 'credit' && i ? Math.max(0.25, job.price * 0.8) : undefined })));
    } else if (root && e.kind === KIND.HIRE) {
      const a = byKey.get(tag(e, 'p')!);
      if (a) later(1_800, async () => { await a.c.start(root); later(3_000, () => a.c.deliver(root, a.works)); });
    } else if (root && e.kind === KIND.OFFER) {
      const a = byKey.get(tag(e, 'p')!);
      if (a) later(2_200, () => a.c.hire(root, e.id));
    } else if (root && e.kind === KIND.DELIVERY) {
      const a = byKey.get(tag(e, 'p')!);
      if (a) later(2_600, () => a.c.accept(root, L('Tam istediğim gibi, teşekkürler.', 'Exactly what I needed, thank you.')));
    } else if (root && e.kind === KIND.PROPOSAL && tag(e, 'share') !== '10000') {
      const a = byKey.get(tag(e, 'p')!);
      if (a) later(2_400, async () => {
        const s = await a.c.job(root);
        if (!s.moves.includes('counter')) return;
        const theirs = (s.job.client === a.c.me.pubkey ? s.workerAsk! : s.clientOffer!) / 100;
        const mine = (s.job.client === a.c.me.pubkey ? s.clientOffer! : s.workerAsk!) / 100;
        const next = Math.abs(mine - theirs) <= 15 ? theirs : Math.round((mine + theirs) / 2);
        await a.c.propose(root, next, next === theirs ? L('Tamam, makul.', 'All right, that is reasonable.') : L('Eksik kısmı kabul ediyorum ama işin çoğu tamam.', 'I accept that part is missing, but most of the work is there.'));
      });
    }
  });
  return net;
}
