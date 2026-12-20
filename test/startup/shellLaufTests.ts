/**
 * Projekt-Dog Phase 5 (Startup-Block C): die Shell-Faehigkeit `kennel_lauf` — `POST /api/shell/lauf` (Plugin `shell` aus dogs-shell
 * 0.3.0) ueber den Host-Dienst ShellKennelLauf, dazu das Feld `shellLaufZiele` an allen Eingaengen.
 *
 *   - Route: ohne Sitzung 401 (Server), Bearer 403 (nurSitzung), Origin null 403; Ziel ausserhalb der Liste 403 ohne Lauf.
 *   - Shell-Kennel: mit fremdem Dog abgelehnt; Editor im reinen Base-Dog-Shell-Kennel kommt nur an Ziele, die er laufen darf (K4).
 *   - Feld: ein Editor aendert die Liste nicht (MCP update_kennel, REST PUT 403), nimmt kennel_lauf nicht auf; der Besitzer nennt
 *     nur eigene Kennels; Versions-GUID wird zur Lineage; Uebertragung leert; Import nur mit eigenen Zielen.
 *   - Bestaetigung: speichert ein Editor (REST PUT, MCP update_kennel) oder loescht er die Kopfversion (REST DELETE, alte
 *     bestaetigte Version mit alter Liste wird Kopf), laeuft nichts, bis der Besitzer bestaetigt; loescht der Besitzer seine
 *     eigene Kopfversion, bleibt die Bestaetigung.
 *   - Projekt: Ziel als `gemini` (Alt-Name) oder `voll` gebunden → anlegen schreibt (Ereignis vonArt seite), lesen ohne op geht.
 *     Entscheidungen nach Rolle und Einstellung wie ueber MCP: der Besitzer gibt frei; ein Editor des Projekts erst mit
 *     freigeben=editor; ein Leser (Rolle leser ueber die Bindung, auch im eigenen Kennel) schreibt und entscheidet nie.
 *   - Lokaler Modus (via local, LAN ohne Login): die Route nimmt den lokalen Nutzer als Sitzung, der Lauf schreibt als weg shell.
 *   - Lauf: Quelle `shell-lauf` gezaehlt, Antwort > 64 KB → 502 zu_gross, Zulassung 429/503 mit Wartezeit.
 *   - Auskunft: `laufZiele` nur mit kennel_lauf; eine geaenderte Liste aendert den Erlaubnis-Schluessel, ohne kennel_lauf bleibt er.
 */
import { randomBytes } from 'crypto';
import express from 'express';
import type { ProjektVerwaltungsErgebnis } from '@martinschmieschek/slopdogs-core';
import { KennelShell } from '@martinschmieschek/slopdogs-dogs-shell';
import type { ISerializedDogConfig } from '@martinschmieschek/slopdogs-core/runtime';
import type { Controller } from '../../api/Controller';
import type { KennelController } from '../../api/KennelController';
import { ConfigRouteHandler, ControllerRegistry } from '../../api/routes/ConfigRouteHandler';
import { KennelBundleHandler } from '../../api/routes/KennelBundleHandler';
import { KennelRunHandler, type IKennelRunDeps } from '../../api/routes/KennelRunHandler';
import { PluginRouteHandler } from '../../api/routes/PluginRouteHandler';
import type { ProjektEreignisZeile, ProjektKnotenZeile } from '../../config/projekte/IProjektStore';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { SameOriginGuard } from '../../mcp/auth/sameOriginGuard';
import { getKennelTools } from '../../mcp/tools/kennels';
import type { ToolDeps } from '../../mcp/tools/types';
import { AdmissionDenial, PendingAdmission } from '../../server-app/runAdmission';
import { KennelCallCounter } from '../../services/KennelCallCounter';
import { ServerPluginHost } from '../../services/plugins/PluginHost';
import { PluginRegistry } from '../../services/plugins/PluginRegistry';
import { ProjektDienst } from '../../services/projekte/ProjektDienst';
import { ShellKennelAuskunft, type ShellKennelAnsicht } from '../../services/shell/ShellKennelAuskunft';
import { ShellKennelLauf, type ShellLaufErgebnis } from '../../services/shell/ShellKennelLauf';
import { SHELL_PROTOKOLL_SERVER } from '../../services/shell/ShellSeitenAnbieter';
import type { IKennelStatsStore } from '../../store/IKennelStatsStore';
import type { IStore } from '../../store/IStore';
import { MiniHttp, type MiniReply } from './miniHttp';
import type { TestResultSink } from './packageCandidates';
import type { ProjektTestKontext } from './projektTests';
import { TestKennels } from './testKennels';

/** Eine Route des Plugins, wie dogs-shell sie liefert (nur was der Test ruft). */
interface PluginRouteLike {
    readonly pfad: string;
    behandle(a: { params: Record<string, string>; body: unknown; nutzerId: string | null }): Promise<{
        status: number;
        seite?: { inhalt: string };
    }>;
}

export interface ShellLaufTestDeps {
    nodesStore: IStore;
    kennelsStore: IStore;
    nodesController: Controller<ISerializedDogConfig>;
    kennelsController: KennelController;
    baseDogsMap: IKennelRunDeps['baseDogsMap'];
    projekte: ProjektTestKontext;
    toolDepsFor: (handler: KennelRunHandler) => ToolDeps;
}

/** Die Antwort des ProjektDog (Lead des Ziels). */
interface Antwort {
    projekt?: string | null;
    ok?: boolean;
    text?: string;
    fehler?: string;
    grund?: string;
}

const PREFIX = 'psl-';
/** Ziel-Kennel: Lead ProjektDog, sein Body kommt vom BodyRetriever. */
const ZIEL_DOGS = ['base:ProjektDog', 'base:BodyRetriever'];
/** Shell-Kennel: nur Base-Dogs (eigene Hand auch fuer Editoren). */
const SHELL_DOGS = ['base:BodyRetriever'];
const NO_STATS = {
    incrementKennelCalls: async () => {},
    readKennelCallAggregates: async () => [],
    deleteKennelStats: async () => {},
} as unknown as IKennelStatsStore;

export class ShellLaufTests {
    private readonly lauf = randomBytes(3).toString('hex');
    private readonly O = `${PREFIX}besitzer`;
    private readonly E = `${PREFIX}editor`;
    private readonly F = `${PREFIX}fremd`;
    private readonly GEHEIMNIS = 'shell-lauf-test-geheimnis';
    private kennels!: TestKennels;
    private dienst!: ProjektDienst;
    private handler!: KennelRunHandler;
    private toolDeps!: ToolDeps;
    private shellLauf!: ShellKennelLauf;
    private auskunft!: ShellKennelAuskunft;
    /** Gezaehlte Quellen (callCounter.record) und begonnene Laeufe (runKennel). */
    private readonly quellen: string[] = [];
    private laeufe = 0;

