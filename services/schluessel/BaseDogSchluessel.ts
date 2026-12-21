// API-Schluessel fuer Base-Dogs im Kennel-Lauf (Teil 6: Base-Dogs deklarieren ihre Schluessel).
//
// Ein Base-Dog deklariert `static anmeldung = [{ art: 'apiKey', alias, domains, wozu }]` und fragt im Lauf
// `kontext.schluessel(alias)` (core 0.3.6). Dieser Dienst baut je Lauf den Anbieter dafuer und entscheidet:
//
//   1. Ein eigener Schluessel des Ausfuehrenden unter dem Alias, gleich welche Nutzung — der eigene geht immer vor.
//   2. Sonst ein Schluessel des Kennel-Besitzers mit Nutzung `besucher` — nur in Kennels, deren Besitzer er ist, und nur,
//      solange sein Tageslimit fuer Besucher heute (Europe/Berlin) nicht erreicht ist. Anonyme Laeufe beginnen hier.
//   3. Sonst null: der Dog meldet klar, welcher Schluessel fehlt.
//
// Unter mehreren passenden Schluesseln gilt der aelteste, dessen Allowlist jede vom Dog verlangte Domain deckt.
//
// Der Dog bekommt nie den Klartext, sondern ein LaufSchluessel-Objekt: `fetch` ersetzt `{{key:<alias>}}` serverseitig
// (derselbe Abruf wie Sandbox-`keys.fetch`: https, Host von Schluessel UND Dog erlaubt, keine privaten Netze, gepinnte
// Adresse, keine Umleitung) und gibt eine Antwort ohne den Wert zurueck. Der Wert steht ab der Aufloesung im Scrub des
// Laufs (KeyRunState): Ergebnis, Fehler, Log und Snapshot tragen ihn nicht. Nach dem Lauf wirft jedes Objekt.
//
// Policy-Fix (core 0.3.9): einen Alias, den ein Plugin-Paket deklariert (PluginSchluesselSperre), bekommt nur eine Klasse
// aus genau diesem Paket, und nur als eigenen Schluessel des Ausfuehrenden — Schritt 2 (Besucher) entfaellt dafuer.
//
// Kein Rueckgriff auf fremde Kennels: ein freigegebener Schluessel des Besitzers gilt nur, wenn ihm der laufende Kennel
// gehoert — auch wenn seine Dogs in einem fremden Kennel stecken. Ein Schluessel macht den Lauf nicht persoenlich.
import type { ISchluessel, SchluesselAnfrage, SchluesselHerkunft } from '@martinschmieschek/slopdogs-core';
import type { ISchluesselAnbieter, SchluesselAnfrageAnAnbieter, VmGlobalCapabilityContext } from '@martinschmieschek/slopdogs-core/runtime';
import { KEY_ALIAS_RX, KeyStoreService, type UserKeyRow } from '../KeyStoreService';
import { KeyRunState, KeysCapability, KeysFetchError, nodeKeysNetwork, type KeysNetwork, type KeysNetzAntwort } from '../keysCapability';

/** Ein Fehler eines Base-Dog-Schluessels — der Text traegt nie einen Wert. */
export class SchluesselFehler extends Error {
    constructor(
        readonly code: string,
        message: string,
    ) {
        super(message);
        this.name = 'SchluesselFehler';
    }
}

/** Was ein Lauf ueber sich sagt. */
export interface SchluesselLauf {
    /** Wer ausfuehrt (Key-Store-Identitaet), oder null fuer anonyme Laeufe. */
    ausfuehrender: string | null;
    /**
     * Der Besitzer des laufenden Kennels, dessen Besucher-Schluessel hier gelten duerfen — oder null. Als Funktion erst
     * gefragt, wenn Schritt 2 noch zaehlt (die Pruefung auf Kopfversion und Bestaetigung kostet eine Abfrage), einmal je Lauf.
     */
    kennelBesitzer: string | null | (() => Promise<string | null>);
    /** Der Laufzustand: Scrub aller benutzten Werte. */
    run: KeyRunState;
}

/** Der Anbieter eines Laufs; `schliesse()` am Laufende — danach wirft jedes Schluessel-Objekt dieses Laufs. */
export interface LaufSchluesselAnbieter extends ISchluesselAnbieter {
    schliesse(): void;
}

/** Die Sperre der Plugin-Aliase (0.3.9) samt Paket einer Dog-Klasse. */
export interface BaseDogSchluesselSperre {
    istReserviert(alias: string): boolean;
    erlaubtFuerPaket(alias: string, paket: string | null): boolean;
}

