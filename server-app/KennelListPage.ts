import { createHash } from 'crypto';
import type { Request, Response, NextFunction } from 'express';
import type { ICacheStore } from '../config/cache/ICacheStore';
import { utf8Bytes } from '../config/cache/ICacheStore';
import { isHtmlResultString } from '../services/leadResultStringFormat';
import { BetaKeys } from '../mcp/auth/betaKeys';
import { LandingPage, type LandingRunner } from './LandingPage';
import { MyPagesRedirect } from './MyPagesRedirect';
import { KennelHttpCache } from '../services/kennelCache/KennelHttpCache';

/**
 * Was den Lauf des Kennels bestimmt. `hash` kommt aus KennelFingerprints.codeOf (ohne Server-Stand); der Fingerabdruck der
 * Seite nimmt `server` dazu (fingerprintOf). null = Kennel fehlt oder ist fuer Anonyme gesperrt.
 */
export interface KennelListCode {
    /** Kopfversion des Kennels: eine neue baut die Seite sofort im Hintergrund neu (Teil des Fingerabdrucks). */
    kennelVersion: string;
    /** Hash ueber Kennel, laufende Dog-Versionen samt Rechten und Base-Pakete. */
    hash: string;
    /** Die Lineages der eigenen Dogs (und unaufgeloeste IDs): nur ihre Aenderung geht die Seite etwas an. */
    lineages: string[];
    /** Stand des Servers (Version, Commit, slopdogs-core): ein Deploy baut die Seite im Hintergrund neu. */
    server: string;
    /** Ein eigener Dog hat einen Besitzer (oder fehlt): kein Dauer-Eintrag, die Seite lebt nur im Memo des Prozesses. */
    foreign: boolean;
    /** Cache-Control der Seite nach der einen Regel (KennelHttpCache) aus der Cache-Einstellung des Kennels. */
    cacheControl: string;
}

/** Was die Seite vom Server liest, um zu merken, dass sich ihr Kennel geaendert hat. */
export interface KennelListPageDeps {
    code(kennelId: string): Promise<KennelListCode | null>;
}

/** Eine Aenderung am Referenzindex (DogReferenceIndex.onChange); ohne Angabe gilt alles als geaendert. */
export interface KennelListChange {
    kind: 'kennel' | 'dog';
    key: string;
}

export interface KennelListPageOptions {
    kennelId?: string;
    /** Env KENNEL_LIST_PAGE: `off` schaltet ab, /kennels bleibt die Angular-Liste. */
    enabled: boolean;
    /** Env LANDING_HTML_MEMO_MS (gleiches Fenster wie die Landing), Default 300000: danach prueft die Seite nach. */
    memoMs: number;
    /** Frist fuer einen Lauf der Seite (Default RENDER_TIMEOUT_MS); danach gilt er als gescheitert. */
    renderTimeoutMs?: number;
    now?: () => number;
}

/** Die gemerkte Seite. `html: null` = Kennel fehlt oder lieferte nichts — bis `at + memoMs` gilt er als aus. */
interface KennelListMemo {
    html: string | null;
    at: number;
    fingerprint: string | null;
    kennelVersion: string | null;
}

/** Der Dauer-Eintrag im Cache-Speicher: die letzte HTML-Ausgabe samt Fingerabdruck und Versionsmarke. */
interface SavedOutput {
    html: string;
    fingerprint: string;
    kennelVersion: string;
}

