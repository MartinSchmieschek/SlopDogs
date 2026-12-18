/**
 * Unit-Test: der Projektfilter der Kennel-Liste als Kennel (seed-data/kennels/slopdogs-kennels) ohne Browser. Die Quellen
 * laufen in einem vm-Kontext mit nachgebauten location, localStorage, history und fetch:
 * - ?projekt= liest sich in den Zustand (getrimmt, klein) und schreibt sich zurueck in die URL (teilbar);
 * - der fruehe Abruf (head-start) und K.API.list bauen denselben Pfad samt projekt — die Antwort wird nur einmal geholt;
 * - mit Projektfilter ist die Ansicht keine Standardansicht (keine gemerkte Seite); die gemerkte Seite traegt `projekt`.
 *
 *   node -r ts-node/register --test test/unit/kennelListeProjekt.test.ts
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import vm from 'vm';

const DIR = path.join(__dirname, '..', '..', 'seed-data', 'kennels', 'slopdogs-kennels');

/** Ein Dog-Rumpf der Liste: Quelltext mit `return`, die Eltern als Globale. */
function dog(file: string, globals: Record<string, unknown> = {}): unknown {
    const body = fs.readFileSync(path.join(DIR, file), 'utf8');
    return new Function(...Object.keys(globals), body)(...Object.values(globals));
}

class Browser {
    readonly abgerufen: string[] = [];
    readonly ersetzt: string[] = [];
    readonly speicher = new Map<string, string>();
    readonly kontext: vm.Context;

    constructor(search: string) {
        const speicher = this.speicher;
        const window: Record<string, unknown> = {};
        this.kontext = vm.createContext({
            window,
            URLSearchParams,
            JSON,
            Promise,
            location: { search, pathname: '/kennels', hash: '', origin: 'https://slopdogs.test' },
            history: { replaceState: (_s: unknown, _t: string, url: string) => this.ersetzt.push(url) },
            localStorage: {
                getItem: (k: string) => speicher.get(k) ?? null,
                setItem: (k: string, v: string) => void speicher.set(k, String(v)),
                removeItem: (k: string) => void speicher.delete(k),
                get length() {
                    return speicher.size;
                },
                key: (i: number) => [...speicher.keys()][i] ?? null,
            },
            document: {},
            matchMedia: () => ({ matches: false }),
            fetch: (pfad: string) => {
                this.abgerufen.push(pfad);
                return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, data: [] }) });
            },
        });
        window.fetch = this.kontext.fetch;
        window.addEventListener = () => undefined;
    }

    run(code: string): unknown {
        return vm.runInContext(code, this.kontext);
    }
}

const CFG = dog('config.js') as Record<string, unknown>;
const COPY = dog('copy.js') as Record<string, unknown>;

/** Was der Test von der Seite anfasst (K der Liste). */
interface Seite {
    S: { q: string; sort: string; dir: string; mine: boolean; fav: boolean; projekt: string };
    API: { list(p: Record<string, unknown>, aktuell: () => boolean): Promise<unknown> };
    readUrl(): boolean;
    writeUrl(withNew: boolean): void;
    standardView(): boolean;
    rememberFirst(items: object[]): void;
}

/** State und API der Seite in diesem Browser, mit gelesener URL. */
function seite(browser: Browser): Seite {
    const K = { CFG, COPY } as unknown as Seite;
    browser.kontext.__K = K;
    for (const file of ['script-state.js', 'script-api.js', 'script-cache.js']) {
        browser.run(`(${dog(file) as string})(__K)`);
    }
    K.readUrl();
    return K;
}

/** Der Pfad, den der Kopf-Start abruft. */
function kopfStart(browser: Browser): string {
    const html = dog('head-start.js', { SlopdogsKennelsConfig: CFG }) as string;
    browser.run(html.replace(/^<script>/, '').replace(/<\/script>$/, ''));
    assert.equal(browser.abgerufen.length, 1, 'head-start ruft genau einmal ab');
    return browser.abgerufen[0];
}

test('?projekt= wird gelesen (getrimmt, klein) und in die URL zurueckgeschrieben', () => {
    const browser = new Browser('?projekt=%20DogPit%20&mine=1');
    const K = seite(browser);
    assert.equal(K.S.projekt, 'dogpit');
    K.writeUrl(false);
    assert.equal(browser.ersetzt.at(-1), '/kennels?mine=1&projekt=dogpit');
    K.S.projekt = '';
    K.writeUrl(false);
    assert.equal(browser.ersetzt.at(-1), '/kennels?mine=1');
});

test('Kopf-Start und K.API.list bauen denselben Pfad samt projekt', async () => {
    const browser = new Browser('?q=boss&projekt=dogpit&sort=updatedAt&dir=desc');
    const frueh = kopfStart(browser);
    assert.match(frueh, /[?&]projekt=dogpit(&|$)/);
    const K = seite(browser);
    await K.API.list(
        {
            limit: CFG.pageSize,
            offset: 0,
            q: K.S.q,
            sort: K.S.sort,
            dir: K.S.dir,
            mine: K.S.mine,
            favorites: K.S.fav,
            projekt: K.S.projekt,
        },
        () => true,
    );
    assert.equal(browser.abgerufen.length, 1, 'die Seite nimmt die fruehe Antwort, kein zweiter Abruf');
});

test('ohne projekt bleibt der Pfad wie bisher', () => {
    const browser = new Browser('?q=boss');
    assert.doesNotMatch(kopfStart(browser), /projekt/);
});

test('mit Projektfilter keine Standardansicht; die gemerkte Seite traegt projekt', () => {
    const K = seite(new Browser('?projekt=dogpit'));
    assert.equal(K.standardView(), false);
    K.S.projekt = '';
    assert.equal(K.standardView(), true);
    const browser = new Browser('');
    const L = seite(browser);
    L.rememberFirst([
        { id: 'v1', lineageId: 'a', name: 'A', visibility: 'public', projekt: 'dogpit' },
        { id: 'v2', lineageId: 'b', name: 'B', visibility: 'public' },
    ]);
    const gemerkt = JSON.parse(browser.speicher.get(CFG.firstStore as string) ?? 'null');
    assert.deepEqual(
        gemerkt.pages[0].items.map((k: { projekt: unknown }) => k.projekt),
        ['dogpit', null],
    );
});

test('die geaenderten Dogs der Liste lassen sich parsen (Rumpf und gelieferter Skript-Code)', () => {
    for (const file of ['script-row.js', 'script-events.js', 'script-render.js', 'script-empty.js', 'script-list.js']) {
        const quelle = dog(file);
        assert.equal(typeof quelle, 'string', file);
        assert.doesNotThrow(() => new Function(`return (${quelle as string});`), file);
    }
    for (const file of ['toolbar.js', 'style-row.js']) {
        const rumpf = fs.readFileSync(path.join(DIR, file), 'utf8');
        assert.doesNotThrow(() => new Function(rumpf), file);
    }
    assert.match(fs.readFileSync(path.join(DIR, 'toolbar.js'), 'utf8'), /id="f-projekt"/);
});
