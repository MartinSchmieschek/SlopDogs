/**
 * Kennel-Liste per Datenbank (PLAN Teil 1, 14.12.): GET /api/kennels, MCP list_kennels und die Landing fragen die Tabelle
 * KennelKopf in SQL. Geprueft am echten Store (Testdatenbank des Laufs):
 *
 * 1. Vergleich alt/neu: die alte Liste (alle Versionen, Kopf je Lineage in JS, volle Zeilen, Rechte, Stats und
 *    ListQuery.apply — sie lebt nur noch hier, als Referenz) gegen den Dienst KennelListe. Gleiche Sieger, gleiche Sicht
 *    je Aufrufer (anonym, Owner, Editor, Viewer, Runner, Fremder, Super-User), gleiche Reihenfolge und total ueber alle
 *    Sortierungen, Richtungen, Filter und Seiten — REST, MCP und Landing. Einzige gewollte Abweichung: Texte sortiert SQL
 *    nach Bytes, die alte Liste nach Sprachregeln (localeCompare); die Referenz sortiert deshalb ebenfalls nach Bytes.
 * 2. Rechte: total verraet keine fremden privaten Kennels; run-only nur mit Name, Emoji, Beschreibung.
 * 3. Kopf-Pflege: nach save, neuer Version, Zweig, heal, rename, freeze, Bewertung, Flush, Delete und Statistik-Loeschen
 *    findet der Abgleich nichts zu korrigieren; ein leerer KennelKopf wird vom Abgleich vollstaendig gefuellt (Backfill).
 *    Der periodische Abgleich (KennelKopfAbgleichTakt, Issue #32) korrigiert einen verfaelschten Kopf, laeuft nie
 *    doppelt, uebersteht Fehler und haelt den Prozess nicht am Leben.
 * 4. Die alten Listen-Tests (entfernt in ef9f8af): ListQuery nach Zahlen, usage, list_kennels usage nur ueber
 *    ausfuehrbaren Kennels, list_collaborators hinter canRead.
 */
import type { IStore } from '../../store/IStore';
import type { IKennelStatsStore } from '../../store/IKennelStatsStore';
import type { Controller } from '../../api/Controller';
import type { KennelController } from '../../api/KennelController';
import { KennelRunHandler, type IKennelRunDeps } from '../../api/routes/KennelRunHandler';
import { LandingRouteHandler, type LandingEntry } from '../../api/routes/LandingRouteHandler';
import { ListQuery, USAGE_FILTERS } from '../../api/routes/ListQuery';
import { KennelCallCounter } from '../../services/KennelCallCounter';
import { KennelStatsService } from '../../services/KennelStatsService';
import { KennelFavoriteService } from '../../services/KennelFavoriteService';
import { KennelListe } from '../../services/KennelListe';
import { KennelKopfAbgleichTakt } from '../../services/KennelKopfAbgleichTakt';
import { accessOf, filterRunnable, runView, withMyRights } from '../../mcp/auth/visibility';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { getKennelTools } from '../../mcp/tools/kennels';
import { getAclTools } from '../../mcp/tools/acl';
import type { ToolDeps } from '../../mcp/tools/types';
import type { ISerializedDogConfig } from '@martinschmieschek/slopdogs-core/runtime';
import type { TestResultSink } from './packageCandidates';
import { KennelProjekt } from '../../services/KennelProjekt';

/** Ein Listeneintrag, wie ihn Referenz und Dienst liefern — lose, der Test liest nur. */
type Eintrag = Record<string, unknown> & { id: string; lineageId?: string };
/** Der Umschlag von GET /api/kennels. */
type Antwort = { ok?: boolean; data: Eintrag[]; total?: number; limit?: number; offset?: number };
/** Die Kopf-Metadaten einer Version (findVersionHeaders). */
type VersionKopf = { id: string; lineageId?: string | null; parentId?: string | null; createdAt?: unknown; updatedAt?: unknown };
/** Was der Test an privaten Stellen anfasst: die Referenz-Formung und die Testdatenbank. */
type Intern = {
    parseEntity(row: unknown): Eintrag;
    prisma: {
        kennelKopf: {
            findMany(args: object): Promise<unknown[]>;
            deleteMany(args: object): Promise<{ count: number }>;
            update(args: object): Promise<unknown>;
        };
        kennelKopfZugang: { findMany(args: object): Promise<unknown[]>; deleteMany(args: object): Promise<{ count: number }> };
    };
};

export interface KennelListeTestDeps {
    nodesStore: IStore;
    /** Der echte Store (PrismaStore): Kennels, KennelKopf, Aufrufe, Sterne, Favoriten. */
    kennelsStore: IStore & IKennelStatsStore;
    nodesController: Controller<ISerializedDogConfig>;
    kennelsController: KennelController;
    baseDogsMap: IKennelRunDeps['baseDogsMap'];
    /** ToolDeps fuer MCP-Werkzeuge; kennelStats und kennelListe setzt der Test selbst. */
    toolDepsFor: (runHandler: KennelRunHandler, prisma?: unknown) => ToolDeps;
}

const KENNEL = 'KennelConfig';
const DAY = 86_400_000;
/** Felder, die die schlanke Liste nicht mehr traegt (getById und get_kennel_* liefern sie). */
const SCHWER = ['task', 'nodes', 'edges', 'defaultBody'];

const user = (id: string, isSuperUser = false): AuthCtx => ({
    user: { id, email: `${id.toLowerCase()}@test.invalid`, name: null },
    isSuperUser,
});
const ANON: AuthCtx = { user: null, isSuperUser: false };

/**
 * Die alte Liste (bis 14.12. KennelController.list): alle Versionen als Kopf-Metadaten, Kopf je Lineage in JS
 * (Blaetter der parentId-Kette, dann max(createdAt, updatedAt), dann die groessere id), danach die vollen Zeilen.
 */
class AlteKennelListe {
    constructor(
        private readonly store: IStore,
        private readonly controller: KennelController,
    ) {}

    async alle(): Promise<Eintrag[]> {
        const headers = (await this.store.findVersionHeaders(KENNEL)) as VersionKopf[];
        const byLineage = new Map<string, VersionKopf[]>();
        for (const r of headers) {
            const key = r.lineageId || r.id;
            if (!byLineage.has(key)) byLineage.set(key, []);
            byLineage.get(key)!.push(r);
        }
        const winnerIds = [...byLineage.values()].map((group) => AlteKennelListe.pick(group).id as string);
        const fullById = new Map(((await this.store.findRowsByIds(winnerIds)) as Eintrag[]).map((r) => [r.id, r]));
        const entities: Eintrag[] = [];
        for (const id of winnerIds) {
            const row = fullById.get(id);
            if (!row) continue;
            const parsed = (this.controller as unknown as Intern).parseEntity(row);
            if (row.id) parsed.id = row.id;
            parsed.lineageId = row.lineageId;
            entities.push(parsed);
        }
        return entities;
    }

    static pick(rows: VersionKopf[]): VersionKopf {
        if (rows.length === 1) return rows[0];
        const time = (v: unknown) => (v ? new Date(v as string).getTime() : 0);
        const rank = (row: VersionKopf) => Math.max(time(row.createdAt), time(row.updatedAt));
        const leaves = rows.filter((r) => !rows.some((x) => x.parentId === r.id));
        const candidates = leaves.length > 0 ? leaves : rows;
        return candidates.reduce((best, cur) => {
            const bt = rank(best);
            const ct = rank(cur);
            if (ct > bt) return cur;
            if (ct < bt) return best;
            return String(cur.id) > String(best.id) ? cur : best;
        });
    }
}

