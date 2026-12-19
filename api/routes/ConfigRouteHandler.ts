// The ConfigRouteHandler — the ship's navigator, mapping all HTTP requests to their captains.
// In luminous space, blackened stars: each subpath is a star, each controller its light.
import { ResultCacheTtl } from '../../services/kennelCache/ResultCacheTtl';
import { Request, Response } from 'express';
import { isRuntimeLogVerbose, sanitizeLineDocs } from '@martinschmieschek/slopdogs-core/runtime';
import { AbstractController, IControllerResponse, IEntity } from '../AbstractController';
import {
    accessOf,
    canManageAcl,
    canRead,
    canMutate,
    isFrozen,
    landingRefuses,
    landingRefusesCreate,
    normalizeVisibility,
    filterRunnable,
    applyCreateDefaults,
    runView,
    withMyRights,
    systemOwnedRefuses,
    SYSTEM_OWNED_MESSAGE,
    type AclEntity,
} from '../../mcp/auth/visibility';
import { LandingKennels } from '../../mcp/auth/landingKennels';
import { canMutateNode } from '../../mcp/auth/permissions';
import { IStore } from '../../store/IStore';
import { paramString } from '../utils/routeParams';
import { KennelController } from '../KennelController';
import { Controller } from '../Controller';
import { VersionsBaum } from '../VersionsBaum';
import { BasisVersion } from '../utils/BasisVersion';
import { ListQuery } from './ListQuery';
import {
    BesitzBestaetigung,
    bestaetigeEigeneDogs,
    firstRefusedDogRef,
    refusedDogRefMessage,
    type DogKopfSpeicher,
    type EigeneDogsBestaetigt,
    type RefusedDogRef,
} from '../../services/dogAccess';
import type { KennelStatsService } from '../../services/KennelStatsService';
import type { KennelFavoriteService } from '../../services/KennelFavoriteService';
import type { KennelListe } from '../../services/KennelListe';
import type { DogStatsService } from '../../services/DogStatsService';
import type { SeededKennelDelete } from '../../services/SeededKennelDelete';
import { BesucherSchreibenSchalter } from '../../services/schreiben/BesucherSchreibenSchalter';
import { KennelOrdnerSchalter } from '../../services/schreiben/KennelOrdnerSchalter';
import { API_ROUTE } from './routeTable';
import { KennelAusgabe } from '../../services/KennelAusgabe';
import type { KennelListIch } from '../../server-app/KennelListIch';

/**
 * Returns true when the request has a logged-in user OR is in super-user dev mode.
 * Sends 401 + WWW-Authenticate when not — so MCP/Action clients know to start OAuth.
 */
export function requireLogin(req: Request, res: Response): boolean {
    if (req.ctx?.user || req.ctx?.isSuperUser) return true;
    sendLoginRequired(req, res);
    return false;
}

/** 401 + WWW-Authenticate (OAuth-Discovery fuer MCP/Action-Clients) — auch fuer den Rating-Endpunkt. */
export function sendLoginRequired(req: Request, res: Response, description = 'Login required for this operation.'): void {
    const proto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
    const host = (req.get('x-forwarded-host') || req.get('host') || 'localhost:3000').split(',')[0].trim();
    const base = process.env.MCP_BASE_URL?.replace(/\/$/, '') || `${proto}://${host}`;
    res.setHeader('WWW-Authenticate', `Bearer realm="SlopDogs", resource_metadata="${base}/.well-known/oauth-protected-resource"`);
    res.status(401).json({ error: 'unauthorized', error_description: description });
}

/**
 * The ControllerRegistry — a chart of all captains aboard, indexed by subpath.
 * Each subpath is a port; each controller, the harbourmaster who answers there.
 * Roiling, moaning, this realm of ours: without the registry, no request finds its captain.
 */
export class ControllerRegistry {
    private controllers: Map<string, AbstractController<any>> = new Map();

    /**
     * Register a captain for a given port (subpath).
     * @param subpath - The port name (e.g. 'nodes', 'kennels').
     * @param controller - The captain who shall answer at that port.
     */
    register<T extends IEntity = IEntity>(subpath: string, controller: AbstractController<T>): void {
        this.controllers.set(subpath, controller as AbstractController<any>);
        if (isRuntimeLogVerbose()) {
            console.log(`[ControllerRegistry] Controller für Subpath '${subpath}' registriert`);
        }
    }

    /**
     * Retrieve the captain for a given port — null if no one answers.
     */
    get(subpath: string): AbstractController<any> | undefined {
        return this.controllers.get(subpath);
    }

    /**
     * List all known ports — every subpath that has a captain aboard.
     */
    getSubpaths(): string[] {
        return Array.from(this.controllers.keys());
    }
}

/**
 * The ConfigRouteHandler — binds HTTP routes to controller captains.
 * It supports the full CRUD armada across any registered subpath.
 * Its heralds are the stars it fells: each route is a star in the eldritch sky.
 */
export class ConfigRouteHandler {
    private registry: ControllerRegistry;
    /** Used by node-mutation routes to check the kennel-owner-bypass rule. */
    private kennelStore?: IStore;
    /** P4: haengt `stats` an jede Kennel-Antwort (Liste und Einzelabruf). */
    private kennelStats?: KennelStatsService;

    /** P4b: haengt `stats` an den Einzelabruf eines Dogs (die Liste bedient NodesRouteHandler). */
    private dogStats?: DogStatsService;

    /** Spur U: haengt `favorite` des Aufrufers an jeden Listeneintrag. */
    private kennelFavorites?: KennelFavoriteService;
    /** Kennel-Liste per Datenbank: GET /api/kennels fragt SQL (Rechte, Filter, Seite, Anzahl), nicht den ganzen Bestand. */
    private kennelListe?: KennelListe;

