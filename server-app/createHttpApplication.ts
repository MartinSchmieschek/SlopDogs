import express, { type Application } from 'express';
import cookieParser from 'cookie-parser';
import { anmeldungenOf, type ICacheHandler } from '@martinschmieschek/slopdogs-core';
import {
    ISerializedDogConfig,
    SerializedDog,
    MimicDog,
    BASE_DOG_PREFIX,
    type IKennelConfig,
} from '@martinschmieschek/slopdogs-core/runtime';
import { IStore } from '../store/IStore';
import { Controller } from '../api/Controller';
import { KennelController } from '../api/KennelController';
import { ControllerRegistry, ConfigRouteHandler } from '../api/routes/ConfigRouteHandler';
import { AclRouteHandler } from '../api/routes/AclRouteHandler';
import { KennelRunHandler, type AblageLaufKontext } from '../api/routes/KennelRunHandler';
import { KennelSwaggerHandler } from '../api/routes/KennelSwaggerHandler';
import { KennelBundleHandler } from '../api/routes/KennelBundleHandler';
import { KennelRatingHandler } from '../api/routes/KennelRatingHandler';
import { KennelFavoriteHandler } from '../api/routes/KennelFavoriteHandler';
import { LandingRouteHandler } from '../api/routes/LandingRouteHandler';
import { HealthRouteHandler } from '../api/routes/HealthRouteHandler';
import { ServerVersion } from '../services/ServerVersion';
import { API_ROUTE } from '../api/routes/routeTable';
import { KeysRouteHandler } from '../api/routes/KeysRouteHandler';
import { MyPagesRouteHandler } from '../api/routes/MyPagesRouteHandler';
import { MyPagesService } from '../services/MyPagesService';
import type { IUserPageStore } from '../store/IUserPageStore';
import { BetaRouteHandler } from '../api/routes/BetaRouteHandler';
import { BetaKeys, type BetaKeyPrisma } from '../mcp/auth/betaKeys';
import { KeyStoreService } from '../services/KeyStoreService';
import { NodesRouteHandler } from '../api/routes/NodesRouteHandler';
import { ReadmeRouteHandler } from '../api/routes/ReadmeRouteHandler';
import { StoreCacheHandler, type PrunableTileFeatureCache } from '../services/StoreCacheHandler';
import type { ICacheStore } from '../config/cache/ICacheStore';
import type { IProjektStore } from '../config/projekte/IProjektStore';
import { CacheStoreKennelResultStore } from '../services/kennelCache/KennelResultStore';
import { withResilientCacheInfra } from '../services/resilientCacheHandler';
import { createPrismaAuthClient, openPrismaAuthClient } from '../store/createPrismaAuthClient';
import type { SharedPrismaClients } from '../store/SharedPrismaClients';
import { createSessionMiddleware } from '../mcp/auth/sessions';
import { createAuthRouter } from '../mcp/auth/router';
import { createAuthContextMiddleware } from '../mcp/auth/middleware';
import { accessOf, type AclEntity } from '../mcp/auth/visibility';
import { createDiscoveryRouter } from '../mcp/auth/discovery';
import { createMcpRouter } from '../mcp/transports/mcp';
import { createActionsRouter } from '../mcp/transports/openapi';
import { KennelSnapshotCache } from '../mcp/snapshots/KennelSnapshotCache';
import { resolveAngularBrowserDir, resolvePublicDir } from './expressPaths';
import { HeavyRequestLimiter } from './heavyRequestLimiter';
import { RunGates } from './runAdmission';
import { KennelResultCache } from '../services/kennelCache/KennelResultCache';
import { KennelResultCacheHandler } from '../api/routes/KennelResultCacheHandler';
import { KennelBriefHandler } from '../api/routes/KennelBriefHandler';
import { KennelFingerprints } from '../services/kennelCache/KennelFingerprint';
import type { KennelCallCounter } from '../services/KennelCallCounter';
import { KennelStatsService } from '../services/KennelStatsService';
import { KennelFavoriteService } from '../services/KennelFavoriteService';
import { KennelListe } from '../services/KennelListe';
import { KennelAusgabeMerker } from '../services/KennelAusgabeMerker';
import type { IDogStatsStore, IKennelStatsStore } from '../store/IKennelStatsStore';
import type { DogReferenceIndex } from '../services/DogReferenceIndex';
import { DogStatsService } from '../services/DogStatsService';
import { startMemoryHeartbeat } from '../api/utils/memoryLog';
import { BaseDogPacks, type DogPackage } from '../services/BaseDogPacks';
import { registerBaseDogPackages, registerPactPackages } from '../services/dogVersions';
import type { BaseDogInfo } from '../mcp/tools/types';
import type { HttpFrontEndBinder, HttpFrontEndContext } from './httpFrontEndTypes';
import { LandingPage } from './LandingPage';
import { KennelListPage } from './KennelListPage';
import { UserApiCache } from './UserApiCache';
import { KennelListIch } from './KennelListIch';
import { KennelHttpCache } from '../services/kennelCache/KennelHttpCache';
import { ResultCacheTtl } from '../services/kennelCache/ResultCacheTtl';
import { bindKennelListMemo, setLandingFontHeaders } from './httpFrontEnd.landing';
import { MyPagesRedirect } from './MyPagesRedirect';
import { ResponseCompression } from './ResponseCompression';
import { CorsHeaders } from './CorsHeaders';
import { LOCAL_USER } from './LocalMode';
import { NetworkBoundary } from './NetworkBoundary';
import type { ChannelTickets } from './ChannelTickets';
import type { TestResult } from '../StartupTest';
import { SecurityHeaders } from './SecurityHeaders';
import { SameOriginGuard } from '../mcp/auth/sameOriginGuard';
import { LandingDogLock } from '../services/LandingDogLock';
import { SeededKennelDelete } from '../services/SeededKennelDelete';
import { SeedReseed, SeedReseedMarks, type ReseedOutcome, type ReseedTrigger } from '../services/SeedReseed';
import { SLOPDOGS_LANDING_KENNEL_ID, seedSlopdogsLandingKennel } from '../seed-data/kennels/slopdogs-landing';
import { SLOPDOGS_KENNELS_KENNEL_ID, seedSlopdogsKennelsKennel } from '../seed-data/kennels/slopdogs-kennels';
import { maintainedSeedLineages } from '../seed-data/kennels/maintainedSeedLineages';
import { SeedKeptDogs } from '../seed-data/kennels/seedKeptDogs';
import { LandingKennels } from '../mcp/auth/landingKennels';
import { AnmeldungsKatalog } from '../services/anmeldungen/AnmeldungsKatalog';
import { BaseDogSchluessel } from '../services/schluessel/BaseDogSchluessel';
import { GoogleOAuthKlient } from '../services/verbindungen/GoogleOAuth';
import { GoogleVerbindungen } from '../services/verbindungen/GoogleVerbindungen';
import { VerbindungsStore, type VerbindungsPrisma } from '../services/verbindungen/VerbindungsStore';
import { VerbindenRouter } from '../mcp/auth/verbindenRouter';
import { VerbindungenRouteHandler } from '../api/routes/VerbindungenRouteHandler';
import { PluginRouteHandler } from '../api/routes/PluginRouteHandler';
import { DateiFreigaben, type DateiFreigabePrisma } from '../services/dateien/DateiFreigaben';
import { ServerPluginHost } from '../services/plugins/PluginHost';
import { ShellSeitenAnbieter } from '../services/shell/ShellSeitenAnbieter';
import { ShellKennelAuskunft, type ShellKennelAnsicht } from '../services/shell/ShellKennelAuskunft';
import { ShellKennelLauf } from '../services/shell/ShellKennelLauf';
import { PluginSchluesselSperre } from '../services/plugins/PluginSchluesselSperre';
import type { PluginSpeicherAblage } from '../services/plugins/PluginSpeicher';
import { PluginRegistry } from '../services/plugins/PluginRegistry';
import { PluginFreigabenAnbieter } from '../services/plugins/PluginFreigabenAnbieter';
import { KennelAblageTor } from '../services/schreiben/KennelAblageTor';
import { ProjektWorkerRouteHandler } from '../api/routes/ProjektWorkerRouteHandler';
import { ProjektWorkerDienst } from '../services/projekte/ProjektWorkerDienst';
import { PROJEKT_PAKET, ProjektDienst, ProjektKennelWelt } from '../services/projekte/ProjektDienst';
import { ProjektLauscherLauf } from '../services/projekte/ProjektLauscherLauf';
import { ProjektMelder } from '../services/projekte/ProjektMelder';
import { DateiGrenzen, type DateiGrenzenPrisma } from '../services/dateien/DateiGrenzen';
import { SystemKennels } from '../services/plugins/SystemKennels';

