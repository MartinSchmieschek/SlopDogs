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
import { DriveDateien } from '../../services/dateien/DriveDateien';
import { HochladeTokens } from '../../services/dateien/HochladeTokens';
import { KleinDateiCache } from '../../services/dateien/KleinDateiCache';
import { GOOGLE_ENDPUNKTE, GoogleOAuthKlient, type FetchFn } from '../../services/verbindungen/GoogleOAuth';
import { GoogleVerbindungen } from '../../services/verbindungen/GoogleVerbindungen';
import { VerbindungsStore } from '../../services/verbindungen/VerbindungsStore';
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
            d = new FakeDrive();
            this.drives.set(userId, d);
        }
        return d;
    }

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
        this.dateien = new DriveDateien(this.google, new DateiFreigaben(this.prisma), new HochladeTokens(() => this.jetzt), {
            basis: () => DateienTests.BASIS,
        });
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
        opt: { user?: string; headers?: Record<string, string>; json?: unknown; roh?: Buffer; teile?: AsyncIterable<Buffer> } = {},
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
            const req = http.request({ host: '127.0.0.1', port: this.port, method, path, headers, agent: false }, (res) => {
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
        // Die Werkzeug-Antwort ist JSON beliebiger Form; die Faelle greifen gezielt hinein.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ): Promise<{ fehler: boolean; text: string; json: any }> {
        const tool = getDateienTools().find((t) => t.name === name);
        if (!tool) throw new Error(`Werkzeug ${name} fehlt`);
        const out = await tool.handler(args, this.ctx(user), this.toolDeps());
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
        const teil = await this.anfrage('GET', pfad, { headers: { range: 'bytes=1000000-1000099' } });
        if (
            teil.status !== 206 ||
            teil.headers['content-range'] !== 'bytes 1000000-1000099/1500000' ||
            Buffer.compare(teil.body, video.subarray(1_000_000, 1_000_100)) !== 0
        )
            throw new Error(`Range: ${teil.status} ${String(teil.headers['content-range'])}`);
        const media = drive.calls.slice(vorher).find((c) => /alt=media/.test(c.url));
        if (!media || media.headers.range !== 'bytes=1000000-1000099')
            throw new Error(`Range nicht an Drive durchgereicht: ${JSON.stringify(media?.headers)}`);
        const kopf = await this.anfrage('HEAD', pfad);
        if (kopf.status !== 200 || kopf.headers['content-length'] !== '1500000') throw new Error(`HEAD gross: ${kopf.status}`);
        // In Drive ersetzt (z. B. ueber die Drive-Oberflaeche), die Metadaten im RAM sind noch alt: die Laenge kommt aus
        // der Antwort von Drive, nie aus dem Cache — sonst abgeschnittene oder ueberlange Antworten.
        const kuerzer = DateienTests.bytes(1_200_000, 11);
        drive.files.get(d.id)!.content = new Uint8Array(kuerzer);
        const neu = await this.anfrage('GET', pfad);
        if (neu.status !== 200 || neu.headers['content-length'] !== '1200000' || Buffer.compare(neu.body, kuerzer) !== 0)
            throw new Error(`nach Ersetzen in Drive: ${neu.status} ${String(neu.headers['content-length'])} ${neu.body.byteLength}`);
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
        const ent = await this.anfrage('DELETE', `/api/dateien/${d.id}/freigabe`, { user: this.a });
        if (ent.status !== 200 || this.json(ent).entzogen !== true) throw new Error(`Entziehen: ${ent.status} ${ent.text}`);
        if ((await this.anfrage('GET', pfad)).status !== 404) throw new Error('nach Entzug nicht 404');
        if (drive.files.get(d.id)!.appProperties.slopdogsOeffentlich !== undefined) throw new Error('Anzeige in Drive nach Entzug');
        const nochmal = this.json<{ oeffentlich: string }>(await this.anfrage('POST', `/api/dateien/${d.id}/freigabe`, { user: this.a }));
        if (nochmal.oeffentlich === d.oeffentlich) throw new Error('neue Freigabe nutzt die alte oeffentliche ID');

        const l = await this.lade(this.a, 'loesch.png', 'image/png', DateienTests.bytes(100), { freigeben: true });
        const lPfad = new URL(l.oeffentlich!).pathname;
        const del = await this.anfrage('DELETE', `/api/dateien/${l.id}`, { user: this.a });
        if (del.status !== 200) throw new Error(`Loeschen: ${del.status} ${del.text}`);
        if (!drive.files.get(l.id)!.trashed) throw new Error('nicht im Papierkorb');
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
        const dateien = new DriveDateien(frisch, this.dateien.freigaben, new HochladeTokens(), { basis: () => DateienTests.BASIS });
        const handler = new OeffentlicheDateiHandler(dateien);
        const app = express();
        handler.registerRoutes(app);
        const server = await MiniHttp.start(app);
        try {
            const r = await server.request('GET', pfad);
            if (r.status !== 503 || !/Google-Verbindung/.test(r.body)) throw new Error(`abgelaufen /f/: ${r.status} ${r.body}`);
            const zeile = await this.prisma.userVerbindung.findUnique({ where: { userId_anbieter: { userId: c, anbieter: 'google' } } });
            if (!zeile?.ungueltigSeit) throw new Error('ungueltigSeit nicht gesetzt');
            const tokenAufrufe = (await server.request('GET', pfad)).status;
            if (tokenAufrufe !== 503) throw new Error('zweiter Aufruf nicht 503');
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
        // Verbindung ganz weg (getrennt): /f/ 503.
        await this.store.loesche(c, 'google');
        const app2 = express();
        new OeffentlicheDateiHandler(dateien).registerRoutes(app2);
        const s2 = await MiniHttp.start(app2);
        try {
            const r = await s2.request('GET', pfad);
            if (r.status !== 503) throw new Error(`getrennt /f/: ${r.status}`);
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
        const a = this.welt.drive(this.a).files.get(d.id)!;
        if (a.trashed || Buffer.from(a.content).toString() !== 'nur A') throw new Error("A's Datei veraendert");
        if ((await this.anfrage('GET', `/f/${zeileNachher.publicId}`)).text !== 'nur A') throw new Error('/f/ von A kaputt');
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
