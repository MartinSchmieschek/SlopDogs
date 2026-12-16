/**
 * Teil 5 — die Kennel-Ordner-Verbindung (core 0.3.8 `kennelVerbindung`) und Teil 8 Punkt 4 — Besucher-Abrufe ueber
 * /k/datei?datei= zaehlen gegen die Grenzen des Besitzers.
 *
 * 1. Ein Editor liest Liste und Text des Kennel-Ordners — ueber die Verbindung des Besitzers, nie die eigene; im gemischten
 *    Kennel gibt es keine volle Verbindung, nur die Kennel-Ordner-Verbindung.
 * 2. Ausserhalb des Ordners nichts: eine Datei im Wurzel-Ordner, eine hinausgeschobene Datei (Marker `kennel=` bleibt), eine
 *    im Papierkorb, ein Unterordner — 404 wie „gibt es nicht“, kein Inhalt wird geladen.
 * 3. Abfrage-Manipulation: q, fields, spaces des Dogs ersetzt der Server (kein `'root' in parents`, kein `owners`); ein
 *    unbekannter Parameter, eine andere Adresse, ein anderer Pfad oder POST: 403 `kennel_ordner_abgelehnt`.
 * 4. Ohne den Schalter `kennelOrdnerVon` keine Kennel-Ordner-Verbindung (Editor und Besitzer im gemischten Kennel).
 * 5. Uebertragung schneidet ab: Editor, alter und neuer Besitzer bekommen nichts; der Fingerabdruck des Ergebnis-Caches
 *    aendert sich (der Lauf selbst umgeht den Ergebnis-Cache: runKennel).
 * 6. Der Cache der Base-Dogs je Kennel: derselbe Editor in zwei Kennels zweier Besitzer sieht je den richtigen Ordner.
 * 7. Zaehlen: der Editor zaehlt gegen besucherAbrufeTag des Besitzers (ueber der Grenze 429 `tageslimit_besitzer`), ein
 *    Bereich ab Byte > 0 zaehlt nicht als Abruf, der Besitzer nie; groesser als maxDateiMb: 413.
 * 8. /k/datei?datei=<publicId>: ein anonymer Abruf zaehlt, der des Besitzers nicht, ueber besucherAbrufeTag 429
 *    `tageslimit_besitzer`, `?link=` zaehlt nie, groesser als maxDateiMb des Besitzers 413. (Braucht DateiAuslieferung mit
 *    `abruf`/`maxBytes`.)
 * 9. Der Schalter gilt nur an der Kopfversion: ist er aus, oeffnet auch `?version=<alte Version mit Schalter>` nichts.
 *
 * Google ist die Attrappe FakeDrive, je Nutzer ein eigenes Drive hinter einem Token-Endpunkt (wie dateienTests). Die
 * Attrappe kennt `parents` nur intern — KoWelt reicht sie in JSON-Antworten nach, wie Drive es mit `fields=…parents` tut.
 * Verbindungen, Grenzen und Freigaben liegen in der echten Auth-DB; `run()` raeumt ab.
 */
import express from 'express';
import { randomBytes } from 'crypto';
import {
    Dog,
    type Anmeldung,
    type IBaseDogLaufKontext,
    type ICacheHandler,
    type ILaufKontextEmpfaenger,
    type ITileFeatureCache,
    type VerbindungsAnfrage,
} from '@martinschmieschek/slopdogs-core';
import type { IKennelConfig, VmGlobalCapabilityContext } from '@martinschmieschek/slopdogs-core/runtime';
import {
    DriveDateiAusgabeRetriever,
    DriveDateienRetriever,
    leseDrive,
    setzeOeffentlichFetch,
    type DateienPluginInstanz,
    type DriveDateienErgebnis,
} from '@martinschmieschek/slopdogs-dogs-drive';
import type { IStore } from '../../store/IStore';
import type { IKennelStatsJanitor, KennelController } from '../../api/KennelController';
import { KennelRunHandler, type IKennelRunDeps } from '../../api/routes/KennelRunHandler';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { getAclTools } from '../../mcp/tools/acl';
import type { ToolDeps } from '../../mcp/tools/types';
import { SecurityHeaders } from '../../server-app/SecurityHeaders';
import { BaseDogPacks } from '../../services/BaseDogPacks';
import { MasterKeyring } from '../../services/KeyStoreService';
import { KeyRunState } from '../../services/keysCapability';
import { KennelCallCounter } from '../../services/KennelCallCounter';
import { LeadOutcome } from '../../services/LeadOutcome';
import { DateiFreigaben } from '../../services/dateien/DateiFreigaben';
import { DateiGrenzen, type DateiGrenzenPrisma } from '../../services/dateien/DateiGrenzen';
import { KennelFingerprints } from '../../services/kennelCache/KennelFingerprint';
import { ServerPluginHost } from '../../services/plugins/PluginHost';
import { PluginFreigabenAnbieter } from '../../services/plugins/PluginFreigabenAnbieter';
import { PluginRegistry, type PaketVon } from '../../services/plugins/PluginRegistry';
import { SystemKennels } from '../../services/plugins/SystemKennels';
import { GOOGLE_ENDPUNKTE, GoogleOAuthKlient, type FetchFn } from '../../services/verbindungen/GoogleOAuth';
import { GoogleVerbindungen } from '../../services/verbindungen/GoogleVerbindungen';
import { VerbindungsStore } from '../../services/verbindungen/VerbindungsStore';
import type { IKennelStatsStore } from '../../store/IKennelStatsStore';
import { createPrismaAuthClient } from '../../store/createPrismaAuthClient';
import type { PrismaClient } from '../../store/generated/prisma-auth-client';
import { FakeDrive, type FakeFile } from './fakeDrive';
import { MiniHttp } from './miniHttp';
import { TestKennels } from './testKennels';
import type { TestResultSink } from './packageCandidates';

export interface KennelOrdnerTestDeps {
    nodesStore: IStore;
    kennelsStore: IStore;
    kennelsController: KennelController;
    baseDogsMap: IKennelRunDeps['baseDogsMap'];
    toolDepsFor: (handler: KennelRunHandler) => ToolDeps;
}

const ORDNER_MIME = 'application/vnd.google-apps.folder';
const API = 'https://www.googleapis.com/drive/v3/files';

/**
 * Token-Endpunkt und je Nutzer ein eigenes FakeDrive (das Drive waehlt der Bearer, wie bei Google das Konto). JSON-Antworten
 * von Liste und Metadaten tragen `parents` (FakeDrive kennt sie nur intern) — wie Drive mit `fields=…parents`. Auch fuer
 * lueckeTests.
 */
export class KoWelt {
    readonly drives = new Map<string, FakeDrive>();
    private readonly zugang = new Map<string, string>();
    private readonly refreshVon = new Map<string, string>();

    constructor(private readonly idPraefix: string) {}

    drive(userId: string): FakeDrive {
        let d = this.drives.get(userId);
        if (!d) {
            d = new FakeDrive(`${this.idPraefix}${this.drives.size}u`);
            this.drives.set(userId, d);
        }
        return d;
    }

    neuerRefresh(userId: string): string {
        const t = `1//ko-refresh-${randomBytes(12).toString('hex')}`;
        this.refreshVon.set(t, userId);
        return t;
    }

    /** Alle Aufrufe an die Drives aller Nutzer (fuer „nichts gerufen“). */
    aufrufe(): number {
        return [...this.drives.values()].reduce((n, d) => n + d.calls.length, 0);
    }

