/**
 * Kein Community-Edit (fix/kein-community-edit): eine Entitaet ohne Besitzer (Seed, Altbestand, abgegeben) gehoert dem
 * System. Jeder Eingeloggte liest und fuehrt sie aus, aendern, loeschen, einfrieren oder uebernehmen darf sie nur ein
 * Maintainer (SLOPDOGS_MAINTAINER_EMAILS) — vorher durfte das jeder Eingeloggte.
 *
 * 1. Fremder Nutzer: REST (PUT, rename, DELETE, POST /save) -> 403 `system_owned` (POST /save auf einen Dog mit
 *    Besitzer: allgemeines 403); MCP (update_kennel, delete_kennel, save_node, delete_node) -> `system_owned: …`;
 *    freeze_entity und grant_access role=owner (Uebernehmen) -> abgewiesen.
 *    Danach ist nichts veraendert. Lesen (REST, get_kennel) und Ausfuehren (execute_kennel) gehen weiter.
 * 2. Maintainer: REST PUT und DELETE eines Dogs, MCP update_kennel, freeze/unfreeze und delete_kennel gehen.
 * 3. release_ownership: danach aendert auch der bisherige Besitzer nicht mehr.
 * 4. Auto-Mimic: ein Kennel ohne Besitzer bekommt Mimics ohne Besitzer, nie einen des Ausloesers; adoptiert wird nur ein
 *    Mimic der eigenen Hand oder des Systems, nie einer eines Fremden.
 *
 * Globaler Zustand (SLOPDOGS_MAINTAINER_EMAILS, Sperrmenge der Landing) wird im finally zurueckgelegt.
 */
import express from 'express';
import type { IStore } from '../../store/IStore';
import type { Controller } from '../../api/Controller';
import type { KennelController } from '../../api/KennelController';
import { ConfigRouteHandler, ControllerRegistry } from '../../api/routes/ConfigRouteHandler';
import { LandingKennels } from '../../mcp/auth/landingKennels';
import { Maintainers } from '../../mcp/auth/maintainers';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { SYSTEM_OWNED_MESSAGE } from '../../mcp/auth/visibility';
import { getKennelTools } from '../../mcp/tools/kennels';
import { getNodeTools } from '../../mcp/tools/nodes';
import { getAclTools } from '../../mcp/tools/acl';
import type { ToolDeps } from '../../mcp/tools/types';
import { DogRunPolicy } from '../../services/dogAccess';
import type { IKennelConfig, ISerializedDogConfig } from '@martinschmieschek/slopdogs-core/runtime';
import { MiniHttp, type MiniReply } from './miniHttp';
import { TestKennels } from './testKennels';
import type { TestResultSink } from './packageCandidates';

export interface SystemOwnedTestDeps {
    nodesStore: IStore;
    kennelsStore: IStore;
    nodesController: Controller<ISerializedDogConfig>;
    kennelsController: KennelController;
    toolDeps: ToolDeps;
}

export class SystemOwnedTests {
    static readonly KENNEL = 'startup-system-owned';
    private static readonly MAINTAINER = 'UM';
    private static readonly STRANGER = 'U9';
    private static readonly FORMER_OWNER = 'U1';
    private static readonly CODE = 'return "<p>system</p>";';

    constructor(
        private readonly addResult: TestResultSink,
        private readonly deps: SystemOwnedTestDeps,
    ) {}

