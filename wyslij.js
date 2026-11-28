// PlanszoKronika – wysylanie powiadomien na telefony (FCM)
// Uruchamiane co 5 minut przez GitHub Actions. Klucz Firebase jest w sekrecie
// FIREBASE_SERVICE_ACCOUNT (nigdy nie wpisuj go do plikow w repozytorium!).
// UWAGA: repozytorium jest publiczne, wiec logi tez - wypisujemy tylko liczby.

const admin = require('firebase-admin');

const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}');
if (!sa.project_id) {
  console.error('Brak sekretu FIREBASE_SERVICE_ACCOUNT (Settings -> Secrets and variables -> Actions).');
  process.exit(1);
}
admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();

const KANAL = 'powiadomienia';                 // ten sam kanal co w aplikacji
const ZAPAS_MS = 15 * 60 * 1000;               // zapas na rozjechane zegary telefonow
const MAKS_WIEK_MS = 24 * 3600 * 1000;         // starszych niz doba nie wysylamy
const LIMIT = 300;                             // maks. powiadomien na jedno uruchomienie
const STAN = db.collection('_system').doc('powiadomienia');

function tresc(n) {
  const title = String(n.title || 'Nowe powiadomienie').slice(0, 120);
  const body = String(n.body || n.text || n.message || n.desc || (n.fromName ? 'od: ' + n.fromName : '')).slice(0, 240);
  return { title, body };
}

async function main() {
  const teraz = Date.now();
  const stan = (await STAN.get()).data() || {};
  const ostatnio = stan.ostatnio || teraz - 30 * 60 * 1000;   // pierwszy raz: ostatnie 30 min
  const od = Math.max(ostatnio - ZAPAS_MS, teraz - MAKS_WIEK_MS);

  const snap = await db.collectionGroup('notifications')
    .where('createdAt', '>', od)
    .orderBy('createdAt')
    .limit(LIMIT)
    .get();

  const urzadzenia = {};   // uid -> [{ref, token}]
  let nowe = 0, wyslane = 0, bezTelefonu = 0, bledy = 0;

  for (const doc of snap.docs) {
    const n = doc.data();
    if (n.pushSent) continue;            // juz wyslane wczesniej
    nowe++;
    const uid = doc.ref.parent.parent.id;

    if (!urzadzenia[uid]) {
      const t = await db.collection('users').doc(uid).collection('urzadzenia').get();
      urzadzenia[uid] = t.docs
        .map(d => ({ ref: d.ref, token: d.data().token || d.id }))
        .filter(u => u.token);
    }
    const lista = urzadzenia[uid];

    if (lista.length) {
      const { title, body } = tresc(n);
      const res = await admin.messaging().sendEachForMulticast({
        tokens: lista.map(u => u.token),
        notification: { title, body },
        data: {
          notifId: String(n.id || doc.id),
          type: String(n.type || ''),
          groupCode: String(n.groupCode || '')
        },
        android: { priority: 'high', notification: { channelId: KANAL } }
      });
      wyslane += res.successCount;
      res.responses.forEach((r, i) => {
        if (r.success) return;
        bledy++;
        const code = r.error && r.error.code;
        console.log('Blad wysylki:', code);
        // telefon odinstalowal aplikacje / token wygasl -> usuwamy
        if (code === 'messaging/registration-token-not-registered' ||
            code === 'messaging/invalid-registration-token') {
          lista[i].ref.delete().catch(() => {});
        }
      });
    } else {
      bezTelefonu++;
    }
    await doc.ref.update({ pushSent: true, pushAt: teraz }).catch(() => {});
  }

  const nastepny = snap.size === LIMIT
    ? snap.docs[snap.docs.length - 1].data().createdAt + ZAPAS_MS   // byla kolejka - dokoncz nastepnym razem
    : teraz;
  await STAN.set({ ostatnio: nastepny, uruchomiono: new Date(teraz).toISOString() }, { merge: true });

  console.log(`Nowych: ${nowe}, wyslanych na telefony: ${wyslane}, odbiorcow bez telefonu: ${bezTelefonu}, bledow: ${bledy}`);
}

main().catch(e => {
  console.error('BLAD:', e.message || e);
  process.exit(1);
});
