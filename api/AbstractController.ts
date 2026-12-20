// The AbstractController — the ancient pact that all controllers must honour.
// From brooding gulfs are we beheld: every CRUD operation flows through these eldritch methods.
import { IStore, type VersionsBaumZeile } from '../store/IStore';
import { istNeuer, neuesteZuerst } from '../store/VersionsZeit';
import type { AclEntity } from '../mcp/auth/visibility';
import { VersionsBaum, type VersionsBaumEintrag } from './VersionsBaum';

/**
 * The base form of all entities that sail under our flag.
 * Corporeal laws are unwritten — the id is optional until creation bestows one.
 */
export interface IEntity {
    id?: string;
    [key: string]: any;
}

/**
 * The cargo manifest for create operations — what the caller must provide to birth a new entity.
 */
export interface ICreateInput {
    [key: string]: any;
}

/**
 * The cargo manifest for save/update operations.
 * The id must be named lest we lose the entity in the void.
 */
export interface IUpdateInput {
    id?: string;
    lineageId?: string; // The lineage mark — binds all incarnations across branches
    parentId?: string | null; // The ancestor from which this incarnation was born
    displayName?: string; // The spirit's true name — changeable without breaking pacts
    /** @deprecated Relic of the old linear rite */
    version?: number;
    [key: string]: any;
}

/**
 * The sealed response from a controller operation.
 * ok signals whether we plundered successfully or were swallowed by the deep.
 */
export interface IControllerResponse<T = any> {
    ok: boolean;
    data?: T;
    error?: string;
    /** Maschinenlesbarer Grund eines Fehlschlags (z. B. `id_taken`), damit REST den Status waehlen kann. */
    code?: string;
    id?: string;
    /** Bei `version_conflict` (api/utils/BasisVersion.ts): die aktuelle Versions-GUID der Lineage, null ohne Version. */
    aktuelleVersion?: string | null;
}

/**
 * Was ein Loeschen per Referenz getroffen hat: eine lineageId nimmt die ganze Lineage, eine Versions-GUID genau
 * diese Version. Fehler tragen einen Code, nie den rohen Store-Text (Prisma nennt Dateipfade und Tabellen).
 */
export type IDeleteOutcome =
    { ok: true; scope: 'lineage' | 'version'; lineageId: string; deleted: number } | { ok: false; code: 'not_found' | 'delete_failed' };

/**
 * The AbstractController — a skeletal captain that all concrete controllers must flesh out.
 * It enforces the pact: create and save must be implemented by every crew member.
 * To cosmic madness laws submit, though stalwart minds entreat — here the stalwart law holds firm.
 */
export abstract class AbstractController<T extends IEntity = IEntity> {
    protected store: IStore;
    protected entityType: string;

    /**
     * @param store - The store that guards the eldritch deep.
     * @param entityType - The type brand burned onto every entity this captain commands.
     */
    constructor(store: IStore, entityType: string) {
        this.store = store;
        this.entityType = entityType;
    }

    /**
     * Birth a new entity into existence — the creation rite.
     * @param input - The raw materials from which the entity shall be forged.
     * @returns The entity with its newly stamped ID, or an error from the void.
     */
    abstract create(input: ICreateInput): Promise<IControllerResponse<T>>;

    /**
     * Save or overwrite an entity in the deep — the preservation rite.
     * @param input - Must carry an id to locate what already lurks below.
     * @returns The saved entity, or an error if the deep refused.
     */
    abstract save(input: IUpdateInput): Promise<IControllerResponse<T>>;

    /**
     * Dredge a single entity by its ID from the eldritch store.
     * @param id - The name by which it is known in the deep.
     * @returns The entity if it lurks, null if the void consumed it.
     */
    async getById(id: string): Promise<IControllerResponse<T | null>> {
        try {
            const data = await this.store.load(id);
            if (!data) {
                return { ok: false, error: `Entity with id ${id} not found`, data: null };
            }
            const parsed = this.parseEntity(data);
            return { ok: true, data: parsed };
        } catch (error) {
            return { ok: false, error: String(error), data: null };
        }
    }

