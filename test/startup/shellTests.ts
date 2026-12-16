/**
 * Kennel-Shell-Prototyp: das Feld `shellFaehigkeiten` am Kennel (Speichern, Versionen, MCP-Pruefung), die Shell-Route
 * die Shell unter `/k/<id>` als Seitenaufruf (Leiste und Permissions-Policy nur fuer das Angemeldete, frame-src genau die innere
 * Adresse, alles andere unveraendert, Anmelde-Hinweis fuer privat und unbekannt), der Besitzer-Hinweis
 * und die vier Gemini-Key-Faelle samt Limit, anonymem Besucher und der Sperre fuer `telegram-bot`.
 *
 * Kein Netz: der Key-Store arbeitet gegen die Auth-DB der Testumgebung (Eintraege mit Praefix `shl-`, nach dem Lauf weg), die
 * Token-Praegung gegen Google gehoert nicht hierher (sie ist in den Tests des Pakets dogs-gemini).
 */
import { randomBytes } from 'crypto';
import express from 'express';
import { GeminiStatus } from '@martinschmieschek/slopdogs-dogs-gemini';
import { safeReturnTo } from '../../mcp/auth/safeReturnTo';
import { CorsHeaders } from '../../server-app/CorsHeaders';
import { ResponseCompression } from '../../server-app/ResponseCompression';
import { KennelShell } from '@martinschmieschek/slopdogs-dogs-shell';
import { TelegramNachricht } from '@martinschmieschek/slopdogs-dogs-telegram';
import type { KennelController } from '../../api/KennelController';
import { KennelSwaggerHandler } from '../../api/routes/KennelSwaggerHandler';
import { KennelRunHandler } from '../../api/routes/KennelRunHandler';
import { ShellEinwickler } from '../../services/shell/ShellEinwickler';
import { ShellSeitenAnbieter } from '../../services/shell/ShellSeitenAnbieter';
import { PluginRouteHandler } from '../../api/routes/PluginRouteHandler';
import { SameOriginGuard } from '../../mcp/auth/sameOriginGuard';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { getKennelTools } from '../../mcp/tools/kennels';
import type { ToolDeps } from '../../mcp/tools/types';
import { SecurityHeaders } from '../../server-app/SecurityHeaders';
import { KeyStoreService, MasterKeyring, besucherTagVon } from '../../services/KeyStoreService';
import { ServerPluginHost } from '../../services/plugins/PluginHost';
import { PluginRegistry } from '../../services/plugins/PluginRegistry';
import { PluginSchluesselSperre } from '../../services/plugins/PluginSchluesselSperre';
import { SHELL_FAEHIGKEITEN, ShellFaehigkeiten } from '../../services/shell/ShellFaehigkeiten';
import { SHELL_GEMINI_TAGESDECKEL, ShellKennelAuskunft, type ShellKennelAnsicht } from '../../services/shell/ShellKennelAuskunft';
import type { IStore } from '../../store/IStore';
import { createPrismaAuthClient } from '../../store/createPrismaAuthClient';
import type { PrismaClient } from '../../store/generated/prisma-auth-client';
import { MiniHttp } from './miniHttp';
import type { TestResultSink } from './packageCandidates';
import { TestKennels } from './testKennels';

export interface ShellTestDeps {
    nodesStore: IStore;
    baseDogsMap: ConstructorParameters<typeof KennelRunHandler>[0]['baseDogsMap'];
    kennelsController: KennelController;
    toolDeps: ToolDeps;
}

const PREFIX = 'shl-';
const DOMAIN = 'generativelanguage.googleapis.com';

export class ShellTests {
    private readonly O = `${PREFIX}owner`;
    private readonly A = `${PREFIX}a`;
    private readonly B = `${PREFIX}b`;
    private prisma!: PrismaClient;
    private keyStore!: KeyStoreService;

    constructor(
        private readonly addResult: TestResultSink,
        private readonly deps: ShellTestDeps,
    ) {}

    async run(): Promise<void> {
        const kennels = new TestKennels(this.deps.nodesStore, this.deps.kennelsController);
        try {
            this.prisma = createPrismaAuthClient();
            this.keyStore = new KeyStoreService(this.prisma, MasterKeyring.fromKeys({ 1: randomBytes(32) }));
            await this.aufraeumen();
        } catch (error) {
            this.addResult('Shell: Auth-DB erreichbar', false, String(error));
            return;
        }
        try {
            await this.fall('Shell: shellFaehigkeiten — speichern, Reihenfolge fest, Versionen, [] loescht, Unbekanntes abgelehnt', () =>
                this.feldFall(kennels),
            );
            await this.fall('Shell: MCP create/update/get_kennel — bekannte Namen, unbekannte mit Fehler, Feld in der Antwort', () =>
                this.mcpFall(kennels),
            );
            await this.fall('Shell: Route — Leiste und Permissions-Policy nur fuer das Angemeldete, CSP frame-src, Besitz, kein Leck', () =>
                this.routeFall(kennels),
            );
            await this.fall(
                'Shell: Gemini-Key — eigener Key, Besitzer-Key freigegeben, nicht freigegeben, kein Key, nie der Besitzer-Key bei eigenem',
                () => this.geminiFaelle(),
            );
            await this.fall('Shell: Gemini-Besitzer-Key — Tageslimit zaehlt je Token, Limit erreicht, Rest auf dem Knopf', () =>
                this.limitFall(),
            );
            await this.fall('Shell: Gemini-Besitzer-Key — anonymer Besucher beginnt in Schritt 2 wie bei den Base-Dogs', () =>
                this.anonymFall(),
            );
            await this.fall(
                'Shell: Sperre — gemini und telegram-bot bleiben fuer Besucher der Base-Dogs gesperrt (kein besucherErlaubt)',
                () => this.sperreFall(),
            );
            await this.fall(
                'Shell N1: Editor holt token:gemini nicht ueber eine alte Versions-GUID zurueck (Pruefung im KennelController, gegen den Kopf)',
                () => this.n1Fall(kennels),
            );
            await this.fall(
                'Shell N4/N9: Auskunft kurz gemerkt (eine Abfrage fuer viele Link-Aufrufe), frame-Origin aus der Konfiguration',
                () => this.n4n9Fall(),
            );
            await this.fall(
                'Auth: safeReturnTo — nur Pfade auf dieser Seite (kein //host, kein /\\host, kein Steuerzeichen, begrenzt)',
                async () => {
                    const gut = ['/k/abc', '/k/abc?x=1&y=%2F%2Fevil', '/kennels'];
                    for (const g of gut) ShellTests.erwarte(safeReturnTo(g) === g, 'gueltig: ' + g);
                    const schlecht = [
                        '//evil.example',
                        '/\\evil.example',
                        '/\t/evil.example',
                        '/\n/evil.example',
                        '/\r/evil.example',
                        '/k/ok\\..\\x',
                        '/k/\u0000x',
                        'https://evil.example',
                        'evil',
                        '',
                        '/' + 'a'.repeat(2048),
                        42,
                        null,
                    ];
                    for (const s of schlecht)
                        ShellTests.erwarte(safeReturnTo(s) === undefined, 'abgelehnt: ' + JSON.stringify(s)?.slice(0, 30));
                },
            );
        } finally {
            await kennels.cleanup().catch(() => undefined);
            await this.aufraeumen().catch(() => undefined);
            await this.prisma.$disconnect().catch(() => undefined);
        }
    }

    private async fall(name: string, f: () => Promise<void>): Promise<void> {
        try {
            await f();
            this.addResult(name, true);
        } catch (error) {
            this.addResult(name, false, error instanceof Error ? error.message : String(error));
        }
    }

