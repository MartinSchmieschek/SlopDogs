// GET/HEAD /f/:publicId — oeffentlich freigegebene Dateien aus dem Drive ihres Besitzers (Teil 3), ohne Login.
//
//   - Wahrheit ist die Tabelle DateiFreigabe: keine Zeile → 404 (Entzug greift sofort, Clients cachen 60 s).
//   - Gestreamt mit der Verbindung des BESITZERS; die ganze Datei liegt nie im Speicher (nur Dateien bis 1 MB im
//     kleinen RAM-Cache, insgesamt 16 MB). Range wird an Drive durchgereicht (206) — Safari braucht das fuer Medien.
//   - Same-Origin-Schutz ueber DateiTypRegel: inline nur Raster-Bilder, Audio, Video und Text (als text/plain), alles
//     unter `CSP: sandbox`; PDF und alles andere als Download.
//   - Verbindung des Besitzers fehlt/abgelaufen → 503 mit klarem Text; Datei in Drive verschwunden → 404 und die Zeile
//     wird geloescht. Nie ein Token in Kopfzeilen, Rumpf oder Log.
import type { Application, Request, Response } from 'express';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { DriveClient, type DriveDatei } from '@martinschmieschek/slopdogs-dogs-drive';
import { DateiFehler, type DriveDateien } from '../../services/dateien/DriveDateien';
import type { DateiFreigabeZeile } from '../../services/dateien/DateiFreigaben';
import { DateiTypRegel } from '../../services/dateien/DateiTypRegel';
import { KleinDateiCache } from '../../services/dateien/KleinDateiCache';
import { DATEI_ROUTE } from './routeTable';

/** Ein aufgeloester Byte-Bereich, inklusiv. */
interface Bereich {
    start: number;
    ende: number;
}

export class OeffentlicheDateiHandler {
    static readonly CACHE_CONTROL = 'public, max-age=60, no-transform';
    static readonly EXPOSE = 'Content-Length, Content-Range, Accept-Ranges, ETag, Content-Disposition';
    /** So lange gelten die Drive-Metadaten einer Freigabe im RAM (spart je Treffer einen Drive-Aufruf). */
    static readonly META_TTL_MS = 15_000;
    private static readonly META_MAX = 2_000;

    /** Gleichzeitige Streams aus Drive (je Stream ~100-200 KB Puffer und ein Drive-Download des Besitzers). */
    static readonly MAX_STREAMS = 64;
    /** Kommt ein Leser so lange nicht voran, wird die Antwort abgebrochen. */
    static readonly LEERLAUF_MS = 60_000;
    /** Hoechstens so viele Bytes kleiner Dateien gleichzeitig beim Laden im RAM; darueber wird auch Kleines gestreamt. */
    static readonly KLEIN_IM_FLUG_MAX = 32 * 1024 * 1024;

    private readonly metaCache = new Map<string, { datei: DriveDatei; bis: number }>();
    private readonly ladend = new Map<string, Promise<Uint8Array>>();
    private kleinImFlug = 0;
    private streams = 0;

    constructor(
        private readonly dateien: DriveDateien,
        private readonly cache = new KleinDateiCache(),
        private readonly now: () => number = Date.now,
    ) {
        // Entzogen: RAM-Kopien sofort weg (ausgeliefert wuerden sie ohnehin nicht — die Tabelle sagt 404).
        dateien.beimEntzug((publicId) => this.vergiss(publicId));
    }

    registerRoutes(app: Application): void {
        // HEAD vor GET: ohne eigene Route beantwortet Express HEAD ueber den GET-Handler.
        app.head(DATEI_ROUTE.oeffentlich, (req, res) => void this.handle(req, res, true));
        app.get(DATEI_ROUTE.oeffentlich, (req, res) => void this.handle(req, res, false));
    }

    /** Fuer Tests und Entzug: RAM-Stand einer Freigabe vergessen. */
    vergiss(publicId: string): void {
        this.metaCache.delete(publicId);
        this.cache.vergiss(publicId);
    }

    private async handle(req: Request, res: Response, head: boolean): Promise<void> {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Expose-Headers', OeffentlicheDateiHandler.EXPOSE);
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        const publicId = String(req.params.publicId ?? '');
        try {
            const zeile = await this.dateien.freigaben.finde(publicId);
            if (!zeile) return this.text(res, 404, 'Nicht gefunden.');
            const datei = await this.metadaten(zeile);
            if (datei === null) return this.text(res, 404, 'Nicht gefunden.');
            if (datei.groesse === null || datei.groesse > this.dateien.maxBytes) return this.text(res, 404, 'Nicht gefunden.');
            await this.liefere(req, res, head, zeile, datei);
        } catch (err) {
            // Der Leser ist weg (Abbruch, Leerlauf): kein Fehler des Dienstes, kein Log.
            if (res.headersSent || res.destroyed || req.destroyed) {
                res.destroy();
                return;
            }
            const fehler = DateiFehler.aus(err);
            if (fehler.status === 409 || fehler.status === 503) {
                if (fehler.code === 'drive_ausgelastet' || fehler.code === 'f_ausgelastet') res.setHeader('Retry-After', '5');
                const text =
                    fehler.code === 'drive_ausgelastet' || fehler.code === 'f_ausgelastet' || fehler.code === 'f_geaendert'
                        ? 'Die Datei ist gerade nicht erreichbar — bitte gleich noch einmal.'
                        : 'Die Datei ist gerade nicht erreichbar: die Google-Verbindung ihres Besitzers fehlt oder ist abgelaufen.';
                return this.text(res, 503, text);
            }
            console.warn(`[dateien] /f/ gescheitert (${fehler.code})`);
            this.text(res, 502, 'Die Datei ist gerade nicht erreichbar.');
        }
    }

