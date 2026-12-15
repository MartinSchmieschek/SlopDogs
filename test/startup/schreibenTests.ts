/**
 * Teil 7.9 — Schreiben im Kennel-Lauf: Stufe an der Google-Verbindung (aus | nur_ich | auch_andere), Freigabe
 * „Besucher duerfen schreiben“ am Kennel, Tageslimit (Anzahl und MB, Europe/Berlin, atomar), 25 MB je Datei, Laufende,
 * Protokoll ohne Inhalt und Namen, Tueren (REST, MCP, Import) und die Verdrahtung ueber KennelRunHandler.
 *
 * Keine echte Google-Verbindung: die Verbindungszeilen liegen in der Auth-DB (echter VerbindungsStore), der OAuth-Klient
 * hat ein `fetch`, das jeden Aufruf ablehnt, und geschrieben wird in eine Attrappe der PluginAblage, die nur mitschreibt.
 * Alles, was die Suite anlegt, raeumt `run()` wieder ab.
 */
import { randomBytes } from 'crypto';
import express from 'express';
import {
    Dog,
    type Anmeldung,
    type IBaseDogLaufKontext,
    type IKennelAblage,
    type ILaufKontextEmpfaenger,
    type IVerbindung,
    type PluginAblage,
} from '@martinschmieschek/slopdogs-core';
import type { IKennelConfig, ISerializedDogConfig, VmGlobalCapabilityContext } from '@martinschmieschek/slopdogs-core/runtime';
import type { IStore } from '../../store/IStore';
import type { Controller } from '../../api/Controller';
import type { KennelController } from '../../api/KennelController';
import { ConfigRouteHandler, ControllerRegistry } from '../../api/routes/ConfigRouteHandler';
import { KennelBundleHandler } from '../../api/routes/KennelBundleHandler';
import { KennelRunHandler, type AblageLaufKontext, type IKennelRunDeps } from '../../api/routes/KennelRunHandler';
import { VerbindungenRouteHandler } from '../../api/routes/VerbindungenRouteHandler';
import { SameOriginGuard } from '../../mcp/auth/sameOriginGuard';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { getKennelTools } from '../../mcp/tools/kennels';
import { SchalterArgumente } from '../../mcp/tools/schalterArgumente';
import { getKeyTools } from '../../mcp/tools/keys';
import type { ToolDeps } from '../../mcp/tools/types';
import { KennelCallCounter } from '../../services/KennelCallCounter';
import { KeyStoreService, MasterKeyring } from '../../services/KeyStoreService';
import { LeadOutcome } from '../../services/LeadOutcome';
import { AnmeldungsKatalog } from '../../services/anmeldungen/AnmeldungsKatalog';
import { ABLAGE_MAX_BYTES, AblageFehler, KennelAblageTor, type AblageVerbindungen } from '../../services/schreiben/KennelAblageTor';
import { MB, SchreibEinstellung } from '../../services/schreiben/SchreibEinstellung';
import { GoogleOAuthKlient } from '../../services/verbindungen/GoogleOAuth';
import { GoogleVerbindungen } from '../../services/verbindungen/GoogleVerbindungen';
import { VerbindungsStore } from '../../services/verbindungen/VerbindungsStore';
import type { IKennelStatsStore } from '../../store/IKennelStatsStore';
import { createPrismaAuthClient } from '../../store/createPrismaAuthClient';
import type { PrismaClient } from '../../store/generated/prisma-auth-client';
import { MiniHttp } from './miniHttp';
import { TestKennels } from './testKennels';
import type { TestResultSink } from './packageCandidates';

export interface SchreibenTestDeps {
    nodesStore: IStore;
    kennelsStore: IStore;
    nodesController: Controller<ISerializedDogConfig>;
    kennelsController: KennelController;
    /** Die Base-Dogs aus dem Boot — die Suite legt ihren Test-Dog in eine Kopie dazu. */
    baseDogsMap: IKennelRunDeps['baseDogsMap'];
    toolDepsFor: (handler: KennelRunHandler) => ToolDeps;
}

/** Ein Aufruf der Ablage-Attrappe — was das Plugin bekommen haette. */
interface Gelegt {
    kennelId: string;
    name: string;
    mimeType: string;
    bytes: number;
    verbindung: IVerbindung;
}

/** Die PluginAblage als Attrappe: schreibt nichts, merkt sich jeden Aufruf; ein Name zum zweiten Mal = ueberschrieben. */
class AblageAttrappe implements PluginAblage {
    readonly art = 'google' as const;
    readonly rechte = ['drive.file'];
    readonly aufrufe: Gelegt[] = [];
    /** Optional: das naechste Schreiben scheitert mit diesem Fehler. */
    fehler: Error | null = null;

    async schreibe(verbindung: IVerbindung, kennelId: string, datei: { name: string; mimeType: string; inhalt: Uint8Array }) {
        if (this.fehler) {
            const f = this.fehler;
            this.fehler = null;
            throw f;
        }
        const ueberschrieben = this.aufrufe.some((a) => a.kennelId === kennelId && a.name === datei.name);
        this.aufrufe.push({ kennelId, name: datei.name, mimeType: datei.mimeType, bytes: datei.inhalt.byteLength, verbindung });
        return { name: datei.name, groesse: datei.inhalt.byteLength, ueberschrieben };
    }
}

/** Fragt die Ablage und legt eine Datei; meldet Stufe und Ergebnis oder den Fehlercode. */
class SchreibTestDog extends Dog<Record<string, unknown>> implements ILaufKontextEmpfaenger {
    static readonly anmeldung: readonly Anmeldung[] = [{ art: 'google', rechte: ['drive.file'], wozu: 'Ergebnis im Drive ablegen' }];
    private kontext: IBaseDogLaufKontext | null = null;
    get name(): string {
        return 'SchreibTestDog';
    }
    get required() {
        return [];
    }
    get optional() {
        return [];
    }
    setLaufKontext(kontext: IBaseDogLaufKontext): void {
        this.kontext = kontext;
    }
    protected yieldCollectorFactory = async (): Promise<Record<string, unknown>> => {
        const ablage = (await this.kontext?.ablage?.()) ?? null;
        if (!ablage) return { ablage: null };
        try {
            const r = await ablage.lege({ name: 'gaestebuch.txt', mimeType: 'text/plain', inhalt: 'Eintrag' });
            return { ablage: ablage.stufe, ...r };
        } catch (err) {
            return { ablage: ablage.stufe, fehler: (err as { code?: string }).code ?? String(err) };
        }
    };
}

export class SchreibenTests {
    private static readonly PREFIX = 'schreibtest-';
    private static readonly K_LAUF = 'startup-schreiben-lauf';
    private static readonly K_SCHALTER = 'startup-schreiben-schalter';
    private static readonly K_FREMD = 'startup-schreiben-fremder-dog';
    private static readonly KENNELS = [SchreibenTests.K_LAUF, SchreibenTests.K_SCHALTER, SchreibenTests.K_FREMD];
    private static readonly NO_STATS = {
        incrementKennelCalls: async () => {},
        readKennelCallAggregates: async () => [],
        deleteKennelStats: async () => {},
    } as unknown as IKennelStatsStore;

    private readonly A = `${SchreibenTests.PREFIX}a-${randomBytes(4).toString('hex')}`;
    private readonly B = `${SchreibenTests.PREFIX}b-${randomBytes(4).toString('hex')}`;
    private readonly C = `${SchreibenTests.PREFIX}c-${randomBytes(4).toString('hex')}`;
    private readonly keyring = MasterKeyring.fromKeys({ 1: randomBytes(32) });
    private readonly uhr = { jetzt: new Date('2026-12-14T10:00:00Z') };
    private readonly log: string[] = [];
    private readonly ablage = new AblageAttrappe();
    /** In wessen Drive die Ablage eine Verbindung geholt hat (Nutzer-ID je Schreibvorgang). */
    private readonly direktFuer: string[] = [];
    private readonly baseDogs: IKennelRunDeps['baseDogsMap'];
    private readonly angelegt: string[] = [];
    private prisma!: PrismaClient;
    private store!: VerbindungsStore;
    private google!: GoogleVerbindungen;

    constructor(
        private readonly addResult: TestResultSink,
        private readonly deps: SchreibenTestDeps,
    ) {
        this.baseDogs = new Map(deps.baseDogsMap);
        this.baseDogs.set(
            SchreibTestDog.name,
            SchreibTestDog as unknown as IKennelRunDeps['baseDogsMap'] extends Map<string, infer K> ? K : never,
        );
    }

