/**
 * Unit-Test (Review B2): der Lease aus `HeavyRequestLimiter.admitLease` haelt Topf-Platz und Pass der Quelle bis zum Ende
 * des LAUFS — ein Aufrufer, der auflegt, waehrend sein Lauf laeuft, gibt sie nicht frei. Ohne Server, ohne DB, ohne Netz:
 * Request und Response sind Attrappen.
 *
 *   node -r ts-node/register --test test/unit/heavyRequestLimiterLease.test.ts
 */

import { EventEmitter } from 'node:events';
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import { HeavyRequestLimiter } from '../../server-app/heavyRequestLimiter';
import { RunAdmission, RunGates, SourceRunGate } from '../../server-app/runAdmission';

/** Eine Antwort, wie admitLease sie sieht: Ereignisse 'close'/'finish' und die Zustandsfelder. */
class FakeRes extends EventEmitter {
    destroyed = false;
    closed = false;
    writableEnded = false;
    writableFinished = false;
    statusCode = 200;
    body: unknown = undefined;
    readonly headers: Record<string, string> = {};

    setHeader(name: string, value: string): this {
        this.headers[name.toLowerCase()] = value;
        return this;
    }
    status(code: number): this {
        this.statusCode = code;
        return this;
    }
    json(body: unknown): this {
        this.body = body;
        this.fertig();
        return this;
    }

    /** Der Aufrufer legt auf (Socket weg): 'close' ohne 'finish'. */
    auflegen(): void {
        if (this.closed) return;
        this.destroyed = true;
        this.closed = true;
        this.emit('close');
    }

    /** Die Antwort ist fertig: erst 'finish', dann 'close' (wie Node). */
    fertig(): void {
        this.writableEnded = true;
        this.writableFinished = true;
        this.emit('finish');
        this.closed = true;
        this.emit('close');
    }
}

function req(ip = '203.0.113.7'): Request {
    return { ip } as unknown as Request;
}

