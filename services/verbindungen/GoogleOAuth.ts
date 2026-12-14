// Google als Anbieter einer Verbindung (Anmeldung als Baustein) — getrennt vom Login (mcp/auth/google.ts).
//
// Der Login fragt nur `openid email profile` und verwirft jedes Token. Das Verbinden fragt die Rechte, die die
// geladenen Base-Dogs verlangen, mit `access_type=offline`: Google gibt einen Refresh-Token, den der Server
// verschluesselt ablegt (VerbindungsStore). Dieselbe Client-ID wie der Login, eigener Callback.
//
// Kein openid-client und keine Discovery: die vier Endpunkte sind fest und dokumentiert, und `fetch` ist
// einsetzbar — die Tests sprechen nie mit Google. Was hier NIE passiert: ein Token in einer Fehlermeldung oder
// einem Log. Fehler tragen nur den Code von Google (`invalid_grant`), nie den Rumpf.

/** Die festen Endpunkte (https://developers.google.com/identity/protocols/oauth2/web-server). */
export const GOOGLE_ENDPUNKTE = {
    autorisieren: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    widerruf: 'https://oauth2.googleapis.com/revoke',
    nutzerinfo: 'https://openidconnect.googleapis.com/v1/userinfo',
} as const;

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** Ein Fehler beim Verbinden oder bei der Nutzung — `code` ist stabil, `message` fuer Menschen, nie mit Token. */
export class VerbindungsFehler extends Error {
    constructor(
        readonly code: string,
        message: string,
        readonly status = 400,
    ) {
        super(message);
        this.name = 'VerbindungsFehler';
    }
}

/**
 * Rechte als kurze Namen (`drive.file`) und als Google-Scope (`https://www.googleapis.com/auth/drive.file`).
 * `openid`, `email`, `profile` sind bei Google eigene Kurz-Scopes; erteilt kommt `email` als `userinfo.email` zurueck.
 */
export class GoogleRechte {
    static readonly PRAEFIX = 'https://www.googleapis.com/auth/';
    /** Immer dabei: das Konto erkennen (Mail fuer die Anzeige). */
    static readonly GRUNDRECHTE = ['openid', 'email'] as const;
    private static readonly KURZ_SCOPES = new Set(['openid', 'email', 'profile']);
    private static readonly RECHT_RX = /^[a-z][a-z0-9._-]{0,127}$/;

    static zuScope(recht: string): string {
        if (GoogleRechte.KURZ_SCOPES.has(recht)) return recht;
        if (!GoogleRechte.RECHT_RX.test(recht)) throw new VerbindungsFehler('recht_ungueltig', `Ungueltiges Recht: ${recht.slice(0, 64)}`);
        return GoogleRechte.PRAEFIX + recht;
    }

    /** Ein erteilter Scope als kurzer Name; Fremdes (andere Praefixe) bleibt, wie es ist. */
    static ausScope(scope: string): string {
        return scope.startsWith(GoogleRechte.PRAEFIX) ? scope.slice(GoogleRechte.PRAEFIX.length) : scope;
    }

    /** Die erteilten Rechte aus dem `scope`-Feld der Token-Antwort, kurz, sortiert, ohne Doppelte. */
    static ausScopeText(scopeText: unknown): string[] {
        if (typeof scopeText !== 'string') return [];
        const out = new Set<string>();
        for (const s of scopeText.split(/\s+/)) if (s) out.add(GoogleRechte.ausScope(s));
        return [...out].sort();
    }

    /** Welche der verlangten Rechte fehlen in den erteilten? */
    static fehlende(verlangt: readonly string[], erteilt: readonly string[]): string[] {
        const da = new Set(erteilt);
        return verlangt.filter((r) => !da.has(r));
    }
}

export interface GoogleOAuthKonfig {
    clientId: string;
    clientSecret: string;
    /** `${GOOGLE_OAUTH_REDIRECT_BASE}/auth/verbinden/google/callback` */
    redirectUri: string;
}

export interface TokenAntwort {
    accessToken: string;
    /** Sekunden bis zum Ablauf. */
    expiresIn: number;
    refreshToken: string | null;
    /** Erteilte Rechte, kurz. */
    rechte: string[];
}

/** Der OAuth-Klient fuer das Verbinden. Jede Methode spricht genau einen Endpunkt. */
export class GoogleOAuthKlient {
    static readonly CALLBACK_PFAD = '/auth/verbinden/google/callback';
    private static readonly TIMEOUT_MS = 10_000;

    // Echte private Felder: util.inspect/console.log auf den Klienten zeigt das Client-Secret nicht.
    readonly #konfig: GoogleOAuthKonfig;
    readonly #fetchFn: FetchFn;

    constructor(konfig: GoogleOAuthKonfig, fetchFn: FetchFn = (url, init) => fetch(url, init)) {
        this.#konfig = konfig;
        this.#fetchFn = fetchFn;
    }

    /**
     * Aus den vorhandenen Login-Variablen (GOOGLE_OAUTH_CLIENT_ID, _SECRET, _REDIRECT_BASE) — keine neue Variable.
     * null, wenn Client-ID oder Secret fehlen: dann gibt es kein Verbinden (Route 503, Anforderungen nicht erfuellbar).
     */
    static fromEnv(env: NodeJS.ProcessEnv = process.env, fetchFn?: FetchFn): GoogleOAuthKlient | null {
        const clientId = (env.GOOGLE_OAUTH_CLIENT_ID || '').trim();
        const clientSecret = (env.GOOGLE_OAUTH_CLIENT_SECRET || '').trim();
        if (!clientId || !clientSecret) return null;
        return new GoogleOAuthKlient({ clientId, clientSecret, redirectUri: GoogleOAuthKlient.redirectUriAus(env) }, fetchFn);
    }

