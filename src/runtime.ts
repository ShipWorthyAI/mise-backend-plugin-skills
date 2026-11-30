import { listVersions, install } from "./git.ts";
import { reconcile, adopt } from "./reconcile.ts";
import { prepareMigration } from "./migration.ts";
import { errorMessage } from "./shared.ts";
import type { InstallRequest } from "./types.ts";
function argument(index: number): string {
  const value = process.argv[index];
  if (!value) throw new Error("missing internal hook argument");
  return value;
}

try {
  const action = process.argv[2];
  if (action === "backend-list" || action === "backend-install") {
    const request = JSON.parse(process.env.MISE_SKILLS_REQUEST || "{}") as InstallRequest;
    console.log(
      JSON.stringify(await (action === "backend-list" ? listVersions(request) : install(request))),
    );
  } else if (action === "reconcile") {
    console.log((await reconcile(process.argv[3] || process.cwd())).join("\n"));
  } else if (action === "adopt") {
    await adopt(process.cwd(), argument(3));
  } else if (action === "migration-inventory") {
    await prepareMigration(argument(3), argument(4), process.argv[5]);
  } else throw new Error("this is an internal mise skills hook, not a user command");
} catch (error) {
  console.error(`mise skills: ${errorMessage(error)}`);
  process.exitCode = 1;
}
