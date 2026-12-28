import { mock } from "bun:test";
import os from "node:os";

// Only child fixtures import this preload. The real HOME and agent directories
// remain untouched; both supported built-in module specifiers are isolated.
const home = process.env.MISE_SKILLS_FIXTURE_HOME;
if (!home) throw new Error("fixture home is required");
const isolated = { ...os, homedir: (): string => home };
mock.module("node:os", () => ({ ...isolated, default: isolated }));
mock.module("os", () => ({ ...isolated, default: isolated }));
