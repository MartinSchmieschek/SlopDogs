/**
 * Kennel-Ausgabe (KennelKopf.ausgabe): der Server haelt fest, welche Art von Ausgabe der Lead eines Kennels liefert — html,
 * lobby, markdown oder json, dieselbe Weiche wie die Auslieferung (KennelRunHandler.sendResult) — und zeigt sie in Liste,
 * Einzelabruf und MCP. Geprueft am echten Store (Testdatenbank des Laufs):
 *
 * 1. Arten: /k/ liefert html, markdown, json und lobby (auch mit Accept JSON) — Liste, GET /api/kennels/:id, list_kennels und
 *    get_kennel zeigen die richtige Art; ohne Lauf null.
 * 2. Nur Standard-Laeufe an der Lineage-Adresse: ?version=, Versions-GUID (/k/, /execute, MCP), Fehler, leerer Lead, Datei-Lead
 *    (/k/, /execute, MCP), eigene Query und eigener Body (GET, POST, MCP) halten nichts fest; ?format=json an einer Lobby schon.
 * 3. Schreibzugriffe zaehlbar: gleiche Art kostet keinen (Merkung, nach dem Vergessen nur ein Lesen), auch nicht ein
 *    Cache-Treffer; ein Wechsel schreibt genau einmal samt Zeitpunkt, hoechstens einmal je Minute und Lineage.
 * 7. Stoerung: ein Fehler der Datenbank wirft nie, ruht 30 s (Negativ-Merkung); MCP wartet nicht auf die Beobachtung;
 *    vonKopf liefert bei einem Lesefehler null.
 * 4. Filter ausgabe= in SQL, mit Rechten (privat nur fuer den Besitzer, run-only mit Art, total ohne Fremdes).
 * 5. MCP: execute_kennel und run_kennel halten nach derselben Regel fest; get_kennel ohne Recht verraet nichts.
 * 6. Kopf-Pflege: neue Version und Abgleich (verfaelschter Kopf) behalten die Art.
 */
import express from 'express';
import type { IStore } from '../../store/IStore';
import type { IKennelStatsStore } from '../../store/IKennelStatsStore';
import type { KennelController } from '../../api/KennelController';
import type { Controller } from '../../api/Controller';
import { KennelRunHandler, type IKennelRunDeps } from '../../api/routes/KennelRunHandler';
import { ConfigRouteHandler, ControllerRegistry } from '../../api/routes/ConfigRouteHandler';
import { ListQuery } from '../../api/routes/ListQuery';
import { KennelAusgabeMerker } from '../../services/KennelAusgabeMerker';
import type { KennelAusgabeArt } from '../../services/KennelAusgabe';
import { KennelCallCounter } from '../../services/KennelCallCounter';
import { KennelStatsService } from '../../services/KennelStatsService';
import { KennelListe } from '../../services/KennelListe';
import { KennelFingerprints } from '../../services/kennelCache/KennelFingerprint';
import { KennelResultCache } from '../../services/kennelCache/KennelResultCache';
import { SecurityHeaders } from '../../server-app/SecurityHeaders';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { getKennelTools } from '../../mcp/tools/kennels';
import type { ToolDeps } from '../../mcp/tools/types';
import type { IKennelConfig, ISerializedDogConfig } from '@martinschmieschek/slopdogs-core/runtime';
import { KennelAusgabe } from '../../services/KennelAusgabe';
import { MemoryKennelResultStore } from './kennelResultCacheTests';
import { MiniHttp, type MiniReply } from './miniHttp';
import { TestKennels, type TestKennel } from './testKennels';
import type { TestResultSink } from './packageCandidates';

export interface KennelAusgabeTestDeps {
    nodesStore: IStore;
    /** Der echte Store (PrismaStore): Kennels und KennelKopf. */
    kennelsStore: IStore & IKennelStatsStore;
    nodesController: Controller<ISerializedDogConfig>;
    kennelsController: KennelController;
    baseDogsMap: IKennelRunDeps['baseDogsMap'];
    toolDepsFor: (handler: KennelRunHandler) => ToolDeps;
}

type Eintrag = Record<string, unknown> & { id: string; lineageId?: string; ausgabe?: unknown };
type KopfZeile = { lineageId: string; versionId: string; ausgabe: string | null; ausgabeSeit: Date | null };
type Intern = {
    prisma: {
        kennelKopf: {
            findUnique(args: object): Promise<KopfZeile | null>;
            update(args: object): Promise<unknown>;
            deleteMany(args: object): Promise<{ count: number }>;
        };
    };
};

/** Der Store unter dem Merker, mit Zaehlern: jedes Lesen und jedes Schreiben der Art je Lineage. */
class ZaehlenderAusgabeStore {
    readonly gelesen: string[] = [];
    readonly geschrieben: string[] = [];

    constructor(private readonly store: IStore) {}

    readonly findKennelHeads = async (lineageIds?: string[]) => {
        this.gelesen.push(...(lineageIds ?? ['*']));
        return this.store.findKennelHeads(lineageIds);
    };