export interface BaseDogSchluesselOptionen {
    network?: KeysNetwork;
    /** 0.3.9: Plugin-Aliase nur fuer Klassen ihres Pakets, nie fuer Besucher. Ohne: nichts reserviert. */
    sperre?: BaseDogSchluesselSperre;
    /** 0.3.9: das npm-Paket einer Dog-Klasse (BaseDogPacks.packageOf); ohne: keins — reservierte Aliase dann fuer niemanden. */
    paketVon?: (klasse: unknown) => { readonly name: string } | null;
    now?: () => Date;
    /** Frist je Abruf (ms). */
    timeoutMs?: number;
}

export class BaseDogSchluessel {
    static readonly TIMEOUT_MS = 30_000;
    private readonly network: KeysNetwork;
    private readonly now: () => Date;
    private readonly timeoutMs: number;
    private readonly sperre: BaseDogSchluesselSperre | null;
    private readonly paketVon: (klasse: unknown) => { readonly name: string } | null;

    constructor(
        private readonly store: KeyStoreService,
        optionen: BaseDogSchluesselOptionen = {},
    ) {
        this.network = optionen.network ?? nodeKeysNetwork;
        this.now = optionen.now ?? (() => new Date());
        this.timeoutMs = optionen.timeoutMs ?? BaseDogSchluessel.TIMEOUT_MS;
        this.sperre = optionen.sperre ?? null;
        this.paketVon = optionen.paketVon ?? (() => null);
    }

    /**
     * Wer fuehrt aus — aus Sicht des Key-Stores: die echte Nutzer-ID (keine gescopte `<user>:dog:<lineage>`-Identitaet),
     * der Super-User nur mit lokalem KEYSTORE_SUPERUSER_OWNER; sonst anonym.
     */
    ausfuehrenderVon(ctx: VmGlobalCapabilityContext | undefined): string | null {
        const userId = ctx?.userId;
        if (typeof userId === 'string' && userId.length > 0) return userId.includes(':dog:') ? null : userId;
        if (ctx?.isSuperUser) return this.store.identityOf({ user: null, isSuperUser: true });
        return null;
    }

    /** Der Anbieter fuer GENAU einen Lauf. */
    anbieterFuer(lauf: SchluesselLauf): LaufSchluesselAnbieter {
        let offen = true;
        const memo = new Map<string, Promise<ISchluessel | null>>();
        const quelle = lauf.kennelBesitzer;
        let besitzer: Promise<string | null> | null = null;
        const besitzerFuerBesucher = (): Promise<string | null> =>
            (besitzer ??= typeof quelle === 'function' ? quelle().catch(() => null) : Promise.resolve(quelle));
        return {
            schluessel: (anfrage: SchluesselAnfrageAnAnbieter): Promise<ISchluessel | null> => {
                const key = `${anfrage.alias}\u0000${[...(anfrage.domains ?? [])].join(',')}`;
                let pending = memo.get(key);
                if (!pending) {
                    pending = this.loese(lauf, anfrage, () => offen, besitzerFuerBesucher);
                    memo.set(key, pending);
                }
                return pending;
            },
            schliesse: () => {
                offen = false;
            },
        };
    }

    private async loese(
        lauf: SchluesselLauf,
        anfrage: SchluesselAnfrageAnAnbieter,
        offen: () => boolean,
        besitzerFuerBesucher: () => Promise<string | null>,
    ): Promise<ISchluessel | null> {
        if (!offen() || !this.store.enabled) return null;
        const alias = anfrage.alias;
        const domains = [...(anfrage.domains ?? [])];
        if (typeof alias !== 'string' || !KEY_ALIAS_RX.test(alias) || domains.length === 0) return null;
        const reserviert = this.sperre?.istReserviert(alias) === true;
        if (reserviert && !this.sperre!.erlaubtFuerPaket(alias, this.paketVon(anfrage.klasse)?.name ?? null)) return null;

        const { ausfuehrender } = lauf;
        if (ausfuehrender) {
            const eigener = await this.store.eigenerFuerDog(ausfuehrender, alias, domains);
            if (eigener) return this.baue(lauf, eigener, 'eigener', domains, offen);
        }
        if (reserviert) return null;
        const kennelBesitzer = await besitzerFuerBesucher();
        if (!offen()) return null;
        if (kennelBesitzer && kennelBesitzer !== ausfuehrender) {
            const fuerBesucher = await this.store.besucherSchluesselFuerDog(kennelBesitzer, alias, domains, this.now());
            if (fuerBesucher) return this.baue(lauf, fuerBesucher, 'besitzer', domains, offen);
        }
        return null;
    }

