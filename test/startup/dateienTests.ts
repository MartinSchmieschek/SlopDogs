/**
 * Dateien im eigenen Google Drive ueber das Plugin `dateien` aus dogs-drive (Teil 3, 4, 7.8): Upload-Weg, REST, MCP,
 * Auslieferung ueber den System-Kennel (`/k/datei?datei=<id>`, `?link=`), Kurzweg `/f/<id>` (308), Freigaben im Lauf,
 * Altbestand beim Start. Ohne Google: Token-Endpunkt und Drive sind Attrappen hinter einem injizierten `fetch`, je
 * Nutzer ein eigenes Drive (wie in echt: jede Verbindung sieht nur das Drive ihres Kontos).
 *
 * Aufgebaut wie im Dienst: PluginRegistry aus den Base-Dogs der laufenden Config, ServerPluginHost (Test-`fetch`,
 * Test-Uhr), PluginRouteHandler, KennelRunHandler mit dem Freigaben-Anbieter. Bewiesen wird vor allem, was nie passieren
 * darf: ein Nutzer sieht oder aendert Dateien/Freigaben eines anderen; ein Kennel-Lauf schreibt; ein Link-Abruf nutzt eine
 * Verbindung; ein Token oder eine Drive-ID in Antworten oder Logs; HTML/SVG inline; ein Rest in Drive nach einem zu
 * grossen Upload; eine Plugin-Klasse ohne Paket registriert etwas. Die Freigaben liegen in der echten Auth-DB (Tabelle
 * DateiFreigabe) — `run()` raeumt ab.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import { createHash, randomBytes } from 'crypto';
import { format, inspect } from 'util';
import express from 'express';
import type { IBaseDogLaufKontext, IDogPlugin, IVerbindung } from '@martinschmieschek/slopdogs-core';
import type { VmGlobalCapabilityContext } from '@martinschmieschek/slopdogs-core/runtime';
import {
    DateiFehler,
    DateienDienst,
    DriveDateiAusgabeRetriever,
    DriveDateienRetriever,
    HochladeTokens,
    erzeugeDateienPlugin,
    setzeOeffentlichFetch,
    type DateienPluginInstanz,
    type DriveDateienErgebnis,
    type DriveLaufKontext,
    type DriveVerbindung,
} from '@martinschmieschek/slopdogs-dogs-drive';
import type { IStore } from '../../store/IStore';
import type { KennelController } from '../../api/KennelController';
import { KennelRunHandler, type IKennelRunDeps } from '../../api/routes/KennelRunHandler';
import { HealthRouteHandler } from '../../api/routes/HealthRouteHandler';
import { ServerVersion } from '../../services/ServerVersion';
import { PluginRouteHandler } from '../../api/routes/PluginRouteHandler';
import { SameOriginGuard } from '../../mcp/auth/sameOriginGuard';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { getKeyTools } from '../../mcp/tools/keys';
import { pluginWerkzeuge } from '../../mcp/tools/plugins';
import type { ToolDef, ToolDeps } from '../../mcp/tools/types';
import { SecurityHeaders } from '../../server-app/SecurityHeaders';
import { CorsHeaders } from '../../server-app/CorsHeaders';
import { RunAdmission, RunGates, SourceRunGate } from '../../server-app/runAdmission';
import { BaseDogPacks } from '../../services/BaseDogPacks';
import { KeyStoreService, MasterKeyring } from '../../services/KeyStoreService';
import { KeyRunState } from '../../services/keysCapability';
import { KennelCallCounter } from '../../services/KennelCallCounter';
import { LeadOutcome } from '../../services/LeadOutcome';
import { AnmeldungsKatalog } from '../../services/anmeldungen/AnmeldungsKatalog';
import { DateiAuslieferung } from '../../services/dateiAusgabe/DateiAuslieferung';
import { DateiFreigaben, type DateiFreigabeZeile } from '../../services/dateien/DateiFreigaben';
import { ServerPluginHost } from '../../services/plugins/PluginHost';
import { PluginFreigabenAnbieter } from '../../services/plugins/PluginFreigabenAnbieter';
import { PluginRegistry, type PaketVon } from '../../services/plugins/PluginRegistry';
import { SystemKennels } from '../../services/plugins/SystemKennels';
import { GOOGLE_ENDPUNKTE, GoogleOAuthKlient, type FetchFn } from '../../services/verbindungen/GoogleOAuth';
import { GoogleVerbindungen } from '../../services/verbindungen/GoogleVerbindungen';
import { VerbindungsStore } from '../../services/verbindungen/VerbindungsStore';
import { VerbindungsAblauf } from '../../services/verbindungen/VerbindungsAblauf';
import type { IKennelStatsStore } from '../../store/IKennelStatsStore';
import { createPrismaAuthClient } from '../../store/createPrismaAuthClient';
import type { PrismaClient } from '../../store/generated/prisma-auth-client';
import { MiniHttp } from './miniHttp';
import { TestKennels } from './testKennels';
import { FakeDrive } from './fakeDrive';
import type { TestResultSink } from './packageCandidates';

// Typ-Pruefung (Compile-Zeit): die Struktur-Kopien in dogs-drive passen zum Vertrag von core 0.3.7 — Lauf-Kontext,
// Verbindung und das Plugin selbst. Weicht eine Seite ab, scheitert `npm run typecheck`.
const _kontextPasst = (k: IBaseDogLaufKontext): DriveLaufKontext => k;
const _verbindungPasst = (v: IVerbindung): DriveVerbindung => v;
const _pluginPasst: IDogPlugin = DriveDateienRetriever.plugin;
void _kontextPasst;
void _verbindungPasst;
void _pluginPasst;

export interface DateienTestDeps {
    nodesStore: IStore;
    kennelsStore: IStore;
    kennelsController: KennelController;
    baseDogsMap: IKennelRunDeps['baseDogsMap'];
}

interface Antwort {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
    text: string;
}

/** Ein Dienst wie im Prozess: Host, Registry, Plugin-Instanz, Lauf-Handler, Routen — auf eigenem Port. */
interface Prozess {
    google: GoogleVerbindungen;
    registry: PluginRegistry;
    dienst: DateienDienst;
    werkzeuge: ToolDef[];
    handler: KennelRunHandler;
    port: number;
    close: () => Promise<void>;
}

/** Token-Endpunkt und je Nutzer ein eigenes Drive; das Drive waehlt der Bearer (wie bei Google das Konto). */
class DriveWelt {
    readonly drives = new Map<string, FakeDrive>();
    private readonly zugang = new Map<string, string>();
    private readonly refreshVon = new Map<string, string>();
    /** Nutzer, deren Refresh-Token Google nicht mehr annimmt (invalid_grant). */
    readonly abgelaufen = new Set<string>();
    /** Der oeffentliche Download schickt einen ETag (wie Google); aus = keiner. */
    mitEtag = true;

    constructor(private readonly alleTokens: Set<string>) {}

    drive(userId: string): FakeDrive {
        let d = this.drives.get(userId);
        if (!d) {
            // Je Konto eigene IDs: der oeffentliche Download findet eine Datei nur ueber ihre ID, ueber alle Konten.
            d = new FakeDrive(`fk${this.drives.size}u`);
            this.drives.set(userId, d);
        }
        return d;
    }

    /** Aufrufe des oeffentlichen Downloads (ohne Anmeldung), ueber alle Konten. */
    readonly oeffentlichAufrufe: string[] = [];
    /** Eine Stoerung des oeffentlichen Downloads fuer alle Konten (HTML-Seite statt Datei …). */
    oeffentlichStoerung: ((id: string) => Response | null) | null = null;

    /** Der rohe ETag, den „Google“ fuer diese Datei schickt (der Server darf ihn nie unveraendert zeigen). */
    etagVon(id: string): string | null {
        const f = [...this.drives.values()].map((d) => d.files.get(id)).find((x) => !!x);
        return f ? `"g${createHash('md5').update(f.content).digest('hex')}"` : null;
    }

    /** drive.usercontent.google.com: ohne Bearer, die Datei ueber ihre ID — gleich, welchem Konto sie gehoert. */
    readonly oeffentlichFetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
        this.oeffentlichAufrufe.push(url);
        if (new Headers(init.headers).has('authorization')) throw new Error('oeffentlicher Download mit Authorization');
        if (init.credentials !== undefined && init.credentials !== 'omit') throw new Error('oeffentlicher Download mit Cookies');
        const id = new URL(url).searchParams.get('id') ?? '';
        const gestoert = this.oeffentlichStoerung?.(id);
        if (gestoert) return gestoert;
        const besitzer = [...this.drives.values()].find((d) => d.files.has(id)) ?? new FakeDrive('fkleer');
        const res = await besitzer.oeffentlichFetch(url, init);
        const etag = this.mitEtag && (res.status === 200 || res.status === 206) ? this.etagVon(id) : null;
        if (!etag) return res;
        const headers = new Headers(res.headers);
        headers.set('etag', etag);
        return new Response(res.body, { status: res.status, headers });
    };

    neuerRefresh(userId: string): string {
        const t = `1//dat-refresh-${randomBytes(12).toString('hex')}`;
        this.alleTokens.add(t);
        this.refreshVon.set(t, userId);
        return t;
    }

    readonly fetch: FetchFn = async (url, init = {}) => {
        if (url === GOOGLE_ENDPUNKTE.token) {
            const params = new URLSearchParams(typeof init.body === 'string' ? init.body : '');
            const user = this.refreshVon.get(params.get('refresh_token') ?? '');
            if (!user || this.abgelaufen.has(user)) {
                return new Response(JSON.stringify({ error: 'invalid_grant' }), {
                    status: 400,
                    headers: { 'content-type': 'application/json' },
                });
            }
            const access = `ya29.dat-access-${randomBytes(12).toString('hex')}`;
            this.alleTokens.add(access);
            this.zugang.set(access, user);
            const scope = 'openid https://www.googleapis.com/auth/drive.file';
            return new Response(JSON.stringify({ access_token: access, expires_in: 3600, scope }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            });
        }
        if (url === GOOGLE_ENDPUNKTE.widerruf) return new Response(null, { status: 200 });
        const bearer = new Headers(init.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
        const user = this.zugang.get(bearer);
        if (!user) return new Response(JSON.stringify({ error: { code: 401 } }), { status: 401 });
        return this.drive(user).fetch(url, init as RequestInit);
    };
}

/** Schreibt jede Konsolen-Zeile mit — fuer die Pruefung, dass kein Token und keine Drive-ID geloggt wurde. */
class Mitschnitt {
    readonly zeilen: string[] = [];
    private readonly originale = new Map<string, (...args: unknown[]) => void>();

    start(): void {
        const k = console as unknown as Record<string, (...args: unknown[]) => void>;
        for (const name of ['log', 'info', 'warn', 'error', 'debug']) {
            const original = k[name];
            this.originale.set(name, original);
            k[name] = (...args: unknown[]) => {
                this.zeilen.push(format(...args));
                original.apply(console, args);
            };
        }
    }

    stop(): void {
        const k = console as unknown as Record<string, (...args: unknown[]) => void>;
        for (const [name, original] of this.originale) k[name] = original;
    }
}

/** Die Tabelle, deren Altbestand-Abfrage nur Test-Zeilen sieht (der Start heilt sonst echte Zeilen der Dev-DB). */
class TestFreigaben extends DateiFreigaben {
    constructor(
        private readonly roh: PrismaClient,
        private readonly praefix: string,
    ) {
        super(roh);
    }

    override async ohneOeffentlich(limit: number): Promise<DateiFreigabeZeile[]> {
        return (await this.roh.dateiFreigabe.findMany({
            where: { driveOeffentlich: false, ownerId: { startsWith: this.praefix } },
            orderBy: { createdAt: 'asc' },
            take: Math.max(0, Math.min(1_000, limit)),
        })) as DateiFreigabeZeile[];
    }
}

export class DateienTests {
    static readonly PREFIX = 'dat-test-';
    static readonly KENNEL = 'startup-dat-kennel';
    /** Ein Kennel mit dem Ausgabe-Dog, der Nutzer A gehoert (nur dort bekommt A seine Verbindung). */
    static readonly EIGEN = 'startup-dat-eigen';
    static readonly SYS_FREMD = 'startup-dat-sysfremd';
    static readonly SYS_NEU = 'startup-dat-sysneu';
    static readonly BASIS = 'https://slopdogs.test';
    private static readonly NO_STATS = {
        incrementKennelCalls: async () => {},
        readKennelCallAggregates: async () => [],
        deleteKennelStats: async () => {},
    } as unknown as IKennelStatsStore;

    private readonly keyring = MasterKeyring.fromKeys({ 1: randomBytes(32) });
    private readonly alleTokens = new Set<string>();
    private readonly ausgaben: string[] = [];
    private readonly mitschnitt = new Mitschnitt();
    private readonly prozesse: Array<() => Promise<void>> = [];
    private readonly packs = BaseDogPacks.fromLoadedModules();
    private readonly paketVon: PaketVon = (dog) => this.packs.packageOf(dog);
    private prisma!: PrismaClient;
    private welt!: DriveWelt;
    private store!: VerbindungsStore;
    private haupt!: Prozess;
    private systemKennels!: SystemKennels;
    private jetzt = Date.now();

    constructor(
        private readonly addResult: TestResultSink,
        private readonly deps: DateienTestDeps,
    ) {}

    private get a(): string {
        return `${DateienTests.PREFIX}a`;
    }
    private get b(): string {
        return `${DateienTests.PREFIX}b`;
    }
    private get ohne(): string {
        return `${DateienTests.PREFIX}ohne`;
    }
    private get google(): GoogleVerbindungen {
        return this.haupt.google;
    }
    private get dienst(): DateienDienst {
        return this.haupt.dienst;
    }
    private get port(): number {
        return this.haupt.port;
    }