    readonly setzeKennelAusgabe = async (lineageId: string, ausgabe: KennelAusgabeArt, seit: Date) => {
        this.geschrieben.push(lineageId);
        return this.store.setzeKennelAusgabe(lineageId, ausgabe, seit);
    };

    schreibzugriffe(lineageId?: string): number {
        return lineageId ? this.geschrieben.filter((l) => l === lineageId).length : this.geschrieben.length;
    }

    lesezugriffe(lineageId?: string): number {
        return lineageId ? this.gelesen.filter((l) => l === lineageId).length : this.gelesen.length;
    }
}

const ANON: AuthCtx = { user: null, isSuperUser: false };
const user = (id: string): AuthCtx => ({ user: { id, email: `${id.toLowerCase()}@test.invalid`, name: null }, isSuperUser: false });

export class KennelAusgabeTests {
    private static readonly P = 'startup-ausgabe';
    static readonly HTML = `${KennelAusgabeTests.P}-html`;
    static readonly MARKDOWN = `${KennelAusgabeTests.P}-markdown`;
    static readonly JSON = `${KennelAusgabeTests.P}-json`;
    static readonly LOBBY = `${KennelAusgabeTests.P}-lobby`;
    static readonly LOBBY_JSON = `${KennelAusgabeTests.P}-lobby-json`;
    static readonly NIE = `${KennelAusgabeTests.P}-nie`;
    static readonly VERSION = `${KennelAusgabeTests.P}-version`;
    static readonly FEHLER = `${KennelAusgabeTests.P}-fehler`;
    static readonly LEER = `${KennelAusgabeTests.P}-leer`;
    static readonly CACHE = `${KennelAusgabeTests.P}-cache`;
    static readonly WECHSEL = `${KennelAusgabeTests.P}-wechsel`;
    static readonly PRIVAT = `${KennelAusgabeTests.P}-privat`;
    static readonly RUNONLY = `${KennelAusgabeTests.P}-runonly`;
    static readonly MCP = `${KennelAusgabeTests.P}-mcp`;
    static readonly MCP_RUN = `${KennelAusgabeTests.P}-mcp-run`;
    static readonly LOBBY_FORMAT = `${KennelAusgabeTests.P}-lobby-format`;
    static readonly DATEI = `${KennelAusgabeTests.P}-datei`;
    static readonly WARTEN = `${KennelAusgabeTests.P}-warten`;
    private static readonly ALL = [
        KennelAusgabeTests.HTML,
        KennelAusgabeTests.MARKDOWN,
        KennelAusgabeTests.JSON,
        KennelAusgabeTests.LOBBY,
        KennelAusgabeTests.LOBBY_JSON,
        KennelAusgabeTests.NIE,
        KennelAusgabeTests.VERSION,
        KennelAusgabeTests.FEHLER,
        KennelAusgabeTests.LEER,
        KennelAusgabeTests.CACHE,
        KennelAusgabeTests.WECHSEL,
        KennelAusgabeTests.PRIVAT,
        KennelAusgabeTests.RUNONLY,
        KennelAusgabeTests.MCP,
        KennelAusgabeTests.MCP_RUN,
        KennelAusgabeTests.LOBBY_FORMAT,
        KennelAusgabeTests.DATEI,
        KennelAusgabeTests.WARTEN,
    ];
    private static readonly OWNER = 'UAO';
    private static readonly STRANGER = 'UAX';

    private readonly zaehler: ZaehlenderAusgabeStore;
    private readonly merker: KennelAusgabeMerker;
    private readonly handler: KennelRunHandler;
    private readonly liste: KennelListe;
    private readonly kennels: TestKennels;
    private readonly angelegt = new Map<string, TestKennel>();
    private wechselDog = '';
    private server: MiniHttp | null = null;
    /** Vorlauf der Uhr des Merkers (Mindestabstand, Stoerung) — die Tests stellen sie vor, statt zu warten. */
    private vorlauf = 0;

    constructor(
        private readonly addResult: TestResultSink,
        private readonly deps: KennelAusgabeTestDeps,
    ) {
        this.zaehler = new ZaehlenderAusgabeStore(deps.kennelsStore);
        this.merker = new KennelAusgabeMerker(this.zaehler, () => Date.now() + this.vorlauf);
        const counter = new KennelCallCounter(deps.kennelsStore, { flushIntervalMs: 0 });
        this.handler = new KennelRunHandler({
            kennelsController: deps.kennelsController,
            nodesStore: deps.nodesStore,
            baseDogsMap: deps.baseDogsMap,
            callCounter: counter,
            ausgabe: this.merker,
        });
        this.handler.useResultCache(
            new KennelResultCache(
                new MemoryKennelResultStore(),
                new KennelFingerprints(this.handler.cacheClasses, () => 'ausgabe-test', 0),
            ),
        );
        this.liste = new KennelListe(deps.kennelsStore, deps.kennelsController, new KennelStatsService(deps.kennelsStore, counter));
        this.kennels = new TestKennels(deps.nodesStore, deps.kennelsController);
    }

