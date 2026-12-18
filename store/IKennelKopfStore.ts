// Der Vertrag der Tabelle KennelKopf (Kennel-Liste per Datenbank): Lesen der Liste mit Rechten, Filtern, Sortierung,
// LIMIT/OFFSET und COUNT in SQL, die schlanken Zeilen einer Seite und der Abgleich mit dem Bestand.
// Gepflegt wird die Tabelle beim Schreiben im Store selbst (PrismaStore save/delete/setFrozen, Flush, Bewertung).
import type { UsageFilter } from '../api/routes/ListQuery';
import type { KennelAusgabeArt } from '../services/KennelAusgabe';

/** Wer liest: Super-User (alles), ein Nutzer (eigene, geteilte, Community, oeffentlich ausfuehrbare) oder anonym. */
export interface KennelKopfLeser {
    superUser: boolean;
    /** Die User-id des Aufrufers — null fuer anonym und fuer den Super-User ohne Identitaet. */
    userId: string | null;
}

export type KennelKopfSortierung =
    | 'name'
    | 'createdAt'
    | 'updatedAt'
    | 'calls'
    | 'calls30d'
    | 'rating'
    | 'failures30d'
    /** Kennels tragen kein proven/reuse — alle Werte 0, es entscheidet nur die id. */
    | 'konstant';

/** Eine Abfrage der Liste — die Uebersetzung von ListQuery und Aufrufer (services/KennelListe.ts). */
export interface KennelKopfAbfrage {
    leser: KennelKopfLeser;
    /** mine=1: nur Kennels, deren ownerId die userId des Lesers ist. */
    nurEigene: boolean;
    /** favorites=1: nur Favoriten des Lesers (Tabelle KennelFavorite). */
    nurFavoriten: boolean;
    /** Kleingeschriebener Teilstring (ListQuery.search) oder leer. */
    suche: string;
    minStars: number | null;
    minCalls: number | null;
    /** proven/minReliability gesetzt: Kennels erfuellen das nie — die Seite ist leer. */
    nichts: boolean;
    usage: UsageFilter | null;
    /** ausgabe=: nur Kennels, deren zuletzt beobachtete Ausgabe diese Art ist. */
    ausgabe: KennelAusgabeArt | null;
    /** projekt=: nur Kennels dieses Projekts (KennelKopf.projekt, services/KennelProjekt.ts). */
    projekt: string | null;
    sortierung: KennelKopfSortierung;
    richtung: 'asc' | 'desc';
    /** usage=top ohne sort: meiste Aufrufe zuerst (gesamt, dann 30 Tage), Gleichstand nach id aufsteigend. */
    nachAufrufen: boolean;
    /** null = alle (ohne limit; offset gilt dann nicht, wie bisher). */
    limit: number | null;
    offset: number;
    /** total mitzaehlen (nur mit limit gebraucht). */
    mitTotal: boolean;
    /** Erster Tag des 30-Tage-Fensters ('YYYY-MM-DD', UTC). */
    sinceDay: string;
    /** Globaler Sterne-Mittelwert fuer den Bayes-Score (KennelStatsService.ratingMean). */
    ratingMean: number;
}

/** Die schlanken Spalten einer Kopfversion (Dog-Zeile) — was Liste, Kacheln, MCP und UI lesen. */
export interface KennelListenZeile {
    id: string;
    type: string;
    lineageId: string | null;
    parentId: string | null;
    displayName: string | null;
    name: string | null;
    description: string | null;
    dogIds: string | null;
    defaultQuery: string | null;
    emoji: string | null;
    visibility: string | null;
    ownerId: string | null;
    editors: string | null;
    viewers: string | null;
    runners: string | null;
    frozen: boolean;
    resultCacheTtlSec: number | null;
    resultCacheInfinite: boolean;
    projekt: string | null;
    createdAt: Date | null;
    updatedAt: Date | null;
}

/** Eine Zeile der Liste in Reihenfolge — die Inhalte kommen aus der Kopfversion (findKennelListRows). */
export interface KennelKopfTreffer {
    lineageId: string;
    versionId: string;
    kennelForm: boolean;
    /** Zuletzt beobachtete Art der Lead-Ausgabe (KennelAusgabe), null = noch kein Lauf. Fehlt, wo die Abfrage sie nicht liest. */
    ausgabe?: KennelAusgabeArt | null;
}

export interface KennelKopfSeite {
    rows: KennelKopfTreffer[];
    /** Anzahl nach allen Filtern und Rechten — null ohne mitTotal. */
    total: number | null;
}

/** Ein Name je Lineage — fuer Import-Vorschlaege und die Pruefung auf Gross-/Kleinschreibung. */
export interface KennelKopfName {
    lineageId: string;
    versionId: string;
    name: string | null;
}

export interface KennelKopfAbgleichBericht {
    lineages: number;
    kopfNeu: number;
    kopfKorrigiert: number;
    kopfEntfernt: number;
    zahlenKorrigiert: number;
    /** Stapel, die auch beim zweiten Versuch scheiterten — ihre Koepfe bleiben bis zum naechsten Abgleich, wie sie sind. */
    stapelGescheitert: number;
    durationMs: number;
}

export interface IKennelKopfStore {
    /** Die Liste: Rechte, Filter, Sortierung, Seite und Anzahl in SQL. */
    queryKennelHeads(abfrage: KennelKopfAbfrage): Promise<KennelKopfSeite>;

    /**
     * Landing (anonym): `calls30d` = ranked30d > 0 nach ranked30d, dann ranked; `rating` = bewertet nach Score, dann
     * Anzahl. Bis `limit` Zeilen plus alle, die mit der letzten gleichauf liegen (die Feinordnung nach Namen macht JS).
     */
    findKennelLandingHeads(art: 'calls30d' | 'rating', sinceDay: string, ratingMean: number, limit: number): Promise<KennelKopfTreffer[]>;

    /** Die Kopf-Zeilen dieser Lineages (ohne lineageIds: alle), in keiner festen Reihenfolge. */
    findKennelHeads(lineageIds?: string[]): Promise<KennelKopfTreffer[]>;

    /** Lineage, Kopfversion und Name aller Kennels — schmal, ohne Dog-Zeilen. */
    findKennelHeadNames(): Promise<KennelKopfName[]>;

    /**
     * Die schlanken Spalten der Kopfversionen (Dog-Zeilen per PK) — ohne task, nodes, edges, defaultBody und Konfig.
     * Form: wie findRowsByIds, die schweren Felder fehlen.
     */
    findKennelListRows(versionIds: string[]): Promise<KennelListenZeile[]>;

    /**
     * Abgleich mit dem Bestand (Start, Backfill): fehlende Koepfe anlegen, abweichende neu setzen, verwaiste entfernen,
     * Zahlen nachziehen. Idempotent, in Stapeln, nur Kopf-Metadaten im Speicher.
     */
    syncKennelHeads(options?: { batchSize?: number; log?: (line: string) => void }): Promise<KennelKopfAbgleichBericht>;

    /**
     * Setzt die Art der Lead-Ausgabe einer Lineage samt Zeitpunkt — nur, wenn sie von der gespeicherten abweicht (ein
     * UPDATE mit Bedingung, nie ein Anlegen). true = geschrieben. Eine Lineage ohne Kopfzeile bleibt ohne.
     */
    setzeKennelAusgabe(lineageId: string, ausgabe: KennelAusgabeArt, seit: Date): Promise<boolean>;
}
