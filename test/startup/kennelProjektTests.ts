/**
 * Projekte (Stufe 0) und Versionspruefung beim Speichern, am echten Store (Testdatenbank des Laufs):
 *
 * 1. Feld `projekt`: create_kennel, update_kennel, build_kennel (MCP) und POST/PUT /api/kennels setzen es (getrimmt, klein),
 *    null/'' leert es, ein ungueltiger Name ist ein Fehler (MCP) bzw. 400 invalid_projekt (REST); ein Editor darf es setzen,
 *    ein Fremder nicht; get_kennel und GET /api/kennels/:id zeigen es; KennelKopf traegt es, die Suche findet es.
 * 2. Filter projekt= (REST, MCP): nur was der Fragende ohnehin sieht — privat eines anderen nie, run-only mit Projekt,
 *    total ohne Fremdes; kombinierbar mit mine und q; ein ungueltiger Filterwert trifft nichts.
 * 3. Export/Import behaelt projekt; ein ungueltiger Name im Bundle wird ein Hinweis, der Kennel entsteht ohne Projekt.
 * 4. basisVersion an update_kennel (MCP, REST): passt -> gespeichert; veraltet -> version_conflict mit aktueller Version
 *    (REST 409), auch ohne Aenderung; zwei parallele Schreiber auf derselben Basis: genau einer gewinnt, genau eine Version.
 * 5. basisVersion an save_node, PUT /api/nodes/:id und POST /save: dasselbe fuer Dogs; basisVersion landet nie in der Konfig.
 * 6. Kopf-Pflege: der Abgleich zieht ein verfaelschtes KennelKopf.projekt nach; Suchtext ohne Projekt bleibt wie bisher.
 */
import express from 'express';
import type { IStore } from '../../store/IStore';
import type { IKennelStatsStore } from '../../store/IKennelStatsStore';
import type { KennelController } from '../../api/KennelController';
import type { Controller } from '../../api/Controller';
import { KennelRunHandler, type IKennelRunDeps } from '../../api/routes/KennelRunHandler';
import { ConfigRouteHandler, ControllerRegistry } from '../../api/routes/ConfigRouteHandler';
import { KennelBundleHandler } from '../../api/routes/KennelBundleHandler';
import { ListQuery } from '../../api/routes/ListQuery';
import { KennelCallCounter } from '../../services/KennelCallCounter';
import { KennelStatsService } from '../../services/KennelStatsService';
import { KennelListe } from '../../services/KennelListe';
import { KennelKopfRegel } from '../../store/KennelKopfRegel';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { getKennelTools } from '../../mcp/tools/kennels';
import { getNodeTools } from '../../mcp/tools/nodes';
import type { ToolDeps } from '../../mcp/tools/types';
import type { ISerializedDogConfig } from '@martinschmieschek/slopdogs-core/runtime';
import { MiniHttp, type MiniReply } from './miniHttp';
import { TestKennels } from './testKennels';
import type { TestResultSink } from './packageCandidates';

export interface KennelProjektTestDeps {
    nodesStore: IStore;
    /** Der echte Store (PrismaStore): Kennels, KennelKopf. */
    kennelsStore: IStore & IKennelStatsStore;
    nodesController: Controller<ISerializedDogConfig>;
    kennelsController: KennelController;
    baseDogsMap: IKennelRunDeps['baseDogsMap'];
    toolDepsFor: (handler: KennelRunHandler) => ToolDeps;
}

type Eintrag = Record<string, unknown> & { id: string; lineageId?: string; projekt?: unknown };
type KopfZeile = { lineageId: string; projekt: string | null; searchText: string };
type Intern = {
    prisma: {
        kennelKopf: {
            findUnique(args: object): Promise<KopfZeile | null>;
            update(args: object): Promise<unknown>;
        };
    };
};

const ANON: AuthCtx = { user: null, isSuperUser: false };
const user = (id: string): AuthCtx => ({ user: { id, email: `${id.toLowerCase()}@test.invalid`, name: null }, isSuperUser: false });

