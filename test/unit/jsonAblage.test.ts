/**
 * Unit-Test: die JSON-Ablage ist ein Punkt der App-Config (`jsonAblage`, IJsonAblage). Eine Ablage ohne Prisma haelt den Vertrag,
 * und jsonStore und Plugin-Speicher laufen darauf. Die mitgelieferte prueft derselbe Vertrag in der Startsuite.
 *
 *   node -r ts-node/register --test test/unit/jsonAblage.test.ts
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AppConfig } from '../../config/AppConfig';
import type { IJsonAblageTx } from '../../config/json/IJsonAblage';
import { AppConfigLoader } from '../../config/loadAppConfig';
import { JsonStoreBruecke } from '../../services/JsonStoreBruecke';
import { PluginSpeicher } from '../../services/plugins/PluginSpeicher';
import { RamJsonAblage } from '../hilfen/RamJsonAblage';
import { pruefeJsonAblage } from '../hilfen/jsonAblageVertrag';

test('Ablage ohne Prisma haelt den Vertrag', () => pruefeJsonAblage(new RamJsonAblage(), 'vertrag:'));

test('der Vertrag faellt auf, wenn Sperren fehlen', async () => {
    // Alles oder nichts stimmt, aber zwei Transaktionen laufen nebeneinander.
    class OhneSperre extends RamJsonAblage {
        override async transaktion<T>(lauf: (tx: IJsonAblageTx) => Promise<T>): Promise<T> {
            const kopie = new RamJsonAblage();
            const vorher = await this.list('');
            for (const [key, wert] of await this.getMany(vorher)) await kopie.set(key, wert);
            const ergebnis = await lauf({
                sperre: async () => undefined,
                getMany: (keys) => kopie.getMany(keys),
                set: (key, wert) => kopie.set(key, wert),
                delete: (key) => kopie.delete(key),
                deletePrefix: (prefix) => kopie.deletePrefix(prefix),
            });
            for (const key of vorher) if (!(await kopie.has(key))) await this.delete(key);
            for (const [key, wert] of await kopie.getMany(await kopie.list(''))) await this.set(key, wert);
            return ergebnis;
        }
    }
    await assert.rejects(pruefeJsonAblage(new OhneSperre(), 'vertrag:'), /kein Schritt geht verloren/);
});

test('jsonStore und Plugin-Speicher teilen die eigene Ablage und bleiben getrennt', async () => {
    const ablage = new RamJsonAblage();
    const speicher = PluginSpeicher.global(ablage, 'projekt');
    await speicher.transaktion(['s'], (tx) => tx.set('k:1', { a: 1 }));
    const dog = new JsonStoreBruecke(ablage).bundleFor({ userId: 'u1' } as never);
    await dog.set('eigenes', 1);
    assert.deepEqual(await dog.list(), ['eigenes']);
    assert.deepEqual(await speicher.liste(''), ['k:1']);
    assert.deepEqual(await speicher.get('k:1'), { a: 1 });
});

test('App-Config: jsonAblage darf fehlen, sonst ist es eine Funktion', () => {
    const config = {
        name: 'x',
        database: () => null,
        cache: () => null,
        tiles: () => null,
        dogs: [],
        pacts: [],
        requireKennelCoverage: false,
    };
    const pruefe = (c: object) => AppConfigLoader.validate(c as unknown as AppConfig, 'test');
    pruefe(config);
    pruefe({ ...config, jsonAblage: () => new RamJsonAblage() });
    assert.throws(() => pruefe({ ...config, jsonAblage: new RamJsonAblage() }), /jsonAblage ist keine Funktion/);
    assert.throws(() => pruefe({ ...config, pluginAblage: {} }), /pluginAblage ist keine Funktion/);
});
