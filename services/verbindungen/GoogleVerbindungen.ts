// Google-Verbindungen der Nutzer zur Laufzeit (Anmeldung als Baustein).
//
//   - Access-Token nur im RAM, je Nutzer, bis kurz vor Ablauf; erneuert ueber den Refresh-Token. Gleichzeitige
//     Erneuerungen fuer denselben Nutzer teilen sich eine Anfrage. Ein Neustart holt neu.
//   - Ein Base-Dog bekommt nie ein Token, sondern eine GoogleVerbindung: sie kann nur `fetch` auf erlaubte
//     Google-Hosts (https, Standard-Port, keine Zugangsdaten in der URL), setzt den Bearer selbst und folgt
//     keiner Umleitung. Der Token landet zusaetzlich im Scrub des Laufs (KeyRunState), falls ein Dog ihn doch
//     irgendwo spiegelt.
//   - Kein Rueckgriff auf den Kennel-Besitzer fuer die volle Verbindung: sie gehoert genau dem Ausfuehrenden. Einzige
//     Ausnahme ist die Kennel-Ordner-Verbindung (Teil 5): nur lesen, nur der Ordner dieses Kennels im Drive des
//     Besitzers, nur fuer die Haende des Kennels (KennelOrdnerVerbindung).
//   - Trennen widerruft bei Google und loescht die Zeile; scheitert der Widerruf, wird trotzdem geloescht (Log).
import type { IVerbindung, VerbindungsAnfrage, VerbindungsLuecke } from '@martinschmieschek/slopdogs-core';
import type { IVerbindungsAnbieter, VerbindungsAnfrageAnAnbieter } from '@martinschmieschek/slopdogs-core/runtime';
import type { KeyRunState } from '../keysCapability';
import { GoogleOAuthKlient, GoogleRechte, VerbindungsFehler, type FetchFn } from './GoogleOAuth';
import type { SchreibEingabe, SchreibStand } from '../schreiben/SchreibEinstellung';
import type { SchreibZaehlung, VerbindungsSicht, VerbindungsStore } from './VerbindungsStore';
import { VerbindungsAblauf, type VerbindungsAblaufSicht } from './VerbindungsAblauf';
import { KennelOrdnerVerbindung, type KennelOrdnerGrenzen } from './KennelOrdnerVerbindung';

interface GecachterToken {
    token: string;
    ablaufMs: number;
}

/** Ob ein Lauf die Verbindung seines Nutzers hergeben darf — der Kennel-Lauf entscheidet (KennelRunHandler). */
export type VerbindungsFreigabe = () => boolean;

/** Teil 5: wer im Lauf die Kennel-Ordner-Verbindung bekommt — der Kennel-Lauf entscheidet (DogRunPolicy). */
export interface KennelOrdnerZugang {
    /** DogRunPolicy.kennelOrdnerErlaubt — erst gefragt, wenn ein Dog die Verbindung will (dann ist der Kennel gefuellt). */
    erlaubt(): boolean;
    /** Die Lineage des Kennels — derselbe Ordner `SlopDogs/<kennelId>`, in den die Ablage schreibt. */
    kennelId: string;
    /** Der Kennel-Besitzer: in seinem Drive liegt der Ordner, mit seiner Verbindung wird gelesen. */
    besitzerId: string;
    /** Groesste Datei und Besucher-Abrufe des Besitzers. Ohne: 25 MB, nichts gezaehlt. */
    grenzen?: KennelOrdnerGrenzen | null;
}

/** Was ein Kennel-Lauf ueber die Freigabe hinaus festlegt (core 0.3.8). Ohne: keine Gruende, keine Kennel-Ordner-Verbindung. */
export interface LaufVerbindungsRegeln {
    /**
     * Der Grund aus der Regel des Laufs (DogRunPolicy.verbindungsLueckeGrund, samt Bestaetigen-Pfad), oder null, wenn sie
     * die Verbindung erlaubt. Erst dann nennt der Anbieter den Zustand der eigenen Verbindung.
     */
    luecke?(): VerbindungsLuecke | null;
    kennelOrdner?: KennelOrdnerZugang | null;
}

/** Der Anbieter eines Laufs; `schliesse()` am Laufende — danach wirft jede Verbindung dieses Laufs. */
export interface LaufVerbindungsAnbieter extends IVerbindungsAnbieter {
    freigegeben(): boolean;
    schliesse(): void;
}

