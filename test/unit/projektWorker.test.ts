/**
 * Unit-Test Worker eines Projekts: ProjektWorkerDienst und ProjektWorkerRouteHandler ueber echtes HTTP gegen eine echte
 * SQLite-Ablage. Ersetzt ist nur die Anmeldung (req.ctx aus Test-Kopfzeilen) und die Uhr.
 *
 *   node -r ts-node/register --test test/unit/projektWorker.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { execSync } from 'child_process';
import express from 'express';
import { PrismaClient } from '@prisma/client';
import { PrismaProjektStore } from '../../config/projekte/PrismaProjektStore';
import { ProjektWorkerRouteHandler } from '../../api/routes/ProjektWorkerRouteHandler';
import '../../mcp/auth/sessions'; // SessionData
import '../../mcp/auth/middleware'; // Express.Request.ctx
import { SameOriginGuard } from '../../mcp/auth/sameOriginGuard';
import { MAX_WORKER_JE_PROJEKT, ProjektWorkerDienst, WORKER_CODE_MS, WORKER_FRIST_MS } from '../../services/projekte/ProjektWorkerDienst';
import { ProjektUebergaenge } from '../../services/projekte/ProjektUebergaenge';

const ROOT = path.resolve(__dirname, '..', '..');
const DB_DATEI = path.join(ROOT, 'store', 'prisma', 'test-unit-projektworker.db');
const DB_URL = `file:${DB_DATEI.replace(/\\/g, '/')}`;

let uhr = 1_800_000_000_000;
let prisma: PrismaClient;
let store: PrismaProjektStore;
let dienst: ProjektWorkerDienst;
let server: Server;
let basis = '';

/* eslint-disable @typescript-eslint/no-explicit-any -- Antworten der HTTP-Wege */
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
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        const id = req.header('x-test-nutzer');
        req.ctx = {
            user: id ? { id, email: '', name: null } : null,
            isSuperUser: false,
            via: (req.header('x-test-via') ?? 'session') as 'session',
        };
        next();
    });
    new ProjektWorkerRouteHandler(dienst, new SameOriginGuard(() => undefined), ROOT).registerRoutes(app);
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    basis = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projekt-worker`;
});

after(async () => {
    server?.close();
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
    const a = await dienst.anmelden(e.daten.code);
    assert.ok(a.ok);
    return { wid: a.daten.wid, schluessel: a.daten.schluessel };
}

/** Ein Aufruf als Worker ueber HTTP: Status und Koerper. */
async function ruf(
    weg: string,
    schluessel?: string,
    body: unknown = {},
    kopf: Record<string, string> = {},
): Promise<{ s: number; b: any }> {
    const r = await fetch(`${basis}/${weg}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(schluessel ? { 'x-slopdogs-worker': schluessel } : {}), ...kopf },
        body: JSON.stringify(body),
    });
    return { s: r.status, b: await r.json() };
}

async function stand(pid: string, nr: number): Promise<string> {
    return (await store.knoten(pid, [nr], false))[0].status;
}

test('Code: einmal, 24 h, nur der Hash liegt in der Datenbank; Tippweise egal; neuer Code macht den Schluessel tot', async () => {
    const pid = await projekt();
    const e = await dienst.eintragen('u1', pid, { name: ' Laptop  eins ', rollen: ['bauen', 'planen', 'bauen'] });
    assert.ok(e.ok);
    assert.match(e.daten.code, /^([0-9A-Z]{4}-){3}[0-9A-Z]{4}$/);
    const getippt = e.daten.code.toLowerCase().replace(/-/g, ' ');
    const zugleich = await Promise.all([ruf('anmelden', undefined, { code: getippt }), ruf('anmelden', undefined, { code: getippt })]);
    assert.deepEqual(zugleich.map((r) => r.s).sort(), [200, 401], 'von zwei Einloesungen gelingt genau eine');
    const a = zugleich.find((r) => r.s === 200)!.b.daten;
    assert.deepEqual([a.name, a.rollen, a.pid], ['Laptop eins', ['planen', 'bauen'], pid]);
    const zeilen = JSON.stringify(await prisma.projektWorker.findMany({ where: { pid } }), (_k, v) =>
        typeof v === 'bigint' ? Number(v) : v,
    );
    assert.ok(!zeilen.includes(a.schluessel) && !zeilen.includes(e.daten.code.replace(/-/g, '')), 'kein Klartext gespeichert');
    const liste = JSON.stringify(await dienst.liste('u1', pid));
    assert.ok(!/hash/i.test(liste) && !liste.includes(a.schluessel));

    assert.equal((await ruf('naechste', a.schluessel)).s, 200);
    const neu = await dienst.neuerCode('u1', pid, a.wid);
    assert.ok(neu.ok);
    assert.equal((await ruf('naechste', a.schluessel)).s, 401, 'alter Schluessel sofort tot');
    uhr += WORKER_CODE_MS;
    assert.equal((await dienst.anmelden(neu.daten.code)).ok, false, 'abgelaufener Code');
});

