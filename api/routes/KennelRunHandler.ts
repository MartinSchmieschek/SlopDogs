// The KennelRunHandler — the huntmaster who unleashes the hounds.
// Vome speaks: to cosmic madness laws submit — the waves obey the dependency graph.
import type { Request, Response } from 'express';
import { type ICacheHandler } from '@martinschmieschek/slopdogs-core';
import {
    SerializedDog,
    MimicDog,
    type IMimicDogConfig,
    IKennelConfig,
    KennelRun,
    type MimicAdopter,
    type VmGlobalCapabilityContext,
    isRuntimeLogVerbose,
    publicKennelPath,
} from '@martinschmieschek/slopdogs-core/runtime';
import { FIXED_TOP_LEVEL } from './spaRouteConstants';
import { API_ROUTE, LEGACY_ROUTE, PUBLIC_ROUTE } from './routeTable';
import { IStore, type MimicHeadRow } from '../../store/IStore';
import { KennelController } from '../KennelController';
import { accessOf, aclOf, canManageAcl, withMyRights, type Access, type AclEntity } from '../../mcp/auth/visibility';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { convertSeasonToWaves, Waves } from '../../services/WavesConverter';
import { REDACTED_TEXT, kennelRunView, redactWavesForCtx } from '../../services/wavesRedaction';
import { DogAclIndex, DogRunPolicy } from '../../services/dogAccess';
import { isHtmlResultString, isMarkdownResultString } from '../../services/leadResultStringFormat';
import type { KennelCallCounter } from '../../services/KennelCallCounter';
import { dogStatsKeyOf } from '../../services/dogStatsKey';
import type { KennelCallSource } from '../../store/IKennelStatsStore';
import { KeyRunState } from '../../services/keysCapability';
import { LeadOutcome } from '../../services/LeadOutcome';
import { KennelCacheClassifier, type CacheClassView } from '../../services/kennelCache/KennelCacheClassifier';
import { KennelRunTrace } from '../../services/kennelCache/KennelRunTrace';
import { KennelResultCache, type CacheLookup, type CacheLookupInput } from '../../services/kennelCache/KennelResultCache';
import type { KennelResultEntry } from '../../services/kennelCache/KennelResultStore';
import { HeavyRequestLimiter } from '../../server-app/heavyRequestLimiter';
import { RunSource, positiveIntFromEnv, type RunGates } from '../../server-app/runAdmission';
import { ResultCacheTtl, type ResultCacheTtlValue } from '../../services/kennelCache/ResultCacheTtl';
import { ResultCacheAdvice, type ResultCacheOwnerNotes } from '../../services/kennelCache/ResultCacheAdvice';
import type { GoogleVerbindungen, LaufVerbindungsAnbieter } from '../../services/verbindungen/GoogleVerbindungen';
import type { BaseDogSchluessel, LaufSchluesselAnbieter } from '../../services/schluessel/BaseDogSchluessel';

/** Lead-Yield mit { snapshot, live } — Lobby-Konvention fuer den Socket-Dog. */
function isLobbyLeadShape(v: any): boolean {
    return !!v && typeof v === 'object' && typeof v.live === 'string' && typeof v.snapshot === 'object' && v.snapshot !== null;
}

function clientWantsJson(req: any): boolean {
    if (!req) return false;
    const q = req.query || {};
    if (q.format === 'json' || q.data === '1' || q.data === 'true') return true;
    const accept = String(req.headers?.accept || '').toLowerCase();
    if (!accept) return false;
    if (accept.includes('text/html')) return false;
    if (accept.includes('application/json')) return true;
    return false;
}
import { generateVersionId, generateLineageId } from '../utils/versioning';
import { memSnapshot, logKennelRun } from '../utils/memoryLog';
import { Watchpost } from '../../services/Watchpost';
import { dogVersionsOf } from '../../services/dogVersions';
import { TrustedKennels } from '../../mcp/auth/trustedKennels';
import { SecurityHeaders } from '../../server-app/SecurityHeaders';

/**
 * Ein adoptierbarer MimicDog, aus einer schmalen Kopfzeile geschaelt: der Pact, den er imitiert, steht
 * daneben; die volle Konfig (tsCode) wird nur fuer den Sieger geladen.
 */
interface MimicCandidate {
    versionId: string;
    lineageId: string;
    createdAt: number;
    /** config.imitates, wenn dort ein String steht — sonst passt der Kandidat zu keinem Pact. */
    imitates: string | null;
    /** Die Rechte der Zeile — Koepfe, also die gueltigen. */
    acl: ReturnType<typeof aclOf>;
    loadCfg: () => Promise<IMimicDogConfig | null>;
}

/** The provisions required to arm the KennelRunHandler. */
export interface IKennelRunDeps {
    kennelsController: KennelController;
    nodesStore: IStore;
    baseDogsMap: Map<string, new () => any>;
    cacheHandler?: ICacheHandler;
    /** Zaehlt jeden begonnenen Lauf (P4) — synchron, im Speicher. */
    callCounter: KennelCallCounter;
    /** Ergebnis-Cache (0.4.0). Ohne: jeder Aufruf laeuft wie bisher. */
    resultCache?: KennelResultCache;
    /**
     * Die Toepfe des Prozesses. /k/ und /execute lassen ihre Laeufe im Handler zu — nach dem Nachschlagen im Cache (E7).
     * Ohne (Tests): keine Zulassung.
     */
    runGates?: RunGates;
    /**
     * Google-Verbindungen der Nutzer (Anmeldung als Baustein). Ohne: jeder Base-Dog bekommt `verbindung() === null`.
     */
    verbindungen?: GoogleVerbindungen;
    /**
     * API-Schluessel fuer Base-Dogs (Teil 6): eigener Schluessel des Ausfuehrenden, sonst ein fuer Besucher freigegebener
     * des Kennel-Besitzers. Ohne: jeder Base-Dog bekommt `schluessel() === null`.
     */
    schluessel?: BaseDogSchluessel;
}

/** Die Auskunft ueber den Ergebnis-Cache: TTL, Klasse und fuer den Besitzer Herabstufung und Hinweis. */
export interface ResultCacheReport {
    resultCacheTtl: ResultCacheTtlValue;
    cacheClass: CacheClassView & ResultCacheOwnerNotes;
}

/** Wie ein Lauf zugelassen wird, wenn der Cache nicht antwortet: Topf und Quelle der Zaehlung. */
interface LeadRunPlan {
    config: IKennelConfig;
    access: Access;
    query: Record<string, string>;
    body: unknown;
    source: KennelCallSource;
    pot: 'public' | 'heavy';
}

/** Ein Besucher ohne Login — die Landing laeuft immer so (P5), unabhaengig vom Request-Kontext. */
const ANONYMOUS: AuthCtx = { user: null, isSuperUser: false };

/** Wer einen Lauf ausgeloest hat — die Quelle der Zaehlung (P4 4.5). */
export interface KennelRunAttribution {
    source: KennelCallSource;
}

export class KennelRunHandler {
    private deps: IKennelRunDeps;
    /** Die Cache-Klasse eines Kennels (Ergebnis-Cache P1) — dieselbe Aufloesung wie der Lauf, ohne tsCode. */
    readonly cacheClasses: KennelCacheClassifier;

