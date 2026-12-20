// Die Faehigkeiten, die ein Kennel fuer die Shell (Plugin `shell`, dogs-shell) anmelden kann: Browser-Funktionen, die die Seite ueber
// die Shell anfragt, und die Menue-Faehigkeiten `bewertbar` (Bewertung und Favorit im Menue) und `anmeldung` (Anmelden/Konto im Menue,
// die Seite darf "angemeldet?" fragen und die Anmelde-Karte anstossen). `kennel_lauf` (Projekt-Dog, dogs-shell 0.3.0) ist ebenfalls keine
// Browser-Funktion: die Seite laesst die Shell einen der Ziel-Kennels laufen, die der Besitzer am Kennel nennt (`shellLaufZiele`, siehe
// ShellLaufZiele), mit der Sitzung des Besuchers ueber `POST /api/shell/lauf` (services/shell/ShellKennelLauf.ts). `standort_verfolgen`
// (dogs-shell 0.4.0) ist eine Browser-Funktion: die Seite zeichnet eine GPS-Spur auf (z. B. eine Fahrt), jeder Start mit einem Tipp.
//
// Der bauende Agent meldet sie je Kennel an (`shellFaehigkeiten`); die Shell gibt nur frei, was angemeldet ist. Leer = keine
// Shell (der Kennel kommt roh). Der Server kennt nur diese Namen; alles andere weist jeder Eingang (REST, MCP, Import) ab. Gespeichert wird
// ein JSON-Array in der Kennel-Spalte `shellFaehigkeiten` (additiv, wandert mit Versionen und Kopien). Neue Namen kommen ans Ende: die
// Reihenfolge geht in den Erlaubnis-Schluessel der Shell ein.

export const SHELL_FAEHIGKEITEN = [
    'microphone',
    'camera',
    'screen',
    'datei',
    'zwischenablage',
    'benachrichtigung',
    'wachhalten',
    'vollbild',
    'standort',
    'token:gemini',
    'bewertbar',
    'anmeldung',
    'kennel_lauf',
    'standort_verfolgen',
] as const;

export type ShellFaehigkeit = (typeof SHELL_FAEHIGKEITEN)[number];

export type ShellFaehigkeitenErgebnis = { ok: true; wert: ShellFaehigkeit[] } | { ok: false; error: string };

export class ShellFaehigkeiten {
    /** Prueft eine Eingabe: Array bekannter Namen (Doppelte fallen weg, Reihenfolge fest). Unbekanntes ist ein Fehler. */
    static pruefe(roh: unknown): ShellFaehigkeitenErgebnis {
        if (!Array.isArray(roh)) {
            return { ok: false, error: `shellFaehigkeiten must be an array of ${SHELL_FAEHIGKEITEN.join(', ')} (empty = no shell needed)` };
        }
        const unbekannt = roh.filter((x) => typeof x !== 'string' || !(SHELL_FAEHIGKEITEN as readonly string[]).includes(x));
        if (unbekannt.length > 0) {
            const zeigen = unbekannt.slice(0, 5).map((x) => JSON.stringify(typeof x === 'string' ? x.slice(0, 40) : typeof x));
            return { ok: false, error: `unknown shellFaehigkeiten ${zeigen.join(', ')}; allowed: ${SHELL_FAEHIGKEITEN.join(', ')}` };
        }
        return { ok: true, wert: SHELL_FAEHIGKEITEN.filter((f) => roh.includes(f)) };
    }

    /**
     * Faehigkeiten, die nur der Besitzer neu aufnimmt: `token:gemini` zahlt er (sein Besucher-Key), und mit `kennel_lauf` laesst die
     * Seite seine Ziel-Kennels mit der Sitzung des Besuchers laufen. Speichert ein Nicht-Besitzer eine Liste mit einer davon, die es
     * vorher nicht gab, ist das ein Fehler (Text), sonst null. Bleibt sie unveraendert oder faellt weg, darf jeder Editor speichern.
     * Gespeichert wird nichts Zusaetzliches: die Liste selbst ist die Entscheidung des Besitzers.
     */
    static neueBesitzerFaehigkeitDurchNichtBesitzer(
        neu: unknown,
        bisher: unknown,
        besitzer: string | null,
        selbst: string | null,
    ): string | null {
        if (besitzer && selbst === besitzer) return null;
        const vorher = ShellFaehigkeiten.vonKennel(bisher);
        const neuAufgenommen = (f: ShellFaehigkeit): boolean => Array.isArray(neu) && neu.includes(f) && !vorher.includes(f);
        if (neuAufgenommen('token:gemini')) {
            return "Only the owner may add token:gemini to shellFaehigkeiten (the token is paid from the owner's visitor key)";
        }
        if (neuAufgenommen('kennel_lauf')) {
            return 'Only the owner may add kennel_lauf to shellFaehigkeiten (the page runs the kennels in shellLaufZiele with the session of its visitor)';
        }
        return null;
    }

