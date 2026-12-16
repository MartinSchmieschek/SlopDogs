// ShellSeitenAnbieter — die Verdrahtung zwischen dem Lauf von /k/<id> (KennelRunHandler) und dem Plugin `shell`.
//
// Der Lauf liefert HTML und der Kennel hat Faehigkeiten angemeldet: `wickle` bereitet das HTML vor (ShellEinwickler: `<base>`,
// `window.slopdogs`, Bindungs-Skript mit einer frischen Marke) und laesst das Plugin die Shell-Seite damit bauen und schreiben.
// Die Vertrauensmarke (keine Sandbox auf dem echten Origin) setzt allein `PluginRouteHandler.sendeSeite`, unmittelbar vor dem
// Schreiben der Seite, und nimmt sie danach wieder zurueck — hier wird sie nie gesetzt. Wirft irgendetwas, liefert der Aufrufer das
// rohe HTML mit der Sandbox wie ohne Shell.
import { randomBytes } from 'node:crypto';
import type { ShellSeiten } from '../../api/routes/KennelRunHandler';
import { PluginRouteHandler } from '../../api/routes/PluginRouteHandler';
import { ShellEinwickler } from './ShellEinwickler';

export class ShellSeitenAnbieter {
    /** Eine neue Marke: 24 Zufallsbytes, URL-sicher (32 Zeichen). */
    static neueMarke(): string {
        return randomBytes(24).toString('base64url');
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
                return pluginRouten.liefereSeite('shell', '/intern/seite/:kennelId', { kennelId }, req, res, { srcdoc, marke: m });
            },
        };
    }
}