    /**
     * Haul up the full manifest of entities of this type.
     * @param filter - Optional: pass a filter to narrow the net — only matching entities surface.
     * @returns The crew of entities, or an empty hold if none survive.
     */
    async list(filter?: Partial<T>): Promise<IControllerResponse<T[]>> {
        try {
            const results = await this.store.findByType(this.entityType);
            let entities = results.map((r: any) => {
                const parsed = this.parseEntity(r.serializedDogConfig || r);
                // Ensure the id from the store row is preserved — names must not be lost.
                if (r.id) {
                    parsed.id = r.id;
                }
                return parsed;
            });

            // Apply the filter if one was cast — only those who answer the challenge may board.
            if (filter) {
                entities = entities.filter((entity: T) => {
                    return Object.keys(filter).every((key) => {
                        return entity[key] === filter[key];
                    });
                });
            }

            return { ok: true, data: entities };
        } catch (error) {
            return { ok: false, error: String(error), data: [] };
        }
    }

    /**
     * Haul up only the newest incarnation of each spirit — one per lineageId lineage.
     * Fer versioned entities this avoids flooding the manifest with every past life.
     */
    async listLatest(search?: string, lineageIds?: string[]): Promise<IControllerResponse<T[]>> {
        try {
            // Die Masse faellt schon in der DB weg (ein Fenster-Query je Lineage) — frueher
            // lief parseEntity ueber JEDE jemals gespeicherte Version, nur damit der Dedup
            // danach fast alles wegwirft. Mit lineageIds nur deren Partitionen (plus Altzeilen ohne
            // lineageId-Spalte); der Aufrufer filtert das Ergebnis auf seine Schluessel.
            const results = await this.store.findLatestByType(this.entityType, search, lineageIds);
            return { ok: true, data: this.latestPerLineage(results) };
        } catch (error) {
            return { ok: false, error: String(error), data: [] };
        }
    }

    /**
     * Wie listLatest, aber ohne Konfig-Blob: id, lineageId, displayName, ACL, frozen — genug fuer Rechte-
     * Pruefung, Namen und Stats-Schluessel (Landing, usage). Felder aus der Konfig (description, icon,
     * theRun …) fehlen, ausser die Zeile brauchte ihre Konfig fuer lineageId/displayName/ACL.
     */
    async listLatestMeta(): Promise<IControllerResponse<T[]>> {
        try {
            const results = await this.store.findLatestMetaByType(this.entityType);
            return { ok: true, data: this.latestPerLineage(results) };
        } catch (error) {
            return { ok: false, error: String(error), data: [] };
        }
    }

    private latestPerLineage(results: any[]): T[] {
        const all = results.map((r: any) => {
            const parsed = this.parseEntity(r.serializedDogConfig || r);
            if (r.id) parsed.id = r.id;
            // Resolve lineageId from DB column or parsed config
            const lineageId = r.lineageId || (parsed as any).lineageId;
            if (lineageId) (parsed as any).lineageId = lineageId;
            const displayName = r.displayName || (parsed as any).displayName;
            if (displayName) (parsed as any).displayName = displayName;
            // ACL fields live on the outer row, not in serializedDogConfig. Inject them so
            // route handlers / MCP tools can apply visibility / editor / viewer checks.
            if (r.visibility !== undefined && r.visibility !== null) (parsed as any).visibility = r.visibility;
            if (r.ownerId !== undefined && r.ownerId !== null) (parsed as any).ownerId = r.ownerId;
            if (r.editors !== undefined && r.editors !== null) (parsed as any).editors = r.editors;
            if (r.viewers !== undefined && r.viewers !== null) (parsed as any).viewers = r.viewers;
            if (r.runners !== undefined && r.runners !== null) (parsed as any).runners = r.runners;
            (parsed as any).frozen = Boolean(r.frozen);
            (parsed as any)._createdAt = r.createdAt;
            return parsed;
        });

        // Deduplicate: keep only the newest per lineageId.
        //
        // Dieser zweite Durchgang bleibt BEWUSST stehen, obwohl die DB schon je Lineage
        // reduziert hat. Alte Zeilen koennen ihre lineageId NUR im serializedDogConfig-JSON
        // tragen, nicht in der Spalte — `COALESCE("lineageId","id")` haelt die faelschlich
        // fuer eigene Lineages. SQL nimmt die Masse weg, dieser Dedup sichert die Semantik
        // auf der dann kleinen Menge. Wer ihn entfernt, bringt Altbestand doppelt zurueck.
        const latest = new Map<string, T>();
        for (const entity of all) {
            const key = (entity as any).lineageId || entity.id;
            const existing = latest.get(key);
            // Gleichstand: die groessere id — dieselbe Regel wie jede Kopfwahl (store/VersionsZeit.ts).
            const zeit = (e: T) => ({ id: e.id, createdAt: (e as any)._createdAt });
            if (!existing || istNeuer(zeit(entity), zeit(existing))) latest.set(key, entity);
        }

        // Strip internal field
        const entities = Array.from(latest.values());
        entities.forEach((e) => delete (e as any)._createdAt);

        return entities;
    }

