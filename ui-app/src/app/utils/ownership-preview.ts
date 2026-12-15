/**
 * "Accept kennel and my dogs in it" (B1): which of the owner's dogs a confirmation takes along — shown BEFORE the owner
 * confirms, so a dog someone else handed over (or slipped in by name) is never accepted unseen.
 *
 * Mirrors the server (services/dogAccess.ts, bestaetigeEigeneDogs): only the kennel's own dogIds (no base dogs), only
 * dogs owned by the owner that are not accepted yet. A pinned old version (version GUID in dogIds) stays foreign, a
 * frozen dog stays unaccepted until it is unfrozen. The server answers with the same three lists after the PUT.
 */

/** One dog of the preview, as the owner recognises it. */
export interface OwnershipDog {
  ref: string;
  id: string | null;
  lineageId: string | null;
  displayName: string | null;
}

/** The server's answer shape (`eigeneDogs` on PUT /api/kennels/:id with `besitzBestaetigen: true`). */
export interface OwnershipDogs {
  bestaetigt: OwnershipDog[];
  gefroren: OwnershipDog[];
  gepinnt: OwnershipDog[];
}

/** The fields of GET /api/nodes/:id the preview reads. */
export interface OwnershipDogRow {
  id?: string;
  lineageId?: string;
  displayName?: string;
  ownerId?: string | null;
  besitzBestaetigtVon?: string | null;
  frozen?: boolean;
}

/** The refs the preview looks up: non-base dogIds, each once. */
export function ownershipRefs(dogIds: readonly unknown[] | null | undefined): string[] {
  const refs = (dogIds ?? []).filter((d): d is string => typeof d === 'string' && d.length > 0 && !d.startsWith('base:'));
  return [...new Set(refs)];
}

/** Sort the looked-up dogs (null = not found or not readable) into the three lists, the server's rule. */
export function ownershipPreviewOf(rows: ReadonlyArray<{ ref: string; row: OwnershipDogRow | null }>, owner: string): OwnershipDogs {
  const preview: OwnershipDogs = { bestaetigt: [], gefroren: [], gepinnt: [] };
  for (const { ref, row } of rows) {
    if (!row || (row.ownerId ?? null) !== owner || row.besitzBestaetigtVon === owner) continue;
    const dog: OwnershipDog = {
      ref,
      id: row.id ?? null,
      lineageId: row.lineageId || null,
      displayName: row.displayName ?? null,
    };
    if (dog.id === ref && dog.lineageId !== null && dog.lineageId !== ref) preview.gepinnt.push(dog);
    else if (row.frozen) preview.gefroren.push(dog);
    else preview.bestaetigt.push(dog);
  }
  return preview;
}

function names(dogs: readonly OwnershipDog[]): string {
  return dogs.map((d) => d.displayName || d.lineageId || d.ref).join(', ');
}

/** One message line for the confirm dialog. */
export function ownershipPreviewMessage(preview: OwnershipDogs): string {
  const parts: string[] = [];
  parts.push(
    preview.bestaetigt.length > 0
      ? `Your dogs accepted with it: ${names(preview.bestaetigt)}. Check them first: accepted, they may use your Google connection in your kennels.`
      : 'No dog of yours is accepted with it — only the kennel.',
  );
  if (preview.gepinnt.length > 0) parts.push(`Pinned to an older version, stays foreign until you re-pin it: ${names(preview.gepinnt)}.`);
  if (preview.gefroren.length > 0) parts.push(`Frozen, stays unaccepted until you unfreeze it: ${names(preview.gefroren)}.`);
  parts.push("Other people's dogs stay foreign.");
  return parts.join(' ');
}