    /**
     * Metadaten aus Drive (kurz gecacht); null = in Drive verschwunden (die Zeile wird geloescht). Der Cache gilt nur,
     * solange sein ETag zur Zeile passt — ein Ersetzen ueber SlopDogs zieht den ETag der Zeile nach.
     */
    private async metadaten(zeile: DateiFreigabeZeile): Promise<DriveDatei | null> {
        const gecacht = this.metaCache.get(zeile.publicId);
        if (
            gecacht &&
            gecacht.bis > this.now() &&
            gecacht.datei.id === zeile.driveFileId &&
            (!zeile.etag || DriveClient.etagVon(gecacht.datei) === zeile.etag)
        ) {
            return gecacht.datei;
        }
        const client = await this.dateien.clientFuer(zeile.ownerId);
        try {
            const datei = await client.metadaten(zeile.driveFileId);
            if (this.metaCache.size >= OeffentlicheDateiHandler.META_MAX) this.metaCache.delete(this.metaCache.keys().next().value!);
            this.metaCache.set(zeile.publicId, { datei, bis: this.now() + OeffentlicheDateiHandler.META_TTL_MS });
            return datei;
        } catch (err) {
            if ((err as { code?: unknown }).code === 'nicht_gefunden') {
                await this.dateien.freigaben.vergiss(zeile.publicId);
                this.vergiss(zeile.publicId);
                return null;
            }
            throw err;
        }
    }

    private async liefere(req: Request, res: Response, head: boolean, zeile: DateiFreigabeZeile, datei: DriveDatei): Promise<void> {
        const groesse = datei.groesse!;
        const etag = DriveClient.etagVon(datei);
        const koepfe = DateiTypRegel.koepfe(zeile.mimeType, zeile.name);
        res.setHeader('Content-Type', koepfe.contentType);
        res.setHeader('Content-Disposition', koepfe.disposition);
        res.setHeader('Content-Security-Policy', koepfe.csp);
        res.setHeader('ETag', etag);
        res.setHeader('Cache-Control', OeffentlicheDateiHandler.CACHE_CONTROL);
        res.setHeader('Accept-Ranges', 'bytes');

        if (OeffentlicheDateiHandler.passtEtag(req.headers['if-none-match'], etag)) {
            res.status(304).end();
            return;
        }
        const ifRange = req.headers['if-range'];
        const rangeKopf = typeof req.headers.range === 'string' && (!ifRange || ifRange === etag) ? req.headers.range : undefined;
        const bereich = OeffentlicheDateiHandler.bereich(rangeKopf, groesse);
        if (bereich === 'ungueltig') {
            res.setHeader('Content-Range', `bytes */${groesse}`);
            res.removeHeader('Content-Disposition');
            res.status(416).end();
            return;
        }
        if (head) {
            this.setzeLaenge(res, groesse, bereich);
            res.end();
            return;
        }
        if (this.cache.passt(groesse)) {
            const bytes = await this.kleineDatei(zeile, datei, etag);
            if (bytes) {
                this.sendeBytes(res, groesse, bereich, bytes);
                return;
            }
            // Zu viel Kleines gerade im Flug: auch diese Datei streamen statt puffern.
        }
        await this.strome(res, zeile, datei, groesse, bereich);
    }

    /** Aus Drive durchreichen, ohne die Datei zu puffern; Laengen aus der Antwort von Drive. */
    private async strome(
        res: Response,
        zeile: DateiFreigabeZeile,
        datei: DriveDatei,
        groesse: number,
        bereich: Bereich | null,
    ): Promise<void> {
        if (this.streams >= OeffentlicheDateiHandler.MAX_STREAMS) {
            throw new DateiFehler('f_ausgelastet', 'Zu viele gleichzeitige Downloads.', 503);
        }
        this.streams++;
        const abbruch = new AbortController();
        try {
            const client = await this.dateien.clientFuer(zeile.ownerId);
            res.once('close', () => {
                if (!res.writableFinished) abbruch.abort();
            });
            res.setTimeout(OeffentlicheDateiHandler.LEERLAUF_MS, () => {
                abbruch.abort();
                res.destroy();
            });
            const antwort = await client.inhalt(datei.id, {
                ...(bereich ? { range: `bytes=${bereich.start}-${bereich.ende}` } : {}),
                signal: abbruch.signal,
            });
            this.uebernimmLaenge(res, antwort, groesse, bereich);
            if (!antwort.body) {
                res.end();
                return;
            }
            await pipeline(Readable.fromWeb(antwort.body as import('stream/web').ReadableStream<Uint8Array>), res).catch(() => {
                abbruch.abort();
                res.destroy();
            });
        } finally {
            this.streams--;
        }
    }

