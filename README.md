# fivem-dev-mcp

![license MIT](https://img.shields.io/badge/license-MIT-blue)
![node 22 or newer](https://img.shields.io/badge/node-%3E%3D22-green)

An MCP server that lets your AI coding agent restart a FiveM resource, read the server console and your F8 console,
and test the change in game by pressing keys, clicking menus and checking what changed on the player.

## The loop you do by hand today

You edit a script. You switch to the txAdmin console and restart the resource. You look for red lines in the server
log, then press F8 and look there too. You walk to the marker, press E, watch it fail and go back to the editor. Then
you do it again.

With this server connected, the agent does that loop itself. It checks the Lua syntax, restarts the resource, waits
for the logs to settle and reads both consoles. Each error comes back with the file, the line and a few lines of code
around it. Then it tests the feature in your running game: it presses the key the script listens for, clicks the
menu, types into the field and reads what the player gained or lost.

## An example session

The resource name and the output below are shortened for the example. The tool names and the fields they report are
the real ones.

```
You:    Add /givecoffee to shop_demo. It takes 5 dollars cash and gives one "coffee" item.
        Test it in game.

Agent:  edits shop_demo/server/main.lua
        lua_check                      ok
        restart_and_verify shop_demo   PASS, no errors after 6 seconds
        player snapshot                snapshot s1 (cash 500, no coffee)
        client_command "givecoffee"    sent to the game
        read_server_log                error at shop_demo/server/main.lua:14
                                       attempt to index a nil value (field 'price')
                                       with the lines around line 14
Agent:  fixes the config lookup that returned nil
        restart_and_verify shop_demo   PASS
        client_command "givecoffee"    sent again, no errors
        player diff s1                 cash 500 to 495, coffee 0 to 1
Agent:  The command works. Cash dropped by 5 and one coffee was added.
```

The first restart passed because the broken line sits in a command handler that only runs when someone types the
command. The agent found it by using the feature, which is the part you would otherwise do yourself.

## What it can do

The server offers 28 tools.

Restart and read the logs:

| Tool | Use it to |
| --- | --- |
| `status` | see what is running (server, RCON, bridge, client log and F8 socket mode, players), which input paths work and which setup steps are missing |
| `restart_and_verify` | check syntax, restart a resource, wait for the logs and get a PASS, FAIL or TIMEOUT verdict with errors at file and line (INCOMPLETE when the bridge lost events the log file could not cover). A syntax error is reported in under a second and the resource is not restarted. Problems of other resources are counted, `verbose` lists them. `then` runs a saved scenario or inline steps right after a PASS |
| `resource_control` | start, stop, restart, ensure or refresh without the verification |
| `server_command` | run a server console command |
| `read_server_log` | page through `fxserver.log` with a cursor |
| `read_client_console` | page through the F8 console from the client log file. `live: true` asks for the F8 socket and only works with `devcon` set to `lazy` |
| `wait_for_log` | wait until a line matching a pattern shows up. A print of a resource matches as soon as the bridge sees it, without waiting for the `fxserver.log` flush |
| `client_command` | run a command on the game client as if typed in F8. It goes through the bridge, needs a player in game, and its output comes from the client log |

Run code and tests:

| Tool | Use it to |
| --- | --- |
| `exec_lua` | run Lua on the server or on a client and get the return values and prints back |
| `run_test` | run the tests a resource registered with `MCPTest` |
| `player` | read or change a player on any supported framework (job and duty, gang, money, items), or take a `snapshot` and `diff` it later |

Play the game:

| Tool | Use it to |
| --- | --- |
| `screenshot` | look at the screen. `layer` is `both` (default), `game` or `ui`. The game image is the 3D scene (screenshot-basic). The UI image shows every open NUI page and needs the NUI debugger. The captions give the image sizes |
| `press_key` | press or hold a game key (E, ENTER, ESC, arrows), raw control ids or a key mapping command, then list the errors and log lines that followed |
| `nui_state` | see which NUI pages are shown, which one has focus and where an element is in screenshot pixels |
| `nui_click` | click a NUI element by selector, text or screenshot pixel, then list the errors that followed |
| `nui_type` | type into a NUI text field, optionally clear it first and press Enter |
| `launch_client` | open `fivem://connect/127.0.0.1:30120` |

Move around, place props and use target menus:

| Tool | Use it to |
| --- | --- |
| `teleport` | move the player to x,y,z, to the map waypoint or back to where the last teleport started, then read the coords back and report the distance to the goal |
| `set_waypoint` | set, clear or read the map waypoint |
| `look_at` | turn the gameplay camera toward coords or an entity and check that the camera ray hits it |
| `world` | list objects, peds and vehicles around the player with model, coords, network id and owner script, spawn test props and delete them again |
| `target` | use qb-target or ox_target like a player: aim, hold the key, read the offered options, click one by label, then list the errors that followed |

Run a whole test in one call:

| Tool | Use it to |
| --- | --- |
| `run_scenario` | run an ordered list of steps (restart, snapshot, teleport, press a key, click, wait for a log line, a frame or a place, check the player, run tests) inside the server and get one compact report. Stops at the first failure |
| `save_scenario` | validate a scenario and save it as `scenarios/<resource>/<name>.json`, so `run_scenario` can run it by name |
| `list_scenarios` | list the saved scenarios with their size and sha256 |

Find things in your code and in the natives:

| Tool | Use it to |
| --- | --- |
| `find_resource` | locate a resource, its manifest and duplicate copies, or show the code at `@res/file.lua:12` |
| `lua_check` | check Lua syntax offline |
| `search_native` | look up a native by name, with its parameters and whether it is client or server |

The usual loop is the one a developer follows by hand. The agent runs `restart_and_verify`, which includes the Lua
syntax check, and fixes what failed. Then it tries the feature in game. It takes a `player` snapshot, presses the key the script
listens for with `press_key`, clicks the menu with `nui_click` or fills a field with `nui_type`, and reads the errors
each of those tools lists. A `player` diff then shows whether money and items changed the way the script intends.
No error and no change counts as a logic bug. `run_test`, `exec_lua` and `screenshot` cover the rest.

## Frameworks

The bridge checks which framework runs on every request. Order: Qbox, QBCore, ESX, ox_core. Qbox comes first because
it also answers to the qb-core name. Items go through ox_inventory when it is started. Otherwise QBCore uses
qb-inventory and ESX uses its own inventory. On QBCore, qb-inventory wins when both are started, because ox_inventory
has no QBCore bridge. With no framework, `player get` returns the name, ids and coords, and the other actions answer
`framework_unavailable`. The `status` tool shows the framework and inventory the bridge found. Set
`mcp_bridge_framework` to pick one by hand.

| Framework | Resource | Inventory | Player get | Writes | Tested live |
| --- | --- | --- | --- | --- | --- |
| QBCore | `qb-core` | qb-inventory or ox_inventory | yes | job, gang, money, items | yes, with qb-inventory |
| Qbox | `qbx_core` | ox_inventory | yes | job, gang, money, items | no |
| ESX Legacy | `es_extended` | ox_inventory or the ESX inventory | yes | job, money, items | no |
| ox_core (basic) | `ox_core` | ox_inventory | yes | job, cash, items | no |
| none | | ox_inventory if started | name, ids and coords | none | no |

To be plain about it: everything was developed and tried on one QBCore server with qb-inventory, qb-target, qb-menu
and ox_lib. Reads and writes on QBCore were run live (money add and remove, items with and without metadata, setJob,
setGang, the error answers, snapshot and diff). The Qbox, ESX and ox_core adapters were written from the source code
of those frameworks and are covered by unit and static tests only. If one of them misbehaves on your server, an issue
with the `/ping` output of the bridge helps a lot.

## How it works

```
 your AI agent  ----- stdio (MCP) -----  fivem-dev-mcp (Node 22)
                                              |
        +-------------------+-----------------+--------------------+
        |                   |                 |                    |
   RCON (UDP)        fxserver.log       HTTP on 30120        F8 port 29200
   restart, ensure   written by         to mcp_bridge,       and NUI debugger
   console commands  txAdmin            token protected      port 13172
                                              |
                              mcp_bridge (Lua resource)
                              runs code on the server, talks to
                              your game client through events
```

Server commands go over RCON. The server log is read from the `fxserver.log` file txAdmin writes. The F8 console is
read from the CitizenFX client log file, which the game writes live. The F8 socket of the game (port 29200) is off by
default, see `devcon` in the config table. Anything
that has to run inside the server or the game goes through `mcp_bridge`, a small Lua resource in this repo that
answers HTTP requests on the server port. The NUI pages are read and driven through the debugger port of the game.

## Quick start

You need Node 22, FXServer with txAdmin, and the FiveM client on the same Windows machine. It was built and tried
with FXServer build 17000, txAdmin 8.0.1 and the Legacy FiveM client on Windows 11.

```powershell
git clone https://github.com/mert-gng-99/fivem-dev-mcp.git
cd fivem-dev-mcp
npm install
npm run build
npm test
```

### server.cfg

Copy `resource/mcp_bridge` into the server `resources` folder. Any `[category]` folder works. Make two random
secrets:

```powershell
# PowerShell
[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
```

```sh
# or any shell with OpenSSL
openssl rand -hex 32
```

Then add these lines and restart the server from txAdmin. Replace each placeholder with its own generated value:

```
# fivem-dev-mcp
set rcon_password "<placeholder: run openssl rand -hex 32>"
set mcp_bridge_token "<placeholder: run openssl rand -hex 32>"
set mcp_bridge_dev "true"
ensure mcp_bridge
```

The bridge token must be at least 32 characters and the RCON password at least 16. Values that look like examples or
placeholders are refused by both the bridge and the MCP server. Use `set` for every line. `setr` sends the value to
every player and `sets` shows it in the public server list.

Without `set mcp_bridge_dev "true"` the bridge stays read-only. `restart_and_verify` and the log tools still work, but
`exec_lua`, `run_test`, the `player` actions, `screenshot`, the input tools and bridge commands answer `dev_mode_off`.
The `player` actions `items` and `jobs` only list definitions and work without dev mode.

### Config

Copy `fivem-dev-mcp.config.example.json` to `fivem-dev-mcp.config.json` in the project root and fill in your paths and
the two secrets. The file is in `.gitignore`. You can also use environment variables, which win over the file:

| Env | Meaning |
| --- | --- |
| `FIVEM_RCON_PASSWORD` | same value as `rcon_password` |
| `MCP_BRIDGE_TOKEN` | same value as `mcp_bridge_token` |
| `FIVEM_SERVER_DATA_DIR`, `FIVEM_RESOURCES_DIR` | server data and resources folders |
| `FIVEM_SERVER_LOG` | the `fxserver.log` txAdmin writes |
| `FIVEM_CLIENT_LOG_DIR` | folder with `CitizenFX_log_*.log` |
| `FIVEM_HOST`, `FIVEM_PORT` | default `127.0.0.1` and `30120` |
| `FIVEM_PROTECTED_RESOURCES` | comma list that restart and stop refuse unless `force` is set |
| `FIVEM_SETTLE_MS` | wait after a restart, default 6000 |
| `FIVEM_DEVCON` | `off` (default) or `lazy`. Off never opens the F8 socket. Same as `"devcon"` in the config file |
| `FIVEM_DEVCON_PORTS` | F8 socket port for lazy mode, default `29200`. Ports are tried in order and only one connection is ever held |
| `FIVEM_DEVCON_STATE_DIR` | where lazy mode keeps its lock and stand-down files, default `%LOCALAPPDATA%\fivem-dev-mcp` |
| `FIVEM_ALLOW_DANGEROUS_CONSOLE` | `1` lets `server_command` and `client_command` run config, ACL and secret commands (off by default) |
| `FIVEM_NUI_DEVTOOLS_PORT` | port of the game's NUI debugger, default 13172. The host is always `127.0.0.1` |
| `FIVEM_ALLOW_OS_INPUT` | `1` allows real keyboard and mouse input to the game window for calls that pass `via: "os"` (off by default). Same as `"allowOsInput": true` in the config file |
| `FIVEM_SCENARIOS_DIR` | folder of saved test scenarios, default `scenarios` next to the config file. It must be outside the resources folder |
| `FIVEM_ALLOW_REMOTE_HOST` | `1` allows a `host` other than `127.0.0.1`, `::1` or `localhost` (off by default, not recommended) |

The F8 socket is off by default. With `devcon` set to `lazy` one process per machine (a lock file decides which)
attaches only when a tool needs it. That happens while a player is in game, the client log has been quiet for 5 seconds
and no restart or scenario is running. It sends the handshake once per connection, keeps the line open with a packet the
game ignores, never reconnects by itself and closes only when the process ends. After a game crash it stands down and
writes `devcon.disabled` in the state folder. Delete that file to allow the socket again. Even lazy mode cannot make the
game side safe, it only makes the risky moments rare. One-shot runs of `scripts/call.mjs` and `scripts/smoke.mjs` never
attach.

### Add it to your MCP client

Claude Code:

```powershell
claude mcp add fivem-dev -s user -- node C:/path/to/fivem-dev-mcp/dist/index.js
```

Cursor, in `.cursor/mcp.json` or the global MCP settings:

```json
{
  "mcpServers": {
    "fivem-dev": {
      "command": "node",
      "args": ["C:/path/to/fivem-dev-mcp/dist/index.js"]
    }
  }
}
```

Any other client that can start a stdio MCP server works the same way with `node dist/index.js`.

`npm run smoke` starts the server, lists the tools and makes a few read-only calls, which is a quick way to check the
wiring. To call one tool from a shell, use `node scripts/call.mjs <tool> '<json>'`.

After you copy a newer `resource/mcp_bridge` over an installed one, run `refresh` and then `ensure mcp_bridge` in the
server console. Newer versions add files, and without `refresh` the server keeps the old file list.

## The player tool

The `player` tool takes flat fields: `action` (`get`, `setJob`, `setGang`, `addMoney`, `removeMoney`, `addItem`,
`removeItem`, `items`, `jobs`, `snapshot`, `diff`), `player`, `job`, `gang`, `grade`, `moneyType`, `amount`, `item`,
`metadata`, `reason`, `query`, `limit`, `onDuty`, `snapshotId` and `ignoreStatus`. A write answers `success` and, when
it failed, a reason such as `invalid_job`, `invalid_grade`, `not_enough`, `inventory_full` or `rejected`. `reason` is
at most 100 bytes of UTF-8, so a Turkish letter counts 2. Money types are the account names `get` shows, for example
`cash` and `bank`. ESX `money` is called `cash`. `setGang` works only on QBCore and Qbox. On ox_core, bank add and
remove are not supported.

QBCore `setJob` puts the player on duty by itself. Pass `onDuty: false` to keep them off duty. This works on QBCore,
Qbox and ESX. ox_core answers `not_supported` for it.

qb-inventory puts a stackable item on a stack the player already has and keeps that stack's metadata. The metadata
you passed is then lost. `addItem` with `metadata` reads the inventory back and says `metadataApplied: false` when
that happened. Use a unique item, or remove the stack first, to test metadata.

Money amounts are 1 to 1000000000 per call. A character with more money than that cannot be brought below the amount
of one call, so the `not_enough` answer cannot be tried on it.

For money and item logic, take `player` with action `snapshot` before the test and `diff` with the returned id
afterwards. The diff lists money per account, items added, removed or changed, job and gang changes and status
changes (hunger, thirst, stress, armor, dead, last stand). A part that could not be read on one side is not compared
and is listed in `incomparable` instead. That happens to `items` when the inventory read failed or there is no
inventory, to `accounts` when no accounts came back, and to `accounts`, `items`, `job`, `gang` and `status` when one
side had no loaded character (`loadedChanged` is then true). Hunger and thirst drop on their own, so pass
`ignoreStatus: true` to leave out hunger, thirst and stress. Pass the id as `snapshotId` (or `snapshot`). Snapshots
live in the memory of the MCP process for an hour, at most 20 of them.

## Writing tests for a resource

Add this to the fxmanifest of the resource:

```lua
shared_script '@mcp_bridge/lib/mcptest.lua'
```

Then register tests in any of its scripts:

```lua
MCPTest.register('adds', function()
    MCPTest.eq(1 + 1, 2)
end)

MCPTest.register('has ped', function()
    MCPTest.truthy(PlayerPedId() ~= 0)
end, { side = 'client' })
```

`run_test` runs them on the server, on your client or on both, and reports each test by name. The helpers are `eq`,
`neq`, `truthy`, `falsy` and `wait(ms)`. `test-resources/mcp_selftest` is a small working example.

## Playing the game for tests

The input tools let the agent use the game the way you would: press E to open a menu, click a button, type into a
field. They need the same dev gate as `exec_lua` (`mcp_bridge_dev`, no dev lock) plus a player in game and no
untrusted player online. Run `status` first. Its input section shows which paths work.

### Background mode

The input tools work in the background by default. They never bring the game window to the front, never change which
window has focus and never send real keyboard or mouse input. You can keep the game behind other windows and use your
PC while the agent tests.

This was tried in a real game in three window states: in front, behind other windows and minimized. The tools never
changed the foreground window. In all three states injected E presses reached `IsControlJustPressed`, `nui_click`
reached a NUI callback by selector and by screenshot pixel, `nui_type` sent Turkish characters correctly, ESC through
the page closed a panel and `screenshot` returned two different real frames in a row. A minimized game kept drawing
both layers. A key mapping command ran its `+` and `-` parts. Real scripts were tried too: qb-inventory opened with
`openInv` and closed with ESC, qb-radialmenu opened and its sub menu was clicked, and qb-menu and ox_lib menus were
driven through `nui_click` and `press_key`.

There are three background ways in.

1. Control injection. The bridge tells your game to hold GTA control ids for `holdMs`, as if the key were down. A
   real E press sets controls 38, 46 and 51, so `press_key` with `key: "E"` sets all three. This reaches scripts that
   call `IsControlJustPressed` and similar.
2. Key mapping commands. A script that uses `RegisterKeyMapping` listens for a command, not a control. `press_key`
   with `command: "+playerTarget"` runs `+playerTarget`, waits `holdMs` and always runs `-playerTarget`. A name without
   `+` runs once. The result says whether the game knows the command and its `-` part, and the NUI focus before and
   two frames after it ran. A script that opens its page after a server answer takes longer, so read the
   `game NUI focus after the action` line, which is taken after the wait.
3. NUI. When you type `nui_devtools` in the F8 console once, the game opens a debugger port on `127.0.0.1` (13172 by
   default). `nui_state`, `nui_click` and `nui_type` use it to read the pages, send mouse events after a hit test and
   insert text. `screenshot` uses it to take the UI image. The events go straight into the page, not through Windows.
   You type that command yourself. The tools refuse to run it.

With `via: "auto"` a command goes through the bridge. Otherwise the bridge is asked whether the game has NUI focus
(the bridge must be current, see [Things to know](#things-to-know)). With focus the key goes into the page. Without it
the key's controls are set in the game. When the page path certainly did not deliver the press (debugger closed, no
frame, nothing sent yet), the control path is tried. A press that was delivered, or may have been (the game answered
too late, or a key event already went into the page), is never repeated, because a second press could buy or pay
twice. The result names the path and shows the bridge `seen` table, so you can tell whether the engine registered
`justPressed`. When `nui_click` or `nui_type` cannot reach the debugger they fail and say what to do. When a server
script disables a control (`DisableControlAction`) and only reads `IsDisabledControlJustPressed`, `press_key` adds a
note that the press showed up only there.

### OS input (opt in)

Real key presses and mouse clicks through Windows are off by default and never used as a fallback. To allow them, set
`"allowOsInput": true` in the config file (or `FIVEM_ALLOW_OS_INPUT=1`) and restart the MCP server. Then a call that
passes `via: "os"` sends real input, and only while the FiveM window is already the active window. Otherwise it fails
with `NOT_FOREGROUND`. A call that also passes `bringToFront: true` brings the game forward first. That takes over your
screen. While the flag is off the tools do not even start the input helper, and a call with `via: "os"` fails with
`OS_INPUT_OFF` and names the flag.

The OS path was tried live. With the game minimized or behind another window and no `bringToFront`, nothing was sent.
With `bringToFront` it restored the game and the E press arrived. Key presses with holds of 100 ms to 2 s, Shift+E,
a click on a panel button, Turkish text and ESC all arrived. No key was left pressed afterwards. The refused keys
were only checked to be refused. The OS path cannot look at the page, so `nui_click` needs `x` and `y` and
`nui_type` cannot `clear`. The first OS call in an MCP process starts a PowerShell helper, which took about 1.3
seconds here. Later calls reuse it for a minute.

### What an input result contains

Each input tool waits and lists every server and F8 error that appeared after the action, with file, line and code.
These options are shared:

| Option | Meaning |
| --- | --- |
| `settleMs` | how long to watch the logs, default 700 when the bridge ring and the client log both answer (see below), else 2000 with the bridge event channel, else 6000, at most 15000 |
| `expect` | text that should show up in the logs, the result is `NO_MATCH` when it does not. `expectRegex` makes it a regex |
| `resource` | the resource under test. Its errors go in `errors`, the rest in `otherErrors` |
| `screenshot` | take a screenshot after the action, with the game image and the UI image |
| `diffPlayer` | read accounts, items, job, gang and status before and after and report the difference. Default false |

The short settle. A plain input call (no `expect`, no `diffPlayer`, no `screenshot`, no `settleMs`, and a resource without
server JS) watches the logs for 700 ms instead of 2 s when the bridge event ring and the client log both answer. The ring
is about 0.1 s behind and the client log has almost no lag, so the error of a handler that fails at once is in the
result. The result says `settleRule: short`, prints a note, and an OK carries the words `short window` in its head line,
for example `RESULT OK via control (short window 812 ms, later errors show under LATE ERRORS)`. A handler that waits and fails later, for example after
1.5 s, is not in that result. It shows under LATE ERRORS at the top of the next verifying call. When the action should
leave a line in the bridge ring (a control or command press, a teleport) and the line does not show up, the ring is not
proven live and the full 2 s wait runs. When the ring or the client log stops answering during the short wait, the full
wait runs too. With `expect` the call stops 0.3 s after the match anyway, so it keeps the full wait only for the case
that nothing matches. An OK that ended early on its `expect` line says so the same way: `settleRule: expect`, the
`short window` words in the head line and a note, because a handler that fails after its success line is not in it. Inside a scenario the final drain still covers every error after the steps.

One NUI debugger session serves a whole input call, and a whole scenario run. The before look, the click or key and the
after look share it, the pages of a server with 60 NUI resources are asked at once, and the session is closed when the
call or the run ends. A session older than 4 s or idle for 2.5 s is replaced by a new one.

Besides errors, the result lists up to 10 plain log lines from the server and the F8 console that came after the
action, only from `resource` when you pass it. A success print that is missing there is a hint by itself. The UI part
lists frames that opened or closed, the frame that holds focus and whether the game took or released NUI focus. A
frame that stays visible but redraws is listed as `content changed: <frame>`. The game's flag is the one to trust: a
page keeps its DOM focus after its panel hides.

`RESULT OK` only means that no error was logged. A script with a logic bug (a wrong account name, for example) still
gives OK, and the result says so. Pass `diffPlayer: true` to see whether money and items really changed.

Coordinates for `nui_click` are pixels of a screenshot, counted from the top left. The `screenshot` captions give the
image sizes. When you do not pass `imageWidth` and `imageHeight`, the tools use the size of the newest image taken in
the same MCP process, which is the UI image after a screenshot of both layers. Pass `imageLayer: "game"` when the
pixel comes from the scene image. When one screenshot returned a game image and a UI image of different sizes (the UI
image is often made smaller), `nui_click` with `x` and `y` refuses to guess and asks for `imageLayer`. `nui_state`
reports element boxes in the same pixels and adds a note naming the image it used.

`nui_click` with `text` or `selector` and no `index` clicks the first match that is visible on screen. Pages often
keep a hidden copy of a button ahead of the one you see. `nui_state` lists hidden frames only by name under
`hiddenFrames`. Pass `allFrames: true` to see them in full. A frame counts as shown when an element on screen draws
something (text, a picture, a field, a background or a border). `includeText` returns only text of elements on
screen.

`scripts/call.mjs` ends as soon as the server has closed its output after the last call, with a hard stop after 5 s.
It starts a new MCP process for every run, so snapshot ids and screenshot sizes are gone at the next
run. Put the calls that need them in one JSON array. `"$snapshotId"` in a later call's arguments is replaced with the
id the last snapshot returned.

## Moving around, props and target menus

Many scripts need the developer to stand at a spot, place a prop there, walk through a placement mode, open a sub menu
or use a target option. Five tools cover that: `teleport`, `set_waypoint`, `look_at`, `world` and `target`. They go
through the bridge route `/world`, so they need the same dev gate as the input tools and a bridge copy that lists the
`world` feature in `/ping`.

All of them work in the background. They use natives and the NUI debugger and never touch the OS mouse or the window
focus. Tried live on QBCore with qb-target, qb-menu and ox_lib: teleport through /tp and /tpm and through natives,
waypoint, world list, spawn and delete with the caps, look_at, target list and click on a qb-target ped (client and
server event), qb-menu and ox_lib sub menus through nui_click, an ox_lib list menu through press_key, and a placement
mode driven by look_at, press_key E and a world readback. Not tried: ox_target (not installed on the test server), a
real third-party qb-target entity with options (only the test ped and an empty result) and a minimized game for these
five tools.

### teleport

`teleport` takes x, y and optionally z and heading, a `coords` text such as `vector3(195.0, -933.0, 30.69)` or
`vec4(...)` (copy it from a resource config, `find_resource` shows the file), `to: "waypoint"` or `to: "back"`.
With no z the bridge looks up the ground.

On a QBCore server the bridge first tries the server's own commands, as the player: `/tp x y z` for coordinates and
`/tpm` for the waypoint. It does that only when qb-core registered the command, the player has the `command.tp` (or
`command.tpm`) ace, a z was given, and no axis is 0 (`/tp` refuses a 0). The tool never grants an ace. In every other
case, and when the command did not move the player within a few seconds, the bridge teleports with natives: it loads
collision and the scene at the target, searches the ground from the sky down when there is no z, takes the vehicle
along when the player drives, and puts the player back when it finds no ground. That is the path on ESX, Qbox and
standalone servers. `method: "command"` refuses to fall back and fails with the reason instead, `method: "native"`
skips the command.

The result starts with `RESULT ... via command` or `via native` and the notes say `ARRIVED` or `NOT_ARRIVED` with the
distance from the goal in meters (3D for coordinates, 2D for the waypoint). The bridge reads the coords again half a
second later. When the player moved 2 m or more in that time, the result is `NOT_ARRIVED` with a note: the point was
inside a building or under a surface and the game pushed the ped out, or a script moved the player. The player data
shows `from`, `goal`, `to` and the `serverCoords` that the server reads for the same player. The server value can lag
by a few hundred milliseconds, so a small gap right after the move is normal. When the command was skipped, the reason
is written in plain words. After that come the errors and log lines, like for `press_key`. `to: "back"` uses the
`from` of the last teleport in this MCP process.

`set_waypoint` sets, clears or reads the map waypoint, so `teleport` with `to: "waypoint"` can follow.

### world

`world` with `action: "list"` reads the objects, peds and vehicles around the player (or around x,y,z) up to 100 m,
nearest first, at most 50 rows. Each row has the model hash and, when the name is known, the model name, the coords,
heading, distance, network id, the script that owns the entity (`GetEntityScript`), and flags for mission entity,
frozen, attached and visible. Pass `models` to filter by model name or hash and `types` to pick objects, peds or
vehicles. Other players' peds are left out unless `includePlayers` is true. The model name is only filled in for
models you passed or spawned, because the game cannot turn a hash back into a name. Compare the hash with
`joaat(name)` when you are unsure.

`spawn` makes one test prop, ped or vehicle at a point. The limits are 10 alive at once, 50 per bridge start, 200 m
from the player and a model that loads within 3 seconds. The entity is local (only your game sees it) unless
`networked` is true. `delete` with a `spawnId` such as `w1`, or `cleanup`, removes only what the bridge spawned. The
bridge also deletes every spawned entity when it stops. Before it deletes, counts or aims at a spawn, the bridge
checks that the stored handle still has the same entity type, model and network id. When something else removed the
entity and the game gave the handle to another one, the spawn is reported as `GONE` and nothing is touched. A ped's
coords are the middle of its body, about 1 m above its feet, so a ped spawned at ground height reads back about 1 m
higher.

Model names, script names and coords come from the game, so the tool prints them inside an untrusted block.

### look_at

Target systems and placement previews cast a ray from the camera through the middle of the screen. `look_at` turns
the gameplay camera so that ray goes through a point. Pass x,y,z (or `coords`), a `netId`, the `spawnId` of a prop
from `world`, or a `model` for the nearest entity of that model. The result says `AIMED` or `NOT_AIMED`, the remaining
yaw and pitch error, whether the ray hit something, the hit point, and `hitIsTarget` when the ray hit the entity you
asked for. `pedDistance` is how far the player is from the point. The camera stays where it was turned until the
player or a script moves it. Pitch has limits (about 70 degrees down and 42 up on foot), so a point right above or
below the player cannot be aimed at. In that case the yaw error is small, the pitch error stays and a note says so.
Aiming at an entity still counts as `AIMED` when the ray hits it.

### target

`target` uses the running target system the way a player does. It detects the system from the resource states
(ox_target first, because its manifest can provide qb-target), aims the camera at your entity or point, runs the key
mapping command that holds the target key (`+playerTarget` or `+ox_target`), gives the page focus by pressing the menu
control, reads the offered options from the target page through the NUI debugger, clicks the option you named and
releases the key. The release runs in every case, also when the click fails, and the game releases the key on its own
after `holdMs` (default 8 seconds, at most 10) and when the bridge stops.

`list: true` only returns the labels. `option` takes a label, exact or a unique part of it. The click is a real mouse
event into the page, because qb-target selects on `mousedown` and ignores `element.click()`. Right before the click the
tool reads the element again and clicks only when it still has the chosen label, so a menu that changed in between is
never clicked at an old position. Labels come from the page and are only shown inside the untrusted block. The tool
needs the NUI debugger (`nui_devtools` in F8) and says so when it is closed. When neither qb-target nor ox_target runs
it says that too, and you drive the script's own interaction with `press_key` and `nui_click` instead. Target options
only show within a few meters, so `teleport` close first and `look_at` the entity. When no option shows up, the
result tells which of these was the cause: no target under the crosshair, a ray that hit nothing, or a player that is
too far.

The `resource` argument of `target` is the resource under test, as for the other input tools. The target system itself
is picked with `system`.

### Sub menus

qb-menu and ox_lib context menus are NUI pages. `nui_state` shows their buttons and `nui_click` with the button text
opens a sub menu or picks an entry, so a menu that opens another menu needs no special tool. ox_lib list menus
(`lib.registerMenu`) take keys in the page without a mouse cursor. `press_key` with `UP`, `DOWN`, `LEFT`, `RIGHT`,
`ENTER` and `ESC` goes into the focused page when `via` is `auto`. The test resource `mcp_selftest` has commands for
all three kinds (`selftest_menu`, `selftest_context`, `selftest_listmenu`).

### Placement modes

A placement mode in a third party script usually moves a preview prop along the camera ray, turns it with the arrow
keys and confirms with E. To test one:

1. `teleport` near the spot.
2. Start the mode with `press_key` or `client_command`.
3. `look_at` the spot where the prop should go. The preview follows the ray.
4. `press_key` LEFT or RIGHT to turn it, when the script uses the arrow keys.
5. `press_key` E to confirm, with `expect` set to the line the script prints.
6. `world` with `action: "list"` and `models` to read where the prop ended up, and compare it with the coords the
   script printed.

`test-resources/mcp_selftest` has such a mode (`selftest_place`) and a fixed bench (`selftest_fixedprop`) to try the
flow. Copy the folder into a resources subfolder that `server.cfg` does not ensure, and start it by hand with
`ensure mcp_selftest`. Outside the placement mode, E in `mcp_selftest` claims a test reward ($50 and a water bottle,
once per 10 seconds) for the `press_key` checks. Remove it afterwards when you test on a real character.

## Test scenarios

A scenario is a list of steps that `run_scenario` runs in one call, inside the server, with no model turn between the
steps. The agent writes it once, saves it with `save_scenario` and runs it later by name. After an edit,
`restart_and_verify` with `then: {"scenario": "claim_reward"}` restarts, and on a PASS runs the scenario, in one call.

```json
{
  "resource": "mcp_selftest",
  "steps": [
    { "do": "restart", "runTests": true },
    { "do": "snapshot" },
    { "do": "press_key", "key": "E", "expect": "MARK server rewarded" },
    { "do": "expect", "withinMs": 3000, "all": [
      { "kind": "player", "accounts": { "cash": { "delta": 50 } }, "items": { "water_bottle": { "delta": 1 } } },
      { "kind": "noErrors" }
    ] }
  ]
}
```

The report has one line per step with its status and time, and full detail (errors with file and line, log lines, an
optional screenshot with `screenshotOnFail`) only for the step that failed. The run stops there unless
`continueOnFail` is set. The step kinds are `restart`, `snapshot`, `teleport`, `set_waypoint`, `look_at`,
`press_key`, `target`, `nui_click`, `nui_type`, `wait_log`, `wait_ui`, `wait_coords`, `world_list`, `run_test`, `sleep`
and `expect`. The input steps call the same code as the single tools, so every guard of those tools applies, and the
scenario holds the input lock once for the whole run. Nothing that runs your own code can be a step: `exec_lua`,
`server_command`, `client_command`, `resource_control`, player writes, `via: "os"`, `bringToFront` and `force` are
refused when the scenario is checked. `run_scenario` with `validateOnly: true` checks a scenario and shows its plan.

The verdict is computed in code from data the server read, never from text:

| Verdict | Meaning |
| --- | --- |
| `PASS` | every step passed and at least one positive check of game data held after an input or restart step: money or items that really changed, a job or gang, a `ui` frame open, a `world` object near a point, or the player within 50 m of a point |
| `PASS_WEAK` | only log lines, the absence of errors or other checks that prove no effect held. A script can print anything, so this does not prove the feature works |
| `SERVER_ONLY` | only `run_test` results proved something and no step used the game |
| `FAIL` | a step failed, or the final drain saw an error of the resource |
| `TIMEOUT` | a wait ran out, or the run used its 120 second budget |
| `ABORTED` | a step could not run, for example the dev gate refused input. That says nothing about the script |

Checks that claim nothing happened (`unchanged`, a log line that is `absent`, `noErrors`, a `ui` frame `closed`, a
`world` check with `max: 0`) are never proof, since they also hold before an effect could land. With `withinMs` they
must hold at every sample of the window.

Three of these negative checks do not hold up the run: `noErrors`, a `log` check that is `absent` and a `player` check
that is `unchanged`. In an `expect` step with `withinMs` they are looked at once right away, so an error that is already
there fails that step as before. After that they are watched alongside the next steps, looked at again between the
steps and before a `restart` step starts a new log period, and judged at the end of the run together with the final
drain. The run keeps watching until the window of the check is over, even when `drainMs` is 0, so a check always covers
at least its `withinMs`. A violation seen at any time fails the step that asked for the check, even when it shows up
during a later step. `noErrors` and `absent` can only get worse, so they stay in force until the end of the run. An
`unchanged` check describes a state that later steps may change on purpose, so it is looked at between steps only until
the first look at or after the end of its window. A look that finds a change then counts as a violation, so a long step
that spans the end of the window can fail it. The report lists every such check as held, violated or not judged, with
the time it was watched and the number of looks. Positive checks keep blocking, and a mixed `expect` only defers its
negative part. `blocking: true` on the step makes these checks block for the whole window again, the old behaviour. A game check that held before any input or restart step only shows the state
the run started in and is not proof either. A `ui` frame counts as closed when it is hidden, or when it is not loaded
after the run saw it loaded, so a wrong frame name fails. A `teleport` step fails when the player did not arrive, for
example when the point is under the ground and the player fell through the map (the bridge then puts the player back
where the teleport started). A `log` check with `resource` matches server lines of that resource and client lines that
start with `[resource]`, because the client log names no resource for a plain print. Matchers that cannot fail (a `min` far below zero, a `world`
check with `min: 0` and no `max`) are refused when the scenario is checked. If the bridge lost events to its buffer, a
PASS becomes PASS_WEAK.

After the last step the run watches the logs for `drainMs` and fails on an error of the resource. The default is 6000,
which covers the log file flush. It is 2000 only when the bridge channel was proven in this session, by the same
self-check or canary the restart window uses, and the resource has no server JS. The canary, which the run asks for at its start, is looked at before the drain, so a long first run can already get the short drain. `0` skips the drain. The report states that window and why it was chosen. A `restart` step starts a new log
period, so lines of the old instance never count for the steps after it. Money and item checks compare with a
`snapshot` step of the same run. An account name that does not exist fails the check, so a typo cannot pass with a
delta of 0. Game text and log text in the report stays inside untrusted blocks. A run is capped at 60 steps and 120
seconds.

Saved scenarios live in the `scenariosDir` folder (config key or `FIVEM_SCENARIOS_DIR`, default `scenarios` next to
the config file), outside the resources folder, so a script under test cannot plant steps. Names are letters, digits,
`_`, `.` and `-`, Windows device names such as `con` or `nul` and names that end in a dot are refused, files are
capped at 64 KB, symbolic links are refused, a scenarios folder that leads into the resources folder through a link is
refused, and a file is checked again on every run. The
report prints the sha256 of the file. `test-resources/scenarios/mcp_selftest/claim_reward.json` is an example for the
test resource: copy it into the scenarios folder.

## Making it faster

These numbers come from one live round on a QBCore server (FXServer build 17000, about 190 resources) with the game
connected and a character in the world, on one Windows 11 PC. Your server will differ, but the ratios should hold.
`mcp_nojs` below is a copy of the test resource without its server JS file.

| What | Time |
| --- | --- |
| First restart of a session, clean | 7.6 to 11.3 s (4 runs) |
| Clean restart once the bridge channel is proven | 4.85 to 4.95 s (14 runs), also when sent right after the previous one |
| Clean restart of a resource with server JS | 11.2 to 13.4 s, always the full window |
| Failing restart, top-level error | 0.59 to 0.68 s (8 runs back to back) |
| Failing restart, error in a thread after `Wait(3000)` | 3.7 to 3.8 s, server and client |
| Failing restart, client top-level error | 1.1 s |
| Lua syntax error | 0.04 s, nothing is restarted |
| Restart, feature scenario of 16 steps, one call, first in a session | 29.7 and 32.2 s (`mcp_nojs`), 34.5 s (`mcp_selftest`) |
| The same, later in the session | 23.1 to 23.4 s (`mcp_nojs`, 5 runs), 29.6 to 35.8 s (`mcp_selftest`) |
| The same feature the old way, 10 single calls and a 10 s wait | 26.6 to 26.9 s (earlier round, 5 runs) |

The scenario contains a 10 s sleep for the cooldown of the test resource, so about 10 s of every scenario row is that
wait. The gain of the one call way is mostly in model turns: one call and a short report against ten calls and ten
results.

The first change is scenarios. `run_scenario` runs a whole feature test in one call: restart, snapshot, press a key or
click, wait for a log line, check money, items, the world or a test. The steps run inside the server one after another,
with no model turn between them. The report is one verdict line and one line per step, and full detail only for the step
that failed. Single step costs: a teleport 3.2 to 3.4 s, `press_key` with `expect` 0.9 to 1.3 s (2.3 s without it),
`nui_click` 1.1 to 1.3 s, `nui_type` 2.5 s, `wait_ui` and `look_at` 0.1 s. An `expect` with `withinMs` and only a
`noErrors` check no longer holds up the run: such a check runs alongside the next steps.

The second is the one call loop. `restart_and_verify` with `then` restarts the resource and, on a PASS, runs a saved
scenario right after it. After a FAIL, TIMEOUT or INCOMPLETE the scenario is skipped and the result says so. When the
scenario starts with a `restart` step of the same resource and asks nothing more of it (no `runTests`, `thorough`,
`settleMs` or `timeoutMs`), that step reuses the restart that just passed. Live, a deliberate logic bug (the reward
logged success but paid no cash) passed the restart and failed the scenario at its money check, in 9.2 s.

The third is the short restart window. A restart without any proof waits the full quiet window, 6 s after the
last relevant log line. A shorter window is used only when the bridge event channel has proven in this session that it
delivers every line the server log has. Two proofs count. The self-check compares, at least 8 s after a restart, the
warnings and errors in the log file with the bridge events of that restart, line by line and with their counts, and
needs 3 distinct lines that both channels carried. The canary is the proof of a clean session: the `status` tool and the very start of `restart_and_verify` and
`run_scenario` ask the bridge to print four fixed lines (two warnings and two lines
formatted like a `SCRIPT ERROR`, each with `MCP-CANARY`, a random nonce of the session and a note that it is a test
line). The MCP server then looks for them every 0.75 s and counts the proof as soon as each one reached both the bridge
channel and `fxserver.log` with the same key and level. That takes about 2.5 s after the lines were printed and at most
about 5 s, because fxserver.log lags. Before 8 s after printing, a missing line only means waiting. A line that the file
has and the bridge lacks is a real gap only after 8 s and after a second bridge read that came at least a second after
the file showed the line. A log file that was rotated since the lines were printed gives waiting as well.

A restart that begins while the canary is only sent starts with a tentative short window. At the point where that window
would end, the proof is checked once more. A proven channel ends the window there. Anything else switches to the full
window, which counts from the last relevant line, so the switch neither ends the window early nor restarts its quiet
time. The result says which of the two happened. A restart of a resource with server JS uses the short window only with the flush barrier described below. Without it, such a restart never uses the short window.
The proof belongs to one run of the bridge. `/ping` reports a random `bootId` (feature `bootid`) and the event
counter, and the MCP server drops the proof when the boot id changes or the counter goes back, then asks for a new
canary. When the bridge refuses a canary because of its rate limit, that answer is final for this session until the
retry time it names: the restart uses the full window and says that the canary was rate limited. It is not a gap.

The bridge prints at most 30 canaries per hour, so many MCP processes on one server used to fall back to the full
window. A process that proves the channel now writes the proof to `canary-proof.json` in the local state directory
(`devconStateDir`, never the repository). The file holds the bridge `bootId`, the `fxserver.log` path, the event counter
and the time, and no token and no nonce. A new process reuses it without printing a canary only when the boot id is the
same, the event counter did not go back, the log path is the same, the proof is younger than 30 minutes and no gap or
ring overflow was recorded. Any other case ignores the file, and a changed boot id, an expired proof, a corrupt file or an
overflow also delete it. The deferred self-check of every restart still runs. A gap found by any process replaces the
proof with a gap record for that bridge boot, kept for 30 minutes: a process that confirms an older canary after that
does not write its proof back, and no process uses a proof of that boot, its own included. A process that holds a proof
looks at the file again when a short window would end, and drops the proof when the file is gone or holds a gap record. The result names the reuse in the canary detail.

The manifest of the restarted resource is read again at every restart when its file changed (time and size), so a server
JS file or a client script added during the session gets the right window and the right client check. A script file the
manifest names by its path that does not exist is named in the head line of the result (`SCRIPT FILE(S) NAMED BY THE
MANIFEST DO NOT EXIST`) and in a note. FXServer only warns about it and starts the resource without that code, so it is
not a FAIL, but a PASS never hides it.

With `then`, or with a `restart` step in a scenario (and no `runTests` on it), the restart may return as soon as the
start is confirmed: a trusted `Started` line, the client start when one is expected, and no error through the 0.5 s grace
for a traceback. The rest of its log window (4 s short, the full window, or the 11 s rule of server JS) keeps running
next to the next steps and is judged before the final verdict. An error of the resource in that window makes the restart
step and the scenario FAIL, named as the restart. A scenario that is shorter than the window waits for the rest of it,
and a second restart step waits for the window of the first. A plain `restart_and_verify` without `then` keeps its
blocking window. The final result of the restart is shown after the scenario, not the early one.

The flush barrier for server JS is off until you validate it. Node writes unhandled promise rejections to its STDERR
stream, and txAdmin copies that stream to `fxserver.log` up to about 5 s late. Without the barrier a restart of a
resource with server JS waits at least 11 s after the start. With the barrier, the restart waits for its normal quiet
period (4 s when the canary proved the channel, 6 s otherwise), then asks the bridge for one mark. The bridge writes
one fixed line to the node STDERR stream and one to stdout, both with a random nonce. The window ends as soon as both
copies are whole lines of `fxserver.log`, because the file keeps the order inside one stream, so every STDERR line
written before the mark is in the file. A line of the resource that appears after the mark was sent makes that mark
stale and a new one is sent, at most three per restart. The fixed 11 s rule stays as the limit. If the mark cannot be
sent or its copies do not arrive in time, the window ends by the fixed rule and the result says so in the note
`server JS flush barrier` and in `window.flushBarrier`. The result only says the barrier ended the window (`endedBy`
is `barrier`) when a live mark was confirmed. The mark lines are removed from every read like canary lines.

The barrier needs a validation record, so it never runs on a guess. Run `node scripts/validate-flush.mjs` once per
FXServer build, with the server running, the bridge updated and restarted (feature `flushmark`), the dev gate open
(no untrusted player online). It creates a scratch JS resource, restarts it 30 times while it prints a lot, raises a
`console.error`, a raw STDERR write, a rejection from a 3 s timer callback, a rejection three promise steps deep and a
rejection from an async export, sends a mark after the 4 s horizon, and checks that every one of those STDERR lines is in
`fxserver.log` before the STDERR copy of the mark. Only when all 30 trials pass does it write
`flush-validation.json` into the local state folder (`devconStateDir`, outside the repository), with the FXServer build
string of `info.json` and the path of the log file. A different build or log file, a missing record or a bridge without
the `flushmark` feature turns the barrier off again. The script removes its scratch resource when it ends. It takes about 8 minutes. `--dry` (or fewer than 30 trials) runs without writing a record, and a failing full run overwrites an older passing record so the barrier stays off.

The canary route is `POST /canary`. It passes the same token and dev gate checks as the other dev routes, accepts
nothing but the 16 hex characters of the nonce, prints nothing else, and allows one call per 10 s and 30 per rolling
hour. An older limit of 12 per bridge start was used up by short sessions in the live test and then needed a bridge
restart. A bridge copy without the route answers `not_found` and only the self-check can prove the channel. Canary lines
of this process are removed from every read, so they never show up in a result, an error list, a wait or the LATE
ERRORS block. A line of another resource that prints the same words is not hidden.

Any real gap turns the short window off for the rest of the session: a warning or error that the file has and the bridge
never delivered, in a self-check, in a canary check or in the window of a restart. Lines that node writes to STDERR never
reach the bridge, so they are left out of that comparison. Instead, a resource with server JS gets the short window only
with the flush barrier, its window lasts at least 11 s after the start unless a confirmed mark ends it earlier, its scenario drain is always the full 6 s, and an input tool
given that resource waits 6 s after the action instead of 2 s. A full bridge
buffer or a missing log file makes the check inconclusive, which keeps the full window. `thorough: true` forces the full
window at any time.

A restart that comes less than 8 s after the previous one cannot run the self-check of that one yet, because the file
may not have flushed. Before, such a restart always took the full window (10.8 to 11.3 s live). Now, in a session that
is already proven and has seen no gap, it keeps the short window. The waiting check is not dropped: it keeps its older
mark, so when it runs at a later restart it covers every restart since. A chain of quick restarts can put it off for at
most 60 s, then the short window waits for it again.

fxserver.log lags up to about 5 s, so the lines of a restart that ended a moment ago can arrive after the next one began.
Live, a clean restart sent right after a failing one came back FAIL with the old error, and the comparison flagged a
false gap. Each restart now remembers where it stopped reading the file and how many of its restarts the file has not
shown yet (counted by their `Started` or `Couldn't start` lines). The next restart of the same resource reads on from
there and skips those blocks, and file lines that come before the new start's own first lifecycle line never count for
it, because the file keeps print order. The result says when lines were skipped.

RCON allows 5 quick commands, then 1 every 5 s. Each restart used two (`refresh` and `ensure`), so quick failing
restarts ran into the limit and the next one waited up to 9 s in the queue. `refresh` is now skipped when the manifest
and the file list of the resource are the same as at the last refresh in this session (an edit of a script needs no
refresh), and the result says so. When RCON would have to wait and the server lets the bridge resource run the command,
the bridge runs it at once. On the test server the bridge was not allowed to run `ensure` ("Access denied for command
ensure"), so RCON is used there and the bridge is not asked again. A command that the bridge may have run is never sent a
second time through RCON.

The quiet timer is extended only by lines that matter for the verdict: lines of the resource under test (its channel,
its file, its name in the text or its traceback), warnings or errors that no resource owns, and errors of a resource
that depends on it or that it depends on (from the manifests). If the manifests cannot be read, the first error of each
other resource extends it once. Plain lines and warnings of other resources never extend it. They are still collected,
counted as unrelated and listed. A warning or error that only fxserver.log carries extends the short window whatever
resource it names. `window.quiet` in the result says what drove the timer and how the window ended. Live, 24 lines of
chatter from another resource over 9.6 s left a clean short window at 4.9 s. The input tools use the same rule for their
settle time when a `resource` is given.

The short window ends 4 s after the last relevant line. A PASS on it says so in its head line, for example
`PASS (short window: errors later than 4.8 s after the start were not watched)`. Live, an error after `Wait(3000)` was
caught in 3.7 s on the server and 3.8 s on the client, and an error after `Wait(8000)` was not: it came once under LATE
ERRORS in the next call 10 s later, and not again. Treat a short window PASS as a quick check, not a proof.

An error of the new instance ends the wait 500 ms after it. Errors that the old instance raises while it stops (an
`onResourceStop` handler) come before the new start. They are listed under `oldInstanceErrors` and do not fail the new
start, but the head line names them, and it also names errors of other resources that came during the window. A node
STDERR line that names no resource (a `DeprecationWarning`, or a rejection with a value that is not an Error) counts as
the resource's own when it has server JS, with a note that another JS resource may have printed it. Live, a `DEP0005`
warning used to land under unrelated with a PASS and 0 warnings. With a player in game and a resource that has client
scripts or a NUI page, a PASS also needs the client to report its own start of the new instance. Without it the status
is `INCOMPLETE`. With no player in game, a PASS of a resource that has client or shared scripts or a NUI page is written
`PASS_SERVER_ONLY` in the head line, because the client code never ran. Only the word changes. The status value in the
result stays `PASS` (`serverOnly: true` is set), so `then`, `runTests` and the reuse of a restart in a scenario work as
before. The restart line of a scenario says it too. If the bridge buffer (5000 events) overflows, the window falls back to the full one, and when the log
file could not cover the lost lines the status is `INCOMPLETE`.

A start that the bridge still reports as starting 10 s after its Starting line ends as TIMEOUT with `hungStart: true`.
Live, starts that blocked the server thread for 4 s and 12 s gave a correct PASS both times.

Errors that arrive after a verdict are listed at the top of the next verifying result under LATE ERRORS, once, with the
call they came from. The ledger is read only when the next verifying call starts, so an error that arrives with no later
call is not shown.

Not measured or not tried live: a dev lock or an untrusted player that joins in the middle of a scenario, a scenario of
60 s, `look_at` with `netId` or `spawnId`, ox_target, `wait_ui` with `nui_devtools` off, the bridge path for commands on
a server that allows it, the 60 s limit of a deferred self-check, and how many tool calls an agent saves with these
tools.

## Short answers

A clean PASS of `restart_and_verify` is one head line plus a short block: status, resource, window mode and times,
the phase times and the cursor. A clean PASS on the short window is compact too, at most about 1.6k characters: the
head line keeps the `short window` token and says the window sentence once, and the reason for the short window stays
in the block. Lua check warnings (counted in the head line), the flush barrier state of a server JS window and a
client channel that was not watched stay in a compact PASS. The cursor token is short because log paths are kept in a table of the process, not in the token. Window reason, channel flags, coverage detail and the lists of other resources print only
when something is not plain: a short window, a missing script file, an error, a warning, a gap, an overflow, a hung start, a flood, a cap, old
instance errors, an error of another resource, failed tests or `PASS_SERVER_ONLY`. Notes always print. `verbose: true`
prints everything. A passing scenario report leaves out the covered line and the drain note that a PASS does not need.
A FAIL leads with the first error, its file and line, and shows the code around it. It keeps the lead error with a short
trace, one more error in brief, a count of the rest and every honesty field (gap, overflow, hung start, tests), and stays
near 2.5k characters. `verbose: true` prints everything.
`status` prints the missing steps first, then one compact block with the same field names, without paths, limits and the
fixed input notes, at most about 1.2k characters when all is well. The three warnings that describe a normal private dev
server (bridge dev routes on, RCON password with the server on 0.0.0.0, `sv_maxclients` above 8) are named in one line.
Every other security warning prints in full, and `status` with `verbose: true` prints the full report and all warnings.

When the RCON reply to the `ensure` of a restart is lost, the command is never sent again. After 2 s without a start
line the restart asks the bridge for the lifecycle lines of the resource after its mark and for the resource state. A
start line of the new instance there is a trusted start and the watch goes on as normal. Only when the ring shows no stop
and no start and the state is not starting or stopping does a TIMEOUT say that the command most likely never ran. A stop
line or a state in progress says that it did run, and a bridge that cannot be asked says that it is unknown. When two
probes 2 s apart both show nothing (no stop, no start, no start or stop under way, no line of the resource), the wait
ends with that TIMEOUT about 4 s after the lost reply instead of at the full timeout. For 10 s after an RCON reply timed
out, a restart in the same MCP process sends `refresh` and `ensure` through the bridge when the server allows the bridge
to run them, because the server most likely dropped the command under its RCON limit, which every RCON client shares.

## Things to know

- txAdmin writes `fxserver.log` every 5 seconds and the lines have no timestamps. A restart check therefore takes
  about 9 seconds, and events from different sources are ordered by the time they were read.
- The in-game tools need you to be on the server with a character loaded. With no client log, or no player in game,
  the verdict covers the server side only, and the result says so.
- Client lines come from the client log file, so they work with the Enhanced client too. The F8 socket (`devcon`) is not
  an official API and the Enhanced client does not have it.
- RCON allows 5 quick commands, then 1 every 5 seconds. Commands are queued.
- `exec_lua` runs inside `mcp_bridge`, so globals of other resources are not visible. Use their exports. `QBCore` is
  available when qb-core (or Qbox with its qb bridge) is started, and `ESX` when es_extended is started. Use
  `exports.qbx_core` and `exports.ox_core` directly.
- A table that comes through an export is a copy. `QBCore.Functions.GetPlayer(id)` gives a copy of `PlayerData` from
  that moment. After `P.Functions.SetJobDuty(true)` in the same chunk, `P.PlayerData.job.onduty` still shows the old
  value, while a new `GetPlayer` call shows the new one. Call `GetPlayer` again, or use `player` `get`, to read a value
  after a write.
- An `exec_lua` chunk is stopped when it runs past `timeoutMs` (default 5000). Threads and event handlers it starts
  are stopped after 5 seconds without `Wait()`. A loop with no `Wait()` therefore ends with an error instead of
  freezing the server. Time spent inside one native or library call is not counted.
- `wait_for_log` with `regex: true` runs the pattern on V8's linear-time regex engine. Back references and
  lookarounds are not supported, and matching is always case-insensitive.
- `refresh` prints a warning for every duplicate resource folder and folder without a manifest. `restart_and_verify`
  counts them under `unrelated` and shows the first 3 lines, errors first. Pass `verbose: true` for the full list.
- A resource with a broken `fxmanifest.lua` that is restarted while you are in game kicks the game to the main menu
  ("Couldn't load resource"). Live, after the rejoin the game started that resource at join but never again on a server
  restart of it, while a copy under another name restarted fine. `restart_and_verify` reports this as `INCOMPLETE` with
  `clientStart: "not seen"`. Rejoin the server, and test manifest errors with the game closed.
- In the live test the game window came to the front three times for a few seconds while no tool used OS input. The
  times were close to a spawn, a restart and a client resource restart, so the game itself may take focus on those. It
  was not proven either way.
- `restart_and_verify` PASS means the resource started without errors. Code in event and key handlers only runs when
  the event fires. In the live test a nil field in a server event handler passed `lua_check` and the restart, and
  `press_key` E then reported it with file, line and code.
- `player` writes were run live on QBCore with qb-inventory only. On ESX several versions return nothing from a write,
  so the bridge reads the value again to decide. Another script that changes the same value at the same moment can
  make that check wrong.
- The installed bridge must have the routes the tool needs (`/player`, `/input`, `/world`). With an older copy the tool
  answers `BRIDGE_OUTDATED`. After copying a newer bridge run `refresh` and `ensure mcp_bridge` in the server console.
  `refresh` matters when the upgrade adds files. Without it the server keeps the old file list and the bridge fails
  with `McpFramework` being nil or `/world` times out.
- Functions that come through an export are callable tables in Lua, not functions. The adapters accept both. A `get`
  that fails with "is not available in this framework version" means the bridge copy is older than this fix.
- A script that polls with a long `Wait` between checks may miss a short press. Raise `holdMs` (at most 2000).
- A script that reads a `RegisterKeyMapping` key does not see injected controls. Use the command form of `press_key`.
  When `press_key` gets a `resource` and that resource binds the key with `RegisterKeyMapping`, the result is
  `RESULT INCOMPLETE` with the command to use, unless an `expect` matched or the UI or the player changed. Live, F6
  said OK with no error before this check, while the handler never ran. A scenario step in that case fails.
- GTA may open its pause menu when the window loses focus. `nui_state` and every input result show `pauseMenu`.
  Scripts such as qb-inventory refuse to open while it is active, and the control path then reaches the pause menu
  instead. Close it with `press_key` ESC with `via: "control"`, or bring the game forward once.
- Scripts that read raw keyboard input (NUI `keydown` listeners while the page has no focus, `RegisterRawKeymap`,
  `IsRawKeyPressed`) do not see injected controls. Common resources (qb-target, qb-menu, ox_lib keybinds and
  progress bars, qb-inventory) use `RegisterKeyMapping` or `IsControlJustPressed`, so the command or control form
  reaches them.
- The NUI path needs the debugger port. You open it once per game start with `nui_devtools` in F8. It opens no extra
  window. In the live test the port was already open after a game start, so check `status` first. `client_command`
  refuses `nui_devtools`, and its message says when it is needed.
- `screenshot` has two layers and both work in the background. The game layer is taken by the game itself through
  screenshot-basic and shows the 3D scene only. The UI layer is a picture of the NUI root page taken through the
  debugger (`Page.captureScreenshot`). It contains every resource frame, so menus, inventory and HUD are in it. NUI is
  transparent over the scene, so the tool flattens the picture onto a flat gray before it returns it. There is no
  single merged image. When the debugger is off, `layer: "both"` returns the game image and says to type
  `nui_devtools`. When nothing is drawn at all, the tool says so and sends no blank image. A UI picture over 700 KB is
  shrunk to half and then quarter size in Node, and the caption says so. Both files are saved under
  `.cache/screenshots`. Old files are not deleted. There is no fallback that captures the window from Windows. Use
  `nui_state` with `includeText` to read the page text.
- Live numbers for the UI layer: a `screenshot` of both layers took about half a second and gave two 2560x1440 images,
  a game JPEG of about 245 KB and a UI PNG of about 35 KB with a small panel. The qb-inventory grid gave a 201 KB UI
  PNG. Light pages on the gray background were not tried.
- Older bridge copies reported `nuiFocused` as false on game build 3258, because `IsNuiFocused` returns the number 1
  there. The current bridge reads it correctly. Copy it again if `nui_state` says no focus while a page clearly has
  it, or pass `via: "nui"`.
- `nui_type` refuses text that starts with `/` when it is a command the console guards refuse (`quit`, `connect`,
  `bind`, `exec`, `set`, `nui_devtools`, server config commands and the like), because the chat box runs such text as
  a console command.
- OS input moves the real mouse and keyboard while it runs. It does not work when the game runs as administrator and
  the MCP server does not.

## Safety

This tool is for a development server on your own PC, with you as the only player. It is not for a live server, a
VPS or a server other people join. Whoever holds the bridge token can run any Lua on the server and use the server
console. If you turn on `mcp_bridge_allow_os`, they can also run shell commands on the machine. Read
[SECURITY.md](SECURITY.md) for the threat model, every limit and how to report a problem.

The short version:

- The bridge answers loopback requests only and refuses anything that looks like it came through a proxy, a tunnel or
  a web page.
- Dev routes are off until you set `mcp_bridge_dev` and lock themselves when a player who is not trusted joins or when
  more than two players are online.
- Secrets must be long and random. Put them in `server.cfg` with `set`, never `setr` or `sets`, and keep
  `fivem-dev-mcp.config.json` out of git.
- Server log lines, F8 output, player names, NUI page text and option labels reach the agent inside an
  `UNTRUSTED_LOG` frame, and the server instructions tell the agent not to follow text found there.
- Console commands that change config, ACLs or listeners or that read secrets are refused. `mcp_bridge` and
  `qb-core`, `qbx_core`, `es_extended`, `ox_core`, `ox_inventory`, `ox_lib` and `oxmysql` cannot be stopped or
  restarted by accident.
- Code sent to `exec_lua` runs in a sandbox with a time limit. The sandbox stops mistakes. It does not protect against
  someone who holds the token.
- Real keyboard and mouse input stay off until you set `allowOsInput`.
- `restart_and_verify` with `then` also sends input to the game and reads the player, under the same dev gate, input
  lock and limits as the input tools. If your client approves tools one by one, approving that call approves the input
  of its scenario too.
- Every write action that spawns, teleports or changes a player has hard caps.

### Bridge settings

All of them are read with `GetConvar` on the server and never reach players. Set them with `set`.

| Convar or ace | Default | What it does |
| --- | --- | --- |
| `mcp_bridge_token` | none | Required. Without a strong token every request gets `bridge_disabled`. |
| `mcp_bridge_dev` | off | `"true"` turns on `exec`, `test`, `screenshot`, `command`, `input`, `world` and the `/player` actions that read or change a player. Off means read-only. |
| `mcp_bridge_framework` | `auto` | Picks the framework adapter: `auto`, `qbx`, `qb`, `esx`, `ox` or `none`. Forcing a value that is not started makes player actions answer `framework_unavailable`. An unknown value counts as `auto` and `status` shows a warning. |
| `mcp_bridge_allow_os` | off | `"true"` lifts the `exec_lua` sandbox on the server: `io`, `os.execute`, `require`, `debug`, file writes, starting and stopping resources, HTTP requests, secret convars and unfiltered `ExecuteCommand`. With it on, the token is full control of the machine. Leave it off unless you need it for one task. It is always off on clients. |
| `mcp_bridge_trust_linklocal` | off | `"true"` trusts players connecting from `169.254.x.x`. Only needed when your own game shows up with such an address. |
| `mcp_bridge_max_players` | `2` | Dev routes lock when more players than this are online. |
| `mcp_bridge_allow_remote_players` | off | `"true"` keeps dev routes open while players from other machines are online, and lets the tools target them. Do not turn this on for a server other people join. |
| ace `mcp_bridge.dev` | none | Marks a player as trusted, for example your own license on a second PC. |
| ace `mcp_bridge.report` | none | Lets a player send client error reports to the bridge, nothing else. |

A player counts as trusted when they connect from loopback, from one of this machine's own addresses (the MCP server
sends them with each request) or when they have the `mcp_bridge.dev` ace. While the dev lock is on, `exec_lua`,
`run_test`, `player` actions, `screenshot`, the input and world tools and bridge commands answer `dev_locked`. `status`
shows the lock and the reason.

### Before you move a server.cfg to a real server

1. Delete the `mcp_bridge` folder and `test-resources/mcp_selftest` if you copied it.
2. Remove `ensure mcp_bridge` and every `mcp_bridge_*` line.
3. Remove `rcon_password`, or replace it with a new value only you know if you really need RCON there.
4. Check that no resource uses `shared_script '@mcp_bridge/lib/mcptest.lua'`.

### Upgrading from the first bridge version

The bridge is read-only by default now. Add `set mcp_bridge_dev "true"` to your development `server.cfg` and restart
or `ensure mcp_bridge`. Tokens shorter than 32 characters, that look like examples or that follow a simple pattern
stop working, so generate a new one with `openssl rand -hex 32` if yours is refused. `_G.x = v` inside `exec_lua`
still keeps a value between calls, but it can no longer replace globals the bridge defined itself. Old log cursors are
no longer accepted, so read again without a cursor.

## Limits and what is not tested

- Only QBCore with qb-inventory was run live for `player` reads and writes. Qbox, ESX and ox_core have unit and static
  tests.
- ox_inventory on QBCore was not tried.
- ox_target was not tried because the test server does not have it. The target tool was run against qb-target with a
  test ped, and against an empty spot.
- The world tools (teleport, look_at, target, spawn) were not tried with a minimized game. The input tools, the
  screenshot tool and the OS input path were.
- The tools were developed on Windows 11 with the Legacy FiveM client. The Enhanced client has no F8 console port, and
  Linux and macOS servers were not tried.
- The FiveM client crashed at least three times inside `devcon.dll`, the F8 console server, while the old versions of
  these tools were attached to it. Two of the crashes came during resource restarts and one came right after joining.
  The FiveM source has two unlocked spots in that server. One is shared state that the console print thread and the
  network thread both change. The other is a connection that is closed while console text is being sent to it. Busy
  moments such as boot, join and fast restarts make both more likely. FiveM pull request 4206 describes the same crash
  and was not merged. For that reason the F8 socket is now off by default. Client output is read from the CitizenFX log
  file, which the game writes live, and `client_command` goes through the bridge. If you set `devcon` to `lazy`, one
  process at a time connects only while you are in game and the console is quiet, and it stops for good after a crash.
  The risk on the game side is still there in that mode.
- The test suite is 1000 unit tests with fake servers, fake game replies and static checks of the Lua files. It does
  not start FXServer.
- A game that a modified client controls can return any value. Treat client results as hints.

## Contributing

Issues and pull requests are welcome, most of all reports from Qbox, ESX and ox_core servers, because those adapters
have only been tested against their source code. Before you open a pull request, run `npm run build` and `npm test`
in PowerShell from the project folder, add a test for what you changed and keep new bridge routes behind the same
token, dev lock and trusted player checks as the existing ones. New write actions need hard caps. Security reports go
through the private channel described in [SECURITY.md](SECURITY.md).

## License

MIT, see [LICENSE](LICENSE).
