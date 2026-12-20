// Die Shell-Faehigkeit `kennel_lauf` (Projekt-Dog, Phase 5): die Seite eines Shell-Kennels (z. B. der Gemini-Kennel) laesst die Shell
// einen anderen Kennel laufen, mit der Sitzung des Besuchers. Die Route `POST /api/shell/lauf` gehoert dem Plugin `shell`
// (dogs-shell 0.3.0, `anmeldung: 'pflicht'`, `nurSitzung`, Same-Origin); sie prueft nur die Form und ruft `host.shellLauf`.
//
// Was der Server hier prueft, in dieser Reihenfolge (jede Ablehnung mit 400/403/404/409/429/503, NIE 401 — die Shell liest 401 als
// Kontowechsel):
//   1. Der Shell-Kennel ist der Kopf unter seiner Lineage-ID (eine alte Versions-ID behielte sonst alte Faehigkeiten und Ziele), der
//      Nutzer darf ihn ausfuehren, er hat `kennel_lauf` angemeldet, und `ziel` (auf die Lineage aufgeloest) steht in seinen
//      `shellLaufZiele` (nur der Besitzer setzt sie). Ein Ziel ausserhalb der Liste bekommt dieselbe Antwort, ob es existiert oder nicht.
//   2. Eigene Hand: der Nutzer fuehrt den Shell-Kennel als eigenen aus (KennelRunHandler.eigeneHandLuecke === null: Besitzer oder
//      Editor, keine fremden Dogs, bestaetigt — ein Editor also nur in einem Kennel ohne Dogs anderer Hand). Dieselbe Regel wie beim
//      Gemini-Key.
//   3. Das Ziel: sein Kopf, Zugriff fuer den Nutzer (accessOf, K4), und es gehoert heute noch dem Besitzer des Shell-Kennels (die
//      Pruefung beim Setzen der Liste ueberlebt keine Uebertragung und kein Neuanlegen unter derselben ID).
//   4. Zulassung wie MCP (RunGates.requestRun: Heavy-Topf, Sperre je Quelle).
//   5. Der Lauf: `runKennel` auf den Kopf des Ziels, Quelle `shell-lauf`, Weg `shell`, `anfrageBody` nur mit Body, `shellKennel` = die
//      Lineage des Shell-Kennels. Kein Ergebnis-Cache: jeder Aufruf laeuft. Ins Projekt schreibt so ein Lauf wie ein MCP-Lauf ueber eine
//      Bindung der Art `voll` (oder `gemini`, Alt-Name), mit der Rolle des Nutzers gegen die Einstellung (ProjektRegeln); Herkunft
//      `vonArt: seite` ist nur Vermerk.
// Die Antwort ist das Lead-Ergebnis wie bei execute_kennel (Schluessel-Werte des Laufs bereinigt, KeyRunState), hoechstens 64 KB (UTF-8);
// ein Datei-Lead liefert nur seine Sicht. Fehlertexte des Leads gehen nie hinaus, nur Codes.
import type { IKennelConfig, VmGlobalCapabilityContext } from '@martinschmieschek/slopdogs-core/runtime';
import type { KennelRunHandler } from '../../api/routes/KennelRunHandler';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { accessOf, type AclEntity } from '../../mcp/auth/visibility';
import type { AdmissionDenial, PendingAdmission } from '../../server-app/runAdmission';
import { KeyRunState } from '../keysCapability';
import { LeadOutcome } from '../LeadOutcome';
import { SHELL_LAUF_ZIEL_RX, ShellFaehigkeiten, ShellLaufZiele } from './ShellFaehigkeiten';