    private kennelListIch?: KennelListIch;

    /** Spur K: Seed-Kennels loeschen samt ihrer unbenutzten Dogs, mit Vorschau. Ohne: wie jeder Kennel. */
    private seededDelete?: SeededKennelDelete;

    constructor(
        registry: ControllerRegistry,
        kennelStore?: IStore,
        kennelStats?: KennelStatsService,
        dogStats?: DogStatsService,
        kennelFavorites?: KennelFavoriteService,
        kennelListe?: KennelListe,
    ) {
        this.registry = registry;
        this.kennelStore = kennelStore;
        this.kennelStats = kennelStats;
        this.dogStats = dogStats;
        this.kennelFavorites = kennelFavorites;
        this.kennelListe = kennelListe;
    }

    /** Wer fragt, und seine eigene Liste: `ich` und `ichListe` im Umschlag von GET /api/kennels (KennelListIch). */
    useKennelListIch(ich: KennelListIch): void {
        this.kennelListIch = ich;
    }

    /** Spur K: nach dem Montieren der Seiten (createHttpApplication) — Loeschen der Seed-Kennels mit Nutzungspruefung. */
    useSeededKennelDelete(seededDelete: SeededKennelDelete): void {
        this.seededDelete = seededDelete;
    }

    /** True if the user can mutate this kennel or node (owner / editor / super; no owner: maintainer). */
    private async canMutateForSubpath(subpath: string, entity: any, req: Request): Promise<boolean> {
        if (subpath === 'nodes' && this.kennelStore) {
            return await canMutateNode(entity, req.ctx, this.kennelStore);
        }
        return canMutate(entity, req.ctx);
    }

    /**
     * SECURITY (2026-09-13, P3.5 W21): a kennel may only reference dogs the caller can RUN;
     * a dog he may run but not read only as a version pin (8.15). Mirrors the MCP kennel-tool
     * guard so the HTTP surface can't embed another user's PRIVATE dog. Super-users bypass.
     */
    private async firstRefusedDogRef(dogIds: unknown, req: Request): Promise<RefusedDogRef | null> {
        const nodesController = this.registry.get('nodes');
        if (!nodesController) return null;
        return firstRefusedDogRef(dogIds, req.ctx, async (id) => {
            const res = await nodesController.getById(id);
            return res.ok && res.data ? res.data : null;
        });
    }

    /** 403 fuer eine verbotene Referenz, 400 `pin_required` fuer einen ungepinnten run-only-Dog. */
    private static sendRefusedDogRef(res: Response, refused: RefusedDogRef): void {
        res.status(refused.reason === 'pin_required' ? 400 : 403).json({
            error: refused.reason === 'pin_required' ? 'pin_required' : refusedDogRefMessage(refused),
            error_description: refusedDogRefMessage(refused),
            dogId: refused.id,
        });
    }

    /** 403 locked_landing fuer gepflegte Kennels und ihre besitzerlosen Dogs (ausser Maintainer) — true, wenn geantwortet wurde. */
    private static sendLandingLocked(res: Response, entity: any, req: Request): boolean {
        if (!landingRefuses(entity, req.ctx)) return false;
        res.status(403).json({ error: LandingKennels.LOCK_CODE, error_description: LandingKennels.lockMessageFor(entity) });
        return true;
    }

    /** 403 system_owned: ohne Besitzer aendert nur ein Maintainer (oder der Super-User) — true, wenn geantwortet wurde. */
    private static sendSystemOwned(res: Response, entity: AclEntity, req: Request): boolean {
        if (!systemOwnedRefuses(entity, req.ctx)) return false;
        res.status(403).json({ error: 'system_owned', error_description: SYSTEM_OWNED_MESSAGE });
        return true;
    }

    /**
     * Ein gescheitertes Speichern (PUT, POST /save): `version_conflict` 409 mit der aktuellen Versions-GUID
     * (api/utils/BasisVersion.ts), `lineage_refused` 403 wie ein fehlendes Recht (die Lineage gehoert nicht zu diesem Dog),
     * Codes der Pruefung (TTL, Projekt, basisVersion) 400 mit Code, sonst 400 mit dem Text.
     */
    private static sendSaveRefused(res: Response, result: IControllerResponse): void {
        if (result.code === Controller.LINEAGE_REFUSED) {
            res.status(403).json({ error: Controller.LINEAGE_REFUSED, error_description: result.error });
            return;
        }
        if (result.code === Controller.SAVE_FAILED) {
            res.status(500).json({ error: Controller.SAVE_FAILED, error_description: result.error });
            return;
        }
        // Ziele fuer `kennel_lauf` setzt nur der Besitzer (KennelController): ein Editor bekommt 403 statt 400.
        if (result.code === KennelController.SHELL_LAUF_ZIELE_NUR_BESITZER) {
            res.status(403).json({ error: result.code, error_description: result.error });
            return;
        }
        if (result.code === BasisVersion.KONFLIKT) {
            res.status(409).json({
                error: BasisVersion.KONFLIKT,
                error_description: result.error,
                aktuelleVersion: result.aktuelleVersion ?? null,
            });
            return;
        }
        if (result.code) {
            res.status(400).json({ error: result.code, error_description: result.error });
            return;
        }
        res.status(400).json({ error: result.error });
    }

    /** Die Antwort auf eine verweigerte Mutation: 404 fuer Nicht-Leser, sonst 403 (auch locked_landing, system_owned) bzw. 409 (frozen). */
    private static sendMutationRefused(res: Response, entity: any, req: Request, id: string, notAllowed: string): void {
        if (!canRead(entity, req.ctx)) {
            res.status(404).json({ error: `Entity mit ID ${id} nicht gefunden` });
            return;
        }
        if (ConfigRouteHandler.sendLandingLocked(res, entity, req)) return;
        if (isFrozen(entity)) {
            res.status(409).json({ error: 'frozen', error_description: 'Frozen. Unfreeze it first.' });
            return;
        }
        if (ConfigRouteHandler.sendSystemOwned(res, entity, req)) return;
        res.status(403).json({ error: notAllowed });
    }

