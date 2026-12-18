// KennelListe — die Kennel-Liste per Datenbank (PLAN Teil 1, 10-0 14.12.: "die datenbank muss richtig abgefragt
// werden"). Ein Dienst fuer alle Leser: REST GET /api/kennels, MCP list_kennels und die Landing.
//
// Rechte, Suche, Filter, Sortierung, LIMIT/OFFSET und COUNT laufen in SQL auf der Tabelle KennelKopf (eine Zeile je
// Lineage, gesetzt beim Schreiben). Geladen werden danach nur die Kopfversionen der Seite, schlank: ohne task, nodes,
// edges und defaultBody. Die Sicht je Eintrag (READ: withMyRights, RUN: runView) entsteht wie bisher in JS aus den
// Rechte-Spalten der Kopfversion — dieselben Funktionen, dieselben Felder.
//
// `total` zaehlt mit derselben Bedingung wie die Seite, Rechte eingeschlossen: es verraet nicht, wie viele fremde
// private Kennels es gibt.
import type { AuthCtx } from '../mcp/auth/middleware';
import { accessOf, runView, withMyRights, type Access } from '../mcp/auth/visibility';
import type { ListQuery } from '../api/routes/ListQuery';
import type { KennelController } from '../api/KennelController';
import type { IKennelKopfStore, KennelKopfAbfrage, KennelKopfSortierung } from '../store/IKennelKopfStore';
import type { KennelStatsService } from './KennelStatsService';
import type { KennelFavoriteService } from './KennelFavoriteService';
import type { IKennelConfig } from '@martinschmieschek/slopdogs-core/runtime';
import type { KennelAusgabeArt } from './KennelAusgabe';
import { KennelKopfRegel } from '../store/KennelKopfRegel';

/** Ein Listeneintrag nach der Sicht des Aufrufers (withMyRights oder runView). */
type Sicht = Record<string, unknown> & { id: string; lineageId?: string };

export interface KennelListeEintrag {
    /** Die Kopfversion als Listen-Entitaet (schlank, mit Rechte-Spalten). */
    entity: IKennelConfig;
    /** Was der Aufrufer darf: READ sieht die Konfiguration der Liste, RUN nur Name, Emoji, Beschreibung. */
    access: Exclude<Access, 'none'>;
    /** Zuletzt beobachtete Art der Lead-Ausgabe (KennelKopf.ausgabe) — eine Eigenschaft wie der Name, fuer READ und RUN. */
    ausgabe: KennelAusgabeArt | null;
}

export interface KennelListeSeite {
    eintraege: KennelListeEintrag[];
    /** Anzahl nach Rechten und Filtern; ohne limit die Laenge der Liste. */
    total: number;
}

export class KennelListe {
    /** Groesster offset, den SQL sicher bindet (int4) — weit jenseits jedes Bestands. */
    static readonly MAX_OFFSET = 2_147_483_647;

    constructor(
        private readonly store: IKennelKopfStore,
        private readonly kennels: KennelController,
        private readonly stats: KennelStatsService,
        private readonly favorites: KennelFavoriteService | null = null,
    ) {}

    /** Eine Seite der Liste fuer diesen Aufrufer — Reihenfolge und total aus SQL. */
    async seite(query: ListQuery, ctx: AuthCtx | undefined): Promise<KennelListeSeite> {
        const { rows, total } = await this.store.queryKennelHeads(await this.abfrageOf(query, ctx));
        const ausgaben = new Map(rows.map((r) => [r.lineageId, r.ausgabe ?? null]));
        const eintraege: KennelListeEintrag[] = [];
        for (const entity of await this.kennels.entitiesOf(rows)) {
            // Die Kopfversion selbst entscheidet: aendert ein gleichzeitiger Save die Rechte, faellt der Eintrag lieber weg.
            const access = accessOf(entity, ctx);
            const ausgabe = ausgaben.get(KennelKopfRegel.keyOf(entity as { id: string; lineageId?: string | null })) ?? null;
            if (access !== 'none') eintraege.push({ entity, access, ausgabe });
        }
        return { eintraege, total: total ?? eintraege.length };
    }

    /**
     * Die Antwort von GET /api/kennels: der Umschlag von ListQuery (ohne limit `{ok, data}`, mit limit dazu total, limit,
     * offset). Je Eintrag die Sicht wie bisher, `stats` und — mit Favoriten-Dienst — `favorite`.
     */
    async rest(query: ListQuery, ctx: AuthCtx | undefined): Promise<Record<string, unknown>> {
        const seite = await this.seite(query, ctx);
        const views = seite.eintraege.map(({ entity, access, ausgabe }): Sicht => ({
            ...(access === 'read' ? (withMyRights(entity, ctx) as unknown as Sicht) : (runView(entity, ctx) as Sicht)),
            ausgabe,
        }));
        await this.stats.attachPage(views);
        if (this.favorites) await this.favorites.attach(views, ctx);
        return query.envelope({ data: views, total: seite.total });
    }

    /**
     * Kandidaten der Landing (anonym, public und run-only): `calls30d` nach ranked30d, dann ranked; `rating` nach Score,
     * dann Anzahl — bis `limit` plus Gleichstand an der Grenze. Feinordnung und Schnitt macht die Landing.
     */
    async landingKandidaten(art: 'calls30d' | 'rating', limit: number): Promise<IKennelConfig[]> {
        const ratingMean = art === 'rating' ? await this.stats.ratingMean() : 0;
        const heads = await this.store.findKennelLandingHeads(art, this.stats.sinceDay(), ratingMean, limit);
        return this.kennels.entitiesOf(heads);
    }

    /** ListQuery und Aufrufer als SQL-Abfrage. */
    private async abfrageOf(query: ListQuery, ctx: AuthCtx | undefined): Promise<KennelKopfAbfrage> {
        const sortierung = KennelListe.sortierungOf(query.sort);
        return {
            leser: { superUser: ctx?.isSuperUser === true, userId: ctx?.user?.id ?? null },
            nurEigene: query.mineOnly,
            nurFavoriten: query.favoritesOnly,
            suche: query.search,
            minStars: query.minStars,
            minCalls: query.minCalls,
            // Kennels tragen kein proven-Abzeichen und keine reliability: diese Filter liessen schon bisher nichts durch.
            nichts: query.provenOnly || query.minReliability !== null,
            usage: query.usage,
            ausgabe: query.ausgabe,
            projekt: query.projekt,
            sortierung,
            richtung: query.dir,
            nachAufrufen: query.usage === 'top' && !query.sortGiven,
            limit: query.limit,
            // Ein riesiger offset (1e19, 1e300) laeuft in SQL ueber; jenseits davon ist die Seite ohnehin leer.
            offset: Math.min(query.offset, KennelListe.MAX_OFFSET),
            mitTotal: query.isPaged,
            sinceDay: this.stats.sinceDay(),
            ratingMean: sortierung === 'rating' ? await this.stats.ratingMean() : 0,
        };
    }

    /** proven/reuse gibt es an Kennels nicht (Wert 0 fuer alle) — dann entscheidet nur die id. */
    private static sortierungOf(sort: ListQuery['sort']): KennelKopfSortierung {
        return sort === 'proven' || sort === 'reuse' ? 'konstant' : sort;
    }
}
