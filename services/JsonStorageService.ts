/**
 * ~~~ JSON-STORAGE-SERVICE — fachlich getrennte KV-Ablage ~~~
 *
 * Die mitgelieferte Ablage der App-Config (`jsonAblage`): Tabelle JsonEntry, DB aus JSON_STORAGE_DATABASE_URL, Schema:
 * store/prisma-json-storage/schema.prisma. Fachlich unabhaengig vom Run-Cache (PrismaCacheHandler) und vom Nodes/Kennels-Store;
 * liegt die Tabelle physisch in der Store-Datenbank (Single-DB), nutzt der Service den Store-Client mit
 * (store/SharedPrismaClients.ts), sonst einen eigenen. Lesen und Schreiben: config/json/PrismaJsonAblage.ts.
 *
 * Wird in main.ts ueber `registerVmGlobalCapability('jsonStore', ...)` als
 * VM-Global-Capability registriert -- jeder SerializedDog sieht jsonStore.get/
 * set/delete/has/list/snapshot automatisch im VM-Context, ohne Parent.
 *
 * Client-Pfad: relativ zum Projektroot (process.cwd()), damit dist/main.js nicht
 * nach dist/store/generated sucht.
 */

import path from 'path';
import { PrismaJsonAblage } from '../config/json/PrismaJsonAblage';
import type { Prisma, PrismaClient } from '../store/generated/prisma-json-storage-client';
import type { PrismaClientLease, SharedPrismaClients } from '../store/SharedPrismaClients';

function createPrismaJsonStorageClient(dbUrl: string): PrismaClient {
    const mod = require(
        path.join(process.cwd(), 'store/generated/prisma-json-storage-client'),
    ) as typeof import('../store/generated/prisma-json-storage-client');
    return new mod.PrismaClient({
        datasources: { db: { url: dbUrl } },
    });
}

export class JsonStorageService extends PrismaJsonAblage<Prisma.TransactionClient> {
    private readonly lease: PrismaClientLease<PrismaClient>;

    /**
     * @param clients liefert den Store-Client, wenn die JSON-Ablage in der Store-Datenbank liegt —
     *   sonst entsteht ein eigener Client auf `databaseUrl`.
     */
    constructor(clients: SharedPrismaClients, databaseUrl: string) {
        const lease = clients.lease('jsonStorage', () => createPrismaJsonStorageClient(databaseUrl));
        super(lease.client, (db) => db.jsonEntry, databaseUrl);
        this.lease = lease;
    }

    /**
     * Gibt den eigenen Connection-Pool frei — der geordnete Shutdown in main.ts ruft das. Ein
     * geliehener Store-Client bleibt verbunden (den trennt store.disconnect()).
     */
    override async disconnect(): Promise<void> {
        await this.lease.release();
    }
}