    /**
     * Raise all sails — register every CRUD route onto the Express ship.
     * @param app - The Express vessel.
     * @param basePath - The base port from which all routes depart (default: '/api').
     */
    registerRoutes(app: any, basePath: string = '/api'): void {
        // GET /api/:subpath/:id/versions — summon every past life of an entity, newest first.
        app.get(`${basePath}/:subpath/:id/versions`, async (req: Request, res: Response) => {
            await this.handleGetVersions(req, res);
        });

        // GET /api/:subpath — haul up the full manifest of entities at this port.
        app.get(`${basePath}/:subpath`, async (req: Request, res: Response) => {
            await this.handleList(req, res);
        });

        // GET /api/:subpath/:id — dredge a single entity from the deep by name.
        app.get(`${basePath}/:subpath/:id`, async (req: Request, res: Response) => {
            await this.handleGetById(req, res);
        });

        // POST /api/:subpath — birth a new entity into the void.
        app.post(`${basePath}/:subpath`, async (req: Request, res: Response) => {
            await this.handleCreate(req, res);
        });

        // POST /save — the old way, kept alive for Node versioning.
        // In madness lost shall die? Nay, this legacy route yet sails on.
        app.post('/save', async (req: Request, res: Response) => {
            await this.handleSave(req, res);
        });

        // PUT /api/:subpath/:id — update an entity; the new version swallows the old.
        app.put(`${basePath}/:subpath/:id`, async (req: Request, res: Response) => {
            await this.handleUpdate(req, res);
        });

        // PATCH /api/:subpath/:id/rename — change the spirit's displayName across all incarnations.
        app.patch(`${basePath}/:subpath/:id/rename`, async (req: Request, res: Response) => {
            await this.handleRename(req, res);
        });

        // GET /api/kennels/:id/delete-preview — Spur K: was das Loeschen eines Seed-Kennels mitnimmt (Trockenlauf).
        app.get(API_ROUTE.kennelDeletePreview, async (req: Request, res: Response) => {
            await this.handleDeletePreview(req, res);
        });

        // DELETE /api/:subpath/:id — cast the entity into the void, never to return.
        app.delete(`${basePath}/:subpath/:id`, async (req: Request, res: Response) => {
            await this.handleDelete(req, res);
        });

        if (isRuntimeLogVerbose()) {
            console.log(`[ConfigRouteHandler] Routes registriert unter ${basePath}/:subpath`);
        }
    }

    /**
     * Handles GET /api/:subpath — hauls up the full manifest of entities at this port.
     * If no captain answers at this subpath, the void returns a 404.
     */
    private async handleList(req: Request, res: Response): Promise<void> {
        try {
            const subpath = paramString(req.params.subpath);
            const controller = this.registry.get(subpath);

            if (!controller) {
                res.status(404).json({ error: `Controller for subpath '${subpath}' not found` });
                return;
            }

            // Kennels: Rechte, Suche, Filter, Sortierung, Seite und total in SQL (services/KennelListe.ts). Der Umschlag
            // bleibt der von ListQuery; die Eintraege sind schlank (ohne task, nodes, edges, defaultBody).
            if (subpath === 'kennels' && this.kennelListe) {
                const [envelope, ich] = await Promise.all([
                    this.kennelListe.rest(ListQuery.from(req.query), req.ctx),
                    this.kennelListIch ? this.kennelListIch.of(req.ctx) : null,
                ]);
                res.status(200).json(ich ? { ...envelope, ...ich } : envelope);
                return;
            }

            // For versioned entities (nodes), return only the latest incarnation per lineageId.
            const result = await controller.listLatest();
            if (result.ok) {
                if (!Array.isArray(result.data)) {
                    res.status(200).json({ ok: true, data: result.data });
                    return;
                }
                // ACL FIRST: visibility must be settled before `total` is counted and before the
                // page is cut — otherwise `total` betrays how many foreign private entries exist
                // and every page comes out with holes in it.
                // P3.5 (W17, 8.17): run-only entries are listed — name, emoji, description; their
                // dogIds, defaults, task and layout stay behind READ.
                const visible = filterRunnable(result.data, req.ctx).map((entity: any) =>
                    accessOf(entity, req.ctx) === 'read' ? withMyRights(entity, req.ctx) : runView(entity, req.ctx),
                );
                // P4: stats haengen VOR ListQuery.apply — sortiert und gefiltert wird nach ihnen, und
                // nur an dem, was der Rechtefilter schon durchgelassen hat.
                if (subpath === 'kennels' && this.kennelStats) await this.kennelStats.attach(visible as any[]);
                // Spur U: `favorite` des Aufrufers ebenso VOR apply — `favorites=1` filtert danach.
                if (subpath === 'kennels' && this.kennelFavorites) await this.kennelFavorites.attach(visible as any[], req.ctx);
                const listQuery = ListQuery.from(req.query);
                res.status(200).json(listQuery.envelope(listQuery.apply(visible, req.ctx)));
            } else {
                res.status(500).json({ error: result.error });
            }
        } catch (e) {
            console.error(`[ConfigRouteHandler.handleList] Fehler:`, e);
            res.status(500).json({ error: String(e) });
        }
    }

