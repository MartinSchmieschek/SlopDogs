// Vorwarnung vor dem Ablauf der Google-Verbindung.
//
// Die Google-App im Testmodus laesst den Refresh-Token 7 Tage nach dem Verbinden verfallen; Google nennt dazu kein
// Datum. Wir rechnen es aus: verbundenSeit (createdAt der Zeile, beim Neu-Verbinden zurueckgesetzt) + gueltigTage.
// Reine Logik: keine Uhr, keine DB; die Env wird nur in der statischen Fabrik gelesen.

/** Die Sicht fuer Account-Seite, REST und MCP — nie ein Geheimnis. */
export interface VerbindungsAblaufSicht {
    verbundenSeit: string;
    /** null = kein Ablauf bekannt (gueltigTage 0, Modus „In Produktion“). */
    laeuftVoraussichtlichAb: string | null;
    /** Ab 24 h vor dem Ablauf (auch wenn er schon vorbei ist). */
    hinweisFaellig: boolean;
}

export class VerbindungsAblauf {
    /** Testmodus der Google-App. */
    static readonly STANDARD_TAGE = 7;
    /** So lange vor dem voraussichtlichen Ablauf wird gewarnt. */
    static readonly HINWEIS_VORLAUF_MS = 24 * 60 * 60 * 1000;
    private static readonly TAG_MS = 24 * 60 * 60 * 1000;
    /** Obergrenze, damit Date nicht ueberlaeuft; alles darueber gilt als ungueltig. */
    private static readonly MAX_TAGE = 36_500;

    constructor(readonly gueltigTage: number) {}

    /** Liest GOOGLE_VERBINDUNG_GUELTIG_TAGE: ganze Zahl >= 0; leer oder ungueltig = 7. */
    static ausEnv(env: NodeJS.ProcessEnv = process.env): VerbindungsAblauf {
        const roh = (env.GOOGLE_VERBINDUNG_GUELTIG_TAGE ?? '').trim();
        const tage = /^\d+$/.test(roh) ? Number(roh) : NaN;
        const gueltig = Number.isSafeInteger(tage) && tage >= 0 && tage <= VerbindungsAblauf.MAX_TAGE;
        return new VerbindungsAblauf(gueltig ? tage : VerbindungsAblauf.STANDARD_TAGE);
    }

    fuer(verbundenSeit: Date | string, nowMs: number): VerbindungsAblaufSicht {
        const seit = new Date(verbundenSeit);
        if (this.gueltigTage <= 0) {
            return { verbundenSeit: seit.toISOString(), laeuftVoraussichtlichAb: null, hinweisFaellig: false };
        }
        const ablaufMs = seit.getTime() + this.gueltigTage * VerbindungsAblauf.TAG_MS;
        return {
            verbundenSeit: seit.toISOString(),
            laeuftVoraussichtlichAb: new Date(ablaufMs).toISOString(),
            hinweisFaellig: nowMs >= ablaufMs - VerbindungsAblauf.HINWEIS_VORLAUF_MS,
        };
    }
}
