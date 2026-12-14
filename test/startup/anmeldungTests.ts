/**
 * Anmeldung als Baustein (core 0.4.0): Katalog, REST, Verbinden mit Google, Verbindungsobjekt, Kennel-Lauf und
 * Ergebnis-Cache — ohne Google: jeder Endpunkt ist eine Attrappe hinter einem injizierten `fetch`.
 *
 * Bewiesen wird vor allem, was nie passieren darf: ein Token in einer Antwort, einem Log oder im Verbindungsobjekt;
 * ein Verbinden mit fremdem state oder fremdem Nutzer; ein Rueckgriff auf die Verbindung des Kennel-Besitzers; ein
 * persoenliches Ergebnis im geteilten Ergebnis-Cache. Die Verbindungen liegen in der echten Auth-DB (Tabelle
 * UserVerbindung) — angelegte Zeilen, Keys und Kennels raeumt `run()` wieder ab.
 */
import { createHash, randomBytes } from 'crypto';
import { format, inspect } from 'util';
import express from 'express';
import session from 'express-session';
import {
    Dog,
    type Anmeldung,
    type IBaseDogLaufKontext,
    type ILaufKontextEmpfaenger,
    type IVerbindung,
} from '@martinschmieschek/slopdogs-core';
import type { IKennelConfig, VmGlobalCapabilityContext } from '@martinschmieschek/slopdogs-core/runtime';
import type { IStore } from '../../store/IStore';
import type { KennelController } from '../../api/KennelController';
import { KennelRunHandler, type IKennelRunDeps } from '../../api/routes/KennelRunHandler';
import { VerbindungenRouteHandler } from '../../api/routes/VerbindungenRouteHandler';
import { VerbindenRouter } from '../../mcp/auth/verbindenRouter';
import { createAuthRouter } from '../../mcp/auth/router';
import { BetaKeys } from '../../mcp/auth/betaKeys';
import type { Client } from 'openid-client';
import { SameOriginGuard } from '../../mcp/auth/sameOriginGuard';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { getKeyTools } from '../../mcp/tools/keys';
import type { ToolDeps } from '../../mcp/tools/types';
import { KeyStoreService, MasterKeyring } from '../../services/KeyStoreService';
import { KeyRunState } from '../../services/keysCapability';
import { KennelCallCounter } from '../../services/KennelCallCounter';
import { LeadOutcome } from '../../services/LeadOutcome';
import { AnmeldungsKatalog } from '../../services/anmeldungen/AnmeldungsKatalog';
import { GOOGLE_ENDPUNKTE, GoogleOAuthKlient, VerbindungsFehler, type FetchFn } from '../../services/verbindungen/GoogleOAuth';
import { GoogleVerbindungen } from '../../services/verbindungen/GoogleVerbindungen';
import { VerbindungsStore } from '../../services/verbindungen/VerbindungsStore';
import { VerbindungsAblauf } from '../../services/verbindungen/VerbindungsAblauf';
import { KennelFingerprints } from '../../services/kennelCache/KennelFingerprint';
import { KennelResultCache } from '../../services/kennelCache/KennelResultCache';
import type { KennelResultEntry } from '../../services/kennelCache/KennelResultStore';
import type { IKennelStatsStore } from '../../store/IKennelStatsStore';
import { createPrismaAuthClient } from '../../store/createPrismaAuthClient';
import type { PrismaClient } from '../../store/generated/prisma-auth-client';
import { MiniHttp, type MiniReply } from './miniHttp';
import { TestKennels } from './testKennels';
import { MemoryKennelResultStore } from './kennelResultCacheTests';
import type { TestResultSink } from './packageCandidates';

export interface AnmeldungTestDeps {
    nodesStore: IStore;
    kennelsController: KennelController;
    /** Die Base-Dogs aus dem Boot — die Suite legt ihre Test-Dogs in eine Kopie dazu. */
    baseDogsMap: IKennelRunDeps['baseDogsMap'];
    toolDepsFor: (handler: KennelRunHandler) => ToolDeps;
}

// --- Test-Base-Dogs ---

const DRIVE_URL = 'https://www.googleapis.com/drive/v3/files?q=anm';
const DRIVE_DATEI = 'anm-datei-aus-drive.txt';

interface DriveErgebnis {
    nutzer: string | null;
    anonym: boolean;
    verbunden: boolean;
    dateien: string[] | null;
    persoenlich: boolean;
}

/** Die zuletzt einem AnmDriveDog gereichte Verbindung — ein Dog, der sie ueber seinen Lauf hinaus aufhebt. */
let aufgehobeneVerbindung: IVerbindung | null = null;

/** Verlangt eine Google-Verbindung mit drive.file und liest damit eine Dateiliste. */
class AnmDriveDog extends Dog<DriveErgebnis> implements ILaufKontextEmpfaenger {
    static readonly anmeldung: readonly Anmeldung[] = [{ art: 'google', rechte: ['drive.file'], wozu: 'Testdateien im Drive lesen' }];
    private kontext: IBaseDogLaufKontext | null = null;

    get name(): string {
        return 'AnmDriveDog';
    }
    get required() {
        return [];
    }
    get optional() {
        return [];
    }
    setLaufKontext(kontext: IBaseDogLaufKontext): void {
        this.kontext = kontext;
    }
    protected yieldCollectorFactory = async (): Promise<DriveErgebnis> => {
        const kontext = this.kontext;
        if (!kontext) throw new Error('kein Lauf-Kontext gesetzt');
        const verbindung = await kontext.verbindung('google');
        const basis = { nutzer: kontext.nutzerId, anonym: kontext.anonym };
        if (!verbindung) return { ...basis, verbunden: false, dateien: null, persoenlich: kontext.persoenlich };
        aufgehobeneVerbindung = verbindung;
        const res = await verbindung.fetch(DRIVE_URL);
        const json = (await res.json()) as { files?: Array<{ name?: unknown }> };
        return { ...basis, verbunden: true, dateien: (json.files ?? []).map((f) => String(f.name)), persoenlich: kontext.persoenlich };
    };
}

/** Verlangt einen API-Key unter dem Alias `testwetter`. */
class AnmWetterDog extends Dog<string> {
    static readonly anmeldung: readonly Anmeldung[] = [
        { art: 'apiKey', alias: 'testwetter', domains: ['api.example.com'], wozu: 'Testwetter abrufen' },
    ];
    get name(): string {
        return 'AnmWetterDog';
    }
    get required() {
        return [];
    }
    get optional() {
        return [];
    }
    protected yieldCollectorFactory = async () => 'wetter';
}

/** Ein alter Dog ohne Feld `anmeldung`. */
class AnmAlterDog extends Dog<string> {
    get name(): string {
        return 'AnmAlterDog';
    }
    get required() {
        return [];
    }
    get optional() {
        return [];
    }
    protected yieldCollectorFactory = async () => 'alt';
}

/** Nimmt den Lauf-Kontext, verlangt aber nichts — und fragt trotzdem nach Google. */
class AnmNeugierDog extends Dog<{ verbunden: boolean }> implements ILaufKontextEmpfaenger {
    private kontext: IBaseDogLaufKontext | null = null;
    get name(): string {
        return 'AnmNeugierDog';
    }
    get required() {
        return [];
    }
    get optional() {
        return [];
    }
    setLaufKontext(kontext: IBaseDogLaufKontext): void {
        this.kontext = kontext;
    }
    protected yieldCollectorFactory = async () => ({ verbunden: !!(await this.kontext?.verbindung('google')) });
}

// --- Google-Attrappe ---

interface Aufruf {
    url: string;
    method: string;
    headers: Headers;
    body: string;
    redirect: RequestInit['redirect'];
}

interface RohAntwort {
    status: number;
    json: Record<string, unknown>;
}

/** Alle vier Google-Endpunkte und Drive — zaehlt jeden Aufruf, gibt nur Test-Tokens aus und merkt sie sich alle. */
class GoogleAttrappe {
    static readonly SCOPE_VOLL = 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/drive.file';
    readonly aufrufe: Aufruf[] = [];
    /** Ersetzt die Standard-Antwort des Token-Endpunkts (eine Anfrage lang oder dauerhaft). */
    tokenAntwort: ((params: URLSearchParams) => RohAntwort) | null = null;
    tokenVerzoegerungMs = 0;
    widerrufStatus = 200;
    kontoMail = 'anm-konto@example.test';
    driveAntwort: () => Response = () => GoogleAttrappe.json({ files: [{ name: DRIVE_DATEI }] });
    letzterAccess = '';
    letzterRefresh = '';

    constructor(private readonly alleTokens: Set<string>) {}

    neuerAccess(): string {
        this.letzterAccess = `ya29.anm-access-${randomBytes(16).toString('hex')}`;
        this.alleTokens.add(this.letzterAccess);
        return this.letzterAccess;
    }

    neuerRefresh(): string {
        this.letzterRefresh = `1//anm-refresh-${randomBytes(16).toString('hex')}`;
        this.alleTokens.add(this.letzterRefresh);
        return this.letzterRefresh;
    }

    readonly fetch: FetchFn = async (url, init = {}) => {
        const aufruf: Aufruf = {
            url,
            method: (init.method ?? 'GET').toUpperCase(),
            headers: new Headers(init.headers),
            body: typeof init.body === 'string' ? init.body : '',
            redirect: init.redirect,
        };
        this.aufrufe.push(aufruf);
        if (url === GOOGLE_ENDPUNKTE.token) {
            if (this.tokenVerzoegerungMs > 0) await new Promise((resolve) => setTimeout(resolve, this.tokenVerzoegerungMs));
            const params = new URLSearchParams(aufruf.body);
            const antwort = this.tokenAntwort ? this.tokenAntwort(params) : this.standardToken(params);
            return GoogleAttrappe.json(antwort.json, antwort.status);
        }
        if (url === GOOGLE_ENDPUNKTE.widerruf) return new Response(null, { status: this.widerrufStatus });
        if (url === GOOGLE_ENDPUNKTE.nutzerinfo) return GoogleAttrappe.json({ sub: 'anm-sub', email: this.kontoMail });
        if (new URL(url).hostname === 'www.googleapis.com') return this.driveAntwort();
        throw new Error(`Attrappe: unerwartete Adresse ${url}`);
    };

    standardToken(params: URLSearchParams): RohAntwort {
        const basis = { access_token: this.neuerAccess(), expires_in: 3600, scope: GoogleAttrappe.SCOPE_VOLL, token_type: 'Bearer' };
        if (params.get('grant_type') === 'authorization_code')
            return { status: 200, json: { ...basis, refresh_token: this.neuerRefresh() } };
        return { status: 200, json: basis };
    }

    an(endpunkt: string): Aufruf[] {
        return this.aufrufe.filter((a) => a.url === endpunkt);
    }

    anDrive(): Aufruf[] {
        return this.aufrufe.filter((a) => a.url.startsWith('https://www.googleapis.com/'));
    }

    static json(body: unknown, status = 200): Response {
        return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }
}

/** Ein Satz Dienste fuer einen Test: Attrappe, OAuth-Klient, Store (echte DB), Verbindungen. */
class Welt {
    readonly attrappe: GoogleAttrappe;
    readonly oauth: GoogleOAuthKlient;
    readonly store: VerbindungsStore;
    readonly google: GoogleVerbindungen;

    /** Mit `ablauf` teilen auch Store und Verbindungen die Uhr `now` (verbundenSeit) — sonst nur die Verbindungen. */
    constructor(prisma: PrismaClient, keyring: MasterKeyring, alleTokens: Set<string>, now?: () => number, ablauf?: VerbindungsAblauf) {
        this.attrappe = new GoogleAttrappe(alleTokens);
        this.oauth = new GoogleOAuthKlient(
            {
                clientId: 'anm-client.apps.googleusercontent.com',
                clientSecret: 'anm-client-secret',
                redirectUri: `http://127.0.0.1${GoogleOAuthKlient.CALLBACK_PFAD}`,
            },
            this.attrappe.fetch,
        );
        this.store = new VerbindungsStore(prisma, keyring, ablauf && now ? now : undefined);
        this.google = new GoogleVerbindungen(this.store, this.oauth, {
            fetch: this.attrappe.fetch,
            ...(now ? { now } : {}),
            ...(ablauf ? { ablauf } : {}),
        });
    }