    /**
     * Handles GET /api/:subpath/:id — dredges a single named entity from the deep.
     * Returns 404 if both captain and entity are swallowed by the void.
     */
    private async handleGetById(req: Request, res: Response): Promise<void> {
        try {
            const subpath = paramString(req.params.subpath);
            const id = paramString(req.params.id);
            const controller = this.registry.get(subpath);

            if (!controller) {
                res.status(404).json({ error: `Controller for subpath '${subpath}' not found` });
                return;
            }

            const result = await controller.getById(id);
            if (result.ok) {
                // Hide private entities the caller can't see (404, not 403 — leak nothing).
                if (result.data && !canRead(result.data, req.ctx)) {
                    res.status(404).json({ error: `Entity mit ID ${id} nicht gefunden` });
                    return;
                }
                // myRights fuer die UI-Chips (read only, run only, Editor-Sperre); ACL-Listen nur
                // fuer Owner und Editoren.
                const data: any = result.data ? withMyRights(result.data, req.ctx) : result.data;
                // Die zuletzt beobachtete Art der Lead-Ausgabe steht am Kopf der Lineage (KennelKopf), nicht an der Version.
                if (data && subpath === 'kennels' && this.kennelStore) data.ausgabe = await KennelAusgabe.vonKopf(this.kennelStore, data);
                if (data && subpath === 'kennels' && this.kennelStats) await this.kennelStats.attachOne(data);
                if (data && subpath === 'nodes' && this.dogStats) await this.dogStats.attachOne(data);
                res.status(200).json({ ok: true, data });
            } else {
                res.status(404).json({ error: result.error });
            }
        } catch (e) {
            console.error(`[ConfigRouteHandler.handleGetById] Fehler:`, e);
            res.status(500).json({ error: String(e) });
        }
    }

    /**
     * Handles POST /api/:subpath — births a new entity into the eldritch store.
     * For Nodes, the cargo is translated: baseId/tsCode become id/theRun before creation.
     * Corporeal laws are unwritten: we reformat what the caller sends to fit the deep.
     */
    private async handleCreate(req: Request, res: Response): Promise<void> {
        try {
            const subpath = paramString(req.params.subpath);
            const controller = this.registry.get(subpath);

            if (!controller) {
                res.status(404).json({ error: `Controller for subpath '${subpath}' not found` });
                return;
            }

            // Node creation requires special translation — the caller speaks in tsCode; the store speaks in theRun.
            let input = req.body;
            if (subpath === 'nodes') {
                const displayName = input.displayName || input.baseId || `node-${Date.now()}`;
                const tsCode = input.tsCode || input.theRun || '';

                // Repack into ISerializedDogConfig format — the controller forges GUIDs fer id and lineageId.
                input = {
                    displayName,
                    theRun: tsCode,
                    parentsRequired: input.parentsRequired || [],
                    parentsOptional: input.parentsOptional || [],
                    ...(typeof req.body.icon === 'string' ? { icon: req.body.icon } : {}),
                    ...(typeof req.body.description === 'string' ? { description: req.body.description } : {}),
                    ...(req.body.lineDocs !== undefined ? { lineDocs: sanitizeLineDocs(req.body.lineDocs) } : {}),
                };
            }

            // Both kennels and nodes: require login + apply visibility/ownerId defaults.
            if (!canMutate(null, req.ctx)) {
                res.status(401).json({ error: `Login required to create ${subpath}` });
                return;
            }
            // Gepflegte Kennel-IDs (Landing, Seed-Pflege-Kennels) legt nur ein Maintainer an, wie er sie auch allein aendert.
            if (subpath === 'kennels' && landingRefusesCreate(input?.id, req.ctx)) {
                res.status(403).json({ error: LandingKennels.LOCK_CODE, error_description: LandingKennels.LOCK_MESSAGE });
                return;
            }
            // Kennels: reject references to dogs the caller can't run; pin run-only foreign dogs.
            if (subpath === 'kennels') {
                const refused = await this.firstRefusedDogRef(input?.dogIds, req);
                if (refused) {
                    ConfigRouteHandler.sendRefusedDogRef(res, refused);
                    return;
                }
            }
            input = applyCreateDefaults(input, req.ctx);
            // B1 (Xata): bestaetigt angelegt nur, wenn der Anlegende selbst Besitzer ist — nie aus dem Rumpf.
            input.anlegerId = req.ctx?.user?.id ?? null;
            if (subpath === 'kennels') {
                // Teil 6 (H1): Besucher-Schluessel bestaetigt nur der Besitzer selbst — wer anlegt und Besitzer ist.
                const ohne = { ...input };
                delete ohne.besucherSchluessel;
                delete ohne.besucherSchreiben;
                delete ohne.kennelOrdnerLesen;
                const selbst = req.ctx?.user?.id ?? null;
                // Teil 7.9: Schreiben fuer Besucher gibt der Besitzer nie beim Anlegen frei, nur per Schalter (PUT).
                input = {
                    ...ohne,
                    besucherSchluesselVon: selbst && ohne.ownerId === selbst ? selbst : null,
                    besucherSchreibenVon: null,
                    kennelOrdnerVon: null,
                };
            }

            const result = await controller.create(input);
            if (result.ok) {
                res.status(200).json({ ok: true, id: result.id, data: result.data });
            } else if (result.code === KennelController.ID_TAKEN) {
                // Doppelte Kennel-ID ist ein Konflikt, kein Serverfehler — Liste und Kennel zeigen den Text am Feld.
                res.status(409).json({ error: KennelController.ID_TAKEN, error_description: 'That ID is taken.' });
            } else if (result.code === KennelController.ID_RESERVED) {
                // Teil 7 (M2): die ID eines System-Kennels (z. B. `datei`) oder eine in GUID-Form — gesperrt wie eine vergebene.
                res.status(409).json({ error: KennelController.ID_RESERVED, error_description: 'That ID is reserved.' });
            } else if (
                result.code === KennelController.TTL_REFUSED ||
                result.code === KennelController.PROJEKT_REFUSED ||
                result.code === KennelController.SHELL_LAUF_ZIELE_REFUSED
            ) {
                res.status(400).json({ error: result.code, error_description: result.error });
            } else if (result.code === KennelController.SHELL_LAUF_ZIELE_NUR_BESITZER) {
                res.status(403).json({ error: result.code, error_description: result.error });
            } else {
                res.status(500).json({ error: result.error });
            }
        } catch (e) {
            console.error(`[ConfigRouteHandler.handleCreate] Fehler:`, e);
            res.status(500).json({ error: String(e) });
        }
    }