    constructor(
        private readonly addResult: TestResultSink,
        private readonly deps: ShellLaufTestDeps,
    ) {}

    async run(): Promise<void> {
        this.kennels = new TestKennels(this.deps.nodesStore, this.deps.kennelsController);
        this.dienst = new ProjektDienst({ store: this.deps.projekte.store, kennels: this.deps.projekte.kennels });
        this.handler = this.bauHandler();
        this.toolDeps = this.deps.toolDepsFor(this.handler);
        this.shellLauf = new ShellKennelLauf();
        this.shellLauf.verbinde(this.handler, null);
        this.auskunft = new ShellKennelAuskunft({
            kennel: async (id) => {
                const r = await this.deps.kennelsController.getById(id);
                return r.ok && r.data ? (r.data as unknown as ShellKennelAnsicht) : null;
            },
            geheimnis: this.GEHEIMNIS,
        });
        try {
            await this.projekteAufraeumen();
            await this.fall(
                'Shell-Lauf: Route — ohne Sitzung 401, Bearer 403, Origin null 403, Ziel ausserhalb der Liste 403 ohne Lauf',
                () => this.routeFall(),
            );
            await this.fall('Shell-Lauf: gemini-Bindung — anlegen (vonArt seite), lesen ohne op, Quelle shell-lauf gezaehlt', () =>
                this.erfolgFall(),
            );
            await this.fall(
                'Shell-Lauf: voll-Bindung schreibt; Besitzer gibt frei, Editor erst mit freigeben=editor (vonArt seite), Leser nie',
                () => this.freigebenFall(),
            );
            await this.fall('Shell-Lauf: lokaler Modus — Route nimmt via local, Lauf schreibt als weg shell (vonArt seite)', () =>
                this.lokalFall(),
            );
            await this.fall('Shell-Lauf: Shell-Kennel mit fremdem Dog abgelehnt; Editor nur an Ziele, die er laufen darf', () =>
                this.handFall(),
            );
            await this.fall(
                'Shell-Lauf: shellLaufZiele — Editor aendert nicht (MCP, REST 403), Besitzer nur eigene, Uebertragung leert',
                () => this.feldFall(),
            );
            await this.fall(
                'Shell-Lauf: Bestaetigung — Editor speichert (REST, MCP) oder loescht die Kopfversion (REST) → abgelehnt bis zur Bestaetigung; Besitzer loescht eigene → bleibt',
                () => this.bestaetigungFall(),
            );
            await this.fall('Shell-Lauf: Import nimmt nur eigene Ziele mit; Export traegt die Liste', () => this.importFall());
            await this.fall('Shell-Lauf: Antwort > 64 KB → 502 zu_gross; Zulassung 429/503 mit Wartezeit, ohne Lauf', () =>
                this.grenzenFall(),
            );
            await this.fall('Shell-Lauf: Auskunft laufZiele nur mit kennel_lauf; Liste im Erlaubnis-Schluessel', () => this.auskunftFall());
        } finally {
            await this.kennels.cleanup();
            await this.projekteAufraeumen().catch(() => undefined);
        }
    }

    // ------------------------------------------------------------------ Route

    private async routeFall(): Promise<void> {
        const ziel = await this.kennel('r-ziel', { ownerId: this.O }, ZIEL_DOGS);
        const anderes = await this.kennel('r-anderes', { ownerId: this.O }, ZIEL_DOGS);
        const shell = await this.shellKennel('r-shell', [ziel.id]);
        await this.mitPlugin(async (http) => {
            const body = { kennel: shell.id, ziel: ziel.id };
            const anonym = await http.request('POST', '/api/shell/lauf', {}, body);
            ShellLaufTests.erwarte(anonym.status === 401, `ohne Sitzung: ${anonym.status}`);
            const token = await http.request('POST', '/api/shell/lauf', ShellLaufTests.kopf(this.O, 'bearer'), body);
            ShellLaufTests.erwarte(
                token.status === 403 && ShellLaufTests.json(token).error === 'sitzung_noetig',
                `Bearer: ${token.status}`,
            );
            const rahmen = await http.request(
                'POST',
                '/api/shell/lauf',
                { ...ShellLaufTests.kopf(this.O, 'session'), origin: 'null' },
                body,
            );
            ShellLaufTests.erwarte(
                rahmen.status === 403 && ShellLaufTests.json(rahmen).error === 'cross_origin_refused',
                `Origin null: ${rahmen.status} ${rahmen.body}`,
            );
            const vorher = this.laeufe;
            for (const z of [anderes.id, `${PREFIX}${this.lauf}-gibtsnicht`, anderes.versionId]) {
                const r = await http.request('POST', '/api/shell/lauf', ShellLaufTests.kopf(this.O, 'session'), {
                    kennel: shell.id,
                    ziel: z,
                });
                ShellLaufTests.erwarte(
                    r.status === 403 && ShellLaufTests.json(r).fehler === 'ziel_nicht_erlaubt',
                    `Ziel ${z} ausserhalb: ${r.status} ${r.body}`,
                );
            }
            // Ueber die Versions-GUID des Shell-Kennels (nicht der Kopf unter seiner Lineage-ID): unbekannt.
            const version = await http.request('POST', '/api/shell/lauf', ShellLaufTests.kopf(this.O, 'session'), {
                kennel: shell.versionId,
                ziel: ziel.id,
            });
            ShellLaufTests.erwarte(version.status === 404, `Shell ueber Versions-GUID: ${version.status} ${version.body}`);
            ShellLaufTests.erwarte(this.laeufe === vorher, `abgelehnt, aber gelaufen: ${this.laeufe - vorher}`);
            // Ein Ziel ueber seine Versions-GUID zaehlt fuer seine Lineage.
            const ok = await http.request('POST', '/api/shell/lauf', ShellLaufTests.kopf(this.O, 'session'), {
                kennel: shell.id,
                ziel: ziel.versionId,
            });
            ShellLaufTests.erwarte(ok.status === 200 && this.laeufe === vorher + 1, `Ziel ueber Versions-GUID: ${ok.status} ${ok.body}`);
        });
    }

    // ------------------------------------------------------------------ Projekt