function topf(maxConcurrent = 1, queueMax = 10): RunAdmission {
    return new RunAdmission({ name: 'test', maxConcurrent, queueTimeoutMs: 60_000, queueMax });
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test('Lauf laeuft, Aufrufer legt auf: der Platz bleibt belegt, bis der Halter den Lease zurueckgibt', async () => {
    const t = topf(1);
    const a = new FakeRes();
    const lease = await HeavyRequestLimiter.admitLease(req(), a as unknown as Response, t, null);
    assert.ok(lease, 'zugelassen');
    assert.equal(t.stats().active, 1);

    a.auflegen();
    assert.equal(t.stats().active, 1, 'aufgelegt, Lauf laeuft: Platz bleibt');

    // Ein zweiter wartet — und bekommt den Platz erst mit dem Ende des ersten Laufs.
    const b = new FakeRes();
    let bZugelassen = false;
    const bLease = HeavyRequestLimiter.admitLease(req('203.0.113.8'), b as unknown as Response, t, null).then((l) => {
        bZugelassen = l !== null;
        return l;
    });
    await tick();
    assert.equal(bZugelassen, false, 'der Platz ist nicht frei');
    assert.equal(t.stats().waiting, 1);

    lease!(); // Laufende (finally im Handler)
    lease!(); // idempotent
    assert.ok(await bLease, 'der Wartende bekommt den Platz nach dem Laufende');
    assert.equal(t.stats().active, 1);
    assert.equal(t.stats().waiting, 0);
    b.fertig();
    assert.equal(t.stats().active, 0, "'finish' gibt zurueck");
});

test('Datei-Topf: wer immer wieder auflegt, laeuft je Quelle trotzdem hoechstens DATEI_MAX_INFLIGHT gleichzeitig', async () => {
    const gates = new RunGates(topf(8), topf(4), SourceRunGate.fromEnv());
    const leases: (() => void)[] = [];
    for (let i = 0; i < SourceRunGate.DATEI_MAX_INFLIGHT; i++) {
        const res = new FakeRes();
        const lease = await HeavyRequestLimiter.admitLease(req(), res as unknown as Response, gates.dateiRuns, gates.dateiSources);
        assert.ok(lease, `Lauf ${i + 1} zugelassen`);
        leases.push(lease!);
        res.auflegen(); // Lauf laeuft weiter
    }
    assert.equal(gates.dateiRuns.stats().active, 2);

    // Der dritte wartet in der Schlange seiner Quelle — er laeuft NICHT neben den zwei Aufgelegten.
    const dritter = new FakeRes();
    let drittZugelassen = false;
    const lease3 = HeavyRequestLimiter.admitLease(req(), dritter as unknown as Response, gates.dateiRuns, gates.dateiSources).then((l) => {
        drittZugelassen = l !== null;
        return l;
    });
    await tick();
    assert.equal(drittZugelassen, false, 'der dritte gleichzeitige Lauf derselben Quelle laeuft nicht');
    assert.equal(gates.dateiRuns.stats().active, 2);
    assert.equal(gates.dateiSources.stats().waiting, 1);

    leases[0]();
    assert.ok(await lease3, 'erst mit dem Ende eines Laufs kommt der dritte dran');
    assert.equal(gates.dateiRuns.stats().active, 2);
    leases[1]();
    (await lease3)!();
    assert.equal(gates.dateiRuns.stats().active, 0);
});

test('Datei-Galerie: 8 gleichzeitige Abrufe einer Quelle kommen alle durch, nie mehr als 2 zugleich', async () => {
    const gates = new RunGates(topf(8), topf(4), SourceRunGate.fromEnv());
    let laufend = 0;
    let hoechstens = 0;
    const abrufe = Array.from({ length: 8 }, async () => {
        const res = new FakeRes();
        const lease = await HeavyRequestLimiter.admitLease(req(), res as unknown as Response, gates.dateiRuns, gates.dateiSources);
        if (!lease) return res.statusCode === 200 ? 0 : res.statusCode;
        laufend++;
        hoechstens = Math.max(hoechstens, laufend);
        await tick(); // kurzer Lauf
        laufend--;
        lease();
        res.fertig();
        return 200;
    });
    const status = await Promise.all(abrufe);
    assert.deepEqual(status, Array(8).fill(200), `Status: ${status.join(',')}`);
    assert.ok(hoechstens <= SourceRunGate.DATEI_MAX_INFLIGHT, `gleichzeitig: ${hoechstens}`);
    assert.equal(gates.dateiRuns.stats().active, 0);
    assert.equal(gates.dateiSources.stats().waiting, 0);
});

test('Datei-Quelle: ueber maxInflight + Schlange hinaus 429, und nach der Wartezeit 429', async () => {
    const quellen = SourceRunGate.fuerDateien();
    const t = topf(8, 50);
    const offen: Promise<(() => void) | null>[] = [];
    const halter: (() => void)[] = [];
    for (let i = 0; i < SourceRunGate.DATEI_MAX_INFLIGHT; i++) {
        const l = await HeavyRequestLimiter.admitLease(req(), new FakeRes() as unknown as Response, t, quellen);
        halter.push(l!);
    }
    for (let i = 0; i < SourceRunGate.DATEI_WARTEN_MAX; i++) {
        offen.push(HeavyRequestLimiter.admitLease(req(), new FakeRes() as unknown as Response, t, quellen));
    }
    await tick();
    assert.equal(quellen.stats().waiting, SourceRunGate.DATEI_WARTEN_MAX);
    const zuViel = new FakeRes();
    assert.equal(await HeavyRequestLimiter.admitLease(req(), zuViel as unknown as Response, t, quellen), null);
    assert.equal(zuViel.statusCode, 429);
    assert.equal((zuViel.body as { reason?: string }).reason, 'source_concurrency');
    // Eine andere Quelle ist frei.
    const andere = await HeavyRequestLimiter.admitLease(req('198.51.100.9'), new FakeRes() as unknown as Response, t, quellen);
    assert.ok(andere);
    andere!();
    // Aufraeumen: jedes Laufende reicht den Platz an den naechsten Wartenden weiter.
    for (const h of halter) h();
    for (const o of offen) (await o)!();
    assert.equal(t.stats().active, 0);
    assert.equal(quellen.stats().waiting, 0);

    // Wartezeit: wer laenger als wartenMs wartet, bekommt 429 — und haelt nichts mehr.
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
        const eng = new SourceRunGate({ maxInflight: 1, perMinute: 600, burst: 100, wartenMax: 4, wartenMs: 15_000 });
        const erster = await HeavyRequestLimiter.admitLease(req(), new FakeRes() as unknown as Response, t, eng);
        const wartend = new FakeRes();
        const zweiter = HeavyRequestLimiter.admitLease(req(), wartend as unknown as Response, t, eng);
        mock.timers.tick(15_000);
        assert.equal(await zweiter, null);
        assert.equal(wartend.statusCode, 429);
        assert.equal(eng.stats().waiting, 0);
        erster!();
        assert.equal(t.stats().active, 0);
    } finally {
        mock.timers.reset();
    }
});

