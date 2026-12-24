/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type -- Path aliases rewrite raw OpenCode JSON before endpoint-specific consumers validate it. */
import { realpathSync } from 'node:fs';

type PathAlias = { logical: string; physical: string };

/** A session directory in OpenCode's database whose real path is spelled differently. */
export type SavedDirectory = { saved: string; physical: string };

const DIRECTORY_QUERY_KEYS = ['directory', 'location[directory]'];
const MAX_RESOLVED_DIRECTORIES = 256;

/**
 * Terminal OpenCode clients scope work to the physical working directory, while VS Code
 * keeps the symlinked spelling of a workspace. Send OpenCode physical directories so both
 * share one session history, and restore the editor spelling in everything OpenCode returns.
 */
export class OpenCodePathAliases {
  private readonly physicalDirectories = new Map<string, string | null>();
  private aliases: PathAlias[] = [];
  /** Real paths of the symlinked spellings sessions were saved under, such as by `/cd`. */
  private saved = new Map<string, string>();
  /** Real paths of loaded locations. A database read that started earlier must not drop them. */
  private loaded = new Map<string, string>();
  private loadedReads = 0;
  /** Folders whose saved spellings are reported under the workspace path. */
  private readonly savedRoots = new Set<string>();

  constructor(
    private readonly isEnabled: () => boolean = () => true,
    private readonly isWorkspaceFolder: (directory: string) => boolean = () => false
  ) {}

  toServerDirectory(directory: string): string;
  toServerDirectory(directory: string | undefined): string | undefined;
  toServerDirectory(directory: string | undefined) {
    if (!directory || !this.enabled()) return directory;
    const root = trimTrailingSeparators(directory);
    if (!root.startsWith('/')) return directory;
    let physical = this.physicalDirectories.get(root);
    if (physical === undefined) {
      physical = resolvePhysicalDirectory(root);
      if (this.physicalDirectories.size >= MAX_RESOLVED_DIRECTORIES) {
        this.physicalDirectories.clear();
      }
      this.physicalDirectories.set(root, physical);
    }
    // Checked on every call, because a folder can be opened after its path was resolved.
    // A saved spelling must not replace the one that an open folder already uses.
    if (
      physical &&
      physical !== root &&
      (this.savedPhysical(root) !== physical ||
        !this.isBelowSavedRoot(physical) ||
        this.isWorkspaceFolder(root))
    )
      this.addAlias({ logical: root, physical });
    // A missing directory can still sit below a known symlinked root.
    return physical ?? this.replaceRoot(directory, true);
  }

  toServerRequestPath(path: string): string {
    if (!this.enabled()) return path;
    const url = new URL(path, 'http://localhost');
    let changed = false;
    for (const key of DIRECTORY_QUERY_KEYS) {
      const directory = url.searchParams.get(key);
      if (!directory) continue;
      const physical = this.toServerDirectory(directory);
      if (physical === directory) continue;
      url.searchParams.set(key, physical);
      changed = true;
    }
    return changed ? `${url.pathname}${url.search}` : path;
  }

  toServer(value: unknown): unknown {
    if (!this.enabled()) return value;
    return mapStrings(value, (text, key) =>
      key === 'directory' ? this.toServerDirectory(text) : this.replaceRoot(text, true)
    );
  }

  fromServer(value: unknown): unknown {
    if (
      (this.aliases.length === 0 && this.saved.size === 0 && this.loaded.size === 0) ||
      !this.enabled()
    )
      return value;
    // Only directories say where a session belongs. Other paths, such as the resources a
    // permission covers, keep the saved spelling because OpenCode compares them as text.
    return mapStrings(value, (text, key) =>
      key === 'directory' ? this.fromServerDirectory(text) : this.replaceRoot(text, false)
    );
  }

  /**
   * The other spellings of a directory that sessions were saved under. OpenCode matches
   * directories by exact text and keeps separate pending requests for each spelling.
   */
  savedDirectories(directory: string): string[] {
    if (!this.enabled()) return [];
    const physical = this.toServerDirectory(directory);
    if (!this.isBelowSavedRoot(physical)) this.savedRoots.add(physical);
    return [...new Set([...this.saved.keys(), ...this.loaded.keys()])].filter(
      (saved) => saved !== physical && this.savedPhysical(saved) === physical
    );
  }

