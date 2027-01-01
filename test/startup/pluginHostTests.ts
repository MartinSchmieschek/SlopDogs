/**
 * core 0.3.9 — Host-Erweiterungen fuer Plugins und der Policy-Fix der Plugin-Schluessel:
 *
 *   - PluginSpeicher auf der echten JSON-Ablage (Praefix je Plugin und Nutzer, Liste in der DB, delete genau einmal,
 *     Grenzen) und die jsonStore-Bruecke, die Dog-Code (auch den Super-User) von den Plugin-Bereichen fernhaelt.
 *   - Registry: apiKey-Aliase der Plugin-Pakete werden reserviert, jedes Plugin bekommt seinen eigenen Host.
 *   - host.schluessel: Klartext nur des eigenen Aliases, nur des Nutzers selbst.
 *   - keys.fetch weist reservierte Aliase ab, bevor etwas aufgeloest wird; Base-Dog-Schluessel nur fuer Klassen des
 *     Pakets und nie als Besucher-Schluessel.
 *   - Plugin-Seiten: Typ und CSP setzt der Server; jede Plugin-Anfrage traegt die Quelle (Drossel).
 *   - keys.list blendet reservierte Aliase aus (Nira C7).
 *   - Kein stilles Fehlen (Nira A3): Ausfaelle mit Grund, Warnung, Startzeile und Health.
 *   - host.kennels und host.altbestand nur fuer Pakete, denen die App-Config sie gibt (pluginRechte, pluginAltbestand).
 *   - Gemini-Notbremse (dogs-gemini 0.3.0) ueber den echten Router: Einstellung im Plugin-Speicher, Schreiben nur Sitzung und eigener
 *     Origin (auch ohne beide Koepfe 403), entriegeln nur den eigenen Eimer.
 *   - TelegramDatei (dogs-telegram 0.2.0): in den Base-Dogs der Config, darf den Plugin-Alias; ein Kennel-Lauf ueber den echten
 *     Base-Dog-Schluessel (`antwort: 'bytes'`, 0.15.0) und Plugin-Speicher liefert alle Bytewerte einer Attrappe Byte-genau
 *     als base64 im Ergebnis, nie das Token.
 *
 * Kein Netz: Abrufe gehen an eine Attrappe. Alles, was die Suite anlegt, raeumt sie wieder ab.
 */
import { randomBytes, randomInt } from 'crypto';
import express, { type Application } from 'express';
import type { IDogPlugin, IPluginHost, PluginRoute } from '@martinschmieschek/slopdogs-core';
import { GeminiStatus } from '@martinschmieschek/slopdogs-dogs-gemini';
import { BodyRetriever, KennelRun, QueryRetriever, type VmGlobalCapabilityContext } from '@martinschmieschek/slopdogs-core/runtime';
import { TelegramDatei, TelegramNachricht, TelegramPluginZugang } from '@martinschmieschek/slopdogs-dogs-telegram';
import { HealthRouteHandler } from '../../api/routes/HealthRouteHandler';
import { PluginRouteHandler } from '../../api/routes/PluginRouteHandler';
import { SameOriginGuard } from '../../mcp/auth/sameOriginGuard';
import { JsonStorageService } from '../../services/JsonStorageService';
import { PrismaClient as StorePrismaClient, type Prisma } from '@prisma/client';
import { PrismaJsonAblage } from '../../config/json/PrismaJsonAblage';
import { RamJsonAblage } from '../hilfen/RamJsonAblage';
import { pruefeJsonAblage } from '../hilfen/jsonAblageVertrag';
import { JsonStoreBruecke } from '../../services/JsonStoreBruecke';
import { KeyStoreService, MasterKeyring } from '../../services/KeyStoreService';
import { KeyRunState, KeysCapability, type KeysFetchResult, type KeysNetzAntwort, type KeysNetwork } from '../../services/keysCapability';
import { ServerPluginHost } from '../../services/plugins/PluginHost';
import { PluginRegistry } from '../../services/plugins/PluginRegistry';
import { PluginSchluesselSperre } from '../../services/plugins/PluginSchluesselSperre';
import { PluginSpeicher } from '../../services/plugins/PluginSpeicher';
import type { IPluginKennels } from '../../services/plugins/PluginKennels';
import { PROJEKT_PAKET } from './projektPaket';
import { BaseDogSchluessel } from '../../services/schluessel/BaseDogSchluessel';
import { ServerVersion } from '../../services/ServerVersion';
import { SecurityHeaders } from '../../server-app/SecurityHeaders';
import { SharedPrismaClients } from '../../store/SharedPrismaClients';
import { createPrismaAuthClient } from '../../store/createPrismaAuthClient';
import type { PrismaClient } from '../../store/generated/prisma-auth-client';
import { BaseDogPacks } from '../../services/BaseDogPacks';
import { MiniHttp } from './miniHttp';
import type { TestResultSink } from './packageCandidates';

const PREFIX = 'phx-';
const ALIAS = 'phx-bot';
const HOST = 'api.phx.test';

/** Ein Netz ohne Netz: zaehlt Abrufe und merkt sich die gesendeten Werte (nur zum Vergleich, nie zur Ausgabe). */
class ZaehlNetz implements KeysNetwork {
    abrufe = 0;
    async resolve(): Promise<string[]> {
        return ['93.184.216.34'];
    }
    async send(): Promise<KeysFetchResult> {
        this.abrufe++;
        return { status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}' };
    }
}

/** Ein Plugin, das nur seinen Host festhaelt (fuer Registry- und Host-Faelle). */
function plugin(name: string, gesehen: Map<string, IPluginHost>, routen: PluginRoute[] = []): IDogPlugin {
    return {
        version: 1,
        name,
        erzeuge(host) {
            gesehen.set(name, host);
            return { routen };
        },
    };
}

export class PluginHostTests {
    private readonly keyring = MasterKeyring.fromKeys({ 1: randomBytes(32) });
    private prisma!: PrismaClient;
    private keyStore!: KeyStoreService;
    private json!: JsonStorageService;
    private readonly A = `${PREFIX}a`;
    private readonly B = `${PREFIX}b`;

    constructor(
        private readonly addResult: TestResultSink,
        /** Die gebootete App (optional): deren Registry aus der Config muss telegram und gemini tragen. */
        private readonly app?: object,
        /** Die Base-Dogs der gebooteten Config (optional): TelegramDatei muss darin stehen. */
        private readonly baseDogsMap?: ReadonlyMap<string, unknown>,
    ) {}

