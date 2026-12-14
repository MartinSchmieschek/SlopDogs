// Die Tabelle DateiFreigabe (Teil 3): welche Drive-Datei unter welcher oeffentlichen ID auf /f/ liegt.
//
// Die Tabelle ist die Wahrheit fuer /f/: Freigeben legt eine Zeile an, Entziehen loescht sie — danach liefert /f/
// sofort 404 (abgesehen vom 60-s-Cache der Clients). Jede schreibende Methode ist an den Besitzer gebunden
// (`ownerId` im where): ein Nutzer aendert nie die Freigaben eines anderen. Die oeffentliche ID ist zufaellig
// (128 Bit, base64url) und nie die Drive-ID.
import { randomBytes } from 'crypto';
import type { PrismaClient } from '../../store/generated/prisma-auth-client';

export type DateiFreigabePrisma = Pick<PrismaClient, 'dateiFreigabe'>;

export interface DateiFreigabeZeile {
    publicId: string;
    ownerId: string;
    driveFileId: string;
    name: string;
    mimeType: string;
    size: number;
    etag: string | null;
    createdAt: Date;
}

/** Was beim Freigeben oder Ersetzen in die Zeile kommt. */
export interface DateiFreigabeDaten {
    name: string;
    mimeType: string;
    size: number;
    etag: string | null;
}

export class DateiFreigaben {
    /** 16 Byte = 128 Bit, base64url ohne Auffuellung: 22 Zeichen. */
    static readonly ID_BYTES = 16;
    static readonly ID_RX = /^[A-Za-z0-9_-]{22}$/;

    constructor(private readonly prisma: DateiFreigabePrisma) {}

    static neueId(): string {
        return randomBytes(DateiFreigaben.ID_BYTES).toString('base64url');
    }

    /** Fuer /f/: die Zeile zu einer oeffentlichen ID; null fuer Unbekanntes und alles, was keine ID sein kann. */
    async finde(publicId: string): Promise<DateiFreigabeZeile | null> {
        if (!DateiFreigaben.ID_RX.test(publicId)) return null;
        return (await this.prisma.dateiFreigabe.findUnique({ where: { publicId } })) as DateiFreigabeZeile | null;
    }

    /** Die Freigaben eines Besitzers, je Drive-ID — fuer die Liste. */
    async vonBesitzer(ownerId: string, driveFileIds?: readonly string[]): Promise<Map<string, DateiFreigabeZeile>> {
        const zeilen = (await this.prisma.dateiFreigabe.findMany({
            where: { ownerId, ...(driveFileIds ? { driveFileId: { in: [...driveFileIds] } } : {}) },
        })) as DateiFreigabeZeile[];
        return new Map(zeilen.map((z) => [z.driveFileId, z]));
    }

    /**
     * Freigeben: anlegen, oder die vorhandene Zeile dieses Besitzers fuer diese Datei mit frischen Daten fuehren (die
     * oeffentliche ID bleibt). Zwei gleichzeitige Freigaben derselben Datei enden in einer Zeile.
     */
    async freigeben(ownerId: string, driveFileId: string, daten: DateiFreigabeDaten): Promise<DateiFreigabeZeile> {
        const where = { ownerId_driveFileId: { ownerId, driveFileId } };
        try {
            return (await this.prisma.dateiFreigabe.upsert({
                where,
                create: { publicId: DateiFreigaben.neueId(), ownerId, driveFileId, ...daten },
                update: { ...daten },
            })) as DateiFreigabeZeile;
        } catch (err) {
            // Wettlauf zweier Anlagen (P2002): die andere hat gewonnen — ihre Zeile gilt.
            const vorhanden = (await this.prisma.dateiFreigabe.findUnique({ where })) as DateiFreigabeZeile | null;
            if (vorhanden) return vorhanden;
            throw err;
        }
    }

    /** Nach einem Ersetzen: Name, Typ, Groesse, ETag der freigegebenen Zeile nachziehen (falls freigegeben). */
    async aktualisiere(ownerId: string, driveFileId: string, daten: DateiFreigabeDaten): Promise<void> {
        await this.prisma.dateiFreigabe.updateMany({ where: { ownerId, driveFileId }, data: { ...daten } });
    }

    /** Entziehen (und Loeschen der Datei): die Zeile des Besitzers geht weg. Liefert ihre oeffentliche ID, null ohne Zeile. */
    async entziehe(ownerId: string, driveFileId: string): Promise<string | null> {
        const zeile = await this.prisma.dateiFreigabe.findUnique({ where: { ownerId_driveFileId: { ownerId, driveFileId } } });
        if (!zeile) return null;
        const { count } = await this.prisma.dateiFreigabe.deleteMany({ where: { ownerId, driveFileId } });
        return count > 0 ? zeile.publicId : null;
    }

    /** Konto geloescht: alle Freigaben des Nutzers weg (die Tabelle hat keinen Fremdschluessel auf User). */
    async vergissNutzer(ownerId: string): Promise<number> {
        const { count } = await this.prisma.dateiFreigabe.deleteMany({ where: { ownerId } });
        return count;
    }

    /** /f/ fand die Datei in Drive nicht mehr: die Zeile ist tot. */
    async vergiss(publicId: string): Promise<void> {
        await this.prisma.dateiFreigabe.deleteMany({ where: { publicId } });
    }
}
