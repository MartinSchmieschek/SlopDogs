// ProjektLauscherLauf — der Lauf eines Lauscher-Kennels fuer den Melder (Projekt-Dog, Phase 6). Der Melder (ProjektMelder)
// entscheidet, WANN gemeldet wird; diese Klasse prueft, OB und als WER, und laesst den Kennel laufen.
//
// `pruefe` (vor jedem Lauf frisch, nichts gemerkt):
//   1. Das Projekt gibt es, die Bindung ist eine Lauscher-Bindung und lebt (ProjektRollen.lebt: Kopf, Geburtsstempel, der Binder
//      hat den Kennel noch in der Hand, Kennel mit Besitzer).
//   2. Der Kennel ist nicht eingefroren.
//   3. Der Ausfuehrende ist IMMER der Besitzer des Lauscher-Kennels — nie ein Editor, nie der Binder, wenn er nicht Besitzer ist.
//   4. Keine Editoren am Lauscher-Kennel (grund `editoren`): jeder Editor aendert den Code, der als Besitzer laeuft, auch auf
//      Wegen ohne Speichern (Kopfversion loeschen). Eigene Hand des Besitzers (KennelRunHandler.eigeneHandLuecke === null:
//      keine fremden Dogs, Kopfversion vom Besitzer gespeichert bzw. bestaetigt — speichert ein Editor oder loescht ein
//      Nicht-Besitzer die Kopfversion, ist die Bestaetigung leer → `nicht_bestaetigt`). Die eigene Hand bleibt hier Pflicht,
//      obwohl sie fuer das Schreiben ins Projekt sonst nicht zaehlt (ProjektRegeln): der Lauscher laeuft mit der Identitaet
//      des Besitzers, ohne dass ein Mensch ihn anstoesst.
//   5. Der Binder hat im Projekt heute noch mindestens `leser` (ProjektRollen.projektRolle).
// `laufe`: Kopf noch einmal laden und Besitzer und eigene Hand erneut pruefen (zwischen Pruefung und Lauf kann der Kennel
// uebertragen oder geaendert worden sein), Zulassung wie MCP (RunGates.requestRun: 429 → Wartezeit, 503 → 60 s), dann
// `runKennel` mit Quelle `projekt-lauscher`, Weg `lauscher`, `anfrageBody` und `projekt` = pid. Geschrieben wird ins Projekt nur
// ueber die normalen Tore (ProjektRegeln: Lauscher-Bindung schreibt nur mit `lauscherSchreiben`).
//
// `runKennel` laesst sich nicht abbrechen: das Signal wirkt vor der Zulassung, waehrend des Wartens (die Anfrage verlaesst die
// Schlange) und vor dem Lauf. Ein Lauf, der laenger braucht als die Frist des Melders, laeuft zu Ende; der Melder wertet ihn
// nicht mehr. Gruende sind nur Codes — nie ein Fehlertext des Leads.
import type { IKennelConfig, VmGlobalCapabilityContext } from '@martinschmieschek/slopdogs-core/runtime';
import type { KennelRunHandler } from '../../api/routes/KennelRunHandler';
import type { IProjektStore, ProjektZugangZeile } from '../../config/projekte/IProjektStore';
import type { AuthCtx } from '../../mcp/auth/middleware';
import type { AclEntity } from '../../mcp/auth/visibility';
import type { AdmissionDenial, PendingAdmission } from '../../server-app/runAdmission';
import { BesitzBestaetigung } from '../dogAccess';
import { LeadOutcome } from '../LeadOutcome';
import type { ProjektMelderLaufErgebnis, ProjektMelderPruefung, ProjektMeldung } from './ProjektMelder';
import { ProjektRollen, type ProjektKennelAuskunft } from './ProjektRollen';
import { ProjektRang } from './projektTypen';

/** Was der Lauscher-Lauf vom Lauf-Handler braucht. */
export type ProjektLauscherLaeufer = Pick<
    KennelRunHandler,
    'loadKennelConfig' | 'eigeneHandLuecke' | 'runKennel' | 'mergeQueryParams' | 'rohQueryFuer'
>;

/** Die Zulassung der Laeufe (RunGates). */
export interface ProjektLauscherZulassung {
    requestRun(ctx: AuthCtx): PendingAdmission;
}

export interface ProjektLauscherLaufOptionen {
    readonly store: Pick<IProjektStore, 'kopf' | 'zugaenge'>;
    readonly kennels: ProjektKennelAuskunft;
}

/** Wartezeit nach einer Ablehnung ohne eigene Angabe (503, Speicherdruck). */
export const LAUSCHER_ERNEUT_BESCHAEFTIGT_MS = 60_000;

type Kopf = { readonly ok: true; readonly config: IKennelConfig } | { readonly ok: false; readonly grund: string };

export class ProjektLauscherLauf {
    private laeufer: ProjektLauscherLaeufer | null = null;
    private zulassung: ProjektLauscherZulassung | null = null;

