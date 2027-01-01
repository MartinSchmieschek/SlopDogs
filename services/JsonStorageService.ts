/**
 * ~~~ JSON-STORAGE-SERVICE — fachlich getrennte KV-Ablage ~~~
 *
 * DB aus JSON_STORAGE_DATABASE_URL, Schema: store/prisma-json-storage/schema.prisma.
 * Fachlich unabhaengig vom Run-Cache (PrismaCacheHandler) und vom Nodes/Kennels-Store; liegt die
 * Tabelle physisch in der Store-Datenbank (Single-DB), nutzt der Service den Store-Client mit
 * (store/SharedPrismaClients.ts), sonst einen eigenen.
 *
 * Die mitgelieferte Ablage der App-Config (`jsonAblage`, Schnittstelle config/json/IJsonAblage.ts).
 * Wird in main.ts ueber `registerVmGlobalCapability('jsonStore', ...)` als
 * VM-Global-Capability registriert -- jeder SerializedDog sieht jsonStore.get/
 * set/delete/has/list/snapshot automatisch im VM-Context, ohne Parent.
 *
 * Client-Pfad: relativ zum Projektroot (process.cwd()), damit dist/main.js nicht
 * nach dist/store/generated sucht.
 */

import path from 'path';
import type { PrismaClient } from '../store/generated/prisma-json-storage-client';
import type { PrismaClientLease, SharedPrismaClients } from '../store/SharedPrismaClients';
import type { IJsonAblage, IJsonAblageTx, JsonEntrySnapshot } from '../config/json/IJsonAblage';

function createPrismaJsonStorageClient(dbUrl: string): PrismaClient {
    const mod = require(
        path.join(process.cwd(), 'store/generated/prisma-json-storage-client'),
    ) as typeof import('../store/generated/prisma-json-storage-client');
    return new mod.PrismaClient({
        datasources: { db: { url: dbUrl } },
    });
}

/** So viele Schluessel je Abfrage: SQLite kennt eine Obergrenze fuer Parameter. */
const SCHLUESSEL_JE_ABFRAGE = 500;
/** Wartezeit auf eine Verbindung und Laufzeit einer Transaktion: viele Aenderungen stehen an derselben Sperre an. */
const TX_OPTIONEN = { maxWait: 15_000, timeout: 30_000 };

type JsonEintraege = Pick<PrismaClient, 'jsonEntry'>;

/** Lesen, Schreiben und Sperren in einer Transaktion (`JsonStorageService.transaktion`). */
export class JsonStorageTx implements IJsonAblageTx {
    constructor(private readonly db: JsonEintraege) {}

    /**
     * Haelt diese Sperre bis zum Ende der Transaktion. Eine Zeile wird geschrieben: Postgres sperrt sie, SQLite nimmt damit die
     * Schreibsperre der Datei. Muss der erste Zugriff der Transaktion sein (SQLite kann Lesen nicht zu Schreiben aufwerten).
     */
    async sperre(key: string): Promise<void> {
        await JsonStorageService.schreibe(this.db, key, null);
    }

    getMany(keys: readonly string[]): Promise<Map<string, unknown>> {
        return JsonStorageService.lies(this.db, keys);
    }

    async set(key: string, value: unknown): Promise<void> {
        await JsonStorageService.schreibe(this.db, key, value);
    }

    async delete(key: string): Promise<boolean> {
        return (await this.db.jsonEntry.deleteMany({ where: { key } })).count > 0;
    }

    deletePrefix(prefix: string): Promise<number> {
        return JsonStorageService.loeschePraefix(this.db, prefix);
    }
}

export class JsonStorageService implements IJsonAblage {
    private readonly lease: PrismaClientLease<PrismaClient>;
    private prisma: PrismaClient;

    /**
     * @param clients liefert den Store-Client, wenn die JSON-Ablage in der Store-Datenbank liegt —
     *   sonst entsteht ein eigener Client auf `databaseUrl`.
     */
    constructor(clients: SharedPrismaClients, databaseUrl: string) {
        this.lease = clients.lease('jsonStorage', () => createPrismaJsonStorageClient(databaseUrl));
        this.prisma = this.lease.client;
    }

    async get<T = unknown>(key: string): Promise<T | undefined> {
        const row = await this.prisma.jsonEntry.findUnique({ where: { key } });
        if (!row) return undefined;
        return JSON.parse(row.value) as T;
    }

    async set<T = unknown>(key: string, value: T): Promise<void> {
        await JsonStorageService.schreibe(this.prisma, key, value);
    }

    /** Viele Schluessel auf einmal; was es nicht gibt, fehlt in der Antwort. */
    getMany(keys: readonly string[]): Promise<Map<string, unknown>> {
        return JsonStorageService.lies(this.prisma, keys);
    }

