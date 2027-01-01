// `host.kennels` — was ein Plugin mit dem Recht `kennels` (App-Config, `pluginRechte`) ueber Kennels erfaehrt und mit ihnen tun darf:
//   - Auskunft: Name, Besitzer, Dogs, Geburtsstempel und die Rechte EINES Nutzers (`recht`), nie Code, Konfig oder ACL-Listen.
//     Die Rechte rechnet der Server aus der Kopfversion, ohne Sonderrolle fuer Super-User.
//   - Laufen lassen als Besitzer (`laufeAlsBesitzer`), ohne dass der ihn gerade anstoesst: nur, wenn niemand sonst den Code
//     aendern kann. Geprueft wird am selben Stand, der laeuft:
//       der Kennel gehoert `besitzerId`, hat keine fremden Editoren, hat Dogs, und der Besitzer hat die eigene Hand
//       (KennelRunHandler.eigeneHandLuecke: keine fremden Dogs, Kopfversion von ihm gespeichert bzw. bestaetigt).
//     Der Lauf stellt sich an wie jeder andere (RunGates: 429 mit Wartezeit, 503 → 60 s). WELCHER Kennel laufen soll und ob sein
//     Besitzer das will, verantwortet das Plugin.
//
// Ein laufender Kennel laesst sich nicht abbrechen: das Signal wirkt bis zur Zulassung. Gruende sind Codes, nie Fehlertexte.
import type { PrismaClient } from '@prisma/client';
import type { IKennelConfig } from '@martinschmieschek/slopdogs-core/runtime';
import type { KennelController } from '../../api/KennelController';
import type { KennelRunHandler } from '../../api/routes/KennelRunHandler';
import type { AuthCtx } from '../../mcp/auth/middleware';
import {
    aclOf,
    canMutate,
    canRead,
    canRun,
    effectiveVisibility,
    isCommunityOwned,
    isFrozen,
    parseList,
    type AclEntity,
} from '../../mcp/auth/visibility';
import type { AdmissionDenial, PendingAdmission } from '../../server-app/runAdmission';
import { BesitzBestaetigung } from '../dogAccess';
import type { KennelGeburten } from '../KennelGeburten';
import { LeadOutcome } from '../LeadOutcome';

/** Was ein Nutzer (oder anonym) an einem Kennel darf. */
export interface PluginKennelRecht {
    /** Besitzer oder Editor. */
    readonly mitarbeit: boolean;
    readonly lesen: boolean;
    readonly ausfuehren: boolean;
    readonly aendern: boolean;
    /** Wie `aendern`, als waere der Kennel nicht eingefroren. */
    readonly aendernOhneSperre: boolean;
}

/** Die Kopfversion eines Kennels; alle Rechte gelten fuer genau diesen gelesenen Stand. */
export interface PluginKennelKopf {
    readonly lineageId: string;
    readonly name: string | null;
    /** null = ohne Besitzer, gehoert dem System. */
    readonly besitzerId: string | null;
    readonly eingefroren: boolean;
    /** Privat und mit niemandem geteilt. */
    readonly nurBesitzer: boolean;
    readonly dogIds: readonly string[];
    readonly besucherSchreibenVon: string | null;
    recht(nutzerId: string | null): PluginKennelRecht;
}

export type PluginEigenlaufPruefung = { readonly ok: true } | { readonly ok: false; readonly grund: string };
export type PluginEigenlaufErgebnis =
    { readonly ok: true } | { readonly ok: false; readonly grund: string; readonly erneutNachMs?: number };

export interface PluginEigenlauf {
    readonly body: unknown;
    /** Kommt beim Lauf als `projektVorgabe` an der Andockstelle an. */
    readonly vorgabe: string;
    readonly signal: AbortSignal;
}

export interface IPluginKennels {
    /** null = es gibt den Kennel sicher nicht; ein Lesefehler wirft. */
    kopf(kennelId: string): Promise<PluginKennelKopf | null>;
    geburt(lineageId: string): Promise<string | null>;
    geburten(lineageIds: readonly string[]): Promise<ReadonlyMap<string, string>>;
    geburtSichern(lineageId: string): Promise<string>;
    /** Lineages, die der Nutzer besitzt oder editiert. */
    inHand(nutzerId: string): Promise<readonly string[]>;
    vorhanden(lineageIds: readonly string[]): Promise<ReadonlySet<string>>;
    /** Gemerkte Ergebnisse dieses Kennels verwerfen. */
    vergissErgebnisse(lineageId: string): Promise<void>;
    pruefeEigenlauf(kennelId: string, besitzerId: string): Promise<PluginEigenlaufPruefung>;
    laufeAlsBesitzer(kennelId: string, besitzerId: string, lauf: PluginEigenlauf): Promise<PluginEigenlaufErgebnis>;
}

