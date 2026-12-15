// Die Tabelle UserVerbindung (Anmeldung als Baustein): je Nutzer und Anbieter eine Zeile, der Refresh-Token nur
// verschluesselt — mit dem MasterKeyring des Key-Stores (AES-256-GCM, AAD = userId + `verbindung:<anbieter>`).
// Ein Chiffrat, das in eine fremde Zeile kopiert wird, entschluesselt dort nicht.
//
// Was hier NIE passiert: der Refresh-Token verlaesst diesen Store ueber eine Lese-Sicht. `finde` liefert die
// Sicht ohne Chiffrat; `refreshTokenVon` ist nur fuer GoogleVerbindungen (Erneuern, Widerruf).
import type { PrismaClient } from '../../store/generated/prisma-auth-client';
import type { MasterKeyring } from '../KeyStoreService';
import { MB, SchreibEinstellung, type SchreibEingabe, type SchreibSpalten, type SchreibStand } from '../schreiben/SchreibEinstellung';
import { VerbindungsFehler } from './GoogleOAuth';

export type VerbindungsAnbieterName = 'google';

export type VerbindungsPrisma = Pick<PrismaClient, 'userVerbindung'>;

/** Eine Zeile, wie sie in der DB liegt — nur innerhalb dieses Moduls und GoogleVerbindungen. */
interface VerbindungsZeile extends SchreibSpalten {
    id: string;
    userId: string;
    anbieter: string;
    rechte: string;
    kontoMail: string | null;
    ciphertext: string;
    iv: string;
    authTag: string;
    keyVersion: number;
    createdAt: Date;
    lastUsedAt: Date | null;
    ungueltigSeit?: Date | null;
}

/** Die Sicht ohne Geheimnis — fuer Status, REST, MCP. */
export interface VerbindungsSicht {
    anbieter: VerbindungsAnbieterName;
    rechte: string[];
    kontoMail: string | null;
    createdAt: string;
    lastUsedAt: string | null;
    /** Seit wann der Anbieter den Refresh-Token nicht mehr annimmt (invalid_grant); null = gueltig, soweit bekannt. */
    ungueltigSeit: string | null;
}

/** Ergebnis eines Schreib-Zaehlers (Teil 7.9, Stufe auch_andere). */
export type SchreibZaehlung = 'gezaehlt' | 'limit_erreicht' | 'schreiben_aus';

export class VerbindungsStore {
    /** lastUsedAt hoechstens so oft schreiben. */
    static readonly BERUEHREN_ALLE_MS = 60_000;
    private readonly zuletztBeruehrt = new Map<string, number>();

    constructor(
        private readonly prisma: VerbindungsPrisma,
        private readonly keyring: MasterKeyring | null,
        private readonly now: () => number = Date.now,
    ) {}

    /** Ohne Master-Key keine Verbindungen (wie der Key-Store: aus statt Klartext). */
    get aktiv(): boolean {
        return this.keyring !== null;
    }

    async finde(userId: string, anbieter: VerbindungsAnbieterName): Promise<VerbindungsSicht | null> {
        const zeile = await this.zeile(userId, anbieter);
        return zeile ? VerbindungsStore.sichtVon(zeile) : null;
    }

    /** Anlegen oder ersetzen (ein Nutzer, ein Anbieter, eine Verbindung). */
    async speichere(
        userId: string,
        anbieter: VerbindungsAnbieterName,
        input: { refreshToken: string; rechte: readonly string[]; kontoMail: string | null },
    ): Promise<VerbindungsSicht> {
        const versiegelt = this.versiegle(userId, anbieter, input.refreshToken);
        const data = { rechte: [...input.rechte].sort().join(','), kontoMail: input.kontoMail, ...versiegelt };
        const zeile = (await this.prisma.userVerbindung.upsert({
            where: { userId_anbieter: { userId, anbieter } },
            create: { userId, anbieter, createdAt: new Date(this.now()), ...data },
            // createdAt = verbunden seit: Neu-Verbinden (auch Ersetzen) setzt den Zeitpunkt zurueck (Vorwarnung vor dem Ablauf).
            // Teil 7.9: Schreib-Stufe, Limit und Tageszaehler bleiben beim Neu-Verbinden (Stufe ist eine Entscheidung des Nutzers,
            // kein Teil des Tokens; ein Neu-Verbinden setzt das Tageslimit nicht zurueck). Erst Trennen (Zeile weg) setzt auf aus.
            update: { ...data, createdAt: new Date(this.now()), lastUsedAt: null, ungueltigSeit: null },
        })) as VerbindungsZeile;
        return VerbindungsStore.sichtVon(zeile);
    }

