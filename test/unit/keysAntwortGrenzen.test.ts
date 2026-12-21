/**
 * Unit-Test (0.15.0, Nira-Pruefung der Binaer-Antworten): die Proben als Regressionen.
 *
 *   - Binaerantworten nur fuer Base-Dogs (`schluessel.fetch`, `antwort: 'bytes'`); Sandbox-`keys.fetch` weist die Optionen
 *     ab (Text wie auf main) — fremder Dog-Code bekommt keine Bytes, in denen ein gespiegelter Wert gepackt stehen koennte.
 *   - Kodierung: `accept-encoding` setzt der Server fest (gzip, deflate, br), ein Wert des Dogs faellt weg (auch `te`);
 *     jede andere `content-encoding` (x-gzip, zstd, Ketten) wird in beiden Modi mit `unsupported_encoding` abgewiesen.
 *   - Kein Promise haengt (Probe 4): ein abgebrochener gepackter Rumpf endet mit Fehler (pipeline statt pipe), ein
 *     stockender ueber das Leerlauf-Timeout, ein Rinnsal ueber die absolute Frist.
 *   - Keine server-weite Aussperrung (Probe 5): es gibt kein globales Budget; haengende Abrufe eines Laufs halten nur
 *     dessen 4 Plaetze, andere Laeufe rufen ungestoert ab.
 *   - scrubBytes: ein Durchlauf, Deckel `too_many_key_matches`, UTF-16LE/BE, `maxBytes` nach dem Ersatz.
 *   - Hoechstens 4 Abrufe je Lauf gleichzeitig (weitere warten), das Laufende bricht laufende und wartende ab.
 *
 * Netz nur gegen lokale HTTP-Server bzw. Attrappen.
 *
 *   node -r ts-node/register --test test/unit/keysAntwortGrenzen.test.ts
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import type { AddressInfo, Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import {
    KEYS_ACCEPT_ENCODING,
    KeyRunState,
    KeysCapability,
    REDACTED_KEY,
    SCRUB_BYTES_MAX_TREFFER,
    nodeKeysNetwork,
    type KeysAbrufOptionen,
    type KeysNetwork,
    type KeysNetzAntwort,
    type KeysOutboundRequest,
    type ResolvedKey,
} from '../../services/keysCapability';
import type { KeyStoreService, UserKeyRow } from '../../services/KeyStoreService';

const MB = 1024 * 1024;
const STORE = { touch: async () => undefined } as unknown as KeyStoreService;

function geheimnis(): string {
    return `${randomBytes(6).readUIntBE(0, 4)}:${randomBytes(27).toString('base64url')}`;
}

function schluessel(secret: string): Map<string, ResolvedKey> {
    return new Map([['k', { row: { id: 'k', allowedDomains: 'api.example.com' } as unknown as UserKeyRow, secret }]]);
}

function optionen(extra: Partial<KeysAbrufOptionen> = {}): KeysAbrufOptionen {
    return { name: 'keys.fetch', timeoutMs: 10_000, kontingent: async () => null, ...extra };
}

/** Eine Anfrage wie vom Base-Dog (`schluessel.fetch` darf `antwort: 'bytes'`). */
function alsBaseDog(url: string, opts: Record<string, unknown> = {}) {
    return KeysCapability.parseRequest(url, opts, 'schluessel.fetch', true);
}

/** Ein lokaler Server; das Netz meldet eine oeffentliche Adresse und sendet an ihn (wie Niras Proben). */
async function lokal(
    handler: http.RequestListener,
    netzExtra: Partial<KeysOutboundRequest> = {},
): Promise<{ netz: KeysNetwork; zu: () => Promise<void> }> {
    const server = http.createServer(handler);
    const sockets = new Set<Socket>();
    server.on('connection', (s) => sockets.add(s));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    return {
        netz: {
            resolve: async () => ['93.184.216.34'],
            send: (r) =>
                nodeKeysNetwork.send({
                    ...r,
                    ...netzExtra,
                    url: new URL(`http://127.0.0.1:${port}${r.url.pathname}${r.url.search}`),
                    address: '127.0.0.1',
                }),
        },
        zu: () =>
            new Promise<void>((r) => {
                for (const s of sockets) s.destroy();
                server.close(() => r());
            }),
    };
}

const fehler = (p: Promise<unknown>) =>
    p.then(
        () => 'ok',
        (e: Error) => e.message,
    );

