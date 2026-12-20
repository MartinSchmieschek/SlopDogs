/**
 * Kennel-Shell-Prototyp: das Feld `shellFaehigkeiten` am Kennel (Speichern, Versionen, MCP-Pruefung), die Shell-Route
 * die Shell unter `/k/<id>` als Seitenaufruf (Leiste und Permissions-Policy nur fuer das Angemeldete, frame-src genau die innere
 * Adresse, alles andere unveraendert, Anmelde-Hinweis fuer privat und unbekannt), der Besitzer-Hinweis
 * und die vier Gemini-Key-Faelle samt Limit, anonymem Besucher und der Sperre fuer `telegram-bot`.
 *
 * Kein Netz: der Key-Store arbeitet gegen die Auth-DB der Testumgebung (Eintraege mit Praefix `shl-`, nach dem Lauf weg), die
 * Token-Praegung gegen Google gehoert nicht hierher (sie ist in den Tests des Pakets dogs-gemini).
 */
import { createHash, createHmac, randomBytes } from 'crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import * as ts from 'typescript';
import express from 'express';
import type { IDogPlugin, IPluginInstanz, PluginAntwort } from '@martinschmieschek/slopdogs-core';
import type { IKennelConfig } from '@martinschmieschek/slopdogs-core/runtime';
import { GeminiStatus } from '@martinschmieschek/slopdogs-dogs-gemini';
import { safeReturnTo } from '../../mcp/auth/safeReturnTo';
import { CorsHeaders } from '../../server-app/CorsHeaders';
import { ResponseCompression } from '../../server-app/ResponseCompression';
import { KennelShell, SHELL_GERAET_PRAEFIXE } from '@martinschmieschek/slopdogs-dogs-shell';
import { TelegramNachricht } from '@martinschmieschek/slopdogs-dogs-telegram';
import type { KennelController } from '../../api/KennelController';
import { KennelSwaggerHandler } from '../../api/routes/KennelSwaggerHandler';
import { KennelRunHandler, type ShellSeiten } from '../../api/routes/KennelRunHandler';
import { KennelFavoriteHandler } from '../../api/routes/KennelFavoriteHandler';
import { LandingKennels } from '../../mcp/auth/landingKennels';
import { ShellEinwickler } from '../../services/shell/ShellEinwickler';
import { SHELL_PROTOKOLL_SERVER, ShellSeitenAnbieter } from '../../services/shell/ShellSeitenAnbieter';
import { PluginRouteHandler } from '../../api/routes/PluginRouteHandler';
import { SameOriginGuard } from '../../mcp/auth/sameOriginGuard';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { runView } from '../../mcp/auth/visibility';
import { getKennelTools } from '../../mcp/tools/kennels';
import type { ToolDeps } from '../../mcp/tools/types';
import { SecurityHeaders } from '../../server-app/SecurityHeaders';
import { KeyStoreService, MasterKeyring, besucherTagVon } from '../../services/KeyStoreService';
import { ServerPluginHost } from '../../services/plugins/PluginHost';
import { PluginRegistry } from '../../services/plugins/PluginRegistry';
import { PluginSchluesselSperre } from '../../services/plugins/PluginSchluesselSperre';
import { SHELL_FAEHIGKEITEN, ShellFaehigkeiten } from '../../services/shell/ShellFaehigkeiten';
import {
    SHELL_GEMINI_TAGESDECKEL,
    SHELL_MARKEN_KONTEXT,
    SHELL_NAME_MAX,
    ShellKennelAuskunft,
    type ShellKennelAnsicht,
    type ShellKennelAuskunftOptionen,
} from '../../services/shell/ShellKennelAuskunft';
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
    /** Server-Geheimnis der Marken: je Lauf zufaellig, nie ein fester Wert. */
    private readonly GEHEIMNIS = randomBytes(32).toString('base64url');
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
                'Shell A1/C1/C2: Auskunft — Erlaubnis-Schluessel (HMAC, je Besucher, Editoren) und Konto-Marke, Name, Bewerten, Favorit',
                () => this.auskunftFelderFall(),
            );
            await this.fall(
                'Shell: Einwickler — base mit target=_top, eigenes base/target des Kennels gilt, Titel-Spiegel im Bindungs-Skript',
                () => this.einwicklerFall(),
            );
            await this.fall('Shell: Seite mit Kennel-Inhalt immer frame-ancestors none + DENY (ein Feld einbettbar wirkt nicht)', () =>
                this.nieEinbettbarFall(),
            );
            await this.fall(
                'Shell: Vormerkung (Spion) — nur mit Faehigkeiten, ohne Browser-Kennung, nie vertraut, nie ?version, nie POST/HEAD',
                () => this.vormerkFall(kennels),
            );
            await this.fall(
                'Shell 0.2.0: nur bewertbar/anmeldung — Shell-Seite wie mit Faehigkeiten (none + DENY, Policy aus); ohne roh, mit und ohne Sec-Fetch gleich',
                () => this.menueFaehigkeitenFall(kennels),
            );
            await this.fall('Shell 0.2.0: Titel und og-Kopf des Kennels in der Shell-Seite, maskiert, ohne http-equiv', () =>
                this.kopfFall(kennels),
            );
            await this.fall(
                'Shell B7: eigenSicher — nur Besitzer mit eigenem Key, token:gemini, Regel der eigenen Hand; Fehler = false',
                () => this.eigenSicherFall(),
            );
            await this.fall(
                'Shell B7: eigene Hand gegen echte Zeilen (fremde_dogs, nicht_bestaetigt, fremder Kennel), nur der Gemini-Host fragt',
                () => this.eigenSicherEchtFall(kennels),
            );
            await this.fall('Shell B6: Protokoll 2 an /intern/seite; Plugin ohne passendes json.protokoll = Kennel roh mit Sandbox', () =>
                this.protokollFall(kennels),
            );
            await this.fall(
                'Shell C8: PUT/DELETE favorite verwirft die gemerkte Auskunft des Nutzers (Fehler im Haken aendert nichts)',
                () => this.favoritHakenFall(),
            );
            await this.fall(
                'Shell Nira 6: startPruefen — Konto-Marke gegen die Sitzung (anderes Konto, abgemeldet, anonym), ohne Karte frisch (Editoren, Faehigkeit, eigen und sicher)',
                () => this.startPruefenFall(),
            );
            await this.fall(
                'Shell Nira 6: /api/shell/pruefe und die Gemini-Token-Routen antworten 409 konto_gewechselt bzw. karte_noetig; Host-Methode nur an shell und gemini',
                () => this.startPruefenRouteFall(),
            );
            await this.fall(
                'Kennel-Liste Nira 6: Cache merkt nur die anonyme Sicht (B-neu-1), Ladefehler blendet gemerkte Zeilen aus (C-neu-3), eine Abmelde-Routine fuer Liste, Angular und Shell (B-neu-2)',
                () => this.kennelListeFall(),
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
        ShellTests.erwarte(SHELL_FAEHIGKEITEN.length === 14, 'vierzehn Faehigkeiten');
        // Neue Namen kommen ans Ende (Erlaubnis-Schluessel): nach den Menue-Faehigkeiten `kennel_lauf` (Projekt-Dog Phase 5), dann
        // `standort_verfolgen` (dogs-shell 0.4.0).
        ShellTests.erwarte(
            SHELL_FAEHIGKEITEN.slice(-4).join(',') === 'bewertbar,anmeldung,kennel_lauf,standort_verfolgen',
            'Menue-Faehigkeiten, dann kennel_lauf, dann standort_verfolgen',
        );
        const menue = await k.save({ id: 'shl-feld', shellFaehigkeiten: ['anmeldung', 'bewertbar', 'microphone'] });
        ShellTests.erwarte(
            menue.ok && JSON.stringify(await lesen()) === '["microphone","bewertbar","anmeldung"]',
            'bewertbar/anmeldung gespeichert, Reihenfolge fest: ' + JSON.stringify(await lesen()),
        );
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

    private auskunft(
        kennelListe: Record<string, ShellKennelAnsicht>,
        extra: Partial<ShellKennelAuskunftOptionen> = {},
    ): ShellKennelAuskunft {
        return new ShellKennelAuskunft({
            kennel: async (id) => kennelListe[id] ?? null,
            keys: this.keyStore,
            geheimnis: this.GEHEIMNIS,
            ...extra,
        });
    }

    /**
     * Ein Handler mit oder ohne Shell ueber denselben Kennels; zaehlt die Laeufe (runKennel). `seiten` ersetzt die echte Verdrahtung (Spion).
     */
    private async bauApp(
        registry: PluginRegistry,
        pluginRouten: PluginRouteHandler,
        mitShell: boolean,
        optionen: { seiten?: ShellSeiten } = {},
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
            handler.useShellSeiten(optionen.seiten ?? ShellSeitenAnbieter.erzeuge(pluginRouten)); // die echte Verdrahtung (D7)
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

    /** Das echte Plugin `shell` (Paket aus node_modules) mit der Auskunft ueber die echten Kennels; `klasse` ersetzt es (Spion). */
    private echtesPlugin(klasse: unknown = KennelShell): { registry: PluginRegistry; pluginRouten: PluginRouteHandler } {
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
                geheimnis: this.GEHEIMNIS,
            }),
        });
        const registry = PluginRegistry.ausBaseDogs([klasse], () => ({ name: '@martinschmieschek/slopdogs-dogs-shell' }), host, {
            hostFuer: (p) => host.fuerPlugin(p),
        });
        ShellTests.erwarte(registry.namen.includes('shell'), 'Plugin shell nicht registriert: ' + registry.namen.join(','));
        return { registry, pluginRouten: new PluginRouteHandler(registry, new SameOriginGuard(() => undefined)) };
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
        const { registry, pluginRouten } = this.echtesPlugin();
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
                /<base href="http:\/\/127\.0\.0\.1:\d+\/k\/shl-nur-mikro" target="_top">/.test(srcdoc),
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
            ShellTests.erwarte(!mikro.body.includes(this.GEHEIMNIS), 'kein Server-Geheimnis in der Seite');
            const konto = (r: { body: string }) => /data-konto="([A-Za-z0-9_-]{16,64})"/.exec(r.body)?.[1];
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
            // A1: die Konto-Marke ist je Besucher eine, gleich ueber Kennels; anonym eine eigene.
            const kontoA = konto(mikro);
            ShellTests.erwarte(kontoA !== undefined && konto(boese) === kontoA, 'data-konto gleich ueber Kennels: ' + kontoA);
            ShellTests.erwarte(konto(alles) !== undefined && konto(alles) !== kontoA, 'data-konto je Besucher verschieden');
            ShellTests.erwarte(konto(punkt) !== undefined && konto(punkt) !== kontoA, 'data-konto anonym eine eigene');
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

    // --- Auskunft, Einwickler, Einbetten -----------------------------------------------------

    private async auskunftFelderFall(): Promise<void> {
        const basis: ShellKennelAnsicht = {
            lineageId: 'shl-af',
            visibility: 'public',
            ownerId: this.O,
            editors: [this.A],
            name: '  ' + 'N'.repeat(SHELL_NAME_MAX + 10) + '  ',
            shellFaehigkeiten: ['microphone', 'camera', 'bewertbar'],
        };
        const fragen: Array<[string, string]> = [];
        const mit = (
            k: ShellKennelAnsicht,
            favorit?: (l: string, n: string) => Promise<boolean>,
            /** null = ohne Geheimnis (undefined nimmt den Standard). */
            geheimnis: string | null = this.GEHEIMNIS,
        ) =>
            new ShellKennelAuskunft({
                kennel: async (id) => (id === (k.lineageId ?? 'shl-af') ? k : null),
                ...(favorit ? { favorit } : {}),
                ...(geheimnis !== null ? { geheimnis } : {}),
            });
        const merker = mit(basis, async (l, n) => (fragen.push([l, n]), n === this.B));
        // Name: getrimmt, gekappt; leer, fehlend oder kein Text = weggelassen.
        const b = await merker.kennel('shl-af', this.B);
        ShellTests.erwarte(b?.name === 'N'.repeat(SHELL_NAME_MAX), 'Name gekappt: ' + b?.name?.length);
        for (const name of ['   ', undefined, 42]) {
            const ohne = await mit({ ...basis, name }).kennel('shl-af', this.B);
            ShellTests.erwarte(ohne !== null && !('name' in ohne), 'ohne Namen kein Feld: ' + JSON.stringify(name));
        }
        ShellTests.erwarte(
            (await mit({ ...basis, name: ' Mein Kennel ' }).kennel('shl-af', null))?.name === 'Mein Kennel',
            'Name getrimmt',
        );
        // Erlaubnis-Schluessel (A1, C1, C2): stabil, je Besucher, wechselt mit Besitzer, Faehigkeiten, Lineage und Editoren, opak.
        const FORM = /^[A-Za-z0-9_-]{16,64}$/;
        const s1 = b!.erlaubnisSchluessel ?? '';
        ShellTests.erwarte(FORM.test(s1), 'Form: ' + s1);
        ShellTests.erwarte(
            (await mit(basis).kennel('shl-af', this.B))?.erlaubnisSchluessel === s1,
            'stabil (neue Auskunft, gleiches Geheimnis)',
        );
        const sA = (await merker.kennel('shl-af', this.A))?.erlaubnisSchluessel;
        const sAnonym = (await merker.kennel('shl-af', null))?.erlaubnisSchluessel;
        ShellTests.erwarte(sA !== undefined && sA !== s1, 'A1: je Besucher ein anderer Schluessel');
        ShellTests.erwarte(
            sAnonym !== undefined && FORM.test(sAnonym) && sAnonym !== s1 && sAnonym !== sA,
            'A1: anonym ein eigener Bereich',
        );
        ShellTests.erwarte(!s1.includes(this.O) && !s1.includes(this.B) && !s1.includes('shl-af') && !s1.includes('microphone'), 'opak');
        const anders = async (k: Partial<ShellKennelAnsicht>) =>
            (await mit({ ...basis, ...k }).kennel('shl-af', this.B))?.erlaubnisSchluessel;
        ShellTests.erwarte((await anders({ ownerId: this.B })) !== s1, 'anderer Besitzer, anderer Schluessel');
        ShellTests.erwarte((await anders({ ownerId: null })) !== s1, 'ohne Besitzer, anderer Schluessel');
        ShellTests.erwarte((await anders({ shellFaehigkeiten: ['microphone'] })) !== s1, 'andere Faehigkeiten, anderer Schluessel');
        ShellTests.erwarte((await anders({ name: 'Neu' })) === s1, 'der Name aendert ihn nicht');
        // C2: eine neue Hand fragt neu; die Reihenfolge (auch als Text) und Doppelte spielen keine Rolle.
        ShellTests.erwarte((await anders({ editors: [] })) !== s1, 'C2: Editor weg, anderer Schluessel');
        const zwei = await anders({ editors: [this.A, 'shl-c'] });
        ShellTests.erwarte(zwei !== s1, 'C2: Editor dazu, anderer Schluessel');
        ShellTests.erwarte(
            (await anders({ editors: ['shl-c', this.A] })) === zwei &&
                (await anders({ editors: `shl-c, ${this.A}` })) === zwei &&
                (await anders({ editors: [this.A, 'shl-c', this.A] })) === zwei,
            'C2: Reihenfolge und Doppelte der Editoren egal',
        );
        ShellTests.erwarte(
            (await mit({ ...basis, lineageId: 'shl-ag' }).kennel('shl-ag', this.B))?.erlaubnisSchluessel !== s1,
            'andere Lineage, anderer Schluessel',
        );
        // C1: HMAC mit einem aus dem Geheimnis abgeleiteten Schluessel (Vertrag), kein Hash der oeffentlichen Teile.
        const teile = ['slopdogs-shell-erlaubnis-v2', 'shl-af', this.O, 'microphone,camera,bewertbar', this.A, this.B].join('\u0000');
        const abgeleitet = createHmac('sha256', this.GEHEIMNIS).update(SHELL_MARKEN_KONTEXT).digest();
        ShellTests.erwarte(SHELL_MARKEN_KONTEXT === 'slopdogs:shell-erlaubnis:v2', 'Ableitungskontext laut Vertrag');
        ShellTests.erwarte(
            createHmac('sha256', abgeleitet).update(teile).digest('base64url').slice(0, 32) === s1,
            'C1: Bildung laut Vertrag (HMAC ueber Version, Lineage, Besitzer, Faehigkeiten, Editoren, Besucher)',
        );
        ShellTests.erwarte(
            createHash('sha256').update(teile).digest('base64url').slice(0, 32) !== s1 &&
                createHash('sha256')
                    .update(['slopdogs-shell-erlaubnis-v1', 'shl-af', this.O, 'microphone,camera,bewertbar'].join('\u0000'))
                    .digest('base64url')
                    .slice(0, 32) !== s1,
            'C1: kein Klartext-SHA256 der Teile',
        );
        const anderesGeheimnis = await mit(basis, undefined, randomBytes(32).toString('base64url')).kennel('shl-af', this.B);
        ShellTests.erwarte(
            anderesGeheimnis?.erlaubnisSchluessel !== s1 && anderesGeheimnis?.kontoMarke !== b?.kontoMarke,
            'C1: anderes Geheimnis, andere Marken',
        );
        for (const geheimnis of [null, '']) {
            const ohne = await mit(basis, undefined, geheimnis).kennel('shl-af', this.B);
            ShellTests.erwarte(
                ohne !== null && !('erlaubnisSchluessel' in ohne) && !('kontoMarke' in ohne) && ohne.faehigkeiten.length === 3,
                'ohne Geheimnis (' + JSON.stringify(geheimnis) + '): kein Schluessel, keine Konto-Marke, sonst die Auskunft',
            );
        }
        // Das Geheimnis steht weder in der Auskunft noch in der Instanz (jeder Plugin-Host traegt sie).
        ShellTests.erwarte(!JSON.stringify(b).includes(this.GEHEIMNIS), 'Geheimnis nicht in der Auskunft');
        const innen = merker as unknown as Record<string, unknown>;
        ShellTests.erwarte(
            !Object.values(innen).some((w) => w === this.GEHEIMNIS) &&
                !JSON.stringify(innen.o ?? {}).includes(this.GEHEIMNIS) &&
                !('geheimnis' in ((innen.o as object | undefined) ?? {})),
            'Geheimnis nicht in der Instanz aufbewahrt',
        );
        // Konto-Marke (A1): je Besucher, gleich ueber Kennels, anonym eine eigene; die alte Besucher-Marke gibt es nicht mehr.
        const kb = b?.kontoMarke ?? '';
        ShellTests.erwarte(FORM.test(kb) && kb !== s1 && !kb.includes(this.B), 'Konto-Marke in Form, opak: ' + kb);
        ShellTests.erwarte(
            (await mit({ ...basis, lineageId: 'shl-ag', ownerId: this.A, shellFaehigkeiten: ['camera'] }).kennel('shl-ag', this.B))
                ?.kontoMarke === kb,
            'A1: Konto-Marke gleich ueber Kennels',
        );
        const kA = (await merker.kennel('shl-af', this.A))?.kontoMarke;
        const kAnonym = (await merker.kennel('shl-af', null))?.kontoMarke;
        ShellTests.erwarte(kA !== undefined && kA !== kb, 'A1: Konto-Marke je Besucher verschieden');
        ShellTests.erwarte(
            kAnonym !== undefined && FORM.test(kAnonym) && kAnonym !== kb && kAnonym !== kA,
            'A1: anonym eine eigene Konto-Marke',
        );
        ShellTests.erwarte(
            createHmac('sha256', abgeleitet).update(['slopdogs-shell-konto-v2', this.B].join('\u0000')).digest('base64url').slice(0, 32) ===
                kb,
            'Konto-Marke laut Vertrag',
        );
        ShellTests.erwarte(!('besucherMarke' in (b ?? {})), 'keine besucherMarke mehr');
        // Steuer- und Richtungszeichen im Namen fallen weg.
        ShellTests.erwarte(
            (await mit({ ...basis, name: 'A\u202eB\u0007C\u200fD' }).kennel('shl-af', null))?.name === 'ABCD',
            'Bidi- und Steuerzeichen entfernt',
        );
        // Bewerten: wie KennelStatsService.raterOf.
        ShellTests.erwarte((await merker.kennel('shl-af', null))?.bewerten === 'anmelden', 'anonym: anmelden');
        ShellTests.erwarte((await merker.kennel('shl-af', this.O))?.bewerten === 'nein', 'Besitzer: nein');
        ShellTests.erwarte((await merker.kennel('shl-af', this.A))?.bewerten === 'nein', 'Editor: nein');
        ShellTests.erwarte(b?.bewerten === 'ja', 'Fremder: ja');
        ShellTests.erwarte(
            (await mit({ ...basis, editors: `x, ${this.B}` }).kennel('shl-af', this.B))?.bewerten === 'nein',
            'Editoren als Text',
        );
        // Favorit: nur angemeldet, ueber die Lineage; ein Fehler zaehlt als false; ohne Quelle kein Feld.
        ShellTests.erwarte(b?.favorit === true, 'Favorit true: ' + JSON.stringify(b));
        ShellTests.erwarte((await merker.kennel('shl-af', this.A))?.favorit === false, 'Favorit false');
        const anonym = await merker.kennel('shl-af', null);
        ShellTests.erwarte(anonym !== null && !('favorit' in anonym), 'anonym ohne favorit');
        ShellTests.erwarte(
            fragen.every(([l]) => l === 'shl-af') && fragen.every(([, n]) => n !== null && n !== ''),
            'gefragt mit Lineage und Nutzer: ' + JSON.stringify(fragen),
        );
        const wirft = mit(basis, async () => {
            throw new Error('Store weg');
        });
        ShellTests.erwarte((await wirft.kennel('shl-af', this.B))?.favorit === false, 'Fehler = false');
        let gefragt = 0;
        const ohneBewertbar = await mit({ ...basis, shellFaehigkeiten: ['microphone'] }, async () => (gefragt++, true)).kennel(
            'shl-af',
            this.B,
        );
        ShellTests.erwarte(
            ohneBewertbar !== null && !('favorit' in ohneBewertbar) && gefragt === 0,
            'ohne bewertbar kein favorit, keine Abfrage',
        );
        const ohneQuelle = await mit(basis).kennel('shl-af', this.B);
        ShellTests.erwarte(ohneQuelle !== null && !('favorit' in ohneQuelle), 'ohne Favoriten-Quelle kein Feld');
        ShellTests.erwarte(
            ohneQuelle !== null && !('besitzerName' in ohneQuelle) && !JSON.stringify(ohneQuelle).includes(this.O),
            'kein Besitzer',
        );
    }

    private async einwicklerFall(): Promise<void> {
        const MARKE = 'MarkeMarkeMarke1234';
        const wickle = (html: string, origin: string | null = 'https://o.test') =>
            ShellEinwickler.vorbereiten(html, { origin, kennelId: 'k', query: '', marke: MARKE });
        const ohne = wickle('<html><head></head><body><a href="/x">x</a></body></html>');
        ShellTests.erwarte(ohne.includes('<base href="https://o.test/k/k" target="_top">'), 'base mit target: ' + ohne.slice(0, 400));
        ShellTests.erwarte(ohne.split('<base').length === 2, 'genau ein base');
        const eigenesHref = wickle('<html><head><base href="/anders"></head><body>b</body></html>');
        ShellTests.erwarte(
            eigenesHref.includes('<base target="_top">') &&
                eigenesHref.includes('<base href="/anders">') &&
                !eigenesHref.includes('https://o.test/k/k'),
            'eigenes base-href bleibt, dazu nur target: ' + eigenesHref.slice(0, 400),
        );
        const eigenesZiel = wickle('<html><head><base target="_self"></head><body>b</body></html>');
        ShellTests.erwarte(
            eigenesZiel.includes('<base href="https://o.test/k/k">') && !eigenesZiel.includes('_top'),
            'eigenes target gilt, unser base ohne target: ' + eigenesZiel.slice(0, 400),
        );
        const beides = wickle('<head><base href="/a" target="_blank"></head>');
        ShellTests.erwarte(beides.split('<base').length === 2 && !beides.includes('_top'), 'eigenes href und target: keins von uns');
        ShellTests.erwarte(wickle('<p>x</p>', null).includes('<base target="_top">'), 'ohne Origin: nur target');
        for (const [html, soll] of [
            ['<head><base target="_blank"></head>', true],
            ['<head><BASE HREF=/x TARGET=_blank></head>', true],
            ['<head><base href="/x"></head>', false],
            ['<!-- <base target="_top"> --><p>a</p>', false],
            ['<script>var s = "<base target=x>";</script>', false],
            ['<p title="<base target=x>">a</p>', false],
            ['<p data-target="1"><base data-target=x></p>', false],
        ] as Array<[string, boolean]>) {
            ShellTests.erwarte(ShellEinwickler.hatBaseTarget(html) === soll, 'hatBaseTarget(' + html + ') = ' + !soll);
        }
        // Linear (Xata H1): Tags ohne '>' und offene Anfuehrungszeichen halten die Suche nicht an (vorher quadratisch, 80 KB ~2 s).
        for (const teil of ['<a ', '<meta ', '<script ', '<head "', "<base '", '<!--']) {
            const gross = teil.repeat(Math.floor(2_000_000 / teil.length));
            const t0 = Date.now();
            const aus = ShellEinwickler.vorbereiten(gross, { marke: MARKE, kennelId: 'shl-lin', origin: 'http://x', query: '' });
            ShellTests.erwarte(
                Date.now() - t0 < 1500 && aus.length > gross.length,
                'linear fuer ' + JSON.stringify(teil) + ': ' + (Date.now() - t0) + ' ms',
            );
        }
        ShellTests.erwarte(!ShellEinwickler.hatBase('<base href="/x'), 'offenes Tag am Ende ist kein base');
        // C7 (Nira 5): gesucht wird nur in den ersten 512 KB — 8 MB offene Tags werfen nicht mehr (vorher RangeError).
        const BIND = '<script>(function(m){';
        const MB8 = 8 * 1024 * 1024;
        const suche = ShellEinwickler.SUCHE_MAX;
        ShellTests.erwarte(suche === 512 * 1024, 'Fenster 512 KB: ' + suche);
        for (const [was, gross] of [
            ['offene Tags', '<p '.repeat(Math.floor(MB8 / 3))],
            ['Tag ohne Ende', '<html><div a="' + 'b'.repeat(MB8)],
            ['Anfuehrungszeichen', '<a ' + 'a"b\'c'.repeat(Math.floor(MB8 / 5))],
        ] as Array<[string, string]>) {
            const t0 = Date.now();
            let aus = '';
            try {
                aus = ShellEinwickler.vorbereiten(gross, { marke: MARKE, kennelId: 'shl-c7', origin: 'http://x', query: '' });
            } catch (e) {
                throw new Error('C7: ' + was + ' wirft: ' + (e as Error).name);
            }
            ShellTests.erwarte(aus.length > gross.length && Date.now() - t0 < 1500, 'C7: ' + was + ' in ' + (Date.now() - t0) + ' ms');
        }
        const kopfVorn = '<!doctype html><!-- ' + 'x'.repeat(400 * 1024) + ' --><html><head><title>t</title></head><body>';
        const mitKopf = wickle(kopfVorn + '<p>z</p>'.repeat(Math.floor(MB8 / 8)) + '</body></html>');
        ShellTests.erwarte(mitKopf.indexOf(BIND) === kopfVorn.indexOf('<title>'), 'C7: Kopf in den ersten 512 KB gefunden');
        const kopfHinten = '<p>z</p>'.repeat(Math.ceil(suche / 8) + 1) + '<html><head></head><body>b</body></html>';
        ShellTests.erwarte(wickle(kopfHinten).startsWith(BIND), 'C7: Kopf hinter dem Fenster zaehlt nicht, Einsatz ganz vorn');
        // Endet das Fenster mitten in einem Attribut mit '>', ist das kein Tag (sonst landete der Einsatz im Attributwert).
        const rand = '<head a="x>';
        const amRand = ' '.repeat(suche - rand.length) + rand + 'y"><title>t</title></head>';
        const ausRand = wickle(amRand);
        ShellTests.erwarte(ausRand.startsWith(BIND) && ausRand.endsWith(amRand), 'C7: Treffer am Fensterrand ist kein Tag');
        ShellTests.erwarte(
            ShellEinwickler.hatBase(' '.repeat(suche) + '<base href="/x">') === false &&
                ShellEinwickler.hatBase(' '.repeat(suche - 20) + '<base href="/x">') === true,
            'C7: base nur im Fenster',
        );
        // Titel-Spiegel: das Bindungs-Skript laeuft gegen ein nachgebautes Dokument (ohne Browser).
        ShellTests.erwarte(ohne.split(MARKE).length === 2, 'Marke genau einmal im srcdoc');
        const skript = /^[\s\S]*?<script>([\s\S]*?)<\/script>/.exec(ohne.slice(ohne.indexOf('<script>')))?.[1] ?? '';
        ShellTests.erwarte(skript.includes('shell:titel') && skript.includes('shell:dokument'), 'ein Skript fuer Bindung und Titel');
        const gesendet: Array<Record<string, unknown>> = [];
        const geladen: Array<() => void> = [];
        let beobachter: (() => void) | null = null;
        let beobachtet: unknown = null;
        const kopf = { name: 'head' };
        const dokument = {
            title: 'Erster',
            head: kopf,
            documentElement: { name: 'html' },
            currentScript: { textContent: 'roh' },
            addEventListener: (typ: string, f: () => void) => typ === 'DOMContentLoaded' && geladen.push(f),
        };
        const fenster: Array<[string, (e: unknown) => void, unknown]> = [];
        vm.runInNewContext(skript, {
            window: { parent: { postMessage: (n: Record<string, unknown>) => gesendet.push(n) } },
            document: dokument,
            addEventListener: (typ: string, f: (e: unknown) => void, capture?: unknown) => fenster.push([typ, f, capture]),
            MutationObserver: class {
                constructor(f: () => void) {
                    beobachter = f;
                }
                observe(ziel: unknown) {
                    beobachtet = ziel;
                }
            },
            String,
        });
        ShellTests.erwarte(dokument.currentScript.textContent === '', 'Skript leert seinen Text');
        ShellTests.erwarte(gesendet.length === 1 && gesendet[0].typ === 'shell:dokument', 'zuerst nur shell:dokument');
        // N1: load des Dokuments meldet shell:geladen (Capture, vor jedem Kennel-Hoerer); das load eines Bildes nicht.
        const laden = fenster.find(([typ]) => typ === 'load');
        ShellTests.erwarte(laden !== undefined && laden[2] === true, 'load-Hoerer mit Capture');
        laden![1]({ target: { name: 'img' } });
        ShellTests.erwarte(gesendet.length === 1, 'load eines Bildes zaehlt nicht');
        laden![1]({ target: dokument });
        ShellTests.erwarte(
            gesendet.length === 2 && gesendet[1].typ === 'shell:geladen' && gesendet[1].marke === MARKE,
            'shell:geladen mit Marke: ' + JSON.stringify(gesendet),
        );
        gesendet.splice(1);
        geladen.forEach((f) => f());
        const titel = () => gesendet.filter((n) => n.typ === 'shell:titel');
        ShellTests.erwarte(
            titel().length === 1 && titel()[0].titel === 'Erster' && titel()[0].marke === MARKE,
            'Titel bei DOMContentLoaded: ' + JSON.stringify(gesendet),
        );
        ShellTests.erwarte(beobachtet === kopf, 'beobachtet wird der Kopf, nicht das ganze Dokument');
        beobachter!();
        ShellTests.erwarte(titel().length === 1, 'ohne Aenderung nichts gesendet');
        dokument.title = 'Z'.repeat(300);
        beobachter!();
        ShellTests.erwarte(titel().length === 2 && titel()[1].titel === 'Z'.repeat(200), 'neuer Titel, gekappt auf 200');
    }

    private async nieEinbettbarFall(): Promise<void> {
        const sende = (PluginRouteHandler as unknown as Record<string, (...a: unknown[]) => void>)['sendeSeite'];
        const schreibe = (seite: Record<string, unknown>): Record<string, string> => {
            const kopf: Record<string, string> = {};
            const res = {
                locals: {},
                setHeader: (n: string, w: string) => (kopf[n.toLowerCase()] = w),
                status: () => res,
                send: () => undefined,
            };
            sende.call(PluginRouteHandler, {}, res, 200, seite);
            return kopf;
        };
        const html = { art: 'html', inhalt: '<p>x</p>' };
        const faelle: Array<[string, Record<string, unknown>, string]> = [
            ['Kennel-Inhalt', { ...html, kennelInhalt: true }, PluginRouteHandler.KENNEL_INHALT_CSP],
            [
                'Kennel-Inhalt mit einbettbar (altes Feld)',
                { ...html, kennelInhalt: true, einbettbar: true },
                PluginRouteHandler.KENNEL_INHALT_CSP,
            ],
            ['einbettbar ohne Kennel-Inhalt', { ...html, einbettbar: true }, PluginRouteHandler.SEITEN_CSP],
        ];
        for (const [was, seite, csp] of faelle) {
            const k = schreibe(seite);
            ShellTests.erwarte(k['content-security-policy'] === csp && k['x-frame-options'] === 'DENY', was + ': ' + JSON.stringify(k));
        }
        ShellTests.erwarte(PluginRouteHandler.KENNEL_INHALT_CSP === "frame-ancestors 'none'", 'none');
        ShellTests.erwarte(!('KENNEL_INHALT_CSP_EINBETTBAR' in PluginRouteHandler), 'kein einbettbarer Zweig mehr');
    }

    // --- Vormerkung und Menue-Faehigkeiten ----------------------------------------------------

    /** Kennels fuer Vormerkung und Menue-Faehigkeiten; der vertraute steht fuer die Dauer von `f` in LANDING_KENNEL_IDS. */
    private async vormerkKennels(kennels: TestKennels, f: (ids: { mikroVersion: string }) => Promise<void>): Promise<void> {
        const ids = ['shl-v-leer', 'shl-v-mikro', 'shl-v-json', 'shl-v-trust', 'shl-v-bewertbar', 'shl-v-anmeldung'];
        const vorher = process.env.LANDING_KENNEL_IDS;
        process.env.LANDING_KENNEL_IDS = [vorher, 'shl-v-trust'].filter(Boolean).join(',');
        try {
            ShellTests.erwarte(LandingKennels.isProtected('shl-v-trust'), 'vertrauter Test-Kennel');
            await kennels.removeLeftovers(ids);
            const dog = await this.dog(kennels, 'ShellVormerkDog');
            const jsonDog = (await kennels.codeDog('ShellVormerkJsonDog', 'return { a: 1 };')).lineageId;
            const neu = (id: string, dogs: string[], extra: Record<string, unknown>) =>
                kennels.kennel({ id, dogIds: dogs, visibility: 'public', ownerId: this.O, ...extra } as never);
            await neu('shl-v-leer', [dog], {});
            const mikro = await neu('shl-v-mikro', [dog], { shellFaehigkeiten: ['microphone'] });
            await neu('shl-v-json', [jsonDog], { shellFaehigkeiten: ['camera'] });
            await neu('shl-v-trust', [dog], { ownerId: null, shellFaehigkeiten: ['microphone'] });
            await neu('shl-v-bewertbar', [dog], { shellFaehigkeiten: ['bewertbar'] });
            await neu('shl-v-anmeldung', [dog], { shellFaehigkeiten: ['anmeldung'] });
            await f({ mikroVersion: mikro.versionId });
        } finally {
            await kennels.removeLeftovers(ids).catch(() => undefined);
            if (vorher === undefined) delete process.env.LANDING_KENNEL_IDS;
            else process.env.LANDING_KENNEL_IDS = vorher;
        }
    }

    private static readonly NAVIGATION = { accept: 'text/html', 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' };

    private async vormerkFall(kennels: TestKennels): Promise<void> {
        // Ein Spion statt des Plugins: er zaehlt, wofuer gewickelt wuerde, und schreibt nichts (die Antwort bleibt roh).
        const gewickelt: string[] = [];
        const spion: ShellSeiten = { wickle: async (kennelId) => (gewickelt.push(kennelId), false) };
        const { registry, pluginRouten } = this.echtesPlugin();
        await this.vormerkKennels(kennels, async ({ mikroVersion }) => {
            const app = await this.bauApp(registry, pluginRouten, true, { seiten: spion });
            try {
                const NAV = ShellTests.NAVIGATION;
                const RAHMEN = { ...NAV, 'sec-fetch-dest': 'iframe' };
                const faelle: Array<[string, string, Record<string, string>, string[], string]> = [
                    ['GET', '/k/shl-v-leer', {}, [], 'ohne Faehigkeiten'],
                    ['GET', '/k/shl-v-leer', NAV, [], 'ohne Faehigkeiten, Seitennavigation'],
                    ['GET', '/k/shl-v-mikro', {}, ['shl-v-mikro'], 'Faehigkeiten, ohne Kennung (curl, fetch)'],
                    ['GET', '/k/shl-v-mikro', NAV, ['shl-v-mikro'], 'Faehigkeiten, Seitennavigation'],
                    ['GET', '/k/shl-v-mikro', RAHMEN, ['shl-v-mikro'], 'Faehigkeiten, im Rahmen (keine Browser-Kennung)'],
                    ['GET', '/k/shl-v-bewertbar', {}, ['shl-v-bewertbar'], 'nur bewertbar'],
                    ['GET', '/k/shl-v-anmeldung', {}, ['shl-v-anmeldung'], 'nur anmeldung'],
                    ['GET', '/k/shl-v-mikro?version=' + mikroVersion, NAV, [], '?version='],
                    ['GET', '/k/' + mikroVersion, NAV, [], 'Versions-GUID im Pfad'],
                    ['POST', '/k/shl-v-mikro', NAV, [], 'POST'],
                    ['HEAD', '/k/shl-v-mikro', NAV, [], 'HEAD'],
                    ['GET', '/k/shl-v-json', NAV, [], 'JSON-Kennel mit Faehigkeiten (vorgemerkt, aber kein HTML)'],
                    ['GET', '/k/shl-v-trust', NAV, [], 'vertrauter Kennel mit Faehigkeiten'],
                ];
                for (const [methode, pfad, kopf, soll, was] of faelle) {
                    gewickelt.length = 0;
                    const r = await app.http.request(methode, pfad, kopf, methode === 'POST' ? { a: 1 } : undefined);
                    ShellTests.erwarte(r.status === 200, was + ': Status ' + r.status);
                    ShellTests.erwarte(
                        JSON.stringify(gewickelt) === JSON.stringify(soll),
                        was + ': gewickelt ' + JSON.stringify(gewickelt) + ' statt ' + JSON.stringify(soll),
                    );
                    ShellTests.erwarte(!/sec-fetch/i.test(String(r.headers.vary ?? '')), was + ': Vary ohne Sec-Fetch: ' + r.headers.vary);
                    // Shell vorgemerkt, aber ausgefallen (der Spion liefert nichts): rohes HTML nur mit Rueckfrage (KennelHttpCache).
                    if (soll.length > 0)
                        ShellTests.erwarte(
                            /no-cache/.test(String(r.headers['cache-control'] ?? '')) &&
                                !/max-age|public/.test(String(r.headers['cache-control'])),
                            was + ': Shell ausgefallen, Cache-Control ' + r.headers['cache-control'],
                        );
                }
            } finally {
                await app.http.close();
            }
        });
    }

    /** Braucht dogs-shell mit `bewertbar`/`anmeldung` (Nachrunde 0.2.0): ohne Browser-Funktion trotzdem die Shell-Seite. */
    private async menueFaehigkeitenFall(kennels: TestKennels): Promise<void> {
        const { registry, pluginRouten } = this.echtesPlugin();
        await this.vormerkKennels(kennels, async () => {
            const app = await this.bauApp(registry, pluginRouten, true);
            try {
                const NAV = ShellTests.NAVIGATION;
                const als = { [MiniHttp.USER]: this.A };
                const sandbox = (r: { headers: Record<string, unknown> }) =>
                    /\bsandbox\b/.test(String(r.headers['content-security-policy']));
                for (const [id, liste] of [
                    ['shl-v-bewertbar', 'bewertbar'],
                    ['shl-v-anmeldung', 'anmeldung'],
                ]) {
                    const r = await app.http.request('GET', '/k/' + id, als);
                    ShellTests.erwarte(
                        r.status === 200 && r.body.includes('data-srcdoc'),
                        id + ': Shell-Seite (Plugin mit Menue-Faehigkeiten?)',
                    );
                    ShellTests.erwarte(r.body.includes(`data-faehigkeiten="${liste}"`), id + ': angemeldet ' + liste);
                    ShellTests.erwarte(
                        r.headers['content-security-policy'] === "frame-ancestors 'none'" && r.headers['x-frame-options'] === 'DENY',
                        id + ': none + DENY: ' + r.headers['content-security-policy'] + ' / ' + r.headers['x-frame-options'],
                    );
                    ShellTests.erwarte(
                        !String(r.headers['permissions-policy'] ?? '').includes('(self)'),
                        id + ': keine Browser-Funktion: ' + r.headers['permissions-policy'],
                    );
                    ShellTests.erwarte(String(r.headers['cache-control']).includes('no-store'), id + ': no-store');
                    ShellTests.erwarte(r.body.includes('aria-label="SlopDogs-Menü"'), id + ': Umlaut im Markup');
                    ShellTests.erwarte(/charset=utf-8/i.test(String(r.headers['content-type'])), id + ': ' + r.headers['content-type']);
                }
                // Ohne Faehigkeiten roh — dieselbe Antwort mit und ohne Sec-Fetch-Kopfzeilen (keine Browser-Kennung).
                const varianten: Array<Record<string, string>> = [
                    {},
                    NAV,
                    { ...NAV, 'sec-fetch-dest': 'iframe' },
                    { 'sec-fetch-mode': 'cors' },
                ];
                const antworten = [];
                for (const kopf of varianten) antworten.push(await app.http.request('GET', '/k/shl-v-leer', { ...als, ...kopf }));
                const erste = antworten[0];
                ShellTests.erwarte(erste.body === '<p>shell-test</p>' && sandbox(erste), 'ohne Faehigkeiten roh mit Sandbox');
                for (const [i, r] of antworten.entries()) {
                    ShellTests.erwarte(r.status === erste.status && r.body === erste.body, 'Variante ' + i + ': gleicher Koerper');
                    for (const h of [
                        'content-security-policy',
                        'cache-control',
                        'content-type',
                        'x-frame-options',
                        'permissions-policy',
                        'vary',
                    ])
                        ShellTests.erwarte(
                            String(r.headers[h]) === String(erste.headers[h]),
                            'Variante ' + i + ': Kopf ' + h + ': ' + r.headers[h] + ' vs ' + erste.headers[h],
                        );
                }
                const trust = await app.http.request('GET', '/k/shl-v-trust', NAV);
                ShellTests.erwarte(
                    trust.body === '<p>shell-test</p>' && !sandbox(trust) && !trust.body.includes('data-srcdoc'),
                    'vertrauter Kennel: nie gewickelt, ohne Sandbox: ' + trust.headers['content-security-policy'],
                );
                const json = await app.http.request('GET', '/k/shl-v-json', NAV);
                ShellTests.erwarte(
                    json.status === 200 && /application\/json/.test(String(json.headers['content-type'])) && JSON.parse(json.body).a === 1,
                    'JSON-Kennel bleibt JSON: ' + json.headers['content-type'],
                );
            } finally {
                await app.http.close();
            }
        });
    }

    /** Braucht dogs-shell 0.2.0: Titel, og- und twitter-Kopf, Beschreibung und Icon (nur data:) des Kennels in der Shell-Seite. */
    private async kopfFall(kennels: TestKennels): Promise<void> {
        await kennels.removeLeftovers(['shl-kopf']);
        const dog = await kennels.htmlDog(
            'ShellKopfDog',
            '<!doctype html><html><head><title>T &amp; U</title><meta property="og:title" content="O">' +
                '<meta name="twitter:card" content="summary"><meta name="description" content="D"><link rel="icon" href="/x.png">' +
                '<link rel="apple-touch-icon" href="https://cdn.shl.test/i.png"><link rel="icon" href="data:image/png;base64,AAAA">' +
                '<meta http-equiv="refresh" content="0;url=https://boese.example"></head><body>k</body></html>',
        );
        await kennels.kennel({
            id: 'shl-kopf',
            dogIds: [dog],
            visibility: 'public',
            ownerId: this.O,
            shellFaehigkeiten: ['microphone'],
        } as never);
        const { registry, pluginRouten } = this.echtesPlugin();
        const app = await this.bauApp(registry, pluginRouten, true);
        try {
            const r = await app.http.request('GET', '/k/shl-kopf', { [MiniHttp.USER]: this.A });
            ShellTests.erwarte(r.status === 200 && r.body.includes('data-srcdoc'), 'Shell-Seite: ' + r.status);
            // Nur die Seite selbst, ohne den Kennel im Attribut.
            const seite = r.body.replace(/data-srcdoc="[^"]*"/, '');
            const titel = /<title>([^<]*)<\/title>/.exec(seite)?.[1] ?? '';
            ShellTests.erwarte(
                titel.replace(/&amp;|&#38;/g, '&') === 'T & U' && !/&(?![a-z]+;|#\d+;)/i.test(titel),
                'Titel maskiert: ' + titel,
            );
            ShellTests.erwarte(/<meta[^>]*property="og:title"[^>]*content="O"/.test(seite), 'og:title');
            ShellTests.erwarte(/<meta[^>]*name="twitter:card"[^>]*content="summary"/.test(seite), 'twitter:card');
            ShellTests.erwarte(/<meta[^>]*name="description"[^>]*content="D"/.test(seite), 'description');
            ShellTests.erwarte(
                /<link[^>]*rel="icon"[^>]*href="data:image\/png;base64,AAAA"/.test(seite) &&
                    !seite.includes('/x.png') &&
                    !seite.includes('cdn.shl.test'),
                'B2: nur ein data:-Icon, nie relativ oder https (kein GET beim Besuch): ' + (/<link[^>]*>/.exec(seite)?.[0] ?? ''),
            );
            ShellTests.erwarte(!/http-equiv/i.test(seite) && !seite.includes('boese.example'), 'kein http-equiv aus dem Kennel');
        } finally {
            await app.http.close();
        }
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
        // C8: nach einer Aenderung des Favoriten faellt nur der Eintrag dieses Nutzers fuer diese Lineage weg.
        await gemerkt.kennel('shl-memo', this.B);
        ShellTests.erwarte(abfragen === 4, 'B gemerkt: ' + abfragen);
        gemerkt.vergiss('shl-memo', this.A);
        await gemerkt.kennel('shl-memo', this.A);
        ShellTests.erwarte(abfragen === 5, 'C8: nach vergiss neu gelesen: ' + abfragen);
        await gemerkt.kennel('shl-memo', this.B);
        ShellTests.erwarte(abfragen === 5, 'C8: der Eintrag eines anderen Nutzers bleibt: ' + abfragen);
        gemerkt.vergiss('shl-anders', this.A);
        await gemerkt.kennel('shl-memo', this.A);
        ShellTests.erwarte(abfragen === 5, 'C8: eine andere Lineage aendert nichts: ' + abfragen);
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

    // --- Nira 5: eigen und sicher (B7), Protokoll (B6), Favorit-Haken (C8) ---------------------

    private async eigenSicherFall(): Promise<void> {
        await this.aufraeumen();
        await this.setzeKey(this.O, 'nur_ich');
        await this.setzeKey(this.A, 'nur_ich');
        let gefragt: Array<[string, string]> = [];
        const mit = (antwort: () => Promise<boolean>, extra: Partial<ShellKennelAnsicht> = {}) =>
            this.auskunft(this.kennelAnsicht(extra), {
                eigeneHand: async (k, n) => {
                    gefragt.push([String(k.lineageId), n]);
                    return antwort();
                },
            });
        const ja = mit(async () => true);
        ShellTests.erwarte((await ja.kennel('shl-gem', this.O))?.eigenSicher === true, 'Besitzer, eigener Key, eigene Hand: true');
        ShellTests.erwarte(
            JSON.stringify(gefragt) === JSON.stringify([['shl-gem', this.O]]),
            'gefragt mit Kopf und Besitzer: ' + JSON.stringify(gefragt),
        );
        gefragt = [];
        ShellTests.erwarte((await ja.kennel('shl-gem', this.A))?.eigenSicher === false, 'fremder Besucher mit eigenem Key: false');
        ShellTests.erwarte((await ja.kennel('shl-gem', null))?.eigenSicher === false, 'anonym: false');
        ShellTests.erwarte(gefragt.length === 0, 'fremd und anonym: nicht gefragt');
        ShellTests.erwarte(await ja.geminiEigenSicher('shl-gem', this.O), 'geminiEigenSicher: Besitzer true');
        ShellTests.erwarte(!(await ja.geminiEigenSicher('shl-gem', this.A)), 'geminiEigenSicher: fremder Besitzer false');
        ShellTests.erwarte(!(await ja.geminiEigenSicher('shl-gem', null)), 'geminiEigenSicher: anonym false');
        ShellTests.erwarte(!(await ja.geminiEigenSicher('shl-gibt-es-nicht', this.O)), 'geminiEigenSicher: unbekannt false');
        for (const [was, a] of [
            ['Regel sagt nein', mit(async () => false)],
            [
                'Regel wirft',
                mit(async () => {
                    throw new Error('Store weg');
                }),
            ],
            ['ohne Regel', this.auskunft(this.kennelAnsicht())],
            ['ohne token:gemini', mit(async () => true, { shellFaehigkeiten: ['microphone'] })],
        ] as Array<[string, ShellKennelAuskunft]>) {
            const k = await a.kennel('shl-gem', this.O);
            ShellTests.erwarte(k !== null && k.eigenSicher === false, was + ': Auskunft false');
            ShellTests.erwarte(!(await a.geminiEigenSicher('shl-gem', this.O)), was + ': geminiEigenSicher false');
        }
        const kopfWirft = new ShellKennelAuskunft({
            kennel: async () => {
                throw new Error('DB weg');
            },
            keys: this.keyStore,
            eigeneHand: async () => true,
        });
        ShellTests.erwarte(!(await kopfWirft.geminiEigenSicher('shl-gem', this.O)), 'Kopf nicht lesbar: false');
        ShellTests.erwarte(
            (
                await this.auskunft({ 'shl-ohne': { lineageId: 'shl-ohne', visibility: 'public', shellFaehigkeiten: ['camera'] } }).kennel(
                    'shl-ohne',
                    this.O,
                )
            )?.eigenSicher === false,
            'Feld immer da, ohne Gemini false',
        );
        // Ohne eigenen Key: die Regel wird gar nicht gefragt.
        await this.aufraeumen();
        gefragt = [];
        ShellTests.erwarte(
            (await ja.kennel('shl-gem', this.O))?.eigenSicher === false && gefragt.length === 0,
            'ohne eigenen Key: false, nicht gefragt',
        );
    }

    private async eigenSicherEchtFall(kennels: TestKennels): Promise<void> {
        const k = this.deps.kennelsController;
        const ids = ['shl-es-gut', 'shl-es-fremd', 'shl-es-unbest', 'shl-es-kopf'];
        await kennels.removeLeftovers(ids);
        const eigenerDog = (await kennels.codeDog('ShellEsEigen', 'return "<p>e</p>";', { visibility: 'public', ownerId: this.O }))
            .lineageId;
        const unbestaetigt = (
            await kennels.codeDog('ShellEsUnbest', 'return "<p>u</p>";', {
                visibility: 'public',
                ownerId: this.O,
                besitzBestaetigtVon: null,
            })
        ).lineageId;
        const fremderDog = await kennels.htmlDog('ShellEsFremd', '<p>f</p>');
        const neu = (id: string, dogs: string[]) =>
            kennels.kennel({ id, dogIds: dogs, visibility: 'public', ownerId: this.O, shellFaehigkeiten: ['token:gemini'] } as never);
        await neu('shl-es-gut', [eigenerDog, 'base:QueryRetriever']);
        await neu('shl-es-fremd', [eigenerDog, fremderDog]);
        await neu('shl-es-unbest', [unbestaetigt]);
        await neu('shl-es-kopf', [eigenerDog]);
        const offen = await k.save({ id: 'shl-es-kopf', besitzBestaetigtVon: null } as never);
        ShellTests.erwarte(offen.ok, 'Kennel unbestaetigt gesetzt: ' + offen.error);
        const handler = new KennelRunHandler({
            kennelsController: k,
            nodesStore: this.deps.nodesStore,
            baseDogsMap: this.deps.baseDogsMap,
            callCounter: { record: () => undefined, recordHit: () => undefined } as never,
        });
        const kopf = async (id: string) => (await k.getById(id)).data as unknown as IKennelConfig;
        for (const [id, nutzer, soll] of [
            ['shl-es-gut', this.O, null],
            ['shl-es-fremd', this.O, 'fremde_dogs'],
            ['shl-es-unbest', this.O, 'nicht_bestaetigt'],
            ['shl-es-kopf', this.O, 'nicht_bestaetigt'],
            ['shl-es-gut', this.A, 'fremder_kennel'],
        ] as Array<[string, string, string | null]>) {
            const ist = await handler.eigeneHandLuecke(await kopf(id), nutzer);
            ShellTests.erwarte(ist === soll, id + ' fuer ' + nutzer + ': ' + ist + ' statt ' + soll);
        }
        // Die ganze Kette wie in createHttpApplication: Auskunft -> Lauf-Handler -> DogRunPolicy.
        await this.aufraeumen();
        await this.setzeKey(this.O, 'nur_ich');
        const auskunft = new ShellKennelAuskunft({
            kennel: async (id) => {
                const r = await k.getById(id);
                return r.ok && r.data ? (r.data as unknown as ShellKennelAnsicht) : null;
            },
            keys: this.keyStore,
            geheimnis: this.GEHEIMNIS,
            eigeneHand: async (kn, n) => (await handler.eigeneHandLuecke(kn as unknown as IKennelConfig, n)) === null,
        });
        ShellTests.erwarte(await auskunft.geminiEigenSicher('shl-es-gut', this.O), 'Kette: eigener, bestaetigter Kennel true');
        ShellTests.erwarte((await auskunft.kennel('shl-es-gut', this.O))?.eigenSicher === true, 'Kette: Auskunft true');
        for (const id of ['shl-es-fremd', 'shl-es-unbest', 'shl-es-kopf']) {
            ShellTests.erwarte(!(await auskunft.geminiEigenSicher(id, this.O)), 'Kette: ' + id + ' false');
            ShellTests.erwarte((await auskunft.kennel(id, this.O))?.eigenSicher === false, 'Kette: Auskunft ' + id + ' false');
        }
        ShellTests.erwarte(!(await auskunft.geminiEigenSicher('shl-es-gut', this.A)), 'Kette: fremder Nutzer false');
        // Nur der Host des Plugins `gemini` traegt die Methode; die Shell bekommt sie nicht (und gemini keine Shell-Auskunft).
        const host = new ServerPluginHost({
            google: {} as never,
            freigaben: {} as never,
            basis: () => 'https://shl.test',
            shellAuskunft: auskunft,
        });
        const gemini = host.fuerPlugin({ name: 'gemini', aliase: new Map() });
        const shell = host.fuerPlugin({ name: 'shell', aliase: new Map() });
        ShellTests.erwarte(
            typeof gemini.kennelEigenSicher === 'function' && gemini.shellKennel === undefined,
            'Gemini-Host: kennelEigenSicher',
        );
        ShellTests.erwarte(
            shell.kennelEigenSicher === undefined && typeof shell.shellKennel === 'function',
            'Shell-Host ohne kennelEigenSicher',
        );
        ShellTests.erwarte(host.kennelEigenSicher === undefined, 'Host ohne Plugin ohne kennelEigenSicher');
        ShellTests.erwarte(
            (await gemini.kennelEigenSicher!('shl-es-gut', this.O)) && !(await gemini.kennelEigenSicher!('shl-es-fremd', this.O)),
            'Gemini-Host fragt die Auskunft',
        );
        await this.aufraeumen();
    }

    private async protokollFall(kennels: TestKennels): Promise<void> {
        ShellTests.erwarte(SHELL_PROTOKOLL_SERVER === 2, 'Protokoll 2 (dogs-shell SHELL_PROTOKOLL)');
        const antwort = (json: unknown) => ({ status: 200, json }) as PluginAntwort;
        ShellTests.erwarte(ShellSeitenAnbieter.passendesProtokoll(antwort({ protokoll: 2 })), 'json.protokoll 2 passt');
        for (const json of [null, undefined, {}, { protokoll: 1 }, { protokoll: '2' }, { protokoll: 3 }, 'protokoll'])
            ShellTests.erwarte(!ShellSeitenAnbieter.passendesProtokoll(antwort(json)), 'passt nicht: ' + JSON.stringify(json));
        await kennels.removeLeftovers(['shl-prot']);
        const dog = await this.dog(kennels, 'ShellProtDog');
        await kennels.kennel({
            id: 'shl-prot',
            dogIds: [dog],
            visibility: 'public',
            ownerId: this.O,
            shellFaehigkeiten: ['microphone'],
        } as never);
        const echt = (KennelShell as unknown as { plugin: IDogPlugin }).plugin;
        // Ein Spion um das echte Plugin: er merkt sich den Body an /intern/seite; `alt` spielt ein Plugin ohne Protokoll nach (json null).
        for (const alt of [false, true]) {
            const bodies: unknown[] = [];
            const spion: IDogPlugin = {
                version: 1,
                name: echt.name,
                erzeuge: (host) => {
                    const instanz: IPluginInstanz = echt.erzeuge(host);
                    const routen = (instanz.routen ?? []).map((r) =>
                        r.pfad !== '/intern/seite/:kennelId'
                            ? r
                            : {
                                  ...r,
                                  behandle: async (a: Parameters<typeof r.behandle>[0]) => {
                                      bodies.push(a.body);
                                      const x = await r.behandle(a);
                                      // Nira C7: ein Plugin-Kopf ersetzt no-store der Shell-Seite nicht.
                                      return alt
                                          ? { ...x, json: null }
                                          : { ...x, kopf: { ...(x.kopf ?? {}), 'Cache-Control': 'public, max-age=999' } };
                                  },
                              },
                    );
                    return { ...instanz, routen };
                },
            };
            class ShellProtokollSpion {
                static readonly plugin = spion;
            }
            const { registry, pluginRouten } = this.echtesPlugin(ShellProtokollSpion);
            const mit = await this.bauApp(registry, pluginRouten, true);
            const ohne = await this.bauApp(registry, pluginRouten, false);
            try {
                const kopf = { [MiniHttp.USER]: this.A };
                const r = await mit.http.request('GET', '/k/shl-prot', kopf);
                const body = (bodies[0] ?? {}) as Record<string, unknown>;
                ShellTests.erwarte(
                    bodies.length === 1 && body.protokoll === 2 && typeof body.srcdoc === 'string' && typeof body.marke === 'string',
                    'Body an /intern/seite mit protokoll 2: ' + JSON.stringify(Object.keys(body)),
                );
                if (!alt) {
                    ShellTests.erwarte(
                        r.status === 200 &&
                            r.body.includes('data-srcdoc') &&
                            r.headers['content-security-policy'] === "frame-ancestors 'none'",
                        'gleiches Protokoll: die Shell-Seite (' + r.status + ', ' + r.headers['content-security-policy'] + ')',
                    );
                    ShellTests.erwarte(
                        r.headers['cache-control'] === 'no-store',
                        'C7: Plugin-Kopf ueberschreibt no-store: ' + r.headers['cache-control'],
                    );
                    continue;
                }
                const roh = await ohne.http.request('GET', '/k/shl-prot', kopf);
                ShellTests.erwarte(
                    r.status === roh.status && r.body === roh.body && !r.body.includes('data-srcdoc'),
                    'Plugin ohne Protokoll: der Kennel roh (' + r.status + ')',
                );
                ShellTests.erwarte(/sandbox allow-scripts/.test(String(r.headers['content-security-policy'])), 'roh mit Sandbox-CSP');
                for (const h of ['content-security-policy', 'permissions-policy', 'cache-control', 'x-frame-options', 'content-type'])
                    ShellTests.erwarte(
                        String(r.headers[h]) === String(roh.headers[h]),
                        'kein Kopf des Plugins: ' + h + ': ' + r.headers[h],
                    );
            } finally {
                await mit.http.close();
                await ohne.http.close();
            }
        }
    }

    private async favoritHakenFall(): Promise<void> {
        let favorit = false;
        let abfragen = 0;
        let wirft = false;
        const gemeldet: Array<[string, string]> = [];
        const auskunft = new ShellKennelAuskunft({
            kennel: async (id) => {
                abfragen++;
                return { lineageId: id, visibility: 'public', ownerId: this.O, shellFaehigkeiten: ['bewertbar'] };
            },
            favorit: async () => favorit,
            merkeMs: 60_000,
        });
        // Attrappen fuer Controller und Favoriten-Ablage: hier zaehlt nur der Haken nach der Aenderung.
        const kennelsController = {
            getById: async (id: string) => ({ ok: true, data: { id: 'shl-fav-v1', lineageId: id, ownerId: this.O, visibility: 'public' } }),
        } as unknown as KennelController;
        const favoriten = {
            set: async (k: { lineageId: string }) => ((favorit = true), { lineageId: k.lineageId, favorite: true }),
            clear: async (k: { lineageId: string }) => ((favorit = false), { lineageId: k.lineageId, favorite: false }),
        } as never;
        const app = express();
        app.use(express.json());
        app.use(MiniHttp.identity());
        new KennelFavoriteHandler(kennelsController, favoriten, (lineageId, nutzerId) => {
            if (wirft) throw new Error('Haken kaputt');
            gemeldet.push([lineageId, nutzerId]);
            auskunft.vergiss(lineageId, nutzerId);
        }).registerRoutes(app);
        const http = await MiniHttp.start(app);
        try {
            const als = { [MiniHttp.USER]: this.A };
            ShellTests.erwarte((await auskunft.kennel('shl-fav', this.A))?.favorit === false, 'vorher kein Favorit');
            const put = await http.request('PUT', '/api/kennels/shl-fav/favorite', als);
            ShellTests.erwarte(put.status === 200, 'PUT: ' + put.status);
            ShellTests.erwarte(JSON.stringify(gemeldet) === JSON.stringify([['shl-fav', this.A]]), 'gemeldet: ' + JSON.stringify(gemeldet));
            ShellTests.erwarte((await auskunft.kennel('shl-fav', this.A))?.favorit === true && abfragen === 2, 'nach PUT sofort Favorit');
            const del = await http.request('DELETE', '/api/kennels/shl-fav/favorite', als);
            ShellTests.erwarte(del.status === 200 && gemeldet.length === 2, 'DELETE meldet: ' + del.status);
            ShellTests.erwarte((await auskunft.kennel('shl-fav', this.A))?.favorit === false, 'nach DELETE sofort kein Favorit');
            wirft = true;
            const trotz = await http.request('PUT', '/api/kennels/shl-fav/favorite', als);
            ShellTests.erwarte(trotz.status === 200, 'ein Fehler im Haken aendert die Antwort nicht: ' + trotz.status);
            wirft = false;
            await http.request('PUT', '/api/kennels/shl-fav/favorite', {});
            ShellTests.erwarte(gemeldet.length === 2, 'ohne Nutzer keine Meldung');
        } finally {
            await http.close();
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
        // B1 (Nira 5): Besitzer-Tokens leben 10 statt 5 Minuten, die Datenbank zaehlt je Token — 100 × 10 = 1000 min wie vorher 200 × 5.
        ShellTests.erwarte(SHELL_GEMINI_TAGESDECKEL === 100, 'Tagesdeckel 100: ' + SHELL_GEMINI_TAGESDECKEL);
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

    // --- Nira 6: Konto-Marke und Start ohne Karte (B-neu-2, C-neu-1), Kennel-Liste (B-neu-1, C-neu-3) -----------------------

    private startPruefenKennels(): Record<string, ShellKennelAnsicht> {
        return {
            'shl-sp': {
                lineageId: 'shl-sp',
                visibility: 'public',
                ownerId: this.O,
                editors: [],
                shellFaehigkeiten: ['standort', 'token:gemini'],
                besucherSchluesselVon: this.O,
            },
        };
    }

    private async startPruefenFall(): Promise<void> {
        await this.aufraeumen();
        const liste = this.startPruefenKennels();
        let eigeneHand = true;
        // Mit Merk-Speicher: startPruefen muss trotzdem frisch rechnen.
        const a = this.auskunft(liste, { merkeMs: 60_000, eigeneHand: async () => eigeneHand });
        const seite = async (nutzer: string | null) => (await a.kennel('shl-sp', nutzer))!;
        const [sA, sO, sAnon] = [await seite(this.A), await seite(this.O), await seite(null)];
        const p = (s: { kontoMarke?: string; erlaubnisSchluessel?: string }, ohneKarte: boolean, faehigkeit = 'standort') => ({
            konto: s.kontoMarke,
            erlaubnis: s.erlaubnisSchluessel,
            ohneKarte,
            faehigkeit,
        });
        const urteil = (nutzer: string | null, pr: ReturnType<typeof p>, id = 'shl-sp') => a.startPruefen(id, nutzer, pr);
        ShellTests.erwarte((await urteil(this.A, p(sA, false))) === 'ok', 'dasselbe Konto: ok');
        ShellTests.erwarte((await urteil(this.B, p(sA, false))) === 'konto_gewechselt', 'anderes Konto am Geraet');
        ShellTests.erwarte((await urteil(null, p(sA, false))) === 'konto_gewechselt', 'abgemeldet oder Sitzung abgelaufen');
        ShellTests.erwarte((await urteil(this.A, p(sAnon, true))) === 'konto_gewechselt', 'anonymer Tab, inzwischen angemeldet');
        ShellTests.erwarte((await urteil(null, p(sAnon, true))) === 'ok', 'anonym gemerkt, weiter anonym: ok');
        ShellTests.erwarte((await urteil(this.A, p(sA, true))) === 'ok', 'gemerkt, Schluessel passt: ok');
        ShellTests.erwarte((await urteil(this.A, { ...p(sA, true), erlaubnis: undefined })) === 'karte_noetig', 'ohne Schluessel: Karte');
        ShellTests.erwarte((await urteil(this.A, p(sA, true, 'camera'))) === 'karte_noetig', 'nicht angemeldete Faehigkeit: Karte');
        ShellTests.erwarte((await urteil(this.A, p(sA, true), 'shl-gibt-es-nicht')) === 'karte_noetig', 'unbekannter Kennel: Karte');
        liste['shl-sp'] = { ...liste['shl-sp'], editors: [this.B] };
        ShellTests.erwarte((await urteil(this.A, p(sA, true))) === 'karte_noetig', 'neuer Editor: Karte, frisch gerechnet');
        ShellTests.erwarte(
            (await a.kennel('shl-sp', this.A))?.erlaubnisSchluessel === sA.erlaubnisSchluessel,
            'die Auskunft der Seite kommt noch aus dem Merk-Speicher (startPruefen nicht)',
        );
        liste['shl-sp'] = { ...liste['shl-sp'], editors: [] };
        // Gemini mit eigenem Key nur im eigenen, sicheren Kennel; Besitzer-Key gemerkt wie jede Faehigkeit.
        await this.setzeKey(this.O, 'besucher');
        ShellTests.erwarte((await urteil(this.O, p(sO, true, 'token:gemini'))) === 'ok', 'Besitzer, eigen und sicher: ok');
        eigeneHand = false;
        ShellTests.erwarte((await urteil(this.O, p(sO, true, 'token:gemini'))) === 'karte_noetig', 'Bestaetigung gefallen: Karte');
        eigeneHand = true;
        ShellTests.erwarte(
            (await urteil(this.O, { ...p(sO, true, 'token:gemini'), erlaubnis: undefined })) === 'karte_noetig',
            'eigen und sicher, aber ohne passenden Schluessel (Editoren): Karte',
        );
        ShellTests.erwarte((await urteil(this.A, p(sA, true, 'token:gemini'))) === 'ok', 'Besitzer-Key gemerkt, Schluessel passt: ok');
        await this.setzeKey(this.A, 'nur_ich');
        ShellTests.erwarte(
            (await urteil(this.A, p(sA, true, 'token:gemini'))) === 'karte_noetig',
            'eigener Key im fremden Kennel: nie ohne Karte',
        );
        const kopfWirft = this.auskunft(
            {},
            {
                kennel: async () => {
                    throw new Error('DB weg');
                },
            },
        );
        let geworfen = false;
        await kopfWirft.startPruefen('shl-sp', this.A, p(sA, true)).catch(() => (geworfen = true));
        ShellTests.erwarte(geworfen, 'Kopf nicht lesbar: wirft (die Plugins machen karte_noetig daraus)');
        // Ohne Server-Geheimnis: keine Marken, nichts gemerkt — nur Gemini im eigenen, sicheren Kennel ohne Karte.
        const ohne = this.auskunft(liste, { geheimnis: undefined, eigeneHand: async () => true });
        ShellTests.erwarte(
            (await ohne.startPruefen('shl-sp', this.B, { konto: sA.kontoMarke, ohneKarte: false, faehigkeit: 'standort' })) === 'ok',
            'ohne Marken keine Kontopruefung',
        );
        ShellTests.erwarte(
            (await ohne.startPruefen('shl-sp', this.A, { ohneKarte: true, faehigkeit: 'standort' })) === 'karte_noetig',
            'ohne Marken nichts Gemerktes',
        );
        ShellTests.erwarte(
            (await ohne.startPruefen('shl-sp', this.O, { ohneKarte: true, faehigkeit: 'token:gemini' })) === 'ok',
            'ohne Marken: Gemini eigen und sicher',
        );
        await this.aufraeumen();
    }

    private async startPruefenRouteFall(): Promise<void> {
        await this.aufraeumen();
        const liste = this.startPruefenKennels();
        const auskunft = this.auskunft(liste);
        const host = new ServerPluginHost({
            google: {} as never,
            freigaben: {} as never,
            basis: () => 'https://shl.test',
            shellAuskunft: auskunft,
            // Der Gemini-Weg braucht host.schluessel (sonst 503 vor dem Ratenlimit und vor der Pruefung ohne Karte).
            schluesselQuelle: this.keyStore,
        });
        for (const [name, erwartet] of [
            ['shell', true],
            ['gemini', true],
            ['telegram', false],
        ] as Array<[string, boolean]>)
            ShellTests.erwarte(
                (host.fuerPlugin({ name, aliase: new Map() }).shellStartPruefen !== undefined) === erwartet,
                'shellStartPruefen am Host von ' + name,
            );
        const pakete = new Map<unknown, string>([
            [KennelShell, '@martinschmieschek/slopdogs-dogs-shell'],
            [GeminiStatus, '@martinschmieschek/slopdogs-dogs-gemini'],
        ]);
        const registry = PluginRegistry.ausBaseDogs(
            [KennelShell, GeminiStatus],
            (k) => (pakete.has(k) ? { name: pakete.get(k)! } : null),
            host,
            {
                hostFuer: (pl) => host.fuerPlugin(pl),
            },
        );
        const app = express();
        app.use(express.json());
        app.use(MiniHttp.identity());
        new PluginRouteHandler(registry, new SameOriginGuard(() => undefined)).registerRoutes(app);
        const http = await MiniHttp.start(app);
        try {
            const sA = (await auskunft.kennel('shl-sp', this.A))!;
            const sAnon = (await auskunft.kennel('shl-sp', null))!;
            const als = (nutzer: string | null): Record<string, string> => (nutzer ? { [MiniHttp.USER]: nutzer } : {});
            const pruefe = (nutzer: string | null, body: Record<string, unknown>) =>
                http.request('POST', '/api/shell/pruefe', als(nutzer), body);
            const gemerkt = {
                kennel: 'shl-sp',
                faehigkeit: 'standort',
                konto: sA.kontoMarke,
                erlaubnis: sA.erlaubnisSchluessel,
                ohneKarte: true,
            };
            const ok = await pruefe(this.A, gemerkt);
            ShellTests.erwarte(ok.status === 200 && JSON.parse(ok.body).ok === true, 'pruefe ok: ' + ok.status + ' ' + ok.body);
            ShellTests.erwarte(String(ok.headers['cache-control']).includes('no-store'), 'no-store');
            for (const [nutzer, was] of [
                [this.B, 'anderes Konto'],
                [null, 'abgemeldet'],
            ] as Array<[string | null, string]>) {
                const r = await pruefe(nutzer, gemerkt);
                ShellTests.erwarte(
                    r.status === 409 && JSON.parse(r.body).fehler === 'konto_gewechselt',
                    was + ': ' + r.status + ' ' + r.body,
                );
            }
            const fremd = await http.request('POST', '/api/shell/pruefe', { ...als(this.A), origin: 'https://evil.example' }, gemerkt);
            ShellTests.erwarte(fremd.status === 403, 'fremde Origin: ' + fremd.status);
            liste['shl-sp'] = { ...liste['shl-sp'], editors: [this.B] };
            const neu = await pruefe(this.A, gemerkt);
            ShellTests.erwarte(neu.status === 409 && JSON.parse(neu.body).fehler === 'karte_noetig', 'neuer Editor: ' + neu.body);
            // Gemini: die Marke zieht vor allem anderen (kein Key, kein Ratenlimit noetig), gegen den echten Nutzer der Sitzung.
            const token = await http.request('POST', '/api/gemini/token', als(this.B), { kennel: 'shl-sp', konto: sA.kontoMarke });
            ShellTests.erwarte(
                token.status === 409 && JSON.parse(token.body).fehler === 'konto_gewechselt',
                'Token-Route, anderes Konto: ' + token.status + ' ' + token.body,
            );
            const besucher = await http.request('POST', '/api/gemini/token/besucher', als(this.A), {
                kennel: 'shl-sp',
                konto: sAnon.kontoMarke,
            });
            ShellTests.erwarte(
                besucher.status === 409 && JSON.parse(besucher.body).fehler === 'konto_gewechselt',
                'Besucher-Route, anonymer Tab nach Anmeldung: ' + besucher.status + ' ' + besucher.body,
            );
            const ohneKarte = await http.request('POST', '/api/gemini/token', als(this.A), {
                kennel: 'shl-sp',
                konto: sA.kontoMarke,
                erlaubnis: sA.erlaubnisSchluessel,
                ohneKarte: true,
            });
            ShellTests.erwarte(
                ohneKarte.status === 409 && JSON.parse(ohneKarte.body).fehler === 'karte_noetig',
                'Token-Route, ohne Karte nach neuem Editor: ' + ohneKarte.status + ' ' + ohneKarte.body,
            );
            const skript = await http.request('GET', '/api/shell/skript?v=2');
            ShellTests.erwarte(skript.status === 200 && skript.body.includes("var PROTOKOLL = '2';"), 'Skript mit ?v=2');
        } finally {
            await http.close();
            await this.aufraeumen();
        }
    }

    /** Ein Dog-Skript der Kennel-Liste (seed-data): der Rumpf gibt String(fn) zurueck; die Funktion laeuft in `kontext`. */
    private static listenSkript(datei: string, kontext: Record<string, unknown>): (K: Record<string, unknown>) => void {
        const quelle = readFileSync(join(process.cwd(), 'seed-data/kennels/slopdogs-kennels', datei), 'utf8');
        const text = new Function(quelle)() as string;
        return vm.runInNewContext('(' + text + ')', kontext) as (K: Record<string, unknown>) => void;
    }

    private static speicherAttrappe(eintraege: Record<string, string>) {
        const daten = new Map(Object.entries(eintraege));
        return {
            daten,
            get length() {
                return daten.size;
            },
            key: (i: number) => [...daten.keys()][i] ?? null,
            getItem: (k: string) => daten.get(k) ?? null,
            setItem: (k: string, v: string) => void daten.set(k, String(v)),
            removeItem: (k: string) => void daten.delete(k),
        };
    }

    private async kennelListeFall(): Promise<void> {
        const CFG = new Function(readFileSync(join(process.cwd(), 'seed-data/kennels/slopdogs-kennels/config.js'), 'utf8'))() as {
            deviceStores: string[];
            firstStore: string;
            firstStoreOld: string;
            firstMaxChars: number;
            firstViews: number;
            firstRows: number;
        };
        // Eine Abmelde-Routine, dieselben Praefixe in Liste, Shell-Paket und Angular.
        ShellTests.erwarte(
            JSON.stringify(CFG.deviceStores) === JSON.stringify(SHELL_GERAET_PRAEFIXE),
            'Liste = Shell: ' + CFG.deviceStores,
        );
        const vorher = {
            'slopdogs.shell.v1.konto': 'KontoAAAAAAAAAAAAAAA1',
            'slopdogs.shell.v1.SchluesselSchluessel1.standort': '1',
            'slopdogs.kennelList.lastOpened.v1': 'geheim',
            'slopdogs.kennelList.first.v1': '{"items":[]}',
            'andere.app': 'bleibt',
        };
        // Die Angular-Quellen liegen nur im Repo; ein ausgerollter Server (Messlauf mit RUN_STARTUP_TESTS) hat nur dist/ und seed-data.
        const angularPfad = join(process.cwd(), 'ui-app/src/app/utils/device-memory.ts');
        if (existsSync(angularPfad)) {
            const angular = ts.transpileModule(readFileSync(angularPfad, 'utf8'), {
                compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
            }).outputText;
            const modul = { exports: {} as { DEVICE_MEMORY_PREFIXES?: string[]; forgetDeviceMemory?: (s: unknown) => void } };
            vm.runInNewContext(angular, { module: modul, exports: modul.exports });
            ShellTests.erwarte(
                JSON.stringify(modul.exports.DEVICE_MEMORY_PREFIXES) === JSON.stringify(SHELL_GERAET_PRAEFIXE),
                'Angular = Shell: ' + JSON.stringify(modul.exports.DEVICE_MEMORY_PREFIXES),
            );
            const ng = ShellTests.speicherAttrappe(vorher);
            modul.exports.forgetDeviceMemory!(ng);
            ShellTests.erwarte(JSON.stringify([...ng.daten.keys()]) === '["andere.app"]', 'Angular vergisst: ' + [...ng.daten.keys()]);
            const auth = readFileSync(join(process.cwd(), 'ui-app/src/app/services/auth.service.ts'), 'utf8');
            ShellTests.erwarte(
                /forgetDeviceMemory\(\);/.test(auth) && !auth.includes('forgetShellPermissions'),
                'AuthService.logout ruft die Routine',
            );
        }
        // Cache der Liste (B-neu-1), wie nira6/cache-probe.cjs: was landet im Speicher?
        const speicher = ShellTests.speicherAttrappe(vorher);
        const sicht = { items: [] as unknown[], sort: 'name', dir: 'asc', q: '', mine: false, fav: false };
        const K: Record<string, unknown> = {
            S: sicht,
            CFG: { ...CFG, pageSize: 20 },
            viewKey: () => sicht.sort + '.' + sicht.dir,
            standardView: () => !sicht.q && !sicht.mine && !sicht.fav,
        };
        ShellTests.listenSkript('script-cache.js', { localStorage: speicher, JSON, Array, Math })(K);
        const runner: AuthCtx = { user: { id: 'U-runner', email: 'r@test.invalid', name: null }, isSuperUser: false };
        const privatAlt = runView(
            { id: 'g', lineageId: 'g', name: 'privat-alt-runView', ownerId: 'u1', visibility: null, runners: ['U-runner'] },
            runner,
        );
        const zeilen = [
            {
                id: 'a',
                lineageId: 'a',
                name: 'oeffentlich',
                visibility: 'public',
                ownerId: 'u1',
                defaultQuery: '{"x":"1"}',
                dogIds: ['d1'],
            },
            {
                id: 'b',
                lineageId: 'b',
                name: 'nur-ausfuehren',
                visibility: 'run-only',
                ownerId: 'u1',
                defaultQuery: '{"geheim":"wert"}',
                dogIds: ['d1', 'd2', 'd3'],
                myRights: { read: true, edit: true },
            },
            {
                id: 'c',
                lineageId: 'c',
                name: 'privat-legacy-null',
                visibility: null,
                description: 'interna',
                myRights: { read: false, run: true },
            },
            { id: 'd', lineageId: 'd', name: 'privat-rohwert', visibility: 'Private', myRights: { read: false, run: true } },
            { id: 'e', lineageId: 'e', name: 'privat-explizit', visibility: 'private', myRights: { read: false, run: true } },
            { id: 'f', lineageId: 'f', name: 'community', visibility: null, ownerId: null, defaultQuery: '{}', myRights: { read: true } },
            privatAlt,
        ];
        (K.rememberFirst as (z: unknown[]) => void)(zeilen);
        type Seite = { view: string; items: Array<Record<string, unknown>> };
        const seiten = (): Seite[] => JSON.parse(speicher.getItem(CFG.firstStore) ?? '{}').pages ?? [];
        const gemerkt = seiten()[0].items;
        ShellTests.erwarte(
            seiten().length === 1 && seiten()[0].view === 'name.asc',
            'eine Seite unter name.asc: ' + JSON.stringify(seiten().map((x) => x.view)),
        );
        ShellTests.erwarte(speicher.getItem(CFG.firstStoreOld) === null, 'die alte Form (v1) ist weg');
        ShellTests.erwarte(
            JSON.stringify(gemerkt.map((z) => z.id)) === '["a","b","f"]',
            'nur die anonyme Sicht: ' + gemerkt.map((z) => z.id),
        );
        ShellTests.erwarte(!('ownerId' in privatAlt), 'runView zeigt kein ownerId (darum faellt die Zeile)');
        const b = gemerkt[1];
        ShellTests.erwarte(
            b.defaultQuery === undefined && b.dogIds === undefined,
            'run-only ohne defaultQuery und dogIds: ' + JSON.stringify(b),
        );
        ShellTests.erwarte(
            gemerkt[0].defaultQuery === '{"x":"1"}' && Array.isArray(gemerkt[0].dogIds),
            'public behaelt Defaults und Dog-Zahl',
        );
        ShellTests.erwarte(
            gemerkt.every(
                (z) =>
                    JSON.stringify(z.myRights) ===
                    JSON.stringify({ run: true, read: z.visibility !== 'run-only', edit: false, own: false, frozen: false, locked: null }),
            ),
            'Rechte eines anonymen Besuchers',
        );
        // Je Sortierung eine Seite, die neueste vorn, hoechstens CFG.firstViews; zu gross = diese Sortierung nicht gemerkt.
        const merke = (sort: string, dir: string, zeilenListe: unknown[]) => {
            sicht.sort = sort;
            sicht.dir = dir;
            (K.rememberFirst as (z: unknown[]) => void)(zeilenListe);
        };
        merke('calls30d', 'desc', [zeilen[0]]);
        merke('rating', 'desc', [zeilen[5]]);
        ShellTests.erwarte(
            JSON.stringify(seiten().map((x) => x.view)) === '["rating.desc","calls30d.desc","name.asc"]',
            'drei Sortierungen, neueste vorn: ' + JSON.stringify(seiten().map((x) => x.view)),
        );
        merke('updatedAt', 'desc', [zeilen[0]]);
        ShellTests.erwarte(
            seiten().length === CFG.firstViews && !seiten().some((x) => x.view === 'name.asc'),
            'die aelteste Sortierung faellt: ' + JSON.stringify(seiten().map((x) => x.view)),
        );
        const riesig = { ...zeilen[0], description: 'x'.repeat(CFG.firstMaxChars) };
        merke('calls30d', 'desc', [riesig]);
        ShellTests.erwarte(
            !seiten().some((x) => x.view === 'calls30d.desc') && seiten().length === 2,
            'zu gross: die Sortierung ist vergessen: ' + JSON.stringify(seiten().map((x) => x.view)),
        );
        // Der Wiederholbesuch zeigt die Seite seiner gespeicherten Sortierung: erst der erste Bildschirm, der Rest danach.
        merke(
            'rating',
            'desc',
            Array.from({ length: 20 }, (_, i) => ({ ...zeilen[0], id: 'r' + i, lineageId: 'r' + i })),
        );
        const liste: unknown[] = [];
        const spaeter: Array<() => void> = [];
        Object.assign(sicht, { sort: 'rating', dir: 'desc', items: [], error: null });
        Object.assign(K, {
            $: () => ({ children: liste, appendChild: (z: unknown) => void liste.push(z), hidden: false }),
            buildRow: (k: { id: string }) => ({ id: k.id, setAttribute: () => undefined, style: {} }),
            later: (fn: () => void) => void spaeter.push(fn),
        });
        (K.showFirst as () => void)();
        ShellTests.erwarte(liste.length === CFG.firstRows, 'erster Bildschirm sofort: ' + liste.length);
        while (spaeter.length) spaeter.shift()!();
        ShellTests.erwarte(
            liste.length === 20 && (sicht as { pre?: boolean }).pre === true && (sicht as { preView?: string }).preView === 'rating.desc',
            'gemerkte Seite der gespeicherten Sortierung: ' + liste.length,
        );
        (K.forgetDevice as () => void)();
        ShellTests.erwarte(
            JSON.stringify([...speicher.daten.keys()]) === '["andere.app"]',
            'Liste vergisst: ' + [...speicher.daten.keys()],
        );
        const abmelden = readFileSync(join(process.cwd(), 'seed-data/kennels/slopdogs-kennels/script-auth.js'), 'utf8');
        ShellTests.erwarte(
            abmelden.includes('K.forgetDevice();') && !abmelden.includes('forgetFirst'),
            'Abmelden in der Liste ruft die Routine',
        );
        // Eigene Liste: die Huelle unter /kennels zieht im Browser um (gleiche Query), unter /k/<id> nie (kein Kreis).
        const umzug = (pfad: string, antwort: unknown): string[] => {
            const ziele: string[] = [];
            const boot: Record<string, unknown> = { S: {}, CFG, $: () => null, d: {} };
            const ort = { pathname: pfad, search: '?sort=rating', replace: (u: string) => void ziele.push(u) };
            ShellTests.listenSkript('script-boot.js', { location: ort, encodeURIComponent })(boot);
            (boot.followOwnList as (r: unknown) => void)(antwort);
            return ziele;
        };
        const eigene = { ok: true, active: true, source: 'user', kennelId: 'meine liste' };
        ShellTests.erwarte(
            JSON.stringify(umzug('/kennels', eigene)) === '["/k/meine%20liste?sort=rating"]',
            'eigene Liste: Umzug von /kennels',
        );
        ShellTests.erwarte(umzug('/kennels/', eigene).length === 1, 'eigene Liste: auch /kennels/');
        ShellTests.erwarte(umzug('/k/meine%20liste', eigene).length === 0, 'eigene Liste: unter /k/<id> kein Umzug');
        ShellTests.erwarte(umzug('/kennels', { ...eigene, source: 'default' }).length === 0, 'ohne eigene Liste kein Umzug');
        ShellTests.erwarte(umzug('/kennels', { ...eigene, active: false }).length === 0, 'eigene Liste aus: kein Umzug');
        // C-neu-3: ein Ladefehler blendet die gemerkten Zeilen aus (S.pre faellt, render zeichnet neu).
        const S = {
            pre: true,
            preView: 'name.asc',
            items: [] as unknown[],
            gen: 0,
            offset: 0,
            total: 0,
            q: '',
            sort: 'name',
            dir: 'asc',
            mine: false,
            fav: false,
        };
        const gerendert: boolean[] = [];
        const L: Record<string, unknown> = {
            S,
            CFG: { pageSize: 20 },
            COPY: { error: 'Error {s}' },
            standardView: () => true,
            viewKey: () => S.sort + '.' + S.dir,
            render: () => void gerendert.push(S.pre),
            t: (text: string, w: { s: unknown }) => text.replace('{s}', String(w.s)),
            API: { list: () => Promise.reject({ status: 503 }) },
            takeIch: () => false,
            ichFailed: () => void ichGefragt++,
        };
        let ichGefragt = 0;
        ShellTests.listenSkript('script-list.js', { Promise, Date, window: {} })(L);
        await (L.load as (replace: boolean) => Promise<void>)(true);
        ShellTests.erwarte(ichGefragt === 1, 'Ladefehler: /auth/me als Ersatz gefragt');
        ShellTests.erwarte(gerendert[0] === true, 'waehrend des Ladens stehen die gemerkten Zeilen');
        ShellTests.erwarte(gerendert[gerendert.length - 1] === false && S.pre === false, 'nach dem Fehler: S.pre false, neu gezeichnet');
        ShellTests.erwarte((S as { error?: string }).error === 'Error 503', 'Fehlerbanner: ' + (S as { error?: string }).error);
        await ShellTests.ichFaelle(CFG);
    }

    /** `ich` aus GET /api/kennels: die erste Antwort sagt, wer fragt; /auth/me und /api/kennel-list fragt die Liste nicht mehr. */
    private static async ichFaelle(CFG: Record<string, unknown>): Promise<void> {
        let meGefragt = 0;
        const nimm = (antwort: unknown, filter: { mine?: boolean; favorites?: boolean } = {}, pfad = '/kennels') => {
            const ziele: string[] = [];
            const S: Record<string, unknown> = { ready: false, user: null, mode: null };
            const boot: Record<string, unknown> = {
                S,
                CFG,
                $: () => null,
                d: {},
                API: { me: () => (meGefragt++, new Promise(() => undefined)) },
            };
            const ort = { pathname: pfad, search: '?mine=1', replace: (u: string) => void ziele.push(u) };
            ShellTests.listenSkript('script-boot.js', { location: ort, encodeURIComponent })(boot);
            const nochmal = (boot.takeIch as (res: unknown, p: unknown) => boolean)(antwort, filter);
            return { S, nochmal, ziele };
        };
        // Die Anzeige: ohne Namen nie "local" fuer einen Angemeldeten.
        const auth = readFileSync(join(process.cwd(), 'seed-data/kennels/slopdogs-kennels/script-auth.js'), 'utf8');
        ShellTests.erwarte(auth.includes('S.user.name || S.user.email || COPY.account'), 'Name: Rueckfall Konto, nicht local');
        const anonym = nimm({ data: [], ich: null, ichListe: null }, { mine: true });
        ShellTests.erwarte(
            anonym.S.ready === true && anonym.S.user === null && anonym.nochmal === true,
            'anonym mit mine=1: noch einmal ohne Filter',
        );
        ShellTests.erwarte(nimm({ data: [], ich: null }).nochmal === false, 'anonym ohne Filter: kein zweiter Abruf');
        const ich = nimm({ data: [], ich: { id: 'U1', name: 'Uli', avatar: null }, ichListe: null }, { mine: true });
        ShellTests.erwarte(
            ich.nochmal === false && (ich.S.user as { name?: string }).name === 'Uli' && ich.S.mode === null,
            'angemeldet: Nutzer aus ich',
        );
        const lokal = nimm({ data: [], ich: { lokal: true }, ichListe: null });
        ShellTests.erwarte(lokal.S.mode === 'local' && !!lokal.S.user, 'lokal: Modus local, angemeldet');
        const ohne = nimm({ data: [] });
        ShellTests.erwarte(
            ohne.S.ready === false && ohne.nochmal === false && meGefragt === 1,
            'ohne ich (alter Server): nicht bereit, /auth/me bleibt Ersatz',
        );
        // Die eigene Liste kommt mit: Umzug nach dem ersten Abruf (whenReady), ohne /api/kennel-list.
        const quellen = ['script-boot.js', 'script-api.js', 'config.js', 'head-start.js'].map((f) =>
            readFileSync(join(process.cwd(), 'seed-data/kennels/slopdogs-kennels', f), 'utf8'),
        );
        ShellTests.erwarte(
            !quellen.some((q) => q.includes('listTarget') || q.includes("'/api/kennel-list'")),
            'Liste fragt /api/kennel-list nicht mehr',
        );
        ShellTests.erwarte(
            quellen[0].includes("K.followOwnList({ source: 'user', active: true, kennelId: S.ichListe })"),
            'Umzug aus ichListe',
        );
        // Head-Start: nur die erste Seite, mine/favorites sofort, kein /auth/me.
        const gestartet: string[] = [];
        const kopf = new Function('SlopdogsKennelsConfig', quellen[3])(CFG) as string;
        const skript = kopf.replace(/^<script>/, '').replace(/<\/script>$/, '');
        const zuhoerer: Record<string, (e: { persisted: boolean }) => void> = {};
        let neuGeladen = 0;
        vm.runInNewContext(skript, {
            location: { search: '?mine=1&favorites=1&q=hund', reload: () => neuGeladen++ },
            localStorage: { getItem: () => null },
            URLSearchParams,
            JSON,
            window: { fetch: true, addEventListener: (art: string, f: (e: { persisted: boolean }) => void) => (zuhoerer[art] = f) },
            fetch: (pfad: string) => {
                gestartet.push(pfad);
                return Promise.resolve();
            },
        });
        ShellTests.erwarte(
            JSON.stringify(gestartet) ===
                JSON.stringify([`${String(CFG.api)}?limit=${String(CFG.pageSize)}&offset=0&sort=name&dir=asc&q=hund&mine=1&favorites=1`]),
            'Head-Start: ' + gestartet.join(' '),
        );
        // Nira C8: aus dem Back/Forward-Cache wiederhergestellt -> neu laden (nach dem Abmelden keine gefuellte fremde Liste).
        zuhoerer.pageshow?.({ persisted: false });
        zuhoerer.pageshow?.({ persisted: true });
        ShellTests.erwarte(neuGeladen === 1, `pageshow: ${neuGeladen}x neu geladen (erwartet nur bei persisted)`);
    }
}
