/**
 * Projekt-Dog (0.13.0): der Dienst hinter der Andockstelle `projekt` und hinter dem Plugin `projekt`, ueber echte Wege.
 *
 *   - A (execute_kennel, P1/P3, Uebergaenge): anlegen, Frage → Antwort → pruefung, pruefen bereit bei offener Frage
 *     abgelehnt, freigeben → uebernehmen → fertig (versionen) → abnehmen, alter ver → konflikt; ohne Body, mit defaultBody,
 *     auf einer alten Version schreibt nichts; es zaehlen nur die erteilten Freigaben, nicht, wer die Dogs geschrieben hat:
 *     der Editor schreibt auch mit Dog des Besitzers, der Besitzer auch mit Dog eines Dritten im unbestaetigten Kennel;
 *     ein Leser am Kennel nur als Besucher (Einstellung und Freigabe am Kennel), nie freigeben; Herkunft agent; eine pid
 *     im Body zaehlt nicht.
 *   - B (/k/ und Cache): Bearer-POST → agent; anonym nur an eine Eingangs-Bindung mit einwerfen = anonym (→ eingang);
 *     Sitzungs-POST schreibt nicht; TTL am Kennel mit ProjektDog abgelehnt; gleicher Body zweimal = zwei Ereignisse.
 *   - Bindungen: mehrere Kennels je Projekt, lesen schreibt nie, tote Bindung (Kennel geloescht, gleiche ID neu angelegt),
 *     deleteVersion aendert nichts, Projekt ohne Bindung bleibt, Rollen-Obergrenzen, Rechte zum Binden, Entzug, ein
 *     Kennel nur einmal exklusiv; eine tote exklusive Bindung in einem fremden Projekt blockiert den Kennel nicht (Ex-Editor,
 *     Neuanlage; das Ereignis dort nennt den Ausloesenden nicht); neu binden nur fuer tote Bindungen (lebend: konflikt, REST
 *     409); Bindungs-Ereignisse ohne Kennel-ID; Loesen und Neu-Binden vergessen die Kopien des Kennels.
 *   - Routen (Plugin `projekt` aus dem Paket): 401, 403 mit Token, Origin null, Liste bis Delete project.
 *   - Worker (Plugin `projekt`): eintragen, holen und liefern ueber den offiziellen MCP-Client, kein anderer Zugang, Rauswurf.
 *
 * Kennels, Dogs und die Projekte der Test-Nutzer raeumt die Suite wieder ab. Die Geburtsstempel (KennelGeburt) ihrer Kennels
 * bleiben stehen: sie ueberleben ein Loeschen absichtlich, und die Ablage hat kein Loeschen dafuer.
 */
import { randomBytes } from 'crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import express from 'express';
import type { IDogPlugin, ProjektVerwaltungsErgebnis } from '@martinschmieschek/slopdogs-core';
import { ProjektDog } from '@martinschmieschek/slopdogs-dogs-projekt';
import type { KennelController } from '../../api/KennelController';
import { KennelRunHandler, type IKennelRunDeps, type ProjektLaufKontext } from '../../api/routes/KennelRunHandler';
import { PluginRouteHandler } from '../../api/routes/PluginRouteHandler';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { SameOriginGuard } from '../../mcp/auth/sameOriginGuard';
import { getKennelTools } from '../../mcp/tools/kennels';
import { pluginWerkzeuge } from '../../mcp/tools/plugins';
import type { ToolDeps } from '../../mcp/tools/types';
import { KennelCallCounter } from '../../services/KennelCallCounter';
import { KennelFingerprints } from '../../services/kennelCache/KennelFingerprint';
import { KennelResultCache } from '../../services/kennelCache/KennelResultCache';
import { ServerPluginHost } from '../../services/plugins/PluginHost';
import { PluginRegistry } from '../../services/plugins/PluginRegistry';
import type { IKennelStatsStore } from '../../store/IKennelStatsStore';
import type { IStore } from '../../store/IStore';
import { MemoryKennelResultStore } from './kennelResultCacheTests';
import { MiniHttp } from './miniHttp';
import type { TestResultSink } from './packageCandidates';
import {
    PROJEKT_PAKET,
    ProjektDienst,
    projektPluginTeile,
    type IProjektStore,
    type ProjektEreignisZeile,
    type ProjektKnotenZeile,
    type ProjektTestKontext,
} from './projektPaket';
import { TestKennels } from './testKennels';

export interface ProjektTestDeps {
    nodesStore: IStore;
    kennelsController: KennelController;
    baseDogsMap: IKennelRunDeps['baseDogsMap'];
    projekte: ProjektTestKontext;
    toolDepsFor: (handler: KennelRunHandler) => ToolDeps;
}

/** Die Antwort des ProjektDog (Lead des Kennels). */
interface Antwort {
    projekt?: string | null;
    ok?: boolean;
    text?: string;
    fehler?: string;
    grund?: string;
}

/** Ein Test-Kennel: Lineage und die Versions-GUID der ersten Version. */
interface Kennel {
    id: string;
    versionId: string;
}

type Art = 'voll' | 'lesen' | 'eingang' | 'gemini' | 'lauscher';

const PREFIX = 'prj-';
/** Der Kennel jedes Falls: Lead ProjektDog, sein Body kommt vom BodyRetriever. */
const DOGS = ['base:ProjektDog', 'base:BodyRetriever'];
/** Ein Stats-Store, der nichts schreibt. */
const NO_STATS = {
    incrementKennelCalls: async () => {},
    readKennelCallAggregates: async () => [],
    deleteKennelStats: async () => {},
} as unknown as IKennelStatsStore;

export class ProjektTests {
    /** Je Lauf eigene Kennel-IDs, damit ein abgebrochener Lauf nichts stehen laesst, worauf der naechste stoesst. */
    private readonly lauf = randomBytes(3).toString('hex');
    private readonly O = `${PREFIX}besitzer`;
    private readonly E = `${PREFIX}editor`;
    private readonly L = `${PREFIX}leser`;
    private readonly F = `${PREFIX}fremd`;
    private readonly nutzer = [this.O, this.E, this.L, this.F];
    private dienst!: ProjektDienst;
    private readonly meldungen: string[] = [];
    /** Kennels, deren Kopien (Ergebnis-Cache, Landing) der Dienst vergessen hat. */
    private readonly vergessen: string[] = [];
    private kennels!: TestKennels;
    private laufHandler!: KennelRunHandler;
    private toolDeps!: ToolDeps;

    constructor(
        private readonly addResult: TestResultSink,
        private readonly deps: ProjektTestDeps,
    ) {}

    private get store(): IProjektStore {
        return this.deps.projekte.store;
    }

    async run(): Promise<void> {
        this.kennels = new TestKennels(this.deps.nodesStore, this.deps.kennelsController);
        this.dienst = new ProjektDienst({
            store: this.store,
            kennels: this.deps.projekte.kennels,
            beiAenderung: (pid) => {
                this.meldungen.push(pid);
            },
            vergiss: (lineageId) => {
                this.vergessen.push(lineageId);
            },
        });
        this.laufHandler = this.handler();
        this.toolDeps = this.deps.toolDepsFor(this.laufHandler);
        try {
            await this.projekteAufraeumen();
            await this.fall(
                'Projekte A: execute_kennel — Frage, Antwort, pruefen, freigeben, uebernehmen, fertig, abnehmen, konflikt',
                () => this.ablaufFall(),
            );
            await this.fall(
                'Projekte A: ohne Body, defaultBody (execute_kennel, GET /k/), alte Version schreiben nicht; pid im Body zaehlt nicht',
                () => this.bodyFall(),
            );
            await this.fall('Projekte A: Freigaben statt Dog-Herkunft — Editor mit Dog des Besitzers, Besitzer mit Dog eines Dritten', () =>
                this.editorFall(),
            );
            await this.fall('Projekte A: Besucher nur mit besucher + Freigabe am Kennel, nie freigeben', () => this.besucherFall());
            await this.fall('Projekte B: /k/ — Bearer schreibt (agent), Sitzung nicht; anonym nur an Eingang mit einwerfen anonym', () =>
                this.kFall(),
            );
            await this.fall('Projekte B: TTL am Kennel mit ProjektDog abgelehnt; gleicher Body zweimal = zwei Ereignisse', () =>
                this.cacheFall(),
            );
            await this.fall('Projekte Bindungen: zwei Kennels, oeffentlich lesen + privat voll, lesen schreibt nie', () =>
                this.mehrereFall(),
            );
            await this.fall(
                'Projekte Leck: anonym GET am oeffentlichen lesen-Kennel ohne Eingangstext; ?op= ohne Body → kein_anfrage_body; Binden ohne ProjektDog abgelehnt',
                () => this.leckFall(),
            );
            await this.fall(
                'Projekte Bindungen: Kennel geloescht → tot, gleiche ID neu → tot, entfernbar; Projekt bleibt in der Liste',
                () => this.totFall(),
            );
            await this.fall('Projekte Bindungen: deleteVersion einer alten Version aendert nichts; eingefroren liest, schreibt nicht', () =>
                this.versionFall(),
            );
            await this.fall('Projekte Bindungen: Rollen-Obergrenze, Rechte zum Binden, Entzug, ein Kennel nur einmal', () =>
                this.rollenFall(),
            );
            await this.fall(
                'Projekte Bindungen: tote exklusive Bindung im fremden Projekt blockiert nicht (Ex-Editor, Neuanlage); Verlauf ohne Kennel-ID',
                () => this.totExklusivFall(),
            );
            await this.fall(
                'Projekte Bindungen: Lauscher nur mit Vorgabe des Melders, meldet ab Bindung; fremde Dog-Klassen bekommen nichts',
                () => this.lauscherFall(),
            );
            await this.fall('Projekte Worker: eintragen, ueber MCP holen und liefern, nur mit eigenem Schluessel, Rauswurf', () =>
                this.workerFall(),
            );
            await this.fall('Projekte Routen: 401, 403 mit Token, Origin null, Liste bis Delete project (4 Tabellen leer)', () =>
                this.routenFall(),
            );
            await this.fall(
                'Projekte Werkzeuge: anlegen, binden, umbenennen, loesen mit Token; Fremde, Editor und ohne Nutzer abgewiesen',
                () => this.werkzeugFall(),
            );
        } finally {
            await this.kennels.cleanup();
            await this.projekteAufraeumen().catch(() => undefined);
        }
    }

    // ------------------------------------------------------------------ A: execute_kennel