/** ListQuery vergleicht Texte mit localeCompare; die Referenz sortiert wie SQL nach Bytes (UTF-8). */
function mitBytevergleich<T>(work: () => T): T {
    const lq = ListQuery as unknown as { compare: (a: string | number, b: string | number) => number };
    const original = lq.compare;
    lq.compare = (a: string | number, b: string | number) =>
        typeof a === 'number' && typeof b === 'number'
            ? a - b
            : Buffer.compare(Buffer.from(String(a), 'utf8'), Buffer.from(String(b), 'utf8'));
    try {
        return work();
    } finally {
        lq.compare = original;
    }
}

/** JSON mit sortierten Schluesseln — die Reihenfolge der Felder ist kein Unterschied. */
function kanonisch(value: unknown): string {
    return JSON.stringify(value, (_key, v) =>
        v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)
            ? Object.fromEntries(
                  Object.keys(v)
                      .sort()
                      .map((k) => [k, v[k]]),
              )
            : v,
    );
}

function ohneSchweres(view: Eintrag): Eintrag {
    const out = { ...view };
    for (const k of SCHWER) delete out[k];
    return out;
}

export class KennelListeTests {
    private readonly p = `kl-${Date.now().toString(36)}`;
    /** Alle Versionen, die der Test anlegt — das Aufraeumen loescht genau diese. */
    private readonly versions = new Set<string>();
    private readonly lineages = new Set<string>();

    constructor(
        private readonly addResult: TestResultSink,
        private readonly deps: KennelListeTestDeps,
    ) {}

    async run(): Promise<void> {
        this.testListQuerySortsAndFiltersByStats();
        this.testListQueryUsageFiltersKennels();
        await this.testListCollaboratorsGated();
        await this.testListKennelsUsageRespectsRights();
        try {
            await this.fixture();
            await this.testAbgleichFindetNichts();
            await this.testVergleichAltNeu();
            await this.testRechte();
            await this.testBackfill();
            await this.testPeriodischerAbgleich();
        } finally {
            await this.cleanup();
        }
    }

    // --- Fixture ------------------------------------------------------------------------------------------------

    private store(): IStore & IKennelStatsStore {
        return this.deps.kennelsStore;
    }

    private async saveRow(row: Record<string, unknown>): Promise<void> {
        await this.store().save({ type: KENNEL, ...row });
        this.versions.add(String(row.id));
        this.lineages.add(String(row.lineageId ?? row.id));
    }