/** Der Kopf eines Kennels liess sich nicht lesen (kein „gibt es nicht“). Nie mit dem Text des Stores. */
export class KennelLesefehler extends Error {
    constructor() {
        super('The kennel head could not be read.');
        this.name = 'KennelLesefehler';
    }
}

/** Was die Auskunft aus dem Haupt-Schema liest: nur die Kopf-Tabellen (gepflegt vom Store). */
export type KennelKopfIndex = Pick<PrismaClient, 'kennelKopf' | 'kennelKopfZugang'>;
export type KennelLeser = Pick<KennelController, 'getVersionHead' | 'getById'>;
export type KennelLaeufer = Pick<
    KennelRunHandler,
    'loadKennelConfig' | 'eigeneHandLuecke' | 'runKennel' | 'mergeQueryParams' | 'rohQueryFuer'
>;
/** Die Zulassung der Laeufe (RunGates). */
export interface LaufZulassung {
    requestRun(ctx: AuthCtx): PendingAdmission;
}

/** Entsteht im Server erst nach den Plugins. */
export interface PluginKennelsAnschluss {
    readonly laeufer: KennelLaeufer;
    /** null (Tests): jeder Lauf sofort. */
    readonly zulassung: LaufZulassung | null;
    readonly vergissErgebnisse?: (lineageId: string) => Promise<void>;
}

type Laufstand = { readonly ok: true; readonly config: IKennelConfig } | { readonly ok: false; readonly grund: string };

/** Kopf und Zeile so oft lesen, bevor ein Scheitern als Lesefehler gilt (ein Kopfwechsel dazwischen). */
const KOPF_VERSUCHE = 2;
/** So viele Lineages je Abfrage (Parametergrenze von SQLite). */
const VORHANDEN_STUECK = 500;
/** Wartezeit nach einer Ablehnung ohne eigene Angabe (503, Speicherdruck). */
export const ERNEUT_BESCHAEFTIGT_MS = 60_000;

export class PluginKennels implements IPluginKennels {
    private anschluss: PluginKennelsAnschluss | null = null;

    constructor(
        private readonly kennels: KennelLeser,
        private readonly index: KennelKopfIndex,
        private readonly stempel: KennelGeburten,
    ) {}

    /** Bis dahin scheitert jeder Lauf mit `nicht_bereit`. */
    verbinde(anschluss: PluginKennelsAnschluss): void {
        this.anschluss = anschluss;
    }

    // ---------------------------------------------------------------- Auskunft

    /**
     * Erst die Kopfversion der Lineage, dann genau diese Zeile — nie eine alte Version, deren eigene Besitz-Bestaetigung sonst
     * mitkaeme. „Fehlt“ (null) sagt nur getVersionHead. getById meldet fehlend und Lesefehler gleich (`ok: false`): scheitert es an
     * einem eben gefundenen Kopf, ist das ein Lesefehler oder ein Kopfwechsel dazwischen — einmal von vorn, dann werfen.
     */
    async kopf(kennelId: string): Promise<PluginKennelKopf | null> {
        if (typeof kennelId !== 'string' || !kennelId) return null;
        for (let versuch = 0; versuch < KOPF_VERSUCHE; versuch++) {
            const kopf = await this.kennels.getVersionHead(kennelId);
            if (!kopf?.id || !kopf.lineageId) return null;
            const antwort = await this.kennels.getById(kopf.id);
            const daten = antwort.ok ? (antwort.data as (IKennelConfig & Record<string, unknown>) | null) : null;
            if (daten && daten.id === kopf.id) return PluginKennels.kopfAus(kopf.id, kopf.lineageId, daten);
        }
        throw new KennelLesefehler();
    }