    constructor(deps: IKennelRunDeps) {
        this.deps = deps;
        this.cacheClasses = KennelCacheClassifier.over(deps.nodesStore, deps.baseDogsMap);
    }

    /** Der Ergebnis-Cache haengt am Klassifizierer dieses Handlers — darum erst nach dem Konstruktor (createHttpApplication). */
    useResultCache(cache: KennelResultCache | undefined): void {
        this.deps.resultCache = cache;
    }

    get resultCache(): KennelResultCache | undefined {
        return this.deps.resultCache;
    }

    /** Die Google-Verbindungen der Nutzer — fuer Base-Dogs mit `static anmeldung` (createHttpApplication, Tests). */
    useVerbindungen(verbindungen: GoogleVerbindungen | undefined): void {
        this.deps.verbindungen = verbindungen;
    }

    /** Die API-Schluessel fuer Base-Dogs (Teil 6) — createHttpApplication setzt sie ueber die Deps, Tests hier. */
    useSchluessel(schluessel: BaseDogSchluessel | undefined): void {
        this.deps.schluessel = schluessel;
    }

    /**
     * Wer einen Lauf ausfuehrt, fuer die Verbindungen: die echte Nutzer-ID, sonst niemand. Der Super-User ohne Nutzer
     * und anonyme Laeufe haben keine Verbindung; einen Rueckgriff auf den Kennel-Besitzer gibt es nicht (anders als bei
     * keys.fetch mit kennelGrants).
     */
    /** Der Besitzer des Kennels (Nutzer-ID), oder null. */
    static kennelBesitzer(config: IKennelConfig): string | null {
        const owner = (config as { ownerId?: unknown }).ownerId;
        return typeof owner === 'string' && owner.length > 0 ? owner : null;
    }

    /**
     * Teil 6 (H1): der Besitzer, dessen Besucher-Schluessel dieser Lauf nehmen darf — nur wenn er den Kennel selbst
     * bestaetigt hat (`besucherSchluesselVon` = Besitzer; eine Uebertragung leert es) und nur an der Kopfversion
     * (`?version=` auf eine alte Version bekommt keinen). Lazy: die Kopf-Pruefung kostet eine Abfrage und laeuft erst,
     * wenn ein Dog ohne eigenen Schluessel des Ausfuehrenden nach einem fragt.
     */
    besucherSchluesselBesitzer(config: IKennelConfig): () => Promise<string | null> {
        const owner = KennelRunHandler.kennelBesitzer(config);
        const bestaetigt = (config as { besucherSchluesselVon?: unknown }).besucherSchluesselVon;
        if (!owner || bestaetigt !== owner) return async () => null;
        return async () => ((await this.deps.kennelsController.isHeadVersion(config)) ? owner : null);
    }

    static ausfuehrenderNutzer(ctx: VmGlobalCapabilityContext | undefined): string | null {
        if (!ctx || ctx.isSuperUser) return null;
        const userId = ctx.userId;
        if (typeof userId !== 'string' || !userId || userId.includes(':dog:')) return null;
        return userId;
    }

    /**
     * Register run, execute, and public kennel routes (Pfade aus der Routentabelle).
     * HEAD steht VOR GET: ohne eigene Route beantwortet Express HEAD ueber den GET-Handler —
     * und liesse den Kennel laufen. Die Alt-Weiche `/:name` kommt zuletzt.
     */
    registerRoutes(app: any): void {
        app.get(API_ROUTE.kennelRun, (req: any, res: any) => this.handleRun(req, res));
        app.post(API_ROUTE.kennelRun, (req: any, res: any) => this.handleRun(req, res));
        app.get(API_ROUTE.kennelExecute, (req: any, res: any) => this.handleExecute(req, res));
        app.post(API_ROUTE.kennelExecute, (req: any, res: any) => this.handleExecute(req, res));
        app.head(PUBLIC_ROUTE.kennel, (req: any, res: any) => void this.handlePublicHead(req, res));
        app.get(PUBLIC_ROUTE.kennel, (req: any, res: any) => void this.handlePublicGet(req, res));
        app.post(PUBLIC_ROUTE.kennel, (req: any, res: any) => void this.handlePublicPost(req, res));
        if (KennelRunHandler.legacyRedirectEnabled()) {
            app.all(LEGACY_ROUTE.kennel, (req: any, res: any, next: any) => this.legacyRedirect(req, res, next));
        }
    }

    /** Zaehlt ein Lauf dieser Quelle in die Kennel- und Dog-Statistik? Die Doku-Laeufe (openapi.json) nicht (D8). */
    static countsInStats(source: KennelCallSource): boolean {
        return source !== 'swagger';
    }

    /** LEGACY_KENNEL_REDIRECT: Default an; nur `0`/`false` schaltet die Alt-Weiche ab. */
    public static legacyRedirectEnabled(): boolean {
        const flag = (process.env.LEGACY_KENNEL_REDIRECT || '').trim().toLowerCase();
        return flag !== '0' && flag !== 'false';
    }

    // --- Public helpers (used by KennelSwaggerHandler and KennelBundleHandler) ---

    /** Fetch a kennel config, optionally a specific version. */
    public async loadKennelConfig(id: string, versionOverride?: string): Promise<IKennelConfig | null> {
        const lookupId = versionOverride || id;
        const result = await this.deps.kennelsController.getById(lookupId);
        return result.ok && result.data ? result.data : null;
    }

    /** Merge default + request query params (all lowercased). */
    public mergeQueryParams(defaults: Record<string, string> | undefined, reqQuery: Record<string, any>): Record<string, string> {
        const result: Record<string, string> = {};
        if (defaults) {
            Object.entries(defaults).forEach(([k, v]) => {
                result[k.toLowerCase()] = String(v).toLowerCase();
            });
        }
        Object.keys(reqQuery).forEach((key) => {
            const val = typeof reqQuery[key] === 'string' ? reqQuery[key] : String(reqQuery[key]);
            result[key.toLowerCase()] = val.toLowerCase();
        });
        return result;
    }

