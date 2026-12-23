import * as vscode from 'vscode';
import { homedir } from 'os';
import { posix, win32 } from 'path';
import { isString } from '../shared/type-utils';
import { getRelativePathWithinWorkspace } from '../shared/workspace-path';
import { asRecord } from './sidebar-provider-utils';

type ListedSkill = { id: string; path: string };

/* oxlint-disable anti-slop/no-unknown-parameters -- OpenCode responses are untrusted and narrowed here. */
function parseSkill(value: unknown): ListedSkill[] {
  const skill = asRecord(value);
  // V2 skills have an ID and path; V1 skills are identified by name and location.
  const id = skill?.id || skill?.name;
  const path = skill?.path ?? skill?.location;
  return isString(id) && isString(path) ? [{ id, path }] : [];
}

function getPathApi(path: string) {
  return /^[a-z]:[\\/]/i.test(path) || path.startsWith('\\\\') ? win32 : posix;
}

/**
 * The skill's folder, or only its Markdown file when that folder holds more than this skill:
 * a flat `skills/name.md`, a skills root, or a folder around a project, the home folder, or
 * another skill.
 */
function getDeletionTarget(skill: ListedSkill, skills: readonly ListedSkill[]) {
  const pathApi = getPathApi(skill.path);
  const folder = pathApi.dirname(skill.path);
  const containsOtherFiles = [
    homedir(),
    ...(vscode.workspace.workspaceFolders ?? []).map((item) => item.uri.fsPath),
    ...skills.filter((item) => item.path !== skill.path).map((item) => item.path),
  ].some((path) => getRelativePathWithinWorkspace(path, folder) !== null);
  const isSkillFolder =
    pathApi.basename(skill.path) === 'SKILL.md' &&
    !['skill', 'skills'].includes(pathApi.basename(folder).toLowerCase()) &&
    !containsOtherFiles;
  return isSkillFolder ? { path: folder, folder: true } : { path: skill.path, folder: false };
}

/**
 * Confirms and deletes a skill from the paths OpenCode itself reports, never from a path sent
 * by a webview. Resolves to false when the user cancels.
 */
export async function deleteSkill(id: string, response: unknown): Promise<boolean> {
  const skills = Array.isArray(response) ? response.flatMap(parseSkill) : [];
  const skill = skills.find((item) => item.id === id);
  if (!skill) throw new Error(`Skill ${id} is no longer available. Reopen Skill settings.`);
  // Built-in and MCP skills report virtual locations such as skill:// or <built-in>.
  if (!getPathApi(skill.path).isAbsolute(skill.path))
    throw new Error(`Skill ${id} has no local file. A plugin, an MCP server, or OpenCode adds it.`);
  if (/[\\/](?:\.cache|caches?)[\\/]opencode[\\/]/i.test(skill.path))
    throw new Error(
      `OpenCode downloads skill ${id} automatically. Remove its URL or plugin from your OpenCode config instead.`
    );

  const target = getDeletionTarget(skill, skills);
  const uri = vscode.Uri.file(target.path);
  await vscode.workspace.fs.stat(uri);
  const moveToTrash = 'Move to Trash';
  const choice = await vscode.window.showWarningMessage(
    `Delete the skill "${id}"?`,
    {
      modal: true,
      detail: `Moves this ${target.folder ? 'folder and everything in it' : 'file'} to the Trash:\n${target.path}`,
    },
    moveToTrash
  );
  if (choice !== moveToTrash) return false;
  try {
    await vscode.workspace.fs.delete(uri, { recursive: target.folder, useTrash: true });
  } catch (error) {
    // Remote hosts often have no Trash. Deleting for good needs its own confirmation.
    const deletePermanently = 'Delete Permanently';
    const permanent = await vscode.window.showWarningMessage(
      `Could not move the skill "${id}" to the Trash. Delete it permanently?`,
      {
        modal: true,
        detail: `${target.path}\n\nThis cannot be undone.\n\n${error instanceof Error ? error.message : String(error)}`,
      },
      deletePermanently
    );
    if (permanent !== deletePermanently) return false;
    await vscode.workspace.fs.delete(uri, { recursive: target.folder, useTrash: false });
  }
  return true;
}
/* oxlint-enable anti-slop/no-unknown-parameters */