export class KennelProjektTests {
    private static readonly P = 'startup-projekt';
    /** Der Projektname — kommt in keinem Namen und keiner ID vor, die Suche trifft ihn nur ueber das Feld. */
    static readonly PROJEKT = 'startup-pjx';
    static readonly OEFFENTLICH = `${KennelProjektTests.P}-oeffentlich`;
    static readonly PRIVAT = `${KennelProjektTests.P}-privat`;
    static readonly FREMD = `${KennelProjektTests.P}-fremd`;
    static readonly RUNONLY = `${KennelProjektTests.P}-runonly`;
    static readonly OHNE = `${KennelProjektTests.P}-ohne`;
    static readonly MCP = `${KennelProjektTests.P}-mcp`;
    static readonly REST = `${KennelProjektTests.P}-rest`;
    static readonly BUILD = `${KennelProjektTests.P}-build`;
    static readonly KAPUTT = `${KennelProjektTests.P}-kaputt`;
    static readonly IMPORT_KAPUTT = `${KennelProjektTests.P}-import-kaputt`;
    static readonly VERSION = `${KennelProjektTests.P}-version`;
    private static readonly ALL = [
        KennelProjektTests.OEFFENTLICH,
        KennelProjektTests.PRIVAT,
        KennelProjektTests.FREMD,
        KennelProjektTests.RUNONLY,
        KennelProjektTests.OHNE,
        KennelProjektTests.MCP,
        KennelProjektTests.REST,
        KennelProjektTests.BUILD,
        KennelProjektTests.KAPUTT,
        KennelProjektTests.IMPORT_KAPUTT,
        KennelProjektTests.VERSION,
        `${KennelProjektTests.OEFFENTLICH}-copy`,
    ];
    private static readonly A = 'PJA';
    private static readonly B = 'PJB';
    private static readonly EDITOR = 'PJE';
    private static readonly FREMDER = 'PJS';

    private readonly handler: KennelRunHandler;
    private readonly liste: KennelListe;
    private readonly kennels: TestKennels;
    private dog = '';
    private server: MiniHttp | null = null;

    constructor(
        private readonly addResult: TestResultSink,
        private readonly deps: KennelProjektTestDeps,
    ) {
        const counter = new KennelCallCounter(deps.kennelsStore, { flushIntervalMs: 0 });
        this.handler = new KennelRunHandler({
            kennelsController: deps.kennelsController,
            nodesStore: deps.nodesStore,
            baseDogsMap: deps.baseDogsMap,
            callCounter: counter,
        });
        this.liste = new KennelListe(deps.kennelsStore, deps.kennelsController, new KennelStatsService(deps.kennelsStore, counter));
        this.kennels = new TestKennels(deps.nodesStore, deps.kennelsController);
    }

