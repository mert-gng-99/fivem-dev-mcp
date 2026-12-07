fx_version 'cerulean'
game 'gta5'
lua54 'yes'

name 'mcp_selftest'
description 'Self test resource for fivem-dev-mcp'
version '1.2.0'

shared_script '@mcp_bridge/lib/mcptest.lua'
server_script 'server.lua'
server_script 'trap.lua'
server_script 'trap_syntax.lua'
server_script 'trap.js'

client_script 'client.lua'
client_script 'client_trap.lua'

ui_page 'ui/index.html'
files { 'ui/index.html', 'traps.json' }
