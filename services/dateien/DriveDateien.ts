// Dateien im Google Drive eines Nutzers (Teil 3 + 4): die Regeln fuer REST, Upload-Weg und MCP-Werkzeuge an EINER
// Stelle. Der Drive-Client kommt aus dem Paket dogs-drive (eine Quelle fuer Dog und Server).
//
//   - Jede Operation laeuft als der angemeldete Nutzer mit SEINER Verbindung (GoogleVerbindungen.direkteVerbindung).
//     Kein Rueckgriff auf andere Nutzer, keine Verbindung ohne Anmeldung.
//   - Mit `drive.file` sieht die Verbindung nur, was SlopDogs im Drive dieses Nutzers angelegt hat; der Client prueft
//     zusaetzlich den Marker `slopdogs=datei`. Eine fremde Drive-ID ist damit fuer jeden anderen `nicht_gefunden`.
//   - Freigaben stehen in der Tabelle DateiFreigabe (Wahrheit fuer /f/), immer mit ownerId gefiltert.
//   - Kein Token in Antworten oder Logs: Fehler tragen nur Codes.
import { DRIVE_MAX_BYTES, DriveClient, DriveFehler, type DriveDatei, type DriveHochladen } from '@martinschmieschek/slopdogs-dogs-drive';
import { AnmeldungsKatalog } from '../anmeldungen/AnmeldungsKatalog';
import { GoogleOAuthKlient, VerbindungsFehler } from '../verbindungen/GoogleOAuth';
import type { GoogleVerbindungen } from '../verbindungen/GoogleVerbindungen';
import { DateiFreigaben, type DateiFreigabeZeile } from './DateiFreigaben';
import { HochladeTokens, type HochladeZiel } from './HochladeTokens';

/** Das Recht, das jede Datei-Operation verlangt. */
export const DRIVE_RECHT = 'drive.file';

/** Ein Fehler der Datei-Wege: `code` stabil, `status` fuer HTTP, `message` fuer Menschen — nie mit Token. */
export class DateiFehler extends Error {
    constructor(
        readonly code: string,
        message: string,
        readonly status: number,
        /** Bei Verbindungsfehlern: wo man (angemeldet, im Browser) verbindet. */
        readonly verbindenPfad: string | null = null,
    ) {
        super(message);
        this.name = 'DateiFehler';
    }

    /** Fuer REST und MCP: die Antwort ohne Stack. */
    toJSON(): Record<string, unknown> {
        return {
            error: this.code,
            error_description: this.message,
            ...(this.verbindenPfad ? { verbindenPfad: this.verbindenPfad } : {}),
        };
    }

    /** Aus VerbindungsFehler/DriveFehler einen DateiFehler; Unbekanntes wird `drive_fehler` (ohne Text). */
    static aus(err: unknown): DateiFehler {
        if (err instanceof DateiFehler) return err;
        if (err instanceof VerbindungsFehler) {
            const verbinden = ['nicht_verbunden', 'verbindung_ungueltig', 'rechte_fehlen', 'verbindung_unlesbar'].includes(err.code);
            const status = verbinden ? 409 : err.status >= 500 ? err.status : 502;
            return new DateiFehler(err.code, err.message, status, verbinden ? AnmeldungsKatalog.VERBINDEN_PFAD_GOOGLE : null);
        }
        if (err instanceof DriveFehler) {
            if (err.code === 'verbindung_ungueltig') {
                return new DateiFehler(err.code, err.message, 409, AnmeldungsKatalog.VERBINDEN_PFAD_GOOGLE);
            }
            return new DateiFehler(err.code, err.message, err.status);
        }
        return new DateiFehler('drive_fehler', 'Drive ist gerade nicht erreichbar.', 502);
    }
}

/** Eine Datei, wie REST, MCP und UI sie sehen: oeffentlich = die /f/-Adresse aus der Tabelle (nicht aus Drive). */
export interface DateiSicht {
    id: string;
    name: string;
    mimeType: string;
    groesse: number | null;
    geaendert: string | null;
    oeffentlich: string | null;
}

export interface DateiListe {
    ordner: string;
    dateien: DateiSicht[];
    naechsteSeite: string | null;
    maxBytes: number;
}

export interface HochladeAdresse {
    uploadPfad: string;
    uploadUrl: string;
    method: 'PUT';
    expiresAt: string;
    maxBytes: number;
}

