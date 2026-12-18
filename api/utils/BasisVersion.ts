// BasisVersion — optimistisches Sperren beim Speichern (save_node, update_kennel, PUT /api/:subpath/:id, POST /save).
//
// Wer `basisVersion` mitgibt, nennt die Versions-GUID, auf der er aufsetzt. Ist sie nicht mehr der Kopf der Lineage, wird nichts
// gespeichert: die Antwort ist der Konflikt `version_conflict` samt der aktuellen Versions-GUID. Ohne Parameter bleibt alles wie
// bisher (der letzte Schreiber gewinnt, ein Speichern ueber eine alte GUID oeffnet einen Zweig).
//
// Atomar ist das nur im Prozess: jede neue Version einer Lineage wird unter einem Schloss je Lineage geschrieben (auch ohne
// basisVersion), und wer basisVersion mitgibt, liest den Kopf unter diesem Schloss neu und vergleicht, bevor er schreibt. Zwei
// parallele Schreiber mit derselben basisVersion: genau einer gewinnt. Laufen mehrere Instanzen auf derselben Datenbank, haelt
// das Schloss dort nicht — zwischen Lesen und Schreiben kann die andere Instanz eine Version anlegen. Dafuer braeuchte es einen
// bedingten Schreibzugriff in der Datenbank (Kennels: Vergleich mit KennelKopf.versionId unter der Beratungssperre der Lineage in
// derselben Transaktion; Dogs haben keine Kopftabelle). heal, rename, freeze und delete laufen nicht durch das Schloss: sie
// legen keine neue Version an (delete einer Versions-GUID kann den Kopf aendern — das sieht erst der naechste Schreiber).
import type { IControllerResponse } from '../AbstractController';

export type BasisVersionEingabe = { ok: true; wert: string | undefined } | { ok: false; antwort: IControllerResponse };

export type SchreibAusgang = { geschrieben: true } | { geschrieben: false; aktuell: string | null };

export class BasisVersion {
    /** Code des Konflikts — REST antwortet 409 mit `aktuelleVersion`. */
    static readonly KONFLIKT = 'version_conflict';
    /** Code einer unbrauchbaren Angabe (kein String) — REST antwortet 400. */
    static readonly UNGUELTIG = 'invalid_basis_version';

    /** Das eine Schloss je Lineage im Prozess — fuer Kennels und Dogs (eine gemeinsame Tabelle, verschiedene Lineages). */
    private static readonly ketten = new Map<string, Promise<void>>();

    /** Liest den Parameter: fehlt er, wird nicht geprueft; sonst eine nicht leere Versions-GUID. */
    static lies(roh: unknown): BasisVersionEingabe {
        if (roh === undefined) return { ok: true, wert: undefined };
        if (typeof roh === 'string' && roh.trim() !== '') return { ok: true, wert: roh.trim() };
        return {
            ok: false,
            antwort: {
                ok: false,
                code: BasisVersion.UNGUELTIG,
                error: 'basisVersion must be the version GUID you based your change on (a non-empty string)',
            },
        };
    }

    /** Die Antwort auf einen veralteten Stand: nichts gespeichert, hier ist der aktuelle Kopf. */
    static konflikt(basis: string, aktuell: string | null): IControllerResponse {
        return {
            ok: false,
            code: BasisVersion.KONFLIKT,
            aktuelleVersion: aktuell,
            error:
                `version_conflict: basisVersion ${basis} is no longer the current version` +
                (aktuell ? ` (current: ${aktuell})` : ' (the lineage has no version)') +
                '; nothing was saved. Read the current version, merge your change and save again with it as basisVersion.',
        };
    }

    /**
     * Schreibt unter dem Schloss der Lineage. Mit `basis`: erst den Kopf neu lesen (`kopf`) und nur schreiben, wenn er `basis`
     * ist. Ohne `basis` wird nur nacheinander geschrieben — damit sich kein Schreiber zwischen Pruefung und Schreiben schiebt.
     */
    static async schreibe(
        lineage: string,
        basis: string | undefined,
        kopf: () => Promise<string | null>,
        schreiben: () => Promise<void>,
    ): Promise<SchreibAusgang> {
        return BasisVersion.exklusiv(lineage, async () => {
            if (basis !== undefined) {
                const aktuell = await kopf();
                if (aktuell !== basis) return { geschrieben: false, aktuell };
            }
            await schreiben();
            return { geschrieben: true };
        });
    }

    private static async exklusiv<T>(lineage: string, arbeit: () => Promise<T>): Promise<T> {
        const vorher = BasisVersion.ketten.get(lineage) ?? Promise.resolve();
        const lauf = vorher.then(arbeit);
        const ende = lauf.then(
            () => undefined,
            () => undefined,
        );
        BasisVersion.ketten.set(lineage, ende);
        try {
            return await lauf;
        } finally {
            if (BasisVersion.ketten.get(lineage) === ende) BasisVersion.ketten.delete(lineage);
        }
    }
}
