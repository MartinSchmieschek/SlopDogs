// The Controller — a generic captain that can command any cargo of type T.
// Its heralds are the stars it fells: it manages any Config-type entity,
// sailing the branching seas with GUID-forged identities and lineage tracking.
import { AbstractController, ICreateInput, IUpdateInput, IControllerResponse } from './AbstractController';
import { IStore } from '../store/IStore';
import { generateVersionId, generateLineageId } from './utils/versioning';
import { aclOf, normalizeVisibility, type AclEntity } from '../mcp/auth/visibility';
import { BesitzBestaetigung } from '../services/dogAccess';
import { BasisVersion } from './utils/BasisVersion';
import { DogKopfRegel } from '../store/DogKopfRegel';

/**
 * A generic controller bound to a store — the first mate for any config type.
 * Versioning is enabled by default, fer the past must not be forgotten.
 * Now each incarnation carries a GUID, and the lineage branches like cursed coral in the void.
 */
/** Wohin die parents eines gespeicherten Dogs gemeldet werden und wer einen geloeschten vergisst (P4b: DogReferenceIndex). */
export interface IDogReferenceSink {
    replaceDogRefs(lineageId: string, ownerId: string | null | undefined, required: unknown, optional: unknown): Promise<void>;
    /** Letzte Version geloescht: Referenzen von ihm, seine Laeufe, seine ungeflushten Deltas. */
    forgetDog(lineageId: string): Promise<void>;
}

export interface ControllerOptions {
    refIndex?: IDogReferenceSink;
}

export class Controller<
    T extends { id?: string; lineageId?: string; parentId?: string | null; displayName?: string; version?: number; [key: string]: any },