    constructor(private readonly optionen: ProjektLauscherLaufOptionen) {}

    /**
     * Lauf-Handler und Zulassung entstehen in createHttpApplication erst nach dem Dienst: bis dahin scheitert jede Pruefung
     * mit `nicht_bereit` (der Melder faellt zurueck und versucht es spaeter). Ohne Zulassung (Tests) laeuft jeder Lauf sofort.
     */
    verbinde(laeufer: ProjektLauscherLaeufer, zulassung: ProjektLauscherZulassung | null): void {
        this.laeufer = laeufer;
        this.zulassung = zulassung;
    }

    /** Darf der Lauscher-Kennel dieser Bindung jetzt laufen, und als wer? (siehe Kopf) */
    async pruefe(zugang: ProjektZugangZeile): Promise<ProjektMelderPruefung> {
        const laeufer = this.laeufer;
        if (!laeufer) return ProjektLauscherLauf.nein('nicht_bereit');
        if (zugang.art !== 'lauscher') return ProjektLauscherLauf.nein('keine_lauscher_bindung');
        const projekt = await this.optionen.store.kopf(zugang.pid);
        if (!projekt) return ProjektLauscherLauf.nein('kein_projekt');
        const rollen = new ProjektRollen(this.optionen.kennels, projekt.besitzerId, await this.optionen.store.zugaenge(zugang.pid));
        const stand = await rollen.lebt(zugang);
        if (!stand.lebt) return ProjektLauscherLauf.nein(`bindung_tot:${stand.grund}`);
        if (stand.kennel.frozen) return ProjektLauscherLauf.nein('eingefroren');
        const besitzer = ProjektLauscherLauf.echterNutzer(stand.kennel.ownerId);
        if (!besitzer) return ProjektLauscherLauf.nein('ohne_besitzer');
        // Der Lauf traegt die Identitaet des Kennel-Besitzers (Schluessel, Verbindungen). Ausloesen darf das nur eine Bindung,
        // die er selbst gesetzt hat — ein Editor, der den fremden Kennel als Lauscher bindet, startet keine Laeufe als dieser.
        if (zugang.gebundenVon !== besitzer) return ProjektLauscherLauf.nein('binder_nicht_besitzer');
        if (!ProjektRang.mindestens(await rollen.projektRolle(zugang.gebundenVon), 'leser')) {
            return ProjektLauscherLauf.nein('binder_ohne_rolle');
        }
        const kopf = await ProjektLauscherLauf.kopfFuer(laeufer, zugang.kennelId, besitzer);
        if (!kopf.ok) return kopf;
        return { ok: true, ausfuehrender: besitzer };
    }

    /** Der Lauf als `ausfuehrender` (Besitzer laut `pruefe`) mit der Meldung als Body; wirft nie. */
    async laufe(
        zugang: ProjektZugangZeile,
        ausfuehrender: string,
        body: ProjektMeldung,
        signal: AbortSignal,
    ): Promise<ProjektMelderLaufErgebnis> {
        try {
            return await this.laufeGeprueft(zugang, ausfuehrender, body, signal);
        } catch (err) {
            // Kein Text des Fehlers (er koennte Dog-Code oder Werte tragen), nur sein Name.
            return { ok: false, grund: `lauf_fehler:${err instanceof Error ? err.name : typeof err}` };
        }
    }

    private async laufeGeprueft(
        zugang: ProjektZugangZeile,
        ausfuehrender: string,
        body: ProjektMeldung,
        signal: AbortSignal,
    ): Promise<ProjektMelderLaufErgebnis> {
        const laeufer = this.laeufer;
        if (!laeufer) return { ok: false, grund: 'nicht_bereit' };
        if (signal.aborted) return { ok: false, grund: 'abgebrochen' };
        if (zugang.art !== 'lauscher') return { ok: false, grund: 'keine_lauscher_bindung' };
        const nutzerId = ProjektLauscherLauf.echterNutzer(ausfuehrender);
        if (!nutzerId) return { ok: false, grund: 'ohne_besitzer' };
        // Derselbe Kopf fuer die Pruefung der Hand und den Lauf: nie neuer Code unter der Pruefung eines alten Standes.
        const kopf = await ProjektLauscherLauf.kopfFuer(laeufer, zugang.kennelId, nutzerId);
        if (!kopf.ok) return kopf;
        if (signal.aborted) return { ok: false, grund: 'abgebrochen' };

        const ctx: AuthCtx = { user: { id: nutzerId, email: '', name: null }, isSuperUser: false };
        const pending = this.zulassung?.requestRun(ctx) ?? null;
        // Abbruch NUR waehrend des Wartens: die Anfrage verlaesst die Schlange (close → 499, kein Platz geerbt). Nach der
        // Zulassung loest ein Abbruch nichts mehr — close() gaebe sonst den Platz frei, waehrend runKennel noch rechnet.
        const abbrechen = () => pending?.close();
        signal.addEventListener('abort', abbrechen, { once: true });
        try {
            if (pending) {
                const sofort = pending.immediateDenial;
                if (sofort) return ProjektLauscherLauf.abgewiesen(sofort);
                const ausgang = await pending.outcome;
                if (!ausgang.granted) return ProjektLauscherLauf.abgewiesen(ausgang.denial);
            }
            signal.removeEventListener('abort', abbrechen);
            if (signal.aborted) return { ok: false, grund: 'abgebrochen' };
            return await this.lauf(laeufer, kopf.config, nutzerId, zugang.pid, body);
        } finally {
            signal.removeEventListener('abort', abbrechen);
            // Erst nach dem Lauf: der Platz im Topf gilt, solange der Lauf rechnet.
            pending?.close();
        }
    }

