import type { IKennelKopfStore } from './IKennelKopfStore';

/** Kopfzeile fuer den Referenzindex — parents als JSON-Text (Array oder String-Wert), sonst null. */
export interface ReferenceHeadRow {
    id: string;
    lineageId: string | null;
    ownerId: string | null;
    createdAt: Date | string | null;
    /** KennelConfig: die dogIds-Spalte (JSON-String). */
    dogIds?: string | null;
    /** Dogs: lineageId aus der Konfig, nur wenn dort ein String steht. */
    cfgLineageId?: string | null;
    parentsRequired?: string | null;
    parentsOptional?: string | null;
}

/** Ein Referenzziel: traegt die Zeile Kennel-Spalten, hat sie eine Konfig, welche Lineage nennt sie? */
export interface ReferenceTargetRow {
    id: string;
    lineageId: string | null;
    kennelish: boolean;
    hasConfig: boolean;
    cfgLineageId: string | null;
}

/** parentId/updatedAt sind undefined, wo formatTypeRow sie nicht zeigt (Zeile ohne Kennel-Spalten). */
export interface VersionHeaderRow {
    id: string;
    lineageId: string | null;
    parentId?: string | null;
    createdAt: Date | string | null;
    updatedAt?: Date | string | null;
}

/**
 * Eine Version im Versionsbaum, nur Metadaten (0.12.0): kein task, keine nodes, kein Konfig-Blob. `name` ist die Spalte
 * (Kennels), `displayName` die Spalte oder ersatzweise der Wert aus der Konfig (Dogs), `version` die Zahl aus der Konfig
 * (Dogs; sonst 0) — dieselben Werte, die findAllVersions liefert.
 */
export interface VersionsBaumZeile {
    id: string;
    lineageId: string | null;
    parentId: string | null;
    createdAt: Date | null;
    version: number;
    name: string | null;
    displayName: string | null;
}

export interface MimicHeadRow {
    id: string;
    lineageId: string | null;
    cfgLineageId: string | null;
    imitates: string | null;
    createdAt: Date | string | null;
    visibility: string | null;
    ownerId: string | null;
    editors: string | null;
    viewers: string | null;
    runners: string | null;
    frozen: boolean;
    /** B1: die Besitz-Bestaetigung der Kopfzeile — ohne sie ist ein adoptierter Mimic fremde Hand (services/dogAccess.ts). */
    besitzBestaetigtVon?: string | null;
}

/**
 * Eine Dog-Version ohne Konfig-Blob — was die Aufloesung eines Kennel-Laufs braucht (Ergebnis-Cache D1):
 * Identitaet, Zeitpunkt, die Lineage aus der Konfig und die ACL-Spalten.
 */
export interface DogVersionRefRow {
    id: string;
    type: string;
    lineageId: string | null;
    cfgLineageId: string | null;
    displayName: string | null;
    createdAt: Date | string | null;
    visibility: string | null;
    ownerId: string | null;
    editors: string | null;
    viewers: string | null;
    runners: string | null;
    frozen: boolean;
}

/**
 * The eldritch contract of the Store — a pact sealed between our ship and the deep.
 * All who dare persist data in this realm must honour these rites.
 * Corporeal laws are unwritten as suns and love retreat;
 * yet these methods hold the line between order and the void.
 */
export interface IStore extends IKennelKopfStore {
    /** Cast the plunder into the abyss — create or overwrite, for the store shows no mercy. */
    save(d: any): Promise<void>;

    /** Dredge a single entity from the deep by its name. Returns null if the void swallowed it. */
    load(id: string): Promise<any>;

    /** Haul up all entities of a given type — a net cast wide into brooding waters. */
    findByType(type: string): Promise<Array<{ id: string; serializedDogConfig: string }>>;

    /**
     * Dieselben Zeilen wie `findByType(type)`, aber nur die neueste Inkarnation je
     * Lineage — reduziert in der Datenbank, nicht im Heap. Fuer Listen-Endpunkte, die
     * ohnehin nur das Neueste zeigen: die ueberholten Versionen muessen dafuer nicht
     * erst durch den Prozess reisen. Der Kopf je Lineage folgt der Dog-Kopfregel (store/DogKopfRegel.ts): eine Lineage,
     * deren neueste Zeile einen anderen Dog-Typ hat, erscheint hier nicht. `search` filtert die Koepfe, waehlt sie nicht.
     * @param type - The entity type (e.g. SerializedDog.name)
     */
    findLatestByType(type: string, search?: string, lineageIds?: string[]): Promise<Array<any>>;

    /**
     * From the many incarnations that drift through branching time, retrieve only the newest —
     * fer the past is carrion, and we hunt only what still breathes.
     * If IDs be given, each is resolved: first as a version ID (exact incarnation),
     * then as a lineageId (the latest incarnation of that lineage).
     * @param type - The entity type (e.g. SerializedDog.name); several types share one ranking (Dog-Kopfregel).
     * @param ids - Optional crew list of IDs (version GUIDs or lineageId GUIDs).
     */
    findLatestVersionsByType(type: string | readonly string[], ids?: string[]): Promise<Array<{ id: string; serializedDogConfig: string }>>;