    /** Eine Verbindung direkt ablegen (ohne Callback); der Refresh-Token kommt aus der Attrappe. */
    async verbunden(userId: string, rechte: string[] = ['drive.file', 'openid', 'userinfo.email']): Promise<string> {
        const refreshToken = this.attrappe.neuerRefresh();
        await this.store.speichere(userId, 'google', { refreshToken, rechte, kontoMail: `${userId}@example.test` });
        return refreshToken;
    }
}

/** Ein Browser mit Cookie-Glas gegen einen MiniHttp; jede Antwort landet in der Leck-Pruefung. */
class Browser {
    private readonly cookies = new Map<string, string>();

    constructor(
        private readonly server: MiniHttp,
        private readonly ausgaben: string[],
    ) {}

    async request(method: string, path: string, user?: string, extra: Record<string, string> = {}): Promise<MiniReply> {
        const headers: Record<string, string> = { ...extra };
        if (user) headers[MiniHttp.USER] = user;
        if (this.cookies.size > 0) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
        const reply = await this.server.request(method, path, headers);
        for (const raw of [reply.headers['set-cookie'] ?? []].flat()) {
            const pair = raw.split(';')[0];
            const i = pair.indexOf('=');
            if (i > 0) this.cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
        }
        this.ausgaben.push(JSON.stringify(reply.headers), reply.body);
        return reply;
    }

    cookie(name: string): string | undefined {
        return this.cookies.get(name);
    }
}

/** Schreibt jede Konsolen-Zeile mit (und gibt sie weiter) — fuer die Pruefung, dass kein Token geloggt wurde. */
class KonsolenMitschnitt {
    static readonly METHODEN = ['log', 'info', 'warn', 'error', 'debug'] as const;
    readonly zeilen: string[] = [];
    private readonly originale = new Map<string, (...args: unknown[]) => void>();

    start(): void {
        const konsole = console as unknown as Record<string, (...args: unknown[]) => void>;
        for (const name of KonsolenMitschnitt.METHODEN) {
            const original = konsole[name];
            this.originale.set(name, original);
            konsole[name] = (...args: unknown[]) => {
                this.zeilen.push(format(...args));
                original.apply(console, args);
            };
        }
    }

    stop(): void {
        const konsole = console as unknown as Record<string, (...args: unknown[]) => void>;
        for (const [name, original] of this.originale) konsole[name] = original;
        this.originale.clear();
    }
}

/** Ein Ergebnis-Store, der mitschreibt, unter welchen Schluesseln abgelegt wurde. */
class MitschreibenderStore extends MemoryKennelResultStore {
    readonly abgelegt: string[] = [];

    async put(entry: KennelResultEntry, maxPerKennel: number): Promise<void> {
        this.abgelegt.push(entry.key);
        return super.put(entry, maxPerKennel);
    }
}

export class AnmeldungTests {
    static readonly PREFIX = 'anm-test-';
    static readonly LAUF = 'startup-anm-lauf';
    static readonly EDITOR = 'startup-anm-editor';
    static readonly FREMD = 'startup-anm-fremd';
    static readonly FREMD_OFFEN = 'startup-anm-fremd-offen';
    static readonly COMMUNITY = 'startup-anm-community';
    static readonly COMMUNITY_GEFROREN = 'startup-anm-community-gefroren';
    static readonly EDITOR_DOG = 'startup-anm-editor-dog';
    static readonly EIGEN = 'startup-anm-eigen';
    static readonly CACHE = 'startup-anm-cache';
    static readonly ALT = 'startup-anm-alt';
    static readonly NEUGIER = 'startup-anm-neugier';
    private static readonly KENNELS = [
        AnmeldungTests.LAUF,
        AnmeldungTests.EDITOR,
        AnmeldungTests.FREMD,
        AnmeldungTests.FREMD_OFFEN,
        AnmeldungTests.COMMUNITY,
        AnmeldungTests.COMMUNITY_GEFROREN,
        AnmeldungTests.EDITOR_DOG,
        AnmeldungTests.EIGEN,
        AnmeldungTests.CACHE,
        AnmeldungTests.ALT,
        AnmeldungTests.NEUGIER,
    ];
    private static readonly WETTER_SECRET = `anm-wetter-geheim-${randomBytes(8).toString('hex')}`;
    private static readonly NO_STATS = {
        incrementKennelCalls: async () => {},
        readKennelCallAggregates: async () => [],
        deleteKennelStats: async () => {},
    } as unknown as IKennelStatsStore;

    private readonly katalog = AnmeldungsKatalog.ausBaseDogs([new AnmDriveDog(), new AnmWetterDog(), new AnmAlterDog()], () => null);
    private readonly keyring = MasterKeyring.fromKeys({ 1: randomBytes(32) });
    private readonly sessionSecret = randomBytes(32).toString('hex');
    private readonly baseDogs: IKennelRunDeps['baseDogsMap'];
    /** Jeder Token, den eine Attrappe ausgegeben hat, und das Key-Geheimnis. */
    private readonly alleTokens = new Set<string>([AnmeldungTests.WETTER_SECRET]);
    /** Jede HTTP-Antwort (Kopfzeilen und Rumpf) und jede Werkzeug-Antwort dieser Suite. */
    private readonly ausgaben: string[] = [];
    private readonly mitschnitt = new KonsolenMitschnitt();
    private prisma!: PrismaClient;
    private keyStore!: KeyStoreService;

    constructor(
        private readonly addResult: TestResultSink,
        private readonly deps: AnmeldungTestDeps,
    ) {
        this.baseDogs = new Map(deps.baseDogsMap);
        for (const cls of [AnmDriveDog, AnmWetterDog, AnmAlterDog, AnmNeugierDog]) this.baseDogs.set(cls.name, cls);
    }

    async run(): Promise<void> {
        const kennels = new TestKennels(this.deps.nodesStore, this.deps.kennelsController);
        try {
            this.prisma = createPrismaAuthClient();
            this.keyStore = new KeyStoreService(this.prisma, this.keyring);
            await this.aufraeumen();
        } catch (error) {
            this.addResult('Anmeldung: Auth-DB mit Tabelle UserVerbindung erreichbar', false, String(error));
            await this.prisma?.$disconnect().catch(() => undefined);
            return;
        }
        this.mitschnitt.start();
        try {
            await kennels.removeLeftovers(AnmeldungTests.KENNELS);
            await this.check('Anmeldung: Katalog aus static anmeldung (google + apiKey, alter Dog ohne Feld faellt weg)', () =>
                this.katalogFall(),
            );
            await this.check('Anmeldung: GET /api/anmeldungen anonym ohne Stand, angemeldet erfuellt je Verbindung/Key', () =>
                this.anmeldungenFall(),
            );
            await this.check('Anmeldung: Verbinden-Start nur angemeldet, PKCE S256 + offline + consent, Rechte nur aus Katalog', () =>
                this.startFall(),
            );
            await this.check('Anmeldung: Callback Erfolg — PKCE-Verifier passt, Zeile verschluesselt, kein Klartext-Token', () =>
                this.callbackErfolgFall(),
            );
            await this.check('Anmeldung: Callback state falsch, state einmalig, fremder Nutzer — nichts gespeichert', () =>
                this.callbackStateFall(),
            );
            await this.check('Anmeldung: Callback ohne Refresh-Token oder ohne drive.file — nichts gespeichert, widerrufen', () =>
                this.callbackUnvollstaendigFall(),
            );
            await this.check(
                'Anmeldung: Verbindungsobjekt nur https auf Google-Hosts, Bearer vom Server, keine Umleitung, im Lauf nur lesen',
                () => this.verbindungsobjektFall(),
            );
            await this.check('Anmeldung: Access-Token im RAM, eine Erneuerung fuer gleichzeitige Aufrufe, invalid_grant', () =>
                this.accessTokenFall(),
            );
            await this.check('Anmeldung: Kennel-Lauf gibt nur dem Besitzer/Editor die eigene Verbindung, nie Rueckgriff', () =>
                this.kennelLaufFall(kennels),
            );
            await this.check(
                'Anmeldung: Verbindung nur, wenn jeder eigene Dog vom Ausfuehrenden selbst stammt (Editor-Dog, gefroren)',
                () => this.nurEigeneDogsFall(kennels),
            );
            await this.check('Anmeldung: persoenlicher Lauf nur im Scope des Nutzers, Klasse persoenlich (anmeldung: google)', () =>
                this.cacheFall(kennels),
            );
            await this.check('Anmeldung: Trennen widerruft, loescht Zeile und RAM; Widerruf-Fehler, anonym 401, Origin null 403', () =>
                this.trennenFall(),
            );
            await this.check('Anmeldung: alte Dogs laufen mit Verbindungs-Anbieter unveraendert', () => this.alteDogsFall(kennels));
            await this.check('Anmeldung: Login gibt eine neue Session-ID, die alte gilt nicht mehr, returnTo bleibt', () =>
                this.loginSessionFall(),
            );
            await this.check('Anmeldung: Rotation des Master-Keys schluesselt UserVerbindung um, Unlesbares bleibt', () =>
                this.rotationFall(),
            );
            await this.check('Anmeldung: Konto vergessen loescht alle Verbindungen, widerruft best effort', () => this.vergissNutzerFall());
            await this.check('Anmeldung: Ablauf-Vorwarnung 24 h vor dem Ablauf, nie bei gueltigTage 0, Env-Wert ungueltig = 7', () =>
                this.ablaufRegelFall(),
            );
            await this.check('Anmeldung: Neu-Verbinden setzt verbundenSeit zurueck, Hinweis danach nicht mehr faellig', () =>
                this.ablaufZuruecksetzenFall(),
            );
            await this.check(
                'Anmeldung: GET /api/anmeldungen und list_keys tragen verbundenSeit, laeuftVoraussichtlichAb, ablaufHinweis',
                () => this.ablaufAnzeigeFall(),
            );
            // Zuletzt: alle Antworten und Log-Zeilen der Suite liegen vor.
            await this.check('Anmeldung: kein Token in REST, list_keys, Redirect, Log oder Verbindungsobjekt', () => this.leckFall());
        } finally {
            this.mitschnitt.stop();
            await kennels.cleanup();
            if (this.prisma) {
                await this.aufraeumen().catch(() => undefined);
                await this.prisma.$disconnect().catch(() => undefined);
            }
        }
    }

    private async check(name: string, fall: () => Promise<void>): Promise<void> {
        try {
            await fall();
            this.addResult(name, true);
        } catch (error) {
            this.addResult(name, false, String(error));
        }
    }

    private async aufraeumen(): Promise<void> {
        await this.prisma.userVerbindung.deleteMany({ where: { userId: { startsWith: AnmeldungTests.PREFIX } } });
        await this.prisma.userKey.deleteMany({ where: { ownerId: { startsWith: AnmeldungTests.PREFIX } } });
        await this.prisma.user.deleteMany({ where: { googleSub: { startsWith: AnmeldungTests.PREFIX } } });
    }

    // --- 1. Katalog ---

    private async katalogFall(): Promise<void> {
        const liste = this.katalog.anforderungen;
        if (liste.length !== 2) throw new Error(`${liste.length} Anforderungen statt 2: ${JSON.stringify(liste)}`);
        const [google, key] = liste;
        if (google.art !== 'google' || JSON.stringify(google.rechte) !== '["drive.file"]')
            throw new Error(`google-Anforderung: ${JSON.stringify(google)}`);
        const vonGoogle = google.verlangtVon;
        if (vonGoogle.length !== 1 || vonGoogle[0].dog !== 'AnmDriveDog' || vonGoogle[0].paket !== null || !vonGoogle[0].wozu)
            throw new Error(`google verlangtVon: ${JSON.stringify(vonGoogle)}`);
        if (key.art !== 'apiKey' || key.alias !== 'testwetter' || JSON.stringify(key.domains) !== '["api.example.com"]')
            throw new Error(`apiKey-Anforderung: ${JSON.stringify(key)}`);
        if (key.verlangtVon.length !== 1 || key.verlangtVon[0].dog !== 'AnmWetterDog')
            throw new Error(`apiKey verlangtVon: ${JSON.stringify(key.verlangtVon)}`);
        if (JSON.stringify(this.katalog.googleRechte) !== '["drive.file"]') throw new Error(`googleRechte: ${this.katalog.googleRechte}`);
        if (this.katalog.verlangtVonAlias('testwetter')[0]?.dog !== 'AnmWetterDog') throw new Error('verlangtVonAlias(testwetter) leer');
        if (this.katalog.verlangtVonAlias('unbekannt').length !== 0) throw new Error('verlangtVonAlias(unbekannt) nicht leer');
        const leer = AnmeldungsKatalog.ausBaseDogs([new AnmAlterDog(), new AnmNeugierDog()], () => null);
        if (leer.anforderungen.length !== 0 || leer.googleRechte.length !== 0) throw new Error('Dogs ohne Feld erzeugen Anforderungen');
    }

