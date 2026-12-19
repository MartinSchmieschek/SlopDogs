/**
 * Unit-Test (0.12.0 „Versionen schlank“) ohne Datenbank, mit einem nachgebauten Store:
 * - VersionsBaum.ohneInhalt: nur 0/false (Text oder Wert) schaltet auf den schlanken Baum;
 * - KennelBrief: task leer -> null, Notizen in Knoten-Reihenfolge, nur nicht leere String-Kommentare, kaputtes JSON -> [];
 * - KennelController.getBrief: Kopf ueber KennelKopf mit genau einer geladenen Zeile, alte Version derselben Lineage,
 *   fremde Lineage und Dog-GUID -> null, Rechte immer vom Kopf, :id als alte Versions-GUID, Rueckfall ohne KennelKopf
 *   (Kopfregel: Blaetter vor Zeit), KennelKopf zeigt auf eine verschwundene Zeile;
 * - getVersionTree: Kennel (Spalte name, Nummer 0) und Dog (displayName, Nummer aus der Konfig), auch ueber eine
 *   Versions-GUID; MCP get_kennel_versions behaelt die Form { id, parentId, createdAt, displayName }.
 *
 *   node -r ts-node/register --test test/unit/versionenSchlank.test.ts
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VersionsBaum } from '../../api/VersionsBaum';
import { KennelBrief } from '../../api/KennelBrief';
import { KennelController } from '../../api/KennelController';
import { Controller } from '../../api/Controller';
import { getKennelTools } from '../../mcp/tools/kennels';
import { getNodeTools } from '../../mcp/tools/nodes';
import type { IStore, VersionsBaumZeile } from '../../store/IStore';
import type { ToolDeps } from '../../mcp/tools/types';
import type { AuthCtx } from '../../mcp/auth/middleware';

const L = 'plan';
const ANON: AuthCtx = { user: null, isSuperUser: false };
const BESITZER: AuthCtx = { user: { id: 'u1', email: 'u1@test.invalid', name: null }, isSuperUser: false };

interface Zeile {
    id: string;
    type: string;
    lineageId: string | null;
    parentId: string | null;
    createdAt: Date;
    updatedAt?: Date | null;
    task?: string | null;
    nodes?: string | null;
    name?: string | null;
    displayName?: string | null;
    visibility?: string | null;
    ownerId?: string | null;
    version?: number;
}

/** Ein Store nur mit den schlanken Lesewegen; er zaehlt, welche vollen Zeilen geladen werden. */
class FakeStore {
    readonly geladen: string[][] = [];
    kopf: Map<string, string>;

    constructor(
        readonly zeilen: Zeile[],
        kopf: Record<string, string> = {},
    ) {
        this.kopf = new Map(Object.entries(kopf));
    }

    async findKennelHeads(ids: string[]) {
        return ids.filter((id) => this.kopf.has(id)).map((id) => ({ lineageId: id, versionId: this.kopf.get(id)!, kennelForm: true }));
    }

    async findReferenceTarget(id: string) {
        const z = this.zeilen.find((r) => r.id === id);
        return z ? { id: z.id, lineageId: z.lineageId, kennelish: z.type === 'KennelConfig', hasConfig: false, cfgLineageId: null } : null;
    }

    async findVersionHeaders(type: string, keys: string[]) {
        return this.zeilen
            .filter((z) => z.type === type && (keys.includes(z.lineageId ?? '') || keys.includes(z.id)))
            .map((z) => ({
                id: z.id,
                lineageId: z.lineageId,
                parentId: z.parentId,
                createdAt: z.createdAt,
                updatedAt: z.updatedAt ?? null,
            }));
    }

    async findRowsByIds(ids: string[]) {
        this.geladen.push([...ids]);
        return this.zeilen.filter((z) => ids.includes(z.id)).map((z) => ({ ...z }));
    }

    async findKennelListRows(ids: string[]) {
        return this.zeilen.filter((z) => ids.includes(z.id)).map((z) => ({ ...z }));
    }