    async run(): Promise<void> {
        try {
            await this.kennels.removeLeftovers(KennelAusgabeTests.ALL);
            await this.anlegen();
            this.server = await MiniHttp.start(this.app());
            await this.check('Kennel-Ausgabe: html, markdown, json, lobby in Liste, GET /api/kennels/:id, list_kennels, get_kennel', () =>
                this.arten(),
            );
            await this.check(
                'Kennel-Ausgabe: nichts bei ?version=, Versions-GUID, Fehler, leerem Lead, Datei-Lead, eigener Query oder eigenem Body',
                () => this.nurLineage(),
            );
            await this.check(
                'Kennel-Ausgabe: kein Schreibzugriff bei gleicher Art (auch Cache-Treffer), Wechsel einmal, Mindestabstand',
                () => this.schreibzugriffe(),
            );
            await this.check('Kennel-Ausgabe: Filter ausgabe= in SQL mit Rechten (privat, run-only, total)', () => this.filter());
            await this.check('Kennel-Ausgabe: MCP execute_kennel und run_kennel halten fest, get_kennel ohne Recht verraet nichts', () =>
                this.mcp(),
            );
            await this.check('Kennel-Ausgabe: neue Version und Abgleich behalten die Art', () => this.kopfPflege());
            await this.check('Kennel-Ausgabe: Stoerung ruht und wirft nie, MCP wartet nicht, vonKopf liefert null', () => this.stoerung());
        } finally {
            await this.server?.close();
            await this.merker.ruhe();
            await this.kennels.cleanup();
        }
    }

    private async check(name: string, cases: () => Promise<void>): Promise<void> {
        try {
            await cases();
            this.addResult(name, true);
        } catch (error) {
            this.addResult(name, false, String(error));
        }
    }

    // --- Aufbau ---------------------------------------------------------------------------------------------------

    private async anlegen(): Promise<void> {
        const T = KennelAusgabeTests;
        const dog = async (name: string, theRun: string) => (await this.kennels.codeDog(name, theRun)).lineageId;
        const html = await dog('AusgabeHtml', 'return "<!doctype html><html><body><p>Seite</p></body></html>";');
        const markdown = await dog('AusgabeMd', 'return "# Titel\\n\\nText";');
        const json = await dog('AusgabeJson', 'return { wert: 1 };');
        const lobby = await dog('AusgabeLobby', 'return { snapshot: { n: 1 }, live: "<html><body>live</body></html>" };');
        const fehler = await dog('AusgabeFehler', 'throw new Error("kaputt");');
        const leer = await dog('AusgabeLeer', 'return null;');
        this.wechselDog = await dog('AusgabeWechsel', 'return { vorher: true };');
        const oeffentlich = (id: string, dogId: string, extra: Record<string, unknown> = {}) =>
            this.anlegeKennel({ id, name: id, dogIds: [dogId], visibility: 'public', ownerId: T.OWNER, ...extra });
        await oeffentlich(T.HTML, html);
        await oeffentlich(T.MARKDOWN, markdown);
        await oeffentlich(T.JSON, json);
        await oeffentlich(T.LOBBY, lobby);
        await oeffentlich(T.LOBBY_JSON, lobby);
        await oeffentlich(T.NIE, html);
        await oeffentlich(T.VERSION, json);
        await oeffentlich(T.FEHLER, fehler);
        await oeffentlich(T.LEER, leer);
        await oeffentlich(T.CACHE, html, { resultCacheTtl: 600 });
        await oeffentlich(T.WECHSEL, this.wechselDog);
        await oeffentlich(T.MCP, markdown);
        await oeffentlich(T.MCP_RUN, json);
        await oeffentlich(T.LOBBY_FORMAT, lobby);
        await oeffentlich(T.WARTEN, json);
        await oeffentlich(
            T.DATEI,
            await dog(
                'AusgabeDatei',
                "return { art: 'datei', name: 'bild.png', mimeType: 'image/png', inhalt: new Uint8Array([137, 80, 78, 71]) };",
            ),
        );
        await this.anlegeKennel({ id: T.PRIVAT, name: T.PRIVAT, dogIds: [html], visibility: 'private', ownerId: T.OWNER });
        await this.anlegeKennel({ id: T.RUNONLY, name: T.RUNONLY, dogIds: [json], visibility: 'run-only', ownerId: T.OWNER });
    }

    private async anlegeKennel(input: Parameters<TestKennels['kennel']>[0]): Promise<void> {
        this.angelegt.set(input.id, await this.kennels.kennel(input));
    }

    private app(): express.Application {
        const registry = new ControllerRegistry();
        registry.register('nodes', this.deps.nodesController);
        registry.register('kennels', this.deps.kennelsController);
        const app = express();
        app.use(express.json());
        app.use(new SecurityHeaders().middleware());
        app.use(MiniHttp.identity());
        this.handler.registerRoutes(app);
        new ConfigRouteHandler(registry, this.deps.kennelsStore, undefined, undefined, undefined, this.liste).registerRoutes(app, '/api');
        return app;
    }

    // --- 1. Arten -------------------------------------------------------------------------------------------------