    private async erfolgFall(): Promise<void> {
        const pid = await this.projekt(this.O, 'Gemini');
        const ziel = (await this.kennel('g-ziel', { ownerId: this.O }, ZIEL_DOGS)).id;
        await this.binde(this.O, pid, ziel, 'gemini');
        const shell = (await this.shellKennel('g-shell', [ziel])).id;
        const quellenVorher = this.quellen.filter((q) => q === 'shell-lauf').length;
        await this.mitPlugin(async (http) => {
            const anlegen = await this.post(http, this.O, shell, ziel, { op: 'anlegen', art: 'frage', titel: 'Von Gemini' });
            ShellLaufTests.erwarte(anlegen.status === 200, `anlegen: ${anlegen.status} ${anlegen.body}`);
            const a = ShellLaufTests.json(anlegen) as Antwort;
            ShellLaufTests.erwarte(a.ok === true && a.projekt === pid, `anlegen: ${anlegen.body}`);
            const e = await this.letztesEreignis(pid);
            ShellLaufTests.erwarte(e.vonArt === 'seite' && e.von === this.O && e.art === 'angelegt', `Ereignis: ${JSON.stringify(e)}`);
            // Lesen ohne op (ohne Body: die Ansicht), auch mit Query.
            const lesen = await this.post(http, this.O, shell, ziel);
            const l = ShellLaufTests.json(lesen) as Antwort;
            ShellLaufTests.erwarte(lesen.status === 200 && l.ok === true && String(l.text).includes('Von Gemini'), `lesen: ${lesen.body}`);
            const query = await this.post(http, this.O, shell, ziel, undefined, { ansicht: 'wartet', auf: 'mensch' });
            ShellLaufTests.erwarte(
                query.status === 200 && (ShellLaufTests.json(query) as Antwort).ok === true,
                `lesen mit Query: ${query.body}`,
            );
        });
        const shellLaeufe = this.quellen.filter((q) => q === 'shell-lauf').length - quellenVorher;
        ShellLaufTests.erwarte(shellLaeufe === 3, `Quelle shell-lauf: ${shellLaeufe} statt 3`);
    }

    private async freigebenFall(): Promise<void> {
        const pid = await this.projekt(this.O, 'Freigabe');
        // Ziel als voll gebunden (frueher las die Shell darueber nur); E ist Editor am Ziel und am Shell-Kennel (nur Base-Dogs),
        // also Editor des Projekts und mit eigener Hand an beiden.
        const ziel = (await this.kennel('f-ziel', { ownerId: this.O, editors: [this.E] }, ZIEL_DOGS)).id;
        await this.binde(this.O, pid, ziel, 'voll');
        const shell = (await this.shellKennel('f-shell', [ziel], SHELL_DOGS, { editors: [this.E] })).id;
        await this.mitPlugin(async (http) => {
            const schreibe = async (nutzer: string, body: Record<string, unknown>, ueber = shell, an = ziel): Promise<Antwort> => {
                const r = await this.post(http, nutzer, ueber, an, body);
                ShellLaufTests.erwarte(r.status === 200, `${String(body.op)}: ${r.status} ${r.body}`);
                return ShellLaufTests.json(r) as Antwort;
            };
            const ok = async (nutzer: string, body: Record<string, unknown>): Promise<void> => {
                const a = await schreibe(nutzer, body);
                ShellLaufTests.erwarte(a.ok === true, `${nutzer} ${String(body.op)}: ${JSON.stringify(a)}`);
            };
            // Der Besitzer bringt zwei Aufgaben bis bereit (worker steht auf besitzer) und gibt die erste ueber die Seite frei.
            for (const titel of ['Bauen', 'Auch bauen']) {
                await ok(this.O, { op: 'anlegen', art: 'aufgabe', titel });
                const k = await this.letzterKnoten(pid);
                await ok(this.O, { op: 'vorlegen', knoten: k.nr, ver: 1 });
                await ok(this.O, { op: 'pruefen', knoten: k.nr, ver: 1, ergebnis: 'bereit' });
            }
            const zweite = (await this.letzterKnoten(pid)).nr;
            const erste = zweite - 1;
            await ok(this.O, { op: 'freigeben', knoten: erste, ver: 1 });
            ShellLaufTests.erwarte((await this.knoten(pid, erste)).status === 'freigegeben', 'Besitzer: freigegeben');
            ShellLaufTests.erwarte((await this.letztesEreignis(pid)).vonArt === 'seite', 'Freigabe vonArt seite');

            // Editor E: schreibt (schreiben=editor), gibt aber erst frei, wenn die Einstellung freigeben=editor sagt.
            await ok(this.E, { op: 'anlegen', art: 'frage', titel: 'Vom Editor' });
            const stand = (await this.deps.projekte.store.kopf(pid))!.ereignisNr;
            const zu = await schreibe(this.E, { op: 'freigeben', knoten: zweite, ver: 1 });
            ShellLaufTests.erwarte(
                zu.ok === false && zu.fehler === 'keine_rechte' && zu.grund === 'rolle_besitzer',
                `Editor ohne freigeben=editor: ${JSON.stringify(zu)}`,
            );
            ShellLaufTests.erwarte((await this.deps.projekte.store.kopf(pid))!.ereignisNr === stand, 'abgelehnt, aber geschrieben');
            ShellLaufTests.daten(await this.dienst.aendern(this.O, pid, { einstellung: { freigeben: 'editor' } }), 'freigeben=editor');
            await ok(this.E, { op: 'freigeben', knoten: zweite, ver: 1 });
            ShellLaufTests.erwarte((await this.knoten(pid, zweite)).status === 'freigegeben', 'Editor: freigegeben');
            const e = await this.letztesEreignis(pid);
            ShellLaufTests.erwarte(e.vonArt === 'seite' && e.von === this.E && e.art === 'freigegeben', `Ereignis: ${JSON.stringify(e)}`);

            // Leser: E bindet als Editor des Projekts einen eigenen Kennel; danach nimmt O ihm die Editor-Rolle am Ziel (nur noch
            // Viewer). Ueber seinen eigenen Kennel hat E die eigene Hand (Projekt: in der Hand), seine Rolle ueber die Bindung ist aber nur noch leser
            // (min(ACL, Rolle des Binders)) — er liest, schreibt und entscheidet nicht, auch mit freigeben=editor.
            const eigen = (await this.kennel('f-eigen', { ownerId: this.E }, ZIEL_DOGS)).id;
            await this.binde(this.E, pid, eigen, 'voll');
            const eShell = (
                await this.kennel('f-eshell', { ownerId: this.E, shellFaehigkeiten: ['kennel_lauf'], shellLaufZiele: [eigen] }, SHELL_DOGS)
            ).id;
            const herab = await this.deps.kennelsController.save({ id: ziel, editors: [], viewers: [this.E] } as never);
            ShellLaufTests.erwarte(herab.ok, 'E am Ziel nur noch Viewer');
            const vorher = (await this.deps.projekte.store.kopf(pid))!.ereignisNr;
            for (const body of [
                { op: 'freigeben', knoten: zweite, ver: 1 },
                { op: 'anlegen', art: 'frage', titel: 'Vom Leser' },
            ]) {
                const nein = await schreibe(this.E, body, eShell, eigen);
                ShellLaufTests.erwarte(
                    nein.ok === false && nein.fehler === 'keine_rechte' && nein.grund === 'rolle_editor',
                    `Leser ${body.op}: ${JSON.stringify(nein)}`,
                );
            }
            ShellLaufTests.erwarte((await this.deps.projekte.store.kopf(pid))!.ereignisNr === vorher, 'Leser abgelehnt, aber geschrieben');
            const lesen = ShellLaufTests.json(await this.post(http, this.E, eShell, eigen)) as Antwort;
            ShellLaufTests.erwarte(lesen.ok === true && lesen.projekt === pid, `Leser liest: ${JSON.stringify(lesen)}`);
        });
    }

