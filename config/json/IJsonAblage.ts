// Die eine Schnittstelle fuer die JSON-Ablage: Schluessel (Text) → JSON-Wert. Darin liegen der `jsonStore` des Dog-Codes und
// der Speicher der Plugins. Die App-Config waehlt die Ablage (`jsonAblage`) und gibt einzelnen Plugins eine eigene (`pluginAblage`,
// so den Projekten); mitgeliefert: Prisma-Tabellen (PrismaJsonAblage.ts); wer etwas anderes anbinden will, schreibt eine eigene Klasse und verweist mit
// SLOPDOGS_CONFIG auf seine Config. Nur Ablage: Praefixe, Rechte und Groessen pruefen die Aufrufer.
//
// Ob eine eigene Klasse den Vertrag haelt, zeigt test/hilfen/jsonAblageVertrag.ts.

/** Ein Eintrag mit dem Zeitpunkt der letzten Aenderung (ms seit Epoche). */
export interface JsonEntrySnapshot {
    key: string;
    value: unknown;
    updatedAt: number;
}

/** Die Ablage waehrend einer Transaktion; gilt nur, solange `lauf` laeuft. Liest auch, was sie selbst schon geschrieben hat. */
export interface IJsonAblageTx {
    /**
     * Haelt diese Sperre bis zum Ende der Transaktion; wer dieselbe will, wartet — auch aus einem anderen Serverprozess, wenn
     * mehrere dieselben Daten benutzen (beim Deploy laufen kurz zwei). Danach sieht `getMany` alles, was der vorige Halter
     * geschrieben hat. Darf unter `key` einen Eintrag hinterlassen. Ohne echte Sperre bekommen zwei Worker dieselbe Aufgabe.
     */
    sperre(key: string): Promise<void>;
    getMany(keys: readonly string[]): Promise<Map<string, unknown>>;
    set(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<boolean>;
    deletePrefix(prefix: string): Promise<number>;
}

/** Praefixe und Schluessel gelten exakt, auch in der Gross- und Kleinschreibung. Werte kommen als eigene Kopie zurueck. */
export interface IJsonAblage {
    /** Der Wert oder undefined. */
    get(key: string): Promise<unknown>;
    /** Viele auf einmal; was es nicht gibt, fehlt in der Antwort. */
    getMany(keys: readonly string[]): Promise<Map<string, unknown>>;
    /** Anlegen oder ersetzen. */
    set(key: string, value: unknown): Promise<void>;
    /** Ob es den Schluessel gab: von zwei gleichzeitigen Aufrufen bekommt genau einer true (Einmal-Codes). */
    delete(key: string): Promise<boolean>;
    has(key: string): Promise<boolean>;
    /** Alle Schluessel, die so anfangen ('' = alle). */
    list(prefix: string): Promise<string[]>;
    /** Wie `list`, sortiert und hoechstens `limit`; die Reihenfolge bestimmt die Ablage, sie ist aber immer dieselbe. Ein leeres Praefix ist ein Fehler. */
    listPrefix(prefix: string, limit: number): Promise<string[]>;
    /** Loescht alle Schluessel, die so anfangen; liefert die Anzahl. Ein leeres Praefix ist ein Fehler. */
    deletePrefix(prefix: string): Promise<number>;
    /** Genau diese Eintraege; was es nicht gibt, fehlt. */
    snapshot(keys: readonly string[]): Promise<JsonEntrySnapshot[]>;
    /** Alles oder nichts: wirft `lauf`, ist nichts geschrieben und der Fehler kommt beim Aufrufer an. */
    transaktion<T>(lauf: (tx: IJsonAblageTx) => Promise<T>): Promise<T>;
    /** Eigene Verbindungen freigeben (geordnetes Ende des Servers). Idempotent. */
    disconnect(): Promise<void>;
}
