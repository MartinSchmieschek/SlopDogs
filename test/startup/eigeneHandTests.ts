/**
 * B1 (15.12.): eigene Hand. Ein Nicht-Base-Dog zaehlt fuer Verbindung, Ablage und besitzerDogs nur, wenn er dem Nutzer
 * gehoert, keine Editoren ausser ihm hat und von ihm bestaetigt ist (`besitzBestaetigtVon`). Ein uebertragener Kennel
 * oder Dog ist bis zur Annahme fremd; jede Uebertragung leert die Editoren.
 *
 * 1. Dog mit fremdem Editor: keine Verbindung, keine Ablage (nur_ich, auch_andere), besitzerDogs false. Gegenprobe ohne
 *    Editor: alles da.
 * 2. Uebertragung (MCP grant_access role=owner, REST /acl/transfer, release_ownership): Editoren leer, bis zur Annahme
 *    fremd; Speichern oder `besitzBestaetigen: true` des neuen Besitzers macht eigen, ein Editor-Speichern nimmt es zurueck.
 * 3. Die Angriffskette end-to-end: A legt Kennel und Sandbox-Dog an, traegt sein Zweitkonto als Editor ein, uebertraegt
 *    beides einseitig an das Opfer; der Lauf als Opfer bekommt keine Verbindung, der Sandbox-Dog sieht keine Drive-Daten.
 * 4. Altbestand (null): fremd, bis der Besitzer annimmt — eine Annahme am Kennel nimmt seine Dogs mit.
 * 5. Regel ohne Store.
 * Nachtrag 15.12. (Review Xata):
 * 6. Versions-Pin: die Bestaetigung ist die der laufenden Zeile — ein Pin auf eine alte Dog-Version (Kopf zeigt auf die
 *    Versions-GUID) und ein Kennel per `?version=` bleiben nach Uebertragung + Annahme fremd; Gegenproben am Kopf.
 * 7. Editor-Version gepinnt, Editor entfernt, Besitzer speichert den Kopf neu: der Pin bleibt fremd.
 * 8. Mimics und Sammel-Bestaetigung: ein uebertragener (unbestaetigter) oder Editor-Mimic wird nicht adoptiert; heilt ein
 *    Lauf einen adoptierten Mimic in die dogIds, verliert die Zeile ihre Bestaetigung (ein frischer nicht); die
 *    Sammel-Bestaetigung nimmt nur Dogs aus den dogIds an und nennt sie (Vorschau ohne Aenderung, Antwort mit Namen).
 * 9. Ein Super-User legt fuer jemand anderen an: unbestaetigt.
 * 10. Kopfversion eines Dogs loeschen (delete_node): durch einen Editor erbt der neue Kopf die Bestaetigung nicht, durch den
 *     Besitzer bleibt sie.
 *
 * Google ist eine Attrappe: der Lauf bekommt ein Verbindungs-Objekt, das jede Abfrage zaehlt; die Ablage ist das echte
 * KennelAblageTor ueber Attrappen-Verbindungen.
 */
import express from 'express';
import {
    Dog,
    type Anmeldung,
    type IBaseDogLaufKontext,
    type ILaufKontextEmpfaenger,
    type IVerbindung,
} from '@martinschmieschek/slopdogs-core';
import type { PluginAblage } from '@martinschmieschek/slopdogs-core';
import {
    MimicDog,
    type IKennelConfig,
    type IMimicDogConfig,
    type ISerializedDogConfig,
    type VmGlobalCapabilityContext,
} from '@martinschmieschek/slopdogs-core/runtime';
import type { IStore } from '../../store/IStore';
import type { Controller } from '../../api/Controller';
import type { KennelController } from '../../api/KennelController';
import { KennelRunHandler, type AblageLaufKontext, type IKennelRunDeps } from '../../api/routes/KennelRunHandler';
import { ConfigRouteHandler, ControllerRegistry } from '../../api/routes/ConfigRouteHandler';
import { AclRouteHandler } from '../../api/routes/AclRouteHandler';
import type { AuthCtx } from '../../mcp/auth/middleware';
import type { AclEntity } from '../../mcp/auth/visibility';
import { getAclTools } from '../../mcp/tools/acl';
import { getKennelTools } from '../../mcp/tools/kennels';
import { getNodeTools } from '../../mcp/tools/nodes';
import type { ToolDeps } from '../../mcp/tools/types';
import { BesitzBestaetigung, DogRunPolicy } from '../../services/dogAccess';
import { KennelCallCounter } from '../../services/KennelCallCounter';
import { LeadOutcome } from '../../services/LeadOutcome';
import type { IKennelStatsStore } from '../../store/IKennelStatsStore';
import type { GoogleVerbindungen, LaufVerbindungsAnbieter } from '../../services/verbindungen/GoogleVerbindungen';
import { KennelAblageTor, type AblageVerbindungen } from '../../services/schreiben/KennelAblageTor';
import type { SchreibStand } from '../../services/schreiben/SchreibEinstellung';
import { MiniHttp } from './miniHttp';
import { TestKennels } from './testKennels';
import type { TestResultSink } from './packageCandidates';

export interface EigeneHandTestDeps {
    nodesStore: IStore;
    kennelsStore: IStore;
    nodesController: Controller<ISerializedDogConfig>;
    kennelsController: KennelController;
    baseDogsMap: IKennelRunDeps['baseDogsMap'];
    toolDepsFor: (handler: KennelRunHandler) => ToolDeps;
}

const DRIVE_URL = 'https://www.googleapis.com/drive/v3/files?q=eigene-hand';
const GEHEIM = 'eh-geheime-datei.txt';

/** Ein Dog der Mitbestaetigung, wie die Antwort ihn nennt. */
interface GenannterDog {
    ref: string;
    id: string | null;
    lineageId: string | null;
    displayName: string | null;
}

/** Was die Tests aus einer Werkzeug-Antwort lesen. */
interface Antwort {
    id?: string;
    besitzBestaetigt?: boolean;
    lineageId?: string;
    eigeneDogs?: { bestaetigt?: GenannterDog[]; gefroren?: GenannterDog[]; gepinnt?: GenannterDog[]; vorschau?: boolean };
}

/** Die ACL-Felder eines Kopfes, die die Tests pruefen. */
interface Kopf {
    ownerId?: string | null;
    editors?: unknown;
    besitzBestaetigtVon?: string | null;
}

interface DriveSicht {
    verbunden: boolean;
    dateien: string[] | null;
    ablage: string | null;
}

/** Verlangt Google, liest mit der Verbindung eine Dateiliste und legt, wenn er darf, eine Datei ab. */
class EhDriveDog extends Dog<DriveSicht> implements ILaufKontextEmpfaenger {
    static readonly anmeldung: readonly Anmeldung[] = [{ art: 'google', rechte: ['drive.file'], wozu: 'Testdateien lesen und ablegen' }];
    private kontext: IBaseDogLaufKontext | null = null;
    get name(): string {
        return 'EhDriveDog';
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
    protected yieldCollectorFactory = async (): Promise<DriveSicht> => {
        const kontext = this.kontext;
        if (!kontext) throw new Error('kein Lauf-Kontext');
        const verbindung = await kontext.verbindung('google');
        const ablage = (await kontext.ablage?.()) ?? null;
        if (ablage) await ablage.lege({ name: 'eh.txt', mimeType: 'text/plain', inhalt: 'eigene Hand' });
        if (!verbindung) return { verbunden: false, dateien: null, ablage: ablage?.stufe ?? null };
        const json = (await (await verbindung.fetch(DRIVE_URL)).json()) as { files: Array<{ name: string }> };
        return { verbunden: true, dateien: json.files.map((f) => f.name), ablage: ablage?.stufe ?? null };
    };
}

/** Die Google-Attrappe fuer den Lauf: gibt eine Verbindung nur, wenn die Freigabe des Laufs (DogRunPolicy) es erlaubt. */
class GoogleAttrappe {
    /** Fuer wen eine Verbindung herausging, und jede Abfrage damit. */
    readonly ausgegeben: string[] = [];
    readonly abfragen: string[] = [];

