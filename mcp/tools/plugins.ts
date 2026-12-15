// Werkzeuge der Plugins (Teil 7.8) als ToolDefs — fuer MCP (`/mcp`) und Actions (`/actions/openapi.json`).
//
// Ein Plugin-Werkzeug bekommt seine Argumente und den angemeldeten Nutzer (null ohne Nutzer, auch beim Super-User ohne
// Nutzer) und antwortet `{ ok, daten }` oder `{ ok: false, fehler }` — hier `ok(daten)` bzw. `fail(fehler)`. Ein Name,
// den der Server schon vergibt (oder ein frueheres Plugin), wird nicht ueberdeckt: das Plugin-Werkzeug faellt weg, mit
// einer Warnung je Name und Prozess. Wirft das Werkzeug, wird daraus ein Fehlertext ohne Stack.
import type { PluginWerkzeug } from '@martinschmieschek/slopdogs-core';
import type { PluginRegistry } from '../../services/plugins/PluginRegistry';
import type { AuthCtx } from '../auth/middleware';
import { fail, ok, type ToolDef } from './types';

const gewarnt = new Set<string>();

function warnEinmal(text: string): void {
    if (gewarnt.has(text)) return;
    gewarnt.add(text);
    console.warn(text);
}

/** Der Nutzer fuer ein Plugin-Werkzeug: eine echte Nutzer-ID, sonst null. */
function nutzerVon(ctx: AuthCtx | undefined): string | null {
    const id = ctx?.user?.id;
    return typeof id === 'string' && id.length > 0 && !id.includes(':dog:') ? id : null;
}

function alsToolDef(plugin: string, w: PluginWerkzeug): ToolDef {
    return {
        name: w.name,
        description: w.description,
        inputSchema: w.inputSchema as Record<string, unknown>,
        handler: async (args, ctx) => {
            try {
                const ergebnis = await w.behandle(Object.freeze({ ...(args ?? {}) }), { nutzerId: nutzerVon(ctx) });
                if (ergebnis && ergebnis.ok === true) return ok(ergebnis.daten);
                const fehler = ergebnis && ergebnis.ok === false && typeof ergebnis.fehler === 'string' ? ergebnis.fehler : 'plugin_fehler';
                return fail(fehler);
            } catch (err) {
                console.warn(`[plugins] ${plugin}: Werkzeug ${w.name} scheiterte (${(err as Error)?.name ?? 'Fehler'})`);
                return fail(`plugin_fehler: ${w.name} could not be completed.`);
            }
        },
    };
}

/** Die Werkzeuge aller Plugins, ohne Namen, die `vorhandene` schon belegen. */
export function pluginWerkzeuge(registry: PluginRegistry | undefined, vorhandene: readonly ToolDef[]): ToolDef[] {
    if (!registry) return [];
    const belegt = new Set(vorhandene.map((t) => t.name));
    const out: ToolDef[] = [];
    for (const eintrag of registry.eintraege) {
        for (const w of eintrag.werkzeuge) {
            if (belegt.has(w.name)) {
                warnEinmal(
                    `[plugins] ${eintrag.name}: Werkzeug ${w.name} gibt es schon — das des Servers gilt, das des Plugins faellt weg`,
                );
                continue;
            }
            belegt.add(w.name);
            out.push(alsToolDef(eintrag.name, w));
        }
    }
    return out;
}
