// Projekt-Dog (0.13.0): Typen und Konstanten des Dienstes.
//
// Teil 1 ist ein Spiegel von core 0.3.10 `src/projekte.ts` (Typen ProjektWeg, ProjektRolle, ProjektBindungsArt,
// ProjektFehler, ProjektEinstellung, Konstanten PROJEKT_OPS, PROJEKT_EREIGNIS_ARTEN, PROJEKT_EINSTELLUNG_STANDARD),
// Feld fuer Feld gleich. Der Server baut noch gegen eine aeltere core-Version; Void stellt auf Import um, sobald 0.3.10
// installiert ist. Teil 2 spiegelt die Datenformen aus `dogs-projekt` (`src/Projekt/typen.ts`, Teil 2): der Dienst baut
// sie, das Paket macht daraus Text. Teil 3 ist die Ordnung der Rollen, die alle Projekt-Klassen teilen.

// ---------------------------------------------------------------------------------------------------------------
//  Teil 1: Spiegel von core 0.3.10 src/projekte.ts
// ---------------------------------------------------------------------------------------------------------------

/** Auf welchem Weg ein Lauf angestossen wurde (vom Server je Eingang gesetzt, nie aus dem Body). */
export type ProjektWeg = 'mcp' | 'bearer' | 'sitzung' | 'anonym' | 'shell' | 'lauscher';

/** Rolle eines Nutzers im Projekt oder in einem Lauf. */
export type ProjektRolle = 'besitzer' | 'editor' | 'leser' | 'anonym';

/** Wie ein Kennel ans Projekt gebunden ist. */
export type ProjektBindungsArt = 'voll' | 'lesen' | 'eingang' | 'gemini' | 'lauscher';

/** Die festen Fehler eines Projekt-Aufrufs. */
export type ProjektFehler =
    | 'keine_rechte'
    | 'eingefroren'
    | 'konflikt'
    | 'ungueltig'
    | 'nicht_gefunden'
    | 'lauf_nicht_eigen'
    | 'kein_anfrage_body'
    | 'bindung_tot'
    | 'kein_projekt';

/** Alle `op`-Namen im Body eines Projekt-Laufs (ohne `op` = Ansicht). */
export const PROJEKT_OPS: readonly string[] = Object.freeze([
    'anlegen',
    'aendern',
    'vorlegen',
    'antworten',
    'verwerfen',
    'erledigen',
    'einwerfen',
    'eingang_uebernehmen',
    'freigeben',
    'pruefen',
    'uebernehmen',
    'fertig',
    'abnehmen',
    'zurueckweisen',
    'zuruecksetzen',
]);

/** Die festen Ereignis-Arten (auch fuer den Lauscher-Filter). */
export const PROJEKT_EREIGNIS_ARTEN: readonly string[] = Object.freeze([
    'angelegt',
    'geaendert',
    'beantwortet',
    'vorgelegt',
    'geprueft_bereit',
    'geprueft_fragen',
    'freigegeben',
    'uebernommen',
    'gebaut',
    'gescheitert',
    'rueckfall',
    'verworfen',
    'eingang',
    'erledigt',
    'abgenommen',
    'zurueckgewiesen',
    'einstellung',
    'bindung',
]);

/** Die Einstellung eines Projekts (nur der Besitzer aendert sie). */
export interface ProjektEinstellung {
    readonly einwerfen: 'anonym' | 'leser' | 'editor' | 'besitzer';
    readonly schreiben: 'leser' | 'editor' | 'besitzer';
    readonly freigeben: 'editor' | 'besitzer';
    readonly freigebenGemini: boolean;
    readonly worker: 'leser' | 'editor' | 'besitzer';
    readonly abnahme: 'editor' | 'besitzer';
    readonly binden: 'editor' | 'besitzer';
    readonly besucher: boolean;
    readonly lauscherSchreiben: boolean;
}

/** Die Standard-Einstellung eines neuen Projekts. */
export const PROJEKT_EINSTELLUNG_STANDARD: ProjektEinstellung = Object.freeze({
    einwerfen: 'leser',
    schreiben: 'editor',
    freigeben: 'besitzer',
    freigebenGemini: false,
    worker: 'besitzer',
    abnahme: 'besitzer',
    binden: 'editor',
    besucher: false,
    lauscherSchreiben: false,
});

// ---------------------------------------------------------------------------------------------------------------
//  Teil 2: Spiegel der Datenformen aus dogs-projekt src/Projekt/typen.ts (Teil 2)
// ---------------------------------------------------------------------------------------------------------------

/** Eine Schreiboperation (ein Wert aus PROJEKT_OPS). */
export type ProjektOp =
    | 'anlegen'
    | 'aendern'
    | 'vorlegen'
    | 'antworten'
    | 'verwerfen'
    | 'erledigen'
    | 'einwerfen'
    | 'eingang_uebernehmen'
    | 'freigeben'
    | 'pruefen'
    | 'uebernehmen'
    | 'fertig'
    | 'abnehmen'
    | 'zurueckweisen'
    | 'zuruecksetzen';

