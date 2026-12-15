// Datei-Ausgabe eines Kennels (Teil 7): liefert das Lead-Ergebnis `DateiErgebnis` (core 0.3.7) unter /k/<id> aus — statt
// JSON, HTML oder Markdown.
//
//   - Typ ueber DateiTypRegel (Positivliste): inline nur Raster-Bilder, Audio, Video und Text (als text/plain), alles andere
//     als Download `application/octet-stream`. HTML und SVG nie inline, nie der Typ des Dogs ungeprueft. `nosniff`,
//     `Content-Disposition` mit sauberem Namen und die CSP der Regel (`sandbox`, Downloads mit `default-src 'none'`) —
//     SecurityHeaders ersetzt sie dank `markDateiAusgabe` nicht durch die Kennel-Sandbox.
//   - CORS wie /f/: `Access-Control-Allow-Origin: *` ohne Credentials, die Laengen- und Bereichs-Kopfzeilen lesbar,
//     `Cross-Origin-Resource-Policy: cross-origin` (taugt fuer <img src> auf fremden Seiten).
//   - Cache-Control wie /f/ (`public, max-age=60, no-transform`) nur, wenn der Aufrufer es erlaubt (B3: anonymer Lauf,
//     unpersoenliches Ergebnis, Kennel fuer Anonyme ausfuehrbar — KennelRunHandler.dateiOeffentlich); sonst
//     `private, no-store` (ein geteilter Cache gaebe sonst eine persoenliche Datei weiter).
//   - Bytes: Content-Length, ETag (vom Dog, sonst ein starker Hash der Bytes), Range/206/416, If-None-Match/304, If-Range.
//   - Strom: 200 ganz, keine Bereiche (`Accept-Ranges: none`), Abbruch beim Abbruch des Lesers.
//   - Quelle: `lade(range|null, signal)`; 206 nur mit gueltigem Content-Range, ignoriert sie den Bereich (200), geht die ganze
//     Datei. ETag nur aus ihrer Antwort, gehasht wie etagAussen (keine Drive-ID in Kopfzeilen), sonst keiner. Mit
//     `kopfAusQuelle` (B2) kommen Typ und Name erst mit ihrer Antwort: Typ aus `Content-Type` (bereinigeMimeType, dann
//     DateiTypRegel — HTML/SVG nie inline), Name aus `Content-Disposition` (dateinameAusDisposition, sonst die Vorgabe des
//     Dogs). HEAD, 304 und 416 lesen den Rumpf der Quelle nicht: er wird verworfen und ihr Abruf abgebrochen.
//   - Obergrenze DATEI_MAX_BYTES (25 MB) fuer jede Art; Strom und Quelle zaehlen mit und brechen ab.
//   - Hat der Lauf Schluessel benutzt, wird jede Datei auf deren Werte geprueft (wie scrubText fuer Text): Bytes vor dem
//     Senden (Treffer = 502), Strom und Quelle fortlaufend mit zurueckgehaltenem Ueberlapp (Treffer = Abbruch, bevor ein
//     Byte des Werts hinausgeht).
//   - Grenzen (M3, nach der Lauf-Zulassung — der Lauf-Platz ist beim Ausliefern schon frei): je Quelle hoechstens
//     `jeQuelle` Auslieferungen gleichzeitig, jede Art (darueber 429 + Retry-After); Bytes, die im Prozess gerade
//     ausgeliefert werden, hoechstens `bytesImProzess` (darueber 503 + Retry-After); Bytes gehen in Stuecken mit Drain
//     hinaus und brechen nach `leerlaufMs` ohne Fortschritt ab (wie Strom und Quelle); jede Auslieferung endet spaetestens
//     nach `gesamtMs`.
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
    /** Traegt ein Text einen Schluesselwert dieses Laufs? null = der Lauf hat keine benutzt. */
    geheim: ((text: string) => boolean) | null;
    /** Wer abruft (RunSource: `user:<id>` bzw. Client-IP) — fuer die Grenze gleichzeitiger Auslieferungen je Quelle. */
    quelle: string;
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

/**
 * Zaehlt die Bytes eines Stroms (Obergrenze) und prueft sie, wenn der Lauf Schluessel benutzt hat, auf deren Werte. Mit
 * Pruefung haelt er die letzten UEBERLAPP Bytes zurueck, bis der naechste Teil (oder das Ende) da ist: ein Wert ueber eine
 * Teilgrenze faellt so auf, bevor ein Byte von ihm gesendet ist.
 */