    /**
     * Ein Bestand mit allen Faellen der Kopf-Regel und der Rechte: oeffentlich, privat mit Editor/Viewer, run-only,
     * privat mit Runner, Community, eingefroren, mehrere Versionen, Zweig (zwei Blaetter), Gleichstand der Zeit (id
     * entscheidet), heal (updatedAt), rename, Altform ohne Kennel-Spalten, Altzeile ohne lineageId, geloeschte Version,
     * geloeschter Kennel; dazu Aufrufe (heute, vor 40 Tagen), Sterne und Favoriten.
     */
    private async fixture(): Promise<void> {
        const p = this.p;
        const c = this.deps.kennelsController;
        const t0 = Date.now() - 10 * DAY;
        const at = (minutes: number) => new Date(t0 + minutes * 60_000).toISOString();
        const base = {
            dogIds: ['base:QueryRetriever'],
            task: 'schwer '.repeat(50),
            nodes: '[{"id":"n"}]',
            edges: '[]',
            defaultBody: '{"a":1}',
        };

        // Ueber den Controller (Schreibwege wie im Betrieb).
        const created = [
            {
                id: `${p}-alpha`,
                name: 'Kl Alpha Wetter',
                description: 'regen und sonne',
                visibility: 'public' as const,
                ownerId: 'KLO',
                emoji: '🌦',
            },
            {
                id: `${p}-geheim`,
                name: 'Kl Geheim',
                description: 'nur fuer wenige',
                visibility: 'private' as const,
                ownerId: 'KLO',
                editors: ['KLE'],
                viewers: ['KLV'],
            },
            {
                id: `${p}-runonly`,
                name: 'Kl Runner Wetter',
                description: 'nur ausfuehren',
                visibility: 'run-only' as const,
                ownerId: 'KLO',
                defaultQuery: { secret: 'kl-geheim-default' },
            },
            { id: `${p}-laeufer`, name: 'Kl Laeufer', visibility: 'private' as const, ownerId: 'KLO', runners: ['KLR'] },
            { id: `${p}-fremd`, name: 'Kl Fremd', visibility: 'private' as const, ownerId: 'KLF' },
            { id: `${p}-frost`, name: 'Kl Frost', visibility: 'public' as const, ownerId: 'KLO' },
            { id: `${p}-weg`, name: 'Kl Weg', visibility: 'public' as const, ownerId: 'KLO' },
        ];
        for (const k of created) {
            const r = await c.create({ dogIds: ['base:QueryRetriever'], task: 'aufgabe', ...k });
            if (!r.ok) throw new Error(`Fixture ${k.id}: ${r.error}`);
            this.lineages.add(k.id);
        }
        // neue Version (save), heal, rename, freeze, Delete eines ganzen Kennels.
        if (!(await c.save({ id: `${p}-alpha`, description: 'regen, sonne und wind' })).ok) throw new Error('save alpha');
        if (!(await c.heal(`${p}-alpha`, { task: 'geheilt' })).ok) throw new Error('heal alpha');
        await c.rename(`${p}-geheim`, 'Kl Geheimnis');
        if (!(await c.setFrozen(`${p}-frost`, true)).ok) throw new Error('freeze');
        if (!(await c.delete(`${p}-weg`)).ok) throw new Error('delete weg');
        for (const k of created) for (const v of await this.store().findAllVersions(KENNEL, k.id)) this.versions.add(v.id);

        // Direkt am Store: Faelle, die die Kopf-Regel entscheiden.
        // Zweig: v1 hat zwei Kinder; das juengere Blatt gewinnt.
        await this.saveRow({
            id: `${p}-zweig-v1`,
            lineageId: `${p}-zweig`,
            parentId: null,
            name: 'Kl Zweig alt',
            ownerId: null,
            ...base,
            createdAt: at(0),
        });
        await this.saveRow({
            id: `${p}-zweig-v2a`,
            lineageId: `${p}-zweig`,
            parentId: `${p}-zweig-v1`,
            name: 'Kl Zweig a',
            ownerId: null,
            ...base,
            createdAt: at(10),
        });
        await this.saveRow({
            id: `${p}-zweig-v2b`,
            lineageId: `${p}-zweig`,
            parentId: `${p}-zweig-v1`,
            name: 'Kl Zweig b',
            ownerId: null,
            ...base,
            createdAt: at(20),
        });
        // Gleichstand der Zeit: die groessere id gewinnt.
        await this.saveRow({
            id: `${p}-gleich-a`,
            lineageId: `${p}-gleich`,
            name: 'Kl Gleich a',
            visibility: 'public',
            ownerId: 'KLO',
            ...base,
            createdAt: at(5),
        });
        await this.saveRow({
            id: `${p}-gleich-b`,
            lineageId: `${p}-gleich`,
            name: 'Kl Gleich b',
            visibility: 'public',
            ownerId: 'KLO',
            ...base,
            createdAt: at(5),
        });
        // Ein aelteres Blatt, zuletzt per heal beruehrt (updatedAt), schlaegt ein juengeres Blatt.
        await this.saveRow({
            id: `${p}-heal-a`,
            lineageId: `${p}-heal`,
            name: 'Kl Heal a',
            visibility: 'public',
            ownerId: 'KLO',
            ...base,
            createdAt: at(1),
            updatedAt: at(500),
        });
        await this.saveRow({
            id: `${p}-heal-b`,
            lineageId: `${p}-heal`,
            name: 'Kl Heal b',
            visibility: 'public',
            ownerId: 'KLO',
            ...base,
            createdAt: at(30),
        });
        // Altform: KennelConfig-Zeile ohne Kennel-Spalten (nur serializedDogConfig), Community.
        await this.saveRow({ id: `${p}-altform`, lineageId: `${p}-altform`, serializedDogConfig: '{"dogIds":["x"]}', createdAt: at(2) });
        // Altzeile mit leerer lineageId: Schluessel ist die id (wie lineageId || id).
        await this.saveRow({
            id: `${p}-leer`,
            lineageId: '',
            name: 'Kl Leer',
            visibility: 'public',
            ownerId: 'KLO',
            ...base,
            createdAt: at(3),
        });
        this.lineages.add(`${p}-leer`);
        // Altzeile ohne lineageId: Schluessel ist die id.
        await this.saveRow({
            id: `${p}-ohne-lineage`,
            name: 'Kl Ohne Lineage',
            visibility: 'public',
            ownerId: 'KLO',
            ...base,
            createdAt: at(3),
        });
        // Eine Version, die wieder geloescht wird: der Kopf faellt auf die vorige zurueck.
        await this.saveRow({
            id: `${p}-zurueck-v1`,
            lineageId: `${p}-zurueck`,
            name: 'Kl Zurueck',
            visibility: 'public',
            ownerId: 'KLO',
            ...base,
            createdAt: at(4),
        });
        await this.saveRow({
            id: `${p}-zurueck-v2`,
            lineageId: `${p}-zurueck`,
            parentId: `${p}-zurueck-v1`,
            name: 'Kl Zurueck neu',
            visibility: 'private',
            ownerId: 'KLO',
            ...base,
            createdAt: at(6),
        });
        await this.store().delete(`${p}-zurueck-v2`);
        // Namen, die Sprachregeln und Bytes verschieden ordnen ('_' vor Ziffern nach localeCompare, nach Ziffern als Byte).
        await this.saveRow({
            id: `${p}-unterstrich`,
            lineageId: `${p}-unterstrich`,
            name: 'Kl Zz_b',
            visibility: 'public',
            ownerId: 'KLO',
            ...base,
            createdAt: at(8),
        });
        await this.saveRow({
            id: `${p}-ziffer`,
            lineageId: `${p}-ziffer`,
            name: 'Kl Zz1',
            visibility: 'public',
            ownerId: 'KLO',
            ...base,
            createdAt: at(9),
        });
        // Eine Zeile wechselt die Lineage (Altbestand): beide Koepfe stimmen danach.
        await this.saveRow({
            id: `${p}-wechsel`,
            lineageId: `${p}-wechsel-alt`,
            name: 'Kl Wechsel',
            visibility: 'public',
            ownerId: 'KLO',
            ...base,
            createdAt: at(7),
        });
        await this.saveRow({ id: `${p}-wechsel`, lineageId: `${p}-wechsel-neu` });

        // Aufrufe: heute und vor 40 Tagen, gerankte und nicht gerankte Quellen, gescheiterte Leads.
        let clock = Date.now() - 40 * DAY;
        const counter = new KennelCallCounter(this.store(), { flushIntervalMs: 0, now: () => new Date(clock) });
        counter.record(`${p}-heal`, 'public', false);
        counter.record(`${p}-heal`, 'public', true);
        await counter.flush();
        clock = Date.now();
        for (let i = 0; i < 5; i++) counter.record(`${p}-alpha`, 'public', false);
        counter.record(`${p}-alpha`, 'api-run', true);
        counter.record(`${p}-runonly`, 'mcp-execute', false);
        counter.record(`${p}-runonly`, 'mcp-execute', false);
        counter.record(`${p}-geheim`, 'public', true);
        counter.record(`${p}-gleich`, 'api-execute', false);
        counter.record(`${p}-gleich`, 'api-execute', false);
        counter.record(`${p}-zweig`, 'public', false);
        counter.record(`${p}-zweig`, 'public', false);
        counter.record(`${p}-laeufer`, 'mcp-build', true);
        await counter.flush();
        if (counter.status().lastFlushError) throw new Error(`Flush: ${counter.status().lastFlushError}`);

        // Sterne (eine Bewertung wird wieder entfernt) und Favoriten.
        const s = this.store();
        await s.upsertKennelRating(`${p}-alpha`, 'KLR', 5);
        await s.upsertKennelRating(`${p}-alpha`, 'KLS', 4);
        await s.upsertKennelRating(`${p}-runonly`, 'KLS', 3);
        await s.upsertKennelRating(`${p}-zweig`, 'KLS', 5);
        await s.upsertKennelRating(`${p}-gleich`, 'KLS', 2);
        await s.upsertKennelRating(`${p}-gleich`, 'KLR', 4);
        await s.deleteKennelRating(`${p}-gleich`, 'KLR');
        await s.upsertKennelRating(`${p}-geheim`, 'KLS', 1);
        await s.addKennelFavorite(`${p}-alpha`, 'KLE');
        await s.addKennelFavorite(`${p}-geheim`, 'KLE');
        await s.addKennelFavorite(`${p}-fremd`, 'KLE');
    }

    // --- Kopf-Pflege ----------------------------------------------------------------------------------------------

    private async testAbgleichFindetNichts(): Promise<void> {
        const testName = 'Kennel-Liste DB: jeder Schreibweg pflegt den Kopf (Abgleich findet nichts)';
        try {
            const bericht = await this.store().syncKennelHeads();
            const fehler =
                bericht.kopfNeu + bericht.kopfKorrigiert + bericht.kopfEntfernt + bericht.zahlenKorrigiert + bericht.stapelGescheitert;
            if (fehler !== 0) throw new Error(`Abgleich korrigierte: ${JSON.stringify(bericht)}`);
            // Kopf = alte Regel, je Lineage des Bestands.
            const alt = new Map(
                (await new AlteKennelListe(this.store(), this.deps.kennelsController).alle()).map((e) => [e.lineageId || e.id, e.id]),
            );
            const neu = new Map((await this.store().findKennelHeads()).map((h) => [h.lineageId, h.versionId]));
            if (alt.size !== neu.size) throw new Error(`Koepfe: alt ${alt.size}, neu ${neu.size}`);
            for (const [k, v] of alt) if (neu.get(k) !== v) throw new Error(`Kopf ${k}: alt ${v}, neu ${neu.get(k)}`);
            const p = this.p;
            const erwartet: Record<string, string> = {
                [`${p}-zweig`]: `${p}-zweig-v2b`,
                [`${p}-gleich`]: `${p}-gleich-b`,
                [`${p}-heal`]: `${p}-heal-a`,
                [`${p}-zurueck`]: `${p}-zurueck-v1`,
                [`${p}-ohne-lineage`]: `${p}-ohne-lineage`,
                [`${p}-wechsel-neu`]: `${p}-wechsel`,
            };
            for (const [k, v] of Object.entries(erwartet)) if (neu.get(k) !== v) throw new Error(`Kopf ${k}: ${neu.get(k)} statt ${v}`);
            if (neu.has(`${p}-weg`) || neu.has(`${p}-wechsel-alt`))
                throw new Error('Kopf eines geloeschten/verlassenen Kennels steht noch');
            // Referenzindex und Coverage lesen denselben Kopf (B8).
            const refs = new Set((await this.store().findReferenceHeads(KENNEL)).map((r) => r.id));
            for (const v of neu.values()) if (!refs.has(v)) throw new Error(`findReferenceHeads ohne Kopf ${v}`);
            if (refs.size !== neu.size) throw new Error(`findReferenceHeads: ${refs.size} statt ${neu.size}`);
            this.addResult(testName, true);
        } catch (error) {
            this.addResult(testName, false, String(error));
        }
    }

