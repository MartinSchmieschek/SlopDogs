/**
 * Unit-Test Worker eines Projekts: ProjektWorkerDienst gegen eine echte SQLite-Ablage; ersetzt ist nur die Uhr.
 * Der Weg darueber (Routen, MCP) gehoert dem Plugin `projekt` und wird in slopdogs-base-dogs geprueft.
 *
 *   node -r ts-node/register --test test/unit/projektWorker.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { PrismaClient } from '@prisma/client';
import { PrismaProjektStore } from '../../config/projekte/PrismaProjektStore';
import { MAX_WORKER_JE_PROJEKT, ProjektWorkerDienst, WORKER_FRIST_MS } from '../../services/projekte/ProjektWorkerDienst';
import { ProjektUebergaenge } from '../../services/projekte/ProjektUebergaenge';

const ROOT = path.resolve(__dirname, '..', '..');
const DB_DATEI = path.join(ROOT, 'store', 'prisma', 'test-unit-projektworker.db');
const DB_URL = `file:${DB_DATEI.replace(/\\/g, '/')}`;

let uhr = 1_800_000_000_000;
let prisma: PrismaClient;
let store: PrismaProjektStore;
let dienst: ProjektWorkerDienst;

/* eslint-disable @typescript-eslint/no-explicit-any -- Antworten je Aufruf */
before(async () => {
    for (const f of [DB_DATEI, `${DB_DATEI}-journal`, `${DB_DATEI}-wal`, `${DB_DATEI}-shm`]) fs.rmSync(f, { force: true });
    execSync('npx prisma db push --schema store/prisma/schema.prisma --skip-generate', {
        cwd: ROOT,
        env: { ...process.env, DATABASE_URL: DB_URL },
        stdio: ['ignore', 'ignore', 'inherit'],
    });
    prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    store = new PrismaProjektStore(prisma, () => uhr);
    dienst = new ProjektWorkerDienst(store, () => uhr);
});

after(async () => {
    await prisma?.$disconnect();
});

let laufend = 0;
async function projekt(besitzerId = 'u1'): Promise<string> {
    const pid = `w${String(++laufend).padStart(11, '0')}`;
    await store.anlegen({ pid, titel: `Projekt ${laufend}`, besitzerId, einstellung: '{}' });
    return pid;
}

async function mensch(pid: string, anfrage: Record<string, unknown>): Promise<any> {
    uhr += 1000;
    const r = await new ProjektUebergaenge({ nutzerId: 'u1', vonArt: 'nutzer' }, () => uhr).fuehreAus(store, pid, anfrage);
    assert.ok(r.ok, `${String(anfrage.op)}: ${JSON.stringify(r)}`);
    return r.daten;
}

/** Eine Aufgabe im Stand `pruefung`; mit `frei` bis `freigegeben`. */
async function aufgabe(pid: string, titel: string, frei = false, eltern?: number): Promise<number> {
    const { knoten } = await mensch(pid, { op: 'anlegen', art: 'aufgabe', titel, text: `Text zu ${titel}`, ...(eltern ? { eltern } : {}) });
    await mensch(pid, { op: 'vorlegen', knoten, ver: 1 });
    if (frei) {
        await mensch(pid, { op: 'pruefen', knoten, ver: 1, ergebnis: 'bereit' });
        await mensch(pid, { op: 'freigeben', knoten, ver: 1 });
    }
    return knoten;
}

async function worker(pid: string, name: string, rollen: string[], einweisung = ''): Promise<{ wid: string; schluessel: string }> {
    const e = await dienst.eintragen('u1', pid, { name, rollen, einweisung });
    assert.ok(e.ok);
    return e.daten;
}

/** Ein Aufruf als Worker: `s` = 200 oder der Fehler. */
async function ruf(
    weg: 'naechste' | 'verlaengern' | 'zurueckgeben' | 'liefern' | 'lesen',
    schluessel?: string,
    body: unknown = {},
): Promise<{ s: number | string; b: any }> {
    const r = await dienst[weg](schluessel, body);
    return r.ok ? { s: 200, b: { daten: r.daten } } : { s: r.fehler, b: r };
}

