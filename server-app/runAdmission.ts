/**
 * ~~~ RUN ADMISSION — Zulassung fuer Kennel-Laeufe: Schleuse je Topf + Sperre je Quelle ~~~
 *
 * Zwei Fragen, zwei Klassen:
 *
 *   RunAdmission    — "Ist im Topf ein Platz frei?" Ein Topf laesst `maxConcurrent` gleichzeitig durch,
 *                     der Rest wartet in einer FIFO-Schlange und kommt SERIELL dran. Abgewiesen wird nur,
 *                     wenn die Schlange voll ist (`queueMax`, sofort 503) oder das lange Wartebudget
 *                     (`queueTimeoutMs`) reisst (503). Wer in der Schlange auflegt, verlaesst sie sofort und
 *                     erbt nie einen Platz — frueher erbte der Tote den Platz, antwortete ins Leere und gab
 *                     ihn nie zurueck (bei 1 Platz war /k/ bis zum Neustart tot).
 *
 *   SourceRunGate   — "Darf DIESE Quelle jetzt noch einen Lauf starten?" (Polling-Blocker). Je Quelle
 *                     (angemeldet: `user:<id>`, anonym: Client-IP) hoechstens `maxInflight` Laeufe
 *                     gleichzeitig (aktiv + wartend) und ein Token-Bucket (`perMinute`, `burst`). Darueber
 *                     sofort 429 + Retry-After. Ein Aufrufer kann so nie die ganze Schlange fuellen.
 *                     Der Zustand je Quelle ist begrenzt und wird geraeumt — sonst waere der Blocker selbst
 *                     das naechste Speicherleck.
 *
 * RunGates buendelt die Toepfe (heavy, public, datei) und zwei Sperren je Quelle. Jeder Lauf wird genau einmal
 * zugelassen: ein Topf, eine Sperre, ein Token. Die normalen Laeufe aller Wege (/k/, /k/:id/openapi.json,
 * /api/kennels/:id/run und /execute, MCP) teilen sich EINE Sperre je Quelle (`sources`) — wer ueber mehrere Wege zugleich
 * laeuft, hat dort trotzdem nur `maxInflight` gleichzeitig und einen Token-Bucket, nicht einen je Weg.
 *
 * Datei-Laeufe (Teil 7, B2: /k/ eines Kennels aus Datei-Lead plus hoechstens QueryRetriever/BodyRetriever) zaehlen NICHT
 * dort, sondern in ihrem eigenen kleinen Topf (`dateiRuns`) und ihrer eigenen Sperre je Quelle (`dateiSources`): eine
 * Bilderseite oder ein <video> mit Range-Anfragen ruft dieselbe Datei-Adresse in kurzer Folge mehrfach ab. Auch dort
 * zaehlt jeder Abruf als Lauf (Token, Statistik). Ein Aufrufer hat also zwei getrennte Budgets: ausgeschoepfte normale
 * Laeufe sperren seine Dateien nicht, und umgekehrt. Treffer des Ergebnis-Caches haben ein drittes (`cacheHits`).
 * Die Datei-Sperre weist Gleichzeitigkeit nicht sofort ab: was ueber `maxInflight` hinausgeht, wartet kurz in einer
 * Schlange je Quelle (`wartenMax`, `wartenMs`) — eine Bildergalerie laedt im Browser 6+ Bilder parallel; 429 gibt es erst,
 * wenn diese Schlange oder ihre Wartezeit ueberlaeuft. Wartende halten keinen Lauf und keinen Topf-Platz.
 */

import { ipKeyGenerator } from 'express-rate-limit';
import type { AuthCtx } from '../mcp/auth/middleware';