    private async testBackfill(): Promise<void> {
        const testName = 'Kennel-Liste DB: Abgleich fuellt einen leeren KennelKopf (Backfill), zweiter Lauf findet nichts';
        try {
            const prisma = (this.store() as unknown as Intern).prisma;
            const vorher = kanonisch(await prisma.kennelKopf.findMany({ orderBy: { lineageId: 'asc' } }));
            const zugangVorher = kanonisch(
                await prisma.kennelKopfZugang.findMany({ orderBy: [{ lineageId: 'asc' }, { userId: 'asc' }, { rolle: 'asc' }] }),
            );
            await prisma.kennelKopfZugang.deleteMany({});
            const geloescht = (await prisma.kennelKopf.deleteMany({})).count;
            const erster = await this.store().syncKennelHeads({ batchSize: 7 });
            if (erster.kopfNeu !== geloescht) throw new Error(`Backfill: ${erster.kopfNeu} neu statt ${geloescht}`);
            const nachher = kanonisch(await prisma.kennelKopf.findMany({ orderBy: { lineageId: 'asc' } }));
            const zugangNachher = kanonisch(
                await prisma.kennelKopfZugang.findMany({ orderBy: [{ lineageId: 'asc' }, { userId: 'asc' }, { rolle: 'asc' }] }),
            );
            if (nachher !== vorher) throw new Error('KennelKopf nach Backfill anders als gepflegt');
            if (zugangNachher !== zugangVorher) throw new Error('KennelKopfZugang nach Backfill anders als gepflegt');
            const zweiter = await this.store().syncKennelHeads();
            if (zweiter.kopfNeu + zweiter.kopfKorrigiert + zweiter.kopfEntfernt + zweiter.zahlenKorrigiert !== 0) {
                throw new Error(`zweiter Abgleich: ${JSON.stringify(zweiter)}`);
            }
            // Ein verfaelschter Kopf (falsche Version, falsche Zahlen) wird korrigiert.
            await prisma.kennelKopf.update({ where: { lineageId: `${this.p}-alpha` }, data: { versionId: 'falsch', callsTotal: 999 } });
            const dritter = await this.store().syncKennelHeads();
            if (dritter.kopfKorrigiert !== 1 || dritter.zahlenKorrigiert !== 1) throw new Error(`Korrektur: ${JSON.stringify(dritter)}`);
            if (kanonisch(await prisma.kennelKopf.findMany({ orderBy: { lineageId: 'asc' } })) !== vorher)
                throw new Error('Korrektur unvollstaendig');
            this.addResult(testName, true);
        } catch (error) {
            this.addResult(testName, false, String(error));
        }
    }

    private async testPeriodischerAbgleich(): Promise<void> {
        const testName =
            'Kennel-Liste DB: periodischer Abgleich korrigiert einen verfaelschten Kopf, nie zwei zugleich, Fehler stoppen nichts';
        const takt = new KennelKopfAbgleichTakt(this.store(), { intervalMs: 200, lateMs: 0 });
        try {
            const prisma = (this.store() as unknown as Intern).prisma;
            const lineageId = `${this.p}-alpha`;
            const kopf = async () =>
                (await prisma.kennelKopf.findMany({ where: { lineageId } }))[0] as { versionId: string; callsTotal: number } | undefined;
            const soll = await kopf();
            if (!soll) throw new Error('Kopf fehlt');

            // Der Takt korrigiert ohne direkten Aufruf: verfaelschen, starten, warten.
            await prisma.kennelKopf.update({ where: { lineageId }, data: { versionId: 'falsch', callsTotal: 999 } });
            takt.start();
            const timers = takt as unknown as { intervalTimer: NodeJS.Timeout | null; lateTimer: NodeJS.Timeout | null };
            if (!timers.intervalTimer || timers.intervalTimer.hasRef()) throw new Error('Intervall-Timer fehlt oder haelt den Prozess');
            const frist = Date.now() + 15_000;
            let ist = await kopf();
            while (ist?.versionId !== soll.versionId || ist?.callsTotal !== soll.callsTotal) {
                if (Date.now() > frist) throw new Error(`nicht korrigiert: ${JSON.stringify(ist)}`);
                await new Promise((resolve) => setTimeout(resolve, 25));
                ist = await kopf();
            }
            takt.stop();
            if (timers.intervalTimer || timers.lateTimer) throw new Error('stop() laesst einen Timer stehen');

            // Nie zwei zugleich: der zweite Aufruf waehrend des ersten wird uebersprungen.
            let laeufe = 0;
            let freigeben: () => void = () => undefined;
            const haltend = new KennelKopfAbgleichTakt(
                {
                    syncKennelHeads: async () => {
                        laeufe += 1;
                        await new Promise<void>((resolve) => (freigeben = resolve));
                        return this.store().syncKennelHeads();
                    },
                },
                { intervalMs: 0, lateMs: 0 },
            );
            const erster = haltend.tick('test');
            const zweiter = await haltend.tick('test');
            freigeben();
            if (zweiter !== null || (await erster) === null || laeufe !== 1) throw new Error(`Ueberlapp: ${laeufe} Laeufe`);

            // Ein Fehler wird geloggt, nicht geworfen; der naechste Takt laeuft wieder.
            let versuche = 0;
            const kaputt = new KennelKopfAbgleichTakt(
                {
                    syncKennelHeads: () => {
                        versuche += 1;
                        return Promise.reject(new Error('Testfehler'));
                    },
                },
                { intervalMs: 0, lateMs: 0 },
            );
            if ((await kaputt.tick('test')) !== null || (await kaputt.tick('test')) !== null || versuche !== 2)
                throw new Error(`Fehlerfall: ${versuche} Versuche`);

            // Env: Default 15 min, 0 = aus.
            const envVorher = process.env.KENNEL_KOPF_ABGLEICH_MS;
            try {
                delete process.env.KENNEL_KOPF_ABGLEICH_MS;
                const standard = new KennelKopfAbgleichTakt(this.store()) as unknown as { intervalMs: number };
                process.env.KENNEL_KOPF_ABGLEICH_MS = '0';
                const aus = new KennelKopfAbgleichTakt(this.store(), { lateMs: 0 });
                aus.start();
                const ausTimer = (aus as unknown as { intervalTimer: unknown }).intervalTimer;
                aus.stop();
                if (standard.intervalMs !== 15 * 60_000 || ausTimer !== null)
                    throw new Error(`Env: Default ${standard.intervalMs}, 0 -> Timer ${String(ausTimer)}`);
            } finally {
                if (envVorher === undefined) delete process.env.KENNEL_KOPF_ABGLEICH_MS;
                else process.env.KENNEL_KOPF_ABGLEICH_MS = envVorher;
            }
            this.addResult(testName, true);
        } catch (error) {
            this.addResult(testName, false, String(error));
        } finally {
            takt.stop();
        }
    }

