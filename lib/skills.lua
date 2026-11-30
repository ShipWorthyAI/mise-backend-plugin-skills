local cmd = require("cmd")
local json = require("json")
local M = {}

function M.run(action, ctx)
    local records = json.decode(cmd.exec("mise --cd / ls --global --current --json bun", {
        env = { MISE_NO_HOOKS = "1", MISE_OFFLINE = "1" },
    }))
    local bun
    for _, record in ipairs(records) do
        if record.installed then
            bun = record.install_path .. "/bin/bun"
            break
        end
    end
    if not bun then
        error("skills requires global Bun: mise use --global bun@1.4.5")
    end
    local result = cmd.exec('"$SKILLS_BUN" --no-env-file --no-install "$SKILLS_RUNTIME" "$SKILLS_ACTION"', {
        env = {
            SKILLS_BUN = bun,
            SKILLS_RUNTIME = RUNTIME.pluginDirPath .. "/src/runtime.ts",
            SKILLS_ACTION = action,
            MISE_SKILLS_REQUEST = json.encode(ctx),
            MISE_SKILLS_CACHE_DIR = RUNTIME.cacheDirPath,
            MISE_NO_HOOKS = "1",
        },
    })
    return json.decode(result)
end

return M