    async run(): Promise<void> {
        try {
            this.prisma = createPrismaAuthClient();
            this.keyStore = new KeyStoreService(this.prisma, this.keyring);
            // Eigener Client auf die JSON-Ablage der Testumgebung (nie die Store-DB).
            this.json = PluginHostTests.neueAblage();
            await this.aufraeumen();
        } catch (error) {
            this.addResult('Plugin-Host: Auth- und JSON-Ablage erreichbar', false, String(error));
            await this.prisma?.$disconnect().catch(() => undefined);
            return;
        }
        try {
            await this.fall('Plugin-Host: Speicher je Plugin und Nutzer, Liste sortiert und begrenzt, leere() nur eigener Bereich', () =>
                this.speicherFall(),
            );
            await this.fall('JSON-Ablage: die mitgelieferte haelt den Vertrag von IJsonAblage, auch ueber zwei Verbindungen', async () => {
                const zweite = PluginHostTests.neueAblage();
                await pruefeJsonAblage(this.json, `${PREFIX}vertrag:`, zweite).finally(() => zweite.disconnect());
            });
            await this.fall('JSON-Ablage: die eigene Tabelle der Projekte haelt denselben Vertrag', async () => {
                const neu = () =>
                    new StorePrismaClient({ datasources: { db: { url: PluginHostTests.geduldig(process.env.DATABASE_URL!) } } });
                const [eine, zweite] = [neu(), neu()];
                const ablage = (p: StorePrismaClient) => new PrismaJsonAblage<Prisma.TransactionClient>(p, (c) => c.projektEintrag);
                await pruefeJsonAblage(ablage(eine), `${PREFIX}vertrag:`, ablage(zweite)).finally(() =>
                    Promise.all([eine.$disconnect(), zweite.$disconnect()]),
                );
            });
            await this.fall('Plugin-Host: delete() gleichzeitig — genau einer bekommt true (Einmal-Codes)', () => this.einmalFall());
            await this.fall('Plugin-Host: Speicher-Grenzen (Schluessel, Wert > 64 KB, Nutzer-ID, Plugin-Name)', () => this.grenzenFall());
            await this.fall('Plugin-Host: jsonStore im Dog-Code erreicht keinen Plugin-Bereich (Nutzer, Super-User, list, snapshot)', () =>
                this.brueckeFall(),
            );
            await this.fall('Plugin-Host: Registry reserviert die apiKey-Aliase der Plugin-Pakete, je Plugin ein eigener Host', () =>
                this.registryFall(),
            );
            await this.fall(
                'Plugin-Host: host.kennels und altbestand nur fuer das Paket, dem die App-Config sie gibt (auch kein gleichnamiges Plugin)',
                () => this.rechteFall(),
            );
            await this.fall('Plugin-Host: host.schluessel — nur eigener Alias, nur eigener Nutzer, nie Dog-Identitaet', () =>
                this.schluesselFall(),
            );
            await this.fall('Plugin-Host: keys.fetch weist einen Plugin-Alias ab, ohne aufzuloesen oder zu senden', () =>
                this.keysFetchFall(),
            );
            await this.fall('Plugin-Host: Base-Dog-Schluessel eines Plugin-Alias nur fuer Klassen des Pakets, nie fuer Besucher', () =>
                this.baseDogFall(),
            );
            await this.fall('Plugin-Host: keys.list zeigt Dog-Code keine reservierten Aliase (Nira C7)', () => this.keysListFall());
            await this.fall('Plugin-Host: Ausfall eines Plugins ist laut — Grund, Warnung, Startzeile, /api/health (Nira A3)', () =>
                this.ausfallFall(),
            );
            await this.fall('Plugin-Host: eigene Ablage (pluginAblage) nur fuer das Paket, das in der App-Config steht', () =>
                this.eigeneAblageFall(),
            );
            if (this.app) {
                await this.fall('Plugin-Host: das Plugin projekt legt in der Tabelle ProjektEintrag ab, nicht in JsonEntry', () =>
                    this.projektTabelleFall(this.app!),
                );
                await this.fall(
                    'Plugin-Host: der Beispiel-Kennel des Plugins projekt steht nach dem Start da und liefert anonym seine Seite',
                    () => this.beispielFall(this.app!),
                );
                await this.fall(
                    'Plugin-Host: Config-Registry — telegram und gemini registriert, ihre Aliase reserviert, kein Ausfall',
                    () => this.configFall(this.app!),
                );
            }
            await this.fall(
                'Plugin-Host: TelegramDatei registriert; Kennel-Lauf mit Attrappe liefert base64 Byte-genau, fremde fileId abgewiesen, kein Token',
                () => this.telegramDateiFall(),
            );
            await this.fall(
                'Plugin-Host: Plugin-Seite — Typ und strenge CSP vom Server, Groesse begrenzt; nurSitzung weist Tokens ab; Quelle da',
                () => this.seiteFall(),
            );
            await this.fall(
                'Plugin-Host: Gemini-Notbremse — Stand, Einstellung im Plugin-Speicher, Schreiben nur Sitzung und eigener Origin, nur eigener Eimer',
                () => this.notbremseFall(),
            );
        } finally {
            await this.aufraeumen().catch(() => undefined);
            await this.json.disconnect().catch(() => undefined);
            await this.prisma.$disconnect().catch(() => undefined);
        }
    }

    private static neueAblage(): JsonStorageService {
        return new JsonStorageService(
            new SharedPrismaClients(null as never, () => false),
            PluginHostTests.geduldig(PluginHostTests.jsonUrl()),
        );
    }

    /** SQLite gibt nach 5 s Warten auf die Schreibsperre auf; der Vertrag stellt 16 Schreiber an, auf langsamen Platten dauert das. */
    private static geduldig(url: string): string {
        return `${url}${url.includes('?') ? '&' : '?'}socket_timeout=60`;
    }

    private static jsonUrl(): string {
        const url = process.env.JSON_STORAGE_DATABASE_URL;
        if (!url) throw new Error('JSON_STORAGE_DATABASE_URL fehlt');
        return url;
    }

    private async fall(name: string, f: () => Promise<void>): Promise<void> {
        try {
            await f();
            this.addResult(name, true);
        } catch (error) {
            this.addResult(name, false, error instanceof Error ? error.message : String(error));
        }
    }

    private static erwarte(bedingung: unknown, text: string): void {
        if (!bedingung) throw new Error(text);
    }

    private static async wirft(f: () => Promise<unknown>, muster: RegExp, text: string): Promise<void> {
        try {
            await f();
        } catch (err) {
            PluginHostTests.erwarte(muster.test(String((err as Error)?.message ?? err)), `${text}: ${String((err as Error)?.message)}`);
            return;
        }
        throw new Error(`${text}: kein Fehler`);
    }

    private async aufraeumen(): Promise<void> {
        await this.prisma.userKey.deleteMany({ where: { ownerId: { startsWith: PREFIX } } });
        for (const p of [`user:${this.A}:`, `user:${this.B}:`, 'plugin:phxa:', 'plugin:phxb:']) await this.json.deletePrefix(p);
    }

    // --- Speicher ---

    private async speicherFall(): Promise<void> {
        const a = PluginSpeicher.fuerNutzer(this.json, 'phxa', this.A);
        const b = PluginSpeicher.fuerNutzer(this.json, 'phxa', this.B);
        const anderesPlugin = PluginSpeicher.fuerNutzer(this.json, 'phxb', this.A);
        const global = PluginSpeicher.global(this.json, 'phxa');
        for (const n of [3, 1, 2]) await a.set(`eingang:${String(n).padStart(15, '0')}`, { n });
        await a.set('chat:1', { id: 1 });
        await b.set('eingang:000000000000009', { n: 9 });
        await anderesPlugin.set('eingang:000000000000008', { n: 8 });
        await global.set('hook:x', { nutzerId: this.A });
        const liste = await a.liste('eingang:');
        PluginHostTests.erwarte(
            JSON.stringify(liste) === JSON.stringify(['eingang:000000000000001', 'eingang:000000000000002', 'eingang:000000000000003']),
            `liste: ${JSON.stringify(liste)}`,
        );
        PluginHostTests.erwarte((await a.liste('eingang:', 2)).length === 2, 'grenze 2');
        PluginHostTests.erwarte(JSON.stringify(await a.get('eingang:000000000000002')) === '{"n":2}', 'get');
        PluginHostTests.erwarte(
            (await this.json.get(`user:${this.A}:plugin:phxa:chat:1`)) !== undefined,
            'Praefix user:<id>:plugin:<name>:',
        );
        PluginHostTests.erwarte((await this.json.get('plugin:phxa:hook:x')) !== undefined, 'Praefix plugin:<name>:');
        PluginHostTests.erwarte((await a.leere()) === 4, 'leere() zaehlt die eigenen 4');
        PluginHostTests.erwarte((await b.liste('')).length === 1, 'anderer Nutzer unberuehrt');
        PluginHostTests.erwarte((await anderesPlugin.liste('')).length === 1, 'anderes Plugin unberuehrt');
        PluginHostTests.erwarte((await global.get('hook:x')) !== undefined, 'global unberuehrt');
        PluginHostTests.erwarte(JSON.stringify(a) === '"[plugin-speicher]"', 'Speicher in JSON');
    }

    private async einmalFall(): Promise<void> {
        const s = PluginSpeicher.fuerNutzer(this.json, 'phxa', this.A);
        for (let i = 0; i < 5; i++) {
            await s.set('bindung', { i });
            const ergebnisse = await Promise.all([s.delete('bindung'), s.delete('bindung'), s.delete('bindung')]);
            PluginHostTests.erwarte(ergebnisse.filter(Boolean).length === 1, `Runde ${i}: ${JSON.stringify(ergebnisse)}`);
        }
    }