    private async ablaufFall(): Promise<void> {
        const pid = await this.projekt(this.O, 'Ablauf');
        const k = (await this.kennel('a1', { ownerId: this.O })).id;
        await this.binde(this.O, pid, k, 'voll');

        const a = await this.schreibe(k, this.O, { op: 'anlegen', art: 'aufgabe', titel: 'Bauen', text: 'Ein Haus' });
        const aufgabe = await this.letzterKnoten(pid);
        ProjektTests.erwarte(a.ok === true && a.projekt === pid && aufgabe.status === 'entwurf', `anlegen: ${JSON.stringify(a)}`);
        ProjektTests.erwarte((await this.letztesEreignis(pid)).vonArt === 'agent', 'Herkunft agent');
        await this.ok(k, this.O, { op: 'vorlegen', knoten: aufgabe.nr, ver: 1 });
        await this.ok(k, this.O, { op: 'pruefen', knoten: aufgabe.nr, ver: 1, ergebnis: 'fragen', fragen: [{ titel: 'Welche Farbe?' }] });
        const frage = await this.letzterKnoten(pid);
        ProjektTests.erwarte((await this.knoten(pid, aufgabe.nr)).status === 'rueckfrage', 'rueckfrage nach pruefen fragen');
        await this.ok(k, this.O, { op: 'antworten', knoten: frage.nr, ver: 1, text: 'Blau' });
        ProjektTests.erwarte((await this.knoten(pid, aufgabe.nr)).status === 'pruefung', 'Antwort → Aufgabe pruefung');
        // Eine offene Kind-Frage haelt pruefen bereit auf.
        await this.ok(k, this.O, { op: 'anlegen', art: 'frage', titel: 'Wie hoch?', eltern: aufgabe.nr });
        const offen = await this.letzterKnoten(pid);
        await this.nein(k, this.O, { op: 'pruefen', knoten: aufgabe.nr, ver: 1, ergebnis: 'bereit' });
        await this.ok(k, this.O, { op: 'antworten', knoten: offen.nr, ver: 1, text: 'Zwei Stockwerke' });
        await this.ok(k, this.O, { op: 'pruefen', knoten: aufgabe.nr, ver: 1, ergebnis: 'bereit' });
        await this.ok(k, this.O, { op: 'freigeben', knoten: aufgabe.nr, ver: 1 });
        await this.ok(k, this.O, { op: 'uebernehmen', knoten: aufgabe.nr, ver: 1 });
        const versionen = [{ lineageId: k, versionId: 'v-1' }];
        await this.ok(k, this.O, { op: 'fertig', knoten: aufgabe.nr, ver: 1, ergebnis: 'erledigt', versionen });
        const gebaut = await this.letztesEreignis(pid);
        ProjektTests.erwarte(
            gebaut.art === 'gebaut' && (JSON.parse(gebaut.versionen ?? '[]') as { lineageId: string }[])[0]?.lineageId === k,
            'versionen im Ereignis',
        );
        // Alter Stand: konflikt, nichts geschrieben.
        const vorher = (await this.store.kopf(pid))!.ereignisNr;
        const alt = await this.schreibe(k, this.O, { op: 'abnehmen', knoten: aufgabe.nr, ver: 7 });
        ProjektTests.erwarte(
            alt.fehler === 'konflikt' && (await this.store.kopf(pid))!.ereignisNr === vorher,
            `alter ver: ${JSON.stringify(alt)}`,
        );
        await this.ok(k, this.O, { op: 'abnehmen', knoten: aufgabe.nr, ver: 1 });
        ProjektTests.erwarte((await this.knoten(pid, aufgabe.nr)).status === 'erledigt', 'abgenommen → erledigt');
        ProjektTests.erwarte(this.meldungen.includes(pid), 'beiAenderung nach dem Schreiben');
    }

    private async bodyFall(): Promise<void> {
        const pid = await this.projekt(this.O, 'Body');
        const anderes = await this.projekt(this.O, 'Anderes');
        const vorgabe = { op: 'anlegen', art: 'frage', titel: 'aus defaultBody' };
        const kd = (await this.kennel('b1', { ownerId: this.O, defaultBody: vorgabe })).id;
        await this.binde(this.O, pid, kd, 'voll');
        const stand = (await this.store.kopf(pid))!.ereignisNr;
        // execute_kennel ohne `body`: es laeuft der defaultBody — der kam nicht vom Aufrufer.
        await this.nein(kd, this.O, undefined, 'kein_anfrage_body');
        // GET /k/ mit defaultBody, auch per Bearer: kein Body des Aufrufers.
        await this.mitApp(async (http) => {
            const r = await http.request('GET', `/k/${kd}`, ProjektTests.kopf(this.O, 'bearer'));
            const a = JSON.parse(r.body) as Antwort;
            ProjektTests.erwarte(r.status === 200 && a.fehler === 'kein_anfrage_body', `GET /k/: ${r.status} ${r.body}`);
        });
        ProjektTests.erwarte((await this.store.kopf(pid))!.ereignisNr === stand, 'ohne Body wurde geschrieben');

        // Eine alte Version (Versions-GUID) schreibt nicht.
        const kv = await this.kennel('b2', { ownerId: this.O });
        await this.binde(this.O, pid, kv.id, 'voll');
        ProjektTests.erwarte((await this.deps.kennelsController.save({ id: kv.id, description: 'zweite Version' })).ok, 'zweite Version');
        await this.nein(kv.versionId, this.O, { op: 'anlegen', art: 'frage', titel: 'alt' }, 'lauf_nicht_eigen', 'keine_kopfversion');
        await this.ok(kv.id, this.O, { op: 'anlegen', art: 'frage', titel: 'Kopf' });

        // Eine pid im Body (oder `projekt`) zaehlt nicht: geschrieben wird ins Projekt der Bindung.
        const a = await this.ok(kd, this.O, { op: 'anlegen', art: 'frage', titel: 'mit pid', pid: anderes, projekt: anderes });
        ProjektTests.erwarte(a.projekt === pid, `Projekt der Antwort: ${a.projekt}`);
        ProjektTests.erwarte((await this.store.kopf(anderes))!.ereignisNr === 0, 'ins Projekt aus dem Body geschrieben');
    }

    private async editorFall(): Promise<void> {
        const pid = await this.projekt(this.O, 'Editor');
        const kb = (await this.kennel('e1', { ownerId: this.O, editors: [this.E] })).id;
        await this.binde(this.O, pid, kb, 'voll');
        await this.ok(kb, this.E, { op: 'anlegen', art: 'frage', titel: 'vom Editor' });
        const e = await this.letztesEreignis(pid);
        ProjektTests.erwarte(e.vonArt === 'agent' && e.von === this.E, `Herkunft: ${e.vonArt}/${e.von}`);
        // Wer die Dogs geschrieben hat, zaehlt nicht — nur die Freigaben (Rolle, Bindung, Einstellung). Ein Dog des Besitzers im
        // Kennel: der Editor schreibt trotzdem (P1), der Besitzer auch.
        const dog = await this.kennels.codeDog('ProjektBesitzerDog', 'return 1;', { visibility: 'public', ownerId: this.O });
        const km = (await this.kennel('e2', { ownerId: this.O, editors: [this.E] }, [...DOGS, dog.lineageId])).id;
        await this.binde(this.O, pid, km, 'voll');
        await this.ok(km, this.E, { op: 'anlegen', art: 'frage', titel: 'Editor mit fremdem Dog' });
        await this.ok(km, this.O, { op: 'anlegen', art: 'frage', titel: 'Besitzer mit eigenem Dog' });
        // Ein Dog eines Dritten in einem unbestaetigten Kennel: der Besitzer schreibt, der Editor auch.
        const dritter = await this.kennels.codeDog('ProjektDritterDog', 'return 1;', { visibility: 'public', ownerId: this.F });
        const kd = (await this.kennel('e3', { ownerId: this.O, editors: [this.E] }, [...DOGS, dritter.lineageId])).id;
        const offen = await this.deps.kennelsController.save({ id: kd, besitzBestaetigtVon: null });
        ProjektTests.erwarte(offen.ok, `Bestaetigung leeren: ${offen.error ?? ''}`);
        const eigenlauf = await this.deps.projekte.kennels.pruefeEigenlauf(kd, this.O);
        ProjektTests.erwarte(!eigenlauf.ok, 'Kennel mit Editor liefe als sein Besitzer');
        await this.binde(this.O, pid, kd, 'voll');
        await this.ok(kd, this.O, { op: 'anlegen', art: 'frage', titel: 'Besitzer mit Dog eines Dritten' });
        await this.ok(kd, this.E, { op: 'anlegen', art: 'frage', titel: 'Editor mit Dog eines Dritten' });
        const e3 = await this.letztesEreignis(pid);
        ProjektTests.erwarte(e3.vonArt === 'agent' && e3.von === this.E, `Herkunft: ${e3.vonArt}/${e3.von}`);
    }

    private async besucherFall(): Promise<void> {
        const pid = await this.projekt(this.O, 'Besucher');
        const kv = (await this.kennel('v1', { ownerId: this.O, viewers: [this.L] })).id;
        await this.binde(this.O, pid, kv, 'voll');
        const frage = { op: 'anlegen', art: 'frage', titel: 'vom Besucher' };
        // Ein Leser am Kennel hat ihn nicht in der Hand: kein P1.
        await this.nein(kv, this.L, frage, 'lauf_nicht_eigen', 'nicht_in_der_hand');
        ProjektTests.daten(await this.dienst.aendern(this.O, pid, { einstellung: { besucher: true, schreiben: 'leser' } }), 'besucher an');
        // Ohne die Freigabe am Kennel (besucherSchreibenVon = Besitzer) bleibt es zu.
        await this.nein(kv, this.L, frage, 'lauf_nicht_eigen');
        ProjektTests.erwarte((await this.deps.kennelsController.save({ id: kv, besucherSchreibenVon: this.O })).ok, 'Freigabe am Kennel');
        await this.ok(kv, this.L, frage);
        const e = await this.letztesEreignis(pid);
        ProjektTests.erwarte(e.vonArt === 'agent' && e.von === this.L, `Herkunft: ${e.vonArt}/${e.von}`);
        // Freigeben nie als Besucher — auch wenn die Einstellung es zuliesse.
        ProjektTests.daten(
            await this.dienst.aendern(this.O, pid, { einstellung: { freigeben: 'editor', worker: 'leser' } }),
            'freigeben editor',
        );
        await this.ok(kv, this.O, { op: 'anlegen', art: 'aufgabe', titel: 'Aufgabe' });
        const aufgabe = await this.letzterKnoten(pid);
        await this.ok(kv, this.O, { op: 'vorlegen', knoten: aufgabe.nr, ver: 1 });
        await this.ok(kv, this.L, { op: 'pruefen', knoten: aufgabe.nr, ver: 1, ergebnis: 'bereit' });
        await this.nein(kv, this.L, { op: 'freigeben', knoten: aufgabe.nr, ver: 1 }, 'lauf_nicht_eigen', 'nicht_fuer_besucher');
        // Ein Fremder ohne Leserecht kommt gar nicht an den Kennel.
        ProjektTests.erwarte((await this.roh(kv, this.F, frage)).isError, 'Fremder ohne Leserecht hat den Kennel ausgefuehrt');
    }

