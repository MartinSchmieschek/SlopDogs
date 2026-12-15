// Routen und Kurzwege der Plugins (Teil 7.8) — aus der PluginRegistry, nicht aus der Routentabelle.
//
//   /api/<plugin><pfad>   je PluginRoute; VOR ConfigRouteHandler (`/api/:subpath`) registrieren.
//     - Same-Origin-Schutz (403 cross_origin_refused) fuer jede Route ausser `anmeldung: 'frei'` + `roh` (Upload mit
//       Einmal-Token, z. B. curl aus einem Agenten) — auch GET: eine fremde Seite soll nichts mit der Session ausloesen.
//     - `anmeldung: 'pflicht'`: ohne echten Nutzer 401 (wie sendLoginRequired), bevor das Plugin laeuft.
//     - JSON-Koerper vom Parser der App; `roh`: der Parser laesst die Anfrage aus (`ohneRoh`), das Plugin liest den Strom.
//       Antwortet es, bevor der Koerper gelesen ist (413, 429, 404), wird der Rest zuerst verworfen (hoechstens 1 MB oder
//       2 s Stille) — sonst verliert der Client die Antwort durch einen Reset; ist danach noch etwas offen, Verbindung zu.
//     - Antwort: Status, JSON, Kopfzeilen des Plugins (ohne Set-Cookie und Rahmen-Kopfzeilen); Standard `no-store`.
//   /<praefix>/:id        Kurzweg (GET/HEAD): 308 auf `ziel(id)` nur, wenn `idMuster` die ganze ID trifft UND der
//                         System-Kennel des Plugins existiert und niemandem gehoert (SystemKennels.istSystemKennel) — sonst
//                         404. Mit `Access-Control-Allow-Origin: *` und `Cross-Origin-Resource-Policy: cross-origin`: ein
//                         `fetch` (mode cors) oder `<img src>` auf fremden Seiten folgt der Umleitung; die Zielantwort
//                         (Datei-Auslieferung unter /k/) erlaubt CORS ebenso.
//   Wirft das Schreiben der Antwort (eine Kopfzeile mit ungueltigem Zeichen, JSON mit BigInt oder einem Zyklus), antwortet
//   der Handler 500 — sind die Kopfzeilen schon hinaus, wird die Verbindung geschlossen. Keine Anfrage bleibt haengen (N6).
import type { Application, NextFunction, Request, RequestHandler, Response } from 'express';
import type { Readable } from 'stream';
import type { PluginAnfrage, PluginAntwort, PluginKurzweg, PluginRoute, PluginSystemKennel } from '@martinschmieschek/slopdogs-core';
import type { SameOriginGuard } from '../../mcp/auth/sameOriginGuard';
import type { PluginRegistry, RegistriertesPlugin } from '../../services/plugins/PluginRegistry';
import type { SystemKennels } from '../../services/plugins/SystemKennels';
import { sendLoginRequired } from './ConfigRouteHandler';

/** Eine montierte Route: Express-Pfad und das Muster fuer die Parser-Ausnahme. */
interface Montiert {
    plugin: RegistriertesPlugin;
    route: PluginRoute;
    pfad: string;
    muster: RegExp;
}

export class PluginRouteHandler {
    /** Vor einer fruehen Antwort wird noch so viel Koerper verworfen, dann zu. */
    static readonly NACHLAUF_BYTES = 1024 * 1024;
    /** ... oder bis so lange nichts mehr kommt. */
    static readonly NACHLAUF_MS = 2_000;
    /** Die 308 eines Kurzwegs darf kurz gecacht werden (das Ziel entscheidet selbst). */
    static readonly KURZWEG_CACHE_CONTROL = 'public, max-age=300';
    /** Kopfzeilen, die ein Plugin nie setzt. */
    private static readonly GESPERRTE_KOEPFE = new Set([
        'set-cookie',
        'content-length',
        'content-type',
        'transfer-encoding',
        'connection',
        'location',
        'content-security-policy',
        'access-control-allow-origin',
        'access-control-allow-credentials',
    ]);
    private static readonly KOPF_NAME_RX = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;

    private readonly montiert: Montiert[];

