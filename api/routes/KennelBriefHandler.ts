// KennelBriefHandler — GET /api/kennels/:id/brief[?version=<GUID>] (0.12.0): der Brief einer Kennel-Version — task und
// die Notizen der Knoten (nodes[].comment) — ohne Lineage, Code oder Defaults. Ohne version der Kopf (ueber KennelKopf,
// genau eine Zeile), mit version genau diese Version derselben Lineage. Gate READ am KOPF der Lineage, nie an der alten
// Version; unbekannt, fremde Lineage und nicht lesbar geben dieselbe 404. Nicht im Topf der schweren Wege
// (server-app/heavyRequestLimiter.ts): der Weg liest hoechstens zwei Zeilen.
import type { Request, Response } from 'express';
import type { KennelController } from '../KennelController';
import { canRead } from '../../mcp/auth/visibility';
import { paramString } from '../utils/routeParams';
import { API_ROUTE } from './routeTable';

export class KennelBriefHandler {
    constructor(private readonly kennelsController: KennelController) {}

    registerRoutes(app: { get: (path: string, handler: (req: Request, res: Response) => void) => void }): void {
        app.get(API_ROUTE.kennelBrief, (req: Request, res: Response) => void this.handleGet(req, res));
    }

    private async handleGet(req: Request, res: Response): Promise<void> {
        const id = paramString(req.params.id);
        try {
            // Doppelt oder als Objekt gegeben ist `version` keine Versions-GUID — dieselbe 404 wie eine unbekannte.
            const roh = req.query.version;
            const lesbar = roh === undefined || typeof roh === 'string';
            const gefunden = lesbar ? await this.kennelsController.getBrief(id, roh || null) : null;
            if (!gefunden || !canRead(gefunden.kopf, req.ctx)) {
                res.status(404).json({ error: `Kennel ${id} not found` });
                return;
            }
            res.status(200).json({ ok: true, data: gefunden.brief });
        } catch (err) {
            console.error('[KennelBriefHandler]', err);
            res.status(500).json({ error: 'internal_error' });
        }
    }
}