    // ------------------------------------------------------------------ B: /k/ und Cache

    private async kFall(): Promise<void> {
        const pid = await this.projekt(this.O, 'Weg');
        const kb = (await this.kennel('k1', { ownerId: this.O })).id;
        await this.binde(this.O, pid, kb, 'voll');
        const ke = (await this.kennel('k2', { ownerId: this.O, visibility: 'public' })).id;
        // Unbestaetigt: fuer den Eingang zaehlt nur die Einstellung `einwerfen`, nicht die Besitz-Bestaetigung.
        ProjektTests.erwarte((await this.deps.kennelsController.save({ id: ke, besitzBestaetigtVon: null })).ok, 'Eingang unbestaetigt');
        await this.binde(this.O, pid, ke, 'eingang');
        const kp = (await this.kennel('k3', { ownerId: this.O })).id;
        await this.binde(this.O, pid, kp, 'eingang');
        await this.mitApp(async (http) => {
            const post = async (kennel: string, kopf: Record<string, string>, body: unknown): Promise<{ status: number; a: Antwort }> => {
                const r = await http.request('POST', `/k/${kennel}`, kopf, body);
                let a: Antwort = {};
                try {
                    a = JSON.parse(r.body) as Antwort;
                } catch {
                    a = {};
                }
                return { status: r.status, a };
            };
            const frage = { op: 'anlegen', art: 'frage', titel: 'per HTTP' };
            const bearer = await post(kb, ProjektTests.kopf(this.O, 'bearer'), frage);
            ProjektTests.erwarte(bearer.status === 200 && bearer.a.ok === true, `Bearer: ${bearer.status} ${JSON.stringify(bearer.a)}`);
            const e = await this.letztesEreignis(pid);
            ProjektTests.erwarte(e.vonArt === 'agent' && e.von === this.O, `Bearer-Herkunft: ${e.vonArt}`);
            const stand = (await this.store.kopf(pid))!.ereignisNr;
            const sitzung = await post(kb, ProjektTests.kopf(this.O, 'session'), frage);
            ProjektTests.erwarte(
                sitzung.a.ok === false && sitzung.a.fehler === 'lauf_nicht_eigen' && sitzung.a.grund === 'weg_sitzung',
                `Sitzung: ${JSON.stringify(sitzung.a)}`,
            );
            // Anonym an den Eingang (unbestaetigter Kennel): nur mit einwerfen = anonym.
            const einwurf = { op: 'einwerfen', titel: 'Feedback', text: 'gut' };
            const zu = await post(ke, {}, einwurf);
            ProjektTests.erwarte(zu.a.ok === false && zu.a.fehler === 'keine_rechte', `anonym ohne Einstellung: ${JSON.stringify(zu.a)}`);
            ProjektTests.erwarte((await this.store.kopf(pid))!.ereignisNr === stand, 'abgelehnt, aber geschrieben');
            ProjektTests.daten(await this.dienst.aendern(this.O, pid, { einstellung: { einwerfen: 'anonym' } }), 'einwerfen anonym');
            const offen = await post(ke, {}, einwurf);
            ProjektTests.erwarte(offen.a.ok === true, `anonym an den Eingang: ${offen.status} ${JSON.stringify(offen.a)}`);
            const eingang = await this.letztesEreignis(pid);
            ProjektTests.erwarte(
                eingang.vonArt === 'eingang' && eingang.von === '' && eingang.art === 'eingang',
                `Eingang: ${JSON.stringify(eingang)}`,
            );
            // Der Eingang ist zum Einwerfen da — lesen geht dort nicht.
            const lesen = await post(ke, {}, { ansicht: 'ueberblick' });
            ProjektTests.erwarte(lesen.a.ok === false && lesen.a.fehler === 'keine_rechte', `Eingang lesen: ${JSON.stringify(lesen.a)}`);
            const nachEinwurf = (await this.store.kopf(pid))!.ereignisNr;
            // Privater Eingangs-Kennel: anonym kommt nicht hin.
            const privat = await post(kp, {}, einwurf);
            ProjektTests.erwarte(privat.a.ok !== true, `privater Eingang anonym: ${privat.status}`);
            ProjektTests.erwarte((await this.store.kopf(pid))!.ereignisNr === nachEinwurf, 'privater Eingang hat geschrieben');
        });
    }

    private async cacheFall(): Promise<void> {
        const pid = await this.projekt(this.O, 'Cache');
        const kc = (await this.kennel('c1', { ownerId: this.O })).id;
        await this.binde(this.O, pid, kc, 'voll');
        const ttl = await this.deps.kennelsController.save({ id: kc, resultCacheTtl: 60 });
        ProjektTests.erwarte(
            !ttl.ok && (ttl as { code?: string }).code === 'result_cache_ttl_refused',
            `TTL: ${ttl.ok} ${(ttl as { code?: string }).code ?? ''} ${ttl.error ?? ''}`,
        );
        const vorher = (await this.store.kopf(pid))!.ereignisNr;
        const body = { op: 'anlegen', art: 'frage', titel: 'zweimal' };
        await this.ok(kc, this.O, body);
        await this.ok(kc, this.O, body);
        const kopf = (await this.store.kopf(pid))!;
        ProjektTests.erwarte(kopf.ereignisNr === vorher + 2 && kopf.knotenNr === 2, `zwei Laeufe: ${kopf.ereignisNr - vorher} Ereignisse`);
    }

    // ------------------------------------------------------------------ Bindungen

    private async mehrereFall(): Promise<void> {
        const pid = await this.projekt(this.O, 'Mehrere');
        const kv = (await this.kennel('m1', { ownerId: this.O })).id;
        const kl = (await this.kennel('m2', { ownerId: this.O, visibility: 'public' })).id;
        await this.binde(this.O, pid, kv, 'voll');
        await this.binde(this.O, pid, kl, 'lesen');
        await this.ok(kv, this.O, { op: 'anlegen', art: 'bereich', titel: 'Sichtbar' });
        // Anonym liest ueber den oeffentlichen Lesen-Kennel.
        const blick = await this.schreibe(kl, null);
        ProjektTests.erwarte(
            blick.ok === true && blick.projekt === pid && String(blick.text).includes('Sichtbar'),
            `anonym lesen: ${JSON.stringify(blick)}`,
        );
        await this.nein(kl, null, { op: 'anlegen', art: 'frage', titel: 'anonym' }, 'lauf_nicht_eigen');
        // Auch der Besitzer schreibt nie ueber eine Lesen-Bindung.
        await this.nein(kl, this.O, { op: 'anlegen', art: 'frage', titel: 'ueber lesen' }, 'keine_rechte', 'bindung_lesen');
        // Der private Voll-Kennel bleibt fuer Anonyme zu.
        ProjektTests.erwarte((await this.roh(kv, null)).isError, 'privater Kennel anonym gelaufen');
        const sicht = ProjektTests.daten(await this.dienst.sicht(this.O, pid), 'sicht');
        ProjektTests.erwarte(sicht.bindungen.length === 2 && sicht.bindungen.every((b) => b.lebt), 'zwei lebende Bindungen');
    }

    /**
     * Leck 19.12.: eine oeffentliche lesen-Bindung gab per Query jede Ansicht frei, auch den Volltext fremder Eingaenge. Anonym
     * per GET /k/ (ohne Body, Ansicht aus der Query): kein Titel, Kurz oder Text eines Eingangs in irgendeiner Ansicht; der
     * Besitzer sieht denselben Eingang ueber seinen voll-Kennel. Dazu: ein op nur in der Query schreibt nie und sagt es.
     */
    private async leckFall(): Promise<void> {
        const pid = await this.projekt(this.O, 'Leck');
        const kv = (await this.kennel('lk1', { ownerId: this.O })).id;
        const kl = (await this.kennel('lk2', { ownerId: this.O, visibility: 'public' })).id;
        const ke = (await this.kennel('lk3', { ownerId: this.O, visibility: 'public' })).id;
        await this.binde(this.O, pid, kv, 'voll');
        await this.binde(this.O, pid, kl, 'lesen');
        await this.binde(this.O, pid, ke, 'eingang');
        ProjektTests.daten(await this.dienst.aendern(this.O, pid, { einstellung: { einwerfen: 'anonym' } }), 'einwerfen anonym');
        await this.ok(kv, this.O, { op: 'anlegen', art: 'frage', titel: 'Oeffentliche Frage' });
        const marke = 'LECKMARKE-7f3';
        const json = { accept: 'application/json' };
        await this.mitApp(async (http) => {
            const einwurf = await http.request(
                'POST',
                `/k/${ke}`,
                {},
                { op: 'einwerfen', titel: `${marke} Titel`, kurz: `${marke} kurz`, text: `${marke} Text` },
            );
            const e = JSON.parse(einwurf.body) as Antwort;
            const eingang = Number(/K(\d+)/.exec(String(e.text))?.[1]);
            ProjektTests.erwarte(e.ok === true && eingang > 0, `anonym einwerfen: ${einwurf.status} ${einwurf.body}`);
            const abfragen = [
                `?ansicht=detail&knoten=${eingang}`,
                '?ansicht=verlauf&n=50',
                `?ansicht=verlauf&knoten=${eingang}`,
                '?ansicht=wartet&auf=mensch',
                '?ansicht=knoten&tiefe=5',
                `?ansicht=knoten&knoten=${eingang}`,
                '',
            ];
            for (const q of abfragen) {
                const r = await http.request('GET', `/k/${kl}${q}`, json);
                ProjektTests.erwarte(
                    r.status === 200 && !r.body.includes(marke),
                    `anonym GET ${q || '(ohne Query)'}: ${r.status} ${r.body.slice(0, 300)}`,
                );
            }
            const detail = JSON.parse((await http.request('GET', `/k/${kl}?ansicht=detail&knoten=${eingang}`, json)).body) as Antwort;
            ProjektTests.erwarte(
                detail.ok === false && detail.fehler === 'nicht_gefunden',
                `anonym detail Eingang: ${JSON.stringify(detail)}`,
            );
            const blick = JSON.parse((await http.request('GET', `/k/${kl}`, json)).body) as Antwort;
            ProjektTests.erwarte(
                blick.ok === true &&
                    String(blick.text).includes('Oeffentliche Frage') &&
                    String(blick.text).includes('1 Eingaenge nicht sichtbar'),
                `anonym ueberblick: ${JSON.stringify(blick)}`,
            );
            // Gegenprobe: dieselbe Abfrage des Besitzers ueber den voll-Kennel zeigt den Eingang (sonst bestuende auch ein Fehler).
            const besitzer = await http.request('GET', `/k/${kv}?ansicht=detail&knoten=${eingang}`, ProjektTests.kopf(this.O, 'bearer'));
            ProjektTests.erwarte(
                besitzer.status === 200 && besitzer.body.includes(`${marke} Text`),
                `Besitzer detail: ${besitzer.body.slice(0, 300)}`,
            );

            // GET mit op nur in der Query: nie geschrieben, nie still eine Ansicht.
            const stand = (await this.store.kopf(pid))!.ereignisNr;
            const get = await http.request('GET', `/k/${kv}?op=anlegen&art=frage&titel=GETschreib`, ProjektTests.kopf(this.O, 'bearer'));
            const g = JSON.parse(get.body) as Antwort;
            ProjektTests.erwarte(g.ok === false && g.fehler === 'kein_anfrage_body' && g.grund === 'op_in_query', `GET ?op=: ${get.body}`);
            ProjektTests.erwarte((await this.store.kopf(pid))!.ereignisNr === stand, 'GET ?op= hat geschrieben');
        });
        // Binden ohne base:ProjektDog: abgelehnt, mit Hinweis; als Lauscher geht es.
        const ohne = (await this.kennel('lk4', { ownerId: this.O }, ['base:BodyRetriever'])).id;
        const r = await this.dienst.binden(this.O, pid, { kennel: ohne, art: 'voll' });
        ProjektTests.erwarte(
            !r.ok && r.fehler === 'ungueltig' && r.text.startsWith('Add base:ProjektDog'),
            `ohne ProjektDog: ${JSON.stringify(r)}`,
        );
    }