    /**
     * Die Lead-Ausgabe eines Kennels, wie ein anonymer Besucher sie unter GET /k/:id bekaeme — fuer die
     * Landing (P5): dasselbe Gate (RUN fuer Anonyme), derselbe Lauf, aber die Quelle bestimmt der Aufrufer
     * (`landing` rankt nicht). `null`, wenn der Kennel fehlt, fuer Anonyme nicht ausfuehrbar ist oder der
     * Lead kein Ergebnis traegt; ein abgebrochener Lauf wirft wie bei runKennel.
     */
    public async runLeadAsAnonymous(
        kennelId: string,
        query: Record<string, string>,
        attribution: KennelRunAttribution,
    ): Promise<unknown | null> {
        const config = await this.loadKennelConfig(kennelId);
        if (!config || accessOf(config as any, ANONYMOUS) === 'none') return null;
        const leadRef = config.dogIds?.[0];
        if (!leadRef) return null;
        const merged = this.mergeQueryParams(config.defaultQuery, query);
        // Ergebnis-Cache, Scope `landing` (D10): ein Neustart oder eine zweite Instanz rendert ohne Lauf.
        const lookup = await this.lookupResult({
            config,
            ctx: undefined,
            query: merged,
            body: config.defaultBody,
            bypass: false,
            landing: { fallbackTtl: KennelRunHandler.landingFallbackTtl() },
        });
        if (lookup.state === 'hit') {
            this.recordCacheHit(config, attribution.source);
            const cached = KennelResultCache.valueOf(lookup.entry);
            return cached.status === 'ok' ? cached.result : null;
        }
        const ticket = lookup.state === 'off' ? null : lookup.ticket;
        try {
            const waves = await this.runKennel(config, merged, config.defaultBody, undefined, undefined, attribution);
            if (ticket) await ticket.settle(waves, leadRef);
            const outcome = LeadOutcome.of(waves, leadRef);
            if (outcome.status !== 'ok') return null;
            return KeyRunState.forResult(waves).scrubValue(outcome.result);
        } finally {
            ticket?.abandon();
        }
    }

    /** Ohne eigene TTL haelt der Cache Landing und Liste so lange wie ihr altes Memo (LANDING_HTML_MEMO_MS). */
    static landingFallbackTtl(): ResultCacheTtl {
        const ms = positiveIntFromEnv('LANDING_HTML_MEMO_MS', 300_000);
        return ResultCacheTtl.fromValue(Math.max(1, Math.ceil(ms / 1000)));
    }

    /**
     * Run a kennel and return waves.
     * @param capabilityCtx Optional auth context (userId/isSuperUser) forwarded to
     *   every SerializedDog so registered VM-Global-Capabilities can tenant-scope
     *   their bridges (e.g. `jsonStore` per-user key prefix).
     * @param vmTimeoutMs Optional per-run override for the SerializedDog VM execution
     *   timeout (ms). Resolution order: vmTimeoutMs param > SLOPDOGS_VM_TIMEOUT_MS env >
     *   10000ms default. Run-Time-Param (Welle 12 Korrektur) -- nicht in IKennelConfig.
     * @param attribution Wer den Lauf ausgeloest hat (P4). Jeder begonnene Lauf wird genau einmal
     *   gezaehlt — im finally, synchron, ohne DB; ein Lauf ohne Quelle zaehlt als `unknown`.
     */
    public async runKennel(
        config: IKennelConfig,
        query?: Record<string, string>,
        body?: any,
        capabilityCtx?: VmGlobalCapabilityContext,
        vmTimeoutMs?: number,
        attribution?: KennelRunAttribution,
    ): Promise<Waves> {
        const lineageId = (config as any).lineageId || config.id; // dieselbe Regel wie createMimicAdopter
        const source: KennelCallSource = attribution?.source ?? 'unknown';
        if (source === 'unknown' && isRuntimeLogVerbose()) {
            console.warn(`[KennelRunHandler] Lauf ohne Quelle (${lineageId}) — zaehlt als unknown`, new Error('attribution').stack);
        }
        const memBefore = memSnapshot();
        const startedAt = Date.now();
        // Der Wachposten nennt laufende Kennels in seinen Alarmzeilen (nur ID und Quelle).
        const watchToken = Watchpost.shared?.runStarted(lineageId, source);
        let waveCount: number | undefined;
        let leadFailed = false;
        const keyRun = new KeyRunState();
        const counted = KennelRunHandler.countsInStats(source);
        const trace = new KennelRunTrace();
        let laufAnbieter: LaufVerbindungsAnbieter | null = null;
        let laufSchluessel: LaufSchluesselAnbieter | null = null;
        try {
            const policy = new DogRunPolicy(config, capabilityCtx);
            const mimicAdopter = await this.createMimicAdopter(config, policy);
            // P4c: jeder Lauf traegt seinen Kennel und einen eigenen Laufzustand (benutzte Schluessel,
            // Memo) — die Capabilities aller Dogs teilen ihn. Ohne Request-Kontext bleibt es anonym.
            const runCtx: VmGlobalCapabilityContext = {
                ...(capabilityCtx ?? {}),
                kennelLineageId: lineageId,
                kennelOwnerId: (config as any).ownerId ?? null,
                runState: keyRun,
            };

            const kennelRun = new KennelRun(
                config,
                this.deps.baseDogsMap,
                this.createSerializedDogFactory(policy, trace),
                query || {},
                body,
                [],
                this.deps.cacheHandler,
                mimicAdopter,
            );
            kennelRun.setCapabilityContext(runCtx);
            // Anmeldung als Baustein: Base-Dogs mit `static anmeldung` bekommen die Verbindung des Ausfuehrenden — nur in
            // Kennels, die er selbst in der Hand hat, ohne fremde Dogs (DogRunPolicy.verbindungenErlaubt). Wer eine bekommt,
            // macht den Lauf persoenlich: der Ergebnis-Cache legt ihn nie geteilt ab (KeyRunState.personalUses).
            const verbindungen = this.deps.verbindungen;
            laufAnbieter = verbindungen
                ? verbindungen.anbieterFuer(KennelRunHandler.ausfuehrenderNutzer(capabilityCtx), () => policy.verbindungenErlaubt(), keyRun)
                : null;
            // Teil 6: API-Schluessel fuer Base-Dogs — eigener vor dem fuer Besucher freigegebenen des Kennel-Besitzers. Kein
            // persoenlicher Lauf: die Antworten der Dienste haengen nicht am Nutzer (Windy traegt den Fingerabdruck im Cache).
            const schluesselDienst = this.deps.schluessel;
            laufSchluessel = schluesselDienst
                ? schluesselDienst.anbieterFuer({
                      ausfuehrender: schluesselDienst.ausfuehrenderVon(capabilityCtx),
                      kennelBesitzer: this.besucherSchluesselBesitzer(config),
                      run: keyRun,
                  })
                : null;
            kennelRun.setBaseDogLaufOptionen({
                verbindungen: laufAnbieter,
                schluessel: laufSchluessel,
                beiPersoenlich: (grund) => keyRun.notePersonalUse(grund),
            });
            if (typeof vmTimeoutMs === 'number' && vmTimeoutMs > 0) {
                kennelRun.setVmTimeoutMs(vmTimeoutMs);
            }
            // P4b: jeder einzelne Dog-Lauf zaehlt — mit derselben Lineage und Quelle wie der Kennel.
            // Synchron im finally von letOut(), im Speicher; kein await, keine Query zwischen Wellen.
            const callCounter = this.deps.callCounter;
            kennelRun.setDogRunObserver({
                onDogRun: (r) => {
                    if (r.outcome !== 'ok') trace.noteDogFailure();
                    if (!counted) return;
                    const dogKey = dogStatsKeyOf(r.dog);
                    if (!dogKey) return;
                    callCounter.recordDog({
                        dogKey,
                        kennelLineageId: lineageId,
                        source,
                        outcome: r.outcome,
                        cached: r.outcome === 'ok' && r.cacheHits > 0 && r.cacheMisses === 0,
                        cacheHits: r.cacheHits,
                        cacheMisses: r.cacheMisses,
                        durationMs: r.durationMs,
                    });
                },
            });
            const season = await kennelRun.run();
            trace.noteChangedMimics(await this.persistNewMimics(config, season.exhausted, policy));
            // Pass config so onLeadDependencyPath is annotated — the lead-trail must be visible.
            // P4c: jeder im Lauf benutzte Schluessel-Wert faellt hier aus result, error und vmContext;
            // die Waves tragen ihren Lauf mit, damit Antwort und Snapshot noch einmal scrubben koennen.
            const waves = convertSeasonToWaves(season, config, keyRun);
            waveCount = (waves as any).wave?.length;
            KeyRunState.attach(waves, keyRun);
            KennelRunTrace.attach(waves, trace);
            // Der Ausgang des Leads, einmal aus der Season entschieden und an die Waves gehaengt:
            // ok | empty (lief, lieferte nichts) | failed (Fehler, auch leerer Text) | not_run (lief nie).
            // Jeder Weg nach aussen liest ihn ueber LeadOutcome.of(waves) — kein 200 mit leerem Rumpf mehr.
            const outcome = LeadOutcome.fromRun(waves, season, config.dogIds?.[0]);
            LeadOutcome.attach(waves, outcome);
            leadFailed = outcome.failed;
            return waves;
        } catch (err) {
            leadFailed = true; // "Nothing to harvest" oder Infrastruktur
            throw keyRun.scrubError(err); // P4c: kein Wert in Text oder Stack
        } finally {
            // Verbindungen gelten nur in ihrem Lauf: eine irgendwo festgehaltene wirft ab hier.
            laufAnbieter?.schliesse();
            laufSchluessel?.schliesse();
            Watchpost.shared?.runEnded(watchToken);
            // genau ein record je begonnenem Lauf — ausser fuer die Doku (openapi.json, D8): sie ist keine Nutzung.
            if (counted) this.deps.callCounter.record(lineageId, source, leadFailed);
            logKennelRun({
                kennelId: lineageId,
                source,
                dogCount: config.dogIds?.length,
                waveCount,
                durationMs: Date.now() - startedAt,
                before: memBefore,
                after: memSnapshot(),
            });
        }
    }