    async run(): Promise<void> {
        const kennels = new TestKennels(this.deps.nodesStore, this.deps.kennelsController);
        try {
            this.prisma = createPrismaAuthClient();
            await this.aufraeumen();
        } catch (error) {
            this.addResult('Dateien: Auth-DB mit Tabelle DateiFreigabe erreichbar', false, String(error));
            await this.prisma?.$disconnect().catch(() => undefined);
            return;
        }
        this.mitschnitt.start();
        try {
            await kennels.removeLeftovers([DateienTests.KENNEL, DateienTests.EIGEN, DateienTests.SYS_FREMD, DateienTests.SYS_NEU]);
            await this.aufbau(kennels);
            await this.check('Dateien: Plugin nur aus der Config — Registry, Nachbau ohne Paket registriert nichts, Regeln', () =>
                this.registryFall(),
            );
            await this.check('Dateien: Routen und Werkzeuge kommen aus dem Plugin — 401/403, no-store, Roh-Upload ohne Guard', () =>
                this.routenFall(),
            );
            await this.check('Dateien: ohne Verbindung 409 mit Verbinden-Pfad (REST), anonym 401, fremde Seite 403', () =>
                this.ohneVerbindungFall(),
            );
            await this.check('Dateien: Upload-Weg — Einmal-Token, abgelaufen, fremder Nutzer, roher Strom ohne JSON-Parser', () =>
                this.uploadFall(),
            );
            await this.check('Dateien: 25-MB-Grenze — Content-Length und Strom, 413 ohne Rest in Drive', () => this.grenzeFall());
            await this.check(
                'Dateien: /k/datei?datei= — oeffentlich ohne Verbindung, ETag von Google gehasht, 304, Range 206, 416, HEAD, CORS',
                () => this.ausgabeFall(),
            );
            await this.check('Dateien: /k/datei — ohne ETag von Google keiner; kein Laengenabgleich mit der Tabelle; 404/400', () =>
                this.ausgabeOhneTabelleFall(),
            );
            await this.check('Dateien: /k/datei Typklassen — HTML/SVG als Download unter sandbox, Bild inline', () => this.typFall());
            await this.check(
                'Dateien: /k/datei?link= — vier Formen, Ordner/Docs 400, nie eine Verbindung (Gegenprobe mit verbundenem Nutzer)',
                () => this.linkFall(),
            );
            await this.check('Dateien: HTML statt Datei wird nie ausgeliefert — datei 503, link 502', () => this.htmlStattDateiFall());
            await this.check(
                'Dateien: Altbestand — fremd/anonym 503, Besitzer im eigenen Kennel ok; start() heilt, danach oeffentlich',
                () => this.altbestandFall(kennels),
            );
            await this.check('Dateien: /f/<id> → 308 auf /k/datei (CORS/CORP auf 308 und Ziel); 404 ohne Muster/Kennel/mit Besitzer', () =>
                this.kurzwegFall(),
            );
            await this.check('Dateien: System-Kennel — ohne Besitzer angelegt, fremder Besitzer bleibt, fehlende Dogs nicht', () =>
                this.systemKennelFall(kennels),
            );
            await this.check('Dateien: Freigaben im Lauf nur fuer Klassen des Plugin-Pakets (Gegenprobe fremde Klasse → null)', () =>
                this.freigabenAnbieterFall(),
            );
            await this.check('Dateien: Lauf-Platz nach dem Lauf frei, bevor die Datei stroemt; Kontingent zaehlt je Aufruf', () =>
                this.platzFall(),
            );
            await this.check(
                'Dateien: Entziehen → /k/datei sofort 404; Loeschen → Papierkorb + 404; in Drive weg → nicht ausgeliefert, Zeile bleibt',
                () => this.entzugFall(),
            );
            await this.check(
                'Dateien: Verbindung abgelaufen/fehlt — oeffentlich weiter 200; verbindung_ungueltig in MCP, list_keys und Katalog',
                () => this.abgelaufenFall(),
            );
            await this.check('Dateien: ein Nutzer sieht und aendert nie Dateien oder Freigaben eines anderen', () => this.isolationFall());
            await this.check(
                'Dateien: /k/datei ohne Verbindung — freigegebene Datei oeffentlich aus Drive, auch abgelaufen/getrennt; Range, HEAD',
                () => this.ohneVerbindungOeffentlichFall(),
            );
            await this.check('Dateien: Entziehen/Loeschen ohne halben Zustand — Drive-Fehler und fehlende Verbindung aendern nichts', () =>
                this.keinHalberZustandFall(),
            );
            await this.check(
                'Dateien: Freigabe merkt das Google-Konto — anderes Konto: anderes_konto statt erledigt; Altbestand wie bisher',
                () => this.kontoFall(),
            );
            await this.check('Dateien: Heilung — gescheiterter Vermerk nimmt zurueck; Ruecknahme-Warteschlange', () =>
                this.ruecknahmeFall(),
            );
            await this.check('Dateien: die Drive-ID steht nie in Antworten, Kopfzeilen, Fehlern oder Logs', () => this.driveIdLeckFall());
            await this.check('Dateien: MCP-Hinweis 24 h vor dem voraussichtlichen Ablauf der Verbindung, mit Verbinden-Link', () =>
                this.ablaufHinweisFall(),
            );
            await this.check(
                'Dateien: MCP-Werkzeuge — ablegen (Base64, ersetzen, freigeben), Adresse, Liste, freigeben an/aus, loeschen',
                () => this.mcpFall(),
            );
            await this.check('Dateien: MCP-Werkzeuge ohne Verbindung und ohne Nutzer — klare Meldung mit Verbinden-Link', () =>
                this.mcpOhneFall(),
            );
            await this.check('Dateien: Kennel-Lauf mit DriveDateienRetriever liest nur; anonym keine Verbindung', () =>
                this.kennelLaufFall(kennels),
            );
            await this.check('Dateien: kein Token in Antworten, Logs oder Werkzeug-Antworten', () => this.leckFall());
        } finally {
            this.mitschnitt.stop();
            for (const close of this.prozesse.splice(0)) await close().catch(() => undefined);
            // Der oeffentliche Weg des Ausgabe-Dogs wieder ueber das globale fetch (wie der Host des Dienstes).
            setzeOeffentlichFetch(null);
            await kennels.cleanup();
            await this.aufraeumen().catch(() => undefined);
            await this.prisma.$disconnect().catch(() => undefined);
        }
    }

    /** Ein Fall; haengt er laenger als 120 s, scheitert er mit Namen (statt die ganze Suite festzuhalten). */
    private async check(name: string, fall: () => Promise<void>): Promise<void> {
        let uhr: NodeJS.Timeout | undefined;
        try {
            await Promise.race([
                fall(),
                new Promise<never>((_, reject) => {
                    uhr = setTimeout(() => reject(new Error('Zeitueberschreitung (120 s)')), 120_000);
                }),
            ]);
            this.addResult(name, true);
        } catch (error) {
            this.addResult(name, false, String(error));
        } finally {
            clearTimeout(uhr);
        }
    }

    private async aufraeumen(): Promise<void> {
        await this.prisma.dateiFreigabe.deleteMany({ where: { ownerId: { startsWith: DateienTests.PREFIX } } });
        await this.prisma.userVerbindung.deleteMany({ where: { userId: { startsWith: DateienTests.PREFIX } } });
    }

    private async aufbau(kennels: TestKennels): Promise<void> {
        this.welt = new DriveWelt(this.alleTokens);
        this.store = new VerbindungsStore(this.prisma, this.keyring);
        this.systemKennels = new SystemKennels(this.deps.kennelsStore, async (id) => {
            const r = await this.deps.kennelsController.getById(id);
            return r.ok ? (r.data as { id: string; lineageId?: string; ownerId?: unknown } | null) : null;
        });
        this.haupt = await this.prozess();
        // Der System-Kennel `datei` (der Dienst legt ihn beim Start an; hier derselbe Weg, falls er fehlt).
        const sys = this.haupt.registry.systemKennels().find((s) => s.plugin === 'dateien')?.kennel;
        if (!sys || sys.id !== 'datei') throw new Error(`System-Kennel des Plugins: ${JSON.stringify(sys)}`);
        const ausgang = await this.systemKennels.sorge(sys, new Set(this.deps.baseDogsMap.keys()));
        if (ausgang !== 'angelegt' && ausgang !== 'vorhanden') throw new Error(`System-Kennel datei: ${ausgang}`);
        await kennels.kennel({
            id: DateienTests.EIGEN,
            dogIds: ['base:DriveDateiAusgabeRetriever'],
            visibility: 'public',
            ownerId: this.a,
        });
        await this.verbinde(this.a);
        await this.verbinde(this.b);
    }