    private static kopfAus(id: string, lineageId: string, daten: IKennelConfig & Record<string, unknown>): PluginKennelKopf {
        // Die Lineage steht immer in der ACL: daran haengt die Sperre gepflegter Kennels.
        const acl: AclEntity = Object.freeze({ ...aclOf(daten), id, lineageId });
        const text = (wert: unknown): string | null => (typeof wert === 'string' && wert ? wert : null);
        const mitglieder = [acl.editors, acl.viewers, acl.runners].flatMap((liste) => parseList(liste));
        return Object.freeze({
            lineageId,
            name: text(daten.name),
            besitzerId: text(acl.ownerId),
            eingefroren: isFrozen(acl),
            nurBesitzer: !isCommunityOwned(acl) && effectiveVisibility(acl) === 'private' && mitglieder.length === 0,
            dogIds: Object.freeze(Array.isArray(daten.dogIds) ? daten.dogIds.filter((d): d is string => typeof d === 'string') : []),
            besucherSchreibenVon: text(daten.besucherSchreibenVon),
            recht: (nutzerId: string | null) => PluginKennels.recht(acl, nutzerId),
        });
    }

    private static recht(acl: AclEntity, nutzerId: string | null): PluginKennelRecht {
        const nutzer = PluginKennels.echterNutzer(nutzerId);
        const ctx: AuthCtx = { user: nutzer ? { id: nutzer, email: '', name: null } : null, isSuperUser: false };
        return Object.freeze({
            mitarbeit: nutzer !== null && (acl.ownerId === nutzer || parseList(acl.editors).includes(nutzer)),
            lesen: canRead(acl, ctx),
            ausfuehren: canRun(acl, ctx),
            aendern: canMutate(acl, ctx),
            aendernOhneSperre: canMutate({ ...acl, frozen: false }, ctx),
        });
    }

    geburt(lineageId: string): Promise<string | null> {
        return this.stempel.von(lineageId);
    }

    geburten(lineageIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
        return this.stempel.vonAllen(lineageIds);
    }

    geburtSichern(lineageId: string): Promise<string> {
        return this.stempel.sichern(lineageId);
    }

    async inHand(nutzerId: string): Promise<readonly string[]> {
        const [eigene, editiert] = await Promise.all([
            this.index.kennelKopf.findMany({ where: { ownerId: nutzerId }, select: { lineageId: true } }),
            this.index.kennelKopfZugang.findMany({ where: { userId: nutzerId, rolle: 'editor' }, select: { lineageId: true } }),
        ]);
        return [...new Set([...eigene, ...editiert].map((z) => z.lineageId))];
    }

    async vorhanden(lineageIds: readonly string[]): Promise<ReadonlySet<string>> {
        const ids = [...new Set(lineageIds.filter((id) => typeof id === 'string' && id.length > 0))];
        const da = new Set<string>();
        for (let i = 0; i < ids.length; i += VORHANDEN_STUECK) {
            const zeilen = await this.index.kennelKopf.findMany({
                where: { lineageId: { in: ids.slice(i, i + VORHANDEN_STUECK) } },
                select: { lineageId: true },
            });
            for (const z of zeilen) da.add(z.lineageId);
        }
        return da;
    }

    async vergissErgebnisse(lineageId: string): Promise<void> {
        await this.anschluss?.vergissErgebnisse?.(lineageId);
    }

    // ---------------------------------------------------------------- Lauf als Besitzer

    async pruefeEigenlauf(kennelId: string, besitzerId: string): Promise<PluginEigenlaufPruefung> {
        const anschluss = this.anschluss;
        if (!anschluss) return { ok: false, grund: 'nicht_bereit' };
        const stand = await PluginKennels.laufstand(anschluss.laeufer, kennelId, besitzerId);
        return stand.ok ? { ok: true } : stand;
    }

    async laufeAlsBesitzer(kennelId: string, besitzerId: string, lauf: PluginEigenlauf): Promise<PluginEigenlaufErgebnis> {
        try {
            return await this.laufeGeprueft(kennelId, besitzerId, lauf);
        } catch (err) {
            // Kein Text des Fehlers (er koennte Dog-Code oder Werte tragen), nur sein Name.
            return { ok: false, grund: `lauf_fehler:${err instanceof Error ? err.name : typeof err}` };
        }
    }