    // --- 2. GET /api/anmeldungen ---

    private async anmeldungenFall(): Promise<void> {
        const welt = this.welt();
        const [leer, voll, ohneDrive] = ['2-leer', '2-voll', '2-ohne-drive'].map((s) => AnmeldungTests.PREFIX + s);
        await this.keyStore.set(voll, { alias: 'testwetter', secret: AnmeldungTests.WETTER_SECRET, allowedDomains: ['api.example.com'] });
        await welt.verbunden(voll);
        await welt.verbunden(ohneDrive, ['openid', 'userinfo.email']);

        await this.mitServer(welt, async (browser) => {
            const lies = async (user?: string) => {
                const reply = await browser.request('GET', '/api/anmeldungen', user);
                if (reply.status !== 200)
                    throw new Error(`/api/anmeldungen ${user ?? 'anonym'}: ${reply.status} ${reply.body.slice(0, 160)}`);
                return JSON.parse(reply.body) as {
                    angemeldet: boolean;
                    anforderungen: Array<Record<string, unknown>>;
                    google: Record<string, unknown>;
                };
            };
            const anonym = await lies();
            if (anonym.angemeldet !== false || anonym.anforderungen.length !== 2) throw new Error(`anonym: ${JSON.stringify(anonym)}`);
            for (const a of anonym.anforderungen) {
                for (const feld of ['erfuellt', 'fehlendeRechte', 'kontoMail', 'fehlendeDomains'])
                    if (feld in a) throw new Error(`anonym traegt ${feld}: ${JSON.stringify(a)}`);
            }
            if ('verbindung' in anonym.google) throw new Error(`anonym traegt google.verbindung: ${JSON.stringify(anonym.google)}`);
            if (anonym.google.verfuegbar !== true) throw new Error(`google.verfuegbar: ${String(anonym.google.verfuegbar)}`);

            const stand = (antwort: Awaited<ReturnType<typeof lies>>, art: string) => {
                const a = antwort.anforderungen.find((x) => x.art === art);
                if (!a) throw new Error(`Anforderung ${art} fehlt`);
                return a;
            };
            const ohne = await lies(leer);
            if (stand(ohne, 'google').erfuellt !== false || JSON.stringify(stand(ohne, 'google').fehlendeRechte) !== '["drive.file"]')
                throw new Error(`ohne Verbindung: ${JSON.stringify(stand(ohne, 'google'))}`);
            if (stand(ohne, 'apiKey').erfuellt !== false) throw new Error(`ohne Key: ${JSON.stringify(stand(ohne, 'apiKey'))}`);

            const mit = await lies(voll);
            const g = stand(mit, 'google');
            if (g.erfuellt !== true || JSON.stringify(g.fehlendeRechte) !== '[]' || g.kontoMail !== `${voll}@example.test`)
                throw new Error(`mit Verbindung: ${JSON.stringify(g)}`);
            if (stand(mit, 'apiKey').erfuellt !== true) throw new Error(`mit Key: ${JSON.stringify(stand(mit, 'apiKey'))}`);
            if ((mit.google.verbindung as { verbunden?: unknown } | undefined)?.verbunden !== true)
                throw new Error(`google.verbindung: ${JSON.stringify(mit.google)}`);

            const teil = stand(await lies(ohneDrive), 'google');
            if (teil.erfuellt !== false || JSON.stringify(teil.fehlendeRechte) !== '["drive.file"]')
                throw new Error(`Verbindung ohne drive.file: ${JSON.stringify(teil)}`);
        });
    }

    // --- 3. Verbinden-Start ---

    private async startFall(): Promise<void> {
        const welt = this.welt();
        const user = `${AnmeldungTests.PREFIX}3`;
        await this.mitServer(welt, async (browser) => {
            const breiter = encodeURIComponent('https://www.googleapis.com/auth/drive https://mail.google.com/');
            const start = await browser.request('GET', `/auth/verbinden/google?scope=${breiter}&rechte=drive`, user);
            if (start.status !== 302) throw new Error(`Start angemeldet: ${start.status}`);
            const ziel = new URL(String(start.headers.location));
            if (ziel.origin + ziel.pathname !== GOOGLE_ENDPUNKTE.autorisieren) throw new Error(`Ziel: ${ziel.origin}${ziel.pathname}`);
            const p = ziel.searchParams;
            const erwartet: Record<string, string> = {
                access_type: 'offline',
                prompt: 'consent',
                include_granted_scopes: 'true',
                code_challenge_method: 'S256',
                response_type: 'code',
                client_id: 'anm-client.apps.googleusercontent.com',
                redirect_uri: `http://127.0.0.1${GoogleOAuthKlient.CALLBACK_PFAD}`,
                scope: 'openid email https://www.googleapis.com/auth/drive.file',
            };
            for (const [name, wert] of Object.entries(erwartet))
                if (p.get(name) !== wert) throw new Error(`${name}=${String(p.get(name))} statt ${wert}`);
            if (!/^[A-Za-z0-9_-]{16,}$/.test(p.get('state') ?? '')) throw new Error(`state: ${String(p.get('state'))}`);
            if (!/^[A-Za-z0-9_-]{43}$/.test(p.get('code_challenge') ?? ''))
                throw new Error(`code_challenge: ${String(p.get('code_challenge'))}`);
            if (welt.attrappe.aufrufe.length !== 0) throw new Error('Start hat Google aufgerufen');

            const anonym = await browser.request('GET', `/auth/verbinden/google?returnTo=${encodeURIComponent('//evil.example/x')}`);
            const ort = String(anonym.headers.location ?? '');
            if (anonym.status !== 302 || !ort.startsWith('/auth/google/login?returnTo='))
                throw new Error(`Start anonym: ${anonym.status} ${ort}`);
            const zurueck = new URL(ort, 'http://x').searchParams.get('returnTo') ?? '';
            if (!zurueck.startsWith('/auth/verbinden/google?')) throw new Error(`anonym returnTo: ${zurueck}`);
            if (new URL(zurueck, 'http://x').searchParams.get('returnTo') !== VerbindenRouter.STANDARD_ZIEL)
                throw new Error(`offener Redirect durchgelassen: ${zurueck}`);
        });
        const offen = [
            '/.//evil.example',
            '/a/..//evil.example',
            '/' + '\\' + 'evil.example',
            'https://evil.example/',
            '//evil.example',
            '/%2e//evil.example',
        ];
        for (const roh of offen)
            if (VerbindenRouter.sicheresZiel(roh) !== VerbindenRouter.STANDARD_ZIEL)
                throw new Error(`offener Redirect ${roh} -> ${VerbindenRouter.sicheresZiel(roh)}`);
        if (VerbindenRouter.sicheresZiel('/kennels?x=1#y') !== '/kennels?x=1#y') throw new Error('eigener Pfad nicht durchgelassen');
        await this.mitServer(welt, async (browser) => {
            const start = await browser.request('GET', `/auth/verbinden/google?returnTo=${encodeURIComponent('/.//evil.example')}`, user);
            if (start.status !== 302) throw new Error(`Start mit /.//: ${start.status}`);
            const state = new URL(String(start.headers.location)).searchParams.get('state') ?? '';
            const reply = await this.callback(browser, user, state, 'anm-code-3');
            const ort = String(reply.headers.location ?? '');
            if (!ort.startsWith(VerbindenRouter.STANDARD_ZIEL)) throw new Error(`Callback nach /.//: ${ort}`);
        });
    }

    // --- 4. Callback Erfolg ---

    private async callbackErfolgFall(): Promise<void> {
        const welt = this.welt();
        const user = `${AnmeldungTests.PREFIX}4`;
        await this.mitServer(welt, async (browser) => {
            const start = await this.beginne(browser, user);
            const reply = await this.callback(browser, user, start.state, 'anm-code-4');
            if (reply.status !== 303 || AnmeldungTests.parameter(reply, 'verbunden') !== 'google')
                throw new Error(`Callback: ${reply.status} ${String(reply.headers.location)}`);
            if (!String(reply.headers.location).startsWith('/account?')) throw new Error(`Ziel: ${String(reply.headers.location)}`);

            const tausch = welt.attrappe.an(GOOGLE_ENDPUNKTE.token);
            if (tausch.length !== 1) throw new Error(`${tausch.length} Token-Aufrufe`);
            const p = new URLSearchParams(tausch[0].body);
            if (p.get('grant_type') !== 'authorization_code' || p.get('code') !== 'anm-code-4')
                throw new Error(`Tausch: grant ${String(p.get('grant_type'))}, code ${String(p.get('code'))}`);
            const verifier = p.get('code_verifier') ?? '';
            if (!verifier) throw new Error('code_verifier fehlt');
            if (createHash('sha256').update(verifier).digest('base64url') !== start.challenge)
                throw new Error('code_verifier passt nicht zur code_challenge (S256)');
            if (p.get('redirect_uri') !== `http://127.0.0.1${GoogleOAuthKlient.CALLBACK_PFAD}`) throw new Error('redirect_uri im Tausch');
            if (tausch[0].redirect !== 'error') throw new Error(`Token-Aufruf folgt Umleitungen: ${String(tausch[0].redirect)}`);
            if (welt.attrappe.an(GOOGLE_ENDPUNKTE.nutzerinfo).length !== 1) throw new Error('Konto-Mail nicht geholt');

            const refresh = welt.attrappe.letzterRefresh;
            const zeile = await this.zeile(user);
            if (!zeile) throw new Error('keine Zeile in UserVerbindung');
            if (zeile.ciphertext === refresh) throw new Error('ciphertext ist der Refresh-Token');
            for (const [spalte, wert] of Object.entries(zeile))
                if (String(wert).includes(refresh)) throw new Error(`Refresh-Token im Klartext in Spalte ${spalte}`);
            if (!zeile.rechte.split(',').includes('drive.file') || zeile.kontoMail !== welt.attrappe.kontoMail)
                throw new Error(`Zeile: rechte ${zeile.rechte}, kontoMail ${String(zeile.kontoMail)}`);
            if ((await welt.store.refreshTokenVon(user, 'google')) !== refresh) throw new Error('Entschluesseln liefert anderen Token');
            // AAD: das Chiffrat gehoert genau diesem Nutzer — in einer fremden Zeile ist es unlesbar.
            const fremd = `${AnmeldungTests.PREFIX}4-fremd`;
            await this.prisma.userVerbindung.create({
                data: { ...zeile, id: undefined, userId: fremd, createdAt: undefined, lastUsedAt: null },
            });
            const geklaut = await welt.store.refreshTokenVon(fremd, 'google').then(
                () => 'gelesen',
                (err: unknown) => (err instanceof VerbindungsFehler ? err.code : String(err)),
            );
            if (geklaut !== 'verbindung_unlesbar') throw new Error(`kopiertes Chiffrat in fremder Zeile: ${geklaut}`);
        });
    }

    // --- 5. Callback state / einmalig / Nutzer ---