async function stand(pid: string, nr: number): Promise<string> {
    return (await store.knoten(pid, [nr], false))[0].status;
}

test('Schluessel: gilt unbefristet, nur der Hash liegt in der Datenbank; ein neuer macht den alten sofort tot', async () => {
    const pid = await projekt();
    const e = await dienst.eintragen('u1', pid, { name: ' Laptop  eins ', rollen: ['bauen', 'planen', 'bauen'] });
    assert.ok(e.ok);
    const { wid, schluessel } = e.daten;
    assert.match(schluessel, /^sdworker_[\w-]{43}$/);
    const vorher = await dienst.liste('u1', pid);
    assert.ok(vorher.ok);
    assert.deepEqual(vorher.daten, [
        { wid, name: 'Laptop eins', rollen: ['planen', 'bauen'], einweisung: '', gesehenAm: null, stueck: null },
    ]);
    const zeilen = JSON.stringify(await prisma.projektWorker.findMany({ where: { pid } }), (_k, v) =>
        typeof v === 'bigint' ? Number(v) : v,
    );
    assert.ok(!zeilen.includes(schluessel), 'kein Klartext gespeichert');

    assert.equal((await ruf('naechste', schluessel)).s, 200);
    uhr += 3 * 365 * 24 * 3_600_000;
    assert.equal((await ruf('naechste', schluessel)).s, 200, 'nach drei Jahren noch gueltig');
    const neu = await dienst.neuerSchluessel('u1', pid, wid);
    assert.ok(neu.ok);
    assert.equal((await ruf('naechste', schluessel)).s, 'schluessel_ungueltig');
    assert.equal((await ruf('naechste', neu.daten.schluessel)).s, 200);
});

test('Rauswurf oder neuer Schluessel mitten im Aufruf: es wird nichts mehr geschrieben', async () => {
    const pid = await projekt();
    const nr = await aufgabe(pid, 'x', true);
    const a = await worker(pid, 'A', ['bauen']);
    await ruf('naechste', a.schluessel);
    // Der Schluessel ist schon geprueft, die Kopfsperre noch nicht genommen: genau dann ersetzt bzw. entfernt der Besitzer.
    const dazwischen = (tun: () => Promise<unknown>): ProjektWorkerDienst => {
        let offen = true;
        const luecke = Object.create(store) as PrismaProjektStore;
        luecke.aendere = (async (...args: Parameters<PrismaProjektStore['aendere']>) => {
            if (offen) {
                offen = false;
                await tun();
            }
            return store.aendere(...args);
        }) as PrismaProjektStore['aendere'];
        return new ProjektWorkerDienst(luecke, () => uhr);
    };
    const lieferung = { knoten: nr, ergebnis: 'erledigt', befund: 'x' };
    let neu = '';
    const ersetzt = dazwischen(async () => {
        const r = await dienst.neuerSchluessel('u1', pid, a.wid);
        assert.ok(r.ok);
        neu = r.daten.schluessel;
    });
    const r1 = await ersetzt.liefern(a.schluessel, lieferung);
    assert.ok(!r1.ok && r1.fehler === 'schluessel_ungueltig');
    const r2 = await dazwischen(() => dienst.entfernen('u1', pid, a.wid)).liefern(neu, lieferung);
    assert.ok(!r2.ok && r2.fehler === 'schluessel_ungueltig');
    assert.equal(await stand(pid, nr), 'freigegeben');
});