    async findVersionTree(lineageId: string): Promise<VersionsBaumZeile[]> {
        return this.zeilen
            .filter((z) => z.lineageId === lineageId)
            .map((z) => ({
                id: z.id,
                lineageId: z.lineageId,
                parentId: z.parentId,
                createdAt: z.createdAt,
                version: z.version ?? 0,
                name: z.name ?? null,
                displayName: z.displayName ?? null,
            }))
            .sort((a, b) => b.createdAt!.getTime() - a.createdAt!.getTime());
    }
}

const t = (s: number) => new Date(Date.UTC(2026, 11, 19, 12, 0, s));

/** v1 (oeffentlich) <- v2 <- v3 (Kopf, privat); fremd-1 gehoert zu einer anderen Lineage, dog-1 ist ein Dog. */
function bestand(): Zeile[] {
    const kennel = (id: string, parentId: string | null, s: number, task: string, visibility: string, nodes: unknown[] = []): Zeile => ({
        id,
        type: 'KennelConfig',
        lineageId: L,
        parentId,
        createdAt: t(s),
        updatedAt: t(s),
        task,
        nodes: JSON.stringify(nodes),
        name: 'Plan',
        visibility,
        ownerId: 'u1',
    });
    return [
        kennel('v1', null, 1, 'Brief 1', 'public', [{ id: 'a', comment: 'alt' }]),
        kennel('v2', 'v1', 2, 'Brief 2', 'public'),
        kennel('v3', 'v2', 3, 'Brief 3', 'private', [
            { id: 'a', comment: 'erste' },
            { id: 'b', comment: '' },
            { id: 'c', x: 1 },
            { id: 'd', comment: 'zweite' },
        ]),
        { ...kennel('fremd-1', null, 4, 'Fremd', 'public'), lineageId: 'anderer' },
        { id: 'dog-1', type: 'SerializedDog', lineageId: 'dog-l', parentId: null, createdAt: t(5), displayName: 'Hund', version: 3 },
    ];
}

function kennelController(store: FakeStore): KennelController {
    return new KennelController(store as unknown as IStore);
}

test('VersionsBaum.ohneInhalt: nur 0 und false, als Text oder Wert', () => {
    for (const ja of ['0', 'false', 0, false]) assert.equal(VersionsBaum.ohneInhalt(ja), true, String(ja));
    for (const nein of [undefined, null, '', '1', 'true', 'nein', 'FALSE', ['0'], true, 1]) {
        assert.equal(VersionsBaum.ohneInhalt(nein), false, JSON.stringify(nein));
    }
});

test('KennelBrief: task leer -> null, Notizen in Reihenfolge, nur nicht leere String-Kommentare, kaputtes JSON -> []', () => {
    const nodes = [
        { id: 'a', comment: 'eins' },
        { id: 'b', comment: '' },
        { id: 'c' },
        { id: 'e', comment: '  ' },
        { comment: 'ohne id' },
        { id: 'd', comment: 'zwei' },
    ];
    const brief = KennelBrief.aus({ id: 'v', parentId: null, createdAt: t(1), task: '', nodes: JSON.stringify(nodes) }, L);
    assert.deepEqual(brief, {
        versionId: 'v',
        lineageId: L,
        createdAt: t(1).toISOString(),
        parentId: null,
        task: null,
        notizen: [
            { dogId: 'a', comment: 'eins' },
            { dogId: 'e', comment: '  ' },
            { dogId: 'd', comment: 'zwei' },
        ],
    });
    assert.deepEqual(Object.keys(brief), ['versionId', 'lineageId', 'createdAt', 'parentId', 'task', 'notizen']);
    assert.deepEqual(KennelBrief.notizenAus('{kaputt'), []);
    assert.deepEqual(KennelBrief.notizenAus('{"id":"a"}'), []);
    assert.deepEqual(KennelBrief.notizenAus(null), []);
    assert.deepEqual(KennelBrief.notizenAus([{ id: 'x', comment: 'roh' }]), [{ dogId: 'x', comment: 'roh' }]);
});

