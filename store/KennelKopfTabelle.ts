// KennelKopfTabelle — Pflege und Abfrage der Tabelle KennelKopf (Kennel-Liste per Datenbank, PLAN Teil 1).
//
// Pflege: PrismaStore ruft `aktualisiere` in DERSELBEN Transaktion wie das Schreiben einer KennelConfig-Zeile
// (save, delete, setFrozen). Gelesen wird je Lineage nur Kopf-Metadaten (id, lineageId, parentId, Zeiten) und die
// schmalen Spalten der Kopfversion — nie task, nodes, edges, defaults oder Konfig (OOM 2026-10-08).
//
// Gleichzeitigkeit (Postgres): wer einen Kopf neu setzt, sperrt zuerst die KennelKopf-Zeilen seiner Lineages
// (SELECT … FOR UPDATE, sortiert). Zwei Speicherungen derselben Lineage laufen so nacheinander, und die zweite sieht
// die Version der ersten. Die Zahlen (Flush, Bewertung) aendern andere Spalten derselben Zeile per UPDATE — ein Neusetzen
// des Kopfes ueberschreibt sie nie (UPDATE der Kopf-Spalten statt Loeschen und Neuanlegen). SQLite serialisiert
// Schreiber ohnehin; dort entfaellt die Sperre.
//
// Abfrage: Rechte, Suche, Filter, Sortierung, LIMIT/OFFSET und COUNT in SQL (queryKennelHeads). Die Sortierung nach
// Namen und der Gleichstand nach id vergleichen Bytes (Postgres COLLATE "C", SQLite BINARY) — dieselbe Ordnung auf
// beiden Datenbanken.
import { Prisma, type PrismaClient } from '@prisma/client';
import { RANKED_CALL_SOURCES } from './IKennelStatsStore';
import { KennelAusgabe, type KennelAusgabeArt } from '../services/KennelAusgabe';
import type { KennelKopf } from '@prisma/client';
import type {
    KennelListenZeile,
    KennelKopfAbfrage,
    KennelKopfAbgleichBericht,
    KennelKopfName,
    KennelKopfSeite,
    KennelKopfTreffer,
} from './IKennelKopfStore';
import {
    KennelKopfRegel,
    type KennelKopfDaten,
    type KennelKopfQuelle,
    type KennelKopfZugangZeile,
    type KennelVersionKopfdaten,
} from './KennelKopfRegel';

type Db = PrismaClient | Prisma.TransactionClient;

/** Was eine Kopf-Abfrage je Zeile liefert; SQLite gibt Booleans als 0/1. */
interface TrefferZeile {
    lineageId: string;
    versionId: string;
    kennelForm: boolean | number;
    ausgabe?: string | null;
}

/** Eine Zeile der Kopf-Metadaten aller Versionen. */
interface VersionKopfZeile {
    id: string;
    lineageId: string | null;
    parentId: string | null;
    createdAt: Date | string | null;
    updatedAt: Date | string | null;
    kennelish: number | bigint | boolean;
}

/** Zahlen aus GROUP BY — Postgres liefert je nach Ausdruck BigInt oder Zahl. */
type Anzahl = number | bigint | null;

/** Eine Kopfversion mit Crew fuer Referenzindex und Coverage. */
export interface KennelKopfCrewZeile {
    id: string;
    lineageId: string | null;
    ownerId: string | null;
    createdAt: Date | null;
    dogIds: string | null;
    serializedDogConfig: string | null;
}

/** Was der Kopf einer Lineage nach dem Bestand sein soll — null, wenn die Lineage keine Version mehr hat. */
interface KopfSoll {
    daten: KennelKopfDaten;
    zugang: KennelKopfZugangZeile[];
}

interface Zahlen {
    callsTotal: number;
    callsRanked: number;
    leadFailed: number;
    ratingCount: number;
    ratingSum: number;
}

const KEINE_ZAHLEN: Zahlen = { callsTotal: 0, callsRanked: 0, leadFailed: 0, ratingCount: 0, ratingSum: 0 };

/** Ein Aufruf-Delta, schon je Lineage zusammengefasst (Flush). */
export interface KennelKopfAufrufDelta {
    lineageId: string;
    total: number;
    ranked: number;
    leadFailed: number;
}

/** Was ein Neusetzen getan hat — fuer den Abgleich-Bericht. */
interface Aenderung {
    neu: number;
    geaendert: number;
    entfernt: number;
}

const KOPF_SPALTEN = {
    id: true,
    lineageId: true,
    name: true,
    emoji: true,
    description: true,
    visibility: true,
    ownerId: true,
    editors: true,
    viewers: true,
    runners: true,
    frozen: true,
    projekt: true,
    createdAt: true,
    updatedAt: true,
} as const;

/** Die Spalten einer Listenzeile: alles, was Liste, Kacheln, MCP und UI lesen — ohne task/nodes/edges/defaultBody/Konfig. */
const LISTEN_SPALTEN = {
    ...KOPF_SPALTEN,
    type: true,
    parentId: true,
    displayName: true,
    dogIds: true,
    defaultQuery: true,
    resultCacheTtlSec: true,
    resultCacheInfinite: true,
    // B1: die Besitz-Bestaetigung reist mit — sonst traegt ein Listeneintrag null, wo der Kopf den Besitzer traegt.
    besitzBestaetigtVon: true,
} as const;