    readonly fetch: FetchFn = async (url, init = {}) => {
        if (url === GOOGLE_ENDPUNKTE.token) {
            const params = new URLSearchParams(typeof init.body === 'string' ? init.body : '');
            const user = this.refreshVon.get(params.get('refresh_token') ?? '');
            if (!user) return KoWelt.json({ error: 'invalid_grant' }, 400);
            const access = `ya29.ko-access-${randomBytes(12).toString('hex')}`;
            this.zugang.set(access, user);
            return KoWelt.json({ access_token: access, expires_in: 3600, scope: 'openid https://www.googleapis.com/auth/drive.file' }, 200);
        }
        if (url === GOOGLE_ENDPUNKTE.widerruf) return new Response(null, { status: 200 });
        const bearer = new Headers(init.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
        const user = this.zugang.get(bearer);
        if (!user) return KoWelt.json({ error: { code: 401 } }, 401);
        const drive = this.drive(user);
        return KoWelt.mitEltern(drive, url, init, await drive.fetch(url, init as RequestInit));
    };

    /** drive.usercontent.google.com: ohne Bearer, die Datei ueber ihre ID — gleich, welchem Konto sie gehoert. */
    readonly oeffentlichFetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
        if (new Headers(init.headers).has('authorization')) throw new Error('oeffentlicher Download mit Authorization');
        const id = new URL(url).searchParams.get('id') ?? '';
        const besitzer = [...this.drives.values()].find((d) => d.files.has(id)) ?? new FakeDrive('koleer');
        return besitzer.oeffentlichFetch(url, init);
    };

    private static async mitEltern(drive: FakeDrive, url: string, init: RequestInit, res: Response): Promise<Response> {
        const u = new URL(url);
        const methode = (init.method ?? 'GET').toUpperCase();
        if (methode !== 'GET' || res.status !== 200 || u.searchParams.get('alt') === 'media') return res;
        if (!/^\/drive\/v3\/files(\/[^/]+)?$/.test(u.pathname)) return res;
        const json = (await res.json()) as { files?: unknown[]; id?: unknown };
        const eltern = (f: unknown): unknown => {
            const id = (f as { id?: unknown } | null)?.id;
            return typeof id === 'string' ? { ...(f as object), parents: [...(drive.files.get(id)?.parents ?? [])] } : f;
        };
        const neu = Array.isArray(json.files) ? { ...json, files: json.files.map(eltern) } : eltern(json);
        return KoWelt.json(neu, 200);
    }

    private static json(wert: unknown, status: number): Response {
        return new Response(JSON.stringify(wert), { status, headers: { 'content-type': 'application/json' } });
    }
}

/** Was ein Lauf des Test-Dogs tut: bekommt Lauf-Kontext und (persoenlichen) Cache. */
type Plan = (kontext: IBaseDogLaufKontext, cache: ICacheHandler | undefined) => Promise<unknown>;

/** Ein Base-Dog mit Google-Anmeldung, der tut, was der Fall gerade will (`KoDog.plan`). Cachebar wie der Drive-Dog. */
class KoDog extends Dog<unknown> implements ILaufKontextEmpfaenger {
    static readonly anmeldung: readonly Anmeldung[] = [{ art: 'google', rechte: ['drive.file'], wozu: 'Kennel-Ordner lesen (Test)' }];
    static readonly cacheClass = 'persoenlich';
    static plan: Plan = async () => null;
    private kontext: IBaseDogLaufKontext | null = null;
    private cache: ICacheHandler | undefined;
    get name(): string {
        return 'KoDog';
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
    setCacheHandler(handler: ICacheHandler): void {
        this.cache = handler;
    }
    protected yieldCollectorFactory = async (): Promise<unknown> => {
        if (!this.kontext) throw new Error('kein Lauf-Kontext');
        return KoDog.plan(this.kontext, this.cache);
    };
}

/** Ein Cache im Speicher (wie der Dienst: ein Topf fuer alle Kennels). */
class SpeicherCache implements ICacheHandler {
    readonly eintraege = new Map<string, unknown>();
    async get<T>(key: string): Promise<T | undefined> {
        return this.eintraege.get(key) as T | undefined;
    }
    async set<T>(key: string, value: T): Promise<void> {
        this.eintraege.set(key, value);
    }
    async has(key: string): Promise<boolean> {
        return this.eintraege.has(key);
    }
    async getOrFetch<T>(key: string, _ttlMs: number, factory: () => Promise<T>): Promise<T> {
        if (this.eintraege.has(key)) return this.eintraege.get(key) as T;
        const wert = await factory();
        this.eintraege.set(key, wert);
        return wert;
    }
    async invalidate(key: string): Promise<void> {
        this.eintraege.delete(key);
    }
    async invalidateByPrefix(prefix: string): Promise<void> {
        for (const key of [...this.eintraege.keys()]) if (key.startsWith(prefix)) this.eintraege.delete(key);
    }
    async prune(): Promise<void> {}
    getTileFeatureCache(): ITileFeatureCache {
        return {} as ITileFeatureCache;
    }
}

/** Ein Aufruf mit der Kennel-Ordner-Verbindung und was zurueckkam. */
interface RohErgebnis {
    status?: number;
    json?: unknown;
    text?: string;
    fehler?: string;
}

interface RohLauf {
    kennel: boolean;
    voll: boolean;
    ergebnisse: RohErgebnis[];
}

export class KennelOrdnerTests {
    static readonly PREFIX = 'ko-test-';
    static readonly K = 'startup-ko-kennel';
    static readonly K_OHNE = 'startup-ko-ohne-schalter';
    static readonly K_ZWEI = 'startup-ko-zwei';
    static readonly K_UEB = 'startup-ko-uebertragung';
    private static readonly NO_STATS = {
        incrementKennelCalls: async () => {},
        readKennelCallAggregates: async () => [],
        deleteKennelStats: async () => {},
    } as unknown as IKennelStatsStore;

    private readonly keyring = MasterKeyring.fromKeys({ 1: randomBytes(32) });
    private readonly welt = new KoWelt('ko');
    private readonly packs = BaseDogPacks.fromLoadedModules();
    private readonly paketVon: PaketVon = (dog) => this.packs.packageOf(dog);
    private readonly baseDogs: IKennelRunDeps['baseDogsMap'];
    private readonly cache = new SpeicherCache();
    private prisma!: PrismaClient;
    /** Die erste Version von K (mit Schalter) — fuer den Fall `?version=`. */
    private kVersion = '';
    private google!: GoogleVerbindungen;
    private grenzen!: DateiGrenzen;
    private handler!: KennelRunHandler;
    /** Die Dateien im Drive des Besitzers O. */
    private d!: Record<'wurzel' | 'kennelOrdner' | 'a' | 'b' | 'unter' | 'papierkorb' | 'wurzelDatei' | 'raus' | 'gross', FakeFile>;

    constructor(
        private readonly addResult: TestResultSink,
        private readonly deps: KennelOrdnerTestDeps,
    ) {
        this.baseDogs = new Map(deps.baseDogsMap);
        this.baseDogs.set(KoDog.name, KoDog);
        this.baseDogs.set(DriveDateienRetriever.name, DriveDateienRetriever);
        this.baseDogs.set(DriveDateiAusgabeRetriever.name, DriveDateiAusgabeRetriever);
    }

    /** Text als Bytes (die Attrappe nimmt nur Bytes). */
    private static bytes(text: string): Uint8Array {
        return new TextEncoder().encode(text);
    }

    private static nutzer(n: 'o' | 'e' | 'p' | 'n'): string {
        return `${KennelOrdnerTests.PREFIX}${n}`;
    }
    private get O(): string {
        return KennelOrdnerTests.nutzer('o');
    }
    private get E(): string {
        return KennelOrdnerTests.nutzer('e');
    }
    private get P(): string {
        return KennelOrdnerTests.nutzer('p');
    }
    private get N(): string {
        return KennelOrdnerTests.nutzer('n');
    }