/** Groesste Antwort (serialisiertes JSON, UTF-8) — wie dogs-shell SHELL_LAUF_ANTWORT_MAX. */
export const SHELL_LAUF_ANTWORT_MAX = 64 * 1024;
/** Groesster Body (serialisiert, UTF-8) — wie dogs-shell SHELL_LAUF_BODY_MAX. */
export const SHELL_LAUF_BODY_MAX = 8 * 1024;
/** Hoechstens so viele Query-Schluessel, jeder Wert hoechstens so lang — wie dogs-shell. */
export const SHELL_LAUF_QUERY_MAX = 20;
export const SHELL_LAUF_WERT_MAX = 500;
const SHELL_LAUF_SCHLUESSEL_RX = /^[A-Za-z0-9_.-]{1,64}$/;

/** Was die Shell laufen lassen will (dogs-shell ShellLaufAnfrage). */
export interface ShellLaufAnfrage {
    readonly ziel: string;
    readonly query?: Readonly<Record<string, string>>;
    readonly body?: unknown;
}

/** Die Antwort an die Shell: Status und JSON (Lead-Ergebnis oder `{ fehler, ... }`). */
export interface ShellLaufErgebnis {
    readonly status: number;
    readonly json: unknown;
}

/** Was der Dienst vom Lauf-Handler braucht. */
export type ShellLaufLaeufer = Pick<
    KennelRunHandler,
    'loadKennelConfig' | 'eigeneHandLuecke' | 'runKennel' | 'mergeQueryParams' | 'rohQueryFuer'
>;

/** Die Zulassung der Laeufe (RunGates). */
export interface ShellLaufZulassung {
    requestRun(ctx: AuthCtx): PendingAdmission;
}

const utf8Laenge = (text: string): number => Buffer.byteLength(text, 'utf8');

function fehler(status: number, code: string, mehr: Record<string, unknown> = {}): ShellLaufErgebnis {
    return { status, json: { fehler: code, ...mehr } };
}

export class ShellKennelLauf {
    private laeufer: ShellLaufLaeufer | null = null;
    private zulassung: ShellLaufZulassung | null = null;

    /**
     * Der Lauf-Handler und die Zulassung entstehen erst nach dem Plugin-Host (createHttpApplication): bis dahin antwortet der Dienst
     * 503. Ohne Zulassung (Tests) laeuft jeder Lauf sofort.
     */
    verbinde(laeufer: ShellLaufLaeufer, zulassung: ShellLaufZulassung | null): void {
        this.laeufer = laeufer;
        this.zulassung = zulassung;
    }

    /** Laesst `anfrage.ziel` im Auftrag des Shell-Kennels `shellKennelId` mit der Sitzung von `nutzerIdRoh` laufen (siehe Kopf). */
    async lauf(shellKennelId: string, nutzerIdRoh: string, anfrage: ShellLaufAnfrage): Promise<ShellLaufErgebnis> {
        try {
            return await this.laufGeprueft(shellKennelId, nutzerIdRoh, anfrage);
        } catch (err) {
            // Kein Text des Fehlers nach aussen (er koennte Dog-Code oder Werte tragen; runKennel bereinigt, aber sicher ist sicher).
            console.warn('[ShellKennelLauf] Lauf gescheitert:', (err as Error)?.name ?? 'Fehler');
            return fehler(502, 'lauf_fehler');
        }
    }

