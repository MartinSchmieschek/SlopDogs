// Dateien im Google Drive eines Nutzers (Teil 3 + 4): die Regeln fuer REST, Upload-Weg und MCP-Werkzeuge an EINER
// Stelle. Der Drive-Client kommt aus dem Paket dogs-drive (eine Quelle fuer Dog und Server).
//
//   - Jede Operation laeuft als der angemeldete Nutzer mit SEINER Verbindung (GoogleVerbindungen.direkteVerbindung).
//     Kein Rueckgriff auf andere Nutzer, keine Verbindung ohne Anmeldung.
//   - Mit `drive.file` sieht die Verbindung nur, was SlopDogs im Drive dieses Nutzers angelegt hat; der Client prueft
//     zusaetzlich den Marker `slopdogs=datei`. Eine fremde Drive-ID ist damit fuer jeden anderen `nicht_gefunden`.
//   - Freigaben stehen in der Tabelle DateiFreigabe (Wahrheit fuer /f/), immer mit ownerId gefiltert.
//   - Freigeben setzt zusaetzlich in Drive „Jeder mit dem Link“ (dogs-drive 0.2.0), damit /f/ die Datei auch ohne die
//     Verbindung des Besitzers laden kann; Entziehen und Loeschen nehmen das wieder weg. Beides in einer Reihenfolge,
//     die keinen halben Zustand hinterlaesst: scheitert ein Schritt, wird der vorige zurueckgenommen oder nichts geaendert.
//   - Kein Token in Antworten oder Logs: Fehler tragen nur Codes.
// Nur Typen (fallen beim Uebersetzen weg): dogs-drive laedt der Server nie selbst. Den Dienst (Client, Fehlerklasse,
// Grenze) findet DateiDienstQuelle an `DriveDateienRetriever.dateiDienst` — nur wenn die App-Config den Dog laedt.
import type { DriveClient, DriveDatei, DriveDateiDienst, DriveHochladen, OeffentlichFetch } from '@martinschmieschek/slopdogs-dogs-drive';
import { AnmeldungsKatalog } from '../anmeldungen/AnmeldungsKatalog';
import { GoogleOAuthKlient, VerbindungsFehler } from '../verbindungen/GoogleOAuth';
import type { GoogleVerbindungen } from '../verbindungen/GoogleVerbindungen';
import { DateiFreigaben, type DateiFreigabeZeile } from './DateiFreigaben';
import { HochladeTokens, type HochladeZiel } from './HochladeTokens';

/** Das Recht, das jede Datei-Operation verlangt. */
export const DRIVE_RECHT = 'drive.file';

/**
 * Ein DriveFehler aus dogs-drive, ohne die Klasse zu importieren (das Paket laedt der Server nicht selbst): Name, stabiler
 * Code und HTTP-Status. Nur der Drive-Client wirft Fehler mit diesem Namen.
 */
export function istDriveFehler(err: unknown): err is Error & { code: string; status: number } {
    return (
        err instanceof Error &&
        err.name === 'DriveFehler' &&
        typeof (err as { code?: unknown }).code === 'string' &&
        typeof (err as { status?: unknown }).status === 'number'
    );
}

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
        if (istDriveFehler(err)) {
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
    /** `fetch` ohne Zugang fuer den oeffentlichen Download (Tests: die Attrappe). Standard: das globale `fetch`. */
    oeffentlichFetch?: OeffentlichFetch;
    now?: () => number;
}

/** Fuer MCP: ein Hinweis, wenn die Google-Verbindung bald (voraussichtlich) ablaeuft. */
export interface AblaufHinweis {
    laeuftVoraussichtlichAb: string;
    verbindenUrl: string;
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
    /** Laufende Selbstheilungen je publicId, und bis wann eine Freigabe nach einem Versuch nicht erneut geheilt wird. */
    private readonly heilend = new Map<string, Promise<void>>();
    private readonly heilPause = new Map<string, number>();
    /** Nach einem Heil-Versuch (gelungen oder nicht) so lange keinen weiteren fuer dieselbe Freigabe. */
    static readonly HEIL_PAUSE_MS = 10 * 60_000;
    private static readonly HEIL_PAUSE_MAX = 2_000;
    /** Nach einem oeffentlichen Treffer: je Freigabe hoechstens so oft im Hintergrund in Drive nachsehen (Papierkorb, Stand). */
    private readonly pruefPause = new Map<string, number>();
    private readonly hintergrund = new Set<Promise<void>>();
    /** Gescheiterte Ruecknahmen einer Drive-Berechtigung (ohne Zeile), je Besitzer und Datei — nur im RAM. */
    private readonly ruecknahmen = new Map<string, { ownerId: string; driveFileId: string; versuch: number; faellig: number }>();
    private ruecknahmeUhr: NodeJS.Timeout | null = null;
    /** Abstand der Wiederholungen; danach gibt die Warteschlange auf (Warnung im Log). */
    static readonly RUECKNAHME_ABSTAENDE_MS = [30_000, 2 * 60_000, 10 * 60_000] as const;
    private static readonly RUECKNAHME_MAX = 1_000;

