/**
 * Versionen schlank (0.12.0), am echten Store (Testdatenbank des Laufs), REST ueber MiniHttp und MCP-Werkzeuge:
 *
 * 1. Schlanker Baum Kennel und Dog: getVersionTree hat dieselben Versionen in derselben Reihenfolge wie getVersions
 *    (id, parentId, createdAt, Nummer, Name); `?inhalt=0`/`false` liefert ihn, ohne Parameter bleibt die volle Historie;
 *    get_node_versions { inhalt: false } ebenso.
 * 2. Brief je Version: Kopf und alte Version (REST /brief, MCP get_kennel_brief) — task und Notizen genau dieser Version.
 * 3. Fremde Lineage, unbekannte Version und fehlendes Leserecht: dieselbe 404 bzw. dieselbe Werkzeug-Antwort.
 * 4. Rechte vom Kopf: war oeffentlich, ist privat — eine alte Versions-GUID ist per Brief und /versions fuer Fremde und
 *    anonym nicht lesbar, fuer den Besitzer schon; :id als alte Versions-GUID fuehrt auf den Kopf.
 * 5. Rueckfall: ohne KennelKopf-Eintrag liefert der Brief trotzdem den richtigen Kopf (der Abgleich setzt ihn danach neu).
 * 6. MCP get_kennel_versions: Ausgabe Byte fuer Byte wie mit dem alten Weg (getVersions + config.name).
 */
import express from 'express';
import { SerializedDog, type ISerializedDogConfig } from '@martinschmieschek/slopdogs-core/runtime';
import type { IStore } from '../../store/IStore';
import type { IKennelStatsStore } from '../../store/IKennelStatsStore';
import type { KennelController } from '../../api/KennelController';
import type { Controller } from '../../api/Controller';
import { KennelRunHandler, type IKennelRunDeps } from '../../api/routes/KennelRunHandler';
import { ConfigRouteHandler, ControllerRegistry } from '../../api/routes/ConfigRouteHandler';
import { KennelBriefHandler } from '../../api/routes/KennelBriefHandler';
import { KennelCallCounter } from '../../services/KennelCallCounter';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { getKennelTools } from '../../mcp/tools/kennels';
import { getNodeTools } from '../../mcp/tools/nodes';
import type { ToolDeps } from '../../mcp/tools/types';
import { generateLineageId, generateVersionId } from '../../api/utils/versioning';
import { MiniHttp, type MiniReply } from './miniHttp';
import { TestKennels } from './testKennels';
import type { TestResultSink } from './packageCandidates';

export interface VersionenSchlankTestDeps {
    nodesStore: IStore;
    /** Der echte Store (PrismaStore): Kennels, KennelKopf. */
    kennelsStore: IStore & IKennelStatsStore;
    nodesController: Controller<ISerializedDogConfig>;
    kennelsController: KennelController;
    baseDogsMap: IKennelRunDeps['baseDogsMap'];
    toolDepsFor: (handler: KennelRunHandler) => ToolDeps;
}

type Intern = { prisma: { kennelKopf: { deleteMany(args: object): Promise<unknown> } } };
type Brief = { versionId: string; lineageId: string; createdAt: string; parentId: string | null; task: string | null; notizen: unknown[] };

const ANON: AuthCtx = { user: null, isSuperUser: false };
const user = (id: string): AuthCtx => ({ user: { id, email: `${id.toLowerCase()}@test.invalid`, name: null }, isSuperUser: false });

export class VersionenSchlankTests {
    private static readonly P = 'startup-versionen-schlank';
    static readonly PLAN = `${VersionenSchlankTests.P}-plan`;
    static readonly FREMD = `${VersionenSchlankTests.P}-fremd`;
    private static readonly ALL = [VersionenSchlankTests.PLAN, VersionenSchlankTests.FREMD];
    private static readonly A = 'VSA';
    private static readonly FREMDER = 'VSF';