    private async arten(): Promise<void> {
        const T = KennelAusgabeTests;
        const erwartet: Array<[string, KennelAusgabeArt, string]> = [
            [T.HTML, 'html', 'text/html'],
            [T.MARKDOWN, 'markdown', 'text/markdown'],
            [T.JSON, 'json', 'application/json'],
            [T.LOBBY, 'lobby', 'text/html'],
        ];
        for (const [id, , typ] of erwartet) await this.lauf(id, typ);
        // Lobby fuer einen API-Client: der JSON-Snapshot geht raus, die Art bleibt lobby.
        await this.lauf(T.LOBBY_JSON, 'application/json', { accept: 'application/json' });
        erwartet.push([T.LOBBY_JSON, 'lobby', '']);
        await this.merker.ruhe();

        const liste = await this.listeAls(ANON, { q: T.P });
        const mcpListe = await this.tool('list_kennels', { search: T.P }, ANON);
        const mcpEintraege = JSON.parse(mcpListe.text) as Eintrag[];
        for (const [id, art] of erwartet) {
            KennelAusgabeTests.erwarte(this.eintrag(liste, id)?.ausgabe, art, `Liste ${id}`);
            KennelAusgabeTests.erwarte(mcpEintraege.find((e) => e.lineageId === id)?.ausgabe, art, `list_kennels ${id}`);
            const rest = await this.get(`/api/kennels/${id}`);
            KennelAusgabeTests.erwarte((JSON.parse(rest.body).data as Eintrag)?.ausgabe, art, `GET /api/kennels/${id}`);
            const kopf = await this.tool('get_kennel', { id }, user(T.OWNER));
            KennelAusgabeTests.erwarte(JSON.parse(kopf.text).ausgabe, art, `get_kennel ${id}`);
        }
        // Ohne Lauf: null, nicht fehlend.
        const nie = this.eintrag(liste, T.NIE);
        if (!nie || !('ausgabe' in nie) || nie.ausgabe !== null) throw new Error(`ohne Lauf: ${JSON.stringify(nie)}`);
        if (JSON.parse((await this.get(`/api/kennels/${T.NIE}`)).body).data.ausgabe !== null)
            throw new Error('GET /:id ohne Lauf nicht null');
        if (JSON.parse((await this.tool('get_kennel', { id: T.NIE }, ANON)).text).ausgabe !== null) throw new Error('get_kennel ohne Lauf');
    }

    // --- 2. Nur die Lineage-Adresse -------------------------------------------------------------------------------

    private async nurLineage(): Promise<void> {
        const T = KennelAusgabeTests;
        const version = this.angelegt.get(T.VERSION)!.versionId;
        await this.lauf(`${T.VERSION}?version=${version}`, 'application/json');
        await this.lauf(version, 'application/json');
        const execute = await this.get(`/api/kennels/${version}/execute`, { accept: 'application/json' });
        if (execute.status !== 200) throw new Error(`/execute per GUID: ${execute.status}`);
        const mcp = await this.tool('execute_kennel', { id: version }, ANON);
        if (mcp.isError) throw new Error(`execute_kennel per GUID: ${mcp.text}`);
        const fehler = await this.get(`/k/${T.FEHLER}`);
        if (fehler.status !== 502) throw new Error(`Fehler-Lead: ${fehler.status}`);
        const leer = await this.get(`/k/${T.LEER}`);
        if (leer.status !== 200 || leer.body !== 'null') throw new Error(`leerer Lead: ${leer.status} ${leer.body}`);
        // Datei-Lead: /k/ liefert die Datei, /execute und MCP nur ihre JSON-Sicht — keiner haelt eine Art fest.
        await this.lauf(T.DATEI, 'image/png');
        const dateiExecute = await this.get(`/api/kennels/${T.DATEI}/execute`, { accept: 'application/json' });
        if (dateiExecute.status !== 200 || !dateiExecute.body.includes('datei'))
            throw new Error(`Datei ueber /execute: ${dateiExecute.status} ${dateiExecute.body.slice(0, 200)}`);
        const dateiMcp = await this.tool('execute_kennel', { id: T.DATEI }, ANON);
        if (dateiMcp.isError) throw new Error(`Datei ueber MCP: ${dateiMcp.text}`);
        // Eigene Eingabe: Query (GET /k/, /execute, MCP), Body (POST /k/, MCP) — das Ergebnis gilt nicht fuer den Standard-Lauf.
        await this.lauf(`${T.NIE}?x=1`, 'text/html');
        if ((await this.get(`/api/kennels/${T.NIE}/execute?x=1`)).status !== 200) throw new Error('/execute mit Query');
        const post = await this.server!.request('POST', `/k/${T.NIE}`, {}, { eigen: true });
        if (post.status !== 200) throw new Error(`POST /k/: ${post.status}`);
        for (const args of [{ query: { x: '1' } }, { body: { eigen: true } }]) {
            const r = await this.tool('execute_kennel', { id: T.NIE, ...args }, ANON);
            if (r.isError) throw new Error(`execute_kennel ${JSON.stringify(args)}: ${r.text}`);
        }
        if ((await this.tool('run_kennel', { id: T.NIE, query: { x: '1' } }, ANON)).isError) throw new Error('run_kennel mit Query');
        // Lobby mit ?format=json: nur die Auslieferung (Snapshot statt HTML) — die Art lobby zaehlt.
        await this.lauf(`${T.LOBBY_FORMAT}?format=json`, 'application/json');
        await this.merker.ruhe();
        KennelAusgabeTests.erwarte((await this.kopf(T.LOBBY_FORMAT))?.ausgabe, 'lobby', 'Lobby mit ?format=json');
        for (const id of [T.VERSION, T.FEHLER, T.LEER, T.DATEI, T.NIE]) {
            if (this.zaehler.schreibzugriffe(id) !== 0) throw new Error(`${id}: geschrieben`);
            KennelAusgabeTests.erwarte((await this.kopf(id))?.ausgabe ?? null, null, `${id} in KennelKopf`);
        }
        // Gegenprobe: dieselbe Version unter der Lineage-Adresse haelt fest.
        await this.lauf(T.VERSION, 'application/json');
        await this.merker.ruhe();
        KennelAusgabeTests.erwarte((await this.kopf(T.VERSION))?.ausgabe, 'json', 'Lineage-Adresse');
    }

