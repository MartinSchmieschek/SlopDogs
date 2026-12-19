/**
 * Lineage-Zuordnung (0.11.2): ein Speichern bleibt in der Lineage des Dogs, den es speichert, und Rechte wie Inhalt einer
 * Dog-Lineage kommen von ihrem Kopf nach der Dog-Kopfregel (store/DogKopfRegel.ts).
 *
 * 1. save_node und PUT /api/nodes mit der lineageId eines anderen Dogs: abgelehnt (lineage_refused, REST 403), die andere
 *    Lineage bleibt, wie sie war. POST /save mit unbekannter id beginnt immer eine neue Lineage mit frischer id — gleich,
 *    welche lineageId mitkommt und ob es sie gibt (dieselbe Antwort).
 * 2. Editoren speichern weiter, der Besitzer auch mit der eigenen lineageId in serializedDogConfig; Besitzer, Listen und
 *    Sichtbarkeit kommen nie aus serializedDogConfig.
 * 3. Kennel-IDs: keine Dog-Zeile in einer Kennel-Lineage, kein Kennel mit der Lineage eines Dogs (MCP, REST, Import mit
 *    importTarget — ohne dass Dogs geschrieben werden). IDs in GUID-Form sind fuer neue Kennels gesperrt, gleich ob es sie
 *    gibt. Ein Import ohne Ziel weicht auf eine freie ID aus, wenn die vorgeschlagene schon eine Lineage ist.
 * 4. Dog-Kopfregel: v1 SerializedDog oeffentlich, v2 MimicDog privat — Lesen, Versionen und Liste folgen v2; der Besitzer
 *    liest und speichert auf v2; Umbenennen laesst jeder Zeile ihren Typ.
 * 5. Dog-Kopfregel im Lauf und Export: SerializedDog oeffentlich, MimicDog oeffentlich, SerializedDog privat (neueste) —
 *    der Export eines oeffentlichen Kennels gibt Fremden keinen Code dieser Lineage, und sie ist kein Mimic-Kandidat mehr,
 *    auch nicht im Rueckfall der Kandidatenliste und auch dann nicht, wenn Konfigs NUL-Zeichen tragen.
 * 6. Loeschen, Versionen und Umbenennen ueber /api/nodes treffen nur Dog-Zeilen, ueber /api/kennels nur Kennel-Zeilen — auch
 *    wenn ein Dog so heisst wie ein Kennel. Geloescht wird die Lineage der Entitaet, deren Rechte geprueft wurden.
 * 7. Rechte kommen vom Kopf der aufgeloesten Lineage, auch wenn eine aeltere Version ueber ihren Namen gefunden wird.
 * 8. Wird die Kopfversion geloescht, behaelt der neue Kopf die Rechte des alten (Dogs und Kennels).
 * 9. POST /save nimmt nur Strings als id und tsCode; ein Fehler beim Speichern kommt nur als Code zurueck.
 * Dazu: update_kennel eines Editors aendert keine Rechte (Besitzer, Listen, frozen).
 */
import express from 'express';
import type { IStore } from '../../store/IStore';
import type { IKennelStatsStore } from '../../store/IKennelStatsStore';
import type { Controller } from '../../api/Controller';
import type { KennelController } from '../../api/KennelController';
import { KennelRunHandler, type IKennelRunDeps } from '../../api/routes/KennelRunHandler';
import { ConfigRouteHandler, ControllerRegistry } from '../../api/routes/ConfigRouteHandler';
import { KennelBundleHandler } from '../../api/routes/KennelBundleHandler';
import { KennelCallCounter } from '../../services/KennelCallCounter';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { getKennelTools } from '../../mcp/tools/kennels';
import { getNodeTools } from '../../mcp/tools/nodes';
import { getAclTools } from '../../mcp/tools/acl';
import type { ToolDeps } from '../../mcp/tools/types';
import { generateLineageId, generateVersionId } from '../../api/utils/versioning';
import type { ISerializedDogConfig } from '@martinschmieschek/slopdogs-core/runtime';
import { MiniHttp, type MiniReply } from './miniHttp';
import { TestKennels } from './testKennels';
import type { TestResultSink } from './packageCandidates';

export interface LineageZuordnungTestDeps {
    nodesStore: IStore;
    kennelsStore: IStore & IKennelStatsStore;
    nodesController: Controller<ISerializedDogConfig>;
    kennelsController: KennelController;
    baseDogsMap: IKennelRunDeps['baseDogsMap'];
    toolDepsFor: (handler: KennelRunHandler) => ToolDeps;
}

export class LineageZuordnungTests {
    static readonly KENNEL = 'startup-lineage-kennel';
    static readonly QUELLE = 'startup-lineage-quelle';
    static readonly TEAM = 'startup-lineage-team';
    static readonly RUECKWEG = 'startup-lineage-rueckweg';
    static readonly KOPF = 'startup-lineage-kopf';
    private static readonly BESITZER = 'UL1';
    private static readonly ANDERER = 'UL2';
    private static readonly ANON: AuthCtx = { user: null, isSuperUser: false };

    private readonly handler: KennelRunHandler;
    private readonly kennels: TestKennels;
    private server: MiniHttp | null = null;

