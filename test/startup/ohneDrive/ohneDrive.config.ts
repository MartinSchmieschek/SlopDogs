// Test-Config ohne den Drive-Base-Dog (Nachtrag: die Config entscheidet, welche Base-Dogs drin sind). Wie die
// Default-Config, aber nur zwei Base-Dogs — und dogs-drive wird weder hier noch irgendwo sonst importiert.
import { defineConfig } from '../../../config/AppConfig';
import { prismaDatabase } from '../../../config/database/prismaDatabase';
import { DbCacheStore } from '../../../config/cache/DbCacheStore';
import { RamCacheStore } from '../../../config/cache/RamCacheStore';
import { TieredCacheStore } from '../../../config/cache/TieredCacheStore';
import { PrismaTileFeatureCache } from '../../../services/PrismaTileFeatureCache';
import { SunRetriever, SunQueryPact } from '@martinschmieschek/slopdogs-dogs-sun';
import { TalkingDog, LayoutInputPact } from '@martinschmieschek/slopdogs-dogs-talking';

export default defineConfig({
    name: 'ohne-drive',
    database: prismaDatabase,
    cache: (_ctx, db) =>
        new TieredCacheStore(
            new RamCacheStore({ maxEntries: 50, maxBytes: 1024 * 1024, maxTtlMs: 30_000 }),
            new DbCacheStore(db.cachePrisma()),
        ),
    tiles: (_ctx, db) => new PrismaTileFeatureCache(db.cachePrisma()),
    dogs: [SunRetriever, TalkingDog],
    pacts: [SunQueryPact, LayoutInputPact],
    requireKennelCoverage: false,
});
