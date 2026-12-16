// Policy-Fix (core 0.3.9): ein API-Schluessel, den ein Base-Dog aus einem Plugin-Paket deklariert (`static anmeldung`,
// art apiKey), gehoert diesem Paket.
//
//   - Dog-Code (keys.fetch) bekommt ihn nie — auch nicht ueber eine Kennel-Freigabe. Sonst schickte fremder Code in einem
//     Kennel, den der Nutzer nur ausfuehrt, mit dessen Bot-Token Nachrichten (Boreal, Befund aus Punkt 3).
//   - Base-Dogs bekommen ihn im Lauf nur, wenn ihre Klasse aus genau diesem Paket stammt, und nur als eigenen Schluessel
//     des Ausfuehrenden (kein Besucher-Schluessel des Kennel-Besitzers).
//   - Das Plugin selbst liest ihn ueber `host.schluessel` nur fuer seine eigenen Aliase.
//
// Reserviert werden nur Aliase aus Paketen, die ein registriertes Plugin stellen; Schluessel anderer Base-Dogs (Windy &
// Co.) bleiben, wie sie sind. Doppelt reserviert: das erste Paket gilt.
export interface ReservierterAlias {
    readonly plugin: string;
    readonly paket: string;
    /** Die Domains, die die Dogs des Pakets fuer den Alias verlangen (vereinigt, sortiert). */
    readonly domains: readonly string[];
}

export class PluginSchluesselSperre {
    private readonly reserviert = new Map<string, ReservierterAlias>();

    /** Einen Alias fuer ein Plugin-Paket reservieren; false, wenn ein anderes Paket ihn schon haelt. */
    reserviere(alias: string, eintrag: ReservierterAlias): boolean {
        const da = this.reserviert.get(alias);
        if (da && da.paket !== eintrag.paket) return false;
        const domains = [...new Set([...(da?.domains ?? []), ...eintrag.domains])].sort();
        this.reserviert.set(alias, Object.freeze({ plugin: eintrag.plugin, paket: eintrag.paket, domains: Object.freeze(domains) }));
        return true;
    }

    istReserviert(alias: string): boolean {
        return this.reserviert.has(alias);
    }

    eintrag(alias: string): ReservierterAlias | null {
        return this.reserviert.get(alias) ?? null;
    }

    /** Darf eine Klasse aus diesem Paket den Alias im Lauf bekommen? Nicht reserviert: ja. */
    erlaubtFuerPaket(alias: string, paket: string | null): boolean {
        const eintrag = this.reserviert.get(alias);
        return !eintrag || (!!paket && eintrag.paket === paket);
    }

    /** Die Aliase eines Plugins samt Domains (fuer `host.schluessel`). */
    aliaseVon(plugin: string): ReadonlyMap<string, readonly string[]> {
        const out = new Map<string, readonly string[]>();
        for (const [alias, e] of this.reserviert) if (e.plugin === plugin) out.set(alias, e.domains);
        return out;
    }

    /** Alle reservierten Aliase (Log, Tests). */
    get aliase(): string[] {
        return [...this.reserviert.keys()].sort();
    }
}
