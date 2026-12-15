// Datei-Ausgabe eines Kennels (Teil 7): liefert das Lead-Ergebnis `DateiErgebnis` (core 0.3.7) unter /k/<id> aus — statt
// JSON, HTML oder Markdown.
//
//   - Typ ueber DateiTypRegel (Positivliste): inline nur Raster-Bilder, Audio, Video und Text (als text/plain), alles andere
//     als Download `application/octet-stream`. HTML und SVG nie inline, nie der Typ des Dogs ungeprueft. `nosniff`,
//     `Content-Disposition` mit sauberem Namen und die CSP der Regel (`sandbox`, Downloads mit `default-src 'none'`) —
//     SecurityHeaders ersetzt sie dank `markDateiAusgabe` nicht durch die Kennel-Sandbox.
//   - CORS: `Access-Control-Allow-Origin: *` ohne Credentials, die Laengen- und Bereichs-Kopfzeilen lesbar,
//     `Cross-Origin-Resource-Policy: cross-origin` (taugt fuer <img src> auf fremden Seiten, auch `/k/datei?datei=`).
//   - Cache-Control `public, max-age=60, no-transform` nur, wenn der Aufrufer es erlaubt (B3: anonymer Lauf,
//     unpersoenliches Ergebnis, Kennel fuer Anonyme ausfuehrbar — KennelRunHandler.dateiOeffentlich); sonst
//     `private, no-store` (ein geteilter Cache gaebe sonst eine persoenliche Datei weiter).
//   - Bytes: Content-Length, ETag (vom Dog, sonst ein starker Hash der Bytes), Range/206/416, If-None-Match/304, If-Range.
//   - Strom: 200 ganz, keine Bereiche (`Accept-Ranges: none`), Abbruch beim Abbruch des Lesers.
//   - Quelle: `lade(range|null, signal)`; 206 nur mit gueltigem Content-Range, ignoriert sie den Bereich (200), geht die ganze
//     Datei. ETag nur aus ihrer Antwort, gehasht wie etagAussen (keine Drive-ID in Kopfzeilen), sonst keiner. Mit
//     `kopfAusQuelle` (B2) kommen Typ und Name erst mit ihrer Antwort: Typ aus `Content-Type` (bereinigeMimeType, dann
//     DateiTypRegel — HTML/SVG nie inline), Name aus `Content-Disposition` (dateinameAusDisposition, sonst die Vorgabe des
//     Dogs). HEAD, 304 und 416 lesen den Rumpf der Quelle nicht: er wird verworfen und ihr Abruf abgebrochen.
//   - Obergrenze DATEI_MAX_BYTES (25 MB) fuer jede Art, oder die kleinere des Besitzers (`maxBytes`, Teil 8): bekannte
//     Laenge darueber 413, Strom und Quelle zaehlen mit und brechen ab.
//   - Tagesgrenzen des Besitzers (Teil 8, `abruf`): erst wenn feststeht, dass ein Rumpf hinausgeht (GET 200/206, nach
//     allen anderen Absagen), wird der Abruf angemeldet — voll: 429 `tageslimit_besitzer`. Gezaehlt wird jedes Byte, das
//     in die Antwort geschrieben wird, ohne zu puffern; der Zaehler schliesst genau einmal (Ende, Abbruch, Frist, Fehler).
//   - Hat der Lauf Schluessel benutzt, wird jede Datei auf deren Werte geprueft (wie scrubText fuer Text): Bytes vor dem
//     Senden (Treffer = 502), Strom und Quelle fortlaufend mit zurueckgehaltenem Ueberlapp (Treffer = Abbruch, bevor ein
//     Byte des Werts hinausgeht). Mit `geheimnisse` als Byte-Suche (Buffer.indexOf, keine Kopie der Datei), sonst ueber
//     `geheim` in festen Bloecken mit Ueberlapp — nie die ganze Datei als Text.
//   - Grenzen (M3, nach der Lauf-Zulassung — der Lauf-Platz ist beim Ausliefern schon frei): je Quelle hoechstens
//     `jeQuelle` Auslieferungen gleichzeitig, jede Art (darueber 429 + Retry-After); Bytes, die im Prozess gerade
//     ausgeliefert werden, hoechstens `bytesImProzess` (darueber 503 + Retry-After); Bytes gehen in Stuecken mit Drain
//     hinaus und brechen nach `leerlaufMs` ohne Fortschritt ab (wie Strom und Quelle); jede Auslieferung endet spaetestens
//     nach `gesamtMs`.
//   - Speicher (OOM 14.12.): nichts wird ganz gepuffert. Bytes liegen schon im Speicher (der Dog hat sie erzeugt) und
//     gehen als Ansicht ohne Kopie hinaus; Strom und Quelle fliessen mit Gegendruck durch die Pipeline, gehalten werden
//     nur der Ueberlapp der Geheimnis-Pruefung und Pruef-Fenster fester Groesse.
import type { Request, Response } from 'express';
import { Readable, Transform, type TransformCallback } from 'stream';
import { pipeline } from 'stream/promises';
import { createHash } from 'crypto';
import {
    DATEI_MAX_BYTES,
    bereinigeMimeType,
    dateinameAusDisposition,
    istDateiAusgabeFehler,
    type DateiErgebnis,
    type DateiQuelle,
} from '@martinschmieschek/slopdogs-core';
import { DateiTypRegel } from '../dateien/DateiTypRegel';
import { zaehltAlsAbruf, type AbrufAnmelden, type AbrufZaehler } from '../dateien/DateiGrenzen';
import { SecurityHeaders } from '../../server-app/SecurityHeaders';

/** Ein aufgeloester Byte-Bereich, inklusiv. */
export interface Bereich {
    start: number;
    ende: number;
}

/** Was die Auslieferung fuer eine Antwort braucht. */
export interface DateiAuslieferungAuftrag {
    req: Request;
    res: Response;
    /** HEAD: Kopfzeilen wie GET, kein Rumpf. */
    head: boolean;
    datei: DateiErgebnis;
    /** Darf ein geteilter Cache die Antwort halten (60 s)? Nein bei persoenlichen Laeufen und nicht-oeffentlichen Kennels. */
    oeffentlich: boolean;
    /**
     * Traegt ein Text einen Schluesselwert dieses Laufs? null = der Lauf hat keine benutzt. Rueckfall fuer den Inhalt, wenn
     * `geheimnisse` fehlt (dann in festen Bloecken geprueft); Name und Typ prueft er immer mit.
     */
    geheim: ((text: string) => boolean) | null;
    /**
     * Die Schluesselwerte dieses Laufs als Byte-Muster, in jeder gesuchten Form (DateiAuslieferung.geheimnisBytes baut sie
     * aus den Text-Formen: UTF-8, fuer Formen mit Zeichen bis U+00FF auch latin1). Gesetzt und nicht leer: der Inhalt wird
     * per Byte-Suche geprueft, ohne Text-Kopie; der Ueberlapp ist das laengste Muster - 1. Leer oder fehlend: `geheim`.
     * Einmal je Auslieferung gerufen.
     */
    geheimnisse?: () => readonly Uint8Array[];
    /** Wer abruft (RunSource: `user:<id>` bzw. Client-IP) — fuer die Grenze gleichzeitiger Auslieferungen je Quelle. */
    quelle: string;
    /**
     * Tagesgrenzen des Besitzers (Teil 8): genau dann gerufen, wenn ein Rumpf hinausgeht (GET 200/206) — nach allen
     * anderen Entscheidungen, vor Status und erstem Byte; nie bei HEAD, 304, 416 oder Fehlern. null = Grenze erreicht (429
     * `tageslimit_besitzer`). Der Zaehler bekommt jedes geschriebene Byte und wird genau einmal geschlossen.
     */
    abruf?: AbrufAnmelden;
    /** Die groesste Datei, die der Besitzer zulaesst (Teil 8), hoechstens DATEI_MAX_BYTES; fehlt sie, gilt DATEI_MAX_BYTES. */
    maxBytes?: number;
}

