// VersionsBaum — der Versionsbaum einer Lineage ohne Inhalt (0.12.0): je Version nur id, lineageId, parentId, createdAt,
// version und name, neueste zuerst. REST `GET /api/kennels/:id/versions?inhalt=0` und `GET /api/nodes/:id/versions?inhalt=0`,
// MCP get_kennel_versions und get_node_versions { inhalt: false }. Gelesen wird per Store.findVersionTree — nie task,
// nodes, dogIds oder die Konfig im Ganzen.
import type { VersionsBaumZeile } from '../store/IStore';

/** Ein Eintrag im Versionsbaum — die Form der Antwort (Vertrag 0.12.0, Reihenfolge der Schluessel fest). */
export interface VersionsBaumEintrag {
    id: string;
    lineageId: string | null;
    parentId: string | null;
    createdAt: Date | null;
    version: number;
    name: string | null;
}

export class VersionsBaum {
    /**
     * Will der Aufrufer den Baum ohne Inhalt? Nur `0` und `false` (als Text aus dem Query-String oder als Wert aus MCP);
     * alles andere — fehlend, doppelt, `1`, `nein` — laesst die Antwort wie bisher (volle Historie).
     */
    static ohneInhalt(wert: unknown): boolean {
        return wert === false || wert === 0 || wert === '0' || wert === 'false';
    }

    /** Ein Eintrag aus einer Store-Zeile; Name und Nummer bestimmt der Controller (Kennel: Spalte name und 0, Dog: displayName). */
    static eintrag(zeile: VersionsBaumZeile, name: string | null, version: number): VersionsBaumEintrag {
        return {
            id: zeile.id,
            lineageId: zeile.lineageId,
            parentId: zeile.parentId,
            createdAt: zeile.createdAt,
            version,
            name,
        };
    }
}