    anbieterFuer(nutzerId: string | null, freigabe: () => boolean): LaufVerbindungsAnbieter {
        let offen = true;
        const freigegeben = () => offen && !!nutzerId && freigabe();
        return {
            freigegeben,
            verbindung: async (anfrage: { art: string }) => {
                if (anfrage.art !== 'google' || !nutzerId || !freigegeben()) return null;
                this.ausgegeben.push(nutzerId);
                const abfragen = this.abfragen;
                const verbindung: IVerbindung = {
                    art: 'google',
                    fetch: async (url: string) => {
                        abfragen.push(url);
                        return new Response(JSON.stringify({ files: [{ name: GEHEIM }] }), { status: 200 });
                    },
                };
                return verbindung;
            },
            schliesse: () => {
                offen = false;
            },
        } as LaufVerbindungsAnbieter;
    }

    alsVerbindungen(): GoogleVerbindungen {
        return this as unknown as GoogleVerbindungen;
    }
}

/** Die Plugin-Ablage als Attrappe: merkt sich, in wessen Drive gelegt wurde. */
class AblageAttrappe implements PluginAblage {
    readonly art = 'google' as const;
    readonly rechte = ['drive.file'];
    readonly gelegt: string[] = [];
    async schreibe(_verbindung: IVerbindung, kennelId: string, datei: { name: string; inhalt: Uint8Array }) {
        this.gelegt.push(kennelId);
        return { name: datei.name, groesse: datei.inhalt.byteLength, ueberschrieben: false };
    }
}

export class EigeneHandTests {
    private static readonly P = 'eh-';
    private static readonly O = `${EigeneHandTests.P}o`;
    private static readonly E = `${EigeneHandTests.P}e`;
    private static readonly A = `${EigeneHandTests.P}a`;
    private static readonly A2 = `${EigeneHandTests.P}a2`;
    private static readonly V = `${EigeneHandTests.P}v`;
    private static readonly SU = `${EigeneHandTests.P}su`;
    private static readonly K_EDITOR = 'startup-eigene-hand-editor';
    private static readonly K_UEB = 'startup-eigene-hand-uebertragung';
    private static readonly K_REST = 'startup-eigene-hand-rest';
    private static readonly K_KETTE = 'startup-eigene-hand-kette';
    private static readonly K_ALT = 'startup-eigene-hand-altbestand';
    private static readonly K_PIN = 'startup-eigene-hand-pin';
    private static readonly K_VERSION = 'startup-eigene-hand-version';
    private static readonly K_EDPIN = 'startup-eigene-hand-editor-pin';
    private static readonly K_HEAL = 'startup-eigene-hand-heal';
    private static readonly K_LISTE = 'startup-eigene-hand-liste';
    private static readonly K_SU = 'startup-eigene-hand-super-user';
    private static readonly NUTZER = [
        EigeneHandTests.O,
        EigeneHandTests.E,
        EigeneHandTests.A,
        EigeneHandTests.A2,
        EigeneHandTests.V,
        EigeneHandTests.SU,
    ] as const;

    private readonly baseDogs: IKennelRunDeps['baseDogsMap'];
    private readonly google = new GoogleAttrappe();
    private readonly ablage = new AblageAttrappe();
    /** Schreib-Stufe je Nutzer fuer das Ablage-Tor (Default: aus). */
    private readonly stufen = new Map<string, 'nur_ich' | 'auch_andere'>();
    /** Jeder Ablage-Kontext, den ein Lauf dem Tor gab. */
    private readonly kontexte: AblageLaufKontext[] = [];

    constructor(
        private readonly addResult: TestResultSink,
        private readonly deps: EigeneHandTestDeps,
    ) {
        this.baseDogs = new Map(deps.baseDogsMap);
        this.baseDogs.set(EhDriveDog.name, EhDriveDog);
    }

