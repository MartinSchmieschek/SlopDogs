// PrismaProjektStore — die Ablage des Projekt-Dogs auf dem Store-Client (Haupt-Schema, SQLite und Postgres). Nur
// Prisma-API, kein rohes SQL. Der Client kommt von aussen (Konstruktor) und wird nur als Typ importiert: das
// Postgres-Pruefskript reicht einen anders erzeugten Client hinein. Fehler werden ueber `code` erkannt, nie per instanceof.
//
// Gleichzeitigkeit: jede schreibende Transaktion beruehrt ZUERST den Projektkopf (updateMany auf geaendertAm). Postgres
// sperrt damit die Kopfzeile bis zum Ende der Transaktion — alle Aenderungen eines Projekts laufen nacheinander, die
// Nummern aus knotenNr/ereignisNr bleiben lueckenlos, und was danach gelesen wird, ist der Stand nach dem Vorgaenger.
// SQLite nimmt mit dem ersten Schreiben die Schreibsperre der Datei; weil vor dem Schreiben nichts gelesen wird, gibt es
// keinen Sperr-Aufstieg (Lesen → Schreiben), der ohne Wartezeit mit SQLITE_BUSY scheitern wuerde. Gezaehlt wird erst,
// wenn `plane` weiss, wie viele Knoten und Ereignisse entstehen — unter der Sperre, also ohne Luecke.
//
// Bindungen: die Regel "eine Bindung voll/lesen/eingang/gemini je Kennel ueber alle Projekte" spannt mehrere Projekte —
// die Kopfsperre traegt sie nicht, ein Unique-Index kann sie nicht ausdruecken. `binde` laeuft deshalb Serializable
// (Postgres bricht eine der beiden kollidierenden Transaktionen mit P2034 ab, wir versuchen es erneut; SQLite ist ohnehin
// serialisiert).
import type { Prisma, PrismaClient } from '@prisma/client';
import { randomBytes } from 'crypto';
import {
    EXKLUSIVE_ZUGANG_ARTEN,
    KNOTEN_RESERVE_PFLICHT,
    MAX_BINDUNGEN_JE_PROJEKT,
    MAX_KNOTEN_JE_PROJEKT,
    MAX_LAUSCHER_JE_PROJEKT,
    PROJEKT_FAEHIGKEITEN,
    PROJEKT_WORKER_ROLLEN,
    type IProjektStore,
    type ProjektAbbruch,
    type ProjektAenderung,
    type ProjektAendernErgebnis,
    type ProjektBindeErgebnis,
    type ProjektEreignisAbfrage,
    type ProjektEreignisNeu,
    type ProjektEreignisZeile,
    type ProjektKnotenFelder,
    type ProjektKnotenNeu,
    type ProjektKnotenSchlank,
    type ProjektKnotenZeile,
    type ProjektKopfNeu,
    type ProjektKopfZeile,
    type ProjektLauscherFaellig,
    type ProjektNrVerweis,
    type ProjektStueckZeile,
    type ProjektTxLeser,
    type ProjektWorkerNeu,
    type ProjektWorkerRolle,
    type ProjektWorkerZeile,
    type ProjektZugangArt,
    type ProjektZugangNeu,
    type ProjektZugangZeile,
} from './IProjektStore';

type Tx = Prisma.TransactionClient;
type KopfEreignis = Omit<ProjektEreignisNeu, 'knotenNr'>;

/** Wartezeit auf eine Verbindung und Laufzeit einer Transaktion — viele Aenderungen eines Projekts stehen an der Kopfsperre an. */
const TX_OPTIONEN = { maxWait: 15_000, timeout: 30_000 };
/** Versuche fuer Serializable-Transaktionen (`binde`), wenn Postgres eine wegen Kollision abbricht. */
const SERIALISIERT_VERSUCHE = 5;
/** SQLite erlaubt hoechstens 999 Parameter je Abfrage — Listen in Stuecken. */
const STUECK = 500;
/** Schutz gegen Zyklen im Baum (darf es nicht geben, die Ablage prueft es nicht). */
const MAX_TIEFE = 200;

/** Alle Knoten-Spalten ausser dem Langtext. */
const KNOTEN_OHNE_TEXT = {
    pid: true,
    nr: true,
    elternNr: true,
    art: true,
    titel: true,
    kurz: true,
    status: true,
    wartetAuf: true,
    ver: true,
    geprueftVer: true,
    freigabeVer: true,
    freigabeVon: true,
    nimmtVon: true,
    nimmtSeit: true,
    stufe: true,
    braucht: true,
    fuer: true,
    variante: true,
    vonArt: true,
    von: true,
    angelegtAm: true,
    geaendertAm: true,
} as const;

const EREIGNIS_OHNE_TEXT = {
    pid: true,
    nr: true,
    knotenNr: true,
    art: true,
    vonArt: true,
    von: true,
    am: true,
    statusVon: true,
    statusNach: true,
    knotenVer: true,
    kurz: true,
    versionen: true,
    modell: true,
    wartetAuf: true,
} as const;

/** Traegt ein Ergebnis aus der Transaktion heraus und rollt sie dabei zurueck (Prisma rollt nur bei einem Wurf zurueck). */
class Rueckroll<E> {
    constructor(readonly ergebnis: E) {}
}