    // --- 3. Schreibzugriffe ---------------------------------------------------------------------------------------

    private async schreibzugriffe(): Promise<void> {
        const T = KennelAusgabeTests;
        // Gleiche Art, gemerkt: weder Lesen noch Schreiben.
        const lesenVorher = this.zaehler.lesezugriffe(T.HTML);
        const schreibenVorher = this.zaehler.schreibzugriffe();
        for (let i = 0; i < 3; i++) await this.lauf(T.HTML, 'text/html');
        await this.merker.ruhe();
        if (this.zaehler.lesezugriffe(T.HTML) !== lesenVorher) throw new Error('gemerkte Art: gelesen');
        if (this.zaehler.schreibzugriffe() !== schreibenVorher) throw new Error('gemerkte Art: geschrieben');
        // Wie nach einem Neustart: ein Lesen, kein Schreiben.
        this.merker.vergiss();
        await this.lauf(T.HTML, 'text/html');
        await this.merker.ruhe();
        if (this.zaehler.lesezugriffe(T.HTML) !== lesenVorher + 1) throw new Error('nach dem Vergessen: nicht genau ein Lesen');
        if (this.zaehler.schreibzugriffe() !== schreibenVorher) throw new Error('nach dem Vergessen: geschrieben');

        // Cache: der Lauf schreibt einmal, die Treffer nichts.
        const miss = await this.lauf(T.CACHE, 'text/html');
        if (miss.headers['x-slopdogs-cache'] !== 'miss')
            throw new Error(`Cache erster Aufruf: ${String(miss.headers['x-slopdogs-cache'])}`);
        await this.merker.ruhe();
        this.merker.vergiss();
        for (let i = 0; i < 2; i++) {
            const hit = await this.lauf(T.CACHE, 'text/html');
            if (hit.headers['x-slopdogs-cache'] !== 'hit') throw new Error(`Cache-Treffer: ${String(hit.headers['x-slopdogs-cache'])}`);
        }
        await this.merker.ruhe();
        if (this.zaehler.schreibzugriffe(T.CACHE) !== 1) throw new Error(`Cache: ${this.zaehler.schreibzugriffe(T.CACHE)} Schreibzugriffe`);
        KennelAusgabeTests.erwarte((await this.kopf(T.CACHE))?.ausgabe, 'html', 'Cache-Kennel');

        // Wechsel: json, dann eine neue Dog-Version mit Markdown — die zuletzt gesehene Art zaehlt, genau ein Schreiben je Wechsel.
        await this.lauf(T.WECHSEL, 'application/json');
        await this.merker.ruhe();
        const vorher = await this.kopf(T.WECHSEL);
        KennelAusgabeTests.erwarte(vorher?.ausgabe, 'json', 'Wechsel vorher');
        if (!vorher?.ausgabeSeit) throw new Error('Wechsel: ausgabeSeit fehlt');
        await this.kennels.codeDog('AusgabeWechsel', 'return "# Neu\\n\\nText";', undefined, this.wechselDog);
        // Im Mindestabstand (60 s nach dem Schreiben) bleibt der Wechsel ungeschrieben; erst danach schreibt er.
        await this.lauf(T.WECHSEL, 'text/markdown');
        await this.merker.ruhe();
        KennelAusgabeTests.erwarte((await this.kopf(T.WECHSEL))?.ausgabe, 'json', 'Wechsel im Mindestabstand');
        if (this.zaehler.schreibzugriffe(T.WECHSEL) !== 1) throw new Error('Wechsel im Mindestabstand geschrieben');
        this.vorlauf += KennelAusgabeMerker.MINDESTABSTAND_MS + 1_000;
        await this.lauf(T.WECHSEL, 'text/markdown');
        await this.lauf(T.WECHSEL, 'text/markdown');
        await this.merker.ruhe();
        const nachher = await this.kopf(T.WECHSEL);
        KennelAusgabeTests.erwarte(nachher?.ausgabe, 'markdown', 'Wechsel nachher');
        if (this.zaehler.schreibzugriffe(T.WECHSEL) !== 2)
            throw new Error(`Wechsel: ${this.zaehler.schreibzugriffe(T.WECHSEL)} Schreibzugriffe`);
        if (!nachher?.ausgabeSeit || nachher.ausgabeSeit.getTime() < vorher.ausgabeSeit.getTime())
            throw new Error('Wechsel: ausgabeSeit nicht nachgezogen');
    }