    /**
     * Ein Dienst wie im Prozess: eigene GoogleVerbindungen (kein Access-Token im RAM), eigener Host und eigene Registry
     * (Plugin frisch erzeugt), Lauf-Handler mit Freigaben-Anbieter, Plugin-Routen und /k/ auf eigenem Port. So beweist
     * ein 200, dass eine Verbindung nicht gebraucht wurde.
     */
    private async prozess(
        optionen: { now?: () => number; ablauf?: VerbindungsAblauf; freigaben?: DateiFreigaben; runGates?: RunGates } = {},
    ): Promise<Prozess> {
        const oauth = new GoogleOAuthKlient(
            { clientId: 'dat-client', clientSecret: 'dat-secret', redirectUri: `${DateienTests.BASIS}${GoogleOAuthKlient.CALLBACK_PFAD}` },
            this.welt.fetch,
        );
        const google = new GoogleVerbindungen(this.store, oauth, {
            fetch: this.welt.fetch,
            ...(optionen.now ? { now: optionen.now } : {}),
            ...(optionen.ablauf ? { ablauf: optionen.ablauf } : {}),
        });
        const host = new ServerPluginHost({
            google,
            freigaben: optionen.freigaben ?? new TestFreigaben(this.prisma, DateienTests.PREFIX),
            basis: () => DateienTests.BASIS,
            fetch: this.welt.oeffentlichFetch as unknown as typeof fetch,
            now: () => this.jetzt,
        });
        const registry = PluginRegistry.ausBaseDogs(this.deps.baseDogsMap.values(), this.paketVon, host, {
            baseDogNamen: new Set(this.deps.baseDogsMap.keys()),
        });
        const eintrag = registry.eintraege.find((e) => e.name === 'dateien');
        if (!eintrag) throw new Error(`Plugin dateien nicht registriert (${registry.namen.join(', ') || 'keins'})`);
        const dienst = (eintrag.instanz as unknown as DateienPluginInstanz).dienst;
        const handler = new KennelRunHandler({
            kennelsController: this.deps.kennelsController,
            nodesStore: this.deps.nodesStore,
            baseDogsMap: this.deps.baseDogsMap,
            callCounter: new KennelCallCounter(DateienTests.NO_STATS, { flushIntervalMs: 0 }),
            ...(optionen.runGates ? { runGates: optionen.runGates } : {}),
        });
        handler.useVerbindungen(google);
        handler.useLaufErweiterungen({ freigaben: PluginFreigabenAnbieter.erweiterung(registry, this.paketVon) });
        const routen = new PluginRouteHandler(registry, new SameOriginGuard(() => 'http://slopdogs.test'), this.systemKennels);
        const app = express();
        app.use(new SecurityHeaders().middleware());
        app.use(
            new CorsHeaders(
                () => undefined,
                (p) => routen.istKurzweg(p),
            ).middleware(),
        );
        app.use(routen.ohneRoh(express.json({ limit: '5mb' })));
        app.use(MiniHttp.identity());
        routen.registerRoutes(app);
        handler.registerRoutes(app);
        const server = await new Promise<http.Server>((resolve) => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        let zu = false;
        const close = async (): Promise<void> => {
            if (zu) return;
            zu = true;
            dienst.stoppe();
            server.closeAllConnections?.();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        };
        this.prozesse.push(close);
        return {
            google,
            registry,
            dienst,
            werkzeuge: pluginWerkzeuge(registry, []),
            handler,
            port: (server.address() as AddressInfo).port,
            close,
        };
    }

    private async verbinde(userId: string): Promise<void> {
        await this.store.speichere(userId, 'google', {
            refreshToken: this.welt.neuerRefresh(userId),
            rechte: ['drive.file', 'openid'],
            kontoMail: `${userId}@example.test`,
        });
    }

    /** Eine Anfrage mit rohem Body (Buffer, Teile als Strom oder JSON), Antwort als Buffer. */
    private anfrage(
        method: string,
        path: string,
        opt: {
            user?: string;
            headers?: Record<string, string>;
            json?: unknown;
            roh?: Buffer;
            teile?: AsyncIterable<Buffer>;
            port?: number;
        } = {},
    ): Promise<Antwort> {
        const headers: Record<string, string> = { ...(opt.headers ?? {}) };
        if (opt.user) headers[MiniHttp.USER] = opt.user;
        let payload: Buffer | undefined = opt.roh;
        if (opt.json !== undefined) {
            payload = Buffer.from(JSON.stringify(opt.json));
            headers['content-type'] = 'application/json';
        }
        if (payload) headers['content-length'] = String(payload.byteLength);
        return new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port: opt.port ?? this.port, method, path, headers, agent: false }, (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (c: Buffer) => chunks.push(c));
                res.on('end', () => {
                    const body = Buffer.concat(chunks);
                    const text = body.toString('utf8');
                    // Datei-Inhalte (Testbytes) nicht in die Leck-Pruefung, ihre Kopfzeilen schon.
                    const datei = /^\/(f|k)\//.test(path) && res.statusCode !== undefined && res.statusCode < 300;
                    if (!datei) this.ausgaben.push(JSON.stringify(res.headers), text);
                    else this.ausgaben.push(JSON.stringify(res.headers));
                    resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text });
                });
                res.on('error', reject);
            });
            req.on('error', (err: NodeJS.ErrnoException) => {
                // Der Server darf einen zu grossen Upload mit 413 beantworten und dann schliessen — kommt die Antwort
                // nicht binnen 2 s, ist es ein echter Fehler (nie haengen).
                if (err.code === 'EPIPE' || err.code === 'ECONNRESET') {
                    setTimeout(
                        () => reject(new Error(`${method} ${path.slice(0, 40)}: Verbindung ohne Antwort geschlossen (${err.code})`)),
                        2_000,
                    ).unref();
                    return;
                }
                reject(err);
            });
            if (opt.teile) {
                void (async () => {
                    try {
                        for await (const teil of opt.teile!) {
                            if (req.destroyed) return;
                            if (!req.write(teil)) await new Promise((r) => req.once('drain', r));
                        }
                        req.end();
                    } catch {
                        // abgebrochen
                    }
                })();
                return;
            }
            if (payload) req.write(payload);
            req.end();
        });
    }

    private json<T = Record<string, unknown>>(a: Antwort): T {
        return JSON.parse(a.text) as T;
    }

    private static bytes(n: number, seed = 3): Buffer {
        const out = Buffer.alloc(n);
        for (let i = 0; i < n; i++) out[i] = (i * 13 + seed) & 0xff;
        return out;
    }

    private static async *teile(gesamt: number, groesse = 64 * 1024): AsyncIterable<Buffer> {
        const block = DateienTests.bytes(groesse, 9);
        for (let gesendet = 0; gesendet < gesamt; gesendet += groesse) yield block.subarray(0, Math.min(groesse, gesamt - gesendet));
    }

    private static async *teileAus(buf: Buffer, groesse = 50_000): AsyncIterable<Buffer> {
        for (let i = 0; i < buf.byteLength; i += groesse) yield buf.subarray(i, i + groesse);
    }

    private static erwarte(bedingung: unknown, text: string): void {
        if (!bedingung) throw new Error(text);
    }

    /** Hochladen ueber den Upload-Weg als `user`; liefert die Datei (Drive-ID, oeffentliche Adresse). */
    private async lade(user: string, name: string, typ: string, inhalt: Buffer, opt: { freigeben?: boolean; ersetzeId?: string } = {}) {
        const adr = await this.anfrage('POST', '/api/dateien/hochladen-adresse', { user, json: { name, ...opt } });
        if (adr.status !== 200) throw new Error(`Adresse ${name}: ${adr.status} ${adr.text}`);
        const { uploadPfad } = this.json<{ uploadPfad: string }>(adr);
        const put = await this.anfrage('PUT', uploadPfad, {
            user,
            ...(inhalt.byteLength > 1_000_000 ? { teile: DateienTests.teileAus(inhalt, 256 * 1024) } : { roh: inhalt }),
            headers: { 'content-type': typ },
        });
        if (put.status !== 200) throw new Error(`PUT ${name}: ${put.status} ${put.text}`);
        return this.json<{ datei: { id: string; oeffentlich: string | null; mimeType: string } }>(put).datei;
    }

    /** Die oeffentliche Adresse → Pfad unter dem Dienst (`/k/datei?datei=<id>`) und die oeffentliche ID. */
    private static ziel(oeffentlich: string | null): { pfad: string; id: string } {
        if (!oeffentlich) throw new Error('keine oeffentliche Adresse');
        const u = new URL(oeffentlich);
        const id = u.searchParams.get('datei') ?? '';
        if (u.origin !== DateienTests.BASIS || u.pathname !== '/k/datei' || !/^[A-Za-z0-9_-]{22}$/.test(id))
            throw new Error(`oeffentliche Adresse: ${oeffentlich}`);
        return { pfad: `${u.pathname}${u.search}`, id };
    }

    private ctx(userId: string | null): AuthCtx {
        return userId
            ? { user: { id: userId, email: `${userId}@test.invalid`, name: null }, isSuperUser: false, via: 'bearer' }
            : { user: null, isSuperUser: false };
    }

    private async werkzeug(
        name: string,
        args: Record<string, unknown>,
        user: string | null,
        werkzeuge: ToolDef[] = this.haupt.werkzeuge,
        // Die Werkzeug-Antwort ist JSON beliebiger Form; die Faelle greifen gezielt hinein.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ): Promise<{ fehler: boolean; text: string; json: any }> {
        const tool = werkzeuge.find((t) => t.name === name);
        if (!tool) throw new Error(`Werkzeug ${name} fehlt`);
        const out = await tool.handler(args, this.ctx(user), {} as ToolDeps);
        const text = out.content.map((c) => c.text).join('');
        this.ausgaben.push(text);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let json: any = null;
        try {
            json = JSON.parse(text);
        } catch {
            // Fehlertext
        }
        return { fehler: out.isError === true, text, json };
    }

    private medienAbrufe(user: string): number {
        return this.welt.drive(user).calls.filter((c) => /alt=media/.test(c.url)).length;
    }

    /** Wartet (hoechstens 10 s), bis eine Bedingung gilt — fuer Arbeit, die der Dienst im Hintergrund erledigt. */
    private static async warteBis(bedingung: () => Promise<boolean>): Promise<void> {
        for (let i = 0; i < 200; i++) {
            if (await bedingung()) return;
            await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error('Bedingung nach 10 s nicht erfuellt');
    }

    // --- 0. Registry und Routen ---

    private async registryFall(): Promise<void> {
        const reg = this.haupt.registry;
        const e = reg.eintraege.find((x) => x.name === 'dateien')!;
        DateienTests.erwarte(e.paket === '@martinschmieschek/slopdogs-dogs-drive', `Paket: ${e.paket}`);
        DateienTests.erwarte(
            e.werkzeuge.map((w) => w.name).join(',') ===
                'dateien_liste,dateien_ablegen,dateien_hochladen_adresse,dateien_freigeben,dateien_loeschen',
            `Werkzeuge: ${e.werkzeuge.map((w) => w.name).join(',')}`,
        );
        DateienTests.erwarte(e.kurzweg?.praefix === 'f' && e.systemKennel?.id === 'datei' && !!e.ablage, 'Kurzweg/System-Kennel/Ablage');
        DateienTests.erwarte(JSON.stringify(reg.funktionen()) === '{"dateien":true}', `funktionen: ${JSON.stringify(reg.funktionen())}`);
        const pfade = reg.expressPfade().sort().join(' ');
        for (const p of [
            '/api/dateien',
            '/api/dateien/hochladen-adresse',
            '/api/dateien/hochladen/:token',
            '/api/dateien/:id/freigabe',
            '/api/dateien/:id',
            '/f/:id',
        ])
            DateienTests.erwarte(pfade.split(' ').includes(p), `Pfad ${p} fehlt: ${pfade}`);

        // Nur aus der Config: dieselbe Plugin-Form an einer Klasse ohne Paket (Nachbau) registriert nichts.
        const host = this.leererHost();
        const echt = (DriveDateienRetriever as unknown as { plugin: IDogPlugin }).plugin;
        const Nachbau = {
            DriveDateienRetriever: class {
                static plugin = echt;
            },
        }.DriveDateienRetriever;
        const nachbau = PluginRegistry.ausBaseDogs([Nachbau], this.paketVon, host, { warn: () => undefined });
        DateienTests.erwarte(nachbau.namen.length === 0, `Nachbau ohne Paket registriert: ${nachbau.namen.join(',')}`);
        // Ein eigenes Plugin-Objekt mit gleichem Namen an einer Klasse ohne Paket verdeckt das echte nicht.
        const Boese = class {
            static plugin: IDogPlugin = { version: 1, name: 'dateien', erzeuge: () => ({ werkzeuge: [] }) };
        };
        const gemischt = PluginRegistry.finde([Boese, DriveDateienRetriever], this.paketVon, () => undefined);
        DateienTests.erwarte(gemischt.length === 1 && gemischt[0].klasse === DriveDateienRetriever, 'Nachbau verdeckt das echte Plugin');

        // Regeln an Stub-Plugins (Paket per Attrappe): Version, Name, belegte Namen, doppelte Namen.
        const warnungen: string[] = [];
        const mitPaket: PaketVon = () => ({ name: '@test/slopdogs-dogs-x' });
        const klasse = (plugin: unknown) => Object.assign(class {}, { plugin });
        const stub = (name: string, version = 1, instanz: Record<string, unknown> = {}) => ({ version, name, erzeuge: () => instanz });
        const regeln = PluginRegistry.ausBaseDogs(
            [
                klasse(stub('zweier', 2)),
                klasse(stub('X-gross')),
                klasse(stub('kennels')),
                klasse(
                    stub('eins', 1, {
                        werkzeuge: [
                            { name: 'list_kennels', description: 'd', inputSchema: {}, behandle: async () => ({ ok: true, daten: 1 }) },
                        ],
                    }),
                ),
                klasse(stub('eins')),
                klasse(
                    stub('zwei', 1, {
                        kurzweg: { praefix: 'k', idMuster: /^a$/, ziel: () => '/k/x' },
                        routen: [{ methode: 'GET', pfad: '/../x', anmeldung: 'frei', behandle: async () => ({ status: 200, json: null }) }],
                        systemKennel: { id: 'x', name: 'x', beschreibung: 'x', dogIds: ['base:GibtEsNicht'] },
                    }),
                ),
            ],
            mitPaket,
            host,
            { warn: (t) => void warnungen.push(t), baseDogNamen: new Set(this.deps.baseDogsMap.keys()) },
        );
        DateienTests.erwarte(regeln.namen.join(',') === 'eins,zwei', `Regeln: ${regeln.namen.join(',')} | ${warnungen.join(' | ')}`);
        const zwei = regeln.eintraege.find((x) => x.name === 'zwei')!;
        DateienTests.erwarte(!zwei.kurzweg && zwei.routen.length === 0 && !zwei.systemKennel, 'Kurzweg /k/, Pfad mit .., fehlender Dog');
        for (const muster of [/Version 1/, /gehoert dem Server/, /mehrfach/, /festen Pfad/, /Route/, /nicht in der Config/])
            DateienTests.erwarte(
                warnungen.some((w) => muster.test(w)),
                `Warnung ${muster}: ${warnungen.join(' | ')}`,
            );
        // Werkzeug-Namen des Servers gewinnen.
        const server = [{ name: 'list_kennels' } as ToolDef];
        DateienTests.erwarte(pluginWerkzeuge(regeln, server).length === 0, 'Plugin-Werkzeug ueberdeckt ein Server-Werkzeug');
        const ohneKollision = pluginWerkzeuge(this.haupt.registry, [{ name: 'dateien_liste' } as ToolDef]).map((t) => t.name);
        DateienTests.erwarte(
            !ohneKollision.includes('dateien_liste') && ohneKollision.length === 4,
            `Kollision: ${ohneKollision.join(',')}`,
        );
        // Ein werfendes Werkzeug wird ein Fehlertext ohne Stack.
        const wirft = PluginRegistry.ausBaseDogs(
            [
                klasse(
                    stub('wirft', 1, {
                        werkzeuge: [
                            {
                                name: 'wirft_immer',
                                description: 'd',
                                inputSchema: { type: 'object' },
                                behandle: async () => {
                                    throw new Error('geheim-stack');
                                },
                            },
                        ],
                    }),
                ),
            ],
            mitPaket,
            host,
            { warn: () => undefined },
        );
        const w = await this.werkzeug('wirft_immer', {}, this.a, pluginWerkzeuge(wirft, []));
        DateienTests.erwarte(w.fehler && !w.text.includes('geheim-stack') && /plugin_fehler/.test(w.text), `werfendes Werkzeug: ${w.text}`);
        // Texte: Abschnitte fehlender Plugins fallen weg, die vorhandener bleiben.
        const text = 'A\n<!-- dateien -->\nDatei\n<!-- /dateien -->\nB\n<!-- wetter -->\nW\n<!-- /wetter -->\nC';
        DateienTests.erwarte(
            reg.ohneFremdeAbschnitte(text) === 'A\n<!-- dateien -->\nDatei\n<!-- /dateien -->\nB\nC',
            `Abschnitte: ${JSON.stringify(reg.ohneFremdeAbschnitte(text))}`,
        );
        DateienTests.erwarte(PluginRegistry.leer().ohneFremdeAbschnitte(text) === 'A\nB\nC', 'Abschnitte ohne Plugin');
    }

    /** Ein Host ohne Verbindungen (fuer Registry-Pruefungen, die kein Plugin ausfuehren). */
    private leererHost(): ServerPluginHost {
        return new ServerPluginHost({
            google: this.google,
            freigaben: new TestFreigaben(this.prisma, `${DateienTests.PREFIX}leer-`),
            basis: () => DateienTests.BASIS,
            fetch: this.welt.oeffentlichFetch as unknown as typeof fetch,
            now: () => this.jetzt,
        });
    }

    private async routenFall(): Promise<void> {
        // 401 macht der Server (Login-Hinweis mit WWW-Authenticate), bevor das Plugin laeuft.
        const anonym = await this.anfrage('GET', '/api/dateien');
        DateienTests.erwarte(
            anonym.status === 401 && /resource_metadata=/.test(String(anonym.headers['www-authenticate'])),
            `anonym: ${anonym.status} ${JSON.stringify(anonym.headers)}`,
        );
        const liste = await this.anfrage('GET', '/api/dateien', { user: this.a });
        DateienTests.erwarte(
            liste.status === 200 && liste.headers['cache-control'] === 'no-store',
            `Liste: ${liste.status} ${String(liste.headers['cache-control'])}`,
        );
        // Der Roh-Upload hat keinen Same-Origin-Schutz (Einmal-Token, curl aus einem Agenten) — eine fremde Origin bekommt die
        // Antwort des Plugins (404 Token), nicht 403. Ein frueh beantworteter grosser Koerper geht nicht verloren.
        const fremd = await this.anfrage('PUT', '/api/dateien/hochladen/kein-token', {
            roh: DateienTests.bytes(600 * 1024),
            headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', 'content-type': 'application/octet-stream' },
        });
        DateienTests.erwarte(
            fremd.status === 404 && this.json(fremd).error === 'upload_token_ungueltig',
            `Roh-Upload fremd: ${fremd.status} ${fremd.text}`,
        );
        // Plugin-Kopfzeilen kommen an (Retry-After bei 429), gesperrte nicht.
        const unbekannt = await this.anfrage('GET', '/api/dateien/gibt/es/nicht', { user: this.a });
        DateienTests.erwarte(unbekannt.status === 404, `unbekannter Pfad: ${unbekannt.status}`);
    }

    // --- 1. Ohne Verbindung ---

    private async ohneVerbindungFall(): Promise<void> {
        const r = await this.anfrage('GET', '/api/dateien', { user: this.ohne });
        const j = this.json<{ error: string; verbindenPfad?: string }>(r);
        if (r.status !== 409 || j.error !== 'nicht_verbunden' || j.verbindenPfad !== AnmeldungsKatalog.VERBINDEN_PFAD_GOOGLE)
            throw new Error(`ohne Verbindung: ${r.status} ${r.text}`);
        const adr = await this.anfrage('POST', '/api/dateien/hochladen-adresse', { user: this.ohne, json: { name: 'x.txt' } });
        if (adr.status !== 409) throw new Error(`Adresse ohne Verbindung: ${adr.status}`);
        const anonym = await this.anfrage('GET', '/api/dateien');
        if (anonym.status !== 401) throw new Error(`anonym: ${anonym.status}`);
        const fremd = await this.anfrage('POST', '/api/dateien/hochladen-adresse', {
            user: this.a,
            json: { name: 'x.txt' },
            headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
        });
        if (fremd.status !== 403) throw new Error(`fremde Seite: ${fremd.status}`);
        const sandbox = await this.anfrage('GET', '/api/dateien', { user: this.a, headers: { origin: 'null' } });
        if (sandbox.status !== 403) throw new Error(`Origin null (Kennel-Seite): ${sandbox.status}`);
    }

    // --- 2. Upload-Weg ---

    private async uploadFall(): Promise<void> {
        const inhalt = DateienTests.bytes(600 * 1024);
        const adr = await this.anfrage('POST', '/api/dateien/hochladen-adresse', { user: this.a, json: { name: 'Foto ä "1".png' } });
        const a = this.json<{ uploadPfad: string; uploadUrl: string; method: string; maxBytes: number; expiresAt: string }>(adr);
        if (
            adr.status !== 200 ||
            a.method !== 'PUT' ||
            a.maxBytes !== 25 * 1024 * 1024 ||
            !a.uploadUrl.startsWith(`${DateienTests.BASIS}/api/dateien/hochladen/`)
        )
            throw new Error(`Adresse: ${adr.status} ${adr.text}`);
        // Ein JSON-Typ: der JSON-Parser der App darf den Body nicht anfassen.
        const put = await this.anfrage('PUT', a.uploadPfad, {
            teile: DateienTests.teileAus(inhalt),
            headers: { 'content-type': 'application/json' },
        });
        if (put.status !== 200) throw new Error(`PUT (anonym mit Token, Strom): ${put.status} ${put.text}`);
        const datei = this.json<{ datei: { id: string; mimeType: string; groesse: number } }>(put).datei;
        const imDrive = this.welt.drive(this.a).files.get(datei.id);
        if (!imDrive || Buffer.compare(Buffer.from(imDrive.content), inhalt) !== 0) throw new Error('Inhalt in Drive weicht ab');
        if (imDrive.mimeType !== 'application/json' || imDrive.name !== 'Foto ä "1".png')
            throw new Error(`Typ/Name: ${imDrive.mimeType} ${imDrive.name}`);

        const nochmal = await this.anfrage('PUT', a.uploadPfad, { roh: Buffer.from('x'), headers: { 'content-type': 'text/plain' } });
        if (nochmal.status !== 404 || this.json(nochmal).error !== 'upload_token_ungueltig')
            throw new Error(`zweimal: ${nochmal.status} ${nochmal.text}`);

        const fremdAdr = this.json<{ uploadPfad: string }>(
            await this.anfrage('POST', '/api/dateien/hochladen-adresse', { user: this.a, json: { name: 'f.txt' } }),
        );
        const vorher = this.welt.drive(this.a).files.size + this.welt.drive(this.b).files.size;
        const fremd = await this.anfrage('PUT', fremdAdr.uploadPfad, {
            user: this.b,
            roh: Buffer.from('boese'),
            headers: { 'content-type': 'text/plain' },
        });
        if (fremd.status !== 403 || this.json(fremd).error !== 'fremder_nutzer')
            throw new Error(`fremder Nutzer: ${fremd.status} ${fremd.text}`);
        const danach = await this.anfrage('PUT', fremdAdr.uploadPfad, {
            user: this.a,
            roh: Buffer.from('gut'),
            headers: { 'content-type': 'text/plain' },
        });
        if (danach.status !== 404) throw new Error(`nach fremdem Versuch noch gueltig: ${danach.status}`);
        if (this.welt.drive(this.a).files.size + this.welt.drive(this.b).files.size !== vorher)
            throw new Error('fremder Upload hat etwas angelegt');

        const altAdr = this.json<{ uploadPfad: string }>(
            await this.anfrage('POST', '/api/dateien/hochladen-adresse', { user: this.a, json: { name: 'alt.txt' } }),
        );
        this.jetzt += HochladeTokens.GUELTIG_MS + 1;
        try {
            const alt = await this.anfrage('PUT', altAdr.uploadPfad, {
                user: this.a,
                roh: Buffer.from('spaet'),
                headers: { 'content-type': 'text/plain' },
            });
            if (alt.status !== 404) throw new Error(`abgelaufen: ${alt.status}`);
        } finally {
            this.jetzt = Date.now();
        }
        // Alle Upload-Plaetze des Nutzers belegt: 429 mit Retry-After (Kopfzeile des Plugins), das Token bleibt gueltig.
        const vollAdr = this.json<{ uploadPfad: string }>(
            await this.anfrage('POST', '/api/dateien/hochladen-adresse', { user: this.a, json: { name: 'voll.txt' } }),
        );
        const plaetze = [this.dienst.belegePlatz(this.a), this.dienst.belegePlatz(this.a)];
        if (plaetze.some((p) => !p) || this.dienst.belegePlatz(this.a) !== null) throw new Error('Upload-Plaetze je Nutzer');
        try {
            const voll = await this.anfrage('PUT', vollAdr.uploadPfad, {
                roh: Buffer.from('x'),
                headers: { 'content-type': 'text/plain' },
            });
            if (voll.status !== 429 || this.json(voll).error !== 'zu_viele_uploads' || voll.headers['retry-after'] !== '5')
                throw new Error(`alle Plaetze belegt: ${voll.status} ${voll.text} ${String(voll.headers['retry-after'])}`);
            const mcpVoll = await this.werkzeug('dateien_ablegen', { name: 'v.txt', inhaltBase64: 'eA==' }, this.a);
            if (!mcpVoll.fehler || !/^zu_viele_uploads/.test(mcpVoll.text)) throw new Error(`ablegen bei vollen Plaetzen: ${mcpVoll.text}`);
        } finally {
            for (const p of plaetze) p?.();
        }
        const nachVoll = await this.anfrage('PUT', vollAdr.uploadPfad, {
            roh: Buffer.from('x'),
            headers: { 'content-type': 'text/plain' },
        });
        if (nachVoll.status !== 200) throw new Error(`Token nach 429 nicht mehr gueltig: ${nachVoll.status}`);
        // Andere Schreibweise des Pfads (Express unterscheidet sie nicht): der JSON-Parser darf den Body trotzdem nicht lesen.
        const grossAdr = this.json<{ uploadPfad: string }>(
            await this.anfrage('POST', '/api/dateien/hochladen-adresse', { user: this.a, json: { name: 'gross.json' } }),
        );
        const grossPfad = grossAdr.uploadPfad.replace('/api/dateien/hochladen/', '/API/Dateien/Hochladen/');
        const gross = await this.anfrage('PUT', grossPfad, {
            roh: Buffer.from('{"a":1}'),
            headers: { 'content-type': 'application/json' },
        });
        if (gross.status !== 200) throw new Error(`Grossschreibung: ${gross.status} ${gross.text}`);
        const grossId = this.json<{ datei: { id: string } }>(gross).datei.id;
        if (Buffer.from(this.welt.drive(this.a).files.get(grossId)!.content).toString() !== '{"a":1}')
            throw new Error('Grossschreibung: Body geparst statt hochgeladen');
        const falsch = await this.anfrage('PUT', '/api/dateien/hochladen/kein-token', { roh: Buffer.from('x') });
        if (falsch.status !== 404) throw new Error(`erfundenes Token: ${falsch.status}`);

        // Ersetzen ueber den Upload-Weg: gleiche ID, neuer Inhalt.
        const ersetzt = await this.lade(this.a, 'neu.bin', 'application/octet-stream', Buffer.from('ersetzt'), { ersetzeId: datei.id });
        if (ersetzt.id !== datei.id || Buffer.from(this.welt.drive(this.a).files.get(datei.id)!.content).toString() !== 'ersetzt')
            throw new Error('Ersetzen ueber den Upload-Weg');
        const tokens = new HochladeTokens();
        for (let i = 0; i < HochladeTokens.MAX_JE_NUTZER; i++)
            tokens.ausgeben({ userId: 'x', name: 'n', ersetzeId: null, freigeben: false });
        if (tokens.ausgeben({ userId: 'x', name: 'n', ersetzeId: null, freigeben: false }) !== null)
            throw new Error('Token-Deckel je Nutzer');
    }

    // --- 3. 25-MB-Grenze ---

    private async grenzeFall(): Promise<void> {
        const drive = this.welt.drive(this.a);
        const adr = this.json<{ uploadPfad: string }>(
            await this.anfrage('POST', '/api/dateien/hochladen-adresse', { user: this.a, json: { name: 'gross.bin' } }),
        );
        const aufrufe = drive.calls.length;
        const mitLaenge = await this.anfrage('PUT', adr.uploadPfad, {
            user: this.a,
            headers: { 'content-type': 'application/octet-stream', 'content-length': String(25 * 1024 * 1024 + 1) },
            teile: (async function* () {
                yield Buffer.alloc(1024);
            })(),
        });
        if (mitLaenge.status !== 413 || this.json(mitLaenge).error !== 'zu_gross')
            throw new Error(`Content-Length: ${mitLaenge.status} ${mitLaenge.text}`);
        if (drive.calls.length !== aufrufe) throw new Error('Content-Length zu gross: Drive gerufen');

        const adr2 = this.json<{ uploadPfad: string }>(
            await this.anfrage('POST', '/api/dateien/hochladen-adresse', { user: this.a, json: { name: 'gross2.bin' } }),
        );
        const dateienVorher = drive.files.size;
        const strom = await this.anfrage('PUT', adr2.uploadPfad, {
            user: this.a,
            headers: { 'content-type': 'application/octet-stream' },
            teile: DateienTests.teile(25 * 1024 * 1024 + 300 * 1024),
        });
        if (strom.status !== 413) throw new Error(`Strom ueber 25 MB: ${strom.status} ${strom.text.slice(0, 200)}`);
        if (drive.files.size !== dateienVorher) throw new Error('Rest in Drive nach 413');
        if (drive.sessions.size !== 0) throw new Error('resumable Sitzung nicht verworfen');
        if (!drive.calls.some((c) => c.method === 'DELETE' && /upload_id=/.test(c.url))) throw new Error('kein Abbruch der Sitzung');
    }

    // --- 4. Auslieferung /k/datei?datei= ---

    /** Die Kopfzeilen jeder ausgelieferten Datei: nosniff, sandbox, CORS fuer jede Seite, CORP, keine Drive-ID. */
    private static dateiKoepfe(r: Antwort, label: string, driveId: string): void {
        const h = r.headers;
        DateienTests.erwarte(h['x-content-type-options'] === 'nosniff', `${label}: nosniff`);
        DateienTests.erwarte(
            /(^|;\s*)sandbox(\s*;|$)/.test(String(h['content-security-policy'] ?? '')),
            `${label}: CSP ${String(h['content-security-policy'])}`,
        );
        DateienTests.erwarte(h['access-control-allow-origin'] === '*', `${label}: ACAO ${String(h['access-control-allow-origin'])}`);
        DateienTests.erwarte(
            h['cross-origin-resource-policy'] === 'cross-origin',
            `${label}: CORP ${String(h['cross-origin-resource-policy'])}`,
        );
        DateienTests.erwarte(!JSON.stringify(h).includes(driveId), `${label}: Drive-ID in Kopfzeilen`);
    }

    private async ausgabeFall(): Promise<void> {
        const png = DateienTests.bytes(5000, 1);
        const d = await this.lade(this.a, 'bild.png', 'image/png', png, { freigeben: true });
        const { pfad, id } = DateienTests.ziel(d.oeffentlich);
        DateienTests.erwarte(!pfad.includes(d.id), 'Drive-ID in der oeffentlichen Adresse');
        const medienVorher = this.medienAbrufe(this.a);
        const ganz = await this.anfrage('GET', pfad, { headers: { origin: 'null' } });
        if (ganz.status !== 200 || Buffer.compare(ganz.body, png) !== 0) throw new Error(`GET: ${ganz.status} ${ganz.text.slice(0, 120)}`);
        DateienTests.dateiKoepfe(ganz, 'GET', d.id);
        const h = ganz.headers;
        const roh = this.welt.etagVon(d.id)!;
        DateienTests.erwarte(String(h['content-type']) === 'image/png', `Typ ${String(h['content-type'])}`);
        DateienTests.erwarte(
            /^inline; filename="bild\.png"/.test(String(h['content-disposition'])),
            `Disposition ${String(h['content-disposition'])}`,
        );
        DateienTests.erwarte(h['content-length'] === '5000' && h['accept-ranges'] === 'bytes', `Laenge/Ranges ${JSON.stringify(h)}`);
        DateienTests.erwarte(
            typeof h.etag === 'string' && h.etag !== roh && !h.etag.includes(roh.slice(1, -1)),
            `ETag nicht gehasht: ${String(h.etag)} (Google ${roh})`,
        );
        DateienTests.erwarte(this.medienAbrufe(this.a) === medienVorher, 'oeffentliche Datei ueber die Verbindung geladen');
        const kopf = await this.anfrage('HEAD', pfad);
        if (kopf.status !== 200 || kopf.body.byteLength !== 0) throw new Error(`HEAD: ${kopf.status} ${JSON.stringify(kopf.headers)}`);
        const nm = await this.anfrage('GET', pfad, { headers: { 'if-none-match': String(h.etag) } });
        if (nm.status !== 304 || nm.body.byteLength !== 0) throw new Error(`304: ${nm.status}`);
        const teil = await this.anfrage('GET', pfad, { headers: { range: 'bytes=10-19' } });
        if (
            teil.status !== 206 ||
            teil.headers['content-range'] !== 'bytes 10-19/5000' ||
            Buffer.compare(teil.body, png.subarray(10, 20)) !== 0
        )
            throw new Error(`Range: ${teil.status} ${String(teil.headers['content-range'])}`);
        DateienTests.dateiKoepfe(teil, 'Range', d.id);
        const aus = await this.anfrage('GET', pfad, { headers: { range: 'bytes=9000-' } });
        if (aus.status !== 416) throw new Error(`416: ${aus.status}`);
        const vorflug = await this.anfrage('OPTIONS', pfad, { headers: { origin: 'null', 'access-control-request-headers': 'range' } });
        if (
            vorflug.status !== 204 ||
            vorflug.headers['access-control-allow-origin'] !== '*' ||
            !/range/i.test(String(vorflug.headers['access-control-allow-headers']))
        )
            throw new Error(`Preflight: ${vorflug.status} ${JSON.stringify(vorflug.headers)}`);
        DateienTests.erwarte(id.length === 22 && DateiFreigaben.neueId().length === 22, 'oeffentliche ID nicht 22 Zeichen (128 Bit)');
    }

    private async ausgabeOhneTabelleFall(): Promise<void> {
        const inhalt = DateienTests.bytes(4000, 2);
        const d = await this.lade(this.a, 'ohne-etag.png', 'image/png', inhalt, { freigeben: true });
        const { pfad, id } = DateienTests.ziel(d.oeffentlich);
        // Google schickt keinen ETag: der Server erfindet keinen (auch keinen aus der Tabelle).
        this.welt.mitEtag = false;
        try {
            const r = await this.anfrage('GET', pfad);
            if (r.status !== 200 || r.headers.etag !== undefined) throw new Error(`ohne ETag: ${r.status} ${String(r.headers.etag)}`);
        } finally {
            this.welt.mitEtag = true;
        }
        // In Drive ersetzt (andere Laenge): die Laenge kommt aus Googles Antwort, nie aus der Tabelle — und die Tabelle wird
        // nicht nachgefuehrt (ausliefern, nicht verfolgen).
        const zeileVorher = await this.prisma.dateiFreigabe.findUnique({ where: { publicId: id } });
        const kuerzer = DateienTests.bytes(1234, 11);
        this.welt.drive(this.a).files.get(d.id)!.content = new Uint8Array(kuerzer);
        const neu = await this.anfrage('GET', pfad);
        if (neu.status !== 200 || neu.headers['content-length'] !== '1234' || Buffer.compare(neu.body, kuerzer) !== 0)
            throw new Error(`nach Ersetzen in Drive: ${neu.status} ${String(neu.headers['content-length'])} ${neu.body.byteLength}`);
        const zeileNachher = await this.prisma.dateiFreigabe.findUnique({ where: { publicId: id } });
        DateienTests.erwarte(zeileVorher?.size === 4000 && zeileNachher?.size === 4000, `Zeile nachgefuehrt: ${zeileNachher?.size}`);
        // Unbekannte ID 404, kaputte ID 400, beides ohne Abruf bei Google.
        const vorher = this.welt.oeffentlichAufrufe.length;
        const unbekannt = await this.anfrage('GET', '/k/datei?datei=AAAAAAAAAAAAAAAAAAAAAA');
        const kaputt = await this.anfrage('GET', '/k/datei?datei=..%2Fapi');
        const keins = await this.anfrage('GET', '/k/datei');
        if (unbekannt.status !== 404 || kaputt.status !== 400 || keins.status !== 400)
            throw new Error(`unbekannt/kaputt/keins: ${unbekannt.status} ${kaputt.status} ${keins.status}`);
        DateienTests.erwarte(this.welt.oeffentlichAufrufe.length === vorher, 'unbekannte ID bei Google abgefragt');
    }

    // --- 5. Typklassen ---

    private async typFall(): Promise<void> {
        const faelle: Array<[string, string, string, boolean]> = [
            // name, hochgeladener Typ, Inhalt, Download?
            ['seite.html', 'text/html', '<script>alert(document.cookie)</script>', true],
            ['bild.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>', true],
            ['code.js', 'text/javascript', 'alert(1)', true],
            ['raetsel.xyz', 'application/x-unbekannt', 'x', true],
            ['bild2.png', 'image/png', 'PNG', false],
        ];
        for (const [name, typ, inhalt, download] of faelle) {
            const d = await this.lade(this.a, name, typ, Buffer.from(inhalt), { freigeben: true });
            const r = await this.anfrage('GET', DateienTests.ziel(d.oeffentlich).pfad);
            const ct = String(r.headers['content-type']);
            const disp = String(r.headers['content-disposition']);
            if (r.status !== 200) throw new Error(`${name}: ${r.status} ${r.text.slice(0, 100)}`);
            if (download && (/html|svg|javascript/i.test(ct) || !/^attachment;/.test(disp))) throw new Error(`${name}: ${ct} | ${disp}`);
            if (!download && (ct !== 'image/png' || !/^inline;/.test(disp))) throw new Error(`${name}: ${ct} | ${disp}`);
            DateienTests.dateiKoepfe(r, name, d.id);
        }
    }

    // --- 6. Drive-Links ---

    private async linkFall(): Promise<void> {
        const inhalt = DateienTests.bytes(3000, 13);
        const d = await this.lade(this.a, 'link.png', 'image/png', inhalt, { freigeben: true });
        const formen = [
            `https://drive.google.com/file/d/${d.id}/view?usp=sharing`,
            `https://drive.google.com/open?id=${d.id}`,
            `https://drive.google.com/uc?id=${d.id}&export=download`,
            `https://drive.usercontent.google.com/download?id=${d.id}&export=download`,
        ];
        for (const link of formen) {
            const medien = this.medienAbrufe(this.a);
            const r = await this.anfrage('GET', `/k/datei?link=${encodeURIComponent(link)}`);
            if (r.status !== 200 || Buffer.compare(r.body, inhalt) !== 0)
                throw new Error(`${link.slice(0, 40)}…: ${r.status} ${r.text.slice(0, 120)}`);
            DateienTests.dateiKoepfe(r, 'link', d.id);
            // B2 (dogs-drive 0.3.0, kopfAusQuelle): der Lauf kennt Name und Typ nicht — sie kommen aus Googles Antwort.
            DateienTests.erwarte(
                r.headers['content-type'] === 'image/png' && /^inline; filename="link\.png"/.test(String(r.headers['content-disposition'])),
                `Link Typ/Name aus der Antwort: ${String(r.headers['content-type'])} ${String(r.headers['content-disposition'])}`,
            );
            DateienTests.erwarte(this.medienAbrufe(this.a) === medien, 'Link ueber die Verbindung geladen');
            const teil = await this.anfrage('GET', `/k/datei?link=${encodeURIComponent(link)}`, { headers: { range: 'bytes=0-9' } });
            DateienTests.erwarte(
                teil.status === 206 && Buffer.compare(teil.body, inhalt.subarray(0, 10)) === 0,
                `Link Range: ${teil.status}`,
            );
        }
        for (const link of [`https://drive.google.com/drive/folders/${d.id}`, `https://docs.google.com/document/d/${d.id}/edit`]) {
            const r = await this.anfrage('GET', `/k/datei?link=${encodeURIComponent(link)}`);
            if (r.status !== 400 || r.text.includes(d.id)) throw new Error(`Ordner/Docs: ${r.status} ${r.text.slice(0, 120)}`);
        }
        const beide = await this.anfrage('GET', `/k/datei?link=${encodeURIComponent(formen[0])}&datei=AAAAAAAAAAAAAAAAAAAAAA`);
        DateienTests.erwarte(beide.status === 400, `datei und link: ${beide.status}`);
        // Gegenprobe: eine NICHT oeffentliche Datei von A, als A (verbunden) in A's eigenem Kennel — dort bekaeme der Dog
        // die Verbindung. Der Link-Weg nutzt sie trotzdem nie: keine Auslieferung, kein Drive-Aufruf mit Token.
        const privat = await this.lade(this.a, 'privat-link.png', 'image/png', DateienTests.bytes(500, 14));
        const driveAufrufe = this.welt.drive(this.a).calls.length;
        const r = await this.anfrage(
            'GET',
            `/k/${DateienTests.EIGEN}?link=${encodeURIComponent(`https://drive.google.com/file/d/${privat.id}/view`)}`,
            {
                user: this.a,
            },
        );
        if (r.status === 200 || r.status < 400 || r.text.includes(privat.id))
            throw new Error(`privater Link als Besitzer: ${r.status} ${r.text.slice(0, 120)}`);
        DateienTests.erwarte(this.welt.drive(this.a).calls.length === driveAufrufe, 'Link-Weg hat die Verbindung benutzt');
        // Beleg, dass die Gegenprobe nicht an einer fehlenden Verbindung scheitert: A ist verbunden.
        DateienTests.erwarte(!!(await this.google.status(this.a)), 'Gegenprobe: A ist nicht verbunden');
    }

    // --- 7. HTML statt Datei ---

    private async htmlStattDateiFall(): Promise<void> {
        const inhalt = DateienTests.bytes(2000, 8);
        const d = await this.lade(this.a, 'quota.png', 'image/png', inhalt, { freigeben: true });
        const { pfad } = DateienTests.ziel(d.oeffentlich);
        const quota = '<html><title>Google Drive - Quota exceeded</title><script>alert(1)</script></html>';
        const seiten: Array<[string, () => Response]> = [
            ['Quota-Seite (200 HTML)', () => new Response(quota, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })],
            [
                'HTML mit attachment und passender Laenge',
                () =>
                    new Response(quota.padEnd(2000, ' '), {
                        status: 200,
                        headers: { 'content-type': 'text/html', 'content-disposition': 'attachment', 'content-length': '2000' },
                    }),
            ],
            ['Anmelde-Umleitung', () => new Response(null, { status: 302, headers: { location: 'https://accounts.google.com/x' } })],
        ];
        try {
            for (const [name, seite] of seiten) {
                this.welt.oeffentlichStoerung = (id) => (id === d.id ? seite() : null);
                const medien = this.medienAbrufe(this.a);
                // Eine Umleitung (Anmeldung) heisst fuer dogs-drive "nicht oeffentlich" (404); HTML mit 200 ist "keine Datei" (503/502).
                const umleitung = name === 'Anmelde-Umleitung';
                const r = await this.anfrage('GET', pfad);
                if (
                    r.status !== (umleitung ? 404 : 503) ||
                    /Quota|<html|<script|accounts.google/i.test(r.text + String(r.headers.location ?? '')) ||
                    /html/i.test(String(r.headers['content-type']))
                )
                    throw new Error(`datei, ${name}: ${r.status} ${String(r.headers['content-type'])} ${r.text.slice(0, 80)}`);
                DateienTests.erwarte(this.medienAbrufe(this.a) === medien, `${name}: Rueckfall auf die Verbindung`);
                const link = await this.anfrage(
                    'GET',
                    `/k/datei?link=${encodeURIComponent(`https://drive.google.com/file/d/${d.id}/view`)}`,
                );
                // Die eigene Meldung darf "quota notice" sagen; die Seite selbst (Titel, Markup) kommt nie durch.
                if (
                    link.status !== (umleitung ? 404 : 502) ||
                    /Quota exceeded|<html|<script|accounts.google/i.test(link.text + String(link.headers.location ?? ''))
                )
                    throw new Error(`link, ${name}: ${link.status} ${link.text.slice(0, 80)}`);
            }
        } finally {
            this.welt.oeffentlichStoerung = null;
        }
    }

    // --- 8. Altbestand und start() ---

    private async altbestandFall(kennels: TestKennels): Promise<void> {
        void kennels;
        const drive = this.welt.drive(this.a);
        const inhalt = DateienTests.bytes(800, 4);
        const d = await this.lade(this.a, 'altbestand.png', 'image/png', inhalt, { freigeben: true });
        const { pfad, id } = DateienTests.ziel(d.oeffentlich);
        // Altbestand wie vor 0.2.0: Zeile ohne Vermerk, in Drive nicht freigegeben.
        await this.prisma.dateiFreigabe.update({ where: { publicId: id }, data: { driveOeffentlich: false } });
        drive.permissions.delete(d.id);
        const oeffentlichVorher = this.welt.oeffentlichAufrufe.length;
        const anonym = await this.anfrage('GET', pfad);
        const fremd = await this.anfrage('GET', pfad, { user: this.b });
        // Im System-Kennel (ohne Besitzer) bekommt auch der Besitzer der Datei keine Verbindung (DogRunPolicy).
        const besitzerSys = await this.anfrage('GET', pfad, { user: this.a });
        for (const [label, r] of [
            ['anonym', anonym],
            ['fremd', fremd],
            ['Besitzer im System-Kennel', besitzerSys],
        ] as const)
            if (r.status !== 503) throw new Error(`Altbestand ${label}: ${r.status} ${r.text.slice(0, 120)}`);
        const fremdEigen = await this.anfrage('GET', `/k/${DateienTests.EIGEN}?datei=${id}`, { user: this.b });
        if (fremdEigen.status !== 503) throw new Error(`Altbestand fremd in A's Kennel: ${fremdEigen.status}`);
        DateienTests.erwarte(this.welt.oeffentlichAufrufe.length === oeffentlichVorher, 'Altbestand oeffentlich versucht');
        const medien = this.medienAbrufe(this.a);
        const besitzer = await this.anfrage('GET', `/k/${DateienTests.EIGEN}?datei=${id}`, { user: this.a });
        if (besitzer.status !== 200 || Buffer.compare(besitzer.body, inhalt) !== 0)
            throw new Error(`Altbestand Besitzer im eigenen Kennel: ${besitzer.status} ${besitzer.text.slice(0, 120)}`);
        DateienTests.erwarte(this.medienAbrufe(this.a) === medien + 1, 'Altbestand des Besitzers nicht ueber seine Verbindung');
        DateienTests.erwarte(
            besitzer.headers['cache-control'] === DateiAuslieferung.CACHE_CONTROL_PRIVAT,
            `persoenlicher Lauf geteilt cachebar: ${String(besitzer.headers['cache-control'])}`,
        );

        // start() des Plugins (wie nach listen, nicht abgewartet): heilt den Altbestand — danach oeffentlich ohne Verbindung.
        this.haupt.registry.starte();
        await DateienTests.warteBis(
            async () => !!(await this.prisma.dateiFreigabe.findUnique({ where: { publicId: id } }))?.driveOeffentlich,
        );
        const p = drive.permissions.get(d.id)?.[0];
        if (p?.type !== 'anyone' || p.role !== 'reader' || p.allowFileDiscovery !== false)
            throw new Error(`nicht geheilt: ${JSON.stringify(p)}`);
        const danach = await this.anfrage('GET', pfad);
        if (danach.status !== 200 || Buffer.compare(danach.body, inhalt) !== 0) throw new Error(`nach Heilung: ${danach.status}`);
        DateienTests.erwarte(this.medienAbrufe(this.a) === medien + 1, 'nach Heilung weiter ueber die Verbindung');
    }

    // --- 9. Kurzweg /f/ ---

    private async kurzwegFall(): Promise<void> {
        const inhalt = DateienTests.bytes(700, 15);
        const d = await this.lade(this.a, 'kurz.png', 'image/png', inhalt, { freigeben: true });
        const { pfad, id } = DateienTests.ziel(d.oeffentlich);
        const r = await this.anfrage('GET', `/f/${id}`, { headers: { origin: 'https://fremd.example' } });
        if (r.status !== 308 || r.headers.location !== pfad) throw new Error(`308: ${r.status} ${String(r.headers.location)}`);
        DateienTests.erwarte(
            r.headers['access-control-allow-origin'] === '*',
            `308 ACAO ${String(r.headers['access-control-allow-origin'])}`,
        );
        DateienTests.erwarte(
            r.headers['cross-origin-resource-policy'] === 'cross-origin',
            `308 CORP ${String(r.headers['cross-origin-resource-policy'])}`,
        );
        DateienTests.erwarte(
            /max-age=\d{1,4}\b/.test(String(r.headers['cache-control'])),
            `308 Cache-Control ${String(r.headers['cache-control'])}`,
        );
        const kopf = await this.anfrage('HEAD', `/f/${id}`);
        DateienTests.erwarte(kopf.status === 308 && kopf.headers.location === pfad, `HEAD: ${kopf.status}`);
        // fetch (mode cors) und <img src> folgen nur, wenn auch das Ziel CORS/CORP erlaubt.
        const ziel = await this.anfrage('GET', String(r.headers.location), { headers: { origin: 'https://fremd.example' } });
        if (ziel.status !== 200 || Buffer.compare(ziel.body, inhalt) !== 0) throw new Error(`Ziel: ${ziel.status}`);
        DateienTests.dateiKoepfe(ziel, 'Ziel der 308', d.id);
        // Preflight auf den Kurzweg.
        const vorflug = await this.anfrage('OPTIONS', `/f/${id}`, {
            headers: { origin: 'null', 'access-control-request-headers': 'range' },
        });
        DateienTests.erwarte(
            vorflug.status === 204 && vorflug.headers['access-control-allow-origin'] === '*',
            `Preflight: ${vorflug.status}`,
        );
        // 404: ID passt nicht zum Muster (ganz), Pfad-Tricks.
        for (const kaputt of ['/f/abc', `/f/${id}x`, '/f/..%2Fapi', `/f/${id.slice(0, 21)}%2F`]) {
            const k = await this.anfrage('GET', kaputt);
            if (k.status !== 404 || k.headers.location) throw new Error(`${kaputt}: ${k.status} ${String(k.headers.location)}`);
        }
        // Ohne System-Kennel und mit einem Kennel gleicher ID, der jemandem gehoert: 404.
        for (const [label, kopfLeser] of [
            ['kein Kennel', async () => null],
            ['Kennel mit Besitzer', async () => ({ id: 'datei', lineageId: 'datei', ownerId: this.b })],
        ] as const) {
            const routen = new PluginRouteHandler(
                this.haupt.registry,
                new SameOriginGuard(() => undefined),
                new SystemKennels(this.deps.kennelsStore, kopfLeser),
            );
            const app = express();
            routen.registerRoutes(app);
            const s = await MiniHttp.start(app);
            try {
                const x = await s.request('GET', `/f/${id}`);
                if (x.status !== 404 || x.headers.location) throw new Error(`${label}: ${x.status}`);
            } finally {
                await s.close();
            }
        }
    }

    // --- 10. System-Kennel ---

    private async systemKennelFall(kennels: TestKennels): Promise<void> {
        const namen = new Set(this.deps.baseDogsMap.keys());
        const dogIds = ['base:DriveDateiAusgabeRetriever'];
        const neu = { id: DateienTests.SYS_NEU, name: 'Sys', beschreibung: 'Test', dogIds };
        kennels.track(DateienTests.SYS_NEU);
        const stoerungen: string[] = [];
        const sys = new SystemKennels(
            this.deps.kennelsStore,
            async (id) => {
                const r = await this.deps.kennelsController.getById(id);
                return r.ok ? (r.data as { id: string; lineageId?: string; ownerId?: unknown } | null) : null;
            },
            { stoerung: (t) => void stoerungen.push(t) },
        );
        DateienTests.erwarte((await sys.istSystemKennel(DateienTests.SYS_NEU)) === false, 'vor dem Anlegen schon System-Kennel');
        const angelegt = await sys.sorge(neu, namen);
        DateienTests.erwarte(angelegt === 'angelegt', `anlegen: ${angelegt}`);
        DateienTests.erwarte((await sys.sorge(neu, namen)) === 'vorhanden', 'zweites Anlegen');
        DateienTests.erwarte(await sys.istSystemKennel(DateienTests.SYS_NEU), 'angelegt, aber kein System-Kennel');
        const k = await this.deps.kennelsController.getById(DateienTests.SYS_NEU);
        DateienTests.erwarte(
            k.ok && !(k.data as { ownerId?: unknown }).ownerId,
            `Besitzer: ${JSON.stringify((k.data as { ownerId?: unknown })?.ownerId)}`,
        );
        // Mit Besitzer: unangetastet.
        await kennels.kennel({ id: DateienTests.SYS_FREMD, dogIds: ['base:QueryRetriever'], visibility: 'public', ownerId: this.b });
        const fremd = await sys.sorge({ ...neu, id: DateienTests.SYS_FREMD }, namen);
        DateienTests.erwarte(fremd === 'fremd', `fremder Besitzer: ${fremd}`);
        // M2: laut gemeldet (mit Handlungsanweisung) und fuer /api/health gemerkt; funktionen bleibt true.
        DateienTests.erwarte(
            stoerungen.some((t) => t.includes(DateienTests.SYS_FREMD) && t.includes('Maintainer')) &&
                sys.fremde.includes(DateienTests.SYS_FREMD) &&
                !sys.fremde.includes(DateienTests.SYS_NEU),
            `Stoerung: ${JSON.stringify(sys.fremde)} ${stoerungen.join(' | ')}`,
        );
        const gesundheit = (fremde: () => string[]): Record<string, unknown> => {
            let rumpf: Record<string, unknown> = {};
            const res = {
                setHeader: () => res,
                status: () => res,
                json: (b: Record<string, unknown>) => {
                    rumpf = b;
                    return res;
                },
            };
            new HealthRouteHandler(
                new ServerVersion(process.cwd()),
                'dev',
                () => 1,
                { dateien: true },
                () => ({
                    systemKennelFremd: fremde(),
                }),
            ).handleHealth({} as never, res as never);
            return rumpf;
        };
        const mit = gesundheit(() => sys.fremde);
        DateienTests.erwarte(
            (mit.funktionen as { dateien?: boolean })?.dateien === true &&
                ((mit.stoerungen as { systemKennelFremd?: string[] })?.systemKennelFremd ?? []).includes(DateienTests.SYS_FREMD),
            `health mit Stoerung: ${JSON.stringify(mit)}`,
        );
        const ohne = gesundheit(() => []);
        DateienTests.erwarte(!('stoerungen' in ohne), `health ohne Stoerung: ${JSON.stringify(ohne)}`);
        const nachher = await this.deps.kennelsController.getById(DateienTests.SYS_FREMD);
        DateienTests.erwarte(
            nachher.ok &&
                (nachher.data as { ownerId?: unknown }).ownerId === this.b &&
                (nachher.data as { dogIds?: string[] }).dogIds?.[0] === 'base:QueryRetriever',
            'fremder Kennel veraendert',
        );
        DateienTests.erwarte(!(await sys.istSystemKennel(DateienTests.SYS_FREMD)), 'fremder Kennel als System-Kennel');
        // Fehlt ein Base-Dog: nicht angelegt.
        const fehlt = await sys.sorge({ ...neu, id: 'startup-dat-sysfehlt', dogIds: ['base:GibtEsNicht'] }, namen);
        DateienTests.erwarte(fehlt === 'fehlende_dogs', `fehlende Dogs: ${fehlt}`);
        DateienTests.erwarte(!(await this.deps.kennelsController.getById('startup-dat-sysfehlt')).ok, 'Kennel trotz fehlender Dogs');
        // Der echte System-Kennel `datei` gehoert niemandem.
        DateienTests.erwarte(await this.systemKennels.istSystemKennel('datei'), 'datei ist kein System-Kennel');
    }

    // --- 11. Freigaben im Lauf ---

    private async freigabenAnbieterFall(): Promise<void> {
        const d = await this.lade(this.a, 'anbieter.png', 'image/png', DateienTests.bytes(64), { freigeben: true });
        const { id } = DateienTests.ziel(d.oeffentlich);
        const erweiterung = PluginFreigabenAnbieter.erweiterung(this.haupt.registry, this.paketVon);
        if (!erweiterung) throw new Error('keine Andockstelle trotz Plugin');
        const ende = new AbortController();
        const anbieter = erweiterung({ nutzerId: null, laufEnde: ende.signal });
        if (!anbieter) throw new Error('kein Anbieter');
        const echt = await anbieter.freigabe({ publicId: id, dog: 'base:DriveDateiAusgabeRetriever', klasse: DriveDateiAusgabeRetriever });
        if (
            !echt ||
            echt.besitzerId !== this.a ||
            echt.driveFileId !== d.id ||
            echt.name !== 'anbieter.png' ||
            echt.mimeType !== 'image/png' ||
            echt.groesse !== 64 ||
            echt.oeffentlich !== true ||
            echt.publicId !== id
        )
            throw new Error(`LaufFreigabe: ${JSON.stringify(echt)}`);
        // Gegenprobe: eine Klasse ohne Paket (Nachbau gleichen Namens) und eine Klasse aus einem fremden Paket → null.
        const Nachbau = { DriveDateiAusgabeRetriever: class extends DriveDateiAusgabeRetriever {} }.DriveDateiAusgabeRetriever;
        const fremdeKlasse = [...this.deps.baseDogsMap.values()].find((k) => {
            const p = this.paketVon(k)?.name;
            return !!p && p !== '@martinschmieschek/slopdogs-dogs-drive';
        });
        if (!fremdeKlasse) throw new Error('kein Base-Dog aus einem anderen Paket fuer die Gegenprobe');
        for (const [label, klasse] of [
            ['Nachbau', Nachbau],
            ['fremdes Paket', fremdeKlasse],
            ['Instanz ohne Klasse', {}],
        ] as const) {
            const x = await anbieter.freigabe({ publicId: id, dog: 'x', klasse });
            if (x !== null) throw new Error(`${label} bekam die Freigabe`);
        }
        // Nach dem Lauf antwortet der Anbieter nicht mehr.
        ende.abort();
        DateienTests.erwarte(
            (await anbieter.freigabe({ publicId: id, dog: 'x', klasse: DriveDateiAusgabeRetriever })) === null,
            'nach Laufende',
        );
        // Ohne Plugin keine Andockstelle.
        DateienTests.erwarte(
            PluginFreigabenAnbieter.erweiterung(PluginRegistry.leer(), this.paketVon) === undefined,
            'Andockstelle ohne Plugin',
        );
    }

    // --- 12. Lauf-Platz (7a) ---

    private async platzFall(): Promise<void> {
        const gross = DateienTests.bytes(6 * 1024 * 1024, 16);
        const d = await this.lade(this.a, 'platz.bin', 'application/octet-stream', gross, { freigeben: true });
        const { pfad } = DateienTests.ziel(d.oeffentlich);
        // Ein Platz je Topf, keine Schlange, je Quelle hoechstens ein Lauf gleichzeitig und drei Laeufe im Stoss.
        // /k/datei ist ein Datei-Lauf (B2): eigener Topf `datei` (6.) und eigene Sperre je Quelle (5.), beide ebenso eng.
        const gates = new RunGates(
            new RunAdmission({ name: 'heavy', maxConcurrent: 1, queueTimeoutMs: 1_000, queueMax: 0 }),
            new RunAdmission({ name: 'public', maxConcurrent: 1, queueTimeoutMs: 1_000, queueMax: 0 }),
            new SourceRunGate({ maxInflight: 1, perMinute: 1, burst: 3 }),
            new SourceRunGate({ maxInflight: 100, perMinute: 600, burst: 100 }),
            new SourceRunGate({ maxInflight: 1, perMinute: 1, burst: 3 }),
            new RunAdmission({ name: 'datei', maxConcurrent: 1, queueTimeoutMs: 1_000, queueMax: 0 }),
        );
        const p = await this.prozess({ runGates: gates });
        const stroemeVorher = DateiAuslieferung.laufendeStroeme;
        // Der erste Abruf bekommt von "Google" einen Strom, der nach dem ersten Stueck haengt: so laeuft der Download
        // sicher noch, wenn die naechsten kommen (Socket-Puffer koennten eine ganze Datei schlucken). Die anderen normal.
        let loesen: () => void = () => undefined;
        const haengt = new Promise<void>((r) => (loesen = r));
        let erster = true;
        this.welt.oeffentlichStoerung = (id) => {
            if (id !== d.id || !erster) return null;
            erster = false;
            const strom = new ReadableStream<Uint8Array>({
                start: (c) => c.enqueue(gross.subarray(0, 64 * 1024)),
                pull: (c) =>
                    haengt.then(() => {
                        try {
                            c.close();
                        } catch {
                            // schon abgebrochen
                        }
                    }),
            });
            return new Response(strom, {
                status: 200,
                headers: {
                    'content-type': 'application/octet-stream',
                    'content-disposition': 'attachment; filename="platz.bin"',
                    'content-length': String(gross.length),
                },
            });
        };
        // 1. Abruf: Kopfzeilen lesen, dann nicht weiterlesen — der Download haengt am langsamen Leser.
        const erste = await new Promise<{ req: http.ClientRequest; res: http.IncomingMessage }>((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port: p.port, method: 'GET', path: pfad, agent: false }, (res) => {
                res.pause();
                resolve({ req, res });
            });
            req.on('error', reject);
            req.end();
        });
        try {
            if (erste.res.statusCode !== 200) throw new Error(`erster Abruf: ${erste.res.statusCode}`);
            await new Promise((r) => setTimeout(r, 100));
            DateienTests.erwarte(DateiAuslieferung.laufendeStroeme > stroemeVorher, 'erster Download nicht mehr im Gang — Test waere leer');
            // 2. und 3. Abruf: der Platz und die Gleichzeitigkeit der Quelle sind frei, obwohl der erste noch stroemt.
            for (const n of [2, 3]) {
                const r = await this.anfrage('GET', pfad, { port: p.port, headers: { range: 'bytes=0-99' } });
                if (r.status !== 206) throw new Error(`Abruf ${n} waehrend eines Downloads: ${r.status} ${r.text.slice(0, 120)}`);
            }
            // 4. Abruf: das Kontingent (drei im Stoss) zaehlt weiter je Aufruf — 429, obwohl ein Platz frei ist.
            const vierter = await this.anfrage('GET', pfad, { port: p.port, headers: { range: 'bytes=0-99' } });
            if (vierter.status !== 429) throw new Error(`Kontingent: 4. Abruf ${vierter.status}`);
        } finally {
            this.welt.oeffentlichStoerung = null;
            loesen();
            erste.res.destroy();
            erste.req.destroy();
            await p.close();
        }
    }

    // --- 13. Entzug, Loeschen, verschwunden ---

    private async entzugFall(): Promise<void> {
        const drive = this.welt.drive(this.a);
        const d = await this.lade(this.a, 'weg.png', 'image/png', DateienTests.bytes(100), { freigeben: true });
        const { pfad } = DateienTests.ziel(d.oeffentlich);
        if ((await this.anfrage('GET', pfad)).status !== 200) throw new Error('vor dem Entzug nicht erreichbar');
        if (drive.files.get(d.id)!.appProperties.slopdogsOeffentlich !== d.oeffentlich) throw new Error('Anzeige in Drive fehlt');
        if (!drive.istOeffentlich(d.id)) throw new Error('Freigeben setzt keine Drive-Freigabe');
        const ent = await this.anfrage('DELETE', `/api/dateien/${d.id}/freigabe`, { user: this.a });
        if (ent.status !== 200 || this.json(ent).entzogen !== true) throw new Error(`Entziehen: ${ent.status} ${ent.text}`);
        if (drive.istOeffentlich(d.id)) throw new Error('Entziehen laesst die Drive-Berechtigung stehen');
        if ((await this.anfrage('GET', pfad)).status !== 404) throw new Error('nach Entzug nicht 404');
        if (drive.files.get(d.id)!.appProperties.slopdogsOeffentlich !== undefined) throw new Error('Anzeige in Drive nach Entzug');
        const nochmal = this.json<{ oeffentlich: string }>(await this.anfrage('POST', `/api/dateien/${d.id}/freigabe`, { user: this.a }));
        if (nochmal.oeffentlich === d.oeffentlich) throw new Error('neue Freigabe nutzt die alte oeffentliche ID');

        const l = await this.lade(this.a, 'loesch.png', 'image/png', DateienTests.bytes(100), { freigeben: true });
        const lPfad = DateienTests.ziel(l.oeffentlich).pfad;
        const del = await this.anfrage('DELETE', `/api/dateien/${l.id}`, { user: this.a });
        if (del.status !== 200) throw new Error(`Loeschen: ${del.status} ${del.text}`);
        if (!drive.files.get(l.id)!.trashed) throw new Error('nicht im Papierkorb');
        if (drive.istOeffentlich(l.id)) throw new Error('Loeschen laesst die Drive-Berechtigung stehen');
        if ((await this.anfrage('GET', lPfad)).status !== 404) throw new Error('nach Loeschen nicht 404');
        const liste = this.json<{ dateien: { id: string }[] }>(await this.anfrage('GET', '/api/dateien', { user: this.a }));
        if (liste.dateien.some((x) => x.id === l.id)) throw new Error('geloeschte Datei in der Liste');

        // Ausliefern, nicht verfolgen: in Drive von Hand in den Papierkorb → Google liefert weiter (bis zu 30 Tage); ganz weg
        // → nicht ausgeliefert. Die Zeile bleibt in beiden Faellen (Wahrheit ist die Tabelle).
        const v = await this.lade(this.a, 'verschwunden.png', 'image/png', DateienTests.bytes(100), { freigeben: true });
        const { pfad: vPfad, id: vId } = DateienTests.ziel(v.oeffentlich);
        drive.files.get(v.id)!.trashed = true;
        const papierkorb = await this.anfrage('GET', vPfad);
        if (papierkorb.status !== 200) throw new Error(`Papierkorb in Drive: ${papierkorb.status}`);
        drive.files.delete(v.id);
        const r = await this.anfrage('GET', vPfad);
        if (r.status !== 404) throw new Error(`verschwunden: ${r.status} ${r.text.slice(0, 80)}`);
        if (!(await this.prisma.dateiFreigabe.findUnique({ where: { publicId: vId } })))
            throw new Error('Zeile der verschwundenen Datei geloescht');
    }

    // --- 14. Abgelaufen ---

    private async abgelaufenFall(): Promise<void> {
        const c = `${DateienTests.PREFIX}c`;
        await this.verbinde(c);
        const d = await this.lade(c, 'c.png', 'image/png', DateienTests.bytes(100), { freigeben: true });
        const { pfad } = DateienTests.ziel(d.oeffentlich);
        this.welt.abgelaufen.add(c);
        // Ein neuer Prozess kennt den Access-Token nicht.
        const p = await this.prozess();
        try {
            const ok = await this.anfrage('GET', pfad, { port: p.port });
            if (ok.status !== 200) throw new Error(`abgelaufen, aber oeffentlich: ${ok.status}`);
            const liste = await this.werkzeug('dateien_liste', {}, c, p.werkzeuge);
            if (
                !liste.fehler ||
                !/^verbindung_ungueltig: /.test(liste.text) ||
                !liste.text.includes(AnmeldungsKatalog.VERBINDEN_PFAD_GOOGLE)
            )
                throw new Error(`MCP abgelaufen: ${liste.text}`);
            const zeile = await this.prisma.userVerbindung.findUnique({ where: { userId_anbieter: { userId: c, anbieter: 'google' } } });
            if (!zeile?.ungueltigSeit) throw new Error('ungueltigSeit nicht gesetzt');
            const katalog = AnmeldungsKatalog.ausBaseDogs([new DriveDateienRetriever()], () => null);
            const auskunft = await katalog.auskunftFuer(c, {
                keyStore: new KeyStoreService(this.prisma, this.keyring),
                keyOwner: c,
                google: p.google,
            });
            if (auskunft.google.verbindung?.ungueltig !== true || auskunft.anforderungen[0].erfuellt !== false)
                throw new Error(`Katalog: ${JSON.stringify(auskunft.google)}`);
            const keys = getKeyTools().find((t) => t.name === 'list_keys')!;
            const lk = await keys.handler({}, this.ctx(c), {
                keyStore: new KeyStoreService(this.prisma, this.keyring),
                anmeldungen: { katalog, google: p.google },
            } as unknown as ToolDeps);
            const lkJson = JSON.parse(lk.content[0].text) as {
                verbindungen: { google: { status: string; hinweis: string; verbindenUrl: string } };
            };
            this.ausgaben.push(lk.content[0].text);
            if (lkJson.verbindungen.google.status !== 'verbindung_ungueltig' || !/reconnect/i.test(lkJson.verbindungen.google.hinweis))
                throw new Error(`list_keys: ${JSON.stringify(lkJson.verbindungen.google)}`);
        } finally {
            await p.close();
        }
        // Neu verbinden hebt die Marke auf.
        this.welt.abgelaufen.delete(c);
        await this.verbinde(c);
        const wieder = await this.store.finde(c, 'google');
        if (wieder?.ungueltigSeit !== null) throw new Error('Neu-Verbinden laesst ungueltigSeit stehen');
        // Verbindung ganz weg (getrennt): oeffentlich weiter 200.
        await this.store.loesche(c, 'google');
        const p2 = await this.prozess();
        try {
            const oeffentlich = await this.anfrage('GET', pfad, { port: p2.port });
            if (oeffentlich.status !== 200) throw new Error(`getrennt, oeffentlich: ${oeffentlich.status}`);
        } finally {
            await p2.close();
        }
    }

    // --- 15. Isolation ---

    private async isolationFall(): Promise<void> {
        const d = await this.lade(this.a, 'privat-a.txt', 'text/plain', Buffer.from('nur A'), { freigeben: true });
        const zeileVorher = await this.prisma.dateiFreigabe.findFirst({ where: { ownerId: this.a, driveFileId: d.id } });
        const listeB = this.json<{ dateien: { id: string }[] }>(await this.anfrage('GET', '/api/dateien', { user: this.b }));
        if (listeB.dateien.some((x) => x.id === d.id)) throw new Error('B sieht A');
        const versuche: Array<[string, string, string, number]> = [
            ['freigeben', 'POST', `/api/dateien/${d.id}/freigabe`, 404],
            ['loeschen', 'DELETE', `/api/dateien/${d.id}`, 404],
        ];
        for (const [label, m, p, status] of versuche) {
            const r = await this.anfrage(m, p, { user: this.b });
            if (r.status !== status || this.json(r).error !== 'nicht_gefunden') throw new Error(`B ${label}: ${r.status} ${r.text}`);
        }
        const entzug = await this.anfrage('DELETE', `/api/dateien/${d.id}/freigabe`, { user: this.b });
        if (entzug.status !== 200 || this.json(entzug).entzogen !== false) throw new Error(`B entzieht A: ${entzug.text}`);
        const ersetzen = await this.anfrage('POST', '/api/dateien/hochladen-adresse', {
            user: this.b,
            json: { name: 'x', ersetzeId: d.id },
        });
        if (ersetzen.status !== 404) throw new Error(`B ersetzt A: ${ersetzen.status}`);
        for (const [tool, args] of [
            ['dateien_freigeben', { datei: d.id, an: false }],
            ['dateien_loeschen', { datei: d.id }],
            ['dateien_ablegen', { name: 'x', inhaltBase64: 'eA==', ersetzeId: d.id }],
        ] as const) {
            const r = await this.werkzeug(tool, args as Record<string, unknown>, this.b);
            if (tool === 'dateien_freigeben' ? r.json?.entzogen !== false : !r.fehler || !/^nicht_gefunden/.test(r.text))
                throw new Error(`MCP ${tool} als B: ${r.text}`);
        }
        const zeileNachher = await this.prisma.dateiFreigabe.findFirst({ where: { ownerId: this.a, driveFileId: d.id } });
        if (!zeileNachher || zeileNachher.publicId !== zeileVorher?.publicId) throw new Error("A's Freigabe veraendert");
        if (!zeileNachher.driveOeffentlich || !this.welt.drive(this.a).istOeffentlich(d.id))
            throw new Error("A's Drive-Freigabe veraendert");
        // Eine nicht freigegebene Datei von A kann B weder ueber REST noch ueber MCP freigeben.
        const bBerechtigungen = this.welt.drive(this.b).permissions.size;
        const privat = await this.lade(this.a, 'privat-a2.png', 'image/png', DateienTests.bytes(40));
        const rest = await this.anfrage('POST', `/api/dateien/${privat.id}/freigabe`, { user: this.b });
        const mcp = await this.werkzeug('dateien_freigeben', { datei: privat.id, an: true }, this.b);
        const hoch = await this.anfrage('POST', '/api/dateien/hochladen-adresse', {
            user: this.b,
            json: { name: 'y.png', ersetzeId: privat.id, freigeben: true },
        });
        if (rest.status !== 404 || !mcp.fehler || !/^nicht_gefunden/.test(mcp.text) || hoch.status !== 404)
            throw new Error(`B gibt A frei: ${rest.status} ${mcp.text} ${hoch.status}`);
        if (this.welt.drive(this.a).istOeffentlich(privat.id)) throw new Error("B hat A's Datei in Drive freigegeben");
        if (this.welt.drive(this.b).permissions.size !== bBerechtigungen) throw new Error('B hat Berechtigungen in seinem Drive angelegt');
        if (await this.prisma.dateiFreigabe.findFirst({ where: { driveFileId: privat.id } })) throw new Error("Zeile fuer A's Datei");
        const a = this.welt.drive(this.a).files.get(d.id)!;
        if (a.trashed || Buffer.from(a.content).toString() !== 'nur A') throw new Error("A's Datei veraendert");
        if ((await this.anfrage('GET', `/k/datei?datei=${zeileNachher.publicId}`)).text !== 'nur A')
            throw new Error('/k/datei von A kaputt');
    }

    // --- 16. Oeffentlich ohne Verbindung ---

    private async ohneVerbindungOeffentlichFall(): Promise<void> {
        const c = `${DateienTests.PREFIX}o`;
        await this.verbinde(c);
        const klein = DateienTests.bytes(3000, 5);
        const gross = DateienTests.bytes(1_300_000, 6);
        const k = await this.lade(c, 'o-klein.png', 'image/png', klein, { freigeben: true });
        const g = await this.lade(c, 'o-gross.mp3', 'audio/mpeg', gross, { freigeben: true });
        const drive = this.welt.drive(c);
        for (const d of [k, g]) {
            const zeile = await this.prisma.dateiFreigabe.findFirst({ where: { ownerId: c, driveFileId: d.id } });
            if (!zeile?.driveOeffentlich || !drive.istOeffentlich(d.id))
                throw new Error(`${d.id.slice(0, 4)}…: nicht in Drive freigegeben`);
            const p = drive.permissions.get(d.id)![0];
            if (p.type !== 'anyone' || p.role !== 'reader' || p.allowFileDiscovery !== false)
                throw new Error(`Berechtigung: ${JSON.stringify(p)}`);
        }
        const kPfad = DateienTests.ziel(k.oeffentlich).pfad;
        const gPfad = DateienTests.ziel(g.oeffentlich).pfad;
        this.welt.abgelaufen.add(c);
        const prozess = await this.prozess();
        try {
            const opt = { port: prozess.port };
            const kr = await this.anfrage('GET', kPfad, opt);
            if (kr.status !== 200 || Buffer.compare(kr.body, klein) !== 0 || kr.headers['content-type'] !== 'image/png')
                throw new Error(`klein abgelaufen: ${kr.status} ${String(kr.headers['content-type'])}`);
            if (kr.headers['cache-control'] !== DateiAuslieferung.CACHE_CONTROL_OEFFENTLICH)
                throw new Error(`Cache-Control: ${String(kr.headers['cache-control'])}`);
            const nm = await this.anfrage('GET', kPfad, { ...opt, headers: { 'if-none-match': String(kr.headers.etag) } });
            if (nm.status !== 304) throw new Error(`304 ohne Verbindung: ${nm.status}`);
            const teil = await this.anfrage('GET', gPfad, { ...opt, headers: { range: 'bytes=1000-1999' } });
            if (
                teil.status !== 206 ||
                teil.headers['content-range'] !== 'bytes 1000-1999/1300000' ||
                Buffer.compare(teil.body, gross.subarray(1000, 2000)) !== 0
            )
                throw new Error(`Range abgelaufen: ${teil.status} ${String(teil.headers['content-range'])}`);
            const ganz = await this.anfrage('GET', gPfad, opt);
            if (ganz.status !== 200 || Buffer.compare(ganz.body, gross) !== 0 || ganz.headers['content-length'] !== '1300000')
                throw new Error(`gross abgelaufen: ${ganz.status}`);
            const kopf = await this.anfrage('HEAD', gPfad, opt);
            if (kopf.status !== 200) throw new Error(`HEAD abgelaufen: ${kopf.status}`);
            const aus = await this.anfrage('GET', gPfad, { ...opt, headers: { range: 'bytes=2000000-' } });
            if (aus.status !== 416) throw new Error(`416 abgelaufen: ${aus.status}`);
            // Getrennt (Zeile weg): weiter erreichbar.
            await this.store.loesche(c, 'google');
            const getrennt = await this.anfrage('GET', gPfad, { ...opt, headers: { range: 'bytes=0-9' } });
            if (getrennt.status !== 206 || Buffer.compare(getrennt.body, gross.subarray(0, 10)) !== 0)
                throw new Error(`getrennt: ${getrennt.status}`);
            if (this.medienAbrufe(c) !== 0) throw new Error('Inhalt ueber die Verbindung geladen');
        } finally {
            await prozess.close();
            this.welt.abgelaufen.delete(c);
        }
    }

    // --- 17. Kein halber Zustand ---

    private async keinHalberZustandFall(): Promise<void> {
        const e = `${DateienTests.PREFIX}e`;
        await this.verbinde(e);
        const drive = this.welt.drive(e);
        const d = await this.lade(e, 'halb.png', 'image/png', DateienTests.bytes(120), { freigeben: true });
        const { id: publicId } = DateienTests.ziel(d.oeffentlich);
        const zeileDa = async () => !!(await this.prisma.dateiFreigabe.findUnique({ where: { publicId } }));

        // 1. Drive lehnt das Entfernen der Berechtigung ab: klare Meldung, Zeile und Drive-Freigabe bleiben.
        drive.stoerung = (u, m) =>
            m === 'DELETE' && /\/permissions\//.test(u.pathname)
                ? new Response(JSON.stringify({ error: { code: 403, errors: [{ reason: 'insufficientFilePermissions' }] } }), {
                      status: 403,
                  })
                : null;
        const abgelehnt = await this.anfrage('DELETE', `/api/dateien/${d.id}/freigabe`, { user: e });
        const aj = this.json<{ error: string; error_description: string }>(abgelehnt);
        if (abgelehnt.status !== 403 || aj.error !== 'keine_rechte' || !/bleibt freigegeben/.test(aj.error_description))
            throw new Error(`Entziehen, Drive lehnt ab: ${abgelehnt.status} ${abgelehnt.text}`);
        if (!(await zeileDa()) || !drive.istOeffentlich(d.id)) throw new Error('halber Zustand nach abgelehntem Entziehen');
        const loeschen = await this.anfrage('DELETE', `/api/dateien/${d.id}`, { user: e });
        if (
            loeschen.status !== 403 ||
            !/Nichts wurde geloescht/.test(loeschen.text) ||
            drive.files.get(d.id)!.trashed ||
            !(await zeileDa())
        )
            throw new Error(`Loeschen, Drive lehnt ab: ${loeschen.status} ${loeschen.text}`);
        drive.stoerung = null;

        // 2. Ohne gueltige Verbindung: Entziehen einer in Drive freigegebenen Datei aendert nichts (409 mit Link).
        this.welt.abgelaufen.add(e);
        const prozess = await this.prozess();
        try {
            const r = await this.werkzeug('dateien_freigeben', { datei: d.id, an: false }, e, prozess.werkzeuge);
            if (!r.fehler || !/^verbindung_ungueltig: /.test(r.text) || !/bleibt freigegeben/.test(r.text) || !r.text.includes('Connect: '))
                throw new Error(`Entziehen ohne Verbindung: ${r.text}`);
            if (!(await zeileDa()) || !drive.istOeffentlich(d.id)) throw new Error('halber Zustand nach Entziehen ohne Verbindung');
            // Altbestand (nur Tabelle) entzieht auch ohne Verbindung.
            const alt = await this.prisma.dateiFreigabe.create({
                data: {
                    publicId: DateiFreigaben.neueId(),
                    ownerId: e,
                    driveFileId: 'fkaltbestand0000xyz',
                    name: 'alt.png',
                    mimeType: 'image/png',
                    size: 1,
                    etag: null,
                },
            });
            const altWeg = await prozess.dienst.entziehen(e, alt.driveFileId);
            if (!altWeg.entzogen || (await this.prisma.dateiFreigabe.findUnique({ where: { publicId: alt.publicId } })))
                throw new Error('Altbestand ohne Verbindung nicht entzogen');
        } finally {
            await prozess.close();
            this.welt.abgelaufen.delete(e);
        }
        // Der frische Prozess hat die Verbindung als ungueltig markiert: neu verbinden fuer die naechsten Schritte.
        await this.verbinde(e);

        // 3. Freigeben: Drive lehnt die Berechtigung ab → keine Zeile; beim Upload mit freigeben eine klare Meldung.
        const p = await this.lade(e, 'privat.png', 'image/png', DateienTests.bytes(30));
        drive.stoerung = (u, m) =>
            m === 'POST' && /\/permissions$/.test(u.pathname)
                ? new Response(JSON.stringify({ error: { code: 403, errors: [{ reason: 'publishOutNotPermitted' }] } }), { status: 403 })
                : null;
        try {
            const f = await this.anfrage('POST', `/api/dateien/${p.id}/freigabe`, { user: e });
            if (f.status !== 403 || !/Nichts wurde freigegeben/.test(f.text))
                throw new Error(`Freigeben, Drive lehnt ab: ${f.status} ${f.text}`);
            if (drive.istOeffentlich(p.id) || (await this.prisma.dateiFreigabe.findFirst({ where: { driveFileId: p.id } })))
                throw new Error('halber Zustand nach abgelehntem Freigeben');
            const m = await this.werkzeug(
                'dateien_ablegen',
                { name: 'm.png', mimeType: 'image/png', inhaltBase64: Buffer.from('xyz').toString('base64'), freigeben: true },
                e,
            );
            if (!m.fehler || !/wurde aber nicht freigegeben/.test(m.text)) throw new Error(`ablegen+freigeben, Drive lehnt ab: ${m.text}`);
        } finally {
            drive.stoerung = null;
        }

        // 4. Die Zeile scheitert nach der Drive-Freigabe → Drive-Freigabe zurueckgenommen; beim Entziehen wiederhergestellt.
        class KaputteFreigaben extends TestFreigaben {
            kaputt: 'freigeben' | 'entziehe' | null = null;
            override async freigeben(...args: Parameters<DateiFreigaben['freigeben']>) {
                if (this.kaputt === 'freigeben') throw new Error('DB weg');
                return super.freigeben(...args);
            }
            override async entziehe(ownerId: string, driveFileId: string) {
                if (this.kaputt === 'entziehe') throw new Error('DB weg');
                return super.entziehe(ownerId, driveFileId);
            }
        }
        const kaputt = new KaputteFreigaben(this.prisma, DateienTests.PREFIX);
        const mitKaputt = erzeugeDateienPlugin(
            new ServerPluginHost({
                google: this.google,
                freigaben: kaputt,
                basis: () => DateienTests.BASIS,
                fetch: this.welt.oeffentlichFetch as unknown as typeof fetch,
            }),
        ).dienst;
        try {
            kaputt.kaputt = 'freigeben';
            await mitKaputt.freigeben(e, p.id).then(
                () => {
                    throw new Error('Freigeben trotz kaputter Tabelle');
                },
                () => undefined,
            );
            if (drive.istOeffentlich(p.id)) throw new Error('Drive-Freigabe nach gescheiterter Zeile nicht zurueckgenommen');
            kaputt.kaputt = 'entziehe';
            await mitKaputt.entziehen(e, d.id).then(
                () => {
                    throw new Error('Entziehen trotz kaputter Tabelle');
                },
                (err: unknown) => {
                    if (err instanceof DateiFehler && err.code !== 'drive_fehler') throw err;
                },
            );
            if (!drive.istOeffentlich(d.id) || !(await zeileDa()))
                throw new Error('Drive-Freigabe nach gescheiterter Zeile nicht wiederhergestellt');
        } finally {
            mitKaputt.stoppe();
        }
    }

    // --- 18. Konto ---

    private async kontoFall(): Promise<void> {
        const k = `${DateienTests.PREFIX}k`;
        await this.verbinde(k);
        const drive = this.welt.drive(k);
        const d = await this.lade(k, 'konto.png', 'image/png', DateienTests.bytes(90), { freigeben: true });
        const { id: publicId } = DateienTests.ziel(d.oeffentlich);
        const zeileDa = async () => !!(await this.prisma.dateiFreigabe.findUnique({ where: { publicId } }));
        const gemerkt = (await this.prisma.dateiFreigabe.findUnique({ where: { publicId } }))?.kontoMail;
        if (gemerkt !== `${k}@example.test`) throw new Error(`Konto nicht gemerkt: ${gemerkt}`);

        // Mit einem anderen Google-Konto verbunden: Entziehen und Loeschen brechen klar ab, nichts aendert sich.
        await this.store.speichere(k, 'google', {
            refreshToken: this.welt.neuerRefresh(k),
            rechte: ['drive.file', 'openid'],
            kontoMail: 'anders@example.test',
        });
        const ent = await this.anfrage('DELETE', `/api/dateien/${d.id}/freigabe`, { user: k });
        const ej = this.json<{ error: string; error_description: string }>(ent);
        if (ent.status !== 409 || ej.error !== 'anderes_konto' || !ej.error_description.includes(`${k.charAt(0)}***@example.test`))
            throw new Error(`Entziehen, anderes Konto: ${ent.status} ${ent.text}`);
        if (ent.text.includes(`${k}@example.test`)) throw new Error('gemerktes Konto unmaskiert');
        const del = await this.anfrage('DELETE', `/api/dateien/${d.id}`, { user: k });
        if (del.status !== 409 || this.json<{ error: string }>(del).error !== 'anderes_konto')
            throw new Error(`Loeschen, anderes Konto: ${del.status} ${del.text}`);
        if (!(await zeileDa()) || !drive.istOeffentlich(d.id) || drive.files.get(d.id)!.trashed)
            throw new Error('anderes Konto hat etwas geaendert');
        // Ausgeliefert wird weiter oeffentlich, unabhaengig von der Verbindung.
        if ((await this.anfrage('GET', `/k/datei?datei=${publicId}`)).status !== 200) throw new Error('Auslieferung haengt am Konto');

        // Wieder das richtige Konto: Entziehen geht.
        await this.verbinde(k);
        const ok = await this.anfrage('DELETE', `/api/dateien/${d.id}/freigabe`, { user: k });
        if (ok.status !== 200 || (await zeileDa()) || drive.istOeffentlich(d.id))
            throw new Error(`Entziehen, richtiges Konto: ${ok.status}`);

        // Altbestand ohne gemerktes Konto: wie bisher, auch mit einem anderen Konto.
        const alt = await this.lade(k, 'altkonto.png', 'image/png', DateienTests.bytes(40), { freigeben: true });
        const altId = DateienTests.ziel(alt.oeffentlich).id;
        await this.prisma.dateiFreigabe.update({ where: { publicId: altId }, data: { kontoMail: null } });
        await this.store.speichere(k, 'google', {
            refreshToken: this.welt.neuerRefresh(k),
            rechte: ['drive.file', 'openid'],
            kontoMail: 'anders@example.test',
        });
        const altWeg = await this.anfrage('DELETE', `/api/dateien/${alt.id}/freigabe`, { user: k });
        if (altWeg.status !== 200 || (await this.prisma.dateiFreigabe.findUnique({ where: { publicId: altId } })))
            throw new Error(`Altbestand ohne Konto: ${altWeg.status} ${altWeg.text}`);
        await this.verbinde(k);
    }

    // --- 19. Heilung: Vermerk, Ruecknahmen ---

    private async ruecknahmeFall(): Promise<void> {
        const r = `${DateienTests.PREFIX}r`;
        await this.verbinde(r);
        const drive = this.welt.drive(r);
        // Nur die Zeilen dieses Nutzers sind „Altbestand“; der Vermerk scheitert.
        class VermerkKaputt extends TestFreigaben {
            override async vermerkeDriveOeffentlich(): Promise<boolean> {
                throw new Error('DB weg');
            }
        }
        const dienst = erzeugeDateienPlugin(
            new ServerPluginHost({
                google: this.google,
                freigaben: new VermerkKaputt(this.prisma, r),
                basis: () => DateienTests.BASIS,
                fetch: this.welt.oeffentlichFetch as unknown as typeof fetch,
            }),
            { heilPauseMs: 0 },
        ).dienst;
        const offen = (): number => dienst.ruecknahmenOffen;
        const altbestand = async (name: string) => {
            const d = await this.lade(r, name, 'image/png', DateienTests.bytes(60), { freigeben: true });
            const { id } = DateienTests.ziel(d.oeffentlich);
            await this.prisma.dateiFreigabe.update({ where: { publicId: id }, data: { driveOeffentlich: false } });
            drive.permissions.delete(d.id);
            return { d, id };
        };
        try {
            // N2: scheitert der Vermerk, wird die Berechtigung weggenommen (wie „nicht vermerkt“).
            const n2 = await altbestand('n2.png');
            await dienst.heileAltbestand();
            if (drive.istOeffentlich(n2.d.id)) throw new Error('N2: Vermerk gescheitert, Berechtigung steht');
            await this.prisma.dateiFreigabe.delete({ where: { publicId: n2.id } });

            // Ruecknahme scheitert: in die Warteschlange; die Zeile ist inzwischen weg → beim Nachholen entfernt.
            const q = await altbestand('warte.png');
            drive.stoerung = (u, m) =>
                m === 'DELETE' && /\/permissions\//.test(u.pathname)
                    ? new Response(JSON.stringify({ error: { code: 500 } }), { status: 500 })
                    : null;
            await dienst.heileAltbestand();
            if (!drive.istOeffentlich(q.d.id) || offen() !== 1)
                throw new Error(`Warteschlange: ${String(drive.istOeffentlich(q.d.id))} ${offen()}`);
            // Die Zeile weg (sonst bliebe die Berechtigung beim Nachholen); Drive stoert weiter → bleibt in der Schlange.
            await this.prisma.dateiFreigabe.delete({ where: { publicId: q.id } });
            await dienst.ruecknahmenNachholen(true);
            if (offen() !== 1) throw new Error('nach gescheitertem Versuch nicht mehr in der Warteschlange');
            drive.stoerung = null;
            await dienst.ruecknahmenNachholen(true);
            if (drive.istOeffentlich(q.d.id) || offen() !== 0) throw new Error('nicht nachgeholt');

            // Gibt es beim Nachholen (noch) eine Zeile zur Datei, bleibt die Berechtigung.
            const z = await altbestand('zeile.png');
            drive.stoerung = (u, m) =>
                m === 'DELETE' && /\/permissions\//.test(u.pathname)
                    ? new Response(JSON.stringify({ error: { code: 500 } }), { status: 500 })
                    : null;
            await dienst.heileAltbestand();
            if (offen() !== 1) throw new Error('zweite Ruecknahme nicht gemerkt');
            drive.stoerung = null;
            await dienst.ruecknahmenNachholen(true);
            if (!drive.istOeffentlich(z.d.id) || offen() !== 0) throw new Error('Ruecknahme trotz Zeile');
        } finally {
            drive.stoerung = null;
            dienst.stoppe();
            await this.prisma.dateiFreigabe.deleteMany({ where: { ownerId: r } });
        }
    }

    // --- 20. Drive-ID-Leck ---

    private async driveIdLeckFall(): Promise<void> {
        const zeilenVorher = this.mitschnitt.zeilen.length;
        const l = `${DateienTests.PREFIX}l`;
        await this.verbinde(l);
        const inhalt = DateienTests.bytes(600, 12);
        const d = await this.lade(l, 'leck.png', 'image/png', inhalt, { freigeben: true });
        const { pfad, id } = DateienTests.ziel(d.oeffentlich);
        const ausgaben: string[] = [];
        const merke = (r: Antwort) => ausgaben.push(JSON.stringify(r.headers), r.body.toString('latin1'));
        merke(await this.anfrage('GET', pfad));
        merke(await this.anfrage('HEAD', pfad));
        merke(await this.anfrage('GET', pfad, { headers: { range: 'bytes=5000-' } }));
        merke(await this.anfrage('GET', `/f/${id}`));
        // Google liefert HTML mit der ID (503) und ein Link auf die Datei mit HTML (502).
        this.welt.oeffentlichStoerung = (x) =>
            x === d.id ? new Response(`<html>${x}</html>`, { status: 200, headers: { 'content-type': 'text/html' } }) : null;
        try {
            merke(await this.anfrage('GET', pfad));
            merke(await this.anfrage('GET', `/k/datei?link=${encodeURIComponent(`https://drive.google.com/file/d/${d.id}/view`)}`));
        } finally {
            this.welt.oeffentlichStoerung = null;
        }
        // Altbestand fremd (503).
        await this.prisma.dateiFreigabe.update({ where: { publicId: id }, data: { driveOeffentlich: false } });
        merke(await this.anfrage('GET', pfad));
        await this.prisma.dateiFreigabe.update({ where: { publicId: id }, data: { driveOeffentlich: true } });
        const ent = await this.anfrage('DELETE', `/api/dateien/${d.id}/freigabe`, { user: l });
        if (ent.status !== 200) throw new Error(`Entziehen: ${ent.status} ${ent.text}`);
        merke(await this.anfrage('GET', pfad));
        const logs = this.mitschnitt.zeilen.slice(zeilenVorher);
        const alleIds = [...this.welt.drives.values()].flatMap((x) => [...x.files.keys()]);
        for (const fileId of alleIds) {
            const fund = [...ausgaben, ...logs].find((t) => t.includes(fileId));
            if (fund) throw new Error(`Drive-ID in Ausgabe oder Log: ${fund.slice(0, 160)}`);
        }
    }

    // --- 21. Ablauf-Hinweis ---

    private async ablaufHinweisFall(): Promise<void> {
        const h = `${DateienTests.PREFIX}h`;
        const verbundenUm = Date.now();
        await this.verbinde(h);
        const TAG = 24 * 60 * 60 * 1000;
        const mitUhr = async (nachMs: number, tage: number) => {
            const prozess = await this.prozess({ now: () => verbundenUm + nachMs, ablauf: new VerbindungsAblauf(tage) });
            try {
                return await this.werkzeug('dateien_liste', {}, h, prozess.werkzeuge);
            } finally {
                await prozess.close();
            }
        };
        const frueh = await mitUhr(5 * TAG, 7);
        if (frueh.fehler || 'verbindungHinweis' in frueh.json) throw new Error(`Hinweis zu frueh: ${frueh.text}`);
        const spaet = await mitUhr(6.5 * TAG, 7);
        const url = `${DateienTests.BASIS}${AnmeldungsKatalog.VERBINDEN_PFAD_GOOGLE}`;
        if (spaet.fehler || !String(spaet.json.verbindungHinweis).includes(url) || !Array.isArray(spaet.json.dateien))
            throw new Error(`Hinweis 24 h vorher fehlt: ${spaet.text.slice(0, 300)}`);
        const nie = await mitUhr(30 * TAG, 0);
        if (nie.fehler || 'verbindungHinweis' in nie.json) throw new Error(`Hinweis bei 0 Tagen: ${nie.text}`);
        // Neu verbinden setzt den Zeitpunkt zurueck.
        await this.store.speichere(h, 'google', { refreshToken: this.welt.neuerRefresh(h), rechte: ['drive.file'], kontoMail: null });
        const neu = await this.prozess({ now: () => Date.now() + 1000, ablauf: new VerbindungsAblauf(7) });
        try {
            const r = await this.werkzeug('dateien_liste', {}, h, neu.werkzeuge);
            if (r.fehler || 'verbindungHinweis' in r.json) throw new Error(`nach Neu-Verbinden: ${r.text}`);
        } finally {
            await neu.close();
        }
    }

    // --- 22. MCP ---

    private async mcpFall(): Promise<void> {
        const inhalt = Buffer.from('MCP-Inhalt');
        const abgelegt = await this.werkzeug(
            'dateien_ablegen',
            { name: 'mcp.txt', mimeType: 'text/plain', inhaltBase64: inhalt.toString('base64'), freigeben: true },
            this.a,
        );
        if (abgelegt.fehler || !abgelegt.json?.datei?.oeffentlich) throw new Error(`ablegen: ${abgelegt.text}`);
        const id = abgelegt.json.datei.id as string;
        const f = await this.anfrage('GET', DateienTests.ziel(abgelegt.json.datei.oeffentlich).pfad);
        if (f.text !== 'MCP-Inhalt') throw new Error(`/k/datei nach ablegen: ${f.status} ${f.text}`);
        const ersetzt = await this.werkzeug(
            'dateien_ablegen',
            { name: 'mcp.txt', mimeType: 'text/plain', inhaltBase64: Buffer.from('neu').toString('base64'), ersetzeId: id },
            this.a,
        );
        if (ersetzt.fehler || ersetzt.json.datei.id !== id || ersetzt.json.datei.oeffentlich !== abgelegt.json.datei.oeffentlich)
            throw new Error(`ersetzen: ${ersetzt.text}`);
        const zeile = await this.prisma.dateiFreigabe.findFirst({ where: { ownerId: this.a, driveFileId: id } });
        if (zeile?.size !== 3) throw new Error(`Freigabe nach Ersetzen nicht nachgezogen: ${zeile?.size}`);
        const liste = await this.werkzeug('dateien_liste', {}, this.a);
        if (liste.fehler || !liste.json.dateien.some((x: { id: string; oeffentlich: string | null }) => x.id === id && x.oeffentlich))
            throw new Error(`liste: ${liste.text.slice(0, 300)}`);
        const aus = await this.werkzeug('dateien_freigeben', { datei: id, an: false }, this.a);
        if (aus.fehler || aus.json.entzogen !== true) throw new Error(`freigeben aus: ${aus.text}`);
        const an = await this.werkzeug('dateien_freigeben', { datei: id, an: true }, this.a);
        if (an.fehler || !/\/k\/datei\?datei=[A-Za-z0-9_-]{22}$/.test(an.json.oeffentlich)) throw new Error(`freigeben an: ${an.text}`);
        const adr = await this.werkzeug('dateien_hochladen_adresse', { name: 'gross.bin' }, this.a);
        if (adr.fehler || adr.json.method !== 'PUT' || !adr.json.uploadUrl.startsWith(`${DateienTests.BASIS}/api/dateien/hochladen/`))
            throw new Error(`hochladen_adresse: ${adr.text}`);
        const zuGross = await this.werkzeug(
            'dateien_ablegen',
            { name: 'z.bin', inhaltBase64: Buffer.alloc(DateienDienst.ABLEGEN_MAX_BYTES + 1).toString('base64') },
            this.a,
        );
        if (!zuGross.fehler || !/^zu_gross/.test(zuGross.text)) throw new Error(`ablegen > Grenze: ${zuGross.text.slice(0, 200)}`);
        const keinB64 = await this.werkzeug('dateien_ablegen', { name: 'z.bin', inhaltBase64: '###' }, this.a);
        if (!keinB64.fehler || !/^ungueltig/.test(keinB64.text)) throw new Error(`kein Base64: ${keinB64.text}`);
        const weg = await this.werkzeug('dateien_loeschen', { datei: id }, this.a);
        if (weg.fehler || !this.welt.drive(this.a).files.get(id)!.trashed) throw new Error(`loeschen: ${weg.text}`);
        if ((await this.anfrage('GET', DateienTests.ziel(an.json.oeffentlich).pfad)).status !== 404)
            throw new Error('nach loeschen /k/datei nicht 404');
    }

    private async mcpOhneFall(): Promise<void> {
        const faelle: Array<[string, Record<string, unknown>]> = [
            ['dateien_liste', {}],
            ['dateien_ablegen', { name: 'x.txt', inhaltBase64: 'eA==' }],
            ['dateien_hochladen_adresse', { name: 'x.txt' }],
            ['dateien_freigeben', { datei: 'abcdefghijklmn', an: true }],
            ['dateien_loeschen', { datei: 'abcdefghijklmn' }],
        ];
        for (const [name, args] of faelle) {
            const ohne = await this.werkzeug(name, args, this.ohne);
            if (
                !ohne.fehler ||
                !/^nicht_verbunden: /.test(ohne.text) ||
                !ohne.text.includes(`Connect: ${DateienTests.BASIS}/auth/verbinden/google`)
            )
                throw new Error(`${name} ohne Verbindung: ${ohne.text}`);
            const anonym = await this.werkzeug(name, args, null);
            if (!anonym.fehler || !/^no_identity/.test(anonym.text)) throw new Error(`${name} ohne Nutzer: ${anonym.text}`);
        }
        // Eine Dog-Identitaet ist kein Nutzer.
        const dog = await this.werkzeug('dateien_liste', {}, `${this.a}:dog:x`);
        if (!dog.fehler || !/^no_identity/.test(dog.text)) throw new Error(`Dog-Identitaet: ${dog.text}`);
    }

    // --- 23. Kennel-Lauf ---

    private async kennelLaufFall(kennels: TestKennels): Promise<void> {
        const d = await this.lade(this.a, 'lauf.txt', 'text/plain', Buffer.from('aus dem Lauf'));
        const handler = this.haupt.handler;
        await kennels.kennel({ id: DateienTests.KENNEL, dogIds: ['base:DriveDateienRetriever'], visibility: 'public', ownerId: this.a });
        const lauf = async (user: string | null, query: Record<string, string> = {}, ctx?: VmGlobalCapabilityContext) => {
            const config = await handler.loadKennelConfig(DateienTests.KENNEL);
            if (!config) throw new Error('Kennel fehlt');
            const waves = await handler.runKennel(config, query, undefined, ctx ?? { userId: user, isSuperUser: false }, undefined, {
                source: 'api-run',
            });
            const outcome = LeadOutcome.of(waves, config.dogIds?.[0]);
            if (outcome.status !== 'ok') throw new Error(`Lauf als ${String(user)}: ${outcome.status} ${outcome.error ?? ''}`);
            this.ausgaben.push(inspect(outcome.result, { depth: 6 }));
            return { ergebnis: outcome.result as DriveDateienErgebnis, persoenlich: KeyRunState.forResult(waves).personalUses };
        };
        const drive = this.welt.drive(this.a);
        const vorher = drive.calls.length;
        const besitzer = await lauf(this.a, { aktion: 'loeschen', datei: d.id, freigeben: 'ja' });
        if (!besitzer.ergebnis.verbunden) throw new Error(`Besitzer: ${JSON.stringify(besitzer.ergebnis)}`);
        if (!besitzer.persoenlich.includes('verbindung:google')) throw new Error(`nicht persoenlich: ${besitzer.persoenlich}`);
        const aufrufe = drive.calls.slice(vorher);
        if (aufrufe.length === 0 || aufrufe.some((c) => c.method !== 'GET'))
            throw new Error(`Kennel-Lauf schreibt: ${aufrufe.map((c) => `${c.method} ${c.url}`).join(' | ')}`);
        if (drive.files.get(d.id)!.trashed) throw new Error('Kennel-Lauf hat geloescht');
        if (await this.prisma.dateiFreigabe.findFirst({ where: { ownerId: this.a, driveFileId: d.id } }))
            throw new Error('Kennel-Lauf hat freigegeben');

        const alleVorher = [...this.welt.drives.values()].reduce((n, x) => n + x.calls.length, 0);
        const anonym = await lauf(null);
        if (anonym.ergebnis.verbunden || (anonym.ergebnis as { grund: string }).grund !== 'anonym')
            throw new Error(`anonym: ${JSON.stringify(anonym.ergebnis)}`);
        const fremd = await lauf(this.b);
        if (fremd.ergebnis.verbunden || (fremd.ergebnis as { grund: string }).grund !== 'nicht_verbunden')
            throw new Error(`fremder Nutzer: ${JSON.stringify(fremd.ergebnis)}`);
        const superUser = await lauf(null, {}, { userId: null, isSuperUser: true });
        if (superUser.ergebnis.verbunden) throw new Error('Super-User verbunden');
        if ([...this.welt.drives.values()].reduce((n, x) => n + x.calls.length, 0) !== alleVorher)
            throw new Error('anonym/fremd: Drive gerufen');
    }

    // --- 24. Leck ---

    private async leckFall(): Promise<void> {
        if (this.alleTokens.size < 3) throw new Error(`zu wenige Tokens ausgegeben (${this.alleTokens.size}) — Pruefung waere leer`);
        const texte = [
            ...this.ausgaben,
            ...this.mitschnitt.zeilen,
            inspect(this.google, { depth: 5 }),
            inspect(this.dienst, { depth: 4 }),
            inspect(this.haupt.registry, { depth: 3 }),
        ];
        for (const token of this.alleTokens) {
            const fund = texte.find((t) => t.includes(token));
            if (fund) throw new Error(`Token gefunden in: ${fund.slice(0, 120)}`);
        }
    }
}