    private async lokalFall(): Promise<void> {
        const pid = await this.projekt(this.O, 'Lokal');
        const ziel = (await this.kennel('l-ziel', { ownerId: this.O }, ZIEL_DOGS)).id;
        await this.binde(this.O, pid, ziel, 'voll');
        const shell = (await this.shellKennel('l-shell', [ziel])).id;
        await this.mitPlugin(async (http) => {
            const r = await http.request('POST', '/api/shell/lauf', ShellLaufTests.kopf(this.O, 'local'), {
                kennel: shell,
                ziel,
                body: { op: 'anlegen', art: 'frage', titel: 'Lokal' },
            });
            const a = ShellLaufTests.json(r) as Antwort;
            ShellLaufTests.erwarte(r.status === 200 && a.ok === true && a.projekt === pid, `lokal anlegen: ${r.status} ${r.body}`);
            const e = await this.letztesEreignis(pid);
            ShellLaufTests.erwarte(e.vonArt === 'seite' && e.von === this.O && e.art === 'angelegt', `Ereignis: ${JSON.stringify(e)}`);
            // Ein Ziel ausserhalb der Liste bleibt auch lokal 403.
            const fremd = await http.request('POST', '/api/shell/lauf', ShellLaufTests.kopf(this.O, 'local'), {
                kennel: shell,
                ziel: `${PREFIX}${this.lauf}-gibtsnicht`,
            });
            ShellLaufTests.erwarte(
                fremd.status === 403 && ShellLaufTests.json(fremd).fehler === 'ziel_nicht_erlaubt',
                `lokal, Ziel ausserhalb: ${fremd.status} ${fremd.body}`,
            );
        });
    }

    // ------------------------------------------------------------------ Eigene Hand

    private async handFall(): Promise<void> {
        const ziel = (await this.kennel('h-ziel', { ownerId: this.O }, ZIEL_DOGS)).id;
        const fremderDog = await this.kennels.codeDog('ShellLaufFremd', 'return 1;', { visibility: 'public', ownerId: this.F });
        const gemischt = (await this.shellKennel('h-gemischt', [ziel], [...SHELL_DOGS, fremderDog.lineageId])).id;
        // Editor E am reinen Base-Dog-Shell-Kennel; ein Ziel, das er laufen darf (Leser), und eines, das er nicht sieht.
        const lesbar = (await this.kennel('h-lesbar', { ownerId: this.O, viewers: [this.E] }, ZIEL_DOGS)).id;
        const shell = (await this.shellKennel('h-shell', [ziel, lesbar], SHELL_DOGS, { editors: [this.E] })).id;
        await this.mitPlugin(async (http) => {
            const vorher = this.laeufe;
            const fremd = await this.post(http, this.O, gemischt, ziel);
            ShellLaufTests.erwarte(
                fremd.status === 403 &&
                    ShellLaufTests.json(fremd).fehler === 'shell_nicht_eigen' &&
                    ShellLaufTests.json(fremd).grund === 'fremde_dogs',
                `fremder Dog: ${fremd.status} ${fremd.body}`,
            );
            const unsichtbar = await this.post(http, this.E, shell, ziel);
            ShellLaufTests.erwarte(
                unsichtbar.status === 404 && ShellLaufTests.json(unsichtbar).fehler === 'ziel_unbekannt',
                `Editor, Ziel ohne Zugriff: ${unsichtbar.status} ${unsichtbar.body}`,
            );
            ShellLaufTests.erwarte(this.laeufe === vorher, 'abgelehnt, aber gelaufen');
            const sichtbar = await this.post(http, this.E, shell, lesbar);
            ShellLaufTests.erwarte(sichtbar.status === 200, `Editor, lesbares Ziel: ${sichtbar.status} ${sichtbar.body}`);
            // Ein Fremder sieht den privaten Shell-Kennel gar nicht.
            const f = await this.post(http, this.F, shell, ziel);
            ShellLaufTests.erwarte(
                f.status === 404 && ShellLaufTests.json(f).fehler === 'kennel_unbekannt',
                `Fremder: ${f.status} ${f.body}`,
            );
            // Nie 401, auch nicht fuer einen Nutzer ohne Rechte.
            ShellLaufTests.erwarte(![fremd, unsichtbar, f].some((r) => r.status === 401), '401 aus dem Host');
        });
        // Wechselt das Ziel den Besitzer, laeuft es nicht mehr (die Liste wurde gegen den alten Besitzer geprueft) — auch wenn es
        // oeffentlich und damit fuer den Nutzer ausfuehrbar ist.
        const uebertragen = await this.deps.kennelsController.save({ id: ziel, ownerId: this.F, visibility: 'public' });
        ShellLaufTests.erwarte(uebertragen.ok, 'Ziel uebertragen');
        const nachUebertragung = await this.shellLauf.lauf(shell, this.O, { ziel });
        ShellLaufTests.erwarte(
            nachUebertragung.status === 403 && (nachUebertragung.json as { grund?: string }).grund === 'besitzer',
            `Ziel eines anderen Besitzers: ${JSON.stringify(nachUebertragung)}`,
        );
    }

    // ------------------------------------------------------------------ Feld shellLaufZiele