export type CreateHttpApplicationInput = {
    nodeEnv: string;
    /** Lokaler Modus (Spur L, SLOPDOGS_MODE=local): Netzgrenze LAN, fester lokaler Nutzer, kein OAuth. */
    localMode?: boolean;
    devUiOrigin: string;
    /** `__dirname` des Einstiegspunkts (main), für ReadmeRouteHandler und Pfadauflösung. */
    serverRootDir: string;
    nodesStore: IStore;
    kennelsStore: IStore;
    allBaseDogs: any[];
    baseDogsMap: Map<string, new () => any>;
    /** Der Cache-Speicher aus der App-Config (Default: RAM vor Cache-DB) — fuer Base-Dogs und den Ergebnis-Cache. */
    cacheStore: ICacheStore;
    /** Der Tile-Feature-Cache aus der App-Config. */
    tileCache: PrunableTileFeatureCache;
    /**
     * Der Store-Client fuer Auth und Run-Cache, soweit sie in der Store-Datenbank liegen (P1.4);
     * sonst entstehen hier eigene Clients. Besitzer des Store-Clients bleibt main.ts (store.disconnect()).
     */
    prismaClients: SharedPrismaClients;
    /** Zaehlt jeden Kennel-Lauf (P4); main.ts besitzt ihn und flusht ihn beim Shutdown. */
    callCounter: KennelCallCounter;
    /** Aufrufe und Sterne (P4) — derselbe Store-Client wie die Kennels, kein eigener Pool. */
    statsStore: IKennelStatsStore;
    /** Referenzindex (P4b): main.ts baut ihn beim Boot neu auf; die Controller melden jede Kopfversion. */
    refIndex: DogReferenceIndex;
    /** Dog-Laeufe und Referenzen (P4b) — derselbe Store-Client. */
    dogStatsStore: IDogStatsStore;
    /** Eigene Seiten je Nutzer (Tabelle UserPage) — derselbe Store-Client. */
    userPageStore: IUserPageStore;
    /** Lobby-Tickets fuer Kennel-Seiten unter der Sandbox; die Netzgrenze prueft sie am Hub-Pfad. */
    channelTickets?: ChannelTickets;
    /** core 0.3.9: die JSON-Ablage fuer den Plugin-Speicher (`host.speicher`). Ohne: Plugins haben keinen Speicher. */
    jsonStorage?: PluginSpeicherAblage;
    /** Projekt-Dog: die Ablage aus der App-Config. Ohne: keine Projekte, kein Geburtsstempel beim Anlegen eines Kennels. */
    projekte?: IProjektStore;
};

export type CreateHttpApplicationResult = {
    app: Application;
    serveBuiltAngular: boolean;
    /**
     * Startet die Selbsttest-Suite. Bewusst NICHT waehrend des Aufbaus ausgefuehrt, sondern als
     * Rueckruf gereicht: main.ts ruft ihn ERST NACH httpServer.listen auf. Wirft nie.
     */
    runStartupTests: () => Promise<void>;
    /**
     * Die Selbsttest-Suite ohne Schalter und ohne Fang: liefert die Ergebnisse, damit
     * `npm run test:startup` daraus einen Exit-Code machen kann. Laedt die Suite erst beim Aufruf.
     */
    runStartupSuite: () => Promise<TestResult[]>;
    /**
     * Aufraeum-Zusage fuer die Pools, die NUR hier drin entstehen (eigener Auth-Client, eigener
     * Run-Cache-Client — im Single-DB-Betrieb keiner, dann stoppt sie nur den Prune-Timer; den
     * geliehenen Store-Client trennt main.ts). main.ts kennt sie sonst nicht und koennte sie beim
     * SIGTERM nicht freigeben — eine globale Variable dafuer waere ein schlechterer Handel. Wirft nie.
     */
    disconnect: () => Promise<void>;
    /** Der Key-Store (P4c) — main.ts registriert damit die VM-Capability `keys`. */
    keyStore: KeyStoreService;
    /** core 0.3.9: die apiKey-Aliase der Plugin-Pakete — keys.fetch weist sie ab (Policy-Fix). */
    pluginSchluesselSperre: PluginSchluesselSperre;
    /** Netzgrenze (Spur L2) fuer den WebSocket-Upgrade; null in integration/production ohne lokalen Modus. */
    networkBoundary: NetworkBoundary | null;
    /**
     * Spur K: setzt Landing und Kennel-Liste auf den Repo-Stand (SeedReseed) — main.ts ruft es vor listen() mit dem
     * Ausloeser aus `--reseed` bzw. SLOPDOGS_RESEED; ohne Ausloeser tut es nichts.
     */
    reseed: (trigger: ReseedTrigger | null) => Promise<ReseedOutcome>;
    /**
     * Plugins (Teil 7.8): `start()` jedes Plugins — main.ts ruft es nach listen(), nicht abgewartet. Wirft nie. Dazu die Startrunde
     * des Projekt-Melders (liegengebliebene Lauscher-Meldungen).
     */
    startePlugins: () => void;
    /**
     * Spur K: fuellt das Memo von `/kennels` aus der gemerkten Ausgabe (sonst ein Lauf, hoechstens 10 s) — main.ts ruft es vor
     * listen(), damit schon die erste Anfrage nach dem Start sofort eine Seite bekommt. Wirft nie.
     */
    warmPages: () => Promise<void>;
    /**
     * Plugins (Teil 7.8): ein Konto ist weg — jedes Plugin vergisst den Nutzer (Freigaben, Upload-Plaetze). Heute loescht
     * keine Route Nutzer; wer es kuenftig tut, ruft dies (und GoogleVerbindungen.vergissNutzer). Wirft nie.
     */
    vergissNutzer: (nutzerId: string) => Promise<void>;
};

/**
 * Selbsttests laufen standardmaessig NUR lokal (development): in integration/production schreiben
 * sie Testdaten in die echte Datenbank. Dort nur auf ausdrueckliche Anforderung -- RUN_STARTUP_TESTS=1
 * schaltet sie ueberall ein, RUN_STARTUP_TESTS=0 ueberall aus.
 */
function shouldRunStartupTests(nodeEnv: string): boolean {
    const flag = (process.env.RUN_STARTUP_TESTS || '').trim().toLowerCase();
    if (flag === '1' || flag === 'true') return true;
    if (flag === '0' || flag === 'false') return false;
    return nodeEnv === 'development';
}

/**
 * Proxy-Hops vor der App (siehe `trust proxy` unten). Deployed Default 1 (Render), lokal 0.
 * TRUST_PROXY_HOPS ueberschreibt in beide Richtungen; nur ein Integer >= 0 zaehlt.
 * Der lokale Modus hat nie einen Proxy: immer 0 (der Boot-Guard verweigert TRUST_PROXY_HOPS > 0 ohnehin).
 */
export function resolveTrustProxyHops(nodeEnv: string, localMode = false): number {
    if (localMode) return 0;
    const raw = (process.env.TRUST_PROXY_HOPS || '').trim();
    if (raw !== '') {
        const parsed = Number(raw);
        if (Number.isInteger(parsed) && parsed >= 0) return parsed;
    }
    return nodeEnv === 'production' || nodeEnv === 'integration' ? 1 : 0;
}

/**
 * Baut die Express-App: CORS, JSON, Auth/MCP, /static, umgebungsabhängiges Frontend (dev vs. gebaute SPA),
 * API, Kennel-Run/Swagger/Bundle, SPA-Fallback (nur built UI).
 */