    private baue(
        lauf: SchluesselLauf,
        row: UserKeyRow,
        herkunft: SchluesselHerkunft,
        domains: string[],
        offen: () => boolean,
    ): LaufSchluessel {
        // Wirft KeyStoreError key_undecryptable:<alias> (Text ohne Wert) — kein stiller Rueckfall auf einen anderen Schluessel.
        const secret = this.store.decrypt(row);
        lauf.run.remember(secret);
        return new LaufSchluessel(
            {
                store: this.store,
                network: this.network,
                now: this.now,
                timeoutMs: this.timeoutMs,
                run: lauf.run,
                offen,
            },
            row,
            secret,
            herkunft,
            this.store.fingerabdruck(secret),
            domains,
        );
    }
}

interface LaufSchluesselUmgebung {
    store: KeyStoreService;
    network: KeysNetwork;
    now: () => Date;
    timeoutMs: number;
    run: KeyRunState;
    offen: () => boolean;
}

/** Die Kopfzeile, an der ein Base-Dog erkennt, dass der Rumpf die rohen Bytes sind (`bytes`, 0.15.0). */
export const ANTWORT_KOPF = 'x-slopdogs-antwort';

/** Wie `schluessel.fetch` den Rumpf liefert: `text` (UTF-8, Standard) oder `bytes` (unveraendert, ohne base64-Umweg). */
export type SchluesselAntwortArt = 'text' | 'bytes';

/** `SchluesselAnfrage` aus core, dazu die Rumpf-Art (0.15.0) — aeltere Dogs reichen sie nicht und bekommen Text. */
export type SchluesselAnfrageMitAntwort = SchluesselAnfrage & { antwort?: SchluesselAntwortArt; maxBytes?: number };

/** Status ohne Rumpf (Response wirft sonst). */
const OHNE_RUMPF = new Set([101, 204, 205, 304]);

/**
 * Der Schluessel, den ein Base-Dog in der Hand haelt. Zeile, Wert und Dienst liegen in echten privaten Feldern: weder
 * JSON, noch Object.keys, noch util.inspect, noch ein `as any` fuehren zum Wert.
 */
export class LaufSchluessel implements ISchluessel {
    readonly art = 'apiKey' as const;
    readonly alias: string;
    readonly herkunft: SchluesselHerkunft;
    readonly fingerabdruck: string;
    readonly #umgebung: LaufSchluesselUmgebung;
    readonly #row: UserKeyRow;
    readonly #secret: string;
    readonly #domains: readonly string[];

    constructor(
        umgebung: LaufSchluesselUmgebung,
        row: UserKeyRow,
        secret: string,
        herkunft: SchluesselHerkunft,
        fingerabdruck: string,
        domains: readonly string[],
    ) {
        this.#umgebung = umgebung;
        this.#row = row;
        this.#secret = secret;
        this.#domains = Object.freeze([...domains]);
        this.alias = row.alias;
        this.herkunft = herkunft;
        this.fingerabdruck = fingerabdruck;
    }