    private async feldFall(): Promise<void> {
        const z1 = await this.kennel('z1', { ownerId: this.O }, ZIEL_DOGS);
        const z2 = (await this.kennel('z2', { ownerId: this.O }, ZIEL_DOGS)).id;
        const fremd = (await this.kennel('z-fremd', { ownerId: this.F }, ZIEL_DOGS)).id;
        const shell = (await this.shellKennel('z-shell', [z1.id], SHELL_DOGS, { editors: [this.E] })).id;
        const update = (nutzer: string, args: Record<string, unknown>) => this.mcp('update_kennel', nutzer, { id: shell, ...args });

        // Editor: andere Liste abgelehnt, dieselbe (voller Rumpf) geht, kennel_lauf neu aufnehmen nicht.
        const anders = await update(this.E, { shellLaufZiele: [z1.id, z2] });
        ShellLaufTests.erwarte(
            anders.isError && /Only the owner may change shellLaufZiele/.test(anders.text),
            `Editor MCP: ${anders.text}`,
        );
        const gleich = await update(this.E, { shellLaufZiele: [z1.id], description: 'vom Editor' });
        ShellLaufTests.erwarte(!gleich.isError, `Editor mit derselben Liste: ${gleich.text}`);
        ShellLaufTests.erwarte(JSON.stringify(await this.ziele(shell)) === JSON.stringify([z1.id]), 'Liste nach Editor-Speichern');
        const ohneLauf = (await this.kennel('z-ohne', { ownerId: this.O, editors: [this.E] }, SHELL_DOGS)).id;
        const aufnehmen = await this.mcp('update_kennel', this.E, { id: ohneLauf, shellFaehigkeiten: ['kennel_lauf'] });
        ShellLaufTests.erwarte(
            aufnehmen.isError && /Only the owner may add kennel_lauf/.test(aufnehmen.text),
            `Editor nimmt kennel_lauf auf: ${aufnehmen.text}`,
        );
        await this.mitRest(async (http) => {
            const put = await http.request('PUT', `/api/kennels/${shell}`, ShellLaufTests.kopf(this.E, 'session'), {
                shellLaufZiele: [z2],
            });
            ShellLaufTests.erwarte(
                put.status === 403 && ShellLaufTests.json(put).error === 'shell_lauf_ziele_owner_only',
                `Editor REST: ${put.status} ${put.body}`,
            );
            const fremdRest = await http.request('PUT', `/api/kennels/${shell}`, ShellLaufTests.kopf(this.O, 'session'), {
                shellLaufZiele: [fremd],
            });
            ShellLaufTests.erwarte(fremdRest.status === 400, `Besitzer REST, fremdes Ziel: ${fremdRest.status} ${fremdRest.body}`);
        });
        ShellLaufTests.erwarte(JSON.stringify(await this.ziele(shell)) === JSON.stringify([z1.id]), 'Liste nach abgelehntem Editor');

        // Besitzer: fremdes oder unbekanntes Ziel abgelehnt (gleiche Antwort), zu viele abgelehnt, Versions-GUID → Lineage.
        const fremdMcp = await update(this.O, { shellLaufZiele: [fremd] });
        const unbekannt = await update(this.O, { shellLaufZiele: [`${PREFIX}${this.lauf}-gibtsnicht`] });
        ShellLaufTests.erwarte(fremdMcp.isError && unbekannt.isError, `Besitzer fremd/unbekannt: ${fremdMcp.text} | ${unbekannt.text}`);
        ShellLaufTests.erwarte(
            fremdMcp.text.replace(fremd, 'X') === unbekannt.text.replace(`${PREFIX}${this.lauf}-gibtsnicht`, 'X'),
            'fremd und unbekannt unterscheidbar',
        );
        const elf = Array.from({ length: 11 }, (_, i) => `${PREFIX}x${i}`);
        ShellLaufTests.erwarte((await update(this.O, { shellLaufZiele: elf })).isError, 'elf Ziele angenommen');
        const neu = await update(this.O, { shellLaufZiele: [z1.versionId, z2, z1.id] });
        ShellLaufTests.erwarte(!neu.isError, `Besitzer: ${neu.text}`);
        ShellLaufTests.erwarte(
            JSON.stringify(await this.ziele(shell)) === JSON.stringify([z1.id, z2]),
            'Versions-GUID → Lineage, ohne Doppelte',
        );
        const get = await this.mcp('get_kennel', this.O, { id: shell });
        ShellLaufTests.erwarte(get.text.includes('shellLaufZiele') && get.text.includes(z2), `get_kennel: ${get.text.slice(0, 200)}`);

        // Anlegen: der Besitzer mit eigenem Ziel ja, mit fremdem nein.
        const anlegen = (id: string, ziele: string[]) =>
            this.mcp('create_kennel', this.O, { id, dogIds: SHELL_DOGS, shellFaehigkeiten: ['kennel_lauf'], shellLaufZiele: ziele });
        const neuId = `${PREFIX}${this.lauf}-z-neu`;
        const angelegt = await anlegen(neuId, [z2]);
        this.kennels.track(neuId);
        ShellLaufTests.erwarte(
            !angelegt.isError && JSON.stringify(await this.ziele(neuId)) === JSON.stringify([z2]),
            `create: ${angelegt.text}`,
        );
        const neuFremd = `${PREFIX}${this.lauf}-z-neu-fremd`;
        this.kennels.track(neuFremd);
        ShellLaufTests.erwarte((await anlegen(neuFremd, [fremd])).isError, 'create mit fremdem Ziel');

        // Eine Uebertragung leert die Liste (die Ziele gehoerten dem alten Besitzer).
        ShellLaufTests.erwarte((await this.deps.kennelsController.save({ id: shell, ownerId: this.F })).ok, 'uebertragen');
        ShellLaufTests.erwarte((await this.ziele(shell)).length === 0, 'Liste nach Uebertragung');
    }

