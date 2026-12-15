// Anmeldung als Baustein ueber REST:
//   GET    /api/anmeldungen          was die geladenen Base-Dogs verlangen, angemeldet mit Erfuellt-Stand (oeffentlich)
//   DELETE /api/verbindungen/google  Trennen: bei Google widerrufen, Zeile loeschen (auch POST, fuer Formulare)
//   GET    /api/verbindungen/google  Teil 7.9: Schreib-Stufe, Tageslimit und heutiger Verbrauch der eigenen Verbindung
//   PUT    /api/verbindungen/google  Teil 7.9: Stufe/Limit der eigenen Verbindung setzen (Same-Origin, angemeldet)
//   GET    /api/verbindungen/google/grenzen  Teil 8: Datei-Grenzen (groesste Datei, Besucher-Downloads je Tag) samt heute
//   PUT    /api/verbindungen/google/grenzen  Teil 8: Datei-Grenzen setzen (Same-Origin, angemeldet; auch ohne Verbindung)
// Nie ein Token, nie ein Refresh-Token in einer Antwort. VOR ConfigRouteHandler registrieren (`/api/:subpath`).
import { DateiGrenzenFehler, type DateiGrenzen } from '../../services/dateien/DateiGrenzen';
import type { Application, Request, Response } from 'express';
import type { AnmeldungsKatalog } from '../../services/anmeldungen/AnmeldungsKatalog';
import type { KeyStoreService } from '../../services/KeyStoreService';
import type { GoogleVerbindungen } from '../../services/verbindungen/GoogleVerbindungen';
import type { SameOriginGuard } from '../../mcp/auth/sameOriginGuard';
import { SchreibEinstellung } from '../../services/schreiben/SchreibEinstellung';
import { VerbindungsFehler } from '../../services/verbindungen/GoogleOAuth';
import { sendLoginRequired } from './ConfigRouteHandler';
import { API_ROUTE } from './routeTable';

export class VerbindungenRouteHandler {
    constructor(
        private readonly katalog: AnmeldungsKatalog,
        private readonly keyStore: KeyStoreService,
        private readonly google: GoogleVerbindungen,
        private readonly sameOrigin: SameOriginGuard,
        /** Teil 8 (Punkt 4): die Datei-Grenzen des angemeldeten Nutzers (lesen, setzen). Ohne: keine. */
        private readonly grenzen: DateiGrenzen | null = null,
    ) {}

    registerRoutes(app: Application): void {
        app.get(API_ROUTE.anmeldungen, (req: Request, res: Response) => void this.handleAnmeldungen(req, res));
        const guard = this.sameOrigin.middleware();
        app.delete(API_ROUTE.verbindungGoogle, guard, (req: Request, res: Response) => void this.handleTrennen(req, res));
        app.post(API_ROUTE.verbindungGoogle, guard, (req: Request, res: Response) => void this.handleTrennen(req, res));
        app.get(API_ROUTE.verbindungGoogle, (req: Request, res: Response) => void this.handleSchreibStand(req, res));
        app.put(API_ROUTE.verbindungGoogle, guard, (req: Request, res: Response) => void this.handleSchreiben(req, res));
        app.get(API_ROUTE.verbindungGoogleGrenzen, (req: Request, res: Response) => void this.handleGrenzenStand(req, res));
        app.put(API_ROUTE.verbindungGoogleGrenzen, guard, (req: Request, res: Response) => void this.handleGrenzenSetzen(req, res));
    }

