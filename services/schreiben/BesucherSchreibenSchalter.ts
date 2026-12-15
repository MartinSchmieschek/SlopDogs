// Teil 7.9 — der Schalter „Besucher duerfen schreiben“ am Kennel (REST PUT `besucherSchreiben`, MCP update_kennel).
//
// Anders als die Bestaetigung der Besucher-Schluessel (Teil 6, H1) setzt ihn kein Anlegen und kein Speichern von selbst:
// Schreiben in das Drive des Besitzers ist eine bewusste Einzelfreigabe je Kennel. Nur der Besitzer schaltet; `true`
// setzt `besucherSchreibenVon` auf ihn, `false` nimmt sie zurueck. Eine Uebertragung leert sie (KennelController).

/** `wert` undefined = unveraendert lassen; sonst der neue Wert der Spalte `besucherSchreibenVon`. */
export type SchalterErgebnis = { ok: true; wert?: string | null } | { ok: false; status: 400 | 403; fehler: string; text: string };

export class BesucherSchreibenSchalter {
    static readonly FEHLER_FORM = 'invalid_besucher_schreiben';
    static readonly FEHLER_NUR_BESITZER = 'owner_only';

    /**
     * @param schalter der Wert aus der Anfrage (undefined = nicht angefasst)
     * @param besitzer ownerId des Kennels (null = ohne Besitzer: niemand kann freigeben)
     * @param selbst der angemeldete Aufrufer (null = keiner; der Super-User ohne Nutzer schaltet nie fuer jemanden)
     */
    static auswerten(schalter: unknown, besitzer: string | null, selbst: string | null): SchalterErgebnis {
        if (schalter === undefined) return { ok: true };
        if (typeof schalter !== 'boolean') {
            return {
                ok: false,
                status: 400,
                fehler: BesucherSchreibenSchalter.FEHLER_FORM,
                text: 'besucherSchreiben takes true (allow visitors to write into your Drive) or false (stop).',
            };
        }
        if (!besitzer || selbst !== besitzer) {
            return {
                ok: false,
                status: 403,
                fehler: BesucherSchreibenSchalter.FEHLER_NUR_BESITZER,
                text: 'Only the owner may allow or stop visitors writing into their Drive for this kennel.',
            };
        }
        return { ok: true, wert: schalter ? besitzer : null };
    }
}