test('Auflegen in der Schlange der Quelle: raus, ohne einen Platz zu erben', async () => {
    const t = topf(4);
    const eng = new SourceRunGate({ maxInflight: 1, perMinute: 600, burst: 100, wartenMax: 4, wartenMs: 15_000 });
    const a = await HeavyRequestLimiter.admitLease(req(), new FakeRes() as unknown as Response, t, eng);
    const b = new FakeRes();
    const bLease = HeavyRequestLimiter.admitLease(req(), b as unknown as Response, t, eng);
    await tick();
    assert.equal(eng.stats().waiting, 1);
    b.auflegen();
    assert.equal(await bLease, null);
    assert.equal(eng.stats().waiting, 0);
    a!();
    assert.equal(t.stats().active, 0, 'der Platz ging an niemanden, der weg ist');
    const c = await HeavyRequestLimiter.admitLease(req(), new FakeRes() as unknown as Response, t, eng);
    assert.ok(c, 'die Quelle ist wieder frei');
    c!();
});

test('Auflegen in der Schlange: sofort raus, kein Platz geerbt, Pass der Quelle zurueck', async () => {
    const t = topf(1);
    const quellen = new SourceRunGate({ maxInflight: 2, perMinute: 600, burst: 100 });
    const a = new FakeRes();
    const leaseA = await HeavyRequestLimiter.admitLease(req(), a as unknown as Response, t, quellen);
    assert.ok(leaseA);

    const b = new FakeRes();
    const bLease = HeavyRequestLimiter.admitLease(req(), b as unknown as Response, t, quellen);
    await tick();
    assert.equal(t.stats().waiting, 1);
    b.auflegen();
    assert.equal(await bLease, null);
    assert.equal(t.stats().waiting, 0);
    assert.equal(t.stats().withdrawnWhileWaitingSinceBoot, 1);

    // Der Pass von b ist zurueck: dieselbe Quelle darf wieder einen zweiten Lauf anstellen.
    const c = new FakeRes();
    const cLease = HeavyRequestLimiter.admitLease(req(), c as unknown as Response, t, quellen);
    await tick();
    assert.equal(t.stats().waiting, 1, 'c wartet (statt 429)');
    leaseA!();
    assert.ok(await cLease);
});

test('Auflegen zwischen Zulassung und Uebergabe an den Halter: Platz sofort zurueck', async () => {
    const t = topf(1);
    const a = new FakeRes();
    const unterwegs = HeavyRequestLimiter.admitLease(req(), a as unknown as Response, t, null);
    // Zugelassen ist synchron, die Uebergabe kommt erst nach dem await — dazwischen legt der Aufrufer auf.
    a.auflegen();
    assert.equal(await unterwegs, null);
    assert.equal(t.stats().active, 0);
});

test("Ohne Rueckgabe: 'finish' gibt zurueck; nach dem Auflegen greift spaetestens die Notbremse", async () => {
    const t = topf(1);
    const fertig = new FakeRes();
    assert.ok(await HeavyRequestLimiter.admitLease(req(), fertig as unknown as Response, t, null));
    fertig.fertig();
    assert.equal(t.stats().active, 0, "'finish' gibt zurueck");

    const fehler = mock.method(console, 'error', () => undefined);
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
        const weg = new FakeRes();
        const lease = await HeavyRequestLimiter.admitLease(req(), weg as unknown as Response, t, null);
        assert.ok(lease);
        weg.auflegen();
        mock.timers.tick(HeavyRequestLimiter.LEASE_NOTFRIST_NACH_CLOSE_MS - 1);
        assert.equal(t.stats().active, 1, 'vor der Notfrist bleibt der Platz');
        mock.timers.tick(1);
        assert.equal(t.stats().active, 0, 'nach der Notfrist frei');
        assert.equal(fehler.mock.callCount(), 1, 'mit Fehlerzeile');
        lease!(); // spaete Rueckgabe: wirkungslos, kein doppeltes Freigeben
        assert.equal(t.stats().active, 0);
        assert.equal(fehler.mock.callCount(), 1, 'kein "release without an active run"');

        // Gibt der Halter rechtzeitig zurueck, feuert die Notbremse nie.
        const zwei = new FakeRes();
        const lease2 = await HeavyRequestLimiter.admitLease(req(), zwei as unknown as Response, t, null);
        zwei.auflegen();
        lease2!();
        mock.timers.tick(HeavyRequestLimiter.LEASE_NOTFRIST_NACH_CLOSE_MS * 2);
        assert.equal(fehler.mock.callCount(), 1);
        assert.equal(t.stats().active, 0);
    } finally {
        mock.timers.reset();
        fehler.mock.restore();
    }
});