export interface GoogleVerbindungenOptionen {
    /** `fetch` fuer die Aufrufe der Dogs (Tests: ein Mock). */
    fetch?: FetchFn;
    now?: () => number;
    /** Wie lange eine Verbindung voraussichtlich gilt (Default: aus GOOGLE_VERBINDUNG_GUELTIG_TAGE). */
    ablauf?: VerbindungsAblauf;
}

/** Steht fuer eine unbrauchbare Besitzer-Verbindung in der Kennel-Ordner-Verbindung eines Editors: jede Anfrage scheitert. */
const KEINE_BESITZER_VERBINDUNG: IVerbindung = Object.freeze({
    art: 'google' as const,
    fetch: async (): Promise<Response> => {
        throw new Error('besitzer_verbindung_unbrauchbar');
    },
});

export class GoogleVerbindungen {
    /**
     * Die Hosts, an die eine GoogleVerbindung den Bearer schickt. Drive v3 (Metadaten, Download mit `alt=media`)
     * und der Upload (`/upload/drive/v3/files`, auch resumable: `308 Resume Incomplete` ohne Location geht durch) laufen alle ueber www.googleapis.com.
     * Ein weiterer Dienst kommt hier dazu, wenn ein Base-Dog ihn braucht — nie per Konfiguration von aussen.
     */
    static readonly ERLAUBTE_HOSTS: ReadonlySet<string> = new Set(['www.googleapis.com']);
    /** So lange vor dem Ablauf gilt ein Access-Token schon als abgelaufen. */
    static readonly PUFFER_MS = 120_000;
    /** Kopfzeilen, die ein Dog nicht selbst setzen darf (Bearer setzt die Verbindung, der Rest gehoert nicht hierher). */
    private static readonly GESPERRTE_KOEPFE = ['authorization', 'proxy-authorization', 'cookie', 'host'];

    // Echte private Felder: auch util.inspect/console.log auf den Dienst (oder auf deps, die ihn tragen) zeigt keine Tokens.
    readonly #tokens = new Map<string, GecachterToken>();
    readonly #laufend = new Map<string, Promise<string>>();
    readonly #generation = new Map<string, number>();
    private readonly fetchFn: FetchFn;
    private readonly now: () => number;
    private readonly ablaufRegel: VerbindungsAblauf;

    constructor(
        private readonly store: VerbindungsStore,
        private readonly oauth: GoogleOAuthKlient | null,
        optionen: GoogleVerbindungenOptionen = {},
    ) {
        this.fetchFn = optionen.fetch ?? ((url, init) => fetch(url, init));
        this.now = optionen.now ?? Date.now;
        this.ablaufRegel = optionen.ablauf ?? VerbindungsAblauf.ausEnv();
    }

    /** Ohne Client-ID/Secret oder ohne Master-Key: kein Verbinden, keine Verbindungen. */
    get verfuegbar(): boolean {
        return this.oauth !== null && this.store.aktiv;
    }

    get klient(): GoogleOAuthKlient | null {
        return this.oauth;
    }

    async status(userId: string): Promise<VerbindungsSicht | null> {
        if (!this.store.aktiv) return null;
        return this.store.finde(userId, 'google');
    }

    /** Teil 7.9: Schreib-Stufe, Tageslimit und heutiger Verbrauch der eigenen Verbindung; null ohne (oder ohne Master-Key). */
    async schreibStand(userId: string, now: Date = new Date(this.now())): Promise<SchreibStand | null> {
        if (!this.store.aktiv) return null;
        return this.store.schreibStand(userId, 'google', now);
    }

    /** Teil 7.9: Stufe/Limit der EIGENEN Verbindung setzen (die Tuer prueft die Anmeldung); null ohne Verbindung. */
    async setzeSchreiben(userId: string, eingabe: SchreibEingabe): Promise<SchreibStand | null> {
        if (!this.store.aktiv) return null;
        return this.store.setzeSchreiben(userId, 'google', eingabe, new Date(this.now()));
    }