    readonly maxBytes: number;
    private readonly basis: () => string;
    private readonly stueckBytes: number | undefined;
    private readonly oeffentlichFetch: OeffentlichFetch;
    private readonly now: () => number;

    constructor(
        /** Client, Fehlerklasse und Grenze aus dogs-drive — ueber die Base-Dogs der Config gefunden (DateiDienstQuelle). */
        readonly dienst: DriveDateiDienst,
        private readonly google: GoogleVerbindungen,
        readonly freigaben: DateiFreigaben,
        readonly tokens: HochladeTokens,
        optionen: DriveDateienOptionen = {},
    ) {
        this.basis = optionen.basis ?? (() => GoogleOAuthKlient.basisAus());
        this.stueckBytes = optionen.stueckBytes;
        this.maxBytes = optionen.maxBytes ?? dienst.maxBytes;
        this.oeffentlichFetch = optionen.oeffentlichFetch ?? ((url, init) => fetch(url, init));
        this.now = optionen.now ?? Date.now;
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
        // Best effort zuerst die Drive-Freigaben (solange die Verbindung noch geht), dann die Zeilen.
        const zeilen = [...(await this.freigaben.vonBesitzer(userId)).values()].filter((z) => z.driveOeffentlich);
        if (zeilen.length > 0) {
            try {
                const client = await this.clientFuer(userId);
                for (const z of zeilen) {
                    await client.oeffentlichEntziehen(z.driveFileId).catch(() => this.merkeRuecknahme(userId, z.driveFileId));
                }
            } catch {
                // Ohne Verbindung: die Drive-Freigaben bleiben; ohne Zeile liefert /f/ nichts mehr.
            }
        }
        return this.freigaben.vergissNutzer(userId);
    }

    /** Die oeffentliche Adresse einer Freigabe. */
    oeffentlicheAdresse(publicId: string): string {
        return `${this.basis()}${DriveDateien.F_PFAD}${publicId}`;
    }

    /** Das Google-Konto der aktuellen Verbindung des Nutzers (Anzeige-Mail); null ohne Verbindung oder unbekannt. */
    async kontoVon(userId: string): Promise<string | null> {
        return (await this.google.status(userId).catch(() => null))?.kontoMail ?? null;
    }

    /** Passt die aktuelle Verbindung zum Konto, mit dem freigegeben wurde? Altbestand ohne Konto passt immer. */
    async kontoPasst(zeile: Pick<DateiFreigabeZeile, 'ownerId' | 'kontoMail'>): Promise<boolean> {
        if (!zeile.kontoMail) return true;
        return (await this.kontoVon(zeile.ownerId)) === zeile.kontoMail;
    }

    /** `a***@example.com`: das gemerkte Konto, ohne es ganz zu nennen. */
    static maskiere(mail: string): string {
        const at = mail.lastIndexOf('@');
        if (at <= 0) return '***';
        return `${mail.charAt(0)}***${mail.slice(at)}`;
    }

    /**
     * Mit einem anderen Google-Konto verbunden als beim Freigeben: SlopDogs sieht die Datei dann nicht (`drive.file`) —
     * „nicht gefunden“ waere falsch als erledigt gewertet. Klar abbrechen, die Zeile bleibt.
     */
    private async pruefeKonto(zeile: DateiFreigabeZeile | undefined, folge: string): Promise<void> {
        if (!zeile?.kontoMail || (await this.kontoPasst(zeile))) return;
        const konto = DriveDateien.maskiere(zeile.kontoMail);
        throw new DateiFehler(
            'anderes_konto',
            `Die Datei wurde mit dem Google-Konto ${konto} freigegeben; verbunden ist gerade ein anderes. Verbinde wieder ${konto}, dann geht es. ${folge}`,
            409,
            AnmeldungsKatalog.VERBINDEN_PFAD_GOOGLE,
        );
    }