    private async callbackStateFall(): Promise<void> {
        const welt = this.welt();
        const [a, b, c, d] = ['5-a', '5-b', '5-c', '5-d'].map((s) => AnmeldungTests.PREFIX + s);
        await this.mitServer(welt, async (browser) => {
            await this.beginne(browser, a);
            const falsch = await this.callback(browser, a, 'falscher-state-0123456789', 'anm-code-5a');
            if (AnmeldungTests.parameter(falsch, 'verbindungsfehler') !== 'state_ungueltig')
                throw new Error(`falscher state: ${falsch.status} ${String(falsch.headers.location)}`);
            if (welt.attrappe.an(GOOGLE_ENDPUNKTE.token).length !== 0) throw new Error('falscher state: Token-Endpunkt gerufen');
            if (await this.zeile(a)) throw new Error('falscher state: Zeile gespeichert');
        });
        await this.mitServer(welt, async (browser) => {
            const start = await this.beginne(browser, b);
            const erst = await this.callback(browser, b, start.state, 'anm-code-5b');
            if (AnmeldungTests.parameter(erst, 'verbunden') !== 'google')
                throw new Error(`erster Callback: ${String(erst.headers.location)}`);
            const nochmal = await this.callback(browser, b, start.state, 'anm-code-5b');
            if (AnmeldungTests.parameter(nochmal, 'verbindungsfehler') !== 'sitzung_abgelaufen')
                throw new Error(`zweiter Callback: ${String(nochmal.headers.location)}`);
            if (welt.attrappe.an(GOOGLE_ENDPUNKTE.token).length !== 1) throw new Error('zweiter Callback hat erneut getauscht');
        });
        await this.mitServer(welt, async (browser) => {
            const vorher = welt.attrappe.an(GOOGLE_ENDPUNKTE.token).length;
            const start = await this.beginne(browser, c);
            const reply = await this.callback(browser, d, start.state, 'anm-code-5c');
            if (AnmeldungTests.parameter(reply, 'verbindungsfehler') !== 'falscher_nutzer')
                throw new Error(`fremder Nutzer: ${String(reply.headers.location)}`);
            if (welt.attrappe.an(GOOGLE_ENDPUNKTE.token).length !== vorher) throw new Error('fremder Nutzer: Token-Endpunkt gerufen');
            if ((await this.zeile(c)) || (await this.zeile(d))) throw new Error('fremder Nutzer: Zeile gespeichert');
        });
    }

    // --- 6. Callback unvollstaendig ---

    private async callbackUnvollstaendigFall(): Promise<void> {
        const welt = this.welt();
        const [ohneRefresh, ohneRecht] = ['6-ohne-refresh', '6-ohne-recht'].map((s) => AnmeldungTests.PREFIX + s);
        await this.mitServer(welt, async (browser) => {
            welt.attrappe.tokenAntwort = () => ({
                status: 200,
                json: { access_token: welt.attrappe.neuerAccess(), expires_in: 3600, scope: GoogleAttrappe.SCOPE_VOLL },
            });
            const start = await this.beginne(browser, ohneRefresh);
            const reply = await this.callback(browser, ohneRefresh, start.state, 'anm-code-6a');
            if (AnmeldungTests.parameter(reply, 'verbindungsfehler') !== 'kein_refresh_token')
                throw new Error(`ohne Refresh-Token: ${String(reply.headers.location)}`);
            if (await this.zeile(ohneRefresh)) throw new Error('ohne Refresh-Token: Zeile gespeichert');
            const widerruf = welt.attrappe.an(GOOGLE_ENDPUNKTE.widerruf);
            if (widerruf.length !== 1 || new URLSearchParams(widerruf[0].body).get('token') !== welt.attrappe.letzterAccess)
                throw new Error(`ohne Refresh-Token: ${widerruf.length} Widerrufe`);
        });
        await this.mitServer(welt, async (browser) => {
            welt.attrappe.tokenAntwort = () => ({
                status: 200,
                json: {
                    access_token: welt.attrappe.neuerAccess(),
                    refresh_token: welt.attrappe.neuerRefresh(),
                    expires_in: 3600,
                    scope: 'openid https://www.googleapis.com/auth/userinfo.email',
                },
            });
            const start = await this.beginne(browser, ohneRecht);
            const reply = await this.callback(browser, ohneRecht, start.state, 'anm-code-6b');
            if (AnmeldungTests.parameter(reply, 'verbindungsfehler') !== 'rechte_fehlen')
                throw new Error(`ohne drive.file: ${String(reply.headers.location)}`);
            if (await this.zeile(ohneRecht)) throw new Error('ohne drive.file: Zeile gespeichert');
            const widerruf = welt.attrappe.an(GOOGLE_ENDPUNKTE.widerruf);
            if (widerruf.length !== 2 || new URLSearchParams(widerruf[1].body).get('token') !== welt.attrappe.letzterRefresh)
                throw new Error(`ohne drive.file: Refresh-Token nicht widerrufen (${widerruf.length})`);
        });
        // Besteht schon eine Verbindung, traefe ein Widerruf den kombinierten Grant (include_granted_scopes): nichts widerrufen.
        const bestehend = `${AnmeldungTests.PREFIX}6-bestehend`;
        await welt.verbunden(bestehend);
        const vorher = await this.zeile(bestehend);
        await this.mitServer(welt, async (browser) => {
            const widerrufeVorher = welt.attrappe.an(GOOGLE_ENDPUNKTE.widerruf).length;
            const start = await this.beginne(browser, bestehend);
            const reply = await this.callback(browser, bestehend, start.state, 'anm-code-6c');
            if (AnmeldungTests.parameter(reply, 'verbindungsfehler') !== 'rechte_fehlen')
                throw new Error(`bestehend ohne drive.file: ${String(reply.headers.location)}`);
            if (welt.attrappe.an(GOOGLE_ENDPUNKTE.widerruf).length !== widerrufeVorher)
                throw new Error('bestehende Verbindung: Grant widerrufen');
            const nachher = await this.zeile(bestehend);
            if (!nachher || !vorher || nachher.ciphertext !== vorher.ciphertext) throw new Error('bestehende Verbindung veraendert');
        });
    }

    // --- 8. Verbindungsobjekt ---

    private async verbindungsobjektFall(): Promise<void> {
        const welt = this.welt();
        const user = `${AnmeldungTests.PREFIX}8`;
        await welt.verbunden(user);
        const anfrage = { art: 'google' as const, rechte: ['drive.file'], dog: 'AnmDriveDog' };
        if (await welt.google.anbieterFuer(user, () => false, null).verbindung(anfrage)) throw new Error('ohne Freigabe: Verbindung');
        if (await welt.google.anbieterFuer(user, () => true, null).verbindung({ ...anfrage, rechte: ['drive'] }))
            throw new Error('fehlendes Recht: Verbindung');
        if (await welt.google.anbieterFuer(null, () => true, null).verbindung(anfrage)) throw new Error('anonym: Verbindung');
        const lauf = new KeyRunState();
        const verbindung = await welt.google.anbieterFuer(user, () => true, lauf).verbindung(anfrage);
        if (!verbindung) throw new Error('Besitzer mit Freigabe: keine Verbindung');

        const abgelehnt: Array<[string, string]> = [
            ['https://evil.example/', 'host_abgelehnt'],
            ['https://www.googleapis.com.evil.example/drive/v3/files', 'host_abgelehnt'],
            ['http://www.googleapis.com/drive/v3/files', 'nur_https'],
            ['https://www.googleapis.com:8443/drive/v3/files', 'host_abgelehnt'],
            ['https://user:pw@www.googleapis.com/drive/v3/files', 'adresse_ungueltig'],
            ['kein-url', 'adresse_ungueltig'],
        ];
        for (const [url, code] of abgelehnt) {
            const fehler = await verbindung.fetch(url).then(
                () => 'durchgelassen',
                (err: unknown) => (err instanceof VerbindungsFehler ? err.code : `fremder Fehler: ${String(err)}`),
            );
            if (fehler !== code) throw new Error(`${url}: ${fehler} statt ${code}`);
        }
        if (welt.attrappe.aufrufe.length !== 0)
            throw new Error(
                `abgelehnte Adressen haben ${welt.attrappe.aufrufe.length} Aufrufe ausgeloest (${welt.attrappe.aufrufe[0]?.url})`,
            );

        const antwort = await verbindung.fetch(DRIVE_URL, {
            headers: { Authorization: 'Bearer vom-dog-gesetzt', Cookie: 'sid=dog', 'x-anm': '1' },
            redirect: 'follow',
        } as RequestInit);
        if (antwort.status !== 200) throw new Error(`erlaubter Aufruf: ${antwort.status}`);
        const access = welt.attrappe.letzterAccess;
        const drive = welt.attrappe.anDrive();
        if (drive.length !== 1) throw new Error(`${drive.length} Drive-Aufrufe`);
        if (drive[0].headers.get('authorization') !== `Bearer ${access}`)
            throw new Error('Authorization ist nicht der Bearer des Servers (Dog-Kopf nicht ueberschrieben)');
        if (drive[0].headers.get('cookie') !== null) throw new Error('Cookie des Dogs durchgereicht');
        if (drive[0].headers.get('x-anm') !== '1') throw new Error('eigene Kopfzeile des Dogs verloren');
        if (drive[0].redirect !== 'manual') throw new Error(`redirect ${String(drive[0].redirect)} statt manual`);
        if (lauf.scrubText(`x ${access} y`).includes(access)) throw new Error('Access-Token nicht im Scrub des Laufs');

        welt.attrappe.driveAntwort = () => new Response(null, { status: 302, headers: { location: 'https://evil.example/fang' } });
        const umleitung = await verbindung.fetch(DRIVE_URL).then(
            () => 'durchgelassen',
            (err: unknown) => (err instanceof VerbindungsFehler ? err.code : String(err)),
        );
        if (umleitung !== 'weiterleitung_abgelehnt') throw new Error(`302: ${umleitung}`);
        welt.attrappe.driveAntwort = () => new Response(null, { status: 301, headers: { location: '/drive/v3/anderswo' } });
        const relativ = await verbindung.fetch(DRIVE_URL).then(
            () => 'durchgelassen',
            (err: unknown) => (err instanceof VerbindungsFehler ? err.code : String(err)),
        );
        if (relativ !== 'weiterleitung_abgelehnt') throw new Error(`301 relativ: ${relativ}`);
        // 308 ohne Location ist bei resumable Uploads eine Fortschrittsmeldung, keine Umleitung.
        welt.attrappe.driveAntwort = () => new Response(null, { status: 308, headers: { range: 'bytes=0-99' } });
        const fortschritt = await verbindung.fetch(DRIVE_URL);
        if (fortschritt.status !== 308 || fortschritt.headers.get('range') !== 'bytes=0-99')
            throw new Error(`308 ohne Location: ${fortschritt.status}`);
        // Im Kennel-Lauf nur lesen: jede schreibende Methode scheitert vor dem Aufruf.
        const vorSchreiben = welt.attrappe.aufrufe.length;
        for (const method of ['PUT', 'POST', 'PATCH', 'DELETE', 'put']) {
            const code = await verbindung.fetch(DRIVE_URL, { method }).then(
                () => 'durchgelassen',
                (err: unknown) => (err instanceof VerbindungsFehler ? err.code : String(err)),
            );
            if (code !== 'nur_lesen') throw new Error(`${method} im Lauf: ${code}`);
        }
        if (welt.attrappe.aufrufe.length !== vorSchreiben) throw new Error('schreibende Methode im Lauf hat Google erreicht');
        // Die direkte Verbindung (Server-Wege mit eigener Anmeldung) darf schreiben.
        const direkt = await welt.google.direkteVerbindung(user, ['drive.file']);
        const hoch = await direkt.fetch(DRIVE_URL, { method: 'PUT' });
        if (hoch.status !== 308) throw new Error(`direkte Verbindung PUT: ${hoch.status}`);
        if (welt.attrappe.aufrufe.some((a) => a.url.includes('evil.example'))) throw new Error('Umleitung verfolgt');
    }

    // --- 9. Access-Token im RAM ---

    private async accessTokenFall(): Promise<void> {
        let jetzt = Date.now();
        const welt = this.welt(() => jetzt);
        const user = `${AnmeldungTests.PREFIX}9`;
        const refresh = await welt.verbunden(user);
        welt.attrappe.tokenVerzoegerungMs = 30;
        const [eins, zwei] = await Promise.all([welt.google.accessToken(user), welt.google.accessToken(user)]);
        const erneuert = welt.attrappe.an(GOOGLE_ENDPUNKTE.token);
        if (erneuert.length !== 1) throw new Error(`gleichzeitig: ${erneuert.length} Token-Aufrufe statt 1`);
        const p = new URLSearchParams(erneuert[0].body);
        if (p.get('grant_type') !== 'refresh_token' || p.get('refresh_token') !== refresh)
            throw new Error(`Erneuerung: grant ${String(p.get('grant_type'))}, Refresh-Token ${p.get('refresh_token') === refresh}`);
        if (eins !== zwei || eins !== welt.attrappe.letzterAccess) throw new Error('gleichzeitige Aufrufe: verschiedene Tokens');

        jetzt += 60_000;
        if ((await welt.google.accessToken(user)) !== eins || welt.attrappe.an(GOOGLE_ENDPUNKTE.token).length !== 1)
            throw new Error('Cache-Treffer hat erneuert');

        jetzt += 3600 * 1000;
        const neu = await welt.google.accessToken(user);
        if (neu === eins || welt.attrappe.an(GOOGLE_ENDPUNKTE.token).length !== 2) throw new Error('nach Ablauf nicht erneuert');

        jetzt += 3600 * 1000;
        welt.attrappe.tokenAntwort = () => ({ status: 400, json: { error: 'invalid_grant', error_description: `bad ${refresh}` } });
        const fehler = await welt.google.accessToken(user).then(
            () => null,
            (err: unknown) => err,
        );
        if (!(fehler instanceof VerbindungsFehler) || fehler.code !== 'verbindung_ungueltig' || fehler.status !== 401)
            throw new Error(`invalid_grant: ${String(fehler)}`);
        if (fehler.message.includes(refresh) || String(fehler.stack).includes(refresh)) throw new Error('invalid_grant: Token im Fehler');
    }