    async run(): Promise<void> {
        const maintainersBefore = process.env[Maintainers.ENV];
        const lockedBefore = LandingKennels.lockedDogsSnapshot();
        process.env[Maintainers.ENV] = `${SystemOwnedTests.MAINTAINER.toLowerCase()}@test.invalid`;
        // Berechnete Landing-Sperre ohne Test-Dogs: sonst gaelten besitzerlose Dogs bis zur ersten Rechnung als Landing-Dogs.
        LandingKennels.setLockedDogs([]);
        try {
            await this.check(
                'Kein Community-Edit: ohne Besitzer aendert nur ein Maintainer (REST, MCP), Lesen und Ausfuehren bleiben',
                () => this.mutationCases(),
            );
            await this.check(
                'Kein Community-Edit: release_ownership gibt ans System ab, auch der bisherige Besitzer aendert nicht mehr',
                () => this.releaseCases(),
            );
            await this.check('Kein Community-Edit: Auto-Mimic eines Kennels ohne Besitzer gehoert dem System, keine fremden Mimics', () =>
                this.mimicCases(),
            );
        } finally {
            LandingKennels.setLockedDogs(lockedBefore);
            if (maintainersBefore === undefined) delete process.env[Maintainers.ENV];
            else process.env[Maintainers.ENV] = maintainersBefore;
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

    private async mutationCases(): Promise<void> {
        const id = SystemOwnedTests.KENNEL;
        const kennels = new TestKennels(this.deps.nodesStore, this.deps.kennelsController);
        const server = await MiniHttp.start(this.restApp());
        try {
            await kennels.removeLeftovers([id]);
            const dog = await kennels.codeDog('StartupSystemDog', SystemOwnedTests.CODE);
            const spare = await kennels.codeDog('StartupSystemSpare', SystemOwnedTests.CODE);
            await kennels.kennel({ id, name: 'System', dogIds: [dog.lineageId], visibility: 'public', ownerId: null });
            const stranger = SystemOwnedTests.user(SystemOwnedTests.STRANGER);
            const maintainer = SystemOwnedTests.user(SystemOwnedTests.MAINTAINER);
            const as = (userId: string) => ({ [MiniHttp.USER]: userId, accept: 'application/json' });
            const changed = `return "<p>changed</p>";`;

            // 1. Fremder Nutzer: jeder Schreibweg prallt ab.
            const strangerRest: Array<[string, string, unknown]> = [
                ['PUT', `/api/kennels/${id}`, { name: 'Hijacked' }],
                ['PATCH', `/api/kennels/${id}/rename`, { displayName: 'Hijacked' }],
                ['DELETE', `/api/kennels/${id}`, undefined],
                ['PUT', `/api/nodes/${dog.lineageId}`, { theRun: changed }],
                ['PATCH', `/api/nodes/${dog.lineageId}/rename`, { displayName: 'Hijacked' }],
                ['DELETE', `/api/nodes/${dog.lineageId}`, undefined],
            ];
            for (const [method, path, body] of strangerRest) {
                SystemOwnedTests.expectSystemOwned(
                    `REST ${method} ${path}`,
                    await server.request(method, path, as(SystemOwnedTests.STRANGER), body),
                );
            }
            SystemOwnedTests.expectSystemOwned(
                'REST POST /save',
                await server.request('POST', '/save', as(SystemOwnedTests.STRANGER), { id: dog.lineageId, tsCode: changed }),
            );
            // Gegenprobe: ein fremder Dog MIT Besitzer bleibt beim allgemeinen 403, kein system_owned.
            const owned = await kennels.codeDog('StartupOwnedDog', SystemOwnedTests.CODE, {
                visibility: 'public',
                ownerId: SystemOwnedTests.FORMER_OWNER,
            });
            const ownedSave = await server.request('POST', '/save', as(SystemOwnedTests.STRANGER), {
                id: owned.lineageId,
                tsCode: changed,
            });
            if (ownedSave.status !== 403 || (JSON.parse(ownedSave.body || '{}') as { error?: string }).error === 'system_owned')
                throw new Error(`REST POST /save auf fremden Dog mit Besitzer: ${ownedSave.status} ${ownedSave.body}`);

            const strangerTools: Array<[string, Record<string, unknown>]> = [
                ['update_kennel', { id, name: 'Hijacked' }],
                ['delete_kennel', { id }],
                ['save_node', { id: dog.lineageId, tsCode: changed }],
                ['delete_node', { id: dog.lineageId }],
            ];
            for (const [name, args] of strangerTools) {
                const refused = await this.tool(name).handler(args, stranger, this.deps.toolDeps);
                if (!refused.isError || refused.content[0]?.text !== `system_owned: ${SYSTEM_OWNED_MESSAGE}`)
                    throw new Error(`${name} fuer Fremde: ${refused.content[0]?.text}`);
            }
            const aclRefusals: Array<[string, Record<string, unknown>]> = [
                ['freeze_entity', { entity_type: 'kennel', id }],
                ['grant_access', { entity_type: 'node', id: dog.lineageId, user: 'u9@test.invalid', role: 'owner' }],
            ];
            for (const [name, args] of aclRefusals) {
                const refused = await this.tool(name).handler(args, stranger, this.deps.toolDeps);
                if (!refused.isError || refused.content[0]?.text !== SYSTEM_OWNED_MESSAGE)
                    throw new Error(`${name} fuer Fremde: ${refused.content[0]?.text}`);
            }
            await this.expectUntouched(id, dog.lineageId);

            // Lesen und Ausfuehren bleiben.
            const read = await server.request('GET', `/api/kennels/${id}`, as(SystemOwnedTests.STRANGER));
            const rights = (JSON.parse(read.body || '{}') as { data?: { myRights?: { read?: boolean; edit?: boolean; own?: boolean } } })
                .data?.myRights;
            if (read.status !== 200 || !rights?.read || rights.edit || rights.own)
                throw new Error(`REST GET fuer Fremde: ${read.status} ${JSON.stringify(rights)}`);
            const got = await this.tool('get_kennel').handler({ id }, stranger, this.deps.toolDeps);
            if (got.isError) throw new Error(`get_kennel fuer Fremde: ${got.content[0]?.text}`);
            const ran = await this.tool('execute_kennel').handler({ id }, stranger, this.deps.toolDeps);
            if (ran.isError || !ran.content[0]?.text.includes('system'))
                throw new Error(`execute_kennel fuer Fremde: ${ran.content[0]?.text}`);

            // 2. Maintainer: aendern, einfrieren, loeschen.
            const put = await server.request('PUT', `/api/nodes/${dog.lineageId}`, as(SystemOwnedTests.MAINTAINER), { theRun: changed });
            if (put.status !== 200) throw new Error(`REST PUT fuer Maintainer: ${put.status} ${put.body}`);
            const removed = await server.request('DELETE', `/api/nodes/${spare.lineageId}`, as(SystemOwnedTests.MAINTAINER));
            if (removed.status !== 200) throw new Error(`REST DELETE fuer Maintainer: ${removed.status} ${removed.body}`);
            const maintainerTools: Array<[string, Record<string, unknown>]> = [
                ['update_kennel', { id, name: 'Maintained' }],
                ['freeze_entity', { entity_type: 'kennel', id }],
                ['unfreeze_entity', { entity_type: 'kennel', id }],
                ['delete_kennel', { id }],
            ];
            for (const [name, args] of maintainerTools) {
                const result = await this.tool(name).handler(args, maintainer, this.deps.toolDeps);
                if (result.isError) throw new Error(`${name} fuer Maintainer: ${result.content[0]?.text}`);
            }
            if ((await this.deps.kennelsController.getById(id)).ok) throw new Error('delete_kennel des Maintainers hat nicht geloescht');
        } finally {
            await server.close();
            await kennels.cleanup();
        }
    }

    private async releaseCases(): Promise<void> {
        const kennels = new TestKennels(this.deps.nodesStore, this.deps.kennelsController);
        try {
            const owner = SystemOwnedTests.user(SystemOwnedTests.FORMER_OWNER);
            const dog = await kennels.codeDog('StartupReleasedDog', SystemOwnedTests.CODE, {
                visibility: 'public',
                ownerId: SystemOwnedTests.FORMER_OWNER,
                editors: SystemOwnedTests.STRANGER,
            });
            const before = await this.tool('save_node').handler({ id: dog.lineageId, tsCode: 'return 1;' }, owner, this.deps.toolDeps);
            if (before.isError) throw new Error(`save_node vor dem Abgeben: ${before.content[0]?.text}`);
            await kennels.trackDog(dog.lineageId);
            const released = await this.tool('release_ownership').handler(
                { entity_type: 'node', id: dog.lineageId },
                owner,
                this.deps.toolDeps,
            );
            if (released.isError) throw new Error(`release_ownership: ${released.content[0]?.text}`);
            for (const ctx of [owner, SystemOwnedTests.user(SystemOwnedTests.STRANGER)]) {
                const after = await this.tool('save_node').handler({ id: dog.lineageId, tsCode: 'return 2;' }, ctx, this.deps.toolDeps);
                if (!after.isError || !after.content[0]?.text.startsWith('system_owned'))
                    throw new Error(`save_node nach dem Abgeben (${ctx.user?.id}): ${after.content[0]?.text}`);
            }
        } finally {
            await kennels.cleanup();
        }
    }

    /** Ohne Store: die Regeln stehen in DogRunPolicy. */
    private async mimicCases(): Promise<void> {
        const trigger = { userId: SystemOwnedTests.STRANGER, isSuperUser: false } as never;
        const systemKennel = new DogRunPolicy(
            { id: 'k', dogIds: [], ownerId: null, visibility: 'public' } as unknown as IKennelConfig,
            trigger,
        );
        const acl = systemKennel.newMimicAcl();
        if (acl.ownerId !== null || acl.visibility !== 'public') throw new Error(`neuer Mimic im System-Kennel: ${JSON.stringify(acl)}`);

        const ownedKennel = new DogRunPolicy(
            { id: 'k', dogIds: [], ownerId: 'UO', editors: 'UE', visibility: 'public' } as unknown as IKennelConfig,
            trigger,
        );
        const foreign = { ownerId: SystemOwnedTests.STRANGER, visibility: 'public' };
        const system = { ownerId: null, visibility: 'public' };
        const cases: Array<[string, DogRunPolicy, object, boolean]> = [
            ['System-Kennel, fremder Mimic', systemKennel, foreign, false],
            ['System-Kennel, System-Mimic', systemKennel, system, true],
            ['eigener Kennel, fremder Mimic', ownedKennel, foreign, false],
            // B1 (Xata): adoptiert wird nur ein Mimic in eigener Hand des Kennel-Besitzers (bestaetigt) oder ein System-Mimic.
            ['eigener Kennel, Mimic des Besitzers', ownedKennel, { ownerId: 'UO', besitzBestaetigtVon: 'UO', visibility: 'private' }, true],
            ['eigener Kennel, unbestaetigter Mimic des Besitzers', ownedKennel, { ownerId: 'UO', visibility: 'private' }, false],
            [
                'eigener Kennel, Mimic eines Editors',
                ownedKennel,
                { ownerId: 'UE', besitzBestaetigtVon: 'UE', visibility: 'private' },
                false,
            ],
            ['eigener Kennel, System-Mimic', ownedKennel, system, true],
        ];
        for (const [label, policy, mimic, expected] of cases) {
            if (policy.mayAdopt(mimic) !== expected) throw new Error(`mayAdopt ${label}: ${!expected}`);
        }
    }

    /** Nach den abgewiesenen Versuchen: eine Kennel-Version mit altem Namen, eine Dog-Version mit altem Code. */
    private async expectUntouched(kennelId: string, dogLineage: string): Promise<void> {
        const kennelRows = await this.deps.kennelsStore.findByLineage('KennelConfig', kennelId);
        const head = await this.deps.kennelsController.getById(kennelId);
        if (kennelRows.length !== 1 || !head.ok || head.data?.name !== 'System')
            throw new Error(`Kennel veraendert: ${kennelRows.length} Versionen, Name ${head.data?.name}`);
        const dogRows = await this.deps.nodesStore.findByLineageId(dogLineage);
        const code = dogRows.length === 1 ? (JSON.parse(String(dogRows[0].serializedDogConfig)) as { theRun?: string }).theRun : null;
        if (code !== SystemOwnedTests.CODE) throw new Error(`Dog veraendert: ${dogRows.length} Versionen`);
    }

    private restApp(): express.Application {
        const registry = new ControllerRegistry();
        registry.register('nodes', this.deps.nodesController);
        registry.register('kennels', this.deps.kennelsController);
        const app = express();
        app.use(express.json());
        app.use(MiniHttp.identity());
        new ConfigRouteHandler(registry, this.deps.kennelsStore).registerRoutes(app, '/api');
        return app;
    }

    private tool(name: string) {
        const tool = [...getKennelTools(), ...getNodeTools(), ...getAclTools()].find((t) => t.name === name);
        if (!tool) throw new Error(`Werkzeug ${name} fehlt`);
        return tool;
    }

    private static expectSystemOwned(via: string, reply: MiniReply): void {
        const body = JSON.parse(reply.body || '{}') as { error?: string; error_description?: string };
        if (reply.status !== 403 || body.error !== 'system_owned' || body.error_description !== SYSTEM_OWNED_MESSAGE)
            throw new Error(`${via} fuer Fremde: ${reply.status} ${reply.body}`);
    }

    private static user(id: string): AuthCtx {
        return { user: { id, email: `${id.toLowerCase()}@test.invalid`, name: null }, isSuperUser: false };
    }
}