type KopfRoh = {
    pid: string;
    titel: string;
    besitzerId: string;
    einstellung: string;
    knotenNr: number;
    ereignisNr: number;
    angelegtAm: bigint;
    geaendertAm: bigint;
};
type KnotenRoh = Omit<ProjektKnotenZeile, 'text' | 'nimmtSeit' | 'angelegtAm' | 'geaendertAm'> & {
    text?: string;
    nimmtSeit: bigint | null;
    angelegtAm: bigint;
    geaendertAm: bigint;
};
type WorkerRoh = Omit<ProjektWorkerZeile, 'rollen' | 'kann' | 'gesehenAm' | 'angelegtAm'> & {
    rollen: string;
    kann: string;
    schluesselHash: string;
    gesehenAm: bigint | null;
    angelegtAm: bigint;
};
type StueckRoh = Omit<ProjektStueckZeile, 'zweck' | 'seit' | 'bis'> & { zweck: string; seit: bigint; bis: bigint };
type EreignisRoh = Omit<ProjektEreignisZeile, 'am'> & { am: bigint };
type ZugangRoh = Omit<ProjektZugangZeile, 'art' | 'sperreBis' | 'angelegtAm' | 'letzterLaufAm'> & {
    art: string;
    sperreBis: bigint;
    angelegtAm: bigint;
    letzterLaufAm?: bigint | null;
};

export class PrismaProjektStore implements IProjektStore {
    readonly name = 'prisma';

    /** @param uhr ms seit Epoche — ersetzbar fuer Tests. */
    constructor(
        private readonly prisma: PrismaClient,
        private readonly uhr: () => number = () => Date.now(),
    ) {}

    // ------------------------------------------------------------------ Kopf

    async kopf(pid: string): Promise<ProjektKopfZeile | null> {
        const z = await this.prisma.projektKopf.findUnique({ where: { pid } });
        return z ? PrismaProjektStore.kopfZeile(z) : null;
    }

    async koepfeVonBesitzer(besitzerId: string): Promise<ProjektKopfZeile[]> {
        const zeilen = await this.prisma.projektKopf.findMany({ where: { besitzerId }, orderBy: { angelegtAm: 'asc' } });
        return zeilen.map(PrismaProjektStore.kopfZeile);
    }

    async koepfe(pids: readonly string[]): Promise<ProjektKopfZeile[]> {
        const ergebnis: ProjektKopfZeile[] = [];
        for (const stueck of PrismaProjektStore.stuecke([...new Set(pids)])) {
            const zeilen = await this.prisma.projektKopf.findMany({ where: { pid: { in: stueck } } });
            ergebnis.push(...zeilen.map(PrismaProjektStore.kopfZeile));
        }
        return ergebnis;
    }

    async anlegen(kopf: ProjektKopfNeu): Promise<'angelegt' | 'vorhanden'> {
        const jetzt = BigInt(this.uhr());
        try {
            await this.prisma.projektKopf.create({
                data: {
                    pid: kopf.pid,
                    titel: kopf.titel,
                    besitzerId: kopf.besitzerId,
                    einstellung: kopf.einstellung,
                    angelegtAm: jetzt,
                    geaendertAm: jetzt,
                },
            });
            return 'angelegt';
        } catch (e) {
            if (PrismaProjektStore.code(e) === 'P2002') return 'vorhanden';
            throw e;
        }
    }

    async aendereKopf(
        pid: string,
        felder: { readonly titel?: string; readonly einstellung?: string },
        ereignis: KopfEreignis,
    ): Promise<boolean> {
        const jetzt = this.uhr();
        return this.prisma.$transaction(async (tx) => {
            if (!(await PrismaProjektStore.sperreKopf(tx, pid, jetzt))) return false;
            const daten = {
                ...(felder.titel !== undefined ? { titel: felder.titel } : {}),
                ...(felder.einstellung !== undefined ? { einstellung: felder.einstellung } : {}),
            };
            if (Object.keys(daten).length > 0) await tx.projektKopf.update({ where: { pid }, data: daten });
            await PrismaProjektStore.kopfEreignis(tx, pid, ereignis, jetzt);
            return true;
        }, TX_OPTIONEN);
    }

    async zaehleVonBesitzer(besitzerId: string): Promise<number> {
        return this.prisma.projektKopf.count({ where: { besitzerId } });
    }

    // ------------------------------------------------------------------ Knoten und Ereignisse lesen

    async schlank(pid: string): Promise<ProjektKnotenSchlank[]> {
        return this.prisma.projektKnoten.findMany({
            where: { pid },
            select: { nr: true, elternNr: true, art: true, status: true, wartetAuf: true, titel: true, fuer: true, variante: true },
            orderBy: { nr: 'asc' },
        });
    }

    async knoten(pid: string, nrs: readonly number[], mitText: boolean): Promise<ProjektKnotenZeile[]> {
        return PrismaProjektStore.knotenIn(this.prisma, pid, nrs, mitText);
    }

    async wartet(pid: string, auf: string, grenze: number, vorGeaendertAm?: number, vorNr?: number): Promise<ProjektKnotenZeile[]> {
        const vor = vorGeaendertAm === undefined ? null : BigInt(vorGeaendertAm);
        const fortsetzung =
            vor === null
                ? {}
                : vorNr === undefined
                  ? { geaendertAm: { lt: vor } }
                  : { OR: [{ geaendertAm: { lt: vor } }, { geaendertAm: vor, nr: { lt: vorNr } }] };
        const zeilen = await this.prisma.projektKnoten.findMany({
            where: { pid, wartetAuf: auf, NOT: { art: 'aufgabe', status: 'rueckfrage' }, ...fortsetzung },
            select: KNOTEN_OHNE_TEXT,
            orderBy: [{ geaendertAm: 'desc' }, { nr: 'desc' }],
            take: PrismaProjektStore.grenze(grenze),
        });
        return zeilen.map(PrismaProjektStore.knotenZeile);
    }

    lesend(kopf: ProjektKopfZeile): ProjektTxLeser {
        return PrismaProjektStore.leser(this.prisma, kopf);
    }