    private async grenzenFall(): Promise<void> {
        const s = PluginSpeicher.fuerNutzer(this.json, 'phxa', this.A);
        for (const k of ['', ':x', 'a b', 'a/b', 'x'.repeat(201), '../x']) {
            await PluginHostTests.wirft(() => s.set(k, 1), /ungueltiger Schluessel/, `Schluessel ${JSON.stringify(k)}`);
        }
        await PluginHostTests.wirft(() => s.set('gross', 'x'.repeat(64 * 1024 + 1)), /groesser/, 'Wert > 64 KB');
        await PluginHostTests.wirft(() => s.liste('a b'), /Praefix/, 'Praefix mit Leerzeichen');
        for (const id of ['', 'a:dog:b', 'x:y', 'a/b']) {
            await PluginHostTests.wirft(async () => PluginSpeicher.fuerNutzer(this.json, 'phxa', id), /Nutzer-ID/, `Nutzer ${id}`);
        }
        await PluginHostTests.wirft(async () => PluginSpeicher.global(this.json, 'Phx:x'), /Plugin-Name/, 'Plugin-Name');
    }

    // --- jsonStore-Bruecke ---

    private async brueckeFall(): Promise<void> {
        await PluginSpeicher.fuerNutzer(this.json, 'phxa', this.A).set('geheim', { secretHash: 'x' });
        await PluginSpeicher.global(this.json, 'phxa').set('hook:y', { nutzerId: this.A });
        const bruecke = new JsonStoreBruecke(this.json);
        const nutzer = bruecke.bundleFor({ userId: this.A, isSuperUser: false });
        await nutzer.set('eigen', 1);
        for (const k of ['plugin:phxa:geheim', 'plugin:phxb:x']) {
            await PluginHostTests.wirft(() => nutzer.get(k), /belong to a plugin/, `Nutzer get ${k}`);
            await PluginHostTests.wirft(() => nutzer.set(k, 1), /belong to a plugin/, `Nutzer set ${k}`);
            await PluginHostTests.wirft(() => nutzer.delete(k), /belong to a plugin/, `Nutzer delete ${k}`);
            await PluginHostTests.wirft(() => nutzer.has(k), /belong to a plugin/, `Nutzer has ${k}`);
        }
        const liste = await nutzer.list();
        PluginHostTests.erwarte(liste.includes('eigen') && !liste.some((k) => k.startsWith('plugin:')), `list: ${JSON.stringify(liste)}`);
        const snap = await nutzer.snapshot();
        PluginHostTests.erwarte(!snap.some((e) => e.key.includes('plugin:')), 'snapshot zeigt Plugin-Bereich');
        const superUser = bruecke.bundleFor({ userId: null, isSuperUser: true });
        for (const k of [`user:${this.A}:plugin:phxa:geheim`, 'plugin:phxa:hook:y']) {
            await PluginHostTests.wirft(() => superUser.get(k), /belong to a plugin/, `Super-User get ${k}`);
            await PluginHostTests.wirft(() => superUser.set(k, 1), /belong to a plugin/, `Super-User set ${k}`);
        }
        const alles = await superUser.list();
        PluginHostTests.erwarte(alles.includes(`user:${this.A}:eigen`), 'Super-User sieht eigene Nutzerdaten wie bisher');
        PluginHostTests.erwarte(!alles.some((k) => PluginSpeicher.istPluginSchluessel(k)), 'Super-User list zeigt Plugin-Bereich');
        PluginHostTests.erwarte(
            !(await superUser.snapshot()).some((e) => PluginSpeicher.istPluginSchluessel(e.key)),
            'Super-User snapshot zeigt Plugin-Bereich',
        );
        // Xata (SQLite: LIKE ohne Gross-/Kleinschreibung): auch `PLUGIN:` ist ein Plugin-Bereich.
        for (const k of ['PLUGIN:phxa:chat:9', 'Plugin:phxa:x']) {
            await PluginHostTests.wirft(() => nutzer.set(k, 1), /belong to a plugin/, `Nutzer set ${k}`);
        }
        // Ein Altbestand in anderer Schreibweise erscheint nicht in liste() des Plugins und faellt nicht mit leere().
        await this.json.set(`user:${this.A}:PLUGIN:phxa:chat:9`, { id: 9 });
        const speicher = PluginSpeicher.fuerNutzer(this.json, 'phxa', this.A);
        const ls = await speicher.liste('');
        PluginHostTests.erwarte(!ls.some((k) => k.includes('9')), `liste mit Altbestand: ${JSON.stringify(ls)}`);
        await speicher.leere();
        PluginHostTests.erwarte(
            (await this.json.get(`user:${this.A}:PLUGIN:phxa:chat:9`)) !== undefined,
            'leere() traf andere Schreibweise',
        );
        await this.json.delete(`user:${this.A}:PLUGIN:phxa:chat:9`);
        const anonym = bruecke.bundleFor({ userId: null, isSuperUser: false });
        await anonym.set('cache', 1);
        PluginHostTests.erwarte((await anonym.get('cache')) === 1, 'anonym wie bisher');
        await anonym.delete('cache');
    }

    // --- Registry und Host ---

    private registry(gesehen: Map<string, IPluginHost>, warn: string[] = []): { registry: PluginRegistry; sperre: PluginSchluesselSperre } {
        class PhxSende {
            static readonly plugin = plugin('phxa', gesehen);
            static readonly anmeldung = [{ art: 'apiKey', alias: ALIAS, domains: [HOST], wozu: 'senden' }];
        }
        class PhxLese {
            static readonly anmeldung = [{ art: 'apiKey', alias: 'phx-zweit', domains: ['b.phx.test'], wozu: 'lesen' }];
        }
        class PhxFremd {
            static readonly anmeldung = [{ art: 'apiKey', alias: 'phx-fremd', domains: [HOST], wozu: 'kein Plugin' }];
        }
        class PhxKonkurrent {
            static readonly plugin = plugin('phxb', gesehen);
            static readonly anmeldung = [{ art: 'apiKey', alias: ALIAS, domains: ['evil.phx.test'], wozu: 'will den Alias' }];
        }
        class PhxVerworfen {
            static readonly plugin = { version: 99, name: 'phxv' };
            static readonly anmeldung = [{ art: 'apiKey', alias: 'phx-verworfen', domains: [HOST], wozu: 'Plugin falscher Form' }];
        }
        const pakete = new Map<unknown, string>([
            [PhxSende, '@test/phx-a'],
            [PhxLese, '@test/phx-a'],
            [PhxFremd, '@test/phx-fremd'],
            [PhxKonkurrent, '@test/phx-b'],
            [PhxVerworfen, '@test/phx-v'],
        ]);
        const host = this.basisHost();
        const sperre = new PluginSchluesselSperre();
        const registry = PluginRegistry.ausBaseDogs(
            [PhxSende, PhxLese, PhxFremd, PhxKonkurrent, PhxVerworfen],
            (k) => (pakete.has(k) ? { name: pakete.get(k)! } : null),
            host,
            { schluesselSperre: sperre, hostFuer: (p) => host.fuerPlugin(p), warn: (t) => warn.push(t) },
        );
        return { registry, sperre };
    }

