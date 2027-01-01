// IJsonAblage auf einer Prisma-Tabelle mit key, value und updatedAt (Modell wie `JsonEntry`). Welche Tabelle, sagt `tabelle`: so
// bekommt ein Plugin per App-Config (`pluginAblage`) eine eigene. Der Client bleibt beim Aufrufer, `disconnect` trennt nichts.
import type { IJsonAblage, IJsonAblageTx, JsonEntrySnapshot } from './IJsonAblage';

type Zeile = { key: string; value: string; updatedAt: bigint };
type Wo = { key?: string | { in: string[] } | { startsWith: string } };

/** Ein Prisma-Modell mit diesen drei Feldern (z. B. `client.jsonEntry`). */
export interface JsonModell {
    readonly fields: Readonly<Record<keyof Zeile, unknown>>;
}

/** Was die Ablage davon braucht. Die erzeugten Prisma-Typen sind je Modell eigene Generics, deshalb der Cast in `zeilenVon`. */
interface JsonTabelle {
    findUnique(args: { where: { key: string } }): Promise<Zeile | null>;
    findMany(args: { where: Wo; orderBy?: { key: 'asc' }; skip?: number; take?: number }): Promise<Zeile[]>;
    findMany(args: {
        where: Wo;
        select: { key: true };
        orderBy?: { key: 'asc' };
        skip?: number;
        take?: number;
    }): Promise<Pick<Zeile, 'key'>[]>;
    upsert(args: { where: { key: string }; create: Zeile; update: Omit<Zeile, 'key'> }): Promise<unknown>;
    deleteMany(args: { where: Wo }): Promise<{ count: number }>;
}

/** Ein Prisma-Client; `Tx` ist, was er einer Transaktion gibt. */
type Client<Tx> = Tx & {
    $transaction<T>(lauf: (tx: Tx) => Promise<T>, optionen: { maxWait: number; timeout: number }): Promise<T>;
};

/** So viele Schluessel je Abfrage: SQLite kennt eine Obergrenze fuer Parameter. */
const SCHLUESSEL_JE_ABFRAGE = 500;
/** Wartezeit auf eine Verbindung und Laufzeit einer Transaktion: viele Aenderungen stehen an derselben Sperre an. */
const TX_OPTIONEN = { maxWait: 15_000, timeout: 30_000 };

/** Die Zugriffe, die es in und ausserhalb einer Transaktion gibt. */
class Zugriff implements IJsonAblageTx {
    constructor(protected readonly zeilen: JsonTabelle) {}

    /**
     * Eine Zeile wird geschrieben: Postgres sperrt sie, SQLite nimmt damit die Schreibsperre der Datei. Muss der erste Zugriff der
     * Transaktion sein (SQLite kann Lesen nicht zu Schreiben aufwerten).
     */
    async sperre(key: string): Promise<void> {
        await this.set(key, null);
    }

    async getMany(keys: readonly string[]): Promise<Map<string, unknown>> {
        const werte = new Map<string, unknown>();
        for (const teil of Zugriff.teile(keys)) {
            for (const row of await this.zeilen.findMany({ where: { key: { in: teil } } })) werte.set(row.key, JSON.parse(row.value));
        }
        return werte;
    }

    async set(key: string, value: unknown): Promise<void> {
        const inhalt = { value: JSON.stringify(value), updatedAt: BigInt(Date.now()) };
        await this.zeilen.upsert({ where: { key }, create: { key, ...inhalt }, update: inhalt });
    }

    async delete(key: string): Promise<boolean> {
        return (await this.zeilen.deleteMany({ where: { key } })).count > 0;
    }

    async deletePrefix(prefix: string): Promise<number> {
        if (!prefix) throw new Error('deletePrefix: leeres Praefix');
        // Exakt (SQLite: LIKE ohne Gross-/Kleinschreibung) — erst die passenden Schluessel, dann genau die loeschen.
        let count = 0;
        for (const teil of Zugriff.teile(await this.keysMit(prefix))) {
            count += (await this.zeilen.deleteMany({ where: { key: { in: teil } } })).count;
        }
        return count;
    }