    // --- Vergleich alt/neu ----------------------------------------------------------------------------------------

    private aufrufer(): Array<[string, AuthCtx]> {
        return [
            ['anonym', ANON],
            ['Owner', user('KLO')],
            ['Editor', user('KLE')],
            ['Viewer', user('KLV')],
            ['Runner', user('KLR')],
            ['Fremder', user('KLS')],
            ['Super-User', user('KLX', true)],
        ];
    }

    private abfragen(): Array<Record<string, unknown>> {
        const out: Array<Record<string, unknown>> = [{}];
        for (const sort of (ListQuery as unknown as { SORT_FIELDS: string[] }).SORT_FIELDS)
            for (const dir of ['asc', 'desc']) out.push({ sort, dir });
        out.push(
            { q: this.p },
            { q: 'wetter', sort: 'rating', dir: 'desc' },
            { q: 'KL ALPHA' },
            { q: '%' },
            { q: '_' },
            { mine: '1' },
            { favorites: '1' },
            { minStars: '3' },
            { minStars: '4', sort: 'calls', dir: 'desc' },
            { minCalls: '2' },
            { minCalls: 0 },
            { proven: '1' },
            { minReliability: '0.5' },
            { sort: 'nonsense', minStars: 'viel' },
            { usage: 'popular' },
            { usage: 'top', sort: 'name' },
            { limit: '3' },
            { limit: '3', offset: '2', sort: 'updatedAt', dir: 'desc' },
            { limit: '200', sort: 'calls30d', dir: 'desc' },
            { limit: '1', offset: '100000' },
            { limit: '3', offset: '1e300' },
            { limit: '3', offset: '99999999999999999999' },
            { limit: '5', q: this.p, usage: 'top' },
            { limit: '2', favorites: '1', sort: 'createdAt' },
        );
        for (const usage of USAGE_FILTERS) out.push({ usage }, { usage, q: this.p, sort: 'failures30d', dir: 'desc' });
        return out;
    }

    /** Die zuletzt beobachtete Ausgabe je Lineage (KennelKopf.ausgabe) — die alte Liste kannte sie nicht, die Referenz liest sie nach. */
    private ausgaben = new Map<string, unknown>();

    private ausgabeVon(entity: Eintrag): unknown {
        return this.ausgaben.get(entity.lineageId || entity.id) ?? null;
    }

    /** Die alte Antwort von GET /api/kennels (Referenz). */
    private async altRest(
        alle: Eintrag[],
        q: Record<string, unknown>,
        ctx: AuthCtx,
        stats: KennelStatsService,
        favorites: KennelFavoriteService,
    ): Promise<Antwort> {
        const visible = filterRunnable(
            alle.map((e) => ({ ...e })),
            ctx,
        ).map((entity): Eintrag => ({
            ...(accessOf(entity, ctx) === 'read' ? withMyRights(entity, ctx) : (runView(entity, ctx) as Eintrag)),
            ausgabe: this.ausgabeVon(entity),
        }));
        await stats.attach(visible);
        await favorites.attach(visible, ctx);
        const query = ListQuery.from(q);
        return mitBytevergleich(() => query.envelope(query.apply(visible, ctx))) as Antwort;
    }

    /** Die alte Antwort von list_kennels (Referenz): ohne runView, ohne Favoriten, Richtung nach Sortierung. */
    private async altMcp(alle: Eintrag[], q: Record<string, unknown>, ctx: AuthCtx, stats: KennelStatsService) {
        const visible = filterRunnable(
            alle.map((e) => ({ ...e })),
            ctx,
        );
        const withStats = await stats.attach(visible);
        const query = this.mcpQuery(q);
        const page = mitBytevergleich(() => query.apply(withStats, ctx));
        const kennels = page.data.map((k) => ({
            id: k.id,
            lineageId: k.lineageId,
            name: k.name,
            emoji: k.emoji,
            dogCount: Array.isArray(k.dogIds) ? k.dogIds.length : 0,
            visibility: k.visibility ?? 'public',
            updatedAt: k.updatedAt,
            ausgabe: this.ausgabeVon(k),
            projekt: KennelProjekt.vonKennel(k),
            stats: k.stats,
        }));
        if (!query.isPaged) return kennels;
        return {
            kennels,
            total: page.total,
            offset: query.offset,
            limit: query.limit,
            hasMore: query.offset + kennels.length < page.total,
        };
    }

    private mcpArgs(q: Record<string, unknown>): Record<string, unknown> {
        const args: Record<string, unknown> = {};
        if (q.q !== undefined) args.search = q.q;
        if (q.mine !== undefined) args.mine = q.mine === '1';
        for (const k of ['sort', 'dir', 'minStars', 'minCalls', 'usage']) if (q[k] !== undefined) args[k] = q[k];
        if (q.limit !== undefined) args.limit = Number(q.limit);
        if (q.offset !== undefined) args.offset = Number(q.offset);
        return args;
    }

    private mcpQuery(q: Record<string, unknown>): ListQuery {
        const a = this.mcpArgs(q);
        return ListQuery.from({
            q: a.search,
            mine: a.mine ? '1' : undefined,
            sort: a.sort,
            dir: a.dir ?? ListQuery.defaultDirFor(a.sort),
            minStars: a.minStars,
            minCalls: a.minCalls,
            usage: a.usage,
            limit: a.limit,
            offset: a.offset,
        });
    }