    /**
     * Handles POST /save — the legacy route for saving Nodes with automatic version advancement.
     * Translates tsCode/code to theRun before passing to the Node controller.
     * It gaze, accuse, deny: the deep demands an id and tsCode or it refuses the cargo.
     */
    private async handleSave(req: Request, res: Response): Promise<void> {
        try {
            // Legacy: /save is bound to the nodes captain only.
            const controller = this.registry.get('nodes');
            if (!controller) {
                res.status(404).json({ error: 'Node controller not found' });
                return;
            }
            if (!requireLogin(req, res)) return;

            const id = req.query.id || req.body.id;
            const tsCode = req.body.tsCode || req.body.code;

            if (!id || !tsCode) {
                res.status(400).json({ error: 'id and tsCode are required' });
                return;
            }
            if (typeof id !== 'string' || typeof tsCode !== 'string') {
                res.status(400).json({ error: 'id and tsCode must be strings' });
                return;
            }

            // Edit-rights check — owner / editors / super-user; a dog without owner only a maintainer.
            const existing = await controller.getById(String(id));
            if (existing.ok && existing.data) {
                const allowed = this.kennelStore
                    ? await canMutateNode(existing.data, req.ctx, this.kennelStore)
                    : canMutate(existing.data, req.ctx);
                if (!allowed) {
                    if (!canRead(existing.data, req.ctx)) {
                        res.status(404).json({ error: `Node mit ID ${id} nicht gefunden` });
                        return;
                    }
                    if (ConfigRouteHandler.sendSystemOwned(res, existing.data, req)) return;
                    res.status(403).json({ error: 'Nicht berechtigt, diese Node zu ändern' });
                    return;
                }
            }

            // SECURITY: /save never takes ACL fields from the client — not even tucked into
            // serializedDogConfig. Existing nodes keep theirs (Controller.save carries them over),
            // new ones get the create defaults below. Rights change only via the ACL tools.
            const {
                ownerId: _ownerIn,
                visibility: _visibilityIn,
                editors: _editorsIn,
                viewers: _viewersIn,
                runners: _runnersIn,
                frozen: _frozenIn,
                ...existingConfig
            } = req.body.serializedDogConfig || {};
            let input: any = {
                ...existingConfig,
                // Mit Vorgaenger: genau der gepruefte Dog (seine Versions-GUID oder Lineage, nie ein Name).
                id: existing.ok && existing.data ? AbstractController.gepruefteRef(id, existing.data) : id,
                theRun: tsCode,
                parentsRequired: req.body.parentsRequired ?? existingConfig.parentsRequired ?? [],
                parentsOptional: req.body.parentsOptional ?? existingConfig.parentsOptional ?? [],
                ...(req.body.icon !== undefined ? { icon: req.body.icon === '' ? undefined : req.body.icon } : {}),
                ...(typeof req.body.description === 'string' ? { description: req.body.description } : {}),
                ...(req.body.lineDocs !== undefined ? { lineDocs: sanitizeLineDocs(req.body.lineDocs) } : {}),
                // Optimistisches Sperren: nur durchgereicht, der Controller prueft und nimmt es aus der Konfig.
                ...(req.body.basisVersion !== undefined ? { basisVersion: req.body.basisVersion } : {}),
            };
            // SECURITY (Nira F5): an unknown id makes /save a CREATE. Without the create
            // defaults the new node was stored with no owner and no visibility — i.e.
            // community-owned and public. Same rule as POST /api/:subpath: owner = caller,
            // visibility private unless explicitly public.
            if (!(existing.ok && existing.data)) {
                input = applyCreateDefaults(input, req.ctx);
            }
            // B1: die Besitz-Bestaetigung nie aus dem Rumpf — speichert der Besitzer, nimmt er den Dog an (neu: er legt an);
            // speichert ein Editor, erlischt sie.
            const besitzerB1 =
                existing.ok && existing.data ? ((existing.data as { ownerId?: string | null }).ownerId ?? null) : (input.ownerId ?? null);
            input.besitzBestaetigtVon = BesitzBestaetigung.nachSpeichern(besitzerB1, req.ctx?.user?.id ?? null);

            // The controller handles versioning — a new incarnation is forged with a fresh GUID.
            const result = await controller.save(input);
            if (result.ok) {
                res.status(200).json({
                    ok: true,
                    id: result.id,
                    lineageId: (result.data as any)?.lineageId,
                    displayName: (result.data as any)?.displayName,
                });
            } else {
                ConfigRouteHandler.sendSaveRefused(res, result);
            }
        } catch (e) {
            console.error(`[ConfigRouteHandler.handleSave] Fehler:`, e);
            res.status(500).json({ error: Controller.SAVE_FAILED });
        }
    }

    /**
     * B1: bestaetigt der Besitzer einen Kennel ausdruecklich, nimmt er auch seine eigenen Dogs darin an (dogAccess.ts,
     * bestaetigeEigeneDogs). Sonst nichts — null.
     */
    private async eigeneDogsMitBestaetigen(
        subpath: string,
        bestaetigen: boolean,
        kennel: unknown,
        nutzer: string | null,
    ): Promise<EigeneDogsBestaetigt | null> {
        if (subpath !== 'kennels' || !bestaetigen || !nutzer) return null;
        const nodes = this.registry.get('nodes');
        if (!nodes) return null;
        return bestaetigeEigeneDogs(nodes as unknown as DogKopfSpeicher, (kennel as { dogIds?: unknown } | null)?.dogIds, nutzer);
    }