test('Verwaltung: nur der Besitzer, nur mit Browser-Sitzung einer eigenen Seite', async () => {
    const pid = await projekt();
    const hin = (kopf: Record<string, string>) => ruf(`verwaltung/${pid}`, undefined, { name: 'A', rollen: ['bauen'] }, kopf);
    assert.equal((await hin({})).s, 401);
    assert.equal((await hin({ 'x-test-nutzer': 'u2' })).s, 404, 'fremdes Projekt sieht aus wie keins');
    assert.equal((await hin({ 'x-test-nutzer': 'u1', 'x-test-via': 'bearer' })).s, 403, 'kein Token');
    assert.equal((await hin({ 'x-test-nutzer': 'u1', origin: 'null' })).s, 403, 'keine Sandbox-Seite');
    assert.equal((await hin({ 'x-test-nutzer': 'u1', origin: 'https://fremd.example' })).s, 403);
    const da = await hin({ 'x-test-nutzer': 'u1' });
    assert.equal(da.s, 200);
    const { schluessel } = (await ruf('anmelden', undefined, { code: da.b.daten.code })).b.daten;
    assert.equal((await ruf(`verwaltung/${pid}`, schluessel, { name: 'B', rollen: ['bauen'] })).s, 401, 'der Schluessel verwaltet nichts');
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
    assert.equal(ohne.s, 400, 'ohne Befund zaehlt eine Pruefung nicht');
    const geprueft = await ruf('liefern', b.schluessel, { knoten: nr, ergebnis: 'einwand', befund: 'Nasen brauchen einen Hobel' });
    assert.deepEqual([geprueft.s, geprueft.b.daten.status], [200, 'abnahme'], 'abnehmen tut der Mensch');
    assert.equal((await ruf('naechste', b.schluessel)).b.daten, null, 'nicht zweimal denselben Stand');
    const [e] = await store.ereignisse(pid, { knotenNrs: [nr], grenze: 1, mitText: true });
    assert.deepEqual([e.art, e.kurz, e.wartetAuf], ['begutachtet', 'Einwand (Laptop): Nasen brauchen einen Hobel', 'mensch']);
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
    assert.equal((await ruf('liefern', w[j].schluessel, { knoten: eins, ergebnis: 'erledigt', befund: 'x' })).s, 409);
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
    for (const weg of ['liefern', 'verlaengern', 'zurueckgeben'])
        assert.equal((await ruf(weg, a.schluessel, { knoten: nr, ergebnis: 'erledigt', befund: 'zu spaet' })).s, 409, weg);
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
    assert.equal((await ruf('liefern', a.schluessel, { knoten: nr, ergebnis: 'erledigt', befund: 'x' })).s, 401);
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
        assert.equal((await ruf('lesen', a.schluessel, { op, knoten: nr, ver: 1, art: 'aufgabe', titel: 'x' })).s, 400, op);
    await ruf('liefern', a.schluessel, { op: 'freigeben', knoten: nr, ergebnis: 'bereit', befund: 'x', status: 'freigegeben' });
    assert.equal(await stand(pid, nr), 'bereit', 'die Op waehlt der Server');
    for (const s of [undefined, '', 'sdworker_x', `${a.schluessel}x`]) assert.equal((await ruf('naechste', s)).s, 401);
});

test('geaendert waehrend der Arbeit: das Ergebnis zum alten Stand zaehlt nicht', async () => {
    const pid = await projekt();
    const nr = await aufgabe(pid, 'plan');
    const a = await worker(pid, 'A', ['planen']);
    await ruf('naechste', a.schluessel);
    await mensch(pid, { op: 'aendern', knoten: nr, ver: 1, text: 'anders' });
    assert.equal((await ruf('liefern', a.schluessel, { knoten: nr, ergebnis: 'bereit', befund: 'x' })).s, 409);
    assert.equal((await ruf('naechste', a.schluessel)).b.daten.text, 'anders');
});

test('Projekt geloescht: Worker und Stuecke sind weg; das Programm wird ausgeliefert', async () => {
    const pid = await projekt();
    await aufgabe(pid, 'x', true);
    const a = await worker(pid, 'A', ['bauen']);
    await ruf('naechste', a.schluessel);
    await store.loesche(pid);
    assert.equal((await ruf('naechste', a.schluessel)).s, 401);
    assert.equal((await store.workerVon(pid)).length + (await store.stueckeVon(pid)).length, 0);
    const r = await fetch(`${basis}/programm.mjs`);
    assert.equal(r.status, 200);
    assert.match(await r.text(), /SlopDogs-Worker/);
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
    assert.equal((await ruf('liefern', a.schluessel, { knoten: nr, ergebnis: 'erledigt', befund: 'x' })).s, 409);
    assert.equal((await ruf('naechste', a.schluessel)).b.daten, null);
});

test('Drossel: zu viele Anmeldeversuche einer Minute werden abgewiesen', async () => {
    let letzter = 0;
    for (let i = 0; i < 31; i++) letzter = (await ruf('anmelden', undefined, { code: '0000-0000-0000-0000' })).s;
    assert.equal(letzter, 429);
});