    /**
     * Build an adopter that reuses saved MimicDogs instead of conjuring fresh placeholders.
     *
     * Strategy (option c — lineage-aware adoption):
     *   1. Collect every non-base dogId this kennel has ever carried across all its versions.
     *      This is the kennel's "memory" — mimic lineageIds it used to own before the UI (or
     *      any client) dropped them from dogIds on a later PUT.
     *   2. When autoMimic asks for a mimic of pact X, query the deep for all MimicDog lineages
     *      whose config.imitates === X.
     *   3. Prefer a candidate whose lineageId is in the kennel's memory (optionally augmented
     *      with the caller's hint set). Tie-break on newest createdAt. Fall back to the
     *      newest match overall if nothing is remembered.
     *
     * The returned mimic carries its stable lineageId; persistNewMimics later heals it back
     * into config.dogIds so the kennel remembers it on subsequent runs without re-adopting.
     */
    private async createMimicAdopter(config: IKennelConfig, policy: DogRunPolicy): Promise<MimicAdopter> {
        const { kennelsController } = this.deps;

        // Assemble the kennel's lineage memory from every historical version.
        const remembered = new Set<string>();
        const kennelLineageId = (config as any).lineageId || config.id;
        try {
            const versions = await kennelsController.getVersions(kennelLineageId);
            for (const v of versions) {
                const dogIds = (v.config as IKennelConfig)?.dogIds ?? [];
                for (const id of dogIds) {
                    if (typeof id === 'string' && !id.startsWith('base:')) {
                        remembered.add(id);
                    }
                }
            }
        } catch (err) {
            if (isRuntimeLogVerbose()) {
                console.warn('[KennelRunHandler.createMimicAdopter] history lookup failed:', err);
            }
        }

        // Die MimicDog-Partition wird EINMAL pro Run geladen, nicht einmal pro offenem Pact.
        // Der Fetch stand frueher IN der Closure unten, und KennelRun ruft den Adopter in einer
        // sequentiellen Schleife fuer JEDEN unerfuellten Pact auf: drei offene Pacts waren drei
        // volle Tabellenladungen derselben, waehrend des Runs unveraenderlichen Menge in einem
        // einzigen Request.
        //
        // Lazy, nicht eager: es gibt Runs ganz ohne offenen Pact, die sollen nichts laden.
        // Die Promise selbst wird gemerkt (nicht ihr Ergebnis), damit parallele Aufrufe sich
        // dieselbe Ladung teilen statt zwei auszuloesen. Sie lebt genau so lange wie dieser
        // Run — ein prozessweiter Cache waere ein Leck und lieferte ausserdem veraltete Mimics.
        let mimicCandidates: Promise<MimicCandidate[]> | null = null;
        const loadMimicCandidates = (): Promise<MimicCandidate[]> => {
            if (!mimicCandidates) {
                mimicCandidates = this.readMimicCandidates();
            }
            return mimicCandidates;
        };

        return async (pactName, preferredLineageIds) => {
            // Union the kennel's own memory with any hint the core passed in.
            const memory = new Set<string>(remembered);
            preferredLineageIds.forEach((id) => memory.add(id));

            // Keep only the mimics that imitate this pact — and that this kennel may adopt: runnable
            // (P3.5) and held by the kennel's own hands or the system, never by a stranger who could then
            // rewrite the kennel through it (DogRunPolicy.mayAdopt).
            // `.filter` liefert eine eigene Liste — die gemerkte Ladung darf vom sort() weiter
            // unten nicht umsortiert werden.
            const candidates = (await loadMimicCandidates()).filter((c) => c.imitates === pactName && policy.mayAdopt(c.acl));
            if (candidates.length === 0) return null;

            // Option (c): remembered lineages win; tie-break by newest createdAt.
            // If nothing is remembered, fall back to the newest match overall.
            const rememberedCands = candidates.filter((c) => memory.has(c.lineageId));
            const pool = rememberedCands.length > 0 ? rememberedCands : candidates;
            pool.sort((a, b) => b.createdAt - a.createdAt);
            // Die Konfig nur fuer den Sieger; verschwand seine Zeile seit der Kopfwahl, ist der naechste dran.
            for (const winner of pool) {
                const cfg = await winner.loadCfg();
                if (!cfg) continue;
                const mimicCfg: IMimicDogConfig = {
                    ...cfg,
                    id: cfg.id ?? winner.versionId,
                    lineageId: winner.lineageId,
                };
                return policy.instantiate(mimicCfg, winner.versionId, winner.acl, winner.lineageId) as MimicDog<unknown>;
            }
            return null;
        };
    }

