import vercel from "./vercel.ts";
import type { SkillAdapter } from "../types.ts";

export const adapters = Object.freeze(
  Object.assign(Object.create(null) as Record<string, SkillAdapter>, {
    "vercel-labs/skills": vercel,
  }),
);

export function getAdapter(id: string): SkillAdapter {
  const adapter = adapters[id];
  if (!adapter) throw new Error(`unsupported skills CLI adapter: ${id}`);
  return adapter;
}
