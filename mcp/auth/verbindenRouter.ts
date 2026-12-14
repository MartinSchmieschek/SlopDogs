// /auth/verbinden/* — einen Dienst mit dem SlopDogs-Konto verbinden (Anmeldung als Baustein), getrennt vom Login.
//
//   GET /auth/verbinden/google           nur angemeldet: PKCE + state in die Session, weiter zu Google. Die Rechte sind die
//                                        Vereinigung aller google-Anforderungen der geladenen Base-Dogs, dazu `openid email`
//                                        — nie aus der Anfrage (keine Rechte-Ausweitung per Link).
//   GET /auth/verbinden/google/callback  state pruefen (an die Session gebunden, einmalig, 10 min), derselbe Nutzer, Code
//                                        tauschen. Fehlt der Refresh-Token oder ein verlangtes Recht: nichts speichern.
//
// Zurueck geht es immer auf eine eigene Seite: Erfolg `…&verbunden=google`, Fehler `…&verbindungsfehler=<code>`.
// Login und Verbinden teilen sich nur Client-ID und Secret; das Login-PKCE (`session.pkce`) bleibt unberuehrt.
import { timingSafeEqual } from 'crypto';
import { Router, type Request, type Response } from 'express';
import { generatePkce } from './google';
import type { AnmeldungsKatalog } from '../../services/anmeldungen/AnmeldungsKatalog';
import { GoogleRechte, VerbindungsFehler } from '../../services/verbindungen/GoogleOAuth';
import type { GoogleVerbindungen } from '../../services/verbindungen/GoogleVerbindungen';

export class VerbindenRouter {
    static readonly STANDARD_ZIEL = '/account?tab=keys';
    /** So lange gilt ein begonnenes Verbinden. */
    static readonly GUELTIG_MS = 10 * 60 * 1000;

    constructor(
        private readonly google: GoogleVerbindungen,
        private readonly katalog: AnmeldungsKatalog,
        private readonly now: () => number = Date.now,
    ) {}

    router(): Router {
        const router = Router();
        router.get('/google', (req, res) => void this.beginne(req, res));
        router.get('/google/callback', (req, res) => void this.callback(req, res));
        return router;
    }