    private static erwarte(bedingung: unknown, text: string): void {
        if (!bedingung) throw new Error(text);
    }

    private async aufraeumen(): Promise<void> {
        await this.prisma.userKey.deleteMany({ where: { ownerId: { startsWith: PREFIX } } });
    }

    private static als(userId: string | null): AuthCtx {
        return { user: userId ? { id: userId, email: `${userId}@test.invalid`, name: null } : null, isSuperUser: false, via: 'session' };
    }

    private async dog(kennels: TestKennels, name: string): Promise<string> {
        return kennels.htmlDog(name, '<p>shell-test</p>');
    }

    // --- Feld ---------------------------------------------------------------------------------

    private async feldFall(kennels: TestKennels): Promise<void> {
        const k = this.deps.kennelsController;
        const dog = await this.dog(kennels, 'ShellTestDog1');
        await kennels.removeLeftovers(['shl-feld']);
        await kennels.kennel({
            id: 'shl-feld',
            dogIds: [dog],
            visibility: 'public',
            shellFaehigkeiten: ['camera', 'microphone', 'camera'],
        });
        const lesen = async () => ShellFaehigkeiten.vonKennel((await k.getById('shl-feld')).data);
        ShellTests.erwarte(
            JSON.stringify(await lesen()) === '["microphone","camera"]',
            `Reihenfolge fest, ohne Doppelte: ${JSON.stringify(await lesen())}`,
        );
        const v1 = (await k.getVersions('shl-feld')).length;
        const ohneFeld = await k.save({ id: 'shl-feld', name: 'Shell Feld' });
        ShellTests.erwarte(ohneFeld.ok && JSON.stringify(await lesen()) === '["microphone","camera"]', 'ohne Feld bleibt die gespeicherte');
        ShellTests.erwarte((await k.getVersions('shl-feld')).length === v1 + 1, 'Namensaenderung = neue Version');
        const nur = await k.save({ id: 'shl-feld', shellFaehigkeiten: ['datei'] });
        ShellTests.erwarte(nur.ok && JSON.stringify(await lesen()) === '["datei"]', 'Ersetzen');
        const vorher = (await k.getVersions('shl-feld')).length;
        await k.save({ id: 'shl-feld', shellFaehigkeiten: ['datei'] });
        ShellTests.erwarte((await k.getVersions('shl-feld')).length === vorher, 'gleiche Liste = keine neue Version');
        await k.save({ id: 'shl-feld', shellFaehigkeiten: [] });
        ShellTests.erwarte((await lesen()).length === 0, '[] loescht');
        const schlecht = await k.save({ id: 'shl-feld', shellFaehigkeiten: ['microphone', 'rootkit'] });
        ShellTests.erwarte(!schlecht.ok && /unknown shellFaehigkeiten/.test(String(schlecht.error)), `unbekannt: ${schlecht.error}`);
        const neuSchlecht = await k.create({ id: 'shl-feld-x', dogIds: [dog], shellFaehigkeiten: ['camera', 42 as never] });
        ShellTests.erwarte(!neuSchlecht.ok, 'create mit Unbekanntem');
        ShellTests.erwarte(SHELL_FAEHIGKEITEN.length === 10, 'zehn Faehigkeiten');
    }

    private async mcpFall(kennels: TestKennels): Promise<void> {
        const dog = await this.dog(kennels, 'ShellTestDog2');
        await kennels.removeLeftovers(['shl-mcp']);
        const werkzeug = (name: string) => getKennelTools().find((t) => t.name === name)!;
        const ctx = ShellTests.als(this.O);
        const unbekannt = await werkzeug('create_kennel').handler(
            { id: 'shl-mcp', dogIds: [dog], shellFaehigkeiten: ['teleport'] },
            ctx,
            this.deps.toolDeps,
        );
        ShellTests.erwarte(unbekannt.isError === true, 'create_kennel mit unbekanntem Wert muss scheitern');
        ShellTests.erwarte(
            /unknown shellFaehigkeiten/.test(JSON.stringify(unbekannt)),
            `Fehlertext: ${JSON.stringify(unbekannt).slice(0, 200)}`,
        );
        const gut = await werkzeug('create_kennel').handler(
            { id: 'shl-mcp', dogIds: [dog], visibility: 'public', shellFaehigkeiten: ['microphone'] },
            ctx,
            this.deps.toolDeps,
        );
        ShellTests.erwarte(!gut.isError, `create_kennel: ${JSON.stringify(gut).slice(0, 200)}`);
        kennels.track('shl-mcp');
        const get = await werkzeug('get_kennel').handler({ id: 'shl-mcp' }, ctx, this.deps.toolDeps);
        ShellTests.erwarte(
            JSON.stringify(get).includes('"shellFaehigkeiten\\":[\\"microphone\\"]') || JSON.stringify(get).includes('shellFaehigkeiten'),
            'get_kennel zeigt das Feld',
        );
        const schlecht = await werkzeug('update_kennel').handler(
            { id: 'shl-mcp', shellFaehigkeiten: ['camera', 'x'] },
            ctx,
            this.deps.toolDeps,
        );
        ShellTests.erwarte(schlecht.isError === true, 'update_kennel mit unbekanntem Wert muss scheitern');
        const upd = await werkzeug('update_kennel').handler({ id: 'shl-mcp', shellFaehigkeiten: ['camera'] }, ctx, this.deps.toolDeps);
        ShellTests.erwarte(!upd.isError && JSON.stringify(upd).includes('camera'), 'update_kennel setzt das Feld');
        // B2: ein Editor nimmt token:gemini nicht neu auf; behalten oder entfernen darf er; der Besitzer nimmt es auf.
        await kennels.removeLeftovers(['shl-b2']);
        await kennels.kennel({
            id: 'shl-b2',
            dogIds: [dog],
            visibility: 'public',
            ownerId: this.O,
            editors: [this.A],
            shellFaehigkeiten: ['microphone'],
        });
        const alsEditor = ShellTests.als(this.A);
        const editorNimmtAuf = await werkzeug('update_kennel').handler(
            { id: 'shl-b2', shellFaehigkeiten: ['microphone', 'token:gemini'] },
            alsEditor,
            this.deps.toolDeps,
        );
        ShellTests.erwarte(
            editorNimmtAuf.isError === true && /Only the owner may add token:gemini/.test(JSON.stringify(editorNimmtAuf)),
            `Editor darf token:gemini nicht aufnehmen: ${JSON.stringify(editorNimmtAuf).slice(0, 200)}`,
        );
        const editorAndere = await werkzeug('update_kennel').handler(
            { id: 'shl-b2', shellFaehigkeiten: ['microphone', 'camera'] },
            alsEditor,
            this.deps.toolDeps,
        );
        ShellTests.erwarte(!editorAndere.isError, 'Editor darf andere Faehigkeiten aendern');
        const besitzerNimmtAuf = await werkzeug('update_kennel').handler(
            { id: 'shl-b2', shellFaehigkeiten: ['camera', 'token:gemini'] },
            ShellTests.als(this.O),
            this.deps.toolDeps,
        );
        ShellTests.erwarte(!besitzerNimmtAuf.isError, `Besitzer nimmt token:gemini auf: ${JSON.stringify(besitzerNimmtAuf).slice(0, 200)}`);
        const editorBehaelt = await werkzeug('update_kennel').handler(
            { id: 'shl-b2', shellFaehigkeiten: ['token:gemini', 'microphone'] },
            alsEditor,
            this.deps.toolDeps,
        );
        ShellTests.erwarte(!editorBehaelt.isError, 'Editor darf token:gemini behalten (Reihenfolge egal) und andere aendern');
        const editorEntfernt = await werkzeug('update_kennel').handler(
            { id: 'shl-b2', shellFaehigkeiten: ['microphone'] },
            alsEditor,
            this.deps.toolDeps,
        );
        ShellTests.erwarte(!editorEntfernt.isError, 'Editor darf token:gemini entfernen');
        const editorNeu = await werkzeug('update_kennel').handler(
            { id: 'shl-b2', shellFaehigkeiten: ['token:gemini'] },
            alsEditor,
            this.deps.toolDeps,
        );
        ShellTests.erwarte(editorNeu.isError === true, 'danach darf der Editor es nicht wieder aufnehmen');
        const schema = JSON.stringify(werkzeug('build_kennel').inputSchema);
        ShellTests.erwarte(schema.includes('shellFaehigkeiten') && schema.includes('token:gemini'), 'build_kennel kennt das Feld');
    }