/**
 * `/kennels` ist ein Kennel (Spur K): die Lead-Ausgabe von `slopdogs-kennels`, anonym gelaufen und fuer alle gleich. Der
 * Kennel ist eine reine HTML-Huelle; Liste, Sitzung, eigene Liste und Favoriten holt das ausgelieferte HTML im Browser.
 * Liefert der Lauf nichts, reicht der Haken per next() weiter — in prod/lokal an den SPA-Fallback (Angular-Liste).
 *
 * Das erste Byte haengt nie am Lauf:
 * - Die letzte Ausgabe liegt dauerhaft im Cache-Speicher, mit dem Fingerabdruck ihres Codes und des Server-Stands
 *   (Version, Commit, slopdogs-core). Beim Start fuellt sie das Memo vor listen(); passt der Fingerabdruck nicht mehr (Deploy,
 *   Reseed), laeuft der Kennel im Hintergrund. Die Eintraege anderer EPOCH dieses Kennels fallen beim Start (Rollback).
 * - Kein Dauer-Eintrag, wenn ein eigener Dog einen Besitzer hat (nur das Memo des Prozesses). Liefert der Lauf nichts
 *   (privat, gesperrt, Lead leer) oder wirft er bei geaendertem Code, fallen Memo und Dauer-Eintrag: Rueckfall.
 * - Mit Memo antwortet die Seite sofort, ohne I/O. Fingerabdruck und Neuaufbau laufen danach im Hintergrund, je Prozess
 *   einer zur Zeit (stale-while-revalidate): nach einer Dog-Aenderung bekommt die erste Anfrage noch die alte Seite, ebenso
 *   jede, die kommt, bevor der Lauf fertig ist (lokal 1-2 s).
 * - Geprueft wird nur, wenn sich ein Dog dieses Kennels geaendert hat (Referenzindex), oder nach `memoMs`. Eine neue
 *   Version des Kennels selbst und ein Reseed (auch beim Deploy, vor listen()) bauen sofort im Hintergrund neu, ohne auf eine
 *   Anfrage zu warten; bis dahin gilt die alte Seite.
 * - Verwerfen ohne alte Seite: eine neue `EPOCH` im Code (Sicherheitsfix an der Huelle: hochzaehlen und deployen) — dann
 *   wartet der Start auf den Lauf. Loeschen des Kennels nimmt das Memo sofort weg; fehlt er bei der Pruefung, auch den
 *   Dauer-Eintrag (ein Reseed loescht und legt neu an: die alte Seite bleibt bis zum neuen Lauf).
 */
export class KennelListPage {
    static readonly KENNEL_ID = 'slopdogs-kennels';
    /** Hochzaehlen verwirft jede dauerhaft gemerkte Ausgabe beim naechsten Deploy. */
    static readonly EPOCH = 1;
    /** Wie lange der Start hoechstens auf eine erste Ausgabe wartet (nur ohne gemerkte). */
    static readonly WARM_TIMEOUT_MS = 10_000;
    /** Frist fuer einen Lauf der Seite: haengt er, gilt er als gescheitert (Rueckfall, wie ein Lauf, der wirft). */
    static readonly RENDER_TIMEOUT_MS = 30_000;
    /** So oft hintereinander darf der Fingerabdruck scheitern, bevor die alte Seite faellt (je Pruefung, also je memoMs). */
    static readonly MAX_CODE_FAILURES = 3;
    private static readonly SAVED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
    /** Gemeinsamer Anfang aller Dauer-Eintraege der Seite, jeder EPOCH. */
    static readonly SAVED_PREFIX = 'kennel-list-page:';

    readonly kennelId: string;
    readonly enabled: boolean;
    readonly memoMs: number;
    private readonly now: () => number;
    private runner: LandingRunner | null = null;
    private deps: KennelListPageDeps | null = null;
    private store: ICacheStore | null = null;
    private memo: KennelListMemo | null = null;
    private inFlight: Promise<KennelListMemo> | null = null;
    /** Seit der letzten Pruefung hat sich ein Dog dieses Kennels geaendert. */
    private dirty = true;
    /** Steigt mit jedem Verwerfen: ein laufender Neuaufbau aus der Zeit davor schreibt nichts mehr. */
    private epoch = 0;
    /** Lineages der eigenen Dogs aus dem letzten Fingerabdruck; leer = unbekannt, jede Dog-Aenderung zaehlt. */
    private members = new Set<string>();
    private runCount = 0;
    readonly renderTimeoutMs: number;
    /** Zaehlt markChanged: ein spaetes restore() sieht, ob sich waehrend des Wartens etwas geaendert hat. */
    private changes = 0;
    /** Fehlschlaege des Fingerabdrucks in Folge. */
    private codeFailures = 0;
    /** Cache-Control aus dem letzten Code (KennelHttpCache); vorher nur revalidieren. */
    private httpCache: string | null = null;
    /** Das letzte Schreiben des Dauer-Eintrags (wirft nie). */
    private saving: Promise<void> | null = null;

