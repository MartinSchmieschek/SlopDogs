/**
 * ~~~ LEAD OUTCOME — was der Lead eines Laufs wirklich getan hat ~~~
 *
 * Die Waves allein koennen das nicht sagen: ein Lead, der `null` zurueckgibt, faellt aus der Welle
 * (der Harvester nimmt nur `collected != undefined || __error`), genauso wie ein Lead, der nie lief.
 * Und ein Lead mit Fehler steht MIT `result === undefined` darin — frueher wurde daraus HTTP 200 mit
 * leerem Rumpf. Deshalb entscheidet runKennel den Ausgang einmal aus der Season und haengt ihn an die
 * Waves (WeakMap, kein Feld im JSON). Jeder Weg nach aussen (/k/, /execute, openapi.json, MCP) liest
 * denselben Ausgang:
 *
 *   ok       — Lead lief ohne Fehler und lieferte einen Wert.
 *   empty    — Lead lief ohne Fehler und lieferte null/undefined: eine gueltige Antwort "nichts".
 *   failed   — Lead traegt einen Fehler (auch einen leeren Text). `memoryPressure`: der Speicher-Waechter
 *              hat ihn abgewiesen — ein voruebergehender Zustand des Servers, kein Fehler des Kennels.
 *   not_run  — Lead lief nie (nicht bereit, weil Eltern fehlten, oder nicht erlaubt in diesem Kennel).
 *
 * Datei-Ausgabe (Teil 7, core 0.3.7): `datei` ist das DateiErgebnis des Leads (aus der Season, also die Instanz mit Inhalt —
 * auch wenn der Scrub der Waves sie zur Sicht gemacht hat). `dateiFehler` traegt Status und Code, wenn der Lead mit einem
 * DateiAusgabeFehler scheiterte (`__dateiFehler` am Dog, vom Harvester gesetzt) — /k/ antwortet dann mit diesem Status.
 */

import { DATEI_FEHLER_STATUS, DateiErgebnis, type IHuntingSeason } from '@martinschmieschek/slopdogs-core';
import { DOG_MEMPRESSURE_MARKER, SerializedDog } from '@martinschmieschek/slopdogs-core/runtime';
import type { NodeEntry, Waves } from './WavesConverter';

export type LeadStatus = 'ok' | 'empty' | 'failed' | 'not_run';

/** Status und Code eines gescheiterten Datei-Leads (DateiAusgabeFehler). */
export interface LeadDateiFehler {
    readonly code: string;
    readonly status: number;
}

export class LeadOutcome {
    private static readonly attached = new WeakMap<object, LeadOutcome>();

    private constructor(
        readonly status: LeadStatus,
        readonly result: unknown,
        /** Fehlertext (nur `failed`) — kann Dog-Namen und Code-Stellen tragen: nur an READ-Leser. */
        readonly error: string | undefined,
        /** Der Knoten in den Waves, wenn es einen gibt. */
        readonly node: NodeEntry | null,
        /** Das DateiErgebnis des Leads (nur `ok`) — sonst null. */
        readonly datei: DateiErgebnis | null = null,
        /** Status und Code eines DateiAusgabeFehlers (nur `failed`) — sonst null. */
        readonly dateiFehler: LeadDateiFehler | null = null,
    ) {}

    /** Der Speicher-Waechter hat den Lead abgewiesen (DOG_MEMPRESSURE_MARKER). */
    get memoryPressure(): boolean {
        return this.status === 'failed' && typeof this.error === 'string' && this.error.includes(DOG_MEMPRESSURE_MARKER);
    }

    get failed(): boolean {
        return this.status === 'failed' || this.status === 'not_run';
    }