    async ereignisse(pid: string, abfrage: ProjektEreignisAbfrage): Promise<ProjektEreignisZeile[]> {
        const take = PrismaProjektStore.grenze(abfrage.grenze);
        const lies = async (knotenNrs?: readonly number[]) =>
            this.prisma.projektEreignis.findMany({
                where: {
                    pid,
                    ...(knotenNrs ? { knotenNr: { in: [...knotenNrs] } } : {}),
                    ...(abfrage.vorNr !== undefined ? { nr: { lt: abfrage.vorNr } } : {}),
                    ...(abfrage.art !== undefined ? { art: abfrage.art } : {}),
                },
                select: abfrage.mitText ? { ...EREIGNIS_OHNE_TEXT, text: true } : EREIGNIS_OHNE_TEXT,
                orderBy: { nr: 'desc' },
                take,
            });
        if (!abfrage.knotenNrs) return (await lies()).map(PrismaProjektStore.ereignisZeile);
        // Ein grosser Zweig sprengt die Parametergrenze: je Stueck die neuesten `take`, dann zusammen absteigend kappen —
        // die neuesten `take` des Ganzen sind unter den neuesten `take` ihres Stuecks.
        const zeilen: EreignisRoh[] = [];
        for (const stueck of PrismaProjektStore.stuecke([...new Set(abfrage.knotenNrs)])) zeilen.push(...(await lies(stueck)));
        return zeilen
            .sort((a, b) => b.nr - a.nr)
            .slice(0, take)
            .map(PrismaProjektStore.ereignisZeile);
    }

    async ereignisseAb(pid: string, abNr: number, grenze: number): Promise<ProjektEreignisZeile[]> {
        const zeilen = await this.prisma.projektEreignis.findMany({
            where: { pid, nr: { gt: abNr } },
            select: EREIGNIS_OHNE_TEXT,
            orderBy: { nr: 'asc' },
            take: PrismaProjektStore.grenze(grenze),
        });
        return zeilen.map(PrismaProjektStore.ereignisZeile);
    }

    // ------------------------------------------------------------------ Schreiben in einer Transaktion

    async aendere<T>(
        pid: string,
        plane: (leser: ProjektTxLeser) => Promise<ProjektAenderung<T> | ProjektAbbruch>,
    ): Promise<ProjektAendernErgebnis<T>> {
        const jetzt = this.uhr();
        try {
            return await this.prisma.$transaction(async (tx) => {
                // Zuerst die Kopfzeile sperren (s. Kopfkommentar), dann lesen.
                if (!(await PrismaProjektStore.sperreKopf(tx, pid, jetzt)))
                    throw new Rueckroll({ ok: false, fehler: 'nicht_gefunden' } as const);
                const kopf = PrismaProjektStore.kopfZeile(await tx.projektKopf.findUniqueOrThrow({ where: { pid } }));
                const plan = await plane(PrismaProjektStore.leser(tx, kopf));
                if ('abbruch' in plan) {
                    throw new Rueckroll({
                        ok: false,
                        fehler: plan.fehler,
                        abbruch: true,
                        grund: plan.grund,
                        aktuell: plan.aktuell,
                    } as const);
                }

                for (const u of plan.knoten ?? []) {
                    const r = await tx.projektKnoten.updateMany({
                        where: { pid, nr: u.nr, status: u.erwartet.status, ver: u.erwartet.ver },
                        data: PrismaProjektStore.knotenDaten(u.setze, jetzt),
                    });
                    if (r.count !== 1) {
                        const [aktuell] = await PrismaProjektStore.knotenIn(tx, pid, [u.nr], false);
                        throw new Rueckroll({ ok: false, fehler: 'konflikt', konflikt: true, nr: u.nr, aktuell: aktuell ?? null } as const);
                    }
                }

                const neu = plan.neu ?? [];
                // Gezaehlt unter der Kopfsperre und nach den Updates dieser Aenderung: Verworfenes zaehlt nicht, die
                // Pflicht-Ops (plan.reserve) duerfen bis in die Reserve.
                if (neu.length > 0) {
                    const grenze = MAX_KNOTEN_JE_PROJEKT + (plan.reserve === true ? KNOTEN_RESERVE_PFLICHT : 0);
                    const lebende = await tx.projektKnoten.count({ where: { pid, status: { not: 'verworfen' } } });
                    if (lebende + neu.length > grenze) {
                        throw new Rueckroll({ ok: false, fehler: 'ungueltig', abbruch: true, grund: 'zu_viele_knoten' } as const);
                    }
                }
                if (plan.stuecke?.loese?.length) {
                    await tx.projektWorkerStueck.deleteMany({
                        where: { pid, OR: plan.stuecke.loese.map(({ wid, nr }) => ({ wid, nr })) },
                    });
                }
                if (plan.stuecke?.setze) {
                    const s = { ...plan.stuecke.setze, seit: BigInt(plan.stuecke.setze.seit), bis: BigInt(plan.stuecke.setze.bis) };
                    await tx.projektWorkerStueck.upsert({ where: { wid_nr: { wid: s.wid, nr: s.nr } }, create: s, update: s });
                }

                const knotenNrs = neu.map((_, i) => kopf.knotenNr + 1 + i);
                const nr = (v: ProjektNrVerweis): number => PrismaProjektStore.aufloesen(v, knotenNrs);
                if (neu.length > 0) {
                    await tx.projektKnoten.createMany({
                        data: neu.map((k, i) => PrismaProjektStore.neuerKnoten(pid, knotenNrs[i], k, nr, jetzt)),
                    });
                }

                const ereignisse = plan.ereignisse ?? [];
                const ereignisNrs = ereignisse.map((_, i) => kopf.ereignisNr + 1 + i);
                if (ereignisse.length > 0) {
                    await tx.projektEreignis.createMany({
                        data: ereignisse.map((e, i) => PrismaProjektStore.neuesEreignis(pid, ereignisNrs[i], nr(e.knotenNr), e, jetzt)),
                    });
                }

                if (neu.length > 0 || ereignisse.length > 0) {
                    await tx.projektKopf.update({
                        where: { pid },
                        data: { knotenNr: { increment: neu.length }, ereignisNr: { increment: ereignisse.length } },
                    });
                }
                return { ok: true, wert: plan.wert, knotenNrs, ereignisNrs } as const;
            }, TX_OPTIONEN);
        } catch (e) {
            if (e instanceof Rueckroll) return e.ergebnis as ProjektAendernErgebnis<T>;
            throw e;
        }
    }

