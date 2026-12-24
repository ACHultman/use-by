// One of several processes writing to the same store at the same moment.
// Usage: node writer.mjs <data dir> <name> <count>
import { FileStore, addItem, recordCheck, updateItem } from "../../dist/store.js";

const [dir, name, count] = process.argv.slice(2);
const store = new FileStore(dir);
const now = new Date();
for (let i = 0; i < Number(count); i++) {
  const id = `manual:${name}-${i}`;
  await addItem(store, { id, kind: "manual", target: `${name}-${i}`, label: `${name} ${i}`, expires: "2030-01-01T00:00:00.000Z", leadDays: 30, consequence: "" }, now);
  // Every writer also changes an item they all share, and its own, so writes interleave.
  await updateItem(store, id, { leadDays: i });
  await recordCheck(store, "eol:shared@1", { record: { at: now.toISOString(), ok: true, summary: `${name} ${i}`, problems: [], error: null }, expires: null });
}
