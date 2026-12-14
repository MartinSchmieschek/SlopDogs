import { randomUUID } from 'crypto';
import { IStore } from '../store/IStore';
import { SerializedDog, IKennelConfig, BASE_DOG_PREFIX, type IMimicDogConfig } from '@martinschmieschek/slopdogs-core/runtime';
import { saveKennelSeed } from './seed-helpers';

export async function seedSerializedDog(nodesStore: IStore): Promise<string | null> {
    // Eine Zeile genuegt — frueher zog dieser Check die ganze SerializedDog-Tabelle ueber ALLE Versionen
    // samt tsCode durch den Boot, um danach nur die erste zu lesen.
    const firstSeed = await nodesStore.findFirstOfType(SerializedDog.name);
    if (!firstSeed) {
        // Forge the spirit's identity — a GUID for the incarnation, a GUID for the lineage.
        const versionId = randomUUID();
        const lineageId = randomUUID();

        // The first mimic — it imitates LayoutInputProvider and hunts recipes from the eldritch RandomDogs.
        // Corporeal laws are unwritten as suns and love retreat: it borrows another's form to live.
        const seedCfg: IMimicDogConfig = {
            id: versionId,
            lineageId,
            parentId: null,
            displayName: 'Seed Serialized 1',
            imitates: 'LayoutInputProvider',
            parentsRequired: ['RandomRecipesRetriever', 'RandomEveryThingRetriever'],
            parentsOptional: [],
            theRun: `
return {
    type: "tinder",
    imageUrl: RandomEveryThingRetriever.woof.url,
    title: RandomRecipesRetriever.name,
    description: RandomRecipesRetriever.instructions.join(" and ")
}
`,
        };

        await nodesStore.save({
            id: versionId,
            type: SerializedDog.name,
            lineageId,
            parentId: null,
            displayName: 'Seed Serialized 1',
            serializedDogConfig: JSON.stringify(seedCfg),
            createdAt: new Date(),
        });
        console.log(`✅ Seeded initial SerializedDog into DB (lineageId: ${lineageId})`);
        return lineageId;
    }

    // If a hound already lurks, extract its lineageId for the kennel manifest.
    try {
        const config =
            typeof firstSeed.serializedDogConfig === 'string' ? JSON.parse(firstSeed.serializedDogConfig) : firstSeed.serializedDogConfig;
        return config.lineageId || firstSeed.lineageId || null;
    } catch {
        return null;
    }
}

/**
 * Raises the first kennel from the abyss — a gathering place for all base hounds.
 * To cosmic madness laws submit, though stalwart minds entreat; every dog finds its kennel.
 * If a kennel already prowls the store, we disturb it not — the void remembers what has been.
 */
export async function seedKennelConfig(kennelsStore: IStore, seedLineageId: string | null): Promise<void> {
    // The roster of base hounds by name only: the seed never imports a base-dog package — which packages are loaded
    // is the app config's call (config/dogs/*.ts). The names are the classes' (dog.name === class name).
    const baseDogNames = ['TalkingDog', 'RandomRecipesRetriever', 'CountryFlagBlackLab', 'DishFlagBlackLab', 'RandomEveryThingRetriever'];

    // Nur "gibt es schon einen?" — eine Zeile, nicht alle Kennel-Versionen.
    if (!(await kennelsStore.findFirstOfType('KennelConfig'))) {
        // The kennel references the lineageId (lineage GUID), not a specific version —
        // so it always summons the latest incarnation from the branching tree.
        const dogIds = [...(seedLineageId ? [seedLineageId] : []), ...baseDogNames.map((name) => BASE_DOG_PREFIX + name)];

        const defaultKennelConfig: IKennelConfig = {
            id: 'default-kennel',
            name: 'Default Kennel',
            description: 'Standard-Kennel mit allen verfügbaren Dogs',
            dogIds,
            createdAt: new Date(),
            updatedAt: new Date(),
        };

        // Bind the dogIds to the abyss as a JSON string — the store speaks only in primitive tongues.
        await saveKennelSeed(kennelsStore, defaultKennelConfig.id, {
            name: defaultKennelConfig.name,
            description: defaultKennelConfig.description,
            dogIds: defaultKennelConfig.dogIds,
            defaultQuery: defaultKennelConfig.defaultQuery,
            defaultBody: defaultKennelConfig.defaultBody,
        });
        console.log('✅ Seeded initial Kennel-Config into DB');
    }
}
