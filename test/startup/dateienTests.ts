/**
 * Dateien im eigenen Google Drive (Teil 3 + 4): /f/, Upload-Weg, REST, MCP-Werkzeuge, Kennel-Lauf mit dem Base-Dog
 * aus dogs-drive. Ohne Google: Token-Endpunkt und Drive sind Attrappen hinter einem injizierten `fetch`, je Nutzer ein
 * eigenes Drive (wie in echt: jede Verbindung sieht nur das Drive ihres Kontos).
 *
 * Bewiesen wird vor allem, was nie passieren darf: ein Nutzer sieht oder aendert Dateien/Freigaben eines anderen; ein
 * Kennel-Lauf schreibt; ein Token in Antworten oder Logs; HTML/SVG inline auf der eigenen Domain; ein Rest in Drive nach
 * einem zu grossen Upload. Die Freigaben liegen in der echten Auth-DB (Tabelle DateiFreigabe) — `run()` raeumt ab.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import { randomBytes } from 'crypto';
import { format, inspect } from 'util';
import express from 'express';
import type { IBaseDogLaufKontext, IVerbindung } from '@martinschmieschek/slopdogs-core';
import type { VmGlobalCapabilityContext } from '@martinschmieschek/slopdogs-core/runtime';
import {
    DriveDateienRetriever,
    type DriveDateienErgebnis,
    type DriveLaufKontext,
    type DriveVerbindung,
} from '@martinschmieschek/slopdogs-dogs-drive';
import type { IStore } from '../../store/IStore';
import type { KennelController } from '../../api/KennelController';
import { KennelRunHandler, type IKennelRunDeps } from '../../api/routes/KennelRunHandler';
import { DateienRouteHandler } from '../../api/routes/DateienRouteHandler';
import { OeffentlicheDateiHandler } from '../../api/routes/OeffentlicheDateiHandler';
import { SameOriginGuard } from '../../mcp/auth/sameOriginGuard';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { getDateienTools } from '../../mcp/tools/dateien';
import { getKeyTools } from '../../mcp/tools/keys';
import type { ToolDeps } from '../../mcp/tools/types';
import { SecurityHeaders } from '../../server-app/SecurityHeaders';
import { CorsHeaders } from '../../server-app/CorsHeaders';
import { KeyStoreService, MasterKeyring } from '../../services/KeyStoreService';
import { KeyRunState } from '../../services/keysCapability';
import { KennelCallCounter } from '../../services/KennelCallCounter';
import { LeadOutcome } from '../../services/LeadOutcome';
import { AnmeldungsKatalog } from '../../services/anmeldungen/AnmeldungsKatalog';
import { DateiFreigaben } from '../../services/dateien/DateiFreigaben';
import { DateiTypRegel } from '../../services/dateien/DateiTypRegel';
import { DateiFehler, DriveDateien } from '../../services/dateien/DriveDateien';
import { HochladeTokens } from '../../services/dateien/HochladeTokens';
import { KleinDateiCache } from '../../services/dateien/KleinDateiCache';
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

// Typ-Pruefung (Compile-Zeit): die Struktur-Kopie des Lauf-Kontexts in dogs-drive passt zum Vertrag von core 0.3.4.
// Weicht eine Seite ab, scheitert `npm run typecheck`.
const _kontextPasst = (k: IBaseDogLaufKontext): DriveLaufKontext => k;
const _verbindungPasst = (v: IVerbindung): DriveVerbindung => v;
void _kontextPasst;
void _verbindungPasst;

export interface DateienTestDeps {
    nodesStore: IStore;
    kennelsController: KennelController;
    baseDogsMap: IKennelRunDeps['baseDogsMap'];
}

interface Antwort {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
    text: string;
}

/** Token-Endpunkt und je Nutzer ein eigenes Drive; das Drive waehlt der Bearer (wie bei Google das Konto). */
class DriveWelt {
    readonly drives = new Map<string, FakeDrive>();
    private readonly zugang = new Map<string, string>();
    private readonly refreshVon = new Map<string, string>();
    /** Nutzer, deren Refresh-Token Google nicht mehr annimmt (invalid_grant). */
    readonly abgelaufen = new Set<string>();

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