test('keys.fetch (Sandbox): antwort und maxBytes werden abgewiesen, bevor etwas gesendet wird — der Weg bleibt Text', async () => {
    for (const opts of [{ antwort: 'base64' }, { antwort: 'bytes' }, { antwort: 'text' }, { maxBytes: 10 }]) {
        assert.throws(
            () => KeysCapability.parseRequest('https://api.example.com/x?k={{key:k}}', opts),
            /keys\.fetch: no binary responses/,
            JSON.stringify(opts),
        );
    }
    const req = KeysCapability.parseRequest('https://api.example.com/x?k={{key:k}}', {});
    assert.equal(req.antwort, undefined);
});

test('Kodierung: accept-encoding fest, x-gzip/zstd/Kette abgewiesen (Text und Bytes), gzip wird entpackt und bereinigt', async () => {
    const wert = geheimnis();
    const s = await lokal((req, res) => {
        const art = new URL(req.url!, 'http://x').searchParams.get('art');
        const echo = Buffer.from(`invalid key in ${req.url} ae=${req.headers['accept-encoding']} te=${req.headers['te'] ?? '-'}`);
        if (art === 'xgzip') return void res.writeHead(401, { 'content-encoding': 'x-gzip' }).end(zlib.gzipSync(echo));
        if (art === 'zstd') return void res.writeHead(401, { 'content-encoding': 'zstd' }).end(zlib.gzipSync(echo));
        if (art === 'kette') return void res.writeHead(401, { 'content-encoding': 'gzip, gzip' }).end(zlib.gzipSync(zlib.gzipSync(echo)));
        if (art === 'gzip') return void res.writeHead(401, { 'content-encoding': 'gzip' }).end(zlib.gzipSync(echo));
        res.writeHead(200).end(echo);
    });
    try {
        for (const art of ['xgzip', 'zstd', 'kette']) {
            const url = `https://api.example.com/x?art=${art}&key={{key:k}}`;
            for (const req of [
                KeysCapability.parseRequest(url, { headers: { 'accept-encoding': 'zstd' } }),
                alsBaseDog(url, { antwort: 'bytes' }),
            ]) {
                assert.equal(
                    await fehler(KeysCapability.abrufMitSchluesseln(STORE, s.netz, new KeyRunState(), req, schluessel(wert), optionen())),
                    'keys.fetch failed: unsupported_encoding',
                    `${art} ${req.antwort ?? 'text'}`,
                );
            }
        }
        // Der Anbieter sieht nur die feste Liste, nie den Wunsch des Dogs; `te` faellt weg.
        const req = KeysCapability.parseRequest('https://api.example.com/x?art=echo&key={{key:k}}', {
            headers: { 'accept-encoding': 'zstd', TE: 'gzip' },
        });
        const echo = await KeysCapability.abrufMitSchluesseln(STORE, s.netz, new KeyRunState(), req, schluessel(wert), optionen());
        assert.match(echo.body, new RegExp(`ae=${KEYS_ACCEPT_ENCODING} te=-$`));
        assert.ok(!echo.body.includes(encodeURIComponent(wert)) && echo.body.includes(REDACTED_KEY));
        // gzip entpackt der Server — der Wert faellt im Scrub, auch in Bytes.
        const gz = alsBaseDog('https://api.example.com/x?art=gzip&key={{key:k}}', { antwort: 'bytes' });
        const r = await KeysCapability.abrufMitSchluesseln(STORE, s.netz, new KeyRunState(), gz, schluessel(wert), optionen());
        const klar = r.bytes!.toString('utf8');
        assert.ok(klar.startsWith('invalid key in') && klar.includes(REDACTED_KEY) && !klar.includes(encodeURIComponent(wert)));
    } finally {
        await s.zu();
    }
});