    // --- 4. Filter mit Rechten ------------------------------------------------------------------------------------

    private async filter(): Promise<void> {
        const T = KennelAusgabeTests;
        const privat = await this.get(`/k/${T.PRIVAT}`, { [MiniHttp.USER]: T.OWNER });
        if (privat.status !== 200) throw new Error(`privater Lauf des Besitzers: ${privat.status}`);
        await this.lauf(T.RUNONLY, 'application/json');
        await this.merker.ruhe();
        KennelAusgabeTests.erwarte((await this.kopf(T.PRIVAT))?.ausgabe, 'html', 'privat in KennelKopf');

        const ids = (antwort: { data: Eintrag[] }) => antwort.data.map((e) => e.lineageId).sort();
        const anon = await this.listeAls(ANON, { q: T.P, ausgabe: 'html', limit: '50' });
        if (anon.data.some((e) => e.ausgabe !== 'html')) throw new Error(`Filter html liefert anderes: ${JSON.stringify(ids(anon))}`);
        if (ids(anon).includes(T.PRIVAT)) throw new Error('anonym sieht den privaten html-Kennel');
        for (const id of [T.HTML, T.CACHE]) if (!ids(anon).includes(id)) throw new Error(`anonym: ${id} fehlt`);
        if (anon.total !== anon.data.length) throw new Error(`total ${anon.total} bei ${anon.data.length} Eintraegen`);
        const fremd = await this.listeAls(user(T.STRANGER), { q: T.P, ausgabe: 'html', limit: '50' });
        if (ids(fremd).includes(T.PRIVAT) || fremd.total !== anon.total)
            throw new Error(`Fremder: ${JSON.stringify(ids(fremd))} total ${fremd.total}`);
        const besitzer = await this.listeAls(user(T.OWNER), { q: T.P, ausgabe: 'html', limit: '50' });
        if (!ids(besitzer).includes(T.PRIVAT) || besitzer.total !== anon.total + 1)
            throw new Error(`Besitzer: ${JSON.stringify(ids(besitzer))} total ${besitzer.total}`);

        // run-only: der Eintrag zeigt die Art wie den Namen.
        const runOnly = this.eintrag(await this.listeAls(ANON, { q: T.P, ausgabe: 'json' }), T.RUNONLY);
        KennelAusgabeTests.erwarte(runOnly?.ausgabe, 'json', 'run-only in der Liste');
        if (runOnly && 'dogIds' in runOnly) throw new Error('run-only zeigt dogIds');

        // Ueber REST (Query-String) dasselbe; ein unbekannter Wert ist kein Filter.
        const rest = JSON.parse((await this.get(`/api/kennels?q=${T.P}&ausgabe=markdown`)).body) as { data: Eintrag[] };
        if (rest.data.length === 0 || rest.data.some((e) => e.ausgabe !== 'markdown'))
            throw new Error(`REST ausgabe=markdown: ${JSON.stringify(ids(rest))}`);
        const unbekannt = JSON.parse((await this.get(`/api/kennels?q=${T.P}&ausgabe=pdf`)).body) as { data: Eintrag[] };
        const alle = JSON.parse((await this.get(`/api/kennels?q=${T.P}`)).body) as { data: Eintrag[] };
        if (unbekannt.data.length !== alle.data.length) throw new Error('ausgabe=pdf filtert');

        // Privat: GET /:id und get_kennel verraten nichts ohne Recht.
        const anonGet = await this.get(`/api/kennels/${T.PRIVAT}`);
        if (anonGet.status !== 404 || anonGet.body.includes('html'))
            throw new Error(`GET privat anonym: ${anonGet.status} ${anonGet.body}`);
        const mcpFremd = await this.tool('get_kennel', { id: T.PRIVAT }, user(T.STRANGER));
        if (!mcpFremd.isError || mcpFremd.text.includes('"ausgabe"')) throw new Error(`get_kennel privat Fremder: ${mcpFremd.text}`);
        const mcpListe = JSON.parse(
            (await this.tool('list_kennels', { search: T.P, ausgabe: 'html' }, user(T.STRANGER))).text,
        ) as Eintrag[];
        if (mcpListe.some((e) => e.lineageId === T.PRIVAT) || mcpListe.some((e) => e.ausgabe !== 'html'))
            throw new Error(`list_kennels ausgabe=html Fremder: ${JSON.stringify(mcpListe.map((e) => e.lineageId))}`);
        const mcpBesitzer = JSON.parse(
            (await this.tool('list_kennels', { search: T.P, ausgabe: 'html' }, user(T.OWNER))).text,
        ) as Eintrag[];
        if (!mcpBesitzer.some((e) => e.lineageId === T.PRIVAT)) throw new Error('list_kennels Besitzer ohne privaten Kennel');
    }

