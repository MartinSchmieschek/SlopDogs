/**
 * `/kennels` antwortet sofort (KennelListPage, 17.12.): die letzte Ausgabe des Kennels liegt dauerhaft im Cache-Speicher
 * und fuellt das Memo beim Start ohne Lauf; nach einer Dog-Aenderung liefert die Seite die alte Ausgabe weiter und baut
 * im Hintergrund neu (stale-while-revalidate, einer zur Zeit); eine neue Kennel-Version verwirft sie. Der Fingerabdruck
 * ist der Code ohne Server-Stand und wird nur gerechnet, wenn sich ein Dog dieses Kennels geaendert hat.
 *
 * Die Seite laeuft mit einem Zaehl-Lauf und einem Zaehl-Fingerabdruck (keine Kennel-Laeufe); der Dauer-Eintrag liegt im
 * Speicher der Config (Cache-DB des Laufs). Der Hash ohne Server-Stand wird an den echten KennelFingerprints geprueft.
 */
import { SerializedDog, type IKennelConfig, type ISerializedDogConfig } from '@martinschmieschek/slopdogs-core/runtime';
import { randomUUID } from 'crypto';
import { Controller } from '../../api/Controller';
import { DogReferenceIndex } from '../../services/DogReferenceIndex';
import { KennelHttpCache } from '../../services/kennelCache/KennelHttpCache';
import type { IStore } from '../../store/IStore';
import type { IDogStatsStore } from '../../store/IKennelStatsStore';
import type { ICacheStore } from '../../config/cache/ICacheStore';
import { RamCacheStore } from '../../config/cache/RamCacheStore';
import type { KennelCacheClassifier } from '../../services/kennelCache/KennelCacheClassifier';
import { KennelFingerprints } from '../../services/kennelCache/KennelFingerprint';
import { KennelListPage, type KennelListCode } from '../../server-app/KennelListPage';
import { LANDING_FONT_CACHE_CONTROL, setLandingFontHeaders } from '../../server-app/httpFrontEnd.landing';
import type { ServerResponse } from 'http';
import type { TestResultSink } from './packageCandidates';

export interface KennelListPageTestDeps {
    /** Der Speicher der Config (Cache-DB); ohne: RAM. */
    cacheStore?: ICacheStore;
    /** Die Klassen des echten Lauf-Handlers (KennelRunHandler.cacheClasses) — fuer den Hash ohne Server-Stand. */
    cacheClasses: KennelCacheClassifier;
    /** Der Store der Dogs (derselbe, den cacheClasses liest) und die Base-Dogs: Speichern wie MCP save_node. */
    nodesStore?: IStore;
    baseDogsMap?: Map<string, unknown>;
}

/** Ein Lauf, der zaehlt und auf Zuruf wartet; die Ausgabe traegt die Laufnummer. */
class FakeRunner {
    runs = 0;

    constructor(private readonly label = 'lauf') {}
    private gate: Promise<void> | null = null;
    private open: (() => void) | null = null;

    hold(): void {
        this.gate = new Promise((resolve) => (this.open = resolve));
    }

    release(): void {
        this.open?.();
        this.gate = null;
    }

    /** `throw`: der Lauf wirft; `nothing`: er liefert nichts (Kennel privat, Lead leer). */
    outcome: 'html' | 'throw' | 'nothing' = 'html';

    /** Die Parameter des Laufs zaehlen hier nicht (LandingRunner). */
    async runLeadAsAnonymous(): Promise<unknown> {
        this.runs += 1;
        const run = this.runs;
        if (this.gate) await this.gate;
        if (this.outcome === 'throw') throw new Error('Lauf kaputt');
        if (this.outcome === 'nothing') return null;
        return `<!DOCTYPE html><html><body>${this.label}-${run}</body></html>`;
    }
}

/** Der Code des Kennels, von Hand gestellt; zaehlt die Abfragen. */
class FakeCode {
    calls = 0;
    kennelVersion = 'k1';
    hash = 'h1';
    lineages = ['dog-a', 'dog-b'];
    missing = false;
    server = 's1';
    foreign = false;
    cacheControl = 'private, max-age=300, stale-while-revalidate=86400';
    /** Der Fingerabdruck wirft (DB weg). */
    fail = false;
    private gate: Promise<void> | null = null;
    private open: (() => void) | null = null;

