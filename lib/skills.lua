local cmd = require("cmd")
local json = require("json")
local M = {}

function M.run(action, ctx)
    local records = json.decode(cmd.exec("mise --cd / ls --global --current --json node", {
        env = { MISE_NO_HOOKS = "1", MISE_OFFLINE = "1" },
    }))
    local node
    for _, record in ipairs(records) do
        if record.installed then
            node = record.install_path .. "/bin/node"
            break
        end
    end
    if not node then
        error("skills requires global Node: mise use --global node@26")
    end
    local result = cmd.exec('"$SKILLS_NODE" "$SKILLS_RUNTIME" "$SKILLS_ACTION"', {
        env = {
            SKILLS_NODE = node,
            SKILLS_RUNTIME = RUNTIME.pluginDirPath .. "/lib/runtime.mjs",
            SKILLS_ACTION = action,
            MISE_SKILLS_REQUEST = json.encode(ctx),
            MISE_SKILLS_CACHE_DIR = RUNTIME.cacheDirPath,
            MISE_NO_HOOKS = "1",
        },
    })
    return json.decode(result)
end

return M
