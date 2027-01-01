// Die Projekte aus den Tabellen ProjektKopf, ProjektKnoten, ProjektEreignis und ProjektZugang — nur lesend. Seit dogs-projekt 0.5.0
// liegen Projekte im Speicher des Plugins `projekt`; das Plugin holt den alten Bestand einmal hier ab. Die Tabellen bleiben stehen.
// Faellt der Umzug weg, fallen diese Datei und ihre Zeile in der Config.
import type { PrismaClient } from '@prisma/client';
import type { PluginAltbestand } from '../services/plugins/PluginHost';

type Tabellen = Pick<PrismaClient, 'projektKopf' | 'projektKnoten' | 'projektEreignis' | 'projektZugang' | '$transaction'>;

export class ProjektAltbestand implements PluginAltbestand {
    constructor(private readonly prisma: Tabellen) {}

    async liste(): Promise<string[]> {
        return (await this.prisma.projektKopf.findMany({ select: { pid: true }, orderBy: { angelegtAm: 'asc' } })).map((z) => z.pid);
    }

    /** Alle Zeilen eines Projekts aus einer Transaktion; null = es gibt es nicht (mehr). */
    async lies(pid: string): Promise<unknown> {
        const [kopf, knoten, ereignisse, zugaenge] = await this.prisma.$transaction([
            this.prisma.projektKopf.findUnique({ where: { pid } }),
            this.prisma.projektKnoten.findMany({ where: { pid }, orderBy: { nr: 'asc' } }),
            this.prisma.projektEreignis.findMany({ where: { pid }, orderBy: { nr: 'asc' } }),
            this.prisma.projektZugang.findMany({ where: { pid } }),
        ]);
        if (!kopf) return null;
        const zeile = (z: object): Record<string, unknown> =>
            Object.fromEntries(Object.entries(z).map(([feld, wert]) => [feld, typeof wert === 'bigint' ? Number(wert) : wert]));
        return { kopf: zeile(kopf), knoten: knoten.map(zeile), ereignisse: ereignisse.map(zeile), zugaenge: zugaenge.map(zeile) };
    }
}
