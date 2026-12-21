/**
 * Unit-Test (0.15.0): Binaerantworten nur fuer Base-Dogs — `schluessel.fetch` mit `antwort: 'bytes'` liefert alle 256
 * Bytewerte unveraendert als Response-Rumpf (Marke `x-slopdogs-antwort: bytes`), ersetzt den Schluessel auch in Bytes und
 * gibt nie den Wert heraus. Sandbox-`keys.fetch` bleibt Text und weist `antwort`/`maxBytes` ab. Key-Store und Netz der
 * Capability sind Attrappen, kein Netz nach aussen.
 *
 *   node -r ts-node/register --test test/unit/keysAntwortBase64.test.ts
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import {
    KeyRunState,
    KeysCapability,
    MAX_RESPONSE_BYTES_ROH,
    REDACTED_KEY,
    nodeKeysNetwork,
    type KeysNetzAntwort,
    type KeysNetwork,
    type KeysOutboundRequest,
} from '../../services/keysCapability';
import type { KeyStoreService, UserKeyRow } from '../../services/KeyStoreService';
import { ANTWORT_KOPF, BaseDogSchluessel } from '../../services/schluessel/BaseDogSchluessel';

const ALLE = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

function geheimnis(): string {
    return `${randomBytes(6).readUIntBE(0, 4)}:${randomBytes(27).toString('base64url')}`;
}

function zeile(alias: string): UserKeyRow {
    return {
        id: `k-${alias}`,
        ownerId: 'u1',
        alias,
        last4: 'abcd',
        ciphertext: '',
        iv: '',
        authTag: '',
        keyVersion: 1,
        allowedDomains: 'api.example.org',
        kennelGrants: null,
        quotaPerDay: null,
        usedToday: 0,
        usedDayStamp: null,
        createdAt: new Date(0),
        lastUsedAt: null,
        nutzung: 'nur_ich',
        tageslimitBesucher: null,
        besucherHeute: 0,
        besucherTag: null,
    } as UserKeyRow;
}

/** Ein Key-Store, der genau einen Schluessel kennt. */
function store(wert: string): KeyStoreService {
    return {
        enabled: true,
        findRow: async (_owner: string, alias: string) => zeile(alias),
        eigenerFuerDog: async (_owner: string, alias: string) => zeile(alias),
        decrypt: () => wert,
        fingerabdruck: () => 'ab12',
        consumeQuota: async () => true,
        zaehleBesucher: async () => true,
        touch: async () => undefined,
        identityOf: () => null,
    } as unknown as KeyStoreService;
}

/** Ein Netz, das liefert, was der Test vorgibt, und sich die Anfrage merkt (ohne sie auszugeben). */
class Netz implements KeysNetwork {
    letzte: KeysOutboundRequest | null = null;
    constructor(private readonly bytes: Buffer) {}
    async resolve(): Promise<string[]> {
        return ['93.184.216.34'];
    }
    async send(request: KeysOutboundRequest): Promise<KeysNetzAntwort> {
        this.letzte = request;
        const kopf = { 'content-type': 'application/octet-stream' };
        return request.antwort === 'bytes'
            ? { status: 200, headers: kopf, body: '', bytes: Buffer.from(this.bytes) }
            : { status: 200, headers: kopf, body: this.bytes.toString('utf8') };
    }
}

async function lokalerServer(bytes: Buffer): Promise<{ url: URL; zu: () => Promise<void> }> {
    const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(bytes);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    return { url: new URL(`http://127.0.0.1:${port}/datei`), zu: () => new Promise<void>((r) => server.close(() => r())) };
}

test('nodeKeysNetwork: antwort bytes liefert jeden Bytewert unveraendert, Text verfaelscht sie; maxBytes deckelt', async () => {
    const bytes = Buffer.concat([ALLE, randomBytes(64 * 1024)]);
    const s = await lokalerServer(bytes);
    try {
        const basis = { url: s.url, address: '127.0.0.1', method: 'GET', headers: {}, timeoutMs: 5000 };
        const roh = await nodeKeysNetwork.send({ ...basis, antwort: 'bytes', maxBytes: bytes.length });
        assert.ok(roh.bytes?.equals(bytes), 'Bytes unveraendert');
        const text = await nodeKeysNetwork.send(basis);
        assert.ok(!Buffer.from(text.body, 'utf8').equals(bytes), 'Text-Weg ist nicht binaersicher');
        await assert.rejects(nodeKeysNetwork.send({ ...basis, antwort: 'bytes', maxBytes: bytes.length - 1 }), (err: Error) =>
            /^response larger than \d+ bytes$/.test(err.message),
        );
    } finally {
        await s.zu();
    }
});

