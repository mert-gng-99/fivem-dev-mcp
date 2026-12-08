fx_version 'cerulean'
game 'gta5'
lua54 'yes'

name 'mcp_bridge'
description 'Dev-only HTTP bridge for fivem-dev-mcp (loopback + token)'
version '1.0.0'

shared_script 'shared/util.lua'
server_scripts {
    'server/frameworks/registry.lua',
    'server/frameworks/inventory.lua',
    'server/frameworks/qb.lua',
    'server/frameworks/qbx.lua',
    'server/frameworks/esx.lua',
    'server/frameworks/ox.lua',
    'server/main.lua',
    'server/flush.js'
}
client_scripts {
    'client/main.lua',
    'client/world.lua'
}

-- lib/mcptest.lua is loaded by OTHER resources via shared_script '@mcp_bridge/lib/mcptest.lua'
-- and must be streamed to clients.
files {
    'lib/mcptest.lua'
}
