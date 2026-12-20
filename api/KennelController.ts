// The KennelController — keeper of the kennels, master of which hounds hunt together.
// Now versioned: every save breeds a new incarnation, and the lineage branches like cursed coral.
import { AbstractController, ICreateInput, IUpdateInput, IControllerResponse } from './AbstractController';
import { IStore, type VersionsBaumZeile } from '../store/IStore';
import {
    IKennelConfig,
    IKennelNodeAnnotation,
    IKennelEdgeAnnotation,
    isRuntimeLogVerbose,
    kennelIdBlockedReason,
} from '@martinschmieschek/slopdogs-core/runtime';
import { generateVersionId } from './utils/versioning';
import { aclOf, normalizeVisibility, type AclEntity, type Visibility } from '../mcp/auth/visibility';
import { ResultCacheTtl, type ResultCacheTtlValue } from '../services/kennelCache/ResultCacheTtl';
import { ShellFaehigkeiten, ShellLaufZiele, type ShellLaufZieleErgebnis } from '../services/shell/ShellFaehigkeiten';
import { KennelProjekt } from '../services/KennelProjekt';
import { BasisVersion } from './utils/BasisVersion';
import { KennelKopfRegel } from '../store/KennelKopfRegel';
import { DogKopfRegel } from '../store/DogKopfRegel';
import { BesitzBestaetigung } from '../services/dogAccess';
import type { KennelKopfTreffer } from '../store/IKennelKopfStore';
import { VersionsBaum, type VersionsBaumEintrag } from './VersionsBaum';
import { KennelBrief, type KennelBriefDaten, type KennelBriefQuelle } from './KennelBrief';

/**
 * Cargo manifest for raising a new kennel from the void.
 * The id becomes the lineageId — the kennel's stable identity across all versions.
 */
export interface ICreateKennelInput extends ICreateInput {
    id?: string;
    name?: string;
    description?: string;
    emoji?: string;
    dogIds?: string[];
    defaultQuery?: Record<string, string>;
    defaultBody?: any;
    task?: string;
    /** Browser-Faehigkeiten, die die Seite ueber die Shell anfragen darf (services/shell/ShellFaehigkeiten); fehlt es, bleibt die gespeicherte. */
    shellFaehigkeiten?: string[] | null;
    /**
     * Ziel-Kennels fuer die Shell-Faehigkeit `kennel_lauf` (services/shell/ShellFaehigkeiten, ShellLaufZiele): hoechstens 10, jede
     * eigene des Besitzers, auf die Lineage aufgeloest. Nur der Besitzer setzt oder aendert sie; fehlt es, bleibt die gespeicherte.
     */
    shellLaufZiele?: string[] | null;
    /** Projekt (services/KennelProjekt.ts): Slug, ''/null = keins; fehlt es, bleibt das gespeicherte. */
    projekt?: string | null;
    nodes?: IKennelNodeAnnotation[];
    edges?: IKennelEdgeAnnotation[];
    visibility?: Visibility;
    ownerId?: string | null;
    editors?: string[] | string | null;
    viewers?: string[] | string | null;
    runners?: string[] | string | null;
    /** Ergebnis-Cache: 0 (aus), Sekunden oder "unendlich" — nur der Besitzer setzt sie (Pruefung an den Eingaengen). */
    resultCacheTtl?: ResultCacheTtlValue | null;
    /**
     * Teil 6 (H1): wer Besucher-Schluessel fuer den Kennel bestaetigt. Fehlt es, bestaetigt niemand (fail-closed); die
     * Eingaenge (REST, MCP) setzen den Besitzer, wenn er selbst anlegt. Der Import setzt es nie.
     */
    besucherSchluesselVon?: string | null;
    /**
     * Teil 7.9: wer Besuchern das Schreiben in sein Drive fuer diesen Kennel freigegeben hat. Beim Anlegen setzen es die
     * Eingaenge nie (bewusste Einzelfreigabe per Schalter); fehlt es, ist es leer (fail-closed).
     */
    besucherSchreibenVon?: string | null;
    /** Teil 5: wer den Editoren das Lesen des Kennel-Ordners im eigenen Lauf freigegeben hat; beim Anlegen nie gesetzt (fail-closed). */
    kennelOrdnerVon?: string | null;
    /** B1: wird beim Anlegen nie gelesen — es bestaetigt nur, wer als Besitzer selbst anlegt ({@link KennelController.create}). */
    besitzBestaetigtVon?: string | null;
    /**
     * B1-Nachtrag: wer anlegt (User.id, null = ohne Nutzer). Das Anlegen bestaetigt den Besitz nur, wenn es der Besitzer
     * selbst ist — ein Super-User, der fuer jemand anderen anlegt, bestaetigt nicht (BesitzBestaetigung.nachAnlegen).
     * Fehlt es (Wege, die den Anlegenden nicht kennen: REST-Create, Import, Seeds), gilt der Besitzer als Anleger.
     */
    anlegerId?: string | null;
}

/**
 * Cargo manifest for updating an existing kennel.
 * The id must be named — it is the version ID or lineageId of the kennel to update.
 */
export interface ISaveKennelInput extends IUpdateInput {
    id: string;
    name?: string;
    description?: string;
    dogIds?: string[];
    defaultQuery?: Record<string, string>;
    defaultBody?: any;
    task?: string;
    /** Browser-Faehigkeiten, die die Seite ueber die Shell anfragen darf (services/shell/ShellFaehigkeiten); fehlt es, bleibt die gespeicherte. */
    shellFaehigkeiten?: string[] | null;
    /**
     * Ziel-Kennels fuer die Shell-Faehigkeit `kennel_lauf` (services/shell/ShellFaehigkeiten, ShellLaufZiele): hoechstens 10, jede
     * eigene des Besitzers, auf die Lineage aufgeloest. Nur der Besitzer setzt oder aendert sie; fehlt es, bleibt die gespeicherte.
     */
    shellLaufZiele?: string[] | null;
    /** Projekt (services/KennelProjekt.ts): Slug, ''/null = keins; fehlt es, bleibt das gespeicherte. */
    projekt?: string | null;
    nodes?: IKennelNodeAnnotation[];
    edges?: IKennelEdgeAnnotation[];
    visibility?: Visibility;
    ownerId?: string | null;
    editors?: string[] | string | null;
    viewers?: string[] | string | null;
    runners?: string[] | string | null;
    /** Ergebnis-Cache: 0 (aus), Sekunden oder "unendlich"; fehlt sie, bleibt die gespeicherte. */
    resultCacheTtl?: ResultCacheTtlValue | null;
    /**
     * Optimistisches Sperren (api/utils/BasisVersion.ts): die Versions-GUID, auf der der Schreiber aufsetzt. Ist sie nicht mehr
     * der Kopf der Lineage, wird nichts gespeichert (`version_conflict` mit `aktuelleVersion`). Fehlt sie, wie bisher.
     */
    basisVersion?: string;
    /**
     * N1: wer speichert (User.id, null = ohne Nutzer). Setzen die Eingaenge (REST, MCP) — nie aus dem Rumpf. Ist es nicht der
     * Besitzer, nimmt das Speichern \`shellFaehigkeiten\` vom Kopf der Lineage und darf \`token:gemini\` nicht neu setzen. Fehlt es,
     * gilt der Aufruf als vertraut (Seeds, Import, interne Wege).
     */
    speichernderId?: string | null;
    /**
     * Teil 6 (H1): Bestaetigung der Besucher-Schluessel. Fehlt es, bleibt die gespeicherte — ausser der Besitzer wechselt
     * (Uebertragung, Abgabe): dann ist sie leer. Die Eingaenge setzen sie auf den Besitzer, wenn er selbst speichert.
     */
    besucherSchluesselVon?: string | null;
    /**
     * Teil 7.9: Freigabe „Besucher duerfen schreiben“. Fehlt es, bleibt die gespeicherte — ausser der Besitzer wechselt:
     * dann ist sie leer. Die Eingaenge setzen sie nur auf den ausdruecklichen Schalter des Besitzers (`besucherSchreiben`).
     */
    besucherSchreibenVon?: string | null;
    /**
     * Teil 5: Freigabe „Editoren duerfen den Kennel-Ordner lesen“ — eigener Schalter, nicht an die Besitz-Bestaetigung
     * gebunden (ein Editor-Speichern leert die Bestaetigung). Fehlt es, bleibt die gespeicherte — ausser der Besitzer
     * wechselt: dann ist sie leer. Die Eingaenge setzen sie nur auf den ausdruecklichen Schalter des Besitzers.
     */
    kennelOrdnerVon?: string | null;
    /**
     * B1: die Besitz-Bestaetigung (services/dogAccess.ts, BesitzBestaetigung). Die Eingaenge setzen sie auf den Besitzer,
     * wenn er selbst speichert oder bestaetigt, und auf null, wenn jemand anders speichert. Fehlt sie, bleibt die
     * gespeicherte — ausser der Besitzer wechselt (Uebertragung, Abgabe): dann ist sie leer.
     */
    besitzBestaetigtVon?: string | null;
}

/**
 * Prueft eine angefragte Ergebnis-TTL gegen die Cache-Klasse der Crew (P2): null = erlaubt, sonst der Grund.
 * Gesetzt von createHttpApplication (KennelCacheClassifier); ohne Pruefer gilt nur die Form der TTL.
 */
export interface IResultCacheTtlGate {
    ttlRefusal(ttl: ResultCacheTtl, dogIds: unknown): Promise<string | null>;
}

/**
 * The KennelController — a versioned captain for IKennelConfig entities.
 * Each save creates a new version row; the lineageId (user-chosen kennel ID) stays stable.
 */
/** Wer die Statistik einer Lineage wegraeumt, wenn ihr Kennel stirbt (P4: KennelStatsService). */
export interface IKennelStatsJanitor {
    forgetKennel(lineageId: string): Promise<void>;
    /**
     * Teil 5 (Nira): nur die Eintraege des Ergebnis-Caches dieser Lineage verwerfen (Zaehler und Sterne bleiben) — wenn
     * sich der Kennel-Ordner-Schalter aendert. Optional.
     */
    forgetResults?(lineageId: string): Promise<void>;
}

