/*
 * Exports:
 * - floatingDependencies: a manifest's dependency specs that can install something different tomorrow (dist-tags, git without a commit).
 * - overriddenPackages: package names pnpm-workspace.yaml overrides pin for every version, so their declared spec never resolves.
 * - floatingDependencyError: the install failure naming each floating spec and the override that pins it.
 */

const LOCAL_PROTOCOL = /^(?:workspace|catalog|link|file|portal):/u;
const GIT_SPEC = /^(?:git\+|git:|github:|gitlab:|bitbucket:|[\w.-]+\/[\w.-]+(?:#|$))/u;
const COMMIT = /#[0-9a-f]{40}(?:[0-9a-f]{24})?$/iu;
const DIST_TAG = /^[A-Za-z][\w.-]*$/u;

/** @param {string} spec */
function isFloating(spec) {
  const trimmed = spec.trim();
  const alias = /^npm:(?:@[^/]+\/)?[^@]+@(.*)$/u.exec(trimmed);
  if (alias) return isFloating(alias[1]);
  if (LOCAL_PROTOCOL.test(trimmed)) return false;
  if (GIT_SPEC.test(trimmed)) return !COMMIT.test(trimmed);
  return DIST_TAG.test(trimmed) && trimmed !== "x" && trimmed !== "X";
}

/**
 * Installed dependencies only: a dependency's own devDependencies never install.
 * @param {{ dependencies?: Record<string, string>, optionalDependencies?: Record<string, string> }} manifest
 * @param {ReadonlySet<string>} pinned
 */
export function floatingDependencies(manifest, pinned) {
  const floating = [];
  for (const field of ["dependencies", "optionalDependencies"]) {
    for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
      if (!pinned.has(name) && isFloating(spec)) floating.push({ name, spec });
    }
  }
  return floating;
}

/**
 * A parent selector (`a>b`) still pins `b` wherever `a` asks for it; a version selector (`b@<2`) only covers specs
 * inside its range, so a tag is not pinned by it.
 * @param {string} workspaceYaml
 */
export function overriddenPackages(workspaceYaml) {
  const block = /^overrides:[ \t]*\r?\n((?:[ \t]+.*\r?\n?|[ \t]*\r?\n)*)/mu.exec(workspaceYaml)?.[1] ?? "";
  const pinned = new Set();
  for (const line of block.split(/\r?\n/u)) {
    const key = /^[ \t]+(?:"([^"]+)"|'([^']+)'|([^:#\s][^:#]*?))[ \t]*:/u.exec(line);
    if (!key) continue;
    // `>` before a name separates parent from child; `>` before anything else is a range operator.
    const selector = (key[1] ?? key[2] ?? key[3]).split(/>(?=[@A-Za-z])/u).at(-1).trim();
    if (selector.lastIndexOf("@") <= 0) pinned.add(selector);
  }
  return pinned;
}

/**
 * @param {{ name?: string, version?: string }} manifest
 * @param {ReadonlyArray<{ name: string, spec: string }>} floating
 */
export function floatingDependencyError(manifest, floating) {
  const lines = floating.map(({ name, spec }) => `  ${name}@${JSON.stringify(spec)}`);
  const pins = floating.map(({ name }) => `  ${name}: <exact version>`);
  return new Error([
    `${manifest.name}@${manifest.version} depends on floating specs that resolve differently on every install:`,
    ...lines,
    "Pin each under `overrides:` in pnpm-workspace.yaml:",
    ...pins,
  ].join("\n"));
}