    /** Teil 7.9: einen Besucher-Schreibvorgang atomar zaehlen (Stufe auch_andere, Tageslimit). */
    async zaehleSchreiben(userId: string, bytes: number, now: Date = new Date(this.now())): Promise<SchreibZaehlung> {
        if (!this.store.aktiv) return 'schreiben_aus';
        return this.store.zaehleSchreiben(userId, 'google', bytes, now);
    }

    /** Seit wann verbunden und wann die Verbindung voraussichtlich ablaeuft; null ohne Verbindung (oder ohne Master-Key). */
    async ablauf(userId: string): Promise<VerbindungsAblaufSicht | null> {
        const sicht = await this.status(userId);
        return sicht ? this.ablaufRegel.fuer(sicht.createdAt, this.now()) : null;
    }

    /**
     * Nach dem Callback: Rechte und Refresh-Token pruefen, Konto-Mail holen, ablegen. Fehlt der Refresh-Token oder
     * ein verlangtes Recht, wird nichts gespeichert und das frische Token bei Google widerrufen.
     */
    async verbindeMitCode(userId: string, code: string, codeVerifier: string, verlangt: readonly string[]): Promise<VerbindungsSicht> {
        const oauth = this.requireOauth();
        const antwort = await oauth.tauscheCode(code, codeVerifier);
        const fehlend = GoogleRechte.fehlende(verlangt, antwort.rechte);
        if (!antwort.refreshToken || fehlend.length > 0) {
            // Widerrufen nur, wenn es noch keine Verbindung gibt: mit include_granted_scopes gehoert das frische Token zum
            // selben Grant wie eine bestehende Verbindung — ein Widerruf naehme auch sie mit.
            const bestehend = await this.store.finde(userId, 'google').catch(() => null);
            if (!bestehend) await oauth.widerrufe(antwort.refreshToken ?? antwort.accessToken);
            if (!antwort.refreshToken) {
                throw new VerbindungsFehler(
                    'kein_refresh_token',
                    'Google hat keinen Refresh-Token geliefert. Nichts gespeichert. Bitte erneut verbinden und alle Rechte bestaetigen.',
                );
            }
            throw new VerbindungsFehler(
                'rechte_fehlen',
                `Google hat nicht alle verlangten Rechte erteilt (fehlt: ${fehlend.join(', ')}). Nichts gespeichert. Bitte erneut verbinden und alle Haken setzen.`,
            );
        }
        const kontoMail = await oauth.kontoMail(antwort.accessToken).catch(() => null);
        this.vergiss(userId);
        const sicht = await this.store.speichere(userId, 'google', {
            refreshToken: antwort.refreshToken,
            rechte: antwort.rechte,
            kontoMail,
        });
        this.#tokens.set(userId, { token: antwort.accessToken, ablaufMs: this.now() + antwort.expiresIn * 1000 });
        return sicht;
    }

    /** Trennen: bei Google widerrufen, Zeile loeschen, RAM leeren. Scheitert der Widerruf, wird trotzdem geloescht. */
    async trenne(userId: string): Promise<{ geloescht: boolean; widerrufen: boolean }> {
        this.vergiss(userId);
        let refreshToken: string | null = null;
        try {
            // Ohne Master-Key nicht lesbar: dann wird nur geloescht (Widerruf von Hand unter myaccount.google.com).
            if (this.store.aktiv) refreshToken = await this.store.refreshTokenVon(userId, 'google');
        } catch (err) {
            console.warn(
                `[verbindungen] Trennen: Refresh-Token nicht lesbar (${(err as VerbindungsFehler).code ?? 'Fehler'}) — Zeile wird geloescht.`,
            );
        }
        const widerrufen = refreshToken && this.oauth ? await this.oauth.widerrufe(refreshToken) : false;
        const geloescht = await this.store.loesche(userId, 'google');
        if (geloescht && !widerrufen) {
            console.warn(`[verbindungen] Trennen: Widerruf bei Google gescheitert (Nutzer ${userId}) — Zeile trotzdem geloescht.`);
        }
        this.vergiss(userId);
        return { geloescht, widerrufen };
    }

    /**
     * Ein Konto wird geloescht: Google best effort widerrufen (wie `trenne`), dann jede Verbindungszeile des Nutzers
     * loeschen, auch die eines Anbieters, den dieser Dienst nicht kennt. Wirft nur, wenn die DB nicht loeschen kann.
     */
    async vergissNutzer(userId: string): Promise<{ geloescht: number; widerrufen: boolean }> {
        const google = await this.trenne(userId);
        const weitere = await this.store.loescheAlle(userId);
        return { geloescht: (google.geloescht ? 1 : 0) + weitere, widerrufen: google.widerrufen };
    }

