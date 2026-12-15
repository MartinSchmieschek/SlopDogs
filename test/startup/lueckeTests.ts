/**
 * Teil 8 Punkt 1 — `luecke` (core 0.3.8): warum ein Lauf keine Verbindung bzw. keine Ablage bekommt, in der Reihenfolge
 * der Regel, dann erst der Zustand der Verbindung.
 *
 * 1. Fremder Kennel, anonym, Super-User, System-Kennel (ohne Besitzer): `fremder_kennel` bzw. `anonym` — ohne einen
 *    Blick in die Verbindungs-Tabelle (Fremden verraet die Antwort nichts ueber Besitzer oder Ausfuehrenden).
 * 2. Ein Dog eines Editors im Kennel: `fremde_dogs` (auch hier kein Blick in die Tabelle).
 * 3. Kennel oder eigener Dog unbestaetigt: `nicht_bestaetigt` mit `bestaetigenPfad` /kennels/<id>/edit.
 * 4. Erst dann der Zustand: `nicht_verbunden`, `verbindung_ungueltig`, `rechte_fehlen`; die Ablage dazu `schreiben_aus`;
 *    mit Verbindung und Stufe keine Luecke.
 * Jeder Fall prueft drei Sichten: `kontext.verbindungsLuecke`, `kontext.ablageLuecke` und was der echte Drive-Dog
 * (leseDrive, legeAb) daraus macht. Dazu die Regel selbst (DogRunPolicy) ohne Lauf.
 *
 * Verbindungen liegen in der echten Auth-DB (Praefix lk-test-), Google ist die Attrappe aus kennelOrdnerTests.
 */
import { randomBytes } from 'crypto';
import {
    Dog,
    type AblageDatei,
    type Anmeldung,
    type IBaseDogLaufKontext,
    type ILaufKontextEmpfaenger,
    type IVerbindung,
    type PluginAblage,
} from '@martinschmieschek/slopdogs-core';
import type { IKennelConfig, VmGlobalCapabilityContext } from '@martinschmieschek/slopdogs-core/runtime';
import { leseDrive, legeAb } from '@martinschmieschek/slopdogs-dogs-drive';
import type { IStore } from '../../store/IStore';
import type { KennelController } from '../../api/KennelController';
import { KennelRunHandler, type AblageLaufKontext, type IKennelRunDeps } from '../../api/routes/KennelRunHandler';
import type { AclEntity } from '../../mcp/auth/visibility';
import { DogRunPolicy } from '../../services/dogAccess';
import { KennelCallCounter } from '../../services/KennelCallCounter';
import { MasterKeyring } from '../../services/KeyStoreService';
import { LeadOutcome } from '../../services/LeadOutcome';
import { KennelAblageTor } from '../../services/schreiben/KennelAblageTor';
import type { SchreibStand } from '../../services/schreiben/SchreibEinstellung';
import { GoogleOAuthKlient } from '../../services/verbindungen/GoogleOAuth';
import { GoogleVerbindungen } from '../../services/verbindungen/GoogleVerbindungen';
import { VerbindungsStore, type VerbindungsAnbieterName, type VerbindungsSicht } from '../../services/verbindungen/VerbindungsStore';
import type { IKennelStatsStore } from '../../store/IKennelStatsStore';
import { createPrismaAuthClient } from '../../store/createPrismaAuthClient';
import type { PrismaClient } from '../../store/generated/prisma-auth-client';
import { KoWelt } from './kennelOrdnerTests';
import { TestKennels } from './testKennels';
import type { TestResultSink } from './packageCandidates';

export interface LueckeTestDeps {
    nodesStore: IStore;
    kennelsController: KennelController;
    baseDogsMap: IKennelRunDeps['baseDogsMap'];
}

/** Zaehlt jeden Blick in die Verbindungs-Tabelle (finde, schreibStand) — fuer „Fremden verraet es nichts“. */
class ZaehlenderStore extends VerbindungsStore {
    blicke = 0;
    override async finde(userId: string, anbieter: VerbindungsAnbieterName): Promise<VerbindungsSicht | null> {
        this.blicke++;
        return super.finde(userId, anbieter);
    }
    override async schreibStand(userId: string, anbieter: VerbindungsAnbieterName, now?: Date): Promise<SchreibStand | null> {
        this.blicke++;
        return super.schreibStand(userId, anbieter, now);
    }
}