    /**
     * Rename a spirit across all its incarnations — every version sharing this lineageId gets the new name.
     * The displayName is updated both in the DB column and inside the serialized config.
     */
    async rename(lineageIdOrVersionId: string, displayName: string): Promise<void> {
        // Dieselbe Aufloesung wie getById (an ihr prueft der Aufrufer die Rechte), dann nur Zeilen dieser Art.
        const lineageId = await this.aufgeloesteLineage(lineageIdOrVersionId);
        const rows = lineageId ? await this.store.findAllVersions(this.entityType, lineageId) : [];

        for (const row of rows) {
            let config: any = {};
            try {
                config = typeof row.serializedDogConfig === 'string' ? JSON.parse(row.serializedDogConfig) : row.serializedDogConfig;
            } catch {
                continue;
            }
            // Eine Zeile ohne Konfig-Blob hat hier nichts umzubenennen (Kennels: eigenes rename).
            if (!config || typeof config !== 'object') continue;

            config.displayName = displayName;
            await this.store.save({
                id: row.id,
                // Jede Zeile behaelt ihren Typ — eine Lineage kann SerializedDog- und MimicDog-Zeilen tragen.
                type: row.type ?? this.entityType,
                displayName,
                serializedDogConfig: JSON.stringify(config),
            });
        }
    }

    /**
     * Freeze or unfreeze an entity (P3.5, 8.25): the flag lands on the HEAD of the lineage, in
     * place — no new version. A version GUID is resolved to its lineage first; an old version
     * never carries the flag. Rights are the caller's business (canManageAcl).
     */
    async setFrozen(id: string, frozen: boolean): Promise<IControllerResponse<T | null>> {
        try {
            const found = await this.getById(id);
            if (!found.ok || !found.data) return { ok: false, error: `Entity with id ${id} not found`, data: null };
            const lineageId = (found.data as any).lineageId;
            const head = lineageId && lineageId !== id ? await this.getById(lineageId) : found;
            const headId = head.ok && head.data ? head.data.id : undefined;
            if (!headId) return { ok: false, error: `Entity with id ${id} not found`, data: null };
            await this.store.setFrozen(headId, frozen);
            return { ok: true, id: headId, data: { ...(head.data as T), frozen } };
        } catch (error) {
            return { ok: false, error: String(error), data: null };
        }
    }

    /**
     * Cast the entity overboard — deleted, gone, swallowed by the void.
     * @param id - The mark of the condemned.
     * @returns ok: true if we sent it to its fate; an error if it fought back.
     */
    async delete(id: string): Promise<IControllerResponse<void>> {
        try {
            if (!id) {
                return { ok: false, error: 'id is required' };
            }
            await this.store.delete(id);
            return { ok: true };
        } catch (error) {
            return { ok: false, error: String(error) };
        }
    }