  /** Replaces the spellings found in the database, so a removed or retargeted link stops matching. */
  replaceSavedDirectories(known: readonly SavedDirectory[], startedAt = this.loadedReads) {
    this.saved = new Map(known.map((item) => [item.saved, item.physical]));
    // Loaded locations resolved during this read are newer than its result.
    if (startedAt !== this.loadedReads) return;
    for (const [saved, physical] of this.saved)
      if (this.loaded.has(saved)) this.loaded.set(saved, physical);
  }

  /** Marks when a database read starts; see `replaceSavedDirectories`. */
  get loadedReadCount() {
    return this.loadedReads;
  }

  /** Replaces the loaded locations. An unreadable path proves nothing, so it keeps its last match. */
  replaceLoadedDirectories(loaded: readonly { saved: string; physical: string | null }[]) {
    this.loadedReads += 1;
    this.loaded = new Map(
      loaded.map(({ saved, physical }) => [saved, physical ?? this.savedPhysical(saved) ?? saved])
    );
  }

  /** The workspace spelling of a directory OpenCode stored, such as a database row. */
  fromServerDirectory(directory: string): string {
    if (!this.enabled()) return directory;
    const physical = this.savedPhysical(directory);
    return this.replaceRoot(
      // Other projects keep their own spelling in lists that cover the whole server.
      physical && this.isBelowSavedRoot(physical) ? physical : directory,
      false
    );
  }

  enabled() {
    return process.platform !== 'win32' && this.isEnabled();
  }

  private addAlias(alias: PathAlias) {
    if (this.aliases.some((item) => item.logical === alias.logical)) return;
    this.aliases = [...this.aliases, alias];
  }

  private savedPhysical(directory: string) {
    return this.loaded.get(directory) ?? this.saved.get(directory);
  }

  private isBelowSavedRoot(physical: string) {
    for (const root of this.savedRoots)
      if (physical === root || physical.startsWith(`${root}/`)) return true;
    return false;
  }

  private replaceRoot(text: string, toServer: boolean): string {
    return replacePrefix(text, this.aliases, toServer);
  }
}

function replacePrefix(text: string, aliases: readonly PathAlias[], toPhysical: boolean): string {
  // Only whole path values; multi-line text such as tool output is left as reported.
  if (aliases.length === 0 || !text.startsWith('/') || text.includes('\n')) return text;
  let match: PathAlias | undefined;
  let matchLength = 0;
  for (const alias of aliases) {
    const from = toPhysical ? alias.logical : alias.physical;
    if (from.length <= matchLength) continue;
    if (text === from || text.startsWith(`${from}/`)) {
      match = alias;
      matchLength = from.length;
    }
  }
  if (!match) return text;
  return (toPhysical ? match.physical : match.logical) + text.slice(matchLength);
}

function resolvePhysicalDirectory(directory: string): string | null {
  try {
    return realpathSync(directory);
  } catch {
    // Missing or unreadable directories keep their requested spelling.
    return null;
  }
}

function trimTrailingSeparators(path: string) {
  return path.replace(/\/+$/, '') || path;
}

function mapStrings(
  value: unknown,
  map: (text: string, key: string | undefined) => string,
  key?: string
): unknown {
  if (typeof value === 'string') return map(value, key);
  if (Array.isArray(value)) {
    let mapped: unknown[] | undefined;
    for (let index = 0; index < value.length; index += 1) {
      const item: unknown = value[index];
      const next = mapStrings(item, map);
      if (next === item) continue;
      mapped ??= [...value];
      mapped[index] = next;
    }
    return mapped ?? value;
  }
  if (!value || typeof value !== 'object') return value;
  let mapped: Record<string, unknown> | undefined;
  for (const [name, item] of Object.entries(value)) {
    const next = mapStrings(item, map, name);
    if (next === item) continue;
    mapped ??= { ...value };
    mapped[name] = next;
  }
  return mapped ?? value;
}