    async run(): Promise<void> {
        const kennels = new TestKennels(this.deps.nodesStore, this.deps.kennelsController);
        try {
            this.prisma = createPrismaAuthClient();
            this.store = new VerbindungsStore(this.prisma, this.keyring, () => this.uhr.jetzt.getTime());
            const keinNetz = async (): Promise<Response> => {
                throw new Error('Kein Netz in den Schreib-Tests');
            };
            this.google = new GoogleVerbindungen(
                this.store,
                new GoogleOAuthKlient(
                    { clientId: 'schreib-client', clientSecret: 'schreib-secret', redirectUri: 'http://slopdogs.test/cb' },
                    keinNetz,
                ),
                { fetch: keinNetz, now: () => this.uhr.jetzt.getTime() },
            );
            await this.aufraeumen();
        } catch (error) {
            this.addResult('Schreiben: Auth-DB mit UserVerbindung (Schreib-Spalten) erreichbar', false, String(error));
            await this.prisma?.$disconnect().catch(() => undefined);
            return;
        }
        try {
            await kennels.removeLeftovers(SchreibenTests.KENNELS);
            await this.check('Schreiben: alte Verbindungszeile ohne Schreib-Spalten gilt als aus — keine Ablage', () =>
                this.altbestandFall(),
            );
            await this.check('Schreiben: Stufe aus → keine Ablage (eigener Lauf und Besucher)', () => this.ausFall());
            await this.check('Schreiben: nur_ich → eigenes Drive ohne Limit; fremde Dogs oder fremder Kennel → nie', () =>
                this.nurIchFall(),
            );
            await this.check(
                'Schreiben: auch_andere nur mit Freigabe, Kopfversion und Stufe des Besitzers; anonym ins Drive des Besitzers',
                () => this.auchAndereFall(),
            );
            await this.check('Schreiben: Tageslimit Anzahl und MB (gesenkt wirkt sofort), Fehler limit_erreicht', () => this.limitFall());
            await this.check('Schreiben: Tageslimit haelt bei parallelen Laeufen (Anzahl und MB), Zaehler in der DB', () =>
                this.parallelFall(),
            );
            await this.check('Schreiben: Tageswechsel um Mitternacht Europe/Berlin (nicht UTC)', () => this.tageswechselFall());
            await this.check('Schreiben: 25 MB je Datei, Name/Typ/Inhalt geprueft, Plugin-Fehler ohne Text', () => this.pruefungFall());
            await this.check('Schreiben: nach Laufende keine Ablage, kein lege, keine Verbindung (lauf_beendet)', () =>
                this.laufEndeFall(),
            );
            await this.check('Schreiben: Stufe mitten im Lauf zurueckgenommen → schreiben_aus; Verbindung weg → verbindung_fehlt', () =>
                this.zuruecknahmeFall(),
            );
            await this.check(
                'Schreiben: MCP update_kennel — Schalter nur durch Besitzer, Anlegen/Speichern setzt nie, false nimmt zurueck',
                () => this.schalterMcpFall(kennels),
            );
            await this.check('Schreiben: REST PUT besucherSchreiben nur Besitzer, POST/Import legen ohne Freigabe an', () =>
                this.schalterRestFall(kennels),
            );
            await this.check(
                'Tueren M2: System-Kennel-ID gesperrt — REST POST 409, Import 409, MCP build_kennel ohne neue Dogs; ohne Sperre frei',
                () => this.systemIdTuerenFall(),
            );
            await this.check('Schreiben: Uebertragung leert die Freigabe, alte GUID holt sie nicht zurueck', () =>
                this.uebertragungFall(kennels),
            );
            await this.check(
                'Kennel-Ordner (Teil 5): kennelOrdnerLesen nur Besitzer (MCP + REST), Editor-Speichern behaelt, Uebertragung und Import leeren',
                () => this.kennelOrdnerFall(),
            );
            await this.check('Schreiben: Kennel-Lauf ueber KennelRunHandler (Besucher, Uebertragung, alte Version, Besitzer)', () =>
                this.laufFall(kennels),
            );
            await this.check(
                'Schreiben: auch_andere nur, wenn alle eigenen Dogs dem Besitzer gehoeren (fremder Sandbox-Dog → keine Ablage, M1)',
                () => this.besitzerDogsFall(kennels),
            );
            await this.check('Schreiben: REST GET/PUT /api/verbindungen/google (angemeldet, Same-Origin, Grenzen, Neu-Verbinden)', () =>
                this.restVerbindungFall(),
            );
            await this.check('Schreiben: MCP set_verbindung_schreiben und list_keys zeigen Stufe, Limit und heute verbraucht', () =>
                this.mcpVerbindungFall(),
            );
            // Zuletzt: alle Schreibvorgaenge der Suite haben eine Logzeile hinterlassen.
            await this.check(
                'Schreiben: Log je Schreibvorgang mit Kennel, Ausfuehrendem, Drive, Stufe, Groesse — nie Inhalt, Name, Token',
                () => this.logFall(),
            );
        } finally {
            await kennels.cleanup();
            for (const id of this.angelegt) await this.deps.kennelsController.delete(id).catch(() => undefined);
            await this.aufraeumen().catch(() => undefined);
            await this.prisma.$disconnect().catch(() => undefined);
        }
    }

    // --- Werkzeuge der Suite ---

    private async check(name: string, fall: () => Promise<void>): Promise<void> {
        try {
            await fall();
            this.addResult(name, true);
        } catch (error) {
            this.addResult(name, false, String(error));
        }
    }

    private async aufraeumen(): Promise<void> {
        await this.prisma.userVerbindung.deleteMany({ where: { userId: { startsWith: SchreibenTests.PREFIX } } });
    }

    private async verbinde(userId: string, eingabe?: Parameters<VerbindungsStore['setzeSchreiben']>[2]): Promise<void> {
        await this.store.speichere(userId, 'google', {
            refreshToken: `rt-${randomBytes(12).toString('hex')}`,
            rechte: ['drive.file', 'openid'],
            kontoMail: `${userId}@example.test`,
        });
        if (eingabe) await this.store.setzeSchreiben(userId, 'google', eingabe);
    }

    private async neu(): Promise<void> {
        await this.aufraeumen();
        this.ablage.aufrufe.length = 0;
        this.ablage.fehler = null;
        this.direktFuer.length = 0;
        this.uhr.jetzt = new Date('2026-12-14T10:00:00Z');
    }

    /** Die Verbindungen fuer das Tor: die echten, nur `direkteVerbindung` merkt sich, fuer wen sie geholt wurde. */
    private verbindungen(): AblageVerbindungen {
        const google = this.google;
        const direktFuer = this.direktFuer;
        return {
            get verfuegbar() {
                return google.verfuegbar;
            },
            schreibStand: (userId, now) => google.schreibStand(userId, now),
            zaehleSchreiben: (userId, bytes, now) => google.zaehleSchreiben(userId, bytes, now),
            direkteVerbindung: async (userId, rechte) => {
                const v = await google.direkteVerbindung(userId, rechte);
                direktFuer.push(userId);
                return v;
            },
        };
    }

    private tor(): KennelAblageTor {
        return new KennelAblageTor({
            verbindungen: this.verbindungen(),
            ablage: this.ablage,
            now: () => this.uhr.jetzt.getTime(),
            log: (zeile) => this.log.push(zeile),
        });
    }

    private ctx(teil: Partial<AblageLaufKontext> = {}): AblageLaufKontext & { ende: AbortController } {
        const ende = new AbortController();
        return {
            kennelId: 'k-schreib',
            nutzerId: null,
            besitzerId: null,
            besucherSchreibenBestaetigt: false,
            eigeneDogs: false,
            // Die Tor-Faelle setzen die Dogs des Besitzers voraus; die Gegenprobe (M1) setzt false ausdruecklich.
            besitzerDogs: true,
            kopfVersion: true,
            laufEnde: ende.signal,
            ...teil,
            ende,
        };
    }

    /** Die Ablage eines Laufs, so wie der Core sie anfragt; null, wenn keine. */
    private async ablageFuer(ctx: AblageLaufKontext, tor = this.tor()): Promise<IKennelAblage | null> {
        const anbieter = tor.anbieter(ctx);
        if (!anbieter) return null;
        return anbieter.ablage({ dog: 'SchreibTestDog', klasse: SchreibTestDog, rechte: ['drive.file'] });
    }

    private static async code(work: () => Promise<unknown>): Promise<string> {
        try {
            await work();
            return 'ok';
        } catch (err) {
            if (err instanceof AblageFehler) return err.code;
            return `fremd:${String(err)}`;
        }
    }

    private static erwarte(bedingung: boolean, text: string): void {
        if (!bedingung) throw new Error(text);
    }

    private static datei(name = 'notiz.txt', inhalt: Uint8Array | string = 'hallo') {
        return { name, mimeType: 'text/plain', inhalt };
    }

    private als(id: string | null): AuthCtx {
        return id ? { user: { id, email: `${id}@test.invalid`, name: null }, isSuperUser: false } : { user: null, isSuperUser: false };
    }

    // --- Faelle ---

    private async altbestandFall(): Promise<void> {
        await this.neu();
        // Eine Zeile wie vor Teil 7.9: nur die alten Spalten — die DB fuellt die Defaults.
        await this.prisma.userVerbindung.create({
            data: {
                userId: this.A,
                anbieter: 'google',
                rechte: 'drive.file,openid',
                kontoMail: null,
                ciphertext: 'x',
                iv: 'x',
                authTag: 'x',
                keyVersion: 1,
            },
        });
        const stand = await this.store.schreibStand(this.A, 'google');
        SchreibenTests.erwarte(
            stand?.stufe === 'aus' && stand.limitDateien === 50 && stand.limitMb === 50 && stand.heuteDateien === 0,
            `alter Stand: ${JSON.stringify(stand)}`,
        );
        // Auch eine Sicht ohne die Spalten (ein Client vor der Migration) gilt als aus.
        SchreibenTests.erwarte(SchreibEinstellung.standVon({}, this.uhr.jetzt).stufe === 'aus', 'leere Spalten nicht aus');
        SchreibenTests.erwarte(SchreibEinstellung.stufeVon('alles') === 'aus', 'unbekannte Stufe nicht aus');
        const ablage = await this.ablageFuer(
            this.ctx({ nutzerId: this.A, eigeneDogs: true, besitzerId: this.A, besucherSchreibenBestaetigt: true }),
        );
        SchreibenTests.erwarte(ablage === null, 'alte Zeile bekam eine Ablage');
    }

