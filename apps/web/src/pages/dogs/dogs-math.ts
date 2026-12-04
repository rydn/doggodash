// Pure helpers of the dogs page: ordering, preset colours and the per-dog gallery warnings.
import {
  DOG_COLOR_PRESETS,
  type Dog,
  type Gallery,
  type GalleryWarning,
} from "@doggodash/shared/api";

/** Active dogs in their order (sortOrder, then id). */
export function activeDogs(dogs: readonly Dog[]): Dog[] {
  return dogs
    .filter((dog) => !dog.archived)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);
}

/**
 * The sortOrder patches that move one active dog up or down a place. The active dogs are
 * renumbered 0..n-1 so equal or sparse sortOrders end up distinct; only changed dogs are listed.
 */
export function reorderPatches(
  dogs: readonly Dog[],
  dogId: number,
  direction: -1 | 1,
): { dogId: number; sortOrder: number }[] {
  const order = activeDogs(dogs);
  const at = order.findIndex((dog) => dog.id === dogId);
  const to = at + direction;
  if (at < 0 || to < 0 || to >= order.length) return [];
  const moved = [...order];
  const [dog] = moved.splice(at, 1);
  if (!dog) return [];
  moved.splice(to, 0, dog);
  return moved.flatMap((d, i) => (d.sortOrder === i ? [] : [{ dogId: d.id, sortOrder: i }]));
}

/** The first preset colour no active dog uses (the first preset when all are taken). */
export function nextPresetColor(dogs: readonly Dog[]): string {
  const used = new Set(activeDogs(dogs).map((dog) => dog.color));
  return DOG_COLOR_PRESETS.find((c) => !used.has(c)) ?? DOG_COLOR_PRESETS[0];
}

export const GALLERY_WARNING_TEXT: Readonly<Record<GalleryWarning, string>> = {
  no_dogs: "No dogs yet: add your dogs, then label some crops.",
  no_day_gallery: "The day gallery is not complete yet: day tracks stay unknown.",
  no_ir_gallery: "The night (IR) gallery is not complete yet: night tracks stay unknown.",
  dog_without_crops: "A dog has no labelled crops yet.",
  model_changed: "The embedding model changed: the gallery is rebuilt from the new embeddings.",
};

/** One dog's warnings from its gallery row (missing row = no crops). */
export function dogWarnings(
  gallery: Pick<Gallery, "perDog"> | undefined,
  dogId: number,
  minGallery: number,
): string[] {
  const row = gallery?.perDog.find((r) => r.dogId === dogId);
  const day = row?.day ?? 0;
  const ir = row?.ir ?? 0;
  const out: string[] = [];
  if (day === 0 && ir === 0) out.push("No labelled crops yet - its tracks stay unknown");
  else {
    if (day < minGallery) out.push(`Day crops ${day}/${minGallery} - day tracks stay unknown`);
    if (ir === 0) out.push("No night crops yet - night tracks stay unknown");
    else if (ir < minGallery)
      out.push(`Night crops ${ir}/${minGallery} - night tracks stay unknown`);
  }
  return out;
}
