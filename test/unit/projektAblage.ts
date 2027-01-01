/**
 * Welche Ablage die Projekt-Tests nehmen: die Prisma-Tabellen oder (PROJEKT_ABLAGE=plugin) den Speicher des Plugins `projekt`.
 * Dieselben Tests laufen gegen beide. Manche legen Zeilen direkt an oder verbiegen sie; dafuer gibt `tabellen` dieselben
 * Handgriffe fuer den Plugin-Speicher: Projekt ganz lesen, Zeilen aendern, ganz zurueckschreiben.
 */
import type { PrismaClient } from '@prisma/client';
import type { IProjektStore, ProjektEreignisZeile, ProjektKnotenZeile, ProjektKopfZeile } from '../../config/projekte/IProjektStore';
import { PluginProjektStore, type ProjektAbzug } from '../../config/projekte/PluginProjektStore';
import { PrismaProjektStore } from '../../config/projekte/PrismaProjektStore';
import { JsonStorageService } from '../../services/JsonStorageService';
import { PluginSpeicher } from '../../services/plugins/PluginSpeicher';
import { SharedPrismaClients } from '../../store/SharedPrismaClients';

type Zeile = Record<string, unknown>;
type Wo = Zeile & { pid: string };

export const IM_PLUGIN = process.env.PROJEKT_ABLAGE === 'plugin';

/** Eigene Datenbankdatei je Ablage: beide Laeufe duerfen nebeneinander laufen. */
export function projektDatei(name: string): string {
    return `${name}${IM_PLUGIN ? '-plugin' : ''}.db`;
}

function speicherVon(prisma: PrismaClient): PluginSpeicher {
    return PluginSpeicher.global(new JsonStorageService(new SharedPrismaClients(prisma as never, () => true), ''), 'projekt');
}

export function projektAblage(prisma: PrismaClient, uhr?: () => number): IProjektStore {
    const tabellen = new PrismaProjektStore(prisma, uhr);
    return IM_PLUGIN ? new PluginProjektStore(speicherVon(prisma), tabellen, uhr) : tabellen;
}

const ohneBigint = (z: Zeile): Zeile => Object.fromEntries(Object.entries(z).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v]));

const KNOTEN_STANDARD = {
    ver: 1,
    geprueftVer: null,
    freigabeVer: null,
    freigabeVon: null,
    nimmtVon: null,
    nimmtSeit: null,
    stufe: null,
    braucht: null,
    fuer: null,
    variante: false,
};
const EREIGNIS_STANDARD = {
    statusVon: null,
    statusNach: null,
    knotenVer: 0,
    text: null,
    versionen: null,
    modell: null,
    wartetAuf: '',
};

class PluginTabellen {
    private readonly speicher: PluginSpeicher;
    private readonly store: PluginProjektStore;

    constructor(prisma: PrismaClient) {
        this.speicher = speicherVon(prisma);
        this.store = new PluginProjektStore(this.speicher, new PrismaProjektStore(prisma));
    }

    private async lies(pid: string): Promise<ProjektAbzug | null> {
        const kopf = await this.store.kopf(pid);
        if (!kopf) return null;
        const ereignisse: ProjektEreignisZeile[] = [];
        for (let vorNr = kopf.ereignisNr + 1; vorNr > 1;) {
            const seite = await this.store.ereignisse(pid, { grenze: 1000, mitText: true, vorNr });
            if (seite.length === 0) break;
            ereignisse.push(...seite);
            vorNr = seite[seite.length - 1].nr;
        }
        const nrs = Array.from({ length: kopf.knotenNr }, (_, i) => i + 1);
        return { kopf, knoten: await this.store.knoten(pid, nrs, true), ereignisse, zugaenge: await this.store.zugaenge(pid) };
    }