    private async ausFall(): Promise<void> {
        await this.neu();
        await this.verbinde(this.A);
        const eigen = await this.ablageFuer(this.ctx({ nutzerId: this.A, eigeneDogs: true, besitzerId: this.A }));
        const besucher = await this.ablageFuer(this.ctx({ nutzerId: null, besitzerId: this.A, besucherSchreibenBestaetigt: true }));
        SchreibenTests.erwarte(eigen === null && besucher === null, 'Stufe aus gab eine Ablage');
        // Ohne jede Moeglichkeit gibt es nicht einmal einen Anbieter (anonym, ohne Besitzer).
        SchreibenTests.erwarte(this.tor().anbieter(this.ctx()) === null, 'Anbieter ohne jede Regel');
        SchreibenTests.erwarte(this.ablage.aufrufe.length === 0, 'geschrieben');
    }

    private async nurIchFall(): Promise<void> {
        await this.neu();
        await this.verbinde(this.A, { stufe: 'nur_ich', limitDateien: 2 });
        const ablage = await this.ablageFuer(this.ctx({ nutzerId: this.A, eigeneDogs: true }));
        SchreibenTests.erwarte(ablage?.stufe === 'nur_ich', `nur_ich: ${ablage?.stufe}`);
        // Kein Tageslimit fuer eigene Laeufe: 2 erlaubt, 5 geschrieben.
        for (let i = 0; i < 5; i++) await ablage!.lege(SchreibenTests.datei(`eigen-${i}.txt`));
        const zweites = await ablage!.lege(SchreibenTests.datei('eigen-0.txt'));
        SchreibenTests.erwarte(zweites.ueberschrieben, 'Ueberschreiben nicht durchgereicht');
        SchreibenTests.erwarte(
            this.ablage.aufrufe.length === 6 && this.direktFuer.every((u) => u === this.A) && this.direktFuer.length === 6,
            `nur_ich: ${this.ablage.aufrufe.length} Aufrufe, Drive ${JSON.stringify(this.direktFuer)}`,
        );
        SchreibenTests.erwarte(
            this.ablage.aufrufe.every((a) => a.kennelId === 'k-schreib'),
            'falscher Kennel-Ordner',
        );
        const stand = await this.store.schreibStand(this.A, 'google');
        SchreibenTests.erwarte(stand?.heuteDateien === 0, `nur_ich hat gezaehlt: ${stand?.heuteDateien}`);
        // Fremde Dogs im Kennel (eigeneDogs false): nie, auch nicht im eigenen Kennel ohne Besucher-Freigabe.
        const fremdeDogs = await this.ablageFuer(this.ctx({ nutzerId: this.A, eigeneDogs: false, besitzerId: this.A }));
        // Fremder Kennel (Besitzer C, nicht bestaetigt): A schreibt nie in sein Drive.
        const fremderKennel = await this.ablageFuer(this.ctx({ nutzerId: this.A, eigeneDogs: false, besitzerId: this.C }));
        // B hat nur_ich nicht: B schreibt nie in As Drive, auch nicht in As Kennel ohne Freigabe.
        await this.verbinde(this.B);
        const besucher = await this.ablageFuer(this.ctx({ nutzerId: this.B, eigeneDogs: false, besitzerId: this.A }));
        SchreibenTests.erwarte(fremdeDogs === null && fremderKennel === null && besucher === null, 'nur_ich zu weit');
        // nur_ich gilt fuer Besucher nie — auch mit Freigabe am Kennel.
        const mitFreigabe = await this.ablageFuer(this.ctx({ nutzerId: this.B, besitzerId: this.A, besucherSchreibenBestaetigt: true }));
        SchreibenTests.erwarte(mitFreigabe === null, 'nur_ich galt fuer einen Besucher');
    }

    private async auchAndereFall(): Promise<void> {
        await this.neu();
        await this.verbinde(this.A, { stufe: 'auch_andere' });
        await this.verbinde(this.B);
        const besucher = { nutzerId: this.B, besitzerId: this.A };
        // Gegenproben: ohne Freigabe, alte Version, fremder Besitzer (Freigabe von C, C ohne auch_andere), kein Besitzer.
        const ohneFreigabe = await this.ablageFuer(this.ctx({ ...besucher, besucherSchreibenBestaetigt: false }));
        const alteVersion = await this.ablageFuer(this.ctx({ ...besucher, besucherSchreibenBestaetigt: true, kopfVersion: false }));
        await this.verbinde(this.C, { stufe: 'nur_ich' });
        const fremderBesitzer = await this.ablageFuer(
            this.ctx({ nutzerId: this.B, besitzerId: this.C, besucherSchreibenBestaetigt: true }),
        );
        const ohneBesitzer = await this.ablageFuer(this.ctx({ nutzerId: this.B, besitzerId: null, besucherSchreibenBestaetigt: true }));
        // M1: ein Dog im Kennel gehoert nicht dem Besitzer — keine Besucher-Ablage, auch mit Freigabe und Kopfversion.
        const fremderDog = await this.ablageFuer(this.ctx({ ...besucher, besucherSchreibenBestaetigt: true, besitzerDogs: false }));
        SchreibenTests.erwarte(
            ohneFreigabe === null && alteVersion === null && fremderBesitzer === null && ohneBesitzer === null && fremderDog === null,
            'auch_andere ohne Freigabe/Kopf/Besitzer/Dogs des Besitzers',
        );
        // Angemeldeter Besucher und anonym: Drive des Besitzers, Stufe auch_andere, gezaehlt.
        const b = await this.ablageFuer(this.ctx({ ...besucher, besucherSchreibenBestaetigt: true }));
        const anonym = await this.ablageFuer(this.ctx({ nutzerId: null, besitzerId: this.A, besucherSchreibenBestaetigt: true }));
        SchreibenTests.erwarte(b?.stufe === 'auch_andere' && anonym?.stufe === 'auch_andere', 'keine Besucher-Ablage');
        await b!.lege(SchreibenTests.datei('von-b.txt'));
        await anonym!.lege(SchreibenTests.datei('von-anonym.txt', new Uint8Array([1, 2, 3])));
        SchreibenTests.erwarte(
            JSON.stringify(this.direktFuer) === JSON.stringify([this.A, this.A]),
            `Drive: ${JSON.stringify(this.direktFuer)}`,
        );
        const stand = await this.store.schreibStand(this.A, 'google');
        SchreibenTests.erwarte(stand?.heuteDateien === 2 && stand.heuteBytes === 'hallo'.length + 3, `Zaehler: ${JSON.stringify(stand)}`);
        // Der Besitzer selbst mit eigenen Dogs: nur_ich zuerst, ohne Limit und ohne Zaehler.
        const selbst = await this.ablageFuer(
            this.ctx({ nutzerId: this.A, eigeneDogs: true, besitzerId: this.A, besucherSchreibenBestaetigt: true }),
        );
        SchreibenTests.erwarte(selbst?.stufe === 'nur_ich', `Besitzer selbst: ${selbst?.stufe}`);
        await selbst!.lege(SchreibenTests.datei('selbst.txt'));
        SchreibenTests.erwarte((await this.store.schreibStand(this.A, 'google'))?.heuteDateien === 2, 'Besitzer selbst hat gezaehlt');
        // Klasse nicht aus dem Paket des Plugins: keine Ablage.
        const nurPaket = new KennelAblageTor({
            verbindungen: this.verbindungen(),
            ablage: this.ablage,
            klasseErlaubt: () => false,
            log: (z) => this.log.push(z),
        });
        SchreibenTests.erwarte(
            (await this.ablageFuer(this.ctx({ ...besucher, besucherSchreibenBestaetigt: true }), nurPaket)) === null,
            'fremde Klasse bekam eine Ablage',
        );
    }

    private async limitFall(): Promise<void> {
        await this.neu();
        await this.verbinde(this.A, { stufe: 'auch_andere', limitDateien: 3, limitMb: 50 });
        const ablage = (await this.ablageFuer(this.ctx({ besitzerId: this.A, besucherSchreibenBestaetigt: true })))!;
        for (let i = 0; i < 3; i++) await ablage.lege(SchreibenTests.datei(`n-${i}.txt`));
        const vierte = await SchreibenTests.code(() => ablage.lege(SchreibenTests.datei('n-3.txt')));
        SchreibenTests.erwarte(
            vierte === 'limit_erreicht' && this.ablage.aufrufe.length === 3,
            `Anzahl: ${vierte}, ${this.ablage.aufrufe.length}`,
        );

        // MB: 1 MB je Tag — 600 KB, nochmal 600 KB zu viel, 400 KB passt noch (1000 KB <= 1024 KB).
        await this.neu();
        await this.verbinde(this.A, { stufe: 'auch_andere', limitDateien: 100, limitMb: 1 });
        const mb = (await this.ablageFuer(this.ctx({ besitzerId: this.A, besucherSchreibenBestaetigt: true })))!;
        await mb.lege(SchreibenTests.datei('a.bin', new Uint8Array(600 * 1024)));
        const zuViel = await SchreibenTests.code(() => mb.lege(SchreibenTests.datei('b.bin', new Uint8Array(600 * 1024))));
        await mb.lege(SchreibenTests.datei('c.bin', new Uint8Array(400 * 1024)));
        const stand = await this.store.schreibStand(this.A, 'google');
        SchreibenTests.erwarte(
            zuViel === 'limit_erreicht' && stand?.heuteBytes === 1000 * 1024 && stand.heuteDateien === 2,
            `MB: ${zuViel}, ${JSON.stringify(stand)}`,
        );
        // Ein gesenktes Limit wirkt ab dem naechsten Schreibvorgang (aus der Zeile, nicht vom Entscheiden).
        await this.store.setzeSchreiben(this.A, 'google', { limitDateien: 2 });
        SchreibenTests.erwarte(
            (await SchreibenTests.code(() => mb.lege(SchreibenTests.datei('d.bin', new Uint8Array(1))))) === 'limit_erreicht',
            'gesenktes Limit wirkte nicht',
        );
        // Angehoben: wieder frei.
        await this.store.setzeSchreiben(this.A, 'google', { limitDateien: 3, limitMb: 2 });
        SchreibenTests.erwarte(
            (await SchreibenTests.code(() => mb.lege(SchreibenTests.datei('e.bin', new Uint8Array(1))))) === 'ok',
            'angehoben',
        );
    }

