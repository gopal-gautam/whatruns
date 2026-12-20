/**
 * Public API. Everything exported here follows semver.
 *
 *   import { scan, FsSource } from "whatruns";
 *   const report = scan(new FsSource("."));
 */
export { emptyConfig, loadConfig, parseConfig, type WhatrunsConfig } from "./config.ts";
export { type DiffOptions, diff } from "./diff.ts";
export { GitError, GitRefSource } from "./git-source.ts";
export { FORMATS, type Format, render } from "./report/index.ts";
export { allRules, COMMAND_RULES, CONFIG_RULES, CONTENT_RULES } from "./rules/index.ts";
export { exceeds, type ScanOptions, scan } from "./scan.ts";
export { type FileSource, FsSource, MemorySource } from "./source.ts";
export { SURFACES } from "./surfaces/index.ts";
export * from "./types.ts";
export { VERSION } from "./version.ts";