    /** Google gibt beim Erneuern selten einen neuen Refresh-Token — dann ersetzt er den alten. */
    /**
     * Ersetzt den Refresh-Token nur, wenn die Zeile noch den alten traegt — ein gleichzeitiges Neu-Verbinden (anderes
     * Konto) wird so nicht mit dem rotierten Token des alten ueberschrieben.
     */
    async ersetzeRefreshToken(userId: string, anbieter: VerbindungsAnbieterName, neu: string, alt: string): Promise<void> {
        const zeile = await this.zeile(userId, anbieter);
        if (!zeile || !this.keyring) return;
        let jetzt: string;
        try {
            jetzt = this.keyring.open({ ...zeile, ownerId: userId, alias: VerbindungsStore.aadAlias(anbieter) });
        } catch {
            return;
        }
        if (jetzt !== alt) return;
        await this.prisma.userVerbindung.updateMany({
            where: { id: zeile.id, ciphertext: zeile.ciphertext },
            data: this.versiegle(userId, anbieter, neu),
        });
    }

    /** Der Refresh-Token im Klartext — nur im Speicher von GoogleVerbindungen, nie in einer Antwort. */
    async refreshTokenVon(userId: string, anbieter: VerbindungsAnbieterName): Promise<string | null> {
        const zeile = await this.zeile(userId, anbieter);
        if (!zeile) return null;
        if (!this.keyring) throw new VerbindungsFehler('verbindungen_aus', 'Verbindungen sind auf diesem Server aus.', 503);
        try {
            return this.keyring.open({ ...zeile, ownerId: userId, alias: VerbindungsStore.aadAlias(anbieter) });
        } catch {
            throw new VerbindungsFehler(
                'verbindung_unlesbar',
                'Die gespeicherte Verbindung ist nicht entschluesselbar (Master-Key gewechselt) — bitte neu verbinden.',
                500,
            );
        }
    }

    async loesche(userId: string, anbieter: VerbindungsAnbieterName): Promise<boolean> {
        const { count } = await this.prisma.userVerbindung.deleteMany({ where: { userId, anbieter } });
        this.zuletztBeruehrt.delete(`${userId}\u0000${anbieter}`);
        return count > 0;
    }

    /** Alle Zeilen eines Nutzers, jeder Anbieter — fuer das Loeschen eines Kontos. Anzahl der geloeschten Zeilen. */
    async loescheAlle(userId: string): Promise<number> {
        const { count } = await this.prisma.userVerbindung.deleteMany({ where: { userId } });
        for (const key of [...this.zuletztBeruehrt.keys()]) if (key.startsWith(`${userId}\u0000`)) this.zuletztBeruehrt.delete(key);
        return count;
    }

    /**
     * Rotation wie `KeyStoreService.rotate`: jede Zeile, die nicht auf der hoechsten Master-Key-Version liegt, wird
     * umgeschluesselt. Nicht entschluesselbare Zeilen bleiben unangetastet und zaehlen als `failed`. Das Update greift
     * nur, wenn die Zeile noch dieselbe Version traegt — ein gleichzeitiges Neu-Verbinden wird nicht ueberschrieben.
     */
    async rotiere(options: { userId?: string; batchSize?: number } = {}): Promise<{ target: number; rotated: number; failed: number }> {
        if (!this.keyring) throw new VerbindungsFehler('verbindungen_aus', 'Verbindungen sind auf diesem Server aus.', 503);
        const keyring = this.keyring;
        const target = keyring.currentVersion;
        const take = Math.max(1, options.batchSize ?? 100);
        let rotated = 0;
        let failed = 0;
        let cursor: string | undefined;
        for (;;) {
            const rows = (await this.prisma.userVerbindung.findMany({
                where: { keyVersion: { not: target }, ...(options.userId ? { userId: options.userId } : {}) },
                orderBy: { id: 'asc' },
                take,
                ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            })) as VerbindungsZeile[];
            if (rows.length === 0) break;
            for (const row of rows) {
                const anbieter = row.anbieter as VerbindungsAnbieterName;
                let refreshToken: string;
                try {
                    refreshToken = keyring.open({ ...row, ownerId: row.userId, alias: VerbindungsStore.aadAlias(anbieter) });
                } catch {
                    failed++;
                    continue;
                }
                await this.prisma.userVerbindung.updateMany({
                    where: { id: row.id, keyVersion: row.keyVersion },
                    data: keyring.seal(row.userId, VerbindungsStore.aadAlias(anbieter), refreshToken),
                });
                rotated++;
            }
            cursor = rows[rows.length - 1].id;
        }
        return { target, rotated, failed };
    }