    private async parallelFall(): Promise<void> {
        await this.neu();
        await this.verbinde(this.A, { stufe: 'auch_andere', limitDateien: 5, limitMb: 50 });
        const ablagen = await Promise.all(
            Array.from({ length: 4 }, () => this.ablageFuer(this.ctx({ besitzerId: this.A, besucherSchreibenBestaetigt: true }))),
        );
        const ergebnisse = await Promise.all(
            Array.from({ length: 20 }, (_, i) => SchreibenTests.code(() => ablagen[i % 4]!.lege(SchreibenTests.datei(`p-${i}.txt`)))),
        );
        const ok = ergebnisse.filter((e) => e === 'ok').length;
        const voll = ergebnisse.filter((e) => e === 'limit_erreicht').length;
        const stand = await this.store.schreibStand(this.A, 'google');
        SchreibenTests.erwarte(
            ok === 5 && voll === 15 && stand?.heuteDateien === 5 && this.ablage.aufrufe.length === 5,
            `Anzahl parallel: ok ${ok}, voll ${voll}, Zaehler ${stand?.heuteDateien}, Aufrufe ${this.ablage.aufrufe.length}`,
        );

        // MB parallel: 2 MB, je 300 KB → hoechstens 6 (1800 KB), nie darueber.
        await this.neu();
        await this.verbinde(this.A, { stufe: 'auch_andere', limitDateien: 1000, limitMb: 2 });
        const mb = (await this.ablageFuer(this.ctx({ besitzerId: this.A, besucherSchreibenBestaetigt: true })))!;
        const mbErgebnisse = await Promise.all(
            Array.from({ length: 12 }, (_, i) =>
                SchreibenTests.code(() => mb.lege(SchreibenTests.datei(`m-${i}.bin`, new Uint8Array(300 * 1024)))),
            ),
        );
        const mbStand = await this.store.schreibStand(this.A, 'google');
        SchreibenTests.erwarte(
            mbErgebnisse.filter((e) => e === 'ok').length === 6 && mbStand!.heuteBytes === 6 * 300 * 1024 && mbStand!.heuteBytes <= 2 * MB,
            `MB parallel: ${JSON.stringify(mbErgebnisse)} ${mbStand?.heuteBytes}`,
        );
    }

    private async tageswechselFall(): Promise<void> {
        await this.neu();
        await this.verbinde(this.A, { stufe: 'auch_andere', limitDateien: 1 });
        // 23:50 Berlin am 14.12. (22:50 UTC): voll.
        this.uhr.jetzt = new Date('2026-12-14T22:50:00Z');
        const ablage = (await this.ablageFuer(this.ctx({ besitzerId: this.A, besucherSchreibenBestaetigt: true })))!;
        await ablage.lege(SchreibenTests.datei('spaet.txt'));
        SchreibenTests.erwarte(
            (await SchreibenTests.code(() => ablage.lege(SchreibenTests.datei('zu-spaet.txt')))) === 'limit_erreicht',
            'nicht voll',
        );
        // 00:30 Berlin am 15.12. — in UTC noch der 14. (23:30): neuer Tag, wieder frei, Zaehler 1.
        this.uhr.jetzt = new Date('2026-12-14T23:30:00Z');
        SchreibenTests.erwarte(
            (await SchreibenTests.code(() => ablage.lege(SchreibenTests.datei('frueh.txt')))) === 'ok',
            'kein Reset um Mitternacht Berlin',
        );
        const stand = await this.store.schreibStand(this.A, 'google', this.uhr.jetzt);
        SchreibenTests.erwarte(stand?.tag === '2026-12-15' && stand.heuteDateien === 1, `neuer Tag: ${JSON.stringify(stand)}`);
        // Die Sicht nennt einen Zaehler von gestern als 0.
        const morgen = await this.store.schreibStand(this.A, 'google', new Date('2026-12-15T23:30:00Z'));
        SchreibenTests.erwarte(morgen?.heuteDateien === 0, `Sicht am Folgetag: ${morgen?.heuteDateien}`);
    }

    private async pruefungFall(): Promise<void> {
        await this.neu();
        await this.verbinde(this.A, { stufe: 'nur_ich' });
        const ablage = (await this.ablageFuer(this.ctx({ nutzerId: this.A, eigeneDogs: true })))!;
        const genau = await SchreibenTests.code(() => ablage.lege(SchreibenTests.datei('genau.bin', new Uint8Array(ABLAGE_MAX_BYTES))));
        const zuGross = await SchreibenTests.code(() =>
            ablage.lege(SchreibenTests.datei('gross.bin', new Uint8Array(ABLAGE_MAX_BYTES + 1))),
        );
        const textZuGross = await SchreibenTests.code(() =>
            ablage.lege(SchreibenTests.datei('gross.txt', 'ä'.repeat(ABLAGE_MAX_BYTES / 2 + 1))),
        );
        SchreibenTests.erwarte(
            genau === 'ok' && zuGross === 'zu_gross' && textZuGross === 'zu_gross',
            `25 MB: ${genau} ${zuGross} ${textZuGross}`,
        );
        const falsch: Array<[string, unknown]> = [
            ['name_ungueltig', { name: '', mimeType: 'text/plain', inhalt: 'x' }],
            ['name_ungueltig', { name: 'a/b.txt', mimeType: 'text/plain', inhalt: 'x' }],
            ['name_ungueltig', { name: '..', mimeType: 'text/plain', inhalt: 'x' }],
            ['name_ungueltig', { name: 'zeile\n.txt', mimeType: 'text/plain', inhalt: 'x' }],
            ['name_ungueltig', { name: 'x'.repeat(201), mimeType: 'text/plain', inhalt: 'x' }],
            ['typ_ungueltig', { name: 'a.txt', mimeType: 'text', inhalt: 'x' }],
            ['typ_ungueltig', { name: 'a.txt', mimeType: 'text/plain\r\nx-a: b', inhalt: 'x' }],
            ['inhalt_ungueltig', { name: 'a.txt', mimeType: 'text/plain', inhalt: { length: 1 } }],
        ];
        for (const [erwartet, datei] of falsch) {
            const code = await SchreibenTests.code(() => ablage.lege(datei as never));
            SchreibenTests.erwarte(code === erwartet, `${JSON.stringify(datei).slice(0, 60)}: ${code} statt ${erwartet}`);
        }
        SchreibenTests.erwarte(this.ablage.aufrufe.length === 1, `abgelehnte Dateien geschrieben: ${this.ablage.aufrufe.length}`);
        // Die Bytes sind eine Kopie: aendert der Dog sein Array danach, bleibt die Groesse.
        const bytes = new Uint8Array(4);
        await ablage.lege(SchreibenTests.datei('kopie.bin', bytes));
        SchreibenTests.erwarte(this.ablage.aufrufe.at(-1)!.bytes === 4, 'Kopie');
        // Ein Plugin-Fehler: nur ein sauberer Code reist weiter, nie sein Text.
        this.ablage.fehler = Object.assign(new Error('Drive sagt: Datei geheimer-name.txt (fileId 1AbCdEf) kaputt'), {
            code: 'drive_voll',
        });
        const plugin = await ablage.lege(SchreibenTests.datei('p.txt')).then(
            () => 'ok',
            (err: Error) => err.message,
        );
        SchreibenTests.erwarte(
            plugin.startsWith('drive_voll') && !plugin.includes('geheimer') && !plugin.includes('1AbCdEf'),
            `Plugin-Fehler: ${plugin}`,
        );
        this.ablage.fehler = new Error('roh <html>');
        const roh = await SchreibenTests.code(() => ablage.lege(SchreibenTests.datei('r.txt')));
        SchreibenTests.erwarte(roh === 'schreiben_fehlgeschlagen', `roher Fehler: ${roh}`);
        SchreibenTests.erwarte(JSON.stringify(ablage) === '"[ablage:nur_ich]"', `JSON der Ablage: ${JSON.stringify(ablage)}`);
    }

    private async laufEndeFall(): Promise<void> {
        await this.neu();
        await this.verbinde(this.A, { stufe: 'nur_ich' });
        const ctx = this.ctx({ nutzerId: this.A, eigeneDogs: true });
        const tor = this.tor();
        const anbieter = tor.anbieter(ctx)!;
        const ablage = (await anbieter.ablage({ dog: 'SchreibTestDog', klasse: SchreibTestDog, rechte: ['drive.file'] }))!;
        await ablage.lege(SchreibenTests.datei('vorher.txt'));
        const gehalten = this.ablage.aufrufe.at(-1)!.verbindung;
        ctx.ende.abort();
        const danach = await SchreibenTests.code(() => ablage.lege(SchreibenTests.datei('danach.txt')));
        const neueAblage = await anbieter.ablage({ dog: 'SchreibTestDog', klasse: SchreibTestDog, rechte: ['drive.file'] });
        const fetchDanach = await gehalten.fetch('https://www.googleapis.com/drive/v3/files').then(
            () => 'durchgelassen',
            (err: { code?: string }) => err.code ?? String(err),
        );
        SchreibenTests.erwarte(
            danach === 'lauf_beendet' && neueAblage === null && fetchDanach === 'lauf_beendet' && this.ablage.aufrufe.length === 1,
            `Laufende: ${danach}, ${String(neueAblage)}, ${fetchDanach}, ${this.ablage.aufrufe.length}`,
        );
        SchreibenTests.erwarte(JSON.stringify(gehalten) === '"[verbindung:google]"', 'Verbindung im JSON');
    }

