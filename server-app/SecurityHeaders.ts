// SecurityHeaders — Kopfzeilen, die jede Antwort traegt, und die Abschottung der Kennel-Seiten (fix/k-sandbox, 2026-10-31).
//
// `/k/…` liefert HTML und Skript, das ein Kennel-Besitzer geschrieben hat, auf demselben Origin wie `/api`, `/auth`,
// `/mcp` und die UI. Deshalb bekommt jede Antwort unter `/k/` die CSP-Direktive `sandbox` OHNE `allow-same-origin`:
// die Seite laeuft mit opakem Origin (`self.origin === "null"`), liest keine Cookies, keinen Speicher des Origins und
// keine Antworten der eigenen API. Ausnahme nur fuer vertraute Kennels (TrustedKennels), die der Handler nach dem
// Aufloesen des Kennels markiert (`trustKennelPage`) — nie anhand der URL allein.
//
// Alle anderen Pfade (UI, `/auth/*`, OAuth-Zustimmung, `/api`, `/`) duerfen nur von eigenen Seiten eingebettet werden
// (`frame-ancestors 'none'` + `X-Frame-Options: DENY`; nur Kennel-Ausgabe und Dateien erlauben eigene Seiten). `/k/` bleibt deployed in fremde Seiten einbettbar; in dev
// und im lokalen Modus setzt die Netzgrenze (NetworkBoundary) vorher `frame-ancestors 'self'` + XFO auf jede Antwort,
// auch auf `/k/` — die Sandbox wird dann in dieselbe CSP eingefuegt (eine Kopfzeile, keine zweite XFO).
//
// Gesetzt wird beim Schreiben der Kopfzeilen (writeHead): setzt eine Route selbst eine CSP, wird zusammengefuehrt
// statt ueberschrieben oder doppelt gesendet.
import type { NextFunction, Request, RequestHandler, Response } from 'express';

const CSP = 'Content-Security-Policy';

export class SecurityHeaders {
    /**
     * Was eine Kennel-Seite unter der Sandbox darf. Bewusst NICHT `allow-same-origin` (sonst waere die Sandbox
     * wirkungslos) und nicht `allow-top-navigation` (eine eingebettete Seite fuehrt das Fenster nicht fort).
     *   allow-scripts                    Spiele, Lobby, Karten, Grafiken laufen in Skript.
     *   allow-forms                      Formulare (Eingaben, POST an den eigenen Kennel).
     *   allow-popups                     Links mit target=_blank, window.open (Teilen, Quellen).
     *   allow-popups-to-escape-sandbox   die geoeffnete fremde Seite laeuft normal, nicht mit geerbter Sandbox.
     *   allow-modals                     alert/confirm/prompt und window.print() ("Als PDF speichern").
     *   allow-downloads                  Download-Links (Export, Bilder, Daten).
     *   allow-pointer-lock               Maus fangen fuer Spiele (requestPointerLock; ohne: pointerlockerror). Nur nach
     *                                    Nutzergeste, der Browser zeigt "Esc zum Beenden" — kein Zugriff auf Origin oder Daten.
     *   allow-orientation-lock           Querformat erzwingen auf dem Handy (screen.orientation.lock; ohne: Ablehnung).
     *                                    Wirkt nur im Vollbild und nur fuer diese Seite — kein Zugriff auf Origin oder Daten.
     */
    static readonly KENNEL_SANDBOX: readonly string[] = [
        'allow-scripts',
        'allow-forms',
        'allow-popups',
        'allow-popups-to-escape-sandbox',
        'allow-modals',
        'allow-downloads',
        'allow-pointer-lock',
        'allow-orientation-lock',
    ];
    static readonly FRAME_ANCESTORS = "frame-ancestors 'self'";
    static readonly FRAME_ANCESTORS_NONE = "frame-ancestors 'none'";
    static readonly REFERRER_POLICY = 'strict-origin-when-cross-origin';

    /** `/k` und alles darunter — die Ware. */
    static isKennelPath(path: string): boolean {
        return path === '/k' || path.startsWith('/k/');
    }

    /** Die Sandbox-Direktive fuer Kennel-Seiten. */
    static kennelSandbox(): string {
        return `sandbox ${SecurityHeaders.KENNEL_SANDBOX.join(' ')}`;
    }

    /**
     * Vom Lauf-Handler: diese Antwort traegt Kennel-Ausgabe — auch ausserhalb von `/k/` (z. B.
     * `/api/kennels/:id/execute`, das HTML ebenso ausliefert). Sie bekommt die Sandbox wie `/k/`.
     */
    static markKennelOutput(res: Response): void {
        (res.locals ??= {}).kennelOutput = true; // Test-Doubles tragen kein locals
    }

