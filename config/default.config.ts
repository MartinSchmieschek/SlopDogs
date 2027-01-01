// Default-Config: der heutige Betrieb (production, integration). Daten aus Prisma, Cache in zwei Stufen — die
// letzten Aufrufe im RAM, dahinter die Cache-Datenbank —, die Base-Dogs des Betriebs. Zugangsdaten: Env.
// Eine andere Config: SLOPDOGS_CONFIG=<pfad>, z. B. eine Kopie dieser Datei mit eigenem `cache` (ICacheStore) oder
// eigener `jsonAblage` (IJsonAblage: jsonStore, Projekte und alle anderen Plugin-Daten).
import { defineConfig } from './AppConfig';
import { prismaDatabase } from './database/prismaDatabase';
import { DbCacheStore } from './cache/DbCacheStore';
import { RamCacheStore } from './cache/RamCacheStore';
import { TieredCacheStore } from './cache/TieredCacheStore';
import { JsonStorageService } from '../services/JsonStorageService';
import { PrismaTileFeatureCache } from '../services/PrismaTileFeatureCache';
import { ProjektAltbestand } from './ProjektAltbestand';
import { allBaseDogClasses, allPacts } from './dogs/deployDogs';

const DOGS_PROJEKT = '@martinschmieschek/slopdogs-dogs-projekt';

export default defineConfig({
    name: 'default',
    database: prismaDatabase,
    cache: (_ctx, db) =>
        new TieredCacheStore(
            new RamCacheStore({ maxEntries: 500, maxBytes: 8 * 1024 * 1024, maxTtlMs: 30_000 }),
            new DbCacheStore(db.cachePrisma()),
        ),
    jsonAblage: (ctx, db) => new JsonStorageService(db.clients, ctx.urls.jsonStorage()),
    tiles: (_ctx, db) => new PrismaTileFeatureCache(db.cachePrisma()),
    pluginRechte: { [DOGS_PROJEKT]: ['kennels'] },
    pluginAltbestand: (_ctx, db) => ({ [DOGS_PROJEKT]: new ProjektAltbestand(db.storePrisma()) }),
    dogs: allBaseDogClasses,
    pacts: allPacts,
    requireKennelCoverage: true,
});