    constructor(
        private readonly addResult: TestResultSink,
        private readonly deps: LineageZuordnungTestDeps,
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
            const T = LineageZuordnungTests;
            await this.kennels.removeLeftovers([T.KENNEL, T.QUELLE, T.TEAM, T.RUECKWEG, T.KOPF]);
            this.server = await MiniHttp.start(this.app());
            await this.check('Lineage-Zuordnung: Speichern bleibt in der Lineage des Dogs (save_node, PUT, POST /save)', () =>
                this.fremdeLineage(),
            );
            await this.check('Lineage-Zuordnung: Editor und Besitzer speichern weiter, Rechte nie aus serializedDogConfig', () =>
                this.legitim(),
            );
            await this.check('Lineage-Zuordnung: Kennel-IDs und Dog-Lineages bleiben getrennt (MCP, REST, Import)', () => this.kennelIds());
            await this.check('Dog-Kopfregel: Rechte und Inhalt vom neuesten Dog der Lineage, auch als MimicDog', () => this.mimicKopf());
            await this.check('Dog-Kopfregel: Lauf und Export nehmen die Rechte vom neuesten Dog, auch nach einem Typwechsel zurueck', () =>
                this.rueckweg(),
            );
            await this.check('Lineage-Zuordnung: Loeschen und Versionen bleiben bei der geprueften Entitaet und ihrer Art', () =>
                this.loeschenBeiDerArt(),
            );
            await this.check('Rechte vom Kopf: auch eine Version, die ueber ihren Namen gefunden wird', () => this.rechteVomKopf());
            await this.check('Rechte vom Kopf: nach dem Loeschen der Kopfversion gelten die bisherigen Rechte weiter', () =>
                this.kopfversionGeloescht(),
            );
            await this.check('POST /save: id und tsCode nur als String, Fehler nur als Code', () => this.saveEingabe());
        } finally {
            await this.server?.close();
            await this.kennels.cleanup();
        }
    }

    // --- 1. Andere Lineage ------------------------------------------------------------------------------------------

    private async fremdeLineage(): Promise<void> {
        const T = LineageZuordnungTests;
        const ziel = await this.kennels.codeDog('StartupLineageZiel', 'return "ziel";', { visibility: 'private', ownerId: T.BESITZER });
        const eigen = await this.kennels.codeDog('StartupLineageEigen', 'return "eigen";', { visibility: 'public', ownerId: T.ANDERER });

        const mcp = await this.tool(
            'save_node',
            { id: eigen.lineageId, tsCode: 'return 1;', serializedDogConfig: { lineageId: ziel.lineageId } },
            T.ANDERER,
        );
        if (!mcp.isError || !mcp.text.startsWith('lineage_refused')) throw new Error(`save_node: ${mcp.text}`);
        T.abgelehnt(
            'PUT',
            await this.rest('PUT', `/api/nodes/${eigen.lineageId}`, T.ANDERER, { lineageId: ziel.lineageId, theRun: 'return 2;' }),
        );
        // POST /save mit unbekannter id: neue Lineage mit frischer id — dieselbe Antwort fuer eine bestehende und eine neue Angabe.
        const neu = generateLineageId();
        for (const [i, angabe] of [ziel.lineageId, ziel.versionId, LineageZuordnungTests.KENNEL, neu].entries()) {
            const angelegt = await this.rest('POST', '/save', T.ANDERER, {
                id: `startup-lineage-neu-${Date.now()}-${i}`,
                tsCode: `return ${i};`,
                serializedDogConfig: { lineageId: angabe },
            });
            const lineage = (JSON.parse(angelegt.body || '{}') as { lineageId?: string }).lineageId;
            if (lineage) await this.kennels.trackDog(lineage);
            if (angelegt.status !== 200 || !lineage || lineage === angabe)
                throw new Error(`POST /save ohne Vorgaenger (${i}): ${angelegt.status} ${angelegt.body}`);
        }
        if ((await this.deps.nodesStore.findAllVersions('SerializedDog', neu)).length !== 0) throw new Error('angegebene Lineage angelegt');

        await this.unveraendert(ziel, 'Ziel');
        await this.unveraendert(eigen, 'eigener Dog');
        for (const pfad of [`/api/nodes/${ziel.lineageId}`, `/api/nodes/${ziel.lineageId}/versions`]) {
            const anonym = await this.rest('GET', pfad, null);
            if (anonym.status !== 404) throw new Error(`anonym ${pfad}: ${anonym.status}`);
        }
    }

    // --- 2. Legitime Wege ------------------------------------------------------------------------------------------

    private async legitim(): Promise<void> {
        const T = LineageZuordnungTests;
        const dog = await this.kennels.codeDog('StartupLineageTeam', 'return "v1";', {
            visibility: 'private',
            ownerId: T.BESITZER,
            editors: T.ANDERER,
        });
        const editor = await this.tool(
            'save_node',
            {
                id: dog.lineageId,
                tsCode: 'return "v2";',
                serializedDogConfig: { lineageId: dog.lineageId, ownerId: T.ANDERER, visibility: 'public', editors: [] },
            },
            T.ANDERER,
        );
        if (editor.isError) throw new Error(`save_node des Editors: ${editor.text}`);
        const put = await this.rest('PUT', `/api/nodes/${dog.lineageId}`, T.ANDERER, { lineageId: dog.lineageId, theRun: 'return "v3";' });
        if (put.status !== 200) throw new Error(`PUT des Editors: ${put.status} ${put.body}`);
        const besitzer = await this.tool(
            'save_node',
            { id: dog.lineageId, tsCode: 'return "v4";', serializedDogConfig: { lineageId: dog.lineageId } },
            T.BESITZER,
        );
        if (besitzer.isError) throw new Error(`save_node des Besitzers: ${besitzer.text}`);
        await this.kennels.trackDog(dog.lineageId);

        const kopf = (await this.deps.nodesController.getById(dog.lineageId)).data as Record<string, unknown> | null;
        if (kopf?.theRun !== 'return "v4";') throw new Error(`Kopf nach dem Speichern: ${String(kopf?.theRun)}`);
        if (kopf.ownerId !== T.BESITZER || kopf.visibility !== 'private' || !String(kopf.editors ?? '').includes(T.ANDERER))
            throw new Error(`Rechte aus serializedDogConfig uebernommen: ${JSON.stringify([kopf.ownerId, kopf.visibility, kopf.editors])}`);
        const zeilen = await this.deps.nodesStore.findAllVersions('SerializedDog', dog.lineageId);
        if (zeilen.length !== 4) throw new Error(`Versionen: ${zeilen.length} statt 4`);

        await this.kennels.kennel({
            id: T.TEAM,
            name: 'Lineage Team',
            dogIds: [],
            task: 'alt',
            visibility: 'private',
            ownerId: T.BESITZER,
            editors: [T.ANDERER],
        });
        const update = await this.tool(
            'update_kennel',
            { id: T.TEAM, task: 'neu', ownerId: T.ANDERER, editors: [], frozen: true },
            T.ANDERER,
        );
        if (update.isError) throw new Error(`update_kennel des Editors: ${update.text}`);
        const team = (await this.deps.kennelsController.getById(T.TEAM)).data as Record<string, unknown> | null;
        if (team?.task !== 'neu' || team.ownerId !== T.BESITZER || !String(team.editors ?? '').includes(T.ANDERER) || team.frozen)
            throw new Error(`update_kennel des Editors: ${JSON.stringify([team?.task, team?.ownerId, team?.editors, team?.frozen])}`);
    }

    // --- 3. Kennel-IDs ---------------------------------------------------------------------------------------------

    private async kennelIds(): Promise<void> {
        const T = LineageZuordnungTests;
        await this.kennels.kennel({
            id: T.KENNEL,
            name: 'Lineage Kennel',
            dogIds: [],
            task: 'Aufgabe',
            visibility: 'private',
            ownerId: T.BESITZER,
        });
        const eigen = await this.kennels.codeDog('StartupLineageKennelDog', 'return "k";', { visibility: 'public', ownerId: T.ANDERER });
        const fremd = await this.kennels.codeDog('StartupLineageFremd', 'return "f";', { visibility: 'private', ownerId: T.BESITZER });

        const inKennel = await this.tool(
            'save_node',
            { id: eigen.lineageId, tsCode: 'return 5;', serializedDogConfig: { lineageId: T.KENNEL } },
            T.ANDERER,
        );
        if (!inKennel.isError || !inKennel.text.startsWith('lineage_refused'))
            throw new Error(`save_node in Kennel-Lineage: ${inKennel.text}`);
        const loeschen = await this.rest('DELETE', `/api/nodes/${T.KENNEL}`, T.ANDERER);
        if (loeschen.status !== 404) throw new Error(`DELETE /api/nodes/<Kennel>: ${loeschen.status} ${loeschen.body}`);
        const kennel = await this.deps.kennelsController.getById(T.KENNEL);
        if (!kennel.ok || (kennel.data as { task?: string } | null)?.task !== 'Aufgabe')
            throw new Error('Kennel nach dem Versuch veraendert');

        // IDs in GUID-Form: gesperrt, gleich ob es sie als Dog-Lineage, Versions-GUID oder gar nicht gibt.
        for (const guid of [fremd.lineageId, fremd.versionId, generateLineageId()]) {
            const mcp = await this.tool('create_kennel', { id: guid, name: 'Lineage Kopie', dogIds: [] }, T.ANDERER);
            if (!mcp.isError || !mcp.text.includes('GUID')) throw new Error(`create_kennel mit GUID: ${mcp.text}`);
            const rest = await this.rest('POST', '/api/kennels', T.ANDERER, { id: guid, name: 'Lineage Kopie', dogIds: [] });
            if (rest.status !== 409 || (JSON.parse(rest.body) as { error?: string }).error !== 'id_reserved')
                throw new Error(`POST /api/kennels mit GUID: ${rest.status} ${rest.body}`);
        }
        // Eine Dog-Lineage mit Namen (Altbestand): vergeben.
        const altLinie = `startup-lineage-alt-${Date.now()}`;
        const alt = await this.kennels.codeDog(
            'StartupLineageAlt',
            'return "alt";',
            { visibility: 'private', ownerId: T.BESITZER },
            altLinie,
        );
        const vergeben = await this.rest('POST', '/api/kennels', T.ANDERER, { id: altLinie, name: 'Lineage Alt', dogIds: [] });
        if (vergeben.status !== 409 || (JSON.parse(vergeben.body) as { error?: string }).error !== 'id_taken')
            throw new Error(`POST /api/kennels mit Dog-Lineage: ${vergeben.status} ${vergeben.body}`);

        // Import: mit importTarget auf eine Dog-Lineage abgelehnt, bevor ein Dog entsteht; ohne Ziel wie bisher.
        await this.kennels.kennel({
            id: T.QUELLE,
            name: 'Lineage Quelle',
            dogIds: [eigen.lineageId],
            visibility: 'public',
            ownerId: T.ANDERER,
        });
        const bundle = JSON.parse((await this.rest('GET', `/api/kennels/${T.QUELLE}/export`, T.ANDERER)).body) as Record<string, unknown>;
        const vorher = (await this.deps.nodesStore.findLatestByType('SerializedDog', 'StartupLineageKennelDog')).length;
        const ziel = await this.rest('POST', '/api/kennels/import', T.ANDERER, {
            ...bundle,
            importTarget: { kennelId: fremd.lineageId, name: 'Lineage Import' },
        });
        if (ziel.status !== 409) throw new Error(`Import auf Dog-Lineage: ${ziel.status} ${ziel.body}`);
        const zielAlt = await this.rest('POST', '/api/kennels/import', T.ANDERER, {
            ...bundle,
            importTarget: { kennelId: altLinie, name: 'Lineage Import' },
        });
        if (zielAlt.status !== 400) throw new Error(`Import auf benannte Dog-Lineage: ${zielAlt.status} ${zielAlt.body}`);
        const nachher = (await this.deps.nodesStore.findLatestByType('SerializedDog', 'StartupLineageKennelDog')).length;
        if (nachher !== vorher) throw new Error(`Import auf Dog-Lineage hat Dogs geschrieben: ${vorher} -> ${nachher}`);
        const normal = await this.rest('POST', '/api/kennels/import', T.ANDERER, bundle);
        const antwort = JSON.parse(normal.body) as { kennelId?: string; idMap?: Record<string, string> };
        if (normal.status !== 200 || !antwort.kennelId) throw new Error(`Import ohne Ziel: ${normal.status} ${normal.body}`);
        this.kennels.track(antwort.kennelId);
        for (const lineage of Object.values(antwort.idMap ?? {})) await this.kennels.trackDog(lineage);
        // Ohne Ziel, vorgeschlagen ist eine Dog-Lineage: der Import weicht auf eine freie ID aus.
        const kennelTeil = (bundle.kennel ?? {}) as Record<string, unknown>;
        const ausweichen = await this.rest('POST', '/api/kennels/import', T.ANDERER, {
            ...bundle,
            kennel: { ...kennelTeil, kennelId: altLinie },
        });
        const frei = JSON.parse(ausweichen.body) as { kennelId?: string; idMap?: Record<string, string> };
        if (frei.kennelId) this.kennels.track(frei.kennelId);
        for (const lineage of Object.values(frei.idMap ?? {})) await this.kennels.trackDog(lineage);
        if (ausweichen.status !== 200 || !frei.kennelId || frei.kennelId === altLinie || !frei.kennelId.startsWith(altLinie))
            throw new Error(`Import ohne Ziel auf Dog-Lineage: ${ausweichen.status} ${ausweichen.body}`);

        await this.unveraendert(alt, 'benannte Dog-Lineage nach Kennel-Versuchen');
        await this.unveraendert(fremd, 'Dog nach Kennel-Versuchen');
        await this.unveraendert(eigen, 'eigener Dog nach Kennel-Versuchen');
    }

    // --- 4. Dog-Kopfregel ------------------------------------------------------------------------------------------

    private async mimicKopf(): Promise<void> {
        const T = LineageZuordnungTests;
        const name = 'StartupLineageMisch';
        const alt = await this.kennels.codeDog(name, 'return "oeffentlich";', { visibility: 'public', ownerId: T.BESITZER });
        const kopfId = generateVersionId();
        const lineageId = alt.lineageId;
        await this.deps.nodesStore.save({
            id: kopfId,
            type: 'MimicDog',
            lineageId,
            parentId: alt.versionId,
            displayName: name,
            serializedDogConfig: JSON.stringify({
                id: kopfId,
                lineageId,
                parentId: alt.versionId,
                displayName: name,
                imitates: 'StartupLineagePact',
                theRun: 'return "privat";',
                parentsRequired: [],
                parentsOptional: [],
            }),
            visibility: 'private',
            ownerId: T.BESITZER,
            besitzBestaetigtVon: T.BESITZER,
            createdAt: new Date(Date.now() + 1000),
        });
        await this.kennels.trackDog(lineageId);

        for (const pfad of [`/api/nodes/${lineageId}`, `/api/nodes/${lineageId}/versions`, `/api/nodes/${alt.versionId}/versions`]) {
            const anonym = await this.rest('GET', pfad, null);
            if (anonym.status !== 404) throw new Error(`anonym ${pfad}: ${anonym.status}`);
        }
        const versionen = await this.tool('get_node_versions', { id: lineageId }, null);
        if (!versionen.isError) throw new Error(`get_node_versions anonym: ${versionen.text.slice(0, 120)}`);
        const liste = await this.rest('GET', `/api/nodes?search=${name}`, null);
        if (liste.body.includes(lineageId)) throw new Error('Liste zeigt die Lineage anonym');

        const besitzer = await this.rest('GET', `/api/nodes/${lineageId}`, T.BESITZER);
        if (!besitzer.body.includes('return \\"privat\\";'))
            throw new Error(`Besitzer liest nicht den Kopf: ${besitzer.body.slice(0, 200)}`);
        const gespeichert = await this.tool(
            'save_node',
            { id: lineageId, tsCode: 'return "privat 2";', serializedDogConfig: { imitates: 'StartupLineagePact' } },
            T.BESITZER,
        );
        if (gespeichert.isError) throw new Error(`save_node des Besitzers: ${gespeichert.text}`);
        await this.kennels.trackDog(lineageId);
        const neu = (await this.deps.nodesStore.findAllVersions('SerializedDog', lineageId))[0] as {
            parentId?: string | null;
            type?: string;
        };
        if (neu.parentId !== kopfId || neu.type !== 'MimicDog') throw new Error(`neue Version: parent ${neu.parentId}, Typ ${neu.type}`);

        const umbenannt = await this.rest('PATCH', `/api/nodes/${lineageId}/rename`, T.BESITZER, { displayName: `${name}Neu` });
        if (umbenannt.status !== 200) throw new Error(`rename: ${umbenannt.status} ${umbenannt.body}`);
        const typen = (await this.deps.nodesStore.findAllVersions('SerializedDog', lineageId)).map((z) => z.type).sort();
        if (JSON.stringify(typen) !== JSON.stringify(['MimicDog', 'MimicDog', 'SerializedDog']))
            throw new Error(`Typen nach rename: ${JSON.stringify(typen)}`);
    }

    // --- 5. Rueckweg des Typs ---------------------------------------------------------------------------------------

    private async rueckweg(): Promise<void> {
        const T = LineageZuordnungTests;
        const name = 'StartupLineageRueckweg';
        const lineageId = generateLineageId();
        const zeile = async (type: string, visibility: string, theRun: string, versatzMs: number, extra: Record<string, unknown> = {}) => {
            const id = generateVersionId();
            await this.deps.nodesStore.save({
                id,
                type,
                lineageId,
                parentId: null,
                displayName: name,
                serializedDogConfig: JSON.stringify({
                    id,
                    lineageId,
                    displayName: name,
                    theRun,
                    parentsRequired: [],
                    parentsOptional: [],
                    ...extra,
                }),
                visibility,
                ownerId: T.BESITZER,
                besitzBestaetigtVon: T.BESITZER,
                createdAt: new Date(Date.now() + versatzMs),
            });
        };
        await zeile('SerializedDog', 'public', 'return "eins";', 0);
        await zeile('MimicDog', 'public', 'return "zwei";', 1000, { imitates: 'StartupLineageRueckwegPact' });
        await zeile('SerializedDog', 'private', 'return "drei-privat";', 2000);
        await this.kennels.trackDog(lineageId);
        await this.kennels.kennel({
            id: T.RUECKWEG,
            name: 'Lineage Rueckweg',
            dogIds: [lineageId],
            visibility: 'public',
            ownerId: T.BESITZER,
        });

        const exp = await this.rest('GET', `/api/kennels/${T.RUECKWEG}/export`, T.ANDERER);
        if (exp.status !== 200) throw new Error(`Export: ${exp.status} ${exp.body.slice(0, 200)}`);
        if (exp.body.includes('drei-privat') || exp.body.includes('return \\"zwei\\"'))
            throw new Error('Export gibt Code der privaten Lineage heraus');
        const besitzer = await this.rest('GET', `/api/kennels/${T.RUECKWEG}/export`, T.BESITZER);
        if (!besitzer.body.includes('drei-privat')) throw new Error('Export des Besitzers ohne den Kopf');
        const mimics = await this.deps.nodesStore.findMimicHeads();
        if (mimics.some((m) => m.lineageId === lineageId)) throw new Error('Lineage mit SerializedDog-Kopf ist Mimic-Kandidat');

        // Konfigs mit NUL-Zeichen (gespeichert ueber den Controller): die Kandidatenliste bleibt lesbar und folgt der
        // Kopfregel — schmaler Weg und Rueckfall.
        const pact = 'StartupLineageNulPact';
        const nulDog = await this.deps.nodesController.save({
            id: `startup-lineage-nul-${Date.now()}`,
            displayName: 'StartupLineageNul',
            theRun: 'return "nul";',
            description: 'a\u0000b',
            visibility: 'public',
            ownerId: T.BESITZER,
        } as never);
        const nulMimic = await this.deps.nodesController.save({
            id: `startup-lineage-nul-mimic-${Date.now()}`,
            displayName: 'StartupLineageNulMimic',
            theRun: 'return "nul mimic";',
            description: 'c\u0000d',
            imitates: pact,
            parentsRequired: [],
            parentsOptional: [],
            visibility: 'public',
            ownerId: T.BESITZER,
        } as never);
        const nulLinien = [nulDog, nulMimic].map((r) => (r.data as { lineageId?: string } | null)?.lineageId ?? '');
        for (const l of nulLinien) if (l) await this.kennels.trackDog(l);
        if (!nulDog.ok || !nulMimic.ok || nulLinien.some((l) => !l))
            throw new Error(`Speichern mit NUL: ${nulDog.error ?? nulMimic.error}`);
        const lauf = this.handler as unknown as {
            readMimicCandidates(): Promise<Array<{ lineageId: string; imitates: string | null }>>;
            readMimicCandidatesFull(): Promise<Array<{ lineageId: string; imitates: string | null }>>;
        };
        for (const [weg, liste] of [
            ['schmal', await lauf.readMimicCandidates()],
            ['Rueckfall', await lauf.readMimicCandidatesFull()],
        ] as const) {
            if (liste.some((k) => k.lineageId === lineageId)) throw new Error(`${weg}: Lineage mit SerializedDog-Kopf ist Mimic-Kandidat`);
            if (liste.some((k) => k.lineageId === nulLinien[0])) throw new Error(`${weg}: SerializedDog ist Mimic-Kandidat`);
            if (!liste.some((k) => k.lineageId === nulLinien[1] && k.imitates === pact))
                throw new Error(`${weg}: Mimic mit NUL-Zeichen fehlt unter den Kandidaten`);
        }
    }

    // --- 6. Loeschen bei der Art --------------------------------------------------------------------------------------

    private async loeschenBeiDerArt(): Promise<void> {
        const T = LineageZuordnungTests;
        const kennelZeilen = async () => (await this.deps.kennelsStore.findAllVersions('KennelConfig', T.KENNEL)).map((z) => z.id).join();
        const vorher = await kennelZeilen();
        if (!vorher) throw new Error('Kennel aus Fall 3 fehlt');
        const namensgleich = await this.kennels.codeDog(T.KENNEL, 'return "gleicher Name";', { visibility: 'public', ownerId: T.ANDERER });

        const versionen = await this.rest('GET', `/api/nodes/${T.KENNEL}/versions`, T.ANDERER);
        if (versionen.status !== 200 || versionen.body.includes(vorher.split(',')[0]) || !versionen.body.includes(namensgleich.versionId))
            throw new Error(`GET /api/nodes/<Kennel-ID>/versions: ${versionen.status} ${versionen.body.slice(0, 200)}`);
        const rest = await this.rest('DELETE', `/api/nodes/${T.KENNEL}`, T.ANDERER);
        if (rest.status !== 200 || (JSON.parse(rest.body) as { lineageId?: string }).lineageId !== namensgleich.lineageId)
            throw new Error(`DELETE /api/nodes/<Kennel-ID>: ${rest.status} ${rest.body}`);
        if ((await kennelZeilen()) !== vorher) throw new Error('DELETE /api/nodes hat Kennel-Zeilen geloescht');

        const zweiter = await this.kennels.codeDog(T.KENNEL, 'return "gleicher Name 2";', { visibility: 'public', ownerId: T.ANDERER });
        const mcp = await this.tool('delete_node', { id: T.KENNEL }, T.ANDERER);
        if (mcp.isError || !mcp.text.includes(zweiter.lineageId)) throw new Error(`delete_node <Kennel-ID>: ${mcp.text}`);
        if ((await kennelZeilen()) !== vorher) throw new Error('delete_node hat Kennel-Zeilen geloescht');
        const kennel = await this.deps.kennelsController.getById(T.KENNEL);
        if (!kennel.ok || (kennel.data as { task?: string } | null)?.task !== 'Aufgabe')
            throw new Error('Kennel nach dem Loeschen veraendert');

        // Umgekehrt: /api/kennels sieht keine Dog-Zeilen.
        const dog = await this.kennels.codeDog('StartupLineageArt', 'return "art";', { visibility: 'private', ownerId: T.ANDERER });
        const kennelWeg = await this.rest('DELETE', `/api/kennels/${dog.lineageId}`, T.ANDERER);
        if (kennelWeg.status !== 404) throw new Error(`DELETE /api/kennels/<Dog-Lineage>: ${kennelWeg.status} ${kennelWeg.body}`);
        const kennelVersionen = await this.rest('GET', `/api/kennels/${dog.lineageId}/versions`, T.ANDERER);
        if (kennelVersionen.status !== 404) throw new Error(`GET /api/kennels/<Dog-Lineage>/versions: ${kennelVersionen.status}`);
        await this.unveraendert(dog, 'Dog nach DELETE /api/kennels');
        // Auch eine Dog-Zeile mit Beschreibung und Icon ist ueber Kennel-Wege kein Kennel (Versions-GUID und Lineage).
        const angelegt = await this.tool(
            'create_node',
            {
                displayName: 'StartupLineageMitText',
                tsCode: 'return "text";',
                description: 'Beschreibung',
                icon: 'x',
                visibility: 'private',
            },
            T.ANDERER,
        );
        const mitText = JSON.parse(angelegt.text || '{}') as { id?: string; lineageId?: string };
        if (angelegt.isError || !mitText.id || !mitText.lineageId) throw new Error(`create_node: ${angelegt.text}`);
        await this.kennels.trackDog(mitText.lineageId);
        for (const ref of [mitText.id, mitText.lineageId]) {
            if ((await this.deps.kennelsController.getById(ref)).ok) throw new Error(`Kennel-Aufloesung findet Dog-Zeile ${ref}`);
            const weg = await this.tool('delete_kennel', { id: ref }, T.ANDERER);
            if (!weg.isError) throw new Error(`delete_kennel <Dog ${ref}>: ${weg.text}`);
            const rest = await this.rest('GET', `/api/kennels/${ref}`, T.ANDERER);
            if (rest.status !== 404) throw new Error(`GET /api/kennels/<Dog ${ref}>: ${rest.status}`);
        }
        await this.unveraendert({ lineageId: mitText.lineageId, versionId: mitText.id }, 'Dog nach Kennel-Wegen');
    }

    // --- 7. Rechte vom Kopf ----------------------------------------------------------------------------------------

    private async rechteVomKopf(): Promise<void> {
        const T = LineageZuordnungTests;
        const name = `StartupLineageAlterName${Date.now()}`;
        const dog = await this.kennels.codeDog('StartupLineageKopfRechte', 'return "v1";', {
            visibility: 'private',
            ownerId: T.BESITZER,
            editors: T.ANDERER,
        });
        const umbenannt = await this.rest('PUT', `/api/nodes/${dog.lineageId}`, T.ANDERER, { displayName: name, theRun: 'return "v2";' });
        if (umbenannt.status !== 200) throw new Error(`PUT des Editors: ${umbenannt.status} ${umbenannt.body}`);
        // Der Besitzer speichert unter anderem Namen und nimmt den Editor heraus (wie revoke_access: eine neue Version).
        const entzogen = await this.deps.nodesController.save({
            id: dog.lineageId,
            displayName: 'StartupLineageKopfRechte',
            theRun: 'return "v3-privat";',
            editors: null,
        } as never);
        if (!entzogen.ok) throw new Error(`Speichern des Besitzers: ${entzogen.error}`);
        await this.kennels.trackDog(dog.lineageId);
        const zeilen = (await this.deps.nodesStore.findAllVersions('SerializedDog', dog.lineageId)).length;

        const kopfVonName = (await this.deps.nodesController.getById(name)).data as Record<string, unknown> | null;
        if (!kopfVonName || String(kopfVonName.editors ?? '').includes(T.ANDERER) || kopfVonName.visibility !== 'private')
            throw new Error(`Rechte ueber den Namen: ${JSON.stringify([kopfVonName?.editors, kopfVonName?.visibility])}`);
        const wege: Array<[string, Promise<{ status: number; body: string }>]> = [
            ['GET', this.rest('GET', `/api/nodes/${name}`, T.ANDERER)],
            ['PUT', this.rest('PUT', `/api/nodes/${name}`, T.ANDERER, { theRun: 'return "x";' })],
            ['POST /save', this.rest('POST', '/save', T.ANDERER, { id: name, tsCode: 'return "x";' })],
            ['DELETE', this.rest('DELETE', `/api/nodes/${name}`, T.ANDERER)],
            ['versions', this.rest('GET', `/api/nodes/${name}/versions`, T.ANDERER)],
        ];
        for (const [weg, antwort] of wege) {
            const a = await antwort;
            if (a.status !== 404) throw new Error(`${weg} ueber den alten Namen: ${a.status} ${a.body.slice(0, 160)}`);
        }
        for (const [werkzeug, args] of [
            ['save_node', { id: name, tsCode: 'return "x";' }],
            ['delete_node', { id: name }],
            ['release_ownership', { entity_type: 'node', id: name }],
            ['freeze_entity', { entity_type: 'node', id: name }],
        ] as Array<[string, Record<string, unknown>]>) {
            const r = await this.tool(werkzeug, args, T.ANDERER);
            if (!r.text.includes('not found') && !r.text.includes('not_found'))
                throw new Error(`${werkzeug} ueber den alten Namen: ${r.text.slice(0, 160)}`);
        }
        const kopf = (await this.deps.nodesController.getById(dog.lineageId)).data as Record<string, unknown> | null;
        if (kopf?.theRun !== 'return "v3-privat";' || kopf.frozen || kopf.ownerId !== T.BESITZER)
            throw new Error(`Kopf veraendert: ${JSON.stringify([kopf?.theRun, kopf?.frozen, kopf?.ownerId])}`);
        if ((await this.deps.nodesStore.findAllVersions('SerializedDog', dog.lineageId)).length !== zeilen)
            throw new Error('neue Version entstanden');
    }

    // --- 8. Kopfversion geloescht ----------------------------------------------------------------------------------

    private async kopfversionGeloescht(): Promise<void> {
        const T = LineageZuordnungTests;
        const DRITTER = 'UL3';
        const dog = await this.kennels.codeDog('StartupLineageKopfweg', 'return "v1-offen";', {
            visibility: 'public',
            ownerId: T.BESITZER,
            editors: `${T.ANDERER},${DRITTER}`,
        });
        const enger = await this.deps.nodesController.save({
            id: dog.lineageId,
            theRun: 'return "v2";',
            visibility: 'private',
            editors: [T.ANDERER],
        } as never);
        if (!enger.ok || !enger.id) throw new Error(`Speichern des Besitzers: ${enger.error}`);
        await this.kennels.trackDog(dog.lineageId);
        const weg = await this.rest('DELETE', `/api/nodes/${enger.id}`, T.ANDERER);
        if (weg.status !== 200 || (JSON.parse(weg.body) as { scope?: string }).scope !== 'version')
            throw new Error(`DELETE der Kopfversion: ${weg.status} ${weg.body}`);
        const kopf = (await this.deps.nodesController.getById(dog.lineageId)).data as Record<string, unknown> | null;
        if (kopf?.theRun !== 'return "v1-offen";' || kopf.visibility !== 'private' || String(kopf.editors ?? '').includes(DRITTER))
            throw new Error(`Dog-Kopf nach dem Loeschen: ${JSON.stringify([kopf?.theRun, kopf?.visibility, kopf?.editors])}`);
        const anonym = await this.rest('GET', `/api/nodes/${dog.lineageId}`, null);
        if (anonym.status !== 404) throw new Error(`anonym nach dem Loeschen: ${anonym.status}`);

        await this.kennels.kennel({
            id: T.KOPF,
            name: 'Lineage Kopf',
            dogIds: [],
            task: 'v1',
            visibility: 'public',
            ownerId: T.BESITZER,
            editors: [T.ANDERER, DRITTER],
        });
        const kennelEnger = await this.deps.kennelsController.save({
            id: T.KOPF,
            task: 'v2',
            visibility: 'private',
            editors: [T.ANDERER],
        } as never);
        if (!kennelEnger.ok) throw new Error(`Kennel enger: ${kennelEnger.error}`);
        const kennelKopf = (await this.deps.kennelsController.getById(T.KOPF)).data as { id?: string } | null;
        const kennelWeg = await this.rest('DELETE', `/api/kennels/${kennelKopf?.id}`, T.ANDERER);
        if (kennelWeg.status !== 200) throw new Error(`DELETE der Kennel-Kopfversion: ${kennelWeg.status} ${kennelWeg.body}`);
        const danach = (await this.deps.kennelsController.getById(T.KOPF)).data as Record<string, unknown> | null;
        if (danach?.task !== 'v1' || danach.visibility !== 'private' || String(danach.editors ?? '').includes(DRITTER))
            throw new Error(`Kennel-Kopf nach dem Loeschen: ${JSON.stringify([danach?.task, danach?.visibility, danach?.editors])}`);
        const kennelAnonym = await this.rest('GET', `/api/kennels/${T.KOPF}`, null);
        if (kennelAnonym.status !== 404) throw new Error(`Kennel anonym nach dem Loeschen: ${kennelAnonym.status}`);
    }

    // --- 9. Eingabe von POST /save ---------------------------------------------------------------------------------

    private async saveEingabe(): Promise<void> {
        const T = LineageZuordnungTests;
        for (const id of [['startup-lineage-liste'], { in: ['x'] }, 7]) {
            const a = await this.rest('POST', '/save', T.ANDERER, { id, tsCode: 'return 1;' });
            if (a.status !== 400 || /prisma|invocation|\\|\.ts/i.test(a.body))
                throw new Error(`POST /save id=${JSON.stringify(id)}: ${a.status} ${a.body}`);
        }
        const code = await this.rest('POST', '/save', T.ANDERER, { id: 'startup-lineage-code', tsCode: { x: 1 } });
        if (code.status !== 400) throw new Error(`POST /save tsCode als Objekt: ${code.status} ${code.body}`);

        // Scheitert das Speichern im Speicher, kommt nur der Code zurueck — keine Fehlermeldung des Speichers, kein Pfad.
        const dog = await this.kennels.codeDog('StartupLineageSpeicher', 'return "s";', { visibility: 'private', ownerId: T.ANDERER });
        const kaputt = { displayName: { x: 1 } };
        for (const [weg, antwort] of [
            ['PUT', await this.rest('PUT', `/api/nodes/${dog.lineageId}`, T.ANDERER, { ...kaputt, theRun: 'return "s2";' })],
            [
                'POST /save',
                await this.rest('POST', '/save', T.ANDERER, { id: dog.lineageId, tsCode: 'return "s3";', serializedDogConfig: kaputt }),
            ],
        ] as Array<[string, MiniReply]>) {
            const body = JSON.parse(antwort.body || '{}') as { error?: string };
            if (antwort.status !== 500 || body.error !== 'save_failed' || /prisma|invocation|\\|\.ts/i.test(antwort.body))
                throw new Error(`${weg} mit Speicherfehler: ${antwort.status} ${antwort.body.slice(0, 200)}`);
        }
        await this.unveraendert(dog, 'Dog nach Speicherfehler');
    }

    // --- Werkzeug -------------------------------------------------------------------------------------------------

    /** Die Lineage hat genau ihre eine Zeile, und ihr Kopf ist sie. */
    private async unveraendert(dog: { lineageId: string; versionId: string }, was: string): Promise<void> {
        const zeilen = await this.deps.nodesStore.findAllVersions('SerializedDog', dog.lineageId);
        if (zeilen.length !== 1 || zeilen[0].id !== dog.versionId) throw new Error(`${was}: ${zeilen.length} Zeilen in der Lineage`);
        const kopf = await this.deps.nodesController.getById(dog.lineageId);
        if (kopf.data?.id !== dog.versionId) throw new Error(`${was}: Kopf ${kopf.data?.id}`);
    }

    private static abgelehnt(weg: string, antwort: MiniReply): void {
        const body = JSON.parse(antwort.body || '{}') as { error?: string };
        if (antwort.status !== 403 || body.error !== 'lineage_refused') throw new Error(`${weg}: ${antwort.status} ${antwort.body}`);
    }

    private async check(name: string, cases: () => Promise<void>): Promise<void> {
        try {
            await cases();
            this.addResult(name, true);
        } catch (error) {
            this.addResult(name, false, String(error));
        }
    }

    private app(): express.Application {
        const registry = new ControllerRegistry();
        registry.register('nodes', this.deps.nodesController);
        registry.register('kennels', this.deps.kennelsController);
        const app = express();
        app.use(express.json());
        app.use(MiniHttp.identity());
        new KennelBundleHandler(this.handler, this.deps.kennelsController, this.deps.nodesStore, this.deps.baseDogsMap).registerRoutes(app);
        new ConfigRouteHandler(registry, this.deps.kennelsStore).registerRoutes(app, '/api');
        return app;
    }

    private rest(method: string, pfad: string, nutzer: string | null, body?: unknown): Promise<MiniReply> {
        const kopf: Record<string, string> = { accept: 'application/json' };
        if (nutzer) kopf[MiniHttp.USER] = nutzer;
        return this.server!.request(method, pfad, kopf, body);
    }

    private async tool(name: string, args: Record<string, unknown>, nutzer: string | null): Promise<{ isError: boolean; text: string }> {
        const tool = [...getKennelTools(), ...getNodeTools(), ...getAclTools()].find((t) => t.name === name);
        if (!tool) throw new Error(`Werkzeug ${name} fehlt`);
        const ctx: AuthCtx = nutzer
            ? { user: { id: nutzer, email: `${nutzer.toLowerCase()}@test.invalid`, name: null }, isSuperUser: false }
            : LineageZuordnungTests.ANON;
        const result = await tool.handler(args, ctx, this.deps.toolDepsFor(this.handler));
        return { isError: Boolean(result.isError), text: String(result.content?.[0]?.text ?? '') };
    }
}
