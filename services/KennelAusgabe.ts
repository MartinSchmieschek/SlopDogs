// KennelAusgabe — welche Art von Ausgabe der Lead eines Kennels liefert. Dieselbe Weiche entscheidet, was /k/<id> ausliefert
// (KennelRunHandler.sendResult), was der Ergebnis-Cache als contentKind ablegt, und was Liste, get_kennel und list_kennels als
// `ausgabe` zeigen:
//   lobby    — { snapshot, live }: der Browser bekommt das HTML (live), API-Clients den JSON-Snapshot;
//   html     — ein HTML-String (text/html), eine Webseite;
//   markdown — ein Markdown-String (text/markdown);
//   json     — alles andere (application/json).
// Festgehalten wird nur, was ein Standard-Lauf liefert (standardEingabe): ein Hinweis, keine Zusage fuer jede Eingabe.
import { isHtmlResultString, isMarkdownResultString } from './leadResultStringFormat';
import type { LeadOutcome } from './LeadOutcome';
import type { IKennelKopfStore } from '../store/IKennelKopfStore';

export const KENNEL_AUSGABEN = ['html', 'lobby', 'markdown', 'json'] as const;

export type KennelAusgabeArt = (typeof KENNEL_AUSGABEN)[number];

/** Fuer Agenten (MCP-Beschreibungen): was `ausgabe` heisst. */
export const KENNEL_AUSGABE_HELP =
    "`ausgabe` is a hint, not a promise: the kind of output the lead delivered on its last observed run with the kennel's " +
    'default input (no own query, no own body): "html" (a web page — link it), "lobby" (a live page for browsers, JSON snapshot ' +
    'for API clients), "markdown" (text/markdown) or "json" (data — query it); null means no such run has been observed yet.';

/** Ein Aufruf, an dem eine Art beobachtet wurde — Adresse, Version und was der Aufrufer selbst mitgab. */
export interface KennelAusgabeAufruf {
    /** Die Adresse des Aufrufs (Pfad-ID bzw. MCP `id`). */
    adresse: unknown;
    /** `?version=` (MCP: keine). */
    version: unknown;
    /** Die Query-Schluessel des Aufrufers (ohne die Vorgaben des Kennels). */
    query: readonly string[];
    /** Hat der Aufrufer einen eigenen Body geschickt? HTTP: jeder POST — ohne Rumpf laeuft er mit `{}` statt defaultBody. */
    eigenerBody: boolean;
}

/** Lead-Yield mit { snapshot, live } — Lobby-Konvention fuer den Socket-Dog. */
function isLobbyLeadShape(v: unknown): v is { snapshot: object; live: string } {
    const r = v as { live?: unknown; snapshot?: unknown } | null;
    return !!r && typeof r === 'object' && typeof r.live === 'string' && typeof r.snapshot === 'object' && r.snapshot !== null;
}

export class KennelAusgabe {
    /** Query-Schluessel, die bei einer Lobby nur die Auslieferung waehlen (JSON-Snapshot statt HTML), nicht die Art. */
    private static readonly LOBBY_AUSLIEFERUNG: ReadonlySet<string> = new Set(['format', 'data']);

    /** Die Art eines Lead-Ergebnisses — die Weiche von sendResult. */
    static artVon(result: unknown): KennelAusgabeArt {
        if (isLobbyLeadShape(result)) return 'lobby';
        if (typeof result === 'string' && isHtmlResultString(result)) return 'html';
        if (typeof result === 'string' && isMarkdownResultString(result)) return 'markdown';
        return 'json';
    }

    /** Die Art eines Lead-Ausgangs — null ohne Wert (empty, failed, not_run) und bei einer Datei: die halten nichts fest. */
    static desAusgangs(outcome: Pick<LeadOutcome, 'status' | 'result' | 'datei'>): KennelAusgabeArt | null {
        return outcome.status === 'ok' && !outcome.datei ? KennelAusgabe.artVon(outcome.result) : null;
    }

    /**
     * Lief der Aufruf mit der Standard-Eingabe des Kennels? Kein eigener Body, keine eigene Query — ausser `version` (eigens
     * geprueft) und, wenn die Art lobby ist, `format`/`data`: die waehlen nur, ob HTML oder Snapshot ausgeliefert wird.
     */
    static standardEingabe(aufruf: KennelAusgabeAufruf, art: KennelAusgabeArt): boolean {
        if (aufruf.eigenerBody) return false;
        return aufruf.query.every((key) => key === 'version' || (art === 'lobby' && KennelAusgabe.LOBBY_AUSLIEFERUNG.has(key)));
    }

    /** Ein HTTP-Aufruf (/k/, /execute, /run): Pfad-ID, `?version=`, Query-Schluessel; ein POST bringt seinen Body mit. */
    static httpAufruf(req: { method?: string; params?: { id?: unknown }; query?: object }): KennelAusgabeAufruf {
        return {
            adresse: req.params?.id,
            version: (req.query as { version?: unknown } | undefined)?.version,
            query: Object.keys(req.query ?? {}),
            eigenerBody: req.method === 'POST',
        };
    }

    /** Ein MCP-Aufruf (execute_kennel, run_kennel): `id`, Schluessel von `query`, ein mitgegebener `body`. */
    static mcpAufruf(args: { id?: unknown; query?: unknown; body?: unknown }): KennelAusgabeAufruf {
        const query = args.query && typeof args.query === 'object' ? Object.keys(args.query) : [];
        return { adresse: String(args.id), version: undefined, query, eigenerBody: args.body !== undefined };
    }

    /** Ein gespeicherter oder abgefragter Wert; alles Unbekannte ist null. */
    static parse(raw: unknown): KennelAusgabeArt | null {
        return KENNEL_AUSGABEN.includes(raw as KennelAusgabeArt) ? (raw as KennelAusgabeArt) : null;
    }

    /**
     * Die gespeicherte Art der Lineage eines Kennels (Kopfzeile in KennelKopf) — null ohne Lauf oder ohne Kopf. Der Wert dient
     * nur der Anzeige: ein Lesefehler ergibt null (mit Warnung) statt einer gescheiterten Antwort.
     */
    static async vonKopf(
        store: Pick<IKennelKopfStore, 'findKennelHeads'>,
        kennel: { id: string; lineageId?: unknown },
    ): Promise<KennelAusgabeArt | null> {
        const lineage = typeof kennel.lineageId === 'string' && kennel.lineageId ? kennel.lineageId : kennel.id;
        try {
            const [kopf] = await store.findKennelHeads([lineage]);
            return kopf?.ausgabe ?? null;
        } catch (err) {
            console.warn(`[KennelAusgabe] ${lineage}: Art nicht gelesen — ${(err as Error)?.message ?? err}`);
            return null;
        }
    }
}
