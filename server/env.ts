// Settings from the environment: PREVIEW_<NAME>, or the older REVIEW_<NAME> (from before the rename to preview).
export function env(name: string): string | undefined {
  return process.env[`PREVIEW_${name}`] ?? process.env[`REVIEW_${name}`];
}
