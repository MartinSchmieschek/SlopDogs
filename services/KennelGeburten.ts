// Der Geburtsstempel einer Kennel-Lineage (Tabelle KennelGeburt): neu bei jeder Neuanlage derselben ID. Wer sich einen Kennel
// merkt (eine Bindung), merkt sich den Stempel mit und erkennt so, dass unter der ID inzwischen ein anderer Kennel lebt.
import type { PrismaClient } from '@prisma/client';
import { randomBytes } from 'crypto';

/** SQLite kennt eine Obergrenze fuer Parameter je Abfrage. */
const STUECK = 500;

export class KennelGeburten {
    constructor(private readonly prisma: Pick<PrismaClient, 'kennelGeburt'>) {}

    private static neuerStempel(): { stempel: string; am: bigint } {
        return { stempel: randomBytes(8).toString('hex'), am: BigInt(Date.now()) };
    }

    async neu(lineageId: string): Promise<string> {
        const daten = KennelGeburten.neuerStempel();
        const upsert = () =>
            this.prisma.kennelGeburt.upsert({ where: { lineageId }, create: { lineageId, ...daten }, update: daten });
        try {
            await upsert();
        } catch (e) {
            // Zwei gleichzeitige erste Anlagen: der zweite Insert scheitert am Schluessel — dann ist es ein Update.
            if (!KennelGeburten.istDoppelt(e)) throw e;
            await upsert();
        }
        return daten.stempel;
    }

    async von(lineageId: string): Promise<string | null> {
        return (await this.prisma.kennelGeburt.findUnique({ where: { lineageId } }))?.stempel ?? null;
    }

    async vonAllen(lineageIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
        const ids = [...new Set(lineageIds)];
        const stempel = new Map<string, string>();
        for (let i = 0; i < ids.length; i += STUECK) {
            const zeilen = await this.prisma.kennelGeburt.findMany({ where: { lineageId: { in: ids.slice(i, i + STUECK) } } });
            for (const z of zeilen) stempel.set(z.lineageId, z.stempel);
        }
        return stempel;
    }

    /** Der Stempel; fuer Kennels aus der Zeit davor wird er jetzt angelegt. */
    async sichern(lineageId: string): Promise<string> {
        const vorhanden = await this.von(lineageId);
        if (vorhanden !== null) return vorhanden;
        try {
            await this.prisma.kennelGeburt.create({ data: { lineageId, ...KennelGeburten.neuerStempel() } });
        } catch (e) {
            // Ein anderer hat ihn eben angelegt — dessen Stempel gilt.
            if (!KennelGeburten.istDoppelt(e)) throw e;
        }
        const stempel = await this.von(lineageId);
        if (stempel === null) throw new Error(`KennelGeburt ${lineageId} fehlt nach dem Anlegen`);
        return stempel;
    }

    private static istDoppelt(e: unknown): boolean {
        return (e as { code?: unknown } | null)?.code === 'P2002';
    }
}