    constructor(options: KennelListPageOptions) {
        this.kennelId = options.kennelId ?? KennelListPage.KENNEL_ID;
        this.enabled = options.enabled;
        this.memoMs = options.memoMs;
        this.renderTimeoutMs = options.renderTimeoutMs ?? KennelListPage.RENDER_TIMEOUT_MS;
        this.now = options.now ?? (() => Date.now());
    }

    static fromEnv(env: NodeJS.ProcessEnv = process.env): KennelListPage {
        const enabled = (env.KENNEL_LIST_PAGE ?? '').trim().toLowerCase() !== 'off';
        const parsed = Number.parseInt((env.LANDING_HTML_MEMO_MS ?? '').trim(), 10);
        const page = new KennelListPage({ enabled, memoMs: Number.isInteger(parsed) && parsed > 0 ? parsed : LandingPage.DEFAULT_MEMO_MS });
        console.log(
            enabled
                ? `[KennelListPage] /kennels liefert ${page.kennelId}, solange er laeuft (sonst die Angular-Liste)`
                : '[KennelListPage] aus (KENNEL_LIST_PAGE=off) — /kennels ist die Angular-Liste',
        );
        return page;
    }

    /**
     * Der Server-Stand im Fingerabdruck (ServerVersion.block ohne die Dog-Pakete — die stehen als Base-Pakete schon im Code):
     * Name, Version, Commit, slopdogs-core und Typdefinitionen.
     */
    static serverStampOf(block: { name?: unknown; version?: unknown; commit?: unknown; core?: unknown; typedefs?: unknown }): string {
        return JSON.stringify([
            block.name ?? null,
            block.version ?? null,
            block.commit ?? null,
            block.core ?? null,
            block.typedefs ?? null,
        ]);
    }

    /** Lauf-Lieferant, Fingerabdruck und Dauer-Ablage kommen nach dem Montieren der Routen (createHttpApplication). */
    use(runner: LandingRunner, deps: KennelListPageDeps, store: ICacheStore | null = null): void {
        this.runner = runner;
        this.deps = deps;
        this.store = store;
    }

    /** Wie viele Kennel-Laeufe die Seite ausgeloest hat. */
    get runs(): number {
        return this.runCount;
    }

    private get ready(): boolean {
        return this.enabled && this.runner !== null && this.deps !== null;
    }

    /**
     * Vom Referenzindex. Ein Dog dieses Kennels und der Kennel selbst (neue Version, Rechte): sofort im Hintergrund pruefen
     * bzw. neu bauen, die alte Seite gilt bis dahin. Ohne Angabe (Rebuild, Reseed): einmal
     * pruefen.
     */
    markChanged(change?: KennelListChange): void {
        this.changes += 1;
        if (!change) {
            this.dirty = true;
            return;
        }
        if (change.kind === 'kennel') {
            if (change.key !== this.kennelId) return;
            this.dirty = true;
            this.members.clear();
            if (this.ready && this.memo) void this.revalidate();
            return;
        }
        if (this.members.size > 0 && !this.members.has(change.key)) return;
        // Ein Dog dieses Kennels (oder noch unbekannte Mitglieder): sofort im Hintergrund pruefen, nicht erst bei der
        // naechsten Anfrage (Live-Befund 17.12.: MCP save_node, danach /kennels bis zum Takt alt). Der Fingerabdruck
        // entscheidet, ob gelaufen wird; bis dahin gilt die alte Seite.
        this.dirty = true;
        if (this.ready && this.memo) void this.revalidate();
    }