class DateiWaechter extends Transform {
    /** Laenger als jede Form eines Schluesselwerts (roh, URL, JSON-escaped mit \uXXXX = 6 Zeichen je Zeichen, Base64). */
    static readonly UEBERLAPP = 16 * 1024;
    private gesehen = 0;
    private rest: Buffer = Buffer.alloc(0);
    grund: 'zu_gross' | 'geheimnis' | null = null;

    constructor(
        private readonly max: number,
        private readonly geheim: ((text: string) => boolean) | null,
    ) {
        super();
    }

    override _transform(chunk: unknown, _encoding: BufferEncoding, callback: TransformCallback): void {
        const teil = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        this.gesehen += teil.byteLength;
        if (this.gesehen > this.max) {
            this.grund = 'zu_gross';
            callback(new Error('zu_gross'));
            return;
        }
        if (!this.geheim) {
            callback(null, teil);
            return;
        }
        const fenster = this.rest.byteLength > 0 ? Buffer.concat([this.rest, teil]) : teil;
        if (DateiAuslieferung.traegtGeheimnis(fenster, this.geheim)) {
            this.grund = 'geheimnis';
            callback(new Error('geheimnis'));
            return;
        }
        const frei = Math.max(0, fenster.byteLength - DateiWaechter.UEBERLAPP);
        // Kopie: der Rest haelt sonst den ganzen (evtl. grossen) Teil im Speicher.
        this.rest = Buffer.from(fenster.subarray(frei));
        callback(null, frei > 0 ? fenster.subarray(0, frei) : undefined);
    }