    /**
     * `shellLaufZiele` greifen nur, wenn die Kopfversion vom Besitzer selbst gespeichert (bzw. bestaetigt) ist — ueber die echten
     * Eingaenge: ein Editor-Speichern (REST PUT, MCP update_kennel) leert die Bestaetigung; loescht ein Editor die Kopfversion
     * (REST DELETE), erbt der neue Kopf (eine aeltere, bestaetigte Version mit einer alten Liste) die Bestaetigung nicht.
     */
    private async bestaetigungFall(): Promise<void> {
        const z1 = (await this.kennel('b-z1', { ownerId: this.O }, ZIEL_DOGS)).id;
        const z2 = (await this.kennel('b-z2', { ownerId: this.O }, ZIEL_DOGS)).id;
        const shell = (await this.shellKennel('b-shell', [z1, z2], SHELL_DOGS, { editors: [this.E] })).id;
        const lauf = (ziel: string) => this.shellLauf.lauf(shell, this.O, { ziel });
        const erwarteAbgelehnt = async (ziel: string, was: string) => {
            const r = await lauf(ziel);
            const json = r.json as { fehler?: string; grund?: string };
            ShellLaufTests.erwarte(
                r.status === 403 && json.fehler === 'shell_nicht_eigen' && json.grund === 'nicht_bestaetigt',
                `${was}: ${JSON.stringify(r)}`,
            );
        };
        const erwarteLauf = async (ziel: string, was: string) => {
            const r = await lauf(ziel);
            ShellLaufTests.erwarte(r.status === 200, `${was}: ${JSON.stringify(r)}`);
        };
        const bestaetige = async () => {
            const r = await this.mcp('update_kennel', this.O, { id: shell, besitzBestaetigen: true });
            ShellLaufTests.erwarte(!r.isError, `Besitzer bestaetigt: ${r.text}`);
        };
        const bestaetigtVon = async () =>
            ((await this.deps.kennelsController.getById(shell)).data as { besitzBestaetigtVon?: string | null } | null)
                ?.besitzBestaetigtVon ?? null;
        const kopfVersion = async () => (await this.deps.kennelsController.getVersionHead(shell))!.id!;
        await erwarteLauf(z1, 'vorher');

        await this.mitRest(async (http) => {
            // 1. Editor speichert per REST PUT.
            const put = await http.request('PUT', `/api/kennels/${shell}`, ShellLaufTests.kopf(this.E, 'session'), {
                description: 'Editor REST',
            });
            ShellLaufTests.erwarte(put.status === 200, `Editor PUT: ${put.status} ${put.body}`);
            await erwarteAbgelehnt(z1, 'nach Editor-PUT');
            await bestaetige();
            await erwarteLauf(z1, 'nach Bestaetigung (PUT)');

            // 2. Editor speichert per MCP update_kennel.
            const mcp = await this.mcp('update_kennel', this.E, { id: shell, description: 'Editor MCP' });
            ShellLaufTests.erwarte(!mcp.isError, `Editor update_kennel: ${mcp.text}`);
            await erwarteAbgelehnt(z1, 'nach Editor-update_kennel');
            await bestaetige();
            await erwarteLauf(z2, 'nach Bestaetigung (MCP)');

            // 3. Der Besitzer nimmt z2 aus der Liste (neue, bestaetigte Kopfversion); der Editor loescht genau diese Version per
            //    REST DELETE. Kopf wird die aeltere Version mit z2 in der Liste — ohne Bestaetigung, bis der Besitzer sie gibt.
            const ohneZ2 = await this.mcp('update_kennel', this.O, { id: shell, shellLaufZiele: [z1] });
            ShellLaufTests.erwarte(!ohneZ2.isError, `Besitzer nimmt z2 heraus: ${ohneZ2.text}`);
            ShellLaufTests.erwarte(JSON.stringify(await this.ziele(shell)) === JSON.stringify([z1]), 'Liste ohne z2');
            const z2Raus = await lauf(z2);
            ShellLaufTests.erwarte(
                z2Raus.status === 403 && (z2Raus.json as { fehler?: string }).fehler === 'ziel_nicht_erlaubt',
                `z2 ausserhalb der Liste: ${JSON.stringify(z2Raus)}`,
            );
            const neuerKopf = await kopfVersion();
            const weg = await http.request('DELETE', `/api/kennels/${neuerKopf}`, ShellLaufTests.kopf(this.E, 'session'));
            ShellLaufTests.erwarte(
                weg.status === 200 && ShellLaufTests.json(weg).scope === 'version',
                `Editor DELETE: ${weg.status} ${weg.body}`,
            );
            ShellLaufTests.erwarte((await kopfVersion()) !== neuerKopf, 'Kopf nicht gewechselt');
            ShellLaufTests.erwarte(JSON.stringify(await this.ziele(shell)) === JSON.stringify([z1, z2]), 'alte Liste nicht zurueck');
            ShellLaufTests.erwarte((await bestaetigtVon()) === null, `Bestaetigung geerbt: ${await bestaetigtVon()}`);
            await erwarteAbgelehnt(z2, 'z2 nach Editor-DELETE');
            await erwarteAbgelehnt(z1, 'z1 nach Editor-DELETE');
            await bestaetige();
            await erwarteLauf(z2, 'nach Bestaetigung (DELETE)');

            // 4. Der Besitzer loescht seine eigene Kopfversion: die Bestaetigung des neuen Kopfes bleibt.
            const eigene = await this.mcp('update_kennel', this.O, { id: shell, description: 'Besitzer' });
            ShellLaufTests.erwarte(!eigene.isError, `Besitzer speichert: ${eigene.text}`);
            const kopfBesitzer = await kopfVersion();
            const eigenWeg = await http.request('DELETE', `/api/kennels/${kopfBesitzer}`, ShellLaufTests.kopf(this.O, 'session'));
            ShellLaufTests.erwarte(eigenWeg.status === 200, `Besitzer DELETE: ${eigenWeg.status} ${eigenWeg.body}`);
            ShellLaufTests.erwarte((await kopfVersion()) !== kopfBesitzer, 'Kopf nicht gewechselt (Besitzer)');
            ShellLaufTests.erwarte((await bestaetigtVon()) === this.O, `Bestaetigung nach Besitzer-DELETE: ${await bestaetigtVon()}`);
            await erwarteLauf(z2, 'nach Besitzer-DELETE');
        });
    }

    private async importFall(): Promise<void> {
        const ziel = (await this.kennel('i-ziel', { ownerId: this.O }, ZIEL_DOGS)).id;
        const shell = (await this.shellKennel('i-shell', [ziel])).id;
        await this.mitRest(async (http) => {
            const exp = await http.request('GET', `/api/kennels/${shell}/export`, ShellLaufTests.kopf(this.O, 'session'));
            const bundle = JSON.parse(exp.body) as { kennel: Record<string, unknown> };
            ShellLaufTests.erwarte(
                JSON.stringify(bundle.kennel?.shellLaufZiele) === JSON.stringify([ziel]),
                `Export: ${JSON.stringify(bundle.kennel)}`,
            );
            const importiere = async (nutzer: string, kennelId: string): Promise<{ kennelId: string; hinweise: string[] }> => {
                const r = await http.request('POST', '/api/kennels/import', ShellLaufTests.kopf(nutzer, 'session'), {
                    ...bundle,
                    kennel: { ...bundle.kennel, kennelId },
                });
                const a = JSON.parse(r.body) as { kennelId?: string; hinweise?: string[] };
                ShellLaufTests.erwarte(r.status === 200 && a.kennelId, `Import ${nutzer}: ${r.status} ${r.body}`);
                this.kennels.track(a.kennelId!);
                return { kennelId: a.kennelId!, hinweise: a.hinweise ?? [] };
            };
            const fremd = await importiere(this.F, `${PREFIX}${this.lauf}-i-fremd`);
            ShellLaufTests.erwarte(
                fremd.hinweise.some((h) => h.startsWith('shellLaufZiele not imported')) && (await this.ziele(fremd.kennelId)).length === 0,
                `Import fremd: ${JSON.stringify(fremd.hinweise)}`,
            );
            const eigen = await importiere(this.O, `${PREFIX}${this.lauf}-i-eigen`);
            ShellLaufTests.erwarte(
                JSON.stringify(await this.ziele(eigen.kennelId)) === JSON.stringify([ziel]),
                `Import eigen: ${JSON.stringify(eigen.hinweise)}`,
            );
        });
    }