test('Probe 4: kein Promise haengt — abgebrochener gzip-Rumpf, stockender gzip-Rumpf, Rinnsal, Laufende', async () => {
    const gz = zlib.gzipSync(Buffer.alloc(MB, 1));
    const s = await lokal(
        (req, res) => {
            const art = new URL(req.url!, 'http://x').searchParams.get('art');
            if (art === 'gz-cut') {
                res.writeHead(200, { 'content-encoding': 'gzip' }).write(gz.subarray(0, 100));
                setTimeout(() => req.socket.destroy(), 100);
                return;
            }
            if (art === 'gz-stall') return void res.writeHead(200, { 'content-encoding': 'gzip' }).write(gz.subarray(0, 100));
            if (art === 'trickle') {
                res.writeHead(200);
                const iv = setInterval(() => (res.destroyed ? clearInterval(iv) : res.write('x')), 100);
                return;
            }
            res.writeHead(404).end();
        },
        { rumpfFristMs: 1500 },
    );
    try {
        const ruf = (art: string, extra: Partial<KeysAbrufOptionen> = {}, run = new KeyRunState()) => {
            const t0 = Date.now();
            return fehler(
                KeysCapability.abrufMitSchluesseln(
                    STORE,
                    s.netz,
                    run,
                    alsBaseDog(`https://api.example.com/x?art=${art}&key={{key:k}}`, { antwort: 'bytes' }),
                    schluessel('zzzzzzzzzzzz'),
                    optionen(extra),
                ),
            ).then((m) => ({ m, ms: Date.now() - t0 }));
        };
        // Socket mitten im gepackten Rumpf zu: Fehler sofort (vorher: haengt fuer immer).
        const cut = await ruf('gz-cut');
        assert.equal(cut.m, 'keys.fetch failed: network_error');
        assert.ok(cut.ms < 1000, `gz-cut nach ${cut.ms} ms`);
        // Stockt: Leerlauf-Timeout.
        const stall = await ruf('gz-stall', { timeoutMs: 300 });
        assert.equal(stall.m, 'keys.fetch failed: timeout');
        assert.ok(stall.ms < 1200, `gz-stall nach ${stall.ms} ms`);
        // Rinnsal (alle 100 ms ein Byte, Leerlauf nie erreicht): absolute Frist.
        const trickle = await ruf('trickle', { timeoutMs: 300 });
        assert.equal(trickle.m, 'keys.fetch failed: timeout');
        assert.ok(trickle.ms >= 1400 && trickle.ms < 2500, `trickle nach ${trickle.ms} ms`);
        // Laufende bricht einen stockenden gzip-Rumpf ab.
        const ende = new AbortController();
        const lauf = ruf('gz-stall', {}, new KeyRunState(ende.signal));
        await new Promise((r) => setTimeout(r, 200));
        ende.abort();
        const ab = await lauf;
        assert.equal(ab.m, 'keys.fetch failed: aborted');
        assert.ok(ab.ms < 600, `Laufende nach ${ab.ms} ms`);
    } finally {
        await s.zu();
    }
});

test('Probe 5: keine server-weite Aussperrung — 4 haengende Abrufe eines Laufs, andere Laeufe rufen ungestoert ab', async () => {
    const s = await lokal((req, res) => {
        const art = new URL(req.url!, 'http://x').searchParams.get('art');
        if (art === 'haengt')
            return void res.writeHead(200, { 'content-encoding': 'gzip' }).write(zlib.gzipSync(Buffer.alloc(MB)).subarray(0, 100));
        const b = Buffer.from('{"ok":true}');
        res.writeHead(200, { 'content-length': String(b.length) }).end(b);
    });
    try {
        const ende = new AbortController();
        const angreifer = new KeyRunState(ende.signal);
        const haengend = Array.from({ length: 4 }, () =>
            fehler(
                KeysCapability.abrufMitSchluesseln(
                    STORE,
                    s.netz,
                    angreifer,
                    alsBaseDog('https://api.example.com/x?art=haengt&key={{key:k}}', { antwort: 'bytes', maxBytes: 8 * MB }),
                    schluessel('zzzzzzzzzzzz'),
                    optionen(),
                ),
            ),
        );
        await new Promise((r) => setTimeout(r, 200));
        assert.equal(angreifer.laufendeAbrufe, KeyRunState.MAX_PARALLEL);
        for (const req of [
            KeysCapability.parseRequest('https://api.example.com/x?art=klein&key={{key:k}}', {}),
            alsBaseDog('https://api.example.com/x?art=klein&key={{key:k}}', { antwort: 'bytes', maxBytes: 1024 }),
        ]) {
            const r = await KeysCapability.abrufMitSchluesseln(
                STORE,
                s.netz,
                new KeyRunState(),
                req,
                schluessel('zzzzzzzzzzzz'),
                optionen(),
            );
            assert.equal(r.status, 200, 'ein anderer Lauf wird nicht ausgesperrt');
        }
        ende.abort();
        assert.deepEqual(await Promise.all(haengend), Array(4).fill('keys.fetch failed: aborted'));
        assert.equal(angreifer.laufendeAbrufe, 0);
    } finally {
        await s.zu();
    }
});

