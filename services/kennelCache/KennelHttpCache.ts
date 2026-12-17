// Die eine Regel fuer den HTTP-Cache einer Kennel-Ausgabe (/k/<id> und /kennels): Cache-Control folgt der Cache-Einstellung
// des Kennels (resultCacheTtl, Cache-Klasse) und dem Scope, den der Ergebnis-Cache fuer den Aufrufer waehlt.
//
// - Immer `private`, nie `public` und nie ein nacktes `no-cache` (Nira C1): kein Proxy und kein CDN haelt eine Ausgabe.
// - Haengt der LAUF am Nutzer (Scope je Nutzer: privater oder persoenlicher Kennel, fremde Dogs fuer einen Angemeldeten;
//   ein Lauf mit jsonStore oder keys), gilt `private, no-store` wie bei den Dateien (Nira B1): nichts auf der Platte und
//   nichts im Back/Forward-Cache, nach dem Abmelden zeigt Zurueck keine fremde Seite. Ohne Auskunft des Ergebnis-Caches
//   (aus, Fehler) ebenso fuer Angemeldete; ein Anonymer bekommt dann `private, no-cache`.
// - Wer den Kennel bearbeiten darf, bekommt `private, no-cache` (sofort der neue Stand nach dem Speichern).
// - Frische ohne Rueckfrage nur fuer reine Kennels mit TTL, Standard-Eingabe und geteiltem Scope: `max-age` = Restfrische
//   des Server-Eintrags, hart hoechstens MAX_AGE_CAP_SEC ("unendlich" = die Obergrenze). Ein Treffer mit max-age sendet kein
//   `Age` (der Browser zoege es ab), nur `X-SlopDogs-Cache-Age`. Unbekanntes Alter (NaN): `private, no-cache`.
// - stale-while-revalidate: bei "unendlich" ein Tag, bei N Sekunden N. Nach Ablauf von max-age darf der Browser die alte
//   Fassung also noch einmal zeigen, waehrend er im Hintergrund neu laedt — eine Code-Aenderung erreicht ihn mit dem
//   zweiten Aufruf nach Ablauf, nicht schon nach fuenf Minuten.
// - Alles andere bekommt `private, no-cache` (TTL 0, fluechtig, live, eigene Query oder eigener Body, Lobby): gespeichert
//   werden darf, aber jede Nutzung fragt mit dem ETag nach (304).
import type { CacheClass } from './CacheClass';
import type { ResultCacheTtl } from './ResultCacheTtl';

/** Was der Ergebnis-Cache ueber den Kennel und den Aufrufer weiss (KennelResultCache.lookup). */
export interface KennelHttpCacheBasis {
    /** Die TTL, mit der der Ergebnis-Cache ablegt (resultCacheTtl bzw. das Fenster der Startseiten). */
    ttl: ResultCacheTtl;
    klasse: CacheClass;
    /** Der Scope ist geteilt (`anon`, `landing`): die Ausgabe haengt nicht am Aufrufer. */
    shared: boolean;
}

export interface KennelHttpCacheInput {
    /** null: der Ergebnis-Cache ist aus oder nicht befragt — dann wird nur revalidiert. */
    basis: KennelHttpCacheBasis | null;
    /** Keine eigene Query (ausser `version`), kein eigener Body (KennelAusgabe.standardEingabe). */
    standard: boolean;
    /** Der Lauf hat jsonStore oder keys benutzt (KeyRunState.personalUses); ein Treffer des Caches: false. */
    personal: boolean;
    /** Lobby: HTML oder JSON je nach Accept unter derselben Adresse. */
    lobby: boolean;
    /** Alter eines Treffers in Sekunden (0 nach einem Lauf); max-age ist die Restfrische. Nicht endlich: nur revalidieren. */
    ageSec?: number;
    /** Der Lauf ist nicht der gewoehnliche (KennelResultCache.unsteadyRun) oder die Shell fiel aus: nur revalidieren. */
    unsteady?: boolean;
    /** Der Aufrufer darf den Kennel bearbeiten (Besitzer, Editor): er sieht nach dem Speichern sofort den neuen Stand. */
    editor?: boolean;
    /** Der Aufrufer ist angemeldet (Sitzung oder Bearer): ohne Auskunft des Ergebnis-Caches dann `no-store`. */
    signedIn?: boolean;
}