    // ------------------------------------------------------------------ Grenzen

    private async grenzenFall(): Promise<void> {
        const gross = await this.kennels.codeDog('ShellLaufGross', "return 'x'.repeat(70000);", { visibility: 'private', ownerId: this.O });
        const ziel = (await this.kennel('gr-ziel', { ownerId: this.O }, [gross.lineageId])).id;
        const shell = (await this.shellKennel('gr-shell', [ziel])).id;
        const zuGross = await this.shellLauf.lauf(shell, this.O, { ziel });
        ShellLaufTests.erwarte(
            zuGross.status === 502 && (zuGross.json as { fehler?: string }).fehler === 'zu_gross',
            `64 KB: ${zuGross.status} ${JSON.stringify(zuGross.json).slice(0, 120)}`,
        );
        // Zulassung: 429 und 503 aus der Schleuse, mit Wartezeit, ohne Lauf; nie 401.
        const mitAblehnung = (denial: AdmissionDenial): ShellKennelLauf => {
            const lauf = new ShellKennelLauf();
            lauf.verbinde(this.handler, {
                requestRun: () => {
                    const pending = new PendingAdmission(() => undefined);
                    pending.decide({ granted: false, denial });
                    return pending;
                },
            });
            return lauf;
        };
        const vorher = this.laeufe;
        const viele = await mitAblehnung(AdmissionDenial.sourceRate(30, 7)).lauf(shell, this.O, { ziel });
        ShellLaufTests.erwarte(
            viele.status === 429 && (viele.json as { fehler?: string; retryAfter?: number }).retryAfter === 7,
            `429: ${JSON.stringify(viele)}`,
        );
        const voll = await mitAblehnung(AdmissionDenial.queueFull()).lauf(shell, this.O, { ziel });
        ShellLaufTests.erwarte(voll.status === 503, `503: ${JSON.stringify(voll)}`);
        ShellLaufTests.erwarte(this.laeufe === vorher, 'abgewiesen, aber gelaufen');
        // Vor dem Verbinden: 503, nie 401.
        const unverbunden = await new ShellKennelLauf().lauf(shell, this.O, { ziel });
        ShellLaufTests.erwarte(unverbunden.status === 503, `unverbunden: ${JSON.stringify(unverbunden)}`);
        const ohneNutzer: ShellLaufErgebnis = await this.shellLauf.lauf(shell, '', { ziel });
        ShellLaufTests.erwarte(ohneNutzer.status === 403, `ohne Nutzer: ${JSON.stringify(ohneNutzer)}`);
    }

    // ------------------------------------------------------------------ Auskunft

    private async auskunftFall(): Promise<void> {
        const z1 = (await this.kennel('a-z1', { ownerId: this.O }, ZIEL_DOGS)).id;
        const z2 = (await this.kennel('a-z2', { ownerId: this.O }, ZIEL_DOGS)).id;
        const shell = (await this.shellKennel('a-shell', [z1])).id;
        const ohne = (await this.kennel('a-ohne', { ownerId: this.O, shellFaehigkeiten: ['microphone'] }, SHELL_DOGS)).id;
        const vorher = await this.auskunft.kennel(shell, this.O);
        ShellLaufTests.erwarte(JSON.stringify(vorher?.laufZiele) === JSON.stringify([z1]), `laufZiele: ${JSON.stringify(vorher)}`);
        const ohneAuskunft = await this.auskunft.kennel(ohne, this.O);
        ShellLaufTests.erwarte(ohneAuskunft && !('laufZiele' in ohneAuskunft), 'laufZiele ohne kennel_lauf');
        const update = await this.mcp('update_kennel', this.O, { id: shell, shellLaufZiele: [z1, z2] });
        ShellLaufTests.erwarte(!update.isError, `Liste erweitern: ${update.text}`);
        const nachher = await this.auskunft.kennel(shell, this.O);
        ShellLaufTests.erwarte(
            vorher?.erlaubnisSchluessel && nachher?.erlaubnisSchluessel && vorher.erlaubnisSchluessel !== nachher.erlaubnisSchluessel,
            'neue Liste, alter Erlaubnis-Schluessel',
        );
        // Start ohne Karte prueft denselben Schluessel (eine Bildung fuer Auskunft und Pruefung).
        const urteil = await this.auskunft.startPruefen(shell, this.O, {
            konto: nachher!.kontoMarke,
            erlaubnis: nachher!.erlaubnisSchluessel,
            ohneKarte: true,
            faehigkeit: 'kennel_lauf',
        });
        ShellLaufTests.erwarte(urteil === 'ok', `startPruefen: ${urteil}`);
        const alt = await this.auskunft.startPruefen(shell, this.O, {
            konto: nachher!.kontoMarke,
            erlaubnis: vorher!.erlaubnisSchluessel,
            ohneKarte: true,
            faehigkeit: 'kennel_lauf',
        });
        ShellLaufTests.erwarte(alt === 'karte_noetig', `alter Schluessel: ${alt}`);
        // Die Shell-Seite des Plugins (dogs-shell 0.3.0) traegt die Ziele aus der Auskunft — die Startliste der Shell.
        const host = new ServerPluginHost({ google: {} as never, freigaben: {} as never, shellAuskunft: this.auskunft });
        const plugin = (KennelShell as unknown as { plugin: { erzeuge(h: unknown): { routen: readonly PluginRouteLike[] } } }).plugin;
        const seiteRoute = plugin
            .erzeuge(host.fuerPlugin({ name: 'shell', aliase: new Map() }))
            .routen.find((r) => r.pfad === '/intern/seite/:kennelId');
        const seite = await seiteRoute!.behandle({
            params: { kennelId: shell },
            body: { srcdoc: '<p>Seite</p>', marke: 'm'.repeat(24), protokoll: SHELL_PROTOKOLL_SERVER },
            nutzerId: this.O,
        });
        ShellLaufTests.erwarte(
            seite.status === 200 && String(seite.seite?.inhalt).includes(`data-lauf-ziele="${z1},${z2}"`),
            `Shell-Seite ohne Ziele: ${seite.status} ${String(seite.seite?.inhalt).match(/data-lauf-ziele="[^"]*"/)?.[0]}`,
        );
    }

    // ------------------------------------------------------------------ Hilfen