    private async testVergleichAltNeu(): Promise<void> {
        const testName = 'Kennel-Liste DB: alt = neu (Sieger, Sicht je Aufrufer, Reihenfolge, total; REST, MCP, Landing)';
        try {
            const store = this.store();
            const counter = new KennelCallCounter(store, { flushIntervalMs: 0 });
            const stats = new KennelStatsService(store, counter);
            const favorites = new KennelFavoriteService(store);
            const liste = new KennelListe(store, this.deps.kennelsController, stats, favorites);
            const alle = await new AlteKennelListe(store, this.deps.kennelsController).alle();
            this.ausgaben = new Map((await store.findKennelHeads()).map((h) => [h.lineageId, h.ausgabe ?? null]));
            const runHandler = new KennelRunHandler({
                kennelsController: this.deps.kennelsController,
                nodesStore: this.deps.nodesStore,
                baseDogsMap: this.deps.baseDogsMap,
                callCounter: counter,
            });
            const deps = { ...this.deps.toolDepsFor(runHandler), kennelStats: stats, kennelListe: liste };
            const tool = getKennelTools().find((t) => t.name === 'list_kennels')!;

            let faelle = 0;
            let sprachOrdnungAnders = 0;
            for (const [wer, ctx] of this.aufrufer()) {
                for (const q of this.abfragen()) {
                    const alt = await this.altRest(alle, q, ctx, stats, favorites);
                    const neu = (await liste.rest(ListQuery.from(q), ctx)) as Antwort;
                    const altSchlank = { ...alt, data: alt.data.map(ohneSchweres) };
                    if (kanonisch(altSchlank) !== kanonisch(neu)) {
                        throw new Error(
                            `REST ${wer} ${JSON.stringify(q)}:\n alt ${kanonisch(this.kurz(altSchlank))}\n neu ${kanonisch(this.kurz(neu))}`,
                        );
                    }
                    for (const item of neu.data) {
                        for (const k of SCHWER) if (item[k] !== undefined) throw new Error(`REST ${wer}: Eintrag ${item.id} traegt ${k}`);
                    }
                    const altMcp = await this.altMcp(alle, q, ctx, stats);
                    const r = await tool.handler(this.mcpArgs(q), ctx, deps as ToolDeps);
                    if (r.isError) throw new Error(`MCP ${wer} ${JSON.stringify(q)}: ${r.content[0]?.text}`);
                    if (kanonisch(JSON.parse(r.content[0].text)) !== kanonisch(JSON.parse(JSON.stringify(altMcp)))) {
                        throw new Error(
                            `MCP ${wer} ${JSON.stringify(q)}:\n alt ${JSON.stringify(altMcp).slice(0, 600)}\n neu ${r.content[0].text.slice(0, 600)}`,
                        );
                    }
                    // Nur zur Auskunft: wie oft die alte Sprach-Ordnung eine andere Reihenfolge ergaebe.
                    const query = ListQuery.from(q);
                    const sprach = query.apply(
                        alt.data.map((x) => x),
                        ctx,
                    );
                    if (sprach.data.map((x) => x.id).join() !== alt.data.map((x) => x.id).join() && !query.isPaged)
                        sprachOrdnungAnders += 1;
                    faelle += 2;
                }
            }

            // Landing: Kandidaten aus SQL, Feinordnung und Schnitt wie bisher.
            const landing = new LandingRouteHandler(liste, stats);
            const neuLanding = await (
                landing as unknown as { load(): Promise<Record<'topByCalls30d' | 'topByRating', LandingEntry[]>> }
            ).load();
            const altLanding = await this.altLanding(alle, stats);
            for (const key of ['topByCalls30d', 'topByRating'] as const) {
                if (kanonisch(neuLanding[key]) !== kanonisch(altLanding[key])) {
                    throw new Error(
                        `Landing ${key}:\n alt ${kanonisch(altLanding[key]).slice(0, 600)}\n neu ${kanonisch(neuLanding[key]).slice(0, 600)}`,
                    );
                }
            }
            console.log(
                `[KennelListeTests] Vergleich alt/neu: ${faelle} Faelle gleich (${alle.length} Kennels im Bestand, ${this.aufrufer().length} Aufrufer); ` +
                    `Sprach- statt Byte-Ordnung haette ${sprachOrdnungAnders} Listen anders sortiert`,
            );
            this.addResult(testName, true);
        } catch (error) {
            this.addResult(testName, false, String(error));
        }
    }

    /** Die alte Landing-Berechnung (bis 14.12. LandingRouteHandler.load) ueber der alten Liste. */
    private async altLanding(alle: Eintrag[], stats: KennelStatsService): Promise<Record<'topByCalls30d' | 'topByRating', LandingEntry[]>> {
        const visible = filterRunnable(
            alle.map((e) => ({ ...e })),
            ANON,
        );
        const withStats = await stats.attach(visible);
        const entryOf = (LandingRouteHandler as unknown as { entryOf(k: unknown): LandingEntry }).entryOf;
        const entries = withStats.map((k) => entryOf(k));
        const byName = (a: LandingEntry, b: LandingEntry) => String(a.name ?? a.lineageId).localeCompare(String(b.name ?? b.lineageId));
        const max = LandingRouteHandler.MAX_LIMIT;
        return {
            topByCalls30d: entries
                .filter((e) => e.stats.calls.ranked30d > 0)
                .sort(
                    (a, b) =>
                        b.stats.calls.ranked30d - a.stats.calls.ranked30d || b.stats.calls.ranked - a.stats.calls.ranked || byName(a, b),
                )
                .slice(0, max),
            topByRating: entries
                .filter((e) => e.stats.rating.count > 0)
                .sort((a, b) => b.stats.rating.score - a.stats.rating.score || b.stats.rating.count - a.stats.rating.count || byName(a, b))
                .slice(0, max),
        };
    }

    private kurz(body: Antwort): unknown {
        return { ...body, data: body.data.map((x) => `${x.id}`) };
    }

    // --- Rechte ---------------------------------------------------------------------------------------------------

    private async testRechte(): Promise<void> {
        const testName = 'Kennel-Liste DB: Rechte in SQL — total ohne fremde private, run-only nur Name/Emoji/Beschreibung';
        try {
            const store = this.store();
            const stats = new KennelStatsService(store, new KennelCallCounter(store, { flushIntervalMs: 0 }));
            const liste = new KennelListe(store, this.deps.kennelsController, stats, new KennelFavoriteService(store));
            const p = this.p;
            const seite = async (ctx: AuthCtx, q: Record<string, unknown> = {}): Promise<Antwort> =>
                (await liste.rest(ListQuery.from({ q: p, limit: '200', ...q }), ctx)) as Antwort;
            const ids = (body: Antwort) =>
                body.data
                    .map((k) => String(k.lineageId ?? k.id))
                    .sort()
                    .join(',');

            const anon = await seite(ANON);
            if (anon.total !== anon.data.length) throw new Error(`anonym: total ${anon.total} != ${anon.data.length}`);
            for (const verboten of ['-geheim', '-fremd', '-laeufer']) {
                if (ids(anon).includes(`${p}${verboten}`)) throw new Error(`anonym sieht ${verboten}`);
            }
            const fremd = await seite(user('KLS'));
            if (ids(fremd).includes(`${p}-geheim`) || fremd.total !== anon.total)
                throw new Error(`Fremder: ${ids(fremd)} total ${fremd.total}`);
            const editor = await seite(user('KLE'));
            if (!ids(editor).includes(`${p}-geheim`) || editor.total !== (anon.total ?? 0) + 1)
                throw new Error(`Editor: total ${editor.total}`);
            const viewer = await seite(user('KLV'));
            if (!ids(viewer).includes(`${p}-geheim`)) throw new Error('Viewer sieht geheim nicht');
            const runner = await seite(user('KLR'));
            const laeufer = runner.data.find((k) => k.lineageId === `${p}-laeufer`);
            if (!laeufer || laeufer.dogIds !== undefined || laeufer.ownerId !== undefined)
                throw new Error(`Runner: ${JSON.stringify(laeufer)}`);
            const owner = await seite(user('KLO'));
            if (!ids(owner).includes(`${p}-laeufer`) || ids(owner).includes(`${p}-fremd`)) throw new Error(`Owner: ${ids(owner)}`);
            const superUser = await seite(user('KLX', true));
            if (!ids(superUser).includes(`${p}-fremd`)) throw new Error('Super-User sieht fremd nicht');

            // run-only fuer Fremde: Name, Emoji, Beschreibung — keine dogIds, kein Default, kein Owner.
            const runOnly = fremd.data.find((k) => k.lineageId === `${p}-runonly`);
            if (!runOnly || runOnly.dogIds !== undefined || runOnly.defaultQuery !== undefined || runOnly.ownerId !== undefined) {
                throw new Error(`run-only: ${JSON.stringify(runOnly)}`);
            }
            if (JSON.stringify(fremd).includes('kl-geheim-default')) throw new Error('run-only-Default in der Liste');
            // Editor sieht Mitarbeiter, Viewer nicht (withMyRights wie bisher).
            const geheimE = editor.data.find((k) => k.lineageId === `${p}-geheim`);
            const geheimV = viewer.data.find((k) => k.lineageId === `${p}-geheim`);
            if (!geheimE?.editors || geheimV?.editors !== undefined) throw new Error('Mitarbeiter-Listen falsch gegated');
            // Suche trifft nichts Fremdes, auch nicht ueber total.
            const suche = (await liste.rest(ListQuery.from({ q: 'kl fremd', limit: '1' }), user('KLS'))) as Antwort;
            if (suche.total !== 0) throw new Error(`Suche nach fremdem privaten Namen: total ${suche.total}`);
            // Ohne limit: der alte Umschlag {ok, data}.
            const ohne = await liste.rest(ListQuery.from({ q: p }), ANON);
            if (Object.keys(ohne).sort().join() !== 'data,ok') throw new Error(`Umschlag ohne limit: ${Object.keys(ohne)}`);
            this.addResult(testName, true);
        } catch (error) {
            this.addResult(testName, false, String(error));
        }
    }