    // ------------------------------------------------------------------ Bindungen

    async zugaenge(pid: string): Promise<ProjektZugangZeile[]> {
        const zeilen = await this.prisma.projektZugang.findMany({ where: { pid }, orderBy: { angelegtAm: 'asc' } });
        return zeilen.map(PrismaProjektStore.zugangZeile);
    }

    async zugaengeVonKennel(kennelId: string): Promise<ProjektZugangZeile[]> {
        const zeilen = await this.prisma.projektZugang.findMany({ where: { kennelId }, orderBy: { angelegtAm: 'asc' } });
        return zeilen.map(PrismaProjektStore.zugangZeile);
    }

    async zugang(pid: string, kennelId: string): Promise<ProjektZugangZeile | null> {
        const z = await this.prisma.projektZugang.findUnique({ where: { pid_kennelId: { pid, kennelId } } });
        return z ? PrismaProjektStore.zugangZeile(z) : null;
    }

    async binde(zeile: ProjektZugangNeu, ereignis?: KopfEreignis): Promise<ProjektBindeErgebnis> {
        return this.serialisiert(async () => {
            const jetzt = this.uhr();
            try {
                return await this.prisma.$transaction(
                    async (tx) => {
                        if (!(await PrismaProjektStore.sperreKopf(tx, zeile.pid, jetzt)))
                            throw new Rueckroll<ProjektBindeErgebnis>('nicht_gefunden');
                        const vorhanden = await tx.projektZugang.count({ where: { pid: zeile.pid, kennelId: zeile.kennelId } });
                        if (vorhanden > 0) throw new Rueckroll<ProjektBindeErgebnis>('vorhanden');
                        const lauscher = zeile.art === 'lauscher';
                        if (!lauscher) {
                            const vergeben = await tx.projektZugang.count({
                                where: { kennelId: zeile.kennelId, art: { in: [...EXKLUSIVE_ZUGANG_ARTEN] } },
                            });
                            if (vergeben > 0) throw new Rueckroll<ProjektBindeErgebnis>('vergeben');
                        }
                        const imProjekt = await tx.projektZugang.count({
                            where: { pid: zeile.pid, art: lauscher ? 'lauscher' : { not: 'lauscher' } },
                        });
                        if (imProjekt >= (lauscher ? MAX_LAUSCHER_JE_PROJEKT : MAX_BINDUNGEN_JE_PROJEKT)) {
                            throw new Rueckroll<ProjektBindeErgebnis>('zu_viele');
                        }
                        await tx.projektZugang.create({
                            data: {
                                pid: zeile.pid,
                                kennelId: zeile.kennelId,
                                art: zeile.art,
                                geburt: zeile.geburt,
                                gebundenVon: zeile.gebundenVon,
                                gebundenAls: zeile.gebundenAls,
                                arten: zeile.arten ?? null,
                                angelegtAm: BigInt(jetzt),
                            },
                        });
                        if (ereignis) await PrismaProjektStore.kopfEreignis(tx, zeile.pid, ereignis, jetzt);
                        return 'angelegt' as const;
                    },
                    { ...TX_OPTIONEN, isolationLevel: 'Serializable' },
                );
            } catch (e) {
                if (e instanceof Rueckroll) return e.ergebnis as ProjektBindeErgebnis;
                throw e;
            }
        });
    }

    async bindeNeu(
        pid: string,
        kennelId: string,
        neu: { readonly geburt: string; readonly gebundenVon: string; readonly gebundenAls: string },
        ereignis?: KopfEreignis,
    ): Promise<boolean> {
        return this.zugangSchreiben(pid, ereignis, (tx) =>
            tx.projektZugang.updateMany({
                where: { pid, kennelId },
                data: { geburt: neu.geburt, gebundenVon: neu.gebundenVon, gebundenAls: neu.gebundenAls },
            }),
        );
    }

    async loese(pid: string, kennelId: string, ereignis?: KopfEreignis): Promise<boolean> {
        return this.zugangSchreiben(pid, ereignis, (tx) => tx.projektZugang.deleteMany({ where: { pid, kennelId } }));
    }

    async loeseWenn(
        pid: string,
        kennelId: string,
        erwartet: { readonly art: ProjektZugangArt; readonly geburt: string; readonly gebundenVon: string },
        ereignis?: KopfEreignis,
    ): Promise<boolean> {
        // Die Bedingung steht im Loeschen selbst: eine inzwischen neu gebundene Zeile (andere Geburt oder anderer Binder)
        // trifft es nicht, dann Rollback ohne Ereignis.
        return this.zugangSchreiben(pid, ereignis, (tx) =>
            tx.projektZugang.deleteMany({
                where: { pid, kennelId, art: erwartet.art, geburt: erwartet.geburt, gebundenVon: erwartet.gebundenVon },
            }),
        );
    }

    // ------------------------------------------------------------------ Lauscher-Merker

