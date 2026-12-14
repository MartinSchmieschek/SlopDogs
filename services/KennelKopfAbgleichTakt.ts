// KennelKopfAbgleichTakt — gleicht KennelKopf mit dem Bestand ab: einmal nach dem Ueberlapp des Deploys und danach
// periodisch (Issue #32). Ein Kopf, den ein Schreibweg ohne Kopf-Pflege verfaelscht hat, steht so hoechstens ein
// Intervall falsch. Nie zwei Abgleiche zugleich; ein Fehler wird geloggt und beendet den Prozess nicht. Die Timer
// halten den Prozess nicht am Leben, stop() beendet sie beim Herunterfahren.
import type { IKennelKopfStore, KennelKopfAbgleichBericht } from '../store/IKennelKopfStore';

export interface KennelKopfAbgleichTaktOptions {
    /** Abstand der periodischen Laeufe; Default env KENNEL_KOPF_ABGLEICH_MS, sonst 15 min; 0 = aus. */
    intervalMs?: number;
    /** Einmaliger Lauf nach dem Ueberlapp alter und neuer Instanz beim Deploy; 0 = aus. */
    lateMs?: number;
}

const DEFAULT_INTERVAL_MS = 15 * 60_000;
const DEFAULT_LATE_MS = 5 * 60_000;

function intervalFromEnv(): number {
    const parsed = Number.parseInt((process.env.KENNEL_KOPF_ABGLEICH_MS || '').trim(), 10);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_INTERVAL_MS;
}

export class KennelKopfAbgleichTakt {
    private readonly intervalMs: number;
    private readonly lateMs: number;
    private running: Promise<KennelKopfAbgleichBericht | null> | null = null;
    private lateTimer: ReturnType<typeof setTimeout> | null = null;
    private intervalTimer: ReturnType<typeof setInterval> | null = null;

    constructor(
        private readonly store: Pick<IKennelKopfStore, 'syncKennelHeads'>,
        options: KennelKopfAbgleichTaktOptions = {},
    ) {
        this.intervalMs = options.intervalMs ?? intervalFromEnv();
        this.lateMs = options.lateMs ?? DEFAULT_LATE_MS;
    }

    start(): void {
        this.stop();
        console.log(
            `[KennelKopf] Abgleich-Takt: nach Deploy-Ueberlapp ${this.lateMs > 0 ? `${this.lateMs} ms` : 'aus'}, ` +
                `periodisch ${this.intervalMs > 0 ? `alle ${this.intervalMs} ms` : 'aus'}`,
        );
        if (this.lateMs > 0) {
            this.lateTimer = setTimeout(() => void this.tick('nach Deploy-Ueberlapp'), this.lateMs);
            this.lateTimer.unref();
        }
        if (this.intervalMs > 0) {
            this.intervalTimer = setInterval(() => void this.tick('periodisch'), this.intervalMs);
            this.intervalTimer.unref();
        }
    }

    stop(): void {
        if (this.lateTimer) clearTimeout(this.lateTimer);
        if (this.intervalTimer) clearInterval(this.intervalTimer);
        this.lateTimer = null;
        this.intervalTimer = null;
    }

    /**
     * Ein Abgleich, wirft nie. Laeuft schon einer, wird dieser Lauf uebersprungen (null). Ein Fehler wird mit Dauer
     * geloggt (null); der naechste Takt versucht es wieder.
     */
    tick(anlass: string): Promise<KennelKopfAbgleichBericht | null> {
        if (this.running) {
            console.log(`[KennelKopf] Abgleich (${anlass}) uebersprungen — der vorige laeuft noch`);
            return Promise.resolve(null);
        }
        this.running = this.run(anlass).finally(() => {
            this.running = null;
        });
        return this.running;
    }

    private async run(anlass: string): Promise<KennelKopfAbgleichBericht | null> {
        const startedAt = Date.now();
        try {
            return await this.store.syncKennelHeads({ log: (line) => console.log(`${line} (${anlass})`) });
        } catch (err) {
            console.error(
                `[KennelKopf] Abgleich (${anlass}) gescheitert nach ${Date.now() - startedAt} ms — der naechste Takt gleicht ab:`,
                err,
            );
            return null;
        }
    }
}
