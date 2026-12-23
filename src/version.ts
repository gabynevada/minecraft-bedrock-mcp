import metadata from "../package.json" with { type: "json" };

/** Imported rather than read at run time, so compiled executables embed it. */
export const PROJECT_VERSION = metadata.version;