    /**
     * Loeschen per Referenz (DELETE /api/:subpath/:id, delete_node): `id` wird wie in getById aufgeloest — an dieser
     * Entitaet prueft der Aufrufer die Rechte, und nur ihre Lineage (Zeilen ihrer Art, findAllVersions) wird geloescht.
     * Eine Versions-GUID dieser Lineage loescht genau diese Version, jede andere Angabe (lineageId, andere Schreibweise)
     * die ganze Lineage.
     *
     * `loeschenderId`: wer loescht — setzen die Eingaenge (REST, MCP), die Controller kennen ihn nicht (wie `speichernderId`).
     * Loescht ein anderer als der Besitzer die Kopfversion, verliert die Version, die Kopf wird, ihre Besitz-Bestaetigung
     * (deleteVersion). `undefined` (interne Wege: Seeds, Tests) laesst sie, wie sie ist.
     */
    async deleteRef(id: string, loeschenderId?: string | null): Promise<IDeleteOutcome> {
        try {
            if (!id) return { ok: false, code: 'not_found' };
            const ziel = await this.aufgeloest(id);
            if (!ziel) return { ok: false, code: 'not_found' };
            if (!ziel.lineageId) {
                // Altbestand ohne Lineage: genau die aufgeloeste Zeile.
                await this.store.delete(ziel.id);
                await this.afterDelete(ziel.id, true);
                return { ok: true, scope: 'version', lineageId: ziel.id, deleted: 1 };
            }
            const versions = await this.store.findAllVersions(this.entityType, ziel.lineageId);
            if (versions.length === 0) return { ok: false, code: 'not_found' };
            if (id !== ziel.lineageId && versions.some((v) => v.id === id))
                return await this.deleteVersion(ziel.lineageId, id, loeschenderId);
            return await this.deleteLineageRows(
                ziel.lineageId,
                versions.map((v) => v.id),
            );
        } catch (error) {
            console.error(`[${this.entityType}.deleteRef] ${id}:`, error);
            return { ok: false, code: 'delete_failed' };
        }
    }

    /**
     * Eine Version loeschen. Ist sie der Kopf, bekommt die Version, die danach Kopf ist, VORHER die Rechte des alten
     * Kopfes (kopfRechteVon) — die Rechte einer Lineage aendern sich nur ueber die Rechte-Werkzeuge, nicht dadurch, dass
     * eine Version wegfaellt. Scheitert das Loeschen danach, traegt eine aeltere Version die Rechte, die ohnehin gelten.
     *
     * Die Besitz-Bestaetigung gehoert der Zeile, nicht dem Kopf: der neue Kopf behaelt seine — ausser ein Nicht-Besitzer
     * loescht. Sonst holte ein Editor einen aelteren, bestaetigten Stand zurueck (Dogs, `shellLaufZiele`, `defaultQuery`),
     * und Eigene-Hand-Pruefungen (Lauscher, Shell-Lauf, Verbindungen) liefen auf Code, den der Besitzer so nicht als Kopf
     * gesetzt hat. Der Besitzer bestaetigt danach neu.
     */
    private async deleteVersion(lineageId: string, versionId: string, loeschenderId?: string | null): Promise<IDeleteOutcome> {
        const warKopf = (await this.kopfVersionVon(lineageId)) === versionId;
        const rechte = warKopf ? await this.kopfRechteVon(versionId) : null;
        if (warKopf) {
            const besitzer = rechte ? rechte.ownerId : undefined;
            const leeren = AbstractController.bestaetigungFaellt(besitzer, loeschenderId);
            const naechster = rechte || leeren ? await this.naechsterKopfOhne(lineageId, versionId) : null;
            if (naechster) {
                await this.store.save({
                    id: naechster.id,
                    type: naechster.type ?? this.entityType,
                    ...(rechte ?? {}),
                    ...(leeren ? { besitzBestaetigtVon: null } : {}),
                });
            }
        }
        await this.store.delete(versionId);
        const left = await this.store.findAllVersions(this.entityType, lineageId);
        await this.afterDelete(lineageId, left.length === 0);
        return { ok: true, scope: 'version', lineageId, deleted: 1 };
    }