    // --- 10. Kennel-Lauf ---

    private async kennelLaufFall(kennels: TestKennels): Promise<void> {
        const welt = this.welt();
        const [a, b, c, e] = ['10-a', '10-b', '10-c', '10-e'].map((s) => AnmeldungTests.PREFIX + s);
        const refreshA = await welt.verbunden(a);
        await welt.verbunden(c);
        const refreshE = await welt.verbunden(e);
        await kennels.kennel({ id: AnmeldungTests.LAUF, dogIds: ['base:AnmDriveDog'], visibility: 'public', ownerId: a });
        await kennels.kennel({ id: AnmeldungTests.EDITOR, dogIds: ['base:AnmDriveDog'], visibility: 'public', ownerId: a, editors: [e] });
        const fremderDog = await kennels.codeDog('AnmFremdRunOnly', 'return "nur ausfuehren";', {
            visibility: 'run-only',
            ownerId: `${AnmeldungTests.PREFIX}10-x`,
        });
        await kennels.kennel({
            id: AnmeldungTests.FREMD,
            dogIds: ['base:AnmDriveDog', fremderDog.lineageId],
            visibility: 'public',
            ownerId: a,
        });
        // Lesbar, aber nicht von eigener Hand: ein oeffentlicher Dog eines Fremden und ein Community-Dog ohne Besitzer (nicht eingefroren).
        const fremdOffen = await kennels.codeDog('AnmFremdOffen', 'return "fremd, aber lesbar";', {
            visibility: 'public',
            ownerId: `${AnmeldungTests.PREFIX}10-y`,
        });
        await kennels.kennel({
            id: AnmeldungTests.FREMD_OFFEN,
            dogIds: ['base:AnmDriveDog', fremdOffen.lineageId],
            visibility: 'public',
            ownerId: a,
        });
        const community = await kennels.codeDog('AnmCommunity', 'return "von allen";', { visibility: 'public', ownerId: null });
        await kennels.kennel({
            id: AnmeldungTests.COMMUNITY,
            dogIds: ['base:AnmDriveDog', community.lineageId],
            visibility: 'public',
            ownerId: a,
        });
        const handler = this.handler(welt.google);

        const besitzer = await this.lauf(handler, AnmeldungTests.LAUF, a);
        if (!besitzer.ergebnis?.verbunden || JSON.stringify(besitzer.ergebnis.dateien) !== JSON.stringify([DRIVE_DATEI]))
            throw new Error(`Besitzer: ${JSON.stringify(besitzer.ergebnis)}`);
        if (!besitzer.persoenlich.includes('verbindung:google')) throw new Error(`Besitzer: personalUses ${besitzer.persoenlich}`);
        const tausch = welt.attrappe.an(GOOGLE_ENDPUNKTE.token);
        if (tausch.length !== 1 || new URLSearchParams(tausch[0].body).get('refresh_token') !== refreshA)
            throw new Error('Besitzer: nicht mit dem eigenen Refresh-Token erneuert');
        if (welt.attrappe.anDrive()[0]?.headers.get('authorization') !== `Bearer ${welt.attrappe.letzterAccess}`)
            throw new Error('Besitzer: Drive ohne eigenen Bearer');
        // Nach dem Lauf ist die Verbindung tot — auch wenn der Dog sie aufgehoben hat.
        const nachLauf = welt.attrappe.aufrufe.length;
        const spaet = await (aufgehobeneVerbindung as IVerbindung | null)?.fetch(DRIVE_URL).then(
            () => 'durchgelassen',
            (err: unknown) => (err instanceof VerbindungsFehler ? err.code : String(err)),
        );
        if (spaet !== 'lauf_beendet' || welt.attrappe.aufrufe.length !== nachLauf)
            throw new Error(`aufgehobene Verbindung nach dem Lauf: ${String(spaet)}`);

        const ohneRueckgriff: Array<[string, string | null, VmGlobalCapabilityContext | undefined]> = [
            ['fremder Nutzer ohne Verbindung', b, undefined],
            ['fremder Nutzer mit eigener Verbindung', c, undefined],
            ['anonym', null, undefined],
            ['Super-User ohne Nutzer', null, { userId: null, isSuperUser: true }],
        ];
        for (const [label, user, ctx] of ohneRueckgriff) {
            const vorher = welt.attrappe.aufrufe.length;
            const lauf = await this.lauf(handler, AnmeldungTests.LAUF, user, ctx);
            if (!lauf.ergebnis || lauf.ergebnis.verbunden || lauf.ergebnis.dateien !== null)
                throw new Error(`${label}: ${JSON.stringify(lauf.ergebnis)}`);
            if (welt.attrappe.aufrufe.length !== vorher)
                throw new Error(`${label}: Google gerufen (${welt.attrappe.aufrufe.slice(vorher).map((x) => x.url)}) — Rueckgriff auf A?`);
            if (lauf.persoenlich.length !== 0) throw new Error(`${label}: personalUses ${lauf.persoenlich}`);
        }

        const vorEditor = welt.attrappe.an(GOOGLE_ENDPUNKTE.token).length;
        const editor = await this.lauf(handler, AnmeldungTests.EDITOR, e);
        if (!editor.ergebnis?.verbunden || editor.ergebnis.nutzer !== e) throw new Error(`Editor: ${JSON.stringify(editor.ergebnis)}`);
        const editorTausch = welt.attrappe.an(GOOGLE_ENDPUNKTE.token).slice(vorEditor);
        if (editorTausch.length !== 1 || new URLSearchParams(editorTausch[0].body).get('refresh_token') !== refreshE)
            throw new Error('Editor: nicht mit der eigenen Verbindung');

        const vorFremd = welt.attrappe.aufrufe.length;
        const fremd = await this.lauf(handler, AnmeldungTests.FREMD, a);
        if (!fremd.ergebnis || fremd.ergebnis.verbunden || welt.attrappe.aufrufe.length !== vorFremd)
            throw new Error(`Kennel mit fremdem Dog: ${JSON.stringify(fremd.ergebnis)}`);
        for (const [label, id] of [
            ['fremder oeffentlicher Dog', AnmeldungTests.FREMD_OFFEN],
            ['Community-Dog ohne Besitzer', AnmeldungTests.COMMUNITY],
        ] as const) {
            const vorher = welt.attrappe.aufrufe.length;
            const lauf = await this.lauf(handler, id, a);
            if (!lauf.ergebnis || lauf.ergebnis.verbunden || welt.attrappe.aufrufe.length !== vorher)
                throw new Error(`Kennel mit ${label}: ${JSON.stringify(lauf.ergebnis)}`);
            if (lauf.persoenlich.length !== 0) throw new Error(`Kennel mit ${label}: personalUses ${lauf.persoenlich}`);
        }

        const ohneDienst = await this.lauf(this.handler(undefined), AnmeldungTests.LAUF, a);
        if (!ohneDienst.ergebnis || ohneDienst.ergebnis.verbunden) throw new Error('ohne Verbindungs-Dienst: Verbindung');
    }

    // --- 10b. Nur eigene Dogs (Verschaerfung Teil 3) ---

    /**
     * Ein Editor legt einen eigenen Dog in den Kennel des Besitzers: fuehrt der Besitzer aus, saehe dieser Dog das
     * Ergebnis des Drive-Dogs mit der Verbindung des Besitzers (und umgekehrt). Deshalb: Verbindung nur, wenn jeder
     * Nicht-Base-Dog vom Ausfuehrenden selbst stammt. Eingefrorene Community-Dogs zaehlen auch nicht mehr.
     */
    private async nurEigeneDogsFall(kennels: TestKennels): Promise<void> {
        const welt = this.welt();
        const [a, e] = ['10b-a', '10b-e'].map((s) => AnmeldungTests.PREFIX + s);
        await welt.verbunden(a);
        await welt.verbunden(e);
        const dogA = await kennels.codeDog('AnmDogBesitzer', 'return "vom Besitzer";', { visibility: 'private', ownerId: a });
        const dogE = await kennels.codeDog('AnmDogEditor', 'return "vom Editor";', { visibility: 'private', ownerId: e });
        const gefroren = await kennels.codeDog('AnmCommunityGefroren', 'return "gefroren";', {
            visibility: 'public',
            ownerId: null,
            frozen: true,
        });
        await kennels.kennel({
            id: AnmeldungTests.EDITOR_DOG,
            dogIds: ['base:AnmDriveDog', dogA.lineageId, dogE.lineageId],
            visibility: 'public',
            ownerId: a,
            editors: [e],
        });
        await kennels.kennel({ id: AnmeldungTests.EIGEN, dogIds: ['base:AnmDriveDog', dogA.lineageId], visibility: 'public', ownerId: a });
        await kennels.kennel({
            id: AnmeldungTests.COMMUNITY_GEFROREN,
            dogIds: ['base:AnmDriveDog', dogA.lineageId, gefroren.lineageId],
            visibility: 'public',
            ownerId: a,
        });
        const handler = this.handler(welt.google);

        const eigen = await this.lauf(handler, AnmeldungTests.EIGEN, a);
        if (!eigen.ergebnis?.verbunden || eigen.ergebnis.nutzer !== a)
            throw new Error(`nur eigene Dogs: ${JSON.stringify(eigen.ergebnis)}`);

        for (const [label, id, user] of [
            ['Besitzer mit Dog des Editors', AnmeldungTests.EDITOR_DOG, a],
            ['Editor mit Dog des Besitzers', AnmeldungTests.EDITOR_DOG, e],
            ['Besitzer mit eingefrorenem Community-Dog', AnmeldungTests.COMMUNITY_GEFROREN, a],
        ] as const) {
            const vorher = welt.attrappe.aufrufe.length;
            const lauf = await this.lauf(handler, id, user);
            if (!lauf.ergebnis || lauf.ergebnis.verbunden || lauf.ergebnis.dateien !== null)
                throw new Error(`${label}: Verbindung gegeben ${JSON.stringify(lauf.ergebnis)}`);
            if (welt.attrappe.aufrufe.length !== vorher) throw new Error(`${label}: Google gerufen`);
            if (lauf.persoenlich.length !== 0) throw new Error(`${label}: personalUses ${lauf.persoenlich}`);
        }
    }

    // --- 11. Ergebnis-Cache ---