test('HEAD und 304 mit grosser content-length: kein response_too_large', async () => {
    const s = await lokal((req, res) => {
        if (req.method === 'HEAD') return void res.writeHead(200, { 'content-length': String(50 * MB) }).end();
        res.writeHead(304, { 'content-length': String(50 * MB) }).end();
    });
    try {
        for (const [method, status] of [
            ['HEAD', 200],
            ['GET', 304],
        ] as const) {
            for (const req of [
                KeysCapability.parseRequest('https://api.example.com/x?key={{key:k}}', { method }),
                alsBaseDog('https://api.example.com/x?key={{key:k}}', { method, antwort: 'bytes' }),
            ]) {
                const r = await KeysCapability.abrufMitSchluesseln(
                    STORE,
                    s.netz,
                    new KeyRunState(),
                    req,
                    schluessel(geheimnis()),
                    optionen(),
                );
                assert.equal(r.status, status);
            }
        }
    } finally {
        await s.zu();
    }
});

test('scrubBytes: Wert 1 Mio. mal gespiegelt ergibt schnell den festen Fehler; ohne Treffer dieselben Bytes', () => {
    const run = new KeyRunState();
    run.remember('abcdefgh');
    const echo = Buffer.from('abcdefgh'.repeat(MB)); // 8 MB, Niras Probe
    const t0 = process.hrtime.bigint();
    assert.throws(
        () => run.scrubBytes(echo),
        (err: Error) => err.message === 'too_many_key_matches',
    );
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 1000, `Abbruch frueh (${ms.toFixed(0)} ms)`);

    const ohne = randomBytes(8 * MB);
    assert.equal(run.scrubBytes(ohne), ohne, 'ohne Treffer derselbe Buffer, keine Kopie');

    // Knapp unter der Grenze: alle ersetzt, Laenge stimmt, Rest unveraendert.
    const n = SCRUB_BYTES_MAX_TREFFER - 1;
    const teile: Buffer[] = [];
    for (let i = 0; i < n; i++) teile.push(Buffer.from([0xff, i & 0xff]), Buffer.from('abcdefgh'));
    const out = run.scrubBytes(Buffer.concat(teile));
    assert.equal(out.length, n * (2 + REDACTED_KEY.length));
    assert.ok(!out.includes(Buffer.from('abcdefgh')));
    assert.deepEqual([...out.subarray(0, 2)], [0xff, 0]);

    // Ueberlappende Treffer zweier Werte verschmelzen zu EINEM Ersatz.
    const run2 = new KeyRunState();
    run2.remember('abcdefgh');
    run2.remember('cdefghij');
    assert.equal(run2.scrubBytes(Buffer.from('xabcdefghijy')).toString('latin1'), `x${REDACTED_KEY}y`);
});

test('Bytes: Treffer-Deckel als fester Fehler; nach dem Ersatz gilt maxBytes weiter', async () => {
    const wert = 'abcdefgh';
    const netz = (bytes: Buffer): KeysNetwork => ({
        resolve: async () => ['93.184.216.34'],
        send: async (): Promise<KeysNetzAntwort> => ({ status: 200, headers: {}, body: '', bytes }),
    });
    const ruf = (bytes: Buffer, maxBytes: number) =>
        fehler(
            KeysCapability.abrufMitSchluesseln(
                STORE,
                netz(bytes),
                new KeyRunState(),
                alsBaseDog('https://api.example.com/x?key={{key:k}}', { antwort: 'bytes', maxBytes }),
                schluessel(wert),
                optionen(),
            ),
        );
    assert.equal(await ruf(Buffer.from(wert.repeat(12)), 100), 'keys.fetch failed: response_too_large');
    assert.equal(await ruf(Buffer.from(wert.repeat(MB)), 8 * MB), 'keys.fetch failed: too_many_key_matches');
});

test('UTF-16LE und UTF-16BE werden ersetzt', () => {
    const wert = geheimnis();
    const run = new KeyRunState();
    run.remember(wert);
    const le = Buffer.from(wert, 'utf16le');
    const be = Buffer.from(le).swap16();
    const out = run.scrubBytes(Buffer.concat([Buffer.from('<'), le, Buffer.from('|'), be, Buffer.from('>')]));
    assert.ok(!out.includes(le) && !out.includes(be));
    assert.equal(out.toString('latin1'), `<${REDACTED_KEY}|${REDACTED_KEY}>`);
});