    /**
     * Der Anbieter fuer GENAU einen Lauf: die volle Verbindung nur fuer `nutzerId`, nur wenn `freigabe()` zustimmt, nur
     * wenn sie alle Rechte traegt, die der Dog verlangt. Sonst null — kein Rueckgriff auf andere Nutzer.
     *
     * Mit `regeln` (core 0.3.8): `luecke` nennt den Grund, warum es keine Verbindung gibt — zuerst die Regel des Laufs,
     * erst wenn sie erlaubt, den Zustand der eigenen Verbindung (nie einem Fremden, ob jemand verbunden ist).
     * `kennelVerbindung` gibt die Kennel-Ordner-Verbindung (Teil 5) mit der Verbindung des Kennel-Besitzers.
     */
    anbieterFuer(
        nutzerId: string | null,
        freigabe: VerbindungsFreigabe,
        lauf: KeyRunState | null,
        regeln: LaufVerbindungsRegeln = {},
    ): LaufVerbindungsAnbieter {
        let offen = true;
        const kennelOrdner = regeln.kennelOrdner ?? null;
        const volleFreigabe = (): boolean => offen && !!nutzerId && this.verfuegbar && freigabe();
        const ordnerFreigabe = (): boolean => offen && !!nutzerId && this.verfuegbar && !!kennelOrdner && kennelOrdner.erlaubt();
        return {
            // Der Nutzer-Namensraum (`nutzer:<id>:`) nur mit der vollen Verbindung. Nur mit der Kennel-Ordner-Verbindung ein
            // eigener (`ordner:<id>:`, core 0.3.8 `nurOrdner`, Nira): was ein Dog mit der vollen Verbindung abgelegt hat (die
            // ganze Drive-Liste), kommt so nie in einem Lauf an, der nur den Ordner lesen darf — und nie unter `anonym:`.
            freigegeben: () => volleFreigabe(),
            nurOrdner: () => !volleFreigabe() && ordnerFreigabe(),
            verbindung: async (anfrage: VerbindungsAnfrageAnAnbieter): Promise<IVerbindung | null> => {
                if (anfrage.art !== 'google' || !nutzerId || !volleFreigabe()) return null;
                const sicht = await this.store.finde(nutzerId, 'google');
                if (!sicht) return null;
                if (GoogleRechte.fehlende(anfrage.rechte, sicht.rechte).length > 0) return null;
                // Im Kennel-Lauf nur lesen (GET/HEAD): kein Base-Dog schreibt, loescht oder gibt frei — auch kein kuenftiger
                // und keiner mit Fehler. Schreiben bleibt den Server-Wegen mit direkteVerbindung (eigene Anmeldung).
                return new GoogleVerbindung(this, nutzerId, lauf, () => offen, true);
            },
            luecke: (anfrage: VerbindungsAnfrageAnAnbieter) => this.lueckeFuer(nutzerId, anfrage, regeln, freigabe, () => offen),
            kennelVerbindung: async (anfrage: VerbindungsAnfrageAnAnbieter): Promise<IVerbindung | null> => {
                if (anfrage.art !== 'google' || !nutzerId || !kennelOrdner || !ordnerFreigabe()) return null;
                // Die Verbindung des BESITZERS (nur lesen) — nur gueltig und mit den Rechten des Dogs. Liest der Besitzer selbst,
                // gibt es sonst keine. Liest ein anderer (Editor), entsteht die Ordner-Verbindung trotzdem, aber jede Anfrage
                // scheitert (Xata N2): getrennt, abgelaufen oder ohne Rechte waere sonst als `verbunden:false` ablesbar —
                // KennelOrdnerVerbindung.drive() meldet einheitlich 503 `kennel_ordner_nicht_lesbar`.
                const sicht = await this.store.finde(kennelOrdner.besitzerId, 'google').catch(() => null);
                const brauchbar = !!sicht && !sicht.ungueltigSeit && GoogleRechte.fehlende(anfrage.rechte, sicht.rechte).length === 0;
                if (!brauchbar && nutzerId === kennelOrdner.besitzerId) return null;
                return new KennelOrdnerVerbindung({
                    besitzerVerbindung: brauchbar
                        ? new GoogleVerbindung(this, kennelOrdner.besitzerId, lauf, () => offen, true)
                        : KEINE_BESITZER_VERBINDUNG,
                    besitzerId: kennelOrdner.besitzerId,
                    leserId: nutzerId,
                    kennelId: kennelOrdner.kennelId,
                    grenzen: kennelOrdner.grenzen ?? null,
                    offen: () => offen,
                });
            },
            schliesse: () => {
                offen = false;
            },
        };
    }