    private async cacheFall(kennels: TestKennels): Promise<void> {
        const welt = this.welt();
        const [a, b] = ['11-a', '11-b'].map((s) => AnmeldungTests.PREFIX + s);
        await welt.verbunden(a);
        await kennels.kennel({
            id: AnmeldungTests.CACHE,
            dogIds: ['base:AnmDriveDog'],
            visibility: 'public',
            ownerId: a,
            resultCacheTtl: 600,
        });
        const handler = this.handler(welt.google);
        const store = new MitschreibenderStore();
        const cache = new KennelResultCache(store, new KennelFingerprints(handler.cacheClasses, () => 'anm-test', 0));
        handler.useResultCache(cache);
        const config = await this.config(handler, AnmeldungTests.CACHE);
        const klasse = (await cache.fingerprints.of(config)).classification;
        if (klasse.klasse !== 'persoenlich') throw new Error(`Klasse ${klasse.klasse} statt persoenlich`);
        if (!klasse.reasons.some((r) => r.dog === 'AnmDriveDog' && r.klasse === 'persoenlich' && r.detail === 'anmeldung: google'))
            throw new Error(`Grund fehlt: ${JSON.stringify(klasse.gruende)}`);

        const app = express();
        app.use(MiniHttp.identity());
        handler.registerRoutes(app);
        const server = await MiniHttp.start(app);
        try {
            const browser = new Browser(server, this.ausgaben);
            const hole = async (user: string | undefined, cacheErwartet: string | undefined, label: string) => {
                const reply = await browser.request('GET', `/k/${AnmeldungTests.CACHE}`, user);
                if (reply.status !== 200 || reply.headers['x-slopdogs-cache'] !== cacheErwartet)
                    throw new Error(`${label}: ${reply.status} X-SlopDogs-Cache=${String(reply.headers['x-slopdogs-cache'])}`);
                return JSON.parse(reply.body) as DriveErgebnis;
            };
            const erst = await hole(a, 'miss', 'A erst');
            if (!erst.verbunden || erst.dateien?.[0] !== DRIVE_DATEI) throw new Error(`A erst: ${JSON.stringify(erst)}`);
            const driveNachA = welt.attrappe.anDrive().length;
            const dann = await hole(a, 'hit', 'A dann');
            if (JSON.stringify(dann) !== JSON.stringify(erst) || welt.attrappe.anDrive().length !== driveNachA)
                throw new Error('A dann: kein Treffer aus dem eigenen Scope');
            for (const label of ['B erst', 'B dann']) {
                const fremd = await hole(b, label === 'B erst' ? 'miss' : 'hit', label);
                if (fremd.verbunden || fremd.dateien !== null || fremd.nutzer !== b)
                    throw new Error(`${label}: A's Ergebnis: ${JSON.stringify(fremd)}`);
            }
            const anonym = await hole(undefined, undefined, 'anonym');
            if (anonym.verbunden || anonym.dateien !== null) throw new Error(`anonym: ${JSON.stringify(anonym)}`);
        } finally {
            await server.close();
        }
        const abgelegt = store.abgelegt;
        if (abgelegt.length !== 2 || !abgelegt.some((k) => k.includes(`:user:${a}:`)) || !abgelegt.some((k) => k.includes(`:user:${b}:`)))
            throw new Error(`abgelegt: ${JSON.stringify(abgelegt)}`);
        if (abgelegt.some((k) => !k.includes(':user:') || k.includes(':anon:')))
            throw new Error(`geteilter Scope: ${JSON.stringify(abgelegt)}`);
        if (welt.attrappe.anDrive().length !== 1) throw new Error(`${welt.attrappe.anDrive().length} Drive-Aufrufe statt 1`);

        // personalUses am Lauf selbst (ohne Cache gefragt): A persoenlich, B nicht.
        const vonA = await this.lauf(handler, AnmeldungTests.CACHE, a);
        if (JSON.stringify(vonA.persoenlich) !== '["verbindung:google"]') throw new Error(`personalUses A: ${vonA.persoenlich}`);
        const vonB = await this.lauf(handler, AnmeldungTests.CACHE, b);
        if (vonB.persoenlich.length !== 0) throw new Error(`personalUses B: ${vonB.persoenlich}`);
        await store.deleteLineage(AnmeldungTests.CACHE);
    }

    // --- 12. Trennen ---

    private async trennenFall(): Promise<void> {
        const welt = this.welt();
        const [a, b, c] = ['12-a', '12-b', '12-c'].map((s) => AnmeldungTests.PREFIX + s);
        await this.mitServer(welt, async (browser) => {
            await this.verbinde(browser, a, 'anm-code-12a');
            const refreshA = welt.attrappe.letzterRefresh;
            if ((await welt.google.accessToken(a)) !== welt.attrappe.letzterAccess) throw new Error('RAM-Token nach Verbinden fehlt');

            const weg = await browser.request('DELETE', '/api/verbindungen/google', a);
            const body = JSON.parse(weg.body) as { geloescht?: boolean; widerrufen?: boolean };
            if (weg.status !== 200 || body.geloescht !== true || body.widerrufen !== true)
                throw new Error(`Trennen: ${weg.status} ${weg.body}`);
            const widerruf = welt.attrappe.an(GOOGLE_ENDPUNKTE.widerruf);
            if (widerruf.length !== 1 || new URLSearchParams(widerruf[0].body).get('token') !== refreshA)
                throw new Error('Trennen: nicht mit dem Refresh-Token widerrufen');
            if (await this.zeile(a)) throw new Error('Trennen: Zeile noch da');
            const tokenAufrufe = welt.attrappe.an(GOOGLE_ENDPUNKTE.token).length;
            const danach = await welt.google.accessToken(a).then(
                () => 'Token geliefert',
                (err: unknown) => (err instanceof VerbindungsFehler ? err.code : String(err)),
            );
            if (danach !== 'nicht_verbunden') throw new Error(`nach Trennen: ${danach}`);
            if (welt.attrappe.an(GOOGLE_ENDPUNKTE.token).length !== tokenAufrufe) throw new Error('nach Trennen: erneuert');

            await this.verbinde(browser, b, 'anm-code-12b');
            welt.attrappe.widerrufStatus = 500;
            const kaputt = await browser.request('DELETE', '/api/verbindungen/google', b);
            const kaputtBody = JSON.parse(kaputt.body) as { geloescht?: boolean; widerrufen?: boolean };
            if (kaputt.status !== 200 || kaputtBody.geloescht !== true || kaputtBody.widerrufen !== false)
                throw new Error(`Widerruf 500: ${kaputt.status} ${kaputt.body}`);
            if (await this.zeile(b)) throw new Error('Widerruf 500: Zeile noch da');
            welt.attrappe.widerrufStatus = 200;

            const anonym = await browser.request('DELETE', '/api/verbindungen/google');
            if (anonym.status !== 401) throw new Error(`anonym: ${anonym.status}`);

            await this.verbinde(browser, c, 'anm-code-12c');
            const opak = await browser.request('POST', '/api/verbindungen/google', c, { origin: 'null' });
            if (opak.status !== 403) throw new Error(`POST Origin null: ${opak.status}`);
            if (!(await this.zeile(c))) throw new Error('POST Origin null: trotzdem geloescht');
            const fremdeSeite = await browser.request('POST', '/api/verbindungen/google', c, { origin: 'https://evil.example' });
            if (fremdeSeite.status !== 403 || !(await this.zeile(c))) throw new Error(`POST fremder Origin: ${fremdeSeite.status}`);
            const eigen = await browser.request('POST', '/api/verbindungen/google', c, { 'sec-fetch-site': 'same-origin' });
            if (eigen.status !== 200 || (await this.zeile(c))) throw new Error(`POST eigene Seite: ${eigen.status} ${eigen.body}`);
        });
    }

    // --- 13. Alte Dogs ---

    private async alteDogsFall(kennels: TestKennels): Promise<void> {
        const welt = this.welt();
        const user = `${AnmeldungTests.PREFIX}13`;
        await welt.verbunden(user);
        await kennels.kennel({ id: AnmeldungTests.ALT, dogIds: ['base:QueryRetriever'], visibility: 'public', ownerId: user });
        await kennels.kennel({ id: AnmeldungTests.NEUGIER, dogIds: ['base:AnmNeugierDog'], visibility: 'public', ownerId: user });
        const mit = this.handler(welt.google);
        const ohne = this.handler(undefined);
        const query = { anm: 'alt-1' };

        const laufMit = await this.lauf(mit, AnmeldungTests.ALT, user, undefined, query);
        const laufOhne = await this.lauf(ohne, AnmeldungTests.ALT, user, undefined, query);
        if (laufMit.status !== 'ok' || laufOhne.status !== 'ok') throw new Error(`QueryRetriever: ${laufMit.status} / ${laufOhne.status}`);
        if (JSON.stringify(laufMit.roh) !== JSON.stringify(laufOhne.roh) || !JSON.stringify(laufMit.roh).includes('alt-1'))
            throw new Error(`QueryRetriever: ${JSON.stringify(laufMit.roh)} vs ${JSON.stringify(laufOhne.roh)}`);
        if (laufMit.persoenlich.length !== 0 || laufOhne.persoenlich.length !== 0) throw new Error(`personalUses: ${laufMit.persoenlich}`);

        for (const id of [AnmeldungTests.ALT, AnmeldungTests.NEUGIER]) {
            const config = await this.config(mit, id);
            const k1 = await mit.cacheClasses.classify(config);
            const k2 = await ohne.cacheClasses.classify(config);
            if (k1.klasse !== k2.klasse || JSON.stringify(k1.gruende) !== JSON.stringify(k2.gruende))
                throw new Error(`${id}: Klasse ${k1.klasse} vs ${k2.klasse}`);
            if (k1.klasse === 'persoenlich' || k1.gruende.some((g) => g.includes('anmeldung')))
                throw new Error(`${id}: persoenlich ${k1.gruende}`);
        }
        if ((await mit.cacheClasses.classify(await this.config(mit, AnmeldungTests.ALT))).klasse !== 'rein')
            throw new Error('QueryRetriever nicht mehr rein');

        const neugier = await this.lauf(mit, AnmeldungTests.NEUGIER, user);
        if ((neugier.roh as { verbunden?: unknown } | undefined)?.verbunden !== false || neugier.persoenlich.length !== 0)
            throw new Error(`Dog ohne Anmeldung bekommt Verbindung: ${JSON.stringify(neugier.roh)}`);
        if (welt.attrappe.aufrufe.length !== 0) throw new Error(`alte Dogs: ${welt.attrappe.aufrufe.length} Google-Aufrufe`);
    }

    // --- 7. Kein Token nach aussen ---

    private async leckFall(): Promise<void> {
        const welt = this.welt();
        const user = `${AnmeldungTests.PREFIX}7`;
        await this.keyStore.set(user, { alias: 'testwetter', secret: AnmeldungTests.WETTER_SECRET, allowedDomains: ['api.example.com'] });
        await this.mitServer(welt, async (browser) => {
            await this.verbinde(browser, user, 'anm-code-7');
            const stand = await browser.request('GET', '/api/anmeldungen', user);
            if (stand.status !== 200) throw new Error(`/api/anmeldungen: ${stand.status}`);
        });
        const access = welt.attrappe.letzterAccess;
        const refresh = welt.attrappe.letzterRefresh;

        const liste = getKeyTools().find((t) => t.name === 'list_keys');
        if (!liste) throw new Error('list_keys fehlt');
        const deps: ToolDeps = {
            ...this.deps.toolDepsFor(this.handler(welt.google)),
            keyStore: this.keyStore,
            anmeldungen: { katalog: this.katalog, google: welt.google },
        };
        const ctx: AuthCtx = { user: { id: user, email: `${user}@test.invalid`, name: null }, isSuperUser: false };
        const ergebnis = await liste.handler({}, ctx, deps);
        const text = String(ergebnis.content[0]?.text ?? '');
        this.ausgaben.push(text);
        if (ergebnis.isError) throw new Error(`list_keys: ${text}`);
        const json = JSON.parse(text) as {
            keys: Array<{ alias: string; verlangtVon: Array<{ dog: string }> }>;
            offeneAnforderungen: unknown[];
            verbindungen: { google: { verbunden: boolean; kontoMail: string | null; verbindenUrl: string } };
        };
        if (json.keys[0]?.verlangtVon[0]?.dog !== 'AnmWetterDog') throw new Error(`list_keys verlangtVon: ${JSON.stringify(json.keys)}`);
        if (json.offeneAnforderungen.length !== 0 || json.verbindungen.google.verbunden !== true)
            throw new Error(`list_keys Stand: ${JSON.stringify(json.verbindungen.google)}`);
        if (!json.verbindungen.google.verbindenUrl.endsWith(AnmeldungsKatalog.VERBINDEN_PFAD_GOOGLE))
            throw new Error(`verbindenUrl: ${json.verbindungen.google.verbindenUrl}`);

        const verbindung = await welt.google
            .anbieterFuer(user, () => true, null)
            .verbindung({ art: 'google', rechte: ['drive.file'], dog: 'AnmDriveDog' });
        if (!verbindung) throw new Error('keine Verbindung fuer das Objekt-Leck');
        await verbindung.fetch(DRIVE_URL);
        const sichten: Array<[string, string]> = [
            ['JSON.stringify', JSON.stringify(verbindung)],
            ['JSON.stringify verschachtelt', JSON.stringify({ v: verbindung, liste: [verbindung] })],
            ['Object.keys', JSON.stringify(Object.keys(verbindung))],
            ['Object.entries', String(Object.entries(verbindung).map(([k, v]) => `${k}=${String(v)}`))],
            ['getOwnPropertyNames', JSON.stringify(Object.getOwnPropertyNames(verbindung))],
            ['util.inspect', inspect(verbindung, { showHidden: true, depth: 10, getters: true })],
            ['String', String(verbindung)],
        ];
        if (JSON.stringify(verbindung) !== '"[verbindung:google]"') throw new Error(`JSON: ${JSON.stringify(verbindung)}`);
        for (const [art, sicht] of sichten) {
            if (sicht.includes(access) || sicht.includes(refresh)) throw new Error(`Token im Verbindungsobjekt (${art})`);
        }

        const tokens = [...this.alleTokens];
        if (tokens.length < 10) throw new Error(`zu wenig Tokens ausgegeben (${tokens.length}) — Fall ungeeignet`);
        for (const ausgabe of this.ausgaben) {
            const treffer = tokens.find((t) => ausgabe.includes(t));
            if (treffer)
                throw new Error(
                    `Token/Geheimnis in einer Antwort: …${ausgabe.slice(Math.max(0, ausgabe.indexOf(treffer) - 60), ausgabe.indexOf(treffer))}`,
                );
        }
        for (const zeile of this.mitschnitt.zeilen) {
            const treffer = tokens.find((t) => zeile.includes(t));
            if (treffer) throw new Error(`Token/Geheimnis im Log: ${zeile.slice(0, Math.max(0, zeile.indexOf(treffer)))}`);
        }
        if (this.ausgaben.length < 20) throw new Error(`nur ${this.ausgaben.length} Antworten geprueft — Fall ungeeignet`);
    }