test('Hoechstens 4 Abrufe je Lauf gleichzeitig, weitere warten; das Laufende bricht laufende und wartende ab', async () => {
    let gleichzeitig = 0;
    let hoechstens = 0;
    const offen: Array<() => void> = [];
    const netz: KeysNetwork = {
        resolve: async () => ['93.184.216.34'],
        send: (r: KeysOutboundRequest) =>
            new Promise<KeysNetzAntwort>((resolve, reject) => {
                gleichzeitig++;
                hoechstens = Math.max(hoechstens, gleichzeitig);
                const fertig = () => {
                    gleichzeitig--;
                    resolve({ status: 200, headers: {}, body: 'ok' });
                };
                r.signal?.addEventListener('abort', () => {
                    gleichzeitig--;
                    reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
                });
                offen.push(fertig);
            }),
    };
    const ruf = (run: KeyRunState) =>
        KeysCapability.abrufMitSchluesseln(
            STORE,
            netz,
            run,
            KeysCapability.parseRequest('https://api.example.com/?k={{key:k}}', {}),
            schluessel('zzzzzzzzzzzz'),
            optionen(),
        );
    // 10 Abrufe eines Laufs: nie mehr als 4 beim Netz, alle kommen an.
    const run = new KeyRunState();
    const zehn = Array.from({ length: 10 }, () => ruf(run));
    let alle = false;
    void Promise.all(zehn).then(() => (alle = true));
    while (!alle) {
        await new Promise((r) => setTimeout(r, 5));
        assert.ok(gleichzeitig <= KeyRunState.MAX_PARALLEL);
        offen.splice(0, offen.length).forEach((f) => f());
    }
    assert.equal((await Promise.all(zehn)).length, 10);
    assert.equal(hoechstens, KeyRunState.MAX_PARALLEL);
    assert.equal(run.laufendeAbrufe, 0);

    // Laufende: 4 laufen, 2 warten — alle 6 brechen mit `aborted` ab.
    const ende = new AbortController();
    const lauf = new KeyRunState(ende.signal);
    const sechs = Array.from({ length: 6 }, () => fehler(ruf(lauf)));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(gleichzeitig, KeyRunState.MAX_PARALLEL);
    ende.abort();
    assert.deepEqual(await Promise.all(sechs), Array(6).fill('keys.fetch failed: aborted'));
    assert.equal(gleichzeitig, 0);
    // Nach dem Laufende startet nichts mehr.
    assert.equal(await fehler(ruf(lauf)), 'keys.fetch failed: aborted');
});

test('20 wartende Abrufe eines Laufs — keine Listener-Warnung am Laufende-Signal', async () => {
    const warnungen: string[] = [];
    const merke = (w: Error) => warnungen.push(w.name);
    process.on('warning', merke);
    const offen: Array<() => void> = [];
    const netz: KeysNetwork = {
        resolve: async () => ['93.184.216.34'],
        send: (r: KeysOutboundRequest) =>
            new Promise<KeysNetzAntwort>((resolve, reject) => {
                r.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
                offen.push(() => resolve({ status: 200, headers: {}, body: 'ok' }));
            }),
    };
    const ende = new AbortController();
    const run = new KeyRunState(ende.signal);
    const req = KeysCapability.parseRequest('https://api.example.com/?k={{key:k}}', {});
    const alle = Array.from({ length: 20 }, () =>
        fehler(KeysCapability.abrufMitSchluesseln(STORE, netz, run, req, schluessel('zzzzzzzzzzzz'), optionen())),
    );
    await new Promise((r) => setTimeout(r, 20));
    offen.splice(0, 2).forEach((f) => f());
    await new Promise((r) => setTimeout(r, 20));
    ende.abort();
    const ergebnisse = await Promise.all(alle);
    await new Promise((r) => setTimeout(r, 20));
    process.off('warning', merke);
    assert.equal(ergebnisse.filter((e) => e === 'ok').length, 2);
    assert.equal(ergebnisse.filter((e) => e === 'keys.fetch failed: aborted').length, 18);
    assert.deepEqual(warnungen, []);
});
