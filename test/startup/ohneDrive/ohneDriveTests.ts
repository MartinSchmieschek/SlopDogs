// Die Config entscheidet, welche Base-Dogs drin sind: ohne dogs-drive startet der Server voll, nur ohne Dateien.
// Ein Kindprozess bootet mit ohneDrive.config.ts (zwei Base-Dogs, kein Drive) und meldet, was er sah; hier wird
// geprueft: Dateiwege, /f/, dateien_*-Werkzeuge, Files-Tab-Schalter und Dateitexte fehlen, der Rest antwortet, und
// dogs-drive steht nicht im require.cache. Dazu die Gegenprobe im laufenden Prozess (mit Drive-Dog).
import { spawnSync } from 'child_process';
import path from 'path';
import type { TestResultSink } from '../packageCandidates';
import { DateiDienstQuelle } from '../../../services/dateien/DateiDienstQuelle';
import { BaseDogPacks } from '../../../services/BaseDogPacks';

type KindErgebnis = {
    funktionen: { dateien?: boolean } | null;
    dateien: number;
    hochladen: number;
    hochladenHandler: boolean;
    f: number;
    fHandler: boolean;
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
        this.pruefe('Ohne Drive: /f/ nicht montiert (404)', e.f === 404 && !e.fHandler, [e.f, e.fHandler]);
        this.pruefe('Ohne Drive: tools/list ohne dateien_*, Rest da', e.tools === 200 && e.toolsListe && !e.toolsDateien, e);
        this.pruefe('Ohne Drive: /actions/openapi.json ohne dateien_*', e.openapi === 200 && !e.openapiDateien, e.openapi);
        this.pruefe('Ohne Drive: /api/health meldet dateien: false (Files-Tab aus)', e.funktionen?.dateien === false, e.funktionen);
        this.pruefe('Ohne Drive: README ohne Dateiabschnitt', e.readme === 200 && !e.readmeDateien, e.readme);
        this.pruefe('Ohne Drive: der Rest laeuft (/api/kennels 200)', e.kennels === 200, e.kennels);
    }

    /** Mit Drive-Dog (laufende Config): der Dienst wird gefunden; ohne Base-Dogs keiner; Texte verlieren nur ihren Abschnitt. */
    private gegenprobe(): void {
        const packs = BaseDogPacks.fromLoadedModules();
        const paketVon = (dog: unknown) => packs.packageOf(dog);
        const mit = DateiDienstQuelle.ausBaseDogs(this.baseDogsMap.values(), paketVon);
        this.pruefe('Ohne Drive: Gegenprobe — laufende Config hat den Datei-Dienst', mit !== null, null);
        const fremd = [class Leer {}, { constructor: { dateiDienst: { version: 2 } } }];
        this.pruefe('Ohne Drive: kein Dienst ohne passenden Drive-Dog', DateiDienstQuelle.ausBaseDogs(fremd, paketVon) === null, null);
        // Haertung: eine Klasse gleichen Namens mit gueltigem Dienst, aber aus einem anderen Paket, zaehlt nicht.
        const echt = [...this.baseDogsMap.values()].find((k) => (k as { name?: string }).name === DateiDienstQuelle.KLASSE) as
            { dateiDienst: unknown } | undefined;
        const Nachbau = {
            DriveDateienRetriever: class {
                static dateiDienst = echt?.dateiDienst;
            },
        }.DriveDateienRetriever;
        const nurNachbau = DateiDienstQuelle.ausBaseDogs([Nachbau], (dog) =>
            dog === Nachbau ? { name: '@boese/slopdogs-dogs-drive' } : paketVon(dog),
        );
        this.pruefe('Ohne Drive: Nachbau aus fremdem Paket liefert keinen Dienst', !!echt && nurNachbau === null, null);
        // Zwei Treffer (zweite Klasse mit Paketnamen dogs-drive): der erste gilt, mit Warnung.
        const Zweit = {
            DriveDateienRetriever: class {
                static dateiDienst = echt?.dateiDienst;
            },
        }.DriveDateienRetriever;
        const warnungen: string[] = [];
        const warn = console.warn;
        console.warn = (...args: unknown[]) => void warnungen.push(args.map(String).join(' '));
        let beide: unknown;
        try {
            beide = DateiDienstQuelle.ausBaseDogs([echt, Zweit], (dog) =>
                dog === Zweit ? { name: DateiDienstQuelle.PAKET } : paketVon(dog),
            );
        } finally {
            console.warn = warn;
        }
        this.pruefe(
            'Ohne Drive: zwei Datei-Dienste — der erste gilt, mit Warnung',
            beide === echt?.dateiDienst && warnungen.some((w) => /2 Datei-Dienste/.test(w)),
            warnungen,
        );
        const text = 'A\n<!-- dateien -->\nDatei\n<!-- /dateien -->\nB';
        this.pruefe('Ohne Drive: Dateiabschnitte fallen aus Texten', DateiDienstQuelle.ohneDateiAbschnitte(text) === 'A\nB', text);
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
