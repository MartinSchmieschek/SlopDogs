/**
 * ~~~ HEAVY REQUEST LIMITER — die HTTP-Seite der Lauf-Zulassung ~~~
 *
 * Body-Limits (express.json) deckeln, was HEREIN kommt. Sie sagen nichts darueber,
 * wie viele teure Antworten der Prozess GLEICHZEITIG baut — und genau dort entsteht
 * die Speicherspitze: ein Kennel-Run oder ein Listen-Endpunkt haelt waehrend seiner
 * Laufzeit Zeilen, geparste Configs und Ergebnisse im Heap.
 *
 * Diese Klasse haengt einen Topf (RunAdmission, siehe runAdmission.ts) vor bestimmte Pfade:
 *   - frei -> sofort durch; belegt -> FIFO-Schlange, die Anfrage WARTET und kommt seriell dran;
 *   - abgewiesen wird nur bei voller Schlange (sofort 503) oder nach dem langen Wartebudget (503);
 *   - fuer Kennel-LAEUFE (sourcePaths) gilt zusaetzlich die Sperre je Quelle (429 + Retry-After).
 *
 * Der Platz haengt am Leben der Verbindung, ab dem Einreihen: 'close' wird SOFORT beim Einreihen
 * abonniert. Legt ein Wartender auf, verlaesst er die Schlange und erbt nie einen Platz; legt ein
 * Zugelassener auf oder ist die Antwort fertig ('finish'), geht der Platz genau einmal zurueck.
 * Frueher hingen die Listener erst nach dem Durchlassen — ein in der Schlange Aufgelegter erbte
 * spaeter den Platz, antwortete ins Leere (kein 'finish', 'close' schon vorbei) und gab ihn nie zurueck.
 * Die Zulassung im Handler (`admitLease`, Review B2) haelt den Platz dagegen bis zum Ende des LAUFS: ein Aufgelegter, dessen
 * Lauf weiterlaeuft, behaelt ihn, bis der Handler den Lease zurueckgibt (Notbremse: `LEASE_NOTFRIST_NACH_CLOSE_MS`).
 *
 * Zwei Instanzen, zwei Toepfe: `heavy()` fuer UI-Listen und Runs der Werkstatt,
 * `publicRuns()` fuer oeffentliche Kennel-Laeufe. Getrennt, damit die UI nicht hinter einer Besucherwelle wartet.
 *
 * Ergebnis-Cache (0.4.0, E7/D3): `/k/:id` und `/api/kennels/:id/execute` haengen NICHT mehr an der Middleware. Ihr
 * Handler schlaegt erst im Cache nach; ein Treffer kostet keinen Lauf-Platz und kein Lauf-Token, nur das eigene
 * Treffer-Budget (`admitCacheHit`). Erst ein Fehlschlag fragt — mit denselben Toepfen und derselben Sperre je Quelle
 * wie bisher — `admit()` im Handler. Datei-Laeufe (Teil 7, B2) laesst der Handler in ihren eigenen Topf `datei` und ihre
 * eigene Sperre je Quelle zu (RunGates.dateiRuns/dateiSources) — an keiner Middleware.
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import { AdmissionDenial, RunAdmission, RunGates, RunSource, SourceRunGate, positiveIntFromEnv } from './runAdmission';

/** Default-Wartebudget der Schlangen: lang — warten und seriell weiterlaufen statt abweisen. */
const DEFAULT_QUEUE_TIMEOUT_MS = 120_000;
/** Default-Obergrenze der Schlangen; darueber sofort 503. */
const DEFAULT_QUEUE_MAX = 50;

export interface HeavyRequestLimiterOptions {
    /** Fuer Log und Statistik: 'heavy' | 'public'. */
    name: string;
    /** Getestet gegen req.path. */
    paths: readonly RegExp[];
    /** Gebremste Methoden; ohne Angabe alle. */
    methods?: readonly string[];
    maxConcurrent: number;
    queueTimeoutMs: number;
    /** Obergrenze der Schlange (Default 50). */
    queueMax?: number;
    /** Pfade, fuer die zusaetzlich die Sperre je Quelle gilt (Kennel-Laeufe). Ohne Angabe: keine. */
    sourcePaths?: readonly RegExp[];
    /** Die Sperre je Quelle (geteilt mit MCP). Ohne Angabe: keine. */
    sourceGate?: SourceRunGate | null;
    /** Ein vorhandener Topf (geteilt mit MCP); ohne Angabe baut die Klasse ihren eigenen. */
    admission?: RunAdmission;
}