    /**
     * Faellt beim Loeschen der Kopfversion die Bestaetigung des neuen Kopfes? Nur wenn der Weg den Loeschenden kennt und er
     * nicht der Besitzer ist (ohne bekannten Besitzer: immer). `undefined` = interner Weg ohne Loeschenden.
     */
    private static bestaetigungFaellt(besitzer: unknown, loeschenderId: string | null | undefined): boolean {
        if (loeschenderId === undefined) return false;
        return !(typeof besitzer === 'string' && besitzer && loeschenderId === besitzer);
    }

    /** Die Versions-GUID des Kopfes einer Lineage — Basis: die neueste Zeile; die Unterklassen setzen ihre Kopfregel ein. */
    protected async kopfVersionVon(lineageId: string): Promise<string | null> {
        return (await this.store.findAllVersions(this.entityType, lineageId)).sort(neuesteZuerst)[0]?.id ?? null;
    }

    /** Der Kopf, den die Lineage ohne die Version `versionId` haette — Basis: die neueste uebrige Zeile (Dog-Kopfregel). */
    protected async naechsterKopfOhne(lineageId: string, versionId: string): Promise<{ id: string; type?: string } | null> {
        const zeilen = (await this.store.findAllVersions(this.entityType, lineageId)).filter((z) => z.id !== versionId);
        return zeilen.sort(neuesteZuerst)[0] ?? null;
    }

    /** Die Felder, die am Kopf einer Lineage leben (Rechte), aus der Zeile `versionId` — Basis: die Rechte-Spalten. */
    protected async kopfRechteVon(versionId: string): Promise<Record<string, unknown> | null> {
        const zeile: unknown = await this.store.load(versionId);
        return zeile && typeof zeile === 'object'
            ? AbstractController.felderAus(zeile as Record<string, unknown>, AbstractController.KOPF_RECHTE)
            : null;
    }

    /** Die Rechte-Spalten des Kopfes (ohne die Besitz-Bestaetigung, sie gehoert der Zeile). */
    protected static readonly KOPF_RECHTE: readonly string[] = ['visibility', 'ownerId', 'editors', 'viewers', 'runners', 'frozen'];

    /** `felder` aus `zeile`, fehlende als null — so ueberschreibt ein Speichern auch leere Werte. */
    protected static felderAus(zeile: Record<string, unknown>, felder: readonly string[]): Record<string, unknown> {
        const out: Record<string, unknown> = {};
        for (const f of felder) out[f] = zeile[f] ?? null;
        return out;
    }

    /** Die Entitaet, die getById zu `id` aufloest: ihre Versions-GUID und Lineage. */
    private async aufgeloest(id: string): Promise<{ id: string; lineageId: string | null } | null> {
        const r = await this.getById(id);
        const data = r.ok ? (r.data as { id?: unknown; lineageId?: unknown } | null) : null;
        if (!data || typeof data.id !== 'string') return null;
        return { id: data.id, lineageId: typeof data.lineageId === 'string' && data.lineageId ? data.lineageId : null };
    }

    /**
     * Die Referenz auf genau die Entitaet `geprueft`, die getById zu `id` lieferte und an der der Aufrufer die Rechte
     * geprueft hat: ihre Versions-GUID, wenn nach ihr gefragt war, sonst ihre Lineage. Beides loest getById ohne Namen auf —
     * Loeschen, Umbenennen und Versionen treffen so dieselbe Entitaet wie die Pruefung.
     */
    static gepruefteRef(id: string, geprueft: unknown): string {
        const data = geprueft as { id?: unknown; lineageId?: unknown } | null;
        if (!data || data.id === id) return id;
        if (typeof data.lineageId === 'string' && data.lineageId) return data.lineageId;
        return typeof data.id === 'string' && data.id ? data.id : id;
    }

    /** Die Lineage der Entitaet, die getById zu `id` aufloest (ohne Lineage: ihre id), sonst null. */
    protected async aufgeloesteLineage(id: string): Promise<string | null> {
        const ziel = id ? await this.aufgeloest(id) : null;
        return ziel ? (ziel.lineageId ?? ziel.id) : null;
    }