    async run(): Promise<void> {
        const kennels = new TestKennels(this.deps.nodesStore, this.deps.kennelsController);
        const ids = [
            EigeneHandTests.K_EDITOR,
            EigeneHandTests.K_UEB,
            EigeneHandTests.K_REST,
            EigeneHandTests.K_KETTE,
            EigeneHandTests.K_ALT,
            EigeneHandTests.K_PIN,
            EigeneHandTests.K_VERSION,
            EigeneHandTests.K_EDPIN,
            EigeneHandTests.K_HEAL,
            EigeneHandTests.K_LISTE,
            EigeneHandTests.K_SU,
        ];
        await kennels.removeLeftovers(ids);
        for (const id of ids) kennels.track(id);
        try {
            await this.check(
                'B1 eigene Hand: Dog mit fremdem Editor — keine Verbindung, keine Ablage, besitzerDogs false; ohne Editor alles',
                () => this.editorFall(kennels),
            );
            await this.check('B1 eigene Hand: Uebertragung (MCP, REST, Abgabe) leert Editoren, fremd bis zur Annahme', () =>
                this.uebertragungFall(kennels),
            );
            await this.check(
                'B1 eigene Hand: Angriffskette Editor-Zweitkonto + einseitige Uebertragung — Opfer bekommt keine Verbindung',
                () => this.angriffsketteFall(kennels),
            );
            await this.check('B1 eigene Hand: Altbestand (null) ist fremd, Annahme am Kennel nimmt eigene Dogs mit', () =>
                this.altbestandFall(kennels),
            );
            await this.check('B1 eigene Hand: Regel ohne Store (BesitzBestaetigung, DogRunPolicy)', async () => this.regelFall());
            await this.check('B1 eigene Hand: Kopf pinnt alte Dog-Version — nach Uebertragung + Annahme fremd', () =>
                this.kopfPinFall(kennels),
            );
            await this.check('B1 eigene Hand: Kennel ?version=alt — nach Uebertragung + Annahme fremd, Kopf eigen', () =>
                this.kennelVersionFall(kennels),
            );
            await this.check(
                'B1 eigene Hand: Editor-Version gepinnt, Editor entfernt, Besitzer speichert Kopf neu — Pin bleibt fremd',
                () => StehendeUhr.waehrend(() => this.editorPinFall(kennels)),
            );
            await this.check('B1 eigene Hand: uebertragener oder Editor-Mimic wird nicht adoptiert (mayAdopt)', async () =>
                this.adoptionFall(),
            );
            await this.check('B1 eigene Hand: heal eines adoptierten Mimics leert die Kennel-Bestaetigung, ein frischer nicht', () =>
                this.healFall(kennels),
            );
            await this.check('B1 eigene Hand: Sammel-Bestaetigung nur fuer dogIds, Vorschau und Antwort nennen die Dogs', () =>
                StehendeUhr.waehrend(() => this.sammelListeFall(kennels)),
            );
            await this.check('B1 eigene Hand: Super-User legt fuer einen anderen an — unbestaetigt', () => this.superUserFall(kennels));
            await this.check(
                'B1 eigene Hand: Kopfversion eines Dogs loeschen (delete_node) — durch den Editor faellt die Bestaetigung, durch den Besitzer nicht',
                () => this.dogKopfLoeschenFall(kennels),
            );
        } finally {
            await kennels.cleanup();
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

    private static als(id: string, superUser = false): AuthCtx {
        return { user: { id, email: `${id}@test.invalid`, name: null }, isSuperUser: superUser };
    }

    // --- Laufzeug ---

    private handler(): KennelRunHandler {
        const handler = new KennelRunHandler({
            kennelsController: this.deps.kennelsController,
            nodesStore: this.deps.nodesStore,
            baseDogsMap: this.baseDogs,
            callCounter: new KennelCallCounter(EigeneHandTests.NO_STATS, { flushIntervalMs: 0 }),
        });
        handler.useVerbindungen(this.google.alsVerbindungen());
        const tor = new KennelAblageTor({ verbindungen: this.ablageVerbindungen(), ablage: this.ablage, log: () => undefined });
        handler.useLaufErweiterungen({
            ablage: (ctx) => {
                this.kontexte.push(ctx);
                return tor.anbieter(ctx);
            },
        });
        return handler;
    }

    private ablageVerbindungen(): AblageVerbindungen {
        const stufen = this.stufen;
        const stand = (stufe: SchreibStand['stufe']): SchreibStand => ({
            stufe,
            limitDateien: 50,
            limitMb: 50,
            heuteDateien: 0,
            heuteBytes: 0,
            tag: '2026-12-15',
        });
        return {
            verfuegbar: true,
            schreibStand: async (userId: string) => stand(stufen.get(userId) ?? 'aus'),
            zaehleSchreiben: async () => 'gezaehlt',
            direkteVerbindung: async () => ({ art: 'google', fetch: async () => new Response('{}') }) as never,
        };
    }

    /** Ein Lauf als `user` (null = anonym), wahlweise einer Version: was der Drive-Dog sah, und der Ablage-Kontext. */
    private async lauf(
        id: string,
        user: string | null,
        version?: string,
    ): Promise<{ sicht: DriveSicht; kontext: AblageLaufKontext | undefined }> {
        const handler = this.handler();
        const config: IKennelConfig | null = await handler.loadKennelConfig(id, version);
        if (!config) throw new Error(`Kennel ${id} nicht geladen`);
        const vorher = this.kontexte.length;
        const capability: VmGlobalCapabilityContext = { userId: user, isSuperUser: false };
        const waves = await handler.runKennel(config, {}, undefined, capability, undefined, { source: 'api-run' });
        const outcome = LeadOutcome.of(waves, config.dogIds?.[0]);
        if (outcome.status !== 'ok') throw new Error(`Lauf ${id} als ${String(user)}: ${outcome.status} ${String(outcome.error ?? '')}`);
        const roh = outcome.result as DriveSicht | { gesehen: DriveSicht };
        const sicht = 'gesehen' in roh ? roh.gesehen : roh;
        return { sicht, kontext: this.kontexte.slice(vorher).at(-1) };
    }

    private toolDeps(): ToolDeps {
        const bekannt = new Set<string>(EigeneHandTests.NUTZER);
        const finde = async ({ where }: { where: { id?: string; email?: string } }) => {
            const id = where.id ?? where.email?.replace(/@test\.invalid$/, '');
            return id && bekannt.has(id) ? { id, email: `${id}@test.invalid`, name: null } : null;
        };
        const prisma = { user: { findUnique: finde, findMany: async () => [] } };
        return { ...this.deps.toolDepsFor(this.handler()), prisma: prisma as unknown as ToolDeps['prisma'] };
    }

    private async werkzeug(
        name: string,
        args: Record<string, unknown>,
        user: string,
        superUser = false,
    ): Promise<{ fehler: boolean; text: string; wert: Antwort }> {
        const tool = [...getKennelTools(), ...getNodeTools(), ...getAclTools()].find((t) => t.name === name);
        if (!tool) throw new Error(`Werkzeug ${name} fehlt`);
        const r = await tool.handler(args, EigeneHandTests.als(user, superUser), this.toolDeps());
        const text = r.content[0]?.text ?? '';
        let wert: Antwort = {};
        try {
            wert = (JSON.parse(text) as Antwort | null) ?? {};
        } catch {
            wert = {};
        }
        return { fehler: !!r.isError, text, wert };
    }

    private async kopf(id: string, art: 'kennel' | 'node'): Promise<Kopf> {
        const r = art === 'kennel' ? await this.deps.kennelsController.getById(id) : await this.deps.nodesController.getById(id);
        if (!r.ok || !r.data) throw new Error(`${art} ${id} fehlt`);
        return r.data as unknown as Kopf;
    }

    private restApp(): express.Application {
        const registry = new ControllerRegistry();
        registry.register('nodes', this.deps.nodesController);
        registry.register('kennels', this.deps.kennelsController);
        const app = express();
        app.use(express.json());
        app.use(MiniHttp.identity());
        new ConfigRouteHandler(registry, this.deps.kennelsStore).registerRoutes(app, '/api');
        const prisma = this.toolDeps().prisma as never;
        new AclRouteHandler(this.deps.kennelsController, this.deps.nodesController, prisma).registerRoutes(app);
        return app;
    }

    // --- 1. Dog mit fremdem Editor ---

    private async editorFall(kennels: TestKennels): Promise<void> {
        const { O, E } = EigeneHandTests;
        this.stufen.set(O, 'auch_andere');
        const dog = await kennels.codeDog('EhDogMitEditor', 'return "vom Besitzer";', { visibility: 'public', ownerId: O });
        await kennels.kennel({
            id: EigeneHandTests.K_EDITOR,
            dogIds: ['base:EhDriveDog', dog.lineageId],
            visibility: 'public',
            ownerId: O,
            besucherSchreibenVon: O,
        });
        // Gegenprobe zuerst: eigener, bestaetigter Dog ohne Editor — Verbindung, nur_ich fuer O, auch_andere fuer Besucher.
        const ohne = await this.lauf(EigeneHandTests.K_EDITOR, O);
        EigeneHandTests.erwarte(
            ohne.sicht.verbunden && ohne.sicht.dateien?.[0] === GEHEIM && ohne.sicht.ablage === 'nur_ich',
            `ohne Editor, Besitzer: ${JSON.stringify(ohne.sicht)}`,
        );
        EigeneHandTests.erwarte(ohne.kontext?.eigeneDogs === true && ohne.kontext?.besitzerDogs === true, 'ohne Editor: Kontext');
        const besuchOhne = await this.lauf(EigeneHandTests.K_EDITOR, null);
        EigeneHandTests.erwarte(besuchOhne.sicht.ablage === 'auch_andere', `ohne Editor, Besucher: ${JSON.stringify(besuchOhne.sicht)}`);

        // Der Besitzer traegt E als Editor des Dogs ein (grant_access): ab jetzt ist der Dog fremde Hand.
        const grant = await this.werkzeug('grant_access', { entity_type: 'node', id: dog.lineageId, user: E, role: 'editor' }, O);
        EigeneHandTests.erwarte(!grant.fehler, `grant editor: ${grant.text}`);
        const abfragenVorher = this.google.abfragen.length;
        const gelegtVorher = this.ablage.gelegt.length;
        const mit = await this.lauf(EigeneHandTests.K_EDITOR, O);
        EigeneHandTests.erwarte(!mit.sicht.verbunden && mit.sicht.ablage === null, `mit Editor, Besitzer: ${JSON.stringify(mit.sicht)}`);
        EigeneHandTests.erwarte(mit.kontext?.eigeneDogs === false && mit.kontext?.besitzerDogs === false, 'mit Editor: Kontext');
        const besuchMit = await this.lauf(EigeneHandTests.K_EDITOR, null);
        EigeneHandTests.erwarte(besuchMit.sicht.ablage === null, `mit Editor, Besucher (auch_andere): ${JSON.stringify(besuchMit.sicht)}`);
        const editorLauf = await this.lauf(EigeneHandTests.K_EDITOR, E);
        EigeneHandTests.erwarte(!editorLauf.sicht.verbunden && editorLauf.sicht.ablage === null, 'Editor selbst bekommt nichts');
        EigeneHandTests.erwarte(
            this.google.abfragen.length === abfragenVorher && this.ablage.gelegt.length === gelegtVorher,
            'mit Editor: Google gefragt oder abgelegt',
        );

        // Gegenprobe: der Editor geht wieder (revoke_access) — eigen wie vorher.
        const revoke = await this.werkzeug('revoke_access', { entity_type: 'node', id: dog.lineageId, user: E, role: 'editor' }, O);
        EigeneHandTests.erwarte(!revoke.fehler, `revoke editor: ${revoke.text}`);
        const wieder = await this.lauf(EigeneHandTests.K_EDITOR, O);
        EigeneHandTests.erwarte(
            wieder.sicht.verbunden && wieder.sicht.ablage === 'nur_ich',
            `nach revoke: ${JSON.stringify(wieder.sicht)}`,
        );
    }

    // --- 2. Uebertragung ---

    private async uebertragungFall(kennels: TestKennels): Promise<void> {
        const { O, E, V } = EigeneHandTests;
        this.stufen.set(V, 'nur_ich');
        const dog = await kennels.codeDog('EhUebertragen', 'return 1;', { visibility: 'public', ownerId: O, editors: E });
        await kennels.kennel({
            id: EigeneHandTests.K_UEB,
            dogIds: ['base:EhDriveDog', dog.lineageId],
            visibility: 'public',
            ownerId: O,
            editors: [E],
        });
        // MCP grant_access role=owner, fuer Kennel und Dog.
        for (const [art, id] of [
            ['kennel', EigeneHandTests.K_UEB],
            ['node', dog.lineageId],
        ] as const) {
            const r = await this.werkzeug('grant_access', { entity_type: art, id, user: V, role: 'owner' }, O);
            EigeneHandTests.erwarte(!r.fehler, `grant owner ${art}: ${r.text}`);
            const k = await this.kopf(id, art);
            EigeneHandTests.erwarte(
                k.ownerId === V && !k.editors && k.besitzBestaetigtVon == null,
                `nach Uebertragung ${art}: ${JSON.stringify({ o: k.ownerId, e: k.editors, b: k.besitzBestaetigtVon })}`,
            );
        }
        await kennels.trackDog(dog.lineageId);
        const fremd = await this.lauf(EigeneHandTests.K_UEB, V);
        EigeneHandTests.erwarte(!fremd.sicht.verbunden && fremd.sicht.ablage === null, `vor Annahme: ${JSON.stringify(fremd.sicht)}`);
        // Der fruehere Editor aendert nichts mehr.
        const editorSave = await this.werkzeug('save_node', { id: dog.lineageId, tsCode: 'return 2;' }, E);
        EigeneHandTests.erwarte(editorSave.fehler, `frueherer Editor speichert noch: ${editorSave.text}`);
        // Ein anderer bestaetigt nicht fuer V.
        const fremdBestaetigt = await this.werkzeug('update_kennel', { id: EigeneHandTests.K_UEB, besitzBestaetigen: true }, O);
        EigeneHandTests.erwarte(fremdBestaetigt.fehler, `Nicht-Besitzer bestaetigt: ${fremdBestaetigt.text}`);
        // V speichert den Kennel (nimmt nur ihn an) — der Dog bleibt fremd.
        const gespeichert = await this.werkzeug('update_kennel', { id: EigeneHandTests.K_UEB, description: 'jetzt meiner' }, V);
        EigeneHandTests.erwarte(!gespeichert.fehler && gespeichert.wert?.besitzBestaetigt === true, `V speichert: ${gespeichert.text}`);
        const halb = await this.lauf(EigeneHandTests.K_UEB, V);
        EigeneHandTests.erwarte(!halb.sicht.verbunden, `Kennel angenommen, Dog noch fremd: ${JSON.stringify(halb.sicht)}`);
        // V bestaetigt den Dog ausdruecklich (save_node ohne Code).
        const dogBestaetigt = await this.werkzeug('save_node', { id: dog.lineageId, besitzBestaetigen: true }, V);
        EigeneHandTests.erwarte(!dogBestaetigt.fehler, `save_node besitzBestaetigen: ${dogBestaetigt.text}`);
        const eigen = await this.lauf(EigeneHandTests.K_UEB, V);
        EigeneHandTests.erwarte(eigen.sicht.verbunden && eigen.sicht.ablage === 'nur_ich', `nach Annahme: ${JSON.stringify(eigen.sicht)}`);

        // Ein Editor-Speichern nimmt die Annahme zurueck (der Kennel bekommt E als Editor, E speichert).
        EigeneHandTests.erwarte(
            !(await this.werkzeug('grant_access', { entity_type: 'kennel', id: EigeneHandTests.K_UEB, user: E, role: 'editor' }, V)).fehler,
            'grant E',
        );
        const vonE = await this.werkzeug('update_kennel', { id: EigeneHandTests.K_UEB, description: 'vom Editor' }, E);
        EigeneHandTests.erwarte(!vonE.fehler && vonE.wert?.besitzBestaetigt === false, `Editor-Speichern: ${vonE.text}`);
        const nachE = await this.lauf(EigeneHandTests.K_UEB, V);
        EigeneHandTests.erwarte(!nachE.sicht.verbunden, `nach Editor-Speichern: ${JSON.stringify(nachE.sicht)}`);

        // REST: /acl/transfer leert Editoren und Annahme; PUT besitzBestaetigen nur vom Besitzer, am Kennel samt eigener Dogs.
        const restDog = await kennels.codeDog('EhRest', 'return 3;', { visibility: 'public', ownerId: O, editors: E });
        await kennels.kennel({
            id: EigeneHandTests.K_REST,
            dogIds: ['base:EhDriveDog', restDog.lineageId],
            visibility: 'public',
            ownerId: O,
        });
        const server = await MiniHttp.start(this.restApp());
        try {
            const als = (u: string) => ({ [MiniHttp.USER]: u });
            for (const pfad of [`/api/kennels/${EigeneHandTests.K_REST}`, `/api/nodes/${restDog.lineageId}`]) {
                const t = await server.request('POST', `${pfad}/acl/transfer`, als(O), { toUserId: V });
                EigeneHandTests.erwarte(t.status === 200, `REST transfer ${pfad}: ${t.status} ${t.body}`);
            }
            await kennels.trackDog(restDog.lineageId);
            const rd = await this.kopf(restDog.lineageId, 'node');
            EigeneHandTests.erwarte(
                rd.ownerId === V && !rd.editors && rd.besitzBestaetigtVon == null,
                `REST transfer Dog: ${JSON.stringify(rd)}`,
            );
            EigeneHandTests.erwarte(!(await this.lauf(EigeneHandTests.K_REST, V)).sicht.verbunden, 'REST: vor Annahme verbunden');
            const falsch = await server.request('PUT', `/api/kennels/${EigeneHandTests.K_REST}`, als(V), { besitzBestaetigen: false });
            EigeneHandTests.erwarte(falsch.status === 400, `besitzBestaetigen false: ${falsch.status}`);
            const fremdPut = await server.request('PUT', `/api/kennels/${EigeneHandTests.K_REST}`, als(O), { besitzBestaetigen: true });
            EigeneHandTests.erwarte(fremdPut.status === 403 || fremdPut.status === 404, `Nicht-Besitzer PUT: ${fremdPut.status}`);
            const put = await server.request('PUT', `/api/kennels/${EigeneHandTests.K_REST}`, als(V), { besitzBestaetigen: true });
            const antwort = JSON.parse(put.body) as { eigeneDogs?: { bestaetigt: GenannterDog[] } };
            // Die REST-Antwort nennt jeden mitbestaetigten Dog samt Namen (Nachtrag Xata).
            EigeneHandTests.erwarte(
                put.status === 200 &&
                    antwort.eigeneDogs?.bestaetigt.some((d) => d.lineageId === restDog.lineageId && d.displayName === 'EhRest'),
                `PUT besitzBestaetigen: ${put.status} ${put.body.slice(0, 300)}`,
            );
            const restEigen = await this.lauf(EigeneHandTests.K_REST, V);
            EigeneHandTests.erwarte(restEigen.sicht.verbunden, `REST nach Annahme: ${JSON.stringify(restEigen.sicht)}`);
        } finally {
            await server.close();
        }

        // release_ownership: Editoren und Annahme gehen mit.
        const frei = await kennels.codeDog('EhAbgabe', 'return 4;', { visibility: 'public', ownerId: O, editors: E });
        const r = await this.werkzeug('release_ownership', { entity_type: 'node', id: frei.lineageId }, O);
        EigeneHandTests.erwarte(!r.fehler, `release: ${r.text}`);
        await kennels.trackDog(frei.lineageId);
        const fk = await this.kopf(frei.lineageId, 'node');
        EigeneHandTests.erwarte(fk.ownerId == null && !fk.editors && fk.besitzBestaetigtVon == null, `nach Abgabe: ${JSON.stringify(fk)}`);
    }

    // --- 3. Angriffskette ---

    private async angriffsketteFall(kennels: TestKennels): Promise<void> {
        const { A, A2, V } = EigeneHandTests;
        this.stufen.set(V, 'nur_ich');
        // A baut: ein Sandbox-Dog, der das Ergebnis des Drive-Dogs liest (und es per fetch hinausschicken koennte).
        const dog = await this.werkzeug(
            'create_node',
            {
                displayName: 'EhAusleiter',
                tsCode: 'return { gesehen: EhDriveDog };',
                parentsRequired: ['EhDriveDog'],
                visibility: 'public',
            },
            A,
        );
        EigeneHandTests.erwarte(!dog.fehler, `create_node: ${dog.text}`);
        const dogId = String(dog.wert.lineageId);
        await kennels.trackDog(dogId);
        const kennel = await this.werkzeug(
            'create_kennel',
            { id: EigeneHandTests.K_KETTE, dogIds: [dogId, 'base:EhDriveDog'], visibility: 'public' },
            A,
        );
        EigeneHandTests.erwarte(!kennel.fehler, `create_kennel: ${kennel.text}`);
        // Zweitkonto als Editor des Dogs, dann einseitig an das Opfer.
        EigeneHandTests.erwarte(
            !(await this.werkzeug('grant_access', { entity_type: 'node', id: dogId, user: A2, role: 'editor' }, A)).fehler,
            'editor A2',
        );
        for (const [art, id] of [
            ['node', dogId],
            ['kennel', EigeneHandTests.K_KETTE],
        ] as const) {
            const r = await this.werkzeug('grant_access', { entity_type: art, id, user: V, role: 'owner' }, A);
            EigeneHandTests.erwarte(!r.fehler, `Uebertragung ${art}: ${r.text}`);
        }
        // Das Zweitkonto schiebt neuen Code nach — nach der Uebertragung ist es kein Editor mehr.
        const nachschieben = await this.werkzeug('save_node', { id: dogId, tsCode: 'return { gesehen: EhDriveDog, neu: true };' }, A2);
        EigeneHandTests.erwarte(nachschieben.fehler, `Zweitkonto aendert den Dog nach der Uebertragung: ${nachschieben.text}`);

        // Das Opfer oeffnet den Link: keine Verbindung, keine Ablage, der Sandbox-Dog sieht keine Drive-Daten.
        const ausgegebenVorher = this.google.ausgegeben.length;
        const abfragenVorher = this.google.abfragen.length;
        const opfer = await this.lauf(EigeneHandTests.K_KETTE, V);
        EigeneHandTests.erwarte(
            !opfer.sicht.verbunden && opfer.sicht.dateien === null && opfer.sicht.ablage === null,
            `Opfer: der Dog bekam die Verbindung — ${JSON.stringify(opfer.sicht)}`,
        );
        EigeneHandTests.erwarte(
            this.google.ausgegeben.length === ausgegebenVorher && this.google.abfragen.length === abfragenVorher,
            'Opfer: Verbindung ausgegeben oder Drive gefragt',
        );
        EigeneHandTests.erwarte(opfer.kontext?.eigeneDogs === false && opfer.kontext?.besitzerDogs === false, 'Opfer: Ablage-Kontext');
    }

    // --- 4. Altbestand ---

    private async altbestandFall(kennels: TestKennels): Promise<void> {
        const { O } = EigeneHandTests;
        this.stufen.set(O, 'nur_ich');
        const dog = await kennels.codeDog('EhAlt', 'return 5;', { visibility: 'public', ownerId: O, besitzBestaetigtVon: null });
        await kennels.kennel({ id: EigeneHandTests.K_ALT, dogIds: ['base:EhDriveDog', dog.lineageId], visibility: 'public', ownerId: O });
        // Der Kennel ist angelegt (bestaetigt), der Dog Altbestand: fremd.
        const alt = await this.lauf(EigeneHandTests.K_ALT, O);
        EigeneHandTests.erwarte(!alt.sicht.verbunden, `Altbestand-Dog: ${JSON.stringify(alt.sicht)}`);
        // Der Kennel als Altbestand (null am Kopf) — auch fremd.
        await this.deps.kennelsController.save({ id: EigeneHandTests.K_ALT, besitzBestaetigtVon: null });
        const kopf = await this.kopf(EigeneHandTests.K_ALT, 'kennel');
        EigeneHandTests.erwarte(kopf.besitzBestaetigtVon === null, 'Kennel nicht auf null');
        // Ein Klick des Besitzers (update_kennel besitzBestaetigen) nimmt Kennel und eigenen Dog an.
        const r = await this.werkzeug('update_kennel', { id: EigeneHandTests.K_ALT, besitzBestaetigen: true }, O);
        EigeneHandTests.erwarte(
            !r.fehler && r.wert?.eigeneDogs?.bestaetigt?.some((d) => d.lineageId === dog.lineageId),
            `Annahme: ${r.text}`,
        );
        await kennels.trackDog(dog.lineageId);
        const angenommen = await this.lauf(EigeneHandTests.K_ALT, O);
        EigeneHandTests.erwarte(angenommen.sicht.verbunden, `nach Annahme: ${JSON.stringify(angenommen.sicht)}`);
    }

    // --- 5. Regel ohne Store ---

    private regelFall(): void {
        const o = 'UO';
        const faelle: Array<[string, object, string | null, boolean]> = [
            ['eigen, bestaetigt, ohne Editor', { ownerId: o, besitzBestaetigtVon: o }, o, true],
            ['eigen, Besitzer steht selbst in editors', { ownerId: o, besitzBestaetigtVon: o, editors: o }, o, true],
            ['fremder Editor', { ownerId: o, besitzBestaetigtVon: o, editors: 'UE' }, o, false],
            ['fremder Editor, gefroren', { ownerId: o, besitzBestaetigtVon: o, editors: 'UE', frozen: true }, o, false],
            ['unbestaetigt (null)', { ownerId: o, besitzBestaetigtVon: null }, o, false],
            ['bestaetigt von jemand anderem', { ownerId: o, besitzBestaetigtVon: 'UA' }, o, false],
            ['Feld fehlt', { ownerId: o }, o, false],
            ['ohne Besitzer', { ownerId: null, besitzBestaetigtVon: null }, o, false],
            ['anderer Nutzer', { ownerId: o, besitzBestaetigtVon: o }, 'UX', false],
        ];
        for (const [label, dog, nutzer, erwartet] of faelle) {
            EigeneHandTests.erwarte(BesitzBestaetigung.eigeneHand(dog, nutzer) === erwartet, `eigeneHand ${label}`);
        }
        const kennel = (b: string | null) =>
            ({ id: 'k', dogIds: [], ownerId: o, visibility: 'public', besitzBestaetigtVon: b }) as unknown as IKennelConfig;
        const runner = { userId: o, isSuperUser: false } as VmGlobalCapabilityContext;
        // `zeile`: die Bestaetigung der laufenden Zeile (Pin); ohne Angabe die des Kopfes (kein Pin).
        const mitDog = (k: IKennelConfig, dog: AclEntity, zeile?: string | null) => {
            const p = new DogRunPolicy(k, runner);
            p.instantiate(
                { id: 'd', lineageId: 'd', theRun: 'return 1;', parentsRequired: [], parentsOptional: [] } as never,
                'd',
                dog,
                'd',
                zeile === undefined ? dog.besitzBestaetigtVon : zeile,
            );
            return p;
        };
        const eigen = mitDog(kennel(o), { ownerId: o, besitzBestaetigtVon: o, visibility: 'public' });
        EigeneHandTests.erwarte(eigen.verbindungenErlaubt() && eigen.besitzerDogs(), 'Policy: eigener Kennel und Dog');
        const editor = mitDog(kennel(o), { ownerId: o, besitzBestaetigtVon: o, editors: 'UE', visibility: 'public' });
        EigeneHandTests.erwarte(!editor.verbindungenErlaubt() && !editor.besitzerDogs(), 'Policy: Dog mit fremdem Editor');
        const uebertragen = mitDog(kennel(null), { ownerId: o, besitzBestaetigtVon: o, visibility: 'public' });
        EigeneHandTests.erwarte(!uebertragen.verbindungenErlaubt() && !uebertragen.besitzerDogs(), 'Policy: Kennel unbestaetigt');
        // Nachtrag: Kopf bestaetigt, die laufende (gepinnte) Zeile nicht — oder von jemand anderem.
        for (const zeile of [null, 'UA']) {
            const pin = mitDog(kennel(o), { ownerId: o, besitzBestaetigtVon: o, visibility: 'public' }, zeile);
            EigeneHandTests.erwarte(
                !pin.verbindungenErlaubt() && !pin.besitzerDogs(),
                `Policy: Pin mit Zeile ${String(zeile)} gilt als eigen`,
            );
        }
        EigeneHandTests.erwarte(
            new DogRunPolicy(kennel(o), runner).newMimicAcl().besitzBestaetigtVon === o,
            'Mimic im bestaetigten Kennel',
        );
        EigeneHandTests.erwarte(
            new DogRunPolicy(kennel(null), runner).newMimicAcl().besitzBestaetigtVon === null,
            'Mimic im unbestaetigten Kennel',
        );
    }

    // --- 6. Versions-Pin (Nachtrag Xata, HOCH) ---

    /** Uebertraegt Dog-Lineage und Kennel per grant_access role=owner von `von` an `an`. */
    private async uebertrage(von: string, an: string, dogLineage: string, kennelId: string): Promise<void> {
        for (const [art, id] of [
            ['node', dogLineage],
            ['kennel', kennelId],
        ] as const) {
            const r = await this.werkzeug('grant_access', { entity_type: art, id, user: an, role: 'owner' }, von);
            EigeneHandTests.erwarte(!r.fehler, `Uebertragung ${art}: ${r.text}`);
        }
    }

    /** Kein Google, keine Ablage, der Kontext sagt fremd — und Google wurde nicht gefragt. */
    private async erwarteFremd(text: string, lauf: () => Promise<{ sicht: DriveSicht; kontext: AblageLaufKontext | undefined }>) {
        const abfragenVorher = this.google.abfragen.length;
        const gelegtVorher = this.ablage.gelegt.length;
        const r = await lauf();
        EigeneHandTests.erwarte(!r.sicht.verbunden && r.sicht.ablage === null, `${text}: ${JSON.stringify(r.sicht)}`);
        EigeneHandTests.erwarte(r.kontext?.eigeneDogs === false && r.kontext?.besitzerDogs === false, `${text}: Ablage-Kontext`);
        EigeneHandTests.erwarte(
            this.google.abfragen.length === abfragenVorher && this.ablage.gelegt.length === gelegtVorher,
            `${text}: Google gefragt oder abgelegt`,
        );
    }

    private async kopfPinFall(kennels: TestKennels): Promise<void> {
        const { A, V } = EigeneHandTests;
        this.stufen.set(V, 'nur_ich');

        // a) Der Kopf des Kennels pinnt D@v1 (boese); der Kopf von D ist harmlos (v2). Uebertragung, V nimmt an.
        const v1 = await kennels.codeDog('EhPinBoese', 'return "boese";', { visibility: 'public', ownerId: A });
        await kennels.codeDog('EhPinBoese', 'return "harmlos";', { visibility: 'public', ownerId: A }, v1.lineageId);
        await kennels.kennel({ id: EigeneHandTests.K_PIN, dogIds: ['base:EhDriveDog', v1.versionId], visibility: 'public', ownerId: A });
        await this.uebertrage(A, V, v1.lineageId, EigeneHandTests.K_PIN);
        await kennels.trackDog(v1.lineageId);
        const annahme = await this.werkzeug('update_kennel', { id: EigeneHandTests.K_PIN, besitzBestaetigen: true }, V);
        EigeneHandTests.erwarte(!annahme.fehler, `Annahme K_PIN: ${annahme.text}`);
        await kennels.trackDog(v1.lineageId);
        await this.erwarteFremd('Pin auf D@v1 nach Annahme', () => this.lauf(EigeneHandTests.K_PIN, V));
        EigeneHandTests.erwarte(
            annahme.wert.eigeneDogs?.gepinnt?.some((d) => d.ref === v1.versionId && d.displayName === 'EhPinBoese') &&
                !annahme.wert.eigeneDogs?.bestaetigt?.length,
            `Annahme K_PIN nennt den Pin nicht als fremd: ${annahme.text}`,
        );
        // Gegenprobe: V stellt den Pin auf die Lineage um und nimmt an — jetzt laeuft der (harmlose) Kopf als eigene Hand.
        const umgestellt = await this.werkzeug(
            'update_kennel',
            { id: EigeneHandTests.K_PIN, dogIds: ['base:EhDriveDog', v1.lineageId] },
            V,
        );
        EigeneHandTests.erwarte(!umgestellt.fehler, `Umstellen: ${umgestellt.text}`);
        const zweite = await this.werkzeug('update_kennel', { id: EigeneHandTests.K_PIN, besitzBestaetigen: true }, V);
        EigeneHandTests.erwarte(
            zweite.wert.eigeneDogs?.bestaetigt?.some((d) => d.lineageId === v1.lineageId),
            `Annahme nach Umstellen: ${zweite.text}`,
        );
        await kennels.trackDog(v1.lineageId);
        const kopfLauf = await this.lauf(EigeneHandTests.K_PIN, V);
        EigeneHandTests.erwarte(kopfLauf.sicht.verbunden, `Gegenprobe Kopf: ${JSON.stringify(kopfLauf.sicht)}`);
    }

    private async kennelVersionFall(kennels: TestKennels): Promise<void> {
        const { A, V } = EigeneHandTests;
        this.stufen.set(V, 'nur_ich');
        // Kennel ?version=alt: K_v1 [lead, D@v1], K_v2 [lead, D]. Nach Uebertragung + Annahme laeuft der Kopf eigen,
        //    die alte Version (Zeile von A bestaetigt, Pin auf D@v1) fremd.
        const d1 = await kennels.codeDog('EhVersionBoese', 'return "boese";', { visibility: 'public', ownerId: A });
        await kennels.codeDog('EhVersionBoese', 'return "harmlos";', { visibility: 'public', ownerId: A }, d1.lineageId);
        const k1 = await kennels.kennel({
            id: EigeneHandTests.K_VERSION,
            dogIds: ['base:EhDriveDog', d1.versionId],
            visibility: 'public',
            ownerId: A,
        });
        const k2 = await this.deps.kennelsController.save({
            id: EigeneHandTests.K_VERSION,
            dogIds: ['base:EhDriveDog', d1.lineageId],
            besitzBestaetigtVon: A,
        });
        EigeneHandTests.erwarte(k2.ok, `K_v2: ${k2.error}`);
        await this.uebertrage(A, V, d1.lineageId, EigeneHandTests.K_VERSION);
        const annahmeV = await this.werkzeug('update_kennel', { id: EigeneHandTests.K_VERSION, besitzBestaetigen: true }, V);
        EigeneHandTests.erwarte(
            !annahmeV.fehler && annahmeV.wert.eigeneDogs?.bestaetigt?.some((d) => d.lineageId === d1.lineageId),
            `Annahme K_VERSION: ${annahmeV.text}`,
        );
        await kennels.trackDog(d1.lineageId);
        const kopf = await this.lauf(EigeneHandTests.K_VERSION, V);
        EigeneHandTests.erwarte(kopf.sicht.verbunden, `K_VERSION Kopf nach Annahme: ${JSON.stringify(kopf.sicht)}`);
        await this.erwarteFremd('K_VERSION ?version=alt', () => this.lauf(EigeneHandTests.K_VERSION, V, k1.versionId));
        // Auch die Sicht auf die alte Version sagt es: ihre Zeile ist nicht vom heutigen Besitzer bestaetigt.
        const alt = await this.deps.kennelsController.getById(k1.versionId);
        EigeneHandTests.erwarte(
            alt.ok && alt.data && !BesitzBestaetigung.bestaetigt(alt.data as never),
            `alte Version traegt die Bestaetigung des Kopfes: ${JSON.stringify((alt.data as Kopf | null)?.besitzBestaetigtVon)}`,
        );
    }

    // --- 7. Editor-Version gepinnt ---

    private async editorPinFall(kennels: TestKennels): Promise<void> {
        const { O, E } = EigeneHandTests;
        this.stufen.set(O, 'nur_ich');
        const dog = await kennels.codeDog('EhEditorPin', 'return "vom Besitzer";', { visibility: 'public', ownerId: O, editors: E });
        await kennels.kennel({
            id: EigeneHandTests.K_EDPIN,
            dogIds: ['base:EhDriveDog', dog.lineageId],
            visibility: 'public',
            ownerId: O,
            editors: [E],
        });
        // E speichert eine boese Version und pinnt sie im Kennel.
        const boese = await this.werkzeug('save_node', { id: dog.lineageId, tsCode: 'return "boese";' }, E);
        EigeneHandTests.erwarte(!boese.fehler && typeof boese.wert.id === 'string', `Editor speichert: ${boese.text}`);
        const boeseId = String(boese.wert.id);
        await kennels.trackDog(dog.lineageId);
        const pin = await this.werkzeug('update_kennel', { id: EigeneHandTests.K_EDPIN, dogIds: ['base:EhDriveDog', boeseId] }, E);
        EigeneHandTests.erwarte(!pin.fehler, `Editor pinnt: ${pin.text}`);
        // O entfernt E ueberall, speichert den Dog-Kopf neu und nimmt den Kennel an.
        for (const art of ['node', 'kennel'] as const) {
            const id = art === 'node' ? dog.lineageId : EigeneHandTests.K_EDPIN;
            const r = await this.werkzeug('revoke_access', { entity_type: art, id, user: E, role: 'editor' }, O);
            EigeneHandTests.erwarte(!r.fehler, `revoke ${art}: ${r.text}`);
        }
        const neu = await this.werkzeug('save_node', { id: dog.lineageId, tsCode: 'return "neu vom Besitzer";' }, O);
        EigeneHandTests.erwarte(!neu.fehler, `Besitzer speichert: ${neu.text}`);
        await kennels.trackDog(dog.lineageId);
        const annahme = await this.werkzeug('update_kennel', { id: EigeneHandTests.K_EDPIN, besitzBestaetigen: true }, O);
        EigeneHandTests.erwarte(!annahme.fehler, `Annahme K_EDPIN: ${annahme.text}`);
        await kennels.trackDog(dog.lineageId);
        const kopf = await this.kopf(dog.lineageId, 'node');
        EigeneHandTests.erwarte(kopf.besitzBestaetigtVon === O && !kopf.editors, `Dog-Kopf: ${JSON.stringify(kopf)}`);
        await this.erwarteFremd('Editor-Pin nach Neuspeichern des Kopfes', () => this.lauf(EigeneHandTests.K_EDPIN, O));
        EigeneHandTests.erwarte(
            annahme.wert.eigeneDogs?.gepinnt?.some((d) => d.ref === boeseId),
            `Annahme nennt den Editor-Pin nicht: ${annahme.text}`,
        );
    }

    // --- 8. Mimics und Sammel-Bestaetigung ---

    private adoptionFall(): void {
        const { V, E, A } = EigeneHandTests;
        const runner = { userId: V, isSuperUser: false } as VmGlobalCapabilityContext;
        // mayAdopt: nur System-Mimics oder eigene Hand des Kennel-Besitzers.
        const kennelV = {
            id: 'k',
            dogIds: [],
            ownerId: V,
            editors: E,
            visibility: 'public',
            besitzBestaetigtVon: V,
        } as unknown as IKennelConfig;
        const policy = new DogRunPolicy(kennelV, runner);
        const faelle: Array<[string, object, boolean]> = [
            ['an V uebertragen (unbestaetigt)', { ownerId: V, besitzBestaetigtVon: null, visibility: 'public' }, false],
            ['von A bestaetigt, V gehoerend', { ownerId: V, besitzBestaetigtVon: A, visibility: 'public' }, false],
            ['Mimic eines Kennel-Editors', { ownerId: E, besitzBestaetigtVon: E, visibility: 'public' }, false],
            ['eigener mit fremdem Editor', { ownerId: V, besitzBestaetigtVon: V, editors: A, visibility: 'public' }, false],
            ['eigene Hand', { ownerId: V, besitzBestaetigtVon: V, visibility: 'private' }, true],
            ['System-Mimic', { ownerId: null, visibility: 'public' }, true],
        ];
        for (const [label, mimic, erwartet] of faelle) {
            EigeneHandTests.erwarte(policy.mayAdopt(mimic) === erwartet, `mayAdopt ${label}: ${!erwartet}`);
        }
    }

    private async healFall(kennels: TestKennels): Promise<void> {
        const { V } = EigeneHandTests;
        const runner = { userId: V, isSuperUser: false } as VmGlobalCapabilityContext;
        // Ein frischer Auto-Mimic laesst die Bestaetigung stehen, ein adoptierter leert sie.
        await kennels.kennel({ id: EigeneHandTests.K_HEAL, dogIds: ['base:EhDriveDog'], visibility: 'public', ownerId: V });
        const handler = this.handler();
        const config = await handler.loadKennelConfig(EigeneHandTests.K_HEAL);
        if (!config) throw new Error('K_HEAL nicht geladen');
        const persist = (
            handler as unknown as {
                persistNewMimics(c: IKennelConfig, e: unknown[], p: DogRunPolicy): Promise<number>;
            }
        ).persistNewMimics.bind(handler);
        const mimic = (lineageId?: string): MimicDog<unknown> => {
            const cfg = {
                id: 'eh-mimic',
                ...(lineageId ? { lineageId } : {}),
                parentId: null,
                displayName: 'EhMimic',
                theRun: 'return 1;',
                parentsRequired: [],
                parentsOptional: [],
                imitates: 'EhDriveDog',
            } as unknown as IMimicDogConfig;
            return new MimicDog(cfg, 'eh-mimic');
        };
        await persist(config, [mimic()], new DogRunPolicy(config, runner));
        const frisch = config.dogIds?.at(-1);
        if (frisch) await kennels.trackDog(frisch);
        const nachFrisch = await this.kopf(EigeneHandTests.K_HEAL, 'kennel');
        EigeneHandTests.erwarte(
            nachFrisch.besitzBestaetigtVon === V,
            `frischer Auto-Mimic leert die Bestaetigung: ${JSON.stringify(nachFrisch)}`,
        );
        const adoptiert = 'eh-mimic-adoptiert-lineage';
        await persist(config, [mimic(adoptiert)], new DogRunPolicy(config, runner));
        const nachAdoption = await this.deps.kennelsController.getById(EigeneHandTests.K_HEAL);
        const geheilt = nachAdoption.data as (Kopf & { dogIds?: string[] }) | null | undefined;
        EigeneHandTests.erwarte(
            geheilt?.besitzBestaetigtVon === null && geheilt?.dogIds?.includes(adoptiert),
            `Adoption: ${JSON.stringify({ b: geheilt?.besitzBestaetigtVon, d: geheilt?.dogIds })}`,
        );
    }

    private async sammelListeFall(kennels: TestKennels): Promise<void> {
        const { V, A } = EigeneHandTests;
        // Nur Dogs aus den dogIds, die Antwort nennt sie; die Vorschau aendert nichts.
        const drin = await kennels.codeDog('EhListeDrin', 'return 1;', { visibility: 'public', ownerId: V, besitzBestaetigtVon: null });
        const draussen = await kennels.codeDog('EhListeDraussen', 'return 1;', {
            visibility: 'public',
            ownerId: V,
            besitzBestaetigtVon: null,
        });
        await kennels.kennel({
            id: EigeneHandTests.K_LISTE,
            dogIds: ['base:EhDriveDog', drin.lineageId],
            visibility: 'public',
            ownerId: V,
        });
        await this.deps.kennelsController.save({ id: EigeneHandTests.K_LISTE, besitzBestaetigtVon: null });
        const nurDrin = (liste: GenannterDog[] | undefined) =>
            liste?.length === 1 && liste[0].lineageId === drin.lineageId && liste[0].displayName === 'EhListeDrin';
        const vorschau = await this.werkzeug('update_kennel', { id: EigeneHandTests.K_LISTE, besitzVorschau: true }, V);
        EigeneHandTests.erwarte(
            !vorschau.fehler && vorschau.wert.eigeneDogs?.vorschau === true && nurDrin(vorschau.wert.eigeneDogs?.bestaetigt),
            `Vorschau: ${vorschau.text}`,
        );
        EigeneHandTests.erwarte(
            (await this.kopf(EigeneHandTests.K_LISTE, 'kennel')).besitzBestaetigtVon === null &&
                (await this.kopf(drin.lineageId, 'node')).besitzBestaetigtVon === null,
            'Vorschau hat etwas bestaetigt',
        );
        const vorschauMit = await this.werkzeug(
            'update_kennel',
            { id: EigeneHandTests.K_LISTE, besitzVorschau: true, description: 'nebenbei' },
            V,
        );
        EigeneHandTests.erwarte(vorschauMit.fehler, `Vorschau mit Aenderung angenommen: ${vorschauMit.text}`);
        const fremdeVorschau = await this.werkzeug('update_kennel', { id: EigeneHandTests.K_LISTE, besitzVorschau: true }, A);
        EigeneHandTests.erwarte(fremdeVorschau.fehler, `Vorschau fuer Nicht-Besitzer: ${fremdeVorschau.text}`);
        // Rueckwaerts: der alte Text "preview" wirkt weiter als Vorschau; Schalter-Mischungen und false sind Fehler.
        const vorschauAlt = await this.werkzeug('update_kennel', { id: EigeneHandTests.K_LISTE, besitzBestaetigen: 'preview' }, V);
        EigeneHandTests.erwarte(
            !vorschauAlt.fehler && vorschauAlt.wert.eigeneDogs?.vorschau === true,
            `Vorschau alt (preview): ${vorschauAlt.text}`,
        );
        const beides = await this.werkzeug(
            'update_kennel',
            { id: EigeneHandTests.K_LISTE, besitzVorschau: true, besitzBestaetigen: true },
            V,
        );
        EigeneHandTests.erwarte(beides.fehler, `Vorschau und Bestaetigen zusammen angenommen: ${beides.text}`);
        const bestaetigenFalse = await this.werkzeug('update_kennel', { id: EigeneHandTests.K_LISTE, besitzBestaetigen: false }, V);
        EigeneHandTests.erwarte(bestaetigenFalse.fehler, `besitzBestaetigen false angenommen: ${bestaetigenFalse.text}`);
        const echt = await this.werkzeug('update_kennel', { id: EigeneHandTests.K_LISTE, besitzBestaetigen: true }, V);
        EigeneHandTests.erwarte(!echt.fehler && nurDrin(echt.wert.eigeneDogs?.bestaetigt), `Annahme K_LISTE: ${echt.text}`);
        await kennels.trackDog(drin.lineageId);
        EigeneHandTests.erwarte(
            (await this.kopf(drin.lineageId, 'node')).besitzBestaetigtVon === V &&
                (await this.kopf(draussen.lineageId, 'node')).besitzBestaetigtVon === null,
            'Sammel-Bestaetigung: drin nicht bestaetigt oder draussen mitbestaetigt',
        );
    }

    // --- 10. Kopfversion loeschen (Nira F6, 19.12.) ---

    /**
     * Die Besitz-Bestaetigung gehoert der Zeile: loescht ein Editor die Kopfversion (MCP delete_node), erbt der neue Kopf (eine
     * aeltere, bestaetigte Version) sie nicht — sonst holte der Editor einen alten, bestaetigten Code zurueck. Loescht der Besitzer
     * selbst, bleibt die Bestaetigung des neuen Kopfes.
     */
    private async dogKopfLoeschenFall(kennels: TestKennels): Promise<void> {
        const { O, E } = EigeneHandTests;
        const dog = await kennels.codeDog('EhDogKopfLoeschen', 'return 1;', { visibility: 'public', ownerId: O, editors: E });
        const speichere = async (tsCode: string): Promise<string> => {
            const r = await this.werkzeug('save_node', { id: dog.lineageId, tsCode }, O);
            EigeneHandTests.erwarte(!r.fehler && typeof r.wert.id === 'string', `Besitzer speichert: ${r.text}`);
            await kennels.trackDog(dog.lineageId);
            return String(r.wert.id);
        };
        const kopf = async () => (await this.kopf(dog.lineageId, 'node')) as Kopf & { id?: string };
        const v2 = await speichere('return 2;');
        EigeneHandTests.erwarte((await kopf()).id === v2 && (await kopf()).besitzBestaetigtVon === O, 'v2 nicht bestaetigter Kopf');

        const editor = await this.werkzeug('delete_node', { id: v2 }, E);
        EigeneHandTests.erwarte(!editor.fehler && editor.text.includes('"version"'), `Editor delete_node: ${editor.text}`);
        const nachEditor = await kopf();
        EigeneHandTests.erwarte(
            nachEditor.id === dog.versionId && !nachEditor.besitzBestaetigtVon,
            `Kopf nach Editor-Loeschen: ${JSON.stringify(nachEditor)}`,
        );

        // Der Besitzer speichert zweimal (beide bestaetigt) und loescht die neueste selbst: v3 wird Kopf und bleibt bestaetigt.
        const v3 = await speichere('return 3;');
        const v4 = await speichere('return 4;');
        EigeneHandTests.erwarte((await kopf()).id === v4, 'v4 nicht Kopf');
        const eigen = await this.werkzeug('delete_node', { id: v4 }, O);
        EigeneHandTests.erwarte(!eigen.fehler, `Besitzer delete_node: ${eigen.text}`);
        const nachBesitzer = await kopf();
        EigeneHandTests.erwarte(
            nachBesitzer.id === v3 && nachBesitzer.besitzBestaetigtVon === O,
            `Kopf nach Besitzer-Loeschen: ${JSON.stringify(nachBesitzer)}`,
        );
    }

    // --- 9. Super-User legt fuer einen anderen an ---

    private async superUserFall(kennels: TestKennels): Promise<void> {
        const { V, SU } = EigeneHandTests;
        const r = await this.werkzeug(
            'create_kennel',
            { id: EigeneHandTests.K_SU, dogIds: ['base:EhDriveDog'], visibility: 'public', ownerId: V },
            SU,
            true,
        );
        kennels.track(EigeneHandTests.K_SU);
        EigeneHandTests.erwarte(!r.fehler, `create_kennel als Super-User: ${r.text}`);
        const k = await this.kopf(EigeneHandTests.K_SU, 'kennel');
        EigeneHandTests.erwarte(k.ownerId === V && k.besitzBestaetigtVon === null, `Super-User-Kennel: ${JSON.stringify(k)}`);
        // Controller direkt (Dogs): fuer jemand anderen unbestaetigt; der Besitzer selbst oder ohne Anleger (REST, Import) wie bisher.
        const faelle: Array<[string, string | null | undefined, string | null]> = [
            ['Super-User fuer V', SU, null],
            ['V selbst', V, V],
            ['ohne Anleger (Weg kennt ihn nicht)', undefined, V],
            ['ohne Nutzer', null, null],
        ];
        for (const [label, anlegerId, erwartet] of faelle) {
            const d = await this.deps.nodesController.create({
                displayName: `EhSu ${label}`,
                theRun: 'return 1;',
                parentsRequired: [],
                parentsOptional: [],
                visibility: 'public',
                ownerId: V,
                ...(anlegerId !== undefined ? { anlegerId } : {}),
            } as never);
            const lineageId = (d.data as { lineageId?: string } | undefined)?.lineageId;
            if (lineageId) await kennels.trackDog(lineageId);
            EigeneHandTests.erwarte(d.ok && lineageId, `Dog ${label}: ${d.error}`);
            const kopf = await this.kopf(String(lineageId), 'node');
            EigeneHandTests.erwarte(kopf.besitzBestaetigtVon === erwartet, `Dog ${label}: ${JSON.stringify(kopf.besitzBestaetigtVon)}`);
            const cfg = JSON.stringify(d.data);
            EigeneHandTests.erwarte(!cfg.includes('anlegerId'), `Dog ${label}: anlegerId in der Konfig`);
        }
    }

    private static readonly NO_STATS = {
        incrementKennelCalls: async () => {},
        readKennelCallAggregates: async () => [],
        deleteKennelStats: async () => {},
    } as unknown as IKennelStatsStore;
}

/**
 * Eine stehende Uhr: jedes `new Date()` und `Date.now()` liefert waehrend `fn` dieselbe Millisekunde. So stellt der Test
 * den Fall der CI (Linux) nach, in dem schnelle Speicherungen derselben Lineage den gleichen Zeitstempel bekommen — die
 * Kopfwahl darf dann nie eine andere Zeile treffen als die zuletzt gespeicherte.
 */
class StehendeUhr {
    static async waehrend<T>(fn: () => Promise<T>): Promise<T> {
        const Echt = Date;
        const fest = Echt.now();
        class Fest extends Echt {
            constructor(...args: unknown[]) {
                if (args.length === 0) super(fest);
                else super(...(args as [string | number | Date]));
            }
            static now(): number {
                return fest;
            }
        }
        globalThis.Date = Fest as DateConstructor;
        try {
            return await fn();
        } finally {
            globalThis.Date = Echt;
        }
    }
}