    /**
     * Summon all incarnations of a spirit — every branch, every form, newest first by createdAt.
     * The lineageId binds them all, across branches and time. Only rows of the type's kind: both dog types for dogs
     * (store/DogKopfRegel.ts), otherwise the type itself.
     * @param type - The entity type
     * @param lineageId - The lineage GUID that binds all incarnations
     */
    findAllVersions(
        type: string,
        lineageId: string,
    ): Promise<
        Array<{ id: string; type?: string; version: number; serializedDogConfig: string; parentId?: string | null; createdAt?: Date }>
    >;

    /**
     * Der Versionsbaum einer Lineage, nur Metadaten — dieselben Zeilen und dieselbe Reihenfolge wie findAllVersions
     * (lineageId-Spalte, nur Zeilen der Art von `type`: beide Dog-Typen fuer Dogs, sonst der Typ selbst; neueste zuerst),
     * aber ohne task, nodes, dogIds und Konfig im Ganzen. Eine Konfig, die SQL nicht liest, bringt die Abfrage nicht zum
     * Scheitern.
     * @param type - The entity type
     * @param lineageId - The lineage GUID that binds all incarnations
     */
    findVersionTree(type: string, lineageId: string): Promise<VersionsBaumZeile[]>;

    /**
     * Summon all incarnations that share a lineage — every branch, every form.
     * @param lineageId - The lineage GUID
     */
    findByLineageId(
        lineageId: string,
    ): Promise<Array<{ id: string; serializedDogConfig: string; parentId?: string | null; createdAt?: Date }>>;

    /**
     * Haul up only the incarnations of ONE lineage within a type — the narrow net.
     * Same rows as `findByType(type)` filtered on `lineageId`, but the filter rides
     * along into the query instead of dragging the whole type through the water.
     * @param type - The entity type (e.g. KennelConfig)
     * @param lineageId - The lineage GUID that binds all incarnations
     */
    findByLineage(type: string, lineageId: string): Promise<Array<any>>;

    // --- Schmale Lesewege: nur die Spalten, die der Aufrufer braucht, nie tsCode/Konfig im Ganzen ---

    /** Irgendeine Zeile des Typs (erste in DB-Reihenfolge, wie `findByType(type)[0]`) — oder null. */
    findFirstOfType(type: string): Promise<{ id: string; lineageId: string | null; serializedDogConfig: string | null } | null>;

    /**
     * Kopfzeilen fuer den Referenzindex: je Lineage die neueste (Dogs wie findLatestByType, Kennels der Kopf aus
     * KennelKopf), aber nur id/lineageId/ownerId/createdAt, bei Kennels dogIds, bei Dogs lineageId und parents aus der Konfig.
     */
    findReferenceHeads(type: string): Promise<ReferenceHeadRow[]>;

    /** Ein Referenzziel per PK: nur, was die Normalisierung braucht — oder null. */
    findReferenceTarget(id: string): Promise<ReferenceTargetRow | null>;

    /** Gibt es eine Zeile mit dieser lineageId? */
    lineageExists(lineageId: string): Promise<boolean>;

    /** Die Crew (dogIds) der Kopfversion je Kennel-Lineage — aus KennelKopf, dieselbe Regel wie die Liste. */
    findLatestKennelCrews(): Promise<Array<{ dogIds: string | null; serializedDogConfig: string | null }>>;

    /**
     * Alle Versionen eines Typs, nur Kopf-Metadaten (id, lineageId, parentId, createdAt, updatedAt) — fuer eine
     * Sieger-Auswahl in JS. Mit lineageIds nur die Zeilen, deren lineageId oder id darin steht.
     */
    findVersionHeaders(type: string, lineageIds?: string[]): Promise<VersionHeaderRow[]>;

    /** Volle Zeilen per PK, in der Form von findByType. Reihenfolge nicht garantiert. */
    findRowsByIds(ids: string[]): Promise<Array<any>>;

    /**
     * Wie findLatestByType, aber ohne Konfig-Blob: id, lineageId, displayName, ACL-Spalten, createdAt. Die Konfig
     * reist nur fuer Zeilen mit, deren Spalten-Werte aus ihr ergaenzt werden (lineageId/displayName leer, ACL-Schluessel
     * im JSON) — die Ableitung bleibt so dieselbe wie bei findLatestByType.
     */
    findLatestMetaByType(type: string): Promise<Array<any>>;

    /** Die Kopfversion je Lineage, deren Kopf ein MimicDog ist (store/DogKopfRegel.ts), ohne Konfig: id, Lineage, createdAt, ACL, imitates. */
    findMimicHeads(): Promise<MimicHeadRow[]>;

    /**
     * Dieselbe Aufloesung wie findLatestVersionsByType(type, ids) — Version-GUID vor Lineage (neuestes createdAt)
     * vor displayName —, aber schmal: ohne tsCode, ohne Kennel-Spalten. Fuer den Fingerabdruck des Ergebnis-Caches.
     */
    findVersionRefsByType(type: string | readonly string[], ids: string[]): Promise<DogVersionRefRow[]>;

    /**
     * Freeze or unfreeze one row in place — no new version (P3.5, 8.25). Callers pass the
     * head version's id: the head carries the flag.
     */
    setFrozen(id: string, frozen: boolean): Promise<void>;

    /** Cast the entity overboard — gone into the void, never to be seen again. */
    delete(id: string): Promise<void>;

    /**
     * Sever the connection to the deep. Optional: nicht jeder Store haelt einen Pool.
     * Wer einen haelt, gibt ihn hier frei — der Shutdown in main.ts ruft das typsicher
     * auf, ohne sich an `as any` vorbeizumogeln.
     */
    disconnect?(): Promise<void>;
}