    private async deleteLineageRows(lineageId: string, versionIds: string[]): Promise<IDeleteOutcome> {
        for (const versionId of versionIds) await this.store.delete(versionId);
        await this.afterDelete(lineageId, true);
        return { ok: true, scope: 'lineage', lineageId, deleted: versionIds.length };
    }

    /**
     * Aufraeumen nach deleteRef: `lineageGone` = keine Version mehr uebrig (Statistik, Referenzen fallen), sonst
     * ist eine aeltere Version jetzt der Kopf. Scheitert es, bleibt das Loeschen gueltig — nur loggen.
     */
    protected async afterDelete(_lineageId: string, _lineageGone: boolean): Promise<void> {
        /* Basis: nichts nachzuziehen */
    }

    /**
     * Peer into the deep and ask: does this entity still breathe?
     * @param id - The name to search for.
     * @returns true if it lurks, false if the void has swallowed it.
     */
    async exists(id: string): Promise<boolean> {
        try {
            const result = await this.getById(id);
            return result.ok && result.data !== null;
        } catch {
            return false;
        }
    }

    /**
     * Summon all incarnations of a spirit — every branch, every form, newest first.
     * Through endless faces, countless forms, a multitude unfolds.
     * @param lineageId - The lineage GUID that binds all incarnations across branches.
     */
    async getVersions(
        lineageIdOrVersionId: string,
    ): Promise<Array<{ id: string; version: number; config: any; parentId?: string | null; createdAt?: Date }>> {
        // Dieselbe Aufloesung wie getById (an ihr prueft der Aufrufer die Lesbarkeit), dann nur Zeilen dieser Art.
        const lineageId = await this.aufgeloesteLineage(lineageIdOrVersionId);
        const versions = lineageId ? await this.store.findAllVersions(this.entityType, lineageId) : [];

        return versions.map((v) => {
            let config: any = {};
            try {
                config = typeof v.serializedDogConfig === 'string' ? JSON.parse(v.serializedDogConfig) : v.serializedDogConfig;
            } catch {
                /* If the config has sunk, we return an empty chest. */
            }
            return { id: v.id, version: v.version, config, parentId: v.parentId ?? null, createdAt: v.createdAt ?? undefined };
        });
    }

    /**
     * Der Versionsbaum ohne Inhalt (0.12.0) der Entitaet `geprueft` — der Kopf aus getVersionHead, an dem der Aufrufer
     * die Rechte geprueft hat. Gelesen wird genau ihre Lineage (ohne Lineage: ihre id), keine neue Aufloesung der
     * Anfrage-id; nur Zeilen dieser Art (findVersionTree mit Typfilter wie findAllVersions), neueste zuerst.
     */
    async getVersionTree(geprueft: Pick<AclEntity, 'id' | 'lineageId'>): Promise<VersionsBaumEintrag[]> {
        const lineageId = geprueft.lineageId || geprueft.id;
        if (!lineageId) return [];
        return (await this.store.findVersionTree(this.entityType, lineageId)).map((zeile) => this.versionsEintrag(zeile));
    }

    /**
     * Der Kopf der Lineage von `id` (lineageId oder Versions-GUID) mit den Rechten, an denen ein Lesen der Historie
     * geprueft wird, samt seiner id und lineageId — null, wenn es nichts gibt. Grundform: getById; die Controller lesen
     * den Kopf schlank.
     */
    async getVersionHead(id: string): Promise<AclEntity | null> {
        const found = await this.getById(id);
        return found.ok && found.data ? (found.data as AclEntity) : null;
    }

    /** Ein Baum-Eintrag dieses Typs: Dogs tragen displayName und die Nummer aus ihrer Konfig. */
    protected versionsEintrag(zeile: VersionsBaumZeile): VersionsBaumEintrag {
        return VersionsBaum.eintrag(zeile, zeile.displayName, zeile.version);
    }

    /**
     * Parse a raw store payload into an entity of type T.
     * If the data be a string, it is unshackled from JSON; otherwise it sails as-is.
     */
    protected parseEntity(data: any): T {
        if (typeof data === 'string') {
            return JSON.parse(data) as T;
        }
        return data as T;
    }
}
