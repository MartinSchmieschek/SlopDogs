/**
 * Boolean-Schalter der Werkzeuge: Manche MCP-Clients schicken `true` als Text "true" (Befund: update_kennel
 * `besitzBestaetigen` scheiterte so). Der Dispatcher normalisiert deshalb vor jedem Handler zentral.
 */
export class SchalterArgumente {
    /**
     * Ein neues Argumente-Objekt: Eigenschaften, die das `inputSchema` (nur oberste Ebene) als `type: 'boolean'`
     * fuehrt und die exakt "true" oder "false" als Text tragen, werden zu true/false. Alles andere bleibt, wie es ist.
     * Das Original wird nicht veraendert.
     */
    static normalisiere(schema: { properties?: unknown } | undefined, args: unknown): Record<string, unknown> {
        if (!args || typeof args !== 'object' || Array.isArray(args)) return (args ?? {}) as Record<string, unknown>;
        const properties = (schema?.properties && typeof schema.properties === 'object' ? schema.properties : {}) as Record<
            string,
            { type?: unknown } | undefined
        >;
        const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
        for (const [feld, wert] of Object.entries(out)) {
            if (properties[feld]?.type !== 'boolean') continue;
            if (wert === 'true') out[feld] = true;
            else if (wert === 'false') out[feld] = false;
        }
        return out;
    }
}