    async run(): Promise<void> {
        const kennels = new TestKennels(this.deps.nodesStore, this.deps.kennelsController);
        const ids = [KennelOrdnerTests.K, KennelOrdnerTests.K_OHNE, KennelOrdnerTests.K_ZWEI, KennelOrdnerTests.K_UEB];
        try {
            this.prisma = createPrismaAuthClient();
            await this.aufraeumen();
        } catch (error) {
            this.addResult('Kennel-Ordner: Auth-DB erreichbar', false, String(error));
            await this.prisma?.$disconnect().catch(() => undefined);
            return;
        }
        await kennels.removeLeftovers(ids);
        try {
            try {
                await this.aufbau(kennels);
            } catch (error) {
                this.addResult('Kennel-Ordner: Aufbau', false, error instanceof Error ? error.message : String(error));
                return;
            }
            await this.check('Kennel-Ordner: Editor liest Liste und Text ueber die Verbindung des Besitzers, nie die eigene', () =>
                this.editorLiestFall(),
            );
            await this.check('Kennel-Ordner: ein geteilter fremder Ordner mit denselben Markern zaehlt nie (Nira)', () =>
                this.fremderOrdnerFall(),
            );
            await this.check('Kennel-Ordner: ausserhalb des Ordners (Wurzel, hinausgeschoben, Papierkorb, Unterordner) 404', () =>
                this.ausserhalbFall(),
            );
            await this.check('Kennel-Ordner: q/fields/spaces ersetzt, kein owners; fremder Parameter, Pfad, Host, POST abgelehnt', () =>
                this.manipulationFall(),
            );
            await this.check('Kennel-Ordner: gemischter Kennel — keine volle Verbindung, aber der Ordner; ohne Schalter nichts', () =>
                this.schalterFall(),
            );
            await this.check('Kennel-Ordner: Uebertragung schneidet ab (Editor, alter und neuer Besitzer), Fingerabdruck neu', () =>
                this.uebertragungFall(),
            );
            await this.check('Kennel-Ordner: Cache der Base-Dogs je Kennel — ein Editor, zwei Besitzer, je der richtige Ordner', () =>
                this.cacheFall(),
            );
            await this.check(
                'Kennel-Ordner: Editor zaehlt gegen besucherAbrufeTag (429), kleiner Bereich kein Abruf, bytes=1- schon, Besitzer nie; 413',
                () => this.zaehlenFall(),
            );
            await this.check(
                '/k/datei: anonym zaehlt, Besitzer nicht, 429 tageslimit_besitzer, ?link= einer Freigabe zaehlt (ohne Zeile nie), 413',
                () => this.dateiAbrufFall(),
            );
            await this.check('Kennel-Ordner: Editor erfaehrt den Verbindungszustand des Besitzers nicht (abgelaufen = 503)', () =>
                this.zustandFall(),
            );
            // Zuletzt: schaltet den Ordner von K ab.
            await this.check('Kennel-Ordner: Schalter aus — auch eine alte Version (?version=) mit Schalter oeffnet nichts', () =>
                this.versionFall(),
            );
            // Nach versionFall (es braucht K mit Schalter an als Kopfversion); beginnt mit Schalter aus, endet aus.
            await this.check('Kennel-Ordner: Schalter im Fingerabdruck; Umschalten verwirft die Ergebnisse der Lineage (Nira)', () =>
                this.ergebnisCacheFall(),
            );
        } finally {
            setzeOeffentlichFetch(null);
            await kennels.cleanup();
            await this.aufraeumen().catch(() => undefined);
            await this.prisma.$disconnect().catch(() => undefined);
        }
    }

    private async check(name: string, fall: () => Promise<void>): Promise<void> {
        try {
            await fall();
            this.addResult(name, true);
        } catch (error) {
            this.addResult(name, false, error instanceof Error ? error.message : String(error));
        }
    }

    private static erwarte(bedingung: unknown, text: string): void {
        if (!bedingung) throw new Error(text);
    }

    private async aufraeumen(): Promise<void> {
        const wo = { where: { userId: { startsWith: KennelOrdnerTests.PREFIX } } };
        await this.prisma.userVerbindung.deleteMany(wo);
        await this.prisma.dateiGrenze.deleteMany(wo);
        await this.prisma.dateiFreigabe.deleteMany({ where: { ownerId: { startsWith: KennelOrdnerTests.PREFIX } } });
    }

    // --- Aufbau ---

    private async aufbau(kennels: TestKennels): Promise<void> {
        const store = new VerbindungsStore(this.prisma, this.keyring);
        const oauth = new GoogleOAuthKlient(
            { clientId: 'ko-client', clientSecret: 'ko-secret', redirectUri: `https://slopdogs.test${GoogleOAuthKlient.CALLBACK_PFAD}` },
            this.welt.fetch,
        );
        this.google = new GoogleVerbindungen(store, oauth, { fetch: this.welt.fetch });
        this.grenzen = new DateiGrenzen(this.prisma as unknown as DateiGrenzenPrisma);
        this.handler = this.neuerHandler(undefined);
        for (const user of [this.O, this.E, this.P, this.N]) {
            await store.speichere(user, 'google', {
                refreshToken: this.welt.neuerRefresh(user),
                rechte: ['drive.file', 'openid'],
                kontoMail: `${user}@example.test`,
            });
        }
        this.d = this.ordnerVonO();
        // E hat ein eigenes Drive mit einer Datei — sie darf nie in einem Ergebnis auftauchen.
        this.welt.drive(this.E).addFile({
            name: 'e-eigen.txt',
            mimeType: 'text/plain',
            appProperties: { slopdogs: 'datei' },
            content: KennelOrdnerTests.bytes('e'),
        });
        this.kennelOrdner(this.P, KennelOrdnerTests.K_ZWEI, 'p.txt');
        this.kennelOrdner(this.O, KennelOrdnerTests.K_UEB, 'u.txt', this.d.wurzel.id);

        // Gemischt: je ein Dog von Besitzer und Editor — fuer keinen von beiden sind alle Dogs aus eigener Hand.
        const dogO = await kennels.codeDog('KoBesitzerDog', 'return 0;', { visibility: 'public', ownerId: this.O });
        const dogE = await kennels.codeDog('KoEditorDog', 'return 1;', { visibility: 'public', ownerId: this.E });
        const gemischt = ['base:KoDog', dogO.lineageId, dogE.lineageId];
        const basis = { visibility: 'public' as const, ownerId: this.O, editors: [this.E] };
        this.kVersion = (await kennels.kennel({ id: KennelOrdnerTests.K, dogIds: gemischt, ...basis, kennelOrdnerVon: this.O })).versionId;
        await kennels.kennel({ id: KennelOrdnerTests.K_OHNE, dogIds: gemischt, ...basis });
        await kennels.kennel({ id: KennelOrdnerTests.K_UEB, dogIds: ['base:KoDog'], ...basis, kennelOrdnerVon: this.O });
        await kennels.kennel({
            id: KennelOrdnerTests.K_ZWEI,
            dogIds: ['base:KoDog'],
            visibility: 'public',
            ownerId: this.P,
            editors: [this.E],
            kennelOrdnerVon: this.P,
        });
    }

    /** Wurzel `SlopDogs`, Kennel-Ordner von K und alles, was nicht hinein gehoert, im Drive von O. */
    private ordnerVonO(): KennelOrdnerTests['d'] {
        const drive = this.welt.drive(this.O);
        const K = KennelOrdnerTests.K;
        const wurzel = drive.addFile({ name: 'SlopDogs', mimeType: ORDNER_MIME, appProperties: { slopdogs: 'ordner' } });
        const kennelOrdner = drive.addFile({
            name: K,
            mimeType: ORDNER_MIME,
            parents: [wurzel.id],
            appProperties: { slopdogs: 'kennel', kennel: K },
        });
        const imOrdner = { parents: [kennelOrdner.id], appProperties: { slopdogs: 'datei', kennel: K } };
        return {
            wurzel,
            kennelOrdner,
            a: drive.addFile({ name: 'a.txt', mimeType: 'text/plain', content: KennelOrdnerTests.bytes('hallo kennel'), ...imOrdner }),
            b: drive.addFile({ name: 'b.json', mimeType: 'application/json', content: KennelOrdnerTests.bytes('{"b":1}'), ...imOrdner }),
            unter: drive.addFile({ name: 'unter', mimeType: ORDNER_MIME, ...imOrdner }),
            papierkorb: drive.addFile({
                name: 'weg.txt',
                mimeType: 'text/plain',
                content: KennelOrdnerTests.bytes('weg'),
                trashed: true,
                ...imOrdner,
            }),
            wurzelDatei: drive.addFile({
                name: 'wurzel.txt',
                mimeType: 'text/plain',
                content: KennelOrdnerTests.bytes('geheim in der Wurzel'),
                parents: [wurzel.id],
                appProperties: { slopdogs: 'datei' },
            }),
            // Hinausgeschoben: traegt den Marker des Kennels noch, liegt aber nicht mehr im Ordner.
            raus: drive.addFile({
                name: 'raus.txt',
                mimeType: 'text/plain',
                content: KennelOrdnerTests.bytes('verschoben'),
                parents: [wurzel.id],
                appProperties: { slopdogs: 'datei', kennel: K },
            }),
            gross: drive.addFile({
                name: 'gross.bin',
                mimeType: 'application/octet-stream',
                content: new Uint8Array(1_572_864),
                ...imOrdner,
            }),
        };
    }

