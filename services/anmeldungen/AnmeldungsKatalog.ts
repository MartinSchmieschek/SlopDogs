// Welche Anmeldung verlangen die geladenen Base-Dogs? (Anmeldung als Baustein)
//
// Die Quelle ist `static anmeldung` an den Klassen (core `anmeldungenOf`), gelesen aus genau den Base-Dogs, die die
// Konfig geladen hat (AppConfig.dogs, ohne die, die nicht aufstehen konnten). Eine feste Liste im Server gibt es
// nicht: ein neues Paket mit `anmeldung` erscheint ohne Server-Aenderung in REST, MCP und auf der Account-Seite.
//
// Gruppiert wird je Baustein: alle google-Anforderungen sind EINE Verbindung (die Rechte vereinigt), apiKey je Alias.
import { anmeldungenOf } from '@martinschmieschek/slopdogs-core';
import type { DogPackage } from '../BaseDogPacks';
import { domainGedeckt, type KeyStoreService, type KeyView } from '../KeyStoreService';
import { GoogleRechte } from '../verbindungen/GoogleOAuth';
import type { GoogleVerbindungen } from '../verbindungen/GoogleVerbindungen';

/** Ein Dog, der eine Anforderung stellt — mit Paket, damit man weiss, woher er kommt. */
export interface VerlangtVon {
    dog: string;
    paket: string | null;
    version: string | null;
    wozu: string;
    /** google: die Rechte dieses Dogs. */
    rechte?: string[];
    /** apiKey: die Domains dieses Dogs. */
    domains?: string[];
}

export interface GoogleAnforderung {
    art: 'google';
    /** Vereinigung der Rechte aller verlangenden Dogs. */
    rechte: string[];
    verlangtVon: VerlangtVon[];
}

export interface ApiKeyAnforderung extends ApiKeyKatalogFelder {
    art: 'apiKey';
    alias: string;
    /** Vereinigung der Domains aller verlangenden Dogs. */
    domains: string[];
    verlangtVon: VerlangtVon[];
}

/**
 * core 0.3.9: der Eintrag auf der Kontoseite, wie ihn der Base-Dog deklariert (Titel, Beschreibung, Hinweis, Bezugslink,
 * Einrichtungsseite) — vom ersten Dog, der das Feld nennt. core hat die Felder schon geprueft (https, Pfad unter /api/).
 */
export interface ApiKeyKatalogFelder {
    titel?: string;
    beschreibung?: string;
    hinweis?: string;
    bezugUrl?: string;
    einrichtenPfad?: string;
}

const KATALOG_FELDER = ['titel', 'beschreibung', 'hinweis', 'bezugUrl', 'einrichtenPfad'] as const;

export type Anforderung = GoogleAnforderung | ApiKeyAnforderung;

/** Eine Anforderung aus Sicht eines Nutzers. Anonym fehlen `erfuellt` und alles Persoenliche. */
export type AnforderungsStand = Anforderung & {
    erfuellt?: boolean;
    /** google: Rechte, die die Verbindung (noch) nicht traegt. */
    fehlendeRechte?: string[];
    /** google: das verbundene Konto. */
    kontoMail?: string | null;
    /** apiKey: Domains, die keiner der vorhandenen Keys abdeckt (Hinweis, erfuellt bleibt true). */
    fehlendeDomains?: string[];
    /** apiKey (Teil 6): die eigenen Schluessel unter dem Alias, maskiert, aelteste zuerst (so waehlt der Lauf). */
    schluessel?: KeyView[];
};

/** Was die Account-Seite, GET /api/anmeldungen und list_keys zeigen. Nie ein Token, nie ein Refresh-Token. */
export interface AnmeldungsAuskunft {
    angemeldet: boolean;
    anforderungen: AnforderungsStand[];
    google: {
        /** Kann dieser Server ueberhaupt verbinden (Client-ID/Secret und Master-Key da)? */
        verfuegbar: boolean;
        /** Relativ zum Dienst; im Browser oeffnen (Session). */
        verbindenPfad: string;
        /** Nur angemeldet. */
        verbindung?: {
            verbunden: boolean;
            kontoMail: string | null;
            rechte: string[];
            createdAt: string | null;
            lastUsedAt: string | null;
            /** Google nimmt die Verbindung nicht mehr an (abgelaufen/widerrufen): neu verbinden. */
            ungueltig: boolean;
            ungueltigSeit: string | null;
            /** Vorwarnung: seit wann verbunden, voraussichtlicher Ablauf (null = unbekannt), ob die Warnung faellig ist. */
            verbundenSeit: string | null;
            laeuftVoraussichtlichAb: string | null;
            ablaufHinweis: boolean;
        };
    };
}

export class AnmeldungsKatalog {
    static readonly VERBINDEN_PFAD_GOOGLE = '/auth/verbinden/google';

    private constructor(private readonly liste: readonly Anforderung[]) {}