    /**
     * Handles PUT /api/:subpath/:id — updates an entity in place, spawning a new version.
     * The id from the URL overrides any id in the body — the path speaks louder.
     */
    private async handleUpdate(req: Request, res: Response): Promise<void> {
        try {
            const subpath = paramString(req.params.subpath);
            const id = paramString(req.params.id);
            const controller = this.registry.get(subpath);

            if (!controller) {
                res.status(404).json({ error: `Controller for subpath '${subpath}' not found` });
                return;
            }

            // Both kennels and nodes: must own (or have edit rights) the entity to update.
            const existing = await controller.getById(id);
            if (!existing.ok || !existing.data) {
                res.status(404).json({ error: `Entity mit ID ${id} nicht gefunden` });
                return;
            }
            const allowed = await this.canMutateForSubpath(subpath, existing.data, req);
            if (!allowed) {
                ConfigRouteHandler.sendMutationRefused(
                    res,
                    existing.data,
                    req,
                    id,
                    `Nicht berechtigt, diese ${subpath === 'kennels' ? 'Kennel' : 'Node'} zu ändern`,
                );
                return;
            }

            // Rechte aendern sich nur ueber /acl, /freeze und die ACL-Werkzeuge: PUT nimmt keine
            // ACL-Listen, keinen Owner und kein frozen an — sonst machte sich ein Editor zum Owner.
            // visibility ist OWN (3.5.2).
            const {
                ownerId: _ownerIn,
                editors: _editorsIn,
                viewers: _viewersIn,
                runners: _runnersIn,
                frozen: _frozenIn,
                besucherSchluessel: schalterIn,
                besucherSchreiben: schreibenIn,
                kennelOrdnerLesen: ordnerIn,
                besitzBestaetigen: besitzSchalterIn,
                ...body
            } = req.body ?? {};
            delete body.besucherSchluesselVon;
            delete body.besucherSchreibenVon;
            delete body.kennelOrdnerVon;
            delete body.besitzBestaetigtVon;
            // B1: speichert der Besitzer selbst (Kennel oder Dog), nimmt er ihn damit als eigenen an; speichert jemand anders
            // (Editor, Super-User), erlischt die Bestaetigung — bis dahin bekommt der Lauf keine Verbindung und keine Ablage.
            // `besitzBestaetigen: true` ist dasselbe ohne weitere Aenderung, nur fuer den Besitzer; am Kennel nimmt es auch
            // seine eigenen Dogs darin an.
            const besitzerB1 = (existing.data as { ownerId?: string | null }).ownerId ?? null;
            const selbstB1 = req.ctx?.user?.id ?? null;
            if (besitzSchalterIn !== undefined && besitzSchalterIn !== true) {
                res.status(400).json({
                    error: 'invalid_besitz_bestaetigen',
                    error_description: 'besitzBestaetigen only takes true (confirm).',
                });
                return;
            }
            if (besitzSchalterIn === true && !(besitzerB1 && selbstB1 === besitzerB1)) {
                res.status(403).json({ error: 'Only the owner may confirm this as their own' });
                return;
            }
            body.besitzBestaetigtVon = BesitzBestaetigung.nachSpeichern(besitzerB1, selbstB1);
            // Teil 6 (H1): speichert der Besitzer selbst, bestaetigt er damit die Besucher-Schluessel dieses Kennels
            // (nach einer Uebertragung sind sie bis dahin aus). Der Schalter `besucherSchluessel: true` ist dasselbe ohne
            // weitere Aenderung; ein Editor oder der Super-User bestaetigt nie fuer den Besitzer.
            if (subpath === 'kennels') {
                const besitzer = (existing.data as { ownerId?: string | null }).ownerId ?? null;
                const selbst = req.ctx?.user?.id ?? null;
                if (schalterIn !== undefined && schalterIn !== true) {
                    res.status(400).json({
                        error: 'invalid_besucher_schluessel',
                        error_description:
                            'besucherSchluessel only takes true (confirm). To stop visitors using a key, set its nutzung to nur_ich.',
                    });
                    return;
                }
                if (besitzer && selbst === besitzer) body.besucherSchluesselVon = besitzer;
                else if (schalterIn === true) {
                    res.status(403).json({ error: 'Only the owner may confirm visitor keys for this kennel' });
                    return;
                }
                // Teil 7.9: „Besucher duerfen schreiben“ ist eine bewusste Einzelfreigabe — nur der Schalter des Besitzers
                // setzt (true) oder nimmt zurueck (false); sein Speichern allein aendert sie nie.
                const schreiben = BesucherSchreibenSchalter.auswerten(schreibenIn, besitzer, selbst);
                if (!schreiben.ok) {
                    res.status(schreiben.status).json({ error: schreiben.fehler, error_description: schreiben.text });
                    return;
                }
                if (schreiben.wert !== undefined) body.besucherSchreibenVon = schreiben.wert;
                // Void (Teil 7): speichert ein Nicht-Besitzer (Editor), erlischt die Schreib-Freigabe — sonst koennte er
                // Dogs in einen freigegebenen Kennel setzen, die ins Drive des Besitzers schreiben. Der Besitzer schaltet neu.
                else if (!(besitzer && selbst === besitzer)) body.besucherSchreibenVon = null;
                // Teil 5: „Editoren duerfen den Kennel-Ordner lesen“ — nur der Schalter des Besitzers setzt oder nimmt zurueck;
                // ein Editor-Speichern behaelt die Freigabe (sie haengt nicht an der Besitz-Bestaetigung), eine Uebertragung leert sie.
                const ordner = KennelOrdnerSchalter.auswerten(ordnerIn, besitzer, selbst);
                if (!ordner.ok) {
                    res.status(ordner.status).json({ error: ordner.fehler, error_description: ordner.text });
                    return;
                }
                if (ordner.wert !== undefined) body.kennelOrdnerVon = ordner.wert;
            }
            const nextVisibility = normalizeVisibility(body.visibility);
            if (nextVisibility && nextVisibility !== (existing.data as any).visibility && !canManageAcl(existing.data, req.ctx)) {
                res.status(403).json({ error: 'Only the owner may change visibility' });
                return;
            }
            // Die Ergebnis-TTL setzt nur der Besitzer (P2) — dieselbe TTL im vollen Rumpf der UI ist keine Aenderung.
            if (subpath === 'kennels' && body.resultCacheTtl !== undefined) {
                const requested = ResultCacheTtl.parse(body.resultCacheTtl);
                const unchanged = requested.ok && requested.ttl.equals(ResultCacheTtl.ofKennel(existing.data));
                if (!unchanged && !canManageAcl(existing.data, req.ctx)) {
                    res.status(403).json({ error: 'Only the owner may change resultCacheTtl' });
                    return;
                }
            }

            // Kennels: validate only NEWLY added dogIds so a pre-existing reference never
            // blocks a legit edit, but a freshly injected foreign private dog is rejected.
            if (subpath === 'kennels' && Array.isArray(body.dogIds)) {
                const had = new Set<string>(Array.isArray((existing.data as any).dogIds) ? (existing.data as any).dogIds : []);
                const added = (body.dogIds as any[]).filter((d) => typeof d === 'string' && !had.has(d));
                const refused = await this.firstRefusedDogRef(added, req);
                if (refused) {
                    ConfigRouteHandler.sendRefusedDogRef(res, refused);
                    return;
                }
            }

            const result = await controller.save({
                ...body,
                // Gespeichert wird genau die gepruefte Entitaet (ihre Versions-GUID oder Lineage, nie ein Name).
                id: AbstractController.gepruefteRef(id, existing.data),
                // N1: wer speichert, setzt nie der Rumpf (Pruefung zentral im KennelController, gegen den Kopf der Lineage).
                ...(subpath === 'kennels' ? { speichernderId: selbstB1 } : {}),
            });
            if (result.ok) {
                const eigeneDogs = await this.eigeneDogsMitBestaetigen(subpath, besitzSchalterIn === true, result.data, selbstB1);
                res.status(200).json({ ok: true, id: result.id, data: result.data, ...(eigeneDogs ? { eigeneDogs } : {}) });
            } else {
                ConfigRouteHandler.sendSaveRefused(res, result);
            }
        } catch (e) {
            console.error(`[ConfigRouteHandler.handleUpdate] Fehler:`, e);
            res.status(500).json({ error: String(e) });
        }
    }