    /** Ein Kennel-Ordner mit einer Datei (eigene Wurzel, wenn keine gegeben ist). */
    private kennelOrdner(user: string, kennelId: string, datei: string, wurzelId?: string): void {
        const drive = this.welt.drive(user);
        const wurzel = wurzelId ?? drive.addFile({ name: 'SlopDogs', mimeType: ORDNER_MIME, appProperties: { slopdogs: 'ordner' } }).id;
        const ordner = drive.addFile({
            name: kennelId,
            mimeType: ORDNER_MIME,
            parents: [wurzel],
            appProperties: { slopdogs: 'kennel', kennel: kennelId },
        });
        drive.addFile({
            name: datei,
            mimeType: 'text/plain',
            content: KennelOrdnerTests.bytes(datei),
            parents: [ordner.id],
            appProperties: { slopdogs: 'datei', kennel: kennelId },
        });
    }

    private neuerHandler(cache: ICacheHandler | undefined): KennelRunHandler {
        const handler = new KennelRunHandler({
            kennelsController: this.deps.kennelsController,
            nodesStore: this.deps.nodesStore,
            baseDogsMap: this.baseDogs,
            callCounter: new KennelCallCounter(KennelOrdnerTests.NO_STATS, { flushIntervalMs: 0 }),
            grenzen: this.grenzen,
            ...(cache ? { cacheHandler: cache } : {}),
        });
        handler.useVerbindungen(this.google);
        return handler;
    }

    // --- Laufzeug ---

    /** Ein Lauf als `user` mit diesem Plan; der Lead ist base:KoDog. */
    private async lauf(
        kennelId: string,
        user: string | null,
        plan: Plan,
        handler: KennelRunHandler = this.handler,
        version?: string,
    ): Promise<{ wert: unknown; persoenlich: readonly string[]; config: IKennelConfig }> {
        KoDog.plan = plan;
        const config = await handler.loadKennelConfig(kennelId, version);
        if (!config) throw new Error(`Kennel ${kennelId} nicht geladen`);
        const capability: VmGlobalCapabilityContext = { userId: user, isSuperUser: false };
        const waves = await handler.runKennel(config, {}, undefined, capability, undefined, { source: 'api-run' });
        const outcome = LeadOutcome.of(waves, config.dogIds?.[0]);
        if (outcome.status !== 'ok') throw new Error(`Lauf ${kennelId} als ${String(user)}: ${outcome.status} ${outcome.error ?? ''}`);
        return { wert: outcome.result, persoenlich: KeyRunState.forResult(waves).personalUses, config };
    }

    /** Der echte Lesevorgang des Drive-Dogs (leseDrive) mit diesen Parametern. */
    private static lesen(params: { datei?: string; inhalt?: 'text'; bereich?: 'kennel' } = {}): Plan {
        return (kontext, cache) =>
            leseDrive(
                kontext,
                { datei: params.datei ?? null, inhalt: params.inhalt ?? null, seite: null, bereich: params.bereich ?? null },
                cache,
            );
    }

    /** Rohe Aufrufe mit der Kennel-Ordner-Verbindung; dazu, ob es die volle Verbindung gab. */
    private static roh(auftraege: Array<{ url: string; init?: VerbindungsAnfrage }>): Plan {
        return async (kontext) => {
            const voll = await kontext.verbindung('google');
            const v = await kontext.kennelVerbindung?.('google');
            const ergebnis: RohLauf = { kennel: !!v, voll: !!voll, ergebnisse: [] };
            if (!v) return ergebnis;
            for (const { url, init } of auftraege) {
                try {
                    const r = await v.fetch(url, init);
                    const typ = r.headers.get('content-type') ?? '';
                    ergebnis.ergebnisse.push(
                        typ.includes('json') ? { status: r.status, json: await r.json() } : { status: r.status, text: await r.text() },
                    );
                } catch (err) {
                    ergebnis.ergebnisse.push({ fehler: String((err as { code?: unknown })?.code ?? err) });
                }
            }
            return ergebnis;
        };
    }

    private static namen(ergebnis: unknown): string[] {
        const e = ergebnis as DriveDateienErgebnis & { dateien?: Array<{ name: string }> };
        return (e.dateien ?? []).map((d) => d.name).sort();
    }

    // --- 1. Editor liest ---

    private async editorLiestFall(): Promise<void> {
        const driveO = this.welt.drive(this.O);
        const driveE = this.welt.drive(this.E);
        const vorherE = driveE.calls.length;
        const vorherO = driveO.calls.length;
        const liste = await this.lauf(KennelOrdnerTests.K, this.E, KennelOrdnerTests.lesen());
        const l = liste.wert as { verbunden?: boolean; bereich?: string };
        KennelOrdnerTests.erwarte(l.verbunden === true && l.bereich === 'kennel', `Liste: ${JSON.stringify(liste.wert)}`);
        KennelOrdnerTests.erwarte(
            JSON.stringify(KennelOrdnerTests.namen(liste.wert)) === JSON.stringify(['a.txt', 'b.json', 'gross.bin']),
            `Liste nur der Ordner: ${JSON.stringify(KennelOrdnerTests.namen(liste.wert))}`,
        );
        KennelOrdnerTests.erwarte(liste.persoenlich.includes('kennelverbindung:google'), `nicht persoenlich: ${liste.persoenlich}`);
        const text = await this.lauf(KennelOrdnerTests.K, this.E, KennelOrdnerTests.lesen({ datei: this.d.a.id, inhalt: 'text' }));
        KennelOrdnerTests.erwarte((text.wert as { text?: string }).text === 'hallo kennel', `Text: ${JSON.stringify(text.wert)}`);
        KennelOrdnerTests.erwarte(driveE.calls.length === vorherE, 'das Drive des Editors wurde gerufen');
        const aufrufe = driveO.calls.slice(vorherO);
        KennelOrdnerTests.erwarte(
            aufrufe.length > 0 && aufrufe.every((c) => c.method === 'GET'),
            'nicht ueber O gelesen oder nicht nur GET',
        );
    }

    // --- Fremder Ordner (Nira) ---

