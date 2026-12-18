// KennelKopfRegel — die EINE Regel, welche Version einer Kennel-Lineage ihr Kopf ist, und was die Tabelle KennelKopf
// aus diesem Kopf ableitet. Vorher gab es drei Regeln (Befund B8: Liste, findLatestByType/findReferenceHeads,
// findLatestKennelCrews); Liste, Referenzindex, Coverage und Aufloesung per lineageId lesen jetzt diesen einen Kopf.
//
// Die Regel ist die der Liste von heute (KennelController.pickLatestKennelStoreRow bis 12/2026):
//   1. Blaetter der parentId-Kette bevorzugen (eine Version, auf die keine andere zeigt),
//   2. dann max(createdAt, updatedAt) — ein heal hebt updatedAt,
//   3. bei Gleichstand die groessere id (String-Vergleich).
// Zeilen ohne Kennel-Spalten (Altbestand, formatTypeRow zeigt dort weder parentId noch updatedAt) zaehlen nur mit
// createdAt und machen keine andere Zeile zum Nicht-Blatt — genau wie bisher.
import { effectiveVisibility, parseList, type Visibility } from '../mcp/auth/visibility';

/** Eine Version, nur Kopf-Metadaten. parentId/updatedAt undefined, wo die Zeile keine Kennel-Form hat. */
export interface KennelVersionKopfdaten {
    id: string;
    lineageId: string | null;
    parentId?: string | null;
    createdAt: Date | string | null;
    updatedAt?: Date | string | null;
}

/** Die schmalen Spalten der Kopfzeile, aus denen KennelKopf abgeleitet wird (kein task/nodes/edges/defaults). */
export interface KennelKopfQuelle {
    id: string;
    lineageId: string | null;
    name: string | null;
    emoji: string | null;
    description: string | null;
    visibility: string | null;
    ownerId: string | null;
    editors: string | null;
    viewers: string | null;
    runners: string | null;
    frozen: boolean;
    /** Projekt der Kopfversion (services/KennelProjekt.ts) — Filter und Etikett. */
    projekt: string | null;
    createdAt: Date | null;
    updatedAt: Date | null;
}

/** Die Kopf-Spalten einer KennelKopf-Zeile — ohne die Zahlen (die pflegen Flush und Bewertung). */
export interface KennelKopfDaten {
    lineageId: string;
    versionId: string;
    kennelForm: boolean;
    versionCount: number;
    stampMs: number;
    name: string | null;
    emoji: string | null;
    description: string | null;
    visibility: string | null;
    effectiveVisibility: Visibility;
    ownerId: string | null;
    editors: string | null;
    viewers: string | null;
    runners: string | null;
    frozen: boolean;
    createdAt: Date | null;
    updatedAt: Date | null;
    sortName: string;
    sortCreatedMs: number;
    sortUpdatedMs: number;
    searchText: string;
    projekt: string | null;
}

export type KennelKopfRolle = 'editor' | 'viewer' | 'runner';

export interface KennelKopfZugangZeile {
    lineageId: string;
    userId: string;
    rolle: KennelKopfRolle;
}

/** Trennt die Felder im Suchtext: ein Suchbegriff soll nie ueber eine Feldgrenze hinweg treffen. */
const SEARCH_SEPARATOR = '\u001f';

export class KennelKopfRegel {
    static readonly KENNEL_TYPE = 'KennelConfig';

    /** Der Gruppenschluessel einer Version — wie die Liste gruppiert: Spalte lineageId, sonst die id. */
    static keyOf(row: { id: string; lineageId?: string | null }): string {
        return row.lineageId || row.id;
    }

    /** max(createdAt, updatedAt) in ms; fehlende Werte zaehlen 0 (SQLite rundet auf Sekunden, daher beide). */
    static rankMs(row: { createdAt?: unknown; updatedAt?: unknown }): number {
        const c = row?.createdAt ? new Date(row.createdAt as string).getTime() : 0;
        const u = row?.updatedAt ? new Date(row.updatedAt as string).getTime() : 0;
        return Math.max(c, u);
    }

    /** Der Kopf einer Lineage (Regel oben). Wirft bei leerer Menge. */
    static pick<T extends { id: unknown; parentId?: unknown; createdAt?: unknown; updatedAt?: unknown }>(rows: T[]): T {
        if (!rows?.length) {
            throw new Error('KennelKopfRegel.pick: empty');
        }
        if (rows.length === 1) {
            return rows[0];
        }
        const leaves = rows.filter((r) => !rows.some((x) => x.parentId === r.id));
        const candidates = leaves.length > 0 ? leaves : rows;
        return candidates.reduce((best, cur) => {
            const bt = KennelKopfRegel.rankMs(best);
            const ct = KennelKopfRegel.rankMs(cur);
            if (ct > bt) return cur;
            if (ct < bt) return best;
            return String(cur.id) > String(best.id) ? cur : best;
        });
    }