    /**
     * Der Anbieter nimmt den Refresh-Token nicht mehr an (invalid_grant: abgelaufen, im Testmodus von Google nach 7 Tagen,
     * oder widerrufen). Die Zeile bleibt (UI und list_keys zeigen `verbindung_ungueltig` mit Link zum Neu-Verbinden);
     * Neu-Verbinden (`speichere`) setzt die Marke zurueck. Nur die Zeile mit genau diesem Chiffrat — ein gleichzeitiges
     * Neu-Verbinden wird nicht als ungueltig markiert.
     */
    async markiereUngueltig(userId: string, anbieter: VerbindungsAnbieterName, ciphertext: string | null): Promise<void> {
        await this.prisma.userVerbindung
            .updateMany({
                where: { userId, anbieter, ungueltigSeit: null, ...(ciphertext ? { ciphertext } : {}) },
                data: { ungueltigSeit: new Date(this.now()) },
            })
            .catch(() => undefined);
    }

    /** Das aktuelle Chiffrat (fuer `markiereUngueltig`) — kein Klartext. */
    async chiffratVon(userId: string, anbieter: VerbindungsAnbieterName): Promise<string | null> {
        return (await this.zeile(userId, anbieter))?.ciphertext ?? null;
    }

    /** Teil 7.9: Stufe, Tageslimit und heutiger Verbrauch der Verbindung; null ohne Verbindung. */
    async schreibStand(userId: string, anbieter: VerbindungsAnbieterName, now: Date = new Date(this.now())): Promise<SchreibStand | null> {
        const zeile = await this.zeile(userId, anbieter);
        return zeile ? SchreibEinstellung.standVon(zeile, now) : null;
    }

    /**
     * Teil 7.9: Stufe und/oder Tageslimit setzen — nur an der eigenen, bestehenden Verbindung (null ohne). Der Zaehler
     * bleibt: ein gesenktes Limit gilt ab dem naechsten Schreibvorgang, ein Stufenwechsel setzt den Tag nicht zurueck.
     */
    async setzeSchreiben(
        userId: string,
        anbieter: VerbindungsAnbieterName,
        eingabe: SchreibEingabe,
        now: Date = new Date(this.now()),
    ): Promise<SchreibStand | null> {
        const data: Record<string, unknown> = {};
        if (eingabe.stufe !== undefined) data.schreibStufe = eingabe.stufe;
        if (eingabe.limitDateien !== undefined) data.schreibLimitDateien = eingabe.limitDateien;
        if (eingabe.limitMb !== undefined) data.schreibLimitMb = eingabe.limitMb;
        if (Object.keys(data).length > 0) {
            const { count } = await this.prisma.userVerbindung.updateMany({ where: { userId, anbieter }, data });
            if (count === 0) return null;
        }
        return this.schreibStand(userId, anbieter, now);
    }

