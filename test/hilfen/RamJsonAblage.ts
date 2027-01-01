// Eine IJsonAblage ganz ohne Datenbank: zeigt, was eine eigene Ablage koennen muss, und dient Tests. Nichts fuer den Betrieb —
// die Daten enden mit dem Prozess, und Sperren gelten nur in ihm.
import type { IJsonAblage, IJsonAblageTx, JsonEntrySnapshot } from '../../config/json/IJsonAblage';

type Eintrag = { json: string; updatedAt: number };

export class RamJsonAblage implements IJsonAblage {
    private stand = new Map<string, Eintrag>();
    /** Transaktionen und einzelne Schreibzugriffe laufen nacheinander; damit ist jede Sperre schon gehalten. */
    private reihe: Promise<unknown> = Promise.resolve();

    async get(key: string): Promise<unknown> {
        const eintrag = this.stand.get(key);
        return eintrag && JSON.parse(eintrag.json);
    }

    async getMany(keys: readonly string[]): Promise<Map<string, unknown>> {
        return RamJsonAblage.lies(this.stand, keys);
    }

    async set(key: string, value: unknown): Promise<void> {
        const eintrag = RamJsonAblage.eintrag(value);
        await this.nacheinander(async () => void this.stand.set(key, eintrag));
    }

    delete(key: string): Promise<boolean> {
        return this.nacheinander(async () => this.stand.delete(key));
    }

    async has(key: string): Promise<boolean> {
        return this.stand.has(key);
    }

    async list(prefix: string): Promise<string[]> {
        return [...this.stand.keys()].filter((k) => k.startsWith(prefix));
    }

    async listPrefix(prefix: string, limit: number): Promise<string[]> {
        if (!prefix) throw new Error('listPrefix: leeres Praefix');
        return (await this.list(prefix)).sort().slice(0, limit);
    }

    deletePrefix(prefix: string): Promise<number> {
        return this.nacheinander(async () => RamJsonAblage.loeschePraefix(this.stand, prefix));
    }

    async snapshot(keys: readonly string[]): Promise<JsonEntrySnapshot[]> {
        return keys.flatMap((key) => {
            const e = this.stand.get(key);
            return e ? [{ key, value: JSON.parse(e.json), updatedAt: e.updatedAt }] : [];
        });
    }

    transaktion<T>(lauf: (tx: IJsonAblageTx) => Promise<T>): Promise<T> {
        return this.nacheinander(async () => {
            const kopie = new Map(this.stand);
            const ergebnis = await lauf({
                sperre: async () => undefined,
                getMany: async (keys) => RamJsonAblage.lies(kopie, keys),
                set: async (key, value) => void kopie.set(key, RamJsonAblage.eintrag(value)),
                delete: async (key) => kopie.delete(key),
                deletePrefix: async (prefix) => RamJsonAblage.loeschePraefix(kopie, prefix),
            });
            this.stand = kopie;
            return ergebnis;
        });
    }

    async disconnect(): Promise<void> {
        await this.reihe;
    }

    private nacheinander<T>(lauf: () => Promise<T>): Promise<T> {
        const dran = this.reihe.then(lauf);
        this.reihe = dran.catch(() => undefined);
        return dran;
    }

    private static eintrag(value: unknown): Eintrag {
        return { json: JSON.stringify(value), updatedAt: Date.now() };
    }

    private static lies(stand: ReadonlyMap<string, Eintrag>, keys: readonly string[]): Map<string, unknown> {
        return new Map(keys.flatMap((k) => (stand.has(k) ? [[k, JSON.parse(stand.get(k)!.json)] as const] : [])));
    }

    private static loeschePraefix(stand: Map<string, Eintrag>, prefix: string): number {
        if (!prefix) throw new Error('deletePrefix: leeres Praefix');
        const keys = [...stand.keys()].filter((k) => k.startsWith(prefix));
        for (const k of keys) stand.delete(k);
        return keys.length;
    }
}