    private async lauf(
        laeufer: ProjektLauscherLaeufer,
        config: IKennelConfig,
        nutzerId: string,
        pid: string,
        body: ProjektMeldung,
    ): Promise<ProjektMelderLaufErgebnis> {
        const capabilityCtx: VmGlobalCapabilityContext = { userId: nutzerId, isSuperUser: false };
        const waves = await laeufer.runKennel(
            config,
            // Die Standard-Query des Kennels (z. B. ein Ziel-Kanal) gilt wie bei jedem Lauf ohne Query.
            laeufer.mergeQueryParams(config.defaultQuery, {}),
            body,
            capabilityCtx,
            undefined,
            { source: 'projekt-lauscher' },
            { rohQuery: laeufer.rohQueryFuer(config, {}), weg: 'lauscher', anfrageBody: true, projekt: pid },
        );
        const lead = LeadOutcome.of(waves, config.dogIds?.[0]);
        if (lead.status === 'ok' || lead.status === 'empty') return { ok: true };
        if (lead.memoryPressure) return { ok: false, grund: 'server_beschaeftigt', erneutNachMs: LAUSCHER_ERNEUT_BESCHAEFTIGT_MS };
        return { ok: false, grund: lead.status === 'not_run' ? 'lead_nicht_gelaufen' : 'lead_fehler' };
    }

    /**
     * Der Kopf des Lauscher-Kennels unter seiner Lineage-ID, wie er laufen wird: gehoert `besitzer`, hat keine Editoren, hat
     * Dogs, und der Besitzer fuehrt ihn als eigenen aus (eigene, bestaetigte Hand, keine fremden Dogs).
     */
    private static async kopfFuer(laeufer: ProjektLauscherLaeufer, kennelId: string, besitzer: string): Promise<Kopf> {
        const config = await laeufer.loadKennelConfig(kennelId);
        if (!config || ProjektLauscherLauf.lineageVon(config) !== kennelId) return { ok: false, grund: 'kennel_fehlt' };
        if (ProjektLauscherLauf.echterNutzer((config as { ownerId?: unknown }).ownerId) !== besitzer) {
            return { ok: false, grund: 'besitzer_gewechselt' };
        }
        // Der Lauf traegt die Identitaet des Besitzers: niemand sonst darf seinen Code aendern koennen.
        if (BesitzBestaetigung.hatFremdeEditoren(config as unknown as AclEntity)) return { ok: false, grund: 'editoren' };
        if ((config.dogIds ?? []).length === 0) return { ok: false, grund: 'ohne_dogs' };
        const luecke = await laeufer.eigeneHandLuecke(config, besitzer);
        if (luecke !== null) return { ok: false, grund: luecke };
        return { ok: true, config };
    }

    /** Eine Ablehnung der Zulassung: 429 mit der Wartezeit der Schleuse, sonst (503, abgebrochen) 60 s. */
    private static abgewiesen(denial: AdmissionDenial): ProjektMelderLaufErgebnis {
        if (denial.status === 429) {
            return { ok: false, grund: 'zu_viele_laeufe', erneutNachMs: Math.max(0, Math.ceil(denial.retryAfterSec)) * 1000 };
        }
        if (denial.status === 499) return { ok: false, grund: 'abgebrochen' };
        return { ok: false, grund: 'server_beschaeftigt', erneutNachMs: LAUSCHER_ERNEUT_BESCHAEFTIGT_MS };
    }

    private static nein(grund: string): ProjektMelderPruefung {
        return { ok: false, grund };
    }

    private static lineageVon(config: IKennelConfig): string {
        const lineage = (config as { lineageId?: unknown }).lineageId;
        return typeof lineage === 'string' && lineage ? lineage : config.id;
    }

    /** Eine echte Nutzer-ID (keine Dog-Identitaet, keine leere), sonst null. */
    private static echterNutzer(id: unknown): string | null {
        return typeof id === 'string' && id.length > 0 && !id.includes(':') ? id : null;
    }
}
