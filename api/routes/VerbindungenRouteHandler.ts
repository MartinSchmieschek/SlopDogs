// Anmeldung als Baustein ueber REST:
//   GET    /api/anmeldungen          was die geladenen Base-Dogs verlangen, angemeldet mit Erfuellt-Stand (oeffentlich)
//   DELETE /api/verbindungen/google  Trennen: bei Google widerrufen, Zeile loeschen (auch POST, fuer Formulare)
// Nie ein Token, nie ein Refresh-Token in einer Antwort. VOR ConfigRouteHandler registrieren (`/api/:subpath`).
import type { Application, Request, Response } from 'express';
import type { AnmeldungsKatalog } from '../../services/anmeldungen/AnmeldungsKatalog';
import type { KeyStoreService } from '../../services/KeyStoreService';
import type { GoogleVerbindungen } from '../../services/verbindungen/GoogleVerbindungen';
import type { SameOriginGuard } from '../../mcp/auth/sameOriginGuard';
import { sendLoginRequired } from './ConfigRouteHandler';
import { API_ROUTE } from './routeTable';

export class VerbindungenRouteHandler {
    constructor(
        private readonly katalog: AnmeldungsKatalog,
        private readonly keyStore: KeyStoreService,
        private readonly google: GoogleVerbindungen,
        private readonly sameOrigin: SameOriginGuard,
    ) {}

    registerRoutes(app: Application): void {
        app.get(API_ROUTE.anmeldungen, (req: Request, res: Response) => void this.handleAnmeldungen(req, res));
        const guard = this.sameOrigin.middleware();
        app.delete(API_ROUTE.verbindungGoogle, guard, (req: Request, res: Response) => void this.handleTrennen(req, res));
        app.post(API_ROUTE.verbindungGoogle, guard, (req: Request, res: Response) => void this.handleTrennen(req, res));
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
