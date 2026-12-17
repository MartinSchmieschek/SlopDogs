// ShellSeitenAnbieter — die Verdrahtung zwischen dem Lauf von /k/<id> (KennelRunHandler) und dem Plugin `shell`.
//
// Der Lauf liefert HTML und der Kennel hat Faehigkeiten angemeldet: `wickle` bereitet das HTML vor (ShellEinwickler: `<base>`,
// `window.slopdogs`, Bindungs-Skript mit einer frischen Marke) und laesst das Plugin die Shell-Seite damit bauen und schreiben.
// Die Vertrauensmarke (keine Sandbox auf dem echten Origin) setzt allein `PluginRouteHandler.sendeSeite`, unmittelbar vor dem
// Schreiben der Seite, und nimmt sie danach wieder zurueck — hier wird sie nie gesetzt. Wirft irgendetwas, liefert der Aufrufer das
// rohe HTML mit der Sandbox wie ohne Shell.
import { randomBytes } from 'node:crypto';
import type { PluginAntwort } from '@martinschmieschek/slopdogs-core';
import type { ShellSeiten } from '../../api/routes/KennelRunHandler';
import { PluginRouteHandler } from '../../api/routes/PluginRouteHandler';
import { ShellEinwickler } from './ShellEinwickler';

/**
 * B6 (Nira 5): die Protokollnummer zwischen Server und Plugin `shell` (dort `SHELL_PROTOKOLL`). Der Server sendet sie an
 * `/intern/seite`, und er nimmt die Seite nur an, wenn das Plugin dieselbe in `json.protokoll` zuruecksendet — sonst liefert er den
 * Kennel roh mit Sandbox. Gemischte Staende (alter Server, neues Plugin oder umgekehrt) brechen so nie hart: ein neues Plugin ohne
 * passenden Server leerte sonst den Rahmen, ein altes Plugin mit neuem Server haette tote Links. Bewusst eine eigene Konstante und
 * kein Import aus dem Paket: die Nummer ist der Vertrag, nicht das, was gerade in node_modules liegt. Aendert sich das Zusammenspiel
 * (Body, Attribute, Skript), steigen beide Seiten gemeinsam.
 */
export const SHELL_PROTOKOLL_SERVER = 2;

export class ShellSeitenAnbieter {
    /** Eine neue Marke: 24 Zufallsbytes, URL-sicher (32 Zeichen). */
    static neueMarke(): string {
        return randomBytes(24).toString('base64url');
    }

    /** Spricht das Plugin dasselbe Protokoll? Nur dann wird seine Seite geschrieben. */
    static passendesProtokoll(antwort: PluginAntwort): boolean {
        const json = antwort.json as { protokoll?: unknown } | null | undefined;
        return typeof json === 'object' && json !== null && json.protokoll === SHELL_PROTOKOLL_SERVER;
    }

    static erzeuge(pluginRouten: PluginRouteHandler, marke: () => string = ShellSeitenAnbieter.neueMarke): ShellSeiten {
        return {
            wickle: async (kennelId, req, res, html) => {
                const url = String(req.originalUrl ?? '');
                const query = url.includes('?') ? url.slice(url.indexOf('?')) : '';
                const m = marke();
                const srcdoc = ShellEinwickler.vorbereiten(html, {
                    origin: PluginRouteHandler.kennelOrigin(req),
                    kennelId,
                    query,
                    marke: m,
                });
                return pluginRouten.liefereSeite(
                    'shell',
                    '/intern/seite/:kennelId',
                    { kennelId },
                    req,
                    res,
                    { srcdoc, marke: m, protokoll: SHELL_PROTOKOLL_SERVER },
                    ShellSeitenAnbieter.passendesProtokoll,
                );
            },
        };
    }
}