    /** Jemand teilt mit O eine Wurzel und einen Kennel-Ordner mit denselben Markern: der Editor sieht nichts daraus. */
    private async fremderOrdnerFall(): Promise<void> {
        const drive = this.welt.drive(this.O);
        const wurzel = drive.addFile({ name: 'SlopDogs', mimeType: ORDNER_MIME, appProperties: { slopdogs: 'ordner' }, fremd: true });
        const ordner = drive.addFile({
            name: KennelOrdnerTests.K,
            mimeType: ORDNER_MIME,
            parents: [wurzel.id],
            appProperties: { slopdogs: 'kennel', kennel: KennelOrdnerTests.K },
            fremd: true,
        });
        const datei = drive.addFile({
            name: 'untergeschoben.txt',
            mimeType: 'text/plain',
            parents: [ordner.id],
            content: KennelOrdnerTests.bytes('fremd'),
            appProperties: { slopdogs: 'datei', kennel: KennelOrdnerTests.K },
        });
        try {
            const liste = await this.lauf(KennelOrdnerTests.K, this.E, KennelOrdnerTests.lesen({ bereich: 'kennel' }));
            const namen = KennelOrdnerTests.namen(liste.wert);
            KennelOrdnerTests.erwarte(!namen.includes('untergeschoben.txt') && namen.includes('a.txt'), `Liste: ${namen.join()}`);
            const roh = (await this.lauf(KennelOrdnerTests.K, this.E, KennelOrdnerTests.roh([{ url: `${API}/${datei.id}?alt=media` }])))
                .wert as RohLauf;
            KennelOrdnerTests.erwarte(
                roh.ergebnisse[0]?.status === 404,
                `Inhalt aus dem fremden Ordner: ${JSON.stringify(roh.ergebnisse)}`,
            );
        } finally {
            for (const f of [datei, ordner, wurzel]) drive.files.delete(f.id);
        }
    }

    // --- 2. Ausserhalb ---

    private async ausserhalbFall(): Promise<void> {
        const driveO = this.welt.drive(this.O);
        for (const [name, datei] of [
            ['Wurzel', this.d.wurzelDatei],
            ['hinausgeschoben (Marker kennel= bleibt)', this.d.raus],
            ['Papierkorb', this.d.papierkorb],
            ['Unterordner', this.d.unter],
        ] as const) {
            const vorher = driveO.calls.length;
            const meta = await this.lauf(KennelOrdnerTests.K, this.E, KennelOrdnerTests.lesen({ datei: datei.id, inhalt: 'text' }));
            const m = meta.wert as { verbunden?: boolean; fehler?: { code?: string }; text?: string; datei?: unknown };
            KennelOrdnerTests.erwarte(
                m.verbunden === true && m.fehler?.code === 'nicht_gefunden' && m.text === undefined && m.datei === undefined,
                `${name}: ${JSON.stringify(meta.wert)}`,
            );
            const roh = (await this.lauf(KennelOrdnerTests.K, this.E, KennelOrdnerTests.roh([{ url: `${API}/${datei.id}?alt=media` }])))
                .wert as RohLauf;
            KennelOrdnerTests.erwarte(roh.ergebnisse[0]?.status === 404, `${name} Inhalt: ${JSON.stringify(roh.ergebnisse)}`);
            const media = driveO.calls.slice(vorher).filter((c) => c.url.includes('alt=media'));
            KennelOrdnerTests.erwarte(media.length === 0, `${name}: Inhalt bei Google geholt`);
        }
    }

    // --- 3. Manipulation ---

    private async manipulationFall(): Promise<void> {
        const driveO = this.welt.drive(this.O);
        const vorher = driveO.calls.length;
        const q = encodeURIComponent("'root' in parents or trashed=false");
        const felder = encodeURIComponent('nextPageToken,files(id,name,owners,permissions,sharingUser,parents)');
        const lauf = (
            await this.lauf(
                KennelOrdnerTests.K,
                this.E,
                KennelOrdnerTests.roh([
                    { url: `${API}?q=${q}&fields=${felder}&spaces=appDataFolder&pageSize=50` },
                    { url: `${API}/${this.d.a.id}?fields=${encodeURIComponent('owners,permissions,parents')}` },
                    { url: `${API}?corpora=allDrives` },
                    { url: `${API}?orderBy=quotaBytesUsed` },
                    { url: `${API}?pageSize=5000` },
                    { url: `${API}/${this.d.a.id}?alt=media&acknowledgeAbuse=true` },
                    { url: `${API}/${this.d.a.id}/permissions` },
                    { url: `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart` },
                    { url: `https://evil.example/drive/v3/files` },
                    { url: `${API}/${this.d.a.id}`, init: { method: 'PATCH', body: '{"trashed":true}' } },
                    { url: `${API}?q=a&q=b` },
                ]),
            )
        ).wert as RohLauf;
        const [liste, meta, ...abgelehnt] = lauf.ergebnisse;
        const dateien = ((liste?.json as { files?: Array<Record<string, unknown>> })?.files ?? []).map((f) => f);
        const namen = dateien.map((f) => String(f.name)).sort();
        KennelOrdnerTests.erwarte(
            liste?.status === 200 && JSON.stringify(namen) === JSON.stringify(['a.txt', 'b.json', 'gross.bin']),
            `Liste trotz q-Manipulation: ${JSON.stringify(liste)}`,
        );
        KennelOrdnerTests.erwarte(
            dateien.every((f) => !('owners' in f) && !('permissions' in f) && !('parents' in f) && !('sharingUser' in f)),
            `Felder nicht ersetzt: ${JSON.stringify(dateien)}`,
        );
        const m = meta?.json as Record<string, unknown> | undefined;
        KennelOrdnerTests.erwarte(
            meta?.status === 200 && m?.id === this.d.a.id && !('owners' in m) && !('parents' in m),
            `Metadaten: ${JSON.stringify(meta)}`,
        );
        KennelOrdnerTests.erwarte(
            abgelehnt.every((r) => r.fehler === 'kennel_ordner_abgelehnt'),
            `nicht abgelehnt: ${JSON.stringify(abgelehnt)}`,
        );
        // Was bei Google ankam: nur GET, q und fields vom Server, nie 'root', nie owners.
        const aufrufe = driveO.calls.slice(vorher);
        const listen = aufrufe.filter((c) => new URL(c.url).pathname === '/drive/v3/files');
        KennelOrdnerTests.erwarte(
            aufrufe.every((c) => c.method === 'GET'),
            'nicht nur GET bei Google',
        );
        KennelOrdnerTests.erwarte(
            listen.length > 0 &&
                listen.every((c) => {
                    const u = new URL(c.url);
                    return !u.searchParams.get('q')?.includes('root') && !String(u.searchParams.get('fields')).includes('owners');
                }),
            `q/fields bei Google: ${listen.map((c) => c.url).join(' | ')}`,
        );
        KennelOrdnerTests.erwarte(
            aufrufe.every((c) => !c.url.includes('corpora') && !c.url.includes('quotaBytesUsed') && !c.url.includes('/permissions')),
            'ein abgelehnter Aufruf kam bei Google an',
        );
    }

    // --- 4. Schalter ---

    private async schalterFall(): Promise<void> {
        const probe = KennelOrdnerTests.roh([{ url: `${API}?pageSize=10` }]);
        const editor = (await this.lauf(KennelOrdnerTests.K, this.E, probe)).wert as RohLauf;
        KennelOrdnerTests.erwarte(editor.kennel && !editor.voll, `Editor im gemischten Kennel: ${JSON.stringify(editor)}`);
        const besitzer = (await this.lauf(KennelOrdnerTests.K, this.O, probe)).wert as RohLauf;
        KennelOrdnerTests.erwarte(besitzer.kennel && !besitzer.voll, `Besitzer im gemischten Kennel: ${JSON.stringify(besitzer)}`);
        const vorher = this.welt.aufrufe();
        for (const user of [this.E, this.O]) {
            const ohne = (await this.lauf(KennelOrdnerTests.K_OHNE, user, probe)).wert as RohLauf;
            KennelOrdnerTests.erwarte(!ohne.kennel && !ohne.voll, `ohne Schalter (${user}): ${JSON.stringify(ohne)}`);
        }
        KennelOrdnerTests.erwarte(this.welt.aufrufe() === vorher, 'ohne Schalter wurde Drive gerufen');
        // Ein Fremder (P) im Kennel von O: nichts.
        const fremd = (await this.lauf(KennelOrdnerTests.K, this.P, probe)).wert as RohLauf;
        KennelOrdnerTests.erwarte(!fremd.kennel && !fremd.voll, `Fremder: ${JSON.stringify(fremd)}`);
    }

    // --- 5. Uebertragung ---