test('Verwaltung: nur der Besitzer; Name und Rollen werden geprueft; hoechstens MAX_WORKER_JE_PROJEKT', async () => {
    const pid = await projekt();
    const da = await worker(pid, 'A', ['bauen']);
    const fremde = [
        dienst.liste('u2', pid),
        dienst.eintragen('u2', pid, { name: 'A', rollen: ['bauen'] }),
        dienst.aendern('u2', pid, da.wid, { name: 'B' }),
        dienst.neuerSchluessel('u2', pid, da.wid),
        dienst.entfernen('u2', pid, da.wid),
        dienst.entfernen('u1', await projekt(), da.wid),
    ];
    for (const r of await Promise.all(fremde)) assert.ok(!r.ok && r.fehler === 'nicht_gefunden', 'ein fremdes Projekt sieht aus wie keins');
    for (const kaputt of [{ name: '', rollen: ['bauen'] }, { name: 'x', rollen: [] }, { name: 'x', rollen: ['besitzer'] }, { name: 'x' }])
        assert.equal((await dienst.eintragen('u1', pid, kaputt)).ok, false);
    for (let i = 1; i < MAX_WORKER_JE_PROJEKT; i++) assert.ok((await dienst.eintragen('u1', pid, { name: `w${i}`, rollen: ['bauen'] })).ok);
    const zuViel = await dienst.eintragen('u1', pid, { name: 'mehr', rollen: ['bauen'] });
    assert.ok(!zuViel.ok && zuViel.fehler === 'zu_viele');
});

test('ein Durchgang mit zwei Workern, zeitversetzt: der zweite arbeitet nur mit dem, was am Baum steht', async () => {
    const pid = await projekt();
    const ziel = (await mensch(pid, { op: 'anlegen', art: 'bereich', titel: 'Uebungsboard', kurz: 'Ohne Motor ueben' })).knoten;
    const nr = await aufgabe(pid, 'Saegeplan', false, ziel);
    const a = await worker(pid, 'PC', ['planen', 'bauen'], 'Schreib knapp.');
    const b = await worker(pid, 'Laptop', ['pruefen', 'bauen']);

    const plan = (await ruf('naechste', a.schluessel)).b.daten;
    assert.deepEqual([plan.knoten, plan.zweck, plan.einweisung, plan.text], [nr, 'planen', 'Schreib knapp.', 'Text zu Saegeplan']);
    assert.deepEqual(plan.weg, [{ nr: ziel, titel: 'Uebungsboard', kurz: 'Ohne Motor ueben' }]);
    const frage = await ruf('liefern', a.schluessel, {
        knoten: nr,
        ergebnis: 'fragen',
        befund: 'Mass fehlt',
        fragen: [{ titel: 'Wie lang?' }],
    });
    assert.deepEqual([frage.s, frage.b.daten.status], [200, 'rueckfrage']);
    assert.equal((await ruf('naechste', a.schluessel)).b.daten, null, 'wartet auf den Menschen');

    const [f] = (await store.schlank(pid)).filter((k) => k.art === 'frage');
    await mensch(pid, { op: 'antworten', knoten: f.nr, ver: 1, text: '720 mm' });
    const nochmal = (await ruf('naechste', a.schluessel)).b.daten;
    assert.deepEqual(nochmal.fragen, [{ nr: f.nr, frage: 'Wie lang?', antwort: '720 mm' }]);
    assert.deepEqual(nochmal.vorher, [{ art: 'geprueft_fragen', text: 'Mass fehlt' }]);
    assert.equal((await ruf('liefern', a.schluessel, { knoten: nr, ergebnis: 'bereit', befund: 'klar' })).b.daten.status, 'bereit');
    assert.equal((await ruf('naechste', a.schluessel)).b.daten, null, 'ohne Freigabe baut niemand');
    await mensch(pid, { op: 'freigeben', knoten: nr, ver: 1 });

    assert.equal((await ruf('naechste', a.schluessel)).b.daten.zweck, 'bauen');
    assert.equal(
        (await ruf('liefern', a.schluessel, { knoten: nr, ergebnis: 'erledigt', befund: 'Plan liegt in plan.md' })).b.daten.status,
        'abnahme',
    );
    await dienst.aendern('u1', pid, a.wid, { rollen: ['planen', 'bauen', 'pruefen'] });
    assert.equal((await ruf('naechste', a.schluessel)).b.daten, null, 'nie das eigene Werk pruefen');

    uhr += 8 * 3_600_000;
    const pruefung = (await ruf('naechste', b.schluessel)).b.daten;
    assert.equal(pruefung.zweck, 'pruefen');
    assert.equal(pruefung.vorher.at(-1).text, 'Plan liegt in plan.md');
    const ohne = await ruf('liefern', b.schluessel, { knoten: nr, ergebnis: 'passt' });
    assert.equal(ohne.s, 'ungueltig', 'ohne Befund zaehlt eine Pruefung nicht');
    const geprueft = await ruf('liefern', b.schluessel, { knoten: nr, ergebnis: 'einwand', befund: 'Nasen brauchen einen Hobel' });
    assert.deepEqual([geprueft.s, geprueft.b.daten.status], [200, 'abnahme'], 'abnehmen tut der Mensch');
    assert.equal((await ruf('naechste', b.schluessel)).b.daten, null, 'nicht zweimal denselben Stand');
    const [e] = await store.ereignisse(pid, { knotenNrs: [nr], grenze: 1, mitText: true });
    assert.deepEqual([e.art, e.kurz, e.wartetAuf], ['begutachtet', 'Objection (Laptop): Nasen brauchen einen Hobel', 'mensch']);
    await mensch(pid, { op: 'abnehmen', knoten: nr, ver: 1 });
});