    private readonly handler: KennelRunHandler;
    private readonly kennels: TestKennels;
    private server: MiniHttp | null = null;
    /** Versions-GUIDs des Plans, aelteste zuerst; die erste war oeffentlich, der Kopf ist privat. */
    private plan: string[] = [];
    private fremd = '';
    private dogLineage = '';

    constructor(
        private readonly addResult: TestResultSink,
        private readonly deps: VersionenSchlankTestDeps,
    ) {
        this.handler = new KennelRunHandler({
            kennelsController: deps.kennelsController,
            nodesStore: deps.nodesStore,
            baseDogsMap: deps.baseDogsMap,
            callCounter: new KennelCallCounter(deps.kennelsStore, { flushIntervalMs: 0 }),
        });
        this.kennels = new TestKennels(deps.nodesStore, deps.kennelsController);
    }

    async run(): Promise<void> {
        try {
            await this.kennels.removeLeftovers(VersionenSchlankTests.ALL);
            await this.anlegen();
            this.server = await MiniHttp.start(this.app());
            await this.check(
                'Versionen schlank: Baum Kennel = getVersions (Reihenfolge, Felder), ?inhalt=0/false, ohne Parameter voll',
                () => this.baumKennel(),
            );
            await this.check(
                'Versionen schlank: Baum Dog = getVersions (Reihenfolge, Nummer), ?inhalt=0, get_node_versions inhalt:false',
                () => this.baumDog(),
            );
            await this.check('Brief: Kopf und alte Version (REST, MCP) mit task und Notizen genau dieser Version', () =>
                this.briefJeVersion(),
            );
            await this.check('Brief: fremde Lineage, unbekannte Version und nicht lesbar geben dieselbe 404', () => this.nichtGefunden());
            await this.check(
                'Rechte vom Kopf: alte oeffentliche Version per Brief und /versions nur fuer den Besitzer, :id als alte GUID',
                () => this.rechteVomKopf(),
            );
            await this.check('Brief: ohne KennelKopf-Eintrag der richtige Kopf (Kopfregel)', () => this.rueckfall());
            await this.check('MCP get_kennel_versions: Ausgabe wie mit dem alten Weg', () => this.mcpVersionenUnveraendert());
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

    /** Plan: 4 Versionen mit je eigenem task und Notizen; v1 oeffentlich, ab v4 privat. Fremd: ein oeffentlicher Kennel. */
    private async anlegen(): Promise<void> {
        const T = VersionenSchlankTests;
        const c = this.deps.kennelsController;
        const erste = await this.kennels.kennel({
            id: T.PLAN,
            name: 'Plan schlank',
            dogIds: ['base:A', 'base:B'],
            task: VersionenSchlankTests.task(1),
            nodes: VersionenSchlankTests.nodes(1),
            visibility: 'public',
            ownerId: T.A,
        });
        this.plan = [erste.versionId];
        for (let v = 2; v <= 3; v++) {
            const r = await c.save({ id: T.PLAN, task: VersionenSchlankTests.task(v), nodes: VersionenSchlankTests.nodes(v) });
            if (!r.ok || !r.data) throw new Error(`save v${v}: ${r.error}`);
            this.plan.push(String(r.data.id));
        }
        const privat = await c.save({
            id: T.PLAN,
            task: VersionenSchlankTests.task(4),
            nodes: VersionenSchlankTests.nodes(4),
            visibility: 'private',
        });
        if (!privat.ok || !privat.data) throw new Error(`save privat: ${privat.error}`);
        this.plan.push(String(privat.data.id));
        this.fremd = (
            await this.kennels.kennel({ id: T.FREMD, name: 'Fremd', dogIds: [], task: 'fremd', visibility: 'public', ownerId: T.FREMDER })
        ).versionId;

        // Dog: drei Versionen, die mittlere mit `version` in der Konfig (die Nummer, die getVersions zeigt).
        this.dogLineage = generateLineageId();
        for (const [i, nummer] of [undefined, 7, undefined].entries()) {
            const versionId = generateVersionId();
            const config: ISerializedDogConfig = {
                id: versionId,
                lineageId: this.dogLineage,
                parentId: null,
                displayName: 'SchlankDog',
                theRun: `return ${i};`,
                parentsRequired: [],
                parentsOptional: [],
                ...(nummer === undefined ? {} : { version: nummer }),
            };
            await this.deps.nodesStore.save({
                id: versionId,
                type: SerializedDog.name,
                lineageId: this.dogLineage,
                parentId: null,
                displayName: 'SchlankDog',
                serializedDogConfig: JSON.stringify(config),
                visibility: 'public',
                ownerId: T.A,
                besitzBestaetigtVon: T.A,
                createdAt: new Date(Date.now() + i),
            });
        }
        await this.kennels.trackDog(this.dogLineage);
    }

    private static task(v: number): string {
        return `## Plan v${v}\n- [ ] Punkt ${v}`;
    }

    private static nodes(v: number): Array<{ id: string; x: number; y: number; comment?: string }> {
        return [
            { id: 'base:A', x: 0, y: 0, comment: `A in v${v}` },
            { id: 'base:B', x: 1, y: 0, ...(v % 2 === 0 ? { comment: `B in v${v}` } : {}) },
        ];
    }

    private app(): express.Application {
        const registry = new ControllerRegistry();
        registry.register('nodes', this.deps.nodesController);
        registry.register('kennels', this.deps.kennelsController);
        const app = express();
        app.use(express.json());
        app.use(MiniHttp.identity());
        new KennelBriefHandler(this.deps.kennelsController).registerRoutes(app);
        new ConfigRouteHandler(registry, this.deps.kennelsStore).registerRoutes(app, '/api');
        return app;
    }

    // --- 1. Baum --------------------------------------------------------------------------------------------------

    private async baumKennel(): Promise<void> {
        const T = VersionenSchlankTests;
        const alt = await this.deps.kennelsController.getVersions(T.PLAN);
        const baum = await this.deps.kennelsController.getVersionTree(T.PLAN);
        VersionenSchlankTests.erwarte(alt.length, 4, 'getVersions Anzahl');
        VersionenSchlankTests.erwarte(
            JSON.stringify(baum),
            JSON.stringify(
                alt.map((v) => ({
                    id: v.id,
                    lineageId: T.PLAN,
                    parentId: v.parentId ?? null,
                    createdAt: v.createdAt ?? null,
                    version: v.version,
                    name: (v.config as { name?: string }).name ?? null,
                })),
            ),
            'Baum gegen getVersions',
        );
        VersionenSchlankTests.erwarte(baum[0].id, this.plan[3], 'neueste zuerst');
        for (const wert of ['0', 'false']) {
            const r = await this.rest(`/api/kennels/${T.PLAN}/versions?inhalt=${wert}`, T.A);
            VersionenSchlankTests.erwarte(r.status, 200, `?inhalt=${wert} Status`);
            VersionenSchlankTests.erwarte(r.body, JSON.stringify({ ok: true, data: baum }), `?inhalt=${wert} Body`);
            if (r.body.includes('Plan v')) throw new Error(`?inhalt=${wert} traegt task`);
        }
        const voll = JSON.parse((await this.rest(`/api/kennels/${T.PLAN}/versions`, T.A)).body) as {
            data: Array<{ config?: { task?: string } }>;
        };
        VersionenSchlankTests.erwarte(voll.data[0]?.config?.task, VersionenSchlankTests.task(4), 'ohne Parameter volle Historie');
        const eins = JSON.parse((await this.rest(`/api/kennels/${T.PLAN}/versions?inhalt=1`, T.A)).body) as {
            data: Array<{ config?: unknown }>;
        };
        if (!eins.data[0]?.config) throw new Error('?inhalt=1 ist nicht die volle Historie');
    }

    private async baumDog(): Promise<void> {
        const alt = await this.deps.nodesController.getVersions(this.dogLineage);
        const baum = await this.deps.nodesController.getVersionTree(this.dogLineage);
        VersionenSchlankTests.erwarte(alt.length, 3, 'Dog getVersions Anzahl');
        VersionenSchlankTests.erwarte(
            JSON.stringify(baum),
            JSON.stringify(
                alt.map((v) => ({
                    id: v.id,
                    lineageId: this.dogLineage,
                    parentId: v.parentId ?? null,
                    createdAt: v.createdAt ?? null,
                    version: v.version,
                    name: 'SchlankDog',
                })),
            ),
            'Dog-Baum gegen getVersions',
        );
        if (!baum.some((e) => e.version === 7)) throw new Error(`Nummer aus der Konfig fehlt: ${JSON.stringify(baum)}`);
        const r = await this.rest(`/api/nodes/${this.dogLineage}/versions?inhalt=0`, null);
        VersionenSchlankTests.erwarte(r.body, JSON.stringify({ ok: true, data: baum }), 'REST /api/nodes ?inhalt=0');
        const ueberVersion = await this.rest(`/api/nodes/${baum[2].id}/versions?inhalt=0`, null);
        VersionenSchlankTests.erwarte(ueberVersion.body, r.body, 'REST /api/nodes ?inhalt=0 ueber Versions-GUID');
        const mcp = await this.json('get_node_versions', { id: this.dogLineage, inhalt: false }, ANON, 'nodes');
        VersionenSchlankTests.erwarte(
            JSON.stringify(mcp),
            JSON.stringify(JSON.parse(JSON.stringify(baum))),
            'get_node_versions inhalt:false',
        );
        const voll = (await this.json('get_node_versions', { id: this.dogLineage }, ANON, 'nodes')) as unknown as Array<{
            config?: unknown;
        }>;
        if (!voll[0]?.config) throw new Error('get_node_versions ohne inhalt ist nicht die volle Historie');
    }

    // --- 2. Brief je Version --------------------------------------------------------------------------------------

    private async briefJeVersion(): Promise<void> {
        const T = VersionenSchlankTests;
        const kopf = await this.brief(`/api/kennels/${T.PLAN}/brief`, T.A);
        VersionenSchlankTests.erwarteBrief(kopf, this.plan[3], 4, this.plan[2]);
        VersionenSchlankTests.erwarte(kopf.lineageId, T.PLAN, 'lineageId');
        for (const [i, versionId] of this.plan.entries()) {
            const rest = await this.brief(`/api/kennels/${T.PLAN}/brief?version=${versionId}`, T.A);
            VersionenSchlankTests.erwarteBrief(rest, versionId, i + 1, i === 0 ? null : this.plan[i - 1]);
            const mcp = (await this.json('get_kennel_brief', { id: T.PLAN, version: versionId }, user(T.A))) as unknown as Brief;
            VersionenSchlankTests.erwarte(JSON.stringify(mcp), JSON.stringify(rest), `MCP = REST fuer v${i + 1}`);
        }
        const mcpKopf = (await this.json('get_kennel_brief', { id: T.PLAN }, user(T.A))) as unknown as Brief;
        VersionenSchlankTests.erwarte(mcpKopf.versionId, this.plan[3], 'MCP Kopf');
    }

    // --- 3. Nicht gefunden ----------------------------------------------------------------------------------------

    private async nichtGefunden(): Promise<void> {
        const T = VersionenSchlankTests;
        const fremdeLineage = await this.rest(`/api/kennels/${T.PLAN}/brief?version=${this.fremd}`, T.A);
        const unbekannt = await this.rest(`/api/kennels/${T.PLAN}/brief?version=${generateVersionId()}`, T.A);
        const dogVersion = await this.rest(
            `/api/kennels/${T.PLAN}/brief?version=${(await this.deps.nodesController.getVersionTree(this.dogLineage))[0].id}`,
            T.A,
        );
        const nichtLesbar = await this.rest(`/api/kennels/${T.PLAN}/brief`, T.FREMDER);
        const anonym = await this.rest(`/api/kennels/${T.PLAN}/brief?version=${this.plan[0]}`, null);
        for (const [wo, r] of Object.entries({ fremdeLineage, unbekannt, dogVersion, nichtLesbar, anonym })) {
            VersionenSchlankTests.erwarte(r.status, 404, `${wo} Status`);
            VersionenSchlankTests.erwarte(r.body, JSON.stringify({ error: `Kennel ${T.PLAN} not found` }), `${wo} Body`);
        }
        const keinKennel = await this.rest(`/api/kennels/${T.P}-gibt-es-nicht/brief`, T.A);
        VersionenSchlankTests.erwarte(keinKennel.status, 404, 'unbekannter Kennel');
        const mcpFremd = await this.tool('get_kennel_brief', { id: T.PLAN, version: this.fremd }, user(T.A));
        const mcpPrivat = await this.tool('get_kennel_brief', { id: T.PLAN, version: this.plan[0] }, user(T.FREMDER));
        for (const r of [mcpFremd, mcpPrivat]) {
            if (!r.isError || r.text !== `Kennel ${T.PLAN} not found`) throw new Error(`get_kennel_brief nicht gefunden: ${r.text}`);
        }
    }

    // --- 4. Rechte vom Kopf ---------------------------------------------------------------------------------------

    private async rechteVomKopf(): Promise<void> {
        const T = VersionenSchlankTests;
        const alt = this.plan[0];
        for (const nutzer of [null, T.FREMDER]) {
            const wer = nutzer ?? 'anonym';
            for (const pfad of [
                `/api/kennels/${alt}/brief`,
                `/api/kennels/${T.PLAN}/brief?version=${alt}`,
                `/api/kennels/${alt}/versions`,
                `/api/kennels/${alt}/versions?inhalt=0`,
            ]) {
                VersionenSchlankTests.erwarte((await this.rest(pfad, nutzer)).status, 404, `${wer} ${pfad}`);
            }
            const ctx = nutzer ? user(nutzer) : ANON;
            for (const [name, args] of [
                ['get_kennel_brief', { id: alt }],
                ['get_kennel_versions', { id: alt }],
            ] as const) {
                if (!(await this.tool(name, args, ctx)).isError) throw new Error(`${wer} ${name} ${alt} lesbar`);
            }
            // Bestehender Einzelabruf (unveraendert): auch er prueft eine alte Versions-GUID am Kopf.
            VersionenSchlankTests.erwarte((await this.rest(`/api/kennels/${alt}`, nutzer)).status, 404, `${wer} GET /api/kennels/:altGUID`);
        }
        // Der Besitzer: :id als alte Versions-GUID fuehrt auf den Kopf, ?version auf genau diese Version.
        const ueberAlt = await this.brief(`/api/kennels/${alt}/brief`, T.A);
        VersionenSchlankTests.erwarte(ueberAlt.versionId, this.plan[3], ':id alte GUID -> Kopf');
        const genau = await this.brief(`/api/kennels/${alt}/brief?version=${this.plan[1]}`, T.A);
        VersionenSchlankTests.erwarte(genau.versionId, this.plan[1], ':id alte GUID + version');
        const baum = await this.rest(`/api/kennels/${alt}/versions?inhalt=0`, T.A);
        VersionenSchlankTests.erwarte(baum.status, 200, 'Besitzer /versions?inhalt=0 ueber alte GUID');
        VersionenSchlankTests.erwarte((JSON.parse(baum.body) as { data: unknown[] }).data.length, 4, 'ganzer Baum ueber alte GUID');
        VersionenSchlankTests.erwarte(
            (await this.rest(`/api/kennels/${alt}/versions`, T.A)).status,
            200,
            'Besitzer /versions ueber alte GUID',
        );
    }

    // --- 5. Rueckfall ohne KennelKopf -----------------------------------------------------------------------------

    private async rueckfall(): Promise<void> {
        const T = VersionenSchlankTests;
        const intern = (this.deps.kennelsStore as unknown as Intern).prisma;
        await intern.kennelKopf.deleteMany({ where: { lineageId: T.PLAN } });
        try {
            if ((await this.deps.kennelsStore.findKennelHeads([T.PLAN])).length !== 0) throw new Error('KennelKopf-Eintrag noch da');
            VersionenSchlankTests.erwarte(
                (await this.brief(`/api/kennels/${T.PLAN}/brief`, T.A)).versionId,
                this.plan[3],
                'Kopf ohne Eintrag',
            );
            VersionenSchlankTests.erwarte(
                (await this.brief(`/api/kennels/${this.plan[1]}/brief`, T.A)).versionId,
                this.plan[3],
                'Kopf ohne Eintrag ueber alte GUID',
            );
            VersionenSchlankTests.erwarte(
                (await this.rest(`/api/kennels/${T.PLAN}/brief`, null)).status,
                404,
                'ohne Eintrag: Rechte vom Kopf',
            );
        } finally {
            await this.deps.kennelsStore.syncKennelHeads();
        }
    }

    // --- 6. MCP get_kennel_versions -------------------------------------------------------------------------------

    private async mcpVersionenUnveraendert(): Promise<void> {
        const T = VersionenSchlankTests;
        const alt = await this.deps.kennelsController.getVersions(T.PLAN);
        const erwartet = JSON.stringify(
            alt.map((v) => ({
                id: v.id,
                parentId: v.parentId ?? null,
                createdAt: v.createdAt ?? null,
                displayName: (v.config as { name?: string })?.name ?? null,
            })),
            null,
            2,
        );
        for (const id of [T.PLAN, this.plan[0]]) {
            const r = await this.tool('get_kennel_versions', { id }, user(T.A));
            if (r.isError) throw new Error(`get_kennel_versions ${id}: ${r.text}`);
            VersionenSchlankTests.erwarte(r.text, erwartet, `get_kennel_versions ${id}`);
        }
    }

    // --- Helfer ---------------------------------------------------------------------------------------------------

    private rest(pfad: string, nutzer: string | null): Promise<MiniReply> {
        return this.server!.request('GET', pfad, nutzer ? { [MiniHttp.USER]: nutzer } : {});
    }

    private async brief(pfad: string, nutzer: string): Promise<Brief> {
        const r = await this.rest(pfad, nutzer);
        if (r.status !== 200) throw new Error(`${pfad}: ${r.status} ${r.body}`);
        const body = JSON.parse(r.body) as { ok: boolean; data: Brief };
        if (body.ok !== true) throw new Error(`${pfad}: ${r.body}`);
        return body.data;
    }

    private static erwarteBrief(brief: Brief, versionId: string, v: number, parentId: string | null): void {
        VersionenSchlankTests.erwarte(brief.versionId, versionId, `Brief v${v} versionId`);
        VersionenSchlankTests.erwarte(brief.task, VersionenSchlankTests.task(v), `Brief v${v} task`);
        VersionenSchlankTests.erwarte(brief.parentId, parentId, `Brief v${v} parentId`);
        const notizen = VersionenSchlankTests.nodes(v)
            .filter((n) => n.comment)
            .map((n) => ({ dogId: n.id, comment: n.comment }));
        VersionenSchlankTests.erwarte(JSON.stringify(brief.notizen), JSON.stringify(notizen), `Brief v${v} notizen`);
        if (Number.isNaN(Date.parse(brief.createdAt))) throw new Error(`Brief v${v} createdAt: ${brief.createdAt}`);
        VersionenSchlankTests.erwarte(
            JSON.stringify(Object.keys(brief)),
            JSON.stringify(['versionId', 'lineageId', 'createdAt', 'parentId', 'task', 'notizen']),
            'Brief-Schluessel',
        );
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
