/**
 * Postgres-Pruefung der Projekt-Ablage (0.13.0, Projekt-Dog Phase 2) — gegen eine LEERE Test-Datenbank, nie gegen live.
 *
 *   PG_TEST_URL=postgres://user:pass@host:5432/db npx ts-node scripts/test-projekte-postgres.ts
 *
 * Die Adresse kommt NUR aus PG_TEST_URL (kein Rueckfall auf DATABASE_URL); sie geht nur in die Umgebung der
 * Kindprozesse und an die eigenen Clients, nie in die Ausgabe. Ablauf:
 * 1. Eigenen Postgres-Client aus schema.postgres.prisma nach store/generated/prisma-projekte-pg-test erzeugen (der
 *    Haupt-Client in node_modules bleibt SQLite; am Ende geprueft). Datenbank muss leer sein.
 * 2. Schema von 0.12.0 (git show 30478d3) pushen (--skip-generate), Tabellen und Spalten merken.
 * 3. Neues Schema pushen OHNE --accept-data-loss: Exit 0, keine Datenverlust-Warnung.
 * 4. Differenz: genau die 7 neuen Tabellen (mit den Workern) und Dog.shellLaufZiele.
 * 5. Zwei Clients, je 20 `aendere` parallel auf einen Knoten (ver wie vorher gelesen, also bedingt): Ereignis-Nummern
 *    lueckenlos, erfolgreich + Konflikt = 40, ver = 1 + erfolgreich.
 * 6. `beanspruche` parallel von zwei Clients → genau einer; `binde` desselben Kennels (voll) parallel an zwei Projekte →
 *    genau eine Bindung (Serializable).
 * 7. Dauer je Transaktion (min/median/max). 8. Alle angelegten Zeilen loeschen, Temp-Dateien weg.
 * Exit 0 nur, wenn alles passt. Einmal je Datenbank: die Tabellen bleiben stehen (nur die Zeilen gehen), ein zweiter
 * Lauf bricht mit „nicht leer“ ab — fuer einen neuen Lauf eine frische Test-Datenbank nehmen.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import type { PrismaClient } from '@prisma/client';
import { PrismaProjektStore } from '../config/projekte/PrismaProjektStore';
import type { ProjektAendernErgebnis } from '../config/projekte/IProjektStore';

const ROOT = path.resolve(__dirname, '..');
const BASIS_COMMIT = '30478d3';
const NEUE_TABELLEN = [
    'KennelGeburt',
    'ProjektEreignis',
    'ProjektKnoten',
    'ProjektKopf',
    'ProjektWorker',
    'ProjektWorkerStueck',
    'ProjektZugang',
];
const CLIENT_DIR = path.join(ROOT, 'store', 'generated', 'prisma-projekte-pg-test');
const JE_CLIENT = 20;

const url = process.env.PG_TEST_URL;
if (!url) {
    console.error('[projekte-pg] PG_TEST_URL fehlt — Aufruf: PG_TEST_URL=postgres://... npx ts-node scripts/test-projekte-postgres.ts');
    process.exit(2);
}

const fehler: string[] = [];
function pruefe(ok: boolean, text: string): void {
    console.log(`${ok ? 'ok  ' : 'FEHL'} ${text}`);
    if (!ok) fehler.push(text);
}

/** Zugangsdaten aus einer Ausgabe entfernen (Prisma zeigt sie nicht, sicher ist sicher). */
function maskiert(text: string): string {
    return text.replace(/\/\/[^@\s/]+@/g, '//***@');
}

