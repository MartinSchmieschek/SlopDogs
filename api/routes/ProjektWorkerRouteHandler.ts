// Worker eines Projekts (ProjektWorkerDienst) ueber HTTP:
//
//   /api/projekt-worker/verwaltung/:pid[/:wid[/code]]   der Besitzer, nur mit der Browser-Sitzung einer eigenen Seite: ein Code gibt
//                                                       das Projekt weiter, darum weder Bearer-Token noch MCP.
//   /api/projekt-worker/anmelden                        Code → Schluessel, gedrosselt je Client-Adresse
//   /api/projekt-worker/{naechste,verlaengern,zurueckgeben,liefern,lesen}   mit Kopfzeile X-SlopDogs-Worker: <Schluessel>
//   /api/projekt-worker/programm.mjs                    das Worker-Programm (oeffentlich, keine Geheimnisse)
//
// Der Schluessel steht nur in der Kopfzeile, nie in Pfad oder Query (Logs). Die Sitzung oder ein Bearer-Token zaehlt auf den
// Worker-Wegen nichts, der Schluessel nichts auf allen anderen Wegen des Servers.
import type { Application, Request, RequestHandler, Response } from 'express';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { SameOriginGuard } from '../../mcp/auth/sameOriginGuard';
import type { ProjektWorkerDienst, WorkerErgebnis } from '../../services/projekte/ProjektWorkerDienst';

const BASIS = '/api/projekt-worker';
export const WORKER_KOPF = 'x-slopdogs-worker';
const STATUS: Readonly<Record<string, number>> = {
    keine_rechte: 403,
    nicht_gefunden: 404,
    ungueltig: 400,
    zu_viele: 409,
    konflikt: 409,
    code_ungueltig: 401,
    schluessel_ungueltig: 401,
};

export class ProjektWorkerRouteHandler {
    constructor(
        private readonly dienst: ProjektWorkerDienst,
        private readonly sameOrigin: SameOriginGuard,
        private readonly wurzel: string,
    ) {}

    registerRoutes(app: Application): void {
        const verwaltung = `${BASIS}/verwaltung/:pid`;
        app.get(
            verwaltung,
            this.alsBesitzer((n, r) => this.dienst.liste(n, r.params.pid)),
        );
        app.post(
            verwaltung,
            this.alsBesitzer((n, r) => this.dienst.eintragen(n, r.params.pid, r.body)),
        );
        app.put(
            `${verwaltung}/:wid`,
            this.alsBesitzer((n, r) => this.dienst.aendern(n, r.params.pid, r.params.wid, r.body)),
        );
        app.post(
            `${verwaltung}/:wid/code`,
            this.alsBesitzer((n, r) => this.dienst.neuerCode(n, r.params.pid, r.params.wid)),
        );
        app.delete(
            `${verwaltung}/:wid`,
            this.alsBesitzer((n, r) => this.dienst.entfernen(n, r.params.pid, r.params.wid)),
        );

        // Hinter einem Proxy kann `req.ip` fuer viele Clients gleich sein: die Grenze je Adresse ist darum weit, die enge gilt je Schluessel.
        const jeAdresse = (req: Request): string => ipKeyGenerator(req.ip ?? '');
        const jeSchluessel = (req: Request): string =>
            createHash('sha256')
                .update(req.header(WORKER_KOPF) ?? '')
                .digest('hex');
        const drossel = (max: number, je: (req: Request) => string): RequestHandler =>
            rateLimit({
                windowMs: 60_000,
                limit: max,
                standardHeaders: true,
                legacyHeaders: false,
                keyGenerator: je,
                message: { fehler: 'zu_viele', text: 'Too many requests. Wait a minute.' },
            });
        app.post(
            `${BASIS}/anmelden`,
            drossel(30, jeAdresse),
            this.antworte((r) => this.dienst.anmelden(r.body?.code)),
        );
        const arbeit = [drossel(1200, jeAdresse), drossel(120, jeSchluessel)];
        const schluessel = (r: Request): string | undefined => r.header(WORKER_KOPF);
        app.post(
            `${BASIS}/naechste`,
            ...arbeit,
            this.antworte((r) => this.dienst.naechste(schluessel(r))),
        );
        app.post(
            `${BASIS}/verlaengern`,
            ...arbeit,
            this.antworte((r) => this.dienst.verlaengern(schluessel(r))),
        );
        app.post(
            `${BASIS}/zurueckgeben`,
            ...arbeit,
            this.antworte((r) => this.dienst.zurueckgeben(schluessel(r))),
        );
        app.post(
            `${BASIS}/liefern`,
            ...arbeit,
            this.antworte((r) => this.dienst.liefern(schluessel(r), r.body)),
        );
        app.post(
            `${BASIS}/lesen`,
            ...arbeit,
            this.antworte((r) => this.dienst.lesen(schluessel(r), r.body)),
        );

        // Gebaut liegt der Server unter dist/, das Programm daneben (wie bei expressPaths).
        const programm =
            [this.wurzel, path.join(this.wurzel, '..')]
                .map((d) => path.join(d, 'worker', 'slopdogs-worker.mjs'))
                .find((p) => fs.existsSync(p)) ?? '';
        app.get(`${BASIS}/programm.mjs`, drossel(120, jeAdresse), (_req, res) => {
            fs.readFile(programm, 'utf8', (err, text) => {
                if (err)
                    return void res.status(404).json({ fehler: 'nicht_gefunden', text: 'The worker program is missing on this server.' });
                res.setHeader('Cache-Control', 'no-cache');
                res.type('text/javascript').send(text);
            });
        });
    }

    /** Nur die Browser-Sitzung (lokal: der eine lokale Nutzer) von einer eigenen Seite. */
    private alsBesitzer(tun: (nutzerId: string, req: Request) => Promise<WorkerErgebnis<unknown>>): RequestHandler {
        const antworte = this.antworte((req) => tun(req.ctx!.user!.id, req));
        return (req, res, next) => {
            const nein = (status: number, fehler: string, text: string): void => {
                res.setHeader('Cache-Control', 'no-store');
                res.status(status).json({ fehler, text });
            };
            if (!this.sameOrigin.allows(req))
                return nein(403, 'cross_origin_refused', 'This endpoint accepts requests from SlopDogs pages only.');
            if (!req.ctx?.user?.id) return nein(401, 'anmeldung_noetig', 'Sign in first.');
            if (req.ctx.via !== 'session' && req.ctx.via !== 'local')
                return nein(403, 'sitzung_noetig', 'Workers are managed on the website, not with a token.');
            return antworte(req, res, next);
        };
    }

    private antworte(tun: (req: Request) => Promise<WorkerErgebnis<unknown>>): RequestHandler {
        return (req: Request, res: Response) => {
            res.setHeader('Cache-Control', 'no-store');
            tun(req)
                .then((e) =>
                    e.ok
                        ? res.status(200).json({ daten: e.daten })
                        : res.status(STATUS[e.fehler] ?? 400).json({ fehler: e.fehler, text: e.text }),
                )
                .catch((err: unknown) => {
                    // Nur der Name: die Nachricht der Datenbank kann Werte tragen.
                    console.warn(`[projekt-worker] ${req.method} scheiterte (${(err as Error)?.name ?? 'Fehler'})`);
                    if (!res.headersSent) res.status(500).json({ fehler: 'fehler', text: 'The request could not be completed.' });
                });
        };
    }
}