    /** drive.usercontent.google.com: ohne Bearer, die Datei ueber ihre ID — gleich, welchem Konto sie gehoert. */
    readonly oeffentlichFetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
        this.oeffentlichAufrufe.push(url);
        if (new Headers(init.headers).has('authorization')) throw new Error('oeffentlicher Download mit Authorization');
        const id = new URL(url).searchParams.get('id') ?? '';
        const gestoert = this.oeffentlichStoerung?.(id);
        if (gestoert) return gestoert;
        const besitzer = [...this.drives.values()].find((d) => d.files.has(id)) ?? new FakeDrive('fkleer');
        return besitzer.oeffentlichFetch(url, init);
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

/** Schreibt jede Konsolen-Zeile mit — fuer die Pruefung, dass kein Token geloggt wurde. */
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

export class DateienTests {
    static readonly PREFIX = 'dat-test-';
    static readonly KENNEL = 'startup-dat-kennel';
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
    private prisma!: PrismaClient;
    private welt!: DriveWelt;
    private store!: VerbindungsStore;
    private google!: GoogleVerbindungen;
    private dateien!: DriveDateien;
    private oeffentlich!: OeffentlicheDateiHandler;
    private server!: http.Server;
    private port = 0;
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
            await this.aufbau();
            await kennels.removeLeftovers([DateienTests.KENNEL]);
            await this.check('Dateien: ohne Verbindung 409 mit Verbinden-Pfad (REST), anonym 401, fremde Seite 403', () =>
                this.ohneVerbindungFall(),
            );
            await this.check('Dateien: Upload-Weg — Einmal-Token, abgelaufen, fremder Nutzer, roher Strom ohne JSON-Parser', () =>
                this.uploadFall(),
            );
            await this.check('Dateien: 25-MB-Grenze — Content-Length und Strom, 413 ohne Rest in Drive', () => this.grenzeFall());
            await this.check('Dateien: /f/ Bild inline, HEAD, ETag/304, Range 206, 416, CORS *, nosniff, max-age=60', () =>
                this.fBildFall(),
            );
            await this.check('Dateien: /f/ grosse Datei gestreamt mit Range (Video), nicht im RAM-Cache', () => this.fGrossFall());
            await this.check(
                'Dateien: /f/ Typklassen — HTML/SVG/JS/PDF/unbekannt als Download unter sandbox, Text als text/plain, Bild/Ton inline',
                () => this.fTypFall(),
            );
            await this.check(
                'Dateien: Entziehen → /f/ sofort 404; Loeschen → Papierkorb + 404; in Drive verschwunden → 404 + Zeile weg',
                () => this.entzugFall(),
            );
            await this.check(
                'Dateien: Verbindung des Besitzers abgelaufen/fehlt → /f/ 503; verbindung_ungueltig in list_keys und Katalog',
                () => this.abgelaufenFall(),
            );
            await this.check('Dateien: ein Nutzer sieht und aendert nie Dateien oder Freigaben eines anderen', () => this.isolationFall());
            await this.check(
                'Dateien: /f/ ohne Verbindung — freigegebene Datei oeffentlich aus Drive, auch abgelaufen/getrennt; klein, gross, Range, HEAD',
                () => this.ohneVerbindungOeffentlichFall(),
            );
            await this.check('Dateien: /f/ Selbstheilung — Altbestand ueber die Verbindung, Drive-Freigabe nachgeholt, danach ohne', () =>
                this.selbstheilungFall(),
            );
            await this.check('Dateien: /f/ HTML-Seite statt Datei wird nie ausgeliefert — Rueckfall auf die Verbindung, sonst 503', () =>
                this.htmlStattDateiFall(),
            );
            await this.check('Dateien: Entziehen/Loeschen ohne halben Zustand — Drive-Fehler und fehlende Verbindung aendern nichts', () =>
                this.keinHalberZustandFall(),
            );
            await this.check(
                'Dateien: /f/ prueft nach oeffentlichem Treffer im Hintergrund — Papierkorb → 404, Stand nachgefuehrt, gedrosselt',
                () => this.papierkorbFall(),
            );
            await this.check(
                'Dateien: Freigabe merkt das Google-Konto — anderes Konto: anderes_konto statt erledigt; Altbestand wie bisher',
                () => this.kontoFall(),
            );
            await this.check('Dateien: Heilung je Besitzer und Datei; gescheiterter Vermerk nimmt zurueck; Ruecknahme-Warteschlange', () =>
                this.ruecknahmeFall(),
            );
            await this.check('Dateien: /f/ voll (Streams) — 503 mit Retry-After, kein Rueckfall auf die Verbindung', () =>
                this.ausgelastetFall(),
            );
            await this.check('Dateien: die Drive-ID steht nie in /f/-Antworten, Kopfzeilen, Fehlern oder Logs', () =>
                this.driveIdLeckFall(),
            );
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
            await this.check('Dateien: Bausteine — Range-Parser, ETag-Vergleich, Dateiname in Content-Disposition, LRU 16 MB', () =>
                this.bausteineFall(),
            );
            await this.check('Dateien: kein Token in Antworten, Logs oder Werkzeug-Antworten', () => this.leckFall());
        } finally {
            this.mitschnitt.stop();
            await kennels.cleanup();
            if (this.server) await new Promise<void>((resolve) => this.server.close(() => resolve()));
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

    private async aufbau(): Promise<void> {
        this.welt = new DriveWelt(this.alleTokens);
        const oauth = new GoogleOAuthKlient(
            { clientId: 'dat-client', clientSecret: 'dat-secret', redirectUri: `${DateienTests.BASIS}${GoogleOAuthKlient.CALLBACK_PFAD}` },
            this.welt.fetch,
        );
        this.store = new VerbindungsStore(this.prisma, this.keyring);
        this.google = new GoogleVerbindungen(this.store, oauth, { fetch: this.welt.fetch });
        this.dateien = new DriveDateien(
            DriveDateienRetriever.dateiDienst,
            this.google,
            new DateiFreigaben(this.prisma),
            new HochladeTokens(() => this.jetzt),
            {
                basis: () => DateienTests.BASIS,
                oeffentlichFetch: this.welt.oeffentlichFetch,
            },
        );
        await this.verbinde(this.a);
        await this.verbinde(this.b);
        this.oeffentlich = new OeffentlicheDateiHandler(this.dateien);
        const app = express();
        app.use(new SecurityHeaders().middleware());
        app.use(new CorsHeaders(() => undefined).middleware());
        app.use(DateienRouteHandler.ohneRohUpload(express.json({ limit: '5mb' })));
        app.use(MiniHttp.identity());
        new DateienRouteHandler(this.dateien, new SameOriginGuard(() => 'http://slopdogs.test')).registerRoutes(app);
        this.oeffentlich.registerRoutes(app);
        this.server = await new Promise<http.Server>((resolve) => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        this.port = (this.server.address() as AddressInfo).port;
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
                    if (!/^\/f\//.test(path)) this.ausgaben.push(JSON.stringify(res.headers), text);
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

    /** Hochladen ueber den Upload-Weg als `user`; liefert die Drive-Datei-ID. */
    private async lade(user: string, name: string, typ: string, inhalt: Buffer, opt: { freigeben?: boolean; ersetzeId?: string } = {}) {
        const adr = await this.anfrage('POST', '/api/dateien/hochladen-adresse', { user, json: { name, ...opt } });
        if (adr.status !== 200) throw new Error(`Adresse ${name}: ${adr.status} ${adr.text}`);
        const { uploadPfad } = this.json<{ uploadPfad: string }>(adr);
        const put = await this.anfrage('PUT', uploadPfad, { user, roh: inhalt, headers: { 'content-type': typ } });
        if (put.status !== 200) throw new Error(`PUT ${name}: ${put.status} ${put.text}`);
        return this.json<{ datei: { id: string; oeffentlich: string | null; mimeType: string } }>(put).datei;
    }

    private async teile_(user: string, id: string): Promise<string> {
        const r = await this.anfrage('POST', `/api/dateien/${id}/freigabe`, { user });
        if (r.status !== 200) throw new Error(`Freigabe ${id}: ${r.status} ${r.text}`);
        const url = this.json<{ oeffentlich: string }>(r).oeffentlich;
        if (!url.startsWith(`${DateienTests.BASIS}/f/`)) throw new Error(`Adresse: ${url}`);
        return new URL(url).pathname;
    }

    private toolDeps(): ToolDeps {
        return { dateien: this.dateien } as unknown as ToolDeps;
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
        deps: ToolDeps = this.toolDeps(),
        // Die Werkzeug-Antwort ist JSON beliebiger Form; die Faelle greifen gezielt hinein.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ): Promise<{ fehler: boolean; text: string; json: any }> {
        const tool = getDateienTools().find((t) => t.name === name);
        if (!tool) throw new Error(`Werkzeug ${name} fehlt`);
        const out = await tool.handler(args, this.ctx(user), deps);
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
        // Alle Upload-Plaetze des Nutzers belegt: 429, das Token bleibt gueltig.
        const vollAdr = this.json<{ uploadPfad: string }>(
            await this.anfrage('POST', '/api/dateien/hochladen-adresse', { user: this.a, json: { name: 'voll.txt' } }),
        );
        const plaetze = [this.dateien.belegePlatz(this.a), this.dateien.belegePlatz(this.a)];
        if (plaetze.some((p) => !p) || this.dateien.belegePlatz(this.a) !== null) throw new Error('Upload-Plaetze je Nutzer');
        try {
            const voll = await this.anfrage('PUT', vollAdr.uploadPfad, {
                roh: Buffer.from('x'),
                headers: { 'content-type': 'text/plain' },
            });
            if (voll.status !== 429 || this.json(voll).error !== 'zu_viele_uploads')
                throw new Error(`alle Plaetze belegt: ${voll.status} ${voll.text}`);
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

    private static async *teileAus(buf: Buffer, groesse = 50_000): AsyncIterable<Buffer> {
        for (let i = 0; i < buf.byteLength; i += groesse) yield buf.subarray(i, i + groesse);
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

    // --- 4. /f/ Bild ---

    private async fBildFall(): Promise<void> {
        const png = DateienTests.bytes(5000, 1);
        const d = await this.lade(this.a, 'bild.png', 'image/png', png, { freigeben: true });
        if (!d.oeffentlich) throw new Error('freigeben beim Upload: keine Adresse');
        const pfad = new URL(d.oeffentlich).pathname;
        if (!/^\/f\/[A-Za-z0-9_-]{22}$/.test(pfad) || pfad.includes(d.id)) throw new Error(`oeffentliche ID: ${pfad}`);
        const ganz = await this.anfrage('GET', pfad, { headers: { origin: 'null' } });
        const h = ganz.headers;
        if (ganz.status !== 200 || Buffer.compare(ganz.body, png) !== 0) throw new Error(`GET: ${ganz.status}`);
        const erwartet: Record<string, RegExp> = {
            'content-type': /^image\/png$/,
            'content-disposition': /^inline; filename="bild\.png"/,
            'content-security-policy': /(^|; )sandbox($|;)/,
            'x-content-type-options': /^nosniff$/,
            'cache-control': /^public, max-age=60/,
            etag: /^"[a-f0-9]{32}"$/,
            'access-control-allow-origin': /^\*$/,
            'accept-ranges': /^bytes$/,
            'content-length': /^5000$/,
        };
        for (const [k, rx] of Object.entries(erwartet)) if (!rx.test(String(h[k] ?? ''))) throw new Error(`Kopf ${k}: ${String(h[k])}`);
        const kopf = await this.anfrage('HEAD', pfad);
        if (kopf.status !== 200 || kopf.body.byteLength !== 0 || kopf.headers['content-length'] !== '5000' || kopf.headers.etag !== h.etag)
            throw new Error(`HEAD: ${kopf.status} ${JSON.stringify(kopf.headers)}`);
        const nm = await this.anfrage('GET', pfad, { headers: { 'if-none-match': String(h.etag) } });
        if (nm.status !== 304 || nm.body.byteLength !== 0) throw new Error(`304: ${nm.status}`);
        const teil = await this.anfrage('GET', pfad, { headers: { range: 'bytes=10-19' } });
        if (
            teil.status !== 206 ||
            teil.headers['content-range'] !== 'bytes 10-19/5000' ||
            Buffer.compare(teil.body, png.subarray(10, 20)) !== 0
        )
            throw new Error(`Range: ${teil.status} ${String(teil.headers['content-range'])}`);
        const ende = await this.anfrage('GET', pfad, { headers: { range: 'bytes=-5' } });
        if (ende.status !== 206 || Buffer.compare(ende.body, png.subarray(4995)) !== 0) throw new Error(`Suffix-Range: ${ende.status}`);
        const aus = await this.anfrage('GET', pfad, { headers: { range: 'bytes=9000-' } });
        if (aus.status !== 416 || aus.headers['content-range'] !== 'bytes */5000') throw new Error(`416: ${aus.status}`);
        const ifRange = await this.anfrage('GET', pfad, { headers: { range: 'bytes=0-1', 'if-range': '"anders"' } });
        if (ifRange.status !== 200) throw new Error(`If-Range alt → ganze Datei: ${ifRange.status}`);
        const vorflug = await this.anfrage('OPTIONS', pfad, { headers: { origin: 'null', 'access-control-request-headers': 'range' } });
        if (
            vorflug.status !== 204 ||
            vorflug.headers['access-control-allow-origin'] !== '*' ||
            !/range/i.test(String(vorflug.headers['access-control-allow-headers']))
        )
            throw new Error(`Preflight: ${vorflug.status} ${JSON.stringify(vorflug.headers)}`);
        // Klein: aus dem RAM — der zweite GET ruft Drive nicht noch einmal fuer den Inhalt.
        const drive = this.welt.drive(this.a);
        const media = drive.calls.filter((c) => /alt=media/.test(c.url)).length;
        await this.anfrage('GET', pfad);
        if (drive.calls.filter((c) => /alt=media/.test(c.url)).length !== media) throw new Error('kleine Datei nicht aus dem RAM-Cache');
        const unbekannt = await this.anfrage('GET', '/f/AAAAAAAAAAAAAAAAAAAAAA');
        const kaputt = await this.anfrage('GET', '/f/..%2Fapi');
        if (unbekannt.status !== 404 || kaputt.status !== 404) throw new Error(`unbekannte ID: ${unbekannt.status} ${kaputt.status}`);
    }

    // --- 5. /f/ gross ---

    private async fGrossFall(): Promise<void> {
        const video = DateienTests.bytes(1_500_000, 7);
        const d = await this.lade(this.a, 'clip.mp4', 'video/mp4', video, { freigeben: true });
        const pfad = new URL(d.oeffentlich!).pathname;
        const drive = this.welt.drive(this.a);
        const ganz = await this.anfrage('GET', pfad);
        if (ganz.status !== 200 || Buffer.compare(ganz.body, video) !== 0 || ganz.headers['content-type'] !== 'video/mp4')
            throw new Error(`ganz: ${ganz.status} ${String(ganz.headers['content-type'])}`);
        const vorher = drive.calls.length;
        const oeffentlichVorher = this.welt.oeffentlichAufrufe.length;
        const teil = await this.anfrage('GET', pfad, { headers: { range: 'bytes=1000000-1000099' } });
        if (
            teil.status !== 206 ||
            teil.headers['content-range'] !== 'bytes 1000000-1000099/1500000' ||
            Buffer.compare(teil.body, video.subarray(1_000_000, 1_000_100)) !== 0
        )
            throw new Error(`Range: ${teil.status} ${String(teil.headers['content-range'])}`);
        // Freigegeben = auch in Drive oeffentlich: der Bereich geht an den oeffentlichen Download, nicht an die Verbindung.
        if (drive.calls.slice(vorher).some((c) => /alt=media/.test(c.url))) throw new Error('Range ueber die Verbindung statt oeffentlich');
        if (this.welt.oeffentlichAufrufe.length !== oeffentlichVorher + 1) throw new Error('Range nicht an den oeffentlichen Weg');
        const kopf = await this.anfrage('HEAD', pfad);
        if (kopf.status !== 200 || kopf.headers['content-length'] !== '1500000') throw new Error(`HEAD gross: ${kopf.status}`);
        // In Drive ersetzt (z. B. ueber die Drive-Oberflaeche), die Metadaten im RAM sind noch alt: die Laenge kommt aus
        // der Antwort von Drive, nie aus dem Cache — sonst abgeschnittene oder ueberlange Antworten.
        const kuerzer = DateienTests.bytes(1_200_000, 11);
        drive.files.get(d.id)!.content = new Uint8Array(kuerzer);
        const neu = await this.anfrage('GET', pfad);
        if (neu.status !== 200 || neu.headers['content-length'] !== '1200000' || Buffer.compare(neu.body, kuerzer) !== 0)
            throw new Error(`nach Ersetzen in Drive: ${neu.status} ${String(neu.headers['content-length'])} ${neu.body.byteLength}`);
        // Der oeffentliche Weg passte nicht (Laenge aus der Zeile) → Verbindung; die Zeile wird nachgefuehrt.
        await DateienTests.warteBis(
            async () => (await this.prisma.dateiFreigabe.findFirst({ where: { driveFileId: d.id } }))?.size === 1_200_000,
        );
        const mediaVorher = drive.calls.filter((c) => /alt=media/.test(c.url)).length;
        const danach = await this.anfrage('GET', pfad);
        if (danach.status !== 200 || Buffer.compare(danach.body, kuerzer) !== 0) throw new Error(`nach Nachfuehren: ${danach.status}`);
        if (drive.calls.filter((c) => /alt=media/.test(c.url)).length !== mediaVorher)
            throw new Error('nach Nachfuehren nicht wieder oeffentlich');
    }

    /** Wartet (hoechstens 5 s), bis eine Bedingung gilt — fuer Arbeit, die der Dienst im Hintergrund erledigt. */
    private static async warteBis(bedingung: () => Promise<boolean>): Promise<void> {
        for (let i = 0; i < 100; i++) {
            if (await bedingung()) return;
            await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error('Bedingung nach 5 s nicht erfuellt');
    }

    // --- 6. /f/ Typklassen ---

    private async fTypFall(): Promise<void> {
        const faelle: Array<[string, string, string, RegExp, RegExp, boolean]> = [
            // name, hochgeladener Typ, Inhalt, Content-Type, Disposition, sandbox?
            ['seite.html', 'text/html', '<script>alert(document.cookie)</script>', /^application\/octet-stream$/, /^attachment;/, true],
            [
                'bild.svg',
                'image/svg+xml',
                '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
                /^application\/octet-stream$/,
                /^attachment;/,
                true,
            ],
            ['code.js', 'text/javascript', 'alert(1)', /^application\/octet-stream$/, /^attachment;/, true],
            ['daten.xml', 'application/xml', '<a/>', /^application\/octet-stream$/, /^attachment;/, true],
            ['stil.css', 'text/css', 'body{}', /^application\/octet-stream$/, /^attachment;/, true],
            ['raetsel.xyz', 'application/x-unbekannt', 'x', /^application\/octet-stream$/, /^attachment;/, true],
            ['notiz.txt', 'text/plain', 'Hallo', /^text\/plain; charset=utf-8$/, /^inline;/, true],
            ['daten.json', 'application/json', '{"a":1}', /^text\/plain; charset=utf-8$/, /^inline;/, true],
            // PDF: Download unter sandbox (der Betrachter liefe sonst im Ursprung von SlopDogs).
            ['doc.pdf', 'application/pdf', '%PDF-1.4', /^application\/pdf$/, /^attachment;/, true],
            ['ton.mp3', 'audio/mpeg', 'ID3', /^audio\/mpeg$/, /^inline;/, true],
        ];
        for (const [name, typ, inhalt, ct, disp, sandbox] of faelle) {
            const d = await this.lade(this.a, name, typ, Buffer.from(inhalt), { freigeben: true });
            const r = await this.anfrage('GET', new URL(d.oeffentlich!).pathname);
            const csp = String(r.headers['content-security-policy'] ?? '');
            if (r.status !== 200 || !ct.test(String(r.headers['content-type'])) || !disp.test(String(r.headers['content-disposition'])))
                throw new Error(`${name}: ${r.status} ${String(r.headers['content-type'])} | ${String(r.headers['content-disposition'])}`);
            if (sandbox !== /(^|; )sandbox($|[ ;])/.test(csp)) throw new Error(`${name}: CSP ${csp}`);
            if (r.headers['x-content-type-options'] !== 'nosniff') throw new Error(`${name}: nosniff fehlt`);
        }
        const umlaut = DateiTypRegel.disposition('attachment', 'Bericht "Q1"\r\nX: y ä.pdf');
        if (
            /[\r\n]/.test(umlaut) ||
            !umlaut.includes(`filename="Bericht _Q1_X: y _.pdf"`) ||
            !umlaut.includes("filename*=UTF-8''Bericht%20%22Q1%22X%3A%20y%20%C3%A4.pdf")
        )
            throw new Error(`Content-Disposition: ${umlaut}`);
    }

    // --- 7. Entzug, Loeschen, verschwunden ---

    private async entzugFall(): Promise<void> {
        const drive = this.welt.drive(this.a);
        const d = await this.lade(this.a, 'weg.png', 'image/png', DateienTests.bytes(100), { freigeben: true });
        const pfad = new URL(d.oeffentlich!).pathname;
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
        const lPfad = new URL(l.oeffentlich!).pathname;
        const del = await this.anfrage('DELETE', `/api/dateien/${l.id}`, { user: this.a });
        if (del.status !== 200) throw new Error(`Loeschen: ${del.status} ${del.text}`);
        if (!drive.files.get(l.id)!.trashed) throw new Error('nicht im Papierkorb');
        if (drive.istOeffentlich(l.id)) throw new Error('Loeschen laesst die Drive-Berechtigung stehen');
        if ((await this.anfrage('GET', lPfad)).status !== 404) throw new Error('nach Loeschen nicht 404');
        const liste = this.json<{ dateien: { id: string }[] }>(await this.anfrage('GET', '/api/dateien', { user: this.a }));
        if (liste.dateien.some((x) => x.id === l.id)) throw new Error('geloeschte Datei in der Liste');

        const v = await this.lade(this.a, 'verschwunden.png', 'image/png', DateienTests.bytes(100), { freigeben: true });
        const vPfad = new URL(v.oeffentlich!).pathname;
        drive.files.delete(v.id);
        this.oeffentlich.vergiss(vPfad.slice(3));
        const r = await this.anfrage('GET', vPfad);
        if (r.status !== 404) throw new Error(`verschwunden: ${r.status}`);
        if (await this.prisma.dateiFreigabe.findUnique({ where: { publicId: vPfad.slice(3) } }))
            throw new Error('Zeile der verschwundenen Datei noch da');
    }

    // --- 8. Abgelaufen ---

    private async abgelaufenFall(): Promise<void> {
        const c = `${DateienTests.PREFIX}c`;
        await this.verbinde(c);
        const d = await this.lade(c, 'c.png', 'image/png', DateienTests.bytes(100), { freigeben: true });
        const pfad = new URL(d.oeffentlich!).pathname;
        this.welt.abgelaufen.add(c);
        // Ein neuer Prozess kennt den Access-Token nicht: RAM-Token und Metadaten vergessen.
        const frisch = new GoogleVerbindungen(
            this.store,
            new GoogleOAuthKlient({ clientId: 'x', clientSecret: 'y', redirectUri: 'z' }, this.welt.fetch),
            {
                fetch: this.welt.fetch,
            },
        );
        const dateien = new DriveDateien(DriveDateienRetriever.dateiDienst, frisch, this.dateien.freigaben, new HochladeTokens(), {
            basis: () => DateienTests.BASIS,
            oeffentlichFetch: this.welt.oeffentlichFetch,
        });
        const handler = new OeffentlicheDateiHandler(dateien);
        const app = express();
        handler.registerRoutes(app);
        const server = await MiniHttp.start(app);
        // Altbestand (vor 0.2.0 freigegeben): nur in der Tabelle, nicht in Drive — braucht die Verbindung.
        await this.prisma.dateiFreigabe.updateMany({ where: { ownerId: c, driveFileId: d.id }, data: { driveOeffentlich: false } });
        this.welt.drive(c).permissions.delete(d.id);
        try {
            const r = await server.request('GET', pfad);
            if (r.status !== 503 || !/Google-Verbindung/.test(r.body)) throw new Error(`abgelaufen /f/: ${r.status} ${r.body}`);
            const zeile = await this.prisma.userVerbindung.findUnique({ where: { userId_anbieter: { userId: c, anbieter: 'google' } } });
            if (!zeile?.ungueltigSeit) throw new Error('ungueltigSeit nicht gesetzt');
            const tokenAufrufe = (await server.request('GET', pfad)).status;
            if (tokenAufrufe !== 503) throw new Error('zweiter Aufruf nicht 503');
            // Eine in Drive freigegebene Datei desselben Besitzers kommt trotz abgelaufener Verbindung.
            const zeile2 = await this.prisma.dateiFreigabe.findFirst({ where: { ownerId: c, driveFileId: d.id } });
            this.welt.drive(c).permissions.set(d.id, [{ id: 'anyoneWithLink', type: 'anyone', role: 'reader' }]);
            await this.prisma.dateiFreigabe.updateMany({ where: { ownerId: c, driveFileId: d.id }, data: { driveOeffentlich: true } });
            const ok = await server.request('GET', pfad);
            if (ok.status !== 200 || zeile2?.size !== 100) throw new Error(`abgelaufen, aber oeffentlich: ${ok.status}`);
        } finally {
            await server.close();
        }
        const liste = await this.werkzeug('dateien_liste', {}, c);
        if (!liste.fehler || !/^verbindung_ungueltig: /.test(liste.text) || !liste.text.includes(AnmeldungsKatalog.VERBINDEN_PFAD_GOOGLE))
            throw new Error(`MCP abgelaufen: ${liste.text}`);
        const katalog = AnmeldungsKatalog.ausBaseDogs([new DriveDateienRetriever()], () => null);
        const auskunft = await katalog.auskunftFuer(c, {
            keyStore: new KeyStoreService(this.prisma, this.keyring),
            keyOwner: c,
            google: frisch,
        });
        if (auskunft.google.verbindung?.ungueltig !== true || auskunft.anforderungen[0].erfuellt !== false)
            throw new Error(`Katalog: ${JSON.stringify(auskunft.google)}`);
        const keys = getKeyTools().find((t) => t.name === 'list_keys')!;
        const lk = await keys.handler({}, this.ctx(c), {
            keyStore: new KeyStoreService(this.prisma, this.keyring),
            anmeldungen: { katalog, google: frisch },
        } as unknown as ToolDeps);
        const lkJson = JSON.parse(lk.content[0].text) as {
            verbindungen: { google: { status: string; hinweis: string; verbindenUrl: string } };
        };
        this.ausgaben.push(lk.content[0].text);
        if (lkJson.verbindungen.google.status !== 'verbindung_ungueltig' || !/reconnect/i.test(lkJson.verbindungen.google.hinweis))
            throw new Error(`list_keys: ${JSON.stringify(lkJson.verbindungen.google)}`);
        // Neu verbinden hebt die Marke auf.
        this.welt.abgelaufen.delete(c);
        await this.verbinde(c);
        const wieder = await this.store.finde(c, 'google');
        if (wieder?.ungueltigSeit !== null) throw new Error('Neu-Verbinden laesst ungueltigSeit stehen');
        // Verbindung ganz weg (getrennt): oeffentlich weiter 200; Altbestand 503.
        await this.store.loesche(c, 'google');
        const app2 = express();
        new OeffentlicheDateiHandler(dateien).registerRoutes(app2);
        const s2 = await MiniHttp.start(app2);
        try {
            const oeffentlich = await s2.request('GET', pfad);
            if (oeffentlich.status !== 200) throw new Error(`getrennt, oeffentlich /f/: ${oeffentlich.status}`);
            await this.prisma.dateiFreigabe.updateMany({ where: { ownerId: c, driveFileId: d.id }, data: { driveOeffentlich: false } });
            const r = await s2.request('GET', pfad);
            if (r.status !== 503) throw new Error(`getrennt, Altbestand /f/: ${r.status}`);
        } finally {
            await s2.close();
        }
    }

    // --- 9. Isolation ---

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
        if ((await this.anfrage('GET', `/f/${zeileNachher.publicId}`)).text !== 'nur A') throw new Error('/f/ von A kaputt');
    }

    // --- 9b. Oeffentliche Dateien ohne Verbindung (dogs-drive 0.2.0) ---

    /**
     * Ein „frischer Prozess“: eigene GoogleVerbindungen (kein Access-Token im RAM), eigener /f/-Handler (kein RAM-Cache)
     * auf eigenem Port. So beweist ein 200, dass die Verbindung nicht gebraucht wurde.
     */
    private async frischerProzess(
        optionen: { now?: () => number; ablauf?: VerbindungsAblauf } = {},
    ): Promise<{ dateien: DriveDateien; port: number; close: () => Promise<void> }> {
        const google = new GoogleVerbindungen(
            this.store,
            new GoogleOAuthKlient({ clientId: 'x', clientSecret: 'y', redirectUri: 'z' }, this.welt.fetch),
            { fetch: this.welt.fetch, ...optionen },
        );
        const dateien = new DriveDateien(DriveDateienRetriever.dateiDienst, google, this.dateien.freigaben, new HochladeTokens(), {
            basis: () => DateienTests.BASIS,
            oeffentlichFetch: this.welt.oeffentlichFetch,
        });
        const app = express();
        new OeffentlicheDateiHandler(dateien).registerRoutes(app);
        const server = await new Promise<http.Server>((resolve) => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        return {
            dateien,
            port: (server.address() as AddressInfo).port,
            close: () => new Promise<void>((resolve) => server.close(() => resolve())),
        };
    }

    private medienAbrufe(user: string): number {
        return this.welt.drive(user).calls.filter((c) => /alt=media/.test(c.url)).length;
    }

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
        const kPfad = new URL(k.oeffentlich!).pathname;
        const gPfad = new URL(g.oeffentlich!).pathname;
        this.welt.abgelaufen.add(c);
        const prozess = await this.frischerProzess();
        try {
            const opt = { port: prozess.port };
            const kr = await this.anfrage('GET', kPfad, opt);
            if (kr.status !== 200 || Buffer.compare(kr.body, klein) !== 0 || kr.headers['content-type'] !== 'image/png')
                throw new Error(`klein abgelaufen: ${kr.status} ${String(kr.headers['content-type'])}`);
            if (!/^"[a-f0-9]{32}"$/.test(String(kr.headers.etag)) || kr.headers['cache-control'] !== OeffentlicheDateiHandler.CACHE_CONTROL)
                throw new Error(`Kopfzeilen: ${JSON.stringify(kr.headers)}`);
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
            if (kopf.status !== 200 || kopf.headers['content-length'] !== '1300000') throw new Error(`HEAD abgelaufen: ${kopf.status}`);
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

    private async selbstheilungFall(): Promise<void> {
        const drive = this.welt.drive(this.a);
        const inhalt = DateienTests.bytes(800, 4);
        const d = await this.lade(this.a, 'altbestand.png', 'image/png', inhalt, { freigeben: true });
        const publicId = new URL(d.oeffentlich!).pathname.slice(3);
        // Altbestand wie vor 0.2.0: Zeile ohne Vermerk, in Drive nicht freigegeben.
        await this.prisma.dateiFreigabe.update({ where: { publicId }, data: { driveOeffentlich: false } });
        drive.permissions.delete(d.id);
        this.oeffentlich.vergiss(publicId);
        const oeffentlichVorher = this.welt.oeffentlichAufrufe.length;
        const mediaVorher = this.medienAbrufe(this.a);
        const r = await this.anfrage('GET', `/f/${publicId}`);
        if (r.status !== 200 || Buffer.compare(r.body, inhalt) !== 0) throw new Error(`Altbestand: ${r.status}`);
        if (this.welt.oeffentlichAufrufe.length !== oeffentlichVorher) throw new Error('Altbestand: oeffentlich versucht ohne Vermerk');
        if (this.medienAbrufe(this.a) !== mediaVorher + 1) throw new Error('Altbestand nicht ueber die Verbindung');
        await this.dateien.heilungenAbwarten();
        const zeile = await this.prisma.dateiFreigabe.findUnique({ where: { publicId } });
        const p = drive.permissions.get(d.id)?.[0];
        if (!zeile?.driveOeffentlich || p?.type !== 'anyone' || p.role !== 'reader' || p.allowFileDiscovery !== false)
            throw new Error(`nicht geheilt: ${String(zeile?.driveOeffentlich)} ${JSON.stringify(p)}`);
        this.oeffentlich.vergiss(publicId);
        const danach = await this.anfrage('GET', `/f/${publicId}`);
        if (danach.status !== 200 || Buffer.compare(danach.body, inhalt) !== 0) throw new Error(`nach Heilung: ${danach.status}`);
        if (this.medienAbrufe(this.a) !== mediaVorher + 1) throw new Error('nach Heilung weiter ueber die Verbindung');
        if (this.welt.oeffentlichAufrufe.length !== oeffentlichVorher + 1) throw new Error('nach Heilung nicht oeffentlich');

        // In Drive von Hand nicht mehr freigegeben (Vermerk steht noch): Rueckfall, dann wieder geheilt.
        drive.permissions.delete(d.id);
        this.oeffentlich.vergiss(publicId);
        const ohneDrive = await this.anfrage('GET', `/f/${publicId}`);
        if (ohneDrive.status !== 200 || Buffer.compare(ohneDrive.body, inhalt) !== 0)
            throw new Error(`Drive-Freigabe weg: ${ohneDrive.status}`);
        await this.dateien.heilungenAbwarten();
        // Eine Freigabe wird hoechstens alle 10 min geheilt: der erste Heil-Versuch dieser Freigabe liegt Sekunden zurueck.
        if (drive.istOeffentlich(d.id)) throw new Error('Heil-Pause nicht eingehalten');

        // Heilung trifft auf eine gerade entzogene Freigabe: die Drive-Freigabe wird gleich wieder entfernt.
        const e = await this.lade(this.a, 'wettlauf.png', 'image/png', DateienTests.bytes(50), { freigeben: true });
        const eId = new URL(e.oeffentlich!).pathname.slice(3);
        drive.permissions.delete(e.id);
        const alteZeile = await this.dateien.freigaben.finde(eId);
        await this.prisma.dateiFreigabe.delete({ where: { publicId: eId } });
        this.dateien.heileImHintergrund({ ...alteZeile!, driveOeffentlich: false });
        await this.dateien.heilungenAbwarten();
        if (drive.istOeffentlich(e.id)) throw new Error('Heilung einer entzogenen Freigabe laesst Drive oeffentlich');
    }

    private async htmlStattDateiFall(): Promise<void> {
        const inhalt = DateienTests.bytes(2000, 8);
        const d = await this.lade(this.a, 'quota.png', 'image/png', inhalt, { freigeben: true });
        const pfad = new URL(d.oeffentlich!).pathname;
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
                this.oeffentlich.vergiss(pfad.slice(3));
                const mediaVorher = this.medienAbrufe(this.a);
                const r = await this.anfrage('GET', pfad);
                if (r.status !== 200 || Buffer.compare(r.body, inhalt) !== 0 || r.headers['content-type'] !== 'image/png')
                    throw new Error(`${name}: ${r.status} ${String(r.headers['content-type'])}`);
                if (r.text.includes('Quota') || this.medienAbrufe(this.a) !== mediaVorher + 1) throw new Error(`${name}: kein Rueckfall`);
                // Gross (gestreamt) mit Range: ebenso Rueckfall.
            }
            const video = DateienTests.bytes(1_100_000, 2);
            const v = await this.lade(this.a, 'quota.mp4', 'video/mp4', video, { freigeben: true });
            this.welt.oeffentlichStoerung = (id) => (id === v.id ? seiten[0][1]() : null);
            const teil = await this.anfrage('GET', new URL(v.oeffentlich!).pathname, { headers: { range: 'bytes=10-29' } });
            if (teil.status !== 206 || Buffer.compare(teil.body, video.subarray(10, 30)) !== 0) throw new Error(`gross: ${teil.status}`);

            // Ohne Verbindung: kein Rueckfall moeglich → 503, nie die HTML-Seite.
            const c = `${DateienTests.PREFIX}q`;
            await this.verbinde(c);
            const q = await this.lade(c, 'q.png', 'image/png', DateienTests.bytes(300), { freigeben: true });
            this.welt.oeffentlichStoerung = (id) => (id === q.id ? seiten[0][1]() : null);
            this.welt.abgelaufen.add(c);
            const prozess = await this.frischerProzess();
            try {
                const r = await this.anfrage('GET', new URL(q.oeffentlich!).pathname, { port: prozess.port });
                if (r.status !== 503 || /Quota|<html|<script/i.test(r.text) || !/^text\/plain/.test(String(r.headers['content-type'])))
                    throw new Error(`ohne Verbindung: ${r.status} ${r.text.slice(0, 80)}`);
            } finally {
                await prozess.close();
                this.welt.abgelaufen.delete(c);
            }
        } finally {
            this.welt.oeffentlichStoerung = null;
        }
    }

    private async keinHalberZustandFall(): Promise<void> {
        const e = `${DateienTests.PREFIX}e`;
        await this.verbinde(e);
        const drive = this.welt.drive(e);
        const d = await this.lade(e, 'halb.png', 'image/png', DateienTests.bytes(120), { freigeben: true });
        const publicId = new URL(d.oeffentlich!).pathname.slice(3);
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
        const prozess = await this.frischerProzess();
        try {
            const r = await this.werkzeug('dateien_freigeben', { datei: d.id, an: false }, e, {
                dateien: prozess.dateien,
            } as unknown as ToolDeps);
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
            const altWeg = await prozess.dateien.entziehen(e, alt.driveFileId);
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
        class KaputteFreigaben extends DateiFreigaben {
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
        const kaputt = new KaputteFreigaben(this.prisma);
        const mitKaputt = new DriveDateien(DriveDateienRetriever.dateiDienst, this.google, kaputt, new HochladeTokens(), {
            basis: () => DateienTests.BASIS,
            oeffentlichFetch: this.welt.oeffentlichFetch,
        });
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
    }

    // --- 9c. Nach Review (Nira): Hintergrund-Pruefung, Konto, Ruecknahmen, Auslastung ---

    private async papierkorbFall(): Promise<void> {
        const p = `${DateienTests.PREFIX}p`;
        await this.verbinde(p);
        const drive = this.welt.drive(p);
        // 1. Im Papierkorb: Google liefert die Datei weiter ueber den Link — der erste Treffer kommt noch oeffentlich,
        //    die Pruefung im Hintergrund nimmt Berechtigung und Zeile weg, danach 404.
        const d = await this.lade(p, 'papier.png', 'image/png', DateienTests.bytes(300, 5), { freigeben: true });
        const pfad = new URL(d.oeffentlich!).pathname;
        drive.files.get(d.id)!.trashed = true;
        const medienVorher = this.medienAbrufe(p);
        const erst = await this.anfrage('GET', pfad);
        if (erst.status !== 200) throw new Error(`Papierkorb, erster Treffer: ${erst.status}`);
        await this.dateien.heilungenAbwarten();
        if (drive.istOeffentlich(d.id)) throw new Error('Papierkorb: Drive-Berechtigung steht noch');
        if (await this.prisma.dateiFreigabe.findUnique({ where: { publicId: pfad.slice(3) } }))
            throw new Error('Papierkorb: Zeile noch da');
        if ((await this.anfrage('GET', pfad)).status !== 404) throw new Error('Papierkorb: danach nicht 404');
        if (this.medienAbrufe(p) !== medienVorher) throw new Error('Papierkorb: Inhalt ueber die Verbindung geladen');

        // 2. In Drive umbenannt: die Pruefung fuehrt die Zeile nach — je Freigabe hoechstens alle 10 min.
        const n = await this.lade(p, 'vorher.png', 'image/png', DateienTests.bytes(200, 6), { freigeben: true });
        const nId = new URL(n.oeffentlich!).pathname.slice(3);
        drive.files.get(n.id)!.name = 'nachher.png';
        if ((await this.anfrage('GET', `/f/${nId}`)).status !== 200) throw new Error('umbenannt: nicht 200');
        await this.dateien.heilungenAbwarten();
        const zeile = await this.prisma.dateiFreigabe.findUnique({ where: { publicId: nId } });
        if (zeile?.name !== 'nachher.png') throw new Error(`nicht nachgefuehrt: ${zeile?.name}`);
        drive.files.get(n.id)!.name = 'spaeter.png';
        this.oeffentlich.vergiss(nId);
        if ((await this.anfrage('GET', `/f/${nId}`)).status !== 200) throw new Error('zweiter Treffer nicht 200');
        await this.dateien.heilungenAbwarten();
        const gedrosselt = await this.prisma.dateiFreigabe.findUnique({ where: { publicId: nId } });
        if (gedrosselt?.name !== 'nachher.png') throw new Error('Pruef-Pause nicht eingehalten');

        // 3. Ohne gueltige Verbindung: die Pruefung tut nichts, die Datei bleibt (ehrlich im README beschrieben).
        const o = await this.lade(p, 'ohne.png', 'image/png', DateienTests.bytes(150, 7), { freigeben: true });
        const oId = new URL(o.oeffentlich!).pathname.slice(3);
        drive.files.get(o.id)!.trashed = true;
        this.welt.abgelaufen.add(p);
        const prozess = await this.frischerProzess();
        try {
            const r = await this.anfrage('GET', `/f/${oId}`, { port: prozess.port });
            if (r.status !== 200) throw new Error(`ohne Verbindung: ${r.status}`);
            await prozess.dateien.heilungenAbwarten();
            if (!(await this.prisma.dateiFreigabe.findUnique({ where: { publicId: oId } })))
                throw new Error('ohne Verbindung: Zeile geloescht');
        } finally {
            await prozess.close();
            this.welt.abgelaufen.delete(p);
        }
        await this.verbinde(p);
    }

    private async kontoFall(): Promise<void> {
        const k = `${DateienTests.PREFIX}k`;
        await this.verbinde(k);
        const drive = this.welt.drive(k);
        const d = await this.lade(k, 'konto.png', 'image/png', DateienTests.bytes(90), { freigeben: true });
        const publicId = new URL(d.oeffentlich!).pathname.slice(3);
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

        // /f/ ueber die Verbindung des anderen Kontos sieht die Datei nicht: 503, die Zeile bleibt.
        this.welt.oeffentlichStoerung = (id) => (id === d.id ? new Response('nein', { status: 404 }) : null);
        drive.stoerung = (u, m) =>
            m === 'GET' && u.pathname.endsWith(`/files/${d.id}`)
                ? new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 })
                : null;
        try {
            this.oeffentlich.vergiss(publicId);
            const f = await this.anfrage('GET', `/f/${publicId}`);
            if (f.status !== 503 || !(await zeileDa())) throw new Error(`/f/ mit anderem Konto: ${f.status}`);
        } finally {
            this.welt.oeffentlichStoerung = null;
            drive.stoerung = null;
        }

        // Wieder das richtige Konto: Entziehen geht.
        await this.verbinde(k);
        const ok = await this.anfrage('DELETE', `/api/dateien/${d.id}/freigabe`, { user: k });
        if (ok.status !== 200 || (await zeileDa()) || drive.istOeffentlich(d.id))
            throw new Error(`Entziehen, richtiges Konto: ${ok.status}`);

        // Altbestand ohne gemerktes Konto: wie bisher, auch mit einem anderen Konto.
        const alt = await this.lade(k, 'altkonto.png', 'image/png', DateienTests.bytes(40), { freigeben: true });
        const altId = new URL(alt.oeffentlich!).pathname.slice(3);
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

    private async ruecknahmeFall(): Promise<void> {
        const r = `${DateienTests.PREFIX}r`;
        await this.verbinde(r);
        const drive = this.welt.drive(r);

        // N3: die Heilung vermerkt je Besitzer und Datei — eine Zeile mit anderer publicId haelt die Berechtigung.
        const d = await this.lade(r, 'n3.png', 'image/png', DateienTests.bytes(70), { freigeben: true });
        const zeile = (await this.dateien.freigaben.finde(new URL(d.oeffentlich!).pathname.slice(3)))!;
        drive.permissions.delete(d.id);
        this.dateien.heileImHintergrund({ ...zeile, publicId: DateiFreigaben.neueId(), driveOeffentlich: false });
        await this.dateien.heilungenAbwarten();
        if (!drive.istOeffentlich(d.id)) throw new Error('N3: Berechtigung trotz vorhandener Zeile entfernt');

        // N2: scheitert der Vermerk, wird die Berechtigung weggenommen (wie „nicht vermerkt“).
        class VermerkKaputt extends DateiFreigaben {
            override async vermerkeDriveOeffentlich(): Promise<boolean> {
                throw new Error('DB weg');
            }
        }
        const mitKaputt = new DriveDateien(
            DriveDateienRetriever.dateiDienst,
            this.google,
            new VermerkKaputt(this.prisma),
            new HochladeTokens(),
            {
                basis: () => DateienTests.BASIS,
                oeffentlichFetch: this.welt.oeffentlichFetch,
            },
        );
        const e = await this.lade(r, 'n2.png', 'image/png', DateienTests.bytes(60), { freigeben: true });
        const eZeile = (await this.dateien.freigaben.finde(new URL(e.oeffentlich!).pathname.slice(3)))!;
        drive.permissions.delete(e.id);
        mitKaputt.heileImHintergrund({ ...eZeile, driveOeffentlich: false });
        await mitKaputt.heilungenAbwarten();
        if (drive.istOeffentlich(e.id)) throw new Error('N2: Vermerk gescheitert, Berechtigung steht');

        // Ruecknahme scheitert: in die Warteschlange, nachgeholt, sobald Drive wieder will.
        const q = await this.lade(r, 'warte.png', 'image/png', DateienTests.bytes(50), { freigeben: true });
        const qId = new URL(q.oeffentlich!).pathname.slice(3);
        const qZeile = (await this.dateien.freigaben.finde(qId))!;
        await this.prisma.dateiFreigabe.delete({ where: { publicId: qId } });
        drive.stoerung = (u, m) =>
            m === 'DELETE' && /\/permissions\//.test(u.pathname)
                ? new Response(JSON.stringify({ error: { code: 500 } }), { status: 500 })
                : null;
        const prozess = await this.frischerProzess();
        // Als Funktion: der Getter aendert sich zwischen den Pruefungen (TypeScript wuerde ihn sonst einengen).
        const offen = (): number => prozess.dateien.ruecknahmenOffen;
        try {
            prozess.dateien.heileImHintergrund({ ...qZeile, driveOeffentlich: false });
            await prozess.dateien.heilungenAbwarten();
            if (!drive.istOeffentlich(q.id) || offen() !== 1)
                throw new Error(`Warteschlange: ${String(drive.istOeffentlich(q.id))} ${offen()}`);
            await prozess.dateien.ruecknahmenNachholen(true);
            if (offen() !== 1) throw new Error('nach gescheitertem Versuch nicht mehr in der Warteschlange');
            drive.stoerung = null;
            await prozess.dateien.ruecknahmenNachholen(true);
            if (drive.istOeffentlich(q.id) || offen() !== 0) throw new Error('nicht nachgeholt');

            // Gibt es vor dem Nachholen wieder eine Zeile, bleibt die Berechtigung.
            drive.stoerung = (u, m) =>
                m === 'DELETE' && /\/permissions\//.test(u.pathname)
                    ? new Response(JSON.stringify({ error: { code: 500 } }), { status: 500 })
                    : null;
            prozess.dateien.heileImHintergrund({ ...qZeile, publicId: DateiFreigaben.neueId(), driveOeffentlich: false });
            await prozess.dateien.heilungenAbwarten();
            if (offen() !== 1) throw new Error('zweite Ruecknahme nicht gemerkt');
            drive.stoerung = null;
            const { name, mimeType, size, etag } = qZeile;
            await this.dateien.freigaben.freigeben(r, q.id, { name, mimeType, size, etag, driveOeffentlich: true, kontoMail: null });
            await prozess.dateien.ruecknahmenNachholen(true);
            if (!drive.istOeffentlich(q.id) || offen() !== 0) throw new Error('Ruecknahme trotz neuer Zeile');
        } finally {
            drive.stoerung = null;
            await prozess.close();
        }
    }

    private async ausgelastetFall(): Promise<void> {
        const gross = DateienTests.bytes(1_200_000, 11);
        const d = await this.lade(this.a, 'voll.mp4', 'video/mp4', gross, { freigeben: true });
        const pfad = new URL(d.oeffentlich!).pathname;
        const handler = this.oeffentlich as unknown as { streams: number };
        const oeffentlichVorher = this.welt.oeffentlichAufrufe.length;
        const driveVorher = this.welt.drive(this.a).calls.length;
        handler.streams = OeffentlicheDateiHandler.MAX_STREAMS;
        try {
            const r = await this.anfrage('GET', pfad);
            if (r.status !== 503 || r.headers['retry-after'] !== '5')
                throw new Error(`voll: ${r.status} ${String(r.headers['retry-after'])}`);
            // Kein Rueckfall: weder Metadaten noch Inhalt ueber die Verbindung, kein oeffentlicher Abruf.
            if (this.welt.drive(this.a).calls.length !== driveVorher || this.welt.oeffentlichAufrufe.length !== oeffentlichVorher)
                throw new Error('voll: trotzdem Drive gefragt (Rueckfall auf die Verbindung)');
        } finally {
            handler.streams = 0;
        }
        const ok = await this.anfrage('GET', pfad);
        if (ok.status !== 200 || ok.body.length !== gross.length) throw new Error(`danach: ${ok.status}`);
    }

    private async driveIdLeckFall(): Promise<void> {
        const zeilenVorher = this.mitschnitt.zeilen.length;
        const l = `${DateienTests.PREFIX}l`;
        await this.verbinde(l);
        const inhalt = DateienTests.bytes(600, 12);
        const d = await this.lade(l, 'leck.png', 'image/png', inhalt, { freigeben: true });
        const pfad = new URL(d.oeffentlich!).pathname;
        const ausgaben: string[] = [];
        const merke = (r: Antwort) => ausgaben.push(JSON.stringify(r.headers), r.body.toString('latin1'));
        merke(await this.anfrage('GET', pfad));
        merke(await this.anfrage('HEAD', pfad));
        merke(await this.anfrage('GET', pfad, { headers: { range: 'bytes=5000-' } }));
        // Google liefert HTML (Rueckfall, Log) und dann gar nichts (503).
        this.welt.oeffentlichStoerung = (id) =>
            id === d.id ? new Response(`<html>${id}</html>`, { status: 200, headers: { 'content-type': 'text/html' } }) : null;
        try {
            this.oeffentlich.vergiss(pfad.slice(3));
            merke(await this.anfrage('GET', pfad));
            this.welt.abgelaufen.add(l);
            const prozess = await this.frischerProzess();
            try {
                const r = await this.anfrage('GET', pfad, { port: prozess.port });
                if (r.status !== 503) throw new Error(`ohne beide Wege: ${r.status}`);
                merke(r);
                merke(await this.anfrage('GET', pfad, { port: prozess.port, headers: { range: 'bytes=0-9' } }));
            } finally {
                await prozess.close();
                this.welt.abgelaufen.delete(l);
            }
        } finally {
            this.welt.oeffentlichStoerung = null;
        }
        await this.verbinde(l);
        const ent = await this.anfrage('DELETE', `/api/dateien/${d.id}/freigabe`, { user: l });
        if (ent.status !== 200) throw new Error(`Entziehen: ${ent.status} ${ent.text}`);
        merke(await this.anfrage('GET', pfad));
        const logs = this.mitschnitt.zeilen.slice(zeilenVorher);
        const alleIds = [...this.welt.drives.values()].flatMap((x) => [...x.files.keys()]);
        for (const id of alleIds) {
            const fund = [...ausgaben, ...logs].find((t) => t.includes(id));
            if (fund) throw new Error(`Drive-ID in /f/-Ausgabe oder Log: ${fund.slice(0, 160)}`);
        }
        if (!logs.some((l) => /oeffentlicher Weg gescheitert \(keine_datei\)/.test(l)) && !this.rueckfallSchonGemeldet())
            throw new Error(`kein Log zum Rueckfall: ${logs.join(' | ').slice(0, 300)}`);
    }

    /** Der Rueckfall wird je Code hoechstens einmal pro Minute geloggt — ein frueherer Fall kann ihn schon gemeldet haben. */
    private rueckfallSchonGemeldet(): boolean {
        return this.mitschnitt.zeilen.some((l) => /oeffentlicher Weg gescheitert \(keine_datei\)/.test(l));
    }

    private async ablaufHinweisFall(): Promise<void> {
        const h = `${DateienTests.PREFIX}h`;
        const verbundenUm = Date.now();
        await this.verbinde(h);
        const TAG = 24 * 60 * 60 * 1000;
        const mitUhr = async (nachMs: number, tage: number) => {
            const prozess = await this.frischerProzess({ now: () => verbundenUm + nachMs, ablauf: new VerbindungsAblauf(tage) });
            try {
                return await this.werkzeug('dateien_liste', {}, h, { dateien: prozess.dateien } as unknown as ToolDeps);
            } finally {
                await prozess.close();
            }
        };
        const frueh = await mitUhr(5 * TAG, 7);
        if (frueh.fehler || 'verbindungHinweis' in frueh.json) throw new Error(`Hinweis zu frueh: ${frueh.text}`);
        const spaet = await mitUhr(6.5 * TAG, 7);
        const url = `${GoogleOAuthKlient.basisAus()}${AnmeldungsKatalog.VERBINDEN_PFAD_GOOGLE}`;
        if (spaet.fehler || !String(spaet.json.verbindungHinweis).includes(url) || !Array.isArray(spaet.json.dateien))
            throw new Error(`Hinweis 24 h vorher fehlt: ${spaet.text.slice(0, 300)}`);
        const nie = await mitUhr(30 * TAG, 0);
        if (nie.fehler || 'verbindungHinweis' in nie.json) throw new Error(`Hinweis bei 0 Tagen: ${nie.text}`);
        // Neu verbinden setzt den Zeitpunkt zurueck: dieselbe Uhr (6,5 Tage nach dem ersten Verbinden), frisch verbunden.
        await this.store.speichere(h, 'google', { refreshToken: this.welt.neuerRefresh(h), rechte: ['drive.file'], kontoMail: null });
        const neu = await this.frischerProzess({ now: () => Date.now() + 1000, ablauf: new VerbindungsAblauf(7) });
        try {
            const r = await this.werkzeug('dateien_liste', {}, h, { dateien: neu.dateien } as unknown as ToolDeps);
            if (r.fehler || 'verbindungHinweis' in r.json) throw new Error(`nach Neu-Verbinden: ${r.text}`);
        } finally {
            await neu.close();
        }
    }

    // --- 10. MCP ---

    private async mcpFall(): Promise<void> {
        const inhalt = Buffer.from('MCP-Inhalt');
        const abgelegt = await this.werkzeug(
            'dateien_ablegen',
            { name: 'mcp.txt', mimeType: 'text/plain', inhaltBase64: inhalt.toString('base64'), freigeben: true },
            this.a,
        );
        if (abgelegt.fehler || !abgelegt.json?.datei?.oeffentlich) throw new Error(`ablegen: ${abgelegt.text}`);
        const id = abgelegt.json.datei.id as string;
        const f = await this.anfrage('GET', new URL(abgelegt.json.datei.oeffentlich).pathname);
        if (f.text !== 'MCP-Inhalt') throw new Error(`/f/ nach ablegen: ${f.status} ${f.text}`);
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
        if (an.fehler || !/\/f\/[A-Za-z0-9_-]{22}$/.test(an.json.oeffentlich)) throw new Error(`freigeben an: ${an.text}`);
        const adr = await this.werkzeug('dateien_hochladen_adresse', { name: 'gross.bin' }, this.a);
        if (adr.fehler || adr.json.method !== 'PUT' || !adr.json.uploadUrl.startsWith(`${DateienTests.BASIS}/api/dateien/hochladen/`))
            throw new Error(`hochladen_adresse: ${adr.text}`);
        const zuGross = await this.werkzeug(
            'dateien_ablegen',
            { name: 'z.bin', inhaltBase64: Buffer.alloc(DriveDateien.ABLEGEN_MAX_BYTES + 1).toString('base64') },
            this.a,
        );
        if (!zuGross.fehler || !/^zu_gross/.test(zuGross.text)) throw new Error(`ablegen > 3 MB: ${zuGross.text.slice(0, 200)}`);
        const keinB64 = await this.werkzeug('dateien_ablegen', { name: 'z.bin', inhaltBase64: '###' }, this.a);
        if (!keinB64.fehler || !/^ungueltig/.test(keinB64.text)) throw new Error(`kein Base64: ${keinB64.text}`);
        const weg = await this.werkzeug('dateien_loeschen', { datei: id }, this.a);
        if (weg.fehler || !this.welt.drive(this.a).files.get(id)!.trashed) throw new Error(`loeschen: ${weg.text}`);
        if ((await this.anfrage('GET', new URL(an.json.oeffentlich).pathname)).status !== 404)
            throw new Error('nach loeschen /f/ nicht 404');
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
                !ohne.text.includes(`Connect: ${GoogleOAuthKlient.basisAus()}/auth/verbinden/google`)
            )
                throw new Error(`${name} ohne Verbindung: ${ohne.text}`);
            const anonym = await this.werkzeug(name, args, null);
            if (!anonym.fehler || !/^no_identity/.test(anonym.text)) throw new Error(`${name} ohne Nutzer: ${anonym.text}`);
        }
        const ohneDienst = await getDateienTools()[0].handler({}, this.ctx(this.a), {} as ToolDeps);
        if (!ohneDienst.isError || !/dateien_unavailable/.test(ohneDienst.content[0].text)) throw new Error('ohne Dienst');
    }

    // --- 11. Kennel-Lauf ---

    private async kennelLaufFall(kennels: TestKennels): Promise<void> {
        const d = await this.lade(this.a, 'lauf.txt', 'text/plain', Buffer.from('aus dem Lauf'));
        const baseDogs = new Map(this.deps.baseDogsMap);
        baseDogs.set('DriveDateienRetriever', DriveDateienRetriever as never);
        const handler = new KennelRunHandler({
            kennelsController: this.deps.kennelsController,
            nodesStore: this.deps.nodesStore,
            baseDogsMap: baseDogs,
            callCounter: new KennelCallCounter(DateienTests.NO_STATS, { flushIntervalMs: 0 }),
        });
        handler.useVerbindungen(this.google);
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

    // --- 12. Bausteine ---

    private async bausteineFall(): Promise<void> {
        const b = OeffentlicheDateiHandler.bereich;
        const faelle: Array<[string | undefined, number, unknown]> = [
            [undefined, 10, null],
            ['bytes=0-4', 10, { start: 0, ende: 4 }],
            ['bytes=5-', 10, { start: 5, ende: 9 }],
            ['bytes=-3', 10, { start: 7, ende: 9 }],
            ['bytes=-30', 10, { start: 0, ende: 9 }],
            ['bytes=8-100', 10, { start: 8, ende: 9 }],
            ['bytes=10-', 10, 'ungueltig'],
            ['bytes=5-2', 10, null],
            ['bytes=0-1,4-5', 10, null],
            ['items=0-1', 10, null],
            ['bytes=-0', 10, 'ungueltig'],
        ];
        for (const [raw, n, erwartet] of faelle) {
            const ist = b(raw, n);
            if (JSON.stringify(ist) !== JSON.stringify(erwartet)) throw new Error(`Range ${raw}: ${JSON.stringify(ist)}`);
        }
        const e = '"abc"';
        if (
            !OeffentlicheDateiHandler.passtEtag('"x", W/"abc"', e) ||
            OeffentlicheDateiHandler.passtEtag('"abcd"', e) ||
            !OeffentlicheDateiHandler.passtEtag('*', e)
        )
            throw new Error('ETag-Vergleich');
        const cache = new KleinDateiCache(4, 10);
        cache.lege('a', new Uint8Array(4));
        cache.lege('b', new Uint8Array(4));
        cache.hole('a');
        cache.lege('c', new Uint8Array(4));
        if (cache.hole('b') || !cache.hole('a') || !cache.hole('c') || cache.bytes !== 8) throw new Error('LRU');
        cache.lege('d', new Uint8Array(5));
        if (cache.hole('d')) throw new Error('zu grosser Eintrag im Cache');
        if (DateiTypRegel.klasseVon('image/svg+xml') !== 'download' || DateiTypRegel.klasseVon('TEXT/HTML; charset=x') !== 'download')
            throw new Error('SVG/HTML nicht als Download');
        if (DateiFreigaben.neueId().length !== 22) throw new Error('oeffentliche ID nicht 22 Zeichen (128 Bit)');
    }

    // --- 13. Leck ---

    private async leckFall(): Promise<void> {
        if (this.alleTokens.size < 3) throw new Error(`zu wenige Tokens ausgegeben (${this.alleTokens.size}) — Pruefung waere leer`);
        const texte = [
            ...this.ausgaben,
            ...this.mitschnitt.zeilen,
            inspect(this.google, { depth: 5 }),
            inspect(this.dateien, { depth: 4 }),
        ];
        for (const token of this.alleTokens) {
            const fund = texte.find((t) => t.includes(token));
            if (fund) throw new Error(`Token gefunden in: ${fund.slice(0, 120)}`);
        }
    }
}
