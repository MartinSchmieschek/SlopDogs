// The PrismaStore — our ship's hold, where all plundered data is locked away in the eldritch deep.
// Carrion hordes trill their profane accord with eldritch plans:
// this class is the sole keeper of persistence, and it answers to no one but Prisma.
// Now the lineage branches like cursed coral — lineageId binds incarnations, parentId traces ancestry.
import { PrismaClient, Prisma } from '@prisma/client';
import {
    IStore,
    type DogVersionRefRow,
    type MimicHeadRow,
    type ReferenceHeadRow,
    type ReferenceTargetRow,
    type VersionHeaderRow,
    type VersionsBaumZeile,
} from './IStore';
import {
    IKennelStatsStore,
    IDogStatsStore,
    RANKED_CALL_SOURCES,
    type DogCallAggregate,
    type DogCallDelta,
    type DogKennelUsage,
    type DogReferenceFromKind,
    type DogReferenceRow,
    type KennelCallAggregate,
    type KennelCallDelta,
    type KennelRatingAggregate,
    type KennelRatingHistogram,
} from './IKennelStatsStore';
import { USER_PAGE_KINDS, isUserPageKind, type IUserPageStore, type UserPageChanges, type UserPages } from './IUserPageStore';
import path from 'path';
import { SharedPrismaClients } from './SharedPrismaClients';
import type {
    IKennelKopfStore,
    KennelKopfAbfrage,
    KennelKopfAbgleichBericht,
    KennelKopfName,
    KennelKopfSeite,
    KennelKopfTreffer,
    KennelListenZeile,
} from './IKennelKopfStore';
import { KennelKopfTabelle } from './KennelKopfTabelle';
import type { KennelAusgabeArt } from '../services/KennelAusgabe';
import { KennelKopfRegel } from './KennelKopfRegel';
import { istNeuer, naechsterStempel, neuesteZuerst } from './VersionsZeit';
import { DogKopfRegel } from './DogKopfRegel';

/** Eine Zeile von findVersionTree, wie der Treiber sie liefert (SQLite: ganze Zahlen als BigInt). */
interface VersionsBaumRoh {
    id: string;
    lineageId: string | null;
    parentId: string | null;
    createdAt: Date | null;
    name: string | null;
    displayName: string | null;
    cfgDisplayName: string | null;
    cfgVersion: number | bigint | null;
    /** Die Konfig roh, wenn SQL sie nicht liest (PrismaStore.sichereKonfigRoh) — dann liest JS die beiden Werte. */
    roh: string | null;
}

export class PrismaStore implements IStore, IKennelStatsStore, IDogStatsStore, IUserPageStore, IKennelKopfStore {
    private prisma: PrismaClient;
    /** Postgres oder SQLite — aus der URL wie scripts/dbEnv.cjs. Nur die MAX/GREATEST-Weiche (P4b) braucht es. */
    private readonly isPostgres: boolean;
    /** Die Tabelle KennelKopf: Kopf je Kennel-Lineage, gepflegt beim Schreiben, gelesen von Liste, MCP und Landing. */
    private readonly kopf: KennelKopfTabelle;

    /**
     * Provision the store with a connection string — or let the env scroll speak for itself.
     * Without a connectionString, Prisma reads DATABASE_URL from the void.
     */
    constructor(connectionString?: string) {
        this.isPostgres = /^postgres(ql)?:/i.test((connectionString ?? process.env.DATABASE_URL ?? '').trim());
        if (connectionString) {
            this.prisma = new PrismaClient({ datasources: { db: { url: connectionString } } } as any);
        } else {
            this.prisma = new PrismaClient();
        }
        this.kopf = new KennelKopfTabelle(this.prisma, this.isPostgres);
    }

    /**
     * Der Store-Client fuer Cache, JSON-Storage und Auth, soweit sie dieselbe Datenbank nutzen
     * (P1.4, Regel in scripts/dbEnv.cjs). Besitzer bleibt der Store: nur disconnect() trennt ihn.
     * Einmal je Prozess aufrufen (main.ts) und das Ergebnis weiterreichen.
     */
    public sharedClients(): SharedPrismaClients {
        return new SharedPrismaClients(this.prisma);
    }

