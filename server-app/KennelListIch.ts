// KennelListIch — wer fragt die Kennel-Liste ab, und wohin fuehrt seine eigene Liste? GET /api/kennels traegt beides im
// Umschlag (`ich`, `ichListe`), damit die Seite der Kennel-Liste ohne /auth/me und ohne /api/kennel-list auskommt: eine
// Rundreise statt drei. Die Liste kennt den Nutzer ohnehin (Rechte, mine, favorite, myRights) — wie MCP list_kennels.
//
// - anonym (auch der Dev-Super-User ohne Nutzer): `ich: null`, `ichListe: null`;
// - angemeldet: `{ id, name }` — nur, was die Seite zeigt; kein Bild und keine Mail (Nira C5: jeder Bearer-Client sieht
//   den Umschlag, die Seite zeigt nur den Anfangsbuchstaben);
// - lokaler Modus: `{ lokal: true }`.
// `ichListe`: die eigene Liste (Kontoseite, Tabelle UserPage) als Lineage-ID, sonst null.
import type { AuthCtx } from '../mcp/auth/middleware';

export type KennelListIchView = { id: string; name: string | null } | { lokal: true };

export interface KennelListIchDeps {
    /** Die eigene Liste des Aufrufers (MyPagesRedirect), oder null. */
    ownListOf(ctx: AuthCtx | undefined): Promise<string | null>;
}

export class KennelListIch {
    constructor(private readonly deps: KennelListIchDeps) {}

    /** `ich` und `ichListe` fuer den Umschlag von GET /api/kennels. Ein Fehler bei der Liste: null, nie ein 500. */
    async of(ctx: AuthCtx | undefined): Promise<{ ich: KennelListIchView | null; ichListe: string | null }> {
        const user = ctx?.user;
        if (!user?.id) return { ich: null, ichListe: null };
        const ichListe = await this.deps.ownListOf(ctx).catch(() => null);
        if (ctx?.via === 'local') return { ich: { lokal: true }, ichListe };
        return { ich: { id: user.id, name: user.name ?? null }, ichListe };
    }
}