/** Projekt-Dog: setzt den Geburtsstempel einer Lineage neu (config/projekte/IProjektStore.neueGeburt). */
export interface ILineageGeburt {
    neu(lineageId: string): Promise<void>;
}

/** Wohin die Crew eines gespeicherten Kennels gemeldet wird (P4b: DogReferenceIndex). */
export interface IKennelReferenceSink {
    replaceKennelRefs(lineageId: string, ownerId: string | null | undefined, dogIds: unknown): Promise<void>;
    removeFrom(kind: 'kennel', key: string): Promise<void>;
}

export interface KennelControllerOptions {
    refIndex?: IKennelReferenceSink;
}

/** Eine volle Zeile aus findRowsByIds, soweit Brief und Kopf-Rechte sie lesen (`type` fehlt ohne Kennel-Form). */
type KennelZeile = KennelBriefQuelle & AclEntity & { id: string; type?: string; lineageId?: string | null };

export class KennelController extends AbstractController<IKennelConfig> {
    /** Code der Ablehnung, wenn die Kennel-ID (ohne Gross-/Kleinschreibung) schon vergeben ist — REST antwortet 409. */
    static readonly ID_TAKEN = 'id_taken';
    /** Code der Ablehnung einer Ergebnis-TTL (Form oder Klasse) — REST antwortet 400. */
    static readonly TTL_REFUSED = 'result_cache_ttl_refused';
    /** Code der Ablehnung, wenn die ID einem System-Kennel eines Plugins gehoert (Teil 7, M2) — REST antwortet 409. */
    static readonly ID_RESERVED = 'id_reserved';
    /** Code der Ablehnung eines ungueltigen Projekt-Namens (services/KennelProjekt.ts) — REST antwortet 400. */
    static readonly PROJEKT_REFUSED = 'invalid_projekt';
    /** Code der Ablehnung einer ungueltigen Zielliste `shellLaufZiele` (Form, Ziel fehlt oder gehoert nicht dem Besitzer) — REST 400. */
    static readonly SHELL_LAUF_ZIELE_REFUSED = 'invalid_shell_lauf_ziele';
    /** Code der Ablehnung, wenn ein Nicht-Besitzer `shellLaufZiele` setzt oder aendert — REST antwortet 403. */
    static readonly SHELL_LAUF_ZIELE_NUR_BESITZER = 'shell_lauf_ziele_owner_only';
    /**
     * IDs der System-Kennels registrierter Plugins (klein geschrieben), z. B. `datei`. Nur der Seed legt sie an
     * (SystemKennels.sorge ueber den Store, nicht ueber create); ohne Plugin ist die Menge leer und nichts gesperrt.
     */
    private systemIds: ReadonlySet<string> = new Set();
    /** Dieselben IDs in der Schreibweise des Plugins — fuer die Pruefung, ob unter genau dieser ID ein fremder Kennel liegt. */
    private systemIdsGenau: ReadonlySet<string> = new Set();
    private ttlGate: IResultCacheTtlGate | null = null;
    private readonly KENNEL_TYPE = 'KennelConfig';
    private statsJanitor: IKennelStatsJanitor | null = null;
    private lineageGeburt: ILineageGeburt | null = null;
    private readonly refIndex: IKennelReferenceSink | null;

    constructor(store: IStore, options: KennelControllerOptions = {}) {
        super(store, 'KennelConfig');
        this.refIndex = options.refIndex ?? null;
    }

    /**
     * Die Crew der Kopfversion in den Referenzindex (P4b). Nach dem Store-Save; scheitert es, bleibt
     * der Kennel gespeichert — der naechste Boot-Rebuild heilt die Luecke.
     */
    private async syncCrewRefs(lineageId: string, ownerId: string | null | undefined, dogIds: unknown): Promise<void> {
        if (!this.refIndex) return;
        try {
            await this.refIndex.replaceKennelRefs(lineageId, ownerId, dogIds);
        } catch (err) {
            console.warn(`[KennelController] references of ${lineageId} not updated:`, err);
        }
    }

    /**
     * Sperrt die IDs der System-Kennels der Plugins fuer jedes Anlegen (REST, MCP create_kennel/build_kennel, Import) —
     * gegen Kennel-Squatting: Freigabe-Adressen zeigen fest auf `/k/<id>`. Vergleich ohne Gross/Klein. Ersetzt die
     * bisherige Menge (leer = keine Sperre).
     */
    reserviereSystemIds(ids: Iterable<string>): void {
        const liste = [...ids];
        this.systemIds = new Set(liste.map((id) => id.toLowerCase()));
        this.systemIdsGenau = new Set(liste);
    }

    /**
     * Ist das genau die ID eines System-Kennels (gleiche Schreibweise)? Fuer den Lauf: liegt dort ein Kennel MIT Besitzer
     * (Altbestand von vor der Sperre), liefert /k/ ihn nicht aus. Eine andere Schreibweise (`Datei`) ist eine andere Adresse.
     */
    istSystemIdGenau(id: string | null | undefined): boolean {
        return typeof id === 'string' && this.systemIdsGenau.has(id);
    }

    /** Gehoert diese ID (ohne Gross/Klein) einem System-Kennel eines Plugins? */
    istSystemId(id: string | null | undefined): boolean {
        return typeof id === 'string' && this.systemIds.has(id.toLowerCase());
    }

    /** Die Form einer GUID — solche ids vergibt der Server (Versionen, Dog-Lineages). */
    private static readonly SERVER_ID_FORM = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    /**
     * Ist die ID fuer neue Kennels gesperrt — die eines System-Kennels oder eine in GUID-Form (die vergibt nur der Server,
     * die Antwort haengt nicht davon ab, ob es sie gibt) —, die Ablehnung als Controller-Antwort, sonst null.
     */
    reservierteId(id: string): IControllerResponse<IKennelConfig> | null {
        if (this.istSystemId(id)) return KennelController.systemIdAbgelehnt(id);
        if (KennelController.SERVER_ID_FORM.test(id)) {
            return {
                ok: false,
                code: KennelController.ID_RESERVED,
                error: `Kennel-ID ${id} hat die Form einer GUID — solche IDs vergibt nur der Server; waehle einen Namen`,
            };
        }
        return null;
    }

    /** Die Ablehnung fuer eine gesperrte ID, als Controller-Antwort. */
    static systemIdAbgelehnt(id: string): IControllerResponse<IKennelConfig> {
        return {
            ok: false,
            code: KennelController.ID_RESERVED,
            error: `Kennel-ID ${id} gehoert einem System-Kennel des Servers und ist gesperrt (Gross-/Kleinschreibung zaehlt nicht)`,
        };
    }

    /** Per Setter, weil der Klassifizierer erst mit dem Lauf-Handler entsteht (createHttpApplication). */
    setResultCacheTtlGate(gate: IResultCacheTtlGate | null): void {
        this.ttlGate = gate;
    }

    /** Der gesetzte Klassifizierer — damit Tests ihn nach dem Tausch wiederherstellen statt ihn abzuschalten. */
    resultCacheTtlGate(): IResultCacheTtlGate | null {
        return this.ttlGate;
    }

    /**
     * Die TTL einer Eingabe: Form pruefen, dann — nur wenn sie Ergebnisse cachen soll — gegen die Klasse der Crew.
     * Liefert die TTL oder die Ablehnung als Controller-Antwort.
     */
    private async admitTtl(requested: unknown, dogIds: unknown): Promise<{ ttl: ResultCacheTtl } | IControllerResponse<IKennelConfig>> {
        const parsed = ResultCacheTtl.parse(requested);
        if (!parsed.ok) return { ok: false, code: KennelController.TTL_REFUSED, error: parsed.error };
        const refusal = parsed.ttl.enabled && this.ttlGate ? await this.ttlGate.ttlRefusal(parsed.ttl, dogIds) : null;
        if (refusal) return { ok: false, code: KennelController.TTL_REFUSED, error: refusal };
        return { ttl: parsed.ttl };
    }

    /** Per Setter, weil der Stats-Dienst erst nach dem Controller entsteht (createHttpApplication). */
    setStatsJanitor(janitor: IKennelStatsJanitor): void {
        this.statsJanitor = janitor;
    }

    /**
     * Projekt-Dog: der Geburtsstempel je Lineage (KennelGeburt). `create` setzt ihn bei jeder Neuanlage einer ID neu;
     * delete/deleteVersion beruehren ihn nicht. Ohne Haken (Config ohne Projekt-Ablage) entfaellt er.
     */
    setLineageGeburt(haken: ILineageGeburt | undefined): void {
        this.lineageGeburt = haken ?? null;
    }

