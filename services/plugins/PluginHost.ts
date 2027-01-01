// Was der Server einem Plugin gibt (core `IPluginHost`, Teil 7.8): allgemeine Dienste, nichts Dienst-Eigenes.
//
//   - basis/verbindenPfad: Adressen nach aussen, wie beim Verbinden (GOOGLE_OAUTH_REDIRECT_BASE).
//   - verbindung: die eigene Google-Verbindung eines Nutzers (GoogleVerbindungen.direkteVerbindung) — fuer Werkzeuge und
//     Routen des angemeldeten Nutzers und fuer die Heilung des Besitzers beim Start; kein Rueckgriff auf andere Nutzer.
//     Fehler kommen als `VerbindungsFehler` (Name, Code, Status) — so erkennt sie das Plugin ohne Server-Import.
//   - verbindungsStatus: Konto, seit wann, voraussichtlicher Ablauf — nie ein Token.
//   - freigaben: die Tabelle DateiFreigabe (allgemeine Ablage: oeffentliche ID → Datei eines Besitzers).
//   - fetch: nach aussen ohne Cookies (das globale `fetch`, zur Aufrufzeit gelesen; Tests reichen ihr eigenes).
//   - core 0.3.9, nur am Host eines Plugins (`fuerPlugin`): speicher/speicherGlobal (PluginSpeicher, Dog-Code kommt nicht
//     dran) und schluessel (Klartext NUR der eigenen, vom eigenen Paket deklarierten Aliase, nur des Nutzers selbst).
//   - transaktionsSpeicher: derselbe globale Speicher mit Sperren und Transaktionen.
//   - kennels (PluginKennels): nur fuer Pakete, denen die App-Config das Recht `kennels` gibt (`pluginRechte`).
//   - altbestand: nur fuer das Paket, dem die App-Config einen frueheren Bestand zuordnet (`pluginAltbestand`).
//   - Projekt-Dog Phase 5, nur am Host des Plugins `shell`: shellLauf (Faehigkeit `kennel_lauf`, services/shell/ShellKennelLauf.ts).
import type {
    IPluginFreigaben,
    IPluginHost,
    IPluginSpeicher,
    IVerbindung,
    PluginDateiGrenzen,
    PluginVerbindungsStatus,
    VerbindungsArt,
} from '@martinschmieschek/slopdogs-core';
import { AnmeldungsKatalog } from '../anmeldungen/AnmeldungsKatalog';
import type { DateiFreigaben } from '../dateien/DateiFreigaben';
import { GoogleOAuthKlient, VerbindungsFehler } from '../verbindungen/GoogleOAuth';
import type { GoogleVerbindungen } from '../verbindungen/GoogleVerbindungen';
import type { DateiGrenzen } from '../dateien/DateiGrenzen';
import type { KeyStoreService } from '../KeyStoreService';
import type {
    ShellKennelAuskunft,
    ShellKennelAuskunftDaten,
    ShellSchluesselErgebnis,
    ShellStartPruefung,
    ShellStartUrteil,
} from '../shell/ShellKennelAuskunft';
import type { ShellKennelLauf, ShellLaufAnfrage, ShellLaufErgebnis } from '../shell/ShellKennelLauf';
import type { IPluginKennels } from './PluginKennels';
import { PluginSpeicher, type IPluginTransaktionsSpeicher, type PluginSpeicherAblage } from './PluginSpeicher';

/** Was die App-Config einem Paket ueber das Uebliche hinaus erlaubt. */
export type PluginRecht = 'kennels';
export type PluginRechte = Readonly<Record<string, readonly PluginRecht[]>>;

/** Daten eines Plugins aus einer frueheren Ablage, nur zum Vorlesen; die Form kennt das Plugin. */
export interface PluginAltbestand {
    liste(): Promise<readonly string[]>;
    lies(id: string): Promise<unknown>;
}

/** Was `host.schluessel` vom Key-Store braucht. */
export type PluginSchluesselQuelle = Pick<KeyStoreService, 'enabled' | 'eigenerFuerDog' | 'decrypt' | 'touch'>;

/** Wem ein Host gehoert (core 0.3.9): Name des Plugins, die Aliase seines Pakets samt Domains und das Paket selbst. */
export interface PluginIdentitaet {
    readonly name: string;
    readonly aliase: ReadonlyMap<string, readonly string[]>;
    /**
     * Das npm-Paket, aus dem das Plugin kommt (PluginRegistry: Paket der Klasse). Daran haengen die Rechte aus der App-Config;
     * fehlt es, bekommt das Plugin keine.
     */
    readonly paket?: string;
}

