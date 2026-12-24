/**
 * What GitHub has retired, or said it will, with the date and where it said so.
 *
 * This table is the one part of the tool that is knowledge and not a lookup,
 * so it has a use-by date of its own: REVIEWED. A year after that the checker
 * says its table is old in every result. Every row was read from the source
 * on the review date. Things I could not confirm are not in it.
 */
export const REVIEWED = "2026-12-24";

export type Runtime = "node12" | "node16" | "node20";

/** When GitHub's hosted runners stopped running JavaScript actions on each Node version. */
export const RUNTIME_REMOVED: Readonly<Record<Runtime, { date: string; source: string }>> = {
  node12: { date: "2023-06-14", source: "https://github.blog/changelog/2023-05-04-github-actions-all-actions-will-run-on-node16-instead-of-node12/" },
  node16: { date: "2024-11-12", source: "https://github.blog/changelog/2024-09-25-end-of-life-for-actions-node16/" },
  node20: { date: "2026-09-23", source: "https://github.blog/changelog/2026-09-24-node-20-is-no-longer-available-in-github-actions/" },
};

/**
 * The runtime each major of the common actions/* actions declares, read from
 * `runs.using` in action.yml at each major tag. [action, from major, to major, runtime].
 * Majors not listed run on Node 24 or were not classified.
 */
export const ACTION_RUNTIMES: readonly (readonly [string, number, number, Runtime])[] = [
  ["actions/checkout", 2, 2, "node12"],
  ["actions/checkout", 3, 3, "node16"],
  ["actions/checkout", 4, 4, "node20"],
  ["actions/setup-node", 1, 2, "node12"],
  ["actions/setup-node", 3, 3, "node16"],
  ["actions/setup-node", 4, 4, "node20"],
  ["actions/setup-python", 1, 2, "node12"],
  ["actions/setup-python", 3, 4, "node16"],
  ["actions/setup-python", 5, 5, "node20"],
  ["actions/setup-go", 1, 2, "node12"],
  ["actions/setup-go", 3, 4, "node16"],
  ["actions/setup-go", 5, 5, "node20"],
  ["actions/setup-java", 1, 2, "node12"],
  ["actions/setup-java", 3, 3, "node16"],
  ["actions/setup-java", 4, 4, "node20"],
  ["actions/setup-dotnet", 1, 1, "node12"],
  ["actions/setup-dotnet", 2, 3, "node16"],
  ["actions/setup-dotnet", 4, 4, "node20"],
  ["actions/cache", 1, 2, "node12"],
  ["actions/cache", 3, 3, "node16"],
  ["actions/cache", 4, 4, "node20"],
  ["actions/upload-artifact", 2, 2, "node12"],
  ["actions/upload-artifact", 3, 3, "node16"],
  ["actions/upload-artifact", 4, 5, "node20"],
  ["actions/download-artifact", 2, 2, "node12"],
  ["actions/download-artifact", 3, 3, "node16"],
  ["actions/download-artifact", 4, 6, "node20"],
  ["actions/github-script", 1, 5, "node12"],
  ["actions/github-script", 6, 6, "node16"],
  ["actions/github-script", 7, 7, "node20"],
  ["actions/deploy-pages", 1, 2, "node16"],
  ["actions/deploy-pages", 3, 4, "node20"],
  ["actions/configure-pages", 1, 3, "node16"],
  ["actions/configure-pages", 4, 5, "node20"],
  ["actions/labeler", 2, 3, "node12"],
  ["actions/labeler", 4, 4, "node16"],
  ["actions/labeler", 5, 5, "node20"],
  ["actions/stale", 1, 4, "node12"],
  ["actions/stale", 5, 8, "node16"],
  ["actions/stale", 9, 9, "node20"],
];

/** Versions GitHub switched off outright: the step fails. [action, up to major, date, source]. */
export const SHUT_OFF: readonly (readonly [string, number, string, string])[] = [
  ["actions/upload-artifact", 3, "2025-01-30", "https://github.blog/changelog/2024-04-16-deprecation-notice-v3-of-the-artifact-actions/"],
  ["actions/download-artifact", 3, "2025-01-30", "https://github.blog/changelog/2024-04-16-deprecation-notice-v3-of-the-artifact-actions/"],
  ["actions/cache", 2, "2025-03-01", "https://github.blog/changelog/2024-12-05-notice-of-upcoming-releases-and-breaking-changes-for-github-actions/"],
];

/** Hosted runner images, by the label written after runs-on. [label, retirement date, source]. */
export const RUNNER_RETIRED: readonly (readonly [string, string, string])[] = [
  ["macos-12", "2024-12-03", "https://github.com/actions/runner-images/issues/10721"],
  ["ubuntu-20.04", "2025-04-15", "https://github.blog/changelog/2025-01-15-github-actions-ubuntu-20-runner-image-brownout-dates-and-other-breaking-changes/"],
  ["windows-2019", "2025-06-30", "https://github.blog/changelog/2025-04-15-upcoming-breaking-changes-and-releases-for-github-actions/"],
  ["macos-13", "2025-12-04", "https://github.blog/changelog/2025-09-19-github-actions-macos-13-runner-image-is-closing-down/"],
  ["macos-14", "2026-11-02", "https://github.blog/changelog/2026-10-01-github-actions-macos-14-runner-image-retirement"],
  ["ubuntu-22.04", "2027-04-17", "https://github.com/actions/runner-images/issues/14254"],
  ["macos-15", "2027-11-29", "https://github.com/actions/runner-images/issues/15456"],
];