    private async laufeGeprueft(kennelId: string, besitzerId: string, lauf: PluginEigenlauf): Promise<PluginEigenlaufErgebnis> {
        const anschluss = this.anschluss;
        if (!anschluss) return { ok: false, grund: 'nicht_bereit' };
        const { signal } = lauf;
        if (signal.aborted) return { ok: false, grund: 'abgebrochen' };
        // Derselbe Stand fuer die Pruefung und den Lauf: nie neuer Code unter der Pruefung eines alten.
        const stand = await PluginKennels.laufstand(anschluss.laeufer, kennelId, besitzerId);
        if (!stand.ok) return stand;
        if (signal.aborted) return { ok: false, grund: 'abgebrochen' };

        const ctx: AuthCtx = { user: { id: besitzerId, email: '', name: null }, isSuperUser: false };
        const pending = anschluss.zulassung?.requestRun(ctx) ?? null;
        // Abbruch nur waehrend des Wartens: die Anfrage verlaesst die Schlange. Nach der Zulassung loest ein Abbruch nichts mehr —
        // close() gaebe sonst den Platz frei, waehrend runKennel noch rechnet.
        const abbrechen = () => pending?.close();
        signal.addEventListener('abort', abbrechen, { once: true });
        try {
            if (pending) {
                const sofort = pending.immediateDenial;
                if (sofort) return PluginKennels.abgewiesen(sofort);
                const ausgang = await pending.outcome;
                if (!ausgang.granted) return PluginKennels.abgewiesen(ausgang.denial);
            }
            signal.removeEventListener('abort', abbrechen);
            if (signal.aborted) return { ok: false, grund: 'abgebrochen' };
            return await PluginKennels.lauf(anschluss.laeufer, stand.config, besitzerId, lauf);
        } finally {
            signal.removeEventListener('abort', abbrechen);
            // Erst nach dem Lauf: der Platz im Topf gilt, solange der Lauf rechnet.
            pending?.close();
        }
    }

    private static async lauf(
        laeufer: KennelLaeufer,
        config: IKennelConfig,
        nutzerId: string,
        { body, vorgabe }: PluginEigenlauf,
    ): Promise<PluginEigenlaufErgebnis> {
        const waves = await laeufer.runKennel(
            config,
            // Die Standard-Query des Kennels (z. B. ein Ziel-Kanal) gilt wie bei jedem Lauf ohne Query.
            laeufer.mergeQueryParams(config.defaultQuery, {}),
            body,
            { userId: nutzerId, isSuperUser: false },
            undefined,
            { source: 'projekt-lauscher' },
            { rohQuery: laeufer.rohQueryFuer(config, {}), weg: 'lauscher', anfrageBody: true, projekt: vorgabe },
        );
        const lead = LeadOutcome.of(waves, config.dogIds?.[0]);
        if (lead.status === 'ok' || lead.status === 'empty') return { ok: true };
        if (lead.memoryPressure) return { ok: false, grund: 'server_beschaeftigt', erneutNachMs: ERNEUT_BESCHAEFTIGT_MS };
        return { ok: false, grund: lead.status === 'not_run' ? 'lead_nicht_gelaufen' : 'lead_fehler' };
    }

    /** Die Kopfversion, wie sie laufen wird — oder warum sie nicht als ihr Besitzer laufen darf (siehe Kopf der Datei). */
    private static async laufstand(laeufer: KennelLaeufer, kennelId: string, besitzerId: string): Promise<Laufstand> {
        const besitzer = PluginKennels.echterNutzer(besitzerId);
        if (!besitzer) return { ok: false, grund: 'ohne_besitzer' };
        const config = await laeufer.loadKennelConfig(kennelId);
        if (!config || PluginKennels.lineageVon(config) !== kennelId) return { ok: false, grund: 'kennel_fehlt' };
        if ((config as { ownerId?: unknown }).ownerId !== besitzer) return { ok: false, grund: 'besitzer_gewechselt' };
        if (BesitzBestaetigung.hatFremdeEditoren(config as unknown as AclEntity)) return { ok: false, grund: 'editoren' };
        if ((config.dogIds ?? []).length === 0) return { ok: false, grund: 'ohne_dogs' };
        const luecke = await laeufer.eigeneHandLuecke(config, besitzer);
        return luecke === null ? { ok: true, config } : { ok: false, grund: luecke };
    }

    private static abgewiesen(denial: AdmissionDenial): PluginEigenlaufErgebnis {
        if (denial.status === 429) {
            return { ok: false, grund: 'zu_viele_laeufe', erneutNachMs: Math.max(0, Math.ceil(denial.retryAfterSec)) * 1000 };
        }
        if (denial.status === 499) return { ok: false, grund: 'abgebrochen' };
        return { ok: false, grund: 'server_beschaeftigt', erneutNachMs: ERNEUT_BESCHAEFTIGT_MS };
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