/** Liest einen positiven Integer aus der Umgebung; alles andere faellt auf den Default. */
export function positiveIntFromEnv(name: string, fallback: number): number {
    const parsed = Number.parseInt((process.env[name] || '').trim(), 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// --- Ablehnungen ---

export type AdmissionDenialReason = 'queue_full' | 'queue_timeout' | 'source_concurrency' | 'source_rate' | 'cancelled';

/** Eine Ablehnung — Status, Wartezeit und ein englischer Text fuer den Client. */
export class AdmissionDenial {
    /** Vorschlag fuer Retry-After, wenn die Schlange voll ist: kurz, die Schlange bewegt sich. */
    static readonly QUEUE_FULL_RETRY_AFTER_S = 10;
    /** Vorschlag fuer Retry-After, wenn die Quelle schon genug laufen hat. */
    static readonly SOURCE_BUSY_RETRY_AFTER_S = 5;

    private constructor(
        public readonly status: 429 | 503 | 499,
        public readonly reason: AdmissionDenialReason,
        public readonly retryAfterSec: number,
        public readonly message: string,
    ) {}

    static queueFull(): AdmissionDenial {
        return new AdmissionDenial(
            503,
            'queue_full',
            AdmissionDenial.QUEUE_FULL_RETRY_AFTER_S,
            'Server busy: the run queue is full. Retry shortly.',
        );
    }

    static queueTimeout(queueTimeoutMs: number): AdmissionDenial {
        const seconds = Math.ceil(queueTimeoutMs / 1000);
        return new AdmissionDenial(
            503,
            'queue_timeout',
            AdmissionDenial.QUEUE_FULL_RETRY_AFTER_S,
            `Server busy: no free run slot within ${seconds} s. Retry shortly.`,
        );
    }

    static sourceConcurrency(maxInflight: number): AdmissionDenial {
        return new AdmissionDenial(
            429,
            'source_concurrency',
            AdmissionDenial.SOURCE_BUSY_RETRY_AFTER_S,
            `Too many concurrent runs from your client (max ${maxInflight}). Wait for your running request to finish.`,
        );
    }

    static sourceRate(perMinute: number, retryAfterSec: number): AdmissionDenial {
        return new AdmissionDenial(
            429,
            'source_rate',
            Math.max(1, retryAfterSec),
            `Too many runs from your client: limit ${perMinute} per minute.`,
        );
    }

    /** Der Aufrufer hat selbst aufgelegt — niemand bekommt eine Antwort. */
    static cancelled(): AdmissionDenial {
        return new AdmissionDenial(499, 'cancelled', 0, 'Request closed by the client while waiting.');
    }

    /** JSON-Rumpf der HTTP-Antwort. */
    toBody(): { error: string; reason: AdmissionDenialReason; message: string } {
        return {
            error: this.status === 429 ? 'too_many_requests' : 'server_busy',
            reason: this.reason,
            message: this.message,
        };
    }
}

// --- Sperre je Quelle ---

export interface SourceRunGateOptions {
    /** Aktive + wartende Laeufe je Quelle. */
    maxInflight: number;
    /** Nachfuellrate des Token-Buckets. */
    perMinute: number;
    /** Fassungsvermoegen des Buckets (Stoss). */
    burst: number;
    /** Obergrenze fuer gleichzeitig verfolgte Quellen. */
    maxTrackedSources?: number;
    /**
     * Schlange je Quelle ueber `maxInflight` hinaus (Default 0 = sofort 429). Wer dort steht, hat sein Token schon
     * genommen (er zaehlt wie jeder Lauf), haelt aber keinen Lauf: die Gleichzeitigkeit bleibt `maxInflight`.
     */
    wartenMax?: number;
    /** Hoechste Wartezeit in der Schlange je Quelle; danach 429 source_concurrency. */
    wartenMs?: number;
    /** Uhr — austauschbar fuer Tests. */
    now?: () => number;
}

/** Ein Wartender in der Schlange einer Quelle: bekommt einen Pass, sobald ein Lauf derselben Quelle endet. */
interface QuellWartender {
    gewaehrt: (pass: SourcePass) => void;
    abgelehnt: (denial: AdmissionDenial) => void;
    timer: ReturnType<typeof setTimeout>;
}

/** Zustand einer Quelle: laufende Laeufe, ihre Schlange und ein Token-Bucket mit lazy Nachfuellung. */
class SourceState {
    inflight = 0;
    readonly warten: QuellWartender[] = [];
    private tokens: number;
    private refilledAt: number;

    constructor(
        private readonly burst: number,
        private readonly perMs: number,
        now: number,
    ) {
        this.tokens = burst;
        this.refilledAt = now;
    }

    private refill(now: number): void {
        if (now <= this.refilledAt) return;
        this.tokens = Math.min(this.burst, this.tokens + (now - this.refilledAt) * this.perMs);
        this.refilledAt = now;
    }

    /** Nimmt ein Token oder nennt die Sekunden bis zum naechsten. */
    take(now: number): { ok: true } | { ok: false; retryAfterSec: number } {
        this.refill(now);
        if (this.tokens >= 1) {
            this.tokens -= 1;
            return { ok: true };
        }
        const missingMs = (1 - this.tokens) / this.perMs;
        return { ok: false, retryAfterSec: Math.ceil(missingMs / 1000) };
    }

    /** Nichts laeuft und der Bucket ist voll: der Eintrag traegt keine Information mehr. */
    isIdle(now: number): boolean {
        this.refill(now);
        return this.inflight === 0 && this.warten.length === 0 && this.tokens >= this.burst;
    }
}

/** Ein zugelassener Lauf einer Quelle. `leave()` genau einmal. */
export class SourcePass {
    private left = false;

    constructor(private readonly onLeave: () => void) {}

    leave(): void {
        if (this.left) return;
        this.left = true;
        this.onLeave();
    }

    static readonly NONE = new SourcePass(() => undefined);
}

export interface SourceRunGateStats {
    trackedSources: number;
    maxInflight: number;
    wartenMax: number;
    wartenMs: number;
    /** Gerade in den Schlangen je Quelle. */
    waiting: number;
    perMinute: number;
    burst: number;
    rejectedConcurrencySinceBoot: number;
    rejectedRateSinceBoot: number;
}

export class SourceRunGate {
    /** Wie oft hoechstens gefegt wird — leere Eintraege verfallen spaetestens dann. */
    private static readonly SWEEP_INTERVAL_MS = 30_000;
    /** Default fuer die Zahl verfolgter Quellen. Je Eintrag ~100 Byte; 10.000 = ~1 MB. */
    static readonly DEFAULT_MAX_TRACKED_SOURCES = 10_000;

    /** Einfuegereihenfolge = LRU-Reihenfolge (jeder Zugriff setzt den Eintrag ans Ende). */
    private readonly sources = new Map<string, SourceState>();
    private readonly maxInflight: number;
    private readonly perMinute: number;
    private readonly burst: number;
    private readonly perMs: number;
    private readonly maxTracked: number;
    private readonly wartenMax: number;
    private readonly wartenMs: number;
    private readonly now: () => number;
    private lastSweepAt = 0;
    private rejectedConcurrency = 0;
    private rejectedRate = 0;

    constructor(options: SourceRunGateOptions) {
        this.maxInflight = options.maxInflight;
        this.perMinute = options.perMinute;
        this.burst = Math.max(1, options.burst);
        this.perMs = options.perMinute / 60_000;
        this.maxTracked = options.maxTrackedSources ?? SourceRunGate.DEFAULT_MAX_TRACKED_SOURCES;
        this.wartenMax = Math.max(0, options.wartenMax ?? 0);
        this.wartenMs = options.wartenMs ?? 0;
        this.now = options.now ?? Date.now;
    }

    static fromEnv(): SourceRunGate {
        return new SourceRunGate({
            maxInflight: positiveIntFromEnv('RUNS_PER_SOURCE_MAX_INFLIGHT', 2),
            perMinute: positiveIntFromEnv('RUNS_PER_SOURCE_PER_MINUTE', 20),
            burst: positiveIntFromEnv('RUNS_PER_SOURCE_BURST', 6),
        });
    }

    /**
     * Die Sperre je Quelle fuer Datei-Laeufe (Teil 7, B2): GET/HEAD/POST /k/<kennel> eines Kennels aus Datei-Lead plus
     * hoechstens QueryRetriever/BodyRetriever (KennelRunHandler.istDateiLauf). Jeder Abruf nimmt ein Token — er zaehlt wie
     * jeder Lauf, nur gegen dieses Budget statt gegen RUNS_PER_SOURCE_*.
     *
     * Werte: 2 gleichzeitig (aktiv + im Topf wartend) — ein Datei-Lauf haelt seinen Platz nur, bis die Datei-Ausgabe
     * feststeht (die Quelle laedt erst danach, in der Auslieferung); mehr braucht keine Quelle. Was darueber hinausgeht,
     * wartet bis 15 s in einer Schlange von 16 je Quelle, statt 429 zu bekommen: eine Galerie mit 8 <img> laedt im
     * Browser 6+ parallel, und die Bilder sollen alle kommen. Stoss 60 — eine Seite mit einer
     * Bildergalerie laedt ihre Vorschaubilder auf einmal. 120 pro Minute (2/s) — ein <video> springt mit Range-Anfragen,
     * ein Leser blaettert. Die Auslieferung selbst deckelt DateiAuslieferung je Quelle und im Prozess.
     */
    static fuerDateien(): SourceRunGate {
        return new SourceRunGate({
            maxInflight: SourceRunGate.DATEI_MAX_INFLIGHT,
            perMinute: SourceRunGate.DATEI_PER_MINUTE,
            burst: SourceRunGate.DATEI_BURST,
            wartenMax: SourceRunGate.DATEI_WARTEN_MAX,
            wartenMs: SourceRunGate.DATEI_WARTEN_MS,
        });
    }

    /** Datei-Laeufe je Quelle in der Schlange ueber DATEI_MAX_INFLIGHT hinaus. */
    static readonly DATEI_WARTEN_MAX = 16;
    /** Hoechste Wartezeit eines Datei-Laufs in der Schlange seiner Quelle. */
    static readonly DATEI_WARTEN_MS = 15_000;

    /** Datei-Laeufe je Quelle gleichzeitig (aktiv + wartend). */
    static readonly DATEI_MAX_INFLIGHT = 2;
    /** Datei-Laeufe je Quelle und Minute (Nachfuellrate). */
    static readonly DATEI_PER_MINUTE = 120;
    /** Datei-Laeufe je Quelle direkt hintereinander. */
    static readonly DATEI_BURST = 60;

    /**
     * Das eigene Budget der Cache-Treffer je Quelle (Ergebnis-Cache D3/E7): ein Treffer startet keinen Lauf, kostet
     * aber DB-Abfragen. Stoss = ein Sechstel der Minute, gleichzeitig hoechstens so viele wie pro Minute.
     */
    static cacheHitsFromEnv(): SourceRunGate {
        const perMinute = positiveIntFromEnv('CACHE_HITS_PER_SOURCE_PER_MINUTE', 600);
        return new SourceRunGate({ maxInflight: perMinute, perMinute, burst: Math.max(1, Math.ceil(perMinute / 6)) });
    }

    /**
     * Darf diese Quelle einen Lauf beginnen? Erst die Gleichzeitigkeit (kostet kein Token), dann der
     * Bucket. Der Pass zaehlt, bis der Lauf endet — aktiv ODER im Topf wartend. Ohne Schlange je Quelle.
     */
    enter(sourceKey: string): { ok: true; pass: SourcePass } | { ok: false; denial: AdmissionDenial } {
        const entered = this.enterOderWarte(sourceKey, null);
        if (entered.ok === 'wartet') throw new Error('SourceRunGate.enter: ohne Wartende darf nie gewartet werden');
        return entered;
    }

    /**
     * Wie `enter`, aber mit Schlange je Quelle (`wartenMax` > 0 und `warte` gesetzt): ist die Gleichzeitigkeit
     * ausgeschoepft, nimmt der Aufruf sein Token und wartet hoechstens `wartenMs`, bis ein Lauf derselben Quelle endet —
     * dann `warte.gewaehrt(pass)`, sonst `warte.abgelehnt(429)`. `abbrechen()` nimmt ihn aus der Schlange (Aufrufer weg).
     */
    enterOderWarte(
        sourceKey: string,
        warte: { gewaehrt: (pass: SourcePass) => void; abgelehnt: (denial: AdmissionDenial) => void } | null,
    ): { ok: true; pass: SourcePass } | { ok: false; denial: AdmissionDenial } | { ok: 'wartet'; abbrechen: () => void } {
        const now = this.now();
        this.sweepIfDue(now);
        const state = this.stateOf(sourceKey, now);
        const voll = state.inflight >= this.maxInflight;
        if (voll && (!warte || state.warten.length >= this.wartenMax)) {
            this.rejectedConcurrency++;
            return { ok: false, denial: AdmissionDenial.sourceConcurrency(this.maxInflight) };
        }
        const token = state.take(now);
        if (!token.ok) {
            this.rejectedRate++;
            return { ok: false, denial: AdmissionDenial.sourceRate(this.perMinute, token.retryAfterSec) };
        }
        if (!voll) {
            state.inflight++;
            return { ok: true, pass: this.passFor(state) };
        }
        const wartender: QuellWartender = {
            gewaehrt: warte!.gewaehrt,
            abgelehnt: warte!.abgelehnt,
            timer: setTimeout(() => {
                if (!SourceRunGate.entferne(state, wartender)) return;
                this.rejectedConcurrency++;
                wartender.abgelehnt(AdmissionDenial.sourceConcurrency(this.maxInflight));
            }, this.wartenMs),
        };
        // Ein Wartender haelt den Prozess nicht am Leben (bei HTTP haelt ihn die Socket).
        wartender.timer.unref?.();
        state.warten.push(wartender);
        return {
            ok: 'wartet',
            abbrechen: () => {
                if (SourceRunGate.entferne(state, wartender)) clearTimeout(wartender.timer);
            },
        };
    }

    /** Ein Pass: beim Laufende geht der Lauf-Platz der Quelle an den naechsten Wartenden, sonst frei. */
    private passFor(state: SourceState): SourcePass {
        return new SourcePass(() => {
            const naechster = state.warten.shift();
            if (!naechster) {
                state.inflight = Math.max(0, state.inflight - 1);
                return;
            }
            clearTimeout(naechster.timer);
            // inflight bleibt: der Platz wechselt nur den Halter.
            naechster.gewaehrt(this.passFor(state));
        });
    }

    private static entferne(state: SourceState, wartender: QuellWartender): boolean {
        const index = state.warten.indexOf(wartender);
        if (index < 0) return false;
        state.warten.splice(index, 1);
        return true;
    }

    stats(): SourceRunGateStats {
        return {
            trackedSources: this.sources.size,
            maxInflight: this.maxInflight,
            wartenMax: this.wartenMax,
            wartenMs: this.wartenMs,
            waiting: [...this.sources.values()].reduce((sum, st) => sum + st.warten.length, 0),
            perMinute: this.perMinute,
            burst: this.burst,
            rejectedConcurrencySinceBoot: this.rejectedConcurrency,
            rejectedRateSinceBoot: this.rejectedRate,
        };
    }

    /** Nur fuer Tests: sofort fegen, unabhaengig vom Intervall. */
    sweepNow(): void {
        this.sweep(this.now());
    }

    private stateOf(sourceKey: string, now: number): SourceState {
        const existing = this.sources.get(sourceKey);
        if (existing) {
            // LRU: ans Ende.
            this.sources.delete(sourceKey);
            this.sources.set(sourceKey, existing);
            return existing;
        }
        if (this.sources.size >= this.maxTracked) {
            this.sweep(now);
            this.evictOldestIdle();
        }
        const state = new SourceState(this.burst, this.perMs, now);
        this.sources.set(sourceKey, state);
        return state;
    }

    private sweepIfDue(now: number): void {
        if (now - this.lastSweepAt < SourceRunGate.SWEEP_INTERVAL_MS) return;
        this.sweep(now);
    }

    private sweep(now: number): void {
        this.lastSweepAt = now;
        for (const [key, state] of this.sources) {
            if (state.isIdle(now)) this.sources.delete(key);
        }
    }

    /**
     * Voll trotz Fegen: die am laengsten unbenutzten Quellen ohne laufenden Lauf gehen (ihr Bucket-Gedaechtnis
     * geht verloren — der Preis fuer eine feste Obergrenze). Quellen mit laufendem Lauf bleiben; davon gibt es
     * hoechstens so viele, wie die Toepfe Plaetze plus Schlange haben.
     */
    private evictOldestIdle(): void {
        for (const [key, state] of this.sources) {
            if (this.sources.size < this.maxTracked) return;
            if (state.inflight === 0 && state.warten.length === 0) this.sources.delete(key);
        }
    }
}

// --- Topf mit Schlange ---

/** Ein zugelassener Lauf. `release()` gibt den Platz genau einmal zurueck (und den Pass der Quelle). */
export class RunTicket {
    private released = false;

    constructor(private readonly onRelease: () => void) {}

    get isReleased(): boolean {
        return this.released;
    }

    release(): void {
        if (this.released) return;
        this.released = true;
        this.onRelease();
    }
}

export type AdmissionOutcome = { granted: true; ticket: RunTicket } | { granted: false; denial: AdmissionDenial };

/**
 * Eine Anfrage an den Topf. `outcome` entscheidet sich sofort oder nach dem Warten; `close()` heisst
 * "der Aufrufer ist fertig oder weg": wartend -> raus aus der Schlange (kein Platz geerbt), zugelassen ->
 * Platz zurueck. Mehrfaches close() ist wirkungslos.
 */
export class PendingAdmission {
    private decided: AdmissionOutcome | null = null;
    private closed = false;
    private resolveOutcome!: (outcome: AdmissionOutcome) => void;
    readonly outcome: Promise<AdmissionOutcome>;

    constructor(private readonly onWithdraw: (pending: PendingAdmission) => void) {
        this.outcome = new Promise<AdmissionOutcome>((resolve) => {
            this.resolveOutcome = resolve;
        });
    }

    /** Sofort abgewiesen (Quelle oder volle Schlange)? Dann synchron lesbar. */
    get immediateDenial(): AdmissionDenial | null {
        return this.decided && !this.decided.granted ? this.decided.denial : null;
    }

    get isClosed(): boolean {
        return this.closed;
    }

    /** Nur der Topf entscheidet. Liefert false, wenn die Anfrage schon geschlossen ist. */
    decide(outcome: AdmissionOutcome): boolean {
        if (this.decided) return false;
        if (this.closed) {
            if (outcome.granted) outcome.ticket.release();
            return false;
        }
        this.decided = outcome;
        this.resolveOutcome(outcome);
        return true;
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        if (!this.decided) {
            this.onWithdraw(this);
            this.decided = { granted: false, denial: AdmissionDenial.cancelled() };
            this.resolveOutcome(this.decided);
            return;
        }
        if (this.decided.granted) this.decided.ticket.release();
    }
}

export interface RunAdmissionOptions {
    /** Fuer Log und Statistik: 'heavy' | 'public' | 'datei'. */
    name: string;
    maxConcurrent: number;
    queueTimeoutMs: number;
    /** Obergrenze der Schlange; darueber sofort 503. */
    queueMax: number;
}

export interface RunAdmissionStats {
    name: string;
    active: number;
    waiting: number;
    maxConcurrent: number;
    queueMax: number;
    queueTimeoutMs: number;
    rejectedQueueFullSinceBoot: number;
    rejectedQueueTimeoutSinceBoot: number;
    withdrawnWhileWaitingSinceBoot: number;
}

interface Waiter {
    pending: PendingAdmission;
    pass: SourcePass;
    timer: ReturnType<typeof setTimeout>;
}

export class RunAdmission {
    private active = 0;
    private readonly waiting: Waiter[] = [];
    private rejectedQueueFull = 0;
    private rejectedQueueTimeout = 0;
    private withdrawn = 0;
    /** Anfragen, die noch in der Schlange ihrer Quelle stehen (vor dem Topf). */
    private readonly quellWartende = new Map<PendingAdmission, () => void>();

    constructor(private readonly options: RunAdmissionOptions) {}

    get name(): string {
        return this.options.name;
    }

    /**
     * Bittet um einen Platz. Mit `sourceKey` und `sourceGate` gilt zuerst die Sperre je Quelle (429 sofort, oder —
     * wenn die Sperre eine Schlange je Quelle hat — erst nach deren Ueberlauf). Danach: freier Platz -> sofort; sonst
     * Schlange (FIFO) bis zum Wartebudget; volle Schlange -> 503 sofort.
     */
    request(sourceKey?: string | null, sourceGate?: SourceRunGate | null): PendingAdmission {
        const pending = new PendingAdmission((p) => this.withdraw(p));
        if (!sourceKey || !sourceGate) {
            this.zumTopf(pending, SourcePass.NONE);
            return pending;
        }
        const entered = sourceGate.enterOderWarte(sourceKey, {
            gewaehrt: (pass) => {
                this.quellWartende.delete(pending);
                if (pending.isClosed) {
                    pass.leave();
                    return;
                }
                this.zumTopf(pending, pass);
            },
            abgelehnt: (denial) => {
                this.quellWartende.delete(pending);
                pending.decide({ granted: false, denial });
            },
        });
        if (entered.ok === 'wartet') {
            this.quellWartende.set(pending, entered.abbrechen);
            return pending;
        }
        if (!entered.ok) {
            pending.decide({ granted: false, denial: entered.denial });
            return pending;
        }
        this.zumTopf(pending, entered.pass);
        return pending;
    }

    /** Mit dem Pass der Quelle in den Topf: freier Platz, Schlange oder 503. */
    private zumTopf(pending: PendingAdmission, pass: SourcePass): void {
        if (this.active < this.options.maxConcurrent) {
            this.active++;
            pending.decide({ granted: true, ticket: this.ticketFor(pass) });
            return;
        }

        if (this.waiting.length >= this.options.queueMax) {
            this.rejectedQueueFull++;
            pass.leave();
            pending.decide({ granted: false, denial: AdmissionDenial.queueFull() });
            return;
        }

        const waiter: Waiter = {
            pending,
            pass,
            timer: setTimeout(() => this.expire(waiter), this.options.queueTimeoutMs),
        };
        // Ein Wartender darf den Prozess nicht am Leben halten (bei HTTP haelt ihn die Socket).
        waiter.timer.unref?.();
        this.waiting.push(waiter);
    }

    /** In-process (MCP): wartet auf die Entscheidung. */
    async acquire(sourceKey?: string | null, sourceGate?: SourceRunGate | null): Promise<AdmissionOutcome> {
        return this.request(sourceKey, sourceGate).outcome;
    }

    stats(): RunAdmissionStats {
        return {
            name: this.options.name,
            active: this.active,
            waiting: this.waiting.length,
            maxConcurrent: this.options.maxConcurrent,
            queueMax: this.options.queueMax,
            queueTimeoutMs: this.options.queueTimeoutMs,
            rejectedQueueFullSinceBoot: this.rejectedQueueFull,
            rejectedQueueTimeoutSinceBoot: this.rejectedQueueTimeout,
            withdrawnWhileWaitingSinceBoot: this.withdrawn,
        };
    }

    private ticketFor(pass: SourcePass): RunTicket {
        return new RunTicket(() => {
            pass.leave();
            this.handOver();
        });
    }

    /** Gibt den Platz an den naechsten LEBENDEN Wartenden weiter — oder frei. */
    private handOver(): void {
        for (;;) {
            const next = this.waiting.shift();
            if (!next) {
                if (this.active <= 0) {
                    console.error(`[RunAdmission:${this.options.name}] release without an active run — counter out of step`);
                    return;
                }
                this.active--;
                return;
            }
            clearTimeout(next.timer);
            // Geschlossene Anfragen stehen nie in der Schlange (withdraw), aber sicher ist sicher:
            // ein Platz geht nur an jemanden, der noch zuhoert.
            if (next.pending.isClosed) {
                next.pass.leave();
                continue;
            }
            if (next.pending.decide({ granted: true, ticket: this.ticketFor(next.pass) })) return;
        }
    }

    private withdraw(pending: PendingAdmission): void {
        const abbrechen = this.quellWartende.get(pending);
        if (abbrechen) {
            this.quellWartende.delete(pending);
            abbrechen();
            this.withdrawn++;
            return;
        }
        const index = this.waiting.findIndex((w) => w.pending === pending);
        if (index < 0) return;
        const [waiter] = this.waiting.splice(index, 1);
        clearTimeout(waiter.timer);
        waiter.pass.leave();
        this.withdrawn++;
    }

    private expire(waiter: Waiter): void {
        const index = this.waiting.indexOf(waiter);
        if (index < 0) return;
        this.waiting.splice(index, 1);
        waiter.pass.leave();
        this.rejectedQueueTimeout++;
        waiter.pending.decide({ granted: false, denial: AdmissionDenial.queueTimeout(this.options.queueTimeoutMs) });
    }
}

// --- Quelle eines Aufrufs ---

/**
 * Wer ruft? Angemeldet (Session oder PAT/Bearer): `user:<id>` — ueber alle Geraete und Wege dieselbe Quelle.
 * Anonym: die Client-IP (`req.ip`), IPv6 auf /56 zusammengefasst (ipKeyGenerator), sonst teilt sich jeder
 * Anschluss beliebig viele Quellen. `req.ip` ist nur so ehrlich wie `trust proxy` (TRUST_PROXY_HOPS).
 */
export class RunSource {
    static of(ctx: AuthCtx | null | undefined, ip: string | null | undefined): string {
        if (ctx?.user?.id) return `user:${ctx.user.id}`;
        if (ip) return `ip:${ipKeyGenerator(ip)}`;
        if (ctx?.isSuperUser) return 'super';
        return 'anon';
    }

    static ofRequest(req: { ctx?: AuthCtx; ip?: string }): string {
        return RunSource.of(req.ctx, req.ip);
    }
}

// --- Die Toepfe des Prozesses ---

export interface RunGatesStats {
    pots: RunAdmissionStats[];
    sources: SourceRunGateStats;
    /** Die Sperre je Quelle der Datei-Laeufe (Teil 7, B2); ihr Topf steht als `datei` in `pots`. */
    fileSources: SourceRunGateStats;
    rejected429SinceBoot: number;
    rejected503SinceBoot: number;
}

/**
 * Alle Zulassungen eines Prozesses: `heavy` (UI-Listen, Werkstatt-Laeufe, MCP-Laeufe), `publicRuns`
 * (/k/:id, /k/:id/openapi.json), `dateiRuns` (Datei-Laeufe auf /k/) und die Sperren je Quelle (normal, Datei, Treffer).
 */
export class RunGates {
    /**
     * Der Topf der Datei-Laeufe (Teil 7, B2), getrennt von `public`: ein Datei-Lauf ist kurz (Base-Dogs, keine Sandbox; die
     * Quelle laedt erst in der Auslieferung, nach der Rueckgabe des Platzes) — 2 gleichzeitig reichen, der Rest wartet
     * hoechstens 30 s in einer Schlange von 30. So kann eine Medienfolge den Topf der Seiten nicht fuellen, und eine
     * Besucherwelle auf Seiten haelt keine Datei auf.
     */
    static readonly DATEI_TOPF: Readonly<RunAdmissionOptions> = Object.freeze({
        name: 'datei',
        maxConcurrent: 2,
        queueTimeoutMs: 30_000,
        queueMax: 30,
    });

    static dateiTopf(): RunAdmission {
        return new RunAdmission({ ...RunGates.DATEI_TOPF });
    }

    constructor(
        readonly heavy: RunAdmission,
        readonly publicRuns: RunAdmission,
        readonly sources: SourceRunGate,
        /** Treffer des Ergebnis-Caches: eigenes Budget, kein Lauf-Platz (E7). */
        readonly cacheHits: SourceRunGate = SourceRunGate.cacheHitsFromEnv(),
        /** Datei-Laeufe (KennelRunHandler.istDateiLauf): eigene Sperre je Quelle (Teil 7, B2). */
        readonly dateiSources: SourceRunGate = SourceRunGate.fuerDateien(),
        /** Datei-Laeufe: eigener Topf, getrennt von `publicRuns` (Teil 7, B2). */
        readonly dateiRuns: RunAdmission = RunGates.dateiTopf(),
    ) {}

    static fromEnv(): RunGates {
        return new RunGates(
            new RunAdmission({
                name: 'heavy',
                maxConcurrent: positiveIntFromEnv('MAX_CONCURRENT_HEAVY_REQUESTS', 8),
                queueTimeoutMs: positiveIntFromEnv('HEAVY_REQUEST_QUEUE_TIMEOUT_MS', 120_000),
                queueMax: positiveIntFromEnv('HEAVY_REQUEST_QUEUE_MAX', 50),
            }),
            new RunAdmission({
                name: 'public',
                maxConcurrent: positiveIntFromEnv('MAX_CONCURRENT_PUBLIC_RUNS', 4),
                queueTimeoutMs: positiveIntFromEnv('PUBLIC_RUN_QUEUE_TIMEOUT_MS', 120_000),
                queueMax: positiveIntFromEnv('PUBLIC_RUN_QUEUE_MAX', 50),
            }),
            SourceRunGate.fromEnv(),
            SourceRunGate.cacheHitsFromEnv(),
            SourceRunGate.fuerDateien(),
            RunGates.dateiTopf(),
        );
    }

    /**
     * Ein Kennel-Lauf aus MCP/Actions — in-process, im Heavy-Topf, mit Sperre je Quelle. Der Aufrufer
     * gibt das Ticket nach Laufende zurueck (finally).
     */
    requestRun(ctx: AuthCtx | null | undefined): PendingAdmission {
        return this.heavy.request(RunSource.of(ctx, null), this.sources);
    }

    stats(): RunGatesStats {
        const pots = [this.heavy.stats(), this.publicRuns.stats(), this.dateiRuns.stats()];
        const sources = this.sources.stats();
        const fileSources = this.dateiSources.stats();
        return {
            pots,
            sources,
            fileSources,
            rejected429SinceBoot:
                sources.rejectedConcurrencySinceBoot +
                sources.rejectedRateSinceBoot +
                fileSources.rejectedConcurrencySinceBoot +
                fileSources.rejectedRateSinceBoot,
            rejected503SinceBoot: pots.reduce((sum, p) => sum + p.rejectedQueueFullSinceBoot + p.rejectedQueueTimeoutSinceBoot, 0),
        };
    }
}
