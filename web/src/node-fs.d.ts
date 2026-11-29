// The one Node API the unit tests use (to load the compiled engine), declared
// here so the project does not need all of @types/node.
declare module 'node:fs' {
  export function readFileSync(path: URL): Uint8Array<ArrayBuffer>;
}