    /**
     * Raises a new kennel from the abyss.
     * The user-chosen id (e.g. "my-kennel") becomes the lineageId.
     * A fresh GUID is forged as the version id (first incarnation).
     */
    async create(input: ICreateKennelInput): Promise<IControllerResponse<IKennelConfig>> {
        try {
            // Segment-Regel statt Blockliste: der Name lebt als zweites Segment hinter /k/ und
            // kollidiert mit keinem festen Pfad. Der Anzeigename ist frei.
            if (input.id !== undefined && input.id !== null && input.id !== '') {
                const idErr = kennelIdBlockedReason(input.id);
                if (idErr) return { ok: false, error: idErr };
                // Teil 7 (M2): die ID eines System-Kennels (z. B. `datei`) legt niemand an — nur der Seed beim Start.
                // Ebenso IDs in GUID-Form: die vergibt nur der Server.
                const reserviert = this.reservierteId(input.id);
                if (reserviert) return reserviert;
                // Auch die exakt gleiche ID ist vergeben: create legt nur neue Kennels an, neue Versionen gehen ueber update.
                const clash = await this.idVergebenAls(input.id);
                if (clash) {
                    return {
                        ok: false,
                        code: KennelController.ID_TAKEN,
                        error: `Kennel-ID ${input.id} ist schon vergeben (als ${clash}; Gross-/Kleinschreibung zaehlt nicht)`,
                    };
                }
            }

            const admitted = await this.admitTtl(input.resultCacheTtl, input.dogIds || []);
            if (!('ttl' in admitted)) return admitted;
            const ttl = admitted.ttl;
            const shellEingabe =
                input.shellFaehigkeiten == null ? { ok: true as const, wert: [] } : ShellFaehigkeiten.pruefe(input.shellFaehigkeiten);
            if (!shellEingabe.ok) return { ok: false, error: shellEingabe.error };
            const shellFaehigkeiten = shellEingabe.wert;
            // Ziele fuer `kennel_lauf`: setzt nur der Besitzer selbst (legt ein Super-User fuer jemand anderen an, nicht), nur eigene.
            let shellLaufZiele: string[] = [];
            if (input.shellLaufZiele !== undefined) {
                const geprueft = await this.laufZieleBeimAnlegen(input.shellLaufZiele, input.ownerId ?? null, input.anlegerId);
                if (!geprueft.ok) return geprueft;
                shellLaufZiele = geprueft.wert;
            }
            const projektEingabe = input.projekt === undefined ? { ok: true as const, wert: null } : KennelProjekt.pruefe(input.projekt);
            if (!projektEingabe.ok) return { ok: false, code: KennelController.PROJEKT_REFUSED, error: projektEingabe.error };
            const projekt = projektEingabe.wert;

            const lineageId = input.id || `kennel-${Date.now()}`;
            const versionId = generateVersionId();

            const config: IKennelConfig = {
                id: versionId,
                name: input.name || undefined,
                description: input.description || undefined,
                emoji: input.emoji?.trim() || undefined,
                dogIds: input.dogIds || [],
                // Welle 11: defaultQuery / defaultBody must round-trip into the
                // stored row -- the previous shape dropped them silently, so a
                // create_kennel with defaultQuery never actually persisted and
                // every later run saw `freshConfig.defaultQuery === undefined`.
                defaultQuery: input.defaultQuery,
                defaultBody: input.defaultBody,
                task: input.task || undefined,
                nodes: input.nodes,
                edges: input.edges,
                // vmTimeoutMs gehoert NICHT in die Persistenz -- ist ein Run-Time-Param,
                // der pro runKennel-Aufruf uebergeben wird (Welle 12 Korrektur).
                createdAt: new Date(),
                updatedAt: new Date(),
            };
            const visibility = normalizeVisibility(input.visibility) ?? 'public';
            const ownerId = input.ownerId ?? null;
            const editors = input.editors ?? undefined;
            const viewers = input.viewers ?? undefined;
            const runners = input.runners ?? undefined;
            // H1, fail-closed: nur wer es ausdruecklich mitgibt (die Eingaenge, wenn der Besitzer selbst anlegt), bestaetigt.
            const besucherSchluesselVon = input.besucherSchluesselVon ?? null;
            // Teil 7.9, fail-closed wie H1: nur wer es ausdruecklich mitgibt, gibt Besuchern das Schreiben frei.
            const besucherSchreibenVon = input.besucherSchreibenVon ?? null;
            // Teil 5, ebenso fail-closed: das Lesen des Kennel-Ordners gibt nur der ausdrueckliche Schalter frei.
            const kennelOrdnerVon = input.kennelOrdnerVon ?? null;
            // B1: legt der Besitzer selbst an (Eingaenge: applyCreateDefaults; Import: der Importierende), bestaetigt das
            // Anlegen den Besitz. Nie aus der Eingabe; ohne Besitzer (System) bestaetigt niemand; legt ein Super-User fuer
            // jemand anderen an (anlegerId != ownerId), bleibt es unbestaetigt, bis der Besitzer annimmt.
            const besitzBestaetigtVon: string | null = BesitzBestaetigung.nachAnlegen(ownerId, input.anlegerId);

            if (isRuntimeLogVerbose()) {
                console.log(
                    `[KennelController.create] Erstelle neue Kennel-Config: lineageId=${lineageId}, versionId=${versionId}, visibility=${visibility}, ownerId=${ownerId}`,
                );
            }

            // Projekt-Dog: neuer Geburtsstempel VOR dem Speichern, nach aller Pruefung (die ID ist frei). Scheitert er, gibt es
            // keinen Kennel — fail-closed. Umgekehrt (erst speichern) bliebe bei einem Fehler ein lebender Kennel mit dem Stempel
            // eines frueher geloeschten derselben ID zurueck, und dessen Bindungen lebten wieder auf. Scheitert dagegen erst das
            // Speichern, ist nur der Stempel einer ID erneuert, unter der kein Kennel liegt — Bindungen daran waren ohnehin tot.
            if (this.lineageGeburt) {
                try {
                    await this.lineageGeburt.neu(lineageId);
                } catch (err) {
                    console.error(`[KennelController.create] Geburtsstempel fuer ${lineageId} nicht gesetzt:`, err);
                    return { ok: false, error: `Kennel ${lineageId} nicht angelegt: Geburtsstempel konnte nicht gesetzt werden` };
                }
            }

            await this.store.save({
                id: versionId,
                type: this.KENNEL_TYPE,
                lineageId,
                parentId: null,
                name: config.name,
                description: config.description,
                emoji: config.emoji,
                dogIds: config.dogIds,
                defaultQuery: config.defaultQuery ? JSON.stringify(config.defaultQuery) : undefined,
                defaultBody: config.defaultBody ? JSON.stringify(config.defaultBody) : undefined,
                task: config.task,
                shellFaehigkeiten: ShellFaehigkeiten.alsSpalte(shellFaehigkeiten),
                shellLaufZiele: ShellLaufZiele.alsSpalte(shellLaufZiele),
                projekt,
                nodes: config.nodes ? JSON.stringify(config.nodes) : undefined,
                edges: config.edges ? JSON.stringify(config.edges) : undefined,
                visibility,
                ownerId,
                ...(editors !== undefined ? { editors } : {}),
                ...(viewers !== undefined ? { viewers } : {}),
                ...(runners !== undefined ? { runners } : {}),
                ...ttl.columns,
                besucherSchluesselVon,
                besucherSchreibenVon,
                kennelOrdnerVon,
                besitzBestaetigtVon,
                createdAt: config.createdAt?.toISOString(),
                updatedAt: config.updatedAt?.toISOString(),
            });

            // Cascade: a public kennel needs its own nodes to be public too.
            await this.cascadeVisibilityToOwnedNodes(config.dogIds, visibility, ownerId);
            await this.syncCrewRefs(lineageId, ownerId, config.dogIds);

            // Attach ACL fields to the returned config.
            const result = {
                ...config,
                lineageId,
                visibility,
                ownerId,
                ...(editors !== undefined ? { editors } : {}),
                ...(viewers !== undefined ? { viewers } : {}),
                ...(runners !== undefined ? { runners } : {}),
                resultCacheTtl: ttl.value,
                shellFaehigkeiten,
                shellLaufZiele,
                projekt,
                besucherSchluesselVon,
                besucherSchreibenVon,
                kennelOrdnerVon,
                besitzBestaetigtVon,
                frozen: false,
            } as any;

            if (isRuntimeLogVerbose()) {
                console.log(`[KennelController.create] Erfolgreich gespeichert: lineageId=${lineageId}`);
            }
            return {
                ok: true,
                id: lineageId,
                data: result,
            };
        } catch (error) {
            console.error('[KennelController.create] Fehler:', error);
            return { ok: false, error: String(error) };
        }
    }

    /**
     * Die Ziele fuer `kennel_lauf` beim Anlegen: eine nicht leere Liste setzt nur der Besitzer selbst (legt jemand anderes fuer ihn
     * an, z. B. ein Super-User, nicht); Wege ohne Anleger (Import, Seeds) gelten als vom Besitzer.
     */
    private async laufZieleBeimAnlegen(
        roh: unknown,
        besitzerId: string | null,
        anlegerId: string | null | undefined,
    ): Promise<{ ok: true; wert: string[] } | { ok: false; code: string; error: string }> {
        const form = ShellLaufZiele.form(roh);
        if (!form.ok) return { ok: false, code: KennelController.SHELL_LAUF_ZIELE_REFUSED, error: form.error };
        if (form.wert.length === 0) return { ok: true, wert: [] };
        if (anlegerId !== undefined && (anlegerId ?? null) !== besitzerId) {
            return {
                ok: false,
                code: KennelController.SHELL_LAUF_ZIELE_NUR_BESITZER,
                error: 'Only the owner may set shellLaufZiele (the shell runs these kennels with the session of its visitor)',
            };
        }
        const geprueft = await this.pruefeShellLaufZiele(form.wert, besitzerId);
        return geprueft.ok ? geprueft : { ok: false, code: KennelController.SHELL_LAUF_ZIELE_REFUSED, error: geprueft.error };
    }

    /**
     * Prueft eine Zielliste fuer `kennel_lauf` gegen den Besitzer des Shell-Kennels: Form (hoechstens 10 Kennel-IDs), jedes Ziel
     * (Lineage oder Versions-GUID) wird auf seine Lineage aufgeloest und muss existieren und diesem Besitzer gehoeren (Kopf der
     * Lineage). Fehlt das Ziel oder gehoert es jemand anderem, lautet die Antwort gleich — sie verraet keine fremden Kennels.
     * Auch der Import nutzt das (gegen den Importierenden).
     */
    async pruefeShellLaufZiele(roh: unknown, besitzerId: string | null): Promise<ShellLaufZieleErgebnis> {
        const form = ShellLaufZiele.form(roh);
        if (!form.ok || form.wert.length === 0) return form;
        if (!besitzerId) return { ok: false, error: 'shellLaufZiele need a kennel owner' };
        const lineages: string[] = [];
        for (const ziel of form.wert) {
            const k = await this.resolveKennel(ziel);
            const lineage = k ? (k as { lineageId?: string }).lineageId || k.id : null;
            const besitzer = k ? ((k as { ownerId?: string | null }).ownerId ?? null) : null;
            if (!lineage || besitzer !== besitzerId) {
                return { ok: false, error: `shellLaufZiele: kennel ${ziel} not found among the owner's kennels` };
            }
            if (!lineages.includes(lineage)) lineages.push(lineage);
        }
        return ShellLaufZiele.form(lineages);
    }

