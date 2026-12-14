// Dateien im eigenen Google Drive ueber REST (Teil 3) — angemeldet, eigene Verbindung, SameOriginGuard:
//   GET    /api/dateien                       Liste (mit /f/-Adresse, wenn freigegeben)
//   POST   /api/dateien/hochladen-adresse     Einmal-Adresse fuer den Upload (10 min, einmal)
//   PUT    /api/dateien/hochladen/:token      roher Body als Strom, hoechstens 25 MB, ohne JSON-Parser
//   POST   /api/dateien/:id/freigabe          freigeben → /f/-Adresse
//   DELETE /api/dateien/:id/freigabe          entziehen → /f/ sofort 404
//   DELETE /api/dateien/:id                   in den Drive-Papierkorb, Freigabe faellt mit
// Der Upload-PUT braucht keine Session: das Einmal-Token ist die Berechtigung (wie eine vorsignierte Adresse, auch fuer
// curl aus einem MCP-Agenten). Ist die Anfrage angemeldet, muss es derselbe Nutzer sein. Nie ein Token in einer Antwort
// oder im Log. VOR ConfigRouteHandler registrieren (`/api/:subpath`) und vor dem JSON-Parser ausnehmen (`istRohUpload`).
import type { Application, NextFunction, Request, RequestHandler, Response } from 'express';
import type { Readable } from 'stream';
import type { SameOriginGuard } from '../../mcp/auth/sameOriginGuard';
import { DateiFehler, DriveDateien } from '../../services/dateien/DriveDateien';
import { sendLoginRequired } from './ConfigRouteHandler';
import { API_ROUTE } from './routeTable';

export class DateienRouteHandler {
    /** Kommt so lange kein Byte des Uploads an, wird er abgebrochen (stehende Verbindungen halten keinen Platz). */
    static readonly LEERLAUF_MS = 30_000;
    /** Vor einer Fehlerantwort wird noch so viel Body verworfen (damit der Client die Antwort sicher liest), dann zu. */
    static readonly NACHLAUF_BYTES = 1024 * 1024;
    /** ... oder bis so lange nichts mehr kommt. */
    static readonly NACHLAUF_MS = 2_000;

    constructor(
        private readonly dateien: DriveDateien,
        private readonly sameOrigin: SameOriginGuard,
    ) {}

    /** Fuer die Body-Parser der App: diese Anfrage traegt einen rohen Datei-Body und wird nicht geparst. */
    static istRohUpload(req: Request): boolean {
        // Express-Routen unterscheiden keine Gross-/Kleinschreibung — der Vergleich hier auch nicht.
        return req.method === 'PUT' && req.path.toLowerCase().startsWith(DriveDateien.UPLOAD_PFAD);
    }

    /** Ein Body-Parser, der den Upload-Weg auslaesst. */
    static ohneRohUpload(parser: RequestHandler): RequestHandler {
        return (req: Request, res: Response, next: NextFunction) =>
            DateienRouteHandler.istRohUpload(req) ? next() : parser(req, res, next);
    }

    registerRoutes(app: Application): void {
        // Auch GET hinter dem Guard: eine fremde Seite soll die Drive-Liste nicht mit der Session ausloesen.
        const guard = (req: Request, res: Response, next: NextFunction) => {
            if (this.sameOrigin.allows(req)) return next();
            res.setHeader('Cache-Control', 'no-store');
            res.status(403).json({
                error: 'cross_origin_refused',
                error_description: 'This endpoint accepts requests from SlopDogs pages only.',
            });
        };
        app.get(API_ROUTE.dateien, guard, (req, res) => void this.mitNutzer(req, res, (u) => this.liste(req, res, u)));
        app.post(API_ROUTE.dateienHochladeAdresse, guard, (req, res) => void this.mitNutzer(req, res, (u) => this.adresse(req, res, u)));
        app.put(API_ROUTE.dateienHochladen, (req, res) => void this.hochladen(req, res));
        app.post(
            API_ROUTE.dateiFreigabe,
            guard,
            (req, res) =>
                void this.mitNutzer(req, res, async (u) =>
                    res.status(200).json({ ok: true, ...(await this.dateien.freigeben(u, String(req.params.id))) }),
                ),
        );
        app.delete(
            API_ROUTE.dateiFreigabe,
            guard,
            (req, res) =>
                void this.mitNutzer(req, res, async (u) =>
                    res.status(200).json({ ok: true, ...(await this.dateien.entziehen(u, String(req.params.id))) }),
                ),
        );
        app.delete(
            API_ROUTE.dateiById,
            guard,
            (req, res) =>
                void this.mitNutzer(req, res, async (u) => {
                    await this.dateien.loeschen(u, String(req.params.id));
                    res.status(200).json({ ok: true });
                }),
        );
    }

    private async liste(req: Request, res: Response, userId: string): Promise<void> {
        const seite = typeof req.query.seite === 'string' && req.query.seite ? req.query.seite : null;
        res.status(200).json({ ok: true, ...(await this.dateien.liste(userId, seite)) });
    }

    private async adresse(req: Request, res: Response, userId: string): Promise<void> {
        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
        const adresse = await this.dateien.hochladeAdresse(userId, {
            name: body.name,
            ersetzeId: body.ersetzeId,
            freigeben: body.freigeben,
        });
        res.status(200).json({ ok: true, ...adresse });
    }