    constructor(
        private readonly registry: PluginRegistry,
        private readonly sameOrigin: SameOriginGuard,
        /** Fuer den Kurzweg; ohne: jeder Kurzweg antwortet 404. */
        private readonly systemKennels: SystemKennels | null,
    ) {
        this.montiert = registry.eintraege.flatMap((plugin) =>
            plugin.routen.map((route) => {
                const pfad = `/api/${plugin.name}${route.pfad}`;
                return { plugin, route, pfad, muster: PluginRouteHandler.muster(pfad) };
            }),
        );
    }

    /** Express-Muster → RegExp fuer die Parser-Ausnahme (Express unterscheidet Gross/Klein nicht, das Muster auch nicht). */
    private static muster(pfad: string): RegExp {
        const teile = pfad
            .split('/')
            .slice(1)
            .map((s) => (s.startsWith(':') ? '[^/]+' : s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        return new RegExp(`^/${teile.join('/')}/?$`, 'i');
    }

    /** Traegt diese Anfrage einen rohen Koerper fuer ein Plugin (Upload)? Dann parst ihn kein Body-Parser. */
    istRoh(req: Request): boolean {
        const methode = req.method.toUpperCase();
        return this.montiert.some((m) => m.route.roh === true && m.route.methode === methode && m.muster.test(req.path));
    }

    /** Ein Body-Parser, der die Roh-Routen der Plugins auslaesst. */
    ohneRoh(parser: RequestHandler): RequestHandler {
        return (req: Request, res: Response, next: NextFunction) => (this.istRoh(req) ? next() : parser(req, res, next));
    }

    /** Ist das der Pfad eines Kurzwegs (`/<praefix>/…`)? Fuer die CORS-Kopfzeilen. */
    istKurzweg(path: string): boolean {
        const p = path.toLowerCase();
        return this.registry.kurzwege().some(({ kurzweg }) => p.startsWith(`/${kurzweg.praefix}/`));
    }

    registerRoutes(app: Application): void {
        const guard = (req: Request, res: Response, next: NextFunction): void => {
            if (this.sameOrigin.allows(req)) return next();
            res.setHeader('Cache-Control', 'no-store');
            this.beende(req, res, () =>
                res
                    .status(403)
                    .json({ error: 'cross_origin_refused', error_description: 'This endpoint accepts requests from SlopDogs pages only.' }),
            );
        };
        for (const m of this.montiert) {
            const kette: RequestHandler[] = [];
            if (!(m.route.anmeldung === 'frei' && m.route.roh === true)) kette.push(guard);
            kette.push((req, res) => {
                this.behandle(m, req, res).catch((err: unknown) =>
                    this.notfall(req, res, err, `${m.plugin.name} ${m.route.methode} ${m.route.pfad || '/'}`),
                );
            });
            const methode = m.route.methode.toLowerCase() as 'get' | 'post' | 'put' | 'delete';
            app[methode](m.pfad, ...kette);
        }
        for (const { kurzweg, systemKennel } of this.registry.kurzwege()) {
            const pfad = `/${kurzweg.praefix}/:id`;
            const kurz = (req: Request, res: Response): void => {
                this.kurzweg(kurzweg, systemKennel, req, res).catch((err: unknown) =>
                    this.notfall(req, res, err, `Kurzweg /${kurzweg.praefix}/`),
                );
            };
            app.head(pfad, kurz);
            app.get(pfad, kurz);
        }
    }

    /**
     * Ein Fehler beim Antworten (N6): 500 als JSON, wenn noch nichts gesendet ist — sonst (oder scheitert auch das) wird die
     * Verbindung geschlossen. Im Log nur der Name des Fehlers, nie seine Nachricht (sie kann Werte des Plugins tragen).
     */
    private notfall(req: Request, res: Response, err: unknown, wo: string): void {
        console.warn(`[plugins] ${wo}: Antwort scheiterte (${(err as Error)?.name ?? 'Fehler'})`);
        if (res.headersSent || res.writableEnded || PluginRouteHandler.weg(req, res)) {
            if (!res.writableEnded) res.destroy();
            return;
        }
        try {
            res.setHeader('Cache-Control', 'no-store');
            res.status(500).json({ error: 'plugin_fehler', error_description: 'The request could not be completed.' });
        } catch {
            res.destroy();
        }
    }

    // --- Routen ---

    private async behandle(m: Montiert, req: Request, res: Response): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        const nutzerId = PluginRouteHandler.nutzerVon(req);
        if (m.route.anmeldung === 'pflicht' && !nutzerId) {
            this.beende(req, res, () => sendLoginRequired(req, res, 'Login required.'));
            return;
        }
        const ende = new AbortController();
        const weg = (): void => {
            if (!res.writableFinished) ende.abort();
        };
        res.once('close', weg);
        let antwort: PluginAntwort;
        try {
            antwort = await m.route.behandle(this.anfrage(m, req, nutzerId, ende.signal));
        } catch (err) {
            console.warn(
                `[plugins] ${m.plugin.name}: ${m.route.methode} ${m.route.pfad || '/'} scheiterte (${(err as Error)?.name ?? 'Fehler'})`,
            );
            antwort = { status: 500, json: { error: 'plugin_fehler', error_description: 'The request could not be completed.' } };
        }
        if (res.headersSent || PluginRouteHandler.weg(req, res)) {
            if (!res.writableEnded) res.destroy();
            return;
        }
        const status = Number.isInteger(antwort?.status) && antwort.status >= 200 && antwort.status <= 599 ? antwort.status : 500;
        for (const [name, wert] of Object.entries(antwort?.kopf ?? {})) {
            if (!PluginRouteHandler.KOPF_NAME_RX.test(name) || PluginRouteHandler.GESPERRTE_KOEPFE.has(name.toLowerCase())) continue;
            if (typeof wert !== 'string' || /[\r\n\0]/.test(wert)) continue;
            res.setHeader(name, wert);
        }
        const json = antwort?.json === undefined ? null : antwort.json;
        this.beende(req, res, () => res.status(status).json(json));
    }

    private anfrage(m: Montiert, req: Request, nutzerId: string | null, signal: AbortSignal): PluginAnfrage {
        const params: Record<string, string> = Object.create(null) as Record<string, string>;
        for (const [k, v] of Object.entries(req.params ?? {})) if (typeof v === 'string') params[k] = v;
        const query: Record<string, string> = Object.create(null) as Record<string, string>;
        for (const [k, v] of Object.entries((req.query ?? {}) as Record<string, unknown>)) {
            const wert = Array.isArray(v) ? v.find((x) => typeof x === 'string') : v;
            if (typeof wert === 'string') query[k] = wert;
        }
        const roh = m.route.roh === true && !req.readableEnded ? PluginRouteHandler.strom(req) : null;
        return Object.freeze({
            params: Object.freeze(params),
            query: Object.freeze(query),
            body: m.route.roh === true ? null : (req.body ?? null),
            nutzerId,
            roh,
            kopf: (name: string) => {
                const v = req.headers[String(name).toLowerCase()];
                return typeof v === 'string' ? v : Array.isArray(v) ? v.join(', ') : undefined;
            },
            signal,
        });
    }

    /** Ein echter Nutzer (Sitzung, OAuth, Token) — nicht der Super-User ohne Nutzer, keine Dog-Identitaet. */
    private static nutzerVon(req: Request): string | null {
        const id = req.ctx?.user?.id;
        return typeof id === 'string' && id.length > 0 && !id.includes(':dog:') ? id : null;
    }

    /**
     * Der Koerper als Strom, der die Anfrage beim vorzeitigen Ende NICHT zerstoert — so kann noch eine Antwort (413)
     * hinaus. `destroyOnReturn: false` (Node >= 16.3).
     */
    private static strom(req: Request): AsyncIterable<Uint8Array> {
        return (req as unknown as Readable).iterator({ destroyOnReturn: false }) as AsyncIterable<Uint8Array>;
    }

    /**
     * Antwort schreiben (`schreibe`). Liegt noch ungelesener Koerper an, wird er ZUERST verworfen — bis er endet, hoechstens
     * 1 MB oder bis 2 s nichts mehr kommt. Wer antwortet und danach mit ungelesenen Daten schliesst, loest einen Reset
     * aus, und der Client verliert die schon gesendete Antwort. Ist danach noch Koerper offen, geht die Verbindung zu.
     */
    private beende(req: Request, res: Response, schreibe: () => void): void {
        if (res.headersSent || PluginRouteHandler.weg(req, res)) {
            if (!res.writableEnded) res.destroy();
            return;
        }
        if (req.readableEnded || PluginRouteHandler.ohneKoerper(req)) {
            schreibe();
            return;
        }
        // Spaeter, aus einem Ereignis heraus: ein Wurf dort waere unbehandelt (Prozess) — hier abfangen (N6).
        const sicher = (): void => {
            try {
                schreibe();
            } catch (err) {
                this.notfall(req, res, err, 'Antwort nach dem Nachlauf');
            }
        };
        let verworfen = 0;
        let fertig = false;
        let uhr: NodeJS.Timeout | undefined;
        const antworte = (): void => {
            if (fertig) return;
            fertig = true;
            clearTimeout(uhr);
            req.removeListener('data', weiter);
            if (PluginRouteHandler.weg(req, res)) return;
            if (!req.readableEnded) {
                res.setHeader('Connection', 'close');
                res.once('finish', () => req.destroy());
            }
            sicher();
        };
        const still = (): void => {
            clearTimeout(uhr);
            uhr = setTimeout(antworte, PluginRouteHandler.NACHLAUF_MS);
            uhr.unref();
        };
        const weiter = (teil: Buffer): void => {
            verworfen += teil.byteLength;
            if (verworfen > PluginRouteHandler.NACHLAUF_BYTES) antworte();
            else still();
        };
        req.on('data', weiter);
        req.once('end', antworte);
        req.once('close', () => clearTimeout(uhr));
        still();
        req.resume();
    }

    /**
     * Ist der Client weg? Nicht `req.destroyed`: eine ganz gelesene Anfrage (JSON-Parser) wird von Node selbst zerstoert
     * (autoDestroy), obwohl die Verbindung noch offen ist und die Antwort ankommt.
     */
    private static weg(req: Request, res: Response): boolean {
        return res.destroyed || req.socket?.destroyed === true;
    }

    /** Eine Anfrage ohne Koerper (GET, HEAD, Content-Length 0 ohne Chunking) — nichts zu verwerfen. */
    private static ohneKoerper(req: Request): boolean {
        if (req.headers['transfer-encoding']) return false;
        const laenge = req.headers['content-length'];
        return laenge === undefined || laenge === '0';
    }

    // --- Kurzweg ---

    private async kurzweg(kurzweg: PluginKurzweg, kennel: PluginSystemKennel | null, req: Request, res: Response): Promise<void> {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        const id = String(req.params.id ?? '');
        const ziel = await this.zielVon(kurzweg, kennel, id);
        if (res.headersSent || res.destroyed) return;
        if (!ziel) {
            res.setHeader('Cache-Control', 'no-store');
            res.status(404).type('text/plain').send('Nicht gefunden.');
            return;
        }
        res.setHeader('Cache-Control', PluginRouteHandler.KURZWEG_CACHE_CONTROL);
        res.setHeader('Location', ziel);
        res.status(308).end();
    }

    /** Das Ziel der Umleitung, oder null (ID passt nicht, kein System-Kennel, Ziel nicht unter dessen /k/-Adresse). */
    private async zielVon(kurzweg: PluginKurzweg, kennel: PluginSystemKennel | null, id: string): Promise<string | null> {
        if (!id || id.length > 512) return null;
        const muster = new RegExp(kurzweg.idMuster.source, kurzweg.idMuster.flags.replace(/[gy]/g, ''));
        const treffer = muster.exec(id);
        if (!treffer || treffer[0] !== id) return null;
        if (!kennel || !this.systemKennels || !(await this.systemKennels.istSystemKennel(kennel.id))) return null;
        let ziel: unknown;
        try {
            ziel = kurzweg.ziel(id);
        } catch {
            return null;
        }
        const basis = `/k/${kennel.id}`;
        if (typeof ziel !== 'string' || /[\r\n\0\\]/.test(ziel) || ziel.includes('//')) return null;
        if (ziel !== basis && !ziel.startsWith(`${basis}?`) && !ziel.startsWith(`${basis}/`)) return null;
        return ziel;
    }
}