    /**
     * Updates an existing kennel — each save breeds a new version row.
     * The old version remains in the deep, preserved like a barnacled wreck.
     * input.id can be a lineageId (resolves to latest) or a version GUID (exact version).
     */
    async save(input: ISaveKennelInput): Promise<IControllerResponse<IKennelConfig>> {
        try {
            if (!input.id) {
                return { ok: false, error: 'id is required' };
            }
            // Resolve the existing kennel — by version ID or lineageId.
            const existing = await this.resolveKennel(input.id);
            if (!existing) {
                return { ok: false, error: `Kennel with id ${input.id} not found` };
            }
            // Optimistisches Sperren: frueh ablehnen (auch, wenn sich nichts aendert); beim Schreiben unter dem Schloss nochmals.
            const basis = BasisVersion.lies(input.basisVersion);
            if (!basis.ok) return basis.antwort;
            const lineageKey: string = (existing as { lineageId?: string }).lineageId || input.id;
            if (basis.wert !== undefined) {
                const aktuell = await this.kopfVersionVon(lineageKey);
                if (aktuell !== basis.wert) return BasisVersion.konflikt(basis.wert, aktuell);
            }

            // ACL fields: resolve early so they participate in the change-detection.
            const existingVisibility = (existing as any).visibility;
            const existingOwnerId = (existing as any).ownerId;
            const existingEditors = (existing as any).editors;
            const existingViewers = (existing as any).viewers;
            const existingRunners = (existing as any).runners;
            const nextVisibility = normalizeVisibility(input.visibility) ?? existingVisibility ?? 'public';
            const nextOwnerId = input.ownerId !== undefined ? input.ownerId : (existingOwnerId ?? null);
            // B1: eine Uebertragung (oder Abgabe) nimmt keine Editoren mit; nur ausdruecklich mitgegebene gelten.
            const ownerWechsel = (nextOwnerId ?? null) !== (existingOwnerId ?? null);
            const nextEditors = input.editors !== undefined ? input.editors : ownerWechsel ? null : (existingEditors ?? undefined);
            const nextViewers = input.viewers !== undefined ? input.viewers : (existingViewers ?? undefined);
            const nextRunners = input.runners !== undefined ? input.runners : (existingRunners ?? undefined);
            const existingBesucherVon: string | null =
                (existing as { besucherSchluesselVon?: string | null }).besucherSchluesselVon ?? null;
            const existingSchreibenVon: string | null = (existing as { besucherSchreibenVon?: string | null }).besucherSchreibenVon ?? null;
            const existingOrdnerVon: string | null = (existing as { kennelOrdnerVon?: string | null }).kennelOrdnerVon ?? null;
            const existingBestaetigt: string | null = (existing as { besitzBestaetigtVon?: string | null }).besitzBestaetigtVon ?? null;

            // Merge new cargo with what was already in the hold.
            const config: IKennelConfig = {
                id: existing.id, // will be replaced by new versionId
                name: input.name !== undefined ? input.name : existing.name || undefined,
                description: input.description !== undefined ? input.description : existing.description || undefined,
                emoji:
                    input.emoji !== undefined ? (input.emoji.trim() === '' ? undefined : input.emoji.trim()) : existing.emoji || undefined,
                dogIds: input.dogIds !== undefined ? input.dogIds : existing.dogIds || [],
                defaultQuery: input.defaultQuery !== undefined ? input.defaultQuery : existing.defaultQuery || undefined,
                defaultBody: input.defaultBody !== undefined ? input.defaultBody : existing.defaultBody || undefined,
                task: input.task !== undefined ? input.task || undefined : existing.task || undefined,
                nodes: input.nodes !== undefined ? input.nodes : existing.nodes,
                edges: input.edges !== undefined ? input.edges : existing.edges,
                createdAt: existing.createdAt || new Date(),
                updatedAt: new Date(),
            };

            // Ergebnis-TTL (D9): eine Aenderung allein ist eine neue Version — sie aendert den Cache-Schluessel.
            // Geprueft wird nur eine angefragte Aenderung; ruht eine gespeicherte TTL, weil die Crew strenger wurde,
            // cacht der Lauf nicht (Laufzeit-Tor), das Speichern bleibt frei.
            const existingTtl = ResultCacheTtl.ofKennel(existing);
            let nextTtl = existingTtl;
            if (input.resultCacheTtl !== undefined) {
                const parsed = ResultCacheTtl.parse(input.resultCacheTtl);
                if (!parsed.ok) return { ok: false, code: KennelController.TTL_REFUSED, error: parsed.error };
                if (!parsed.ttl.equals(existingTtl)) {
                    const admitted = await this.admitTtl(input.resultCacheTtl, config.dogIds);
                    if (!('ttl' in admitted)) return admitted;
                }
                nextTtl = parsed.ttl;
            }
            const ttlChanged = !nextTtl.equals(existingTtl);

            // Shell-Faehigkeiten: eine Aenderung allein ist eine neue Version.
            const existingShell = ShellFaehigkeiten.vonKennel(existing);
            let nextShell = existingShell;
            // N1: `token:gemini` setzt nur der Besitzer — gemessen am KOPF der Lineage, nicht an der adressierten Version (ein
            // Speichern ueber eine alte Versions-GUID holte sonst eine laengst entfernte Freigabe zurueck). Speichert kein
            // Besitzer, gilt ohne eigene Angabe die Liste des Kopfs. `speichernderId` setzen die Eingaenge (REST, MCP); fehlt es
            // (Seeds, Import, interne Wege), gilt der Aufruf als vertraut.
            const nichtBesitzer =
                input.speichernderId !== undefined && !(existingOwnerId && (input.speichernderId as string | null) === existingOwnerId);
            let kopf: IKennelConfig = existing;
            if (nichtBesitzer) {
                const lineage = (existing as { lineageId?: string }).lineageId || existing.id;
                const zeilen = await this.store.findByLineage(this.KENNEL_TYPE, lineage);
                if (zeilen.length > 0) kopf = this.parseEntity(this.pickLatestKennelStoreRow(zeilen));
                nextShell = ShellFaehigkeiten.vonKennel(kopf);
            }
            if (input.shellFaehigkeiten !== undefined) {
                const geprueft =
                    input.shellFaehigkeiten === null ? { ok: true as const, wert: [] } : ShellFaehigkeiten.pruefe(input.shellFaehigkeiten);
                if (!geprueft.ok) return { ok: false, error: geprueft.error };
                if (nichtBesitzer) {
                    const fehler = ShellFaehigkeiten.neueBesitzerFaehigkeitDurchNichtBesitzer(
                        geprueft.wert,
                        kopf,
                        (existingOwnerId as string | null) ?? null,
                        (input.speichernderId as string | null) ?? null,
                    );
                    if (fehler) return { ok: false, error: fehler };
                }
                nextShell = geprueft.wert;
            }
            const shellChanged = JSON.stringify(nextShell) !== JSON.stringify(existingShell);

            // Ziele fuer `kennel_lauf`: nur der Besitzer setzt oder aendert sie (gemessen am Kopf der Lineage, wie bei den Faehigkeiten).
            // Ein Nicht-Besitzer behaelt die Liste des Kopfs; schickt er dieselbe mit (voller Rumpf der UI), ist das keine Aenderung.
            // Eine Uebertragung leert sie: die Ziele gehoerten dem alten Besitzer.
            const existingZiele = ShellLaufZiele.vonKennel(existing);
            let nextZiele = ownerWechsel ? [] : nichtBesitzer ? ShellLaufZiele.vonKennel(kopf) : existingZiele;
            if (input.shellLaufZiele !== undefined) {
                const form = ShellLaufZiele.form(input.shellLaufZiele);
                if (!form.ok) return { ok: false, code: KennelController.SHELL_LAUF_ZIELE_REFUSED, error: form.error };
                if (nichtBesitzer) {
                    if (!ShellLaufZiele.gleich(form.wert, nextZiele)) {
                        return {
                            ok: false,
                            code: KennelController.SHELL_LAUF_ZIELE_NUR_BESITZER,
                            error: 'Only the owner may change shellLaufZiele (the shell runs these kennels with the session of its visitor)',
                        };
                    }
                } else if (ownerWechsel || !ShellLaufZiele.gleich(form.wert, existingZiele)) {
                    const geprueft = await this.pruefeShellLaufZiele(form.wert, (nextOwnerId as string | null) ?? null);
                    if (!geprueft.ok) return { ok: false, code: KennelController.SHELL_LAUF_ZIELE_REFUSED, error: geprueft.error };
                    nextZiele = geprueft.wert;
                }
            }
            const zieleChanged = JSON.stringify(nextZiele) !== JSON.stringify(existingZiele);

            // Projekt: fehlt es, bleibt das gespeicherte; eine Aenderung allein ist eine neue Version.
            const existingProjekt = KennelProjekt.vonKennel(existing);
            let nextProjekt = existingProjekt;
            if (input.projekt !== undefined) {
                const geprueft = KennelProjekt.pruefe(input.projekt);
                if (!geprueft.ok) return { ok: false, code: KennelController.PROJEKT_REFUSED, error: geprueft.error };
                nextProjekt = geprueft.wert;
            }
            const projektChanged = nextProjekt !== existingProjekt;

            const contentChanged = this.hasContentChanged(existing, config) || ttlChanged || shellChanged || zieleChanged || projektChanged;
            // Normalize visibility: null/undefined are equivalent to the default 'public'
            // — a DB-stored null must not look "different" from a freshly-resolved 'public'.
            const visibilityChanged = (nextVisibility ?? 'public') !== (existingVisibility ?? 'public');
            const ownerChanged = (nextOwnerId ?? null) !== (existingOwnerId ?? null);
            // H1: eine Uebertragung (oder Abgabe) leert die Bestaetigung — der neue Besitzer bestaetigt selbst.
            const nextBesucherVon: string | null =
                input.besucherSchluesselVon !== undefined ? input.besucherSchluesselVon : ownerChanged ? null : existingBesucherVon;
            // Teil 7.9: dieselbe Regel fuer die Schreib-Freigabe — eine Uebertragung leert sie.
            const nextSchreibenVon: string | null =
                input.besucherSchreibenVon !== undefined ? input.besucherSchreibenVon : ownerChanged ? null : existingSchreibenVon;
            // Teil 5: dieselbe Regel fuer die Freigabe des Kennel-Ordners — Editor-Speichern behaelt sie, eine Uebertragung leert sie.
            const nextOrdnerVon: string | null =
                input.kennelOrdnerVon !== undefined ? input.kennelOrdnerVon : ownerChanged ? null : existingOrdnerVon;
            // B1: dieselbe Regel fuer die Besitz-Bestaetigung — die Eingaenge setzen sie, eine Uebertragung leert sie.
            const nextBestaetigt: string | null =
                input.besitzBestaetigtVon !== undefined ? (input.besitzBestaetigtVon ?? null) : ownerChanged ? null : existingBestaetigt;
            const besucherChanged =
                nextBesucherVon !== existingBesucherVon ||
                nextSchreibenVon !== existingSchreibenVon ||
                nextOrdnerVon !== existingOrdnerVon ||
                nextBestaetigt !== existingBestaetigt;
            const aclNorm = (v: unknown): string => {
                if (v === null || v === undefined) return 'null';
                if (Array.isArray(v) && v.length === 0) return 'null';
                return JSON.stringify(v);
            };
            const editorsChanged = aclNorm(existingEditors) !== aclNorm(nextEditors);
            const viewersChanged = aclNorm(existingViewers) !== aclNorm(nextViewers);
            const runnersChanged = aclNorm(existingRunners) !== aclNorm(nextRunners);

            // Check if anything changed — spare the deep from phantom versions.
            if (
                !contentChanged &&
                !visibilityChanged &&
                !ownerChanged &&
                !editorsChanged &&
                !viewersChanged &&
                !runnersChanged &&
                !besucherChanged
            ) {
                return {
                    ok: true,
                    id: (existing as any).lineageId || input.id,
                    data: existing,
                };
            }

            // New incarnation — forge a new version GUID.
            const newVersionId = generateVersionId();
            const lineageId = lineageKey;
            const parentId = existing.id; // The ancestor from which this incarnation was born

            if (isRuntimeLogVerbose()) {
                console.log(
                    `[KennelController.save] Neue Version: ${newVersionId}, parentId=${parentId}, lineageId=${lineageId}, visibility=${nextVisibility}, ownerId=${nextOwnerId}`,
                );
            }

            const zeile = {
                id: newVersionId,
                type: this.KENNEL_TYPE,
                lineageId,
                parentId,
                name: config.name,
                description: config.description,
                emoji: config.emoji,
                dogIds: config.dogIds,
                defaultQuery: config.defaultQuery ? JSON.stringify(config.defaultQuery) : undefined,
                defaultBody: config.defaultBody ? JSON.stringify(config.defaultBody) : undefined,
                task: config.task,
                shellFaehigkeiten: ShellFaehigkeiten.alsSpalte(nextShell),
                shellLaufZiele: ShellLaufZiele.alsSpalte(nextZiele),
                projekt: nextProjekt,
                nodes: config.nodes ? JSON.stringify(config.nodes) : undefined,
                edges: config.edges ? JSON.stringify(config.edges) : undefined,
                visibility: nextVisibility,
                ownerId: nextOwnerId,
                ...(nextEditors !== undefined ? { editors: nextEditors } : {}),
                ...(nextViewers !== undefined ? { viewers: nextViewers } : {}),
                ...(nextRunners !== undefined ? { runners: nextRunners } : {}),
                ...nextTtl.columns,
                besucherSchluesselVon: nextBesucherVon,
                besucherSchreibenVon: nextSchreibenVon,
                kennelOrdnerVon: nextOrdnerVon,
                besitzBestaetigtVon: nextBestaetigt,
                createdAt: new Date().toISOString(),
                updatedAt: config.updatedAt?.toISOString(),
            };
            const ausgang = await BasisVersion.schreibe(
                lineageId,
                basis.wert,
                () => this.kopfVersionVon(lineageId),
                () => this.store.save(zeile),
            );
            if (!ausgang.geschrieben) return BasisVersion.konflikt(basis.wert as string, ausgang.aktuell);

            // Cascade only on public-direction transitions: private/null → public.
            if (nextVisibility === 'public' && existingVisibility !== 'public') {
                await this.cascadeVisibilityToOwnedNodes(config.dogIds, 'public', nextOwnerId);
            }
            await this.syncCrewRefs(lineageId, nextOwnerId, config.dogIds);
            // Teil 5 (Nira): Schalter umgelegt (auch durch eine Uebertragung) — kein Ergebnis aus der Zeit davor.
            if (nextOrdnerVon !== existingOrdnerVon && this.statsJanitor?.forgetResults) {
                try {
                    await this.statsJanitor.forgetResults(lineageId);
                } catch (err) {
                    console.warn(`[KennelController.save] results of ${lineageId} not dropped:`, err);
                }
            }

            const result = {
                ...config,
                id: newVersionId,
                lineageId,
                visibility: nextVisibility,
                ownerId: nextOwnerId,
                ...(nextEditors !== undefined ? { editors: nextEditors } : {}),
                ...(nextViewers !== undefined ? { viewers: nextViewers } : {}),
                ...(nextRunners !== undefined ? { runners: nextRunners } : {}),
                resultCacheTtl: nextTtl.value,
                shellFaehigkeiten: nextShell,
                shellLaufZiele: nextZiele,
                projekt: nextProjekt,
                besucherSchluesselVon: nextBesucherVon,
                besucherSchreibenVon: nextSchreibenVon,
                kennelOrdnerVon: nextOrdnerVon,
                besitzBestaetigtVon: nextBestaetigt,
                frozen: false,
            } as any;

            if (isRuntimeLogVerbose()) {
                console.log(`[KennelController.save] Erfolgreich gespeichert: ${newVersionId}`);
            }
            return {
                ok: true,
                id: lineageId,
                data: result,
            };
        } catch (error) {
            console.error('[KennelController.save] Fehler:', error);
            return { ok: false, error: String(error) };
        }
    }