    private async uebertragungFall(): Promise<void> {
        const K = KennelOrdnerTests.K_UEB;
        const probe = KennelOrdnerTests.roh([{ url: `${API}?pageSize=10` }]);
        const vorher = (await this.lauf(K, this.E, probe)).wert as RohLauf;
        const namenVorher = ((vorher.ergebnisse[0]?.json as { files?: Array<{ name: string }> })?.files ?? []).map((f) => f.name);
        KennelOrdnerTests.erwarte(vorher.kennel && namenVorher.join() === 'u.txt', `vor der Uebertragung: ${JSON.stringify(vorher)}`);
        const fingerabdruecke = new KennelFingerprints(this.handler.cacheClasses, () => 'ko-stempel');
        const configVorher = await this.handler.loadKennelConfig(K);
        if (!configVorher) throw new Error('Kennel fehlt');
        const hashVorher = (await fingerabdruecke.of(configVorher)).hash;

        const grant = getAclTools().find((t) => t.name === 'grant_access');
        if (!grant) throw new Error('grant_access fehlt');
        const r = await grant.handler({ entity_type: 'kennel', id: K, user: this.N, role: 'owner' }, this.als(this.O), this.toolDeps());
        KennelOrdnerTests.erwarte(!r.isError, `Uebertragung: ${r.content[0]?.text ?? ''}`);
        const kopf = (await this.deps.kennelsController.getById(K)).data as {
            ownerId?: string;
            editors?: unknown;
            kennelOrdnerVon?: string | null;
        } | null;
        KennelOrdnerTests.erwarte(
            kopf?.ownerId === this.N && !kopf.editors && (kopf.kennelOrdnerVon ?? null) === null,
            `Kopf nach Uebertragung: ${JSON.stringify(kopf)}`,
        );
        const aufrufe = this.welt.aufrufe();
        for (const user of [this.E, this.O, this.N]) {
            const nach = (await this.lauf(K, user, probe)).wert as RohLauf;
            KennelOrdnerTests.erwarte(!nach.kennel, `nach Uebertragung bekommt ${user} den Ordner: ${JSON.stringify(nach)}`);
        }
        KennelOrdnerTests.erwarte(this.welt.aufrufe() === aufrufe, 'nach Uebertragung wurde Drive gerufen');
        const configNach = await this.handler.loadKennelConfig(K);
        if (!configNach) throw new Error('Kennel fehlt nach Uebertragung');
        const hashNach = (await new KennelFingerprints(this.handler.cacheClasses, () => 'ko-stempel').of(configNach)).hash;
        KennelOrdnerTests.erwarte(hashNach !== hashVorher, 'Fingerabdruck des Ergebnis-Caches unveraendert nach Uebertragung');
    }

    // --- 6. Cache je Kennel ---

    private async cacheFall(): Promise<void> {
        const handler = this.neuerHandler(this.cache);
        const liste = KennelOrdnerTests.lesen({ bereich: 'kennel' });
        const eins = await this.lauf(KennelOrdnerTests.K, this.E, liste, handler);
        const zwei = await this.lauf(KennelOrdnerTests.K_ZWEI, this.E, liste, handler);
        const nochmal = await this.lauf(KennelOrdnerTests.K, this.E, liste, handler);
        KennelOrdnerTests.erwarte(
            JSON.stringify(KennelOrdnerTests.namen(eins.wert)) === JSON.stringify(['a.txt', 'b.json', 'gross.bin']),
            `K: ${JSON.stringify(eins.wert)}`,
        );
        KennelOrdnerTests.erwarte(
            JSON.stringify(KennelOrdnerTests.namen(zwei.wert)) === JSON.stringify(['p.txt']),
            `K2 (Besitzer P): ${JSON.stringify(zwei.wert)}`,
        );
        KennelOrdnerTests.erwarte(
            JSON.stringify(KennelOrdnerTests.namen(nochmal.wert)) === JSON.stringify(KennelOrdnerTests.namen(eins.wert)),
            `K nochmal: ${JSON.stringify(nochmal.wert)}`,
        );
        const schluessel = [...this.cache.eintraege.keys()];
        KennelOrdnerTests.erwarte(schluessel.length >= 2, `Cache nicht benutzt: ${schluessel.join(' | ')}`);
        KennelOrdnerTests.erwarte(
            schluessel.every((k) => k.startsWith('kennel:')),
            `persoenlicher Schluessel ohne Kennel: ${schluessel.join(' | ')}`,
        );
        // Nira: im gemischten K hat der Editor nur die Ordner-Freigabe — eigener Namensraum `ordner:<id>:`, nie `nutzer:`. In
        // K_ZWEI (nur Base-Dogs, E in der Hand) hat er auch die volle eigene Verbindung: dort `nutzer:<id>:`.
        const inK = schluessel.filter((k) => k.startsWith(`kennel:${encodeURIComponent(KennelOrdnerTests.K)}:`));
        KennelOrdnerTests.erwarte(
            inK.length > 0 && inK.every((k) => k.includes(`:ordner:${encodeURIComponent(this.E)}:`)),
            `Namensraum des Editors in K: ${schluessel.join(' | ')}`,
        );
    }

    // --- 7. Zaehlen ---

    private async zaehlenFall(): Promise<void> {
        const medien = (id: string, range?: string) =>
            KennelOrdnerTests.roh([{ url: `${API}/${id}?alt=media`, ...(range ? { init: { headers: { range } } } : {}) }]);
        // Frischer Tageszaehler: die Zeile von O neu (ein frueherer Fall darf nicht mitzaehlen).
        await this.prisma.dateiGrenze.deleteMany({ where: { userId: this.O } });
        await this.grenzen.setze(this.O, { besucherAbrufeTag: 1, besucherMbTag: 0, maxDateiMb: 25 });
        try {
            const erst = (await this.lauf(KennelOrdnerTests.K, this.E, medien(this.d.a.id))).wert as RohLauf;
            KennelOrdnerTests.erwarte(erst.ergebnisse[0]?.text === 'hallo kennel', `erster Abruf: ${JSON.stringify(erst)}`);
            KennelOrdnerTests.erwarte((await this.grenzen.stand(this.O)).heute.abrufe === 1, 'erster Abruf nicht gezaehlt');
            const zweit = (await this.lauf(KennelOrdnerTests.K, this.E, medien(this.d.b.id))).wert as RohLauf;
            KennelOrdnerTests.erwarte(zweit.ergebnisse[0]?.fehler === 'tageslimit_besitzer', `ueber der Grenze: ${JSON.stringify(zweit)}`);
            // Ein kleiner Bereich, der nicht bei 0 beginnt, ist kein neuer Abruf (Player holen Stuecke).
            const stueck = (await this.lauf(KennelOrdnerTests.K, this.E, medien(this.d.a.id, 'bytes=2-4'))).wert as RohLauf;
            KennelOrdnerTests.erwarte(stueck.ergebnisse[0]?.status === 206, `Bereich: ${JSON.stringify(stueck)}`);
            // Xata M1: `bytes=1-` traegt fast die ganze Datei — zaehlt als Abruf, also ueber der Grenze.
            const fast = (await this.lauf(KennelOrdnerTests.K, this.E, medien(this.d.a.id, 'bytes=1-'))).wert as RohLauf;
            KennelOrdnerTests.erwarte(fast.ergebnisse[0]?.fehler === 'tageslimit_besitzer', `bytes=1-: ${JSON.stringify(fast)}`);
            const besitzer = (await this.lauf(KennelOrdnerTests.K, this.O, medien(this.d.a.id))).wert as RohLauf;
            KennelOrdnerTests.erwarte(besitzer.ergebnisse[0]?.text === 'hallo kennel', `Besitzer: ${JSON.stringify(besitzer)}`);
            KennelOrdnerTests.erwarte((await this.grenzen.stand(this.O)).heute.abrufe === 1, 'Besitzer oder Bereich wurde gezaehlt');
            await this.grenzen.setze(this.O, { besucherAbrufeTag: 0, maxDateiMb: 1 });
            const gross = (await this.lauf(KennelOrdnerTests.K, this.E, medien(this.d.gross.id))).wert as RohLauf;
            KennelOrdnerTests.erwarte(gross.ergebnisse[0]?.status === 413, `groesser als maxDateiMb: ${JSON.stringify(gross.ergebnisse)}`);
        } finally {
            await this.grenzen.setze(this.O, { besucherAbrufeTag: 0, besucherMbTag: 0, maxDateiMb: 25 });
        }
    }