    // --- 5. MCP ---------------------------------------------------------------------------------------------------

    private async mcp(): Promise<void> {
        const T = KennelAusgabeTests;
        const execute = await this.tool('execute_kennel', { id: T.MCP }, ANON);
        if (execute.isError) throw new Error(`execute_kennel: ${execute.text}`);
        const run = await this.tool('run_kennel', { id: this.angelegt.get(T.MCP_RUN)!.versionId }, ANON);
        if (run.isError) throw new Error(`run_kennel per GUID: ${run.text}`);
        await this.merker.ruhe();
        KennelAusgabeTests.erwarte((await this.kopf(T.MCP))?.ausgabe, 'markdown', 'execute_kennel');
        KennelAusgabeTests.erwarte((await this.kopf(T.MCP_RUN))?.ausgabe ?? null, null, 'run_kennel per GUID');
        const runLineage = await this.tool('run_kennel', { id: T.MCP_RUN }, ANON);
        if (runLineage.isError) throw new Error(`run_kennel: ${runLineage.text}`);
        await this.merker.ruhe();
        KennelAusgabeTests.erwarte((await this.kopf(T.MCP_RUN))?.ausgabe, 'json', 'run_kennel');
        // run-only-Kopf von get_kennel traegt die Art ebenfalls.
        KennelAusgabeTests.erwarte(
            JSON.parse((await this.tool('get_kennel', { id: T.RUNONLY }, ANON)).text).ausgabe,
            'json',
            'get_kennel run-only',
        );
    }

    // --- 6. Kopf-Pflege -------------------------------------------------------------------------------------------

    private async kopfPflege(): Promise<void> {
        const T = KennelAusgabeTests;
        const saved = await this.deps.kennelsController.save({ id: T.HTML, description: 'neue Version' });
        if (!saved.ok || !saved.data) throw new Error(`neue Version: ${saved.error}`);
        const kopf = await this.kopf(T.HTML);
        if (kopf?.versionId !== saved.data.id) throw new Error(`Kopf nicht auf der neuen Version: ${kopf?.versionId}`);
        KennelAusgabeTests.erwarte(kopf?.ausgabe, 'html', 'nach neuer Version');

        const prisma = (this.deps.kennelsStore as unknown as Intern).prisma;
        await prisma.kennelKopf.update({ where: { lineageId: T.HTML }, data: { versionId: 'falsch' } });
        const bericht = await this.deps.kennelsStore.syncKennelHeads();
        if (bericht.kopfKorrigiert < 1) throw new Error(`Abgleich korrigierte nichts: ${JSON.stringify(bericht)}`);
        const korrigiert = await this.kopf(T.HTML);
        if (korrigiert?.versionId !== saved.data.id) throw new Error(`Abgleich: Kopf ${korrigiert?.versionId}`);
        KennelAusgabeTests.erwarte(korrigiert?.ausgabe, 'html', 'nach dem Abgleich');
        // Und der Abgleich sieht in der Art keine Abweichung.
        const nochmal = await this.deps.kennelsStore.syncKennelHeads();
        if (nochmal.kopfKorrigiert !== 0) throw new Error(`zweiter Abgleich korrigierte: ${JSON.stringify(nochmal)}`);

        // Ein neu angelegter Kopf (Zeile fehlt) beginnt ohne Art; der naechste Lauf (nach Ablauf der Merkung) fuellt sie mit einem Schreiben.
        await prisma.kennelKopf.deleteMany({ where: { lineageId: T.HTML } });
        const neu = await this.deps.kennelsStore.syncKennelHeads();
        if (neu.kopfNeu < 1) throw new Error(`Abgleich legte den Kopf nicht neu an: ${JSON.stringify(neu)}`);
        KennelAusgabeTests.erwarte((await this.kopf(T.HTML))?.ausgabe ?? null, null, 'neu angelegter Kopf');
        const schreibenVorher = this.zaehler.schreibzugriffe(T.HTML);
        this.merker.vergiss();
        await this.lauf(T.HTML, 'text/html');
        await this.merker.ruhe();
        KennelAusgabeTests.erwarte((await this.kopf(T.HTML))?.ausgabe, 'html', 'neu angelegter Kopf nach dem Lauf');
        if (this.zaehler.schreibzugriffe(T.HTML) !== schreibenVorher + 1) throw new Error('neu angelegter Kopf: nicht genau ein Schreiben');
    }

    // --- 7. Stoerung -----------------------------------------------------------------------------------------------