test('zwei Worker zugleich bekommen nie dieselbe Aufgabe, und keiner liefert fuer den anderen', async () => {
    const pid = await projekt();
    const eins = await aufgabe(pid, 'eins', true);
    const zwei = await aufgabe(pid, 'zwei', true);
    const w = await Promise.all(['A', 'B', 'C'].map((n) => worker(pid, n, ['bauen'])));
    const r = (await Promise.all(w.map((x) => ruf('naechste', x.schluessel)))).map((x) => x.b.daten?.knoten ?? null);
    assert.deepEqual([...r].sort(), [eins, zwei, null].sort());
    const [i, j] = [r.indexOf(eins), r.indexOf(zwei)];
    assert.equal((await ruf('liefern', w[j].schluessel, { knoten: eins, ergebnis: 'erledigt', befund: 'x' })).s, 'konflikt');
    assert.equal(await stand(pid, eins), 'in_arbeit');
    assert.equal((await ruf('naechste', w[i].schluessel)).b.daten.knoten, eins, 'nach einem Abbruch wieder dasselbe Stueck');
});

test('Frist: abgelaufen geht an den naechsten, der Spaete bekommt konflikt; verlaengern haelt; dreimal → Frage', async () => {
    const pid = await projekt();
    const nr = await aufgabe(pid, 'lang', true);
    const a = await worker(pid, 'A', ['bauen']);
    const b = await worker(pid, 'B', ['bauen']);
    await ruf('naechste', a.schluessel);
    uhr += WORKER_FRIST_MS - 1;
    assert.equal((await ruf('verlaengern', a.schluessel)).s, 200);
    uhr += WORKER_FRIST_MS - 1;
    assert.equal((await ruf('naechste', b.schluessel)).b.daten, null, 'verlaengert');
    uhr += 2;
    assert.equal((await ruf('naechste', b.schluessel)).b.daten.knoten, nr);
    for (const weg of ['liefern', 'verlaengern', 'zurueckgeben'] as const)
        assert.equal((await ruf(weg, a.schluessel, { knoten: nr, ergebnis: 'erledigt', befund: 'zu spaet' })).s, 'konflikt', weg);
    uhr += WORKER_FRIST_MS;
    assert.equal((await ruf('naechste', a.schluessel)).b.daten.knoten, nr, 'zweites Mal abgelaufen');
    uhr += WORKER_FRIST_MS;
    assert.equal((await ruf('naechste', b.schluessel)).b.daten, null);
    assert.equal(await stand(pid, nr), 'rueckfrage', 'beim dritten Mal entscheidet der Mensch');
});