    /** Teil 8: die Datei-Grenzen des eigenen Kontos samt heutigem Stand. Unabhaengig von einer Google-Verbindung. */
    private async handleGrenzenStand(req: Request, res: Response): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        const userId = req.ctx?.user?.id;
        if (!userId) {
            sendLoginRequired(req, res, 'Login required to see your file limits.');
            return;
        }
        if (!this.grenzen) {
            res.status(503).json({ error: 'grenzen_aus', error_description: 'File limits are not available on this server.' });
            return;
        }
        try {
            res.status(200).json({ ok: true, ...(await this.grenzen.stand(userId)) });
        } catch (err) {
            console.error('[VerbindungenRouteHandler] grenzenStand:', (err as Error)?.name ?? 'Error');
            res.status(500).json({ error: 'internal_error' });
        }
    }

    /** Teil 8: groesste Datei und Besucher-Downloads je Tag des EIGENEN Kontos setzen (die userId kommt nie aus dem Body). */
    private async handleGrenzenSetzen(req: Request, res: Response): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        const userId = req.ctx?.user?.id;
        if (!userId) {
            sendLoginRequired(req, res, 'Login required to change your file limits.');
            return;
        }
        if (!this.grenzen) {
            res.status(503).json({ error: 'grenzen_aus', error_description: 'File limits are not available on this server.' });
            return;
        }
        try {
            await this.grenzen.setze(userId, req.body);
            res.status(200).json({ ok: true, ...(await this.grenzen.stand(userId)) });
        } catch (err) {
            if (err instanceof DateiGrenzenFehler) {
                res.status(err.status).json({ error: err.code, error_description: err.message });
                return;
            }
            console.error('[VerbindungenRouteHandler] grenzenSetzen:', (err as Error)?.name ?? 'Error');
            res.status(500).json({ error: 'internal_error' });
        }
    }

    /** Teil 7.9: der Schreib-Stand der eigenen Verbindung (nie ein Token). Ohne Verbindung `verbunden: false`. */
    private async handleSchreibStand(req: Request, res: Response): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        const userId = req.ctx?.user?.id;
        if (!userId) {
            sendLoginRequired(req, res, 'Login required to see your connection.');
            return;
        }
        try {
            const stand = await this.google.schreibStand(userId);
            res.status(200).json({ ok: true, verbunden: !!stand, ...(stand ? SchreibEinstellung.sicht(stand) : {}) });
        } catch (err) {
            console.error('[VerbindungenRouteHandler] schreibStand:', (err as Error)?.name ?? 'Error');
            res.status(500).json({ error: 'internal_error' });
        }
    }

    /** Teil 7.9: Stufe (aus | nur_ich | auch_andere) und Tageslimit der EIGENEN Verbindung setzen. */
    private async handleSchreiben(req: Request, res: Response): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        const userId = req.ctx?.user?.id;
        if (!userId) {
            sendLoginRequired(req, res, 'Login required to change your connection.');
            return;
        }
        try {
            const eingabe = SchreibEinstellung.parse(req.body);
            const stand = await this.google.setzeSchreiben(userId, eingabe);
            if (!stand) {
                res.status(409).json({ error: 'nicht_verbunden', error_description: 'No Google connection — connect first.' });
                return;
            }
            res.status(200).json({ ok: true, verbunden: true, ...SchreibEinstellung.sicht(stand) });
        } catch (err) {
            if (err instanceof VerbindungsFehler) {
                res.status(err.status).json({ error: err.code, error_description: err.message });
                return;
            }
            console.error('[VerbindungenRouteHandler] schreiben:', (err as Error)?.name ?? 'Error');
            res.status(500).json({ error: 'internal_error' });
        }
    }

    private async handleAnmeldungen(req: Request, res: Response): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        try {
            const userId = req.ctx?.user?.id ?? null;
            const auskunft = await this.katalog.auskunftFuer(userId, {
                keyStore: this.keyStore,
                keyOwner: userId ? this.keyStore.identityOf(req.ctx) : null,
                google: this.google,
            });
            res.status(200).json({ ok: true, ...auskunft });
        } catch (err) {
            console.error('[VerbindungenRouteHandler] anmeldungen:', (err as Error)?.name ?? 'Error');
            res.status(500).json({ error: 'internal_error' });
        }
    }

    private async handleTrennen(req: Request, res: Response): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        const userId = req.ctx?.user?.id;
        if (!userId) {
            sendLoginRequired(req, res, 'Login required to disconnect a service.');
            return;
        }
        try {
            const { geloescht, widerrufen } = await this.google.trenne(userId);
            res.status(200).json({ ok: true, geloescht, widerrufen });
        } catch (err) {
            console.error('[VerbindungenRouteHandler] trennen:', (err as Error)?.name ?? 'Error');
            res.status(500).json({ error: 'internal_error' });
        }
    }
}