    /**
     * Teil 7.9: ein Schreibvorgang eines Besuchers (Stufe auch_andere) mit `bytes`, atomar in der Datenbank und VOR dem
     * Schreiben: am selben Berliner Tag nur hoch, solange danach weder die Anzahl noch die MB ueber dem Limit liegen; an
     * einem neuen Tag zaehlt er als erster. Nur solange die Zeile auf auch_andere steht. Das Limit kommt aus der Zeile;
     * das Update greift nur, wenn es seit dem Lesen gleich blieb (sonst neu lesen) — parallele Laeufe ueberschreiten es
     * nie. Gezaehlt wird der Versuch: scheitert danach das Schreiben bei Google, bleibt er gezaehlt (begrenzt auch
     * Fehlversuche auf fremde Kosten).
     */
    async zaehleSchreiben(
        userId: string,
        anbieter: VerbindungsAnbieterName,
        bytes: number,
        now: Date = new Date(this.now()),
    ): Promise<SchreibZaehlung> {
        const heute = SchreibEinstellung.tagVon(now);
        for (let versuch = 0; versuch < 4; versuch++) {
            const zeile = await this.zeile(userId, anbieter);
            if (!zeile || SchreibEinstellung.stufeVon(zeile.schreibStufe) !== 'auch_andere') return 'schreiben_aus';
            const stand = SchreibEinstellung.standVon(zeile, now);
            const hoechstensVorher = stand.limitMb * MB - bytes;
            if (hoechstensVorher < 0 || stand.limitDateien < 1) return 'limit_erreicht';
            const unveraendert = {
                id: zeile.id,
                schreibStufe: 'auch_andere',
                schreibLimitDateien: stand.limitDateien,
                schreibLimitMb: stand.limitMb,
            };
            const gleicherTag = await this.prisma.userVerbindung.updateMany({
                where: {
                    ...unveraendert,
                    schreibTag: heute,
                    schreibHeuteDateien: { lt: stand.limitDateien },
                    schreibHeuteBytes: { lte: hoechstensVorher },
                },
                data: { schreibHeuteDateien: { increment: 1 }, schreibHeuteBytes: { increment: bytes } },
            });
            if (gleicherTag.count > 0) return 'gezaehlt';
            const neuerTag = await this.prisma.userVerbindung.updateMany({
                where: { ...unveraendert, OR: [{ schreibTag: null }, { schreibTag: { not: heute } }] },
                data: { schreibHeuteDateien: 1, schreibHeuteBytes: bytes, schreibTag: heute },
            });
            if (neuerTag.count > 0) return 'gezaehlt';
            // Heute schon voll (Limit unveraendert gelesen): fertig. Sonst lief etwas dazwischen (Tageswechsel, Limit) — neu lesen.
            if (zeile.schreibTag === heute && (stand.heuteDateien >= stand.limitDateien || stand.heuteBytes > hoechstensVorher)) {
                return 'limit_erreicht';
            }
        }
        return 'limit_erreicht';
    }

    /** lastUsedAt nachziehen, gedrosselt; ein Fehler hier stoert keinen Lauf. */
    beruehre(userId: string, anbieter: VerbindungsAnbieterName): void {
        const key = `${userId}\u0000${anbieter}`;
        const jetzt = this.now();
        if (jetzt - (this.zuletztBeruehrt.get(key) ?? 0) < VerbindungsStore.BERUEHREN_ALLE_MS) return;
        this.zuletztBeruehrt.set(key, jetzt);
        void this.prisma.userVerbindung
            .updateMany({ where: { userId, anbieter }, data: { lastUsedAt: new Date(jetzt) } })
            .catch(() => undefined);
    }

    private async zeile(userId: string, anbieter: VerbindungsAnbieterName): Promise<VerbindungsZeile | null> {
        return (await this.prisma.userVerbindung.findUnique({
            where: { userId_anbieter: { userId, anbieter } },
        })) as VerbindungsZeile | null;
    }

    private versiegle(userId: string, anbieter: VerbindungsAnbieterName, refreshToken: string) {
        if (!this.keyring) throw new VerbindungsFehler('verbindungen_aus', 'Verbindungen sind auf diesem Server aus.', 503);
        return this.keyring.seal(userId, VerbindungsStore.aadAlias(anbieter), refreshToken);
    }

    /** Der Teil der AAD neben der userId — kann mit keinem UserKey-Alias kollidieren (dort ist `:` verboten). */
    private static aadAlias(anbieter: VerbindungsAnbieterName): string {
        return `verbindung:${anbieter}`;
    }

    private static sichtVon(zeile: VerbindungsZeile): VerbindungsSicht {
        return {
            anbieter: zeile.anbieter as VerbindungsAnbieterName,
            rechte: zeile.rechte ? zeile.rechte.split(',').filter(Boolean) : [],
            kontoMail: zeile.kontoMail,
            createdAt: new Date(zeile.createdAt).toISOString(),
            lastUsedAt: zeile.lastUsedAt ? new Date(zeile.lastUsedAt).toISOString() : null,
            ungueltigSeit: zeile.ungueltigSeit ? new Date(zeile.ungueltigSeit).toISOString() : null,
        };
    }
}