    async lauscherFaellig(): Promise<ProjektLauscherFaellig[]> {
        // Ohne Relation und ohne rohes SQL: Lauscher lesen, ihre Koepfe dazu, in JS vergleichen. Lauscher sind wenige
        // (hoechstens 5 je Projekt).
        const lauscher = (await this.prisma.projektZugang.findMany({ where: { art: 'lauscher' } })).map(PrismaProjektStore.zugangZeile);
        const stand = new Map<string, number>();
        for (const stueck of PrismaProjektStore.stuecke([...new Set(lauscher.map((z) => z.pid))])) {
            const koepfe = await this.prisma.projektKopf.findMany({
                where: { pid: { in: stueck } },
                select: { pid: true, ereignisNr: true },
            });
            for (const k of koepfe) stand.set(k.pid, k.ereignisNr);
        }
        return lauscher
            .filter((z) => stand.has(z.pid) && z.gemeldetBis < stand.get(z.pid)!)
            .map((z) => ({ ...z, ereignisNr: stand.get(z.pid)! }));
    }

    async beanspruche(pid: string, kennelId: string, bisNr: number, jetzt: number, sperreMs: number): Promise<boolean> {
        // Bedingtes Update wie DateiGrenzen: greift nur fuer genau einen Aufrufer, solange die Sperre abgelaufen ist.
        const r = await this.prisma.projektZugang.updateMany({
            where: { pid, kennelId, art: 'lauscher', gemeldetBis: { lt: bisNr }, sperreBis: { lt: BigInt(jetzt) } },
            data: { sperreBis: BigInt(jetzt + sperreMs) },
        });
        return r.count === 1;
    }

    async gemeldet(pid: string, kennelId: string, bisNr: number, sperreBis: number, laufAm?: number): Promise<void> {
        await this.prisma.projektZugang.updateMany({
            where: { pid, kennelId, art: 'lauscher', gemeldetBis: { lte: bisNr } },
            data: {
                gemeldetBis: bisNr,
                sperreBis: BigInt(sperreBis),
                fehlerFolge: 0,
                ...(laufAm !== undefined ? { letzterLaufAm: BigInt(laufAm) } : {}),
            },
        });
    }

    async fehlgeschlagen(pid: string, kennelId: string, sperreBis: number, ueberspringenBis?: number, laufAm?: number): Promise<void> {
        const lauf = laufAm !== undefined ? { letzterLaufAm: BigInt(laufAm) } : {};
        await this.prisma.projektZugang.updateMany({
            where: { pid, kennelId, art: 'lauscher' },
            data:
                ueberspringenBis === undefined
                    ? { sperreBis: BigInt(sperreBis), fehlerFolge: { increment: 1 }, ...lauf }
                    : { sperreBis: BigInt(sperreBis), fehlerFolge: 0, gemeldetBis: ueberspringenBis, ...lauf },
        });
    }

    // ------------------------------------------------------------------ Loeschen

    async loesche(pid: string): Promise<boolean> {
        return this.prisma.$transaction(async (tx) => {
            // Kopf zuerst: laufende Aenderungen dieses Projekts sind dann durch, spaetere finden ihn nicht mehr.
            const kopf = await tx.projektKopf.deleteMany({ where: { pid } });
            await tx.projektKnoten.deleteMany({ where: { pid } });
            await tx.projektEreignis.deleteMany({ where: { pid } });
            await tx.projektZugang.deleteMany({ where: { pid } });
            await tx.projektWorkerStueck.deleteMany({ where: { pid } });
            await tx.projektWorker.deleteMany({ where: { pid } });
            return kopf.count > 0;
        }, TX_OPTIONEN);
    }

    // ------------------------------------------------------------------ Geburtsstempel

    async neueGeburt(lineageId: string): Promise<string> {
        const stempel = randomBytes(8).toString('hex');
        const am = BigInt(this.uhr());
        const upsert = () =>
            this.prisma.kennelGeburt.upsert({ where: { lineageId }, create: { lineageId, stempel, am }, update: { stempel, am } });
        try {
            await upsert();
        } catch (e) {
            // Zwei gleichzeitige erste Anlagen: der zweite Insert scheitert am Schluessel — dann ist es ein Update.
            if (PrismaProjektStore.code(e) !== 'P2002') throw e;
            await upsert();
        }
        return stempel;
    }

    async geburtVon(lineageId: string): Promise<string | null> {
        const z = await this.prisma.kennelGeburt.findUnique({ where: { lineageId } });
        return z?.stempel ?? null;
    }

    async geburtenVon(lineageIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
        const ids = [...new Set(lineageIds)];
        const stempel = new Map<string, string>();
        // In Stuecken: SQLite kennt eine Obergrenze fuer Parameter je Abfrage.
        for (let i = 0; i < ids.length; i += 500) {
            const zeilen = await this.prisma.kennelGeburt.findMany({ where: { lineageId: { in: ids.slice(i, i + 500) } } });
            for (const z of zeilen) stempel.set(z.lineageId, z.stempel);
        }
        return stempel;
    }

    async geburtSichern(lineageId: string): Promise<string> {
        const vorhanden = await this.geburtVon(lineageId);
        if (vorhanden !== null) return vorhanden;
        try {
            await this.prisma.kennelGeburt.create({ data: { lineageId, stempel: randomBytes(8).toString('hex'), am: BigInt(this.uhr()) } });
        } catch (e) {
            // Ein anderer hat ihn eben angelegt — dessen Stempel gilt.
            if (PrismaProjektStore.code(e) !== 'P2002') throw e;
        }
        const stempel = await this.geburtVon(lineageId);
        if (stempel === null) throw new Error(`KennelGeburt ${lineageId} fehlt nach dem Anlegen`);
        return stempel;
    }

    // ------------------------------------------------------------------ Worker

    async workerVon(pid: string): Promise<ProjektWorkerZeile[]> {
        const zeilen = await this.prisma.projektWorker.findMany({ where: { pid }, orderBy: [{ angelegtAm: 'asc' }, { wid: 'asc' }] });
        return zeilen.map(PrismaProjektStore.workerZeile);
    }