    // --- Route --------------------------------------------------------------------------------

    private auskunft(kennelListe: Record<string, ShellKennelAnsicht>): ShellKennelAuskunft {
        return new ShellKennelAuskunft({
            kennel: async (id) => kennelListe[id] ?? null,
            keys: this.keyStore,
        });
    }

    /** Ein Handler mit oder ohne Shell ueber denselben Kennels; zaehlt die Laeufe (runKennel). */
    private async bauApp(
        registry: PluginRegistry,
        pluginRouten: PluginRouteHandler,
        mitShell: boolean,
    ): Promise<{ http: MiniHttp; laeufe: () => number }> {
        const handler = new KennelRunHandler({
            kennelsController: this.deps.kennelsController,
            nodesStore: this.deps.nodesStore,
            baseDogsMap: this.deps.baseDogsMap,
            callCounter: { record: () => undefined, recordHit: () => undefined } as never,
        });
        let laeufe = 0;
        const lauf = handler.runKennel.bind(handler);
        handler.runKennel = (async (...args: Parameters<KennelRunHandler['runKennel']>) => {
            laeufe++;
            return lauf(...args);
        }) as KennelRunHandler['runKennel'];
        if (mitShell) {
            handler.useShellSeiten(ShellSeitenAnbieter.erzeuge(pluginRouten)); // die echte Verdrahtung (D7)
        }
        const app = express();
        app.use(express.json());
        app.use(new SecurityHeaders().middleware());
        app.use(new CorsHeaders(() => undefined).middleware());
        app.use(new ResponseCompression().middleware()); // wie createHttpApplication: gepackte Antworten schreiben ihre Kopfzeilen asynchron
        app.use(MiniHttp.identity());
        pluginRouten.registerRoutes(app);
        new KennelSwaggerHandler(handler, this.deps.nodesStore).registerRoutes(app);
        handler.registerRoutes(app);
        return { http: await MiniHttp.start(app), laeufe: () => laeufe };
    }