/** Die Grenzen der Auslieferung (M3). */
export interface DateiAuslieferungGrenzen {
    /** Gleichzeitige Auslieferungen je Quelle, jede Art (Bytes, Strom, Quelle). */
    jeQuelle: number;
    /** Bytes (Art `bytes`), die der Prozess gleichzeitig ausliefert — sie liegen bis zum Ende der Antwort im Speicher. */
    bytesImProzess: number;
    /** Ohne Fortschritt beim Leser (oder bei der Quelle) so lange: Abbruch. */
    leerlaufMs: number;
    /** Harte Gesamtfrist je Auslieferung: danach wird die Antwort abgebrochen, egal wie weit sie ist. */
    gesamtMs: number;
}

/** Ein Abbruch vor dem ersten Byte, mit Status und Code fuer die JSON-Antwort. */
class DateiAbbruch extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
    ) {
        super(code);
        this.name = 'DateiAbbruch';
    }
}

/** Eine Ansicht auf die Bytes, ohne Kopie. */
function alsBuffer(bytes: Uint8Array): Buffer {
    return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Sucht die Schluesselwerte eines Laufs in Bytes — nie die ganze Datei als Text. `ueberlapp`: so viele Bytes haelt ein
 * Strom zurueck, damit ein Wert ueber eine Stueckgrenze im naechsten Fenster auffaellt, bevor ein Byte von ihm hinausgeht.
 */
abstract class GeheimnisSuche {
    abstract readonly ueberlapp: number;

    /** Traegt der Inhalt (beliebig gross) einen Wert? Ohne Kopie des Ganzen. */
    abstract traegt(bytes: Buffer): boolean;

    /** Traegt ein kurzer Text (Name, Typ) einen Wert? */
    abstract traegtText(text: string): boolean;

    /** Die Suche des Auftrags: Byte-Muster, sonst der Text-Rueckfall, sonst keine (der Lauf hat keine Schluessel benutzt). */
    static aus(a: DateiAuslieferungAuftrag): GeheimnisSuche | null {
        const muster = (a.geheimnisse?.() ?? []).filter((m) => m instanceof Uint8Array && m.byteLength > 0);
        if (muster.length > 0) return new ByteSuche(muster.map(alsBuffer), a.geheim);
        return a.geheim ? new TextSuche(a.geheim) : null;
    }
}

/** Byte-Suche: Buffer.indexOf je Muster ueber den Inhalt — keine Kopie, kein Text. */
class ByteSuche extends GeheimnisSuche {
    readonly ueberlapp: number;

    constructor(
        private readonly muster: readonly Buffer[],
        private readonly geheim: ((text: string) => boolean) | null,
    ) {
        super();
        this.ueberlapp = Math.max(...muster.map((m) => m.byteLength)) - 1;
    }

    traegt(bytes: Buffer): boolean {
        return this.muster.some((m) => bytes.indexOf(m) !== -1);
    }

    traegtText(text: string): boolean {
        return (this.geheim?.(text) ?? false) || this.traegt(Buffer.from(text, 'utf8'));
    }
}

/**
 * Text-Rueckfall ueber `geheim`: Fenster fester Groesse (PRUEF_BLOCK_BYTES + TEXT_UEBERLAPP), je als latin1 (jedes Byte
 * ein Zeichen, ASCII-Formen) und als UTF-8 (rohe Werte) gelesen. Benachbarte Fenster ueberlappen um TEXT_UEBERLAPP: ein
 * Wert bis TEXT_UEBERLAPP + 1 Bytes liegt ganz in einem von ihnen.
 */
class TextSuche extends GeheimnisSuche {
    readonly ueberlapp = DateiAuslieferung.TEXT_UEBERLAPP;

    constructor(private readonly geheim: (text: string) => boolean) {
        super();
    }

    traegt(bytes: Buffer): boolean {
        const block = DateiAuslieferung.PRUEF_BLOCK_BYTES;
        for (let start = 0; ; start += block) {
            const ende = start + block + this.ueberlapp;
            const fenster = bytes.subarray(start, ende);
            if (this.geheim(fenster.toString('latin1')) || this.geheim(fenster.toString('utf8'))) return true;
            if (ende >= bytes.byteLength) return false;
        }
    }

    traegtText(text: string): boolean {
        return this.geheim(text);
    }
}

/**
 * Zaehlt die Bytes eines Stroms (Obergrenze) und prueft sie, wenn der Lauf Schluessel benutzt hat, auf deren Werte —
 * jedes Stueck in Fenstern fester Groesse (PRUEF_BLOCK_BYTES), die Naht zum Vorgaenger eigens. Mit Pruefung haelt er die
 * letzten `ueberlapp` Bytes zurueck (eine kleine Kopie), bis das naechste Stueck (oder das Ende) da ist: ein Wert ueber
 * eine Stueckgrenze faellt so auf, bevor ein Byte von ihm gesendet ist. Was hinausgeht, sind Ansichten auf die Stuecke
 * der Quelle, keine Kopien.
 */
class DateiWaechter extends Transform {
    private static readonly LEER = Buffer.alloc(0);
    private gesehen = 0;
    private rest: Buffer = DateiWaechter.LEER;
    grund: 'zu_gross' | 'geheimnis' | null = null;

    constructor(
        private readonly max: number,
        private readonly suche: GeheimnisSuche | null,
    ) {
        super();
    }

    override _transform(chunk: unknown, _encoding: BufferEncoding, callback: TransformCallback): void {
        const teil = alsBuffer(chunk as Uint8Array);
        this.gesehen += teil.byteLength;
        if (this.gesehen > this.max) {
            this.grund = 'zu_gross';
            callback(new Error('zu_gross'));
            return;
        }
        const suche = this.suche;
        if (!suche) {
            callback(null, teil);
            return;
        }
        const block = DateiAuslieferung.PRUEF_BLOCK_BYTES;
        for (let pos = 0; pos < teil.byteLength; pos += block) {
            const stueck = teil.subarray(pos, pos + block);
            if (this.naht(suche, stueck) || suche.traegt(stueck)) {
                this.grund = 'geheimnis';
                callback(new Error('geheimnis'));
                return;
            }
            this.gibFrei(suche.ueberlapp, stueck);
        }
        callback();
    }

    override _flush(callback: TransformCallback): void {
        callback(null, this.rest.byteLength > 0 ? this.rest : undefined);
    }

    /** Ein Wert ueber die Grenze zwischen Rest und Stueck: Rest plus die ersten `ueberlapp` Bytes des Stuecks (klein). */
    private naht(suche: GeheimnisSuche, stueck: Buffer): boolean {
        if (this.rest.byteLength === 0 || suche.ueberlapp === 0) return false;
        return suche.traegt(Buffer.concat([this.rest, stueck.subarray(0, suche.ueberlapp)]));
    }

    /** Gibt Rest + Stueck bis auf die letzten `ueberlapp` Bytes weiter; die behaelt er als Kopie (nie das ganze Stueck). */
    private gibFrei(ueberlapp: number, stueck: Buffer): void {
        const rest = this.rest;
        const frei = Math.max(0, rest.byteLength + stueck.byteLength - ueberlapp);
        const ausRest = Math.min(frei, rest.byteLength);
        if (ausRest > 0) this.push(rest.subarray(0, ausRest));
        if (frei > ausRest) this.push(stueck.subarray(0, frei - ausRest));
        this.rest =
            stueck.byteLength >= ueberlapp
                ? Buffer.from(stueck.subarray(stueck.byteLength - ueberlapp))
                : Buffer.concat([rest.subarray(Math.max(ausRest, rest.byteLength - (ueberlapp - stueck.byteLength))), stueck]);
    }
}

/** Das Ende einer Auslieferung (M3): gibt Platz und Bytes genau einmal frei, kennt einen Abbruch durch die Gesamtfrist. */
class AuslieferungsEnde {
    private zu = false;
    private abbruch = false;
    private readonly danach: Array<() => void> = [];

    constructor(freigabe: () => void) {
        this.danach.push(freigabe);
    }

    get abgebrochen(): boolean {
        return this.abbruch || this.zu;
    }

    /** Laeuft beim Ende (sofort, wenn es schon vorbei ist). */
    beiEnde(f: () => void): void {
        if (this.zu) f();
        else this.danach.push(f);
    }

    abbrechen(): void {
        this.abbruch = true;
    }

    schliesse(): void {
        if (this.zu) return;
        this.zu = true;
        for (const f of this.danach.splice(0)) {
            try {
                f();
            } catch {
                // Freigaben werfen nicht; sicher ist sicher.
            }
        }
    }
}

/** Was eine laufende Auslieferung mit sich traegt. */
interface Lieferung {
    a: DateiAuslieferungAuftrag;
    ende: AuslieferungsEnde;
    /** null = der Lauf hat keine Schluessel benutzt. */
    suche: GeheimnisSuche | null;
    /** Die Obergrenze dieser Auslieferung: DATEI_MAX_BYTES oder die kleinere des Besitzers. */
    max: number;
    /** Der Zaehler des Abrufs (Teil 8), sobald `abruf` ihn gegeben hat; schliesst genau einmal. */
    zaehler: AbrufZaehler | null;
}

/** Wie die Antwort einer Quelle hinausgeht — entschieden, bevor der Abruf angemeldet und der Status gesetzt wird. */
interface QuellenPlan {
    status: 200 | 206;
    contentRange: string | null;
    /** Content-Length der Quelle (null = unbekannt, die Antwort geht chunked). */
    laenge: number | null;
    /** Was ausgeliefert wird, soweit bekannt (Content-Length, sonst die Laenge des Bereichs) — fuer den Abruf. */
    erwartet: number | null;
    beginntBeiNull: boolean;
}

export class DateiAuslieferung {
    static readonly CACHE_CONTROL_OEFFENTLICH = 'public, max-age=60, no-transform';
    static readonly CACHE_CONTROL_PRIVAT = 'private, no-store';
    /** Was fremder Browser-Code lesen darf: die Datei-Kopfzeilen und die der Kennel-Antworten (CorsHeaders.EXPOSED). */
    static readonly EXPOSE = 'Content-Length, Content-Range, Accept-Ranges, ETag, Content-Disposition, Retry-After, X-SlopDogs-Cache, Age';
    /** Gleichzeitige Stroeme (Strom und Quelle) im Prozess. */
    static readonly MAX_STREAMS = 64;
    /** Kommt ein Leser so lange nicht voran (oder die Quelle nicht), wird die Antwort abgebrochen. */
    static readonly LEERLAUF_MS = 60_000;
    /**
     * Die Grenzen (M3). 8 je Quelle — getrennt von der Sperre je Quelle der Datei-Laeufe (SourceRunGate.DATEI_MAX_INFLIGHT,
     * 2): der Lauf-Platz ist beim Ausliefern schon frei, hier zaehlen die laufenden Downloads; ein Browser oeffnet je Host 6
     * Verbindungen, ein Player dazu HEAD/Range. 32 MiB Bytes im Prozess (Teil 8, nach dem OOM vom 14.12.; vorher 64 MB):
     * die Bytes liegen schon im Speicher, wenn sie hier ankommen (der Dog hat sie erzeugt, die Lauf-Zulassung begrenzt
     * das) — die Grenze verhindert, dass langsame Downloads sie bis zur Gesamtfrist festhalten; wer nicht hineinpasst,
     * bekommt sofort 503 und seine Bytes werden mit dem Lauf frei. 32 MiB fassen eine volle Base-Datei (25 MB) neben
     * kleinen oder vier volle Sandbox-Dateien (8 MiB); muss >= DATEI_MAX_BYTES bleiben, sonst ginge eine volle Base-Datei
     * nie hinaus. 10 Minuten gesamt — 25 MB brauchen dafuer gut 40 KB/s; wer langsamer liest, laedt mit Range weiter
     * (Bytes und Quelle).
     */
    static readonly GRENZEN: Readonly<DateiAuslieferungGrenzen> = Object.freeze({
        jeQuelle: 8,
        bytesImProzess: 32 * 1024 * 1024,
        leerlaufMs: DateiAuslieferung.LEERLAUF_MS,
        gesamtMs: 10 * 60_000,
    });
    /** Bytes je write beim Ausliefern von Bytes — kleine Stuecke, damit Drain und Leerlauf greifen. */
    static readonly STUECK_BYTES = 64 * 1024;
    /** Fenstergroesse der Geheimnis-Pruefung (Bytes und Strom): so viel wird hoechstens auf einmal geprueft bzw. dekodiert. */
    static readonly PRUEF_BLOCK_BYTES = 64 * 1024;
    /**
     * Ueberlapp des Text-Rueckfalls (`geheim` ohne `geheimnisse`): laenger als jede Form eines Schluesselwerts (roh, URL,
     * JSON-escaped mit \uXXXX = 6 Zeichen je Zeichen, Base64). Die Byte-Suche braucht nur das laengste Muster - 1.
     */
    static readonly TEXT_UEBERLAPP = 16 * 1024;
    private static grenzen: DateiAuslieferungGrenzen = { ...DateiAuslieferung.GRENZEN };
    private static streams = 0;
    /** Laufende Auslieferungen je Quelle (nur Quellen mit mindestens einer). */
    private static readonly jeQuelle = new Map<string, number>();
    /** Bytes (Art `bytes`), die gerade ausgeliefert werden. */
    private static bytesInAuslieferung = 0;

    private static readonly FEHLER_TEXT: Readonly<Record<number, string>> = {
        400: 'The request for this file is invalid.',
        404: 'File not found.',
        413: 'The file is too large.',
        416: 'Range not satisfiable.',
        429: 'Too many downloads from your client at once. Retry shortly.',
        502: 'The file could not be delivered.',
        503: 'The file is not reachable right now. Retry shortly.',
    };
    /** Texte je Code, wo der Status allein mehrdeutig ist (429: zu viele gleichzeitig vs. Tagesgrenze des Besitzers). */
    private static readonly FEHLER_TEXT_JE_CODE: Readonly<Record<string, string>> = {
        tageslimit_besitzer: "Daily download limit set by the file's owner reached. Try again tomorrow (Europe/Berlin).",
    };

    /** Gerade laufende Stroeme (Tests). */
    static get laufendeStroeme(): number {
        return DateiAuslieferung.streams;
    }

    /** Laufende Auslieferungen einer Quelle (Tests). */
    static laufendeVon(quelle: string): number {
        return DateiAuslieferung.jeQuelle.get(quelle) ?? 0;
    }

    /** Bytes, die gerade ausgeliefert werden (Tests). */
    static get bytesInArbeit(): number {
        return DateiAuslieferung.bytesInAuslieferung;
    }

    /** Nur fuer Tests: Grenzen ueberschreiben; ohne Argument zurueck auf GRENZEN. */
    static setzeGrenzen(teil?: Partial<DateiAuslieferungGrenzen>): void {
        DateiAuslieferung.grenzen = { ...DateiAuslieferung.GRENZEN, ...(teil ?? {}) };
    }

    /** Liefert die Datei aus; verwirft sie danach immer (ein nicht gelesener Strom wird abgebrochen, eine Quelle gibt frei). */
    static async liefere(a: DateiAuslieferungAuftrag): Promise<void> {
        const { res, datei } = a;
        // Die Belegung je Quelle und die Gesamtfrist enden mit der Antwort ('finish' oder 'close'), nicht mit liefere():
        // Bytes sind nach dem letzten write noch unterwegs.
        const ende = DateiAuslieferung.belege(a);
        let l: Lieferung | null = null;
        try {
            if (!ende) throw new DateiAbbruch(429, 'zu_viele_downloads');
            l = { a, ende, suche: GeheimnisSuche.aus(a), max: DateiAuslieferung.obergrenze(a.maxBytes), zaehler: null };
            DateiAuslieferung.grundKoepfe(a);
            DateiAuslieferung.typKoepfe(l, datei.mimeType, datei.name);
            const bytes = datei.bytes;
            if (bytes) {
                await DateiAuslieferung.liefereBytes(l, bytes);
                return;
            }
            const strom = datei.strom;
            if (strom) {
                await DateiAuslieferung.liefereStrom(l, strom);
                return;
            }
            const quelle = datei.quelle;
            if (quelle) {
                await DateiAuslieferung.liefereQuelle(l, quelle);
                return;
            }
            throw new DateiAbbruch(502, 'keine_datei');
        } catch (err) {
            // Der Leser ist weg oder es ist schon gesendet: kein Fehler-Rumpf mehr moeglich.
            if (res.headersSent || res.destroyed || a.req.destroyed) {
                res.destroy();
                return;
            }
            if (err instanceof DateiAbbruch) {
                if (err.code === 'datei_geheimnis') console.warn('[datei-ausgabe] Datei traegt einen Schluesselwert — nicht ausgeliefert');
                DateiAuslieferung.sendeFehler(res, err.status, err.code);
                return;
            }
            if (istDateiAusgabeFehler(err)) {
                DateiAuslieferung.sendeFehler(res, err.status, err.code);
                return;
            }
            // Nur der Name des Fehlers: die Nachricht einer Quelle kann Interna (IDs, Adressen) tragen.
            console.warn(`[datei-ausgabe] Auslieferung gescheitert (${err instanceof Error ? err.name : typeof err})`);
            DateiAuslieferung.sendeFehler(res, 502, 'quelle_fehler');
        } finally {
            // Alle Bytes sind geschrieben (oder es geht keins mehr): der Zaehler steht. Schliesst nur, wenn nicht schon
            // das Ende der Antwort geschlossen hat.
            l?.zaehler?.schliesse().catch(() => undefined);
            datei.verwerfe();
        }
    }

    /** Die Obergrenze einer Auslieferung: `maxBytes` des Besitzers, hoechstens DATEI_MAX_BYTES; NaN sperrt alles. */
    private static obergrenze(maxBytes: number | undefined): number {
        if (maxBytes === undefined) return DATEI_MAX_BYTES;
        if (Number.isNaN(maxBytes)) return 0;
        return Math.max(0, Math.min(DATEI_MAX_BYTES, Math.floor(maxBytes)));
    }

    /**
     * Meldet den Abruf an (Teil 8), sobald feststeht, dass ein Rumpf hinausgeht — der letzte Schritt vor Status und erstem
     * Byte. Ohne `abruf`: nichts. null vom Besitzer: 429 `tageslimit_besitzer`; ein Fehler des Zaehlers: 503 (die Grenze
     * gilt dann nicht als geprueft). Der Zaehler schliesst genau einmal: mit dem Ende der Antwort (fertig, Leser weg, Frist)
     * oder im finally von liefere. false = die Antwort ist inzwischen zu (Leser weg), nichts mehr senden.
     */
    private static async meldeAbruf(l: Lieferung, erwartet: number | null, beginntBeiNull: boolean): Promise<boolean> {
        const anmelden = l.a.abruf;
        if (!anmelden) return true;
        let zaehler: AbrufZaehler | null;
        try {
            zaehler = await anmelden(erwartet, beginntBeiNull);
        } catch (err) {
            console.warn(`[datei-ausgabe] Abruf-Zaehler gescheitert (${err instanceof Error ? err.name : typeof err})`);
            throw new DateiAbbruch(503, 'zaehler_fehler');
        }
        if (!zaehler) throw new DateiAbbruch(429, 'tageslimit_besitzer');
        const roh = zaehler;
        let zu = false;
        const schliesse = async (): Promise<void> => {
            if (zu) return;
            zu = true;
            await roh.schliesse();
        };
        l.zaehler = { zaehle: (n) => roh.zaehle(n), schliesse };
        l.ende.beiEnde(() => void schliesse().catch(() => undefined));
        return !l.ende.abgebrochen && !l.a.res.destroyed;
    }

    /**
     * Ein Fehler der Datei-Ausgabe als JSON `{ error: 'file_failed', code, message }` (auch fuer `__dateiFehler` eines
     * Leads). Datei-Kopfzeilen fallen weg; 503 mit Retry-After.
     */
    static sendeFehler(res: Response, status: number, code: string, extra: Record<string, unknown> = {}): void {
        if (res.headersSent) {
            res.destroy();
            return;
        }
        for (const name of ['ETag', 'Content-Disposition', 'Content-Range', 'Accept-Ranges', 'Content-Length']) res.removeHeader(name);
        res.setHeader('Cache-Control', 'no-store');
        // Die Tagesgrenze endet erst um Mitternacht (Berlin): kein Retry-After von 5 s, das zum Haemmern einlaedt.
        if (code === 'tageslimit_besitzer') res.setHeader('Retry-After', String(DateiAuslieferung.sekundenBisTageswechsel()));
        else if (status === 503 || status === 429) res.setHeader('Retry-After', '5');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        const message =
            DateiAuslieferung.FEHLER_TEXT_JE_CODE[code] ?? DateiAuslieferung.FEHLER_TEXT[status] ?? DateiAuslieferung.FEHLER_TEXT[502];
        // res.end statt send: Express haengte sonst einen eigenen ETag an (und beantwortete If-None-Match mit 304).
        const rumpf = Buffer.from(JSON.stringify({ error: 'file_failed', code, message, ...extra }), 'utf8');
        res.setHeader('Content-Length', String(rumpf.byteLength));
        res.status(status).end(rumpf);
    }

    /**
     * Sekunden bis zum naechsten Tageswechsel in Europe/Berlin (dort zaehlen die Tagesgrenzen der Besitzer), mindestens 1.
     * An den Tagen der Zeitumstellung um bis zu eine Stunde daneben — fuer Retry-After genau genug.
     */
    static sekundenBisTageswechsel(jetzt: Date = new Date()): number {
        const teile = new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Europe/Berlin',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hourCycle: 'h23',
        }).formatToParts(jetzt);
        const wert = (typ: Intl.DateTimeFormatPartTypes): number => Number(teile.find((t) => t.type === typ)?.value ?? 0);
        return Math.max(1, 86_400 - (wert('hour') * 3600 + wert('minute') * 60 + wert('second')));
    }

    /**
     * Belegt einen Platz der Quelle (M3) und startet die Gesamtfrist; beides endet mit der Antwort. null = die Quelle hat
     * schon `jeQuelle` Auslieferungen laufen.
     */
    private static belege(a: DateiAuslieferungAuftrag): AuslieferungsEnde | null {
        const g = DateiAuslieferung.grenzen;
        const quelle = a.quelle;
        const laufend = DateiAuslieferung.jeQuelle.get(quelle) ?? 0;
        if (laufend >= g.jeQuelle) return null;
        DateiAuslieferung.jeQuelle.set(quelle, laufend + 1);
        const ende = new AuslieferungsEnde(() => {
            const n = (DateiAuslieferung.jeQuelle.get(quelle) ?? 1) - 1;
            if (n > 0) DateiAuslieferung.jeQuelle.set(quelle, n);
            else DateiAuslieferung.jeQuelle.delete(quelle);
        });
        const frist = setTimeout(() => {
            ende.abbrechen();
            a.res.destroy();
        }, g.gesamtMs);
        frist.unref?.();
        ende.beiEnde(() => clearTimeout(frist));
        // Schon fertig (kann bei sehr kurzen Wegen nicht passieren, aber dann nie haengenbleiben).
        if (a.res.writableFinished || a.res.destroyed) ende.schliesse();
        else {
            a.res.once('finish', () => ende.schliesse());
            a.res.once('close', () => ende.schliesse());
        }
        return ende;
    }

    /**
     * Reserviert Bytes im Prozess-Budget (M3) bis zum Ende der Antwort. false = das Budget reicht nicht (503).
     */
    private static reserviereBytes(anzahl: number, ende: AuslieferungsEnde): boolean {
        if (DateiAuslieferung.bytesInAuslieferung + anzahl > DateiAuslieferung.grenzen.bytesImProzess) return false;
        DateiAuslieferung.bytesInAuslieferung += anzahl;
        ende.beiEnde(() => {
            DateiAuslieferung.bytesInAuslieferung = Math.max(0, DateiAuslieferung.bytesInAuslieferung - anzahl);
        });
        return true;
    }

    private static grundKoepfe(a: DateiAuslieferungAuftrag): void {
        const { res } = a;
        SecurityHeaders.markDateiAusgabe(res);
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Expose-Headers', DateiAuslieferung.EXPOSE);
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader(
            'Cache-Control',
            a.oeffentlich ? DateiAuslieferung.CACHE_CONTROL_OEFFENTLICH : DateiAuslieferung.CACHE_CONTROL_PRIVAT,
        );
    }

    /**
     * Typ, Disposition und CSP nach DateiTypRegel (Positivliste). Traegt Name oder Typ einen Schluesselwert des Laufs:
     * 502 `datei_geheimnis`. Mit `kopfAusQuelle` zweimal: erst mit der Vorgabe des Dogs (gilt fuer Fehler vor der
     * Antwort), dann mit Typ und Name aus der Antwort der Quelle.
     */
    private static typKoepfe(l: Lieferung, mimeType: string, name: string): void {
        if (l.suche && (l.suche.traegtText(name) || l.suche.traegtText(mimeType))) throw new DateiAbbruch(502, 'datei_geheimnis');
        const koepfe = DateiTypRegel.koepfe(mimeType, name);
        l.a.res.setHeader('Content-Type', koepfe.contentType);
        l.a.res.setHeader('Content-Disposition', koepfe.disposition);
        l.a.res.setHeader('Content-Security-Policy', koepfe.csp);
    }

    /**
     * B2 `kopfAusQuelle`: Typ und Name aus der Antwort der Quelle — der Typ aus `Content-Type` (bereinigt; fehlt er, die
     * Vorgabe des Dogs), der Name aus `Content-Disposition` (bereinigt, sonst die Vorgabe). Danach entscheidet wie immer
     * DateiTypRegel, wie die Datei hinausgeht.
     */
    static kopfAusAntwort(antwort: globalThis.Response, vorgabe: { name: string; mimeType: string }): { name: string; mimeType: string } {
        const typRoh = antwort.headers.get('content-type');
        const mimeType = typRoh !== null && typRoh.trim() !== '' ? bereinigeMimeType(typRoh) : vorgabe.mimeType;
        const name = dateinameAusDisposition(antwort.headers.get('content-disposition')) ?? vorgabe.name;
        return { name, mimeType };
    }

    // --- Bytes ---

    /**
     * Bytes: sie liegen schon im Speicher (der Dog hat sie erzeugt) — sie gehen als Ansicht hinaus, ohne Kopie; die
     * Geheimnis-Pruefung liest sie in Fenstern bzw. per Byte-Suche, der ETag-Hash im Durchlauf.
     */
    private static async liefereBytes(l: Lieferung, bytes: Uint8Array): Promise<void> {
        const { a, ende } = l;
        const { req, res, datei } = a;
        const alle = alsBuffer(bytes);
        if (alle.byteLength > l.max) throw new DateiAbbruch(413, 'zu_gross');
        if (l.suche?.traegt(alle)) throw new DateiAbbruch(502, 'datei_geheimnis');
        const etag = datei.etag ? DateiAuslieferung.etagVomDog(datei.etag) : DateiAuslieferung.etagDerBytes(alle);
        res.setHeader('ETag', etag);
        res.setHeader('Accept-Ranges', 'bytes');
        if (DateiAuslieferung.passtEtag(req.headers['if-none-match'], etag)) {
            res.status(304).end();
            return;
        }
        const groesse = alle.byteLength;
        const bereich = DateiAuslieferung.bereich(DateiAuslieferung.rangeNachIfRange(req, etag), groesse);
        if (bereich === 'ungueltig') {
            DateiAuslieferung.sende416(res, `bytes */${groesse}`);
            return;
        }
        const start = bereich ? bereich.start : 0;
        const laenge = bereich ? bereich.ende - bereich.start + 1 : groesse;
        if (!a.head) {
            // Die ganzen Bytes bleiben bis zum Ende der Antwort im Speicher (auch bei einem Bereich): so viel zaehlt. Vor dem
            // Abruf: ein 503 kostet den Besucher keinen Abruf beim Besitzer.
            if (!DateiAuslieferung.reserviereBytes(groesse, ende)) throw new DateiAbbruch(503, 'ausgelastet');
            if (!(await DateiAuslieferung.meldeAbruf(l, laenge, zaehltAlsAbruf(start, laenge, groesse)))) return;
        }
        if (bereich) {
            res.status(206);
            res.setHeader('Content-Range', `bytes ${bereich.start}-${bereich.ende}/${groesse}`);
        } else {
            res.status(200);
        }
        res.setHeader('Content-Length', String(laenge));
        if (a.head) {
            res.end();
            return;
        }
        await DateiAuslieferung.schreibeInStuecken(res, alle.subarray(start, start + laenge), ende, l.zaehler);
    }

    /**
     * Schreibt einen Puffer in Stuecken (STUECK_BYTES) und wartet auf Drain, wenn der Leser nicht nachkommt. Kommt er
     * `leerlaufMs` lang nicht voran, oder endet die Antwort (Leser weg, Gesamtfrist), wird abgebrochen. Jedes geschriebene
     * Stueck geht an den Zaehler des Abrufs.
     */
    private static async schreibeInStuecken(
        res: Response,
        puffer: Buffer,
        ende: AuslieferungsEnde,
        zaehler: AbrufZaehler | null,
    ): Promise<void> {
        const leerlaufMs = DateiAuslieferung.grenzen.leerlaufMs;
        for (let pos = 0; pos < puffer.byteLength; pos += DateiAuslieferung.STUECK_BYTES) {
            if (ende.abgebrochen || res.destroyed) return;
            const stueck = puffer.subarray(pos, Math.min(puffer.byteLength, pos + DateiAuslieferung.STUECK_BYTES));
            const weiterSchreiben = res.write(stueck);
            zaehler?.zaehle(stueck.byteLength);
            if (weiterSchreiben) continue;
            const weiter = await new Promise<boolean>((resolve) => {
                const fertig = (ok: boolean): void => {
                    clearTimeout(uhr);
                    res.removeListener('drain', drain);
                    res.removeListener('close', zu);
                    resolve(ok);
                };
                const drain = (): void => fertig(true);
                const zu = (): void => fertig(false);
                const uhr = setTimeout(() => fertig(false), leerlaufMs);
                uhr.unref?.();
                res.once('drain', drain);
                res.once('close', zu);
            });
            if (!weiter) {
                if (!res.destroyed) {
                    console.warn('[datei-ausgabe] Leser kommt nicht voran — Auslieferung abgebrochen');
                    res.destroy();
                }
                return;
            }
        }
        if (!res.destroyed) res.end();
    }

    // --- Strom ---

    /**
     * Strom (auch der Altbestand von dogs-drive): einmal lesbar, ohne Bereiche. Er fliesst mit Gegendruck durch den
     * Waechter; bricht der Leser ab, zerstoert die Pipeline den Strom (Readable.fromWeb ruft dabei reader.cancel).
     */
    private static async liefereStrom(l: Lieferung, strom: ReadableStream<Uint8Array>): Promise<void> {
        const { a } = l;
        const { req, res, datei } = a;
        // Die Angabe des Dogs gilt hier nur als Absage: ueber der Grenze 413; stimmt sie nicht, bricht der Waechter ab.
        if (datei.groesse !== null && datei.groesse > l.max) throw new DateiAbbruch(413, 'zu_gross');
        res.setHeader('Accept-Ranges', 'none');
        const etag = datei.etag ? DateiAuslieferung.etagVomDog(datei.etag) : null;
        if (etag) res.setHeader('ETag', etag);
        if (etag && DateiAuslieferung.passtEtag(req.headers['if-none-match'], etag)) {
            res.status(304).end();
            return;
        }
        // Keine Content-Length aus `groesse`: eine falsche Angabe des Dogs wuerde die Antwort abschneiden oder die naechste
        // auf derselben Verbindung verderben. Ein Strom geht chunked.
        if (a.head) {
            res.status(200).end();
            return;
        }
        await DateiAuslieferung.mitStromPlatz(a, async () => {
            if (!(await DateiAuslieferung.meldeAbruf(l, null, true))) return;
            res.status(200);
            await DateiAuslieferung.pumpe(l, Readable.fromWeb(strom as import('stream/web').ReadableStream<Uint8Array>));
        });
    }

    // --- Quelle ---

    private static async liefereQuelle(l: Lieferung, quelle: DateiQuelle): Promise<void> {
        const { a } = l;
        const { req, res, datei } = a;
        const groesse = datei.groesse;
        if (groesse !== null && groesse > l.max) throw new DateiAbbruch(413, 'zu_gross');
        const rangeRoh = typeof req.headers.range === 'string' ? req.headers.range : undefined;
        const ifRange = req.headers['if-range'];
        let range: string | null = null;
        if (rangeRoh) {
            if (groesse !== null) {
                const b = DateiAuslieferung.bereich(rangeRoh, groesse);
                // 416 vorab nur ohne If-Range: mit If-Range entscheidet erst der ETag der Quelle, ob der Bereich gilt.
                if (b === 'ungueltig' && ifRange === undefined) {
                    DateiAuslieferung.sende416(res, `bytes */${groesse}`);
                    return;
                }
                range = b && b !== 'ungueltig' ? `bytes=${b.start}-${b.ende}` : null;
            } else {
                range = DateiAuslieferung.einBereichRoh(rangeRoh);
            }
        }
        await DateiAuslieferung.mitStromPlatz(a, async (signal, abbrechen) => {
            let antwort = await DateiAuslieferung.ladeQuelle(quelle, range, signal);
            // Ohne Rumpf antworten (HEAD, 304, 416): die Antwort der Quelle verwerfen und ihren Abruf abbrechen.
            const ohneRumpf = (): void => {
                DateiAuslieferung.verwirfAntwort(antwort);
                abbrechen();
            };
            try {
                let etag = DateiAuslieferung.etagAusAntwort(antwort);
                if (range && ifRange !== undefined && !DateiAuslieferung.ifRangePasst(ifRange, etag)) {
                    // If-Range passt nicht (anderer oder kein ETag, ein Datum): die ganze Datei (RFC 9110 13.1.5).
                    range = null;
                    if (antwort.status !== 200) {
                        DateiAuslieferung.verwirfAntwort(antwort);
                        antwort = await DateiAuslieferung.ladeQuelle(quelle, null, signal);
                        etag = DateiAuslieferung.etagAusAntwort(antwort);
                    }
                }
                if (datei.kopfAusQuelle) {
                    const kopf = DateiAuslieferung.kopfAusAntwort(antwort, datei);
                    DateiAuslieferung.typKoepfe(l, kopf.mimeType, kopf.name);
                }
                if (etag) res.setHeader('ETag', etag);
                res.setHeader('Accept-Ranges', 'bytes');
                if (etag && DateiAuslieferung.passtEtag(req.headers['if-none-match'], etag)) {
                    ohneRumpf();
                    res.status(304).end();
                    return;
                }
                if (antwort.status === 416 && range) {
                    ohneRumpf();
                    const cr = antwort.headers.get('content-range');
                    DateiAuslieferung.sende416(
                        res,
                        cr && /^bytes \*\/\d{1,15}$/.test(cr) ? cr : groesse !== null ? `bytes */${groesse}` : 'bytes */*',
                    );
                    return;
                }
                const plan = DateiAuslieferung.planeLaenge(antwort, range, l.max);
                if (a.head || !antwort.body) {
                    ohneRumpf();
                    DateiAuslieferung.setzeLaenge(res, plan);
                    res.end();
                    return;
                }
                if (!(await DateiAuslieferung.meldeAbruf(l, plan.erwartet, plan.beginntBeiNull))) {
                    ohneRumpf();
                    return;
                }
                DateiAuslieferung.setzeLaenge(res, plan);
                await DateiAuslieferung.pumpe(l, Readable.fromWeb(antwort.body as import('stream/web').ReadableStream<Uint8Array>));
            } catch (err) {
                DateiAuslieferung.verwirfAntwort(antwort);
                throw err;
            }
        });
    }

    /** Ruft die Quelle; ein Fehler in DateiAusgabeFehler-Form behaelt seinen Status, alles andere wird 502. */
    private static async ladeQuelle(quelle: DateiQuelle, range: string | null, signal: AbortSignal): Promise<globalThis.Response> {
        let antwort: unknown;
        try {
            antwort = await quelle.lade(range, signal);
        } catch (err) {
            if (istDateiAusgabeFehler(err)) throw err;
            throw new DateiAbbruch(502, 'quelle_fehler');
        }
        const r = antwort as globalThis.Response | null;
        if (!r || typeof r !== 'object' || typeof r.status !== 'number' || !r.headers || typeof r.headers.get !== 'function') {
            throw new DateiAbbruch(502, 'quelle_fehler');
        }
        return r;
    }

    /**
     * Status und Laengen aus der Antwort der Quelle, nur entschieden (noch nichts gesetzt): 206 nur auf einen erbetenen
     * Bereich und mit gueltigem Content-Range; 200 = ganze Datei (auch wenn ein Bereich erbeten war). Alles andere (auch
     * 404/500 der Quelle) ist 502. Ueber `max` (Content-Length oder Gesamtgroesse im Content-Range): 413.
     */
    private static planeLaenge(antwort: globalThis.Response, range: string | null, max: number): QuellenPlan {
        const laengeRoh = antwort.headers.get('content-length');
        const laenge = laengeRoh !== null && /^\d{1,15}$/.test(laengeRoh) ? Number(laengeRoh) : null;
        const zuGross = laenge !== null && laenge > max;
        if (antwort.status === 206) {
            const cr = antwort.headers.get('content-range');
            const m = cr ? /^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15}|\*)$/.exec(cr) : null;
            if (!cr || !range || !m || Number(m[2]) < Number(m[1])) throw new DateiAbbruch(502, 'quelle_bereich');
            if (zuGross || (m[3] !== '*' && Number(m[3]) > max)) throw new DateiAbbruch(413, 'zu_gross');
            const start = Number(m[1]);
            return {
                status: 206,
                contentRange: cr,
                laenge,
                erwartet: laenge ?? Number(m[2]) - start + 1,
                beginntBeiNull: zaehltAlsAbruf(start, Number(m[2]) - start + 1, m[3] === '*' ? null : Number(m[3])),
            };
        }
        if (antwort.status !== 200) throw new DateiAbbruch(502, 'quelle_status');
        if (zuGross) throw new DateiAbbruch(413, 'zu_gross');
        return { status: 200, contentRange: null, laenge, erwartet: laenge, beginntBeiNull: true };
    }

    /** Setzt, was planeLaenge entschieden hat. */
    private static setzeLaenge(res: Response, plan: QuellenPlan): void {
        res.status(plan.status);
        if (plan.contentRange) res.setHeader('Content-Range', plan.contentRange);
        else res.removeHeader('Content-Range');
        if (plan.laenge !== null) res.setHeader('Content-Length', String(plan.laenge));
        else res.removeHeader('Content-Length');
    }

    private static verwirfAntwort(antwort: globalThis.Response): void {
        if (antwort.body && !antwort.body.locked) void antwort.body.cancel().catch(() => undefined);
    }

    // --- Stroeme ---

    /**
     * Ein Platz unter MAX_STREAMS, ein Abbruch-Signal (Leser weg, Leerlauf). `abbrechen` bricht den Abruf der Quelle selbst
     * ab (HEAD, 304: der Rumpf wird nicht gebraucht).
     */
    private static async mitStromPlatz(
        a: DateiAuslieferungAuftrag,
        arbeit: (signal: AbortSignal, abbrechen: () => void) => Promise<void>,
    ): Promise<void> {
        if (DateiAuslieferung.streams >= DateiAuslieferung.MAX_STREAMS) throw new DateiAbbruch(503, 'ausgelastet');
        DateiAuslieferung.streams++;
        const abbruch = new AbortController();
        const abbrechen = () => {
            if (!a.res.writableFinished) abbruch.abort();
        };
        a.res.once('close', abbrechen);
        a.res.setTimeout(DateiAuslieferung.grenzen.leerlaufMs, () => {
            abbruch.abort();
            a.res.destroy();
        });
        try {
            await arbeit(abbruch.signal, () => abbruch.abort());
        } finally {
            DateiAuslieferung.streams--;
            a.res.removeListener('close', abbrechen);
        }
    }

    /**
     * Schiebt den Strom durch den Waechter in die Antwort — pipeline mit Gegendruck: schreibt die Antwort nicht weiter
     * (write false), ruht der Strom bis 'drain'. Ein Abbruch (Leser, Grenze, Schluesselwert) zerstoert beide; der Zaehler
     * des Abrufs bekommt genau, was der Waechter an die Antwort weitergibt ('data' ist der Schritt vor res.write).
     */
    private static async pumpe(l: Lieferung, lesbar: Readable): Promise<void> {
        const res = l.a.res;
        const waechter = new DateiWaechter(l.max, l.suche);
        const fertig = pipeline(lesbar, waechter, res);
        const zaehler = l.zaehler;
        if (zaehler) waechter.on('data', (stueck: Buffer) => zaehler.zaehle(stueck.byteLength));
        try {
            await fertig;
        } catch {
            if (waechter.grund === 'geheimnis') console.warn('[datei-ausgabe] Strom traegt einen Schluesselwert — abgebrochen');
            if (waechter.grund === 'zu_gross') console.warn('[datei-ausgabe] Strom ueber der Obergrenze — abgebrochen');
            lesbar.destroy();
            res.destroy();
        }
    }

    // --- Hilfen ---

    /**
     * Die Suchmuster fuer `geheimnisse` aus den Text-Formen der Schluesselwerte (KeyRunState): je Form die UTF-8-Bytes und,
     * traegt sie Zeichen von U+0080 bis U+00FF (und keine darueber), auch die latin1-Bytes — dieselben Treffer wie die
     * fruehere Pruefung, die die ganze Datei als latin1 und als UTF-8 las. Leere und doppelte fallen weg.
     */
    static geheimnisBytes(formen: Iterable<string>): Uint8Array[] {
        const muster = new Map<string, Buffer>();
        const nimm = (b: Buffer): void => {
            if (b.byteLength > 0) muster.set(b.toString('base64'), b);
        };
        for (const form of formen) {
            if (typeof form !== 'string') continue;
            nimm(Buffer.from(form, 'utf8'));
            if (/[\u0080-ÿ]/.test(form) && !/[^\u0000-ÿ]/.test(form)) nimm(Buffer.from(form, 'latin1'));
        }
        return [...muster.values()];
    }

    /**
     * Der ETag nach aussen: ein MD5-ETag bleibt; jeder andere (Drive kennt keinen MD5: `"v<version>-<Anfang der Drive-ID>"`)
     * wird gehasht — keine Drive-ID und kein Rohwert eines Dogs in einer Kopfzeile.
     */
    static etagAussen(etag: string): string {
        if (/^"[a-f0-9]{32}"$/.test(etag)) return etag;
        return `"h${createHash('sha256').update(etag).digest('hex').slice(0, 32)}"`;
    }

    /** Ein ETag des Dogs (core prueft die Form): stark gehasht wie etagAussen, schwach bleibt schwach. */
    static etagVomDog(etag: string): string {
        return etag.startsWith('W/') ? `W/${DateiAuslieferung.etagAussen(etag.slice(2))}` : DateiAuslieferung.etagAussen(etag);
    }

    /** Ein starker ETag fuer Bytes ohne ETag des Dogs: SHA-256 der Bytes (128 Bit genuegen gegen Kollisionen). */
    static etagDerBytes(bytes: Uint8Array): string {
        return `"b${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}"`;
    }

    /** Der ETag aus der Antwort einer Quelle (gueltige Form), gehasht; sonst null. */
    static etagAusAntwort(antwort: globalThis.Response): string | null {
        const roh = antwort.headers.get('etag');
        if (!roh || !/^(W\/)?"[\x21\x23-\x7e]{1,200}"$/.test(roh)) return null;
        return DateiAuslieferung.etagVomDog(roh);
    }

    /** If-None-Match: Liste, `*`, schwacher Vergleich (RFC 9110 13.1.2). */
    static passtEtag(raw: string | string[] | undefined, etag: string): boolean {
        if (!raw) return false;
        const wert = Array.isArray(raw) ? raw.join(',') : raw;
        if (wert.trim() === '*') return true;
        const ohne = (t: string) => t.trim().replace(/^W\//, '');
        return wert.split(',').some((t) => ohne(t) === ohne(etag));
    }

    /** If-Range gilt nur mit einem starken, gleichen ETag (RFC 9110 13.1.5); ein Datum oder ein schwacher ETag nie. */
    static ifRangePasst(ifRange: string | string[] | undefined, etag: string | null): boolean {
        if (ifRange === undefined) return true;
        const wert = Array.isArray(ifRange) ? ifRange.join(',') : ifRange;
        return !!etag && !etag.startsWith('W/') && wert.trim() === etag;
    }

    /** Der Range-Kopf, wenn If-Range ihn gelten laesst; sonst keiner (ganze Datei). */
    static rangeNachIfRange(req: Request, etag: string | null): string | undefined {
        const range = typeof req.headers.range === 'string' ? req.headers.range : undefined;
        if (!range) return undefined;
        return DateiAuslieferung.ifRangePasst(req.headers['if-range'], etag) ? range : undefined;
    }

    /**
     * Ein einzelner Bereich `bytes=a-b`, `bytes=a-`, `bytes=-n`. null = ganze Datei (kein oder ein mehrteiliger/fremder
     * Kopf — Mehrfach-Bereiche liefern wir nicht), `ungueltig` = 416.
     */
    static bereich(raw: string | undefined, groesse: number): Bereich | null | 'ungueltig' {
        if (!raw) return null;
        const m = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(raw.trim());
        if (!m || (m[1] === '' && m[2] === '')) return null;
        if (groesse === 0) return 'ungueltig';
        if (m[1] === '') {
            const n = Number(m[2]);
            if (n === 0) return 'ungueltig';
            return { start: Math.max(0, groesse - n), ende: groesse - 1 };
        }
        const start = Number(m[1]);
        // `bytes=5-3` ist syntaktisch ungueltig (RFC 9110 14.1.1): den Kopf ignorieren, ganze Datei.
        if (m[2] !== '' && Number(m[2]) < start) return null;
        if (start >= groesse) return 'ungueltig';
        return { start, ende: m[2] === '' ? groesse - 1 : Math.min(Number(m[2]), groesse - 1) };
    }

    /** Ohne bekannte Groesse: ein syntaktisch gueltiger Einzelbereich geht unveraendert an die Quelle, sonst keiner. */
    static einBereichRoh(raw: string): string | null {
        const m = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(raw.trim());
        if (!m || (m[1] === '' && m[2] === '')) return null;
        if (m[1] !== '' && m[2] !== '' && Number(m[2]) < Number(m[1])) return null;
        if (m[1] === '' && Number(m[2]) === 0) return null;
        return `bytes=${m[1]}-${m[2]}`;
    }

    private static sende416(res: Response, contentRange: string): void {
        res.setHeader('Content-Range', contentRange);
        res.removeHeader('Content-Disposition');
        res.removeHeader('Content-Length');
        res.status(416).end();
    }
}
