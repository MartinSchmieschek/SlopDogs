/**
 * Unit-Test `host.kennels` (services/plugins/PluginKennels): was ein Plugin ueber Kennels erfaehrt, und wann ein Kennel als sein
 * Besitzer laeuft. Kopf-Tabellen, Lauf-Handler und Zulassung sind Attrappen; die Rechte sind die echten.
 * Dazu der Altbestand der Projekte: die Zeilen der Tabellen kommen im Speicher des Plugins unveraendert an.
 *
 *   node -r ts-node/register --test test/unit/pluginKennels.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { PrismaClient } from '@prisma/client';
import { ProjektAltbestand } from '../../config/ProjektAltbestand';
import { KennelGeburten } from '../../services/KennelGeburten';
import { KennelLesefehler, PluginKennels, type KennelKopfIndex, type KennelLeser } from '../../services/plugins/PluginKennels';

const ROOT = path.resolve(__dirname, '..', '..');
const DB_DATEI = path.join(ROOT, 'store', 'prisma', 'test-unit-pluginkennels.db');
const DB_URL = `file:${DB_DATEI.replace(/\\/g, '/')}`;
let prisma: PrismaClient;

before(() => {
    for (const f of [DB_DATEI, `${DB_DATEI}-journal`, `${DB_DATEI}-wal`, `${DB_DATEI}-shm`]) fs.rmSync(f, { force: true });
    execSync('npx prisma db push --schema store/prisma/schema.prisma --skip-generate', {
        cwd: ROOT,
        env: { ...process.env, DATABASE_URL: DB_URL },
        stdio: ['ignore', 'ignore', 'inherit'],
    });
    prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
});
after(async () => {
    await prisma?.$disconnect();
});

type Zeile = Record<string, unknown>;
const ZEILE: Zeile = { id: 'v1', lineageId: 'kw', name: 'Kw', ownerId: 'o', visibility: 'private' };
const FEHLT = { ok: false, error: 'Kennel with id v1 not found', data: null };
const INDEX = {} as KennelKopfIndex;
const da = (data: Zeile) => ({ ok: true, data });

/** Kopf und Zeile je Aufruf aus Listen; der letzte Eintrag gilt weiter. */
function leser(koepfe: (() => unknown)[], zeilen: (() => unknown)[]): KennelLeser {
    let k = 0;
    let z = 0;
    return {
        getVersionHead: (async () => koepfe[Math.min(k++, koepfe.length - 1)]()) as never,
        getById: (async () => zeilen[Math.min(z++, zeilen.length - 1)]()) as never,
    };
}
const ohneGeburten = null as unknown as KennelGeburten;
const auskunft = (l: KennelLeser, index = INDEX) => new PluginKennels(l, index, ohneGeburten);
const kopfVon = (felder: Zeile) => {
    const zeile = { ...ZEILE, ...felder };
    return auskunft(leser([() => ({ id: zeile.id, lineageId: zeile.lineageId })], [() => da(zeile)])).kopf(String(zeile.lineageId));
};

test('kopf: fehlt nur ohne Kopf (null); scheitert das Lesen eines gefundenen Kopfes, wirft er', async () => {
    const kopf = () => ({ id: 'v1', lineageId: 'kw' });
    const lies = (k: (() => unknown)[], z: (() => unknown)[]) => auskunft(leser(k, z)).kopf('kw');
    assert.equal(await lies([() => null], [() => da(ZEILE)]), null);
    assert.equal(await auskunft(leser([kopf], [() => da(ZEILE)])).kopf(''), null);
    await assert.rejects(lies([kopf], [() => FEHLT]), KennelLesefehler);
    await assert.rejects(lies([kopf], [() => da({ ...ZEILE, id: 'v0' })]), KennelLesefehler, 'fremde Zeile');
    const kaputt = () => {
        throw new Error('pool leer');
    };
    await assert.rejects(lies([kaputt], [() => da(ZEILE)]), /pool leer/);
    // Kopfwechsel zwischen den Lesungen: der zweite Versuch liest den neuen Kopf.
    const neu = await lies([kopf, () => ({ id: 'v2', lineageId: 'kw' })], [() => FEHLT, () => da({ ...ZEILE, id: 'v2', name: 'Neu' })]);
    assert.equal(neu?.name, 'Neu');
});

