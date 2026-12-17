// Die Faehigkeiten, die ein Kennel fuer die Shell (Plugin `shell`, dogs-shell) anmelden kann: Browser-Funktionen, die die Seite ueber
// die Shell anfragt, und die Menue-Faehigkeiten `bewertbar` (Bewertung und Favorit im Menue) und `anmeldung` (Anmelden/Konto im Menue,
// die Seite darf "angemeldet?" fragen und die Anmelde-Karte anstossen).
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
     * `token:gemini` zahlt der Besitzer (sein Besucher-Key). Darum darf es nur der Besitzer neu aufnehmen: speichert ein Editor eine
     * Liste, die es noch nicht gab, ist das ein Fehler (Text), sonst null. Bleibt es unveraendert oder faellt weg, darf jeder Editor
     * speichern. Gespeichert wird nichts Zusaetzliches: die Liste selbst ist die Entscheidung des Besitzers.
     */
    static neuesGeminiDurchNichtBesitzer(neu: unknown, bisher: unknown, besitzer: string | null, selbst: string | null): string | null {
        if (besitzer && selbst === besitzer) return null;
        const wollen = Array.isArray(neu) && neu.includes('token:gemini');
        if (!wollen || ShellFaehigkeiten.vonKennel(bisher).includes('token:gemini')) return null;
        return "Only the owner may add token:gemini to shellFaehigkeiten (the token is paid from the owner's visitor key)";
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