    private async beginne(req: Request, res: Response): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        const ziel = VerbindenRouter.sicheresZiel(req.query.returnTo);
        const userId = req.ctx?.user?.id;
        if (!userId) {
            // Nur angemeldet: erst der Login, danach zurueck hierher.
            const zurueck = `/auth/verbinden/google?returnTo=${encodeURIComponent(ziel)}`;
            res.redirect(302, `/auth/google/login?returnTo=${encodeURIComponent(zurueck)}`);
            return;
        }
        const klient = this.google.klient;
        if (!klient || !this.google.verfuegbar) {
            this.fehler(res, ziel, klient ? 'verbindungen_aus' : 'google_nicht_konfiguriert');
            return;
        }
        const rechte = this.katalog.googleRechte;
        if (rechte.length === 0) {
            this.fehler(res, ziel, 'keine_anforderung');
            return;
        }
        const { codeVerifier, codeChallenge, state } = generatePkce();
        req.session.verbinden = { anbieter: 'google', codeVerifier, state, userId, rechte, returnTo: ziel, erstelltMs: this.now() };
        const scopes = [...GoogleRechte.GRUNDRECHTE, ...rechte.map((r) => GoogleRechte.zuScope(r))];
        res.redirect(302, klient.autorisierungsUrl({ state, codeChallenge, scopes }));
    }

    private async callback(req: Request, res: Response): Promise<void> {
        res.setHeader('Cache-Control', 'no-store');
        // Einmalig: was in der Session lag, ist ab jetzt verbraucht — auch wenn der Rest scheitert.
        const offen = req.session.verbinden;
        delete req.session.verbinden;
        const ziel = offen?.returnTo ?? VerbindenRouter.STANDARD_ZIEL;
        if (!offen || offen.anbieter !== 'google' || this.now() - offen.erstelltMs > VerbindenRouter.GUELTIG_MS) {
            this.fehler(res, ziel, 'sitzung_abgelaufen');
            return;
        }
        if (!VerbindenRouter.gleich(req.query.state, offen.state)) {
            this.fehler(res, ziel, 'state_ungueltig');
            return;
        }
        if (typeof req.query.error === 'string') {
            this.fehler(res, ziel, req.query.error === 'access_denied' ? 'zugriff_verweigert' : 'google_fehler');
            return;
        }
        const userId = req.ctx?.user?.id;
        if (!userId) {
            this.fehler(res, ziel, 'nicht_angemeldet');
            return;
        }
        if (userId !== offen.userId) {
            this.fehler(res, ziel, 'falscher_nutzer');
            return;
        }
        const code = typeof req.query.code === 'string' ? req.query.code : '';
        if (!code || code.length > 2048) {
            this.fehler(res, ziel, 'code_fehlt');
            return;
        }
        try {
            await this.google.verbindeMitCode(userId, code, offen.codeVerifier, offen.rechte);
            res.redirect(303, VerbindenRouter.mitParameter(ziel, 'verbunden', 'google'));
        } catch (err) {
            if (err instanceof VerbindungsFehler) {
                this.fehler(res, ziel, err.code);
                return;
            }
            // Nur die Klasse ins Log — ein Fremd-Fehler koennte Anfrage-Inhalte zitieren.
            console.error('[auth/verbinden] Callback gescheitert:', (err as Error)?.name ?? 'Error');
            this.fehler(res, ziel, 'interner_fehler');
        }
    }

    private fehler(res: Response, ziel: string, code: string): void {
        console.warn(`[auth/verbinden] google: ${code}`);
        res.redirect(303, VerbindenRouter.mitParameter(ziel, 'verbindungsfehler', code));
    }

    /**
     * Nur eigene Pfade, begrenzt — sonst die Account-Seite. Kein offener Redirect: erst normalisieren (wie der Browser),
     * dann pruefen. `/.//evil.com` oder `/a/..//evil.com` werden nach der Normalisierung zu `//evil.com` und fallen.
     */
    static sicheresZiel(raw: unknown): string {
        if (typeof raw !== 'string' || raw.length > 2048) return VerbindenRouter.STANDARD_ZIEL;
        return VerbindenRouter.eigenerPfad(raw) ?? VerbindenRouter.STANDARD_ZIEL;
    }

    private static readonly BASIS = 'http://slopdogs.invalid';

    /** Ein normalisierter Pfad auf diesem Dienst, oder null. */
    private static eigenerPfad(raw: string): string | null {
        if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return null;
        let url: URL;
        try {
            url = new URL(raw, VerbindenRouter.BASIS);
        } catch {
            return null;
        }
        if (url.origin !== VerbindenRouter.BASIS) return null;
        const pfad = url.pathname + url.search + url.hash;
        return pfad.startsWith('/') && !pfad.startsWith('//') ? pfad : null;
    }

    private static mitParameter(ziel: string, name: string, wert: string): string {
        const url = new URL(ziel, VerbindenRouter.BASIS);
        url.searchParams.set(name, wert);
        // Dieselbe Pruefung auf dem Ergebnis: was hier herauskommt, ist ein eigener Pfad — oder die Account-Seite.
        const pfad = VerbindenRouter.eigenerPfad(url.pathname + url.search + url.hash);
        return pfad ?? `${VerbindenRouter.STANDARD_ZIEL}&${encodeURIComponent(name)}=${encodeURIComponent(wert)}`;
    }

    /** state vergleichen, ohne Laufzeit-Leck. */
    private static gleich(roh: unknown, erwartet: string): boolean {
        if (typeof roh !== 'string') return false;
        const a = Buffer.from(roh, 'utf8');
        const b = Buffer.from(erwartet, 'utf8');
        return a.length === b.length && timingSafeEqual(a, b);
    }
}
