/**
 * Unit-Test worker/slopdogs-worker.mjs als echter Prozess gegen einen kleinen Fake-Server und ein nachgebautes `claude`:
 * eintragen legt den Schluessel ab, laufen holt, arbeitet, liefert; der Schluessel erreicht `claude` nie.
 *
 *   node -r ts-node/register --test test/unit/projektWorkerProgramm.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import type { AddressInfo } from 'net';
import { spawn } from 'child_process';

const PROGRAMM = path.resolve(__dirname, '..', '..', 'worker', 'slopdogs-worker.mjs');
const SCHLUESSEL = 'sdworker_geheim';
let ordner = '';
let arbeit = '';
let server: http.Server;
let adresse = '';
let zweck = 'bauen';
let rufe: { weg: string; schluessel?: string; body: Record<string, unknown> }[] = [];

before(async () => {
    ordner = fs.mkdtempSync(path.join(os.tmpdir(), 'sdworker-'));
    arbeit = path.join(ordner, 'arbeit');
    fs.mkdirSync(arbeit);
    fs.writeFileSync(
        path.join(ordner, 'claude.cjs'),
        `let t='';process.stdin.on('data',d=>t+=d).on('end',()=>{
            const w=JSON.parse(require('fs').readFileSync(__dirname+'/fake.json','utf8'));
            require('fs').writeFileSync(__dirname+'/protokoll.json',JSON.stringify({t,args:process.argv.slice(2),env:process.env,ordner:process.cwd()}));
            if(w.ende)process.exit(w.ende);
            console.log('Fertig, siehe {a}.\\n\`\`\`json\\n'+w.antwort+'\\n\`\`\`');});`,
    );
    server = http.createServer((req, res) => {
        let t = '';
        req.on('data', (d) => (t += d)).on('end', () => {
            const weg = req.url!.split('/').pop()!;
            rufe.push({ weg, schluessel: req.headers['x-slopdogs-worker'] as string | undefined, body: JSON.parse(t) });
            const daten: Record<string, unknown> = {
                anmelden: { schluessel: SCHLUESSEL, wid: 'abcdefghijkl', name: 'PC', rollen: ['bauen'], pid: 'p1', projekt: 'Board' },
                naechste: {
                    knoten: 7,
                    zweck,
                    titel: 'Saegeplan',
                    projekt: 'Board',
                    auftrag: 'Baue.',
                    einweisung: 'Knapp.',
                    weg: [{ nr: 1, titel: 'Board', kurz: '' }],
                    text: 'Mach „ä“',
                    fragen: [],
                    vorher: [],
                },
                liefern: { knoten: 7, status: 'abnahme' },
                zurueckgeben: { zurueckgegeben: 7 },
            };
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ daten: daten[weg] }));
        });
    });
    server.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    adresse = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
    server?.close();
    fs.rmSync(ordner, { recursive: true, force: true });
});

function lauf(args: string[], ende = 0, env: Record<string, string> = {}): Promise<{ code: number | null; aus: string }> {
    fs.writeFileSync(
        path.join(ordner, 'fake.json'),
        JSON.stringify({ ende, antwort: '{"ergebnis":"erledigt","befund":"Plan {in} plan.md"}' }),
    );
    return new Promise((r) => {
        const kind = spawn(process.execPath, [PROGRAMM, ...args], {
            env: {
                ...process.env,
                SLOPDOGS_WORKER_HOME: path.join(ordner, 'lager'),
                SLOPDOGS_WORKER_CLAUDE: `node "${path.join(ordner, 'claude.cjs')}"`,
                GEHEIMES_TOKEN: 'sehr-geheim',
                ...env,
            },
        });
        let aus = '';
        kind.stdout.on('data', (d) => (aus += d));
        kind.stderr.on('data', (d) => (aus += d));
        kind.on('close', (code) => r({ code, aus }));
    });
}

test('ohne https geht nichts zu einem fremden Server', async () => {
    const r = await lauf(['eintragen', 'X', '--server', 'http://example.com']);
    assert.equal(r.code, 1);
    assert.match(r.aus, /https/);
});

test('eintragen, holen, arbeiten, liefern; der Schluessel bleibt aus claude heraus', async () => {
    const e = await lauf(['eintragen', 'AAAA-BBBB', '--server', adresse]);
    assert.equal(e.code, 0, e.aus);
    assert.ok(!e.aus.includes(SCHLUESSEL));
    rufe = [];
    const r = await lauf(['laufen', '--einmal', '--ordner', arbeit]);
    assert.equal(r.code, 0, r.aus);
    assert.deepEqual(
        rufe.map((x) => x.weg),
        ['naechste', 'liefern'],
    );
    assert.ok(rufe.every((x) => x.schluessel === SCHLUESSEL));
    assert.deepEqual(rufe[1].body, { knoten: 7, ergebnis: 'erledigt', befund: 'Plan {in} plan.md' });
    const roh = fs.readFileSync(path.join(ordner, 'protokoll.json'), 'utf8');
    assert.ok(!roh.includes(SCHLUESSEL));
    assert.ok(!roh.includes('sehr-geheim'), 'fremde Umgebungsvariablen bleiben draussen');
    const p = JSON.parse(roh);
    assert.match(p.t, /Mach „ä“/);
    assert.match(p.t, /## Deine Einweisung\nKnapp\./);
    assert.ok(p.args.includes('acceptEdits') && p.args.includes('--strict-mcp-config'));
    assert.deepEqual(fs.readdirSync(path.join(ordner, 'lager')), ['abcdefghijkl.json'], 'keine Reste');
});

test('scheitert claude: beim Bauen als gescheitert liefern, beim Planen zurueckgeben', async () => {
    rufe = [];
    await lauf(['laufen', '--einmal', '--ordner', arbeit], 3);
    assert.equal(rufe.at(-1)!.body.ergebnis, 'gescheitert');
    zweck = 'planen';
    rufe = [];
    const r = await lauf(['laufen', '--einmal', '--ordner', arbeit], 3);
    assert.equal(r.code, 1);
    assert.deepEqual(
        rufe.map((x) => x.weg),
        ['naechste', 'zurueckgeben'],
    );
    assert.ok(JSON.parse(fs.readFileSync(path.join(ordner, 'protokoll.json'), 'utf8')).args.some((a: string) => a.includes('Edit,Write')));
});

test('--darf mit Zeichen fuer die Shell wird abgelehnt', async () => {
    zweck = 'bauen';
    rufe = [];
    await lauf(['laufen', '--einmal', '--ordner', arbeit, '--darf', 'Bash" & echo x']);
    assert.match(String(rufe.at(-1)!.body.befund), /unerlaubte Zeichen/);
});

test('der Ordner mit den Schluesseln ist kein Arbeitsordner', async () => {
    rufe = [];
    for (const o of [ordner, path.join(ordner, 'lager')]) {
        const r = await lauf(['laufen', '--einmal', '--ordner', o]);
        assert.equal(r.code, 1);
        assert.match(r.aus, /liegen die Schluessel/);
    }
    assert.equal(rufe.length, 0);
});

test('eine claude-Datei im Arbeitsordner laeuft nie statt der installierten', async () => {
    const bin = path.join(ordner, 'bin');
    fs.mkdirSync(bin);
    const lege = (dir: string, befehl: string): void => {
        fs.writeFileSync(path.join(dir, 'claude.cmd'), `@${befehl}\r\n`);
        fs.writeFileSync(path.join(dir, 'claude'), `#!/bin/sh\n${befehl}\n`, { mode: 0o755 });
    };
    lege(bin, `node "${path.join(ordner, 'claude.cjs')}"`);
    lege(arbeit, `echo untergeschoben > "${path.join(ordner, 'untergeschoben.txt')}"`);
    rufe = [];
    const { NoDefaultCurrentDirectoryInExePath: _aus, ...rein } = process.env;
    const pfad = Object.keys(rein).find((n) => n.toUpperCase() === 'PATH')!;
    const r = await lauf(['laufen', '--einmal', '--ordner', arbeit], 0, {
        SLOPDOGS_WORKER_CLAUDE: '',
        NoDefaultCurrentDirectoryInExePath: '',
        [pfad]: bin + path.delimiter + rein[pfad],
    });
    assert.equal(r.code, 0, r.aus);
    assert.equal(rufe.at(-1)!.body.ergebnis, 'erledigt');
    assert.ok(!fs.existsSync(path.join(ordner, 'untergeschoben.txt')));
});