    private async laufGeprueft(shellKennelId: string, nutzerIdRoh: string, anfrage: ShellLaufAnfrage): Promise<ShellLaufErgebnis> {
        const laeufer = this.laeufer;
        if (!laeufer) return fehler(503, 'nicht_bereit');
        const nutzerId = ShellKennelLauf.echterNutzer(nutzerIdRoh);
        // Ohne echten Nutzer nie 401 (die Shell hielte das fuer einen Kontowechsel): die Route laesst ohnehin niemanden ohne Sitzung herein.
        if (!nutzerId) return fehler(403, 'nicht_angemeldet');
        const form = ShellKennelLauf.formFehler(shellKennelId, anfrage);
        if (form) return form;
        const ctx: AuthCtx = { user: { id: nutzerId, email: '', name: null }, isSuperUser: false };

        // 1. Der Shell-Kennel: Kopf unter seiner Lineage-ID, ausfuehrbar, mit kennel_lauf; das Ziel in seiner Liste.
        const shellKopf = await laeufer.loadKennelConfig(shellKennelId);
        if (!shellKopf || ShellKennelLauf.lineageVon(shellKopf) !== shellKennelId || accessOf(shellKopf as AclEntity, ctx) === 'none') {
            return fehler(404, 'kennel_unbekannt');
        }
        if (!ShellFaehigkeiten.vonKennel(shellKopf).includes('kennel_lauf')) return fehler(403, 'kennel_lauf_nicht_angemeldet');
        const ziele = ShellLaufZiele.vonKennel(shellKopf);
        const zielLineage = await ShellKennelLauf.zielInListe(laeufer, anfrage.ziel, ziele);
        if (!zielLineage) return fehler(403, 'ziel_nicht_erlaubt');

        // 2. Eigene Hand am Shell-Kennel.
        const luecke = await laeufer.eigeneHandLuecke(shellKopf, nutzerId);
        if (luecke !== null) return fehler(403, 'shell_nicht_eigen', { grund: luecke });

        // 3. Das Ziel: Kopf, Zugriff, Besitzer des Shell-Kennels.
        const zielKopf = await laeufer.loadKennelConfig(zielLineage);
        if (!zielKopf || ShellKennelLauf.lineageVon(zielKopf) !== zielLineage || accessOf(zielKopf as AclEntity, ctx) === 'none') {
            return fehler(404, 'ziel_unbekannt');
        }
        const besitzer = ShellKennelLauf.besitzerVon(shellKopf);
        if (!besitzer || ShellKennelLauf.besitzerVon(zielKopf) !== besitzer)
            return fehler(403, 'ziel_nicht_erlaubt', { grund: 'besitzer' });
        const dogIds = zielKopf.dogIds ?? [];
        if (dogIds.length === 0) return fehler(409, 'ziel_ohne_dogs');

        // 4. Zulassung, dann 5. der Lauf.
        const pending = this.zulassung?.requestRun(ctx) ?? null;
        try {
            if (pending) {
                const sofort = pending.immediateDenial;
                if (sofort) return ShellKennelLauf.abgewiesen(sofort);
                const ausgang = await pending.outcome;
                if (!ausgang.granted) return ShellKennelLauf.abgewiesen(ausgang.denial);
            }
            return await this.laufe(laeufer, shellKennelId, zielKopf, nutzerId, anfrage);
        } finally {
            pending?.close();
        }
    }

    private async laufe(
        laeufer: ShellLaufLaeufer,
        shellLineage: string,
        zielKopf: IKennelConfig,
        nutzerId: string,
        anfrage: ShellLaufAnfrage,
    ): Promise<ShellLaufErgebnis> {
        const mitBody = anfrage.body !== undefined;
        const query = laeufer.mergeQueryParams(zielKopf.defaultQuery, anfrage.query ?? {});
        const body = mitBody ? anfrage.body : zielKopf.defaultBody;
        const capabilityCtx: VmGlobalCapabilityContext = { userId: nutzerId, isSuperUser: false };
        const waves = await laeufer.runKennel(
            zielKopf,
            query,
            body,
            capabilityCtx,
            // Wie execute_kennel ohne vmTimeoutMs: SLOPDOGS_VM_TIMEOUT_MS, sonst der Standard.
            undefined,
            { source: 'shell-lauf' },
            {
                rohQuery: laeufer.rohQueryFuer(zielKopf, anfrage.query),
                weg: 'shell',
                anfrageBody: mitBody,
                shellKennel: shellLineage,
            },
        );
        const lead = LeadOutcome.of(waves, zielKopf.dogIds?.[0]);
        let json: unknown;
        if (lead.status === 'ok') json = lead.datei ? lead.datei.toJSON() : KeyRunState.forResult(waves).scrubValue(lead.result);
        else if (lead.status === 'empty') json = null;
        else if (lead.memoryPressure) return fehler(503, 'server_beschaeftigt');
        else return fehler(502, 'lead_fehler');
        let laenge: number;
        try {
            laenge = utf8Laenge(JSON.stringify(json) ?? 'null');
        } catch {
            return fehler(502, 'lead_fehler');
        }
        if (laenge > SHELL_LAUF_ANTWORT_MAX) return fehler(502, 'zu_gross');
        return { status: 200, json: json === undefined ? null : json };
    }