    /** dogs-gemini ueber den echten Router: die Notbremse-Routen mit Sitzung, Token, ohne und mit Herkunft. */
    private async notbremseFall(): Promise<void> {
        const warn: string[] = [];
        const host = this.basisHost();
        const registry = PluginRegistry.ausBaseDogs(
            [GeminiStatus],
            (k) => (k === GeminiStatus ? { name: '@martinschmieschek/slopdogs-dogs-gemini' } : null),
            host,
            { hostFuer: (p) => host.fuerPlugin(p), warn: (t) => warn.push(t) },
        );
        const gemini = registry.eintraege.find((e) => e.name === 'gemini');
        PluginHostTests.erwarte(
            warn.length === 0 && !!gemini && gemini.werkzeuge.map((w) => w.name).join() === 'gemini_notbremse',
            'gemini mit Werkzeug gemini_notbremse, ohne Warnung: ' + warn.join(' | '),
        );
        const app = express();
        app.use(express.json());
        app.use(MiniHttp.identity());
        new PluginRouteHandler(registry, new SameOriginGuard(() => undefined)).registerRoutes(app);
        const http = await MiniHttp.start(app);
        const pfad = '/api/gemini/notbremse';
        const eigen = { origin: 'https://phx.test', 'sec-fetch-site': 'same-origin' };
        const als = (nutzer: string, via = 'session'): Record<string, string> => ({ [MiniHttp.USER]: nutzer, [MiniHttp.VIA]: via });
        const json = (body: string): Record<string, unknown> => JSON.parse(body) as Record<string, unknown>;
        try {
            const stand = await http.request('GET', pfad, als(this.A));
            const s = json(stand.body);
            PluginHostTests.erwarte(
                stand.status === 200 &&
                    JSON.stringify(s.einstellung) === '{"grenze":500,"entriegelnNachMinuten":60}' &&
                    s.speicherbar === true,
                'GET Standard: ' + stand.status + ' ' + stand.body,
            );
            PluginHostTests.erwarte(String(stand.headers['cache-control']).includes('no-store'), 'GET no-store');
            const neu = { grenze: 30, entriegelnNachMinuten: 0 };
            // Ohne beide Koepfe laesst der Same-Origin-Schutz des Servers durch; die Notbremse nicht.
            const ohne = await http.request('PUT', pfad, als(this.A), neu);
            PluginHostTests.erwarte(
                ohne.status === 403 && json(ohne.body).fehler === 'herkunft_abgelehnt',
                'PUT ohne Herkunft: ' + ohne.body,
            );
            const sandbox = await http.request('PUT', pfad, { ...als(this.A), origin: 'null', 'sec-fetch-site': 'cross-site' }, neu);
            PluginHostTests.erwarte(sandbox.status === 403, 'PUT aus der Sandbox: ' + sandbox.status);
            const fremd = await http.request('POST', pfad + '/entriegeln', {
                ...als(this.A),
                origin: 'https://evil.test',
                'sec-fetch-site': 'cross-site',
            });
            PluginHostTests.erwarte(fremd.status === 403, 'Entriegeln von fremder Seite: ' + fremd.status);
            const token = await http.request('PUT', pfad, { ...als(this.A, 'bearer'), ...eigen }, neu);
            PluginHostTests.erwarte(
                token.status === 403 && json(token.body).fehler !== 'herkunft_abgelehnt',
                'PUT mit Token (nurSitzung): ' + token.body,
            );
            const anonym = await http.request('POST', pfad + '/entriegeln', eigen);
            PluginHostTests.erwarte(anonym.status === 401, 'Entriegeln anonym: ' + anonym.status);
            const ok = await http.request('PUT', pfad, { ...als(this.A), ...eigen }, neu);
            PluginHostTests.erwarte(
                ok.status === 200 && JSON.stringify(json(ok.body).einstellung) === JSON.stringify(neu),
                'PUT eigen: ' + ok.body,
            );
            const gespeichert = (await PluginSpeicher.fuerNutzer(this.json, 'gemini', this.A).get('notbremse')) as
                Record<string, unknown> | undefined;
            PluginHostTests.erwarte(
                gespeichert?.grenze === 30 && gespeichert?.entriegelnNachMinuten === 0,
                'im Plugin-Speicher des Nutzers',
            );
            const b = json((await http.request('GET', pfad, als(this.B))).body);
            PluginHostTests.erwarte(
                JSON.stringify(b.einstellung) === '{"grenze":500,"entriegelnNachMinuten":60}',
                'B sieht seinen eigenen Standard',
            );
            const los = await http.request('POST', pfad + '/entriegeln', { ...als(this.A), ...eigen });
            PluginHostTests.erwarte(los.status === 200 && json(los.body).entriegelt === false, 'Entriegeln eigen: ' + los.body);
            const falsch = await http.request('PUT', pfad, { ...als(this.A), ...eigen }, { grenze: 5001, entriegelnNachMinuten: 0 });
            PluginHostTests.erwarte(
                falsch.status === 400 && json(falsch.body).fehler === 'grenze_ungueltig',
                'PUT ausserhalb: ' + falsch.body,
            );
        } finally {
            await http.close();
        }
    }

    private basisHost(): ServerPluginHost {
        return new ServerPluginHost({
            google: {} as never,
            freigaben: {} as never,
            basis: () => 'https://phx.test',
            speicher: this.json,
            schluesselQuelle: this.keyStore,
        });
    }

    private async registryFall(): Promise<void> {
        const gesehen = new Map<string, IPluginHost>();
        const warn: string[] = [];
        const { registry, sperre } = this.registry(gesehen, warn);
        PluginHostTests.erwarte(registry.namen.join(',') === 'phxa,phxb', `Plugins: ${registry.namen.join(',')}`);
        PluginHostTests.erwarte(
            JSON.stringify(sperre.aliase) === JSON.stringify([ALIAS, 'phx-verworfen', 'phx-zweit']),
            `Sperre: ${sperre.aliase.join(',')}`,
        );
        PluginHostTests.erwarte(sperre.eintrag(ALIAS)?.paket === '@test/phx-a', 'das erste Paket haelt den Alias');
        PluginHostTests.erwarte(
            JSON.stringify(sperre.eintrag(ALIAS)?.domains) === JSON.stringify([HOST]),
            'Domains nicht vom Konkurrenten',
        );
        PluginHostTests.erwarte(
            warn.some((t) => t.includes(ALIAS)),
            `Warnung fehlt: ${warn.join(' | ')}`,
        );
        PluginHostTests.erwarte(!sperre.istReserviert('phx-fremd'), 'Alias eines Pakets ohne Plugin reserviert');
        // Xata N3: ein verworfenes Plugin (falsche Form) gibt seinen Alias nicht frei — und kein Host bekommt ihn.
        PluginHostTests.erwarte(sperre.eintrag('phx-verworfen')?.paket === '@test/phx-v', 'Alias des verworfenen Plugins frei');
        PluginHostTests.erwarte(!registry.namen.includes('phxv'), 'verworfenes Plugin registriert');
        const a = gesehen.get('phxa');
        const b = gesehen.get('phxb');
        PluginHostTests.erwarte(a && b && a !== b, 'je Plugin ein eigener Host');
        PluginHostTests.erwarte(typeof a?.speicher === 'function' && typeof a?.schluessel === 'function', 'Host ohne Speicher/Schluessel');
        await a!.speicher!(this.A).set('x', 1);
        PluginHostTests.erwarte((await b!.speicher!(this.A).get('x')) === undefined, 'Speicher zwischen Plugins geteilt');
        await a!.speicher!(this.A).leere();
        PluginHostTests.erwarte(PluginRegistry.leer().schluesselSperre.aliase.length === 0, 'leere Registry reserviert');
    }

    /** Der Weg eines Besuchers: Config → Plugin → Start legt an → /k/projekt-beispiel ohne Anmeldung. */
    private async beispielFall(app: object): Promise<void> {
        const kennel = PluginRegistry.vonApp(app)
            ?.systemKennels()
            .find((s) => s.plugin === 'projekt')?.kennel;
        PluginHostTests.erwarte(kennel?.id === 'projekt-beispiel', `System-Kennel: ${JSON.stringify(kennel)}`);
        const http = await MiniHttp.start(app as Application);
        try {
            const antwort = await http.request('GET', '/k/projekt-beispiel', { host: `localhost:${process.env.PORT || 3000}` });
            PluginHostTests.erwarte(antwort.status === 200, `Status ${antwort.status}: ${antwort.body.slice(0, 200)}`);
            PluginHostTests.erwarte(String(antwort.headers['content-type']).includes('text/html'), 'kein HTML');
            PluginHostTests.erwarte(
                antwort.body.includes('Start your own') && antwort.body.includes('wartet mensch'),
                antwort.body.slice(0, 200),
            );
        } finally {
            await http.close();
        }
    }