    async workerZuSchluessel(schluesselHash: string): Promise<ProjektWorkerZeile | null> {
        const w = await this.prisma.projektWorker.findUnique({ where: { schluesselHash } });
        return w ? PrismaProjektStore.workerZeile(w) : null;
    }

    async stueckeVon(pid: string): Promise<ProjektStueckZeile[]> {
        return (await this.prisma.projektWorkerStueck.findMany({ where: { pid } })).map(PrismaProjektStore.stueckZeile);
    }

    async workerAnlegen(
        neu: ProjektWorkerNeu,
        hoechstens: number,
        ereignis: KopfEreignis,
    ): Promise<'angelegt' | 'zu_viele' | 'nicht_gefunden'> {
        const jetzt = this.uhr();
        return this.prisma.$transaction(async (tx) => {
            if (!(await PrismaProjektStore.sperreKopf(tx, neu.pid, jetzt))) return 'nicht_gefunden';
            if ((await tx.projektWorker.count({ where: { pid: neu.pid } })) >= hoechstens) return 'zu_viele';
            await tx.projektWorker.create({
                data: { ...neu, rollen: JSON.stringify(neu.rollen), kann: neu.kann.join(','), angelegtAm: BigInt(jetzt) },
            });
            await PrismaProjektStore.kopfEreignis(tx, neu.pid, ereignis, jetzt);
            return 'angelegt';
        }, TX_OPTIONEN);
    }

    async workerAendern(
        pid: string,
        wid: string,
        felder: Parameters<IProjektStore['workerAendern']>[2],
        ereignis: KopfEreignis,
    ): Promise<boolean> {
        return this.zugangSchreiben(pid, ereignis, (tx) =>
            tx.projektWorker.updateMany({
                where: { pid, wid },
                data: {
                    ...(felder.name !== undefined ? { name: felder.name } : {}),
                    ...(felder.rollen !== undefined ? { rollen: JSON.stringify(felder.rollen) } : {}),
                    ...(felder.einweisung !== undefined ? { einweisung: felder.einweisung } : {}),
                    ...(felder.modell !== undefined ? { modell: felder.modell } : {}),
                    ...(felder.stufe !== undefined ? { stufe: felder.stufe } : {}),
                    ...(felder.kann !== undefined ? { kann: felder.kann.join(',') } : {}),
                    ...(felder.gleichzeitig !== undefined ? { gleichzeitig: felder.gleichzeitig } : {}),
                    ...(felder.schluesselHash !== undefined ? { schluesselHash: felder.schluesselHash } : {}),
                },
            }),
        );
    }

    async workerEntfernen(pid: string, wid: string, ereignis: KopfEreignis): Promise<boolean> {
        return this.zugangSchreiben(pid, ereignis, (tx) => tx.projektWorker.deleteMany({ where: { pid, wid } }));
    }

    async workerGesehen(wid: string, jetzt: number): Promise<void> {
        await this.prisma.projektWorker.updateMany({ where: { wid }, data: { gesehenAm: BigInt(jetzt) } });
    }

    // ------------------------------------------------------------------ intern

    /** Bindung aendern oder loesen: Kopf sperren, schreiben, mit Ereignis; trifft das Schreiben nichts → Rollback, false. */
    private async zugangSchreiben(
        pid: string,
        ereignis: KopfEreignis | undefined,
        schreibe: (tx: Tx) => Promise<{ count: number }>,
    ): Promise<boolean> {
        const jetzt = this.uhr();
        try {
            return await this.prisma.$transaction(async (tx) => {
                if (!(await PrismaProjektStore.sperreKopf(tx, pid, jetzt))) throw new Rueckroll(false);
                if ((await schreibe(tx)).count === 0) throw new Rueckroll(false);
                if (ereignis) await PrismaProjektStore.kopfEreignis(tx, pid, ereignis, jetzt);
                return true;
            }, TX_OPTIONEN);
        } catch (e) {
            if (e instanceof Rueckroll) return e.ergebnis as boolean;
            throw e;
        }
    }

    /** Serializable-Transaktion wiederholen, wenn Postgres sie wegen Kollision abbricht. */
    private async serialisiert<T>(lauf: () => Promise<T>): Promise<T> {
        for (let versuch = 1; ; versuch++) {
            try {
                return await lauf();
            } catch (e) {
                if (versuch >= SERIALISIERT_VERSUCHE || !PrismaProjektStore.kollision(e)) throw e;
            }
        }
    }

    /** Beruehrt den Kopf (sperrt die Zeile in Postgres). false = es gibt ihn nicht. */
    private static async sperreKopf(tx: Tx, pid: string, jetzt: number): Promise<boolean> {
        const r = await tx.projektKopf.updateMany({ where: { pid }, data: { geaendertAm: BigInt(jetzt) } });
        return r.count === 1;
    }

    /** Ein Ereignis am Projekt selbst (knotenNr 0); die Nummer kommt aus dem hochgezaehlten Kopf. */
    private static async kopfEreignis(tx: Tx, pid: string, e: KopfEreignis, jetzt: number): Promise<number> {
        const kopf = await tx.projektKopf.update({ where: { pid }, data: { ereignisNr: { increment: 1 } }, select: { ereignisNr: true } });
        await tx.projektEreignis.create({ data: PrismaProjektStore.neuesEreignis(pid, kopf.ereignisNr, 0, e, jetzt) });
        return kopf.ereignisNr;
    }