/** Die Ablage des Plugins als Attrappe: legt nichts, merkt sich nur, dass sie gerufen wurde. */
class AblageAttrappe implements PluginAblage {
    readonly art = 'google' as const;
    readonly rechte = ['drive.file'];
    gelegt = 0;
    async schreibe(_verbindung: IVerbindung, _kennelId: string, datei: AblageDatei) {
        this.gelegt++;
        return { name: datei.name, groesse: datei.inhalt.byteLength, ueberschrieben: false };
    }
}

/** Was ein Lauf des LkDog sah. */
interface Sicht {
    verbindung: unknown;
    ablage: unknown;
    drive: { verbunden?: boolean; grund?: string; bestaetigenPfad?: string };
    legeAb: { code?: string; grund?: string; gespeichert?: boolean };
}

/** Fragt beide Luecken und den echten Drive-Dog (lesen, ablegen). */
class LkDog extends Dog<Sicht> implements ILaufKontextEmpfaenger {
    static readonly anmeldung: readonly Anmeldung[] = [{ art: 'google', rechte: ['drive.file'], wozu: 'Luecke pruefen (Test)' }];
    private kontext: IBaseDogLaufKontext | null = null;
    get name(): string {
        return 'LkDog';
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
    protected yieldCollectorFactory = async (): Promise<Sicht> => {
        const k = this.kontext;
        if (!k) throw new Error('kein Lauf-Kontext');
        const verbindung = (await k.verbindungsLuecke?.('google')) ?? null;
        const ablage = (await k.ablageLuecke?.()) ?? null;
        const drive = (await leseDrive(k, { datei: null, inhalt: null, seite: null, bereich: null })) as Sicht['drive'];
        let gelegt: Sicht['legeAb'];
        try {
            gelegt = { gespeichert: (await legeAb(k, { name: 'lk.txt', mimeType: 'text/plain', inhalt: 'lk' })).gespeichert };
        } catch (err) {
            const e = err as { code?: string; grund?: string };
            gelegt = { code: e.code, grund: e.grund };
        }
        return { verbindung, ablage, drive, legeAb: gelegt };
    };
}

export class LueckeTests {
    static readonly PREFIX = 'lk-test-';
    static readonly K_EIGEN = 'startup-lk-eigen';
    static readonly K_UNBESTAETIGT = 'startup-lk-unbestaetigt';
    static readonly K_EDITOR_DOG = 'startup-lk-editor-dog';
    static readonly K_DOG_UNBESTAETIGT = 'startup-lk-dog-unbestaetigt';
    static readonly K_SYSTEM = 'startup-lk-system';
    static readonly K_N = 'startup-lk-n';
    static readonly K_U = 'startup-lk-u';
    static readonly K_R = 'startup-lk-r';
    private static readonly NO_STATS = {
        incrementKennelCalls: async () => {},
        readKennelCallAggregates: async () => [],
        deleteKennelStats: async () => {},
    } as unknown as IKennelStatsStore;

    private readonly welt = new KoWelt('lk');
    private readonly attrappe = new AblageAttrappe();
    private prisma!: PrismaClient;
    private store!: ZaehlenderStore;
    private google!: GoogleVerbindungen;
    private handler!: KennelRunHandler;

    constructor(
        private readonly addResult: TestResultSink,
        private readonly deps: LueckeTestDeps,
    ) {}

    private static nutzer(n: string): string {
        return `${LueckeTests.PREFIX}${n}`;
    }
    /** Besitzer, verbunden, Schreiben aus. */
    private readonly O = LueckeTests.nutzer('o');
    /** Editor im Kennel von O. */
    private readonly E = LueckeTests.nutzer('e');
    /** Fremder (verbunden). */
    private readonly F = LueckeTests.nutzer('f');
    /** Nicht verbunden. */
    private readonly N = LueckeTests.nutzer('n');
    /** Verbindung ungueltig. */
    private readonly U = LueckeTests.nutzer('u');
    /** Verbindung ohne drive.file. */
    private readonly R = LueckeTests.nutzer('r');