    /**
     * Vom Lauf-Handler (Teil 7): diese Antwort ist eine Datei aus einem Kennel. Ihre CSP setzt die Datei-Auslieferung streng
     * (`sandbox`, Downloads mit `default-src 'none'`, DateiTypRegel) — sie bleibt, statt durch die Kennel-Sandbox (mit
     * Skript, Formularen, Popups) ersetzt zu werden. Einbetten nur von eigenen Seiten, auch unter `/k/`.
     */
    static markDateiAusgabe(res: Response): void {
        (res.locals ??= {}).dateiAusgabe = true;
    }

    /** Vom Handler, nachdem er den Kennel aufgeloest hat: diese Antwort ist eine vertraute Seite, ohne Sandbox. */
    static trustKennelPage(res: Response): void {
        (res.locals ??= {}).kennelPageTrusted = true;
    }

    /**
     * Fuehrt eine Direktive in eine bestehende CSP ein. `replace`: eine gleichnamige Direktive wird ersetzt
     * (die Sandbox der App gewinnt), sonst bleibt die der Route stehen.
     */
    static mergeCsp(existing: string | undefined, directive: string, replace: boolean): string {
        const name = directive.split(/\s+/)[0].toLowerCase();
        const parts = (existing ?? '')
            .split(';')
            .map((p) => p.trim())
            .filter(Boolean);
        const index = parts.findIndex((p) => p.split(/\s+/)[0].toLowerCase() === name);
        if (index < 0) parts.push(directive);
        else if (replace) parts[index] = directive;
        return parts.join('; ');
    }

    middleware(): RequestHandler {
        return (req: Request, res: Response, next: NextFunction) => {
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Referrer-Policy', SecurityHeaders.REFERRER_POLICY);
            const kennelPath = SecurityHeaders.isKennelPath(req.path);
            const originalWriteHead = res.writeHead as (this: Response, ...args: unknown[]) => Response;
            const writeHeadWithPolicy = function (this: Response, ...args: unknown[]): Response {
                SecurityHeaders.applyFramePolicy(res, kennelPath);
                return originalWriteHead.apply(this, args);
            };
            res.writeHead = writeHeadWithPolicy as unknown as Response['writeHead'];
            next();
        };
    }

    private static applyFramePolicy(res: Response, kennelPath: boolean): void {
        if (res.headersSent) return;
        const raw = res.getHeader(CSP);
        const existing = Array.isArray(raw) ? raw.join('; ') : raw === undefined ? undefined : String(raw);
        if (res.locals.dateiAusgabe === true) {
            // Datei-Ausgabe (Teil 7): die strenge CSP der Route bleibt; fehlt sie, gilt `sandbox` ohne jede Erlaubnis.
            let policy = SecurityHeaders.mergeCsp(existing, 'sandbox', false);
            policy = SecurityHeaders.mergeCsp(policy, SecurityHeaders.FRAME_ANCESTORS, false);
            res.setHeader(CSP, policy);
            if (res.getHeader('X-Frame-Options') === undefined) res.setHeader('X-Frame-Options', 'SAMEORIGIN');
            return;
        }
        if (kennelPath) {
            // Vertraut nur unter /k/ selbst; die Markierung setzt der Handler nach dem Aufloesen des Kennels.
            if (res.locals.kennelPageTrusted === true) return;
            res.setHeader(CSP, SecurityHeaders.mergeCsp(existing, SecurityHeaders.kennelSandbox(), true));
            return;
        }
        if (res.locals.kennelOutput === true) {
            // Kennel-Ausgabe ausserhalb von /k/ (z. B. execute): eigene Seiten duerfen sie einbetten.
            let policy = SecurityHeaders.mergeCsp(existing, SecurityHeaders.FRAME_ANCESTORS, false);
            policy = SecurityHeaders.mergeCsp(policy, SecurityHeaders.kennelSandbox(), true);
            res.setHeader(CSP, policy);
            if (res.getHeader('X-Frame-Options') === undefined) res.setHeader('X-Frame-Options', 'SAMEORIGIN');
            return;
        }
        // UI, /auth, /api, OAuth-Zustimmung: nichts davon wird je eingebettet (die UI hat nur srcdoc- und YouTube-Rahmen). Seit die Shell
        // den Kennel als srcdoc auf dem echten Origin traegt, waere `'self'` ein Weg: ein Kennel koennte seinen Rahmen auf eine App-Seite
        // navigieren, die ihren Vorfahren (die Shell, gleicher Origin) erlaubt. Darum 'none' und DENY (ersetzt auch das `'self'` der Netzgrenze).
        res.setHeader(CSP, SecurityHeaders.mergeCsp(existing, SecurityHeaders.FRAME_ANCESTORS_NONE, true));
        res.setHeader('X-Frame-Options', 'DENY');
    }
}