    /**
     * Die neuesten MimicDog-Zeilen als Adoptions-Kandidaten — schmal: Lineage, createdAt, Rechte und der
     * imitierte Pact, nie die Konfig aller Mimics (die laedt erst der Sieger). Pact-unabhaengig: die Zeilen
     * sind fuer alle offenen Pacts eines Runs dieselben, nur der Filter darauf unterscheidet sich.
     * Scheitert der schmale Weg (Postgres: ungueltiges JSON im Cast), der alte volle.
     */
    private async readMimicCandidates(): Promise<MimicCandidate[]> {
        const store = this.deps.nodesStore;
        let heads: MimicHeadRow[];
        try {
            heads = await store.findMimicHeads();
        } catch (err) {
            console.warn('[KennelRunHandler] schmale Mimic-Koepfe gescheitert, voller Weg:', err instanceof Error ? err.message : err);
            return this.readMimicCandidatesFull();
        }
        return heads
            .filter((row) => row.imitates !== null)
            .map((row) => ({
                versionId: row.id,
                lineageId: row.cfgLineageId || row.lineageId || row.id,
                createdAt: row.createdAt ? new Date(row.createdAt).getTime() : 0,
                imitates: row.imitates,
                acl: aclOf(row),
                loadCfg: async () => {
                    const [full] = await store.findRowsByIds([row.id]);
                    try {
                        return full?.serializedDogConfig ? (JSON.parse(full.serializedDogConfig) as IMimicDogConfig) : null;
                    } catch {
                        return null;
                    }
                },
            }));
    }

    /** Der alte Weg: alle Kopf-Konfigs auf einmal. Nur noch Rueckfall. */
    private async readMimicCandidatesFull(): Promise<MimicCandidate[]> {
        const rows = await this.deps.nodesStore.findLatestVersionsByType(MimicDog.name);
        const candidates: MimicCandidate[] = [];
        for (const row of rows as any[]) {
            const raw =
                typeof row.serializedDogConfig === 'string'
                    ? (() => {
                          try {
                              return JSON.parse(row.serializedDogConfig);
                          } catch {
                              return null;
                          }
                      })()
                    : row.serializedDogConfig;
            if (!raw) continue;
            const lineageId = raw.lineageId || row.lineageId || row.id;
            if (!lineageId) continue;
            candidates.push({
                versionId: row.id,
                lineageId,
                createdAt: row.createdAt ? new Date(row.createdAt).getTime() : 0,
                imitates: typeof raw.imitates === 'string' ? raw.imitates : null,
                acl: aclOf(row),
                loadCfg: async () => raw as IMimicDogConfig,
            });
        }
        return candidates;
    }

    /**
     * Translate the request's AuthCtx into the core's VmGlobalCapabilityContext.
     * - logged in: { userId, isSuperUser:false }
     * - dev mode / super-user: { userId:null, isSuperUser:true }
     * - anonymous: { userId:null, isSuperUser:false }
     * undefined req.ctx (legacy callers) -> undefined, capabilities stay raw.
     */
    public toCapabilityCtx(reqCtx: any): VmGlobalCapabilityContext | undefined {
        if (!reqCtx) return undefined;
        return {
            userId: reqCtx.user?.id ?? null,
            isSuperUser: !!reqCtx.isSuperUser,
        };
    }

    // --- Ergebnis-Cache (0.4.0) ---

    /**
     * Nachschlagen im Ergebnis-Cache — der Aufrufer hat den Zugriff schon geprueft. Ohne Cache, oder wenn das
     * Nachschlagen selbst scheitert: `off`, der Lauf geht wie bisher.
     */
    public async lookupResult(input: CacheLookupInput): Promise<CacheLookup> {
        const cache = this.deps.resultCache;
        if (!cache) return { state: 'off', reason: 'no result cache' };
        try {
            return await cache.lookup({ ...input, bypass: input.bypass && canManageAcl(input.config as AclEntity, input.ctx) });
        } catch (err) {
            console.warn('[KennelRunHandler] Ergebnis-Cache nicht befragt, Lauf wie ohne Cache:', (err as Error)?.message ?? err);
            return { state: 'off', reason: 'lookup failed' };
        }
    }

    /** Ein Treffer zaehlt als Aufruf seiner Quelle und in `cached` — Dog-Zeilen entstehen keine. */
    public recordCacheHit(config: IKennelConfig, source: KennelCallSource): void {
        this.deps.callCounter.recordHit(KennelResultCache.lineageOf(config), source, false);
    }

    /** Das eigene Treffer-Budget je Quelle fuer In-Process-Aufrufer (MCP): null = frei, sonst die Ablehnung. */
    public cacheHitDenial(ctx: AuthCtx | undefined): { status: number; message: string; retryAfterSec: number } | null {
        const gates = this.deps.runGates;
        if (!gates) return null;
        const entered = gates.cacheHits.enter(RunSource.of(ctx, null));
        if (!entered.ok) return entered.denial;
        entered.pass.leave();
        return null;
    }

    /**
     * Die Auskunft ueber den Ergebnis-Cache eines Kennels (get_kennel, GET /api/kennels/:id/result-cache): TTL und
     * Klasse — die Gruende fuer `ctx` geschwaerzt wie in P1. Nur der Besitzer bekommt mit den Aufrufzahlen die
     * Herabstufung und den Hinweis aus der Statistik.
     */
    public async resultCacheReport(
        config: IKennelConfig,
        ctx: AuthCtx | undefined,
        calls: { last30d: number; cached30d?: number } | null,
    ): Promise<ResultCacheReport> {
        const ttl = ResultCacheTtl.ofKennel(config);
        const classification = await this.cacheClasses.classify(config);
        const view = KennelCacheClassifier.view(classification.redactedFor(ctx), ttl);
        if (!calls || !canManageAcl(config as AclEntity, ctx)) return { resultCacheTtl: ttl.value, cacheClass: view };
        const notes = ResultCacheAdvice.notes({
            ttl,
            view,
            last30d: calls.last30d,
            cached30d: calls.cached30d ?? 0,
            downgrade: await this.downgradeOf(config),
        });
        return { resultCacheTtl: ttl.value, cacheClass: { ...view, ...notes } };
    }

    private async downgradeOf(config: IKennelConfig): Promise<string | null> {
        const cache = this.deps.resultCache;
        if (!cache) return null;
        try {
            const fingerprint = await cache.fingerprints.of(config);
            return cache.downgradeOf(KennelResultCache.lineageOf(config), fingerprint.hash)?.reason ?? null;
        } catch {
            return null;
        }
    }

    /** Der Besitzer will frisch: Cache-Control bzw. Pragma no-cache. */
    private static wantsFresh(req: Request): boolean {
        const header = (name: string) => String(req.get(name) ?? '').toLowerCase();
        return header('cache-control').includes('no-cache') || header('pragma').includes('no-cache');
    }