    /** Der naechste Aufruf rechnet sein Ergebnis sofort, liefert es aber erst nach release() (langsame DB beim Start). */
    holdNext(): void {
        this.gate = new Promise((resolve) => (this.open = resolve));
    }

    release(): void {
        this.open?.();
    }

    async code(): Promise<KennelListCode | null> {
        this.calls += 1;
        if (this.fail) throw new Error('DB weg');
        const result = this.result();
        const gate = this.gate;
        this.gate = null;
        if (gate) await gate;
        return result;
    }

    private result(): KennelListCode | null {
        return this.missing
            ? null
            : {
                  kennelVersion: this.kennelVersion,
                  hash: this.hash,
                  lineages: [...this.lineages],
                  server: this.server,
                  foreign: this.foreign,
                  cacheControl: this.cacheControl,
              };
    }
}

export class KennelListPageTests {
    private static readonly KENNEL = 'startup-kennel-list-page';

    constructor(
        private readonly addResult: TestResultSink,
        private readonly deps: KennelListPageTestDeps,
    ) {
        this.store = deps.cacheStore ?? new RamCacheStore();
    }

    /** Der Speicher der Config (sonst RAM); jeder Fall beginnt ohne Dauer-Eintrag. */
    private readonly store: ICacheStore;

    async run(): Promise<void> {
        const store = this.store;
        await this.check('Kennel-Liste: Start fuellt das Memo aus der gemerkten Ausgabe, ohne Lauf', () => this.warmCases(store));
        await this.check('Kennel-Liste: stale-while-revalidate nach Dog-Aenderung, einer zur Zeit, nichts geht verloren', () =>
            this.swrCases(store),
        );
        await this.check('Kennel-Liste: Fingerabdruck nur bei eigenen Dogs; neue Kennel-Version baut sofort neu, Loeschen verwirft', () =>
            this.fingerprintCases(store),
        );
        await this.check('Kennel-Liste: Lauf wirft oder liefert nichts -> Rueckfall, Dauer-Eintrag weg (Nira B1)', () =>
            this.withdrawCases(this.store),
        );
        await this.check(
            'Kennel-Liste: Deploy baut im Hintergrund neu, Start raeumt fremde Eintraege, fremde Dogs ohne Dauer-Eintrag',
            () => this.deployCases(this.store),
        );
        await this.check('Kennel-Liste: spaetes restore ueberschreibt nichts; Lauf mit Frist; Fingerabdruck scheitert begrenzt', () =>
            this.limitCases(this.store),
        );
        await this.check('Kennel-Liste: Hash des Codes ohne Server-Stand', () => this.codeHashCases());
        if (this.deps.nodesStore && this.deps.baseDogsMap)
            await this.check(
                'Kennel-Liste: Speichern ueber den Controller von MCP save_node baut sofort neu (Lineage, Version, Serie, Index-Fehler)',
                () => this.saveCases(this.store, this.deps.nodesStore!, this.deps.baseDogsMap!),
            );
        await this.check('Kennel-Liste: Schriften unter /static/landing eine Woche, sonst nichts', () => this.fontCases());
    }

    private async check(name: string, cases: () => Promise<void>): Promise<void> {
        try {
            await this.cleanup(this.store);
            await cases();
            this.addResult(name, true);
        } catch (err) {
            this.addResult(name, false, err instanceof Error ? err.message : String(err));
        } finally {
            await this.cleanup(this.store);
        }
    }