export interface DriveDateienOptionen {
    /** Die Basis nach aussen fuer /f/- und Upload-Adressen; Standard wie das Verbinden (GOOGLE_OAUTH_REDIRECT_BASE). */
    basis?: () => string;
    /** Stueckgroesse des resumable Uploads (Tests: klein). */
    stueckBytes?: number;
    /** Obergrenze je Datei. */
    maxBytes?: number;
}

export class DriveDateien {
    static readonly F_PFAD = '/f/';
    static readonly UPLOAD_PFAD = '/api/dateien/hochladen/';
    /** dateien_ablegen: Base64 im JSON (Limit 5 MB) — hoechstens so viele Bytes nach dem Dekodieren. */
    static readonly ABLEGEN_MAX_BYTES = 3 * 1024 * 1024;
    /**
     * Gleichzeitige Uploads (PUT-Strom und dateien_ablegen) im Prozess und je Nutzer. Ein Upload haelt hoechstens etwa
     * 8 MiB (Stueck + Puffer; ablegen: JSON + dekodiert) — 4 Plaetze bleiben auf 512 MB weit unter der Grenze.
     */
    static readonly MAX_UPLOADS = 4;
    static readonly MAX_UPLOADS_JE_NUTZER = 2;

    private laufend = 0;
    private readonly laufendJeNutzer = new Map<string, number>();
    private readonly entzugHoerer: Array<(publicId: string) => void> = [];

    readonly maxBytes: number;
    private readonly basis: () => string;
    private readonly stueckBytes: number | undefined;

    constructor(
        private readonly google: GoogleVerbindungen,
        readonly freigaben: DateiFreigaben,
        readonly tokens: HochladeTokens,
        optionen: DriveDateienOptionen = {},
    ) {
        this.basis = optionen.basis ?? (() => GoogleOAuthKlient.basisAus());
        this.stueckBytes = optionen.stueckBytes;
        this.maxBytes = optionen.maxBytes ?? DRIVE_MAX_BYTES;
    }

    /**
     * Ein Upload-Platz fuer `userId`: liefert die Freigabe-Funktion oder null, wenn alle Plaetze (gesamt oder des
     * Nutzers) belegt sind. Die Freigabe-Funktion wirkt nur einmal.
     */
    belegePlatz(userId: string): (() => void) | null {
        const eigen = this.laufendJeNutzer.get(userId) ?? 0;
        if (this.laufend >= DriveDateien.MAX_UPLOADS || eigen >= DriveDateien.MAX_UPLOADS_JE_NUTZER) return null;
        this.laufend++;
        this.laufendJeNutzer.set(userId, eigen + 1);
        let frei = false;
        return () => {
            if (frei) return;
            frei = true;
            this.laufend = Math.max(0, this.laufend - 1);
            const rest = (this.laufendJeNutzer.get(userId) ?? 1) - 1;
            if (rest <= 0) this.laufendJeNutzer.delete(userId);
            else this.laufendJeNutzer.set(userId, rest);
        };
    }

    /** Wer RAM-Kopien von Freigaben haelt (/f/), hoert hier, wenn eine entzogen wird. */
    beimEntzug(hoerer: (publicId: string) => void): void {
        this.entzugHoerer.push(hoerer);
    }

    /** Konto geloescht: alle Freigaben weg (Dateien in Drive bleiben dem Konto). Ruft, wer Nutzer loescht. */
    async vergissNutzer(userId: string): Promise<number> {
        return this.freigaben.vergissNutzer(userId);
    }

    /** Die oeffentliche Adresse einer Freigabe. */
    oeffentlicheAdresse(publicId: string): string {
        return `${this.basis()}${DriveDateien.F_PFAD}${publicId}`;
    }

    /** Der Drive-Client mit der eigenen Verbindung des Nutzers — wirft DateiFehler (409 + verbindenPfad), wenn sie fehlt. */
    async clientFuer(userId: string): Promise<DriveClient> {
        try {
            const verbindung = await this.google.direkteVerbindung(userId, [DRIVE_RECHT]);
            return new DriveClient((url, init) => verbindung.fetch(url, init), this.stueckBytes ? { stueckBytes: this.stueckBytes } : {});
        } catch (err) {
            throw DateiFehler.aus(err);
        }
    }

    async liste(userId: string, seite: string | null = null): Promise<DateiListe> {
        return this.mitDrive(userId, async (client) => {
            const { dateien, naechsteSeite } = await client.liste({ seite });
            const freigaben = await this.freigaben.vonBesitzer(
                userId,
                dateien.map((d) => d.id),
            );
            return {
                ordner: DriveClient.ORDNER_NAME,
                dateien: dateien.map((d) => this.sicht(d, freigaben.get(d.id))),
                naechsteSeite,
                maxBytes: this.maxBytes,
            };
        });
    }