    private async stoerung(): Promise<void> {
        const T = KennelAusgabeTests;
        // Ein Store, der scheitert: kein Wurf, danach ruht die Lineage 30 s (Negativ-Merkung), dann ein neuer Versuch.
        let uhr = Date.now();
        const zaehlung = { versuche: 0 };
        const versuche = (): number => zaehlung.versuche;
        const kaputt = {
            findKennelHeads: async () => {
                zaehlung.versuche++;
                throw new Error('Datenbank weg');
            },
            setzeKennelAusgabe: async () => true,
        };
        const merker = new KennelAusgabeMerker(kaputt, () => uhr);
        await merker.beobachte(T.WARTEN, 'json');
        await merker.beobachte(T.WARTEN, 'html');
        if (versuche() !== 1) throw new Error(`Negativ-Merkung: ${versuche()} Versuche`);
        uhr += KennelAusgabeMerker.STOERUNG_MS + 1;
        await merker.beobachte(T.WARTEN, 'json');
        if (versuche() !== 2) throw new Error(`nach der Ruhe: ${versuche()} Versuche`);

        // ausgabeBeobachten wirft nie, auch nicht an einer kaputten Konfiguration.
        this.handler.ausgabeBeobachten(null as unknown as IKennelConfig, KennelAusgabe.mcpAufruf({ id: T.WARTEN }), 'json');

        // vonKopf: ein Lesefehler ist null, keine gescheiterte Antwort.
        KennelAusgabeTests.erwarte(await KennelAusgabe.vonKopf(kaputt, { id: T.WARTEN }), null, 'vonKopf bei Lesefehler');

        // MCP wartet nicht: der Store haengt, die Antwort kommt trotzdem; danach schreibt die Beobachtung.
        let loesen: () => void = () => undefined;
        const haengt = new Promise<void>((resolve) => (loesen = resolve));
        let gefragt = false;
        const langsam = new ZaehlenderAusgabeStore(this.deps.kennelsStore);
        const langsamerMerker = new KennelAusgabeMerker({
            findKennelHeads: async (ids?: string[]) => {
                gefragt = true;
                await haengt;
                return langsam.findKennelHeads(ids);
            },
            setzeKennelAusgabe: langsam.setzeKennelAusgabe,
        });
        const handler = new KennelRunHandler({
            kennelsController: this.deps.kennelsController,
            nodesStore: this.deps.nodesStore,
            baseDogsMap: this.deps.baseDogsMap,
            callCounter: new KennelCallCounter(this.deps.kennelsStore, { flushIntervalMs: 0 }),
            ausgabe: langsamerMerker,
        });
        const tool = getKennelTools().find((t) => t.name === 'execute_kennel')!;
        const antwort = tool.handler({ id: T.WARTEN }, ANON, this.deps.toolDepsFor(handler));
        const zeitueberschreitung = new Promise<'haengt'>((resolve) => setTimeout(() => resolve('haengt'), 5_000).unref());
        try {
            const ergebnis = await Promise.race([antwort, zeitueberschreitung]);
            if (ergebnis === 'haengt') throw new Error('execute_kennel wartet auf die Datenbank');
            if (ergebnis.isError) throw new Error(`execute_kennel: ${ergebnis.content[0]?.text}`);
            if (!gefragt) throw new Error('Beobachtung nicht gestartet');
        } finally {
            loesen();
            await langsamerMerker.ruhe();
        }
        KennelAusgabeTests.erwarte((await this.kopf(T.WARTEN))?.ausgabe, 'json', 'nach dem Loesen');
    }

    // --- Hilfen ---------------------------------------------------------------------------------------------------

    /** GET /k/<pfad> mit erwartetem Status 200 und Content-Type. */
    private async lauf(pfad: string, typ: string, headers: Record<string, string> = {}): Promise<MiniReply> {
        const reply = await this.get(`/k/${pfad}`, headers);
        if (reply.status !== 200 || !String(reply.headers['content-type'] ?? '').includes(typ))
            throw new Error(`/k/${pfad}: ${reply.status} ${String(reply.headers['content-type'])} ${reply.body.slice(0, 200)}`);
        return reply;
    }

    private get(pfad: string, headers: Record<string, string> = {}): Promise<MiniReply> {
        return this.server!.request('GET', pfad, headers);
    }

    private async listeAls(ctx: AuthCtx, q: Record<string, unknown>): Promise<{ data: Eintrag[]; total?: number }> {
        return (await this.liste.rest(ListQuery.from(q), ctx)) as { data: Eintrag[]; total?: number };
    }

    private eintrag(antwort: { data: Eintrag[] }, lineageId: string): Eintrag | undefined {
        return antwort.data.find((e) => e.lineageId === lineageId);
    }

    private async kopf(lineageId: string): Promise<KopfZeile | null> {
        return (this.deps.kennelsStore as unknown as Intern).prisma.kennelKopf.findUnique({ where: { lineageId } });
    }

    private async tool(name: string, args: Record<string, unknown>, ctx: AuthCtx): Promise<{ isError: boolean; text: string }> {
        const tool = getKennelTools().find((t) => t.name === name);
        if (!tool) throw new Error(`Werkzeug ${name} fehlt`);
        const result = await tool.handler(args, ctx, this.deps.toolDepsFor(this.handler));
        return { isError: Boolean(result.isError), text: String(result.content[0]?.text ?? '') };
    }

    private static erwarte(ist: unknown, soll: unknown, wo: string): void {
        if (ist !== soll) throw new Error(`${wo}: ${JSON.stringify(ist)} statt ${JSON.stringify(soll)}`);
    }
}