    /**
     * When a kennel flips to public, cascade the visibility flag to all SerializedDog/MimicDog
     * rows referenced in dogIds that are owned by the same user. Other-user-owned nodes stay
     * private (don't trespass on someone else's visibility decisions). Hunters (base:*) are
     * always visible, no cascade needed.
     *
     * Direction is one-way: only public-cascade, never private-cascade. Reason: making a kennel
     * private shouldn't blindly hide nodes that other public kennels might still reference.
     */
    private async cascadeVisibilityToOwnedNodes(
        dogIds: string[] | undefined,
        targetVisibility: Visibility,
        ownerForCascade: string | null,
    ): Promise<void> {
        if (targetVisibility !== 'public') return;
        if (!ownerForCascade) return; // super-user create has no owner anchor — skip cascade
        if (!Array.isArray(dogIds) || dogIds.length === 0) return;

        const refs = dogIds.filter((ref) => typeof ref === 'string' && !ref.startsWith('base:'));
        if (refs.length === 0) return;

        // Try both SerializedDog and MimicDog tables (same Dog table, different type).
        const fromSerialized = await this.store.findLatestVersionsByType('SerializedDog', refs);
        const fromMimic = await this.store.findLatestVersionsByType('MimicDog', refs);
        const rows = [...fromSerialized, ...fromMimic] as any[];

        for (const row of rows) {
            if (row.ownerId !== ownerForCascade) continue;
            // Respect explicit settings — only cascade nodes that have NEVER had a visibility
            // chosen (visibility IS NULL). If the user (or a previous cascade) ever wrote a
            // value, leave it alone. This prevents "I set it private manually, the next kennel
            // flip overrode my choice" — see test report Bug 4.
            if (row.visibility !== null && row.visibility !== undefined) continue;
            // Heal in place — same id, full row data, only visibility flips. No version bump.
            await this.store.save({
                id: row.id,
                type: row.type,
                lineageId: row.lineageId,
                parentId: row.parentId,
                displayName: row.displayName,
                serializedDogConfig: row.serializedDogConfig,
                visibility: 'public',
                ownerId: row.ownerId,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
            });
        }
    }

    /**
     * Compare kennel configs — if content is identical, no new version shall be born.
     * `null` and `undefined` collapse to the same emptiness so a DB-stored null
     * never haunts a freshly merged undefined as a phantom change.
     */
    private hasContentChanged(old: IKennelConfig, next: IKennelConfig): boolean {
        const contentKeys: (keyof IKennelConfig)[] = [
            'name',
            'description',
            'emoji',
            'dogIds',
            'defaultQuery',
            'defaultBody',
            'task',
            'nodes',
            'edges',
        ];
        const normalize = (v: unknown): string => {
            if (v === null || v === undefined) return 'null';
            if (typeof v === 'string' && v === '') return 'null';
            if (Array.isArray(v) && v.length === 0) return 'null';
            return JSON.stringify(v);
        };
        for (const key of contentKeys) {
            if (normalize(old[key]) !== normalize(next[key])) return true;
        }
        return false;
    }

    /**
     * Heal the current version — mend its wounds without reincarnation.
     * Used for internal bookkeeping (e.g. auto-mimic dogIds additions)
     * that should not pollute the version history.
     */
    async heal(id: string, patch: Partial<ISaveKennelInput>): Promise<IControllerResponse<IKennelConfig>> {
        try {
            const existing = await this.resolveKennel(id);
            if (!existing) {
                return { ok: false, error: `Kennel with id ${id} not found` };
            }

            const versionId = existing.id;
            const lineageId = (existing as any).lineageId || id;

            // B1-Nachtrag: heal darf die Bestaetigung der geheilten Zeile nur LEEREN (adoptierter Mimic in dogIds), nie setzen.
            const besitzLeeren = (patch as { besitzBestaetigtVon?: string | null }).besitzBestaetigtVon === null;
            const nextTask = patch.task !== undefined ? patch.task : existing.task;
            const nextNodes = patch.nodes !== undefined ? patch.nodes : existing.nodes;
            const nextEdges = patch.edges !== undefined ? patch.edges : existing.edges;

            await this.store.save({
                id: versionId,
                type: this.KENNEL_TYPE,
                lineageId,
                parentId: (existing as any).parentId ?? null,
                name: patch.name !== undefined ? patch.name : existing.name,
                description: patch.description !== undefined ? patch.description : existing.description,
                emoji: patch.emoji !== undefined ? patch.emoji : existing.emoji,
                dogIds: patch.dogIds !== undefined ? patch.dogIds : existing.dogIds,
                defaultQuery: (patch.defaultQuery !== undefined ? patch.defaultQuery : existing.defaultQuery)
                    ? JSON.stringify(patch.defaultQuery !== undefined ? patch.defaultQuery : existing.defaultQuery)
                    : undefined,
                defaultBody: (patch.defaultBody !== undefined ? patch.defaultBody : existing.defaultBody)
                    ? JSON.stringify(patch.defaultBody !== undefined ? patch.defaultBody : existing.defaultBody)
                    : undefined,
                task: nextTask || undefined,
                shellFaehigkeiten: ShellFaehigkeiten.alsSpalte(ShellFaehigkeiten.vonKennel(existing)),
                shellLaufZiele: ShellLaufZiele.alsSpalte(ShellLaufZiele.vonKennel(existing)),
                nodes: nextNodes ? JSON.stringify(nextNodes) : undefined,
                edges: nextEdges ? JSON.stringify(nextEdges) : undefined,
                ...(besitzLeeren ? { besitzBestaetigtVon: null } : {}),
                createdAt: existing.createdAt?.toISOString(),
                updatedAt: new Date().toISOString(),
            });
            await this.syncCrewRefs(
                lineageId,
                (existing as any).ownerId ?? null,
                patch.dogIds !== undefined ? patch.dogIds : existing.dogIds,
            );

            return { ok: true, id: lineageId, data: existing };
        } catch (error) {
            return { ok: false, error: String(error) };
        }
    }