> extends AbstractController<T> {
    /** Ein Speichern mit der lineageId einer anderen Lineage (REST 403, MCP Fehlertext). */
    static readonly LINEAGE_REFUSED = 'lineage_refused';
    /** Speichern scheiterte im Speicher — Details nur im Serverlog. */
    static readonly SAVE_FAILED = 'save_failed';

    private enableVersioning: boolean;
    private readonly refIndex: IDogReferenceSink | null;
    /** Unter welchen Typen der Kopf einer Lineage liegt — fuer Dogs beide Dog-Typen (store/DogKopfRegel.ts). */
    private readonly kopfTypen: readonly string[];

    /**
     * @param store - The eldritch store in which all data sleeps.
     * @param entityType - The type brand; defaults to 'Config' if ye name it not.
     * @param enableVersioning - Whether the branching rite shall be performed (default: true).
     * @param options - refIndex: the reference index the parents of every new head version go to (P4b).
     */
    constructor(store: IStore, entityType?: string, enableVersioning: boolean = true, options: ControllerOptions = {}) {
        super(store, entityType || 'Config');
        this.enableVersioning = enableVersioning;
        this.refIndex = options.refIndex ?? null;
        this.kopfTypen = DogKopfRegel.kopfTypen(this.entityType);
    }

    /** Die parents der Kopfversion in den Referenzindex — scheitert es, heilt der naechste Boot. */
    private async syncParentRefs(lineageId: string | undefined, ownerId: unknown, cfg: any): Promise<void> {
        if (!this.refIndex || !lineageId) return;
        try {
            await this.refIndex.replaceDogRefs(
                lineageId,
                typeof ownerId === 'string' ? ownerId : null,
                cfg?.parentsRequired,
                cfg?.parentsOptional,
            );
        } catch (err) {
            console.warn(`[Controller] references of ${lineageId} not updated:`, err);
        }
    }

    /**
     * Loescht EINE Version (wie bisher). War es die letzte ihrer Lineage, vergisst der Referenzindex
     * den Dog: Referenzen von ihm, DogCallDaily, ungeflushte Deltas (P4b 4b.9). Referenzen AUF ihn bleiben.
     */
    async delete(id: string): Promise<IControllerResponse<void>> {
        const lineageId = this.refIndex ? await this.lineageOfVersion(id) : null;
        const result = await super.delete(id);
        if (result.ok && this.refIndex && lineageId) {
            try {
                const left = await this.store.findAllVersions(this.entityType, lineageId);
                if (left.length === 0) await this.refIndex.forgetDog(lineageId);
            } catch (err) {
                console.warn(`[Controller.delete] dog ${lineageId} not forgotten:`, err);
            }
        }
        return result;
    }

    /**
     * Nach deleteRef (P4b wie delete): Lineage weg -> der Referenzindex vergisst den Dog; eine Version weg -> die
     * parents der neuen Kopfversion gelten.
     */
    protected async afterDelete(lineageId: string, lineageGone: boolean): Promise<void> {
        if (!this.refIndex) return;
        try {
            if (lineageGone) {
                await this.refIndex.forgetDog(lineageId);
                return;
            }
            const head = await this.getById(lineageId);
            if (head.ok && head.data) await this.syncParentRefs(lineageId, (head.data as any).ownerId, head.data);
        } catch (err) {
            console.warn(`[Controller.deleteRef] dog ${lineageId} not cleaned up:`, err);
        }
    }

    /** Die Lineage einer Version (PK-Lookup); ohne Zeile ist die id selbst gemeint. */
    private async lineageOfVersion(id: string): Promise<string | null> {
        try {
            const row = await this.store.load(id);
            if (!row) return null;
            const cfg = typeof row === 'string' ? JSON.parse(row) : row;
            const inner = typeof cfg?.serializedDogConfig === 'string' ? JSON.parse(cfg.serializedDogConfig) : null;
            return cfg?.lineageId || inner?.lineageId || id;
        } catch {
            return null;
        }
    }

    /**
     * Births a new entity into the deep — a creation rite.
     * Assigns a GUID as the version ID and forges a fresh lineageId fer the lineage.
     * The firstborn has no ancestor — parentId is null, fer it rose from nothing.
     */
    async create(input: ICreateInput): Promise<IControllerResponse<T>> {
        try {
            const id = this.enableVersioning ? generateVersionId() : input.id || `${this.entityType.toLowerCase()}-${Date.now()}`;
            const lineageId = this.enableVersioning ? generateLineageId() : undefined;

            // Pull ACL fields off the input — they live on the outer row, not in the config.
            const visibility = normalizeVisibility((input as any).visibility);
            const ownerId = (input as any).ownerId !== undefined ? (input as any).ownerId : undefined;
            const editors = (input as any).editors !== undefined ? (input as any).editors : undefined;
            const viewers = (input as any).viewers !== undefined ? (input as any).viewers : undefined;
            const runners = (input as any).runners !== undefined ? (input as any).runners : undefined;
            // B1: legt der Besitzer selbst an, bestaetigt das Anlegen den Besitz (auch Import, build_kennel); legt ein
            // Super-User fuer jemand anderen an (`anlegerId` != ownerId), nicht. Nie aus der Eingabe: weder
            // `besitzBestaetigtVon` noch der Schalter `besitzBestaetigen` noch `anlegerId` landen in der Konfig.
            const besitzBestaetigtVon: string | null = BesitzBestaetigung.nachAnlegen(
                typeof ownerId === 'string' && ownerId ? ownerId : null,
                (input as { anlegerId?: string | null }).anlegerId,
            );
            const { visibility: _v, ownerId: _o, editors: _e, viewers: _w, runners: _r, frozen: _f, ...rest } = (input as any) ?? {};
            delete rest.besitzBestaetigtVon;
            delete rest.besitzBestaetigen;
            delete rest.anlegerId;

            const entity: T = {
                ...rest,
                id,
                lineageId,
                parentId: null,
                displayName: rest.displayName || rest.id || id,
            } as T;

            // Resolve the type brand: if the entity imitates a Pact, it is a MimicDog.
            const resolvedType = (input as any).imitates ? 'MimicDog' : this.entityType;

            // Commit the entity to the deep — its soul sealed in the store.
            await this.store.save({
                id,
                type: resolvedType,
                lineageId,
                parentId: null,
                displayName: entity.displayName,
                serializedDogConfig: JSON.stringify(entity),
                ...(visibility !== undefined ? { visibility } : {}),
                ...(ownerId !== undefined ? { ownerId } : {}),
                ...(editors !== undefined ? { editors } : {}),
                ...(viewers !== undefined ? { viewers } : {}),
                ...(runners !== undefined ? { runners } : {}),
                ...(besitzBestaetigtVon ? { besitzBestaetigtVon } : {}),
                createdAt: new Date(),
            });
            await this.syncParentRefs(lineageId, ownerId, entity);

            return {
                ok: true,
                id,
                data: {
                    ...entity,
                    ...(visibility ? { visibility } : {}),
                    ...(ownerId !== undefined ? { ownerId } : {}),
                    ...(editors !== undefined ? { editors } : {}),
                    ...(viewers !== undefined ? { viewers } : {}),
                    ...(runners !== undefined ? { runners } : {}),
                    besitzBestaetigtVon,
                } as T,
            };
        } catch (error) {
            return { ok: false, error: String(error) };
        }
    }

    /**
     * Saves or updates an entity — each save is a new incarnation, a new GUID in the branching tree.
     * The old incarnation remains in the deep, preserved like a barnacled wreck.
     * If the ancestor be not the latest of its lineage, a branch is born — the tree forks in the dark.
     */
    async save(input: IUpdateInput): Promise<IControllerResponse<T>> {
        try {
            if (!input.id) {
                return { ok: false, error: 'id is required for save operation' };
            }
            // Optimistisches Sperren (api/utils/BasisVersion.ts): basisVersion ist nie Teil der Konfig.
            const basis = BasisVersion.lies((input as { basisVersion?: unknown }).basisVersion);
            if (!basis.ok) return basis.antwort as IControllerResponse<T>;

            // The new incarnation's GUID — unique across all realms.
            const saveId = this.enableVersioning ? generateVersionId() : input.id;

            // Resolve the ancestor row. `input.id` may be a version-GUID OR a lineageId;
            // findLatestVersionsByType handles both: exact-id match first, then lineageId-latest.
            // store.load() can't do that (it's findUnique-by-id only), so calling save with a
            // lineageId via that path would orphan the new version into a fresh lineage.
            // Carrion left in the deep: that legacy bug haunted grant_access on nodes.
            // B1: ueber eine alte Versions-GUID gilt die ACL des Kopfes (wie getById, wie KennelController) — sonst holte ein
            // Speichern ueber sie einen frueheren Besitzer oder alte Editoren zurueck. Die Besitz-Bestaetigung ist die der
            // Zeile (withHeadAcl): sie gehoert zu genau dem Inhalt, auf dem das Speichern aufsetzt.
            const foundRow = (await this.store.findLatestVersionsByType(this.kopfTypen, [input.id]))[0] as any;
            const existingRow = foundRow ? await this.withHeadAcl(foundRow, input.id) : foundRow;
            let existingInner: Record<string, any> | null = null;
            let existingLineageId: string | undefined;
            let existingDisplayName: string | undefined;
            let existingType: string = this.entityType;

            if (existingRow) {
                const innerRaw = existingRow.serializedDogConfig;
                if (innerRaw !== undefined && innerRaw !== null) {
                    existingInner = typeof innerRaw === 'string' ? JSON.parse(innerRaw) : innerRaw;
                } else {
                    // Legacy rows without serializedDogConfig — treat the row itself as the cfg.
                    existingInner = existingRow;
                }
                existingLineageId = existingRow.lineageId || existingInner?.lineageId;
                existingDisplayName = existingRow.displayName || existingInner?.displayName;
                if (existingInner?.imitates) existingType = 'MimicDog';
            }

            // Inherit the lineage mark from the ancestor, or forge a new one fer an orphan.
            const lineageId = Controller.zielLineage(input.lineageId, existingLineageId);
            if (!lineageId) return Controller.lineageAbgelehnt();
            // parentId must point to the actual previous version-GUID — never to the lineageId
            // (which is what input.id would be when the caller passes a lineage-style reference).
            const parentId = this.enableVersioning ? (existingRow?.id ?? input.id) : null;
            const displayName = input.displayName || existingDisplayName || input.id;
            if (basis.wert !== undefined) {
                const aktuell = await this.kopfVersionVon(lineageId);
                if (aktuell !== basis.wert) return BasisVersion.konflikt(basis.wert, aktuell) as IControllerResponse<T>;
            }

            // Resolve ACL fields BEFORE the change-detection so they participate in it.
            const inputVisibility = (input as any).visibility;
            const inputOwnerId = (input as any).ownerId;
            const inputEditors = (input as any).editors;
            const inputViewers = (input as any).viewers;
            const inputRunners = (input as any).runners;
            const nextVisibility = normalizeVisibility(inputVisibility) ?? existingRow?.visibility ?? undefined;
            const nextOwnerId = inputOwnerId !== undefined ? inputOwnerId : (existingRow?.ownerId ?? undefined);
            const visibilityChanged = (existingRow?.visibility ?? undefined) !== nextVisibility;
            const ownerChanged = (existingRow?.ownerId ?? undefined) !== nextOwnerId;
            // B1: eine Uebertragung (oder Abgabe) nimmt keine Editoren mit — sie konnten den Code aendern, den der neue
            // Besitzer ausfuehrt. Nur wer ausdruecklich Editoren mitgibt (Super-User), setzt sie.
            const nextEditors = inputEditors !== undefined ? inputEditors : ownerChanged ? null : (existingRow?.editors ?? undefined);
            const nextViewers = inputViewers !== undefined ? inputViewers : (existingRow?.viewers ?? undefined);
            const nextRunners = inputRunners !== undefined ? inputRunners : (existingRow?.runners ?? undefined);
            // B1: die Besitz-Bestaetigung — gesetzt nur von den Eingaengen (Besitzer speichert/bestaetigt: er; jemand
            // anders speichert: null). Ohne Angabe bleibt sie, ausser der Besitzer wechselt: dann ist sie leer.
            const existingBestaetigt: string | null = existingRow?.besitzBestaetigtVon ?? null;
            const inputBestaetigt = (input as unknown as { besitzBestaetigtVon?: string | null }).besitzBestaetigtVon;
            const nextBestaetigt: string | null =
                inputBestaetigt !== undefined ? (inputBestaetigt ?? null) : ownerChanged ? null : existingBestaetigt;
            const bestaetigtChanged = nextBestaetigt !== existingBestaetigt;
            const editorsChanged = JSON.stringify(existingRow?.editors ?? null) !== JSON.stringify(nextEditors ?? null);
            const viewersChanged = JSON.stringify(existingRow?.viewers ?? null) !== JSON.stringify(nextViewers ?? null);
            const runnersChanged = JSON.stringify(existingRow?.runners ?? null) !== JSON.stringify(nextRunners ?? null);

            // Strip envelope-only fields before merging into the inner cfg, otherwise they
            // land in serializedDogConfig as duplicates of the row columns. `frozen` never
            // travels with a save: only setFrozen touches it, on the head row.
            const {
                id: _oldId,
                visibility: _vIn,
                ownerId: _oIn,
                editors: _eIn,
                viewers: _wIn,
                runners: _rIn,
                frozen: _fIn,
                ...inputCfgFields
            } = input as any;
            const { id: _prevId, serializedDogConfig: _stripNested, ...priorCfg } = (existingInner || {}) as any;
            // B1: die Bestaetigung lebt in der Spalte, nie in der Konfig (weder als Wert noch als Schalter).
            for (const cfg of [inputCfgFields, priorCfg]) {
                delete cfg.besitzBestaetigtVon;
                delete cfg.besitzBestaetigen;
                delete cfg.anlegerId;
                // Die Versionspruefung gilt dem Speichern, nie der Konfig.
                delete cfg.basisVersion;
            }
            const nextCfg = {
                ...priorCfg,
                ...inputCfgFields,
                id: saveId,
                lineageId,
                parentId,
                displayName,
            } as T;

            // If nothing has changed (cfg, visibility, ownership, editors, viewers, runners), spare the deep.
            if (
                existingInner &&
                this.enableVersioning &&
                !this.hasContentChanged(existingInner as T, nextCfg) &&
                !visibilityChanged &&
                !ownerChanged &&
                !editorsChanged &&
                !viewersChanged &&
                !runnersChanged &&
                !bestaetigtChanged
            ) {
                return {
                    ok: true,
                    id: (existingInner as any).id || input.id,
                    data: existingInner as T,
                };
            }

            // Resolve the final type: the new incarnation's imitates field takes precedence over the ancestor's.
            const resolvedType = (nextCfg as any).imitates ? 'MimicDog' : existingType;

            // Seal the merged entity in the store — only the cfg lives in serializedDogConfig,
            // never the Store envelope itself.
            const zeile = {
                id: saveId,
                type: resolvedType,
                lineageId,
                parentId,
                displayName,
                serializedDogConfig: JSON.stringify(nextCfg),
                ...(nextVisibility !== undefined ? { visibility: nextVisibility } : {}),
                ...(nextOwnerId !== undefined ? { ownerId: nextOwnerId } : {}),
                ...(nextEditors !== undefined ? { editors: nextEditors } : {}),
                ...(nextViewers !== undefined ? { viewers: nextViewers } : {}),
                ...(nextRunners !== undefined ? { runners: nextRunners } : {}),
                besitzBestaetigtVon: nextBestaetigt,
                createdAt: new Date(),
            };
            const ausgang = await BasisVersion.schreibe(
                lineageId,
                basis.wert,
                () => this.kopfVersionVon(lineageId),
                () => this.store.save(zeile),
            );
            if (!ausgang.geschrieben) return BasisVersion.konflikt(basis.wert as string, ausgang.aktuell) as IControllerResponse<T>;
            await this.syncParentRefs(lineageId, nextOwnerId, nextCfg);

            return {
                ok: true,
                id: saveId,
                data: {
                    ...nextCfg,
                    ...(nextVisibility !== undefined ? { visibility: nextVisibility } : {}),
                    ...(nextOwnerId !== undefined ? { ownerId: nextOwnerId } : {}),
                    ...(nextEditors !== undefined ? { editors: nextEditors } : {}),
                    ...(nextViewers !== undefined ? { viewers: nextViewers } : {}),
                    ...(nextRunners !== undefined ? { runners: nextRunners } : {}),
                    besitzBestaetigtVon: nextBestaetigt,
                } as T,
            };
        } catch (error) {
            // Der Grund bleibt im Serverlog; der Aufrufer bekommt nur den Code.
            console.error(`[${this.entityType}.save] ${typeof input?.id === 'string' ? input.id : '?'}:`, error);
            return {
                ok: false,
                code: Controller.SAVE_FAILED,
                error: `${Controller.SAVE_FAILED}: the dog could not be saved; nothing was saved.`,
            };
        }
    }

    /**
     * Override getById so visibility + ownerId from the outer row land on the parsed entity.
     * The base AbstractController.getById passes data through parseEntity which only sees
     * serializedDogConfig; the outer row's visibility/ownerId are lost. We use
     * findLatestVersionsByType (which returns the full row) and graft the metadata back on.
     *
     * Rechte v2: a version GUID resolves to that exact incarnation, but its rights are the
     * HEAD's — an older version must not stay public (or runnable) after the owner narrowed
     * the lineage, and `frozen` lives on the head only.
     */
    async getById(id: string): Promise<IControllerResponse<T | null>> {
        try {
            const rows = await this.store.findLatestVersionsByType(this.kopfTypen, [id]);
            if (rows.length === 0) {
                return { ok: false, error: `Entity mit ID ${id} nicht gefunden`, data: null };
            }
            return { ok: true, data: this.entityAusZeile(await this.withHeadAcl(rows[0], id)) };
        } catch (error) {
            return { ok: false, error: String(error), data: null };
        }
    }

    /**
     * Die Entitaet aus einer vollen Zeile (formatRow): die Konfig, darueber Identitaet und die ACL-Spalten, wo sie gesetzt
     * sind — ein ACL-Schluessel in der Konfig gilt nur bei leerer Spalte.
     */
    private entityAusZeile(r: any): T {
        const parsed = this.parseEntity(r.serializedDogConfig || r);
        if (r.id) (parsed as any).id = r.id;
        if (r.lineageId) (parsed as any).lineageId = r.lineageId;
        if (r.displayName) (parsed as any).displayName = r.displayName;
        if (r.visibility !== undefined && r.visibility !== null) (parsed as any).visibility = r.visibility;
        if (r.ownerId !== undefined && r.ownerId !== null) (parsed as any).ownerId = r.ownerId;
        if (r.editors !== undefined && r.editors !== null) (parsed as any).editors = r.editors;
        if (r.viewers !== undefined && r.viewers !== null) (parsed as any).viewers = r.viewers;
        if (r.runners !== undefined && r.runners !== null) (parsed as any).runners = r.runners;
        (parsed as any).frozen = Boolean(r.frozen);
        // B1: die Bestaetigung DIESER Zeile (withHeadAcl laesst sie einer alten Version) — nie ein Feld aus der Konfig.
        (parsed as unknown as { besitzBestaetigtVon: string | null }).besitzBestaetigtVon = r.besitzBestaetigtVon ?? null;
        return parsed;
    }

    /**
     * Der Kopf fuer das Lesen der Historie (0.12.0), schlank: welche Zeile der Kopf ist, entscheiden die schmalen
     * Versions-Referenzen ueber beide Dog-Typen (Dog-Kopfregel) — dieselbe Aufloesung wie getById (Versions-GUID, lineageId,
     * displayName). Ein Treffer, der nicht ueber seine lineageId kam, fuehrt auf den Kopf seiner Lineage (wie withHeadAcl).
     * Geladen wird genau EINE volle Zeile — die des Kopfes, mit seinen Rechten, seiner id und lineageId.
     */
    async getVersionHead(id: string): Promise<AclEntity | null> {
        const [treffer] = await this.store.findVersionRefsByType(this.kopfTypen, [id]);
        if (!treffer) return null;
        let kopfId = treffer.id;
        if (treffer.lineageId && !(treffer.lineageId === id && treffer.id !== id)) {
            const [kopf] = await this.store.findVersionRefsByType(this.kopfTypen, [treffer.lineageId]);
            if (kopf) kopfId = kopf.id;
        }
        const [zeile] = await this.store.findLatestVersionsByType(this.kopfTypen, [kopfId]);
        if (!zeile) return null;
        try {
            return this.entityAusZeile(zeile) as AclEntity;
        } catch {
            // Die Konfig des Kopfes ist kein JSON: wie getById nicht gefunden — nie ein Fehler, nie Rechte ohne sie.
            return null;
        }
    }

    /** Die Versions-GUID des Kopfes einer Lineage (dieselbe Aufloesung wie save und getById), null ohne Version. */
    protected async kopfVersionVon(lineageId: string): Promise<string | null> {
        const kopf = (await this.store.findLatestVersionsByType(this.kopfTypen, [lineageId]))[0] as
            { id?: string; lineageId?: string } | undefined;
        return kopf && kopf.lineageId === lineageId ? (kopf.id ?? null) : null;
    }

    /** Die Rechte-Spalten der Zeile `versionId` (fuer den Kopfwechsel beim Loeschen der Kopfversion). */
    protected async kopfRechteVon(versionId: string): Promise<Record<string, unknown> | null> {
        const zeile = (await this.store.findLatestVersionsByType(this.kopfTypen, [versionId]))[0] as Record<string, unknown> | undefined;
        return zeile && zeile.id === versionId ? Controller.felderAus(zeile, Controller.KOPF_RECHTE) : null;
    }

    /**
     * Die Lineage, in die ein Speichern schreibt. Mit Vorgaenger immer dessen Lineage: eine andere lineageId in der Eingabe
     * wird abgelehnt (die Rechte hat der Aufrufer am Vorgaenger geprueft, nicht an ihr). Ohne Vorgaenger beginnt eine neue
     * Lineage mit einer frischen id; eine mitgeschickte lineageId zaehlt dann nicht. null = abgelehnt.
     */
    private static zielLineage(angegeben: unknown, vorgaenger: string | undefined): string | null {
        if (!vorgaenger) return generateLineageId();
        if (angegeben === undefined || angegeben === null || angegeben === '') return vorgaenger;
        return angegeben === vorgaenger ? vorgaenger : null;
    }

    private static lineageAbgelehnt<R>(): IControllerResponse<R> {
        return {
            ok: false,
            code: Controller.LINEAGE_REFUSED,
            error: `${Controller.LINEAGE_REFUSED}: the lineageId does not belong to this dog — a save stays in the lineage of the dog it saves; nothing was saved.`,
        };
    }

    /**
     * Rights of an entity come from the head of its lineage. A row found by lineageId already IS the head; a row found
     * any other way (version GUID, name) carries the ACL columns of its head. One extra query on those paths.
     *
     * B1-Nachtrag: ausser der Besitz-Bestaetigung — sie bleibt die dieser Zeile. Ein Pin auf eine alte Version laeuft
     * deren Code; bestaetigt ist er nur, wenn der heutige Besitzer genau diese Zeile bestaetigt hat (dogAccess.ts).
     */
    private async withHeadAcl(row: any, requestedId: string): Promise<any> {
        if (!row?.lineageId || (row.lineageId === requestedId && row.id !== requestedId)) return row;
        const head: any = (await this.store.findLatestVersionsByType(this.kopfTypen, [row.lineageId]))[0];
        if (!head || head.id === row.id) return row;
        return { ...row, ...aclOf(head), besitzBestaetigtVon: row.besitzBestaetigtVon ?? null };
    }

    /**
     * Compare the soul of two incarnations — if the content be identical, no new version shall be born.
     * Only the fields that carry meaning are compared; metadata (id, lineageId, parentId, timestamps) is ignored.
     */
    private hasContentChanged(old: T, next: T): boolean {
        const contentKeys = [
            'theRun',
            'tsCode',
            'code',
            'icon',
            'parentsRequired',
            'parentsOptional',
            'imitates',
            'displayName',
            'description',
            'lineDocs',
        ];
        for (const key of contentKeys) {
            const a = (old as any)[key];
            const b = (next as any)[key];
            if (JSON.stringify(a) !== JSON.stringify(b)) return true;
        }
        return false;
    }
}