    /**
     * Warum es in diesem Lauf keine (volle) Verbindung gibt. Reihenfolge: anonym; die Regel des Laufs (fremder Kennel,
     * fremde Dogs, nicht bestaetigt — ohne Store-Abfrage); erst dann der Store: Dienst aus, keine Verbindung, ungueltig,
     * Rechte fehlen. Ohne `regeln.luecke` (aelterer Aufrufer) gilt eine verweigerte Freigabe als fremder Kennel.
     */
    private async lueckeFuer(
        nutzerId: string | null,
        anfrage: VerbindungsAnfrageAnAnbieter,
        regeln: LaufVerbindungsRegeln,
        freigabe: VerbindungsFreigabe,
        offen: () => boolean,
    ): Promise<VerbindungsLuecke | null> {
        if (anfrage.art !== 'google' || !offen()) return null;
        if (!nutzerId) return { grund: 'anonym' };
        const regel = regeln.luecke ? regeln.luecke() : freigabe() ? null : ({ grund: 'fremder_kennel' } as const);
        if (regel) return regel;
        if (!this.verfuegbar) return { grund: 'nicht_verfuegbar' };
        let sicht: VerbindungsSicht | null;
        try {
            sicht = await this.store.finde(nutzerId, 'google');
        } catch {
            return { grund: 'nicht_verfuegbar' };
        }
        if (!sicht) return { grund: 'nicht_verbunden' };
        if (sicht.ungueltigSeit) return { grund: 'verbindung_ungueltig' };
        if (GoogleRechte.fehlende(anfrage.rechte, sicht.rechte).length > 0) return { grund: 'rechte_fehlen' };
        return null;
    }

    /**
     * Die eigene Verbindung eines angemeldeten Nutzers fuer Server-Wege ausserhalb eines Kennel-Laufs (Datei-API,
     * Upload, MCP-Werkzeuge, Auslieferung `/k/datei?datei=` mit der Verbindung des Besitzers). Kein Rueckgriff auf andere
     * Nutzer.
     * Wirft mit klarem Code: `google_nicht_konfiguriert`/`verbindungen_aus` (503), `nicht_verbunden`,
     * `verbindung_ungueltig` (abgelaufen/widerrufen), `rechte_fehlen` (409).
     */
    async direkteVerbindung(userId: string, rechte: readonly string[]): Promise<GoogleVerbindung> {
        this.requireOauth();
        const sicht = await this.store.finde(userId, 'google');
        if (!sicht) throw new VerbindungsFehler('nicht_verbunden', 'Keine Google-Verbindung — bitte verbinden.', 409);
        if (sicht.ungueltigSeit) throw GoogleVerbindungen.ungueltig();
        const fehlend = GoogleRechte.fehlende(rechte, sicht.rechte);
        if (fehlend.length > 0) {
            throw new VerbindungsFehler(
                'rechte_fehlen',
                `Der Google-Verbindung fehlt das Recht ${fehlend.join(', ')} — bitte neu verbinden.`,
                409,
            );
        }
        return new GoogleVerbindung(this, userId, null);
    }

    private static ungueltig(): VerbindungsFehler {
        return new VerbindungsFehler(
            'verbindung_ungueltig',
            'Google nimmt die Verbindung nicht mehr an (abgelaufen oder widerrufen) — bitte neu verbinden.',
            401,
        );
    }