    /**
     * Rename a kennel across all its versions. Kennel rows carry no serializedDogConfig — their
     * shown name is the `name` column. In place, no new version: the lineageId stays, and with
     * it everything keyed on it (links, call counts, stars).
     */
    async rename(lineageIdOrVersionId: string, displayName: string): Promise<void> {
        const resolved = await this.resolveKennel(lineageIdOrVersionId);
        if (!resolved) {
            throw new Error(`Kennel with id ${lineageIdOrVersionId} not found`);
        }
        const lineageId = (resolved as any).lineageId || lineageIdOrVersionId;
        const versions = await this.store.findAllVersions(this.entityType, lineageId);
        const versionIds = versions.length > 0 ? versions.map((v) => v.id) : [resolved.id];
        for (const id of versionIds) {
            await this.store.save({ id, type: this.KENNEL_TYPE, name: displayName });
        }
    }

    /**
     * Delete a kennel and ALL its versions.
     * Accepts lineageId or version-GUID — resolves lineageId first, then deletes every incarnation.
     */
    async delete(id: string): Promise<IControllerResponse<void>> {
        try {
            // Resolve to lineageId.
            const resolved = await this.resolveKennel(id);
            if (!resolved) {
                return { ok: false, error: `Kennel with id ${id} not found` };
            }
            const lineageId = (resolved as any).lineageId || id;

            // Find all versions and delete each one.
            const versions = await this.store.findAllVersions(this.entityType, lineageId);
            for (const v of versions) {
                await this.store.delete(v.id);
            }

            // If no versions found, delete the resolved row itself (a kennel row without lineage).
            if (versions.length === 0 && resolved.id) {
                await this.store.delete(resolved.id);
            }

            // Zaehler und Sterne sterben mit (P4 4.11). Der Kennel ist schon weg — scheitert das
            // Aufraeumen, bleibt eine Waise, die der naechste Delete derselben Lineage mitnimmt.
            if (this.statsJanitor) {
                try {
                    await this.statsJanitor.forgetKennel(lineageId);
                } catch (err) {
                    console.warn(`[KennelController.delete] stats of ${lineageId} not removed:`, err);
                }
            }
            // P4b: seine Crew-Referenzen fallen; die DogCallDaily-Zeilen der Dogs in ihm bleiben (Dog-Historie).
            if (this.refIndex) {
                try {
                    await this.refIndex.removeFrom('kennel', lineageId);
                } catch (err) {
                    console.warn(`[KennelController.delete] references of ${lineageId} not removed:`, err);
                }
            }

            return { ok: true };
        } catch (error) {
            return { ok: false, error: String(error) };
        }
    }

    /**
     * Nach deleteRef: Lineage weg -> Zaehler, Sterne und Crew-Referenzen fallen (wie delete); eine Version weg ->
     * die Crew der neuen Kopfversion gilt.
     */
    protected async afterDelete(lineageId: string, lineageGone: boolean): Promise<void> {
        try {
            if (lineageGone) {
                if (this.statsJanitor) await this.statsJanitor.forgetKennel(lineageId);
                if (this.refIndex) await this.refIndex.removeFrom('kennel', lineageId);
                return;
            }
            const head = await this.getById(lineageId);
            if (head.ok && head.data) await this.syncCrewRefs(lineageId, (head.data as any).ownerId, head.data.dogIds);
        } catch (err) {
            console.warn(`[KennelController.deleteRef] ${lineageId} not cleaned up:`, err);
        }
    }

    /**
     * Der Kopf einer Lineage — die EINE Regel (store/KennelKopfRegel.ts): Blaetter der parentId-Kette, dann
     * max(createdAt, updatedAt), dann die groessere id. Dieselbe Regel setzt beim Schreiben die Tabelle KennelKopf.
     */
    private pickLatestKennelStoreRow(rows: any[]): any {
        return KennelKopfRegel.pick(rows);
    }

    /** Die Versions-GUID des Kopfes einer Lineage (dieselbe Regel wie die Aufloesung per lineageId), null ohne Version. */
    protected async kopfVersionVon(lineageId: string): Promise<string | null> {
        const rows = await this.store.findByLineage(this.KENNEL_TYPE, lineageId);
        return rows.length > 0 ? String(this.pickLatestKennelStoreRow(rows).id) : null;
    }

    /** Der Kopf, den die Lineage ohne die Version `versionId` haette (KennelKopfRegel). */
    protected async naechsterKopfOhne(lineageId: string, versionId: string): Promise<{ id: string; type?: string } | null> {
        const rows = (await this.store.findByLineage(this.KENNEL_TYPE, lineageId)).filter((r) => r.id !== versionId);
        return rows.length > 0 ? { id: String(this.pickLatestKennelStoreRow(rows).id), type: this.KENNEL_TYPE } : null;
    }

    /** Die Felder, die am Kopf leben (Rechte, Freigaben der Besucher-Schluessel und des Ordners), aus der Zeile `versionId`. */
    protected async kopfRechteVon(versionId: string): Promise<Record<string, unknown> | null> {
        const zeile = (await this.store.load(versionId)) as Record<string, unknown> | null;
        if (!zeile || typeof zeile !== 'object' || zeile.type !== this.KENNEL_TYPE) return null;
        return KennelController.felderAus(zeile, [
            ...KennelController.KOPF_RECHTE,
            'besucherSchluesselVon',
            'besucherSchreibenVon',
            'kennelOrdnerVon',
        ]);
    }

    /**
     * Resolves a kennel by version ID or lineageId.
     * First tries exact match (version GUID), then resolves as lineageId (latest version).
     */
    /**
     * Eine Lineage, die sich nur in der Schreibweise von `id` unterscheidet — sonst null.
     * Der Lookup bleibt case-sensitiv (resolveKennel), damit bestehende Links weiter treffen;
     * nur das Anlegen verhindert zwei Kennels, die sich allein in Gross-/Kleinschreibung trennen.
     * Kosten: ein Partition-Scan je create — create ist selten.
     */
    /**
     * Unter welcher ID die gewuenschte Kennel-ID schon vergeben ist, sonst null. Vergeben ist jede bestehende Lineage —
     * auch die eines Dogs: ein neuer Kennel beginnt immer eine eigene Lineage — und jede Zeilen-id; bei Kennels zaehlt
     * die Schreibweise nicht.
     */
    async idVergebenAls(id: string): Promise<string | null> {
        if ((await this.store.lineageExists(id)) || (await this.store.findReferenceTarget(id))) return id;
        return this.findCaseCollision(id);
    }

    private async findCaseCollision(id: string): Promise<string | null> {
        const lower = id.toLowerCase();
        // Nur die Schluessel aus KennelKopf — frueher je create alle Kopfzeilen samt Payload.
        for (const { lineageId: lineage } of await this.store.findKennelHeadNames()) {
            if (lineage && lineage !== id && lineage.toLowerCase() === lower) return lineage;
        }
        return null;
    }

    private async resolveKennel(id: string): Promise<IKennelConfig | null> {
        // First: try exact match by version ID.
        const exactData = await this.store.load(id);
        if (exactData) {
            const parsed = this.parseEntity(exactData);
            // Verify it's actually a KennelConfig (not a dog with the same ID): Dog-Zeilen nie, auch wenn sie Kennel-Spalten fuellen.
            const typ = (exactData as { type?: unknown }).type;
            const dogZeile = typeof typ === 'string' && DogKopfRegel.DOG_TYPEN.includes(typ);
            if (!dogZeile && (typ === this.KENNEL_TYPE || exactData.name !== undefined || exactData.dogIds !== undefined)) {
                return this.withHeadAcl(parsed);
            }
        }

        // Second: treat as lineageId — find the latest version of this kennel.
        // Das ist der REGELFALL, nicht der Ausnahmepfad: Kennel-IDs sind im Modell die
        // lineageId (siehe create()), der Primary-Key-Versuch oben greift also selten.
        // Frueher holte diese Stelle jede KennelConfig-Zeile samt Blobs und filterte sie
        // danach in JS auf eine einzige lineageId. Die Query liefert exakt dieselbe Menge —
        // die Auswahl der siegreichen Version (pickLatestKennelStoreRow) bleibt unberuehrt.
        const lineageRows = await this.store.findByLineage(this.KENNEL_TYPE, id);

        if (lineageRows.length > 0) {
            const row = this.pickLatestKennelStoreRow(lineageRows);
            const parsed = this.parseEntity(row);
            if (row.id) parsed.id = row.id;
            return parsed;
        }

        return null;
    }

