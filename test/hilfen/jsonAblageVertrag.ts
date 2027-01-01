// Der Vertrag von IJsonAblage als Pruefung: fuer die mitgelieferte Ablage (Startsuite, pluginHostTests), fuer die Ablage im RAM
// (test/unit/jsonAblage.test.ts) und fuer jede eigene, die jemand in seine App-Config setzt.
import assert from 'node:assert/strict';
import type { IJsonAblage } from '../../config/json/IJsonAblage';

/**
 * Wirft beim ersten Verstoss. Alles liegt unter `praefix` und wird wieder geloescht. `zweite`: dieselben Daten ueber eine zweite
 * Verbindung, wie zwei Serverprozesse beim Deploy — damit prueft der Vertrag, dass Sperren auch dort gelten.
 */
export async function pruefeJsonAblage(ablage: IJsonAblage, praefix: string, zweite: IJsonAblage = ablage): Promise<void> {
    const k = (name: string) => praefix + name;
    await ablage.deletePrefix(praefix);
    try {
        await lesenUndSchreiben(ablage, k);
        await praefixe(ablage, praefix, k);
        await transaktionen(ablage, zweite, k);
    } catch (fehler) {
        // Der Verstoss zaehlt, nicht ein Aufraeumen, das danach auch scheitert.
        await ablage.deletePrefix(praefix).catch(() => undefined);
        throw fehler;
    }
    await ablage.deletePrefix(praefix);
    assert.deepEqual(await ablage.list(praefix), [], 'deletePrefix raeumt alles ab');
}

async function lesenUndSchreiben(ablage: IJsonAblage, k: (name: string) => string): Promise<void> {
    assert.equal(await ablage.get(k('fehlt')), undefined, 'get: fehlt = undefined');
    assert.equal(await ablage.has(k('fehlt')), false, 'has: fehlt');
    const wert = { text: 'ä€😀', liste: [1, null, { tief: true }] };
    const vorher = Date.now();
    await ablage.set(k('a'), wert);
    wert.liste.push(2);
    const gelesen = (await ablage.get(k('a'))) as typeof wert;
    assert.deepEqual(gelesen, { text: 'ä€😀', liste: [1, null, { tief: true }] }, 'set haelt den Stand beim Aufruf fest');
    gelesen.text = 'veraendert';
    assert.equal(((await ablage.get(k('a'))) as typeof wert).text, 'ä€😀', 'get liefert eine eigene Kopie');
    await ablage.set(k('null'), null);
    assert.equal(await ablage.get(k('null')), null, 'null ist ein Wert');
    assert.equal(await ablage.has(k('null')), true, 'has: null ist ein Wert');
    await ablage.set(k('null'), 7);
    assert.deepEqual(
        [...(await ablage.getMany([k('null'), k('fehlt'), k('a')]))].map(([key]) => key).sort(),
        [k('a'), k('null')],
        'getMany laesst Fehlendes weg',
    );
    const [eintrag, ...rest] = await ablage.snapshot([k('null'), k('fehlt')]);
    assert.equal(rest.length, 0, 'snapshot laesst Fehlendes weg');
    assert.deepEqual([eintrag.key, eintrag.value], [k('null'), 7], 'snapshot: ersetzter Wert');
    assert.ok(eintrag.updatedAt >= vorher - 60_000 && eintrag.updatedAt <= Date.now() + 60_000, 'snapshot: updatedAt in ms');
    const geloescht = await Promise.all([1, 2, 3, 4].map(() => ablage.delete(k('a'))));
    assert.equal(geloescht.filter(Boolean).length, 1, 'delete: genau einer bekommt true');
}

async function praefixe(ablage: IJsonAblage, praefix: string, k: (name: string) => string): Promise<void> {
    for (const name of ['p:b', 'p:a', 'P:x', 'p:a:1', 'p:_', 'pq', 'p%']) await ablage.set(k(name), name);
    const erwartet = ['p:_', 'p:a', 'p:a:1', 'p:b'].map(k);
    assert.deepEqual((await ablage.list(k('p:'))).sort(), erwartet, 'list: exakt, auch Gross- und Kleinschreibung');
    assert.ok((await ablage.list('')).includes(k('pq')), "list(''): alle");
    const sortiert = await ablage.listPrefix(k('p:'), 10);
    assert.deepEqual([...sortiert].sort(), erwartet, 'listPrefix: exakt');
    for (const n of [0, 1, 2, 3, 4]) assert.deepEqual(await ablage.listPrefix(k('p:'), n), sortiert.slice(0, n), `listPrefix: Grenze ${n}`);
    await assert.rejects(async () => ablage.listPrefix('', 1), 'listPrefix muss ein leeres Praefix ablehnen');
    await assert.rejects(async () => ablage.deletePrefix(''), 'deletePrefix muss ein leeres Praefix ablehnen');
    assert.deepEqual(await ablage.list(k('p%')), [k('p%')], 'list: % und _ sind gewoehnliche Zeichen');
    assert.equal(await ablage.deletePrefix(k('p:')), 4, 'deletePrefix: Anzahl');
    assert.equal(await ablage.has(k('P:x')), true, 'deletePrefix: nur exakt');
    assert.ok((await ablage.list(praefix)).includes(k('pq')), 'deletePrefix: Nachbarn bleiben');
}

async function transaktionen(ablage: IJsonAblage, zweite: IJsonAblage, k: (name: string) => string): Promise<void> {
    await ablage.set(k('t:alt'), 1);
    const ergebnis = await ablage.transaktion(async (tx) => {
        await tx.sperre(k('sperre'));
        await tx.set(k('t:neu'), 2);
        assert.equal(await tx.delete(k('t:alt')), true, 'tx.delete: gab es');
        assert.equal(await tx.delete(k('t:alt')), false, 'tx.delete: gibt es nicht mehr');
        assert.deepEqual([...(await tx.getMany([k('t:alt'), k('t:neu')]))], [[k('t:neu'), 2]], 'tx liest Eigenes');
        return 'fertig';
    });
    assert.equal(ergebnis, 'fertig', 'transaktion gibt das Ergebnis zurueck');
    const fehler = new Error('abbruch');
    await assert.rejects(
        ablage.transaktion(async (tx) => {
            await tx.sperre(k('sperre'));
            await tx.set(k('t:halb'), 1);
            assert.equal(await tx.deletePrefix(k('t:')), 2, 'tx.deletePrefix zaehlt Eigenes mit');
            throw fehler;
        }),
        (e) => e === fehler,
        'transaktion reicht den Fehler durch',
    );
    assert.deepEqual(await ablage.list(k('t:')), [k('t:neu')], 'Abbruch schreibt nichts');

    // Lesen, erhoehen, schreiben unter einer Sperre: ohne sie gehen Schritte verloren.
    await ablage.set(k('zaehler'), 0);
    const schritt = (ueber: IJsonAblage) =>
        ueber.transaktion(async (tx) => {
            await tx.sperre(k('sperre'));
            const stand = (await tx.getMany([k('zaehler')])).get(k('zaehler')) as number;
            await new Promise((weiter) => setTimeout(weiter, 2));
            await tx.set(k('zaehler'), stand + 1);
        });
    // Erst alle abwarten: sonst liefe beim ersten Fehler der Rest in das Aufraeumen hinein.
    const schritte = await Promise.allSettled(Array.from({ length: 16 }, (_, i) => schritt(i % 2 ? zweite : ablage)));
    for (const s of schritte) if (s.status === 'rejected') throw s.reason;
    assert.equal(await ablage.get(k('zaehler')), 16, 'Sperre: kein Schritt geht verloren');
}