test('keys.fetch (Sandbox): keine Binaerantwort — antwort/maxBytes abgewiesen, nichts gesendet; ohne Option Text', async () => {
    const netz = new Netz(ALLE);
    const keys = new KeysCapability(store(geheimnis()), netz);
    const ctx = { userId: 'u1', isSuperUser: false };
    const url = 'https://api.example.org/x?k={{key:bot}}';
    for (const opts of [
        { antwort: 'base64' },
        { antwort: 'bytes' },
        { antwort: 'text' },
        { maxBytes: 10 },
        { antwort: 'base64', maxBytes: 1 },
    ]) {
        await assert.rejects(keys.fetch(ctx, new KeyRunState(), url, opts), /no binary responses/, JSON.stringify(opts));
    }
    assert.equal(netz.letzte, null, 'nichts gesendet');
    const text = await keys.fetch(ctx, new KeyRunState(), url, {});
    assert.equal((netz.letzte as KeysOutboundRequest | null)?.antwort, undefined);
    assert.equal(typeof text.body, 'string');
    assert.equal((text as KeysNetzAntwort).bytes, undefined, 'keine Bytes im Sandbox-Ergebnis');
});

test('schluessel.fetch (Base-Dog): antwort bytes — alle 256 Bytewerte genau, Wert auch in Bytes ersetzt, Marke; Text ohne Marke', async () => {
    const wert = geheimnis();
    const bytes = Buffer.concat([ALLE, Buffer.from(`x${wert}y`, 'utf8'), ALLE]);
    const netz = new Netz(bytes);
    const dienst = new BaseDogSchluessel(store(wert), { network: netz });
    const run = new KeyRunState();
    const anbieter = dienst.anbieterFuer({ ausfuehrender: 'u1', kennelBesitzer: 'u1', run });
    const schluessel = await anbieter.schluessel({ alias: 'bot', domains: ['api.example.org'], dog: 'Dog', klasse: undefined });
    assert.ok(schluessel);
    const fetch = schluessel.fetch.bind(schluessel) as (url: string, init?: Record<string, unknown>) => Promise<Response>;
    const antwort = await fetch('https://api.example.org/file/bot{{key:bot}}/a.bin', { antwort: 'bytes', maxBytes: 6_000_000 });
    assert.deepEqual([netz.letzte?.antwort, netz.letzte?.maxBytes], ['bytes', 6_000_000]);
    assert.equal(antwort.headers.get(ANTWORT_KOPF), 'bytes');
    const erhalten = Buffer.from(await antwort.arrayBuffer());
    assert.ok(erhalten.equals(Buffer.concat([ALLE, Buffer.from(`x${REDACTED_KEY}y`, 'utf8'), ALLE])), 'Bytes genau, nur der Wert ersetzt');
    assert.ok(!erhalten.includes(Buffer.from(wert)));
    await fetch('https://api.example.org/x?k={{key:bot}}', { antwort: 'bytes' });
    assert.equal(netz.letzte?.maxBytes, 5 * 1024 * 1024, 'Standard 5 MB');
    const text = await fetch('https://api.example.org/x?k={{key:bot}}');
    assert.equal(text.headers.get(ANTWORT_KOPF), null);
    assert.equal(netz.letzte?.antwort, undefined, 'Standard bleibt Text');
    anbieter.schliesse();
});

test('schluessel.fetch (Base-Dog): ungueltige antwort und maxBytes werden vor jedem Abruf abgewiesen', async () => {
    const wert = geheimnis();
    const netz = new Netz(ALLE);
    const dienst = new BaseDogSchluessel(store(wert), { network: netz });
    const anbieter = dienst.anbieterFuer({ ausfuehrender: 'u1', kennelBesitzer: 'u1', run: new KeyRunState() });
    const schluessel = await anbieter.schluessel({ alias: 'bot', domains: ['api.example.org'], dog: 'Dog', klasse: undefined });
    assert.ok(schluessel);
    const fetch = schluessel.fetch.bind(schluessel) as (url: string, init?: Record<string, unknown>) => Promise<Response>;
    const url = 'https://api.example.org/x?k={{key:bot}}';
    for (const opts of [
        { antwort: 'base64' },
        { antwort: 'binary' },
        { maxBytes: 10 },
        { antwort: 'text', maxBytes: 10 },
        { antwort: 'bytes', maxBytes: MAX_RESPONSE_BYTES_ROH + 1 },
        { antwort: 'bytes', maxBytes: 0 },
        { antwort: 'bytes', maxBytes: 1.5 },
        { antwort: 'bytes', maxBytes: '100' },
    ]) {
        await assert.rejects(
            fetch(url, opts),
            (err: Error) => {
                assert.ok(!err.message.includes(wert));
                return /antwort|maxBytes/.test(err.message);
            },
            JSON.stringify(opts),
        );
    }
    assert.equal(netz.letzte, null, 'nichts gesendet');
    const r = await fetch(url, { antwort: 'bytes', maxBytes: MAX_RESPONSE_BYTES_ROH });
    assert.equal(r.headers.get(ANTWORT_KOPF), 'bytes');
    anbieter.schliesse();
});