    // --- Aufraeumen -----------------------------------------------------------------------------------------------

    private async cleanup(): Promise<void> {
        for (const id of this.versions) {
            try {
                await this.store().delete(id);
            } catch {
                /* schon weg */
            }
        }
        for (const lineageId of this.lineages) {
            try {
                await this.store().deleteKennelStats(lineageId);
            } catch {
                /* ignore */
            }
        }
    }

    // --- Alte Listen-Tests (ef9f8af), wiederbelebt ---------------------------------------------------------------

    private testListQuerySortsAndFiltersByStats(): void {
        const testName = 'P4 8: ListQuery nach Aufrufen und Sternen';
        try {
            const kennel = (id: string, name: string, ranked: number, avg: number | null, score: number, count: number) => ({
                id,
                name,
                stats: {
                    calls: { total: ranked, last30d: ranked, leadFailed: 0, ranked, ranked30d: ranked },
                    rating: { avg, count, score },
                },
            });
            const items = [
                kennel('a', 'Alpha Wetter', 10, 4.0, 4.0, 1),
                kennel('b', 'Beta Wetter', 50, 4.5, 4.27, 10),
                kennel('c', 'Gamma', 0, null, 0, 0),
                kennel('d', 'Delta', 10, 3.0, 3.0, 2),
            ];
            const run = (q: Record<string, unknown>) => {
                const query = ListQuery.from(q);
                const page = query.apply(items, undefined);
                return { ids: page.data.map((k) => k.id).join(','), total: page.total, body: query.envelope(page) };
            };
            const expect = (label: string, got: string, want: string) => {
                if (got !== want) throw new Error(`${label}: ${got} statt ${want}`);
            };
            expect('sort=calls desc', run({ sort: 'calls', dir: 'desc' }).ids, 'b,d,a,c');
            expect('sort=calls asc', run({ sort: 'calls', dir: 'asc' }).ids, 'c,a,d,b');
            expect('sort=calls30d desc', run({ sort: 'calls30d', dir: 'desc' }).ids, 'b,d,a,c');
            expect('sort=rating desc', run({ sort: 'rating', dir: 'desc' }).ids, 'b,a,d,c');
            const starred = run({ minStars: '4' });
            expect('minStars=4', starred.ids, 'a,b');
            if (starred.total !== 2) throw new Error(`minStars total: ${starred.total}`);
            expect('minCalls=20', run({ minCalls: '20' }).ids, 'b');
            expect('minCalls=0', run({ minCalls: 0 }).ids, 'a,b,d,c');
            expect('q + rating', run({ q: 'wetter', sort: 'rating', dir: 'desc' }).ids, 'b,a');
            expect('minStars kaputt', run({ minStars: 'viel', sort: 'nonsense' }).ids, 'a,b,d,c');
            const paged = run({ sort: 'calls30d', dir: 'desc', limit: '2', minStars: 3 });
            if (paged.ids !== 'b,d' || paged.total !== 3 || (paged.body as Antwort).total !== 3)
                throw new Error(`Seite: ${JSON.stringify(paged)}`);
            this.addResult(testName, true);
        } catch (error) {
            this.addResult(testName, false, String(error));
        }
    }

    private testListQueryUsageFiltersKennels(): void {
        const testName = 'Feature-Runde 2: ListQuery usage auf Kennels (fuenf Werte, q, sort)';
        try {
            const kennel = (id: string, name: string, total: number, last30d: number, leadFailed: number, leadFailed30d: number) => ({
                id,
                name,
                stats: {
                    calls: { total, last30d, leadFailed, leadFailed30d, ranked: total, ranked30d: last30d },
                    rating: { avg: null, count: 0, score: 0 },
                },
            });
            const items: Array<{ id: string; name: string; stats?: unknown }> = [
                kennel('a', 'Alpha Wetter', 9, 4, 1, 1),
                kennel('b', 'Beta Wetter', 3, 3, 3, 3),
                kennel('c', 'Gamma', 0, 0, 0, 0),
                kennel('d', 'Delta Wetter', 7, 0, 2, 0),
                kennel('e', 'Epsilon', 9, 9, 0, 0),
                { id: 'f', name: 'Ohne Stats' },
            ];
            const ids = (q: Record<string, unknown>) =>
                ListQuery.from(q)
                    .apply(items, undefined)
                    .data.map((x) => x.id)
                    .join(',');
            const expect = (label: string, got: string, want: string) => {
                if (got !== want) throw new Error(`${label}: ${got} statt ${want}`);
            };
            if (USAGE_FILTERS.join() !== 'top,never_used,never_worked,failing,dormant')
                throw new Error(`USAGE_FILTERS: ${USAGE_FILTERS.join()}`);
            expect('top (eigene Ordnung)', ids({ usage: 'top' }), 'e,a,d,b');
            expect('top + sort=name', ids({ usage: 'top', sort: 'name' }), 'a,b,d,e');
            expect('never_used', ids({ usage: 'never_used' }), 'c,f');
            expect('never_worked', ids({ usage: 'never_worked' }), 'b');
            expect('failing', ids({ usage: 'failing' }), 'a,b');
            expect('failing + sort=failures30d desc', ids({ usage: 'failing', sort: 'failures30d', dir: 'desc' }), 'b,a');
            expect('dormant', ids({ usage: 'dormant' }), 'd');
            expect('q=wetter + top', ids({ q: 'wetter', usage: 'top' }), 'a,d,b');
            expect('q=wetter + never_worked', ids({ q: 'wetter', usage: 'never_worked' }), 'b');
            expect('q=wetter + failing', ids({ q: 'wetter', usage: 'failing' }), 'a,b');
            expect('q=gamma + never_used', ids({ q: 'gamma', usage: 'never_used' }), 'c');
            expect('top + minCalls=8', ids({ usage: 'top', minCalls: 8 }), 'e,a');
            expect('usage kaputt = kein Filter', ids({ usage: 'popular' }), 'a,b,d,e,c,f');
            const cut = ListQuery.from({ usage: 'top', limit: '2' }).apply(items, undefined);
            if (cut.total !== 4 || cut.data.map((x) => x.id).join() !== 'e,a')
                throw new Error(`Seite: ${cut.total} ${cut.data.map((x) => x.id)}`);
            this.addResult(testName, true);
        } catch (error) {
            this.addResult(testName, false, String(error));
        }
    }