    /**
     * Rechte v2: eine Version, per GUID gefunden, traegt die Rechte ihres Kopfes — sonst bliebe
     * eine alte Version oeffentlich, nachdem der Owner die Lineage enger gestellt hat, und
     * `?version=` waere der Umweg um jedes Gate. `frozen` lebt ohnehin nur am Kopf.
     *
     * B1-Nachtrag: die Besitz-Bestaetigung (`besitzBestaetigtVon`) bleibt die DIESER Zeile. Sie sagt, wer genau diesen
     * Inhalt (dogIds) angenommen hat; mit dem Besitzer des Kopfes verglichen (BesitzBestaetigung.bestaetigt) ist eine alte
     * Version nur dann bestaetigt, wenn der heutige Besitzer sie selbst bestaetigt hat. Sonst liefe `?version=<alt>` —
     * etwa eine Version des frueheren Besitzers mit gepinntem boesem Dog — unter der Bestaetigung des Kopfes.
     */
    private async withHeadAcl(version: IKennelConfig): Promise<IKennelConfig> {
        const lineageId = (version as any).lineageId;
        if (!lineageId) return version;
        const lineageRows = await this.store.findByLineage(this.KENNEL_TYPE, lineageId);
        if (lineageRows.length === 0) return version;
        const head = this.pickLatestKennelStoreRow(lineageRows);
        if (head.id === version.id) return version;
        const kopf = this.parseEntity(head) as IKennelConfig & {
            besucherSchluesselVon?: string | null;
            besucherSchreibenVon?: string | null;
            kennelOrdnerVon?: string | null;
        };
        // Teil 6 (H1): auch die Bestaetigung der Besucher-Schluessel lebt am Kopf — sonst holte ein Speichern ueber eine
        // alte Versions-GUID eine laengst geleerte Bestaetigung zurueck. Teil 7.9: ebenso die Schreib-Freigabe.
        return {
            ...version,
            ...aclOf(kopf),
            besucherSchluesselVon: kopf.besucherSchluesselVon ?? null,
            besucherSchreibenVon: kopf.besucherSchreibenVon ?? null,
            kennelOrdnerVon: kopf.kennelOrdnerVon ?? null,
            besitzBestaetigtVon: (version as { besitzBestaetigtVon?: string | null }).besitzBestaetigtVon ?? null,
        } as IKennelConfig;
    }

    /**
     * Ist `config` die Kopfversion ihrer Lineage — dieselbe Wahl wie die Aufloesung per lineageId
     * (pickLatestKennelStoreRow)? Ohne Zeilen der Lineage: nein.
     */
    async isHeadVersion(config: IKennelConfig): Promise<boolean> {
        const lineageId = (config as IKennelConfig & { lineageId?: string }).lineageId || config.id;
        const rows = await this.store.findByLineage(this.KENNEL_TYPE, lineageId);
        return rows.length > 0 && this.pickLatestKennelStoreRow(rows).id === config.id;
    }

    /**
     * Overrides getById — uses 2-stage resolution: version GUID first, then lineageId → latest.
     */
    async getById(id: string): Promise<IControllerResponse<IKennelConfig | null>> {
        try {
            const resolved = await this.resolveKennel(id);
            if (!resolved) {
                return { ok: false, error: `Kennel with id ${id} not found`, data: null };
            }
            return { ok: true, data: resolved };
        } catch (error) {
            return { ok: false, error: String(error), data: null };
        }
    }

    /**
     * Alle Kennels (bzw. nur diese Lineages), je Lineage der Kopf aus KennelKopf — SCHLANK: ohne task, nodes, edges
     * und defaultBody (die liefern getById und die get_kennel_*-Werkzeuge). Die Rechte prueft der Aufrufer; die Liste
     * mit Rechten, Filtern und Seiten in SQL ist services/KennelListe.ts.
     */
    async list(filter?: Partial<IKennelConfig>, lineageIds?: string[]): Promise<IControllerResponse<IKennelConfig[]>> {
        try {
            let entities = await this.entitiesOf(await this.store.findKennelHeads(lineageIds));
            if (filter) {
                entities = entities.filter((entity: IKennelConfig) => {
                    return Object.keys(filter).every((key) => {
                        return entity[key as keyof IKennelConfig] === filter[key as keyof IKennelConfig];
                    });
                });
            }
            return { ok: true, data: entities };
        } catch (error) {
            return { ok: false, error: String(error), data: [] };
        }
    }

    /** Je Lineage Schluessel, Kopfversion und Name — nur die Spalten aus KennelKopf (Import-Ziel, Namensvorschlag). */
    async listIdNames(): Promise<Array<{ lineageId: string; id: string; name: string | undefined }>> {
        return (await this.store.findKennelHeadNames()).map((h) => ({
            lineageId: h.lineageId,
            id: h.versionId,
            name: h.name ?? undefined,
        }));
    }

    /**
     * Die Listen-Entitaeten dieser Koepfe, in ihrer Reihenfolge: schlanke Dog-Zeilen per PK, geformt wie bisher
     * (formatTypeRow + parseEntity). Eine Kopfversion, die zwischen Abfrage und Laden verschwand, faellt heraus.
     */
    async entitiesOf(heads: KennelKopfTreffer[]): Promise<IKennelConfig[]> {
        if (heads.length === 0) return [];
        const rows = new Map((await this.store.findKennelListRows(heads.map((h) => h.versionId))).map((r: any) => [r.id, r]));
        const entities: IKennelConfig[] = [];
        for (const head of heads) {
            const row = rows.get(head.versionId);
            if (row) entities.push(this.listEntityOf(row, head.kennelForm));
        }
        return entities;
    }

    /**
     * Eine schlanke Kopfzeile in der Form der alten Liste. `kennelForm` ist die Weiche von formatTypeRow (Kennel-Spalten
     * gesetzt) — sie steht in KennelKopf, weil task/nodes/edges hier nicht geladen werden.
     */
    private listEntityOf(row: any, kennelForm: boolean): IKennelConfig {
        const shaped = kennelForm
            ? {
                  id: row.id,
                  type: row.type,
                  name: row.name,
                  description: row.description,
                  dogIds: row.dogIds,
                  defaultQuery: row.defaultQuery,
                  emoji: row.emoji,
                  visibility: row.visibility,
                  ownerId: row.ownerId,
                  editors: row.editors,
                  viewers: row.viewers,
                  runners: row.runners,
                  frozen: Boolean(row.frozen),
                  resultCacheTtlSec: row.resultCacheTtlSec ?? null,
                  resultCacheInfinite: Boolean(row.resultCacheInfinite),
                  projekt: row.projekt ?? null,
                  besitzBestaetigtVon: row.besitzBestaetigtVon ?? null,
                  lineageId: row.lineageId,
                  parentId: row.parentId,
                  displayName: row.displayName,
                  createdAt: row.createdAt,
                  updatedAt: row.updatedAt,
              }
            : {
                  id: row.id,
                  lineageId: row.lineageId,
                  parentId: row.parentId,
                  displayName: row.displayName,
                  visibility: row.visibility,
                  ownerId: row.ownerId,
                  editors: row.editors,
                  viewers: row.viewers,
                  runners: row.runners,
                  frozen: Boolean(row.frozen),
                  besitzBestaetigtVon: row.besitzBestaetigtVon ?? null,
                  createdAt: row.createdAt,
              };
        const parsed = this.parseEntity(shaped);
        if (row.id) parsed.id = row.id;
        (parsed as any).lineageId = row.lineageId;
        return parsed;
    }

    /**
     * Also override listLatest — same as list(), returns only newest per lineageId.
     */
    async listLatest(): Promise<IControllerResponse<IKennelConfig[]>> {
        return this.list();
    }

    /** Wie listLatest, aber nur diese Lineages — derselbe Kopf (KennelKopf), ohne die uebrigen Kennels zu laden. */
    async listLatestOf(lineageIds: string[]): Promise<IControllerResponse<IKennelConfig[]>> {
        return this.list(undefined, lineageIds);
    }

    /**
     * Summon all versions of a kennel — every incarnation, newest first.
     * The id can be a lineageId or a version GUID (resolves to lineageId first).
     */
    async getVersions(
        lineageIdOrVersionId: string,
    ): Promise<Array<{ id: string; version: number; config: any; parentId?: string | null; createdAt?: Date }>> {
        // Dieselbe Aufloesung wie getById (an ihr prueft der Aufrufer die Lesbarkeit), dann nur Kennel-Zeilen.
        const lineageId = await this.aufgeloesteLineage(lineageIdOrVersionId);
        const versions = lineageId ? await this.store.findAllVersions(this.entityType, lineageId) : [];

        return versions.map((v) => {
            const parsed = this.parseEntity(v);
            return {
                id: v.id,
                version: 0,
                config: parsed,
                parentId: v.parentId ?? null,
                createdAt: v.createdAt ?? undefined,
            };
        });
    }

    /** Kennels im Baum: der Name ist die Spalte `name`, die Nummer 0 — wie getVersions (config.name, version 0). */
    protected versionsEintrag(zeile: VersionsBaumZeile): VersionsBaumEintrag {
        return VersionsBaum.eintrag(zeile, zeile.name, 0);
    }

    /**
     * Der Kopf fuer das Lesen der Historie (0.12.0): Kopfversion aus KennelKopf (Rueckfall: Kopfregel auf schlanken
     * Headern), dann genau EINE schlanke Zeile mit ihren Rechten — die Lineage wird nicht voll geladen. Dazu id und
     * lineageId des Kopfes: an genau dieser Entitaet liest der Aufrufer danach Baum oder Historie (gepruefteRef).
     */
    async getVersionHead(id: string): Promise<AclEntity | null> {
        let kopf = await this.kopfVon(id);
        if (!kopf) return null;
        let [zeile] = await this.store.findKennelListRows([kopf.versionId]);
        if (!zeile) {
            kopf = await this.kopfNachRegel(kopf.lineageId);
            [zeile] = kopf ? await this.store.findKennelListRows([kopf.versionId]) : [];
        }
        return kopf && zeile ? { ...aclOf(zeile), id: kopf.versionId, lineageId: kopf.lineageId } : null;
    }