    private async zuruecknahmeFall(): Promise<void> {
        await this.neu();
        await this.verbinde(this.A, { stufe: 'auch_andere' });
        await this.verbinde(this.B, { stufe: 'nur_ich' });
        const besucher = (await this.ablageFuer(this.ctx({ besitzerId: this.A, besucherSchreibenBestaetigt: true })))!;
        const eigen = (await this.ablageFuer(this.ctx({ nutzerId: this.B, eigeneDogs: true })))!;
        await this.store.setzeSchreiben(this.A, 'google', { stufe: 'nur_ich' });
        await this.store.setzeSchreiben(this.B, 'google', { stufe: 'aus' });
        const a = await SchreibenTests.code(() => besucher.lege(SchreibenTests.datei()));
        const b = await SchreibenTests.code(() => eigen.lege(SchreibenTests.datei()));
        SchreibenTests.erwarte(a === 'schreiben_aus' && b === 'schreiben_aus', `zurueckgenommen: ${a} ${b}`);
        await this.store.setzeSchreiben(this.B, 'google', { stufe: 'nur_ich' });
        await this.google.trenne(this.B);
        const weg = await SchreibenTests.code(() => eigen.lege(SchreibenTests.datei()));
        SchreibenTests.erwarte(weg === 'verbindung_fehlt' && this.ablage.aufrufe.length === 0, `getrennt: ${weg}`);
        // Xata N1: der Besucher erfaehrt den Zustand der fremden Verbindung nicht — nur „gerade nicht verfuegbar“.
        await this.store.setzeSchreiben(this.A, 'google', { stufe: 'auch_andere' });
        await this.google.trenne(this.A);
        const fremd = await SchreibenTests.code(() => besucher.lege(SchreibenTests.datei()));
        SchreibenTests.erwarte(
            fremd === 'ablage_nicht_verfuegbar' && this.ablage.aufrufe.length === 0,
            `Besucher, Besitzer getrennt: ${fremd}`,
        );
        // Neu verbunden: Stufe aus (Trennen loescht die Zeile).
        await this.verbinde(this.B);
        SchreibenTests.erwarte((await this.store.schreibStand(this.B, 'google'))?.stufe === 'aus', 'nach Trennen nicht aus');
    }

    private async schalterMcpFall(kennels: TestKennels): Promise<void> {
        await this.neu();
        const ctrl = this.deps.kennelsController;
        const deps = this.deps.toolDepsFor(this.handler());
        const tool = (name: string) => getKennelTools().find((t) => t.name === name)!;
        // Anlegen (create_kennel) setzt nie — auch nicht, wenn jemand das Feld oder den Schalter mitschickt.
        const id = `${SchreibenTests.K_SCHALTER}-mcp-${randomBytes(3).toString('hex')}`;
        const angelegt = await tool('create_kennel').handler(
            { id, name: 'Schreib-Schalter MCP', dogIds: [], besucherSchreibenVon: this.A, besucherSchreiben: true },
            this.als(this.A),
            deps,
        );
        this.angelegt.push(id);
        SchreibenTests.erwarte(!angelegt.isError, `create_kennel: ${String(angelegt.content[0]?.text)}`);
        SchreibenTests.erwarte(
            ((await ctrl.getById(id)).data as { besucherSchreibenVon?: unknown }).besucherSchreibenVon === null,
            'Anlegen hat freigegeben',
        );
        // B als Editor: darf speichern, aber nie freigeben.
        await ctrl.save({ id, editors: [this.B] });
        const fremd = await tool('update_kennel').handler({ id, besucherSchreiben: true }, this.als(this.B), deps);
        SchreibenTests.erwarte(
            !!fremd.isError && String(fremd.content[0]?.text).includes('owner_only'),
            `Editor: ${String(fremd.content[0]?.text)}`,
        );
        const editorFeld = await tool('update_kennel').handler(
            { id, description: 'vom Editor', besucherSchreibenVon: this.B },
            this.als(this.B),
            deps,
        );
        SchreibenTests.erwarte(!editorFeld.isError, `Editor speichert: ${String(editorFeld.content[0]?.text)}`);
        SchreibenTests.erwarte(
            ((await ctrl.getById(id)).data as { besucherSchreibenVon?: unknown }).besucherSchreibenVon === null,
            'Editor hat das Feld gesetzt',
        );
        const form = await tool('update_kennel').handler({ id, besucherSchreiben: 'ja' }, this.als(this.A), deps);
        SchreibenTests.erwarte(!!form.isError, 'Schalter ohne boolean angenommen');
        // Eigenes Speichern ohne Schalter setzt NICHT (anders als die Besucher-Schluessel).
        await tool('update_kennel').handler({ id, description: 'vom Besitzer' }, this.als(this.A), deps);
        SchreibenTests.erwarte(
            ((await ctrl.getById(id)).data as { besucherSchreibenVon?: unknown }).besucherSchreibenVon === null,
            'Speichern hat freigegeben',
        );
        const an = await tool('update_kennel').handler({ id, besucherSchreiben: true }, this.als(this.A), deps);
        SchreibenTests.erwarte(
            !an.isError && String(an.content[0]?.text).includes('"besucherSchreiben": true'),
            `an: ${String(an.content[0]?.text)}`,
        );
        SchreibenTests.erwarte(
            ((await ctrl.getById(id)).data as { besucherSchreibenVon?: unknown }).besucherSchreibenVon === this.A,
            'nicht freigegeben',
        );
        // Editor speichert: die Freigabe erlischt (Void, Teil 7) — er koennte sonst schreibende Dogs in den Kennel setzen.
        await tool('update_kennel').handler({ id, description: 'Editor danach' }, this.als(this.B), deps);
        SchreibenTests.erwarte(
            ((await ctrl.getById(id)).data as { besucherSchreibenVon?: unknown }).besucherSchreibenVon === null,
            'Editor-Speichern hat die Freigabe nicht geleert',
        );
        await tool('update_kennel').handler({ id, besucherSchreiben: true }, this.als(this.A), deps);
        SchreibenTests.erwarte(
            ((await ctrl.getById(id)).data as { besucherSchreibenVon?: unknown }).besucherSchreibenVon === this.A,
            'Besitzer schaltet neu',
        );
        const aus = await tool('update_kennel').handler({ id, besucherSchreiben: false }, this.als(this.A), deps);
        SchreibenTests.erwarte(!aus.isError, `aus: ${String(aus.content[0]?.text)}`);
        SchreibenTests.erwarte(
            ((await ctrl.getById(id)).data as { besucherSchreibenVon?: unknown }).besucherSchreibenVon === null,
            'nicht zurueckgenommen',
        );
        void kennels;
    }

    private restApp(handler: KennelRunHandler): express.Application {
        const registry = new ControllerRegistry();
        registry.register('nodes', this.deps.nodesController);
        registry.register('kennels', this.deps.kennelsController);
        const app = express();
        app.use(express.json());
        app.use(MiniHttp.identity());
        new KennelBundleHandler(handler, this.deps.kennelsController, this.deps.nodesStore, this.baseDogs).registerRoutes(app);
        new ConfigRouteHandler(registry, this.deps.kennelsStore).registerRoutes(app, '/api');
        return app;
    }