    /**
     * Handles DELETE /api/:subpath/:id — casts the entity overboard.
     * Eine lineageId nimmt die ganze Lineage, eine Versions-GUID genau diese Version (deleteRef). Die Antwort
     * nennt, was fiel ({ ok, scope, lineageId, deleted }); Fehler kommen als Code, nie als roher Store-Text.
     */
    private async handleDelete(req: Request, res: Response): Promise<void> {
        try {
            const subpath = paramString(req.params.subpath);
            const id = paramString(req.params.id);
            const controller = this.registry.get(subpath);

            if (!controller) {
                res.status(404).json({ error: 'not_found', error_description: `No entities at /api/${subpath}.` });
                return;
            }

            // Both kennels and nodes: must own (or have edit rights) the entity to delete.
            const existing = await controller.getById(id);
            if (!existing.ok || !existing.data) {
                res.status(404).json({ error: 'not_found' });
                return;
            }
            const allowed = await this.canMutateForSubpath(subpath, existing.data, req);
            if (!allowed) {
                ConfigRouteHandler.sendDeleteRefused(res, existing.data, req, subpath);
                return;
            }

            const kennelLineage = String((existing.data as { lineageId?: unknown }).lineageId ?? '');
            if (subpath === 'kennels' && this.seededDelete?.applies(kennelLineage, id)) {
                const report = await this.seededDelete.delete(kennelLineage);
                if (!report) {
                    res.status(404).json({ error: 'not_found' });
                    return;
                }
                const { kennelId, ...rest } = report;
                res.status(200).json({ ok: true, scope: 'lineage', lineageId: kennelId, deleted: kennelId, ...rest });
                return;
            }

            // Wer loescht, kennt nur der Eingang: loescht ein Nicht-Besitzer die Kopfversion, faellt die Bestaetigung des neuen Kopfes.
            const outcome = await controller.deleteRef(AbstractController.gepruefteRef(id, existing.data), req.ctx?.user?.id ?? null);
            if (outcome.ok) {
                res.status(200).json({ ok: true, scope: outcome.scope, lineageId: outcome.lineageId, deleted: outcome.deleted });
            } else if (outcome.code === 'not_found') {
                res.status(404).json({ error: 'not_found' });
            } else {
                res.status(400).json({
                    error: outcome.code,
                    error_description: 'Delete failed. Nothing or only part of it may be gone — reload and try again.',
                });
            }
        } catch (e) {
            console.error(`[ConfigRouteHandler.handleDelete] Fehler:`, e);
            res.status(500).json({ error: 'delete_failed' });
        }
    }