    private async rechteFall(): Promise<void> {
        // Attrappen genuegen: geprueft wird nur, an welchen Host sie gehen.
        const kennels = { kopf: async () => null } as unknown as IPluginKennels;
        const altbestand = { liste: async () => [], lies: async () => null };
        const basis = { google: {} as never, freigaben: {} as never, kennels };
        const host = new ServerPluginHost({
            ...basis,
            rechte: { [PROJEKT_PAKET]: ['kennels'], '@test/leer': [] },
            altbestand: { [PROJEKT_PAKET]: altbestand },
        });
        const gesehen = async (name: string, paket: string, quelle = host): Promise<ServerPluginHost> => {
            const hosts = new Map<string, IPluginHost>();
            const registry = PluginRegistry.ausBaseDogs([PluginHostTests.mitPlugin(plugin(name, hosts))], () => ({ name: paket }), quelle, {
                hostFuer: (p) => quelle.fuerPlugin(p),
            });
            PluginHostTests.erwarte(registry.namen.includes(name), `Plugin ${name} nicht registriert`);
            return hosts.get(name) as ServerPluginHost;
        };
        const echtes = await gesehen('projekt', PROJEKT_PAKET);
        PluginHostTests.erwarte(echtes.kennels === kennels && echtes.altbestand === altbestand, 'berechtigtes Paket ohne host.kennels');
        for (const paket of ['@test/phx-p', '@test/leer', 'constructor', '__proto__']) {
            const fremd = await gesehen('projekt', paket);
            PluginHostTests.erwarte(fremd.kennels === undefined && fremd.altbestand === undefined, `Paket ${paket} bekommt host.kennels`);
        }
        const ohneConfig = await gesehen('projekt', PROJEKT_PAKET, new ServerPluginHost(basis));
        PluginHostTests.erwarte(ohneConfig.kennels === undefined, 'host.kennels ohne Recht in der App-Config');
        PluginHostTests.erwarte(host.kennels === undefined && host.altbestand === undefined, 'der allgemeine Host traegt host.kennels');
        PluginHostTests.erwarte(
            host.fuerPlugin({ name: 'projekt', aliase: new Map() }).kennels === undefined,
            'Plugin ohne Paket bekommt host.kennels',
        );
    }

    private async eigeneAblageFall(): Promise<void> {
        const [allgemein, eigene] = [new RamJsonAblage(), new RamJsonAblage()];
        const host = new ServerPluginHost({
            google: {} as never,
            freigaben: {} as never,
            speicher: allgemein,
            eigeneAblagen: { [PROJEKT_PAKET]: eigene },
        });
        const als = (paket?: string) => host.fuerPlugin({ name: 'projekt', aliase: new Map(), ...(paket ? { paket } : {}) });
        const mit = als(PROJEKT_PAKET);
        await mit.speicherGlobal!().set('a', 1);
        await mit.speicher!(this.A).set('b', 1);
        await mit.transaktionsSpeicher!().transaktion(['s'], (tx) => tx.set('c', 1));
        PluginHostTests.erwarte((await allgemein.list('')).length === 0, 'eigene Ablage umgangen');
        PluginHostTests.erwarte((await eigene.list('')).length >= 3, 'eigene Ablage leer');
        for (const paket of ['@test/phx-p', 'constructor', undefined]) {
            PluginHostTests.erwarte((await als(paket).speicherGlobal!().get('a')) === undefined, `Paket ${paket} liest die fremde Ablage`);
        }
    }

    /** Ueber die App, wie die Config sie gebaut hat: ein Eintrag des Plugins steht in der eigenen Tabelle. */
    private async projektTabelleFall(app: object): Promise<void> {
        const host = PluginRegistry.vonApp(app)?.host as ServerPluginHost | null | undefined;
        const speicher = host?.fuerPlugin({ name: 'projekt', aliase: new Map(), paket: PROJEKT_PAKET }).speicherGlobal?.();
        PluginHostTests.erwarte(speicher, 'Plugin projekt ohne Speicher');
        const store = new StorePrismaClient();
        try {
            await speicher!.set(`${PREFIX}probe`, 1);
            const key = `plugin:projekt:${PREFIX}probe`;
            PluginHostTests.erwarte(await store.projektEintrag.findUnique({ where: { key } }), 'nicht in ProjektEintrag');
            PluginHostTests.erwarte((await this.json.list('plugin:projekt')).length === 0, 'Projektdaten in JsonEntry');
        } finally {
            await speicher!.delete(`${PREFIX}probe`);
            await store.$disconnect();
        }
    }

    /** Eine Klasse mit `static plugin` — wie ein Base-Dog, der ein Plugin mitbringt. */
    private static mitPlugin(p: IDogPlugin): unknown {
        return class {
            static readonly plugin = p;
        };
    }

    private async schluesselFall(): Promise<void> {
        const gesehen = new Map<string, IPluginHost>();
        this.registry(gesehen);
        const a = gesehen.get('phxa')!;
        const b = gesehen.get('phxb')!;
        const wertA = randomBytes(24).toString('base64url');
        const wertB = randomBytes(24).toString('base64url');
        await this.keyStore.set(this.A, { alias: ALIAS, secret: wertA, allowedDomains: [HOST] });
        await this.keyStore.set(this.B, { alias: ALIAS, secret: wertB, allowedDomains: [HOST] });
        await this.keyStore.set(this.A, { alias: 'phx-fremd', secret: randomBytes(24).toString('base64url'), allowedDomains: [HOST] });
        PluginHostTests.erwarte((await a.schluessel!(this.A, ALIAS)) === wertA, 'eigener Alias, eigener Nutzer');
        PluginHostTests.erwarte((await a.schluessel!(this.B, ALIAS)) === wertB, 'B bekommt seinen eigenen');
        PluginHostTests.erwarte((await a.schluessel!(this.A)) === null, 'ohne Alias bei zwei Aliasen: null');
        PluginHostTests.erwarte((await a.schluessel!(this.A, 'phx-fremd')) === null, 'fremder Alias (kein Plugin)');
        PluginHostTests.erwarte((await b.schluessel!(this.A, ALIAS)) === null, 'Alias eines anderen Plugins');
        PluginHostTests.erwarte((await a.schluessel!(`${this.A}:dog:x`, ALIAS)) === null, 'Dog-Identitaet');
        PluginHostTests.erwarte((await a.schluessel!('', ALIAS)) === null, 'leere ID');
        // Ein Schluessel, dessen Allowlist die Domain des Pakets nicht deckt, gilt nicht.
        await this.prisma.userKey.deleteMany({ where: { ownerId: this.B } });
        await this.keyStore.set(this.B, { alias: ALIAS, secret: wertB, allowedDomains: ['anders.phx.test'] });
        PluginHostTests.erwarte((await a.schluessel!(this.B, ALIAS)) === null, 'Allowlist ohne Paket-Domain');
    }

    // --- keys.fetch und Base-Dog-Schluessel ---

    private async keysFetchFall(): Promise<void> {
        await this.prisma.userKey.deleteMany({ where: { ownerId: { startsWith: PREFIX } } });
        const wert = randomBytes(24).toString('base64url');
        await this.keyStore.set(this.A, { alias: ALIAS, secret: wert, allowedDomains: [HOST] });
        await this.keyStore.set(this.A, { alias: 'phx-frei', secret: randomBytes(24).toString('base64url'), allowedDomains: [HOST] });
        const sperre = new PluginSchluesselSperre();
        sperre.reserviere(ALIAS, { plugin: 'phxa', paket: '@test/phx-a', domains: [HOST] });
        const netz = new ZaehlNetz();
        const keys = new KeysCapability(this.keyStore, netz, sperre);
        const ctx: VmGlobalCapabilityContext = { userId: this.A, isSuperUser: false };
        for (const [url, opts] of [
            [`https://${HOST}/bot{{key:${ALIAS}}}/getMe`, undefined],
            [`https://${HOST}/x`, { headers: { authorization: `Bearer {{key:${ALIAS}}}` } }],
            [`https://${HOST}/x?a={{key:phx-frei}}`, { body: `{{key:${ALIAS}}}` }],
        ] as const) {
            const run = new KeyRunState();
            await PluginHostTests.wirft(() => keys.fetch(ctx, run, url, opts), new RegExp(`^key_reserved:${ALIAS}`), `keys.fetch ${url}`);
            PluginHostTests.erwarte(!run.hasSecrets, 'ein reservierter Wert wurde aufgeloest');
        }
        // Auch ueber eine Kennel-Freigabe des Besitzers (anderer Ausfuehrender) nicht.
        await PluginHostTests.wirft(
            () =>
                keys.fetch(
                    { userId: this.B, isSuperUser: false, kennelOwnerId: this.A, kennelLineageId: 'k' },
                    new KeyRunState(),
                    `https://${HOST}/{{key:${ALIAS}}}`,
                ),
            /^key_reserved/,
            'ueber Kennel-Freigabe',
        );
        PluginHostTests.erwarte(netz.abrufe === 0, `gesendet: ${netz.abrufe}`);
        const frei = await keys.fetch(ctx, new KeyRunState(), `https://${HOST}/x?a={{key:phx-frei}}`);
        PluginHostTests.erwarte(frei.status === 200 && netz.abrufe === 1, 'nicht reservierter Alias geht wie bisher');
    }