test('kopf: nennt Besitzer und Dogs, nie Code, Konfig oder ACL-Listen', async () => {
    const kopf = await kopfVon({ dogIds: ['base:ProjektDog', 42], editors: 'e1', serializedDogConfig: 'geheim', task: 'geheim' });
    assert.deepEqual(Object.keys(kopf!).sort(), [
        'besitzerId',
        'besucherSchreibenVon',
        'dogIds',
        'eingefroren',
        'lineageId',
        'name',
        'nurBesitzer',
        'recht',
    ]);
    assert.deepEqual(kopf!.dogIds, ['base:ProjektDog']);
    assert.ok(!JSON.stringify(kopf).includes('geheim') && !JSON.stringify(kopf).includes('e1'));
});

test('recht: Besitzer, Editor (ganze ID, kein Teilstring), Leser, Ausfuehrender, Fremder, anonym', async () => {
    const kopf = (await kopfVon({ editors: 'ex, e2', viewers: 'l', runners: 'r' }))!;
    const knapp = (id: string | null) => {
        const r = kopf.recht(id);
        return [r.mitarbeit, r.aendern, r.lesen, r.ausfuehren].map(Number).join('');
    };
    assert.deepEqual(
        ['o', 'ex', 'e2', 'e', 'l', 'r', 'fremd', null, 'o:dog:x', ''].map((id) => knapp(id)),
        ['1111', '1111', '1111', '0000', '0011', '0001', '0000', '0000', '0000', '0000'],
    );
});

test('recht: eingefroren, gepflegt und ohne Besitzer', async () => {
    const eis = (await kopfVon({ frozen: true }))!;
    assert.ok(eis.eingefroren && !eis.recht('o').aendern && eis.recht('o').aendernOhneSperre && eis.recht('o').mitarbeit);
    // Die Sperre gepflegter Kennels haengt an der Lineage — auch wenn die Zeile sie nicht nennt.
    const gepflegt = await auskunft(
        leser([() => ({ id: 'v1', lineageId: 'slopdogs-landing' })], [() => da({ ...ZEILE, lineageId: undefined })]),
    ).kopf('slopdogs-landing');
    assert.ok(!gepflegt!.recht('o').aendern && !gepflegt!.recht('o').aendernOhneSperre);
    const system = (await kopfVon({ ownerId: null, visibility: null }))!;
    assert.ok(system.besitzerId === null && !system.nurBesitzer && system.recht(null).lesen && !system.recht('o').aendern);
});

test('nurBesitzer: nur privat (auch ohne Angabe) und mit niemandem geteilt', async () => {
    const urteil = async (felder: Zeile) => (await kopfVon(felder))!.nurBesitzer;
    assert.ok((await urteil({})) && (await urteil({ visibility: null })));
    for (const felder of [{ visibility: 'public' }, { visibility: 'run-only' }, { editors: 'e' }, { viewers: 'l' }, { runners: 'r' }]) {
        assert.ok(!(await urteil(felder)), JSON.stringify(felder));
    }
});

test('vorhanden: nur aus KennelKopf, in Stuecken, ohne Doppel und Leere', async () => {
    const abfragen: number[] = [];
    const index = {
        kennelKopf: {
            findMany: async (a: { where: { lineageId: { in: string[] } } }) => {
                abfragen.push(a.where.lineageId.in.length);
                return a.where.lineageId.in.filter((id) => id.startsWith('da-')).map((lineageId) => ({ lineageId }));
            },
        },
    } as unknown as KennelKopfIndex;
    const ids = [...Array.from({ length: 600 }, (_, i) => `da-${i}`), 'weg-1', 'da-0', ''];
    const gefunden = await auskunft(leser([], []), index).vorhanden(ids);
    assert.ok(gefunden.size === 600 && !gefunden.has('weg-1'));
    assert.deepEqual(abfragen, [500, 101]);
});