    async run(): Promise<void> {
        const kennels = new TestKennels(this.deps.nodesStore, this.deps.kennelsController);
        const ids = [
            LueckeTests.K_EIGEN,
            LueckeTests.K_UNBESTAETIGT,
            LueckeTests.K_EDITOR_DOG,
            LueckeTests.K_DOG_UNBESTAETIGT,
            LueckeTests.K_SYSTEM,
            LueckeTests.K_N,
            LueckeTests.K_U,
            LueckeTests.K_R,
        ];
        try {
            this.prisma = createPrismaAuthClient();
            await this.aufraeumen();
        } catch (error) {
            this.addResult('Luecke: Auth-DB erreichbar', false, String(error));
            await this.prisma?.$disconnect().catch(() => undefined);
            return;
        }
        await kennels.removeLeftovers(ids);
        try {
            try {
                await this.aufbau(kennels);
            } catch (error) {
                this.addResult('Luecke: Aufbau', false, error instanceof Error ? error.message : String(error));
                return;
            }
            this.check('Luecke: Regel (fremder Kennel, Super-User, ohne Besitzer, fremde Dogs, unbestaetigt) ohne Lauf', () =>
                this.regelFall(),
            );
            await this.checkAsync('Luecke: fremder Kennel — fremder_kennel ohne Blick in die Verbindungen', () =>
                this.fall(LueckeTests.K_EIGEN, this.F, 'fremder_kennel', 'fremder_kennel', 0),
            );
            await this.checkAsync('Luecke: anonym — anonym ohne Blick in die Verbindungen', () =>
                this.fall(LueckeTests.K_EIGEN, null, 'anonym', 'anonym', 0),
            );
            // Ein Super-User laeuft ohne eigene Identitaet (ausfuehrenderNutzer null): der core antwortet `anonym`, bevor ein
            // Anbieter gefragt wird — kein Blick auf irgendeine Verbindung.
            await this.checkAsync('Luecke: Super-User im fremden Kennel — anonym, ohne Blick', () =>
                this.fall(LueckeTests.K_EIGEN, this.F, 'anonym', 'anonym', 0, true),
            );
            await this.checkAsync('Luecke: Kennel ohne Besitzer (System) — fremder_kennel ohne Blick', () =>
                this.fall(LueckeTests.K_SYSTEM, this.O, 'fremder_kennel', 'fremder_kennel', 0),
            );
            await this.checkAsync('Luecke: Dog eines Editors — fremde_dogs ohne Blick in die Verbindungen', () =>
                this.fall(LueckeTests.K_EDITOR_DOG, this.O, 'fremde_dogs', 'fremde_dogs', 0),
            );
            await this.checkAsync('Luecke: Kennel unbestaetigt — nicht_bestaetigt mit bestaetigenPfad', () =>
                this.fall(LueckeTests.K_UNBESTAETIGT, this.O, 'nicht_bestaetigt', 'nicht_bestaetigt', 0),
            );
            await this.checkAsync('Luecke: eigener Dog unbestaetigt — nicht_bestaetigt mit bestaetigenPfad', () =>
                this.fall(LueckeTests.K_DOG_UNBESTAETIGT, this.O, 'nicht_bestaetigt', 'nicht_bestaetigt', 0),
            );
            await this.checkAsync('Luecke: eigener Kennel, nicht verbunden — nicht_verbunden (Lesen und Ablage)', () =>
                this.fall(LueckeTests.K_N, this.N, 'nicht_verbunden', 'nicht_verbunden'),
            );
            await this.checkAsync('Luecke: eigener Kennel, Verbindung abgelaufen — verbindung_ungueltig (Lesen und Ablage)', () =>
                this.fall(LueckeTests.K_U, this.U, 'verbindung_ungueltig', 'verbindung_ungueltig'),
            );
            await this.checkAsync('Luecke: eigener Kennel, Recht fehlt — rechte_fehlen (Lesen und Ablage)', () =>
                this.fall(LueckeTests.K_R, this.R, 'rechte_fehlen', 'rechte_fehlen'),
            );
            await this.checkAsync('Luecke: eigener Kennel, verbunden, Schreiben aus — Lesen frei, Ablage schreiben_aus', () =>
                this.fall(LueckeTests.K_EIGEN, this.O, null, 'schreiben_aus'),
            );
            await this.checkAsync('Luecke: eigener Kennel, Schreiben nur_ich — keine Luecke, die Ablage legt', () => this.offenFall());
        } finally {
            await kennels.cleanup();
            await this.aufraeumen().catch(() => undefined);
            await this.prisma.$disconnect().catch(() => undefined);
        }
    }

