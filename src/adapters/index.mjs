import vercel from "./vercel.mjs";

export const adapters = Object.freeze(
  Object.assign(Object.create(null), {
    "vercel-labs/skills": vercel,
  }),
);

export function getAdapter(id) {
  const adapter = adapters[id];
  if (!adapter) throw new Error(`unsupported skills CLI adapter: ${id}`);
  return adapter;
}