    // --- Hilfen ---

    // --- 14. Login: Session-Fixation ---

    private async loginSessionFall(): Promise<void> {
        const googleSub = `${AnmeldungTests.PREFIX}login-sub`;
        const email = `${AnmeldungTests.PREFIX}login@example.test`;
        const attrappe = {
            authorizationUrl: (p: { state: string }) => `https://accounts.example.invalid/o?state=${encodeURIComponent(p.state)}`,
            callbackParams: (req: express.Request) => ({ code: String(req.query.code ?? ''), state: String(req.query.state ?? '') }),
            callback: async (_uri: string, params: { state?: string }, checks: { state?: string }) => {
                if (!checks.state || params.state !== checks.state) throw new Error('state passt nicht');
                return { claims: () => ({ sub: googleSub, email }) };
            },
        } as unknown as Client;
        // Beta-Pflicht aus der Umgebung des Entwicklers: die Test-Adresse gilt fuer die Dauer des Falls als Admin.
        const betaAdmins = process.env.BETA_ADMIN_EMAILS;
        if (BetaKeys.required()) process.env.BETA_ADMIN_EMAILS = [betaAdmins, email].filter(Boolean).join(',');
        const app = express();
        app.use(
            session({
                secret: this.sessionSecret,
                name: 'anm.sid',
                resave: false,
                saveUninitialized: false,
                store: new session.MemoryStore(),
            }),
        );
        app.use(
            '/auth',
            createAuthRouter(this.prisma, new SameOriginGuard(() => 'http://slopdogs.test'), { googleClient: async () => attrappe }),
        );
        const server = await MiniHttp.start(app);
        try {
            const browser = new Browser(server, this.ausgaben);
            // Anonym ins Verbinden: der Login kommt mit diesem returnTo zurueck.
            const zurueck = `/auth/verbinden/google?returnTo=${encodeURIComponent('/kennels')}`;
            const login = await browser.request('GET', `/auth/google/login?returnTo=${encodeURIComponent(zurueck)}`);
            if (login.status !== 302) throw new Error(`Login-Start: ${login.status}`);
            const state = new URL(String(login.headers.location)).searchParams.get('state') ?? '';
            const vorher = browser.cookie('anm.sid');
            if (!vorher || !state) throw new Error('Login-Start ohne Session oder state');

            const callback = await browser.request('GET', `/auth/google/callback?code=anm-login&state=${encodeURIComponent(state)}`);
            if (callback.status !== 302 || callback.headers.location !== zurueck)
                throw new Error(`Callback: ${callback.status} ${String(callback.headers.location)} statt ${zurueck}`);
            const nachher = browser.cookie('anm.sid');
            if (!nachher || nachher === vorher) throw new Error('Session-ID nach dem Login unveraendert');

            const ich = await browser.request('GET', '/auth/me');
            const user = (JSON.parse(ich.body) as { user?: { email?: string } }).user;
            if (ich.status !== 200 || user?.email !== email) throw new Error(`neue Session: ${ich.status} ${ich.body.slice(0, 120)}`);

            const alt = new Browser(server, this.ausgaben);
            const mitAlter = await alt.request('GET', '/auth/me', undefined, { cookie: `anm.sid=${vorher}` });
            if (mitAlter.status !== 401) throw new Error(`alte Session-ID gilt noch: ${mitAlter.status}`);
            const nochmal = await alt.request('GET', `/auth/google/callback?code=anm-login&state=${encodeURIComponent(state)}`, undefined, {
                cookie: `anm.sid=${vorher}`,
            });
            if (nochmal.status !== 400) throw new Error(`Callback mit alter Session: ${nochmal.status}`);
        } finally {
            await server.close();
            if (betaAdmins === undefined) delete process.env.BETA_ADMIN_EMAILS;
            else process.env.BETA_ADMIN_EMAILS = betaAdmins;
        }
    }

    // --- 15. Rotation des Master-Keys ---

    private async rotationFall(): Promise<void> {
        const v1 = randomBytes(32);
        const alt = MasterKeyring.fromKeys({ 1: v1 });
        const v2 = randomBytes(32);
        const neu = MasterKeyring.fromKeys({ 1: v1, 2: v2 });
        const [a, b, kaputt] = ['15-a', '15-b', '15-kaputt'].map((x) => AnmeldungTests.PREFIX + x);
        const token = (): string => {
            const t = `1//anm-rot-${randomBytes(12).toString('hex')}`;
            this.alleTokens.add(t);
            return t;
        };
        const ta = token();
        const tb = token();
        const storeAlt = new VerbindungsStore(this.prisma, alt);
        await storeAlt.speichere(a, 'google', { refreshToken: ta, rechte: ['drive.file'], kontoMail: null });
        await storeAlt.speichere(b, 'google', { refreshToken: tb, rechte: ['drive.file'], kontoMail: null });
        await new VerbindungsStore(this.prisma, MasterKeyring.fromKeys({ 1: randomBytes(32) })).speichere(kaputt, 'google', {
            refreshToken: token(),
            rechte: ['drive.file'],
            kontoMail: null,
        });
        const kaputtVorher = await this.zeile(kaputt);

        const storeNeu = new VerbindungsStore(this.prisma, neu);
        let rotated = 0;
        let failed = 0;
        for (const userId of [a, b, kaputt]) {
            const r = await storeNeu.rotiere({ userId, batchSize: 1 });
            if (r.target !== 2) throw new Error(`Ziel V${r.target}`);
            rotated += r.rotated;
            failed += r.failed;
        }
        if (rotated !== 2 || failed !== 1) throw new Error(`rotiert ${rotated}, gescheitert ${failed} statt 2/1`);
        for (const [userId, t] of [
            [a, ta],
            [b, tb],
        ] as const) {
            const z = await this.zeile(userId);
            if (z?.keyVersion !== 2) throw new Error(`${userId}: keyVersion ${String(z?.keyVersion)}`);
            const nurV2 = new VerbindungsStore(this.prisma, MasterKeyring.fromKeys({ 2: v2 }));
            if ((await nurV2.refreshTokenVon(userId, 'google')) !== t) throw new Error(`${userId}: mit V2 allein nicht lesbar`);
            const mitAlt = await storeAlt.refreshTokenVon(userId, 'google').then(
                () => 'lesbar',
                (err: unknown) => (err instanceof VerbindungsFehler ? err.code : String(err)),
            );
            if (mitAlt !== 'verbindung_unlesbar') throw new Error(`${userId}: mit V1 allein ${mitAlt}`);
        }
        const kaputtNachher = await this.zeile(kaputt);
        if (kaputtNachher?.keyVersion !== 1 || kaputtNachher.ciphertext !== kaputtVorher?.ciphertext)
            throw new Error('unlesbare Zeile veraendert');
        const zweiterLauf = await storeNeu.rotiere({ userId: a });
        if (zweiterLauf.rotated !== 0 || zweiterLauf.failed !== 0) throw new Error(`zweiter Lauf: ${JSON.stringify(zweiterLauf)}`);
    }

    // --- 16. Konto vergessen ---

    private async vergissNutzerFall(): Promise<void> {
        const welt = this.welt();
        const [weg, bleibt, kaputt] = ['16-weg', '16-bleibt', '16-kaputt'].map((x) => AnmeldungTests.PREFIX + x);
        const refreshWeg = await welt.verbunden(weg);
        await welt.verbunden(bleibt);
        // Eine Zeile eines Anbieters, den dieser Dienst nicht kennt — geht trotzdem mit.
        await this.prisma.userVerbindung.create({
            data: { userId: weg, anbieter: 'anderer', rechte: '', ciphertext: 'x', iv: 'x', authTag: 'x' },
        });
        const ergebnis = await welt.google.vergissNutzer(weg);
        if (ergebnis.geloescht !== 2 || !ergebnis.widerrufen) throw new Error(`vergessen: ${JSON.stringify(ergebnis)}`);
        const widerruf = welt.attrappe.an(GOOGLE_ENDPUNKTE.widerruf);
        if (widerruf.length !== 1 || new URLSearchParams(widerruf[0].body).get('token') !== refreshWeg)
            throw new Error(`Widerruf: ${widerruf.length}`);
        if ((await this.prisma.userVerbindung.count({ where: { userId: weg } })) !== 0) throw new Error('Zeilen des Nutzers bleiben');
        if (!(await this.zeile(bleibt))) throw new Error('fremde Verbindung mitgeloescht');

        // Google antwortet mit Fehler: trotzdem geloescht.
        welt.attrappe.widerrufStatus = 503;
        const ergebnisB = await welt.google.vergissNutzer(bleibt);
        if (ergebnisB.geloescht !== 1 || ergebnisB.widerrufen) throw new Error(`Widerruf-Fehler: ${JSON.stringify(ergebnisB)}`);
        if (await this.zeile(bleibt)) throw new Error('Widerruf-Fehler: Zeile bleibt');

        // Unlesbar (Master-Key gewechselt): nichts zu widerrufen, Zeile geht trotzdem.
        await new VerbindungsStore(this.prisma, MasterKeyring.fromKeys({ 1: randomBytes(32) })).speichere(kaputt, 'google', {
            refreshToken: welt.attrappe.neuerRefresh(),
            rechte: ['drive.file'],
            kontoMail: null,
        });
        const vor = welt.attrappe.an(GOOGLE_ENDPUNKTE.widerruf).length;
        const ergebnisK = await welt.google.vergissNutzer(kaputt);
        if (ergebnisK.geloescht !== 1 || ergebnisK.widerrufen || welt.attrappe.an(GOOGLE_ENDPUNKTE.widerruf).length !== vor)
            throw new Error(`unlesbar: ${JSON.stringify(ergebnisK)}`);
        const leer = await welt.google.vergissNutzer(`${AnmeldungTests.PREFIX}16-nie`);
        if (leer.geloescht !== 0 || leer.widerrufen) throw new Error(`ohne Verbindung: ${JSON.stringify(leer)}`);
    }

    // --- Vorwarnung vor dem Ablauf der Verbindung ---

    private static readonly TAG_MS = 24 * 60 * 60 * 1000;
    private static readonly MINUTE_MS = 60 * 1000;

    /** Eine Welt mit eigener Uhr (Store und Verbindungen teilen sie) und einer Ablauf-Regel — nie die echte Uhr. */
    private weltMitUhr(gueltigTage: number, start: number): { welt: Welt; uhr: { ms: number } } {
        const uhr = { ms: start };
        const welt = new Welt(this.prisma, this.keyring, this.alleTokens, () => uhr.ms, new VerbindungsAblauf(gueltigTage));
        return { welt, uhr };
    }