export class KennelKopfTabelle {
    /** Dieselbe Weiche wie PrismaStore.formatTypeRow: eine Zeile mit Kennel-Spalten hat Kennel-Form. */
    static readonly KENNELISH = Prisma.raw(`("name" IS NOT NULL OR "description" IS NOT NULL OR "dogIds" IS NOT NULL OR "emoji" IS NOT NULL
    OR "task" IS NOT NULL OR "nodes" IS NOT NULL OR "edges" IS NOT NULL)`);

    /** IN-Listen in Bloecken (SQLite deckelt gebundene Parameter); die Kopf-Abfrage bindet jeden Schluessel zweimal. */
    private static readonly IN_BATCH = 250;
    private static readonly TX_OPTIONS = { maxWait: 15_000, timeout: 60_000 };

    constructor(
        private readonly prisma: PrismaClient,
        private readonly isPostgres: boolean,
    ) {}

    // --- Pflege beim Schreiben ------------------------------------------------------------------------------------

    /** Eine Transaktion fuer das Schreiben einer Kennel-Zeile samt Kopf. */
    schreibe<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
        return this.prisma.$transaction(work, KennelKopfTabelle.TX_OPTIONS);
    }

    /** Postgres: die KennelKopf-Zeilen dieser Lineages sperren, sortiert (gleiche Reihenfolge fuer alle Schreiber). */
    async sperre(tx: Db, keys: Iterable<string>): Promise<void> {
        if (!this.isPostgres) return;
        // Bytefolge wie COLLATE "C" — dieselbe Reihenfolge wie die Zeilensperren unten und wie der Flush.
        const sorted = [...new Set(keys)].sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
        // 1. Beratungssperre je Schluessel: sperrt auch Lineages, die noch keine Kopfzeile haben (neue Lineage, Altbestand
        //    der alten Instanz) — sonst legten zwei Schreiber denselben Kopf an und der zweite scheiterte am Schluessel.
        for (const key of sorted) {
            await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${key}))::text AS "ok"`);
        }
        // 2. Zeilensperre der bestehenden Koepfe: wartet einen laufenden Flush ab. Erst danach liest das naechste Statement
        //    einen frischen Stand (READ COMMITTED) — ein Neurechnen der Zahlen verliert so kein Delta.
        for (const batch of KennelKopfTabelle.chunks(sorted, KennelKopfTabelle.IN_BATCH * 2)) {
            await tx.$queryRaw(Prisma.sql`
      SELECT "lineageId" FROM "KennelKopf" WHERE "lineageId" IN (${Prisma.join(batch)}) ORDER BY "lineageId" COLLATE "C" FOR UPDATE
    `);
        }
    }

    /**
     * Setzt die Koepfe dieser Lineages nach dem Bestand neu: anlegen (mit den Zahlen aus KennelCallDaily/KennelRating),
     * aendern (nur die Kopf-Spalten, die Zahlen bleiben) oder entfernen (keine Version mehr). Zugang wird ersetzt.
     */
    async aktualisiere(tx: Db, keys: Iterable<string>): Promise<Aenderung> {
        const unique = [...new Set(keys)];
        const result: Aenderung = { neu: 0, geaendert: 0, entfernt: 0 };
        if (unique.length === 0) return result;
        const { soll, offen } = await this.kopfSoll(tx, unique);
        const vorhanden = new Set<string>();
        for (const batch of KennelKopfTabelle.chunks(unique, KennelKopfTabelle.IN_BATCH * 2)) {
            const rows = await tx.kennelKopf.findMany({ where: { lineageId: { in: batch } }, select: { lineageId: true } });
            for (const r of rows) vorhanden.add(r.lineageId);
        }

        // Ohne Version weg; `offen` (Kopfzeile verschwand zwischen den Abfragen) bleibt, wie er ist.
        const weg = unique.filter((k) => !soll.has(k) && !offen.has(k));
        for (const batch of KennelKopfTabelle.chunks(weg, KennelKopfTabelle.IN_BATCH * 2)) {
            const deleted = await tx.kennelKopf.deleteMany({ where: { lineageId: { in: batch } } });
            await tx.kennelKopfZugang.deleteMany({ where: { lineageId: { in: batch } } });
            result.entfernt += deleted.count;
        }

        const neu = [...soll.keys()].filter((k) => !vorhanden.has(k));
        const zahlen = neu.length > 0 ? await this.zahlenVon(tx, neu) : new Map<string, Zahlen>();
        for (const [key, { daten }] of soll) {
            if (!vorhanden.has(key)) continue;
            // Nur Kopf-Spalten (daten traegt keine Zahlen) — Flush und Bewertung bleiben unberuehrt.
            await tx.kennelKopf.update({ where: { lineageId: key }, data: daten });
            result.geaendert += 1;
        }
        if (neu.length > 0) {
            await tx.kennelKopf.createMany({ data: neu.map((key) => ({ ...soll.get(key)!.daten, ...(zahlen.get(key) ?? KEINE_ZAHLEN) })) });
            result.neu += neu.length;
        }

        const mitKopf = [...soll.keys()];
        for (const batch of KennelKopfTabelle.chunks(mitKopf, KennelKopfTabelle.IN_BATCH * 2)) {
            await tx.kennelKopfZugang.deleteMany({ where: { lineageId: { in: batch } } });
        }
        const zugang = mitKopf.flatMap((key) => soll.get(key)!.zugang);
        if (zugang.length > 0) await tx.kennelKopfZugang.createMany({ data: zugang });
        return result;
    }

    /**
     * Die Statements des Flushs (KennelCallCounter): je Lineage ein UPDATE der Zahlen, sortiert — sie reisen in der
     * Transaktion der KennelCallDaily-Zeilen mit. Eine Lineage ohne Kopf zaehlt nichts (der Abgleich holt es nach).
     */
    aufrufStatements(deltas: KennelKopfAufrufDelta[]) {
        return [...deltas]
            .sort((a, b) => Buffer.compare(Buffer.from(a.lineageId, 'utf8'), Buffer.from(b.lineageId, 'utf8')))
            .map((d) =>
                this.prisma.$executeRaw(Prisma.sql`
      UPDATE "KennelKopf" SET
        "callsTotal"  = "callsTotal"  + ${d.total},
        "callsRanked" = "callsRanked" + ${d.ranked},
        "leadFailed"  = "leadFailed"  + ${d.leadFailed}
      WHERE "lineageId" = ${d.lineageId}
    `),
            );
    }

    /** Fasst die Deltas eines Flushs je Lineage zusammen (gesamt, rankende Quellen, gescheiterte Leads). */
    static aufrufDeltas(deltas: Array<{ lineageId: string; source: string; count: number; leadFailed: number }>): KennelKopfAufrufDelta[] {
        const ranked = new Set<string>(RANKED_CALL_SOURCES);
        const byLineage = new Map<string, KennelKopfAufrufDelta>();
        for (const d of deltas) {
            const sum = byLineage.get(d.lineageId) ?? { lineageId: d.lineageId, total: 0, ranked: 0, leadFailed: 0 };
            sum.total += d.count;
            if (ranked.has(d.source)) sum.ranked += d.count;
            sum.leadFailed += d.leadFailed;
            byLineage.set(d.lineageId, sum);
        }
        return [...byLineage.values()];
    }

    /** Die Sterne einer Lineage neu aus KennelRating — nach jedem Schreiben einer Bewertung, in deren Transaktion. */
    async sterneNeu(tx: Db, lineageId: string): Promise<void> {
        await tx.$executeRaw(Prisma.sql`
      UPDATE "KennelKopf" SET
        "ratingCount" = (SELECT CAST(COUNT(*) AS INTEGER) FROM "KennelRating" r WHERE r."lineageId" = ${lineageId}),
        "ratingSum"   = (SELECT CAST(COALESCE(SUM(r."stars"), 0) AS INTEGER) FROM "KennelRating" r WHERE r."lineageId" = ${lineageId})
      WHERE "lineageId" = ${lineageId}
    `);
    }

    /** Alle Zahlen dieser Lineages neu aus den Quelltabellen (Abgleich, Statistik geloescht). */
    async zahlenNeu(tx: Db, keys: string[]): Promise<void> {
        const ranked = Prisma.join([...RANKED_CALL_SOURCES]);
        for (const batch of KennelKopfTabelle.chunks(keys, KennelKopfTabelle.IN_BATCH * 2)) {
            await tx.$executeRaw(Prisma.sql`
      UPDATE "KennelKopf" SET
        "callsTotal"  = COALESCE((SELECT CAST(SUM(c."count") AS INTEGER) FROM "KennelCallDaily" c WHERE c."lineageId" = "KennelKopf"."lineageId"), 0),
        "callsRanked" = COALESCE((SELECT CAST(SUM(c."count") AS INTEGER) FROM "KennelCallDaily" c WHERE c."lineageId" = "KennelKopf"."lineageId" AND c."source" IN (${ranked})), 0),
        "leadFailed"  = COALESCE((SELECT CAST(SUM(c."leadFailed") AS INTEGER) FROM "KennelCallDaily" c WHERE c."lineageId" = "KennelKopf"."lineageId"), 0),
        "ratingCount" = (SELECT CAST(COUNT(*) AS INTEGER) FROM "KennelRating" r WHERE r."lineageId" = "KennelKopf"."lineageId"),
        "ratingSum"   = COALESCE((SELECT CAST(SUM(r."stars") AS INTEGER) FROM "KennelRating" r WHERE r."lineageId" = "KennelKopf"."lineageId"), 0)
      WHERE "lineageId" IN (${Prisma.join(batch)})
    `);
        }
    }

    // --- Lesen ---------------------------------------------------------------------------------------------------

    async query(abfrage: KennelKopfAbfrage): Promise<KennelKopfSeite> {
        if (abfrage.nichts) return { rows: [], total: abfrage.mitTotal ? 0 : null };
        const fenster = this.brauchtFenster(abfrage);
        const from = Prisma.sql`FROM "KennelKopf" k ${fenster ? this.fensterJoin(abfrage.sinceDay) : Prisma.empty}`;
        const where = this.bedingung(abfrage);
        const page = abfrage.limit === null ? Prisma.empty : Prisma.sql`LIMIT ${abfrage.limit} OFFSET ${abfrage.offset}`;
        const rows = await this.prisma.$queryRaw<TrefferZeile[]>(Prisma.sql`
      SELECT k."lineageId", k."versionId", k."kennelForm", k."ausgabe" ${from} WHERE ${where} ORDER BY ${this.ordnung(abfrage)} ${page}
    `);
        let total: number | null = null;
        if (abfrage.mitTotal) {
            const zaehlFenster = abfrage.usage === 'failing' || abfrage.usage === 'dormant';
            const counted = await this.prisma.$queryRaw<Array<{ n: Anzahl }>>(Prisma.sql`
      SELECT CAST(COUNT(*) AS INTEGER) AS "n" FROM "KennelKopf" k ${zaehlFenster ? this.fensterJoin(abfrage.sinceDay) : Prisma.empty} WHERE ${where}
    `);
            total = Number(counted[0]?.n ?? 0);
        }
        return { rows: rows.map(KennelKopfTabelle.treffer), total };
    }

    async landing(art: 'calls30d' | 'rating', sinceDay: string, ratingMean: number, limit: number): Promise<KennelKopfTreffer[]> {
        const anonym = Prisma.sql`k."effectiveVisibility" IN ('public', 'run-only')`;
        if (art === 'calls30d') {
            const r30 = Prisma.sql`COALESCE(w."ranked30d", 0)`;
            const select = (extra: Prisma.Sql, tail: Prisma.Sql) =>
                this.prisma.$queryRaw<Array<TrefferZeile & { r30: Anzahl; ranked: Anzahl }>>(Prisma.sql`
      SELECT k."lineageId", k."versionId", k."kennelForm", ${r30} AS "r30", k."callsRanked" AS "ranked"
      FROM "KennelKopf" k ${this.fensterJoin(sinceDay)}
      WHERE ${anonym} AND ${r30} > 0 ${extra} ${tail}
    `);
            const top = await select(
                Prisma.empty,
                Prisma.sql`ORDER BY ${r30} DESC, k."callsRanked" DESC, ${this.bytes(Prisma.sql`k."versionId"`)} LIMIT ${limit}`,
            );
            if (top.length < limit) return top.map(KennelKopfTabelle.treffer);
            const last = top[top.length - 1];
            const ties = await select(
                Prisma.sql`AND ${r30} = ${Number(last.r30)} AND k."callsRanked" = ${Number(last.ranked)}`,
                Prisma.empty,
            );
            return KennelKopfTabelle.vereint(top, ties).map(KennelKopfTabelle.treffer);
        }
        const score = this.score(ratingMean);
        const select = (extra: Prisma.Sql, tail: Prisma.Sql) =>
            this.prisma.$queryRaw<Array<TrefferZeile & { score: number; n: Anzahl }>>(Prisma.sql`
      SELECT k."lineageId", k."versionId", k."kennelForm", ${score} AS "score", k."ratingCount" AS "n"
      FROM "KennelKopf" k WHERE ${anonym} AND k."ratingCount" > 0 ${extra} ${tail}
    `);
        const top = await select(
            Prisma.empty,
            Prisma.sql`ORDER BY ${score} DESC, k."ratingCount" DESC, ${this.bytes(Prisma.sql`k."versionId"`)} LIMIT ${limit}`,
        );
        if (top.length < limit) return top.map(KennelKopfTabelle.treffer);
        const last = top[top.length - 1];
        // Gleichstand auf dem Score: derselbe Ausdruck mit demselben Mittelwert — gleiche Doubles, Gleichheit haelt.
        const ties = await select(
            Prisma.sql`AND ${score} = ${this.dbl(Prisma.sql`${Number(last.score)}`)} AND k."ratingCount" = ${Number(last.n)}`,
            Prisma.empty,
        );
        return KennelKopfTabelle.vereint(top, ties).map(KennelKopfTabelle.treffer);
    }

    async heads(lineageIds?: string[]): Promise<KennelKopfTreffer[]> {
        const select = { lineageId: true, versionId: true, kennelForm: true, ausgabe: true } as const;
        if (!lineageIds) return (await this.prisma.kennelKopf.findMany({ select })).map(KennelKopfTabelle.treffer);
        const out: KennelKopfTreffer[] = [];
        for (const batch of KennelKopfTabelle.chunks([...new Set(lineageIds)], KennelKopfTabelle.IN_BATCH * 2)) {
            out.push(
                ...(await this.prisma.kennelKopf.findMany({ where: { lineageId: { in: batch } }, select })).map(KennelKopfTabelle.treffer),
            );
        }
        return out;
    }

    /**
     * Die Art der Lead-Ausgabe, nur wenn sie abweicht (NULL zaehlt als abweichend). Keine Kopf-Spalte: aktualisiere und der
     * Abgleich schreiben sie nie — ein Neusetzen des Kopfes (neue Version, Korrektur) behaelt sie wie die Zahlen.
     */
    async setzeAusgabe(lineageId: string, ausgabe: KennelAusgabeArt, seit: Date): Promise<boolean> {
        const { count } = await this.prisma.kennelKopf.updateMany({
            where: { lineageId, OR: [{ ausgabe: null }, { ausgabe: { not: ausgabe } }] },
            data: { ausgabe, ausgabeSeit: seit },
        });
        return count > 0;
    }

    async names(): Promise<KennelKopfName[]> {
        return this.prisma.kennelKopf.findMany({ select: { lineageId: true, versionId: true, name: true } });
    }

    async listRows(versionIds: string[]): Promise<KennelListenZeile[]> {
        const out: KennelListenZeile[] = [];
        for (const batch of KennelKopfTabelle.chunks([...new Set(versionIds)], KennelKopfTabelle.IN_BATCH * 2)) {
            out.push(...(await this.prisma.dog.findMany({ where: { id: { in: batch } }, select: LISTEN_SPALTEN })));
        }
        return out;
    }

    /** Die Kopfversionen mit Crew, fuer Referenzindex und Coverage — ueber den Kopf, nicht ueber eine eigene Regel. */
    async crewRows(): Promise<KennelKopfCrewZeile[]> {
        return this.prisma.$queryRaw<KennelKopfCrewZeile[]>(Prisma.sql`
      SELECT d."id", d."lineageId", d."ownerId", d."createdAt", d."dogIds", d."serializedDogConfig"
      FROM "KennelKopf" k JOIN "Dog" d ON d."id" = k."versionId"
    `);
    }

    // --- Abgleich ------------------------------------------------------------------------------------------------

    /**
     * Abgleich mit dem Bestand, in Stapeln: je Stapel die Soll-Koepfe aus den Kopf-Metadaten, Vergleich mit KennelKopf,
     * abweichende Lineages unter Sperre neu setzen (frisch gelesen), danach die Zahlen. Leer = Backfill.
     */
    async abgleich(options: { batchSize?: number; log?: (line: string) => void } = {}): Promise<KennelKopfAbgleichBericht> {
        const startedAt = Date.now();
        const batchSize = Math.max(1, options.batchSize ?? 200);
        const bericht: KennelKopfAbgleichBericht = {
            lineages: 0,
            kopfNeu: 0,
            kopfKorrigiert: 0,
            kopfEntfernt: 0,
            zahlenKorrigiert: 0,
            stapelGescheitert: 0,
            durationMs: 0,
        };
        const ausDog = await this.prisma.$queryRaw<Array<{ k: string }>>(Prisma.sql`
      SELECT DISTINCT COALESCE(NULLIF("lineageId", ''), "id") AS "k" FROM "Dog" WHERE "type" = ${KennelKopfRegel.KENNEL_TYPE}
    `);
        const ausKopf = await this.prisma.kennelKopf.findMany({ select: { lineageId: true } });
        const keys = [...new Set([...ausDog.map((r) => String(r.k)), ...ausKopf.map((r) => r.lineageId)])].sort();
        bericht.lineages = ausDog.length;

        for (const batch of KennelKopfTabelle.chunks(keys, batchSize)) {
            // Ein Stapel scheitert (Sperre, Verbindung): einmal wiederholen, sonst weiter — die uebrigen Stapel zaehlen.
            try {
                await this.stapel(batch, bericht);
            } catch (first) {
                try {
                    await this.stapel(batch, bericht);
                } catch (err) {
                    bericht.stapelGescheitert += 1;
                    options.log?.(
                        `[KennelKopf] Abgleich: Stapel ab ${batch[0]} gescheitert (${String((err as Error)?.message ?? err ?? first).slice(0, 200)})`,
                    );
                }
            }
        }
        bericht.durationMs = Date.now() - startedAt;
        options.log?.(
            `[KennelKopf] Abgleich: ${bericht.lineages} Lineages, ${bericht.kopfNeu} neu, ${bericht.kopfKorrigiert} korrigiert, ` +
                `${bericht.kopfEntfernt} entfernt, Zahlen ${bericht.zahlenKorrigiert} korrigiert, ` +
                `${bericht.stapelGescheitert} Stapel gescheitert, ${bericht.durationMs} ms`,
        );
        if (bericht.stapelGescheitert > 0 && bericht.stapelGescheitert === Math.ceil(keys.length / batchSize)) {
            throw new Error('[KennelKopf] Abgleich: jeder Stapel gescheitert');
        }
        return bericht;
    }

    /** Ein Stapel des Abgleichs: Soll gegen Ist, abweichende Koepfe und Zahlen unter Sperre neu. */
    private async stapel(batch: string[], bericht: KennelKopfAbgleichBericht): Promise<void> {
        {
            const { soll, offen } = await this.kopfSoll(this.prisma, batch);
            const ist = new Map(
                (await this.prisma.kennelKopf.findMany({ where: { lineageId: { in: batch } } })).map((r) => [r.lineageId, r]),
            );
            const zugangIst = new Map<string, string[]>();
            for (const z of await this.prisma.kennelKopfZugang.findMany({ where: { lineageId: { in: batch } } })) {
                const list = zugangIst.get(z.lineageId) ?? [];
                list.push(`${z.rolle}\u0000${z.userId}`);
                zugangIst.set(z.lineageId, list);
            }
            const abweichend = batch
                .filter((key) => !offen.has(key))
                .filter((key) => KennelKopfTabelle.weichtAb(soll.get(key) ?? null, ist.get(key) ?? null, zugangIst.get(key) ?? []));
            if (abweichend.length > 0) {
                const aenderung = await this.schreibe(async (tx) => {
                    await this.sperre(tx, abweichend);
                    return this.aktualisiere(tx, abweichend);
                });
                bericht.kopfNeu += aenderung.neu;
                bericht.kopfKorrigiert += aenderung.geaendert;
                bericht.kopfEntfernt += aenderung.entfernt;
            }

            // Zahlen: nur Koepfe, die vorher schon standen (neue bekamen ihre Zahlen beim Anlegen).
            const bestehend = batch.filter((key) => ist.has(key) && soll.has(key));
            if (bestehend.length > 0) {
                const zahlen = await this.zahlenVon(this.prisma, bestehend);
                const falsch = bestehend.filter((key) => {
                    const z = zahlen.get(key) ?? KEINE_ZAHLEN;
                    const r = ist.get(key)!;
                    return (
                        r.callsTotal !== z.callsTotal ||
                        r.callsRanked !== z.callsRanked ||
                        r.leadFailed !== z.leadFailed ||
                        r.ratingCount !== z.ratingCount ||
                        r.ratingSum !== z.ratingSum
                    );
                });
                if (falsch.length > 0) {
                    await this.schreibe(async (tx) => {
                        await this.sperre(tx, falsch);
                        await this.zahlenNeu(tx, falsch);
                    });
                    bericht.zahlenKorrigiert += falsch.length;
                }
            }
        }
    }

    // --- intern --------------------------------------------------------------------------------------------------

    /** Soll-Koepfe dieser Lineages aus dem Bestand: Kopf-Metadaten aller Versionen, dann die Kopfzeile schmal. */
    private async kopfSoll(db: Db, keys: string[]): Promise<{ soll: Map<string, KopfSoll>; offen: Set<string> }> {
        const headers: Array<KennelVersionKopfdaten & { kennelish: boolean }> = [];
        for (const batch of KennelKopfTabelle.chunks(keys, KennelKopfTabelle.IN_BATCH)) {
            const rows = await db.$queryRaw<VersionKopfZeile[]>(Prisma.sql`
      SELECT "id", "lineageId", "parentId", "createdAt", "updatedAt",
        CASE WHEN ${KennelKopfTabelle.KENNELISH} THEN 1 ELSE 0 END AS "kennelish"
      FROM "Dog" WHERE "type" = ${KennelKopfRegel.KENNEL_TYPE} AND ("lineageId" IN (${Prisma.join(batch)}) OR "id" IN (${Prisma.join(batch)}))
    `);
            for (const r of rows) {
                // Wie findVersionHeaders: parentId/updatedAt nur, wo formatTypeRow sie zeigt (Kennel-Form).
                const kennelish = Number(r.kennelish) === 1;
                headers.push({
                    id: r.id,
                    lineageId: r.lineageId ?? null,
                    parentId: kennelish ? (r.parentId ?? null) : undefined,
                    createdAt: r.createdAt ?? null,
                    updatedAt: kennelish ? (r.updatedAt ?? null) : undefined,
                    kennelish,
                });
            }
        }
        const groups = KennelKopfRegel.groupByKey(headers, keys);
        const winners = new Map<string, { versions: typeof headers; head: (typeof headers)[number] }>();
        for (const [key, versions] of groups) winners.set(key, { versions, head: KennelKopfRegel.pick(versions) });

        const quellen = new Map<string, KennelKopfQuelle>();
        for (const batch of KennelKopfTabelle.chunks(
            [...winners.values()].map((w) => w.head.id),
            KennelKopfTabelle.IN_BATCH * 2,
        )) {
            for (const row of await db.dog.findMany({ where: { id: { in: batch } }, select: KOPF_SPALTEN })) {
                quellen.set(row.id, { ...row, frozen: Boolean(row.frozen) });
            }
        }
        const soll = new Map<string, KopfSoll>();
        const offen = new Set<string>();
        for (const [key, { versions, head }] of winners) {
            const quelle = quellen.get(head.id);
            if (!quelle) {
                // Zwischen beiden Abfragen geloescht (nur ein Schreiber ohne Sperre, z. B. die alte Instanz): nicht
                // entscheiden — der naechste Schreiber oder Abgleich setzt den Kopf.
                offen.add(key);
                continue;
            }
            soll.set(key, {
                daten: KennelKopfRegel.datenOf(key, versions, quelle, head.kennelish),
                zugang: KennelKopfRegel.zugangOf(key, quelle),
            });
        }
        return { soll, offen };
    }

    /** Die Zahlen dieser Lineages aus KennelCallDaily und KennelRating. */
    private async zahlenVon(db: Db, keys: string[]): Promise<Map<string, Zahlen>> {
        const ranked = Prisma.join([...RANKED_CALL_SOURCES]);
        const out = new Map<string, Zahlen>();
        const of = (key: string) => {
            let z = out.get(key);
            if (!z) out.set(key, (z = { ...KEINE_ZAHLEN }));
            return z;
        };
        for (const batch of KennelKopfTabelle.chunks(keys, KennelKopfTabelle.IN_BATCH * 2)) {
            const calls = await db.$queryRaw<Array<{ lineageId: string; total: Anzahl; ranked: Anzahl; leadFailed: Anzahl }>>(Prisma.sql`
      SELECT "lineageId",
             CAST(SUM("count") AS INTEGER) AS "total",
             CAST(SUM(CASE WHEN "source" IN (${ranked}) THEN "count" ELSE 0 END) AS INTEGER) AS "ranked",
             CAST(SUM("leadFailed") AS INTEGER) AS "leadFailed"
      FROM "KennelCallDaily" WHERE "lineageId" IN (${Prisma.join(batch)}) GROUP BY "lineageId"
    `);
            for (const r of calls) {
                const z = of(String(r.lineageId));
                z.callsTotal = Number(r.total ?? 0);
                z.callsRanked = Number(r.ranked ?? 0);
                z.leadFailed = Number(r.leadFailed ?? 0);
            }
            const ratings = await db.$queryRaw<Array<{ lineageId: string; n: Anzahl; s: Anzahl }>>(Prisma.sql`
      SELECT "lineageId", CAST(COUNT(*) AS INTEGER) AS "n", CAST(SUM("stars") AS INTEGER) AS "s"
      FROM "KennelRating" WHERE "lineageId" IN (${Prisma.join(batch)}) GROUP BY "lineageId"
    `);
            for (const r of ratings) {
                const z = of(String(r.lineageId));
                z.ratingCount = Number(r.n ?? 0);
                z.ratingSum = Number(r.s ?? 0);
            }
        }
        return out;
    }

    /** Stimmt der gespeicherte Kopf nicht mit dem Soll ueberein (oder fehlt einer von beiden)? */
    private static weichtAb(soll: KopfSoll | null, ist: KennelKopf | null, zugangIst: string[]): boolean {
        if (!soll || !ist) return soll !== ist;
        const d = soll.daten;
        const time = (v: unknown) => (v ? new Date(v as string).getTime() : null);
        const gleich =
            ist.versionId === d.versionId &&
            Boolean(ist.kennelForm) === d.kennelForm &&
            ist.versionCount === d.versionCount &&
            Number(ist.stampMs) === d.stampMs &&
            ist.name === d.name &&
            ist.emoji === d.emoji &&
            ist.description === d.description &&
            ist.visibility === d.visibility &&
            ist.effectiveVisibility === d.effectiveVisibility &&
            ist.ownerId === d.ownerId &&
            ist.editors === d.editors &&
            ist.viewers === d.viewers &&
            ist.runners === d.runners &&
            Boolean(ist.frozen) === d.frozen &&
            time(ist.createdAt) === time(d.createdAt) &&
            time(ist.updatedAt) === time(d.updatedAt) &&
            ist.sortName === d.sortName &&
            Number(ist.sortCreatedMs) === d.sortCreatedMs &&
            Number(ist.sortUpdatedMs) === d.sortUpdatedMs &&
            ist.searchText === d.searchText &&
            (ist.projekt ?? null) === d.projekt;
        if (!gleich) return true;
        const zugangSoll = soll.zugang.map((z) => `${z.rolle}\u0000${z.userId}`).sort();
        const sortedIst = [...zugangIst].sort();
        return zugangSoll.length !== sortedIst.length || zugangSoll.some((z, i) => z !== sortedIst[i]);
    }

    private brauchtFenster(a: KennelKopfAbfrage): boolean {
        return (
            a.nachAufrufen ||
            a.sortierung === 'calls30d' ||
            a.sortierung === 'failures30d' ||
            a.usage === 'failing' ||
            a.usage === 'dormant'
        );
    }

    /** Die 30-Tage-Zahlen je Lineage (last30d, ranked30d, leadFailed30d) — nur, wo Filter oder Sortierung sie brauchen. */
    private fensterJoin(sinceDay: string): Prisma.Sql {
        const ranked = Prisma.join([...RANKED_CALL_SOURCES]);
        return Prisma.sql`LEFT JOIN (
        SELECT "lineageId",
               SUM("count") AS "last30d",
               SUM(CASE WHEN "source" IN (${ranked}) THEN "count" ELSE 0 END) AS "ranked30d",
               SUM("leadFailed") AS "leadFailed30d"
        FROM "KennelCallDaily" WHERE "day" >= ${sinceDay} GROUP BY "lineageId"
      ) w ON w."lineageId" = k."lineageId"`;
    }

    /** Rechte und Filter — dieselbe Bedingung fuer Seite und Anzahl (total verraet nichts Fremdes). */
    private bedingung(a: KennelKopfAbfrage): Prisma.Sql {
        const parts: Prisma.Sql[] = [this.rechte(a)];
        const userId = a.leser.userId;
        if (a.nurEigene) parts.push(userId ? Prisma.sql`k."ownerId" = ${userId}` : Prisma.sql`1 = 0`);
        if (a.nurFavoriten) {
            parts.push(
                userId
                    ? Prisma.sql`EXISTS (SELECT 1 FROM "KennelFavorite" f WHERE f."lineageId" = k."lineageId" AND f."userId" = ${userId})`
                    : Prisma.sql`1 = 0`,
            );
        }
        if (a.suche) parts.push(Prisma.sql`k."searchText" LIKE ${`%${KennelKopfTabelle.likeEscape(a.suche)}%`} ESCAPE '\\'`);
        if (a.minStars !== null) {
            parts.push(
                Prisma.sql`k."ratingCount" > 0 AND ${this.dbl(Prisma.sql`k."ratingSum"`)} / NULLIF(k."ratingCount", 0) >= ${this.dbl(Prisma.sql`${a.minStars}`)}`,
            );
        }
        if (a.minCalls !== null) parts.push(Prisma.sql`k."callsRanked" >= ${this.dbl(Prisma.sql`${a.minCalls}`)}`);
        if (a.ausgabe !== null) parts.push(Prisma.sql`k."ausgabe" = ${a.ausgabe}`);
        if (a.projekt !== null) parts.push(Prisma.sql`k."projekt" = ${a.projekt}`);
        switch (a.usage) {
            case 'top':
                parts.push(Prisma.sql`k."callsTotal" > 0`);
                break;
            case 'never_used':
                parts.push(Prisma.sql`k."callsTotal" = 0`);
                break;
            case 'never_worked':
                parts.push(Prisma.sql`k."callsTotal" > 0 AND k."leadFailed" >= k."callsTotal"`);
                break;
            case 'failing':
                parts.push(Prisma.sql`COALESCE(w."leadFailed30d", 0) > 0`);
                break;
            case 'dormant':
                parts.push(Prisma.sql`k."callsTotal" > 0 AND COALESCE(w."last30d", 0) = 0`);
                break;
        }
        return Prisma.join(
            parts.map((p) => Prisma.sql`(${p})`),
            ' AND ',
        );
    }

    /**
     * canRun in SQL: Super-User alles; anonym public und run-only; ein Nutzer zusaetzlich eigene, Community (ohne
     * Besitzer) und alles, wo er Editor, Leser oder Runner ist.
     */
    private rechte(a: KennelKopfAbfrage): Prisma.Sql {
        if (a.leser.superUser) return Prisma.sql`1 = 1`;
        const oeffentlich = Prisma.sql`k."effectiveVisibility" IN ('public', 'run-only')`;
        const userId = a.leser.userId;
        if (!userId) return oeffentlich;
        return Prisma.sql`${oeffentlich} OR k."ownerId" = ${userId} OR k."ownerId" IS NULL
        OR EXISTS (SELECT 1 FROM "KennelKopfZugang" z WHERE z."lineageId" = k."lineageId" AND z."userId" = ${userId})`;
    }

    /** ORDER BY wie ListQuery: Hauptschluessel in Richtung, Gleichstand nach id in derselben Richtung. */
    private ordnung(a: KennelKopfAbfrage): Prisma.Sql {
        const id = this.bytes(Prisma.sql`k."versionId"`);
        if (a.nachAufrufen) return Prisma.sql`k."callsTotal" DESC, COALESCE(w."last30d", 0) DESC, ${id} ASC`;
        const dir = Prisma.raw(a.richtung === 'desc' ? 'DESC' : 'ASC');
        const primary = this.hauptschluessel(a);
        return primary ? Prisma.sql`${primary} ${dir}, ${id} ${dir}` : Prisma.sql`${id} ${dir}`;
    }

    private hauptschluessel(a: KennelKopfAbfrage): Prisma.Sql | null {
        switch (a.sortierung) {
            case 'name':
                return this.bytes(Prisma.sql`k."sortName"`);
            case 'createdAt':
                return Prisma.sql`k."sortCreatedMs"`;
            case 'updatedAt':
                return Prisma.sql`k."sortUpdatedMs"`;
            case 'calls':
                return Prisma.sql`k."callsRanked"`;
            case 'calls30d':
                return Prisma.sql`COALESCE(w."ranked30d", 0)`;
            case 'failures30d':
                return Prisma.sql`COALESCE(w."leadFailed30d", 0)`;
            case 'rating':
                return this.score(a.ratingMean);
            case 'konstant':
                return null;
        }
    }

    /** Bayes wie KennelStatsService.score: (C*m + sum) / (C + n), ohne Bewertung 0 — in Doubles wie in JS. */
    private score(ratingMean: number): Prisma.Sql {
        return Prisma.sql`(CASE WHEN k."ratingCount" = 0 THEN 0 ELSE (${this.dbl(Prisma.sql`5`)} * ${this.dbl(Prisma.sql`${ratingMean}`)} + k."ratingSum") / (5 + k."ratingCount") END)`;
    }

    private dbl(expr: Prisma.Sql): Prisma.Sql {
        return this.isPostgres ? Prisma.sql`CAST(${expr} AS DOUBLE PRECISION)` : Prisma.sql`CAST(${expr} AS REAL)`;
    }

    /** Bytefolge statt Sprachregeln: Postgres COLLATE "C", SQLite vergleicht ohnehin BINARY. */
    private bytes(expr: Prisma.Sql): Prisma.Sql {
        return this.isPostgres ? Prisma.sql`${expr} COLLATE "C"` : Prisma.sql`${expr} COLLATE BINARY`;
    }

    private static likeEscape(term: string): string {
        return term.replace(/[\\%_]/g, (c) => `\\${c}`);
    }

    private static treffer(r: TrefferZeile): KennelKopfTreffer {
        return {
            lineageId: String(r.lineageId),
            versionId: String(r.versionId),
            kennelForm: Number(r.kennelForm) === 1 || r.kennelForm === true,
            ausgabe: KennelAusgabe.parse(r.ausgabe),
        };
    }

    private static vereint<T extends TrefferZeile>(top: T[], ties: T[]): T[] {
        const seen = new Set(top.map((r) => r.lineageId));
        return top.concat(ties.filter((r) => !seen.has(r.lineageId)));
    }

    private static chunks<T>(items: T[], size: number): T[][] {
        const out: T[][] = [];
        for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
        return out;
    }
}