    private async schalterRestFall(kennels: TestKennels): Promise<void> {
        await this.neu();
        const ctrl = this.deps.kennelsController;
        const feld = async (id: string) =>
            ((await ctrl.getById(id)).data as { besucherSchreibenVon?: unknown } | undefined)?.besucherSchreibenVon;
        const server = await MiniHttp.start(this.restApp(this.handler()));
        try {
            const als = (id: string) => ({ [MiniHttp.USER]: id, accept: 'application/json' });
            const id = `${SchreibenTests.K_SCHALTER}-rest-${randomBytes(3).toString('hex')}`;
            const neu = await server.request('POST', '/api/kennels', als(this.A), {
                id,
                name: 'Schreib-Schalter REST',
                dogIds: [],
                besucherSchreibenVon: this.A,
                besucherSchreiben: true,
            });
            this.angelegt.push(id);
            SchreibenTests.erwarte(neu.status === 200, `POST: ${neu.status} ${neu.body}`);
            SchreibenTests.erwarte((await feld(id)) === null, 'POST hat freigegeben');
            await ctrl.save({ id, editors: [this.B] });
            const editor = await server.request('PUT', `/api/kennels/${id}`, als(this.B), { besucherSchreiben: true });
            SchreibenTests.erwarte(editor.status === 403 && (await feld(id)) === null, `Editor PUT: ${editor.status}`);
            const feldDirekt = await server.request('PUT', `/api/kennels/${id}`, als(this.A), {
                description: 'x',
                besucherSchreibenVon: this.A,
            });
            SchreibenTests.erwarte(feldDirekt.status === 200 && (await feld(id)) === null, `Feld direkt: ${feldDirekt.status}`);
            const form = await server.request('PUT', `/api/kennels/${id}`, als(this.A), { besucherSchreiben: 'ja' });
            SchreibenTests.erwarte(form.status === 400, `Form: ${form.status}`);
            const an = await server.request('PUT', `/api/kennels/${id}`, als(this.A), { besucherSchreiben: true });
            SchreibenTests.erwarte(an.status === 200 && (await feld(id)) === this.A, `an: ${an.status} ${an.body}`);
            // Editor speichert per REST: die Freigabe erlischt (Void, Teil 7); der Besitzer schaltet neu.
            const editorSpeichert = await server.request('PUT', `/api/kennels/${id}`, als(this.B), { description: 'vom Editor' });
            SchreibenTests.erwarte(
                editorSpeichert.status === 200 && (await feld(id)) === null,
                `Editor-Speichern: ${editorSpeichert.status} ${String(await feld(id))}`,
            );
            const wieder = await server.request('PUT', `/api/kennels/${id}`, als(this.A), { besucherSchreiben: true });
            SchreibenTests.erwarte(wieder.status === 200 && (await feld(id)) === this.A, `wieder an: ${wieder.status}`);
            const aus = await server.request('PUT', `/api/kennels/${id}`, als(this.A), { besucherSchreiben: false });
            SchreibenTests.erwarte(aus.status === 200 && (await feld(id)) === null, `aus: ${aus.status}`);

            // Import: legt immer ohne Freigabe an, auch wenn das Bundle sie mitbringt.
            const importId = `${SchreibenTests.K_SCHALTER}-imp-${randomBytes(3).toString('hex')}`;
            const imp = await server.request('POST', '/api/kennels/import', als(this.A), {
                importTarget: { kennelId: importId, name: 'Schreib-Import' },
                kennel: { dogIds: [], besucherSchreibenVon: this.A, besucherSchreiben: true },
                dogs: [],
            });
            this.angelegt.push(importId);
            SchreibenTests.erwarte(imp.status === 200 || imp.status === 201, `Import: ${imp.status} ${imp.body}`);
            SchreibenTests.erwarte((await feld(importId)) === null, `Import hat freigegeben: ${String(await feld(importId))}`);
        } finally {
            await server.close();
        }
        void kennels;
    }

    /**
     * M2: die ID eines System-Kennels (hier eine Test-ID, die der Test sperrt) legt niemand an — an jeder Tuer, ohne
     * Gross/Klein. Gegenprobe ohne Sperre (kein Plugin): dieselbe ID geht.
     */
    private async systemIdTuerenFall(): Promise<void> {
        const ctrl = this.deps.kennelsController;
        const sysId = `${SchreibenTests.K_SCHALTER}-sys-${randomBytes(3).toString('hex')}`;
        const als = (id: string) => ({ [MiniHttp.USER]: id, accept: 'application/json' });
        const server = await MiniHttp.start(this.restApp(this.handler()));
        ctrl.reserviereSystemIds([sysId]);
        try {
            const rest = await server.request('POST', '/api/kennels', als(this.A), { id: sysId.toUpperCase(), name: 'Squat', dogIds: [] });
            SchreibenTests.erwarte(
                rest.status === 409 && JSON.parse(rest.body).error === 'id_reserved',
                `REST POST: ${rest.status} ${rest.body}`,
            );
            const imp = await server.request('POST', '/api/kennels/import', als(this.A), {
                importTarget: { kennelId: sysId, name: 'Squat-Import' },
                kennel: { dogIds: [] },
                dogs: [],
            });
            SchreibenTests.erwarte(imp.status === 409 && JSON.parse(imp.body).error === 'id_reserved', `Import: ${imp.status} ${imp.body}`);
            const deps = this.deps.toolDepsFor(this.handler());
            const vorher = (await this.deps.nodesStore.findByType('SerializedDog')).length;
            const bau = await getKennelTools()
                .find((t) => t.name === 'build_kennel')!
                .handler({ id: sysId, dogs: [{ displayName: 'Squat-Dog', tsCode: 'return 1;' }], refresh: false }, this.als(this.A), deps);
            const nachher = (await this.deps.nodesStore.findByType('SerializedDog')).length;
            SchreibenTests.erwarte(
                !!bau.isError && String(bau.content[0]?.text).includes('System-Kennel') && nachher === vorher,
                `build_kennel: ${String(bau.content[0]?.text)} (Dogs ${vorher} → ${nachher})`,
            );
            SchreibenTests.erwarte(!(await ctrl.getById(sysId)).ok, 'Kennel trotz Sperre angelegt');
        } finally {
            ctrl.reserviereSystemIds([]);
        }
        try {
            const frei = await server.request('POST', '/api/kennels', als(this.A), { id: sysId, name: 'Ohne Sperre', dogIds: [] });
            this.angelegt.push(sysId);
            SchreibenTests.erwarte(frei.status === 200, `ohne Sperre: ${frei.status} ${frei.body}`);
        } finally {
            await server.close();
        }
    }

    private async uebertragungFall(kennels: TestKennels): Promise<void> {
        await this.neu();
        const ctrl = this.deps.kennelsController;
        const id = `${SchreibenTests.K_SCHALTER}-ueb-${randomBytes(3).toString('hex')}`;
        const erste = await kennels.kennel({ id, dogIds: [], visibility: 'public', ownerId: this.A, besucherSchreibenVon: this.A });
        await ctrl.save({ id, ownerId: this.C });
        const kopf = (await ctrl.getById(id)).data as { ownerId?: unknown; besucherSchreibenVon?: unknown };
        SchreibenTests.erwarte(
            kopf.ownerId === this.C && kopf.besucherSchreibenVon === null,
            `nach Uebertragung: ${String(kopf.besucherSchreibenVon)}`,
        );
        await ctrl.save({ id: erste.versionId, description: 'ueber die alte GUID' });
        const nachAlt = (await ctrl.getById(id)).data as { besucherSchreibenVon?: unknown };
        SchreibenTests.erwarte(nachAlt.besucherSchreibenVon === null, `alte GUID: ${String(nachAlt.besucherSchreibenVon)}`);
    }

    /** Teil 5: `kennelOrdnerVon` wie `besucherSchreibenVon` — nur der Besitzer schaltet, Editor-Speichern behaelt, Uebertragung leert. */
    private async kennelOrdnerFall(): Promise<void> {
        await this.neu();
        const ctrl = this.deps.kennelsController;
        const deps = this.deps.toolDepsFor(this.handler());
        const tool = (name: string) => getKennelTools().find((t) => t.name === name)!;
        const feld = async (id: string) => ((await ctrl.getById(id)).data as { kennelOrdnerVon?: unknown } | undefined)?.kennelOrdnerVon;
        const id = `${SchreibenTests.K_SCHALTER}-ordner-${randomBytes(3).toString('hex')}`;
        // Anlegen setzt nie, auch nicht mit Feld oder Schalter im Aufruf.
        const angelegt = await tool('create_kennel').handler(
            { id, name: 'Ordner-Schalter', dogIds: [], kennelOrdnerVon: this.A, kennelOrdnerLesen: true },
            this.als(this.A),
            deps,
        );
        this.angelegt.push(id);
        SchreibenTests.erwarte(!angelegt.isError && (await feld(id)) === null, `Anlegen: ${String(angelegt.content[0]?.text)}`);
        await ctrl.save({ id, editors: [this.B] });
        // MCP: der Editor schaltet nie, auch nicht ueber das Feld; Besitzer-Speichern ohne Schalter setzt nie.
        const fremd = await tool('update_kennel').handler({ id, kennelOrdnerLesen: true }, this.als(this.B), deps);
        SchreibenTests.erwarte(!!fremd.isError && String(fremd.content[0]?.text).includes('owner_only'), 'Editor schaltet (MCP)');
        await tool('update_kennel').handler({ id, description: 'Editor', kennelOrdnerVon: this.B }, this.als(this.B), deps);
        await tool('update_kennel').handler({ id, description: 'Besitzer' }, this.als(this.A), deps);
        SchreibenTests.erwarte((await feld(id)) === null, 'Feld direkt oder Speichern hat freigegeben');
        const form = await tool('update_kennel').handler({ id, kennelOrdnerLesen: 'ja' }, this.als(this.A), deps);
        SchreibenTests.erwarte(!!form.isError, 'Schalter ohne boolean angenommen');
        // "true" als Text wirkt ueber die zentrale Umwandlung des Dispatchers.
        const schema = tool('update_kennel').inputSchema;
        const text = SchalterArgumente.normalisiere(schema, { id, kennelOrdnerLesen: 'true' });
        const an = await tool('update_kennel').handler(text as Record<string, unknown>, this.als(this.A), deps);
        SchreibenTests.erwarte(
            !an.isError && String(an.content[0]?.text).includes('"kennelOrdnerLesen": true') && (await feld(id)) === this.A,
            `an: ${String(an.content[0]?.text)}`,
        );
        // Ein Editor-Speichern behaelt die Freigabe (anders als besucherSchreibenVon und die Besitz-Bestaetigung).
        await tool('update_kennel').handler({ id, description: 'Editor danach' }, this.als(this.B), deps);
        SchreibenTests.erwarte((await feld(id)) === this.A, `Editor-Speichern (MCP): ${String(await feld(id))}`);
        // REST: dieselben Regeln.
        const server = await MiniHttp.start(this.restApp(this.handler()));
        try {
            const als = (u: string) => ({ [MiniHttp.USER]: u, accept: 'application/json' });
            const editor = await server.request('PUT', `/api/kennels/${id}`, als(this.B), { kennelOrdnerLesen: false });
            SchreibenTests.erwarte(editor.status === 403 && (await feld(id)) === this.A, `Editor PUT: ${editor.status}`);
            const speichert = await server.request('PUT', `/api/kennels/${id}`, als(this.B), {
                description: 'REST-Editor',
                kennelOrdnerVon: this.B,
            });
            SchreibenTests.erwarte(
                speichert.status === 200 && (await feld(id)) === this.A,
                `Editor-Speichern (REST): ${String(await feld(id))}`,
            );
            const form = await server.request('PUT', `/api/kennels/${id}`, als(this.A), { kennelOrdnerLesen: 'ja' });
            SchreibenTests.erwarte(form.status === 400, `Form: ${form.status}`);
            const aus = await server.request('PUT', `/api/kennels/${id}`, als(this.A), { kennelOrdnerLesen: false });
            SchreibenTests.erwarte(aus.status === 200 && (await feld(id)) === null, `aus: ${aus.status}`);
            const wieder = await server.request('PUT', `/api/kennels/${id}`, als(this.A), { kennelOrdnerLesen: true });
            SchreibenTests.erwarte(wieder.status === 200 && (await feld(id)) === this.A, `wieder an: ${wieder.status}`);
            // POST und Import legen nie mit Freigabe an.
            const postId = `${id}-post`;
            const post = await server.request('POST', '/api/kennels', als(this.A), {
                id: postId,
                name: 'Ordner POST',
                dogIds: [],
                kennelOrdnerVon: this.A,
                kennelOrdnerLesen: true,
            });
            this.angelegt.push(postId);
            SchreibenTests.erwarte(
                post.status === 200 && (await feld(postId)) === null,
                `POST: ${post.status} ${String(await feld(postId))}`,
            );
            const importId = `${id}-imp`;
            const imp = await server.request('POST', '/api/kennels/import', als(this.A), {
                importTarget: { kennelId: importId, name: 'Ordner-Import' },
                kennel: { dogIds: [], kennelOrdnerVon: this.A, kennelOrdnerLesen: true },
                dogs: [],
            });
            this.angelegt.push(importId);
            SchreibenTests.erwarte(
                (imp.status === 200 || imp.status === 201) && (await feld(importId)) === null,
                `Import: ${imp.status} ${String(await feld(importId))}`,
            );
        } finally {
            await server.close();
        }
        // Uebertragung leert; die alte GUID holt sie nicht zurueck.
        const kopfVorher = (await ctrl.getById(id)).data as { id?: string };
        await ctrl.save({ id, ownerId: this.C });
        SchreibenTests.erwarte((await feld(id)) === null, `nach Uebertragung: ${String(await feld(id))}`);
        await ctrl.save({ id: kopfVorher.id as string, description: 'ueber die alte GUID' });
        SchreibenTests.erwarte((await feld(id)) === null, `alte GUID: ${String(await feld(id))}`);
    }