    public async init(): Promise<void> {
        // Migrations must be run outside this ship — we merely test the anchor holds fast.
        // Roiling, moaning: if the connection fails here, all is lost before the hunt begins.
        await this.prisma.$connect();
        try {
            await this.prisma.dog.findFirst({ take: 1 });
        } catch (e) {
            if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2021') {
                const nodeEnv = (process.env.NODE_ENV || '').trim();
                const syncHint =
                    nodeEnv === 'integration'
                        ? 'npm run prisma:sync:integration'
                        : nodeEnv === 'production'
                          ? 'npm run prisma:sync:prod'
                          : 'npm run prisma:sync';
                throw new Error(
                    `[PrismaStore] Datenbank-Schema fehlt (Tabelle Dog nicht gefunden). ` +
                        `Zuerst ${syncHint} ausfuehren, um Tabellen anzulegen. ` +
                        `Bei gehosteter Postgres: DB-User braucht Rechte fuer CREATE/Schema. ` +
                        `(${e.message})`,
                );
            }
            throw e;
        }
    }

    public async save(d: any): Promise<void> {
        // Name the plunder — if no ID is given, stamp it with the current timestamp like a dead man's mark.
        const id = d?.id ?? Date.now().toString();
        const type = d?.type ?? d?.constructor?.name ?? 'unknown';

        // Assemble the cargo manifest — only fields that exist may be loaded.
        const updateData: any = {
            id,
            type,
        };

        // The spirit's lineage marks — lineageId, parentId, displayName sail as direct columns.
        if (d.lineageId !== undefined) updateData.lineageId = d.lineageId;
        if (d.parentId !== undefined) updateData.parentId = d.parentId;
        if (d.displayName !== undefined) updateData.displayName = d.displayName;

        // SerializedDog carries its soul in serializedDogConfig — string or object, we accept both forms.
        if (d.serializedDogConfig !== undefined) {
            updateData.serializedDogConfig =
                typeof d.serializedDogConfig === 'string' ? d.serializedDogConfig : JSON.stringify(d.serializedDogConfig);
        }

        // KennelConfig fields sail as direct columns — name, description, emoji, the lot.
        if (d.name !== undefined) updateData.name = d.name;
        if (d.description !== undefined) updateData.description = d.description;
        // dogIds cannot survive as an array in SQLite's hold — bind them as a JSON-string.
        if (d.dogIds !== undefined) {
            updateData.dogIds = JSON.stringify(d.dogIds);
        }
        if (d.defaultQuery !== undefined) {
            updateData.defaultQuery = typeof d.defaultQuery === 'string' ? d.defaultQuery : JSON.stringify(d.defaultQuery);
        }
        if (d.defaultBody !== undefined) {
            updateData.defaultBody = typeof d.defaultBody === 'string' ? d.defaultBody : JSON.stringify(d.defaultBody);
        }
        if (d.emoji !== undefined) updateData.emoji = d.emoji;
        if (d.task !== undefined) updateData.task = d.task;
        if (d.shellFaehigkeiten !== undefined) updateData.shellFaehigkeiten = d.shellFaehigkeiten;
        if (d.shellLaufZiele !== undefined) updateData.shellLaufZiele = d.shellLaufZiele;
        if (d.projekt !== undefined) updateData.projekt = d.projekt;
        if (d.nodes !== undefined) {
            updateData.nodes = typeof d.nodes === 'string' ? d.nodes : JSON.stringify(d.nodes);
        }
        if (d.edges !== undefined) {
            updateData.edges = typeof d.edges === 'string' ? d.edges : JSON.stringify(d.edges);
        }
        if (d.visibility !== undefined) updateData.visibility = d.visibility;
        if (d.ownerId !== undefined) updateData.ownerId = d.ownerId;
        if (d.editors !== undefined) {
            updateData.editors = Array.isArray(d.editors) ? (d.editors.length ? d.editors.join(',') : null) : d.editors;
        }
        if (d.viewers !== undefined) {
            updateData.viewers = Array.isArray(d.viewers) ? (d.viewers.length ? d.viewers.join(',') : null) : d.viewers;
        }
        if (d.runners !== undefined) {
            updateData.runners = Array.isArray(d.runners) ? (d.runners.length ? d.runners.join(',') : null) : d.runners;
        }
        if (d.frozen !== undefined) updateData.frozen = Boolean(d.frozen);
        // Ergebnis-Cache (E6): Sekunden und Schalter fuer unendlich — fehlen sie (heal, Dogs), bleibt die Zeile, wie sie ist.
        if (d.resultCacheTtlSec !== undefined) updateData.resultCacheTtlSec = d.resultCacheTtlSec;
        if (d.resultCacheInfinite !== undefined) updateData.resultCacheInfinite = Boolean(d.resultCacheInfinite);
        if (d.besucherSchluesselVon !== undefined) updateData.besucherSchluesselVon = d.besucherSchluesselVon;
        if (d.besucherSchreibenVon !== undefined) updateData.besucherSchreibenVon = d.besucherSchreibenVon;
        if (d.kennelOrdnerVon !== undefined) updateData.kennelOrdnerVon = d.kennelOrdnerVon;
        // B1: die Besitz-Bestaetigung — fehlt sie (heal, rename, Freeze, Kaskade), bleibt die Zeile, wie sie ist.
        if (d.besitzBestaetigtVon !== undefined) updateData.besitzBestaetigtVon = d.besitzBestaetigtVon;
        if (d.createdAt !== undefined) updateData.createdAt = d.createdAt;
        if (d.updatedAt !== undefined) updateData.updatedAt = d.updatedAt;

        // Kennel-Zeilen: Zeile und Kopf ihrer Lineage in EINER Transaktion (Kennel-Liste per Datenbank).
        if (type === KennelKopfRegel.KENNEL_TYPE) {
            await this.saveKennelRow(id, updateData);
            return;
        }

        await PrismaStore.stempleNeueVersion(this.prisma, id, updateData);
        // Upsert: create or overwrite — the void shows no mercy to duplicates.
        await this.prisma.dog.upsert({
            where: { id },
            create: updateData,
            update: updateData,
        });
    }

    /**
     * Schreibt eine KennelConfig-Zeile und setzt den Kopf ihrer Lineage neu — fuer jeden Weg, der hier ankommt (create,
     * neue Version, heal, rename je Version, ACL, Import, Auto-Mimic, Seeds). Wechselt die Zeile die Lineage, auch den
     * Kopf der alten. Postgres: die Kopfzeile ist vorher gesperrt, gleichzeitige Saves derselben Lineage laufen nacheinander.
     */
    private async saveKennelRow(id: string, updateData: Prisma.DogUncheckedCreateInput): Promise<void> {
        await this.kopf.schreibe(async (tx) => {
            const before = await tx.dog.findUnique({ where: { id }, select: { lineageId: true, type: true } });
            const keys = new Set<string>();
            if (before?.type === KennelKopfRegel.KENNEL_TYPE) keys.add(before.lineageId || id);
            const lineageAfter = updateData.lineageId !== undefined ? updateData.lineageId : before?.lineageId;
            keys.add(lineageAfter || id);
            await this.kopf.sperre(tx, keys);
            await PrismaStore.stempleNeueVersion(tx, id, updateData);
            await tx.dog.upsert({ where: { id }, create: updateData, update: updateData });
            await this.kopf.aktualisiere(tx, keys);
        });
    }

    /**
     * Eine NEUE Version einer Lineage bekommt einen Stempel echt nach allen anderen Zeilen der Lineage (store/VersionsZeit.ts,
     * Befund CI 15.12.): bei gleicher Millisekunde waehlte die Kopfwahl sonst eine zufaellige Zeile — eine ACL-Aenderung
     * oder Bestaetigung landete auf der neuen Zeile, gelesen wurde die alte. Bestehende Zeilen (heal, rename, Freeze)
     * behalten ihren Stempel; aeltere gewollte Stempel (Import, Seeds) bleiben.
     */
    private static async stempleNeueVersion(
        client: Pick<Prisma.TransactionClient, 'dog'>,
        id: string,
        data: { lineageId?: string | null; createdAt?: Date | string | null },
    ): Promise<void> {
        const lineageId = data.lineageId;
        if (!lineageId) return;
        if (await client.dog.findUnique({ where: { id }, select: { id: true } })) return;
        const neueste = await client.dog.aggregate({ where: { lineageId, id: { not: id } }, _max: { createdAt: true } });
        const gewollt = data.createdAt ? new Date(data.createdAt) : new Date();
        const stempel = naechsterStempel(gewollt, neueste._max.createdAt ?? null, Date.now());
        if (stempel) data.createdAt = stempel;
    }

    /** Die Lineage einer Kennel-Zeile (Gruppenschluessel) — null, wenn die Zeile fehlt oder kein Kennel ist. */
    private async kennelKeyOf(id: string): Promise<string | null> {
        const row = await this.prisma.dog.findUnique({ where: { id }, select: { lineageId: true, type: true } });
        return row?.type === KennelKopfRegel.KENNEL_TYPE ? row.lineageId || id : null;
    }

    public async load(id: string): Promise<any> {
        const row: any = await this.prisma.dog.findUnique({ where: { id } });
        if (!row) return null;

        // A KennelConfig reveals itself by its named fields — name, description, dogIds, or emoji shall betray it.
        // From brooding gulfs are we beheld: the type is inferred from what the row holds.
        if (
            row.name !== null ||
            row.description !== null ||
            row.dogIds !== null ||
            row.emoji !== null ||
            row.task !== null ||
            row.nodes !== null ||
            row.edges !== null
        ) {
            return {
                id: row.id,
                type: row.type,
                name: row.name,
                description: row.description,
                dogIds: row.dogIds, // Still a JSON-string — parseEntity() shall untangle it.
                defaultQuery: row.defaultQuery,
                defaultBody: row.defaultBody,
                emoji: row.emoji,
                task: row.task,
                shellFaehigkeiten: row.shellFaehigkeiten ?? null,
                shellLaufZiele: row.shellLaufZiele ?? null,
                projekt: row.projekt ?? null,
                nodes: row.nodes,
                edges: row.edges,
                visibility: row.visibility,
                ownerId: row.ownerId,
                editors: row.editors,
                viewers: row.viewers,
                runners: row.runners,
                frozen: Boolean(row.frozen),
                resultCacheTtlSec: row.resultCacheTtlSec ?? null,
                resultCacheInfinite: Boolean(row.resultCacheInfinite),
                besucherSchluesselVon: row.besucherSchluesselVon ?? null,
                besucherSchreibenVon: row.besucherSchreibenVon ?? null,
                kennelOrdnerVon: row.kennelOrdnerVon ?? null,
                besitzBestaetigtVon: row.besitzBestaetigtVon ?? null,
                lineageId: row.lineageId,
                parentId: row.parentId,
                displayName: row.displayName,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                serializedDogConfig: row.serializedDogConfig,
            };
        }

        // A SerializedDog is but its soul — return only the config string and let it sail free.
        return row.serializedDogConfig;
    }

    public async findByType(type: string): Promise<Array<any>> {
        const rows = await this.prisma.dog.findMany({ where: { type } });
        // Always return the full row — the id must survive for version tracking purposes.
        // In luminous space, the id is the star by which we navigate the dark.
        return rows.map((r: any) => this.formatTypeRow(r));
    }

    /**
     * Haul up only the NEWEST incarnation per lineage within a type — the reduction
     * happens in der Datenbank, nicht im Heap.
     *
     * `findByType` zieht die gesamte Typ-Partition inklusive aller ueberholten Versionen
     * durch den Prozess; der Aufrufer wirft sie danach weg. Bei einer Tabelle, die durch
     * die Versionierung monoton waechst, ist das der teuerste Weg zum kleinsten Ergebnis.
     *
     * `ORDER BY ("createdAt" IS NULL), …` statt `NULLS LAST`: createdAt ist nullable, und
     * `NULLS LAST` ist zwischen Postgres und SQLite nicht verlaesslich portabel. Der
     * Boolean-Ausdruck ist es (false/0 vor true/1) — Zeilen mit createdAt gewinnen also
     * immer gegen Zeilen ohne. Die id bricht Gleichstand stabil, binaer wie istNeuer (idAbsteigend).
     *
     * Die Zeilen laufen durch DENSELBEN Mapper wie findByType — die Rueckgabeform ist
     * ununterscheidbar. Die Fenster-Spalte `rn` faellt dabei heraus.
     */
    public async findLatestByType(type: string, search?: string, lineageIds?: string[]): Promise<Array<any>> {
        if (lineageIds && lineageIds.length === 0) return [];
        // Optionaler DB-Vorfilter: nur Zeilen, in denen das Schlagwort irgendwo sitzt — displayName/name/
        // description (Spalten) ODER serializedDogConfig (dort steht die SerializedDog-Beschreibung, die NICHT
        // in der description-Spalte liegt). Das ist eine Obermenge der echten Treffer; der Aufrufer schaerft
        // praezise nach (identische Semantik), zieht aber nicht mehr die ganze Tabelle ueber die Leitung.
        // LOWER(...) LIKE haelt es case-insensitiv und portabel (SQLite + Postgres).
        const term = typeof search === 'string' ? search.trim().toLowerCase() : '';
        const like = term ? `%${term}%` : '';
        const filter = like
            ? Prisma.sql`AND (
          LOWER(COALESCE("displayName", '')) LIKE ${like}
          OR LOWER(COALESCE("name", '')) LIKE ${like}
          OR LOWER(COALESCE("description", '')) LIKE ${like}
          OR LOWER(COALESCE("serializedDogConfig", '')) LIKE ${like}
        )`
            : Prisma.empty;
        // Der Kopf wird ueber alle Zeilen der Lineage gewaehlt (Dog-Kopfregel: beide Dog-Typen), erst danach greifen Typ und
        // Schlagwort: eine aeltere Version, die als einzige passt, ist nie der Kopf. Das Fenster liest nur schmale Spalten.
        const rows = await this.prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT d.* FROM "Dog" d
      JOIN (
        SELECT "id", ROW_NUMBER() OVER (
          PARTITION BY COALESCE("lineageId", "id")
          ORDER BY ("createdAt" IS NULL), "createdAt" DESC, ${this.idAbsteigend()}
        ) AS rn
        FROM "Dog" WHERE "type" IN (${Prisma.join(DogKopfRegel.kopfTypen(type))}) ${this.lineageFilter(lineageIds)}
      ) k ON k."id" = d."id" AND k.rn = 1
      WHERE d."type" = ${type} ${filter}
    `);
        return rows.map((r: any) => this.formatTypeRow(r));
    }

    /**
     * Nur die Partitionen dieser Lineages — plus jede Zeile OHNE lineageId-Spalte: deren Lineage steht
     * hoechstens in der Konfig, und der Aufrufer leitet sie wie bisher in JS ab und filtert danach.
     * Damit bleibt jede Partition vollstaendig, die Rangfolge im Fenster also dieselbe.
     */
    private lineageFilter(lineageIds?: string[]): Prisma.Sql {
        if (!lineageIds) return Prisma.empty;
        return Prisma.sql`AND ("lineageId" IN (${Prisma.join(lineageIds)}) OR "lineageId" IS NULL)`;
    }

    // --- Schmale Lesewege (OOM 2026-10-08) -------------------------------------------------------
    //
    // Jede volle Zeile zieht serializedDogConfig (tsCode/theRun) bzw. nodes/edges/task durch die
    // Query-Engine (Rust-Heap) und als JSON-String in den V8-Heap. Die Wege hier holen nur die
    // Spalten, die ihr Aufrufer liest. Wo ein Wert aus der Konfig noetig ist, zieht SQL genau diesen
    // Schluessel heraus (Postgres jsonb, SQLite json1) — typgeprueft, damit JS dieselbe Ableitung
    // trifft wie mit der ganzen Konfig. Postgres bricht den Cast bei ungueltigem JSON ab: dann
    // weichen die Aufrufer auf den alten, vollen Weg aus (siehe jeweils *Legacy).

    /**
     * Gleichstand bei createdAt: die groessere id gewinnt, binaer verglichen wie istNeuer (store/VersionsZeit.ts). Postgres
     * sortiert sonst nach der Kollation der Datenbank und koennte einen anderen Kopf waehlen als JS; SQLite vergleicht binaer.
     */
    private idAbsteigend(): Prisma.Sql {
        return this.isPostgres ? Prisma.sql`"id" COLLATE "C" DESC` : Prisma.sql`"id" DESC`;
    }

    /** Ein fester Schluessel der Konfig — nie Nutzereingabe. */
    private static cfgKey(key: string): string {
        if (!/^[A-Za-z]+$/.test(key)) throw new Error(`cfgKey: ${key}`);
        return key;
    }

    /** Der Konfig-Wert als String — nur wenn dort ein JSON-String steht, sonst NULL. */
    private cfgString(key: string): Prisma.Sql {
        const k = PrismaStore.cfgKey(key);
        return this.isPostgres
            ? Prisma.raw(
                  `CASE WHEN jsonb_typeof(("serializedDogConfig")::jsonb -> '${k}') = 'string' THEN ("serializedDogConfig")::jsonb ->> '${k}' END`,
              )
            : Prisma.raw(
                  `CASE WHEN json_valid("serializedDogConfig") AND json_type("serializedDogConfig", '$.${k}') = 'text' THEN json_extract("serializedDogConfig", '$.${k}') END`,
              );
    }

    /** Der Konfig-Wert als JSON-Text — nur fuer Array oder String (alles andere ergibt dieselbe leere Liste). */
    private cfgJson(key: string): Prisma.Sql {
        const k = PrismaStore.cfgKey(key);
        return this.isPostgres
            ? Prisma.raw(
                  `CASE WHEN jsonb_typeof(("serializedDogConfig")::jsonb -> '${k}') IN ('array', 'string') THEN (("serializedDogConfig")::jsonb -> '${k}')::text END`,
              )
            : Prisma.raw(
                  `CASE WHEN json_valid("serializedDogConfig") THEN CASE json_type("serializedDogConfig", '$.${k}') WHEN 'array' THEN json_extract("serializedDogConfig", '$.${k}') WHEN 'text' THEN json_quote(json_extract("serializedDogConfig", '$.${k}')) END END`,
              );
    }

    /** Der Konfig-Wert als Zahl — nur wenn dort eine JSON-Zahl steht, sonst NULL. */
    private cfgNumber(key: string): Prisma.Sql {
        const k = PrismaStore.cfgKey(key);
        return this.isPostgres
            ? Prisma.raw(
                  `CASE WHEN jsonb_typeof(("serializedDogConfig")::jsonb -> '${k}') = 'number' THEN (("serializedDogConfig")::jsonb ->> '${k}')::double precision END`,
              )
            : Prisma.raw(
                  `CASE WHEN json_valid("serializedDogConfig") AND json_type("serializedDogConfig", '$.${k}') IN ('integer', 'real') THEN json_extract("serializedDogConfig", '$.${k}') END`,
              );
    }

    /**
     * Postgres: diese Konfig liest der jsonb-Cast nicht — ein NUL-Escape (\u0000) im Text. Solche Zeilen kommen roh
     * und JS liest sie; SQLite prueft mit json_valid selbst.
     */
    private static readonly KONFIG_MIT_NUL = Prisma.raw(`(strpos("serializedDogConfig", E'\\\\u0000') > 0)`);

    /** Nur MimicDog-Zeilen lesen ihre Konfig (findMimicHeads); sonst jede Zeile. */
    private static readonly NUR_MIMIC = Prisma.raw(`"type" = 'MimicDog'`);
    private static readonly JEDE_ZEILE = Prisma.raw(`TRUE`);

    /** Ein Konfig-Schluessel der Zeilen `wo` (sonst NULL); auf Postgres nur fuer Konfigs, die der Cast liest. */
    private sichererKonfigWert(key: string, alleRoh: boolean, wo: Prisma.Sql): Prisma.Sql {
        return this.sichererKonfigAusdruck(this.cfgString(key), alleRoh, wo);
    }

    /** Wie sichererKonfigWert, als Zahl (cfgNumber). */
    private sichereKonfigZahl(key: string, alleRoh: boolean, wo: Prisma.Sql): Prisma.Sql {
        return this.sichererKonfigAusdruck(this.cfgNumber(key), alleRoh, wo);
    }

    private sichererKonfigAusdruck(ausdruck: Prisma.Sql, alleRoh: boolean, wo: Prisma.Sql): Prisma.Sql {
        if (alleRoh) return Prisma.sql`NULL`;
        if (!this.isPostgres) return Prisma.sql`CASE WHEN ${wo} THEN ${ausdruck} END`;
        return Prisma.sql`CASE WHEN ${wo} AND NOT ${PrismaStore.KONFIG_MIT_NUL} THEN ${ausdruck} END`;
    }

    /** Die rohe Konfig der Zeilen `wo`, die SQL nicht liest (oder aller, wenn `alleRoh`) — sonst NULL. */
    private sichereKonfigRoh(alleRoh: boolean, wo: Prisma.Sql): Prisma.Sql {
        if (alleRoh) return Prisma.sql`CASE WHEN ${wo} THEN "serializedDogConfig" END`;
        if (!this.isPostgres) return Prisma.sql`NULL`;
        return Prisma.sql`CASE WHEN ${wo} AND ${PrismaStore.KONFIG_MIT_NUL} THEN "serializedDogConfig" END`;
    }

    /** Erst liest SQL die Konfig; scheitert der Cast auf Postgres an einer Zeile, liest JS alle (`alleRoh`). */
    private async mitKonfigRueckfall<R>(wo: string, abfrage: (alleRoh: boolean) => Promise<R>): Promise<R> {
        try {
            return await abfrage(false);
        } catch (err) {
            if (!this.isPostgres) throw err;
            console.warn(
                `[PrismaStore.${wo}] Konfig in SQL nicht lesbar, lese sie in JS:`,
                err instanceof Error ? err.message.split('\n').pop() : err,
            );
            return abfrage(true);
        }
    }

    /** Fuellt cfgLineageId und imitates aus der rohen Konfig (dieselbe Typpruefung wie cfgString) und laesst sie fallen. */
    private static konfigAusRoh(row: { roh?: unknown; cfgLineageId?: unknown; imitates?: unknown }): void {
        const roh = row.roh;
        delete row.roh;
        if (typeof roh !== 'string') return;
        const cfg = PrismaStore.konfigObjekt(roh);
        row.cfgLineageId = typeof cfg?.lineageId === 'string' ? cfg.lineageId : null;
        if ('imitates' in row) row.imitates = typeof cfg?.imitates === 'string' ? cfg.imitates : null;
    }

    /** Die rohe Konfig als Objekt; kaputtes JSON oder etwas anderes als ein Objekt ergibt null. */
    private static konfigObjekt(roh: string): Record<string, unknown> | null {
        try {
            const geparst: unknown = JSON.parse(roh);
            return geparst && typeof geparst === 'object' && !Array.isArray(geparst) ? (geparst as Record<string, unknown>) : null;
        } catch {
            return null;
        }
    }

    public async findFirstOfType(
        type: string,
    ): Promise<{ id: string; lineageId: string | null; serializedDogConfig: string | null } | null> {
        return this.prisma.dog.findFirst({
            where: { type },
            select: { id: true, lineageId: true, serializedDogConfig: true },
        });
    }

    public async findReferenceHeads(type: string): Promise<ReferenceHeadRow[]> {
        // Kennels: derselbe Kopf wie die Liste (KennelKopf), nicht das createdAt-Fenster unten (Befund B8).
        if (type === KennelKopfRegel.KENNEL_TYPE) {
            return (await this.kopf.crewRows()).map((r) => ({
                id: r.id,
                lineageId: r.lineageId ?? null,
                ownerId: r.ownerId ?? null,
                createdAt: r.createdAt ?? null,
                dogIds: r.dogIds ?? null,
            }));
        }
        const dogColumns =
            type === 'KennelConfig'
                ? Prisma.sql`"dogIds"`
                : Prisma.sql`${this.cfgString('lineageId')} AS "cfgLineageId", ${this.cfgJson('parentsRequired')} AS "parentsRequired", ${this.cfgJson('parentsOptional')} AS "parentsOptional"`;
        const rows = await this.prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT "id", "lineageId", "ownerId", "createdAt", ${dogColumns} FROM (
        SELECT *, ROW_NUMBER() OVER (
          PARTITION BY COALESCE("lineageId", "id")
          ORDER BY ("createdAt" IS NULL), "createdAt" DESC, ${this.idAbsteigend()}
        ) AS rn
        FROM "Dog" WHERE "type" = ${type}
      ) t WHERE rn = 1
    `);
        return rows.map((r: any) => ({
            id: r.id,
            lineageId: r.lineageId ?? null,
            ownerId: r.ownerId ?? null,
            createdAt: r.createdAt ?? null,
            ...(type === 'KennelConfig'
                ? { dogIds: r.dogIds ?? null }
                : {
                      cfgLineageId: r.cfgLineageId ?? null,
                      parentsRequired: r.parentsRequired ?? null,
                      parentsOptional: r.parentsOptional ?? null,
                  }),
        }));
    }

    public async findReferenceTarget(id: string): Promise<ReferenceTargetRow | null> {
        // Auch der Weg der Kennel-Versionen und des Briefs (KennelController.kopfVon): eine Konfig, die SQL nicht liest,
        // kommt roh und JS liest die Lineage (wie findVersionRefsByType).
        const rows = await this.mitKonfigRueckfall('findReferenceTarget', (alleRoh) =>
            this.prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT "id", "lineageId",
        CASE WHEN ${PrismaStore.KENNELISH} THEN 1 ELSE 0 END AS "kennelish",
        CASE WHEN "serializedDogConfig" IS NOT NULL AND "serializedDogConfig" <> '' THEN 1 ELSE 0 END AS "hasConfig",
        ${this.sichererKonfigWert('lineageId', alleRoh, PrismaStore.JEDE_ZEILE)} AS "cfgLineageId",
        ${this.sichereKonfigRoh(alleRoh, PrismaStore.JEDE_ZEILE)} AS "roh"
      FROM "Dog" WHERE "id" = ${id}
    `),
        );
        const r = rows[0];
        if (!r) return null;
        PrismaStore.konfigAusRoh(r);
        return {
            id: r.id,
            lineageId: r.lineageId ?? null,
            kennelish: Number(r.kennelish) === 1,
            hasConfig: Number(r.hasConfig) === 1,
            cfgLineageId: r.cfgLineageId ?? null,
        };
    }

    public async lineageExists(lineageId: string): Promise<boolean> {
        return (await this.prisma.dog.findFirst({ where: { lineageId }, select: { id: true } })) !== null;
    }

    public async findLatestKennelCrews(): Promise<Array<{ dogIds: string | null; serializedDogConfig: string | null }>> {
        // Die Crew der Koepfe aus KennelKopf — dieselbe Regel wie die Liste (Befund B8), ohne nodes/edges/task/defaults.
        // serializedDogConfig ist bei Kennels leer, traegt aber die Altform (dogIds/lineageId).
        return (await this.kopf.crewRows()).map((r) => ({
            dogIds: r.dogIds ?? null,
            serializedDogConfig: r.serializedDogConfig ?? null,
        }));
    }

    public async findVersionHeaders(type: string, lineageIds?: string[]): Promise<VersionHeaderRow[]> {
        if (lineageIds && lineageIds.length === 0) return [];
        const only = lineageIds
            ? Prisma.sql`AND ("lineageId" IN (${Prisma.join(lineageIds)}) OR "id" IN (${Prisma.join(lineageIds)}))`
            : Prisma.empty;
        // parentId/updatedAt nur, wo formatTypeRow sie auch zeigt (Kennel-Form) — die Sieger-Wahl sieht so
        // dieselben Felder wie mit den vollen Zeilen. Die Weiche in JS: ein CASE um "updatedAt" verliert in
        // SQLite den DATETIME-Typ (Prisma liefert dann BigInt statt Date).
        const rows = await this.prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT "id", "lineageId", "parentId", "createdAt", "updatedAt",
        CASE WHEN ${PrismaStore.KENNELISH} THEN 1 ELSE 0 END AS "kennelish"
      FROM "Dog" WHERE "type" = ${type} ${only}
    `);
        return rows.map((r) => {
            const kennelish = Number(r.kennelish) === 1;
            return {
                id: r.id,
                lineageId: r.lineageId ?? null,
                parentId: kennelish ? (r.parentId ?? null) : undefined,
                createdAt: r.createdAt ?? null,
                updatedAt: kennelish ? (r.updatedAt ?? null) : undefined,
            };
        });
    }

    /** Dieselbe Weiche wie formatTypeRow: eine Zeile mit Kennel-Spalten hat Kennel-Form (eine Quelle mit KennelKopf). */
    private static readonly KENNELISH = KennelKopfTabelle.KENNELISH;

    public async findRowsByIds(ids: string[]): Promise<Array<any>> {
        const out: any[] = [];
        for (let i = 0; i < ids.length; i += PrismaStore.ID_BATCH) {
            const batch = ids.slice(i, i + PrismaStore.ID_BATCH);
            const rows = await this.prisma.dog.findMany({ where: { id: { in: batch } } });
            for (const r of rows) out.push(this.formatTypeRow(r));
        }
        return out;
    }

    /** IN-Listen in Bloecken: SQLite deckelt die Zahl gebundener Parameter. */
    private static readonly ID_BATCH = 500;

    public async findLatestMetaByType(type: string): Promise<Array<any>> {
        // Die Konfig reist nur mit, wenn listLatest sie fuer eine Spalte braucht: leere lineageId/displayName
        // (Altbestand) oder ACL-Schluessel im JSON (die gewinnen bei leerer Spalte). LIKE laeuft in der DB.
        const needsConfig = Prisma.raw(`"lineageId" IS NULL OR "displayName" IS NULL
      OR "serializedDogConfig" LIKE '%"visibility"%' OR "serializedDogConfig" LIKE '%"ownerId"%'
      OR "serializedDogConfig" LIKE '%"editors"%' OR "serializedDogConfig" LIKE '%"viewers"%'
      OR "serializedDogConfig" LIKE '%"runners"%' OR "serializedDogConfig" LIKE '%"frozen"%'`);
        const rows = await this.prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT "id", "lineageId", "displayName", "visibility", "ownerId", "editors", "viewers", "runners", "frozen", "createdAt",
        CASE WHEN ${needsConfig} THEN "serializedDogConfig" END AS "serializedDogConfig"
      FROM (
        SELECT *, ROW_NUMBER() OVER (
          PARTITION BY COALESCE("lineageId", "id")
          ORDER BY ("createdAt" IS NULL), "createdAt" DESC, ${this.idAbsteigend()}
        ) AS rn
        FROM "Dog" WHERE "type" IN (${Prisma.join(DogKopfRegel.kopfTypen(type))})
      ) t WHERE rn = 1 AND "type" = ${type}
    `);
        return rows.map((r: any) => ({
            id: r.id,
            lineageId: r.lineageId ?? null,
            displayName: r.displayName ?? null,
            visibility: r.visibility ?? null,
            ownerId: r.ownerId ?? null,
            editors: r.editors ?? null,
            viewers: r.viewers ?? null,
            runners: r.runners ?? null,
            frozen: Boolean(r.frozen),
            createdAt: r.createdAt ?? null,
            serializedDogConfig: r.serializedDogConfig ?? null,
        }));
    }

    public async findMimicHeads(): Promise<MimicHeadRow[]> {
        // Alle Versionen, schmal, in DB-Reihenfolge — die Kopfwahl folgt danach exakt getLatestVersionsForAll
        // (Gruppe: Spalte vor Konfig vor id; neuestes createdAt, bei Gleichstand die groessere id — store/VersionsZeit.ts).
        // Dog-Kopfregel: die SerializedDog-Zeilen derselben Lineages waehlen mit; ist eine davon die neueste, ist die
        // Lineage kein Mimic mehr. Die Konfig lesen nur MimicDog-Zeilen (die SerializedDog-Zeilen tragen die Lineage als
        // Spalte). Kann SQL eine Konfig nicht lesen, kommt sie roh mit und JS liest sie (konfigAusRoh) — eine einzelne
        // Zeile bringt die Abfrage nicht zum Scheitern.
        const zeilen = (alleRoh: boolean) =>
            this.prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT "id", "type", "lineageId", "createdAt", "visibility", "ownerId", "editors", "viewers", "runners", "frozen",
        "besitzBestaetigtVon", ${this.sichererKonfigWert('lineageId', alleRoh, PrismaStore.NUR_MIMIC)} AS "cfgLineageId",
        ${this.sichererKonfigWert('imitates', alleRoh, PrismaStore.NUR_MIMIC)} AS "imitates", ${this.sichereKonfigRoh(alleRoh, PrismaStore.NUR_MIMIC)} AS "roh"
      FROM "Dog" WHERE "type" = 'MimicDog'
        OR ("type" = 'SerializedDog' AND "lineageId" IN (SELECT "lineageId" FROM "Dog" WHERE "type" = 'MimicDog'))
    `);
        // Postgres: ungueltiges JSON bricht den Cast fuer die ganze Abfrage ab — dann liest JS alle Mimic-Konfigs.
        const rows = await this.mitKonfigRueckfall('findMimicHeads', zeilen);
        for (const r of rows) PrismaStore.konfigAusRoh(r);
        const heads = new Map<string, any>();
        for (const r of rows) {
            const key = r.lineageId || r.cfgLineageId || r.id;
            const existing = heads.get(key);
            if (!existing || istNeuer(r, existing)) heads.set(key, r);
        }
        return [...heads.values()]
            .filter((r) => r.type === 'MimicDog')
            .map((r: any) => ({
                id: r.id,
                lineageId: r.lineageId ?? null,
                cfgLineageId: r.cfgLineageId ?? null,
                imitates: r.imitates ?? null,
                createdAt: r.createdAt ?? null,
                visibility: r.visibility ?? null,
                ownerId: r.ownerId ?? null,
                editors: r.editors ?? null,
                viewers: r.viewers ?? null,
                runners: r.runners ?? null,
                frozen: Boolean(r.frozen),
                besitzBestaetigtVon: r.besitzBestaetigtVon ?? null,
            }));
    }

    /**
     * Haul up only the incarnations of ONE lineage within a type.
     * Formt die Zeilen mit GENAU demselben Mapper wie findByType — fuer den Aufrufer
     * ist das Ergebnis ununterscheidbar von `findByType(type)` mit anschliessendem
     * JS-Filter auf lineageId. Nur zieht diese Variante den Rest der Tabelle gar
     * nicht erst ueber die Leitung (getragen von @@index([lineageId])).
     */
    public async findByLineage(type: string, lineageId: string): Promise<Array<any>> {
        const rows = await this.prisma.dog.findMany({ where: { type, lineageId } });
        return rows.map((r: any) => this.formatTypeRow(r));
    }

    /**
     * Formt eine rohe Dog-Zeile fuer die Typ-Abfragen. KennelConfig und SerializedDog
     * tragen bewusst unterschiedliche Schnitte — der Schnitt gehoert an EINE Stelle.
     */
    private formatTypeRow(r: any): any {
        // KennelConfig betrays itself with name, description, dogIds, or emoji.
        if (
            r.name !== null ||
            r.description !== null ||
            r.dogIds !== null ||
            r.emoji !== null ||
            r.task !== null ||
            r.nodes !== null ||
            r.edges !== null
        ) {
            return {
                id: r.id,
                type: r.type,
                name: r.name,
                description: r.description,
                dogIds: r.dogIds,
                defaultQuery: r.defaultQuery,
                defaultBody: r.defaultBody,
                emoji: r.emoji,
                task: r.task,
                shellFaehigkeiten: r.shellFaehigkeiten ?? null,
                shellLaufZiele: r.shellLaufZiele ?? null,
                projekt: r.projekt ?? null,
                nodes: r.nodes,
                edges: r.edges,
                visibility: r.visibility,
                ownerId: r.ownerId,
                editors: r.editors,
                viewers: r.viewers,
                runners: r.runners,
                // $queryRaw liefert SQLite-Booleans als 0/1 — Boolean() macht beide Wege gleich.
                frozen: Boolean(r.frozen),
                resultCacheTtlSec: r.resultCacheTtlSec ?? null,
                resultCacheInfinite: Boolean(r.resultCacheInfinite),
                besucherSchluesselVon: r.besucherSchluesselVon ?? null,
                besucherSchreibenVon: r.besucherSchreibenVon ?? null,
                kennelOrdnerVon: r.kennelOrdnerVon ?? null,
                besitzBestaetigtVon: r.besitzBestaetigtVon ?? null,
                lineageId: r.lineageId,
                parentId: r.parentId,
                displayName: r.displayName,
                createdAt: r.createdAt,
                updatedAt: r.updatedAt,
                serializedDogConfig: r.serializedDogConfig,
            };
        }
        // SerializedDog returns its id, lineage marks, and its soul —
        // PLUS the ACL columns. SECURITY (2026-09-13): these were previously
        // omitted, so listLatest() saw visibility===undefined for every dog and
        // effectiveVisibility's fail-open treated them all as public. Result:
        // GET /api/nodes handed every private dog's full tsCode to anonymous
        // callers, even though the single-fetch (getById -> findLatestVersionsByType,
        // which carries these columns) correctly 404'd. The ACL must ride along here
        // so filterReadable can actually filter.
        return {
            id: r.id,
            lineageId: r.lineageId,
            parentId: r.parentId,
            displayName: r.displayName,
            visibility: r.visibility,
            ownerId: r.ownerId,
            editors: r.editors,
            viewers: r.viewers,
            runners: r.runners,
            frozen: Boolean(r.frozen),
            besitzBestaetigtVon: r.besitzBestaetigtVon ?? null,
            createdAt: r.createdAt,
            serializedDogConfig: r.serializedDogConfig,
        };
    }

    /**
     * From the many incarnations that drift through branching time, retrieve only the newest.
     * If IDs be given, each is resolved: first as a version ID (exact incarnation),
     * then as a lineageId (latest incarnation of that lineage by createdAt).
     * If no IDs be given, the latest incarnation of every lineage surfaces.
     */
    public async findLatestVersionsByType(type: string | readonly string[], ids?: string[]): Promise<Array<any>> {
        // Mehrere Typen: ein Kopf ueber alle (Dog-Kopfregel, store/DogKopfRegel.ts) — dieselbe Rangfolge, nur mehr Kandidaten.
        const types = typeof type === 'string' ? [type] : [...type];
        // Sind IDs gefragt, schneidet schon SQL die Kandidaten zu: jede angefragte ID kann
        // nur als Version-GUID, als lineageId oder als displayName treffen — mehr braucht die
        // Aufloesung unten nicht. Die Rangfolge (exact id > lineageId > displayName) und die
        // createdAt-Sortierung bleiben unveraendert in JS; sie sehen dieselben Zeilen wie zuvor,
        // nur ohne den Rest des Typs im Schlepptau. Ohne IDs wird die volle Typ-Menge gebraucht.
        const rows =
            ids && ids.length > 0
                ? await this.findCandidatesForIds(types, ids)
                : await this.prisma.dog.findMany({ where: { type: { in: types } } });

        // No specific IDs — surface the newest incarnation of every lineage.
        if (!ids || ids.length === 0) {
            return this.getLatestVersionsForAll(rows);
        }

        const result: Array<any> = [];

        for (const requestedId of ids) {
            // First: try exact match by version ID — the spirit's unique incarnation.
            const exactMatch = rows.find((r: any) => r.id === requestedId);
            if (exactMatch) {
                result.push(this.formatRow(exactMatch));
                continue;
            }

            // Second: treat as lineageId — summon the latest incarnation of that lineage.
            const lineageRows = rows.filter((r: any) => r.lineageId === requestedId).sort(neuesteZuerst); // Newest first — the past is carrion. Gleichstand: groessere id (VersionsZeit).

            if (lineageRows.length > 0) {
                result.push(this.formatRow(lineageRows[0]));
                continue;
            }

            // Third: treat as displayName — fer auto-mimics and other spirits known by name, not GUID.
            const nameRows = rows.filter((r: any) => r.displayName === requestedId).sort(neuesteZuerst);

            if (nameRows.length > 0) {
                result.push(this.formatRow(nameRows[0]));
            }
        }

        return result;
    }

    public async findVersionRefsByType(type: string | readonly string[], ids: string[]): Promise<DogVersionRefRow[]> {
        if (ids.length === 0) return [];
        const types = typeof type === 'string' ? [type] : [...type];
        // Eine Konfig, die SQL nicht liest, kommt roh und JS liest sie (wie findMimicHeads).
        const select = async (where: Prisma.Sql) => {
            const rows = await this.mitKonfigRueckfall('findVersionRefsByType', (alleRoh) =>
                this.prisma.$queryRaw<Array<DogVersionRefRow & { roh?: unknown }>>(Prisma.sql`
      SELECT "id", "type", "lineageId", "displayName", "createdAt", "visibility", "ownerId", "editors", "viewers", "runners", "frozen",
        ${this.sichererKonfigWert('lineageId', alleRoh, PrismaStore.JEDE_ZEILE)} AS "cfgLineageId",
        ${this.sichereKonfigRoh(alleRoh, PrismaStore.JEDE_ZEILE)} AS "roh"
      FROM "Dog" WHERE "type" IN (${Prisma.join(types)}) AND ${where}
    `),
            );
            for (const r of rows) PrismaStore.konfigAusRoh(r);
            return rows;
        };
        // Dieselben zwei Wege wie findCandidatesForIds: erst id/lineageId, der displayName nur fuer den Rest.
        const indexed = await select(Prisma.sql`("id" IN (${Prisma.join(ids)}) OR "lineageId" IN (${Prisma.join(ids)}))`);
        const resolved = new Set<string>();
        for (const row of indexed) {
            resolved.add(row.id);
            if (row.lineageId) resolved.add(row.lineageId);
        }
        const unresolved = ids.filter((id) => !resolved.has(id));
        const byName = unresolved.length > 0 ? await select(Prisma.sql`"displayName" IN (${Prisma.join(unresolved)})`) : [];
        const seen = new Set(indexed.map((r) => r.id));
        const rows = indexed.concat(byName.filter((r) => !seen.has(r.id)));
        return PrismaStore.pickRequested(rows, ids).map((r) => ({
            id: r.id,
            type: r.type,
            lineageId: r.lineageId ?? null,
            cfgLineageId: r.cfgLineageId ?? null,
            displayName: r.displayName ?? null,
            createdAt: r.createdAt ?? null,
            visibility: r.visibility ?? null,
            ownerId: r.ownerId ?? null,
            editors: r.editors ?? null,
            viewers: r.viewers ?? null,
            runners: r.runners ?? null,
            frozen: Boolean(r.frozen),
        }));
    }

    /**
     * Die Rangfolge von findLatestVersionsByType fuer schmale Zeilen: je angefragter ID hoechstens eine Zeile, zuerst
     * die Version-GUID, dann die lineageId (neuestes createdAt), dann der displayName (neuestes createdAt).
     */
    private static pickRequested<R extends { id: string; lineageId?: string | null; displayName?: string | null; createdAt?: unknown }>(
        rows: R[],
        ids: string[],
    ): R[] {
        const newest = (candidates: R[]): R | undefined => candidates.sort(neuesteZuerst)[0];
        const result: R[] = [];
        for (const requestedId of ids) {
            const picked =
                rows.find((r) => r.id === requestedId) ??
                newest(rows.filter((r) => r.lineageId === requestedId)) ??
                newest(rows.filter((r) => r.displayName === requestedId));
            if (picked) result.push(picked);
        }
        return result;
    }

    /**
     * Holt die Kandidaten-Zeilen fuer eine ID-Aufloesung — auf zwei indizierten Wegen
     * statt in EINEM OR ueber drei Spalten.
     *
     * Grund: `displayName` traegt keinen Index. Eine unindizierte Spalte im OR kostet
     * den ganzen Scan — der Planer kann die Typ-Partition nicht mehr ueber id/lineageId
     * verengen, sondern muss jede Zeile des Typs materialisieren, jede mit ihrem vollen
     * TS-Blob im Schlepptau. Deshalb laeuft zuerst nur der indizierte Weg
     * (`id` = Primary Key, `lineageId` = @@index), und der displayName-Fallback wird
     * erst gezogen, wenn dabei fuer eine angefragte ID nichts gefunden wurde. Laut
     * AISkill.md ist displayName ausdruecklich nur ein Fallback fuer BaseDogs — der
     * Normalfall ist also, dass die zweite Abfrage komplett entfaellt.
     *
     * Die Kandidatenmenge bleibt dabei vollstaendig: eine Zeile, die nur ueber ihren
     * displayName zu einer angefragten ID passt, wird nur dann gebraucht, wenn dieselbe
     * ID weder als `id` noch als `lineageId` getroffen hat — genau der Rest, den die
     * zweite Abfrage holt. Rangfolge und Sortierung bleiben unveraendert in JS.
     */
    private async findCandidatesForIds(types: string[], ids: string[]): Promise<any[]> {
        const type = { in: types };
        const indexedRows = await this.prisma.dog.findMany({
            where: { type, OR: [{ id: { in: ids } }, { lineageId: { in: ids } }] },
        });

        const resolved = new Set<string>();
        for (const row of indexedRows) {
            resolved.add(row.id);
            if (row.lineageId) resolved.add(row.lineageId);
        }

        const unresolved = ids.filter((id) => !resolved.has(id));
        if (unresolved.length === 0) {
            return indexedRows;
        }

        const fallbackRows = await this.prisma.dog.findMany({
            where: { type, displayName: { in: unresolved } },
        });

        // Zusammenfuehren ohne Dubletten — eine Zeile kann beide Wege bedienen.
        const seenIds = new Set<string>(indexedRows.map((r: any) => r.id));
        return indexedRows.concat(fallbackRows.filter((r: any) => !seenIds.has(r.id)));
    }

    /**
     * Sift through all rows and keep only the newest incarnation of each lineage.
     * Roiling, moaning: many incarnations lurk in the deep — only the strongest survives.
     * Groups by lineageId; fer rows without lineageId, each stands alone.
     */
    private getLatestVersionsForAll(rows: any[]): Array<{ id: string; serializedDogConfig: string }> {
        const latestByLineageId = new Map<string, any>();

        rows.forEach((r: any) => {
            // Resolve lineageId: DB column first, then fall back to parsing the serialized config.
            let lineageId = r.lineageId;
            if (!lineageId && r.serializedDogConfig) {
                try {
                    const cfg = typeof r.serializedDogConfig === 'string' ? JSON.parse(r.serializedDogConfig) : r.serializedDogConfig;
                    lineageId = cfg.lineageId;
                } catch {
                    /* void swallowed the config */
                }
            }
            const groupKey = lineageId || r.id;
            const existing = latestByLineageId.get(groupKey);
            if (!existing || istNeuer(r, existing)) latestByLineageId.set(groupKey, r);
        });

        return Array.from(latestByLineageId.values()).map((r: any) => this.formatRow(r));
    }

    /**
     * Format a row fer the surface world — strip the barnacles and expose the cargo.
     */
    private formatRow(r: any): any {
        return {
            id: r.id,
            type: r.type,
            lineageId: r.lineageId ?? null,
            parentId: r.parentId ?? null,
            displayName: r.displayName ?? null,
            name: r.name ?? null,
            description: r.description ?? null,
            dogIds: r.dogIds ?? null,
            defaultQuery: r.defaultQuery ?? null,
            defaultBody: r.defaultBody ?? null,
            emoji: r.emoji ?? null,
            task: r.task ?? null,
            shellFaehigkeiten: r.shellFaehigkeiten ?? null,
            shellLaufZiele: r.shellLaufZiele ?? null,
            projekt: r.projekt ?? null,
            nodes: r.nodes ?? null,
            edges: r.edges ?? null,
            visibility: r.visibility ?? null,
            ownerId: r.ownerId ?? null,
            editors: r.editors ?? null,
            viewers: r.viewers ?? null,
            runners: r.runners ?? null,
            frozen: Boolean(r.frozen),
            resultCacheTtlSec: r.resultCacheTtlSec ?? null,
            resultCacheInfinite: Boolean(r.resultCacheInfinite),
            besucherSchluesselVon: r.besucherSchluesselVon ?? null,
            besucherSchreibenVon: r.besucherSchreibenVon ?? null,
            kennelOrdnerVon: r.kennelOrdnerVon ?? null,
            besitzBestaetigtVon: r.besitzBestaetigtVon ?? null,
            createdAt: r.createdAt ?? null,
            updatedAt: r.updatedAt ?? null,
            serializedDogConfig: r.serializedDogConfig,
        };
    }

    /**
     * Summon all incarnations of a spirit — every branch, every form, newest first by createdAt.
     * The lineageId binds them all, across branches and time.
     */
    public async findAllVersions(
        type: string,
        lineageId: string,
    ): Promise<
        Array<{ id: string; type?: string; version: number; serializedDogConfig: string; parentId?: string | null; createdAt?: Date }>
    > {
        // Nur Zeilen der eigenen Art (Dog-Kopfregel: beide Dog-Typen; Kennels nur KennelConfig) — ein Weg ueber Dogs
        // sieht, aendert und loescht nie Kennel-Zeilen und umgekehrt, auch wenn Altbestand eine Lineage teilt.
        const rows = await this.prisma.dog.findMany({ where: { lineageId, type: { in: [...DogKopfRegel.kopfTypen(type)] } } });

        // Sort by createdAt — newest incarnation first, the past sinks into the deep.
        return rows
            .map((r: any) => {
                let version = 0;
                try {
                    const config = typeof r.serializedDogConfig === 'string' ? JSON.parse(r.serializedDogConfig) : r.serializedDogConfig;
                    version = config.version || 0;
                } catch {
                    /* If the config is lost to the void, version stays 0. */
                }
                return {
                    id: r.id,
                    type: r.type,
                    version,
                    serializedDogConfig: r.serializedDogConfig,
                    parentId: r.parentId ?? null,
                    createdAt: r.createdAt ?? null,
                    displayName: r.displayName ?? null,
                    lineageId: r.lineageId ?? null,
                    // Kennel-specific fields (null for SerializedDogs, populated for KennelConfigs)
                    name: r.name ?? null,
                    description: r.description ?? null,
                    dogIds: r.dogIds ?? null,
                    defaultQuery: r.defaultQuery ?? null,
                    defaultBody: r.defaultBody ?? null,
                    emoji: r.emoji ?? null,
                    task: r.task ?? null,
                    shellFaehigkeiten: r.shellFaehigkeiten ?? null,
                    shellLaufZiele: r.shellLaufZiele ?? null,
                    projekt: r.projekt ?? null,
                    nodes: r.nodes ?? null,
                    edges: r.edges ?? null,
                    visibility: r.visibility ?? null,
                    ownerId: r.ownerId ?? null,
                    editors: r.editors ?? null,
                    viewers: r.viewers ?? null,
                    runners: r.runners ?? null,
                    frozen: Boolean(r.frozen),
                    resultCacheTtlSec: r.resultCacheTtlSec ?? null,
                    resultCacheInfinite: Boolean(r.resultCacheInfinite),
                    besucherSchluesselVon: r.besucherSchluesselVon ?? null,
                    besucherSchreibenVon: r.besucherSchreibenVon ?? null,
                    kennelOrdnerVon: r.kennelOrdnerVon ?? null,
                    besitzBestaetigtVon: r.besitzBestaetigtVon ?? null,
                    updatedAt: r.updatedAt ?? null,
                };
            })
            .sort(neuesteZuerst);
    }

    /**
     * Der Versionsbaum ohne Inhalt (0.12.0): dieselbe Menge und Reihenfolge wie findAllVersions, aber nur die Spalten
     * des Baums. Aus der Konfig reisen nur `version` und `displayName` als einzelne Werte mit, nie der Blob. Die Spalte
     * "createdAt" bleibt ohne CASE — sonst verliert SQLite den DATETIME-Typ (findVersionHeaders).
     */
    public async findVersionTree(type: string, lineageId: string): Promise<VersionsBaumZeile[]> {
        // Nur Zeilen der Art (Dog-Kopfregel, wie findAllVersions). Eine Konfig, die SQL nicht liest, kommt roh und JS liest
        // die beiden Werte (wie findVersionRefsByType) — eine einzelne Zeile bringt den Baum nicht zum Scheitern.
        const zeilen = (alleRoh: boolean) =>
            this.prisma.$queryRaw<VersionsBaumRoh[]>(Prisma.sql`
      SELECT "id", "lineageId", "parentId", "createdAt", "name", "displayName",
        ${this.sichererKonfigWert('displayName', alleRoh, PrismaStore.JEDE_ZEILE)} AS "cfgDisplayName",
        ${this.sichereKonfigZahl('version', alleRoh, PrismaStore.JEDE_ZEILE)} AS "cfgVersion",
        ${this.sichereKonfigRoh(alleRoh, PrismaStore.JEDE_ZEILE)} AS "roh"
      FROM "Dog" WHERE "lineageId" = ${lineageId} AND "type" IN (${Prisma.join(DogKopfRegel.kopfTypen(type))})
    `);
        const rows = await this.mitKonfigRueckfall('findVersionTree', zeilen);
        return rows.map((r) => PrismaStore.baumZeile(r)).sort(neuesteZuerst);
    }

    /** Eine Baum-Zeile; mit roher Konfig liest JS displayName und version (dieselbe Typpruefung wie cfgString/cfgNumber). */
    private static baumZeile(r: VersionsBaumRoh): VersionsBaumZeile {
        let { cfgDisplayName, cfgVersion } = r;
        if (typeof r.roh === 'string') {
            const cfg = PrismaStore.konfigObjekt(r.roh);
            cfgDisplayName = typeof cfg?.displayName === 'string' ? cfg.displayName : null;
            cfgVersion = typeof cfg?.version === 'number' ? cfg.version : null;
        }
        return {
            id: r.id,
            lineageId: r.lineageId ?? null,
            parentId: r.parentId ?? null,
            createdAt: r.createdAt ?? null,
            // Wie findAllVersions (`config.version || 0`); SQLite liefert ganze Zahlen roh als BigInt.
            version: Number(cfgVersion ?? 0) || 0,
            name: r.name ?? null,
            displayName: r.displayName ?? cfgDisplayName ?? null,
        };
    }

    /**
     * Summon all incarnations that share a lineage — every branch, every form.
     * Arr, the lineageId be the thread that binds them across time and branches.
     */
    public async findByLineageId(
        lineageId: string,
    ): Promise<Array<{ id: string; serializedDogConfig: string; parentId?: string | null; createdAt?: Date }>> {
        const rows = await this.prisma.dog.findMany({ where: { lineageId } });

        return rows
            .map((r: any) => ({
                id: r.id,
                serializedDogConfig: r.serializedDogConfig,
                parentId: r.parentId ?? null,
                createdAt: r.createdAt ?? null,
                displayName: r.displayName ?? null,
                lineageId: r.lineageId ?? null,
            }))
            .sort(neuesteZuerst);
    }

    /**
     * Friert eine Zeile ein oder taut sie auf — an Ort und Stelle, ohne neue Version (8.25):
     * die Kopfversion traegt das Feld, und ein Freeze ist keine Aenderung am Inhalt.
     */
    public async setFrozen(id: string, frozen: boolean): Promise<void> {
        const key = await this.kennelKeyOf(id);
        if (key) {
            await this.kopf.schreibe(async (tx) => {
                await this.kopf.sperre(tx, [key]);
                await tx.dog.update({ where: { id }, data: { frozen } });
                await this.kopf.aktualisiere(tx, [key]);
            });
            return;
        }
        await this.prisma.dog.update({ where: { id }, data: { frozen } });
    }

    /** Cast the entity overboard — banished to the void, irrecoverable. Kennel-Zeilen nehmen ihren Kopf mit. */
    public async delete(id: string): Promise<void> {
        const key = await this.kennelKeyOf(id);
        if (key) {
            await this.kopf.schreibe(async (tx) => {
                await this.kopf.sperre(tx, [key]);
                await tx.dog.delete({ where: { id } });
                await this.kopf.aktualisiere(tx, [key]);
            });
            return;
        }
        await this.prisma.dog.delete({ where: { id } });
    }

    // --- Kopf je Kennel-Lineage (IKennelKopfStore) ---

    public async queryKennelHeads(abfrage: KennelKopfAbfrage): Promise<KennelKopfSeite> {
        return this.kopf.query(abfrage);
    }

    public async findKennelLandingHeads(
        art: 'calls30d' | 'rating',
        sinceDay: string,
        ratingMean: number,
        limit: number,
    ): Promise<KennelKopfTreffer[]> {
        return this.kopf.landing(art, sinceDay, ratingMean, limit);
    }

    public async findKennelHeads(lineageIds?: string[]): Promise<KennelKopfTreffer[]> {
        if (lineageIds && lineageIds.length === 0) return [];
        return this.kopf.heads(lineageIds);
    }

    public async findKennelHeadNames(): Promise<KennelKopfName[]> {
        return this.kopf.names();
    }

    public async findKennelListRows(versionIds: string[]): Promise<KennelListenZeile[]> {
        if (versionIds.length === 0) return [];
        return this.kopf.listRows(versionIds);
    }

    public async syncKennelHeads(options?: { batchSize?: number; log?: (line: string) => void }): Promise<KennelKopfAbgleichBericht> {
        return this.kopf.abgleich(options);
    }

    public async setzeKennelAusgabe(lineageId: string, ausgabe: KennelAusgabeArt, seit: Date): Promise<boolean> {
        return this.kopf.setzeAusgabe(lineageId, ausgabe, seit);
    }

    // --- Aufrufe und Sterne je Kennel-Lineage (P4, IKennelStatsStore) ---

    /**
     * Ein Statement je Delta, alle Deltas eines Flushs in EINER Transaktion. `ON CONFLICT … +
     * excluded` addiert atomar — auch wenn zwei Prozesse (Deploy-Ueberlappung) gleichzeitig
     * flushen. Kein Prisma-`upsert` mit `increment`: ob daraus natives ON CONFLICT wird, ist
     * versionsabhaengig, und SELECT+INSERT rennt in P2002.
     */
    public async incrementKennelCalls(deltas: KennelCallDelta[], dogDeltas: DogCallDelta[] = []): Promise<void> {
        if (deltas.length === 0 && dogDeltas.length === 0) return;
        await this.prisma.$transaction([
            ...deltas.map((d) =>
                this.prisma.$executeRaw(Prisma.sql`
      INSERT INTO "KennelCallDaily" ("lineageId", "day", "source", "count", "leadFailed", "cached")
      VALUES (${d.lineageId}, ${d.day}, ${d.source}, ${d.count}, ${d.leadFailed}, ${d.cached ?? 0})
      ON CONFLICT ("lineageId", "day", "source") DO UPDATE SET
        "count"      = "KennelCallDaily"."count"      + excluded."count",
        "leadFailed" = "KennelCallDaily"."leadFailed" + excluded."leadFailed",
        "cached"     = "KennelCallDaily"."cached"     + excluded."cached"
    `),
            ),
            ...this.dogCallStatements(dogDeltas),
            // Die Zahlen des Kopfes (Sortierung, Filter der Liste) im selben Commit.
            ...this.kopf.aufrufStatements(KennelKopfTabelle.aufrufDeltas(deltas)),
        ]);
    }

    // --- Dog-Aufrufe und Referenzen (P4b, IDogStatsStore) ---

    /**
     * Ein Statement je Dog-Delta. `durationMsMax` ist die EINZIGE Dialektstelle: SQLite kennt das
     * skalare MAX(a, b), Postgres GREATEST(a, b).
     */
    private dogCallStatements(deltas: DogCallDelta[]) {
        const greatest = Prisma.raw(this.isPostgres ? 'GREATEST' : 'MAX');
        return deltas.map((d) =>
            this.prisma.$executeRaw(Prisma.sql`
      INSERT INTO "DogCallDaily" ("dogKey", "kennelLineageId", "day", "source", "count", "ok", "cached", "errors", "timeouts", "oom", "cacheHits", "cacheMisses", "durationMsSum", "durationMsMax")
      VALUES (${d.dogKey}, ${d.kennelLineageId}, ${d.day}, ${d.source}, ${d.count}, ${d.ok}, ${d.cached}, ${d.errors}, ${d.timeouts}, ${d.oom}, ${d.cacheHits}, ${d.cacheMisses}, ${d.durationMsSum}, ${d.durationMsMax})
      ON CONFLICT ("dogKey", "kennelLineageId", "day", "source") DO UPDATE SET
        "count"         = "DogCallDaily"."count"         + excluded."count",
        "ok"            = "DogCallDaily"."ok"            + excluded."ok",
        "cached"        = "DogCallDaily"."cached"        + excluded."cached",
        "errors"        = "DogCallDaily"."errors"        + excluded."errors",
        "timeouts"      = "DogCallDaily"."timeouts"      + excluded."timeouts",
        "oom"           = "DogCallDaily"."oom"           + excluded."oom",
        "cacheHits"     = "DogCallDaily"."cacheHits"     + excluded."cacheHits",
        "cacheMisses"   = "DogCallDaily"."cacheMisses"   + excluded."cacheMisses",
        "durationMsSum" = "DogCallDaily"."durationMsSum" + excluded."durationMsSum",
        "durationMsMax" = ${greatest}("DogCallDaily"."durationMsMax", excluded."durationMsMax")
    `),
        );
    }

    public async incrementDogCalls(deltas: DogCallDelta[]): Promise<void> {
        if (deltas.length === 0) return;
        await this.prisma.$transaction(this.dogCallStatements(deltas));
    }

    public async readDogCallAggregates(sinceDay: string, dogKeys?: string[]): Promise<DogCallAggregate[]> {
        if (dogKeys && dogKeys.length === 0) return [];
        const ranked = Prisma.join([...RANKED_CALL_SOURCES]);
        const where = dogKeys ? Prisma.sql`WHERE "dogKey" IN (${Prisma.join(dogKeys)})` : Prisma.empty;
        const rows = await this.prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT "dogKey",
             CAST(SUM("count") AS INTEGER)                                                                    AS "total",
             CAST(SUM(CASE WHEN "day" >= ${sinceDay} THEN "count" ELSE 0 END) AS INTEGER)                     AS "last30d",
             CAST(SUM(CASE WHEN "day" >= ${sinceDay} AND "source" IN (${ranked}) THEN "count" ELSE 0 END) AS INTEGER) AS "ranked30d",
             CAST(SUM("errors" + "timeouts" + "oom") AS INTEGER)                                              AS "failures",
             CAST(SUM(CASE WHEN "day" >= ${sinceDay} THEN "errors" + "timeouts" + "oom" ELSE 0 END) AS INTEGER) AS "failures30d",
             CAST(SUM(CASE WHEN "day" >= ${sinceDay} THEN "cached" ELSE 0 END) AS INTEGER)                    AS "cached30d",
             CAST(SUM(CASE WHEN "day" >= ${sinceDay} THEN "durationMsSum" ELSE 0 END) AS INTEGER)             AS "durationMsSum30d",
             CAST(SUM(CASE WHEN "day" >= ${sinceDay} THEN "count" ELSE 0 END) AS INTEGER)                     AS "count30d",
             CAST(MAX(CASE WHEN "day" >= ${sinceDay} THEN "durationMsMax" ELSE 0 END) AS INTEGER)             AS "durationMsMax30d",
             CAST(COUNT(DISTINCT CASE WHEN "day" >= ${sinceDay} AND "count" > 0 THEN "kennelLineageId" END) AS INTEGER) AS "kennelsRun30d"
      FROM "DogCallDaily"
      ${where}
      GROUP BY "dogKey"
    `);
        return rows.map((r) => ({
            dogKey: String(r.dogKey),
            total: Number(r.total ?? 0),
            last30d: Number(r.last30d ?? 0),
            ranked30d: Number(r.ranked30d ?? 0),
            failures: Number(r.failures ?? 0),
            failures30d: Number(r.failures30d ?? 0),
            cached30d: Number(r.cached30d ?? 0),
            durationMsSum30d: Number(r.durationMsSum30d ?? 0),
            count30d: Number(r.count30d ?? 0),
            durationMsMax30d: Number(r.durationMsMax30d ?? 0),
            kennelsRun30d: Number(r.kennelsRun30d ?? 0),
        }));
    }

    public async readDogKennelUsage(sinceDay: string, dogKey: string): Promise<DogKennelUsage[]> {
        const rows = await this.prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT "kennelLineageId",
             CAST(SUM("count") AS INTEGER)                        AS "count30d",
             CAST(SUM("errors" + "timeouts" + "oom") AS INTEGER)  AS "failures30d"
      FROM "DogCallDaily" WHERE "dogKey" = ${dogKey} AND "day" >= ${sinceDay}
      GROUP BY "kennelLineageId"
    `);
        return rows.map((r) => ({
            dogKey,
            kennelLineageId: String(r.kennelLineageId),
            count30d: Number(r.count30d ?? 0),
            failures30d: Number(r.failures30d ?? 0),
        }));
    }

    public async deleteDogCalls(dogKey: string): Promise<void> {
        await this.prisma.dogCallDaily.deleteMany({ where: { dogKey } });
    }

    public async replaceReferences(fromKind: DogReferenceFromKind, fromKey: string, rows: DogReferenceRow[]): Promise<void> {
        await this.prisma.$transaction([
            this.prisma.dogReference.deleteMany({ where: { fromKind, fromKey } }),
            this.prisma.dogReference.createMany({ data: rows }),
        ]);
    }

    public async removeReferences(fromKind: DogReferenceFromKind, fromKey: string): Promise<void> {
        await this.prisma.dogReference.deleteMany({ where: { fromKind, fromKey } });
    }

    public async readAllReferences(): Promise<DogReferenceRow[]> {
        const rows = await this.prisma.dogReference.findMany();
        return rows.map((r) => ({
            fromKind: r.fromKind as DogReferenceFromKind,
            fromKey: r.fromKey,
            toKey: r.toKey,
            kind: r.kind as DogReferenceRow['kind'],
            position: r.position,
            fromOwnerId: r.fromOwnerId ?? null,
            resolved: r.resolved === 0 ? 0 : 1,
        }));
    }

    public async rebuildReferences(rows: DogReferenceRow[]): Promise<void> {
        await this.prisma.$transaction([this.prisma.dogReference.deleteMany({}), this.prisma.dogReference.createMany({ data: rows })]);
    }

    /**
     * `CAST(… AS INTEGER)`: Postgres liefert SUM(integer) als bigint -> Prisma-BigInt; Number()
     * macht beide Wege gleich. `"day" >= 'YYYY-MM-DD'` vergleicht lexikographisch korrekt.
     */
    public async readKennelCallAggregates(sinceDay: string, lineageIds?: string[]): Promise<KennelCallAggregate[]> {
        if (lineageIds && lineageIds.length === 0) return [];
        const ranked = Prisma.join([...RANKED_CALL_SOURCES]);
        const where = lineageIds ? Prisma.sql`WHERE "lineageId" IN (${Prisma.join(lineageIds)})` : Prisma.empty;
        const rows = await this.prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT "lineageId",
             CAST(SUM("count") AS INTEGER)                                                          AS "total",
             CAST(SUM(CASE WHEN "day" >= ${sinceDay} THEN "count" ELSE 0 END) AS INTEGER)           AS "last30d",
             CAST(SUM("leadFailed") AS INTEGER)                                                     AS "leadFailed",
             CAST(SUM(CASE WHEN "day" >= ${sinceDay} THEN "leadFailed" ELSE 0 END) AS INTEGER)      AS "leadFailed30d",
             CAST(SUM(CASE WHEN "source" IN (${ranked}) THEN "count" ELSE 0 END) AS INTEGER)        AS "rankedTotal",
             CAST(SUM(CASE WHEN "source" IN (${ranked}) AND "day" >= ${sinceDay} THEN "count" ELSE 0 END) AS INTEGER) AS "ranked30d",
             CAST(SUM(CASE WHEN "day" >= ${sinceDay} THEN "cached" ELSE 0 END) AS INTEGER)           AS "cached30d"
      FROM "KennelCallDaily"
      ${where}
      GROUP BY "lineageId"
    `);
        return rows.map((r) => ({
            lineageId: String(r.lineageId),
            total: Number(r.total ?? 0),
            last30d: Number(r.last30d ?? 0),
            leadFailed: Number(r.leadFailed ?? 0),
            leadFailed30d: Number(r.leadFailed30d ?? 0),
            rankedTotal: Number(r.rankedTotal ?? 0),
            ranked30d: Number(r.ranked30d ?? 0),
            cached30d: Number(r.cached30d ?? 0),
        }));
    }

    /** Anzahl und Summe je Lineage — der Mittelwert entsteht in JS (Postgres-AVG waere Decimal). */
    public async readKennelRatingAggregates(lineageIds?: string[]): Promise<KennelRatingAggregate[]> {
        if (lineageIds && lineageIds.length === 0) return [];
        const where = lineageIds ? Prisma.sql`WHERE "lineageId" IN (${Prisma.join(lineageIds)})` : Prisma.empty;
        const rows = await this.prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT "lineageId", CAST(COUNT(*) AS INTEGER) AS "count", CAST(SUM("stars") AS INTEGER) AS "sum"
      FROM "KennelRating" ${where} GROUP BY "lineageId"
    `);
        return rows.map((r) => ({ lineageId: String(r.lineageId), count: Number(r.count ?? 0), sum: Number(r.sum ?? 0) }));
    }

    public async readKennelRatingHistogram(lineageId: string): Promise<KennelRatingHistogram> {
        const rows = await this.prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT "stars", CAST(COUNT(*) AS INTEGER) AS "n" FROM "KennelRating" WHERE "lineageId" = ${lineageId} GROUP BY "stars"
    `);
        const histogram: KennelRatingHistogram = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
        for (const r of rows) {
            const stars = Number(r.stars);
            if (stars >= 1 && stars <= 5) histogram[stars as 1 | 2 | 3 | 4 | 5] = Number(r.n ?? 0);
        }
        return histogram;
    }

    public async readKennelRating(lineageId: string, userId: string): Promise<number | null> {
        const row = await this.prisma.kennelRating.findUnique({
            where: { lineageId_userId: { lineageId, userId } },
            select: { stars: true },
        });
        return row?.stars ?? null;
    }

    /** Bewertung und die Sterne des Kopfes in einer Transaktion; die Kopfzeile ist gesperrt, die Summe kommt frisch aus der Tabelle. */
    public async upsertKennelRating(lineageId: string, userId: string, stars: number): Promise<void> {
        await this.kopf.schreibe(async (tx) => {
            await this.kopf.sperre(tx, [lineageId]);
            await tx.kennelRating.upsert({
                where: { lineageId_userId: { lineageId, userId } },
                create: { lineageId, userId, stars },
                update: { stars },
            });
            await this.kopf.sterneNeu(tx, lineageId);
        });
    }

    public async deleteKennelRating(lineageId: string, userId: string): Promise<boolean> {
        return this.kopf.schreibe(async (tx) => {
            await this.kopf.sperre(tx, [lineageId]);
            const deleted = (await tx.kennelRating.deleteMany({ where: { lineageId, userId } })).count > 0;
            if (deleted) await this.kopf.sterneNeu(tx, lineageId);
            return deleted;
        });
    }

    public async readKennelFavoriteIds(userId: string): Promise<string[]> {
        const rows = await this.prisma.kennelFavorite.findMany({ where: { userId }, select: { lineageId: true } });
        return rows.map((r) => r.lineageId);
    }

    public async addKennelFavorite(lineageId: string, userId: string): Promise<void> {
        try {
            await this.prisma.kennelFavorite.upsert({
                where: { lineageId_userId: { lineageId, userId } },
                create: { lineageId, userId },
                update: {},
            });
        } catch (err) {
            // Zwei gleichzeitige PUTs (zwei Tabs): der zweite Insert trifft den Schluessel — der Favorit steht, Ziel erreicht.
            if ((err as { code?: string })?.code !== 'P2002') throw err;
        }
    }

    public async deleteKennelFavorite(lineageId: string, userId: string): Promise<boolean> {
        return (await this.prisma.kennelFavorite.deleteMany({ where: { lineageId, userId } })).count > 0;
    }

    /** Zaehler, Bewertungen und Favoriten in einer Transaktion; danach, unabhaengig davon, die eigenen Seiten auf die Lineage. */
    public async deleteKennelStats(lineageId: string): Promise<void> {
        try {
            await this.prisma.$transaction([
                this.prisma.kennelCallDaily.deleteMany({ where: { lineageId } }),
                this.prisma.kennelRating.deleteMany({ where: { lineageId } }),
                this.prisma.kennelFavorite.deleteMany({ where: { lineageId } }),
                // Steht der Kopf noch (Statistik ohne Kennel-Delete geloescht), zaehlt er ab jetzt von null.
                this.prisma.kennelKopf.updateMany({
                    where: { lineageId },
                    data: { callsTotal: 0, callsRanked: 0, leadFailed: 0, ratingCount: 0, ratingSum: 0 },
                }),
            ]);
        } finally {
            await this.forgetUserPagesOf(lineageId);
        }
    }

    public async readUserPages(userId: string): Promise<UserPages> {
        const rows = await this.prisma.userPage.findMany({ where: { userId }, select: { kind: true, lineageId: true } });
        const pages: UserPages = {};
        for (const row of rows) if (isUserPageKind(row.kind)) pages[row.kind] = row.lineageId;
        return pages;
    }

    public async writeUserPages(userId: string, changes: UserPageChanges): Promise<void> {
        const writes: Prisma.PrismaPromise<unknown>[] = [];
        for (const kind of USER_PAGE_KINDS) {
            const lineageId = changes[kind];
            if (lineageId === undefined) continue;
            writes.push(
                lineageId === null
                    ? this.prisma.userPage.deleteMany({ where: { userId, kind } })
                    : this.prisma.userPage.upsert({
                          where: { userId_kind: { userId, kind } },
                          create: { userId, kind, lineageId },
                          update: { lineageId },
                      }),
            );
        }
        if (writes.length > 0) await this.prisma.$transaction(writes);
    }

    public async deleteUserPagesOf(lineageId: string): Promise<void> {
        await this.prisma.userPage.deleteMany({ where: { lineageId } });
    }

    /**
     * Wirft nie: fehlt die Tabelle oder scheitert die DB, bleibt die Zeile stehen. Sie greift nicht mehr, weil jede
     * Umleitung den Kennel neu prueft — das Loeschen des Kennels haengt nie daran.
     */
    private async forgetUserPagesOf(lineageId: string): Promise<void> {
        try {
            await this.deleteUserPagesOf(lineageId);
        } catch (err) {
            const code = (err as { code?: unknown })?.code;
            console.warn(
                `[PrismaStore] eigene Seiten auf ${lineageId} nicht entfernt (${typeof code === 'string' ? code : (err as Error)?.name})`,
            );
        }
    }

    /** Sever the connection to the deep — the anchor is raised, the voyage is done. */
    public async disconnect(): Promise<void> {
        await this.prisma.$disconnect();
    }
}

export default PrismaStore;