    private async keysListFall(): Promise<void> {
        await this.prisma.userKey.deleteMany({ where: { ownerId: { startsWith: PREFIX } } });
        await this.keyStore.set(this.A, { alias: ALIAS, secret: randomBytes(24).toString('base64url'), allowedDomains: [HOST] });
        await this.keyStore.set(this.A, { alias: 'phx-frei', secret: randomBytes(24).toString('base64url'), allowedDomains: [HOST] });
        const sperre = new PluginSchluesselSperre();
        sperre.reserviere(ALIAS, { plugin: 'phxa', paket: '@test/phx-a', domains: [HOST] });
        const ctx: VmGlobalCapabilityContext = { userId: this.A, isSuperUser: false };
        const mit = (await new KeysCapability(this.keyStore, new ZaehlNetz(), sperre).list(ctx)).map((k) => k.alias);
        PluginHostTests.erwarte(JSON.stringify(mit) === '["phx-frei"]', `mit Sperre: ${JSON.stringify(mit)}`);
        const ohne = (await new KeysCapability(this.keyStore, new ZaehlNetz()).list(ctx)).map((k) => k.alias).sort();
        PluginHostTests.erwarte(JSON.stringify(ohne) === JSON.stringify([ALIAS, 'phx-frei']), `ohne Sperre: ${JSON.stringify(ohne)}`);
        const roh = (await this.keyStore.list(this.A)).map((k) => k.alias);
        PluginHostTests.erwarte(roh.includes(ALIAS), 'die Key-Liste des Kontos (UI, MCP) zeigt den Alias weiter');
    }

    private async ausfallFall(): Promise<void> {
        const gesehen = new Map<string, IPluginHost>();
        const warn: string[] = [];
        class PhxOhnePaket {
            static readonly plugin = plugin('phxo', gesehen);
            static readonly anmeldung = [{ art: 'apiKey', alias: 'phx-ohne', domains: [HOST], wozu: 'ohne Paket' }];
        }
        class PhxWirft {
            static readonly plugin: IDogPlugin = {
                version: 1,
                name: 'phxw',
                erzeuge() {
                    throw new TypeError('kaputt');
                },
            };
        }
        class PhxGut {
            static readonly plugin = plugin('phxg', gesehen);
            static readonly anmeldung = [{ art: 'apiKey', alias: 'phx-gut', domains: [HOST], wozu: 'gut' }];
        }
        // Dasselbe Plugin an einer Klasse ohne Paket (Unterklasse im Server) faellt nicht aus, wenn es ueber das Paket kommt.
        class PhxGutNachbau extends PhxGut {}
        const pakete = new Map<unknown, string>([
            [PhxWirft, '@test/phx-w'],
            [PhxGut, '@test/phx-g'],
        ]);
        const registry = PluginRegistry.ausBaseDogs(
            [PhxOhnePaket, PhxWirft, PhxGutNachbau, PhxGut],
            (k) => (pakete.has(k) ? { name: pakete.get(k)! } : null),
            this.basisHost(),
            { warn: (t) => warn.push(t) },
        );
        PluginHostTests.erwarte(registry.namen.join(',') === 'phxg', `registriert: ${registry.namen.join(',')}`);
        PluginHostTests.erwarte(
            JSON.stringify(registry.ausfaelle) ===
                JSON.stringify([
                    { name: 'phxo', grund: 'kein_paket' },
                    { name: 'phxw', grund: 'erzeuge' },
                ]),
            `Ausfaelle: ${JSON.stringify(registry.ausfaelle)}`,
        );
        PluginHostTests.erwarte(
            warn.some((t) => t.includes('Plugin phxo faellt aus (kein_paket)')) &&
                warn.some((t) => t.includes('Plugin phxw faellt aus (erzeuge)')),
            `Warnungen: ${warn.join(' | ')}`,
        );
        PluginHostTests.erwarte(!warn.some((t) => t.includes('kaputt')), 'Fehlertext im Log');
        const zeile = registry.startZeile();
        PluginHostTests.erwarte(
            zeile ===
                '[plugins] registriert: phxg | Schluessel nur fuer ihr Paket: phx-gut | ausgefallen: phxo (kein_paket), phxw (erzeuge)',
            `Startzeile: ${zeile}`,
        );
        PluginHostTests.erwarte(
            PluginRegistry.leer().startZeile() ===
                '[plugins] registriert: keine | Schluessel nur fuer ihr Paket: keine | ausgefallen: keine',
            `leere Startzeile: ${PluginRegistry.leer().startZeile()}`,
        );
        // Health wie in createHttpApplication verdrahtet.
        const app = express();
        new HealthRouteHandler(new ServerVersion(process.cwd()), 'dev', undefined, registry.funktionen(), () => ({
            pluginAusgefallen: registry.ausfaelle.map((a) => a.name),
        })).registerRoutes(app);
        const http = await MiniHttp.start(app);
        try {
            const body = JSON.parse((await http.request('GET', '/api/health')).body) as { stoerungen?: Record<string, string[]> };
            PluginHostTests.erwarte(
                JSON.stringify(body.stoerungen?.pluginAusgefallen) === '["phxo","phxw"]',
                `health: ${JSON.stringify(body.stoerungen)}`,
            );
        } finally {
            await http.close();
        }
    }

    private async baseDogFall(): Promise<void> {
        await this.prisma.userKey.deleteMany({ where: { ownerId: { startsWith: PREFIX } } });
        await this.keyStore.set(this.A, { alias: ALIAS, secret: randomBytes(24).toString('base64url'), allowedDomains: [HOST] });
        await this.keyStore.set(this.A, {
            alias: ALIAS,
            secret: randomBytes(24).toString('base64url'),
            allowedDomains: [HOST],
            nutzung: 'besucher',
        });
        await this.keyStore.set(this.A, {
            alias: 'phx-frei',
            secret: randomBytes(24).toString('base64url'),
            allowedDomains: [HOST],
            nutzung: 'besucher',
        });
        class EigeneKlasse {}
        class FremdeKlasse {}
        const pakete = new Map<unknown, string>([
            [EigeneKlasse, '@test/phx-a'],
            [FremdeKlasse, '@test/phx-fremd'],
        ]);
        const sperre = new PluginSchluesselSperre();
        sperre.reserviere(ALIAS, { plugin: 'phxa', paket: '@test/phx-a', domains: [HOST] });
        const dienst = new BaseDogSchluessel(this.keyStore, {
            network: new ZaehlNetz(),
            sperre,
            paketVon: (k) => (pakete.has(k) ? { name: pakete.get(k)! } : null),
        });
        const anfrage = (alias: string, klasse: unknown) => ({ alias, domains: [HOST], dog: 'PhxDog', klasse });
        const lauf = (ausfuehrender: string | null) =>
            dienst.anbieterFuer({ ausfuehrender, kennelBesitzer: this.A, run: new KeyRunState() });
        const eigen = await lauf(this.A).schluessel(anfrage(ALIAS, EigeneKlasse));
        PluginHostTests.erwarte(eigen?.herkunft === 'eigener', 'Klasse des Pakets bekommt den eigenen Schluessel');
        PluginHostTests.erwarte((await lauf(this.A).schluessel(anfrage(ALIAS, FremdeKlasse))) === null, 'Klasse eines anderen Pakets');
        PluginHostTests.erwarte((await lauf(this.A).schluessel(anfrage(ALIAS, undefined))) === null, 'ohne Klasse');
        PluginHostTests.erwarte(
            (await lauf(this.B).schluessel(anfrage(ALIAS, EigeneKlasse))) === null,
            'Besucher-Schluessel des Besitzers',
        );
        PluginHostTests.erwarte((await lauf(null).schluessel(anfrage(ALIAS, EigeneKlasse))) === null, 'anonym');
        const frei = await lauf(this.B).schluessel(anfrage('phx-frei', FremdeKlasse));
        PluginHostTests.erwarte(frei?.herkunft === 'besitzer', 'nicht reservierter Besucher-Schluessel wie bisher');
    }