    /** Aus den Instanzen der geladenen Base-Dogs (allBaseDogs) und ihrem Paket. */
    static ausBaseDogs(dogs: readonly object[], paketVon: (dog: object) => DogPackage | null): AnmeldungsKatalog {
        let google: GoogleAnforderung | null = null;
        const keys = new Map<string, ApiKeyAnforderung>();
        for (const dog of dogs) {
            const anmeldungen = anmeldungenOf(dog);
            if (anmeldungen.length === 0) continue;
            const name = String((dog as { name?: unknown }).name ?? (dog as { constructor: { name: string } }).constructor.name);
            const paket = paketVon(dog);
            const basis = { dog: name, paket: paket?.name ?? null, version: paket?.version ?? null };
            for (const a of anmeldungen) {
                if (a.art === 'google') {
                    google ??= { art: 'google', rechte: [], verlangtVon: [] };
                    google.rechte = AnmeldungsKatalog.vereinigt(google.rechte, a.rechte);
                    google.verlangtVon.push({ ...basis, wozu: a.wozu, rechte: [...a.rechte] });
                } else {
                    const eintrag = keys.get(a.alias) ?? { art: 'apiKey' as const, alias: a.alias, domains: [], verlangtVon: [] };
                    eintrag.domains = AnmeldungsKatalog.vereinigt(eintrag.domains, a.domains);
                    for (const feld of KATALOG_FELDER) {
                        const wert = (a as ApiKeyKatalogFelder)[feld];
                        if (typeof wert === 'string' && wert && eintrag[feld] === undefined) eintrag[feld] = wert;
                    }
                    eintrag.verlangtVon.push({ ...basis, wozu: a.wozu, domains: [...a.domains] });
                    keys.set(a.alias, eintrag);
                }
            }
        }
        const liste: Anforderung[] = [];
        if (google) liste.push(google);
        liste.push(...[...keys.values()].sort((a, b) => (a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0)));
        return new AnmeldungsKatalog(liste);
    }

    get anforderungen(): readonly Anforderung[] {
        return this.liste;
    }

    /** Die Rechte, die das Verbinden mit Google verlangt: Vereinigung aller google-Anforderungen. Leer = niemand braucht Google. */
    get googleRechte(): string[] {
        const google = this.liste.find((a): a is GoogleAnforderung => a.art === 'google');
        return google ? [...google.rechte] : [];
    }

    /** Wer verlangt einen Key unter diesem Alias? (list_keys: „verlangt von“) */
    verlangtVonAlias(alias: string): VerlangtVon[] {
        const eintrag = this.liste.find((a): a is ApiKeyAnforderung => a.art === 'apiKey' && a.alias === alias);
        return eintrag ? eintrag.verlangtVon.map((v) => ({ ...v })) : [];
    }

    /**
     * Der Stand fuer einen Aufrufer. Anonym: nur die Anforderungen. Angemeldet: erfuellt je Anforderung — google,
     * wenn die eigene Verbindung alle Rechte traegt; apiKey, wenn ein eigener Key mit dem Alias da ist (Teil 6: dazu die Liste
     * der eigenen Schluessel unter dem Alias).
     */
    async auskunftFuer(
        userId: string | null,
        quellen: { keyStore: KeyStoreService; keyOwner: string | null; google: GoogleVerbindungen },
    ): Promise<AnmeldungsAuskunft> {
        const google = { verfuegbar: quellen.google.verfuegbar, verbindenPfad: AnmeldungsKatalog.VERBINDEN_PFAD_GOOGLE };
        if (!userId) {
            return { angemeldet: false, anforderungen: this.liste.map((a) => AnmeldungsKatalog.kopie(a)), google };
        }
        const verbindung = await quellen.google.status(userId);
        const ablauf = verbindung ? await quellen.google.ablauf(userId) : null;
        const keys = quellen.keyOwner && quellen.keyStore.enabled ? await quellen.keyStore.list(quellen.keyOwner) : [];
        const anforderungen: AnforderungsStand[] = this.liste.map((a) => {
            if (a.art === 'google') {
                const fehlend = verbindung ? GoogleRechte.fehlende(a.rechte, verbindung.rechte) : [...a.rechte];
                return {
                    ...AnmeldungsKatalog.kopie(a),
                    erfuellt: !!verbindung && !verbindung.ungueltigSeit && fehlend.length === 0,
                    fehlendeRechte: fehlend,
                    kontoMail: verbindung?.kontoMail ?? null,
                };
            }
            const eigene = keys.filter((k) => k.alias === a.alias);
            return {
                ...AnmeldungsKatalog.kopie(a),
                erfuellt: eigene.length > 0,
                ...(eigene.length > 0
                    ? { fehlendeDomains: a.domains.filter((d) => !eigene.some((k) => domainGedeckt(k.allowedDomains, d))) }
                    : {}),
                schluessel: eigene,
            };
        });
        return {
            angemeldet: true,
            anforderungen,
            google: {
                ...google,
                verbindung: {
                    verbunden: !!verbindung,
                    kontoMail: verbindung?.kontoMail ?? null,
                    rechte: verbindung?.rechte ?? [],
                    createdAt: verbindung?.createdAt ?? null,
                    lastUsedAt: verbindung?.lastUsedAt ?? null,
                    ungueltig: !!verbindung?.ungueltigSeit,
                    ungueltigSeit: verbindung?.ungueltigSeit ?? null,
                    verbundenSeit: ablauf?.verbundenSeit ?? verbindung?.createdAt ?? null,
                    laeuftVoraussichtlichAb: ablauf?.laeuftVoraussichtlichAb ?? null,
                    ablaufHinweis: ablauf?.hinweisFaellig ?? false,
                },
            },
        };
    }

    private static kopie(a: Anforderung): Anforderung {
        return a.art === 'google'
            ? { art: 'google', rechte: [...a.rechte], verlangtVon: a.verlangtVon.map((v) => ({ ...v })) }
            : {
                  art: 'apiKey',
                  alias: a.alias,
                  domains: [...a.domains],
                  verlangtVon: a.verlangtVon.map((v) => ({ ...v })),
                  ...AnmeldungsKatalog.katalogFelder(a),
              };
    }

    private static katalogFelder(a: ApiKeyKatalogFelder): ApiKeyKatalogFelder {
        const out: ApiKeyKatalogFelder = {};
        for (const feld of KATALOG_FELDER) if (typeof a[feld] === 'string') out[feld] = a[feld];
        return out;
    }

    private static vereinigt(a: readonly string[], b: readonly string[]): string[] {
        return [...new Set([...a, ...b])].sort();
    }
}