export interface PluginHostOptionen {
    google: GoogleVerbindungen;
    freigaben: DateiFreigaben;
    /** Basis nach aussen; Standard wie das Verbinden (GoogleOAuthKlient.basisAus). */
    basis?: () => string;
    /** `fetch` nach aussen (Tests: eine Attrappe); Standard das globale, zur Aufrufzeit gelesen. */
    fetch?: typeof fetch;
    log?: (stufe: 'info' | 'warn', text: string) => void;
    now?: () => number;
    /** Teil 8 (Punkt 4): die Datei-Grenzen je Nutzer (`dateiGrenzen`). Ohne: der Host bietet die Methode nicht an. */
    grenzen?: Pick<DateiGrenzen, 'maxDateiBytes'>;
    /** Teil 5: der Besitzer eines Kennels (Lineage-ID) oder null (`istKennelBesitzer`). Ohne: keine Kennel-Ordner-Ablage. */
    kennelBesitzer?: (kennelId: string) => Promise<string | null>;
    /** core 0.3.9: die JSON-Ablage fuer den Plugin-Speicher. Ohne: kein `speicher`. */
    speicher?: PluginSpeicherAblage;
    /** Eigene Ablagen je npm-Paket (App-Config `pluginAblage`); wer hier fehlt, legt in `speicher` ab. */
    eigeneAblagen?: Readonly<Record<string, PluginSpeicherAblage>>;
    /** core 0.3.9: der Key-Store fuer `schluessel`. Ohne: kein `schluessel`. */
    schluesselQuelle?: PluginSchluesselQuelle;
    /** core 0.3.9: der Host gehoert genau diesem Plugin (gesetzt von `fuerPlugin`). */
    plugin?: PluginIdentitaet;
    /** Kennel-Shell-Prototyp: Auskunft ueber Faehigkeiten, Besitz und Gemini-Key eines Kennels (nur fuer die Plugins `shell` und `gemini`). */
    shellAuskunft?: ShellKennelAuskunft;
    /** Auskunft ueber Kennels und Laeufe als Besitzer — nur fuer Pakete mit dem Recht `kennels`. */
    kennels?: IPluginKennels;
    /** Rechte je npm-Paket (App-Config). Ohne: keine. */
    rechte?: PluginRechte;
    /** Frueherer Bestand je npm-Paket (App-Config). */
    altbestand?: Readonly<Record<string, PluginAltbestand>>;
    /** Projekt-Dog Phase 5: Laeufe fuer `kennel_lauf` (nur fuer das Plugin `shell`). Ohne: die Route `/lauf` antwortet 404. */
    shellLauf?: Pick<ShellKennelLauf, 'lauf'>;
}

export class ServerPluginHost implements IPluginHost {
    readonly verbindenPfad = AnmeldungsKatalog.VERBINDEN_PFAD_GOOGLE;
    readonly freigaben: IPluginFreigaben;
    readonly fetch: typeof fetch;
    private readonly google: GoogleVerbindungen;
    private readonly basisVon: () => string;
    private readonly logZiel: (stufe: 'info' | 'warn', text: string) => void;
    private readonly uhr: () => number;
    /** core 0.3.8: die groesste Datei dieses Nutzers (seine Einstellung). Fehlt ohne `grenzen`. */
    readonly dateiGrenzen?: (nutzerId: string) => Promise<PluginDateiGrenzen>;
    /** core 0.3.8 (Teil 5): ist der Nutzer Besitzer des Kennels? Fehlt ohne `kennelBesitzer`. */
    readonly istKennelBesitzer?: (nutzerId: string, kennelId: string) => Promise<boolean>;
    /** core 0.3.9: der Speicher dieses Plugins je Nutzer. Nur am Host eines Plugins mit Ablage. */
    readonly speicher?: (nutzerId: string) => IPluginSpeicher;
    /** core 0.3.9: der Speicher dieses Plugins ohne Nutzer. */
    readonly speicherGlobal?: () => IPluginSpeicher;
    /** core 0.3.9: der Klartext eines eigenen Aliases dieses Plugins fuer diesen Nutzer. */
    readonly schluessel?: (nutzerId: string, alias?: string) => Promise<string | null>;
    /** Nur am Host des Plugins `shell`: was die Shell-Seite ueber einen Kennel und den Besucher wissen darf. */
    readonly shellKennel?: (kennelId: string, nutzerId: string | null) => Promise<ShellKennelAuskunftDaten | null>;
    /** Nur am Host des Plugins `gemini`: der Key fuer ein Token in einem Kennel (eigener des Besuchers, sonst freigegebener des Besitzers). */
    readonly schluesselFuerKennel?: (kennelId: string, nutzerId: string | null) => Promise<ShellSchluesselErgebnis>;
    /**
     * Nur am Host des Plugins `gemini` (B7, Nira 5): ist der Kennel der eigene des Nutzers, samt Dogs aus seiner eigenen, bestaetigten
     * Hand (ShellKennelAuskunft.geminiEigenSicher)? Nur dann gilt die lange Token-Laufzeit mit eigenem Key; jeder Fehler = false.
     */
    readonly kennelEigenSicher?: (kennelId: string, nutzerId: string) => Promise<boolean>;
    /**
     * Am Host der Plugins `shell` und `gemini` (Nira 6): passt die Konto-Marke der Shell-Seite zur Sitzung, deckt der Server einen Start
     * ohne Karte noch (ShellKennelAuskunft.startPruefen, frisch)?
     */
    readonly shellStartPruefen?: (kennelId: string, nutzerId: string | null, pruefung: ShellStartPruefung) => Promise<ShellStartUrteil>;
    /** Wie `speicherGlobal`, dazu viele Schluessel auf einmal und Transaktionen unter Sperren. */
    readonly transaktionsSpeicher?: () => IPluginTransaktionsSpeicher;
    /** Nur mit dem Recht `kennels`. */
    readonly kennels?: IPluginKennels;
    readonly altbestand?: PluginAltbestand;
    /**
     * Nur am Host des Plugins `shell` (dogs-shell 0.3.0, `kennel_lauf`): laesst einen Ziel-Kennel des Shell-Kennels mit der Sitzung des
     * Nutzers laufen; der Server prueft alles selbst (ShellKennelLauf) und antwortet nie 401.
     */
    readonly shellLauf?: (kennelId: string, nutzerId: string, anfrage: ShellLaufAnfrage) => Promise<ShellLaufErgebnis>;
    private readonly optionen: PluginHostOptionen;

