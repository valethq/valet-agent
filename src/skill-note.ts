import type { ModelContent, SkillSummary } from "@valethq/sdk";

export function skillNote(
  previous: SkillSummary[],
  current: SkillSummary[],
): Extract<ModelContent, { type: "text" }> | undefined {
  const old = new Map(previous.map((skill) => [skill.name, skill]));
  const names = new Set(current.map(({ name }) => name));
  const removed = previous.filter(({ name }) => !names.has(name)).map(({ name }) => name);
  const changed = current.filter(({ name, description, revision }) => {
    const last = old.get(name);
    return !last || last.revision !== revision || last.description !== description;
  });
  if (!removed.length && !changed.length) return undefined;
  const lines = ["[Valet skill catalog update. Use skill_read to load current instructions.]"];
  if (removed.length) lines.push(`Unavailable: ${removed.join(", ")}`);
  for (const { name, description } of changed) lines.push(`- ${name}: ${description.slice(0, 120)}`);
  return { type: "text", text: lines.join("\n") };
}