    /**
     * Live-Befund 17.12.: nach MCP save_node lieferte /kennels die alte Huelle bis zum Takt. Hier der echte Weg: derselbe
     * Controller (mit Referenzindex), den save_node ruft, der echte Fingerabdruck (codeOf) und die Seite am onChange des
     * Index — die neue Seite muss kommen, ohne dass jemand /kennels fragt.
     */
    private async saveCases(store: ICacheStore, nodesStore: IStore, baseDogsMap: Map<string, unknown>): Promise<void> {
        const W = KennelListPageTests;
        const refIndex = new DogReferenceIndex(nodesStore as unknown as IDogStatsStore, nodesStore, baseDogsMap);
        const nodes = new Controller<ISerializedDogConfig>(nodesStore, SerializedDog.name, true, { refIndex });
        // Ein Index, dessen Referenzen nicht geschrieben werden koennen (DB weg): gespeichert ist der Dog trotzdem.
        const kaputterStore = new Proxy(nodesStore, {
            get: (target, prop) => {
                if (prop === 'replaceReferences') return async () => Promise.reject(new Error('Referenzen: DB weg'));
                const value = (target as unknown as Record<string | symbol, unknown>)[prop];
                return typeof value === 'function' ? value.bind(target) : value;
            },
        });
        const kaputterIndex = new DogReferenceIndex(kaputterStore as unknown as IDogStatsStore, nodesStore, baseDogsMap);
        const nodesKaputt = new Controller<ISerializedDogConfig>(nodesStore, SerializedDog.name, true, { refIndex: kaputterIndex });
        const created: string[] = [];
        const neu = async (name: string): Promise<{ lineage: string; version: string }> => {
            const r = await nodes.create({
                displayName: name,
                theRun: 'return { v: 1 };',
                parentsRequired: [],
                parentsOptional: [],
                visibility: 'public',
            } as never);
            if (!r.ok || !r.data) throw new Error(`${name} nicht angelegt: ${r.error}`);
            const lineage = String((r.data as unknown as { lineageId: string }).lineageId);
            created.push(lineage);
            return { lineage, version: String(r.data.id) };
        };
        try {
            const a = await neu('StartupKlSaveA');
            const b = await neu('StartupKlSaveB');
            const fingerprints = new KennelFingerprints(this.deps.cacheClasses, () => 'server', 0);
            const config = {
                id: 'startup-kl-save-v1',
                lineageId: KennelListPageTests.KENNEL,
                dogIds: [a.lineage, b.lineage],
                visibility: 'public',
            } as unknown as IKennelConfig;
            const runner = new FakeRunner('gespeichert');
            const page = new KennelListPage({ kennelId: KennelListPageTests.KENNEL, enabled: true, memoMs: 600_000 });
            page.use(
                runner,
                {
                    code: async () => ({
                        kennelVersion: String(config.id),
                        server: 's',
                        cacheControl: KennelHttpCache.REVALIDATE,
                        ...(await fingerprints.codeOf(config)),
                    }),
                },
                store,
            );
            refIndex.onChange((change) => page.markChanged(change));
            kaputterIndex.onChange((change) => page.markChanged(change));
            await page.warm(5_000);
            expect(page.peek()?.includes('gespeichert-1') === true, 'Start: erste Seite');
            // save_node gibt die Lineage oder eine Versions-GUID weiter, dazu theRun (wie mcp/tools/nodes.ts).
            const speichere = async (ctl: Controller<ISerializedDogConfig>, id: string, n: number) => {
                const r = await ctl.save({ id, theRun: `return { v: ${n} };`, parentsRequired: [], parentsOptional: [] } as never);
                if (!r.ok) throw new Error(`Speichern ${id}: ${r.error}`);
            };
            await speichere(nodes, a.lineage, 2);
            await W.waitFor('per Lineage: neue Seite ohne Anfrage', () => page.peek()?.includes('gespeichert-2') === true);
            await speichere(nodes, b.version, 3);
            await W.waitFor('per Versions-GUID: neue Seite ohne Anfrage', () => page.peek()?.includes('gespeichert-3') === true);
            // Serie (live: 13 Dogs hintereinander): Aenderungen waehrend des Laufs fuehren zu genau einem Lauf danach.
            runner.hold();
            await speichere(nodes, a.lineage, 4);
            await W.waitFor('Serie: Lauf 4 begonnen', () => runner.runs === 4);
            await speichere(nodes, b.lineage, 5);
            await speichere(nodes, a.lineage, 6);
            runner.release();
            await W.waitFor('Serie: danach ohne Anfrage der letzte Stand', () => page.peek()?.includes('gespeichert-5') === true);
            await W.pause();
            expect(runner.runs === 5, `Serie: ${runner.runs} Laeufe (erwartet 5)`);
            // Der Index scheitert beim Schreiben: die Seite hoert trotzdem davon.
            const warn = console.warn;
            console.warn = () => undefined;
            try {
                await speichere(nodesKaputt, a.lineage, 7);
            } finally {
                console.warn = warn;
            }
            await W.waitFor('Index-Fehler: neue Seite trotzdem', () => page.peek()?.includes('gespeichert-6') === true);
            // Spalte und Konfig nennen verschiedene Lineages (Altbestand): /kennels hoert auf beide.
            const spalte = randomUUID();
            const konfig = randomUUID();
            await nodesStore.save({
                id: randomUUID(),
                type: SerializedDog.name,
                lineageId: spalte,
                displayName: 'StartupKlSaveAlias',
                serializedDogConfig: JSON.stringify({ lineageId: konfig, displayName: 'StartupKlSaveAlias', theRun: 'return 1;' }),
                visibility: 'public',
                createdAt: new Date(),
            } as never);
            created.push(spalte);
            const code = await fingerprints.codeOf({ ...config, dogIds: [spalte] } as IKennelConfig);
            expect(code.lineages.includes(spalte) && code.lineages.includes(konfig), `Alias: ${code.lineages.join(', ')}`);
        } finally {
            for (const lineage of created) await nodes.deleteRef(lineage).catch(() => undefined);
        }
    }

