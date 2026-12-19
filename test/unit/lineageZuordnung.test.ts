/**
 * Unit-Test: Controller.save schreibt nur in die Lineage des Dogs, den es speichert, und sucht den Kopf nach der
 * Dog-Kopfregel ueber SerializedDog und MimicDog (store/DogKopfRegel.ts). Der Store ist eine kleine Attrappe im Speicher.
 *
 *   node -r ts-node/register --test test/unit/lineageZuordnung.test.ts
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Controller } from '../../api/Controller';
import { DogKopfRegel } from '../../store/DogKopfRegel';
import type { IStore } from '../../store/IStore';
import type { ISerializedDogConfig } from '@martinschmieschek/slopdogs-core/runtime';

interface Zeile {
    id: string;
    type: string;
    lineageId: string;
    createdAt: Date;
    serializedDogConfig: string;
    [key: string]: unknown;
}

class SpeicherStore {
    readonly zeilen: Zeile[] = [];

    async findLatestVersionsByType(type: string | readonly string[], ids: string[] = []): Promise<Zeile[]> {
        const typen = typeof type === 'string' ? [type] : type;
        const kandidaten = this.zeilen.filter((z) => typen.includes(z.type));
        const neueste = (liste: Zeile[]) => [...liste].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
        return ids
            .map((id) => kandidaten.find((z) => z.id === id) ?? neueste(kandidaten.filter((z) => z.lineageId === id)))
            .filter((z): z is Zeile => Boolean(z));
    }

    async save(zeile: Zeile): Promise<void> {
        this.zeilen.push({ ...zeile, createdAt: new Date(Date.now() + this.zeilen.length) });
    }

    lege(id: string, type: string, lineageId: string, cfg: Record<string, unknown>, alterMs = 0): void {
        this.zeilen.push({
            id,
            type,
            lineageId,
            createdAt: new Date(Date.now() - 10_000 + alterMs),
            serializedDogConfig: JSON.stringify({ id, lineageId, ...cfg }),
            ownerId: 'u1',
            visibility: 'private',
        });
    }

    lineage(lineageId: string): Zeile[] {
        return this.zeilen.filter((z) => z.lineageId === lineageId);
    }
}

function aufbau(): { store: SpeicherStore; nodes: Controller<ISerializedDogConfig> } {
    const store = new SpeicherStore();
    store.lege('a1', 'SerializedDog', 'LA', { theRun: 'return "a";' });
    store.lege('b1', 'SerializedDog', 'LB', { theRun: 'return "b";' });
    return { store, nodes: new Controller(store as unknown as IStore, 'SerializedDog', true) };
}

test('Speichern mit der lineageId einer anderen Lineage wird abgelehnt, nichts wird geschrieben', async () => {
    const { store, nodes } = aufbau();
    const antwort = await nodes.save({ id: 'LA', lineageId: 'LB', theRun: 'return "neu";' });
    assert.equal(antwort.ok, false);
    assert.equal(antwort.code, Controller.LINEAGE_REFUSED);
    assert.equal(store.lineage('LB').length, 1);
    assert.equal(store.lineage('LA').length, 1);
});

test('dieselbe lineageId wie die des Dogs speichert wie ohne Angabe', async () => {
    const { store, nodes } = aufbau();
    const mit = await nodes.save({ id: 'LA', lineageId: 'LA', theRun: 'return "a2";' });
    const ohne = await nodes.save({ id: 'LA', theRun: 'return "a3";' });
    assert.equal(mit.ok, true);
    assert.equal(ohne.ok, true);
    assert.deepEqual(
        store.lineage('LA').map((z) => z.id),
        ['a1', mit.id, ohne.id],
    );
});

test('ohne Vorgaenger beginnt eine neue Lineage mit frischer id, gleich welche lineageId mitkommt', async () => {
    const { store, nodes } = aufbau();
    const angaben = ['LB', 'b1', 'LNEU', undefined];
    const neue: string[] = [];
    for (const [i, lineageId] of angaben.entries()) {
        const antwort = await nodes.save({ id: `unbekannt-${i}`, ...(lineageId ? { lineageId } : {}), theRun: `return ${i};` });
        assert.equal(antwort.ok, true);
        const zeile = store.zeilen.find((z) => z.id === antwort.id);
        assert.ok(zeile);
        assert.ok(!['LA', 'LB', 'b1', 'LNEU'].includes(zeile.lineageId));
        neue.push(zeile.lineageId);
    }
    assert.equal(new Set(neue).size, angaben.length);
    assert.equal(store.lineage('LB').length, 1);
    assert.equal(store.lineage('b1').length, 0);
    assert.equal(store.lineage('LNEU').length, 0);
});

test('eine lineageId, die kein String ist, wird abgelehnt', async () => {
    const { nodes } = aufbau();
    const antwort = await nodes.save({ id: 'LA', lineageId: { in: ['LB'] } as unknown as string, theRun: 'return 1;' });
    assert.equal(antwort.code, Controller.LINEAGE_REFUSED);
});

test('Dog-Kopfregel: der Kopf einer Lineage ist ihre neueste Zeile ueber beide Dog-Typen', async () => {
    assert.deepEqual(DogKopfRegel.kopfTypen('SerializedDog'), ['SerializedDog', 'MimicDog']);
    assert.deepEqual(DogKopfRegel.kopfTypen('MimicDog'), ['SerializedDog', 'MimicDog']);
    assert.deepEqual(DogKopfRegel.kopfTypen('KennelConfig'), ['KennelConfig']);

    const { store, nodes } = aufbau();
    store.lege('a2', 'MimicDog', 'LA', { theRun: 'return "mimic";', imitates: 'P' }, 5_000);
    const kopf = await nodes.getById('LA');
    assert.equal(kopf.data?.id, 'a2');
    assert.equal(kopf.data?.theRun, 'return "mimic";');

    const gespeichert = await nodes.save({ id: 'LA', theRun: 'return "mimic 2";' });
    const neu = store.zeilen.find((z) => z.id === gespeichert.id);
    assert.equal(neu?.parentId, 'a2');
    assert.equal(neu?.type, 'MimicDog');
});