    private check(name: string, fall: () => void): void {
        try {
            fall();
            this.addResult(name, true);
        } catch (error) {
            this.addResult(name, false, error instanceof Error ? error.message : String(error));
        }
    }

    private async checkAsync(name: string, fall: () => Promise<void>): Promise<void> {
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
        await this.prisma.userVerbindung.deleteMany({ where: { userId: { startsWith: LueckeTests.PREFIX } } });
    }

    private async aufbau(kennels: TestKennels): Promise<void> {
        this.store = new ZaehlenderStore(this.prisma, MasterKeyring.fromKeys({ 1: randomBytes(32) }));
        const oauth = new GoogleOAuthKlient(
            { clientId: 'lk-client', clientSecret: 'lk-secret', redirectUri: `https://slopdogs.test${GoogleOAuthKlient.CALLBACK_PFAD}` },
            this.welt.fetch,
        );
        this.google = new GoogleVerbindungen(this.store, oauth, { fetch: this.welt.fetch });
        const tor = new KennelAblageTor({ verbindungen: this.google, ablage: this.attrappe, log: () => undefined });
        const baseDogs = new Map(this.deps.baseDogsMap);
        baseDogs.set(LkDog.name, LkDog);
        this.handler = new KennelRunHandler({
            kennelsController: this.deps.kennelsController,
            nodesStore: this.deps.nodesStore,
            baseDogsMap: baseDogs,
            callCounter: new KennelCallCounter(LueckeTests.NO_STATS, { flushIntervalMs: 0 }),
        });
        this.handler.useVerbindungen(this.google);
        this.handler.useLaufErweiterungen({ ablage: (ctx: AblageLaufKontext) => tor.anbieter(ctx) });

        for (const [user, rechte] of [
            [this.O, ['drive.file', 'openid']],
            [this.F, ['drive.file', 'openid']],
            [this.U, ['drive.file', 'openid']],
            [this.R, ['openid']],
        ] as const) {
            await this.store.speichere(user, 'google', {
                refreshToken: this.welt.neuerRefresh(user),
                rechte,
                kontoMail: `${user}@example.test`,
            });
        }
        await this.store.markiereUngueltig(this.U, 'google', null);

        const nurBasis = { dogIds: ['base:LkDog'], visibility: 'public' as const };
        await kennels.kennel({ id: LueckeTests.K_EIGEN, ...nurBasis, ownerId: this.O });
        await kennels.kennel({ id: LueckeTests.K_N, ...nurBasis, ownerId: this.N });
        await kennels.kennel({ id: LueckeTests.K_U, ...nurBasis, ownerId: this.U });
        await kennels.kennel({ id: LueckeTests.K_R, ...nurBasis, ownerId: this.R });
        await kennels.kennel({ id: LueckeTests.K_SYSTEM, ...nurBasis, ownerId: null });
        // Angelegt von jemand anderem als dem Besitzer: der Besitz ist nicht bestaetigt (B1-Nachtrag).
        await kennels.kennel({ id: LueckeTests.K_UNBESTAETIGT, ...nurBasis, ownerId: this.O, anlegerId: this.F });
        const dogE = await kennels.codeDog('LkEditorDog', 'return 1;', { visibility: 'public', ownerId: this.E });
        await kennels.kennel({
            id: LueckeTests.K_EDITOR_DOG,
            dogIds: ['base:LkDog', dogE.lineageId],
            visibility: 'public',
            ownerId: this.O,
            editors: [this.E],
        });
        const dogUnb = await kennels.codeDog('LkUnbestaetigt', 'return 2;', {
            visibility: 'public',
            ownerId: this.O,
            besitzBestaetigtVon: null,
        });
        await kennels.kennel({
            id: LueckeTests.K_DOG_UNBESTAETIGT,
            dogIds: ['base:LkDog', dogUnb.lineageId],
            visibility: 'public',
            ownerId: this.O,
        });
        const kopf = (await this.deps.kennelsController.getById(LueckeTests.K_UNBESTAETIGT)).data as {
            besitzBestaetigtVon?: unknown;
        } | null;
        LueckeTests.erwarte(!kopf?.besitzBestaetigtVon, `K_UNBESTAETIGT ist bestaetigt: ${JSON.stringify(kopf?.besitzBestaetigtVon)}`);
    }