    private static leser(tx: Tx, kopf: ProjektKopfZeile): ProjektTxLeser {
        const pid = kopf.pid;
        const ohneText = async (where: Prisma.ProjektKnotenWhereInput) =>
            (await tx.projektKnoten.findMany({ where: { ...where, pid }, select: KNOTEN_OHNE_TEXT, orderBy: { nr: 'asc' } })).map(
                PrismaProjektStore.knotenZeile,
            );
        return {
            kopf,
            knoten: (nrs, mitText = false) => PrismaProjektStore.knotenIn(tx, pid, nrs, mitText),
            kinder: (elternNr) => ohneText({ elternNr }),
            offeneKindFragen: (elternNr) => ohneText({ elternNr, art: 'frage', status: 'offen' }),
            offeneEingaenge: () => tx.projektKnoten.count({ where: { pid, elternNr: null, art: 'eingang', status: 'neu' } }),
            vorfahren: async (nr) => {
                const kette: ProjektKnotenZeile[] = [];
                let [aktuell] = await PrismaProjektStore.knotenIn(tx, pid, [nr], false);
                while (aktuell?.elternNr != null && kette.length < MAX_TIEFE) {
                    [aktuell] = await PrismaProjektStore.knotenIn(tx, pid, [aktuell.elternNr], false);
                    if (aktuell) kette.push(aktuell);
                }
                return kette;
            },
            aufgabenIn: async (status) =>
                (
                    await tx.projektKnoten.findMany({
                        where: { pid, art: 'aufgabe', status: { in: [...status] } },
                        select: KNOTEN_OHNE_TEXT,
                        orderBy: [{ geaendertAm: 'asc' }, { nr: 'asc' }],
                    })
                ).map(PrismaProjektStore.knotenZeile),
            forschungsfragen: async () =>
                (
                    await tx.projektKnoten.findMany({
                        where: { pid, art: 'frage', status: 'offen', wartetAuf: 'worker' },
                        select: KNOTEN_OHNE_TEXT,
                        orderBy: [{ geaendertAm: 'asc' }, { nr: 'asc' }],
                    })
                ).map(PrismaProjektStore.knotenZeile),
            alleWorker: async () => (await tx.projektWorker.findMany({ where: { pid } })).map(PrismaProjektStore.workerZeile),
            ereignisseJe: async (knotenNrs, arten) => {
                const je = new Map<number, ProjektEreignisZeile[]>();
                for (const nrs of PrismaProjektStore.stuecke([...new Set(knotenNrs)])) {
                    const zeilen = await tx.projektEreignis.findMany({
                        where: { pid, knotenNr: { in: nrs }, art: { in: [...arten] } },
                        select: EREIGNIS_OHNE_TEXT,
                        orderBy: { nr: 'desc' },
                    });
                    for (const z of zeilen) {
                        const liste = je.get(z.knotenNr) ?? [];
                        liste.push(PrismaProjektStore.ereignisZeile(z));
                        je.set(z.knotenNr, liste);
                    }
                }
                return je;
            },
            stuecke: async () => (await tx.projektWorkerStueck.findMany({ where: { pid } })).map(PrismaProjektStore.stueckZeile),
            worker: async (wid, schluesselHash) => {
                const w = await tx.projektWorker.findFirst({ where: { pid, wid, ...(schluesselHash ? { schluesselHash } : {}) } });
                return w ? PrismaProjektStore.workerZeile(w) : null;
            },
            ereignisse: async (knotenNrs, grenze) =>
                (
                    await tx.projektEreignis.findMany({
                        where: { pid, knotenNr: { in: [...knotenNrs] } },
                        select: EREIGNIS_OHNE_TEXT,
                        orderBy: { nr: 'desc' },
                        take: PrismaProjektStore.grenze(grenze),
                    })
                ).map(PrismaProjektStore.ereignisZeile),
        };
    }

    private static async knotenIn(
        db: Tx | PrismaClient,
        pid: string,
        nrs: readonly number[],
        mitText: boolean,
    ): Promise<ProjektKnotenZeile[]> {
        const ergebnis: ProjektKnotenZeile[] = [];
        for (const stueck of PrismaProjektStore.stuecke([...new Set(nrs)])) {
            const zeilen = await db.projektKnoten.findMany({
                where: { pid, nr: { in: stueck } },
                select: mitText ? { ...KNOTEN_OHNE_TEXT, text: true } : KNOTEN_OHNE_TEXT,
                orderBy: { nr: 'asc' },
            });
            ergebnis.push(...zeilen.map(PrismaProjektStore.knotenZeile));
        }
        return ergebnis;
    }

    private static aufloesen(v: ProjektNrVerweis, neueNrs: readonly number[]): number {
        if (typeof v === 'number') return v;
        const nr = neueNrs[v.neu];
        if (nr === undefined) throw new Error(`Verweis auf neuen Knoten ${v.neu} ausserhalb der Aenderung (${neueNrs.length} neue)`);
        return nr;
    }

    private static knotenDaten(f: ProjektKnotenFelder, jetzt: number): Prisma.ProjektKnotenUpdateManyMutationInput {
        const daten: Prisma.ProjektKnotenUpdateManyMutationInput = { geaendertAm: BigInt(f.geaendertAm ?? jetzt) };
        if (f.elternNr !== undefined) daten.elternNr = f.elternNr;
        if (f.titel !== undefined) daten.titel = f.titel;
        if (f.kurz !== undefined) daten.kurz = f.kurz;
        if (f.text !== undefined) daten.text = f.text;
        if (f.status !== undefined) daten.status = f.status;
        if (f.wartetAuf !== undefined) daten.wartetAuf = f.wartetAuf;
        if (f.ver !== undefined) daten.ver = f.ver;
        if (f.geprueftVer !== undefined) daten.geprueftVer = f.geprueftVer;
        if (f.freigabeVer !== undefined) daten.freigabeVer = f.freigabeVer;
        if (f.freigabeVon !== undefined) daten.freigabeVon = f.freigabeVon;
        if (f.nimmtVon !== undefined) daten.nimmtVon = f.nimmtVon;
        if (f.stufe !== undefined) daten.stufe = f.stufe;
        if (f.braucht !== undefined) daten.braucht = f.braucht;
        if (f.fuer !== undefined) daten.fuer = f.fuer;
        if (f.nimmtSeit !== undefined) daten.nimmtSeit = f.nimmtSeit === null ? null : BigInt(f.nimmtSeit);
        return daten;
    }

