import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import * as z from "zod/v4";

import { draftItem } from "./checkers/index.js";
import { KINDS, MAX_CONSEQUENCE, MAX_LABEL, MAX_LEAD_DAYS, MAX_TARGET, UserError, type Item } from "./model.js";
import { MAX_ITEMS } from "./store.js";
import { clean } from "./text.js";

/**
 * The config file: a list of items, in JSON, kept in a repository so a team
 * shares one list. `check --config` reads it and keeps nothing. `import`
 * copies it into the local store.
 */
export const configSchema = z.strictObject({
  $schema: z.string().optional(),
  items: z
    .array(
      z.strictObject({
        kind: z.enum(KINDS),
        target: z.string().min(1).max(MAX_TARGET),
        label: z.string().max(MAX_LABEL).optional(),
        expires: z.string().optional(),
        lead_days: z.number().int().min(0).max(MAX_LEAD_DAYS).optional(),
        if_lapsed: z.string().max(MAX_CONSEQUENCE).optional(),
      }),
    )
    .max(MAX_ITEMS),
});

export async function loadConfig(path: string, now: Date): Promise<Item[]> {
  const file = resolve(path);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    throw new UserError(`Could not read the config file ${file}: ${(error as NodeJS.ErrnoException).code ?? "unknown error"}.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new UserError(`${file} is not JSON: ${clean((error as Error).message, 120)}.`);
  }
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new UserError(`${file} is not a use-by config. At ${issue && issue.path.length > 0 ? issue.path.join(".") : "the top"}: ${clean(issue?.message, 200)}.`);
  }
  const items: Item[] = [];
  for (const [index, entry] of parsed.data.items.entries()) {
    let draft;
    try {
      // A relative path in a config file is relative to the file, not to wherever the command ran.
      draft = draftItem(
        { kind: entry.kind, target: entry.target, label: entry.label, expires: entry.expires, leadDays: entry.lead_days, consequence: entry.if_lapsed },
        { cwd: dirname(file), local: true },
      );
    } catch (error) {
      if (error instanceof UserError) throw new UserError(`${file}, item ${index + 1}: ${error.message}`);
      throw error;
    }
    if (items.some((i) => i.id === draft.id)) throw new UserError(`${file}, item ${index + 1}: ${draft.id} is listed twice.`);
    items.push({ ...draft, createdAt: now.toISOString(), check: null, verifiedAt: null });
  }
  return items;
}