    private page(store: ICacheStore, runner: FakeRunner, code: FakeCode, renderTimeoutMs?: number): KennelListPage {
        const page = new KennelListPage({ kennelId: KennelListPageTests.KENNEL, enabled: true, memoMs: 600_000, renderTimeoutMs });
        page.use(runner, { code: () => code.code() }, store);
        return page;
    }

    /** Wartet mit Frist auf eine Bedingung (Hintergrund-Neuaufbau, Schreiben in den Cache-Speicher). */
    private static async waitFor(what: string, condition: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
        const until = Date.now() + ms;
        while (!(await condition())) {
            if (Date.now() > until) throw new Error(`nach ${ms} ms nicht erreicht: ${what}`);
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
    }

    /** Laesst Hintergrundarbeit laufen, wenn geprueft wird, dass nichts passiert. */
    private static async pause(ms = 50): Promise<void> {
        await new Promise((resolve) => setTimeout(resolve, ms));
    }

    private static savedKey(): string {
        return `${KennelListPage.SAVED_PREFIX}${KennelListPageTests.KENNEL}:v${KennelListPage.EPOCH}`;
    }

    /** Liegt die Ausgabe mit diesem Text dauerhaft im Speicher? */
    private static async saved(store: ICacheStore, text: string): Promise<boolean> {
        const record = await store.get(KennelListPageTests.savedKey());
        return record !== null && record !== undefined && record.value.includes(text);
    }

    private async warmCases(store: ICacheStore): Promise<void> {
        const W = KennelListPageTests;
        const runner = new FakeRunner();
        const code = new FakeCode();
        const first = this.page(store, runner, code);
        await first.warm(5_000);
        expect(runner.runs === 1, `frische DB: ein Lauf beim Start, nicht ${runner.runs}`);
        expect(code.calls === 1, `frische DB: ein Fingerabdruck beim Start, nicht ${code.calls}`);
        expect(first.peek()?.includes('lauf-1') === true, 'Memo nach dem Start gefuellt');
        await W.waitFor('Ausgabe gemerkt', () => W.saved(store, 'lauf-1'));

        // Neustart ohne Aenderung (auch nach einem Deploy: kein Server-Stand im Schluessel): kein Lauf, dieselbe Seite.
        const restartRunner = new FakeRunner();
        const restarted = this.page(store, restartRunner, code);
        await restarted.warm(5_000);
        await W.pause();
        expect(restartRunner.runs === 0, `Neustart: ${restartRunner.runs} Laeufe statt keinem`);
        expect(restarted.peek()?.includes('lauf-1') === true, 'Neustart: die gemerkte Seite steht sofort');

        // Ein Dog wurde geaendert, waehrend der Dienst stand: die alte Seite sofort, der Lauf im Hintergrund.
        code.hash = 'h2';
        const changedRunner = new FakeRunner('neu');
        changedRunner.hold();
        const changed = this.page(store, changedRunner, code);
        await changed.warm(5_000);
        expect(changed.peek()?.includes('lauf-1') === true, 'geaendert: der Start wartet nicht auf den Lauf');
        changedRunner.release();
        await W.waitFor('geaendert: danach die neue Seite', () => changed.peek()?.includes('neu-1') === true);
        await W.waitFor('geaendert: neue Ausgabe gemerkt', () => W.saved(store, 'neu-1'));
        expect(changedRunner.runs === 1, `geaendert: ${changedRunner.runs} Laeufe`);

        // Deploy mit neuem Kennel-Code (Reseed, neue Kennel-Version): erst die alte Seite, der neue Lauf im Hintergrund.
        code.kennelVersion = 'k2';
        const markRunner = new FakeRunner('marke');
        markRunner.hold();
        const marked = this.page(store, markRunner, code);
        await marked.warm(5_000);
        expect(marked.peek()?.includes('neu-1') === true, 'neue Kennel-Version beim Start: erst die alte Seite');
        markRunner.release();
        await W.waitFor('neue Kennel-Version beim Start: danach der neue Lauf', () => marked.peek()?.includes('marke-1') === true);
        expect(markRunner.runs === 1, `neue Kennel-Version beim Start: ${markRunner.runs} Laeufe`);
        await W.waitFor('neue Kennel-Version gemerkt', () => W.saved(store, 'marke-1'));

        // Reseed (loescht und legt neu an, vor listen()): der Start danach zeigt die alte Seite, der Lauf geht im Hintergrund.
        marked.forget();
        code.kennelVersion = 'k3';
        const reseedRunner = new FakeRunner('reseed');
        reseedRunner.hold();
        const reseeded = this.page(store, reseedRunner, code);
        await reseeded.warm(5_000);
        expect(reseeded.peek()?.includes('marke-1') === true, 'Reseed: erst die alte Seite');
        reseedRunner.release();
        await W.waitFor('Reseed: danach der neue Lauf', () => reseeded.peek()?.includes('reseed-1') === true);
        await W.waitFor('Reseed gemerkt', () => W.saved(store, 'reseed-1'));

        // Eine Ausgabe unter einer anderen EPOCH zaehlt nicht: ohne Dauer-Eintrag wartet der Start auf den Lauf.
        await store.delete(W.savedKey());
        const freshRunner = new FakeRunner('frisch');
        const fresh = this.page(store, freshRunner, code);
        await fresh.warm(5_000);
        expect(freshRunner.runs === 1 && fresh.peek()?.includes('frisch-1') === true, 'ohne Dauer-Eintrag: Lauf beim Start');
        await W.waitFor('frisch gemerkt', () => W.saved(store, 'frisch-1'));
    }

    private async swrCases(store: ICacheStore): Promise<void> {
        const W = KennelListPageTests;
        const runner = new FakeRunner();
        const code = new FakeCode();
        const page = this.page(store, runner, code);
        await page.warm(5_000);
        await W.waitFor('Ausgabe gemerkt', () => W.saved(store, 'lauf-1'));
        const callsBefore = code.calls;

        // Ein eigener Dog bekommt eine neue Version: die naechste Anfrage bekommt sofort die alte Seite.
        code.hash = 'h2';
        runner.hold();
        page.markChanged({ kind: 'dog', key: 'dog-a' });
        const stale = await page.page();
        expect(stale?.includes('lauf-1') === true, `SWR: alte Seite sofort, nicht ${stale?.slice(0, 60)}`);
        // Zweite Anfrage und eine Aenderung waehrend des Neuaufbaus: kein zweiter Lauf, aber die Aenderung bleibt stehen.
        expect((await page.page())?.includes('lauf-1') === true, 'SWR: auch die zweite Anfrage wartet nicht');
        await W.waitFor('SWR: der Neuaufbau laeuft', () => runner.runs === 2);
        code.hash = 'h3';
        page.markChanged({ kind: 'dog', key: 'dog-b' });
        await W.pause();
        expect(runner.runs === 2, `SWR: genau ein Neuaufbau zur Zeit (${runner.runs - 1})`);
        runner.release();
        // Die Aenderung waehrend des Laufs ist nicht verloren: gleich danach ein dritter Lauf, ohne Anfrage.
        await W.waitFor('Aenderung waehrend des Laufs: dritter Lauf', () => page.peek()?.includes('lauf-3') === true);
        await W.pause();
        expect(runner.runs === 3, `Aenderung waehrend des Laufs: ${runner.runs} Laeufe`);
        expect(code.calls - callsBefore === 2, `Fingerabdruck je Neuaufbau einmal (${code.calls - callsBefore})`);
        await W.waitFor('lauf-3 gemerkt', () => W.saved(store, 'lauf-3'));
    }

    private async fingerprintCases(store: ICacheStore): Promise<void> {
        const W = KennelListPageTests;
        const runner = new FakeRunner();
        const code = new FakeCode();
        const page = this.page(store, runner, code);
        await page.warm(5_000);
        await W.waitFor('Ausgabe gemerkt', () => W.saved(store, 'lauf-1'));
        const calls = code.calls;

        // Fremde Dogs und fremde Kennels: kein Fingerabdruck, kein Lauf.
        page.markChanged({ kind: 'dog', key: 'fremder-dog' });
        page.markChanged({ kind: 'kennel', key: 'fremder-kennel' });
        await page.page();
        await W.pause();
        expect(code.calls === calls && runner.runs === 1, `fremde Aenderung: ${code.calls - calls} Abdruecke, ${runner.runs} Laeufe`);

        // Eigener Dog ohne neuen Code (z. B. nur gespeichert): ein Abdruck, kein Lauf.
        page.markChanged({ kind: 'dog', key: 'dog-b' });
        await page.page();
        await W.waitFor('gleicher Code: ein Abdruck', () => code.calls === calls + 1);
        await W.pause();
        expect(code.calls === calls + 1 && runner.runs === 1, `gleicher Code: ${code.calls - calls} Abdruecke, ${runner.runs} Laeufe`);

        // Neue Version des Kennels selbst: die alte Seite bleibt, der neue Lauf startet sofort, ohne Anfrage.
        code.kennelVersion = 'k2';
        runner.hold();
        page.markChanged({ kind: 'kennel', key: KennelListPageTests.KENNEL });
        expect(page.peek()?.includes('lauf-1') === true, 'neue Kennel-Version: die alte Seite bis zum Lauf');
        await W.waitFor('neue Kennel-Version: Lauf ohne Anfrage', () => runner.runs === 2);
        runner.release();
        await W.waitFor('neue Kennel-Version: danach die neue Seite', () => page.peek()?.includes('lauf-2') === true);
        await W.waitFor('lauf-2 gemerkt', () => W.saved(store, 'lauf-2'));

        // Kennel geloescht: Memo und Dauer-Eintrag weg, die Seite faellt zurueck (null).
        code.missing = true;
        page.forget();
        expect((await page.page()) === null, 'geloescht: Rueckfall');
        await W.waitFor('geloescht: Dauer-Eintrag weg', async () => (await store.get(W.savedKey())) == null);
        const afterDelete = this.page(store, new FakeRunner('tot'), code);
        await afterDelete.warm(5_000);
        expect(afterDelete.peek() === null, 'geloescht: auch nach dem Neustart keine alte Seite');
    }

    /** Nira B1: was nicht mehr laufen darf, kommt auch nach dem Neustart nicht wieder. */
    private async withdrawCases(store: ICacheStore): Promise<void> {
        const W = KennelListPageTests;
        // Lauf wirft nach einer Code-Aenderung: Memo und Dauer-Eintrag fallen (Rueckfall), auch fuer den naechsten Start.
        const runner = new FakeRunner();
        const code = new FakeCode();
        const page = this.page(store, runner, code);
        await page.warm(5_000);
        await W.waitFor('Ausgabe gemerkt', () => W.saved(store, 'lauf-1'));
        code.hash = 'h2';
        runner.outcome = 'throw';
        page.markChanged({ kind: 'dog', key: 'dog-a' });
        expect((await page.page())?.includes('lauf-1') === true, 'wirft: die Anfrage davor bekommt noch die alte Seite');
        await W.waitFor('wirft: Rueckfall', () => page.peek() === null && runner.runs === 2);
        await W.waitFor('wirft: Dauer-Eintrag weg', async () => (await store.get(W.savedKey())) == null);
        expect((await page.page()) === null, 'wirft: die naechste Anfrage faellt zurueck, ohne zu warten');
        const restartRunner = new FakeRunner('neu');
        restartRunner.outcome = 'throw';
        const restarted = this.page(store, restartRunner, code);
        await restarted.warm(5_000);
        expect(restarted.peek() === null, 'wirft: auch nach dem Neustart keine alte Seite');

        // Lauf liefert nichts (privat, Lead leer): ebenso.
        const second = new FakeRunner('zwei');
        const page2 = this.page(store, second, code);
        await page2.warm(5_000);
        await W.waitFor('neu gemerkt', () => W.saved(store, 'zwei-1'));
        code.hash = 'h3';
        second.outcome = 'nothing';
        page2.markChanged({ kind: 'dog', key: 'dog-b' });
        await page2.page();
        await W.waitFor('nichts: Rueckfall', () => page2.peek() === null && second.runs === 2);
        await W.waitFor('nichts: Dauer-Eintrag weg', async () => (await store.get(W.savedKey())) == null);
    }

    /** Nira B2 und C5: ein Deploy baut im Hintergrund neu; fremde Eintraege fallen beim Start; fremde Dogs ohne Dauer-Eintrag. */
    private async deployCases(store: ICacheStore): Promise<void> {
        const W = KennelListPageTests;
        const code = new FakeCode();
        const first = this.page(store, new FakeRunner(), code);
        await first.warm(5_000);
        await W.waitFor('Ausgabe gemerkt', () => W.saved(store, 'lauf-1'));

        // Anderer Server-Stand (Deploy mit Fix in Server oder core, Kennel unveraendert): sofort alt, dann neu.
        code.server = 's2';
        const now = Date.now();
        const stale = (key: string) => store.set(key, { value: '{}', expiresAt: now + 60_000, group: key, sizeBytes: 2, lastHitAt: now });
        const otherEpoch = `${KennelListPage.SAVED_PREFIX}${KennelListPageTests.KENNEL}:v0`;
        const otherKennel = `${KennelListPage.SAVED_PREFIX}startup-anderer-kennel:v${KennelListPage.EPOCH}`;
        await stale(otherEpoch);
        await stale(otherKennel);
        const deployRunner = new FakeRunner('deploy');
        deployRunner.hold();
        const deployed = this.page(store, deployRunner, code);
        await deployed.warm(5_000);
        expect(deployed.peek()?.includes('lauf-1') === true, 'Deploy: erst die alte Seite');
        expect((await store.get(otherEpoch)) == null, 'Start: Eintrag einer anderen EPOCH geloescht');
        expect((await store.get(otherKennel)) != null, 'Start: Eintraege anderer Kennels bleiben (echter Dauer-Eintrag im Dienst)');
        await store.delete(otherKennel);
        expect(await W.saved(store, 'lauf-1'), 'Start: der eigene Eintrag bleibt');
        deployRunner.release();
        await W.waitFor('Deploy: danach neu', () => deployed.peek()?.includes('deploy-1') === true);
        await W.waitFor('Deploy: neu gemerkt', () => W.saved(store, 'deploy-1'));

        // Ein eigener Dog mit Besitzer: kein Dauer-Eintrag; der Start nutzt keinen und laeuft selbst.
        code.foreign = true;
        code.hash = 'h-fremd';
        const foreignRunner = new FakeRunner('fremd');
        const foreign = this.page(store, foreignRunner, code);
        await foreign.warm(5_000);
        expect(foreignRunner.runs === 1 && foreign.peek()?.includes('fremd-1') === true, 'fremder Dog: Lauf beim Start statt alter Seite');
        await W.pause();
        expect((await store.get(W.savedKey())) == null, 'fremder Dog: kein Dauer-Eintrag');
    }

    /** Nira C10, C12: ein spaetes restore() ueberschreibt nichts; ein haengender Lauf und ein dauerhaft scheiternder Fingerabdruck. */
    private async limitCases(store: ICacheStore): Promise<void> {
        const W = KennelListPageTests;
        const code = new FakeCode();
        const first = this.page(store, new FakeRunner(), code);
        await first.warm(5_000);
        await W.waitFor('Ausgabe gemerkt', () => W.saved(store, 'lauf-1'));

        // C10: restore haengt ueber die Frist von warm; inzwischen wird der Kennel privat, eine Anfrage entscheidet: Rueckfall.
        const lateRunner = new FakeRunner('spaet');
        const late = this.page(store, lateRunner, code);
        code.holdNext();
        await late.warm(20);
        code.missing = true;
        expect((await late.page()) === null, 'spaet: die Anfrage entscheidet (Kennel privat)');
        await W.waitFor('spaet: Dauer-Eintrag weg', async () => (await store.get(W.savedKey())) == null);
        code.release();
        await W.pause();
        expect(late.peek() === null, 'spaet: restore bringt die alte Seite nicht zurueck');
        expect((await store.get(W.savedKey())) == null, 'spaet: restore schreibt den Eintrag nicht zurueck');
        code.missing = false;

        // C12: der Lauf haengt bei geaendertem Code -> nach der Frist Rueckfall, Dauer-Eintrag weg.
        const hangRunner = new FakeRunner('haengt');
        const hang = this.page(store, hangRunner, code, 50);
        await hang.warm(5_000);
        await W.waitFor('haengt: erst gemerkt', () => W.saved(store, 'haengt-1'));
        code.hash = 'h-haengt';
        hangRunner.hold();
        hang.markChanged({ kind: 'dog', key: 'dog-a' });
        await hang.page();
        await W.waitFor('haengt: Rueckfall nach der Frist', () => hang.peek() === null);
        await W.waitFor('haengt: Dauer-Eintrag weg', async () => (await store.get(W.savedKey())) == null);
        hangRunner.release();

        // C12: der Fingerabdruck wirft dauerhaft -> die alte Seite steht hoechstens MAX_CODE_FAILURES Pruefungen lang.
        const failRunner = new FakeRunner('fp');
        const fail = this.page(store, failRunner, code);
        await fail.warm(5_000);
        await W.waitFor('fp: gemerkt', () => W.saved(store, 'fp-1'));
        code.fail = true;
        for (let i = 1; i <= KennelListPage.MAX_CODE_FAILURES; i++) {
            const before = code.calls;
            fail.markChanged();
            await fail.page();
            await W.waitFor(`fp: Pruefung ${i}`, () => code.calls === before + 1);
            await W.pause(20);
            const stillThere = fail.peek()?.includes('fp-1') === true;
            if (i < KennelListPage.MAX_CODE_FAILURES) expect(stillThere, `fp: nach ${i} Fehlern bleibt die Seite`);
        }
        await W.waitFor('fp: nach MAX_CODE_FAILURES faellt die Seite', () => fail.peek() === null);
        await W.waitFor('fp: Dauer-Eintrag weg', async () => (await store.get(W.savedKey())) == null);
        code.fail = false;
    }

    private async codeHashCases(): Promise<void> {
        const config = {
            id: 'startup-kl-version',
            lineageId: 'startup-kl',
            dogIds: ['base:QueryRetriever'],
            visibility: 'public',
        } as unknown as IKennelConfig;
        const a = new KennelFingerprints(this.deps.cacheClasses, () => 'server-a', 0);
        const b = new KennelFingerprints(this.deps.cacheClasses, () => 'server-b', 0);
        const [codeA, codeB, fullA, fullB] = await Promise.all([a.codeOf(config), b.codeOf(config), a.of(config), b.of(config)]);
        expect(codeA.hash === codeB.hash, 'codeOf haengt nicht am Server-Stand');
        expect(fullA.hash !== fullB.hash, 'der Ergebnis-Cache behaelt den Server-Stand');
        const other = await a.codeOf({ ...config, id: 'startup-kl-version-2' } as IKennelConfig);
        expect(other.hash !== codeA.hash, 'codeOf aendert sich mit der Kennel-Version');
    }

    private async fontCases(): Promise<void> {
        const header = (file: string): string | null => {
            let value: string | null = null;
            setLandingFontHeaders({ setHeader: (_name: string, v: string) => (value = v) } as unknown as ServerResponse, file);
            return value;
        };
        expect(header('/srv/public/landing/bebas-neue.woff2') === LANDING_FONT_CACHE_CONTROL, 'woff2 der Landing');
        expect(header('C:\\srv\\public\\landing\\courier-prime-400.woff2') === LANDING_FONT_CACHE_CONTROL, 'woff2 unter Windows');
        expect(header('/srv/public/landing/index.html') === null, 'index.html bleibt');
        expect(header('/srv/public/swagrid.png') === null, 'andere Dateien bleiben');
    }

    private async cleanup(store: ICacheStore): Promise<void> {
        await store.delete(KennelListPageTests.savedKey()).catch(() => undefined);
    }
}

function expect(condition: boolean, message: string): void {
    if (!condition) throw new Error(message);
}
