// The KennelRunHandler — the huntmaster who unleashes the hounds.
// Vome speaks: to cosmic madness laws submit — the waves obey the dependency graph.
import type { AbrufAnmelden, DateiGrenzen } from '../../services/dateien/DateiGrenzen';
import type { Request, Response } from 'express';
import {
    DateiErgebnis,
    ausgabeVon,
    type DateiAusgabeDeklaration,
    type ICacheHandler,
    type VerbindungsLuecke,
} from '@martinschmieschek/slopdogs-core';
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
    type IAblageAnbieter,
    type IFreigabenAnbieter,
    type IProjektLaufAnbieter,
    type ProjektWeg,
} from '@martinschmieschek/slopdogs-core/runtime';
import { FIXED_TOP_LEVEL } from './spaRouteConstants';
import { API_ROUTE, LEGACY_ROUTE, PUBLIC_ROUTE } from './routeTable';
import { IStore, type MimicHeadRow } from '../../store/IStore';
import { DogKopfRegel } from '../../store/DogKopfRegel';
import { KennelController } from '../KennelController';
import { accessOf, aclOf, canManageAcl, canMutate, withMyRights, type Access, type AclEntity } from '../../mcp/auth/visibility';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { convertSeasonToWaves, Waves } from '../../services/WavesConverter';
import { REDACTED_TEXT, kennelRunView, redactWavesForCtx } from '../../services/wavesRedaction';
import { DogAclIndex, DogRunPolicy } from '../../services/dogAccess';
import type { KennelCallCounter } from '../../services/KennelCallCounter';
import { dogStatsKeyOf } from '../../services/dogStatsKey';
import type { KennelCallSource } from '../../store/IKennelStatsStore';
import { KeyRunState } from '../../services/keysCapability';
import { LeadOutcome } from '../../services/LeadOutcome';
import { KennelAusgabe, type KennelAusgabeArt, type KennelAusgabeAufruf } from '../../services/KennelAusgabe';
import type { KennelAusgabeMerker } from '../../services/KennelAusgabeMerker';
import { KennelCacheClassifier, type CacheClassView } from '../../services/kennelCache/KennelCacheClassifier';
import { KennelRunTrace } from '../../services/kennelCache/KennelRunTrace';
import { KennelResultCache, type CacheLookup, type CacheLookupInput } from '../../services/kennelCache/KennelResultCache';
import { KennelHttpCache, type KennelHttpCacheBasis } from '../../services/kennelCache/KennelHttpCache';
import type { KennelResultEntry } from '../../services/kennelCache/KennelResultStore';
import { HeavyRequestLimiter } from '../../server-app/heavyRequestLimiter';
import { RunSource, positiveIntFromEnv, type RunGates } from '../../server-app/runAdmission';
import { ResultCacheTtl, type ResultCacheTtlValue } from '../../services/kennelCache/ResultCacheTtl';
import { ResultCacheAdvice, type ResultCacheOwnerNotes } from '../../services/kennelCache/ResultCacheAdvice';
import type { GoogleVerbindungen, LaufVerbindungsAnbieter, LaufVerbindungsRegeln } from '../../services/verbindungen/GoogleVerbindungen';
import type { BaseDogSchluessel, LaufSchluesselAnbieter } from '../../services/schluessel/BaseDogSchluessel';
import { DateiAuslieferung } from '../../services/dateiAusgabe/DateiAuslieferung';
import { ablageRegelLuecke } from '../../services/schreiben/KennelAblageTor';

/** Die Shell (Plugin `shell`), die der Server um das HTML eines Kennels wickelt (createHttpApplication verbindet sie mit dem Plugin). */
export interface ShellSeiten {
    /**
     * Schreibt die Shell-Seite mit dem HTML des Kennels als srcdoc des Rahmens (eine Antwort, kein zweiter Abruf). false = nichts
     * geschrieben (kein Plugin, keine Faehigkeiten mehr, zu gross): der Aufrufer liefert das HTML wie ohne Shell.
     */
    wickle(kennelId: string, req: Request, res: Response, html: string): Promise<boolean>;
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
import { ShellFaehigkeiten } from '../../services/shell/ShellFaehigkeiten';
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
    /**
     * Andockstelle fuer Freigabe-Tabelle und Kennel-Ablage (Teil 7, core 0.3.7) — gebaut von dem, der sie stellt (Plugin
     * des Datei-Pakets). Ohne: jeder Base-Dog bekommt `freigabe() === null` und `ablage() === null`.
     */
    laufErweiterungen?: KennelLaufErweiterungen;
    /**
     * Teil 8 (Punkt 4) / Teil 5: die Datei-Grenzen je Besitzer — Besucher-Abrufe ueber /k/datei?datei= und ueber die
     * Kennel-Ordner-Verbindung zaehlen, groesste Datei des Besitzers. Ohne: nichts wird gezaehlt, Grenze 25 MB.
     */
    grenzen?: DateiGrenzen;
    /** Haelt die zuletzt beobachtete Art der Lead-Ausgabe je Lineage fest (KennelKopf.ausgabe). Ohne: nichts wird festgehalten. */
    ausgabe?: KennelAusgabeMerker;
}

/** Was eine Freigabe-Tabelle fuer einen Lauf erfaehrt. */
export interface FreigabenLaufKontext {
    /** Der Ausfuehrende (echte Nutzer-ID), sonst null (anonym, Super-User ohne Nutzer). */
    nutzerId: string | null;
    /** Endet mit dem Lauf: ein Anbieter, der Zustand haelt, gibt ihn hier frei und antwortet danach nicht mehr. */
    laufEnde: AbortSignal;
    /**
     * Teil 8 (Punkt 4): der Anbieter meldet den Besitzer jeder Freigabe, die er im Lauf herausgibt. Der Lauf merkt ihn sich
     * (serverseitig, nie aus dem Ergebnis des Dogs) — /k/ zaehlt den Abruf dann gegen dessen Besucher-Grenzen.
     */
    beiFreigabe?: (besitzerId: string) => void;
}

/**
 * Was eine Ablage fuer einen Lauf erfaehrt (Teil 7.9). Gefragt wird erst, wenn ein Dog `kontext.ablage()` ruft — dann sind
 * alle Dogs des Laufs geladen und `eigeneDogs` ist endgueltig.
 */
export interface AblageLaufKontext {
    /** Die Lineage des Kennels (stabil ueber Versionen) — Ordner `SlopDogs/<kennelId>`. */
    kennelId: string;
    /** Der Ausfuehrende (echte Nutzer-ID), sonst null. */
    nutzerId: string | null;
    /** Der Besitzer des Kennels, sonst null (System-Kennel). */
    besitzerId: string | null;
    /** Hat der Besitzer den Kennel fuer schreibende Besucher bestaetigt (`besucherSchreibenVon` = Besitzer)? */
    besucherSchreibenBestaetigt: boolean;
    /** DogRunPolicy.verbindungenErlaubt: der Ausfuehrende hat den Kennel in der Hand und alle Nicht-Base-Dogs sind von ihm. */
    eigeneDogs: boolean;
    /**
     * Warum `eigeneDogs` false ist (DogRunPolicy.verbindungsLueckeGrund samt Bestaetigen-Pfad: fremder Kennel, fremde Dogs,
     * nicht bestaetigt), null bei `eigeneDogs`. Fuer `luecke` der Ablage (core 0.3.8). Fehlt es: fremder Kennel.
     */
    eigeneDogsLuecke?: VerbindungsLuecke | null;
    /**
     * DogRunPolicy.besitzerDogs (M1): alle Nicht-Base-Dogs des Laufs gehoeren dem Kennel-Besitzer. Ohne das schreibt kein
     * Besucher ins Drive des Besitzers (`auch_andere`) — ein fremder Dog-Autor (auch ein Editor) koennte seinen Dog nach
     * der Freigabe aendern, und Dogs laufen in ihrer neuesten Version.
     */
    besitzerDogs: boolean;
    /** Laeuft die Kopfversion der Lineage (kein `?version=` auf eine alte)? */
    kopfVersion: boolean;
    /** Endet mit dem Lauf: eine danach noch gehaltene Ablage soll nicht mehr schreiben. */
    laufEnde: AbortSignal;
}

/**
 * Was ein Projekt-Anbieter fuer einen Lauf erfaehrt (Projekt-Dog, core 0.3.10). Gebaut erst, wenn ein Dog `kontext.projekt()`
 * (oder `projektLuecke()`) ruft — dann sind alle Dogs des Laufs geladen und `eigeneDogs`/`besitzerDogs` sind endgueltig; einmal
 * je Lauf. Welche Dog-Klasse ein Projekt bekommt (Paket der Klasse), prueft die Erweiterung selbst an der Anfrage.
 */