    private handler(): KennelRunHandler {
        const handler = new KennelRunHandler({
            kennelsController: this.deps.kennelsController,
            nodesStore: this.deps.nodesStore,
            baseDogsMap: this.baseDogs,
            callCounter: new KennelCallCounter(SchreibenTests.NO_STATS, { flushIntervalMs: 0 }),
        });
        const tor = this.tor();
        handler.useLaufErweiterungen({ ablage: (ctx) => tor.anbieter(ctx) });
        return handler;
    }

    private async lauf(id: string, ctx: VmGlobalCapabilityContext): Promise<Record<string, unknown>> {
        const handler = this.handler();
        const config: IKennelConfig | null = await handler.loadKennelConfig(id);
        if (!config) throw new Error(`Kennel ${id} nicht geladen`);
        const waves = await handler.runKennel(config, {}, undefined, ctx, undefined, { source: 'api-run' });
        const outcome = LeadOutcome.of(waves, config.dogIds?.[0]);
        if (outcome.status !== 'ok') throw new Error(`Lauf ${id}: ${outcome.status} ${String(outcome.error ?? '')}`);
        return outcome.result as Record<string, unknown>;
    }

    private async laufFall(kennels: TestKennels): Promise<void> {
        await this.neu();
        const ctrl = this.deps.kennelsController;
        await this.verbinde(this.A, { stufe: 'auch_andere' });
        const erste = await kennels.kennel({
            id: SchreibenTests.K_LAUF,
            dogIds: ['base:SchreibTestDog'],
            visibility: 'public',
            ownerId: this.A,
            besucherSchreibenVon: this.A,
        });
        await ctrl.save({ id: SchreibenTests.K_LAUF, description: 'zweite Version' });
        const anonym = await this.lauf(SchreibenTests.K_LAUF, { userId: null, isSuperUser: false });
        SchreibenTests.erwarte(anonym.ablage === 'auch_andere' && anonym.name === 'gaestebuch.txt', `anonym: ${JSON.stringify(anonym)}`);
        SchreibenTests.erwarte(
            this.ablage.aufrufe.at(-1)?.kennelId === SchreibenTests.K_LAUF && this.direktFuer.at(-1) === this.A,
            `Ordner/Drive: ${this.ablage.aufrufe.at(-1)?.kennelId} ${this.direktFuer.at(-1)}`,
        );
        // Alte Version (?version=): kein Schreiben fuer Besucher.
        const alt = await this.lauf(erste.versionId, { userId: this.B, isSuperUser: false });
        SchreibenTests.erwarte(alt.ablage === null, `alte Version: ${JSON.stringify(alt)}`);
        // Der Besitzer selbst (nur Base-Dogs, eigene Dogs): nur_ich zuerst.
        const besitzer = await this.lauf(SchreibenTests.K_LAUF, { userId: this.A, isSuperUser: false });
        SchreibenTests.erwarte(besitzer.ablage === 'nur_ich', `Besitzer: ${JSON.stringify(besitzer)}`);
        // Uebertragung an C (C hat auch_andere): leer, bis C selbst freigibt.
        await this.verbinde(this.C, { stufe: 'auch_andere' });
        await ctrl.save({ id: SchreibenTests.K_LAUF, ownerId: this.C });
        const nachUebertragung = await this.lauf(SchreibenTests.K_LAUF, { userId: null, isSuperUser: false });
        SchreibenTests.erwarte(nachUebertragung.ablage === null, `nach Uebertragung: ${JSON.stringify(nachUebertragung)}`);
        // Ein fremdes besucherSchreibenVon (nicht der Besitzer) gilt nie.
        await ctrl.save({ id: SchreibenTests.K_LAUF, besucherSchreibenVon: this.A });
        const fremd = await this.lauf(SchreibenTests.K_LAUF, { userId: null, isSuperUser: false });
        SchreibenTests.erwarte(fremd.ablage === null, `fremde Freigabe: ${JSON.stringify(fremd)}`);
        // B1: C speichert selbst (der Eingang setzt dabei die Besitz-Bestaetigung) — erst dann ist der Kennel seiner.
        await ctrl.save({ id: SchreibenTests.K_LAUF, besucherSchreibenVon: this.C, besitzBestaetigtVon: this.C });
        const vonC = await this.lauf(SchreibenTests.K_LAUF, { userId: null, isSuperUser: false });
        SchreibenTests.erwarte(
            vonC.ablage === 'auch_andere' && this.direktFuer.at(-1) === this.C,
            `Freigabe von C: ${JSON.stringify(vonC)}`,
        );
    }

    /**
     * M1 ueber den echten Lauf: Kennel von A (Freigabe fuer Besucher, A auf auch_andere) mit dem Schreib-Dog als Lead und
     * einem Sandbox-Dog daneben. Gehoert der Sandbox-Dog B (oeffentlich, laeuft also im Kennel), schreibt kein Besucher —
     * B koennte seinen Dog nach der Freigabe aendern. Gehoert er A, schreibt der Besucher ins Drive von A.
     */
    private async besitzerDogsFall(kennels: TestKennels): Promise<void> {
        await this.neu();
        const ctrl = this.deps.kennelsController;
        await this.verbinde(this.A, { stufe: 'auch_andere' });
        const fremd = await kennels.codeDog('Schreib fremder Dog', 'return 1;', { visibility: 'public', ownerId: this.B });
        const eigen = await kennels.codeDog('Schreib eigener Dog', 'return 2;', { visibility: 'public', ownerId: this.A });
        await kennels.kennel({
            id: SchreibenTests.K_FREMD,
            dogIds: ['base:SchreibTestDog', fremd.lineageId],
            visibility: 'public',
            ownerId: this.A,
            besucherSchreibenVon: this.A,
        });
        const mitFremdem = await this.lauf(SchreibenTests.K_FREMD, { userId: null, isSuperUser: false });
        const besucherB = await this.lauf(SchreibenTests.K_FREMD, { userId: this.B, isSuperUser: false });
        SchreibenTests.erwarte(
            mitFremdem.ablage === null && besucherB.ablage === null && this.ablage.aufrufe.length === 0,
            `fremder Dog: anonym ${JSON.stringify(mitFremdem)}, B ${JSON.stringify(besucherB)}, ${this.ablage.aufrufe.length} geschrieben`,
        );
        // Gegenprobe: derselbe Kennel mit einem Dog des Besitzers — die Freigabe bleibt (Speichern durch den Besitzer).
        await ctrl.save({ id: SchreibenTests.K_FREMD, dogIds: ['base:SchreibTestDog', eigen.lineageId], besucherSchreibenVon: this.A });
        const mitEigenem = await this.lauf(SchreibenTests.K_FREMD, { userId: null, isSuperUser: false });
        SchreibenTests.erwarte(
            mitEigenem.ablage === 'auch_andere' && this.direktFuer.at(-1) === this.A && this.ablage.aufrufe.length === 1,
            `eigene Dogs: ${JSON.stringify(mitEigenem)}`,
        );
    }