    /**
     * Status und Laengen so, wie Drive sie liefert (die Metadaten koennen Sekunden alt sein — eine falsche
     * Content-Length wuerde die Antwort abschneiden oder die naechste auf derselben Verbindung verderben).
     */
    private uebernimmLaenge(res: Response, antwort: globalThis.Response, groesse: number, bereich: Bereich | null): void {
        const laenge = antwort.headers.get('content-length');
        const gueltig = laenge !== null && /^\d{1,15}$/.test(laenge);
        if (antwort.status === 206 && bereich) {
            const cr = antwort.headers.get('content-range');
            res.status(206);
            res.setHeader(
                'Content-Range',
                cr && /^bytes \d+-\d+\/(\d+|\*)$/.test(cr) ? cr : `bytes ${bereich.start}-${bereich.ende}/${groesse}`,
            );
            if (gueltig) res.setHeader('Content-Length', laenge!);
            else res.removeHeader('Content-Length');
            return;
        }
        // Drive kann einen Bereich ignorieren (200): dann die ganze Datei.
        res.status(200);
        res.removeHeader('Content-Range');
        if (gueltig) res.setHeader('Content-Length', laenge!);
        else res.removeHeader('Content-Length');
    }

    /**
     * Eine Datei bis 1 MB: aus dem RAM-Cache oder einmal ganz aus Drive (gleichzeitige Abrufe teilen sich den Ladevorgang).
     * null, wenn gerade zu viel Kleines geladen wird (dann streamen). Passt die Laenge nicht zu den Metadaten (eben
     * ersetzt), wird nichts gecacht und 503 gemeldet.
     */
    private async kleineDatei(zeile: DateiFreigabeZeile, datei: DriveDatei, etag: string): Promise<Uint8Array | null> {
        const schluessel = KleinDateiCache.schluessel(zeile.publicId, etag);
        const da = this.cache.hole(schluessel);
        if (da) return da;
        const laeuft = this.ladend.get(schluessel);
        if (laeuft) return laeuft;
        const groesse = datei.groesse ?? 0;
        if (this.kleinImFlug + groesse > OeffentlicheDateiHandler.KLEIN_IM_FLUG_MAX) return null;
        this.kleinImFlug += groesse;
        const laden = (async () => {
            const client = await this.dateien.clientFuer(zeile.ownerId);
            const bytes = await DriveClient.leseBegrenzt(await client.inhalt(datei.id), KleinDateiCache.MAX_EINTRAG);
            if (bytes.byteLength !== groesse) {
                this.metaCache.delete(zeile.publicId);
                throw new DateiFehler('f_geaendert', 'Die Datei wurde gerade geaendert.', 503);
            }
            this.cache.lege(schluessel, bytes);
            return bytes;
        })();
        this.ladend.set(schluessel, laden);
        try {
            return await laden;
        } finally {
            this.ladend.delete(schluessel);
            this.kleinImFlug -= groesse;
        }
    }

    /** Ohne Kopie: der Buffer zeigt in den gecachten Speicher. */
    private sendeBytes(res: Response, groesse: number, bereich: Bereich | null, bytes: Uint8Array): void {
        this.setzeLaenge(res, groesse, bereich);
        const start = bereich ? bereich.start : 0;
        const laenge = bereich ? bereich.ende - bereich.start + 1 : bytes.byteLength;
        res.end(Buffer.from(bytes.buffer, bytes.byteOffset + start, laenge));
    }

    private setzeLaenge(res: Response, groesse: number, bereich: Bereich | null): void {
        if (bereich) {
            res.status(206);
            res.setHeader('Content-Range', `bytes ${bereich.start}-${bereich.ende}/${groesse}`);
            res.setHeader('Content-Length', String(bereich.ende - bereich.start + 1));
        } else {
            res.status(200);
            res.setHeader('Content-Length', String(groesse));
        }
    }

    private text(res: Response, status: number, text: string): void {
        res.removeHeader('ETag');
        res.removeHeader('Content-Disposition');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
        res.status(status).send(text);
    }

    /** If-None-Match: Liste, `*`, schwache Form zaehlt beim GET wie die starke. */
    static passtEtag(raw: string | string[] | undefined, etag: string): boolean {
        if (!raw) return false;
        const wert = Array.isArray(raw) ? raw.join(',') : raw;
        if (wert.trim() === '*') return true;
        return wert.split(',').some((t) => t.trim().replace(/^W\//, '') === etag);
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
}
