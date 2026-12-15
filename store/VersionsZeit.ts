// VersionsZeit — die eine Reihenfolge der Versionen einer Lineage nach Zeit, fuer jede Kopfwahl ueber createdAt.
//
// Befund CI 15.12. (B1): auf Linux bekommen schnelle Speicherungen derselben Lineage (Editor entfernen, neu speichern,
// annehmen) dieselbe Millisekunde. Die Kopfwahl nahm bei Gleichstand "die erste Zeile" — in DB-Reihenfolge, also
// zufaellig. Eine ACL-Aenderung oder eine Bestaetigung landete so auf einer neuen Zeile, gelesen wurde aber eine alte.
// Zwei Riegel:
//   1. Schreiben (PrismaStore.save): eine NEUE Version einer Lineage bekommt einen Stempel echt nach allen anderen
//      (`naechsterStempel`) — die zuletzt gespeicherte Zeile ist immer die neueste.
//   2. Lesen: Gleichstand entscheidet die groessere id — dieselbe Regel wie die SQL-Fenster (`"createdAt" DESC, "id" DESC`)
//      und KennelKopfRegel. Alle Leser waehlen damit bei Altbestand-Gleichstand dieselbe Zeile.

/** createdAt in ms; fehlt er, 0. */
export function zeitMs(row: { createdAt?: unknown } | null | undefined): number {
    const c = row?.createdAt;
    if (!c) return 0;
    const ms = new Date(c as string).getTime();
    return Number.isFinite(ms) ? ms : 0;
}

/** Ist `a` neuer als `b`? Erst createdAt, bei Gleichstand die groessere id. */
export function istNeuer(a: { id?: unknown; createdAt?: unknown }, b: { id?: unknown; createdAt?: unknown }): boolean {
    const ta = zeitMs(a);
    const tb = zeitMs(b);
    if (ta !== tb) return ta > tb;
    return String(a.id ?? '') > String(b.id ?? '');
}

/** Sortierfunktion: neueste zuerst (createdAt, dann id). */
export function neuesteZuerst(a: { id?: unknown; createdAt?: unknown }, b: { id?: unknown; createdAt?: unknown }): number {
    if (istNeuer(a, b)) return -1;
    if (istNeuer(b, a)) return 1;
    return 0;
}

/**
 * Wie weit ein Stempel hoechstens zurueckliegen darf, um als "jetzt gespeichert" zu gelten. Aeltere Stempel kommen
 * bewusst so (Import, Seeds mit ihrer Geschichte) und bleiben, wie sie sind.
 */
export const FRISCH_MS = 60_000;

/**
 * Der Stempel einer neuen Version: liegt der gewollte Stempel (frisch) nicht echt nach der neuesten anderen Zeile der
 * Lineage, eine Millisekunde nach ihr. null = nichts zu aendern.
 */
export function naechsterStempel(gewollt: Date, neuesteAndere: Date | null, jetzt: number): Date | null {
    if (!neuesteAndere) return null;
    if (gewollt.getTime() < jetzt - FRISCH_MS) return null;
    if (gewollt.getTime() > neuesteAndere.getTime()) return null;
    return new Date(neuesteAndere.getTime() + 1);
}