    /**
     * Lead-Ergebnis fuer /k/ und /execute (E7): erst der Cache — ein Treffer geht gegen das Treffer-Budget, nicht gegen
     * Lauf-Platz und Lauf-Token —, erst ein Fehlschlag in die Zulassung und in den Lauf. Ein Lauf, den der Cache
     * erwartet, wird danach durch das Tor abgelegt (oder nicht).
     */
    private async serveLead(req: Request, res: Response, plan: LeadRunPlan): Promise<void> {
        const leadRef = plan.config.dogIds?.[0];
        const lookup = await this.lookupResult({
            config: plan.config,
            ctx: req.ctx,
            query: plan.query,
            body: plan.body,
            bypass: KennelRunHandler.wantsFresh(req),
        });
        if (lookup.state === 'hit') {
            const gates = this.deps.runGates;
            if (gates && !HeavyRequestLimiter.admitCacheHit(req, res, gates.cacheHits)) return;
            this.recordCacheHit(plan.config, plan.source);
            res.setHeader('X-SlopDogs-Cache', 'hit');
            res.setHeader('Age', String(lookup.ageSec));
            this.sendCached(req, res, lookup.entry);
            return;
        }
        const ticket = lookup.state === 'off' ? null : lookup.ticket;
        try {
            if (!(await this.admitRun(req, res, plan.pot))) return;
            if (ticket) res.setHeader('X-SlopDogs-Cache', lookup.state);
            const waves = await this.runKennel(plan.config, plan.query, plan.body, this.toCapabilityCtx(req.ctx), undefined, {
                source: plan.source,
            });
            this.sendLeadOutcome(req, res, waves, leadRef!, plan.access);
            if (ticket) await ticket.settle(waves, leadRef);
        } finally {
            ticket?.abandon();
        }
    }

    /** Ein Treffer als Antwort — derselbe Weg wie ein Lauf (Art, Lobby-Form, Sandbox), ohne KennelRun und Worker. */
    private sendCached(req: Request, res: Response, entry: KennelResultEntry): void {
        const cached = KennelResultCache.valueOf(entry);
        if (cached.status === 'empty') {
            SecurityHeaders.markKennelOutput(res);
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.status(200).send('null');
            return;
        }
        this.sendResult(res, cached.result, req, null);
    }

    /** Zulassung eines Laufs im Handler; ohne Toepfe (Tests) immer frei. */
    private async admitRun(req: Request, res: Response, pot: LeadRunPlan['pot']): Promise<boolean> {
        const gates = this.deps.runGates;
        if (!gates) return true;
        return HeavyRequestLimiter.admit(req, res, pot === 'public' ? gates.publicRuns : gates.heavy, gates.sources);
    }

    // --- Private internals ---

    /**
     * Laedt die Dogs eines Laufs. P3.5: nur, was der Kennel tragen darf (DogRunPolicy.mayRun —
     * ein fremder privater Dog fehlt, der Lead faellt dann aus), und mit den Rechten des
     * Lineage-Kopfes, nicht der gepinnten Version. Dem Aufrufer fremde Dogs laufen in einem
     * eigenen Kapazitaets-Namensraum (8.15: kein Owner-jsonStore, keine Keys).
     */
    private createSerializedDogFactory(policy: DogRunPolicy, trace: KennelRunTrace) {
        const { nodesStore } = this.deps;
        return async (ids: string[]): Promise<Array<SerializedDog<unknown>>> => {
            const [serialized, mimics] = await Promise.all([
                nodesStore.findLatestVersionsByType(SerializedDog.name, ids),
                nodesStore.findLatestVersionsByType(MimicDog.name, ids),
            ]);
            // Deduplicate by lineageId — if a dog exists as both SerializedDog and MimicDog type,
            // keep only the most recent version (MimicDog wins when type was upgraded via save).
            const byLineage = new Map<string, any>();
            for (const sd of [...serialized, ...mimics]) {
                const row = sd as any;
                const cfg = typeof row.serializedDogConfig === 'string' ? JSON.parse(row.serializedDogConfig) : row.serializedDogConfig;
                const lid = cfg.lineageId || row.lineageId || row.id;
                const existing = byLineage.get(lid);
                if (!existing || new Date(row.createdAt) > new Date(existing.createdAt)) {
                    byLineage.set(lid, row);
                }
            }
            const rows = Array.from(byLineage.entries());
            const acl = await DogAclIndex.load(
                nodesStore,
                rows.map(([lineageId, sd]) => ({ id: sd.id, lineageId })),
            );
            const dogs: Array<SerializedDog<unknown>> = [];
            for (const [lineageId, sd] of rows) {
                const dogAcl = acl.aclOf({ id: sd.id, lineageId });
                if (!policy.mayRun(dogAcl)) {
                    if (isRuntimeLogVerbose()) console.log(`[KennelRunHandler] Dog ${lineageId} darf in diesem Kennel nicht laufen (P3.5)`);
                    continue;
                }
                const config = typeof sd.serializedDogConfig === 'string' ? JSON.parse(sd.serializedDogConfig) : sd.serializedDogConfig;
                trace.noteVersion(lineageId, sd.id);
                dogs.push(policy.instantiate(config, sd.id, dogAcl!, lineageId));
            }
            return dogs;
        };
    }

    /**
     * Speichert frisch erzeugte Auto-Mimics und heilt adoptierte in die dogIds. Ein neuer Mimic
     * bekommt Owner und Sichtbarkeit aus seinem Kennel (DogRunPolicy.newMimicAcl).
     */
    /** Liefert, wie viele Mimics der Lauf gespeichert oder in die dogIds geheilt hat (Tor des Ergebnis-Caches). */
    private async persistNewMimics(config: IKennelConfig, exhausted: any[], policy: DogRunPolicy): Promise<number> {
        const { nodesStore } = this.deps;
        const mimicAcl = policy.newMimicAcl();
        const currentDogIds = new Set<string>(config.dogIds ?? []);
        const freshLineageIds: string[] = [];
        const adoptedLineageIds: string[] = [];

        for (const dog of exhausted) {
            if (!(dog instanceof MimicDog)) continue;
            const mimic = dog as MimicDog<unknown>;
            const existingLineageId = mimic.instanceConfig?.lineageId;

            if (existingLineageId) {
                // Already persisted in the deep (either from dogIds or adopted via MimicAdopter).
                // If the kennel's dogIds don't yet remember it, heal it in so next run loads it directly.
                if (!currentDogIds.has(existingLineageId)) {
                    adoptedLineageIds.push(existingLineageId);
                    currentDogIds.add(existingLineageId);
                    if (isRuntimeLogVerbose()) {
                        console.log(`[KennelRunHandler] Heal adopted mimic into dogIds (lineageId: ${existingLineageId})`);
                    }
                }
                continue;
            }

            const versionId = generateVersionId();
            const lineageId = generateLineageId();
            const cfg = {
                ...mimic.instanceConfig,
                id: versionId,
                lineageId,
                parentId: null,
                displayName: mimic.instanceConfig?.displayName || mimic.storageId,
            };

            await nodesStore.save({
                id: versionId,
                type: MimicDog.name,
                lineageId,
                parentId: null,
                displayName: cfg.displayName,
                serializedDogConfig: JSON.stringify(cfg),
                ownerId: mimicAcl.ownerId,
                visibility: mimicAcl.visibility,
                createdAt: new Date(),
            });

            mimic.instanceConfig.id = versionId;
            mimic.instanceConfig.lineageId = lineageId;
            mimic.instanceConfig.parentId = null;
            mimic.instanceConfig.displayName = cfg.displayName;

            freshLineageIds.push(lineageId);
            if (isRuntimeLogVerbose()) {
                console.log(`[KennelRunHandler] Persisted new mimic '${cfg.displayName}' (lineageId: ${lineageId})`);
            }
        }

        const addedLineageIds = [...freshLineageIds, ...adoptedLineageIds];
        if (addedLineageIds.length > 0) {
            const updatedDogIds = [...(config.dogIds ?? []), ...addedLineageIds];
            await this.deps.kennelsController.heal(config.id, {
                dogIds: updatedDogIds,
            } as any);
            // Keep the in-memory config in sync so the /run response reflects the heal.
            config.dogIds = updatedDogIds;
        }
        return addedLineageIds.length;
    }