    private async lauf(kennelId: string, user: string | null, superUser = false): Promise<Sicht> {
        const config = await this.handler.loadKennelConfig(kennelId);
        if (!config) throw new Error(`Kennel ${kennelId} nicht geladen`);
        const capability: VmGlobalCapabilityContext = { userId: user, isSuperUser: superUser };
        const waves = await this.handler.runKennel(config, {}, undefined, capability, undefined, { source: 'api-run' });
        const outcome = LeadOutcome.of(waves, config.dogIds?.[0]);
        if (outcome.status !== 'ok') throw new Error(`Lauf ${kennelId}: ${outcome.status} ${outcome.error ?? ''}`);
        return outcome.result as Sicht;
    }

    /**
     * Ein Lauf: `verbindung` = erwarteter Grund von verbindungsLuecke (null = keine Luecke), `ablage` = der von ablageLuecke.
     * Der Drive-Dog nennt beim Lesen denselben Grund, beim Ablegen `schreiben_aus` mit dem Grund der Ablage. `blicke`:
     * wie oft hoechstens in die Verbindungs-Tabelle geschaut werden darf (0 = nie).
     */
    private async fall(
        kennelId: string,
        user: string | null,
        verbindung: string | null,
        ablage: string,
        blicke?: number,
        superUser = false,
    ): Promise<void> {
        const vorher = this.store.blicke;
        const gelegt = this.attrappe.gelegt;
        const s = await this.lauf(kennelId, user, superUser);
        const pfad = `/kennels/${kennelId}/edit`;
        const v = s.verbindung as { grund?: string; bestaetigenPfad?: string } | null;
        const a = s.ablage as { grund?: string; bestaetigenPfad?: string } | null;
        if (verbindung === null) {
            LueckeTests.erwarte(v === null && s.drive.verbunden === true, `Verbindung: ${JSON.stringify(s)}`);
        } else {
            LueckeTests.erwarte(v?.grund === verbindung, `verbindungsLuecke: ${JSON.stringify(v)}`);
            LueckeTests.erwarte(s.drive.verbunden === false && s.drive.grund === verbindung, `Drive-Dog liest: ${JSON.stringify(s.drive)}`);
        }
        LueckeTests.erwarte(a?.grund === ablage, `ablageLuecke: ${JSON.stringify(a)}`);
        LueckeTests.erwarte(
            s.legeAb.code === 'schreiben_aus' && s.legeAb.grund === ablage,
            `Drive-Dog legt ab: ${JSON.stringify(s.legeAb)}`,
        );
        LueckeTests.erwarte(this.attrappe.gelegt === gelegt, 'die Ablage wurde gerufen');
        if (verbindung === 'nicht_bestaetigt') {
            LueckeTests.erwarte(v?.bestaetigenPfad === pfad && s.drive.bestaetigenPfad === pfad, `bestaetigenPfad: ${JSON.stringify(s)}`);
        }
        if (ablage === 'nicht_bestaetigt') LueckeTests.erwarte(a?.bestaetigenPfad === pfad, `bestaetigenPfad Ablage: ${JSON.stringify(a)}`);
        if (verbindung !== 'nicht_bestaetigt') LueckeTests.erwarte(!v?.bestaetigenPfad, `Pfad ohne Grund: ${JSON.stringify(v)}`);
        if (blicke !== undefined) {
            LueckeTests.erwarte(this.store.blicke - vorher <= blicke, `Verbindungs-Tabelle befragt: ${this.store.blicke - vorher}x`);
        }
    }