    private async totFall(): Promise<void> {
        const pid = await this.projekt(this.O, 'Tot');
        const kt = (await this.kennel('t1', { ownerId: this.O })).id;
        await this.binde(this.O, pid, kt, 'voll');
        await this.ok(kt, this.O, { op: 'anlegen', art: 'frage', titel: 'vor dem Loeschen' });
        const knoten = (await this.store.kopf(pid))!.knotenNr;
        ProjektTests.erwarte((await this.deps.kennelsController.delete(kt)).ok, 'Kennel loeschen');
        ProjektTests.erwarte((await this.store.kopf(pid))?.knotenNr === knoten, 'Projekt nach Kennel-Loeschen weg');
        let sicht = ProjektTests.daten(await this.dienst.sicht(this.O, pid), 'sicht');
        ProjektTests.erwarte(
            sicht.bindungen[0]?.lebt === false && sicht.bindungen[0]?.grund === 'kennel_fehlt',
            `tot: ${JSON.stringify(sicht.bindungen)}`,
        );
        // Ein anderer Nutzer legt dieselbe ID neu an: die alte Bindung gibt ihm nichts.
        await this.kennels.kennel({ id: kt, name: 'neu', dogIds: DOGS, visibility: 'private', ownerId: this.F } as never);
        await this.nein(kt, this.F, { op: 'anlegen', art: 'frage', titel: 'geerbt?' }, 'bindung_tot', 'neu_angelegt');
        await this.nein(kt, this.F, {}, 'bindung_tot');
        sicht = ProjektTests.daten(await this.dienst.sicht(this.O, pid), 'sicht');
        ProjektTests.erwarte(
            sicht.bindungen[0]?.grund === 'neu_angelegt' && sicht.bindungen[0]?.kennelName === null,
            `neu: ${JSON.stringify(sicht.bindungen)}`,
        );
        ProjektTests.erwarte((await this.store.kopf(pid))?.knotenNr === knoten, 'tote Bindung hat geschrieben');
        // Neu binden darf der Projekt-Besitzer hier nicht (fremder Kennel), entfernen schon.
        const neu = await this.dienst.neuBinden(this.O, pid, kt);
        ProjektTests.erwarte(!neu.ok && neu.fehler === 'nicht_gefunden', `neu binden fremd: ${JSON.stringify(neu)}`);
        ProjektTests.daten(await this.dienst.loesen(this.O, pid, kt), 'tote Bindung entfernen');
        const liste = ProjektTests.daten(await this.dienst.liste(this.O), 'liste');
        const eintrag = liste.find((p) => p.pid === pid);
        ProjektTests.erwarte(
            eintrag?.rolle === 'besitzer' && eintrag.bindungen === 0,
            `Projekt ohne Bindung in der Liste: ${JSON.stringify(eintrag)}`,
        );
    }

    private async versionFall(): Promise<void> {
        const pid = await this.projekt(this.O, 'Version');
        const k = await this.kennel('d1', { ownerId: this.O });
        await this.binde(this.O, pid, k.id, 'voll');
        ProjektTests.erwarte((await this.deps.kennelsController.save({ id: k.id, description: 'v2' })).ok, 'zweite Version');
        const weg = await this.deps.kennelsController.deleteRef(k.versionId);
        ProjektTests.erwarte(weg.ok && weg.scope === 'version', `deleteVersion: ${JSON.stringify(weg)}`);
        const sicht = ProjektTests.daten(await this.dienst.sicht(this.O, pid), 'sicht');
        ProjektTests.erwarte(sicht.bindungen[0]?.lebt === true, 'Bindung nach deleteVersion tot');
        await this.ok(k.id, this.O, { op: 'anlegen', art: 'frage', titel: 'nach deleteVersion' });
        // Eingefroren: die Bindung lebt und liest, geschrieben wird nicht — auch nicht vom Besitzer.
        ProjektTests.erwarte((await this.deps.kennelsController.setFrozen(k.id, true)).ok, 'einfrieren');
        const stand = (await this.store.kopf(pid))!.ereignisNr;
        await this.nein(k.id, this.O, { op: 'anlegen', art: 'frage', titel: 'eingefroren' }, 'eingefroren');
        ProjektTests.erwarte((await this.schreibe(k.id, this.O)).ok === true, 'eingefroren lesen');
        ProjektTests.erwarte((await this.store.kopf(pid))!.ereignisNr === stand, 'eingefroren geschrieben');
        ProjektTests.erwarte((await this.deps.kennelsController.setFrozen(k.id, false)).ok, 'auftauen');
    }

    private async rollenFall(): Promise<void> {
        const pid = await this.projekt(this.O, 'Rollen');
        const ko = (await this.kennel('r1', { ownerId: this.O, editors: [this.E] })).id;
        await this.binde(this.O, pid, ko, 'voll');
        ProjektTests.erwarte(
            ProjektTests.daten(await this.dienst.liste(this.E), 'liste E').some((p) => p.pid === pid && p.rolle === 'editor'),
            'Editor findet das Projekt in seiner Liste',
        );
        // Der Editor bindet seinen eigenen Kennel (binden = editor): gebunden als editor.
        const ke = (await this.kennel('r2', { ownerId: this.E, viewers: [this.L] })).id;
        await this.binde(this.E, pid, ke, 'voll');
        const sicht = ProjektTests.daten(await this.dienst.sicht(this.E, pid), 'sicht E');
        ProjektTests.erwarte(sicht.bindungen.find((b) => b.kennel === ke)?.gebundenAls === 'editor', 'gebundenAls editor');
        ProjektTests.erwarte((await this.rolleImLauf(ke, this.L)) === 'leser', 'Leser seines Kennels hoechstens leser');
        ProjektTests.erwarte((await this.rolleImLauf(ke, this.E)) === 'editor', 'der Editor selbst hoechstens editor');
        ProjektTests.erwarte((await this.rolleImLauf(ko, this.O)) === 'besitzer', 'Besitzer ueber seine Bindung');
        // Ohne canMutate kein Binden: ein Kennel, an dem der Editor nur Leser ist.
        const kr = (await this.kennel('r3', { ownerId: this.F, viewers: [this.E] })).id;
        const fremd = await this.dienst.binden(this.E, pid, { kennel: kr, art: 'voll' });
        ProjektTests.erwarte(!fremd.ok && fremd.fehler === 'keine_rechte', `ohne canMutate: ${JSON.stringify(fremd)}`);
        // binden = besitzer: der Editor nicht mehr.
        ProjektTests.daten(await this.dienst.aendern(this.O, pid, { einstellung: { binden: 'besitzer' } }), 'binden besitzer');
        const ke2 = (await this.kennel('r4', { ownerId: this.E })).id;
        const zu = await this.dienst.binden(this.E, pid, { kennel: ke2, art: 'voll' });
        ProjektTests.erwarte(!zu.ok && zu.fehler === 'keine_rechte', `binden besitzer, Editor: ${JSON.stringify(zu)}`);
        ProjektTests.daten(await this.dienst.aendern(this.O, pid, { einstellung: { binden: 'editor' } }), 'binden editor');
        // Ein Kennel hat hoechstens eine exklusive Bindung ueber alle Projekte.
        const zweites = await this.projekt(this.O, 'Zweites');
        const doppelt = await this.dienst.binden(this.O, zweites, { kennel: ko, art: 'voll' });
        ProjektTests.erwarte(!doppelt.ok && doppelt.fehler === 'konflikt', `zweimal voll: ${JSON.stringify(doppelt)}`);
        // Entzug: E nicht mehr Editor am Besitzer-Kennel — seine Bindung gibt nur noch, was er jetzt hat (nichts).
        ProjektTests.erwarte((await this.deps.kennelsController.save({ id: ko, editors: [] })).ok, 'Editor entziehen');
        ProjektTests.erwarte((await this.rolleImLauf(ke, this.L)) === 'keine', 'Leser nach Entzug');
        ProjektTests.erwarte((await this.rolleImLauf(ke, this.E)) === 'keine', 'Editor nach Entzug');
        const weg = await this.dienst.sicht(this.E, pid);
        ProjektTests.erwarte(!weg.ok && weg.fehler === 'nicht_gefunden', 'Sicht nach Entzug');
        ProjektTests.erwarte(
            !ProjektTests.daten(await this.dienst.liste(this.E), 'liste E').some((p) => p.pid === pid),
            'Liste nach Entzug',
        );
    }