    private static neuerKnoten(
        pid: string,
        nr: number,
        k: ProjektKnotenNeu,
        aufloesen: (v: ProjektNrVerweis) => number,
        jetzt: number,
    ): Prisma.ProjektKnotenCreateManyInput {
        return {
            pid,
            nr,
            elternNr: k.elternNr === null ? null : aufloesen(k.elternNr),
            art: k.art,
            titel: k.titel,
            kurz: k.kurz,
            text: k.text,
            status: k.status,
            wartetAuf: k.wartetAuf,
            geprueftVer: k.geprueftVer ?? null,
            freigabeVer: k.freigabeVer ?? null,
            freigabeVon: k.freigabeVon ?? null,
            nimmtVon: k.nimmtVon ?? null,
            nimmtSeit: k.nimmtSeit == null ? null : BigInt(k.nimmtSeit),
            stufe: k.stufe ?? null,
            braucht: k.braucht ?? null,
            fuer: k.fuer ?? null,
            variante: k.variante ?? false,
            vonArt: k.vonArt,
            von: k.von,
            angelegtAm: BigInt(k.angelegtAm ?? jetzt),
            geaendertAm: BigInt(k.geaendertAm ?? jetzt),
        };
    }

    private static neuesEreignis(
        pid: string,
        nr: number,
        knotenNr: number,
        e: KopfEreignis,
        jetzt: number,
    ): Prisma.ProjektEreignisCreateManyInput {
        return {
            pid,
            nr,
            knotenNr,
            art: e.art,
            vonArt: e.vonArt,
            von: e.von,
            am: BigInt(e.am ?? jetzt),
            statusVon: e.statusVon ?? null,
            statusNach: e.statusNach ?? null,
            knotenVer: e.knotenVer ?? 0,
            kurz: e.kurz,
            text: e.text ?? null,
            versionen: e.versionen ?? null,
            modell: e.modell ?? null,
            wartetAuf: e.wartetAuf ?? '',
        };
    }

    private static kopfZeile(z: KopfRoh): ProjektKopfZeile {
        return { ...z, angelegtAm: Number(z.angelegtAm), geaendertAm: Number(z.geaendertAm) };
    }

    private static knotenZeile(z: KnotenRoh): ProjektKnotenZeile {
        return {
            ...z,
            nimmtSeit: z.nimmtSeit === null ? null : Number(z.nimmtSeit),
            angelegtAm: Number(z.angelegtAm),
            geaendertAm: Number(z.geaendertAm),
        };
    }

    private static ereignisZeile(z: EreignisRoh): ProjektEreignisZeile {
        return { ...z, am: Number(z.am) };
    }

    private static zugangZeile(z: ZugangRoh): ProjektZugangZeile {
        return {
            ...z,
            art: z.art as ProjektZugangArt,
            sperreBis: Number(z.sperreBis),
            letzterLaufAm: z.letzterLaufAm === null || z.letzterLaufAm === undefined ? null : Number(z.letzterLaufAm),
            angelegtAm: Number(z.angelegtAm),
        };
    }

    private static workerZeile(z: WorkerRoh): ProjektWorkerZeile {
        return {
            wid: z.wid,
            pid: z.pid,
            name: z.name,
            rollen: PrismaProjektStore.rollen(z.rollen),
            einweisung: z.einweisung,
            modell: z.modell,
            stufe: z.stufe,
            kann: PROJEKT_FAEHIGKEITEN.filter((f) => z.kann.split(',').includes(f)),
            gleichzeitig: z.gleichzeitig,
            angelegtVon: z.angelegtVon,
            gesehenAm: z.gesehenAm === null ? null : Number(z.gesehenAm),
            angelegtAm: Number(z.angelegtAm),
        };
    }

    /** Kaputtes JSON oder Unbekanntes gibt keine Rolle. */
    private static rollen(json: string): ProjektWorkerRolle[] {
        try {
            const roh: unknown = JSON.parse(json);
            return PROJEKT_WORKER_ROLLEN.filter((r) => Array.isArray(roh) && roh.includes(r));
        } catch {
            return [];
        }
    }

    private static stueckZeile(z: StueckRoh): ProjektStueckZeile {
        return { ...z, zweck: z.zweck as ProjektWorkerRolle, seit: Number(z.seit), bis: Number(z.bis) };
    }

    private static grenze(n: number): number {
        return Math.max(1, Math.min(Math.floor(n), 1000));
    }

    private static stuecke<T>(liste: readonly T[]): T[][] {
        const stuecke: T[][] = [];
        for (let i = 0; i < liste.length; i += STUECK) stuecke.push(liste.slice(i, i + STUECK));
        return stuecke;
    }

    private static code(e: unknown): string | undefined {
        return typeof e === 'object' && e !== null && 'code' in e ? String((e as { code: unknown }).code) : undefined;
    }

    /** Postgres hat eine Serializable-Transaktion wegen Kollision oder Deadlock abgebrochen — erneut versuchen. */
    private static kollision(e: unknown): boolean {
        if (PrismaProjektStore.code(e) === 'P2034') return true;
        const text = e instanceof Error ? e.message : String(e);
        return /could not serialize|40001|deadlock detected|40P01/i.test(text);
    }
}
