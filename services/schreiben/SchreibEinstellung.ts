// Teil 7.9 — Schreiben im Kennel-Lauf: die Einstellung an einer Verbindung (Stufe und Tageslimit) und ihr Stand.
//
//   aus          (Standard) im Kennel-Lauf wird nur gelesen
//   nur_ich      eigene Laeufe schreiben ins eigene Drive, nur wenn alle Nicht-Base-Dogs des Kennels vom Nutzer sind
//   auch_andere  zusaetzlich: wer einen dafuer freigegebenen Kennel des Nutzers ausfuehrt (auch anonym), schreibt mit
//                seiner Verbindung in sein Drive — bis zum Tageslimit (Anzahl und MB, Mitternacht Europe/Berlin)
//
// Ein Wert, eine Regel: REST (PUT /api/verbindungen/google) und MCP (set_verbindung_schreiben) parsen hier.
import type { SchreibStufe } from '@martinschmieschek/slopdogs-core';
import { besucherTagVon } from '../KeyStoreService';
import { VerbindungsFehler } from '../verbindungen/GoogleOAuth';

export const SCHREIB_STUFEN: readonly SchreibStufe[] = ['aus', 'nur_ich', 'auch_andere'];

/** 1 MB im Tageslimit = 1 MiB (wie die 25-MB-Grenze je Datei). */
export const MB = 1024 * 1024;

/** Grenzen des Tageslimits fuer `auch_andere`; der Standard gilt ab Werk (Schema-Default). */
export const SCHREIB_LIMIT = {
    dateien: { min: 1, max: 1000, standard: 50 },
    mb: { min: 1, max: 1024, standard: 50 },
} as const;

/** Was ein Nutzer aendern will; fehlende Felder bleiben. */
export interface SchreibEingabe {
    stufe?: SchreibStufe;
    limitDateien?: number;
    limitMb?: number;
}

/** Der Stand an einer Verbindung — fuer UI, REST und list_keys. Nie ein Token. */
export interface SchreibStand {
    stufe: SchreibStufe;
    limitDateien: number;
    limitMb: number;
    /** Heute (Europe/Berlin) durch Besucher geschrieben (`auch_andere`); ein Zaehler von gestern zaehlt als 0. */
    heuteDateien: number;
    heuteBytes: number;
    /** Der Berliner Tag, fuer den `heute*` gilt (YYYY-MM-DD). */
    tag: string;
}

/** Die Spalten der Zeile, wie sie in der DB liegen (alte Zeilen: Defaults des Schemas). */
export interface SchreibSpalten {
    schreibStufe?: string | null;
    schreibLimitDateien?: number | null;
    schreibLimitMb?: number | null;
    schreibHeuteDateien?: number | null;
    schreibHeuteBytes?: number | null;
    schreibTag?: string | null;
}

export class SchreibEinstellung {
    /** Der Berliner Tag (YYYY-MM-DD), dieselbe Marke wie der Besucher-Zaehler der Schluessel (Teil 6). */
    static tagVon(now: Date): string {
        return besucherTagVon(now);
    }

    /** Eine unbekannte oder fehlende Stufe gilt als `aus` (fail-closed). */
    static stufeVon(raw: unknown): SchreibStufe {
        return SCHREIB_STUFEN.includes(raw as SchreibStufe) ? (raw as SchreibStufe) : 'aus';
    }

    static standVon(z: SchreibSpalten, now: Date): SchreibStand {
        const tag = SchreibEinstellung.tagVon(now);
        const heute = z.schreibTag === tag;
        return {
            stufe: SchreibEinstellung.stufeVon(z.schreibStufe),
            limitDateien: z.schreibLimitDateien ?? SCHREIB_LIMIT.dateien.standard,
            limitMb: z.schreibLimitMb ?? SCHREIB_LIMIT.mb.standard,
            heuteDateien: heute ? (z.schreibHeuteDateien ?? 0) : 0,
            heuteBytes: heute ? (z.schreibHeuteBytes ?? 0) : 0,
            tag,
        };
    }

    /**
     * Prueft die Eingabe einer Tuer (REST-Body oder MCP-Argumente). Felder: `schreibStufe`, `schreibLimitDateien`
     * (1..1000), `schreibLimitMb` (1..1024). Wirft `VerbindungsFehler('schreiben_ungueltig', …, 400)`.
     */
    static parse(raw: unknown): SchreibEingabe {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw SchreibEinstellung.ungueltig('Expected an object.');
        const r = raw as Record<string, unknown>;
        const eingabe: SchreibEingabe = {};
        if (r.schreibStufe !== undefined) {
            if (!SCHREIB_STUFEN.includes(r.schreibStufe as SchreibStufe)) {
                throw SchreibEinstellung.ungueltig(`schreibStufe must be one of ${SCHREIB_STUFEN.join(', ')}.`);
            }
            eingabe.stufe = r.schreibStufe as SchreibStufe;
        }
        if (r.schreibLimitDateien !== undefined) {
            eingabe.limitDateien = SchreibEinstellung.ganzzahl(r.schreibLimitDateien, 'schreibLimitDateien', SCHREIB_LIMIT.dateien);
        }
        if (r.schreibLimitMb !== undefined) {
            eingabe.limitMb = SchreibEinstellung.ganzzahl(r.schreibLimitMb, 'schreibLimitMb', SCHREIB_LIMIT.mb);
        }
        if (eingabe.stufe === undefined && eingabe.limitDateien === undefined && eingabe.limitMb === undefined) {
            throw SchreibEinstellung.ungueltig('Nothing to change: pass schreibStufe, schreibLimitDateien or schreibLimitMb.');
        }
        return eingabe;
    }

    /** Die Sicht nach aussen (REST, MCP): Stufe, Limit, heute verbraucht, mit der Folge der Stufe in Klartext. */
    static sicht(stand: SchreibStand): Record<string, unknown> {
        return {
            schreibStufe: stand.stufe,
            schreibLimitDateien: stand.limitDateien,
            schreibLimitMb: stand.limitMb,
            schreibHeuteDateien: stand.heuteDateien,
            schreibHeuteMb: Math.round((stand.heuteBytes / MB) * 100) / 100,
            schreibTag: stand.tag,
            schreibFolge: SchreibEinstellung.folge(stand),
        };
    }

    static folge(stand: Pick<SchreibStand, 'stufe' | 'limitDateien' | 'limitMb'>): string {
        switch (stand.stufe) {
            case 'nur_ich':
                return 'Your own runs may write into SlopDogs/<kennel> in your Drive — only in kennels whose non-base dogs are all yours. Others never write into your Drive.';
            case 'auch_andere':
                return (
                    `Also anyone running a kennel of yours that you allowed for visitors (even anonymous) writes into SlopDogs/<kennel> in your Drive, ` +
                    `up to ${stand.limitDateien} files and ${stand.limitMb} MB per day (midnight Europe/Berlin). What they write lands in your Drive and fills its storage.`
                );
            default:
                return 'Kennel runs only read from your Drive.';
        }
    }

    private static ganzzahl(raw: unknown, feld: string, grenzen: { min: number; max: number }): number {
        if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < grenzen.min || raw > grenzen.max) {
            throw SchreibEinstellung.ungueltig(`${feld} must be a whole number from ${grenzen.min} to ${grenzen.max}.`);
        }
        return raw;
    }

    private static ungueltig(text: string): VerbindungsFehler {
        return new VerbindungsFehler('schreiben_ungueltig', text, 400);
    }
}