    /** Der Drive-Client mit der eigenen Verbindung des Nutzers — wirft DateiFehler (409 + verbindenPfad), wenn sie fehlt. */
    async clientFuer(userId: string, folge?: string): Promise<DriveClient> {
        try {
            const verbindung = await this.google.direkteVerbindung(userId, [DRIVE_RECHT]);
            return new this.dienst.DriveClient(
                (url, init) => verbindung.fetch(url, init),
                this.stueckBytes ? { stueckBytes: this.stueckBytes } : {},
            );
        } catch (err) {
            if (folge) throw DriveDateien.klar(err, 'Ohne gueltige Google-Verbindung geht das nicht', folge);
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
                ordner: this.dienst.DriveClient.ORDNER_NAME,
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

    /** Die Folge, wenn Entziehen an der Verbindung oder an Drive scheitert. */
    static readonly NICHTS_GEAENDERT_ENTZUG =
        'Die Datei bleibt freigegeben, bis das gelingt — bitte mit Google neu verbinden und noch einmal entziehen.';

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
            name: DriveDateien.pruefe(() => this.dienst.DriveClient.pruefeName(eingabe.name)),
            ersetzeId: eingabe.ersetzeId ? DriveDateien.pruefe(() => this.dienst.DriveClient.pruefeId(eingabe.ersetzeId)) : null,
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

    /**
     * Freigeben: erst in Drive „Jeder mit dem Link“, dann die Zeile (mit driveOeffentlich). Scheitert Drive, bleibt alles,
     * wie es war; scheitert die Zeile, wird die Drive-Freigabe zurueckgenommen. Liefert die /f/-Adresse.
     */
    async freigeben(userId: string, driveFileId: string): Promise<{ oeffentlich: string; datei: DateiSicht }> {
        const id = DriveDateien.pruefe(() => this.dienst.DriveClient.pruefeId(driveFileId));
        return this.mitDrive(userId, async (client) => {
            const datei = await client.metadaten(id);
            const zeile = await this.oeffentlichAnlegen(userId, client, datei);
            const oeffentlich = this.oeffentlicheAdresse(zeile.publicId);
            await this.zeigeFreigabe(client, id, oeffentlich);
            return { oeffentlich, datei: this.sicht(datei, zeile) };
        });
    }

    /**
     * Entziehen: erst die Drive-Freigabe weg, dann die Zeile (/f/ sofort 404, Clients cachen bis 60 s). Ist die Datei in
     * Drive freigegeben, braucht das die Verbindung — fehlt sie oder scheitert Drive, bleibt alles, wie es war, und der
     * Nutzer bekommt eine klare Meldung. Scheitert danach die Zeile, wird die Drive-Freigabe wiederhergestellt.
     * Altbestand ohne Drive-Freigabe wird auch ohne Verbindung entzogen.
     */
    async entziehen(userId: string, driveFileId: string): Promise<{ entzogen: boolean }> {
        const id = DriveDateien.pruefe(() => this.dienst.DriveClient.pruefeId(driveFileId));
        const zeile = (await this.freigaben.vonBesitzer(userId, [id])).get(id);
        await this.pruefeKonto(zeile, DriveDateien.NICHTS_GEAENDERT_ENTZUG);
        const client = zeile?.driveOeffentlich ? await this.clientFuer(userId, DriveDateien.NICHTS_GEAENDERT_ENTZUG) : null;
        if (client) await this.driveFreigabeWeg(client, id, DriveDateien.NICHTS_GEAENDERT_ENTZUG);
        let publicId: string | null;
        try {
            publicId = await this.freigaben.entziehe(userId, id);
        } catch (err) {
            if (client) await this.driveFreigabeZurueck(client, id);
            throw err;
        }
        if (publicId) this.meldeEntzug(publicId);
        // Best effort nach dem Loeschen der Zeile noch einmal: eine Selbstheilung, die zwischen Drive-Schritt und Zeile
        // eine Berechtigung angelegt hat (oder eine Drive-Freigabe ohne Vermerk), geht so auch weg. Dann die Anzeige.
        try {
            const nachher = client ?? (await this.clientFuer(userId));
            await this.nimmZurueck(nachher, userId, id);
            await this.zeigeFreigabe(nachher, id, null);
        } catch {
            // Ohne Verbindung: die Tabelle (Wahrheit fuer /f/) ist leer, eine Drive-Freigabe war nicht vermerkt.
        }
        return { entzogen: publicId !== null };
    }

    /**
     * Loeschen: erst die Drive-Freigabe weg (scheitert das, bleibt alles), dann die Zeile (oeffentlich sofort weg), dann
     * in den Drive-Papierkorb. Scheitert nur der Papierkorb, ist die Datei privat und ohne /f/-Adresse.
     */
    async loeschen(userId: string, driveFileId: string): Promise<void> {
        const id = DriveDateien.pruefe(() => this.dienst.DriveClient.pruefeId(driveFileId));
        await this.pruefeKonto((await this.freigaben.vonBesitzer(userId, [id])).get(id), 'Nichts wurde geloescht.');
        const client = await this.clientFuer(userId);
        await this.driveFreigabeWeg(client, id, 'Nichts wurde geloescht.');
        const publicId = await this.freigaben.entziehe(userId, id);
        if (publicId) this.meldeEntzug(publicId);
        await this.mitClient(() => client.loesche(id));
    }

    /**
     * /f/ als Rueckfall ueber die Verbindung: eine Freigabe ohne Drive-Freigabe (Altbestand) oder eine, die Google nicht
     * oeffentlich liefert, wird nachgeheilt — im Hintergrund, je Freigabe hoechstens alle 10 min. Wirft nie.
     */
    heileImHintergrund(zeile: DateiFreigabeZeile): void {
        if (this.heilend.has(zeile.publicId) || !DriveDateien.drosseln(this.heilPause, zeile.publicId, this.now())) return;
        const lauf = this.heile(zeile)
            .catch((err) => console.warn(`[dateien] Drive-Freigabe nicht nachgeholt (${DateiFehler.aus(err).code})`))
            .finally(() => this.heilend.delete(zeile.publicId));
        this.heilend.set(zeile.publicId, lauf);
    }

    /** Fuer Tests: warten, bis alle laufenden Selbstheilungen und Hintergrund-Pruefungen fertig sind. */
    async heilungenAbwarten(): Promise<void> {
        await Promise.all([...this.heilend.values(), ...this.hintergrund]);
    }

    /**
     * Nach einem oeffentlichen Treffer von /f/: mit gueltiger Verbindung des Besitzers im Hintergrund in Drive nachsehen,
     * je Freigabe hoechstens alle 10 min. Ist die Datei weg oder im Papierkorb (dort bliebe sie bis zu 30 Tage ueber den
     * Link erreichbar), Berechtigung und Zeile weg — ab da 404. Sonst Groesse, MD5 und ETag nachziehen. Wirft nie; ohne
     * Verbindung oder mit einem anderen Konto passiert nichts.
     */
    pruefeImHintergrund(zeile: DateiFreigabeZeile): void {
        if (!DriveDateien.drosseln(this.pruefPause, zeile.publicId, this.now())) return;
        const lauf: Promise<void> = this.pruefeInDrive(zeile)
            .catch((err) => {
                const code = DateiFehler.aus(err).code;
                if (code !== 'nicht_verbunden' && code !== 'verbindung_ungueltig' && code !== 'rechte_fehlen')
                    console.warn(`[dateien] Hintergrund-Pruefung gescheitert (${code})`);
            })
            .finally(() => this.hintergrund.delete(lauf));
        this.hintergrund.add(lauf);
    }

    /**
     * Die Datei einer Freigabe ist in Drive weg (oder im Papierkorb): Berechtigung best effort weg (sonst in die
     * Warteschlange), Zeile weg, RAM-Kopien weg. Fuer /f/ (Rueckfall) und die Hintergrund-Pruefung.
     */
    async verschwunden(zeile: DateiFreigabeZeile, client: DriveClient): Promise<void> {
        await this.nimmZurueck(client, zeile.ownerId, zeile.driveFileId, { trotzZeile: true });
        await this.freigaben.vergiss(zeile.publicId);
        this.meldeEntzug(zeile.publicId);
    }

    /** Wie viele Ruecknahmen noch in der Warteschlange stehen (Tests, Diagnose). */
    get ruecknahmenOffen(): number {
        return this.ruecknahmen.size;
    }

    /**
     * Die faelligen Ruecknahmen (mit `alle` jede) jetzt versuchen. Gibt es inzwischen wieder eine Zeile zur Datei, bleibt
     * die Berechtigung. Nach dem letzten Versuch: Warnung im Log (nur der Code), der Eintrag faellt weg.
     */
    async ruecknahmenNachholen(alle = false): Promise<void> {
        const jetzt = this.now();
        for (const [schluessel, r] of [...this.ruecknahmen]) {
            if (!alle && r.faellig > jetzt) continue;
            this.ruecknahmen.delete(schluessel);
            try {
                if (await this.freigaben.hatZeile(r.ownerId, r.driveFileId)) continue;
                const client = await this.clientFuer(r.ownerId);
                await client.oeffentlichEntziehen(r.driveFileId);
            } catch (err) {
                const abstand = DriveDateien.RUECKNAHME_ABSTAENDE_MS[r.versuch];
                if (abstand === undefined) {
                    console.warn(
                        `[dateien] Drive-Freigabe ohne Zeile nach mehreren Versuchen nicht entfernt (${DateiFehler.aus(err).code})`,
                    );
                    continue;
                }
                this.ruecknahmen.set(schluessel, { ...r, versuch: r.versuch + 1, faellig: this.now() + abstand });
            }
        }
        this.planeRuecknahmen();
    }

    /**
     * Die Datei einer Freigabe OHNE Verbindung laden (Drive „Jeder mit dem Link“). Groesse und Typ kommen aus der Zeile;
     * jede Abweichung (HTML-Seite, falsche Laenge) ist ein DriveFehler — der Aufrufer faellt auf die Verbindung zurueck.
     */
    ladeOeffentlich(zeile: DateiFreigabeZeile, optionen: { range?: string; signal?: AbortSignal } = {}): Promise<Response> {
        return this.dienst.DriveClient.ladeOeffentlich(zeile.driveFileId, this.oeffentlichFetch, {
            ...optionen,
            erwarteteGroesse: zeile.size,
            erwarteterTyp: zeile.mimeType,
        });
    }

    /**
     * /f/ sah ueber die Verbindung andere Metadaten als die Zeile (in Drive direkt geaendert): die Zeile nachfuehren,
     * damit der oeffentliche Weg (Laenge und ETag aus der Zeile) wieder passt. Wirft nie; wer nicht warten will, ruft mit void.
     */
    nachfuehren(zeile: DateiFreigabeZeile, datei: DriveDatei): Promise<void> {
        const daten = this.daten(datei);
        if (zeile.size === daten.size && zeile.etag === daten.etag && zeile.mimeType === daten.mimeType && zeile.name === daten.name)
            return Promise.resolve();
        return this.freigaben.aktualisiere(zeile.ownerId, zeile.driveFileId, daten).catch(() => undefined);
    }

    /** Fuer die MCP-Werkzeuge: laeuft die Verbindung des Nutzers in 24 h (voraussichtlich) ab, der Hinweis; sonst null. */
    async ablaufHinweis(userId: string): Promise<AblaufHinweis | null> {
        try {
            const ablauf = await this.google.ablauf(userId);
            if (!ablauf?.hinweisFaellig || !ablauf.laeuftVoraussichtlichAb) return null;
            return {
                laeuftVoraussichtlichAb: ablauf.laeuftVoraussichtlichAb,
                verbindenUrl: GoogleOAuthKlient.basisAus() + AnmeldungsKatalog.VERBINDEN_PFAD_GOOGLE,
            };
        } catch {
            return null;
        }
    }

    // ------------------------------------------------------------------ intern

    private meldeEntzug(publicId: string): void {
        for (const hoerer of this.entzugHoerer) hoerer(publicId);
    }

    private async nachUpload(userId: string, client: DriveClient, datei: DriveDatei, freigeben: boolean): Promise<DateiSicht> {
        // Ersetzt: eine bestehende Freigabe fuehrt Name, Typ, Groesse und ETag nach (die /f/-Adresse bleibt).
        await this.freigaben.aktualisiere(userId, datei.id, this.daten(datei));
        const vorhanden = (await this.freigaben.vonBesitzer(userId, [datei.id])).get(datei.id);
        if (!freigeben) return this.sicht(datei, vorhanden);
        let zeile: DateiFreigabeZeile;
        try {
            zeile = await this.oeffentlichAnlegen(userId, client, datei, vorhanden);
        } catch (err) {
            const fehler = DateiFehler.aus(err);
            throw new DateiFehler(
                fehler.code,
                `Die Datei liegt in Drive (id ${datei.id}), wurde aber nicht freigegeben: ${fehler.message}`,
                fehler.status,
                fehler.verbindenPfad,
            );
        }
        await this.zeigeFreigabe(client, datei.id, this.oeffentlicheAdresse(zeile.publicId));
        return this.sicht(datei, zeile);
    }

    /**
     * Freigeben ohne halben Zustand: erst Drive („Jeder mit dem Link“, idempotent), dann die Zeile mit driveOeffentlich.
     * Scheitert die Zeile, wird die Drive-Freigabe zurueckgenommen — ausser sie war schon vorher vermerkt.
     */
    private async oeffentlichAnlegen(
        userId: string,
        client: DriveClient,
        datei: DriveDatei,
        vorhanden?: DateiFreigabeZeile,
    ): Promise<DateiFreigabeZeile> {
        if (datei.groesse === null || datei.groesse > this.maxBytes) {
            throw new DateiFehler('zu_gross', `Freigegeben werden nur Dateien bis ${this.maxBytes} Bytes.`, 413);
        }
        const vorher = vorhanden ?? (await this.freigaben.vonBesitzer(userId, [datei.id])).get(datei.id);
        try {
            await client.oeffentlichMachen(datei.id);
        } catch (err) {
            // Brach der Aufruf erst nach Google ab (Frist), kann die Berechtigung trotzdem stehen: best effort weg.
            if (!vorher?.driveOeffentlich) await this.driveFreigabeZurueckNehmen(client, userId, datei.id);
            throw DriveDateien.klar(err, 'Google Drive hat die Freigabe abgelehnt', 'Nichts wurde freigegeben.');
        }
        try {
            // Das Konto der Verbindung, mit der freigegeben wurde: Entziehen/Loeschen pruefen es (anderes_konto).
            const kontoMail = await this.kontoVon(userId);
            return await this.freigaben.freigeben(userId, datei.id, { ...this.daten(datei), driveOeffentlich: true, kontoMail });
        } catch (err) {
            if (!vorher?.driveOeffentlich) await this.driveFreigabeZurueckNehmen(client, userId, datei.id);
            throw err;
        }
    }

    /** Die Drive-Freigabe weg; eine verschwundene Datei ist nicht oeffentlich. Sonst DateiFehler mit klarem Satz. */
    private async driveFreigabeWeg(client: DriveClient, id: string, folge: string): Promise<void> {
        try {
            await client.oeffentlichEntziehen(id);
        } catch (err) {
            if (istDriveFehler(err) && err.code === 'nicht_gefunden') return;
            throw DriveDateien.klar(err, 'Die Freigabe in Google Drive liess sich nicht entfernen', folge);
        }
    }

    /** Ausgleich nach einem gescheiterten Tabellen-Schritt beim Entziehen: die Drive-Freigabe wiederherstellen. */
    private async driveFreigabeZurueck(client: DriveClient, id: string): Promise<void> {
        await client.oeffentlichMachen(id).catch((err) => {
            console.warn(`[dateien] Drive-Freigabe nicht wiederhergestellt (${DateiFehler.aus(err).code}) — /f/ heilt nach`);
        });
    }

    /**
     * Eine Drive-Berechtigung ohne (gueltige) Zeile wegnehmen; scheitert das, in die RAM-Warteschlange (wenige
     * Wiederholungen mit wachsendem Abstand). Gibt es eine Zeile zur Datei, bleibt sie — ausser `trotzZeile` (die Datei
     * ist in Drive weg, ihre Zeile wird gleich geloescht).
     */
    private async nimmZurueck(client: DriveClient, ownerId: string, id: string, opt: { trotzZeile?: boolean } = {}): Promise<void> {
        if (!opt.trotzZeile && (await this.freigaben.hatZeile(ownerId, id).catch(() => false))) return;
        try {
            await client.oeffentlichEntziehen(id);
        } catch (err) {
            // Ganz weg (nicht nur im Papierkorb): dann ist auch nichts mehr oeffentlich.
            if (istDriveFehler(err) && err.code === 'nicht_gefunden') return;
            console.warn(`[dateien] Drive-Freigabe nicht zurueckgenommen (${DateiFehler.aus(err).code}) — neuer Versuch spaeter`);
            this.merkeRuecknahme(ownerId, id);
        }
    }

    private merkeRuecknahme(ownerId: string, driveFileId: string): void {
        const schluessel = `${ownerId}\n${driveFileId}`;
        if (!this.ruecknahmen.has(schluessel) && this.ruecknahmen.size >= DriveDateien.RUECKNAHME_MAX) {
            console.warn('[dateien] Ruecknahme-Warteschlange voll — Eintrag verworfen');
            return;
        }
        this.ruecknahmen.set(schluessel, {
            ownerId,
            driveFileId,
            versuch: 1,
            faellig: this.now() + DriveDateien.RUECKNAHME_ABSTAENDE_MS[0],
        });
        this.planeRuecknahmen();
    }

    /** Eine Uhr fuer den naechsten faelligen Eintrag; haelt den Prozess nicht am Leben. */
    private planeRuecknahmen(): void {
        if (this.ruecknahmeUhr) clearTimeout(this.ruecknahmeUhr);
        this.ruecknahmeUhr = null;
        if (this.ruecknahmen.size === 0) return;
        const naechste = Math.min(...[...this.ruecknahmen.values()].map((r) => r.faellig));
        this.ruecknahmeUhr = setTimeout(() => void this.ruecknahmenNachholen(), Math.max(1_000, naechste - this.now()));
        this.ruecknahmeUhr.unref?.();
    }

    /** Ausgleich nach einem gescheiterten Tabellen-Schritt beim Freigeben: die Drive-Freigabe wieder weg. */
    private async driveFreigabeZurueckNehmen(client: DriveClient, ownerId: string, id: string): Promise<void> {
        await this.nimmZurueck(client, ownerId, id);
    }

    /**
     * Selbstheilung: Drive-Freigabe setzen, dann vermerken (je Besitzer und Datei). Gibt es keine Zeile zur Datei mehr
     * (gerade entzogen) oder scheitert der Vermerk, wird die Berechtigung wieder entfernt — die Tabelle bleibt die Wahrheit.
     */
    private async heile(zeile: DateiFreigabeZeile): Promise<void> {
        const client = await this.clientFuer(zeile.ownerId);
        await client.oeffentlichMachen(zeile.driveFileId);
        const vermerkt = await this.freigaben.vermerkeDriveOeffentlich(zeile.ownerId, zeile.driveFileId).catch(() => false);
        if (!vermerkt) await this.nimmZurueck(client, zeile.ownerId, zeile.driveFileId, { trotzZeile: true });
    }

    /** Hintergrund-Pruefung einer oeffentlich ausgelieferten Freigabe (siehe pruefeImHintergrund). */
    private async pruefeInDrive(zeile: DateiFreigabeZeile): Promise<void> {
        const client = await this.clientFuer(zeile.ownerId);
        if (!(await this.kontoPasst(zeile))) return;
        let datei: DriveDatei;
        try {
            datei = await client.metadaten(zeile.driveFileId);
        } catch (err) {
            if (istDriveFehler(err) && err.code === 'nicht_gefunden') return this.verschwunden(zeile, client);
            throw err;
        }
        await this.nachfuehren(zeile, datei);
    }

    /** true = jetzt erlaubt (und vermerkt); false = noch in der Pause. Begrenzt die Karte. */
    private static drosseln(pause: Map<string, number>, schluessel: string, jetzt: number): boolean {
        if ((pause.get(schluessel) ?? 0) > jetzt) return false;
        if (pause.size >= DriveDateien.HEIL_PAUSE_MAX) {
            for (const [k, bis] of pause) if (bis <= jetzt) pause.delete(k);
            if (pause.size >= DriveDateien.HEIL_PAUSE_MAX) pause.delete(pause.keys().next().value!);
        }
        pause.set(schluessel, jetzt + DriveDateien.HEIL_PAUSE_MS);
        return true;
    }

    /** Verbindungs- und Drive-Fehler mit einem klaren Satz und der Folge („Nichts wurde …“); Code und Status bleiben. */
    private static klar(err: unknown, was: string, folge: string): DateiFehler {
        const fehler = DateiFehler.aus(err);
        return new DateiFehler(fehler.code, `${was}: ${fehler.message} ${folge}`, fehler.status, fehler.verbindenPfad);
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

    private daten(datei: DriveDatei) {
        return { name: datei.name, mimeType: datei.mimeType, size: datei.groesse ?? 0, etag: this.dienst.DriveClient.etagVon(datei) };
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