    async run(): Promise<void> {
        try {
            await this.kennels.removeLeftovers(KennelProjektTests.ALL);
            await this.anlegen();
            this.server = await MiniHttp.start(this.app());
            await this.check('Projekt: Feld ueber MCP (create, update, build) und REST, ungueltig abgelehnt, Editor ja, Fremder nein', () =>
                this.feld(),
            );
            await this.check('Projekt: Filter projekt= mit Sichtbarkeit (privat fremd nie, run-only mit Projekt, mine, q, total)', () =>
                this.filter(),
            );
            await this.check('Projekt: Export/Import behaelt projekt, ungueltiger Name wird Hinweis', () => this.bundle());
            await this.check('basisVersion Kennel: passt, veraltet (MCP, REST 409), parallel genau ein Gewinner', () => this.basisKennel());
            await this.check(
                'basisVersion Dog: save_node, PUT /api/nodes, POST /save, parallel genau ein Gewinner, nie in der Konfig',
                () => this.basisDog(),
            );
            await this.check('Projekt: Abgleich zieht KennelKopf.projekt nach, Suchtext ohne Projekt unveraendert', () =>
                this.kopfPflege(),
            );
        } finally {
            await this.server?.close();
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
        const T = KennelProjektTests;
        this.dog = await this.kennels.htmlDog('ProjektSeite', '<!doctype html><html><body><p>Projekt</p></body></html>');
        const kennel = (id: string, ownerId: string, visibility: 'public' | 'private' | 'run-only', extra: Record<string, unknown> = {}) =>
            this.kennels.kennel({ id, name: id, dogIds: [this.dog], visibility, ownerId, ...extra });
        await kennel(T.OEFFENTLICH, T.A, 'public', { projekt: T.PROJEKT, editors: T.EDITOR });
        await kennel(T.PRIVAT, T.A, 'private', { projekt: T.PROJEKT });
        await kennel(T.FREMD, T.B, 'private', { projekt: T.PROJEKT });
        await kennel(T.RUNONLY, T.B, 'run-only', { projekt: T.PROJEKT });
        await kennel(T.OHNE, T.A, 'public');
        await kennel(T.VERSION, T.A, 'private');
    }

    private app(): express.Application {
        const registry = new ControllerRegistry();
        registry.register('nodes', this.deps.nodesController);
        registry.register('kennels', this.deps.kennelsController);
        const app = express();
        app.use(express.json());
        app.use(MiniHttp.identity());
        new KennelBundleHandler(this.handler, this.deps.kennelsController, this.deps.nodesStore, this.deps.baseDogsMap).registerRoutes(app);
        new ConfigRouteHandler(registry, this.deps.kennelsStore, undefined, undefined, undefined, this.liste).registerRoutes(app, '/api');
        return app;
    }

    // --- 1. Feld --------------------------------------------------------------------------------------------------

    private async feld(): Promise<void> {
        const T = KennelProjektTests;
        const a = user(T.A);
        this.kennels.track(T.MCP);
        const angelegt = await this.json('create_kennel', { id: T.MCP, dogIds: [this.dog], projekt: ' Startup-PJX ' }, a);
        KennelProjektTests.erwarte(angelegt.projekt, T.PROJEKT, 'create_kennel projekt');
        if (typeof angelegt.versionId !== 'string') throw new Error(`create_kennel ohne versionId: ${JSON.stringify(angelegt)}`);
        KennelProjektTests.erwarte((await this.json('get_kennel', { id: T.MCP }, a)).projekt, T.PROJEKT, 'get_kennel');
        const geleert = await this.json('update_kennel', { id: T.MCP, projekt: null }, a);
        KennelProjektTests.erwarte(geleert.projekt, null, 'update_kennel projekt null');
        if (geleert.versionId === angelegt.versionId) throw new Error('projekt allein legte keine neue Version an');
        const zurueck = await this.json('update_kennel', { id: T.MCP, projekt: T.PROJEKT }, a);
        KennelProjektTests.erwarte(zurueck.projekt, T.PROJEKT, 'update_kennel projekt zurueck');
        KennelProjektTests.erwarte((await this.json('update_kennel', { id: T.MCP, projekt: '' }, a)).projekt, null, "update_kennel ''");

        for (const falsch of ['bad slug', '-vorn', 'x'.repeat(61), 'ümlaut', 42]) {
            const update = await this.tool('update_kennel', { id: T.MCP, projekt: falsch }, a);
            if (!update.isError || !update.text.includes('projekt'))
                throw new Error(`update_kennel ${JSON.stringify(falsch)}: ${update.text}`);
        }
        const kaputt = await this.tool('create_kennel', { id: T.KAPUTT, dogIds: [this.dog], projekt: 'Nicht Gut' }, a);
        if (!kaputt.isError || !kaputt.text.includes('invalid projekt')) throw new Error(`create_kennel ungueltig: ${kaputt.text}`);
        if ((await this.deps.kennelsController.getById(T.KAPUTT)).ok) throw new Error('ungueltiges Projekt legte den Kennel doch an');

        // build_kennel: ungueltig vor jedem Dog abgelehnt, gueltig gespeichert.
        const buildKaputt = await this.tool(
            'build_kennel',
            { id: T.KAPUTT, projekt: 'a_b', dogs: [{ displayName: 'X', tsCode: 'return 1;' }] },
            a,
        );
        if (!buildKaputt.isError || !buildKaputt.text.includes('invalid projekt'))
            throw new Error(`build_kennel ungueltig: ${buildKaputt.text}`);
        this.kennels.track(T.BUILD);
        const gebaut = await this.tool(
            'build_kennel',
            { id: T.BUILD, projekt: 'STARTUP-PJX', refresh: false, dogs: [{ displayName: 'ProjektBau', tsCode: 'return 1;' }] },
            a,
        );
        if (gebaut.isError) throw new Error(`build_kennel: ${gebaut.text}`);
        const bau = JSON.parse(gebaut.text) as { projekt?: unknown; dogs: Array<{ lineageId: string }> };
        for (const d of bau.dogs) await this.kennels.trackDog(d.lineageId);
        KennelProjektTests.erwarte(bau.projekt, T.PROJEKT, 'build_kennel Antwort');
        KennelProjektTests.erwarte((await this.json('get_kennel', { id: T.BUILD }, a)).projekt, T.PROJEKT, 'build_kennel gespeichert');

        // REST: anlegen, aendern, leeren, ungueltig 400.
        this.kennels.track(T.REST);
        const post = await this.rest('POST', '/api/kennels', T.A, { id: T.REST, dogIds: [this.dog], projekt: 'Startup-PJX' });
        if (post.status !== 200 || JSON.parse(post.body).data.projekt !== T.PROJEKT) throw new Error(`POST: ${post.status} ${post.body}`);
        const postKaputt = await this.rest('POST', '/api/kennels', T.A, { id: T.KAPUTT, dogIds: [this.dog], projekt: 'a b' });
        if (postKaputt.status !== 400 || JSON.parse(postKaputt.body).error !== 'invalid_projekt')
            throw new Error(`POST ungueltig: ${postKaputt.status} ${postKaputt.body}`);
        const putKaputt = await this.rest('PUT', `/api/kennels/${T.REST}`, T.A, { projekt: '-x' });
        if (putKaputt.status !== 400 || JSON.parse(putKaputt.body).error !== 'invalid_projekt')
            throw new Error(`PUT ungueltig: ${putKaputt.status} ${putKaputt.body}`);
        const putLeer = await this.rest('PUT', `/api/kennels/${T.REST}`, T.A, { projekt: '' });
        if (putLeer.status !== 200 || JSON.parse(putLeer.body).data.projekt !== null) throw new Error(`PUT leer: ${putLeer.body}`);
        const putWieder = await this.rest('PUT', `/api/kennels/${T.REST}`, T.A, { projekt: T.PROJEKT });
        if (putWieder.status !== 200) throw new Error(`PUT wieder: ${putWieder.status} ${putWieder.body}`);
        const get = JSON.parse((await this.rest('GET', `/api/kennels/${T.REST}`, T.A)).body) as { data: Eintrag };
        KennelProjektTests.erwarte(get.data.projekt, T.PROJEKT, 'GET /api/kennels/:id');

        // Rechte wie bei jedem Feld: der Editor setzt es, ein Fremder nicht.
        const editor = await this.rest('PUT', `/api/kennels/${T.OEFFENTLICH}`, T.EDITOR, { projekt: T.PROJEKT, description: 'vom Editor' });
        if (editor.status !== 200) throw new Error(`Editor: ${editor.status} ${editor.body}`);
        const fremd = await this.rest('PUT', `/api/kennels/${T.OEFFENTLICH}`, T.FREMDER, { projekt: 'gekapert' });
        if (fremd.status !== 403) throw new Error(`Fremder: ${fremd.status} ${fremd.body}`);
        const mcpFremd = await this.tool('update_kennel', { id: T.OEFFENTLICH, projekt: 'gekapert' }, user(T.FREMDER));
        if (!mcpFremd.isError) throw new Error('update_kennel durch Fremden ging durch');

        KennelProjektTests.erwarte((await this.kopf(T.PRIVAT))?.projekt, T.PROJEKT, 'KennelKopf.projekt');
        const suche = await this.listeAls(a, { q: T.PROJEKT, limit: '50' });
        if (!this.ids(suche).includes(T.PRIVAT)) throw new Error(`Suche nach dem Projektnamen: ${JSON.stringify(this.ids(suche))}`);
    }

    // --- 2. Filter ------------------------------------------------------------------------------------------------

    private async filter(): Promise<void> {
        const T = KennelProjektTests;
        const p = { projekt: T.PROJEKT, limit: '50' };
        const sortiert = (ids: string[]) => [...ids].sort();
        const erwarteIds = async (ctx: AuthCtx, q: Record<string, unknown>, soll: string[], wer: string) => {
            const seite = await this.listeAls(ctx, q);
            if (JSON.stringify(sortiert(this.ids(seite))) !== JSON.stringify(sortiert(soll)))
                throw new Error(`${wer}: ${JSON.stringify(sortiert(this.ids(seite)))} statt ${JSON.stringify(sortiert(soll))}`);
            if (seite.total !== soll.length) throw new Error(`${wer}: total ${seite.total} bei ${soll.length}`);
            if (seite.data.some((e) => e.projekt !== T.PROJEKT)) throw new Error(`${wer}: Zeile ohne projekt`);
            return seite;
        };
        const anon = await erwarteIds(ANON, p, [T.OEFFENTLICH, T.RUNONLY], 'anonym');
        const runOnly = anon.data.find((e) => e.lineageId === T.RUNONLY);
        if (!runOnly || 'dogIds' in runOnly || 'ownerId' in runOnly) throw new Error(`run-only-Zeile: ${JSON.stringify(runOnly)}`);
        await erwarteIds(user(T.FREMDER), p, [T.OEFFENTLICH, T.RUNONLY], 'Fremder');
        await erwarteIds(user(T.A), p, [T.OEFFENTLICH, T.PRIVAT, T.RUNONLY, T.REST, T.BUILD], 'Besitzer A');
        await erwarteIds(user(T.A), { ...p, mine: '1' }, [T.OEFFENTLICH, T.PRIVAT, T.REST, T.BUILD], 'A mine');
        await erwarteIds(user(T.B), p, [T.OEFFENTLICH, T.FREMD, T.RUNONLY], 'Besitzer B');
        await erwarteIds(user(T.A), { ...p, q: 'privat' }, [T.PRIVAT], 'A mit q');
        await erwarteIds(ANON, { projekt: ' STARTUP-PJX ', limit: '50' }, [T.OEFFENTLICH, T.RUNONLY], 'gross und mit Leerzeichen');
        await erwarteIds(ANON, { projekt: 'startup pjx!', limit: '50' }, [], 'ungueltiger Filter');

        // REST (Query-String) und MCP: dieselbe Menge.
        const rest = JSON.parse((await this.rest('GET', `/api/kennels?projekt=${T.PROJEKT}&limit=50`, T.FREMDER)).body) as {
            data: Eintrag[];
            total: number;
        };
        if (JSON.stringify(sortiert(this.ids(rest))) !== JSON.stringify(sortiert([T.OEFFENTLICH, T.RUNONLY])) || rest.total !== 2)
            throw new Error(`REST projekt=: ${JSON.stringify(this.ids(rest))} total ${rest.total}`);
        const mcp = (await this.json('list_kennels', { projekt: T.PROJEKT }, user(T.FREMDER))) as unknown as Eintrag[];
        if (JSON.stringify(sortiert(mcp.map((e) => e.lineageId as string))) !== JSON.stringify(sortiert([T.OEFFENTLICH, T.RUNONLY])))
            throw new Error(`list_kennels projekt: ${JSON.stringify(mcp.map((e) => e.lineageId))}`);
        if (mcp.some((e) => e.projekt !== T.PROJEKT)) throw new Error('list_kennels-Zeile ohne projekt');
        const mcpMine = (await this.json('list_kennels', { projekt: T.PROJEKT, mine: true, limit: 50 }, user(T.B))) as unknown as {
            kennels: Eintrag[];
            total: number;
        };
        if (mcpMine.total !== 2 || mcpMine.kennels.some((e) => ![T.FREMD, T.RUNONLY].includes(e.lineageId as string)))
            throw new Error(`list_kennels projekt+mine: ${JSON.stringify(mcpMine.kennels.map((e) => e.lineageId))}`);
        const ohne = await this.listeAls(ANON, { q: KennelProjektTests.P, limit: '50' });
        if (this.eintrag(ohne, T.OHNE)?.projekt !== null) throw new Error('Kennel ohne Projekt traegt nicht projekt: null');
    }

    // --- 3. Export / Import ---------------------------------------------------------------------------------------

    private async bundle(): Promise<void> {
        const T = KennelProjektTests;
        const exp = await this.rest('GET', `/api/kennels/${T.OEFFENTLICH}/export`, T.A);
        const bundle = JSON.parse(exp.body) as { kennel: Record<string, unknown>; dogs: unknown[] };
        KennelProjektTests.erwarte(bundle.kennel?.projekt, T.PROJEKT, 'Export');
        const ohne = JSON.parse((await this.rest('GET', `/api/kennels/${T.OHNE}/export`, T.A)).body) as { kennel: object };
        if ('projekt' in ohne.kennel) throw new Error('Export ohne Projekt traegt projekt');

        const imp = await this.rest('POST', '/api/kennels/import', T.A, bundle);
        const antwort = JSON.parse(imp.body) as { ok?: boolean; kennelId?: string; idMap?: Record<string, string> };
        if (imp.status !== 200 || !antwort.kennelId) throw new Error(`Import: ${imp.status} ${imp.body}`);
        this.kennels.track(antwort.kennelId);
        for (const lineage of Object.values(antwort.idMap ?? {})) await this.kennels.trackDog(lineage);
        const kopie = await this.deps.kennelsController.getById(antwort.kennelId);
        KennelProjektTests.erwarte((kopie.data as { projekt?: unknown } | null)?.projekt, T.PROJEKT, 'Import');

        const kaputt = { ...bundle, kennel: { ...bundle.kennel, kennelId: T.IMPORT_KAPUTT, projekt: 'Kein Slug' } };
        const imp2 = await this.rest('POST', '/api/kennels/import', T.A, kaputt);
        const antwort2 = JSON.parse(imp2.body) as { kennelId?: string; hinweise?: string[]; idMap?: Record<string, string> };
        if (imp2.status !== 200 || !antwort2.kennelId) throw new Error(`Import ungueltig: ${imp2.status} ${imp2.body}`);
        this.kennels.track(antwort2.kennelId);
        for (const lineage of Object.values(antwort2.idMap ?? {})) await this.kennels.trackDog(lineage);
        if (!(antwort2.hinweise ?? []).some((h) => h.startsWith('projekt not imported')))
            throw new Error(`Import ohne Hinweis: ${JSON.stringify(antwort2.hinweise)}`);
        const ohneProjekt = await this.deps.kennelsController.getById(antwort2.kennelId);
        KennelProjektTests.erwarte((ohneProjekt.data as { projekt?: unknown } | null)?.projekt, null, 'Import ungueltig');
    }

    // --- 4. basisVersion Kennel -----------------------------------------------------------------------------------

    private async basisKennel(): Promise<void> {
        const T = KennelProjektTests;
        const a = user(T.A);
        const versionen = async () => (await this.deps.kennelsController.getVersions(T.VERSION)).length;
        const v0 = (await this.json('get_kennel', { id: T.VERSION }, a)).id as string;
        const v1 = (await this.json('update_kennel', { id: T.VERSION, name: 'eins', basisVersion: v0 }, a)).versionId as string;
        if (!v1 || v1 === v0) throw new Error(`passende Basis speicherte nicht: ${v1}`);

        const vorher = await versionen();
        const alt = await this.tool('update_kennel', { id: T.VERSION, name: 'zwei', basisVersion: v0 }, a);
        if (!alt.isError || !alt.text.startsWith('version_conflict') || !alt.text.includes(v1))
            throw new Error(`veraltete Basis: ${alt.text}`);
        const ohneAenderung = await this.tool('update_kennel', { id: T.VERSION, basisVersion: v0 }, a);
        if (!ohneAenderung.isError || !ohneAenderung.text.startsWith('version_conflict'))
            throw new Error(`ohne Aenderung: ${ohneAenderung.text}`);
        if ((await versionen()) !== vorher) throw new Error('Konflikt legte eine Version an');
        KennelProjektTests.erwarte((await this.json('get_kennel', { id: T.VERSION }, a)).name, 'eins', 'Name nach Konflikt');

        const v2 = (await this.json('update_kennel', { id: T.VERSION, name: 'ohne Basis' }, a)).versionId as string;
        const put = await this.rest('PUT', `/api/kennels/${T.VERSION}`, T.A, { name: 'drei', basisVersion: v1 });
        const putBody = JSON.parse(put.body) as { error?: string; aktuelleVersion?: string };
        if (put.status !== 409 || putBody.error !== 'version_conflict' || putBody.aktuelleVersion !== v2)
            throw new Error(`PUT veraltet: ${put.status} ${put.body}`);
        const putKaputt = await this.rest('PUT', `/api/kennels/${T.VERSION}`, T.A, { name: 'drei', basisVersion: 42 });
        if (putKaputt.status !== 400 || JSON.parse(putKaputt.body).error !== 'invalid_basis_version')
            throw new Error(`PUT basisVersion 42: ${putKaputt.status} ${putKaputt.body}`);
        const putOk = await this.rest('PUT', `/api/kennels/${T.VERSION}`, T.A, { name: 'drei', basisVersion: v2 });
        if (putOk.status !== 200) throw new Error(`PUT passend: ${putOk.status} ${putOk.body}`);
        const v3 = (JSON.parse(putOk.body) as { data: { id: string } }).data.id;

        // Zwei parallele Schreiber auf derselben Basis: genau einer gewinnt, genau eine neue Version.
        for (let runde = 0; runde < 3; runde++) {
            const basis = runde === 0 ? v3 : ((await this.json('get_kennel', { id: T.VERSION }, a)).id as string);
            const anzahl = await versionen();
            const [x, y] = await Promise.all([
                this.tool('update_kennel', { id: T.VERSION, name: `x${runde}`, basisVersion: basis }, a),
                this.tool('update_kennel', { id: T.VERSION, name: `y${runde}`, basisVersion: basis }, a),
            ]);
            const gewonnen = [x, y].filter((r) => !r.isError).length;
            const konflikte = [x, y].filter((r) => r.isError && r.text.startsWith('version_conflict')).length;
            if (gewonnen !== 1 || konflikte !== 1)
                throw new Error(`parallel Runde ${runde}: ${x.text.slice(0, 120)} | ${y.text.slice(0, 120)}`);
            if ((await versionen()) !== anzahl + 1)
                throw new Error(`parallel Runde ${runde}: ${(await versionen()) - anzahl} neue Versionen`);
        }
    }

    // --- 5. basisVersion Dog --------------------------------------------------------------------------------------

    private async basisDog(): Promise<void> {
        const T = KennelProjektTests;
        const dog = await this.kennels.codeDog('ProjektVersionDog', 'return 1;', { visibility: 'private', ownerId: T.A });
        try {
            await this.basisDogFaelle(dog);
        } finally {
            await this.kennels.trackDog(dog.lineageId);
        }
    }

    private async basisDogFaelle(dog: { lineageId: string; versionId: string }): Promise<void> {
        const T = KennelProjektTests;
        const a = user(T.A);
        const versionen = async () => (await this.deps.nodesStore.findByLineageId(dog.lineageId)).length;
        const d1 = (await this.json('save_node', { id: dog.lineageId, tsCode: 'return 2;', basisVersion: dog.versionId }, a, 'nodes'))
            .id as string;
        if (!d1 || d1 === dog.versionId) throw new Error(`save_node passende Basis: ${d1}`);
        const vorher = await versionen();
        const alt = await this.tool('save_node', { id: dog.lineageId, tsCode: 'return 3;', basisVersion: dog.versionId }, a, 'nodes');
        if (!alt.isError || !alt.text.startsWith('version_conflict') || !alt.text.includes(d1))
            throw new Error(`save_node veraltet: ${alt.text}`);
        const put = await this.rest('PUT', `/api/nodes/${dog.lineageId}`, T.A, { theRun: 'return 4;', basisVersion: dog.versionId });
        if (put.status !== 409 || JSON.parse(put.body).aktuelleVersion !== d1)
            throw new Error(`PUT /api/nodes veraltet: ${put.status} ${put.body}`);
        const save = await this.rest('POST', '/save', T.A, { id: dog.lineageId, tsCode: 'return 5;', basisVersion: dog.versionId });
        if (save.status !== 409 || JSON.parse(save.body).error !== 'version_conflict')
            throw new Error(`POST /save veraltet: ${save.status} ${save.body}`);
        if ((await versionen()) !== vorher) throw new Error('Dog-Konflikt legte eine Version an');

        const putOk = await this.rest('PUT', `/api/nodes/${dog.lineageId}`, T.A, { theRun: 'return 6;', basisVersion: d1 });
        if (putOk.status !== 200) throw new Error(`PUT /api/nodes passend: ${putOk.status} ${putOk.body}`);
        const saveOk = await this.rest('POST', '/save', T.A, {
            id: dog.lineageId,
            tsCode: 'return 7;',
            basisVersion: JSON.parse(putOk.body).id,
        });
        if (saveOk.status !== 200) throw new Error(`POST /save passend: ${saveOk.status} ${saveOk.body}`);
        const zeilen = await this.deps.nodesStore.findByLineageId(dog.lineageId);
        if (zeilen.some((z: { serializedDogConfig?: string }) => String(z.serializedDogConfig ?? '').includes('basisVersion')))
            throw new Error('basisVersion landete in serializedDogConfig');

        for (let runde = 0; runde < 3; runde++) {
            const basis = ((await this.deps.nodesController.getById(dog.lineageId)).data as { id: string }).id;
            const anzahl = await versionen();
            const [x, y] = await Promise.all([
                this.tool('save_node', { id: dog.lineageId, tsCode: `return 'x${runde}';`, basisVersion: basis }, a, 'nodes'),
                this.tool('save_node', { id: dog.lineageId, tsCode: `return 'y${runde}';`, basisVersion: basis }, a, 'nodes'),
            ]);
            const gewonnen = [x, y].filter((r) => !r.isError).length;
            if (gewonnen !== 1 || [x, y].filter((r) => r.text.startsWith('version_conflict')).length !== 1)
                throw new Error(`Dog parallel Runde ${runde}: ${x.text.slice(0, 120)} | ${y.text.slice(0, 120)}`);
            if ((await versionen()) !== anzahl + 1)
                throw new Error(`Dog parallel Runde ${runde}: ${(await versionen()) - anzahl} neue Versionen`);
        }
    }

    // --- 6. Kopf-Pflege -------------------------------------------------------------------------------------------

    private async kopfPflege(): Promise<void> {
        const T = KennelProjektTests;
        const intern = (this.deps.kennelsStore as unknown as Intern).prisma;
        await intern.kennelKopf.update({ where: { lineageId: T.PRIVAT }, data: { projekt: null } });
        await this.deps.kennelsStore.syncKennelHeads();
        KennelProjektTests.erwarte((await this.kopf(T.PRIVAT))?.projekt, T.PROJEKT, 'Abgleich');
        const ohne = await this.kopf(T.OHNE);
        KennelProjektTests.erwarte(ohne?.searchText, KennelKopfRegel.searchTextOf(T.OHNE, null, T.OHNE), 'Suchtext ohne Projekt');
    }

    // --- Helfer ---------------------------------------------------------------------------------------------------

    private rest(method: string, pfad: string, nutzer: string | null, body?: unknown): Promise<MiniReply> {
        return this.server!.request(method, pfad, nutzer ? { [MiniHttp.USER]: nutzer } : {}, body);
    }

    private async listeAls(ctx: AuthCtx, q: Record<string, unknown>): Promise<{ data: Eintrag[]; total?: number }> {
        return (await this.liste.rest(ListQuery.from(q), ctx)) as { data: Eintrag[]; total?: number };
    }

    private ids(antwort: { data: Eintrag[] }): string[] {
        return antwort.data.map((e) => e.lineageId as string);
    }

    private eintrag(antwort: { data: Eintrag[] }, lineageId: string): Eintrag | undefined {
        return antwort.data.find((e) => e.lineageId === lineageId);
    }

    private async kopf(lineageId: string): Promise<KopfZeile | null> {
        return (this.deps.kennelsStore as unknown as Intern).prisma.kennelKopf.findUnique({ where: { lineageId } });
    }

    private async tool(
        name: string,
        args: Record<string, unknown>,
        ctx: AuthCtx,
        art: 'kennels' | 'nodes' = 'kennels',
    ): Promise<{ isError: boolean; text: string }> {
        const tool = (art === 'kennels' ? getKennelTools() : getNodeTools()).find((t) => t.name === name);
        if (!tool) throw new Error(`Werkzeug ${name} fehlt`);
        const result = await tool.handler(args, ctx, this.deps.toolDepsFor(this.handler));
        return { isError: Boolean(result.isError), text: String(result.content[0]?.text ?? '') };
    }

    /** Ein Werkzeug, das gelingen muss — seine Antwort als Objekt. */
    private async json(
        name: string,
        args: Record<string, unknown>,
        ctx: AuthCtx,
        art: 'kennels' | 'nodes' = 'kennels',
    ): Promise<Record<string, unknown>> {
        const r = await this.tool(name, args, ctx, art);
        if (r.isError) throw new Error(`${name}: ${r.text}`);
        return JSON.parse(r.text) as Record<string, unknown>;
    }

    private static erwarte(ist: unknown, soll: unknown, wo: string): void {
        if (ist !== soll) throw new Error(`${wo}: ${JSON.stringify(ist)} statt ${JSON.stringify(soll)}`);
    }
}