    /**
     * Kennel geloescht: das Memo faellt, die naechste Anfrage wartet auf die Pruefung (ohne Kennel: Rueckfall). Der
     * Dauer-Eintrag faellt erst, wenn der Kennel wirklich fehlt — ein Reseed loescht und legt neu an, der Start danach
     * zeigt die alte Seite und laeuft den neuen Code im Hintergrund.
     */
    forget(): void {
        this.epoch += 1;
        this.memo = null;
        this.dirty = true;
        this.members.clear();
    }

    /**
     * Beim Start vor listen(): die gemerkte Ausgabe ins Memo, ohne Lauf, wenn ihr Fingerabdruck passt; passt er nicht, laeuft
     * der Kennel im Hintergrund. Gibt es keine (frische DB, neue EPOCH, Kennel geloescht), wartet der Start hoechstens
     * `timeoutMs` auf den Lauf; der laeuft danach weiter. Wirft nie.
     */
    async warm(timeoutMs: number = KennelListPage.WARM_TIMEOUT_MS): Promise<void> {
        if (!this.ready) return;
        const startedAt = Date.now();
        const work = this.restore().catch((err) =>
            console.warn('[KennelListPage] Start ohne gemerkte Seite:', (err as Error)?.message ?? err),
        );
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), timeoutMs);
        });
        const outcome = await Promise.race([work.then(() => 'done' as const), timeout]);
        clearTimeout(timer);
        console.log(
            outcome === 'done'
                ? `[KennelListPage] Start: ${this.memo?.html ? 'Seite bereit' : 'keine Seite'} nach ${Date.now() - startedAt} ms`
                : `[KennelListPage] Start: nach ${timeoutMs} ms noch keine Seite — der Lauf geht im Hintergrund weiter`,
        );
    }

    /** Die Seite (ohne Host/Stage) aus dem Memo, ohne zu warten — oder null. Stoesst bei Bedarf die Pruefung an. */
    peek(): string | null {
        if (!this.ready || !this.memo?.html) return null;
        if (this.stale) void this.revalidate();
        return this.memo.html;
    }

    /** Die Seite (ohne Host/Stage), oder null — dann gilt der Rueckfall. Wartet nur, wenn es keine gemerkte gibt. */
    async page(): Promise<string | null> {
        if (!this.ready) return null;
        const fast = this.peek();
        if (fast) return fast;
        if (this.memo && !this.stale) return null;
        return (await this.revalidate()).html;
    }

    /**
     * Fuer die Angular-App (GET /api/kennel-list): liefert `/kennels` gerade den Kennel? Ohne Memo gilt er als aktiv — die
     * erste Seite laeuft ihn; scheitert sie, faellt der Server zurueck. Wartet nie auf Fingerabdruck oder Lauf.
     */
    async status(): Promise<{ active: boolean; kennelId: string }> {
        if (!this.ready) return { active: false, kennelId: this.kennelId };
        if (this.stale) void this.revalidate();
        const memo = this.memo;
        const active = memo ? !!memo.html || (memo.fingerprint !== null && this.now() - memo.at >= this.memoMs) : true;
        return { active, kennelId: this.kennelId };
    }

    /** GET /kennels vor Sitzung und Anmeldung: nur aus dem Memo, ohne I/O; sonst weiter zum wartenden Weg. */
    handleFromMemo(req: Request, res: Response, next: NextFunction): void {
        const html = this.peek();
        if (!html) {
            next();
            return;
        }
        this.send(req, res, html, this.cacheControl);
    }

    /** GET /kennels nach dem Glied der eigenen Seiten: wartet, wenn noetig, auf den ersten Lauf. */
    async handleGet(req: Request, res: Response, next: NextFunction): Promise<void> {
        let html: string | null;
        try {
            html = await this.page();
        } catch (err) {
            console.error('[KennelListPage]', err);
            html = null;
        }
        if (!html) {
            next();
            return;
        }
        this.send(req, res, html, MyPagesRedirect.cacheControlFor(res, this.cacheControl));
    }

    /** HEAD /kennels: nie ein Lauf — nur, was das Memo schon hat; sonst der Rueckfall. */
    handleHead(_req: Request, res: Response, next: NextFunction): void {
        if (!this.enabled || !this.memo?.html) {
            next();
            return;
        }
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', MyPagesRedirect.cacheControlFor(res, this.cacheControl));
        res.setHeader('X-Kennel-List', this.kennelId);
        res.status(200).end();
    }

    /**
     * Cache-Control der Seite: dieselbe Regel wie jede Kennel-Ausgabe unter /k/ (KennelHttpCache), aus der Cache-Einstellung
     * des Kennels. Die Huelle haengt nicht am Nutzer (anonymer Lauf); was nutzerabhaengig ist, liefert die API.
     */
    get cacheControl(): string {
        return this.httpCache ?? KennelHttpCache.REVALIDATE;
    }

    private send(req: Request, res: Response, html: string, cacheControl: string): void {
        const body = LandingPage.withHost(html, LandingPage.baseOf(req), BetaKeys.stage());
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', cacheControl);
        res.setHeader('ETag', `"kl-${createHash('sha1').update(body).digest('base64url').slice(0, 27)}"`);
        res.setHeader('X-Kennel-List', this.kennelId);
        // Express antwortet 304, wenn If-None-Match dieses ETag traegt (req.fresh in res.send).
        res.status(200).send(body);
    }

    /** Ein Dog dieses Kennels hat sich geaendert, oder das Memo ist aelter als `memoMs`. */
    private get stale(): boolean {
        return this.dirty || !this.memo || this.now() - this.memo.at >= this.memoMs;
    }

    /**
     * Fingerabdruck; nur wenn er sich geaendert hat, ein Lauf. Einer zur Zeit; wirft nie. `known`: der eben gelesene Code
     * (Start ohne gemerkte Seite) — dann fragt der Neuaufbau ihn nicht ein zweites Mal ab.
     */
    private revalidate(known?: KennelListCode): Promise<KennelListMemo> {
        if (this.inFlight) return this.inFlight;
        const seen = this.changes;
        const run = this.rebuild(known).finally(() => {
            if (this.inFlight === run) this.inFlight = null;
            // Eine Aenderung waehrend des Laufs (13 Dogs hintereinander gespeichert): gleich noch einmal, nicht erst bei
            // der naechsten Anfrage. Ohne neue Aenderung kein weiterer Lauf.
            if (this.dirty && this.changes !== seen && this.ready && this.memo) void this.revalidate();
        });
        this.inFlight = run;
        return run;
    }

    private async rebuild(known?: KennelListCode): Promise<KennelListMemo> {
        const epoch = this.epoch;
        const previous = this.memo;
        this.dirty = false;
        let code: KennelListCode | null;
        try {
            code = known ?? (await this.code());
        } catch (err) {
            this.codeFailures += 1;
            const give = this.codeFailures >= KennelListPage.MAX_CODE_FAILURES;
            console.error(
                `[KennelListPage] Fingerabdruck gescheitert (${this.codeFailures}x)${give ? ' — die alte Seite faellt' : ''} —`,
                (err as Error)?.message ?? err,
            );
            // Ohne Fingerabdruck bleibt eine vorhandene Seite fuer ein weiteres Fenster stehen — hoechstens MAX_CODE_FAILURES mal.
            if (give) {
                await this.dropSaved();
                return this.commit(epoch, this.emptyMemo(null, null));
            }
            return this.commit(epoch, previous?.html ? { ...previous, at: this.now() } : this.emptyMemo(null, null));
        }
        this.codeFailures = 0;
        if (!code) {
            await this.dropSaved();
            return this.commit(epoch, this.emptyMemo(null, null));
        }
        if (epoch === this.epoch) {
            this.members = new Set(code.lineages);
            this.httpCache = code.cacheControl;
        }
        const fingerprint = KennelListPage.fingerprintOf(code);
        if (code.foreign) await this.dropSaved();
        if (previous?.html && previous.fingerprint === fingerprint) return this.commit(epoch, { ...previous, at: this.now() });
        let html: string | null;
        try {
            html = await this.render();
        } catch (err) {
            // Wie vor der gemerkten Ausgabe: die alte Seite bleibt nur bei gleichem Code. Geaenderter Code, der nicht laeuft,
            // nimmt sie weg (Memo und Dauer-Eintrag) — /kennels faellt zurueck, bis ein Lauf gelingt.
            console.error(
                `[KennelListPage] ${this.kennelId}: Lauf gescheitert — Rueckfall bis zum naechsten Versuch:`,
                (err as Error)?.message ?? err,
            );
            await this.dropSaved();
            return this.commit(epoch, this.emptyMemo(fingerprint, code.kennelVersion));
        }
        const entry: KennelListMemo = { html, at: this.now(), fingerprint, kennelVersion: code.kennelVersion };
        // Keine Ausgabe (Kennel privat, fuer Anonyme gesperrt, Lead leer): auch der Dauer-Eintrag faellt.
        if (!html) await this.dropSaved();
        else if (epoch === this.epoch && !code.foreign) void this.save({ html, fingerprint, kennelVersion: code.kennelVersion });
        return this.commit(epoch, entry);
    }

    /** Uebernimmt das Ergebnis — ausser es wurde inzwischen verworfen (forget); dann bleibt das Memo leer. */
    private commit(epoch: number, entry: KennelListMemo): KennelListMemo {
        if (epoch === this.epoch) this.memo = entry;
        return entry;
    }

    private emptyMemo(fingerprint: string | null, kennelVersion: string | null): KennelListMemo {
        return { html: null, at: this.now(), fingerprint, kennelVersion };
    }

    private async restore(): Promise<void> {
        const epoch = this.epoch;
        const seen = this.changes;
        const [saved, code] = await Promise.all([this.loadSaved(), this.code()]);
        // Spaet (nach der Frist von warm): hat inzwischen ein Neuaufbau entschieden oder laeuft einer, gilt dessen Stand.
        const late = () => epoch !== this.epoch || this.memo !== null || this.inFlight !== null;
        if (late()) return;
        await this.sweep(saved && code && !code.foreign ? saved : null);
        if (late()) return;
        if (!code) {
            this.commit(epoch, this.emptyMemo(null, null));
            this.dirty = this.changes !== seen;
            return;
        }
        // Auch aus einer aelteren Kennel-Version oder einem anderen Server-Stand (Deploy, Reseed): erst die alte Seite, der
        // Lauf im Hintergrund. Nicht mit fremden Dogs im Kennel — dann gilt nur das Memo des Prozesses.
        if (saved && !code.foreign && epoch === this.epoch) {
            this.members = new Set(code.lineages);
            this.httpCache = code.cacheControl;
            const fresh = saved.fingerprint === KennelListPage.fingerprintOf(code);
            this.memo = { html: saved.html, at: this.now(), fingerprint: saved.fingerprint, kennelVersion: saved.kennelVersion };
            this.dirty = !fresh || this.changes !== seen;
            if (this.dirty) void this.revalidate();
            return;
        }
        await this.revalidate(code);
    }

    private async code(): Promise<KennelListCode | null> {
        return this.deps ? this.deps.code(this.kennelId) : null;
    }

    private static fingerprintOf(code: KennelListCode): string {
        return `${code.kennelVersion}|${code.hash}|${code.server}`;
    }

    private get savedKey(): string {
        return `${this.ownPrefix}v${KennelListPage.EPOCH}`;
    }

    /** Alle Dauer-Eintraege dieses Kennels, jeder EPOCH (`kennel-list-page:<kennel>:v<N>`) — andere Kennels bleiben. */
    private get ownPrefix(): string {
        return `${KennelListPage.SAVED_PREFIX}${this.kennelId}:`;
    }

    /**
     * Beim Start: jeder andere Dauer-Eintrag dieses Kennels faellt (andere EPOCH) — ein Rollback auf einen Build mit kleinerer
     * EPOCH holt so keine Wochen alte Huelle zurueck. Der eigene, noch gueltige wird zurueckgeschrieben (in `saving`, damit
     * ein Loeschen danach auf ihn wartet). Andere Kennels bleiben unberuehrt (die Selbsttests laufen unter eigener ID).
     */
    private async sweep(keep: SavedOutput | null): Promise<void> {
        if (!this.store) return;
        try {
            await this.store.deleteByPrefix(this.ownPrefix);
        } catch (err) {
            console.warn('[KennelListPage] alte gemerkte Seiten nicht entfernt —', (err as Error)?.message ?? err);
            return;
        }
        if (!keep) return;
        await this.save(keep);
    }

    private async loadSaved(): Promise<SavedOutput | null> {
        if (!this.store) return null;
        try {
            const record = await this.store.get(this.savedKey);
            const saved = record ? (JSON.parse(record.value) as Partial<SavedOutput>) : null;
            return saved &&
                typeof saved.html === 'string' &&
                typeof saved.fingerprint === 'string' &&
                typeof saved.kennelVersion === 'string'
                ? (saved as SavedOutput)
                : null;
        } catch (err) {
            console.warn('[KennelListPage] gemerkte Seite nicht lesbar —', (err as Error)?.message ?? err);
            return null;
        }
    }

    /**
     * Schreibt hintereinander, in der Reihenfolge der Aufrufe: zwei Stufen (DB, dann RAM) ueberholen sich sonst, und ein
     * aelteres Schreiben ueberschreibt die neuere Ausgabe (Befund: lauf-3 nie gemerkt, wenn Lauf 2 und 3 dicht folgen).
     */
    private save(output: SavedOutput): Promise<void> {
        const written = (this.saving ?? Promise.resolve()).then(() => this.write(output));
        this.saving = written;
        return written;
    }

    private async write(output: SavedOutput): Promise<void> {
        if (!this.store) return;
        const value = JSON.stringify(output);
        const now = this.now();
        try {
            await this.store.set(this.savedKey, {
                value,
                expiresAt: now + KennelListPage.SAVED_TTL_MS,
                group: this.savedKey,
                sizeBytes: utf8Bytes(value),
                lastHitAt: now,
            });
        } catch (err) {
            console.warn('[KennelListPage] Seite nicht gemerkt —', (err as Error)?.message ?? err);
        }
    }

    private async dropSaved(): Promise<void> {
        // Ein Schreiben, das noch laeuft (zwei Stufen: RAM, dann DB), darf den Eintrag nach dem Loeschen nicht zurueckbringen.
        await this.saving;
        try {
            await this.store?.delete(this.savedKey);
        } catch (err) {
            console.warn('[KennelListPage] gemerkte Seite nicht verworfen —', (err as Error)?.message ?? err);
        }
    }

    private async render(): Promise<string | null> {
        if (!this.runner) return null;
        this.runCount += 1;
        const startedAt = Date.now();
        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`Lauf nach ${this.renderTimeoutMs} ms nicht fertig`)), this.renderTimeoutMs);
        });
        let result: unknown;
        try {
            result = await Promise.race([this.runner.runLeadAsAnonymous(this.kennelId, {}, { source: 'landing' }), deadline]);
        } finally {
            clearTimeout(timer);
        }
        const html = typeof result === 'string' && isHtmlResultString(result) ? result : null;
        console.log(
            `[KennelListPage] ${this.kennelId}: ${html ? `${Buffer.byteLength(html)} B` : 'keine HTML-Ausgabe (Rueckfall Angular-Liste)'} in ${Date.now() - startedAt} ms`,
        );
        return html;
    }
}