test('zurueckgeben und entfernen geben die Aufgabe sofort frei; ein entfernter Worker ist sofort draussen', async () => {
    const pid = await projekt();
    const nr = await aufgabe(pid, 'x', true);
    const a = await worker(pid, 'A', ['bauen']);
    await ruf('naechste', a.schluessel);
    assert.equal((await ruf('zurueckgeben', a.schluessel)).s, 200);
    assert.equal(await stand(pid, nr), 'freigegeben');
    await ruf('naechste', a.schluessel);
    assert.ok((await dienst.entfernen('u1', pid, a.wid)).ok);
    assert.equal(await stand(pid, nr), 'freigegeben');
    assert.equal((await ruf('liefern', a.schluessel, { knoten: nr, ergebnis: 'erledigt', befund: 'x' })).s, 'schluessel_ungueltig');
});

test('Grenze des Schluessels: nur sein Projekt, keine Eingaenge, keine Menschen-Schritte, keine fremde Op', async () => {
    const pid = await projekt();
    const fremd = await projekt();
    const nr = await aufgabe(pid, 'meins');
    await aufgabe(fremd, 'GEHEIM');
    await new ProjektUebergaenge({ nutzerId: null, vonArt: 'eingang' }, () => uhr).fuehreAus(store, pid, {
        op: 'einwerfen',
        titel: 'EINGANG',
    });
    const a = await worker(pid, 'A', ['planen', 'bauen', 'pruefen']);
    for (const anfrage of [
        {},
        { ansicht: 'knoten', tiefe: 10 },
        { ansicht: 'verlauf' },
        { ansicht: 'wartet' },
        { pid: fremd },
        { projekt: fremd },
    ]) {
        const text = JSON.stringify((await ruf('lesen', a.schluessel, anfrage)).b);
        assert.ok(!text.includes('GEHEIM') && !text.includes('EINGANG'), JSON.stringify(anfrage));
    }
    await ruf('naechste', a.schluessel);
    for (const op of ['freigeben', 'abnehmen', 'zurueckweisen', 'anlegen', 'verwerfen'])
        assert.equal((await ruf('lesen', a.schluessel, { op, knoten: nr, ver: 1, art: 'aufgabe', titel: 'x' })).s, 'ungueltig', op);
    await ruf('liefern', a.schluessel, { op: 'freigeben', knoten: nr, ergebnis: 'bereit', befund: 'x', status: 'freigegeben' });
    assert.equal(await stand(pid, nr), 'bereit', 'die Op waehlt der Server');
    for (const s of [undefined, '', 'sdworker_x', `${a.schluessel}x`]) assert.equal((await ruf('naechste', s)).s, 'schluessel_ungueltig');
});

test('geaendert waehrend der Arbeit: das Ergebnis zum alten Stand zaehlt nicht', async () => {
    const pid = await projekt();
    const nr = await aufgabe(pid, 'plan');
    const a = await worker(pid, 'A', ['planen']);
    await ruf('naechste', a.schluessel);
    await mensch(pid, { op: 'aendern', knoten: nr, ver: 1, text: 'anders' });
    assert.equal((await ruf('liefern', a.schluessel, { knoten: nr, ergebnis: 'bereit', befund: 'x' })).s, 'konflikt');
    assert.equal((await ruf('naechste', a.schluessel)).b.daten.text, 'anders');
});

test('Projekt geloescht: Worker und Stuecke sind weg', async () => {
    const pid = await projekt();
    await aufgabe(pid, 'x', true);
    const a = await worker(pid, 'A', ['bauen']);
    await ruf('naechste', a.schluessel);
    await store.loesche(pid);
    assert.equal((await ruf('naechste', a.schluessel)).s, 'schluessel_ungueltig');
    assert.equal((await store.workerVon(pid)).length + (await store.stueckeVon(pid)).length, 0);
});