    /** Fuer GoogleVerbindung: ein gueltiger Access-Token des Nutzers (RAM, sonst erneuern). */
    async accessToken(userId: string): Promise<string> {
        const gecacht = this.#tokens.get(userId);
        if (gecacht && gecacht.ablaufMs - GoogleVerbindungen.PUFFER_MS > this.now()) return gecacht.token;
        const laufend = this.#laufend.get(userId);
        if (laufend) return laufend;
        const gen = this.#generation.get(userId) ?? 0;
        const anfrage = this.erneuere(userId, gen).finally(() => {
            if (this.#laufend.get(userId) === anfrage) this.#laufend.delete(userId);
        });
        this.#laufend.set(userId, anfrage);
        return anfrage;
    }

    /** Google lehnt den Token ab (401): beim naechsten Aufruf neu holen. */
    verwirfToken(userId: string, token: string): void {
        if (this.#tokens.get(userId)?.token === token) this.#tokens.delete(userId);
    }

    /** Fuer GoogleVerbindung: gedrosselt lastUsedAt nachziehen. */
    beruehre(userId: string): void {
        this.store.beruehre(userId, 'google');
    }

    /** Fuer GoogleVerbindung: der eigentliche Aufruf (Tests ersetzen ihn ueber die Optionen). */
    sende(url: string, init: RequestInit): Promise<Response> {
        return this.fetchFn(url, init);
    }

    /** Prueft eine Ziel-Adresse; wirft fuer alles, was den Bearer nicht bekommen darf. */
    static pruefeZiel(raw: string): URL {
        let url: URL;
        try {
            url = new URL(raw);
        } catch {
            throw new VerbindungsFehler('adresse_ungueltig', 'Keine gueltige Adresse.');
        }
        if (url.protocol !== 'https:') throw new VerbindungsFehler('nur_https', 'Die Google-Verbindung spricht nur https.');
        if (url.username || url.password)
            throw new VerbindungsFehler('adresse_ungueltig', 'Zugangsdaten in der Adresse sind nicht erlaubt.');
        if (url.port && url.port !== '443') throw new VerbindungsFehler('host_abgelehnt', 'Nur der Standard-Port ist erlaubt.');
        if (!GoogleVerbindungen.ERLAUBTE_HOSTS.has(url.hostname.toLowerCase())) {
            throw new VerbindungsFehler('host_abgelehnt', `Host nicht erlaubt fuer die Google-Verbindung: ${url.hostname.slice(0, 253)}`);
        }
        return url;
    }

    /** Die Kopfzeilen eines Dogs, ohne die gesperrten. */
    static kopfzeilenOhneGesperrte(raw: ConstructorParameters<typeof Headers>[0]): Headers {
        const headers = new Headers(raw);
        for (const name of GoogleVerbindungen.GESPERRTE_KOEPFE) headers.delete(name);
        return headers;
    }

    private async erneuere(userId: string, gen: number): Promise<string> {
        const oauth = this.requireOauth();
        const sicht = await this.store.finde(userId, 'google');
        if (!sicht) throw new VerbindungsFehler('nicht_verbunden', 'Keine Google-Verbindung.', 404);
        // Schon als ungueltig bekannt: Google nicht erneut fragen — erst Neu-Verbinden hilft.
        if (sicht.ungueltigSeit) throw GoogleVerbindungen.ungueltig();
        const chiffrat = await this.store.chiffratVon(userId, 'google');
        const refreshToken = await this.store.refreshTokenVon(userId, 'google');
        if (!refreshToken) throw new VerbindungsFehler('nicht_verbunden', 'Keine Google-Verbindung.', 404);
        let antwort;
        try {
            antwort = await oauth.erneuere(refreshToken);
        } catch (err) {
            // invalid_grant: abgelaufen (Testmodus: 7 Tage) oder widerrufen — sichtbar machen (UI, list_keys).
            if (err instanceof VerbindungsFehler && err.code === 'verbindung_ungueltig') {
                await this.store.markiereUngueltig(userId, 'google', chiffrat);
            }
            throw err;
        }
        // Getrennt, waehrend die Anfrage lief: das Token nicht mehr ablegen (und nicht zurueckschreiben).
        if ((this.#generation.get(userId) ?? 0) !== gen)
            throw new VerbindungsFehler('nicht_verbunden', 'Die Verbindung wurde getrennt.', 404);
        if (antwort.refreshToken && antwort.refreshToken !== refreshToken) {
            await this.store.ersetzeRefreshToken(userId, 'google', antwort.refreshToken, refreshToken);
            if ((this.#generation.get(userId) ?? 0) !== gen) {
                throw new VerbindungsFehler('nicht_verbunden', 'Die Verbindung wurde waehrenddessen getrennt oder neu verbunden.', 404);
            }
        }
        this.#tokens.set(userId, { token: antwort.accessToken, ablaufMs: this.now() + antwort.expiresIn * 1000 });
        return antwort.accessToken;
    }

    private vergiss(userId: string): void {
        this.#generation.set(userId, (this.#generation.get(userId) ?? 0) + 1);
        this.#tokens.delete(userId);
        this.#laufend.delete(userId);
    }

    private requireOauth(): GoogleOAuthKlient {
        if (!this.oauth)
            throw new VerbindungsFehler('google_nicht_konfiguriert', 'Google-Verbindungen sind auf diesem Server nicht eingerichtet.', 503);
        if (!this.store.aktiv)
            throw new VerbindungsFehler('verbindungen_aus', 'Verbindungen sind auf diesem Server aus (kein Master-Key).', 503);
        return this.oauth;
    }
}

/**
 * Die Verbindung, die ein Base-Dog in der Hand haelt. Sie traegt kein Token — nur den Nutzer und den Dienst, der
 * es fuer jeden Aufruf holt. JSON-serialisiert ist sie ein Platzhalter.
 */
export class GoogleVerbindung implements IVerbindung {
    readonly art = 'google' as const;
    // Echte private Felder: weder JSON, noch Object.keys, noch ein `as any` fuehrt zum Dienst (und von dort zum Token).
    readonly #dienst: GoogleVerbindungen;
    readonly #nutzerId: string;
    readonly #lauf: KeyRunState | null;
    readonly #offen: () => boolean;
    readonly #nurLesen: boolean;

    constructor(
        dienst: GoogleVerbindungen,
        nutzerId: string,
        lauf: KeyRunState | null,
        offen: () => boolean = () => true,
        /** true im Kennel-Lauf: nur GET und HEAD. */
        nurLesen = false,
    ) {
        this.#dienst = dienst;
        this.#nutzerId = nutzerId;
        this.#lauf = lauf;
        this.#offen = offen;
        this.#nurLesen = nurLesen;
    }

    async fetch(url: string, init: VerbindungsAnfrage = {}): Promise<Response> {
        if (!this.#offen()) throw new VerbindungsFehler('lauf_beendet', 'Die Verbindung gilt nur in ihrem Lauf.', 409);
        const methode = String(init.method ?? 'GET').toUpperCase();
        if (this.#nurLesen && methode !== 'GET' && methode !== 'HEAD') {
            throw new VerbindungsFehler('nur_lesen', 'Im Kennel-Lauf liest die Google-Verbindung nur (GET, HEAD).', 403);
        }
        const ziel = GoogleVerbindungen.pruefeZiel(url);
        const headers = GoogleVerbindungen.kopfzeilenOhneGesperrte(init.headers);
        // Nur diese Felder reisen weiter — kein `dispatcher` (Proxy, DNS, TLS), keine Umleitungs-Wahl des Dogs.
        // `duplex: 'half'` braucht ein Stream-Body (Upload); einen anderen Wert kennt fetch nicht.
        const sicher: RequestInit = {
            method: init.method,
            body: init.body,
            signal: init.signal,
            ...(init.duplex === 'half' ? { duplex: 'half' as const } : {}),
        };
        const token = await this.#dienst.accessToken(this.#nutzerId);
        this.#lauf?.remember(token);
        headers.set('authorization', `Bearer ${token}`);
        const res = await this.#dienst.sende(ziel.toString(), { ...sicher, headers, redirect: 'manual' });
        // Eine echte Umleitung (mit Location) folgt niemand. `308 Resume Incomplete` des Drive-Uploads (ohne Location)
        // ist keine Umleitung und geht an den Dog zurueck.
        if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400 && res.headers.has('location'))) {
            await res.body?.cancel().catch(() => undefined);
            throw new VerbindungsFehler('weiterleitung_abgelehnt', 'Google hat umgeleitet — die Verbindung folgt keiner Umleitung.', 502);
        }
        if (res.status === 401) this.#dienst.verwirfToken(this.#nutzerId, token);
        this.#dienst.beruehre(this.#nutzerId);
        return res;
    }

    toJSON(): string {
        return '[verbindung:google]';
    }
}