    /** Die gespeicherte Spalte (JSON-Text) als Liste; kaputt oder leer = keine. Filtert nochmals gegen die Namen. */
    static ausSpalte(spalte: unknown): ShellFaehigkeit[] {
        if (typeof spalte !== 'string' || spalte.length === 0) return [];
        try {
            const r = ShellFaehigkeiten.pruefe(JSON.parse(spalte));
            return r.ok ? r.wert : [];
        } catch {
            return [];
        }
    }

    /** Die Spalte zu einer Liste: leer = null. */
    static alsSpalte(liste: readonly string[] | null | undefined): string | null {
        return liste && liste.length > 0 ? JSON.stringify(liste) : null;
    }

    /** Fuer Antworten (get_kennel, Export): aus dem geparsten Kennel-Objekt, immer ein Array. */
    static vonKennel(kennel: unknown): ShellFaehigkeit[] {
        const wert = (kennel as { shellFaehigkeiten?: unknown } | null | undefined)?.shellFaehigkeiten;
        if (Array.isArray(wert)) {
            const r = ShellFaehigkeiten.pruefe(wert);
            return r.ok ? r.wert : [];
        }
        return ShellFaehigkeiten.ausSpalte(wert);
    }
}

/** Hoechstens so viele Ziel-Kennels nennt ein Shell-Kennel fuer `kennel_lauf` (dogs-shell: SHELL_LAUF_ZIELE_MAX). */
export const SHELL_LAUF_ZIELE_MAX = 10;
/** Die Form einer Kennel-ID, die die Shell als Ziel annimmt (dogs-shell: SHELL_KENNEL_ID_RX). */
export const SHELL_LAUF_ZIEL_RX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type ShellLaufZieleErgebnis = { ok: true; wert: string[] } | { ok: false; error: string };

/**
 * Die Ziel-Kennels eines Shell-Kennels fuer `kennel_lauf` (Spalte `shellLaufZiele`, JSON-Array von Lineage-IDs, additiv, wandert mit
 * Versionen). Nur der Besitzer setzt oder aendert die Liste, und nur mit eigenen Kennels (Pruefung und Aufloesung auf die Lineage im
 * KennelController, `pruefeShellLaufZiele`). Hier nur Form, Spalte und Vergleich.
 */
export class ShellLaufZiele {
    /** Die Form einer Eingabe: Array von Kennel-IDs (Doppelte fallen weg, Reihenfolge bleibt), hoechstens SHELL_LAUF_ZIELE_MAX. */
    static form(roh: unknown): ShellLaufZieleErgebnis {
        if (roh === null) return { ok: true, wert: [] };
        if (!Array.isArray(roh)) return { ok: false, error: 'shellLaufZiele must be an array of kennel ids (empty = none)' };
        const falsch = roh.filter((x) => typeof x !== 'string' || !SHELL_LAUF_ZIEL_RX.test(x));
        if (falsch.length > 0) {
            const zeigen = falsch.slice(0, 3).map((x) => JSON.stringify(typeof x === 'string' ? x.slice(0, 40) : typeof x));
            return { ok: false, error: `shellLaufZiele: not a kennel id: ${zeigen.join(', ')}` };
        }
        const wert = [...new Set(roh as string[])];
        if (wert.length > SHELL_LAUF_ZIELE_MAX) {
            return { ok: false, error: `shellLaufZiele: at most ${SHELL_LAUF_ZIELE_MAX} kennels` };
        }
        return { ok: true, wert };
    }

    /** Die gespeicherte Spalte (JSON-Text) als Liste; kaputt oder leer = keine. */
    static ausSpalte(spalte: unknown): string[] {
        if (typeof spalte !== 'string' || spalte.length === 0) return [];
        try {
            const r = ShellLaufZiele.form(JSON.parse(spalte));
            return r.ok ? r.wert : [];
        } catch {
            return [];
        }
    }

    /** Die Spalte zu einer Liste: leer = null. */
    static alsSpalte(liste: readonly string[] | null | undefined): string | null {
        return liste && liste.length > 0 ? JSON.stringify(liste) : null;
    }

    /** Aus dem geparsten Kennel-Objekt (Array) oder der Zeile (JSON-Text), immer ein Array. */
    static vonKennel(kennel: unknown): string[] {
        const wert = (kennel as { shellLaufZiele?: unknown } | null | undefined)?.shellLaufZiele;
        if (Array.isArray(wert)) {
            const r = ShellLaufZiele.form(wert);
            return r.ok ? r.wert : [];
        }
        return ShellLaufZiele.ausSpalte(wert);
    }

    /** Dieselben Ziele (Reihenfolge zaehlt nicht)? */
    static gleich(a: readonly string[], b: readonly string[]): boolean {
        const sa = [...new Set(a)].sort();
        const sb = [...new Set(b)].sort();
        return sa.length === sb.length && sa.every((x, i) => x === sb[i]);
    }
}