    private async aendere(pid: string, wie: (p: ProjektAbzug) => Partial<ProjektAbzug>): Promise<void> {
        const alt = await this.lies(pid);
        if (!alt) throw new Error(`Projekt ${pid} fehlt`);
        await this.speicher.delete(`p:${pid}:kopf`);
        await this.store.uebernehme({ ...alt, ...wie(alt) });
    }

    private static passt(z: object, { pid: _pid, ...wo }: Wo): boolean {
        return Object.entries(wo).every(([feld, soll]) => {
            const ist = (z as Zeile)[feld];
            return soll !== null && typeof soll === 'object' ? ist !== (soll as { not: unknown }).not : ist === soll;
        });
    }

    private static setze<T extends object>(zeilen: readonly T[], where: Wo, data: Zeile): T[] {
        return zeilen.map((z) => (PluginTabellen.passt(z, where) ? { ...z, ...ohneBigint(data) } : z));
    }

    readonly projektKopf = {
        update: ({ where, data }: { where: { pid: string }; data: Partial<ProjektKopfZeile> }) =>
            this.aendere(where.pid, (p) => ({ kopf: { ...p.kopf, ...data } })),
        count: async ({ where }: { where: Wo }) => Number((await this.store.kopf(where.pid)) !== null),
    };

    readonly projektKnoten = {
        createMany: async ({ data }: { data: (Zeile & { pid: string; nr: number })[] }) => {
            if (data.length === 0) return;
            await this.aendere(data[0].pid, (p) => ({
                kopf: { ...p.kopf, knotenNr: Math.max(p.kopf.knotenNr, ...data.map((d) => d.nr)) },
                knoten: [...p.knoten, ...data.map((d) => ({ ...KNOTEN_STANDARD, ...ohneBigint(d) }) as unknown as ProjektKnotenZeile)],
            }));
        },
        update: ({ where, data }: { where: { pid_nr: { pid: string; nr: number } }; data: Zeile }) =>
            this.projektKnoten.updateMany({ where: where.pid_nr, data }),
        updateMany: ({ where, data }: { where: Wo; data: Zeile }) =>
            this.aendere(where.pid, (p) => ({ knoten: PluginTabellen.setze(p.knoten, where, data) })),
        findMany: async ({ where }: { where: Wo }) =>
            ((await this.lies(where.pid))?.knoten ?? []).filter((k) => PluginTabellen.passt(k, where)),
        count: async ({ where }: { where: Wo }) => (await this.projektKnoten.findMany({ where })).length,
    };

    readonly projektEreignis = {
        createMany: async ({ data }: { data: (Zeile & { pid: string; nr: number })[] }) =>
            this.aendere(data[0].pid, (p) => ({
                kopf: { ...p.kopf, ereignisNr: Math.max(p.kopf.ereignisNr, ...data.map((d) => d.nr)) },
                ereignisse: [
                    ...p.ereignisse,
                    ...data.map((d) => ({ ...EREIGNIS_STANDARD, ...ohneBigint(d) }) as unknown as ProjektEreignisZeile),
                ],
            })),
        updateMany: ({ where, data }: { where: Wo; data: Zeile }) =>
            this.aendere(where.pid, (p) => ({ ereignisse: PluginTabellen.setze(p.ereignisse, where, data) })),
        count: async ({ where }: { where: Wo }) => (await this.lies(where.pid))?.ereignisse.length ?? 0,
    };

    readonly projektZugang = { count: async ({ where }: { where: Wo }) => (await this.store.zugaenge(where.pid)).length };

    /** Die Worker, wie sie gespeichert sind (mit Hash). */
    readonly projektWorker = {
        findMany: async ({ where }: { where: Wo }) => [
            ...(await this.speicher.viele(await this.speicher.liste(`p:${where.pid}:w:`))).values(),
        ],
    };
}

/** Die Tabellen der Projekte zum direkten Anfassen. */
export function projektTabellen(prisma: PrismaClient): PrismaClient {
    return IM_PLUGIN ? (new PluginTabellen(prisma) as unknown as PrismaClient) : prisma;
}
