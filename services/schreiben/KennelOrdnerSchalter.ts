// Teil 5 — der Schalter „Editoren duerfen den Kennel-Ordner lesen“ am Kennel (REST PUT `kennelOrdnerLesen`, MCP update_kennel).
//
// Wie der Schreib-Schalter (BesucherSchreibenSchalter) eine bewusste Einzelfreigabe des Besitzers: Weil jedes Speichern
// durch einen Editor die Besitz-Bestaetigung leert, haengt die Freigabe nicht an ihr, sondern an `kennelOrdnerVon`.
// `true` setzt die Spalte auf den Besitzer, `false` nimmt sie zurueck; ein Editor-Speichern behaelt sie, eine
// Uebertragung leert sie (KennelController).

import type { SchalterErgebnis } from './BesucherSchreibenSchalter';

export class KennelOrdnerSchalter {
    static readonly FEHLER_FORM = 'invalid_kennel_ordner_lesen';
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
                fehler: KennelOrdnerSchalter.FEHLER_FORM,
                text: 'kennelOrdnerLesen takes true (editors may read the kennel folder in your Drive) or false (stop).',
            };
        }
        if (!besitzer || selbst !== besitzer) {
            return {
                ok: false,
                status: 403,
                fehler: KennelOrdnerSchalter.FEHLER_NUR_BESITZER,
                text: 'Only the owner may allow or stop editors reading the kennel folder in their Drive.',
            };
        }
        return { ok: true, wert: schalter ? besitzer : null };
    }
}
