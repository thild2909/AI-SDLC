/**
 * Sections of the composer's project picker (Claude-style): projects pinned to the sidebar first (pin order), then
 * every other project by name; a search narrows both (accent-insensitive). Pure, unit-tested.
 */
import { fold } from './chat-history';

export interface PickerProject { projectId: string; name: string }

export function projectPickerSections(projects: readonly PickerProject[], pins: readonly string[], query = ''): { pinned: PickerProject[]; others: PickerProject[] } {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const hit = (p: PickerProject) => words.every((w) => fold(p.name).includes(w));
  const byId = new Map(projects.map((p) => [p.projectId, p]));
  const pinned = pins.map((id) => byId.get(id)).filter((p): p is PickerProject => !!p && hit(p));
  const pinnedIds = new Set(pinned.map((p) => p.projectId));
  const others = projects.filter((p) => !pins.includes(p.projectId) && !pinnedIds.has(p.projectId) && hit(p))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { pinned, others };
}