test('getBrief: Kopf ueber KennelKopf laedt genau eine Zeile; Rechte und Inhalt vom Kopf', async () => {
    const store = new FakeStore(bestand(), { [L]: 'v3' });
    const r = await kennelController(store).getBrief(L);
    assert.ok(r);
    assert.equal(r.brief.versionId, 'v3');
    assert.equal(r.brief.task, 'Brief 3');
    assert.equal(r.brief.parentId, 'v2');
    assert.deepEqual(r.brief.notizen, [
        { dogId: 'a', comment: 'erste' },
        { dogId: 'd', comment: 'zweite' },
    ]);
    assert.equal(r.kopf.visibility, 'private');
    assert.deepEqual(store.geladen, [['v3']]);
});

test('getBrief: alte Version derselben Lineage liefert ihren Brief, aber die Rechte des Kopfes', async () => {
    const store = new FakeStore(bestand(), { [L]: 'v3' });
    const r = await kennelController(store).getBrief(L, 'v1');
    assert.ok(r);
    assert.equal(r.brief.versionId, 'v1');
    assert.equal(r.brief.task, 'Brief 1');
    assert.deepEqual(r.brief.notizen, [{ dogId: 'a', comment: 'alt' }]);
    assert.equal(r.kopf.visibility, 'private', 'Rechte vom Kopf, nicht von der oeffentlichen alten Version');
    assert.deepEqual(store.geladen, [['v3', 'v1']]);
});

test('getBrief: fremde Lineage, Dog-GUID und Unbekanntes -> null', async () => {
    const c = kennelController(new FakeStore(bestand(), { [L]: 'v3', anderer: 'fremd-1' }));
    assert.equal(await c.getBrief(L, 'fremd-1'), null);
    assert.equal(await c.getBrief(L, 'dog-1'), null);
    assert.equal(await c.getBrief(L, 'gibt-es-nicht'), null);
    assert.equal(await c.getBrief('gibt-es-nicht'), null);
    assert.equal(await c.getBrief('dog-1'), null);
});

test('getBrief: :id als alte Versions-GUID fuehrt auf die Lineage und ihren Kopf', async () => {
    const c = kennelController(new FakeStore(bestand(), { [L]: 'v3' }));
    const kopf = await c.getBrief('v1');
    assert.equal(kopf?.brief.versionId, 'v3');
    assert.equal(kopf?.kopf.visibility, 'private');
    const alt = await c.getBrief('v1', 'v2');
    assert.equal(alt?.brief.versionId, 'v2');
    assert.equal(alt?.kopf.visibility, 'private');
});

test('getBrief: ohne KennelKopf-Eintrag die Kopfregel (Blatt vor Zeit), auch wenn der Eintrag auf eine verschwundene Zeile zeigt', async () => {
    const zeilen = bestand();
    // v0 ist juenger als v3, aber Elternteil von v1 — kein Blatt: der Kopf bleibt v3.
    zeilen.push({ ...zeilen[0], id: 'v0', parentId: null, createdAt: t(9), updatedAt: t(9), task: 'Wurzel' });
    zeilen[0].parentId = 'v0';
    const ohne = await kennelController(new FakeStore(zeilen)).getBrief(L);
    assert.equal(ohne?.brief.versionId, 'v3');
    assert.equal((await kennelController(new FakeStore(zeilen)).getBrief('v1'))?.brief.versionId, 'v3');
    const verwaist = await kennelController(new FakeStore(zeilen, { [L]: 'weg' })).getBrief(L);
    assert.equal(verwaist?.brief.versionId, 'v3');
    assert.equal((await kennelController(new FakeStore(zeilen, { [L]: 'weg' })).getVersionHead(L))?.visibility, 'private');
});