    /** Ein Lauf-Handler mit der Andockstelle `projekt`; zaehlt Laeufe und Quellen. */
    private bauHandler(): KennelRunHandler {
        const zaehler = new KennelCallCounter(NO_STATS, { flushIntervalMs: 0 });
        const record = zaehler.record.bind(zaehler);
        zaehler.record = (lineageId, source, leadFailed) => {
            this.quellen.push(source);
            record(lineageId, source, leadFailed);
        };
        const handler = new KennelRunHandler({
            kennelsController: this.deps.kennelsController,
            nodesStore: this.deps.nodesStore,
            baseDogsMap: this.deps.baseDogsMap,
            callCounter: zaehler,
        });
        handler.useLaufErweiterungen({ projekt: this.dienst.laufErweiterung(this.deps.projekte.klasseErlaubt) });
        const lauf = handler.runKennel.bind(handler);
        handler.runKennel = (async (...args: Parameters<KennelRunHandler['runKennel']>) => {
            this.laeufe++;
            return lauf(...args);
        }) as KennelRunHandler['runKennel'];
        return handler;
    }

    /** Eine Mini-App mit dem echten Plugin `shell` (dogs-shell aus node_modules) und dem Host-Dienst dieser Suite. */
    private async mitPlugin(f: (http: MiniHttp) => Promise<void>): Promise<void> {
        const host = new ServerPluginHost({
            google: {} as never,
            freigaben: {} as never,
            shellAuskunft: this.auskunft,
            shellLauf: this.shellLauf,
        });
        const registry = PluginRegistry.ausBaseDogs([KennelShell], () => ({ name: '@martinschmieschek/slopdogs-dogs-shell' }), host, {
            hostFuer: (p) => host.fuerPlugin(p),
        });
        ShellLaufTests.erwarte(registry.namen.includes('shell'), `Plugin shell fehlt: ${registry.namen.join(',')}`);
        const app = express();
        app.use(express.json());
        app.use(MiniHttp.identity());
        new PluginRouteHandler(registry, new SameOriginGuard(() => undefined)).registerRoutes(app);
        const http = await MiniHttp.start(app);
        try {
            await f(http);
        } finally {
            await http.close();
        }
    }

    /** Eine Mini-App mit REST (PUT /api/kennels/:id) und Export/Import. */
    private async mitRest(f: (http: MiniHttp) => Promise<void>): Promise<void> {
        const registry = new ControllerRegistry();
        registry.register('nodes', this.deps.nodesController);
        registry.register('kennels', this.deps.kennelsController);
        const app = express();
        app.use(express.json());
        app.use(MiniHttp.identity());
        new KennelBundleHandler(this.handler, this.deps.kennelsController, this.deps.nodesStore, this.deps.baseDogsMap).registerRoutes(app);
        new ConfigRouteHandler(registry, this.deps.kennelsStore).registerRoutes(app, '/api');
        const http = await MiniHttp.start(app);
        try {
            await f(http);
        } finally {
            await http.close();
        }
    }

    private post(
        http: MiniHttp,
        nutzer: string,
        kennel: string,
        ziel: string,
        body?: Record<string, unknown>,
        query?: Record<string, string>,
    ): Promise<MiniReply> {
        return http.request('POST', '/api/shell/lauf', ShellLaufTests.kopf(nutzer, 'session'), {
            kennel,
            ziel,
            ...(query ? { query } : {}),
            ...(body !== undefined ? { body } : {}),
        });
    }

    /** Ein Test-Kennel (privat, vom Besitzer bestaetigt). */
    private async kennel(name: string, extra: Record<string, unknown>, dogIds: string[]): Promise<{ id: string; versionId: string }> {
        const id = `${PREFIX}${this.lauf}-${name}`;
        const k = await this.kennels.kennel({ id, name: `Shell-Lauf ${name}`, dogIds, visibility: 'private', ...extra } as never);
        return { id, versionId: k.versionId };
    }

    /** Ein Shell-Kennel des Besitzers mit kennel_lauf und diesen Zielen (angelegt wie vom Besitzer selbst). */
    private shellKennel(
        name: string,
        ziele: string[],
        dogIds: string[] = SHELL_DOGS,
        extra: Record<string, unknown> = {},
    ): Promise<{ id: string; versionId: string }> {
        return this.kennel(name, { ownerId: this.O, shellFaehigkeiten: ['kennel_lauf'], shellLaufZiele: ziele, ...extra }, dogIds);
    }

    private async ziele(kennel: string): Promise<string[]> {
        const r = await this.deps.kennelsController.getById(kennel);
        return ((r.data as { shellLaufZiele?: string[] } | null)?.shellLaufZiele ?? []) as string[];
    }

    private async mcp(werkzeug: string, nutzer: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
        const tool = getKennelTools().find((t) => t.name === werkzeug)!;
        const r = await tool.handler(args, ShellLaufTests.als(nutzer), this.toolDeps);
        return { isError: !!r.isError, text: r.content[0]?.text ?? '' };
    }

    private async projekt(nutzer: string, titel: string): Promise<string> {
        return ShellLaufTests.daten(await this.dienst.anlegen(nutzer, { titel }), `anlegen ${titel}`).pid;
    }

    private async binde(nutzer: string, pid: string, kennel: string, art: 'voll' | 'gemini'): Promise<void> {
        ShellLaufTests.daten(await this.dienst.binden(nutzer, pid, { kennel, art }), `binden ${kennel} als ${art}`);
    }

    private async letztesEreignis(pid: string): Promise<ProjektEreignisZeile> {
        const [e] = await this.deps.projekte.store.ereignisse(pid, { grenze: 1 });
        ShellLaufTests.erwarte(e, 'kein Ereignis');
        return e;
    }

    private async letzterKnoten(pid: string): Promise<ProjektKnotenZeile> {
        const kopf = await this.deps.projekte.store.kopf(pid);
        return this.knoten(pid, kopf!.knotenNr);
    }

    private async knoten(pid: string, nr: number): Promise<ProjektKnotenZeile> {
        const [k] = await this.deps.projekte.store.knoten(pid, [nr], false);
        ShellLaufTests.erwarte(k, `Knoten ${nr} fehlt`);
        return k;
    }

    private async projekteAufraeumen(): Promise<void> {
        for (const nutzer of [this.O, this.E, this.F]) {
            for (const kopf of await this.deps.projekte.store.koepfeVonBesitzer(nutzer)) await this.deps.projekte.store.loesche(kopf.pid);
        }
    }

    private static kopf(nutzer: string, via: 'session' | 'bearer' | 'local'): Record<string, string> {
        return { [MiniHttp.USER]: nutzer, [MiniHttp.VIA]: via, accept: 'application/json' };
    }

    private static als(nutzer: string): AuthCtx {
        return { user: { id: nutzer, email: `${nutzer}@test.invalid`, name: null }, isSuperUser: false };
    }

    private static json(r: MiniReply): Record<string, unknown> {
        try {
            return JSON.parse(r.body) as Record<string, unknown>;
        } catch {
            return {};
        }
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