export async function createHttpApplication(input: CreateHttpApplicationInput): Promise<CreateHttpApplicationResult> {
    const { nodeEnv, devUiOrigin, serverRootDir, nodesStore, kennelsStore, allBaseDogs, baseDogsMap } = input;
    const localMode = input.localMode === true;
    const serveBuiltAngular = nodeEnv === 'production' || nodeEnv === 'integration';
    const angularBrowserDir = serveBuiltAngular ? resolveAngularBrowserDir(serverRootDir) : null;

    const frontBinder: HttpFrontEndBinder =
        nodeEnv === 'development'
            ? (await import('./httpFrontEnd.development')).bindHttpFrontEnd
            : (await import('./httpFrontEnd.builtUi')).bindHttpFrontEnd;

    const publicDir = resolvePublicDir(serverRootDir);
    // P5: `/` = Lead-Ausgabe des Landing-Kennels aus dem Memo; den Lauf-Lieferanten bekommt sie unten.
    const landingPage = LandingPage.fromEnv(publicDir);
    // Spur K: `/kennels` = Lead-Ausgabe des Kennels `slopdogs-kennels`; Lauf und Fingerabdruck bekommt sie unten.
    const kennelListPage = KennelListPage.fromEnv();
    // Eigene Seiten: das erste Glied vor `/` und `/kennels`; den Dienst bekommt es, sobald der KennelController steht.
    const myPagesRedirect = new MyPagesRedirect();
    const frontCtx: HttpFrontEndContext = {
        devUiOrigin,
        angularBrowserDir,
        publicDir,
        landingPage,
        kennelListPage,
        myPages: myPagesRedirect,
    };

    const app = express();

    // Netzgrenze (Spur L2) VOR allem anderen — vor CORS, Landing, /static und jeder Route: Socket-Adresse
    // (nur lokal), Host-Header, Origin bei Schreibzugriffen. Dev und lokal; integration/production: null.
    const networkBoundary = NetworkBoundary.forEnvironment(process.env, {
        nodeEnv,
        localMode,
        devUiOrigin,
        channelTickets: input.channelTickets,
    });
    if (networkBoundary) app.use(networkBoundary.middleware());

    // Hinter Renders TLS-Proxy terminiert HTTPS am Proxy; die App sieht intern HTTP.
    // Ohne `trust proxy` haelt express req.secure fuer false und express-session
    // verweigert das Secure-Cookie -> kein Set-Cookie -> OAuth/PKCE- und
    // Personal-Token-Flow tot. Nur deployed setzen; lokal (development) laeuft
    // alles unveraendert ueber http://localhost ohne Proxy und ohne Login.
    //
    // Dieselbe Einstellung macht req.ip zur Client-IP — die Quelle anonymer Kennel-Laeufe in der
    // Sperre je Quelle (runAdmission.ts). Annahme: zwischen Client und App liegen genau
    // TRUST_PROXY_HOPS Proxys (Render: 1), und der letzte haengt die Adresse seines Gegenuebers an
    // X-Forwarded-For an. Express nimmt dann die Adresse an Position <Hops> von RECHTS — die, die
    // Renders Proxy selbst eingetragen hat. Was ein Client vorne in X-Forwarded-For hineinschreibt,
    // liegt weiter links und wird ignoriert: nicht faelschbar. Steht ein weiterer Proxy davor
    // (z. B. ein CDN), ist die rechte Adresse dessen Kante — dann TRUST_PROXY_HOPS=2. Zu hoch gesetzt,
    // wird die Adresse faelschbar; zu niedrig, teilen sich alle Anonymen die Adresse des Proxys.
    // TRUST_PROXY_HOPS=0 schaltet ab.
    const trustProxyHops = resolveTrustProxyHops(nodeEnv, localMode);
    if (trustProxyHops > 0) {
        app.set('trust proxy', trustProxyHops);
    }

    const originMatchesRequestHost = (req: any, origin: string): boolean => {
        try {
            const hostHeader = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
            if (!hostHeader) return false;
            return new URL(origin).host.toLowerCase() === hostHeader.toLowerCase();
        } catch {
            return false;
        }
    };

    const allowedOriginForRequest = (req: any): string | undefined => {
        const origin = req.headers.origin as string | undefined;
        if (!origin) return undefined;
        // Lokal: CORS nur fuer die eigenen Namen — dieselbe Liste wie Host- und Origin-Pruefung.
        if (localMode) return networkBoundary?.corsOriginFor(origin);

        const list = process.env.CORS_ALLOWED_ORIGINS?.split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        if (list?.length) {
            return list.includes(origin) ? origin : undefined;
        }

        if (nodeEnv === 'production' || nodeEnv === 'integration') {
            const fixedRaw = process.env.CORS_ORIGIN ?? process.env.DEV_UI_ORIGIN;
            if (fixedRaw?.trim()) {
                const fixed = fixedRaw.replace(/\/$/, '');
                return origin === fixed ? origin : undefined;
            }
            return originMatchesRequestHost(req, origin) ? origin : undefined;
        }

        // Dev: frueher jede localhost-Origin jedes Ports — jetzt nur die Namen der Netzgrenze (Server- und UI-Port).
        return networkBoundary?.corsOriginFor(origin);
    };

    // Kopfzeilen fuer jede Antwort und die Sandbox der Kennel-Seiten (SecurityHeaders) — vor allem anderen.
    app.use(new SecurityHeaders().middleware());

    app.use(new CorsHeaders(allowedOriginForRequest).middleware());

    // Kompression (brotli/gzip) fuer alles Textartige — vor /static, der Landing, der SPA und jeder Route.
    // SSE (/mcp) und der WebSocket-Hub bleiben ungepackt; HTTP_COMPRESSION=0 schaltet ab.
    const compression = ResponseCompression.fromEnv();
    if (compression) app.use(compression.middleware());

    const packs = BaseDogPacks.fromLoadedModules();

    const authLease = openPrismaAuthClient(input.prismaClients);
    const authPrisma = authLease.client;
    // Lokaler Modus (Spur L3): der eine Nutzer liegt als echte Zeile in der Auth-DB — grant_access und die
    // ACL-Ansicht loesen ihn auf wie jeden anderen. Idempotent, jeder Boot.
    const localUser = localMode ? await upsertLocalUser(authPrisma) : undefined;
    // Key-Store (P4c): im Auth-Client, Master-Key aus der Env; ohne KEYSTORE_MASTER_KEY_V1 aus (503).
    const keyStore = KeyStoreService.fromEnv(authPrisma);
    // Anmeldung als Baustein: was die geladenen Base-Dogs verlangen (static anmeldung), und die Google-Verbindungen der
    // Nutzer — Refresh-Token verschluesselt mit dem Master-Key des Key-Stores, Access-Token nur im RAM. Client-ID und
    // Secret wie beim Login (GOOGLE_OAUTH_*); fehlen sie oder der Master-Key, gibt es kein Verbinden.
    const anmeldungsKatalog = AnmeldungsKatalog.ausBaseDogs(allBaseDogs, (dog) => packs.packageOf(dog));
    const googleVerbindungen = new GoogleVerbindungen(
        new VerbindungsStore(authPrisma as unknown as VerbindungsPrisma, keyStore.masterKeyring),
        localMode ? null : GoogleOAuthKlient.fromEnv(),
    );
    // Plugins (Teil 7.8): ein Base-Dog-Paket der Config bringt Werkzeuge, Routen, System-Kennel und Ablage mit
    // (`static plugin` an seiner Klasse, z. B. das Datei-Plugin `dateien` aus dogs-drive). Nur Klassen aus einem Paket der
    // Config zaehlen; der Server importiert kein Dog-Paket. Ohne Plugin: keine /api/<name>, keine Werkzeuge.
    // Teil 8 (Punkt 4): die Datei-Grenzen je Besitzer (groesste Datei, Besucher-Abrufe am Tag) — Upload, Ablage,
    // Auslieferung, Kennel-Ordner-Verbindung, REST, MCP und UI lesen sie hier.
    const dateiGrenzen = new DateiGrenzen(authPrisma as unknown as DateiGrenzenPrisma);
    // B7: die Regel der eigenen Hand (DogRunPolicy) rechnet der Lauf-Handler; er entsteht erst weiter unten und wird dort eingehaengt.
    let eigeneHandLuecke: KennelRunHandler['eigeneHandLuecke'] | null = null;
    // Kennel-Shell-Prototyp: Auskunft fuer die Plugins shell (Leiste, Besitz) und gemini (Key je Kennel).
    const shellAuskunft = new ShellKennelAuskunft({
        kennel: async (kennelId) => {
            const antwort = await kennelsController.getById(kennelId);
            return antwort.ok && antwort.data ? (antwort.data as unknown as ShellKennelAnsicht) : null;
        },
        keys: keyStore,
        // Favorit im Shell-Menue (`bewertbar`): dieselbe Ablage wie KennelFavoriteService (gespeichert auf die Lineage).
        favorit: async (lineageId, nutzerId) => (await input.statsStore.readKennelFavoriteIds(nutzerId)).includes(lineageId),
        merkeMs: 3000,
        // A1/C1: Erlaubnis-Schluessel und Konto-Marke als HMAC mit einem aus SESSION_SECRET abgeleiteten Schluessel (eigener Kontext,
        // ShellMarken). SESSION_SECRET ist in jedem Modus Pflicht (startupEnvCheck); fehlt es doch, merkt die Shell nichts.
        geheimnis: process.env.SESSION_SECRET,
        eigeneHand: async (kennel, nutzerId) =>
            eigeneHandLuecke !== null && (await eigeneHandLuecke(kennel as unknown as IKennelConfig, nutzerId)) === null,
    });
    // Projekt-Dog: der Dienst hinter der Andockstelle `projekt` (Kennel-Laeufe) und hinter dem Plugin `projekt` (Verwaltung).
    // Ohne Projekt-Ablage in der App-Config bleibt beides aus. Der KennelController entsteht erst weiter unten — die
    // Kennel-Welt fragt ihn erst bei einem Aufruf (wie die Shell-Auskunft).
    const projekte = input.projekte;
    const projektKennels = projekte
        ? new ProjektKennelWelt(
              {
                  getVersionHead: (id) => kennelsController.getVersionHead(id),
                  getById: (id) => kennelsController.getById(id),
              },
              input.prismaClients.store(),
              projekte,
          )
        : null;
    const projektKlasse = (klasse: unknown): boolean => packs.packageOf(klasse)?.name === PROJEKT_PAKET;
    // Projekt-Dog Phase 6: der Aenderungs-Lauscher. Der Dienst stoesst den Melder nach jeder erfolgreichen Aenderung an (nach dem
    // Commit); der Melder laesst die Lauscher-Kennels als ihr Besitzer laufen (ProjektLauscherLauf). Lauf-Handler und Zulassung
    // kommen weiter unten (verbinde); bis dahin scheitert eine Pruefung mit `nicht_bereit` und der Melder versucht es spaeter.
    const projektLauscher = projekte && projektKennels ? new ProjektLauscherLauf({ store: projekte, kennels: projektKennels }) : null;
    const projektMelder =
        projekte && projektLauscher
            ? new ProjektMelder({
                  store: projekte,
                  pruefe: (zugang) => projektLauscher.pruefe(zugang),
                  laufe: (zugang, ausfuehrender, body, signal) => projektLauscher.laufe(zugang, ausfuehrender, body, signal),
              })
            : null;
    // Nach Loesen, Neu-Binden und Loeschen vergisst der Dienst die Kopien eines Kennels (Ergebnis-Cache und Landing-Memo) — beide
    // entstehen erst weiter unten.
    let projektKopienVergessen: ((lineageId: string) => Promise<void>) | null = null;
    const projektDienst =
        projekte && projektKennels
            ? new ProjektDienst({
                  store: projekte,
                  kennels: projektKennels,
                  beiAenderung: (pid) => projektMelder?.angestossen(pid),
                  vergiss: async (lineageId) => {
                      await projektKopienVergessen?.(lineageId);
                  },
                  // Lauscher-Zustand in der Sicht: dieselbe Pruefung wie vor jedem Lauf des Melders.
                  ...(projektLauscher ? { lauscherPruefe: (zugang) => projektLauscher.pruefe(zugang) } : {}),
              })
            : null;
    console.log(
        projektDienst
            ? `[projekte] Projekt-Dog an: Ablage ${projekte!.name}, Plugin projekt und Lauf-Andockstelle fuer ${PROJEKT_PAKET}`
            : '[projekte] Projekt-Dog aus: keine Projekt-Ablage in der App-Config (keine /api/projekt-Verwaltung, kein Projekt im Lauf)',
    );
    // Projekt-Dog Phase 5: Laeufe fuer die Shell-Faehigkeit `kennel_lauf` (nur der Host des Plugins `shell`). Lauf-Handler und
    // Zulassung entstehen erst weiter unten und werden dort verbunden; bis dahin antwortet der Dienst 503.
    const shellLauf = new ShellKennelLauf();
    const pluginHost = new ServerPluginHost({
        shellAuskunft,
        shellLauf,
        // Nur das Plugin `projekt` bekommt die Verwaltung (host.projekte).
        ...(projektDienst ? { projekte: projektDienst } : {}),
        google: googleVerbindungen,
        freigaben: new DateiFreigaben(authPrisma as unknown as DateiFreigabePrisma),
        grenzen: dateiGrenzen,
        // Teil 5: nur der Besitzer legt in den Ordner eines Kennels ab (Kopf der Lineage, kein Superuser-Sonderweg).
        kennelBesitzer: async (kennelId) => {
            const antwort = await kennelsController.getById(kennelId);
            if (!antwort.ok || !antwort.data) return null;
            const ownerId = (antwort.data as { ownerId?: unknown }).ownerId;
            return typeof ownerId === 'string' && ownerId ? ownerId : null;
        },
        // core 0.3.9: je Plugin eigener Speicher (Dog-Code kommt nicht dran) und Klartext nur der eigenen Aliase.
        ...(input.jsonStorage ? { speicher: input.jsonStorage } : {}),
        schluesselQuelle: keyStore,
    });
    // Policy-Fix (core 0.3.9): die apiKey-Aliase der Plugin-Pakete gehoeren deren Dogs und Routen — keys.fetch (main.ts) und
    // die Base-Dog-Schluessel (unten) lesen dieselbe Sperre.
    const pluginSchluesselSperre = new PluginSchluesselSperre();
    const plugins = PluginRegistry.ausBaseDogs(baseDogsMap.values(), (dog) => packs.packageOf(dog), pluginHost, {
        baseDogNamen: new Set<string>(allBaseDogs.map((dog: { name: string }) => dog.name)),
        schluesselSperre: pluginSchluesselSperre,
        hostFuer: (plugin) => pluginHost.fuerPlugin(plugin),
    });
    // Immer genau eine Zeile (auch ohne Plugin) — ein ausgefallenes Plugin soll im Log nicht durch Fehlen auffallen muessen.
    const startZeile = plugins.startZeile();
    if (plugins.ausfaelle.length > 0) console.warn(startZeile);
    else console.log(startZeile);
    PluginRegistry.merke(app, plugins);
    // System-Kennels der Plugins (ohne Besitzer).
    const pluginSystemKennels = new SystemKennels(kennelsStore, async (id) => {
        const antwort = await kennelsController.getById(id);
        return antwort.ok ? (antwort.data as { id: string; lineageId?: string; ownerId?: unknown } | null) : null;
    });
    const pluginRouten = new PluginRouteHandler(plugins, new SameOriginGuard((req) => allowedOriginForRequest(req)));
    // Roh-Routen eines Plugins (Upload mit Einmal-Token) lesen ihren Body selbst als Strom — kein Parser davor.
    const ohneRoh = (parser: express.RequestHandler) => pluginRouten.ohneRoh(parser);
    app.use(ohneRoh(express.json({ limit: '5mb' })));
    app.use(cookieParser());
    app.use(ohneRoh(express.urlencoded({ extended: false, limit: '1mb' })));
    // Spur K: /kennels aus dem Memo vor Sitzung und Anmeldung — das erste Byte wartet auf keine DB. Ohne Memo geht es
    // weiter zum wartenden Weg hinter dem Glied der eigenen Seiten (frontBinder.beforeControllers).
    bindKennelListMemo(app, frontCtx);
    app.use(createSessionMiddleware());
    app.use(createAuthContextMiddleware(authPrisma, { localUser }));
    // Nutzerabhaengige Antworten der Kennel-Liste (Liste, Kennel, Favorit, Bewertung, Sitzung, eigene Liste): angemeldet nur
    // im eigenen Browser, nie aus einem Cache einer anderen Sitzung (UserApiCache).
    app.use(UserApiCache.middleware());
    // PAT-Ausgabe/-Widerruf, OAuth-Zustimmung und PUT /api/my-pages mit Session nur von eigenen Seiten — die Origin-Regel von CORS.
    const sameOriginGuard = new SameOriginGuard((req) => allowedOriginForRequest(req));
    // Verbinden eines Dienstes (/auth/verbinden/google), getrennt vom Login (vor dem Auth-Router montiert); lokal gibt es kein Google.
    if (!localMode) app.use('/auth/verbinden', new VerbindenRouter(googleVerbindungen, anmeldungsKatalog).router());
    app.use('/auth', createAuthRouter(authPrisma, sameOriginGuard, { localMode }));
    // Lokal keine OAuth-Discovery: ein MCP-Client soll keinen Login-Weg finden, den es dort nicht gibt.
    if (!localMode) app.use('/.well-known', createDiscoveryRouter());

    // Schleuse vor den teuren Pfaden — MUSS vor allen Route-Handlern montiert sein.
    // Body-Limits deckeln nur die Eingabe; die Spitze entsteht durch parallele Runs
    // und Listen-Abfragen, die gleichzeitig im Heap stehen. EIN Satz Toepfe fuer den Prozess:
    // HTTP und MCP (run_kennel, execute_kennel, refresh_kennel_snapshot, build_kennel) teilen
    // den Heavy-Topf und die Sperre je Quelle.
    const runGates = RunGates.fromEnv();
    HeavyRequestLimiter.heavy(runGates).applyTo(app);
    // Zweiter Topf fuer oeffentliche Kennel-Laeufe (/k/:id, /k/:id/openapi.json): Besucher
    // warten nicht vor der UI, die UI nicht hinter Besuchern. Vor /static und dem SPA-Fallback.
    HeavyRequestLimiter.publicRuns(runGates).applyTo(app);

    if (publicDir) {
        // Die Schriften der Landing und der Kennel-Liste (/static/landing/*.woff2) tragen keinen Hash im Namen: eine Woche
        // ohne Rueckfrage, danach Revalidierung per ETag. Alles andere unter /static bleibt bei max-age=0.
        app.use('/static', express.static(publicDir, { setHeaders: setLandingFontHeaders }));
    }

    frontBinder.beforeControllers(app, frontCtx);

    const registry = new ControllerRegistry();
    // P4b: beide Controller melden jede neue Kopfversion an den Referenzindex (Konstruktor-Option).
    const nodesController = new Controller<ISerializedDogConfig>(nodesStore, SerializedDog.name, true, { refIndex: input.refIndex });
    const kennelsController = new KennelController(kennelsStore, { refIndex: input.refIndex });
    // Projekt-Dog: jede Neuanlage einer Kennel-ID bekommt einen neuen Geburtsstempel — alte Bindungen derselben ID sterben.
    if (projekte) {
        kennelsController.setLineageGeburt({
            neu: async (lineageId) => {
                await projekte.neueGeburt(lineageId);
            },
        });
    }
    registry.register('nodes', nodesController);
    registry.register('kennels', kennelsController);
    // Teil 7 (M2): die IDs der System-Kennels legt niemand an (REST, MCP, Import) — nur der Seed hier drunter. Ohne Plugin leer.
    kennelsController.reserviereSystemIds(plugins.systemKennels().map(({ kennel }) => kennel.id));
    // System-Kennels der Plugins (z. B. `datei`): beim Start ohne Besitzer anlegen, wenn sie fehlen und ihre Base-Dogs in der
    // Config stehen. Ein Kennel gleicher ID mit Besitzer bleibt unangetastet (Stoerung: console.error, /api/health meldet sie,
    // /k/<id> antwortet 503).
    const pluginBaseDogNamen = new Set<string>(allBaseDogs.map((dog: { name: string }) => dog.name));
    for (const { kennel } of plugins.systemKennels()) await pluginSystemKennels.sorge(kennel, pluginBaseDogNamen);
    // Eigene Seiten (Landing und Liste je Nutzer): ein Dienst fuer REST, MCP, die Umleitung und /api/kennel-list.
    const myPages = new MyPagesService(input.userPageStore, kennelsController);
    myPagesRedirect.use(myPages);

    // P4: stats an jeder Kennel-Antwort. Ein Flush und ein Kennel-Delete machen das Memo ungueltig.
    const kennelStats = new KennelStatsService(input.statsStore, input.callCounter);
    kennelsController.setStatsJanitor(kennelStats);
    // Spur U: Favoriten je Nutzer — derselbe Store; Kennel-Delete raeumt sie ueber deleteKennelStats mit.
    const kennelFavorites = new KennelFavoriteService(input.statsStore);
    // Kennel-Liste per Datenbank: REST /api/kennels, MCP list_kennels und Landing fragen KennelKopf in SQL.
    const kennelListe = new KennelListe(kennelsStore, kennelsController, kennelStats, kennelFavorites);

    // P4b: stats an jeder Dog-Antwort — derselbe Store-Client, dasselbe Zaehler-Objekt. Ein Flush, eine
    // Referenz-Aenderung (Save/Delete/Rebuild) und eine Bewertung machen das Memo ungueltig.
    // Die Kopfversionen aller Dogs — SerializedDogs UND MimicDogs (nodesController.listLatest kennt nur
    // den ersten Typ). Nur gelesen: fuer usage.dependents und die provenDogs der Landing. Traegt eine
    // Lineage Zeilen beider Typen, liefern die Listen nur ihren Kopf (store/DogKopfRegel.ts), also genau einen Eintrag.
    // Geladen wird je Anfrage und schmal (OOM 2026-10-08): usage nennt seine Lineages, die Landing liest erst
    // die Metadaten aller Dogs und holt description/icon nur fuer die, die sie zeigt. Kein Cache ueber DB-Dogs.
    const mimicsReader = new Controller<ISerializedDogConfig>(nodesStore, MimicDog.name);
    const oneDogPerLineage = (serialized: any[], mimics: any[]): any[] => {
        const byLineage = new Map<string, any>();
        for (const dog of [...serialized, ...mimics]) {
            const key = (dog as any).lineageId || dog.id;
            if (key && !byLineage.has(key)) byLineage.set(key, dog);
        }
        return [...byLineage.values()];
    };
    const listDogsOf = async (lineageIds: string[]): Promise<any[]> => {
        const [serialized, mimics] = await Promise.all([
            nodesController.listLatest(undefined, lineageIds),
            mimicsReader.listLatest(undefined, lineageIds),
        ]);
        const wanted = new Set(lineageIds);
        return oneDogPerLineage(serialized.data ?? [], mimics.data ?? []).filter((d) => wanted.has(d.lineageId || d.id));
    };
    const listDogMeta = async (): Promise<any[]> => {
        const [serialized, mimics] = await Promise.all([nodesController.listLatestMeta(), mimicsReader.listLatestMeta()]);
        return oneDogPerLineage(serialized.data ?? [], mimics.data ?? []);
    };
    const dogStats = new DogStatsService(
        input.dogStatsStore,
        input.callCounter,
        kennelStats,
        {
            listKennels: async (lineageIds) => (await kennelsController.listLatestOf(lineageIds)).data ?? [],
            listDogs: listDogsOf,
        },
        () => input.refIndex.referenceRows,
    );
    input.refIndex.onChange(() => dogStats.invalidate());

    // Besitzerlose Dogs der Landing-Kennels: fuer alle gesperrt (isLandingLocked). Die Menge rechnet LandingDogLock im
    // Hintergrund; bis zur ersten Berechnung gelten besitzerlose Dogs als gesperrt. Neu nach jeder Index-Aenderung.
    const seedKeptDogs = new SeedKeptDogs(kennelsStore);
    const landingDogLock = new LandingDogLock({
        kennelDogIds: async (kennelId) => {
            const head = await kennelsController.getById(kennelId);
            return head.ok && head.data ? (head.data.dogIds ?? []) : null;
        },
        lineageOf: async (ref) => {
            const normalized = await input.refIndex.normalize(ref);
            return normalized.toKey.startsWith(BASE_DOG_PREFIX) ? null : normalized.toKey;
        },
        dogHeads: listDogsOf,
        // Die Seed-Dogs bleiben gesperrt, auch zwischen dem Loeschen ihres Kennels und dem Neustart.
        fixedLineages: async () => [...maintainedSeedLineages(), ...(await seedKeptDogs.list()).map((entry) => entry.lineageId)],
        onChange: (listener) => input.refIndex.onChange(listener),
    }).start();
    input.callCounter.setOnFlushed(() => {
        kennelStats.invalidate();
        dogStats.invalidate();
    });

    // Die Selbsttest-Suite lief frueher GENAU HIER -- vor dem Montieren aller Routen und vor
    // httpServer.listen. Ein Fehlschlag, ein stiller Kill oder auch nur eine lange Laufzeit hat
    // damit den ganzen Dienst am Hochkommen gehindert: die Plattform sah keinen offenen Port und
    // startete in einer Schleife neu. Ein Selbsttest darf einen Dienst niemals am Start hindern.
    // Deshalb wird er nur noch als Rueckruf gereicht und von main.ts NACH dem Port-Bind gestartet.
    const runStartupSuite = async (): Promise<TestResult[]> => {
        // Erst hier geladen: die Suite samt ihrem Modulgraphen liegt sonst in jedem Prozess im Heap,
        // auch dort, wo sie nie laeuft (integration ohne RUN_STARTUP_TESTS).
        const { StartupTest } = await import('../StartupTest');
        return new StartupTest().runAllTests(
            nodesStore,
            kennelsStore,
            nodesController,
            kennelsController,
            baseDogsMap,
            app,
            input.userPageStore,
            kennelResultStore,
            input.cacheStore,
            projekte && projektKennels ? { store: projekte, kennels: projektKennels, klasseErlaubt: projektKlasse } : undefined,
        );
    };
    const runStartupTests = async (): Promise<void> => {
        if (!shouldRunStartupTests(input.nodeEnv)) {
            console.log(`[StartupTest] uebersprungen (NODE_ENV=${input.nodeEnv}) -- mit RUN_STARTUP_TESTS=1 erzwingbar.`);
            return;
        }
        try {
            await runStartupSuite();
        } catch (err) {
            // Laut scheitern, aber weiterlaufen -- der Dienst ist wichtiger als seine Selbstpruefung.
            console.error('[StartupTest] Suite abgebrochen -- der Dienst laeuft weiter:', err);
        }
    };

    const nodesRouteHandler = new NodesRouteHandler(registry, allBaseDogs, dogStats);
    nodesRouteHandler.registerRoutes(app);
    const readmeRouteHandler = new ReadmeRouteHandler(serverRootDir, plugins);
    readmeRouteHandler.registerRoutes(app);
    // Version und Lebenszeichen (oeffentlich, ohne DB) VOR /api/:subpath; derselbe Versionsblock steht in health_check.
    const serverVersion = new ServerVersion(serverRootDir);
    new HealthRouteHandler(
        serverVersion,
        ServerVersion.modeOf(nodeEnv, input.localMode === true),
        undefined,
        {
            dateien: false,
            ...plugins.funktionen(),
        },
        () => ({ systemKennelFremd: pluginSystemKennels.fremde, pluginAusgefallen: plugins.ausfaelle.map((a) => a.name) }),
    ).registerRoutes(app);

    // Landing-Daten (P4) VOR /api/:subpath — sonst antwortet dort der Controller-404. Keine Bremse.
    // P4b: provenDogs aus denselben Kopfversionen und demselben Dog-Memo wie list_nodes.
    new LandingRouteHandler(kennelListe, kennelStats, {
        listDogMeta,
        listDogsOf,
        dogStats,
    }).registerRoutes(app);
    // Spur K: liefert /kennels gerade den Kennel? Das Signal, mit dem die Angular-App ihre Links auf /kennels zur
    // Vollseiten-Navigation macht — ohne Signal bleibt sie bei ihrer Liste (kein Neuladen im Kreis). VOR /api/:subpath.
    // Je Anfrage: die eigene Liste des Aufrufers (`source: 'user'`), sonst der Status des Defaults (`source: 'default'`).
    app.get(API_ROUTE.kennelListStatus, myPagesRedirect.listStatus(kennelListPage));
    // Key-Store (P4c): /api/keys und /api/keys/:alias — ebenfalls VOR /api/:subpath.
    new KeysRouteHandler(keyStore).registerRoutes(app);
    // Anmeldung als Baustein: /api/anmeldungen und /api/verbindungen/google — ebenfalls VOR /api/:subpath.
    new VerbindungenRouteHandler(anmeldungsKatalog, keyStore, googleVerbindungen, sameOriginGuard, dateiGrenzen).registerRoutes(app);
    // Plugins: /api/<name>… — ebenfalls VOR /api/:subpath.
    // Ohne Plugin nicht montiert: /api/dateien… antwortet dann der Controller-404.
    pluginRouten.registerRoutes(app);
    // Worker eines Projekts: eigener Schluessel je Worker, nie die Anmeldung des Besitzers.
    if (projekte) {
        const worker = new ProjektWorkerDienst(projekte, undefined, (pid) => void projektMelder?.angestossen(pid));
        new ProjektWorkerRouteHandler(worker, sameOriginGuard, serverRootDir).registerRoutes(app);
    }
    // Eigene Seiten: /api/my-pages — ebenfalls VOR /api/:subpath.
    new MyPagesRouteHandler(myPages, sameOriginGuard).registerRoutes(app);
    // Beta (SLOPDOGS_STAGE=beta, Beta-Keys): /api/beta, /api/beta/keys, /api/beta/keys/:id — ebenfalls VOR /api/:subpath.
    new BetaRouteHandler(new BetaKeys(authPrisma as unknown as BetaKeyPrisma)).registerRoutes(app);
    const stage = BetaKeys.stage();
    console.log(
        BetaKeys.required()
            ? '[beta] SLOPDOGS_STAGE=beta, Auth an: jedes Google-Konto braucht einmal einen Beta-Key'
            : `[beta] Stage ${stage || '(keine)'}: Anmeldung ohne Beta-Key${stage === BetaKeys.BETA_STAGE ? ' (Auth aus, lokal)' : ''}`,
    );

    const routeHandler = new ConfigRouteHandler(registry, kennelsStore, kennelStats, dogStats, kennelFavorites, kennelListe);
    // Die Kennel-Liste fragt nur noch /api/kennels: wer fragt (ich) und wohin seine eigene Liste fuehrt (ichListe).
    routeHandler.useKennelListIch(new KennelListIch({ ownListOf: (ctx) => myPagesRedirect.ownListOf(ctx) }));
    routeHandler.registerRoutes(app, '/api');
    // Rechte v2 (P3.5): /api/:subpath/:id/acl, …/acl/transfer, …/freeze, …/unfreeze.
    const aclRouteHandler = new AclRouteHandler(kennelsController, nodesController, authPrisma);
    aclRouteHandler.registerRoutes(app);

    // Die rohe Referenz bleibt erhalten: die Resilienz-Huelle reicht disconnect() nicht durch, und nur der Handler
    // kennt seinen Prune-Timer. Den Speicher selbst schliesst main.ts (er gehoert der Config).
    const storeCacheHandler = new StoreCacheHandler(input.cacheStore, input.tileCache);
    const cacheHandler: ICacheHandler = withResilientCacheInfra(storeCacheHandler);
    const kennelResultStore = new CacheStoreKennelResultStore(input.cacheStore);

    const kennelRunHandler = new KennelRunHandler({
        kennelsController,
        nodesStore,
        baseDogsMap,
        cacheHandler,
        callCounter: input.callCounter,
        runGates,
        verbindungen: googleVerbindungen,
        // Teil 6: Base-Dogs holen ihren API-Schluessel aus dem Key-Store (eigener, sonst Besucher-Freigabe des Besitzers).
        schluessel: new BaseDogSchluessel(keyStore, { sperre: pluginSchluesselSperre, paketVon: (klasse) => packs.packageOf(klasse) }),
        // Teil 8/5: Besucher-Abrufe zaehlen, groesste Datei des Besitzers.
        grenzen: dateiGrenzen,
        // Welche Art der Lead ausliefert (KennelKopf.ausgabe) — geschrieben nur, wenn sie wechselt.
        ausgabe: new KennelAusgabeMerker(kennelsStore),
    });
    eigeneHandLuecke = (config, nutzerId) => kennelRunHandler.eigeneHandLuecke(config, nutzerId);
    shellLauf.verbinde(kennelRunHandler, runGates);
    // Projekt-Dog Phase 6: Lauscher-Laeufe ueber denselben Lauf-Handler und dieselbe Zulassung wie MCP.
    projektLauscher?.verbinde(kennelRunHandler, runGates);
    // Teil 7: die Freigabe-Tabelle im Lauf — nur fuer Dog-Klassen aus einem Paket, das ein registriertes Plugin stellt.
    // Teil 7.9: Schreiben im Lauf — die Ablage des (ersten) Plugins, das eine stellt. Stufe, Freigabe am Kennel,
    // Tageslimit und Log prueft das Tor; schreiben duerfen nur Dog-Klassen aus dem Paket dieses Plugins.
    const ablagePlugin = plugins.eintraege.find((e) => e.ablage !== null) ?? null;
    const ablageTor =
        ablagePlugin && ablagePlugin.ablage
            ? new KennelAblageTor({
                  verbindungen: googleVerbindungen,
                  ablage: ablagePlugin.ablage,
                  grenzen: dateiGrenzen,
                  klasseErlaubt: (klasse) => packs.packageOf(klasse)?.name === ablagePlugin.paket,
              })
            : null;
    // Kennel-Shell: liefert der Lauf von /k/<id> HTML und hat der Kennel Faehigkeiten angemeldet, wird die Antwort zur Shell-Seite
    // des Plugins `shell` (interne Route), die das HTML als srcdoc eines sandboxed Rahmens traegt.
    kennelRunHandler.useShellSeiten(ShellSeitenAnbieter.erzeuge(pluginRouten));
    kennelRunHandler.useLaufErweiterungen({
        freigaben: PluginFreigabenAnbieter.erweiterung(plugins, (dog) => packs.packageOf(dog)),
        ...(ablageTor ? { ablage: (ctx: AblageLaufKontext) => ablageTor.anbieter(ctx) } : {}),
        // Projekt-Dog: ein Projekt im Lauf bekommen nur Dog-Klassen aus dem Paket dogs-projekt.
        ...(projektDienst ? { projekt: projektDienst.laufErweiterung(projektKlasse) } : {}),
    });
    // Ergebnis-Cache P2: jede angefragte TTL wird gegen die Cache-Klasse der Crew geprueft (REST, MCP, Import).
    kennelsController.setResultCacheTtlGate(kennelRunHandler.cacheClasses);
    // Ergebnis-Cache P3: Ablage in der Cache-DB; der Fingerabdruck traegt den Server-Stand (kein Eintrag ueberlebt den
    // Deploy). Jede neue Dog- oder Kennel-Version verwirft das Fingerabdruck-Memo; ein geloeschter Kennel nimmt seine
    // Eintraege mit.
    let serverStamp: string | null = null; // erst beim ersten Lauf — dann stehen alle Dog-Pakete fest
    const resultCache = new KennelResultCache(
        kennelResultStore,
        new KennelFingerprints(kennelRunHandler.cacheClasses, () => (serverStamp ??= JSON.stringify(serverVersion.block()))),
    );
    kennelRunHandler.useResultCache(resultCache);
    input.refIndex.onChange(() => resultCache.fingerprints.invalidate());
    kennelsController.setStatsJanitor({
        forgetKennel: async (lineageId) => {
            await kennelStats.forgetKennel(lineageId);
            await resultCache.forgetKennel(lineageId);
        },
        forgetResults: (lineageId) => resultCache.forgetKennel(lineageId),
    });
    projektKopienVergessen = async (lineageId) => {
        landingPage.forget(lineageId);
        if (lineageId === kennelListPage.kennelId) kennelListPage.forget();
        await resultCache.forgetKennel(lineageId);
    };
    landingPage.useRunner(kennelRunHandler);
    // Spur K: der Fingerabdruck von /kennels = Hash des Kennel-Codes ohne Server-Stand (codeOf: dieselbe Aufloesung wie der
    // Ergebnis-Cache, wenige IN-Abfragen) plus der Server-Stempel, den die Seite dazunimmt. Die letzte Ausgabe liegt dauerhaft
    // im Cache-Speicher; nach einem Deploy kommt sie sofort, der Neuaufbau laeuft im Hintergrund.
    let listServerStamp: string | null = null;
    kennelListPage.use(
        kennelRunHandler,
        {
            code: async (kennelId) => {
                const head = await kennelsController.getById(kennelId);
                // Fehlt der Kennel oder ist er fuer Anonyme gesperrt (privat): Rueckfall, die gemerkte Seite faellt.
                if (!head.ok || !head.data || accessOf(head.data as unknown as AclEntity, { user: null, isSuperUser: false }) === 'none')
                    return null;
                // Cache-Control nach derselben Regel wie /k/<id> (KennelHttpCache): anonymer Lauf, geteilter Scope, Standard-Eingabe.
                // Klasse aus demselben Klassifizierer wie der Ergebnis-Cache (cacheClasses: Urteil je Dog-Version gemerkt).
                const [code, classification] = await Promise.all([
                    resultCache.fingerprints.codeOf(head.data),
                    kennelRunHandler.cacheClasses.classify(head.data),
                ]);
                const cacheControl = KennelHttpCache.forAnonymousPage(ResultCacheTtl.ofKennel(head.data), classification.klasse, true);
                return {
                    kennelVersion: String(head.data.id),
                    server: (listServerStamp ??= KennelListPage.serverStampOf(serverVersion.block())),
                    ...code,
                    cacheControl,
                };
            },
        },
        input.cacheStore,
    );
    // Eine neue Version eines Dogs dieses Kennels: die naechste Anfrage an /kennels prueft im Hintergrund (live anpassbar);
    // eine neue Version des Kennels selbst verwirft die gemerkte Seite.
    input.refIndex.onChange((change) => kennelListPage.markChanged(change));
    // Spur K: ein Maintainer loescht einen Seed-Kennel samt der Dogs, die sonst niemand nutzt (Quelle: Referenzindex);
    // der naechste Start seedet ihn neu. Danach faellt sein Memo sofort: / zeigt den Fallback, /kennels die Angular-Liste.
    const seededKennelDelete = new SeededKennelDelete(
        {
            kennelDogIds: async (kennelId) => {
                const head = await kennelsController.getById(kennelId);
                return head.ok && head.data ? (head.data.dogIds ?? []) : null;
            },
            lineageOf: async (ref) => {
                const normalized = await input.refIndex.normalize(ref);
                return normalized.toKey.startsWith(BASE_DOG_PREFIX) ? null : normalized.toKey;
            },
            dogHeads: listDogsOf,
            referencesTo: async (lineageIds) => (input.refIndex.isRebuilding ? null : input.refIndex.referencesTo(lineageIds)),
            deleteKennel: async (kennelId) => (await kennelsController.deleteRef(kennelId)).ok,
            deleteDog: async (lineageId) => (await nodesController.deleteRef(lineageId)).ok,
            rememberKept: (kennelId, dogs) => seedKeptDogs.remember(kennelId, dogs),
            afterDelete: (kennelId) => {
                landingPage.forget(kennelId);
                if (kennelId === kennelListPage.kennelId) kennelListPage.forget();
                void landingDogLock.refresh();
            },
        },
        (kennelId) => LandingKennels.isSeeded(kennelId),
    );
    routeHandler.useSeededKennelDelete(seededKennelDelete);
    // Spur K: Reseed beim Start (--reseed, neue SLOPDOGS_RESEED-Marke) — derselbe Loeschweg, danach der normale Seed.
    const seedReseed = new SeedReseed({
        targets: [
            { kennelId: SLOPDOGS_LANDING_KENNEL_ID, label: 'landing', seed: () => seedSlopdogsLandingKennel(nodesStore, kennelsStore) },
            { kennelId: SLOPDOGS_KENNELS_KENNEL_ID, label: 'kennels', seed: () => seedSlopdogsKennelsKennel(nodesStore, kennelsStore) },
        ],
        deleteSeeded: (kennelId) => seededKennelDelete.delete(kennelId),
        marks: new SeedReseedMarks(kennelsStore),
        afterReseed: () => {
            landingPage.forget(SLOPDOGS_LANDING_KENNEL_ID);
            // Die gemerkte Seite bleibt bis zum neuen Lauf (vor listen(): warmPages zeigt sie und baut im Hintergrund neu).
            kennelListPage.markChanged();
            void landingDogLock.refresh();
        },
    });
    const kennelSwaggerHandler = new KennelSwaggerHandler(kennelRunHandler, nodesStore);
    const kennelBundleHandler = new KennelBundleHandler(kennelRunHandler, kennelsController, nodesStore, baseDogsMap);

    // Abhaengigkeits-Klassen -> blanke Namen. Pacts tragen ihren wahren Namen am Konstruktor
    // (createPact setzt ihn per defineProperty), Dog-Klassen ohnehin -- es muss also nichts
    // instanziiert werden und nichts kann dabei werfen.
    const dependencyNames = (list: unknown): string[] => {
        if (!Array.isArray(list)) return [];
        const out: string[] = [];
        for (const dep of list) {
            const depName = (dep as any)?.name;
            if (typeof depName === 'string' && depName) out.push(depName);
        }
        return out;
    };

    // Der Vertrag muss mit: ohne parentsRequired/-Optional sieht ein Agent zwar die Namen der
    // Hunde, kann sie aber nicht verdrahten (frueher standen hier hartcodiert leere Arrays).
    // Das Paket (`pack`, P6) haengt an der Klasse — hier, solange die echte Instanz noch da ist;
    // list_nodes sieht danach nur noch das flache Objekt (dieselbe Ableitung wie GET /api/nodes).
    // Teil 6: welche API-Schluessel ein Base-Dog verlangt (static anmeldung, art apiKey) — fuer list_nodes und den Werkzeugkasten.
    const schluesselVon = (dog: object): Array<{ alias: string; domains: string[] }> =>
        anmeldungenOf(dog).flatMap((a) => (a.art === 'apiKey' ? [{ alias: a.alias, domains: [...a.domains] }] : []));
    const baseDogsList: BaseDogInfo[] = allBaseDogs.map((dog) => {
        // Infrastruktur-Dogs tragen ihre Verdrahtungs-Anweisung als statisches Feld an der
        // Klasse (siehe WebSocketChannelRetriever.mcpGuidance). Von dort reist sie bis in
        // list_nodes und in den initialize-Brief -- eine Quelle, kein zweiter Ort zum Verrotten.
        const guidance = (dog as any)?.constructor?.mcpGuidance;
        const pkg = packs.packageOf(dog);
        const pack = pkg?.pack;
        return {
            id: 'base:' + dog.name,
            name: dog.name,
            description: dog.description,
            type: 'BaseDog' as const,
            icon: dog.icon,
            parentsRequired: dependencyNames((dog as any).required),
            parentsOptional: dependencyNames((dog as any).optional),
            ...(typeof guidance === 'string' && guidance ? { guidance } : {}),
            ...(schluesselVon(dog).length > 0 ? { schluessel: schluesselVon(dog) } : {}),
            ...(pack ? { pack } : {}),
            // P2.5: npm-Name und Version des Pakets, aus dessen package.json (auch unter node_modules).
            ...(pkg ? { packageName: pkg.name, packageVersion: pkg.version } : {}),
        };
    });
    registerBaseDogPackages(allBaseDogs.map((dog) => [dog.name, packs.packageOf(dog)] as [string, DogPackage | null]));

    // Pacts leben NUR in baseDogsMap, nie in allBaseDogs -- ohne sie kann ein Agent nicht
    // erkennen, welcher Vertrag hinter einem parentsRequired-Eintrag steckt und wie er zu
    // erfuellen ist. Deshalb wandern sie hier mit in die Entdeckungs-Liste.
    const knownBaseDogNames = new Set(baseDogsList.map((b) => b.name));
    const pactPackages: Array<DogPackage | null> = [];
    for (const [dogName, DogClass] of baseDogsMap.entries()) {
        if (knownBaseDogNames.has(dogName)) continue;
        if ((DogClass as any)?.__isPact !== true) continue;
        const typeDef = (DogClass as any).__pactReturnTypeDef ?? (DogClass as any).__pactSourceTypeName;
        const shape = typeof typeDef === 'string' && typeDef ? ` Expected shape: ${typeDef}` : '';
        const pactPkg = packs.packageOf(DogClass);
        pactPackages.push(pactPkg);
        baseDogsList.push({
            id: 'base:' + dogName,
            name: dogName,
            description: `Pact -- a contract, not a data source. Fulfil it with a MimicDog (dogs[].imitates) or a dog that provides it.${shape}`,
            type: 'BaseDog' as const,
            parentsRequired: [],
            parentsOptional: [],
            isPact: true,
            ...(typeof typeDef === 'string' && typeDef ? { pactTypeDef: typeDef } : {}),
            ...(pactPkg ? { packageName: pactPkg.name, packageVersion: pactPkg.version } : {}),
        });
    }
    registerPactPackages(pactPackages);
    const snapshotCache = new KennelSnapshotCache();
    const toolDeps = {
        kennelsController,
        nodesController,
        kennelRunHandler,
        kennelsStore,
        nodesStore,
        prisma: authPrisma,
        baseDogsList,
        projectRoot: serverRootDir,
        snapshotCache,
        kennelStats,
        kennelListe,
        callCounter: input.callCounter,
        dogStats,
        keyStore,
        anmeldungen: { katalog: anmeldungsKatalog, google: googleVerbindungen, grenzen: dateiGrenzen },
        plugins,
        myPages,
        runGates,
        seededKennelDelete,
        serverVersion,
    };
    app.use('/mcp', createMcpRouter(toolDeps));
    app.use('/actions', createActionsRouter(toolDeps));

    kennelSwaggerHandler.registerRoutes(app);
    kennelBundleHandler.registerRoutes(app);
    kennelRunHandler.registerRoutes(app);
    // Sterne (P4): /api/kennels/:id/rating — anderes Literal als /versions und /run, keine Kollision.
    new KennelRatingHandler(kennelsController, kennelStats).registerRoutes(app);
    // Favoriten (Spur U): /api/kennels/:id/favorite — eigenes Literal, keine Kollision.
    // C8: nach PUT/DELETE zeigt das Shell-Menue den Favoriten sofort (die gemerkte Auskunft des Nutzers faellt weg).
    new KennelFavoriteHandler(kennelsController, kennelFavorites, (lineageId, nutzerId) =>
        shellAuskunft.vergiss(lineageId, nutzerId),
    ).registerRoutes(app);
    // Ergebnis-Cache (P4): /api/kennels/:id/result-cache — eigenes Literal, keine Kollision.
    new KennelResultCacheHandler(kennelsController, kennelRunHandler, kennelStats).registerRoutes(app);
    // 0.12.0: der Brief einer Kennel-Version (task + Notizen), Rechte vom Kopf der Lineage.
    new KennelBriefHandler(kennelsController).registerRoutes(app);

    frontBinder.afterKennelRoutes(app, frontCtx);

    // Speicher-Heartbeat: Grundstand im Log, nur bei Bewegung oder nach langer Stille (siehe memoryLog.ts).
    startMemoryHeartbeat();

    // Jeder Disconnect fuer sich gekapselt: ein sterbender Pool darf den naechsten
    // nicht mit in die Tiefe ziehen. Geliehene Store-Clients bleiben verbunden (release trennt nur eigene).
    const disconnect = async (): Promise<void> => {
        // Zuerst der Melder (Timer weg, laufende Lauscher-Laeufe abgebrochen): er schreibt noch in die Projekt-Ablage, die
        // main.ts erst danach mit dem Store trennt.
        await projektMelder?.schliesse().catch(() => undefined);
        await Promise.allSettled([storeCacheHandler.disconnect(), authLease.release()]);
    };

    const reseed = (trigger: ReseedTrigger | null): Promise<ReseedOutcome> => seedReseed.run(trigger);

    const startePlugins = (): void => {
        plugins.starte();
        // Projekt-Dog Phase 6: was vor dem Neustart liegen blieb, meldet der Melder jetzt (nicht abgewartet, wirft nie). Hier und
        // nicht beim Aufbau: die Startup-Suite bootet ohne startePlugins und bekommt so keine Lauscher-Laeufe dazwischen.
        if (projektMelder) void projektMelder.startRunde();
    };
    const warmPages = (): Promise<void> => kennelListPage.warm();
    // Projekte eines geloeschten Kontos bleiben bewusst stehen: Projektdaten verschwinden nur ueber „Delete project“
    // (ProjektDienst.loeschen), nie nebenbei.
    const vergissNutzer = async (nutzerId: string): Promise<void> => {
        await plugins.vergissNutzer(nutzerId);
        await dateiGrenzen
            .vergissNutzer(nutzerId)
            .catch((err) => console.warn(`[datei-grenzen] vergissNutzer: ${(err as Error)?.message ?? err}`));
    };

    return {
        app,
        serveBuiltAngular,
        runStartupTests,
        runStartupSuite,
        disconnect,
        keyStore,
        pluginSchluesselSperre,
        networkBoundary,
        reseed,
        startePlugins,
        vergissNutzer,
        warmPages,
    };
}

async function upsertLocalUser(
    prisma: ReturnType<typeof createPrismaAuthClient>,
): Promise<{ id: string; email: string; name: string | null }> {
    const { id, email, name, googleSub } = LOCAL_USER;
    return prisma.user.upsert({
        where: { id },
        create: { id, email, name, googleSub },
        update: {},
        select: { id: true, email: true, name: true },
    });
}