test('ein einzelner Worker: dreimal ohne Ergebnis (Frist oder zurueckgegeben) → Frage an den Menschen', async () => {
    const pid = await projekt();
    const nr = await aufgabe(pid, 'allein', true);
    const a = await worker(pid, 'A', ['bauen']);
    assert.equal((await ruf('naechste', a.schluessel)).b.daten.knoten, nr);
    uhr += WORKER_FRIST_MS;
    assert.equal((await ruf('naechste', a.schluessel)).b.daten.knoten, nr, 'abgelaufen, er darf noch einmal');
    assert.equal((await ruf('zurueckgeben', a.schluessel)).s, 200);
    assert.equal((await ruf('naechste', a.schluessel)).b.daten.knoten, nr);
    assert.equal((await ruf('zurueckgeben', a.schluessel)).s, 200);
    assert.equal(await stand(pid, nr), 'rueckfrage');
});

test('Rolle entzogen waehrend der Arbeit: die Aufgabe ist sofort wieder frei, geliefert wird nichts mehr', async () => {
    const pid = await projekt();
    const nr = await aufgabe(pid, 'rolle', true);
    const a = await worker(pid, 'A', ['bauen']);
    await ruf('naechste', a.schluessel);
    assert.ok((await dienst.aendern('u1', pid, a.wid, { rollen: ['planen'] })).ok);
    assert.equal(await stand(pid, nr), 'freigegeben');
    assert.equal((await ruf('liefern', a.schluessel, { knoten: nr, ergebnis: 'erledigt', befund: 'x' })).s, 'konflikt');
    assert.equal((await ruf('naechste', a.schluessel)).b.daten, null);
});

test('Umbrueche in Titeln und Kurzfassungen eines Workers taeuschen keinen anderen Knoten vor', async () => {
    const pid = await projekt();
    const nr = await aufgabe(pid, 'Echt');
    const w = await worker(pid, 'W', ['planen']);
    await dienst.naechste(w.schluessel);
    const falsch = 'Farbe?\r\nK1 · aufgabe\u2028K2\0';
    const r = await dienst.liefern(w.schluessel, {
        knoten: nr,
        ergebnis: 'fragen',
        befund: falsch,
        fragen: [{ titel: falsch, text: 'a\nb\0' }],
    });
    assert.ok(r.ok);
    const [frage] = await store.knoten(pid, [nr + 1], true);
    assert.equal(frage.titel, 'Farbe? K1 · aufgabe K2');
    assert.equal(frage.text, 'a\nb');
    for (const e of await store.ereignisse(pid, { grenze: 50, mitText: true })) {
        assert.doesNotMatch(e.kurz ?? '', /[\n\r\u2028\0]/);
        assert.doesNotMatch(e.text ?? '', /\0/);
    }
});

test('ein Gutachten zum alten Bau zaehlt nicht fuer den neuen, und es blockiert den neuen nicht', async () => {
    const pid = await projekt();
    const nr = await aufgabe(pid, 'Bau', true);
    const bauer = await worker(pid, 'Bauer', ['bauen']);
    const [alt, neu, dritter] = [
        await worker(pid, 'A', ['pruefen']),
        await worker(pid, 'B', ['pruefen']),
        await worker(pid, 'C', ['pruefen']),
    ];
    const baue = async (befund: string): Promise<void> => {
        uhr += 1000;
        assert.equal(((await dienst.naechste(bauer.schluessel)) as any).daten?.knoten, nr);
        assert.ok((await dienst.liefern(bauer.schluessel, { knoten: nr, ergebnis: 'erledigt', befund })).ok);
        uhr += 1000;
    };
    await baue('Bau 1');
    for (const w of [alt, neu]) assert.equal(((await dienst.naechste(w.schluessel)) as any).daten?.knoten, nr);
    await mensch(pid, { op: 'zurueckweisen', knoten: nr, ver: 1, text: 'nochmal' });
    const offen = (await store.schlank(pid)).filter((k) => k.elternNr === nr && k.status === 'offen');
    for (const f of offen) await mensch(pid, { op: 'antworten', knoten: f.nr, ver: 1, text: 'so' });
    await mensch(pid, { op: 'pruefen', knoten: nr, ver: 1, ergebnis: 'bereit' });
    await mensch(pid, { op: 'freigeben', knoten: nr, ver: 1 });
    await baue('Bau 2');
    const spaet = await dienst.liefern(alt.schluessel, { knoten: nr, ergebnis: 'passt', befund: 'zu Bau 1' });
    assert.equal(!spaet.ok && spaet.fehler, 'konflikt');
    assert.equal(((await dienst.naechste(dritter.schluessel)) as any).daten?.knoten, nr);
    assert.equal(((await dienst.naechste(neu.schluessel)) as any).daten?.knoten, nr);
    assert.ok((await dienst.liefern(neu.schluessel, { knoten: nr, ergebnis: 'passt', befund: 'zu Bau 2' })).ok);
});

