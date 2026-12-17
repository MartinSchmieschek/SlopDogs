// Routen der Plugins (Teil 7.8) — aus der PluginRegistry, nicht aus der Routentabelle.
//
//   /api/<plugin><pfad>   je PluginRoute; VOR ConfigRouteHandler (`/api/:subpath`) registrieren.
//     - Same-Origin-Schutz (403 cross_origin_refused) fuer jede Route ausser `anmeldung: 'frei'` + `roh` (Upload mit
//       Einmal-Token, z. B. curl aus einem Agenten) — auch GET: eine fremde Seite soll nichts mit der Session ausloesen.
//     - `anmeldung: 'pflicht'`: ohne echten Nutzer 401 (wie sendLoginRequired), bevor das Plugin laeuft.
//     - JSON-Koerper vom Parser der App; `roh`: der Parser laesst die Anfrage aus (`ohneRoh`), das Plugin liest den Strom.
//       Antwortet es, bevor der Koerper gelesen ist (413, 429, 404), wird der Rest zuerst verworfen (hoechstens 1 MB oder
//       2 s Stille) — sonst verliert der Client die Antwort durch einen Reset; ist danach noch etwas offen, Verbindung zu.
//     - core 0.3.9 `quelle`: die Client-Adresse (`req.ip` hinter TRUST_PROXY_HOPS, IPv6 als /56 wie RunSource) als
//       Schluessel fuer Drosseln des Plugins (z. B. vor der Secret-Pruefung eines Webhooks).
//     - Antwort: Status, JSON, Kopfzeilen des Plugins (ohne Set-Cookie und Rahmen-Kopfzeilen); Standard `no-store`.
//     - core 0.3.9 `seite` (html, javascript, css): statt JSON eine Seite des Plugins. Typ und CSP setzt der Server, nie das
//       Plugin: nur Skripte, Styles, Bilder und Verbindungen vom eigenen Origin, keine Inline-Skripte, kein Einbetten,
//       keine Formular-Ziele. Hoechstens 256 KB.
//   Wirft das Schreiben der Antwort (eine Kopfzeile mit ungueltigem Zeichen, JSON mit BigInt oder einem Zyklus), antwortet
//   der Handler 500 — sind die Kopfzeilen schon hinaus, wird die Verbindung geschlossen. Keine Anfrage bleibt haengen (N6).
import type { Application, NextFunction, Request, RequestHandler, Response } from 'express';
import type { Readable } from 'stream';
import { ipKeyGenerator } from 'express-rate-limit';
import type { PluginAnfrage, PluginAntwort, PluginRoute } from '@martinschmieschek/slopdogs-core';
import type { SameOriginGuard } from '../../mcp/auth/sameOriginGuard';
import type { PluginRegistry, RegistriertesPlugin } from '../../services/plugins/PluginRegistry';
import { sendLoginRequired } from './ConfigRouteHandler';
import { SecurityHeaders } from '../../server-app/SecurityHeaders';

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
    /** core 0.3.9: groesste Seite eines Plugins. */
    static readonly SEITE_MAX_BYTES = 256 * 1024;
    /** Eine Seite mit Kennel-Inhalt (Shell): das HTML des Kennels steht maskiert darin (bis ~6x so gross), darum weiter. */
    static readonly KENNEL_INHALT_MAX_BYTES = 24 * 1024 * 1024;
    /** core 0.3.9: die CSP jeder Plugin-Seite — fremde Inhalte und Inline-Code laufen nicht. */
    static readonly SEITEN_CSP =
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; " +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
    private static readonly SEITEN_TYPEN: Readonly<Record<string, string>> = {
        html: 'text/html; charset=utf-8',
        javascript: 'text/javascript; charset=utf-8',
        css: 'text/css; charset=utf-8',
    };

    private readonly montiert: Montiert[];

    constructor(
        private readonly registry: PluginRegistry,
        private readonly sameOrigin: SameOriginGuard,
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

    /** Routen unter `/intern/` (Plugin-Pfad) sind Seiten, die der Server an anderer Stelle selbst ausliefert. */
    static istIntern(pfad: string): boolean {
        return pfad === '/intern' || pfad.startsWith('/intern/');
    }

    /**
     * Die interne Seiten-Route eines Plugins im Auftrag des Servers ausliefern (z. B. die Shell unter `/k/<id>`): ruft die Route
     * `pfad` (Muster, z. B. `/intern/seite/:kennelId`) mit `params` und schreibt ihre Seite mit der strengen Seiten-CSP.
     * Gibt `false`, ohne etwas zu schreiben, wenn es die Route nicht gibt oder sie keine Seite mit Status 200 liefert —
     * dann antwortet der Aufrufer wie sonst. Die Antwort ist `no-store`; die Sandbox von `/k/` setzt der Aufrufer ab
     * (`SecurityHeaders.trustKennelPage`).
     * `pruefe` (B6, Nira 5): nimmt der Aufrufer diese Antwort an (z. B. passende Protokollnummer)? Gefragt wird vor jeder Kopfzeile;
     * nein oder ein Wurf = `false` ohne Schreiben.
     */
    async liefereSeite(
        pluginName: string,
        pfad: string,
        params: Readonly<Record<string, string>>,
        req: Request,
        res: Response,
        body?: unknown,
        pruefe?: (antwort: PluginAntwort) => boolean,
    ): Promise<boolean> {
        const m = this.montiert.find(
            (x) => x.plugin.name === pluginName && x.route.pfad === pfad && PluginRouteHandler.istIntern(x.route.pfad),
        );
        if (!m) return false;
        let antwort: PluginAntwort;
        try {
            antwort = await m.route.behandle(
                this.anfrage(m, req, PluginRouteHandler.nutzerVon(req), new AbortController().signal, params, body),
            );
        } catch {
            return false;
        }
        if (res.headersSent || antwort?.status !== 200 || antwort.seite === undefined) return false;
        // Zu gross fuer eine Seite: keine Shell, der Aufrufer liefert den Kennel wie ohne sie.
        if (typeof antwort.seite.inhalt === 'string' && antwort.seite.inhalt.length > PluginRouteHandler.KENNEL_INHALT_MAX_BYTES / 4)
            return false;
        if (pruefe && !PluginRouteHandler.angenommen(pruefe, antwort)) return false;
        for (const [name, wert] of Object.entries(antwort.kopf ?? {})) {
            if (!PluginRouteHandler.KOPF_NAME_RX.test(name) || PluginRouteHandler.GESPERRTE_KOEPFE.has(name.toLowerCase())) continue;
            if (typeof wert !== 'string' || /[\r\n\0]/.test(wert)) continue;
            res.setHeader(name, wert);
        }
        // Die Shell-Seite traegt die Kennel-Ausgabe, auch eine persoenliche: no-store gilt nach den Plugin-Koepfen, kein
        // Plugin ersetzt es, und ein Alter aus dem Ergebnis-Cache faellt weg (Nira C7).
        res.setHeader('Cache-Control', 'no-store');
        res.removeHeader('Age');
        const seite = antwort.seite;
        this.beende(req, res, () => PluginRouteHandler.sendeSeite(req, res, 200, seite));
        return true;
    }

    /** Der Pruefer des Aufrufers; ein Wurf zaehlt als nein. */
    private static angenommen(pruefe: (antwort: PluginAntwort) => boolean, antwort: PluginAntwort): boolean {
        try {
            return pruefe(antwort) === true;
        } catch {
            return false;
        }
    }

    registerRoutes(app: Application): void {
        const guard = (req: Request, res: Response, next: NextFunction): void => {
            if (this.sameOrigin.allows(req)) return next();
            res.setHeader('Cache-Control', 'no-store');
            this.beende(req, res, () =>
                res.status(403).json({
                    error: 'cross_origin_refused',
                    error_description: 'This endpoint accepts requests from SlopDogs pages only.',
                }),
            );
        };
        for (const m of this.montiert) {
            // `/intern/…`: nur fuer den Server selbst (liefereSeite), nie als HTTP-Route unter /api/<plugin>.
            if (PluginRouteHandler.istIntern(m.route.pfad)) continue;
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
        // core 0.3.9 `nurSitzung`: ein Bearer- oder Personal-Token (MCP-Client, Agent) bindet keinen Chat und praegt nichts.
        if (m.route.anmeldung === 'pflicht' && m.route.nurSitzung === true && !PluginRouteHandler.ausSitzung(req)) {
            this.beende(req, res, () =>
                res.status(403).json({
                    error: 'sitzung_noetig',
                    error_description: 'This route needs the browser session of a SlopDogs page, not a token.',
                }),
            );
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
        const seite = antwort?.seite;
        if (seite !== undefined) {
            this.beende(req, res, () => PluginRouteHandler.sendeSeite(req, res, status, seite));
            return;
        }
        const json = antwort?.json === undefined ? null : antwort.json;
        this.beende(req, res, () => res.status(status).json(json));
    }

    /** core 0.3.9: eine Seite des Plugins mit Typ und CSP des Servers; eine ungueltige Seite wird 500. */
    private static sendeSeite(req: Request, res: Response, status: number, seite: unknown): void {
        const s = seite as { art?: unknown; inhalt?: unknown } | null;
        const typ = typeof s?.art === 'string' ? PluginRouteHandler.SEITEN_TYPEN[s.art] : undefined;
        const inhalt = typeof s?.inhalt === 'string' ? s.inhalt : null;
        const mitKennel = (seite as { kennelInhalt?: unknown } | null)?.kennelInhalt === true;
        const grenze = mitKennel ? PluginRouteHandler.KENNEL_INHALT_MAX_BYTES : PluginRouteHandler.SEITE_MAX_BYTES;
        if (!typ || inhalt === null || Buffer.byteLength(inhalt, 'utf8') > grenze) {
            res.status(500).json({ error: 'plugin_fehler', error_description: 'The request could not be completed.' });
            return;
        }
        // `kennelInhalt: true` (die Shell): die Seite traegt das HTML eines Kennels in einem sandboxed Rahmen (srcdoc, Origin null). Ein
        // srcdoc-Dokument erbt die CSP der Seite — jede Einschraenkung (script-src, frame-src, ...) wuerde den Kennel enger fassen als
        // unter /k/ heute (dort gilt nur `sandbox`). Darum nur `frame-ancestors 'none'`; die Seite selbst ist fester Code, der Kennel-
        // Inhalt steht nur als maskiertes Attributwert darin. Jede andere Seite behaelt die strenge Seiten-CSP.
        const kennelInhalt = s?.art === 'html' && (seite as { kennelInhalt?: unknown }).kennelInhalt === true;
        res.setHeader('Content-Security-Policy', kennelInhalt ? PluginRouteHandler.KENNEL_INHALT_CSP : PluginRouteHandler.SEITEN_CSP);
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        // COOP: `same-origin` kappt jedes Popup aus dem Kennel-Rahmen vom Opener (window.open lieferte null, OAuth-Popups braechen).
        // `same-origin-allow-popups` behaelt den Opener fuer Popups ohne eigene COOP — wie unter /k/ heute (dort gibt es keine COOP).
        res.setHeader('Cross-Origin-Opener-Policy', kennelInhalt ? 'same-origin-allow-popups' : 'same-origin');
        res.setHeader('Content-Type', typ);
        if (!kennelInhalt) {
            res.status(status).send(inhalt);
            return;
        }
        // Die Seite mit Kennel-Inhalt laeuft auf dem echten Origin (die Sandbox steckt im Rahmen darin): die Vertrauensmarke wird erst
        // hier gesetzt, unmittelbar vor dem Schreiben. Die Kopfzeilen werden beim Schreiben ausgewertet (writeHead) — bei gepackten
        // Antworten erst nach dem Rueckkehr von send() (der Packer schreibt asynchron) —, darum bleibt die Marke nach einem
        // erfolgreichen send() stehen (die Antwort ist damit vergeben, es folgt kein rohes HTML mehr). Wirft das Schreiben, wird der
        // vorige Wert wiederhergestellt: fail-closed, der Aufrufer liefert den Kennel dann mit der Sandbox.
        const locals = (res.locals ??= {}) as Record<string, unknown>;
        const vorher = locals.kennelPageTrusted;
        SecurityHeaders.trustKennelPage(res);
        try {
            res.status(status).send(inhalt);
        } catch (err) {
            if (vorher === undefined) delete locals.kennelPageTrusted;
            else locals.kennelPageTrusted = vorher;
            throw err;
        }
    }

    /** CSP einer Seite mit Kennel-Inhalt (Shell): nur das Einbetten wird verboten, alles andere erbt der Rahmen wie unter /k/. */
    static readonly KENNEL_INHALT_CSP = "frame-ancestors 'none'";

    /**
     * Der Origin der Kennel-Seiten (N9; fuer das `<base>` im Rahmen der Shell): die oeffentliche Basis aus der Konfiguration (`MCP_BASE_URL`) — ein
     * Proxy, der den Host umschreibt, aendert sie nicht —, sonst Protokoll und Host der Anfrage (Name, IPv4 oder [IPv6], Port).
     * Ist beides unbrauchbar: `null`.
     */
    static kennelOrigin(req: Request): string | null {
        const basis = process.env.MCP_BASE_URL?.trim();
        if (basis) {
            try {
                const u = new URL(basis);
                if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
            } catch {
                /* unbrauchbar: weiter mit dem Host */
            }
        }
        const host = req.get('host') ?? '';
        if (/^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::\d{1,5})?$/.test(host) && (req.protocol === 'http' || req.protocol === 'https')) {
            return `${req.protocol}://${host}`;
        }
        return null;
    }

    private anfrage(
        m: Montiert,
        req: Request,
        nutzerId: string | null,
        signal: AbortSignal,
        paramsStattReq?: Readonly<Record<string, string>>,
        koerper?: unknown,
    ): PluginAnfrage {
        const params: Record<string, string> = Object.create(null) as Record<string, string>;
        for (const [k, v] of Object.entries(paramsStattReq ?? req.params ?? {})) if (typeof v === 'string') params[k] = v;
        const query: Record<string, string> = Object.create(null) as Record<string, string>;
        for (const [k, v] of Object.entries((req.query ?? {}) as Record<string, unknown>)) {
            const wert = Array.isArray(v) ? v.find((x) => typeof x === 'string') : v;
            if (typeof wert === 'string') query[k] = wert;
        }
        const roh = m.route.roh === true && !req.readableEnded ? PluginRouteHandler.strom(req) : null;
        return Object.freeze({
            params: Object.freeze(params),
            query: Object.freeze(query),
            body: koerper !== undefined ? koerper : m.route.roh === true ? null : (req.body ?? null),
            nutzerId,
            roh,
            kopf: (name: string) => {
                const v = req.headers[String(name).toLowerCase()];
                return typeof v === 'string' ? v : Array.isArray(v) ? v.join(', ') : undefined;
            },
            signal,
            ...(req.ip ? { quelle: ipKeyGenerator(req.ip) } : {}),
        });
    }

    /** Browser-Sitzung oder lokaler Modus — kein Bearer-/Personal-Token. */
    private static ausSitzung(req: Request): boolean {
        const via = req.ctx?.via;
        return via === 'session' || via === 'local';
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
}