    /**
     * Das Lead-Ergebnis als Antwort. P4c: vorher noch einmal der Scrub des Laufs (`waves`) — die
     * Waves sind schon bereinigt, das hier ist die letzte Tuer vor dem Draht (Defense-in-Depth).
     */
    /** Ohne Waves (Treffer des Ergebnis-Caches): der Wert ist schon bereinigt abgelegt, es gibt nichts zu scrubben. */
    private sendResult(res: any, rawResult: any, req: any, waves: Waves | null) {
        const result = KeyRunState.forResult(waves).scrubValue(rawResult);
        // Kennel-Ausgabe ist Inhalt des Kennel-Besitzers: Sandbox, wo immer sie ausgeliefert wird (SecurityHeaders).
        SecurityHeaders.markKennelOutput(res);
        // Lobby-Shape { snapshot, live }: Browser bekommt das HTML, API-Clients den Snapshot.
        if (isLobbyLeadShape(result)) {
            const wantsJson = clientWantsJson(req);
            if (wantsJson) {
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                res.status(200).json((result as any).snapshot);
                return;
            }
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.status(200).send((result as any).live);
            return;
        }
        if (typeof result === 'string' && isHtmlResultString(result)) {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.status(200).send(result);
        } else if (typeof result === 'string' && isMarkdownResultString(result)) {
            res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
            res.status(200).send(result);
        } else {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.status(200).json(result);
        }
    }

    /**
     * Ein Fehlertext fuer die Antwort: Leser (READ) bekommen die Nachricht, RUN-Leser nur den
     * Platzhalter (W13) — die Nachricht eines Laufs kann Dog-Namen und Code-Stellen tragen.
     * `String(err)` statt `err.stack`: nie ein Stack nach draussen.
     */
    private static errorText(err: any, access: Access): string {
        if (access !== 'read') return REDACTED_TEXT;
        return err?.message || String(err);
    }

    // --- Route handlers ---

    /**
     * GET|POST /api/kennels/:id/run. Kennel-Gate RUN; READ bekommt die Waves (je Dog redigiert)
     * und die Konfiguration, RUN nur die Form des Laufs (kennelRunView, W17 Stufe 1).
     */
    private async handleRun(req: any, res: any): Promise<void> {
        try {
            const config = await this.loadKennelConfig(req.params.id, req.query.version);
            if (!config) {
                res.status(404).json({ ok: false, error: `Kennel ${req.params.id} not found` });
                return;
            }
            const access = accessOf(config as any, req.ctx);
            if (access === 'none') {
                res.status(404).json({ ok: false, error: `Kennel ${req.params.id} not found` });
                return;
            }

            const query = this.mergeQueryParams(config.defaultQuery, req.query);
            const body = req.method === 'POST' && req.body !== undefined && req.body !== null ? req.body : config.defaultBody;

            const startedAt = Date.now();
            try {
                const waves = await this.runKennel(config, query, body, this.toCapabilityCtx(req.ctx), undefined, { source: 'api-run' });
                if (access === 'run') {
                    res.json(kennelRunView(waves, config, Date.now() - startedAt));
                    return;
                }
                const safeWaves = await redactWavesForCtx(waves, req.ctx, this.deps.nodesStore);
                const lead = LeadOutcome.of(waves, config.dogIds?.[0]);
                res.json({
                    ok: true,
                    lead: { status: lead.status, ...(lead.error !== undefined ? { error: lead.error } : {}) },
                    waves: safeWaves,
                    kennelConfig: withMyRights(config as any, req.ctx),
                    // P2.5: welche Paket-Version jeder Base-Dog dieses Laufs hatte (`base:<Klasse>` -> `<paket>@<version>`).
                    dogVersions: dogVersionsOf(waves),
                });
            } catch (runError: any) {
                const msg = KennelRunHandler.errorText(runError, access);
                const kennelConfig = access === 'read' ? { kennelConfig: withMyRights(config as any, req.ctx) } : {};
                if (String(runError?.message ?? runError).includes('Nothing to harvest')) {
                    res.json({ ok: false, error: msg, ...kennelConfig });
                } else {
                    console.error('[KennelRunHandler.handleRun] runKennel', runError);
                    res.status(500).json({ ok: false, error: msg, ...kennelConfig });
                }
            }
        } catch (err) {
            console.error('[KennelRunHandler.handleRun]', err);
            res.status(500).json({ ok: false, error: REDACTED_TEXT });
        }
    }

    private async handleExecute(req: any, res: any): Promise<void> {
        let access: Access = 'none';
        try {
            const config = await this.loadKennelConfig(req.params.id, req.query.version);
            if (!config) {
                res.status(404).json({ error: `Kennel ${req.params.id} not found` });
                return;
            }
            access = accessOf(config as any, req.ctx);
            if (access === 'none') {
                res.status(404).json({ error: `Kennel ${req.params.id} not found` });
                return;
            }

            const dogIds = config.dogIds || [];
            if (dogIds.length === 0) {
                res.status(400).json({ error: 'No dogs found in the kennel config' });
                return;
            }

            const queryData = this.mergeQueryParams(config.defaultQuery, req.query);
            const body = req.method === 'POST' && req.body !== undefined && req.body !== null ? req.body : config.defaultBody;
            await this.serveLead(req, res, { config, access, query: queryData, body, source: 'api-execute', pot: 'heavy' });
        } catch (err) {
            console.error('[KennelRunHandler.handleExecute]', err);
            res.status(500).json({ error: KennelRunHandler.errorText(err, access) });
        }
    }

    /** Retry-After, wenn der Speicher-Waechter den Lead abgewiesen hat: kurz, der Druck ist voruebergehend. */
    public static readonly MEMORY_PRESSURE_RETRY_AFTER_S = 10;

