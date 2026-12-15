// Was der Server einem Plugin gibt (core `IPluginHost`, Teil 7.8): allgemeine Dienste, nichts Dienst-Eigenes.
//
//   - basis/verbindenPfad: Adressen nach aussen, wie beim Verbinden (GOOGLE_OAUTH_REDIRECT_BASE).
//   - verbindung: die eigene Google-Verbindung eines Nutzers (GoogleVerbindungen.direkteVerbindung) — fuer Werkzeuge und
//     Routen des angemeldeten Nutzers und fuer die Heilung des Besitzers beim Start; kein Rueckgriff auf andere Nutzer.
//     Fehler kommen als `VerbindungsFehler` (Name, Code, Status) — so erkennt sie das Plugin ohne Server-Import.
//   - verbindungsStatus: Konto, seit wann, voraussichtlicher Ablauf — nie ein Token.
//   - freigaben: die Tabelle DateiFreigabe (allgemeine Ablage: oeffentliche ID → Datei eines Besitzers).
//   - fetch: nach aussen ohne Cookies (das globale `fetch`, zur Aufrufzeit gelesen; Tests reichen ihr eigenes).
import type {
    IPluginFreigaben,
    IPluginHost,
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

    constructor(optionen: PluginHostOptionen) {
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
