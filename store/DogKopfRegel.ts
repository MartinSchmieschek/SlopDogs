// DogKopfRegel — welche Zeile einer Dog-Lineage ihr Kopf ist. Eine Lineage kann Zeilen beider Dog-Typen tragen: ein
// SerializedDog, der `imitates` bekommt, speichert weiter als MimicDog (api/Controller.ts); aeltere Daten kennen auch den
// Rueckweg. Kopf ist die neueste Zeile ueber beide Typen (createdAt, bei Gleichstand die groessere id —
// store/VersionsZeit.ts), wie im Referenzindex (DogReferenceIndex.oneHeadPerLineage). Inhalt und Rechte kommen von ihr:
// Controller, Listen (PrismaStore), Lauf und Export (DogAclIndex, KennelDogResolver), Mimic-Kandidaten (findMimicHeads).

export class DogKopfRegel {
    static readonly DOG_TYPEN: readonly string[] = ['SerializedDog', 'MimicDog'];

    /** Die Typen, unter denen der Kopf einer Lineage dieses Typs gesucht wird: beide Dog-Typen, sonst nur der Typ selbst. */
    static kopfTypen(type: string): readonly string[] {
        return DogKopfRegel.DOG_TYPEN.includes(type) ? DogKopfRegel.DOG_TYPEN : [type];
    }
}