    override _flush(callback: TransformCallback): void {
        callback(null, this.rest.byteLength > 0 ? this.rest : undefined);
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

export class DateiAuslieferung {
    static readonly CACHE_CONTROL_OEFFENTLICH = 'public, max-age=60, no-transform';
    static readonly CACHE_CONTROL_PRIVAT = 'private, no-store';
    /** Was fremder Browser-Code lesen darf: die Datei-Kopfzeilen wie /f/ und die der Kennel-Antworten (CorsHeaders.EXPOSED). */
    static readonly EXPOSE = 'Content-Length, Content-Range, Accept-Ranges, ETag, Content-Disposition, Retry-After, X-SlopDogs-Cache, Age';
    /** Gleichzeitige Stroeme (Strom und Quelle) im Prozess (frueher auch die Grenze von /f/). */
    static readonly MAX_STREAMS = 64;
    /** Kommt ein Leser so lange nicht voran (oder die Quelle nicht), wird die Antwort abgebrochen — wie /f/. */
    static readonly LEERLAUF_MS = 60_000;
    /**
     * Die Grenzen (M3). 8 je Quelle — getrennt von der Sperre je Quelle der Datei-Laeufe (SourceRunGate.DATEI_MAX_INFLIGHT,
     * 2): der Lauf-Platz ist beim Ausliefern schon frei, hier zaehlen die laufenden Downloads; ein Browser oeffnet je Host 6
     * Verbindungen, ein Player dazu HEAD/Range. 64 MB Bytes im Prozess — gut 7 volle
     * Sandbox-Dateien (8 MiB) oder 2 volle Base-Dateien (25 MB) gleichzeitig; mehr haelt kein Container nebenbei. 10 Minuten
     * gesamt — 25 MB brauchen dafuer gut 40 KB/s; wer langsamer liest, laedt mit Range weiter (Bytes und Quelle).
     */
    static readonly GRENZEN: Readonly<DateiAuslieferungGrenzen> = Object.freeze({
        jeQuelle: 8,
        bytesImProzess: 64 * 1024 * 1024,
        leerlaufMs: DateiAuslieferung.LEERLAUF_MS,
        gesamtMs: 10 * 60_000,
    });
    /** Bytes je write beim Ausliefern von Bytes — kleine Stuecke, damit Drain und Leerlauf greifen. */
    static readonly STUECK_BYTES = 64 * 1024;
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
        try {
            if (!ende) throw new DateiAbbruch(429, 'zu_viele_downloads');
            DateiAuslieferung.grundKoepfe(a);
            DateiAuslieferung.typKoepfe(a, datei.mimeType, datei.name);
            const bytes = datei.bytes;
            if (bytes) {
                await DateiAuslieferung.liefereBytes(a, bytes, ende);
                return;
            }
            const strom = datei.strom;
            if (strom) {
                await DateiAuslieferung.liefereStrom(a, strom);
                return;
            }
            const quelle = datei.quelle;
            if (quelle) {
                await DateiAuslieferung.liefereQuelle(a, quelle);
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
            datei.verwerfe();
        }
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
        if (status === 503 || status === 429) res.setHeader('Retry-After', '5');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        const message = DateiAuslieferung.FEHLER_TEXT[status] ?? DateiAuslieferung.FEHLER_TEXT[502];
        // res.end statt send: Express haengte sonst einen eigenen ETag an (und beantwortete If-None-Match mit 304).
        const rumpf = Buffer.from(JSON.stringify({ error: 'file_failed', code, message, ...extra }), 'utf8');
        res.setHeader('Content-Length', String(rumpf.byteLength));
        res.status(status).end(rumpf);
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
    private static typKoepfe(a: DateiAuslieferungAuftrag, mimeType: string, name: string): void {
        if (a.geheim && (a.geheim(name) || a.geheim(mimeType))) throw new DateiAbbruch(502, 'datei_geheimnis');
        const koepfe = DateiTypRegel.koepfe(mimeType, name);
        a.res.setHeader('Content-Type', koepfe.contentType);
        a.res.setHeader('Content-Disposition', koepfe.disposition);
        a.res.setHeader('Content-Security-Policy', koepfe.csp);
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

    private static async liefereBytes(a: DateiAuslieferungAuftrag, bytes: Uint8Array, ende: AuslieferungsEnde): Promise<void> {
        const { req, res, datei } = a;
        if (bytes.byteLength > DATEI_MAX_BYTES) throw new DateiAbbruch(413, 'zu_gross');
        if (a.geheim && DateiAuslieferung.traegtGeheimnis(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), a.geheim)) {
            throw new DateiAbbruch(502, 'datei_geheimnis');
        }
        const etag = datei.etag ? DateiAuslieferung.etagVomDog(datei.etag) : DateiAuslieferung.etagDerBytes(bytes);
        res.setHeader('ETag', etag);
        res.setHeader('Accept-Ranges', 'bytes');
        if (DateiAuslieferung.passtEtag(req.headers['if-none-match'], etag)) {
            res.status(304).end();
            return;
        }
        const groesse = bytes.byteLength;
        const bereich = DateiAuslieferung.bereich(DateiAuslieferung.rangeNachIfRange(req, etag), groesse);
        if (bereich === 'ungueltig') {
            DateiAuslieferung.sende416(res, `bytes */${groesse}`);
            return;
        }
        if (bereich) {
            res.status(206);
            res.setHeader('Content-Range', `bytes ${bereich.start}-${bereich.ende}/${groesse}`);
            res.setHeader('Content-Length', String(bereich.ende - bereich.start + 1));
        } else {
            res.status(200);
            res.setHeader('Content-Length', String(groesse));
        }
        if (a.head) {
            res.end();
            return;
        }
        // Die ganzen Bytes bleiben bis zum Ende der Antwort im Speicher (auch bei einem Bereich): so viel zaehlt.
        if (!DateiAuslieferung.reserviereBytes(bytes.byteLength, ende)) throw new DateiAbbruch(503, 'ausgelastet');
        const start = bereich ? bereich.start : 0;
        const laenge = bereich ? bereich.ende - bereich.start + 1 : groesse;
        await DateiAuslieferung.schreibeInStuecken(res, Buffer.from(bytes.buffer, bytes.byteOffset + start, laenge), ende);
    }

    /**
     * Schreibt einen Puffer in Stuecken (STUECK_BYTES) und wartet auf Drain, wenn der Leser nicht nachkommt. Kommt er
     * `leerlaufMs` lang nicht voran, oder endet die Antwort (Leser weg, Gesamtfrist), wird abgebrochen.
     */
    private static async schreibeInStuecken(res: Response, puffer: Buffer, ende: AuslieferungsEnde): Promise<void> {
        const leerlaufMs = DateiAuslieferung.grenzen.leerlaufMs;
        for (let pos = 0; pos < puffer.byteLength; pos += DateiAuslieferung.STUECK_BYTES) {
            if (ende.abgebrochen || res.destroyed) return;
            const stueck = puffer.subarray(pos, Math.min(puffer.byteLength, pos + DateiAuslieferung.STUECK_BYTES));
            if (res.write(stueck)) continue;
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

    private static async liefereStrom(a: DateiAuslieferungAuftrag, strom: ReadableStream<Uint8Array>): Promise<void> {
        const { req, res, datei } = a;
        res.setHeader('Accept-Ranges', 'none');
        const etag = datei.etag ? DateiAuslieferung.etagVomDog(datei.etag) : null;
        if (etag) res.setHeader('ETag', etag);
        if (etag && DateiAuslieferung.passtEtag(req.headers['if-none-match'], etag)) {
            res.status(304).end();
            return;
        }
        // Keine Content-Length aus `groesse`: eine falsche Angabe des Dogs wuerde die Antwort abschneiden oder die naechste
        // auf derselben Verbindung verderben. Ein Strom geht chunked.
        res.status(200);
        if (a.head) {
            res.end();
            return;
        }
        await DateiAuslieferung.mitStromPlatz(a, () =>
            DateiAuslieferung.pumpe(a, Readable.fromWeb(strom as import('stream/web').ReadableStream<Uint8Array>)),
        );
    }

    // --- Quelle ---

    private static async liefereQuelle(a: DateiAuslieferungAuftrag, quelle: DateiQuelle): Promise<void> {
        const { req, res, datei } = a;
        const groesse = datei.groesse;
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
                    DateiAuslieferung.typKoepfe(a, kopf.mimeType, kopf.name);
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
                DateiAuslieferung.uebernimmLaenge(res, antwort, range);
                if (a.head || !antwort.body) {
                    ohneRumpf();
                    res.end();
                    return;
                }
                await DateiAuslieferung.pumpe(a, Readable.fromWeb(antwort.body as import('stream/web').ReadableStream<Uint8Array>));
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
     * Status und Laengen aus der Antwort der Quelle: 206 nur auf einen erbetenen Bereich und mit gueltigem Content-Range;
     * 200 = ganze Datei (auch wenn ein Bereich erbeten war). Alles andere (auch 404/500 der Quelle) ist 502. Ueber
     * DATEI_MAX_BYTES (Content-Length oder Gesamtgroesse im Content-Range): 413.
     */
    private static uebernimmLaenge(res: Response, antwort: globalThis.Response, range: string | null): void {
        const laengeRoh = antwort.headers.get('content-length');
        const laenge = laengeRoh !== null && /^\d{1,15}$/.test(laengeRoh) ? Number(laengeRoh) : null;
        if (antwort.status === 206) {
            const cr = antwort.headers.get('content-range');
            const m = cr ? /^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15}|\*)$/.exec(cr) : null;
            if (!range || !m || Number(m[2]) < Number(m[1])) throw new DateiAbbruch(502, 'quelle_bereich');
            if (m[3] !== '*' && Number(m[3]) > DATEI_MAX_BYTES) throw new DateiAbbruch(413, 'zu_gross');
            res.status(206);
            res.setHeader('Content-Range', cr!);
        } else if (antwort.status === 200) {
            if (laenge !== null && laenge > DATEI_MAX_BYTES) throw new DateiAbbruch(413, 'zu_gross');
            res.status(200);
            res.removeHeader('Content-Range');
        } else {
            throw new DateiAbbruch(502, 'quelle_status');
        }
        if (laenge !== null) res.setHeader('Content-Length', String(laenge));
        else res.removeHeader('Content-Length');
    }

    private static verwirfAntwort(antwort: globalThis.Response): void {
        if (antwort.body && !antwort.body.locked) void antwort.body.cancel().catch(() => undefined);
    }

    // --- Stroeme ---

    /**
     * Ein Platz unter MAX_STREAMS, ein Abbruch-Signal (Leser weg, Leerlauf) — wie /f/. `abbrechen` bricht den Abruf der
     * Quelle selbst ab (HEAD, 304: der Rumpf wird nicht gebraucht).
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

    /** Schiebt den Strom durch den Waechter in die Antwort; ein Abbruch (Leser, Grenze, Schluesselwert) zerstoert sie. */
    private static async pumpe(a: DateiAuslieferungAuftrag, lesbar: Readable): Promise<void> {
        const waechter = new DateiWaechter(DATEI_MAX_BYTES, a.geheim);
        try {
            await pipeline(lesbar, waechter, a.res);
        } catch {
            if (waechter.grund === 'geheimnis') console.warn('[datei-ausgabe] Strom traegt einen Schluesselwert — abgebrochen');
            if (waechter.grund === 'zu_gross') console.warn('[datei-ausgabe] Strom ueber der Obergrenze — abgebrochen');
            lesbar.destroy();
            a.res.destroy();
        }
    }

    // --- Hilfen (aus dem frueheren /f/-Handler uebernommen) ---

    /** Traegt der Inhalt einen Schluesselwert? Als latin1 (jedes Byte ein Zeichen, ASCII-Formen) und als UTF-8 (rohe Werte). */
    static traegtGeheimnis(bytes: Buffer, geheim: (text: string) => boolean): boolean {
        return geheim(bytes.toString('latin1')) || geheim(bytes.toString('utf8'));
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