    /**
     * Wie `keys.fetch`; dazu (0.15.0) `antwort: 'bytes'` mit `maxBytes` (1..8 MB, Standard 5 MB): der Rumpf der Response
     * sind dann die bereinigten Bytes selbst (`arrayBuffer()`), erkennbar an der Kopfzeile `x-slopdogs-antwort: bytes`.
     * base64 gibt es nur auf dem Sandbox-Weg (`keys.fetch`), ein Base-Dog bekommt die Bytes ohne Umweg.
     */
    async fetch(url: string, init: SchluesselAnfrageMitAntwort = {}): Promise<Response> {
        const u = this.#umgebung;
        const name = `schluessel.fetch (${this.alias})`;
        if (!u.offen()) throw new SchluesselFehler('lauf_beendet', `${name}: the key is only valid during its run`);
        let ergebnis: KeysNetzAntwort;
        try {
            const request = KeysCapability.parseRequest(
                url,
                {
                    method: init.method,
                    headers: LaufSchluessel.kopfzeilen(init.headers),
                    body: init.body,
                    ...(init.antwort !== undefined ? { antwort: init.antwort } : {}),
                    ...(init.maxBytes !== undefined ? { maxBytes: init.maxBytes } : {}),
                },
                name,
                true,
            );
            const aliases = KeysCapability.aliasesIn(request);
            if (aliases.length === 0 || aliases.some((a) => a !== this.alias)) {
                throw new KeysFetchError(`${name}: use exactly the placeholder {{key:${this.alias}}}`);
            }
            // Genau EIN Platzhalter: der Dog setzt ihn einmal (Kopfzeile oder Query). Ein zweiter kam ueber Laufdaten
            // herein (Query eines Besuchers in Pfad oder Body) und wuerde den Wert an eine Stelle tragen, die der Dog
            // nicht vorgesehen hat — abgelehnt, bevor ein Wert eingesetzt wird.
            if (KeysCapability.platzhalterAnzahl(request) !== 1) {
                throw new KeysFetchError(`${name}: the placeholder {{key:${this.alias}}} may appear only once`);
            }
            KeysCapability.hostOhnePlatzhalter(request.url, name);
            const row = this.#row;
            ergebnis = await KeysCapability.abrufMitSchluesseln(
                u.store,
                u.network,
                u.run,
                request,
                new Map([[this.alias, { row, secret: this.#secret }]]),
                {
                    name,
                    streng: true,
                    auchErlaubtDurch: this.#domains,
                    timeoutMs: u.timeoutMs,
                    ...(init.signal ? { signal: init.signal } : {}),
                    kontingent: async () => {
                        // Besucher zuerst (Limit des Besitzers), dann die allgemeine Quota des Schluessels (falls gesetzt).
                        if (this.herkunft === 'besitzer' && !(await u.store.zaehleBesucher(row, u.now()))) return 'besucher_limit_erreicht';
                        if (!(await u.store.consumeQuota(row, u.now()))) return 'quota_exceeded';
                        return null;
                    },
                },
            );
        } catch (err) {
            // Nur eigene Fehler (KeysFetchError: feste, bereinigte Texte) gehen mit Text hinaus; alles andere (Datenbank,
            // Laufzeit) nur als feste Kategorie — sein Text koennte Hosts, Ports oder Interna nennen.
            if (!(err instanceof KeysFetchError)) throw new SchluesselFehler('schluessel_fehler', `${name}: failed (internal error)`);
            const text = u.run.scrubText(String(err.message));
            const code = /^([a-z][a-z_]*)(?::|$)/.exec(text)?.[1] || 'schluessel_fehler';
            throw new SchluesselFehler(code, text.startsWith(name) ? text : `${name}: ${text}`);
        }
        if (ergebnis.status >= 300 && ergebnis.status < 400 && ergebnis.headers.location) {
            throw new SchluesselFehler('weiterleitung_abgelehnt', `${name}: the service redirected — keys follow no redirect`);
        }
        if (ergebnis.status < 200 || ergebnis.status > 599) {
            throw new SchluesselFehler('status_ungueltig', `${name}: unexpected status ${ergebnis.status}`);
        }
        const headers = new Headers();
        for (const [kopf, wert] of Object.entries(ergebnis.headers)) {
            // Gepackte Antworten sind schon entpackt; Laengen stimmen nach dem Scrub nicht mehr. Die Marke der Rumpf-Art
            // setzt nur der Server.
            if (kopf === 'content-encoding' || kopf === 'content-length' || kopf === 'transfer-encoding' || kopf === ANTWORT_KOPF) continue;
            try {
                headers.append(kopf, wert);
            } catch {
                /* eine Kopfzeile, die Headers nicht annimmt, faellt weg */
            }
        }
        if (ergebnis.bytes) headers.set(ANTWORT_KOPF, 'bytes');
        if (OHNE_RUMPF.has(ergebnis.status)) return new Response(null, { status: ergebnis.status, headers });
        return new Response(ergebnis.bytes ? LaufSchluessel.strom(ergebnis.bytes) : ergebnis.body, { status: ergebnis.status, headers });
    }

    /**
     * Die Bytes als Strom — die Response haelt so keine zweite Kopie; `arrayBuffer()` liest sie einmal aus. Ein Buffer, der
     * nur einen Ausschnitt seines Speichers belegt (Node-Pool, Socket-Chunk), wird kopiert: ueber `.buffer` saehe ein Dog
     * sonst fremde Bytes.
     */
    private static strom(bytes: Buffer): ReadableStream<Uint8Array> {
        const eigen =
            bytes.byteOffset === 0 && bytes.buffer.byteLength === bytes.length
                ? new Uint8Array(bytes.buffer, 0, bytes.length)
                : new Uint8Array(bytes);
        return new ReadableStream<Uint8Array>({
            start(c) {
                if (eigen.length > 0) c.enqueue(eigen);
                c.close();
            },
        });
    }

    toJSON(): string {
        return `[schluessel:${this.alias}]`;
    }

    [Symbol.for('nodejs.util.inspect.custom')](): string {
        return this.toJSON();
    }

    /** Kopfzeilen als Objekt — auch wenn ein Dog doch ein Headers-Objekt oder Paare reicht. */
    private static kopfzeilen(raw: unknown): Record<string, string> | undefined {
        if (!raw) return undefined;
        if (raw instanceof Headers || Array.isArray(raw))
            return Object.fromEntries(new Headers(raw as ConstructorParameters<typeof Headers>[0]).entries());
        return raw as Record<string, string>;
    }
}
