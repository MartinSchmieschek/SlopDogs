/**
 * Unit-Test: Boolean-Schalter der Werkzeuge kommen von manchen MCP-Clients als Text "true"/"false"; der Dispatcher
 * normalisiert sie zentral (SchalterArgumente) — nur exakt diese zwei Texte, nur bei Schema-Typ boolean.
 *
 *   node -r ts-node/register --test test/unit/schalterArgumente.test.ts
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SchalterArgumente } from '../../mcp/tools/schalterArgumente';
import { getKennelTools } from '../../mcp/tools/kennels';
import { getNodeTools } from '../../mcp/tools/nodes';

const SCHEMA = {
    type: 'object',
    properties: { an: { type: 'boolean' }, aus: { type: 'boolean' }, text: { type: 'string' }, zahl: { type: 'number' } },
};

test('"true" -> true, "false" -> false', () => {
    assert.deepEqual(SchalterArgumente.normalisiere(SCHEMA, { an: 'true', aus: 'false' }), { an: true, aus: false });
});

test('andere Schreibweisen bleiben unveraendert', () => {
    for (const v of ['TRUE', '1', 'yes', ' true', 'true ', 'False', '']) {
        assert.equal(SchalterArgumente.normalisiere(SCHEMA, { an: v }).an, v);
    }
});

test('echte Booleans bleiben', () => {
    assert.deepEqual(SchalterArgumente.normalisiere(SCHEMA, { an: true, aus: false }), { an: true, aus: false });
});

test('Nicht-Boolean-Properties und unbekannte Felder bleiben', () => {
    const r = SchalterArgumente.normalisiere(SCHEMA, { text: 'true', zahl: 'false', fremd: 'true' });
    assert.deepEqual(r, { text: 'true', zahl: 'false', fremd: 'true' });
});

test('das Original wird nicht veraendert', () => {
    const original = { an: 'true' };
    const r = SchalterArgumente.normalisiere(SCHEMA, original);
    assert.deepEqual(original, { an: 'true' });
    assert.notEqual(r, original);
});

test('ohne Schema oder ohne Argumente: leeres Objekt bzw. unveraendert', () => {
    assert.deepEqual(SchalterArgumente.normalisiere(undefined, { an: 'true' }), { an: 'true' });
    assert.deepEqual(SchalterArgumente.normalisiere(SCHEMA, undefined), {});
});

test('update_kennel: besitzBestaetigen "true" kommt als true an, Schema ohne enum/anyOf', () => {
    const werkzeug = getKennelTools().find((t) => t.name === 'update_kennel')!;
    const r = SchalterArgumente.normalisiere(werkzeug.inputSchema, {
        id: 'x',
        besitzBestaetigen: 'true',
        besitzVorschau: 'false',
        name: 'true',
    });
    assert.deepEqual(r, { id: 'x', besitzBestaetigen: true, besitzVorschau: false, name: 'true' });
    const props = (werkzeug.inputSchema as unknown as { properties: Record<string, Record<string, unknown>> }).properties;
    for (const feld of ['besitzBestaetigen', 'besitzVorschau', 'besucherSchluessel', 'besucherSchreiben', 'kennelOrdnerLesen']) {
        assert.equal(props[feld].type, 'boolean', feld);
        assert.equal(props[feld].enum, undefined, feld);
        assert.equal(props[feld].anyOf, undefined, feld);
    }
});

test('save_node: besitzBestaetigen ist schlicht boolean', () => {
    const werkzeug = getNodeTools().find((t) => t.name === 'save_node')!;
    const feld = (werkzeug.inputSchema as unknown as { properties: Record<string, Record<string, unknown>> }).properties.besitzBestaetigen;
    assert.deepEqual({ type: feld.type, enum: feld.enum }, { type: 'boolean', enum: undefined });
});
