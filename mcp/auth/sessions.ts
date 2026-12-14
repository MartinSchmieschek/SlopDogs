// Cookie-based session middleware for the browser login flow.
// Stores PKCE state during the OAuth round-trip, then the resolved userId after callback.
// Speicher: BoundedSessionStore im Prozess (Obergrenze SESSION_STORE_MAX, Pending-Sitzungen ohne
// userId verfallen nach SESSION_PENDING_TTL_MS) — fuer horizontale Skalierung spaeter Postgres/Redis.

import session from 'express-session';
import type { RequestHandler } from 'express';
import { BoundedSessionStore } from './BoundedSessionStore';
import { LocalMode } from '../../server-app/LocalMode';

declare module 'express-session' {
    interface SessionData {
        userId?: string;
        /** Beta-Key aus /auth/google/login?betaKey= — gilt nur fuer das Anlegen eines neuen Kontos (BETA_MODE). */
        betaKey?: string;
        pkce?: {
            codeVerifier: string;
            state: string;
            returnTo?: string;
        };
        /**
         * Verbinden eines Dienstes (/auth/verbinden/google), getrennt vom Login: PKCE und state an die Session gebunden,
         * dazu der Nutzer, der begonnen hat, und die verlangten Rechte. Einmalig — der Callback loescht ihn.
         */
        verbinden?: {
            anbieter: 'google';
            codeVerifier: string;
            state: string;
            userId: string;
            rechte: string[];
            returnTo?: string;
            erstelltMs: number;
        };
    }
}

export function createSessionMiddleware(): RequestHandler {
    const secret = process.env.SESSION_SECRET;
    if (!secret) {
        throw new Error('SESSION_SECRET must be set in .env (32+ random chars)');
    }

    // Deployed (Render, hinter TLS-Proxy) braucht das Session-Cookie secure:true --
    // zusammen mit `trust proxy` (siehe createHttpApplication) wird es dann korrekt
    // gesetzt. Lokal (development, http://localhost) MUSS secure:false sein, sonst
    // liefert der Browser das Cookie nie aus -> kein Login noetig, aber Flows testbar.
    // Default nach NODE_ENV; SESSION_COOKIE_SECURE ueberschreibt explizit. Der lokale Modus (Spur L)
    // laeuft mit NODE_ENV=production, aber ueber http im LAN — dort ist er nicht deployed.
    const nodeEnv = process.env.NODE_ENV || 'development';
    const isDeployed = (nodeEnv === 'production' || nodeEnv === 'integration') && !LocalMode.isEnabled(process.env);
    const secureOverride = process.env.SESSION_COOKIE_SECURE;
    const secure = secureOverride != null && secureOverride.trim() !== '' ? secureOverride === 'true' : isDeployed;

    return session({
        secret,
        name: 'slopdogs.sid',
        store: BoundedSessionStore.fromEnv(),
        resave: false,
        saveUninitialized: false,
        cookie: {
            httpOnly: true,
            secure,
            sameSite: 'lax',
            maxAge: 1000 * 60 * 60 * 24 * 7, // 7 days
        },
    });
}
