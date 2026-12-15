/**
 * Unit-Test (Befund CI 15.12.): Kopfwahl bei gleichem Zeitstempel. Neue Versionen bekommen einen Stempel echt nach der
 * Lineage; Leser entscheiden Gleichstand ueberall gleich (groessere id).
 *
 *   node -r ts-node/register --test test/unit/versionsZeit.test.ts
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FRISCH_MS, istNeuer, naechsterStempel, neuesteZuerst } from '../../store/VersionsZeit';

test('naechsterStempel: gleiche Millisekunde -> eine danach; schon neuer -> unveraendert; alter Stempel (Import) bleibt', () => {
    const jetzt = Date.UTC(2026, 11, 15, 12, 0, 0);
    const t = new Date(jetzt);
    assert.equal(naechsterStempel(t, new Date(jetzt), jetzt)?.getTime(), jetzt + 1);
    assert.equal(naechsterStempel(t, new Date(jetzt + 5), jetzt)?.getTime(), jetzt + 6, 'auch hinter einem vorgeschobenen Stempel');
    assert.equal(naechsterStempel(new Date(jetzt + 1), new Date(jetzt), jetzt), null);
    assert.equal(naechsterStempel(t, null, jetzt), null, 'erste Version der Lineage');
    const alt = new Date(jetzt - FRISCH_MS - 1);
    assert.equal(naechsterStempel(alt, new Date(jetzt), jetzt), null, 'gewollt alter Stempel bleibt');
});

test('istNeuer/neuesteZuerst: erst createdAt, bei Gleichstand die groessere id — unabhaengig von der Eingabereihenfolge', () => {
    const t = '2026-12-15T12:00:00.000Z';
    const a = { id: 'a', createdAt: t };
    const b = { id: 'b', createdAt: t };
    const c = { id: '0', createdAt: '2026-12-15T12:00:00.001Z' };
    assert.equal(istNeuer(b, a), true);
    assert.equal(istNeuer(a, b), false);
    assert.equal(istNeuer(c, b), true);
    assert.deepEqual(
        [a, b, c].sort(neuesteZuerst).map((r) => r.id),
        ['0', 'b', 'a'],
    );
    assert.deepEqual(
        [c, b, a].sort(neuesteZuerst).map((r) => r.id),
        ['0', 'b', 'a'],
    );
    assert.equal(istNeuer({ id: 'x', createdAt: null }, { id: 'y', createdAt: null }), false);
});