    /** Alle Schluessel, die so anfangen: in der Datenbank gefiltert, ohne die Werte zu laden. */
    async keysMit(prefix: string): Promise<string[]> {
        const where: Wo = prefix ? { key: { startsWith: prefix } } : {};
        const rows = await this.zeilen.findMany({ where, select: { key: true } });
        return rows.map((r) => r.key).filter((k) => k.startsWith(prefix));
    }

    static *teile(keys: readonly string[]): Generator<string[]> {
        for (let i = 0; i < keys.length; i += SCHLUESSEL_JE_ABFRAGE) yield keys.slice(i, i + SCHLUESSEL_JE_ABFRAGE);
    }
}

export class PrismaJsonAblage<Tx> implements IJsonAblage {
    private readonly direkt: Zugriff;
    private readonly zeilen: JsonTabelle;
    /** Nur SQLite: das Ende der Schreiber, die schon anstehen. */
    private reihe: Promise<unknown> | null;

    /**
     * @param url die Adresse der Datenbank. Bei SQLite (`file:`) schreibt immer nur einer, die anderen warten hier: in der Datenbank
     *   blockiert jeder Wartende einen Thread der Engine, und auf Rechnern mit wenigen Kernen bliebe keiner fuer den, der die
     *   Sperre haelt. Postgres wartet selbst.
     */
    constructor(
        private readonly client: Client<Tx>,
        private readonly tabelle: (db: Tx) => JsonModell,
        url: string,
    ) {
        this.reihe = url.startsWith('file:') ? Promise.resolve() : null;
        this.zeilen = PrismaJsonAblage.zeilenVon(tabelle(client));
        this.direkt = new Zugriff(this.zeilen);
    }

    async get(key: string): Promise<unknown> {
        const row = await this.zeilen.findUnique({ where: { key } });
        return row ? JSON.parse(row.value) : undefined;
    }

    getMany(keys: readonly string[]): Promise<Map<string, unknown>> {
        return this.direkt.getMany(keys);
    }

    set(key: string, value: unknown): Promise<void> {
        return this.schreibend(() => this.direkt.set(key, value));
    }

    delete(key: string): Promise<boolean> {
        return this.schreibend(() => this.direkt.delete(key));
    }

    async has(key: string): Promise<boolean> {
        return (await this.zeilen.findUnique({ where: { key } })) !== null;
    }

    list(prefix: string): Promise<string[]> {
        return this.direkt.keysMit(prefix);
    }

    async listPrefix(prefix: string, limit: number): Promise<string[]> {
        if (!prefix) throw new Error('listPrefix: leeres Praefix');
        const grenze = Math.max(0, Math.floor(limit));
        const keys: string[] = [];
        // SQLite vergleicht LIKE fuer ASCII ohne Gross-/Kleinschreibung: exakt nachfiltern und weiterlesen, bis es reicht.
        for (let skip = 0; keys.length < grenze; skip += grenze) {
            const rows = await this.zeilen.findMany({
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

    deletePrefix(prefix: string): Promise<number> {
        return this.schreibend(() => this.direkt.deletePrefix(prefix));
    }

    async snapshot(keys: readonly string[]): Promise<JsonEntrySnapshot[]> {
        const eintraege: JsonEntrySnapshot[] = [];
        for (const teil of Zugriff.teile(keys)) {
            for (const r of await this.zeilen.findMany({ where: { key: { in: teil } } })) {
                eintraege.push({ key: r.key, value: JSON.parse(r.value), updatedAt: Number(r.updatedAt) });
            }
        }
        return eintraege;
    }

    /** Was zusammengehoert, schuetzt `lauf` mit `tx.sperre` (zuerst, und ueberall in derselben Reihenfolge). */
    transaktion<T>(lauf: (tx: IJsonAblageTx) => Promise<T>): Promise<T> {
        return this.schreibend(() =>
            this.client.$transaction((tx) => lauf(new Zugriff(PrismaJsonAblage.zeilenVon(this.tabelle(tx)))), TX_OPTIONEN),
        );
    }

    async disconnect(): Promise<void> {}

    private schreibend<T>(lauf: () => Promise<T>): Promise<T> {
        if (!this.reihe) return lauf();
        const dran = this.reihe.then(lauf);
        this.reihe = dran.catch(() => undefined);
        return dran;
    }

    private static zeilenVon(modell: JsonModell): JsonTabelle {
        return modell as unknown as JsonTabelle;
    }
}