    /** Ablegen aus dem Speicher (MCP dateien_ablegen): optional ersetzen und gleich freigeben. */
    async ablegen(userId: string, ziel: DriveHochladen & { freigeben?: boolean }, inhalt: Uint8Array): Promise<DateiSicht> {
        if (inhalt.byteLength > DriveDateien.ABLEGEN_MAX_BYTES) {
            throw new DateiFehler(
                'zu_gross',
                `dateien_ablegen nimmt hoechstens ${DriveDateien.ABLEGEN_MAX_BYTES} Bytes — fuer Groesseres dateien_hochladen_adresse.`,
                413,
            );
        }
        const frei = this.belegePlatz(userId);
        if (!frei) throw DriveDateien.zuVieleUploads();
        try {
            return await this.mitDrive(userId, async (client) => {
                const datei = await client.ladeHoch(ziel, inhalt, { maxBytes: this.maxBytes });
                return this.nachUpload(userId, client, datei, ziel.freigeben === true);
            });
        } finally {
            frei();
        }
    }

    static zuVieleUploads(): DateiFehler {
        return new DateiFehler('zu_viele_uploads', 'Gerade laufen zu viele Uploads — bitte gleich noch einmal.', 429);
    }

    /**
     * Hochladen aus einem Strom (PUT mit Einmal-Token): hoechstens maxBytes, sonst Abbruch ohne Rest in Drive. Den
     * Upload-Platz belegt der Aufrufer VOR dem Einloesen des Tokens (belegePlatz).
     */
    async ladeHochStrom(ziel: HochladeZiel, mimeType: string, quelle: AsyncIterable<Uint8Array>): Promise<DateiSicht> {
        return this.mitDrive(ziel.userId, async (client) => {
            const datei = await client.ladeHochStrom(
                { name: ziel.name, mimeType, ...(ziel.ersetzeId ? { ersetzeId: ziel.ersetzeId } : {}) },
                quelle,
                { maxBytes: this.maxBytes },
            );
            return this.nachUpload(ziel.userId, client, datei, ziel.freigeben);
        });
    }

    /**
     * Eine Einmal-Adresse fuer den Upload. Prueft vorher Name, ersetzen und die Verbindung (ein Token ohne Verbindung
     * nuetzt nichts). 429, wenn schon zu viele offene Tokens.
     */
    async hochladeAdresse(userId: string, eingabe: { name: unknown; ersetzeId?: unknown; freigeben?: unknown }): Promise<HochladeAdresse> {
        const ziel: HochladeZiel = {
            userId,
            name: DriveDateien.pruefe(() => DriveClient.pruefeName(eingabe.name)),
            ersetzeId: eingabe.ersetzeId ? DriveDateien.pruefe(() => DriveClient.pruefeId(eingabe.ersetzeId)) : null,
            freigeben: eingabe.freigeben === true,
        };
        await this.mitDrive(userId, async (client) => (ziel.ersetzeId ? client.metadaten(ziel.ersetzeId) : null));
        const ausgegeben = this.tokens.ausgeben(ziel);
        if (!ausgegeben) throw new DateiFehler('zu_viele_uploads', 'Zu viele offene Upload-Adressen — bitte erst diese nutzen.', 429);
        const uploadPfad = DriveDateien.UPLOAD_PFAD + ausgegeben.token;
        return {
            uploadPfad,
            uploadUrl: this.basis() + uploadPfad,
            method: 'PUT',
            expiresAt: new Date(ausgegeben.ablaufMs).toISOString(),
            maxBytes: this.maxBytes,
        };
    }

    /** Freigeben: Zeile anlegen (oder behalten), appProperty zur Anzeige setzen; liefert die /f/-Adresse. */
    async freigeben(userId: string, driveFileId: string): Promise<{ oeffentlich: string; datei: DateiSicht }> {
        const id = DriveDateien.pruefe(() => DriveClient.pruefeId(driveFileId));
        return this.mitDrive(userId, async (client) => {
            const datei = await client.metadaten(id);
            const zeile = await this.freigabeFuer(userId, datei);
            const oeffentlich = this.oeffentlicheAdresse(zeile.publicId);
            await this.zeigeFreigabe(client, id, oeffentlich);
            return { oeffentlich, datei: this.sicht(datei, zeile) };
        });
    }