    private async totExklusivFall(): Promise<void> {
        // Ex-Editor: E bindet den Kennel von O (E ist Editor) an sein eigenes Projekt; solange E das Recht hat, haelt die Bindung.
        const pe = await this.projekt(this.E, 'Ex-Editor');
        const k = (await this.kennel('x1', { ownerId: this.O, editors: [this.E] })).id;
        await this.binde(this.E, pe, k, 'voll');
        const po = await this.projekt(this.O, 'Zurueckgeholt');
        const besetzt = await this.dienst.binden(this.O, po, { kennel: k, art: 'voll' });
        ProjektTests.erwarte(!besetzt.ok && besetzt.fehler === 'konflikt', `lebende Bindung: ${JSON.stringify(besetzt)}`);
        ProjektTests.erwarte((await this.store.zugaenge(pe)).length === 1, 'lebende Bindung entfernt');
        // O entzieht E das Recht: Es Bindung ist tot, O bindet seinen Kennel an sein eigenes Projekt.
        ProjektTests.erwarte((await this.deps.kennelsController.save({ id: k, editors: [] })).ok, 'Editor entziehen');
        await this.binde(this.O, po, k, 'voll');
        ProjektTests.erwarte((await this.store.zugaenge(pe)).length === 0, 'tote Bindung im Projekt von E steht noch');
        const sichtE = ProjektTests.daten(await this.dienst.sicht(this.E, pe), 'sicht E');
        ProjektTests.erwarte(sichtE.bindungen.length === 0, `Es Projekt zeigt die Bindung: ${JSON.stringify(sichtE.bindungen)}`);
        const entfernt = await this.letztesEreignis(pe);
        ProjektTests.erwarte(
            entfernt.art === 'bindung' && entfernt.kurz === 'Dead binding removed (voll)' && entfernt.von === '',
            `Ereignis im Projekt von E: ${entfernt.art} ${entfernt.kurz} von=${entfernt.von}`,
        );
        ProjektTests.erwarte(this.vergessen.includes(k), 'Kopien des Kennels nicht vergessen');
        await this.ok(k, this.O, { op: 'anlegen', art: 'frage', titel: 'zurueck beim Besitzer' });
        ProjektTests.erwarte((await this.store.kopf(po))!.knotenNr === 1, 'nicht ins Projekt von O geschrieben');

        // Neuanlage: Kennel geloescht, dieselbe ID von F neu angelegt — F bindet sie an sein Projekt.
        const pn = await this.projekt(this.O, 'Vor der Neuanlage');
        const kn = (await this.kennel('x2', { ownerId: this.O })).id;
        await this.binde(this.O, pn, kn, 'voll');
        ProjektTests.erwarte((await this.deps.kennelsController.delete(kn)).ok, 'Kennel loeschen');
        await this.kennels.kennel({ id: kn, name: 'neu', dogIds: DOGS, visibility: 'private', ownerId: this.F } as never);
        const pf = await this.projekt(this.F, 'Nach der Neuanlage');
        await this.binde(this.F, pf, kn, 'voll');
        ProjektTests.erwarte((await this.store.zugaenge(pn)).length === 0, 'tote Bindung nach Neuanlage steht noch');
        await this.ok(kn, this.F, { op: 'anlegen', art: 'frage', titel: 'neuer Besitzer' });
        ProjektTests.erwarte((await this.store.kopf(pf))!.knotenNr === 1, 'nicht ins Projekt von F geschrieben');

        // Bindungs-Ereignisse nennen nie die Kennel-ID (jeder Leser sieht den Verlauf); Loesen und Neu-Binden vergessen Kopien.
        // Neu binden nur fuer eine tote Bindung (Nira F2): die lebende bleibt, wie sie ist.
        const lebend = await this.dienst.neuBinden(this.F, pf, kn);
        ProjektTests.erwarte(
            !lebend.ok && lebend.fehler === 'konflikt' && lebend.text === 'This binding is alive.',
            `neu binden lebend: ${JSON.stringify(lebend)}`,
        );
        // Tot machen (neu angelegt, derselbe Besitzer), dann neu binden.
        ProjektTests.erwarte((await this.deps.kennelsController.delete(kn)).ok, 'Kennel loeschen (2)');
        await this.kennels.kennel({ id: kn, name: 'noch einmal neu', dogIds: DOGS, visibility: 'private', ownerId: this.F } as never);
        this.vergessen.length = 0;
        ProjektTests.daten(await this.dienst.neuBinden(this.F, pf, kn), 'neu binden');
        ProjektTests.erwarte(this.vergessen.includes(kn), 'neu binden vergisst die Kopien nicht');
        this.vergessen.length = 0;
        ProjektTests.daten(await this.dienst.loesen(this.F, pf, kn), 'loesen');
        ProjektTests.erwarte(this.vergessen.includes(kn), 'loesen vergisst die Kopien nicht');
        for (const pid of [pe, po, pn, pf]) {
            const verlauf = await this.store.ereignisse(pid, { grenze: 50 });
            const mitId = verlauf.filter((e) => e.art === 'bindung' && (e.kurz.includes(k) || e.kurz.includes(kn)));
            ProjektTests.erwarte(mitId.length === 0, `Kennel-ID im Verlauf: ${mitId.map((e) => e.kurz).join(' | ')}`);
        }
        const arten = (await this.store.ereignisse(pf, { grenze: 50 })).filter((e) => e.art === 'bindung').map((e) => e.kurz);
        ProjektTests.erwarte(
            arten.includes('Kennel bound (voll)') && arten.includes('Kennel rebound (voll)') && arten.includes('Kennel unbound (voll)'),
            `Bindungs-Ereignisse: ${arten.join(' | ')}`,
        );
        // Delete project vergisst die Kopien aller Kennels, die noch gebunden waren.
        this.vergessen.length = 0;
        const titel = (await this.store.kopf(po))!.titel;
        ProjektTests.daten(await this.dienst.loeschen(this.O, po, titel), 'Delete project');
        ProjektTests.erwarte(this.vergessen.includes(k), 'loeschen vergisst die Kopien nicht');
    }

    private async lauscherFall(): Promise<void> {
        const pid = await this.projekt(this.O, 'Lauscher');
        const kv = (await this.kennel('l1', { ownerId: this.O })).id;
        await this.binde(this.O, pid, kv, 'voll');
        await this.ok(kv, this.O, { op: 'anlegen', art: 'frage', titel: 'vor dem Lauscher' });
        const kl = (await this.kennel('l2', { ownerId: this.O })).id;
        const arten = await this.dienst.binden(this.O, pid, { kennel: kl, art: 'voll', arten: ['angelegt'] });
        ProjektTests.erwarte(!arten.ok && arten.fehler === 'ungueltig', 'arten nur fuer Lauscher');
        ProjektTests.daten(
            await this.dienst.binden(this.O, pid, { kennel: kl, art: 'lauscher', arten: ['angelegt', 'wartet_mensch'] }),
            'Lauscher',
        );
        // Ein neuer Lauscher meldet ab seiner Bindung (das Bindungs-Ereignis eingeschlossen), nicht die ganze Geschichte.
        const zeile = await this.store.zugang(pid, kl);
        ProjektTests.erwarte(zeile?.gemeldetBis === (await this.store.kopf(pid))!.ereignisNr, `gemeldetBis: ${zeile?.gemeldetBis}`);
        // Das Projekt eines Lauscher-Laufs kommt nur aus der Vorgabe des Melders, und nur auf dem Weg `lauscher`.
        const lauf = (weg: 'mcp' | 'lauscher', vorgabe: string | null) =>
            this.dienst
                .laufAnbieter({ ...this.laufKontext(kl, this.O), weg, projektVorgabe: vorgabe })
                .projekt({ dog: 'ProjektDog', klasse: ProjektDog });
        ProjektTests.erwarte((await lauf('mcp', null)) === null, 'Lauscher-Kennel ohne Vorgabe hat ein Projekt');
        ProjektTests.erwarte((await lauf('mcp', pid)) === null, 'Vorgabe ausserhalb des Lauscher-Wegs');
        ProjektTests.erwarte((await lauf('lauscher', pid))?.art === 'lauscher', 'Lauscher-Lauf mit Vorgabe');
        ProjektTests.erwarte((await lauf('lauscher', 'gibtsnicht00')) === null, 'Vorgabe ohne Bindung');
        ProjektTests.erwarte(
            (await this.dienst
                .laufAnbieter({ ...this.laufKontext(kv, this.O), weg: 'lauscher', projektVorgabe: pid })
                .projekt({ dog: 'ProjektDog', klasse: ProjektDog })) === null,
            'Vorgabe an einer Voll-Bindung',
        );
        // Nur Klassen aus dem Paket dogs-projekt bekommen ein Projekt — fremde auch keine Luecke.
        class FremderDog {}
        ProjektTests.erwarte(
            this.deps.projekte.klasseErlaubt(ProjektDog) && !this.deps.projekte.klasseErlaubt(FremderDog),
            'Paket-Pruefung',
        );
        const erweitert = this.deps.projekte.laufErweiterung(this.dienst)(this.laufKontext(kv, this.O));
        ProjektTests.erwarte((await erweitert.projekt({ dog: 'FremderDog', klasse: FremderDog })) === null, 'fremde Klasse mit Projekt');
        ProjektTests.erwarte((await erweitert.luecke?.({ dog: 'FremderDog', klasse: FremderDog })) === null, 'fremde Klasse mit Luecke');
        ProjektTests.erwarte(
            (await erweitert.projekt({ dog: 'ProjektDog', klasse: ProjektDog }))?.projekt === pid,
            'ProjektDog ohne Projekt',
        );
    }

    // ------------------------------------------------------------------ Routen (Plugin `projekt`)