    /**
     * GET /api/kennels/:id/delete-preview (Spur K): nur fuer Seed-Kennels und nur fuer den, der loeschen darf — dieselbe
     * Rueckmeldung wie DELETE ({ dogsDeleted, dogsKept, reseed }), ohne etwas zu loeschen.
     */
    private async handleDeletePreview(req: Request, res: Response): Promise<void> {
        try {
            const id = paramString(req.params.id);
            const controller = this.registry.get('kennels');
            const existing = controller ? await controller.getById(id) : null;
            if (!existing?.ok || !existing.data) {
                res.status(404).json({ error: 'not_found' });
                return;
            }
            if (!canMutate(existing.data, req.ctx)) {
                ConfigRouteHandler.sendDeleteRefused(res, existing.data, req, 'kennels');
                return;
            }
            const lineageId = String((existing.data as { lineageId?: unknown }).lineageId ?? '');
            if (!this.seededDelete?.applies(lineageId, id)) {
                res.status(400).json({ error: 'not_seeded', error_description: 'Only the seeded kennels have a delete preview.' });
                return;
            }
            const report = await this.seededDelete.plan(lineageId);
            if (!report) {
                res.status(404).json({ error: 'not_found' });
                return;
            }
            res.setHeader('Cache-Control', 'no-store');
            res.status(200).json({ ok: true, dryRun: true, ...report });
        } catch (e) {
            console.error(`[ConfigRouteHandler.handleDeletePreview] Fehler:`, e);
            res.status(500).json({ error: 'preview_failed' });
        }
    }

    /** Die Antwort auf ein verweigertes Loeschen, als Code: 404 fuer Nicht-Leser, 409 frozen, sonst 403. */
    private static sendDeleteRefused(res: Response, entity: any, req: Request, subpath: string): void {
        if (!canRead(entity, req.ctx)) {
            res.status(404).json({ error: 'not_found' });
            return;
        }
        if (ConfigRouteHandler.sendLandingLocked(res, entity, req)) return;
        if (isFrozen(entity)) {
            res.status(409).json({ error: 'frozen', error_description: 'Frozen. Unfreeze it first.' });
            return;
        }
        if (ConfigRouteHandler.sendSystemOwned(res, entity, req)) return;
        res.status(403).json({
            error: 'forbidden',
            error_description: `Not allowed to delete this ${subpath === 'kennels' ? 'kennel' : 'dog'}.`,
        });
    }

    /**
     * Handles PATCH /api/:subpath/:id/rename — changes the displayName across all incarnations.
     * The id is the lineageId (lineage GUID). Every version sharing this lineageId gets the new name.
     */
    private async handleRename(req: Request, res: Response): Promise<void> {
        try {
            const subpath = paramString(req.params.subpath);
            const id = paramString(req.params.id);
            const { displayName } = req.body;
            const controller = this.registry.get(subpath);

            if (!controller) {
                res.status(404).json({ error: `Controller for subpath '${subpath}' not found` });
                return;
            }
            if (!displayName || typeof displayName !== 'string') {
                res.status(400).json({ error: 'displayName is required' });
                return;
            }

            // Both kennels and nodes: edit-rights check (with kennel-owner-bypass for nodes).
            const existing = await controller.getById(id);
            if (!existing.ok || !existing.data) {
                res.status(404).json({ error: `Entity mit ID ${id} nicht gefunden` });
                return;
            }
            const allowed = await this.canMutateForSubpath(subpath, existing.data, req);
            if (!allowed) {
                ConfigRouteHandler.sendMutationRefused(
                    res,
                    existing.data,
                    req,
                    id,
                    `Nicht berechtigt, diese ${subpath === 'kennels' ? 'Kennel' : 'Node'} umzubenennen`,
                );
                return;
            }

            await controller.rename(AbstractController.gepruefteRef(id, existing.data), displayName);
            res.status(200).json({ ok: true });
        } catch (e) {
            console.error(`[ConfigRouteHandler.handleRename] Fehler:`, e);
            res.status(500).json({ error: String(e) });
        }
    }

    /**
     * Handles GET /api/:subpath/:id/versions — summons all incarnations of a spirit across branches.
     * The id is treated as a lineageId (lineage GUID) — all incarnations of that lineage are returned.
     * To cosmic forms from tangent planes we end as we began: all incarnations preserved in the deep.
     * `?inhalt=0` (oder `false`, 0.12.0): nur der Baum — id, lineageId, parentId, createdAt, version, name.
     */
    private async handleGetVersions(req: Request, res: Response): Promise<void> {
        try {
            const subpath = paramString(req.params.subpath);
            const id = paramString(req.params.id);
            const controller = this.registry.get(subpath);

            if (!controller) {
                res.status(404).json({ error: `Controller for subpath '${subpath}' not found` });
                return;
            }

            // SECURITY (2026-09-13): gate on read-rights. This route previously
            // returned every version of ANY lineage with no visibility check, so an
            // anonymous caller could dump a private kennel's/node's full config
            // (dogIds, code, defaults) via /versions even though the single-fetch
            // 404'd. Resolve the head entity and apply canRead — 404 (never 403) so
            // we leak nothing about a private entity's existence. Mirrors the MCP
            // get_kennel_versions / get_node_versions tools.
            // 0.12.0: die Rechte des KOPFES der Lineage, schlank gelesen (getVersionHead) — auch fuer eine alte
            // Versions-GUID, ohne die Lineage fuer die Pruefung voll zu laden.
            const head = await controller.getVersionHead(id);
            if (!head || !canRead(head, req.ctx)) {
                res.status(404).json({ error: `Entity mit ID ${id} nicht gefunden` });
                return;
            }

            // Gelesen wird genau die gepruefte Entitaet: der Baum ihre Lineage, die Historie ueber gepruefteRef.
            const versions = VersionsBaum.ohneInhalt(req.query.inhalt)
                ? await controller.getVersionTree(head)
                : await controller.getVersions(AbstractController.gepruefteRef(id, head));
            res.status(200).json({ ok: true, data: versions });
        } catch (e) {
            console.error(`[ConfigRouteHandler.handleGetVersions] Fehler:`, e);
            res.status(500).json({ error: String(e) });
        }
    }
}