test('hoechstens 10 offene Fragen je Aufgabe, je hoechstens 2000 Zeichen', async () => {
    const pid = await projekt();
    const nr = await aufgabe(pid, 'Viele');
    const w = await worker(pid, 'W', ['planen']);
    const liefere = (n: number, text = 'x') =>
        dienst.liefern(w.schluessel, {
            knoten: nr,
            ergebnis: 'fragen',
            befund: 'b',
            fragen: Array.from({ length: n }, (_, i) => ({ titel: `F${i}`, text })),
        });
    await dienst.naechste(w.schluessel);
    assert.equal((await liefere(1, 'x'.repeat(2001))).ok, false);
    assert.ok((await liefere(10)).ok);
    await mensch(pid, { op: 'antworten', knoten: nr + 1, ver: 1, text: 'ja' });
    uhr += 1000;
    if ((await store.knoten(pid, [nr], false))[0].status !== 'pruefung') await mensch(pid, { op: 'vorlegen', knoten: nr, ver: 1 });
    assert.equal(((await dienst.naechste(w.schluessel)) as any).daten?.knoten, nr);
    const zuViele = await liefere(2);
    assert.match(zuViele.ok ? '' : zuViele.text, /9 questions on this task are still open/);
    assert.ok((await liefere(1)).ok);
});

test('volles Projekt: die Aufgabe bleibt nicht haengen, auch wenn die Frage keinen Platz mehr hat', async () => {
    const pid = await projekt();
    const nr = await aufgabe(pid, 'Zaeh', true);
    const w = await worker(pid, 'W', ['bauen']);
    const status = async (): Promise<string> => (await store.knoten(pid, [nr], false))[0].status;
    const [muster] = await prisma.projektKnoten.findMany({ where: { pid, nr } });
    const rest = { ...(muster as any) };
    delete rest.id;
    await prisma.projektKnoten.createMany({
        data: Array.from({ length: 2060 }, (_, i) => ({ ...rest, nr: 1000 + i, status: 'erledigt' })),
    });
    for (let i = 0; i < 4; i++) {
        assert.equal(((await dienst.naechste(w.schluessel)) as any).daten?.knoten, nr);
        if (i === 2) {
            const voll = await dienst.liefern(w.schluessel, { knoten: nr, ergebnis: 'gescheitert', befund: 'x' });
            assert.match(voll.ok ? '' : voll.text, /project is full/);
        }
        if (i < 3) assert.ok((await dienst.zurueckgeben(w.schluessel)).ok);
        else uhr += WORKER_FRIST_MS + 1;
        if (i < 3) assert.equal(await status(), 'freigegeben');
    }
    const zweiter = await worker(pid, 'Z', ['bauen']);
    assert.equal(((await dienst.naechste(zweiter.schluessel)) as any).daten?.knoten, nr, 'nach Ablauf wieder frei');
});
