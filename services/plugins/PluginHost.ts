// Was der Server einem Plugin gibt (core `IPluginHost`, Teil 7.8): allgemeine Dienste, nichts Dienst-Eigenes.
//
//   - basis/verbindenPfad: Adressen nach aussen, wie beim Verbinden (GOOGLE_OAUTH_REDIRECT_BASE).
//   - verbindung: die eigene Google-Verbindung eines Nutzers (GoogleVerbindungen.direkteVerbindung) — fuer Werkzeuge und
//     Routen des angemeldeten Nutzers und fuer die Heilung des Besitzers beim Start; kein Rueckgriff auf andere Nutzer.
//     Fehler kommen als `VerbindungsFehler` (Name, Code, Status) — so erkennt sie das Plugin ohne Server-Import.
//   - verbindungsStatus: Konto, seit wann, voraussichtlicher Ablauf — nie ein Token.
//   - freigaben: die Tabelle DateiFreigabe (allgemeine Ablage: oeffentliche ID → Datei eines Besitzers).
//   - fetch: nach aussen ohne Cookies (das globale `fetch`, zur Aufrufzeit gelesen; Tests reichen ihr eigenes).
import type { IPluginFreigaben, IPluginHost, IVerbindung, PluginVerbindungsStatus, VerbindungsArt } from '@martinschmieschek/slopdogs-core';
import { AnmeldungsKatalog } from '../anmeldungen/AnmeldungsKatalog';
import type { DateiFreigaben } from '../dateien/DateiFreigaben';
import { GoogleOAuthKlient, VerbindungsFehler } from '../verbindungen/GoogleOAuth';
import type { GoogleVerbindungen } from '../verbindungen/GoogleVerbindungen';

export interface PluginHostOptionen {
    google: GoogleVerbindungen;
    freigaben: DateiFreigaben;
    /** Basis nach aussen; Standard wie das Verbinden (GoogleOAuthKlient.basisAus). */
    basis?: () => string;
    /** `fetch` nach aussen (Tests: eine Attrappe); Standard das globale, zur Aufrufzeit gelesen. */
    fetch?: typeof fetch;
    log?: (stufe: 'info' | 'warn', text: string) => void;
    now?: () => number;
}

export class ServerPluginHost implements IPluginHost {
    readonly verbindenPfad = AnmeldungsKatalog.VERBINDEN_PFAD_GOOGLE;
    readonly freigaben: IPluginFreigaben;
    readonly fetch: typeof fetch;
    private readonly google: GoogleVerbindungen;
    private readonly basisVon: () => string;
    private readonly logZiel: (stufe: 'info' | 'warn', text: string) => void;
    private readonly uhr: () => number;

    constructor(optionen: PluginHostOptionen) {
        this.google = optionen.google;
        // Die Tabelle passt strukturell zu IPluginFreigaben (freigeben nimmt driveOeffentlich/kontoMail optional).
        this.freigaben = optionen.freigaben;
        this.basisVon = optionen.basis ?? (() => GoogleOAuthKlient.basisAus());
        const eigenes = optionen.fetch;
        this.fetch = eigenes ?? (((input, init) => globalThis.fetch(input, init)) as typeof fetch);
        this.logZiel = optionen.log ?? ((stufe, text) => (stufe === 'warn' ? console.warn(text) : console.log(text)));
        this.uhr = optionen.now ?? Date.now;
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
