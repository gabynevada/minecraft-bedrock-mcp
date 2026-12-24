/** Stands in for `node:fs/promises` in the bundle of `embodied.ts`. A run decides what it does. */
export interface Files {
  read(): Promise<string>;
  write(text: string): Promise<void>;
}
export const disk: { files: Files | undefined } = { files: undefined };

function files(): Files {
  if (!disk.files) throw new Error("No run has a disk");
  return disk.files;
}

export const readFile = (): Promise<string> => files().read();
export const writeFile = (_path: string, text: string): Promise<void> =>
  files().write(text);
export const mkdir = (): Promise<void> => Promise.resolve();
export const rename = (): Promise<void> => Promise.resolve();
export const rm = (): Promise<void> => Promise.resolve();
