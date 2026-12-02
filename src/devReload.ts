import { createHash } from 'node:crypto';

/**
 * The dev loop's reload decision (`build-scripts/local-dev.sh`,
 * `remote-dev.sh` write `<dataDir>/dev-reload` after installing a build).
 *
 * The marker is the sha256 of the NEW package.json as canonical JSON
 * (`JSON.stringify(JSON.parse(file))`). What it must be compared with is
 * the manifest VS Code REGISTERED for this window — the one its menus,
 * commands and settings come from — not the file on disk: a reinstall
 * (same version, `--force`) replaces the file while an open window keeps
 * the old manifest until a full reload, so hashing the file compared "new"
 * with "new" and always chose the cheap extension-host restart — new menus
 * never reached an open window.
 */
export function manifestHash(manifest: unknown): string | undefined {
  if (manifest === undefined || manifest === null) return undefined;
  try {
    return createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  } catch {
    return undefined; // not serializable — cannot tell
  }
}

/** The command ids a package.json declares, or undefined when it cannot be read. */
export function declaredCommands(packageJson: string | undefined): string[] | undefined {
  if (!packageJson) return undefined;
  try {
    const commands = (JSON.parse(packageJson) as { contributes?: { commands?: { command?: unknown }[] } }).contributes?.commands;
    if (!Array.isArray(commands)) return [];
    return commands.map((c) => c.command).filter((id): id is string => typeof id === 'string');
  } catch {
    return undefined;
  }
}

/**
 * 'restart' (extension host only — the git extension and the UI survive)
 * only when the window certainly runs the build the marker was made from:
 * its registered manifest hashes to the marker, AND every command the
 * installed manifest declares is registered here. That second check is the
 * direct symptom of a window that has not picked up a reinstall — a new
 * command missing from its menus — and does not depend on where the
 * manifest the window registered came from. Anything else: 'reload'.
 */
export function reloadDecision(
  marker: string | undefined,
  running: string | undefined,
  declared: string[] | undefined,
  registered: ReadonlySet<string>,
): 'restart' | 'reload' {
  const manifestMatches = marker !== undefined && marker !== '' && marker === running;
  const commandsLive = declared !== undefined && declared.every((id) => registered.has(id));
  return manifestMatches && commandsLive ? 'restart' : 'reload';
}
