// Die Config entscheidet, welche Base-Dogs drin sind: ohne dogs-drive startet der Server voll, nur ohne Dateien.
// Ein Kindprozess bootet mit ohneDrive.config.ts (zwei Base-Dogs, kein Drive) und meldet, was er sah; hier wird
// geprueft: kein Plugin `dateien` — keine Dateiwege, kein /f/-Sonderweg, kein /k/datei, keine dateien_*-Werkzeuge, Files-Tab-Schalter
// und Dateitexte fehlen, der Rest antwortet, und dogs-drive steht nicht im require.cache. Dazu die Gegenprobe im laufenden
// Prozess (mit Drive-Dog): PluginRegistry findet das Plugin nur an Klassen aus einem Paket der Config.
import { spawnSync } from 'child_process';
import path from 'path';
import type { TestResultSink } from '../packageCandidates';
import { PluginRegistry } from '../../../services/plugins/PluginRegistry';
import { BaseDogPacks } from '../../../services/BaseDogPacks';

type KindErgebnis = {
    funktionen: { dateien?: boolean } | null;
    dateien: number;
    hochladen: number;
    hochladenHandler: boolean;
    f: number;
    fHandler: boolean;
    kDatei: number;
    kDateiText: string;
    kDateiKennelDa: boolean;
    kDateiKennelVomKind: boolean;
    pluginRouten: boolean;
    openapi: number;
    openapiDateien: boolean;
    readme: number;
    readmeDateien: boolean;
    kennels: number;
    tools: number;
    toolsDateien: boolean;
    toolsListe: boolean;
    pakete: string[];
    paketeCode: string[];
};

export class OhneDriveTests {
    private static readonly WURZEL = path.join(__dirname, '..', '..', '..');
    private static readonly KIND_FRIST_MS = 240_000;

    constructor(
        private readonly addResult: TestResultSink,
        private readonly baseDogsMap: Map<string, unknown>,
    ) {}

    async run(): Promise<void> {
        this.gegenprobe();
        const kind = this.starteKind();
        if (!kind.ok) {
            this.addResult('Ohne Drive: Server startet mit einer Config ohne dogs-drive', false, kind.fehler);
            return;
        }
        const e = kind.ergebnis;
        this.addResult('Ohne Drive: Server startet mit einer Config ohne dogs-drive', true);
        this.pruefe('Ohne Drive: dogs-drive nie geladen (require.cache)', !e.pakete.includes('slopdogs-dogs-drive'), e.pakete);
        this.pruefe(
            'Ohne Drive: Code nur aus den Base-Dog-Paketen der Config (sonst nur Env-Kataloge)',
            e.paketeCode.join(',') === 'slopdogs-dogs-sun,slopdogs-dogs-talking',
            e.paketeCode,
        );
        this.pruefe(
            'Ohne Drive: /api/dateien 404, Upload-Weg nicht montiert',
            e.dateien === 404 && e.hochladen === 404 && !e.hochladenHandler,
            [e.dateien, e.hochladen, e.hochladenHandler],
        );
        this.pruefe('Ohne Drive: /f/ ohne Sonderweg (404 wie jede unbekannte Adresse)', e.f === 404 && !e.fHandler, [e.f, e.fHandler]);
        this.pruefe('Ohne Drive: kein System-Kennel datei angelegt', !e.kDateiKennelVomKind, e.kDateiKennelDa);
        // Ohne Kennel 404. Steht er aus dem Elternprozess (mit Plugin) in der geteilten Test-DB, fehlt hier sein Lead-Base-Dog:
        // auch dann 404 (Punkt 7: `dog_unavailable`, nie 500 „Nothing to harvest“), keine Datei.
        this.pruefe(
            'Ohne Drive: /k/datei liefert nichts aus (404 ohne Kennel; mit Kennel 404 dog_unavailable)',
            e.kDatei === 404 && (!e.kDateiKennelDa || /dog_unavailable|kennel_not_found/.test(e.kDateiText)),
            [e.kDatei, e.kDateiKennelDa, e.kDateiText.slice(0, 200)],
        );
        this.pruefe('Ohne Drive: keine Plugin-Routen im Express-Stack', !e.pluginRouten, e.pluginRouten);
        this.pruefe('Ohne Drive: tools/list ohne dateien_*, Rest da', e.tools === 200 && e.toolsListe && !e.toolsDateien, e);
        this.pruefe('Ohne Drive: /actions/openapi.json ohne dateien_*', e.openapi === 200 && !e.openapiDateien, e.openapi);
        this.pruefe('Ohne Drive: /api/health meldet dateien: false (Files-Tab aus)', e.funktionen?.dateien === false, e.funktionen);
        this.pruefe('Ohne Drive: README ohne Dateiabschnitt', e.readme === 200 && !e.readmeDateien, e.readme);
        this.pruefe('Ohne Drive: der Rest laeuft (/api/kennels 200)', e.kennels === 200, e.kennels);
    }