    /**
     * list_kennels {usage} filtert nur, was der Aufrufer ausfuehren darf — ein fremder privater, nie gerufener Kennel
     * erscheint anonym nicht unter never_used, fuer den Owner schon. Zahlen aus echten, geflushten Zaehlungen (Counter
     * mit Uhr, dormant = Laeufe vor 40 Tagen): usage filtert jetzt in SQL.
     */
    private async testListKennelsUsageRespectsRights(): Promise<void> {
        const testName = 'Feature-Runde 2: list_kennels usage nur ueber lesbaren Kennels';
        const p = `test-usage-${Date.now()}`;
        const names = ['top', 'flaky', 'broken', 'dormant', 'none', 'secret'];
        const c = this.deps.kennelsController;
        const store = this.store();
        try {
            for (const n of names) {
                const created = await c.create({
                    id: `${p}-${n}`,
                    name: `Usage ${n}`,
                    dogIds: [],
                    visibility: n === 'secret' ? 'private' : 'public',
                    ownerId: 'UU1',
                });
                if (!created.ok) throw new Error(`Kennel ${n}: ${created.error}`);
            }
            let clock = Date.now() - 40 * DAY;
            const counter = new KennelCallCounter(store, { flushIntervalMs: 0, now: () => new Date(clock) });
            counter.record(`${p}-dormant`, 'public', false);
            await counter.flush();
            clock = Date.now();
            for (let i = 0; i < 5; i++) counter.record(`${p}-top`, 'public', false);
            counter.record(`${p}-flaky`, 'mcp-execute', false);
            counter.record(`${p}-flaky`, 'mcp-execute', false);
            counter.record(`${p}-flaky`, 'api-run', true);
            counter.record(`${p}-broken`, 'public', true);
            counter.record(`${p}-broken`, 'mcp-build', true);
            await counter.flush();
            const runHandler = new KennelRunHandler({
                kennelsController: c,
                nodesStore: this.deps.nodesStore,
                baseDogsMap: this.deps.baseDogsMap,
                callCounter: counter,
            });
            const stats = new KennelStatsService(store, counter);
            const deps = { ...this.deps.toolDepsFor(runHandler), kennelStats: stats } as ToolDeps;
            const tool = getKennelTools().find((t) => t.name === 'list_kennels')!;
            const owner = user('UU1');
            const list = async (args: Record<string, unknown>, ctx: AuthCtx) => {
                const r = await tool.handler({ search: p, ...args }, ctx, deps);
                if (r.isError) throw new Error(`list_kennels ${JSON.stringify(args)}: ${r.content[0]?.text}`);
                const body = JSON.parse(r.content[0].text);
                const rows: Eintrag[] = Array.isArray(body) ? body : body.kennels;
                return rows.map((k) => String(k.lineageId).slice(p.length + 1)).join(',');
            };
            const expect = (label: string, got: string, want: string) => {
                if (got !== want) throw new Error(`${label}: ${got} statt ${want}`);
            };
            expect('anon never_used', await list({ usage: 'never_used' }, ANON), 'none');
            expect('owner never_used', await list({ usage: 'never_used' }, owner), 'none,secret');
            expect('top', await list({ usage: 'top' }, ANON), 'top,flaky,broken,dormant');
            expect('never_worked', await list({ usage: 'never_worked' }, ANON), 'broken');
            expect('failing', await list({ usage: 'failing', sort: 'failures30d', dir: 'desc' }, ANON), 'broken,flaky');
            expect('dormant', await list({ usage: 'dormant' }, ANON), 'dormant');
            expect('search + top', await list({ search: `${p}-fl`, usage: 'top' }, ANON), 'flaky');
            const paged = await tool.handler({ search: p, usage: 'top', limit: 2 }, ANON, deps);
            const env = JSON.parse(paged.content[0].text);
            if (env.total !== 4 || env.kennels.length !== 2 || env.hasMore !== true)
                throw new Error(`Envelope: ${paged.content[0].text.slice(0, 200)}`);
            const flaky = JSON.parse((await tool.handler({ search: `${p}-flaky` }, ANON, deps)).content[0].text)[0];
            if (flaky?.stats?.calls?.leadFailed30d !== 1 || flaky.stats.calls.total !== 3)
                throw new Error(`stats flaky: ${JSON.stringify(flaky?.stats)}`);
            const schema = tool.inputSchema as { properties: Record<string, { enum?: string[]; description?: string }> };
            if (
                schema.properties.usage?.enum?.join() !== USAGE_FILTERS.join() ||
                !String(schema.properties.usage.description).includes('never_worked')
            ) {
                throw new Error('list_kennels-Schema ohne usage-Definitionen');
            }
            this.addResult(testName, true);
        } catch (error) {
            this.addResult(testName, false, String(error));
        } finally {
            for (const n of names) {
                try {
                    await c.delete(`${p}-${n}`);
                    await store.deleteKennelStats(`${p}-${n}`);
                } catch {
                    /* ignore */
                }
            }
        }
    }

    private async testListCollaboratorsGated(): Promise<void> {
        const testName = 'ACL: list_collaborators hinter canRead, E-Mails nur fuer Owner/Editors';
        const kennelId = `test-collaborators-${Date.now()}`;
        const c = this.deps.kennelsController;
        try {
            const created = await c.create({
                id: kennelId,
                name: `Collaborators ${kennelId}`,
                dogIds: [],
                visibility: 'private',
                ownerId: 'U1',
                editors: ['U2'],
                viewers: ['U3'],
            });
            if (!created.ok) throw new Error(`Kennel nicht angelegt: ${created.error}`);
            const users = ['U1', 'U2', 'U3'].map((id) => ({ id, email: `${id.toLowerCase()}@test.invalid`, name: null }));
            const fakePrisma = { user: { findMany: async () => users } };
            const runHandler = new KennelRunHandler({
                kennelsController: c,
                nodesStore: this.deps.nodesStore,
                baseDogsMap: this.deps.baseDogsMap,
                callCounter: new KennelCallCounter(this.store(), { flushIntervalMs: 0 }),
            });
            const deps = this.deps.toolDepsFor(runHandler, fakePrisma);
            const tool = getAclTools().find((t) => t.name === 'list_collaborators');
            if (!tool) throw new Error('Werkzeug list_collaborators fehlt');
            const call = (ctx: AuthCtx) => tool.handler({ entity_type: 'kennel', id: kennelId }, ctx, deps);

            if (!(await call(ANON)).isError) throw new Error('anonym: erwartet not found');
            if (!(await call(user('U9'))).isError) throw new Error('Fremder: erwartet not found');
            const viewer = await call(user('U3'));
            if (viewer.isError) throw new Error(`Viewer: ${viewer.content[0]?.text}`);
            const viewerBody = JSON.parse(viewer.content[0].text);
            if (viewer.content[0].text.includes('@test.invalid')) throw new Error('Viewer sieht E-Mails');
            if (viewerBody.owner?.id !== 'U1' || viewerBody.editorCount !== 1 || viewerBody.viewerCount !== 1) {
                throw new Error(`Viewer: ids/Anzahl falsch: ${viewer.content[0].text}`);
            }
            for (const id of ['U1', 'U2']) {
                const r = await call(user(id));
                if (r.isError) throw new Error(`${id}: ${r.content[0]?.text}`);
                if (!r.content[0].text.includes('u1@test.invalid')) throw new Error(`${id}: E-Mails fehlen`);
            }
            this.addResult(testName, true);
        } catch (error) {
            this.addResult(testName, false, String(error));
        } finally {
            try {
                await c.delete(kennelId);
            } catch {
                /* ignore */
            }
        }
    }
}