test('getVersionHead (Kennel): Rechte des Kopfes, auch ueber eine alte Versions-GUID', async () => {
    const c = kennelController(new FakeStore(bestand(), { [L]: 'v3' }));
    assert.equal((await c.getVersionHead('v1'))?.visibility, 'private');
    assert.equal((await c.getVersionHead(L))?.ownerId, 'u1');
    assert.equal(await c.getVersionHead('gibt-es-nicht'), null);
});

test('getVersionTree: Kennel mit Spalte name und Nummer 0, neueste zuerst, auch ueber eine Versions-GUID', async () => {
    const c = kennelController(new FakeStore(bestand(), { [L]: 'v3' }));
    const baum = await c.getVersionTree(L);
    assert.deepEqual(
        baum.map((e) => e.id),
        ['v3', 'v2', 'v1'],
    );
    assert.deepEqual(baum[0], { id: 'v3', lineageId: L, parentId: 'v2', createdAt: t(3), version: 0, name: 'Plan' });
    assert.deepEqual(Object.keys(baum[0]), ['id', 'lineageId', 'parentId', 'createdAt', 'version', 'name']);
    assert.deepEqual(await c.getVersionTree('v2'), baum);
    assert.deepEqual(await c.getVersionTree('gibt-es-nicht'), []);
});

test('getVersionTree: Dog mit displayName und Nummer aus der Konfig', async () => {
    const c = new Controller(new FakeStore(bestand()) as unknown as IStore, 'SerializedDog');
    assert.deepEqual(await c.getVersionTree('dog-l'), [
        { id: 'dog-1', lineageId: 'dog-l', parentId: null, createdAt: t(5), version: 3, name: 'Hund' },
    ]);
});

test('MCP get_kennel_versions: Form unveraendert, Rechte vom Kopf; get_node_versions inhalt:false', async () => {
    const store = new FakeStore(bestand(), { [L]: 'v3' });
    const deps = { kennelsController: kennelController(store) } as unknown as ToolDeps;
    const tool = getKennelTools().find((x) => x.name === 'get_kennel_versions')!;
    const r = await tool.handler({ id: 'v1' }, BESITZER, deps);
    assert.equal(r.isError, undefined);
    assert.deepEqual(JSON.parse(String(r.content[0].text)), [
        { id: 'v3', parentId: 'v2', createdAt: t(3).toISOString(), displayName: 'Plan' },
        { id: 'v2', parentId: 'v1', createdAt: t(2).toISOString(), displayName: 'Plan' },
        { id: 'v1', parentId: null, createdAt: t(1).toISOString(), displayName: 'Plan' },
    ]);
    const anon = await tool.handler({ id: 'v1' }, ANON, deps);
    assert.equal(anon.isError, true);
    assert.equal(anon.content[0].text, 'Kennel v1 not found');

    const brief = getKennelTools().find((x) => x.name === 'get_kennel_brief')!;
    const fremd = await brief.handler({ id: L, version: 'fremd-1' }, BESITZER, deps);
    const privat = await brief.handler({ id: L, version: 'v1' }, ANON, deps);
    assert.equal(fremd.content[0].text, `Kennel ${L} not found`);
    assert.equal(privat.content[0].text, fremd.content[0].text, 'fremde Lineage und nicht lesbar: dieselbe Antwort');
    assert.equal(JSON.parse(String((await brief.handler({ id: L, version: 'v1' }, BESITZER, deps)).content[0].text)).task, 'Brief 1');

    const dogDeps = {
        nodesController: Object.assign(new Controller(store as unknown as IStore, 'SerializedDog'), {
            getVersionHead: async () => ({ visibility: 'public', ownerId: null }),
        }),
    } as unknown as ToolDeps;
    const nodeTool = getNodeTools().find((x) => x.name === 'get_node_versions')!;
    const schlank = await nodeTool.handler({ id: 'dog-l', inhalt: false }, ANON, dogDeps);
    assert.deepEqual(JSON.parse(String(schlank.content[0].text)), [
        { id: 'dog-1', lineageId: 'dog-l', parentId: null, createdAt: t(5).toISOString(), version: 3, name: 'Hund' },
    ]);
});