    constructor(optionen: PluginHostOptionen) {
        this.optionen = optionen;
        this.google = optionen.google;
        // Die Tabelle passt strukturell zu IPluginFreigaben (freigeben nimmt driveOeffentlich/kontoMail optional).
        this.freigaben = optionen.freigaben;
        this.basisVon = optionen.basis ?? (() => GoogleOAuthKlient.basisAus());
        const eigenes = optionen.fetch;
        this.fetch = eigenes ?? (((input, init) => globalThis.fetch(input, init)) as typeof fetch);
        this.logZiel = optionen.log ?? ((stufe, text) => (stufe === 'warn' ? console.warn(text) : console.log(text)));
        this.uhr = optionen.now ?? Date.now;
        const grenzen = optionen.grenzen;
        if (grenzen) {
            this.dateiGrenzen = async (nutzerId) => ({ maxDateiBytes: await grenzen.maxDateiBytes(String(nutzerId)) });
        }
        const kennelBesitzer = optionen.kennelBesitzer;
        if (kennelBesitzer) {
            // Nur ein echter Nutzer (kein Dog-Namensraum) und nur der eingetragene Besitzer — Editoren und Superuser nicht.
            this.istKennelBesitzer = async (nutzerId, kennelId) => {
                if (typeof nutzerId !== 'string' || !nutzerId || nutzerId.includes(':dog:')) return false;
                if (typeof kennelId !== 'string' || !kennelId) return false;
                return (await kennelBesitzer(kennelId)) === nutzerId;
            };
        }
        const plugin = optionen.plugin;
        const ablage = (plugin?.paket && ServerPluginHost.eigener(optionen.eigeneAblagen, plugin.paket)) || optionen.speicher;
        if (plugin && ablage) {
            this.speicher = (nutzerId) => PluginSpeicher.fuerNutzer(ablage, plugin.name, ServerPluginHost.echterNutzer(nutzerId) ?? '');
            this.speicherGlobal = () => PluginSpeicher.global(ablage, plugin.name);
            this.transaktionsSpeicher = () => PluginSpeicher.global(ablage, plugin.name);
        }
        const auskunft = optionen.shellAuskunft;
        if (auskunft && plugin?.name === 'shell') this.shellKennel = (kennelId, nutzerId) => auskunft.kennel(kennelId, nutzerId);
        if (auskunft && (plugin?.name === 'shell' || plugin?.name === 'gemini'))
            this.shellStartPruefen = (kennelId, nutzerId, pruefung) => auskunft.startPruefen(kennelId, nutzerId, pruefung);
        if (auskunft && plugin?.name === 'gemini') {
            this.schluesselFuerKennel = (kennelId, nutzerId) => auskunft.geminiSchluessel(kennelId, nutzerId);
            this.kennelEigenSicher = (kennelId, nutzerId) => auskunft.geminiEigenSicher(kennelId, nutzerId);
        }
        // Am Paket, nicht am Namen: ein gleichnamiges Plugin eines anderen Pakets bekommt nichts.
        if (plugin?.paket) {
            if (ServerPluginHost.eigener(optionen.rechte, plugin.paket)?.includes('kennels')) this.kennels = optionen.kennels;
            this.altbestand = ServerPluginHost.eigener(optionen.altbestand, plugin.paket);
        }
        const shellLauf = optionen.shellLauf;
        if (shellLauf && plugin?.name === 'shell')
            this.shellLauf = (kennelId, nutzerId, anfrage) => shellLauf.lauf(kennelId, nutzerId, anfrage);
        const quelle = optionen.schluesselQuelle;
        if (plugin && quelle) this.schluessel = (nutzerId, alias) => ServerPluginHost.eigenerSchluessel(quelle, plugin, nutzerId, alias);
    }