export interface ProjektLaufKontext {
    /** Die Lineage des laufenden Kennels (stabil ueber Versionen) — daran haengt die Bindung. */
    kennelId: string;
    /** Die Version, die laeuft (Kopf oder `?version=`/Versions-GUID/Zweig). */
    versionId: string;
    /**
     * Der Ausfuehrende (echte Nutzer-ID), sonst null (anonym). Auch bei einem Super-User seine echte ID: der Dienst rechnet
     * ohne Sonderrolle (`superUser` steht daneben, er bekommt nie P1).
     */
    nutzerId: string | null;
    /** Laeuft der Lauf mit Super-User-Kontext? */
    superUser: boolean;
    /** Der Weg des Laufs (KennelLaufOptionen.weg); null, wenn der Aufrufer keinen gesetzt hat — dann nur Ansichten (K1). */
    weg: ProjektWeg | null;
    /** Kam der Body vom Aufrufer (KennelLaufOptionen.anfrageBody === true)? Sonst nur Ansichten (`kein_anfrage_body`). */
    anfrageBody: boolean;
    /** Nur Melder (weg `lauscher`): das Projekt, das er meldet (KennelLaufOptionen.projekt); sonst null. Nie aus Body/Query. */
    projektVorgabe: string | null;
    /** Nur Shell-Lauf (weg `shell`): der Kennel, dessen Shell den Lauf angestossen hat; sonst null. */
    shellKennel: string | null;
    /** DogRunPolicy.verbindungenErlaubt: Kennel in der Hand des Ausfuehrenden, keine fremden Dogs, bestaetigt (P1). */
    eigeneDogs: boolean;
    /** Warum `eigeneDogs` false ist (DogRunPolicy.verbindungsLueckeGrund: fremder_kennel, fremde_dogs, nicht_bestaetigt), sonst null. */
    eigeneDogsLuecke: string | null;
    /** DogRunPolicy.besitzerDogs: alle Nicht-Base-Dogs des Laufs gehoeren dem Kennel-Besitzer (P2, P3). */
    besitzerDogs: boolean;
    /** Laeuft die Kopfversion der Lineage? Geschrieben wird nur dort; scheitert die Abfrage: nein. */
    kopfVersion: boolean;
    /** Endet mit dem Lauf: ein danach noch gehaltenes Projekt soll nicht mehr schreiben. */
    laufEnde: AbortSignal;
}

/** Die Andockstelle (Teil 7): je Lauf ein Anbieter fuer Freigaben, einer fuer die Ablage und einer fuer Projekte, oder null. */
export interface KennelLaufErweiterungen {
    freigaben?(ctx: FreigabenLaufKontext): IFreigabenAnbieter | null;
    ablage?(ctx: AblageLaufKontext): IAblageAnbieter | null;
    projekt?(ctx: ProjektLaufKontext): IProjektLaufAnbieter | null;
}

/** Wie ein Lauf ausserhalb der Quelle laeuft (Teil 7). */
export interface KennelLaufOptionen {
    /**
     * Die rohen Query-Werte (Gross/Klein wie gesendet, Schluessel klein) fuer `kontext.rohParameter` — siehe rohQueryVon.
     * Ohne: kein Base-Dog bekommt rohe Werte (null).
     */
    rohQuery?: Readonly<Record<string, string>> | null;
    /**
     * Der Aufrufer liefert ein Datei-Ergebnis des Leads selbst aus (GET/HEAD /k/) und verwirft es danach. Ohne: runKennel
     * verwirft jede Datei gleich nach dem Lauf (Strom abgebrochen, Quelle freigegeben) — in Waves und JSON steht nur die Sicht.
     */
    dateiAusliefern?: boolean;
    /**
     * Projekt-Dog: auf welchem Weg der Lauf kam — gesetzt vom Eingang, nie aus dem Body. /k/, /execute und /run: aus dem
     * Request-Kontext (wegVon); MCP run_kennel/execute_kennel: `mcp`; Shell-Lauf: `shell`; Melder: `lauscher`; Landing:
     * `anonym`. Snapshot, Swagger und Build setzen nichts. Fehlt er (oder ist `anfrageBody` nicht true): nur Ansichten.
     */
    weg?: ProjektWeg;
    /**
     * Projekt-Dog: kam der Body vom Aufrufer (nicht `defaultBody`)? POST /k/ und POST /execute|/run mit nicht leerem Body,
     * MCP mit `args.body`, Shell-Lauf mit Body, Melder immer. GET/HEAD /k/ und Landing: false.
     */
    anfrageBody?: boolean;
    /** Nur der Melder (Lauscher-Lauf): das Projekt, das er meldet. Sonst nie gesetzt. */
    projekt?: string;
    /** Nur der Shell-Lauf: der Kennel, dessen Shell den Lauf anstoesst. Sonst nie gesetzt. */
    shellKennel?: string;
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
    /** Die rohe Query fuer `kontext.rohParameter` (rohQueryVon). */
    rohQuery: Record<string, string>;
    body: unknown;
    /** Projekt-Dog: `body` kam vom Aufrufer (KennelLaufOptionen.anfrageBody) — nie true, wenn `defaultBody` laeuft. */
    anfrageBody: boolean;
    source: KennelCallSource;
    pot: 'public' | 'heavy';
    /** HEAD /k/ auf einen Kennel mit Datei-Lead: laeuft wie GET, ohne Rumpf. */
    head?: boolean;
}

/** Ein Kennel unter der ID eines System-Kennels, der jemandem gehoert (Altbestand vor der Sperre, M2): /k/ liefert ihn nicht. */
const SYSTEM_KENNEL_GESPERRT = {
    error: 'system_kennel_blocked',
    message:
        'This address belongs to a system kennel of this server; the kennel stored under it is not served. A maintainer has to resolve it.',
} as const;

/** Ein Besucher ohne Login — die Landing laeuft immer so (P5), unabhaengig vom Request-Kontext. */
const ANONYMOUS: AuthCtx = { user: null, isSuperUser: false };

/** Wer einen Lauf ausgeloest hat — die Quelle der Zaehlung (P4 4.5). */
export interface KennelRunAttribution {
    source: KennelCallSource;
}

/**
 * Teil 8 (Punkt 4): die Besitzer der Freigaben, die ein Lauf nachgeschlagen hat — an seine Waves gebunden (wie
 * KeyRunState), serverseitig gemeldet vom Freigaben-Anbieter (FreigabenLaufKontext.beiFreigabe), nie aus dem Ergebnis eines
 * Dogs gelesen. Waves ohne Eintrag: keine Freigabe.
 */
class LaufFreigabeBesitzer {
    private static readonly je = new WeakMap<object, ReadonlySet<string>>();

    static attach(waves: Waves, besitzer: ReadonlySet<string>): void {
        LaufFreigabeBesitzer.je.set(waves as object, besitzer);
    }

    static of(waves: Waves): ReadonlySet<string> {
        return LaufFreigabeBesitzer.je.get(waves as object) ?? new Set<string>();
    }
}

export class KennelRunHandler {
    private deps: IKennelRunDeps;
    /** Die Cache-Klasse eines Kennels (Ergebnis-Cache P1) — dieselbe Aufloesung wie der Lauf, ohne tsCode. */
    readonly cacheClasses: KennelCacheClassifier;

    constructor(deps: IKennelRunDeps) {
        this.deps = deps;
        this.cacheClasses = KennelCacheClassifier.over(deps.nodesStore, deps.baseDogsMap);
    }

    /**
     * Die Shell (Plugin `shell`): liefert der Lauf von `/k/<id>` HTML und hat der Kopf des Kennels Browser-Faehigkeiten angemeldet
     * (`shellFaehigkeiten`), wird die Antwort zur Shell-Seite, die das HTML als srcdoc traegt. Ohne: alles wie bisher.
     */
    useShellSeiten(seiten: ShellSeiten | undefined): void {
        this.shellSeiten = seiten;
    }

    private shellSeiten: ShellSeiten | undefined;

    /**
     * Wird diese Antwort zur Shell vorgemerkt? Nur GET ohne `?version=` an der Kopfversion unter ihrer Lineage-ID, nur wenn der Kennel
     * Faehigkeiten angemeldet hat (`shellFaehigkeiten`, auch nur `bewertbar` oder `anmeldung`), nie ein vertrauter Kennel (er laeuft
     * ohne Sandbox auf dem echten Origin; im srcdoc verloere er Speicher und Same-Origin). Ohne jede Browser-Kennung: dieselbe Anfrage
     * bekommt dieselbe Antwort, gleich wer sie stellt. Die teure Frage nach dem Kopf kommt zuletzt.
     */
    private async shellVormerken(config: IKennelConfig, req: Request, kennelId: string, istKopf: () => Promise<boolean>): Promise<boolean> {
        if (this.shellSeiten === undefined || req.method !== 'GET' || req.query.version !== undefined) return false;
        if (ShellFaehigkeiten.vonKennel(config).length === 0 || TrustedKennels.isTrusted(config)) return false;
        if (((config as { lineageId?: string }).lineageId || config.id) !== kennelId) return false;
        return istKopf();
    }

    /**
     * Die Shell statt des HTML: hat handlePublicGet den Kennel zum Einwickeln vorgemerkt, wird das HTML (das der Lauf geliefert hat)
     * von der Shell als srcdoc getragen. true = die Antwort ist geschrieben; false = der Aufrufer liefert das HTML wie sonst.
     */
    private async shellStattHtml(req: Request, res: Response, html: string): Promise<boolean> {
        const w = res.locals?.shellEinwickeln as { kennelId: string } | undefined;
        if (!w || !this.shellSeiten) return false;
        res.locals.shellEinwickeln = undefined; // hoechstens einmal je Antwort
        let geliefert = false;
        try {
            geliefert = await this.shellSeiten.wickle(w.kennelId, req, res, html);
        } catch (err) {
            console.warn('[KennelRunHandler] Shell nicht geliefert:', (err as Error)?.name ?? 'Fehler');
        }
        // Rohes HTML statt der vorgemerkten Shell: nur mit Rueckfrage, damit es nicht im Browser haengt, wenn die Shell wiederkommt.
        if (!geliefert) res.locals.shellAusgefallen = true;
        return geliefert;
    }