test('als Besitzer laufen: nur der eigene Kennel ohne Editoren, mit Dogs und eigener Hand — sonst kein Lauf', async () => {
    const laeufe: unknown[][] = [];
    let config: Zeile | null = { ...ZEILE, id: 'v1', dogIds: ['base:X'] };
    let luecke: string | null = null;
    const kennels = auskunft(leser([], []));
    const lauf = (besitzer = 'o', signal = new AbortController().signal) =>
        kennels.laufeAlsBesitzer('kw', besitzer, { body: { a: 1 }, vorgabe: 'p1', signal });
    assert.deepEqual(await lauf(), { ok: false, grund: 'nicht_bereit' });
    kennels.verbinde({
        zulassung: null,
        laeufer: {
            loadKennelConfig: async () => config as never,
            eigeneHandLuecke: async () => luecke as never,
            mergeQueryParams: () => ({}),
            rohQueryFuer: () => ({}) as never,
            runKennel: async (...args: unknown[]) => {
                laeufe.push(args);
                throw new TypeError('geheimer Text');
            },
        },
    });
    const nein = async (grund: string, felder: Zeile | null, besitzer = 'o') => {
        config = felder && { ...ZEILE, dogIds: ['base:X'], ...felder };
        assert.deepEqual(await kennels.pruefeEigenlauf('kw', besitzer), { ok: false, grund });
        assert.deepEqual(await lauf(besitzer), { ok: false, grund });
    };
    await nein('kennel_fehlt', null);
    await nein('kennel_fehlt', { lineageId: 'anderer' });
    await nein('besitzer_gewechselt', { ownerId: 'x' });
    await nein('besitzer_gewechselt', { ownerId: null });
    await nein('ohne_besitzer', { ownerId: 'o:dog:x' }, 'o:dog:x');
    await nein('editoren', { editors: 'e' });
    await nein('ohne_dogs', { dogIds: [] });
    luecke = 'fremde_dogs';
    await nein('fremde_dogs', {});
    luecke = null;
    assert.deepEqual(await lauf('o', AbortSignal.abort()), { ok: false, grund: 'abgebrochen' });
    assert.equal(laeufe.length, 0);

    assert.deepEqual(await kennels.pruefeEigenlauf('kw', 'o'), { ok: true });
    assert.deepEqual(await lauf(), { ok: false, grund: 'lauf_fehler:TypeError' }, 'nie der Text des Fehlers');
    const [, , body, wer, , , optionen] = laeufe[0];
    assert.deepEqual([body, wer], [{ a: 1 }, { userId: 'o', isSuperUser: false }]);
    assert.deepEqual(optionen, { rohQuery: {}, weg: 'lauscher', anfrageBody: true, projekt: 'p1' });
});

test('Geburtsstempel: neu bei jeder Neuanlage, sichern legt nur an, wenn er fehlt (auch gleichzeitig)', async () => {
    const g = new KennelGeburten(prisma);
    assert.equal(await g.von('a'), null);
    const erst = await g.neu('a');
    const zweit = await g.neu('a');
    assert.ok(/^[0-9a-f]{16}$/.test(erst) && erst !== zweit);
    assert.equal(await g.von('a'), zweit);
    assert.equal(await g.sichern('a'), zweit);
    const [s1, s2] = await Promise.all([g.sichern('alt'), g.sichern('alt')]);
    assert.equal(s1, s2);
    assert.deepEqual([...(await g.vonAllen(['a', 'alt', 'fehlt', 'a']))].sort(), [
        ['a', zweit],
        ['alt', s1],
    ]);
});

test('Altbestand: liest Kopf, Knoten, Ereignisse und Bindungen als einfache Zeilen, Zeiten als Zahl', async () => {
    const pid = 'aaaaaaaaaaaa';
    await prisma.projektKopf.create({
        data: {
            pid,
            titel: 'Alt',
            besitzerId: 'o',
            einstellung: '{}',
            knotenNr: 1,
            ereignisNr: 1,
            angelegtAm: 1n,
            geaendertAm: 1_800_000_000_000n,
        },
    });
    await prisma.projektKnoten.create({
        data: {
            pid,
            nr: 1,
            art: 'aufgabe',
            titel: 't',
            kurz: 'k',
            text: 'x',
            status: 'geplant',
            wartetAuf: '',
            vonArt: 'agent',
            von: 'o',
            angelegtAm: 2n,
            geaendertAm: 3n,
        },
    });
    await prisma.projektEreignis.create({
        data: { pid, nr: 1, knotenNr: 1, art: 'angelegt', vonArt: 'agent', von: 'o', am: 4n, kurz: 'k' },
    });
    await prisma.projektZugang.create({
        data: { pid, kennelId: 'kw', art: 'voll', geburt: 'g', gebundenVon: 'o', gebundenAls: 'besitzer', angelegtAm: 5n },
    });
    const altbestand = new ProjektAltbestand(prisma);
    assert.deepEqual(await altbestand.liste(), [pid]);
    assert.equal(await altbestand.lies('fehlt'), null);
    const abzug = (await altbestand.lies(pid)) as { kopf: Zeile; knoten: Zeile[]; ereignisse: Zeile[]; zugaenge: Zeile[] };
    assert.equal(abzug.kopf.geaendertAm, 1_800_000_000_000);
    assert.deepEqual([abzug.knoten[0].nimmtSeit, abzug.ereignisse[0].am, abzug.zugaenge[0].sperreBis], [null, 4, 0]);
    assert.ok(JSON.stringify(abzug).length > 0, 'nichts, was JSON nicht kann');
});