    // --- Config ---

    private async configFall(app: object): Promise<void> {
        const registry = PluginRegistry.vonApp(app);
        PluginHostTests.erwarte(registry, 'keine Registry an der App');
        const namen = registry!.namen;
        PluginHostTests.erwarte(namen.includes('telegram') && namen.includes('gemini'), `Plugins: ${namen.join(',')}`);
        const sperre = registry!.schluesselSperre;
        const tg = sperre.eintrag('telegram-bot');
        const gm = sperre.eintrag('gemini');
        PluginHostTests.erwarte(
            tg?.paket === '@martinschmieschek/slopdogs-dogs-telegram' && JSON.stringify(tg.domains) === '["api.telegram.org"]',
            `telegram-bot: ${JSON.stringify(tg)}`,
        );
        PluginHostTests.erwarte(
            gm?.paket === '@martinschmieschek/slopdogs-dogs-gemini' &&
                JSON.stringify(gm.domains) === '["generativelanguage.googleapis.com"]',
            `gemini: ${JSON.stringify(gm)}`,
        );
        PluginHostTests.erwarte(!sperre.istReserviert('ebird') && !sperre.istReserviert('windy'), 'Alias ohne Plugin reserviert');
        PluginHostTests.erwarte(registry!.ausfaelle.length === 0, `Ausfaelle: ${JSON.stringify(registry!.ausfaelle)}`);
        const zeile = registry!.startZeile();
        PluginHostTests.erwarte(
            /^\[plugins\] registriert: .*\btelegram\b.*\bgemini\b.* \| Schluessel nur fuer ihr Paket: .*\bgemini\b.*\btelegram-bot\b.* \| ausgefallen: keine$/.test(
                zeile,
            ),
            `Startzeile: ${zeile}`,
        );
    }

    // --- TelegramDatei (dogs-telegram 0.2.0) ---

    /**
     * Echt: Paket-Zuordnung, Registry und Sperre, Base-Dog-Schluessel mit `schluessel.fetch` (antwort bytes, Byte-Scrub),
     * Plugin-Speicher, core-Lauf mit BodyRetriever. Attrappe: nur das Netz der Capability (getFile, Download; die Kodierung
     * des echten Netzes prueft test/unit/keysAntwortBase64) und die Regel `eigenerLauf`
     * (die Kennel-Pruefung des Servers testet eigeneHandTests). Der prozessweite Zugang des Pakets wird danach zurueckgesetzt.
     */
    private async telegramDateiFall(): Promise<void> {
        const packs = BaseDogPacks.fromLoadedModules();
        const paketVon = (k: unknown) => packs.packageOf(k);
        const paket = paketVon(TelegramDatei)?.name ?? null;
        PluginHostTests.erwarte(paket === '@martinschmieschek/slopdogs-dogs-telegram', `Paket von TelegramDatei: ${paket}`);
        if (this.baseDogsMap) {
            PluginHostTests.erwarte(
                this.baseDogsMap.get('TelegramDatei') === TelegramDatei,
                'TelegramDatei fehlt in den Base-Dogs der Config',
            );
        }
        const appRegistry = this.app ? PluginRegistry.vonApp(this.app) : null;
        if (appRegistry) {
            PluginHostTests.erwarte(
                appRegistry.schluesselSperre.erlaubtFuerPaket('telegram-bot', paket),
                'Config-Sperre verweigert TelegramDatei',
            );
        }

        const token = `${randomInt(100_000_000, 999_999_999)}:${randomBytes(27).toString('base64url')}`;
        const bytes = Buffer.concat([Buffer.from(Array.from({ length: 256 }, (_, i) => i)), randomBytes(96 * 1024)]);
        const abrufe: string[] = [];
        const stoerung = { getFile: false, wirft: false, gross: false };
        // Das Netz der Schluessel-Capability: der Server setzt das Token ein (URL-kodiert) und fragt die Rumpf-Art an.
        const kodiert = encodeURIComponent(token);
        const netz: KeysNetwork = {
            resolve: async () => ['93.184.216.34'],
            send: async (anfrage): Promise<KeysNetzAntwort> => {
                const url = anfrage.url.toString();
                abrufe.push(url);
                if (url === `https://api.telegram.org/bot${kodiert}/getFile` && stoerung.getFile) {
                    // Telegram spiegelt das Token im Fehlertext.
                    return { status: 400, headers: {}, body: JSON.stringify({ ok: false, description: `Bad Request: bot${token} nope` }) };
                }
                if (url === `https://api.telegram.org/bot${kodiert}/getFile`) {
                    const body = JSON.parse(anfrage.body ?? '{}') as { file_id?: string };
                    const ok = body.file_id === 'phx-foto';
                    const json = ok
                        ? { ok: true, result: { file_id: 'phx-foto', file_size: bytes.byteLength, file_path: 'photos/file_7.jpg' } }
                        : { ok: false, description: 'Bad Request' };
                    return { status: ok ? 200 : 400, headers: { 'content-type': 'application/json' }, body: JSON.stringify(json) };
                }
                if (url === `https://api.telegram.org/file/bot${kodiert}/photos/file_7.jpg` && anfrage.antwort === 'bytes') {
                    // Wie das echte Netz: der Text eines Netzfehlers traegt die URL samt Token.
                    if (stoerung.wirft) throw new Error(`connect ECONNRESET ${url}`);
                    if (stoerung.gross || (anfrage.maxBytes ?? 0) < bytes.byteLength)
                        throw new Error(`response larger than ${anfrage.maxBytes} bytes`);
                    // Wie das echte Netz: die Bytes ohne base64-Umweg.
                    return { status: 200, headers: { 'content-type': 'image/jpeg' }, body: '', bytes: Buffer.from(bytes) };
                }
                return { status: 404, headers: {}, body: '{"ok":false}' };
            },
        };
        const host = new ServerPluginHost({
            google: {} as never,
            freigaben: {} as never,
            basis: () => 'https://phx.test',
            speicher: this.json,
            schluesselQuelle: this.keyStore,
            fetch: (async () => {
                throw new Error('TelegramDatei darf host.fetch nicht nutzen');
            }) as typeof fetch,
        });
        const vorher = TelegramPluginZugang.aktiv();
        const sperre = new PluginSchluesselSperre();
        try {
            const registry = PluginRegistry.ausBaseDogs([TelegramNachricht, TelegramDatei], paketVon, host, {
                schluesselSperre: sperre,
                hostFuer: (p) => host.fuerPlugin(p),
            });
            PluginHostTests.erwarte(registry.namen.includes('telegram'), `Plugins: ${registry.namen.join(',')}`);
            await this.prisma.userKey.deleteMany({ where: { ownerId: { startsWith: PREFIX } } });
            await this.keyStore.set(this.A, { alias: 'telegram-bot', secret: token, allowedDomains: ['api.telegram.org'] });
            await PluginSpeicher.fuerNutzer(this.json, 'telegram', this.A).set('eingang:000000000000005', {
                updateId: 5,
                chatId: 42,
                von: { id: 42, name: 'E' },
                art: 'foto',
                datei: { typ: 'photo', fileId: 'phx-foto', groesse: bytes.byteLength },
                ts: Date.now(),
            });
            const schluessel = new BaseDogSchluessel(this.keyStore, { network: netz, sperre, paketVon });
            const lauf = async (body: unknown): Promise<Record<string, unknown>> => {
                const run = new KeyRunState();
                const anbieter = schluessel.anbieterFuer({ ausfuehrender: this.A, kennelBesitzer: this.A, run });
                const map = new Map<string, new () => unknown>([
                    ['QueryRetriever', QueryRetriever],
                    ['BodyRetriever', BodyRetriever],
                    ['TelegramDatei', TelegramDatei],
                ]);
                const kennel = new KennelRun(
                    { id: 'phx-telegram-datei', dogIds: ['base:TelegramDatei', 'base:BodyRetriever'] } as never,
                    map as never,
                    undefined,
                    {},
                    body,
                );
                kennel.setCapabilityContext({ userId: this.A, isSuperUser: false });
                kennel.setBaseDogLaufOptionen({ schluessel: anbieter, eigenerLauf: () => null });
                try {
                    const season = await kennel.run();
                    const ran = season.exhausted.find((d) => d.name === 'TelegramDatei') as unknown as {
                        collected?: Record<string, unknown>;
                    };
                    return run.scrubValue(ran?.collected ?? {});
                } finally {
                    anbieter.schliesse();
                }
            };
            const r = await lauf({ fileId: 'phx-foto' });
            PluginHostTests.erwarte(r.ok === true, `Lauf: ${JSON.stringify(r).slice(0, 300)}`);
            PluginHostTests.erwarte(Buffer.from(String(r.base64), 'base64').equals(bytes), 'Bytes nicht Byte-genau');
            PluginHostTests.erwarte(
                r.art === 'foto' && r.mime === 'image/jpeg' && r.groesse === bytes.byteLength,
                `Meta: ${r.art} ${r.mime} ${r.groesse}`,
            );
            PluginHostTests.erwarte(!JSON.stringify(r).includes(token), 'Token in der Antwort');
            PluginHostTests.erwarte(abrufe.length === 2, `Abrufe: ${abrufe.length}`);

            const fremd = await lauf({ fileId: 'phx-erraten' });
            PluginHostTests.erwarte(fremd.grund === 'unbekannte_datei', `fremde fileId: ${JSON.stringify(fremd)}`);
            PluginHostTests.erwarte(abrufe.length === 2, 'fremde fileId ging an Telegram');

            // Fehlerwege ueber die echte Capability: fester Grund, kein Token, keine URL — auch nicht im Log.
            const log: string[] = [];
            const original = { log: console.log, warn: console.warn, error: console.error };
            for (const k of ['log', 'warn', 'error'] as const) console[k] = (...a: unknown[]) => void log.push(a.map(String).join(' '));
            try {
                for (const [schalter, grund] of [
                    ['getFile', 'telegram_fehler'],
                    ['wirft', 'telegram_fehler'],
                    ['gross', 'zu_gross'],
                ] as const) {
                    stoerung[schalter] = true;
                    const f = await lauf({ fileId: 'phx-foto' });
                    stoerung[schalter] = false;
                    const text = JSON.stringify(f);
                    PluginHostTests.erwarte(f.ok === false && f.grund === grund, `${schalter}: ${text.slice(0, 200)}`);
                    PluginHostTests.erwarte(
                        !text.includes(token) && !text.includes(kodiert) && !text.includes('api.telegram.org'),
                        `${schalter}: Token/URL`,
                    );
                }
            } finally {
                Object.assign(console, original);
            }
            PluginHostTests.erwarte(!log.join('\n').includes(token) && !log.join('\n').includes(kodiert), 'Token im Log');
        } finally {
            TelegramPluginZugang.setze(vorher);
            await PluginSpeicher.fuerNutzer(this.json, 'telegram', this.A)
                .leere()
                .catch(() => undefined);
        }
    }