    /** Dieselbe Verwaltung ueber MCP: der Nutzer kommt aus der Anmeldung, die Rechte rechnet der Dienst wie bei den Routen. */
    private async werkzeugFall(): Promise<void> {
        const registry = this.registry();
        const werkzeuge = pluginWerkzeuge(registry, []);
        const namen = werkzeuge.map((w) => w.name).join(',');
        ProjektTests.erwarte(namen === 'projekt_liste,projekt_anlegen,projekt_umbenennen,projekt_binden,projekt_loesen', `Namen: ${namen}`);
        const rufe = async (name: string, args: Record<string, unknown>, id: string | null): Promise<{ fehler: boolean; text: string }> => {
            const ctx: AuthCtx = id
                ? { user: { id, email: `${id}@test.invalid`, name: null }, isSuperUser: false, via: 'bearer' }
                : { user: null, isSuperUser: true };
            const out = await werkzeuge.find((w) => w.name === name)!.handler(args, ctx, {} as ToolDeps);
            return { fehler: out.isError === true, text: out.content.map((c) => c.text).join('') };
        };
        const gut = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
            const r = await rufe(name, args, this.O);
            ProjektTests.erwarte(!r.fehler, `${name}: ${r.text}`);
            ProjektTests.erwarte(!r.text.includes(this.O), `${name} nennt eine Nutzer-ID`);
            return JSON.parse(r.text) as Record<string, unknown>;
        };
        const nein = async (name: string, args: Record<string, unknown>, id: string | null, code: string): Promise<void> => {
            const r = await rufe(name, args, id);
            ProjektTests.erwarte(r.fehler && r.text.includes(`${code}: `), `${name} erwartet ${code}: ${r.text}`);
        };
        const pid = String((await gut('projekt_anlegen', { titel: 'Von der KI' })).pid);
        const k = await this.kennel('w2', { ownerId: this.O });
        const fremd = await this.kennel('w3', { ownerId: this.F });
        const gebunden = (await gut('projekt_binden', { pid, kennel: k.id })).bindungen as { kennel: string; art: string; lebt: boolean }[];
        ProjektTests.erwarte(gebunden.length === 1 && gebunden[0].kennel === k.id && gebunden[0].art === 'voll', JSON.stringify(gebunden));
        await this.ok(k.id, this.O, { op: 'anlegen', art: 'frage', titel: 'Aus dem Lauf' });
        await nein('projekt_binden', { pid, kennel: k.id, erneuern: true }, this.O, 'konflikt');
        // Ein fremder privater Kennel sieht aus wie keiner; ein fremdes Projekt auch.
        await nein('projekt_binden', { pid, kennel: fremd.id }, this.O, 'nicht_gefunden');
        for (const [name, args] of [
            ['projekt_liste', { pid }],
            ['projekt_umbenennen', { pid, titel: 'gekapert' }],
            ['projekt_binden', { pid, kennel: fremd.id }],
            ['projekt_loesen', { pid, kennel: k.id }],
        ] as const) {
            await nein(name, args, this.F, 'nicht_gefunden');
            await nein(name, args, null, 'no_identity');
        }
        // Was das Projekt weitergaebe, bindet kein Werkzeug: oeffentlich, run-only, geteilt, fremd mit Editor-Recht, Lauscher.
        const teilend = [
            await this.kennel('w4', { ownerId: this.O, visibility: 'public' }),
            await this.kennel('w5', { ownerId: this.O, visibility: 'run-only' }),
            await this.kennel('w6', { ownerId: this.O, editors: [this.E] }),
            await this.kennel('w7', { ownerId: this.O, viewers: [this.L] }),
            await this.kennel('w8', { ownerId: this.O, runners: [this.L] }),
            await this.kennel('w9', { ownerId: this.F, editors: [this.O] }),
        ];
        for (const t of teilend) await nein('projekt_binden', { pid, kennel: t.id }, this.O, 'keine_rechte');
        const allein = await this.kennel('w10', { ownerId: this.O });
        await nein('projekt_binden', { pid, kennel: allein.id, art: 'lauscher' }, this.O, 'keine_rechte');
        // Der Mensch bindet den geteilten Kennel (ohne die Schranke). Tot und neu angelegt erneuert ihn auch kein Werkzeug.
        const geteilt = teilend[2];
        await this.binde(this.O, pid, geteilt.id, 'voll');
        await nein('projekt_umbenennen', { pid, titel: 'gekapert' }, this.E, 'keine_rechte');
        ProjektTests.erwarte((await this.deps.kennelsController.delete(geteilt.id)).ok, 'w6 loeschen');
        await this.kennel('w6', { ownerId: this.O, editors: [this.E] });
        await nein('projekt_binden', { pid, kennel: geteilt.id, erneuern: true }, this.O, 'keine_rechte');
        ProjektTests.erwarte((await this.dienst.neuBinden(this.O, pid, geteilt.id)).ok, 'der Mensch bindet neu');
        await gut('projekt_loesen', { pid, kennel: geteilt.id });
        ProjektTests.erwarte((await gut('projekt_umbenennen', { pid, titel: 'Neuer Titel' })).titel === 'Neuer Titel', 'umbenennen');
        ProjektTests.erwarte(JSON.stringify(await gut('projekt_liste', {})).includes(pid), 'Liste');
        const leer = (await gut('projekt_loesen', { pid, kennel: k.id })).bindungen as unknown[];
        ProjektTests.erwarte(leer.length === 0, 'loesen');
        ProjektTests.erwarte((await this.dienst.loeschen(this.O, pid, 'Neuer Titel')).ok, 'aufraeumen');
    }

    /** Worker: der Besitzer traegt ein, der Worker holt und liefert mit dem offiziellen MCP-Client. */
    private async workerFall(): Promise<void> {
        const http = await this.pluginHttp();
        const pfad = '/api/projekt/worker';
        const verbinde = async (schluessel: string): Promise<Client> => {
            const client = new Client({ name: 'test', version: '1' });
            const kopf = { headers: { authorization: `Bearer ${schluessel}` } };
            await client.connect(new StreamableHTTPClientTransport(http.url(pfad), { requestInit: kopf }));
            return client;
        };
        const rufe = async (c: Client, name: string, args: Record<string, unknown> = {}): Promise<string> => {
            const r = await c.callTool({ name, arguments: args });
            return (r.content as { text: string }[])[0].text;
        };
        const scheitert = (tun: Promise<unknown>): Promise<boolean> =>
            tun.then(
                () => false,
                () => true,
            );
        try {
            const O = ProjektTests.kopf(this.O, 'session');
            const pid = await this.projekt(this.O, 'Worker');
            const k = await this.kennel('wk', { ownerId: this.O });
            await this.binde(this.O, pid, k.id, 'voll');
            await this.ok(k.id, this.O, { op: 'anlegen', art: 'aufgabe', titel: 'Saegeplan', text: 'Zeichne ihn' });
            const { nr } = await this.letzterKnoten(pid);
            await this.ok(k.id, this.O, { op: 'vorlegen', knoten: nr, ver: 1 });

            const weg = '/api/projekt/pool';
            const eintrag = {
                projekte: [pid],
                name: 'PC',
                rollen: ['planen', 'bauen'],
                modell: 'Testmodell',
                stufe: 2,
                kann: ['code'],
                gleichzeitig: 2,
            };
            for (const [wer, status] of [
                [{}, 401],
                [ProjektTests.kopf(this.O, 'bearer'), 403],
                [ProjektTests.kopf(this.F, 'session'), 404],
                [{ ...O, origin: 'null' }, 403],
            ] as const) {
                const r = await http.request('POST', weg, wer, eintrag);
                ProjektTests.erwarte(r.status === status, `eintragen: ${r.status} statt ${status}`);
            }
            const neu = await http.request('POST', weg, O, eintrag);
            const { schluessel, wid } = JSON.parse(neu.body) as { schluessel: string; wid: string };
            ProjektTests.erwarte(neu.status === 200 && schluessel.startsWith('sdworker_'), `eintragen: ${neu.status}`);

            const c = await verbinde(schluessel);
            ProjektTests.erwarte((await c.listTools()).tools.length === 5, 'Werkzeuge');
            const auftrag = await rufe(c, 'fetch_work');
            ProjektTests.erwarte(auftrag.includes(`# K${nr} (plan)`) && auftrag.includes('Zeichne ihn'), auftrag);
            const plan = await rufe(c, 'deliver_work', { task: nr, result: 'ready', report: 'clear', level: 'medium', needs: ['code'] });
            ProjektTests.erwarte(plan.includes('approve'), plan);
            ProjektTests.erwarte((await rufe(c, 'fetch_work')).startsWith('Nothing to do'), 'ohne Freigabe nichts zu bauen');
            // Wer im Dienst wartet, bekommt die Aufgabe, sobald der Mensch sie freigibt (ueber einen Kennel-Lauf, wie im Alltag).
            const wartend = rufe(c, 'fetch_work', { wait: 40 });
            await new Promise((los) => setTimeout(los, 300));
            const seit = Date.now();
            await this.ok(k.id, this.O, { op: 'freigeben', knoten: nr, ver: 1, stufe: 2 });
            ProjektTests.erwarte((await wartend).includes(`# K${nr} (build)`) && Date.now() - seit < 5000, 'geweckt');
            const stand = await this.knoten(pid, nr);
            ProjektTests.erwarte(stand.stufe === 2 && stand.braucht === 'code', `Bedarf: ${stand.stufe} ${stand.braucht}`);
            ProjektTests.erwarte((await rufe(c, 'fetch_work', { task: nr })).includes(`# K${nr} (build)`), 'noch einmal zeigen');
            ProjektTests.erwarte((await rufe(c, 'fetch_work')).includes(`You still hold K${nr}`), 'haelt sein Stueck');
            const gebaut = await rufe(c, 'deliver_work', { task: nr, result: 'done', report: 'DER PLAN' });
            ProjektTests.erwarte(gebaut.includes('review'), gebaut);
            const gelesen = await rufe(c, 'read_project', { view: 'detail', task: nr });
            ProjektTests.erwarte(gelesen.includes('DER PLAN'), gelesen);

            // Vergleich ueber den Dog: das Feld worker kommt am Server an, die Ansicht zeigt beide, die Wahl erledigt die Aufgabe.
            const zweiter = await http.request('POST', weg, O, { ...eintrag, name: 'Mac', modell: 'Anderes Modell' });
            const d = await verbinde((JSON.parse(zweiter.body) as { schluessel: string }).schluessel);
            await this.ok(k.id, this.O, { op: 'anlegen', art: 'aufgabe', titel: 'Logo', text: 'Male es' });
            const { nr: logo } = await this.letzterKnoten(pid);
            await this.ok(k.id, this.O, { op: 'vorlegen', knoten: logo, ver: 1 });
            await this.ok(k.id, this.O, { op: 'pruefen', knoten: logo, ver: 1, ergebnis: 'bereit' });
            await this.nein(k.id, this.O, { op: 'freigeben', knoten: logo, ver: 1, worker: { a: 1 } }, 'ungueltig');
            await this.ok(k.id, this.O, { op: 'freigeben', knoten: logo, ver: 1, worker: ['PC', 'Mac'] });
            for (const [i, w] of [c, d].entries()) {
                const v = logo + 1 + i;
                ProjektTests.erwarte((await rufe(w, 'fetch_work')).includes(`# K${v} (build)`), `Variante ${v}`);
                await rufe(w, 'deliver_work', { task: v, result: 'done', report: `LOGO ${i}` });
            }
            const fremd = await rufe(d, 'read_project', { view: 'detail', task: logo + 1 });
            ProjektTests.erwarte(!fremd.includes('LOGO 0'), 'fremde Variante gelesen');
            const beide = (await this.ok(k.id, this.O, { ansicht: 'vergleich', knoten: logo })).text ?? '';
            ProjektTests.erwarte(beide.includes('LOGO 0') && beide.includes('LOGO 1') && beide.includes('Mac · Anderes Modell'), beide);
            await this.ok(k.id, this.O, { op: 'abnehmen', knoten: logo + 2, ver: 1 });
            ProjektTests.erwarte((await this.knoten(pid, logo)).status === 'erledigt', 'Wahl');
            await d.close();

            // Nur der Schluessel zaehlt: weder die Sitzung des Besitzers noch sein Token noch der Dev-Super-User kommen hier hinein.
            const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
            for (const kopf of [O, ProjektTests.kopf(this.O, 'bearer'), { ...O, [MiniHttp.VIA]: 'local' }, { [MiniHttp.SUPER]: '1' }])
                ProjektTests.erwarte((await http.request('POST', pfad, kopf, ping)).status === 401, 'ohne Schluessel hinein');
            for (const m of ['GET', 'DELETE'])
                ProjektTests.erwarte((await http.request(m, pfad, { authorization: `Bearer ${schluessel}` })).status === 405, m);

            ProjektTests.erwarte((await http.request('DELETE', `${weg}/${wid}`, O)).status === 200, 'entfernen');
            ProjektTests.erwarte(await scheitert(rufe(c, 'fetch_work')), 'entfernt und noch drin');
            ProjektTests.erwarte(await scheitert(verbinde(schluessel)), 'entfernt und wieder verbunden');
            await c.close();
            await this.poolFall(http, verbinde, rufe);
        } finally {
            await http.close();
        }
    }

    /** Derselbe Worker in zwei Projekten: zuordnen, holen aus beiden, herausnehmen; der Schluessel bleibt. */
    private async poolFall(
        http: MiniHttp,
        verbinde: (schluessel: string) => Promise<Client>,
        rufe: (c: Client, name: string, args?: Record<string, unknown>) => Promise<string>,
    ): Promise<void> {
        const O = ProjektTests.kopf(this.O, 'session');
        const pids = [await this.projekt(this.O, 'Pool eins'), await this.projekt(this.O, 'Pool zwei')];
        for (const [i, pid] of pids.entries()) {
            const k = await this.kennel(`pool${i}`, { ownerId: this.O });
            await this.binde(this.O, pid, k.id, 'voll');
            await this.ok(k.id, this.O, { op: 'anlegen', art: 'aufgabe', titel: `Teil ${i}`, text: 'x' });
            await this.ok(k.id, this.O, { op: 'vorlegen', knoten: 1, ver: 1 });
        }
        // Die Verwaltungsseite durch den echten Server: eine Route, die er nicht annimmt, faellt sonst still weg.
        for (const [pfad, typ] of [
            ['', 'text/html'],
            ['/stil', 'text/css'],
            ['/skript', 'text/javascript'],
        ]) {
            const r = await http.request('GET', `/api/projekt/verwaltung${pfad}`, {});
            ProjektTests.erwarte(r.status === 200 && String(r.headers['content-type']).startsWith(typ), `Seite ${pfad}: ${r.status}`);
        }
        const profil = { name: 'Pool', rollen: ['planen'], modell: 'M', stufe: 2, gleichzeitig: 2 };
        const neu = JSON.parse((await http.request('POST', '/api/projekt/pool', O, profil)).body) as { schluessel: string; wid: string };
        const c = await verbinde(neu.schluessel);
        ProjektTests.erwarte((await rufe(c, 'fetch_work')).includes('in no project yet'), 'ohne Projekt');
        const weg = (pid: string): string => `/api/projekt/${pid}/worker/${neu.wid}`;
        const fremd = await http.request('PUT', weg(pids[0]), ProjektTests.kopf(this.F, 'session'), {});
        ProjektTests.erwarte(fremd.status === 404, `fremd zugeordnet: ${fremd.status}`);
        for (const pid of pids) ProjektTests.erwarte((await http.request('PUT', weg(pid), O, {})).status === 200, 'zuordnen');
        for (const pid of pids) {
            const auftrag = await rufe(c, 'fetch_work');
            ProjektTests.erwarte(auftrag.includes(`# K1 (plan) in project "${pid}"`), auftrag);
        }
        const unklar = await rufe(c, 'deliver_work', { task: 1, result: 'ready', report: 'ok' });
        ProjektTests.erwarte(
            pids.every((pid) => unklar.includes(pid)),
            unklar,
        );
        const klar = await rufe(c, 'deliver_work', { task: 1, project: pids[1], result: 'ready', report: 'ok' });
        ProjektTests.erwarte(klar.includes('approve') && (await this.knoten(pids[1], 1)).status === 'bereit', klar);
        ProjektTests.erwarte((await http.request('DELETE', weg(pids[0]), O)).status === 200, 'herausnehmen');
        ProjektTests.erwarte((await rufe(c, 'fetch_work')).startsWith('Nothing to do'), 'Schluessel gilt weiter');
        await c.close();
    }

    /** Routen und Werkzeuge des Pakets ueber dem Dienst dieses Tests. */
    private registry(): PluginRegistry {
        const dienst = this.dienst;
        class MitPlugin {
            static plugin: IDogPlugin = {
                version: 1,
                name: 'projekt',
                erzeuge: (host) =>
                    projektPluginTeile({ log: (stufe, text) => host.log(stufe, text), basis: () => host.basis(), projekte: dienst }),
            };
        }
        const host = new ServerPluginHost({ google: {} as never, freigaben: {} as never });
        return PluginRegistry.ausBaseDogs([MitPlugin], () => ({ name: PROJEKT_PAKET }), host, { hostFuer: (p) => host.fuerPlugin(p) });
    }

    /** Die Routen des Pakets ueber echtes HTTP. */
    private async pluginHttp(): Promise<MiniHttp> {
        const registry = this.registry();
        ProjektTests.erwarte(registry.namen.includes('projekt'), `Plugin projekt fehlt: ${registry.namen.join(',')}`);
        const app = express();
        app.use(express.json());
        app.use(MiniHttp.identity());
        new PluginRouteHandler(registry, new SameOriginGuard(() => undefined)).registerRoutes(app);
        return MiniHttp.start(app);
    }

    private async routenFall(): Promise<void> {
        const http = await this.pluginHttp();
        try {
            const O = ProjektTests.kopf(this.O, 'session');
            const json = (r: { body: string }): Record<string, unknown> => JSON.parse(r.body) as Record<string, unknown>;
            ProjektTests.erwarte((await http.request('GET', '/api/projekt')).status === 401, 'ohne Sitzung');
            const token = await http.request('GET', '/api/projekt', ProjektTests.kopf(this.O, 'bearer'));
            ProjektTests.erwarte(token.status === 403 && json(token).error === 'sitzung_noetig', `Bearer: ${token.status}`);
            const rahmen = await http.request('POST', '/api/projekt', { ...O, origin: 'null' }, { titel: 'aus dem Rahmen' });
            ProjektTests.erwarte(rahmen.status === 403 && json(rahmen).error === 'cross_origin_refused', `Origin null: ${rahmen.status}`);

            const neu = await http.request('POST', '/api/projekt', O, { titel: 'Routen' });
            ProjektTests.erwarte(neu.status === 200, `anlegen: ${neu.status} ${neu.body}`);
            const pid = String(json(neu).pid);
            ProjektTests.erwarte(/^[a-z0-9]{12}$/.test(pid), `pid: ${pid}`);
            const liste = JSON.parse((await http.request('GET', '/api/projekt', O)).body) as { pid: string; rolle: string }[];
            ProjektTests.erwarte(
                liste.some((p) => p.pid === pid && p.rolle === 'besitzer'),
                'Liste',
            );
            const einstellen = await http.request('PUT', `/api/projekt/${pid}`, O, { einstellung: { schreiben: 'leser', unbekannt: 1 } });
            ProjektTests.erwarte(
                einstellen.status === 200 && (json(einstellen).einstellung as Record<string, unknown>).schreiben === 'leser',
                `einstellen: ${einstellen.status} ${einstellen.body}`,
            );
            const kaputt = await http.request('PUT', `/api/projekt/${pid}`, O, { einstellung: { schreiben: 'jeder' } });
            ProjektTests.erwarte(kaputt.status === 400, `ungueltige Einstellung: ${kaputt.status}`);

            // Binden ueber eine Versions-GUID bindet die Lineage; neu binden; entfernen; wieder binden.
            const k = await this.kennel('w1', { ownerId: this.O, editors: [this.E] });
            const bindungen = (r: { body: string }) => json(r).bindungen as { kennel: string; lebt: boolean; kennelName: string | null }[];
            const gebunden = await http.request('POST', `/api/projekt/${pid}/bindungen`, O, { kennel: k.versionId, art: 'voll' });
            ProjektTests.erwarte(
                gebunden.status === 200 && bindungen(gebunden)[0]?.kennel === k.id && bindungen(gebunden)[0]?.kennelName === 'Projekt w1',
                `binden: ${gebunden.status} ${gebunden.body}`,
            );
            // Neu binden nur fuer tote Bindungen: lebend 409 konflikt; neu angelegt (tot) → neu gebunden, lebt.
            const lebend = await http.request('POST', `/api/projekt/${pid}/bindungen/${k.id}/neu`, O);
            ProjektTests.erwarte(
                lebend.status === 409 && json(lebend).fehler === 'konflikt',
                `neu binden lebend: ${lebend.status} ${lebend.body}`,
            );
            ProjektTests.erwarte((await this.deps.kennelsController.delete(k.id)).ok, 'w1 loeschen');
            await this.kennel('w1', { ownerId: this.O, editors: [this.E] });
            const neuGebunden = await http.request('POST', `/api/projekt/${pid}/bindungen/${k.id}/neu`, O);
            ProjektTests.erwarte(
                neuGebunden.status === 200 && bindungen(neuGebunden)[0]?.lebt === true,
                `neu binden: ${neuGebunden.status}`,
            );
            const geloest = await http.request('DELETE', `/api/projekt/${pid}/bindungen/${k.id}`, O);
            ProjektTests.erwarte(geloest.status === 200 && bindungen(geloest).length === 0, `loesen: ${geloest.status} ${geloest.body}`);
            const wieder = await http.request('POST', `/api/projekt/${pid}/bindungen`, O, { kennel: k.id, art: 'voll' });
            ProjektTests.erwarte(wieder.status === 200, `wieder binden: ${wieder.status}`);
            await this.ok(k.id, this.O, { op: 'anlegen', art: 'aufgabe', titel: 'Inhalt' });

            // Nicht-Besitzer: der Editor (ueber die Bindung) sieht, aendert und loescht aber nicht; ein Fremder sieht nichts.
            const E = ProjektTests.kopf(this.E, 'session');
            ProjektTests.erwarte((await http.request('GET', `/api/projekt/${pid}`, E)).status === 200, 'Editor sieht');
            ProjektTests.erwarte(
                (await http.request('PUT', `/api/projekt/${pid}`, E, { titel: 'gekapert' })).status === 403,
                'Editor aendert',
            );
            ProjektTests.erwarte(
                (await http.request('DELETE', `/api/projekt/${pid}`, E, { titel: 'Routen' })).status === 403,
                'Editor loescht',
            );
            const F = ProjektTests.kopf(this.F, 'session');
            ProjektTests.erwarte((await http.request('GET', `/api/projekt/${pid}`, F)).status === 404, 'Fremder sieht');
            ProjektTests.erwarte(
                (await http.request('PUT', `/api/projekt/${pid}`, F, { titel: 'gekapert' })).status === 404,
                'Fremder aendert',
            );

            // Delete project: nur mit dem genauen Titel; danach alle vier Tabellen leer, der Kennel bleibt.
            const falsch = await http.request('DELETE', `/api/projekt/${pid}`, O, { titel: 'routen' });
            ProjektTests.erwarte(falsch.status === 400 && (await this.store.kopf(pid)) !== null, `falscher Titel: ${falsch.status}`);
            const geloescht = await http.request('DELETE', `/api/projekt/${pid}`, O, { titel: 'Routen' });
            ProjektTests.erwarte(geloescht.status === 200, `loeschen: ${geloescht.status} ${geloescht.body}`);
            ProjektTests.erwarte((await this.store.kopf(pid)) === null, 'Kopf noch da');
            ProjektTests.erwarte((await this.store.schlank(pid)).length === 0, 'Knoten noch da');
            ProjektTests.erwarte((await this.store.ereignisseAb(pid, 0, 10)).length === 0, 'Ereignisse noch da');
            ProjektTests.erwarte((await this.store.zugaenge(pid)).length === 0, 'Bindungen noch da');
            ProjektTests.erwarte((await this.deps.kennelsController.getById(k.id)).ok, 'Kennel mit geloescht');
            ProjektTests.erwarte((await http.request('GET', `/api/projekt/${pid}`, O)).status === 404, 'Sicht nach dem Loeschen');
        } finally {
            await http.close();
        }
    }

    // ------------------------------------------------------------------ Hilfen

    /** Ein Lauf-Handler mit der Andockstelle `projekt` (Paket-Pruefung der App) und einem Ergebnis-Cache im Speicher. */
    private handler(): KennelRunHandler {
        const handler = new KennelRunHandler({
            kennelsController: this.deps.kennelsController,
            nodesStore: this.deps.nodesStore,
            baseDogsMap: this.deps.baseDogsMap,
            callCounter: new KennelCallCounter(NO_STATS, { flushIntervalMs: 0 }),
        });
        handler.useLaufErweiterungen({ projekt: this.deps.projekte.laufErweiterung(this.dienst) });
        handler.useResultCache(
            new KennelResultCache(new MemoryKennelResultStore(), new KennelFingerprints(handler.cacheClasses, () => 'projekt-test', 0)),
        );
        return handler;
    }

    /** Ein Projekt des Nutzers (ueber den Dienst). */
    private async projekt(nutzer: string, titel: string): Promise<string> {
        return ProjektTests.daten(await this.dienst.anlegen(nutzer, { titel }), `anlegen ${titel}`).pid;
    }

    /** Ein Kennel aus ProjektDog und BodyRetriever (privat, vom Besitzer bestaetigt). */
    private async kennel(name: string, extra: Record<string, unknown>, dogIds: string[] = DOGS): Promise<Kennel> {
        const id = `${PREFIX}${this.lauf}-${name}`;
        const k = await this.kennels.kennel({ id, name: `Projekt ${name}`, dogIds, visibility: 'private', ...extra } as never);
        return { id, versionId: k.versionId };
    }

    private async binde(nutzer: string, pid: string, kennel: string, art: Art): Promise<void> {
        ProjektTests.daten(await this.dienst.binden(nutzer, pid, { kennel, art }), `binden ${kennel} als ${art}`);
    }

    /** execute_kennel mit Body (oder ohne: `body` undefined) als dieser Nutzer (null = anonym). */
    private async schreibe(kennel: string, nutzer: string | null, body?: unknown): Promise<Antwort> {
        const r = await this.roh(kennel, nutzer, body);
        if (r.isError) throw new Error(`execute_kennel ${kennel}: ${r.text}`);
        return JSON.parse(r.text) as Antwort;
    }

    private async roh(kennel: string, nutzer: string | null, body?: unknown): Promise<{ isError: boolean; text: string }> {
        const tool = getKennelTools().find((t) => t.name === 'execute_kennel')!;
        const args: Record<string, unknown> = { id: kennel };
        if (body !== undefined) args.body = body;
        const r = await tool.handler(args, ProjektTests.als(nutzer), this.toolDeps);
        return { isError: !!r.isError, text: r.content[0]?.text ?? '' };
    }

    private async ok(kennel: string, nutzer: string | null, body: Record<string, unknown>): Promise<Antwort> {
        const a = await this.schreibe(kennel, nutzer, body);
        ProjektTests.erwarte(a.ok === true, `${String(body.op)} als ${nutzer}: ${a.fehler}/${a.grund ?? ''} ${a.text ?? ''}`);
        return a;
    }

    private async nein(
        kennel: string,
        nutzer: string | null,
        body: Record<string, unknown> | undefined,
        fehler?: string,
        grund?: string,
    ): Promise<Antwort> {
        const a = await this.schreibe(kennel, nutzer, body);
        const was = `${String(body?.op)} als ${nutzer}`;
        ProjektTests.erwarte(a.ok === false, `${was} haette abgelehnt werden muessen: ${JSON.stringify(a)}`);
        if (fehler !== undefined) ProjektTests.erwarte(a.fehler === fehler, `${was}: ${a.fehler}/${a.grund ?? ''}`);
        if (grund !== undefined) ProjektTests.erwarte(a.grund === grund, `${was}: grund ${a.grund}`);
        return a;
    }

    /** Die Rolle eines Nutzers im Lauf eines Kennels, wie der Dienst sie dem ProjektDog meldet ('keine' ohne Projekt). */
    private async rolleImLauf(kennel: string, nutzer: string): Promise<string> {
        const lauf = await this.dienst.laufAnbieter(this.laufKontext(kennel, nutzer)).projekt({ dog: 'ProjektDog', klasse: ProjektDog });
        return lauf?.rolle ?? 'keine';
    }

    /** Ein Lauf-Kontext wie aus dem Lauf-Handler (MCP mit Body, Kopfversion). */
    private laufKontext(kennel: string, nutzer: string): ProjektLaufKontext {
        return {
            kennelId: kennel,
            versionId: kennel,
            nutzerId: nutzer,
            superUser: false,
            weg: 'mcp',
            anfrageBody: true,
            projektVorgabe: null,
            shellKennel: null,
            kopfVersion: true,
            laufEnde: new AbortController().signal,
        };
    }

    /** Eine Mini-App mit den /k/-Routen des Lauf-Handlers. */
    private async mitApp(f: (http: MiniHttp) => Promise<void>): Promise<void> {
        const app = express();
        app.use(express.json());
        app.use(MiniHttp.identity());
        this.laufHandler.registerRoutes(app);
        const http = await MiniHttp.start(app);
        try {
            await f(http);
        } finally {
            await http.close();
        }
    }

    private async letztesEreignis(pid: string): Promise<ProjektEreignisZeile> {
        const [e] = await this.store.ereignisse(pid, { grenze: 1 });
        ProjektTests.erwarte(e, 'kein Ereignis');
        return e;
    }

    /** Der zuletzt angelegte Knoten (hoechste Nummer). */
    private async letzterKnoten(pid: string): Promise<ProjektKnotenZeile> {
        const kopf = await this.store.kopf(pid);
        return this.knoten(pid, kopf!.knotenNr);
    }

    private async knoten(pid: string, nr: number): Promise<ProjektKnotenZeile> {
        const [k] = await this.store.knoten(pid, [nr], false);
        ProjektTests.erwarte(k, `Knoten ${nr} fehlt`);
        return k;
    }

    /** Alle Projekte der Test-Nutzer weg (vor und nach dem Lauf). */
    private async projekteAufraeumen(): Promise<void> {
        for (const nutzer of this.nutzer) for (const kopf of await this.store.koepfeVonBesitzer(nutzer)) await this.store.loesche(kopf.pid);
    }

    /** Test-Kopfzeilen: angemeldet als Nutzer ueber Sitzung oder Bearer. */
    private static kopf(nutzer: string, via: 'session' | 'bearer'): Record<string, string> {
        return { [MiniHttp.USER]: nutzer, [MiniHttp.VIA]: via, accept: 'application/json' };
    }

    private static als(nutzer: string | null): AuthCtx {
        return nutzer
            ? { user: { id: nutzer, email: `${nutzer}@test.invalid`, name: null }, isSuperUser: false }
            : { user: null, isSuperUser: false };
    }

    private static daten<T>(r: ProjektVerwaltungsErgebnis<T>, was: string): T {
        if (!r.ok) throw new Error(`${was}: ${r.fehler} ${r.text}`);
        return r.daten;
    }

    private async fall(name: string, f: () => Promise<void>): Promise<void> {
        try {
            await f();
            this.addResult(name, true);
        } catch (error) {
            this.addResult(name, false, error instanceof Error ? error.message : String(error));
        }
    }

    private static erwarte(bedingung: unknown, text: string): asserts bedingung {
        if (!bedingung) throw new Error(text);
    }
}