export class HeavyRequestLimiter {
    /**
     * Die teuren Pfade: Kennel-Run (fuehrt die ganze Meute aus) und die beiden
     * Listen-Endpunkte (ziehen eine Typ-Partition und parsen sie).
     */
    private static readonly HEAVY_PATHS: readonly RegExp[] = [
        /^\/api\/kennels\/?$/,
        /^\/api\/nodes\/?$/,
        /^\/api\/kennels\/[^/]+\/run\/?$/,
    ];

    /** Darunter die Kennel-LAEUFE — nur sie zaehlen gegen die Sperre je Quelle, die UI-Listen nicht. */
    private static readonly HEAVY_RUN_PATHS: readonly RegExp[] = [/^\/api\/kennels\/[^/]+\/run\/?$/];

    /**
     * Die oeffentlichen Laeufe an der Middleware: nur noch die Spec-Erzeugung `/k/:id/openapi.json` (nie aus dem Cache,
     * D8). `/k/:id` laesst sein Handler zu (nach dem Nachschlagen). `/k/:id/docs` liefert nur statisches HTML.
     */
    private static readonly PUBLIC_PATHS: readonly RegExp[] = [/^\/k\/[^/]+\/openapi\.json\/?$/];

    /** UI-Listen und Runs der Werkstatt. Mit `gates` teilt die Schleuse Topf und Quellen-Sperre mit MCP. */
    public static heavy(gates?: RunGates): HeavyRequestLimiter {
        return new HeavyRequestLimiter({
            name: 'heavy',
            paths: HeavyRequestLimiter.HEAVY_PATHS,
            maxConcurrent: positiveIntFromEnv('MAX_CONCURRENT_HEAVY_REQUESTS', 8),
            queueTimeoutMs: positiveIntFromEnv('HEAVY_REQUEST_QUEUE_TIMEOUT_MS', DEFAULT_QUEUE_TIMEOUT_MS),
            queueMax: positiveIntFromEnv('HEAVY_REQUEST_QUEUE_MAX', DEFAULT_QUEUE_MAX),
            sourcePaths: HeavyRequestLimiter.HEAVY_RUN_PATHS,
            sourceGate: gates?.sources ?? null,
            admission: gates?.heavy,
        });
    }

    /** Oeffentliche Kennel-Laeufe. HEAD bleibt ungebremst — er fuehrt keinen Lauf aus. */
    public static publicRuns(gates?: RunGates): HeavyRequestLimiter {
        return new HeavyRequestLimiter({
            name: 'public',
            paths: HeavyRequestLimiter.PUBLIC_PATHS,
            methods: ['GET', 'POST'],
            maxConcurrent: positiveIntFromEnv('MAX_CONCURRENT_PUBLIC_RUNS', 4),
            queueTimeoutMs: positiveIntFromEnv('PUBLIC_RUN_QUEUE_TIMEOUT_MS', DEFAULT_QUEUE_TIMEOUT_MS),
            queueMax: positiveIntFromEnv('PUBLIC_RUN_QUEUE_MAX', DEFAULT_QUEUE_MAX),
            sourcePaths: HeavyRequestLimiter.PUBLIC_PATHS,
            sourceGate: gates?.sources ?? null,
            admission: gates?.publicRuns,
        });
    }

    private readonly paths: readonly RegExp[];
    /** Grossgeschriebene Methoden; null = alle. */
    private readonly methods: ReadonlySet<string> | null;
    private readonly sourcePaths: readonly RegExp[];
    private readonly sourceGate: SourceRunGate | null;
    readonly admission: RunAdmission;

    constructor(options: HeavyRequestLimiterOptions) {
        this.paths = options.paths;
        this.methods = options.methods ? new Set(options.methods.map((m) => m.toUpperCase())) : null;
        this.sourcePaths = options.sourcePaths ?? [];
        this.sourceGate = options.sourceGate ?? null;
        this.admission =
            options.admission ??
            new RunAdmission({
                name: options.name,
                maxConcurrent: options.maxConcurrent,
                queueTimeoutMs: options.queueTimeoutMs,
                queueMax: options.queueMax ?? DEFAULT_QUEUE_MAX,
            });
    }