    /**
     * Alles oder nichts: wirft `lauf`, ist nichts geschrieben. Was zusammengehoert, schuetzt `lauf` mit `tx.sperre` (zuerst, und
     * ueberall in derselben Reihenfolge).
     */
    transaktion<T>(lauf: (tx: JsonStorageTx) => Promise<T>): Promise<T> {
        return this.prisma.$transaction((tx) => lauf(new JsonStorageTx(tx)), TX_OPTIONEN);
    }

    /** @internal */
    static async lies(db: JsonEintraege, keys: readonly string[]): Promise<Map<string, unknown>> {
        const werte = new Map<string, unknown>();
        for (let i = 0; i < keys.length; i += SCHLUESSEL_JE_ABFRAGE) {
            const key = { in: keys.slice(i, i + SCHLUESSEL_JE_ABFRAGE) };
            for (const row of await db.jsonEntry.findMany({ where: { key } })) werte.set(row.key, JSON.parse(row.value));
        }
        return werte;
    }

    /** @internal */
    static async schreibe(db: JsonEintraege, key: string, value: unknown): Promise<void> {
        const payload = JSON.stringify(value);
        const updatedAt = BigInt(Date.now());
        await db.jsonEntry.upsert({
            where: { key },
            create: { key, value: payload, updatedAt },
            update: { value: payload, updatedAt },
        });
    }

    async delete(key: string): Promise<boolean> {
        const res = await this.prisma.jsonEntry.deleteMany({ where: { key } });
        return res.count > 0;
    }

    async has(key: string): Promise<boolean> {
        const row = await this.prisma.jsonEntry.findUnique({ where: { key } });
        return row !== null;
    }

    /** Alle Schluessel, die so anfangen ('' = alle): in der Datenbank gefiltert, ohne die Werte zu laden. */
    async list(prefix: string): Promise<string[]> {
        const where = prefix ? { key: { startsWith: prefix } } : {};
        const rows = await this.prisma.jsonEntry.findMany({ where, select: { key: true } });
        return rows.map((r) => r.key).filter((k) => k.startsWith(prefix));
    }

    /**
     * Schluessel mit diesem Praefix, aufsteigend sortiert, hoechstens `limit` — in der Datenbank gefiltert (Plugin-Speicher,
     * 0.3.9).
     */
    async listPrefix(prefix: string, limit: number): Promise<string[]> {
        if (!prefix) throw new Error('listPrefix: leeres Praefix');
        const grenze = Math.max(0, Math.floor(limit));
        const keys: string[] = [];
        // SQLite vergleicht LIKE fuer ASCII ohne Gross-/Kleinschreibung: exakt nachfiltern und weiterlesen, bis es reicht.
        for (let skip = 0; keys.length < grenze; skip += grenze) {
            const rows = await this.prisma.jsonEntry.findMany({
                where: { key: { startsWith: prefix } },
                select: { key: true },
                orderBy: { key: 'asc' },
                skip,
                take: grenze,
            });
            keys.push(...rows.map((r) => r.key).filter((k) => k.startsWith(prefix)));
            if (rows.length < grenze) break;
        }
        return keys.slice(0, grenze);
    }

    /** Loescht alle Schluessel mit diesem Praefix (Plugin-Speicher leeren); liefert die Anzahl. */
    deletePrefix(prefix: string): Promise<number> {
        return JsonStorageService.loeschePraefix(this.prisma, prefix);
    }

    /** @internal */
    static async loeschePraefix(db: JsonEintraege, prefix: string): Promise<number> {
        if (!prefix) throw new Error('deletePrefix: leeres Praefix');
        // Exakt (SQLite: LIKE ohne Gross-/Kleinschreibung) — erst die passenden Schluessel, dann genau die loeschen.
        const keys = (await db.jsonEntry.findMany({ where: { key: { startsWith: prefix } }, select: { key: true } }))
            .map((r) => r.key)
            .filter((k) => k.startsWith(prefix));
        let count = 0;
        for (let i = 0; i < keys.length; i += SCHLUESSEL_JE_ABFRAGE) {
            const res = await db.jsonEntry.deleteMany({ where: { key: { in: keys.slice(i, i + SCHLUESSEL_JE_ABFRAGE) } } });
            count += res.count;
        }
        return count;
    }

    /** Genau diese Eintraege, mit Zeitpunkt. */
    async snapshot(keys: readonly string[]): Promise<JsonEntrySnapshot[]> {
        const eintraege: JsonEntrySnapshot[] = [];
        for (let i = 0; i < keys.length; i += SCHLUESSEL_JE_ABFRAGE) {
            const rows = await this.prisma.jsonEntry.findMany({ where: { key: { in: keys.slice(i, i + SCHLUESSEL_JE_ABFRAGE) } } });
            for (const r of rows) eintraege.push({ key: r.key, value: JSON.parse(r.value), updatedAt: Number(r.updatedAt) });
        }
        return eintraege;
    }

    /**
     * Gibt den eigenen Connection-Pool frei — der geordnete Shutdown in main.ts ruft das. Ein
     * geliehener Store-Client bleibt verbunden (den trennt store.disconnect()).
     */
    async disconnect(): Promise<void> {
        await this.lease.release();
    }
}