    /** Die Basis des Dienstes nach aussen — dieselbe wie beim Login. */
    static basisAus(env: NodeJS.ProcessEnv = process.env): string {
        return (env.GOOGLE_OAUTH_REDIRECT_BASE || 'http://localhost:3000').replace(/\/$/, '');
    }

    static redirectUriAus(env: NodeJS.ProcessEnv = process.env): string {
        return GoogleOAuthKlient.basisAus(env) + GoogleOAuthKlient.CALLBACK_PFAD;
    }

    get redirectUri(): string {
        return this.#konfig.redirectUri;
    }

    /** Die Adresse der Zustimmungsseite: offline, Zustimmung erzwingen (sonst kein Refresh-Token), PKCE S256, state. */
    autorisierungsUrl(input: { state: string; codeChallenge: string; scopes: readonly string[] }): string {
        const url = new URL(GOOGLE_ENDPUNKTE.autorisieren);
        url.searchParams.set('client_id', this.#konfig.clientId);
        url.searchParams.set('redirect_uri', this.#konfig.redirectUri);
        url.searchParams.set('response_type', 'code');
        url.searchParams.set('scope', input.scopes.join(' '));
        url.searchParams.set('access_type', 'offline');
        url.searchParams.set('prompt', 'consent');
        url.searchParams.set('include_granted_scopes', 'true');
        url.searchParams.set('state', input.state);
        url.searchParams.set('code_challenge', input.codeChallenge);
        url.searchParams.set('code_challenge_method', 'S256');
        return url.toString();
    }

    /** Code gegen Tokens tauschen (mit dem PKCE-Verifier). */
    async tauscheCode(code: string, codeVerifier: string): Promise<TokenAntwort> {
        return this.tokenAnfrage({
            grant_type: 'authorization_code',
            code,
            code_verifier: codeVerifier,
            redirect_uri: this.#konfig.redirectUri,
        });
    }

    /** Einen frischen Access-Token ueber den Refresh-Token. `invalid_grant` = Verbindung widerrufen oder abgelaufen. */
    async erneuere(refreshToken: string): Promise<TokenAntwort> {
        return this.tokenAnfrage({ grant_type: 'refresh_token', refresh_token: refreshToken });
    }

    /** Die Konto-Mail des verbundenen Kontos. */
    async kontoMail(accessToken: string): Promise<string | null> {
        const res = await this.#fetchFn(GOOGLE_ENDPUNKTE.nutzerinfo, {
            headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
            redirect: 'error',
            signal: AbortSignal.timeout(GoogleOAuthKlient.TIMEOUT_MS),
        });
        if (!res.ok) {
            await res.body?.cancel().catch(() => undefined);
            throw new VerbindungsFehler('nutzerinfo_fehlgeschlagen', `Google-Konto nicht lesbar (HTTP ${res.status}).`, 502);
        }
        const json = (await res.json().catch(() => null)) as { email?: unknown } | null;
        return typeof json?.email === 'string' ? json.email.slice(0, 320) : null;
    }

    /** Widerruf bei Google; true, wenn Google ihn bestaetigt (200). Wirft nie. */
    async widerrufe(token: string): Promise<boolean> {
        try {
            const res = await this.#fetchFn(GOOGLE_ENDPUNKTE.widerruf, {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ token }).toString(),
                redirect: 'error',
                signal: AbortSignal.timeout(GoogleOAuthKlient.TIMEOUT_MS),
            });
            await res.body?.cancel().catch(() => undefined);
            return res.ok;
        } catch {
            return false;
        }
    }

    private async tokenAnfrage(params: Record<string, string>): Promise<TokenAntwort> {
        const body = new URLSearchParams({ ...params, client_id: this.#konfig.clientId, client_secret: this.#konfig.clientSecret });
        let res: Response;
        try {
            res = await this.#fetchFn(GOOGLE_ENDPUNKTE.token, {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
                body: body.toString(),
                redirect: 'error',
                signal: AbortSignal.timeout(GoogleOAuthKlient.TIMEOUT_MS),
            });
        } catch {
            throw new VerbindungsFehler('google_nicht_erreichbar', 'Google ist gerade nicht erreichbar.', 502);
        }
        const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok || !json) {
            const code = typeof json?.error === 'string' && /^[a-z_]{1,64}$/.test(json.error) ? json.error : `http_${res.status}`;
            if (code === 'invalid_grant') {
                throw new VerbindungsFehler(
                    'verbindung_ungueltig',
                    'Google nimmt die Verbindung nicht mehr an (widerrufen oder abgelaufen) — bitte neu verbinden.',
                    401,
                );
            }
            throw new VerbindungsFehler('google_token_fehler', `Google lehnt den Token-Abruf ab (${code}).`, 502);
        }
        const accessToken = typeof json.access_token === 'string' ? json.access_token : '';
        if (!accessToken) throw new VerbindungsFehler('google_token_fehler', 'Google lieferte keinen Access-Token.', 502);
        const expiresIn = typeof json.expires_in === 'number' && json.expires_in > 0 ? json.expires_in : 3600;
        return {
            accessToken,
            expiresIn,
            refreshToken: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : null,
            rechte: GoogleRechte.ausScopeText(json.scope),
        };
    }
}