    /**
     * Haengt die Schleuse in die App. Muss VOR den Route-Handlern montiert werden —
     * Express laeuft die Middleware in Montage-Reihenfolge.
     */
    public applyTo(app: Application): void {
        app.use(this.middleware());
    }

    private middleware(): RequestHandler {
        return (req, res, next) => {
            if (!this.isHeavy(req.path, req.method)) {
                next();
                return;
            }
            // Schon weg (aufgelegt waehrend Session/Auth-Middleware): niemand hoert zu, kein Platz.
            if (HeavyRequestLimiter.isGone(res)) return;

            const sourceKey = this.isSourceLimited(req.path) ? RunSource.ofRequest(req as Request) : null;
            const pending = this.admission.request(sourceKey, this.sourceGate);

            // Ab JETZT haengt der Platz an der Verbindung: wartend -> raus aus der Schlange,
            // zugelassen -> Platz zurueck. close() ist idempotent, 'finish' und 'close' duerfen beide feuern.
            const done = (): void => pending.close();
            res.once('close', done);
            res.once('finish', done);

            void pending.outcome.then((outcome) => {
                if (!outcome.granted) {
                    if (outcome.denial.reason === 'cancelled' || HeavyRequestLimiter.isGone(res)) return;
                    HeavyRequestLimiter.sendDenial(res, outcome.denial);
                    return;
                }
                if (HeavyRequestLimiter.isGone(res)) {
                    pending.close();
                    return;
                }
                next();
            });
        };
    }

    /**
     * Trifft die Schleuse diesen Request? Ohne `method` zaehlt nur der Pfad.
     * Oeffentlich fuer den StartupTest.
     */
    public isHeavy(path: string, method?: string): boolean {
        if (this.methods && method !== undefined && !this.methods.has(method.toUpperCase())) return false;
        return this.paths.some((pattern) => pattern.test(path));
    }

    /** Gilt fuer diesen Pfad die Sperre je Quelle? Oeffentlich fuer den StartupTest. */
    public isSourceLimited(path: string): boolean {
        return this.sourceGate !== null && this.sourcePaths.some((pattern) => pattern.test(path));
    }

    /**
     * Notbremse fuer einen vergessenen Lease (B2): legt der Aufrufer auf, waehrend sein Lauf noch laeuft, bleibt der Platz
     * belegt, bis der Halter ihn zurueckgibt — spaetestens aber nach dieser Frist (mit Fehlerzeile). Ohne sie waere ein
     * Halter, der die Rueckgabe vergisst, ein dauerhaft toter Platz (bei 1 Platz: /k/ bis zum Neustart tot). 120 s =
     * das lange Wartebudget der Schlangen; laenger laeuft kein ordentlicher Lauf (Datei-Altbestand: 60 s Gesamtfrist).
     */
    static readonly LEASE_NOTFRIST_NACH_CLOSE_MS = 120_000;

    /**
     * Zulassung im Handler — dieselbe Regel wie die Middleware (Topf, Schlange, Sperre je Quelle), nur spaeter: nach dem
     * Nachschlagen im Ergebnis-Cache. Der Platz geht zurueck wie bei `admitLease` — wer `admit` nutzt, gibt ihn also nur
     * mit 'finish' (fertige Antwort) oder der Notbremse zurueck; neue Aufrufer nehmen `admitLease` und geben im finally
     * zurueck. true = der Lauf darf starten; false = abgewiesen, die Antwort ist schon geschrieben (oder der Aufrufer ist weg).
     */
    public static async admit(req: Request, res: Response, admission: RunAdmission, sourceGate: SourceRunGate | null): Promise<boolean> {
        return (await HeavyRequestLimiter.admitLease(req, res, admission, sourceGate)) !== null;
    }