    // --- Zustand verborgen (Xata N2) ---

    /** Abgelaufene Verbindung von O: der Editor bekommt trotzdem die Ordner-Verbindung, sie scheitert neutral mit 503. */
    private async zustandFall(): Promise<void> {
        await this.prisma.userVerbindung.updateMany({ where: { userId: this.O, anbieter: 'google' }, data: { ungueltigSeit: new Date() } });
        try {
            const roh = (await this.lauf(KennelOrdnerTests.K, this.E, KennelOrdnerTests.roh([{ url: `${API}/${this.d.a.id}?alt=media` }])))
                .wert as RohLauf;
            KennelOrdnerTests.erwarte(
                roh.kennel === true && roh.ergebnisse[0]?.fehler === 'kennel_ordner_nicht_lesbar',
                `abgelaufen: ${JSON.stringify(roh)}`,
            );
            // Auch der Drive-Dog selbst: kein verbunden:false, kein Grund — nur ein neutraler Fehler (nicht aus dem Cache).
            const dog = (await this.lauf(KennelOrdnerTests.K, this.E, KennelOrdnerTests.lesen({ datei: this.d.gross.id }))).wert as {
                verbunden?: boolean;
                grund?: string;
                fehler?: { code?: string };
            };
            KennelOrdnerTests.erwarte(
                dog.verbunden === true && dog.grund === undefined && dog.fehler?.code === 'kennel_ordner_nicht_lesbar',
                `Drive-Dog, abgelaufen: ${JSON.stringify(dog)}`,
            );
        } finally {
            await this.prisma.userVerbindung.updateMany({ where: { userId: this.O, anbieter: 'google' }, data: { ungueltigSeit: null } });
        }
        // Nira: kein Ordner gefunden ist fuer den Editor dasselbe wie eine unbrauchbare Verbindung; der Besitzer sieht leer.
        const marker = this.d.kennelOrdner.appProperties;
        this.d.kennelOrdner.appProperties = { ...marker, kennel: 'verlegt' };
        try {
            const liste = KennelOrdnerTests.roh([{ url: `${API}?pageSize=10` }]);
            const editor = (await this.lauf(KennelOrdnerTests.K, this.E, liste)).wert as RohLauf;
            KennelOrdnerTests.erwarte(
                editor.ergebnisse[0]?.fehler === 'kennel_ordner_nicht_lesbar',
                `Editor ohne Ordner: ${JSON.stringify(editor)}`,
            );
            const besitzer = (await this.lauf(KennelOrdnerTests.K, this.O, liste)).wert as RohLauf;
            const files = (besitzer.ergebnisse[0]?.json as { files?: unknown[] } | undefined)?.files;
            KennelOrdnerTests.erwarte(
                besitzer.ergebnisse[0]?.status === 200 && Array.isArray(files) && files.length === 0,
                `Besitzer ohne Ordner: ${JSON.stringify(besitzer)}`,
            );
        } finally {
            this.d.kennelOrdner.appProperties = marker;
        }
    }

    // --- Ergebnis-Cache und Schalter (Nira) ---

    private async ergebnisCacheFall(): Promise<void> {
        const K = KennelOrdnerTests.K;
        const config = await this.handler.loadKennelConfig(K);
        if (!config) throw new Error('Kennel fehlt');
        const fingerabdruecke = new KennelFingerprints(this.handler.cacheClasses, () => 'ko-stempel');
        const an = (await fingerabdruecke.of({ ...config, kennelOrdnerVon: this.O } as typeof config)).hash;
        const aus = (await fingerabdruecke.of({ ...config, kennelOrdnerVon: null } as typeof config)).hash;
        KennelOrdnerTests.erwarte(an !== aus, 'Fingerabdruck ohne kennelOrdnerVon');

        const controller = this.deps.kennelsController as unknown as { statsJanitor: IKennelStatsJanitor | null };
        const vorher = controller.statsJanitor;
        const verworfen: string[] = [];
        this.deps.kennelsController.setStatsJanitor({
            forgetKennel: async () => undefined,
            forgetResults: async (lineageId) => {
                verworfen.push(lineageId);
            },
        });
        try {
            const auf = await this.deps.kennelsController.save({ id: K, kennelOrdnerVon: this.O });
            KennelOrdnerTests.erwarte(auf.ok && verworfen.join() === K, `Schalter an: ${auf.error ?? ''} verworfen=${verworfen.join()}`);
            await this.deps.kennelsController.save({ id: K, kennelOrdnerVon: this.O });
            KennelOrdnerTests.erwarte(verworfen.length === 1, 'ohne Aenderung verworfen');
            const zu = await this.deps.kennelsController.save({ id: K, kennelOrdnerVon: null });
            KennelOrdnerTests.erwarte(zu.ok && verworfen.length === 2, `Schalter aus: verworfen=${verworfen.join()}`);
        } finally {
            controller.statsJanitor = vorher;
        }
    }

    // --- 9. Alte Version ---

    private async versionFall(): Promise<void> {
        const K = KennelOrdnerTests.K;
        const probe = KennelOrdnerTests.roh([{ url: `${API}?pageSize=10` }]);
        const vorher = (await this.lauf(K, this.E, probe, this.handler, this.kVersion)).wert as RohLauf;
        KennelOrdnerTests.erwarte(vorher.kennel, `alte Version, Schalter noch an (Kopf): ${JSON.stringify(vorher)}`);
        const aus = await this.deps.kennelsController.save({ id: K, kennelOrdnerVon: null });
        KennelOrdnerTests.erwarte(aus.ok, `Schalter aus: ${aus.error}`);
        const aufrufe = this.welt.aufrufe();
        const kopf = (await this.lauf(K, this.E, probe)).wert as RohLauf;
        KennelOrdnerTests.erwarte(!kopf.kennel, `Kopf ohne Schalter: ${JSON.stringify(kopf)}`);
        const alt = (await this.lauf(K, this.E, probe, this.handler, this.kVersion)).wert as RohLauf;
        KennelOrdnerTests.erwarte(!alt.kennel, `alte Version mit Schalter: ${JSON.stringify(alt)}`);
        KennelOrdnerTests.erwarte(this.welt.aufrufe() === aufrufe, 'ohne Schalter wurde Drive gerufen');
    }

    // --- 8. /k/datei ---

    private async dateiAbrufFall(): Promise<void> {
        const host = new ServerPluginHost({
            google: this.google,
            freigaben: new DateiFreigaben(this.prisma),
            basis: () => 'https://slopdogs.test',
            fetch: this.welt.oeffentlichFetch as unknown as typeof fetch,
            grenzen: this.grenzen,
        });
        // Nur der Drive-Dog (wie DateienTests): kein anderes Plugin der Config bekommt den Test-Host.
        const nurDrive = [...this.baseDogs.values()].filter((d) => this.paketVon(d)?.name === '@martinschmieschek/slopdogs-dogs-drive');
        const registry = PluginRegistry.ausBaseDogs(nurDrive, this.paketVon, host, {
            baseDogNamen: new Set(this.baseDogs.keys()),
        });
        const eintrag = registry.eintraege.find((e) => e.name === 'dateien');
        if (!eintrag) throw new Error(`Plugin dateien nicht registriert (${registry.namen.join(', ') || 'keins'})`);
        // Der Dienst des Plugins laeuft ab hier: er geht in jedem Fall wieder aus (auch wenn der Aufbau scheitert).
        let server: MiniHttp | null = null;
        try {
            await this.dateiAbrufMit(registry, (s) => (server = s));
        } finally {
            await this.grenzen.setze(this.O, { besucherAbrufeTag: 0, besucherMbTag: 0, maxDateiMb: 25 }).catch(() => undefined);
            (eintrag.instanz as unknown as DateienPluginInstanz).dienst.stoppe();
            await (server as MiniHttp | null)?.close();
        }
    }