    /** Aus der Season eines Laufs — die genaue Quelle. */
    static fromRun(waves: Waves, season: IHuntingSeason, leadRef: string | undefined): LeadOutcome {
        if (!leadRef) return new LeadOutcome('not_run', undefined, undefined, null);
        const node = LeadOutcome.findNode(waves, leadRef);
        const dog: any = season.exhausted.find((d) => LeadOutcome.matchesDog(d, leadRef));
        if (dog && (dog as any).__error !== undefined) {
            // Nur der Text aus den Waves: der ist schon von Schluessel-Werten bereinigt (KeyRunState).
            const text = node?.error ? String(node.error) : '';
            return new LeadOutcome(
                'failed',
                undefined,
                text || 'lead failed without a message',
                node,
                null,
                LeadOutcome.dateiFehlerVon((dog as { __dateiFehler?: unknown }).__dateiFehler),
            );
        }
        if (node) {
            if (node.error) return new LeadOutcome('failed', undefined, String(node.error), node);
            if (node.result === undefined || node.result === null) return new LeadOutcome('empty', null, undefined, node);
            // Die Instanz aus der Season: der Scrub der Waves macht aus einer Datei mit Schluesselwert in der Sicht nur die Sicht.
            const collected = (dog as { collected?: unknown } | undefined)?.collected;
            const datei = collected instanceof DateiErgebnis ? collected : node.result instanceof DateiErgebnis ? node.result : null;
            return new LeadOutcome('ok', node.result, undefined, node, datei);
        }
        // Nicht in den Waves, aber gelaufen: der Lead gab null/undefined zurueck.
        if (dog) return new LeadOutcome('empty', null, undefined, null);
        return new LeadOutcome('not_run', undefined, undefined, null);
    }

    /** Nur aus den Waves (ohne Season) — fuer Waves, an denen kein Ausgang haengt. */
    static fromWaves(waves: Waves, leadRef: string | undefined): LeadOutcome {
        const node = leadRef ? LeadOutcome.findNode(waves, leadRef) : null;
        if (!node) return new LeadOutcome('not_run', undefined, undefined, null);
        if (node.error) return new LeadOutcome('failed', undefined, String(node.error), node);
        return node.result === undefined || node.result === null
            ? new LeadOutcome('empty', null, undefined, node)
            : new LeadOutcome('ok', node.result, undefined, node, node.result instanceof DateiErgebnis ? node.result : null);
    }

    /** `__dateiFehler` eines Dogs, nur in der erlaubten Form (Code `a-z_`, Status aus DATEI_FEHLER_STATUS). */
    private static dateiFehlerVon(raw: unknown): LeadDateiFehler | null {
        const f = raw as { code?: unknown; status?: unknown } | null | undefined;
        if (!f || typeof f !== 'object') return null;
        if (typeof f.code !== 'string' || !/^[a-z][a-z0-9_]{0,47}$/.test(f.code)) return null;
        if (typeof f.status !== 'number' || !DATEI_FEHLER_STATUS.includes(f.status)) return null;
        return { code: f.code, status: f.status };
    }

    static attach(waves: Waves, outcome: LeadOutcome): void {
        LeadOutcome.attached.set(waves, outcome);
    }

    /** Der angehaengte Ausgang, sonst aus den Waves abgeleitet. */
    static of(waves: Waves, leadRef: string | undefined): LeadOutcome {
        return LeadOutcome.attached.get(waves) ?? LeadOutcome.fromWaves(waves, leadRef);
    }

    /** Dieselbe Trefferregel wie findLeadNodeEntry / KennelRunHandler.findDogInWaves. */
    private static findNode(waves: Waves, leadRef: string): NodeEntry | null {
        const searchId = leadRef.startsWith('base:') ? leadRef.substring(5) : leadRef;
        for (const wave of waves) {
            for (const node of wave) {
                if (
                    node.id === searchId ||
                    node.id === leadRef ||
                    (node.lineageId != null && (node.lineageId === searchId || node.lineageId === leadRef))
                ) {
                    return node;
                }
            }
        }
        return null;
    }

    private static matchesDog(dog: any, leadRef: string): boolean {
        const searchId = leadRef.startsWith('base:') ? leadRef.substring(5) : leadRef;
        if (dog instanceof SerializedDog) {
            return dog.storageId === searchId || dog.storageId === leadRef || dog.lineageId === searchId || dog.lineageId === leadRef;
        }
        return dog?.name === searchId || dog?.name === leadRef;
    }
}