    /**
     * Wie `admit`, liefert aber die Rueckgabe des Platzes (den Lease). Der Halter gibt ihn zurueck, sobald sein Lauf
     * endet — im finally um den Lauf, und gern frueher: etwa wenn der Lauf fertig ist und nur noch eine Datei geladen und
     * hinausgestroemt wird (Teil 7, B2: eine langsame Quelle oder ein langsamer Download hielte sonst einen Lauf-Platz und
     * die Gleichzeitigkeit seiner Quelle). Das Lauf-Kontingent (Token je Quelle) ist beim Zulassen abgebucht und bleibt es.
     * Idempotent. null = abgewiesen bzw. weg.
     *
     * Wann der Platz zurueckgeht (Review B2):
     *   - wartend aufgelegt: sofort raus aus der Schlange (kein Platz geerbt, Pass der Quelle zurueck);
     *   - zugelassen, aber noch nicht beim Halter (aufgelegt zwischen Zulassung und Rueckgabe): sofort;
     *   - 'finish' (Antwort fertig): sofort — danach laeuft nichts mehr, was den Platz braucht;
     *   - beim Halter, und der Aufrufer legt auf ('close' ohne fertige Antwort): NICHT — sein Lauf laeuft weiter und haelt
     *     Speicher und Quelle. Frueher gab 'close' hier frei: wer immer wieder auflegte, liess je Quelle beliebig viele
     *     Laeufe gleichzeitig laufen (im Datei-Topf bis zum Stoss von 60, je bis 25 MB im Altbestand). Jetzt geht der
     *     Platz mit dem Ende des Laufs zurueck (Aufruf des Leases), spaetestens nach `LEASE_NOTFRIST_NACH_CLOSE_MS`.
     */
    public static async admitLease(
        req: Request,
        res: Response,
        admission: RunAdmission,
        sourceGate: SourceRunGate | null,
    ): Promise<(() => void) | null> {
        if (HeavyRequestLimiter.isGone(res)) return null;
        const pending = admission.request(sourceGate ? RunSource.ofRequest(req) : null, sourceGate);
        let beimHalter = false;
        let notbremse: ReturnType<typeof setTimeout> | null = null;
        const zurueck = (): void => {
            if (notbremse) clearTimeout(notbremse);
            notbremse = null;
            pending.close();
        };
        const aufgelegt = (): void => {
            // Wartend oder noch nicht beim Halter, oder die Antwort ist fertig: niemand braucht den Platz mehr.
            if (!beimHalter || res.writableFinished || pending.isClosed) {
                zurueck();
                return;
            }
            // Der Lauf laeuft weiter: der Platz bleibt, bis der Halter ihn zurueckgibt — oder die Notbremse greift.
            notbremse = setTimeout(() => {
                if (pending.isClosed) return;
                console.error(
                    `[HeavyRequestLimiter:${admission.name}] Lease ${HeavyRequestLimiter.LEASE_NOTFRIST_NACH_CLOSE_MS} ms nach dem Auflegen nicht zurueckgegeben — Notbremse gibt den Platz frei`,
                );
                zurueck();
            }, HeavyRequestLimiter.LEASE_NOTFRIST_NACH_CLOSE_MS);
            notbremse.unref?.();
        };
        res.once('close', aufgelegt);
        res.once('finish', zurueck);
        const outcome = await pending.outcome;
        if (!outcome.granted) {
            if (outcome.denial.reason !== 'cancelled' && !HeavyRequestLimiter.isGone(res))
                HeavyRequestLimiter.sendDenial(res, outcome.denial);
            return null;
        }
        if (HeavyRequestLimiter.isGone(res)) {
            zurueck();
            return null;
        }
        beimHalter = true;
        return zurueck;
    }

    /**
     * Ein Cache-Treffer gegen das eigene Budget je Quelle (E7): kein Lauf-Platz, kein Lauf-Token. false = 429 ist
     * geschrieben. Der Pass geht mit der Antwort zurueck.
     */
    public static admitCacheHit(req: Request, res: Response, gate: SourceRunGate): boolean {
        const entered = gate.enter(RunSource.ofRequest(req));
        if (!entered.ok) {
            HeavyRequestLimiter.sendDenial(res, entered.denial);
            return false;
        }
        const leave = (): void => entered.pass.leave();
        res.once('close', leave);
        res.once('finish', leave);
        return true;
    }

    /** Antwort zerstoert oder geschlossen — dann schreibt niemand mehr hinein. */
    private static isGone(res: Response): boolean {
        return Boolean((res as any).destroyed || (res as any).closed || (res as any).writableEnded);
    }

    private static sendDenial(res: Response, denial: AdmissionDenial): void {
        if (denial.retryAfterSec > 0) res.setHeader('Retry-After', String(denial.retryAfterSec));
        res.status(denial.status).json(denial.toBody());
    }
}
