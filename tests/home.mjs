import os from "node:os";
import { syncBuiltinESMExports } from "node:module";

// Redirect only Node's homedir API in child fixtures. Never change the host
// HOME or CODEX_HOME, and never expose real agent directories to the CLI.
if (!process.env.MISE_SKILLS_FIXTURE_HOME) throw new Error("fixture home is required");
os.homedir = () => process.env.MISE_SKILLS_FIXTURE_HOME;
syncBuiltinESMExports();