    /**
     * Entziehen: die Zeile geht sofort weg (/f/ liefert 404, abgesehen vom 60-s-Cache der Clients). Die Anzeige in
     * Drive wird best effort entfernt — auch ohne gueltige Verbindung greift der Entzug.
     */
    async entziehen(userId: string, driveFileId: string): Promise<{ entzogen: boolean }> {
        const id = DriveDateien.pruefe(() => DriveClient.pruefeId(driveFileId));
        const publicId = await this.freigaben.entziehe(userId, id);
        if (publicId) this.meldeEntzug(publicId);
        const entzogen = publicId !== null;
        try {
            const client = await this.clientFuer(userId);
            await this.zeigeFreigabe(client, id, null);
        } catch {
            // Anzeige bleibt evtl. stehen; die Tabelle (Wahrheit fuer /f/) ist schon leer.
        }
        return { entzogen };
    }

    /** Loeschen: erst die Freigabe (oeffentlich sofort weg), dann in den Drive-Papierkorb. */
    async loeschen(userId: string, driveFileId: string): Promise<void> {
        const id = DriveDateien.pruefe(() => DriveClient.pruefeId(driveFileId));
        const client = await this.clientFuer(userId);
        const publicId = await this.freigaben.entziehe(userId, id);
        if (publicId) this.meldeEntzug(publicId);
        await this.mitClient(() => client.loesche(id));
    }

    // ------------------------------------------------------------------ intern

    private meldeEntzug(publicId: string): void {
        for (const hoerer of this.entzugHoerer) hoerer(publicId);
    }

    private async nachUpload(userId: string, client: DriveClient, datei: DriveDatei, freigeben: boolean): Promise<DateiSicht> {
        // Ersetzt: eine bestehende Freigabe fuehrt Name, Typ, Groesse und ETag nach (die /f/-Adresse bleibt).
        await this.freigaben.aktualisiere(userId, datei.id, DriveDateien.daten(datei));
        const vorhanden = (await this.freigaben.vonBesitzer(userId, [datei.id])).get(datei.id);
        if (!freigeben) return this.sicht(datei, vorhanden);
        const zeile = vorhanden ?? (await this.freigabeFuer(userId, datei));
        await this.zeigeFreigabe(client, datei.id, this.oeffentlicheAdresse(zeile.publicId));
        return this.sicht(datei, zeile);
    }

    private async freigabeFuer(userId: string, datei: DriveDatei): Promise<DateiFreigabeZeile> {
        if (datei.groesse === null || datei.groesse > this.maxBytes) {
            throw new DateiFehler('zu_gross', `Freigegeben werden nur Dateien bis ${this.maxBytes} Bytes.`, 413);
        }
        return this.freigaben.freigeben(userId, datei.id, DriveDateien.daten(datei));
    }

    /** Die appProperty fuer den Base-Dog (Anzeige); scheitert sie, bleibt die Freigabe trotzdem gueltig. */
    private async zeigeFreigabe(client: DriveClient, id: string, adresse: string | null): Promise<void> {
        try {
            await client.setzeFreigabe(id, adresse);
        } catch (err) {
            console.warn(`[dateien] Freigabe-Anzeige in Drive nicht gesetzt (${(err as { code?: string }).code ?? 'Fehler'})`);
        }
    }

    private sicht(datei: DriveDatei, zeile: DateiFreigabeZeile | undefined): DateiSicht {
        return {
            id: datei.id,
            name: datei.name,
            mimeType: datei.mimeType,
            groesse: datei.groesse,
            geaendert: datei.geaendert,
            oeffentlich: zeile ? this.oeffentlicheAdresse(zeile.publicId) : null,
        };
    }

    private static daten(datei: DriveDatei) {
        return { name: datei.name, mimeType: datei.mimeType, size: datei.groesse ?? 0, etag: DriveClient.etagVon(datei) };
    }

    private async mitDrive<T>(userId: string, tu: (client: DriveClient) => Promise<T>): Promise<T> {
        const client = await this.clientFuer(userId);
        return this.mitClient(() => tu(client));
    }

    private async mitClient<T>(tu: () => Promise<T>): Promise<T> {
        try {
            return await tu();
        } catch (err) {
            throw DateiFehler.aus(err);
        }
    }

    private static pruefe<T>(tu: () => T): T {
        try {
            return tu();
        } catch (err) {
            throw DateiFehler.aus(err);
        }
    }
}
