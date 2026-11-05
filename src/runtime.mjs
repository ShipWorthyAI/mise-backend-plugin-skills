import { listVersions, install } from "./git.mjs";
import { reconcile, adopt } from "./reconcile.mjs";
import { prepareMigration } from "./migration.mjs";

try {
  const action = process.argv[2];
  if (action === "backend-list" || action === "backend-install") {
    const request = JSON.parse(process.env.MISE_SKILLS_REQUEST || "{}");
    console.log(
      JSON.stringify(await (action === "backend-list" ? listVersions(request) : install(request))),
    );
  } else if (action === "reconcile") {
    console.log((await reconcile(process.argv[3] || process.cwd())).join("\n"));
  } else if (action === "adopt") {
    await adopt(process.cwd(), process.argv[3]);
  } else if (action === "migration-inventory") {
    await prepareMigration(process.argv[3], process.argv[4]);
  } else throw new Error("this is an internal mise skills hook, not a user command");
} catch (error) {
  console.error(`mise skills: ${error.message}`);
  process.exitCode = 1;
}