    private async offenFall(): Promise<void> {
        await this.google.setzeSchreiben(this.O, { stufe: 'nur_ich' });
        try {
            const gelegt = this.attrappe.gelegt;
            const s = await this.lauf(LueckeTests.K_EIGEN, this.O);
            LueckeTests.erwarte(s.verbindung === null && s.ablage === null, `Luecken: ${JSON.stringify(s)}`);
            LueckeTests.erwarte(s.drive.verbunden === true, `Drive-Dog liest: ${JSON.stringify(s.drive)}`);
            LueckeTests.erwarte(
                s.legeAb.gespeichert === true && this.attrappe.gelegt === gelegt + 1,
                `Ablage: ${JSON.stringify(s.legeAb)}`,
            );
        } finally {
            await this.google.setzeSchreiben(this.O, { stufe: 'aus' });
        }
    }

    /** Die Regel ohne Lauf: Reihenfolge der Gruende und kennelOrdnerErlaubt (Teil 5). */
    private regelFall(): void {
        const o = 'UO';
        const e = 'UE';
        const kennel = (teil: Record<string, unknown> = {}) =>
            ({
                id: 'k',
                dogIds: [],
                ownerId: o,
                visibility: 'public',
                besitzBestaetigtVon: o,
                editors: e,
                ...teil,
            }) as unknown as IKennelConfig;
        const als = (userId: string | null, isSuperUser = false) => ({ userId, isSuperUser }) as VmGlobalCapabilityContext;
        const policy = (k: IKennelConfig, runner: VmGlobalCapabilityContext, dogs: AclEntity[] = []) => {
            const p = new DogRunPolicy(k, runner);
            for (const [i, dog] of dogs.entries()) {
                p.instantiate(
                    { id: `d${i}`, lineageId: `d${i}`, theRun: 'return 1;', parentsRequired: [], parentsOptional: [] } as never,
                    `d${i}`,
                    dog,
                    `d${i}`,
                    dog.besitzBestaetigtVon,
                );
            }
            return p;
        };
        const dogVon = (owner: string, teil: Partial<AclEntity> = {}): AclEntity => ({
            ownerId: owner,
            besitzBestaetigtVon: owner,
            visibility: 'public',
            ...teil,
        });
        const faelle: Array<[string, DogRunPolicy, string | null, boolean]> = [
            ['eigen', policy(kennel(), als(o), [dogVon(o)]), null, true],
            ['anonym', policy(kennel(), als(null)), 'fremder_kennel', false],
            ['fremder', policy(kennel(), als('UF'), [dogVon(o)]), 'fremder_kennel', false],
            ['Super-User als Besitzer', policy(kennel(), als(o, true), [dogVon(o)]), 'fremder_kennel', false],
            ['ohne Besitzer', policy(kennel({ ownerId: null, besitzBestaetigtVon: null, editors: null }), als(o)), 'fremder_kennel', false],
            // Fremder Kennel vor fremden Dogs und vor unbestaetigt: der Fremde erfaehrt nichts ueber den Kennel.
            [
                'fremder, Kennel unbestaetigt, fremde Dogs',
                policy(kennel({ besitzBestaetigtVon: null }), als('UF'), [dogVon('UX')]),
                'fremder_kennel',
                false,
            ],
            ['Dog des Editors (Besitzer laeuft)', policy(kennel(), als(o), [dogVon(e)]), 'fremde_dogs', false],
            ['Dog des Editors (Editor laeuft, Besitzer-Dog dabei)', policy(kennel(), als(e), [dogVon(e), dogVon(o)]), 'fremde_dogs', false],
            // Fremde Dogs vor unbestaetigt: Bestaetigen hilft dann nicht.
            [
                'fremde Dogs, Kennel unbestaetigt',
                policy(kennel({ besitzBestaetigtVon: null }), als(o), [dogVon('UX')]),
                'fremde_dogs',
                false,
            ],
            ['Kennel unbestaetigt', policy(kennel({ besitzBestaetigtVon: null }), als(o), [dogVon(o)]), 'nicht_bestaetigt', false],
            ['eigener Dog unbestaetigt', policy(kennel(), als(o), [dogVon(o, { besitzBestaetigtVon: null })]), 'nicht_bestaetigt', false],
        ];
        for (const [label, p, grund, erlaubt] of faelle) {
            LueckeTests.erwarte(
                p.verbindungsLueckeGrund() === grund,
                `${label}: Grund ${String(p.verbindungsLueckeGrund())}, erwartet ${String(grund)}`,
            );
            LueckeTests.erwarte(p.verbindungenErlaubt() === erlaubt, `${label}: verbindungenErlaubt ${String(p.verbindungenErlaubt())}`);
        }

        // kennelOrdnerErlaubt: Besitzer mit voller Verbindung immer; sonst nur mit Schalter und allen Dogs in Kennel-Hand.
        const offen = kennel({ kennelOrdnerVon: o });
        const ordner: Array<[string, DogRunPolicy, boolean]> = [
            ['Besitzer, eigener Kennel, ohne Schalter', policy(kennel(), als(o), [dogVon(o)]), true],
            ['Besitzer, gemischt, ohne Schalter', policy(kennel(), als(o), [dogVon(o), dogVon(e)]), false],
            ['Editor, gemischt, ohne Schalter', policy(kennel(), als(e), [dogVon(o), dogVon(e)]), false],
            ['Besitzer, gemischt, Schalter', policy(offen, als(o), [dogVon(o), dogVon(e)]), true],
            ['Editor, gemischt, Schalter', policy(offen, als(e), [dogVon(o), dogVon(e)]), true],
            ['Schalter von jemand anderem', policy(kennel({ kennelOrdnerVon: e }), als(e), [dogVon(o), dogVon(e)]), false],
            ['Fremder, Schalter', policy(offen, als('UF'), [dogVon(o)]), false],
            ['anonym, Schalter', policy(offen, als(null), [dogVon(o)]), false],
            ['Super-User, Schalter', policy(offen, als(o, true), [dogVon(o)]), false],
            ['Dog eines Fremden, Schalter', policy(offen, als(e), [dogVon(o), dogVon('UX')]), false],
            ['Dog mit fremdem Editor, Schalter', policy(offen, als(e), [dogVon(o, { editors: 'UX' })]), false],
            ['Community-Dog, Schalter', policy(offen, als(e), [{ ownerId: null, besitzBestaetigtVon: null, visibility: 'public' }]), false],
            ['Dog unbestaetigt, Schalter', policy(offen, als(e), [dogVon(o, { besitzBestaetigtVon: null })]), false],
            ['ohne Besitzer, Schalter', policy(kennel({ ownerId: null, kennelOrdnerVon: null }), als(e), []), false],
        ];
        for (const [label, p, erwartet] of ordner) {
            LueckeTests.erwarte(
                p.kennelOrdnerErlaubt(true) === erwartet,
                `kennelOrdnerErlaubt ${label}: ${String(p.kennelOrdnerErlaubt(true))}`,
            );
        }
        // Eine alte Version (?version=): der Schalter von damals gilt nicht mehr; der Besitzer mit voller Verbindung schon.
        const altEditor = policy(offen, als(e), [dogVon(o), dogVon(e)]);
        LueckeTests.erwarte(!altEditor.kennelOrdnerErlaubt(false), 'kennelOrdnerErlaubt: Editor an alter Version');
        const altBesitzer = policy(kennel(), als(o), [dogVon(o)]);
        LueckeTests.erwarte(altBesitzer.kennelOrdnerErlaubt(false), 'kennelOrdnerErlaubt: Besitzer (eigener Kennel) an alter Version');
    }
}
