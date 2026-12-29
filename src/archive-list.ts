import { byEndTime, indexById, readArchiveIndex } from './archived-tasks.js';
import { archiveItem, archiveMeter, readArchiveHead, scanArchives, withoutLargest, type ArchiveItem, type ArchiveSize, type ArchiveSizeLimits } from './archive-store.js';

export interface ArchiveListOptions {
  /** Text in the id, slug, task directory name or workspace name, in any case. */
  match?: string;
  repo?: string;
  sort?: 'ended' | 'size';
  size?: boolean;
  limit?: number;
  sizeLimits?: ArchiveSizeLimits;
}

export interface ArchiveListResult {
  [key: string]: unknown;
  /** How many archives match, before `--limit`. */
  total: number;
  archives: Array<ArchiveItem & { size?: ArchiveSize }>;
  /** Directories in archive/ without a manifest, which are no archives. */
  ignored: string[];
  /** Only with sizes: whether one of them is a lower bound, because a limit stopped the count. */
  truncated?: boolean;
}

/** `archive ls`. The directories decide what is listed; an index line without an archive is not. */
export async function listArchives(root: string, options: ArchiveListOptions = {}): Promise<ArchiveListResult> {
  const { archives: ids, ignored } = await scanArchives(root);
  const index = indexById(await readArchiveIndex(root));
  const items: ArchiveItem[] = [];
  for (const id of ids) {
    items.push(await archiveItem(await readArchiveHead(root, id, index.get(id) ?? null)));
  }
  const wanted = options.match?.toLowerCase();
  const matching = items
    .filter((item) => wanted === undefined || [item.id, item.slug, item.taskName, item.workspaceName].some((text) => text?.toLowerCase().includes(wanted)))
    .filter((item) => options.repo === undefined || item.repos?.includes(options.repo))
    .sort(byEndTime);
  const first = <Item>(list: Item[]) => list.slice(0, options.limit ?? list.length);
  if (!options.size && options.sort !== 'size') {
    return { total: matching.length, archives: first(matching), ignored };
  }
  // Sizes are slow: only those that are shown are measured, except when they decide which are.
  const measure = archiveMeter(options.sizeLimits);
  const measured = (options.sort === 'size' ? matching : first(matching)).map((item) => ({ ...item, size: withoutLargest(measure(item.archiveRoot)) }));
  if (options.sort === 'size') {
    measured.sort((left, right) => right.size.bytes - left.size.bytes);
  }
  return { total: matching.length, archives: first(measured), ignored, truncated: measured.some((item) => item.size.truncated) };
}
