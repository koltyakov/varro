import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

function inside(root: string, path: string) {
  const name = relative(root, path);
  return name !== '' && !isAbsolute(name) && name !== '..' && !name.startsWith(`..${sep}`);
}

/** Check both the requested path and the target of any symlinks. */
export async function workspaceFile(directory: string, name: string) {
  if (!name || name.includes('\0') || !isAbsolute(directory)) return null;
  const path = resolve(directory, name);
  if (!inside(directory, path)) return null;
  try {
    const [root, target] = await Promise.all([realpath(directory), realpath(path)]);
    if (!inside(root, target) || !(await stat(target)).isFile()) return null;
    return { path, relative: relative(directory, path).split(sep).join('/') };
  } catch {
    // An attachment or provider location may no longer exist.
    return null;
  }
}