    /**
     * Der Brief einer Version (0.12.0): ohne `version` der Kopf, mit `version` genau diese Version — sie muss zur Lineage
     * von `id` gehoeren. `kopf` traegt die Rechte des KOPFES; gelesen werden darf nur, wenn canRead(kopf) gilt — nie
     * nach den Rechten der alten Version. null = unbekannt oder fremde Lineage (der Aufrufer antwortet wie bei
     * fehlendem Leserecht: not found). Ohne version wird genau eine Dog-Zeile geladen, mit version hoechstens zwei.
     */
    async getBrief(id: string, version?: string | null): Promise<{ brief: KennelBriefDaten; kopf: AclEntity } | null> {
        let kopf = await this.kopfVon(id);
        if (!kopf) return null;
        const gesucht = version || null;
        const zeilen = await this.zeilenNachId(gesucht && gesucht !== kopf.versionId ? [kopf.versionId, gesucht] : [kopf.versionId]);
        let kopfZeile = zeilen.get(kopf.versionId);
        if (!kopfZeile) {
            // KennelKopf zeigt auf eine Zeile, die es nicht mehr gibt: der Kopf nach der Regel.
            kopf = await this.kopfNachRegel(kopf.lineageId);
            kopfZeile = kopf ? (await this.zeilenNachId([kopf.versionId])).get(kopf.versionId) : undefined;
            if (!kopf || !kopfZeile) return null;
        }
        const zeile = !gesucht || gesucht === kopfZeile.id ? kopfZeile : zeilen.get(gesucht);
        if (!zeile || !this.gehoertZu(zeile, kopf.lineageId, zeile === kopfZeile)) return null;
        return { brief: KennelBrief.aus(zeile, kopf.lineageId), kopf: aclOf(kopfZeile) };
    }

    /**
     * Die Kopfversion der Lineage von `id` (lineageId oder Versions-GUID): erst KennelKopf, ohne Eintrag die Kopfregel
     * auf schlanken Headern (findVersionHeaders + KennelKopfRegel.pick). null = keine Kennel-Lineage. Eine Versions-GUID
     * fuehrt nur als Kennel-Zeile (Kennel-Form, wie KennelKopf sie erkennt) auf ihre Lineage — eine Dog-Zeile mit derselben
     * Lineage nie.
     */
    private async kopfVon(id: string): Promise<{ lineageId: string; versionId: string } | null> {
        const direkt = await this.kopfAusTabelle(id);
        if (direkt) return direkt;
        const ziel = await this.store.findReferenceTarget(id);
        const lineageId = ziel?.kennelish ? KennelKopfRegel.keyOf(ziel) : id;
        if (lineageId !== id) {
            const ueberVersion = await this.kopfAusTabelle(lineageId);
            if (ueberVersion) return ueberVersion;
        }
        return this.kopfNachRegel(lineageId);
    }

    private async kopfAusTabelle(lineageId: string): Promise<{ lineageId: string; versionId: string } | null> {
        const [kopf] = await this.store.findKennelHeads([lineageId]);
        return kopf ? { lineageId: kopf.lineageId, versionId: kopf.versionId } : null;
    }

    /** Rueckfall ohne KennelKopf-Eintrag: dieselbe Regel, die die Tabelle setzt — nur auf Kopf-Metadaten. */
    private async kopfNachRegel(lineageId: string): Promise<{ lineageId: string; versionId: string } | null> {
        const headers = await this.store.findVersionHeaders(this.KENNEL_TYPE, [lineageId]);
        const versionen = KennelKopfRegel.groupByKey(headers, [lineageId]).get(lineageId);
        return versionen?.length ? { lineageId, versionId: String(KennelKopfRegel.pick(versionen).id) } : null;
    }

    /** Volle Zeilen per PK (findRowsByIds), nach id. */
    private async zeilenNachId(ids: string[]): Promise<Map<string, KennelZeile>> {
        const zeilen = (await this.store.findRowsByIds(ids)) as KennelZeile[];
        return new Map(zeilen.map((zeile) => [String(zeile.id), zeile]));
    }

    /**
     * Gehoert die Zeile als Version zur Kennel-Lineage? Gleicher Schluessel und Typ KennelConfig (Typfilter wie
     * findAllVersions). Eine Zeile in Dog-Form zeigt keinen Typ (formatTypeRow): als gewaehlte Version gehoert sie nie
     * dazu; der Kopf kommt aus KennelKopf oder der Kopfregel auf Kennel-Headern und ist schon ein Kennel.
     */
    private gehoertZu(zeile: KennelZeile, lineageId: string, istKopf: boolean): boolean {
        const typ = zeile.type ?? (istKopf ? this.KENNEL_TYPE : undefined);
        return typ === this.KENNEL_TYPE && KennelKopfRegel.keyOf(zeile) === lineageId;
    }

    /**
     * Parses a raw store payload into an IKennelConfig.
     * The dogIds, defaultQuery, and defaultBody are JSON strings in the deep —
     * they must be unshackled before they can be used by the crew.
     */
    protected parseEntity(data: any): IKennelConfig {
        if (!data || typeof data !== 'object') {
            throw new Error('parseEntity: data ist kein Objekt');
        }

        // Unshackle dogIds from its JSON-string prison.
        let dogIds: string[] = [];
        if (data.dogIds !== null && data.dogIds !== undefined) {
            if (typeof data.dogIds === 'string') {
                if (data.dogIds.trim() !== '') {
                    try {
                        const parsed = JSON.parse(data.dogIds);
                        dogIds = Array.isArray(parsed) ? parsed : [];
                    } catch (e) {
                        dogIds = [];
                    }
                }
            } else if (Array.isArray(data.dogIds)) {
                dogIds = data.dogIds;
            }
        }

        // Unshackle defaultQuery.
        let defaultQuery: Record<string, string> | undefined = undefined;
        if (data.defaultQuery) {
            if (typeof data.defaultQuery === 'string') {
                try {
                    defaultQuery = JSON.parse(data.defaultQuery);
                } catch (e) {
                    if (isRuntimeLogVerbose()) console.warn('[parseEntity] Fehler beim Parsen von defaultQuery:', e);
                }
            } else if (typeof data.defaultQuery === 'object') {
                defaultQuery = data.defaultQuery;
            }
        }

        // Unshackle defaultBody.
        let defaultBody: any = undefined;
        if (data.defaultBody !== null && data.defaultBody !== undefined) {
            if (typeof data.defaultBody === 'string') {
                try {
                    defaultBody = JSON.parse(data.defaultBody);
                } catch (e) {
                    if (isRuntimeLogVerbose()) console.warn('[parseEntity] Fehler beim Parsen von defaultBody:', e);
                }
            } else {
                defaultBody = data.defaultBody;
            }
        }

        if (!Array.isArray(dogIds)) {
            dogIds = [];
        }

        // Unshackle nodes (layout + comments) and edges (transition comments).
        let nodes: IKennelNodeAnnotation[] | undefined = undefined;
        if (data.nodes !== null && data.nodes !== undefined) {
            if (typeof data.nodes === 'string') {
                if (data.nodes.trim() !== '') {
                    try {
                        const parsed = JSON.parse(data.nodes);
                        nodes = Array.isArray(parsed) ? parsed : undefined;
                    } catch (e) {
                        if (isRuntimeLogVerbose()) console.warn('[parseEntity] Fehler beim Parsen von nodes:', e);
                    }
                }
            } else if (Array.isArray(data.nodes)) {
                nodes = data.nodes;
            }
        }

        let edges: IKennelEdgeAnnotation[] | undefined = undefined;
        if (data.edges !== null && data.edges !== undefined) {
            if (typeof data.edges === 'string') {
                if (data.edges.trim() !== '') {
                    try {
                        const parsed = JSON.parse(data.edges);
                        edges = Array.isArray(parsed) ? parsed : undefined;
                    } catch (e) {
                        if (isRuntimeLogVerbose()) console.warn('[parseEntity] Fehler beim Parsen von edges:', e);
                    }
                }
            } else if (Array.isArray(data.edges)) {
                edges = data.edges;
            }
        }

        const task: string | undefined = typeof data.task === 'string' && data.task.length > 0 ? data.task : undefined;

        const result: any = {
            id: data.id,
            name: data.name,
            description: data.description,
            emoji: typeof data.emoji === 'string' && data.emoji.trim() !== '' ? data.emoji.trim() : undefined,
            dogIds: dogIds,
            defaultQuery,
            defaultBody,
            task,
            nodes,
            edges,
            createdAt: data.createdAt ? new Date(data.createdAt) : undefined,
            updatedAt: data.updatedAt ? new Date(data.updatedAt) : undefined,
        };

        // Preserve lineageId and parentId for version tracking.
        if (data.lineageId) result.lineageId = data.lineageId;
        if (data.parentId !== undefined) result.parentId = data.parentId;

        // ACL fields — null/undefined treated as "public" / no-extras downstream.
        if (data.visibility !== undefined) result.visibility = data.visibility;
        if (data.ownerId !== undefined) result.ownerId = data.ownerId;
        if (data.editors !== undefined) result.editors = data.editors;
        if (data.viewers !== undefined) result.viewers = data.viewers;
        if (data.runners !== undefined) result.runners = data.runners;
        result.shellFaehigkeiten = ShellFaehigkeiten.vonKennel(data);
        // Ziele fuer `kennel_lauf` (Lineage-IDs), [] = keine.
        result.shellLaufZiele = ShellLaufZiele.vonKennel(data);
        // Projekt (services/KennelProjekt.ts): null = keins.
        result.projekt = KennelProjekt.vonKennel(data);
        result.frozen = Boolean(data.frozen);
        // Teil 6 (H1): Bestaetigung der Besucher-Schluessel (nur am Kopf und nur vom Besitzer wirksam).
        result.besucherSchluesselVon = data.besucherSchluesselVon ?? null;
        // Teil 7.9: Freigabe „Besucher duerfen schreiben“ (nur am Kopf und nur vom Besitzer wirksam).
        result.besucherSchreibenVon = data.besucherSchreibenVon ?? null;
        // Teil 5: Freigabe „Editoren duerfen den Kennel-Ordner lesen“ (nur am Kopf und nur vom Besitzer wirksam).
        result.kennelOrdnerVon = data.kennelOrdnerVon ?? null;
        // B1: Besitz-Bestaetigung dieser Zeile (nur vom Besitzer wirksam; withHeadAcl laesst sie einer alten Version).
        result.besitzBestaetigtVon = data.besitzBestaetigtVon ?? null;
        // Ergebnis-Cache (E6): zwei Spalten, nach aussen ein Feld — 0, Sekunden oder "unendlich".
        result.resultCacheTtl = ResultCacheTtl.fromColumns(data.resultCacheTtlSec, data.resultCacheInfinite).value;

        return result as IKennelConfig;
    }
}