    private async ablaufRegelFall(): Promise<void> {
        const T = AnmeldungTests.TAG_MS;
        const t0 = Date.UTC(2030, 0, 1);
        const sieben = new VerbindungsAblauf(7);
        const knapp = sieben.fuer(new Date(t0), t0 + 6 * T + AnmeldungTests.MINUTE_MS);
        if (!knapp.hinweisFaellig) throw new Error(`6 Tage + 1 min: Hinweis muesste faellig sein: ${JSON.stringify(knapp)}`);
        if (knapp.laeuftVoraussichtlichAb !== new Date(t0 + 7 * T).toISOString() || knapp.verbundenSeit !== new Date(t0).toISOString())
            throw new Error(`Zeitpunkte: ${JSON.stringify(knapp)}`);
        if (sieben.fuer(new Date(t0).toISOString(), t0 + 5 * T).hinweisFaellig)
            throw new Error('nach 5 Tagen darf noch kein Hinweis faellig sein');
        if (sieben.fuer(new Date(t0), t0 + 6 * T - 1).hinweisFaellig)
            throw new Error('vor dem 24-h-Vorlauf darf kein Hinweis faellig sein');
        if (!sieben.fuer(new Date(t0), t0 + 6 * T).hinweisFaellig) throw new Error('genau 24 h vor dem Ablauf ist der Hinweis faellig');
        if (!sieben.fuer(new Date(t0), t0 + 30 * T).hinweisFaellig) throw new Error('nach dem Ablauf bleibt der Hinweis faellig');
        const null0 = new VerbindungsAblauf(0).fuer(new Date(t0), t0 + 30 * T);
        if (null0.laeuftVoraussichtlichAb !== null || null0.hinweisFaellig) throw new Error(`gueltigTage 0: ${JSON.stringify(null0)}`);
        const ausEnv = (wert: string | undefined): number =>
            VerbindungsAblauf.ausEnv({ GOOGLE_VERBINDUNG_GUELTIG_TAGE: wert } as NodeJS.ProcessEnv).gueltigTage;
        const erwartet: Array<[string | undefined, number]> = [
            [undefined, 7],
            ['', 7],
            ['0', 0],
            ['3', 3],
            [' 14 ', 14],
            ['-1', 7],
            ['2.5', 7],
            ['abc', 7],
        ];
        for (const [wert, soll] of erwartet) {
            if (ausEnv(wert) !== soll)
                throw new Error(`GOOGLE_VERBINDUNG_GUELTIG_TAGE=${String(wert)} ergab ${ausEnv(wert)}, erwartet ${soll}`);
        }
    }

    private async ablaufZuruecksetzenFall(): Promise<void> {
        const T = AnmeldungTests.TAG_MS;
        const t0 = Date.UTC(2030, 0, 1);
        const { welt, uhr } = this.weltMitUhr(7, t0);
        const user = `${AnmeldungTests.PREFIX}ablauf-1`;
        await welt.verbunden(user);
        const erst = await welt.google.ablauf(user);
        if (!erst || erst.verbundenSeit !== new Date(t0).toISOString() || erst.hinweisFaellig)
            throw new Error(`frisch verbunden: ${JSON.stringify(erst)}`);
        uhr.ms = t0 + 5 * T;
        if ((await welt.google.ablauf(user))?.hinweisFaellig) throw new Error('nach 5 Tagen kein Hinweis');
        uhr.ms = t0 + 6.5 * T;
        if (!(await welt.google.ablauf(user))?.hinweisFaellig) throw new Error('nach 6,5 Tagen Hinweis faellig');
        // Ersetzen der bestehenden Verbindung setzt den Zeitpunkt zurueck.
        await welt.verbunden(user);
        const neu = await welt.google.ablauf(user);
        if (!neu || neu.verbundenSeit !== new Date(t0 + 6.5 * T).toISOString() || neu.hinweisFaellig)
            throw new Error(`nach Neu-Verbinden: ${JSON.stringify(neu)}`);
        if (neu.laeuftVoraussichtlichAb !== new Date(t0 + 13.5 * T).toISOString())
            throw new Error(`Ablauf: ${neu.laeuftVoraussichtlichAb}`);
        if ((await welt.google.ablauf(`${AnmeldungTests.PREFIX}ablauf-ohne`)) !== null) throw new Error('ohne Verbindung muss null kommen');
        // gueltigTage 0: nie ein Ablauf, auch nach 30 Tagen.
        const { welt: ohne, uhr: uhr0 } = this.weltMitUhr(0, t0);
        const user0 = `${AnmeldungTests.PREFIX}ablauf-0`;
        await ohne.verbunden(user0);
        uhr0.ms = t0 + 30 * T;
        const sicht0 = await ohne.google.ablauf(user0);
        if (!sicht0 || sicht0.laeuftVoraussichtlichAb !== null || sicht0.hinweisFaellig)
            throw new Error(`gueltigTage 0: ${JSON.stringify(sicht0)}`);
    }

    private async ablaufAnzeigeFall(): Promise<void> {
        const T = AnmeldungTests.TAG_MS;
        const t0 = Date.UTC(2030, 0, 1);
        const { welt, uhr } = this.weltMitUhr(7, t0);
        const user = `${AnmeldungTests.PREFIX}ablauf-2`;
        await welt.verbunden(user);
        uhr.ms = t0 + 6.5 * T;
        const auskunft = await this.katalog.auskunftFuer(user, { keyStore: this.keyStore, keyOwner: user, google: welt.google });
        const v = auskunft.google.verbindung;
        if (
            !v ||
            v.verbundenSeit !== new Date(t0).toISOString() ||
            v.laeuftVoraussichtlichAb !== new Date(t0 + 7 * T).toISOString() ||
            !v.ablaufHinweis
        )
            throw new Error(`Katalog-Auskunft: ${JSON.stringify(v)}`);
        const liste = getKeyTools().find((t) => t.name === 'list_keys');
        if (!liste) throw new Error('list_keys fehlt');
        const deps: ToolDeps = {
            ...this.deps.toolDepsFor(this.handler(welt.google)),
            keyStore: this.keyStore,
            anmeldungen: { katalog: this.katalog, google: welt.google },
        };
        const ctx: AuthCtx = { user: { id: user, email: `${user}@test.invalid`, name: null }, isSuperUser: false };
        const text = String((await liste.handler({}, ctx, deps)).content[0]?.text ?? '');
        this.ausgaben.push(text);
        const g = (JSON.parse(text) as { verbindungen: { google: Record<string, unknown> } }).verbindungen.google;
        if (
            g.verbundenSeit !== new Date(t0).toISOString() ||
            g.laeuftVoraussichtlichAb !== new Date(t0 + 7 * T).toISOString() ||
            g.ablaufHinweis !== true
        )
            throw new Error(`list_keys Ablauf: ${JSON.stringify(g)}`);
        const hinweis = String(g.ablaufHinweisText ?? '');
        if (!hinweis.includes(String(g.laeuftVoraussichtlichAb)) || !hinweis.includes(AnmeldungsKatalog.VERBINDEN_PFAD_GOOGLE))
            throw new Error(`list_keys Hinweistext: ${hinweis}`);
        // Vor dem Vorlauf: Felder da, kein Hinweis.
        uhr.ms = t0 + 2 * T;
        const frueh = await this.katalog.auskunftFuer(user, { keyStore: this.keyStore, keyOwner: user, google: welt.google });
        if (frueh.google.verbindung?.ablaufHinweis !== false) throw new Error('nach 2 Tagen darf ablaufHinweis nicht gesetzt sein');
        const textFrueh = String((await liste.handler({}, ctx, deps)).content[0]?.text ?? '');
        const gFrueh = (JSON.parse(textFrueh) as { verbindungen: { google: Record<string, unknown> } }).verbindungen.google;
        if (gFrueh.ablaufHinweis !== false || 'ablaufHinweisText' in gFrueh) throw new Error(`list_keys frueh: ${JSON.stringify(gFrueh)}`);
    }

    private welt(now?: () => number): Welt {
        return new Welt(this.prisma, this.keyring, this.alleTokens, now);
    }

    private handler(verbindungen: GoogleVerbindungen | undefined): KennelRunHandler {
        const handler = new KennelRunHandler({
            kennelsController: this.deps.kennelsController,
            nodesStore: this.deps.nodesStore,
            baseDogsMap: this.baseDogs,
            callCounter: new KennelCallCounter(AnmeldungTests.NO_STATS, { flushIntervalMs: 0 }),
        });
        handler.useVerbindungen(verbindungen);
        return handler;
    }

    private async config(handler: KennelRunHandler, id: string): Promise<IKennelConfig> {
        const config = await handler.loadKennelConfig(id);
        if (!config) throw new Error(`Kennel ${id} nicht geladen`);
        return config;
    }

    /** Ein Lauf als `user` (null = anonym) — Lead-Ergebnis und die persoenlichen Nutzungen des Laufs. */
    private async lauf(
        handler: KennelRunHandler,
        id: string,
        user: string | null,
        ctx?: VmGlobalCapabilityContext,
        query: Record<string, string> = {},
    ): Promise<{ status: string; roh: unknown; ergebnis: DriveErgebnis | null; persoenlich: string[] }> {
        const config = await this.config(handler, id);
        const capability = ctx ?? { userId: user, isSuperUser: false };
        const waves = await handler.runKennel(config, query, undefined, capability, undefined, { source: 'api-run' });
        const outcome = LeadOutcome.of(waves, config.dogIds?.[0]);
        if (outcome.status !== 'ok') throw new Error(`Lauf ${id} als ${String(user)}: Lead ${outcome.status} ${outcome.error ?? ''}`);
        const roh = outcome.result;
        const ergebnis = roh && typeof roh === 'object' && 'verbunden' in roh ? (roh as DriveErgebnis) : null;
        return { status: outcome.status, roh, ergebnis, persoenlich: KeyRunState.forResult(waves).personalUses };
    }

    /** Ein Mini-Express mit Session (MemoryStore), Test-Identitaet, Verbinden-Router und REST — fuer einen Fall. */
    private async mitServer(welt: Welt, fall: (browser: Browser) => Promise<void>): Promise<void> {
        const app = express();
        app.use(
            session({
                secret: this.sessionSecret,
                name: 'anm.sid',
                resave: false,
                saveUninitialized: false,
                store: new session.MemoryStore(),
            }),
        );
        app.use(MiniHttp.identity());
        app.use('/auth/verbinden', new VerbindenRouter(welt.google, this.katalog).router());
        new VerbindungenRouteHandler(
            this.katalog,
            this.keyStore,
            welt.google,
            new SameOriginGuard(() => 'http://slopdogs.test'),
        ).registerRoutes(app);
        const server = await MiniHttp.start(app);
        try {
            await fall(new Browser(server, this.ausgaben));
        } finally {
            await server.close();
        }
    }

    /** Verbinden beginnen: state und code_challenge aus der Umleitung zu Google. */
    private async beginne(browser: Browser, user: string): Promise<{ state: string; challenge: string }> {
        const start = await browser.request('GET', '/auth/verbinden/google', user);
        if (start.status !== 302) throw new Error(`Start: ${start.status} ${start.body.slice(0, 120)}`);
        const ziel = new URL(String(start.headers.location));
        const state = ziel.searchParams.get('state');
        const challenge = ziel.searchParams.get('code_challenge');
        if (!state || !challenge) throw new Error(`Start ohne state/challenge: ${ziel.search}`);
        return { state, challenge };
    }

    private callback(browser: Browser, user: string, state: string, code: string): Promise<MiniReply> {
        const query = new URLSearchParams({ state, code, scope: GoogleAttrappe.SCOPE_VOLL });
        return browser.request('GET', `/auth/verbinden/google/callback?${query.toString()}`, user);
    }

    /** Beginnen + Callback mit dem richtigen state; wirft, wenn nicht verbunden. */
    private async verbinde(browser: Browser, user: string, code: string): Promise<void> {
        const start = await this.beginne(browser, user);
        const reply = await this.callback(browser, user, start.state, code);
        if (AnmeldungTests.parameter(reply, 'verbunden') !== 'google')
            throw new Error(`Verbinden ${user}: ${String(reply.headers.location)}`);
    }

    private zeile(userId: string) {
        return this.prisma.userVerbindung.findUnique({ where: { userId_anbieter: { userId, anbieter: 'google' } } });
    }

    /** Ein Parameter der Umleitung (Location) — leer, wenn keine. */
    private static parameter(reply: MiniReply, name: string): string | null {
        const ort = reply.headers.location;
        if (!ort) return null;
        return new URL(String(ort), 'http://slopdogs.invalid').searchParams.get(name);
    }
}