    /**
     * Die Antwort auf einen Lauf — ehrlich nach dem Ausgang des Leads (LeadOutcome):
     *   ok       -> 200 mit dem Ergebnis (HTML/Markdown/JSON/Lobby wie bisher);
     *   empty    -> 200 mit JSON `null`: der Lead lief fehlerfrei und lieferte nichts. Bewusst nicht 204 —
     *               ein leerer Rumpf war genau die Mehrdeutigkeit, die einen Fehler versteckte, und
     *               `fetch().json()` scheitert an 204; `null` ist gueltiges JSON und eindeutig "kein Wert";
     *   failed + Speicher-Waechter -> 503 + Retry-After (der Server, nicht der Kennel);
     *   failed / not_run           -> 502 `lead_failed`.
     * Fehlerdetails (Dog-id, Fehlertext) nur fuer READ-Leser (W13) — RUN-Leser und Anonyme sehen keine Interna.
     */
    public sendLeadOutcome(req: any, res: any, waves: Waves, leadRef: string, access: Access): void {
        const outcome = LeadOutcome.of(waves, leadRef);
        if (outcome.status === 'ok') {
            this.sendResult(res, outcome.result, req, waves);
            return;
        }
        if (outcome.status === 'empty') {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.status(200).send('null');
            return;
        }
        const detail =
            access === 'read'
                ? {
                      dog: leadRef,
                      detail:
                          outcome.status === 'not_run'
                              ? `Dog ${leadRef} did not run (its parents were not ready, or it may not run in this kennel).`
                              : outcome.error,
                  }
                : {};
        console.warn(
            `[KennelRunHandler] ${req?.method ?? ''} ${req?.path ?? ''}: lead ${outcome.status}${outcome.memoryPressure ? ' (memory guard)' : ''}`,
        );
        if (outcome.memoryPressure) {
            res.setHeader('Retry-After', String(KennelRunHandler.MEMORY_PRESSURE_RETRY_AFTER_S));
            res.status(503).json({
                error: 'server_busy',
                reason: 'memory_pressure',
                message: 'Server busy: not enough memory to run this kennel right now. Retry shortly.',
                ...detail,
            });
            return;
        }
        res.status(502).json({
            error: 'lead_failed',
            message: outcome.status === 'not_run' ? 'The lead dog of this kennel did not run.' : 'The lead dog of this kennel failed.',
            ...detail,
        });
    }

    /**
     * Alt-Weiche: `/<name>?…` -> 308 `/k/<name>?…`. Kein DB-Lookup, keine Zaehlung — ein
     * Fremdpfad kostet zwei billige Antworten statt eines Lookups. Methode, Body und Query
     * bleiben (RFC 7538); feste Segmente gehen per next() weiter.
     */
    public legacyRedirect(req: any, res: any, next: any): void {
        const name = String(req.params?.name ?? '');
        if (!name || FIXED_TOP_LEVEL.has(name.toLowerCase())) {
            next();
            return;
        }
        const originalUrl = String(req.originalUrl ?? '');
        const queryStart = originalUrl.indexOf('?');
        const query = queryStart >= 0 ? originalUrl.slice(queryStart) : '';
        res.redirect(308, publicKennelPath(name) + query);
    }

    /**
     * `/k/:id` eines vertrauten Kennels (TrustedKennels: Landing) laeuft ohne Sandbox, wenn die ausgelieferte Version
     * die Kopfversion ihrer Lineage ist — gleich, ob per lineageId, per Versions-GUID im Pfad oder per `?version=`
     * adressiert. Jede aeltere Version laeuft mit Sandbox.
     */
    private async trustIfTrustedKennel(res: Parameters<typeof SecurityHeaders.trustKennelPage>[0], config: IKennelConfig): Promise<void> {
        if (!TrustedKennels.isTrusted(config)) return;
        if (await this.deps.kennelsController.isHeadVersion(config)) SecurityHeaders.trustKennelPage(res);
    }

    /** Ein unbekannter oder unlesbarer Kennel sieht von aussen gleich aus: 404 JSON. */
    private sendKennelNotFound(res: any): void {
        res.status(404).json({ error: 'kennel_not_found' });
    }

    /** Bevorzugt der Aufrufer HTML (echter Browser) gegenueber JSON? API/MCP/curl: nein. */
    private prefersHtml(req: any): boolean {
        return typeof req.accepts === 'function' && req.accepts(['json', 'html']) === 'html';
    }

    /**
     * Unbekannter ODER privater Kennel. Ein anonymer Browser wird zur Login-Seite geschickt (returnTo zurueck
     * hierher), damit er sich anmelden kann statt einen nackten 404 zu sehen — einheitlich fuer beide Faelle,
     * damit die Existenz weiterhin nicht leakt (nach dem Login ist es wieder 404 bei fehlendem Zugriff). Alle
     * anderen (eingeloggt, oder API/MCP/curl) bekommen den 404 wie bisher.
     */
    private sendKennelGateOrNotFound(req: any, res: any): void {
        if (!req.ctx?.user && this.prefersHtml(req)) {
            const back = req.originalUrl || publicKennelPath(req.params.id);
            res.redirect(302, '/login?returnTo=' + encodeURIComponent(back));
            return;
        }
        this.sendKennelNotFound(res);
    }

    /**
     * HEAD /k/:id — gibt es den Kennel und darf ich ihn ausfuehren? Antwort ohne Lauf, ohne
     * Zaehlung, nicht an der Public-Bremse (die bremst nur GET/POST).
     */
    private async handlePublicHead(req: any, res: any): Promise<void> {
        try {
            const config = await this.loadKennelConfig(req.params.id, req.query.version);
            res.setHeader('Cache-Control', 'no-store');
            res.status(config && accessOf(config as any, req.ctx) !== 'none' ? 200 : 404).end();
        } catch (err) {
            console.error('[KennelRunHandler.handlePublicHead]', err);
            res.status(500).end();
        }
    }

    /** GET /k/:id — Gate RUN (W2): das Lead-Ergebnis ist die Ware, fuer jeden, der ausfuehren darf. */
    private async handlePublicGet(req: any, res: any): Promise<void> {
        const kennelId = req.params.id;
        let access: Access = 'none';
        try {
            const config = await this.loadKennelConfig(kennelId, req.query.version);
            access = config ? accessOf(config as any, req.ctx) : 'none';
            if (!config || access === 'none') {
                this.sendKennelGateOrNotFound(req, res);
                return;
            }
            await this.trustIfTrustedKennel(res, config);

            const dogIds = config.dogIds || [];
            if (dogIds.length === 0) {
                res.status(400).json({ error: 'No dogs found in the kennel config' });
                return;
            }

            const queryData = this.mergeQueryParams(config.defaultQuery, req.query);
            // Wie GET /api/…/run: ohne Request-Body die gespeicherte defaultBody-Konfiguration nutzen.
            await this.serveLead(req, res, { config, access, query: queryData, body: config.defaultBody, source: 'public', pot: 'public' });
        } catch (err) {
            console.error(err);
            res.status(500).json({ error: KennelRunHandler.errorText(err, access) });
        }
    }

    private async handlePublicPost(req: any, res: any): Promise<void> {
        const kennelId = req.params.id;
        let access: Access = 'none';
        try {
            const config = await this.loadKennelConfig(kennelId, req.query.version);
            access = config ? accessOf(config as any, req.ctx) : 'none';
            if (!config || access === 'none') {
                this.sendKennelNotFound(res);
                return;
            }
            await this.trustIfTrustedKennel(res, config);

            const dogIds = config.dogIds || [];
            if (dogIds.length === 0) {
                res.status(400).json({ error: 'No dogs found in the kennel config' });
                return;
            }

            const queryData = this.mergeQueryParams(config.defaultQuery, req.query);
            const bodyData = req.body !== undefined && req.body !== null ? req.body : config.defaultBody;

            await this.serveLead(req, res, { config, access, query: queryData, body: bodyData, source: 'public', pot: 'public' });
        } catch (err) {
            console.error(err);
            res.status(500).json({ error: KennelRunHandler.errorText(err, access) });
        }
    }
}
