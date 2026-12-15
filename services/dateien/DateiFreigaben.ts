// Die Tabelle DateiFreigabe (Teil 3; seit Teil 7 die allgemeine Freigabe-Tabelle, die der Server Plugins als
// `IPluginFreigaben` gibt): welche Datei eines Besitzers unter welcher oeffentlichen ID ausgeliefert wird.
//
// Die Tabelle ist die Wahrheit fuer die Auslieferung: Freigeben legt eine Zeile an, Entziehen loescht sie — danach
// liefert die Adresse sofort 404 (abgesehen vom 60-s-Cache der Clients). Was in Drive selbst geschieht (Papierkorb,
// Aenderungen), verfolgt der Server nicht (Entscheid 10-0, 14.12.). Jede schreibende Methode ist an den Besitzer
// gebunden (`ownerId` im where): ein Nutzer aendert nie die Freigaben eines anderen. Die oeffentliche ID ist zufaellig
// (128 Bit, base64url) und nie die Drive-ID.
//
// `driveOeffentlich` (seit dogs-drive 0.2.0): die Datei ist zusaetzlich in Drive selbst fuer „Jeder mit dem Link“
// freigegeben und laedt ohne die Verbindung des Besitzers. Altbestand (false) heilt das Plugin beim Start
// (`ohneOeffentlich`).
//
// `kontoMail`: das Google-Konto der Verbindung beim Freigeben. Ist inzwischen ein anderes Konto verbunden, sieht
// SlopDogs die Datei nicht (`drive.file`) — Entziehen und Loeschen brechen dann klar ab, statt „nicht gefunden“ als
// erledigt zu werten. null = Altbestand oder Konto unbekannt: wie bisher.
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
    /** In Drive selbst „Jeder mit dem Link“ — die Datei laedt dann ohne Verbindung (/k/datei?datei=). */
    driveOeffentlich: boolean;
    /** Google-Konto der Verbindung beim Freigeben; null = Altbestand/unbekannt. */
    kontoMail: string | null;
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
    /** Eine Drive-ID, wie sie in der Tabelle stehen kann (Form wie dogs-drive). */
    static readonly DRIVE_ID_RX = /^[A-Za-z0-9_-]{10,200}$/;

    constructor(private readonly prisma: DateiFreigabePrisma) {}

    static neueId(): string {
        return randomBytes(DateiFreigaben.ID_BYTES).toString('base64url');
    }

    /** Fuer /k/datei?datei=: die Zeile zu einer oeffentlichen ID; null fuer Unbekanntes und alles, was keine ID sein kann. */
    async finde(publicId: string): Promise<DateiFreigabeZeile | null> {
        if (!DateiFreigaben.ID_RX.test(publicId)) return null;
        return (await this.prisma.dateiFreigabe.findUnique({ where: { publicId } })) as DateiFreigabeZeile | null;
    }

    /**
     * Teil 8 (Nira): wem gehoeren Freigaben dieser Drive-Datei? Fuer `/k/datei?link=` — der Abruf zaehlt dann gegen die
     * Grenzen des Besitzers. Hoechstens drei verschiedene (mehr als einer ist ohnehin nicht eindeutig); [] fuer Unbekanntes.
     */
    async besitzerVonDrive(driveFileId: string): Promise<string[]> {
        if (typeof driveFileId !== 'string' || !DateiFreigaben.DRIVE_ID_RX.test(driveFileId)) return [];
        const zeilen = (await this.prisma.dateiFreigabe.findMany({
            where: { driveFileId },
            select: { ownerId: true },
            distinct: ['ownerId'],
            take: 3,
        })) as Array<{ ownerId: string }>;
        return zeilen.map((z) => z.ownerId);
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
    async freigeben(
        ownerId: string,
        driveFileId: string,
        eingabe: DateiFreigabeDaten & { driveOeffentlich?: boolean; kontoMail?: string | null },
    ): Promise<DateiFreigabeZeile> {
        const where = { ownerId_driveFileId: { ownerId, driveFileId } };
        // Nur bekannte Felder in die Zeile (ein Plugin reicht die Form aus core, nie mehr); fehlende wie bisher.
        const daten = {
            name: eingabe.name,
            mimeType: eingabe.mimeType,
            size: eingabe.size,
            etag: eingabe.etag,
            driveOeffentlich: eingabe.driveOeffentlich === true,
            kontoMail: typeof eingabe.kontoMail === 'string' ? eingabe.kontoMail : null,
        };
        try {
            return (await this.prisma.dateiFreigabe.upsert({
                where,
                create: { publicId: DateiFreigaben.neueId(), ownerId, driveFileId, ...daten },
                update: { ...daten },
            })) as DateiFreigabeZeile;
        } catch (err) {
            // Wettlauf zweier Anlagen (P2002): die andere hat gewonnen — ihre Zeile gilt.
            const vorhanden = (await this.prisma.dateiFreigabe.findUnique({ where })) as DateiFreigabeZeile | null;
            if (vorhanden && daten.driveOeffentlich && !vorhanden.driveOeffentlich) {
                await this.vermerkeDriveOeffentlich(ownerId, driveFileId);
                return { ...vorhanden, driveOeffentlich: true };
            }
            if (vorhanden) return vorhanden;
            throw err;
        }
    }

    /** Nach einem Ersetzen: Name, Typ, Groesse, ETag der freigegebenen Zeile nachziehen (falls freigegeben). */
    async aktualisiere(ownerId: string, driveFileId: string, daten: DateiFreigabeDaten): Promise<void> {
        const { name, mimeType, size, etag } = daten;
        await this.prisma.dateiFreigabe.updateMany({ where: { ownerId, driveFileId }, data: { name, mimeType, size, etag } });
    }

    /** Entziehen (und Loeschen der Datei): die Zeile des Besitzers geht weg. Liefert ihre oeffentliche ID, null ohne Zeile. */
    async entziehe(ownerId: string, driveFileId: string): Promise<string | null> {
        const zeile = await this.prisma.dateiFreigabe.findUnique({ where: { ownerId_driveFileId: { ownerId, driveFileId } } });
        if (!zeile) return null;
        const { count } = await this.prisma.dateiFreigabe.deleteMany({ where: { ownerId, driveFileId } });
        return count > 0 ? zeile.publicId : null;
    }

    /**
     * Die Drive-Freigabe einer Datei vermerken (Selbstheilung der oeffentlichen Adresse) — je Besitzer und Datei, nicht je publicId: gibt es
     * irgendeine Zeile zu dieser Datei (auch eine inzwischen neu angelegte), bleibt die Berechtigung. Liefert false nur,
     * wenn es keine Zeile mehr gibt — dann hat jemand gerade entzogen, und der Aufrufer nimmt die Berechtigung weg.
     */
    async vermerkeDriveOeffentlich(ownerId: string, driveFileId: string): Promise<boolean> {
        const { count } = await this.prisma.dateiFreigabe.updateMany({
            where: { ownerId, driveFileId },
            data: { driveOeffentlich: true },
        });
        return count > 0;
    }

    /** Gibt es (noch) eine Zeile dieses Besitzers zu dieser Datei? Vor einer nachgeholten Ruecknahme. */
    async hatZeile(ownerId: string, driveFileId: string): Promise<boolean> {
        return (await this.prisma.dateiFreigabe.count({ where: { ownerId, driveFileId } })) > 0;
    }

    /** Konto geloescht: alle Freigaben des Nutzers weg (die Tabelle hat keinen Fremdschluessel auf User). */
    async vergissNutzer(ownerId: string): Promise<number> {
        const { count } = await this.prisma.dateiFreigabe.deleteMany({ where: { ownerId } });
        return count;
    }

    /**
     * Altbestand: Zeilen ohne Drive-Freigabe (`driveOeffentlich = false`), die aeltesten zuerst, hoechstens `limit` — fuer
     * die Heilung beim Start des Datei-Plugins.
     */
    async ohneOeffentlich(limit: number): Promise<DateiFreigabeZeile[]> {
        const take = Math.max(0, Math.min(1_000, Math.floor(Number(limit) || 0)));
        if (take === 0) return [];
        return (await this.prisma.dateiFreigabe.findMany({
            where: { driveOeffentlich: false },
            orderBy: { createdAt: 'asc' },
            take,
        })) as DateiFreigabeZeile[];
    }

    /** Eine Zeile entfernen (das Plugin entscheidet, wann; die Auslieferung selbst loescht nie). */
    async vergiss(publicId: string): Promise<void> {
        await this.prisma.dateiFreigabe.deleteMany({ where: { publicId } });
    }
}