export class KennelHttpCache {
    /** Obergrenze fuer max-age: so lange sieht ein Browser hoechstens eine alte Ausgabe ohne nachzufragen. */
    static readonly MAX_AGE_CAP_SEC = 300;
    /** stale-while-revalidate fuer "unendlich": die Ausgabe aendert sich nur mit dem Code. */
    static readonly INFINITE_STALE_SEC = 86_400;
    /** Speichern ja (nur der Browser), ohne Rueckfrage nie. */
    static readonly REVALIDATE = 'private, no-cache';
    /** Ein Lauf, der am Nutzer haengt: gar nicht speichern (wie die Dateien eines solchen Laufs). */
    static readonly NO_STORE = 'private, no-store';
    /** Das Alter eines Treffers, auch wenn `Age` wegen max-age fehlt. */
    static readonly AGE_HEADER = 'X-SlopDogs-Cache-Age';
    /** Jede Ausgabe unter /k/ nach dieser Regel: der Scope (geteilt oder je Nutzer) haengt an Sitzung und Bearer. */
    static readonly VARY = ['Cookie', 'Authorization'] as const;

    /** `Vary: Cookie, Authorization` dazu, ohne ein vorhandenes Vary (Origin, Accept-Encoding) zu verlieren. */
    static addVary(res: { getHeader?(name: string): unknown; setHeader(name: string, value: string): unknown }): void {
        const current = String(res.getHeader?.('Vary') ?? '')
            .split(',')
            .map((f) => f.trim())
            .filter(Boolean);
        for (const field of KennelHttpCache.VARY) if (!current.some((f) => f.toLowerCase() === field.toLowerCase())) current.push(field);
        res.setHeader('Vary', current.join(', '));
    }

    static header(input: KennelHttpCacheInput): string {
        const basis = input.basis;
        if (input.personal || (basis && !basis.shared)) return KennelHttpCache.NO_STORE;
        if (!basis) return input.signedIn ? KennelHttpCache.NO_STORE : KennelHttpCache.REVALIDATE;
        if (input.editor || !input.standard || input.lobby || input.unsteady) return KennelHttpCache.REVALIDATE;
        if (basis.klasse !== 'rein' || !basis.ttl.enabled) return KennelHttpCache.REVALIDATE;
        const age = input.ageSec ?? 0;
        if (!Number.isFinite(age)) return KennelHttpCache.REVALIDATE;
        const cap = KennelHttpCache.MAX_AGE_CAP_SEC;
        // Restfrische im Browser: hart hoechstens die Obergrenze, nie ueber das Ende des Server-Eintrags hinaus.
        const fresh = basis.ttl.infinite ? cap : Math.min(basis.ttl.seconds - Math.max(0, Math.floor(age)), cap);
        if (!(fresh > 0)) return KennelHttpCache.REVALIDATE;
        const stale = basis.ttl.infinite ? KennelHttpCache.INFINITE_STALE_SEC : Math.min(basis.ttl.seconds, cap);
        return `private, max-age=${fresh}, stale-while-revalidate=${stale}`;
    }

    /** Darf der Browser die Ausgabe ohne Rueckfrage halten? Dann kein `Age` (er zoege es von max-age ab). */
    static hasMaxAge(cacheControl: string): boolean {
        return /(^|,)\s*max-age=/i.test(cacheControl);
    }

    /**
     * Die Seite eines Kennels fuer einen anonymen Standard-Aufruf (/kennels): derselbe Weg wie GET /k/<id> ohne Anmeldung,
     * nur ohne Lauf — die Huelle haengt nicht am Nutzer; persoenlich hat wie dort keinen geteilten Scope (scopeFor). `anonymousAccess`: darf ein Anonymer den Kennel sehen?
     */
    static forAnonymousPage(ttl: ResultCacheTtl, klasse: CacheClass, anonymousAccess: boolean): string {
        return KennelHttpCache.header({
            basis: { ttl, klasse, shared: anonymousAccess && klasse !== 'persoenlich' },
            standard: true,
            personal: false,
            lobby: false,
        });
    }
}