    /** Versionen nach Gruppenschluessel — nur die gefragten Schluessel (die SQL-Auswahl kann mehr liefern). */
    static groupByKey<T extends { id: string; lineageId?: string | null }>(rows: T[], keys?: Iterable<string>): Map<string, T[]> {
        const wanted = keys ? new Set(keys) : null;
        const groups = new Map<string, T[]>();
        for (const row of rows) {
            const key = KennelKopfRegel.keyOf(row);
            if (wanted && !wanted.has(key)) continue;
            const group = groups.get(key);
            if (group) group.push(row);
            else groups.set(key, [row]);
        }
        return groups;
    }

    /** Fingerabdruck einer Lineage fuer den Abgleich: groesster Rang ueber alle Versionen. */
    static stampOf(rows: KennelVersionKopfdaten[]): number {
        return rows.reduce((max, r) => Math.max(max, KennelKopfRegel.rankMs(r)), 0);
    }

    /**
     * Die Kopf-Spalten aus der Kopfzeile. Ohne Kennel-Form zeigt die Liste weder Namen noch Beschreibung, Emoji oder
     * updatedAt (formatTypeRow) — die Ableitung folgt dem, damit Sortierung und Suche sehen, was die Liste zeigt.
     */
    static datenOf(key: string, versions: KennelVersionKopfdaten[], head: KennelKopfQuelle, kennelForm: boolean): KennelKopfDaten {
        const name = kennelForm ? (head.name ?? null) : null;
        const description = kennelForm ? (head.description ?? null) : null;
        const emoji = kennelForm ? (head.emoji ?? null) : null;
        const updatedAt = kennelForm ? (head.updatedAt ?? null) : null;
        const projekt = kennelForm ? (head.projekt ?? null) : null;
        const createdMs = KennelKopfRegel.timeMs(head.createdAt);
        const updatedMs = updatedAt ? KennelKopfRegel.timeMs(updatedAt) : createdMs;
        return {
            lineageId: key,
            versionId: head.id,
            kennelForm,
            versionCount: versions.length,
            stampMs: KennelKopfRegel.stampOf(versions),
            name,
            emoji,
            description,
            visibility: head.visibility ?? null,
            effectiveVisibility: effectiveVisibility({ visibility: head.visibility, ownerId: head.ownerId }),
            ownerId: head.ownerId ?? null,
            editors: head.editors ?? null,
            viewers: head.viewers ?? null,
            runners: head.runners ?? null,
            frozen: Boolean(head.frozen),
            createdAt: head.createdAt ?? null,
            updatedAt,
            sortName: String(name ?? '').toLowerCase(),
            sortCreatedMs: createdMs,
            sortUpdatedMs: updatedMs,
            searchText: KennelKopfRegel.searchTextOf(name, description, head.lineageId, projekt),
            projekt,
        };
    }

    /** Die Zugangszeilen (Editoren, Leser, Runner) der Kopfzeile — dieselbe Zerlegung wie canRead/canRun. */
    static zugangOf(key: string, head: Pick<KennelKopfQuelle, 'editors' | 'viewers' | 'runners'>): KennelKopfZugangZeile[] {
        const rows: KennelKopfZugangZeile[] = [];
        const seen = new Set<string>();
        const add = (rolle: KennelKopfRolle, list: string | null) => {
            for (const userId of parseList(list)) {
                const id = `${rolle}\u0000${userId}`;
                if (seen.has(id)) continue;
                seen.add(id);
                rows.push({ lineageId: key, userId, rolle });
            }
        };
        add('editor', head.editors);
        add('viewer', head.viewers);
        add('runner', head.runners);
        return rows;
    }

    /**
     * Was die Liste durchsucht (ListQuery: name, displayName, description, lineageId — Kennels tragen keinen
     * displayName), kleingeschrieben wie dort. lineageId ist die Spalte der Kopfzeile (Altbestand: keine). Das Projekt
     * steht hinten und nur, wenn gesetzt — der Suchtext des Altbestands bleibt gleich.
     */
    static searchTextOf(name: string | null, description: string | null, lineageId: string | null, projekt: string | null = null): string {
        return [name, description, lineageId, projekt]
            .filter((v): v is string => typeof v === 'string')
            .map((v) => v.toLowerCase())
            .join(SEARCH_SEPARATOR);
    }

    /** Wie ListQuery.sortValue: ungueltig oder fehlend = 0. */
    private static timeMs(value: Date | string | null | undefined): number {
        const time = value ? new Date(value).getTime() : 0;
        return Number.isFinite(time) ? time : 0;
    }
}