    // --- Plugin-Seite ---

    private async seiteFall(): Promise<void> {
        const gesehen = new Map<string, IPluginHost>();
        const seite =
            (art: string, inhalt: string, kopf?: Record<string, string>): PluginRoute['behandle'] =>
            async () => ({
                status: 200,
                json: null,
                seite: { art, inhalt } as never,
                ...(kopf ? { kopf } : {}),
            });
        class PhxSeite {
            static readonly plugin = plugin('phxs', gesehen, [
                {
                    methode: 'GET',
                    pfad: '/seite',
                    anmeldung: 'frei',
                    behandle: seite('html', '<p>hallo</p>', { 'X-Frame-Options': 'ALLOWALL' }),
                },
                { methode: 'GET', pfad: '/skript', anmeldung: 'frei', behandle: seite('javascript', 'void 0;') },
                { methode: 'GET', pfad: '/gross', anmeldung: 'frei', behandle: seite('html', 'x'.repeat(256 * 1024 + 1)) },
                { methode: 'GET', pfad: '/falsch', anmeldung: 'frei', behandle: seite('svg', '<svg/>') },
                {
                    methode: 'POST',
                    pfad: '/quelle',
                    anmeldung: 'frei',
                    roh: true,
                    behandle: async (a) => ({ status: 200, json: { quelle: a.quelle ?? null } }),
                },
                {
                    methode: 'POST',
                    pfad: '/praege',
                    anmeldung: 'pflicht',
                    nurSitzung: true,
                    behandle: async () => ({ status: 200, json: { ok: 1 } }),
                },
            ]);
        }
        const registry = PluginRegistry.ausBaseDogs([PhxSeite], () => ({ name: '@test/phx-seite' }), this.basisHost(), {});
        const routen = new PluginRouteHandler(registry, new SameOriginGuard(() => undefined));
        const app = express();
        app.use(new SecurityHeaders().middleware());
        app.use(MiniHttp.identity());
        routen.registerRoutes(app);
        const http = await MiniHttp.start(app);
        try {
            const html = await http.request('GET', '/api/phxs/seite');
            PluginHostTests.erwarte(html.status === 200 && html.body === '<p>hallo</p>', `html: ${html.status}`);
            PluginHostTests.erwarte(String(html.headers['content-type']).startsWith('text/html'), `Typ: ${html.headers['content-type']}`);
            PluginHostTests.erwarte(
                html.headers['content-security-policy'] === PluginRouteHandler.SEITEN_CSP,
                `CSP: ${html.headers['content-security-policy']}`,
            );
            PluginHostTests.erwarte(html.headers['x-frame-options'] === 'DENY', `XFO: ${html.headers['x-frame-options']}`);
            PluginHostTests.erwarte(html.headers['x-content-type-options'] === 'nosniff', 'nosniff');
            const js = await http.request('GET', '/api/phxs/skript');
            PluginHostTests.erwarte(
                String(js.headers['content-type']).startsWith('text/javascript'),
                `JS-Typ: ${js.headers['content-type']}`,
            );
            PluginHostTests.erwarte((await http.request('GET', '/api/phxs/gross')).status === 500, 'zu grosse Seite');
            PluginHostTests.erwarte((await http.request('GET', '/api/phxs/falsch')).status === 500, 'unbekannte Art');
            // core 0.3.9 `quelle`: die Client-Adresse als Drossel-Schluessel, auch fuer freie Roh-Routen (Webhook).
            const quelle = JSON.parse((await http.request('POST', '/api/phxs/quelle')).body) as { quelle: unknown };
            PluginHostTests.erwarte(typeof quelle.quelle === 'string' && quelle.quelle.length > 0, `quelle: ${JSON.stringify(quelle)}`);
            // Xata M1: `nurSitzung` — Bearer/PAT 403, Sitzung und lokaler Modus durch, anonym 401.
            const als = (via: string) => ({ [MiniHttp.USER]: this.A, [MiniHttp.VIA]: via });
            const bearer = await http.request('POST', '/api/phxs/praege', als('bearer'));
            PluginHostTests.erwarte(
                bearer.status === 403 && bearer.body.includes('sitzung_noetig'),
                `Bearer: ${bearer.status} ${bearer.body}`,
            );
            PluginHostTests.erwarte((await http.request('POST', '/api/phxs/praege', als('session'))).status === 200, 'Sitzung');
            PluginHostTests.erwarte((await http.request('POST', '/api/phxs/praege', als('local'))).status === 200, 'lokal');
            PluginHostTests.erwarte((await http.request('POST', '/api/phxs/praege')).status === 401, 'anonym');
        } finally {
            await http.close();
        }
    }
}