    /**
     * Mit Drive-Dog (laufende Config): das Plugin `dateien` wird gefunden; ohne passende Klassen keins; ein Nachbau ohne
     * Paket zaehlt nicht; zwei Plugins gleichen Namens — das erste gilt, mit Warnung; Texte verlieren nur ihren Abschnitt.
     * Nur `PluginRegistry.finde` (ohne Erzeugen): die Gegenprobe startet keinen Dienst.
     */
    private gegenprobe(): void {
        const packs = BaseDogPacks.fromLoadedModules();
        const paketVon = (dog: unknown) => packs.packageOf(dog);
        const still = () => undefined;
        const mit = PluginRegistry.finde(this.baseDogsMap.values(), paketVon, still);
        const echt = mit.find((f) => f.plugin.name === 'dateien');
        this.pruefe(
            'Ohne Drive: Gegenprobe — laufende Config hat das Plugin dateien',
            !!echt,
            mit.map((f) => f.plugin.name),
        );
        const fremd = [class Leer {}, { constructor: { plugin: { version: 2, name: 'dateien', erzeuge: () => ({}) } } }];
        this.pruefe('Ohne Drive: kein Plugin ohne passende Klasse', PluginRegistry.finde(fremd, paketVon, still).length === 0, null);
        // Haertung: eine Klasse mit demselben Plugin, aber ohne Paket der Config (Nachbau), zaehlt nicht.
        const Nachbau = {
            DriveDateienRetriever: class {
                static plugin = echt?.plugin;
            },
        }.DriveDateienRetriever;
        this.pruefe(
            'Ohne Drive: Nachbau ohne Paket registriert kein Plugin',
            !!echt && PluginRegistry.finde([Nachbau], paketVon, still).length === 0,
            null,
        );
        // Zwei Plugins gleichen Namens aus zwei Paketen: das erste gilt, mit Warnung.
        const Zweit = {
            Zweit: class {
                static plugin = { version: 1, name: 'dateien', erzeuge: () => ({}) };
            },
        }.Zweit;
        const warnungen: string[] = [];
        const beide = echt
            ? PluginRegistry.finde(
                  [echt.klasse, Zweit],
                  (dog) => (dog === Zweit ? { name: '@andere/slopdogs-dogs-x' } : paketVon(dog)),
                  (t) => void warnungen.push(t),
              )
            : [];
        this.pruefe(
            'Ohne Drive: zwei Plugins gleichen Namens — das erste gilt, mit Warnung',
            beide.length === 1 && beide[0].klasse === echt?.klasse && warnungen.some((w) => /mehrfach/.test(w)),
            warnungen,
        );
        const text = 'A\n<!-- dateien -->\nDatei\n<!-- /dateien -->\nB';
        this.pruefe('Ohne Drive: Dateiabschnitte fallen aus Texten', PluginRegistry.leer().ohneFremdeAbschnitte(text) === 'A\nB', text);
    }

    private starteKind(): { ok: true; ergebnis: KindErgebnis } | { ok: false; fehler: string } {
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            SLOPDOGS_CONFIG: path.join('test', 'startup', 'ohneDrive', 'ohneDrive.config.ts'),
        };
        delete env.RUN_STARTUP_TESTS;
        delete env.PORT;
        const lauf = spawnSync(
            process.execPath,
            ['-r', 'ts-node/register', path.join('test', 'startup', 'ohneDrive', 'ohneDriveKind.ts')],
            {
                cwd: OhneDriveTests.WURZEL,
                env,
                encoding: 'utf-8',
                timeout: OhneDriveTests.KIND_FRIST_MS,
                maxBuffer: 16 * 1024 * 1024,
            },
        );
        const zeile = (lauf.stdout ?? '').split(/\r?\n/).find((z) => z.startsWith('OHNE_DRIVE '));
        if (!zeile) {
            const rest = `${lauf.error?.message ?? ''} exit ${lauf.status} ${(lauf.stdout ?? '').slice(-1500)} ${(lauf.stderr ?? '').slice(-1500)}`;
            return { ok: false, fehler: rest };
        }
        return { ok: true, ergebnis: JSON.parse(zeile.slice('OHNE_DRIVE '.length)) as KindErgebnis };
    }

    private pruefe(name: string, ok: boolean, detail: unknown): void {
        this.addResult(name, ok, ok ? undefined : JSON.stringify(detail));
    }
}
