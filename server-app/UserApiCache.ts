// UserApiCache — Cache-Control und Vary fuer die nutzerabhaengigen Antworten der Kennel-Liste. Die Seite (/kennels, /k/<id>)
// ist eine Huelle fuer alle (KennelHttpCache); was vom Nutzer abhaengt, liefert die API, und die kennt ihn aus der Sitzung
// oder dem Bearer. Damit keine angemeldete Antwort spaeter einer anderen Sitzung gezeigt wird (Abmelden, Kontowechsel,
// ein Proxy), gilt hier eine Regel fuer alle diese Routen statt Header je Route:
//
// - immer `Vary: Cookie, Authorization` (per res.vary: ein Vary der CORS-Schicht bleibt);
// - angemeldet (Sitzung, Bearer, lokaler Nutzer, Dev-Super-User): `private, no-cache` — nie `public`, nie ohne Rueckfrage;
// - anonym, GET/HEAD mit 200 (oder 304) auf Liste, Kennel oder Bewertung: `private, max-age=30` — kurz, nur im Browser;
// - alles andere (Fehler, /auth/me, /api/kennel-list — sie kippen mit An- und Abmelden, Schreibzugriffe): `private, no-cache` (nie ein nacktes no-cache, Nira C1);
// - setzt ein Handler selbst `no-store`, bleibt es.
//
// Die Muster ohne Gross/Klein wie das Routing von Express (Nira C6).
// Entschieden wird beim Schreiben der Kopfzeilen (Status und Anmeldung stehen dann fest).
import type { NextFunction, Request, Response } from 'express';

export class UserApiCache {
    static readonly SIGNED_IN = 'private, no-cache';
    static readonly ANONYMOUS = 'private, max-age=30';
    static readonly REVALIDATE = 'private, no-cache';
    static readonly VARY = ['Cookie', 'Authorization'] as const;

    /** Die nutzerabhaengigen Antworten der Kennel-Liste; ein Anonymer darf sie kurz halten. */
    private static readonly SHORT: readonly RegExp[] = [
        /^\/api\/kennels\/?$/i,
        /^\/api\/kennels\/[^/]+\/?$/i,
        /^\/api\/kennels\/[^/]+\/rating\/?$/i,
    ];
    /** Nutzerabhaengig, aber nie ohne Rueckfrage: Favorit (PUT/DELETE), Sitzung, eigene Liste. */
    private static readonly REVALIDATED: readonly RegExp[] = [
        /^\/api\/kennels\/[^/]+\/favorite\/?$/i,
        /^\/auth\/me\/?$/i,
        /^\/api\/kennel-list\/?$/i,
    ];

    static matches(path: string): boolean {
        return UserApiCache.SHORT.some((re) => re.test(path)) || UserApiCache.REVALIDATED.some((re) => re.test(path));
    }

    /** Die Regel: Cache-Control fuer eine Antwort. `current`: was der Handler gesetzt hat. */
    static cacheControl(input: { path: string; method: string; status: number; signedIn: boolean; current?: string }): string {
        if (input.current && /\bno-store\b/i.test(input.current)) return input.current;
        if (input.signedIn) return UserApiCache.SIGNED_IN;
        const read = input.method === 'GET' || input.method === 'HEAD';
        // 304: die Revalidierung eines gespeicherten 200 — dieselbe Frische, sonst stuefe sie den Eintrag herab.
        if (read && (input.status === 200 || input.status === 304) && UserApiCache.SHORT.some((re) => re.test(input.path)))
            return UserApiCache.ANONYMOUS;
        return UserApiCache.REVALIDATE;
    }

    /**
     * Angemeldet: ein Nutzer im Kontext (Sitzung, Bearer, lokal), der Dev-Super-User (ohne MCP_AUTH_REQUIRED: er schreibt,
     * und eine gerade gespeicherte Aenderung muss sofort in der Liste stehen) oder eine Sitzung mit Nutzer (/auth/me).
     */
    static signedIn(req: Request): boolean {
        const session = (req as { session?: { userId?: unknown } }).session;
        return !!req.ctx?.user || req.ctx?.isSuperUser === true || !!session?.userId;
    }

    /** Middleware hinter Sitzung und Auth-Kontext, vor den Routen. */
    static middleware(): (req: Request, res: Response, next: NextFunction) => void {
        const userApiCache = (req: Request, res: Response, next: NextFunction): void => {
            if (!UserApiCache.matches(req.path)) {
                next();
                return;
            }
            const writeHead = res.writeHead;
            res.writeHead = function (this: Response, ...args: unknown[]) {
                const status = typeof args[0] === 'number' ? args[0] : res.statusCode;
                const current = res.getHeader('Cache-Control');
                res.setHeader(
                    'Cache-Control',
                    UserApiCache.cacheControl({
                        path: req.path,
                        method: req.method,
                        status,
                        signedIn: UserApiCache.signedIn(req),
                        current: current === undefined ? undefined : String(current),
                    }),
                );
                for (const field of UserApiCache.VARY) res.vary(field);
                return (writeHead as (...a: unknown[]) => Response).apply(this, args);
            } as typeof res.writeHead;
            next();
        };
        return userApiCache;
    }
}
