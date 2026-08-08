import semver from "semver";

export type Pulled = {
  name: string;
  from: string;
  to: string;
};

export type PullResult = {
  changes: Pulled[];
  /** In the catalog, but no version there satisfies the range in package.json. */
  incompatible: { name: string; range: string; available: string[] }[];
};

/**
 * Move each dependency onto the version the catalog holds, so packages sharing
 * a catalog converge on one copy.
 *
 * Only versions that satisfy the existing range are considered: pulling should
 * not quietly move you across a major. Anything the catalog has but the range
 * refuses is reported instead.
 */
export function pull(
  dependencies: Record<string, string>,
  catalog: Map<string, string[]>
): PullResult {
  const changes: Pulled[] = [];
  const incompatible: PullResult["incompatible"] = [];

  for (const [name, range] of Object.entries(dependencies)) {
    const available = catalog.get(name);
    if (!available?.length) continue;
    if (range.startsWith("automerge:") || range.startsWith("link:")) continue;

    const match = semver.maxSatisfying(available, range, {
      includePrerelease: true,
    });
    if (!match) {
      incompatible.push({ name, range, available: [...available].sort() });
      continue;
    }
    if (range === match) continue;
    changes.push({ name, from: range, to: match });
  }

  return { changes, incompatible };
}

export type Conflict = {
  name: string;
  mine: string[];
  theirs: string[];
};

/**
 * A package you are about to send at a version the catalog doesn't have, when
 * it already holds some other version of the same name.
 *
 * Pushing anyway is not an error — the key is versioned, so both can sit in the
 * catalog. But then two packages that meant to share a copy have two, which is
 * the thing a catalog exists to prevent, so it is worth stopping over.
 */
export function conflicts(
  outgoing: Map<string, string[]>,
  catalog: Map<string, string[]>
): Conflict[] {
  const found: Conflict[] = [];
  for (const [name, mine] of outgoing) {
    const theirs = catalog.get(name);
    if (!theirs?.length) continue;
    const added = mine.filter((version) => !theirs.includes(version));
    if (!added.length) continue;
    found.push({ name, mine: added.sort(), theirs: [...theirs].sort() });
  }
  return found;
}