    private async restVerbindungFall(): Promise<void> {
        await this.neu();
        const katalog = AnmeldungsKatalog.ausBaseDogs([], () => null);
        const keyStore = new KeyStoreService(this.prisma, this.keyring);
        const app = express();
        app.use(express.json());
        app.use(MiniHttp.identity());
        new VerbindungenRouteHandler(katalog, keyStore, this.google, new SameOriginGuard(() => 'http://slopdogs.test')).registerRoutes(app);
        const server = await MiniHttp.start(app);
        try {
            const a = { [MiniHttp.USER]: this.A };
            const anonym = await server.request('GET', '/api/verbindungen/google');
            const anonymPut = await server.request('PUT', '/api/verbindungen/google', {}, { schreibStufe: 'nur_ich' });
            SchreibenTests.erwarte(anonym.status === 401 && anonymPut.status === 401, `anonym: ${anonym.status} ${anonymPut.status}`);
            const ohne = await server.request('GET', '/api/verbindungen/google', a);
            SchreibenTests.erwarte(ohne.status === 200 && JSON.parse(ohne.body).verbunden === false, `ohne Verbindung: ${ohne.body}`);
            const ohnePut = await server.request('PUT', '/api/verbindungen/google', a, { schreibStufe: 'nur_ich' });
            SchreibenTests.erwarte(ohnePut.status === 409, `PUT ohne Verbindung: ${ohnePut.status}`);
            await this.verbinde(this.A);
            const leer = JSON.parse((await server.request('GET', '/api/verbindungen/google', a)).body) as Record<string, unknown>;
            SchreibenTests.erwarte(
                leer.schreibStufe === 'aus' && leer.schreibLimitDateien === 50 && leer.schreibLimitMb === 50,
                `Standard: ${JSON.stringify(leer)}`,
            );
            const fremdeSeite = await server.request(
                'PUT',
                '/api/verbindungen/google',
                { ...a, origin: 'https://evil.example' },
                { schreibStufe: 'auch_andere' },
            );
            SchreibenTests.erwarte(fremdeSeite.status === 403, `fremde Seite: ${fremdeSeite.status}`);
            for (const body of [
                { schreibStufe: 'alle' },
                { schreibLimitDateien: 0 },
                { schreibLimitDateien: 1001 },
                { schreibLimitMb: 1025 },
                { schreibLimitMb: 1.5 },
                { schreibLimitMb: '5' },
                {},
            ]) {
                const r = await server.request('PUT', '/api/verbindungen/google', a, body);
                SchreibenTests.erwarte(r.status === 400, `${JSON.stringify(body)}: ${r.status}`);
            }
            const gesetzt = await server.request(
                'PUT',
                '/api/verbindungen/google',
                { ...a, 'sec-fetch-site': 'same-origin' },
                {
                    schreibStufe: 'auch_andere',
                    schreibLimitDateien: 1000,
                    schreibLimitMb: 1024,
                },
            );
            const g = JSON.parse(gesetzt.body) as Record<string, unknown>;
            SchreibenTests.erwarte(
                gesetzt.status === 200 && g.schreibStufe === 'auch_andere' && g.schreibLimitDateien === 1000 && g.schreibLimitMb === 1024,
                `PUT: ${gesetzt.status} ${gesetzt.body}`,
            );
            SchreibenTests.erwarte(!gesetzt.body.includes('rt-') && !gesetzt.body.includes('ciphertext'), 'Token in der Antwort');
            // Neu-Verbinden: Stufe und Zaehler bleiben.
            await this.store.zaehleSchreiben(this.A, 'google', 10);
            await this.verbinde(this.A);
            const danach = await this.store.schreibStand(this.A, 'google');
            SchreibenTests.erwarte(
                danach?.stufe === 'auch_andere' && danach.limitDateien === 1000 && danach.heuteDateien === 1,
                `nach Neu-Verbinden: ${JSON.stringify(danach)}`,
            );
            // B sieht und aendert nur seine eigene (keine): As Stufe bleibt.
            await server.request('PUT', '/api/verbindungen/google', { [MiniHttp.USER]: this.B }, { schreibStufe: 'aus' });
            SchreibenTests.erwarte((await this.store.schreibStand(this.A, 'google'))?.stufe === 'auch_andere', 'B hat As Stufe geaendert');
        } finally {
            await server.close();
        }
    }

    private async mcpVerbindungFall(): Promise<void> {
        await this.neu();
        const katalog = AnmeldungsKatalog.ausBaseDogs([], () => null);
        const deps = {
            ...this.deps.toolDepsFor(this.handler()),
            keyStore: new KeyStoreService(this.prisma, this.keyring),
            anmeldungen: { katalog, google: this.google },
        } as unknown as ToolDeps;
        const tool = (name: string) => getKeyTools().find((t) => t.name === name)!;
        const text = async (name: string, args: Record<string, unknown>, ctx: AuthCtx) => {
            const res = await tool(name).handler(args, ctx, deps);
            return { t: String(res.content[0]?.text ?? ''), fehler: !!res.isError };
        };
        const anonym = await text('set_verbindung_schreiben', { schreibStufe: 'nur_ich' }, this.als(null));
        const ohne = await text('set_verbindung_schreiben', { schreibStufe: 'nur_ich' }, this.als(this.A));
        SchreibenTests.erwarte(anonym.fehler && ohne.fehler && ohne.t.includes('nicht_verbunden'), `ohne: ${anonym.t} / ${ohne.t}`);
        await this.verbinde(this.A);
        const falsch = await text('set_verbindung_schreiben', { schreibLimitMb: 0 }, this.als(this.A));
        SchreibenTests.erwarte(falsch.fehler && falsch.t.includes('schreiben_ungueltig'), `falsch: ${falsch.t}`);
        const gesetzt = await text(
            'set_verbindung_schreiben',
            { schreibStufe: 'auch_andere', schreibLimitDateien: 7, schreibLimitMb: 3 },
            this.als(this.A),
        );
        SchreibenTests.erwarte(!gesetzt.fehler && gesetzt.t.includes('"schreibStufe": "auch_andere"'), `gesetzt: ${gesetzt.t}`);
        await this.store.zaehleSchreiben(this.A, 'google', MB / 2);
        const liste = JSON.parse((await text('list_keys', {}, this.als(this.A))).t) as {
            verbindungen: { google: Record<string, unknown> };
        };
        const g = liste.verbindungen.google;
        SchreibenTests.erwarte(
            g.schreibStufe === 'auch_andere' &&
                g.schreibLimitDateien === 7 &&
                g.schreibLimitMb === 3 &&
                g.schreibHeuteDateien === 1 &&
                g.schreibHeuteMb === 0.5 &&
                typeof g.schreibFolge === 'string',
            `list_keys: ${JSON.stringify(g)}`,
        );
        // Ohne Verbindung keine Schreib-Felder.
        const ohneListe = JSON.parse((await text('list_keys', {}, this.als(this.B))).t) as {
            verbindungen: { google: Record<string, unknown> };
        };
        SchreibenTests.erwarte(!('schreibStufe' in ohneListe.verbindungen.google), 'Schreib-Felder ohne Verbindung');
    }

    private async logFall(): Promise<void> {
        const zeilen = this.log.filter((z) => z.startsWith('[ablage] '));
        SchreibenTests.erwarte(zeilen.length >= 40, `nur ${zeilen.length} Logzeilen`);
        const muster =
            /^\[ablage\] kennel=\S+ von=\S+ drive=\S+ stufe=(nur_ich|auch_andere) bytes=(\d+|-) nameLaenge=\d+ ergebnis=[a-z_]+$/;
        const falsch = zeilen.filter((z) => !muster.test(z));
        SchreibenTests.erwarte(falsch.length === 0, `Logzeilen ohne Muster: ${falsch.slice(0, 2).join(' | ')}`);
        for (const verboten of [
            'gaestebuch',
            'notiz',
            'geheimer',
            'von-anonym',
            'hallo',
            'Eintrag',
            '1AbCdEf',
            'rt-',
            '@example.test',
            'Bearer',
        ]) {
            const treffer = zeilen.find((z) => z.includes(verboten));
            SchreibenTests.erwarte(!treffer, `Log enthaelt ${verboten}: ${treffer}`);
        }
        SchreibenTests.erwarte(
            zeilen.some((z) => z.includes('von=anonym') && z.includes(`drive=${this.A}`) && z.includes('ergebnis=ok')),
            'anonym nicht geloggt',
        );
        SchreibenTests.erwarte(
            zeilen.some((z) => z.includes('ergebnis=limit_erreicht')),
            'Limit nicht geloggt',
        );
        SchreibenTests.erwarte(
            zeilen.some((z) => z.includes('ergebnis=zu_gross')),
            'zu_gross nicht geloggt',
        );
        // Ohne eigenes `log` schreibt das Tor ueber console.log.
        const original = console.log;
        const gesehen: string[] = [];
        console.log = (...args: unknown[]) => void gesehen.push(args.map(String).join(' '));
        try {
            await this.verbinde(this.A, { stufe: 'nur_ich' });
            const tor = new KennelAblageTor({ verbindungen: this.verbindungen(), ablage: this.ablage });
            const ablage = (await this.ablageFuer(this.ctx({ nutzerId: this.A, eigeneDogs: true }), tor))!;
            await ablage.lege(SchreibenTests.datei('konsole.txt'));
        } finally {
            console.log = original;
        }
        SchreibenTests.erwarte(
            gesehen.length === 1 && muster.test(gesehen[0]) && !gesehen[0].includes('konsole'),
            `console.log: ${gesehen.join(' | ')}`,
        );
    }
}