    /**
     * Die Lineage des Ziels, wenn es in der Liste steht — sonst null. Steht es nicht woertlich darin, wird es aufgeloest (eine
     * Versions-GUID zaehlt fuer ihre Lineage); ein unbekanntes Ziel ist wie eines ausserhalb der Liste.
     */
    private static async zielInListe(laeufer: ShellLaufLaeufer, ziel: string, ziele: readonly string[]): Promise<string | null> {
        if (ziele.length === 0) return null;
        if (ziele.includes(ziel)) return ziel;
        const k = await laeufer.loadKennelConfig(ziel);
        const lineage = k ? ShellKennelLauf.lineageVon(k) : null;
        return lineage && ziele.includes(lineage) ? lineage : null;
    }

    /** Die Form wie in der Route (dogs-shell), hier noch einmal: der Host nimmt nichts ungeprueft. */
    private static formFehler(shellKennelId: string, anfrage: ShellLaufAnfrage): ShellLaufErgebnis | null {
        if (typeof shellKennelId !== 'string' || !SHELL_LAUF_ZIEL_RX.test(shellKennelId)) return fehler(400, 'kennel_ungueltig');
        if (!anfrage || typeof anfrage.ziel !== 'string' || !SHELL_LAUF_ZIEL_RX.test(anfrage.ziel)) return fehler(400, 'ziel_ungueltig');
        const query = anfrage.query as unknown;
        if (query !== undefined) {
            if (!query || typeof query !== 'object' || Array.isArray(query)) return fehler(400, 'query_ungueltig');
            const paare = Object.entries(query as Record<string, unknown>);
            const gueltig = paare.every(
                ([k, v]) => SHELL_LAUF_SCHLUESSEL_RX.test(k) && typeof v === 'string' && v.length <= SHELL_LAUF_WERT_MAX,
            );
            if (paare.length > SHELL_LAUF_QUERY_MAX || !gueltig) return fehler(400, 'query_ungueltig');
        }
        if (anfrage.body !== undefined) {
            let text: string | undefined;
            try {
                text = JSON.stringify(anfrage.body);
            } catch {
                return fehler(400, 'body_ungueltig');
            }
            if (text === undefined) return fehler(400, 'body_ungueltig');
            if (utf8Laenge(text) > SHELL_LAUF_BODY_MAX) return fehler(413, 'body_zu_gross');
        }
        return null;
    }

    /** Eine Ablehnung der Zulassung: 429 (zu viele Laeufe) mit Wartezeit, sonst 503. */
    private static abgewiesen(denial: AdmissionDenial): ShellLaufErgebnis {
        const retryAfter = Math.max(0, Math.ceil(denial.retryAfterSec));
        if (denial.status === 429) return fehler(429, 'zu_viele_laeufe', { retryAfter });
        return fehler(503, 'server_beschaeftigt', { retryAfter });
    }

    private static lineageVon(config: IKennelConfig): string {
        const lineage = (config as { lineageId?: unknown }).lineageId;
        return typeof lineage === 'string' && lineage ? lineage : config.id;
    }

    private static besitzerVon(config: IKennelConfig): string | null {
        const ownerId = (config as { ownerId?: unknown }).ownerId;
        return typeof ownerId === 'string' && ownerId ? ownerId : null;
    }

    /** Eine echte Nutzer-ID (keine Dog-Identitaet, keine leere), sonst null. */
    private static echterNutzer(id: unknown): string | null {
        return typeof id === 'string' && id.length > 0 && !id.includes(':') ? id : null;
    }
}