    private async dateiAbrufMit(registry: PluginRegistry, gestartet: (server: MiniHttp) => void): Promise<void> {
        const sys = registry.systemKennels().find((s) => s.plugin === 'dateien')?.kennel;
        if (!sys) throw new Error('System-Kennel datei fehlt im Plugin');
        const systemKennels = new SystemKennels(this.deps.kennelsStore, async (id) => {
            const r = await this.deps.kennelsController.getById(id);
            return r.ok ? (r.data as { id: string; lineageId?: string; ownerId?: unknown } | null) : null;
        });
        const ausgang = await systemKennels.sorge(sys, new Set(this.baseDogs.keys()));
        if (ausgang !== 'angelegt' && ausgang !== 'vorhanden') throw new Error(`System-Kennel datei: ${ausgang}`);
        const handler = this.neuerHandler(undefined);
        handler.useLaufErweiterungen({ freigaben: PluginFreigabenAnbieter.erweiterung(registry, this.paketVon) });
        const app = express();
        app.use(new SecurityHeaders().middleware());
        app.use(MiniHttp.identity());
        handler.registerRoutes(app);
        const server = await MiniHttp.start(app);
        gestartet(server);
        {
            const klein = await this.oeffentlicheFreigabe('frei.txt', 'oeffentlich und klein');
            const gross = await this.oeffentlicheFreigabe('frei-gross.bin', new Uint8Array(1_572_864));
            await this.prisma.dateiGrenze.deleteMany({ where: { userId: this.O } });
            await this.grenzen.setze(this.O, { besucherAbrufeTag: 2, besucherMbTag: 0, maxDateiMb: 25 });
            const abrufe = async () => (await this.grenzen.stand(this.O)).heute.abrufe;
            const anonym = await server.request('GET', `/k/datei?datei=${klein.publicId}`);
            KennelOrdnerTests.erwarte(
                anonym.status === 200 && anonym.body === 'oeffentlich und klein',
                `anonym: ${anonym.status} ${anonym.body}`,
            );
            KennelOrdnerTests.erwarte((await abrufe()) === 1, `anonymer Abruf nicht gezaehlt (${await abrufe()})`);
            const besitzer = await server.request('GET', `/k/datei?datei=${klein.publicId}`, { [MiniHttp.USER]: this.O });
            KennelOrdnerTests.erwarte(besitzer.status === 200, `Besitzer: ${besitzer.status} ${besitzer.body}`);
            KennelOrdnerTests.erwarte((await abrufe()) === 1, 'Abruf des Besitzers gezaehlt');
            const editor = await server.request('GET', `/k/datei?datei=${klein.publicId}`, { [MiniHttp.USER]: this.E });
            KennelOrdnerTests.erwarte(editor.status === 200 && (await abrufe()) === 2, `angemeldeter Besucher: ${editor.status}`);
            const zuviel = await server.request('GET', `/k/datei?datei=${klein.publicId}`);
            KennelOrdnerTests.erwarte(
                zuviel.status === 429 && (JSON.parse(zuviel.body) as { code?: string }).code === 'tageslimit_besitzer',
                `ueber besucherAbrufeTag: ${zuviel.status} ${zuviel.body}`,
            );
            const link = await server.request(
                'GET',
                `/k/datei?link=${encodeURIComponent(`https://drive.google.com/file/d/${klein.driveId}/view`)}`,
            );
            // Nira: ?link= auf eine Datei aus der Freigabe-Tabelle zaehlt gegen die Grenzen ihres Besitzers (ueber der Grenze 429).
            KennelOrdnerTests.erwarte(
                link.status === 429 && (JSON.parse(link.body) as { code?: string }).code === 'tageslimit_besitzer',
                `?link= einer Freigabe ueber der Grenze: ${link.status} ${link.body}`,
            );
            const linkBesitzer = await server.request(
                'GET',
                `/k/datei?link=${encodeURIComponent(`https://drive.google.com/file/d/${klein.driveId}/view`)}`,
                { [MiniHttp.USER]: this.O },
            );
            KennelOrdnerTests.erwarte(linkBesitzer.status === 200, `?link= des Besitzers: ${linkBesitzer.status}`);
            // Eine oeffentliche Drive-Datei ohne Freigabe-Zeile: kein Besitzer bekannt, nichts gezaehlt.
            const ohneZeile = this.welt.drive(this.O).addFile({
                name: 'ohne-zeile.txt',
                mimeType: 'text/plain',
                content: KennelOrdnerTests.bytes('ohne zeile'),
                parents: [this.d.wurzel.id],
                appProperties: { slopdogs: 'datei' },
            });
            this.welt.drive(this.O).permissions.set(ohneZeile.id, [{ id: 'anyoneWithLink', type: 'anyone', role: 'reader' }]);
            const fremdLink = await server.request(
                'GET',
                `/k/datei?link=${encodeURIComponent(`https://drive.google.com/file/d/${ohneZeile.id}/view`)}`,
            );
            KennelOrdnerTests.erwarte(fremdLink.status === 200, `?link= ohne Freigabe-Zeile: ${fremdLink.status} ${fremdLink.body}`);
            KennelOrdnerTests.erwarte((await abrufe()) === 2, '?link= ohne Zeile oder des Besitzers wurde gezaehlt');
            await this.grenzen.setze(this.O, { besucherAbrufeTag: 0, maxDateiMb: 1 });
            const zuGross = await server.request('GET', `/k/datei?datei=${gross.publicId}`);
            KennelOrdnerTests.erwarte(zuGross.status === 413, `groesser als maxDateiMb: ${zuGross.status} ${zuGross.body.slice(0, 200)}`);
        }
    }

    /** Eine in Drive oeffentliche Datei von O samt Zeile in der Freigabe-Tabelle (wie dateien_freigeben sie anlegt). */
    private async oeffentlicheFreigabe(name: string, inhalt: string | Uint8Array): Promise<{ publicId: string; driveId: string }> {
        const drive = this.welt.drive(this.O);
        const mimeType = typeof inhalt === 'string' ? 'text/plain' : 'application/octet-stream';
        const f = drive.addFile({
            name,
            mimeType,
            content: typeof inhalt === 'string' ? KennelOrdnerTests.bytes(inhalt) : inhalt,
            parents: [this.d.wurzel.id],
            appProperties: { slopdogs: 'datei' },
        });
        drive.permissions.set(f.id, [{ id: 'anyoneWithLink', type: 'anyone', role: 'reader' }]);
        const publicId = randomBytes(16).toString('base64url').slice(0, 22);
        await this.prisma.dateiFreigabe.create({
            data: { publicId, ownerId: this.O, driveFileId: f.id, name, mimeType, size: f.content.byteLength, driveOeffentlich: true },
        });
        return { publicId, driveId: f.id };
    }

    // --- MCP ---

    private als(id: string): AuthCtx {
        return { user: { id, email: `${id}@test.invalid`, name: null }, isSuperUser: false };
    }

    private toolDeps(): ToolDeps {
        const bekannt = new Set<string>([this.O, this.E, this.P, this.N]);
        const finde = async ({ where }: { where: { id?: string; email?: string } }) => {
            const id = where.id ?? where.email?.replace(/@test\.invalid$/, '');
            return id && bekannt.has(id) ? { id, email: `${id}@test.invalid`, name: null } : null;
        };
        const prisma = { user: { findUnique: finde, findMany: async () => [] } };
        return { ...this.deps.toolDepsFor(this.handler), prisma: prisma as unknown as ToolDeps['prisma'] };
    }
}