export type ProjektKnotenArt = 'bereich' | 'aufgabe' | 'frage' | 'entscheidung' | 'eingang';
/** Auf wen ein Knoten wartet; '' = auf niemanden. */
export type ProjektWartetAuf = 'mensch' | 'worker' | '';
/** Herkunft eines Knotens oder Ereignisses — setzt nur der Server, aus dem Weg (nie aus dem Body). */
export type ProjektVonArt = 'agent' | 'gemini' | 'eingang' | 'lauscher' | 'nutzer';

/** Zaehler je Zweig, aus der schlanken Sicht gerechnet (nichts gespeichert). Nur im `ueberblick`. */
export interface ProjektZaehler {
    readonly wartetMensch: number;
    readonly wartetWorker: number;
    readonly offen: number;
    readonly inArbeit: number;
    readonly erledigt: number;
}

export interface ProjektPfadStueck {
    readonly nr: number;
    readonly titel: string;
}

/** Eine Zeile einer Liste: `zaehler` nur im Ueberblick, `pfad` nur in `wartet` und `detail`. */
export interface ProjektZeile {
    readonly nr: number;
    readonly art: ProjektKnotenArt;
    readonly status: string;
    readonly wartetAuf: ProjektWartetAuf;
    readonly titel: string;
    readonly ver: number;
    readonly zaehler?: ProjektZaehler;
    readonly pfad?: readonly ProjektPfadStueck[];
}

/** Ein Ereignis fuer das Paket — ohne `von` (Nutzer-ID) und ohne Langtext. */
export interface ProjektEreignisDaten {
    readonly nr: number;
    readonly knoten: number;
    readonly art: string;
    readonly vonArt: string;
    readonly am: number;
    readonly statusNach: string | null;
    readonly kurz: string;
}

export interface ProjektListeDaten {
    readonly ansicht: 'ueberblick' | 'wartet' | 'knoten';
    readonly titel: string;
    readonly auf?: 'mensch' | 'worker';
    readonly knoten: number | null;
    readonly zeilen: readonly ProjektZeile[];
    readonly weitere: number;
}

export interface ProjektDetailDaten {
    readonly ansicht: 'detail';
    readonly knoten: ProjektZeile & {
        readonly kurz: string;
        readonly freigabeVer: number | null;
        readonly geprueftVer: number | null;
        readonly nimmtVon: string | null;
    };
    readonly text: string;
    readonly textAb: number;
    readonly textGesamt: number;
    readonly fortsetzung: number | null;
    readonly ereignisse: readonly ProjektEreignisDaten[];
    readonly fragen: readonly ProjektZeile[];
}

export interface ProjektVerlaufDaten {
    readonly ansicht: 'verlauf';
    readonly knoten: number | null;
    readonly ereignisse: readonly ProjektEreignisDaten[];
    readonly fortsetzung: number | null;
}

export interface ProjektSchreibDaten {
    readonly ansicht: 'schreiben';
    readonly op: string;
    readonly knoten: number;
    readonly ver: number;
    readonly status: string;
    readonly wartetAuf: ProjektWartetAuf;
    readonly ereignis: number;
    readonly angelegt?: readonly number[];
}

export type ProjektDaten = ProjektListeDaten | ProjektDetailDaten | ProjektVerlaufDaten | ProjektSchreibDaten;

/** `aktuell` bei `konflikt`: nur diese drei Felder, nie die ganze Zeile (die traegt Nutzer-IDs). */
export interface ProjektKonfliktAktuell {
    readonly knoten: number;
    readonly ver: number;
    readonly status: string;
}

/** Ergebnis eines Dienst-Schritts: Daten oder ein Fehler mit Grund (und bei `konflikt` dem Stand des Knotens). */
export type ProjektErgebnis<T> =
    | { readonly ok: true; readonly daten: T }
    | { readonly ok: false; readonly fehler: ProjektFehler; readonly grund?: string; readonly aktuell?: ProjektKonfliktAktuell };

// ---------------------------------------------------------------------------------------------------------------
//  Teil 3: Ordnung der Rollen
// ---------------------------------------------------------------------------------------------------------------

/** Eine Rolle oder keine. */
export type ProjektRolleOderKeine = ProjektRolle | 'keine';

/** Die Ordnung keine < anonym < leser < editor < besitzer — eine Stelle fuer alle Vergleiche. */
export class ProjektRang {
    private static readonly RANG: Readonly<Record<ProjektRolleOderKeine, number>> = {
        keine: 0,
        anonym: 1,
        leser: 2,
        editor: 3,
        besitzer: 4,
    };

    /** Hat `rolle` mindestens den Rang von `mindestens`? */
    static mindestens(rolle: ProjektRolleOderKeine, mindestens: ProjektRolleOderKeine): boolean {
        return ProjektRang.RANG[rolle] >= ProjektRang.RANG[mindestens];
    }

    static min(a: ProjektRolleOderKeine, b: ProjektRolleOderKeine): ProjektRolleOderKeine {
        return ProjektRang.RANG[a] <= ProjektRang.RANG[b] ? a : b;
    }

    static max(a: ProjektRolleOderKeine, b: ProjektRolleOderKeine): ProjektRolleOderKeine {
        return ProjektRang.RANG[a] >= ProjektRang.RANG[b] ? a : b;
    }
}