    private async routeFall(kennels: TestKennels): Promise<void> {
        // Echte Kennels, echter Lauf-Handler, echtes Plugin: die Shell wickelt sich um HTML (nichts ist nachgebaut).
        const BOESE = '<p>boese</p><img src="x" onerror=\'alert(2)\'>"><script>alert(1)</script></iframe><iframe srcdoc="x">&amp;&quot;';
        const ids = [
            'shl-nur-mikro',
            'shl-alles',
            'shl-leer',
            'shl-json',
            'shl-privat',
            'shl-privat-leer',
            'shl-A.b_c',
            'shl-boese',
            'shl-base',
        ];
        await kennels.removeLeftovers(ids);
        const dog = await this.dog(kennels, 'ShellRouteDog');
        const jsonDog = (await kennels.codeDog('ShellJsonDog', 'return { a: 1 };')).lineageId;
        const boeseDog = await kennels.htmlDog('ShellBoeseDog', BOESE);
        const baseDog = await kennels.htmlDog(
            'ShellBaseDog',
            '<!doctype html><html><head><base href="/k/anders"></head><body>b</body></html>',
        );
        const neu = (id: string, dogs: string[], extra: Record<string, unknown>) => kennels.kennel({ id, dogIds: dogs, ...extra } as never);
        await neu('shl-nur-mikro', [dog], { visibility: 'public', ownerId: this.O, shellFaehigkeiten: ['microphone'] });
        await neu('shl-alles', [dog], { visibility: 'public', ownerId: this.O, shellFaehigkeiten: [...SHELL_FAEHIGKEITEN] });
        await neu('shl-leer', [dog], { visibility: 'public', ownerId: this.O });
        await neu('shl-json', [jsonDog], { visibility: 'public', ownerId: this.O, shellFaehigkeiten: ['camera'] });
        await neu('shl-privat', [dog], { visibility: 'private', ownerId: this.O, shellFaehigkeiten: ['camera'] });
        await neu('shl-privat-leer', [dog], { visibility: 'private', ownerId: this.O });
        await neu('shl-A.b_c', [dog], { visibility: 'public', ownerId: this.O, shellFaehigkeiten: ['datei'] });
        await neu('shl-boese', [boeseDog], { visibility: 'public', ownerId: this.O, shellFaehigkeiten: ['microphone'] });
        await neu('shl-base', [baseDog], { visibility: 'public', ownerId: this.O, shellFaehigkeiten: ['microphone'] });
        const host = new ServerPluginHost({
            google: {} as never,
            freigaben: {} as never,
            basis: () => 'https://shl.test',
            shellAuskunft: new ShellKennelAuskunft({
                kennel: async (id) => {
                    const r = await this.deps.kennelsController.getById(id);
                    return r.ok && r.data ? (r.data as unknown as ShellKennelAnsicht) : null;
                },
                keys: this.keyStore,
            }),
        });
        const registry = PluginRegistry.ausBaseDogs([KennelShell], () => ({ name: '@martinschmieschek/slopdogs-dogs-shell' }), host, {
            hostFuer: (p) => host.fuerPlugin(p),
        });
        ShellTests.erwarte(registry.namen.includes('shell'), 'Plugin shell nicht registriert: ' + registry.namen.join(','));
        const pluginRouten = new PluginRouteHandler(registry, new SameOriginGuard(() => undefined));
        const mit = await this.bauApp(registry, pluginRouten, true);
        const ohne = await this.bauApp(registry, pluginRouten, false);
        const http = mit.http;
        try {
            const als = (u: string | null): Record<string, string> => (u ? { [MiniHttp.USER]: u } : {});
            const entschluessle = (html: string): string => {
                const m = /data-srcdoc="([^"]*)"/.exec(html);
                ShellTests.erwarte(m !== null, 'data-srcdoc fehlt');
                return m![1].replace(/&#(\d+);/g, (_x, n: string) => String.fromCharCode(Number(n)));
            };
            // 1. HTML + Faehigkeiten: die Antwort ist die Shell, mit dem HTML als srcdoc — ein Lauf, ohne jede Browser-Kennung.
            const vor = mit.laeufe();
            const mikro = await http.request('GET', '/k/shl-nur-mikro', als(this.A));
            ShellTests.erwarte(mit.laeufe() === vor + 1, 'genau ein Lauf je Aufruf der Shell: ' + (mit.laeufe() - vor));
            ShellTests.erwarte(
                mikro.status === 200 && mikro.body.includes('data-faehigkeiten="microphone"'),
                'Shell unter /k/: ' + mikro.status,
            );
            const srcdoc = entschluessle(mikro.body);
            ShellTests.erwarte(srcdoc.includes('<p>shell-test</p>'), 'der Kennel steckt im srcdoc: ' + srcdoc.slice(0, 120));
            ShellTests.erwarte(
                /<base href="http:\/\/127\.0\.0\.1:\d+\/k\/shl-nur-mikro">/.test(srcdoc),
                'base vorne im srcdoc: ' + srcdoc.slice(0, 160),
            );
            ShellTests.erwarte(
                srcdoc.includes('window.slopdogs=Object.freeze({"kennel":"shl-nur-mikro","pfad":"/k/shl-nur-mikro","query":""})'),
                'window.slopdogs',
            );
            const mitQuery = await http.request('GET', '/k/shl-nur-mikro?x=1&y=a%20b', als(this.A));
            ShellTests.erwarte(
                entschluessle(mitQuery.body).includes('"query":"?x=1\\u0026y=a%20b"'),
                'query im srcdoc: ' + entschluessle(mitQuery.body).slice(0, 220),
            );
            const pol = String(mikro.headers['permissions-policy']);
            ShellTests.erwarte(pol.includes('microphone=(self)') && pol.includes('camera=()') && !/\*/.test(pol), 'Policy: ' + pol);
            ShellTests.erwarte(
                mikro.headers['content-security-policy'] === "frame-ancestors 'none'",
                'CSP der Shell (der Rahmen erbt sie, sie darf ihn nicht enger fassen als /k/): ' + mikro.headers['content-security-policy'],
            );
            ShellTests.erwarte(mikro.headers['x-frame-options'] === 'DENY', 'Shell nicht einbettbar');
            ShellTests.erwarte(String(mikro.headers['cache-control']).includes('no-store'), 'Shell wird nicht gecacht');
            ShellTests.erwarte(
                /<iframe id="rahmen"[^>]*sandbox="[^"]*"/.test(mikro.body) && !/allow-same-origin/.test(mikro.body),
                'Rahmen sandboxed ohne allow-same-origin',
            );
            ShellTests.erwarte(
                !/<iframe[^>]*\ssrcdoc=/.test(mikro.body) && !/<iframe[^>]*\ssrc=/.test(mikro.body),
                'srcdoc setzt erst das Skript (kein Wettlauf mit dem ersten hallo)',
            );
            ShellTests.erwarte(
                mikro.body.includes('data-besitz="fremd"') && !mikro.body.includes('data-besitzer'),
                'ohne Namen des Besitzers',
            );
            const alles = await http.request('GET', '/k/shl-alles', als(this.O));
            ShellTests.erwarte(
                alles.body.includes('data-besitz="eigen"') && String(alles.headers['permissions-policy']).includes('camera=(self)'),
                'eigener Kennel',
            );
            const punkt = await http.request('GET', '/k/shl-A.b_c', {});
            ShellTests.erwarte(
                punkt.status === 200 && punkt.body.includes('data-faehigkeiten="datei"'),
                'ID mit Punkt und Unterstrich: ' + punkt.status,
            );
            // 2. Maskierung: boeses HTML bricht nie aus dem Attribut aus.
            const boese = await http.request('GET', '/k/shl-boese', als(this.A));
            ShellTests.erwarte(boese.status === 200, 'boeser Kennel: ' + boese.status);
            ShellTests.erwarte(
                boese.body.split('</iframe>').length === 2 && boese.body.split('<iframe').length === 2,
                'genau ein iframe, kein </iframe> aus dem Inhalt',
            );
            ShellTests.erwarte(!boese.body.includes('<script>alert(1)'), 'kein rohes Skript im Markup');
            ShellTests.erwarte(
                !/<img[^>]*onerror/.test(boese.body) && !boese.body.includes('alert(1)</script>'),
                'kein roher Inhalt im Markup',
            );
            const attr = /data-srcdoc="([^"]*)"/.exec(boese.body)![1];
            ShellTests.erwarte(!/[<>"']/.test(attr), 'Attributwert ohne Sonderzeichen: ' + attr.slice(0, 80));
            ShellTests.erwarte(
                entschluessle(boese.body).includes(BOESE),
                'der Inhalt kommt unveraendert zurueck (nach dem Lesen des Attributs)',
            );
            // 3. Ein eigenes <base> des Kennels bleibt.
            const base = entschluessle((await http.request('GET', '/k/shl-base', als(this.A))).body);
            ShellTests.erwarte(
                base.includes('<base href="/k/anders">') && !base.includes('/k/shl-base">'),
                'eigenes base bleibt, keins dazu',
            );
            ShellTests.erwarte(
                base.startsWith('<!doctype html><html><head><base') === false && base.startsWith('<!doctype html>'),
                'doctype bleibt vorn: ' + base.slice(0, 80),
            );
            // 4. Nur HTML: JSON kommt wie immer, auch mit Faehigkeiten; alles andere ebenso wie ohne Shell (Vergleich mit einem Handler ohne Shell).
            const gleich = async (
                pfad: string,
                kopf: Record<string, string>,
                was: string,
                methode = 'GET',
                body?: unknown,
            ): Promise<void> => {
                const x = await http.request(methode, pfad, kopf, body);
                const y = await ohne.http.request(methode, pfad, kopf, body);
                ShellTests.erwarte(x.status === y.status && x.body === y.body, was + ': Status/Koerper ' + x.status + ' vs ' + y.status);
                for (const h of [
                    'content-security-policy',
                    'cache-control',
                    'content-type',
                    'x-frame-options',
                    'permissions-policy',
                    'location',
                    'access-control-allow-origin',
                ]) {
                    ShellTests.erwarte(
                        String(x.headers[h]) === String(y.headers[h]),
                        was + ': Kopf ' + h + ': ' + x.headers[h] + ' vs ' + y.headers[h],
                    );
                }
            };
            await gleich('/k/shl-json', als(this.A), 'JSON-Kennel mit Faehigkeiten');
            await gleich('/k/shl-json', { ...als(this.A), accept: 'text/html' }, 'JSON-Kennel, Browser');
            await gleich('/k/shl-leer', als(this.A), 'Kennel ohne Faehigkeiten');
            await gleich(
                '/k/shl-leer',
                { ...als(this.A), accept: 'text/html', 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' },
                'Kennel ohne Faehigkeiten, Seitenaufruf',
            );
            await gleich('/k/shl-nur-mikro?version=nope', als(this.A), 'bestimmte Version');
            await gleich('/k/shl-nur-mikro', als(this.A), 'POST mit Faehigkeiten', 'POST', { a: 1 });
            await gleich('/k/shl-nur-mikro', als(this.A), 'HEAD mit Faehigkeiten', 'HEAD');
            // N2: ein fetch aus dem Rahmen (srcdoc, Origin null) auf /k/<id> — POST und GET — antwortet wie ohne Shell, mit CORS wie heute.
            await gleich('/k/shl-nur-mikro', { ...als(this.A), origin: 'null' }, 'POST aus dem Rahmen (Origin null)', 'POST', { a: 1 });
            await gleich('/k/shl-nur-mikro/openapi.json', { ...als(this.A), origin: 'null' }, 'GET aus dem Rahmen (Origin null)');
            const aus = await http.request('POST', '/k/shl-nur-mikro', { ...als(this.A), origin: 'null' }, { a: 1 });
            ShellTests.erwarte(
                aus.status === 200 && aus.body === '<p>shell-test</p>' && aus.headers['access-control-allow-origin'] === '*',
                'POST aus dem Rahmen kommt durch: ' + aus.status + ' ' + aus.headers['access-control-allow-origin'],
            );
            await gleich('/k/shl-nur-mikro/docs', als(this.A), 'docs');
            await gleich('/k/shl-nur-mikro/openapi.json', als(this.A), 'openapi');
            const ohneShell = await ohne.http.request('GET', '/k/shl-nur-mikro', als(this.A));
            ShellTests.erwarte(
                ohneShell.body === '<p>shell-test</p>' &&
                    /sandbox allow-scripts/.test(String(ohneShell.headers['content-security-policy'])),
                'Vergleichshandler liefert den Kennel pur',
            );
            ShellTests.erwarte(
                (await http.request('GET', '/k/shl-leer', als(this.A))).body === '<p>shell-test</p>',
                'ohne Faehigkeiten pur',
            );
            // 5. Privat und unbekannt: Verhalten wie bisher (kein Sonderweg der Shell), fuer beide gleich.
            for (const id of ['shl-privat', 'shl-privat-leer', 'shl-gibt-es-nicht']) {
                await gleich('/k/' + id, {}, id + ' anonym');
                await gleich('/k/' + id, { accept: 'text/html' }, id + ' anonym, Browser');
                await gleich('/k/' + id, als(this.A), id + ' angemeldet ohne Recht');
            }
            const eigen = await http.request('GET', '/k/shl-privat', als(this.O));
            ShellTests.erwarte(
                eigen.status === 200 && eigen.body.includes('data-faehigkeiten="camera"'),
                'privater Kennel fuer den Besitzer: die Shell',
            );
            // 6. Die alten Wege gibt es nicht.
            ShellTests.erwarte(
                (await http.request('GET', '/api/shell/k/shl-nur-mikro', als(this.A))).status === 404,
                '/api/shell/k/<id> entfernt',
            );
            ShellTests.erwarte(
                (await http.request('GET', '/k/shl-nur-mikro/rahmen', als(this.A))).status === 404,
                '/k/<id>/rahmen gibt es nicht',
            );
            ShellTests.erwarte(
                (await http.request('POST', '/api/shell/intern/seite/shl-nur-mikro', als(this.A), { srcdoc: 'x' })).status === 404,
                '/intern/ nicht als HTTP-Route',
            );
            // 7. Skript und Stil bleiben unter /api/shell.
            const skript = await http.request('GET', '/api/shell/skript');
            ShellTests.erwarte(
                skript.body.includes('nicht_angemeldet') && skript.body.includes('data-srcdoc'),
                'Skript: Anmeldung und srcdoc',
            );
            ShellTests.erwarte(skript.body.includes("location.href === 'about:blank'"), 'Skript: leeres erstes Dokument zaehlt nicht');
            ShellTests.erwarte((await http.request('GET', '/api/shell/stil')).status === 200, 'Stil');
            // 8. Bindung (D1): die Marke steht in der Shell-Seite UND im Skript an der Spitze des srcdoc, nirgends sonst, je Antwort neu.
            const marke1 = /data-marke="([A-Za-z0-9_-]{16,64})"/.exec(mikro.body)?.[1] ?? '';
            ShellTests.erwarte(marke1 !== '', 'data-marke in der Shell-Seite');
            ShellTests.erwarte(
                srcdoc.startsWith('<p>') === false && srcdoc.indexOf('shell:dokument') > 0 && srcdoc.includes(JSON.stringify(marke1)),
                'Bindungs-Skript mit der Marke im srcdoc: ' + srcdoc.slice(0, 200),
            );
            ShellTests.erwarte(
                srcdoc.indexOf('shell:dokument') < srcdoc.indexOf('<base') &&
                    srcdoc.indexOf('shell:dokument') < srcdoc.indexOf('window.slopdogs'),
                'Bindung steht vor allem anderen',
            );
            ShellTests.erwarte(
                srcdoc.includes('c.textContent=""') && srcdoc.includes('pagehide') && srcdoc.includes('shell:weg'),
                'Skript loescht seinen Text und meldet das Verlassen',
            );
            const zweite = await http.request('GET', '/k/shl-nur-mikro', als(this.A));
            const marke2 = /data-marke="([A-Za-z0-9_-]{16,64})"/.exec(zweite.body)?.[1] ?? '';
            ShellTests.erwarte(marke2 !== '' && marke2 !== marke1, 'jede Antwort hat eine neue Marke');
            ShellTests.erwarte(
                mikro.body.split(marke1).length === 3 || entschluessle(mikro.body).split(marke1).length === 2,
                'Marke nur in data-marke und im Skript des srcdoc',
            );
            // hatBase (D5): nur ein echtes <base href> zaehlt, nicht Kommentar, Skript, Attributwert, Rohtext.
            for (const [html, soll] of [
                ['<head><base href="/x"></head>', true],
                ['<head><BASE target=_blank HREF=/x></head>', true],
                ['<head><base target="_blank"></head>', false],
                ['<!-- <base href="/x"> --><p>a</p>', false],
                ['<script>var s = "<base href=/x>";</script>', false],
                ['<p title="<base href=/x>">a</p>', false],
                ['<p data-x=\'<base href="/x">\'>a</p>', false],
                ['<textarea><base href=/x></textarea>', false],
                ['<style>/* <base href="/x"> */</style>', false],
                ['<!-- x --><base href="/x">', true],
                ['<script>a</script><base href="/x">', true],
                ['<p>keine Basis</p>', false],
            ] as Array<[string, boolean]>) {
                ShellTests.erwarte(ShellEinwickler.hatBase(html) === soll, 'hatBase(' + html + ') = ' + !soll);
            }
            // E2: die Einsatzstelle ist das erste ECHTE <head> (nicht in Kommentar, Skript, Attribut), sonst <html>, doctype, ganz vorn.
            const binde = (html: string): string =>
                ShellEinwickler.vorbereiten(html, { origin: null, kennelId: 'k', query: '', marke: 'MarkeMarkeMarke1234' });
            const BIND = '<script>(function(m){';
            for (const [html, vorn] of [
                ['<!-- <head> --><head><title>x</title></head>', '<!-- <head> --><head>'],
                ['<script>var s="<head>";</script><head><meta charset=utf-8></head>', '<script>var s="<head>";</script><head>'],
                ['<p title="<head>">a</p><head></head>', '<p title="<head>">a</p><head>'],
                ["<textarea><head></textarea><HEAD data-x='>'>", "<textarea><head></textarea><HEAD data-x='>'>"],
                ['<html lang="de"><body>x</body></html>', '<html lang="de"><head>'],
                ['<!doctype html><p>x</p>', '<!doctype html><head>'],
                ['<!-- <head> --><p>x</p>', ''],
                ['<p title="<head>">a</p>', ''],
            ] as Array<[string, string]>) {
                const aus = binde(html);
                ShellTests.erwarte(aus.startsWith(vorn + BIND), 'Einsatz an der echten Stelle: ' + html + ' -> ' + aus.slice(0, 90));
                ShellTests.erwarte(aus.includes(html.slice(-6)), 'Kennel-HTML bleibt erhalten');
            }
            // D4: die Vertrauensmarke gilt nur waehrend des Schreibens der Shell-Seite und faellt danach auf den vorigen Wert (fail-closed).
            const sende = (PluginRouteHandler as unknown as Record<string, (...a: unknown[]) => void>)['sendeSeite'];
            const attrappe = (wirft: boolean, locals: Record<string, unknown>) => {
                const gesehen: unknown[] = [];
                const res = {
                    locals,
                    setHeader: () => undefined,
                    status: () => res,
                    send: () => {
                        gesehen.push(locals.kennelPageTrusted);
                        if (wirft) throw new Error('boom');
                    },
                };
                return { res, gesehen };
            };
            const seite = { art: 'html', inhalt: '<p>x</p>', kennelInhalt: true };
            for (const [vorher, wirft] of [
                [undefined, false],
                [undefined, true],
                [true, false],
                [true, true],
            ] as Array<[boolean | undefined, boolean]>) {
                const locals: Record<string, unknown> = vorher === undefined ? {} : { kennelPageTrusted: vorher };
                const a = attrappe(wirft, locals);
                let geworfen = false;
                try {
                    sende.call(PluginRouteHandler, {}, a.res, 200, seite);
                } catch {
                    geworfen = true;
                }
                ShellTests.erwarte(geworfen === wirft, 'Wurf wird nicht verschluckt');
                ShellTests.erwarte(a.gesehen[0] === true, 'waehrend des Schreibens vertraut');
                ShellTests.erwarte(
                    locals.kennelPageTrusted === (wirft ? vorher : true),
                    'nach dem Wurf wie vorher, nach dem Schreiben vergeben (' + vorher + '/' + wirft + '): ' + locals.kennelPageTrusted,
                );
            }
            // Gepackte Antwort (Accept-Encoding): die Kopfzeilen entstehen erst nach send() — die Shell-Seite hat trotzdem keine Sandbox.
            for (const kodierung of ['br', 'gzip']) {
                const gepackt = await http.request('GET', '/k/shl-nur-mikro', { ...als(this.A), 'accept-encoding': kodierung });
                ShellTests.erwarte(
                    gepackt.headers['content-encoding'] === kodierung,
                    'Antwort ist gepackt: ' + gepackt.headers['content-encoding'],
                );
                ShellTests.erwarte(
                    gepackt.headers['content-security-policy'] === "frame-ancestors 'none'",
                    'gepackte Shell-Seite ohne Sandbox: ' + gepackt.headers['content-security-policy'],
                );
            }
            // D4 gesamt: wirft das Plugin beim Bau der Seite, kommt der Kennel mit Sandbox, ohne dass die Marke haengen bleibt.
            const spaeter = await http.request('GET', '/k/shl-leer', als(this.A));
            ShellTests.erwarte(
                /sandbox allow-scripts/.test(String(spaeter.headers['content-security-policy'])),
                'Kennel ohne Shell bleibt in der Sandbox',
            );
            // D5: Kopf-Paritaet der Shell-Seite zu /k/ (Referrer-Policy des Servers, COOP mit Opener fuer Popups, kein eigenes Meta).
            ShellTests.erwarte(
                mikro.headers['referrer-policy'] === 'strict-origin-when-cross-origin' && !mikro.body.includes('name="referrer"'),
                'Referrer-Policy wie unter /k/: ' + mikro.headers['referrer-policy'],
            );
            ShellTests.erwarte(
                mikro.headers['cross-origin-opener-policy'] === 'same-origin-allow-popups',
                'COOP laesst Popups ihren Opener behalten: ' + mikro.headers['cross-origin-opener-policy'],
            );
            ShellTests.erwarte(
                /<iframe id="rahmen"[^>]*\sallow="[^"]*gamepad[^"]*"/.test(mikro.body) &&
                    !/allow="[^"]*(microphone|camera|geolocation)/.test(mikro.body),
                'allow am Rahmen: nur nicht angemeldbare Funktionen',
            );
            ShellTests.erwarte(!/accelerometer=\(\)/.test(pol), 'Lage-Sensoren nicht gesperrt: ' + pol);
            // D6: UI, API und Auth werden nie eingebettet; Kennel-Seiten und Dateien behalten ihr Verhalten.
            for (const pfad of ['/api/shell/skript', '/api/shell/stil', '/api/nicht-da']) {
                const r = await http.request('GET', pfad, als(this.A));
                ShellTests.erwarte(
                    String(r.headers['content-security-policy']).includes("frame-ancestors 'none'") &&
                        r.headers['x-frame-options'] === 'DENY',
                    pfad + ' nicht einbettbar: ' + r.headers['content-security-policy'] + ' / ' + r.headers['x-frame-options'],
                );
            }
            // HEAD auf einen Kennel mit Faehigkeiten fuehrt nichts aus und liefert die Koepfe des Kennels (keine Shell).
            const kopf = await http.request('HEAD', '/k/shl-nur-mikro', als(this.A));
            ShellTests.erwarte(
                /sandbox allow-scripts/.test(String(kopf.headers['content-security-policy'])) && kopf.body === '',
                'HEAD: Sandbox-Koepfe, kein Koerper',
            );
        } finally {
            await http.close();
            await ohne.http.close();
        }
        void registry;
    }

    private async n1Fall(kennels: TestKennels): Promise<void> {
        const k = this.deps.kennelsController;
        const dog = await this.dog(kennels, 'ShellN1Dog');
        await kennels.removeLeftovers(['shl-n1']);
        const v1 = await kennels.kennel({
            id: 'shl-n1',
            dogIds: [dog],
            visibility: 'public',
            ownerId: this.O,
            editors: [this.A],
            shellFaehigkeiten: ['token:gemini'],
        } as never);
        const kopf = async () => ShellFaehigkeiten.vonKennel((await k.getById('shl-n1')).data);
        ShellTests.erwarte((await kopf()).includes('token:gemini'), 'Ausgang: token:gemini gesetzt');
        // Der Besitzer nimmt es heraus (neue Kopfversion).
        const raus = await k.save({ id: 'shl-n1', shellFaehigkeiten: ['microphone'], speichernderId: this.O } as never);
        ShellTests.erwarte(raus.ok && JSON.stringify(await kopf()) === '["microphone"]', 'Besitzer entfernt token:gemini');
        // Der Editor speichert ueber die GUID der ERSTEN Version (mit token:gemini darin), ohne Angabe zur Shell, mit anderer Aenderung.
        const ueberAlt = await k.save({ id: v1.versionId, description: 'ueber alte Version', speichernderId: this.A } as never);
        ShellTests.erwarte(ueberAlt.ok, 'Editor speichert ueber die alte Version: ' + ueberAlt.error);
        ShellTests.erwarte(
            JSON.stringify(await kopf()) === '["microphone"]',
            'der neue Kopf traegt die Liste des Kopfs, nicht die der alten Version: ' + JSON.stringify(await kopf()),
        );
        // Ausdruecklich mit token:gemini ueber die alte GUID: abgelehnt.
        const mitGemini = await k.save({
            id: v1.versionId,
            description: 'noch einmal',
            shellFaehigkeiten: ['token:gemini'],
            speichernderId: this.A,
        } as never);
        ShellTests.erwarte(
            !mitGemini.ok && /owner/i.test(String(mitGemini.error)),
            'Editor setzt token:gemini ueber alte GUID: ' + mitGemini.error,
        );
        const amKopf = await k.save({ id: 'shl-n1', shellFaehigkeiten: ['microphone', 'token:gemini'], speichernderId: this.A } as never);
        ShellTests.erwarte(!amKopf.ok, 'Editor setzt token:gemini am Kopf');
        // Ein Editor darf andere Faehigkeiten setzen und token:gemini behalten, wenn der Kopf es hat.
        const camera = await k.save({ id: 'shl-n1', shellFaehigkeiten: ['camera'], speichernderId: this.A } as never);
        ShellTests.erwarte(camera.ok && JSON.stringify(await kopf()) === '["camera"]', 'Editor setzt andere Faehigkeiten');
        const wieder = await k.save({ id: 'shl-n1', shellFaehigkeiten: ['camera', 'token:gemini'], speichernderId: this.O } as never);
        ShellTests.erwarte(wieder.ok && (await kopf()).includes('token:gemini'), 'der Besitzer setzt es wieder');
        const behalten = await k.save({ id: 'shl-n1', description: 'Editor aendert nur den Text', speichernderId: this.A } as never);
        ShellTests.erwarte(
            behalten.ok && (await kopf()).includes('token:gemini'),
            'ohne Angabe bleibt die Liste des Kopfs (auch mit token:gemini)',
        );
    }

    private async n4n9Fall(): Promise<void> {
        let abfragen = 0;
        let jetzt = Date.parse('2026-12-16T12:00:00Z');
        const liste: Record<string, ShellKennelAnsicht> = {
            'shl-memo': { lineageId: 'shl-memo', visibility: 'public', ownerId: this.O, shellFaehigkeiten: ['microphone'] },
        };
        const gemerkt = new ShellKennelAuskunft({
            kennel: async (id) => {
                abfragen++;
                return liste[id] ?? null;
            },
            now: () => new Date(jetzt),
            merkeMs: 3000,
        });
        for (let i = 0; i < 5; i++) await gemerkt.kennel('shl-memo', this.A);
        ShellTests.erwarte(abfragen === 1, 'fuenf Aufrufe, eine Abfrage: ' + abfragen);
        await gemerkt.kennel('shl-memo', this.B);
        ShellTests.erwarte(abfragen === 2, 'anderer Besucher, eigene Auskunft: ' + abfragen);
        jetzt += 3001;
        await gemerkt.kennel('shl-memo', this.A);
        ShellTests.erwarte(abfragen === 3, 'nach Ablauf neu gelesen: ' + abfragen);
        abfragen = 0;
        const frisch = new ShellKennelAuskunft({ kennel: async (id) => (abfragen++, liste[id] ?? null) });
        await frisch.kennel('shl-memo', this.A);
        await frisch.kennel('shl-memo', this.A);
        ShellTests.erwarte(abfragen === 2, 'ohne merkeMs wird nie gemerkt: ' + abfragen);
        // N9: der Origin fuer das <base> kommt aus der Konfiguration, sonst aus dem Host (auch [IPv6]); Unbrauchbares: null.
        const alt = process.env.MCP_BASE_URL;
        try {
            const req = (host: string, protocol = 'http') => ({ get: (n: string) => (n === 'host' ? host : undefined), protocol }) as never;
            delete process.env.MCP_BASE_URL;
            ShellTests.erwarte(PluginRouteHandler.kennelOrigin(req('127.0.0.1:3000')) === 'http://127.0.0.1:3000', 'Host mit Port');
            ShellTests.erwarte(PluginRouteHandler.kennelOrigin(req('[::1]:3000')) === 'http://[::1]:3000', 'IPv6-Host');
            ShellTests.erwarte(PluginRouteHandler.kennelOrigin(req('evil.com/x y')) === null, 'unbrauchbarer Host');
            process.env.MCP_BASE_URL = 'https://slopdogs.example/pfad';
            ShellTests.erwarte(PluginRouteHandler.kennelOrigin(req('inner:3000')) === 'https://slopdogs.example', 'Konfiguration vor Host');
        } finally {
            if (alt === undefined) delete process.env.MCP_BASE_URL;
            else process.env.MCP_BASE_URL = alt;
        }
    }

    // --- Gemini-Key ---------------------------------------------------------------------------

    private kennelAnsicht(extra: Partial<ShellKennelAnsicht> = {}): Record<string, ShellKennelAnsicht> {
        return {
            'shl-gem': {
                lineageId: 'shl-gem',
                visibility: 'public',
                ownerId: this.O,
                shellFaehigkeiten: ['token:gemini'],
                besucherSchluesselVon: this.O,
                ...extra,
            },
        };
    }

    private async setzeKey(besitzer: string, nutzung: 'nur_ich' | 'besucher', limit?: number): Promise<string> {
        const secret = `shl-${randomBytes(18).toString('base64url')}`;
        await this.keyStore.set(besitzer, {
            alias: 'gemini',
            secret,
            allowedDomains: [DOMAIN],
            nutzung,
            ...(limit !== undefined ? { tageslimitBesucher: limit } : {}),
        });
        return secret;
    }

    private async geminiFaelle(): Promise<void> {
        await this.aufraeumen();
        const a = this.auskunft(this.kennelAnsicht());
        // 4. kein Key
        let r = await a.geminiSchluessel('shl-gem', this.B);
        ShellTests.erwarte('grund' in r && r.grund === 'kein_key', `kein Key: ${JSON.stringify(r)}`);
        ShellTests.erwarte((await a.kennel('shl-gem', this.B))?.geminiZahlt === 'keiner', 'Knopf: kein Key');
        // 3. Besitzer-Key nicht freigegeben (nur ich)
        await this.setzeKey(this.O, 'nur_ich');
        r = await a.geminiSchluessel('shl-gem', this.B);
        ShellTests.erwarte('grund' in r && r.grund === 'kein_key', `nur_ich: ${JSON.stringify(r)}`);
        // Key freigegeben, aber der Kennel nicht fuer Besucher-Schluessel bestaetigt
        await this.aufraeumen();
        await this.setzeKey(this.O, 'besucher');
        const unbestaetigt = this.auskunft(this.kennelAnsicht({ besucherSchluesselVon: null }));
        r = await unbestaetigt.geminiSchluessel('shl-gem', this.B);
        ShellTests.erwarte('grund' in r && r.grund === 'kein_key', `Kennel nicht bestaetigt: ${JSON.stringify(r)}`);
        // 2. Besitzer-Key freigegeben
        r = await a.geminiSchluessel('shl-gem', this.B);
        ShellTests.erwarte(
            'wert' in r && r.herkunft === 'besitzer' && r.besitzerId === this.O,
            `Besitzer-Key: ${JSON.stringify(Object.keys(r))}`,
        );
        const knopf = await a.kennel('shl-gem', this.B);
        ShellTests.erwarte(
            knopf?.geminiZahlt === 'besitzer' && knopf.geminiRest === undefined && !('besitzerName' in knopf),
            `Knopf: Key des Besitzers, ohne Namen und ohne Zaehler: ${JSON.stringify(knopf)}`,
        );
        // 1. eigener Key — und nie der Besitzer-Key bei eigenem Key
        const eigen = await this.setzeKey(this.A, 'nur_ich');
        const vorher = await this.prisma.userKey.findFirst({ where: { ownerId: this.O } });
        r = await a.geminiSchluessel('shl-gem', this.A);
        ShellTests.erwarte('wert' in r && r.herkunft === 'eigener' && r.wert === eigen, 'eigener Key vor dem Besitzer-Key');
        const nachher = await this.prisma.userKey.findFirst({ where: { ownerId: this.O } });
        ShellTests.erwarte(vorher?.besucherHeute === nachher?.besucherHeute, 'Besitzer-Key wurde bei eigenem Key nicht gezaehlt');
        ShellTests.erwarte((await a.kennel('shl-gem', this.A))?.geminiZahlt === 'du', 'Knopf: dein Key');
        // der Besitzer selbst: nur sein eigener Key
        r = await a.geminiSchluessel('shl-gem', this.O);
        ShellTests.erwarte('wert' in r && r.herkunft === 'eigener', 'Besitzer nutzt seinen eigenen Key');
        // B1: eine alte Versions-ID (nicht die Lineage) behaelt keine Faehigkeiten und praegt nichts
        const alt = new ShellKennelAuskunft({
            kennel: async () => ({ ...this.kennelAnsicht()['shl-gem'], id: 'a1b2c3d4-0000-4000-8000-000000000001' }),
            keys: this.keyStore,
        });
        ShellTests.erwarte(
            (await alt.kennel('a1b2c3d4-0000-4000-8000-000000000001', this.B)) === null,
            'alte Versions-ID: keine Shell-Auskunft',
        );
        const rAlt = await alt.geminiSchluessel('a1b2c3d4-0000-4000-8000-000000000001', this.B);
        ShellTests.erwarte('grund' in rAlt, 'alte Versions-ID: kein Besitzer-Key');
        // Kennel ohne die Faehigkeit gibt nie einen Key
        const ohne = this.auskunft(this.kennelAnsicht({ shellFaehigkeiten: ['microphone'] }));
        r = await ohne.geminiSchluessel('shl-gem', this.A);
        ShellTests.erwarte('grund' in r, 'ohne token:gemini kein Key');
    }

    private async limitFall(): Promise<void> {
        await this.aufraeumen();
        const a = this.auskunft(this.kennelAnsicht());
        await this.setzeKey(this.O, 'besucher', 2);
        let k = await a.kennel('shl-gem', this.B);
        ShellTests.erwarte(
            k?.geminiZahlt === 'besitzer' && k.geminiRest === undefined,
            `Fremde sehen keinen Zaehler: ${JSON.stringify(k)}`,
        );
        const eigener = await this.auskunft(this.kennelAnsicht()).kennel('shl-gem', this.O);
        ShellTests.erwarte(
            eigener?.geminiZahlt === 'du' && eigener.geminiRest === 2,
            `der Besitzer sieht den Rest seines Besucher-Keys: ${JSON.stringify(eigener)}`,
        );
        let r = await a.geminiSchluessel('shl-gem', this.B);
        ShellTests.erwarte('wert' in r, 'Token 1');
        k = await a.kennel('shl-gem', this.B);
        ShellTests.erwarte(k?.geminiRest === undefined, 'Fremde sehen nie den Rest');
        r = await a.geminiSchluessel('shl-gem', this.A);
        ShellTests.erwarte('wert' in r, 'Token 2 (anderer Besucher, gleicher Key)');
        r = await a.geminiSchluessel('shl-gem', this.B);
        ShellTests.erwarte('grund' in r && r.grund === 'besucher_limit_erreicht', `Limit: ${JSON.stringify(Object.keys(r))}`);
        k = await a.kennel('shl-gem', this.B);
        ShellTests.erwarte(k?.geminiZahlt === 'limit', `Knopf Limit erreicht: ${k?.geminiZahlt}`);
        const zeile = await this.prisma.userKey.findFirst({ where: { ownerId: this.O } });
        ShellTests.erwarte(zeile?.besucherHeute === 2, `genau 2 gezaehlt: ${zeile?.besucherHeute}`);
        // unbegrenzt (0)
        await this.aufraeumen();
        await this.setzeKey(this.O, 'besucher', 0);
        k = await a.kennel('shl-gem', this.B);
        ShellTests.erwarte(k?.geminiZahlt === 'besitzer', `unbegrenzt: ${JSON.stringify(k)}`);
        // C8: auch "unbegrenzt" hat einen harten Tagesdeckel in der Summe des Tages
        const zeile0 = await this.prisma.userKey.findFirst({ where: { ownerId: this.O } });
        await this.prisma.userKey.update({
            where: { id: zeile0!.id },
            data: { besucherTag: besucherTagVon(new Date()), besucherHeute: SHELL_GEMINI_TAGESDECKEL },
        });
        const r0 = await a.geminiSchluessel('shl-gem', this.B);
        ShellTests.erwarte(
            'grund' in r0 && r0.grund === 'besucher_limit_erreicht',
            `Deckel bei unbegrenzt: ${JSON.stringify(Object.keys(r0))}`,
        );
        ShellTests.erwarte((await a.kennel('shl-gem', this.B))?.geminiZahlt === 'limit', 'Knopf: Limit erreicht beim Deckel');
        await this.prisma.userKey.update({ where: { id: zeile0!.id }, data: { besucherHeute: SHELL_GEMINI_TAGESDECKEL - 1 } });
        ShellTests.erwarte('wert' in (await a.geminiSchluessel('shl-gem', this.B)), 'unter dem Deckel noch frei');
        // N8: der Deckel steckt in der atomaren Bedingung — gleichzeitige Aufrufe ueberschreiten ihn nicht.
        await this.prisma.userKey.update({
            where: { id: zeile0!.id },
            data: { besucherTag: besucherTagVon(new Date()), besucherHeute: SHELL_GEMINI_TAGESDECKEL - 2 },
        });
        const parallel = await Promise.all(Array.from({ length: 8 }, (_x, i) => a.geminiSchluessel('shl-gem', i % 2 ? this.A : this.B)));
        const ok = parallel.filter((x) => 'wert' in x).length;
        const nachher = await this.prisma.userKey.findUnique({ where: { id: zeile0!.id } });
        ShellTests.erwarte(
            ok === 2 && nachher?.besucherHeute === SHELL_GEMINI_TAGESDECKEL,
            'acht gleichzeitig, zwei frei: ' + ok + ' / ' + nachher?.besucherHeute,
        );
    }

    private async anonymFall(): Promise<void> {
        await this.aufraeumen();
        const a = this.auskunft(this.kennelAnsicht());
        let k = await a.kennel('shl-gem', null);
        ShellTests.erwarte(k?.angemeldet === false && k.geminiZahlt === 'anmelden', `anonym ohne Besitzer-Key: ${JSON.stringify(k)}`);
        let r = await a.geminiSchluessel('shl-gem', null);
        ShellTests.erwarte('grund' in r && r.grund === 'kein_key', 'anonym ohne Besitzer-Key');
        await this.setzeKey(this.O, 'besucher', 5);
        k = await a.kennel('shl-gem', null);
        ShellTests.erwarte(
            k?.geminiZahlt === 'besitzer' && k.geminiRest === undefined,
            `anonym sieht den Besitzer-Key ohne Zaehler: ${JSON.stringify(k)}`,
        );
        r = await a.geminiSchluessel('shl-gem', null);
        ShellTests.erwarte('wert' in r && r.herkunft === 'besitzer', 'anonymer Besucher bekommt den freigegebenen Besitzer-Key');
        const zeile = await this.prisma.userKey.findFirst({ where: { ownerId: this.O } });
        ShellTests.erwarte(zeile?.besucherHeute === 1, 'anonymer Abruf zaehlt');
        // privater Kennel: anonym bekommt nichts
        const privat = this.auskunft(this.kennelAnsicht({ visibility: 'private' }));
        r = await privat.geminiSchluessel('shl-gem', null);
        ShellTests.erwarte('grund' in r, 'privater Kennel: anonym kein Key');
    }

    private async sperreFall(): Promise<void> {
        const sperre = new PluginSchluesselSperre();
        const host = new ServerPluginHost({ google: {} as never, freigaben: {} as never, basis: () => 'https://shl.test' });
        const pakete = new Map<unknown, string>([
            [GeminiStatus, '@martinschmieschek/slopdogs-dogs-gemini'],
            [TelegramNachricht, '@martinschmieschek/slopdogs-dogs-telegram'],
        ]);
        PluginRegistry.ausBaseDogs([GeminiStatus, TelegramNachricht], (k) => (pakete.has(k) ? { name: pakete.get(k)! } : null), host, {
            schluesselSperre: sperre,
            hostFuer: (p) => host.fuerPlugin(p),
        });
        ShellTests.erwarte(sperre.istReserviert('gemini') && sperre.istReserviert('telegram-bot'), 'beide reserviert');
        // C1: kein Alias hat einen Sonderweg fuer Besucher; der Besitzer-Key des Shell-Wegs laeuft nur ueber ShellKennelAuskunft.
        ShellTests.erwarte(!('besucherErlaubt' in sperre), 'es gibt kein besucherErlaubt mehr');
    }
}
