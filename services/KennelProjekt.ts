// KennelProjekt — das Feld `projekt` am Kennel: ein Name, unter dem Kennels zusammengehoeren (Konvention, kein Server-Begriff).
// Slug aus Kleinbuchstaben, Ziffern und Bindestrich, hoechstens 60 Zeichen, vorn kein Bindestrich; Eingaben werden getrimmt und
// kleingeschrieben. Leer oder null heisst kein Projekt. Jeder, der einen Kennel aendern darf, darf ihn einem Projekt zuordnen —
// auch Fremde ihre eigenen Kennels demselben Namen: der Filter zeigt nur, was der Fragende ohnehin sehen darf.

export type KennelProjektErgebnis = { ok: true; wert: string | null } | { ok: false; error: string };

/** Fuer Agenten (MCP-Beschreibungen) und die Doku: was `projekt` ist. */
export const KENNEL_PROJEKT_HELP =
    'Project name this kennel belongs to (a convention: anybody may tag their own kennels with the same name; the list filter ' +
    'only shows what the caller may see anyway). Lowercase slug: a-z, 0-9 and "-", 1-60 characters, not starting with "-"; ' +
    'input is trimmed and lowercased. Empty string or null = no project.';

export class KennelProjekt {
    static readonly MUSTER = /^[a-z0-9][a-z0-9-]{0,59}$/;
    private static readonly REGEL = 'Use a lowercase slug: a-z, 0-9 and "-", 1-60 characters, not starting with "-" (empty = no project).';

    /** Prueft eine Eingabe zum Speichern: null/'' = kein Projekt, sonst ein gueltiger Slug — alles andere ist ein Fehler. */
    static pruefe(roh: unknown): KennelProjektErgebnis {
        if (roh === null) return { ok: true, wert: null };
        if (typeof roh !== 'string') return { ok: false, error: `projekt must be a string or null. ${KennelProjekt.REGEL}` };
        const wert = roh.trim().toLowerCase();
        if (wert === '') return { ok: true, wert: null };
        if (!KennelProjekt.MUSTER.test(wert)) {
            return { ok: false, error: `invalid projekt ${JSON.stringify(roh.slice(0, 80))}. ${KennelProjekt.REGEL}` };
        }
        return { ok: true, wert };
    }

    /**
     * Der Filter `projekt=` der Liste: nie ein Fehler (eine kaputte URL antwortet nicht 500). Getrimmt und kleingeschrieben;
     * leer = kein Filter. Ein ungueltiger Wert bleibt Filter und trifft nichts — gespeichert sind nur gueltige.
     */
    static filterVon(roh: unknown): string | null {
        const erster = Array.isArray(roh) ? roh[0] : roh;
        if (typeof erster !== 'string') return null;
        const wert = erster.trim().toLowerCase();
        return wert === '' ? null : wert.slice(0, 200);
    }

    /** Der gespeicherte Wert eines Kennel-Objekts (Zeile oder Entitaet); alles andere als ein Slug ist kein Projekt. */
    static vonKennel(kennel: unknown): string | null {
        const wert = (kennel as { projekt?: unknown } | null | undefined)?.projekt;
        return typeof wert === 'string' && KennelProjekt.MUSTER.test(wert) ? wert : null;
    }
}
