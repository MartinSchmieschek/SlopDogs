// KennelBrief — der Brief einer Kennel-Version (0.12.0): task und die Notizen der Knoten (nodes[].comment) genau dieser
// Version, dazu ihre Stellung im Baum. REST `GET /api/kennels/:id/brief[?version=<GUID>]`, MCP get_kennel_brief.
// Der Brief ist versionsabhaengig: ohne version der Kopf, mit version genau diese Version derselben Lineage. Die Rechte
// kommen immer vom Kopf (KennelController.getBrief) — nie von der gelesenen Version.

/** Eine Notiz: der Knoten (nodes[].id = der dogIds-Eintrag, den er beschreibt) und sein Kommentar. */
export interface KennelNotiz {
    dogId: string;
    comment: string;
}

/** Die Antwort (Vertrag 0.12.0, Reihenfolge der Schluessel fest). */
export interface KennelBriefDaten {
    versionId: string;
    lineageId: string;
    createdAt: string | null;
    parentId: string | null;
    task: string | null;
    notizen: KennelNotiz[];
}

/** Was der Brief von einer Kennel-Zeile braucht (Form von findRowsByIds: nodes als JSON-Text). */
export interface KennelBriefQuelle {
    id: string;
    parentId?: string | null;
    createdAt?: Date | string | null;
    task?: string | null;
    nodes?: unknown;
}

export class KennelBrief {
    /** Der Brief einer Version; `lineageId` ist der Schluessel der Lineage (KennelKopfRegel.keyOf). */
    static aus(zeile: KennelBriefQuelle, lineageId: string): KennelBriefDaten {
        return {
            versionId: zeile.id,
            lineageId,
            createdAt: KennelBrief.zeit(zeile.createdAt),
            parentId: zeile.parentId ?? null,
            task: typeof zeile.task === 'string' && zeile.task.length > 0 ? zeile.task : null,
            notizen: KennelBrief.notizenAus(zeile.nodes),
        };
    }

    /**
     * Die Notizen in Knoten-Reihenfolge: jeder Knoten mit String-id und nicht leerem String-comment. nodes kommt als
     * JSON-Text (Spalte) oder schon als Array; kaputtes JSON oder etwas anderes als ein Array ergibt keine Notizen.
     */
    static notizenAus(nodes: unknown): KennelNotiz[] {
        let liste: unknown = nodes;
        if (typeof nodes === 'string') {
            if (nodes.trim() === '') return [];
            try {
                liste = JSON.parse(nodes);
            } catch {
                return [];
            }
        }
        if (!Array.isArray(liste)) return [];
        const notizen: KennelNotiz[] = [];
        for (const knoten of liste) {
            if (!knoten || typeof knoten !== 'object') continue;
            const { id, comment } = knoten as { id?: unknown; comment?: unknown };
            if (typeof id !== 'string' || typeof comment !== 'string' || comment.length === 0) continue;
            notizen.push({ dogId: id, comment });
        }
        return notizen;
    }

    private static zeit(wert: Date | string | null | undefined): string | null {
        if (!wert) return null;
        const datum = new Date(wert);
        return Number.isFinite(datum.getTime()) ? datum.toISOString() : null;
    }
}