    /**
     * B7 (Nira 5): die Regel der Verbindungen (DogRunPolicy.verbindungsLueckeGrund) fuer diesen Kennel mit `nutzerId` als
     * Ausfuehrendem, ausserhalb eines Laufs — fuer Gemini mit eigenem Key im eigenen Kennel (ShellKennelAuskunft `eigeneHand`).
     * Die Shell wickelt auch Antworten aus dem Ergebnis-Cache ein, die ohne Lauf und ohne dessen Policy entstehen; darum eine eigene
     * Policy, gefuellt mit denselben Dog-Zeilen wie der Lauf (createSerializedDogFactory ueber die dogIds ohne `base:`; Base-Dogs
     * sind Paket-Code und schliessen nichts aus). Das Instanziieren legt nur Objekte an (Code wird erst im Lauf uebersetzt) und
     * startet nichts. null = eigene, bestaetigte Hand ohne fremde Dogs; sonst der Grund.
     */
    async eigeneHandLuecke(config: IKennelConfig, nutzerId: string): Promise<'fremder_kennel' | 'fremde_dogs' | 'nicht_bestaetigt' | null> {
        const policy = new DogRunPolicy(config, { userId: nutzerId, isSuperUser: false });
        const ids = (config.dogIds ?? []).filter((id): id is string => typeof id === 'string' && !id.startsWith('base:'));
        if (ids.length > 0) await this.createSerializedDogFactory(policy)(ids);
        return policy.verbindungsLueckeGrund();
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

    /** Freigabe-Tabelle und Ablage fuer Base-Dogs (Teil 7) — vom Plugin des Datei-Pakets, Tests hier. */
    useLaufErweiterungen(erweiterungen: KennelLaufErweiterungen | undefined): void {
        this.deps.laufErweiterungen = erweiterungen;
    }

    /**
     * Die rohe Query fuer `kontext.rohParameter` (Teil 7): wie mergeQueryParams (Defaults, dann die Anfrage; Schluessel klein,
     * damit ein Dog dieselben Namen liest wie beim QueryRetriever), aber die WERTE unveraendert — IDs wie `?datei=` sind
     * gross/klein-empfindlich. Nur Text: eine Liste (`?a=1&a=2`) gibt ihren ersten Text, Objekte fallen weg.
     */
    static rohQueryVon(
        defaults: Record<string, unknown> | undefined,
        reqQuery: Record<string, unknown> | undefined,
    ): Record<string, string> {
        const out: Record<string, string> = Object.create(null) as Record<string, string>;
        const nimm = (key: string, raw: unknown) => {
            const wert = Array.isArray(raw) ? raw.find((v) => typeof v === 'string') : raw;
            if (typeof wert === 'string') out[key.toLowerCase()] = wert;
            else if (typeof wert === 'number' || typeof wert === 'boolean') out[key.toLowerCase()] = String(wert);
        };
        for (const [k, v] of Object.entries(defaults ?? {})) nimm(k, v);
        for (const [k, v] of Object.entries(reqQuery ?? {})) nimm(k, v);
        return out;
    }

    /** rohQueryVon mit den Defaults des Kennels — fuer Aufrufer ohne Klassen-Import (MCP-Werkzeuge). */
    rohQueryFuer(config: IKennelConfig, reqQuery: Record<string, unknown> | undefined): Record<string, string> {
        return KennelRunHandler.rohQueryVon(config.defaultQuery, reqQuery);
    }

    /**
     * Die Datei-Ausgabe, die der Lead-Base-Dog an seiner Klasse deklariert (`static ausgabe`, core 0.3.7) — ohne Lauf. Nur
     * Base-Dogs (`base:<Klasse>`): Sandbox-Leads erkennt man erst am Ergebnis.
     */
    ausgabeDesLeads(config: IKennelConfig): DateiAusgabeDeklaration | null {
        const lead = config.dogIds?.[0];
        if (typeof lead !== 'string' || !lead.startsWith('base:')) return null;
        const klasse = this.deps.baseDogsMap.get(lead.slice('base:'.length));
        return klasse ? ausgabeVon(klasse) : null;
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
     * Projekt-Dog: der Weg eines HTTP-Laufs aus dem Request-Kontext. Bearer (OAuth-Token und Personal-Token, beide ueber
     * tryResolveBearerUser) → `bearer`; jeder andere Nutzer (Cookie-Sitzung, lokaler Modus) → `sitzung` (schreibt nie unter
     * P1); ohne Nutzer (auch der Super-User der Entwicklung) → `anonym`.
     */
    static wegVon(ctx: AuthCtx | undefined): ProjektWeg {
        if (!ctx?.user) return 'anonym';
        return ctx.via === 'bearer' ? 'bearer' : 'sitzung';
    }

    /**
     * Projekt-Dog: hat der Aufrufer einen Body geschickt, der nicht leer ist? Express 5 (body-parser 2) laesst `req.body`
     * ohne lesbaren Body undefined; ein leerer JSON- oder Formular-Body wird `{}`. Beides zaehlt nicht — dann laeuft (bzw.
     * liegt) kein Body des Aufrufers vor, nur Ansichten.
     */
    static anfrageBodyVon(body: unknown): boolean {
        if (body === undefined || body === null) return false;
        if (typeof body === 'string') return body.length > 0;
        if (Array.isArray(body)) return body.length > 0;
        if (typeof body === 'object') return Object.keys(body).length > 0;
        return true;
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

    /**
     * Ein Kennel, wahlweise in einer bestimmten Version (`?version=`). B6: die Version gilt nur, wenn sie zur Lineage der
     * Pfad-ID gehoert — sonst null (404). Ohne die Pruefung lieferte `/k/<a>?version=<Version von b>` den Kennel b unter
     * der Adresse von a aus (fremder Inhalt unter fremder Adresse, auch fuer openapi.json, docs und Bundles). Ein
     * `?version=` ohne Text (Liste, Objekt) ist keine Version: null.
     */
    public async loadKennelConfig(id: string, versionOverride?: unknown): Promise<IKennelConfig | null> {
        const ohneVersion = versionOverride === undefined || versionOverride === null || versionOverride === '';
        if (!ohneVersion && typeof versionOverride !== 'string') return null;
        const version = ohneVersion ? null : (versionOverride as string);
        const config = await this.kennelNach(version ?? id);
        if (!config || version === null) return config;
        const lineage = KennelRunHandler.lineageVon(config);
        if (lineage === id) return config;
        // Die Pfad-ID kann selbst eine Versions-ID sein: dann zaehlt ihre Lineage.
        const pfad = await this.kennelNach(id);
        return pfad && KennelRunHandler.lineageVon(pfad) === lineage ? config : null;
    }

    private async kennelNach(id: string): Promise<IKennelConfig | null> {
        const result = await this.deps.kennelsController.getById(id);
        return result.ok && result.data ? result.data : null;
    }

    /** Die Lineage eines Kennels (dieselbe Regel wie isHeadVersion): lineageId, sonst die eigene ID. */
    static lineageVon(config: IKennelConfig): string {
        const lineage = (config as { lineageId?: unknown }).lineageId;
        return typeof lineage === 'string' && lineage ? lineage : config.id;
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
            const waves = await this.runKennel(config, merged, config.defaultBody, undefined, undefined, attribution, {
                rohQuery: KennelRunHandler.rohQueryVon(config.defaultQuery, query),
                // Projekt-Dog: anonym mit defaultBody — nur Ansichten.
                weg: 'anonym',
                anfrageBody: false,
            });
            if (ticket) await ticket.settle(waves, leadRef);
            const outcome = LeadOutcome.of(waves, leadRef);
            if (outcome.status !== 'ok') return null;
            // Eine Datei liefert die Landing nicht aus (runKennel hat sie verworfen): nur ihre Sicht.
            if (outcome.datei) return outcome.datei.toJSON();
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
     * @param lauf Teil 7: rohe Query fuer `kontext.rohParameter` und ob der Aufrufer ein Datei-Ergebnis selbst ausliefert.
     */
    public async runKennel(
        config: IKennelConfig,
        query?: Record<string, string>,
        body?: any,
        capabilityCtx?: VmGlobalCapabilityContext,
        vmTimeoutMs?: number,
        attribution?: KennelRunAttribution,
        lauf?: KennelLaufOptionen,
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
        // Teil 7: Freigabe- und Ablage-Anbieter gelten nur in ihrem Lauf; Datei-Ergebnisse, die keiner ausliefert, gehen weg.
        const laufEnde = new AbortController();
        let season: Awaited<ReturnType<KennelRun['run']>> | null = null;
        // Die Dogs des Laufs, sobald gefuellt — auch wenn der Lauf danach scheitert, gibt das finally ihre Dateien frei (N7).
        let laufDogs: readonly unknown[] = [];
        let behalten: DateiErgebnis | null = null;
        // Teil 8 (Punkt 4): die Besitzer der Freigaben, die dieser Lauf nachgeschlagen hat — /k/ zaehlt den Abruf gegen sie.
        const freigabeBesitzer = new Set<string>();
        try {
            const policy = new DogRunPolicy(config, capabilityCtx);
            // Teil 5: der Schalter des Besitzers (Kennel-Ordner fuer die Haende) gilt nur an der Kopfversion; die Abfrage
            // nur, wenn diese Zeile ihn traegt. Scheitert sie: zu.
            const ordnerKopf = policy.kennelOrdnerOffen
                ? await this.deps.kennelsController.isHeadVersion(config).catch(() => false)
                : false;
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
                KennelRunHandler.kennelCache(this.deps.cacheHandler, lineageId, KennelRunHandler.kennelBesitzer(config)),
                mimicAdopter,
            );
            kennelRun.setCapabilityContext(runCtx);
            // Anmeldung als Baustein: Base-Dogs mit `static anmeldung` bekommen die Verbindung des Ausfuehrenden — nur in
            // Kennels, die er selbst in der Hand hat, ohne fremde Dogs (DogRunPolicy.verbindungenErlaubt). Wer eine bekommt,
            // macht den Lauf persoenlich: der Ergebnis-Cache legt ihn nie geteilt ab (KeyRunState.personalUses).
            // core 0.3.8: ohne Verbindung nennt `luecke` den Grund (Regel des Laufs vor dem Zustand der Verbindung), und die
            // Haende des Kennels lesen den Kennel-Ordner des Besitzers (Teil 5, DogRunPolicy.kennelOrdnerErlaubt).
            const verbindungen = this.deps.verbindungen;
            laufAnbieter = verbindungen
                ? verbindungen.anbieterFuer(
                      KennelRunHandler.ausfuehrenderNutzer(capabilityCtx),
                      () => policy.verbindungenErlaubt(),
                      keyRun,
                      this.verbindungsRegeln(config, lineageId, policy, ordnerKopf),
                  )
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
            const ausfuehrender = KennelRunHandler.ausfuehrenderNutzer(capabilityCtx);
            kennelRun.setBaseDogLaufOptionen({
                verbindungen: laufAnbieter,
                schluessel: laufSchluessel,
                // Teil 7: rohe Query-Werte, Freigabe-Tabelle und Ablage (Andockstelle laufErweiterungen).
                rohQuery: lauf?.rohQuery ?? null,
                freigaben:
                    this.deps.laufErweiterungen?.freigaben?.({
                        nutzerId: ausfuehrender,
                        laufEnde: laufEnde.signal,
                        beiFreigabe: (besitzerId) => freigabeBesitzer.add(besitzerId),
                    }) ?? null,
                ablage: this.ablageFuerLauf(config, lineageId, ausfuehrender, policy, laufEnde.signal),
                // Projekt-Dog (core 0.3.10): Andockstelle `projekt` mit Weg und Herkunft des Bodys aus den Lauf-Optionen.
                projekt: this.projektFuerLauf(config, lineageId, capabilityCtx, policy, lauf, laufEnde.signal),
                beiPersoenlich: (grund) => keyRun.notePersonalUse(grund),
                // core 0.3.9: dieselbe Regel wie fuer Verbindungen, ohne Art — fuer Plugin-Dogs, die im Namen des
                // Ausfuehrenden handeln (Telegram senden/lesen). Erst nach dem Fuellen gefragt.
                eigenerLauf: () => KennelRunHandler.regelLuecke(policy, lineageId),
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
            // Wie kennelRun.run(), aber in zwei Schritten: die gefuellten Dogs (auch Auto-Mimics, fillKennel ergaenzt die
            // Liste selbst) bleiben greifbar, wenn runSeason wirft — ein Base-Dog kann dann schon eine Datei halten.
            const gefuellt = await kennelRun.fillKennel();
            laufDogs = gefuellt;
            season = await kennelRun.runSeason(gefuellt);
            trace.noteChangedMimics(await this.persistNewMimics(config, season.exhausted, policy));
            // Pass config so onLeadDependencyPath is annotated — the lead-trail must be visible.
            // P4c: jeder im Lauf benutzte Schluessel-Wert faellt hier aus result, error und vmContext;
            // die Waves tragen ihren Lauf mit, damit Antwort und Snapshot noch einmal scrubben koennen.
            const waves = convertSeasonToWaves(season, config, keyRun);
            waveCount = (waves as any).wave?.length;
            KeyRunState.attach(waves, keyRun);
            KennelRunTrace.attach(waves, trace);
            LaufFreigabeBesitzer.attach(waves, freigabeBesitzer);
            // Der Ausgang des Leads, einmal aus der Season entschieden und an die Waves gehaengt:
            // ok | empty (lief, lieferte nichts) | failed (Fehler, auch leerer Text) | not_run (lief nie).
            // Jeder Weg nach aussen liest ihn ueber LeadOutcome.of(waves) — kein 200 mit leerem Rumpf mehr.
            const outcome = LeadOutcome.fromRun(waves, season, config.dogIds?.[0]);
            LeadOutcome.attach(waves, outcome);
            leadFailed = outcome.failed;
            if (lauf?.dateiAusliefern === true) behalten = outcome.datei;
            return waves;
        } catch (err) {
            leadFailed = true; // "Nothing to harvest" oder Infrastruktur
            throw keyRun.scrubError(err); // P4c: kein Wert in Text oder Stack
        } finally {
            // Verbindungen gelten nur in ihrem Lauf: eine irgendwo festgehaltene wirft ab hier.
            laufAnbieter?.schliesse();
            laufSchluessel?.schliesse();
            laufEnde.abort();
            KennelRunHandler.verwirfDateien([...laufDogs, ...(season?.exhausted ?? [])], behalten);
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
     * Jedes Datei-Ergebnis eines Laufs, das keiner ausliefert, wird verworfen (Teil 7): ein Strom abgebrochen, eine Quelle
     * freigegeben. Bleibt nur `behalten` (das Lead-Ergebnis, das GET/HEAD /k/ gleich ausliefert). Die Instanzen bleiben in
     * den Waves — im JSON steht ohnehin nur ihre Sicht.
     */
    private static verwirfDateien(dogs: readonly unknown[], behalten: DateiErgebnis | null): void {
        for (const dog of new Set(dogs)) {
            let collected: unknown;
            try {
                collected = (dog as { collected?: unknown } | null)?.collected;
            } catch {
                continue;
            }
            if (collected instanceof DateiErgebnis && collected !== behalten) collected.verwerfe();
        }
    }

    /**
     * Die Ablage eines Laufs (Teil 7.9) ueber die Andockstelle — erst gefragt, wenn ein Dog `kontext.ablage()` ruft: dann
     * sind alle Dogs geladen und die Regel „alle Nicht-Base-Dogs vom Ausfuehrenden“ (DogRunPolicy.verbindungenErlaubt) ist
     * endgueltig. Die Kopf-Pruefung kostet eine Abfrage und laeuft deshalb auch erst dann, einmal je Lauf.
     *
     * core 0.3.8: der Wrapper besteht immer (der Core fragt `luecke` nur bei einem Anbieter). Stellt die Andockstelle fuer
     * diesen Lauf keinen, nennt er den Grund aus der Regel des Laufs (ablageRegelLuecke); sonst fragt er den Anbieter.
     */
    private ablageFuerLauf(
        config: IKennelConfig,
        lineageId: string,
        nutzerId: string | null,
        policy: DogRunPolicy,
        laufEnde: AbortSignal,
    ): IAblageAnbieter | null {
        const erweiterungen = this.deps.laufErweiterungen;
        if (!erweiterungen?.ablage) return null;
        const besitzerId = KennelRunHandler.kennelBesitzer(config);
        // Das Feld kommt mit dem Kennel-Schema der Schreib-Stufen; bis dahin fehlt es und keiner ist bestaetigt.
        const bestaetigt = (config as { besucherSchreibenVon?: unknown }).besucherSchreibenVon;
        let entschieden: Promise<{ ctx: AblageLaufKontext; anbieter: IAblageAnbieter | null }> | null = null;
        const holen = () => {
            entschieden ??= (async () => {
                const ctx: AblageLaufKontext = {
                    kennelId: lineageId,
                    nutzerId,
                    besitzerId,
                    besucherSchreibenBestaetigt: !!besitzerId && bestaetigt === besitzerId,
                    eigeneDogs: policy.verbindungenErlaubt(),
                    eigeneDogsLuecke: KennelRunHandler.regelLuecke(policy, lineageId),
                    besitzerDogs: policy.besitzerDogs(),
                    kopfVersion: await this.deps.kennelsController.isHeadVersion(config),
                    laufEnde,
                };
                return { ctx, anbieter: erweiterungen.ablage?.(ctx) ?? null };
            })();
            return entschieden;
        };
        return {
            ablage: async (anfrage) => {
                if (laufEnde.aborted) return null;
                const { anbieter } = await holen();
                return anbieter ? anbieter.ablage(anfrage) : null;
            },
            luecke: async (anfrage) => {
                if (laufEnde.aborted) return null;
                const { ctx, anbieter } = await holen();
                if (!anbieter) return ablageRegelLuecke(ctx);
                return anbieter.luecke ? anbieter.luecke(anfrage) : null;
            },
        };
    }

    /**
     * Das Projekt eines Laufs (Projekt-Dog, core 0.3.10) ueber die Andockstelle — nach dem Muster ablageFuerLauf: der Kontext
     * entsteht erst beim ersten `projekt()`/`luecke()` eines Dogs (dann sind alle Dogs geladen und die Regel des Laufs ist
     * endgueltig), einmal je Lauf, samt Kopf-Pruefung. Nach dem Laufende antwortet er nicht mehr (null). Weg, Herkunft des
     * Bodys, Melder-Projekt und Shell-Kennel kommen nur aus den Lauf-Optionen des Eingangs; fehlen sie, gibt es nur Ansichten.
     * Welche Dog-Klasse ein Projekt bekommt, prueft die Erweiterung an der Anfrage (`klasse`).
     */
    private projektFuerLauf(
        config: IKennelConfig,
        lineageId: string,
        capabilityCtx: VmGlobalCapabilityContext | undefined,
        policy: DogRunPolicy,
        lauf: KennelLaufOptionen | undefined,
        laufEnde: AbortSignal,
    ): IProjektLaufAnbieter | null {
        const erweiterungen = this.deps.laufErweiterungen;
        if (!erweiterungen?.projekt) return null;
        const superUser = !!capabilityCtx?.isSuperUser;
        // Die echte ID auch beim Super-User: der Dienst rechnet ohne Sonderrolle.
        const nutzerId = KennelRunHandler.ausfuehrenderNutzer(capabilityCtx ? { ...capabilityCtx, isSuperUser: false } : undefined);
        let entschieden: Promise<IProjektLaufAnbieter | null> | null = null;
        const holen = () => {
            entschieden ??= (async () => {
                const ctx: ProjektLaufKontext = {
                    kennelId: lineageId,
                    versionId: config.id,
                    nutzerId,
                    superUser,
                    weg: lauf?.weg ?? null,
                    anfrageBody: lauf?.anfrageBody === true,
                    projektVorgabe: lauf?.projekt ?? null,
                    shellKennel: lauf?.shellKennel ?? null,
                    eigeneDogs: policy.verbindungenErlaubt(),
                    eigeneDogsLuecke: policy.verbindungsLueckeGrund(),
                    besitzerDogs: policy.besitzerDogs(),
                    // Ein Schreib-Tor: scheitert die Abfrage, ist es nicht die Kopfversion.
                    kopfVersion: await this.deps.kennelsController.isHeadVersion(config).catch(() => false),
                    laufEnde,
                };
                return erweiterungen.projekt?.(ctx) ?? null;
            })();
            return entschieden;
        };
        return {
            projekt: async (anfrage) => {
                if (laufEnde.aborted) return null;
                const anbieter = await holen();
                return anbieter && !laufEnde.aborted ? anbieter.projekt(anfrage) : null;
            },
            luecke: async (anfrage) => {
                if (laufEnde.aborted) return null;
                const anbieter = await holen();
                return anbieter?.luecke && !laufEnde.aborted ? anbieter.luecke(anfrage) : null;
            },
        };
    }

    /**
     * Was der Lauf-Anbieter der Verbindungen ueber die Freigabe hinaus weiss (core 0.3.8): der Grund der Regel und — bei
     * einem Kennel mit Besitzer — der Zugang zum Kennel-Ordner. Beides fragt er erst, wenn ein Dog es will (nach dem
     * Fuellen, alle Dogs gezaehlt). `ordnerKopf`: laeuft die Kopfversion — nur dort gilt der Schalter des Besitzers.
     */
    private verbindungsRegeln(config: IKennelConfig, lineageId: string, policy: DogRunPolicy, ordnerKopf: boolean): LaufVerbindungsRegeln {
        const besitzerId = KennelRunHandler.kennelBesitzer(config);
        return {
            luecke: () => KennelRunHandler.regelLuecke(policy, lineageId),
            kennelOrdner: besitzerId
                ? {
                      erlaubt: () => policy.kennelOrdnerErlaubt(ordnerKopf),
                      kennelId: lineageId,
                      besitzerId,
                      grenzen: this.deps.grenzen ?? null,
                  }
                : null,
        };
    }

    /**
     * Der Grund der Regel des Laufs (DogRunPolicy.verbindungsLueckeGrund) als Luecke; bei `nicht_bestaetigt` mit dem Weg zu
     * den Kennel-Einstellungen, wo der Besitzer Kennel und eigene Dogs bestaetigt. null = die Regel erlaubt.
     */
    static regelLuecke(policy: DogRunPolicy, lineageId: string): VerbindungsLuecke | null {
        const grund = policy.verbindungsLueckeGrund();
        if (!grund) return null;
        return grund === 'nicht_bestaetigt' ? { grund, bestaetigenPfad: `/kennels/${encodeURIComponent(lineageId)}/edit` } : { grund };
    }

    /**
     * Der Cache der Dogs eines Laufs, mit den Namensraeumen persoenlicher Base-Dogs je Kennel und Besitzer (Teil 5). Der
     * Core legt sie unter `nutzer:<id>:`, `ordner:<id>:` (nur Kennel-Ordner, core 0.3.8) bzw. `anonym:` ab — in jedem
     * Kennel gleich. Ein Drive-Dog mit der
     * Kennel-Ordner-Verbindung legt aber Daten EINES Kennel-Ordners (im Drive des Besitzers) unter festen Schluesseln ab;
     * ein Treffer in einem anderen Kennel (oder nach einer Uebertragung) gaebe sie dessen Dogs. Darum bekommt jeder
     * Schluessel in diesen Namensraeumen Kennel und Besitzer vorne dran. Alle anderen Schluessel (geteilter Cache) bleiben.
     */
    static kennelCache(inner: ICacheHandler | undefined, kennelId: string, besitzerId: string | null): ICacheHandler | undefined {
        if (!inner) return undefined;
        const praefix = `kennel:${encodeURIComponent(kennelId)}:${encodeURIComponent(besitzerId ?? '-')}:`;
        const k = (key: string): string =>
            key.startsWith('nutzer:') || key.startsWith('ordner:') || key.startsWith('anonym:') ? praefix + key : key;
        return {
            get: <T>(key: string) => inner.get<T>(k(key)),
            set: <T>(key: string, value: T, ttlMs: number) => inner.set<T>(k(key), value, ttlMs),
            has: (key: string) => inner.has(k(key)),
            getOrFetch: <T>(key: string, ttlMs: number, factory: () => Promise<T>) => inner.getOrFetch<T>(k(key), ttlMs, factory),
            invalidate: (key: string) => inner.invalidate(k(key)),
            invalidateByPrefix: (prefix: string) => inner.invalidateByPrefix(k(prefix)),
            prune: () => inner.prune(),
            getTileFeatureCache: () => inner.getTileFeatureCache(),
        };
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
            // Gleichstand: die groessere Versions-id — wie jede Kopfwahl (store/VersionsZeit.ts).
            pool.sort((a, b) => b.createdAt - a.createdAt || (a.versionId < b.versionId ? 1 : a.versionId > b.versionId ? -1 : 0));
            // Die Konfig nur fuer den Sieger; verschwand seine Zeile seit der Kopfwahl, ist der naechste dran.
            for (const winner of pool) {
                const cfg = await winner.loadCfg();
                if (!cfg) continue;
                const mimicCfg: IMimicDogConfig = {
                    ...cfg,
                    id: cfg.id ?? winner.versionId,
                    lineageId: winner.lineageId,
                };
                // Der Sieger ist die Kopfzeile seiner Lineage: ihre Bestaetigung ist die der laufenden Zeile.
                return policy.instantiate(
                    mimicCfg,
                    winner.versionId,
                    winner.acl,
                    winner.lineageId,
                    winner.acl.besitzBestaetigtVon,
                ) as MimicDog<unknown>;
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

    /**
     * Der alte Weg: alle Kopf-Konfigs auf einmal. Nur noch Rueckfall. Dog-Kopfregel wie findMimicHeads: der Kopf wird
     * ueber beide Dog-Typen gewaehlt, Kandidat ist nur eine Lineage, deren Kopf ein MimicDog ist (mit dessen Rechten).
     */
    private async readMimicCandidatesFull(): Promise<MimicCandidate[]> {
        const rows = await this.deps.nodesStore.findLatestVersionsByType(DogKopfRegel.DOG_TYPEN);
        const candidates: MimicCandidate[] = [];
        for (const row of rows as any[]) {
            if (row.type !== MimicDog.name) continue;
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
        // Punkt 7: fehlt der Lead-Base-Dog in der Config (Paket nicht installiert), gibt es nichts zu laufen — 404 ohne Lauf.
        const fehlt = this.fehlenderLeadBaseDog(plan.config);
        if (fehlt) {
            KennelRunHandler.sendeDogNichtDa(res, fehlt, plan.access);
            return;
        }
        const lookup = await this.lookupResult({
            config: plan.config,
            ctx: req.ctx,
            query: plan.query,
            body: plan.body,
            bypass: KennelRunHandler.wantsFresh(req),
        });
        // /k/ (GET und POST): Cache-Control der Ausgabe nach der einen Regel (KennelHttpCache, in sendResult je Art und Lauf).
        if (plan.source === 'public')
            (res.locals ??= {}).kennelHttpCache = {
                basis: lookup.http ?? null,
                ageSec: lookup.state === 'hit' ? lookup.ageSec : 0,
                editor: KennelRunHandler.darfBearbeiten(plan.config, req.ctx),
            };
        if (lookup.state === 'hit') {
            const gates = this.deps.runGates;
            if (gates && !HeavyRequestLimiter.admitCacheHit(req, res, gates.cacheHits)) return;
            this.recordCacheHit(plan.config, plan.source);
            res.setHeader('X-SlopDogs-Cache', 'hit');
            // Age nur mit bekanntem Alter; geht die Antwort mit max-age hinaus, faellt es wieder weg (setzeHttpCache, Nira C2).
            if (Number.isFinite(lookup.ageSec)) {
                res.setHeader('Age', String(lookup.ageSec));
                res.setHeader(KennelHttpCache.AGE_HEADER, String(lookup.ageSec));
            }
            const art = await this.sendCached(req, res, lookup.entry);
            this.ausgabeBeobachten(plan.config, KennelAusgabe.httpAufruf(req), art);
            return;
        }
        const ticket = lookup.state === 'off' ? null : lookup.ticket;
        // B2 (Xata): der Platz gilt bis zum Ende des Laufs — auch wenn der Aufrufer auflegt (Lease gibt idempotent frei).
        let platz: (() => void) | null = null;
        try {
            // B2: ein Datei-Lauf (/k/, Datei-Lead plus hoechstens Query/Body) geht in den Datei-Topf mit eigener Sperre je Quelle.
            platz = await this.admitRun(req, res, plan.pot, plan.source === 'public' && this.istDateiLauf(plan.config));
            if (!platz) return;
            if (ticket) res.setHeader('X-SlopDogs-Cache', lookup.state);
            // Teil 7: nur /k/ liefert Dateien aus; /execute zeigt (wie MCP) nur ihre Sicht.
            const ausliefern = plan.source === 'public';
            let waves: Waves;
            try {
                waves = await this.runKennel(
                    plan.config,
                    plan.query,
                    plan.body,
                    this.toCapabilityCtx(req.ctx),
                    undefined,
                    { source: plan.source },
                    {
                        rohQuery: plan.rohQuery,
                        dateiAusliefern: ausliefern,
                        // Projekt-Dog: Weg aus dem Request-Kontext, Herkunft des Bodys vom Eingang.
                        weg: KennelRunHandler.wegVon(req.ctx),
                        anfrageBody: plan.anfrageBody,
                    },
                );
            } catch (err) {
                // Punkt 7: kein Dog bereit, und der Kennel nennt Base-Dogs, die diese Config nicht hat — die fehlen, nicht der
                // Server: 404 dog_unavailable statt 500.
                const fehlende = this.fehlendeBaseDogs(plan.config);
                if (fehlende.length > 0 && KennelRunHandler.nichtsZuErnten(err)) {
                    KennelRunHandler.sendeDogNichtDa(res, fehlende[0], plan.access);
                    return;
                }
                throw err;
            }
            const datei = ausliefern ? LeadOutcome.of(waves, leadRef).datei : null;
            if (datei) {
                // Erst das Tor (es legt keine Datei ab) — Wartende auf denselben Schluessel laufen dann selbst, statt auf das
                // Ende eines Downloads zu warten.
                if (ticket) await ticket.settle(waves, leadRef);
                // Der Lauf ist fertig: Platz und Gleichzeitigkeit der Quelle zurueck, BEVOR die Quelle laedt (`quelle.lade` erst in
                // der Auslieferung, z. B. der erste Abruf bei Google) und die Datei stroemt — eine haengende Quelle oder ein
                // langsamer Download hielte sonst einen Lauf-Platz. Das Lauf-Kontingent zaehlt weiter je Aufruf (beim Zulassen
                // abgebucht).
                platz();
                await this.sendDatei(req, res, waves, datei, plan);
                return;
            }
            await this.sendLeadOutcome(req, res, waves, leadRef!, plan.access);
            // Ueber /execute laeuft ein Datei-Lead als JSON-Sicht — desAusgangs haelt fuer eine Datei nichts fest.
            this.ausgabeBeobachten(plan.config, KennelAusgabe.httpAufruf(req), KennelAusgabe.desAusgangs(LeadOutcome.of(waves, leadRef)));
            if (ticket) await ticket.settle(waves, leadRef);
        } finally {
            platz?.();
            ticket?.abandon();
        }
    }

    /**
     * Ein Datei-Ergebnis als Antwort (Teil 7, DateiAuslieferung). Hat der Lauf Schluessel benutzt, wird die Datei auf deren
     * Werte geprueft (Treffer: 502 bzw. Abbruch). Cache-Control: siehe dateiOeffentlich.
     *
     * Teil 8 (Punkt 4): kommt die Datei aus einer Freigabe (`/k/datei?datei=<publicId>`), gelten die Grenzen ihres
     * Besitzers — seine groesste Datei (`maxBytes`) und seine Besucher-Abrufe am Tag (`abruf`; er selbst zaehlt nie). Der
     * Besitzer kommt aus dem Lauf (die Freigaben, die der Server herausgab), nie aus dem Ergebnis des Dogs. Bei `?link=`
     * meldet der Drive-Dog die Drive-ID, und der Server sucht sie in seiner Freigabe-Tabelle (Nira) — steht sie dort, zaehlt
     * der Abruf gegen deren Besitzer. Ohne Freigabe (ein anderer Datei-Lead, eine fremde Drive-Datei) zaehlt nichts. Mehrere verschiedene Besitzer in einem Lauf: nicht eindeutig
     * zuzuordnen — keine Auslieferung (409 `besitzer_unklar`).
     */
    private async sendDatei(req: Request, res: Response, waves: Waves, datei: DateiErgebnis, plan: LeadRunPlan): Promise<void> {
        const run = KeyRunState.forResult(waves);
        const oeffentlich = KennelRunHandler.dateiOeffentlich(req.ctx, run.personalUses.length > 0, plan.config);
        const besitzer = LaufFreigabeBesitzer.of(waves);
        if (besitzer.size > 1) {
            datei.verwerfe();
            DateiAuslieferung.sendeFehler(res, 409, 'besitzer_unklar');
            return;
        }
        let grenzen: { abruf: AbrufAnmelden; maxBytes: number } | null;
        try {
            grenzen = await this.besitzerGrenzen(
                [...besitzer][0] ?? null,
                KennelRunHandler.ausfuehrenderNutzer(this.toCapabilityCtx(req.ctx)),
            );
        } catch {
            datei.verwerfe();
            DateiAuslieferung.sendeFehler(res, 503, 'grenzen_nicht_lesbar');
            return;
        }
        await DateiAuslieferung.liefere({
            req,
            res,
            quelle: RunSource.ofRequest(req),
            head: plan.head === true,
            datei,
            oeffentlich,
            geheim: run.hasSecrets ? (text: string) => run.scrubText(text) !== text : null,
            // Teil 8 (OOM): Byte-Suche nach den Formen der Werte statt Text-Kopien der ganzen Datei.
            ...(run.hasSecrets ? { geheimnisse: () => DateiAuslieferung.geheimnisBytes(run.varianten()) } : {}),
            ...(grenzen ?? {}),
        });
    }

    /**
     * Die Grenzen des Besitzers einer ausgelieferten Freigabe: seine groesste Datei und die Anmeldung jedes Abrufs gegen
     * seine Besucher-Grenzen (DateiGrenzen.reserviere; null = Tageslimit erreicht). Ohne Besitzer oder ohne Grenzen: null.
     */
    private async besitzerGrenzen(
        besitzerId: string | null,
        leserId: string | null,
    ): Promise<{ abruf: AbrufAnmelden; maxBytes: number } | null> {
        const grenzen = this.deps.grenzen;
        if (!besitzerId || !grenzen) return null;
        const maxBytes = await grenzen.maxDateiBytes(besitzerId);
        const abruf: AbrufAnmelden = (erwarteteBytes, beginntBeiNull) =>
            grenzen.reserviere(besitzerId, leserId, erwarteteBytes, beginntBeiNull).then((r) => (r.ok ? r.zaehler : null));
        return { abruf, maxBytes };
    }

    /**
     * B3: darf ein geteilter Cache eine Datei halten (`public, max-age=60`)? Nur bei einem anonymen Lauf (kein angemeldeter
     * Ausfuehrender, kein Super-User) mit unpersoenlichem Ergebnis an einem Kennel, den auch Anonyme ausfuehren — sonst
     * `private, no-store`. Ein angemeldeter Lauf kann vom Nutzer abhaengen (Verbindung, Freigabe des Besitzers, eigene
     * Dogs). Anonyme Laeufe mit jsonStore teilen sich zwar einen Namensraum (`anon:`, nicht je Besucher), aber jede Nutzung
     * macht den Lauf persoenlich (KeyRunState.personalUses) — der Inhalt aendert sich mit dem Zustand: ebenfalls private.
     */
    static dateiOeffentlich(ctx: AuthCtx | undefined, persoenlich: boolean, config: IKennelConfig): boolean {
        const anonym = !ctx?.user && ctx?.isSuperUser !== true;
        return anonym && !persoenlich && accessOf(config as AclEntity, ANONYMOUS) !== 'none';
    }

    /** Ein Treffer als Antwort — derselbe Weg wie ein Lauf (Art, Lobby-Form, Sandbox), ohne KennelRun und Worker. */
    /**
     * Cache-Control einer erfolgreichen Ausgabe unter /k/ (KennelHttpCache) — nur, wenn serveLead sie vorgemerkt hat (also nie
     * fuer /execute, Dateien, Fehler oder HEAD) und nur, wenn der Server selbst ausliefert (nicht die Shell).
     */
    /** Besitzer oder Editor (angemeldet bzw. Dev-Super-User): fuer ihn gilt jede Ausgabe nur mit Rueckfrage (KennelHttpCache). */
    private static darfBearbeiten(config: IKennelConfig, ctx: AuthCtx | undefined): boolean {
        if (!ctx?.user && !ctx?.isSuperUser) return false;
        return canMutate(config as unknown as AclEntity, ctx) || canManageAcl(config as unknown as AclEntity, ctx);
    }

    /** Ein Fehler nach gesetztem Kopf behaelt nie eine Frische (Nira C4): no-store, kein Alter. */
    private static fehlerOhneCache(res: Response): void {
        if (res.headersSent) return;
        res.setHeader('Cache-Control', KennelHttpCache.NO_STORE);
        res.removeHeader('Age');
        res.removeHeader(KennelHttpCache.AGE_HEADER);
    }

    private static setzeHttpCache(req: Request, res: Response, art: KennelAusgabeArt, waves: Waves | null): void {
        const vorgemerkt = res.locals?.kennelHttpCache as
            { basis: KennelHttpCacheBasis | null; ageSec: number; editor: boolean } | undefined;
        if (!vorgemerkt) return;
        const cacheControl = KennelHttpCache.header({
            basis: vorgemerkt.basis,
            standard: KennelAusgabe.standardEingabe(KennelAusgabe.httpAufruf(req), art),
            personal: waves ? KeyRunState.forResult(waves).personalUses.length > 0 : false,
            lobby: art === 'lobby',
            ageSec: vorgemerkt.ageSec,
            unsteady: res.locals?.shellAusgefallen === true || (waves ? KennelResultCache.unsteadyRun(waves) : false),
            editor: vorgemerkt.editor,
            signedIn: !!(req.ctx?.user || req.ctx?.isSuperUser),
        });
        res.setHeader('Cache-Control', cacheControl);
        // Der Browser zoege `Age` von max-age ab: ein alter Treffer kaeme schon abgelaufen an. Das Alter steht weiter in
        // X-SlopDogs-Cache-Age.
        if (KennelHttpCache.hasMaxAge(cacheControl)) res.removeHeader('Age');
        // Ob der Lauf geteilt ist, haengt am Aufrufer (scopeFor: fremde Dogs fuer einen Angemeldeten): ein geteilter Cache
        // haelt die anonyme Ausgabe nur fuer Anfragen ohne Sitzung und ohne Bearer.
        KennelHttpCache.addVary(res);
    }

    private async sendCached(req: Request, res: Response, entry: KennelResultEntry): Promise<KennelAusgabeArt | null> {
        const cached = KennelResultCache.valueOf(entry);
        if (cached.status === 'empty') {
            KennelRunHandler.setzeHttpCache(req, res, 'json', null);
            SecurityHeaders.markKennelOutput(res);
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.status(200).send('null');
            return null;
        }
        return this.sendResult(res, cached.result, req, null);
    }

    /**
     * Haelt die Art der Lead-Ausgabe fest (KennelAusgabeMerker) — fuer REST und MCP dieselbe Regel: nur ein erfolgreicher Lauf
     * (oder Treffer) mit Standard-Eingabe (KennelAusgabe.standardEingabe) an der Lineage-Adresse, also ohne `?version=` und
     * nicht unter einer Versions-GUID. `art` null (leer, Fehler, Datei) haelt nichts fest. Wartet nicht (die Antwort haengt
     * nie an der Datenbank) und wirft nie.
     */
    ausgabeBeobachten(config: IKennelConfig, aufruf: KennelAusgabeAufruf, art: KennelAusgabeArt | null): void {
        try {
            const merker = this.deps.ausgabe;
            if (!merker || art === null || !KennelAusgabe.standardEingabe(aufruf, art)) return;
            const ohneVersion = aufruf.version === undefined || aufruf.version === null || aufruf.version === '';
            const lineage = KennelRunHandler.lineageVon(config);
            if (!ohneVersion || aufruf.adresse !== lineage) return;
            void merker.beobachte(lineage, art).catch(() => undefined);
        } catch (err) {
            console.warn('[KennelAusgabe] Beobachtung uebersprungen:', (err as Error)?.message ?? err);
        }
    }

    /**
     * Zulassung eines Laufs im Handler; ohne Toepfe (Tests) immer frei. Liefert die Rueckgabe des Platzes (idempotent,
     * spaetestens mit dem Ende der Antwort) oder null — dann ist die Abweisung schon geschrieben.
     */
    private async admitRun(req: Request, res: Response, pot: LeadRunPlan['pot'], dateiLauf = false): Promise<(() => void) | null> {
        const gates = this.deps.runGates;
        if (!gates) return () => undefined;
        // B2: ein Datei-Lauf geht in seinen eigenen Topf und seine eigene Sperre je Quelle — nie in `public`/`sources`.
        if (dateiLauf) return HeavyRequestLimiter.admitLease(req, res, gates.dateiRuns, gates.dateiSources);
        return HeavyRequestLimiter.admitLease(req, res, pot === 'public' ? gates.publicRuns : gates.heavy, gates.sources);
    }

    /** Die Infrastruktur-Dogs, die neben einem Datei-Lead stehen duerfen, ohne den Lauf zum normalen zu machen (B2). */
    static readonly DATEI_LAUF_BEGLEITER: ReadonlySet<string> = new Set(['base:QueryRetriever', 'base:BodyRetriever']);

    /**
     * Ein Datei-Lauf fuer die Zulassung (B2): der Lead ist ein Base-Dog mit Datei-Ausgabe (`static ausgabe`) und daneben
     * stehen hoechstens QueryRetriever und BodyRetriever — kein weiterer Dog, auch kein Base-Dog. Nur dann gilt der eigene
     * Topf mit seiner Sperre je Quelle (Medien-Abrufe kommen in Folge, der Lauf ist kurz). Jeder andere Kennel bleibt bei
     * den normalen, auch wenn sein Lead eine Datei liefert: ein weiterer Dog kann beliebig teuer sein.
     */
    istDateiLauf(config: IKennelConfig): boolean {
        if (this.ausgabeDesLeads(config) === null) return false;
        const [, ...rest] = config.dogIds ?? [];
        return rest.every((id) => typeof id === 'string' && KennelRunHandler.DATEI_LAUF_BEGLEITER.has(id));
    }

    /**
     * M2: liegt unter genau der ID eines System-Kennels (z. B. `datei`) ein Kennel MIT Besitzer (Altbestand von vor der
     * Sperre), liefert /k/ ihn nicht aus — sonst bekaeme er jede Datei-Adresse des Plugins samt ihrer Freigabe-ID. 503 bis
     * ein Maintainer klaert (SystemKennels meldet die Stoerung beim Start). Der Besitzer bearbeitet ihn weiter in der UI.
     */
    private gesperrterSystemKennel(config: IKennelConfig): boolean {
        const lineage = (config as { lineageId?: unknown }).lineageId;
        const id = typeof lineage === 'string' && lineage ? lineage : config.id;
        return KennelRunHandler.kennelBesitzer(config) !== null && this.deps.kennelsController.istSystemIdGenau(id);
    }

    private static sendeSystemKennelGesperrt(res: Response): void {
        res.setHeader('Cache-Control', 'no-store');
        res.status(503).json(SYSTEM_KENNEL_GESPERRT);
    }

    /** Die Base-Dogs (`base:<Klasse>`) des Kennels, die diese Config nicht hat (Paket nicht installiert). */
    fehlendeBaseDogs(config: IKennelConfig): string[] {
        return (config.dogIds ?? []).filter(
            (id): id is string => typeof id === 'string' && id.startsWith('base:') && !this.deps.baseDogsMap.has(id.slice('base:'.length)),
        );
    }

    /** Punkt 7: der Lead ist ein Base-Dog, den diese Config nicht hat — dann seine ID, sonst null. */
    fehlenderLeadBaseDog(config: IKennelConfig): string | null {
        const lead = config.dogIds?.[0];
        return typeof lead === 'string' && this.fehlendeBaseDogs({ dogIds: [lead] } as IKennelConfig).length > 0 ? lead : null;
    }

    private static nichtsZuErnten(err: unknown): boolean {
        return String((err as { message?: unknown } | null)?.message ?? err).includes('Nothing to harvest');
    }

    /**
     * Punkt 7: ein Dog des Kennels ist auf diesem Server nicht da (sein Paket fehlt in der Config) — 404 `dog_unavailable`
     * statt 500. Den Dog nennt die Antwort nur Lesern (READ), wie jedes Lauf-Detail (W13).
     */
    private static sendeDogNichtDa(res: Response, dog: string, access: Access): void {
        res.setHeader('Cache-Control', 'no-store');
        res.status(404).json({
            error: 'dog_unavailable',
            message: 'A dog of this kennel is not available on this server.',
            ...(access === 'read' ? { dog } : {}),
        });
    }

    // --- Private internals ---

    /**
     * Laedt die Dogs eines Laufs. P3.5: nur, was der Kennel tragen darf (DogRunPolicy.mayRun —
     * ein fremder privater Dog fehlt, der Lead faellt dann aus), und mit den Rechten des
     * Lineage-Kopfes, nicht der gepinnten Version. Dem Aufrufer fremde Dogs laufen in einem
     * eigenen Kapazitaets-Namensraum (8.15: kein Owner-jsonStore, keine Keys).
     * B1-Nachtrag: die Besitz-Bestaetigung dagegen ist die der geladenen Zeile (`sd`) — ein Pin auf eine alte Version
     * laeuft nicht unter der Bestaetigung seines Kopfes.
     */
    private createSerializedDogFactory(policy: DogRunPolicy, trace?: KennelRunTrace) {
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
                trace?.noteVersion(lineageId, sd.id);
                dogs.push(policy.instantiate(config, sd.id, dogAcl!, lineageId, sd.besitzBestaetigtVon ?? null));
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
                // B1: ein Auto-Mimic eines bestaetigten Kennels gilt als eigene Hand des Besitzers (sonst verloere der
                // Kennel Verbindung und Ablage, bis der Besitzer den frischen Mimic einzeln annimmt).
                besitzBestaetigtVon: mimicAcl.besitzBestaetigtVon,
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
            // B1-Nachtrag: ein adoptierter (schon gespeicherter) Mimic ist Code, den der Besitzer mit seiner Bestaetigung
            // nicht gesehen hat — die geheilte Zeile verliert sie, der Besitzer nimmt den Kennel samt Liste neu an. Nur
            // frisch in diesem Lauf erzeugte Auto-Mimics (aus dem Pact, bestaetigt wie ihr Kennel) lassen sie stehen.
            const bestaetigungLeeren = adoptedLineageIds.length > 0;
            await this.deps.kennelsController.heal(config.id, {
                dogIds: updatedDogIds,
                ...(bestaetigungLeeren ? { besitzBestaetigtVon: null } : {}),
            } as any);
            // Keep the in-memory config in sync so the /run response reflects the heal.
            config.dogIds = updatedDogIds;
            if (bestaetigungLeeren) (config as { besitzBestaetigtVon?: string | null }).besitzBestaetigtVon = null;
        }
        return addedLineageIds.length;
    }

    /**
     * Das Lead-Ergebnis als Antwort. P4c: vorher noch einmal der Scrub des Laufs (`waves`) — die
     * Waves sind schon bereinigt, das hier ist die letzte Tuer vor dem Draht (Defense-in-Depth).
     */
    /**
     * Ohne Waves (Treffer des Ergebnis-Caches): der Wert ist schon bereinigt abgelegt, es gibt nichts zu scrubben.
     * Liefert die Art, die ausgeliefert wurde (KennelAusgabe) — dieselbe Weiche, die Liste und MCP als `ausgabe` zeigen.
     */
    private async sendResult(res: any, rawResult: any, req: any, waves: Waves | null): Promise<KennelAusgabeArt> {
        const result = KeyRunState.forResult(waves).scrubValue(rawResult);
        // Kennel-Ausgabe ist Inhalt des Kennel-Besitzers: Sandbox, wo immer sie ausgeliefert wird (SecurityHeaders).
        SecurityHeaders.markKennelOutput(res);
        const art = KennelAusgabe.artVon(result);
        switch (art) {
            case 'lobby':
                // Lobby-Shape { snapshot, live }: Browser bekommt das HTML, API-Clients den Snapshot.
                if (clientWantsJson(req)) {
                    KennelRunHandler.setzeHttpCache(req, res, art, waves);
                    res.setHeader('Content-Type', 'application/json; charset=utf-8');
                    res.status(200).json(result.snapshot);
                } else if (!(await this.shellStattHtml(req, res, result.live))) {
                    KennelRunHandler.setzeHttpCache(req, res, art, waves);
                    res.setHeader('Content-Type', 'text/html; charset=utf-8');
                    res.status(200).send(result.live);
                }
                break;
            case 'html':
                if (!(await this.shellStattHtml(req, res, result))) {
                    KennelRunHandler.setzeHttpCache(req, res, art, waves);
                    res.setHeader('Content-Type', 'text/html; charset=utf-8');
                    res.status(200).send(result);
                }
                break;
            case 'markdown':
                KennelRunHandler.setzeHttpCache(req, res, art, waves);
                res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
                res.status(200).send(result);
                break;
            case 'json':
                KennelRunHandler.setzeHttpCache(req, res, art, waves);
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                res.status(200).json(result);
                break;
        }
        return art;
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
                const waves = await this.runKennel(
                    config,
                    query,
                    body,
                    this.toCapabilityCtx(req.ctx),
                    undefined,
                    { source: 'api-run' },
                    {
                        rohQuery: KennelRunHandler.rohQueryVon(config.defaultQuery, req.query),
                        // Projekt-Dog: nur ein nicht leerer POST-Body zaehlt als Body des Aufrufers.
                        weg: KennelRunHandler.wegVon(req.ctx),
                        anfrageBody: req.method === 'POST' && KennelRunHandler.anfrageBodyVon(req.body),
                    },
                );
                const lead = LeadOutcome.of(waves, config.dogIds?.[0]);
                if (access === 'run') {
                    res.json(kennelRunView(waves, config, Date.now() - startedAt));
                    this.ausgabeBeobachten(config, KennelAusgabe.httpAufruf(req), KennelAusgabe.desAusgangs(lead));
                    return;
                }
                const safeWaves = await redactWavesForCtx(waves, req.ctx, this.deps.nodesStore);
                res.json({
                    ok: true,
                    lead: { status: lead.status, ...(lead.error !== undefined ? { error: lead.error } : {}) },
                    waves: safeWaves,
                    kennelConfig: withMyRights(config as any, req.ctx),
                    // P2.5: welche Paket-Version jeder Base-Dog dieses Laufs hatte (`base:<Klasse>` -> `<paket>@<version>`).
                    dogVersions: dogVersionsOf(waves),
                });
                this.ausgabeBeobachten(config, KennelAusgabe.httpAufruf(req), KennelAusgabe.desAusgangs(lead));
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
            await this.serveLead(req, res, {
                config,
                access,
                query: queryData,
                rohQuery: KennelRunHandler.rohQueryVon(config.defaultQuery, req.query),
                body,
                anfrageBody: req.method === 'POST' && KennelRunHandler.anfrageBodyVon(req.body),
                source: 'api-execute',
                pot: 'heavy',
            });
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
    public async sendLeadOutcome(req: any, res: any, waves: Waves, leadRef: string, access: Access): Promise<void> {
        const outcome = LeadOutcome.of(waves, leadRef);
        if (outcome.status === 'ok') {
            await this.sendResult(res, outcome.result, req, waves);
            return;
        }
        if (outcome.status === 'empty') {
            KennelRunHandler.setzeHttpCache(req, res, 'json', waves);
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
        // Teil 7: ein Lead, der mit einem DateiAusgabeFehler scheiterte (404 unbekannte Datei, 413 zu gross, 503 gerade nicht
        // erreichbar …), antwortet mit dessen Status statt 502 lead_failed.
        if (outcome.dateiFehler && !outcome.memoryPressure) {
            DateiAuslieferung.sendeFehler(res, outcome.dateiFehler.status, outcome.dateiFehler.code, detail);
            return;
        }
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
    private async trustIfTrustedKennel(
        res: Parameters<typeof SecurityHeaders.trustKennelPage>[0],
        config: IKennelConfig,
        istKopf: () => Promise<boolean> = () => this.deps.kennelsController.isHeadVersion(config),
    ): Promise<void> {
        if (!TrustedKennels.isTrusted(config)) return;
        if (await istKopf()) SecurityHeaders.trustKennelPage(res);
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
     *
     * Teil 7: deklariert der Lead-Base-Dog eine Datei-Ausgabe (`static ausgabe`), laeuft HEAD wie GET ohne Rumpf — Medien-
     * Player, Download-Manager und `curl -I` fragen so Typ, Groesse, ETag und Accept-Ranges ab, die es nur aus einem Lauf
     * gibt. Er zaehlt deshalb als Lauf und geht durch dieselbe Zulassung. Sandbox-Leads (Datei erst am Ergebnis erkennbar)
     * und alle anderen Kennels bleiben bei der billigen Antwort ohne Lauf.
     */
    private async handlePublicHead(req: any, res: any): Promise<void> {
        try {
            const config = await this.loadKennelConfig(req.params.id, req.query.version);
            const access: Access = config ? accessOf(config as AclEntity, req.ctx) : 'none';
            if (config && access !== 'none' && this.gesperrterSystemKennel(config)) {
                res.setHeader('Cache-Control', 'no-store');
                res.status(503).end();
                return;
            }
            if (config && access !== 'none' && this.fehlenderLeadBaseDog(config)) {
                // Punkt 7: wie GET — der Lead-Base-Dog fehlt in der Config.
                res.setHeader('Cache-Control', 'no-store');
                res.status(404).end();
                return;
            }
            if (config && access !== 'none' && this.ausgabeDesLeads(config)) {
                await this.serveLead(req, res, {
                    config,
                    access,
                    query: this.mergeQueryParams(config.defaultQuery, req.query),
                    rohQuery: KennelRunHandler.rohQueryVon(config.defaultQuery, req.query),
                    body: config.defaultBody,
                    anfrageBody: false,
                    source: 'public',
                    pot: 'public',
                    head: true,
                });
                return;
            }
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
            if (this.gesperrterSystemKennel(config)) {
                KennelRunHandler.sendeSystemKennelGesperrt(res);
                return;
            }
            // Ist die Kopfversion schon bekannt? Ohne `?version=` und mit einer Pfad-ID, die nicht die der Version selbst ist, hat der Zugriff
            // ueber die Lineage den Kopf geliefert (dieselbe Wahl wie isHeadVersion) — dann entfaellt die zweite Abfrage der Lineage.
            const kopfBekannt = (req.query.version === undefined || req.query.version === '') && config.id !== kennelId;
            let kopf: boolean | undefined;
            const istKopf = async (): Promise<boolean> =>
                (kopf ??= kopfBekannt || (await this.deps.kennelsController.isHeadVersion(config)));
            // Die Shell: entscheidet die AUSGABE (sendResult: der Lauf liefert HTML), nicht die Art des Aufrufs. Vorgemerkt wird sie nur
            // nach shellVormerken (Kopfversion, Faehigkeiten angemeldet, nie vertraut). JSON, Dateien, Fehler, POST und HEAD bleiben unberuehrt.
            if (await this.shellVormerken(config, req, kennelId, istKopf)) {
                (res.locals ??= {}).shellEinwickeln = { kennelId };
            }
            await this.trustIfTrustedKennel(res, config, istKopf);

            const dogIds = config.dogIds || [];
            if (dogIds.length === 0) {
                res.status(400).json({ error: 'No dogs found in the kennel config' });
                return;
            }

            const queryData = this.mergeQueryParams(config.defaultQuery, req.query);
            // Wie GET /api/…/run: ohne Request-Body die gespeicherte defaultBody-Konfiguration nutzen.
            await this.serveLead(req, res, {
                config,
                access,
                query: queryData,
                rohQuery: KennelRunHandler.rohQueryVon(config.defaultQuery, req.query),
                body: config.defaultBody,
                anfrageBody: false,
                source: 'public',
                pot: 'public',
            });
        } catch (err) {
            console.error(err);
            KennelRunHandler.fehlerOhneCache(res);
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
            if (this.gesperrterSystemKennel(config)) {
                KennelRunHandler.sendeSystemKennelGesperrt(res);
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

            await this.serveLead(req, res, {
                config,
                access,
                query: queryData,
                rohQuery: KennelRunHandler.rohQueryVon(config.defaultQuery, req.query),
                body: bodyData,
                // Projekt-Dog: nur ein gesetzter, nicht leerer Body des Aufrufers (sonst laeuft defaultBody bzw. `{}`).
                anfrageBody: KennelRunHandler.anfrageBodyVon(req.body),
                source: 'public',
                pot: 'public',
            });
        } catch (err) {
            console.error(err);
            KennelRunHandler.fehlerOhneCache(res);
            res.status(500).json({ error: KennelRunHandler.errorText(err, access) });
        }
    }
}