/** prisma-CLI mit PG_TEST_URL als DATABASE_URL — nur in der Umgebung des Kindprozesses. */
function prisma(args: string[]): { code: number; ausgabe: string } {
    const r = spawnSync('npx', ['prisma', ...args], {
        cwd: ROOT,
        env: { ...process.env, DATABASE_URL: url },
        encoding: 'utf8',
        shell: true,
    });
    return { code: r.status ?? 1, ausgabe: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

function hauptClientIstSqlite(): boolean {
    const schema = fs.readFileSync(path.join(ROOT, 'node_modules', '.prisma', 'client', 'schema.prisma'), 'utf8');
    return /provider\s*=\s*"sqlite"/.test(schema);
}

type Spalten = Map<string, Set<string>>;

async function spalten(client: PrismaClient): Promise<Spalten> {
    const zeilen = await client.$queryRaw<Array<{ table_name: string; column_name: string }>>`
        SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()`;
    const ergebnis: Spalten = new Map();
    for (const z of zeilen) {
        if (!ergebnis.has(z.table_name)) ergebnis.set(z.table_name, new Set());
        ergebnis.get(z.table_name)!.add(z.column_name);
    }
    return ergebnis;
}

function statistik(ms: number[]): string {
    const s = [...ms].sort((a, b) => a - b);
    return `min ${s[0].toFixed(1)} / median ${s[Math.floor(s.length / 2)].toFixed(1)} / max ${s[s.length - 1].toFixed(1)} ms (n=${s.length})`;
}

async function main(): Promise<void> {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slopdogs-projekte-pg-'));
    const clients: PrismaClient[] = [];
    const pids: string[] = [];
    let store: PrismaProjektStore | null = null;
    try {
        pruefe(hauptClientIstSqlite(), 'Haupt-Client in node_modules ist SQLite (vorher)');

        // 1. Eigener Postgres-Client (Ausgabe unter store/generated: dort findet er @prisma/client/runtime).
        const neuesSchema = fs.readFileSync(path.join(ROOT, 'store', 'prisma', 'schema.postgres.prisma'), 'utf8');
        const clientSchema = path.join(tmp, 'client.prisma');
        const output = CLIENT_DIR.replace(/\\/g, '/');
        fs.writeFileSync(
            clientSchema,
            neuesSchema.replace(
                /generator client \{[^}]*\}/,
                `generator client {\n  provider = "prisma-client-js"\n  output   = "${output}"\n}`,
            ),
        );
        const gen = prisma(['generate', '--schema', `"${clientSchema}"`]);
        if (gen.code !== 0) throw new Error(`prisma generate (Test-Client) gescheitert:\n${maskiert(gen.ausgabe)}`);
        // eslint-disable-next-line @typescript-eslint/no-require-imports -- erzeugter Client, erst zur Laufzeit vorhanden
        const mod = require(CLIENT_DIR) as { PrismaClient: new (o: { datasources: { db: { url: string } } }) => PrismaClient };
        const a = new mod.PrismaClient({ datasources: { db: { url: url! } } });
        const b = new mod.PrismaClient({ datasources: { db: { url: url! } } });
        clients.push(a, b);

        const leer = await spalten(a);
        if (leer.size > 0) throw new Error(`Test-Datenbank ist nicht leer (${leer.size} Tabellen) — Abbruch, nichts geaendert`);

        // 2. Schema von 0.12.0.
        const alt = spawnSync('git', ['show', `${BASIS_COMMIT}:store/prisma/schema.postgres.prisma`], { cwd: ROOT, encoding: 'utf8' });
        if (alt.status !== 0) throw new Error(`git show ${BASIS_COMMIT} gescheitert: ${alt.stderr}`);
        const altSchema = path.join(tmp, 'alt.prisma');
        fs.writeFileSync(altSchema, alt.stdout);
        const altPush = prisma(['db', 'push', '--schema', `"${altSchema}"`, '--skip-generate']);
        if (altPush.code !== 0) throw new Error(`db push (0.12.0) gescheitert:\n${maskiert(altPush.ausgabe)}`);
        const vorher = await spalten(a);
        console.log(`[projekte-pg] Schema 0.12.0: ${vorher.size} Tabellen`);

        // 3. Neues Schema ohne --accept-data-loss.
        const neuPush = prisma(['db', 'push', '--schema', 'store/prisma/schema.postgres.prisma', '--skip-generate']);
        pruefe(neuPush.code === 0, 'db push neues Schema ohne --accept-data-loss: Exit 0');
        pruefe(!/data loss|accept-data-loss|will be lost/i.test(neuPush.ausgabe), 'keine Datenverlust-Warnung');
        if (neuPush.code !== 0) console.log(maskiert(neuPush.ausgabe));

        // 4. Differenz.
        const nachher = await spalten(a);
        const neueTabellen = [...nachher.keys()].filter((t) => !vorher.has(t)).sort();
        pruefe(JSON.stringify(neueTabellen) === JSON.stringify(NEUE_TABELLEN), `neue Tabellen: ${neueTabellen.join(', ')}`);
        const geaendert: string[] = [];
        for (const [tabelle, alteSpalten] of vorher) {
            const neue = nachher.get(tabelle) ?? new Set<string>();
            for (const s of neue) if (!alteSpalten.has(s)) geaendert.push(`+${tabelle}.${s}`);
            for (const s of alteSpalten) if (!neue.has(s)) geaendert.push(`-${tabelle}.${s}`);
        }
        pruefe(
            JSON.stringify(geaendert) === JSON.stringify(['+Dog.shellLaufZiele']),
            `Spalten-Differenz: ${geaendert.join(', ') || '(keine)'}`,
        );

        // 5. Zwei Clients, je 20 bedingte Aenderungen parallel.
        store = new PrismaProjektStore(a);
        const storeB = new PrismaProjektStore(b);
        const pid = `pgtest${Date.now().toString(36)}`.slice(0, 12);
        pids.push(pid);
        await store.anlegen({ pid, titel: 'PG-Test', besitzerId: 'pg-test', einstellung: '{}' });
        const anlage = await store.aendere(pid, async () => ({
            wert: null,
            neu: [
                {
                    elternNr: null,
                    art: 'aufgabe',
                    titel: 'Ziel',
                    kurz: '',
                    text: '',
                    status: 'entwurf',
                    wartetAuf: '',
                    vonArt: 'agent',
                    von: 'pg-test',
                },
            ],
            ereignisse: [{ knotenNr: { neu: 0 }, art: 'angelegt', vonArt: 'agent', von: 'pg-test', kurz: 'Ziel', knotenVer: 1 }],
        }));
        if (!anlage.ok) throw new Error('Anlage des Knotens gescheitert');

        const dauer: number[] = [];
        const eine = async (s: PrismaProjektStore): Promise<ProjektAendernErgebnis<number>> => {
            // ver wie ein Agent sie mitschickt: vorher gelesen, ausserhalb der Transaktion — daher echte Konflikte.
            const [k] = await s.knoten(pid, [1], false);
            const start = performance.now();
            const r = await s.aendere(pid, async () => ({
                wert: k.ver,
                knoten: [{ nr: 1, erwartet: { status: k.status, ver: k.ver }, setze: { ver: k.ver + 1 } }],
                ereignisse: [
                    { knotenNr: 1, art: 'geaendert', vonArt: 'agent', von: 'pg-test', kurz: `v${k.ver + 1}`, knotenVer: k.ver + 1 },
                ],
            }));
            dauer.push(performance.now() - start);
            return r;
        };
        const alle = await Promise.all([
            ...Array.from({ length: JE_CLIENT }, () => eine(store!)),
            ...Array.from({ length: JE_CLIENT }, () => eine(storeB)),
        ]);
        const erfolgreich = alle.filter((r) => r.ok).length;
        const konflikte = alle.filter((r) => !r.ok && r.fehler === 'konflikt').length;
        pruefe(
            erfolgreich + konflikte === 2 * JE_CLIENT,
            `aendere: ${erfolgreich} erfolgreich + ${konflikte} Konflikte = ${2 * JE_CLIENT}`,
        );
        const [knoten] = await store.knoten(pid, [1], false);
        pruefe(knoten.ver === 1 + erfolgreich, `keine verlorene Aenderung: ver ${knoten.ver} = 1 + ${erfolgreich}`);
        const nrs = (await store.ereignisseAb(pid, 0, 1000)).map((e) => e.nr);
        const erwartet = Array.from({ length: 1 + erfolgreich }, (_, i) => i + 1);
        pruefe(JSON.stringify(nrs) === JSON.stringify(erwartet), `Ereignis-Nummern lueckenlos 1..${erwartet.length}`);
        const kopf = await store.kopf(pid);
        pruefe(
            kopf?.ereignisNr === erwartet.length && kopf?.knotenNr === 1,
            `Kopf: ereignisNr ${kopf?.ereignisNr}, knotenNr ${kopf?.knotenNr}`,
        );

        // 6. beanspruche parallel; binde parallel (Serializable).
        await store.binde({ pid, kennelId: 'pg-lauscher', art: 'lauscher', geburt: 'g', gebundenVon: 'pg-test', gebundenAls: 'besitzer' });
        let beanspruchtOk = true;
        for (let runde = 0; runde < 5; runde++) {
            const jetzt = Date.now() + runde * 10_000_000;
            const bis = erwartet.length;
            const r = await Promise.all([
                store.beanspruche(pid, 'pg-lauscher', bis, jetzt, 1000),
                storeB.beanspruche(pid, 'pg-lauscher', bis, jetzt, 1000),
            ]);
            if (r.filter(Boolean).length !== 1) beanspruchtOk = false;
            // Zuruecksetzen fuer die naechste Runde: gemeldetBis 0, keine Sperre.
            await store.fehlgeschlagen(pid, 'pg-lauscher', 0, 0);
        }
        pruefe(beanspruchtOk, 'beanspruche parallel: je Runde genau einer (5 Runden)');

        let bindeOk = true;
        for (let runde = 0; runde < 5; runde++) {
            const p1 = `${pid.slice(0, 9)}b${runde}a`;
            const p2 = `${pid.slice(0, 9)}b${runde}b`;
            pids.push(p1, p2);
            await store.anlegen({ pid: p1, titel: 'B1', besitzerId: 'pg-test', einstellung: '{}' });
            await store.anlegen({ pid: p2, titel: 'B2', besitzerId: 'pg-test', einstellung: '{}' });
            const kennelId = `pg-kennel-${runde}`;
            const zeile = (p: string) => ({
                pid: p,
                kennelId,
                art: 'voll' as const,
                geburt: 'g',
                gebundenVon: 'pg-test',
                gebundenAls: 'besitzer',
            });
            const r = await Promise.all([store.binde(zeile(p1)), storeB.binde(zeile(p2))]);
            const zeilen = await store.zugaengeVonKennel(kennelId);
            if (r.filter((x) => x === 'angelegt').length !== 1 || zeilen.length !== 1) {
                bindeOk = false;
                console.log(`     Runde ${runde}: ${r.join(', ')}, Zeilen ${zeilen.length}`);
            }
        }
        pruefe(bindeOk, 'binde parallel (voll, zwei Projekte): je Runde genau eine Bindung (5 Runden)');

        // 7. Dauer.
        console.log(`[projekte-pg] Dauer je aendere: ${statistik(dauer)}`);
    } finally {
        // 8. Aufraeumen: alle angelegten Zeilen, Clients, Temp-Dateien.
        if (store) for (const p of pids) await store.loesche(p).catch((e) => fehler.push(`loesche ${p}: ${e}`));
        await Promise.all(clients.map((c) => c.$disconnect()));
        fs.rmSync(tmp, { recursive: true, force: true });
        try {
            fs.rmSync(CLIENT_DIR, { recursive: true, force: true });
        } catch {
            // Windows: die Engine-DLL ist bis Prozessende geladen. Der Ordner ist gitignored; der naechste Lauf ueberschreibt ihn.
            console.log(`[projekte-pg] ${path.relative(ROOT, CLIENT_DIR)} bleibt bis zum naechsten Lauf liegen (Engine geladen)`);
        }
    }
    pruefe(hauptClientIstSqlite(), 'Haupt-Client in node_modules ist SQLite (nachher)');
}

main()
    .then(() => {
        console.log(fehler.length === 0 ? '[projekte-pg] alles ok' : `[projekte-pg] ${fehler.length} Fehler`);
        process.exit(fehler.length === 0 ? 0 : 1);
    })
    .catch((e) => {
        console.error('[projekte-pg] Abbruch:', maskiert(e instanceof Error ? e.message : String(e)));
        process.exit(1);
    });