    /** Der Host fuer genau ein Plugin (core 0.3.9): dieselben Dienste, dazu Speicher und Schluessel nur dieses Plugins. */
    fuerPlugin(plugin: PluginIdentitaet): ServerPluginHost {
        return new ServerPluginHost({
            ...this.optionen,
            plugin: { name: plugin.name, aliase: new Map(plugin.aliase), ...(plugin.paket ? { paket: plugin.paket } : {}) },
        });
    }

    private static eigener<T>(je: Readonly<Record<string, T>> | undefined, paket: string): T | undefined {
        return je && Object.hasOwn(je, paket) ? je[paket] : undefined;
    }

    /** Eine echte Nutzer-ID (keine Dog-Identitaet, keine leere), sonst null. */
    private static echterNutzer(nutzerId: unknown): string | null {
        return typeof nutzerId === 'string' && nutzerId.length > 0 && !nutzerId.includes(':') && PluginSpeicher.NUTZER_ID_RX.test(nutzerId)
            ? nutzerId
            : null;
    }

    /**
     * Der eigene Schluessel des Nutzers unter einem Alias dieses Plugins: der aelteste, dessen Allowlist alle Domains des
     * Pakets deckt (wie im Lauf, Schritt 1), gleich welche Nutzung — nie der eines anderen Nutzers. Ohne Alias der einzige
     * des Plugins. Wirft nie mit einem Wert im Text: ein nicht entschluesselbarer Schluessel gilt als keiner.
     */
    private static async eigenerSchluessel(
        quelle: PluginSchluesselQuelle,
        plugin: PluginIdentitaet,
        nutzerId: string,
        alias?: string,
    ): Promise<string | null> {
        const nutzer = ServerPluginHost.echterNutzer(nutzerId);
        if (!nutzer || !quelle.enabled) return null;
        const gewaehlt = alias === undefined ? (plugin.aliase.size === 1 ? [...plugin.aliase.keys()][0] : undefined) : alias;
        const domains = gewaehlt === undefined ? undefined : plugin.aliase.get(gewaehlt);
        if (gewaehlt === undefined || !domains || domains.length === 0) return null;
        const row = await quelle.eigenerFuerDog(nutzer, gewaehlt, domains);
        if (!row) return null;
        let wert: string;
        try {
            wert = quelle.decrypt(row);
        } catch {
            return null;
        }
        await quelle.touch(row.id).catch(() => undefined);
        return wert;
    }

    basis(): string {
        return this.basisVon();
    }

    async verbindung(nutzerId: string, art: VerbindungsArt, rechte: readonly string[]): Promise<IVerbindung> {
        if (art !== 'google') throw new VerbindungsFehler('art_unbekannt', `Diese Art von Verbindung kennt der Server nicht.`, 400);
        if (typeof nutzerId !== 'string' || !nutzerId || nutzerId.includes(':dog:')) {
            throw new VerbindungsFehler('keine_verbindung', 'Ohne angemeldeten Nutzer gibt es keine Verbindung.', 409);
        }
        return this.google.direkteVerbindung(nutzerId, rechte);
    }

    async verbindungsStatus(nutzerId: string, art: VerbindungsArt): Promise<PluginVerbindungsStatus | null> {
        if (art !== 'google' || typeof nutzerId !== 'string' || !nutzerId) return null;
        const sicht = await this.google.status(nutzerId);
        if (!sicht) return null;
        const ablauf = await this.google.ablauf(nutzerId);
        return {
            kontoMail: sicht.kontoMail ?? null,
            verbundenSeit: ablauf?.verbundenSeit ?? sicht.createdAt ?? null,
            laeuftVoraussichtlichAb: ablauf?.laeuftVoraussichtlichAb ?? null,
            hinweisFaellig: ablauf?.hinweisFaellig === true,
            ungueltig: !!sicht.ungueltigSeit,
        };
    }

    log(stufe: 'info' | 'warn', text: string): void {
        this.logZiel(stufe === 'warn' ? 'warn' : 'info', String(text));
    }

    now(): number {
        return this.uhr();
    }
}
