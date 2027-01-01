// Die Andockstelle `kontext.projekt()` (core `IProjektLaufAnbieter`): antwortet das Plugin, aus dessen Paket die fragende Dog-Klasse
// kommt (BaseDogPacks.packageOf). Jede andere Klasse bekommt null und erfaehrt auch keine Luecke. Der Server weiss nur, WER laeuft und
// auf welchem Weg; was ein Projekt ist, weiss das Plugin.
import type { IProjektLaufAnbieter } from '@martinschmieschek/slopdogs-core';
import type { ProjektLaufKontext } from '../../api/routes/KennelRunHandler';
import type { PaketVon, RegistriertesPlugin } from './PluginRegistry';

type Anfrage = Parameters<IProjektLaufAnbieter['projekt']>[0];

export class PluginProjektLauf implements IProjektLaufAnbieter {
    private readonly anbieter = new Map<string, IProjektLaufAnbieter>();

    private constructor(
        private readonly plugins: readonly Pick<RegistriertesPlugin, 'paket' | 'instanz'>[],
        private readonly paketVon: PaketVon,
        private readonly ctx: ProjektLaufKontext,
    ) {}

    /** Fuer KennelRunHandler.useLaufErweiterungen; undefined, wenn kein Plugin Projekte kennt. */
    static erweiterung(
        plugins: readonly Pick<RegistriertesPlugin, 'paket' | 'instanz'>[],
        paketVon: PaketVon,
    ): ((ctx: ProjektLaufKontext) => IProjektLaufAnbieter) | undefined {
        const mit = plugins.filter((p) => typeof p.instanz.projektLauf === 'function');
        return mit.length > 0 ? (ctx) => new PluginProjektLauf(mit, paketVon, ctx) : undefined;
    }

    async projekt(anfrage: Anfrage) {
        return (await this.fuer(anfrage)?.projekt(anfrage)) ?? null;
    }

    async luecke(anfrage: Anfrage) {
        return (await this.fuer(anfrage)?.luecke?.(anfrage)) ?? null;
    }

    private fuer(anfrage: Anfrage): IProjektLaufAnbieter | null {
        const paket = this.paketVon(anfrage.klasse)?.name;
        const plugin = this.plugins.find((p) => p.paket === paket);
        if (!plugin) return null;
        const bekannt = this.anbieter.get(plugin.paket) ?? plugin.instanz.projektLauf!(this.ctx);
        this.anbieter.set(plugin.paket, bekannt);
        return bekannt;
    }
}
