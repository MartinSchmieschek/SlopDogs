/**
 * Der Projektkern aus dem installierten Paket dogs-projekt, am `exports` vorbei: die Bloecke `projekte` und `shellLauf` bauen Dienst
 * und Melder selbst zusammen (eigener Lauf-Handler, Uhrwerk) und sehen in die Ablage. Der Server selbst kennt nur das Plugin.
 */
import type { IProjektLaufAnbieter } from '@martinschmieschek/slopdogs-core';
import type { IProjektStore } from '../../node_modules/@martinschmieschek/slopdogs-dogs-projekt/dist/Projekt/ablage/IProjektStore';
import { PluginProjektStore } from '../../node_modules/@martinschmieschek/slopdogs-dogs-projekt/dist/Projekt/ablage/PluginProjektStore';
import type { ProjektDienst } from '../../node_modules/@martinschmieschek/slopdogs-dogs-projekt/dist/Projekt/kern/ProjektDienst';
import type { KennelRunHandler, ProjektLaufKontext } from '../../api/routes/KennelRunHandler';
import type { ServerPluginHost } from '../../services/plugins/PluginHost';
import { PluginKennels, type IPluginKennels, type LaufZulassung } from '../../services/plugins/PluginKennels';
import { PluginProjektLauf } from '../../services/plugins/PluginProjektLauf';
import type { PaketVon, PluginRegistry } from '../../services/plugins/PluginRegistry';

export type {
    IProjektStore,
    ProjektEreignisZeile,
    ProjektKnotenZeile,
    ProjektZugangZeile,
} from '../../node_modules/@martinschmieschek/slopdogs-dogs-projekt/dist/Projekt/ablage/IProjektStore';
export { ProjektDienst } from '../../node_modules/@martinschmieschek/slopdogs-dogs-projekt/dist/Projekt/kern/ProjektDienst';
export { ProjektLauscherLauf } from '../../node_modules/@martinschmieschek/slopdogs-dogs-projekt/dist/Projekt/kern/ProjektLauscherLauf';
export {
    MELDER_ENTPRELL_MS,
    MELDER_MINDESTABSTAND_MS,
    ProjektMelder,
    type ProjektMelderLaufErgebnis,
    type ProjektMelderTimer,
    type ProjektMeldung,
} from '../../node_modules/@martinschmieschek/slopdogs-dogs-projekt/dist/Projekt/kern/ProjektMelder';
export { projektPluginTeile } from '../../node_modules/@martinschmieschek/slopdogs-dogs-projekt/dist/Projekt/plugin/plugin';

export const PROJEKT_PAKET = '@martinschmieschek/slopdogs-dogs-projekt';

/** Die Plugins der laufenden App, wie createHttpApplication sie gebaut hat. */
export interface PluginTestKontext {
    readonly registry: PluginRegistry;
    readonly kennels: IPluginKennels;
    readonly paketVon: PaketVon;
}

/** Ablage und Kennel-Auskunft der App fuer die Projekt-Bloecke. */
export class ProjektTestKontext {
    private constructor(
        readonly store: IProjektStore,
        readonly kennels: IPluginKennels,
        private readonly paketVon: PaketVon,
    ) {}

    /** null, wenn die App keine Projekte hat (Config ohne das Recht `kennels` fuer dogs-projekt). */
    static aus(plugins: PluginTestKontext | undefined): ProjektTestKontext | null {
        const eintrag = plugins?.registry.eintraege.find((e) => e.name === 'projekt' && e.instanz.projektLauf);
        const host = plugins?.registry.host as ServerPluginHost | null | undefined;
        const speicher = host?.fuerPlugin({ name: 'projekt', aliase: new Map(), paket: PROJEKT_PAKET }).transaktionsSpeicher?.();
        if (!plugins || !eintrag || !speicher) return null;
        return new ProjektTestKontext(new PluginProjektStore(speicher), plugins.kennels, plugins.paketVon);
    }

    klasseErlaubt(klasse: unknown): boolean {
        return this.paketVon(klasse)?.name === PROJEKT_PAKET;
    }

    /** Die Andockstelle `projekt` wie in der App, aber fuer diesen Dienst. */
    laufErweiterung(dienst: ProjektDienst): (ctx: ProjektLaufKontext) => IProjektLaufAnbieter {
        const instanz = { projektLauf: (ctx: ProjektLaufKontext) => dienst.laufAnbieter(ctx) };
        return PluginProjektLauf.erweiterung([{ paket: PROJEKT_PAKET, instanz }], this.paketVon)!;
    }

    /** Die Auskunft der App, Laeufe als Besitzer aber ueber diesen Lauf-Handler und diese Zulassung. */
    kennelsMit(
        laeufer: Parameters<PluginKennels['verbinde']>[0]['laeufer'] | KennelRunHandler,
        zulassung: LaufZulassung | null,
    ): Pick<IPluginKennels, 'kopf' | 'geburt' | 'pruefeEigenlauf' | 'laufeAlsBesitzer'> {
        const laeufe = new PluginKennels(null as never, null as never, null as never);
        laeufe.verbinde({ laeufer, zulassung });
        return {
            kopf: (id) => this.kennels.kopf(id),
            geburt: (id) => this.kennels.geburt(id),
            pruefeEigenlauf: (id, besitzer) => laeufe.pruefeEigenlauf(id, besitzer),
            laufeAlsBesitzer: (id, besitzer, lauf) => laeufe.laufeAlsBesitzer(id, besitzer, lauf),
        };
    }
}