    /**
     * PUT mit Einmal-Token: erst einen Upload-Platz fuer den Besitzer des Tokens belegen (bei 429 bleibt das Token
     * gueltig), dann einloesen, Groesse pruefen, Body als Strom an Drive (resumable).
     */
    private async hochladen(req: Request, res: Response): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        const token = String(req.params.token ?? '');
        const besitzer = this.dateien.tokens.besitzerVon(token);
        const frei = besitzer ? this.dateien.belegePlatz(besitzer) : null;
        if (besitzer && !frei) {
            res.setHeader('Retry-After', '5');
            this.beende(req, res, 429, DriveDateien.zuVieleUploads().toJSON());
            return;
        }
        try {
            const einloesung = this.dateien.tokens.einloesen(token, req.ctx?.user?.id ?? null);
            if (!einloesung.ok) {
                const status = einloesung.grund === 'fremder_nutzer' ? 403 : 404;
                this.beende(req, res, status, {
                    error: einloesung.grund,
                    error_description: 'Die Upload-Adresse gilt nicht (mehr) — bitte eine neue holen.',
                });
                return;
            }
            const laenge = Number(req.headers['content-length']);
            if (Number.isFinite(laenge) && laenge > this.dateien.maxBytes) {
                this.beende(req, res, 413, { error: 'zu_gross', error_description: `Hoechstens ${this.dateien.maxBytes} Bytes je Datei.` });
                return;
            }
            if (req.readableEnded) {
                // Ein Parser hat den Body schon gelesen (darf nicht passieren) — lieber nichts hochladen als eine leere Datei.
                this.beende(req, res, 400, { error: 'ungueltig', error_description: 'Der Upload-Body fehlt.' });
                return;
            }
            // Stehende Uploads (kein Byte in 30 s) brechen ab und geben ihren Platz frei.
            req.setTimeout(DateienRouteHandler.LEERLAUF_MS, () => req.destroy(new Error('upload_leerlauf')));
            const mimeType = String(req.headers['content-type'] ?? '') || 'application/octet-stream';
            const datei = await this.dateien.ladeHochStrom(einloesung.ziel, mimeType, DateienRouteHandler.strom(req));
            res.status(200).json({ ok: true, datei });
        } catch (err) {
            const fehler = DateiFehler.aus(err);
            if (fehler.code === 'drive_fehler' && !req.destroyed) console.warn(`[dateien] Upload gescheitert (${fehler.code})`);
            this.beende(req, res, fehler.status, fehler.toJSON());
        } finally {
            frei?.();
        }
    }

    /**
     * Der Body als Strom, der die Anfrage beim vorzeitigen Ende NICHT zerstoert — so kann noch eine Antwort (413) raus.
     * `destroyOnReturn: false` (Node >= 16.3).
     */
    private static strom(req: Request): AsyncIterable<Uint8Array> {
        return (req as unknown as Readable).iterator({ destroyOnReturn: false }) as AsyncIterable<Uint8Array>;
    }

    /**
     * Antwort senden. Liegt noch ungelesener Body an, wird er ZUERST verworfen — bis er endet, hoechstens 1 MB oder bis
     * 2 s nichts mehr kommt — und erst dann geantwortet. Wer antwortet und danach mit ungelesenen Daten schliesst,
     * loest einen Reset (RST) aus, und der Client verliert die schon gesendete Antwort (unter Windows sicher).
     * Ist danach noch Body offen, wird die Verbindung nach der Antwort getrennt.
     */
    private beende(req: Request, res: Response, status: number, body: Record<string, unknown>): void {
        if (res.headersSent || req.destroyed) {
            res.destroy();
            return;
        }
        if (req.readableEnded) {
            res.status(status).json(body);
            return;
        }
        let verworfen = 0;
        let fertig = false;
        let uhr: NodeJS.Timeout | undefined;
        const antworte = () => {
            if (fertig) return;
            fertig = true;
            clearTimeout(uhr);
            req.removeListener('data', weiter);
            if (req.destroyed) return;
            if (!req.readableEnded) {
                res.setHeader('Connection', 'close');
                res.once('finish', () => req.destroy());
            }
            res.status(status).json(body);
        };
        const still = () => {
            clearTimeout(uhr);
            uhr = setTimeout(antworte, DateienRouteHandler.NACHLAUF_MS);
            uhr.unref();
        };
        const weiter = (teil: Buffer) => {
            verworfen += teil.byteLength;
            if (verworfen > DateienRouteHandler.NACHLAUF_BYTES) antworte();
            else still();
        };
        req.on('data', weiter);
        req.once('end', antworte);
        req.once('close', () => clearTimeout(uhr));
        still();
        req.resume();
    }

    /** Angemeldet (echter Nutzer, nicht der Super-User ohne Nutzer), Fehler als DateiFehler-Antwort. */
    private async mitNutzer(req: Request, res: Response, tu: (userId: string) => Promise<unknown>): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        const userId = req.ctx?.user?.id;
        if (!userId) {
            sendLoginRequired(req, res, 'Login required for your files.');
            return;
        }
        try {
            await tu(userId);
        } catch (err) {
            const fehler = DateiFehler.aus(err);
            if (fehler.code === 'drive_fehler')
                console.warn(`[dateien] ${req.method} ${req.route?.path ?? ''} gescheitert (${fehler.code})`);
            if (!res.headersSent) res.status(fehler.status).json(fehler.toJSON());
        }
    }
}
